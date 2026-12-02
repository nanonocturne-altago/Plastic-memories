import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { startTestQdrant, waitForProcessCleanup } from './helpers.mjs';

assert(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER, '设置 FISH_MEMORY_TEST_STAGE_ADAPTER 为 Stage app/chat/deepseek.mjs 路径');
const { createDeepSeekProvider } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER).href);
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'fish-memory-stage-'));
const home = join(scratch, 'dsh-home');
const host = process.env.FISH_MEMORY_TEST_DSH_HOST || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const cliScript = process.env.FISH_MEMORY_TEST_DSH_SCRIPT;
const packageFile = process.env.FISH_MEMORY_TEST_DSH_PACKAGE;
const exec = promisify(execFile);
const fakeToken = 'test-only-fish-memory-token-26';
const capture = [];
let mode = 'setup';
let msgId = 0;
let originalId;

const provider = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') return res.writeHead(404).end('unexpected');
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url.endsWith('/embeddings')) {
      // The fixture must distinguish an unrelated real fact from a fictional fact.
      const vector = /青铜唱片|唱针/u.test(body.input) ? [1, 0, 0]
        : /披风/u.test(body.input) ? [0, 1, 0] : [0, 0, 1];
      return res.end(JSON.stringify({ data: [{ embedding: vector }] }));
    }
    if (!req.url.endsWith('/messages')) return res.writeHead(404).end('unexpected');
    const review = JSON.stringify(body.system || '').includes('写前核对员');
    const auxiliary = review || JSON.stringify(body.system || '').includes('长期记忆提取器');
    capture.push({ mode, route: req.url, body, auxiliary });
    const message = { type: 'message', id: 'msg_stage_' + ++msgId, role: 'assistant',
      model: body.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 50, output_tokens: 0 } };
    const callId = 'toolu_stage_' + mode;
    const toolName = { write: 'fish_remember', history: 'fish_search_history', expand: 'fish_expand' }[mode];
    const tool = !auxiliary && toolName && !JSON.stringify(body.messages).includes(callId)
      && body.tools?.some(value => value.name === toolName);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    event('message_start', { message });
    if (tool) {
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: callId, name: toolName, input: {} } });
      const input = mode === 'write' ? { key: 'food.yogurt', text: '我喜欢草莓酸奶', kind: 'preference' }
        : mode === 'history' ? { query: '天文馆' } : { documentId: originalId, maxChars: 2500 };
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta',
        partial_json: JSON.stringify(input) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      const text = review ? JSON.stringify({ approved: JSON.parse(body.messages[0].content[0].text).candidates.map((_, i) => i), progress: null, meeting: null }) : !auxiliary ? (mode === 'roleplay' ? 'ACP 测试固定回复：我把蓝色披风披在你肩上。' : 'ACP 测试固定回复') : JSON.stringify({
        memory: mode === 'roleplay' ? [{ key: 'event.cloak', text: '助手把蓝色披风披在用户角色肩上', kind: 'event', evidence: [{ speaker: 'assistant', quote: '我把蓝色披风披在你肩上' }] }]
          : mode === 'conflict' ? [{ key: 'food.yogurt', text: '用户现在更喜欢蓝莓酸奶', kind: 'preference', evidence: '现在更喜欢蓝莓酸奶' }]
          : JSON.stringify(body.messages).includes('我养了一只名叫海苔的黑猫') ? [
          { key: 'pet.cat', text: '用户养了一只名叫海苔的黑猫', evidence: '我养了一只名叫海苔的黑猫', kind: 'fact' },
          { key: 'pet.fake', text: '海苔住在月球', evidence: '住在月球', kind: 'fact' },
        ] : [],
      });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
    event('message_stop', {});
    res.end();
  } catch (error) {
    console.error(error);
    res.destroy();
  }
});

