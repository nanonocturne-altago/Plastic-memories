import assert from 'node:assert/strict';
import manifest from '../package.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startMemory, tempDir, token } from './helpers.mjs';

const script = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
const init = version => ({ protocolVersion: version, clientInfo: { name: 'test', version: '1' }, capabilities: {} });
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const baseNames = ['memory_status', 'memory_recall', 'memory_list', 'memory_detail', 'memory_page_read', 'memory_remember', 'memory_forget'];

function pipe(t, base, env = {}) {
  const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH,
    FISH_MEMORY_TOKEN: token, FISH_MEMORY_URL: base, ...env } });
  const closed = once(child, 'close');
  const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '', sequence = 0;
  child.stderr.on('data', part => { stderr += part; });
  function send(value) { child.stdin.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n'); }
  async function read() {
    const { value, done } = await stdout.next();
    assert.equal(done, false, stderr);
    const reply = JSON.parse(value);
    for (const item of Array.isArray(reply) ? reply : [reply]) assert.equal(item.jsonrpc, '2.0');
    return reply;
  }
  async function request(method, params) {
    send(rpc(++sequence, method, params));
    const reply = await read();
    assert.equal(reply.id, sequence);
    return reply;
  }
  const call = (name, args = {}) => request('tools/call', { name, arguments: args });
  async function ok(name, args) {
    const reply = await call(name, args);
    assert.equal(reply.result?.isError, false, JSON.stringify(reply));
    const text = reply.result.content[0].text;
    const value = JSON.parse(text);
    assert.equal(text, JSON.stringify(value), name + ' 应返回紧凑 JSON');
    return value;
  }
  async function denied(name, args) {
    const reply = await call(name, args);
    assert.equal(reply.result?.isError, true, JSON.stringify(reply));
    return reply.result.content[0].text;
  }
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert((await stdout.next()).done, 'stdout 出现多余消息');
    assert(!stderr.includes(env.FISH_MEMORY_TOKEN || token));
  });
  return { request, call, ok, denied, read, send };
}

test('stdio 握手、通知静默、批次、解析失败和协议版本协商', { timeout: 15000 }, async t => {
  const mcp = pipe(t, 'http://127.0.0.1:1');
  const { result } = await mcp.request('initialize', init('2025-03-26'));
  assert.deepEqual(result, { protocolVersion: '2025-03-26', capabilities: { tools: {} },
    serverInfo: { name: 'plastic-memories', version: manifest.version } });
  mcp.send(rpc(undefined, 'notifications/initialized'));
  assert.deepEqual((await mcp.request('ping')).result, {});
  const { tools } = (await mcp.request('tools/list')).result;
  assert.deepEqual(tools.map(x => x.name), baseNames);
  assert(tools.every(x => x.inputSchema.properties.scope && x.inputSchema.properties.pool));
  const recall = tools.find(x => x.name === 'memory_recall').inputSchema;
  assert.deepEqual(recall.required, ['query']);
  assert.equal(recall.properties.includeDebug.type, 'boolean');
  assert.equal(recall.properties.includeDebug.default, false);
  mcp.send('{'); assert.equal((await mcp.read()).error.code, -32700);
  mcp.send('null'); assert.equal((await mcp.read()).error.code, -32600);
  mcp.send([]); assert.equal((await mcp.read()).error.code, -32600);
  assert.equal((await mcp.request('unknown')).error.code, -32601);
  mcp.send([rpc(undefined, 'notifications/initialized')]);
  mcp.send([rpc('x', 'ping'), rpc(undefined, 'notifications/cancelled'), rpc(0, 'unknown'), rpc(7, 'initialize', init('2025-03-26'))]);
  const replies = await mcp.read();
  assert.deepEqual(replies.map(x => x.id), ['x', 0, 7]);
  assert.deepEqual(replies.map(x => x.error?.code), [undefined, -32601, -32600]);
  for (const [version, expected] of [['2024-11-05', '2024-11-05'], ['2099-01-01', '2025-03-26']]) {
    const other = pipe(t, 'http://localhost:1');
    assert.equal((await other.request('initialize', init(version))).result.protocolVersion, expected);
    assert.deepEqual((await other.request('ping')).result, {});
  }
});

