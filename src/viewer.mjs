// The setup UI can invoke only these memory operations. It cannot supply a URL,
// headers or an arbitrary HTTP method to the local bridge.
import { normalizeScope } from '../dsh/scope.mjs';
const operations = {
  recallBudget: ['POST', '/v1/recall-budget', ['action', 'real', 'roleplay']],
  queryLexicon: ['POST', '/v1/query-lexicon', ['action', 'text', 'query', 'expectedConfigRev', 'id', 'version', 'entryId', 'enabled', 'target']],
  project: ['POST','/v1/project-page',['action','title','epoch','revision','policy','route','sections','draftId','sectionId','restoreRevision']],
  objectReview: ['POST','/v1/object-review',['id','text','discard']],
  checkEmbedding: ['POST', '/v1/embedding-check', []],
  contexts: ['GET', '/v1/contexts', []],
  layers: ['GET', '/v1/layers', ['view']],
  status: ['GET', '/v1/status', []],
  stats: ['GET', '/v1/stats', []],
  list: ['GET', '/v1/memories', ['query', 'kind', 'status', 'offset', 'limit']],
  detail: ['GET', '/v1/memory', ['key', 'offset', 'limit']],
  recalls: ['GET', '/v1/recalls', []],
  recallBasis: ['GET', '/v1/recalls/basis', ['traceId', 'key']],
  recall: ['POST', '/v1/context', ['query']],
  history: ['POST', '/v1/history/search', ['query', 'date', 'kind', 'limit', 'cursor']],
  expand: ['POST', '/v1/history/expand', ['documentId', 'contentHash', 'offset', 'maxChars']],
  manual: ['POST', '/v1/manual-memory', ['action', 'requestId', 'key', 'text', 'kind', 'expectedRevision']],
  remember: ['POST', '/v1/remember', ['requestId', 'key', 'text', 'kind', 'importance', 'expectedRevision', 'metadata']],
  classify: ['POST', '/v1/classify', ['requestId', 'key', 'expectedRevision', 'targetScope']],
  restore: ['POST', '/v1/restore', ['requestId', 'key', 'revision', 'expectedRevision']],
  resolve: ['POST', '/v1/conflicts/resolve', ['requestId', 'conflictId', 'resolution', 'expectedRevision']],
};

export function viewerRoute(operation, args = {}) {
  if (!Object.hasOwn(operations, operation) || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('记忆操作无效。');
  const [method, path, fields] = operations[operation];
  const body = Object.fromEntries(fields.filter(key => args[key] !== undefined && args[key] !== null).map(key => [key, args[key]]));
  if (method === 'POST') return { method, path, body };
  if (Object.values(body).some(value => !['string', 'number'].includes(typeof value))) throw new Error('记忆查询参数无效。');
  const query = new URLSearchParams(body).toString();
  return { method, path: path + (query ? '?' + query : '') };
}

export async function requestViewer(config, operation, args, endpoint) {
  const scope = normalizeScope(args?.context, { allowLegacy: true });
  if (config.pool !== undefined && (typeof config.pool !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(config.pool))) {
    throw new Error('记忆池名称无效。');
  }
  const route = viewerRoute(operation, args);
  const response = await fetch(endpoint(config, route.path), {
    method: route.method, redirect: 'error', signal: AbortSignal.timeout(operation === 'queryLexicon' && args.action === 'preview' ? 30000 : 10000),
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json',
      ...(config.pool ? { 'x-fish-memory-pool': config.pool } : {}), 'x-fish-memory-context': JSON.stringify(scope) },
    body: route.body ? JSON.stringify(route.body) : undefined,
  });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error('记忆响应过大，请缩小查询范围。');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!response.ok) {
    const error = new Error(response.status === 404 ? '服务尚未提供这项记忆功能，或原文已不可用。请核对服务版本和查询。'
      : body.error || '无法读取记忆服务。');
    error.status = response.status;
    throw error;
  }
  return body;
}
