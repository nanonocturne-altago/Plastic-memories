import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers.mjs';
import { realScope } from '../dsh/scope.mjs';

const story = {mode:'roleplay',worldId:'test',timelineId:'ferry'};
async function fixture(t, rows, scope=story) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = { identityPath:join(await tempDir(),'identity.md'), recallNow:Date.parse('2026-12-20') };
  for (const [i,[text,importance=0.5,status='confirmed']] of rows.entries()) {
    const key='slot.'+i;
    store.remember({ key, requestId:key, scope, text, kind:'event', metadata:{subject:'user',status}, importance,
      eventAt:new Date(config.recallNow-100+i).toISOString() });
  }
  return (q,recallCount,recallChars=1500) => buildContext(q,config,{...store,recallBudget:()=>({
    [scope.mode]:{recallCount,recallChars,openChars:300,openCount:3,evidenceChars:128}
  })},{search:async()=>null},undefined,scope);
}

test('同词竞争时保留不同事实，明确点名的重复材料仍可入选，不挤掉否定和不同数字', async t => {
  const entries = ['潮汐乐园凭证由青木保管。','潮汐乐园柜门不是红色。','潮汐乐园暗号是两声短笛。'];
  const notes = Array.from({length:6},(_,i)=>'潮汐乐园，巡回说明'+(i+1)+'，轮换时按票面颜色先检查再依次盖章，遇雨请带好防水布。');
  const read=await fixture(t,[...entries,...notes].map(text=>[text]));
  const r=await read('潮汐乐园',8);
  assert.equal(r.memories.length,8);
  for (const text of entries) assert.ok(r.memories.some(m=>m.text===text),text);
  assert.equal(r.trace.candidates.filter(x=>x.reason==='item_limit').length,1);
  const direct=await read('潮汐乐园巡回说明',2);
  assert.equal(direct.memories.length,2);
  assert.ok(direct.memories.every(m=>notes.includes(m.text)));
  const complete=await read('潮汐乐园',10);
  assert.equal(complete.memories.length,9);
  assert.equal(complete.memories[0].text,notes.at(-1));
});

test('同等覆盖时确认状态、重要度与预算分别生效',async t=>{
  const read=await fixture(t,[['星轨委托在乙楼，单号 57。',0.9],['星轨委托在丙楼，单号 58。',0.2],
    ['星轨委托在丁楼，单号 59。',1,'proposed']]);
  assert.equal((await read('星轨委托',1)).memories[0].key,'slot.0');
  const all=await read('星轨委托',3);
  assert.equal(all.memories.length,3);
  assert.match(all.context,/待确认提议/);
});

test('现实题预算不足时，相关清单不能挤掉直接描述该主题的材料，禁止透支',async t=>{
  const common='折光工坊，关联云台授权、灯光许可、室内照片。'+'请分开登记后归还管理员，附件仅供参考。'.repeat(10);
  const read=await fixture(t,[['折光工坊，云台授权以终审为准。云台授权的使用范围是公演。'],
    [common+'甲'],[common+'乙'],[common+'丙'],['折光工坊，费用标准待定。'],['折光工坊，照明使用说明。'],
    ['折光工坊，提交日期。'],['折光工坊，密封条数。']],realScope);
  const result=await read('折光工坊的「云台授权」，使用范围是什么？请分开登记后归还管理员，附件仅供参考。请在回复中保留关键条件，注意不要加入未经核准的个人理解。',6,200);
  assert.equal(result.memories[0].key,'slot.0');
  assert.ok(result.memories.reduce((sum,m)=>sum+14+Array.from(m.text).length,0)<=200);
  const short = await read('云台授权',1,200);
  assert.deepEqual(short.memories.map(m=>m.key),['slot.0']);
  assert.equal((await read('灯光许可',1,200)).memories[0].text.includes('附件'),true);
});
