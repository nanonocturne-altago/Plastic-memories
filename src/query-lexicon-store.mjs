import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadQueryLexicon, parseQueryLexicon } from './query-lexicon.mjs';

export class LexiconError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const conflict = () => new LexiconError(409, '词表配置已变化，请核对最新状态后重试。');
const digest = text => createHash('sha256').update(text).digest('hex');
const keyOf = pack => pack.id + ':' + pack.version;
const stateKey = 'query_lexicon_state';

// Object field order and indentation are portable. Array order determines expansion priority.
function record(pack) {
  const { schemaVersion, id, version, locale, name } = pack;
  const entries = pack.entries.map(({ id, aliases, addSearchTerms }) => ({ id, aliases, addSearchTerms }));
  const json = JSON.stringify({ schemaVersion, id, version, locale, name, entries });
  return { json, meta: { id, version, name, count: entries.length, sha256: digest(json), disabledEntries: [] } };
}

function parse(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) throw new LexiconError(400, '查询词表 $：需要 UTF-8 JSON 文本。');
  try { return parseQueryLexicon(Buffer.from(text)); }
  catch (error) { throw new LexiconError(400, error.message); }
}

export function openQueryLexicons(db, transaction) {
  const read = db.prepare('SELECT value FROM settings WHERE name=?');
  const write = db.prepare('INSERT OR REPLACE INTO settings(name,value) VALUES(?,?)');
  let fallback, poolConfig;
  function state() {
    const row = read.get(stateKey);
    if (row) return JSON.parse(row.value);
    return { configRev: 0, active: fallback ? keyOf(fallback.meta) : null, draft: null,
      versions: fallback ? [structuredClone(fallback.meta)] : [] };
  }
  function version(s, key) {
    const meta = s.versions.find(item => keyOf(item) === key);
    if (!meta) throw new LexiconError(400, '请选择该池已保存的词表版本。');
    return meta;
  }
  function content(key) {
    const row = read.get('query_lexicon_pack:' + key);
    if (row) return row.value;
    if (fallback && keyOf(fallback.meta) === key) return fallback.json;
    throw Error('缺少已登记的词表内容。');
  }
  function effective(s, key) {
    if (!key) return undefined;
    const meta = version(s, key), pack = parse(content(key));
    return { ...pack, entries: pack.entries.filter(entry => !meta.disabledEntries.includes(entry.id)) };
  }
  function view(s) {
    const describe = key => key ? { ...version(s, key), entries: parse(content(key)).entries } : null;
    return { pool: poolConfig.companion, configRev: s.configRev, fromStatic: s.configRev === 0 && Boolean(fallback),
      active: describe(s.active), draft: describe(s.draft), versions: s.versions };
  }
  function select(s, body, defaultKey) {
    if (body.id === undefined && body.version === undefined) {
      if (!defaultKey) throw new LexiconError(400, '请选择词表或先导入草稿。');
      return defaultKey;
    }
    if (typeof body.id !== 'string' || !Number.isSafeInteger(body.version)) throw new LexiconError(400, '需要词表 ID 和版本。');
    const key = keyOf(body);
    version(s, key);
    return key;
  }
  function mutate(body) {
    const incoming = body.action === 'stage' ? record(parse(body.text)) : null;
    const receipt = digest(JSON.stringify([body.expectedConfigRev, body.action, incoming?.meta.sha256,
      body.id, body.version, body.entryId, body.enabled]));
    const next = transaction(() => {
      const s = state();
      if (!Number.isSafeInteger(body.expectedConfigRev) || body.expectedConfigRev < 0)
        throw new LexiconError(400, '需要有效的 expectedConfigRev。');
      if (s.configRev !== body.expectedConfigRev) {
        if (s.lastWrite === receipt) return s;
        throw conflict();
      }
      const before = JSON.stringify(s);
      switch (body.action) {
        case 'stage': {
          const key = keyOf(incoming.meta), previous = s.versions.find(item => keyOf(item) === key);
          if (previous && previous.sha256 !== incoming.meta.sha256)
            throw new LexiconError(409, '相同词表 ID 和版本已有不同内容，请提高版本号。');
          if (!previous) {
            s.versions.push(incoming.meta);
            write.run('query_lexicon_pack:' + key, incoming.json);
          }
          s.draft = key;
          break;
        }
        case 'activate':
        case 'rollback':
          s.active = select(s, body, body.action === 'activate' ? s.draft : null);
          if (s.active === s.draft) s.draft = null;
          break;
        case 'deactivate': s.active = null; break;
        case 'discard': s.draft = null; break;
        case 'toggle': {
          const meta = version(s, s.active);
          if (typeof body.enabled !== 'boolean' || !parse(content(s.active)).entries.some(e => e.id === body.entryId))
            throw new LexiconError(400, '需要生效词表中的条目及其启用状态。');
          const disabled = new Set(meta.disabledEntries);
          if (body.enabled) disabled.delete(body.entryId);
          else disabled.add(body.entryId);
          meta.disabledEntries = [...disabled];
          break;
        }
        default: throw new LexiconError(400, '未知词表操作。');
      }
      if (JSON.stringify(s) === before && !(s.configRev === 0 && body.action === 'deactivate')) return s;
      if (s.configRev === 0 && fallback) write.run('query_lexicon_pack:' + keyOf(fallback.meta), fallback.json);
      s.configRev++;
      s.lastWrite = receipt;
      write.run(stateKey, JSON.stringify(s));
      return s;
    });
    poolConfig.queryLexicon = effective(next, next.active);
    return view(next);
  }
  return {
    async initialize(config) {
      poolConfig = config;
      if (!read.get(stateKey) && config.configDir) {
        const path = join(config.configDir, 'lexicons', config.companion + '.json');
        try { fallback = record(await loadQueryLexicon(path)); }
        catch (error) { if (error.code !== 'ENOENT') throw Error(path + '：' + error.message, { cause: error }); }
      }
      const s = state();
      config.queryLexicon = effective(s, s.active);
    },
    get: () => view(state()),
    revision: () => state().configRev,
    export(body) {
      const s = state();
      const key = select(s, body, body.target === 'draft' ? s.draft : s.active);
      const text = content(key);
      parse(text);
      return { text, configRev: s.configRev };
    },
    comparison(body) {
      const s = state();
      if (body.expectedConfigRev !== undefined && body.expectedConfigRev !== s.configRev) throw conflict();
      return { configRev: s.configRev, current: effective(s, s.active), candidate: effective(s, select(s, body, s.draft)) };
    },
    mutate,
  };
}
