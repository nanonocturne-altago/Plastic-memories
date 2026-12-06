import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { extractFacts } from '../dsh/extract.mjs';
import { evidenceInScope, groundedMetadata } from '../dsh/memory-contract.mjs';
import { openStore } from '../src/store.mjs';
import { buildContext } from '../src/context.mjs';
import { setPublishingCompat, startMemory, tempDir } from './helpers.mjs';

const real = { mode: 'real' }, story = { mode: 'roleplay', worldId: 'book', timelineId: 'main' };
const question = '封面署名和收样书盒子的名字分别是什么？';
const denied = '封面署名是什么，我们没有确认过，我不知道。';
const signature = '封面署名用南枝，不写我的真名。';
const box = '我把清点样书的盒子叫栗壳匣。';
const uncertain = '双方还没有确认过封面署名。';
const quote = (speaker, value) => ({ speaker, quote: value });

test('证据规则规范化语境，原句定位仍须逐字匹配', () => {
  const line = '我喜欢蓝色';
  assert.equal(evidenceInScope(real, '假\u200b如' + line, line), false);
  assert.equal(evidenceInScope(story, line + '（戏\u200b外）', line), false);
  assert.equal(evidenceInScope(story, 'ＯＯＣ ' + line, line), false);
  assert.equal(evidenceInScope(real, '我喜欢Ａ色', '我喜欢A色'), false);
  assert.equal(evidenceInScope(real, '我喜欢Ａ色', '我喜欢Ａ色'), true);

  for (const padding of ['\u200b', '\u034f', '\u0301', '\ufe0f']) {
    assert.equal(evidenceInScope(real, '假如' + padding.repeat(60) + line, line), false);
    assert.equal(evidenceInScope(story, line + padding.repeat(60) + '戏外', line), false);
  }

  const status = text => groundedMetadata('open_thread', {}, [quote('user', text)], real).status;
  assert.equal(status('假\u200b如已经完成'), 'confirmed');
  assert.equal(status('已经完\u200b成'), 'completed');
  assert.throws(() => groundedMetadata('event', {}, [quote('user', '明\u200b天一起练习')], real), /未来计划/);
});
const evidence = [quote('user', question), quote('assistant', denied)];
const auto = (key, text, proof, turnId, kind = 'fact') => ({
  key, text, kind, origin: 'dsh-extracted', sessionId: 'author', turnId, evidence: proof,
  eventAt: '2026-11-27T08:00:00Z', importance: 0.6, requestId: randomUUID(),
});

