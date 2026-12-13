import { strict as assert } from 'node:assert';
import { mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHistoryService } from '../src/history.mjs';
import { historyId } from '../src/history-store.mjs';
import { tempDir, startMemory } from './helpers.mjs';
import { bindChat } from './chat-fixture.mjs';

test('归档分页锁定搜索或首页的版本，同长度改写、缩短和过期续页均不返回新版片段', async t => {
  const dir = await tempDir(), { call } = await startMemory(t, dir);
  const folder = join(dir, 'archive', 'contexts', 'real');
  await mkdir(folder, { recursive: true });
  const file = join(folder, '2026-12-01.md');
  const before = '旧海图' + '🌊'.repeat(150) + '甲'.repeat(50);
  const stamp = new Date('2026-12-01T08:00:00Z');
  await writeFile(file, before);
  await utimes(file, stamp, stamp);
  const search = await call('/v1/history/search', { query: '旧海图', kind: 'archive' });
  const { documentId, contentHash } = search.body.hits[0];
  assert.match(contentHash, /^[0-9a-f]{64}$/);
  const expand = (args = {}, options) => call('/v1/history/expand', { documentId, maxChars: 100, ...args }, options);
  const first = (await expand()).body;
  assert.equal(first.contentHash, contentHash);
  assert.equal(first.nextOffset, 100);
  const page = { contentHash, offset: first.nextOffset };
  const second = (await expand(page)).body;
  assert.equal(second.contentHash, contentHash);
  const last = (await expand({ ...page, offset: second.nextOffset })).body;
  assert.equal(first.text + second.text + last.text, before);
  assert.equal(last.nextOffset, null);
  assert.equal((await expand({ offset: first.nextOffset })).status, 409);
  assert.equal((await expand({ contentHash: 'malformed' })).status, 400);
  assert.equal((await expand(page, { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'w', timelineId: 't' }) } })).status, 404);
  await writeFile(file, before.replaceAll('甲', '乙'));
  await utimes(file, stamp, stamp);
  for (const args of [{ contentHash }, page]) {
    const response = await expand(args);
    assert.equal(response.status, 409);
    assert.equal(response.body.text, undefined);
  }
  assert.notEqual((await expand()).body.contentHash, contentHash);
  await writeFile(file, '新版本');
  assert.equal((await expand(page)).status, 409);
  assert.equal((await expand()).body.text, '新版本');
});

test('DSH 使用同轮首次搜索的版本，文件变化后禁止默默接续新页', async t => {
  const dir = await tempDir(), service = await startMemory(t, dir);
  const { chat } = await bindChat(t, false, { service, allowHistoryRead: true });
  const folder = join(dir, 'archive', 'contexts', 'real');
  await mkdir(folder, { recursive: true });
  const file = join(folder, '2026-12-01.md');
  await writeFile(file, '旧海图' + '甲'.repeat(210));
  await chat('请查一下旧海图的原文。', async (tools, agent) => {
    const invoke = (name, args) => tools.get(name).execute(args, { agent, callId: name, signal: AbortSignal.timeout(3000) });
    const hit = JSON.parse(await invoke('fish_search_history', { query: '旧海图' })).hits[0];
    const args = { documentId: hit.documentId, maxChars: 100 };
    const first = JSON.parse(await invoke('fish_expand', args));
    assert.equal(first.contentHash, hit.contentHash);
    await writeFile(file, '新海图' + '乙'.repeat(215));
    const next = await invoke('fish_expand', { ...args, offset: first.nextOffset });
    assert.match(next, /停止拼接/);
    assert.doesNotMatch(next, /乙/);
    const fresh = JSON.parse(await invoke('fish_search_history', { query: '新海图' })).hits[0];
    assert.notEqual(fresh.contentHash, first.contentHash);
    assert.match(JSON.parse(await invoke('fish_expand', { ...args, contentHash: fresh.contentHash })).text, /^新海图/);
  });
});

