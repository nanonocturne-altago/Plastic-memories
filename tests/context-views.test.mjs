import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { assembleContext } from '../src/context-views.mjs';
import { startMemory, startTestQdrant, tempDir, token } from './helpers.mjs';

const real = { mode:'real' };
const role = { mode:'roleplay', worldId:'fjord', timelineId:'dusk', characterId:'sailor' };
const marker = 'X-Fish-Memory-Context-View';
const at = (scope = real, pool = 'fish') => ({
  'x-fish-memory-context': JSON.stringify(scope), 'x-fish-memory-pool': pool,
});
async function post(service, body, headers = {}) {
  const response = await fetch(service.base + '/v1/context', { method:'POST', body:JSON.stringify(body),
    headers:{ 'content-type':'application/json', authorization:'Bearer '+token, ...headers } });
  return { status:response.status, marker:response.headers.get(marker), data:await response.json() };
}
const traces = async (service, headers) => (await service.call('/v1/recalls', undefined, { headers })).body.traces;
const query = '帆线';

test('producer owns audience membership, nested projections, collisions and conditional overrides', () => {
  const ref = { key:'port', revision:4, kind:'fact', date:'2026-11-24', manualAction:'manual_correct' };
  const secret = { note:'DIAGNOSTIC_SENTINEL' };
  const model = { scope:real, context:'ok', reranked:false, mode:'keyword', extraGuidance:'new',
    topicCoverage:[{ topic:'map', status:'supported', ...secret }], lookupStatus:'no_direct_match',
    decisionAnswer:{ current:'pending', asksPast:true, past:null, ...secret },
    historyEvidence:[{topic:'map',quote:'q',eventAt:'date',documentId:'d',...secret}],
    projectPages:[{title:'atlas',text:'page',id:'sec',author:'user',revision:1,refs:[{key:'port',revision:4,...secret}],...secret}] };
  const records = { memories:[{...ref, text:'full text', evidence:[secret], ...secret}], openThreads:[] };
  const diagnostics = { trace:{id:'r',candidates:[secret]}, evidenceChars:30, strategy:'s',
    historical:[secret], extraDiagnostic:'new-internal' };
  const result = assembleContext({model,records,diagnostics,decision:{historyReadMode:'current_decision_only',lookupStatus:'decision_unverified'}});
  const compact = result.compact();
  assert.equal(result.full.extraDiagnostic,'new-internal');
  assert.equal(result.full.memories[0].text,'full text');
  assert.equal(result.full.trace.id,'r');
  assert(!Object.hasOwn(result.full,'recallId'));
  for (const view of [compact,result.full]) {
    assert.equal(view.extraGuidance,'new');
    assert.equal(view.lookupStatus,'decision_unverified');
    assert.deepEqual(view.decisionAnswer,{current:'pending',asksPast:true,past:null});
    assert.deepEqual(view.projectPages[0].refs,[{key:'port',revision:4}]);
  }
  assert.deepEqual(compact.memories,[ref]);
  assert.equal(compact.recallId,'r');
  assert.doesNotMatch(JSON.stringify(compact),/DIAGNOSTIC_SENTINEL|new-internal|full text|historical/);
  for (const k of ['extraGuidance','scope','memories','recallId']) {
    assert.throws(()=>assembleContext({model,records,diagnostics:{...diagnostics,[k]:1}}),/冲突/);
  }
  assert.throws(()=>assembleContext({model:{...model,trace:1},records,diagnostics}),/冲突/);
  assert.throws(()=>assembleContext({model,records,diagnostics,decision:{recallId:'r2'}}),/冲突/);
});

test('view is strict before retrieval, full is the default, compact has a response marker, legacy stays unrecorded',async t=>{
  const service=await startMemory(t,await tempDir());
  const bad=[null,'','compact ','Compact','FULL','debug',1,0,true,false,[],['compact'],{}, {view:'full'}];
  for (const view of bad) {
    const r=await post(service,{view,query});
    assert.equal(r.status,400); assert.equal(r.marker,null);
  }
  assert.equal((await post(service,{view:null},{authorization:'invalid'})).status,401);
  assert.equal((await post(service,{view:'compact'},{'x-fish-memory-context':'{}'})).status,400);
  assert.deepEqual(await traces(service),[]);
  for (const [i,opts] of [{},{view:'full'},{view:'compact'}].entries()) {
    const {status,marker:m,data}=await post(service,{query,...opts});
    assert.equal(status,200);
    assert.equal(m,i===2?'compact':null);
    assert.equal(Object.hasOwn(data,'recallId'),i===2);
    assert.equal(Object.hasOwn(data,'trace'),i!==2);
    const rows=await traces(service);
    assert.equal(rows.length,i+1);
    assert.equal(rows[0].id,data.recallId??data.trace.id);
    assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
    assert.deepEqual(data.memories,[]);
    if (i!==2) assert.deepEqual(rows[0],data.trace);
  }
  const legacy={mode:'legacy'};
  for (const opts of [{},{view:'full'},{view:'compact'}]) {
    const r=await post(service,{query,...opts},at(legacy));
    assert.equal(r.status,200);
    assert.equal(r.marker,opts.view==='compact'?'compact':null);
    assert.deepEqual(r.data,{scope:legacy,context:'旧记忆尚未归类，不自动注入对话。',mode:'legacy',reranked:false,memories:[],openThreads:[]});
  }
  assert.deepEqual(await traces(service,at(legacy)),[]);
  assert.equal((await traces(service)).length,3);
});

