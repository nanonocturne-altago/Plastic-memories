import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { projectProperty } from '../dsh/memory-contract.mjs';
import { openStore, terms } from '../src/store.mjs';
import { questionTopics } from '../src/retrieval.mjs';
import { setPublishingCompat, startMemory, tempDir } from './helpers.mjs';

test('同刊同属性可换键，受保护的属性、版本、刊物与合并陈述保持分开', t => {
  setPublishingCompat(t, '1');
  const slot = text => projectProperty(text);
  assert.deepEqual(slot('《新舟》的封面先用「北灯」署名。'), slot('《新舟》的封面署名待定。'));
  assert.deepEqual(slot('《木窗》的首印册数是十册。'), slot('《木窗》的首印改为二十册，旧的十册作废。'));
  assert.notDeepEqual(slot('《新舟》的封面署名待定。'), slot('《新舟》的展场地点未定。'));
  assert.notDeepEqual(slot('《微光》的封面署名待定。'), slot('《新舟》的封面署名待定。'));
  for (const text of ['《新舟》的封面署名待定，《微光》的封面署名待定。','《新舟》精装版的封面署名待定。',
    '《新舟》的封面署名待定，展场地点也未定。','《新舟》的封面署名待定，装订已经完成。']) assert.equal(slot(text), null);
  assert.deepEqual(questionTopics('寄送《微光》的样书之前，先要完成哪道工序？'), ['《微光》寄样前一道工序']);
});

test('自动复核使用原始事件时间，异键并发、人工改动与已遗忘事实受到保护', async t => {
  const { call } = await startMemory(t, await tempDir(), { FISH_MEMORY_PUBLISHING_COMPAT: '1' });
  const user = '《岸灯》的首印定为十二册。', later = '《岸灯》的首印改为二十册，旧的十二册作废。';
  let n = 0;
  const write = (key,text,source,time) => call('/v1/remember', { key,text,requestId:'w'+(++n),kind:'fact',
    origin:'dsh-extracted',eventAt:time,sessionId:'test',turnId:String(n),sources:{user:source},evidence:[{speaker:'user',quote:source}] });
  const approve = id => call('/v1/auto-review', { id });
  const when = '2026-10-01T01:00:00.000Z', next = '2026-10-02T01:00:00.000Z';
  const invalid = await write('check-source','《岸灯》的首印册数为十二册。',user,when);
  assert.equal(invalid.body.canAutoReview, true);
  await call('/v1/turns', { sessionId: 'test', turnId: String(n), user: '假如' + user, assistant: '收到。' });
  assert.equal((await approve(invalid.body.pendingObjectReview)).status, 422);
  assert.equal((await call('/v1/memory?key=check-source')).status, 404);
  assert.equal((await call('/v1/project-page', { action: 'reviews' })).body.reviews[0].sourceMismatch, true);
  await call('/v1/object-review', { id: invalid.body.pendingObjectReview, discard: true });
  const first = await write('print-old','《岸灯》的首印册数为十二册。',user,when);
  assert.equal(first.body.canAutoReview, true);
  const stale = await write('another-key','《岸灯》的首印量是十二册。',user,when);
  const committed = await approve(first.body.pendingObjectReview);
  assert.equal(committed.body.revision, 1);
  const newWrite = await write('different-key','《岸灯》的首印改为二十册，旧的十二册作废。',later,next);
  const result = newWrite.body.pendingObjectReview ? await approve(newWrite.body.pendingObjectReview) : newWrite;
  assert.deepEqual([result.body.key,result.body.revision],['print-old',2]);
  assert.equal((await approve(stale.body.pendingObjectReview)).status,409);
  const detail = (await call('/v1/memory?key=print-old')).body;
  assert.equal(detail.current.origin,'dsh-extracted');
  assert.equal(detail.current.eventAt,next);
  assert.equal(detail.versions[0].evidence[0].status,'verified');
  assert.equal((await call('/v1/memory?key=different-key')).status,404);
  const rewrite = await write('third-key','《岸灯》的首印量是十二册。',user,when);
  if (rewrite.body.pendingObjectReview) assert.equal((await approve(rewrite.body.pendingObjectReview)).status,409);
  assert.equal((await call('/v1/memory?key=print-old')).body.current.revision,2);
  await call('/v1/remember', {requestId:'edit',key:'print-old',expectedRevision:2,text:'《岸灯》的首印量为五十册。',kind:'fact'});
  const protectedWrite = await write('try-human','《岸灯》的首印量是十二册。',user,'2027-01-01T00:00:00.000Z');
  assert.ok(!protectedWrite.body.canAutoReview);
  assert.match((await call('/v1/memory?key=print-old')).body.current.text,/五十/);
  await call('/v1/forget',{requestId:'forget',key:'print-old',expectedRevision:3});
  assert.equal((await write('new-alias','《岸灯》的首印量是十二册。',user,next)).body.changed,false);
});

