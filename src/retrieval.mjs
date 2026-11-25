import { recallTerms } from './text.mjs';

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
