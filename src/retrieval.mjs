import { publishingPack } from '../dsh/domain-packs.mjs';
import { keywordPlan, recallTerms, separateScripts, tailPhrases } from './text.mjs';
import { focusScorer, qualifiedSubject } from './lexical-evidence.mjs';
export { qualifiedSubject };
import { normalizeDecisionQuery } from './query-rewrite.mjs';
export { normalizeDecisionQuery };
import { evidenceInScope, namedDecisions, pendingDecisions, projectProperty, sameDecisionSubject, userAssertions } from '../dsh/memory-contract.mjs';

// Terms for separate requested attributes should not compete against each
// other under the relative score threshold for the whole query.
export function otherObject(text, pack = publishingPack()) {
  return Boolean(pack?.otherPublication(text)) || /另一[本部个项份种]|其他(?:作品|项目|主题|对象|方案|材料)/u.test(text);
}

export function questionTopics(query, publishingCompat) {
  const pack = publishingPack(publishingCompat);
  // Keep the named operation when a comma separates it from “哪道工序”.
  const step = query.match(/^([^，。！？?]{2,80}?)(?:之|以)?(前|后)[，,]?[^，。！？?]{0,24}(?:工序|步骤|工步)(?:是什么|是哪.{0,4}|[？?])/u);
  if (step && !/[、；;]/u.test(query) && !/(?:分别|还要|以及)/u.test(query)) {
    const title = query.match(/《[^》]+》/u)?.[0] || '';
    const operation = step[1].replace(/《[^》]+》|^(?:在|要|请问)|的|(?:之前|之后)$/gu,'')
      .replace(/^(?:完成|进行)/u,'').trim();
    const anchor = pack?.publishingStep(operation) ?? operation;
    if (anchor.length >= 2 && anchor.length <= 12) return [title + anchor + step[2] + '一道工序'];
  }
  const specialized = pack?.publishingTopics(query);
  if (specialized) return specialized;
  const topics = new Set();
  const questions = /([^。！？!?：:\n]{2,120}?)(?:究竟|到底|分别|各自|各)?(?:是|叫|有|为)(?:什么|哪[个些位]|谁)/gu;
  for (const match of query.matchAll(questions)) {
    const phrase = match[1].split(/[，,]/u).at(-1).trim();
    let inherited = '';
    const parts = phrase.replace(/《[^》]+》|以及|还有|和|与|、/gu, token => token.startsWith('《') ? token : '\0').split('\0');
    for (const part of parts) {
      const named = part.match(/《[^》]+》/u)?.[0];
      if (named) inherited = named;
      else if (otherObject(part, pack)) inherited = '';
      const topic = (inherited && !named ? inherited + '的' : '') + part.replace(/又$|(?:的)?(?:名字|名称)$/u, '').trim();
      if (topic.length >= 2 && topic.length <= 32 && recallTerms(topic).length) topics.add(topic);
    }
  }
  return [...topics].slice(0, 4);
}

function topicTerms(topic, pack) {
  const attribute=topic.replace(/《[^》]+》的?/gu,'');
  return recallTerms(pack?.publishingAttribute(attribute) ?? attribute);
}
function coversTopic(quote, wanted, pack) {
  if (!wanted.length) return false;
  const tokens = new Set(topicTerms(quote, pack));
  const hits = wanted.filter(term => tokens.has(term)).length;
  return hits >= Math.min(2, wanted.length) && hits / wanted.length >= 0.4;
}

function supportsStep(topic, quote) {
  const step = topic.replace(/《[^》]+》/gu, '').match(/^(.+?)([前后])一道工序$/u);
  if (!step) return null;
  const sequence = /(?:之后才|以后才|后才|才能|然后|接着|再|→|->)/u;
  const parts = quote.split(/[。；;！？!?]/u);
  return parts.some(clause => {
    const at = clause.indexOf(step[1]);
    if (at < 0) return false;
    return step[2] === '前' ? sequence.test(clause.slice(0, at)) : sequence.test(clause.slice(at + step[1].length));
  });
}

