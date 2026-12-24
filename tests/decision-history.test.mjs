import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildContext, buildContextViews } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers.mjs';

const real = { mode: 'real' };
const east = { mode: 'roleplay', worldId: 'atlas', timelineId: 'east' };
const west = { ...east, timelineId: 'west' };
const cases = [
  ['《苇渡》正刊的封面署名', '砚蒲', '撤回《苇渡》正刊之前的封面署名，署名待定。', '《苇渡》正刊的封面署名现在定了吗？'],
  ['雾栈桌面端的验收负责人', '陆棠', '撤回雾栈桌面端之前的验收负责人安排，验收负责人待定。', '雾栈桌面端的验收负责人现在定了吗？'],
  ['岚溪春游的集合地点', '鹭石亭', '撤回岚溪春游之前的集合地点，集合地点待定。', '岚溪春游现在的集合地点定在哪里？'],
  ['周末搬家的取件人', '陶姨', '我决定取消周末搬家的取件人安排，取件人待定。', '请问周末搬家的取件人是谁？'],
  ['入职体检的预约日期', '星期三', '入职体检的预约日期改为星期五。', '入职体检的预约日期是哪天？'],
];
async function fixture(t) {
  const dir = await tempDir(), store = openStore(join(dir, 'test.sqlite'));
  t.after(() => store.close());
  const sessionId = 'test', cfg = { identityPath: join(dir, 'empty') }, index = { search: async () => null };
  const turn = (user, day, scope = real, assistant = '收到。', flags = {}) => {
    const turnId = randomUUID(), eventAt = new Date(Date.UTC(2026, 9, day)).toISOString();
    store.saveTurn({ sessionId, turnId, user, assistant, scope, eventAt, ...flags });
    return { turnId, sessionId, eventAt };
  };
  const remember = (topic, old, scope = real, origin = 'dsh-extracted') => {
    const user = topic + '定为' + old + '。';
    const source = turn(user, 2, scope);
    return store.remember({ ...source, key: 'plan', kind: 'fact', text: user, requestId: randomUUID(),
      evidence: [{ speaker: 'user', status: 'verified', quote: user }], importance: 0.7, origin, scope });
  };
  const context = (query, allowed, scope = real, decisionOnlyFor) =>
    buildContext(query, cfg, store, index, undefined, scope, undefined, allowed, undefined, decisionOnlyFor);
  return { turn, remember, context, store, cfg, index, dir };
}
for (const [topic, old, update, q] of cases) test('只核对同一事项的更晚用户原句 · ' + topic, async t => {
  const { turn, remember, context, store } = await fixture(t);
  assert.equal(remember(topic, old).revision, 1);
  turn(update + '同轮私密尾句。', 3, real, '助手私密尾句。');
  const checked = await context(q, true);
  assert.equal(checked.historyReadMode, 'current_decision_only');
  assert.equal(checked.historyEvidence?.[0]?.quote, update, JSON.stringify(checked));
  assert.equal(checked.historyEvidence[0].source, 'later_user_turn');
  assert.doesNotMatch(JSON.stringify(checked), /私密尾句/u);
  assert(!checked.context.includes(old));
  assert.equal(checked.memories.length + checked.openThreads.length, 0);
  const reads = [];
  for (const name of ['search', 'get']) store.history[name] = (...args) => { reads.push(name); throw Error(args[0]); };
  for (const name of ['latest', 'userTurn', 'otherLabels']) store.pointers[name] = () => { throw Error('原文关闭时禁止检查来源指针'); };
  store.getTurn = () => { throw Error('原文工具不应打开'); };
  const closed = await context(q, false);
  assert.deepEqual(reads, []);
  assert.equal(closed.historyEvidence, undefined);
  assert.equal(closed.historyReadMode, undefined);
  assert(closed.context.includes(old));
  assert.equal(store.detail('plan').current.revision, 1);
  assert(store.detail('plan').current.text.includes(old));
});

