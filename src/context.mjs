import { assessSelection, eligibleRequest, equivalent, indexReady, snapshotValid } from './adaptive.mjs';
import { assembleContext } from './context-views.mjs';
import { publishingPack } from '../dsh/domain-packs.mjs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clip, defaultBudgets, limits } from './config.mjs';
import { localDate } from './date.mjs';
import { expandQuery } from './query-lexicon.mjs';
import { planKeywordQuery, recallTerms, similarMemory, terms } from './text.mjs';
import { rerank } from './rerank.mjs';
import { otherObject, compatibleTitle, candidateSignals, conservativeCandidates, decisionView, historyWitness, normalizeDecisionQuery, previousDecisionWitness, qualifiedSubject, questionTopics, retrievalProfile, topicWitnesses, wantsPreviousValue } from './retrieval.mjs';
import { matchStatement, sourceStatements } from '../dsh/source-statements.mjs';
import { normalizeScope, realScope, scopePrompt } from '../dsh/scope.mjs';
import { labelSpeaker, manualRevisionLabel, sourceBasisOf, sourceLabel, unsupportedPrecision } from '../dsh/memory-contract.mjs';
import { currentDecisionTarget, checkCurrentDecision } from './decision-history.mjs';

const count = text => Array.from(text).length;
// Escape the tag prefix even when the character budget cuts off its closing bracket.
const safeReminderText = text => String(text).replace(/<\/system-reminder\b/gi, tag => '<\\' + tag.slice(1));
const isOpenThread = row => row.kind === 'open_thread' && row.metadata?.status !== 'completed';

function rowLabel(row) {
  const status = row.metadata?.status === 'proposed' ? '【待确认提议】' : row.metadata?.status === 'completed' ? '【已完成】' : '';
  const role = row.metadata?.relation === 'character.setting' ? '【用户写入的角色设定】' : '';
  return status + role + sourceLabel(row) + manualRevisionLabel(row);
}

function fitReminderBody(text, allowance) {
  if (count(safeReminderText(text)) <= allowance) return text;
  const chars = Array.from(text).slice(0, allowance - 1);
  // Keep the API excerpt verbatim; only its displayed form pays for escapes.
  let excerpt = chars.join('') + '…';
  let excess = count(safeReminderText(excerpt)) - allowance;
  while (excess > 0) {
    chars.length -= excess;
    excerpt = chars.join('') + '…';
    excess = count(safeReminderText(excerpt)) - allowance;
  }
  return excerpt;
}

// Direct descriptions can support the same query across several sentences.
// A single reference in a long list should not win by matching filler words.
function repeatedSupport(text, matched) {
  const seen = new Set(), repeated = new Set();
  const wanted = new Set(matched);
  for (const sentence of new Set(text.split(/[。！？!?；;\n]/u))) {
    for (const term of recallTerms(sentence)) {
      if (!wanted.has(term)) continue;
      if (seen.has(term)) repeated.add(term);
      seen.add(term);
    }
  }
  return repeated.size;
}

// Break close ties only when the display budget forces a choice. Repeated
// boilerplate contributes one vote shared by the rows that contain it. Keep
// the rows themselves intact: a different number or negation can matter.
function orderForBudget(rows, budget, diagnostics, pinned, story, reverse = false) {
  if (rows.length < 2 || (!reverse && rows.length <= budget.recallCount
      && rows.reduce((n, row) => n + 14 + count(rowLabel(row)) + count(safeReminderText(row.text)), 0) <= budget.recallChars)) return rows;
  const ordered = [];
  const used = new Set();
  const info = row => diagnostics.get(row.key);
  const eligible = row => !pinned.has(row.key) && (story || info(row).lexicalAnchor || info(row).coverage === 1)
    && info(row).matchedTerms?.length && info(row).vectorScore === null;
  for (let start = 0; start < rows.length;) {
    const first = rows[start++];
    const group = [first];
    // The admission score includes at most 0.01 for recency. A millisecond
    // of write order should not decide which part of the same subject fits.
    while (eligible(first) && start < rows.length && eligible(rows[start])
        && (info(first).lexicalAnchor && info(rows[start]).lexicalAnchor
          || Math.abs(info(first).admissionScore - info(rows[start]).admissionScore) <= 0.01)) {
      group.push(rows[start++]);
    }
    if (reverse) {
      // Exercise the same interchangeable groups even when the whole list fits.
      if (!pinned.has(first.key)) {
        while (start < rows.length && !pinned.has(rows[start].key)
            && info(group.at(-1)).admissionScore === info(rows[start]).admissionScore) group.push(rows[start++]);
      }
      group.reverse();
    }
    if (group.length === 1) {
      ordered.push(first);
      for (const term of info(first).matchedTerms ?? []) used.add(term);
      continue;
    }
    const frequency = new Map();
    const options = group.map(row => {
      const terms = recallTerms(row.text);
      for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      const matched = info(row).matchedTerms;
      const support = story ? 0 : repeatedSupport(row.text, matched);
      return { row, terms, matched, support, proposed: row.metadata?.status === 'proposed' };
    });
    for (const option of options) {
      const weight = option.terms.reduce((sum, term) => sum + 1 / frequency.get(term), 0);
      option.distinct = (weight + (option.row.importance ?? 0.5)) / (option.terms.length + 1);
    }
    while (options.length) {
      for (const item of options) item.gain = item.matched.filter(t => !used.has(t)).length;
      options.sort((a, b) => a.proposed - b.proposed || b.support - a.support || b.gain - a.gain || b.distinct - a.distinct);
      const next = options.shift();
      for (const term of next.matched) used.add(term);
      ordered.push(next.row);
    }
  }
  return ordered;
}

