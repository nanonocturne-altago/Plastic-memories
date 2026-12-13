import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { dayOffset, localDate, localTimestamp, systemTimeZone } from './date.mjs';
import { historyId, historyIdentifier, identifierPosition } from './history-store.mjs';
import { recallTerms, tailPhrases, terms } from './text.mjs';
import { legacyScope, realScope, scopeKey } from '../dsh/scope.mjs';

export class HistoryError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readSearchCursor(cursor, fingerprint, query, code) {
  if (cursor == null) return undefined;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
    const after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const orders = query.trim() ? ['fts', 'literal'] : ['recent'];
    if (code) orders.push('identifier');
    if (after.fingerprint !== fingerprint || !orders.includes(after.order)
        || (after.order === 'identifier' && after.rank !== 0)
        || (after.order === 'fts' && !terms(query).length)
        || typeof after.id !== 'string' || !/^[a-f0-9]{64}$/.test(after.id)
        || typeof after.eventAt !== 'string' || !Number.isFinite(Date.parse(after.eventAt)) || !Number.isFinite(after.rank)) {
      throw new Error();
    }
    return after;
  } catch { throw new HistoryError(400, '历史原文的续页位置无效，请重新查找。'); }
}

const maxArchiveBytes = 2 * 1024 * 1024;
export const conversationPageChars = 8000;
const conversationsPath = 'contexts/real/conversations';
const archivePagePath = /^contexts\/real\/conversations\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/([a-f0-9]{64})\/(\d{4}-\d{2}-\d{2})-(\d{6,})\.md$/;
const source = (row, volume) => ({ documentId: row.id, contentHash: row.content_hash, kind: row.kind, title: row.title,
  date: row.date, eventAt: row.event_at, sessionId: row.session_id, turnId: row.turn_id,
  path: row.source_path, ...(volume ? { volume } : {}), truncated: Boolean(row.truncated) });

async function safePageFile(root, sourcePath) {
  const file = join(root, sourcePath);
  const info = await lstat(file);
  if (!info.isFile() || info.size > conversationPageChars * 4 || await realpath(file) !== file) return null;
  return { file, info };
}

export const archiveFolder = (config, scope) => scope.mode === 'legacy' ? config.archiveDir
  : join(config.archiveDir, 'contexts', scope.mode === 'real' ? 'real' : historyId('scope', scopeKey(scope)));

function excerpt(text, query, max = 320, focus) {
  const lower = text.toLowerCase();
  const needles = [query.trim().toLowerCase(), ...terms(query)].filter(Boolean);
  const positions = needles.flatMap(needle => {
    const at = lower.indexOf(needle);
    return at < 0 ? [] : [at];
  }).slice(0, 32);
  let best = positions[0] ?? 0, hits = 0;
  for (const at of positions) {
    const found = positions.filter(other => other >= at - 60 && other < at + max - 60).length;
    if (found > hits) { best = at; hits = found; }
  }
  const anchor = focus ? lower.indexOf(focus.toLowerCase()) : -1;
  return excerptAt(text, anchor >= 0 ? anchor : best, max);
}

function excerptAt(text, position, max = 320) {
  const start = Math.max(0, Array.from(text.slice(0, position)).length - 60);
  const chars = Array.from(text), end = Math.min(chars.length, start + max);
  return { text: `${start ? '…' : ''}${chars.slice(start, end).join('')}${end < chars.length ? '…' : ''}`, offset: start };
}