export function historyWitness(topic, store, scope, previous = false, publishingCompat, subjectMatches) {
  const pack = publishingPack(publishingCompat);
  const wanted = topicTerms(topic, pack);
  if (otherObject(topic, pack) && !/《[^》]+》/u.test(topic)) return;
  const hits = store.history.search(topic, { kind: 'turn', limit: 12, scope });
  const matches = [];
  for (const hit of hits) {
    const turn = store.getTurn(hit.session_id, hit.turn_id, scope);
    if (!turn) continue;
    const quote = userAssertions([{ speaker: 'user', quote: turn.user_text }])
      .find(line => line.length <= 200 && (!subjectMatches || subjectMatches(line)) && evidenceInScope(scope, turn.user_text, line)
        && compatibleTitle(topic, line) && (supportsStep(topic, line) ?? coversTopic(line, wanted, pack)));
    if (!quote) continue;
    const superseded = store.supersededQuote(hit.session_id, hit.turn_id, quote, scope);
    if (!superseded || previous) matches.push({ topic, quote, documentId: hit.id, eventAt: hit.event_at,
      ...(superseded ? { status: 'superseded' } : {}) });
  }
  return matches.sort((a, b) => Number(b.status === 'superseded') - Number(a.status === 'superseded')
    || b.eventAt.localeCompare(a.eventAt))[0];
}

// A past-value question may have only a current fact and a separately captured older turn.
export function previousDecisionWitness(topic, store, scope, before, pack = publishingPack(), subjectMatches) {
  const property = projectProperty(topic, pack);
  if (!property) return;
  for (const hit of store.history.search(topic, { kind: 'turn', limit: 12, scope })
    .filter(hit => hit.event_at < before).sort((a, b) => b.event_at.localeCompare(a.event_at))) {
    const turn = store.getTurn(hit.session_id, hit.turn_id, scope);
    if (!turn) continue;
    const quote = userAssertions([{ speaker: 'user', quote: turn.user_text }]).find(line =>
      (!subjectMatches || subjectMatches(line)) && compatibleTitle(topic, line) && evidenceInScope(scope, turn.user_text, line) &&
      projectProperty(line, pack)?.attribute === property.attribute && namedDecisions(line, property.title, pack).get(property.attribute)?.startsWith('current '));
    if (quote) return { topic, quote, documentId: hit.id, eventAt: hit.event_at };
  }
}

export function wantsPreviousValue(query, subject, publishingCompat) {
  const clauses = query.split(/[，,。；;！？!?\n]/u);
  const past = /撤回前|更改前|变更前|曾用|曾经|当初|最初|最早|一开始|原先|原来|当时|过去|以往|旧的|以前|之前/u;
  const explicitCurrent = /现在|当前|目前|最新|如今/u;
  if (/(?:哪[一个项些本]|其中|有无|有没有).{0,10}(?:后来|曾经|中途)?(?:变更|改过|撤回|更改|改了)/u.test(query)) return true;
  return clauses.some(clause => past.test(clause) && !explicitCurrent.test(clause)
    && (!subject || normalizeDecisionQuery(clause, publishingCompat).includes(subject)
      || questionTopics(normalizeDecisionQuery(clause, publishingCompat), publishingCompat).some(topic => sameDecisionSubject(topic, subject)))
    && !/(?:之前|以前).{0,20}(?:已经?|说过.{0,8})(?:取消|撤回)/u.test(clause));
}

export function compatibleTitle(query, text) {
  const titles = value => [...value.matchAll(/《([^》]+)》/gu)].map(match => match[1]);
  const asked = titles(query), named = titles(text);
  return !asked.length || (named.length > 0 && named.every(title => asked.includes(title)));
}

function pendingWitness(topic, row, proof, pack) {
  const property = projectProperty(row.text, pack);
  const asked = projectProperty(topic, pack);
  if (property && asked?.title === property.title && asked.attribute === property.attribute &&
      /待定|未定|尚未确定|还没定/u.test(row.text) && !/待定.{0,10}(?:改为|现在确定|现已确定)/u.test(row.text)) {
    const subject = '《' + property.title + '》的' + property.attribute;
    for (const item of proof) {
      if (item.status !== 'verified' || item.speaker !== 'user') continue;
      const original = userAssertions([item]).filter(line => compatibleTitle(topic, line));
      for (const line of original) {
        const clause = line.split(/[，,。；;]/u).find(part =>
          /待定|未定|尚未确定|还没定/u.test(part) && projectProperty(line, pack)?.attribute === property.attribute &&
          !/撤回|作废|取消|原定|曾用|旧名|「|“/u.test(part) && !/以前|之前|原来|曾经|此前|当时/u.test(part));
        if (clause) return { subject, clause, source: item, entryText: row.text };
      }
    }
  }
  const claims = pendingDecisions(row.text);
  for (const source of proof) {
    if (source.speaker !== 'user' || source.status !== 'verified') continue;
    for (const line of userAssertions([source])) {
      for (const decision of pendingDecisions(line)) {
        if (!topic.includes(decision.subject) && !sameDecisionSubject(topic, decision.subject)) continue;
        if (!claims.some(claim => sameDecisionSubject(claim.subject, decision.subject))) continue;
        return { ...decision, source };
      }
    }
  }
}

