import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { viewerRoute } from '../src/viewer.mjs';
import { tempDir, startMemory, startSetup, token } from './helpers.mjs';

test('控制台 JSON 与本地模型探测正常，拒绝未授权目标和元数据地址', async t => {
  const root = await tempDir();
  const metadata = 'http://169.254.169.254';
  await writeFile(join(root, '.env'), 'FISH_MEMORY_EMBED_URL=' + metadata);
  const { base } = await startSetup(t, root, join(root, 'pair.json'));
  const post = (url, configured) => fetch(base + '/api/models', { method: 'POST',
    headers: { Origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ base: url, configured }) });
  const model = createServer((req, res) => res.end(JSON.stringify({ path: req.url })));
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(() => new Promise(resolve => model.close(resolve)));
  assert.deepEqual(await (await post('http://127.0.0.1:' + model.address().port + '/v1', false)).json(),
    { code: 200, body: { path: '/v1/models' } });
  for (const url of [metadata, 'http://192.168.1.1', 'https://unconfigured.invalid', 'http://[::ffff:a9fe:a9fe]']) {
    assert.equal((await post(url, true)).status, 400, url);
  }
});

test('控制台保留请求头时限，长传输不设全局请求时限', async () => {
  const { server } = await import('../src/setup.mjs');
  if (!server.listening) await once(server, 'listening');
  try {
    assert.equal(server.headersTimeout, 5000);
    assert.equal(server.requestTimeout, 0);
    const base = 'http://127.0.0.1:' + server.address().port;
    const partial = request(base + '/api/console-state', { method: 'POST',
      headers: { Origin: base, 'content-type': 'application/json' } });
    partial.setTimeout(14000, () => partial.destroy(new Error('短 JSON 请求的读取时限未生效')));
    const stopped = once(partial, 'error');
    partial.write('{');
    const [error] = await stopped;
    assert.equal(error.code, 'ECONNRESET');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('查看界面通过已配对连接读写，桥接仅允许固定操作并保留并发检查', async t => {
  const dir = await tempDir(), memory = await startMemory(t, join(dir, 'data'));
  const paired = join(dir, 'paired.json');
  await writeFile(paired, JSON.stringify({ serviceUrl: memory.base, token, sessionIds: ['s1'] }));
  const setup = await startSetup(t, dir, paired);
  const response = await fetch(setup.base);
  const html = await response.text();
  assert.match(html, /memories.js/); assert.match(html, /memory-panel-history/);
  assert.equal((await fetch(setup.base + '/memories.js')).status, 200);
  const value = { requestId: 'viewer-add', key: 'fact.test', text: '用户住在上海', kind: 'fact', importance: 0.6, expectedRevision: 0 };
  assert.equal((await setup.call('remember', value)).body.revision, 1);
  assert.equal((await setup.call('list', { query: '上海' })).body.total, 1);
  assert.equal((await setup.call('detail', { key: value.key })).body.current.text, value.text);
  assert.equal((await setup.call('remember', { ...value, requestId: 'stale' })).status, 409);
  assert.equal((await setup.call('remember', { ...value, requestId: 'edit', expectedRevision: 1, text: '用户住在北京' })).status, 200);
  assert.equal((await setup.call('restore', { requestId: 'restore', key: value.key, revision: 1, expectedRevision: 2 })).body.revision, 3);
  assert.equal((await setup.call('recall', { query: '上海' })).body.memories[0].text, value.text);
  assert.equal((await setup.call('recalls')).body.traces.length, 1);
  assert.equal((await setup.call('stats')).body.active, 1);
  assert.equal((await setup.call('history')).status, 200);
  assert.equal((await setup.call('stats', {}, { headers: { Origin: 'https://foreign.invalid' } })).status, 403);
  assert.notEqual((await setup.call('/v1/backup')).status, 200);
  assert.throws(() => viewerRoute('constructor', {}));
  assert.throws(() => viewerRoute('list', { query: {} }));
  assert.deepEqual(viewerRoute('remember', { ...value, serviceUrl: 'http://foreign.invalid', origin: 'dsh-extracted' }).body, value);
  assert.equal((await memory.call('/v1/memory?key=fact.test')).body.current.revision, 3);
});

test('控制台读取实例的嵌入连接，已保存的地址和来源优先', async t => {
  const dir = await tempDir();
  const url = 'http://127.0.0.1:18436/v1';
  await writeFile(join(dir, 'fish-memory.env'), [
    'FISH_MEMORY_EMBED_URL=' + url, 'FISH_MEMORY_EMBED_MODEL=test-embed', 'FISH_MEMORY_EMBED_KEY=fixture-only',
    'FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES=1',
  ].join('\n'));
  const { base } = await startSetup(t, dir, join(dir, 'paired.json'));
  async function consoleState(payload = {}) {
    const response = await fetch(base + '/api/console-state', { method: 'POST',
      headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    return response.json();
  }
  let { state, deployedShortQueries } = await consoleState();
  assert.equal(deployedShortQueries, true);
  state.preferences = { models: { recallMode: 'keyword', reranking: false, rerankProtocol: 'chat' } };
  ({ state } = await consoleState({ state }));
  assert.deepEqual((await consoleState()).embeddingDefaults,
    { embedUrl: url, embedModel: 'test-embed', embedKey: 'fixture-only' });
  for (const saved of [{ embedUrl: '' }, { embedUrl: 'http://127.0.0.1:9999/v1' },
    { connections: { embed: { source: 'local' } } }]) {
    state.preferences.models = saved;
    ({ state } = await consoleState({ state }));
    const result = await consoleState();
    assert.equal(result.embeddingDefaults, undefined);
    assert.deepEqual(result.state.preferences.models, saved);
  }
});
