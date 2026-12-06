import { previewContext } from './context.mjs';
import { limits } from './config.mjs';
import { LexiconError } from './query-lexicon-store.mjs';

const fields = {
  get: [], stage: ['text'], toggle: ['entryId', 'enabled'], activate: ['id', 'version'],
  rollback: ['id', 'version'], deactivate: [], discard: [], export: ['target', 'id', 'version'],
  preview: ['query', 'id', 'version'],
};

function rows(result) {
  const facts = [], evidence = [];
  for (const row of [...result.memories, ...result.openThreads]) {
    const { key, revision, text } = row;
    facts.push({ key, revision, text });
    for (const source of row.evidence ?? []) {
      const { sessionId, turnId, documentId, speaker, quote, status } = source;
      evidence.push({ key, revision, sessionId, turnId, documentId, speaker, quote, status });
    }
  }
  return { facts, evidence };
}

function difference(left, right) {
  const absent = (items, other) => {
    const seen = new Set(other.map(item => JSON.stringify(item)));
    return items.filter(item => !seen.has(JSON.stringify(item)));
  };
  return { facts: absent(left.facts, right.facts), evidence: absent(left.evidence, right.evidence) };
}

export async function queryLexiconAction(body, config, store, index, scope) {
  const { action } = body;
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || Object.keys(body).some(key =>
    !['action', 'expectedConfigRev', ...fields[action]].includes(key))) throw new LexiconError(400, '无效的词表操作或字段。');
  const lexicons = store.lexicons;
  if (action === 'get') return lexicons.get();
  if (action === 'export') {
    if (body.target !== undefined && !['active', 'draft'].includes(body.target)) throw new LexiconError(400, '无效的导出目标。');
    return lexicons.export(body);
  }
  if (action !== 'preview') return lexicons.mutate(body);
  if (typeof body.query !== 'string' || !body.query.trim() || Array.from(body.query).length > limits.query)
    throw new LexiconError(400, '请填写有效的试跑问句。');
  const { configRev, current, candidate } = lexicons.comparison(body);
  // Both arms use the applied viewer scope and its ordinary recall permissions.
  // The console has no chat-session grant to open raw history. Vector input is identical.
  let vectorRead;
  const reader = { search(query, scope, options) {
    return vectorRead ??= (index.searchChannels ?? index.search).call(index, query, scope, { ...options, readOnly: true });
  } };
  const compare = pack => previewContext(body.query, { ...config, queryLexicon: pack }, store, reader, scope);
  const [before, after] = await Promise.all([compare(current), compare(candidate)]);
  if (lexicons.revision() !== configRev) throw new LexiconError(409, '试跑期间配置已变化，请重新试跑。');
  const first = rows(before), second = rows(after);
  return { pool: config.companion, configRev, scope, current: before.trace?.lexicon ?? null,
    candidate: after.trace?.lexicon ?? null, added: difference(second, first), removed: difference(first, second) };
}
