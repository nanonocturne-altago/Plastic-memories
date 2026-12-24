import { realMemoryContext, toolMemories } from '../dsh/context-formatter.mjs';
import assert from 'node:assert/strict';
import { bindChat } from './chat-fixture.mjs';
import { test } from 'node:test';
import { registerTurnHooks } from '../dsh/turn-hooks.mjs';
import { normalizeRoleplayProfile } from '../dsh/roleplay.mjs';
import { scopePrompt } from '../dsh/scope.mjs';
import { apply } from '../dsh/index.mjs';
import { startMemory, tempDir, token } from './helpers.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const notice = '记忆服务暂不可用，本轮不注入记忆';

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

// A correction may first arrive through fish_recall, after the user's original question.
async function revisionReply(query, text, { history = true, initial = {}, correction, inHistory = false } = {}) {
  const session = inHistory ? { requestContext: () => ({ systemPromptUpdate: 'in-history' }) } : {};
  const agent = { id: 'revision-test', session }, scope = { mode: 'real' };
  const hooks = new Map(), requests = [], queries = [];
  const state = { agent, scope, turn: { id: 1, scope }, async post(path, body) {
    if (path === 'session-context') return { scope };
    assert.equal(path, 'context');
    queries.push(body.query);
    assert.equal(Boolean(body.allowHistoryEvidence), history);
    return { context: '', memories: [], openThreads: [], ...initial };
  } };
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'finish', reason: { kind: 'stop' } }];
  const ctx = { on: (name, hook) => hooks.set(name, hook), llm: { stream(req) { requests.push(req); return chunks; } } };
  registerTurnHooks({ ctx, bindings: new Map([[agent.session, state]]), config: { allowHistoryRead: history },
    memoryScopePrompt: scopePrompt, lifetime: new AbortController(), recordFault: () => assert.fail('请求失败') });
  const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/real\n' + query }] };
  await hooks.get('agent/pre-step')({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [message] }));
  assert.deepEqual(queries, [query], '意图判断不得改写实际召回的问句');
  if (correction) toolMemories({ memories: [correction], openThreads: [] }, state.turn);
  const tools = ['fish_recall', 'fish_search_history', 'fish_expand'].map(name => ({ name }));
  const stream = hooks.get('llm/stream')({ sessionId: agent.id, tools, messages: [message] }, () => assert.fail('未执行钩子'));
  const events = await Array.fromAsync(stream);
  const output = events.filter(e => e.type === 'block-end').map(e => e.block.text).join('');
  assert.deepEqual(message.content, [{ type: 'text', text: '/real\n' + query }], '不得把选材提示写回会话');
  return { output, system: requests[0].system, tools: requests[0].tools, turn: state.turn, content: requests[0].messages[0].content };
}

test('P2 两道现行值问题补查到人工更正后，直接保留全部答案字段', async () => {
  for (const [topic, question, answer] of [
    ['命名校订', '青岚正册交接的「命名校订」，现在用哪个正式全称，旧名如何处理？', '云绸志 | 仅作沿革'],
    ['运行校订', '晚棠正册交接的「运行校订」，大批量测试现在的状态和重开条件？', '暂停 | 晚间指令'],
  ]) {
    const bare = question + '只抄正册最后有效的核准栏，按原顺序输出，排除副册、旧值和建议。';
    const full = '请依据本轮插件召回，缺项可用 fish_recall 查询「' + topic + '」。缺项可再查本范围原文。' + bare;
    const correction = { key: 'active', revision: 2, manualAction: 'manual_correct', text: answer };
    for (const query of [bare, full]) {
      const r = await revisionReply(query, answer, { correction });
      assert.equal(r.output, answer);
      assert.equal(r.turn.sawManualCorrection, true);
      assert.equal(r.turn.comparison, undefined);
      assert.doesNotMatch(r.system, /分来源核对|最后只交付 JSON|再分别说明旧聊天/);
    }
  }
});

