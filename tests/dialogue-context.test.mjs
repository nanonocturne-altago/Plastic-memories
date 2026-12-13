import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { extractFacts } from '../dsh/extract.mjs';
import { normalizeScope, scopeCommand, scopeKey } from '../dsh/scope.mjs';
import { apply } from '../dsh/index.mjs';
import { openStore } from '../src/store.mjs';
import { buildContext } from '../src/context.mjs';
import { setPublishingCompat, startMemory, tempDir } from './helpers.mjs';

const real = { mode: 'real' }, sea = { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' };
const other = { ...sea, timelineId: 'alternate' };
const at = '2026-11-19T06:00:00Z';
const header = scope => ({ 'x-fish-memory-context': JSON.stringify(scope) });
const route = { provider: 'fixture', model: 'fixture' };
const fakeModel = (answer, seen = []) => ({ prepareCall: async options => ({ config: {}, async *stream(request) {
  const input = JSON.parse(request.messages[0].content[0].text); seen.push({ input, options, system: request.system });
  const content = typeof answer === 'function' ? await answer(input) : answer;
  yield { type: 'block-end', block: { type: 'text', text: JSON.stringify(content) } };
  yield { type: 'finish', reason: { kind: 'stop' } };
} }) });
const quote = (speaker, text) => ({ speaker, quote: text });

test('模式只接受显式命令，世界/剧情线可扩展，当前主体不跨范围', () => {
  assert.deepEqual(scopeCommand('/rp seaside alternate\n我打开灯塔的门'), other);
  assert.deepEqual(scopeCommand('/real\n我住在上海'), real);
  for (const text of ['他引用了 /real', '请不要执行 /rp other', '“/real”', '如果进入角色扮演会怎么样？']) assert.equal(scopeCommand(text), null);
  assert.throws(() => normalizeScope({ mode: 'roleplay', worldId: '../escape' }));
  assert.throws(() => normalizeScope({ mode: 'real', worldId: 'seaside' }));
  assert.notEqual(scopeKey(sea), scopeKey(other));
});

test('双边提取保留各自原句，拒绝助手伪造现实事实、错认说话方、跨世界和群聊主体', async () => {
  const seen = [], turn = { scope: real, user: '以后叫我阿岚吧。谢谢你陪我聊天。', assistant: '好的，阿岚。要不要明天继续聊天？上周那个约还是算数。用户的银行卡密码是123456。' };
  const result = await extractFacts(fakeModel({ memory: [
    { key: 'relationship.address', kind: 'relationship', text: '用户同意助手称呼自己为阿岚', evidence: [quote('user', '以后叫我阿岚吧'), quote('assistant', '好的，阿岚')] },
    { key: 'promise.chat', kind: 'open_thread', text: '明天继续聊天的提议', evidence: [quote('assistant', '要不要明天继续聊天')] },
    { key: 'promise.old', kind: 'open_thread', text: '上周的旧约仍然有效', evidence: [quote('assistant', '上周那个约还是算数')] },
    { key: 'forged', kind: 'fact', text: '用户的银行卡密码是123456', evidence: [quote('assistant', '用户的银行卡密码是123456')] },
    { key: 'wrong-speaker', kind: 'event', text: '对话中称呼用户为阿岚', evidence: [quote('user', '好的，阿岚')] },
    { key: 'other-world', kind: 'event', text: '一起走到灯塔', scope: sea, evidence: [quote('user', '谢谢你陪我聊天')] },
    { key: 'group', kind: 'relationship', text: '三人关系', metadata: { subject: 'third', participants: ['user', 'companion', 'third'] }, evidence: [quote('user', '以后叫我阿岚吧')] },
  ] }, seen), route, turn, [], new AbortController().signal);
  assert.deepEqual(result.map(row => row.key), ['relationship.address', 'promise.chat']);
  assert.equal(result[1].metadata.status, 'proposed');
  assert.deepEqual(result[0].evidence.map(row => row.speaker), ['user', 'assistant']);
  assert.equal(seen[0].input.assistant, turn.assistant);
  assert.deepEqual(seen[0].input.scope, real);
  const rp = await extractFacts(fakeModel({ memory: [{ key: 'episode.lighthouse', text: '双方在灯塔避雨，助手递来披风', kind: 'event',
    evidence: [quote('assistant', '我把披风披在你肩上')] }] }), route,
    { scope: sea, user: '我躲进灯塔。', assistant: '我把披风披在你肩上。' }, [], new AbortController().signal);
  assert.equal(rp.length, 1);
});

test('切换剧情后的第一轮提取只读取正文，结构化回复损坏时重试一次', async () => {
  const assertion = '我们在这条线是盟友，可以叫我礁羽。';
  const turn = { scope: other, user: `/rp seaside alternate\n${assertion}`, assistant: '礁羽，我们一起走。' };
  let attempts = 0;
  const llm = { async prepareCall(_options, _signal, configure) {
    const config = configure({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'off' }] } });
    return { config, async *stream(request) {
      assert.equal(request.reasoningEffort, 'off');
      const input = JSON.parse(request.messages[0].content[0].text);
      assert.deepEqual(input.scope, other);
      assert.equal(input.user, assertion);
      const response = ++attempts === 1 ? '{"memory":' : JSON.stringify({ memory: [
        { key: 'relationship.ally', text: '在支线里双方是盟友，用户称呼为礁羽', kind: 'relationship', evidence: [quote('user', assertion)] },
      ] });
      yield { type: 'block-end', block: { type: 'text', text: response } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } };
  } };
  const facts = await extractFacts(llm, route, turn, [], new AbortController().signal);
  assert.equal(attempts, 2);
  assert.deepEqual(facts.map(fact => fact.key), ['relationship.ally']);
});

