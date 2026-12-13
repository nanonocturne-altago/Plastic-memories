import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import { startTestQdrant, tempDir } from './helpers.mjs';
import { createHealthOverview } from '../src/health.mjs';
import { restoreBackup } from '../src/restore-backup.mjs';

const token = 'test-only-fish-memory-token-26';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function tempPort() {
  const socket = createServer();
  const port = await listen(socket);
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function waitFor(fn, message) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const result = await fn();
      if (result) return result;
    } catch { /* daemon may still be starting */ }
    await setTimeout(100);
  }
  assert.fail(message());
}

function startChild(t, cmd, args, options) {
  const child = spawn(cmd, args, options);
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  child.on('error', err => { log += String(err); });
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const done = once(child, 'exit');
    child.kill();
    await done;
  }
  t.after(stop);
  return { stop, log: () => log };
}

async function startMemory(t, dir, extraEnv = {}) {
  const port = await tempPort();
  const env = { PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}), FISH_MEMORY_TOKEN: token, FISH_MEMORY_PORT: String(port),
    FISH_MEMORY_DATA_DIR: dir, ...extraEnv };
  const processHandle = startChild(t, process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], { env });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${base}/healthz`)).ok, processHandle.log);
  const call = async (path, body, { method = body ? 'POST' : 'GET', authenticated = true } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: {
      'content-type': 'application/json', ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
    }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { call, base, ...processHandle };
}

async function getBackup(memory, dshConfig = null, category = 'all') {
  const response = await fetch(memory.base + '/v1/backup', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ dshConfig, category }),
  });
  assert.equal(response.status, 200, response.ok ? '' : await response.text());
  assert.equal(response.headers.get('Content-Type'), 'application/zip');
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha256').update(archive).digest('hex'), response.headers.get('X-Fish-Backup-Sha256'));
  const entries = new Map();
  const zip = await yauzl.fromBufferPromise(archive, { strictFileNames: true });
  for await (const entry of zip.eachEntry()) {
    if (entry.fileName.endsWith('/')) continue;
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    entries.set(entry.fileName, Buffer.concat(chunks));
  }
  const manifest = JSON.parse(entries.get('backup-manifest.json'));
  for (const file of manifest.files.filter(item => item.sha256)) {
    assert.equal(createHash('sha256').update(entries.get(file.path)).digest('hex'), file.sha256);
  }
  assert.equal(Number(response.headers.get('X-Fish-Backup-Dimensions')), manifest.dimensions);
  return { entries, manifest, archive };
}

const food = { requestId: 'r1', key: 'food.yogurt', text: '我喜欢草莓酸奶', kind: 'preference' };

test('会话、身份、中文召回、修订和分日冷档通过正常 HTTP 路径持久化', async t => {
  const dir = await tempDir();
  await writeFile(join(dir, 'identity.md'), '测试 Plastic memories 的身份 {{literal}}');
  const memory = await startMemory(t, dir);
  const { call } = memory;
  assert.equal((await call('/v1/status', null, { authenticated: false })).status, 401);
  assert.equal((await call('/v1/status')).body.vector.state, 'disabled');
  assert.deepEqual((await call('/v1/remember', food)).body, { key: food.key, revision: 1, changed: true });
  const revise = { ...food, text: '我喜欢桃子酸奶', requestId: 'r2', expectedRevision: 1 };
  assert.equal((await call('/v1/remember', revise)).body.revision, 2);
  assert.equal((await call('/v1/remember', food)).body.revision, 1);
  assert.equal((await call('/v1/remember', { ...food, text: '不同内容' })).status, 409);
  await call('/v1/remember', { key: 'open.weekend', requestId: 'r3', text: '周末一起看蓝鲸纪录片', kind: 'open_thread' });
  const recall = (await call('/v1/context', { query: '我喜欢什么酸奶？' })).body;
  assert.equal(recall.mode, 'keyword');
  assert.match(recall.context, /身份 \{\{literal\}\}/);
  assert.equal(recall.memories[0].text, revise.text);
  assert.doesNotMatch(recall.context, /草莓/);
  assert.equal(recall.openThreads.length, 0);
  assert.equal((await call('/v1/context', { query: '周末看蓝鲸纪录片' })).body.openThreads[0].key, 'open.weekend');
  const extracted = { requestId: 'extract-1', key: food.key, text: '自动提取的草莓酸奶偏好', origin: 'dsh-extracted',
    sessionId: 'session-test', turnId: '4', eventAt: '2026-11-17T05:00:00Z' };
  assert.equal((await call('/v1/remember', extracted)).body.changed, false);
  assert.equal((await call('/v1/remember', { ...extracted, key: 'pet.cat', text: '养了一只黑猫', requestId: 'extract-2' })).body.changed, true);
  assert.equal((await call('/v1/context', { query: '养的是什么猫，黑猫吗？' })).body.memories[0].origin, 'dsh-extracted');
  assert.equal((await call('/v1/context', { query: '在吗？' })).body.mode, 'hot');
  const turn = { sessionId: 'session-test', turnId: '5', user: '好久不见', assistant: '欢迎回来' };
  assert.equal((await call('/v1/turns', turn)).body.created, true);
  assert.equal((await call('/v1/turns', turn)).body.created, false);
  assert.equal((await call('/v1/turns', { ...turn, assistant: '另一份回合' })).status, 409);
  const day = '/v1/archives/2026-11-17';
  const markdown = '# 今天\n\n一起看了纪录片。';
  assert.equal((await call(day, { markdown }, { method: 'PUT' })).body.saved, true);
  assert.equal((await call('/v1/archives/2026-02-31')).status, 400);
  await memory.stop();

  const reopened = await startMemory(t, dir);
  assert.equal((await reopened.call(day)).body.markdown, `${markdown}\n`);
  const saved = await reopened.call('/v1/turns?sessionId=session-test&turnId=5');
  assert.equal(saved.body.assistant_text, turn.assistant);
  assert.equal((await reopened.call('/v1/forget', { requestId: 'r4', key: food.key, expectedRevision: 2 })).body.changed, true);
  assert.equal((await reopened.call('/v1/remember', { ...extracted, requestId: 'extract-3' })).body.changed, false);
  assert.equal((await reopened.call('/v1/context', { query: '桃子酸奶' })).body.memories.length, 0);
});

test('llama.cpp 重排请求使用所选模型，失败时重新计算保守召回', async t => {
  const dir = await tempDir();
  let reranking = true;
  let loading = true;
  let rerankRequests = 0;
  let target;
  const ranker = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: [{ id: 'qwen3-reranker-4b', meta: loading ? null : {} }] }));
    }
    if (req.method === 'GET' && req.url === '/v1/health' && loading) {
      return res.writeHead(503).end(JSON.stringify({ error: { type: 'unavailable_error', message: 'Loading model' } }));
    }
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.url, '/v1/rerank');
    assert.equal(body.model, 'qwen3-reranker-4b');
    assert.equal(body.query, '酸奶');
    assert.equal(body.top_n, 2);
    rerankRequests += 1;
    if (!reranking) return res.writeHead(503).end();
    target = body.documents[1];
    res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.93 }, { index: 0, relevance_score: 0.4 }] }));
  });
  const port = await listen(ranker);
  t.after(() => new Promise(resolve => ranker.close(resolve)));
  const { call } = await startMemory(t, dir, { FISH_MEMORY_RERANK_URL: `http://127.0.0.1:${port}/v1`,
    FISH_MEMORY_RERANK_MODEL: 'qwen3-reranker-4b' });
  const lamps = async () => (await call('/v1/overview-status', {})).body.lights;
  assert.equal((await lamps()).reranking.state, 'starting');
  loading = false;
  assert.equal((await lamps()).reranking.state, 'ready');
  assert.equal(rerankRequests, 0);
  await call('/v1/remember', food);
  await call('/v1/remember', { ...food, kind: 'event', key: 'event.yogurt', requestId: 'r2', text: '超市买了桃子酸奶' });
  const result = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(result.reranked, true);
  assert.equal(result.memories[0].text, target);
  reranking = false;
  const fallback = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(fallback.reranked, false);
  assert.equal(fallback.memories.length, 2);
  assert.equal(fallback.strategy, 'conservative_fallback');
  assert(fallback.trace.candidates.every(row => row.rerankScore === null));
  assert.equal((await lamps()).reranking.state, 'fault');
  reranking = true;
  await call('/v1/context', { query: '酸奶' });
  assert.equal((await lamps()).reranking.state, 'ready');
});

