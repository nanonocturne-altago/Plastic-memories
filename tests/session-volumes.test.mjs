import assert from 'node:assert/strict';
import { readFile, writeFile, unlink, mkdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { startMemory, tempDir, token } from './helpers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from '../dsh/index.mjs';
import { restoreBackup } from '../src/restore-backup.mjs';

const day = '2026-11-27T13:00:00Z', midnight = '2026-11-27T16:01:00Z';
const story = { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'w', timelineId: 't' }) } };
async function volumes(api, location) {
  const r = await api.call('/v1/history/search', { kind: 'archive', limit: 20 }, location);
  assert.equal(r.status,200,JSON.stringify(r.body));
  return r.body.hits.filter(h => h.volume);
}
function save(api, session, n, timestamp = day, archive = {}, location) {
  return api.call('/v1/turns', { sessionId: session, turnId: String(n), user: 'user-' + n,
    assistant: 'reply-' + n, eventAt: timestamp, archive: { title: '同名/会话', ...archive } }, location);
}
const compact = (api, id, seqs) => api.call('/v1/session-compactions', {
  sessionId: 'precise', compactionId: id, eventAt: midnight, shadowedSeqs: seqs,
});

test('100 轮兜底、同名隔离、重启补卷和备份恢复', async t => {
  const root = await tempDir(), dir = join(root,'data');
  let api = await startMemory(t, dir, { TZ: 'Asia/Shanghai' });
  for (let n = 1; n <= 99; n++) assert.equal((await save(api,'old',n)).status,200);
  let [v] = await volumes(api);
  assert.equal(v.volume.turns,99);
  assert.equal(v.volume.state,'active');
  assert.match(v.title,/同名 会话 - 2026\.11\.27 - 00001\.md$/u);
  await save(api,'old',100);
  await save(api,'old',100);
  [v] = await volumes(api);
  assert.deepEqual([v.volume.turns,v.volume.state],[100,'full']);
  assert.equal((await volumes(api)).length,1);
  await api.stop();
  await unlink(join(dir,'archive',v.path));
  api = await startMemory(t,dir,{ TZ: 'Asia/Shanghai' });
  assert.match(await readFile(join(dir,'archive',v.path),'utf8'),/reply-100/u);
  await save(api,'old',101,midnight);
  await save(api,'second',1);
  await save(api,'old','rp-only',day,{},story);
  const all = await volumes(api);
  assert.equal(all.length,3);
  assert.equal(new Set(all.map(h => h.path)).size,3);
  const next = all.find(h => h.volume.number === 2);
  assert.match(next.title,/2026\.11\.28 - 00002/);
  assert.doesNotMatch(await readFile(join(dir,'archive',next.path),'utf8'),/reply-100|rp-only/);
  assert.equal((await volumes(api,story)).length,1);
  assert.equal((await api.call('/v1/history/expand',{documentId: next.documentId},story)).status,404);
  await api.call('/v1/archives/2026-11-01',{markdown:'legacy daily file'},{method:'PUT'});
  const res = await fetch(api.base+'/v1/backup',{method:'POST', headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({category:'all'})});
  assert.equal(res.status,200);
  const zip = join(root,'volumes.zip'), target=join(root,'restore');
  await writeFile(zip,Buffer.from(await res.arrayBuffer())); await mkdir(target);
  const restored = await restoreBackup(zip,target);
  const copy = await startMemory(t,join(restored.directory,'data'));
  assert.deepEqual((await volumes(copy)).map(h=>h.path).sort(),all.map(h=>h.path).sort());
  assert.equal((await copy.call('/v1/archives/2026-11-01')).body.markdown.trim(),'legacy daily file');
  await save(copy,'old',102,midnight);
  assert.equal((await volumes(copy)).find(h=>h.volume.number===2).volume.turns,2);
});

