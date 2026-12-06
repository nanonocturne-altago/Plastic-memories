import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import { loadConfig, validPoolName } from '../src/config.mjs';
import { openMemoryPools } from '../src/pools.mjs';
import { readConsoleState, saveConsoleState } from '../src/console-state.mjs';
import { openStore } from '../src/store.mjs';
import { apply } from '../dsh/index.mjs';
import { tempDir } from './helpers.mjs';

const token = 'test-only-multiple-memory-pools-26';

test('数据目录独占，在原实例关闭、死进程或损坏锁后可重新打开', async () => {
  const root = await tempDir(), file = join(root, '.memory-service.lock');
  const config = loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_DATA_DIR: root });
  const foreign = JSON.stringify({ pid: process.pid, instanceId: 'peer', host: 'other-' + process.pid + '.invalid' });
  await writeFile(file, foreign);
  await assert.rejects(openMemoryPools(config), /另一记忆服务实例占用/);
  assert.equal(await readFile(file, 'utf8'), foreign);
  const previous = JSON.stringify({ pid: process.pid, instanceId: 'previous-run', startedAt: '2000-01-01T00:00:00Z' });
  await writeFile(file, previous);
  await writeFile(join(root, '.memory-service.claim-' + process.pid + '-00000000-0000-0000-0000-000000000001'), previous);
  const attempts = await Promise.allSettled([openMemoryPools(config), openMemoryPools(config)]);
  const [winner] = attempts.filter(result => result.status === 'fulfilled');
  const [loser] = attempts.filter(result => result.status === 'rejected');
  assert.match(loser.reason.message, /另一记忆服务实例占用/);
  const first = winner.value;
  try {
    const owner = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.match(owner.instanceId, /^[0-9a-f-]{36}$/);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(openMemoryPools(config), /另一记忆服务实例占用/);
  } finally { await first.close(); }
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const exited = spawn(process.execPath, ['-e', '']);
  await once(exited, 'close');
  for (const stale of [JSON.stringify({ pid: exited.pid }), JSON.stringify({ pid: process.pid }), '{']) {
    await writeFile(file, stale);
    const next = await openMemoryPools(config);
    try {
      await first.close();
      assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, process.pid);
    } finally { await next.close(); }
  }
  await writeFile(join(root, 'memory-pools.json'), '{}');
  await assert.rejects(openMemoryPools(config), /记忆池目录格式无效/);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

test('旧控制台偏好仍可读取，重新保存剥离明文凭据并保留普通设置', async () => {
  const dir = await tempDir(), file = join(dir, 'config', 'console-state.json');
  const state = await readConsoleState(dir);
  state.preferences = { service: { localToken: 'private-local', qdrantKey: 'private-qdrant' },
    dsh: { token: 'private-token' }, models: { embedKey: 'private-embed', rerankKey: 'private-rerank',
      pageKey: 'private-page', connections: { embed: { external: { url: 'https://example.test', key: 'private-picker' } } } },
    memories: { key: 'visible-memory' } };
  await mkdir(join(dir, 'config'));
  await writeFile(file, JSON.stringify(state));
  const legacy = await readConsoleState(dir);
  assert.equal(legacy.preferences.dsh.token, 'private-token');
  const saved = await saveConsoleState(legacy, dir);
  assert.doesNotMatch(await readFile(file, 'utf8'), /private-/);
  assert.deepEqual(saved.preferences, { service: {}, dsh: {}, models: {
    connections: { embed: { external: { url: 'https://example.test' } } }
  }, memories: { key: 'visible-memory' } });
});

test('池名排除完整的 Windows 设备名，保留合法前缀名称', () => {
  for (const name of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9']) {
    assert.equal(validPoolName(name), false, name);
  }
  for (const name of ['console', 'fish', 'com10', 'aux-notes']) {
    assert.equal(validPoolName(name), true, name);
  }
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server;
}

async function memory(t, root, settings = {}) {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}), FISH_MEMORY_TOKEN: token, FISH_MEMORY_DATA_DIR: root, FISH_MEMORY_PORT: String(port), ...settings },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  };
  t.after(stop);
  const base = `http://127.0.0.1:${port}`;
  for (let retry = 0; retry < 100; retry++) {
    try { if ((await fetch(base + '/healthz')).ok) break; }
    catch { /* Wait for this test's child process. */ }
    if (retry === 99) assert.fail(log);
    await setTimeout(30);
  }
  const call = async (path, body, pool) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
        ...(pool ? { 'x-fish-memory-pool': pool } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { base, call, stop };
}