test('概览使用经认证的 DSH 回报更新绑定和提取状态', async t => {
  const { call } = await startMemory(t, await tempDir());
  const sessionIds = ['fixture-session', 'second-session'];
  const lamp = async (request = {}) => (await call('/v1/overview-status', request)).body.lights;
  const configured = { sessionIds, extractionEnabled: true };
  const states = lights => [lights.sessions.state, lights.extraction.state];
  const report = (extraction, binding = 'ready') => ({ instanceId: 'fixture-plugin',
    sessions: [{ id: sessionIds[0], binding, extraction }] });

  assert.deepEqual(states(await lamp()), ['off', 'off']);
  assert.deepEqual(states(await lamp(configured)), ['idle', 'idle']);
  assert.equal((await call('/v1/dsh-status', report('ready'), { authenticated: false })).status, 401);
  assert.equal((await call('/v1/dsh-status', report('bogus'))).status, 400);
  assert.equal((await call('/v1/dsh-status', report('pending'))).status, 200);
  const pending = await lamp(configured);
  assert.deepEqual(states(pending), ['partial', 'partial']);
  assert.equal(pending.sessions.online, 1);
  assert.equal(pending.sessions.total, 2);
  assert.match(pending.sessions.detail, /在线 1\/2/);
  assert(pending.sessions.lastHeartbeatAt);
  assert.equal((await call('/v1/dsh-status', report('starting'))).status, 200);
  assert.deepEqual(states(await lamp(configured)), ['partial', 'partial']);
  await call('/v1/dsh-status', report('ready'));
  assert.deepEqual(states(await lamp(configured)), ['partial', 'partial']);
  await call('/v1/dsh-status', { instanceId: 'second-plugin',
    sessions: [{ id: sessionIds[1], binding: 'ready', extraction: 'ready' }] });
  assert.deepEqual(states(await lamp(configured)), ['ready', 'ready']);
  const failed = report('fault', 'fault');
  const error = { stage: 'extraction-write', at: '2026-11-21T02:00:00.000Z' };
  const chat = { stage: 'after_tool', code: 'TRANSPORT', turn: 2, step: 2, toolResults: 1, at: error.at };
  failed.sessions[0].lastChatInterruption = chat;
  failed.sessions[0].lastError = error;
  await call('/v1/dsh-status', failed);
  assert.deepEqual(states(await lamp(configured)), ['fault', 'fault']);
  assert.deepEqual((await lamp(configured)).sessions.entries[0].lastError, error);
  assert.deepEqual(states(await lamp({ sessionIds: ['another-session'], extractionEnabled: false })), ['idle', 'off']);
  await call('/v1/dsh-status', { instanceId: 'fixture-plugin', sessions: [] });
  await call('/v1/dsh-status', { instanceId: 'second-plugin', sessions: [] });
  assert.deepEqual(states(await lamp(configured)), ['idle', 'idle']);
  assert.deepEqual((await lamp(configured)).sessions.entries[0].lastError, error);
  assert.deepEqual((await lamp(configured)).sessions.entries[0].lastChatInterruption, chat);
  failed.sessions[0].lastChatInterruption = { ...chat, code: 'untrusted private text' };
  assert.equal((await call('/v1/dsh-status', failed)).status, 400);
  assert.deepEqual(states(await lamp()), ['off', 'off']);
});

