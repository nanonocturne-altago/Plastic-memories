import assert from 'node:assert/strict';
import manifest from '../package.json' with { type: 'json' };
import { join } from 'node:path';
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startMemory, tempDir } from './helpers.mjs';

test('旧构建升级后保留多池记忆、证据和遗忘状态，按库版本验证回退', async t => {
  const previous = process.env.FISH_MEMORY_TEST_PREVIOUS_SOURCE;
  assert(previous, '设置 FISH_MEMORY_TEST_PREVIOUS_SOURCE 为修复前源码目录');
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
  assert.equal(initialStatus.program.version, JSON.parse(await readFile(join(previous, 'package.json'))).version);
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
  assert.equal(status.program.version, manifest.version);
  assert.equal(status.schemaVersion, 5);
  assert([3, 4, 5].includes(initialStatus.schemaVersion));
  assert.deepEqual((await upgraded.call('/v1/pools')).body.pools.map(pool => [pool.name, pool.storeId]), pools);
  const details = await Promise.all(scopes.map(options => readDetail(upgraded, options)));
  // New metadata is permitted. Fields from the original release must survive.
  for (const [i, detail] of before.entries()) assert.partialDeepStrictEqual(details[i], detail);
  const correction = { requestId: 'edit', key: 'exhibit', text: '蓝瓷票存放在南馆', expectedRevision: 1 };
  assert.equal((await upgraded.call('/v1/remember', correction)).status, 200);
  assert.equal((await upgraded.call('/v1/remember', correction)).status, 200);
  assert.equal((await upgraded.call('/v1/forget', { requestId: 'forget', key: 'exhibit', expectedRevision: 1 }, story)).status, 200);
  const after = await Promise.all(scopes.map(options => readDetail(upgraded, options)));
  assert.equal(after[0].current.revision, 2);
  assert(after[1].current.deleted);
  assert.deepEqual(after[2], details[2]);
  await upgraded.stop();

  if (initialStatus.schemaVersion < status.schemaVersion) {
    const restored = await tempDir();
    for (const subdir of ['', 'pools/second']) {
      const folder = join(dir, subdir, 'migration-backups');
      const snapshots = (await readdir(folder)).filter(name => name.startsWith(`before-schema-${status.schemaVersion}-`));
      assert.equal(snapshots.length, 1);
      await mkdir(join(restored, subdir), { recursive: true });
      await copyFile(join(folder, snapshots[0]), join(restored, subdir, 'fish-memory.sqlite'));
    }
    const fromBackup = await old.startMemory(t, restored, settings);
    assert.deepEqual(await Promise.all(scopes.map(options => readDetail(fromBackup, options))), before);
    assert.equal((await fromBackup.call('/v1/status')).body.schemaVersion, initialStatus.schemaVersion);
    return;
  }
  const rollback = await old.startMemory(t, dir, settings);
  assert.deepEqual(await Promise.all(scopes.map(options => readDetail(rollback, options))), after);
  assert.equal((await rollback.call('/v1/remember', { ...correction, requestId: 'rollback-write',
    text: '蓝瓷票存放在东馆', expectedRevision: 2 })).status, 200);
  assert.equal((await readDetail(rollback)).current.revision, 3);
});
