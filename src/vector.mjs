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
  const textEnabled = config.qdrantBm25 !== false;
  const textIndexes = new Map();
  let warnedUnsupported = false;
  const identity = createIdentityCheck(config, store, sample);
  const pendingAtStart = identity.awaitingGeneration;
  function collectionNames(generation) {
    const parts = [store.id, config.embedUrl, config.embedModel, config.dimensions];
    if (config.embedGgufSha256) parts.push('gguf-sha256-v1');
    if (generation) parts.push(generation);
    if (textEnabled) parts.push('payload-text-bm25-v1');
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

  async function prepareTextIndex(target, info, signal) {
    const cached = textIndexes.get(target);
    if (!textEnabled || cached?.ready || cached?.retryAt > Date.now()) return;
    const request = (path, options = {}) => {
      const timeout = AbortSignal.timeout(4000);
      return qdrant(path, { ...options, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, target);
    };
    let testingBm25 = false;
    try {
      const schema = info.payload_schema ?? {};
      if (schema.scope_key?.data_type !== 'keyword') {
        await request('/index?wait=true', { method: 'PUT', body: { field_name: 'scope_key', field_schema: 'keyword' } });
      }
      testingBm25 = true;
      const text = { type: 'text', tokenizer: 'multilingual', lowercase: true, scoring: { type: 'bm25' } };
      if (schema.text?.params?.tokenizer !== text.tokenizer || schema.text.params.scoring?.type !== 'bm25') {
        await request('/index?wait=true', { method: 'PUT', body: { field_name: 'text', field_schema: text } });
      }
      const checked = (await request('')).payload_schema?.text?.params;
      const probe = await request('/points/query', { method: 'POST',
        body: { query: { text: '索引检查' }, using: 'text', limit: 1, with_payload: false } });
      if (checked?.tokenizer !== text.tokenizer || checked.scoring?.type !== 'bm25') throw Error('全文索引尚未就绪');
      if (!Array.isArray(probe.points)) throw Error('全文查询暂不可用');
      textIndexes.set(target, { ready: true });
    } catch (error) {
      const unsupported = testingBm25 && [400, 422].includes(error.status);
      textIndexes.set(target, { ready: false, retryAt: unsupported ? Infinity : Date.now() + 5000 });
      if (unsupported && !warnedUnsupported) {
        warnedUnsupported = true;
        console.warn('[fish-memory] Qdrant 未接受 BM25 索引或查询，继续使用稠密向量与 SQLite。');
      }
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
    if (created) textIndexes.delete(target);
    await prepareTextIndex(target, info, signal);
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
        ...(textEnabled ? { text } : {}), scope_key: 'real', start, end: start + piece.length } });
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
      indexed: total - pending, bm25: Boolean(textIndexes.get(names.archiveUrl)?.ready),
      collection: enabled ? names.archiveUrl.split('/').at(-1) : null };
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
      else if (textIndexes.get(names.collectionUrl)?.retryAt <= Date.now()) await openCollection(names.collectionUrl);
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
                ...(textEnabled ? { text: row.text } : {}), fact_key: row.key, revision: row.revision, kind: row.kind, event_at: row.event_at,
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

  async function queryPoints(query, scope, signal, { limit, minScore, archive = false, readOnly = false, text = false }) {
    try {
      const found = await qdrant('/points/query', {
        method: 'POST', signal,
        body: { query: text ? { text: query } : query, limit, ...(text ? { using: 'text' } : { score_threshold: minScore }),
          with_payload: archive ? ['conversation_id', 'document_id', 'source_path', 'scope_key', 'page_hash', 'start', 'end']
            : ['revision', 'scope_key'],
          filter: { must: [{ key: 'scope_key', match: { value: scopeKey(scope) } }] } },
      }, archive ? names.archiveUrl : names.collectionUrl);
      return Array.isArray(found.points) ? found.points : null;
    } catch (err) {
      if (text && !readOnly && [400, 404, 422].includes(err.status)) {
        textIndexes.set(archive ? names.archiveUrl : names.collectionUrl, { ready: false, retryAt: Date.now() + 5000 });
      } else if (!readOnly && err.status === 404) {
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
    const unavailable = { warm: null, warmBm25: null, archive: null, archiveBm25: null };
    if ((!ready && !archive) || paused || stopping) return unavailable;
    const signal = AbortSignal.timeout(config.vectorTimeout);
    if (!readOnly) void checkIdentity();
    const matched = () => !identity.blocked && identity.status().state === 'matched' && !identity.settled();
    if (identity.blocked || identity.settled()) return unavailable;
    const generation = names;
    const dense = embed(query, signal, readOnly).catch(() => null);
    const options = { limit, minScore, readOnly };
    const cold = { limit: 8, minScore: Math.max(0.5, (config.vectorMinScore ?? 0.62) - 0.04), readOnly, archive: true };
    const textSearch = (target, opts) => matched() && query.trim() && textIndexes.get(target)?.ready
      ? queryPoints(query, scope, signal, { ...opts, text: true }) : null;
    const [warm, warmBm25, snippets, archiveBm25] = await Promise.all([
      ready ? dense.then(v => v && queryPoints(v, scope, signal, options)) : null,
      ready ? textSearch(names.collectionUrl, options) : null,
      archive ? dense.then(v => v && queryPoints(v, scope, signal, cold)) : null,
      archive ? textSearch(names.archiveUrl, cold) : null,
    ]);
    return generation === names && matched() ? { warm, warmBm25, archive: snippets, archiveBm25 } : unavailable;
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
      return { state, bm25: Boolean(textIndexes.get(names.collectionUrl)?.ready), collection: enabled ? names.collection : null, pending: store.pendingCount(),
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
    // The local-first check must not start an embedding, an identity probe or a rebuild.
    async readWarmBm25(query, scope, limit = 24) {
      const generation = names;
      const available = () => generation === names && ready && !paused && !stopping && !identity.blocked
        && !identity.settled() && identity.status().state === 'matched'
        && textEnabled && textIndexes.get(generation.collectionUrl)?.ready;
      if (!available() || !query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 96) return null;
      const points = await queryPoints(query, scope, AbortSignal.timeout(config.vectorTimeout),
        { limit, text: true, readOnly: true });
      return available() && points?.every(p => p.payload?.scope_key === scopeKey(scope)) ? points : null;
    },
    searchChannels: searchSimilar,
    searchWithArchive: (query, scope, options) => searchSimilar(query, scope, options, true),
  };
}
