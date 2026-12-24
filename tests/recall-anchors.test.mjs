import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { planKeywordQuery, recallTerms, terms } from '../src/text.mjs';
import { candidateSignals, conservativeCandidates } from '../src/retrieval.mjs';
import { tempDir } from './helpers.mjs';
import { realScope } from '../dsh/scope.mjs';

const instructions = '请遵照已经通过的流程，按先后次序逐项列出准确结果，不要解释背景或猜测，缺少依据的内容标注为未知。';
const asked = '栖云画坊的「松烟配比」，最后决定是多少？' + instructions;

test('单个对象允许查询前缀，并列的对象或字段不能只保留第一项', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = { identityPath: join(await tempDir(), 'identity.md') };
  for (const [key, text] of [
    ['open', '秋庭剧场，开幕照明的灯色是靛青。'],
    ['close', '秋庭剧场，闭幕照明的灯色是蓝紫。'],
    ['other', '金阙剧场，开幕照明的灯色是橘红。'],
  ]) store.remember({ requestId:key, key, text, kind:'event', importance:0.5 });
  const keys = async query => (await buildContext(query, config, store, { search: async () => null }))
    .memories.map(m => m.key).sort();
  assert.deepEqual(await keys('秋庭剧场的「开幕照明」和「闭幕照明」'), ['close', 'open']);
  assert.deepEqual(await keys('秋庭剧场的「开幕照明」和金阙剧场的「开幕照明」'), ['open', 'other']);
  assert.deepEqual(await keys('请查询秋庭剧场的「开幕照明」，灯色是什么？'), ['open']);
});

test('提取逗号后的属性时，事实、定向原文和普通排序仍须核对题首对象和名称', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = {identityPath:join(await tempDir(),'identity.md')};
  const read = (owner, history) => buildContext(owner+'的「演出灯架」，颜色是什么？'+instructions,config,store,
    {search:async()=>null},undefined,realScope,undefined,history);
  const text = '秋江会馆，演出灯架的颜色是靛蓝。';
  store.saveTurn({sessionId:'hall',turnId:'one',user:text,assistant:'收到。',eventAt:'2026-12-15T01:00:00Z',scope:realScope});
  for (const put of [false,true]) {
    if (put) store.remember({requestId:'lamp',key:'lamp',text,kind:'event',importance:0.5,sessionId:'hall',turnId:'one',
      evidence:[{speaker:'user',quote:text}]});
    for (const history of [false,true]) {
      const missing=await read('冬江会馆',history);
      assert.doesNotMatch(missing.context,/靛蓝/);
      assert.deepEqual(missing.memories,[]);
      assert.ok(!missing.historyEvidence?.length);
      assert.ok(missing.topicCoverage.every(item=>item.status!=='supported'));
      if (put || history) assert.match((await read('秋江会馆',history)).context,/靛蓝/);
    }
  }
});

test('空格分隔的对象和多项属性保留完整字段，零散词和不同对象不能获得准入', () => {
  const ranked = (q, texts) => {
    const rows = texts.map((text,i)=>({key:String(i),text,revision:1,event_at:'2026-10-01'}));
    return conservativeCandidates(candidateSignals(q,rows,null,{}).candidates,{}).map(c=>c.key).sort();
  };
  const data = ['东岸航站补给，物资单用蓝纸。','东岸航站补给，取货码是二九。','东岸航站补给，补给点在北口。',
    '东岸航站补给，物流已出库。','东岸航站补给，仓库已登记。','东岸航站补给，注意防水。'];
  assert.deepEqual(ranked('东岸航站 补给 物资单 取货码 补给点',data),['0','1','2']);
  const records = ['秋谷货栈，渡船班表设在十点。','春林货栈，渡船班表设在六点。','秋谷货栈，渡船变更另查班表。'];
  assert.deepEqual(ranked('秋谷 货栈 渡船班表 登船时间 登船站点 备选路线 最近安排 附加要求',records),['0']);
  assert.deepEqual(ranked('冬江 货栈 渡船班表 登船时间 登船站点 备选路线 最近安排 附加要求',records),[]);
});

