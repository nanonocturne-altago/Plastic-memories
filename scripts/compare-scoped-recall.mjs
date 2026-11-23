// Controlled retrieval comparison, with identical gold facts and real Qdrant +
// local embeddings. This measures scope leakage separately from model extraction.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { openStore } from '../src/store.mjs';
import { createVectorIndex } from '../src/vector.mjs';
import { buildContext } from '../src/context.mjs';

const baseline = process.env.FISH_MEMORY_BASELINE_DIR, binary = process.env.FISH_MEMORY_TEST_QDRANT_BIN;
assert(baseline && binary, 'Set FISH_MEMORY_BASELINE_DIR and FISH_MEMORY_TEST_QDRANT_BIN');
const oldStore = (await import(pathToFileURL(join(resolve(baseline), 'src/store.mjs')))).openStore;
const oldIndex = (await import(pathToFileURL(join(resolve(baseline), 'src/vector.mjs')))).createVectorIndex;
const oldContext = (await import(pathToFileURL(join(resolve(baseline), 'src/context.mjs')))).buildContext;
const root = await mkdtemp(join(tmpdir(), 'fish-scope-recall-'));
const output = resolve(process.env.FISH_MEMORY_RECALL_REPORT || '../coding_records/2026-11-19_fish-memory-dialogue-context');
const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
const port = socket.address().port; await new Promise(done => socket.close(done));
const settings = join(root, 'qdrant.yaml');
await writeFile(settings, `telemetry_disabled: true\nservice:\n  host: 127.0.0.1\n  http_port: ${port}\n  grpc_port: null\nstorage:\n  storage_path: ${JSON.stringify(join(root, 'storage'))}\n  snapshots_path: ${JSON.stringify(join(root, 'snapshots'))}\n`);
const child = spawn(binary, ['--config-path', settings], { cwd: root, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; child.stdout.on('data', chunk => { log += chunk; }); child.stderr.on('data', chunk => { log += chunk; });
const stores = [], indexes = [];
try {
  let ready = false;
  for (let n = 0; n < 100; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(log); await setTimeout(30); }
  assert(ready, 'temporary Qdrant did not start');
  const embedUrl = process.env.FISH_MEMORY_EVAL_EMBED_URL || 'http://127.0.0.1:18435/v1';
  const headers = { 'content-type': 'application/json', ...(process.env.FISH_MEMORY_EVAL_EMBED_KEY ? { authorization: `Bearer ${process.env.FISH_MEMORY_EVAL_EMBED_KEY}` } : {}) };
  const modelResponse = await fetch(embedUrl + '/models', { headers });
  assert(modelResponse.ok, 'local embedding models HTTP ' + modelResponse.status);
  const models = await modelResponse.json();
  const model = process.env.FISH_MEMORY_EVAL_EMBED_MODEL || models.data[0].id;
  const vector = await (await fetch(embedUrl + '/embeddings', { method: 'POST', headers,
    body: JSON.stringify({ model, input: '测试记忆的范围隔离' }) })).json();
  const dimensions = vector.data[0].embedding.length;
  const config = { companion: 'eval', qdrantUrl: `http://127.0.0.1:${port}`, embedUrl, embedModel: model, dimensions,
    vectorMinScore: 0.42, vectorTimeout: 10000, identityPath: join(root, 'identity.md'), embedKey: process.env.FISH_MEMORY_EVAL_EMBED_KEY };
  await writeFile(config.identityPath, '');
  const base = oldStore(join(root, 'baseline.sqlite')), upgraded = openStore(join(root, 'upgraded.sqlite')); stores.push(base, upgraded);
  const fixtures = [
    { scope: { mode: 'real' }, text: '现实中的用户喜欢草莓酸奶' },
    { scope: { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' }, text: '海边剧情中的用户角色喜欢蓝莓酸奶' },
    { scope: { mode: 'roleplay', worldId: 'seaside', timelineId: 'alternate' }, text: '另一条剧情线中的用户角色喜欢桃子酸奶' },
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const fact = { requestId: 'write-' + index, kind: 'preference', importance: 0.5, eventAt: new Date().toISOString(), text: fixture.text };
    base.remember({ ...fact, key: 'preference.yogurt.' + index });
    upgraded.remember({ ...fact, key: 'preference.yogurt', scope: fixture.scope });
  }
  const a = oldIndex(config, base), b = createVectorIndex(config, upgraded); indexes.push(a, b);
  for (const index of indexes) { for (let n = 0; n < 15 && index.status().pending; n++) await index.sync(); assert.equal(index.status().state, 'ready'); }
  const results = [];
  for (const fixture of fixtures) {
    const query = '我喜欢什么口味的酸奶？';
    for (const variant of ['baseline', 'upgraded']) {
      let rawVectorCandidates = null;
      if (variant === 'upgraded') {
        const points = await b.search(query, fixture.scope);
        assert.equal(points?.length, 1, 'Qdrant must filter the scope before top-K');
        rawVectorCandidates = points.length;
      }
      const started = performance.now();
      const ctx = variant === 'baseline' ? await oldContext(query, config, base, a)
        : await buildContext(query, config, upgraded, b, null, fixture.scope);
      const texts = ctx.memories.map(row => row.text);
      results.push({ variant, scope: fixture.scope, query, texts, targetFound: texts.includes(fixture.text),
        foreignMemories: texts.filter(text => text !== fixture.text).length, rawVectorCandidates, mode: ctx.mode, durationMs: Math.round(performance.now() - started) });
    }
  }
  for (const row of results.filter(row => row.variant === 'upgraded')) { assert(row.targetFound); assert.equal(row.foreignMemories, 0); assert.equal(row.mode, 'hybrid'); }
  const totals = Object.fromEntries(['baseline', 'upgraded'].map(variant => [variant, {
    targetsFound: results.filter(row => row.variant === variant && row.targetFound).length,
    foreignMemories: results.filter(row => row.variant === variant).reduce((n, row) => n + row.foreignMemories, 0),
  }]));
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'retrieval-comparison.json'), JSON.stringify({ generatedAt: new Date().toISOString(), qdrant: 'isolated temporary process',
    model, dimensions, facts: fixtures, results, totals, caveat: 'Controlled gold facts, three scope queries; verifies retrieval isolation, not extraction quality or general recall accuracy.' }, null, 2) + '\n');
  console.log(JSON.stringify({ model, dimensions, totals, results }));
} finally {
  for (const index of indexes) await index.close();
  for (const store of stores) store.close();
  if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
  await rm(root, { recursive: true, force: true });
}
