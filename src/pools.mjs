import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHealthOverview } from './health.mjs';
import { createHistoryService } from './history.mjs';
import { openStore } from './store.mjs';
import { createIdentitySampler } from './embedding-identity.mjs';
import { createVectorIndex } from './vector.mjs';

export const validPoolName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name);
export const validPoolRegistry = value => value?.version === 1 && Array.isArray(value.pools) && value.pools.length > 0
  && value.pools.every(validPoolName) && new Set(value.pools).size === value.pools.length;

export async function openMemoryPools(config) {
  const registry = join(config.dataDir, 'memory-pools.json');
  let records;
  try {
    const saved = JSON.parse(await readFile(registry, 'utf8'));
    if (!validPoolRegistry(saved)) {
      throw new Error('记忆池目录格式无效，请从备份恢复 memory-pools.json');
    }
    records = saved.pools;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    records = [config.companion];
  }
  const pools = new Map();
  const sampleEmbedding = createIdentitySampler(config);
  const primaryName = records[0];
  let saving = Promise.resolve();

  async function open(name) {
    const primary = name === primaryName;
    const dataDir = primary ? config.dataDir : join(config.dataDir, 'pools', name);
    const poolConfig = { ...config, companion: name, dataDir,
      archiveDir: primary ? config.archiveDir : join(dataDir, 'archive') };
    await mkdir(poolConfig.archiveDir, { recursive: true });
    const store = openStore(join(dataDir, 'fish-memory.sqlite'));
    const history = createHistoryService(poolConfig, store);
    const index = createVectorIndex(poolConfig, store, history, sampleEmbedding);
    return { config: poolConfig, store, index, health: createHealthOverview(poolConfig, index),
      history };
  }

  async function persist(names) {
    const temporary = join(config.dataDir, `.memory-pools-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, pools: names }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, registry);
    } finally { await rm(temporary, { force: true }); }
  }

  async function add(name) {
    if (!validPoolName(name)) throw new Error('记忆池名称需要 1–32 个小写字母、数字、下划线或连字符');
    if (pools.has(name)) return pools.get(name);
    const pool = await open(name);
    try { await persist([...pools.keys(), name]); }
    catch (error) { await pool.index.close(); pool.store.close(); throw error; }
    pools.set(name, pool);
    return pool;
  }

  try {
    for (const name of records) pools.set(name, await open(name));
    await persist([...pools.keys()]);
    for (const name of config.pools) await add(name);
  } catch (error) {
    for (const pool of pools.values()) { await pool.index.close(); pool.store.close(); }
    throw error;
  }
  return {
    primaryName,
    get: name => pools.get(name || primaryName),
    all: () => [...pools.values()],
    settled: () => saving,
    list: () => [...pools].map(([name, { store, index }]) => ({
      name, storeId: store.id, vector: index.status(), archiveIndex: index.archiveStatus(),
    })),
    add(name) {
      const task = saving.then(() => add(name));
      saving = task.catch(() => {});
      return task;
    },
    async close() {
      await saving;
      for (const { store, index } of pools.values()) { await index.close(); store.close(); }
    },
  };
}