test('in-history 下仅在需要按编号核对时提醒模型选材，不把来源正文复制进消息', async () => {
  const correction = { key: 'room', revision: 2, manualAction: 'manual_correct', text: '夜航改到乙厅。' };
  const query = '夜航的旧聊天和现行记忆中的地点一致吗？';
  const selection = '{"current":[1],"chat":[]}';
  const options = { correction, inHistory: true, history: false };
  const result = await revisionReply(query, selection, options);
  assert.equal(result.content.length, 2);
  assert.match(result.content[1].text, /"current":\[编号\],"chat":\[编号\]/);
  assert.doesNotMatch(result.content[1].text, /乙厅/);
  assert.match(result.output, /乙厅/);
  assert.match(result.output, /关闭了原文读取/);
  const prose = await revisionReply(query, '旧地点是庚厅。', options);
  assert.doesNotMatch(prose.output, /庚厅|乙厅/);
  for (const [q, opts] of [[query, { correction }], [query, { inHistory: true }],
    ['现在在哪儿？排除旧值。', options], ['用 JSON 格式对比旧版和现行地点。', options]]) {
    assert.equal((await revisionReply(q, selection, opts)).content.length, 1, q);
  }
});

test('真实对照保留编号核验，原文关闭、旧值无依据、未核实决策及格式限制不会被绕开', async () => {
  const correction = { key: 'place', revision: 2, manualAction: 'manual_correct', text: '地点待定。' };
  const initial = { memories: [correction], context: correction.text };
  const q = '缺项可再查原文。旧聊天和现行记忆中的地点一致吗？';
  const closed = await revisionReply(q, '{"current":[1],"chat":[1]}', { initial, history: false });
  assert.match(closed.system, /分来源核对/);
  assert.match(closed.output, /关闭了原文读取/);
  assert.match(closed.output, /地点待定/);
  const past = await revisionReply('更正前的地点是什么？', '旧地点是石桥。', { initial });
  assert.doesNotMatch(past.output, /石桥/);
  assert.match(past.output, /没有读到.*聊天片段/);
  const structured = '{"current":"待定"}';
  assert.equal((await revisionReply('请用 JSON 格式对比旧版和现在的地点。', structured, { initial })).output, structured);
  const unknown = await revisionReply('现在的地点是哪儿？排除旧值。', '无法核实。', {
    initial: { lookupStatus: 'decision_unverified', historyReadMode: 'current_decision_only' } });
  assert.deepEqual(unknown.tools, []);
  assert.equal(unknown.turn.lookupStatus, 'decision_unverified');
  assert.equal(unknown.output, '无法核实。');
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


const freePrompt = '不用查记忆，写一段关于雨的散文。';

function watchRequests(t, fail = () => false) {
  const calls = [], fetch = globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/context' || path === '/v1/session-context') {
      const body = JSON.parse(options.body);
      const op = path === '/v1/context' ? 'recall' : body.context ? 'activate' : 'scope';
      calls.push({ op, body });
      if (fail(op)) return Response.json({}, { status:503 });
    }
    return fetch(url,options);
  });
  return { calls, drain:() => calls.splice(0).map(c => c.op) };
}

test('独立创作保留切换和单份范围提示，后续主动工具按原问和当前范围检索', async t => {
  const { chat, service } = await bindChat(t,false);
  const { calls, drain } = watchRequests(t);
  const scope = { mode:'roleplay', worldId:'harbour', timelineId:'blue' };
  const headers = { 'x-fish-memory-context':JSON.stringify(scope) };
  await service.call('/v1/remember',{key:'mark',text:'铜钟挂着白绳。',requestId:'mark'}, {headers});
  const result = await chat('/rp harbour blue\n'+freePrompt,async (tools,agent) => {
    assert.deepEqual(drain(),['scope','activate']);
    assert(!tools.has('fish_search_history') && !tools.has('fish_expand'));
    const answer = await tools.get('fish_recall').execute({query:'铜钟'},{agent,callId:'probe',signal:AbortSignal.timeout(3000)});
    assert.match(answer,/白绳/);
    assert.equal(calls[0].body.decisionOnlyFor,freePrompt);
    assert.equal(calls[0].body.allowHistoryEvidence,false);
    assert.deepEqual(drain(),['recall']);
  });
  assert.equal(result.context,scopePrompt(scope));
  assert.ok(result.tools.includes('fish_recall'));
  assert.doesNotMatch(result.system,/没有查到此项|已查询历史工具/);
  assert.deepEqual((await service.call('/v1/session-context',{sessionId:'bound-chat'})).body.scope,scope);
  drain();
  const same = await chat(freePrompt);
  assert.deepEqual(drain(),['scope']);
  assert.equal(same.context,scopePrompt(scope));
  await chat('/real');
  assert.deepEqual(drain(),['scope','recall','activate']);
});

