import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import manifest from '../package.json' with { type: 'json' };
import { memoryKinds, memoryMetadata } from '../dsh/memory-contract.mjs';
import { normalizeScope, scopeKey } from '../dsh/scope.mjs';
import { limits, poolNamePattern, validPoolName } from './config.mjs';
import { containsToken, hiddenToken, hiddenTokenCode } from './response-safety.mjs';

const versions = ['2025-03-26', '2024-11-05'];
let protocol;
const env = process.env;
const token = env.FISH_MEMORY_TOKEN;
const writeEnabled = !/^(?:0|false|no|off)$/i.test((env.FISH_MEMORY_ALLOW_WRITE ?? '').trim());
const lockedPool = env.FISH_MEMORY_LOCK_POOL === '1' && env.FISH_MEMORY_POOL;
const historyEnabled = env.FISH_MEMORY_ALLOW_HISTORY_READ === '1';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class InvalidParams extends Error {}
class ToolError extends Error {}
function requireParam(condition, message) {
  if (!condition) throw new InvalidParams(message);
}

function serviceOrigin() {
  const value = env.FISH_MEMORY_URL ?? 'http://127.0.0.1:8787';
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\/?$/i.test(value) || !URL.canParse(value)) {
    throw new ToolError('FISH_MEMORY_URL 需要本机回环 HTTP(S) 地址，可指定端口。');
  }
  if (!token?.trim()) throw new ToolError('请设置 FISH_MEMORY_TOKEN，填入控制台中的记忆服务令牌。');
  if (env.FISH_MEMORY_POOL !== undefined && !validPoolName(env.FISH_MEMORY_POOL)) {
    throw new ToolError('FISH_MEMORY_POOL 需要有效的记忆池名。');
  }
  return new URL(value).origin;
}

const string = (description, maxLength, extra = {}) => ({ type: 'string', description, minLength: 1, maxLength, ...extra });
const choice = (description, values) => ({ type: 'string', description, enum: values });
const integer = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
const record = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, maxItems) => ({ type: 'array', items, minItems: 1, maxItems });
const scopeId = string('剧情标识', 48, { pattern: '^[a-zA-Z0-9_-]+$' });
const scopeSchema = record({ mode: choice('现实或剧情', ['real', 'roleplay']),
  worldId: scopeId, timelineId: scopeId, characterId: scopeId }, ['mode']);
const common = { pool: string('已创建的池名，省略时取默认池', 32, { pattern: poolNamePattern.source }),
  scope: { ...scopeSchema, description: '默认现实。剧情可指定世界、剧情线和角色。', default: { mode: 'real' } } };
const identifier = description => string(description + '，支持字母、数字和 _ . : @ / -', 150);
const key = identifier('记忆键');
const kind = choice('长期记忆类型', memoryKinds);
const query = string('查询文本', limits.query);
const paging = { offset: integer('起始位置', 0, 10000000), limit: integer('每页数量', 1, 100) };
const requestId = identifier('写操作标识。重试同一操作时复用，省略时自动生成。');
const revision = integer('创建时填 0 或省略。更新时必须填写经 memory_detail 核对的当前修订号。', 0, 2147483647);
const participant = choice('参与方', ['user', 'companion']);
const metadata = record({ subject: choice('记忆主体', ['user', 'companion', 'pair']),
  participants: array(participant, 2), status: choice('记忆状态', ['confirmed', 'proposed', 'completed']),
  relation: string('关系标识', 60), sourceBasis: choice('来源依据',
    ['user_statement', 'joint_agreement', 'assistant_narration', 'assistant_proposal', 'delegated_narration']) });
const quote = string('逐字出现在已保存回合中的引文', 2000);
const evidence = { description: '用户原句，或 1–4 条注明发言方的引文。须同时提供 sessionId 和 turnId。',
  oneOf: [string('用户原句', limits.turnText), array(record({
    speaker: choice('发言方', ['user', 'assistant']), quote }, ['speaker', 'quote']), 4)] };