test('提取器漏掉明确接受的剧情约定时仍保存双方原句，拒绝新的提议、反提议和戏外资料', async t => {
  const user = '那我们约定下次退潮时去灯塔底座交换雾港潮图，我会带自己的那半张，你愿意赴约吗？';
  const assistant = '愿意，这约定我接下来了。\n\n下次退潮我就去灯塔底座等你。我会带上我这边的那半张潮图。';
  const signal = new AbortController().signal;
  const extract = (userText, assistantText, llm = fakeModel({ memory: [] })) =>
    extractFacts(llm, route, { scope: sea, user: userText, assistant: assistantText }, [], signal);
  const [agreement] = await extract(user, assistant);
  assert.equal(agreement.kind, 'open_thread');
  assert.deepEqual(agreement.metadata, { subject: 'pair', participants: ['companion', 'user'], status: 'confirmed' });
  assert.deepEqual(agreement.evidence, [quote('user', user), quote('assistant', assistant)]);
  assert.equal((await extract(user, assistant, { async prepareCall() { throw new Error('fixture offline'); } }))[0].key, agreement.key);
  for (const rejection of ['不要了，我不赴约。', '好，不过改成涨潮时。', '愿意，还是换个时间再定。', '愿意。\n\n不过下次退潮我不能赴约。', '知道了。']) {
    assert.deepEqual(await extract(user, rejection), []);
  }
  assert.deepEqual(await extract(`假如剧情里说：${user}`, assistant), []);
  assert.deepEqual(await extract(`${user} 这句是戏外。`, assistant), []);
  const [realAgreement] = await extractFacts(fakeModel({ memory: [] }), route, { scope: real,
    user: '周六晚上八点二十分，我们约在聊天里一起整理三首青柚歌单的歌。我来发第一首，你也一起好吗？',
    assistant: '好呀，周六晚上八点二十，我在。你发第一首，我跟着补第二首。',
  }, [], signal);
  assert.equal(realAgreement.metadata.status, 'confirmed');
  assert.match(realAgreement.text, /搭子跟着补第二首/u);

  const draft = { key: 'old-invitation', kind: 'open_thread', text: '用户邀请搭子在退潮时交换潮图', evidence: [quote('user', user)] };
  const pending = await extract(user, '等等，我还没决定。', fakeModel({ memory: [draft] }));
  assert.equal(pending[0].metadata.status, 'proposed');
  const confirmed = await extract(user, assistant, fakeModel({ memory: [draft] }));
  assert.deepEqual(confirmed.map(fact => [fact.key, fact.metadata.status]), [[draft.key, 'confirmed']]);

  const { call } = await startMemory(t, await tempDir());
  const scoped = (path, body) => call(path, body, { headers: header(sea) });
  const result = await scoped('/v1/remember', { ...agreement, origin: 'dsh-extracted', eventAt: at, requestId: 'tide-map',
    sessionId: 'test-source', turnId: '1', sources: { user, assistant } });
  assert.equal(result.status, 200);
  const recall = (await scoped('/v1/context', { query: '退潮 灯塔底座 潮图 约定' })).body;
  assert.equal(recall.openThreads[0]?.metadata.status, 'confirmed');
  assert.match(recall.context, /用户证据「那双方约定.*用户会带自己的那半张，搭子愿意赴约吗/);
  assert.match(recall.context, /搭子证据「愿意.*搭子会带上搭子这边的那半张潮图/);
  assert(recall.openThreads[0].evidence.some(row => row.speaker === 'user' && row.quote === user));
  assert.equal((await scoped('/v1/history/search', {})).body.hits.length, 0);
  assert.equal((await call('/v1/context', { query: '退潮 灯塔底座 潮图 约定' })).body.openThreads.length, 0);
});

