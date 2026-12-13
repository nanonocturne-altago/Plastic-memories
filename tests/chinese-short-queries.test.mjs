import assert from 'node:assert/strict';
import { test } from 'node:test';
import corpus from '../eval/chinese-short-queries.json' with { type: 'json' };
import { startMemory, tempDir } from './helpers.mjs';

test('中文对照题按完整 ID 列表评分，短查询实验独立于旧策略', async t => {
  for (const enabled of [false, true]) {
    const { call } = await startMemory(t, await tempDir(), enabled ? { FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: '1' } : {});
    for (const [key, text] of corpus.facts) {
      const response = await call('/v1/remember', { requestId: key, key, text, kind: 'event', importance: 0.5,
        eventAt: '2026-11-21T10:00:00Z' });
      assert.equal(response.status, 200);
    }
    const mismatches = [];
    for (const [query, expected] of corpus.queries) {
      const response = await call('/v1/context', { query });
      assert.equal(response.status, 200);
      const selected = [...response.body.memories, ...response.body.openThreads].map(row => row.key);
      if (JSON.stringify(expected) !== JSON.stringify(selected)) mismatches.push({ query, selected });
    }
    t.diagnostic((enabled ? '实验' : '默认') + '：' + (corpus.queries.length - mismatches.length) + '/' + corpus.queries.length);
    // Pin the old contract and record the outstanding paraphrase case separately.
    const oldMisses = [
      { query: '没去', selected: ['trip'] },
      { query: '还没', selected: ['trip'] },
      { query: '猫', selected: [] },
    ];
    assert.deepEqual(mismatches, [...(enabled ? [] : oldMisses), { query: '北馆里放着什么', selected: [] }]);
  }
});

test('单字实验只查当前范围有效事实，排除复合词、歧义和泛词', async t => {
  const { call } = await startMemory(t, await tempDir(), { FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: '1', FISH_MEMORY_POOLS: 'extra' });
  const other = { headers: { 'x-fish-memory-pool': 'extra' } };
  const story = { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'harbor', timelineId: 'main' }) } };
  async function put(key, text, options) {
    assert.equal((await call('/v1/remember', { key, text, requestId: key }, options)).status, 200);
  }
  async function find(query, options) {
    const result = await call('/v1/context', { query }, options);
    assert.equal(result.status, 200);
    return result.body.memories.map(row => row.key);
  }
  await put('future', '未来计划是去京都旅行。');
  for (const query of ['未来', '未来？']) assert.deepEqual(await find(query), ['future']);
  for (const query of ['还没', '没去']) assert.deepEqual(await find(query), []);
  await put('garden', '我在花园里种了向日葵。');
  await put('first', '猫打翻了茶杯。');
  await put('other-pool', '猫藏在客厅。', other);
  await put('other-world', '猫睡在阁楼。', story);
  assert.deepEqual(await find('园'), []);
  assert.deepEqual(await find('我'), []);
  assert.deepEqual(await find('猫？'), ['first']);
  assert.deepEqual(await find('猫', other), ['other-pool']);
  assert.deepEqual(await find('猫', story), ['other-world']);
  await put('second', '猫趴在门口。');
  assert.deepEqual(await find('猫'), []);
  assert.equal((await call('/v1/forget', { requestId: 'forget', key: 'first', expectedRevision: 1 })).status, 200);
  assert.deepEqual(await find('猫'), ['second']);
});

test('配置了向量或重排时，短查询开关保持休眠', async t => {
  const offline = 'http://127.0.0.1:1';
  for (const model of [
    { FISH_MEMORY_RERANK_URL: offline, FISH_MEMORY_RERANK_MODEL: 'fixture' },
    { FISH_MEMORY_EMBED_URL: offline, FISH_MEMORY_EMBED_MODEL: 'fixture', FISH_MEMORY_QDRANT_URL: offline },
  ]) {
    const { call } = await startMemory(t, await tempDir(), { ...model, FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: '1' });
    assert.equal((await call('/v1/remember', { requestId: 'put', key: 'pet', text: '猫打翻了茶杯。' })).status, 200);
    const result = await call('/v1/context', { query: '猫' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.memories, []);
  }
});