test('冷档召回丢弃越界分数，正常分数仍能读回同一页', async () => {
  const archiveDir = await tempDir();
  const conversation = '01234567-89ab-cdef-0123-456789abcdef';
  const folder = 'contexts/real/conversations/' + conversation + '/' + 'a'.repeat(64);
  const page = folder + '/2026-11-18-000001.md';
  const markdown = '当时一起核对了清单。';
  await mkdir(join(archiveDir, folder), { recursive: true });
  await writeFile(join(archiveDir, page), markdown);
  const payload = { source_path: page, document_id: historyId('archive', 'real', page),
    conversation_id: conversation, scope_key: 'real', page_hash: historyId(markdown), start: 0, end: markdown.length };
  const history = createHistoryService({ archiveDir });
  const recall = score => history.recallArchive('清单', [{ payload, score }]);
  for (const score of [-0.1, 1.5]) assert.deepEqual(await recall(score), []);
  assert.equal((await recall(1))[0].excerpt, markdown);
});

test('按词和本地日期检索回合与冷档，展开可分页且不混淆截断边界', async t => {
  const dir = await tempDir(), memory = await startMemory(t, dir, { TZ: 'Asia/Shanghai' }), { call } = memory;
  const user = '今天一起去了天文馆，记得木星条纹吗？' + '🌌'.repeat(180);
  await call('/v1/turns', { sessionId: 's1', turnId: '11', user, assistant: '记得，还看到了土星环。',
    eventAt: '2026-11-18T17:10:00Z', userTruncated: true });
  await call('/v1/archives/2026-11-17', { markdown: '# 看电影\n一起看了银翼杀手，并讨论了记忆。' }, { method: 'PUT' });
  const search = (await call('/v1/history/search', { kind: 'turn', query: '天文馆', date: '2026-11-19' })).body;
  assert.equal(search.hits.length, 1);
  assert.equal(search.hits[0].sessionId, 's1'); assert.equal(search.hits[0].turnId, '11');
  assert.equal(search.hits[0].truncated, true);
  assert.equal(search.coverage.turns, 1); assert.equal(search.coverage.archives, 2);
  assert.match(search.boundary, /未保存/);
  let offset = 0, expanded = '';
  do {
    const page = (await call('/v1/history/expand', { documentId: search.hits[0].documentId, offset, maxChars: 100 })).body;
    assert.equal(page.truncated, true); assert.equal(page.historical, true);
    expanded += page.text; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(expanded, `用户：\n${user}\n\n助手：\n记得，还看到了土星环。`);
  assert.doesNotMatch(expanded, /\uFFFD/);
  const cold = (await call('/v1/history/search', { query: '银翼杀手' })).body.hits;
  assert.equal(cold[0].kind, 'archive');
  assert.match((await call('/v1/history/expand', { documentId: cold[0].documentId })).body.text, /银翼杀手/);
  assert.equal((await call('/v1/history/search', { date: '2026-02-31' })).status, 400);
  assert.equal((await call('/v1/history/expand', { documentId: '../../identity.md' })).status, 400);
  assert.equal((await call('/v1/history/expand', { documentId: 'a'.repeat(64) })).status, 404);
  assert.equal((await call('/v1/history/expand', { documentId: cold[0].documentId, offset: 90000 })).status, 400);
  await memory.stop();
  const restarted = await startMemory(t, dir);
  assert.equal((await restarted.call('/v1/history/search', { kind: 'turn', query: '天文馆' })).body.hits[0].documentId, search.hits[0].documentId);
});

test('冷档外部更新和删除会同步', async t => {
  const dir = await tempDir(), archives = join(dir, 'archive');
  await mkdir(join(archives, '2026', '11'), { recursive: true });
  const file = join(archives, '2026', '11', '2026-11-17.md');
  await writeFile(file, '月亮代号 moonalpha');
  await writeFile(join(dir, 'private.md'), '不应出现 secretuniqueword');
  const linkCreated = await symlink(join(dir, 'private.md'), join(archives, 'linked.md'))
    .then(() => true, error => {
      if (process.platform === 'win32' && error.code === 'EPERM') return false;
      throw error;
    });
  const { call } = await startMemory(t, dir);
  assert.equal((await call('/v1/history/search', { query: 'moonalpha' })).body.hits.length, 0, '旧冷档不自动认作现实');
  const search = query => call('/v1/history/search', { query }, { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'legacy' }) } });
  const found = (await search('moonalpha')).body.hits;
  assert.equal(found.length, 1); assert.equal(found[0].date, '2026-11-17');
  await t.test('符号链接不会成为原文入口', async linkTest => {
    if (!linkCreated) return linkTest.skip('当前 Windows 用户没有创建符号链接的权限');
    assert.equal((await search('secretuniqueword')).body.hits.length, 0);
  });
  await writeFile(file, '太阳代号 solarbeta 与新的正文');
  assert.equal((await search('moonalpha')).body.hits.length, 0);
  assert.equal((await search('solarbeta')).body.hits.length, 1);
  await rm(file);
  assert.equal((await search('solarbeta')).body.hits.length, 0);
  assert.equal((await call('/v1/history/expand', { documentId: found[0].documentId })).status, 404);
});

