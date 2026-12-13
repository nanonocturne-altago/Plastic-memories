import { createHash } from 'node:crypto';
import { localDate } from './date.mjs';
import { ftsQuery, literalLike, terms } from './text.mjs';
import { legacyScope, realScope, scopeKey } from '../dsh/scope.mjs';

export const historyId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Only a standalone identifier changes the search order. Keep ordinary
// questions on the existing FTS path, and fit the whole code in one excerpt.
export function historyIdentifier(query) {
  const code = query.trim();
  return code.length >= 2 && code.length <= 256 && /[0-9._-]/.test(code)
    && /^[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*$/.test(code) ? code : null;
}

export function identifierInteriorTerm(code) {
  // Only interior segments have two guaranteed separators. Either end can
  // share a token with adjacent text, for example かなPROJ-1234の記録.
  const candidates = terms(code.split(/[._-]/).slice(1, -1).join(' '));
  // Prefer a serial over a common year. Stable sorting keeps the first
  // equally good term. No usable interior means a scoped literal scan.
  const priority = term => Number(/\d/.test(term) && !/^(?:19|20)\d{2}$/.test(term));
  return candidates.sort((a, b) => priority(b) - priority(a) || b.length - a.length)[0];
}

// Match raw spelling, including case and separators. Adjacent Chinese text
// and sentence punctuation are boundaries, a joined suffix such as .bak isn't.
export function identifierPosition(text, code) {
  const part = /[a-zA-Z0-9_-]/;
  const joined = (at, step) => part.test(text.charAt(at))
    || (text[at] === '.' && part.test(text.charAt(at + step)));
  for (let at = text.indexOf(code); at >= 0; at = text.indexOf(code, at + 1)) {
    if (!joined(at - 1, -1) && !joined(at + code.length, 1)) return at;
  }
  return -1;
}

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
  db.function('history_has_identifier', { deterministic: true, directOnly: true },
    (text, code) => Number(identifierPosition(text, code) >= 0));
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
      const code = historyIdentifier(query);
      const match = ftsQuery(terms(query));
      const args = [scopeKey(scope)];
      const filters = ['d.scope_key = ?'];
      if (date) { filters.push('d.date = ?'); args.push(date); }
      if (kind) { filters.push('d.kind = ?'); args.push(kind); }
      function rows(order, cursor, count) {
        const where = [...filters], parameters = [...args];
        const fullText = order === 'fts';
        const exact = order === 'identifier';
        const interior = exact && identifierInteriorTerm(code);
        const useIndex = fullText || interior;
        if (useIndex) { where.push('history_keywords MATCH ?'); parameters.push(fullText ? match : ftsQuery([interior])); }
        if (order === 'literal') { where.push("d.text LIKE ? ESCAPE '\\'"); parameters.push(literalLike(code ?? query)); }
        if (code) {
          // Only send substring hits across the SQLite/JS boundary. Apply the
          // same predicate in both directions before LIMIT to avoid duplicates.
          where.push('(CASE WHEN instr(d.text, ?) THEN history_has_identifier(d.text, ?) ELSE 0 END) = ?');
          parameters.push(code, code, Number(exact));
        }
        if (cursor) {
          const lower = '(d.event_at < ? OR (d.event_at = ? AND d.id > ?))';
          if (fullText) {
            where.push(`(k.rank > ? OR (k.rank = ? AND ${lower}))`);
            parameters.push(cursor.rank, cursor.rank);
          } else where.push(lower);
          parameters.push(cursor.eventAt, cursor.eventAt, cursor.id);
        }
        const rank = fullText ? 'k.rank' : '0';
        const from = useIndex ? 'history_keywords k JOIN history_documents d ON d.id=k.document_id' : 'history_documents d';
        return db.prepare(`SELECT d.*, ${rank} AS rank, ? AS search_order FROM ${from}
          WHERE ${where.join(' AND ')} ORDER BY ${fullText ? 'k.rank, ' : ''}d.event_at DESC, d.id LIMIT ?`).all(order, ...parameters, count);
      }
      if (after && after.order !== 'identifier') return rows(after.order, after, limit);
      if (!query.trim()) return rows('recent', null, limit);
      // Once the cursor is in FTS/literal results we never revisit exact hits.
      const exact = code ? rows('identifier', after, limit) : [];
      const remaining = limit - exact.length;
      if (!remaining) return exact;
      if (match) {
        const hits = rows('fts', null, remaining);
        if (hits.length || exact.length || after) return exact.concat(hits);
      }
      return exact.concat(rows('literal', null, remaining));
    },
  };
}
