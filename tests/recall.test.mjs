import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir, startMemory } from './helpers.mjs';

test('满额的未完成约定保留各自的落选原因，普通记忆仍可注入', async t => {
  const { call } = await startMemory(t, await tempDir());
  const tasks = ['封套编号', '除尘步骤', '签收日期', '库房钥匙', '借阅凭条'];
  for (const [index, task] of tasks.entries()) {
    const key = `thread-${index}`;
    assert.equal((await call('/v1/remember', { requestId: key, key, kind: 'open_thread', text: `下周一起核对青瓷唱片的${task}` })).status, 200);
  }
  for (const row of [
    { key: 'album', kind: 'fact', text: '青瓷唱片放在北侧的恒温柜' },
    { key: 'history', kind: 'open_thread', text: '双方已经完成青瓷唱片的封套加固', metadata: { status: 'completed' } },
  ]) await call('/v1/remember', { ...row, requestId: row.key });
  const { body } = await call('/v1/context', { query: '青瓷唱片' });
  assert.equal(body.openThreads.length, 3);
  const dropped = body.trace.candidates.filter(entry => entry.key.startsWith('thread-') && !entry.selected);
  assert.equal(dropped.length, 2);
  assert(dropped.every(entry => entry.reason === 'item_limit'));
  assert.deepEqual(new Set(body.memories.map(entry => entry.key)), new Set(['album', 'history']));
  const ordinary = body.context.split('【相关记忆】')[1];
  assert.match(ordinary, /恒温柜/);
  assert.doesNotMatch(ordinary, /下周一起核对/);
});

test('关键词弱命中可解释地拒绝，有具体词或个人偏好意图时正常召回', async t => {
  const { call } = await startMemory(t, await tempDir());
  await call('/v1/remember', { requestId: 'yogurt', key: 'preference.yogurt', text: '用户喜欢草莓酸奶', kind: 'preference' });
  for (const query of ['大家都喜欢放假吗？', '你喜欢看电影吗？', '你喜欢什么音乐？']) {
    const result = (await call('/v1/context', { query })).body;
    assert.equal(result.memories.length, 0, query);
    assert.equal(result.trace.candidates[0].reason, 'weak_match');
  }
  for (const query of ['我喜欢什么酸奶？', '草莓酸奶', '我喜欢什么？']) {
    const result = (await call('/v1/context', { query })).body;
    assert.equal(result.memories[0].key, 'preference.yogurt', query);
    assert.equal(result.trace.candidates[0].selected, true);
    assert.equal(result.trace.candidates[0].reason, 'selected');
  }
  assert.equal((await call('/v1/context', { query: '在吗？' })).body.mode, 'hot');
  assert.equal((await call('/v1/recalls')).body.traces.length, 7);
});

test('向量同义召回保留分数门槛，过期修订不可注入，诊断留存有上限', async t => {
  const store = openStore(':memory:'); t.after(() => store.close());
  const config = { identityPath: join(await tempDir(), 'identity.md') };
  store.remember({ requestId: 'one', key: 'preference.yogurt', text: '用户喜欢草莓酸奶', kind: 'preference', importance: 0.5 });
  const row = store.keywords(['酸奶'])[0];
  const recall = (score, revision = 1) => buildContext('餐后甜点', config, store,
    { search: async () => [{ id: row.id, score, payload: { revision } }] });
  assert.equal((await recall(0.8)).memories[0].key, row.key);
  assert.equal((await recall(0.41)).memories.length, 0);
  const stale = await recall(0.9, 0);
  assert.equal(stale.memories.length, 0); assert.equal(stale.trace.staleVectorCount, 1);
  for (let i = 0; i < 55; i++) await recall(0.8);
  assert.equal(store.traces().length, 50);
});

