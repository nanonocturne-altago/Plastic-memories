import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { retrievalProfile } from '../src/retrieval.mjs';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers.mjs';

const local = 'http://127.0.0.1:1';
const config = fields => loadConfig({
  FISH_MEMORY_TOKEN: 'a'.repeat(32), FISH_MEMORY_EMBED_URL: local,
  FISH_MEMORY_EMBED_MODEL: 'fixture', FISH_MEMORY_QDRANT_URL: local, ...fields
});
const only = 'FISH_MEMORY_EMBED_ONLY_MIN_SCORE';
const globalMin = 'FISH_MEMORY_VECTOR_MIN_SCORE';

test('单开温层门槛不改变全局值，显式全局设置优先，保留零值', () => {
  for (const [options, expected] of [
    [{}, 0.62], [{[only]:'0.41'}, 0.41], [{[only]:'0'}, 0], [{[only]:'1'}, 1],
    [{[globalMin]:'0.62', [only]:'0.41'},0.62], [{[globalMin]:'0', [only]:'0.41'},0],
    [{[globalMin]:'0.79', [only]:'0.81'},0.79], [{[globalMin]:'0.43'},0.43],
  ]) {
    const cfg = config(options);
    assert.equal(retrievalProfile(cfg).minScore, expected);
    assert.equal(cfg.vectorMinScore, Number(options[globalMin] ?? 0.62));
    assert.equal(retrievalProfile({...cfg,embedUrl:''}).minScore, cfg.vectorMinScore);
    const ranked = {...cfg,rerankUrl:local};
    assert.equal(retrievalProfile(ranked).minScore, 0.25);
    assert.equal(retrievalProfile(ranked,false).minScore, cfg.vectorMinScore);
  }
});
test('单开温层配置拒绝空值、非有限数及区间外值，即便显式全局值覆盖它', () => {
  for (const bad of ['',' ', 'NaN','Infinity','-0.01','1.01','0.5xyz']) {
    assert.throws(() => config({[only]:bad,[globalMin]:'0.68'}), /FISH_MEMORY_EMBED_ONLY_MIN_SCORE/);
  }
});

async function setup(t, fields) {
  const cfg = config({...fields,FISH_MEMORY_DATA_DIR:join(await tempDir(),'pool')});
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.remember({requestId:'one',key:'single',text:'驾驶船只的那位叫向荣。',kind:'event',importance:0.5});
  const row = store.keywords(['驾驶'])[0];
  return async (query, score) => {
    const calls = [];
    const result = await buildContext(query,cfg,store,{search:async (q,scope,options) => {
      calls.push(options);
      return score >= options.minScore ? [{id:row.id,score,payload:{revision:row.revision}}] : [];
    }});
    assert.equal(calls.length,1);
    return {...result,options:calls[0],hit:result.trace.candidates.find(c=>c.key===row.key)};
  };
}
test('单开搜索、保守准入和无词面定向查证使用同一基分，后置门槛保留分差', async t => {
  const lookup=await setup(t,{[only]:'0.40'});
  const below=await lookup('领航员是谁？',0.39);
  assert.deepEqual(below.options,{limit:24,minScore:0.40});
  assert.equal(below.hit,undefined);
  const narrow=await lookup('水上交通工具',0.40);
  assert.equal(narrow.hit.selected,true);
  const marginal=await lookup('领航员是谁？',0.47);
  assert.equal(marginal.trace.vectorMinScore,0.40);
  assert.equal(marginal.trace.vectorCandidateMinScore,0.40);
  assert.equal(marginal.hit.vectorEvidenceMinScore,0.40+0.08);
  assert.equal(marginal.hit.reason,'no_topic_evidence');
  assert.deepEqual(marginal.hit.matchedTerms,[]);
  assert.equal(marginal.memories.length,0);
  assert.equal((await lookup('领航员是谁？',0.48)).hit.selected,true);
  const strict=await setup(t,{[only]:'0.40',FISH_MEMORY_RECALL_SCORE_MARGIN:'0.15'});
  assert.equal((await strict('领航员是谁？',0.54)).hit.reason,'no_topic_evidence');
  assert.equal((await strict('领航员是谁？',0.55)).hit.selected,true);
  const global=await setup(t,{[only]:'0.40',[globalMin]:'0.62'});
  assert.equal((await global('领航员是谁？',0.69)).hit.reason,'no_topic_evidence');
  assert.equal((await global('领航员是谁？',0.70)).hit.selected,true);
});

for (const timeout of [false,true]) {
  test('双开'+(timeout?'超时':'HTTP 失败')+'回退使用全局基分和后置分差，忽略单开试验值', async t => {
    const server=createServer((req,res)=>{ if (!timeout) res.writeHead(503).end(); });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    for (const fields of [{},{[globalMin]:'0.74'}]) {
      const base=Number(fields[globalMin] ?? 0.62);
      const lookup=await setup(t,{...fields,[only]:'0.30',FISH_MEMORY_RERANK_MODEL:'fixture',
        FISH_MEMORY_RERANK_URL:'http://127.0.0.1:'+server.address().port+'/v1',FISH_MEMORY_RERANK_TIMEOUT_MS:'100'});
      const weak=await lookup('水上交通工具',base-0.01);
      assert.deepEqual(weak.options,{limit:48,minScore:0.25});
      assert.equal(weak.strategy,'conservative_fallback');
      assert.equal(weak.trace.vectorMinScore,base);
      assert.equal(weak.memories.length,0);
      assert.equal(weak.trace.rerankDiagnostic.reason==='timeout',timeout);
      assert.equal((await lookup('领航员是谁？',base+0.07)).hit.reason,'no_topic_evidence');
      assert.equal((await lookup('领航员是谁？',base+0.09)).hit.selected,true);
    }
  });
}
