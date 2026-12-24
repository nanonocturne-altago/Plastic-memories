import { resolve } from 'node:path';

export const poolNamePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const windowsReservedPool = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const validPoolName = name => typeof name === 'string' && poolNamePattern.test(name) && !windowsReservedPool.test(name);

export const limits = Object.freeze({
  identity: 1400,
  recallCount: 6,
  recallChars: 800,
  openCount: 3,
  openChars: 200,
  evidenceChars: 640,
  fact: 600,
  turnText: 5000,
  archive: 12000,
  query: 2000,
});

export const clip = (text, length) => Array.from(text).slice(0, length).join('');

export const budgetBounds = Object.freeze({
  recallCount: Object.freeze([1, 12]), recallChars: Object.freeze([200, 3000]),
  openCount: Object.freeze([1, 8]), openChars: Object.freeze([100, 1200]),
  evidenceChars: Object.freeze([128, 2000]),
});

export const defaultBudgets = Object.freeze({
  real: Object.freeze(Object.fromEntries(Object.keys(budgetBounds).map(key => [key, limits[key]]))),
  roleplay: Object.freeze({ recallCount: 8, recallChars: 1500, openCount: 5, openChars: 600, evidenceChars: 1000 }),
});

export class BudgetError extends Error {}

export function normalizeBudget(input, mode) {
  if (!Object.hasOwn(defaultBudgets, mode)) throw new BudgetError('预算模式须为 real 或 roleplay。');
  const result = { ...defaultBudgets[mode] };
  if (input == null) return result;
  if (typeof input !== 'object' || Array.isArray(input)) throw new BudgetError('模式预算须为对象。');
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(budgetBounds, key)) throw new BudgetError('未知预算字段：' + key);
    const [min, max] = budgetBounds[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new BudgetError(key + ' 须为 ' + min + '–' + max + ' 的整数。');
    }
    result[key] = value;
  }
  return result;
}

function url(name, value) {
  if (!value) return '';
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.search || parsed.hash) {
    throw new Error(`${name} 必须是不含凭据、查询参数和片段的 HTTP(S) 地址`);
  }
  return parsed.href.replace(/\/+$/, '');
}

function timeout(value, fallback, name) {
  const ms = Number(value || fallback);
  if (!Number.isSafeInteger(ms) || ms < 100 || ms > 10000) {
    throw new Error(`${name} 必须是 100–10000 毫秒的整数`);
  }
  return ms;
}

// The host explicitly supplies one developer API route to this service process.
function hostChatApi(env) {
  const routes = {
    deepseek: 'https://api.deepseek.com', openai: 'https://api.openai.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
    qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  };
  const provider = env.PLASTIC_MEMORIES_CHAT_PROVIDER;
  const key = env.PLASTIC_MEMORIES_CHAT_API_KEY?.trim();
  const model = env.PLASTIC_MEMORIES_CHAT_MODEL?.trim();
  if (!Object.hasOwn(routes, provider) || !key || !/^[!-~]{1,512}$/.test(key) || !model || model.length > 200) return null;
  const base = (env.PLASTIC_MEMORIES_CHAT_API_BASE || routes[provider]).replace(/\/+$/, '');
  const qwenRegion = /^https:\/\/(?:(?:dashscope(?:-intl|-us)?|cn-hongkong\.dashscope)\.aliyuncs\.com|[a-z0-9-]+\.(?:cn-beijing|cn-hongkong|ap-southeast-1|ap-northeast-1|us-east-1)\.maas\.aliyuncs\.com)\/compatible-mode\/v1$/;
  if (base !== routes[provider] && !(provider === 'qwen' && qwenRegion.test(base)) &&
      !(provider === 'deepseek' && base === routes.deepseek + '/v1')) return null;
  return { provider, key, model, base };
}

