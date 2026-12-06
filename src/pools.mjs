import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { unbindRemovedPool } from './console-state.mjs';
import { erasePool, PoolRemovalError, removalInventory, storageSignature } from './pool-removal.mjs';
import { createHealthOverview } from './health.mjs';
import { createHistoryService } from './history.mjs';
import { readStageSessions } from './stage-sessions.mjs';
import { openStore } from './store.mjs';
import { createIdentitySampler } from './embedding-identity.mjs';
import { createVectorIndex } from './vector.mjs';

import { validPoolName } from './config.mjs';

export { validPoolName };
export const validPoolRegistry = value => value?.version === 1 && Array.isArray(value.pools) && value.pools.length > 0
  && value.pools.every(validPoolName) && new Set(value.pools).size === value.pools.length;

function livePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

const heldLocks = new Set();
const instanceId = randomUUID();
const startedAt = new Date(performance.timeOrigin).toISOString();
const host = hostname();
const busy = pid => new Error('数据目录正被另一记忆服务实例占用（PID ' + pid + '），请先停止旧实例。');

async function lockDataDirectory(directory) {
  await mkdir(directory, { recursive: true });
  const file = join(await realpath(directory), '.memory-service.lock');
  if (heldLocks.has(file)) throw busy(process.pid);
  heldLocks.add(file); // Reserve before awaiting I/O so parallel opens cannot reclaim our lock.
  try {
    const release = await acquireLock(directory, file);
    return async () => {
      try { await release(); } finally { heldLocks.delete(file); }
    };
  } catch (error) {
    heldLocks.delete(file);
    throw error;
  }
}

async function acquireLock(directory, file) {
  const owner = JSON.stringify({ pid: process.pid, instanceId, host, startedAt });
  const exclusive = { flag: 'wx', mode: 0o600 };
  function active(record) {
    if (record?.pid !== process.pid) return livePid(record?.pid);
    // Another container sharing the volume may also be running under our numeric PID.
    return record.instanceId === instanceId || record.startedAt === startedAt || Boolean(record.host && record.host !== host);
  }
  async function readOwner(path = file) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return undefined;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  // Announce acquisition before 'wx': a competing recovery must not unlink a
  // partially written lock, or remove a new owner's file after a stale read.
  const claim = '.memory-service.claim-' + process.pid + '-' + randomUUID();
  const marker = join(directory, claim);
  await writeFile(marker, owner, exclusive);
  try {
    try { await writeFile(file, owner, exclusive); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = await readOwner();
      if (active(previous)) throw busy(previous.pid);
      for (const name of await readdir(directory)) {
        const match = /^\.memory-service\.claim-(\d+)-[\da-f-]{36}$/.exec(name);
        if (!match || name === claim) continue;
        const peer = join(directory, name), pid = Number(match[1]);
        if (pid === process.pid ? active(await readOwner(peer)) : livePid(pid)) throw busy(pid);
        await rm(peer, { force: true });
      }
      const current = await readOwner();
      if (active(current)) throw busy(current.pid);
      if (current !== undefined) await rm(file, { force: true });
      try { await writeFile(file, owner, exclusive); }
      catch (retry) {
        if (retry.code === 'EEXIST') throw new Error('数据目录正被另一记忆服务实例占用，请稍后重试。');
        throw retry;
      }
    }
  } finally { await rm(marker, { force: true }); }
  return async () => {
    const current = await readOwner();
    if (current?.pid === process.pid && JSON.stringify(current) === owner) await rm(file);
  };
}

export async function openMemoryPools(config) {
  const release = await lockDataDirectory(config.dataDir);
  try { return await initializePools(config, release); }
  catch (error) { await release(); throw error; }
}