export function topicWitnesses(topics, store, scope, config, query, subjectMatches, competition) {
  const { publishingCompat } = config;
  const pack = publishingPack(publishingCompat);
  const witnesses = new Map(), decisions = new Map();
  for (const topic of topics.length ? topics : [normalizeDecisionQuery(query, publishingCompat)]) {
    if (otherObject(topic, pack) && !/《[^》]+》/u.test(topic)) continue;
    const { queryTerms: tokens, prefixes } = keywordPlan(topic);
    const ordinary = store.keywords(tokens, scope, 24, false, prefixes);
    const revised = store.keywords(tokens, scope, 24, true, prefixes);
    const lexical = [...new Map([...ordinary, ...revised].map(row => [row.key, row])).values()];
    // Rank operation evidence by the work and the operation. The words in the
    // generated question label carry no information about the document.
    const search = topic.replace(/[前后]一道工序$/u, '');
    const { candidates } = candidateSignals(search, lexical, null, store, scope, config);
    const wanted = topicTerms(topic, pack);
    const byKey = new Map();
    const supported = candidates.filter(({ row }) => {
      if (subjectMatches && !subjectMatches(row.text)) return false;
      const directTitle = compatibleTitle(topic, row.text);
      const property = directTitle ? null : projectProperty(topic, pack);
      if (!directTitle && (!property || pack?.legacyProjectTitle(row, store, scope) !== property.title)) return false;
      const proof = store.evidence({ key: row.key, revision: row.revision, scope });
      const pending = ((!directTitle || compatibleTitle(query, row.text)) && pendingWitness(topic, row, proof, pack))
        || (directTitle && topics.length && pack?.printRunWitness(topic, row, proof));
      if (pending) { byKey.set(row.key, pending); return true; }
      if (!directTitle) return false;
      const quotes = userAssertions(proof.filter(e => e.status === 'verified'));
      if (!proof.some(e => e.quote) && row.origin === 'explicit') quotes.push(row.text);
      return quotes.some(quote => supportsStep(topic, quote) ?? coversTopic(quote, wanted, pack));
    });
    // Capture ambiguity before choosing a single witness. Optional and local to a preview.
    competition?.set(topic, { entries: supported, complete: ordinary.length < 24 && revised.length < 24 });
    // A current user decision about this attribute outranks an older direct
    // answer. A later grounded answer can in turn supersede the pending state.
    const latestPending = supported.filter(entry => byKey.has(entry.key))
      .sort((a, b) => b.row.event_at.localeCompare(a.row.event_at))[0];
    const newer = latestPending && supported.filter(({ row }) => !byKey.has(row.key)
      && row.event_at > latestPending.row.event_at && ['fact', 'open_thread', 'preference'].includes(row.kind)
      && row.metadata?.status !== 'proposed');
    const winner = newer?.length ? conservativeCandidates(newer, config)[0] : undefined;
    const best = winner ?? latestPending ?? (topics.length && conservativeCandidates(supported, config)[0]);
    if (!best) continue;
    witnesses.set(topic, best);
    if (byKey.has(best.key)) decisions.set(topic, { ...byKey.get(best.key), entry: best });
  }
  return { witnesses, decisions };
}

// Only the part answering the current question is rendered. Original rows,
// evidence and revisions remain available for audit and explicit past queries.
export function decisionView(decision, previous, store, scope, pack = publishingPack()) {
  const { subject, clause, source, entry } = decision;
  const text = decision.text ?? (subject + '待定。');
  const evidence = [{ ...source, quote: clause }];
  if (!previous) return { text, evidence };
  if (decision.entryText) {
    const property = projectProperty(decision.entryText, pack);
    const old = property && userAssertions([source]).find(line =>
      namedDecisions(line, property.title, pack).get(property.attribute)?.startsWith('withdrawn '));
    if (old) return { text: text + ' 此前用户说明：' + old, evidence: [source], past: old };
  }
  const previousRow = store.previousForRecall(entry.key, entry.row.revision, scope);
  if (!previousRow) return { text, evidence };
  const oldQuote = userAssertions(previousRow.evidence).find(line => line.includes(subject));
  const oldClause = previousRow.text.split(/[，,。；;]/u).find(part => part.includes(subject));
  let past = oldQuote ?? (previousRow.origin === 'explicit' ? oldClause : '');
  // Some old extractions cited a question. Only use their value if the user's
  // subsequent cancellation independently names it for this same attribute.
  if (!past && oldClause) {
    for (const part of userAssertions([source]).flatMap(line => line.split(/[，,。；;]/u))) {
      const match = /^(?:之前说的|以前说的|原先的|原来的)?[「“]?(.+?)[」”]?(?:已|先)?(?:取消|作废|撤回)(?:了)?$/u.exec(part);
      if (match && oldClause.includes(match[1])) { past = part; break; }
    }
  }
  if (!past || pendingDecisions(past).some(item => sameDecisionSubject(item.subject, subject))) return { text, evidence };
  return { text: text + ' 此前的记载「' + past + '」涉及已撤回或替换的旧值。', evidence, past };
}