test('长问句中精确的对象和属性可通过弱覆盖门槛，不能借用同名字段、碎片或近似编号', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = { identityPath: join(await tempDir(), 'identity.md') };
  for (const [key,text] of [
    ['target','栖云画坊，松烟配比调整到三成。'], ['elsewhere','晚霞书房，松烟配比调整到四成。'],
    ['pieces','栖云画坊，松烟与油烟配方的配比另查。'], ['different','栖云画坊，收件柜换到西侧。'],
    ['number','栖云画坊，标签 WX-147A 已完成。'], ['similar','新栖云画坊，松烟配比是六成。'],
  ]) store.remember({ requestId:key, key, text, kind:'event', importance:0.5 });
  const read = (q, options) => buildContext(q, { ...config, ...options }, store, { search: async () => null });
  const result = await read(asked);
  assert.deepEqual(result.memories.map(m=>m.key),['target']);
  const match = result.trace.candidates.find(c=>c.key==='target');
  assert.ok(match.coverage<0.25 && match.lexicalAnchor);
  assert.deepEqual((await read(asked,{lexicalMinCoverage:0.9})).memories,[]);
  for (const query of ['霜桥画坊的「松烟配比」，请查最终结果。', '栖云画坊的「WX-147」，请查最终结果。',
    '《暮色》的「松烟配比」，请问目前的结论？', '栖云画坊的「松烟用量」，请查最终结果。']) {
    assert.deepEqual((await read(query+instructions)).memories,[],query);
  }
});

test('属性集合须与对象同现，保持词法排名、修订校验和相对分差', () => {
  const rows = ['星盘库房的借出日期与验收时段都改为周五。','海港库房的借出日期与验收时段都改为周六。',
    '星盘库房的借出日期未定。','即将改版。','未整理。','今日封存。','星盘库房的借出日期与验收时段均属试算。']
    .map((text,i)=>({id:String(i),key:String(i),text,revision:2,event_at:'2026-10-01'}));
  const q = '星盘库房的借出日期、验收时段，具体如何安排？'+instructions;
  const store = { currentById: id=>rows[Number(id)] };
  const points = revision=>[{id:'0',score:2,payload:{revision}}];
  const { candidates } = candidateSignals(q,rows,null,store);
  assert.deepEqual(conservativeCandidates(candidates,{}).map(c=>c.key),['0']);
  const fromText = rev=>candidateSignals(q,[],null,store,undefined,{},'',[],[],points(rev)).candidates;
  assert.deepEqual(fromText(1),[]);
  assert.deepEqual(conservativeCandidates(fromText(2),{}).map(c=>c.key),['0']);
  const better = {key:'vector',vectorRank:0,vectorScore:0.99,admissionScore:0.99,lexicalRank:-1};
  assert.deepEqual(conservativeCandidates([...candidates,better],{}).map(c=>c.key),['vector']);
  assert.equal(candidates.find(c=>c.key==='0').reason,'relative_score_low');
});

async function recallFixture(t, texts) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = { identityPath: join(await tempDir(), 'identity.md') };
  for (const [key, text] of Object.entries(texts)) {
    store.remember({ key, requestId:key, text, kind:'event', importance:0.5 });
  }
  return async (query, options) => buildContext(query, { ...config, ...options }, store, { search:async () => null });
}

test('只在查询侧合并原词和混排拆词，已有连写、空格两种索引都能查到', async t => {
  const joined = 'Quartz63的CPU功耗上限';
  const split = 'Quartz63 的 CPU 功耗上限';
  assert.deepEqual(terms(joined), ['quartz63的cpu功耗上限']);
  const plan = planKeywordQuery(joined);
  assert.deepEqual(new Set(plan.queryTerms), new Set([...terms(joined), ...terms(split)]));
  const read = await recallFixture(t, {
    unbroken: joined+'保持在九瓦。', spaced: split+'记录在附表。',
    prior:'Quartz62 的 CPU 功耗上限为十瓦。'
  });
  for (const q of [joined, split]) {
    const r = await read(q);
    assert.deepEqual(r.memories.map(m => m.key).sort(), ['spaced','unbroken']);
    assert.doesNotMatch(r.context,/十瓦/);
    assert.equal(r.trace.candidates.find(c => c.key === 'prior').reason, 'no_topic_evidence');
  }
});

