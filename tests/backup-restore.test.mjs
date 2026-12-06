import { strict as assert } from 'node:assert';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { restoreBackup } from '../src/restore-backup.mjs';
import { startMemory, tempDir, token } from './helpers.mjs';

async function download(memory, category, dshConfig, archive) {
  const response = await fetch(memory.base + '/v1/backup', { method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'content-type': 'application/json',
  }, body: JSON.stringify({ category, dshConfig }) });
  assert.equal(response.status, 200, response.ok ? '' : await response.text());
  assert.equal(response.headers.get('X-Fish-Backup-Category'), category);
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  const zip = await yauzl.openPromise(archive);
  const entries = [];
  for await (const entry of zip.eachEntry()) if (!entry.fileName.endsWith('/')) entries.push(entry.fileName);
  return entries.sort();
}

async function editZip(source, destination, edit) {
  const input = await yauzl.openPromise(source);
  const output = new yazl.ZipFile();
  const writing = pipeline(output.outputStream, createWriteStream(destination));
  for await (const entry of input.eachEntry()) {
    if (entry.fileName.endsWith('/')) output.addEmptyDirectory(entry.fileName);
    else {
      const chunks = [];
      for await (const chunk of await input.openReadStreamPromise(entry)) chunks.push(chunk);
      output.addBuffer(edit(entry.fileName, Buffer.concat(chunks)), entry.fileName);
    }
  }
  output.end();
  await writing;
}

test('分类 ZIP 和全量 ZIP 均可恢复，原版清单兼容，损坏 ZIP 不发布目标目录', async t => {
  const root = await tempDir();
  const data = join(root, 'source-data');
  const config = join(data, 'settings');
  const archive = join(root, 'source-archive');
  const parent = join(root, 'recovered');
  const sourceEnv = join(root, 'source.env');
  const identity = join(config, 'identity.md');
  await mkdir(config, { recursive: true });
  await writeFile(identity, '备份身份');
  const originalEnv = `FISH_MEMORY_TOKEN=${token}\nFISH_MEMORY_DATA_DIR=${data}\nFISH_MEMORY_CONFIG_DIR=${config}\n`
    + `FISH_MEMORY_ARCHIVE_DIR=${archive}\nFISH_MEMORY_IDENTITY=${identity}\nFISH_MEMORY_EMBED_DIM=32\nFISH_MEMORY_RERANK_MIN_SCORE=0.37\n`;
  await writeFile(sourceEnv, originalEnv);
  const source = await startMemory(t, null, {}, { envFile: sourceEnv });
  const names = ['fish', 'travel', 'roleplay'];
  for (const name of names) {
    const headers = { 'x-fish-memory-pool': name };
    if (name !== 'fish') assert.equal((await source.call('/v1/pools', { name })).status, 200);
    assert.equal((await source.call('/v1/remember', { requestId: 'seed', key: 'common', text: '独立记忆 ' + name }, { headers })).status, 200);
    const cold = name === 'fish' ? archive : join(data, 'pools', name, 'archive');
    await writeFile(join(cold, 'day.md'), '独立冷档 ' + name);
  }
  const dsh = { token, serviceUrl: source.base, sessionIds: ['real-1', 'trip-2'], captureTurns: false,
    extraction: { enabled: false }, pools: [{ name: 'fish', sessionIds: ['real-1'] }, { name: 'travel', sessionIds: ['trip-2'] }] };
  const poolIds = result => result.body.pools.map(pool => [pool.name, pool.storeId]);
  const sourcePools = poolIds(await source.call('/v1/pools'));
  const manifests = ['backup-manifest.json'];
  const databases = ['data/fish-memory.sqlite', 'data/memory-pools.json',
    ...names.slice(1).map(name => `data/pools/${name}/fish-memory.sqlite`)];
  const archives = ['external/archive/day.md', ...names.slice(1).map(name => `data/pools/${name}/archive/day.md`)];
  const settings = ['.env', 'data/settings/identity.md', 'runtime/service-settings.json'];
  const dshFile = '.dsh/fish-buddy-memory.json';
  for (const [category, members] of [['service', settings], ['dsh', [dshFile]], ['archive', archives], ['memory', databases]]) {
    const filename = join(root, category + '.zip');
    assert.deepEqual(await download(source, category, category === 'dsh' ? dsh : null, filename), [...manifests, ...members].sort());
    const restored = await restoreBackup(filename, parent);
    assert.equal(restored.category, category);
    assert.equal(restored.pools, category === 'memory' ? 3 : 0);
    assert.equal(restored.hasDsh, category === 'dsh');
    for (const member of members) {
      if (member === '.env') await assert.rejects(readFile(join(restored.directory, member)), { code: 'ENOENT' });
      else assert((await readFile(join(restored.directory, member))).length);
    }
  }

  const full = join(root, 'full.zip');
  await download(source, 'all', dsh, full);
  const recovered = await restoreBackup(full, parent);
  const envFile = join(recovered.directory, recovered.serviceConfig);
  await assert.rejects(readFile(join(recovered.directory, '.env')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(join(recovered.directory, dshFile), 'utf8')), dsh);
  const vars = parseEnv(await readFile(envFile, 'utf8'));
  assert.equal(vars.FISH_MEMORY_EMBED_DIM, '32');
  assert.equal(vars.FISH_MEMORY_RERANK_MIN_SCORE, '0.37');
  assert.equal(vars.FISH_MEMORY_CONFIG_DIR, join(recovered.directory, 'data/settings'));
  assert.equal(vars.FISH_MEMORY_ARCHIVE_DIR, join(recovered.directory, 'external/archive'));
  const running = await startMemory(t, null, {}, { envFile });
  assert.deepEqual(poolIds(await running.call('/v1/pools')), sourcePools);
  for (const name of names) {
    const { body } = await running.call('/v1/memory?key=common', undefined, { headers: { 'x-fish-memory-pool': name } });
    assert.equal(body.current.text, '独立记忆 ' + name);
    const member = name === 'fish' ? archives[0] : `data/pools/${name}/archive/day.md`;
    assert.equal(await readFile(join(recovered.directory, member), 'utf8'), '独立冷档 ' + name);
  }

  const legacy = join(root, 'old-format.zip');
  await editZip(full, legacy, (name, bytes) => {
    if (name !== 'backup-manifest.json') return bytes;
    const manifest = JSON.parse(bytes);
    delete manifest.category;
    delete manifest.configuration;
    return Buffer.from(JSON.stringify(manifest));
  });
  assert.equal((await restoreBackup(legacy, parent)).pools, 3);

  const before = (await readdir(parent)).sort();
  const corrupted = join(root, 'corrupted.zip');
  await editZip(full, corrupted, (name, bytes) => name === dshFile ? Buffer.alloc(bytes.length, 32) : bytes);
  await assert.rejects(restoreBackup(corrupted, parent), /SHA-256/u);
  assert.deepEqual((await readdir(parent)).sort(), before);
  assert.deepEqual(poolIds(await source.call('/v1/pools')), sourcePools);
});