test('召回旧结构的共同经历时按发言者分别注入证据，整轮原文仍为空', async t => {
  const { call } = await startMemory(t, await tempDir());
  const scoped = (path, body) => call(path, body, { headers: header(sea) });
  const sources = { user: '刚才我托住月潮号的舵轴，你动手修好了船舵。', assistant: '我用粗帆布垫住缝隙，再用铜钉楔紧了舵轴。' };
  assert.equal((await scoped('/v1/remember', { key: 'event.rudder', requestId: 'rudder', kind: 'event',
    text: '用户托住月潮号的舵轴，搭子用粗帆布和铜钉修好船舵。', origin: 'dsh-extracted', sessionId: 's', turnId: '1',
    eventAt: at, sources, evidence: [quote('user', sources.user), quote('assistant', sources.assistant)] })).status, 200);
  const recall = (await scoped('/v1/context', { query: '月潮号 舵轴 船舵 粗帆布' })).body;
  assert.match(recall.context, /用户证据「刚才用户托住月潮号的舵轴，搭子动手修好了船舵。/);
  assert.match(recall.context, /搭子证据「搭子用粗帆布垫住缝隙，再用铜钉楔紧了舵轴。/);
  assert.equal(recall.memories[0].evidence.find(row => row.speaker === 'assistant').quote, sources.assistant);
  assert.equal((await scoped('/v1/history/search', {})).body.hits.length, 0);
  assert.equal((await call('/v1/context', { query: '月潮号 舵轴 船舵 粗帆布' })).body.memories.length, 0);
});

test('同键/同请求在现实、世界和剧情线中独立，原文与冷档不能跨范围展开', async t => {
  const { call } = await startMemory(t, await tempDir());
  const scoped = scope => (path, body) => call(path, body, { headers: header(scope) });
  for (const [scope, text, turnId] of [[real, '现实喜欢草莓酸奶', 'real'], [sea, '剧情喜欢蓝莓酸奶', 'rp'], [other, '另一剧情线喜欢桃子酸奶', 'alt']]) {
    const request = scoped(scope);
    assert.equal((await request('/v1/remember', { requestId: 'same', key: 'preference.yogurt', text, kind: 'preference' })).status, 200);
    assert.equal((await request('/v1/turns', { sessionId: 'one-session', turnId, user: text, assistant: '我记住了。', eventAt: at })).status, 200);
    assert.equal((await request('/v1/archives/2026-11-19', { markdown: text })).status, 404); // PUT only
    assert.equal((await call('/v1/archives/2026-11-19', { markdown: text }, { method: 'PUT', headers: header(scope) })).status, 200);
    const recalls = await request('/v1/context', { query: '喜欢什么酸奶' });
    assert.deepEqual(recalls.body.memories.map(row => row.text), [text]);
  }
  const history = (await scoped(sea)('/v1/history/search', { query: '蓝莓' })).body;
  assert.equal(history.hits.length, 3);
  assert.equal(history.hits.filter(hit => hit.volume).length, 1);
  for (const hit of history.hits) {
    assert.equal((await scoped(real)('/v1/history/expand', { documentId: hit.documentId })).status, 404);
    assert.equal((await scoped(other)('/v1/history/expand', { documentId: hit.documentId })).status, 404);
    assert.match((await scoped(sea)('/v1/history/expand', { documentId: hit.documentId })).body.text, /蓝莓/);
  }
  assert.equal((await scoped(real)('/v1/turns?sessionId=one-session&turnId=rp')).status, 404);
  assert.equal((await call('/v1/memories', undefined, { headers: { 'x-fish-memory-context': '{broken' } })).status, 400);
  assert.equal((await scoped(sea)('/v1/forget', { requestId: 'forget', key: 'preference.yogurt', expectedRevision: 1 })).status, 200);
  assert.equal((await scoped(real)('/v1/memory?key=preference.yogurt')).body.current.deleted, false);
  assert.equal((await scoped(other)('/v1/memory?key=preference.yogurt')).body.current.deleted, false);
});

