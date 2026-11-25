import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startMemory, tempDir } from './helpers.mjs';

test('0.4.1 与 0.5.0 可以先后读取同一份记忆、证据和遗忘状态', async t => {
  const previous = process.env.FISH_MEMORY_TEST_PREVIOUS_SOURCE;
  assert(previous, '设置 FISH_MEMORY_TEST_PREVIOUS_SOURCE 为 0.4.1 源码目录');
  const old = await import(pathToFileURL(join(previous, 'tests/helpers.mjs')));
  const dir = await tempDir();
  const scope = { mode: 'roleplay', worldId: 'harbor', timelineId: 'main' };
  const story = { headers: { 'x-fish-memory-context': JSON.stringify(scope) } };
  const second = { headers: { 'x-fish-memory-pool': 'second' } };
  const scopes = [undefined, story, second];
  const settings = { FISH_MEMORY_POOLS: 'fish,second' };

  const readDetail = async (service, options) => {
    const result = await service.call('/v1/memory?key=exhibit', undefined, options);
    assert.equal(result.status, 200);
    return result.body;
  };
  const original = await old.startMemory(t, dir, settings);
  const initialStatus = (await original.call('/v1/status')).body;
  assert.equal(initialStatus.program.version, '0.4.1');
  for (const [i, options] of scopes.entries()) {
    const text = '蓝瓷票的位置 ' + i;
    const result = await original.call('/v1/remember', { requestId: 'write', key: 'exhibit', text,
      sessionId: 's' + i, turnId: 't', evidence: text, sourceText: text }, options);
    assert.equal(result.status, 200);
  }
  const before = await Promise.all(scopes.map(options => readDetail(original, options)));
  assert(before[0].versions[0].evidence.length);
  const pools = (await original.call('/v1/pools')).body.pools.map(pool => [pool.name, pool.storeId]);
  await original.stop();

  const upgraded = await startMemory(t, dir, settings);
  const status = (await upgraded.call('/v1/status')).body;
  assert.equal(status.program.version, '0.5.0');
  assert.equal(status.schemaVersion, initialStatus.schemaVersion);
  assert.deepEqual((await upgraded.call('/v1/pools')).body.pools.map(pool => [pool.name, pool.storeId]), pools);
  assert.deepEqual(await Promise.all(scopes.map(options => readDetail(upgraded, options))), before);
  const correction = { requestId: 'edit', key: 'exhibit', text: '蓝瓷票存放在南馆', expectedRevision: 1 };
  assert.equal((await upgraded.call('/v1/remember', correction)).status, 200);
  assert.equal((await upgraded.call('/v1/remember', correction)).status, 200);
  assert.equal((await upgraded.call('/v1/forget', { requestId: 'forget', key: 'exhibit', expectedRevision: 1 }, story)).status, 200);
  const after = await Promise.all(scopes.map(options => readDetail(upgraded, options)));
  assert.equal(after[0].current.revision, 2);
  assert(after[1].current.deleted);
  assert.deepEqual(after[2], before[2]);
  await upgraded.stop();

  const rollback = await old.startMemory(t, dir, settings);
  assert.deepEqual(await Promise.all(scopes.map(options => readDetail(rollback, options))), after);
  assert.equal((await rollback.call('/v1/remember', { ...correction, requestId: 'rollback-write',
    text: '蓝瓷票存放在东馆', expectedRevision: 2 })).status, 200);
  assert.equal((await readDetail(rollback)).current.revision, 3);
});
