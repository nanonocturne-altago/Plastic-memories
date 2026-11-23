// Reproducible, opt-in evaluation. Real local embedding/Qdrant; optional paid
// DeepSeek calls use only the synthetic fixture and the existing DSH key.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { memories, queries, protocol } from '../eval/retrieval-fixtures.mjs';
import { openStore } from '../src/store.mjs';
import { createVectorIndex } from '../src/vector.mjs';
import { buildContext } from '../src/context.mjs';
import { terms } from '../src/text.mjs';
import { scopeKey } from '../dsh/scope.mjs';
import { selectionPrompt as judgePrompt, selectionRequest, selectionResults } from '../src/judgment.mjs';

const output = resolve(process.env.FISH_MEMORY_EVAL_OUTPUT || '../coding_records/2026-11-19_fish-memory-retrieval-eval');
const variants = (process.env.FISH_MEMORY_EVAL_VARIANTS || 'baseline,hybrid_off,keyword_deepseek,hybrid_deepseek,hybrid_rerank8b,keyword_rerank8b').split(',');
const binary = process.env.FISH_MEMORY_TEST_QDRANT_BIN;
assert(binary, 'Set FISH_MEMORY_TEST_QDRANT_BIN to a local Qdrant binary. Shared Qdrant is never used.');
const rawFetch = globalThis.fetch, hash = data => createHash('sha256').update(typeof data === 'string' ? data : JSON.stringify(data)).digest('hex');
const root = await mkdtemp(join(tmpdir(), 'fish-retrieval-eval-'));
await mkdir(join(output, 'cache'), { recursive: true });
const corpusHash = hash({ memories, queries, protocol });
for (const q of queries) {
  assert.equal(new Set(q.gold).size, q.gold.length);
  for (const key of q.gold) assert(memories.some(m => m.key === key && scopeKey(m.scope) === scopeKey(q.scope)), `${q.id}: missing gold ${key}`);
}
const frozen = { corpusHash, protocol, memories, queries };
const frozenPath = join(output, 'frozen-fixture.json');
const previous = await readFile(frozenPath, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; });
if (previous) assert.equal(previous.corpusHash, corpusHash, 'Fixture changed after being frozen; start a new evaluation record.');
else await writeFile(frozenPath, JSON.stringify({ frozenAt: new Date().toISOString(), ...frozen }, null, 2));