test('历史搜寻可续页，同日同分按记录 ID 稳定排序，续页位置绑定原查询', async t => {
  const { call } = await startMemory(t, await tempDir());
  const date = '2026-11-22';
  for (let index = 0; index < 23; index++) {
    assert.equal((await call('/v1/turns', { sessionId: 'pagination', turnId: String(index + 1),
      user: '历史页测试 pagefixture ✦', assistant: '收到', eventAt: '2026-11-22T07:00:00Z' })).status, 200);
  }
  for (const query of ['', 'pagefixture', '✦']) {
    const whole = await call('/v1/history/search', { kind: 'turn', date, query, limit: 23 });
    assert.equal(whole.status, 200);
    assert.equal(whole.body.hits.length, 23);
    assert.equal(whole.body.nextCursor, null);
    const first = await call('/v1/history/search', { kind: 'turn', date, query, limit: 20 });
    assert.equal(first.status, 200);
    assert.equal(first.body.hits.length, 20);
    assert(first.body.nextCursor);
    const second = await call('/v1/history/search', { kind: 'turn', date, query, limit: 20, cursor: first.body.nextCursor });
    assert.equal(second.status, 200);
    assert.equal(second.body.hits.length, 3);
    assert.equal(second.body.nextCursor, null);
    const ids = rows => rows.map(row => row.documentId);
    assert.deepEqual(ids([...first.body.hits, ...second.body.hits]), ids(whole.body.hits));
    assert.equal(new Set(ids(whole.body.hits)).size, 23);
    assert.equal(second.body.coverage.turns, 23);
    const changed = await call('/v1/history/search', { date, query: 'changed', cursor: first.body.nextCursor });
    assert.equal(changed.status, 400);
    assert.equal((await call('/v1/history/search', { date, query, cursor: first.body.nextCursor }, { headers: {
      'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId:'seaside', timelineId:'main' }),
    } })).status, 400);
  }
  assert.equal((await call('/v1/history/search', { date, cursor: 'malformed' })).status, 400);
});

test('事实、召回和原文按同一个系统日历日期返回，存储保留绝对时间', async t => {
  const { call } = await startMemory(t, await tempDir(), { TZ: 'Asia/Shanghai' });
  const rows = [
    ['2026-11-20T15:59:00Z', '2026-11-20', '午夜前的琉璃凤尾'],
    ['2026-11-21T00:00:00+08:00', '2026-11-21', '午夜的青玉松枝'],
    ['2026-11-20T11:15:00-05:00', '2026-11-21', '午夜后的云石茶盏'],
  ];
  for (const [index, [eventAt, day, title]] of rows.entries()) {
    const key = `midnight-${index}`;
    const text = `双方在聊天中完成了${title}`;
    await call('/v1/remember', { requestId: key, key, kind: 'event', text, eventAt });
    await call('/v1/turns', { sessionId: 'midnight', turnId: key, user: text, assistant: '确认', eventAt });
    const current = (await call('/v1/memory?key=' + key)).body.current;
    assert.equal(current.eventAt, new Date(eventAt).toISOString());
    assert.equal(current.date, day);
    assert.equal((await call('/v1/memories?query=' + encodeURIComponent(title))).body.items[0].date, day);
    const recall = (await call('/v1/context', { query: title })).body;
    assert.equal(recall.memories.find(item => item.key === key)?.date, day);
    assert(recall.context.includes(`${day} ${text}`));
    const { hits } = (await call('/v1/history/search', { kind: 'turn', query: title, date: day })).body;
    assert.equal(hits[0].date, day);
    assert.equal(hits[0].eventAt, current.eventAt);
  }
});