async function initializePools(config, release) {
  const recall = { embeddingEndpointId: config.embedUrl ? createHash('sha256').update(config.embedUrl).digest('hex') : null,
    chatApi: config.chatApi ?? null, rerankAuth: config.rerankAuth ?? 'custom',
    reranker: config.rerankUrl ? { model: config.rerankModel, protocol: config.rerankProtocol } : null };
  const registry = join(config.dataDir, 'memory-pools.json');
  let records, rootPool, pendingRemoval;
  let removed = new Set();
  try {
    const saved = JSON.parse(await readFile(registry, 'utf8'));
    if (!validPoolRegistry(saved)) {
      throw new Error('记忆池目录格式无效，请从备份恢复 memory-pools.json');
    }
    records = saved.pools;
    rootPool = Object.hasOwn(saved, 'rootPool') ? saved.rootPool : records[0];
    removed = new Set(saved.removed || []);
    pendingRemoval = saved.pendingRemoval;
    if ((rootPool !== null && rootPool !== records[0]) || [...removed].some(n => !validPoolName(n) || records.includes(n))
        || pendingRemoval && (!removed.has(pendingRemoval.name) || !Array.isArray(pendingRemoval.collections)
          || !Array.isArray(pendingRemoval.files) || !Array.isArray(pendingRemoval.migrations)
          || typeof pendingRemoval.root !== 'boolean' || pendingRemoval.root && rootPool !== null
          || typeof pendingRemoval.storeId !== 'string')) {
      throw new Error('记忆池删除记录无效，请核对登记文件。');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    records = [config.companion];
    rootPool = records[0];
  }
  const pools = new Map();
  const sampleEmbedding = createIdentitySampler(config);
  const primary = () => pools.keys().next().value;
  let saving = Promise.resolve();

  const titles = new Map((await readStageSessions().catch(() => [])).filter(s => s.title && s.sessionId).map(s => [s.sessionId,s.title]));
  async function open(name) {
    const primary = name === rootPool;
    const dataDir = primary ? config.dataDir : join(config.dataDir, 'pools', name);
    const poolConfig = { ...config, companion: name, dataDir,
      archiveDir: primary ? config.archiveDir : join(dataDir, 'archive') };
    await mkdir(poolConfig.archiveDir, { recursive: true });
    const store = openStore(join(dataDir, 'fish-memory.sqlite'), { archiveDir: poolConfig.archiveDir, titles, publishingCompat: poolConfig.publishingCompat });
    try { await store.lexicons.initialize(poolConfig); }
    catch (error) { store.close(); throw error; }
    try { store.volumes.flush(); } catch { console.warn('[fish-memory] 会话归档待重试'); }
    const history = createHistoryService(poolConfig, store);
    const index = createVectorIndex(poolConfig, store, history, sampleEmbedding);
    return { config: poolConfig, store, index, health: createHealthOverview(poolConfig, index),
      history };
  }

  async function persist(names, metadata = {}) {
    const temporary = join(config.dataDir, `.memory-pools-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, pools: names, rootPool, removed: [...removed], pendingRemoval, ...metadata }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, registry);
    } finally { await rm(temporary, { force: true }); }
  }

  async function add(name, purpose = '') {
    if (!validPoolName(name)) throw new Error('记忆池名称需要 1–32 个小写字母、数字、下划线或连字符');
    if (pools.has(name)) {
      const pool = pools.get(name);
      if (purpose && pool.store.purpose !== purpose) throw new PoolRemovalError('已有同名池，请选中该池后编辑用途。');
      return pool;
    }
    if (pendingRemoval?.name === name) throw new PoolRemovalError('此池仍在清理，请重启服务完成清理。');
    const pool = await open(name);
    try {
      if (purpose) pool.store.setPurpose(purpose);
      await persist([...pools.keys(), name], { removed: [...removed].filter(n => n !== name) });
    } catch (error) { await pool.index.close(); pool.store.close(); throw error; }
    removed.delete(name);
    pools.set(name, pool);
    return pool;
  }

  try {
    for (const name of records) pools.set(name, await open(name));
    if (pendingRemoval) {
      try { await finishRemoval(); }
      catch { console.error('[fish-memory] 记忆池仍有待清理数据，请核对存储连接并重启。'); }
    }
    await persist([...pools.keys()]);
    for (const name of config.pools) if (!removed.has(name)) await add(name);
  } catch (error) {
    for (const pool of pools.values()) { await pool.index.close(); pool.store.close(); }
    throw error;
  }
  async function finishRemoval() {
    await unbindRemovedPool(config.configDir, pendingRemoval.name, primary());
    await erasePool(config, pendingRemoval);
    await persist([...pools.keys()], { pendingRemoval: undefined });
    pendingRemoval = undefined;
  }

  let closing;
  async function close() {
    try {
      await saving;
      for (const { store, index } of pools.values()) { await index.close(); store.close(); }
    } finally { await release(); }
  }
  return {
    get primaryName() { return primary(); },
    get legacyPool() { return rootPool; },
    get removed() { return [...removed]; },
    get pendingRemoval() { return pendingRemoval?.name; },
    get: name => pools.get(name || primary()),
    inventory: name => removalInventory(config, pools.get(name), name === rootPool),
    async remove(name, pendingOnly, validate) {
      const task = saving.then(async () => {
        const pool = pools.get(name);
        if (pendingOnly && (pool || pendingRemoval)) throw new PoolRemovalError('目标池已变化，请重新查看。');
        if (pendingOnly) {
          await validate(null, null);
          await unbindRemovedPool(config.configDir, name, primary());
          await persist([...pools.keys()], { removed: [...removed, name] });
          removed.add(name);
          return;
        }
        if (!pool || pools.size < 2 || pendingRemoval) throw new PoolRemovalError('删除范围已变化或尚有清理任务，请重新查看。');
        await pool.index.whilePaused(async () => {
          const inventory = await removalInventory(config, pool, name === rootPool);
          await validate(pool, inventory);
          const item = { name, storeId: pool.store.id, root: name === rootPool, storage: storageSignature(config),
            archive: inventory.archive, collections: inventory.collections, files: inventory.files, migrations: inventory.migrations };
          const remaining = [...pools.keys()].filter(n => n !== name);
          const nextRoot = item.root ? null : rootPool;
          await persist(remaining, { rootPool: nextRoot, removed: [...removed, name], pendingRemoval: item });
          pools.delete(name);
          removed.add(name);
          pendingRemoval = item;
          rootPool = nextRoot;
          await pool.index.close();
          pool.store.close();
          await finishRemoval();
        });
      });
      saving = task.catch(() => {});
      return task;
    },
    all: () => [...pools.values()],
    settled: () => saving,
    list: () => [...pools].map(([name, { store, index }]) => ({
      name, storeId: store.id, purpose: store.purpose, recall, vector: index.status(), archiveIndex: index.archiveStatus(),
    })),
    add(name, purpose) {
      const task = saving.then(() => add(name, purpose));
      saving = task.catch(() => {});
      return task;
    },
    close: () => closing ??= close(),
  };
}
