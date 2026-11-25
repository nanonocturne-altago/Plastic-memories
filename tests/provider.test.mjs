import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createFishMemoryProvider } from '../dsh/provider.mjs';
import { startMemory, startTestQdrant, tempDir, token } from './helpers.mjs';

test('文字副本写入宿主绑定的记忆池和范围，继续使用独立的长期召回', async t => {
  const store = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'records' });
  const scope = { mode: 'roleplay', worldId: 'library', timelineId: 'chapter-one' };
  const source = { sessionId: 'bound-dialogue' };
  const provider = createFishMemoryProvider({ serviceUrl: store.base, token,
    getBinding: chat => chat.sessionId === source.sessionId ? { pool: 'records', scope } : null });
  const copy = { turnId: 'turn-1', user: '测试文字副本内容', assistant: '收到。' };
  await assert.rejects(provider.saveTurn({ ...copy, source: { sessionId: 'other-dialogue' } }), /尚未绑定/u);
  await provider.saveTurn({ ...copy, source });
  await provider.saveTurn({ ...copy, source });
  const path = '/v1/turns?sessionId=bound-dialogue&turnId=turn-1';
  const headers = { 'x-fish-memory-pool': 'records', 'x-fish-memory-context': JSON.stringify(scope) };
  const saved = await store.call(path, undefined, { headers });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.user_text, copy.user);
  assert.equal(saved.body.assistant_text, copy.assistant);
  assert.equal((await store.call('/v1/history/search', { query: copy.user }, { headers })).body.coverage.turns, 1);
  assert.equal((await store.call(path)).status, 404);
  assert.deepEqual(await provider.recall({ query: copy.user, source }), { facts: [], history: [] });
});

