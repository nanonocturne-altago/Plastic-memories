import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { backupCategories, fileSha256 } from './backup.mjs';
import { restoreBackup } from './restore-backup.mjs';
import { readSystemResources } from './resources.mjs';
import { readLocalDshSessions } from './stage-sessions.mjs';
import { projectDirectory, readConsoleState, readServiceSettings, saveConsoleState } from './console-state.mjs';
import { requestViewer } from './viewer.mjs';

import { useWindowsSystemCa } from '../dsh/windows-system-ca.mjs';
import { LocalLlama } from './local-llama.mjs';
import { probeModelEndpoint } from './model-probe.mjs';

const windowsSystemCa = process.platform === 'win32' ? process.env.FISH_MEMORY_WINDOWS_SYSTEM_CA === '1' : undefined;
useWindowsSystemCa(windowsSystemCa);
const localLlama = new LocalLlama(join(process.env.FISH_MEMORY_SETUP_DIR || projectDirectory, 'local-llama'),
  join(projectDirectory, 'llama-runtime'));

const assets = {
  '/local-llama.js': ['local-llama.js', 'text/javascript; charset=utf-8'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/setup-core.js': ['setup-core.js', 'text/javascript; charset=utf-8'],
  '/setup-agent.js': ['setup-agent.js', 'text/javascript; charset=utf-8'],
  '/setup-models.js': ['setup-models.js', 'text/javascript; charset=utf-8'],
  '/setup-model-status.js': ['setup-model-status.js', 'text/javascript; charset=utf-8'],
  '/setup-overview.js': ['setup-overview.js', 'text/javascript; charset=utf-8'],
  '/setup-service.js': ['setup-service.js', 'text/javascript; charset=utf-8'],
  '/setup-settings.js': ['setup-settings.js', 'text/javascript; charset=utf-8'],
  '/setup-backup.js': ['setup-backup.js', 'text/javascript; charset=utf-8'],
  '/setup-mcp.js': ['setup-mcp.js', 'text/javascript; charset=utf-8'],
  '/setup-lexicon.js': ['setup-lexicon.js', 'text/javascript; charset=utf-8'],
  '/setup-budget.js': ['setup-budget.js', 'text/javascript; charset=utf-8'],
  '/setup.js': ['setup.js', 'text/javascript; charset=utf-8'],
  '/pools.js': ['pools.js', 'text/javascript; charset=utf-8'],
  '/ANSWERING.md': ['../dsh/ANSWERING.md', 'text/markdown; charset=utf-8'],
  '/HOST-COMPATIBILITY.md': ['../dsh/HOST-COMPATIBILITY.md', 'text/markdown; charset=utf-8'],
  '/layers.js': ['layers.js', 'text/javascript; charset=utf-8'],
  '/project-pages.js': ['project-pages.js', 'text/javascript; charset=utf-8'],
  '/memories-dialog.js': ['memories-dialog.js', 'text/javascript; charset=utf-8'],
  '/memories-facts.js': ['memories-facts.js', 'text/javascript; charset=utf-8'],
  '/memories-history.js': ['memories-history.js', 'text/javascript; charset=utf-8'],
  '/memories-scope.js': ['memories-scope.js', 'text/javascript; charset=utf-8'],
  '/memories.js': ['memories.js', 'text/javascript; charset=utf-8'],
};
const bind = '127.0.0.1';
const port = Number(process.env.FISH_MEMORY_SETUP_PORT || 0);
const localHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);

async function readObject(req, limit, strictUtf8 = false) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('请提交 JSON');
  const chunks = [];
  let size = 0;
  const timer = setTimeout(() => req.destroy(new Error('读取 JSON 请求超时。')), 8000);
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) {
        req.resume();
        throw new Error('请求过大');
      }
      chunks.push(chunk);
    }
  } finally {
    if (req.complete || req.destroyed) clearTimeout(timer);
    else req.once('close', () => clearTimeout(timer));
  }
  const bytes = Buffer.concat(chunks);
  return JSON.parse(strictUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8'));
}