test('不同属性、近名、转述、假设、明确否定、问句、助手、过早证据及其他池与剧情均不能替代当前值', async t => {
  const { turn, remember, context, store } = await fixture(t), otherPool = await fixture(t);
  const topic = '秋季体检的预约日期', query = topic + '现在定了吗？';
  for (const scope of [real, east, west]) remember(topic, '星期三', scope);
  const withdraw = '撤回秋季体检的预约日期，预约日期待定。';
  otherPool.turn(withdraw, 9);
  turn(withdraw, 1);
  for (const [i, raw] of [
    '撤回秋季体检的预约地点，预约地点待定。', '撤回新秋季体检的预约日期，预约日期待定。',
    '如果可以，撤回秋季体检的预约日期，预约日期待定。', '同事说：“' + withdraw + '”',
    '不要撤回秋季体检的预约日期。', '要撤回秋季体检的预约日期吗？', '我先想想。',
  ].entries()) turn(raw, 4 + i, real, withdraw);
  turn(withdraw, 11, west);
  for (const scope of [east, real]) {
    const result = await context(query, true, scope);
    assert.equal(result.historyReadMode, 'current_decision_only');
    assert(!result.historyEvidence?.some(h => h.source === 'later_user_turn'));
    assert(result.context.includes('星期三'));
  }
  assert.equal((await context(query, true, west)).historyEvidence[0].quote, withdraw);
  turn(withdraw, 12);
  const replacement = topic + '重新定为星期二。';
  turn(replacement, 13);
  const latest = await context(query, true);
  assert.equal(latest.historyEvidence[0].quote, replacement);
  assert(!latest.context.includes(withdraw));
  const reads = [];
  store.pointers.latest = () => { reads.push(1); return []; };
  for (const q of [topic + '以前是什么？', '如果' + query, '帮我记一下' + topic, '现在定了吗？']) await context(q, true);
  assert.equal(reads.length, 0);
});

test('同项已写入待定时沿用事实，可核对之后明示的新安排', async t => {
  const { turn, store, context } = await fixture(t);
  const topic = '门店盘点的交接人', q = topic + '是谁？';
  const withdrawal = '撤回门店盘点的交接人安排，交接人待定。';
  const source = turn(withdrawal, 3);
  store.remember({ ...source, key: 'handoff', kind: 'fact', text: topic + '待定。', scope: real,
    origin: 'dsh-extracted', importance: 0.7, requestId: randomUUID(),
    evidence: [{ speaker: 'user', status: 'verified', quote: withdrawal }] });
  const settled = await context(q, true);
  assert.equal(settled.historyReadMode, 'current_decision_only');
  assert.equal(settled.historyEvidence, undefined);
  assert.deepEqual(settled.currentAnswerKeys, ['handoff']);
  assert.match(settled.context, /交接人待定/u);
  turn(topic + '改为林月。', 4);
  const changed = await context(q, true);
  assert.equal(changed.historyEvidence[0].quote, topic + '改为林月。');
  assert(!changed.context.includes(withdrawal));
});

test('用户手工确定的版本优先', async t => {
  const { turn, remember, context } = await fixture(t);
  const topic = '家庭聚餐的日期';
  remember(topic, '星期日', real, 'explicit');
  turn('撤回家庭聚餐的日期，日期待定。', 5);
  const result = await context(topic + '现在定了吗？', true);
  assert.equal(result.historyEvidence, undefined);
  assert(result.context.includes('星期日'));
});

test('后续工具改问只按用户原问题核对；改查其他事项不能扩大原文权限', async t => {
  const { remember, turn, store, context } = await fixture(t);
  const topic = '周末搬家的取件人', q = topic + '是谁？';
  remember(topic, '陶姨');
  const quote = '撤回周末搬家的取件人，取件人待定。';
  turn(quote, 3);
  turn('周末搬家的门牌定为甲六。', 4);
  const allowed = await context('周末搬家 取件人', true, real, q);
  assert.equal(allowed.historyEvidence[0].quote, quote);
  const noBroadLookup = () => { throw Error('工具改写不得扩大原文检索'); };
  store.history.search = noBroadLookup;
  const unrelated = await context('周末搬家的门牌是什么？', true, real, '以前还说过什么？');
  assert.equal(unrelated.historyEvidence, undefined);
  assert(!unrelated.context.includes('甲六'));
  store.pointers.latest = noBroadLookup;
  assert.equal((await context(topic, false, real, q)).historyEvidence, undefined);
});