export function createHistoryService(config, store) {
  let refreshTask;
  let archiveTimes = new Map();
  let archiveStatus = { available: true, skipped: 0 };
  const seen = new Map();
  let indexedSources = new Map();

  async function conversationPages() {
    const root = await realpath(config.archiveDir);
    const folder = join(root, conversationsPath);
    const current = new Map();
    async function walk(path, depth) {
      // Nested links must never make a mounted or private file indexable.
      const resolved = await realpath(path).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (resolved !== path) return;
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const file = join(path, entry.name);
        if (depth < 2 && entry.isDirectory()) { await walk(file, depth + 1); continue; }
        if (depth !== 2 || !entry.isFile()) continue;
        const sourcePath = relative(root, file).split(sep).join('/');
        const match = archivePagePath.exec(sourcePath);
        if (!match) continue;
        const page = Number(match[4]) - 1;
        if (!Number.isSafeInteger(page) || page < 0) continue;
        const saved = await safePageFile(root, sourcePath).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!saved) continue;
        const { mtimeMs, ctimeMs, size, ino } = saved.info;
        const stamp = `${mtimeMs}:${ctimeMs}:${size}:${ino}`;
        const previous = indexedSources.get(sourcePath);
        if (previous?.stamp === stamp) { current.set(sourcePath, previous); continue; }
        const markdown = await readFile(saved.file, 'utf8');
        if (!markdown.length || Array.from(markdown).length > conversationPageChars) continue;
        current.set(sourcePath, { documentId: historyId('archive', 'real', sourcePath), sourcePath,
          conversationId: match[1], checksum: match[2], page, contentHash: historyId(markdown), stamp });
      }
    }
    await walk(folder, 0);
    indexedSources = current;
    return current;
  }

  async function scan() {
    const ids = new Set(), times = new Map();
    let skipped = 0, files = 0, complete = true;
    async function walk(folder, scope, depth = 0) {
      if (depth > 12) { skipped++; complete = false; return; }
      const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT' && scope.mode !== 'legacy' && depth === 0) return [];
        throw error;
      });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (scope.mode === 'legacy' && depth === 0 && entry.name === 'contexts') continue;
        const file = join(folder, entry.name);
        if (entry.isDirectory()) { await walk(file, scope, depth + 1); continue; }
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
        if (++files > 5000) { skipped++; complete = false; continue; }
        const path = relative(config.archiveDir, file).split(sep).join('/');
        const id = scope.mode === 'legacy' ? historyId('archive', path) : historyId('archive', scopeKey(scope), path);
        try {
          const stat = await lstat(file);
          const volume = store.volumes?.describe(path);
          if (!stat.isFile() || (!volume && stat.size > maxArchiveBytes)) { skipped++; continue; }
          ids.add(id);
          const signature = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
          const candidate = /\d{4}-\d{2}-\d{2}/.exec(path)?.[0];
          const declaredDay = candidate && Number.isFinite(Date.parse(candidate))
            && new Date(`${candidate}T00:00:00Z`).toISOString().slice(0, 10) === candidate ? candidate : null;
          const contentDay = volume?.latestContentDate ?? declaredDay;
          if (seen.get(id) !== signature || !store.history.get(id)) {
            const text = await readFile(file, 'utf8');
            const date = volume?.date ?? declaredDay ?? localDate(stat.mtime);
            store.history.put({ id, kind: 'archive', title: entry.name, path, date,
              eventAt: volume?.eventAt || stat.mtime.toISOString(), text, truncated: false, scope });
            seen.set(id, signature);
          }
          const key = scopeKey(scope);
          const latest = times.get(key) ?? { latestContentDate: '', lastArchiveWrite: '' };
          const modified = stat.mtime.toISOString();
          if (contentDay && contentDay > latest.latestContentDate) latest.latestContentDate = contentDay;
          if (modified > latest.lastArchiveWrite) latest.lastArchiveWrite = modified;
          times.set(key, latest);
        } catch { skipped++; complete = false; }
      }
    }
    try {
      if (store.syncHistoryCalendar()) seen.clear();
      store.volumes?.flush();
      await walk(config.archiveDir, legacyScope);
      for (const scope of store.contexts().filter(scope => scope.mode !== 'legacy')) await walk(archiveFolder(config, scope), scope);
      if (complete) store.history.removeArchivesExcept(ids);
      for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      archiveStatus = { available: complete, skipped };
    } catch {
      archiveStatus = { available: false, skipped };
    }
    archiveTimes = times;
  }

  async function refresh() {
    if (!refreshTask) refreshTask = scan().finally(() => { refreshTask = undefined; });
    await refreshTask;
  }

  function coverageFor(scope) {
    const times = archiveStatus.available && archiveTimes.get(scopeKey(scope));
    return { ...store.history.coverage(scope), latestContentDate: times?.latestContentDate || null,
      lastArchiveWrite: times?.lastArchiveWrite || null,
      fileModifiedLocal: times?.lastArchiveWrite ? localTimestamp(times.lastArchiveWrite).replace(/\.\d{3} /, ' ') : null };
  }

  return {
    refresh, coverage: coverageFor, coverageAvailable: () => archiveStatus.available,
    conversationPages,
    async readConversationPage(source) {
      const root = await realpath(config.archiveDir);
      const saved = await safePageFile(root, source.sourcePath).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!saved) return null;
      const markdown = await readFile(saved.file, 'utf8');
      return historyId(markdown) === source.contentHash ? { ...source, markdown } : null;
    },
    async recallArchive(query, points, bm25Points) {
      if (!points?.length && !bm25Points?.length) return [];
      const root = await realpath(config.archiveDir).catch(() => null);
      if (!root) return [];
      const phrases = tailPhrases(query);
      const termsWanted = recallTerms(query);
      const matches = new Map();
      let bestDenseScore;
      for (const [channel, list] of [['dense', points], ['bm25', bm25Points]]) {
        const lexical = channel === 'bm25';
        let rank = 0;
        for (const point of list ?? []) {
          if (!Number.isFinite(point.score) || (lexical ? point.score <= 0 : point.score < 0 || point.score > 1)) continue;
          if (!lexical && bestDenseScore !== undefined && point.score < bestDenseScore - (config.recallScoreMargin ?? 0.08)) continue;
          const { source_path: sourcePath, document_id: documentId, conversation_id: conversationId,
            scope_key: scope, page_hash: contentHash, start, end } = point.payload ?? {};
          const match = typeof sourcePath === 'string' && archivePagePath.exec(sourcePath);
          if (!match || scope !== 'real' || match[1] !== conversationId ||
              documentId !== historyId('archive', 'real', sourcePath) || !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) || start < 0 || end <= start || end > conversationPageChars) continue;
          try {
            const saved = await safePageFile(root, sourcePath);
            if (!saved) continue;
            const markdown = await readFile(saved.file, 'utf8');
            if (historyId(markdown) !== contentHash) continue;
            const chars = Array.from(markdown);
            if (end > chars.length) continue;
            const piece = chars.slice(start, end).join('');
            const focus = phrases.findLast(phrase => piece.includes(phrase));
            if (lexical && !focus && !termsWanted.some(term => piece.toLowerCase().includes(term))) continue;
            const key = documentId + ':' + start;
            const hit = matches.get(key) ?? { conversationId, ranks: {} };
            if (hit.ranks[channel] !== undefined) continue;
            hit.ranks[channel] = rank++;
            if (!lexical) bestDenseScore ??= point.score;
            const snippet = excerpt(piece, query, 420, lexical ? focus ?? query.trim() : undefined);
            const before = chars.slice(0, start + snippet.offset).join('');
            const speaker = Array.from(before.matchAll(/^### (用户|助手)\r?$/gm)).at(-1)?.[1];
            hit.snippet = { documentId, date: match[3], excerpt: snippet.text, ...(speaker ? { speaker } : {}) };
            matches.set(key, hit);
          } catch { /* A point may outlive its readable, verified source page. */ }
        }
      }
      const rrf = hit => Object.values(hit.ranks).reduce((sum, rank) => sum + 1 / (61 + rank), 0);
      const conversations = new Set(), snippets = [];
      for (const hit of [...matches.values()].sort((a, b) => rrf(b) - rrf(a)).slice(0, 8)) {
        if (conversations.has(hit.conversationId)) continue;
        conversations.add(hit.conversationId);
        snippets.push(hit.snippet);
        if (snippets.length === 2) break;
      }
      return snippets;
    },
    async search({ query = '', date = null, kind = null, limit = 10, scope = realScope, cursor } = {}) {
      await refresh();
      // When a mounted archive cannot be read completely, do not present a cached
      // document as if its source had just been checked.
      const searchKind = archiveStatus.available ? kind : (kind === 'archive' ? 'unavailable' : 'turn');
      const code = historyIdentifier(query);
      // An old FTS-only cursor cannot resume the new two-part ordering.
      const fingerprint = historyId(store.id, scopeKey(scope), query, date, searchKind, systemTimeZone(),
        ...(code ? ['identifier-v1'] : []));
      const after = readSearchCursor(cursor, fingerprint, query, code);
      const rows = store.history.search(query, { date, kind: searchKind, limit: limit + 1, scope, after });
      const page = rows.slice(0, limit);
      const hits = page.map(row => {
        const exact = row.search_order === 'identifier';
        const snippet = exact ? excerptAt(row.text, identifierPosition(row.text, code)) : excerpt(row.text, query);
        return { ...source(row, row.source_path && store.volumes?.describe(row.source_path)), excerpt: snippet.text, offset: snippet.offset,
          ...(code ? { identifierMatch: exact ? 'exact' : 'similar' } : {}) };
      });
      const last = page.at(-1);
      const nextCursor = rows.length > limit ? Buffer.from(JSON.stringify({ fingerprint, order: last.search_order,
        rank: last.rank, eventAt: last.event_at, id: last.id })).toString('base64url') : null;
      const coverage = coverageFor(scope);
      return { hits, nextCursor, scope, coverage, archives: archiveStatus,
        calendar: { filterOffset: dayOffset(date || localDate(Date.now())),
          earliestOffset: dayOffset(coverage.earliest), latestOffset: dayOffset(coverage.latest) },
        boundary: '仅检索已保存的文字副本和当前冷档；未保存、已截断或未导入的历史不在覆盖范围。' };
    },
    async expand({ documentId, contentHash, offset = 0, maxChars = 2500, scope = realScope }) {
      await refresh();
      const row = store.history.get(documentId);
      if (!row || row.scope_key !== scopeKey(scope) || (row.kind === 'archive' && !archiveStatus.available)) throw new HistoryError(404, '原文不可用或不在当前记忆模式。');
      if (contentHash !== undefined) {
        if (typeof contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(contentHash)) throw new HistoryError(400, '原文版本 contentHash 无效。');
        // Verify the same immutable row we slice below. A replacement may be
        // shorter than the old offset, but a version conflict still comes first.
        if (contentHash !== row.content_hash) throw new HistoryError(409, '原文版本已变化，请重新查找并打开最新原文。');
      }
      const chars = Array.from(row.text);
      if (offset > chars.length) throw new HistoryError(400, '展开位置超出原文范围。');
      if (row.kind === 'archive' && offset > 0 && contentHash === undefined)
        throw new HistoryError(409, '分段展开归档需要上一页或搜索结果中的 contentHash，请从头重新打开。');
      const end = Math.min(chars.length, offset + maxChars);
      return { ...source(row, row.source_path && store.volumes?.describe(row.source_path)), text: chars.slice(offset, end).join(''), offset,
        nextOffset: end < chars.length ? end : null, totalChars: chars.length,
        historical: true };
    },
  };
}
