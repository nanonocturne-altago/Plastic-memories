import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { localDate } from '../src/date.mjs';
import { openStore, terms } from '../src/store.mjs';
import { legacyScope } from '../dsh/scope.mjs';
import { tempDir, startMemory } from './helpers.mjs';

const legacyTurnTimestamp = '2026-11-18T17:00:00Z';

test('Schema 5 新建和重新打开时仅有一份回合证据索引，复核用双列定位', async t => {
  const path = join(await tempDir(), 'fish-memory.sqlite');
  for (const phase of ['首次建库', '原库重开', '缺少索引后重开']) {
    const store = openStore(path);
    store.close();
    const db = new DatabaseSync(path);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
      const indexes = db.prepare(`SELECT name FROM pragma_index_list('memory_evidence')`).all();
      const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno');
      const pair = indexes.filter(({ name }) =>
        columns.all(name).map(row => row.name).join(',') === 'session_id,turn_id');
      assert.deepEqual(pair.map(row => row.name), ['evidence_turn'], phase);
      const plan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT id,speaker,quote,status,source_scope_key,source_hash FROM memory_evidence
        WHERE session_id=? AND turn_id=? AND status='verified'`).all('s', 't');
      assert.match(plan.map(row => row.detail).join(' '),
        /SEARCH memory_evidence USING (?:COVERING )?INDEX evidence_turn .*session_id=\?.*turn_id=\?/, phase);
      // Simulate an incomplete older installation in this temporary DB only.
      if (phase === '原库重开') db.exec('DROP INDEX evidence_turn');
    } finally { db.close(); }
  }
});

function legacy(path, { invalidDate = false } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO settings VALUES('store_id','preserved-store-id'),('index','preserved-index-signature');
    CREATE TABLE memories(key TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,text TEXT NOT NULL,
      kind TEXT NOT NULL,importance REAL NOT NULL,event_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      session_id TEXT,turn_id TEXT,revision INTEGER NOT NULL,indexed_revision INTEGER NOT NULL DEFAULT 0,deleted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE turns(session_id TEXT NOT NULL,turn_id TEXT NOT NULL,user_text TEXT NOT NULL,
      assistant_text TEXT NOT NULL,event_at TEXT NOT NULL,PRIMARY KEY(session_id,turn_id));
    CREATE TABLE requests(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,response TEXT NOT NULL);
    CREATE VIRTUAL TABLE keywords USING fts5(memory_key UNINDEXED,words);`);
  db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('preference.yogurt', 'preserved-memory-id',
    '用户喜欢桃子酸奶', 'preference', 0.7, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 's1', '7', 3, 3, 0);
  db.prepare('INSERT INTO keywords VALUES(?,?)').run('preference.yogurt', terms('用户喜欢桃子酸奶').join(' '));
  db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('forgotten', 'forgotten-id', '', 'fact', 0.5,
    '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', null, null, 4, 0, 1);
  db.prepare('INSERT INTO turns VALUES(?,?,?,?,?)').run('s1', '7', '那天我们去了天文馆', '一起看到了木星的条纹',
    invalidDate ? 'invalid' : legacyTurnTimestamp);
  const input = { requestId: 'old-retry', key: 'preference.yogurt', text: '我喜欢草莓酸奶', kind: 'preference',
    importance: 0.5, eventAt: null, sessionId: null, turnId: null };
  db.prepare('INSERT INTO requests VALUES(?,?,?)').run(input.requestId,
    createHash('sha256').update(JSON.stringify(['remember', input])).digest('hex'),
    JSON.stringify({ key: input.key, revision: 1, changed: true }));
  return db;
}

test('旧 WAL 库先快照后原子迁移，保留身份、事实修订、幂等回执和遗忘标记，重建范围索引', async t => {
  const dir = await tempDir(), path = join(dir, 'fish-memory.sqlite');
  const old = legacy(path); // Keep WAL open: the backup must include committed WAL rows.
  t.after(() => old.close());
  const store = openStore(path);
  assert.equal(store.id, 'preserved-store-id');
  assert.equal(store.migration.upgraded, true);
  assert.equal(store.currentById('preserved-memory-id').indexed_revision, 0);
  const detail = store.detail('preference.yogurt', { scope: legacyScope });
  assert.equal(detail.current.revision, 3);
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.versions[0].key, 'preference.yogurt');
  assert.equal(detail.versions[0].evidence[0].status, 'unavailable');
  assert.equal(detail.legacyHistoryIncomplete, true);
  assert.equal(store.history.search('天文馆', { scope: legacyScope })[0].date, localDate(legacyTurnTimestamp));
  const backup = new DatabaseSync(store.migration.backup, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(backup.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(backup.prepare('SELECT revision FROM memories WHERE key=?').get('preference.yogurt').revision, 3);
  backup.close();
  assert.equal(store.remember({ requestId: 'resurrect', key: 'forgotten', text: '不能复活', kind: 'fact', importance: 0.5,
    origin: 'dsh-extracted', eventAt: '2026-11-20T00:00:00Z', sessionId: 's1', turnId: '8' }).changed, false);
  store.close();
  const reopened = openStore(path);
  assert.equal(reopened.migration.upgraded, false);
  assert.equal(reopened.id, 'preserved-store-id');
  assert.equal(reopened.detail('preference.yogurt', { scope: legacyScope }).versions.length, 1);
  reopened.close();
  assert.equal((await readdir(join(dir, 'migration-backups'))).length, 1);
  const memory = await startMemory(t, dir);
  const retry = await memory.call('/v1/remember', { requestId: 'old-retry', key: 'preference.yogurt', text: '我喜欢草莓酸奶', kind: 'preference' });
  assert.deepEqual(retry.body, { key: 'preference.yogurt', revision: 1, changed: true });
  assert.equal((await memory.call('/v1/memory?key=preference.yogurt', undefined, { headers: { 'x-fish-memory-context': JSON.stringify(legacyScope) } })).body.current.revision, 3);
});

test('迁移失败回滚全部新表，未来版本拒绝打开且不修改数据', async t => {
  const dir = await tempDir(), path = join(dir, 'fish-memory.sqlite');
  const old = legacy(path, { invalidDate: true }); old.close();
  assert.throws(() => openStore(path));
  const check = new DatabaseSync(path);
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='memory_revisions'").get().n, 0);
  assert.equal(check.prepare('SELECT text FROM memories WHERE id=?').get('preserved-memory-id').text, '用户喜欢桃子酸奶');
  check.exec('PRAGMA user_version=99'); check.close();
  assert.throws(() => openStore(path), /高于/);
  const future = new DatabaseSync(path);
  assert.equal(future.prepare('PRAGMA user_version').get().user_version, 99);
  future.close();
});

test('已有来源列的旧库迁移保留自动来源和原修订号', async t => {
  const dir = await tempDir(), path = join(dir, 'fish-memory.sqlite');
  const old = legacy(path);
  old.exec("ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'explicit'; UPDATE memories SET origin='dsh-extracted' WHERE key='preference.yogurt'; PRAGMA user_version=1");
  old.close();
  const store = openStore(path);
  try {
    assert.equal(store.migration.from, 1);
    assert.equal(store.detail('preference.yogurt', { scope: legacyScope }).current.origin, 'dsh-extracted');
    assert.equal(store.detail('preference.yogurt', { scope: legacyScope }).versions[0].origin, 'dsh-extracted');
    assert.equal(store.detail('preference.yogurt', { scope: legacyScope }).current.revision, 3);
  } finally { store.close(); }
});

test('旧事实和原文保持待归类，确认归属创建新版本且不把整轮混合原文搬入剧情', async t => {
  const dir = await tempDir(), path = join(dir, 'fish-memory.sqlite');
  legacy(path).close();
  const { call } = await startMemory(t, dir);
  const headers = { 'x-fish-memory-context': JSON.stringify(legacyScope) };
  const old = (path, body) => call(path, body, { headers });
  assert.equal((await call('/v1/memory?key=preference.yogurt')).status, 404);
  assert.equal((await call('/v1/context', { query: '酸奶' })).body.memories.length, 0);
  assert.equal((await call('/v1/stats')).body.unclassified, 1);
  assert.equal((await old('/v1/memory?key=preference.yogurt')).body.current.scope.mode, 'legacy');
  assert.equal((await old('/v1/history/search', { query: '天文馆' })).body.hits.length, 1);
  const scope = { mode: 'roleplay', worldId: 'test', timelineId: 'main' };
  const change = { requestId: 'classify', key: 'preference.yogurt', expectedRevision: 3, targetScope: scope };
  assert.equal((await old('/v1/classify', { requestId: 'missing-target', key: change.key, expectedRevision: 3 })).status, 400);
  assert.equal((await call('/v1/classify', change)).status, 400);
  assert.equal((await old('/v1/classify', { ...change, requestId: 'stale', expectedRevision: 2 })).status, 409);
  assert.equal((await old('/v1/classify', change)).body.revision, 4);
  assert.equal((await old('/v1/memory?key=preference.yogurt')).status, 404);
  const rp = (url, body) => call(url, body, { headers: { 'x-fish-memory-context': JSON.stringify(scope) } });
  const detail = (await rp('/v1/memory?key=preference.yogurt')).body;
  assert.equal(detail.current.text, '用户喜欢桃子酸奶');
  assert.equal(detail.versions[0].action, 'classify');
  assert.equal(detail.versions[1].revision, 3);
  assert.equal((await rp('/v1/context', { query: '桃子酸奶' })).body.memories.length, 1);
  assert.equal((await rp('/v1/history/search', { query: '天文馆' })).body.hits.length, 0);
  assert.equal((await old('/v1/history/search', { query: '天文馆' })).body.hits.length, 1);
  const retry = await rp('/v1/remember', { requestId: 'forgotten-rp', key: 'forgotten', text: '不能跨模式复活', kind: 'fact',
    origin: 'dsh-extracted', eventAt: '2026-11-20T00:00:00Z', sessionId: 's1', turnId: '8' });
  assert.equal(retry.body.changed, false);
  assert.equal((await call('/v1/classify', change, { authenticated: false })).status, 401);
});