function selectRows(rows, charLimit, itemLimit, diagnostics, attachEvidence, reason = 'selected') {
  const selected = [], accepted = [];
  let remaining = charLimit;
  for (const row of rows) {
    const entry = diagnostics.get(row.key);
    if (selected.length >= itemLimit) { entry.reason = 'item_limit'; continue; }
    if (remaining <= 16) { entry.reason = 'char_budget'; continue; }
    if (accepted.some(other => similarMemory(row, other))) { entry.reason = 'duplicate'; continue; }
    const result = { key: row.key, kind: row.kind, date: localDate(row.event_at), text: row.text,
      origin: row.origin, revision: row.revision, scope: row.scope, metadata: row.metadata };
    attachEvidence(result);
    const overhead = 14 + count(rowLabel(result)); // Date, list marker, newline and attribution.
    const allowance = remaining - overhead;
    if (allowance < 1) { entry.reason = 'char_budget'; continue; }
    const text = result.text.replace(/\s+/g, ' ').trim();
    const shortened = fitReminderBody(text, allowance);
    result.text = shortened;
    selected.push(result);
    accepted.push(row);
    remaining -= count(safeReminderText(shortened)) + overhead;
    // A story rule or a topic witness can supply a row outside the ranked pool.
    // Use the revision of the row we actually selected on every path.
    Object.assign(entry, { reason, selected: true, revision: result.revision, truncated: shortened !== text });
    if (row.witness || result.sourceProjection || row.text !== entry.row.text) entry.projected = true;
  }
  return selected;
}

export async function buildContext(...args) {
  return (await buildContextViews(...args)).full;
}

export function buildContextViews(query, config, store, index, reportRerank, scope = realScope, archiveHistory, allowHistoryEvidence = false, refreshArchive = archiveHistory?.refresh, decisionOnlyFor, allowSemantic = true) {
  return recallContext(query, config, store, index, { reportRerank, scope, archiveHistory, allowHistoryEvidence,
    refreshArchive, decisionOnlyFor, allowSemantic });
}

export async function previewContext(query, config, store, index, scope) {
  return (await recallContext(query, config, store, index, { scope, persistTrace: false })).full;
}