const memoryDir = await mkdtemp(join(scratch, 'stage-e2e-memory-'));
const stageDir = await mkdtemp(join(scratch, 'stage-acp-'));
const cleanup = [];
let qdrant;
try {
  if (process.env.FISH_MEMORY_TEST_QDRANT_BIN) {
    qdrant = await startTestQdrant({ after: stop => cleanup.push(stop) }, join(scratch, 'qdrant'));
  }
} catch (error) {
  await Promise.all(cleanup.map(stop => stop()));
  await rm(scratch, { recursive: true, force: true, maxRetries: 8 });
  throw error;
}
await writeFile(join(memoryDir, 'identity.md'), 'ACP fixture 身份 {{literal}}');
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const endpoint = 'http://127.0.0.1:' + provider.address().port;
const portHolder = createServer();
portHolder.listen(0, '127.0.0.1');
await once(portHolder, 'listening');
const memoryPort = portHolder.address().port;
await new Promise(resolve => portHolder.close(resolve));

const service = spawn(process.execPath, [join(root, 'src/server.mjs')], { env: {
  PATH: process.env.PATH, FISH_MEMORY_TOKEN: fakeToken, FISH_MEMORY_DATA_DIR: memoryDir, FISH_MEMORY_PORT: String(memoryPort),
  ...(qdrant ? { FISH_MEMORY_QDRANT_URL: qdrant, FISH_MEMORY_EMBED_URL: endpoint + '/v1',
    FISH_MEMORY_EMBED_MODEL: 'fixture-stage', FISH_MEMORY_EMBED_DIM: '3' } : {}),
  ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
}, stdio: ['ignore', 'ignore', 'inherit'] });
const stopService = waitForProcessCleanup(service);
const memory = 'http://127.0.0.1:' + memoryPort;
const query = async (path, data, scope) => {
  const resp = await fetch(memory + path, { method: data ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + fakeToken,
      ...(scope ? { 'x-fish-memory-context': JSON.stringify(scope) } : {}) },
    body: data ? JSON.stringify(data) : undefined });
  return { status: resp.status, payload: await resp.json() };
};
Object.assign(process.env, { DSH_HOME: home, DEEPSEEK_BASE_URL: endpoint,
  DEEPSEEK_API_KEY: 'local-fixture-deepseek-key', DO_NOT_TRACK: '1',
  STAGE_DSH_PATH: host,
  ...(cliScript ? { STAGE_DSH_SCRIPT: cliScript } : {}),
  FISH_MEMORY_DSH_CONFIG: join(home, 'fish-buddy-memory.json'),
});
const config = join(home, 'fish-buddy-memory.json');
function serviceConfig(sessionIds) {
  return writeFile(config, JSON.stringify({ serviceUrl: memory, token: fakeToken, sessionIds, captureTurns: true, allowHistoryRead: true }));
}
function stage() { return createDeepSeekProvider({ directory: stageDir, onChange: () => {} }); }
let app;
async function reply(session, text) {
  let visible = '';
  const result = await session.reply(text, {
    signal: AbortSignal.timeout(18000),
    onText(chunk) { visible += chunk; },
  });
  assert.equal(result.status, 'completed');
  assert.match(visible, /ACP 测试固定回复/);
}

