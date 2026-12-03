import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { restoreBackup } from '../src/restore-backup.mjs';
import { startMemory, startTestQdrant, tempDir, token } from './helpers.mjs';

const pack = JSON.parse(await readFile(new URL('../config/travel.example.json', import.meta.url)));
const query = '岚溪春游，最后落脚的地儿叫什么？';
const path = '/v1/query-lexicon';
function lex(service, pool, body, scope) {
  const headers = { 'x-fish-memory-pool': pool };
  if (scope) headers['x-fish-memory-context'] = JSON.stringify(scope);
  return service.call(path, body, { headers });
}
async function ok(promise) {
  const { status, body } = await promise;
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}

test('按池暂存、只读试跑、并发与幂等、逐条启停和跨池版本', async t => {
  const service = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'fish,other' });
  const call = body => lex(service, 'fish', body);
  const act = (action, expectedConfigRev, args = {}) => call({ action, expectedConfigRev, ...args });
  assert.equal((await service.call(path, { action: 'get' })).status, 400);
  assert.equal((await service.call(path, { action: 'get' }, { authenticated: false })).status, 401);
  const words = [['inn', '岚溪春游的住宿地点已改订苔纹旅舍。'], ['meet', '岚溪春游的集合地点现已撤回。']];
  for (const [key, text] of words) {
    await ok(service.call('/v1/turns', { sessionId: 's', turnId: key, user: text, assistant: '好' }));
    await ok(service.call('/v1/remember', { requestId: key, key, text, sessionId: 's', turnId: key, evidence: text }));
  }
  const recall = () => ok(service.call('/v1/context', { query }));
  const base = await recall();
  const staged = await ok(act('stage', 0, { text: JSON.stringify(pack) }));
  assert.equal(staged.active, null); assert.equal(staged.draft.id, pack.id);
  assert.deepEqual(await ok(act('stage', 0, { text: JSON.stringify(pack, null, 2) })), staged);
  assert.equal((await act('stage', 1, { text: JSON.stringify({ ...pack, name: '其他内容' }) })).status, 409);
  const invalid = await act('stage', 1, { text: JSON.stringify({ ...pack, name: ' ' }) });
  assert.equal(invalid.status, 400); assert(invalid.body.error.includes('$.name'));
  assert.deepEqual(await ok(act('get')), staged);
  assert.deepEqual((await recall()).memories, base.memories);
  const traces = () => ok(service.call('/v1/recalls'));
  const history = await traces();
  const preview = await ok(act('preview', 1, { query }));
  assert.deepEqual(preview.candidate.addedTerms, ['住宿地点']);
  assert.deepEqual(preview.candidate.matchedEntryIds, ['lodging']);
  assert(preview.removed.facts.some(f => f.key === 'meet'));
  assert(preview.removed.evidence.some(e => e.key === 'meet' && e.quote === words[1][1]));
  assert.deepEqual(await traces(), history);
  const isolated = await ok(lex(service, 'fish', { action: 'preview', query }, { mode: 'roleplay', worldId: 'w', timelineId: 't' }));
  assert.deepEqual(isolated.added.facts, []); assert.deepEqual(isolated.removed.evidence, []);
  assert.equal((await call({ action: 'preview', query, allowHistoryEvidence: true })).status, 400);
  await ok(act('activate', 1));
  assert.deepEqual((await recall()).memories.map(f => f.key), ['inn']);
  const writes = await Promise.all([act('toggle', 2, { entryId: 'lodging', enabled: false }), act('deactivate', 2)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  let state = await ok(act('get'));
  if (!state.active) {
    state = await ok(act('rollback', state.configRev, { id: pack.id, version: 1 }));
    state = await ok(act('toggle', state.configRev, { entryId: 'lodging', enabled: false }));
  }
  assert.deepEqual((await recall()).memories, base.memories);
  const portable = await ok(act('export'));
  assert.deepEqual(JSON.parse(portable.text), pack);
  await ok(lex(service, 'other', { action: 'stage', text: portable.text, expectedConfigRev: 0 }));
  const other = await ok(lex(service, 'other', { action: 'activate', expectedConfigRev: 1 }));
  assert.deepEqual(other.active.disabledEntries, []);
  state = await ok(act('stage', state.configRev, { text: JSON.stringify({ ...pack, version: 2 }) }));
  state = await ok(act('activate', state.configRev));
  const recorded = await traces();
  const reverse = await ok(act('preview', state.configRev, { query, id: pack.id, version: 1 }));
  assert(reverse.added.facts.some(f => f.key === 'meet'));
  assert(reverse.added.evidence.some(e => e.turnId === 'meet'));
  assert.deepEqual(await traces(), recorded);
  state = await ok(act('rollback', state.configRev, { id: pack.id, version: 1 }));
  assert.deepEqual(state.active.disabledEntries, ['lodging']);
  assert.equal((await act('deactivate', 0)).status, 409);
  assert.equal((await ok(act('deactivate', state.configRev))).active, null);
});

