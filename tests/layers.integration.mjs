import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { apply } from '../dsh/index.mjs';
import { tempDir, startMemory, startSetup, token } from './helpers.mjs';

test('L3 双入口、会话权限、审核生效、来源失效与跨池跨剧情隔离', { timeout: 120000 }, async t => {
  const dir = await tempDir(), paired = join(dir, 'dsh.json');
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const draft = { sections: [{ id: 'overview', text: '校订标记：青桐七号', sources: ['cover'] }] };
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  const memory = await startMemory(t, join(dir, 'data'), {
    FISH_MEMORY_PAGE_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1', FISH_MEMORY_PAGE_MODEL: 'l3-test',
  });
  const rp = { mode: 'roleplay', worldId: 'dock', timelineId: 'winter' };
  const real = { mode: 'real' };
  async function call(path, body, scope = real, pool = 'fish', method) {
    const result = await memory.call('/v1/' + path, body, { method, headers: {
      'x-fish-memory-context': JSON.stringify(scope), 'x-fish-memory-pool': pool,
    } });
    assert.equal(result.status, 200, path + ' ' + JSON.stringify(result.body));
    return result.body;
  }
  const project = (action, args, scope, pool) => call('project-page', { action, title: '云篆', ...args }, scope, pool);
  const recall = (scope, pool) => call('context', { query: '总结《云篆》的认识页' }, scope, pool);
  await call('pools', { name: 'orchard' });
  await call('remember', { key: 'cover', requestId: 'cover', text: '《云篆》的封面用木刻。' });
  for (const [scope, pool, text] of [[real, 'fish', '现实档案青叶一号'], [rp, 'fish', '冬线原文金帆三号'], [real, 'orchard', '异池原文银钟五号']]) {
    await call('turns', { sessionId: 'session', turnId: pool + scope.mode, user: text, assistant: '收到' }, scope, pool);
  }
  await call('archives/2026-11-27', { markdown: '归档标记檐铃' }, real, 'fish', 'PUT');
  const status = await project('view');
  const auth = await project('authorize', { policy: 'review', route: status.routes[0].id, revision: 0, epoch: 0 });
  await project('generate', { revision: auth.revision, epoch: auth.epoch, route: auth.route });
  for (let n = 0; n < 50 && !(await project('view')).draft; n++) await sleep(100);
  assert((await project('view')).draft);
  assert.equal((await recall()).projectPages?.length || 0, 0);
  const oldConfig = process.env.FISH_MEMORY_DSH_CONFIG;
  process.env.FISH_MEMORY_DSH_CONFIG = paired;
  t.after(() => { if (oldConfig === undefined) delete process.env.FISH_MEMORY_DSH_CONFIG; else process.env.FISH_MEMORY_DSH_CONFIG = oldConfig; });
  let stopPlugin = () => {};
  async function connect(captureTurns, allowHistoryRead) {
    stopPlugin();
    await writeFile(paired, JSON.stringify({ serviceUrl: memory.base, token, sessionIds: ['session'],
      captureTurns, allowHistoryRead, extraction: { enabled: false } }));
    const names = [], cleanups = [];
    const agent = { id: 'session', session: {}, ctx: { systemPrompt: { context: () => () => {} },
      tools: { register(tool) { names.push(tool.name); return () => {}; } } } };
    apply({ agents: new Map([[agent.id, agent]]), on() {}, effect(fn) { cleanups.push(fn()); },
      logger: { warn(msg) { t.diagnostic(msg); } } });
    stopPlugin = () => cleanups.splice(0).forEach(dispose => dispose());
    assert.equal(names.includes('fish_search_history'), allowHistoryRead);
    assert.equal(names.includes('fish_expand'), allowHistoryRead);
    for (let n = 0; n < 50; n++) {
      const live = (await call('layers?view=permissions')).sessions[0]?.historyPermissions;
      if (live?.captureTurns === captureTurns && live.allowHistoryRead === allowHistoryRead) return;
      await sleep(100);
    }
    assert.fail('没有收到新插件的权限心跳');
  }
  t.after(() => stopPlugin());
  await connect(true, false);
  await writeFile(join(dir, '.env'), 'FISH_MEMORY_PORT=' + new URL(memory.base).port + '\nFISH_MEMORY_TOKEN=' + token);
  const setup = await startSetup(t, dir, paired);
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({ executablePath: process.env.FISH_MEMORY_TEST_CHROME, headless: true,
    args: ['--no-first-run', '--disable-extensions', '--disable-background-networking'] });
  t.after(() => browser.close());
  t.diagnostic(process.platform + '/' + process.arch + ' · Node ' + process.version + ' · ' + await browser.version());
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  const wait = async (selector, text) => {
    try { await page.waitForFunction((q, s) => document.querySelector(q)?.textContent.includes(s), {}, selector, text); }
    catch (error) { assert.fail(selector + ' expected ' + text + ', actual ' + await page.$eval(selector, e => e.textContent) + '; ' + errors.join(', ') + '; ' + error.message); }
  };
  const textOf = selector => page.$eval(selector, e => e.textContent);
  const overview = () => page.click('.nav-item[data-go="overview"]');
  const units = { effective: ' 页有生效内容', draft: ' 页有待审草稿', staleRefs: ' 条失效引用' };
  const count = (name, n) => wait('#layers-pages', n + units[name]);
  const openFilter = async name => {
    await page.click('#overview-projects');
    await page.select('#memory-project-filter', name);
    await wait('.project-index button', { draft: '待审核草稿', effective: '已生效内容', staleRefs: '失效引用' }[name]);
    await page.waitForSelector('.project-index button', { visible: true });
    assert.equal(await page.$('.project-section'), null);
    await page.click('.project-index button');
  };
  const screenshot = async name => {
    if (!process.env.L3_SCREENSHOTS) return;
    const selector = name === 'overview' ? '[aria-labelledby="overview-layers-title"]' : '.project-section';
    const card = await page.waitForSelector(selector, { visible: true });
    await card.screenshot({ path: join(process.env.L3_SCREENSHOTS, name + '.png') });
  };
  await page.goto(setup.base);
  await wait('#layers-history', '1 个回合副本 · 2 份归档');
  await wait('#layers-facts', '1 条记忆');
  await page.click('.layer-guide summary');
  await wait('.layer-guide', '控制台内只读。'); await wait('.layer-guide', '可编辑。');
  assert.equal(await page.$$eval('.scope-rows button', rows => rows.length), 3);
  await page.click('#overview-scope-open');
  await page.select('#memory-scope-pool', 'orchard'); await page.click('#memory-scope-cancel');
  await wait('#layers-scope', 'fish'); assert.equal(await page.$eval('#overview', e => e.hidden), false);
  await page.click('.scope-row[data-memory-view=facts]'); await wait('#memory-list', '封面用木刻');
  await page.click('#memory-back-overview');
  await count('effective', 0); await count('draft', 1);
  await screenshot('overview');
  await page.click('.nav-item[data-go=dsh]');
  await wait('#layers-permissions', '保存新副本已开启 · 聊天读取原文已关闭');
  await page.click('[name=allowHistoryRead]');
  await wait('#layers-permissions', '当前开关与该会话的运行回报不同');
  await page.click('[name=allowHistoryRead]');
  assert.doesNotMatch(await textOf('#layers-permissions'), /运行回报不同/);
  assert(await page.$eval('[name=captureTurns]', e => e.checked));
  assert.equal(await page.$eval('[name=allowHistoryRead]', e => e.checked), false);
  await overview(); await page.click('[data-memory-view=history]');
  await wait('#memory-history-list', '现实档案青叶一号');
  assert.doesNotMatch(await textOf('#memory-history-list'), /金帆|银钟/);
  await page.select('#memory-history-kind', 'archive'); await wait('#memory-history-list', '檐铃');
  assert.doesNotMatch(await textOf('#memory-history-list'), /现实档案青叶/);
  await page.select('#memory-history-kind', 'turn'); await wait('#memory-history-list', '现实档案青叶');
  assert.doesNotMatch(await textOf('#memory-history-list'), /檐铃/);
  await page.$$eval('#memory-history-list button', rows => rows.find(r => r.textContent.includes('青叶')).click());
  await wait('#memory-original', '现实档案青叶一号');
  await overview(); await openFilter('draft');
  await wait('.project-drafts[open]', '审核这段');
  await screenshot('draft');
  await page.$$eval('.project-panel button', rows => rows.find(r => r.textContent === '丢弃草稿').click());
  await wait('#memory-edit-dialog', '将丢弃《云篆》的 1 段待审内容');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#memory-edit-dialog', { hidden: true });
  assert((await project('view')).draft);
  await page.$$eval('.project-panel button', rows => rows.find(r => r.textContent === '审核这段').click());
  await page.click('#memory-dialog-save');
  await wait('.project-index', '当前范围没有待审核草稿');
  await overview(); await count('effective', 1); await count('draft', 0);
  await openFilter('effective');
  await page.waitForFunction(() => document.querySelector('.project-section .memory-version-text')?.textContent.includes('青桐七号'));
  assert.match(JSON.stringify((await recall()).projectPages), /青桐七号/);
  assert.equal((await recall(rp)).projectPages?.length || 0, 0);
  assert.equal((await recall(real, 'orchard')).projectPages?.length || 0, 0);
  // Preserve both a live version and an unreviewed draft in the same backup.
  const saved = await project('view');
  await project('generate', { revision: saved.revision, epoch: saved.epoch, route: saved.route });
  for (let attempt = 0; attempt < 50 && !(await project('view')).draft; attempt++) await sleep(100);
  const draft = (await project('view')).draft;
  assert(draft);
  const backup = await fetch(setup.base + '/api/backup', { method: 'POST',
    headers: { origin: setup.base, 'content-type': 'application/json' }, body: JSON.stringify({ useInstalled: true }) });
  assert.equal(backup.status, 200);
  const restore = await fetch(setup.base + '/api/restore-backup', { method: 'POST',
    headers: { origin: setup.base, 'content-type': 'application/zip' }, body: await backup.arrayBuffer() });
  const restored = await restore.json();
  assert.equal(restore.status, 200, JSON.stringify(restored));
  const reopened = await startMemory(t, null, {}, { envFile: join(restored.directory, 'fish-memory.env') });
  const view = (await reopened.call('/v1/project-page', { action:'view', title:'云篆' })).body;
  assert.equal(view.policy, saved.policy);
  assert.deepEqual(view.sections, saved.sections);
  assert.deepEqual(view.versions, saved.versions);
  assert.deepEqual(view.draft, draft);
  const layers = (await reopened.call('/v1/layers')).body;
  assert.deepEqual(layers.pages, { effective:1, draft:1, staleRefs:0 });
  assert.equal(layers.history.turns, 1);
  assert.equal(layers.history.archives, 2);
  assert.deepEqual(layers.sessions, []);
  assert.equal(JSON.parse(await readFile(join(restored.directory, '.dsh', 'fish-buddy-memory.json'))).allowHistoryRead, false);
  await project('discard', { revision: saved.revision, epoch: saved.epoch, draftId: draft.id });
  await connect(false, true); await page.click('.nav-item[data-go=dsh]');
  await wait('#layers-permissions', '保存新副本已关闭 · 聊天读取原文已开启');
  await overview(); await page.click('#overview-scope-open'); await page.select('#memory-context-mode', 'roleplay');
  await page.waitForFunction(() => [...document.querySelector('#memory-character-context').options].some(o => o.text.includes('winter')));
  await page.select('#memory-character-context', '0'); await page.click('#memory-context-apply');
  assert.equal(await page.$eval('#overview', e => e.hidden), false);
  await wait('#layers-scope', 'winter'); await wait('#layers-facts', '0 条记忆');
  await count('effective', 0); await wait('#layers-history', '1 个回合副本 · 1 份归档');
  await page.click('[data-memory-view=history]'); await wait('#memory-history-list', '冬线原文金帆三号');
  assert.doesNotMatch(await textOf('#memory-history-list'), /青叶|银钟/);
  await page.click('#memory-scope-open'); await page.select('#memory-context-mode', 'real'); await page.click('#memory-context-apply');
  await page.click('#memory-scope-open'); await page.select('#memory-scope-pool', 'orchard'); await page.click('#memory-context-apply'); await wait('#memory-history-list', '异池原文银钟五号');
  await overview(); await wait('#layers-scope', 'orchard'); await count('effective', 0);
  await page.click('.nav-item[data-go=dsh]'); await page.waitForFunction(() => document.querySelector('#permission-pool').value === 'orchard');
  await wait('#layers-permissions', '此池暂无');
  assert.equal(await page.$eval('#layers-session', e => e.options.length), 1);
  await page.select('#permission-pool', 'fish');
  await wait('#layers-permissions', '保存新副本已关闭 · 聊天读取原文已开启');
  await overview();
  await wait('#layers-scope', 'orchard');
  await page.click('[data-memory-view=history]'); await page.click('#memory-scope-open'); await page.select('#memory-scope-pool', 'fish'); await page.click('#memory-context-apply');
  await wait('#memory-history-list', '青叶');
  await call('remember', { key: 'cover', requestId: 'revised', expectedRevision: 1, text: '《云篆》的封面改用铜版。' });
  await overview(); await count('effective', 0); await count('staleRefs', 1);
  assert.equal((await recall()).projectPages?.length || 0, 0);
  await openFilter('staleRefs'); await wait('.project-section', '依据已失效');
  assert.equal(await page.$eval('.project-section .memory-version-text', e => e.textContent), '暂无生效内容');
  await screenshot('stale');
  await page.click('.nav-item[data-go=service]'); await wait('#layers-directory', '可读取');
  await page.click('.nav-item[data-go=export]'); await wait('.backup-contents', '草稿、授权和版本记录');
  await memory.stop(); await overview(); await wait('#layers-history', '未取得状态');
  await wait('#layers-pages', '未取得状态'); await wait('#layers-facts', '未取得状态');
  assert.deepEqual(errors, []);
});


