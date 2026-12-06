import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { validPoolName, validPoolRegistry } from './pools.mjs';

export const projectDirectory = fileURLToPath(new URL('..', import.meta.url));
const sessionId = value => typeof value === 'string' && /^[\p{L}\p{N}_.:@/-]{1,150}$/u.test(value);
const preferenceGroups = new Set(['service', 'models', 'dsh', 'memories']);
const credentialFields = new Set(['token', 'localToken', 'qdrantKey', 'embedKey', 'rerankKey', 'pageKey', 'apiKey']);

function withoutCredentials(value, inConnections = false) {
  if (Array.isArray(value)) return value.map(item => withoutCredentials(item, inConnections));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([name]) => !credentialFields.has(name) && !(inConnections && name === 'key'))
    .map(([name, item]) => [name, withoutCredentials(item, inConnections || name === 'connections')]));
}

function validPreferences(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([name, group]) => preferenceGroups.has(name)
      && group && typeof group === 'object' && !Array.isArray(group))
    && Buffer.byteLength(JSON.stringify(value)) <= 65_536;
}

export function validateConsoleState(state) {
  if (state?.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0
      || !Array.isArray(state.pools) || !state.pools.length || !state.pools.every(validPoolName)
      || new Set(state.pools).size !== state.pools.length || !state.pools.includes(state.activePool)
      || !Array.isArray(state.sessions) || !state.sessions.every(record => sessionId(record?.sessionId)
        && state.pools.includes(record.pool) && typeof record.selected === 'boolean'
        && typeof record.title === 'string' && record.title.length <= 1000
        && (record.updatedAt === null || Number.isFinite(record.updatedAt)))
      || new Set(state.sessions.map(record => record.sessionId)).size !== state.sessions.length
      || (state.pendingPoolPurposes !== undefined && (!state.pendingPoolPurposes || typeof state.pendingPoolPurposes !== 'object'
        || Array.isArray(state.pendingPoolPurposes) || !Object.entries(state.pendingPoolPurposes).every(([name, value]) =>
          state.pools.includes(name) && typeof value === 'string' && value.length <= 200 && !/[\p{Cc}\u2028\u2029]/u.test(value))))
      || (state.preferences !== undefined && !validPreferences(state.preferences))) {
    throw new Error('记忆池配置格式无效，请刷新控制台后重试。');
  }
  return state;
}

export async function readServiceSettings(directory = projectDirectory) {
  for (const name of ['fish-memory.env', '.env']) {
    try { return parseEnv(await readFile(join(directory, name), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return {};
}

export async function readConsoleState(directory = projectDirectory, config = join(directory, 'config')) {
  try { return validateConsoleState(JSON.parse(await readFile(join(config, 'console-state.json'), 'utf8'))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const env = await readServiceSettings(directory);
  let pools = [env.FISH_MEMORY_COMPANION || 'fish', ...(env.FISH_MEMORY_POOLS || '').split(',')].filter(validPoolName);
  try {
    const registry = JSON.parse(await readFile(join(resolve(directory, env.FISH_MEMORY_DATA_DIR || 'data'), 'memory-pools.json'), 'utf8'));
    if (!validPoolRegistry(registry)) throw new Error('记忆池目录格式无效。');
    pools = [...registry.pools, ...pools.filter(name => !registry.removed?.includes(name))];
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('记忆池目录格式无效。');
    if (error.code !== 'ENOENT') throw error;
  }
  pools = [...new Set(pools)];
  if (!pools.length) throw new Error('记忆池名称无效。');
  return { version: 1, revision: 0, pools, activePool: pools[0], sessions: [] };
}

export async function saveConsoleState(state, directory = projectDirectory, config = join(directory, 'config')) {
  validateConsoleState(state);
  await mkdir(config, { recursive: true });
  const lock = join(config, '.console-state.lock');
  const previousLock = await stat(lock).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (previousLock && Date.now() - previousLock.mtimeMs > 30_000) await rm(lock, { recursive: true, force: true });
  try { await mkdir(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一个窗口正在保存记忆池配置，请稍后重试。');
    throw error;
  }
  const temporary = join(config, `.console-state-${randomUUID()}.tmp`);
  try {
    const previous = await readConsoleState(directory, config);
    if (previous.revision !== state.revision) throw new Error('记忆池配置已在其他窗口更新，请重新打开控制台后重试。');
    const service = state.preferences?.service;
    if (service && Object.hasOwn(service, 'port') && JSON.stringify(service) !== JSON.stringify(previous.preferences?.service)
        && (typeof service.port !== 'string' || !/^\d+$/.test(service.port) || +service.port < 1 || +service.port > 65535)) {
      throw new Error('服务端口须为 1–65535 的整数。');
    }
    const saved = { ...state, revision: state.revision + 1 };
    if (saved.preferences) saved.preferences = withoutCredentials(saved.preferences);
    await writeFile(temporary, JSON.stringify(saved, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, join(config, 'console-state.json'));
    return saved;
  } finally {
    await rm(temporary, { force: true });
    await rm(lock, { recursive: true, force: true });
  }
}

export async function unbindRemovedPool(config, name, primary) {
  let state;
  try { state = validateConsoleState(JSON.parse(await readFile(join(config, 'console-state.json'), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!state.pools.includes(name)) return;
  if (state.pendingPoolPurposes) delete state.pendingPoolPurposes[name];
  state.pools = state.pools.filter(n => n !== name);
  if (!state.pools.includes(primary)) state.pools.unshift(primary);
  state.sessions = state.sessions.filter(s => s.pool !== name);
  if (state.activePool === name) state.activePool = primary;
  try { await saveConsoleState(state, dirname(config), config); }
  catch (error) {
    if (error.code !== 'EROFS' && error.code !== 'EACCES') throw error;
    // The writable host console reconciles bindings from the registry's removed list.
    console.warn('[fish-memory] 控制台配置只读，请在宿主控制台同步已删除的记忆池。');
  }
}
