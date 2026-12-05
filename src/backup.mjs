import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import yazl from 'yazl';
import yauzl from 'yauzl';

const collectionName = /^fish_buddy_[a-z0-9][a-z0-9_-]{0,31}_[a-f0-9]{16}_(?:warm|archive)_v1$/;
const snapshotName = /^[a-z0-9_.-]+\.snapshot$/i;
const weightFile = /\.(gguf|ggml|safetensors|onnx|pt|pth|ckpt|tflite|mnn|engine)$|^(pytorch_model|model)(-\d+-of-\d+)?\.bin$/i;
const sqliteFiles = new Set(['fish-memory.sqlite', 'fish-memory.sqlite-wal', 'fish-memory.sqlite-shm', 'fish-memory.sqlite-journal']);

export class BackupError extends Error {}
export const backupCategories = new Set(['all', 'service', 'dsh', 'memory', 'archive', 'vectors']);

function within(root, source) {
  const path = relative(root, source);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function archivePath(root, source) {
  return [root.path, ...relative(root.source, source).split(sep).filter(Boolean)].join('/');
}

async function copyTree(source, target, prefix, omitted, signal, { temporary, skipDb, excluded }) {
  signal.throwIfAborted();
  const entries = await readdir(source, { withFileTypes: true });
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    signal.throwIfAborted();
    const path = prefix + '/' + entry.name;
    const sourcePath = join(source, entry.name);
    if (sourcePath === temporary || excluded?.has(sourcePath)) continue;
    if (prefix === 'data' && (entry.name === '.memory-service.lock' || entry.name.startsWith('.memory-service.claim-'))) continue;
    if (skipDb && sqliteFiles.has(entry.name)) continue;
    if (entry.name === '.DS_Store' || /^\.([0-9a-f-]{36})\.tmp$/i.test(entry.name)) continue;
    if (entry.isSymbolicLink() || weightFile.test(entry.name) || entry.name.endsWith('.mlmodelc')
        || (skipDb && ['qdrant', 'qdrant-storage'].includes(entry.name))) {
      omitted.push(path);
    } else if (entry.isDirectory()) {
      await copyTree(sourcePath, join(target, entry.name), path, omitted, signal, { temporary, skipDb, excluded });
    } else if (entry.isFile()) {
      await copyFile(sourcePath, join(target, entry.name));
    }
  }
}

async function copyOptionalFile(source, target) {
  try {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return false;
  }
}

function explicitEnvFile(argv) {
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const match = /^--env-file(?:-if-exists)?(?:=(.+))?$/.exec(argv[i]);
    if (match) return resolve(match[1] || argv[i + 1] || '.env');
  }
  return null;
}

async function captureFiles(root, config, pools, category, signal) {
  const roots = [{ source: config.dataDir, path: 'data' }];
  if (!within(config.dataDir, config.configDir)) {
    roots.push({ source: config.configDir, path: 'config', optional: true });
  }
  if (!roots.some(item => within(item.source, config.archiveDir))) {
    roots.push({ source: config.archiveDir, path: 'external/archive' });
  }
  const memberPath = source => {
    const base = roots.find(item => within(item.source, source));
    return base ? archivePath(base, source) : null;
  };
  const configuration = memberPath(config.configDir);
  const archive = memberPath(config.archiveDir);
  const omitted = [];
  const options = { temporary: dirname(root), skipDb: true };
  const copy = async (source, member, optional = false, excluded) => {
    try {
      await copyTree(source, join(root, member), member, omitted, signal, { ...options, excluded });
    } catch (err) {
      if (!optional || err.code !== 'ENOENT' || err.path !== source) throw err;
    }
  };
  if (category === 'all') {
    for (const item of roots) {
      const excluded = new Set(roots.filter(other => other !== item).map(other => other.source));
      await copy(item.source, item.path, item.optional, excluded);
    }
  } else if (category === 'service') {
    const excluded = new Set(pools.flatMap(pool => [pool.config.dataDir, pool.config.archiveDir]));
    await copy(config.configDir, configuration, true, excluded);
  } else if (category === 'archive') {
    for (const pool of pools) await copy(pool.config.archiveDir, memberPath(pool.config.archiveDir));
  }
  const paths = { roots: roots.map(({ source, path }) => ({ source, path })), configuration, archive, omitted };
  if (category !== 'all' && category !== 'service') return paths;
  let identity = memberPath(config.identityPath) ?? 'external/identity/' + basename(config.identityPath);
  if (!await stat(join(root, identity)).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }) && !await copyOptionalFile(config.identityPath, join(root, identity))) identity = null;
  const startupEnvFile = explicitEnvFile(process.execArgv);
  const envFile = startupEnvFile || resolve('.env');
  const originalEnv = await readFile(envFile, 'utf8').catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (originalEnv !== null && (startupEnvFile || parseEnv(originalEnv).FISH_MEMORY_TOKEN === config.token)) {
    const sanitized = originalEnv.replace(/^[ \t]*(?:export[ \t]+)?PLASTIC_MEMORIES_CHAT_API_KEY[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\r\n]*)[^\r\n]*(?:\r?\n|$)/gm, '');
    const copiedEnv = memberPath(envFile);
    if (sanitized !== originalEnv && copiedEnv && await stat(join(root, copiedEnv)).catch(() => null)) {
      await writeFile(join(root, copiedEnv), sanitized);
    }
    await writeFile(join(root, '.env'), sanitized, { flag: 'wx' });
  }
  await mkdir(join(root, 'runtime'), { recursive: true });
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('FISH_MEMORY_')));
  const exported = config.rerankAuth === 'host' ? { ...config, rerankKey: '' } : config;
  await writeFile(join(root, 'runtime', 'service-settings.json'), JSON.stringify({ config: exported, environment }, null, 2) + '\n');
  return { ...paths, identity };
}

