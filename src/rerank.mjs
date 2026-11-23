import { selectionRequest, selectionResults } from './judgment.mjs';

export async function rerank(query, rows, config) {
  if (!config.rerankUrl || !query || !rows.length) return { rows, reranked: false };
  const fallback = { rows, reranked: false, attempted: true };
  // The caller bounds the broad candidate pool. Every returned row must have a
  // validated score, including a pool containing only one candidate.
  const candidates = rows;
  const headers = { 'content-type': 'application/json' };
  if (config.rerankKey) headers.authorization = `Bearer ${config.rerankKey}`;
  try {
    const chat = config.rerankProtocol === 'chat';
    const response = await fetch(`${config.rerankUrl}/${chat ? 'chat/completions' : 'rerank'}`, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(config.rerankTimeout),
      body: JSON.stringify(chat ? selectionRequest(config.rerankModel, query, candidates.map(row => row.text))
        : { model: config.rerankModel, query, documents: candidates.map(row => row.text), top_n: candidates.length }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return fallback;
    }
    const body = await response.json();
    const { results } = chat ? selectionResults(body, candidates.length) : body;
    const seen = new Set();
    if (!Array.isArray(results) || results.length !== candidates.length) return fallback;
    for (const item of results) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index >= candidates.length
          || !Number.isFinite(item.relevance_score) || item.relevance_score < 0
          || item.relevance_score > 1 || seen.has(item.index)) return fallback;
      seen.add(item.index);
    }
    const sorted = results.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
    return { rows: sorted.map(item => candidates[item.index]),
      scores: Object.fromEntries(results.map(item => [candidates[item.index].key, item.relevance_score])),
      reranked: true, attempted: true };
  } catch {
    return fallback;
  }
}

