import { open } from 'node:fs/promises';
import { terms } from './text.mjs';

const byteLimit = 64 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,48}$/u;

function requireField(valid, path, message) {
  if (!valid) throw new Error('查询词表 ' + path + '：' + message);
}

function fields(value, path, names) {
  requireField(value && typeof value === 'object' && !Array.isArray(value), path, '需要对象');
  for (const key of Object.keys(value)) requireField(names.includes(key), path + '.' + key, '未知字段');
  for (const key of names) requireField(Object.hasOwn(value, key), path + '.' + key, '缺少字段');
}

function word(value, path, limit) {
  requireField(typeof value === 'string' && value.length && value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value)
    && Array.from(value).length <= limit, path, '需要 1–' + limit + ' 个有效码点的文本，首尾不能有空白');
}

export function parseQueryLexicon(bytes) {
  requireField(bytes instanceof Uint8Array && bytes.byteLength <= byteLimit, '$', '需要不超过 64 KiB 的 UTF-8 JSON');
  let pack;
  try { pack = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('查询词表 $：无效的 UTF-8 或 JSON'); }
  fields(pack, '$', ['schemaVersion', 'id', 'version', 'locale', 'name', 'entries']);
  requireField(pack.schemaVersion === 1, '$.schemaVersion', '需要版本 1');
  requireField(typeof pack.id === 'string' && identifier.test(pack.id), '$.id', '无效的词表 ID');
  requireField(Number.isSafeInteger(pack.version) && pack.version > 0, '$.version', '需要正安全整数');
  requireField(pack.locale === 'zh', '$.locale', '需要 zh');
  word(pack.name, '$.name', 60);
  requireField(Array.isArray(pack.entries) && pack.entries.length, '$.entries', '需要非空数组');
  const ids = new Set(), owners = new Map();
  let aliases = 0;
  for (const [i, entry] of pack.entries.entries()) {
    const path = '$.entries[' + i + ']';
    fields(entry, path, ['id', 'aliases', 'addSearchTerms']);
    requireField(typeof entry.id === 'string' && identifier.test(entry.id) && !ids.has(entry.id), path + '.id', '无效或重复的条目 ID');
    ids.add(entry.id);
    for (const key of ['aliases', 'addSearchTerms']) {
      const values = entry[key], at = path + '.' + key;
      requireField(Array.isArray(values) && values.length, at, '需要非空数组');
      if (key === 'addSearchTerms') requireField(values.length <= 4, at, '每条最多 4 个追加词');
      for (const [j, value] of values.entries()) {
        const item = at + '[' + j + ']';
        word(value, item, 24);
        if (key !== 'aliases') continue;
        requireField(++aliases <= 200, item, '全包最多 200 个别名');
        requireField(!owners.has(value) || owners.get(value) === entry.id, item, '别名已属于其他条目');
        owners.set(value, entry.id);
      }
    }
  }
  return pack;
}

// Read at most one byte beyond the limit, even if a file grows during a read.
export async function loadQueryLexicon(path) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(byteLimit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return parseQueryLexicon(buffer.subarray(0, size));
  } finally { await file.close(); }
}

export function expandQuery(pack, query, originalTokens = terms(query), eligible = true) {
  if (!pack) return;
  const matchedEntryIds = [], addedTerms = [], tokens = new Set(originalTokens.slice(0, 32));
  // Keep the existing FTS budget and leave all original tokens ahead of additions.
  if (eligible && query.length <= 512) {
    for (const entry of pack.entries) {
      if (!entry.aliases.some(alias => query.includes(alias))) continue;
      matchedEntryIds.push(entry.id);
      for (const term of entry.addSearchTerms) {
        if (addedTerms.length >= 8 || addedTerms.includes(term)) continue;
        const extra = terms(term).filter(token => !tokens.has(token));
        if (!extra.length || tokens.size + extra.length > 32) continue;
        addedTerms.push(term);
        for (const token of extra) tokens.add(token);
      }
    }
  }
  return { lexiconId: pack.id, lexiconVersion: pack.version, matchedEntryIds, addedTerms };
}
