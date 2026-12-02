import { createHash, randomUUID } from 'node:crypto';

// Keep these sentences and their order stable for the lifetime of this probe version.
export const probeTexts = Object.freeze([
  '清晨的雨停了，窗台上的薄荷刚长出新叶。',
  'The library closes at six on Thursday.',
  '三角形的内角和等于一百八十度。',
]);
const interval = 15 * 60_000;
const shaTag = /^pm-gguf-sha256-([0-9a-f]{64})$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function encodeVector(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite)) {
    throw Error('指纹检测未取得预期维度的向量。');
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || !norm) throw Error('指纹检测返回了无效向量。');
  const bytes = Buffer.alloc(dimensions * 4);
  vector.forEach((value, i) => bytes.writeFloatLE(value / norm, i * 4));
  return bytes.toString('base64');
}

function similar(a, b) {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'gguf') return a.sha256 === b.sha256;
  const deviating = a.vectors.filter((encoded, i) => {
    const before = Buffer.from(encoded, 'base64'), now = Buffer.from(b.vectors[i], 'base64');
    let cosine = 0;
    if (now.length !== before.length) return true;
    for (let j = 0; j < before.length; j += 4) cosine += before.readFloatLE(j) * now.readFloatLE(j);
    return cosine < 0.995;
  });
  return deviating.length < 2;
}

export function createIdentitySampler(config) {
  let task, last, completed = 0;
  const headers = { 'content-type': 'application/json', ...(config.embedKey ? { authorization: 'Bearer ' + config.embedKey } : {}) };
  async function sample() {
    const signal = AbortSignal.timeout(15000);
    if (config.embedGgufSha256) {
      const response = await fetch(config.embedUrl + '/models', { headers, signal, redirect: 'error' });
      if (!response.ok) { await response.body?.cancel(); throw Error('无法读取本地嵌入模型。'); }
      const model = (await response.json()).data?.find(entry => entry.id === config.embedModel);
      if (!model) throw Error('本地嵌入模型尚未加载。');
      const tag = model.tags?.map(tag => shaTag.exec(tag)).find(Boolean);
      // Older llama-server builds do not advertise tags. The launcher also exports its measured digest.
      return { kind: 'gguf', sha256: tag?.[1] ?? config.embedGgufSha256 };
    }
    const vectors = [];
    for (const input of probeTexts) {
      const response = await fetch(config.embedUrl + '/embeddings', { method: 'POST', headers, signal, redirect: 'error',
        body: JSON.stringify({ model: config.embedModel, input }) });
      if (!response.ok) { await response.body?.cancel(); throw Error('嵌入指纹请求失败。'); }
      vectors.push(encodeVector((await response.json()).data?.[0]?.embedding, config.dimensions));
    }
    return { kind: 'api-v1', vectors };
  }
  // Coalesce probes across pools. A confirmation round always requests fresh outputs.
  return (fresh = false) => {
    if (task) return task;
    if (!fresh && last && Date.now() - completed < 2000) return Promise.resolve(last);
    task = sample().then(result => { last = result; completed = Date.now(); return result; })
      .finally(() => { task = null; });
    return task;
  };
}

export function createIdentityCheck(config, store, sample) {
  // Compare aliases across endpoint moves as well. Mode and width changes use their own baseline.
  const key = digest([config.embedModel, config.dimensions, config.embedGgufSha256 ? 'gguf' : 'api-v1']);
  let record = store.embeddingIdentity(key);
  const request = config.embedRebuildId;
  const unapplied = () => Boolean(request && request !== record?.appliedRequest);
  let initial = true, next = 0, task, checkedAt = null;
  let state = record?.pending ? 'changed' : 'unchecked';
  function save(nextRecord) {
    store.saveEmbeddingIdentity(key, nextRecord);
    record = nextRecord;
  }
  async function inspect(force) {
    try {
      const observed = await sample(force);
      if (!record) {
        save({ baseline: observed, generation: '', pending: null });
      } else if (similar(record.baseline, observed)) {
        if (record.pending) save({ ...record, pending: null });
      } else {
        const confirmed = observed.kind === 'gguf' ? observed : await sample(true);
        if (similar(record.baseline, confirmed) || !similar(observed, confirmed)) {
          state = record.pending ? 'changed' : 'unstable';
          next = Date.now() + 60_000;
          return;
        }
        if (initial && (unapplied() || (record.pending && similar(record.pending, confirmed)))) {
          save({ ...record, baseline: confirmed, generation: randomUUID(), pending: null });
        } else if (!record.pending || !similar(record.pending, confirmed)) {
          save({ ...record, pending: confirmed });
        }
      }
      if (unapplied()) save({ ...record, appliedRequest: request });
      initial = false;
      state = record.pending ? 'changed' : 'matched';
      next = Date.now() + interval;
    } catch {
      state = record?.pending ? 'changed' : 'unavailable';
      next = Date.now() + 5000;
    } finally { checkedAt = new Date().toISOString(); }
  }
  return {
    settled: () => task,
    get generation() { return record?.generation || ''; },
    get awaitingGeneration() { return initial && (unapplied() || Boolean(record?.pending)); },
    get blocked() { return Boolean(record?.pending); },
    status() {
      return { state, checkedAt, method: config.embedGgufSha256 ? 'gguf-sha256' : 'api-probes',
        ...(record?.baseline.sha256 ? { sha256: record.baseline.sha256 } : {}) };
    },
    async check(force = false) {
      if (!task && (force || Date.now() >= next)) task = inspect(force).finally(() => { task = null; });
      await task;
    },
  };
}