export function loadConfig(env = process.env) {
  const token = env.FISH_MEMORY_TOKEN;
  if (!token || !/^[\x21-\x7e]{24,256}$/.test(token)) {
    throw new Error('请设置 FISH_MEMORY_TOKEN，使用 24–256 个 ASCII 非空白字符');
  }
  const companion = env.FISH_MEMORY_COMPANION || 'fish';
  if (!validPoolName(companion)) {
    throw new Error('FISH_MEMORY_COMPANION 仅支持 1–32 个小写字母、数字、下划线或连字符');
  }
  const dataDir = resolve(env.FISH_MEMORY_DATA_DIR || './data');
  const pools = [...new Set([companion, ...(env.FISH_MEMORY_POOLS || '').split(',').filter(Boolean)])];
  if (!pools.every(validPoolName)) {
    throw new Error('FISH_MEMORY_POOLS 需要用逗号分隔的有效记忆池名称');
  }
  const archiveDir = resolve(dataDir, env.FISH_MEMORY_ARCHIVE_DIR || 'archive');
  const identityPath = env.FISH_MEMORY_IDENTITY || 'identity.md';
  const qdrantUrl = url('FISH_MEMORY_QDRANT_URL', env.FISH_MEMORY_QDRANT_URL);
  const embedUrl = url('FISH_MEMORY_EMBED_URL', env.FISH_MEMORY_EMBED_URL);
  const embedModel = env.FISH_MEMORY_EMBED_MODEL?.trim();
  const embedGgufSha256 = env.FISH_MEMORY_EMBED_GGUF_SHA256 || '';
  if (embedGgufSha256 && !/^[a-f0-9]{64}$/.test(embedGgufSha256)) throw Error('无效的嵌入 GGUF SHA-256。');
  const chatApi = hostChatApi(env);
  const rerankMode = env.FISH_MEMORY_RERANK_MODE?.trim() || 'always';
  if (!['always', 'adaptive'].includes(rerankMode)) throw new Error('FISH_MEMORY_RERANK_MODE 需要是 always 或 adaptive');
  const rerankAuth = env.FISH_MEMORY_RERANK_AUTH || 'custom';
  if (!['custom', 'host'].includes(rerankAuth)) throw Error('未知的外部重排凭据来源。');
  const shared = rerankAuth === 'host';
  const rerankUrl = shared ? chatApi?.base || '' : url('FISH_MEMORY_RERANK_URL', env.FISH_MEMORY_RERANK_URL);
  const rerankModel = shared ? chatApi?.model : env.FISH_MEMORY_RERANK_MODEL?.trim();
  const rerankProtocol = shared ? 'chat' : env.FISH_MEMORY_RERANK_PROTOCOL || 'rerank';
  if (!['rerank', 'chat'].includes(rerankProtocol)) throw new Error('FISH_MEMORY_RERANK_PROTOCOL 需要是 rerank 或 chat');
  const dimensions = Number(env.FISH_MEMORY_EMBED_DIM || 4096);
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 65536) {
    throw new Error('FISH_MEMORY_EMBED_DIM 必须是 1–65536 的整数');
  }
  if (embedUrl && (!embedModel || !qdrantUrl)) {
    throw new Error('启用向量检索时，需要同时配置嵌入模型名和 Qdrant 地址');
  }
  if (rerankUrl && !rerankModel) throw new Error('启用重排时需要配置 FISH_MEMORY_RERANK_MODEL');
  const vectorMinScore = Number(env.FISH_MEMORY_VECTOR_MIN_SCORE || 0.62);
  const embedOnlyRaw = env.FISH_MEMORY_EMBED_ONLY_MIN_SCORE;
  const embedOnlyMinScore = embedOnlyRaw === undefined ? undefined : Number(embedOnlyRaw);
  if (embedOnlyRaw !== undefined && (!embedOnlyRaw.trim() || !Number.isFinite(embedOnlyMinScore)
      || embedOnlyMinScore < 0 || embedOnlyMinScore > 1)) {
    throw new Error('FISH_MEMORY_EMBED_ONLY_MIN_SCORE 需要是 0–1 的数字');
  }
  const vectorCandidateMinScore = Number(env.FISH_MEMORY_VECTOR_CANDIDATE_MIN_SCORE || 0.25);
  const lexicalMinCoverage = Number(env.FISH_MEMORY_LEXICAL_MIN_COVERAGE || 0.25);
  const recallScoreMargin = Number(env.FISH_MEMORY_RECALL_SCORE_MARGIN || 0.08);
  const rerankMinScore = Number(env.FISH_MEMORY_RERANK_MIN_SCORE || 0.35);
  if (![vectorMinScore, vectorCandidateMinScore, lexicalMinCoverage, recallScoreMargin, rerankMinScore]
      .every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw new Error('召回最低分需要是 0–1 的数字');
  }
  const port = Number(env.FISH_MEMORY_PORT || 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('FISH_MEMORY_PORT 必须是 1–65535 的整数');
  }
  return {
    token, companion, pools, dataDir, archiveDir, qdrantUrl, embedUrl, embedModel, embedGgufSha256, dimensions, port,
    embedRebuildId: env.FISH_MEMORY_EMBED_REBUILD_ID || '',
    publishingCompat: env.FISH_MEMORY_PUBLISHING_COMPAT === '1',
    experimentalShortQueries: env.FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES === '1',
    configDir: resolve(env.FISH_MEMORY_CONFIG_DIR || './config'),
    rerankMode, rerankUrl, rerankModel, rerankProtocol, vectorMinScore, vectorCandidateMinScore, lexicalMinCoverage, recallScoreMargin, rerankMinScore,
    // An explicit global setting wins even when it equals the built-in default.
    ...(!env.FISH_MEMORY_VECTOR_MIN_SCORE && embedOnlyMinScore !== undefined ? { embedOnlyMinScore } : {}),
    vectorTimeout: timeout(env.FISH_MEMORY_VECTOR_TIMEOUT_MS, 900, 'FISH_MEMORY_VECTOR_TIMEOUT_MS'),
    rerankTimeout: timeout(env.FISH_MEMORY_RERANK_TIMEOUT_MS, 8000, 'FISH_MEMORY_RERANK_TIMEOUT_MS'),
    identityPath: resolve(dataDir, identityPath),
    host: env.FISH_MEMORY_HOST || '127.0.0.1',
    qdrantKey: env.FISH_MEMORY_QDRANT_KEY || '',
    qdrantBm25: env.FISH_MEMORY_QDRANT_BM25 !== '0',
    embedKey: env.FISH_MEMORY_EMBED_KEY || '',
    pageUrl: url('FISH_MEMORY_PAGE_MODEL_URL',env.FISH_MEMORY_PAGE_MODEL_URL),
    pageModel: env.FISH_MEMORY_PAGE_MODEL?.trim(), pageKey: env.FISH_MEMORY_PAGE_MODEL_KEY || '',
    rerankAuth, chatApi: chatApi ? { provider: chatApi.provider, model: chatApi.model } : null,
    rerankKey: shared ? chatApi?.key || '' : env.FISH_MEMORY_RERANK_KEY || '',
  };
}
