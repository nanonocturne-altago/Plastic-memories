import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { expandQuery, loadQueryLexicon, parseQueryLexicon } from '../src/query-lexicon.mjs';
import { normalizeDecisionQuery, questionTopics } from '../src/retrieval.mjs';
import { startMemory, tempDir } from './helpers.mjs';

const sample = new URL('../config/travel.example.json', import.meta.url);
const travel = await loadQueryLexicon(sample);
const bytes = value => Buffer.from(JSON.stringify(value));
const entry = (id, aliases, addSearchTerms) => ({ id, aliases, addSearchTerms });

test('v1 检查 UTF-8 字节、字段位置、数组预算、标识符和 Unicode 码点', async () => {
  assert.deepEqual(parseQueryLexicon(bytes(travel)), travel);
  for (const raw of [Buffer.from([0xff]), Buffer.from('null'), Buffer.alloc(65537), Buffer.from('{')]) {
    assert.throws(() => parseQueryLexicon(raw), /查询词表 \$/u);
  }
  const bad = [
    [{ schemaVersion: 2 }, '$.schemaVersion'], [{ id: '中文' }, '$.id'],
    [{ version: 2 ** 53 }, '$.version'], [{ locale: 'en' }, '$.locale'],
    [{ name: '🌍'.repeat(61) }, '$.name'], [{ entries: [] }, '$.entries'],
    [{ script: '' }, '$.script'], [{ entries: [null] }, '$.entries[0]'],
    [{ entries: [{ ...travel.entries[0], match: '.*' }] }, '$.entries[0].match'],
    [{ entries: [{ id: 'x', aliases: ['abc'] }] }, '$.entries[0].addSearchTerms'],
    [{ entries: [entry('x', [' '], ['xx'])] }, '$.entries[0].aliases[0]'],
    [{ entries: [entry('x', ['a\nb'], ['xx'])] }, '$.entries[0].aliases[0]'],
    [{ entries: [entry('x', ['aa'], ['🌍'.repeat(25)])] }, '$.entries[0].addSearchTerms[0]'],
    [{ entries: [entry('x', ['aa'], Array(5).fill('xx'))] }, '$.entries[0].addSearchTerms'],
    [{ entries: [entry('x', Array(201).fill('aa'), ['xx'])] }, '$.entries[0].aliases[200]'],
    [{ entries: [entry('x', ['aa'], ['xx']), entry('y', ['aa'], ['yy'])] }, '$.entries[1].aliases[0]'],
    [{ entries: [entry('x', ['aa'], ['xx']), entry('x', ['bb'], ['yy'])] }, '$.entries[1].id'],
  ];
  for (const [invalid, field] of bad) assert.throws(() => parseQueryLexicon(bytes({ ...travel, ...invalid })),
    error => error.message.includes(field + '：'), field);
  assert.equal(parseQueryLexicon(bytes({ ...travel, name: '🌍'.repeat(60) })).name.length, 120);
  const exact = Buffer.alloc(65536, 32);
  (await readFile(sample)).copy(exact);
  assert.deepEqual(parseQueryLexicon(exact), travel);
  const file = join(await tempDir(), 'large.json');
  await writeFile(file, Buffer.concat([exact, Buffer.from(' ')]));
  await assert.rejects(loadQueryLexicon(file), /64 KiB/u);
});

test('包名、别名和追加词拒绝首尾空白，允许内部空格', () => {
  for (const value of [' 旅行', '旅行 ', '　旅行', '旅行　']) {
    for (const [invalid, path] of [
      [{ ...travel, name: value }, '$.name'],
      [{ ...travel, entries: [entry('x', [value], ['住宿'])] }, '$.entries[0].aliases[0]'],
      [{ ...travel, entries: [entry('x', ['住宿'], [value])] }, '$.entries[0].addSearchTerms[0]'],
    ]) assert.throws(() => parseQueryLexicon(bytes(invalid)), error => error.message.includes(path + '：'));
  }
  const pack = { ...travel, name: '旅行 A', entries: [entry('x', ['New York'], ['纽约 住宿'])] };
  assert.deepEqual(parseQueryLexicon(bytes(pack)), pack);
});

