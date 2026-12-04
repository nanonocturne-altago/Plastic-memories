import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { reviewWrites } from '../dsh/write-review.mjs';
import { unsupportedPrecision } from '../dsh/memory-contract.mjs';
import { setPublishingCompat, startMemory, tempDir } from './helpers.mjs';

const story = { mode: 'roleplay', worldId: 'harbor', timelineId: 'main' };
const headers = { 'x-fish-memory-context': JSON.stringify(story) };
const proof = quote => [{ speaker: 'user', quote }];
function reviewer(decide) {
  return { prepareCall: async () => ({ config: {}, async *stream(req) {
    const out = decide(JSON.parse(req.messages[0].content[0].text));
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify(out) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }) };
}

test('写前核对分别保留当前回合地点与动作，并将存储正文绑定到可选的原句', async () => {
  const user = '我们改约在木台。叶西把签纸收入封套。下一场先不要往下写。';
  const assistant = '叶西把封套交给了船长。';
  const pick = reviewer(({ storySources }) => {
    assert(storySources.every(s => s.speaker === 'user'));
    return { approved: [], meeting: storySources.findIndex(s => s.quote === '我们改约在木台。'),
      progress: storySources.findIndex(s => s.quote === '叶西把签纸收入封套。') };
  });
  const rows = await reviewWrites(pick, {}, story, { user, assistant }, [], new AbortController().signal, true);
  assert.deepEqual(rows.map(r => [r.metadata.relation, r.evidence[0].quote]), [
    ['story.meeting', '我们改约在木台。'], ['story.progress', '叶西把签纸收入封套。']]);
  assert(rows[1].text.includes('叶西') && !rows[1].text.includes('木台'));
});

test('即使复核员误批，也不把单次经历或受邀者改写为总数和动作主体', async () => {
  const user = '今天我们看过一次小样。我在考虑邀请小林，还没给他发出邀请。';
  const rows = ['我们只做过一次校样。', '用户考虑邀请小林，小林仍在考虑中。', '用户在考虑邀请小林。']
    .map((text, i) => ({ text, key: 'candidate.' + i, kind: 'fact', evidence: proof(user) }));
  const reviewed = await reviewWrites(reviewer(() => ({ approved: [0, 1, 2] })), {}, { mode: 'real' },
    { user, assistant: '' }, rows, new AbortController().signal);
  assert.deepEqual(reviewed.map(r => r.key), ['candidate.2']);
  assert.equal(unsupportedPrecision('两人一共做过两次。', proof('我们总共做过2次。')), false);
  const broken = reviewer(() => ({ approved: [23] }));
  await assert.rejects(reviewWrites(broken, {}, story, { user, assistant: '' }, rows, new AbortController().signal));
});

test('当前剧情进度按来源时间与范围召回，后到的旧动作及新地点均不会覆盖它', async t => {
  const service = await startMemory(t, await tempDir());
  async function write(turnId, kind, relation, text, scope = story) {
    const eventAt = '2026-01-' + turnId.padStart(2, '0') + 'T09:00:00Z';
    const result = await service.call('/v1/remember', { requestId: randomUUID(), key: 'test.' + turnId, kind, text,
      origin: 'dsh-extracted', eventAt, sessionId: 'test-scope', turnId, metadata: { relation },
      evidence: proof(text), sources: { user: text } }, { headers: { 'x-fish-memory-context': JSON.stringify(scope) } });
    assert(result.status < 300, JSON.stringify(result.body));
  }
  await write('2', 'event', 'story.progress', '叶西把签纸收入封套。');
  await write('1', 'event', 'story.progress', '叶西合上了账本。');
  await write('4', 'fact', 'story.meeting', '两人改约在长亭。');
  await write('5', 'event', 'story.progress', '海员拉起了风帆。', { ...story, timelineId: 'side' });
  for (const allowHistoryEvidence of [false, true]) {
    const result = await service.call('/v1/context', { query: '这章最后具体写到哪里？', allowHistoryEvidence }, { headers });
    assert.equal(result.body.memories[0].text, '叶西把签纸收入封套。');
    assert.match(result.body.timelineGuidance, /签纸收入封套/u);
    assert.doesNotMatch(result.body.context, /风帆/u);
  }
  const real = await service.call('/v1/context', { query: '这章最后具体写到哪里？' });
  assert.equal(real.body.timelineGuidance, undefined);
});

test('地点改约仅保存用户确认的地点，切回剧情的指令不能推进场景', async () => {
  const sources = { user: '回到北岸。桥头封闭，我们把集合地点改到南台。', assistant: '' };
  const mixed = { key: 'scene.old', kind: 'event', text: '集合地点改到南台，旧场景停在打开柜门。' };
  const mistaken = reviewer(({ storySources }) => ({ approved: [0], meeting: null, progress: storySources[0]?.id }));
  const signal = new AbortController().signal;
  for (const deriveStory of [false, true]) {
    const rows = await reviewWrites(mistaken, {}, story, sources, [mixed], signal, deriveStory);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].metadata.relation, 'story.meeting');
    assert.equal(rows[0].text, '双方把集合地点改到南台。');
    assert.notEqual(rows[0].key, mixed.key);
  }
});

test('写作计划与角色分工不进入进度，即使模型将它们误标为最新动作', async () => {
  for (const text of ['今晚先写两人到码头这一节。', '一人负责挑夹页，另一人负责封盒。']) {
    const wrong = reviewer(() => ({ approved: [], progress: 's0', meeting: null }));
    const facts = await reviewWrites(wrong, {}, story, { user: text, assistant: '' }, [], new AbortController().signal, true);
    assert.deepEqual(facts, []);
  }
});

