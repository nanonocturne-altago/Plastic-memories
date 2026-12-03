import { scopeKey } from '../dsh/scope.mjs';
import { sourceMentions } from './decision-language.mjs';

export function openSourcePointers(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS decision_pointer_docs(doc_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS decision_pointers(
      doc_id TEXT NOT NULL, scope_key TEXT NOT NULL, owner TEXT NOT NULL, attribute TEXT NOT NULL,
      event_at TEXT NOT NULL, state_hash TEXT, PRIMARY KEY(doc_id, owner, attribute));
    CREATE INDEX IF NOT EXISTS decision_pointer_target ON decision_pointers(scope_key,owner,attribute,event_at DESC);
    CREATE INDEX IF NOT EXISTS history_session_time ON history_documents(session_id,event_at) WHERE kind='turn';`);
  const mark = db.prepare('INSERT OR IGNORE INTO decision_pointer_docs VALUES(?)');
  const put = db.prepare('INSERT INTO decision_pointers VALUES(?,?,?,?,?,?)');
  function capture(docId, turn) {
    if (!mark.run(docId).changes) return;
    const scope = JSON.parse(turn.context_json);
    for (const p of sourceMentions(turn.user_text, scope)) {
      put.run(docId, turn.scope_key, p.owner, p.attribute, turn.event_at, turn.user_truncated ? null : p.state);
    }
  }
  // Also repairs the derived index after using an older build on the same DB.
  db.exec('SAVEPOINT pointer_backfill');
  try {
    const missing = db.prepare(`SELECT d.id,t.user_text,t.user_truncated,t.context_json,t.scope_key,t.event_at
      FROM history_documents d JOIN turns t ON d.session_id=t.session_id AND d.turn_id=t.turn_id AND d.scope_key=t.scope_key
      WHERE d.kind='turn' AND NOT EXISTS(SELECT 1 FROM decision_pointer_docs m WHERE m.doc_id=d.id)`);
    for (const row of missing.iterate()) capture(row.id, row);
    db.exec('RELEASE pointer_backfill');
  } catch (error) {
    db.exec('ROLLBACK TO pointer_backfill; RELEASE pointer_backfill');
    throw error;
  }

  const labels = db.prepare(`SELECT attribute,max(event_at) AS latest FROM decision_pointers
    WHERE scope_key=? AND owner=? AND event_at>? AND attribute<>?
    GROUP BY attribute ORDER BY latest DESC,attribute LIMIT 12`);
  const direct = db.prepare(`SELECT doc_id,owner,attribute,state_hash,event_at FROM decision_pointers
    WHERE scope_key=? AND owner=? AND attribute=? AND event_at>? ORDER BY event_at DESC,doc_id LIMIT 2`);
  // A subject omitted by the user can refer to exactly one owner in the
  // immediately preceding captured turn. A different session, scope switch,
  // intervening unrelated turn, or tied timestamps break that association.
  const adjacent = db.prepare(`SELECT p.doc_id,p.owner,p.attribute,p.state_hash,p.event_at
    FROM decision_pointers p JOIN history_documents d ON d.id=p.doc_id
    WHERE p.scope_key=? AND p.owner='' AND (p.attribute=? OR (length(p.attribute)>=2 AND substr(?,-length(p.attribute))=p.attribute))
      AND p.event_at>? AND NOT EXISTS (SELECT 1 FROM history_documents other WHERE other.kind='turn'
        AND other.session_id=d.session_id AND other.event_at=d.event_at AND other.id<>d.id)
      AND (SELECT count(*)=1 AND min(prior.scope_key)=p.scope_key AND min(prior.id) IN
          (SELECT s.doc_id FROM decision_pointers s WHERE s.owner=? AND s.attribute=? AND s.scope_key=p.scope_key AND s.state_hash IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM decision_pointers x WHERE x.doc_id=s.doc_id AND (x.owner<>s.owner
             OR (x.attribute<>s.attribute AND substr(x.attribute,-length(p.attribute))=p.attribute))))
        FROM history_documents prior WHERE prior.kind='turn' AND prior.session_id=d.session_id AND prior.event_at=
          (SELECT max(h.event_at) FROM history_documents h WHERE h.kind='turn' AND h.session_id=d.session_id AND h.event_at<d.event_at))
    ORDER BY p.event_at DESC,p.doc_id LIMIT 2`);
  const read = db.prepare(`SELECT d.id,d.event_at,d.session_id,d.turn_id,t.user_text,t.user_truncated
    FROM history_documents d JOIN turns t ON t.session_id=d.session_id AND t.turn_id=d.turn_id AND t.scope_key=d.scope_key
    WHERE d.id=? AND d.kind='turn' AND d.scope_key=?`);
  return { capture,
    otherLabels(scope, after, { owner, attribute }) {
      return labels.all(scopeKey(scope), owner, after, attribute).map(row => row.attribute);
    },
    latest(scope, after, { owner, attribute }) {
      const sk = scopeKey(scope);
      return [...direct.all(sk, owner, attribute, after), ...adjacent.all(sk, attribute, attribute, after, owner, attribute)];
    },
    userTurn(scope, id) { return read.get(id, scopeKey(scope)); },
  };
}