try {
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    try { ready = (await fetch(memory + '/healthz')).ok; if (ready) break; } catch {}
    await setTimeout(100);
  }
  assert(ready);
  const profile = join(home, 'profiles', 'acp');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-acp', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } } }));
  await writeFile(join(profile, 'cordis.yml'), '[]\n');
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n');
  const plugin = packageFile ? resolve(packageFile) : 'link:' + join(root, 'dsh');
  await exec(host, [...(cliScript ? [cliScript] : []), 'plugin', '--profile', 'acp', 'add', plugin], {
    cwd: scratch, env: process.env, timeout: 60000, maxBuffer: 1024 * 1024,
  });
  await serviceConfig(['session-fixture-missing']);
  app = stage();
  const initial = await app.openSession();
  await reply(initial, '测试 ACP 新会话');
  const id = initial.id;
  assert.match(id, /^(?:session-)?[0-9a-f-]{36}$/);
  await app.close();
  // A legacy export may mention a story even though this new session never selected one.
  await writeFile(config, JSON.stringify({ serviceUrl: memory, token: fakeToken, sessionIds: [id],
    sessionContexts: { [id]: { mode: 'roleplay', worldId: 'legacy', timelineId: 'unused' } },
    captureTurns: true, allowHistoryRead: true }));
  app = stage();
  const session = await app.openSession(id);
  assert.equal(session.id, id);
  mode = 'write';
  await reply(session, '帮我记住我喜欢草莓酸奶。');
  const writes = capture.filter(v => v.mode === 'write' && !v.auxiliary);
  assert(writes.every(({ body }) => !Object.hasOwn(body, 'dsh_session_log')), '绑定会话不可附送跨范围的 DSH 会话日志');
  assert(writes[0]?.body.tools?.some(v => v.name === 'fish_remember'));
  assert.match(JSON.stringify(writes[1]?.body.messages || ''), /已保存 food.yogurt/);
  assert.equal((await query('/v1/context', { query: '草莓酸奶' })).payload.memories[0]?.text, '我喜欢草莓酸奶');
  mode = 'read';
  await reply(session, '我爱喝什么酸奶？');
  const prompts = JSON.stringify(capture.find(v => v.mode === 'read').body.messages);
  assert.match(prompts, /我喜欢草莓酸奶/);
  assert.match(prompts, /ACP fixture 身份 \{\{literal\}\}/);
  assert.equal((await query('/v1/turns?sessionId=' + id + '&turnId=3')).status, 200);
  mode = 'extract';
  await reply(session, '我养了一只名叫海苔的黑猫。');
  let facts;
  for (let i = 0; i < 40; i += 1) {
    facts = (await query('/v1/context', { query: '海苔黑猫月球' })).payload.memories;
    if (facts.some(fact => fact.key === 'pet.cat')) break;
    await setTimeout(100);
  }
  assert(capture.some(v => v.mode === 'extract' && v.auxiliary), '没有发出 DSH 事实提取请求');
  assert.equal(facts.find(fact => fact.key === 'pet.cat')?.origin, 'dsh-extracted');
  assert(!facts.some(fact => fact.key === 'pet.fake'));
  const evidence = (await query('/v1/memory?key=pet.cat')).payload.versions[0].evidence[0];
  assert.equal(evidence.status, 'verified');
  assert.equal(evidence.quote, '我养了一只名叫海苔的黑猫');
  await query('/v1/turns', { sessionId: id, turnId: 'fixture-original', user: '那天在天文馆一起看到了土星环。', assistant: '这是一段历史原话。' });
  originalId = (await query('/v1/history/search', { query: '天文馆' })).payload.hits[0].documentId;
  mode = 'history';
  await reply(session, '查一下天文馆的历史原话。');
  const historyCalls = capture.filter(value => value.mode === 'history' && !value.auxiliary);
  assert(historyCalls[0].body.tools.some(value => value.name === 'fish_search_history'));
  assert.match(JSON.stringify(historyCalls.at(-1).body.messages), /fixture-original|documentId/);
  mode = 'expand';
  await reply(session, '展开刚才那份原文。');
  const expandCalls = capture.filter(value => value.mode === 'expand' && !value.auxiliary);
  assert(expandCalls[0].body.tools.some(value => value.name === 'fish_expand'));
  assert.match(JSON.stringify(expandCalls.at(-1).body.messages), /那天在天文馆一起看到了土星环/);
  mode = 'conflict';
  await reply(session, '我现在更喜欢蓝莓酸奶。');
  let conflicts;
  for (let i = 0; i < 40; i++) {
    conflicts = (await query('/v1/memory?key=food.yogurt')).payload;
    if (conflicts.conflicts.some(value => value.status === 'pending')) break;
    await setTimeout(100);
  }
  assert.equal(conflicts.current.text, '我喜欢草莓酸奶');
  assert(conflicts.conflicts.some(value => value.status === 'pending'));
  const storyScope = { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' };
  mode = 'roleplay';
  await reply(session, '/rp seaside main\n我躲进灯塔。');
  let story;
  for (let n = 0; n < 40; n++) {
    story = (await query('/v1/memories?kind=event', undefined, storyScope)).payload.items;
    if (story.length) break;
    await setTimeout(100);
  }
  assert(story.some(row => row.text.includes('蓝色披风')));
  assert.equal((await query('/v1/context', { query: '蓝色披风' })).payload.memories.length, 0);
  assert.equal((await query('/v1/context', { query: '蓝色披风' }, storyScope)).payload.memories.length, 1);
  await app.close();
  app = stage();
  const continued = await app.openSession(id);
  mode = 'roleplay-read';
  await reply(continued, '记得刚才的蓝色披风吗？');
  const storyBody = capture.find(value => value.mode === 'roleplay-read' && !value.auxiliary).body;
  const storyPrompt = JSON.stringify(storyBody.messages.filter(message => message.role === 'user').at(-1).content.filter(block => block.text?.startsWith('<system-reminder>')));
  assert.match(storyPrompt, /角色扮演/); assert.match(storyPrompt, /蓝色披风/);
  assert.doesNotMatch(storyPrompt, /草莓酸奶/);
  assert.doesNotMatch(JSON.stringify(storyBody.messages), /草莓酸奶|名叫海苔/, '切入剧情时 DSH 的原始聊天上下文也应隔离');
  mode = 'back-real';
  await reply(continued, '/real\n我喜欢什么酸奶？');
  const realBody = capture.find(value => value.mode === 'back-real' && !value.auxiliary).body;
  const realPrompt = JSON.stringify(realBody.messages.filter(message => message.role === 'user').at(-1).content.filter(block => block.text?.startsWith('<system-reminder>')));
  assert.match(realPrompt, /草莓酸奶/); assert.doesNotMatch(realPrompt, /蓝色披风/);
  assert.doesNotMatch(JSON.stringify(realBody.messages), /蓝色披风|我躲进灯塔/, '返回现实后模型请求不能携带剧情原文');

  const { requestFishRoleplay } = await import(new URL('fish-roleplay.mjs', pathToFileURL(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER)));
  const control = (action, values = {}) => requestFishRoleplay(id, { action, ...values });
  const { profile: one } = await control('save', { value: { name: '卡片松鸦', description: '{{char}}使用角色标识 CARDA_MARK',
    note: { content: 'NOTE_A_DEPTH_ONE', depth: 1, role: 'user' }, entries: [
      { constant: true, position: 'before', content: 'LORE_A_BEFORE' },
      { keys: ['石榴钟'], position: 'depth', depth: 0, role: 'user', content: 'LORE_A_TRIGGER' },
      { keys: ['冻结湖'], content: 'LORE_A_DORMANT' },
    ] } });
  const { profile: two } = await control('save', { value: { name: '卡片斑鹿', description: 'CARDB_MARK' } });
  const selected = await control('select', { scope: { mode: 'roleplay', worldId: '云港', characterId: one.id } });
  assert.equal(selected.names.worldName, '云港');
  assert.equal(selected.scope.timelineId, 'main');
  assert.equal(selected.pending, true);
  assert.equal(selected.pool, 'fish');
  assert.deepEqual(selected.appliedScope, { mode: 'real' });
  mode = 'card-a';
  await reply(continued, '/real\n这里有石榴钟，给我一句短回答。');
  const cardA = capture.find(value => value.mode === 'card-a' && !value.auxiliary).body;
  const aMessages = JSON.stringify(cardA.messages);
  const aAll = JSON.stringify(cardA);
  assert.match(aAll, /卡片松鸦使用角色标识 CARDA_MARK/);
  assert(aAll.indexOf('LORE_A_BEFORE') < aAll.indexOf('CARDA_MARK'));
  assert.doesNotMatch(aAll, /LORE_A_DORMANT|草莓酸奶|蓝色披风/);
  assert(aMessages.indexOf('NOTE_A_DEPTH_ONE') < aMessages.indexOf('这里有石榴钟'));
  assert(aMessages.indexOf('LORE_A_TRIGGER') > aMessages.indexOf('这里有石榴钟'));
  assert.equal((await control('state')).pending, false);

  const other = await control('select', { scope: { mode: 'roleplay', worldId: '云港', characterId: two.id } });
  assert.equal(other.scope.worldId, selected.scope.worldId);
  mode = 'card-b';
  await reply(continued, '请用这条剧情的角色回应。');
  const cardB = JSON.stringify(capture.find(value => value.mode === 'card-b' && !value.auxiliary).body);
  assert.match(cardB, /CARDB_MARK/);
  assert.doesNotMatch(cardB, /CARDA_MARK|NOTE_A_DEPTH_ONE|LORE_A_|石榴钟/);
  await control('select', { scope: { mode: 'real' } });
  mode = 'card-exited';
  await reply(continued, '我喜欢什么酸奶？');
  const exited = JSON.stringify(capture.find(value => value.mode === 'card-exited' && !value.auxiliary).body);
  assert.match(exited, /草莓酸奶/);
  assert.doesNotMatch(exited, /CARDA_MARK|CARDB_MARK|LORE_A_|NOTE_A_DEPTH_ONE|这条剧情的角色/);
  assert.deepEqual((await control('state')).scope, { mode: 'real' });
  mode = 'unbound';
  const separate = await app.openSession();
  await reply(separate, '我爱喝什么酸奶？');
  const unbound = capture.find(v => v.mode === 'unbound' && !v.auxiliary).body;
  assert(!unbound.tools?.some(v => v.name.startsWith('fish_')));
  assert.doesNotMatch(JSON.stringify(unbound.messages), /我喜欢草莓酸奶|ACP fixture/);

  // Reopen the same bound chat after changing its original-text permission.
  await app.close();
  await writeFile(config, JSON.stringify({ serviceUrl: memory, token: fakeToken, sessionIds: [id],
    captureTurns: true, allowHistoryRead: false, extraction: { enabled: false } }));
  app = stage();
  const pageChat = await app.openSession(id);
  const title = '秋篆';
  const pageRequest = (action, attrs) => query('/v1/project-page', { action, title, ...attrs });
  await query('/v1/remember', { key: 'cover.art', requestId: 'cover-first', text: '《秋篆》的封面采用木刻。' });
  const authorized = (await pageRequest('authorize', { revision: 0, epoch: 0, policy: 'manual' })).payload;
  const published = await pageRequest('save', { revision: 0, epoch: authorized.epoch,
    sections: [{ id: 'overview', text: '核准标记玉铃四十七', refs: [{ key: 'cover.art', revision: 1 }], locked: false }] });
  assert.equal(published.status, 200);
  mode = 'l3-effective';
  await reply(pageChat, '帮我总结《秋篆》的认识页。');
  const effective = capture.find(c => c.mode === mode && !c.auxiliary).body;
  assert.match(JSON.stringify(effective.messages), /核准标记玉铃四十七/);
  assert.equal(effective.tools?.length ?? 0, 0);
  const live = (await query('/v1/layers?view=permissions')).payload.sessions.find(s => s.id === id);
  assert.deepEqual(live.historyPermissions, { captureTurns: true, allowHistoryRead: false });
  await query('/v1/remember', { key: 'cover.art', expectedRevision: 1, requestId: 'cover-correction', text: '《秋篆》的封面改为铜版。' });
  mode = 'l3-stale';
  await reply(pageChat, '再总结一次《秋篆》的认识页。');
  const stale = capture.find(c => c.mode === mode && !c.auxiliary).body;
  assert.doesNotMatch(JSON.stringify(stale), /核准标记玉铃四十七/);
  assert.equal(stale.tools?.length ?? 0, 0);
  await serviceConfig([id]);
  console.log('PASS L3 运行权限与工具一致；关闭原文时生效段落进入模型，来源更正后从下一轮模型请求移除');

  if (qdrant) {
    const installed = pathToFileURL(join(profile, 'node_modules', 'dsh-fish-buddy-memory', 'provider.mjs'));
    const { createFishMemoryProvider } = await import(installed);
    const source = { conversationId: randomUUID(), providerId: 'deepseek-harness', sessionId: id };
    const adapter = createFishMemoryProvider({ serviceUrl: memory, token: fakeToken,
      getBinding: source => source.providerId === 'deepseek-harness' && source.sessionId === id
        ? { pool: 'fish', scope: { mode: 'real' } } : null });
    const archived = '青铜唱片的内圈有码 A17。';
    if (process.env.FISH_MEMORY_TEST_STAGE_MEMORY) {
      const module = pathToFileURL(process.env.FISH_MEMORY_TEST_STAGE_MEMORY);
      const { createChatMemory } = await import(module);
      const { createConversationArchive } = await import(new URL('./archive.mjs', module));
      const chats = join(scratch, 'local-archives');
      const chat = { id: source.conversationId, title: '归档试验', ...source, updatedAt: Date.now(),
        turns: [{ text: '这张青铜唱片有什么标记？', reply: archived, status: 'completed' }] };
      const local = createConversationArchive(chats);
      assert.equal(local.canArchiveToVector, false);
      const { filename } = await local.extract(chat, { mode: 'text' });
      assert.match(await readFile(await local.savedFile(filename), 'utf8'), /A17/);
      const wired = createConversationArchive(chats, createChatMemory(adapter));
      const scope = await wired.target(chat);
      assert.equal(scope.label, 'fish');
      await assert.rejects(wired.target({ ...chat, providerId: 'deepseek-harness-workspace' }), /已绑定/u);
      const result = await wired.extract(chat, { mode: 'vector', scopeId: scope.id });
      assert.equal(result.chunks, 1);
    } else {
      const markdown = '# 归档试验\n\n### 助手\n\n' + archived;
      const checksum = createHash('sha256').update(markdown).digest('hex');
      const scope = await adapter.resolveScope(source);
      assert.equal((await adapter.saveArchive({ source, day: '2026-11-21', checksum, markdown }, { scopeId: scope.id })).chunks, 1);
    }
    assert.match((await adapter.recall({ source, query: '唱针', includeArchive: true })).history[0]?.text, /A17/u);
    await app.close();
    process.env.FISH_MEMORY_REAL_ONLY = '1';
    app = stage();
    const archivedSession = await app.openSession(id);
    mode = 'archive-recall';
    await reply(archivedSession, '唱针能读到什么内圈标记？');
    const archivedBody = JSON.stringify(capture.find(value => value.mode === 'archive-recall' && !value.auxiliary).body);
    assert.match(archivedBody, /青铜唱片的内圈有码 A17/u);
    console.log('PASS 已安装插件包的向量归档与 DSH 续接召回');
  }
  console.log('PASS Live2D Stage + DSH ACP（记忆工具、原文、角色卡与世界书注入位置、同剧情换角、退出与续接；模型为本地确定性响应）');
} catch (error) {
  console.error(error.stack);
  console.error(capture.map(r => [r.mode, r.route, r.body.tools?.filter(x => x.name.startsWith('fish_')).map(x => x.name)]));
  process.exitCode = 1;
} finally {
  try { await app?.close(); }
  finally {
    await stopService();
    await new Promise(resolve => provider.close(resolve));
    await Promise.all(cleanup.map(stop => stop()));
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

