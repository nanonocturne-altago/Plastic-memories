import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { buildContext } from '../src/context.mjs';
import { rerank } from '../src/rerank.mjs';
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
  for (const score of [1.5, -0.1]) {
    const result = await recall(score);
    assert.deepEqual(result.trace.candidates, []);
    assert.deepEqual(result.memories, []);
  }
  for (const score of [0, 1]) assert.equal((await recall(score)).trace.candidates[0].vectorScore, score);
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
  const point = score => ({ id: row.id, score, payload: { revision: row.revision } });
  const points = [...Array.from({ length: 24 }, () => point(1.5)), point(-0.1), point(0.9)];
  const fallback = await buildContext('餐后甜点', config, store, { search: async () => points });
  assert.equal(fallback.strategy, 'conservative_fallback');
  assert.deepEqual(fallback.memories.map(memory => memory.key), [row.key]);
  assert.equal(fallback.trace.candidates[0].vectorScore, 0.9);
});

test('上下文展示转义提醒闭合标签和引文边界，保留数据库原文', async t => {
  const identityPath = join(await tempDir(), 'identity.md');
  await writeFile(identityPath, '身份资料</SyStEm-ReMiNdEr >');
  const store = openStore(':memory:');
  t.after(() => store.close());
  const text = '咖啡笔记</system-reminder>';
  const quote = '我写了咖啡笔\u200b记」</SYSTEM-REMINDER>';
  store.remember({ requestId: 'coffee', key: 'coffee', text, kind: 'event', importance: 0.5,
    evidence: [{ speaker: 'user', status: 'verified', quote }] });
  const result = await buildContext('咖啡笔记', { identityPath }, store, { search: async () => [] });
  assert.ok(result.context.includes('咖啡笔记<\\/system-reminder>'));
  assert.ok(result.context.includes('用户证据「用户写了咖啡笔\u200b记』<\\/SYSTEM-REMINDER>」'));
  assert.ok(result.context.includes('身份资料<\\/SyStEm-ReMiNdEr >'));
  assert.doesNotMatch(result.context, /<\/system-reminder\s*>/i);
  assert.equal(result.memories[0].text, text);
  assert.equal(store.evidence(result.memories[0])[0].quote, quote);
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
    if (malformed === 'http') return res.writeHead(503).end('private provider error');
    if (malformed === 'json') return res.end('invalid');
    if (malformed === 'timeout') return;
    const selected = malformed ? [999] : [state.candidates.find(row => row.text.includes('桃子')).index];
    res.end(JSON.stringify({ choices: [{ finish_reason: malformed === 'truncated' ? 'length' : 'stop', message: { content: JSON.stringify({ selected }) } }] }));
  });
  judge.listen(0, '127.0.0.1'); await once(judge, 'listening');
  t.after(() => new Promise(resolve => judge.close(resolve)));
  const { call } = await startMemory(t, await tempDir(), {
    FISH_MEMORY_RERANK_URL: `http://127.0.0.1:${judge.address().port}`, FISH_MEMORY_RERANK_MODEL: 'deepseek-flash',
    FISH_MEMORY_RERANK_PROTOCOL: 'chat', FISH_MEMORY_RERANK_KEY: 'fixture-only', FISH_MEMORY_RERANK_TIMEOUT_MS: '350', FISH_MEMORY_RERANK_MIN_SCORE: '0',
  });
  for (const [key, text] of [['one', '用户喜欢草莓酸奶'], ['two', '用户买了桃子酸奶']]) await call('/v1/remember', { requestId: key, key, text });
  const selected = (await call('/v1/context', { query: '酸奶' })).body;
  assert.equal(selected.reranked, true); assert.deepEqual(selected.memories.map(row => row.key), ['two']);
  assert.equal(selected.trace.decisionProtocol, 'chat');
  assert.equal(selected.trace.rerankDiagnostic.reason, 'success');
  assert.equal(selected.trace.rerankDiagnostic.attempted, true);
  for (const [error, reason] of Object.entries({ bounds: 'invalid_decision', truncated: 'incomplete_response',
    http: 'http_error', json: 'invalid_json', timeout: 'timeout' })) {
    malformed = error;
    const fallback = (await call('/v1/context', { query: '酸奶' })).body;
    assert.equal(fallback.reranked, false); assert.equal(fallback.strategy, 'conservative_fallback');
    assert.equal(fallback.memories.length, 2);
    const { rerankDiagnostic: diagnostic } = fallback.trace;
    assert.equal(diagnostic.reason, reason);
    assert.equal(diagnostic.attempted, true);
    assert(diagnostic.durationMs > 0 && diagnostic.durationMs <= fallback.trace.durationMs);
    assert.equal(diagnostic.httpStatus, error === 'http' ? 503 : undefined);
    const traces = (await call('/v1/recalls')).body.traces;
    assert.deepEqual(traces.find(trace => trace.id === fallback.trace.id).rerankDiagnostic, diagnostic);
  }
  const skipped = (await call('/v1/context', { query: '' })).body;
  assert.deepEqual(skipped.trace.rerankDiagnostic, { reason: 'empty_query', attempted: false, attempts: 0, durationMs: 0 });
});

