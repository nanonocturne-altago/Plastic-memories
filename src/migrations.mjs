import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHistoryStore, turnDocument } from './history-store.mjs';
import { projectProperty, userAssertions } from '../dsh/memory-contract.mjs';

export const schemaVersion = 5;

export function factSlot(text, kind, pack) {
  const property = kind === 'fact' && projectProperty(text, pack);
  return property ? createHash('sha256').update(JSON.stringify(property)).digest('hex') : null;
}

// legacy-fact-slot-compat: v3 migration uses the original withdrawal grammar.
// Only retire an old automatic value when a later, grounded decision explicitly
// withdraws that very value. Other collisions remain editable in the console.
function retireSupersededAliases(db, pack) {
  const pairs = db.prepare(`SELECT scope_key,fact_slot FROM memories WHERE deleted=0 AND fact_slot IS NOT NULL
    GROUP BY scope_key,fact_slot HAVING count(*)=2`).all();
  const rows = db.prepare(`SELECT m.*,r.action FROM memories m JOIN memory_revisions r
    ON r.memory_key=m.key AND r.revision=m.revision WHERE m.scope_key=? AND m.fact_slot=? AND m.deleted=0
    ORDER BY m.event_at,m.key`);
  const verified = db.prepare("SELECT speaker,quote FROM memory_evidence WHERE memory_key=? AND revision=? AND status='verified' AND speaker='user'");
  const turns = db.prepare('SELECT * FROM turns WHERE scope_key=? AND instr(user_text,?)>0');
  const receipt = db.prepare('SELECT response FROM requests WHERE id=?');
  function sourceOf(row) {
    if (row.action !== 'object_review') return { at: row.event_at, lines: userAssertions(verified.all(row.key,row.revision)) };
    // v3 review timestamps record the review, which could process a backlog in
    // reverse. Recover the source turn only with its original DSH write receipt.
    const title = '《' + projectProperty(row.text, pack).title + '》';
    const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
    let source;
    for (const turn of turns.iterate(row.scope_key,title)) {
      const id = hash(['extract',turn.session_id,String(turn.turn_id),JSON.parse(turn.context_json),row.logical_key]);
      const saved = receipt.get(row.scope_key === 'real' ? id : hash([row.scope_key,id]));
      if (!saved) continue;
      const result = JSON.parse(saved.response);
      if (!result.pendingObjectReview || result.key !== row.logical_key) continue;
      if (source) return null;
      source = { at: turn.event_at, lines: userAssertions([{ speaker:'user', quote:turn.user_text }]) };
    }
    return source;
  }
  const rev = db.prepare(`INSERT INTO memory_revisions(memory_key,revision,text,kind,importance,origin,event_at,recorded_at,session_id,turn_id,
    deleted,action,scope_key,context_json,logical_key,metadata_json)
    SELECT key,revision,text,kind,importance,origin,event_at,updated_at,session_id,turn_id,1,'slot_superseded',
    scope_key,context_json,logical_key,metadata_json FROM memories WHERE key=?`);
  for (const pair of pairs) {
    const decisions = rows.all(pair.scope_key, pair.fact_slot).map(row => ({ row, source:sourceOf(row) }));
    if (decisions.length !== 2 || decisions.some(d => !d.source)) continue;
    decisions.sort((a,b) => a.source.at.localeCompare(b.source.at));
    const [{row:old,source:earlier},{row:current,source:later}] = decisions;
    if (earlier.at === later.at || (old.origin !== 'dsh-extracted' && old.action !== 'object_review')) continue;
    if (/撤回|作废|不再用|待定|未定|改为|改回|恢复/u.test(old.text)) continue;
    const values = pack.priorValues(old.text);
    if (values.length !== 1) continue;
    const title = projectProperty(old.text, pack).title;
    const prior = values[0];
    const withdrawn = line => pack.withdrawsValue(line, title, prior);
    if (!earlier.lines.some(line => line.includes('《' + title + '》') && line.includes(prior)) ||
        !withdrawn(current.text) || !later.lines.some(line => line.includes('《' + title + '》') && withdrawn(line))) continue;
    const now = new Date().toISOString();
    db.prepare('UPDATE memories SET deleted=1,revision=revision+1,updated_at=?,fact_slot=NULL WHERE key=?').run(now,old.key);
    rev.run(old.key);
    db.prepare('DELETE FROM keywords WHERE memory_key=?').run(old.key);
    db.prepare("UPDATE memory_conflicts SET status='stale',resolved_at=? WHERE memory_key=? AND status='pending'").run(now,old.key);
  }
}