function prepare(request, profile, vectorSearch, checking = false) {
  const { query, scope, store, config, decisionOnlyFor, terms: { queryTerms, singleWord, prefixes, incompleteNegation } } = request;
  let poolsOK = false;
  const vectorResults = Array.isArray(vectorSearch) ? vectorSearch : vectorSearch?.warm ?? null;
  // A tool-generated follow-up may use different words. Match only the user's question.
  const original = decisionOnlyFor ?? query;
  const subjectMatches = qualifiedSubject(original);
  const shortOriginal = config.queryLexicon && planKeywordQuery(original, true);
  const expandable = !singleWord && !incompleteNegation && !shortOriginal?.singleWord && !shortOriginal?.incompleteNegation
    && !/^\s*\p{Script=Han}[？?！!。\s]*$/u.test(original);
  const expansion = expandQuery(config.queryLexicon, original, queryTerms, expandable);
  const addedTerms = expansion?.addedTerms ?? [];
  // When the question explicitly names an owner, a shared attribute alone is insufficient.
  const askedOwner = addedTerms.length ? currentDecisionTarget(original)?.owner.replace(/^(?:这次|本次|此次)(?=.{2})/u, '') : null;
  function keywordSignals(limit, points, exactWord) {
    const lexical = exactWord ? store.uniqueWord(exactWord, scope) : store.keywords(queryTerms, scope, limit, false, prefixes);
    const expanded = addedTerms.length ? store.keywords([...new Set(addedTerms.flatMap(terms))], scope, limit) : [];
    poolsOK = lexical.length < limit && expanded.length < limit && (vectorSearch?.warmBm25?.length ?? 0) < limit;
    return candidateSignals(query, lexical, points, store, scope, config, exactWord, addedTerms, expanded,
      vectorSearch?.warmBm25?.slice(0, limit), original, subjectMatches);
  }
  const { candidates, staleVectorCount } = keywordSignals(profile.limit, vectorResults, singleWord);
  // Recheck traceable agent writes from older adapters as well. Manual console
  // revisions retain their own authority; this check reads only fact evidence.
  const evidenceDecisions = new Map();
  const supported = entry => {
    const row = entry.row;
    if (!row.session_id || !/(?:次|回|趟|场|考虑|犹豫)/u.test(row.text)) return true;
    if (!evidenceDecisions.has(row.id)) {
      const quotes = store.evidence(row).filter(e => e.status === 'verified' && (scope.mode !== 'real' || e.speaker === 'user'));
      const manual = store.revisionAction(row.key, row.revision, scope)?.startsWith('manual_');
      evidenceDecisions.set(row.id, manual || !quotes.length || !unsupportedPrecision(row.text, quotes));
    }
    return evidenceDecisions.get(row.id);
  };
  const { publishingCompat } = config;
  const pack = publishingPack(publishingCompat);
  const topics = questionTopics(normalizeDecisionQuery(query, publishingCompat), publishingCompat);
  const competition = checking ? new Map() : undefined;
  const { witnesses, decisions } = topicWitnesses(topics, store, scope, config, query, subjectMatches, competition);
  for (const [topic, entry] of witnesses) if (!supported(entry)) { witnesses.delete(topic); decisions.delete(topic); }
  const previous = [...decisions.values()].some(decision => wantsPreviousValue(query, decision.subject, publishingCompat));
  const prioritize = entries => {
    const result = new Map();
    for (const entry of [...witnesses.values(), ...entries.filter(supported)]) if (!result.has(entry.key)) result.set(entry.key, entry);
    return [...result.values()];
  };
  const diagnostics = new Map(candidates.map(entry => [entry.key, entry]));
  let admitted;
  if (config.rerankUrl && !checking) {
    const eligible = candidates.filter(entry => {
      if (entry.subjectConflict) entry.reason = 'no_topic_evidence';
      return !entry.subjectConflict;
    });
    admitted = eligible.slice(0, profile.poolLimit);
    for (const entry of eligible.slice(profile.poolLimit)) entry.reason = 'candidate_limit';
  } else admitted = conservativeCandidates(candidates, config);
  const pool = prioritize(admitted).slice(0, profile.poolLimit);
  for (const entry of witnesses.values()) if (!diagnostics.has(entry.key)) diagnostics.set(entry.key, entry);
  return { ...request, candidates, staleVectorCount, diagnostics, admitted, pool, supported, subjectMatches,
    addedTerms, expansion, askedOwner, pack, publishingCompat, topics, witnesses, decisions, previous,
    keywordSignals, prioritize, vectorResults, competition, poolsOK };
}

async function rank(plan, profile, reportRerank) {
  const { query, pool, config, vectorResults, vectorMin, conservativeProfile, keywordSignals, prioritize,
    diagnostics, terms: { singleWord } } = plan;
  const reranked = await rerank(query, pool.map(entry => entry.row), config);
  if (reranked.attempted) reportRerank?.(reranked.reranked);
  let strategy = profile.strategy;
  let rankedRows = reranked.rows;
  if (reranked.attempted && !reranked.reranked) {
    // Broad search is a superset of the narrow search. Recompute the narrow
    // pool and its signals without another embedding request on the timeout path.
    const fallbackPoints = vectorResults?.filter(point =>
      Number.isFinite(point.score) && point.score >= vectorMin && point.score <= 1
    ).slice(0, conservativeProfile.limit) ?? null;
    const fallback = keywordSignals(conservativeProfile.limit, fallbackPoints, singleWord);
    const accepted = conservativeCandidates(fallback.candidates, config);
    for (const entry of diagnostics.values()) entry.reason = 'fallback_excluded';
    for (const entry of fallback.candidates) diagnostics.set(entry.key, entry);
    rankedRows = prioritize(accepted).map(entry => entry.row);
    strategy = 'conservative_fallback';
  }
  return { reranked, rankedRows, strategy };
}

