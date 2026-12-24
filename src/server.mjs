import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BackupError, backupCategories, createBackup } from './backup.mjs';
import { BudgetError, limits, loadConfig, poolNamePattern } from './config.mjs';
import { buildContextViews } from './context.mjs';
import { containsToken, hiddenToken, hiddenTokenCode } from './response-safety.mjs';
import { archiveFolder, conversationPageChars, HistoryError } from './history.mjs';
import { historyId } from './history-store.mjs';
import { summarizeDSH } from './health.mjs';
import { chatFailureCodes, chatInterruptionStages, evidenceInScope, groundedMetadata, memoryKinds, memoryMetadata, unsupportedPrecision, unsupportedExtraction } from '../dsh/memory-contract.mjs';
import { useWindowsSystemCa } from '../dsh/windows-system-ca.mjs';
import { normalizeScope, realScope, scopeKey } from '../dsh/scope.mjs';
import { normalizeRoleplayProfile, normalizeWorldBook } from '../dsh/roleplay.mjs';
import { PoolRemovalError } from './pool-removal.mjs';
import { openMemoryPools, validPoolName } from './pools.mjs';
import { pageAction, pageWorker } from './page-drafting.mjs';
import { PageError } from './project-pages.mjs';
import { readStageSessions } from './stage-sessions.mjs';
import { LexiconError } from './query-lexicon-store.mjs';
import { queryLexiconAction } from './query-lexicon-api.mjs';
import { readProgramBuild } from './program.mjs';
import { sourceHash } from './store.mjs';

const maxBodyBytes = 72 * 1024;
const kinds = new Set(memoryKinds);
const dshErrorStages = new Set(['registration', 'scope', 'recall', 'turn-copy', 'extraction-route', 'extraction-model', 'extraction-write', 'extraction-review', 'extraction-source-truncated']);
const agentCatalogs = new Map();
const catalogLifetimeMs = 90_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function string(value, field, max, optional = false) {
  if (optional && (value === null || value === undefined)) return null;
  if (typeof value !== 'string' || (!optional && !value.trim()) || Array.from(value).length > max) {
    throw new HttpError(400, `${field} 需要 1–${max} 个字符`);
  }
  return value.trim();
}

function poolPurpose(value) {
  if (typeof value !== 'string' || value.length > 200 || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new HttpError(400, '池用途限单行 200 字以内。');
  }
  return value.trim();
}

function id(value, field, optional = false) {
  const normalized = string(value, field, 150, optional);
  if (normalized !== null && !/^[\p{L}\p{N}_.:@/-]+$/u.test(normalized)) {
    throw new HttpError(400, `${field} 含不支持的字符`);
  }
  return normalized;
}

function discardExpiredCatalogs() {
  const now = Date.now();
  for (const [agentId, catalog] of agentCatalogs) {
    if (catalog.expiresAt <= now) agentCatalogs.delete(agentId);
  }
}

function publishAgentSessions({ agentId, agentName, sessions }) {
  if (typeof agentId !== 'string' || !poolNamePattern.test(agentId) || !Array.isArray(sessions)) throw new HttpError(400, '会话目录需要 Agent ID 和会话列表');
  const name = string(agentName, 'agentName', 60);
  if (/[\p{Cc}\[\]]/u.test(name)) throw new HttpError(400, 'Agent 名称含不支持的字符');
  const seen = new Set();
  const entries = sessions.map(entry => {
    const sourceId = id(entry?.sessionId, 'sessionId');
    const sessionId = id(agentId === 'dsh' ? sourceId : `agent:${agentId}:${sourceId}`, 'sessionId');
    const title = string(entry.title, 'title', 480, true) || '';
    const updatedAt = entry.updatedAt ?? null;
    if (seen.has(sessionId) || (updatedAt !== null && (!Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > 8.64e15))) {
      throw new HttpError(400, '会话 ID 重复或更新时间无效');
    }
    seen.add(sessionId);
    return { agentId, agentName: name, sessionId, title, updatedAt };
  });
  discardExpiredCatalogs();
  agentCatalogs.set(agentId, { expiresAt: Date.now() + catalogLifetimeMs, sessions: entries });
}

function eventTime(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value))) {
    throw new HttpError(400, 'eventAt 需要带时区的 ISO 8601 时间');
  }
  return new Date(value).toISOString();
}

function integer(value, field, min, max, fallback) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new HttpError(400, `${field} 需要整数`);
  }
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new HttpError(400, `${field} 需要 ${min}–${max} 的整数`);
  return number;
}

function expectedRevision(body) {
  return body.expectedRevision === undefined ? {} : {
    expectedRevision: integer(body.expectedRevision, 'expectedRevision', 0, 2147483647),
  };
}

function contextInput(value, allowLegacy = false) {
  try { return normalizeScope(value ?? realScope, { allowLegacy }); }
  catch (error) { throw new HttpError(400, error.message); }
}