test('召回展示去重保留不同数值和否定事实，独立约定预算有明确原因', async t => {
  const { call } = await startMemory(t, await tempDir());
  const rows = [
    ['one', '用户喜欢草莓酸奶。', 'preference'], ['copy', '用户喜欢草莓酸奶', 'preference'],
    ['other', '用户不喜欢草莓酸奶', 'preference'], ['price', '草莓酸奶预算 20 元', 'fact'],
    ['price2', '草莓酸奶预算 25 元', 'fact'], ['promise', '周末一起看星星', 'open_thread'],
  ];
  for (const [key, text, kind] of rows) await call('/v1/remember', { requestId: key, key, text, kind });
  const result = (await call('/v1/context', { query: '草莓酸奶' })).body;
  assert.equal(result.memories.length, 4);
  assert.equal(result.trace.candidates.filter(row => row.reason === 'duplicate').length, 1);
  assert.equal(result.openThreads.length, 0, '不注入与酸奶无关的约定');
  const promise = (await call('/v1/context', { query: '周末看星星的约定' })).body;
  assert.equal(promise.openThreads[0].key, 'promise');
  assert.equal(promise.trace.candidates.find(row => row.key === 'promise').reason, 'open_thread');
  assert(result.memories.some(row => row.key === 'price')); assert(result.memories.some(row => row.key === 'price2'));
});

test('重排分用于准入而非只排序，失败时重新使用保守召回', async t => {
  let failed = false;
  const ranker = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (failed) return res.writeHead(503).end();
    res.end(JSON.stringify({ results: body.documents.map((text, index) => ({ index,
      relevance_score: text.includes('草莓') ? 0.02 : 0.8 })) }));
  });
  ranker.listen(0, '127.0.0.1'); await once(ranker, 'listening');
  t.after(() => new Promise(resolve => ranker.close(resolve)));
  const { call } = await startMemory(t, await tempDir(), { FISH_MEMORY_RERANK_URL: `http://127.0.0.1:${ranker.address().port}/v1`, FISH_MEMORY_RERANK_MODEL: 'fixture' });
  for (const [key, text] of [['one', '用户喜欢草莓酸奶'], ['two', '用户买了桃子酸奶']]) {
    await call('/v1/remember', { requestId: key, key, text });
  }
  const ranked = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(ranked.memories.length, 1); assert.equal(ranked.memories[0].key, 'two');
  const excluded = ranked.trace.candidates.find(row => row.key === 'one');
  assert.equal(excluded.reason, 'rerank_low'); assert.equal(excluded.rerankScore, 0.02);
  failed = true;
  const fallback = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(fallback.reranked, false); assert.equal(fallback.memories.length, 2);
  assert.equal(fallback.strategy, 'conservative_fallback');
});

test('单条候选也须经过重排，十二条以后的低分候选不能绕过过滤', async t => {
  const requests = [];
  const ranker = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); requests.push(body);
    res.end(JSON.stringify({ results: body.documents.map((text, index) => ({ index, relevance_score: 0.01 })) }));
  });
  ranker.listen(0, '127.0.0.1'); await once(ranker, 'listening');
  t.after(() => new Promise(resolve => ranker.close(resolve)));
  const { call } = await startMemory(t, await tempDir(), {
    FISH_MEMORY_RERANK_URL: `http://127.0.0.1:${ranker.address().port}/v1`, FISH_MEMORY_RERANK_MODEL: 'fixture',
  });
  await call('/v1/remember', { requestId: 'only', key: 'only', text: '草莓酸奶批次100' });
  assert.equal((await call('/v1/context', { query: '草莓酸奶' })).body.memories.length, 0);
  assert.equal(requests[0].documents.length, 1);
  for (let i = 1; i < 18; i++) await call('/v1/remember', { requestId: 'many-' + i, key: 'many-' + i, text: '草莓酸奶批次' + (100 + i) });
  const result = (await call('/v1/context', { query: '草莓酸奶' })).body;
  assert.equal(requests.at(-1).documents.length, 18);
  assert.equal(result.memories.length, 0);
  assert.equal(result.trace.candidates.filter(row => row.reason === 'rerank_low').length, 18);
});

test('重排失败重新计算窄候选池，弱向量命中不会从宽候选池泄入', async t => {
  const ranker = createServer((req, res) => res.writeHead(503).end());
  ranker.listen(0, '127.0.0.1'); await once(ranker, 'listening');
  t.after(() => new Promise(resolve => ranker.close(resolve)));
  const store = openStore(':memory:'); t.after(() => store.close());
  store.remember({ requestId: 'one', key: 'coffee', text: '用户喝燕麦奶咖啡', kind: 'preference', importance: 0.5 });
  const row = store.keywords(['咖啡'])[0], requests = [];
  const config = { identityPath: join(await tempDir(), 'identity.md'), rerankUrl: `http://127.0.0.1:${ranker.address().port}/v1`,
    rerankTimeout: 1000, rerankModel: 'fixture' };
  const result = await buildContext('餐后甜点', config, store, { search: async (query, scope, options) => {
    requests.push(options);
    return options.minScore < 0.5 ? [{ id: row.id, score: 0.5, payload: { revision: row.revision } }] : [];
  } });
  assert.equal(requests.length, 1, '超时回退不再重复请求嵌入');
  assert.equal(requests[0].limit, 48); assert.equal(requests[0].minScore, 0.25);
  assert.equal(result.strategy, 'conservative_fallback'); assert.equal(result.memories.length, 0);
});