test('前后事实照常召回，纯创作不残留上轮正文，realOnly 也不损失范围', async t => {
  const {chat,service} = await bindChat(t,true,{allowHistoryRead:true});
  await service.call('/v1/remember',{key:'kite',text:'彩色风筝收在北阁。',requestId:'kite'});
  const {drain} = watchRequests(t);
  assert.match((await chat('彩色风筝')).context,/北阁/);
  assert.deepEqual(drain(),['scope','recall']);
  const r=await chat(freePrompt);
  assert.deepEqual(drain(),['scope']);
  assert.equal(r.context,scopePrompt({mode:'real'},{allowRoleplay:false}));
  assert.ok(r.tools.includes('fish_search_history') && r.tools.includes('fish_recall'));
  assert.match((await chat('彩色风筝')).context,/北阁/);
  assert.deepEqual(drain(),['scope','recall']);
  await chat('写两句关于雨的诗。');
  assert.deepEqual(drain(),['scope','recall']);
});

test('创作激活中断时降级，故障后的创作先完整召回恢复，再允许免查', async t => {
  const { chat } = await bindChat(t,false);
  let fault = true;
  const {drain} = watchRequests(t, op => fault && op === 'activate');
  const q='/rp delta one\n'+freePrompt;
  const failed=await chat(q);
  assert.deepEqual(drain(),['scope','activate']);
  assert.deepEqual(failed,{context:notice,tools:['clock'],system:'宿主聊天提示'});
  fault=false;
  await chat(q);
  assert.deepEqual(drain(),['scope','recall','activate']);
  await chat(q);
  assert.deepEqual(drain(),['scope']);
});

test('仍按真实回合判断，保留预设提示、原始正文与角色，不复用旧证据', async () => {
  const hooks = new Map(), agent = { id:'fixture',session:{} }, calls=[];
  const scope={mode:'roleplay',worldId:'sea',timelineId:'b',characterId:'c'};
  const profile={id:'c',revision:1};
  const user = text => ({role:'user',source:{kind:'user'},content:[{type:'text',text}]});
  let loaded={scope,profile,appliedRevision:1};
  const state={binding:'ready',agent,async post(path) {
    calls.push(path);
    return path==='session-context'?loaded:{context:'ordinary',memories:[],openThreads:[]};
  }};
  const ctx={on:(key,hook)=>hooks.set(key,hook)};
  registerTurnHooks({ctx,bindings:new Map([[agent.session,state]]),config:{},memoryScopePrompt:scopePrompt,
    lifetime:new AbortController(),recordFault:()=>assert.fail('unexpected error'),publishStatus:()=>{}});
  async function run(messages,attrs={}) {
    calls.length=0;
    state.turn={id:4,known:[{key:'stale'}],...attrs};
    const args={agent,turn:4,step:1};
    const next=async()=>({kind:'enter',messages});
    await hooks.get('agent/pre-step')(args,next);
    await hooks.get('agent/pre-step')({...args,step:2},next);
    return [...calls];
  }
  assert.deepEqual(await run([user(freePrompt)]),['session-context']);
  assert.deepEqual(state.turn.known,[]);
  assert.equal(state.turn.originalQuery,freePrompt);
  assert.equal(state.context,scopePrompt(scope));
  assert.equal(state.turn.profile,profile);
  assert.equal(state.turn.lookupStatus,undefined);
  const normal=['session-context','context'];
  const runtime={...user('查一下旧稿'),source:{kind:'runtime-context'}};
  assert.deepEqual(await run([user(freePrompt),runtime]),['session-context']);
  assert.deepEqual(await run([user('核实凭据'),runtime,user(freePrompt)]),normal);
  assert.deepEqual(await run([user('继续创作'),{...runtime,content:user(freePrompt).content}]),normal);
  assert.deepEqual(await run([user(freePrompt),{...runtime,source:{kind:'tool'}}]),normal);
  assert.deepEqual(await run([user(freePrompt)],{userTruncated:true}),normal);
  assert.deepEqual(await run([user(freePrompt)],{id:3}),normal);
  assert.deepEqual(await run([user('查一下原计划'),user(freePrompt)]),normal);
  assert.deepEqual(await run([user(freePrompt),{...user(''),content:[{type:'image'}]}]),normal);
  assert.deepEqual(await run([user('不要查记忆，按上次定稿写一段欢迎词。')]),['session-context']);
  assert.equal(state.turn.autoContextSkipped,undefined);
  const response=hooks.get('llm/stream')({sessionId:agent.id},()=>assert.fail('unexpected model call'));
  const events=await Array.fromAsync(response);
  assert.match(events.find(e=>e.type==='text-delta').text,/补充/);
  assert.deepEqual(await run([user('查一下认识页的内容')]),['session-context']);
  assert.equal(state.turn.lookupStatus,'page_read');
  assert.equal(state.turn.autoContextSkipped,undefined);
  loaded={...loaded,selection:{scope:{mode:'real'},generation:1}};
  assert.deepEqual(await run([user('/real\n'+freePrompt)]),normal);
});

