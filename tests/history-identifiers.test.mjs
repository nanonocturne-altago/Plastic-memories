import { strict as assert } from 'node:assert';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { identifierInteriorTerm } from '../src/history-store.mjs';
import { bindChat } from './chat-fixture.mjs';
import { startMemory, tempDir } from './helpers.mjs';

const query = 'ash-r42-upper';
const otherPool = { 'x-fish-memory-pool': 'other' };
const roleplay = { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'bay', timelineId: 'a' }) };

test('编号初筛只在合法中间段中优先选择非年份数字段，再按长度和原顺序选择', () => {
  for (const [code, expected] of [
    ['ORD-2026-8841-v2', '8841'],
    ['ORD-2026-A87-v2', 'a87'],
    ['ORD.lot_1999_7Z.v2', '7z'],
    ['ORD-2026-2025-v2', '2026'],
    ['ORD-region-abc-v2', 'region'],
    ['ORD-region-A7-A123456-v2', 'a123456'],
    ['ORD-8B1-9A2-v2', '8b1'],
    ['ORD-2026-v2', '2026'],
    ['ORD-the-x-1-v2', undefined],
    ['PROJ-1234', undefined],
    ['A-1-B', undefined],
    ['T7', undefined],
  ]) assert.equal(identifierInteriorTerm(code), expected, code);
});

async function fixture(t) {
  const dir = await tempDir();
  const { call } = await startMemory(t, dir, { FISH_MEMORY_POOLS: 'fish,other', TZ: 'Asia/Shanghai' });
  const turn = async (turnId, user, day = '02', headers) => {
    const result = await call('/v1/turns', { sessionId: 'ids-' + turnId, turnId, user, assistant: '收到。',
      eventAt: '2026-10-' + day + 'T05:00:00Z' }, { headers });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  const search = async (args = {}, headers) => {
    const result = await call('/v1/history/search', { kind: 'turn', query, ...args }, { headers });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  return { turn, search, dir, call };
}

test('同年份订单优先显示完整编号，精确项和近似项跨页不重复', async t => {
  const { turn, search } = await fixture(t);
  const code = 'ORD-2026-8841-v2';
  await turn('order', '注文' + code + 'の記録', '01');
  for (let i = 0; i < 32; i++) await turn('year-' + i, '订单 ORD-2026-' + (9000 + i) + '-v2');
  await turn('revision', '旧版本 ORD-2026-8841-v1');
  const first = await search({ query: code });
  assert.equal(first.hits.length, 10);
  assert.equal(first.hits[0].turnId, 'order');
  assert.equal(first.hits[0].identifierMatch, 'exact');
  assert.ok(first.hits[0].excerpt.includes(code));
  const hits = [...first.hits];
  let cursor = first.nextCursor;
  while (cursor) {
    const next = await search({ query: code, cursor });
    assert.ok(next.hits.length && hits.length + next.hits.length <= 34);
    hits.push(...next.hits);
    cursor = next.nextCursor;
  }
  assert.equal(new Set(hits.map(hit => hit.documentId)).size, 34);
  assert.ok(hits.slice(1).every(hit => hit.identifierMatch === 'similar'));
});

test('两段编号紧贴中文、日文假名仍能定位完整原文，英文前后缀不算精确项', async t => {
  const { turn, search, call } = await fixture(t);
  const code = 'PROJ-1234';
  const examples = ['工单PROJ-1234完成', 'PROJ-1234の記録', 'かなPROJ-1234の記録'];
  for (const [i, text] of examples.entries()) await turn('exact-' + i, text, '01');
  for (const [i, text] of ['xPROJ-1234', 'PROJ-1234Z', 'PROJ-1234-old', 'PROJ_1234'].entries()) {
    await turn('near-' + i, text);
  }
  const { hits } = await search({ query: code });
  const exact = hits.filter(hit => hit.identifierMatch === 'exact');
  assert.deepEqual(exact.map(hit => hit.turnId).sort(), ['exact-0', 'exact-1', 'exact-2']);
  assert.deepEqual(hits.slice(0, 3), exact);
  for (const { documentId, offset, contentHash, excerpt, turnId } of exact) {
    const text = examples[Number(turnId.slice(-1))];
    assert.ok(excerpt.includes(text));
    const expanded = await call('/v1/history/expand', { documentId, offset, contentHash });
    assert.ok(expanded.body.text.includes(text));
  }
});

test('完整编号先于较新的同词异符记录，默认首页和单条查询均可直接找到', async t => {
  const { turn, search } = await fixture(t);
  await turn('target', '登记编号 ' + query, '01');
  for (let i = 0; i < 12; i++) await turn('other-' + i, '登记编号 ash_r42_upper');
  const first = await search();
  assert.equal(first.hits.length, 10);
  assert.equal(first.hits[0].turnId, 'target');
  assert.equal(first.hits[0].identifierMatch, 'exact');
  assert.ok(first.hits.slice(1).every(hit => hit.identifierMatch === 'similar'));
  assert.equal((await search({ limit: 1 })).hits[0].turnId, 'target');
  const reversed = await search({ query: 'ash_r42_upper', limit: 20 });
  assert.equal(reversed.hits.filter(hit => hit.identifierMatch === 'exact').length, 12);
  assert.equal(reversed.hits.at(-1).turnId, 'target');
  assert.ok((await search({ query: '登记编号' })).hits.every(hit => !('identifierMatch' in hit)));
});

test('完整编号按边界核对原文，跳过前面的局部命中，摘要与展开使用同一字符位置', async t => {
  const { turn, search, call, dir } = await fixture(t);
  for (const [i, value] of ['x' + query, query + '2', 'sub-' + query, query + '_old',
    query + '.bak', query.toUpperCase(), 'ash.r42.upper'].entries()) await turn('near-' + i, value);
  const prefix = '错误 ' + query + '-old ' + '🌊'.repeat(420) + '正确编号';
  await turn('target', prefix + query + '已登记。', '01');
  const { hits } = await search({ query: '  ' + query + '  ' });
  assert.deepEqual(hits.filter(hit => hit.identifierMatch === 'exact').map(hit => hit.turnId), ['target']);
  const { documentId, offset, excerpt, contentHash } = hits[0];
  assert.ok(excerpt.includes('正确编号' + query + '已登记'));
  assert.equal(offset, Array.from('用户：\n' + prefix).length - 60);
  const expanded = await call('/v1/history/expand', { documentId, offset, contentHash });
  assert.ok(expanded.body.text.includes('正确编号' + query + '已登记'));
  const folder = join(dir, 'archive', 'contexts', 'real');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '2026-09-30.md'), '上一代 ' + query + '.');
  const archive = (await search({ kind: 'archive', date: '2026-09-30' })).hits;
  assert.equal(archive.length, 1);
  assert.equal(archive[0].identifierMatch, 'exact');
  assert.equal((await search({ date: '2026-10-02' })).hits.some(hit => hit.identifierMatch === 'exact'), false);
});