test('可选适配器遵守宿主绑定、范围和取消，冷档在换模型及空集合恢复后自动重建',
  { skip: !process.env.FISH_MEMORY_TEST_QDRANT_BIN }, async t => {
    const directory = await tempDir();
    const address = await startTestQdrant(t, join(directory, 'qdrant'));
    let pauseArchive = false;
    const embeddings = createServer(async (req, res) => {
      if (req.url !== '/v1/embeddings') return res.writeHead(404).end();
      const parts = [];
      for await (const part of req) parts.push(part);
      const { input } = JSON.parse(Buffer.concat(parts));
      if (pauseArchive && input.includes('### 用户')) return res.writeHead(503).end();
      const vector = /青瓷唱片|老式密纹/u.test(input) ? [1, 0, 0] : [0, 1, 0];
      res.end(JSON.stringify({ data: [{ embedding: vector }] }));
    }).listen(0, '127.0.0.1');
    await once(embeddings, 'listening');
    t.after(() => new Promise(resolve => embeddings.close(resolve)));

    const env = { FISH_MEMORY_QDRANT_URL: address, FISH_MEMORY_POOLS: 'records',
      FISH_MEMORY_EMBED_URL: `http://127.0.0.1:${embeddings.address().port}/v1`, FISH_MEMORY_EMBED_DIM: '3' };
    const launch = model => startMemory(t, join(directory, 'memory'), { ...env, FISH_MEMORY_EMBED_MODEL: model });
    const real = { mode: 'real' }, story = { mode: 'roleplay', worldId: 'fiction', timelineId: 'main' };
    const source = { conversationId: randomUUID(), sessionId: 'opted-in', providerId: 'host-test' };
    const requests = [];
    const getBinding = chat => chat?.providerId === source.providerId && chat.sessionId === source.sessionId
      ? { pool: 'records', scope: chat.scope ?? real } : null;
    const bound = (memory, request) => createFishMemoryProvider({ serviceUrl: memory.base, token, getBinding, request });
    const store = await launch('initial');
    const provider = bound(store, async (url, request) => {
      requests.push(new URL(url).pathname);
      return fetch(url, request);
    });
    const fixed = { text: '青瓷唱片存放在北区恒温柜', key: 'record.location', requestId: 'record' };
    assert.deepEqual(await provider.recall({ source: { ...source, sessionId: 'not-bound' }, query: '青瓷唱片' }), { facts: [], history: [] });
    assert.deepEqual(await provider.recall({ source: { ...source, providerId: 'deepseek-harness-workspace' },
      query: '青瓷唱片' }), { facts: [], history: [] });
    await assert.rejects(provider.remember({ source: { ...source, sessionId: null }, ...fixed }), /尚未绑定/u);
    assert.equal(requests.length, 0);

    await provider.remember({ source, ...fixed });
    await provider.remember({ source: { ...source, scope: story }, ...fixed, text: '剧情中的青瓷唱片存放在雾港钟楼' });
    assert.deepEqual((await store.call('/v1/memories')).body.items, []);
    assert.equal((await provider.recall({ source, query: '青瓷唱片' })).facts[0].text, fixed.text);
    assert.match((await provider.recall({ source: { ...source, scope: story }, query: '青瓷唱片' })).facts[0].text, /雾港钟楼/u);
    await assert.rejects(provider.resolveScope({ ...source, scope: story }), /现实会话/u);

    const day = '2026-11-21';
    const markdown = '# 归档测试\n\n### 用户\n我们一起校对了青瓷唱片的旧式刻纹。\n' + '空'.repeat(8000);
    const checksum = createHash('sha256').update(markdown).digest('hex');
    const document = { source, day, markdown, checksum };
    const target = await provider.resolveScope(source);
    assert.equal(target.label, 'records');
    await assert.rejects(provider.saveArchive(document, { scopeId: 'another-target' }), /重新确认/u);
    await assert.rejects(provider.saveArchive({ ...document, checksum: '0'.repeat(64) }, { scopeId: target.id }), /校验和/u);

    const abort = new AbortController();
    let posted = 0;
    const cancelAfterOnePage = bound(store, async (url, request) => {
      const response = await fetch(url, request);
      if (request.method === 'POST' && url.endsWith('/conversation-archives')) {
        posted++;
        // Receive the first durable page, then cancel before sending page two.
        const original = response.json.bind(response);
        response.json = async () => {
          const result = await original();
          abort.abort(new Error('fixture cancelled'));
          return result;
        };
      }
      return response;
    });
    await assert.rejects(cancelAfterOnePage.saveArchive(document, { scopeId: target.id, signal: abort.signal }), /fixture cancelled/u);
    assert.equal(posted, 1);
    const receipt = await provider.saveArchive(document, { scopeId: target.id });
    assert.deepEqual(await provider.saveArchive(document, { scopeId: target.id }), receipt);
    assert(receipt.chunks > 1);
    assert.equal(receipt.checksum, checksum);
    assert.equal((await provider.recall({ source, query: '老式密纹' })).history.length, 0);
    assert.equal((await provider.recall({ source: { ...source, scope: story }, query: '青瓷唱片', includeArchive: true })).history.length, 0);
    assert.match((await provider.recall({ source, query: '老式密纹', includeArchive: true })).history[0].text, /青瓷唱片/u);

    const headers = { 'x-fish-memory-pool': 'records' };
    const count = async collection => {
      const response = await fetch(`${address}/collections/${collection}/points/count`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"exact":true}',
      });
      assert.equal(response.status, 200);
      return (await response.json()).result.count;
    };
    async function indexed(memory) {
      const target = bound(memory);
      for (let i = 0; i < 120; i++) {
        const { body } = await memory.call('/v1/status', undefined, { headers });
        if (body.archiveIndex.total === 2 && body.archiveIndex.pending === 0 && body.archiveIndex.state === 'ready'
            && body.vector.state === 'ready' && body.vector.pending === 0) {
          assert.equal(await count(body.archiveIndex.collection), receipt.chunks);
          const { facts, history } = await target.recall({ source, query: '老式密纹', includeArchive: true });
          assert.equal(facts[0]?.text, fixed.text);
          assert.match(history[0]?.text, /青瓷唱片/u);
          return body.archiveIndex.collection;
        }
        await setTimeout(100);
      }
      assert.fail(memory.log());
    }

    const before = await indexed(store);
    await store.stop();
    pauseArchive = true;
    const upgraded = await launch('replacement');
    let stalled;
    for (let attempt = 0; attempt < 80; attempt++) {
      const { body } = await upgraded.call('/v1/status', undefined, { headers });
      if (body.vector.state === 'ready' && !body.vector.pending && body.archiveIndex.state === 'degraded'
          && body.archiveIndex.pending > 0) { stalled = body.vector.embedding; break; }
      await setTimeout(100);
    }
    assert.equal(stalled?.rebuilding, true);
    assert.deepEqual(stalled.indexed, { model: 'initial', dimensions: 3 });
    pauseArchive = false;
    const after = await indexed(upgraded);
    assert.notEqual(before, after);
    const rebuilt = (await upgraded.call('/v1/status', undefined, { headers })).body.vector.embedding;
    assert.deepEqual(rebuilt.indexed, { model: 'replacement', dimensions: 3 });
    assert.equal(rebuilt.rebuilding, false);
    await upgraded.stop();
    const collection = `${address}/collections/${after}`;
    const { result: info } = await (await fetch(collection)).json();
    assert.equal((await fetch(collection, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(collection, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vectors: info.config.params.vectors, metadata: info.config.metadata }) })).status, 200);
    assert.equal(await count(after), 0);
    const restarted = await launch('replacement');
    assert.equal(await indexed(restarted), after);
    const history = await restarted.call('/v1/history/search', { query: '青瓷唱片' }, { headers });
    assert.equal(history.body.coverage.turns, 0);
    assert.match(history.body.hits[0].excerpt, /青瓷唱片/u);
  });