test('三个重复指针零原文读取；同值恢复、时间并列、截断和重试不产生伪更正', async t => {
  const { turn, remember, context, store, cfg, index } = await fixture(t);
  const views = allowed => buildContextViews(q,cfg,store,index,undefined,real,undefined,allowed);
  const topic = '晚间交接的领班', q = topic + '是谁？';
  remember(topic, '小青');
  for (const day of [3,4,5]) turn(topic + '仍定为小青。', day);
  let opens = 0;
  const read = store.pointers.userTurn;
  store.pointers.userTurn = (...args) => { opens++; return read(...args); };
  assert.equal((await context(q,true)).trace.sourcePointerCheck.outcome,'same_value');
  assert.equal(opens,0);
  const changed = topic + '改为白宁。';
  const source = turn(changed,6);
  assert.equal(store.saveTurn({ ...source, scope:real, user:changed, assistant:'收到。' }).created,false);
  assert.equal((await context(q,true)).historyEvidence[0].quote,changed);
  assert.equal(opens,1);
  assert.equal((await views(false)).compact().historyEvidence,undefined);
  assert.equal(opens,1);
  turn(topic + '重新定为小青。',7);
  assert.equal((await context(q,true)).trace.sourcePointerCheck.outcome,'same_value');
  assert.equal(opens,1);
  turn(topic + '改为赵平。',7);
  const tied = await context(q,true);
  assert.equal(tied.lookupStatus,'decision_unverified');
  const compact = (await views(true)).compact();
  assert.equal(compact.historyReadMode,'current_decision_only');
  assert.equal(compact.lookupStatus,tied.lookupStatus);
  assert.equal(compact.context,tied.context);
  assert.equal(compact.historyEvidence,undefined);
  assert(!tied.context.includes('小青'));
  turn(topic + '改为赵平。',8,real,'收到。',{ userTruncated:true });
  assert.equal((await context(q,true)).lookupStatus,'decision_unverified');
  assert.equal(store.detail('plan').current.revision,1);
});

test('无对象的撤回仅关联同一会话上一回合确认的唯一对象；切线或插入其他回合会断开', async t => {
  const topic = '《夜班车》的封面署名', q = topic + '现在定了吗？';
  const withdrawal = '撤回署名，暂时待定。';
  for (const barrier of ['none','other-scope','other-subject','other-session','two-attributes','truncated']) {
    const { turn, remember, context } = await fixture(t);
    remember(topic,'流沙');
    if (barrier === 'other-scope') turn(topic + '定为谷雨。',3,east);
    if (barrier === 'other-subject') turn('外面起风了。',3);
    if (barrier === 'two-attributes') turn(topic + '定为流沙。《夜班车》的插画署名定为白川。',3);
    if (barrier === 'truncated') turn(topic + '定为流沙。',3,real,'收到。',{ userTruncated:true });
    turn(withdrawal,4,real,'好的。',barrier === 'other-session' ? { sessionId:'stranger' } : {});
    const result = await context(q,true);
    if (barrier === 'none') {
      assert.equal(result.historyEvidence?.[0].quote,withdrawal);
      assert.equal(result.trace.sourcePointerCheck.match,'adjacent');
    } else assert.equal(result.historyEvidence,undefined,barrier);
  }
});

test('升级旧库补建来源指针，重开后行为一致且不增加事实修订', async t => {
  const { remember,turn,dir,cfg,index } = await fixture(t);
  const topic = '冬令营的集合地点', q = topic + '定在哪里？', raw = '撤回冬令营的集合地点，集合地点待定。';
  remember(topic,'乌石桥');
  turn(raw,4);
  const path = join(dir,'test.sqlite'), db = new DatabaseSync(path);
  db.exec('DROP TABLE decision_pointers; DROP TABLE decision_pointer_docs'); db.close();
  for (let i=0;i<2;i++) {
    const upgraded = openStore(path);
    try {
      const result = await buildContext(q,cfg,upgraded,index,undefined,real,undefined,true);
      assert.equal(result.historyEvidence[0].quote,raw);
      assert.equal(upgraded.detail('plan').versionTotal,1);
    } finally { upgraded.close(); }
  }
});