test('精确压缩跨 100 轮、保留尾段、部分覆盖、失败输入、重放和独立范围', async t => {
  const dir = await tempDir(), api = await startMemory(t,dir,{ TZ: 'Asia/Shanghai' });
  for (let n=1;n<=103;n++) assert.equal((await save(api,'precise',n,day,{seqs:[2*n,2*n+1]})).status,200);
  assert.equal((await volumes(api)).length,1);
  assert.equal((await volumes(api))[0].volume.turns,103);
  await save(api,'precise','story-only',day,{seqs:[700,701]},story);
  assert.equal((await compact(api,'bad',[1,-1])).status,400);
  await compact(api,'first',[2,3,4,5,6,700,701]);
  let vols = (await volumes(api)).sort((a,b)=>a.volume.number-b.volume.number);
  assert.deepEqual(vols.map(h=>[h.volume.state,h.volume.turns]),[['compression',2],['active',101]]);
  const body = h => readFile(join(dir,'archive',h.path),'utf8');
  assert.doesNotMatch(await body(vols[0]),/reply-3\b|story-only/);
  assert.match(await body(vols[1]),/reply-103/);
  assert.match(vols[1].title,/2026\.11\.28 - 00002/);
  await compact(api,'first',[6,7,8,9]);
  assert.equal((await volumes(api)).length,2);
  await compact(api,'second',[7]);
  vols = (await volumes(api)).sort((a,b)=>a.volume.number-b.volume.number);
  assert.deepEqual(vols.map(h=>h.volume.turns),[2,1,100]);
  assert.equal((await volumes(api,story))[0].volume.state,'compression');
  await save(api,'precise','rp-next','2026-12-01T12:00:00Z',{seqs:[702,703]},story);
  assert.match((await volumes(api,story)).find(h=>h.volume.number===2).title,/2026\.11\.28/);
  const full = '長'.repeat(5000)+'保留尾字 🌌';
  await api.call('/v1/turns',{sessionId:'long',turnId:'1',user:'長'.repeat(5000),assistant:'ok',userTruncated:true,archive:{fullUser:full}});
  const long=(await volumes(api)).find(h=>h.volume.sessionId==='long');
  assert((await body(long)).includes(full));
});

