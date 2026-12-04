import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../dsh/index.mjs';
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
