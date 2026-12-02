import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class PoolRemovalError extends Error {}

const missing = error => { if (error.code !== 'ENOENT') throw error; return null; };
const within = (parent, child) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const collectionName = name => /^fish_buddy_[a-z0-9_-]+_[0-9a-f]{16}_(warm|archive)_v1$/.test(name);

async function vectorRequest(config, path, method = 'GET') {
  try {
    const res = await fetch(config.qdrantUrl + path, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: config.qdrantKey ? { 'api-key': config.qdrantKey } : {} });
    if (res.status === 404 && path !== '/collections') { await res.body?.cancel(); return null; }
    const body = await res.json();
    if (res.ok && body.status === 'ok' && body.result != null) return body.result;
  } catch { /* Report the service without revealing its key. */ }
  throw new PoolRemovalError('无法核对或清理此池的 Qdrant 集合。请检查向量存储连接后重试。');
}

async function ownedCollections(config, store) {
  if (!config.qdrantUrl) {
    if (store.hasIndex()) throw new PoolRemovalError('请先连接此池使用的 Qdrant，再删除记忆池。');
    return [];
  }
  const list = await vectorRequest(config, '/collections');
  if (!Array.isArray(list.collections)) throw new PoolRemovalError('无法读取 Qdrant 集合清单。');
  const owned = [];
  for (const { name } of list.collections) {
    if (!collectionName(name) || !name.startsWith('fish_buddy_' + config.companion + '_')) continue;
    const info = await vectorRequest(config, '/collections/' + name);
    if (info?.config?.metadata?.store_id === store.id) owned.push(name);
  }
  if (!owned.length && store.hasIndex()) throw new PoolRemovalError('当前 Qdrant 中找不到此池的向量集合，请核对服务地址。');
  return owned.sort();
}

async function storagePaths(config, name, root) {
  // Resolve the configured base first (e.g. /var -> /private/var on macOS).
  const base = await realpath(config.dataDir);
  const dir = root ? base : join(base, 'pools', name);
  const parent = await realpath(dirname(dir)).catch(missing);
  if (parent && parent !== dirname(dir)) throw new PoolRemovalError('记忆池目录经过符号链接，无法安全删除。');
  const realDir = await realpath(dir).catch(missing);
  if (realDir && realDir !== dir) throw new PoolRemovalError('记忆池目录经过符号链接，无法安全删除。');
  const archive = root ? config.archiveDir : join(dir, 'archive');
  const sharedArchive = await realpath(config.archiveDir).catch(missing);
  if (!root && sharedArchive && (within(dir, sharedArchive) || within(sharedArchive, dir))) {
    throw new PoolRemovalError('此池目录与服务的共用归档路径重叠，无法安全删除。');
  }
  const actual = await realpath(archive).catch(missing);
  if (actual) {
    const configBase = await realpath(config.configDir).catch(missing);
    if ((await lstat(archive)).isSymbolicLink() || within(actual, base) || within(join(base, 'pools'), actual) && root
        || !root && actual !== archive || configBase && (within(actual, configBase) || within(configBase, actual))) {
      throw new PoolRemovalError('归档目录与共享数据、配置或其他记忆池重叠，无法安全删除。');
    }
  }
  return { dir, archive: actual || archive };
}

async function archiveFiles(folder, identityPath, external = false) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(missing);
    for (const entry of entries || []) {
      if (entry.name.startsWith('.')) continue;
      const file = join(dir, entry.name);
      const path = relative(folder, file);
      const key = path.split(sep).join('/');
      if (entry.isDirectory()) {
        if (!external || key === 'contexts' || /^contexts\/(real|[0-9a-f]{64})(?:\/(sessions|conversations)(?:\/[0-9a-f-]{36,64}){0,2})?$/.test(key)) await walk(file);
      } else if (entry.isFile() && /\.md$/i.test(entry.name) && file !== identityPath) {
        if (!external || /^contexts\/(real|[0-9a-f]{64})\/(?:\d{4}-\d{2}-\d{2}\.md|sessions\/[0-9a-f]{64}\/[^/]+ - \d{4}\.\d{2}\.\d{2} - \d{5,}\.md|conversations\/[0-9a-f-]{36}\/[0-9a-f]{64}\/\d{4}-\d{2}-\d{2}-\d{6,}\.md)$/.test(key)) files.push(path);
      }
    }
  }
  await walk(folder);
  return files.sort();
}