function select(plan, { reranked, rankedRows }, reverse = false) {
  const { query, store, scope, budget, decisions, witnesses, publishingCompat, pack, rerankMin,
    subjectMatches, askedOwner, evidenceMin, topics } = plan;
  const diagnostics = plan.competition
    ? new Map([...plan.diagnostics].map(([key, entry]) => [key, { ...entry }])) : plan.diagnostics;
  const current = [];
  const decisionRows = new Map(), witnessKeys = new Set([...witnesses.values()].map(entry => entry.key));
  for (const [topic, decision] of decisions) {
    const view = decisionView(decision, wantsPreviousValue(query, decision.subject, publishingCompat), store, scope, pack);
    const otherTopics = [...witnesses].filter(([other, entry]) => other !== topic && !decisions.has(other) && entry.key === decision.entry.key);
    for (const [other] of otherTopics) {
      const clauses = decision.entry.row.text.split(/[。；;]/u).filter(part =>
        part && !part.includes(decision.subject) && recallTerms(other).some(term => part.includes(term)));
      if (clauses.length) view.text += ' ' + clauses.join('。') + '。';
    }
    const prior = decisionRows.get(decision.entry.key);
    if (prior) { prior.text += ' ' + view.text; prior.evidence.push(...view.evidence); }
    else decisionRows.set(decision.entry.key, view);
  }
  const directedLookup = topics.length > 0 && !/原文|原话|原句|逐字|历史|旧记录|归档|当时怎么说|记住|记一下|帮我记|记[下来到在为作进]|保存|写入|更正|忘掉|忘记|删除|\b(?:save|remember|forget|delete|update)\b/iu.test(query);
  for (const row of rankedRows) {
    const entry = diagnostics.get(row.key);
    entry.rerankScore = reranked.scores?.[row.key] ?? null;
    if (entry.rerankScore !== null && entry.rerankScore < rerankMin) entry.reason = 'rerank_low';
    else if (store.currentById(row.id, scope)?.revision !== row.revision) entry.reason = 'stale';
    else if (subjectMatches && !subjectMatches(row.text)) entry.reason = 'no_topic_evidence';
    else if (askedOwner && entry.lexiconRank >= 0 && !witnessKeys.has(row.key)
        && !row.text.includes(askedOwner + '的') && !(askedOwner.startsWith('《') && row.text.includes(askedOwner))) {
      entry.reason = 'no_topic_evidence';
    } else if (entry.lexiconOnly && !witnessKeys.has(row.key) && !entry.matchedTerms.length) entry.reason = 'no_topic_evidence';
    else if (!witnessKeys.has(row.key) && (!compatibleTitle(query, row.text)
        || (directedLookup && (query.includes('《') || otherObject(query, pack))))) entry.reason = 'no_topic_evidence';
    else if (decisionRows.has(row.key)) current.push({ ...row, text: decisionRows.get(row.key).text });
    else if (!witnessKeys.has(row.key) && [...decisions.values()].some(d => row.text.includes(d.subject))) {
      entry.reason = 'superseded_for_topic';
    } else if (directedLookup && !witnesses.size && entry.rerankScore === null && !entry.matchedTerms.length
        && entry.vectorScore !== null && evidenceMin - entry.vectorScore > Number.EPSILON * evidenceMin) {
      // Allow for rounding at the inclusive boundary (e.g. 0.40 + 0.08).
      // Distinguish a marginal vector hit from a title or object conflict.
      entry.vectorEvidenceMinScore = evidenceMin;
      entry.reason = 'no_topic_evidence';
    } else current.push(row);
  }
  // Promises use their own display budget, but follow the same relevance gate.
  // An unrelated pending task must not be injected into every conversation.
  const story = scope.mode === 'roleplay';
  const asksProgress = story && /(?:(?:最后|最新|最近|目前|现在|上次).{0,18}(?:动作|发生|落笔|写到|进展|停在|停到)|(?:剧情|故事|这一章|正文).{0,12}(?:进度|进展|写到哪|停在哪)|where did (?:we|the story) (?:stop|leave off)|latest (?:action|scene))/iu.test(query);
  const asksMeeting = story && /集合|会合|碰头|见面地点|交接点|约在|约好在哪|约(?:在)?哪里/u.test(query);
  const lastAction = asksProgress ? store.latestStoryProgress(scope) : null;
  let timelineGuidance;
  const meetings = asksMeeting ? store.storyMeetings(scope) : [];
  const priority = [...(lastAction ? [lastAction] : []), ...meetings];
  for (const row of priority.reverse()) {
    if (!diagnostics.has(row.key)) diagnostics.set(row.key, { key: row.key, row });
    const duplicate = current.findIndex(other => other.key === row.key);
    if (duplicate >= 0) current.splice(duplicate, 1);
    current.unshift(row);
  }
  const instructions = [];
  if (lastAction) instructions.push('当前剧情线最近明确记下的正文动作（按叙述回合排序）：' + lastAction.text
    + ' 回答该动作后即可收住；用户只问进度时不补述地点、工具状态或助手自行添写的细节。');
  if (asksMeeting) instructions.push(meetings.length
    ? '本线最近记下的地点约定：' + meetings[0].text + (meetings[1] ? ' 较早的约定：' + meetings[1].text : '')
      + ' 以同线用户改约的原句为据，仅答旧地点和当前地点。搭子的追问不能把该改约改为待定。单凭改约不可推得已经抵达。'
    : '请按同一剧情线的用户原句核对地点约定。');
  if (pack && asksMeeting && !meetings.length && !lastAction) {
    const legacyAction = store.latestStoryProgress(scope);
    if (legacyAction) instructions.push(pack.meetingCheckpoint(legacyAction.text));
  }
  timelineGuidance = safeReminderText(instructions.join('\n')) || undefined;
  // Unendorsed assistant scenes remain searchable as the assistant's own
  // contribution. Do not use them to answer a user-confirmation question.
  const asksAuthor = /(?:助手|搭子|你)(?:自己|当时|原来|后来|曾经|当初|之前)?(?:是怎么|怎么|如何|有没[有]?|曾)?(?:扩写|追问|提议|提过|问过|写过|续写|描写)|谁(?:扩写|追问)/u.test(query);
  const confirmedOnly = !asksAuthor && (asksProgress || asksMeeting || /用户.{0,5}确认|我.{0,4}确认|已经抵达|确实到场|是否到场|已经到场|真的到了/u.test(query));
  if (confirmedOnly) {
    for (let i = current.length - 1; i >= 0; i--) {
      const row = current[i];
      const manualAction = store.revisionAction(row.key, row.revision, scope);
      const basis = sourceBasisOf({ ...row, manualAction, evidence: store.evidence(row) });
      if (basis === 'assistant_narration' || basis === 'assistant_proposal') {
        diagnostics.get(row.key).reason = 'assistant_only';
        current.splice(i, 1);
      }
    }
  }
  function attachEvidence(selected) {
    const action = store.revisionAction(selected.key, selected.revision, scope);
    if (action?.startsWith('manual_')) selected.manualAction = action;
    selected.evidence = decisionRows.get(selected.key)?.evidence ?? store.evidence({ key: selected.key, revision: selected.revision, scope });
    if (scope.mode === 'real' && !selected.metadata?.sourceBasis && !selected.manualAction && !decisionRows.has(selected.key)
        && /[次遍回轮]|命名|起名|取名|叫作|叫做/u.test(selected.text)) {
      // Legacy projection uses only verified evidence already attached to
      // this revision. Never open archived turns to fill in a missing total.
      const witnesses = selected.evidence.filter(e => e.status === 'verified' && e.speaker === 'user' && e.quote);
      const statements = witnesses.flatMap(e => sourceStatements({ user: e.quote }, scope));
      const source = matchStatement(selected, statements);
      if (source) {
        selected.text = source.text;
        selected.metadata = { ...selected.metadata, ...source.metadata, participants: source.metadata.subject === 'pair' ? ['companion','user'] : ['user'] };
        selected.sourceProjection = 'verified_user_evidence';
      }
    }
  }
  const openThreads = selectRows(current.filter(isOpenThread), budget.openChars, budget.openCount, diagnostics, attachEvidence, 'open_thread');
  const ordinary = current.filter(row => !isOpenThread(row));
  const pinned = new Set([...witnessKeys, ...priority.map(row => row.key)]);
  const displayRows = reranked.reranked ? ordinary : orderForBudget(ordinary, budget, diagnostics, pinned, story, reverse);
  const memories = selectRows(displayRows, budget.recallChars, budget.recallCount, diagnostics, attachEvidence);
  return { current, priority, memories, openThreads, decisionRows, witnessKeys, directedLookup, timelineGuidance, diagnostics };
}

