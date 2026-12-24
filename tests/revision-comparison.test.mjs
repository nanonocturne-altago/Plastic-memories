import test from 'node:test';
import assert from 'node:assert/strict';
import { startComparison, collectChat, collectFacts, comparisonReceipt, comparisonStream, revisionAccessNote, verifyDecisionStream } from '../dsh/revision-comparison.mjs';

const question = '请分别说明旧聊天当时怎么说，现行记忆写在哪里。';
const corrected = { key: 'box', text: '现行位置是书架。', revision: 2, manualAction: 'manual_correct' };

test('来源对照看用户问的内容，保留现状、版本存取、格式与普通任务的回答方式', () => {
  for (const query of [question, '原来是从哪儿改到哪儿？', '第 1 版写的是什么？', '旧聊天和记忆里写的一样吗', '原先叫什么？']) assert.ok(startComparison(query), query);
  for (const query of ['我以前住在这里，现在住在别处。', '怎么改代码？', '以前说过的署名原话是什么？', '请把资料里以前写的《值班室巡检记录》从原名改成晚班巡查，好吗？', '旧版正文在哪里可以查看？',
    '只回答现行位置，昨天原话是什么不必答。', '用 JSON 格式对比旧聊天和现在的位置。',
    '旧聊天跟现在写的一样吗？顺便帮我写一封信。', '不用对比旧聊天，现在是什么？']) assert.equal(startComparison(query), undefined, query);
});

test('询问现行事实时排除的内容与备选查证方式都不构成对比', () => {
  const current = '现在的负责人和重开条件是什么？';
  for (const clause of ['排除副册、旧值和建议。', '请忽略旧版本。', '旧值不必回答。', '不要把旧值列进来。',
    '缺项可再查本范围原文。', '如有缺项，可以补查原文。', '允许查阅旧聊天。', '允许补查原文，但请按现行安排作答。',
    '原文权限关闭，禁止查原文。', '原文仅供核对。', '仅在证据不足时翻查原话。',
    '排除旧值和原文。', '旧值不要列出。', '原文只用于查缺补漏。']) {
    assert.equal(startComparison(clause + current), undefined, clause);
    assert.equal(startComparison(current + clause), undefined, clause);
  }
  assert.equal(startComparison('原文可查。只给出当前答案，旧版是怎么写的不用答。'), undefined);
  assert.equal(startComparison('现在的新名称是什么，旧名如何处理？排除副册、旧值和建议。'), undefined);
  assert.equal(startComparison('当前办理地点是哪儿？缺项可回查原文，按 JSON 格式输出。'), undefined);
});

test('许可和限制只影响所在短语，保留明确对比及单独追问旧值的来源保护', () => {
  for (const q of ['缺项可再查本范围原文。旧聊天和当前记忆中的位置一致吗？',
    '请对比更正前后的说法，排除副册、旧值和建议。', '能否对比旧值与现行值？',
    '原文权限关闭，旧版和现在分别写了什么？', '可以查一下原文和现行记录是否一致吗？',
    '先前放在哪儿，现在放在哪儿？', '以前的和当前的版本有哪些区别？', '请比较新旧说法。']) {
    assert.equal(startComparison(q)?.target, 'compare', q);
  }
  for (const q of ['第 1 版写的是什么？', '原先叫什么？', '更正前的值是多少？',
    '可补查原文。旧值是什么？', '上一版是谁负责？']) assert.equal(startComparison(q)?.target, 'past', q);
  for (const q of ['需要时可查原文。用 JSON 格式对比旧版和现在的安排。', '以前说过的署名原话是什么？',
    '旧版正文在哪里查看？', '把旧记录改成新版好吗？顺便写一封信。']) assert.equal(startComparison(q), undefined, q);
});

