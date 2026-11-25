import { createHash, randomUUID } from 'node:crypto';
import { backup as copySqlite, DatabaseSync } from 'node:sqlite';
import { localDate } from './date.mjs';
import { createHistoryStore, historyId, turnDocument } from './history-store.mjs';
import { migrateStore } from './migrations.mjs';
import { ftsQuery, literalLike, terms } from './text.mjs';
import { memoryMetadata } from '../dsh/memory-contract.mjs';
import { legacyScope, normalizeScope, realScope, scopeKey } from '../dsh/scope.mjs';

export { terms } from './text.mjs';
const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hydrate = row => row && ({ ...row, storageKey: row.storageKey ?? row.key ?? row.memory_key,
  key: row.logical_key || row.key || row.memory_key, scope: JSON.parse(row.context_json || '{"mode":"legacy"}'),
  metadata: memoryMetadata(row.kind, JSON.parse(row.metadata_json || '{}')) });
const publicMemory = raw => { const row = hydrate(raw); return row && ({ key: row.key, text: row.text,
  kind: row.kind, importance: row.importance, scope: row.scope, metadata: row.metadata,
  origin: row.origin, eventAt: row.event_at, date: localDate(row.event_at), updatedAt: row.updated_at ?? row.recorded_at,
  revision: row.revision, deleted: Boolean(row.deleted), sessionId: row.session_id, turnId: row.turn_id,
  ...(row.action ? { action: row.action, restoredFrom: row.restored_from } : {}),
  ...(row.pending_conflicts !== undefined ? { pendingConflicts: row.pending_conflicts } : {}) }); };
const publicEvidence = row => ({ quote: row.quote, status: row.status, speaker: row.speaker ?? 'user',
  sessionId: row.session_id, turnId: row.turn_id, recordedAt: row.recorded_at,
  documentId: row.session_id && row.turn_id ? historyId('turn', row.session_id, row.turn_id) : null });
const publicConflict = row => ({ id: row.id, key: row.logical_key, baseRevision: row.base_revision,
  text: row.text, kind: row.kind, importance: row.importance, origin: row.origin,
  scope: JSON.parse(row.context_json), metadata: memoryMetadata(row.kind, JSON.parse(row.metadata_json)),
  eventAt: row.event_at, recordedAt: row.recorded_at, sessionId: row.session_id,
  turnId: row.turn_id, evidence: row.evidence, evidenceSources: JSON.parse(row.evidence_json),
  evidenceStatus: row.evidence_status, status: row.status });

