import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { startMemory, tempDir } from './helpers.mjs';

const story = { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'harbor', timelineId: 'main' }) } };
const basisPath = (traceId, key) => '/v1/recalls/basis?' + new URLSearchParams({ traceId, key });
async function ok(call, path, data, options) {
  const response = await call('/v1/' + path, data, options);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

test('同一版两次召回分别定位 A 和 B，更正、重启和遗忘后均不借用其他引文', async t => {
  const dir = await tempDir(), config = { FISH_MEMORY_POOLS: 'fish,second' };
  const service = await startMemory(t, dir, config);
  const { call } = service, key = 'visit', text = '用户参观了青瓷展览。';
  const quotes = ['周六我参观了青瓷展览。', '我确实去看过青瓷展览。'];
  const ids = [], traces = [];
  for (const [i, quote] of quotes.entries()) {
    const turnId = 'visit-' + i;
    await ok(call, 'turns', { sessionId: 's', turnId, user: quote, assistant: '收到。' });
    const write = await ok(call, 'remember', { key, requestId: turnId, sessionId: 's', turnId, expectedRevision: i,
      text, kind: 'event', metadata: { subject: 'user' }, evidence: [{ speaker: 'user', quote }] });
    assert.equal(write.revision, 1);
    const result = await ok(call, 'context', { query: '青瓷展览' });
    const selected = result.trace.candidates.find(row => row.selected);
    assert.equal(selected.revision, 1);
    assert.equal(result.memories[0].evidence.length, i + 1);
    const source = result.memories[0].evidence.find(e => e.turnId === turnId);
    assert.deepEqual(selected.evidenceIds, [source.evidenceId]);
    assert.match(source.evidenceId, /^[a-f0-9]{64}$/);
    assert(!JSON.stringify(result.trace).includes(quote));
    ids.push(source.evidenceId);
    traces.push(result.trace.id);
    await wait(5);
  }
  assert.notEqual(...ids);
  const corrected = '用户参观的是陶器展览。';
  await ok(call, 'manual-memory', { action: 'correct', requestId: 'change', key, text: corrected, expectedRevision: 1 });
  await service.stop();
  const { call: after } = await startMemory(t, dir, config);
  for (const [i, traceId] of traces.entries()) {
    const path = basisPath(traceId, key);
    const basis = (await after(path)).body;
    assert.equal(basis.state, 'ready');
    assert.deepEqual(basis.atRecall, { revision: 1, text });
    assert.deepEqual(basis.current, { revision: 2, deleted: false, text: corrected });
    assert.deepEqual(basis.evidence.map(e => [e.quote, e.evidenceId]), [[quotes[i], ids[i]]]);
    assert(basis.evidence[0].documentId);
    assert.equal((await after(path, undefined, { authenticated: false })).status, 401);
    assert.equal((await after(path, undefined, story)).status, 404);
    assert.equal((await after(path, undefined, { headers: { 'x-fish-memory-pool': 'second' } })).status, 404);
    assert.equal((await after(basisPath(traceId, 'different'))).status, 404);
  }
  await ok(after, 'forget', { key, expectedRevision: 2, requestId: 'forget' });
  await ok(after, 'remember', { key, expectedRevision: 3, requestId: 'reuse', text: '复用了同一个键。' });
  const saved = (await ok(after, 'recalls')).traces;
  for (const [i, id] of traces.entries()) {
    assert(!JSON.stringify(saved).includes(ids[i]));
    assert.deepEqual((await after(basisPath(id, key))).body, { state: 'forgotten' });
  }
});

test('剧情进度、集合地点和未完成约定都记录实际选中的修订号', async t => {
  const { call } = await startMemory(t, await tempDir());
  for (const [key, kind, relation, text, query] of [
    ['last', 'event', 'story.progress', '叶西把签纸收入封套。', '这章最后具体写到哪里？'],
    ['meet', 'fact', 'story.meeting', '叶西和迟野约在北门。', '在哪里集合？'],
    ['task', 'open_thread', null, '下周核对青瓷唱片。', '青瓷唱片'],
  ]) {
    await ok(call, 'remember', { requestId: key + '1', key, kind, text: '旧版' + text, metadata: relation ? { relation } : {} }, story);
    await ok(call, 'remember', { requestId: key + '2', key, kind, text, expectedRevision: 1, metadata: relation ? { relation } : {},
      sessionId: 's', turnId: key, sources: { user: text }, evidence: [{ speaker: 'user', quote: text }] }, story);
    const context = await ok(call, 'context', { query }, story);
    const trace = (await ok(call, 'recalls', undefined, story)).traces[0];
    const selected = trace.candidates.filter(row => row.selected);
    assert(selected.some(row => row.key === key));
    for (const row of [...context.memories, ...context.openThreads]) {
      assert.equal(selected.find(entry => entry.key === row.key).revision, row.revision);
    }
    const basis = (await call(basisPath(trace.id, key), undefined, story)).body;
    assert.deepEqual(basis.atRecall, { revision: 2, text });
    assert.equal(basis.evidence[0].quote, text);
  }
});

test('来源按实际显示预算记账，旧记录、未入选项、迟到的错引及过期记录均不推断', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const key = 'kite', scope = { mode: 'real' };
  const user = '我看到了竹叶纸鸢。' + '🌿'.repeat(130);
  const assistant = '我也看到了竹叶纸鸢。';
  store.remember({ key, text: '用户看到了竹叶纸鸢。', requestId: 'a', kind: 'event', importance: 0.6, sessionId: 's', turnId: 't',
    evidence: [{ speaker: 'user', quote: user, status: 'verified' }, { speaker: 'assistant', quote: assistant, status: 'verified' }] });
  const identityPath = join(await tempDir(), 'identity.md');
  const context = () => buildContext('竹叶纸鸢', { identityPath }, store, { search: async () => [] });
  const both = await context();
  const full = store.recallBasis(both.trace.id, key);
  assert.deepEqual(full.evidence.map(e => e.speaker), ['user', 'assistant']);
  assert.equal(full.evidenceTruncated, true);
  store.saveRecallBudget({ real: { evidenceChars: 128 } });
  const short = await context();
  assert(!short.context.includes('搭子证据'));
  const refs = store.recallBasis(short.trace.id, key).evidence;
  assert.deepEqual(refs.map(e => e.speaker), ['user']);
  const save = entry => store.recordRecall({ scope, query: '竹叶纸鸢', candidates: [{ key, selected: true, ...entry }] }).id;
  assert.deepEqual(store.recallBasis(save({}), key), { state: 'unversioned' });
  assert.equal(store.recallBasis(save({ revision: 1 }), key).evidence, null);
  assert.equal(store.recallBasis(save({ selected: false, revision: 1 }), key), null);
  assert.deepEqual(store.recallBasis(save({ revision: 1, evidenceIds: ['missing'] }), key).evidence, [{ status: 'unavailable' }]);
  store.saveTurn({ sessionId: 's', turnId: 't', user: '另一句话。', assistant });
  assert.deepEqual(store.recallBasis(short.trace.id, key).evidence, [{ status: 'mismatch' }]);
  for (let i = 0; i < 50; i++) save({ revision: 1 });
  assert.equal(store.traces().length, 50);
  assert.equal(store.recallBasis(short.trace.id, key), null);
  // A selection in flight when the forget committed must not reattach its ID.
  assert.equal(store.forget({ key, requestId: 'forget', expectedRevision: 1 }).changed, true);
  const late = save({ revision: 1, evidenceIds: [refs[0].evidenceId] });
  assert.deepEqual(store.recallBasis(late, key), { state: 'forgotten' });
  assert(!JSON.stringify(store.traces()).includes(refs[0].evidenceId));
});
