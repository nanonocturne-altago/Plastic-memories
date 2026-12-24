import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createIdentityCheck, createIdentitySampler, probeTexts } from '../src/embedding-identity.mjs';
import { LocalLlama } from '../src/local-llama.mjs';
import { openStore } from '../src/store.mjs';
import { freePort, startMemory, startTestQdrant, tempDir } from './helpers.mjs';

test('固定公开文本在持久 SQLite 基线上比较，容忍噪声、单句偏差和一次性异常', async t => {
  const root = await tempDir();
  const store = openStore(join(root, 'fixture.sqlite'));
  t.after(() => store.close());
  let round = 0, variation = () => 0, offline = false;
  const calls = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { input, model } = JSON.parse(Buffer.concat(chunks));
    assert.equal(model, 'same-alias');
    const i = probeTexts.indexOf(input);
    assert.notEqual(i, -1);
    if (!i) round++;
    calls.push(input);
    if (offline) return res.writeHead(503).end();
    const change = variation(i, round);
    const vector = [1 - change, change, 0];
    res.end(JSON.stringify({ data: [{ embedding: vector }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const config = { embedModel: 'same-alias', embedUrl: 'http://127.0.0.1:' + provider.address().port, dimensions: 3 };
  function open() { return createIdentityCheck(config, store, createIdentitySampler(config)); }
  let check = open();
  async function verify(expected) {
    await check.check(true);
    assert.equal(check.status().state, expected);
  }
  await verify('matched');
  await verify('matched');
  variation = () => 0.015;
  await verify('matched');
  variation = i => i === 0 ? 1 : 0;
  await verify('matched');
  const transient = round + 1;
  variation = (_, r) => r === transient ? 1 : 0;
  await verify('unstable');
  assert.equal(check.blocked, false);
  offline = true;
  await verify('unavailable');
  offline = false;
  variation = () => 1;
  await verify('changed');
  await verify('changed');
  assert.equal(check.generation, '');
  check = open();
  assert.equal(check.blocked, true);
  await verify('matched');
  assert(check.generation);
  const generation = check.generation;
  check = open();
  await verify('matched');
  assert.equal(check.generation, generation);
  assert(calls.length >= probeTexts.length * 10);
  config.embedRebuildId = 'operator-approved-replacement';
  variation = () => 0;
  check = open();
  await verify('matched');
  assert.notEqual(check.generation, generation);
  const applied = check.generation;
  check = open();
  await verify('matched');
  assert.equal(check.generation, applied);
  variation = () => 1;
  await verify('changed');
  assert.equal(check.generation, applied);
});

const { PM_TEST_LLAMA_SERVER: server, PM_TEST_GGUF_A: first, PM_TEST_GGUF_B: second } = process.env;
const qdrantBin = process.env.FISH_MEMORY_TEST_QDRANT_BIN;
const realModels = { skip: !(server && first && second && qdrantBin), timeout: 300000 };
const fact = { requestId: 'original', key: 'fixture', text: '湖边的小屋里有一盏铜灯。' };
const pending = { requestId: 'pending', key: 'pending', text: '等待新索引的记录。' };

async function listen(t, handler) {
  const http = createServer(handler).listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => new Promise(resolve => http.close(resolve)));
  return 'http://127.0.0.1:' + http.address().port;
}

// Only the service uses the recorder. Assertions inspect the real Qdrant directly.
async function fixture(t, root, { base, alias, dimensions }) {
  const backend = await startTestQdrant(t, join(root, 'qdrant'));
  const points = [];
  const url = await listen(t, (req, res) => {
    const path = new URL(req.url, backend).pathname;
    if (path.includes('/points')) points.push(req.method + ' ' + path);
    const upstream = request(backend + req.url, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', err => res.destroy(err));
    req.pipe(upstream);
  });
  async function keys(collection) {
    const res = await fetch(backend + '/collections/' + collection + '/points/scroll', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ with_payload: true, limit: 10 }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result.points.map(p => p.payload.fact_key).sort();
  }
  let memory;
  async function launch(sha = '') {
    memory = await startMemory(t, join(root, 'data'), {
      FISH_MEMORY_QDRANT_URL: url, FISH_MEMORY_EMBED_URL: base, FISH_MEMORY_EMBED_MODEL: alias,
      FISH_MEMORY_EMBED_DIM: String(dimensions), FISH_MEMORY_EMBED_GGUF_SHA256: sha,
    });
  }
  async function call(path, body) {
    const result = await memory.call('/v1/' + path, body);
    assert.equal(result.status, 200);
    return result.body;
  }
  const read = async () => (await call('status')).vector;
  async function wait(predicate) {
    let vector;
    for (let n = 0; n < 300; n++) {
      vector = await read();
      if (predicate(vector)) return vector;
      await setTimeout(100);
    }
    assert.fail(JSON.stringify(vector) + '\n' + memory.log());
  }
  const ready = () => wait(v => v.embedding.indexed && !v.pending && v.state === 'ready'
    && v.embedding.fingerprint.state === 'matched');
  async function recheck(method, state) {
    const previous = (await read()).embedding.fingerprint.checkedAt;
    await call('embedding-check', {});
    const vector = await wait(v => v.embedding.fingerprint.checkedAt !== previous);
    assert.equal(vector.embedding.fingerprint.method, method);
    assert.equal(vector.embedding.fingerprint.state, state);
    return vector;
  }
  async function hit(collection) {
    const start = points.length;
    const result = await call('context', { query: fact.text });
    assert.equal(result.mode, 'hybrid');
    assert(result.memories.some(m => m.text === fact.text));
    assert(result.trace.candidates.some(c => c.key === fact.key && c.selected && c.vectorScore > 0.9));
    assert(points.slice(start).includes('POST /collections/' + collection + '/points/query'));
  }
  async function seed(sha) {
    await launch(sha);
    await call('remember', fact);
    const { collection } = await ready();
    assert(points.includes('PUT /collections/' + collection + '/points'));
    assert.deepEqual(await keys(collection), [fact.key]);
    await hit(collection);
    return collection;
  }
  async function recover(old, sha) {
    const start = points.length;
    const { indexes } = await call('overview-status', { sessionOnly: true });
    assert.equal(indexes[0].vector.embedding.fingerprint.state, 'changed');
    const local = await call('context', { query: fact.text });
    assert.equal(local.mode, 'keyword');
    assert(local.memories.some(m => m.text === fact.text));
    await call('remember', pending);
    assert.equal((await read()).pending, 1);
    await memory.stop();
    assert.deepEqual(points.slice(start), []);
    assert.deepEqual(await keys(old), [fact.key]);

    await launch(sha);
    const after = await ready();
    assert.notEqual(after.collection, old);
    if (sha) assert.equal(after.embedding.fingerprint.sha256, sha);
    await recheck(sha ? 'gguf-sha256' : 'api-probes', 'matched');
    assert.deepEqual(await keys(after.collection), [fact.key, pending.key]);
    await hit(after.collection);
    assert.deepEqual(points.slice(start).filter(p => p.includes('/collections/' + old + '/')), []);
    t.diagnostic('旧索引停用期间点请求 0，重启后新集合包含原记录与待索引记录，向量命中已确认');
  }
  return { seed, points, recheck, recover, hit };
}

test('同一 API 别名和维度下稳定漂移，两次确认后禁止旧索引读写，重启恢复', { skip: !qdrantBin }, async t => {
  const alias = 'same-alias', calls = [];
  let vector = [1, 0, 0];
  const base = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { input, model } = JSON.parse(Buffer.concat(chunks));
    assert.equal(model, alias);
    calls.push({ input, vector });
    res.end(JSON.stringify({ data: [{ embedding: vector }] }));
  });
  const db = await fixture(t, await tempDir(), { base, alias, dimensions: 3 });
  const old = await db.seed();
  await db.recheck('api-probes', 'matched');
  const round = () => probeTexts.map(input => ({ input, vector }));
  assert.deepEqual(calls.slice(-probeTexts.length), round());
  const start = calls.length;
  // Every new unit vector is orthogonal to the corresponding baseline, including non-probe inputs.
  vector = [0, 1, 0];
  await db.recheck('api-probes', 'changed');
  assert.deepEqual(calls.slice(start), [...round(), ...round()]);
  await db.recover(old);
});

async function llama(t) {
  const root = await tempDir(), runtime = join(root, 'llama');
  await mkdir(runtime);
  await writeFile(join(runtime, 'profiles.json'), JSON.stringify({ server }));
  const manager = new LocalLlama(runtime, runtime);
  const stop = () => manager.request({ op: 'stop', role: 'embed' });
  t.after(stop);
  const port = await freePort();
  async function load(model) {
    const loaded = await manager.request({ op: 'start', role: 'embed', config: { server, model, port, cpu: true } });
    const res = await fetch(loaded.base + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: loaded.alias, input: '独立测试' }) });
    assert.equal(res.status, 200);
    assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
    const dimensions = (await res.json()).data[0].embedding.length;
    return { ...loaded, dimensions };
  }
  const initial = await load(first);
  async function replace(model) {
    await stop();
    const loaded = await load(model);
    for (const field of ['alias', 'base', 'dimensions']) assert.equal(loaded[field], initial[field]);
    return loaded.sha256;
  }
  t.diagnostic('同名 ' + initial.alias + '，实测 ' + initial.dimensions + ' 维');
  return { db: await fixture(t, root, initial), sha: initial.sha256, replace };
}