test('地点来源不能是切线提示，截取复句前半部分仍保留同句随后发生的动作', async () => {
  const sources = { user: '回到西岸。雨停了，一只鸟落在檐上。', assistant: '' };
  const model = reviewer(({ storySources }) => ({ approved: [], meeting: storySources[0].id,
    progress: storySources.find(s => s.quote === '雨停了').id }));
  const facts = await reviewWrites(model, {}, story, sources, [], new AbortController().signal, true);
  assert.deepEqual(facts.map(f => [f.metadata.relation, f.text]), [['story.progress', '雨停了，一只鸟落在檐上。']]);
});

test('原句中的单人计数即使被初次提取遗漏也进入复核，疑问和设想不补写', async () => {
  const accept = reviewer(({ candidates }) => ({ approved: candidates.map((_, i) => i) }));
  const fact = '我独自录了四遍回声，都在关窗时完成。';
  const user = fact + '我自己录了六遍吗？如果我一个人再试两次呢？';
  const rows = await reviewWrites(accept, {}, { mode: 'real' }, { user, assistant: '' }, [], new AbortController().signal, false, true);
  assert.deepEqual(rows.map(f => [f.text, f.evidence[0].quote]), [['用户独自录了四遍回声，都在关窗时完成。', fact]]);
});

test('剧情正文排除助手关于存库的附注，独立地点按事件顺序传给问答', async t => {
  const svc = await startMemory(t, await tempDir());
  const sources = { user: '卓园盖上了石板。', assistant: '集合点改到长台的记忆未保存成功。' };
  const contaminated = { key: 'old.note', kind: 'event', text: sources.user + sources.assistant, evidence: proof(sources.user) };
  const rows = await reviewWrites(reviewer(() => ({ approved: [0] })), {}, story, sources, [contaminated], new AbortController().signal);
  assert.deepEqual(rows, []);
  for (const [num, text] of [[2, '两人改在松台碰头。'], [1, '原约在白池。']]) {
    const res = await svc.call('/v1/remember', { requestId: randomUUID(), key: 'place.' + num, kind: 'fact', text,
      origin: 'dsh-extracted', eventAt: '2026-01-0' + num + 'T10:00:00Z', sessionId: 'place-test', turnId: String(num),
      metadata: { relation: 'story.meeting' }, evidence: proof(text), sources: { user: text } }, { headers });
    assert.equal(res.status, 200);
  }
  const got = await svc.call('/v1/context', { query: '当初约哪里集合，现在约哪里？' }, { headers });
  assert.deepEqual(got.body.memories.slice(0, 2).map(row => row.text), ['两人改在松台碰头。', '原约在白池。']);
  assert.match(got.body.timelineGuidance, /最近.{0,20}松台.*较早.{0,12}白池/u);
});

for (const setting of [undefined, '1']) test('写作安排不能占用进度类型，旧镜头词仅在开启兼容时补选 · ' +
  (setting ?? '未设置'), async t => {
  setPublishingCompat(t, setting);
  const signal = new AbortController().signal;
  const user = '树枝掉进了池水。传言仍无人证实。今天不写归还。';
  const input = [{ key: 'wrong', text: '今天不写归还。', kind: 'event', metadata: { relation: 'story.progress' }, evidence: proof('今天不写归还。') }];
  const pick = reviewer(({ storySources }) => ({ approved: [0], progress: storySources.find(s => s.quote === '今天不写归还。').id }));
  const rows = await reviewWrites(pick, {}, story, { user, assistant: '' }, input, signal, true);
  assert.deepEqual(rows.map(r => r.text), setting === '1' ? ['树枝掉进了池水。'] : []);
});

test('背景提取遗漏邀请时，仍复核动作主体和直接相邻的未发状态', async () => {
  const user = '我正在斟酌要不要请阿文配音；我还没有发出邀请。';
  const rows = await reviewWrites(reviewer(({ candidates }) => ({ approved: candidates.map((_, i) => i) })), {},
    { mode: 'real' }, { user, assistant: '' }, [], new AbortController().signal, false, true);
  assert.deepEqual(rows.map(r => r.text), ['用户正在斟酌要不要请阿文配音；用户还没有发出邀请。']);
  assert(unsupportedPrecision('这段声音由用户命名为夜笛。', proof('我们一起把这段声音叫作夜笛。')));
  assert(!unsupportedPrecision('用户把这段声音叫作夜笛。', proof('我们一起听过声音，我把这段声音叫作夜笛。')));
});

test('改约原因不推进暂缓的剧情，单人意向不变成唯一经历或他人意向', async () => {
  const user = '楼门封了，两人改约在九台。只是换地点。';
  const picked = reviewer(({ storySources }) => ({ approved: [], progress: storySources.find(s => s.quote === '楼门封了').id }));
  const rows = await reviewWrites(picked, {}, story, { user, assistant: '' }, [], new AbortController().signal, true);
  assert.deepEqual(rows.map(f => f.metadata.relation), ['story.meeting']);
  assert(unsupportedPrecision('双方的共同经历只有这次合唱这一件。', proof('今天一起唱了歌。')));
  assert(unsupportedPrecision('接洽人仍在考虑中。', proof('我在考虑邀请接洽人。')));
  assert(!unsupportedPrecision('接洽人仍在考虑中。', proof('我在考虑邀请接洽人。接洽人仍在考虑中。')));
});
