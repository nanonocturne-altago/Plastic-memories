import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { bindChat } from './chat-fixture.mjs';
import { startMemory, tempDir } from './helpers.mjs';

const sessionId = 'audit';
const quote = '我喜欢桂花乌龙。';
const fact = (id, user = quote) => ({
  requestId: id, key: id, kind: 'preference', text: '用户喜欢桂花乌龙。',
  origin: 'dsh-extracted', eventAt: '2026-11-20T08:00:00Z', sessionId, turnId: id,
  sources: { user }, evidence: [{ speaker: 'user', quote }],
});
const turn = (turnId, user, assistant = '收到。') => ({ sessionId, turnId, user, assistant });
async function ok(call, path, input, options) {
  const result = await call('/v1/' + path, input, options);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const detail = (call, key) => ok(call, 'memory?key=' + key);
const evidence = async (call, key) => (await detail(call, key)).versions[0].evidence[0];

test('原回合后到时按整段发言复核，重启前后的证据都生效，错引不再进入召回', async t => {
  const dir = await tempDir();
  const first = await startMemory(t, dir);
  await ok(first.call, 'remember', fact('tea'));
  const before = await evidence(first.call, 'tea');
  assert.equal(before.sourceCheck, 'submitted');
  assert.equal(before.documentId, null);
  const query = { query: '桂花乌龙' };
  assert((await ok(first.call, 'context', query)).memories.some(m => m.key === 'tea'));
  await first.stop();
  const { call } = await startMemory(t, dir);
  // The same words now occur in a different context. A substring check alone would pass.
  await ok(call, 'turns', turn('tea', '假如' + quote));
  const after = await evidence(call, 'tea');
  assert.equal(after.status, 'mismatch');
  assert.equal(after.documentId, null);
  assert.equal(after.sourceScope, null);
  assert.equal(after.quote, quote);
  assert.equal((await detail(call, 'tea')).current.text, fact('tea').text);
  assert(!(await ok(call, 'context', query)).memories.some(m => m.key === 'tea'));
  await ok(call, 'turns', turn('early', '假如' + quote));
  assert.equal((await call('/v1/remember', fact('early'))).status, 400);
});

test('按范围、说话者和唯一位置关联原文。手动正文保留，失配引文在复制过的版本中也停用', async t => {
  const { call } = await startMemory(t, await tempDir());
  const input = { ...fact('entry', '🍵' + quote), origin: 'explicit' };
  input.sources.assistant = '收到。';
  input.evidence.push({ speaker: 'assistant', quote: '收到。' });
  await ok(call, 'remember', input);
  await ok(call, 'manual-memory', { requestId: 'correct', action: 'correct', key: input.key, expectedRevision: 1, text: '茶单待定。' });
  await ok(call, 'restore', { requestId: 'restore', key: input.key, expectedRevision: 2, revision: 1 });
  await ok(call, 'turns', turn('entry', input.sources.user, '暂时收到。'));
  const result = await detail(call, 'entry');
  assert.equal(result.current.revision, 3);
  assert.equal(result.current.text, input.text);
  for (const version of result.versions.filter(v => v.revision !== 2)) {
    const good = version.evidence.find(e => e.speaker === 'user');
    const bad = version.evidence.find(e => e.speaker === 'assistant');
    assert.equal(good.sourceCheck, 'archived');
    assert.deepEqual(good.quoteRange, [2, input.sources.user.length]);
    assert((await ok(call, 'history/expand', { documentId: good.documentId })).text.includes(quote));
    assert.equal(bad.status, 'mismatch');
    assert.equal(bad.documentId, null);
  }
  assert(!JSON.stringify(result).includes('sourceHash'));
  const context = await ok(call, 'context', { query: '桂花乌龙' });
  assert(context.memories.some(m => m.key === 'entry'));
  assert(!JSON.stringify(context.memories).includes('收到。'));

  for (const [id, text] of [['scope', quote], ['duplicate', quote + quote]]) {
    await ok(call, 'remember', { requestId: id, key: id, text, sessionId, turnId: id, sourceText: text, evidence: quote });
    const headers = id === 'scope' ? { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'w', timelineId: 't' }) } : {};
    await ok(call, 'turns', turn(id, text), { headers });
  }
  assert.equal((await evidence(call, 'scope')).status, 'mismatch');
  assert.equal((await evidence(call, 'scope')).documentId, null);
  assert.equal((await evidence(call, 'duplicate')).quoteRange, null);
  assert.equal((await evidence(call, 'duplicate')).sourceCheck, 'archived');
});

test('旧库迁移只核对现存引文，不补造历史哈希，已知错引立即失效', async t => {
  const dir = await tempDir();
  const original = await startMemory(t, dir);
  for (const id of ['good', 'bad', 'late']) {
    await ok(original.call, 'remember', { key: id, requestId: id, sessionId, turnId: id, text: quote, evidence: quote, sourceText: quote });
    if (id !== 'late') await ok(original.call, 'turns', turn(id, id === 'bad' ? '这是另一段话。' : quote));
  }
  await original.stop();
  const db = new DatabaseSync(join(dir, 'fish-memory.sqlite'));
  try {
    db.exec(`ALTER TABLE memory_evidence DROP COLUMN source_hash;
      ALTER TABLE memory_evidence DROP COLUMN source_scope_key;
      UPDATE memory_evidence SET status='verified';
      PRAGMA user_version=4;`);
  } finally { db.close(); }
  const { call } = await startMemory(t, dir);
  assert.equal((await ok(call, 'status')).schemaVersion, 5);
  assert.equal((await evidence(call, 'good')).sourceCheck, 'quote_only');
  assert((await evidence(call, 'good')).documentId);
  assert.equal((await evidence(call, 'bad')).status, 'mismatch');
  assert.equal((await evidence(call, 'bad')).documentId, null);
  await ok(call, 'turns', turn('late', '不同的发言。'));
  assert.equal((await evidence(call, 'late')).status, 'mismatch');
});

