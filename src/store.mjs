import { publishingPack } from '../dsh/domain-packs.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { backup as copySqlite, DatabaseSync } from 'node:sqlite';
import { localDate, systemTimeZone } from './date.mjs';
import { budgetBounds, BudgetError, defaultBudgets, normalizeBudget } from './config.mjs';
import { createHistoryStore, historyId, turnDocument } from './history-store.mjs';
import { openQueryLexicons } from './query-lexicon-store.mjs';
import { openProjectPages } from './project-pages.mjs';
import { factSlot, migrateStore } from './migrations.mjs';
import { ftsQuery, literalLike, terms } from './text.mjs';
import { conflictingDecisionEvidence, reviewNamedClaim, workTitles, memoryMetadata, pendingDecisions, unsupportedDenial, userAssertions } from '../dsh/memory-contract.mjs';
import { legacyScope, normalizeScope, realScope, scopeKey } from '../dsh/scope.mjs';

export { terms } from './text.mjs';
const chineseWords = new Intl.Segmenter('zh', { granularity: 'word' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sourceHash = text => createHash('sha256').update(text).digest('hex');

// Only compare the speaker that supplied this quote. A different turn may
// contain the same words in a question, a negation, or another scope.
function matchesTurn(source, sk, turn) {
  if (!turn || source.status !== 'verified') return true;
  const speaker = source.speaker ?? 'user';
  if (speaker !== 'user' && speaker !== 'assistant') return false;
  const text = speaker === 'user' ? turn.user_text : turn.assistant_text;
  const hash = source.sourceHash ?? source.source_hash;
  return sk === turn.scope_key && Boolean(source.quote) && text.includes(source.quote)
    && (hash == null || sourceHash(text) === hash);
}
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
const publicConflict = (row, sources) => ({ id: row.id, key: row.logical_key, baseRevision: row.base_revision,
  text: row.text, kind: row.kind, importance: row.importance, origin: row.origin,
  scope: JSON.parse(row.context_json), metadata: memoryMetadata(row.kind, JSON.parse(row.metadata_json)),
  eventAt: row.event_at, recordedAt: row.recorded_at, sessionId: row.session_id,
  turnId: row.turn_id, evidence: row.evidence,
  evidenceSources: sources.map(({ speaker = 'user', quote, status }) => ({ speaker, quote, status })),
  evidenceStatus: sources.some(e => e.status === 'mismatch') ? 'mismatch' : row.evidence_status, status: row.status });

import { openSessionVolumes } from './session-volumes.mjs';
import { openSourcePointers } from './source-pointers.mjs';

export function openStore(path, options = {}) {
  const pack = publishingPack(options.publishingCompat);
  const db = new DatabaseSync(path);
  let migration;
  try { migration = migrateStore(db, path, pack); } catch (err) { db.close(); throw err; }
  const history = createHistoryStore(db);
  let pointers;
  try { pointers = openSourcePointers(db); } catch (error) { db.close(); throw error; }
  const evidenceView = row => {
    const value = publicEvidence(row);
    const document = value.status === 'verified' && value.documentId && history.metadata(value.documentId);
    return { ...value, documentId: document ? value.documentId : null,
      ...(value.status === 'verified' && { sourceCheck: !document ? 'submitted' : row.source_hash ? 'archived' : 'quote_only' }),
      sourceScope: document ? JSON.parse(document.context_json) : null };
  };
  db.prepare('INSERT OR IGNORE INTO settings VALUES(?,?)').run('store_id', randomUUID());
  const setting = db.prepare('SELECT value FROM settings WHERE name=?');
  const setSetting = db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
  const profileRows = db.prepare("SELECT value FROM settings WHERE name LIKE 'roleplay-profile:%'");
  const readSetting = name => JSON.parse(setting.get(name)?.value ?? 'null');
  const writeSetting = (name, value) => setSetting.run(name, JSON.stringify(value));
  const budgetKey = 'recall-budget-v1';
  function recallBudget() {
    const saved = readSetting(budgetKey);
    return {
      real: normalizeBudget(saved?.real, 'real'), roleplay: normalizeBudget(saved?.roleplay, 'roleplay'),
      defaults: defaultBudgets, bounds: budgetBounds,
      customized: { real: Boolean(saved?.real), roleplay: Boolean(saved?.roleplay) },
    };
  }
  const readonly = db.prepare('SELECT * FROM memories WHERE logical_key=? AND scope_key=?');
  const read = (key, scope = realScope) => hydrate(readonly.get(key, scopeKey(scope)));
  const sameSlot = db.prepare('SELECT * FROM memories WHERE scope_key=? AND fact_slot=? ORDER BY deleted,revision DESC LIMIT 2');
  // An old forgotten row may have an empty body. The hashed slot remains a
  // tombstone so changing the model's key cannot bring that fact back.
  function decisionTarget(input, scope, direct) {
    if (!pack) return { row: direct };
    const slot = factSlot(input.text, input.kind, pack);
    if (!slot) return direct?.fact_slot && input.origin === 'dsh-extracted'
      ? { error: { ambiguousDecision: true } } : { row: direct };
    if (direct && direct.fact_slot && direct.fact_slot !== slot) return { error: { objectMismatch: true } };
    const peers = sameSlot.all(scopeKey(scope), slot);
    if (peers.length > 1 && !peers[1].deleted) return { error: { ambiguousDecision: true } };
    const row = peers.length ? hydrate(peers[0]) : direct;
    if (row && direct && row.storageKey !== direct.storageKey && !direct.deleted) return { error: { precondition: true } };
    return { row };
  }
  const byId = db.prepare('SELECT * FROM recallable_memories WHERE id=?');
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
    (id,memory_key,revision,quote,status,session_id,turn_id,recorded_at,speaker,source_hash,source_scope_key)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const turnEvidence = db.prepare(`SELECT id,speaker,quote,status,source_scope_key,source_hash FROM memory_evidence
    WHERE session_id=? AND turn_id=? AND status='verified'`);
  const markMismatch = db.prepare("UPDATE memory_evidence SET status='mismatch' WHERE id=?");
  const readEvidence = db.prepare('SELECT * FROM memory_evidence WHERE memory_key=? AND revision=? ORDER BY recorded_at DESC,id');
  const indexedContent = db.prepare(`SELECT EXISTS(SELECT 1 FROM memories WHERE indexed_revision>0 AND deleted=0)
    OR EXISTS(SELECT 1 FROM archive_vector_pages WHERE chunks>0) AS present`);
  const pendingRows = db.prepare('SELECT * FROM memories WHERE indexed_revision<revision ORDER BY updated_at,key LIMIT 16');
  const pendingCount = db.prepare('SELECT count(*) AS count FROM memories WHERE indexed_revision<revision');
  const indexed = db.prepare('UPDATE memories SET indexed_revision=? WHERE id=? AND revision=?');
  const readTurn = db.prepare('SELECT * FROM turns WHERE session_id=? AND turn_id=?');
  function conflictEvidence(row, turn) {
    const sources = JSON.parse(row.evidence_json);
    if (!sources.length && row.evidence) sources.push({ speaker: 'user', quote: row.evidence, status: row.evidence_status });
    return sources.map(e => matchesTurn(e, row.scope_key, turn) ? e : { ...e, status: 'mismatch' });
  }
  // Resolve positions only for the management detail, never by guessing the
  // first occurrence of a repeated quote or reading raw turns during recall.
  function detailEvidence(row) {
    const value = evidenceView(row);
    if (!value.documentId) return value;
    const turn = readTurn.get(row.session_id, row.turn_id);
    if (!turn || !matchesTurn(row, row.source_scope_key, turn)) {
      return { ...publicEvidence(row), status: 'mismatch', documentId: null, sourceScope: null };
    }
    const text = row.speaker === 'assistant' ? turn.assistant_text : turn.user_text;
    const start = text.indexOf(row.quote);
    return { ...value, quoteRange: start === text.lastIndexOf(row.quote) ? [start, start + row.quote.length] : null };
  }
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
    const { origin, scope: omitted, reviewSource, ...withoutScope } = input;
    const content = { ...withoutScope, ...(origin && origin !== 'explicit' ? { origin } : {}),
      ...(scope.mode !== 'real' ? { scope } : {}) };
    // Preserve the pre-v3 field order for old real-mode idempotency receipts.
    const original = { ...input }; delete original.scope; delete original.reviewSource;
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
    const sessionId = input.sessionId ?? null, turnId = input.turnId ?? null;
    const turn = sessionId && turnId && readTurn.get(sessionId, turnId);
    for (const source of list) {
      const sk = source.source_scope_key ?? scopeKey(input.scope ?? realScope);
      const status = !matchesTurn(source, sk, turn) ? 'mismatch'
        : source.status ?? (input.origin === 'dsh-extracted' ? 'unavailable' : 'confirmed');
      const quote = source.quote ?? null, speaker = source.speaker ?? 'user';
      const id = digest([key, revision, quote, status, sessionId, turnId, speaker]);
      insertEvidence.run(id, key, revision, quote, status, sessionId, turnId, recordedAt, speaker,
        source.sourceHash ?? source.source_hash ?? null, sk);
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
    if (pack) db.prepare('UPDATE memories SET fact_slot=? WHERE key=?').run(factSlot(text, kind, pack), physical);
    else db.exec("DELETE FROM settings WHERE name='publishing_slot_index' AND value='ready'");
    insertRevision.run(physical, revision, text, kind, importance, origin, eventAt || now, now,
      sessionId, turnId, 0, action, restoredFrom, sk, context, key, metadata);
    if (evidence?.length) for (const source of evidence) evidenceFor({ evidence: source, scope,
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

  const lastAction = db.prepare('SELECT action FROM memory_revisions WHERE memory_key=? AND revision=?');
  const versionAt = db.prepare('SELECT * FROM memory_revisions WHERE memory_key=? AND revision=?');
  const traceAt = db.prepare('SELECT data FROM recall_traces WHERE id=?');
  const proofAt = db.prepare('SELECT * FROM memory_evidence WHERE id=? AND memory_key=? AND revision=?');
  function detachSelection(entry) {
    delete entry.evidenceIds;
    delete entry.evidenceTruncated;
    delete entry.evidenceIncomplete;
    entry.forgotten = true;
  }
  function detachRecalls(key, scope) {
    // The history is bounded to 50 records per pool. Do this in the same
    // transaction as erasing the revisions, before the key can be reused.
    const update = db.prepare('UPDATE recall_traces SET data=? WHERE id=?');
    for (const row of db.prepare('SELECT id,data FROM recall_traces').all()) {
      const trace = JSON.parse(row.data);
      if (scopeKey(trace.scope ?? legacyScope) !== scopeKey(scope)) continue;
      const selected = trace.candidates.find(entry => entry.selected && entry.key === key);
      if (!selected) continue;
      detachSelection(selected);
      update.run(JSON.stringify(trace), row.id);
    }
  }
  const retraction = row => row?.deleted && lastAction.get(row.storageKey, row.revision)?.action;
  const recoverable = row => ['manual_retracted', 'evidence_retracted'].includes(retraction(row));
  function undoableVersion(row) {
    if (!row || row.deleted) return null;
    let version = versionAt.get(row.storageKey, row.revision);
    if (version?.action === 'manual_undo') version = versionAt.get(row.storageKey, version.restored_from);
    if (version?.action === 'restore' && lastAction.get(row.storageKey, version.revision - 1)?.action === 'manual_retracted') {
      return { ...version, action: 'manual_add' };
    }
    return ['manual_add', 'manual_correct'].includes(version?.action) ? version : null;
  }

  // Retain originals and evidence. A new revision invalidates existing vector hits
  // immediately, and the regular index worker removes their points.
  const reviewVersion = pack ? 'review-real-extractions-v3' : 'review-real-extractions-core-v3';
  const reviewComplete = () => readSetting('review-real-extractions-v2')
    && (readSetting('review-real-extractions-v3') || readSetting(reviewVersion));
  if (!reviewComplete()) transaction(() => {
    if (reviewComplete()) return;
    const rows = db.prepare("SELECT rowid AS cursor,* FROM memories WHERE rowid>? AND scope_key='real' AND origin='dsh-extracted' AND deleted=0 ORDER BY rowid LIMIT 200");
    function* oldRows() {
      let cursor = 0;
      for (;;) {
        const batch = rows.all(cursor);
        if (!batch.length) return;
        yield* batch;
        cursor = batch.at(-1).cursor;
      }
    }
    const retire = db.prepare('UPDATE memories SET deleted=1,revision=?,updated_at=? WHERE key=?');
    for (const row of oldRows()) {
      const turn = readTurn.get(row.session_id, row.turn_id);
      if (!turn || turn.scope_key !== 'real') continue;
      const proof = readEvidence.all(row.key, row.revision);
      if (!proof.length || proof.some(item => item.status !== 'verified' || !item.quote
          || item.session_id !== row.session_id || item.turn_id !== row.turn_id)) continue;
      const userProof = proof.filter(item => item.speaker === 'user');
      if (!userProof.length
          || proof.some(item => !turn[item.speaker === 'user' ? 'user_text' : 'assistant_text']?.includes(item.quote))) continue;
      const assertions = userAssertions(proof, turn.user_text);
      const unsupported = !assertions.length && unsupportedDenial(row.text, proof, assertions);
      const otherDecision = assertions.some(line => pendingDecisions(line).length)
        && proof.some(item => item.speaker === 'assistant' && pendingDecisions(item.quote).length)
        && conflictingDecisionEvidence(row.text, assertions);
      const wrongWork = workTitles(row.text).length && reviewNamedClaim(row.text, proof, turn.user_text, '', pack) === 'mismatch';
      if (!wrongWork && (!/[？?]|什么|是否|还记得/u.test(turn.user_text) || (!unsupported && !otherDecision))) continue;
      const now = new Date().toISOString(), revision = row.revision + 1;
      retire.run(revision, now, row.key);
      insertRevision.run(row.key, revision, row.text, row.kind, row.importance, row.origin, row.event_at, now,
        row.session_id, row.turn_id, 1, 'evidence_retracted', null, row.scope_key, row.context_json, row.logical_key, row.metadata_json);
      removeKeywords.run(row.key);
      db.prepare("UPDATE memory_conflicts SET status='stale',resolved_at=? WHERE memory_key=? AND status='pending'").run(now, row.key);
    }
    writeSetting(reviewVersion, true);
    writeSetting('review-real-extractions-v2', true);
  });

  db.exec('CREATE TABLE IF NOT EXISTS object_reviews(id TEXT PRIMARY KEY, scope TEXT NOT NULL, base INTEGER NOT NULL, candidate TEXT NOT NULL)');
  const volumes = options.archiveDir && openSessionVolumes(db, transaction, options);
  let calendarZone;
  db.function('history_local_date', localDate);
  function syncHistoryCalendar() {
    const zone = systemTimeZone();
    if (calendarZone === zone) return false;
    transaction(() => {
      if (setting.get('history_calendar_zone')?.value === zone) return;
      const changed = db.prepare(`SELECT session_id,turn_id FROM history_documents
        WHERE kind='turn' AND date <> history_local_date(event_at)`).all();
      for (const row of changed) {
        const turn = readTurn.get(row.session_id, row.turn_id);
        if (turn) history.put(turnDocument(turn));
      }
      if (volumes) {
        db.exec('UPDATE session_volumes SET dirty=1');
        setSetting.run('history_calendar_zone', zone);
      }
    });
    calendarZone = zone;
    return true;
  }
  syncHistoryCalendar();
  return {
    volumes, syncHistoryCalendar,
    lexicons: openQueryLexicons(db, transaction),
    pages: openProjectPages(db, transaction, pack),
    objectReviews(scope) {
      return db.prepare('SELECT id,base,candidate FROM object_reviews WHERE scope=? ORDER BY rowid DESC LIMIT 100').all(scopeKey(scope)).map(({id,base,candidate}) => {
        const { key, text, evidence, sessionId, turnId } = JSON.parse(candidate);
        const sources = Array.isArray(evidence) ? evidence : evidence ? [{ ...evidence, speaker: 'user' }] : [];
        const turn = sessionId && turnId && readTurn.get(sessionId, turnId);
        const mismatch = sources.some(e => !matchesTurn(e, scopeKey(scope), turn));
        const quotes = sources.map(({ speaker, quote }) => ({ speaker, quote }));
        return { id, base, key, text, quotes, ...(mismatch && { sourceMismatch: true }) };
      });
    },
    resolveObjectReview(scope, id, text, automatic = false) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM object_reviews WHERE scope=? AND id=?').get(scopeKey(scope),id);
        if (!row) return { missing: true };
        const input = JSON.parse(row.candidate);
        if (!text && !automatic) {
          db.prepare('DELETE FROM object_reviews WHERE id=?').run(id);
          return { changed: false };
        }
        const value = automatic ? input.text : text;
        const target = decisionTarget({ ...input, text: value }, scope, read(input.key, scope));
        if (target.error) return target.error;
        const current = target.row;
        if ((current?.revision ?? 0) !== row.base || (input.baseId !== undefined && (current?.id ?? null) !== input.baseId) || current?.deleted ||
            (current && input.eventAt && current.event_at > input.eventAt)) return { precondition: true };
        if (automatic && (!input.canAutoReview || input.origin !== 'dsh-extracted' || current?.origin === 'explicit' ||
            !Array.isArray(input.evidence) || !input.evidence.length ||
            input.evidence.some(e => e.status !== 'verified') ||
            !input.evidence.some(e => e.speaker === 'user'))) return { precondition: true };
        if (automatic) {
          const turn = readTurn.get(input.sessionId, input.turnId);
          if (input.evidence.some(e => !matchesTurn(e, row.scope, turn))) return { sourceMismatch: true };
        }
        const authored = automatic ? input : { ...input, origin: 'explicit', evidence: null, sessionId: null, turnId: null };
        const result = commitMemory({ ...authored, key: current?.key ?? input.key, text: value, scope },
          current, { action: automatic ? 'auto_review' : 'object_review' });
        db.prepare('DELETE FROM object_reviews WHERE id=?').run(id);
        return result;
      });
    },
    id: setting.get('store_id').value, migration, history, pointers,
    get purpose() { return setting.get('pool_purpose')?.value ?? ''; },
    setPurpose(value) { setSetting.run('pool_purpose', value); },
    removalCounts() {
      return db.prepare(`SELECT (SELECT count(*) FROM memories WHERE deleted=0) AS memories,
        (SELECT count(*) FROM memory_revisions) AS revisions, (SELECT count(*) FROM turns) AS turns,
        (SELECT count(*) FROM project_pages) AS pages, (SELECT count(*) FROM recall_traces) AS recalls`).get();
    },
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
      if (names) {
        const prior = this.roleplayNames(scope);
        // A host may reopen a saved route using its canonical IDs.
        const worldName = names.worldName === scope.worldId ? prior?.worldName ?? names.worldName : names.worldName;
        const timelineName = names.timelineName === scope.timelineId ? prior?.timelineName ?? names.timelineName : names.timelineName;
        writeSetting(`roleplay-names:${scopeKey(scope)}`, { worldName, timelineName });
      }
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
    remember(input, action = 'remember') {
      return applyRequest(action, input, (previous, scope) => {
        if (input.origin === 'dsh-extracted') {
          const target = decisionTarget(input, scope, previous);
          if (target.error) return target.error;
          previous = target.row;
          if (previous) input = { ...input, key: previous.key };
        }
        if (input.sessionId && input.evidence && ['story.progress', 'story.meeting'].includes(previous?.metadata?.relation)
            && input.metadata?.relation !== previous.metadata.relation) return { precondition: true };
        const { key, text, kind, importance, origin = 'explicit', eventAt } = input;
        if (origin === 'dsh-extracted' && ((previous?.deleted && retraction(previous) !== 'evidence_retracted') || read(key, legacyScope)?.deleted)) return { key, revision: previous?.revision ?? read(key, legacyScope).revision, changed: false };
        if (scope.mode === 'legacy') return { precondition: true };
        // Missing revisions on explicit requests mean create only. Check inside
        // applyRequest, after replaying receipts but before writing any evidence.
        if (origin !== 'dsh-extracted' && previous && input.expectedRevision === undefined)
          return { precondition: true, revisionRequired: true };
        if (input.expectedRevision !== undefined && input.expectedRevision !== (previous?.revision ?? 0)) return { precondition: true };
        const metadata = JSON.stringify(memoryMetadata(kind, input.metadata ?? (previous?.kind === kind ? previous.metadata : undefined)));
        if (origin === 'dsh-extracted' || (input.evidence && input.sessionId)) {
          const sources = Array.isArray(input.evidence) ? input.evidence : input.evidence ? [{ ...input.evidence, speaker: 'user' }] : [];
          const utterance = readTurn.get(input.sessionId ?? null, input.turnId ?? null)?.user_text ?? input.reviewSource ?? sources.filter(s => s.speaker === 'user').map(s => s.quote).join('。');
          const review = reviewNamedClaim(text, sources, utterance, previous?.text, pack);
          if (review === 'mismatch') return { objectMismatch: true };
          if (review === 'review') {
            const id = randomUUID();
            const { reviewSource, ...candidate } = input;
            const assertions = userAssertions(sources, utterance);
            const titles = workTitles(text);
            const canAutoReview = origin === 'dsh-extracted' && previous?.origin !== 'explicit' &&
              Array.isArray(input.evidence) && sources.every(e => e.status === 'verified') && assertions.length > 0 &&
              (!titles.length || (titles.length === 1 && assertions.some(line => workTitles(line).includes(titles[0])))) &&
              (kind !== 'event' || scope.mode !== 'real' || input.metadata?.subject !== 'pair' || sources.some(e => e.speaker === 'assistant'));
            db.prepare('INSERT INTO object_reviews VALUES(?,?,?,?)').run(id, scopeKey(scope), previous?.revision ?? 0,
              JSON.stringify({ ...candidate, baseId: previous?.id ?? null, canAutoReview }));
            return { key, revision: previous?.revision ?? 0, changed: false, pendingObjectReview: id, canAutoReview };
          }
        }
        if (origin === 'dsh-extracted') {
          if (previous && previous.event_at > eventAt) return { key, revision: previous.revision, changed: false };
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
        return commitMemory({ ...input, scope }, previous, { action });
      });
    },
    correctManual(input) {
      return applyRequest('manual-correct', input, (current, scope) => {
        if (!current || current.deleted || scope.mode === 'legacy') return { missing: true };
        if (current.revision !== input.expectedRevision) return { precondition: true };
        if (current.text === input.text) return { key: input.key, changed: false, revision: current.revision };
        return commitMemory({ key: input.key, text: input.text, kind: current.kind, importance: current.importance,
          metadata: current.metadata, eventAt: current.event_at, origin: 'explicit', scope }, current, { action: 'manual_correct' });
      });
    },
    undoManual(input) {
      return applyRequest('undo-manual', input, (current, scope) => {
        if (!current || scope.mode === 'legacy') return { missing: true };
        if (current.revision !== input.expectedRevision) return { precondition: true };
        const version = undoableVersion(current);
        if (!version) return { precondition: true };
        if (version.action === 'manual_add') {
          const now = new Date().toISOString(), revision = current.revision + 1;
          db.prepare('UPDATE memories SET deleted=1,revision=?,updated_at=? WHERE key=?').run(revision, now, current.storageKey);
          insertRevision.run(current.storageKey, revision, '', current.kind, current.importance, current.origin,
            current.event_at, now, null, null, 1, 'manual_retracted', null, scopeKey(scope), current.context_json,
            input.key, current.metadata_json);
          removeKeywords.run(current.storageKey);
          db.prepare("UPDATE memory_conflicts SET status='stale',resolved_at=? WHERE memory_key=? AND status='pending'").run(now, current.storageKey);
          return { key: input.key, revision, changed: true };
        }
        const prior = versionAt.get(current.storageKey, version.revision - 1);
        if (!prior || prior.deleted) return { precondition: true };
        return commitMemory({ key: input.key, text: prior.text, kind: prior.kind, importance: prior.importance,
          origin: prior.origin, metadata: JSON.parse(prior.metadata_json), eventAt: prior.event_at,
          sessionId: prior.session_id, turnId: prior.turn_id, scope }, current, { action: 'manual_undo',
          restoredFrom: prior.action === 'manual_undo' ? prior.restored_from : prior.revision,
          evidence: readEvidence.all(current.storageKey, prior.revision) });
      });
    },
    forget(input) {
      return applyRequest('forget', input, (previous, scope) => {
        if (input.expectedRevision === undefined) return { precondition: true, revisionRequired: true };
        if (!previous || input.expectedRevision !== previous.revision) return { precondition: true };
        const reviews = db.prepare("DELETE FROM object_reviews WHERE scope=? AND json_extract(candidate,'$.key')=?").run(scopeKey(scope),input.key);
        if (previous.deleted && !recoverable(previous)) return { key: input.key, changed: reviews.changes>0 };
        const now = new Date().toISOString(), revision = previous.revision + 1, key = previous.storageKey;
        db.prepare(`UPDATE memories SET deleted=1,text='',session_id=NULL,turn_id=NULL,updated_at=?,revision=? WHERE key=?`).run(now, revision, key);
        db.prepare("UPDATE memory_revisions SET text='',session_id=NULL,turn_id=NULL,deleted=1 WHERE memory_key=?").run(key);
        db.prepare('DELETE FROM memory_evidence WHERE memory_key=?').run(key);
        detachRecalls(input.key, scope);
        db.prepare("UPDATE memory_conflicts SET text='',evidence=NULL,evidence_json='[]',session_id=NULL,turn_id=NULL,status='forgotten',resolved_at=? WHERE memory_key=?").run(now, key);
        insertRevision.run(key, revision, '', previous.kind, previous.importance, previous.origin, previous.event_at, now,
          null, null, 1, 'forget', null, scopeKey(scope), JSON.stringify(scope), input.key, previous.metadata_json);
        removeKeywords.run(key);
        return { key: input.key, revision, changed: true };
      });
    },
    restore(input) {
      return applyRequest('restore', input, (previous, scope) => {
        if (!previous || (previous.deleted && !recoverable(previous)) || scope.mode === 'legacy') return { missing: true };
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
          const turn = readTurn.get(candidate.session_id, candidate.turn_id);
          const sources = conflictEvidence(candidate, turn);
          if (sources.some(e => e.status === 'mismatch')) return { sourceMismatch: true };
          const original = turn?.user_text ?? sources.filter(e => e.speaker === 'user').map(e => e.quote).join('。');
          if (reviewNamedClaim(candidate.text, sources, original, current.text, pack) !== 'ok') return { objectMismatch: true };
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
      return { items: rows.map(row => publicMemory(row.deleted ? { ...row, action: retraction(hydrate(row)) } : row)), total, offset, nextOffset: offset + rows.length < total ? offset + rows.length : null };
    },
    detail(key, { offset = 0, limit = 20, scope = realScope } = {}) {
      const current = read(key, scope);
      if (!current) return null;
      const versions = db.prepare('SELECT * FROM memory_revisions WHERE memory_key=? ORDER BY revision DESC LIMIT ? OFFSET ?').all(current.storageKey, limit, offset);
      const total = db.prepare('SELECT count(*) AS n FROM memory_revisions WHERE memory_key=?').get(current.storageKey).n;
      return { manualUndo: undoableVersion(current)?.action ?? null, current: publicMemory(current.deleted ? { ...current, action: retraction(current) } : current), versions: versions.map(row => ({ ...publicMemory(row), evidence: readEvidence.all(current.storageKey, row.revision).map(detailEvidence) })),
        conflicts: db.prepare('SELECT * FROM memory_conflicts WHERE memory_key=? ORDER BY recorded_at DESC,id LIMIT 50').all(current.storageKey)
          .map(row => publicConflict(row, conflictEvidence(row, readTurn.get(row.session_id, row.turn_id)))),
        versionTotal: total, offset, nextOffset: offset + versions.length < total ? offset + versions.length : null,
        legacyHistoryIncomplete: Boolean(db.prepare("SELECT 1 FROM memory_revisions WHERE memory_key=? AND action='legacy' AND revision>1").get(current.storageKey)) };
    },
    revisionAction(key, revision, scope) {
      const current = read(key, scope);
      return current && lastAction.get(current.storageKey, revision)?.action;
    },
    previousForRecall(key, revision, scope) {
      const current = read(key, scope);
      if (!current || current.deleted || current.revision !== revision || revision <= 1) return null;
      const prior = versionAt.get(current.storageKey, revision - 1);
      if (!prior || prior.deleted) return null;
      const proof = readEvidence.all(current.storageKey, prior.revision);
      if (prior.origin === 'dsh-extracted' && proof.some(e => e.status === 'mismatch')) return null;
      return { origin: prior.origin, text: prior.text, evidence: proof.filter(e => e.status === 'verified').map(publicEvidence) };
    },
    evidence(row) {
      const current = read(row.key, row.scope);
      // Evidence IDs belong to recall results. Keep the general memory detail
      // response compatible with earlier builds reading the same schema.
      return current ? readEvidence.all(current.storageKey, row.revision).filter(e => e.status !== 'mismatch').slice(0, 4)
        .map(e => ({ ...evidenceView(e), ...(e.status === 'verified' && { evidenceId: e.id }) })) : [];
    },
    stats(scope = realScope) { return { manualEdits: true, schemaVersion: migration.version,
      ...db.prepare('SELECT count(*) AS total,coalesce(sum(deleted=0),0) AS active,coalesce(sum(deleted=1),0) AS deleted FROM memories WHERE scope_key=?').get(scopeKey(scope)),
      unclassified: db.prepare("SELECT count(*) AS n FROM memories WHERE scope_key='legacy' AND deleted=0").get().n,
      pendingObjectReviews: db.prepare('SELECT count(*) AS n FROM object_reviews WHERE scope=?').get(scopeKey(scope)).n,
      pendingConflicts: db.prepare("SELECT count(*) AS n FROM memory_conflicts WHERE status='pending' AND scope_key=?").get(scopeKey(scope)).n }; },
    recordRecall(trace) {
      const value = { ...trace, id: randomUUID(), createdAt: new Date().toISOString() };
      transaction(() => {
        // A forget may have committed during an asynchronous history lookup.
        for (const entry of value.candidates) {
          if (!entry.selected || !entry.revision) continue;
          const current = read(entry.key, value.scope);
          const version = current && versionAt.get(current.storageKey, entry.revision);
          if (version?.deleted) detachSelection(entry);
        }
        db.prepare('INSERT INTO recall_traces VALUES(?,?,?)').run(value.id, value.createdAt, JSON.stringify(value));
        db.exec('DELETE FROM recall_traces WHERE rowid NOT IN(SELECT rowid FROM recall_traces ORDER BY rowid DESC LIMIT 50)'); });
      return value;
    },
    recallBasis(traceId, key, scope = realScope) {
      const saved = traceAt.get(traceId);
      if (!saved) return null;
      const trace = JSON.parse(saved.data);
      if (scopeKey(trace.scope ?? legacyScope) !== scopeKey(scope)) return null;
      const entry = trace.candidates.find(item => item.selected && item.key === key);
      if (!entry) return null;
      if (entry.forgotten) return { state: 'forgotten' };
      if (!Number.isSafeInteger(entry.revision) || entry.revision < 1) return { state: 'unversioned' };
      const current = read(key, scope);
      if (!current) return { state: 'unavailable' };
      const version = versionAt.get(current.storageKey, entry.revision);
      if (!version || version.scope_key !== scopeKey(scope) || version.logical_key !== key) return { state: 'unavailable' };
      if (version.deleted) return { state: 'forgotten' };
      // null means the old trace did not record citations. An empty array means
      // that this context contained no rendered quote for the selected row.
      const evidence = !Array.isArray(entry.evidenceIds) ? null : entry.evidenceIds.map(id => {
        const proof = proofAt.get(id, current.storageKey, entry.revision);
        if (!proof) return { status: 'unavailable' };
        if (proof.source_scope_key && proof.source_scope_key !== version.scope_key) return { status: 'outside_scope' };
        const value = detailEvidence(proof);
        if (value.status !== 'verified') return { status: value.status };
        if (value.sourceScope && scopeKey(value.sourceScope) !== scopeKey(scope)) return { status: 'outside_scope' };
        return { ...value, evidenceId: proof.id };
      });
      return { state: 'ready', key, atRecall: { revision: version.revision, text: version.text },
        current: { revision: current.revision, deleted: Boolean(current.deleted), text: current.deleted ? null : current.text },
        evidence, truncated: Boolean(entry.truncated), projected: Boolean(entry.projected),
        evidenceTruncated: Boolean(entry.evidenceTruncated), evidenceIncomplete: Boolean(entry.evidenceIncomplete) };
    },
    traces: (scope = realScope) => db.prepare('SELECT data FROM recall_traces ORDER BY rowid DESC LIMIT 50').all().map(row => JSON.parse(row.data))
      .filter(trace => scopeKey(trace.scope ?? legacyScope) === scopeKey(scope)),
    saveTurn({ sessionId, turnId, user, assistant, eventAt, archive, userTruncated = false, assistantTruncated = false, scope = realScope }) {
      return transaction(() => {
        register(scope);
        const result = db.prepare(`INSERT OR IGNORE INTO turns
          (session_id,turn_id,user_text,assistant_text,event_at,user_truncated,assistant_truncated,scope_key,context_json) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(sessionId, turnId, user, assistant, eventAt || new Date().toISOString(), Number(userTruncated), Number(assistantTruncated), scopeKey(scope), JSON.stringify(scope));
        const saved = readTurn.get(sessionId, turnId);
        if (!result.changes && (saved.user_text !== user || saved.assistant_text !== assistant || saved.scope_key !== scopeKey(scope))) return { conflict: true };
        // Archive and extraction queues can finish in either order. Resolve every
        // attached revision before this turn and its history link become visible.
        if (result.changes) for (const source of turnEvidence.all(sessionId, turnId)) {
          if (!matchesTurn(source, source.source_scope_key, saved)) markMismatch.run(source.id);
        }
        volumes?.add(saved, archive);
        const document = turnDocument(saved);
        history.put(document);
        pointers.capture(document.id, saved);
        return { created: Boolean(result.changes) };
      });
    },
    getTurn(sessionId, turnId, scope) { const row = readTurn.get(sessionId, turnId);
      return row && (!scope || row.scope_key === scopeKey(scope)) ? row : undefined; },
    uniqueWord(word, scope) {
      // No reindex of older stores. Two substring hits are already ambiguous.
      const hits = db.prepare('SELECT * FROM recallable_memories WHERE scope_key=? AND instr(text,?)>0 LIMIT 2')
        .all(scopeKey(scope), word);
      if (hits.length !== 1) return [];
      for (const part of chineseWords.segment(hits[0].text)) {
        if (part.isWordLike && part.segment === word) return [hydrate(hits[0])];
      }
      return [];
    },
    supersededQuote(sessionId, turnId, quote, scope, includeDeleted = false) {
      return Boolean(db.prepare(`SELECT 1 FROM memory_evidence e JOIN memories m ON m.key=e.memory_key
        WHERE e.session_id=? AND e.turn_id=? AND e.speaker='user' AND e.status='verified'
          AND m.scope_key=? AND e.revision<m.revision AND (? OR m.deleted=0 OR EXISTS
            (SELECT 1 FROM memory_revisions r WHERE r.memory_key=m.key AND r.revision=m.revision AND r.action='slot_superseded'))
          AND (instr(e.quote,?)>0 OR instr(?,e.quote)>0) LIMIT 1`).get(sessionId, turnId, scopeKey(scope), Number(includeDeleted), quote, quote));
    },
    namedReferences(value, scope) {
      return db.prepare(`SELECT * FROM recallable_memories WHERE scope_key=? AND instr(text,'《')>0
        AND instr(text,?)>0 LIMIT 33`).all(scopeKey(scope), value).map(hydrate);
    },
    keywords(queryTerms, scope = realScope, limit = 24, revisedOnly = false, prefixes = []) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 96) throw new Error('keyword limit must be 1–96');
      const query = ftsQuery(queryTerms, prefixes);
      return query ? db.prepare(`SELECT m.* FROM keywords k JOIN recallable_memories m ON m.key=k.memory_key
        WHERE keywords MATCH ? AND m.deleted=0 AND m.scope_key=? ${revisedOnly ? 'AND m.revision>1' : ''}
        ORDER BY ${revisedOnly ? 'm.event_at DESC,' : ''}bm25(keywords),m.updated_at DESC,m.key LIMIT ?`).all(query, scopeKey(scope), limit).map(hydrate) : [];
    },
    storyMeetings(scope) {
      return db.prepare(`SELECT * FROM recallable_memories WHERE scope_key=? AND kind='fact'
        AND json_extract(metadata_json,'$.relation')='story.meeting'
        ORDER BY event_at DESC, updated_at DESC, key LIMIT 2`).all(scopeKey(scope)).map(hydrate);
    },
    latestStoryProgress(scope) {
      const sk = scopeKey(scope);
      const progress = db.prepare(`SELECT * FROM recallable_memories WHERE scope_key=? AND kind='event'
        AND json_extract(metadata_json,'$.relation')='story.progress'
        ORDER BY event_at DESC, updated_at DESC, key LIMIT 1`).get(sk);
      if (progress) return hydrate(progress);
      if (!pack || db.prepare("SELECT 1 FROM memories WHERE scope_key=? AND json_extract(metadata_json,'$.relation')='story.progress' LIMIT 1").get(sk)) return;

      // Build 59 had only event rows. Require a verified user witness to an
      // action, and exclude plans and mixed location/checkpoint summaries.
      const events = db.prepare(`SELECT m.*,e.quote AS witness FROM recallable_memories m JOIN memory_evidence e
        ON e.memory_key=m.key AND e.revision=m.revision WHERE m.scope_key=? AND m.kind='event'
        AND e.speaker='user' AND e.status='verified' AND json_extract(m.metadata_json,'$.relation') IS NULL
        ORDER BY m.event_at DESC,m.updated_at DESC,m.key,e.id`).iterate(sk);
      for (const row of events) {
        if (!pack.progressWitness(row.witness)) continue;
        return { ...hydrate(row), text: row.witness };
      }
    },
    recallBudget,
    saveRecallBudget(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BudgetError('召回预算须为对象。');
      return transaction(() => {
        const next = readSetting(budgetKey) ?? {};
        for (const [mode, value] of Object.entries(input)) {
          if (!Object.hasOwn(defaultBudgets, mode)) throw new BudgetError('未知预算模式：' + mode);
          if (value === null) delete next[mode];
          else if (value !== undefined) next[mode] = normalizeBudget(value, mode);
        }
        writeSetting(budgetKey, Object.keys(next).length ? next : null);
        return recallBudget();
      });
    },
    threads(scope = realScope, limit = null) {
      const mode = scope.mode === 'roleplay' ? 'roleplay' : 'real';
      const count = limit == null ? recallBudget()[mode].openCount : normalizeBudget({ openCount: limit }, mode).openCount;
      return db.prepare("SELECT * FROM recallable_memories WHERE kind='open_thread' AND scope_key=? AND coalesce(json_extract(metadata_json,'$.status'),'confirmed')!='completed' ORDER BY importance DESC,event_at DESC,key LIMIT ?").all(scopeKey(scope), count).map(hydrate);
    },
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
