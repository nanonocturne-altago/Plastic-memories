import { strict as assert } from 'node:assert';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { buildContext, previewContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { realScope } from '../dsh/scope.mjs';
import { tempDir, token } from './helpers.mjs';

test('只有显式 adaptive 可以主动跳过，未知模式拒绝启动', () => {
  const read = value => loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_RERANK_MODE: value }).rerankMode;
  for (const v of [undefined, '', 'always']) assert.equal(read(v), 'always');
  assert.equal(read('adaptive'), 'adaptive');
  for (const v of ['auto','G1','Adaptive']) assert.throws(() => read(v), /RERANK_MODE/);
});

async function fixture(t, { bm = false, response = 'ok' } = {}) {
  const store = openStore(':memory:');
  const hits = { embed: 0, bm: 0, rank: 0, report: [] };
  const server = createServer(async (req, res) => {
    hits.rank++;
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    if (response === 'timeout') return;
    if (response === 'error') return res.writeHead(503).end();
    const body = JSON.parse(Buffer.concat(parts));
    if (body.messages) return res.end(JSON.stringify({ choices: [
      { finish_reason: 'stop', message: { content: '{"selected":[]}' } }
    ] }));
    res.end(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 0.99 })) }));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { store.close(); server.closeAllConnections(); server.close(); });
  const config = { identityPath: join(await tempDir(),'identity.md'), embedUrl: 'http://localhost',
    rerankUrl: 'http://127.0.0.1:' + server.address().port, qdrantBm25: bm,
    rerankModel:'fixture', rerankMode: 'adaptive', rerankTimeout: response === 'timeout' ? 100 : 2000 };
  const index = {
    status: () => ({ state:'ready', pending:0, embedding:{ rebuilding:false, fingerprint:{ state:'matched' } } }),
    readWarmBm25: async () => { hits.bm++; return []; },
    searchChannels: async (q,s,options) => {
      if (!config.embedUrl) return null;
      assert.deepEqual(options,config.rerankUrl ? {limit:48,minScore:0.25} : {limit:24,minScore:0.62});
      hits.embed++;
      return { warm:[], warmBm25:bm ? [] : null };
    }
  };
  const put = (key, text, metadata = {}) => store.remember({ key, text, requestId:key, kind:'fact', metadata, importance:0.5 });
  const recall = (q, ...opts) => buildContext(q, config, store, index, ok => hits.report.push(ok), realScope, ...opts);
  return { store, hits, config, index, put, recall };
}

test('未设、空值与 always 均保留宽池和单候选重排，单开不启用调度', async t => {
  const { config, hits, put, recall } = await fixture(t);
  put('a','铜雀木牌放在窗台。');
  for (const value of [undefined, '', 'always']) {
    config.rerankMode = loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_RERANK_MODE: value }).rerankMode;
    const r = await recall('铜雀木牌');
    assert.equal(r.reranked,true);
    assert.equal(r.trace.adaptive,undefined);
    assert.deepEqual(r.memories.map(e => e.key),['a']);
  }
  assert.deepEqual(hits,{ embed:3,bm:0,rank:3,report:[true,true,true] });
  config.rerankMode = 'adaptive';
  config.embedUrl = '';
  const rankOnly = await recall('铜雀木牌');
  assert.equal(rankOnly.reranked,true);
  assert.equal(rankOnly.trace.adaptive,undefined);
  config.embedUrl = 'http://localhost';
  config.rerankUrl = '';
  const embedOnly = await recall('铜雀木牌');
  assert.equal(embedOnly.trace.adaptive,undefined);
  assert.equal(embedOnly.reranked,false);
  assert.deepEqual(hits,{ embed:4,bm:0,rank:4,report:[true,true,true,true] });
});