test('冲突候选与后到存档不符时，不能采纳，仍可拒绝', async t => {
  const { call } = await startMemory(t, await tempDir());
  const key = 'tea';
  await ok(call, 'remember', { key, text: '用户喜欢红茶。', kind: 'preference', requestId: 'base', eventAt: '2026-11-19T00:00:00Z' });
  const { pendingConflict } = await ok(call, 'remember', fact(key));
  assert(pendingConflict);
  await ok(call, 'turns', turn(key, '我不喝茶。'));
  const candidate = (await detail(call, key)).conflicts[0];
  assert.equal(candidate.evidenceStatus, 'mismatch');
  assert.equal(candidate.evidenceSources[0].status, 'mismatch');
  assert(!JSON.stringify(candidate).includes('sourceHash'));
  const resolve = { conflictId: pendingConflict, expectedRevision: 1 };
  assert.equal((await call('/v1/conflicts/resolve', { ...resolve, requestId: 'accept', resolution: 'accept' })).status, 422);
  await ok(call, 'conflicts/resolve', { ...resolve, requestId: 'reject', resolution: 'reject' });
  assert.equal((await detail(call, key)).current.revision, 1);
});

test('更正后拒绝无版本、零版本和旧版本的覆盖或遗忘，重放回执不能改写现状', async t => {
  const { call } = await startMemory(t, await tempDir());
  const key = 'gate', initial = { key, text: '集合地点是北门。', requestId: 'create' };
  const receipt = await ok(call, 'remember', initial);
  await ok(call, 'manual-memory', { key, requestId: 'correct', action: 'correct', expectedRevision: 1, text: '集合地点是南门。' });
  assert.deepEqual(await ok(call, 'remember', initial), receipt);
  const before = await detail(call, key);
  for (const path of ['remember', 'forget']) {
    for (const expectedRevision of [undefined, 0, 1]) {
      const body = { key, expectedRevision, requestId: path + '-' + (expectedRevision ?? 'none') };
      if (path === 'remember') body.text = initial.text;
      const result = await call('/v1/' + path, body);
      assert.equal(result.status, 409);
      if (expectedRevision === undefined) assert.match(result.body.error, /expectedRevision/);
    }
  }
  assert.deepEqual(await detail(call, key), before);
  assert.equal(before.current.revision, 2);
  assert.equal(before.current.text, '集合地点是南门。');
  const updated = await ok(call, 'remember', { ...initial, requestId: 'update', expectedRevision: 2 });
  assert.equal(updated.revision, 3);
  const remove = { key, requestId: 'delete', expectedRevision: 3 };
  const removed = await ok(call, 'forget', remove);
  assert.equal(removed.revision, 4);
  assert.deepEqual(await ok(call, 'forget', remove), removed);
  assert.equal((await call('/v1/remember', { ...initial, requestId: 'revive' })).status, 409);
  assert((await detail(call, key)).versions.every(v => !v.text && !v.evidence.length));
});

test('DSH 写入和遗忘工具只提交已核对的版本，冲突后不会自动换版重试', async t => {
  const prepareCall = async () => ({ config: {}, async *stream() {
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify({ approved: [0] }) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  const { chat, service: { call } } = await bindChat(t, false, { prepareCall });
  const key = 'tea';
  await ok(call, 'remember', { key, requestId: 'tea1', text: '用户喜欢红茶。' });
  await chat('帮我记住，我喜欢桂花乌龙。', async (tools, agent) => {
    const invoke = expectedRevision => tools.get('fish_remember').execute({ key, text: '用户喜欢桂花乌龙。', expectedRevision },
      { agent, callId: 'edit-' + expectedRevision, signal: AbortSignal.timeout(3000) });
    assert.match(await invoke(), /冲突/);
    assert.equal((await detail(call, key)).current.text, '用户喜欢红茶。');
    assert.match(await invoke(1), /修订 2/);
    assert.equal((await detail(call, key)).current.revision, 2);
  });
  await chat('请忘记我喜欢桂花乌龙这条记忆。', async (tools, agent) => {
    const tool = tools.get('fish_forget');
    assert(tool.parameters.required.includes('expectedRevision'));
    const invoke = expectedRevision => tool.execute({ key, expectedRevision },
      { agent, callId: 'forget-' + expectedRevision, signal: AbortSignal.timeout(3000) });
    assert.match(await invoke(), /未执行遗忘/);
    assert.match(await invoke(1), /冲突/);
    assert.equal((await detail(call, key)).current.deleted, false);
    assert.match(await invoke(2), /已从温层移除/);
    assert.equal((await detail(call, key)).current.deleted, true);
  });
});