function selectedRoleplayScope(value) {
  if (value?.mode === 'real') return { scope: contextInput(value), names: null };
  if (value?.mode !== 'roleplay') throw new HttpError(400, '请选择现实或角色扮演模式');
  const scope = { ...value }, names = {};
  for (const [field, label, fallback] of [['worldId', 'worldName', 'default'], ['timelineId', 'timelineName', 'main']]) {
    const name = (string(value[field], label, 48, true) || fallback).normalize('NFC');
    if (/[\x00-\x1f\x7f]/u.test(name)) throw new HttpError(400, '世界和剧情线名称不能包含控制字符');
    names[label] = name;
    scope[field] = /^[a-zA-Z0-9_-]{1,48}$/u.test(name) ? name
      : `${field === 'worldId' ? 'world' : 'line'}-${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
  }
  return { scope: contextInput(scope), names };
}

function evidenceInput(body, sessionId, turnId, store, scope) {
  if (body.evidence === undefined && body.sourceText === undefined && body.sources === undefined) return {};
  if (!sessionId || !turnId) throw new HttpError(400, '原句证据需要会话 ID 和回合 ID');
  const saved = store.getTurn(sessionId, turnId);
  if (saved && saved.scope_key !== scopeKey(scope)) throw new HttpError(400, '原句属于另一个记忆模式');
  if (Array.isArray(body.evidence)) {
    if (!body.evidence.length || body.evidence.length > 4) throw new HttpError(400, '证据需要 1–4 条原句');
    if (body.sources !== undefined && (!body.sources || typeof body.sources !== 'object' || Array.isArray(body.sources)
        || Object.keys(body.sources).some(key => !['user', 'assistant'].includes(key)))) throw new HttpError(400, '双方原文格式无效');
    const sources = {};
    for (const speaker of ['user', 'assistant']) sources[speaker] = body.sources?.[speaker] === undefined
      ? saved?.[speaker === 'user' ? 'user_text' : 'assistant_text']
      : string(body.sources[speaker], speaker, limits.turnText, true);
    const evidence = body.evidence.map(entry => {
      if (!entry || !['user', 'assistant'].includes(entry.speaker)) throw new HttpError(400, '证据来源需要 user 或 assistant');
      const quote = string(entry.quote, 'quote', 2000), source = sources[entry.speaker];
      const original = saved?.[entry.speaker === 'user' ? 'user_text' : 'assistant_text'] ?? source;
      if (!source?.includes(quote) || !original.includes(quote)) {
        throw new HttpError(400, '原句证据必须逐字出现在对应发言方的原文中');
      }
      if (!original.includes(source)) throw new HttpError(400, '提交的发言与已保存的回合不一致。');
      if (body.origin === 'dsh-extracted' && !evidenceInScope(scope, original, quote)) throw new HttpError(400, '这段引文属于假设、剧情或当前模式之外的资料');
      return { speaker: entry.speaker, quote, status: 'verified', sourceHash: sourceHash(original) };
    });
    return { evidence };
  }
  const quote = string(body.evidence, 'evidence', limits.turnText);
  const source = body.sourceText === undefined ? saved?.user_text : string(body.sourceText, 'sourceText', limits.turnText);
  if (!source || !source.includes(quote)) throw new HttpError(400, '原句证据必须逐字出现在用户原文中');
  const original = saved?.user_text ?? source;
  if (!original.includes(source)) throw new HttpError(400, '原句证据与该回合已保存的用户原文不符');
  if (body.origin === 'dsh-extracted' && !evidenceInScope(scope, original, quote)) throw new HttpError(400, '这段引文属于假设、剧情或当前模式之外的资料');
  return { evidence: { quote, status: 'verified', sourceHash: sourceHash(original) } };
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readJson(request, limit = maxBodyBytes, strictUtf8 = false) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type 需要 application/json');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw new HttpError(413, '请求体过大');
    }
    chunks.push(chunk);
  }
  try {
    const bytes = Buffer.concat(chunks);
    const data = JSON.parse(strictUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('object required');
    return data;
  } catch {
    throw new HttpError(400, '请求体需要 JSON 对象');
  }
}

function civilDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function recordResult(response, result) {
  if (result.conflict) throw new HttpError(409, '请求 ID 已用于另一份内容');
  if (result.ambiguousDecision) throw new HttpError(409, '同一项目属性存在多条现行事实，请先核对修订。');
  if (result.sourceMismatch) throw new HttpError(422, '引文来源与存档不一致，不能采纳这条候选。');
  if (result.objectMismatch) throw new HttpError(422, '引文与候选的对象、属性、值或状态不一致。');
  if (result.revisionRequired) throw new HttpError(409, '更改或遗忘已有记忆需要 expectedRevision，请先核对当前内容和修订号。');
  if (result.precondition) throw new HttpError(409, '记忆或候选已更新，请刷新后重试');
  if (result.missing) throw new HttpError(404, '未找到可用的记忆或版本');
  send(response, result.pendingObjectReview ? 202 : 200, result);
}

useWindowsSystemCa(process.env.FISH_MEMORY_WINDOWS_SYSTEM_CA === '1');
const config = loadConfig();
const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
const program = await readProgramBuild();
process.umask(0o077);
await mkdir(config.dataDir, { recursive: true });
await mkdir(config.archiveDir, { recursive: true });
const pools = await openMemoryPools(config);
const deleteTickets = new Map();
let deletingPool = false;
let activeRequests = 0;
const poolList = () => ({ primaryPool: pools.primaryName, pools: pools.list(), removed: pools.removed,
  pendingRemoval: pools.pendingRemoval });
const authorized = Buffer.from(`Bearer ${config.token}`);
const exposesAuthorization = data => containsToken(JSON.stringify(data), config.token);
let backupActive = false;
const archiveWrites = new Map();

async function deliverBackup(request, response) {
  const { category = 'all', dshConfig = null } = await readJson(request);
  if (!backupCategories.has(category)) throw new HttpError(400, '备份类别无效');
  if ((category === 'dsh' && dshConfig === null) || (dshConfig !== null && (typeof dshConfig !== 'object' || Array.isArray(dshConfig)
      || dshConfig.token !== config.token || !Array.isArray(dshConfig.sessionIds)))) {
    throw new HttpError(400, 'DSH 配置与当前记忆服务不匹配');
  }
  if (pools.pendingRemoval) throw new HttpError(409, '记忆池仍有待清理数据，请完成清理后备份');
  if (backupActive) throw new HttpError(409, '已有备份正在生成，请稍后重试');
  const abort = new AbortController();
  response.once('close', () => { if (!response.writableEnded) abort.abort(); });
  if (response.destroyed) abort.abort();
  backupActive = true;
  let backup;
  try {
    await pools.settled();
    await Promise.allSettled(archiveWrites.values());
    for (const pool of pools.all()) pool.store.volumes.flush();
    const { store, index } = pools.get();
    backup = await createBackup({ config, store, index, pools: pools.all(), category, dshConfig, signal: abort.signal });
    response.writeHead(200, {
      'Content-Type': 'application/zip', 'Content-Length': backup.size, 'Cache-Control': 'no-store',
      'X-Fish-Backup-Category': category,
      'X-Fish-Backup-Sha256': backup.sha256, 'X-Fish-Backup-Dimensions': String(config.dimensions),
    });
    await pipeline(createReadStream(backup.path), response, { signal: abort.signal });
  } catch (err) {
    if (abort.signal.aborted) return;
    if (err instanceof BackupError) throw new HttpError(503, err.message);
    throw err;
  } finally {
    backupActive = false;
    await backup?.cleanup();
  }
}

async function archiveConversationPage(request, response, config, index, scope) {
  if (scope.mode !== 'real') throw new HttpError(400, '会话归档使用现实历史范围');
  if (!config.embedUrl) throw new HttpError(503, '当前记忆池未配置嵌入器');
  const { conversationId, checksum, page, day, markdown } = await readJson(request);
  if (typeof conversationId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(conversationId) ||
      typeof checksum !== 'string' || !/^[\da-f]{64}$/.test(checksum) ||
      !Number.isSafeInteger(page) || page < 0 || typeof day !== 'string' || !civilDate(day) ||
      typeof markdown !== 'string' || !markdown.length || Array.from(markdown).length > conversationPageChars) {
    throw new HttpError(400, '会话归档页格式无效');
  }
  const folder = join(archiveFolder(config, scope), 'conversations', conversationId, checksum);
  const file = join(folder, `${day}-${String(page + 1).padStart(6, '0')}.md`);
  if (backupActive || archiveWrites.has(file)) throw new HttpError(409, '归档页或备份正在处理，请稍后重试');
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  const operation = (async () => {
    const previous = await readFile(file, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (previous !== null && previous !== markdown) throw new HttpError(409, '这份归档页已用于另一份内容');
    if (response.destroyed) controller.abort();
    const sourcePath = relative(config.archiveDir, file).split(sep).join('/');
    const documentId = historyId('archive', 'real', sourcePath);
    let chunks;
    try {
      chunks = await index.archivePage({ conversationId, checksum, page, sourcePath, documentId, markdown }, controller.signal);
    } catch {
      throw new HttpError(503, '嵌入器或 Qdrant 未确认保存');
    }
    if (previous === null) {
      await mkdir(folder, { recursive: true });
      const temp = join(folder, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temp, markdown, { flag: 'wx', flush: true });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    }
    index.markArchiveSaved({ documentId, sourcePath, contentHash: historyId(markdown), checksum, conversationId, page }, chunks);
    return chunks;
  })();
  archiveWrites.set(file, operation);
  try {
    const chunks = await operation;
    if (!response.destroyed) return send(response, 200, { checksum, page, chunks, scope, pool: config.companion });
  } finally { archiveWrites.delete(file); }
}

async function route(request, response) {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  const method = request.method;
  if (pathname === '/healthz' && method === 'GET') {
    const healthStatus = searchParams.get('storage') === '1' ? await pools.get().health.storageHealth() : undefined;
    return send(response, 200, { ok: true, storage: healthStatus });
  }
  const received = Buffer.from(request.headers.authorization || '');
  if (received.length !== authorized.length || !timingSafeEqual(received, authorized)) {
    throw new HttpError(401, '需要记忆服务令牌');
  }

  if (pathname === '/v1/pools' && method === 'GET') {
    return send(response, 200, poolList());
  }
  if (pathname === '/v1/pools' && method === 'POST') {
    const { name, recreate, purpose = '' } = await readJson(request);
    if (!validPoolName(name)) throw new HttpError(400, '记忆池名称需要 1–32 个小写字母、数字、下划线或连字符');
    if (backupActive) throw new HttpError(409, '备份正在生成，请稍后添加记忆池');
    if (pools.removed.includes(name) && recreate !== true) throw new HttpError(409, '此池已删除。如需重新创建，请使用「＋」。');
    const pool = await pools.add(name, poolPurpose(purpose));
    void pool.index.sync();
    return send(response, 200, poolList());
  }
  if (pathname === '/v1/pools/purpose' && method === 'POST') {
    const { name, storeId, expectedPurpose, purpose } = await readJson(request);
    if (!validPoolName(name)) throw new HttpError(400, '请选择要编辑的记忆池');
    const value = poolPurpose(purpose);
    if (backupActive) throw new HttpError(409, '备份正在生成，请稍后保存用途');
    const pool = pools.get(name);
    if (!pool || pool.store.id !== storeId || pool.store.purpose !== expectedPurpose) {
      throw new HttpError(409, '记忆池或用途已变化，请重新查看后编辑。');
    }
    pool.store.setPurpose(value);
    return send(response, 200, poolList());
  }
  if (method === 'POST' && ['/v1/pools/removal-preview', '/v1/pools/remove'].includes(pathname)) {
    const { name, ticket, allowPending } = await readJson(request);
    if (!validPoolName(name)) throw new HttpError(400, '请选择要删除的记忆池');
    const pool = pools.get(name);
    const pendingOnly = !pool && !pools.removed.includes(name);
    if (!pool && !(pendingOnly && (allowPending === true || deleteTickets.get(ticket)?.pendingOnly))) {
      throw new HttpError(404, '目标记忆池不存在，请刷新列表');
    }
    if (pool && pools.list().length === 1) throw new HttpError(409, '服务运行需要至少一个记忆池。请先用「＋」创建另一个池，再删除此池。');
    if (pools.pendingRemoval) throw new HttpError(409, '上次删除尚未清理完毕，请检查存储连接并重启服务。');
    const bindings = async () => {
      const file = join(config.configDir, 'console-state.json');
      const state = await readFile(file, 'utf8').then(JSON.parse).catch(err => { if (err.code !== 'ENOENT') throw err; });
      const byId = new Map((state?.sessions || []).filter(x => x.selected && x.pool === name).map(x => [x.sessionId,x]));
      discardExpiredCatalogs();
      const catalog = [...agentCatalogs.values()].flatMap(c => c.sessions);
      for (const { id } of (pool?.health.sessionEntries() || [])) {
        if (!byId.has(id)) byId.set(id, catalog.find(s => s.sessionId === id) || { sessionId: id });
      }
      return [...byId.values()].map(({ sessionId, title, agentName }) => ({ sessionId, title, agentName }))
        .sort((a,b) => a.sessionId.localeCompare(b.sessionId));
    };
    const scopeStamp = (inventory, sessions) => JSON.stringify([pool?.store.id, pool?.store.purpose, inventory?.signature, sessions.map(s => s.sessionId)]);
    if (pathname.endsWith('/removal-preview')) {
      const inventory = pool ? await pools.inventory(name) : {};
      const sessions = await bindings();
      const key = randomUUID();
      for (const [id, item] of deleteTickets) if (item.until <= Date.now()) deleteTickets.delete(id);
      if (deleteTickets.size >= 256) deleteTickets.delete(deleteTickets.keys().next().value);
      deleteTickets.set(key, { name, pendingOnly, until: Date.now() + 300000, stamp: scopeStamp(inventory, sessions) });
      return send(response, 200, { name, purpose: pool?.store.purpose, ticket: key, sessions, pendingOnly, legacyPool: pools.legacyPool, primaryPool: pools.primaryName,
        data: inventory.data, archiveFiles: inventory.archiveFiles, archive: inventory.archive, externalArchive: inventory.external,
        vectorCollections: inventory.collections?.length, migrations: inventory.migrations?.length });
    }
    const plan = deleteTickets.get(ticket);
    if (!plan || plan.name !== name || plan.until <= Date.now()) throw new HttpError(409, '删除确认已失效，请重新查看删除范围。');
    if (backupActive || deletingPool) throw new HttpError(409, '服务正在处理其他请求，请稍后重新确认。');
    deletingPool = true;
    deleteTickets.delete(ticket);
    try {
      const until = Date.now() + 5000;
      while (activeRequests > 1 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
      if (activeRequests > 1 || backupActive) throw new HttpError(409, '服务仍在处理请求，请稍后重新查看删除范围。');
      if (plan.pendingOnly !== pendingOnly) throw new HttpError(409, '目标池已变化，请重新查看。');
      await pools.remove(name, pendingOnly, async (_, inventory) => {
        if (scopeStamp(inventory, await bindings()) !== plan.stamp) throw new HttpError(409, '记忆池内容或会话绑定已变化，请重新查看删除范围。');
      });
    } catch (error) {
      if (pools.pendingRemoval === name) throw new HttpError(503, '该池已停用，存储清理尚未完成。请检查存储权限和 Qdrant 连接后重启服务以继续清理。');
      throw error;
    } finally { deletingPool = false; }
    return send(response, 200, poolList());
  }
  if (pathname === '/v1/agent-sessions' && method === 'POST') {
    publishAgentSessions(await readJson(request, 16 * 1024 * 1024));
    return send(response, 200, { ok: true });
  }
  if (pathname === '/v1/agent-sessions' && method === 'GET') {
    discardExpiredCatalogs();
    const sessions = Array.from(agentCatalogs.values()).flatMap(catalog => catalog.sessions);
    const dshConnected = agentCatalogs.has('dsh') || pools.all().some(pool => pool.health.sessionEntries().length > 0);
    return send(response, 200, { sessions, dshConnected });
  }
  const explicit = request.headers['x-fish-memory-pool'];
  const management = ['/v1/backup','/v1/overview-status','/v1/status','/v1/embedding-check'].includes(pathname);
  if (pathname === '/v1/query-lexicon' && !explicit) throw new HttpError(400, '词表操作需要显式选择记忆池。');
  if (pathname === '/v1/recall-budget' && !explicit) throw new HttpError(400, '预算操作需要显式选择记忆池。');
  if (!explicit && !pools.legacyPool && !management) throw new HttpError(409, '原默认池已删除，请在 Agent 中显式绑定记忆池。');
  const pool = pools.get(explicit);
  if (!pool) throw new HttpError(404, '记忆池尚未创建，请在控制台添加后保存并启动');
  return routePool(request, response, { pathname, searchParams, method, ...pool });
}

async function routePool(request, response, { pathname, searchParams, method, config, store, index, health, history }) {
  let parsed;
  try { parsed = request.headers['x-fish-memory-context'] ? JSON.parse(request.headers['x-fish-memory-context']) : realScope; }
  catch { throw new HttpError(400, '记忆模式请求头需要 JSON 对象'); }
  const scope = contextInput(parsed, true);
  if (pathname === '/v1/recall-budget' && method === 'POST') {
    const { action, ...updates } = await readJson(request);
    if (action === 'get') return send(response, 200, store.recallBudget());
    if (action === 'reset') return send(response, 200, store.saveRecallBudget({ real: null, roleplay: null }));
    if (action !== 'save') throw new HttpError(400, '预算操作须为 get、save 或 reset。');
    try { return send(response, 200, store.saveRecallBudget(updates)); }
    catch (error) {
      if (error instanceof BudgetError) throw new HttpError(400, error.message);
      throw error;
    }
  }
  if (pathname === '/v1/layers' && method === 'GET') {
    const sessions = health.sessionEntries().map(({ id, historyPermissions }) => ({ id, historyPermissions }));
    if (searchParams.get('view') === 'permissions') return send(response, 200, { sessions });
    await history.refresh();
    const pages = store.pages.list(scope);
    return send(response, 200, {
      history: history.coverage(scope), archiveAvailable: history.coverageAvailable(), archiveDirectory: config.archiveDir,
      pages: { effective: pages.filter(p => p.effective).length, draft: pages.filter(p => p.draft).length,
        staleRefs: pages.reduce((sum, p) => sum + p.staleRefs, 0) },
      sessions,
    });
  }
  if (pathname === '/v1/query-lexicon' && method === 'POST') {
    const body = await readJson(request, 160 * 1024, true);
    return send(response, 200, await queryLexiconAction(body, config, store, index, scope));
  }
  if (pathname === '/v1/project-page' && method === 'POST') return send(response,200,pageAction(config,store,scope,await readJson(request)));
  if (pathname === '/v1/auto-review' && method === 'POST') {
    const body = await readJson(request);
    return recordResult(response, store.resolveObjectReview(scope, id(body.id, 'id'), null, true));
  }
  if (pathname === '/v1/object-review' && method === 'POST') {
    const body=await readJson(request);
    return recordResult(response,store.resolveObjectReview(scope,id(body.id,'id'),body.discard===true ? '' : string(body.text,'text',limits.fact)));
  }
  if (pathname === '/v1/conversation-archives') {
    if (method === 'GET') return send(response, 200, {
      enabled: Boolean(config.embedUrl) && scope.mode === 'real', pageChars: conversationPageChars, pool: config.companion,
    });
    if (method === 'POST') return archiveConversationPage(request, response, config, index, scope);
  }
  if (pathname === '/v1/contexts' && method === 'GET') {
    const contexts = store.contexts();
    return send(response, 200, { contexts, characterContexts: contexts.filter(context => context.characterId)
      .map(context => ({ scope: context, names: store.roleplayNames(context), characterName: store.roleplayProfile(context.characterId)?.name })) });
  }
  if (pathname === '/v1/roleplay' && method === 'POST') {
    const body = await readJson(request, 512 * 1024);
    const sessionId = id(body.sessionId, 'sessionId');
    if (body.action === 'import-character' || body.action === 'import-book' || body.action === 'save') {
      let value;
      try { value = body.action === 'import-book' ? normalizeWorldBook(body.value) : normalizeRoleplayProfile(body.value); }
      catch (error) { throw new HttpError(400, error.message); }
      if (body.action === 'import-book') return send(response, 200, { entries: value });
      if (body.action === 'import-character') return send(response, 200, { profile: value });
      const profileId = body.profileId === undefined ? randomUUID() : id(body.profileId, 'profileId');
      if (body.profileId !== undefined && !store.roleplayProfile(profileId)) throw new HttpError(404, '这个角色已不可用');
      return send(response, 200, { profile: store.saveRoleplayProfile(profileId, value) });
    }
    if (body.action === 'profile') {
      const profile = store.roleplayProfile(id(body.profileId, 'profileId'));
      if (!profile) throw new HttpError(404, '这个角色已不可用');
      return send(response, 200, { profile });
    }
    const applied = store.sessionScope(sessionId);
    if (body.action === 'select') {
      const { scope: requested, names } = selectedRoleplayScope(body.scope);
      if (requested.mode === 'roleplay' && (!requested.characterId || !store.roleplayProfile(requested.characterId))) {
        throw new HttpError(400, '请先选择一个角色');
      }
      store.selectRoleplay(sessionId, requested, names);
    } else if (body.action !== 'state') throw new HttpError(400, '角色扮演操作不受支持');
    const selected = store.roleplaySelection(sessionId)?.scope ?? applied;
    const revision = selected.characterId ? store.roleplayProfile(selected.characterId)?.revision : null;
    return send(response, 200, { pool: config.companion, scope: selected, appliedScope: applied, names: store.roleplayNames(selected),
      pending: scopeKey(selected) !== scopeKey(applied) || revision !== (store.appliedRoleplayRevision(sessionId) ?? null),
      profiles: store.roleplayProfiles(), contexts: store.contexts().filter(context => context.mode === 'roleplay')
        .map(context => ({ ...context, ...store.roleplayNames(context) })) });
  }
  if (pathname === '/v1/session-context' && method === 'POST') {
    const body = await readJson(request), sessionId = id(body.sessionId, 'sessionId');
    if (body.activateRoleplay) {
      const { generation, revision, clearSelection } = body.activateRoleplay;
      if ((generation !== null && typeof generation !== 'string') || (revision !== null && typeof revision !== 'string')) {
        throw new HttpError(400, '角色扮演切换版本无效');
      }
      const context = store.applyRoleplayScope(sessionId, contextInput(body.context), { generation, revision, clearSelection: clearSelection === true });
      if (!context) throw new HttpError(409, '角色扮演刚刚更新，请重试');
      return send(response, 200, { scope: context });
    }
    const context = body.context === undefined ? store.sessionScope(sessionId, contextInput(body.initial))
      : store.setSessionScope(sessionId, contextInput(body.context));
    if (body.resolveRoleplay === true) {
      const selection = store.roleplaySelection(sessionId);
      const characterId = (selection?.scope ?? context).characterId;
      const profile = characterId ? store.roleplayProfile(characterId) : null;
      if (characterId && !profile) throw new HttpError(409, '选定的角色已不可用，请重新选择');
      return send(response, 200, { scope: context, selection, profile, appliedRevision: store.appliedRoleplayRevision(sessionId) });
    }
    return send(response, 200, { scope: context });
  }
  if (pathname === '/v1/classify' && method === 'POST') {
    if (scope.mode !== 'legacy') throw new HttpError(400, '请在待归类视图中确认旧记忆的归属');
    const body = await readJson(request);
    if (body.targetScope === undefined || body.targetScope === null) throw new HttpError(400, '请明确指定旧记忆的目标范围');
    return recordResult(response, store.classify({ requestId: id(body.requestId, 'requestId'), key: id(body.key, 'key'),
      expectedRevision: integer(body.expectedRevision, 'expectedRevision', 1, 2147483647), targetScope: contextInput(body.targetScope) }));
  }
  if (pathname === '/v1/status' && method === 'GET') {
    return send(response, 200, { companion: config.companion, program, startedAt, vector: index.status(), archiveIndex: index.archiveStatus(),
      reranker: config.rerankUrl ? config.rerankModel : null, schemaVersion: store.migration.version });
  }
  if (pathname === '/v1/stats' && method === 'GET') {
    return send(response, 200, { ...store.stats(scope), characterWrites: true, history: history.coverage(scope) });
  }
  if (pathname === '/v1/memories' && method === 'GET') {
    const kind = searchParams.get('kind') || null;
    const status = searchParams.get('status') || 'active';
    if ((kind && !kinds.has(kind)) || !['active', 'all', 'deleted', 'conflicts'].includes(status)) throw new HttpError(400, '记忆筛选条件无效');
    return send(response, 200, store.list({ query: string(searchParams.get('query'), 'query', limits.query, true) || '', kind, status,
      offset: integer(searchParams.get('offset'), 'offset', 0, 10000000, 0),
      limit: integer(searchParams.get('limit'), 'limit', 1, 100, 25), scope }));
  }
  if (pathname === '/v1/memory' && method === 'GET') {
    const detail = store.detail(id(searchParams.get('key'), 'key'), {
      offset: integer(searchParams.get('offset'), 'offset', 0, 10000000, 0),
      limit: integer(searchParams.get('limit'), 'limit', 1, 100, 20), scope,
    });
    if (!detail) throw new HttpError(404, '未找到这条记忆');
    return send(response, 200, detail);
  }
  if (pathname === '/v1/recalls' && method === 'GET') return send(response, 200, { traces: store.traces(scope) });
  if (pathname === '/v1/recalls/basis' && method === 'GET') {
    const basis = store.recallBasis(id(searchParams.get('traceId'), 'traceId'), id(searchParams.get('key'), 'key'), scope);
    if (!basis) throw new HttpError(404, '未找到当前范围的召回记录或入选项，记录可能已过期。');
    return send(response, 200, basis);
  }
  if (pathname === '/v1/manual-memory' && method === 'POST') {
    const body = await readJson(request);
    const requestId = id(body.requestId, 'requestId');
    if (scope.mode === 'legacy') throw new HttpError(400, '请先选择现实或剧情范围');
    const characterWrite = body.action === 'add-character';
    if (body.action === 'add' || characterWrite) {
      if (characterWrite && (scope.mode !== 'roleplay' || !scope.characterId || !store.roleplayProfile(scope.characterId))) {
        throw new HttpError(400, '直接写入角色记忆前请选定已存在的角色和剧情范围');
      }
      const kind = body.kind ?? 'fact';
      if (!kinds.has(kind) || (characterWrite && !['fact','preference','relationship'].includes(kind))) throw new HttpError(400, '请选择记忆类别');
      const key = 'manual.' + createHash('sha256').update(requestId).digest('hex').slice(0, 32);
      return recordResult(response, store.remember({ requestId, key, scope, origin: 'explicit', kind, importance: 0.5,
        ...(characterWrite ? { metadata: { subject: kind === 'relationship' ? 'pair' : 'companion', relation: 'character.setting' } } : {}),
        text: string(body.text, 'text', limits.fact), expectedRevision: 0 }, 'manual_add'));
    }
    const key = id(body.key, 'key'), revision = integer(body.expectedRevision, 'expectedRevision', 1, 2147483647);
    if (body.action === 'undo') return recordResult(response, store.undoManual({ requestId, key, expectedRevision: revision, scope }));
    if (body.action !== 'correct') throw new HttpError(400, '手动记忆操作无效');
    return recordResult(response, store.correctManual({ requestId, key, scope, expectedRevision: revision,
      text: string(body.text, 'text', limits.fact) }));
  }
  if (pathname === '/v1/restore' && method === 'POST') {
    const body = await readJson(request);
    return recordResult(response, store.restore({ requestId: id(body.requestId, 'requestId'), key: id(body.key, 'key'),
      revision: integer(body.revision, 'revision', 1, 2147483647),
      expectedRevision: integer(body.expectedRevision, 'expectedRevision', 1, 2147483647), scope }));
  }
  if (pathname === '/v1/conflicts/resolve' && method === 'POST') {
    const body = await readJson(request);
    if (!['accept', 'reject'].includes(body.resolution)) throw new HttpError(400, '请选择采纳或保留原记忆');
    return recordResult(response, store.resolveConflict({ requestId: id(body.requestId, 'requestId'),
      conflictId: id(body.conflictId, 'conflictId'), resolution: body.resolution,
      expectedRevision: integer(body.expectedRevision, 'expectedRevision', 1, 2147483647), scope }));
  }
  if (pathname === '/v1/history/search' && method === 'POST') {
    const body = await readJson(request);
    if (body.date !== undefined && body.date !== null && !civilDate(body.date)) throw new HttpError(400, '检索日期需要 YYYY-MM-DD');
    if (body.kind && !['turn', 'archive'].includes(body.kind)) throw new HttpError(400, '原文类型无效');
    return send(response, 200, await history.search({ query: string(body.query, 'query', limits.query, true) || '',
      date: body.date || null, kind: body.kind || null, limit: integer(body.limit, 'limit', 1, 30, 10), scope,
      cursor: string(body.cursor, 'cursor', 512, true) }));
  }
  if (pathname === '/v1/history/expand' && method === 'POST') {
    const body = await readJson(request);
    const documentId = id(body.documentId, 'documentId');
    if (!/^[a-f0-9]{64}$/.test(documentId)) throw new HttpError(400, '原文 ID 无效');
    return send(response, 200, await history.expand({ documentId, contentHash: body.contentHash,
      offset: integer(body.offset, 'offset', 0, Number.MAX_SAFE_INTEGER, 0), maxChars: integer(body.maxChars, 'maxChars', 100, 6000, 2500), scope }));
  }
  if (pathname === '/v1/embedding-check' && method === 'POST') {
    if (config.embedUrl && !backupActive) {
      // The UI polls existing per-pool status. Slow providers need not hold a desktop bridge request open.
      for (const pool of pools.all()) void pool.index.checkIdentity(true);
    }
    return send(response, 200, { checking: Boolean(config.embedUrl) && !backupActive });
  }
  if (pathname === '/v1/overview-status' && method === 'POST') {
    const { sessionIds = [], extractionEnabled, sessionOnly, pools: requestedPools } = await readJson(request);
    if (!Array.isArray(sessionIds) || (extractionEnabled !== undefined && typeof extractionEnabled !== 'boolean')) {
      throw new HttpError(400, '会话状态查询格式无效');
    }
    const requested = sessionIds.map(value => id(value, 'sessionId'));
    const runtime = { program, indexes: pools.list() };
    if (requestedPools !== undefined) {
      if (!Array.isArray(requestedPools) || !requestedPools.every(pool => validPoolName(pool?.name) && Array.isArray(pool.sessionIds))) {
        throw new HttpError(400, '记忆池会话绑定格式无效');
      }
      const bound = requestedPools.flatMap(pool => pool.sessionIds.map(value => id(value, 'sessionId')));
      if (new Set(bound).size !== bound.length || new Set(bound).size !== new Set(requested).size
          || bound.some(value => !requested.includes(value))) throw new HttpError(400, '记忆池会话绑定不一致');
      const entries = requestedPools.flatMap(pool => {
        const target = pools.get(pool.name);
        if (target) return target.health.sessionEntries(pool.sessionIds);
        return pool.sessionIds.map(id => ({ id, pool: pool.name, online: false, state: 'fault', extraction: null,
          lastHeartbeatAt: null, lastError: { stage: 'missing-pool', at: null } }));
      });
      const lights = summarizeDSH(entries, extractionEnabled);
      return send(response, 200, { ...runtime,
        lights: sessionOnly === true ? lights : { ...await health.snapshot([], false), ...lights } });
    }
    const lights = sessionOnly === true ? health.sessionHealth(requested, extractionEnabled)
      : await health.snapshot(requested, extractionEnabled);
    return send(response, 200, { ...runtime, lights });
  }
  if (pathname === '/v1/dsh-status' && method === 'POST') {
    const { instanceId, sessions, pageRoutes } = await readJson(request);
    if (!Array.isArray(sessions)) throw new HttpError(400, 'DSH 状态报告需要会话列表');
    const entries = sessions.map(item => {
      if (!['ready', 'fault'].includes(item?.binding)
          || !['off', 'pending', 'starting', 'ready', 'fault'].includes(item?.extraction)) {
        throw new HttpError(400, '会话状态无效');
      }
      const info = { id: id(item.id, 'sessionId'), binding: item.binding, extraction: item.extraction };
      if (item.historyPermissions !== undefined) {
        const p = item.historyPermissions;
        if (typeof p?.captureTurns !== 'boolean' || typeof p.allowHistoryRead !== 'boolean')
          throw new HttpError(400, '原文权限报告无效');
        info.historyPermissions = { captureTurns: p.captureTurns, allowHistoryRead: p.allowHistoryRead };
      }
      if (item.lastChatInterruption !== undefined) {
        const chat = item.lastChatInterruption;
        if (!chatInterruptionStages.includes(chat?.stage) || !chatFailureCodes.includes(chat.code) || !chat.at
            || ![chat.turn, chat.step, chat.toolResults].every(value => Number.isSafeInteger(value) && value >= 0)) {
          throw new HttpError(400, '聊天中断记录无效');
        }
        info.lastChatInterruption = { stage: chat.stage, code: chat.code, at: eventTime(chat.at),
          turn: chat.turn, step: chat.step, toolResults: chat.toolResults };
      }
      if (item.lastError !== undefined) {
        if (!dshErrorStages.has(item.lastError?.stage) || !item.lastError.at) throw new HttpError(400, '会话错误状态无效');
        info.lastError = { stage: item.lastError.stage, at: eventTime(item.lastError.at) };
      }
      return info;
    });
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new HttpError(400, '会话状态含重复 ID');
    health.reportDSH(id(instanceId, 'instanceId'), entries);
    const pageTask=pageWorker(store,instanceId,pageRoutes);
    return send(response, 200, { ok: true, ...(pageTask ? { pageTask } : {}) });
  }
  if (pathname === '/v1/backup' && method === 'POST') return deliverBackup(request, response);
  if (pathname === '/v1/context' && method === 'POST') {
    const body = await readJson(request);
    const view = Object.hasOwn(body, 'view') ? body.view : 'full';
    if (view !== 'compact' && view !== 'full') throw new HttpError(400, 'view 需要 full 或 compact');
    const query = string(body.query, 'query', limits.query, true) || '';
    const decisionOnlyFor = body.decisionOnlyFor === undefined ? undefined : string(body.decisionOnlyFor, 'decisionOnlyFor', limits.query);
    const result = await buildContextViews(query, config, store, index, health.reportRerank, scope,
      body.includeArchive === true ? history : undefined, body.allowHistoryEvidence === true, history.refresh, decisionOnlyFor);
    if (view === 'full') return send(response, 200, result.full);
    // T1b inspected the complete response, including a query present only in trace.
    if (exposesAuthorization(result.full)) return send(response, 422, { code: hiddenTokenCode, error: hiddenToken });
    const compact = result.compact();
    response.setHeader('X-Fish-Memory-Context-View', 'compact');
    return send(response, 200, compact);
  }
  if (pathname === '/v1/remember' && method === 'POST') {
    const body = await readJson(request);
    const kind = body.kind ?? 'fact';
    const importance = body.importance ?? 0.5;
    const origin = body.origin ?? 'explicit';
    const timestamp = eventTime(body.eventAt);
    const sessionId = id(body.sessionId, 'sessionId', true);
    const turnId = id(body.turnId, 'turnId', true);
    if (!kinds.has(kind)) throw new HttpError(400, 'kind 需要 fact、preference、event、open_thread 或 relationship');
    if (typeof importance !== 'number' || !Number.isFinite(importance) || importance < 0 || importance > 1) {
      throw new HttpError(400, 'importance 需要 0–1 的数字');
    }
    if (origin !== 'explicit' && (origin !== 'dsh-extracted' || !timestamp || !sessionId || !turnId)) {
      throw new HttpError(400, '提取来源需要事件时间、会话 ID 和回合 ID');
    }
    const proof = evidenceInput(body, sessionId, turnId, store, scope);
    if (proof.evidence) {
      const quotes = Array.isArray(proof.evidence) ? proof.evidence : [{ ...proof.evidence, speaker: 'user' }];
      if (unsupportedPrecision(body.text, scope.mode === 'real' ? quotes.filter(e => e.speaker === 'user') : quotes)) {
        throw new HttpError(422, '原句不能支持这个次数限定或动作主体。');
      }
    }
    if (origin === 'dsh-extracted' && proof.evidence) {
      const sources = Array.isArray(proof.evidence) ? proof.evidence : [{ ...proof.evidence, speaker: 'user' }];
      const turn = store.getTurn(sessionId, turnId, scope);
      const user = turn?.user_text ?? body.sources?.user ?? body.sourceText;
      if (unsupportedExtraction(kind, body.text, sources, scope, user, turn?.assistant_text ?? body.sources?.assistant)) {
        throw new HttpError(422, '提问或助手的回忆性回答不能确认这项长期记忆。');
      }
    }
    let metadata;
    try {
      if (Array.isArray(proof.evidence)) metadata = groundedMetadata(kind, body.metadata, proof.evidence, scope);
      else if (body.metadata !== undefined) metadata = memoryMetadata(kind, body.metadata);
    } catch (error) { throw new HttpError(400, error.message); }
    if (Array.isArray(proof.evidence) && scope.mode === 'real' && kind === 'event' && metadata.subject === 'pair'
        && !/对话|聊天|线上|陪聊/u.test(body.text)) throw new HttpError(400, '现实共同经历需要说明是线上对话互动');
    const factKey = id(body.key, 'key');
    const key = origin === 'dsh-extracted' && kind === 'event' && Array.isArray(proof.evidence)
      ? `event.${createHash('sha256').update(JSON.stringify([sessionId, turnId, factKey])).digest('hex').slice(0, 32)}` : factKey;
    return recordResult(response, store.remember({
      requestId: id(body.requestId, 'requestId'), key,
      text: string(body.text, 'text', limits.fact), kind, importance, origin, eventAt: timestamp, sessionId, turnId,
      ...proof, ...(proof.evidence && (body.sources?.user || body.sourceText) ? { reviewSource: body.sources?.user ?? body.sourceText } : {}), ...expectedRevision(body), scope, ...(metadata ? { metadata } : {}),
    }));
  }
  if (pathname === '/v1/forget' && method === 'POST') {
    const body = await readJson(request);
    return recordResult(response, store.forget({ requestId: id(body.requestId, 'requestId'), key: id(body.key, 'key'), ...expectedRevision(body), scope }));
  }
  // A compaction covers one agent session. Process each recorded scope independently.
  if (pathname === '/v1/session-compactions' && method === 'POST') {
    const body = await readJson(request, 2 * 1024 * 1024);
    if (backupActive) throw new HttpError(409, '备份正在生成，请重试');
    const session = id(body.sessionId, 'sessionId'), event = id(body.compactionId, 'compactionId');
    const date = eventTime(body.eventAt) || new Date().toISOString();
    if (!Array.isArray(body.shadowedSeqs) || !body.shadowedSeqs.length || body.shadowedSeqs.some(n => !Number.isSafeInteger(n) || n < 0))
      throw new HttpError(400, '压缩边界需要有效的消息序号');
    const covered = new Set(body.shadowedSeqs);
    store.volumes.compact(session, event, date, covered);
    store.volumes.flush();
    return send(response, 200, { ok: true });
  }
  if (pathname === '/v1/turns' && method === 'POST') {
    const body = await readJson(request, 4 * 1024 * 1024);
    for (const field of ['userTruncated', 'assistantTruncated']) {
      if (body[field] !== undefined && typeof body[field] !== 'boolean') throw new HttpError(400, '截断标记需要布尔值');
    }
    if (backupActive) throw new HttpError(409, '备份正在生成，请重试');
    const raw = body.archive;
    if (raw != null && (typeof raw !== 'object' || Array.isArray(raw) ||
        (raw.seqs !== undefined && (!Array.isArray(raw.seqs) || raw.seqs.length < 2 ||
         raw.seqs.some(n => !Number.isSafeInteger(n) || n < 0) || new Set(raw.seqs).size !== raw.seqs.length)))) {
      throw new HttpError(400, '会话归档元数据无效');
    }
    const sessionId = id(body.sessionId, 'sessionId');
    const catalogTitle = [...agentCatalogs.values()].filter(c => c.expiresAt > Date.now())
      .flatMap(c => c.sessions).find(s => s.sessionId === sessionId)?.title;
    let title = string(raw?.title, 'title', 480, true) || catalogTitle;
    if (!title && !store.volumes.hasSession(sessionId)) {
      title = (await readStageSessions().catch(() => [])).find(s => s.sessionId === sessionId)?.title;
    }
    for (const [field, preview, truncated] of [['fullUser','user','userTruncated'],['fullAssistant','assistant','assistantTruncated']]) {
      if (raw?.[field] != null && (typeof raw[field] !== 'string' || !body[truncated] ||
          !body[preview] || !raw[field].startsWith(body[preview]))) throw new HttpError(400, '归档全文与回合副本不匹配');
    }
    if (backupActive) throw new HttpError(409, '备份正在生成，请重试');
    const result = store.saveTurn({
      archive: { title, seqs: raw?.seqs, fullUser: raw?.fullUser, fullAssistant: raw?.fullAssistant },
      sessionId, turnId: id(body.turnId, 'turnId'),
      user: string(body.user, 'user', limits.turnText), assistant: string(body.assistant, 'assistant', limits.turnText),
      eventAt: eventTime(body.eventAt),
      userTruncated: body.userTruncated, assistantTruncated: body.assistantTruncated, scope,
    });
    store.volumes.flush();
    return recordResult(response, result);
  }
  if (pathname === '/v1/turns' && method === 'GET') {
    const turn = store.getTurn(id(searchParams.get('sessionId'), 'sessionId'),
      id(searchParams.get('turnId'), 'turnId'), scope);
    if (!turn) throw new HttpError(404, '未找到该回合');
    return send(response, 200, turn);
  }
  const archiveDate = /^\/v1\/archives\/([^/]+)$/.exec(pathname)?.[1];
  if (archiveDate && (method === 'GET' || method === 'PUT')) {
    if (!civilDate(archiveDate)) throw new HttpError(400, '归档日期需要 YYYY-MM-DD');
    const folder = archiveFolder(config, scope), file = join(folder, `${archiveDate}.md`);
    if (method === 'GET') {
      const markdown = await readFile(file, 'utf8').catch(err => {
        if (err.code === 'ENOENT') throw new HttpError(404, '当天没有归档');
        throw err;
      });
      return send(response, 200, { date: archiveDate, markdown });
    }
    if (scope.mode === 'legacy') throw new HttpError(400, '旧冷档只读，请在现实或剧情模式保存新冷档');
    store.ensureScope(scope);
    await mkdir(folder, { recursive: true });
    const { markdown } = await readJson(request);
    const temporary = join(folder, `.${randomUUID()}.tmp`);
    const contents = string(markdown, 'markdown', limits.archive);
    try {
      await writeFile(temporary, `${contents}\n`, { flag: 'wx', flush: true });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    await history.refresh();
    return send(response, 200, { date: archiveDate, saved: true });
  }
  throw new HttpError(404, '未知的记忆接口');
}

export const server = createServer({ headersTimeout: 10000, requestTimeout: 15000 }, (request, response) => {
  if (deletingPool) return send(response, 409, { error: '正在删除记忆池，请稍后重试。' });
  activeRequests++;
  route(request, response).catch(err => {
    if (err instanceof PoolRemovalError) return send(response, 409, { error: err.message });
    if (err instanceof HttpError || err instanceof HistoryError || err instanceof PageError || err instanceof LexiconError) return send(response, err.status, { error: err.message });
    console.error(`[fish-memory] 请求失败 (${err.code || err.name})`);
    if (!response.headersSent) send(response, 500, { error: '记忆服务处理失败' });
    else response.destroy();
  }).finally(() => { activeRequests--; });
});
server.listen(config.port, config.host, () => {
  if (process.send) process.send({ type: 'memory-listening' });
  console.log(`[fish-memory] http://${config.host}:${config.port} (${config.companion})`);
  for (const pool of pools.all()) void pool.index.sync();
});
const poll = setInterval(() => { for (const pool of pools.all()) void pool.index.sync(); }, 1200);
let stopping = false;
export function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(poll);
  server.close(async () => {
    await pools.close();
    if (process.connected) process.disconnect();
  });
}
if (process.send) {
  process.on('message', message => { if (message?.type === 'stop-memory') shutdown(); });
  process.once('disconnect', shutdown);
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