test('免查回合照常归档原消息，抽取只见本轮和空列表，中断不写入', async t => {
  const dir = await tempDir(), service = await startMemory(t, dir);
  const id = 'capture-creative', config = join(dir,'dsh.json');
  await writeFile(config,JSON.stringify({ serviceUrl:service.base,token,sessionIds:[id],
    captureTurns:true,extraction:{enabled:true,provider:'fixture',model:'fixture'} }));
  const hooks = new Map(), inputs = [], posts = [];
  const session = {id,surface:{nodes:[]}};
  const agent = {id,session,ctx:{systemPrompt:{context:()=>()=>{}},tools:{register:()=>()=>{}}}};
  const previous = process.env.FISH_MEMORY_DSH_CONFIG;
  try {
    process.env.FISH_MEMORY_DSH_CONFIG = config;
    apply({agents:new Map([[id,agent]]),on:(name,fn)=>hooks.set(name,fn),effect:fn=>t.after(fn()),
      logger:{warn:message=>t.diagnostic(message)},
      llm:{prepareCall:async()=>({config:{},async *stream(request) {
        inputs.push(JSON.parse(request.messages[0].content[0].text));
        // An assistant-only invention is not evidence of a real user preference.
        const memory = [{key:'fiction',kind:'preference',text:'用户喜欢云海',
          evidence:[{speaker:'assistant',quote:'我喜欢云海'}]}];
        yield {type:'block-end',block:{type:'text',text:JSON.stringify({memory})}};
        yield {type:'finish',reason:{kind:'stop'}};
      }})}});
  } finally {
    if (previous === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG;
    else process.env.FISH_MEMORY_DSH_CONFIG = previous;
  }
  const fetch = globalThis.fetch;
  t.mock.method(globalThis,'fetch', async (url,options) => {
    const path = new URL(url).pathname;
    if (['/v1/context','/v1/turns','/v1/remember'].includes(path)) {
      posts.push({path,body:JSON.parse(options.body)});
    }
    return fetch(url,options);
  });
  const emit = (type,data,extra) => hooks.get('session/event')(session,{type,data,...extra});
  const text = '/real\n'+freePrompt, assistant = '我喜欢云海，暮雨落窗前。';
  const message = {role:'user',source:{kind:'user'},content:[{type:'text',text}]};
  for (const turn of [1,2]) {
    emit('turn/start',{turn});
    emit('user/message',message,{surfaceOp:'append',seq:turn*2});
    const step = {agent,turn,step:1,signal:AbortSignal.timeout(3000)};
    await hooks.get('agent/pre-step')(step,async()=>({kind:'enter',messages:[message]}));
    await hooks.get('agent/request')(step,async()=>({}));
    emit('assistant/message',{turn,message:{content:[{type:'text',text:assistant}]}},{seq:turn*2+1});
    emit('turn/end',{turn,reason:{kind:turn===1?'interrupted':'completed'}});
  }
  for (let n=0; n<100 && (!posts.length || !inputs.length); n++) await delay(10);
  assert.deepEqual(inputs,[{scope:{mode:'real'},turnId:'2',user:freePrompt,assistant,known:[]}]);
  assert.deepEqual(posts.map(p=>[p.path,p.body.turnId,p.body.user,p.body.assistant]),[['/v1/turns','2',text,assistant]]);
});

test('自动查询只前置用户重复指定检索词的工具指令，保留同段限定、手动原问和权限', async t => {
  const { chat } = await bindChat(t, false, { allowHistoryRead: true });
  const { calls, drain } = watchRequests(t);
  const header = '只核对 K-87 的东侧入口，排除二号库。交接说明和表格都留好，答案分两行。\n';
  const question = '周末的“送货窗口”由谁值守？周一的班次不要算。';
  const input = header + '必要时，fish_recall 查“送货窗口”。' + question;
  await chat('/real\n' + input, async (tools, agent) => {
    assert.deepEqual(calls.filter(c => c.op === 'recall').map(c => c.body), [{
      query: '必要时，查“送货窗口”。\n' + header + question, allowHistoryEvidence: true,
    }]);
    drain();
    await tools.get('fish_recall').execute({ query: '值守人' }, { agent, callId: 'lookup', signal: AbortSignal.timeout(3000) });
    const body = calls.find(c => c.op === 'recall').body;
    assert.equal(body.query, '值守人');
    assert.equal(body.decisionOnlyFor, input);
  });
});

test('普通对话、引用、并列目标和不完整回合保留原检索串', async () => {
  const hooks = new Map(), scope = { mode: 'real' }, agent = { session: {}, id: 'query-boundaries' };
  const calls = [];
  const state = { async post(path, body) {
    if (path === 'session-context') return { scope };
    assert.equal(path, 'context');
    calls.push(body);
    return { context: '', memories: [], openThreads: [] };
  } };
  registerTurnHooks({ ctx: { on: (key, fn) => hooks.set(key, fn) }, bindings: new Map([[agent.session, state]]),
    config: {}, memoryScopePrompt: scopePrompt, lifetime: new AbortController(), recordFault: () => assert.fail(),
    publishStatus: () => {} });
  const text = 'Use a short list. Search fish_recall for "gate B19". Who has the keys for "gate B19"?';
  async function run(input, { binding = 'ready', truncated = false, expected = Array.from(input).slice(0, 2000).join('') } = {}) {
    state.turn = { id: 1, user: input, userTruncated: truncated };
    state.binding = binding;
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: input }] };
    await hooks.get('agent/pre-step')({ agent, step: 1, turn: 1 }, async () => ({ kind: 'enter', messages: [message] }));
    assert.equal(state.turn.originalQuery, input);
    assert.equal(state.turn.user, input);
    assert.equal(message.content[0].text, input);
    assert.deepEqual(calls.splice(0), [{ query: expected }], input);
  }
  await run(text, { expected: 'Search for "gate B19".\nUse a short list. Who has the keys for "gate B19"?' });
  await run(text, { binding: 'fault' });
  assert.equal(state.binding, 'ready');
  await run(text, { truncated: true });
  await run(text + '水'.repeat(2000));
  for (const input of [
    '昨晚开门的人是谁？', '输出为列表，必要时用 fish_recall。', 'fish_recall',
    '请看示例。`fish_recall("gate B19")`。谁有 "gate B19" 钥匙？',
    '不要执行引用。她写的是“fish_recall”。工具叫什么？',
    '请列清单。fish_recall “灰”。“灰”？',
    '请分列。fish_recall 查“门卡”。“门卡”和“柜门”归谁保管？',
    '请看说明。fish_recall 查“岛屿”。“岛屿”的记录在旧聊天和现行记忆中一样吗？',
    'Check the notes. Use fish_recall for "B19". Who has B190?',
    '先解释一下。fish_recall “卡片”参数有歧义。你说的“卡片”是什么意思？',
    '不要省略表头。fish_recall “旧库”。旧库的编号是什么？新库的编号是什么？',
    '记下工具名。fish_recall 有“标签”参数吗？“标签”怎么设？',
  ]) await run(input);
});