test('只匹配原问句一次，按声明顺序追加字面词并保留查询预算', () => {
  const meta = '.*+?^$' + '{}()|[]\\';
  const pack = parseQueryLexicon(bytes({ ...travel, entries: [
    entry('plus', ['C++'], ['编译语言', '开发工具']),
    entry('meta', [meta], ['开发工具', '文本匹配']),
    entry('chain', ['编译语言'], ['二次触发']),
  ] }));
  const expand = q => expandQuery(pack, q);
  assert.deepEqual(expand(meta + ' 和 C++'), { lexiconId: 'travel-zh', lexiconVersion: 1,
    matchedEntryIds: ['plus', 'meta'], addedTerms: ['编译语言', '开发工具', '文本匹配'] });
  assert.deepEqual(expand('C++').matchedEntryIds, ['plus']);
  assert.deepEqual(expand(meta).matchedEntryIds, ['meta']);
  assert.deepEqual(expand('C-- 和 .*').matchedEntryIds, []);
  assert.deepEqual(expand('查'.repeat(513) + ' C++').addedTerms, []);
  assert.deepEqual(expandQuery(pack, 'C++', Array.from({ length: 32 }, (_, i) => 'w' + i)).addedTerms, []);
  assert.equal(normalizeDecisionQuery('封面落款确定了吗', false), '封面落款是什么');
  assert.equal(normalizeDecisionQuery('封面落款确定了吗'), '封面署名是什么');
  assert.deepEqual(questionTopics('寄送《微光》的样书之前，先要完成哪道工序？', false), ['《微光》寄送样书前一道工序']);
});

for (const mode of ['关键词', '重排', '重排失败回退']) test('按池扩词、范围、证据与原文授权 · ' + mode, async t => {
  const dir = await tempDir(), folder = join(dir, 'config', 'lexicons');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'fish.json'), bytes({ ...travel, entries: [...travel.entries,
    entry('ambiguous', ['印量'], ['首印量']), entry('short', ['鱼', '未'], ['住宿地点'])] }));
  const env = { FISH_MEMORY_POOLS: 'other', FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: '1' };
  const sent = [];
  if (mode !== '关键词') {
    const server = createServer(async (request, response) => {
      const parts = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      sent.push(body.query);
      if (mode === '重排失败回退') { response.writeHead(503).end(); return; }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results: body.documents.map((text, index) =>
        ({ index, relevance_score: text.includes('集合地点') ? 0.1 : 0.9 })) }));
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => server.close());
    Object.assign(env, { FISH_MEMORY_RERANK_URL: 'http://127.0.0.1:' + server.address().port, FISH_MEMORY_RERANK_MODEL: 'test' });
  }
  const { call } = await startMemory(t, dir, env);
  const story = id => ({ 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'w', timelineId: id }) });
  const other = { 'x-fish-memory-pool': 'other' };
  const write = async (key, text, headers = {}) => {
    assert.equal((await call('/v1/remember', { key, text, requestId: key }, { headers })).status, 200);
  };
  await write('inn', '岚溪春游的住宿地点已改订苔纹旅舍。');
  await write('meet', '岚溪春游的集合地点现已撤回。');
  await write('other', '岚溪春游的住宿地点是青帆公寓。', other);
  await write('east', '岚溪春游的住宿地点是铜叶驿。', story('east'));
  await write('west', '岚溪春游的住宿地点是银螺驿。', story('west'));
  await write('print', '《青栀》的首印量是三百册。');
  await call('/v1/turns', { sessionId: 'history', turnId: '1', user: '岚溪春游的住宿地点改为原文独有房号七三。', assistant: '收到' });
  const context = async (query, headers = {}, extra = {}) => {
    const r = await call('/v1/context', { query, allowHistoryEvidence: false, ...extra }, { headers });
    assert.equal(r.status, 200); return r.body;
  };
  const query = '岚溪春游，最后落脚的地儿叫什么？';
  for (const [headers, key] of [[{}, 'inn'], [story('east'), 'east'], [story('west'), 'west']]) {
    const v = await context(query, headers);
    assert.deepEqual(v.memories.map(row => row.key), [key]);
    assert.deepEqual(v.trace.lexicon.addedTerms, ['住宿地点']);
    assert.deepEqual(v.trace.candidates.find(row => row.key === key).lexiconTerms, ['住宿地点']);
    assert(!v.trace.candidates.some(row => ['other','east','west','inn'].includes(row.key) && row.key !== key));
    assert(!v.historyEvidence && !v.trace.sourcePointerCheck && !v.context.includes('原文独有'));
    if (mode !== '关键词') {
      assert.equal(v.strategy, mode === '重排' ? 'broad_then_rerank' : 'conservative_fallback');
      assert.equal(sent.at(-1), query);
    }
  }
  const foreign = await context(query, other);
  assert.equal(foreign.trace.lexicon, undefined);
  assert(foreign.trace.candidates.every(row => row.key === 'other'));
  for (const short of ['鱼？', '未？']) assert.deepEqual((await context(short)).trace.lexicon.addedTerms, []);
  const tool = await context(query, {}, { decisionOnlyFor: '岚溪春游的集合地点是哪儿？' });
  assert.deepEqual(tool.trace.lexicon.matchedEntryIds, []);
  const ambiguous = await context('这次加印的印量是多少？');
  assert(ambiguous.trace.candidates.some(row => row.key === 'print'));
  assert(!ambiguous.memories.some(row => row.key === 'print'), JSON.stringify(ambiguous.trace));
  assert.deepEqual((await context('这个方案有落脚点吗？')).trace.lexicon.matchedEntryIds, []);
});