test('召回只请求一次，默认保留正文、依据索引和指引，调试模式兼容原始结果', async t => {
  const scope = { mode: 'roleplay', worldId: 'garden', timelineId: 'one' };
  const query = '桥头的安排';
  const fact = { key: 'trip', revision: 3, kind: 'event', date: '2026-06-01', manualAction: 'manual_correct' };
  const task = { key: 'todo', revision: 1, kind: 'open_thread', date: '2026-06-02' };
  const fields = { scope, mode: 'hybrid', reranked: false, context: '已更正  “集合点”\n第二行🌿',
    lookupStatus: 'partial_complete', missingTopics: ['车次'], topicCoverage: [{ topic: '车次', status: 'history_disabled' }],
    decisionGuidance: '仅答现行值', decisionAnswer: { current: '待定' }, timelineGuidance: '先后顺序',
    currentAnswerKeys: [fact.key], projectPages: [{ title: '青屿' }] };
  const raw = { ...fields, strategy:'conservative_hybrid', evidenceChars:240,
    trace: { id: 'r1', scope, candidates: [{ key: 'never-return' }] }, futureDiagnostic: 'internal',
    memories: [{ ...fact, text: '详细记忆', evidence: [{ quote: '原始引文' }] }],
    openThreads: [{ ...task, text: '详细待办', evidence: [{ quote: '另一条引文' }] }] };
  const compact = { ...fields, recallId:'r1', memories:[fact], openThreads:[task], newGuidance:'new' };
  let serve = (body,res) => {
    if (body.view === 'full') return raw;
    res.setHeader('X-Fish-Memory-Context-View','compact');
    return compact;
  };
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push({ path: req.url, method: req.method, pool: req.headers['x-fish-memory-pool'],
      scope: JSON.parse(req.headers['x-fish-memory-context']), body: JSON.parse(body) });
    res.end(JSON.stringify(serve(JSON.parse(body),res)));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const mcp = pipe(t, 'http://127.0.0.1:' + server.address().port);
  const args = { pool: 'other', scope, query };
  for (const includeDebug of [null, 'true', 'false', 1, 0, {}, []]) {
    assert.equal((await mcp.call('memory_recall', { ...args, includeDebug })).error.code, -32602);
  }
  for (const extra of [{view:'full'}, {view:'compact'}, {includeArchive:true}, {allowHistoryEvidence:true},
    {decisionOnlyFor:'other'}, {scope:{mode:'legacy'}}]) {
    assert.equal((await mcp.call('memory_recall', { ...args, ...extra })).error.code, -32602);
  }
  assert.equal(requests.length, 0);
  for (const extra of [{}, { includeDebug: false }, { includeDebug: true }]) {
    const value = await mcp.ok('memory_recall', { ...args, ...extra });
    const view = extra.includeDebug ? 'full' : 'compact';
    assert.deepEqual(value, extra.includeDebug ? raw : compact);
    assert.deepEqual(requests.splice(0), [{ path: '/v1/context', method: 'POST', pool: 'other', scope, body: { query, view } }]);
  }
  for (const mark of [null,'full','Compact','compact, full']) {
    serve=(_,res)=>{
      if (mark) res.setHeader('X-Fish-Memory-Context-View',mark);
      return mark ? compact : raw;
    };
    const denial = await mcp.denied('memory_recall',args);
    assert.match(denial,/升级.*T1b/u);
    assert.doesNotMatch(denial,/never-return|internal|详细记忆/);
    assert.equal(requests.splice(0).length,1);
  }
  const mismatch = { ...scope, characterId:'someone' };
  for (const change of [{context:undefined},{mode:undefined},{reranked:null},{scope:mismatch},{scope:{mode:'real'}},
    {topicCoverage:null},{recallId:' '},{recallId:1},{trace:raw.trace},{candidates:[]},{strategy:'internal'},
    {historical:[]},{evidenceChars:1},{debug:{note:'internal'}},{text:'internal'},{evidence:[]},{memories:null},{openThreads:[null]},
    {memories:[{...fact,text:'详细记忆'}]},{openThreads:[{...task,evidence:[]}]},
    {memories:[{...fact,other:1}]},{memories:[{ ...fact,revision:0 }]},{openThreads:[{...task,key:''}]}]) {
    serve=(_,res)=>{
      res.setHeader('X-Fish-Memory-Context-View','compact');
      return {...compact,...change};
    };
    const denial = await mcp.denied('memory_recall',args);
    assert.match(denial,/不完整/u);
    assert.doesNotMatch(denial,/never-return|internal|详细记忆/);
    assert.equal(requests.splice(0).length,1);
  }
  for (const invalid of [compact,{...raw,scope:mismatch},{...raw,trace:{...raw.trace,scope:mismatch}},
    {...raw,memories:[{...raw.memories[0],scope:mismatch}]},
    {...raw,trace:null},{...raw,memories:[fact]}]) {
    serve=()=>invalid;
    assert.match(await mcp.denied('memory_recall',{...args,includeDebug:true}),/不完整/u);
    assert.equal(requests.splice(0).length,1);
  }
  serve=()=>raw;
  assert.deepEqual(await mcp.ok('memory_recall',{...args,includeDebug:true}),raw);
  raw.trace.candidates[0].note = token;
  assert.match(await mcp.denied('memory_recall', args), /已隐藏/u);
  assert.match(await mcp.denied('memory_recall', {...args,includeDebug:true}), /已隐藏/u);
  serve=(_,res)=>{ res.statusCode=400;return {error:'internal diagnostic never-return'}; };
  assert.doesNotMatch(await mcp.denied('memory_recall',args),/never-return|internal/);
});