async function migrationFiles(dir) {
  const path = join(dir, 'migration-backups');
  const folder = await lstat(path).catch(missing);
  if (!folder) return [];
  if (!folder.isDirectory()) throw new PoolRemovalError('迁移备份目录类型已变更。');
  return (await readdir(path, { withFileTypes: true })).filter(e => e.isFile()
    && /^before-schema-\d+-[0-9TZ-]+-[a-f0-9-]{36}\.sqlite$/.test(e.name)).map(e => e.name).sort();
}

export async function removalInventory(config, pool, root) {
  const { dir, archive } = await storagePaths(config, pool.config.companion, root);
  const identity = await realpath(config.identityPath).catch(missing);
  const external = root && archive !== join(dir, 'archive');
  const files = await archiveFiles(archive, identity, external);
  const collections = await ownedCollections(pool.config, pool.store);
  const migrations = await migrationFiles(dir);
  const data = pool.store.removalCounts();
  return { data, external, migrations, archiveFiles: files.length, files, collections, archive,
    signature: digest([pool.store.id, dir, archive, files, migrations, collections, data]) };
}

export function storageSignature(config) {
  return digest([config.dataDir, config.archiveDir, config.qdrantUrl || '']);
}

export async function erasePool(config, item) {
  if (storageSignature(config) !== item.storage) throw new PoolRemovalError('待清理池的存储地址已变更，请恢复原配置后重启服务。');
  const { dir, archive } = await storagePaths(config, item.name, item.root);
  if (archive !== item.archive) throw new PoolRemovalError('归档目录实际位置已变更，已停止清理。');
  const file = join(dir, 'fish-memory.sqlite');
  const stat = await lstat(file).catch(missing);
  if (stat) {
    if (!stat.isFile()) throw new PoolRemovalError('记忆池数据库文件类型已变更。');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (db.prepare("SELECT value FROM settings WHERE name='store_id'").get()?.value !== item.storeId) {
        throw new PoolRemovalError('数据库归属已变更，已停止清理。');
      }
    } finally { db.close(); }
  }
  for (const name of item.collections) {
    if (!collectionName(name)) throw new PoolRemovalError('待清理的向量集合名称无效。');
    const path = '/collections/' + name;
    const info = await vectorRequest(config, path);
    if (!info) continue;
    if (info.config?.metadata?.store_id !== item.storeId) throw new PoolRemovalError('向量集合归属已变更，已停止清理。');
    const result = await vectorRequest(config, path, 'DELETE');
    if (result !== true && result !== null) throw new PoolRemovalError('向量存储未确认删除集合。');
  }
  const identity = await realpath(config.identityPath).catch(missing);
  const confirmed = new Set(item.files);
  for (const path of await archiveFiles(archive, identity, item.root && archive !== join(dir, 'archive'))) {
    if (!confirmed.has(path)) continue;
    const target = join(archive, path);
    if (await realpath(target) !== target) throw new PoolRemovalError('归档文件位置已变更，已停止清理。');
    await rm(target);
    let parent = dirname(target);
    while (within(archive, parent) && parent !== archive) {
      try { await rmdir(parent); } catch (e) { if (['ENOTEMPTY','EEXIST','ENOENT'].includes(e.code)) break; throw e; }
      parent = dirname(parent);
    }
  }
  const migrations = new Set(item.migrations);
  for (const name of await migrationFiles(dir)) {
    if (migrations.has(name)) await rm(join(dir, 'migration-backups', name));
  }
  for (const suffix of ['-journal', '-shm', '-wal', '']) await rm(file + suffix, { force: true });
  if (!item.root) for (const folder of [archive, dir]) {
    try { await rmdir(folder); } catch (e) { if (!['ENOTEMPTY','EEXIST','ENOENT'].includes(e.code)) throw e; }
  }
}