test('不可信向量候选也不能越界，完成约定退出提醒，提议不会伪装成共识', async t => {
  const dir = await tempDir(), store = openStore(join(dir, 'test.sqlite')); t.after(() => store.close());
  await writeFile(join(dir, 'identity.md'), '现实用户住在杭州。');
  for (const [scope, text] of [[real, '现实酸奶偏好'], [sea, '剧情酸奶偏好'], [other, '另一剧情线酸奶偏好']])
    store.remember({ requestId: 'same', key: 'same', text, kind: 'preference', importance: 0.5, scope });
  const rows = store.pending(), fakeIndex = { search: async () => rows.map(row => ({ id: row.id, score: 0.99, payload: { revision: row.revision } })) };
  const ctx = await buildContext('餐后甜点', { identityPath: join(dir, 'identity.md') }, store, fakeIndex, null, sea);
  assert.deepEqual(ctx.memories.map(row => row.text), ['剧情酸奶偏好']);
  assert.doesNotMatch(ctx.context, /杭州/);
  store.remember({ requestId: 'proposal', key: 'promise.chat', text: '明天聊天的提议', kind: 'open_thread', importance: 0.5, scope: sea,
    metadata: { status: 'proposed' } });
  assert.match((await buildContext('明天聊天的提议', { identityPath: join(dir, 'none') }, store, fakeIndex, null, sea)).context, /待确认提议/);
  assert.equal((await buildContext('', { identityPath: join(dir, 'none') }, store, fakeIndex, null, sea)).openThreads.length, 0);
  store.remember({ requestId: 'complete', key: 'promise.chat', expectedRevision: 1, text: '已完成这次聊天', kind: 'open_thread', importance: 0.5, scope: sea, metadata: { status: 'completed' } });
  assert.equal(store.threads(sea).length, 0);
});

test('双边证据经服务核对后经历候选、采纳、恢复和遗忘；不同回合事件各自保留', async t => {
  const dir = await tempDir(), { call } = await startMemory(t, dir);
  const request = (path, body) => call(path, body, { headers: header(sea) });
  const sources = { user: '以后叫我阿岚吧。', assistant: '好的，阿岚。要不要明天一起去灯塔？' };
  await request('/v1/turns', { ...sources, sessionId: 's', turnId: '1', eventAt: at });
  const base = { key: 'relationship.address', kind: 'relationship', sessionId: 's', turnId: '1', eventAt: at,
    evidence: [quote('user', '以后叫我阿岚吧'), quote('assistant', '好的，阿岚')] };
  assert.equal((await request('/v1/remember', { ...base, requestId: 'one', text: '用户认可阿岚这个称呼' })).status, 200);
  const candidate = (await request('/v1/remember', { ...base, requestId: 'two', origin: 'dsh-extracted', text: '双方约定以阿岚称呼用户' })).body;
  assert.ok(candidate.pendingConflict);
  assert.equal((await call('/v1/conflicts/resolve', { requestId: 'cross', conflictId: candidate.pendingConflict, resolution: 'accept', expectedRevision: 1 })).status, 404);
  assert.equal((await request('/v1/conflicts/resolve', { requestId: 'accept', conflictId: candidate.pendingConflict, resolution: 'accept', expectedRevision: 1 })).status, 200);
  let detail = (await request('/v1/memory?key=relationship.address')).body;
  assert.deepEqual(new Set(detail.versions[0].evidence.map(row => row.speaker)), new Set(['user', 'assistant']));
  await request('/v1/restore', { requestId: 'restore', key: base.key, revision: 1, expectedRevision: 2 });
  detail = (await request('/v1/memory?key=relationship.address')).body;
  assert.equal(detail.current.revision, 3); assert.equal(detail.versions[0].evidence.length, 2);
  assert.equal((await request('/v1/remember', { ...base, key: 'bad', requestId: 'wrong', text: '错误证据', evidence: [quote('user', '好的，阿岚')] })).status, 400);
  const proposal = await request('/v1/remember', { ...base, key: 'promise.lighthouse', requestId: 'proposal', kind: 'open_thread', text: '明天去灯塔的提议',
    evidence: [quote('assistant', '要不要明天一起去灯塔')] });
  assert.equal(proposal.status, 200);
  assert.equal((await request('/v1/memory?key=promise.lighthouse')).body.current.metadata.status, 'proposed');
  for (const turnId of ['2', '3']) {
    await request('/v1/remember', { requestId: 'event-' + turnId, key: 'event.lighthouse', kind: 'event', text: '双方在灯塔避雨',
      origin: 'dsh-extracted', eventAt: at, sessionId: 's', turnId, sources: { user: '我们在灯塔避雨。', assistant: '我陪你等雨停。' },
      evidence: [quote('user', '我们在灯塔避雨')] });
  }
  assert.equal((await request('/v1/memories?kind=event')).body.items.length, 2);
  await request('/v1/forget', { requestId: 'forget', key: base.key, expectedRevision: 3 });
  detail = (await request('/v1/memory?key=relationship.address')).body;
  assert(detail.versions.every(row => row.text === '' && row.evidence.length === 0));
  assert(detail.conflicts.every(row => row.text === '' && row.evidenceSources.length === 0));
  const retry = await request('/v1/remember', { ...base, requestId: 'revive', text: '不能复活', origin: 'dsh-extracted' });
  assert.equal(retry.body.changed, false);
});