async function hashStream(stream, signal) {
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export const fileSha256 = (path, signal) => hashStream(createReadStream(path, { signal }), signal);

function vectorSnapshots(config, store, signal) {
  const snapshots = [];
  const headers = config.qdrantKey ? { 'api-key': config.qdrantKey } : {};

  async function request(path, method = 'GET', timeout = 15000, requestSignal = signal) {
    const deadline = AbortSignal.timeout(timeout);
    const options = { method, headers, redirect: 'error',
      signal: requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline };
    try {
      const result = await fetch(config.qdrantUrl + path, options);
      if (result.ok) return result;
      await result.body?.cancel();
    } catch {
      requestSignal?.throwIfAborted();
    }
    throw new BackupError('无法取得完整的 Qdrant 快照。请检查专用实例、连接和 API Key。');
  }

  async function json(path, method, timeout) {
    const body = await (await request(path, method, timeout)).json();
    if (body.status !== 'ok' || body.result === undefined) throw new BackupError('Qdrant 的快照响应无效。');
    return body.result;
  }

  return {
    async capture() {
      if (!config.qdrantUrl) {
        if (store.hasIndex()) throw new BackupError('记忆库已有向量记录。请先恢复专用 Qdrant 的连接。');
        return;
      }
      const listed = await json('/collections');
      if (!Array.isArray(listed.collections)) throw new BackupError('无法确认 Qdrant 集合列表。');
      for (const { name } of listed.collections) {
        if (!collectionName.test(name)) continue;
        const path = '/collections/' + encodeURIComponent(name);
        const info = await json(path);
        if (info.config?.metadata?.store_id !== store.id) continue;
        const snapshot = await json(path + '/snapshots?wait=true', 'POST', 20 * 60 * 1000);
        if (typeof snapshot.name !== 'string' || !snapshotName.test(snapshot.name)) {
          throw new BackupError('Qdrant 返回的快照名称无效。');
        }
        snapshots.push({
          name, snapshot,
          path: path + '/snapshots/' + encodeURIComponent(snapshot.name),
          dimensions: info.config?.params?.vectors?.size,
        });
      }
      if (!snapshots.length && store.hasIndex()) {
        throw new BackupError('专用 Qdrant 中找不到本记忆库的集合。请核对部署配置。');
      }
    },
    async download(root) {
      const collections = [];
      for (const { name, snapshot, path, dimensions } of snapshots) {
        const member = 'qdrant/snapshots/' + name + '/' + snapshot.name;
        const destination = join(root, member);
        await mkdir(dirname(destination), { recursive: true });
        const response = await request(path, 'GET', 30 * 60 * 1000);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
        const { size } = await stat(destination);
        const sha256 = await fileSha256(destination, signal);
        if (size === 0 || (Number.isSafeInteger(snapshot.size) && snapshot.size !== size)
            || (snapshot.checksum && sha256 !== String(snapshot.checksum).toLowerCase())) {
          throw new BackupError('Qdrant 快照校验失败。请重新备份。');
        }
        collections.push({ name, dimensions, path: member, sha256 });
      }
      return collections;
    },
    async cleanup() {
      const results = await Promise.allSettled(snapshots.map(async ({ path }) => {
        const result = await request(path + '?wait=true', 'DELETE', 7000, new AbortController().signal);
        await result.body?.cancel();
      }));
      if (results.some(result => result.status === 'rejected')) console.warn('[fish-memory] 部分临时 Qdrant 快照尚未清理');
    },
  };
}

async function listMembers(root, signal, prefix = '') {
  signal.throwIfAborted();
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const result = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) {
      result.push({ path: path + '/' });
      result.push(...await listMembers(root, signal, path + '/'));
    } else if (entry.isFile()) {
      const local = join(root, path);
      result.push({ path, size: (await stat(local)).size, sha256: await fileSha256(local, signal) });
    }
  }
  return result;
}