for (const later of [false, true]) test('旧库明确撤回的异键旧值退出召回，歧义项保留待核且迁移快照能独立读取 · ' +
  (later ? '升级后启用' : '升级时启用'), async t => {
  setPublishingCompat(t, '1');
  const path=join(await tempDir(),'old.sqlite'), db0=openStore(path);
  for (const [key,text,day] of [
    ['by-old','《溪亭》的封面先用「东泽」署名。',1],['by-now','《溪亭》的封面署名「东泽」已撤回，署名目前待定。',2],
    ['amb-a','《清关》的首印册数是二十册。',1],['amb-b','《清关》的首印册数是四十册。',2]
  ]) db0.remember({requestId:key,key,text,kind:'fact',importance:0.5,eventAt:'2026-10-0'+day+'T00:00:00Z'});
  db0.close();
  const old = new DatabaseSync(path);
  for (const row of old.prepare('SELECT * FROM memories').all()) {
    old.prepare('INSERT INTO turns(session_id,turn_id,user_text,assistant_text,event_at,scope_key,context_json) VALUES(?,?,?,?,?,?,?)')
      .run(row.key,'1',row.text,'收到。',row.event_at,'real',row.context_json);
    const id = createHash('sha256').update(JSON.stringify(['extract',row.key,'1',{mode:'real'},row.key])).digest('hex');
    old.prepare('INSERT INTO requests VALUES(?,?,?)').run(id,'v3',JSON.stringify({key:row.key,pendingObjectReview:row.key}));
  }
  old.exec("UPDATE memories SET event_at='2026-11-01T00:00:00Z' WHERE key='by-old'");
  old.exec("UPDATE memory_revisions SET action='object_review'; DROP VIEW recallable_memories; DROP INDEX project_fact_slot; ALTER TABLE memories DROP COLUMN fact_slot; PRAGMA user_version=3");
  old.close();
  let snapshotPath;
  if (later) {
    const generic = openStore(path, { publishingCompat: false });
    try {
      snapshotPath = generic.migration.backup;
      assert.equal(generic.detail('by-old').current.deleted, false);
      assert.deepEqual(new Set(generic.keywords(terms('清关')).map(row => row.key)), new Set(['amb-a', 'amb-b']));
    } finally { generic.close(); }
  }
  const store=openStore(path);
  try {
    const snapshot=new DatabaseSync(snapshotPath ?? store.migration.backup,{readOnly:true});
    try {
      assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version,3);
      assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM memories WHERE deleted=0').get().n,4);
    } finally { snapshot.close(); }
    assert.equal(store.detail('by-old').versions[0].action,'slot_superseded');
    assert.match(store.detail('by-old').versions[1].text,/东泽/);
    assert.deepEqual(store.keywords(terms('溪亭')).map(m=>m.key),['by-now']);
    assert.deepEqual(store.keywords(terms('清关')),[]);
    assert.equal(store.detail('amb-a').current.deleted,false);
    assert.equal(store.detail('amb-b').current.deleted,false);
  } finally { store.close(); }
});


test('只问当前册数时证据也只给现值，问变更保留两个数，工序支持另一份项目材料', async t => {
  const { call }=await startMemory(t, await tempDir(), { FISH_MEMORY_PUBLISHING_COMPAT: '1' });
  const put=async (key,text) => {
    const response=await call('/v1/remember',{requestId:key,key,text,kind:'fact',sessionId:'dialogue',turnId:key,
      sources:{user:text},evidence:[{speaker:'user',quote:text}]});
    assert.equal(response.body.changed,true);
  };
  await put('copies','《桥湾》的首印改为十七册，旧的十二册作废。');
  await put('steps','《泉页》的底稿先要校色，然后才能封袋。');
  for (const history of [true,false]) {
    const query=async q=>(await call('/v1/context',{query:q,allowHistoryEvidence:history})).body;
    const now=await query('《桥湾》现在的首印量是多少册？');
    assert.match(now.context,/十七/);
    assert.doesNotMatch(JSON.stringify([now.context,now.memories,now.historyEvidence]),/十二/);
    assert.match((await query('《桥湾》以前的首印改成了多少？')).context,/十二/);
    const step=await query('《泉页》封袋之前，最后一道工序是什么？');
    assert.equal(step.topicCoverage[0].status,'supported');
    assert.match(step.context,/校色/);
    const other=await query('《桥湾》封袋之前，最后一道工序是什么？');
    assert.doesNotMatch(other.context,/校色/);
  }
});