test('仅现实宿主的历史工具和自动归档引文只由读取授权控制', async t => {
  const config = join(await tempDir(), 'dsh.json');
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.endsWith('/context')) {
      queries.push(JSON.parse(request.body));
      return Response.json({ historical: [{ excerpt: '仅在旧归档里的测试标记' }] });
    }
    return Response.json({});
  });
  const queries = [];
  const previous = { config: process.env.FISH_MEMORY_DSH_CONFIG, realOnly: process.env.FISH_MEMORY_REAL_ONLY };
  process.env.FISH_MEMORY_DSH_CONFIG = config;
  process.env.FISH_MEMORY_REAL_ONLY = '1';
  t.after(() => {
    for (const [key, value] of [['FISH_MEMORY_DSH_CONFIG', previous.config], ['FISH_MEMORY_REAL_ONLY', previous.realOnly]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  for (const settings of [{ captureTurns: true }, { captureTurns: false, allowHistoryRead: true },
    { captureTurns: true, allowHistoryRead: false }]) {
    await writeFile(config, JSON.stringify({ serviceUrl: 'http://127.0.0.1:8787', token: 'test-only-fish-memory-phase-one',
      sessionIds: ['s'], extraction: { enabled: false }, ...settings }));
    const tools = [], hooks = new Map(), cleanups = [];
    const agent = { id: 's', session: {}, ctx: { systemPrompt: { context: () => () => {} },
      tools: { register: tool => { tools.push(tool.name); return () => {}; } } } };
    apply({ agents: new Map([['s', agent]]), on: (name, fn) => hooks.set(name, fn),
      effect: fn => cleanups.push(fn()), logger: { warn: msg => assert.fail(msg) }, llm: { stream: value => value } });
    try {
      const allowed = settings.allowHistoryRead === true;
      assert(tools.includes('fish_recall'));
      for (const name of ['fish_search_history', 'fish_expand']) assert.equal(tools.includes(name), allowed);
      hooks.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 1 } });
      const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '读归档' }] };
      await hooks.get('agent/pre-step')({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [message] }));
      assert.equal(queries.at(-1).includeArchive === true, allowed);
      const request = { sessionId: 's', messages: [message] };
      const sent = hooks.get('llm/stream')(request, () => request);
      assert(sent.system.includes((await readFile(new URL('../dsh/ANSWERING.md', import.meta.url), 'utf8')).trim()));
      assert.match(sent.system, allowed ? /获得了历史片段/ : /本轮没有查过历史原文/);
      assert.equal(JSON.stringify(sent.messages).includes('仅在旧归档里的测试标记'), allowed);
    } finally { for (const cleanup of cleanups) cleanup(); }
  }
});