test('记忆池并发创建、隔离、旧默认路径和重启保留，全量备份包含每个池的有效 SQLite', async t => {
  const root = await tempDir();
  const legacy = openStore(join(root, 'fish-memory.sqlite'));
  const legacyId = legacy.id;
  legacy.close();
  const first = await memory(t, root);
  assert.equal((await fetch(first.base + '/v1/pools')).status, 401);
  assert.equal((await first.call('/v1/remember', { requestId: 'r1', key: 'drink', text: 'fish 喜欢茶' })).status, 200);
  const creations = await Promise.all(['sakana', 'work', 'sakana'].map(name => first.call('/v1/pools', { name })));
  assert.ok(creations.every(result => result.status === 200));
  const list = (await first.call('/v1/pools')).body.pools;
  assert.deepEqual(list.map(pool => pool.name).sort(), ['fish', 'sakana', 'work']);
  assert.equal(new Set(list.map(pool => pool.storeId)).size, 3);
  assert.equal(list.find(pool => pool.name === 'fish').storeId, legacyId);
  assert.equal((await first.call('/v1/pools', { name: '../foreign' })).status, 400);
  assert.equal((await first.call('/v1/status', null, 'foreign')).status, 404);
  assert.equal((await first.call('/v1/remember', { requestId: 'r1', key: 'drink', text: 'sakana 喜欢咖啡' }, 'sakana')).status, 200);
  const facts = async (service, pool) => (await service.call('/v1/memory?key=drink', null, pool)).body.current.text;
  assert.equal(await facts(first, 'fish'), 'fish 喜欢茶');
  assert.equal(await facts(first, 'sakana'), 'sakana 喜欢咖啡');
  assert.equal((await first.call('/v1/memory?key=drink', null, 'work')).status, 404);
  const report = pool => first.call('/v1/dsh-status', { instanceId: 'dsh-test',
    sessions: [{ id: pool + '-session', binding: 'ready', extraction: 'off' }] }, pool);
  await report('fish');
  await report('sakana');
  const overview = await first.call('/v1/overview-status', { sessionIds: ['fish-session', 'sakana-session'],
    pools: [{ name: 'fish', sessionIds: ['fish-session'] }, { name: 'sakana', sessionIds: ['sakana-session'] }],
    sessionOnly: true, extractionEnabled: false });
  assert.equal(overview.body.lights.sessions.state, 'ready');
  assert.equal(overview.body.lights.extraction.state, 'off');

  const response = await fetch(first.base + '/v1/backup', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' });
  assert.equal(response.status, 200);
  const zip = await yauzl.fromBufferPromise(Buffer.from(await response.arrayBuffer()));
  const entries = new Map();
  for await (const entry of zip.eachEntry()) {
    if (entry.fileName.endsWith('/')) continue;
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    entries.set(entry.fileName, Buffer.concat(chunks));
  }
  assert.equal([...entries.keys()].some(name => /sqlite-(wal|shm)$/.test(name)), false);
  for (const [name, expected] of [['fish', 'fish 喜欢茶'], ['sakana', 'sakana 喜欢咖啡']]) {
    const member = name === 'fish' ? 'data/fish-memory.sqlite' : `data/pools/${name}/fish-memory.sqlite`;
    const restored = join(root, 'restored-' + name + '.sqlite');
    await writeFile(restored, entries.get(member));
    const db = new DatabaseSync(restored);
    assert.equal(db.prepare("SELECT text FROM memories WHERE key='drink'").get().text, expected);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    db.close();
  }
  const oldId = list.find(pool => pool.name === 'fish').storeId;
  await first.stop();
  const second = await memory(t, root);
  assert.equal((await second.call('/v1/pools')).body.pools.find(pool => pool.name === 'fish').storeId, oldId);
  assert.equal(await facts(second, 'sakana'), 'sakana 喜欢咖啡');
});

test('同一专用 Qdrant 的记忆池生成不同集合和归属，不接纳未登记的集合', async t => {
  const collections = new Map([['unrelated', { config: { metadata: { store_id: 'foreign' } }, points_count: 0 }]]);
  const server = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const match = /^\/collections\/([^/?]+)$/.exec(req.url);
    if (match && req.method === 'PUT') collections.set(match[1], { config: { params: { vectors: body.vectors }, metadata: body.metadata }, points_count: 0 });
    const result = match ? collections.get(match[1]) : null;
    res.writeHead(result ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: result ? 'ok' : 'error', result }));
  });
  const root = await tempDir();
  const instance = await memory(t, root, { FISH_MEMORY_POOLS: 'fish,sakana',
    FISH_MEMORY_QDRANT_URL: `http://127.0.0.1:${server.address().port}`,
    FISH_MEMORY_EMBED_URL: 'http://127.0.0.1:1/v1', FISH_MEMORY_EMBED_MODEL: 'test-qwen', FISH_MEMORY_EMBED_DIM: '4' });
  for (let retry = 0; retry < 100 && collections.size !== 3; retry++) await setTimeout(30);
  assert.equal(collections.size, 3);
  assert.equal(new Set([...collections.values()].map(info => info.config.metadata.store_id)).size, 3);
  const pools = (await instance.call('/v1/pools')).body.pools;
  assert.deepEqual(pools.map(pool => pool.name), ['fish', 'sakana']);
  for (const pool of pools) assert.match(pool.vector.collection, new RegExp('^fish_buddy_' + pool.name + '_'));
});