async function packZip(staged, archive, members, signal) {
  const output = new yazl.ZipFile();
  output.on('error', err => output.outputStream.destroy(err));
  const writing = pipeline(output.outputStream, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
  try {
    for (const item of members) {
      if (item.path.endsWith('/')) output.addEmptyDirectory(item.path, { mode: 0o40700 });
      else output.addFile(join(staged, item.path), item.path, { mode: 0o100600 });
    }
    output.end();
    await writing;
  } catch (err) {
    output.outputStream.destroy();
    await writing.catch(() => {});
    throw err;
  }
}

async function verifyZip(archive, members, signal) {
  const expected = new Map(members.map(member => [member.path, member]));
  const zip = await yauzl.openPromise(archive, { strictFileNames: true });
  try {
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const item = expected.get(entry.fileName);
      if (!item || entry.uncompressedSize !== (item.size ?? 0)) throw new BackupError('ZIP 目录或文件大小校验失败。');
      if (item.sha256) {
        const bytes = await zip.openReadStreamPromise(entry);
        if (await hashStream(bytes, signal) !== item.sha256) throw new BackupError('ZIP 内文件的 SHA-256 校验失败。');
      }
      expected.delete(entry.fileName);
    }
    if (expected.size) throw new BackupError('ZIP 内容不完整。');
  } finally { zip.close(); }
}

export async function createBackup({ config, store, index, pools = [{ config, store, index }], dshConfig, category = 'all', signal }) {
  if (!backupCategories.has(category)) throw new BackupError('备份类别无效。');
  if (category === 'dsh' && !dshConfig) throw new BackupError('请先配置 DSH 记忆插件连接。');
  const temporary = await mkdtemp(join(tmpdir(), 'fish-memory-backup-'));
  const cleanup = () => rm(temporary, { recursive: true, force: true });
  const staged = join(temporary, 'contents');
  const archive = join(temporary, 'backup.zip');
  const vectors = category === 'all' || category === 'vectors'
    ? pools.map(pool => vectorSnapshots(pool.config, pool.store, signal)) : [];
  const includeDatabases = category === 'all' || category === 'memory';
  try {
    await mkdir(staged, { recursive: true });
    if (includeDatabases || vectors.length) {
      for (const [i, pool] of pools.entries()) {
        await pool.index.whilePaused(async () => {
          signal.throwIfAborted();
          if (includeDatabases) {
            const target = join(staged, 'data', relative(config.dataDir, pool.config.dataDir));
            await mkdir(target, { recursive: true });
            await pool.store.snapshot(join(target, 'fish-memory.sqlite'));
          }
          await vectors[i]?.capture();
        });
      }
    }
    if (category === 'memory') {
      await copyFile(join(config.dataDir, 'memory-pools.json'), join(staged, 'data', 'memory-pools.json'));
    }
    const paths = await captureFiles(staged, config, pools, category, signal);
    const collections = [];
    for (const snapshots of vectors) collections.push(...await snapshots.download(staged));
    if (category === 'vectors' && !collections.length) throw new BackupError('当前没有可备份的 Qdrant 集合快照。');
    if ((category === 'all' || category === 'dsh') && dshConfig) {
      await mkdir(join(staged, '.dsh'));
      await writeFile(join(staged, '.dsh', 'fish-buddy-memory.json'), JSON.stringify(dshConfig, null, 2) + '\n');
    }
    const manifest = {
      version: 1, category, createdAt: new Date().toISOString(), storeId: store.id,
      pools: pools.map(pool => ({ name: pool.config.companion, storeId: pool.store.id,
        data: ['data', ...relative(config.dataDir, pool.config.dataDir).split(sep).filter(Boolean)].join('/') })),
      dimensions: config.dimensions, ...paths, collections, files: await listMembers(staged, signal),
    };
    const manifestFile = join(staged, 'backup-manifest.json');
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    const members = [...manifest.files, {
      path: 'backup-manifest.json', size: (await stat(manifestFile)).size, sha256: await fileSha256(manifestFile, signal),
    }];
    await packZip(staged, archive, members, signal);
    await verifyZip(archive, members, signal);
    return { path: archive, cleanup, sha256: await fileSha256(archive, signal), size: (await stat(archive)).size };
  } catch (err) {
    await cleanup();
    throw err;
  } finally { await Promise.all(vectors.map(snapshots => snapshots.cleanup())); }
}