test('仍有效的多年旧事实不会被新近弱匹配靠时间衰减挤掉', async t => {
  const { call } = await startMemory(t, await tempDir());
  await call('/v1/remember', { requestId: 'old', key: 'allergy', text: '用户对花生严重过敏', eventAt: '2015-01-01T00:00:00Z' });
  await call('/v1/remember', { requestId: 'recent', key: 'basket', text: '用户把水果放进花篮' });
  const result = (await call('/v1/context', { query: '我对花生过敏吗？' })).body;
  assert.equal(result.memories[0].key, 'allergy'); assert.equal(result.memories.length, 1);
});

test('对话 API 判别使用真实查询和候选编号，拒绝越界或截断输出并回退', async t => {
  let malformed = false;
  const judge = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(req.url, '/chat/completions'); assert.equal(req.headers.authorization, 'Bearer fixture-only');
    assert.equal(body.model, 'deepseek-flash'); assert.equal(body.thinking.type, 'disabled');
    const state = JSON.parse(body.messages[1].content);
    assert.equal(state.query, '酸奶'); assert.equal(state.candidates.length, 2);
    const selected = malformed ? [999] : [state.candidates.find(row => row.text.includes('桃子')).index];
    res.end(JSON.stringify({ choices: [{ finish_reason: malformed === 'truncated' ? 'length' : 'stop', message: { content: JSON.stringify({ selected }) } }] }));
  });
  judge.listen(0, '127.0.0.1'); await once(judge, 'listening');
  t.after(() => new Promise(resolve => judge.close(resolve)));
  const { call } = await startMemory(t, await tempDir(), {
    FISH_MEMORY_RERANK_URL: `http://127.0.0.1:${judge.address().port}`, FISH_MEMORY_RERANK_MODEL: 'deepseek-flash',
    FISH_MEMORY_RERANK_PROTOCOL: 'chat', FISH_MEMORY_RERANK_KEY: 'fixture-only', FISH_MEMORY_RERANK_MIN_SCORE: '0',
  });
  for (const [key, text] of [['one', '用户喜欢草莓酸奶'], ['two', '用户买了桃子酸奶']]) await call('/v1/remember', { requestId: key, key, text });
  const selected = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(selected.reranked, true); assert.deepEqual(selected.memories.map(row => row.key), ['two']);
  assert.equal(selected.trace.decisionProtocol, 'chat');
  for (const error of ['bounds', 'truncated']) {
    malformed = error;
    const fallback = (await call('/v1/context', { query: '酸奶' })).body;
    assert.equal(fallback.reranked, false); assert.equal(fallback.strategy, 'conservative_fallback');
    assert.equal(fallback.memories.length, 2);
  }
});

test('不同小数和标识符不被展示去重隐藏，字数预算留有明确诊断', async t => {
  const { call } = await startMemory(t, await tempDir());
  for (const [key, text] of [['decimal', '酸奶预算 2.5 元'], ['integer', '酸奶预算 25 元'], ['id1', '酸奶批次 A-B'], ['id2', '酸奶批次 AB'], ['idspace', '酸奶批次 A B']]) {
    await call('/v1/remember', { requestId: key, key, text });
  }
  assert.equal((await call('/v1/context', { query: '酸奶' })).body.memories.length, 5);
  for (let i = 0; i < 8; i++) await call('/v1/remember', {
    requestId: 'long-' + i, key: 'event.' + i, kind: 'event', text: `天文馆记录编号${100 + i}：` + '这是一段保留下来的说明。'.repeat(35),
  });
  const result = (await call('/v1/context', { query: '天文馆' })).body;
  assert(result.memories.length <= 6);
  assert(result.memories.reduce((n, row) => n + Array.from(row.text).length + 14, 0) <= 800);
  assert(result.trace.candidates.some(row => ['char_budget', 'item_limit'].includes(row.reason)));
});
