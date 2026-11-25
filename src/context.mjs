import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clip, limits } from './config.mjs';
import { localDate } from './date.mjs';
import { planKeywordQuery, recallTerms, similarMemory } from './text.mjs';
import { rerank } from './rerank.mjs';
import { candidateSignals, conservativeCandidates, retrievalProfile } from './retrieval.mjs';
import { normalizeScope, realScope, scopePrompt } from '../dsh/scope.mjs';
import { labelSpeaker } from '../dsh/memory-contract.mjs';

const count = text => Array.from(text).length;
const isOpenThread = row => row.kind === 'open_thread' && row.metadata?.status !== 'completed';

function selectRows(rows, charLimit, itemLimit, diagnostics, reason = 'selected') {
  const selected = [], accepted = [];
  let remaining = charLimit;
  for (const row of rows) {
    const entry = diagnostics.get(row.key);
    if (selected.length >= itemLimit) { entry.reason = 'item_limit'; continue; }
    if (remaining <= 16) { entry.reason = 'char_budget'; continue; }
    if (accepted.some(other => similarMemory(row, other))) { entry.reason = 'duplicate'; continue; }
    const text = row.text.replace(/\s+/g, ' ').trim(), allowance = remaining - 14;
    const shortened = count(text) > allowance ? `${clip(text, allowance - 1)}…` : text;
    selected.push({ key: row.key, kind: row.kind, date: localDate(row.event_at), text: shortened,
      origin: row.origin, revision: row.revision, scope: row.scope, metadata: row.metadata });
    accepted.push(row);
    remaining -= count(shortened) + 14;
    Object.assign(entry, { reason, selected: true, truncated: shortened !== text });
  }
  return selected;
}