test('心跳过期保留上次时间和错误，当前不再显示故障或就绪', () => {
  let now = Date.parse('2026-11-21T02:00:00Z');
  const health = createHealthOverview({ companion: 'fish' }, {}, () => now);
  health.reportDSH('plugin', [{ id: 'session', binding: 'ready', extraction: 'fault' }]);
  assert.equal(health.sessionHealth(['session'], true).extraction.state, 'fault');
  now += 25000;
  const { sessions, extraction } = health.sessionHealth(['session'], true);
  assert.equal(sessions.online, 0);
  assert.equal(sessions.state, 'idle');
  assert.equal(sessions.entries[0].state, 'expired');
  assert.equal(sessions.entries[0].lastError.stage, 'extraction');
  assert.equal(sessions.lastHeartbeatAt, '2026-11-21T02:00:00.000Z');
  assert.equal(extraction.state, 'idle');
});

test('记忆服务独立检查 Qdrant，会话查询只返回绑定和提取状态', async t => {
  let healthy = true;
  let storageRequests = 0;
  const qdrant = createServer((req, res) => {
    if (req.url !== '/collections' || req.headers['api-key'] !== 'test-qdrant-key') {
      return res.writeHead(401).end();
    }
    storageRequests++;
    if (!healthy) return res.writeHead(503).end();
    res.end(JSON.stringify({ status: 'ok', result: { collections: [] } }));
  });
  const port = await listen(qdrant);
  t.after(() => new Promise(resolve => qdrant.close(resolve)));
  const { call } = await startMemory(t, await tempDir(), {
    FISH_MEMORY_QDRANT_URL: `http://127.0.0.1:${port}`, FISH_MEMORY_QDRANT_KEY: 'test-qdrant-key',
  });
  const anonymous = { authenticated: false };
  const sessionRequest = { sessionIds: ['fixture-session'], sessionOnly: true };
  assert.deepEqual((await call('/healthz', null, anonymous)).body, { ok: true });
  assert.equal((await call('/v1/overview-status', sessionRequest, anonymous)).status, 401);
  const { lights } = (await call('/v1/overview-status', sessionRequest)).body;
  assert.deepEqual(Object.keys(lights).sort(), ['extraction', 'sessions']);
  assert.equal(lights.sessions.state, 'idle');
  assert.equal(storageRequests, 0);
  assert.equal((await call('/healthz?storage=1', null, anonymous)).body.storage.state, 'ready');
  healthy = false;
  assert.equal((await call('/healthz?storage=1', null, anonymous)).body.storage.state, 'fault');
  assert.equal(storageRequests, 2);
});