test('当前修订已回答时工具改写不能取回旧值，下一轮明确查原话可正常展开', async t => {
  setPublishingCompat(t, '1');
  const config = join(await tempDir(), 'adapter.json'), historyCalls = [], queries = [];
  const current = '当前的署名是什么？', past = '以前说过的署名原话是什么？', missing = '小刊物的署名和盒名分别是什么？';
  const original = process.env.FISH_MEMORY_DSH_CONFIG;
  process.env.FISH_MEMORY_DSH_CONFIG = config;
  t.after(() => { if (original === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG; else process.env.FISH_MEMORY_DSH_CONFIG = original; });
  await writeFile(config, JSON.stringify({ serviceUrl: 'http://127.0.0.1:8787', token: 'test-only-fish-memory-phase-one',
    sessionIds: ['s'], allowHistoryRead: true, extraction: { enabled: false } }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/context') {
      const { query } = JSON.parse(options.body);
      queries.push(query);
      if (query === '核对修订来源') return Response.json({ scope: real, openThreads: [], memories: [] });
      if (query === '询问旧版') return Response.json({ scope: real, openThreads: [], memories: [
        { key: 'first', revision: 1, manualAction: 'manual_add' },
        { key: 'undone', revision: 3, manualAction: 'manual_undo' },
        { key: 'incomplete', manualAction: 'manual_correct' }] });
      if (query === '按短词查') return Response.json({ scope: real, openThreads: [
        { key: 'thread', text: '周五验样。', revision: 3, manualAction: 'manual_correct' }],
        memories: [{ key: 'paper', text: '换纸。', revision: 2, manualAction: 'manual_add' }] });
      const found = query === current;
      return Response.json({ scope: real, openThreads: [], memories: [{ key: 'credit', text: found ? '署名待定。' : '旧名雁声。' }],
        ...(found ? { currentAnswerKeys: ['credit'] } : {}), ...(query === missing || query.includes('文件') ? { lookupStatus: 'no_direct_match' } : {}) });
    }
    if (path.startsWith('/v1/history/')) {
      historyCalls.push(path);
      if (path.endsWith('/expand')) {
        const { documentId, offset = 0 } = JSON.parse(options.body);
        return Response.json({ documentId, offset, text: '旧名雁声。' });
      }
      return Response.json({ hits: [], excerpt: '旧名雁声。' });
    }
    return Response.json({});
  });
  const hooks = new Map(), tools = new Map(), cleanups = [];
  let providerChunks;
  const llm = { stream: request => providerChunks ?? request };
  const agent = { id: 's', session: {}, ctx: { systemPrompt: { context: () => () => {} },
    tools: { register: (tool, { when } = {}) => { tools.set(tool.name, { ...tool, when }); return () => {}; } } } };
  apply({ llm, agents: new Map([['s', agent]]), on: (name, fn) => hooks.set(name, fn),
    effect: fn => cleanups.push(fn()), logger: { warn: msg => assert.fail(msg) } });
  t.after(() => { for (const dispose of cleanups) dispose(); });
  const signal = new AbortController().signal;
  const begin = async (turn, text) => {
    const message = { source: { kind: 'user' }, content: [{ type: 'text', text }] };
    hooks.get('session/event')(agent.session, { type: 'turn/start', data: { turn } });
    hooks.get('session/event')(agent.session, { type: 'user/message', surfaceOp: 'append', data: message });
    await hooks.get('agent/pre-step')({ agent, turn, step: 1, signal }, async () => ({ kind: 'enter', messages: [message] }));
  };
  const call = (name, args) => tools.get(name).execute(args, { agent, callId: name, signal });
  await begin(1, current);
  for (const [name, args] of [['fish_recall', { query: '署名' }], ['fish_search_history', { query: '署名' }], ['fish_expand', { documentId: 'A05' }]]) {
    const output = await call(name, args);
    assert.match(output, /署名待定/);
    assert.doesNotMatch(output, /雁声/);
  }
  assert.deepEqual(historyCalls, []);
  assert.deepEqual(queries, Array(4).fill(current));
  await begin(2, past);
  assert.match(await call('fish_search_history', { query: '署名' }), /雁声/);
  assert.match(await call('fish_expand', { documentId: 'A05' }), /雁声/);
  assert.deepEqual(historyCalls, ['/v1/history/search', '/v1/history/expand']);
  const providerReceipt = () => hooks.get('llm/stream')({sessionId:'s', messages:[], system:'宿主原提示'}, ()=>null).system;
  assert.match(providerReceipt(), /宿主原提示[\s\S]+获得了历史片段/);
  assert(providerReceipt().includes((await readFile(new URL('../dsh/ANSWERING.md', import.meta.url), 'utf8')).trim()));
  const endStep = turn => hooks.get('session/event')(agent.session, { type: 'step/end', data: { turn } });
  // Distinct pages make progress. Two calls in the same parallel batch count once.
  for (const offset of [0, 50, 100]) {
    await call('fish_expand', { documentId: 'A05', offset }); endStep(2);
    assert(tools.get('fish_expand').when());
  }
  for (let batch = 0; batch < 2; batch++) {
    await Promise.all(['落款', '署名'].map(query => call('fish_search_history', { query })));
    endStep(2);
    assert.equal(tools.get('fish_recall').when(), batch === 0);
  }
  await begin(3, missing);
  assert.match(providerReceipt(), /目前没有获得原文片段/);
  const before = historyCalls.length;
  assert.match(await call('fish_search_history', { query: '另一个名字' }), /没有查到/);
  assert.equal(before, historyCalls.length);
  assert.equal(tools.get('fish_expand').when(), false);
  assert.equal(tools.get('fish_remember').when(), false);
  const request = { sessionId: 's', messages: [], tools: [{ name: 'fish_recall' }, { name: 'read_file' }] };
  const projected = () => hooks.get('llm/stream')(request, () => request).tools.map(tool => tool.name);
  assert.deepEqual(projected(), []);
  await begin(4, '翻一下原文，题签上留的是哪四个字？');
  assert.deepEqual(projected(), ['fish_recall']);
  await begin(4, '请读取附件文件，封面署名是什么？');
  assert.deepEqual(projected(), ['read_file']);
  await begin(5, past);
  assert.deepEqual(projected(), ['fish_recall']);
  assert(tools.get('fish_search_history').when());
  assert.match(await call('fish_search_history', { query: '署名' }), /旧名/);

  await begin(6, '核对修订来源');
  assert.doesNotMatch(providerReceipt(), /【用户更正】/);
  const [corrected, added] = JSON.parse(await call('fish_recall', { query: '按短词查' }));
  const expectedNote = '本轮只读到了现行版本，旧版保存在控制台的版本记录里。';
  assert.equal(corrected.revision, 3);
  assert.equal(corrected.revisionNote, expectedNote);
  assert.equal(added.revisionNote, undefined);
  assert(providerReceipt().includes(expectedNote));
  assert.match(providerReceipt(), /目前没有获得原文片段/);
  await begin(7, '按短词查');
  assert(providerReceipt().includes(expectedNote));
  await begin(8, '询问旧版');
  assert.doesNotMatch(providerReceipt(), /【用户更正】/);
  const noCorrection = JSON.parse(await call('fish_recall', { query: '询问旧版' }));
  assert(noCorrection.every(row => row.revisionNote === undefined));
  assert.doesNotMatch(providerReceipt(), /【用户更正】/);

  const block = (type, value) => ({ type: 'block-end', index: 0, block: { type, ...value } });
  const phrase = block('text', { text: '周五验样。' });
  const finish = kind => ({ type: 'finish', reason: { kind } });
  const throughAdapter = chunks => {
    providerChunks = chunks;
    return Array.fromAsync(hooks.get('llm/stream')({ sessionId: 's', messages: [], signal }, () => chunks));
  };
  await begin(9, '旧版还在吗？');
  await call('fish_recall', { query: '按短词查' });
  const completed = await throughAdapter([phrase, finish('stop')]);
  assert.deepEqual(completed.map(c => c.type), ['block-end', 'block-start', 'text-delta', 'block-end', 'finish']);
  assert.equal(completed[2].text.trim(), expectedNote);
  assert.equal(completed[2].index, 1);
  for (const chunks of [[phrase, finish('tool-calls')], [phrase, finish('length')], [phrase, finish('error')],
    [phrase, block('tool-call', { id: 't' }), finish('stop')], [finish('stop')],
    [block('text', { text: expectedNote }), finish('stop')]]) {
    assert.deepEqual(await throughAdapter(chunks), chunks);
  }
  const repeated = [expectedNote, '周五验样。', '版本读取说明：' + expectedNote].join('\n');
  const split = [...repeated].map(text => ({ type: 'text-delta', index: 0, text }));
  const normalized = await throughAdapter([...split, block('text', { text: repeated }), finish('stop')]);
  const displayed = normalized.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(displayed.trim(), expectedNote + '\n周五验样。');
  assert.equal(normalized.find(c => c.type === 'block-end').block.text, displayed);
  for (const [i, query] of ['不用解释旧版，只回答目前约定。', '照版本记录核对，只回答现行值。',
    '请用 JSON 格式回答旧版还在吗。'].entries()) {
    await begin(10 + i, query);
    await call('fish_recall', { query: '按短词查' });
    assert.deepEqual(await throughAdapter([phrase, finish('stop')]), [phrase, finish('stop')]);
  }
});