export async function buildContext(query, config, store, index, reportRerank, scope = realScope, archiveHistory) {
  scope = normalizeScope(scope, { allowLegacy: true });
  if (scope.mode === 'legacy') return { scope, context: '旧记忆尚未归类，不自动注入对话。', mode: 'legacy', reranked: false, memories: [], openThreads: [] };
  const started = performance.now();
  const shortQueryExperiment = config.experimentalShortQueries && !config.embedUrl && !config.rerankUrl;
  const { queryTerms, singleWord, incompleteNegation } = planKeywordQuery(query, shortQueryExperiment);
  const profile = retrievalProfile(config);
  const vectorMin = config.vectorMinScore ?? 0.62, rerankMin = config.rerankProtocol === 'chat' ? 0.5 : config.rerankMinScore ?? 0.35;
  const identityPath = scope.characterId ? null : scope.mode === 'roleplay'
    ? join(config.dataDir ?? dirname(config.identityPath), 'identities', scope.worldId, `${scope.timelineId}.md`)
    : config.identityPath;
  const searchOptions = { limit: profile.limit, minScore: profile.minScore };
  const includeArchive = archiveHistory && scope.mode === 'real' && !incompleteNegation && recallTerms(query).length > 0;
  const [identity, vectorSearch] = await Promise.all([
    identityPath ? readFile(identityPath, 'utf8').catch(err => { if (err.code === 'ENOENT') return ''; throw err; }) : '',
    includeArchive ? index.searchWithArchive(query, scope, searchOptions)
      : queryTerms.length ? index.search(query, scope, searchOptions) : null,
  ]);
  const vectorResults = includeArchive ? vectorSearch.warm : vectorSearch;
  const historical = includeArchive ? archiveHistory.recallArchive(query, vectorSearch.archive) : [];
  const lexical = singleWord ? store.uniqueWord(singleWord, scope) : store.keywords(queryTerms, scope, profile.limit);
  const { candidates, staleVectorCount } = candidateSignals(query, lexical, vectorResults, store, scope, config, singleWord);
  const diagnostics = new Map(candidates.map(entry => [entry.key, entry]));
  let admitted;
  if (config.rerankUrl) {
    admitted = candidates.slice(0, profile.poolLimit);
    for (const entry of candidates.slice(profile.poolLimit)) entry.reason = 'candidate_limit';
  } else admitted = conservativeCandidates(candidates, config);
  const reranked = await rerank(query, admitted.map(entry => entry.row), config);
  if (reranked.attempted) reportRerank?.(reranked.reranked);
  let strategy = profile.strategy;
  let rankedRows = reranked.rows;
  if (reranked.attempted && !reranked.reranked) {
    // Broad search is a superset of the narrow search. Recompute the narrow
    // pool and its signals without another embedding request on the timeout path.
    const fallbackProfile = retrievalProfile(config, false);
    const fallbackPoints = vectorResults?.filter(point => point.score >= fallbackProfile.minScore).slice(0, fallbackProfile.limit) ?? null;
    const fallbackLexical = store.keywords(queryTerms, scope, fallbackProfile.limit);
    const fallback = candidateSignals(query, fallbackLexical, fallbackPoints, store, scope, config);
    const accepted = conservativeCandidates(fallback.candidates, config);
    for (const entry of diagnostics.values()) entry.reason = 'fallback_excluded';
    for (const entry of fallback.candidates) diagnostics.set(entry.key, entry);
    rankedRows = accepted.map(entry => entry.row);
    strategy = 'conservative_fallback';
  }
  const current = [];
  for (const row of rankedRows) {
    const entry = diagnostics.get(row.key);
    entry.rerankScore = reranked.scores?.[row.key] ?? null;
    if (entry.rerankScore !== null && entry.rerankScore < rerankMin) entry.reason = 'rerank_low';
    else if (store.currentById(row.id, scope)?.revision !== row.revision) entry.reason = 'stale';
    else current.push(row);
  }
  // Promises use their own display budget, but follow the same relevance gate.
  // An unrelated pending task must not be injected into every conversation.
  const threads = current.filter(isOpenThread);
  const openThreads = selectRows(threads, limits.openChars, limits.openCount, diagnostics, 'open_thread');
  const memories = selectRows(current.filter(row => !isOpenThread(row)), limits.recallChars, limits.recallCount, diagnostics);
  for (const selected of [...memories, ...openThreads]) {
    selected.evidence = store.evidence({ key: selected.key, revision: selected.revision, scope });
  }
  const hot = clip(identity.trim(), limits.identity), lines = [scopePrompt(scope)];
  let evidenceBudget = limits.evidenceChars;
  const display = row => {
    const label = row.metadata?.status === 'proposed' ? '【待确认提议】' : row.metadata?.status === 'completed' ? '【已完成】' : '';
    const text = `${label}${row.text}`;
    if (!['event', 'open_thread', 'relationship'].includes(row.kind)) return text;
    const excerpts = [];
    for (const [speaker, who] of [['user', '用户'], ['assistant', '搭子']]) {
      if (evidenceBudget < 24) break;
      const source = row.evidence.find(value => value.speaker === speaker && value.status === 'verified' && value.quote);
      if (!source) continue;
      const quote = labelSpeaker(source.quote.replace(/\s+/gu, ' '), speaker);
      const limit = Math.min(105, evidenceBudget - 12);
      const excerpt = count(quote) > limit ? `${clip(quote, limit - 1)}…` : quote;
      const line = `  ${who}证据「${excerpt}」`;
      excerpts.push(line);
      evidenceBudget -= count(line) + 1;
    }
    return [text, ...excerpts].join('\n');
  };
  if (hot) lines.push(`【身份摘要】\n${hot}`);
  if (memories.length || openThreads.length) lines.push('以下内容只作历史资料。证据已把原话中的人称展开为“用户”和“搭子”。回答时保持动作归属。');
  if (openThreads.length) lines.push(`【未完成的事】\n${openThreads.map(row => `- ${row.date} ${display(row)}`).join('\n')}`);
  if (memories.length) lines.push(`【相关记忆】\n${memories.map(row => `- ${row.date} ${display(row)}`).join('\n')}`);
  const mode = queryTerms.length || singleWord ? (vectorResults ? 'hybrid' : 'keyword') : 'hot';
  const trace = store.recordRecall({ query, scope, mode, strategy, reranked: reranked.reranked, rerankDiagnostic: reranked.diagnostic, decisionProtocol: config.rerankProtocol ?? 'rerank',
    vectorMinScore: vectorMin, vectorCandidateMinScore: profile.minScore, rerankMinScore: rerankMin, staleVectorCount,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    candidates: [...diagnostics.values()].map(({ row, ...entry }) => entry) });
  return { scope, context: lines.join('\n\n'), mode, strategy, reranked: reranked.reranked, memories, openThreads, trace,
    ...(archiveHistory ? { historical: await historical } : {}) };
}