test('非法 view 在嵌入和重排前被拒绝，双开每次成功请求各调一次模型',
  { skip: !process.env.FISH_MEMORY_TEST_QDRANT_BIN }, async t => {
    const root = await tempDir(), qdrant = await startTestQdrant(t, join(root, 'qdrant'));
    const calls = { embed: 0, rerank: 0 };
    const provider = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (body.documents) {
        if (body.query === query) calls.rerank++;
        res.end(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 0.99 })) }));
      } else {
        if (body.input === query) calls.embed++;
        res.end(JSON.stringify({ data: [{ embedding: Array(32).fill(0.5) }] }));
      }
    }).listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(() => new Promise(resolve => provider.close(resolve)));
    const url = 'http://127.0.0.1:' + provider.address().port;
    const service = await startMemory(t, join(root,'data'), { FISH_MEMORY_QDRANT_URL:qdrant,
      FISH_MEMORY_EMBED_URL:url, FISH_MEMORY_EMBED_MODEL:'fixed', FISH_MEMORY_EMBED_DIM:'32',
      FISH_MEMORY_RERANK_URL:url, FISH_MEMORY_RERANK_MODEL:'fixed' });
    const saved = await service.call('/v1/remember', { requestId:'sail', key:'sail', text:'帆线放在仓库。' });
    assert.equal(saved.status,200);
    for (let n=0; n<120; n++) {
      const { vector } = (await service.call('/v1/status')).body;
      if (!vector.pending && vector.embedding.indexed) break;
      await delay(100);
    }
    for (const view of [null,'FULL',false,['compact'],{}]) {
      assert.equal((await post(service,{query,view})).status,400);
    }
    assert.deepEqual(calls,{ embed:0, rerank:0 });
    assert.deepEqual(await traces(service),[]);
    for (const [i,options] of [{},{view:'full'},{view:'compact'}].entries()) {
      const r = await post(service,{query,...options});
      assert.equal(r.status,200);
      assert.equal(r.data.reranked,true);
      assert.equal(r.data.mode,'hybrid');
      assert.equal(r.data.memories[0].key,'sail');
      assert.deepEqual(calls,{ embed:i+1, rerank:i+1 });
      const saved = await traces(service);
      assert.equal(saved.length,i+1);
      assert.equal(saved[0].id,r.data.recallId ?? r.data.trace.id);
    }
  });

test('compact 只记录一次，依据按当时修订、原文、权限、遗忘与每池最近五十条限制',async t=>{
  const service=await startMemory(t,await tempDir(),{FISH_MEMORY_POOLS:'fish,other'});
  const {call}=service, headers=at(), key='oar', quote='我参观了青瓷展览。';
  const text='用户参观了青瓷展览。', corrected='用户参观了陶器展览。';
  const seed={sessionId:'harbor',turnId:'visit'};
  const ok=async(path,body)=>{
    const r=await call('/v1/'+path,body,{headers});
    assert.equal(r.status,200,JSON.stringify(r.body));
    return r.body;
  };
  await ok('turns',{...seed,user:quote,assistant:'收到'});
  await ok('remember',{...seed,key,text,kind:'event',metadata:{subject:'user'},requestId:'receipt',evidence:quote});
  const a=(await post(service,{view:'compact',query:'青瓷展览'},headers)).data;
  assert.equal(a.memories[0].key,key);
  assert.equal(a.memories[0].revision,1);
  const saved=await traces(service,headers);
  assert.equal(saved.length,1);
  assert.equal(saved[0].id,a.recallId);
  assert.equal(saved[0].candidates.find(c=>c.selected).evidenceIds.length,1);
  assert(!JSON.stringify(saved).includes(quote));
  const basis=(id,name=key,h=headers)=>call('/v1/recalls/basis?'+new URLSearchParams({traceId:id,key:name}),undefined,{headers:h});
  assert.equal((await basis(a.recallId,'unused')).status,404);
  assert.equal((await basis(a.recallId,key,at(role))).status,404);
  assert.equal((await basis(a.recallId,key,at(real,'other'))).status,404);
  await ok('manual-memory',{action:'correct',key,text:corrected,expectedRevision:1,requestId:'update'});
  const b=(await basis(a.recallId)).body;
  assert.deepEqual(b.atRecall,{revision:1,text});
  assert.deepEqual(b.current,{revision:2,deleted:false,text:corrected});
  assert.equal(b.evidence[0].quote,quote);
  const c=await ok('context',{query:'陶器展览',view:'compact'});
  assert.equal(c.memories[0].manualAction,'manual_correct');
  assert.equal(c.memories[0].revision,2);
  await ok('forget',{key,expectedRevision:2,requestId:'forget'});
  assert.deepEqual((await basis(a.recallId)).body,{state:'forgotten'});
  assert.deepEqual((await basis(c.recallId)).body,{state:'forgotten'});
  await post(service,{query,view:'compact'},at(real,'other'));
  const seen=new Set([a.recallId,c.recallId]);
  for (let i=0;i<49;i++) {
    const r=await post(service,{query,view:'compact'},at(role));
    assert.equal(r.status,200);assert.deepEqual(r.data.scope,role);
    assert(r.data.recallId && !seen.has(r.data.recallId));
    seen.add(r.data.recallId);
  }
  assert.equal((await basis(a.recallId)).status,404);
  assert.equal((await basis(c.recallId)).status,200);
  await post(service,{query,view:'compact'},at(role));
  assert.equal((await basis(c.recallId)).status,404);
  assert.equal((await traces(service,at(role))).length,50);
  assert.equal((await traces(service,at(real,'other'))).length,1);
});
