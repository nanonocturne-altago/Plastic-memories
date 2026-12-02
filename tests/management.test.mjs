import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir, startMemory } from './helpers.mjs';

test('原句校验、冲突候选、并发更正、版本恢复及重启保持一致', async t => {
  const dir = await tempDir(), memory = await startMemory(t, dir), { call } = memory;
  const key = 'preference.drink', detail = () => call('/v1/memory?key=' + key);
  const initial = { requestId: 'manual', key, text: '用户喜欢草莓酸奶', kind: 'preference', importance: 0.7,
    eventAt: '2026-11-01T00:00:00Z', sessionId: 's1', turnId: '1', evidence: '我喜欢草莓酸奶', sourceText: '请记住，我喜欢草莓酸奶。' };
  assert.equal((await call('/v1/remember', { ...initial, evidence: '我喜欢苹果汁' })).status, 400);
  assert.equal((await call('/v1/remember', initial)).body.revision, 1);
  assert.equal((await detail()).body.versions[0].evidence[0].quote, initial.evidence);
  assert.equal((await call('/v1/remember', { ...initial, requestId: 'same-auto', origin: 'dsh-extracted',
    importance: 0.2, eventAt: '2026-11-02T00:00:00Z' })).body.changed, false);
  assert.equal((await detail()).body.current.origin, 'explicit');
  assert.equal((await detail()).body.current.importance, 0.7);
  const candidate = { ...initial, requestId: 'auto', text: '用户更喜欢蓝莓酸奶', origin: 'dsh-extracted',
    eventAt: '2026-11-02T00:00:00Z', turnId: '2', evidence: '现在更喜欢蓝莓酸奶', sourceText: '我现在更喜欢蓝莓酸奶。' };
  const pending = (await call('/v1/remember', candidate)).body;
  assert.equal(pending.changed, false); assert(pending.pendingConflict);
  assert.deepEqual((await call('/v1/remember', candidate)).body, pending);
  const again = (await call('/v1/remember', { ...candidate, requestId: 'repeat-auto', turnId: '3' })).body;
  assert.equal(again.pendingConflict, pending.pendingConflict);
  assert.equal((await call('/v1/stats')).body.pendingConflicts, 1);
  assert.equal((await call('/v1/memories?status=conflicts')).body.items[0].key, key);
  assert.equal((await detail()).body.current.text, initial.text);
  const resolve = { requestId: 'accept', conflictId: pending.pendingConflict, resolution: 'accept', expectedRevision: 1 };
  assert.equal((await call('/v1/conflicts/resolve', resolve)).body.revision, 2);
  assert.equal((await call('/v1/conflicts/resolve', resolve)).body.revision, 2);
  assert.equal((await detail()).body.versions[1].text, initial.text);
  assert.equal((await detail()).body.current.text, candidate.text);
  assert.equal((await call('/v1/remember', { ...initial, requestId: 'stale-edit', expectedRevision: 1 })).status, 409);
  const restore = { requestId: 'restore', key, revision: 1, expectedRevision: 2 };
  assert.equal((await call('/v1/restore', restore)).body.revision, 3);
  assert.equal((await detail()).body.versions[0].restoredFrom, 1);
  assert.equal((await detail()).body.versions[0].evidence[0].quote, initial.evidence);
  await memory.stop();
  const restarted = await startMemory(t, dir);
  const saved = (await restarted.call('/v1/memory?key=' + key)).body;
  assert.equal(saved.current.text, initial.text); assert.equal(saved.versions.length, 3);
  assert.equal(saved.conflicts[0].status, 'accepted');
  assert.equal((await restarted.call('/v1/restore', restore)).body.revision, 3);
  assert.equal((await restarted.call('/v1/forget', { requestId: 'forget', key, expectedRevision: 3 })).body.changed, true);
  const forgotten = (await restarted.call('/v1/memory?key=' + key)).body;
  assert(forgotten.versions.every(row => !row.text && row.evidence.length === 0));
  assert(forgotten.conflicts.every(row => !row.text && row.evidence === null));
  assert.equal((await restarted.call('/v1/restore', { ...restore, requestId: 'revive', expectedRevision: 4 })).status, 404);
  assert.equal((await restarted.call('/v1/remember', { ...candidate, requestId: 'auto-revive' })).body.changed, false);
  assert.equal((await restarted.call('/v1/context', { query: '草莓酸奶' })).body.memories.length, 0);
});

test('已过期候选不能覆盖新修订，拒绝候选保留原文，所有新增接口要求认证', async t => {
  const { call } = await startMemory(t, await tempDir());
  const initial = { requestId: 'one', key: 'fact.city', text: '用户住在上海', kind: 'fact', eventAt: '2026-11-01T00:00:00Z' };
  await call('/v1/remember', initial);
  const extracted = { ...initial, requestId: 'two', text: '用户搬到北京', origin: 'dsh-extracted',
    eventAt: '2026-11-02T00:00:00Z', sessionId: 's1', turnId: '2' };
  const candidate = (await call('/v1/remember', extracted)).body.pendingConflict;
  await call('/v1/remember', { ...initial, requestId: 'three', text: '用户住在杭州', expectedRevision: 1 });
  assert.equal((await call('/v1/conflicts/resolve', { requestId: 'stale', conflictId: candidate,
    resolution: 'accept', expectedRevision: 2 })).status, 409);
  const other = (await call('/v1/remember', { ...extracted, requestId: 'four', eventAt: '2026-11-20T00:00:00Z' })).body.pendingConflict;
  assert.equal((await call('/v1/conflicts/resolve', { requestId: 'reject', conflictId: other,
    resolution: 'reject', expectedRevision: 2 })).status, 200);
  assert.equal((await call('/v1/memory?key=fact.city')).body.current.text, '用户住在杭州');
  for (const path of ['/v1/stats', '/v1/memories', '/v1/memory?key=fact.city', '/v1/recalls']) {
    assert.equal((await call(path, undefined, { authenticated: false })).status, 401);
  }
  for (const path of ['/v1/restore', '/v1/conflicts/resolve', '/v1/history/search', '/v1/history/expand']) {
    assert.equal((await call(path, {}, { authenticated: false })).status, 401);
  }
  assert.equal((await call('/v1/memories?query=' + encodeURIComponent("%' OR 1=1--"))).body.total, 0);
  assert.equal((await call('/v1/memories?offset=-1')).status, 400);
  assert.equal((await call('/v1/restore', { requestId: 'invalid', key: 'fact.city', revision: 1 })).status, 400);
  assert.equal((await call('/v1/status')).body.schemaVersion, 4);
});
