import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { startMemory, tempDir } from './helpers.mjs';

test('手动补记、更正与逐次撤回保留池、剧情范围、并发条件和原始证据', async t => {
  const path = join(await tempDir(), 'data');
  const memory = await startMemory(t, path);
  const scope = { mode: 'roleplay', worldId: 'mill', timelineId: 'main', characterId: 'keeper' };
  const call = (path, body, context = scope, pool = 'fish') => memory.call(path, body, {
    headers: { 'x-fish-memory-context': JSON.stringify(context), 'x-fish-memory-pool': pool },
  });
  const edit = args => call('/v1/manual-memory', args);
  const add = { action: 'add', requestId: 'manual-first', kind: 'event', text: '蓝线轴收在木盒。' };
  const first = await edit(add), { key } = first.body;
  assert.equal(first.body.revision, 1); assert.equal((await edit(add)).body.key, key);
  assert.equal((await edit({ ...add, text: '内容意外变化。' })).status, 409);
  const detail = async () => (await call('/v1/memory?key=' + key)).body;
  const correction = { action: 'correct', key, text: '蓝线轴收在铜箱。', requestId: 'correct-1', expectedRevision: 1 };
  assert.equal((await edit(correction)).body.revision, 2);
  const recalled = (await call('/v1/context', { query: '蓝线轴' })).body;
  assert.equal(recalled.memories[0].manualAction, 'manual_correct');
  assert.match(recalled.context, /用户已更正/);
  assert.equal((await edit({ ...correction, requestId: 'competing-write' })).status, 409);
  const undo = revision => edit({ action: 'undo', key, requestId: 'undo-' + revision, expectedRevision: revision });
  assert.equal((await undo(1)).status, 409);
  assert.equal((await undo(2)).body.revision, 3);
  assert.equal((await detail()).current.text, add.text);
  assert.equal((await edit(correction)).body.revision, 2);
  assert.equal((await undo(3)).body.revision, 4);
  assert.equal((await undo(3)).body.revision, 4);
  assert.equal((await detail()).current.action, 'manual_retracted');
  assert.equal((await call('/v1/context', { query: '蓝线轴' })).body.memories.length, 0);
  assert.equal((await call('/v1/restore', { key, revision: 1, expectedRevision: 4, requestId: 'recover' })).body.revision, 5);
  assert.equal((await detail()).current.text, add.text);
  assert.equal((await detail()).manualUndo, 'manual_add');
  assert.equal((await undo(5)).body.revision, 6);
  assert.equal((await call('/v1/context', { query: '蓝线轴' })).body.memories.length, 0);
  for (const other of [{ mode: 'real' }, { ...scope, timelineId: 'other' }, { ...scope, characterId: 'visitor' }]) {
    assert.equal((await call('/v1/memory?key=' + key, undefined, other)).status, 404);
  }
  await memory.call('/v1/pools', { name: 'other' });
  assert.equal((await call('/v1/memory?key=' + key, undefined, scope, 'other')).status, 404);
  assert.equal((await call('/v1/manual-memory', add, { mode: 'legacy' })).status, 400);

  const text = '栈桥上摆着黄铜小秤。', sessionId = 'bridge', turnId = '1';
  await call('/v1/turns', { sessionId, turnId, user: text, assistant: '水面很平。' });
  const original = await call('/v1/remember', { requestId: 'extract', key: 'scale', text, kind: 'fact',
    origin: 'dsh-extracted', sessionId, turnId, eventAt: '2026-11-28T12:00:00Z', evidence: [{ speaker: 'user', quote: text }] });
  assert.equal(original.status, 200);
  await edit({ ...correction, key: 'scale', requestId: 'fix-scale', text: '栈桥上摆着竹秤。' });
  assert.equal((await call('/v1/memory?key=scale')).body.current.eventAt, '2026-11-28T12:00:00.000Z');
  await edit({ action: 'undo', key: 'scale', requestId: 'undo-scale', expectedRevision: 2 });
  const restored = (await call('/v1/memory?key=scale')).body;
  assert.equal(restored.current.origin, 'dsh-extracted'); assert.equal(restored.current.text, text);
  assert.equal(restored.versions[0].evidence[0].quote, text);
});