test('控制台持久化多池与逐条绑定，拒绝覆盖其他窗口更新', async t => {
  const root = await tempDir();
  await mkdir(join(root, 'config'));
  const state = await readConsoleState(root);
  state.pools.push('sakana');
  state.sessions.push({ pool: 'sakana', sessionId: 'session-one', selected: true, title: '会话标题', updatedAt: 1795000000000 });
  const saved = await saveConsoleState(state, root);
  assert.equal(saved.revision, 1);
  assert.deepEqual(await readConsoleState(root), saved);
  await assert.rejects(saveConsoleState(state, root), /其他窗口更新/);
  assert.deepEqual(await readConsoleState(root), saved);
});

test('控制台拒绝未知版本或重复的记忆池登记文件', async () => {
  const root = await tempDir();
  await mkdir(join(root, 'data'));
  const registry = join(root, 'data', 'memory-pools.json');
  for (const invalid of [{ version: 2, pools: ['fish', 'sakana'] }, { version: 1, pools: ['fish', 'fish'] }]) {
    await writeFile(registry, JSON.stringify(invalid));
    await assert.rejects(readConsoleState(root), /记忆池目录格式无效/u);
  }
  await writeFile(registry, JSON.stringify({ version: 1, pools: ['sakana', 'fish'] }));
  assert.deepEqual((await readConsoleState(root)).pools, ['sakana', 'fish']);
});

test('DSH 按池发送工具与心跳，旧单池配置继续使用默认池', async t => {
  const root = await tempDir();
  const observed = [];
  const server = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push({ path: req.url, pool: req.headers['x-fish-memory-pool'], body: JSON.parse(Buffer.concat(chunks)) });
    res.end(JSON.stringify({ key: 'test', revision: 1, memories: [], openThreads: [], context: '' }));
  });
  const path = join(root, 'dsh.json');
  const previous = process.env.FISH_MEMORY_DSH_CONFIG;
  process.env.FISH_MEMORY_DSH_CONFIG = path;
  t.after(() => {
    if (previous === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG;
    else process.env.FISH_MEMORY_DSH_CONFIG = previous;
  });
  for (const grouped of [true, false]) {
    observed.length = 0;
    await writeFile(path, JSON.stringify({ serviceUrl: `http://127.0.0.1:${server.address().port}`, token,
      sessionIds: ['fish-session', 'sakana-session'], extraction: { enabled: false },
      ...(grouped ? { pools: [{ name: 'fish', sessionIds: ['fish-session'] }, { name: 'sakana', sessionIds: ['sakana-session'] }] } : {}) }));
    const handlers = new Map();
    const tools = new Map();
    const cleanups = [];
    const agents = new Map(['fish-session', 'sakana-session'].map(id => [id, { id, session: { id }, ctx: {
      systemPrompt: { context: () => () => {} }, tools: { register(tool) { tools.set(id + ':' + tool.name, tool); return () => {}; } },
    } }]));
    apply({ agents, on: (name, fn) => handlers.set(name, fn), effect: fn => cleanups.push(fn()), logger: { warn: message => assert.fail(message) } });
    try {
      for (const agent of agents.values()) {
        handlers.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 'turn-one' } });
        handlers.get('session/event')(agent.session, { type: 'user/message', surfaceOp: 'append',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请记住测试内容' }] } });
        await tools.get(agent.id + ':fish_remember').execute({ key: 'test', text: '测试内容' },
          { agent, callId: agent.id, signal: new AbortController().signal });
      }
      const allPoolsReported = () => {
        const reported = new Set(observed.filter(item => item.path.endsWith('dsh-status')).map(item => item.pool));
        return grouped ? reported.has('fish') && reported.has('sakana') : reported.has(undefined);
      };
      for (let retry = 0; retry < 100 && !allPoolsReported(); retry++) await setTimeout(10);
      assert(allPoolsReported(), '尚未观察到所有绑定记忆池的心跳');
      for (const item of observed.filter(item => item.path.endsWith('remember'))) {
        assert.equal(item.pool, grouped ? item.body.sessionId.split('-')[0] : undefined);
      }
      for (const item of observed.filter(item => item.path.endsWith('dsh-status'))) {
        if (grouped) assert.ok(item.body.sessions.every(session => session.id.startsWith(item.pool)));
        else assert.equal(item.pool, undefined);
      }
    } finally { for (const cleanup of cleanups) cleanup(); }
  }
});
