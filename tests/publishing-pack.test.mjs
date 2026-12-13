import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectProperty, reviewNamedClaim } from '../dsh/memory-contract.mjs';
import { draftPageTitle } from '../dsh/page-language.mjs';
import { asksForShortDecision, standaloneMemoryQuestion } from '../dsh/query-intent.mjs';
import { loadConfig } from '../src/config.mjs';
import { normalizeDecisionQuery, otherObject, questionTopics } from '../src/retrieval.mjs';
import { openStore, terms } from '../src/store.mjs';
import { setPublishingCompat, startMemory, tempDir, token } from './helpers.mjs';

for (const value of [undefined, '0', '1']) {
  test('出版规则与通用召回 · ' + (value ?? '未设置'), async t => {
    setPublishingCompat(t, value);
    const env = value === undefined ? {} : { FISH_MEMORY_PUBLISHING_COMPAT: value };
    const enabled = value === '1';
    assert.equal(loadConfig({ ...env, FISH_MEMORY_TOKEN: token }).publishingCompat, enabled);
    assert.equal(normalizeDecisionQuery('封面落款确定了吗'), enabled ? '封面署名是什么' : '封面落款是什么');
    assert.deepEqual(questionTopics('寄送《微光》的样书之前，先要完成哪道工序？'),
      [enabled ? '《微光》寄样前一道工序' : '《微光》寄送样书前一道工序']);
    assert.equal(otherObject('其他刊物'), enabled);
    assert.equal(standaloneMemoryQuestion('封签词是什么？'), enabled);
    assert.equal(standaloneMemoryQuestion('我们的约定是什么？'), true);
    assert.equal(asksForShortDecision('《北岸》的署名是什么？'), enabled);
    assert.equal(asksForShortDecision('只答当前答案。'), true);
    assert.equal(draftPageTitle('帮我整理《北岸》的刊物认识页'), enabled ? '北岸' : undefined);
    assert.equal(draftPageTitle('帮我整理《北岸》的项目认识页'), '北岸');
    for (const [words, attribute] of [['的封面落款', '署名'], ['的首印册数', '首印量'],
      ['的展场地点', '展场地点'], ['的开幕时间', '开幕时间'], ['的封面颜色', '封面颜色'],
      ['的封签词', '封签词'], ['的装订暗号', '装订暗号'], ['这条剧情线中，通行暗号', '通行暗号']]) {
      assert.deepEqual(projectProperty('《北岸》' + words + '待定。'), enabled ? { title: '北岸', attribute } : null);
    }
    const source = '《交班》的编号是七号。';
    const evidence = [{ speaker: 'user', quote: source }];
    assert.equal(reviewNamedClaim('《交班》的编号为七号', evidence, source), 'ok');
    assert.equal(reviewNamedClaim('《另一班》的编号为七号', evidence, source), 'mismatch');

    const { call } = await startMemory(t, await tempDir(), env);
    const remember = async (key, text) => {
      const result = await call('/v1/remember', { key, requestId: key, kind: 'fact', text,
        sessionId: 'fieldwork', turnId: key, sources: { user: text }, evidence: [{ speaker: 'user', quote: text }] });
      assert.equal(result.body.changed, true, JSON.stringify(result.body));
    };
    const current = async query => {
      const { status, body } = await call('/v1/context', { query, allowHistoryEvidence: false });
      assert.equal(status, 200);
      return body;
    };
    const owner = '巡检小组的接班人是小杨。';
    await remember('handover', owner);
    const recall = await current('巡检小组的接班人是谁？');
    assert.deepEqual(recall.memories.map(row => row.key), ['handover']);
    assert(recall.memories[0].evidence.some(item => item.speaker === 'user' && item.status === 'verified' && item.quote === owner));

    await remember('copies', '《桥湾》的首印改为十七册，旧的十二册作废。');
    const copies = await current('《桥湾》现在的首印量是多少册？');
    assert.deepEqual(copies.topicCoverage?.map(item => item.topic) ?? [], enabled ? ['《桥湾》首印量'] : []);
    if (enabled) assert.doesNotMatch(copies.context, /十二册/u);
  });
}

test('关闭后按普通键召回，重新启用时沿用已遗忘事实的旧槽位', async t => {
  setPublishingCompat(t, '1');
  const path = join(await tempDir(), 'toggle.sqlite');
  const write = (store, key, text, extra = {}) => store.remember({ key, text, kind: 'fact', requestId: key,
    importance: 0.5, eventAt: '2026-11-01T08:00:00Z', ...extra });
  const shared = '《沙洲》的封面署名为';
  const on = openStore(path);
  try {
    write(on, 'one', shared + '「溪云」。');
    write(on, 'two', shared + '「青木」。');
    write(on, 'forgotten', '《北桥》的封面署名为「阿森」。');
    assert.deepEqual(on.keywords(terms('沙洲')), []);
  } finally { on.close(); }

  const off = openStore(path, { publishingCompat: false });
  try {
    assert.deepEqual(new Set(off.keywords(terms('沙洲')).map(row => row.key)), new Set(['one', 'two']));
    assert.equal(off.forget({ expectedRevision: 1, key: 'forgotten', requestId: 'forget' }).changed, true);
    assert.equal(write(off, 'three', '《白塔》的首印量为三册。').changed, true);
  } finally { off.close(); }

  const reopened = openStore(path);
  try {
    assert.deepEqual(reopened.keywords(terms('沙洲')), []);
    assert.equal(write(reopened, 'alias', '《北桥》的封面落款待定。', { origin: 'dsh-extracted' }).changed, false);
    assert.equal(reopened.detail('forgotten').current.deleted, true);
    assert.equal(write(reopened, 'new-print', '《白塔》的首印册数改为六册。', { origin: 'dsh-extracted' }).key, 'three');
  } finally { reopened.close(); }
});

test('示例环境的出版开关、超时及重排协议与服务和 Compose 默认值一致', async () => {
  const sample = parseEnv(await readFile(new URL('../.env.example', import.meta.url), 'utf8'));
  const compose = await readFile(new URL('../compose.yaml', import.meta.url), 'utf8');
  const defaults = loadConfig({ FISH_MEMORY_TOKEN: token });
  for (const [name, value] of Object.entries({ PUBLISHING_COMPAT: Number(defaults.publishingCompat),
    VECTOR_TIMEOUT_MS: defaults.vectorTimeout, RERANK_TIMEOUT_MS: defaults.rerankTimeout,
    RERANK_PROTOCOL: defaults.rerankProtocol, RERANK_MODEL: defaults.rerankModel || '' })) {
    const key = 'FISH_MEMORY_' + name;
    assert.equal(sample[key], String(value), key);
    assert(compose.includes(key + ': $' + '{' + key + ':-' + value + '}'), key);
  }
});