test('只列本轮返回的来源，拒绝越界编号或自由改写，原文许可和实际有无引文分别判定', () => {
  const c = startComparison(question);
  collectChat(c, '用户：\n我把它放在窗台。\n\n助手：\n收到。');
  assert.equal(comparisonReceipt(c, true), undefined);
  collectFacts(c, [corrected, { key: 'other', revision: 1, manualAction: 'manual_add', text: '其他条目。' }]);
  const open = comparisonReceipt(c, true), closed = comparisonReceipt(c, false);
  const answer = open.render('{"current":[1,1,99],"chat":[1]}');
  assert.match(answer, /旧聊天原文\n> 我把它放在窗台。/);
  assert.match(answer, /第 2 版）\n> 现行位置是书架。/);
  assert.equal(answer.split(revisionAccessNote).length, 2);
  assert.match(answer, /旧聊天里的原话，还是.*更正前.*正文？$/u);
  assert.doesNotMatch(answer, /其他条目|收到/);
  assert.doesNotMatch(closed.instruction + closed.render('{"current":[1],"chat":[1]}'), /窗台/);
  assert.match(closed.render('{}'), /关闭了原文读取/);
  assert.match(open.render('{"chat":[99]}'), /取得了聊天片段，其中未能核实/);
  for (const json of ['从窗台改成书架', '{"chat":["窗台"],"current":[999]}', 'null']) assert.doesNotMatch(open.render(json), /窗台|书架/);
  const fresh = startComparison(question);
  collectFacts(fresh, [corrected]);
  assert.match(comparisonReceipt(fresh, true).render('{}'), /没有读到.*聊天片段/);
  collectFacts(c, [{ ...corrected, revision: 3, manualAction: 'manual_undo' }, corrected]);
  assert.equal(comparisonReceipt(c, true), undefined);
});

test('来源选择在成功答复后显示，中间的判断、错误或中断不能冒充回复', async () => {
  const c = startComparison(question);
  collectFacts(c, [corrected]);
  const receipt = comparisonReceipt(c, false);
  const message = text => [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } }];
  const finish = kind => ({ type: 'finish', reason: { kind } });
  const tool = { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'recall' } };
  const run = (chunks, selected = receipt) => Array.fromAsync(comparisonStream(chunks, selected));
  const json = '{"current":[1],"chat":[]}';
  const done = await run([...message(json), finish('stop')]);
  assert.equal(done[1].text, done[2].block.text);
  assert.equal(done[1].text, receipt.render(json));
  for (const kind of ['error','length','tool-calls']) assert.deepEqual(await run([...message(json), finish(kind)]), [finish(kind)]);
  assert.deepEqual(await run([...message('猜测'), tool, finish('stop')]), [tool, finish('stop')]);
  assert.deepEqual(await run([...message('猜测'), tool, finish('tool-calls')], null), [tool, finish('tool-calls')]);
  assert.equal((await run([...message('没有查到'), finish('stop')], null))[1].text, '没有查到');
  await assert.rejects(Array.fromAsync(comparisonStream([...message(json), finish('stop')], receipt, AbortSignal.abort())), /abort/i);
});

test('回复核验逐事件透传，按最终可见文本判断，保留分块、推理和结束元数据', async () => {
  const answer = { current: '雾港' };
  const finish = { type: 'finish', reason: { kind: 'stop' }, usage: { outputTokens: 8 } };
  const events = [
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '灯塔' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'block-start', index: 2, blockType: 'text' },
    { type: 'text-delta', index: 2, text: '港。' },
    { type: 'text-delta', index: 1, text: '目的地是雾' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '目的地是雾' } }, finish,
  ];
  let read = 0;
  async function* provider() { for (const event of events) { read++; yield event; } }
  const stream = verifyDecisionStream(provider(), answer);
  for (const [index, event] of events.entries()) {
    assert.equal((await stream.next()).value, event);
    assert.equal(read, index + 1, '首个文本增量不应等待模型完成');
  }
  assert((await stream.next()).done);

  const corrected = [
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '雾港' } },
    { type: 'text-delta', index: 1, text: '雾港' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '灯塔' } }, finish,
  ];
  const output = await Array.fromAsync(verifyDecisionStream(corrected, answer));
  assert.deepEqual(output.slice(0, 3), corrected.slice(0, 3));
  assert.equal(output.at(-2).block.text, '\n\n（服务核验：当前为雾港）');
  assert.equal(output.at(-1), finish);
});

test('核验不为工具回合、空回复、截断、错误或取消的生成添加尾注', async () => {
  const answer = { current: '雾港' };
  const partial = { type: 'text-delta', index: 0, text: '我先看一眼航线……' };
  const finish = kind => ({ type: 'finish', reason: { kind } });
  for (const events of [
    [finish('stop')], [partial], [partial, finish('length')], [partial, finish('error')],
    [partial, finish('tool-calls')], [partial, { type: 'block-end', index: 1, block: { type: 'tool-call' } }, finish('stop')],
  ]) {
    assert.deepEqual(await Array.fromAsync(verifyDecisionStream(events, answer)), events);
  }
  const aborted = verifyDecisionStream([partial, finish('stop')], answer, AbortSignal.abort());
  assert.equal((await aborted.next()).value, partial);
  await assert.rejects(aborted.next(), /abort/iu);
});
