import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHistoryStore, turnDocument } from './history-store.mjs';

export const schemaVersion = 3;

export function migrateStore(db, path) {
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
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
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
    add('memory_conflicts', 'evidence_json', "TEXT NOT NULL DEFAULT '[]'");
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS memory_context_key ON memories(scope_key,logical_key)');
    db.exec('CREATE INDEX IF NOT EXISTS history_context ON history_documents(scope_key,event_at)');
    if (existing && from < 3) db.exec('UPDATE memories SET indexed_revision=0');
    if (from < 2) {
      const history = createHistoryStore(db);
      for (const turn of db.prepare('SELECT * FROM turns').iterate()) history.put(turnDocument(turn));
    }
    if (backup) db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run('migration_backup', backup);
    if (from < schemaVersion) db.exec(`PRAGMA user_version=${schemaVersion}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { version: schemaVersion, from, upgraded: existing && from < schemaVersion, backup };
}