for (const bm of [false,true]) {
  test('A2-G1 单目标强命中只写一次轨迹，BM25=' + bm, async t => {
    const { store, hits, config, index, put, recall } = await fixture(t,{bm});
    put('a','清霜乐谱已经存入琴柜。');
    const r = await recall('清霜乐谱');
    assert.equal(r.trace.rerankDiagnostic.reason,'adaptive_skip');
    assert.equal(r.trace.rerankDiagnostic.attempts,0);
    assert.equal(r.trace.rerankDiagnostic.attempted,false);
    assert.equal(r.reranked,false);
    assert.deepEqual(hits,{ embed:0,bm:+bm,rank:0,report:[] });
    assert.equal(store.traces(realScope).length,1);
    assert.deepEqual(r.memories.map(e => e.key),['a']);
    assert.equal(r.lookupStatus,undefined);
    await previewContext('清霜乐谱',config,store,index,realScope);
    assert.equal(store.traces(realScope).length,1);
  });
}

test('空查询和无候选均不伪报主动跳过', async t => {
  const { recall } = await fixture(t);
  assert.equal((await recall('')).trace.rerankDiagnostic.reason,'empty_query');
  assert.equal((await recall('没有匹配资料')).trace.rerankDiagnostic.reason,'no_candidates');
});

for (const bm of [false,true]) test('显式 adaptive 整组保留全部全覆盖记录，BM25=' + bm, async t => {
  const { put, config, recall, hits } = await fixture(t,{bm});
  put('north','银竹工坊记录的是防潮钳。');
  put('south','银竹工坊还有木漆盒。');
  config.rerankMode = loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_RERANK_MODE:'adaptive' }).rerankMode;
  const fast = await recall('银竹工坊');
  const { adaptive, rerankDiagnostic } = fast.trace;
  assert.deepEqual([adaptive.arm,adaptive.rule,adaptive.skipped],['A2','G1',true]);
  assert.equal(rerankDiagnostic.reason,'adaptive_skip');
  assert.equal(rerankDiagnostic.attempts,0);
  assert.deepEqual(adaptive.checks.map(c => c.phase),bm ? ['local','bm25'] : ['local']);
  assert.ok(adaptive.checks.every(c => c.group && !c.veto.length));
  assert.deepEqual(hits,{ embed:0,bm:+bm,rank:0,report:[] });
  assert.deepEqual(fast.memories.map(r => r.key).sort(),['north','south']);
  for (const m of fast.memories) assert.ok(fast.context.includes(m.text));
  config.rerankMode = 'always';
  const regular = await recall('银竹工坊');
  assert.equal(regular.trace.adaptive,undefined);
  assert.equal(regular.reranked,true);
  const records = r => new Map(r.memories.map(m => [m.key,[m.revision,m.text]]));
  assert.deepEqual(records(fast),records(regular));
  assert.deepEqual(hits,{ embed:1,bm:+bm,rank:1,report:[true] });
});

test('无分项的同词矛盾值整组保留，不替用户选定其中一条', async t => {
  const { put, recall, hits } = await fixture(t);
  put('first','Northpier interval is 14 days.');
  put('second','Northpier interval is 28 days.');
  const r = await recall('Northpier interval');
  assert.equal(r.trace.rerankDiagnostic.reason,'adaptive_skip');
  assert.match(r.context,/14 days/);
  assert.match(r.context,/28 days/);
  assert.deepEqual(hits,{ embed:0,bm:0,rank:0,report:[] });
});

test('同分组反序选择不稳定或字符预算不足时回落宽池', async t => {
  const { put, recall, store, hits } = await fixture(t);
  put('a','银竹工坊存放棉布。');
  put('b','银竹工坊保管铜箱。');
  const budget = store.recallBudget();
  store.recallBudget = () => budget;
  const original = budget.real;
  budget.real = { ...original, recallCount:1 };
  const limited = await recall('银竹工坊');
  const veto = limited.trace.adaptive.checks[0].veto;
  assert.ok(veto.includes('item_limit') && veto.includes('unstable'),JSON.stringify(veto));
  assert.equal(limited.reranked,true);
  budget.real = { ...original, recallChars:32 };
  const crowded = await recall('银竹工坊');
  assert.ok(crowded.trace.adaptive.checks[0].veto.includes('char_budget'));
  assert.equal(crowded.reranked,true);
  assert.deepEqual(hits,{ embed:2,bm:0,rank:2,report:[true,true] });
});

