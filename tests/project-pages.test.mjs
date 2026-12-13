import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { draftPageTitle, requestedPageTitle } from '../dsh/page-language.mjs';
import { reviewNamedClaim } from '../dsh/memory-contract.mjs';
import { setPublishingCompat, startMemory, tempDir } from './helpers.mjs';

test('同回合的陈述、提问及省略刊名的引文分别核对对象、属性、值和状态', t => {
  setPublishingCompat(t, '1');
  const original = '《青屿》的封面署名用青栀。《远灯》的封面署名是什么？';
  const verify = (claim, quote, user = original, extra = []) =>
    reviewNamedClaim(claim, [{ speaker: 'user', quote }, ...extra], user);
  assert.equal(verify('《青屿》的署名是青栀', '封面署名用青栀'), 'ok');
  for (const claim of [
    '《远灯》的署名是青栀',
    '《青屿》的署名是远山',
    '《青屿》的封签词是青栀',
    '《青屿》的署名待定',
  ])
    assert.equal(verify(claim, '封面署名用青栀'), 'mismatch', claim);
  assert.equal(verify('《远灯》的署名是白芷', '署名是什么'), 'review');
  assert.equal(verify('《盐汀》的署名是秋蓝', '署名用秋蓝', '说到《盐汀》，署名用秋蓝。'), 'ok');
  assert.equal(verify('《栖潮》的署名待定', '《栖潮》的署名还没定', '《栖潮》的署名还没定。'), 'ok');
  assert.equal(
    verify('《栖潮》的署名撤回「南枝」', '《栖潮》的署名撤回「南枝」', '《栖潮》的署名撤回「南枝」。'),
    'ok'
  );
  assert.equal(
    verify('《盐汀》的署名是秋蓝', '就按这个', '就按这个', [
      { speaker: 'assistant', quote: '《盐汀》的署名用秋蓝。' },
    ]),
    'review'
  );
  assert.equal(verify('《盐汀》的署名是秋蓝', '我同意《盐汀》的署名用秋蓝', '我同意《盐汀》的署名用秋蓝。'), 'ok');
  assert.equal(
    verify('《盐汀》的署名是秋蓝', '《盐汀》的署名不要用「秋蓝」', '《盐汀》的署名不要用「秋蓝」。'),
    'mismatch'
  );
  assert.equal(verify('《盐汀》的署名是秋蓝', '还没想好', '还没想好。'), 'review');
});

test('写入回执、待核候选和正式事实分开，同一请求可重试', async (t) => {
  const dir = await tempDir(),
    { call } = await startMemory(t, dir, { FISH_MEMORY_PUBLISHING_COMPAT: '1' });
  const user = '《青屿》的封面署名用青栀。《远灯》的署名是什么？',
    quote = '封面署名用青栀';
  const write = (key, text, evidence = { sourceText: user, evidence: quote }) =>
    call('/v1/remember', {
      requestId: key,
      key,
      text,
      kind: 'fact',
      origin: 'dsh-extracted',
      eventAt: '2026-11-20T10:00:00Z',
      sessionId: 's',
      turnId: 'a',
      ...evidence,
    });
  assert.equal((await write('bad', '《远灯》的封面署名是青栀')).status, 422);
  assert.equal((await write('good', '《青屿》的署名是青栀')).body.changed, true);
  assert.equal((await write('good', '《青屿》的署名是青栀')).body.revision, 1);
  const single = (await call('/v1/context', { query: '《青屿》的封面署名是什么？' })).body;
  assert.deepEqual(single.missingTopics ?? [], []);
  assert.match(single.context, /青栀/);
  const waiting = await write('unresolved', '《绿浦》的署名是阿岚', {});
  assert.equal(waiting.status, 202);
  const db = new DatabaseSync(join(dir, 'fish-memory.sqlite'), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare('SELECT logical_key FROM memories')
      .all()
      .map((x) => x.logical_key),
    ['good']
  );
  const id = waiting.body.pendingObjectReview;
  assert.equal((await call('/v1/project-page', { action: 'list' })).body.reviews[0].id, id);
  assert.equal(
    (await call('/v1/object-review', { id, text: '我确认《绿浦》的封面署名用阿岚' })).body.changed,
    true
  );
  assert.deepEqual(
    db.prepare('SELECT origin FROM memories WHERE logical_key=?').get('unresolved').origin,
    'explicit'
  );
});