test('接管静态词表，重启与实际全量备份恢复保持版本、草稿、启停与召回', async t => {
  const root = await tempDir(), data = join(root, 'data'), directory = join(data, 'config/lexicons');
  const filename = join(directory, 'fish.json');
  await mkdir(directory, { recursive: true }); await writeFile(filename, JSON.stringify(pack));
  let service = await startMemory(t, data, { FISH_MEMORY_POOLS: 'fish,other' });
  const act = (action, expectedConfigRev, args = {}) => ok(lex(service, 'fish', { action, expectedConfigRev, ...args }));
  assert.equal((await act('get')).fromStatic, true);
  const v2 = { ...pack, version: 2, entries: [...pack.entries, { id: 'unused', aliases: ['其他说法'], addSearchTerms: ['集合地点'] }] };
  assert.equal((await act('stage', 0, { text: JSON.stringify(v2) })).active.version, 1);
  await act('activate', 1); await act('toggle', 2, { entryId: 'unused', enabled: false });
  await act('stage', 3, { text: JSON.stringify(pack) }); await act('discard', 4);
  await act('stage', 5, { text: JSON.stringify(pack) });
  await ok(service.call('/v1/remember', { requestId: 'seed', key: 'inn', text: '岚溪春游的住宿地点已改订苔纹旅舍。' }));
  const capture = async () => {
    const ctx = await ok(service.call('/v1/context', { query }));
    return { state: await act('get'), other: await ok(lex(service, 'other', { action: 'get' })),
      facts: ctx.memories, expansion: ctx.trace.lexicon, context: ctx.context };
  };
  const expected = await capture();
  assert.deepEqual(expected.state.active.disabledEntries, ['unused']);
  assert.equal(expected.state.draft.version, 1); assert.deepEqual(expected.facts.map(r => r.key), ['inn']);
  await service.stop(); await writeFile(filename, 'invalid legacy file');
  service = await startMemory(t, data); assert.deepEqual(await capture(), expected);
  const response = await fetch(service.base + '/v1/backup', { method: 'POST', headers: {
    authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{"category":"all"}' });
  assert.equal(response.status, 200, response.ok ? '' : await response.text());
  const file = join(root, 'full.zip'); await writeFile(file, Buffer.from(await response.arrayBuffer()));
  const restored = await restoreBackup(file, root);
  const envFile = join(restored.directory, restored.serviceConfig);
  service = await startMemory(t, null, {}, { envFile });
  assert.deepEqual(await capture(), expected);
  await act('deactivate', expected.state.configRev); await service.stop();
  service = await startMemory(t, null, {}, { envFile });
  assert.equal((await act('get')).active, null);
  assert.equal((await ok(service.call('/v1/context', { query }))).trace.lexicon, undefined);
});

test('混合召回试跑共用一次问句向量，失败不改动正式的维度读数和召回记录',
  { skip: !process.env.FISH_MEMORY_TEST_QDRANT_BIN }, async t => {
    const root = await tempDir(), qdrant = await startTestQdrant(t, join(root, 'qdrant'));
    let queryReads = 0;
    const provider = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { input } = JSON.parse(Buffer.concat(chunks));
      if (input === query) queryReads++;
      res.end(JSON.stringify({ data: [{ embedding: Array(input === query ? 33 : 32).fill(0.5) }] }));
    }).listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(() => new Promise(resolve => provider.close(resolve)));
    const service = await startMemory(t, join(root, 'data'), { FISH_MEMORY_QDRANT_URL: qdrant,
      FISH_MEMORY_EMBED_URL: 'http://127.0.0.1:' + provider.address().port, FISH_MEMORY_EMBED_MODEL: 'fixed',
      FISH_MEMORY_EMBED_DIM: '32' });
    await ok(service.call('/v1/remember', { requestId: 'inn', key: 'inn', text: '岚溪春游的住宿地点已改订苔纹旅舍。' }));
    const vector = async () => (await ok(service.call('/v1/status'))).vector;
    for (let i = 0; i < 120; i++) {
      const v = await vector();
      if (!v.pending && v.embedding.observedDimensions === 32) break;
      await delay(100);
    }
    const before = await vector();
    assert.equal(before.embedding.observedDimensions, 32);
    await ok(lex(service, 'fish', { action: 'stage', text: JSON.stringify(pack), expectedConfigRev: 0 }));
    const result = await ok(lex(service, 'fish', { action: 'preview', query, expectedConfigRev: 1 }));
    assert.deepEqual(result.candidate.addedTerms, ['住宿地点']);
    assert.equal(queryReads, 1);
    assert.deepEqual(await vector(), before);
    assert.deepEqual((await ok(service.call('/v1/recalls'))).traces, []);
  });