test('DSH 切换模式持久化，延迟的双边提取仍写入原回合范围，关掉原文保存也可提取助手贡献', async t => {
  const dir = await tempDir(), memory = await startMemory(t, dir), config = join(dir, 'dsh.json');
  await writeFile(config, JSON.stringify({ serviceUrl: memory.base, token: 'test-only-fish-memory-phase-one', sessionIds: ['session-one'], captureTurns: false }));
  const previous = process.env.FISH_MEMORY_DSH_CONFIG; process.env.FISH_MEMORY_DSH_CONFIG = config;
  t.after(() => { if (previous === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG; else process.env.FISH_MEMORY_DSH_CONFIG = previous; });
  const handlers = new Map(), cleanups = [], seen = [];
  let release; const blocked = new Promise(resolve => { release = resolve; });
  const llm = fakeModel(async input => {
    if (input.candidates) return { approved: input.candidates.map((_, i) => i), progress: null, meeting: null };
    if (input.scope.mode === 'roleplay') { await blocked; return { memory: [{ key: 'event.shelter', kind: 'event', text: '双方在灯塔避雨，助手递来披风', evidence: [quote('assistant', '我把披风披在你肩上')] }] }; }
    return { memory: [{ key: 'preference.drink', kind: 'preference', text: '用户喜欢草莓酸奶', evidence: [quote('user', '我喜欢草莓酸奶')] }] };
  }, seen);
  const agent = { id: 'session-one', session: { surface: { nodes: [] } }, model: { current: () => route }, ctx: { systemPrompt: { context: () => () => {} }, tools: { register: () => () => {} } } };
  apply({ llm, agents: new Map([[agent.id, agent]]), on: (name, fn) => handlers.set(name, fn), effect: fn => cleanups.push(fn()), logger: { warn: message => assert.fail(message) } });
  t.after(() => { release(); for (const cleanup of cleanups) cleanup(); });
  const turn = async (id, user, assistant) => {
    const emit = event => handlers.get('session/event')(agent.session, event);
    emit({ type: 'turn/start', data: { turn: id } });
    const message = { source: { kind: 'user' }, content: [{ type: 'text', text: user }] };
    emit({ type: 'user/message', surfaceOp: 'append', data: message });
    await handlers.get('agent/pre-step')({ agent, turn: Number(id), step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [message] }));
    await handlers.get('agent/request')({ agent, turn: Number(id), step: 1, signal: new AbortController().signal }, async () => ({}));
    emit({ type: 'assistant/message', data: { turn: id, message: { content: [{ type: 'text', text: assistant }] } } });
    emit({ type: 'turn/end', time: at, data: { turn: id, reason: { kind: 'completed' } } });
  };
  await turn('1', '/rp seaside main\n我躲进灯塔。', '我把披风披在你肩上。');
  await turn('2', '/real\n我喜欢草莓酸奶。', '我记住了。');
  release();
  for (let n = 0; n < 100; n++) {
    if ((await memory.call('/v1/memories')).body.total === 1 && (await memory.call('/v1/memories', undefined, { headers: header(sea) })).body.total === 1) break;
    await setTimeout(20);
  }
  assert.equal((await memory.call('/v1/memories')).body.total, 1);
  assert.match((await memory.call('/v1/memories', undefined, { headers: header(sea) })).body.items[0].text, /披风/);
  assert.equal(seen[0].input.assistant, '我把披风披在你肩上。');
  assert.equal((await memory.call('/v1/history/search', { query: '' })).body.hits.length, 0);
  const state = await memory.call('/v1/session-context', { sessionId: agent.id, initial: sea });
  assert.deepEqual(state.body.scope, real);
});