test('刊物页确认前后、逐段审核、版本与锁、过期引用、离线和并发撤权', async (t) => {
  const captured = [];
  let gate,
    fail = false;
  const model = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    captured.push(body);
    if (gate) await gate.promise;
    if (fail) {
      res.writeHead(503).end();
      return;
    }
    const job = JSON.parse(body.messages.at(-1).content);
    const data = {
      sections: job.sections.map(({ id }) => ({
        id,
        text: '《青屿》拟改标志雨桥-' + id,
        sources: [job.sources[0].key],
      })),
    };
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => {
    gate?.release();
    model.closeAllConnections();
    model.close();
  });
  const dir = await tempDir(),
    { call } = await startMemory(t, dir, {
      FISH_MEMORY_POOLS: 'orchard',
      FISH_MEMORY_PAGE_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
      FISH_MEMORY_PAGE_MODEL: 'local-fixture',
    });
  const name = '青屿',
    query = '请梳理《青屿》的进展',
    page = (action, extra = {}, headers = {}) =>
      call('/v1/project-page', { action, title: name, ...extra }, { headers });
  const allowed = async (action, extra = {}, headers = {}) => {
    const r = await page(action, extra, headers);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const real = {},
    rp = { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'w', timelineId: 't' }) },
    orchard = { 'x-fish-memory-pool': 'orchard' };
  const fact = (key, text, headers = real, requestId = key) =>
    call('/v1/remember', { key, text, requestId }, { headers });
  for (const [key, text, headers] of [
    ['sig', '《青屿》的署名是青栀。', real],
    ['far', '《远灯》的署名是石坂。', real],
    ['sig', '《青屿》的署名是橘舟。', orchard],
    ['sig', '《青屿》的署名是紫铃。', rp],
  ])
    assert.equal((await fact(key, text, headers)).body.changed, true);
  await call('/v1/turns', { sessionId: 's', turnId: 'x', user: '私密原文口令三七九', assistant: '收到' });
  let p = await allowed('view');
  const route = p.routes[0].id;
  const stamp = () => ({ revision: p.revision, epoch: p.epoch });
  const update = async (action, extra = {}) => (p = await allowed(action, { ...stamp(), ...extra }));
  const read = async (headers = real, q = query) => (await allowed('chatRead', { query: q }, headers)).pages;
  const waitDraft = async () => {
    for (let n = 0; n < 120; n++) {
      p = await allowed('view');
      if (!p.pending) return;
      await sleep(15);
    }
    assert.fail('起草任务未完成');
  };
  assert.equal((await page('chatGenerate')).status, 403);
  await update('authorize', { policy: 'manual', route });
  assert.equal((await allowed('chatGenerate')).started, true);
  await waitDraft();
  assert.equal(p.draft.sections.length, 3);
  assert.equal(captured.length, 1);
  assert.doesNotMatch(JSON.stringify(captured[0]), /私密原文口令|橘舟|紫铃|石坂/);
  assert.match(JSON.stringify(captured[0]), /青栀/);
  assert.deepEqual(await read(), []);
  const part = p.draft.sections[0];
  await update('accept', { draftId: p.draft.id, sections: [{ id: part.id, text: '我核对过的雨桥标记' }] });
  assert.equal((await read())[0].text, '我核对过的雨桥标记');
  assert.equal(p.versions[0].changed[0].refs[0].key, 'sig');
  assert.deepEqual(await read(orchard), []);
  assert.deepEqual(await read(rp), []);
  assert.deepEqual(await read(real, '《青屿》的封面署名是什么？'), []);
  await update('discard', { draftId: p.draft.id, sectionId: 'decisions' });
  assert.equal(p.draft.sections.length, 1);
  await update('undo');
  assert.deepEqual(await read(), []);
  await update('save', {
    sections: [{ id: 'overview', text: '锁定段落', locked: true, refs: [{ key: 'sig', revision: 1 }] }],
  });
  await update('authorize', { policy: 'review', route });
  assert.equal((await allowed('chatGenerate')).started, true);
  await waitDraft();
  assert(!p.draft.sections.some((s) => s.id === 'overview'));
  const draftId = p.draft.id;
  fail = true;
  await update('generate', { route });
  await waitDraft();
  assert.equal(p.draft.id, draftId);
  assert(p.error);
  fail = false;
  gate = {};
  gate.promise = new Promise((resolve) => (gate.release = resolve));
  await update('generate', { route });
  await update('save', { sections: [{ id: 'followup', text: '人工新稿', locked: false, refs: [] }] });
  gate.release();
  gate = null;
  await sleep(40);
  p = await allowed('view');
  assert.equal(p.sections[2].text, '人工新稿');
  assert.equal(p.draft.id, draftId);
  // A different logical key can carry the later correction.
  await fact('sig-correction', '《青屿》的署名待定。', real, 'revision-two');
  assert(!(await read()).some((s) => s.id === 'overview'));
  p = await allowed('view');
  assert(p.sections[0].stale);
  assert.equal(p.sections[0].text, '锁定段落');
  assert(p.versions.some(v => v.changed.some(s => s.stale && s.text === '锁定段落')));
  assert(p.versions.some(v => v.sections.some(s => s.stale && s.text === '锁定段落')));
  assert(p.draft.sections.some(s => s.stale && s.text.includes('拟改标志雨桥')));
  gate = {};
  gate.promise = new Promise((resolve) => (gate.release = resolve));
  await update('generate', { route });
  await update('authorize', { policy: 'off', route: null });
  gate.release();
  gate = null;
  await sleep(40);
  assert.deepEqual(await read(), []);
  p = await allowed('view');
  assert.equal(p.draft.id, draftId);
});