async function portFor() {
  const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const port = s.address().port; await new Promise(done => s.close(done)); return port;
}
const port = await portFor(), qdrantUrl = `http://127.0.0.1:${port}`;
await writeFile(join(root, 'qdrant.yaml'), `telemetry_disabled: true\nservice:\n  host: 127.0.0.1\n  http_port: ${port}\n  grpc_port: null\nstorage:\n  storage_path: ${JSON.stringify(join(root, 'storage'))}\n  snapshots_path: ${JSON.stringify(join(root, 'snapshots'))}\n`);
const child = spawn(binary, ['--config-path', join(root, 'qdrant.yaml')], { cwd: root, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
let qdrantLog = ''; child.stdout.on('data', b => { qdrantLog += b; }); child.stderr.on('data', b => { qdrantLog += b; });
const embedUrl = process.env.FISH_MEMORY_EVAL_EMBED_URL || 'http://127.0.0.1:18435/v1';
const embedHeaders = { 'content-type': 'application/json', ...(process.env.FISH_MEMORY_EVAL_EMBED_KEY ? { authorization: `Bearer ${process.env.FISH_MEMORY_EVAL_EMBED_KEY}` } : {}) };
const componentCalls = [];
async function cached(kind, request, task) {
  const path = join(output, 'cache', `${kind}-${hash(request)}.json`);
  let value = await readFile(path, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!value) {
    const start = performance.now(), response = await task();
    value = { kind, request, response, durationMs: performance.now() - start, measuredAt: new Date().toISOString() };
    await writeFile(path, JSON.stringify(value));
  }
  componentCalls.push({ kind, durationMs: value.durationMs, requestHash: hash(request) });
  return value.response;
}
globalThis.fetch = async (url, init) => {
  if (url === embedUrl + '/embeddings') {
    const request = JSON.parse(init.body);
    const response = await cached('embedding', { endpoint: embedUrl, ...request }, async () => {
      const r = await rawFetch(url, init); assert(r.ok, `Embedding HTTP ${r.status}`); return r.json();
    });
    return Response.json(response);
  }
  return rawFetch(url, init);
};

async function deepseekResponse(request) {
  const text = await readFile(process.env.FISH_MEMORY_EVAL_DSH_CREDENTIALS || join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml'), 'utf8');
  const raw = text.match(/^\s*DEEPSEEK_API_KEY:\s*(.+?)\s*$/m)?.[1]; assert(raw, 'No DSH DeepSeek key');
  const key = raw.startsWith('"') ? JSON.parse(raw) : raw.replace(/^'|'$/g, '');
  const result = await cached('deepseek', request, async () => {
    const response = await rawFetch('https://api.deepseek.com/chat/completions', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(request), signal: AbortSignal.timeout(60000) });
    assert(response.ok, `DeepSeek HTTP ${response.status}`);
    return response.json();
  });
  return result;
}
const ranker = createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    let result;
    if (req.url === '/deepseek/v1/chat/completions') result = await deepseekResponse(body);
    else if (req.url === '/deepseek/v1/rerank') result = selectionResults(await deepseekResponse(
      selectionRequest('deepseek-flash', body.query, body.documents)), body.documents.length);
    else if (req.url === '/qwen8b/v1/rerank' || req.url === '/qwen06b/v1/rerank') {
      const small = req.url === '/qwen06b/v1/rerank';
      const endpoint = small ? process.env.FISH_MEMORY_EVAL_SMALL_RERANK_URL || 'http://127.0.0.1:18436/v1'
        : process.env.FISH_MEMORY_EVAL_RERANK_URL || 'http://127.0.0.1:18441/v1';
      const sha = small ? process.env.FISH_MEMORY_EVAL_SMALL_RERANK_SHA256 : process.env.FISH_MEMORY_EVAL_RERANK_SHA256;
      result = await cached(small ? 'rerank06b' : 'rerank8b', { endpoint, artifactSha256: sha || 'unspecified', ...body }, async () => {
        const response = await rawFetch(endpoint + '/rerank', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
        assert(response.ok, `Reranker HTTP ${response.status}`); return response.json();
      });
    } else throw new Error('Unknown evaluation ranker');
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result));
  } catch (error) { console.error('Judge failed:', error.message); res.writeHead(503).end(); }
});
ranker.listen(0, '127.0.0.1'); await once(ranker, 'listening');
const rankBase = `http://127.0.0.1:${ranker.address().port}`;
let store, index;
try {
  for (let n = 0; ; n++) {
    try { if ((await rawFetch(qdrantUrl + '/healthz')).ok) break; } catch {}
    assert(n < 100 && child.exitCode === null, qdrantLog); await setTimeout(50);
  }
  const modelResponse = await rawFetch(embedUrl + '/models', { headers: embedHeaders }); assert(modelResponse.ok);
  const model = (await modelResponse.json()).data[0].id;
  const sample = await (await fetch(embedUrl + '/embeddings', { method: 'POST', headers: embedHeaders,
    body: JSON.stringify({ model, input: 'Plastic memories 召回维度检测' }) })).json();
  const config = { companion: 'eval', dataDir: root, identityPath: join(root, 'identity.md'), qdrantUrl, embedUrl,
    embedModel: model, embedKey: process.env.FISH_MEMORY_EVAL_EMBED_KEY, dimensions: sample.data[0].embedding.length,
    vectorTimeout: 10000, rerankTimeout: 90000, recallNow: Date.parse('2026-11-19T00:00:00Z') };
  await writeFile(config.identityPath, '');
  store = openStore(join(root, 'memory.sqlite'));
  for (const [i, memory] of memories.entries()) store.remember({ requestId: 'fixture-' + i, ...memory });
  index = createVectorIndex(config, store);
  for (let n = 0; index.status().pending && n < 10; n++) await index.sync();
  assert.equal(index.status().state, 'ready'); assert.equal(index.status().pending, 0);
  console.log(JSON.stringify({ phase: 'indexed', corpusHash, memories: memories.length, queries: queries.length, model }));
  const noVector = { search: async () => null };
  const baseline = variants.includes('baseline') ? (await import(pathToFileURL(join(
    process.env.FISH_MEMORY_BASELINE_DIR || join(output, 'rollback'), 'src/context.mjs')))).buildContext : null;

  function resultFor(q, ctx, elapsed, calls) {
    const selected = [...ctx.memories, ...ctx.openThreads];
    const predicted = selected.map(row => row.key).sort(), gold = [...q.gold].sort();
    const tp = predicted.filter(key => gold.includes(key)).length;
    const candidateKeys = ctx.trace?.candidates.filter(row => row.reason !== 'candidate_limit').map(row => row.key) || [];
    return { id: q.id, split: q.split, query: q.query, scope: q.scope, category: q.category, gold, predicted,
      tp, fp: predicted.length - tp, fn: gold.length - tp, exact: JSON.stringify(predicted) === JSON.stringify(gold),
      scopeLeaks: selected.filter(row => scopeKey(row.scope) !== scopeKey(q.scope)).length,
      candidateRecall: gold.length ? gold.filter(key => candidateKeys.includes(key)).length / gold.length : null,
      candidateComplete: gold.every(key => candidateKeys.includes(key)), reranked: ctx.reranked,
      strategy: ctx.strategy ?? 'baseline', replayDurationMs: elapsed,
      componentDurationMs: calls.reduce((sum, call) => sum + call.durationMs, 0),
      components: calls, trace: ctx.trace };
  }
  async function run(q, settings, variant, { record = true } = {}) {
    const before = componentCalls.length, start = performance.now();
    const semantic = variant.includes('deepseek') || variant.includes('rerank');
    const cfg = { ...config, ...settings,
      rerankUrl: variant.includes('deepseek') ? rankBase + '/deepseek/v1' : variant.includes('rerank8b') ? rankBase + '/qwen8b/v1'
        : variant.includes('rerank06b') ? rankBase + '/qwen06b/v1' : '',
      rerankProtocol: variant.includes('deepseek') ? 'chat' : 'rerank',
      rerankModel: variant.includes('deepseek') ? 'deepseek-flash' : variant.includes('rerank06b') ? 'qwen3-reranker-0.6b' : 'qwen3-reranker-8b' };
    const ctx = await (variant === 'baseline' ? baseline : buildContext)(q.query, cfg, store,
      variant.startsWith('keyword') ? noVector : index, null, q.scope);
    if (semantic && ctx.trace?.candidates.length) assert(ctx.reranked, `Judge fallback is not a successful ${variant} run: ${q.id}`);
    return record ? resultFor(q, ctx, performance.now() - start, componentCalls.slice(before)) : ctx;
  }
  function metrics(results) {
    const n = results.length, exact = results.filter(r => r.exact).length;
    const sum = name => results.reduce((s, r) => s + r[name], 0);
    const tp = sum('tp'), fp = sum('fp'), fn = sum('fn');
    const latencies = results.map(r => r.componentDurationMs).sort((a, b) => a - b);
    const p = exact / n, z = 1.96, den = 1 + z * z / n;
    const centre = (p + z * z / (2 * n)) / den, radius = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den;
    const noAnswer = results.filter(r => !r.gold.length), positive = results.filter(r => r.gold.length);
    return { queries: n, exact, exactRate: p, exactWilson95: [centre - radius, centre + radius],
      precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null,
      f1: 2 * tp + fp + fn ? 2 * tp / (2 * tp + fp + fn) : 0, tp, fp, fn, scopeLeaks: sum('scopeLeaks'),
      positiveQueriesWithAllGold: positive.filter(r => !r.fn).length / positive.length,
      positiveQueriesWithAnyGold: positive.filter(r => r.tp).length / positive.length,
      noAnswerCount: noAnswer.length, noAnswerCorrect: noAnswer.filter(r => !r.predicted.length).length,
      candidateCompleteRate: positive.filter(r => r.candidateComplete).length / positive.length,
      p50ComponentMs: latencies[Math.floor(n * 0.5)], p95ComponentMs: latencies[Math.min(n - 1, Math.floor(n * 0.95))] };
  }
  const calibration = queries.filter(q => q.split === 'calibration'), test = queries.filter(q => q.split === 'test');
  const offTrials = [];
  // All choices are made on calibration questions, before held-out scoring.
  for (const vectorMinScore of [0.5, 0.56, 0.62, 0.68])
    for (const lexicalMinCoverage of [0.25, 0.4, 0.55])
      for (const recallScoreMargin of [0.08, 0.16, 0.26]) {
        const settings = { vectorMinScore, lexicalMinCoverage, recallScoreMargin };
        const results = [];
        for (const q of calibration) results.push(await run(q, settings, 'hybrid_off'));
        offTrials.push({ settings, metrics: metrics(results) });
      }
  offTrials.sort((a, b) => b.metrics.exactRate - a.metrics.exactRate || b.metrics.f1 - a.metrics.f1 || b.metrics.precision - a.metrics.precision);
  let selectedOff = offTrials[0].settings;
  const lockedPath = join(output, 'calibration-lock.json');
  const locked = await readFile(lockedPath, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (locked) { assert.equal(locked.corpusHash, corpusHash); selectedOff = locked.selectedOff; }
  else await writeFile(lockedPath, JSON.stringify({ lockedAt: new Date().toISOString(), corpusHash, selectedOff, offTrials }, null, 2));
  console.log(JSON.stringify({ phase: 'calibrated_without_reranker', selectedOff, best: offTrials[0].metrics }));
  const all = {};
  for (const variant of variants) {
    let settings = variant === 'baseline' ? { vectorMinScore: 0.42 } : selectedOff;
    if (variant.includes('deepseek')) settings = { ...settings, rerankMinScore: 0.5 };
    if (variant.includes('rerank')) {
      const rankLockPath = join(output, `calibration-${variant}.json`);
      let lockedRank = await readFile(rankLockPath, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (!lockedRank) {
        const trials = [];
        for (const rerankMinScore of [0.1, 0.2, 0.35, 0.5, 0.65, 0.8]) {
          const rows = []; for (const q of calibration) rows.push(await run(q, { ...settings, rerankMinScore }, variant));
          trials.push({ rerankMinScore, metrics: metrics(rows) });
        }
        trials.sort((a, b) => b.metrics.exactRate - a.metrics.exactRate || b.metrics.f1 - a.metrics.f1);
        lockedRank = { lockedAt: new Date().toISOString(), corpusHash, rerankMinScore: trials[0].rerankMinScore, trials };
        await writeFile(rankLockPath, JSON.stringify(lockedRank, null, 2));
      }
      settings = { ...settings, rerankMinScore: lockedRank.rerankMinScore };
    }
    // API binary selection has no tunable confidence threshold. Preserve its
    // calibration results too, without modifying the prompt using test labels.
    const calibrationResults = [];
    for (const q of calibration) calibrationResults.push(await run(q, settings, variant));
    await writeFile(join(output, `${variant}-frozen-settings.json`), JSON.stringify({ frozenAt: new Date().toISOString(), corpusHash, settings,
      calibration: metrics(calibrationResults), judgePrompt: variant.includes('deepseek') ? judgePrompt : undefined }, null, 2));
    const results = [];
    for (const q of test) {
      results.push(await run(q, settings, variant));
      if (results.length % 12 === 0) console.log(JSON.stringify({ phase: 'heldout', variant, done: results.length, total: test.length }));
    }
    const categories = Object.fromEntries([...new Set(test.map(q => q.category))].map(category => [category, metrics(results.filter(r => r.category === category))]));
    all[variant] = { corpusHash, variant, settings, model, dimensions: config.dimensions, metrics: metrics(results), categories,
      calibration: metrics(calibrationResults), results, latencyNote: 'Cold component times for cached embeddings and judge responses; replay time is not end-to-end latency. Indexing excluded.' };
    await writeFile(join(output, `${variant}-results.json`), JSON.stringify(all[variant], null, 2));
    console.log(JSON.stringify({ phase: 'variant_done', variant, metrics: all[variant].metrics }));
  }
  if (process.env.FISH_MEMORY_EVAL_FRESH_TIMINGS === '1') {
    // A separate measurement: bypass evaluator response caches and run the
    // production buildContext against actual services after model warm-up.
    globalThis.fetch = rawFetch;
    const timings = [], examples = [0, 6, 8, 14, 16, 19].map(i => calibration[i]);
    const credentialText = await readFile(process.env.FISH_MEMORY_EVAL_DSH_CREDENTIALS || join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml'), 'utf8');
    const rawKey = credentialText.match(/^\s*DEEPSEEK_API_KEY:\s*(.+?)\s*$/m)?.[1];
    assert(rawKey, 'DSH DeepSeek credential missing');
    const apiKey = rawKey.startsWith('"') ? JSON.parse(rawKey) : rawKey.replace(/^'|'$/g, '');
    for (const variant of ['hybrid_off', 'hybrid_deepseek', 'hybrid_rerank8b']) {
      const settings = all[variant]?.settings || (await readFile(join(output, `${variant}-results.json`), 'utf8').then(JSON.parse)).settings;
      const cfg = { ...config, ...settings, vectorTimeout: 2500, rerankTimeout: 10000,
        rerankUrl: variant === 'hybrid_deepseek' ? 'https://api.deepseek.com' : variant === 'hybrid_rerank8b' ? process.env.FISH_MEMORY_EVAL_RERANK_URL : '',
        rerankModel: variant === 'hybrid_deepseek' ? 'deepseek-flash' : 'qwen3-reranker-8b',
        rerankKey: variant === 'hybrid_deepseek' ? apiKey : '', rerankProtocol: variant === 'hybrid_deepseek' ? 'chat' : 'rerank' };
      for (const q of examples) {
        const started = performance.now(), ctx = await buildContext(q.query, cfg, store, index, null, q.scope);
        timings.push({ variant, queryId: q.id, query: q.query, scope: q.scope, durationMs: performance.now() - started,
          reranked: ctx.reranked, strategy: ctx.strategy, predicted: [...ctx.memories, ...ctx.openThreads].map(row => row.key) });
      }
    }
    await writeFile(join(output, 'fresh-pipeline-timings.json'), JSON.stringify({ measuredAt: new Date().toISOString(), corpusHash,
      note: 'Six fixed calibration queries per strategy, no evaluator response cache, warm loaded models. Includes embedding, real temporary Qdrant, decision and context construction; excludes DSH, answer generation, indexing and model load.',
      settings: { vectorTimeout: 2500, rerankTimeout: 10000 }, results: timings }, null, 2));
    console.log(JSON.stringify({ phase: 'fresh_pipeline_timings_done', samples: timings.length }));
  }
  await writeFile(join(output, `run-${Date.now()}.json`), JSON.stringify({ corpusHash, variants, generatedAt: new Date().toISOString(), protocol,
    qdrant: 'isolated disposable process', embeddingModel: model, dimensions: config.dimensions,
    summaries: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.metrics])) }, null, 2));
} finally {
  globalThis.fetch = rawFetch;
  await index?.close(); store?.close();
  await new Promise(done => ranker.close(done));
  if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
  await writeFile(join(output, 'qdrant.log'), qdrantLog);
  await rm(root, { recursive: true, force: true });
}