test('编辑保留早期引用、来源更正退出聊天、手动模式撤销模型起草授权、提取候选在长期记忆核对', async t => {
  const dir = await tempDir(), memory = await startMemory(t, dir, {
    FISH_MEMORY_PAGE_MODEL_URL: 'http://127.0.0.1:1/v1', FISH_MEMORY_PAGE_MODEL: 'audit-model',
  });
  const title = '折页试验';
  const project = async (action, args = {}) => {
    const r = await memory.call('/v1/project-page', { action, title, ...args });
    assert.equal(r.status, 200); return r.body;
  };
  const put = async (i, extra = {}) => {
    const r = await memory.call('/v1/remember', { key: 'ref' + i, requestId: 'seed' + i,
      text: '《折页试验》出现了片段 K' + i + '。', eventAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(), ...extra });
    assert.equal(r.status, 200);
  };
  await put(0);
  const route = (await project('view')).routes[0].id;
  const auth = await project('authorize', { policy: 'manual', route, epoch: 0, revision: 0 });
  const ref = { key: 'ref0', revision: 1 };
  await project('save', { epoch: auth.epoch, revision: 0,
    sections: [{ id: 'overview', text: '起始档案为 K0。', locked: false, refs: [ref] }] });
  for (let i = 1; i <= 24; i++) await put(i);
  assert((await project('view')).sources.some(f => f.key === ref.key));
  const candidate = await memory.call('/v1/remember', { requestId: 'review', key: 'pending', kind: 'fact',
    text: '《绿浦》的署名是阿岚', origin: 'dsh-extracted', sessionId: 's', turnId: 'a', eventAt: '2026-11-20T10:00:00Z' });
  assert.equal(candidate.status, 202);
  const paired = join(dir, 'paired.json');
  await writeFile(paired, JSON.stringify({ serviceUrl: memory.base, token, sessionIds: [] }));
  const setup = await startSetup(t, dir, paired);
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({ executablePath: process.env.FISH_MEMORY_TEST_CHROME, headless: true,
    args: ['--no-first-run', '--disable-background-networking'] }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(7000);
  await page.goto(setup.base); await page.click('.nav-item[data-go=memories]');
  await page.waitForSelector('#memory-review-count', { visible: true });
  const toggle = () => page.click('#memory-review-count');
  const isReview = req => req.url().endsWith('/api/memory') && JSON.parse(req.postData() || '{}').args?.action === 'reviews';
  const holdReview = req => { if (!isReview(req)) return req.continue(); };
  async function checkAlignment(selector) {
    await page.waitForSelector(selector, {visible:true});
    for (const width of [1010, 390]) {
      await page.setViewport({width, height:800});
      const metrics = await page.$eval(selector, element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const row = document.querySelector('#memory-list .memory-row');
        const text = row.querySelector('.memory-row-text').getBoundingClientRect();
        const meta = row.querySelector('.memory-row-meta').getBoundingClientRect();
        return { offset:range.getBoundingClientRect().left - text.left, gap:meta.top - text.bottom,
          inset:text.left - row.getBoundingClientRect().left, height:row.getBoundingClientRect().height,
          fits:document.documentElement.scrollWidth <= innerWidth };
      });
      assert(Math.abs(metrics.offset) < 1, '候选正文和状态应与普通记忆正文左对齐');
      assert.equal(metrics.inset, width > 540 ? 16 : 13);
      assert.equal(metrics.gap, 2); assert(metrics.height >= 44); assert(metrics.fits);
    }
  }
  await page.setRequestInterception(true);
  page.on('request', holdReview);
  for (const [code, body, expected] of [[200, { reviews:[] }, '当前范围没有'], [503, { error:'测试服务暂不可用' }, '测试服务暂不可用']]) {
    const request = page.waitForRequest(isReview);
    await toggle();
    const pending = await request;
    await checkAlignment('#memory-review-items [role=status]');
    await pending.respond({status:code, contentType:'application/json', body:JSON.stringify(body)});
    await page.waitForFunction(text => document.querySelector('#memory-review-items').textContent.includes(text), {}, expected);
    await checkAlignment('#memory-review-items [role=status]');
    await toggle();
  }
  await page.setRequestInterception(false);
  page.off('request', holdReview);
  await toggle();
  await checkAlignment('#memory-review-items .memory-row-text');
  await page.setViewport({width:1010, height:800});
  await page.click('#memory-review-items button');
  await page.click('#memory-dialog-save'); await page.waitForSelector('#memory-object-reviews', { hidden: true });
  assert.equal((await project('reviews')).reviews.length, 0);
  assert.equal((await memory.call('/v1/memory?key=pending')).body.current.text, '《绿浦》的署名是阿岚');

  await page.click('#memory-tab-projects'); await page.waitForSelector('.project-index button'); await page.click('.project-index button');
  const clickProject = label => page.$$eval('.project-panel button', (rows, label) => rows.find(b => b.textContent === label).click(), label);
  await page.waitForSelector('.project-section button');
  await clickProject('调整整理授权');
  assert.equal(await page.$eval('[aria-label="页面整理授权"]', e => e.value), 'review');
  await page.select('[aria-label="页面整理授权"]', 'manual'); await page.click('#memory-dialog-save');
  await page.waitForSelector('#memory-edit-dialog', { hidden: true });
  assert.equal((await project('view')).route, null);
  assert.equal((await memory.call('/v1/project-page', {action: 'chatGenerate', title})).status, 403);
  await clickProject('编辑这段');
  await page.click('#memory-edit-dialog input[type=checkbox]');
  await page.click('#memory-dialog-save'); await page.waitForSelector('#memory-edit-dialog', { hidden: true });
  let section = (await project('view')).sections[0];
  assert(section.locked); assert.deepEqual(section.refs, [ref]);
  await clickProject('编辑这段');
  await page.$eval('#memory-edit-dialog textarea', e => { e.value = '已核对的 K0。'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.click('#memory-dialog-save'); await page.waitForSelector('#memory-edit-dialog', { hidden: true });
  assert.deepEqual((await project('view')).sections[0].refs, [ref]);
  await put(0, { requestId: 'correction', expectedRevision: 1, text: '《折页试验》出现了修正后的片段。' });
  section = (await project('view')).sections[0];
  assert(section.stale); assert.deepEqual((await project('chatRead', { query: '总结《折页试验》的认识页' })).pages, []);
});