// No model: a smaller pool, stronger admission, and a relative margin.
// With model: collect broadly and let the semantic judge reject candidates.
export function retrievalProfile(config, semantic = Boolean(config.rerankUrl)) {
  // A failed reranker still belongs to a configured dual stack. Only a
  // standalone embedder may use the experimental warm-index threshold.
  const embedOnly = config.embedUrl && !config.rerankUrl ? config.embedOnlyMinScore : undefined;
  return semantic
    ? { strategy: 'broad_then_rerank', limit: 48, minScore: config.vectorCandidateMinScore ?? 0.25, poolLimit: 48 }
    : { strategy: 'conservative_hybrid', limit: 24, minScore: embedOnly ?? config.vectorMinScore ?? 0.62, poolLimit: 24 };
}

export function candidateSignals(query, lexical, points, store, scope, config = {}, singleWord = '', addedTerms = [], expanded = [],
    bm25Points = null, original = query, subjectMatches = qualifiedSubject(original)) {
  const vectors = new Map(), rows = new Map(), ranks = new Map();
  let staleVectorCount = 0;
  const validVector = [];
  for (const point of points || []) {
    const row = store.currentById(point.id, scope);
    if (!row || row.revision !== point.payload?.revision) { staleVectorCount++; continue; }
    if (!Number.isFinite(point.score) || point.score < 0 || point.score > 1) continue;
    vectors.set(row.key, point.score); validVector.push(row);
  }
  const bm25 = new Map(), textRows = [];
  for (const point of bm25Points ?? []) {
    if (typeof point?.id !== 'string' || !Number.isFinite(point.score) || point.score <= 0) continue;
    const row = store.currentById(point.id, scope);
    if (!row || row.revision !== point.payload?.revision) { staleVectorCount++; continue; }
    if (bm25.has(row.key)) continue;
    bm25.set(row.key, { rank: textRows.length, score: point.score });
    textRows.push(row);
  }
  for (const list of [lexical, validVector, expanded, textRows]) for (const [rank, row] of list.entries()) {
    rows.set(row.key, row);
    ranks.set(row.key, (ranks.get(row.key) || 0) + 1 / (60 + rank + 1));
  }
  const expandedRanks = new Map(expanded.map((row, rank) => [row.key, rank]));
  const lexKeys = new Set(lexical.map(row => row.key)), specific = singleWord ? [singleWord] : recallTerms(separateScripts(query));
  const preferences = /(?:我|用户).*(?:喜欢|偏好|爱吃|爱喝).*(?:什么|哪些)|(?:什么|哪些).*(?:我|用户).*(?:喜欢|偏好)/u.test(query);
  const allTerms = [...rows.values()].map(row => new Set(singleWord && lexKeys.has(row.key) ? [singleWord] : recallTerms(separateScripts(row.text))));
  const df = new Map(specific.map(term => [term, allTerms.filter(set => set.has(term)).length]));
  const weights = new Map(specific.map(term => [term, 1 + Math.log(1 + rows.size / (1 + df.get(term)))]));
  const scoreFocus = query === original && (config.lexicalMinCoverage ?? 0.25) <= 0.25
    ? focusScorer(original, specific, weights, df, rows.size) : undefined;
  const denominator = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
  const now = config.recallNow ?? Date.now();
  const phrases = textRows.length ? tailPhrases(original) : [];
  const distinctive = phrases.filter(phrase => textRows.filter(row => row.text.includes(phrase)).length === 1);
  const candidates = [...rows.values()].map((row, i) => {
    const matchedTerms = specific.filter(term => allTerms[i].has(term));
    const coverage = matchedTerms.reduce((sum, term) => sum + weights.get(term), 0) / denominator;
    const vectorScore = vectors.get(row.key) ?? null;
    const textHit = bm25.get(row.key);
    const bm25Anchor = textHit?.rank === 0 && distinctive.some(phrase => row.text.includes(phrase));
    const lexicalRank = lexical.findIndex(item => item.key === row.key);
    const leading = (lexicalRank >= 0 && lexicalRank < 6) || textHit?.rank < 6;
    const conflict = !compatibleTitle(original, row.text) || (subjectMatches && !subjectMatches(row.text));
    const focus = leading && !conflict ? scoreFocus?.(row.text, matchedTerms, allTerms[i]) : undefined;
    const effectiveCoverage = Math.max(coverage, focus?.focusCoverage ?? 0);
    const preferenceIntent = preferences && row.kind === 'preference';
    const ageDays = Math.max(0, (now - Date.parse(row.event_at)) / 86400000);
    // A durable fact does not become irrelevant merely because it was written
    // years ago. Recency is a small tie breaker, not an exponential gate.
    const recency = 0.01 * Math.pow(2, -ageDays / 90);
    // Added words rank lexical candidates. Admission and witnesses still use the original question.
    const lexiconRank = expandedRanks.get(row.key) ?? -1;
    const lexiconTerms = lexiconRank >= 0 ? addedTerms.filter(term => row.text.includes(term)) : [];
    const extraTokens = new Set(lexiconTerms.flatMap(recallTerms).filter(term => !weights.has(term)));
    const lexicalScore = Math.min(1, effectiveCoverage + (matchedTerms.length ? extraTokens.size / denominator : 0)) + (preferenceIntent ? 0.25 : 0);
    return { row, key: row.key, revision: row.revision, selected: false, reason: 'candidate', matchedTerms,
      ...(addedTerms.length ? { lexiconTerms, lexiconRank, lexiconOnly: lexiconRank >= 0 && !lexKeys.has(row.key) && !textHit && vectorScore === null } : {}),
      bm25Rank: textHit?.rank ?? -1, bm25Score: textHit?.score ?? null, bm25Anchor,
      lexical: lexKeys.has(row.key), lexicalRank, ...focus, ...(conflict ? { subjectConflict: true } : {}),
      vectorRank: validVector.findIndex(item => item.key === row.key), vectorScore, coverage, preferenceIntent,
      fusionScore: ranks.get(row.key), rerankScore: null,
      admissionScore: Math.max(vectorScore ?? 0, lexicalScore, bm25Anchor ? 1 : 0) + (vectorScore !== null && lexKeys.has(row.key) ? 0.04 : 0) + recency };
  }).sort((a, b) => b.fusionScore - a.fusionScore || a.row.key.localeCompare(b.row.key));
  return { candidates, staleVectorCount };
}