function renderer(scope, budget, diagnostics) {
  let evidenceBudget = budget.evidenceChars;
  return row => {
    // Record only evidence rendered into the service context. The host can
    // subsequently reformat or clip it. Never copy the quotes into the trace.
    const entry = diagnostics.get(row.key);
    entry.evidenceIds = [];
    const text = rowLabel(row) + safeReminderText(row.text);
    if (scope.mode !== 'roleplay' && !['event', 'open_thread', 'relationship'].includes(row.kind)) return text;
    const excerpts = [];
    for (const [speaker, who] of [['user', '用户'], ['assistant', '搭子']]) {
      if (evidenceBudget < 24) break;
      const source = row.evidence.find(value => value.speaker === speaker && value.status === 'verified' && value.quote);
      if (!source) continue;
      const raw = source.quote.replace(/\s+/gu, ' ');
      const expanded = scope.mode === 'roleplay' && row.metadata?.sourceBasis ? raw : labelSpeaker(raw, speaker);
      const quote = safeReminderText(expanded).replaceAll('」', '』');
      const limit = Math.min(105, evidenceBudget - 12);
      const excerpt = count(quote) > limit ? `${clip(quote, limit - 1)}…` : quote;
      const line = `  ${who}证据「${excerpt}」`;
      excerpts.push(line);
      if (source.evidenceId) entry.evidenceIds.push(source.evidenceId);
      else entry.evidenceIncomplete = true;
      if (excerpt !== quote) entry.evidenceTruncated = true;
      evidenceBudget -= count(line) + 1;
    }
    return [text, ...excerpts].join('\n');
  };
}

