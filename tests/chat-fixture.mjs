import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { apply } from '../dsh/index.mjs';
import { startMemory, tempDir, token } from './helpers.mjs';

export async function bindChat(t, realOnly, { service, pool, id = 'bound-chat', prepareCall, allowHistoryRead = false } = {}) {
  const dir = await tempDir();
  service ??= await startMemory(t, dir);
  const configFile = join(dir, 'dsh.json');
  await writeFile(configFile, JSON.stringify({ serviceUrl: service.base, token, sessionIds: [id], allowHistoryRead,
    ...(pool ? { pools: [{ name: pool, sessionIds: [id] }] } : {}), extraction: { enabled: false } }));
  const hooks = new Map(), prompts = new Map(), handlers = new Map(), tools = [{ name: 'clock' }];
  const session = { id, surface: { nodes: [] } };
  const agent = { id, session, model: { current: () => ({}) }, ctx: {
    systemPrompt: { context(entry) { prompts.set(entry.name, entry.text); return () => {}; } },
    tools: { register(tool) { handlers.set(tool.name, tool); tools.push({ name: tool.name }); return () => {}; } },
  } };
  const previous = { FISH_MEMORY_DSH_CONFIG: process.env.FISH_MEMORY_DSH_CONFIG, FISH_MEMORY_REAL_ONLY: process.env.FISH_MEMORY_REAL_ONLY };
  try {
    process.env.FISH_MEMORY_DSH_CONFIG = configFile;
    process.env.FISH_MEMORY_REAL_ONLY = realOnly ? '1' : '0';
    apply({ agents: new Map([[id, agent]]), on: (name, fn) => hooks.set(name, fn), effect: fn => t.after(fn()),
      logger: { warn: msg => t.diagnostic(msg) }, llm: { prepareCall, stream: request => request } });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }

  let turn = 0;
  async function chat(text, onTools) {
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
    if (onTools) await onTools(handlers, agent);
    emit('step/end', { turn, step: 1 });
    emit('turn/end', { turn, reason: { kind: 'completed' } });
    return { context, tools: sent.tools.map(tool => tool.name), system: sent.system };
  }
  return { chat, service };
}
