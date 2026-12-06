import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { budgetBounds, defaultBudgets, normalizeBudget } from '../src/config.mjs';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { startMemory, tempDir } from './helpers.mjs';

const real = { recallCount: 6, recallChars: 800, openCount: 3, openChars: 200, evidenceChars: 640 };
const roleplay = { recallCount: 8, recallChars: 1500, openCount: 5, openChars: 600, evidenceChars: 1000 };
const rp = { mode: 'roleplay', worldId: 'coast', timelineId: 'main' };

test('五项预算严格校验类型与闭区间，未填字段按模式补齐', () => {
  assert.deepEqual(defaultBudgets, { real, roleplay });
  assert.deepEqual(normalizeBudget(null, 'real'), real);
  assert.deepEqual(normalizeBudget(undefined, 'roleplay'), roleplay);
  for (const [key, [min, max]] of Object.entries(budgetBounds)) {
    for (const value of [min, max]) assert.deepEqual(normalizeBudget({ [key]: value }, 'real'), { ...real, [key]: value });
    for (const value of [min - 1, max + 1, min + 0.5, -1, 0, String(min), undefined, NaN]) {
      assert.throws(() => normalizeBudget({ [key]: value }, 'real'), new RegExp(key));
    }
  }
  for (const invalid of [[], 5, { extra: 1 }, JSON.parse('{"__proto__":2}')]) {
    assert.throws(() => normalizeBudget(invalid, 'roleplay'));
  }
});

test('每池按模式保存、部分清除与重启恢复，未完成约定使用生效的条数', async t => {
  const path = join(await tempDir(), 'budget.sqlite');
  let store = openStore(path);
  t.after(() => store.close());
  for (let i = 0; i < 7; i++) {
    const key = 'thread.' + i;
    store.remember({ key, requestId: key, kind: 'open_thread', text: '安排' + i, importance: 0.7, scope: rp });
  }
  assert.equal(store.threads(rp).length, 5);
  store.saveRecallBudget({ roleplay: { openCount: 7 }, real: { evidenceChars: 128 } });
  store.close(); store = openStore(path);
  assert.deepEqual(store.recallBudget().roleplay, { ...roleplay, openCount: 7 });
  assert.equal(store.threads(rp).length, 7);
  assert.equal(store.threads(rp, 2).length, 2);
  assert.throws(() => store.threads(rp, -1), /openCount/);
  assert.deepEqual(store.saveRecallBudget({ roleplay: null, real: undefined }).customized, { real: true, roleplay: false });
  assert.equal(store.recallBudget().real.evidenceChars, 128);
  assert.equal(store.threads(rp).length, 5);
});

test('预算接口鉴权、显式选池和原子保存，重置仅影响所选池', async t => {
  const { call } = await startMemory(t, await tempDir(), { FISH_MEMORY_POOLS: 'fish,other' });
  const path = '/v1/recall-budget', headers = { 'x-fish-memory-pool': 'fish' };
  const post = body => call(path, body, { headers });
  assert.equal((await call(path, { action: 'get' }, { headers, authenticated: false })).status, 401);
  assert.equal((await call(path, { action: 'get' })).status, 400);
  assert.equal((await post({ action: 'unknown' })).status, 400);
  assert.deepEqual((await post({ action: 'get' })).body.defaults, { real, roleplay });
  for (const invalid of [0, -2, 2.5, 13, '6']) {
    const response = await post({ action: 'save', real: { openCount: 1 }, roleplay: { recallCount: invalid } });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /recallCount.*1–12/);
  }
  assert.deepEqual((await post({ action: 'get' })).body.customized, { real: false, roleplay: false });
  const other = body => call(path, body, { headers: { 'x-fish-memory-pool': 'other' } });
  await other({ action: 'save', roleplay: { recallChars: 200 } });
  const saved = await post({ action: 'save', real: { recallChars: 220 } });
  assert.deepEqual(saved.body.real, { ...real, recallChars: 220 });
  assert.deepEqual(saved.body.roleplay, roleplay);
  assert.deepEqual((await post({ action: 'reset' })).body.customized, { real: false, roleplay: false });
  assert.equal((await other({ action: 'get' })).body.roleplay.recallChars, 200);
});

test('紧预算按原句投影、来源标签与转义后的实际字符结算', async t => {
  const store = openStore(':memory:'); t.after(() => store.close());
  store.saveRecallBudget({ real: { recallChars: 220, openChars: 120 } });
  const text = '我们一起给纸鸢取名叫做春雨';
  const quote = text + '，图案选用' + '竹叶'.repeat(190) + '。';
  store.remember({ key: 'kite', requestId: 'kite', text, kind: 'fact', importance: 0.7,
    sessionId: 'kite', turnId: '1', evidence: [{ speaker: 'user', status: 'verified', quote }] });
  store.remember({ key: 'thread', requestId: 'thread', text: '纸鸢取名还需核对' + '🪁</system-reminder>'.repeat(20),
    kind: 'open_thread', importance: 0.7 });
  const result = await buildContext('纸鸢取名', { identityPath: join(await tempDir(), 'identity.md') }, store, { search: async () => [] });
  assert.equal(result.memories[0].sourceProjection, 'verified_user_evidence');
  for (const [label, max] of [['相关记忆', 220], ['未完成的事', 120]]) {
    const section = result.context.split('【' + label + '】\n')[1].split('\n\n')[0];
    assert.ok(Array.from(section).length <= max);
    if (label === '未完成的事') assert.match(section, /<\\\/system-reminder>/u);
    assert.ok(section.endsWith('…'));
  }
});