test('预算字符不足时保留 R 且不输出预选中的截断内容作为快速命中', async t => {
  const { store, put, recall } = await fixture(t);
  const original = store.recallBudget();
  store.recallBudget = () => ({ ...original, real:{...original.real,recallChars:200} });
  put('long','雾海航线'+'的记录很长。'.repeat(47));
  const r = await recall('雾海航线');
  assert.equal(r.reranked,true);
  assert.ok(r.trace.adaptive.checks[0].veto.includes('truncated'));
});

test('双跳须核对纯 BM25，失败、选中组变化或遗忘时恢复宽池', async t => {
  const { index, hits, store, put, recall } = await fixture(t,{bm:true});
  put('a','弧光航海图的底色为红色。');
  for (const read of [async () => null, async () => { throw Error('offline'); },
    async () => { put('b','弧光航海图的制作者是许灯。'); return []; }]) {
    index.readWarmBm25 = read;
    const r = await recall('弧光航海图');
    assert.equal(r.reranked,true);
    assert.equal(r.trace.adaptive.reason,hits.embed === 3 ? 'bm25_changed' : 'bm25_unavailable');
  }
  assert.equal(hits.embed,3);
  assert.equal(hits.rank,3);
  store.forget({key:'b',requestId:'forget-b',expectedRevision:1});
  index.readWarmBm25 = async () => {
    store.forget({key:'a',requestId:'forget-a',expectedRevision:1});
    return [];
  };
  const missing = await recall('弧光航海图');
  assert.equal(missing.trace.adaptive.skipped,false);
  assert.equal(missing.memories.length,0);
  assert.equal(hits.embed,4);
});

test('仅部分词法重合时进入常规双开，即使本地已有一条记录', async t => {
  const { put, recall, hits } = await fixture(t,{bm:true});
  put('color','Atrium lantern color is amber.');
  const r = await recall('Atrium lantern maintenance permit');
  assert.ok(r.trace.adaptive.checks[0].veto.includes('weak_lexical'));
  assert.equal(r.reranked,true);
  assert.deepEqual(hits,{ embed:1,bm:0,rank:1,report:[true] });
});

test('BM25 核对期间预算变化时不提交旧预选', async t => {
  const { store, put, index, recall, hits } = await fixture(t,{bm:true});
  put('a','溪源工作室寄存黑胶。');
  put('b','溪源工作室借出相机。');
  const budget = store.recallBudget();
  index.readWarmBm25 = async () => {
    store.recallBudget = () => ({ ...budget,real:{ ...budget.real,recallCount:1 } });
    return [];
  };
  const r = await recall('溪源工作室');
  assert.equal(r.trace.adaptive.skipped,false);
  assert.equal(r.reranked,true);
  assert.equal(hits.embed,1);
  assert.equal(hits.rank,1);
});

test('归档、来源核验和索引未就绪不能走 A2 双跳', async t => {
  const { put, index, recall, hits } = await fixture(t);
  put('a','金丝贴片在盒内。');
  let count=0;
  index.searchWithArchive = async () => { count++; return { warm:[],archive:[] }; };
  const archive={ recallArchive:async()=>{ count++; return []; } };
  assert.equal((await recall('金丝贴片',archive)).reranked,true);
  assert.equal(count,2);
  assert.equal((await recall('金丝贴片',undefined,true)).reranked,true);
  index.status = () => ({state:'degraded'});
  assert.equal((await recall('金丝贴片')).reranked,true);
  assert.equal(hits.rank,3);
});

test('待定决定由 decisions 否决，即使有词法见证也按原路径处理', async t => {
  const { store, recall } = await fixture(t);
  const who = { sessionId:'s',turnId:'t',scope:realScope,eventAt:'2026-12-10T12:00:00.000Z' };
  const user = '撤回门店盘点的交接人安排，交接人待定。';
  store.saveTurn({ ...who, user, assistant:'收到。' });
  store.remember({ ...who, requestId:'a', key:'named', text:'门店盘点的交接人待定。', kind:'fact',
    origin:'dsh-extracted', importance:0.7, evidence:[{speaker:'user',status:'verified',quote:user}] });
  const r=await recall('门店盘点的交接人是谁？');
  assert.equal(r.trace.adaptive.checks[0].decisions,1);
  assert.ok(r.trace.adaptive.checks[0].veto.includes('decisions'));
  assert.equal(r.reranked,true);
});

