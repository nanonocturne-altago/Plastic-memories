import { createHash } from 'node:crypto';
import { createIdentityCheck, createIdentitySampler } from './embedding-identity.mjs';
import { historyId } from './history-store.mjs';
import { realScope, scopeKey } from '../dsh/scope.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

class ResponseError extends Error {
  constructor(service, status) {
    super(`${service}: HTTP ${status}`);
    this.status = status;
  }
}

async function jsonRequest(service, url, { method = 'GET', headers, body, signal }) {
  const response = await fetch(url, {
    method, signal, redirect: 'error', headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ResponseError(service, response.status);
  }
  return response.json();
}

export function createVectorIndex(config, store, history, sample = createIdentitySampler(config)) {
  const enabled = Boolean(config.embedUrl);
  const identity = createIdentityCheck(config, store, sample);
  const pendingAtStart = identity.awaitingGeneration;
  function collectionNames(generation) {
    const parts = [store.id, config.embedUrl, config.embedModel, config.dimensions];
    if (config.embedGgufSha256) parts.push('gguf-sha256-v1');
    if (generation) parts.push(generation);
    const vectorSignature = hash(parts);
    const prefix = `fish_buddy_${config.companion}_${vectorSignature.slice(0, 16)}`;
    const collection = prefix + '_warm_v1';
    const collectionUrl = `${config.qdrantUrl}/collections/${collection}`;
    const archiveUrl = `${config.qdrantUrl}/collections/${prefix}_archive_v1`;
    const signature = hash([collection, config.qdrantUrl]);
    const archiveSignature = hash(['archive-pages-v1', archiveUrl]);
    const metadata = { store_id: store.id, embedding_signature: vectorSignature };
    return { generation, collection, collectionUrl, archiveUrl, signature, archiveSignature, metadata };
  }
  let names = collectionNames(identity.generation);
  async function checkIdentity(force = false) {
    await identity.check(force);
    if (identity.generation !== names.generation) names = collectionNames(identity.generation);
  }
  function ensureCompatible() {
    if (identity.blocked) throw Error('嵌入指纹已变化，旧索引暂停使用。');
  }
  const configured = enabled ? { model: config.embedModel, dimensions: config.dimensions } : null;
  const hadIndexedContent = store.hasIndexedContent();
  let profile = store.indexProfile();
  let observedDimensions = null;
  let ready = false;
  let state = enabled ? 'starting' : 'disabled';
  let syncTask;
  let archiveTask;
  let archiveRefreshAt = 0;
  let archivePages = new Map();
  const failedArchivePages = new Map();
  const archiveLifetime = new AbortController();
  let archiveState = enabled ? 'starting' : 'disabled';
  let stopping = false;
  let paused = false;
  let lastEmbedding;

  async function qdrant(path, options = {}, target = names.collectionUrl) {
    const headers = config.qdrantKey ? { 'api-key': config.qdrantKey } : {};
    if (options.method && options.method !== 'GET') ensureCompatible();
    const value = await jsonRequest('Qdrant', `${target}${path}`, {
      signal: AbortSignal.timeout(4000), ...options, headers,
    });
    if (value.status !== 'ok' || value.result === undefined) throw new Error('Qdrant response');
    return value.result;
  }

  function checkSchema(info) {
    const parameters = info.config?.params?.vectors;
    const collectionMetadata = info.config?.metadata;
    if (parameters?.size !== config.dimensions || parameters.distance !== 'Cosine'
        || collectionMetadata?.store_id !== names.metadata.store_id
        || collectionMetadata.embedding_signature !== names.metadata.embedding_signature) {
      throw new Error('Qdrant collection schema or owner mismatch');
    }
  }

  async function openCollection(target, signal) {
    const options = signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) } : {};
    let created = false;
    let info;
    try {
      info = await qdrant('', options, target);
    } catch (err) {
      if (err.status !== 404) throw err;
      try {
        await qdrant('', {
          ...options, method: 'PUT', body: { vectors: { size: config.dimensions, distance: 'Cosine' }, metadata: names.metadata },
        }, target);
        created = true;
      } catch (creationError) {
        if (![400, 409].includes(creationError.status)) throw creationError;
      }
      info = await qdrant('', options, target);
    }
    checkSchema(info);
    return { info, created };
  }

  async function initialize() {
    if (pendingAtStart) {
      await checkIdentity();
      ensureCompatible();
      if (identity.status().state !== 'matched') throw Error('新嵌入模型等待指纹复核。');
    }
    const { info, created } = await openCollection(names.collectionUrl);
    profile = store.useIndex(names.signature, created || info.points_count === 0, configured, hadIndexedContent);
    ready = true;
  }

  async function checkArchiveCollection(signal) {
    if (pendingAtStart) {
      await checkIdentity();
      ensureCompatible();
      if (identity.status().state !== 'matched') throw Error('新嵌入模型等待指纹复核。');
    }
    const { info, created } = await openCollection(names.archiveUrl, signal);
    if (created) store.history.resetArchiveIndex();
    else if (info.points_count === 0) {
      const counted = await qdrant('/points/count', {
        method: 'POST', body: { exact: true },
        ...(signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) } : {}),
      }, names.archiveUrl);
      if (counted.count === 0) store.history.resetArchiveIndex();
    }
  }

  async function archivePage({ conversationId, checksum, page, sourcePath, documentId, markdown }, signal) {
    const characters = Array.from(markdown);
    const points = [], contentHash = historyId(markdown);
    for (let start = 0; start < characters.length; start += 1400) {
      const piece = characters.slice(start, start + 1400);
      const text = piece.join('').trim();
      if (!text) continue;
      const id = hash([documentId, start]).slice(0, 32)
        .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
      const vector = await embed(text, AbortSignal.any([signal, AbortSignal.timeout(12000)]));
      points.push({ id, vector, payload: { conversation_id: conversationId, checksum, page,
        document_id: documentId, source_path: sourcePath, page_hash: contentHash,
        scope_key: 'real', start, end: start + piece.length } });
    }
    await checkArchiveCollection(signal);
    if (points.length) {
      const result = await qdrant('/points?wait=true', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), method: 'PUT', body: { points },
      }, names.archiveUrl);
      if (result?.status !== 'completed') throw new Error('Archive vector write not confirmed');
    }
    const removed = await qdrant('/points/delete?wait=true', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), method: 'POST',
      body: { filter: { must: [{ key: 'document_id', match: { value: documentId } }],
        must_not: [{ key: 'page_hash', match: { value: contentHash } }] } },
    }, names.archiveUrl);
    if (removed?.status !== 'completed') throw new Error('Archive vector replacement not confirmed');
    return points.length;
  }

  function markArchiveSaved({ sourcePath, documentId, contentHash, conversationId, checksum, page }, chunks) {
    const record = { sourcePath, documentId, contentHash, conversationId, checksum, page };
    archivePages.set(sourcePath, record);
    store.history.markArchiveIndexed(record, names.archiveSignature, chunks);
    failedArchivePages.delete(sourcePath);
  }

  function archiveStatus() {
    const total = archivePages.size;
    const pending = [...archivePages.values()].filter(page => !store.history.archiveIndexed(page, names.archiveSignature)).length;
    return { state: archiveState === 'ready' && pending ? 'indexing' : archiveState, total, pending,
      indexed: total - pending, collection: enabled ? names.archiveUrl.split('/').at(-1) : null };
  }

  async function synchronizeArchives() {
    try {
      if (Date.now() >= archiveRefreshAt) {
        archivePages = await history.conversationPages();
        for (const [path, failed] of failedArchivePages) {
          if (archivePages.get(path)?.contentHash !== failed.contentHash) failedArchivePages.delete(path);
        }
        if (archivePages.size) await checkArchiveCollection(archiveLifetime.signal);
        archiveRefreshAt = Date.now() + 10000;
      }
      let processed = 0;
      for (const source of archivePages.values()) {
        if (stopping || paused || processed >= 2) break;
        if (store.history.archiveIndexed(source, names.archiveSignature)) continue;
        if ((failedArchivePages.get(source.sourcePath)?.retryAt ?? 0) > Date.now()) continue;
        processed++;
        try {
          const page = await history.readConversationPage(source);
          if (!page) { archiveRefreshAt = 0; continue; }
          const signal = AbortSignal.any([archiveLifetime.signal, AbortSignal.timeout(85000)]);
          const chunks = await archivePage(page, signal);
          markArchiveSaved(page, chunks);
        } catch (error) {
          if (stopping) return;
          failedArchivePages.set(source.sourcePath, { contentHash: source.contentHash, retryAt: Date.now() + 5000 });
          noteArchiveFailure(error);
        }
      }
      archiveState = failedArchivePages.size ? 'degraded' : 'ready';
    } catch (error) {
      if (!stopping) noteArchiveFailure(error);
    }
  }

  function noteArchiveFailure(error) {
    if (error.status === 404) archiveRefreshAt = 0;
    if (archiveState !== 'degraded') console.warn(`[fish-memory] 冷档向量索引暂不可用 (${error.message})`);
    archiveState = 'degraded';
  }

  async function embed(input, signal, readOnly = false) {
    if (!readOnly) await checkIdentity();
    ensureCompatible();
    const headers = config.embedKey ? { authorization: `Bearer ${config.embedKey}` } : {};
    try {
      const result = await jsonRequest('Embeddings', `${config.embedUrl}/embeddings`, {
        method: 'POST', body: { model: config.embedModel, input }, signal, headers,
      });
      const vector = result.data?.[0]?.embedding;
      if (Array.isArray(vector) && vector.length && vector.every(Number.isFinite) && vector.some(value => value !== 0)) {
        if (!readOnly) observedDimensions = vector.length;
      } else throw new Error('Invalid embedding vector');
      if (vector.length !== config.dimensions) {
        throw new Error('Embedding vector dimensions or values mismatch');
      }
      ensureCompatible();
      if (identity.status().state !== 'matched') throw Error('嵌入指纹等待复核。');
      if (!readOnly) lastEmbedding = true;
      return vector;
    } catch (err) {
      if (!readOnly) lastEmbedding = false;
      throw err;
    }
  }

  async function synchronize() {
    try {
      await checkIdentity();
      ensureCompatible();
      if (!ready) await initialize();
      for (const row of store.pending()) {
        if (stopping || paused) return;
        if (row.deleted) {
          await qdrant('/points/delete?wait=true', { method: 'POST', body: { points: [row.id] } });
        } else {
          const vector = await embed(row.text, AbortSignal.timeout(12000));
          const result = await qdrant('/points?wait=true', {
            method: 'PUT',
            body: {
              points: [{ id: row.id, vector, payload: {
                fact_key: row.key, revision: row.revision, kind: row.kind, event_at: row.event_at,
                scope_key: scopeKey(row.scope), subject: row.metadata.subject,
              } }],
            },
          });
          if (result?.status !== 'completed') throw new Error('Vector write not confirmed');
        }
        store.indexed(row);
      }
      state = 'ready';
    } catch (err) {
      if (err.status === 404) ready = false;
      if (state !== 'degraded') console.warn(`[fish-memory] 向量索引暂不可用 (${err.message})`);
      state = 'degraded';
    }
  }

  async function queryPoints(vector, scope, signal, { limit, minScore, archive = false, readOnly = false }) {
    try {
      const found = await qdrant('/points/query', {
        method: 'POST', signal,
        body: { query: vector, limit, score_threshold: minScore,
          with_payload: archive ? ['conversation_id', 'document_id', 'source_path', 'scope_key', 'page_hash', 'start', 'end']
            : ['revision', 'scope_key'],
          filter: { must: [{ key: 'scope_key', match: { value: scopeKey(scope) } }] } },
      }, archive ? names.archiveUrl : names.collectionUrl);
      return Array.isArray(found.points) ? found.points : null;
    } catch (err) {
      if (!readOnly && err.status === 404) {
        if (archive) archiveRefreshAt = 0;
        else ready = false;
      }
      return null;
    }
  }

  async function searchSimilar(query, scope, { limit = 24, minScore = config.vectorMinScore ?? 0.62, readOnly = false } = {}, includeArchive = false) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 96 || !Number.isFinite(minScore)
        || minScore < 0 || minScore > 1) throw new Error('invalid vector search options');
    const archive = enabled && includeArchive && scope.mode === 'real';
    if (!ready && !archive) return { warm: null, archive: null };
    const signal = AbortSignal.timeout(config.vectorTimeout);
    let vector;
    // An external identity check can take two rounds. Keep chat within its recall timeout.
    if (!readOnly) void checkIdentity();
    if (identity.settled()) return { warm: null, archive: null };
    try { vector = await embed(query, signal, readOnly); }
    catch { return { warm: null, archive: null }; }
    // A longer quote mixes relevant words with surrounding turns.
    const archiveMinScore = Math.max(0.5, (config.vectorMinScore ?? 0.62) - 0.04);
    const [warm, snippets] = await Promise.all([
      ready ? queryPoints(vector, scope, signal, { limit, minScore, readOnly }) : null,
      archive ? queryPoints(vector, scope, signal, { limit: 8, minScore: archiveMinScore, archive: true, readOnly }) : null,
    ]);
    return { warm, archive: snippets };
  }

  return {
    async similarSourceLabels(field, labels, signal) {
      if (!ready || !labels.length || stopping || paused || identity.blocked || identity.status().state !== 'matched') return [];
      const input = [field, ...labels];
      const headers = config.embedKey ? { authorization: `Bearer ${config.embedKey}` } : {};
      try {
        const response = await jsonRequest('Embeddings', `${config.embedUrl}/embeddings`, {
          method: 'POST', headers, signal, body: { model: config.embedModel, input },
        });
        const vectors = new Map((response.data ?? []).map(({ index, embedding }) => [index, embedding]));
        if (vectors.size !== input.length || input.some((_, i) => {
          const v = vectors.get(i);
          return !Array.isArray(v) || v.length !== config.dimensions || !v.every(Number.isFinite);
        })) return [];
        ensureCompatible();
        const base = vectors.get(0);
        const norm = v => Math.sqrt(v.reduce((n, x) => n + x*x, 0));
        const length = norm(base);
        return labels.map((label, i) => {
          const v = vectors.get(i + 1), dot = v.reduce((n,x,j) => n + x*base[j], 0);
          return { label, score: dot / (norm(v) * length) };
        }).filter(r => r.score >= (config.vectorMinScore ?? 0.62))
          .sort((a,b) => b.score-a.score).slice(0,4).map(r => r.label);
      } catch { return []; }
    },
    archivePage,
    archiveStatus,
    checkIdentity,
    markArchiveSaved,
    status() {
      const indexed = profile?.from ?? (store.hasIndexedContent() || (!ready && hadIndexedContent)
        ? profile?.active ?? (store.indexFingerprint() === names.signature ? configured : {}) : null);
      return { state, collection: enabled ? names.collection : null, pending: store.pendingCount(),
        embedding: { indexed, configured, observedDimensions, ...(config.embedRebuildId ? { rebuildId: config.embedRebuildId } : {}), fingerprint: enabled ? identity.status() : null, rebuilding: Boolean(profile?.from && enabled) } };
    },
    lastEmbedding: () => lastEmbedding,
    async checkQdrant() {
      const signal = AbortSignal.timeout(1800);
      if (enabled) {
        const info = await qdrant('', { signal });
        checkSchema(info);
        if (info.status === 'red') throw new Error('Qdrant collection failed');
      } else {
        const headers = config.qdrantKey ? { 'api-key': config.qdrantKey } : {};
        const info = await jsonRequest('Qdrant', config.qdrantUrl + '/collections', { headers, signal });
        if (info.status !== 'ok' || !Array.isArray(info.result?.collections)) throw new Error('Qdrant response');
      }
    },
    async sync() {
      if (!enabled || stopping || paused) return;
      if (!syncTask) syncTask = synchronize().finally(() => { syncTask = undefined; });
      if (history && !archiveTask) archiveTask = synchronizeArchives().finally(() => { archiveTask = undefined; });
      await Promise.all([syncTask, archiveTask]);
      if (profile?.from && ready && state === 'ready' && !store.pendingCount()
          && (!history || archiveStatus().state === 'ready')) {
        profile = store.finishIndexRebuild(configured);
      }
    },
    async whilePaused(task) {
      paused = true;
      try {
        await Promise.all([syncTask, archiveTask]);
        return await task();
      } finally { paused = false; }
    },
    async close() {
      stopping = true;
      archiveLifetime.abort();
      await Promise.all([syncTask, archiveTask, identity.settled()]);
    },
    async search(query, scope = realScope, options) {
      return (await searchSimilar(query, scope, options)).warm;
    },
    searchWithArchive: (query, scope, options) => searchSimilar(query, scope, options, true),
  };
}