async function models(req) {
  const { base, key = '', health, model, configured } = await readObject(req, 12 * 1024);
  if (typeof base !== 'string' || Buffer.byteLength(base) > 2048) throw new Error('模型服务地址无效。');
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || (configured !== true && !localHosts.has(url.hostname))
      || url.username || url.password || url.search || url.hash) {
    throw new Error('模型服务地址无效。');
  }
  if (typeof key !== 'string' || Buffer.byteLength(key) > 4096 || /[\r\n]/.test(key)) {
    throw new Error('请输入有效的 API Key。');
  }
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  const options = { headers, signal: AbortSignal.timeout(model === undefined ? 2500 : 4000) };
  let body;
  let endpoint = health === true ? '/health' : '/models';
  if (model !== undefined) {
    if (typeof model !== 'string' || !model.trim() || Buffer.byteLength(model) > 2048) {
      throw new Error('模型 ID 无效。');
    }
    endpoint = '/embeddings';
    headers['content-type'] = 'application/json';
    options.method = 'POST';
    body = JSON.stringify({ model, input: 'Plastic memories 维度检测' });
  }
  const env = localHosts.has(url.hostname) ? {} : await readServiceSettings(process.env.FISH_MEMORY_SETUP_DIR);
  const result = await probeModelEndpoint(new URL(url.href.replace(/\/+$/, '') + endpoint), configured === true, env, options, body);
  const code = result.statusCode;
  const limit = model === undefined ? 1_048_576 : 4_194_304;
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of result) {
      size += chunk.byteLength;
      if (size >= limit) return { code, body: {} };
      chunks.push(chunk);
    }
    return { code, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { code, body: {} };
  }
}

async function readInstalledDsh() {
  const path = process.env.FISH_MEMORY_DSH_CONFIG
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'fish-buddy-memory.json');
  try {
    const config = JSON.parse(await readFile(path, 'utf8'));
    if (config && typeof config === 'object' && !Array.isArray(config)) return config;
    throw new Error('invalid config');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('已保存的 DSH 配置无法读取。');
    return null;
  }
}

async function consoleConnection(payload) {
  if (payload.useInstalled) {
    const installed = await readInstalledDsh();
    if (installed) return installed;
    const env = await readServiceSettings(process.env.FISH_MEMORY_SETUP_DIR);
    if (env.FISH_MEMORY_TOKEN) return { serviceUrl: `http://127.0.0.1:${env.FISH_MEMORY_PORT || 8787}`, token: env.FISH_MEMORY_TOKEN };
  }
  return payload.dshConfig;
}

async function readAgentCatalog(config) {
  const endpoint = serviceEndpoint(config, '/v1/agent-sessions');
  const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(3500),
    headers: { authorization: 'Bearer ' + config.token } });
  if (response.status === 404) return { sessions: [], dshConnected: false };
  if (response.status === 401) throw new Error('记忆服务令牌无效。');
  if (!response.ok) throw new Error('无法读取 Agent 会话目录。请检查记忆服务。');
  const result = await response.json();
  if (!Array.isArray(result.sessions)) throw new Error('记忆服务返回了无效的会话目录。');
  return result;
}

async function localSessions(payload) {
  const config = await consoleConnection(payload);
  const catalog = await readAgentCatalog(config);
  const installed = await readInstalledDsh();
  const pairedDsh = installed?.token === config.token
    && serviceEndpoint(installed, '/v1/agent-sessions') === serviceEndpoint(config, '/v1/agent-sessions');
  const dsh = pairedDsh ? await readLocalDshSessions() : [];
  return [...dsh, ...catalog.sessions];
}

