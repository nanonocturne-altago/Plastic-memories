import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseEnv } from 'node:util';
import yauzl from 'yauzl';
import { BackupError, backupCategories } from './backup.mjs';
import { loadConfig } from './config.mjs';
import { validPoolName, validPoolRegistry } from './pools.mjs';

const manifestName = 'backup-manifest.json';
const dshPath = '.dsh/fish-buddy-memory.json';
const settingsPath = 'runtime/service-settings.json';
const digestPattern = /^[a-f0-9]{64}$/;

function localPath(directory, member) {
  if (typeof member !== 'string') throw new BackupError('备份路径无效。');
  const parts = member.replace(/\/$/, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f\x7f]/.test(part))
      || (process.platform === 'win32' && parts.some(part => /[<>"|?*]|[. ]$|^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))) {
    throw new BackupError('备份路径无效。');
  }
  return join(directory, ...parts);
}

async function unpackBackup(file, staging, signal) {
  const zip = await yauzl.openPromise(file, { autoClose: false, strictFileNames: true });
  try {
    const entries = new Map();
    const names = new Set();
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      localPath(staging, entry.fileName);
      const name = entry.fileName.replace(/\/$/, '').normalize('NFC').toLowerCase();
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (names.has(name) || (type && type !== 0o100000 && type !== 0o40000)) {
        throw new BackupError('备份含重复路径或不受支持的文件类型。');
      }
      names.add(name);
      entries.set(entry.fileName, entry);
    }
    const manifestEntry = entries.get(manifestName);
    if (!manifestEntry || manifestEntry.uncompressedSize > 32 * 1024 * 1024) {
      throw new BackupError('ZIP 缺少有效的 Plastic memories 备份清单。');
    }
    const stream = await zip.openReadStreamPromise(manifestEntry);
    const buffers = [];
    for await (const chunk of stream) {
      signal.throwIfAborted();
      buffers.push(chunk);
    }
    const raw = Buffer.concat(buffers);
    const manifest = JSON.parse(raw.toString('utf8'));
    const category = manifest?.category ?? 'all';
    if (manifest?.version !== 1 || !backupCategories.has(category) || !Array.isArray(manifest.files)
        || manifest.files.length !== entries.size - 1) throw new BackupError('ZIP 备份清单不完整或版本不受支持。');

    let bytes = BigInt(raw.length);
    const members = new Map();
    for (const item of manifest.files) {
      const name = item?.path;
      const entry = entries.get(name);
      if (!entry || name === manifestName || members.has(name) || !Number.isSafeInteger(entry.uncompressedSize)
          || (name.endsWith('/') ? entry.uncompressedSize !== 0
            : item.size !== entry.uncompressedSize || !digestPattern.test(item.sha256))) {
        throw new BackupError('ZIP 的文件列表或大小与备份清单不符。');
      }
      bytes += BigInt(entry.uncompressedSize);
      members.set(name, item);
    }
    const space = await statfs(staging, { bigint: true });
    if (bytes > space.bavail * space.bsize) throw new BackupError('恢复目录所在磁盘空间不足。');
    for (const [name, item] of members) {
      signal.throwIfAborted();
      const target = localPath(staging, name);
      if (name.endsWith('/')) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        continue;
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const hash = createHash('sha256');
      const hashed = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
      await pipeline(await zip.openReadStreamPromise(entries.get(name)), hashed,
        createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
      if (hash.digest('hex') !== item.sha256) throw new BackupError('ZIP 中有文件未通过 SHA-256 校验。');
    }
    await writeFile(join(staging, manifestName), raw, { flag: 'wx', mode: 0o600 });
    return { manifest, category, members };
  } finally { zip.close(); }
}

async function checkPools(staging, manifest, members, signal) {
  const pools = manifest.pools;
  if (!Array.isArray(pools) || !pools.length || new Set(pools.map(pool => pool?.name)).size !== pools.length
      || new Set(pools.map(pool => pool?.storeId)).size !== pools.length || pools[0]?.storeId !== manifest.storeId) {
    throw new BackupError('备份的记忆池清单无效。');
  }
  const registry = JSON.parse(await readFile(join(staging, 'data', 'memory-pools.json'), 'utf8'));
  if (!validPoolRegistry(registry) || registry.pendingRemoval || registry.pools.length !== pools.length
      || (registry.rootPool != null && registry.rootPool !== registry.pools[0])) {
    throw new BackupError('备份的记忆池登记文件不完整。');
  }
  for (const [i, pool] of pools.entries()) {
    signal.throwIfAborted();
    const root = Object.hasOwn(registry, 'rootPool') ? registry.rootPool : registry.pools[0];
    const data = pool.name === root ? 'data' : 'data/pools/' + pool?.name;
    const member = data + '/fish-memory.sqlite';
    if (!validPoolName(pool?.name) || pool.name !== registry.pools[i] || typeof pool.storeId !== 'string'
        || pool.data !== data || !members.has(member)) {
      throw new BackupError('备份缺少记忆池数据库。');
    }
    const db = new DatabaseSync(localPath(staging, member), { readOnly: true });
    try {
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok'
          || db.prepare("SELECT value FROM settings WHERE name = 'store_id'").get()?.value !== pool.storeId) {
        throw new BackupError('记忆池数据库完整性校验失败。');
      }
    } finally { db.close(); }
  }
  return pools.length;
}