test('同对象异名字段先按向量提名，再判别字段含义；模型看不到原文，拒绝或错误时不采信', async t => {
  const { remember,turn,context,cfg,index,store } = await fixture(t);
  const topic = '新居搬迁的取件人', q = topic + '是谁？';
  remember(topic,'杜林');
  turn('新居搬迁的送件人定为吴波。',3);
  const raw = '新居搬迁的领取人改为汪闻。';
  turn(raw+'同轮私密尾句。',4);
  let decision = 'accept', calls = 0;
  const server = createServer(async (req,res) => {
    const parts = []; for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const judge = body.messages[0].content.includes('Compare field labels');
    const candidates = JSON.parse(body.messages[1].content).candidates;
    if (judge) {
      calls++;
      assert.deepEqual(candidates.map(c => c.text),['领取人']);
      if (decision === 'error') return res.writeHead(502).end();
    }
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({
      selected:judge && decision === 'reject' ? [] : [0],
    })}}]}));
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening'); t.after(()=>new Promise(r=>server.close(r)));
  Object.assign(cfg,{ rerankUrl:'http://127.0.0.1:'+server.address().port,rerankModel:'test',
    rerankProtocol:'chat',rerankTimeout:1200,embedUrl:'test' });
  index.similarSourceLabels = async (field,labels) => {
    assert.equal(field,'取件人');
    assert.deepEqual(new Set(labels),new Set(['领取人','送件人']));
    return ['领取人'];
  };
  for (decision of ['accept','reject','error']) {
    const result = await context(q,true);
    if (decision === 'accept') {
      assert.equal(result.trace.sourcePointerCheck.match,'semantic');
      assert.equal(result.historyEvidence[0].quote,raw);
      assert.doesNotMatch(result.context,/杜林|吴波|私密尾句/u);
    } else assert.equal(result.historyEvidence,undefined);
  }
  assert.equal((await context(q,false)).historyEvidence,undefined);
  assert.equal(calls,3);

  decision = 'accept';
  const views = () => buildContextViews(q,cfg,store,index,undefined,real,undefined,true);
  const verified = await views();
  assert.deepEqual(verified.compact().historyEvidence,verified.full.historyEvidence);
  assert.equal(verified.compact().historyEvidence[0].quote,raw);
  // Simulate a concurrent revision strictly after the semantic label lookup.
  const lookup = index.similarSourceLabels, current = store.currentById;
  let retries = 0;
  index.similarSourceLabels = async (...args) => {
    store.currentById = (...ids) => {
      retries++;
      store.currentById = current;
      return { ...current(...ids), revision:99 };
    };
    return lookup(...args);
  };
  const count = store.traces().length;
  const retried = await views();
  assert.equal(retries,1);
  assert.equal(store.traces().length,count+1);
  assert.equal(retried.compact().recallId,store.traces()[0].id);
  assert.equal(retried.compact().historyEvidence,undefined);
  assert.doesNotMatch(JSON.stringify(retried.compact()),/汪闻|私密尾句/u);
});

test('授权归档片段只进完整视图，不作为精简视图的历史依据', async t => {
  const { cfg,store,index } = await fixture(t);
  const archive = { recallArchive:async () => [{excerpt:'航标笔记归档哨兵'}] };
  index.searchWithArchive = async () => ({ warm:[], archive:[] });
  const views = await buildContextViews('航标笔记',cfg,store,index,undefined,real,archive);
  assert.equal(views.full.historical[0].excerpt,'航标笔记归档哨兵');
  assert(!Object.hasOwn(views.compact(),'historical'));
  assert.doesNotMatch(JSON.stringify(views.compact()),/归档哨兵/);
});