test('compact 在完整结果中检查仅见于 trace.query 的令牌，成功及失败响应继续遮蔽',async t=>{
  const secret='synthetic-"quoted\\token-123456789';
  const service=await startMemory(t,await tempDir(),{FISH_MEMORY_TOKEN:secret});
  const mcp=pipe(t,service.base,{FISH_MEMORY_TOKEN:secret});
  const headers={authorization:'Bearer '+secret};
  const query='test '+secret;
  const result=await service.call('/v1/context',{query},{headers});
  assert.equal(result.status,200);
  assert.equal(result.body.trace.query,query);
  assert(!result.body.context.includes(secret));
  const hidden=await service.call('/v1/context',{query,view:'compact'},{headers});
  assert.equal(hidden.status,422);
  assert.equal(hidden.body.code,'context_token_hidden');
  assert(!JSON.stringify(hidden.body).includes('synthetic-'));
  for (const includeDebug of [false,true]) {
    const message=await mcp.denied('memory_recall',{query,includeDebug});
    assert.equal(message,'服务响应包含鉴权信息，已隐藏。');
  }
  assert(!service.log().includes('synthetic-'));
  const server=createServer((req,res)=>{
    req.resume();
    res.writeHead(400).end(JSON.stringify({error:'reject '+JSON.stringify(secret).slice(1,-1)}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const faulty=pipe(t,'http://127.0.0.1:'+server.address().port,{FISH_MEMORY_TOKEN:secret});
  for(const [name,args] of [['memory_list',{}],['memory_recall',{query:'safe'}]]) {
    assert.equal(await faulty.denied(name,args),'服务响应包含鉴权信息，已隐藏。');
  }
});

test('真实服务中的池、剧情、按池词表、修订和带版本遗忘', { timeout: 25000 }, async t => {
  const service = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'fish,other' });
  const mcp = pipe(t, service.base, { FISH_MEMORY_POOL: 'fish' });
  const query = '岚溪春游，最后落脚的地儿叫什么？';
  const key = 'inn', text = '岚溪春游的住宿地点已改订苔纹旅舍。';
  const args = { key, text, kind: 'fact', expectedRevision: 0, requestId: 'seed' };
  const scope = { mode: 'roleplay', worldId: 'garden', timelineId: 'one', characterId: 'fox' };
  const status = await mcp.ok('memory_status');
  assert.equal(status.pool, 'fish'); assert.deepEqual(status.pools, ['fish', 'other']);
  const created = await mcp.ok('memory_remember', args);
  assert.equal(created.revision, 1); assert.deepEqual(await mcp.ok('memory_remember', args), created);
  await mcp.ok('memory_remember', { key: 'meet', text: '岚溪春游的集合地点现已撤回。', kind: 'fact' });
  const other = await mcp.ok('memory_remember', { ...args, pool: 'other', text: '西岸池的住宿地点是木屋。' });
  assert(other.changed);
  const story = await mcp.ok('memory_remember', { ...args, scope, text: '剧情住宿地点是石塔。' });
  assert(story.changed);
  assert.equal((await mcp.ok('memory_detail', { key, pool: 'other' })).current.text, '西岸池的住宿地点是木屋。');
  assert.equal((await mcp.ok('memory_detail', { key, scope })).current.text, '剧情住宿地点是石塔。');
  assert.equal((await mcp.ok('memory_list', { scope: { ...scope, characterId: 'owl' } })).total, 0);
  const before = await mcp.ok('memory_recall', { query, includeDebug: true });
  const headers = { 'x-fish-memory-pool': 'fish' };
  const lex = body => service.call('/v1/query-lexicon', body, { headers });
  assert.equal((await lex({ action: 'stage', expectedConfigRev: 0,
    text: await readFile(new URL('../config/travel.example.json', import.meta.url), 'utf8') })).status, 200);
  assert.equal((await lex({ action: 'activate', expectedConfigRev: 1 })).status, 200);
  const hit = await mcp.ok('memory_recall', { query, includeDebug: true });
  assert.equal(before.trace.lexicon, undefined);
  assert.deepEqual(hit.trace.lexicon.addedTerms, ['住宿地点']);
  assert.deepEqual(hit.memories.map(m => m.key), [key]); assert.match(hit.context, /苔纹旅舍/u);
  assert.deepEqual((await service.call('/v1/recalls')).body.traces[0].lexicon, hit.trace.lexicon);
  const compact = await mcp.ok('memory_recall', { query });
  assert.equal(compact.context, hit.context);
  assert.equal(compact.trace, undefined);
  assert.deepEqual(compact.memories, [{ key, revision: 1, kind: 'fact', date: hit.memories[0].date }]);
  const saved = (await service.call('/v1/recalls')).body.traces.find(entry => entry.id === compact.recallId);
  assert.deepEqual(saved.lexicon, hit.trace.lexicon);
  const basis = await service.call('/v1/recalls/basis?traceId=' + compact.recallId + '&key=' + key);
  assert.equal(basis.status, 200);
  const otherHit = await mcp.ok('memory_recall', { pool: 'other', query, includeDebug: true });
  assert.equal(otherHit.trace.lexicon, undefined); assert(!JSON.stringify(otherHit).includes('苔纹旅舍'));
  const storyHit = await mcp.ok('memory_recall', { scope, query: '剧情住宿地点' });
  assert.deepEqual(storyHit.scope, scope);
  assert.match(storyHit.context, /石塔/u);
  assert(!JSON.stringify(storyHit).includes('苔纹旅舍'));
  assert.equal((await mcp.ok('memory_list', { query: '苔纹', kind: 'fact', status: 'active', offset: 0, limit: 1 })).items[0].key, key);
  const update = await mcp.ok('memory_remember', { key, kind: 'fact', text: '住宿地点改为山间小屋。', expectedRevision: 1 });
  assert.equal(update.revision, 2); assert(update.requestId);
  const detail = await mcp.ok('memory_detail', { key });
  assert.equal(detail.versions.length, 2); assert.deepEqual(detail.versions[0].evidence, []);
  assert.match(await mcp.denied('memory_remember', { key, kind: 'fact', text: '住宿地点又改了。' }), /409/);
  assert.equal((await mcp.call('memory_forget', { key })).error.code, -32602);
  assert.match(await mcp.denied('memory_forget', { key, expectedRevision: 1 }), /409/);
  const forget = { key, expectedRevision: 2, requestId: 'forget-inn' };
  const receipt = await mcp.ok('memory_forget', forget);
  assert(receipt.changed); assert.deepEqual(await mcp.ok('memory_forget', forget), receipt);
  assert.equal((await mcp.ok('memory_list', { query: key })).total, 0);
  assert.equal((await mcp.ok('memory_list', { query: key, status: 'deleted' })).total, 1);
  assert.equal((await mcp.ok('memory_detail', { key, pool: 'other' })).current.deleted, false);
});

test('引文仅来自同范围的已保存回合，历史查询需显式启用', { timeout: 15000 }, async t => {
  const service = await startMemory(t, await tempDir());
  const mcp = pipe(t, service.base);
  const scope = { mode: 'roleplay', worldId: 'north', timelineId: 'main' };
  const text = '我最喜欢绿色信封。', sessionId = 's', turnId = 't', marker = '回合独有的九色风筝';
  assert.equal((await service.call('/v1/turns', { sessionId, turnId, user: text, assistant: marker })).status, 200);
  const args = { sessionId, turnId, key: 'envelope', text, kind: 'preference', evidence: [{ speaker: 'user', quote: text }] };
  assert.match(await mcp.denied('memory_remember', { ...args, scope }), /400/);
  assert.match(await mcp.denied('memory_remember', { ...args, turnId: 'absent' }), /400/);
  assert.match(await mcp.denied('memory_remember', { ...args, evidence: [{ speaker: 'assistant', quote: text }] }), /400/);
  assert.equal((await mcp.call('memory_remember', { ...args, sessionId: undefined })).error.code, -32602);
  await mcp.ok('memory_remember', args);
  const detail = await mcp.ok('memory_detail', { key: args.key });
  assert.deepEqual(detail.versions[0].evidence.map(e => [e.speaker, e.quote, e.status]), [['user', text, 'verified']]);
  const recall = await mcp.ok('memory_recall', { query: marker });
  assert(!recall.context.includes(marker));
  assert.equal(recall.historyEvidence, undefined); assert.equal(recall.historical, undefined);
  assert.deepEqual(recall.memories, []); assert.deepEqual(recall.openThreads, []);
  assert(recall.recallId);
  const debug = await mcp.ok('memory_recall', { query: marker, includeDebug: true });
  assert.equal(debug.context, recall.context); assert.equal(debug.historyEvidence, undefined);
  assert.equal(debug.historical, undefined);
  assert(Array.isArray(debug.trace.candidates));
  const compact = await mcp.ok('memory_recall', { query: '绿色信封' });
  assert.equal(compact.memories[0].key, args.key);
  assert.equal(compact.memories[0].revision, detail.current.revision);
  assert(!('evidence' in compact.memories[0]));
  assert(!('text' in compact.memories[0]));
  const closed = (await mcp.request('tools/list')).result.tools;
  assert(!closed.some(x => x.name === 'memory_history_search'));
  assert.match(await mcp.denied('memory_history_search', { query: marker }), /禁用/u);
  const history = pipe(t, service.base, { FISH_MEMORY_ALLOW_HISTORY_READ: '1' });
  const tools = (await history.request('tools/list')).result.tools;
  const { description, inputSchema } = tools.find(x => x.name === 'memory_history_search');
  assert.match(description, /先用 memory_recall.*直接回答.*仅补查缺项/u);
  assert.match(description, /逐字原话.*精确编号.*旧版说法.*可直接搜索.*摘要/u);
  assert.match(description, /identifierMatch.*exact.*similar.*参考/u);
  const { pool, scope: scopeField, query } = tools.find(x => x.name === 'memory_recall').inputSchema.properties;
  assert.deepEqual(inputSchema, {
    type: 'object', required: [], additionalProperties: false,
    properties: {
      pool, scope: scopeField, query,
      date: { type: 'string', description: '日期 YYYY-MM-DD', minLength: 1, maxLength: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      kind: { type: 'string', description: '原文类型', enum: ['turn', 'archive'] },
      limit: { type: 'integer', description: '返回数量', minimum: 1, maximum: 30 },
      cursor: { type: 'string', description: '下一页游标', minLength: 1, maxLength: 512 },
    },
  });
  assert((await history.ok('memory_history_search', { query: marker })).hits.some(hit => hit.excerpt.includes(marker)));
  assert.deepEqual((await history.ok('memory_history_search', { query: marker, scope })).hits, []);
  for (const [turnId, user] of [['original', '编号 atlas-42'], ['similar', '编号 atlas_42']]) {
    assert.equal((await service.call('/v1/turns', { sessionId, turnId, user, assistant: '收到' })).status, 200);
  }
  const lookup = { query: 'atlas-42', limit: 1, kind: 'turn' };
  assert.match(await mcp.denied('memory_history_search', lookup), /禁用/u);
  const first = await history.ok('memory_history_search', lookup);
  assert.equal(first.hits[0].turnId, 'original');
  assert.equal(first.hits[0].identifierMatch, 'exact');
  const next = await history.ok('memory_history_search', { ...lookup, cursor: first.nextCursor });
  assert.equal(next.hits[0].identifierMatch, 'similar');
  assert.equal(next.nextCursor, null);
});

test('认识页仅返回生效段落，草稿、失效引用、撤权和其他池均不可见', { timeout: 15000 }, async t => {
  const service = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'fish,other' });
  const mcp = pipe(t, service.base), title = '青屿', key = 'author';
  await mcp.ok('memory_remember', { key, text: '《青屿》的署名是青栀。', kind: 'fact' });
  const page = async (action, args = {}) => {
    const response = await service.call('/v1/project-page', { title, action, ...args });
    assert.equal(response.status, 200, JSON.stringify(response.body)); return response.body;
  };
  const heartbeat = async () => (await service.call('/v1/dsh-status', { instanceId: 'worker',
    sessions: [{ id: 's', binding: 'ready', extraction: 'off' }],
    pageRoutes: [{ provider: 'local', model: 'draft-model', scope: { mode: 'real' } }] })).body;
  await heartbeat();
  const route = (await page('view')).routes[0].id;
  let current = await page('authorize', { policy: 'review', route, revision: 0, epoch: 0 });
  const stamp = () => ({ revision: current.revision, epoch: current.epoch });
  await page('generate', { ...stamp(), route });
  const task = (await heartbeat()).pageTask;
  await page('workerResult', { instanceId: 'worker', jobId: task.id,
    output: { sections: [{ id: 'overview', text: '未批准的草稿', sources: [key] }] } });
  assert.equal((await page('view')).draft.sections[0].text, '未批准的草稿');
  const list = () => mcp.ok('memory_page_read', { action: 'list' });
  const get = { action: 'get', title };
  assert.deepEqual(await list(), { pages: [] }); await mcp.denied('memory_page_read', get);
  current = await page('save', { ...stamp(), sections: [{ id: 'decisions', text: '已确认署名。', locked: false, refs: [{ key, revision: 1 }] }] });
  assert.deepEqual(await list(), { pages: [{ title, revision: 1 }] });
  const recallPage = () => mcp.ok('memory_recall', { query: '查看《青屿》的认识页' });
  const saved = await recallPage();
  assert.equal(saved.projectPages[0].text, '已确认署名。');
  assert.deepEqual(saved.projectPages[0].refs, [{ key, revision: 1 }]);
  assert.doesNotMatch(JSON.stringify(saved), /未批准的草稿/);
  assert.deepEqual(await mcp.ok('memory_page_read', get), { title, revision: 1, sections: [
    { id: 'decisions', text: '已确认署名。', refs: [{ key, revision: 1 }] }] });
  await mcp.denied('memory_page_read', { ...get, pool: 'other' });
  await mcp.denied('memory_page_read', { ...get, scope: { mode: 'roleplay' } });
  await mcp.ok('memory_forget', { key, expectedRevision: 1 });
  assert.equal((await recallPage()).projectPages, undefined);
  assert.deepEqual(await list(), { pages: [] }); await mcp.denied('memory_page_read', get);
  current = await page('save', { ...stamp(), sections: [{ id: 'decisions', text: '另行确认。', locked: false, refs: [] }] });
  await page('authorize', { ...stamp(), policy: 'off' });
  await mcp.denied('memory_page_read', get); assert.deepEqual(await list(), { pages: [] });
});

test('只读权限、参数白名单、回环限定、鉴权和网络错误', { timeout: 25000 }, async t => {
  const service = await startMemory(t, await tempDir());
  const mcp = pipe(t, service.base, { FISH_MEMORY_ALLOW_WRITE: '0', FISH_MEMORY_ALLOW_HISTORY_READ: 'true' });
  assert.deepEqual((await mcp.request('tools/list')).result.tools.map(x => x.name), baseNames.slice(0, 5));
  for (const name of ['memory_remember', 'memory_forget', 'memory_history_search']) assert.match(await mcp.denied(name), /禁用/);
  for (const name of ['memory_backup', 'memory_query_lexicon', 'memory_page_approve', 'memory_env', 'memory_history_expand']) {
    assert.equal((await mcp.call(name)).error.code, -32602);
  }
  for (const args of [{ action: 'accept' }, { action: 'get' }, { action: 'list', pool: '../fish' },
    { action: 'list', scope: { mode: 'legacy' } }, { action: 'list', scope: { mode: 'real', characterId: 'fox' } }]) {
    assert.equal((await mcp.call('memory_page_read', args)).error.code, -32602);
  }
  assert.equal((await mcp.call('memory_detail', { key: '非法 空格' })).error.code, -32602);
  for (const extras of [{ allowHistoryEvidence: true }, { includeArchive: true }, { path: '/v1/backup' }]) {
    assert.equal((await mcp.call('memory_recall', { query: '风筝', ...extras })).error.code, -32602);
  }
  for (const url of ['https://example.invalid', 'http://127.0.0.1@localhost', service.base + '?q=1', service.base + '#f']) {
    const invalid = pipe(t, url);
    assert.match(await invalid.denied('memory_status'), /回环/u);
  }
  const wrong = 'wrong-test-token-for-memory-service';
  const bad = pipe(t, service.base, { FISH_MEMORY_TOKEN: wrong });
  const error = await bad.denied('memory_status');
  assert.match(error, /鉴权/u); assert(!error.includes(wrong)); assert(!error.includes(token));
  const missing = pipe(t, service.base, { FISH_MEMORY_TOKEN: '' });
  assert.match(await missing.denied('memory_status'), /FISH_MEMORY_TOKEN/u);
  const badPool = pipe(t, service.base, { FISH_MEMORY_POOL: 'Bad' });
  assert.match(await badPool.denied('memory_status'), /FISH_MEMORY_POOL/u);
  const offline = pipe(t, 'http://[::1]:1');
  assert.match(await offline.denied('memory_list'), /响应/u);
  assert.deepEqual((await offline.request('ping')).result, {});
});

test('本机服务的重定向不会被跟随，回显令牌的响应被隐藏', { timeout: 15000 }, async t => {
  let redirects = 0;
  const server = createServer((req, res) => {
    if (req.url.startsWith('/v1/memories')) return res.writeHead(307, { location: '/redirected' }).end();
    if (req.url === '/redirected') redirects++;
    if (req.url === '/v1/context') return res.end(JSON.stringify({ text: token }));
    res.writeHead(400).end(JSON.stringify({ error: token }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const mcp = pipe(t, 'http://127.0.0.1:' + server.address().port);
  assert.match(await mcp.denied('memory_list'), /重定向/u); assert.equal(redirects, 0);
  for (const [name, args] of [['memory_recall', { query: 'a' }], ['memory_recall', { query: 'a', includeDebug: true }],
    ['memory_detail', { key: 'a' }]]) {
    const text = await mcp.denied(name, args); assert(!text.includes(token)); assert.match(text, /隐藏/u);
  }
  assert.deepEqual((await mcp.request('ping')).result, {});
});

test('只读开关接受常见布尔拼写，锁池覆盖读写和状态枚举', async t => {
  const service = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'other' });
  for (const flag of [' False ', 'nO', ' oFF ']) {
    const readonly = pipe(t, service.base, { FISH_MEMORY_ALLOW_WRITE: flag });
    assert.deepEqual((await readonly.request('tools/list')).result.tools.map(x => x.name), baseNames.slice(0, 5));
    assert.match(await readonly.denied('memory_remember'), /禁用/);
  }
  const locked = pipe(t, service.base, { FISH_MEMORY_POOL: 'other', FISH_MEMORY_LOCK_POOL: '1' });
  const status = await locked.ok('memory_status');
  assert.equal(status.pool, 'other'); assert.deepEqual(status.pools, ['other']);
  assert(!JSON.stringify(status).includes('"fish"'));
  await locked.ok('memory_list', { pool: 'other' });
  assert.match(await locked.denied('memory_recall', { pool: 'fish', query: '样例', includeDebug: true }), /锁定/);
  for (const [name, args] of [['memory_list', {}], ['memory_remember', { key: 'fact.sample', text: '样例', kind: 'fact' }]]) {
    assert.match(await locked.denied(name, { pool: 'fish', ...args }), /锁定/);
  }
  const unlocked = pipe(t, service.base, { FISH_MEMORY_LOCK_POOL: '1' });
  assert.equal((await unlocked.ok('memory_status', { pool: 'other' })).pool, 'other');
});