test('两个同名 DSH 连接不能互领任务，所选连接下线保留草稿且不调用备用 API', async (t) => {
  let fallbackCalls = 0;
  const other = createServer((req, res) => {
    fallbackCalls++;
    res.writeHead(500).end();
  }).listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const { call } = await startMemory(t, await tempDir(), {
    FISH_MEMORY_PAGE_MODEL_URL: 'http://127.0.0.1:' + other.address().port + '/v1',
    FISH_MEMORY_PAGE_MODEL: 'secondary',
  });
  await call('/v1/remember', { requestId: 'a', key: 'a', text: '《青屿》的署名是青栀。' });
  const offer = { provider: 'local', model: 'same-name', scope: { mode: 'real' } };
  const heartbeat = async (id, online = true) =>
    (
      await call('/v1/dsh-status', {
        instanceId: id,
        sessions: [{ id, binding: 'ready', extraction: 'off' }],
        pageRoutes: online ? [offer] : [],
      })
    ).body;
  await heartbeat('worker-a');
  await heartbeat('worker-b');
  const page = (action, extras = {}) => call('/v1/project-page', { title: '青屿', action, ...extras });
  let p = (await page('view')).body;
  const route = p.routes.find((r) => r.label.includes('worker-a')).id;
  p = (await page('authorize', { epoch: p.epoch, revision: p.revision, policy: 'review', route })).body;
  const stamp = { epoch: p.epoch, revision: p.revision, route };
  await page('generate', stamp);
  assert.equal((await heartbeat('worker-b')).pageTask, undefined);
  const task = (await heartbeat('worker-a')).pageTask;
  assert(task);
  assert.equal((await page('workerInput', { instanceId: 'worker-b', jobId: task.id })).status, 409);
  const input = (await page('workerInput', { instanceId: 'worker-a', jobId: task.id })).body;
  assert.deepEqual(
    input.sources.map((s) => s.key),
    ['a']
  );
  const reply = await page('workerResult', {
    instanceId: 'worker-a',
    jobId: task.id,
    output: { sections: [{ id: 'overview', text: '署名已定。', sources: ['a'] }] },
  });
  assert.equal(reply.status, 200);
  await heartbeat('worker-a', false);
  assert.equal((await page('generate', stamp)).status, 409);
  assert.equal((await page('view')).body.draft.id, task.id);
  assert.equal(fallbackCalls, 0);
});

test('普通主题的起草、引用与召回按完整名称归属，来源修订后旧段退出', async t => {
  assert.equal(draftPageTitle('请帮我起草北岸二期的认识页。'), '北岸二期');
  assert.equal(draftPageTitle('帮我整理《北岸》和《北岸二期》的认识页'), undefined);
  assert.equal(requestedPageTitle('查看北岸二期的认识页'), '北岸二期');
  const { call } = await startMemory(t, await tempDir());
  const page = async (action, extra = {}, expectedStatus = 200) => {
    const result = await call('/v1/project-page', { title: '北岸', action, ...extra });
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body));
    return result.body;
  };
  const write = async (key, text, requestId = key, expectedRevision = 0) => {
    assert.equal((await call('/v1/remember', { key, text, requestId, expectedRevision })).status, 200);
  };
  await write('north', '北岸的负责人是林青。');
  await write('second', '北岸二期的负责人是周舟。');
  await write('mention', '海湾的负责人是北岸的旧负责人。');
  await write('mixed', '北岸的负责人是林青，北岸二期的负责人是周舟。');
  const view = await page('view');
  assert.deepEqual(view.sources.map(f => f.key), ['north']);
  await page('chatGenerate', {}, 403);
  const auth = await page('authorize', { policy: 'manual', epoch: view.epoch, revision: view.revision });
  const section = { id: 'overview', text: '负责人是林青。', locked: false, refs: [{ key: 'north', revision: 1 }] };
  await page('save', { epoch: auth.epoch, revision: auth.revision,
    sections: [{ ...section, text: '北岸二期的负责人是周舟。' }] }, 422);
  await page('save', { epoch: auth.epoch, revision: auth.revision, sections: [section] });
  const query = '查看北岸的认识页';
  assert.equal((await page('chatRead', { query })).pages[0].text, section.text);
  assert.equal((await call('/v1/context', { query })).body.projectPages[0].title, '北岸');
  assert.deepEqual((await page('chatRead', { query: '查看北岸二期的认识页' })).pages, []);
  await write('north', '北岸的负责人改为沈月。', 'revision', 1);
  assert.deepEqual((await page('chatRead', { query })).pages, []);
});