for (const response of ['error','timeout']) test('真实故障只复用一次向量搜索，拒绝单开低门槛 ' + response, async t => {
  const { config, store, index, hits, put, recall } = await fixture(t,{response});
  put('a','骑单车的人叫若竹。');
  const row=store.keywords(['单车'])[0];
  config.embedOnlyMinScore = 0.30;
  index.searchChannels=async () => {
    hits.embed++;
    return {warm:[{id:row.id,score:0.56,payload:{revision:1}}]};
  };
  const r = await recall('领队身份');
  assert.equal(r.strategy,'conservative_fallback');
  assert.equal(r.trace.vectorMinScore,0.62);
  assert.equal(r.memories.length,0);
  assert.equal(hits.embed,1);
  assert.deepEqual(hits.report,[false]);
  assert.equal(r.trace.rerankDiagnostic.reason,response==='error'?'http_error':'timeout');
});

test('对话协议也遵守跳过条件，未通过时实际调用一次裁决', async t => {
  const { config, hits, recall, put } = await fixture(t);
  config.rerankProtocol = 'chat';
  put('a','白石暗纹留在箱内。');
  assert.equal((await recall('白石暗纹')).trace.rerankDiagnostic.reason,'adaptive_skip');
  assert.equal(hits.rank,0);
  put('b','白石暗纹另有墨色样品。');
  assert.equal((await recall('白石暗纹')).trace.rerankDiagnostic.reason,'adaptive_skip');
  assert.equal((await recall('白石暗纹的保管人是谁？')).reranked,true);
  assert.equal(hits.rank,1);
});

test('同一分项存在多个证据时不得从最佳见证反推唯一性', async t => {
  const { put, recall } = await fixture(t);
  put('a','翠影剧社的总务是唐骏。');
  put('b','翠影剧社的总务是林冉。');
  const r = await recall('翠影剧社的总务是谁？');
  assert.equal(r.trace.adaptive.checks[0].topics,1);
  assert.equal(r.trace.adaptive.checks[0].named,false);
  assert.equal(r.reranked,true);
});

test('待确认记录和纯语义命中均需回落常规双开', async t => {
  const { put, store, recall, index, hits } = await fixture(t);
  put('a','鹭州复印件放在第三个柜子。',{status:'proposed'});
  const row = store.keywords(['鹭州'])[0];
  index.searchChannels = async () => {
    hits.embed++;
    return { warm:[{id:row.id,score:0.99,payload:{revision:1}}] };
  };
  const a = await recall('鹭州复印件');
  assert.ok(a.trace.adaptive.checks[0].veto.includes('invalid'));
  const b = await recall('扫描备份位置');
  assert.ok(b.trace.adaptive.checks[0].veto.includes('empty_admission'));
  assert.equal(b.trace.candidates[0].vectorScore,0.99);
  assert.equal(hits.embed,2);
  assert.equal(hits.rank,2);
});

test('本地未命中时保留常规宽池，单开试验门槛不参与判断', async t => {
  const { put, store, recall, index, config, hits } = await fixture(t);
  put('a','海猫唱片在连廊。');
  const row = store.keywords(['海猫'])[0];
  config.embedOnlyMinScore = 0.25;
  config.vectorMinScore = 0.81;
  index.searchChannels = async (q,s,options) => {
    assert.deepEqual(options,{limit:48,minScore:0.25});
    hits.embed++;
    return { warm:[{id:row.id,score:0.79,payload:{revision:1}}] };
  };
  const r = await recall('鲸鱼放映机');
  assert.equal(r.trace.vectorMinScore,0.81);
  assert.ok(r.trace.adaptive.checks[0].veto.includes('empty_admission'));
  assert.equal(r.reranked,true);
  assert.equal(r.trace.candidates[0].vectorScore,0.79);
  assert.equal(hits.embed,1);
});
