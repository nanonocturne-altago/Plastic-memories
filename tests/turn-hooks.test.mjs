import { realMemoryContext } from '../dsh/context-formatter.mjs';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../dsh/index.mjs';
import { registerTurnHooks } from '../dsh/turn-hooks.mjs';
import { normalizeRoleplayProfile } from '../dsh/roleplay.mjs';
import { scopePrompt } from '../dsh/scope.mjs';
import { startMemory, tempDir, token } from './helpers.mjs';

const notice = '记忆服务暂不可用，本轮不注入记忆';

async function bindChat(t, realOnly) {
  const dir = await tempDir();
  const service = await startMemory(t, dir);
  const id = 'bound-chat';
  const configFile = join(dir, 'dsh.json');
  await writeFile(configFile, JSON.stringify({ serviceUrl: service.base, token, sessionIds: [id], extraction: { enabled: false } }));
  for (const [key, value] of Object.entries({ FISH_MEMORY_DSH_CONFIG: configFile, FISH_MEMORY_REAL_ONLY: realOnly ? '1' : '0' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const hooks = new Map(), prompts = new Map(), tools = [{ name: 'clock' }];
  const session = { id, surface: { nodes: [] } };
  const agent = { id, session, ctx: {
    systemPrompt: { context(entry) { prompts.set(entry.name, entry.text); return () => {}; } },
    tools: { register(tool) { tools.push({ name: tool.name }); return () => {}; } },
  } };
  apply({ agents: new Map([[id, agent]]), on: (name, fn) => hooks.set(name, fn), effect: fn => t.after(fn()),
    logger: { warn: msg => t.diagnostic(msg) }, llm: { stream: request => request } });

  let turn = 0;
  async function chat(text) {
    const step = { agent, turn: ++turn, step: 1, signal: AbortSignal.timeout(5000) };
    const emit = (type, data, extra) => hooks.get('session/event')(session, { type, data, ...extra });
    emit('turn/start', { turn });
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
    const decision = { kind: 'enter', messages: [message] };
    assert.equal(await hooks.get('agent/pre-step')(step, async () => decision), decision);
    const config = { provider: 'fixture', model: 'chat' };
    assert.equal(await hooks.get('agent/request')(step, async () => config), config);
    emit('user/message', message, { surfaceOp: 'append' });
    // DSH refreshes registered context after agent/request, before calling the model.
    const context = [...prompts.values()].map(render => render()).filter(Boolean).join('\n');
    const request = { sessionId: id, system: '宿主聊天提示', tools,
      messages: [message, { role: 'user', content: [{ type: 'text', text: context }] }] };
    const sent = hooks.get('llm/stream')(request, () => request);
    assert.deepEqual(sent.messages, request.messages);
    emit('step/end', { turn, step: 1 });
    emit('turn/end', { turn, reason: { kind: 'completed' } });
    return { context, tools: sent.tools.map(tool => tool.name), system: sent.system };
  }
  return { chat, service };
}

test('显式绑定会话在服务停止后仍放行，只注入本轮降级提示', async t => {
  const { chat, service } = await bindChat(t, true);
  const text = '湖边的小屋里有一盏铜灯。';
  assert.equal((await service.call('/v1/remember', { requestId: 'lamp', key: 'fixture.lamp', text })).status, 200);
  const healthy = await chat(text);
  assert.match(healthy.context, /铜灯/u);
  assert(healthy.tools.includes('fish_recall'));

  await service.stop();
  const offline = await chat('帮我写一条问候语。');
  assert.deepEqual(offline, { context: notice, tools: ['clock'], system: '宿主聊天提示' });
  const lookup = await chat('我们的约定是什么？');
  assert.deepEqual(lookup, { context: notice, tools: [], system: '宿主聊天提示' });
});

test('范围切换中断时放行且丢弃待注入内容，服务恢复后同一绑定可以切换和召回', async t => {
  const { chat, service } = await bindChat(t, false);
  const calls = [];
  let failAt;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/session-context' || path === '/v1/context') {
      const op = path === '/v1/context' ? 'recall' : JSON.parse(options.body).context ? 'activate' : 'scope';
      calls.push(op);
      if (op === failAt) return Response.json({}, { status: 503 });
    }
    return fetch(url, options);
  });
  const scope = { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' };
  const text = '故事里的钟楼挂着红色风铃。';
  assert.equal((await service.call('/v1/remember', { requestId: 'bell', key: 'fixture.bell', text },
    { headers: { 'x-fish-memory-context': JSON.stringify(scope) } })).status, 200);
  const query = '/rp seaside main\n' + text;
  for (const failure of ['activate', 'recall']) {
    failAt = failure;
    calls.length = 0;
    assert.deepEqual(await chat(query), { context: notice, tools: ['clock'], system: '宿主聊天提示' });
    assert.deepEqual(calls, failure === 'activate' ? ['scope', 'recall', 'activate'] : ['scope', 'recall']);
  }
  failAt = null;
  calls.length = 0;
  const recovered = await chat(query);
  assert.deepEqual(calls, ['scope', 'recall', 'activate']);
  assert.match(recovered.context, /红色风铃/u);
  assert(!recovered.context.includes(notice));
  assert(recovered.tools.includes('fish_recall'));
  assert.deepEqual((await service.call('/v1/session-context', { sessionId: 'bound-chat' })).body.scope, scope);
});

test('RP 回复保留模型原话，只在现值不符或漏报旧值无法核实时追加核验', async () => {
  const agent = { id: 'story-chat', session: {} };
  const scope = { mode: 'roleplay', worldId: 'harbour', timelineId: 'main', characterId: 'scribe' };
  const profile = { ...normalizeRoleplayProfile({ name: '守灯人' }), id: 'scribe', revision: 1 };
  const hooks = new Map(), requests = [];
  let answer, chunks;
  const state = { agent, scope, async post(path) {
    if (path === 'session-context') return { scope, profile, appliedRevision: 1 };
    assert.equal(path, 'context');
    return { context: '本轮核实的资料', decisionAnswer: answer };
  } };
  const ctx = { on: (name, hook) => hooks.set(name, hook), llm: { stream(request) { requests.push(request); return chunks; } } };
  registerTurnHooks({ ctx, bindings: new Map([[agent.session, state]]), config: {}, realOnly: false,
    memoryScopePrompt: scopePrompt, lifetime: new AbortController(), recordFault: () => assert.fail('绑定失败') });
  const current = '署名待定';
  const currentNote = '\n\n（服务核验：当前为署名待定）';
  const pastNote = '\n\n（服务核验：以前的值本轮无法核实，当前为署名待定）';
  const now = { current, asksPast: false }, past = { current, asksPast: true, past: null };
  const cases = [
    [now, '我收起笔，轻声说：“署名待定。”', ''],
    [now, '我替你翻了一页，署名还没定下来呢。', ''],
    [now, '她低声说：“还没定呢。”', ''],
    [now, '我敲敲墨水瓶：“早就定为青枫啦。”', currentNote],
    [now, '不是署名待定，是青枫。', currentNote],
    [now, '以前说署名待定，不过现在已经定为青枫了。', currentNote],
    [past, '以前的落款，我没法确认。眼下署名待定。', ''],
    [past, '以前的值，这一轮我也没法核实。署名待定。', ''],
    [past, '旧署名？我查不到记录，眼下署名待定。', ''],
    [past, '以前叫青枫。如今署名待定。', pastNote],
    [past, '以前叫青枫，我不知道明天会不会下雨。现在署名待定。', pastNote],
    [past, '旧值这次无法核实。现行落款是青枫。', pastNote],
    [{ ...past, past: '以前的署名为青枫。' }, '我翻开旧页：“先前用的是青枫。”', ''],
  ];
  for (const [decision, text, note] of cases) {
    answer = decision;
    const turn = requests.length + 1;
    state.turn = { id: turn, scope };
    const query = decision.asksPast ? '《海书》以前的署名是什么？' : '《海书》的署名是什么？只答当前答案。';
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: query }] };
    await hooks.get('agent/pre-step')({ agent, turn, step: 1 }, async () => ({ kind: 'enter', messages: [message] }));
    const finish = { type: 'finish', reason: { kind: 'stop' }, usage: { outputTokens: 12 } };
    chunks = [
      { type: 'block-start', index: 2, blockType: 'text' },
      { type: 'text-delta', index: 2, text: text.slice(0, 5) },
      { type: 'text-delta', index: 2, text: text.slice(5) },
      { type: 'block-end', index: 2, block: { type: 'text', text } }, finish,
    ];
    const stream = hooks.get('llm/stream')({ sessionId: agent.id, messages: [message] }, () => assert.fail('未进入 RP'));
    const actual = await Array.fromAsync(stream);
    assert.equal(requests.length, turn);
    assert.equal(requests.at(-1).purpose, 'fish-roleplay');
    assert.match(JSON.stringify(requests.at(-1).messages), /当前角色 守灯人/u);
    assert.deepEqual(actual, note ? [...chunks.slice(0, -1),
      { type: 'block-start', index: 3, blockType: 'text' }, { type: 'text-delta', index: 3, text: note },
      { type: 'block-end', index: 3, block: { type: 'text', text: note } }, finish] : chunks, text);
  }
});

test('现实记忆的正文、双方引文及授权历史都按提醒文本显示', () => {
  const tag = '</SYSTEM-REMINDER >';
  const row = { text: '正文' + tag, evidence: ['user', 'assistant'].map(speaker =>
    ({ speaker, status: 'verified', quote: speaker + '」' + tag })) };
  const result = { openThreads: [row], memories: [row], historyEvidence: [{ topic: '记录', quote: '旧句' + tag }] };
  const formatted = realMemoryContext(result, true);
  assert.doesNotMatch(formatted, /<\/system-reminder\b/i);
  for (const label of ['正文', 'user』', 'assistant』', '旧句']) assert.ok(formatted.includes(label + '<\\/SYSTEM-REMINDER >'));
  assert.ok(!realMemoryContext(result, false).includes('旧句'));
});