test('对话宿主的 API Key 不进入分类和全量备份', async t => {
  const root = await tempDir(), data = join(root, 'data'), config = join(root, 'config');
  await mkdir(config);
  const secret = 'host-only-secret-fixture', source = join(config, 'deployed.env');
  await writeFile(source, `FISH_MEMORY_TOKEN=${token}\nFISH_MEMORY_DATA_DIR=${data}\nFISH_MEMORY_CONFIG_DIR=${config}\nFISH_MEMORY_RERANK_AUTH=host\nPLASTIC_MEMORIES_CHAT_PROVIDER=deepseek\nPLASTIC_MEMORIES_CHAT_MODEL=test-model\nexport PLASTIC_MEMORIES_CHAT_API_KEY="${secret}"\n`);
  const mem = await startMemory(t, null, {}, { envFile: source });
  for (const category of ['service', 'all']) {
    const archive = join(root, category + '.zip');
    await download(mem, category, undefined, archive);
    const z = await yauzl.openPromise(archive);
    for await (const e of z.eachEntry()) {
      if (e.fileName.endsWith('/')) continue;
      const chunks = [];
      for await (const chunk of await z.openReadStreamPromise(e)) chunks.push(chunk);
      assert(!Buffer.concat(chunks).includes(secret), e.fileName);
    }
  }
});

test('恢复服务配置会断开原向量库并移除自动加载的环境文件', async t => {
  const dir = await tempDir(), envFile = join(dir, 'original.env');
  await writeFile(envFile, 'FISH_MEMORY_TOKEN=' + token + '\nFISH_MEMORY_DATA_DIR=' + join(dir, 'data')
    + '\nFISH_MEMORY_CONFIG_DIR=' + join(dir, 'config') + '\nFISH_MEMORY_QDRANT_URL=http://127.0.0.1:1\nFISH_MEMORY_QDRANT_KEY=fixture-key\n');
  const source = await startMemory(t, null, {}, { envFile });
  const zip = join(dir, 'service.zip');
  await download(source, 'service', null, zip);
  const restored = await restoreBackup(zip, dir);
  const env = parseEnv(await readFile(join(restored.directory, restored.serviceConfig), 'utf8'));
  assert.equal(env.FISH_MEMORY_QDRANT_URL, '');
  assert.equal(env.FISH_MEMORY_QDRANT_KEY, '');
  assert.equal(env.FISH_MEMORY_TOKEN, token);
  await assert.rejects(readFile(join(restored.directory, '.env')), { code: 'ENOENT' });
});