export function migrateStore(db, path, pack) {
  const from = db.prepare('PRAGMA user_version').get().user_version;
  if (from > schemaVersion) throw new Error(`记忆库版本 ${from} 高于当前程序支持的 ${schemaVersion}，请使用新版程序。`);
  const existing = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").get());
  let backup = null;
  if (existing && from < schemaVersion && path !== ':memory:') {
    const folder = join(dirname(path), 'migration-backups');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    backup = join(folder, `before-schema-${schemaVersion}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.sqlite`);
    try {
      db.prepare('VACUUM INTO ?').run(backup);
      chmodSync(backup, 0o600);
      const check = new DatabaseSync(backup, { readOnly: true });
      try {
        if (check.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('迁移前快照校验失败');
      } finally { check.close(); }
    } catch (err) {
      rmSync(backup, { force: true });
      throw err;
    }
  }
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_vector_pages(
        document_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, index_signature TEXT NOT NULL, chunks INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns(
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL, event_at TEXT NOT NULL,
        user_truncated INTEGER NOT NULL DEFAULT 0, assistant_truncated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(session_id,turn_id));
      CREATE TABLE IF NOT EXISTS memories(
        key TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, kind TEXT NOT NULL,
        importance REAL NOT NULL, origin TEXT NOT NULL DEFAULT 'explicit', event_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, session_id TEXT, turn_id TEXT, revision INTEGER NOT NULL,
        indexed_revision INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS keywords USING fts5(memory_key UNINDEXED,words);
      CREATE TABLE IF NOT EXISTS memory_revisions(
        memory_key TEXT NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
        importance REAL NOT NULL, origin TEXT NOT NULL, event_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
        session_id TEXT, turn_id TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        action TEXT NOT NULL, restored_from INTEGER, PRIMARY KEY(memory_key,revision));
      CREATE TABLE IF NOT EXISTS memory_evidence(
        id TEXT PRIMARY KEY, memory_key TEXT NOT NULL, revision INTEGER NOT NULL,
        quote TEXT, status TEXT NOT NULL, session_id TEXT, turn_id TEXT, recorded_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS evidence_memory ON memory_evidence(memory_key,revision);
      CREATE INDEX IF NOT EXISTS evidence_turn ON memory_evidence(session_id,turn_id);
      CREATE TABLE IF NOT EXISTS memory_conflicts(
        id TEXT PRIMARY KEY, memory_key TEXT NOT NULL, base_revision INTEGER NOT NULL,
        text TEXT NOT NULL, kind TEXT NOT NULL, importance REAL NOT NULL, origin TEXT NOT NULL,
        event_at TEXT NOT NULL, recorded_at TEXT NOT NULL, session_id TEXT, turn_id TEXT,
        evidence TEXT, evidence_status TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolved_at TEXT);
      CREATE INDEX IF NOT EXISTS conflicts_memory ON memory_conflicts(memory_key,status);
      CREATE TABLE IF NOT EXISTS history_documents(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, session_id TEXT, turn_id TEXT,
        source_path TEXT, date TEXT NOT NULL, event_at TEXT NOT NULL, text TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0, content_hash TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS history_keywords USING fts5(document_id UNINDEXED,words);
      CREATE INDEX IF NOT EXISTS history_date ON history_documents(date,event_at);
      CREATE TABLE IF NOT EXISTS recall_traces(id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_contexts(scope_key TEXT PRIMARY KEY,context_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_contexts(session_id TEXT PRIMARY KEY,context_json TEXT NOT NULL);
    `);
    const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    if (!columns('memories').has('origin')) db.exec("ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'explicit'");
    const turnColumns = columns('turns');
    if (!turnColumns.has('user_truncated')) db.exec('ALTER TABLE turns ADD COLUMN user_truncated INTEGER NOT NULL DEFAULT 0');
    if (!turnColumns.has('assistant_truncated')) db.exec('ALTER TABLE turns ADD COLUMN assistant_truncated INTEGER NOT NULL DEFAULT 0');
    if (from < 2) {
      // Old versions kept only the latest body. Snapshot exactly that version; never
      // invent the missing bodies or certify an unavailable quote as verified.
      db.exec(`INSERT OR IGNORE INTO memory_revisions
        SELECT key,revision,text,kind,importance,origin,event_at,updated_at,session_id,turn_id,deleted,'legacy',NULL FROM memories;
        UPDATE turns SET user_truncated=length(user_text)>=5000, assistant_truncated=length(assistant_text)>=5000;`);
      const evidence = db.prepare('INSERT OR IGNORE INTO memory_evidence VALUES(?,?,?,?,?,?,?,?)');
      for (const row of db.prepare('SELECT * FROM memories WHERE deleted=0').iterate()) {
        evidence.run(`legacy:${row.id}:${row.revision}`, row.key, row.revision, null, 'unavailable',
          row.session_id, row.turn_id, row.updated_at);
      }
    }
    const add = (table, column, definition) => {
      if (!columns(table).has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    };
    for (const table of ['memories', 'memory_revisions', 'memory_conflicts', 'turns', 'history_documents']) {
      add(table, 'scope_key', "TEXT NOT NULL DEFAULT 'legacy'");
      add(table, 'context_json', `TEXT NOT NULL DEFAULT '{"mode":"legacy"}'`);
    }
    for (const table of ['memories', 'memory_revisions', 'memory_conflicts']) {
      add(table, 'logical_key', "TEXT NOT NULL DEFAULT ''");
      add(table, 'metadata_json', "TEXT NOT NULL DEFAULT '{}'");
      const key = table === 'memories' ? 'key' : 'memory_key';
      db.exec(`UPDATE ${table} SET logical_key=${key} WHERE logical_key=''`);
    }
    add('memory_evidence', 'speaker', "TEXT NOT NULL DEFAULT 'user'");
    add('memory_evidence', 'source_hash', 'TEXT');
    add('memory_evidence', 'source_scope_key', 'TEXT');
    if (existing && from < 5) {
      // A v4 quote can be checked against an archived speaker, but their original
      // submission hash cannot be reconstructed from a later turn.
      db.exec(`UPDATE memory_evidence AS e SET source_scope_key=(
          SELECT r.scope_key FROM memory_revisions r WHERE r.memory_key=e.memory_key AND r.revision=e.revision)
        WHERE e.status='verified' AND e.source_scope_key IS NULL;
        UPDATE memory_evidence AS e SET status='mismatch' FROM turns AS t
        WHERE e.status='verified' AND t.session_id=e.session_id AND t.turn_id=e.turn_id
          AND (t.scope_key IS NOT e.source_scope_key OR NOT coalesce(length(e.quote),0)
            OR e.speaker NOT IN ('user','assistant')
            OR instr(CASE e.speaker WHEN 'user' THEN t.user_text ELSE t.assistant_text END,e.quote)=0);`);
    }
    add('memory_conflicts', 'evidence_json', "TEXT NOT NULL DEFAULT '[]'");
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS memory_context_key ON memories(scope_key,logical_key)');
    db.exec('CREATE INDEX IF NOT EXISTS history_context ON history_documents(scope_key,event_at)');
    if (existing && from < 3) db.exec('UPDATE memories SET indexed_revision=0');
    if (from < 2) {
      const history = createHistoryStore(db);
      for (const turn of db.prepare('SELECT * FROM turns').iterate()) history.put(turnDocument(turn));
    }
    add('memories', 'fact_slot', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS project_fact_slot ON memories(scope_key,fact_slot,deleted) WHERE fact_slot IS NOT NULL');
    // A v3 database may first be opened without the pack. Keep its one-time
    // reconciliation pending until the owner opts in, even after the schema upgrade.
    const slotIndex = 'publishing_slot_index';
    const setIndex = db.prepare('INSERT OR REPLACE INTO settings(name,value) VALUES(?,?)');
    if (existing && from < 4) setIndex.run(slotIndex, 'pending_v3');
    const state = db.prepare('SELECT value FROM settings WHERE name=?').get(slotIndex)?.value;
    if (pack && state !== 'ready') {
      const update = db.prepare('UPDATE memories SET fact_slot=? WHERE key=?');
      for (const row of db.prepare("SELECT key,text,kind,fact_slot FROM memories WHERE deleted=0 AND (kind='fact' OR fact_slot IS NOT NULL)").all()) {
        const slot = factSlot(row.text, row.kind, pack);
        if (row.fact_slot !== slot) update.run(slot, row.key);
      }
      if (state === 'pending_v3') retireSupersededAliases(db, pack);
      setIndex.run(slotIndex, 'ready');
    }
    db.exec(`CREATE VIEW IF NOT EXISTS recallable_memories AS SELECT m.* FROM memories m WHERE m.deleted=0 AND
      (m.fact_slot IS NULL OR NOT EXISTS (SELECT 1 FROM memories peer WHERE peer.scope_key=m.scope_key AND
        peer.fact_slot=m.fact_slot AND peer.deleted=0 AND peer.key<>m.key)
        OR (m.origin='explicit' AND EXISTS (SELECT 1 FROM memory_revisions r WHERE r.memory_key=m.key
          AND r.revision=m.revision AND r.action='remember') AND NOT EXISTS (SELECT 1 FROM memories peer
          WHERE peer.scope_key=m.scope_key AND peer.fact_slot=m.fact_slot AND peer.deleted=0 AND peer.key<>m.key
            AND peer.event_at>=m.event_at)))`);
    // With no domain pack, ignore saved slot hashes. In both modes quarantine
    // inconsistent automatic claims without erasing the user's audit history.
    db.exec(`CREATE TEMP VIEW recallable_memories AS SELECT m.* FROM main.${pack ? 'recallable_memories' : 'memories'} m
      WHERE m.deleted=0 AND (m.origin<>'dsh-extracted' OR NOT EXISTS (
        SELECT 1 FROM memory_evidence e WHERE e.memory_key=m.key AND e.revision=m.revision AND e.status='mismatch'))`);
    if (backup) db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run('migration_backup', backup);
    if (from < schemaVersion) db.exec(`PRAGMA user_version=${schemaVersion}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { version: schemaVersion, from, upgraded: existing && from < schemaVersion, backup };
}
