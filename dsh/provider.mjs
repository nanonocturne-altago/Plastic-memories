import { createHash } from 'node:crypto';
import { normalizeScope, scopeKey } from './scope.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const validPool = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/u.test(name);

export function createFishMemoryProvider({ serviceUrl, token, getBinding, request = fetch }) {
  const url = new URL(serviceUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      typeof token !== 'string' || !/^[\x21-\x7e]{24,256}$/u.test(token) || typeof getBinding !== 'function') {
    throw new TypeError('需要有效的服务地址、令牌和会话绑定函数');
  }
  const base = url.href.replace(/\/+$/u, '');

  async function bindingFor(source, signal) {
    signal?.throwIfAborted();
    const binding = await getBinding(source, { signal });
    signal?.throwIfAborted();
    if (!binding) return null;
    if (!validPool(binding.pool) || !binding.scope) throw new Error('需要明确的记忆池和对话范围');
    return { pool: binding.pool, scope: normalizeScope(binding.scope) };
  }

  async function call(path, binding, { body, signal, timeout = 15000 } = {}) {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(timeout);
    const response = await request(base + '/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        ...(binding ? { 'x-fish-memory-pool': binding.pool, 'x-fish-memory-context': JSON.stringify(binding.scope) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Plastic memories 请求失败（HTTP ${response.status}）`);
    }
    const result = await response.json();
    signal?.throwIfAborted();
    return result;
  }

  async function archiveTarget(source, signal) {
    const binding = await bindingFor(source, signal);
    if (!binding || binding.scope.mode !== 'real' || !uuid.test(source?.conversationId)) {
      throw new Error('请选择已绑定的现实会话保存向量归档');
    }
    const capability = await call('conversation-archives', binding, { signal });
    if (capability.enabled !== true || capability.pool !== binding.pool ||
        !Number.isSafeInteger(capability.pageChars) || capability.pageChars < 1 || capability.pageChars > 8000) {
      throw new Error('所选记忆池未启用兼容的向量归档接口');
    }
    const id = digest(JSON.stringify([base, binding.pool, source.conversationId, source.sessionId ?? null]));
    return { id, label: binding.pool, binding, pageChars: capability.pageChars };
  }

  return {
    async publishSessions({ agentId, agentName, sessions }, { signal } = {}) {
      return call('agent-sessions', null, { signal, body: { agentId, agentName, sessions } });
    },
    async resolveScope(source, { signal } = {}) {
      const { id, label } = await archiveTarget(source, signal);
      return { id, label };
    },
    async saveArchive(document, { scopeId, signal } = {}) {
      const { id, binding, pageChars } = await archiveTarget(document.source, signal);
      if (id !== scopeId) throw new Error('记忆池或会话已变更，请重新确认归档位置');
      const { day, markdown, checksum, source } = document;
      if (typeof markdown !== 'string' || !markdown.trim() || digest(markdown) !== checksum) {
        throw new Error('归档内容与校验和不一致');
      }
      const characters = Array.from(markdown);
      let chunks = 0;
      for (let start = 0, page = 0; start < characters.length; start += pageChars, page++) {
        const saved = await call('conversation-archives', binding, { signal, timeout: 90000,
          body: { conversationId: source.conversationId, checksum, page, day,
            markdown: characters.slice(start, start + pageChars).join('') } });
        if (saved.pool !== binding.pool || saved.scope?.mode !== 'real' ||
            saved.checksum !== checksum || saved.page !== page || !Number.isSafeInteger(saved.chunks) || saved.chunks < 0) {
          throw new Error('服务未确认在所选记忆池保存这页归档');
        }
        chunks += saved.chunks;
      }
      return { scopeId, checksum, chunks };
    },
    async recall({ source, query, includeArchive = false }, { signal } = {}) {
      const binding = await bindingFor(source, signal);
      if (!binding || !query?.trim()) return { facts: [], history: [] };
      const archived = includeArchive === true && binding.scope.mode === 'real';
      const result = await call('context', binding, { signal, body: { query, includeArchive: archived } });
      if (scopeKey(normalizeScope(result.scope)) !== scopeKey(binding.scope)) throw new Error('召回范围与当前会话不一致');
      return {
        facts: [...result.openThreads, ...result.memories],
        history: archived ? (result.historical ?? []).map(({ excerpt, ...entry }) => ({ ...entry, text: excerpt })) : [],
      };
    },
    async remember({ source, ...fact }, { signal } = {}) {
      const binding = await bindingFor(source, signal);
      if (!binding) throw new Error('当前会话尚未绑定记忆池');
      if (fact.origin !== 'dsh-extracted') fact.expectedRevision ??= 0;
      return call('remember', binding, { signal, body: { ...fact, sessionId: source.sessionId ?? undefined } });
    },
    async recordCompaction({ source, compactionId, eventAt, shadowedSeqs }, { signal } = {}) {
      const binding = await bindingFor(source, signal);
      if (!binding) throw new Error('当前会话尚未绑定记忆池');
      return call('session-compactions', binding, { signal, body: { sessionId: source.sessionId, compactionId, eventAt, shadowedSeqs } });
    },
    async saveTurn({ source, archive, turnId, user, assistant, eventAt, userTruncated, assistantTruncated }, { signal } = {}) {
      const binding = await bindingFor(source, signal);
      if (!binding) throw new Error('当前会话尚未绑定记忆池');
      return call('turns', binding, { signal, timeout: 3000,
        body: { sessionId: source.sessionId, turnId, user, assistant, eventAt, userTruncated, assistantTruncated,
          archive: { seqs: archive?.seqs, fullUser: archive?.fullUser, fullAssistant: archive?.fullAssistant, title: source.title || undefined } } });
    },
  };
}