test('本地 llama.cpp 同名同维真实 GGUF，文件替换报警、重启重建和恢复旧记忆', realModels, async t => {
  const { db, sha, replace } = await llama(t);
  const old = await db.seed(sha);
  assert.equal(await replace(first), sha);
  await db.recheck('gguf-sha256', 'matched');
  const replacement = await replace(second);
  assert.notEqual(replacement, sha);
  t.diagnostic('SHA-256 ' + sha + ' → ' + replacement);
  await db.recheck('gguf-sha256', 'changed');
  await db.recover(old, replacement);
});

test('指定 Qwen3-Embedding-8B 文件的 API 对照，同量化重启与 Q8_0 → f16 沿用集合', realModels, async t => {
  const a = 'd20ddc71e8a5c4344f2343481e242233a997dc5eaff442427a945836c97b4deb';
  const b = '62e26262dabdbfe2fa47b28912a73a0959fe0df2f3e97c25a7af53fe432e3e7a';
  const { db, sha, replace } = await llama(t);
  assert.equal(sha, a, '此兼容对照仅适用于指定摘要的 Q8_0');
  const old = await db.seed();
  for (const [model, expected] of [[first, a], [second, b], [second, b]]) {
    assert.equal(await replace(model), expected, '此兼容对照仅适用于已核验的两份文件');
    const start = db.points.length;
    const current = await db.recheck('api-probes', 'matched');
    assert.equal(current.collection, old);
    assert.equal(current.pending, 0);
    await db.hit(old);
    assert(db.points.slice(start).every(p => p.endsWith('/points/query')));
    t.diagnostic(expected.slice(0, 12) + ' matched，沿用集合');
  }
});
