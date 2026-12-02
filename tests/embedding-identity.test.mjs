import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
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
test('本地 llama.cpp 同名同维真实 GGUF，文件替换报警、重启重建和恢复旧记忆',
  { skip: !(server && first && second && process.env.FISH_MEMORY_TEST_QDRANT_BIN), timeout: 240000 }, async t => {
    const root = await tempDir(), runtime = join(root, 'llama');
    await mkdir(runtime);
    await writeFile(join(runtime, 'profiles.json'), JSON.stringify({ server }));
    const manager = new LocalLlama(runtime, runtime);
    t.after(() => manager.request({ op: 'stop', role: 'embed' }));
    const port = await freePort();
    const startModel = model => manager.request({ op: 'start', role: 'embed', config: { server, model, port, cpu: true } });
    const stop = () => manager.request({ op: 'stop', role: 'embed' });
    const loaded = await startModel(first);
    async function dimension() {
      const res = await fetch(loaded.base + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: loaded.alias, input: '独立测试' }) });
      assert.equal(res.status, 200);
      return (await res.json()).data[0].embedding.length;
    }
    const dimensions = await dimension();
    assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
    const qdrant = await startTestQdrant(t, join(root, 'qdrant'));
    const launch = (sha, dir = 'data') => startMemory(t, join(root, dir), { FISH_MEMORY_QDRANT_URL: qdrant,
      FISH_MEMORY_EMBED_URL: loaded.base, FISH_MEMORY_EMBED_MODEL: loaded.alias,
      FISH_MEMORY_EMBED_DIM: String(dimensions), FISH_MEMORY_EMBED_GGUF_SHA256: sha });
    let memory = await launch(loaded.sha256);
    // A second isolated store treats precisely the same HTTP endpoint as an external API.
    const external = await launch('', 'api-data');
    async function read(service = memory) { return (await service.call('/v1/status')).body.vector; }
    async function wait(predicate, service = memory) {
      for (let n = 0; n < 200; n++) {
        const state = await read(service);
        if (predicate(state)) return state;
        await setTimeout(100);
      }
      assert.fail(service.log());
    }
    async function recheck(service = memory) {
      const prev = (await read(service)).embedding.fingerprint.checkedAt;
      assert.equal((await service.call('/v1/embedding-check', {})).status, 200);
      return (await wait(v => v.embedding.fingerprint.checkedAt !== prev, service)).embedding.fingerprint;
    }
    const fact = { requestId: 'original', key: 'fixture', text: '湖边的小屋里有一盏铜灯。' };
    await memory.call('/v1/remember', fact);
    const initial = await wait(v => v.embedding.indexed && !v.pending);
    await external.call('/v1/remember', fact);
    await wait(v => v.embedding.indexed && !v.pending && v.embedding.fingerprint.state === 'matched', external);
    await stop();
    assert.equal((await startModel(first)).sha256, loaded.sha256);
    assert.equal((await recheck()).state, 'matched');
    assert.equal((await recheck(external)).state, 'matched');
    await stop();
    const replacement = await startModel(second);
    assert.equal(replacement.alias, loaded.alias);
    assert.notEqual(replacement.sha256, loaded.sha256);
    assert.equal(await dimension(), dimensions);
    const changed = await recheck();
    assert.equal(changed.state, 'changed');
    assert.equal(changed.method, 'gguf-sha256');
    const apiChange = await recheck(external);
    assert.equal(apiChange.method, 'api-probes');
    assert.equal(apiChange.state, 'changed');
    const { indexes } = (await memory.call('/v1/overview-status', { sessionOnly: true })).body;
    assert.equal(indexes[0].vector.embedding.fingerprint.state, 'changed');
    await memory.call('/v1/remember', { requestId: 'pending', key: 'pending', text: '等待新索引的记录。' });
    assert.equal((await read()).pending, 1);
    await memory.stop();
    memory = await launch(replacement.sha256);
    const after = await wait(v => !v.pending && v.state === 'ready' && v.embedding.fingerprint.state === 'matched');
    assert.notEqual(after.collection, initial.collection);
    assert.equal(after.embedding.fingerprint.sha256, replacement.sha256);
    assert.equal((await recheck()).state, 'matched');
    const recalled = (await memory.call('/v1/context', { query: fact.text })).body;
    assert.equal(recalled.mode, 'hybrid');
    assert(recalled.memories.some(m => m.text === fact.text));
    t.diagnostic('同名 ' + loaded.alias + '，实测 ' + dimensions + ' 维，SHA-256 '
      + loaded.sha256.slice(0, 12) + ' → ' + replacement.sha256.slice(0, 12));
  });