test('DSH 回调仅在真实用户双方回合完成及配对压缩成功后归档', async t => {
  const root = await tempDir(), api = await startMemory(t,root);
  const paired = join(root,'pair.json'), previous = process.env.FISH_MEMORY_DSH_CONFIG;
  process.env.FISH_MEMORY_DSH_CONFIG = paired;
  t.after(() => { if (previous === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG; else process.env.FISH_MEMORY_DSH_CONFIG = previous; });
  const id='native-hooks';
  await writeFile(paired,JSON.stringify({serviceUrl:api.base,token,sessionIds:[id],captureTurns:true,allowHistoryRead:false,extraction:{enabled:false}}));
  const handlers=new Map(), cleanup=[], toolNames=[];
  const agent={id,session:{id},ctx:{systemPrompt:{context:()=>()=>{}},tools:{register(tool){toolNames.push(tool.name);return ()=>{};}}}};
  class BasicCompactionEngine {}
  apply({ agents:new Map([[id,agent]]),on:(name,callback)=>handlers.set(name,callback),get:()=>new BasicCompactionEngine(),
    effect:fn=>cleanup.push(fn()),logger:{warn:line=>t.diagnostic(line)} });
  t.after(()=>cleanup.forEach(fn=>fn()));
  assert(!toolNames.includes('fish_search_history'));
  const emit=(type,data,extra={})=>handlers.get('session/event')(agent.session,{type,data,...extra});
  async function turn(n,completed) {
    const user={source:{kind:'user'},content:[{type:'text',text:'消息 '+n}]};
    emit('turn/start',{turn:n});
    emit('user/message',user,{seq:10*n,surfaceOp:'append'});
    await handlers.get('agent/pre-step')({agent,turn:n,step:1,signal:AbortSignal.timeout(5000)},async()=>({kind:'enter',messages:[user]}));
    emit('assistant/message',{turn:n,message:{content:[{type:'text',text:'回答 '+n}]}},{seq:10*n+1});
    emit('turn/end',{turn:n,reason:{kind:completed?'completed':'interrupted'}});
  }
  await turn(1,true); await turn(2,false); await turn(3,true);
  const summary=(id,seqs)=>emit('compaction/summary',{compactionId:id,shadowedSeqs:seqs,summary:'摘要不可进入归档'});
  const end=(id,error)=>emit('compaction/end',{compactionId:id,...(error?{error}: {})});
  summary('failure',[10,11,30,31]);end('failure','test');
  emit('compaction/prune',{compactionId:'prune',shadowedSeqs:[10,11,30,31]});end('prune');
  summary('ok',[10,11]);end('ok');end('ok');
  let all=[];
  for (let i=0;i<100;i++) { all=await volumes(api); if(all.length===2)break; await delay(25); }
  assert.deepEqual(all.sort((a,b)=>a.volume.number-b.volume.number).map(h=>[h.volume.state,h.volume.turns]),[['compression',1],['active',1]]);
  for (const hit of all) assert.doesNotMatch((await api.call('/v1/history/expand',{documentId:hit.documentId})).body.text,/回答 2|摘要不可进入归档/);
});

test('系统时区变更后重算旧回合和分卷日期，UTC 偏移覆盖夏令时与非整点时区', async t => {
  const dir = await tempDir(), session = 'calendar-change';
  let api = await startMemory(t, dir, { TZ: 'Asia/Kathmandu' });
  const search = async args => (await api.call('/v1/history/search', args)).body;
  const file = hit => join(dir, 'archive', hit.path);
  await save(api, session, 1, '2026-03-08T04:30:00Z', { seqs: [1,2] });
  await save(api, session, 2, '2026-03-08T07:30:00Z', { seqs: [3,4] });
  await api.call('/v1/session-compactions', { sessionId: session, compactionId: 'boundary',
    eventAt: '2026-03-08T06:59:00Z', shadowedSeqs: [1,2] });
  const original = (await volumes(api)).sort((a,b) => a.volume.number-b.volume.number);
  assert.equal(original.length, 2);
  for (const hit of original) {
    assert.equal(hit.date, '2026-03-08');
    assert.match(await readFile(file(hit), 'utf8'), /2026-03-08（UTC\+05:45）/);
  }
  const sameDay = await search({ date: '2026-03-08' });
  assert.deepEqual([sameDay.coverage.earliest, sameDay.coverage.latest], ['2026-03-08','2026-03-08']);
  assert.equal(sameDay.calendar.filterOffset, 'UTC+05:45');
  await api.stop();
  api = await startMemory(t, dir, { TZ: 'America/New_York' });
  const before = await search({date:'2026-03-07'}), after = await search({date:'2026-03-08'});
  assert.deepEqual(before.hits.filter(h => h.kind === 'turn').map(h => h.turnId), ['1']);
  assert.deepEqual(after.hits.filter(h => h.kind === 'turn').map(h => h.turnId), ['2']);
  assert.deepEqual([after.coverage.earliest, after.coverage.latest], ['2026-03-07','2026-03-08']);
  assert.equal(before.calendar.filterOffset, 'UTC-05:00');
  assert.equal(after.calendar.filterOffset, 'UTC-05:00 / UTC-04:00');
  const changed = [...before.hits,...after.hits].filter(h => h.volume).sort((a,b) => a.volume.number-b.volume.number);
  assert.deepEqual(changed.map(h => [h.path,h.documentId]), original.map(h => [h.path,h.documentId]));
  assert.deepEqual(changed.map(h => h.date), ['2026-03-07','2026-03-08']);
  const first = await readFile(file(changed[0]), 'utf8'), second = await readFile(file(changed[1]), 'utf8');
  assert.match(first, /第 00001 卷 · 2026-03-07（UTC-05:00）/);
  assert.match(first, /回合 1 · 2026-03-07 23:30:00.000 UTC-05:00/);
  assert.match(second, /第 00002 卷 · 2026-03-08（UTC-05:00）/);
  assert.match(second, /回合 2 · 2026-03-08 03:30:00.000 UTC-04:00/);
  assert.equal((await api.call('/v1/history/expand',{documentId: changed[0].documentId})).body.text,first);
  const saved = (await stat(file(changed[0]))).mtimeMs;
  await api.stop();
  api = await startMemory(t, dir, { TZ: 'America/New_York' });
  await volumes(api);
  assert.equal((await stat(file(changed[0]))).mtimeMs, saved, '同一时区重开不重写已有卷');
  await api.stop();
  api = await startMemory(t, dir, { TZ: 'UTC' });
  const utcDay = await search({date:'2026-03-08'});
  assert.equal(utcDay.calendar.filterOffset, 'UTC+00:00');
  assert.equal(utcDay.hits.length,4);
});

test('归档内容日期来自本范围最后一轮，文件写入时间来自实际修改时间', async t => {
  const dir = await tempDir(), api = await startMemory(t,dir,{ TZ:'UTC' });
  await save(api, 'two-days', 1, '2026-03-01T23:00:00Z');
  await save(api, 'two-days', 2, '2026-03-02T05:00:00Z');
  await save(api, 'rp', 1, '2026-09-01T00:00:00Z', {}, story);
  const [volume] = await volumes(api);
  const originalDate = volume.date;
  const path = join(dir, 'archive', volume.path);
  for (const written of ['2026-04-05T07:08:09.000Z','2026-05-06T08:09:10.000Z']) {
    await utimes(path,new Date(written),new Date(written));
    const { history } = (await api.call('/v1/layers')).body;
    assert.equal(originalDate, '2026-03-01');
    assert.equal(history.latestContentDate, '2026-03-02');
    assert.equal(history.lastArchiveWrite, written);
    assert.match(history.fileModifiedLocal, /UTC\+00:00$/);
  }
});
