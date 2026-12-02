import { recallTerms, terms } from './text.mjs';
import { evidenceInScope, namedDecisions, pendingDecisions, projectProperty, sameDecisionSubject, userAssertions, workTitles } from '../dsh/memory-contract.mjs';

// Terms for separate requested attributes should not compete against each
// other under the relative score threshold for the whole query.
export function questionTopics(query) {
  // Keep the named operation when a comma separates it from “哪道工序”.
  const step = query.match(/^([^，。！？?]{2,80}?)(?:之|以)?(前|后)[，,]?[^，。！？?]{0,24}(?:工序|步骤|工步)(?:是什么|是哪.{0,4}|[？?])/u);
  if (step && !/[、；;]/u.test(query) && !/(?:分别|还要|以及)/u.test(query)) {
    const title = query.match(/《[^》]+》/u)?.[0] || '';
    const anchor = step[1].replace(/《[^》]+》|^(?:在|要|请问)|的|(?:之前|之后)$/gu,'')
      .replace(/(?:寄出|寄送|邮寄)(?:样本|样品|样书)/u,'寄样').replace(/^(?:完成|进行)/u,'').trim();
    if (anchor.length >= 2 && anchor.length <= 12) return [title + anchor + step[2] + '一道工序'];
  }
  const titles = [...query.matchAll(/《[^》]+》/gu)].map(m => m[0]);
  if (titles.length === 1 && /首印(?:量|册数|数|数量)?(?:是|有)?多少(?:册|本)?/u.test(query) &&
      !/原来|以前|当初|增加|改到|从|分别|另外|以及|还有|[、；;]/u.test(query)) return [titles[0] + '首印量'];
  if (titles.length > 1 && /署名|落款/u.test(query) &&
      titles.every(title => query.includes(title + '现名')) &&
      !/原名|旧名|曾用|由来/u.test(query)) return [...new Set(titles)].slice(0,4).map(title => title + '署名');
  if (titles.length === 1 && /^(?:请问)?《[^》]+》的?(?:以前|之前|当初|原先)(?:打算|准备|计划)?用(?:什么|哪个)(?:封面)?(?:署名|落款)[？?，,。 ]*(?:(?:现在|目前)(?:还在用|还用)吗[？?。 ]*)?$/u.test(query.trim())) return [titles[0] + '的署名'];
  const topics = new Set();
  const questions = /([^。！？!?：:\n]{2,120}?)(?:究竟|到底|分别|各自|各)?(?:是|叫|有|为)(?:什么|哪[个些位]|谁)/gu;
  for (const match of query.matchAll(questions)) {
    const phrase = match[1].split(/[，,]/u).at(-1).trim();
    let inherited = '';
    const parts = phrase.replace(/《[^》]+》|以及|还有|和|与|、/gu, token => token.startsWith('《') ? token : '\0').split('\0');
    for (const part of parts) {
      const named = part.match(/《[^》]+》/u)?.[0];
      if (named) inherited = named;
      else if (/另一本|另一[本部个]|其他刊物/u.test(part)) inherited = '';
      const topic = (inherited && !named ? inherited + '的' : '') + part.replace(/又$|(?:的)?(?:名字|名称)$/u, '').trim();
      if (topic.length >= 2 && topic.length <= 32 && recallTerms(topic).length) topics.add(topic);
    }
  }
  return [...topics].slice(0, 4);
}