function preselect(request, search) {
  const plan = prepare(request, request.conservativeProfile, search, true);
  const rank = { rankedRows: plan.pool.map(e => e.row), strategy: 'conservative_hybrid',
    reranked: { reranked: false, attempted: false,
      diagnostic: { reason: 'adaptive_skip', attempted: false, attempts: 0, durationMs: 0 } } };
  const simulate = reverse => {
    const view = select(plan, rank, reverse);
    const display = renderer(plan.scope, plan.budget, view.diagnostics);
    for (const row of [...view.openThreads, ...view.memories]) display(row);
    return view;
  };
  const view = simulate(false), alternative = simulate(true);
  const check = assessSelection(plan, view, alternative);
  return { plan, rank, view, check };
}

async function recallContext(query, config, store, index, { reportRerank, scope, archiveHistory, allowHistoryEvidence = false,
  refreshArchive, decisionOnlyFor, allowSemantic = true, persistTrace = true }) {
  scope = normalizeScope(scope, { allowLegacy: true });
  if (scope.mode === 'legacy') {
    const full = { scope, context: '旧记忆尚未归类，不自动注入对话。', mode: 'legacy', reranked: false, memories: [], openThreads: [] };
    return { full, compact: () => full };
  }
  const budget = store.recallBudget?.()[scope.mode] ?? defaultBudgets[scope.mode];
  const started = performance.now();
  const shortQueryExperiment = config.experimentalShortQueries && !config.embedUrl && !config.rerankUrl;
  const terms = planKeywordQuery(query, shortQueryExperiment);
  const { queryTerms, singleWord, incompleteNegation } = terms;
  const conservativeProfile = retrievalProfile(config, false);
  const profile = config.rerankUrl ? retrievalProfile(config) : conservativeProfile;
  const vectorMin = conservativeProfile.minScore;
  const evidenceMin = vectorMin + (config.recallScoreMargin ?? 0.08);
  const rerankMin = config.rerankProtocol === 'chat' ? 0.5 : config.rerankMinScore ?? 0.35;
  const identityPath = scope.characterId ? null : scope.mode === 'roleplay'
    ? join(config.dataDir ?? dirname(config.identityPath), 'identities', scope.worldId, `${scope.timelineId}.md`)
    : config.identityPath;
  const searchOptions = { limit: profile.limit, minScore: profile.minScore };
  const decisionTarget = allowHistoryEvidence && currentDecisionTarget(decisionOnlyFor ?? query);
  // A tool may rephrase a fact lookup. Only the original user question can
  // authorize a targeted check. It cannot widen into a missing-topic search.
  if (decisionOnlyFor !== undefined) { allowHistoryEvidence = false; archiveHistory = undefined; }
  const includeArchive = archiveHistory && !decisionTarget && scope.mode === 'real' && !incompleteNegation && recallTerms(query).length > 0;
  const request = { query, scope, store, config, budget, terms, decisionOnlyFor, vectorMin, conservativeProfile,
    evidenceMin, rerankMin };
  const enabled = eligibleRequest(config, query, terms, scope, { decisionTarget, decisionOnlyFor, allowHistoryEvidence });
  const adaptive = enabled ? { arm: 'A2', rule: 'G1', checks: [],
    bm25Checks: 0, bm25Ms: 0, skipped: false } : null;
  function check(phase, input) {
    const elapsed = performance.now();
    const attempt = preselect(request, input);
    adaptive.checks.push({ phase, ...attempt.check.summary, ms: performance.now() - elapsed });
    return attempt.check.pass ? attempt : null;
  }
  async function localFirst() {
    if (includeArchive || !indexReady(index)) return null;
    const local = check('local', null);
    if (!local || config.qdrantBm25 === false) return local;
    if (!index.readWarmBm25) return null;
    const begin = performance.now();
    adaptive.bm25Checks++;
    const warmBm25 = await index.readWarmBm25(query, scope, conservativeProfile.limit).catch(() => null);
    adaptive.bm25Ms = performance.now() - begin;
    if (!Array.isArray(warmBm25) || !indexReady(index)) {
      adaptive.reason = 'bm25_unavailable';
      return null;
    }
    const verified = check('bm25', { warmBm25 });
    if (!verified || !equivalent(local.check, verified.check)) {
      adaptive.reason = 'bm25_changed';
      return null;
    }
    return verified;
  }
  const search = () => includeArchive ? index.searchWithArchive(query, scope, searchOptions)
    : queryTerms.length ? (index.searchChannels ?? index.search).call(index, query, scope, searchOptions) : null;
  const [identity, initial] = await Promise.all([
    identityPath ? readFile(identityPath, 'utf8').catch(err => { if (err.code === 'ENOENT') return ''; throw err; }) : '',
    enabled ? localFirst() : search(),
  ]);
  let fast = enabled ? initial : null;
  if (fast && (!indexReady(index) || !snapshotValid(fast.plan, fast.view, budget))) fast = null;
  const vectorSearch = enabled ? (fast ? null : await search()) : initial;
  const skipped = Boolean(fast);
  if (adaptive) {
    adaptive.skipped = skipped;
    adaptive.reason ??= skipped ? 'adaptive_skip' : adaptive.checks.at(-1)?.veto[0] ?? 'required_channel';
  }
  const plan = fast?.plan ?? prepare(request, profile, vectorSearch);
  const ranked = fast?.rank ?? await rank(plan, profile, reportRerank);
  const { reranked, strategy } = ranked;
  const { candidates, staleVectorCount, vectorResults, witnesses, decisions, topics, previous, subjectMatches,
    pack, expansion, supported, publishingCompat } = plan;
  let { diagnostics, memories, openThreads, timelineGuidance, decisionRows, witnessKeys, directedLookup } =
    fast?.view ?? select(plan, ranked);
  const decisionCheck = decisionTarget && await checkCurrentDecision(decisionTarget, [...memories, ...openThreads], diagnostics, store, scope, config, index, allowSemantic);
  if (decisionCheck?.retry) return recallContext(query, config, store, index, { reportRerank, scope, archiveHistory,
    allowHistoryEvidence: true, refreshArchive, decisionOnlyFor, allowSemantic: false, persistTrace });
  const newer = decisionCheck?.evidence;
  const unresolved = ['ambiguous', 'unverified'].includes(decisionCheck?.receipt?.outcome);
  if (decisionCheck) {
    for (const rows of [memories, openThreads]) {
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i], matched = decisionCheck.keys.includes(row.key);
        if (matched && !newer && !unresolved) continue;
        Object.assign(diagnostics.get(row.key), {
          reason: !matched ? 'outside_requested_decision' : unresolved ? 'source_not_verified' : 'later_user_decision', selected: false,
        });
        rows.splice(i, 1);
      }
    }
    if (newer || unresolved) timelineGuidance = undefined;
  }
  const selectedKeys = new Set([...memories, ...openThreads].map(row => row.key));
  const missingTopics = decisionCheck ? [] : topics.filter(topic => !selectedKeys.has(witnesses.get(topic)?.key));
  const historyEvidence = newer ? [newer] : allowHistoryEvidence ? missingTopics.filter(topic => !decisions.has(topic))
    .map(topic => historyWitness(topic, store, scope, wantsPreviousValue(query, topic, publishingCompat), publishingCompat, subjectMatches)).filter(Boolean) : [];
  const currentAnswerComplete = !unresolved && !newer && decisions.size > 0 && !previous && !missingTopics.length
    && topics.length > 0 && !/原文|原话|原句|逐字|历史|旧记录|当时怎么说/u.test(query);
  // Bind short status and past-value answers to a single selected decision.
  // Never let a shortened follow-up tool query silently drop the named work.
  let decisionAnswer;
  if (!unresolved && !newer && topics.length === 1 && decisions.size === 1 && !missingTopics.length &&
      !/原文|原话|原句|逐字|版本|修订/u.test(query)) {
    const decision = decisions.get(topics[0]);
    if (decision && !decision.text) {
      const view = decisionRows.get(decision.entry.key);
      const raw = previous && !view.past && allowHistoryEvidence
        ? previousDecisionWitness(topics[0], store, scope, decision.entry.row.event_at, pack, subjectMatches) : undefined;
      if (raw) historyEvidence.push(raw);
      decisionAnswer = { current: decision.subject + '待定', asksPast: previous,
        ...(previous ? { past: view.past ?? raw?.quote ?? null } : {}) };
    }
  }
  const decisionGuidance = unresolved ? '这件事有较晚的来源，本轮无法核实现行值。回答用户目前无法确定。'
    : newer ? '同一事项有更晚的用户原句。只依据下列原句回答当前状态。该引文用于本轮核对，长期记忆尚未据此更新。'
    : currentAnswerComplete ? '本轮所问各项已有当前有效修订的依据。请直接逐项回答，待定就是当前答案，无需再查旧值。' : decisions.size ? (previous
    ? '用户询问先前的决定。引用旧值时同时说明该值已被后续修订取代，并说明当前状态。'
    : '用户询问当前决定。只回答所问属性现行的值或待定状态，无需复述此前选过的值。') : '';
  // Directed lookup above can still supply another requested attribute.
  // An unscoped whole-query archive hit must not reintroduce a superseded value.
  const historical = includeArchive && !newer && !decisions.size ? (await archiveHistory.recallArchive(query, vectorSearch.archive, vectorSearch.archiveBm25))
    .filter(hit => (!subjectMatches || subjectMatches(hit.excerpt)) && compatibleTitle(query, hit.excerpt) && !otherObject(query, pack)) : [];
  const allTopicsMissing = directedLookup && !selectedKeys.size && topics.length === missingTopics.length
    && !historyEvidence.length && !historical.length;
  let lookupStatus;
  if (allTopicsMissing) {
    if (allowHistoryEvidence) await refreshArchive?.();
    const archiveCandidate = allowHistoryEvidence && topics.some(topic =>
      store.history.search(topic, { scope, kind: 'archive', limit: 1 }).length);
    if (!archiveCandidate) lookupStatus = 'no_direct_match';
  }
  const partialService = Boolean(!skipped && config.embedUrl && vectorResults === null)
    || Boolean(allowHistoryEvidence && archiveHistory?.coverageAvailable?.() === false);
  const topicCoverage = unresolved ? [{ topic: decisionTarget.topic, status: 'unavailable' }] : topics.map(topic => ({ topic, status: !missingTopics.includes(topic) || historyEvidence.some(hit => hit.topic === topic)
    ? 'supported' : partialService ? 'unavailable' : allowHistoryEvidence ? 'not_found' : 'history_disabled' }));
  if (lookupStatus && partialService) lookupStatus = 'unavailable';
  const hot = clip(identity.trim(), limits.identity), lines = [scopePrompt(scope)];
  if (timelineGuidance) lines.push(timelineGuidance);
  const display = renderer(scope, budget, diagnostics);
  if (hot) lines.push(`【身份摘要】\n${safeReminderText(hot)}`);
  if (memories.length || openThreads.length) lines.push(scope.mode === 'roleplay'
    ? '以下为本剧情的历史资料。发言方标签标明谁写了这句话。较早的记忆可能按发言方展开人称，角色的动作和扮演者仍分别核实。'
    : '以下内容只作历史资料。证据已把原话中的人称展开为“用户”和“搭子”。回答时保持动作归属。');
  if (openThreads.length) lines.push(`【未完成的事】\n${openThreads.map(row => `- ${row.date} ${display(row)}`).join('\n')}`);
  if (memories.length) lines.push(`【相关记忆】\n${memories.map(row => `- ${row.date} ${display(row)}`).join('\n')}`);
  if (decisionGuidance) lines.push(decisionGuidance);
  if (missingTopics.length) lines.push('部分所问事项缺少直接的长期记忆依据。能确认的逐项回答，缺项说明目前没有查到。不要推断双方从未讨论过，也不要猜缺失原因。');
  if (historyEvidence.length) lines.push('【定向查得的用户历史原句，仅作引文】\n' + historyEvidence.map(hit =>
    safeReminderText(JSON.stringify({ topic: hit.topic, quote: hit.quote, date: localDate(hit.eventAt), ...(hit.status ? { status: '旧值，后续已有修订' } : {}) }))).join('\n'));
  const mode = queryTerms.length || singleWord ? (vectorResults || candidates.some(entry => entry.bm25Rank >= 0) ? 'hybrid' : 'keyword') : 'hot';
  const diagnosticsTrace = { query, scope, mode, strategy, reranked: reranked.reranked, rerankDiagnostic: reranked.diagnostic, decisionProtocol: config.rerankProtocol ?? 'rerank',
    vectorMinScore: vectorMin, vectorCandidateMinScore: profile.minScore, rerankMinScore: rerankMin, staleVectorCount,
    ...(adaptive ? { adaptive } : {}),
    ...(expansion ? { lexicon: expansion } : {}),
    ...(decisionCheck ? { sourcePointerCheck: decisionCheck.receipt } : {}),
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    candidates: [...diagnostics.values()].map(({ row, ...entry }) => {
      if (entry.lexiconRank >= 0 && !entry.selected && entry.reason === 'candidate') {
        entry.reason = supported({ row }) ? 'candidate_limit' : 'insufficient_evidence';
      }
      return entry;
    }) };
  const trace = persistTrace ? store.recordRecall(diagnosticsTrace) : diagnosticsTrace;
  const projectPages = newer || unresolved ? [] : store.pages?.recall(scope,query) ?? [];
  return assembleContext({
    model: {
      scope, mode, reranked: reranked.reranked, context: lines.join('\n\n'),
      ...(timelineGuidance ? { timelineGuidance } : {}),
      ...(decisionAnswer ? { decisionAnswer } : {}),
      ...(projectPages.length ? { projectPages } : {}),
      topicCoverage,
      ...(lookupStatus ? { lookupStatus } : {}),
      ...(currentAnswerComplete ? { currentAnswerKeys: [...witnessKeys] } : {}),
      ...(decisionGuidance ? { decisionGuidance } : {}),
      ...(missingTopics.length ? { missingTopics } : {}),
      ...(historyEvidence.length ? { historyEvidence } : {}),
    },
    decision: decisionCheck ? { historyReadMode: 'current_decision_only',
      ...(unresolved ? { lookupStatus: 'decision_unverified' } : { currentAnswerKeys: decisionCheck.keys }) } : {},
    records: { memories, openThreads },
    diagnostics: { evidenceChars: budget.evidenceChars, strategy, trace, ...(archiveHistory ? { historical } : {}) },
  });
}