test('全量备份保留设置和层级，复制有效 SQLite，排除模型权重与 WAL', async t => {
  const dir = await tempDir();
  const settings = join(dir, 'settings');
  const archives = join(dir, 'cold');
  const data = join(dir, 'memory');
  await mkdir(join(settings, 'nested', 'models'), { recursive: true });
  await mkdir(join(archives, '2026', '11'), { recursive: true });
  await writeFile(join(settings, 'nested', 'identity.md'), 'fixture identity');
  await writeFile(join(settings, 'nested', 'models', 'embedder.gguf'), 'downloadable');
  await writeFile(join(settings, 'nested', 'models', 'config.json'), '{"model":"fixture"}');
  await writeFile(join(archives, '2026', '11', 'day.md'), 'fixture cold archive');
  const memory = await startMemory(t, data, {
    FISH_MEMORY_CONFIG_DIR: settings, FISH_MEMORY_ARCHIVE_DIR: archives,
    FISH_MEMORY_IDENTITY: join(settings, 'nested', 'identity.md'),
  });
  assert.equal((await memory.call('/v1/backup', {}, { authenticated: false })).status, 401);
  assert.equal((await memory.call('/v1/backup', { dshConfig: { token: 'other', sessionIds: [] } })).status, 400);
  await memory.call('/v1/remember', food);
  const dshConfig = { token, serviceUrl: memory.base, sessionIds: ['session-test'], extraction: { enabled: true } };
  await memory.call('/v1/turns', { sessionId: 'session-test', turnId: '1', user: '你好', assistant: '欢迎回来' });
  const { entries, manifest } = await getBackup(memory, dshConfig);
  assert.deepEqual(JSON.parse(entries.get('.dsh/fish-buddy-memory.json')), dshConfig);
  assert.equal(entries.get('external/archive/2026/11/day.md').toString(), 'fixture cold archive');
  assert.equal(entries.get('config/nested/identity.md').toString(), 'fixture identity');
  assert(entries.has('config/nested/models/config.json'));
  assert(!entries.has('config/nested/models/embedder.gguf'));
  assert(!entries.has('data/fish-memory.sqlite-wal'));
  assert(!entries.has('data/fish-memory.sqlite-shm'));
  assert.deepEqual(manifest.collections, []);
  assert.equal(JSON.parse(entries.get('runtime/service-settings.json')).environment.FISH_MEMORY_TOKEN, token);
  const restored = join(dir, 'restored.sqlite');
  await writeFile(restored, entries.get('data/fish-memory.sqlite'));
  const sqlite = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(sqlite.prepare('SELECT text FROM memories WHERE key = ?').get(food.key).text, food.text);
    assert.equal(sqlite.prepare('SELECT assistant_text FROM turns').get().assistant_text, '欢迎回来');
  } finally { sqlite.close(); }
});