test('同一回合逐项核验证据，保留用户决定、明确撤回，拦截带问句片段的助手否认', async t => {
  const user = '我选“小船过闸”。' + signature + '排版时怎么摆？';
  const entries = [auto('credit', '封面署名为南枝。', [quote('user', signature)], 'a'),
    auto('mistake', '用户选择了排版。', [quote('user', '排版时')], 'a')];
  const model = { prepareCall: async () => ({ config: {}, async *stream() {
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify({ memory: entries }) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }) };
  assert.deepEqual((await extractFacts(model, {}, { user, assistant: '', scope: real }, [], new AbortController().signal)).map(e => e.key), ['credit']);
  const service = await startMemory(t, await tempDir());
  const remember = row => service.call('/v1/remember', row);
  await service.call('/v1/turns', { sessionId: 'author', turnId: 'b', user: question, assistant: denied });
  for (const proof of [evidence, [quote('user', '封面署名')], [quote('assistant', denied)]]) {
    assert.equal((await remember(auto('invalid', uncertain, proof, 'b', 'open_thread'))).status, 422);
  }
  assert.equal((await service.call('/v1/context', { query: question })).body.openThreads.length, 0);
  const changed = '之前说的南枝取消，署名还没定。';
  const initial = await remember({ ...entries[0], sources: { user } }); assert(initial.status < 300);
  const correction = await remember({ ...auto('credit', '封面署名还没定。', [quote('user', changed)], 'c'), sources: { user: changed } });
  assert(correction.status < 300);
  assert.equal(correction.body.revision, 2);
});

test('旧库补审可追溯，复合问法双向找全，隔离范围，忽略作废的旧向量', async () => {
  const root = await tempDir(), path = join(root, 'store.sqlite');
  let store = openStore(path);
  const put = (turnId, user, assistant, data, scope = real) => {
    store.saveTurn({ sessionId: 'author', turnId, user, assistant, scope });
    return store.remember({ ...data, scope, evidence: data.evidence.map(e => ({ ...e, status: 'verified' })) });
  };
  put('a', signature, '好的。', auto('credit', '封面署名是南枝。', [quote('user', signature)], 'a'));
  put('box', box, '', auto('box', '收样书盒子叫栗壳匣。', [quote('user', box)], 'box'));
  put('b', question, denied, auto('invalid', uncertain, evidence, 'b', 'open_thread'));
  put('rp', question, denied, auto('invalid', uncertain, evidence, 'rp', 'open_thread'), story);
  const intentional = '双方还没确认封底样式。';
  put('c', intentional, denied, auto('undecided', intentional, [quote('user', intentional), quote('assistant', denied)], 'c', 'open_thread'));
  store.close();
  const db = new DatabaseSync(path);
  const badId = db.prepare("SELECT id FROM memories WHERE logical_key='invalid' AND scope_key='real'").get().id;
  db.prepare("DELETE FROM settings WHERE name='review-real-extractions-v2'").run(); db.close();
  for (let restart = 0; restart < 2; restart++) {
    store = openStore(path);
    try {
      const detail = store.detail('invalid');
      assert.equal(detail.current.action, 'evidence_retracted');
      assert.equal(detail.versionTotal, 2);
      assert.equal(detail.versions[1].evidence.length, 2);
      assert.equal(store.getTurn('author', 'b', real).assistant_text, denied);
      assert(store.detail('undecided').current.deleted === false && !store.detail('invalid', { scope: story }).current.deleted);
      assert(store.pending().some(row => row.id === badId && row.deleted));
      for (const query of [question, '收样书盒子的名字和封面署名分别是什么？']) {
        const result = await buildContext(query, { identityPath: join(root, 'none') }, store,
          { search: async () => [{ id: badId, score: 1, payload: { revision: 1 } }] });
        assert.deepEqual(new Set(result.memories.map(m => m.key)), new Set(['credit', 'box']));
        assert.equal(result.trace.staleVectorCount, 1);
        assert(!result.openThreads.some(r => r.key === 'invalid'));
        assert.equal(result.missingTopics, undefined);
      }
      if (restart) {
        assert(store.restore({ key: 'invalid', revision: 1, expectedRevision: 2, requestId: randomUUID() }).changed);
        assert.equal(store.detail('invalid').current.origin, 'explicit');
      }
    } finally { store.close(); }
  }
});

test('缺项只在允许历史时检索用户原句，窗口外也能查回；排除助手、假设和其他剧情', async () => {
  const root = await tempDir(), store = openStore(join(root, 'store.sqlite'));
  try {
    const turn = (turnId, user, assistant, scope = real) => store.saveTurn({ sessionId: 'author', turnId, user, assistant, scope });
    turn('a', signature + '这是同回合的私密尾句。', '');
    turn('q', '封面署名是什么？', '封面署名是助手编的。');
    turn('hypothetical', '假设封面署名写错了。', '');
    turn('rp', '封面署名用冬舟。', '', story);
    for (let i = 0; i < 201; i++) turn('filler' + i, '今天聊散步。', '好的。');
    const ask = (scope, allowed) => buildContext('封面署名是什么？', { identityPath: join(root, 'none') },
      store, { search: async () => null }, undefined, scope, undefined, allowed);
    const closed = await ask(real, false);
    assert.deepEqual(closed.missingTopics, ['封面署名']); assert.equal(closed.historyEvidence, undefined);
    assert.equal(closed.lookupStatus, 'no_direct_match');
    assert.doesNotMatch(closed.context, /南枝|冬舟/);
    const allowed = await ask(real, true);
    assert.equal(allowed.historyEvidence[0].quote, signature);
    assert.equal(allowed.lookupStatus, undefined);
    assert.doesNotMatch(allowed.context, /私密尾句|助手编的|写错了|冬舟/);
    const rp = await ask(story, true);
    assert.match(rp.context, /冬舟/); assert.doesNotMatch(rp.context, /南枝/);
  } finally { store.close(); }
});


test('全缺项按范围结束查找，原文请求、冷档命中和部分有据的查询可继续', async () => {
  const root = await tempDir(), store = openStore(join(root, 'test.sqlite'));
  try {
    const ask = (query, allow = false, scope = real) => buildContext(query, { identityPath: join(root, 'none') },
      store, { search: async () => null }, undefined, scope, undefined, allow);
    assert.equal((await ask(question)).lookupStatus, 'no_direct_match');
    assert.equal((await ask('查一下历史原文，封面署名是什么？', true)).lookupStatus, undefined);
    store.history.put({ id: 'cold', kind: 'archive', scope: story, title: '剧情',
      text: '封面署名用墨白。', date: '2026-11-28', eventAt: '2026-11-28T10:00:00Z', truncated: false });
    assert.equal((await ask(question, true)).lookupStatus, 'no_direct_match');
    assert.equal((await ask(question, true, story)).lookupStatus, undefined);
    assert.equal((await ask(question, false, story)).lookupStatus, 'no_direct_match');
    store.remember({ ...auto('garden', '阳台盆栽的标签是白陶片。', [], 'garden'),
      origin: 'explicit', evidence: undefined });
    const garden = store.pending().find(row => row.key === 'garden');
    const askVector = score => buildContext(question, { identityPath: join(root, 'none') }, store,
      { search: async () => [{ id: garden.id, score, payload: { revision: garden.revision } }] });
    const marginal = await askVector(0.655);
    assert.equal(marginal.lookupStatus, 'no_direct_match');
    assert.doesNotMatch(JSON.stringify(marginal.memories), /白陶片/);
    assert(marginal.trace.candidates.some(c => c.key === 'garden' && c.reason === 'no_topic_evidence' && !c.selected));
    const strong = await askVector(0.92);
    assert.equal(strong.lookupStatus, undefined);
    assert(strong.memories.some(m => m.key === 'garden'));
    store.remember({ key: 'box', kind: 'fact', origin: 'explicit', importance: 0.5, text: box, scope: real, requestId: 'box', sessionId: null, turnId: null });
    const partial = await ask(question);
    assert.deepEqual(partial.missingTopics, ['封面署名']);
    assert.equal(partial.lookupStatus, undefined);
  } finally { store.close(); }
});

test('未定状态必须有同一属性的用户陈述；其他属性、问句或截短的引文不能借作证据', async t => {
  const service = await startMemory(t, await tempDir());
  const submit = async (id, user, claim, userQuote, assistantQuote = claim) => {
    const proof = [quote('user', userQuote), quote('assistant', assistantQuote)];
    await service.call('/v1/turns', { sessionId: 'author', turnId: id, user, assistant: assistantQuote });
    const row = auto(id, claim, proof, id, 'open_thread');
    const model = { prepareCall: async () => ({ config: {}, async *stream() {
      yield { type: 'block-end', block: { type: 'text', text: JSON.stringify({ memory: [row] }) } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } }) };
    const result = await extractFacts(model, {}, { user, assistant: assistantQuote, scope: real }, [], new AbortController().signal);
    const { status } = await service.call('/v1/remember', row);
    assert.equal(Boolean(result.length), status < 300);
    return status;
  };
  const original = '展场地点还没定。小刊物的封面署名是什么？';
  const bad = '用户和搭子已确认小刊物的封面署名还没定。';
  assert.equal(await submit('wrong', original, bad, original, '小刊物的封面署名还没定。'), 422);
  assert.equal(await submit('short-proof', original, bad, '还没定'), 422);
  assert.equal(await submit('wrong-venue', '署名未定。展场地点确定了吗？', '展场地点待定。', '署名未定。'), 422);
  assert.equal(await submit('different-object', '《甲刊》的署名未定。', '《乙刊》的署名未定。', '《甲刊》的署名未定。'), 422);
  assert.equal(await submit('combined-claim', original, '展场地点和封面署名都未定。', '展场地点还没定。'), 422);
  assert(await submit('two-properties', '展场地点和开幕时间都未定。', '开幕时间未定。', '展场地点和开幕时间都未定。') < 300);
  assert(await submit('venue', original, '展场地点未定。', original) < 300);
  assert(await submit('credit', '署名还没定。', '小刊物的封面署名暂未确定。', '署名还没定。') < 300);
  const result = (await service.call('/v1/context', { query: '署名和展场地点分别是什么？' })).body;
  assert.deepEqual(new Set(result.openThreads.map(m => m.key)), new Set(['venue', 'credit']));
});

test('撤回后优先使用当前修订，只有询问旧值才展示旧名及撤回结果，另一个属性仍可找回', async t => {
  setPublishingCompat(t, '1');
  const root = await tempDir(), path = join(root, 'store.sqlite');
  let store = openStore(path);
  const add = (key, text, user, time) => {
    store.saveTurn({ sessionId: 'author', turnId: String(time), user, assistant: '收到。' });
    store.remember({ ...auto(key, text, [{ ...quote('user', user), status: 'verified' }], String(time)),
      eventAt: new Date(Date.UTC(2026, 10, time)).toISOString() });
  };
  add('credit', '封面署名为雁声。', '封面署名用雁声。', 1);
  add('box', '清点样书的盒子叫青匣。', '我把清点样书的盒子叫青匣。', 2);
  add('credit', '之前的封面署名雁声已撤回，署名目前待定。', '之前说的雁声取消，署名还没定。', 3);
  store.close(); store = openStore(path);
  try {
    const options = { identityPath: join(root, 'none') };
    const index = { search: async () => [], searchWithArchive: async () => ({ warm: [], archive: [] }) };
    const archive = { recallArchive: async () => [{ excerpt: '封面署名用雁声。' }] };
    for (const history of [false, true]) {
      for (const query of ['现在封面署名是什么？',
        '收样书盒子的名字和封面署名分别是什么？', '封面该印谁的名字，收样书用的那个盒子又叫什么？', '封面署名',
        '以前的盒子叫什么？现在的封面署名是什么？', '封面落款定下来了吗？']) {
        const res = await buildContext(query, options, store, index, undefined, real, history ? archive : undefined, history);
        assert.match(res.context, /署名待定/);
        assert.doesNotMatch(JSON.stringify([res.context, res.memories, res.openThreads, res.historical, res.historyEvidence]), /雁声/);
        assert(res.memories.some(row => row.key === 'credit' && row.revision === 2 && row.evidence[0].quote === '署名还没定'));
        if (query.includes('盒子')) assert.match(res.context, /青匣/);
      }
      // The fixture has no evidence connecting this particular title to the unnamed booklet.
      const unrelated = await buildContext('《手札》的封面署名究竟是什么？', options, store, index, undefined, real, history ? archive : undefined, history);
      assert.equal(unrelated.memories.length, 0);
      assert.doesNotMatch(unrelated.context, /雁声|署名待定/);
      const changes = await buildContext('封面署名和样书盒子分别是什么，哪个后来改过？', options, store, index, undefined, real, undefined, history);
      assert.match(changes.context,/雁声/);assert.match(changes.context,/署名待定/);assert.match(changes.context,/青匣/);
      const past = await buildContext('以前说过的封面署名是什么？', options, store, index, undefined, real, undefined, history);
      assert.match(past.context, /雁声/); assert.match(past.context, /已撤回/); assert.match(past.context, /署名待定/);
    }
    assert.equal(store.detail('credit').versions[1].evidence[0].quote, '封面署名用雁声。');
    add('credit', '新的封面署名是青枫。', '封面署名改用青枫。', 4);
    const current = await buildContext('封面署名是什么？', options, store, index);
    assert.match(current.context, /青枫/); assert.doesNotMatch(current.context, /雁声|署名待定/);
  } finally { store.close(); }
});

test('旧库指代只接受同范围唯一且经用户核实的书名，重复暗号不能跨书匹配', async t => {
  setPublishingCompat(t, '1');
  const root = await tempDir(), store = openStore(join(root, 'store.sqlite'));
  const add = (key, text, line, scope = real, speaker = 'user') => store.remember({
    ...auto(key, text, [{ speaker, quote: line, status: 'verified' }], key), scope,
  });
  const query = '《纸环甲》的封面署名是什么？';
  const recall = () => buildContext(query, { identityPath: join(root, 'none') }, store, { search: async () => [] });
  try {
    add('legacy', '该书装订暗号为「星钩四七」；封面署名已撤回，署名目前待定。', '之前说的晴砂取消，署名还没定。');
    const anchor = title => '《' + title + '》的装订暗号是「星钩四七」。';
    add('retired', '《纸环甲》的旧装订暗号是「星钩四七」。', '《纸环甲》的旧装订暗号是「星钩四七」。');
    add('unattested', anchor('纸环甲'), anchor('纸环甲'), real, 'assistant');
    add('elsewhere', anchor('纸环甲'), anchor('纸环甲'), story);
    assert.equal((await recall()).decisionAnswer, undefined);
    add('verified', anchor('纸环甲'), anchor('纸环甲'));
    assert.equal((await recall()).decisionAnswer.current, '署名待定');
    add('collision', anchor('纸环乙'), anchor('纸环乙'));
    assert.equal((await recall()).decisionAnswer, undefined);
  } finally { store.close(); }
});

test('只存在旧原文的署名需要读取授权，忽略其他作品及当前决定之后的发言', async t => {
  setPublishingCompat(t, '1');
  const root = await tempDir(), store = openStore(join(root, 'store.sqlite'));
  const record = '《织叶册》的署名待定。';
  const raw = '《织叶册》的署名为「麦珠」。';
  const turn = (id, user, date) => store.saveTurn({ sessionId: 'author', turnId: id, user, assistant: '收到。', eventAt: date });
  const query = '《织叶册》以前打算用什么署名？现在还用吗？';
  try {
    turn('raw', raw, '2026-11-01T00:00:00Z');
    turn('other', '《海羽册》的署名为「松子」。', '2026-11-02T00:00:00Z');
    turn('later', '《织叶册》的署名为「卷萤」。', '2026-11-28T00:00:00Z');
    store.remember(auto('current', record, [{ ...quote('user', record), status: 'verified' }], 'fact'));
    for (const allowed of [false, true]) {
      const result = await buildContext(query, { identityPath: join(root, 'none') }, store,
        { search: async () => [] }, undefined, real, undefined, allowed);
      assert.equal(result.decisionAnswer.past, allowed ? raw : null);
      assert.equal(result.historyEvidence?.length ?? 0, allowed ? 1 : 0);
      assert.doesNotMatch(JSON.stringify(result.decisionAnswer), /松子|卷萤/);
    }
  } finally { store.close(); }
});

test('存档回合提供双方证据的校验语境，合法引文保持逐字一致', async t => {
  const { call } = await startMemory(t, await tempDir());
  const line = '我喜欢雨声', user = '假如' + line, assistant = '假设' + line;
  assert.equal((await call('/v1/turns', { sessionId: 'author', turnId: 'saved', user, assistant })).status, 200);
  for (const speaker of ['user', 'assistant']) {
    const input = auto('rain', line, [quote(speaker, line)], 'saved');
    assert.equal((await call('/v1/remember', { ...input, sources: { [speaker]: line } })).status, 400);
  }
  const legacy = auto('rain', line, line, 'saved');
  assert.equal((await call('/v1/remember', { ...legacy, sourceText: line })).status, 400);
  const full = '周末散步时，' + line + '。';
  await call('/v1/turns', { sessionId: 'author', turnId: 'ordinary', user: full, assistant: '收到' });
  for (const [key, proof] of [['array', { evidence: [quote('user', line)], sources: { user: line } }],
    ['single', { evidence: line, sourceText: line }]]) {
    const row = { key, requestId: key, text: line, sessionId: 'author', turnId: 'ordinary', ...proof };
    assert.equal((await call('/v1/remember', row)).status, 200);
    const replay = key === 'array' ? { sources: { user: full } } : { sourceText: full };
    assert.equal((await call('/v1/remember', { ...row, ...replay })).status, 200);
    const detail = (await call('/v1/memory?key=' + key)).body;
    const evidence = detail.versions[0].evidence[0];
    assert.equal(evidence.quote, line);
  }
});
