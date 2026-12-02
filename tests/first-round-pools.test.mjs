import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { tempDir, startMemory } from './helpers.mjs';

test('相同事实键与回合坐标在多池中保持证据、版本、冲突、原文和召回记录隔离', async t => {
  const { call } = await startMemory(t, await tempDir());
  await call('/v1/pools', { name: 'second' });
  const second = (path, body) => call(path, body, { headers: { 'x-fish-memory-pool': 'second' } });
  const one = '我喜欢草莓酸奶', two = '我偏好蓝莓酸奶';
  const turn = { sessionId: 'same-session', turnId: '1', assistant: '记住了', eventAt: '2026-11-01T00:00:00Z' };
  await call('/v1/turns', { ...turn, user: one });
  await second('/v1/turns', { ...turn, user: two });
  const base = { requestId: 'same-request', key: 'preference.drink', kind: 'preference', eventAt: turn.eventAt,
    sessionId: turn.sessionId, turnId: turn.turnId };
  assert.equal((await call('/v1/remember', { ...base, text: one, evidence: one })).status, 200);
  assert.equal((await second('/v1/remember', { ...base, text: two, evidence: two })).status, 200);
  assert.equal((await second('/v1/remember', { ...base, requestId: 'wrong-ref', text: one, evidence: one, sourceText: one })).status, 400);
  const detail = '/v1/memory?key=preference.drink';
  assert.equal((await call(detail)).body.versions[0].evidence[0].quote, one);
  assert.equal((await second(detail)).body.versions[0].evidence[0].quote, two);
  const pending = (await second('/v1/remember', { ...base, requestId: 'conflict', text: '现在喜欢桃子酸奶', origin: 'dsh-extracted',
    eventAt: '2026-11-02T00:00:00Z', turnId: '2' })).body.pendingConflict;
  const accept = { requestId: 'accept', conflictId: pending, resolution: 'accept', expectedRevision: 1 };
  assert.equal((await call('/v1/conflicts/resolve', accept)).status, 404);
  assert.equal((await second('/v1/conflicts/resolve', accept)).body.revision, 2);
  assert.equal((await call(detail)).body.current.revision, 1);
  const hits = (await second('/v1/history/search', { query: '蓝莓' })).body.hits;
  assert.equal(hits.length, 2);
  assert.equal(hits.filter(hit => hit.volume).length, 1);
  assert.match((await second('/v1/history/expand', { documentId: hits[0].documentId })).body.text, /蓝莓/);
  for (const hit of hits) assert.doesNotMatch((await call('/v1/history/expand', { documentId: hit.documentId })).body.text ?? '', /蓝莓/);
  await second('/v1/context', { query: '桃子酸奶' });
  assert.equal((await second('/v1/recalls')).body.traces.length, 1);
  assert.equal((await call('/v1/recalls')).body.traces.length, 0);
});