function serviceEndpoint(config, path) {
  let url;
  try { url = new URL(config?.serviceUrl || ''); }
  catch { throw new Error('请填写正在运行的 Plastic memories 服务地址和令牌。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || typeof config?.token !== 'string' || !/^[\x21-\x7e]{24,256}$/.test(config.token)) {
    throw new Error('请填写正在运行的 Plastic memories 服务地址和令牌。');
  }
  return url.href.replace(/\/+$/, '') + path;
}

async function memoryHealth(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { state: 'off', detail: '请设置有效的服务端口。' };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz?storage=1`, {
      redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true) {
      if (['ready', 'starting', 'fault'].includes(body.storage?.state)) return body.storage;
      return { state: 'off', detail: '记忆服务已响应，更新服务后可检查 Qdrant 状态。' };
    }
  } catch {
    return { state: 'fault', retryable: true, detail: '无法连接本机记忆服务，请检查服务端口和运行状态。' };
  }
  return { state: 'fault', detail: '无法连接本机记忆服务，请检查服务端口和运行状态。' };
}

async function sessionOverviewStatus(payload) {
  let installed;
  try { installed = payload.useInstalled ? await readInstalledDsh() : null; }
  catch (err) { return { configured: true, state: 'fault', detail: err.message }; }
  const config = installed ?? (payload.useDraft ? payload.dshConfig : null);
  if (!config) return { configured: false };
  const sessionIds = Array.isArray(config.sessionIds) ? config.sessionIds : [];
  const extractionEnabled = config.extraction?.enabled !== false;
  const info = { configured: true, usingInstalled: Boolean(installed), sessionsConfigured: sessionIds.length > 0,
    extractionEnabled, extractionConfigured: sessionIds.length > 0 && extractionEnabled };
  let target;
  try { target = serviceEndpoint(config, '/v1/overview-status'); }
  catch (err) { return { ...info, state: 'fault', detail: err.message }; }
  try {
    const response = await fetch(target, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3300),
      headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + config.token },
      body: JSON.stringify({ sessionIds, pools: config.pools, extractionEnabled, sessionOnly: true }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.lights) return { ...info, lights: body.lights, program: body.program, indexes: body.indexes };
    if (response.status === 503 && body.state === 'starting') {
      return { ...info, state: 'starting', detail: '记忆服务正在启动。' };
    }
    const detail = {
      400: '记忆服务或 DSH 会话配置无效。',
      401: '记忆服务令牌无效。',
      403: '记忆服务拒绝访问。',
      404: '记忆服务需要更新以提供运行状态。',
    }[response.status] || '记忆服务返回异常响应。';
    return { ...info, state: 'fault', retryable: [502, 503, 504].includes(response.status), detail };
  } catch {
    return { ...info, state: 'fault', retryable: true, detail: '无法连接记忆服务或请求超时。' };
  }
}

async function backupConnection(req) {
  const draft = await readObject(req, 72 * 1024);
  const category = draft.category ?? 'all';
  if (!backupCategories.has(category)) throw new Error('备份类别无效。');
  const installed = draft.useInstalled ? await readInstalledDsh() : null;
  const config = installed ?? draft.dshConfig;
  if (!Array.isArray(config?.sessionIds)) throw new Error('请填写正在运行的 Plastic memories 服务地址和令牌。');
  return { config, category, target: serviceEndpoint(config, '/v1/backup') };
}

async function backup(req, res) {
  const { config, category, target } = await backupConnection(req);
  const abort = new AbortController();
  res.once('close', () => { if (!res.writableEnded) abort.abort(); });
  if (res.destroyed) abort.abort();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60 * 60 * 1000)]);
  let response;
  try {
    response = await fetch(target, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.token },
      body: JSON.stringify({ category, dshConfig: ['all', 'dsh'].includes(category) ? config : null }),
    });
  } catch {
    throw new Error('无法连接记忆服务。请确认服务已启动，并核对地址和令牌。');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.error === 'string' ? body.error : '记忆服务未能生成备份。');
  }
  const digest = response.headers.get('X-Fish-Backup-Sha256');
  const dimensions = response.headers.get('X-Fish-Backup-Dimensions');
  if ((response.headers.get('X-Fish-Backup-Category') ?? 'all') !== category) {
    await response.body?.cancel();
    throw new Error('请更新记忆服务后再按类别备份。');
  }
  if (!response.body || !/^[a-f0-9]{64}$/.test(digest || '') || !/^\d{1,5}$/.test(dimensions || '')) {
    await response.body?.cancel();
    throw new Error('备份校验信息缺失。请更新记忆服务。');
  }
  const directory = await mkdtemp(join(tmpdir(), 'fish-memory-setup-'));
  const file = join(directory, 'backup.zip');
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    if (await fileSha256(file, signal) !== digest) throw new Error('备份文件校验失败。');
    res.writeHead(200, { 'Content-Type': 'application/zip', 'X-Fish-Backup-Dimensions': dimensions });
    await pipeline(createReadStream(file), res, { signal });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function restore(req, res) {
  if (req.headers['content-type'] !== 'application/zip') throw new Error('请选择 Plastic memories 备份 ZIP。');
  const abort = new AbortController();
  res.once('close', () => { if (!res.writableEnded) abort.abort(); });
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60 * 60 * 1000)]);
  const temporary = await mkdtemp(join(tmpdir(), 'fish-memory-restore-upload-'));
  const file = join(temporary, 'backup.zip');
  try {
    await pipeline(req, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    const parent = join(process.env.FISH_MEMORY_SETUP_DIR || projectDirectory, 'restored-backups');
    return await restoreBackup(file, parent, { signal });
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

let restartEmbedding;
let draftCredentials;
export function manageEmbedding(callback) { restartEmbedding = callback; }

export const server = createServer({ headersTimeout: 5000, requestTimeout: 0 }, async (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  const address = server.address();
  if (!address) return res.writeHead(503, { Connection: 'close' }).end();
  const host = `${bind}:${address.port}`;
  if (req.headers.host !== host) return res.writeHead(403).end();
  if (req.method === 'GET' && req.url === '/api/resources') {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return res.writeHead(403).end();
    try {
      const sample = await readSystemResources();
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(sample));
    } catch {
      return res.writeHead(503).end();
    }
  }
  if (req.method === 'GET' && Object.hasOwn(assets, req.url)) {
    const [file, type] = assets[req.url];
    try {
      const body = await readFile(new URL(`../setup/${file}`, import.meta.url));
      return res.writeHead(200, { 'Content-Type': type }).end(body);
    } catch {
      return res.writeHead(404).end();
    }
  }
  if (req.method === 'POST' && req.url === '/api/console-state') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const payload = await readObject(req, 512 * 1024);
      if (payload.state) {
        const state = await saveConsoleState(payload.state, process.env.FISH_MEMORY_SETUP_DIR);
        draftCredentials = payload.draftCredentials;
        return res.end(JSON.stringify({ state, draftCredentials }));
      }
      const directory = process.env.FISH_MEMORY_SETUP_DIR;
      const state = await readConsoleState(directory);
      const models = state.preferences?.models ?? {};
      const env = await readServiceSettings(directory);
      const deployedEmbedding = env.FISH_MEMORY_EMBED_URL && env.FISH_MEMORY_EMBED_MODEL
        ? { model: env.FISH_MEMORY_EMBED_MODEL, dimensions: Number(env.FISH_MEMORY_EMBED_DIM || 4096) } : null;
      let embeddingDefaults;
      // Legacy portable profiles seeded only the recall switches. Keep imported
      // defaults separate from saved drafts, including an explicitly empty URL.
      if (directory && !Object.hasOwn(models, 'embedUrl') && !models.connections?.embed && !models.embedKey) {
        if (env.FISH_MEMORY_EMBED_URL) {
          embeddingDefaults = { embedUrl: env.FISH_MEMORY_EMBED_URL, embedKey: env.FISH_MEMORY_EMBED_KEY || '',
            embedModel: env.FISH_MEMORY_EMBED_MODEL || '' };
        }
      }
      const port = env.FISH_MEMORY_PORT || '8787';
      const deployment = { port, qdrantUrl: env.FISH_MEMORY_QDRANT_URL || '', qdrantKey: env.FISH_MEMORY_QDRANT_KEY || '' };
      if (env.FISH_MEMORY_QDRANT_BM25 === '0') deployment.qdrantBm25 = false;
      deployment.modelConnections = {
        embed: { url: env.FISH_MEMORY_EMBED_URL, key: env.FISH_MEMORY_EMBED_KEY },
        rerank: { url: env.FISH_MEMORY_RERANK_URL, key: env.FISH_MEMORY_RERANK_KEY },
      };
      const script = join(projectDirectory, 'src', 'mcp-server.mjs');
      deployment.mcp = { command: process.execPath, script: (await stat(script).catch(() => null))?.isFile() ? script : '' };
      if (env.FISH_MEMORY_TOKEN && Number.isInteger(+port) && +port > 0 && +port <= 65535) {
        deployment.connection = { serviceUrl: 'http://127.0.0.1:' + port, token: env.FISH_MEMORY_TOKEN };
        for (const name of ['fish-memory.env', '.env']) {
          const file = await stat(join(directory || projectDirectory, name)).catch(() => null);
          if (file) { deployment.modifiedAt = file.mtimeMs; break; }
        }
      }
      return res.end(JSON.stringify({ state, draftCredentials, deployment, embeddingDefaults, deployedEmbedding, windowsSystemCa,
        deployedShortQueries: env.FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES === '1',
        canRestartEmbedding: Boolean(restartEmbedding), portableWindows: process.platform === 'win32' && process.env.FISH_MEMORY_WINDOWS_PORTABLE === '1', connection: await consoleConnection({ useInstalled: true }) }));
    } catch (error) {
      return res.writeHead(400).end(JSON.stringify({ error: error.message || '无法保存记忆池设置。' }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/memory-pools') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const payload = await readObject(req, 12 * 1024);
      const config = await consoleConnection(payload);
      const operation = payload.operation;
      if (operation !== undefined && !['removal-preview','remove','purpose'].includes(operation)) throw Error('无效的池操作');
      const post = operation || payload.name !== undefined;
      const response = await fetch(serviceEndpoint(config, '/v1/pools' + (operation ? '/' + operation : '')), {
        method: post ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(operation ? 120000 : 8000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: post ? JSON.stringify({ name: payload.name, purpose: payload.purpose, expectedPurpose: payload.expectedPurpose, storeId: payload.storeId,
          ticket: payload.ticket, allowPending: payload.allowPending, recreate: payload.recreate }) : undefined,
      });
      return res.writeHead(response.status).end(await response.text());
    } catch {
      return res.writeHead(502).end(JSON.stringify({ error: '无法读取记忆池。请检查记忆服务的运行状态、地址和令牌。' }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/restart-embedding') {
    if (req.headers.origin !== 'http://' + host) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (!restartEmbedding) return res.writeHead(409).end(JSON.stringify({ error: '此控制台未管理记忆服务进程。' }));
    try { return res.end(JSON.stringify(await restartEmbedding(await readObject(req, 16 * 1024)))); }
    catch (error) { return res.writeHead(400).end(JSON.stringify({ error: error.message })); }
  }
  if (req.method === 'POST' && req.url === '/api/local-llama') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try { return res.end(JSON.stringify(await localLlama.request(await readObject(req, 16 * 1024)))); }
    catch (error) { return res.writeHead(400).end(JSON.stringify({ error: error.message })); }
  }
  if (req.method === 'POST' && req.url === '/api/models') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const result = await models(req);
      return res.end(JSON.stringify(result));
    } catch {
      return res.writeHead(400).end(JSON.stringify({ error: '无法读取模型服务。请核对地址、运行状态和密钥。' }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/lookup-session') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const payload = await readObject(req, 12 * 1024);
      const sessionId = payload.sessionId;
      if (typeof sessionId !== 'string' || !/^[\p{L}\p{N}_.:@/-]{1,150}$/u.test(sessionId)) throw Error('请填写完整的会话 ID。');
      // First pairing has no installed DSH route. Allow an explicitly entered local ID.
      const firstPairing = !sessionId.startsWith('agent:') && !await readInstalledDsh();
      const local = firstPairing ? (await readLocalDshSessions()).filter(row => row.sessionId === sessionId) : [];
      const rows = local.length ? local : await localSessions(payload);
      const session = rows.filter(row => row.sessionId === sessionId)
        .sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1))[0];
      if (!session) throw Error('当前连接的 Agent 目录中没有这个会话，请核对完整 ID。');
      return res.end(JSON.stringify({ session }));
    } catch (error) {
      return res.writeHead(400).end(JSON.stringify({ error: error.message || '无法读取会话。' }));
    }
  }
  if (req.method === 'POST' && ['/api/local-sessions', '/api/stage-sessions'].includes(req.url)) {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const payload = await readObject(req, 12 * 1024);
      return res.end(JSON.stringify({ sessions: await localSessions(payload) }));
    } catch (error) {
      const message = error instanceof TypeError || error.code ? '无法读取本机会话。请检查记忆服务和会话目录。' : error.message;
      return res.writeHead(502).end(JSON.stringify({ error: message }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/backup') {
    if (req.headers.origin !== 'http://' + host) return res.writeHead(403).end();
    try { return await backup(req, res); }
    catch (err) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      return res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: err.message || '未能完成备份。' }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/restore-backup') {
    if (req.headers.origin !== `http://${host}`) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try { return res.end(JSON.stringify(await restore(req, res))); }
    catch (err) {
      if (res.destroyed) return;
      return res.writeHead(400).end(JSON.stringify({ error: err.message || '未能恢复备份。' }));
    }
  }
  if (req.method === 'POST' && ['/api/memory', '/api/query-lexicon'].includes(req.url)) {
    if (req.headers.origin !== 'http://' + host) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const lexicon = req.url === '/api/query-lexicon';
      const payload = await readObject(req, lexicon ? 160 * 1024 : 32 * 1024, lexicon);
      const installed = payload.useInstalled ? await readInstalledDsh() : null;
      const result = await requestViewer({ ...(installed ?? payload.dshConfig), pool: payload.pool }, lexicon ? 'queryLexicon' : payload.operation, payload.args, serviceEndpoint);
      return res.end(JSON.stringify(result));
    } catch (err) {
      return res.writeHead(err.status || 502).end(JSON.stringify({ error: err.message || '无法读取记忆服务。' }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/overview-status') {
    if (req.headers.origin !== 'http://' + host) return res.writeHead(403).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const payload = await readObject(req, 72 * 1024);
      const [memory, sessions] = await Promise.all([memoryHealth(payload.memoryPort), sessionOverviewStatus(payload)]);
      return res.end(JSON.stringify({ ...sessions, memory }));
    } catch {
      return res.writeHead(400).end(JSON.stringify({ error: '无法读取状态查询。' }));
    }
  }
  return res.writeHead(404).end();
});
server.listen(port, bind, () => console.log(`Plastic memories 配置界面 http://${bind}:${server.address().port}/`));

server.on('close', () => localLlama.close());
process.on('exit', () => localLlama.close());