const qdrantBin = process.env.FISH_MEMORY_TEST_QDRANT_BIN;

test('一次性 Qdrant 服务完成向量召回、断线降级、恢复补写和删除', { skip: !qdrantBin }, async t => {
  const dir = await tempDir();
  const qdrantPort = await tempPort();
  const settings = join(dir, 'qdrant-test.yaml');
  await writeFile(settings, `telemetry_disabled: true\nservice:\n  host: 127.0.0.1\n  http_port: ${qdrantPort}\n  grpc_port: null\nstorage:\n  storage_path: ${JSON.stringify(join(dir, 'qdrant-data'))}\n  snapshots_path: ${JSON.stringify(join(dir, 'snapshots'))}\n`);
  const startQdrant = () => startChild(t, qdrantBin, ['--config-path', settings], { cwd: dir, env: { PATH: process.env.PATH } });
  const qdrant = startQdrant();
  const address = `http://127.0.0.1:${qdrantPort}`;
  await waitFor(async () => (await fetch(`${address}/healthz`)).ok, qdrant.log);
  const collections = async () => (await (await fetch(`${address}/collections`)).json()).result.collections;
  assert.deepEqual(await collections(), []);

  let embeddingsAvailable = true;
  const embed = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      return embeddingsAvailable ? res.end(JSON.stringify({ data: [{ id: 'fixture', meta: { n_embd: 3 } }] }))
        : res.writeHead(503).end();
    }
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!embeddingsAvailable) return res.writeHead(503).end();
    assert.equal(req.url, '/v1/embeddings');
    assert.equal(body.model, 'fixture');
    const vector = /草莓|甜点/.test(body.input) ? [1, 0, 0] : [0, 1, 0];
    res.end(JSON.stringify({ data: [{ embedding: vector }] }));
  });
  const embedPort = await listen(embed);
  t.after(() => new Promise(resolve => embed.close(resolve)));
  const memory = await startMemory(t, join(dir, 'memory'), { FISH_MEMORY_QDRANT_URL: address,
    FISH_MEMORY_EMBED_URL: `http://127.0.0.1:${embedPort}/v1`, FISH_MEMORY_EMBED_MODEL: 'fixture', FISH_MEMORY_EMBED_DIM: '3' });
  const { call } = memory;
  const states = async () => {
    const { lights } = (await call('/v1/overview-status', {})).body;
    return [lights.memory.state, lights.embedding.state];
  };
  const indexed = () => waitFor(async () => {
    const { vector } = (await call('/v1/status')).body;
    return vector.state === 'ready' && vector.pending === 0 && vector;
  }, memory.log);
  await call('/v1/remember', food);
  const vector = await indexed();
  assert.deepEqual(await states(), ['ready', 'ready']);
  assert.match(vector.collection, /^fish_buddy_fish_[0-9a-f]+_warm_v1$/);
  assert.deepEqual(await collections(), [{ name: vector.collection }]);
  const semantic = (await call('/v1/context', { query: '餐后甜点' })).body;
  assert.equal(semantic.mode, 'hybrid');
  assert.equal(semantic.memories[0].text, food.text);

  const foreign = 'fish_buddy_other_0123456789abcdef_warm_v1';
  const foreignCreated = await fetch(address + '/collections/' + foreign, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vectors: { size: 3, distance: 'Cosine' }, metadata: { store_id: 'foreign' } }),
  });
  assert.equal(foreignCreated.status, 200);
  const backup = await getBackup(memory);
  assert.deepEqual(backup.manifest.collections.map(item => item.name), [vector.collection]);
  const [snapshot] = backup.manifest.collections;
  assert(backup.entries.get(snapshot.path).length > 0);
  const vectorZip = await getBackup(memory, null, 'vectors');
  const filename = join(dir, 'vectors.zip');
  await writeFile(filename, vectorZip.archive);
  assert.equal(vectorZip.entries.size, 2);
  const recovered = await restoreBackup(filename, join(dir, 'restore'));
  assert.equal(recovered.snapshots, 1);
  const freshAddress = await startTestQdrant(t, join(dir, 'fresh-qdrant'));
  const member = vectorZip.manifest.collections[0].path;
  const upload = new FormData();
  upload.set('snapshot', new Blob([await readFile(join(recovered.directory, member))]), 'restored.snapshot');
  const restoredVector = await fetch(freshAddress + '/collections/' + vector.collection + '/snapshots/upload?priority=snapshot', {
    method: 'POST', body: upload,
  });
  assert.equal(restoredVector.status, 200, await restoredVector.text());
  const restoredInfo = await (await fetch(freshAddress + '/collections/' + vector.collection)).json();
  assert.equal(restoredInfo.result.points_count, 1);
  const snapshots = await (await fetch(address + '/collections/' + vector.collection + '/snapshots')).json();
  assert.deepEqual(snapshots.result, []);

  embeddingsAvailable = false;
  const revise = { ...food, requestId: 'r2', text: '更喜欢冰红茶', expectedRevision: 1 };
  await call('/v1/remember', revise);
  const fallback = (await call('/v1/context', { query: '哪种冰红茶' })).body;
  assert.equal(fallback.mode, 'keyword');
  assert.equal(fallback.memories[0].text, revise.text);
  assert.equal((await call('/v1/status')).body.vector.pending, 1);
  assert.deepEqual(await states(), ['ready', 'fault']);
  await qdrant.stop();
  assert.deepEqual(await states(), ['fault', 'fault']);
  const unavailableBackup = await call('/v1/backup', {});
  assert.equal(unavailableBackup.status, 503);
  assert.match(unavailableBackup.body.error, /Qdrant/);
  embeddingsAvailable = true;
  assert.equal((await call('/v1/context', { query: '哪种冰红茶' })).body.mode, 'keyword');
  const restored = startQdrant();
  await waitFor(async () => (await fetch(`${address}/healthz`)).ok, restored.log);
  await indexed();
  assert.deepEqual(await states(), ['ready', 'ready']);
  assert.equal((await call('/v1/context', { query: '餐后甜点' })).body.memories.length, 0);
  await call('/v1/forget', { key: food.key, requestId: 'r3', expectedRevision: 2 });
  await indexed();
  const collectionInfo = await fetch(`${address}/collections/${vector.collection}`).then(res => res.json());
  assert.equal(collectionInfo.result.points_count, 0);
});