export function openStore(path) {
  const db = new DatabaseSync(path);
  let migration;
  try { migration = migrateStore(db, path); } catch (err) { db.close(); throw err; }
  const history = createHistoryStore(db);
  const evidenceView = row => {
    const value = publicEvidence(row), document = value.documentId && history.get(value.documentId);
    return { ...value, documentId: document ? value.documentId : null,
      sourceScope: document ? JSON.parse(document.context_json) : null };
  };
  db.prepare('INSERT OR IGNORE INTO settings VALUES(?,?)').run('store_id', randomUUID());
  const setting = db.prepare('SELECT value FROM settings WHERE name=?');
  const setSetting = db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
  const profileRows = db.prepare("SELECT value FROM settings WHERE name LIKE 'roleplay-profile:%'");
  const readSetting = name => JSON.parse(setting.get(name)?.value ?? 'null');
  const writeSetting = (name, value) => setSetting.run(name, JSON.stringify(value));
  const readonly = db.prepare('SELECT * FROM memories WHERE logical_key=? AND scope_key=?');
  const read = (key, scope = realScope) => hydrate(readonly.get(key, scopeKey(scope)));
  const byId = db.prepare('SELECT * FROM memories WHERE id=? AND deleted=0');
  const requests = db.prepare('SELECT * FROM requests WHERE id=?');
  const saveRequest = db.prepare('INSERT INTO requests VALUES(?,?,?)');
  const removeKeywords = db.prepare('DELETE FROM keywords WHERE memory_key=?');
  const addKeywords = db.prepare('INSERT INTO keywords VALUES(?,?)');
  const replaceMemory = db.prepare(`INSERT INTO memories
    (key,id,text,kind,importance,origin,event_at,updated_at,session_id,turn_id,revision,scope_key,context_json,logical_key,metadata_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
    text=excluded.text,kind=excluded.kind,importance=excluded.importance,origin=excluded.origin,
    event_at=excluded.event_at,updated_at=excluded.updated_at,session_id=excluded.session_id,
    turn_id=excluded.turn_id,revision=excluded.revision,metadata_json=excluded.metadata_json,deleted=0`);
  const insertRevision = db.prepare(`INSERT INTO memory_revisions
    (memory_key,revision,text,kind,importance,origin,event_at,recorded_at,session_id,turn_id,deleted,action,restored_from,scope_key,context_json,logical_key,metadata_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertEvidence = db.prepare(`INSERT OR IGNORE INTO memory_evidence
    (id,memory_key,revision,quote,status,session_id,turn_id,recorded_at,speaker) VALUES(?,?,?,?,?,?,?,?,?)`);
  const readEvidence = db.prepare('SELECT * FROM memory_evidence WHERE memory_key=? AND revision=? ORDER BY recorded_at DESC,id');
  const indexedContent = db.prepare(`SELECT EXISTS(SELECT 1 FROM memories WHERE indexed_revision>0 AND deleted=0)
    OR EXISTS(SELECT 1 FROM archive_vector_pages WHERE chunks>0) AS present`);
  const pendingRows = db.prepare('SELECT * FROM memories WHERE indexed_revision<revision ORDER BY updated_at,key LIMIT 16');
  const pendingCount = db.prepare('SELECT count(*) AS count FROM memories WHERE indexed_revision<revision');
  const indexed = db.prepare('UPDATE memories SET indexed_revision=? WHERE id=? AND revision=?');
  const readTurn = db.prepare('SELECT * FROM turns WHERE session_id=? AND turn_id=?');
  const readConflict = db.prepare('SELECT * FROM memory_conflicts WHERE id=? AND scope_key=?');
  const register = scope => db.prepare('INSERT OR IGNORE INTO memory_contexts VALUES(?,?)').run(scopeKey(scope), JSON.stringify(scope));
  register(realScope); register(legacyScope);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function storageKey(key, scope) {
    if (scopeKey(scope) === 'real' && !db.prepare('SELECT 1 FROM memories WHERE key=?').get(key)) return key;
    let salt = 0, candidate;
    do { candidate = `@context:${digest([scopeKey(scope), key, salt++])}`; }
    while (db.prepare('SELECT 1 FROM memories WHERE key=?').get(candidate));
    return candidate;
  }
  function applyRequest(type, input, fn) {
    const scope = normalizeScope(input.scope ?? realScope, { allowLegacy: true });
    const { origin, scope: omitted, ...withoutScope } = input;
    const content = { ...withoutScope, ...(origin && origin !== 'explicit' ? { origin } : {}),
      ...(scope.mode !== 'real' ? { scope } : {}) };
    // Preserve the pre-v3 field order for old real-mode idempotency receipts.
    const original = { ...input }; delete original.scope;
    if (origin === 'explicit') delete original.origin;
    const fingerprint = digest([type, scope.mode === 'real' ? original : content]);
    const requestId = scope.mode === 'real' ? input.requestId : `@context:${digest([scopeKey(scope), input.requestId])}`;
    return transaction(() => {
      const receipt = requests.get(requestId);
      if (receipt) return receipt.fingerprint === fingerprint ? JSON.parse(receipt.response) : { conflict: true };
      register(scope);
      const result = fn(input.key ? read(input.key, scope) : null, scope);
      saveRequest.run(requestId, fingerprint, JSON.stringify(result));
      return result;
    });
  }
  function evidenceFor(input, key, revision, recordedAt) {
    const list = Array.isArray(input.evidence) ? input.evidence : [input.evidence ?? {}];
    for (const source of list) {
      const status = source.status ?? (input.origin === 'dsh-extracted' ? 'unavailable' : 'confirmed');
      const quote = source.quote ?? null, speaker = source.speaker ?? 'user';
      const sessionId = input.sessionId ?? null, turnId = input.turnId ?? null;
      const id = digest([key, revision, quote, status, sessionId, turnId, speaker]);
      insertEvidence.run(id, key, revision, quote, status, sessionId, turnId, recordedAt, speaker);
    }
  }
  function commitMemory(input, previous, { action = 'remember', restoredFrom = null, evidence = null } = {}) {
    const { key, text, kind, importance, origin = 'explicit', eventAt, sessionId = null, turnId = null } = input;
    const scope = normalizeScope(input.scope ?? realScope), context = JSON.stringify(scope), sk = scopeKey(scope);
    const metadata = JSON.stringify(memoryMetadata(kind, input.metadata ?? (previous?.kind === kind ? previous.metadata : undefined)));
    const physical = previous?.storageKey ?? storageKey(key, scope);
    const now = new Date().toISOString(), revision = (previous?.revision || 0) + 1;
    replaceMemory.run(physical, previous?.id || randomUUID(), text, kind, importance, origin,
      eventAt || now, now, sessionId, turnId, revision, sk, context, key, metadata);
    insertRevision.run(physical, revision, text, kind, importance, origin, eventAt || now, now,
      sessionId, turnId, 0, action, restoredFrom, sk, context, key, metadata);
    if (evidence?.length) for (const source of evidence) evidenceFor({ evidence: source,
      sessionId: source.session_id, turnId: source.turn_id }, physical, revision, now);
    else evidenceFor(input, physical, revision, now);
    removeKeywords.run(physical); addKeywords.run(physical, terms(text).join(' '));
    db.prepare("UPDATE memory_conflicts SET status='stale',resolved_at=? WHERE memory_key=? AND status='pending'").run(now, physical);
    return { key, revision, changed: true };
  }
  function makeConflict(input, previous, scope) {
    const metadata = JSON.stringify(memoryMetadata(input.kind, input.metadata ?? (previous.kind === input.kind ? previous.metadata : undefined)));
    const existing = db.prepare(`SELECT id FROM memory_conflicts
      WHERE memory_key=? AND base_revision=? AND text=? AND metadata_json=? AND status='pending' LIMIT 1`)
      .get(previous.storageKey, previous.revision, input.text, metadata);
    const id = existing?.id || randomUUID();
    const evidence = Array.isArray(input.evidence) ? input.evidence : input.evidence ? [input.evidence] : [];
    if (!existing) db.prepare(`INSERT INTO memory_conflicts
      (id,memory_key,base_revision,text,kind,importance,origin,event_at,recorded_at,session_id,turn_id,evidence,evidence_status,scope_key,context_json,logical_key,metadata_json,evidence_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, previous.storageKey, previous.revision, input.text, input.kind,
      input.importance, input.origin, input.eventAt, new Date().toISOString(), input.sessionId, input.turnId,
      evidence[0]?.quote ?? null, evidence[0]?.status ?? 'unavailable', scopeKey(scope), JSON.stringify(scope), input.key, metadata, JSON.stringify(evidence));
    return { key: input.key, revision: previous.revision, changed: false, pendingConflict: id };
  }

  return {
    id: setting.get('store_id').value, migration, history,
    close: () => db.close(), hasIndex: () => Boolean(setting.get('index')),
    contexts: () => db.prepare('SELECT context_json FROM memory_contexts').all().map(row => JSON.parse(row.context_json)),
    ensureScope: register,
    sessionScope(sessionId, initial = realScope) {
      const saved = db.prepare('SELECT context_json FROM session_contexts WHERE session_id=?').get(sessionId);
      if (saved) return normalizeScope(JSON.parse(saved.context_json));
      const scope = normalizeScope(initial);
      db.prepare('INSERT INTO session_contexts VALUES(?,?)').run(sessionId, JSON.stringify(scope)); register(scope);
      return scope;
    },
    setSessionScope(sessionId, value) {
      const scope = normalizeScope(value);
      db.prepare('INSERT OR REPLACE INTO session_contexts VALUES(?,?)').run(sessionId, JSON.stringify(scope)); register(scope);
      return scope;
    },
    roleplayProfiles() {
      return profileRows.all().map(({ value }) => {
        const { id, name } = JSON.parse(value);
        return { id, name };
      }).sort((a, b) => a.name.localeCompare(b.name));
    },
    roleplayProfile(id) { return readSetting(`roleplay-profile:${id}`); },
    saveRoleplayProfile(id, value) {
      const profile = { ...value, id, revision: randomUUID() };
      writeSetting(`roleplay-profile:${id}`, profile);
      return profile;
    },
    roleplaySelection(sessionId) { return readSetting(`roleplay-selection:${sessionId}`); },
    roleplayNames(scope) { return readSetting(`roleplay-names:${scopeKey(scope)}`); },
    selectRoleplay(sessionId, scope, names) {
      if (names) writeSetting(`roleplay-names:${scopeKey(scope)}`, names);
      const current = this.roleplaySelection(sessionId);
      if (current && scopeKey(current.scope) === scopeKey(scope)) return current;
      const selection = { scope, generation: randomUUID() };
      writeSetting(`roleplay-selection:${sessionId}`, selection);
      return selection;
    },
    appliedRoleplayRevision(sessionId) { return readSetting(`roleplay-applied:${sessionId}`); },
    applyRoleplayScope(sessionId, scope, { generation, revision = null, clearSelection = false }) {
      return transaction(() => {
        if ((this.roleplaySelection(sessionId)?.generation ?? null) !== generation) return null;
        if (scope.characterId && this.roleplayProfile(scope.characterId)?.revision !== revision) return null;
        this.setSessionScope(sessionId, scope);
        writeSetting(`roleplay-applied:${sessionId}`, revision);
        if (clearSelection) writeSetting(`roleplay-selection:${sessionId}`, null);
        return scope;
      });
    },
    async snapshot(destination) {
      await copySqlite(db, destination);
      const saved = new DatabaseSync(destination);
      try { saved.exec('PRAGMA journal_mode=DELETE');
        if (saved.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('SQLite 备份校验失败');
      } finally { saved.close(); }
    },
    remember(input) {
      return applyRequest('remember', input, (previous, scope) => {
        const { key, text, kind, importance, origin = 'explicit', eventAt } = input;
        if (origin === 'dsh-extracted' && (previous?.deleted || read(key, legacyScope)?.deleted)) return { key, revision: previous?.revision ?? read(key, legacyScope).revision, changed: false };
        if (scope.mode === 'legacy') return { precondition: true };
        if (input.expectedRevision !== undefined && input.expectedRevision !== (previous?.revision ?? 0)) return { precondition: true };
        const metadata = JSON.stringify(memoryMetadata(kind, input.metadata ?? (previous?.kind === kind ? previous.metadata : undefined)));
        if (origin === 'dsh-extracted') {
          if (previous?.deleted || (previous && previous.event_at > eventAt)) return { key, revision: previous.revision, changed: false };
          if (previous?.origin === 'explicit') {
            if (previous.text !== text || previous.kind !== kind || JSON.stringify(previous.metadata) !== metadata) return makeConflict(input, previous, scope);
            if (input.evidence) evidenceFor(input, previous.storageKey, previous.revision, new Date().toISOString());
            return { key, revision: previous.revision, changed: false };
          }
          if (kind !== 'event') {
            const duplicate = db.prepare('SELECT logical_key AS key,revision FROM memories WHERE scope_key=? AND text=? AND kind=? AND metadata_json=? AND logical_key<>? AND deleted=0 LIMIT 1')
              .get(scopeKey(scope), text, kind, metadata, key);
            if (duplicate) return { ...duplicate, changed: false };
          }
        }
        const same = previous && !previous.deleted && previous.text === text && previous.kind === kind
          && previous.importance === importance && JSON.stringify(previous.metadata) === metadata
          && (previous.origin === origin || origin === 'dsh-extracted')
          && (origin === 'dsh-extracted' || !eventAt || previous.event_at === eventAt);
        if (same) {
          if (input.evidence) evidenceFor(input, previous.storageKey, previous.revision, new Date().toISOString());
          return { key, revision: previous.revision, changed: false };
        }
        return commitMemory({ ...input, scope }, previous);
      });
    },
    forget(input) {
      return applyRequest('forget', input, (previous, scope) => {
        if (input.expectedRevision !== undefined && input.expectedRevision !== previous?.revision) return { precondition: true };
        if (!previous || previous.deleted) return { key: input.key, changed: false };
        const now = new Date().toISOString(), revision = previous.revision + 1, key = previous.storageKey;
        db.prepare(`UPDATE memories SET deleted=1,text='',session_id=NULL,turn_id=NULL,updated_at=?,revision=? WHERE key=?`).run(now, revision, key);
        db.prepare("UPDATE memory_revisions SET text='',session_id=NULL,turn_id=NULL,deleted=1 WHERE memory_key=?").run(key);
        db.prepare('DELETE FROM memory_evidence WHERE memory_key=?').run(key);
        db.prepare("UPDATE memory_conflicts SET text='',evidence=NULL,evidence_json='[]',session_id=NULL,turn_id=NULL,status='forgotten',resolved_at=? WHERE memory_key=?").run(now, key);
        insertRevision.run(key, revision, '', previous.kind, previous.importance, previous.origin, previous.event_at, now,
          null, null, 1, 'forget', null, scopeKey(scope), JSON.stringify(scope), input.key, previous.metadata_json);
        removeKeywords.run(key);
        return { key: input.key, revision, changed: true };
      });
    },
    restore(input) {
      return applyRequest('restore', input, (previous, scope) => {
        if (!previous || previous.deleted || scope.mode === 'legacy') return { missing: true };
        if (previous.revision !== input.expectedRevision) return { precondition: true };
        const old = hydrate(db.prepare('SELECT * FROM memory_revisions WHERE memory_key=? AND revision=?').get(previous.storageKey, input.revision));
        if (!old || old.deleted) return { missing: true };
        return commitMemory({ key: input.key, text: old.text, kind: old.kind, importance: old.importance,
          origin: 'explicit', eventAt: old.event_at, sessionId: old.session_id, turnId: old.turn_id, scope, metadata: old.metadata }, previous,
        { action: 'restore', restoredFrom: old.revision, evidence: readEvidence.all(previous.storageKey, old.revision) });
      });
    },
    resolveConflict(input) {
      return applyRequest('resolve-conflict', input, (_ignored, scope) => {
        const candidate = readConflict.get(input.conflictId, scopeKey(scope));
        if (!candidate) return { missing: true };
        if (candidate.status !== 'pending' || scope.mode === 'legacy') return { precondition: true };
        const current = read(candidate.logical_key, scope);
        if (!current || current.deleted || current.revision !== input.expectedRevision || candidate.base_revision !== current.revision) return { precondition: true };
        let result = { key: current.key, revision: current.revision, changed: false };
        if (input.resolution === 'accept') {
          const sources = JSON.parse(candidate.evidence_json);
          result = commitMemory({ key: current.key, text: candidate.text, kind: candidate.kind,
            importance: candidate.importance, origin: 'explicit', eventAt: candidate.event_at,
            sessionId: candidate.session_id, turnId: candidate.turn_id, scope, metadata: JSON.parse(candidate.metadata_json),
            evidence: sources.length ? sources : { quote: candidate.evidence, status: candidate.evidence_status } }, current, { action: 'conflict_accept' });
        }
        db.prepare('UPDATE memory_conflicts SET status=?,resolved_at=? WHERE id=?').run(input.resolution === 'accept' ? 'accepted' : 'rejected', new Date().toISOString(), candidate.id);
        return { ...result, conflictId: candidate.id, resolution: input.resolution };
      });
    },
    classify(input) {
      return applyRequest('classify', { ...input, scope: legacyScope }, previous => {
        if (!previous || previous.deleted) return { missing: true };
        if (previous.revision !== input.expectedRevision) return { precondition: true };
        const scope = normalizeScope(input.targetScope);
        if (read(input.key, scope)) return { precondition: true };
        register(scope);
        const physical = storageKey(input.key, scope);
        db.prepare('UPDATE memories SET key=?,scope_key=?,context_json=?,indexed_revision=0 WHERE key=?')
          .run(physical, scopeKey(scope), JSON.stringify(scope), previous.storageKey);
        for (const table of ['memory_revisions', 'memory_evidence', 'memory_conflicts', 'keywords'])
          db.prepare(`UPDATE ${table} SET memory_key=? WHERE memory_key=?`).run(physical, previous.storageKey);
        return { ...commitMemory({ key: input.key, text: previous.text, kind: previous.kind, importance: previous.importance,
          origin: 'explicit', eventAt: previous.event_at, sessionId: previous.session_id, turnId: previous.turn_id,
          metadata: previous.metadata, scope }, { ...previous, storageKey: physical }, { action: 'classify',
            evidence: readEvidence.all(physical, previous.revision) }), scope };
      });
    },
    list({ query = '', kind = null, status = 'active', offset = 0, limit = 25, scope = realScope } = {}) {
      const conditions = ['m.scope_key=?'], args = [scopeKey(scope)];
      if (status !== 'all') conditions.push(status === 'deleted' ? 'm.deleted=1' : 'm.deleted=0');
      if (kind) { conditions.push('m.kind=?'); args.push(kind); }
      if (status === 'conflicts') conditions.push("EXISTS(SELECT 1 FROM memory_conflicts c WHERE c.memory_key=m.key AND c.status='pending')");
      if (query) { conditions.push("(m.text LIKE ? ESCAPE '\\' OR m.logical_key LIKE ? ESCAPE '\\')"); args.push(literalLike(query), literalLike(query)); }
      const where = conditions.join(' AND '), total = db.prepare(`SELECT count(*) AS n FROM memories m WHERE ${where}`).get(...args).n;
      const rows = db.prepare(`SELECT m.*,(SELECT count(*) FROM memory_conflicts c WHERE c.memory_key=m.key AND c.status='pending') AS pending_conflicts
        FROM memories m WHERE ${where} ORDER BY m.updated_at DESC,m.key LIMIT ? OFFSET ?`).all(...args, limit, offset);
      return { items: rows.map(publicMemory), total, offset, nextOffset: offset + rows.length < total ? offset + rows.length : null };
    },
    detail(key, { offset = 0, limit = 20, scope = realScope } = {}) {
      const current = read(key, scope);
      if (!current) return null;
      const versions = db.prepare('SELECT * FROM memory_revisions WHERE memory_key=? ORDER BY revision DESC LIMIT ? OFFSET ?').all(current.storageKey, limit, offset);
      const total = db.prepare('SELECT count(*) AS n FROM memory_revisions WHERE memory_key=?').get(current.storageKey).n;
      return { current: publicMemory(current), versions: versions.map(row => ({ ...publicMemory(row), evidence: readEvidence.all(current.storageKey, row.revision).map(evidenceView) })),
        conflicts: db.prepare('SELECT * FROM memory_conflicts WHERE memory_key=? ORDER BY recorded_at DESC,id LIMIT 50').all(current.storageKey).map(publicConflict),
        versionTotal: total, offset, nextOffset: offset + versions.length < total ? offset + versions.length : null,
        legacyHistoryIncomplete: Boolean(db.prepare("SELECT 1 FROM memory_revisions WHERE memory_key=? AND action='legacy' AND revision>1").get(current.storageKey)) };
    },
    evidence(row) {
      const current = read(row.key, row.scope);
      return current ? readEvidence.all(current.storageKey, row.revision).slice(0, 4).map(evidenceView) : [];
    },
    stats(scope = realScope) { return { schemaVersion: migration.version,
      ...db.prepare('SELECT count(*) AS total,coalesce(sum(deleted=0),0) AS active,coalesce(sum(deleted=1),0) AS deleted FROM memories WHERE scope_key=?').get(scopeKey(scope)),
      unclassified: db.prepare("SELECT count(*) AS n FROM memories WHERE scope_key='legacy' AND deleted=0").get().n,
      pendingConflicts: db.prepare("SELECT count(*) AS n FROM memory_conflicts WHERE status='pending' AND scope_key=?").get(scopeKey(scope)).n }; },
    recordRecall(trace) {
      const value = { ...trace, id: randomUUID(), createdAt: new Date().toISOString() };
      transaction(() => { db.prepare('INSERT INTO recall_traces VALUES(?,?,?)').run(value.id, value.createdAt, JSON.stringify(value));
        db.exec('DELETE FROM recall_traces WHERE rowid NOT IN(SELECT rowid FROM recall_traces ORDER BY rowid DESC LIMIT 50)'); });
      return value;
    },
    traces: (scope = realScope) => db.prepare('SELECT data FROM recall_traces ORDER BY rowid DESC LIMIT 50').all().map(row => JSON.parse(row.data))
      .filter(trace => scopeKey(trace.scope ?? legacyScope) === scopeKey(scope)),
    saveTurn({ sessionId, turnId, user, assistant, eventAt, userTruncated = false, assistantTruncated = false, scope = realScope }) {
      return transaction(() => {
        register(scope);
        const result = db.prepare(`INSERT OR IGNORE INTO turns
          (session_id,turn_id,user_text,assistant_text,event_at,user_truncated,assistant_truncated,scope_key,context_json) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(sessionId, turnId, user, assistant, eventAt || new Date().toISOString(), Number(userTruncated), Number(assistantTruncated), scopeKey(scope), JSON.stringify(scope));
        const saved = readTurn.get(sessionId, turnId);
        if (!result.changes && (saved.user_text !== user || saved.assistant_text !== assistant || saved.scope_key !== scopeKey(scope))) return { conflict: true };
        history.put(turnDocument(saved)); return { created: Boolean(result.changes) };
      });
    },
    getTurn(sessionId, turnId, scope) { const row = readTurn.get(sessionId, turnId);
      return row && (!scope || row.scope_key === scopeKey(scope)) ? row : undefined; },
    uniqueWord(word, scope) {
      // No reindex of older stores. Two substring hits are already ambiguous.
      const hits = db.prepare('SELECT * FROM memories WHERE scope_key=? AND deleted=0 AND instr(text,?)>0 LIMIT 2')
        .all(scopeKey(scope), word);
      if (hits.length !== 1) return [];
      for (const part of chineseWords.segment(hits[0].text)) {
        if (part.isWordLike && part.segment === word) return [hydrate(hits[0])];
      }
      return [];
    },
    keywords(queryTerms, scope = realScope, limit = 24) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 96) throw new Error('keyword limit must be 1–96');
      const query = ftsQuery(queryTerms);
      return query ? db.prepare(`SELECT m.* FROM keywords k JOIN memories m ON m.key=k.memory_key
        WHERE keywords MATCH ? AND m.deleted=0 AND m.scope_key=? ORDER BY bm25(keywords),m.updated_at DESC,m.key LIMIT ?`).all(query, scopeKey(scope), limit).map(hydrate) : [];
    },
    threads: (scope = realScope) => db.prepare("SELECT * FROM memories WHERE kind='open_thread' AND deleted=0 AND scope_key=? AND coalesce(json_extract(metadata_json,'$.status'),'confirmed')!='completed' ORDER BY importance DESC,event_at DESC,key LIMIT 3").all(scopeKey(scope)).map(hydrate),
    currentById(id, scope) { const row = byId.get(id); return row && (!scope || row.scope_key === scopeKey(scope)) ? hydrate(row) : null; },
    pending: () => pendingRows.all().map(hydrate), pendingCount: () => pendingCount.get().count,
    indexed: row => indexed.run(row.revision, row.id, row.revision),
    embeddingIdentity: key => readSetting('embedding-identity-v1:' + key),
    saveEmbeddingIdentity: (key, record) => writeSetting('embedding-identity-v1:' + key, record),
    indexProfile() { return readSetting('index-profile'); },
    hasIndexedContent() { return Boolean(indexedContent.get().present); },
    indexFingerprint() { return setting.get('index')?.value; },
    useIndex(fingerprint, empty, profile, hadIndexedContent) {
      return transaction(() => {
        const previous = setting.get('index')?.value;
        const changed = previous && previous !== fingerprint;
        let from = readSetting('index-profile')?.from ?? null;
        if (changed && !from && (hadIndexedContent || indexedContent.get().present)) {
          // Older stores have a fingerprint but no recoverable model name or dimension.
          from = readSetting('index-profile')?.active ?? {};
        }
        if (empty || previous !== fingerprint) {
          db.exec('UPDATE memories SET indexed_revision=0');
          setSetting.run('index', fingerprint);
        }
        const record = { active: profile, from };
        writeSetting('index-profile', record);
        return record;
      });
    },
    finishIndexRebuild(profile) {
      const record = { active: profile, from: null };
      writeSetting('index-profile', record);
      return record;
    },
  };
}
