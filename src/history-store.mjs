import { createHash } from 'node:crypto';
import { localDate } from './date.mjs';
import { ftsQuery, literalLike, terms } from './text.mjs';
import { legacyScope, realScope, scopeKey } from '../dsh/scope.mjs';

export const historyId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function turnDocument(row) {
  return {
    id: historyId('turn', row.session_id, row.turn_id), kind: 'turn', title: '对话回合',
    sessionId: row.session_id, turnId: row.turn_id, path: null,
    date: localDate(row.event_at), eventAt: row.event_at,
    text: `用户：\n${row.user_text}\n\n助手：\n${row.assistant_text}`,
    truncated: Boolean(row.user_truncated || row.assistant_truncated),
    scope: JSON.parse(row.context_json || '{"mode":"legacy"}'),
  };
}

export function createHistoryStore(db) {
  const read = db.prepare('SELECT * FROM history_documents WHERE id = ?');
  const metadata = db.prepare('SELECT context_json,event_at FROM history_documents WHERE id = ?');
  const removeWords = db.prepare('DELETE FROM history_keywords WHERE document_id = ?');
  const insertWords = db.prepare('INSERT INTO history_keywords(document_id, words) VALUES (?, ?)');
  const archiveIndex = db.prepare('SELECT content_hash, index_signature FROM archive_vector_pages WHERE document_id = ?');
  const saveArchiveIndex = db.prepare(`INSERT INTO archive_vector_pages VALUES (?, ?, ?, ?)
    ON CONFLICT(document_id) DO UPDATE SET content_hash=excluded.content_hash,
      index_signature=excluded.index_signature, chunks=excluded.chunks`);
  const upsert = db.prepare(`INSERT INTO history_documents
    (id, kind, title, session_id, turn_id, source_path, date, event_at, text, truncated, content_hash,scope_key,context_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, date=excluded.date,
      event_at=excluded.event_at, text=excluded.text, truncated=excluded.truncated, content_hash=excluded.content_hash,
      scope_key=excluded.scope_key,context_json=excluded.context_json`);

  return {
    archiveIndexed({ documentId, contentHash }, signature) {
      const current = archiveIndex.get(documentId);
      return current?.content_hash === contentHash && current.index_signature === signature;
    },
    markArchiveIndexed({ documentId, contentHash }, signature, chunks) {
      saveArchiveIndex.run(documentId, contentHash, signature, chunks);
    },
    resetArchiveIndex() { db.exec('DELETE FROM archive_vector_pages WHERE chunks > 0'); },
    put(doc) {
      const scope = doc.scope ?? legacyScope;
      const fingerprint = historyId(doc.text, doc.date, doc.eventAt, doc.truncated, scopeKey(scope));
      if (read.get(doc.id)?.content_hash === fingerprint) return false;
      db.exec('SAVEPOINT history_document');
      try {
        upsert.run(doc.id, doc.kind, doc.title, doc.sessionId ?? null, doc.turnId ?? null,
          doc.path ?? null, doc.date, doc.eventAt, doc.text, Number(doc.truncated), fingerprint,scopeKey(scope),JSON.stringify(scope));
        removeWords.run(doc.id);
        insertWords.run(doc.id, terms(doc.text).join(' '));
        db.exec('RELEASE history_document');
      } catch (err) {
        db.exec('ROLLBACK TO history_document; RELEASE history_document');
        throw err;
      }
      return true;
    },
    get: id => read.get(id),
    metadata: id => metadata.get(id),
    removeArchivesExcept(ids) {
      const remove = db.prepare("DELETE FROM history_documents WHERE id = ? AND kind = 'archive'");
      for (const { id } of db.prepare("SELECT id FROM history_documents WHERE kind = 'archive'").all()) {
        if (ids.has(id)) continue;
        removeWords.run(id);
        remove.run(id);
      }
    },
    coverage(scope = realScope) {
      return db.prepare(`SELECT count(*) AS documents,
        coalesce(sum(kind='turn'),0) AS turns, coalesce(sum(kind='archive'),0) AS archives,
        coalesce(sum(truncated),0) AS truncated, min(date) AS earliest, max(date) AS latest,
        max(CASE WHEN kind='archive' THEN date END) AS latestArchiveDate
        FROM history_documents WHERE scope_key=?`).get(scopeKey(scope));
    },
    search(query, { date = null, kind = null, limit = 10, scope = realScope, after } = {}) {
      const match = ftsQuery(terms(query));
      const args = [scopeKey(scope)];
      const filters = ['d.scope_key = ?'];
      if (date) { filters.push('d.date = ?'); args.push(date); }
      if (kind) { filters.push('d.kind = ?'); args.push(kind); }
      function rows(order) {
        const where = [...filters], parameters = [...args];
        const fullText = order === 'fts';
        if (fullText) { where.push('history_keywords MATCH ?'); parameters.push(match); }
        if (order === 'literal') { where.push("d.text LIKE ? ESCAPE '\\'"); parameters.push(literalLike(query)); }
        if (after) {
          const lower = '(d.event_at < ? OR (d.event_at = ? AND d.id > ?))';
          if (fullText) {
            where.push(`(k.rank > ? OR (k.rank = ? AND ${lower}))`);
            parameters.push(after.rank, after.rank);
          } else where.push(lower);
          parameters.push(after.eventAt, after.eventAt, after.id);
        }
        const rank = fullText ? 'k.rank' : '0';
        const from = fullText ? 'history_keywords k JOIN history_documents d ON d.id=k.document_id' : 'history_documents d';
        return db.prepare(`SELECT d.*, ${rank} AS rank, ? AS search_order FROM ${from}
          WHERE ${where.join(' AND ')} ORDER BY ${fullText ? 'k.rank, ' : ''}d.event_at DESC, d.id LIMIT ?`).all(order, ...parameters, limit);
      }
      if (after) return rows(after.order);
      if (!query.trim()) return rows('recent');
      if (match) {
        const hits = rows('fts');
        if (hits.length) return hits;
      }
      return rows('literal');
    },
  };
}