export function conservativeCandidates(candidates, config) {
  const profile = retrievalProfile(config, false);
  const lexicalMin = config.lexicalMinCoverage ?? 0.25;
  const margin = config.recallScoreMargin ?? 0.08;
  const admitted = candidates.filter(entry => {
    const lexicalInPool = (entry.lexicalRank >= 0 && entry.lexicalRank < profile.limit)
      || (entry.lexiconRank >= 0 && entry.lexiconRank < profile.limit)
      || (entry.bm25Rank >= 0 && entry.bm25Rank < profile.limit);
    const vectorInPool = entry.vectorRank >= 0 && entry.vectorRank < profile.limit;
    if (entry.subjectConflict) { entry.reason = 'no_topic_evidence'; return false; }
    const coverage = Math.max(entry.coverage, lexicalMin <= 0.25 ? entry.focusCoverage ?? 0 : 0);
    const strongLexical = lexicalInPool && (coverage >= lexicalMin || entry.preferenceIntent || entry.bm25Anchor);
    const strongVector = vectorInPool && entry.vectorScore >= profile.minScore;
    entry.reason = strongLexical || strongVector ? 'candidate' : 'weak_match';
    return strongLexical || strongVector;
  }).sort((a, b) => b.admissionScore - a.admissionScore || b.fusionScore - a.fusionScore);
  const best = admitted[0]?.admissionScore ?? 0;
  return admitted.filter(entry => {
    if (entry.admissionScore < best - margin) { entry.reason = 'relative_score_low'; return false; }
    return true;
  }).slice(0, profile.poolLimit);
}