function topicTerms(topic) {
  const attribute=topic.replace(/《[^》]+》的?/gu,'').replace(/(?:封面)?落款|封面署名/gu,'署名');
  return recallTerms(attribute);
}
function coversTopic(quote, wanted) {
  if (!wanted.length) return false;
  const tokens = new Set(topicTerms(quote));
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

export function historyWitness(topic, store, scope, previous = false) {
  const wanted = topicTerms(topic);
  if (/另一本|另一[本部个]|其他刊物/u.test(topic) && !/《[^》]+》/u.test(topic)) return;
  const hits = store.history.search(topic, { kind: 'turn', limit: 12, scope });
  const matches = [];
  for (const hit of hits) {
    const turn = store.getTurn(hit.session_id, hit.turn_id, scope);
    if (!turn) continue;
    const quote = userAssertions([{ speaker: 'user', quote: turn.user_text }])
      .find(line => line.length <= 200 && evidenceInScope(scope, turn.user_text, line) && compatibleTitle(topic, line) && (supportsStep(topic, line) ?? coversTopic(line, wanted)));
    if (!quote) continue;
    const superseded = store.supersededQuote(hit.session_id, hit.turn_id, quote, scope);
    if (!superseded || previous) matches.push({ topic, quote, documentId: hit.id, eventAt: hit.event_at,
      ...(superseded ? { status: 'superseded' } : {}) });
  }
  return matches.sort((a, b) => Number(b.status === 'superseded') - Number(a.status === 'superseded')
    || b.eventAt.localeCompare(a.eventAt))[0];
}

// A past-value question may have only a current fact and a separately captured older turn.
export function previousDecisionWitness(topic, store, scope, before) {
  const property = projectProperty(topic);
  if (!property) return;
  for (const hit of store.history.search(topic, { kind: 'turn', limit: 12, scope })
    .filter(hit => hit.event_at < before).sort((a, b) => b.event_at.localeCompare(a.event_at))) {
    const turn = store.getTurn(hit.session_id, hit.turn_id, scope);
    if (!turn) continue;
    const quote = userAssertions([{ speaker: 'user', quote: turn.user_text }]).find(line =>
      compatibleTitle(topic, line) && evidenceInScope(scope, turn.user_text, line) &&
      projectProperty(line)?.attribute === property.attribute && namedDecisions(line, property.title).get(property.attribute)?.startsWith('current '));
    if (quote) return { topic, quote, documentId: hit.id, eventAt: hit.event_at };
  }
}

// Standard written-name paraphrases may omit the word 署名 altogether.
export function normalizeDecisionQuery(query) {
  return query.replace(/封面(?:上)?(?:该|要|应该)?(?:写|印|用)(?:谁的名字|哪个名字)/gu, '封面署名是什么')
    .replace(/封面落款/gu, '封面署名').replace(/用的那个盒子/gu, '盒子')
    .replace(/(?:已经?|现在)?(?:确定|定下(?:来)?|定好|敲定|定)(?:了[吗没]|了吗|没有)/gu, '是什么');
}

export function wantsPreviousValue(query, subject) {
  const clauses = query.split(/[，,。；;！？!?\n]/u);
  const past = /撤回前|更改前|变更前|曾用|曾经|当初|最初|最早|一开始|原先|原来|当时|过去|以往|旧的|以前|之前/u;
  const explicitCurrent = /现在|当前|目前|最新|如今/u;
  if (/(?:哪[一个项些本]|其中|有无|有没有).{0,10}(?:后来|曾经|中途)?(?:变更|改过|撤回|更改|改了)/u.test(query)) return true;
  return clauses.some(clause => past.test(clause) && !explicitCurrent.test(clause)
    && (!subject || normalizeDecisionQuery(clause).includes(subject)
      || questionTopics(normalizeDecisionQuery(clause)).some(topic => sameDecisionSubject(topic, subject)))
    && !/(?:之前|以前).{0,20}(?:已经?|说过.{0,8})(?:取消|撤回)/u.test(clause));
}

export function compatibleTitle(query, text) {
  const titles = value => [...value.matchAll(/《([^》]+)》/gu)].map(match => match[1]);
  const asked = titles(query), named = titles(text);
  return !asked.length || (named.length > 0 && named.every(title => asked.includes(title)));
}

function printRunWitness(topic, row, proof) {
  const asked = projectProperty(topic);
  if (asked?.attribute !== '首印量') return;
  const property = projectProperty(row.text);
  if (property?.title !== asked.title || property.attribute !== asked.attribute) return;
  const count = /(?:改为|改成|调整为|定为|为|是)([零〇一二两三四五六七八九十百千万\d]+[册本])/gu;
  const affirmed = (text, match) => {
    const before = text.slice(0, match.index).split(/[，,。；;]/u).at(-1);
    const tail = text.slice(match.index + match[0].length);
    return !/原先|原定|此前|曾经|曾用|旧(?:的|方案|计划|数)|原计划|当初|曾$/u.test(before)
      && !/^[，,。；;]?\s*(?:现|现在|已|已经|随后|后来)?(?:作废|取消|撤回|弃用|失效)/u.test(tail);
  };
  const values = [...row.text.matchAll(count)];
  if (values.length !== 1 || !affirmed(row.text, values[0]) || /待定|未定|尚未|暂缓|可能|如果|拟定|考虑|并非|不(?:是|改|定|为)|没有(?:定|改)|计划取消/u.test(row.text)) return;
  for (const source of proof.filter(e => e.status === 'verified' && e.speaker === 'user')) {
    for (const line of userAssertions([source])) {
      if (projectProperty(line)?.title !== asked.title || projectProperty(line)?.attribute !== asked.attribute) continue;
      const evidence = [...line.matchAll(count)];
      if (evidence.length === 1 && evidence[0][1] === values[0][1] &&
          affirmed(line, evidence[0])) {
        const subject = '《' + asked.title + '》的首印量';
        return { subject, text: subject + '为' + values[0][1] + '。', clause: evidence[0][0], source };
      }
    }
  }
}

// Older facts sometimes refer to “该书”. Resolve only an explicit publication
// identifier with a unique, independently attested title in the current scope.
function legacyProjectTitle(row, store, scope) {
  if (workTitles(row.text).length || !/^(?:该书|该刊|本书|本刊)(?:的)?装订暗号/u.test(row.text)) return;
  const identifier = text => {
    const clause = text.split(/[，,。；;！？?]/u).find(part => part.includes('装订暗号'));
    if (!clause || /原先|原定|以前|旧|取消|作废|撤回|停用|不再|可能|如果|并非|不是/u.test(clause)) return;
    return /装订暗号(?:是|为)\s*[「“"]?([\p{L}\p{N}_-]{3,48})(?=[」”"（(]|$)/u.exec(clause)?.[1];
  };
  const value = identifier(row.text);
  if (!value) return;
  const refs = store.namedReferences(value, scope);
  if (refs.length > 32) return;
  const titles = new Set();
  let attested = false;
  for (const ref of refs) {
    if (identifier(ref.text) !== value) continue;
    const names = workTitles(ref.text);
    for (const title of names) titles.add(title);
    if (names.length !== 1) continue;
    const proof = store.evidence({ key: ref.key, revision: ref.revision, scope });
    attested ||= userAssertions(proof.filter(e => e.speaker === 'user' && e.status === 'verified')).some(line =>
      workTitles(line).length === 1 && workTitles(line)[0] === names[0] && identifier(line) === value);
  }
  return attested && titles.size === 1 ? [...titles][0] : undefined;
}

function pendingWitness(topic, row, proof) {
  const property = projectProperty(row.text);
  const asked = projectProperty(topic);
  if (property && asked?.title === property.title && asked.attribute === property.attribute &&
      /待定|未定|尚未确定|还没定/u.test(row.text) && !/待定.{0,10}(?:改为|现在确定|现已确定)/u.test(row.text)) {
    const subject = '《' + property.title + '》的' + property.attribute;
    for (const item of proof) {
      if (item.status !== 'verified' || item.speaker !== 'user') continue;
      const original = userAssertions([item]).filter(line => compatibleTitle(topic, line));
      for (const line of original) {
        const clause = line.split(/[，,。；;]/u).find(part =>
          /待定|未定|尚未确定|还没定/u.test(part) && projectProperty(line)?.attribute === property.attribute &&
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

export function topicWitnesses(topics, store, scope, config, query) {
  const witnesses = new Map(), decisions = new Map();
  for (const topic of topics.length ? topics : [normalizeDecisionQuery(query)]) {
    if (/另一本|另一[本部个]|其他刊物/u.test(topic) && !/《[^》]+》/u.test(topic)) continue;
    const tokens = terms(topic);
    const ordinary = store.keywords(tokens, scope, 24);
    const revised = store.keywords(tokens, scope, 24, true);
    const lexical = [...new Map([...ordinary, ...revised].map(row => [row.key, row])).values()];
    // Rank operation evidence by the work and the operation. The words in the
    // generated question label carry no information about the document.
    const search = topic.replace(/[前后]一道工序$/u, '');
    const { candidates } = candidateSignals(search, lexical, null, store, scope, config);
    const wanted = topicTerms(topic);
    const byKey = new Map();
    const supported = candidates.filter(({ row }) => {
      const directTitle = compatibleTitle(topic, row.text);
      const property = directTitle ? null : projectProperty(topic);
      if (!directTitle && (!property || legacyProjectTitle(row, store, scope) !== property.title)) return false;
      const proof = store.evidence({ key: row.key, revision: row.revision, scope });
      const pending = ((!directTitle || compatibleTitle(query, row.text)) && pendingWitness(topic, row, proof))
        || (directTitle && topics.length && printRunWitness(topic, row, proof));
      if (pending) { byKey.set(row.key, pending); return true; }
      if (!directTitle) return false;
      const quotes = userAssertions(proof.filter(e => e.status === 'verified'));
      if (!proof.some(e => e.quote) && row.origin === 'explicit') quotes.push(row.text);
      return quotes.some(quote => supportsStep(topic, quote) ?? coversTopic(quote, wanted));
    });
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
export function decisionView(decision, previous, store, scope) {
  const { subject, clause, source, entry } = decision;
  const text = decision.text ?? (subject + '待定。');
  const evidence = [{ ...source, quote: clause }];
  if (!previous) return { text, evidence };
  if (decision.entryText) {
    const property = projectProperty(decision.entryText);
    const old = property && userAssertions([source]).find(line =>
      namedDecisions(line, property.title).get(property.attribute)?.startsWith('withdrawn '));
    if (old) return { text: text + ' 此前用户说明：' + old, evidence: [source], past: old };
  }
  const previousRow = entry.row.revision > 1 ? store.detail(entry.key, { scope, limit: 2 })?.versions[1] : null;
  if (!previousRow || previousRow.deleted || previousRow.revision + 1 !== entry.row.revision) return { text, evidence };
  const oldQuote = userAssertions(previousRow.evidence.filter(e => e.status === 'verified')).find(line => line.includes(subject));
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
  return semantic
    ? { strategy: 'broad_then_rerank', limit: 48, minScore: config.vectorCandidateMinScore ?? 0.25, poolLimit: 48 }
    : { strategy: 'conservative_hybrid', limit: 24, minScore: config.vectorMinScore ?? 0.62, poolLimit: 24 };
}

export function candidateSignals(query, lexical, points, store, scope, config = {}, singleWord = '') {
  const vectors = new Map(), rows = new Map(), ranks = new Map();
  let staleVectorCount = 0;
  const validVector = [];
  for (const point of points || []) {
    const row = store.currentById(point.id, scope);
    if (!row || row.revision !== point.payload?.revision) { staleVectorCount++; continue; }
    if (!Number.isFinite(point.score)) continue;
    vectors.set(row.key, point.score); validVector.push(row);
  }
  for (const list of [lexical, validVector]) for (const [rank, row] of list.entries()) {
    rows.set(row.key, row);
    ranks.set(row.key, (ranks.get(row.key) || 0) + 1 / (60 + rank + 1));
  }
  const lexKeys = new Set(lexical.map(row => row.key)), specific = singleWord ? [singleWord] : recallTerms(query);
  const preferences = /(?:我|用户).*(?:喜欢|偏好|爱吃|爱喝).*(?:什么|哪些)|(?:什么|哪些).*(?:我|用户).*(?:喜欢|偏好)/u.test(query);
  const allTerms = [...rows.values()].map(row => new Set(singleWord && lexKeys.has(row.key) ? [singleWord] : recallTerms(row.text)));
  const weights = new Map(specific.map(term => [term, 1 + Math.log(1 + rows.size / (1 + allTerms.filter(set => set.has(term)).length))]));
  const denominator = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
  const now = config.recallNow ?? Date.now();
  const candidates = [...rows.values()].map((row, i) => {
    const matchedTerms = specific.filter(term => allTerms[i].has(term));
    const coverage = matchedTerms.reduce((sum, term) => sum + weights.get(term), 0) / denominator;
    const vectorScore = vectors.get(row.key) ?? null;
    const preferenceIntent = preferences && row.kind === 'preference';
    const ageDays = Math.max(0, (now - Date.parse(row.event_at)) / 86400000);
    // A durable fact does not become irrelevant merely because it was written
    // years ago. Recency is a small tie breaker, not an exponential gate.
    const recency = 0.01 * Math.pow(2, -ageDays / 90);
    const lexicalScore = coverage + (preferenceIntent ? 0.25 : 0);
    return { row, key: row.key, revision: row.revision, selected: false, reason: 'candidate', matchedTerms,
      lexical: lexKeys.has(row.key), lexicalRank: lexical.findIndex(item => item.key === row.key),
      vectorRank: validVector.findIndex(item => item.key === row.key), vectorScore, coverage, preferenceIntent,
      fusionScore: ranks.get(row.key), rerankScore: null,
      admissionScore: Math.max(vectorScore ?? 0, lexicalScore) + (vectorScore !== null && lexKeys.has(row.key) ? 0.04 : 0) + recency };
  }).sort((a, b) => b.fusionScore - a.fusionScore || a.row.key.localeCompare(b.row.key));
  return { candidates, staleVectorCount };
}

export function conservativeCandidates(candidates, config) {
  const profile = retrievalProfile(config, false);
  const lexicalMin = config.lexicalMinCoverage ?? 0.25;
  const margin = config.recallScoreMargin ?? 0.08;
  const admitted = candidates.filter(entry => {
    const lexicalInPool = entry.lexicalRank >= 0 && entry.lexicalRank < profile.limit;
    const vectorInPool = entry.vectorRank >= 0 && entry.vectorRank < profile.limit;
    const strongLexical = lexicalInPool && (entry.coverage >= lexicalMin || entry.preferenceIntent);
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