function tool(name, description, fields, required = []) {
  return { name, description, inputSchema: record({ ...common, ...fields }, required) };
}
const catalog = [
  tool('memory_status', '查看本机服务状态、当前池和可用记忆池。', {}),
  tool('memory_recall', '按当前池和范围召回长期记忆。正文见 context，按索引核对详情用 memory_detail。', {
    query, includeDebug: { type: 'boolean', default: false, description: '仅排障时返回完整记录、证据和召回轨迹。' },
  }, ['query']),
  tool('memory_list', '分页浏览当前池和范围的长期记忆。', {
    query, kind, status: choice('筛选状态', ['active', 'all', 'deleted', 'conflicts']), ...paging }),
  tool('memory_detail', '查看指定记忆的当前内容、修订和已验证的引文。', { key, ...paging }, ['key']),
  tool('memory_page_read', '列出已生效的认识页，或按标题读取当前有效段落。', {
    action: choice('列出或读取', ['list', 'get']), title: string('读取时必填的主题标题', 80) }, ['action']),
  tool('memory_remember', '新增长期记忆，或带 expectedRevision 更新已有记忆。提供引文时由服务核对已保存回合。', {
    key, text: string('长期记忆正文', limits.fact), kind, importance: { type: 'number', minimum: 0, maximum: 1 },
    expectedRevision: revision, requestId, metadata, evidence,
    sessionId: identifier('证据的会话 ID'), turnId: identifier('证据的回合 ID') }, ['key', 'text', 'kind']),
  tool('memory_forget', '按当前修订号遗忘一条温层记忆。请先从详情确认版本。', {
    key, expectedRevision: integer('预期的当前修订号', 1, 2147483647), requestId }, ['key', 'expectedRevision']),
  tool('memory_history_search', '一般事实先用 memory_recall，正文已覆盖就直接回答，仅补查缺项。用户明确要求核对逐字原话、精确编号或旧版说法时，可直接搜索当前范围内已保存的历史原文摘要。查编号时单独传入原样编号，identifierMatch 为 exact 表示完整命中，similar 仅供参考。', {
    query, date: string('日期 YYYY-MM-DD', 10, { pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
    kind: choice('原文类型', ['turn', 'archive']), limit: integer('返回数量', 1, 30), cursor: string('下一页游标', 512) }),
];
function allowed(name) {
  if (name === 'memory_history_search') return historyEnabled;
  if (name === 'memory_remember' || name === 'memory_forget') return writeEnabled;
  return true;
}

// Validate against the schemas returned by tools/list before constructing an HTTP request.
function validate(value, schema, field) {
  const invalid = () => { throw new InvalidParams(field + ' 格式或取值无效。'); };
  if (schema.oneOf) {
    const variant = schema.oneOf.find(item => item.type === (Array.isArray(value) ? 'array' : typeof value));
    if (!variant) invalid();
    return validate(value, variant, field);
  }
  if (schema.enum && !schema.enum.includes(value)) invalid();
  switch (schema.type) {
    case 'object':
      if (!object(value) || Object.keys(value).some(k => !Object.hasOwn(schema.properties, k))) invalid();
      for (const name of schema.required) requireParam(Object.hasOwn(value, name), field + ' 缺少 ' + name);
      for (const [name, item] of Object.entries(value)) validate(item, schema.properties[name], name);
      break;
    case 'array':
      if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
      for (const item of value) validate(item, schema.items, field);
      break;
    case 'string':
      if (typeof value !== 'string' || !value.trim() || Array.from(value).length > schema.maxLength ||
          (schema.pattern && !new RegExp(schema.pattern, 'u').test(value))) invalid();
      break;
    case 'boolean':
      if (typeof value !== 'boolean') invalid();
      break;
    case 'integer':
    case 'number':
      if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value)) ||
          value < schema.minimum || value > schema.maximum) invalid();
      break;
  }
}

function client(pool, scope) {
  const origin = serviceOrigin();
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json',
    'x-fish-memory-context': JSON.stringify(scope) };
  if (pool !== undefined) headers['x-fish-memory-pool'] = pool;
  return async function request(path, { body, search = {} } = {}) {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(search).toString();
    let response, data;
    try {
      response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error',
        signal: AbortSignal.timeout(30000), body: JSON.stringify(body) });
      data = await response.json();
    } catch {
      throw new ToolError('无法读取本机记忆服务响应，请确认服务已启动、端口正确且地址未重定向。');
    }
    if (path === '/v1/context') {
      if ((!response.ok && data?.code === hiddenTokenCode) || containsToken(JSON.stringify(data), token)) {
        throw new ToolError(hiddenToken);
      }
      if (response.ok) return checkedContext(data, scope, body.view, response.headers.get('X-Fish-Memory-Context-View'));
      if (response.status !== 401) throw new ToolError('记忆服务 HTTP ' + response.status + '，未能安全取得召回结果。');
    }
    if (!response.ok) {
      if (response.status === 401) throw new ToolError('服务拒绝鉴权，请核对 FISH_MEMORY_TOKEN。');
      const message = [400, 403, 404, 409, 422].includes(response.status) && typeof data?.error === 'string'
        ? data.error : '请检查服务状态后重试。';
      throw new ToolError('记忆服务 HTTP ' + response.status + '：' + message);
    }
    return data;
  };
}

