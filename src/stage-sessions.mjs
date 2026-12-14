import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const validSessionId = /^[\p{L}\p{N}_.:@/-]{1,150}$/u;

function stageDataDirectories() {
  const configured = process.env.FISH_MEMORY_STAGE_DATA_DIR;
  const override = configured ? resolve(configured) : null;
  if (override && process.env.FISH_MEMORY_STAGE_INCLUDE_DEFAULT !== '1') return [override];
  const home = homedir();
  const appData = {
    darwin: join(home, 'Library', 'Application Support'),
    win32: process.env.APPDATA || join(home, 'AppData', 'Roaming'),
  }[process.platform] ?? (process.env.XDG_CONFIG_HOME || join(home, '.config'));
  const defaultDirectory = resolve(appData, 'live2d-stage-chat');
  return override && override !== defaultDirectory ? [override, defaultDirectory] : [defaultDirectory];
}

async function entries(directory) {
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readDirectory(directory) {
  const sessions = [];
  for (const profile of await entries(directory)) {
    if (!profile.isDirectory()) continue;
    const conversations = join(directory, profile.name, 'conversations');
    for (const file of await entries(conversations)) {
      if (!file.isFile() || !/^[\da-f-]{36}\.json$/.test(file.name)) continue;
      let record;
      try { record = JSON.parse(await readFile(join(conversations, file.name), 'utf8')); }
      catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) continue;
        throw error;
      }
      if (record?.version !== 1 || typeof record.id !== 'string' || `${record.id}.json` !== file.name
          || (record.providerId !== undefined && record.providerId !== 'deepseek-harness')) continue;
      sessions.push({
        title: typeof record.title === 'string' ? record.title : '',
        sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
        updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null,
      });
    }
  }
  return sessions;
}

// Stage stores the ACP sessionId separately from the local conversation id.
export async function readStageSessions(directory) {
  const roots = directory === undefined ? stageDataDirectories() : [directory];
  return (await Promise.all(roots.map(readDirectory))).flat();
}

async function readDshJournals() {
  const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
  const records = [];
  for (const workspace of await entries(root)) {
    if (!workspace.isDirectory()) continue;
    for (const directory of await entries(join(root, workspace.name))) {
      // DSH stores the entire session ID as the folder name. Web and headless
      // use session-<uuid>, while ACP may use the UUID alone. Never merge them.
      const sessionId = directory.name;
      if (!directory.isDirectory() || !validSessionId.test(sessionId)) continue;
      const folder = join(root, workspace.name, directory.name);
      let updatedAt = null;
      for (const file of await entries(folder)) {
        if (!file.isFile() || !/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(file.name)) continue;
        const info = await stat(join(folder, file.name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (info) updatedAt = Math.max(updatedAt ?? 0, info.mtimeMs);
      }
      if (updatedAt !== null) records.push({ sessionId, title: `会话 · ${sessionId}`, updatedAt });
    }
  }
  return records;
}

export async function readLocalDshSessions() {
  const [stage, journals] = await Promise.all([readStageSessions(), readDshJournals()]);
  const titles = new Set(stage.map(record => record.sessionId));
  return [...stage, ...journals.filter(record => !titles.has(record.sessionId))]
    .map(record => ({ ...record, agentId: 'dsh', agentName: 'DSH' }));
}

export async function findLocalSession(sessionId) {
  if (typeof sessionId !== 'string' || !validSessionId.test(sessionId)) throw new Error('请填写完整的会话 ID。');
  const match = (await readLocalDshSessions()).filter(record => record.sessionId === sessionId)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  if (match) return match;
  throw new Error('未找到这个本机会话。请核对完整的会话 ID。');
}