function configMember(manifest, original) {
  if (manifest.configuration !== undefined) return manifest.configuration;
  if (manifest.roots?.some(root => root.path === 'config')) return 'config';
  const data = original.dataDir.replaceAll('\\', '/');
  const config = original.configDir.replaceAll('\\', '/');
  if (config === data || config.startsWith(data + '/')) return 'data' + config.slice(data.length);
  throw new BackupError('备份缺少配置目录位置。');
}

function dotenv(environment) {
  const lines = [];
  for (const [key, value] of Object.entries(environment)) {
    const candidates = [value, ...["'", '"', '\x60'].filter(quote => !value.includes(quote)).map(quote => quote + value + quote)];
    const line = candidates.map(candidate => `${key}=${candidate}`).find(candidate => {
      const parsed = parseEnv(candidate + '\n');
      return Object.keys(parsed).length === 1 && parsed[key] === value;
    });
    if (line === undefined) return null;
    lines.push(line);
  }
  return lines.join('\n') + '\n';
}

async function recoverService(staging, destination, manifest, dsh) {
  const { config, environment } = JSON.parse(await readFile(localPath(staging, settingsPath), 'utf8'));
  if (!environment || Array.isArray(environment) || typeof environment !== 'object'
      || !Object.entries(environment).every(([key, value]) => /^FISH_MEMORY_[A-Za-z0-9_]+$/.test(key) && typeof value === 'string')) {
    throw new BackupError('备份的服务运行参数无效。');
  }
  const saved = loadConfig(environment);
  if (config?.token !== saved.token || saved.dimensions !== manifest.dimensions || (dsh && dsh.token !== saved.token)) {
    throw new BackupError('备份中的服务配置与记忆库或 DSH 配置不一致。');
  }
  const configuration = configMember(manifest, config);
  const identity = manifest.identity ?? 'data/identity.md';
  for (const directory of ['data', configuration, manifest.archive]) {
    await mkdir(localPath(staging, directory), { recursive: true, mode: 0o700 });
  }
  const restoredEnv = {
    ...environment,
    FISH_MEMORY_QDRANT_URL: '',
    FISH_MEMORY_QDRANT_KEY: '',
    FISH_MEMORY_DATA_DIR: localPath(destination, 'data'),
    FISH_MEMORY_CONFIG_DIR: localPath(destination, configuration),
    FISH_MEMORY_ARCHIVE_DIR: localPath(destination, manifest.archive),
    FISH_MEMORY_IDENTITY: localPath(destination, identity),
  };
  const document = dotenv(restoredEnv);
  if (document !== null) {
    await writeFile(join(staging, 'fish-memory.env'), document, { flag: 'wx', mode: 0o600 });
    return 'fish-memory.env';
  }
  await writeFile(join(staging, 'runtime', 'restored-environment.json'), JSON.stringify(restoredEnv, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  return 'runtime/restored-environment.json';
}

export async function restoreBackup(file, parent, { signal = new AbortController().signal } = {}) {
  const root = resolve(parent);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const destination = join(root, `Plastic memories 恢复-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 12)}`);
  const staging = await mkdtemp(join(root, '.fish-restore-'));
  try {
    const { manifest, category, members } = await unpackBackup(file, staging, signal);
    // Keep the archived startup configuration in the ZIP only. Compose auto-loads .env.
    await rm(join(staging, '.env'), { force: true });
    const pools = category === 'all' || category === 'memory' ? await checkPools(staging, manifest, members, signal) : 0;
    const dsh = members.has(dshPath) ? JSON.parse(await readFile(localPath(staging, dshPath), 'utf8')) : null;
    if ((members.has(dshPath) || category === 'dsh') && (!Array.isArray(dsh?.sessionIds)
        || typeof dsh.token !== 'string' || !/^[\x21-\x7e]{24,256}$/.test(dsh.token))) {
      throw new BackupError('备份中的 DSH 配置无效。');
    }
    const collections = manifest.collections;
    if (!Array.isArray(collections) || (category === 'vectors' && !collections.length)
        || collections.some(item => !item || !digestPattern.test(item.sha256)
          || !item.path?.startsWith('qdrant/snapshots/') || members.get(item.path)?.sha256 !== item.sha256)) {
      throw new BackupError('备份中的向量快照清单无效。');
    }
    const serviceConfig = category === 'all' || category === 'service'
      ? await recoverService(staging, destination, manifest, dsh) : null;
    signal.throwIfAborted();
    await rename(staging, destination);
    return { directory: destination, category, pools, hasDsh: dsh !== null, snapshots: collections.length, serviceConfig };
  } catch (err) {
    if (err instanceof BackupError || signal.aborted) throw err;
    if (err.code === 'ENOSPC') throw new BackupError('恢复目录所在磁盘空间不足。');
    if (['EACCES', 'EPERM'].includes(err.code)) throw new BackupError('无法读取备份或写入恢复目录。');
    throw new BackupError('无法恢复这个 ZIP。请确认它是完整的 Plastic memories 备份。', { cause: err });
  } finally { await rm(staging, { recursive: true, force: true }); }
}