test('编号分页跨过精确项后继续全文排序，无重漏，游标绑定筛选条件、池和剧情线', async t => {
  const { turn, search, call } = await fixture(t);
  for (let i = 0; i < 5; i++) await turn('hit-' + i, query + ' ' + query, i < 2 ? '01' : '02');
  for (let i = 0; i < 7; i++) await turn('near-' + i, i % 2 ? 'ash_r42_upper' : 'ash r42', '03');
  await turn('private', query, '04', otherPool);
  await turn('story', query, '04', roleplay);
  const all = (await search({ limit: 30 })).hits;
  assert.equal(all.length, 12);
  assert.ok(all.slice(0, 5).every(hit => hit.identifierMatch === 'exact'));
  assert.ok(all.slice(5).every(hit => hit.identifierMatch === 'similar'));
  assert.equal(all[0].date, '2026-10-02');
  assert.equal(all[4].date, '2026-10-01');
  for (const limit of [1, 3, 5, 8]) {
    const pages = [];
    let cursor;
    do {
      const page = await search({ cursor, limit });
      pages.push(...page.hits);
      assert.ok(page.hits.length && pages.length <= all.length);
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(pages, all);
  }
  for (const limit of [1, 6]) {
    const cursor = (await search({ limit })).nextCursor;
    for (const [params, headers] of [[{ query: 'ash_r42_upper' }], [{ date: '2026-10-02' }], [{ kind: 'archive' }],
      [{}, otherPool], [{}, roleplay]]) {
      assert.equal((await call('/v1/history/search', { query, kind: 'turn', cursor, ...params }, { headers })).status, 400);
    }
  }
  assert.deepEqual((await search({}, otherPool)).hits.map(hit => hit.turnId), ['private']);
  assert.deepEqual((await search({}, roleplay)).hits.map(hit => hit.turnId), ['story']);
});

test('无可用分词、编号紧接中文和只命中近似项时仍能查阅并续页', async t => {
  const { turn, search } = await fixture(t);
  for (const code of ['A-1', 'x_y', 'T7', '4821', 'a.bc']) {
    await turn('code-' + code, '登记' + code + '完成', '01');
    await turn('prefix-' + code, '编号 ' + code + '0');
    await turn('near-' + code, '记录 ' + code.replace(/[._-]/g, ' ').toLowerCase() + '-v2');
    const { hits } = await search({ query: code, limit: 1 });
    assert.equal(hits[0].turnId, 'code-' + code);
    assert.equal(hits[0].identifierMatch, 'exact');
  }
  const first = await search({ query: 'A-1', limit: 1 });
  assert.ok(first.nextCursor);
  const rest = await search({ query: 'A-1', cursor: first.nextCursor });
  assert.equal(rest.hits[0].turnId, 'prefix-A-1');
  assert.equal(rest.hits[0].identifierMatch, 'similar');
  assert.equal(rest.nextCursor, null);
  await turn('near-only', 'ash_r42_upper');
  const fallback = await search();
  assert.equal(fallback.hits[0].turnId, 'near-only');
  assert.equal(fallback.hits[0].identifierMatch, 'similar');
});

test('DSH 原文工具仅在获准时提供完整编号命中，并能按命中位置展开', async t => {
  const dir = await tempDir(), service = await startMemory(t, dir);
  const folder = join(dir, 'archive', 'contexts', 'real');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'target.md'), '原文前段' + '🦦'.repeat(500) + query + '已签收');
  await writeFile(join(folder, 'near.md'), 'ash_r42_upper');
  const denied = await bindChat(t, false, { service });
  const allowed = await bindChat(t, false, { service, id: 'reader', allowHistoryRead: true });
  await denied.chat('查一下编号', async tools => assert.equal(tools.has('fish_search_history'), false));
  await allowed.chat('查一下编号', async (tools, agent) => {
    const invoke = async (name, args) => JSON.parse(await tools.get(name).execute(args,
      { agent, callId: name, signal: AbortSignal.timeout(3000) }));
    const { hits } = await invoke('fish_search_history', { query, limit: 1 });
    const { documentId, offset, identifierMatch } = hits[0];
    assert.equal(identifierMatch, 'exact');
    assert.ok(offset > 0);
    const page = await invoke('fish_expand', { documentId, offset });
    assert.ok(page.text.includes(query + '已签收'));
    assert.equal(page.contentHash, hits[0].contentHash);
  });
});