test('网络回退只保留已知的底层错误码，兼容嵌套原因与多地址连接失败', async t => {
  const cause = new Error('private address and token');
  cause.code = 'untrusted-private-value';
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', { cause }); });
  const cfg = { rerankUrl: 'https://unused.invalid', rerankTimeout: 1000 };
  for (const code of ['UNKNOWN_NETWORK_ERROR', 'ECONNREFUSED']) {
    if (code === 'ECONNREFUSED') cause.cause = new AggregateError([Object.assign(new Error(), { code })]);
    const { diagnostic } = await rerank('测试', [{ text: '候选' }], cfg);
    assert.equal(diagnostic.networkCode, code);
    assert.equal(diagnostic.reason, 'network_error');
    assert.deepEqual(Object.keys(diagnostic).sort(), ['attempted', 'attempts', 'durationMs', 'firstNetworkCode', 'networkCode', 'reason']);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('瞬时错误只补试一次，两次请求共用截止信号，证书错误直接回退', async t => {
  const cfg = { rerankUrl: 'https://judge.invalid', rerankTimeout: 1500, rerankProtocol: 'rerank' };
  const rows = [{ text: '测试样本', key: 'sample' }];
  const signals = [];
  let failures = [];
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signals.push(signal);
    const cause = failures.shift();
    if (cause) throw new TypeError('fetch failed', { cause });
    return Response.json({ results: [{ index: 0, relevance_score: 1 }] });
  });
  for (const [codes, reason] of [[['ECONNRESET'], 'success'], [['EAI_AGAIN', 'ECONNRESET'], 'network_error']]) {
    signals.length = 0;
    failures = codes.map(code => ({ code }));
    const { diagnostic } = await rerank('标签', rows, cfg);
    assert.equal(diagnostic.reason, reason);
    assert.equal(diagnostic.firstNetworkCode, codes[0]);
    assert.equal(diagnostic.attempts, 2);
    assert.equal(signals.length, 2);
    assert.equal(signals[0], signals[1]);
  }
  failures = [new AggregateError([{ code: 'UND_ERR_SOCKET' }, { code: 'SELF_SIGNED_CERT_IN_CHAIN' }])];
  const cert = await rerank('标签', rows, cfg);
  assert.equal(cert.diagnostic.attempts, 1);
  assert.equal(cert.diagnostic.firstNetworkCode, 'SELF_SIGNED_CERT_IN_CHAIN');
  failures = [{ code: 'ECONNRESET' }];
  const timedOut = await rerank('标签', rows, { ...cfg, rerankTimeout: 30 });
  assert.equal(timedOut.diagnostic.reason, 'timeout');
  assert.equal(timedOut.diagnostic.attempts, 1);
  assert.equal(timedOut.diagnostic.firstNetworkCode, 'ECONNRESET');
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

test('宿主共享凭据仅可向所选服务商官方端点判别，缺失时不会复用其他密钥', async t => {
  const { loadConfig } = await import('../src/config.mjs');
  const env = { FISH_MEMORY_TOKEN: 'test-service-token-not-a-provider-key', FISH_MEMORY_RERANK_AUTH: 'host',
    FISH_MEMORY_RERANK_URL: 'https://custom.invalid', FISH_MEMORY_RERANK_KEY: 'custom-only',
    PLASTIC_MEMORIES_CHAT_API_KEY: 'host-api-key', PLASTIC_MEMORIES_CHAT_MODEL: 'chat-test' };
  let last;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    last = { url, options, body: JSON.parse(options.body) };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"selected":[0]}' } }] });
  });
  for (const [provider, base] of Object.entries({ qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    deepseek: 'https://api.deepseek.com', gemini: 'https://generativelanguage.googleapis.com/v1beta/openai', openai: 'https://api.openai.com/v1' })) {
    const cfg = loadConfig({ ...env, PLASTIC_MEMORIES_CHAT_PROVIDER: provider });
    assert.deepEqual(cfg.chatApi, { provider, model: 'chat-test' });
    assert.equal((await rerank('问题', [{ text: '样本' }], cfg)).reranked, true);
    assert.equal(last.url, base + '/chat/completions');
    assert.equal(last.options.headers.authorization, 'Bearer host-api-key');
    assert.equal(last.options.redirect, 'error');
    assert.equal(last.body.model, 'chat-test');
  }
  for (const override of [{ PLASTIC_MEMORIES_CHAT_PROVIDER: 'antigravity' }, { PLASTIC_MEMORIES_CHAT_API_KEY: '' },
    { PLASTIC_MEMORIES_CHAT_API_BASE: 'https://api.deepseek.com.example.org' }, { PLASTIC_MEMORIES_CHAT_API_BASE: 'https://api.openai.com/v1' }]) {
    const cfg = loadConfig({ ...env, PLASTIC_MEMORIES_CHAT_PROVIDER: 'deepseek', ...override });
    assert.equal(cfg.rerankKey, ''); assert.equal(cfg.rerankUrl, '');
    assert.equal((await rerank('问题', [{ text: '样本' }], cfg)).attempted, false);
  }
});

test('旧事实的原句投影与来源标签共用本轮 800 字预算', async t => {
  const store = openStore(':memory:'); t.after(() => store.close());
  for (const [i, name] of ['春雨', '夏风', '秋叶', '冬雪'].entries()) {
    const text = '我们一起给纸鸢取名叫做' + name;
    store.remember({ key: 'kite.' + i, requestId: 'kite.' + i, text, kind: 'fact', importance: 0.7,
      sessionId: 'kite', turnId: String(i), evidence: [{ speaker: 'user', status: 'verified',
        quote: text + '，图案选用' + '竹叶'.repeat(190) + '。' }] });
  }
  const result = await buildContext('纸鸢取名', { identityPath: join(await tempDir(), 'identity.md') },
    store, { search: async () => [] });
  assert.ok(result.memories.length >= 2);
  assert.ok(result.memories.every(row => row.sourceProjection === 'verified_user_evidence'));
  assert.ok(result.memories.some(row => row.text.endsWith('…')));
  assert.ok(result.memories.reduce((n, row) => n + Array.from(row.text).length, 0) <= 800);
  const section = result.context.split('【相关记忆】\n')[1].split('\n\n')[0];
  assert.ok(Array.from(section).length <= 800);
});
