import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { viewerRoute } from '../src/viewer.mjs';
import { tempDir, startMemory, startSetup, token } from './helpers.mjs';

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