test('完整编号放在首、中、尾均进候选，保留大小写、分隔符和边界', async t => {
  const code = 'twig-83-b';
  const read = await recallFixture(t, {
    wanted:'北塔已签字，'+code+' 的保管人为石竹。',
    near:'twig_83_b 对应银线。', more:'twig-83-b.ext 对应铜线。', other:'Twig-83-b 对应棉线。'
  });
  const words = Array.from({length:42}, (_,i) => 'clause'+String.fromCharCode(97+i%26)+(i<26?'a':'b'));
  for (const offset of [0,21,42]) {
    const q = [...words.slice(0,offset),code,...words.slice(offset)].join(' ');
    const { queryTerms } = planKeywordQuery(q);
    assert.equal(queryTerms.length,32);
    assert.ok(queryTerms.includes('83'));
    assert.deepEqual((await read(q)).memories.map(m => m.key), ['wanted']);
  }
  assert.deepEqual((await read('twig_83_b')).memories.map(m=>m.key),['near']);
  assert.deepEqual((await read('twig-83')).memories,[]);
});

test('连续长度区间、同义改写和同权词换序均保留目标，显式严格覆盖不借增强分数', async t => {
  const read = await recallFixture(t, { wanted:'鹿谷市集通过了入场许可，凭蓝单核验。', other:'点心停供。' });
  for (const n of [6,7,8,9,10,11,12,13,30]) {
    const extra = Array.from({length:n-6}, (_,i) => 'word'+String.fromCharCode(97+i));
    for (const q of [['鹿谷市集', ...extra, '入场许可'],['入场许可', ...extra.reverse(),'鹿谷市集']]) {
      const text = q.join(' ');
      assert.equal(recallTerms(text).length,n);
      const r = await read(text);
      assert.deepEqual(r.memories.map(m => m.key),['wanted']);
      if (n===6) assert.equal(r.trace.candidates[0].focusCoverage,undefined);
      if (n===30) {
        const hit = r.trace.candidates[0];
        assert.ok(hit.coverage<0.25 && hit.lexicalAnchor && hit.focusCoverage>hit.coverage);
        assert.deepEqual((await read(text, {lexicalMinCoverage:0.26})).memories,[]);
      }
    }
  }
  for (const q of ['入场许可的核验单，鹿谷市集采用哪一种？','鹿谷市集 入场许可 核对凭据']) {
    assert.match((await read(q)).context,/蓝单/);
  }
});

test('原词不存在时不靠扩展词、孤立重叠双字或候选池同词提分', () => {
  const q = '高架检修 南塔区域 电梯启停 申请流程 审批手续 备查标记 侧门值守 联络方式';
  const rows = ['南塔区','南塔区'].map((text,key)=>({text,key:String(key),revision:1,event_at:'2026-12-01'}));
  const result = candidateSignals(q,rows,null,{});
  assert.ok(result.candidates.every(c=>!c.lexicalAnchor));
  assert.deepEqual(conservativeCandidates(result.candidates,{}),[]);
  const expanded = candidateSignals(q,[],null,{},undefined,{},'',['北堤专案'],[{...rows[0],text:'北堤专案已签字。'}]);
  assert.deepEqual(conservativeCandidates(expanded.candidates,{}),[]);
});

test('对象冲突在相对分差之前排除，原文开启不能绕过句尾的对象限定', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = { identityPath: join(await tempDir(), 'identity.md') };
  const text = '长洲剧场，入场提示的颜色是青绿。';
  store.saveTurn({sessionId:'show',turnId:'t1',scope:realScope,user:text,assistant:'好。',eventAt:'2026-12-15T00:00:00Z'});
  store.remember({key:'old',requestId:'show',kind:'event',importance:0.5,text,sessionId:'show',turnId:'t1',evidence:[{speaker:'user',quote:text}]});
  for (const history of [true,false]) {
    for (const query of ['入场提示，颜色是什么？东屿剧场','入场提示，东屿剧场的颜色是什么？']) {
      const r=await buildContext(query,config,store,{search:async()=>null},undefined,realScope,undefined,history);
      assert.deepEqual(r.memories,[]);
      assert.ok(!r.historyEvidence?.length);
      assert.doesNotMatch(r.context,/青绿/);
    }
  }
});

test('普通名词前有不同修饰语时，降级查词仍接受完整的共同短语', async t => {
  const read = await recallFixture(t, { drink:'更喜欢冰红茶', color:'装饰用橄榄绿' });
  assert.deepEqual((await read('哪种冰红茶')).memories.map(m => m.key), ['drink']);
  assert.deepEqual((await read('适合橄榄绿')).memories.map(m => m.key), ['color']);
});