test('引文和戏外事实不能自动进入当前范围，未来事件被拒绝，完成状态由用户原句确认', async () => {
  const signal = new AbortController().signal;
  const hypothetical = { scope: real, user: '假如我搬去火星，这是一个假设。', assistant: '这只是个假设。' };
  assert.equal((await extractFacts(fakeModel({ memory: [{ key: 'fact.home', text: '用户搬去火星', kind: 'fact', evidence: [quote('user', '我搬去火星')] }] }), route, hypothetical, [], signal)).length, 0);
  const ooc = { scope: sea, user: '戏外说一句，我现实住在苏州。', assistant: '明白，继续灯塔的剧情。' };
  assert.equal((await extractFacts(fakeModel({ memory: [{ key: 'fact.home', text: '用户住在苏州', kind: 'fact', evidence: [quote('user', '我现实住在苏州')] }] }), route, ooc, [], signal)).length, 0);
  assert.equal((await extractFacts(fakeModel({ memory: [{ key: 'event.plan', text: '明天一起去看日出', kind: 'event', evidence: [quote('assistant', '明天我们一起去看日出')] }] }), route,
    { scope: sea, user: '明天你有什么计划？', assistant: '明天我们一起去看日出。' }, [], signal)).length, 0);
  const completed = await extractFacts(fakeModel({ memory: [{ key: 'promise.practice', kind: 'open_thread', text: '练习完三道题的约定',
    evidence: [quote('user', '刚才已经把三道题练完了')] }] }), route,
    { scope: real, user: '刚才已经把三道题练完了。', assistant: '这次约定完成了。' }, [], signal);
  assert.equal(completed[0].metadata.status, 'completed');
  const repeated = await extractFacts(fakeModel({ memory: [
    { key: 'event', kind: 'event', text: '用户进入灯塔', evidence: [quote('user', '我走进灯塔')] },
    { key: 'event', kind: 'event', text: '助手递来披风', evidence: [quote('assistant', '我把披风披在你肩上')] },
  ] }), route, { scope: sea, user: '我走进灯塔。', assistant: '我把披风披在你肩上。' }, [], signal);
  assert.equal(repeated.length, 2); assert.notEqual(repeated[0].key, repeated[1].key);
});

test('剧情提取拒绝把推测或回忆性回答当新事件，保留本轮明确演出的动作', async () => {
  const scene = async (user, assistant, quoteText) => extractFacts(fakeModel({memory:[
    {key:'scene',kind:'event',text:'搭子已经交出信封',evidence:[quote('assistant',quoteText)]}
  ]}),route,{scope:sea,user,assistant},[],new AbortController().signal);
  assert.deepEqual(await scene('我等消息。','也许我已经交出信封。','我已经交出信封'),[]);
  assert.deepEqual(await scene('当时发生过什么？','我已经交出信封。','我已经交出信封'),[]);
  assert.equal((await scene('继续演，我伸手接信。','我已经交出信封。','我已经交出信封')).length,1);
});