async function readPage(request, { action, title }) {
  if (action === 'list') {
    const { pages } = await request('/v1/project-page', { body: { action: 'list' } });
    return { pages: pages.filter(page => page.effective).map(({ title, rev }) => ({ title, revision: rev })) };
  }
  requireParam(title !== undefined, '读取认识页需要 title。');
  const page = await request('/v1/project-page', { body: { action: 'view', title } });
  const sections = page.sections.filter(section => section.text && !section.stale)
    .map(({ id, text, refs }) => ({ id, text, refs }));
  if (!page.revision || !['manual', 'review'].includes(page.policy) || !sections.length) {
    throw new ToolError('当前范围内没有此主题的生效认识页。');
  }
  return { title: page.title, revision: page.revision, sections };
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const sameScope = (actual, expected) => object(actual) && Object.keys(actual).length === Object.keys(expected).length
  && Object.entries(expected).every(([key, value]) => actual[key] === value);
const referenceKeys = new Set(['key', 'revision', 'kind', 'date', 'manualAction']);
function validRow(row, compact, scope) {
  if (!object(row) || !nonempty(row.key) || !Number.isSafeInteger(row.revision) || row.revision < 1
      || !memoryKinds.includes(row.kind) || !nonempty(row.date)
      || (Object.hasOwn(row, 'manualAction') && !nonempty(row.manualAction))) return false;
  if (compact) return Object.keys(row).every(key => referenceKeys.has(key));
  return typeof row.text === 'string' && (!Object.hasOwn(row, 'scope') || sameScope(row.scope, scope));
}

// Check the negotiated transport contract without projecting model fields.
function checkedContext(data, scope, view, marker) {
  const compact = view === 'compact';
  if (compact && marker !== 'compact') {
    throw new ToolError('记忆服务未确认精简视图，请先升级记忆服务或使用匹配的 T1b 适配器。');
  }
  const invalid = () => new ToolError('记忆服务返回的召回结果不完整或与请求范围、视图不符。');
  if (!object(data) || !sameScope(data.scope, scope) || typeof data.context !== 'string'
      || !['hot', 'keyword', 'hybrid'].includes(data.mode) || typeof data.reranked !== 'boolean'
      || !Array.isArray(data.topicCoverage)
      || ![data.memories, data.openThreads].every(rows => Array.isArray(rows) && rows.every(row => validRow(row, compact, scope)))) {
    throw invalid();
  }
  if (compact) {
    const fullOnly = ['trace', 'strategy', 'evidenceChars', 'historical', 'candidates', 'debug', 'diagnostics', 'text', 'evidence'];
    if (!nonempty(data.recallId) || fullOnly.some(k => Object.hasOwn(data, k))) throw invalid();
  } else if ((marker !== null && marker !== 'full') || Object.hasOwn(data, 'recallId')
      || !nonempty(data.trace?.id) || !sameScope(data.trace.scope, scope) || !Array.isArray(data.trace.candidates)
      || !nonempty(data.strategy) || !Number.isSafeInteger(data.evidenceChars)) {
    throw invalid();
  }
  return data;
}

async function runTool(name, { pool = env.FISH_MEMORY_POOL, scope, ...args }) {
  if (lockedPool && pool !== lockedPool) throw new ToolError('当前 MCP 配置已锁定默认记忆池。');
  try {
    scope = normalizeScope(scope);
    if (args.metadata) memoryMetadata(args.kind, args.metadata);
  } catch (error) { throw new InvalidParams(error.message); }
  for (const field of ['key', 'requestId', 'sessionId', 'turnId']) {
    if (args[field] !== undefined) requireParam(/^[\p{L}\p{N}_.:@/-]+$/u.test(args[field]), field + ' 含不支持的字符。');
  }
  const request = client(pool, scope);
  switch (name) {
    case 'memory_status': {
      const [status, registry] = await Promise.all([request('/v1/status'), lockedPool ? null : request('/v1/pools')]);
      return { ok: true, pool: status.companion, scope, primaryPool: lockedPool || registry.primaryPool,
        pools: lockedPool ? [lockedPool] : registry.pools.map(({ name }) => name), version: status.program.version, buildId: status.program.buildId,
        startedAt: status.startedAt, vectorState: status.vector.state, schemaVersion: status.schemaVersion };
    }
    case 'memory_recall': {
      return request('/v1/context', { body: { query: args.query, view: args.includeDebug === true ? 'full' : 'compact' } });
    }
    case 'memory_list':
      return request('/v1/memories', { search: args });
    case 'memory_detail': {
      const detail = await request('/v1/memory', { search: args });
      const versions = detail.versions.map(({ evidence, ...version }) => ({ ...version,
        evidence: evidence.filter(e => e.status === 'verified' && e.quote && (!e.sourceScope || scopeKey(e.sourceScope) === scopeKey(scope))) }));
      return { current: detail.current, versions, versionTotal: detail.versionTotal, offset: detail.offset, nextOffset: detail.nextOffset };
    }
    case 'memory_page_read':
      return readPage(request, args);
    case 'memory_remember':
    case 'memory_forget': {
      if (args.evidence !== undefined) requireParam(args.sessionId && args.turnId, '提供引文时需要 sessionId 和 turnId。');
      if (!args.evidence) requireParam(!args.sessionId && !args.turnId, '会话和回合 ID 仅用于核对引文。');
      const requestId = args.requestId ?? randomUUID();
      if (name === 'memory_remember') args.expectedRevision ??= 0;
      const path = name === 'memory_remember' ? '/v1/remember' : '/v1/forget';
      return { ...await request(path, { body: { ...args, requestId } }), requestId };
    }
    case 'memory_history_search':
      return request('/v1/history/search', { body: args });
  }
}

const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
function toolResult(data, isError = false) {
  let text = isError ? data : JSON.stringify(data);
  if (containsToken(text, token)) {
    isError = true;
    text = hiddenToken;
  }
  return { content: [{ type: 'text', text }], isError };
}

async function dispatch(message, inBatch = false) {
  const validId = id => typeof id === 'string' || Number.isSafeInteger(id);
  if (!object(message) || message.jsonrpc !== '2.0') return fail(null, -32600, '无效的 JSON-RPC 请求。');
  const { id, method, params } = message;
  if (method === undefined && validId(id) && ('result' in message || 'error' in message)) return;
  if (typeof method !== 'string' || (id !== undefined && !validId(id))) return fail(null, -32600, '无效的方法或请求 ID。');
  if (id === undefined) return; // Notifications never invoke tools or produce replies.
  try {
    requireParam(params === undefined || object(params), 'params 需要对象。');
    let result;
    switch (method) {
      case 'initialize': {
        if (inBatch) return fail(id, -32600, 'initialize 需要单独发送。');
        requireParam(typeof params?.protocolVersion === 'string' && params.protocolVersion.length, '需要 protocolVersion。');
        protocol = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
        result = { protocolVersion: protocol, capabilities: { tools: {} },
          serverInfo: { name: 'plastic-memories', version: manifest.version } };
        break;
      }
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: catalog.filter(tool => allowed(tool.name)) }; break;
      case 'tools/call': {
        const tool = catalog.find(tool => tool.name === params?.name);
        requireParam(tool, '未知工具，需要 tools/list 中的名称。');
        if (!allowed(tool.name)) throw new ToolError('当前 MCP 权限已禁用此工具。');
        const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
        validate(args, tool.inputSchema, 'arguments');
        result = toolResult(await runTool(tool.name, args));
        break;
      }
      default: return fail(id, -32601, '未知方法。');
    }
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    if (error instanceof InvalidParams) return fail(id, -32602, error.message);
    return { jsonrpc: '2.0', id, result: toolResult(error instanceof ToolError ? error.message : '记忆服务返回了意外结果。', true) };
  }
}

async function lineResponse(line) {
  let message;
  try { message = JSON.parse(line); } catch { return fail(null, -32700, '无法解析 JSON。'); }
  if (!Array.isArray(message)) return dispatch(message);
  if (!message.length || protocol === '2024-11-05') return fail(null, -32600, '当前请求不支持此批次。');
  const replies = [];
  for (const item of message) {
    const reply = await dispatch(item, true);
    if (reply) replies.push(reply);
  }
  return replies.length ? replies : undefined;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const reply = await lineResponse(line);
  if (reply && !process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain');
}
