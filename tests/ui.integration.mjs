import { strict as assert } from 'node:assert';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { tempDir, startMemory, startSetup, token } from './helpers.mjs';

test('Chrome 界面完成更正、采纳、恢复、原文查阅与召回解释，窄屏和原文转义正常', { timeout: 60000 }, async t => {
  assert(process.env.FISH_MEMORY_TEST_BROWSER_MODULE, '设置 FISH_MEMORY_TEST_BROWSER_MODULE 为 puppeteer-core 模块路径');
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const dir = await tempDir();
  const configDir = join(dir, 'config');
  await mkdir(configDir);
  await writeFile(join(configDir, 'identity.md'), 'Plastic memories 备份测试身份');
  const memory = await startMemory(t, join(dir, 'data'), {
    FISH_MEMORY_CONFIG_DIR: configDir, FISH_MEMORY_IDENTITY: join(configDir, 'identity.md'),
  });
  const paired = join(dir, 'paired.json');
  const installed = { serviceUrl: memory.base, token, sessionIds: ['s1', 's2'], captureTurns: false,
    extraction: { enabled: false, provider: 'another-dsh-provider', model: 'test-extract' },
    recallTimeoutMs: 19000, sessionContexts: {
      s1: { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' }, s2: { mode: 'real' },
    } };
  await writeFile(paired, JSON.stringify(installed));
  await memory.call('/v1/dsh-status', { instanceId: 'browser-fixture',
    sessions: [{ id: 's1', binding: 'ready', extraction: 'off',
      lastError: { stage: 'extraction-model', at: '2026-11-21T02:00:00.000Z' } }] });
  const dshRecords = join(dir, 'stage-data', 'profile', 'conversations');
  await mkdir(dshRecords, { recursive: true });
  const id = '00000000-0000-0000-0000-000000000001';
  await writeFile(join(dshRecords, `${id}.json`), JSON.stringify({ id, version: 1, sessionId: 's3',
    providerId: 'deepseek-harness', title: '未绑定的 DSH 会话', updatedAt: 200 }));
  await memory.call('/v1/agent-sessions', { agentId: 'hermes', agentName: 'Hermes', sessions: [
    { sessionId: 's3', title: '更新的 Hermes 会话', updatedAt: 300 },
    { sessionId: 'older', title: '更早的 Hermes 会话', updatedAt: 100 },
  ] });
  const manual = { requestId: 'manual', key: 'preference.drink', text: '用户喜欢草莓酸奶', kind: 'preference',
    eventAt: '2026-10-31T16:15:00Z', sessionId: 's1', turnId: '1', sourceText: '我喜欢草莓酸奶', evidence: '我喜欢草莓酸奶' };
  await memory.call('/v1/remember', manual);
  await memory.call('/v1/remember', { ...manual, requestId: 'candidate', text: '用户更喜欢蓝莓酸奶', origin: 'dsh-extracted',
    eventAt: '2026-11-02T00:00:00Z', turnId: '2', sourceText: '现在更喜欢蓝莓酸奶', evidence: '现在更喜欢蓝莓酸奶' });
  const untrusted = '<img src=x onerror="window.__fishInjected=true"><script>window.__fishInjected=true</script>';
  await memory.call('/v1/remember', { requestId: 'literal', key: 'fact.literal', text: '一段原文 ' + untrusted });
  await memory.call('/v1/pools', { name: 'second' });
  await memory.call('/v1/remember', { requestId: 'second', key: 'preference.drink', text: '用户偏好热可可', kind: 'preference' },
    { headers: { 'x-fish-memory-pool': 'second' } });
  await memory.call('/v1/turns', { sessionId: 's1', turnId: 'history-11', user: '那天在天文馆看到了土星环。' + untrusted, assistant: '原话已保存。', eventAt: '2026-11-18T17:00:00Z' });
  for (const [timelineId, text] of [['main', '剧情中的用户喜欢蓝莓酸奶'], ['alternate', '另一剧情线中的用户喜欢苹果酸奶']]) {
    await memory.call('/v1/remember', { requestId: 'rp-' + timelineId, key: 'preference.drink', text, kind: 'preference' },
      { headers: { 'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'seaside', timelineId }) } });
  }
  await memory.call('/v1/remember', { requestId: 'legacy', key: 'legacy.test', text: '这是一条待归类的旧记录' });
  const legacyFixture = new DatabaseSync(join(dir, 'data/fish-memory.sqlite'));
  legacyFixture.exec(`UPDATE memories SET scope_key='legacy',context_json='{"mode":"legacy"}' WHERE logical_key='legacy.test'`);
  legacyFixture.close();
  const setup = await startSetup(t, dir, paired);
  const browser = await puppeteer.launch({ executablePath: process.env.FISH_MEMORY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-first-run', '--disable-background-networking', '--disable-extensions'] });
  try {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async text => { window.copiedFixture = text; } },
      });
    });
    let apiModelsAvailable = false;
    let overviewConnectionFailed = true;
    const memoryRequests = [];
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url().endsWith('/api/memory')) memoryRequests.push(JSON.parse(request.postData()));
      if (overviewConnectionFailed && request.url().endsWith('/api/overview-status')) {
        return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
          configured: true, retryable: true, state: 'fault', detail: '记忆服务连接超时。',
          sessionsConfigured: true, extractionConfigured: true, memory: { state: 'fault', retryable: true },
        }) });
      }
      if (!request.url().endsWith('/api/models')) return request.continue();
      const { base } = JSON.parse(request.postData());
      const model = base.includes(':18435') ? { id: 'qwen3-embedding-8b', meta: { n_embd: 4096 } } : { id: 'deepseek-flash', meta: {} };
      return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(apiModelsAvailable
        ? { code: 200, body: { data: [model] } } : { code: 503, body: {} }) });
    });
    await page.setViewport({ width: 1180, height: 940 });
    await page.goto(setup.base, { waitUntil: 'networkidle0' });
    const cdp = await page.createCDPSession();
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
    const downloadDsh = async () => {
      const file = join(dir, 'fish-buddy-memory.json');
      await rm(file, { force: true });
      await page.click('.nav-item[data-go=export]');
      await page.click('#export-dsh');
      for (let attempt = 0; attempt < 50; attempt++) {
        const text = await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (text) return JSON.parse(text);
        await setTimeout(100);
      }
      assert.fail('DSH 配置未导出');
    };
    const actions = await page.evaluate(() => ({
      overviewActions: Boolean(document.querySelector('#overview [data-go=export], #overview #backup')),
      overviewSave: Boolean(document.querySelector('#overview [data-save-pane]')),
      memorySave: Boolean(document.querySelector('#memories [data-save-pane]')),
      service: [...document.querySelectorAll('.service-launch-row button')].map(button => button.textContent),
      modelsAtEmbedding: Boolean(document.querySelector('[aria-labelledby=memory-embedding-title] [data-save-pane=models]')),
      dshFooter: [...document.querySelectorAll('#dsh > footer button')].map(button => button.textContent),
      exportPage: document.querySelector('#export-title').textContent,
      exportNavigation: document.querySelector('.nav-item[data-go=export]').textContent.trim(),
      exportSave: Boolean(document.querySelector('#export [data-save-pane]')),
      exportButtons: [...document.querySelectorAll('#export .export-file button')].map(button => button.textContent),
      backupButtons: [...document.querySelectorAll('.backup-contents [data-backup]')].map(button => button.dataset.backup),
      backupCategories: [...document.querySelectorAll('.backup-contents h3')].map(heading => heading.textContent),
      backupFooter: [...document.querySelectorAll('#export > footer:last-child button')].map(button => button.textContent),
    }));
    assert.deepEqual(actions, { overviewActions: false, overviewSave: false, memorySave: false,
      service: ['logs', '保存', '保存并启动', '关闭服务'], modelsAtEmbedding: true, dshFooter: ['保存'],
      exportPage: '导出与备份', exportNavigation: '导出与备份', exportSave: false, exportButtons: ['导出服务配置…', '导出 DSH 配置…'],
      backupButtons: ['service', 'dsh', 'memory', 'archive', 'vectors'],
      backupCategories: ['服务配置', 'DSH 配置', '记忆数据库', '冷档', '向量快照'], backupFooter: ['恢复备份', '全量备份'] });
    await page.waitForFunction(() => ['sessions', 'extraction'].every(kind =>
      document.querySelector(`[data-light=${kind}]`).dataset.state === 'connecting'));
    await page.evaluate(() => {
      const nativeClock = performance.now.bind(performance);
      Object.defineProperty(performance, 'now', { configurable: true, value: () => nativeClock() + 16000 });
    });
    await page.waitForFunction(() => ['sessions', 'extraction'].every(kind =>
      document.querySelector(`[data-light=${kind}]`).dataset.state === 'fault'));
    await page.evaluate(() => { delete performance.now; });
    overviewConnectionFailed = false;
    await page.waitForFunction(() => document.querySelector('#overview-session-count').textContent.includes('在线 1/2'));
    assert.match(await page.$eval('#summary-sessions', el => el.textContent), /已配对 2 · 在线 1\/2/u);
    assert.equal(await page.$eval('[data-light=extraction]', el => el.dataset.state), 'off');
    assert.match(await page.$eval('#summary-extract', el => el.textContent), /自动提取已关闭/u);
    assert.match(await page.$eval('#overview-indexes', element => element.textContent), /会话冷档向量/u);
    assert.match(await page.$eval('#overview-session-list', element => element.textContent), /最近错误 提取模型请求/u);
    await page.click('.nav-item[data-go=dsh]');
    await page.click('#copy-token');
    await page.waitForFunction(() => document.querySelector('#copy-token').dataset.copyState === 'done');
    assert.equal(await page.evaluate(expected => window.copiedFixture === expected, token), true);
    assert.equal(await page.$eval('#copy-token', element => element.textContent.trim()), '');
    assert.equal(await page.$eval('#memory-token', element => element.type), 'password');
    await page.click('#read-stage-sessions');
    await page.waitForFunction(() => document.querySelector('#stage-sessions-status').textContent.includes('已读取 3 个本机会话'));
    assert.deepEqual(await page.$$eval('fieldset[aria-label="fish 的会话绑定"] .stage-session-title', labels =>
      labels.slice(0, 3).map(label => label.textContent)), ['[Hermes] 更新的 Hermes 会话', '[DSH] 未绑定的 DSH 会话', '[Hermes] 更早的 Hermes 会话']);
    assert.deepEqual(await page.$$eval('fieldset[aria-label="fish 的会话绑定"] .stage-session input', inputs =>
      inputs.filter(input => input.checked).map(input => input.value).sort()), ['s1', 's2']);
    assert.equal(await page.$eval('[name=extraction]', el => el.checked), false);
    assert.equal(await page.$eval('[name=captureTurns]', el => el.checked), false);
    const unchanged = await downloadDsh();
    assert.equal(unchanged.captureTurns, false);
    assert.deepEqual(unchanged.extraction, installed.extraction);
    assert.equal(unchanged.recallTimeoutMs, 19000);
    assert.deepEqual(unchanged.sessionContexts, installed.sessionContexts);
    assert.deepEqual(unchanged.sessionIds.sort(), ['s1', 's2']);
    await page.click('.nav-item[data-go=dsh]');
    await page.click('[name=captureTurns]');
    assert.equal(await page.$eval('[name=captureTurns]', el => el.checked), true);
    await page.click('fieldset[aria-label="fish 的会话绑定"] input[value=s3]');
    await page.click('.nav-item[data-go=overview]');
    await page.waitForFunction(() => document.querySelector('#summary-sessions').textContent.includes('绑定变更待应用'));
    assert.match(await page.$eval('#summary-sessions', el => el.textContent), /在线 1\/2/u);
    await memory.call('/v1/dsh-status', { instanceId: 'browser-fixture', sessions: [] });
    await page.waitForFunction(() => document.querySelector('[data-light=sessions]').dataset.state === 'idle');
    assert.equal(await page.$eval('[data-light=sessions]', el => {
      const styles = getComputedStyle(el);
      return styles.backgroundColor !== getComputedStyle(document.querySelector('[data-light=extraction]')).backgroundColor;
    }), true);
    assert.match(await page.$eval('#summary-sessions', el => el.textContent), /在线 0\/2 · 等待上线/u);
    await writeFile(paired, JSON.stringify({ ...installed, extraction: { enabled: true } }));
    await memory.call('/v1/dsh-status', { instanceId: 'browser-fixture', sessions: installed.sessionIds.map(id =>
      ({ id, binding: 'ready', extraction: 'ready' })) });
    await page.waitForFunction(() => document.querySelector('[data-light=sessions]').dataset.state === 'ready'
      && document.querySelector('[data-light=extraction]').dataset.state === 'ready');
    await memory.call('/v1/dsh-status', { instanceId: 'browser-fixture', sessions: installed.sessionIds.map(id =>
      ({ id, binding: 'fault', extraction: 'fault' })) });
    await page.waitForFunction(() => document.querySelector('[data-light=sessions]').dataset.state === 'fault'
      && document.querySelector('[data-light=extraction]').dataset.state === 'fault');
    await page.click('.nav-item[data-go=memories]');
    await page.waitForFunction(() => document.querySelector('#memory-summary').textContent.includes('2 条当前范围记忆'));
    assert.match(await page.$eval('[data-key="preference.drink"] .memory-row-meta', element => element.textContent), /2026-11-01/u);
    assert.equal(await page.evaluate(() => window.__fishInjected), undefined);
    assert.equal(await page.$('#memory-list img'), null);
    await page.click('[data-key="preference.drink"]');
    await page.waitForSelector('.memory-candidate .button.primary');
    await page.click('.memory-candidate .button.primary');
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value.includes('蓝莓'));
    const versions = await page.$$('.memory-version');
    await (await versions.at(-1).$('summary')).click();
    const buttons = await versions.at(-1).$$('button');
    const restore = (await Promise.all(buttons.map(async button => ({ button, text: await button.evaluate(node => node.textContent) }))))
      .find(item => item.text === '恢复此版本').button;
    await restore.click();
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value === '用户喜欢草莓酸奶');
    await page.$eval('#memory-edit', element => { element.value = '用户喜欢桃子酸奶'; element.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.click('#memory-detail > .button.primary');
    await page.waitForFunction(() => document.querySelector('#memory-detail .memory-row-meta')?.textContent.includes('第 4 版'));
    assert.equal((await memory.call('/v1/memory?key=preference.drink')).body.current.text, '用户喜欢桃子酸奶');
    await page.click('#memory-tab-history');
    await page.$eval('#memory-query', element => { element.value = '天文馆'; });
    await page.click('#memory-search');
    await page.waitForFunction(() => document.querySelector('#memory-status').textContent === ''
      && document.querySelector('#memory-history-list').textContent.includes('天文馆'));
    await page.click('#memory-history-list .memory-row');
    await page.waitForFunction(() => document.querySelector('.memory-source')?.textContent.includes('土星环'));
    assert.equal(await page.evaluate(() => window.__fishInjected), undefined);
    assert.equal(await page.$('#memory-original img'), null);
    const output = process.env.FISH_MEMORY_TEST_SCREENSHOTS;
    if (output) { await mkdir(output, { recursive: true }); await page.screenshot({ path: join(output, 'memory-history-desktop.png') }); }
    await page.click('#memory-tab-recalls');
    await page.$eval('#memory-query', element => { element.value = '大家都喜欢放假吗？'; });
    await page.click('#memory-try-recall');
    await page.waitForFunction(() => document.querySelector('#memory-recalls').textContent.includes('相关性不足'));
    await page.setViewport({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (output) await page.screenshot({ path: join(output, 'memory-recall-mobile.png') });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    if (output) await page.screenshot({ path: join(output, 'memory-recall-dark.png') });
    await page.$eval('#memory-query', element => { element.value = ''; });
    await page.click('#memory-tab-facts');
    const editScope = async (mode, timeline = 'main') => {
      await page.select('#memory-context-mode', mode);
      if (mode === 'roleplay') {
        for (const [id, value] of [['memory-world', 'seaside'], ['memory-timeline', timeline]]) {
          await page.$eval('#' + id, (element, value) => {
            element.value = value;
            element.dispatchEvent(new Event('input', { bubbles: true }));
          }, value);
        }
      }
    };
    const scopeView = async (mode, timeline) => {
      await editScope(mode, timeline);
      await page.click('#memory-context-apply');
    };
    await page.waitForSelector('[data-key="preference.drink"]');
    await page.click('[data-key="preference.drink"]');
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value === '用户喜欢桃子酸奶');
    const beforeDraft = memoryRequests.length;
    await editScope('roleplay');
    await page.waitForSelector('#memory-workspace[hidden]');
    assert.match(await page.$eval('#memory-applied-scope', element => element.textContent), /fish.*现实.*请点击.*查看此范围/u);
    await page.evaluate(() => {
      for (const selector of ['#memory-search', '#memory-refresh', '[data-key="preference.drink"]', '#memory-detail > .button.primary']) {
        document.querySelector(selector).click();
      }
    });
    await page.click('#memory-context-apply');
    await page.waitForFunction(() => document.querySelector('#memory-list').textContent.includes('蓝莓'));
    assert.doesNotMatch(await page.$eval('#memory-list', element => element.textContent), /桃子|苹果/);
    assert.match(await page.$eval('#memory-applied-scope', element => element.textContent), /fish.*角色扮演.*seaside.*main/u);
    await page.click('[data-key="preference.drink"]');
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value.includes('蓝莓'));
    const appliedOperations = memoryRequests.slice(beforeDraft).filter(request => request.operation !== 'contexts');
    assert.deepEqual(appliedOperations.map(request => request.operation).sort(), ['detail', 'list', 'stats']);
    for (const { pool, args } of appliedOperations) {
      assert.equal(pool, 'fish');
      assert.deepEqual(args.context, { mode: 'roleplay', worldId: 'seaside', timelineId: 'main' });
    }
    await page.$eval('#memory-edit', element => { element.value = '尚未保存的剧情更正'; });
    await editScope('roleplay', 'alternate');
    assert.equal(await page.$eval('#memory-workspace', element => element.hidden), true);
    await editScope('roleplay');
    assert.equal(await page.$eval('#memory-workspace', element => element.hidden), false);
    assert.equal(await page.$eval('#memory-edit', element => element.value), '尚未保存的剧情更正');
    await scopeView('roleplay', 'alternate');
    await page.waitForFunction(() => document.querySelector('#memory-list').textContent.includes('苹果'));
    assert.doesNotMatch(await page.$eval('#memory-list', element => element.textContent), /蓝莓|桃子/);
    await page.click('[data-key="preference.drink"]');
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value.includes('苹果'));
    await page.$eval('#memory-edit', element => { element.value = '另一剧情线中的用户喜欢苹果汁'; });
    await page.click('#memory-detail > .button.primary');
    await page.waitForFunction(() => document.querySelector('#memory-detail .memory-row-meta')?.textContent.includes('第 2 版'));
    const correctScope = memoryRequests.findLast(request => request.operation === 'remember');
    assert.deepEqual(correctScope.args.context, { mode: 'roleplay', worldId: 'seaside', timelineId: 'alternate' });
    assert.equal((await memory.call('/v1/memory?key=preference.drink')).body.current.text, '用户喜欢桃子酸奶');
    await scopeView('legacy');
    await page.waitForSelector('[data-key="legacy.test"]');
    await page.click('[data-key="legacy.test"]');
    await page.waitForFunction(() => document.querySelector('#memory-detail').textContent.includes('确认归属'));
    assert.equal(await page.$('#memory-edit'), null);
    await page.$$eval('#memory-detail button', buttons => buttons.find(button => button.textContent === '确认归属').click());
    await page.waitForFunction(() => document.querySelector('#memory-list').textContent.includes('没有符合条件'));
    await scopeView('real');
    await page.waitForFunction(() => document.querySelector('#memory-list').textContent.includes('待归类的旧记录'));
    assert.doesNotMatch(await page.$eval('#memory-list', element => element.textContent), /蓝莓|苹果/);
    if (output) await page.screenshot({ path: join(output, 'memory-context-mobile.png') });
    await page.select('#memory-pool-view', 'second');
    await page.waitForFunction(() => document.querySelector('#memory-summary').textContent.includes('1 条当前范围记忆'));
    await page.$eval('#memory-query', element => { element.value = ''; });
    await page.click('#memory-tab-facts');
    await page.waitForFunction(() => document.querySelector('#memory-list').textContent.includes('热可可'));
    assert.doesNotMatch(await page.$eval('#memory-list', element => element.textContent), /桃子/);
    await page.click('[data-key="preference.drink"]');
    await page.waitForFunction(() => document.querySelector('#memory-edit')?.value === '用户偏好热可可');
    await page.$eval('#memory-edit', element => { element.value = '用户偏好香草热可可'; });
    await page.click('#memory-detail > .button.primary');
    await page.waitForFunction(() => document.querySelector('#memory-detail .memory-row-meta')?.textContent.includes('第 2 版'));
    assert.equal((await memory.call('/v1/memory?key=preference.drink')).body.current.text, '用户喜欢桃子酸奶');
    assert.equal((await memory.call('/v1/memory?key=preference.drink', undefined, { headers: { 'x-fish-memory-pool': 'second' } })).body.current.text, '用户偏好香草热可可');
    // Exercise the default hybrid route and its exported settings with fake keys.
    apiModelsAvailable = true;
    await page.setViewport({ width: 1100, height: 950 });
    await page.click('.nav-item[data-go=models]');
    assert.equal(await page.$eval('[name=recallMode][value=hybrid]', element => element.checked), true);
    assert.equal(await page.$eval('[name=reranking]', element => element.checked), true);
    assert.equal(await page.$eval('[name=rerankProtocol]', element => element.value), 'chat');
    assert.equal(await page.$eval('[name=rerankUrl]', element => element.value), 'https://api.deepseek.com');
    await page.$eval('[name=rerankKey]', element => { element.value = 'fixture-only-key'; element.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.$eval('[name=embedKey]', element => { element.value = 'fixture-embedding-key'; element.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForFunction(() => document.querySelector('[name=rerankModel]').value === 'deepseek-flash'
      && document.querySelector('[name=embedModel]').value === 'qwen3-embedding-8b');
    if (output) await page.screenshot({ path: join(output, 'api-judgment-setup.png') });
    await page.click('.nav-item[data-go=export]');
    await page.click('#export-env');
    let exported;
    for (let i = 0; i < 50; i++) {
      exported = await readFile(join(dir, 'fish-memory.env'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (exported) break;
      await setTimeout(100);
    }
    assert(exported, 'API configuration was not exported');
    assert.match(exported, /FISH_MEMORY_RERANK_PROTOCOL=chat/);
    assert.match(exported, /FISH_MEMORY_RERANK_MODEL=deepseek-flash/);
    assert.match(exported, /FISH_MEMORY_RERANK_KEY=fixture-only-key/);
    assert.match(exported, /FISH_MEMORY_EMBED_MODEL=qwen3-embedding-8b/);
    assert.match(exported, /FISH_MEMORY_EMBED_DIM=4096/);

    await page.click('.nav-item[data-go=dsh]');
    await page.click('.nav-item[data-go=export]');
    assert.equal(await page.$eval('.pane:not([hidden])', element => element.id), 'export');
    const dshExport = await downloadDsh();
    assert.equal(dshExport.captureTurns, true);
    assert.deepEqual(dshExport.extraction, installed.extraction);
    assert.equal(dshExport.recallTimeoutMs, 19000);
    assert.deepEqual(dshExport.sessionContexts, installed.sessionContexts);
    assert.deepEqual([...dshExport.sessionIds].sort(), ['s1', 's2', 's3']);

    assert(await page.$eval('#backup', button =>
      Math.abs(button.getBoundingClientRect().right - button.closest('footer').getBoundingClientRect().right) < 1));
    await page.evaluate(() => { Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }); });
    const downloadBackup = async (category, prefix) => {
      const selector = `[data-backup=${category}]`;
      await page.click(selector);
      await page.waitForFunction(selector => document.querySelector(selector).textContent === '保存备份…', {}, selector);
      await page.click(selector);
      await page.waitForFunction(prefix => document.querySelector('#backup-status').textContent.includes('已交给浏览器保存 ' + prefix), {}, prefix);
      for (let attempt = 0; attempt < 50; attempt++) {
        const archive = (await readdir(dir)).find(name => name.startsWith(prefix) && name.endsWith('.zip'));
        if (archive) {
          assert.match(archive.slice(prefix.length), /^\[\d{4}\.\d{2}\.\d{2}\]\.zip$/u);
          return join(dir, archive);
        }
        await setTimeout(100);
      }
      assert.fail(prefix + ' ZIP 未下载');
    };
    for (const [category, title] of [['service', '服务配置'], ['dsh', 'DSH 配置'], ['memory', '记忆数据库'], ['archive', '冷档']]) {
      await downloadBackup(category, title);
    }
    const archive = await downloadBackup('all', '记忆备份-4096-');
    const choosing = page.waitForFileChooser();
    await page.click('#restore-backup');
    await (await choosing).accept([archive]);
    await page.waitForFunction(() => {
      const status = document.querySelector('#backup-status');
      return status.textContent.startsWith('已恢复') || status.classList.contains('error');
    });
    assert.match(await page.$eval('#backup-status', status => status.textContent), /^已恢复（2 个记忆池）/u);
    const parent = join(dir, 'restored-backups');
    const [name] = await readdir(parent);
    const restored = join(parent, name);
    const envFile = join(restored, 'fish-memory.env');
    const env = parseEnv(await readFile(envFile, 'utf8'));
    assert.equal(env.FISH_MEMORY_DATA_DIR, join(restored, 'data'));
    assert.equal(env.FISH_MEMORY_CONFIG_DIR, join(restored, 'config'));
    assert.equal(env.FISH_MEMORY_TOKEN, token);
    assert.equal(await readFile(env.FISH_MEMORY_IDENTITY, 'utf8'), 'Plastic memories 备份测试身份');
    const restoredDsh = JSON.parse(await readFile(join(restored, '.dsh', 'fish-buddy-memory.json'), 'utf8'));
    assert.deepEqual(restoredDsh, dshExport);
    const recovered = await startMemory(t, null, {}, { envFile });
    const poolIds = result => result.body.pools.map(pool => [pool.name, pool.storeId]);
    assert.deepEqual(poolIds(await recovered.call('/v1/pools')), poolIds(await memory.call('/v1/pools')));
    for (const pool of ['fish', 'second']) {
      const headers = { 'x-fish-memory-pool': pool };
      const source = await memory.call('/v1/memory?key=preference.drink', undefined, { headers });
      assert.deepEqual(await recovered.call('/v1/memory?key=preference.drink', undefined, { headers }), source);
    }
    const story = await recovered.call('/v1/memory?key=preference.drink', undefined, { headers: {
      'x-fish-memory-context': JSON.stringify({ mode: 'roleplay', worldId: 'seaside', timelineId: 'main' }),
    } });
    assert.equal(story.body.current.text, '剧情中的用户喜欢蓝莓酸奶');

    const savePane = async (pane, message = '已保存') => {
      await page.click(`.nav-item[data-go=${pane}]`);
      await page.click(`[data-save-pane=${pane}]`);
      await page.waitForFunction((pane, message) => document.querySelector(`#save-${pane}-status`).textContent.includes(message), {}, pane, message);
    };
    await page.$eval('[name=qdrantUrl]', el => { el.value = 'http://127.0.0.1:13400'; });
    await savePane('service');
    await savePane('models');
    await savePane('dsh');
    const saved = JSON.parse(await readFile(join(dir, 'config/console-state.json'), 'utf8')).preferences;
    assert.equal(saved.service.qdrantUrl, 'http://127.0.0.1:13400');
    assert.equal(saved.models.rerankModel, 'deepseek-flash');
    assert.equal(saved.dsh.captureTurns, true);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.querySelector('[name=qdrantUrl]').value === 'http://127.0.0.1:13400');
    assert.equal(await page.$eval('[name=rerankKey]', el => el.value), 'fixture-only-key');
    assert.equal(await page.$eval('[name=captureTurns]', el => el.checked), true);
    await page.click('.nav-item[data-go=dsh]');
    await page.click('#read-stage-sessions');
    await page.waitForFunction(() => document.querySelector('#stage-sessions-status').textContent.includes('已读取'));
    await page.click('[name=extraction]');
    assert.equal(await page.$eval('[name=extractionProvider]', el => el.value), 'another-dsh-provider');
    await page.click('fieldset[aria-label="fish 的会话绑定"] input[value=s2]');
    const reduced = await downloadDsh();
    assert.deepEqual([...reduced.sessionIds].sort(), ['s1', 's3']);
    assert.deepEqual(reduced.sessionContexts, { s1: installed.sessionContexts.s1 });
    assert.deepEqual(reduced.extraction, { ...installed.extraction, enabled: true });

    await page.click('.nav-item[data-go=models]');
    await page.click('[data-preset=hypermode]');
    assert.equal((await downloadDsh()).recallTimeoutMs, 14000);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('记忆工作区保留查找条件和更正草稿，详情可返回，历史原文可续页', { timeout: 60000 }, async t => {
  const dir = await tempDir();
  const memory = await startMemory(t, join(dir, 'data'));
  const paired = join(dir, 'paired.json');
  await writeFile(paired, JSON.stringify({ serviceUrl: memory.base, token, sessionIds: [], captureTurns: false }));
  await memory.call('/v1/pools', { name: 'travel' });
  for (let index = 0; index < 31; index++) {
    await memory.call('/v1/remember', { requestId: `view-${index}`, key: `view-${index}`,
      text: `记忆详情测试 ${index}${index === 15 ? ' blueonly' : ''}` });
  }
  for (let index = 0; index < 23; index++) {
    await memory.call('/v1/turns', { sessionId: 'view', turnId: String(index + 1), user: '历史原文分页 viewhistory',
      assistant: '收到', eventAt: '2026-11-22T05:00:00Z' });
  }
  const setup = await startSetup(t, dir, paired);
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({ executablePath: process.env.FISH_MEMORY_TEST_CHROME
    || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-first-run', '--disable-background-networking', '--disable-extensions'] });
  const list = '#memory-list [data-key]';
  const detail = '#memory-detail';
  const keySelector = key => `${list}[data-key="${key}"]`;
  try {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1280, height: 820, hasTouch: true });
    await page.goto(setup.base, { waitUntil: 'networkidle0' });
    await page.click('.nav-item[data-go=memories]');
    const count = (selector, expected) => page.waitForFunction((selector, n) => document.querySelectorAll(selector).length === n, {}, selector, expected);
    const edit = (selector, text) => page.$eval(selector, (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    const waitEditor = value => page.waitForFunction(text => document.querySelector('#memory-edit')?.value === text, {}, value);
    const waitFocus = (selector) => page.waitForFunction(selector => {
      const active = document.activeElement;
      return active.matches(selector) && active.getBoundingClientRect().top >= 0 && active.getBoundingClientRect().top < innerHeight;
    }, {}, selector);
    await count(list, 25);
    const first = await page.$eval(list, row => row.dataset.key);
    const last = await page.$eval(`${list}:nth-child(25)`, row => row.dataset.key);
    await edit('#memory-query', 'blueonly');
    assert(await page.$eval('#memory-more', more => more.disabled));
    assert.match(await page.$eval('#memory-query-status', hint => hint.textContent), /关键词已更改/u);
    assert.equal(await page.$$eval(list, rows => rows.length), 25);
    await page.focus('#memory-query');
    await page.keyboard.press('Enter');
    await count(list, 1);
    assert.match(await page.$eval(list, row => row.textContent), /blueonly/u);
    await edit('#memory-query', '');
    await page.click('#memory-search');
    await count(list, 25);
    await page.click('#memory-more');
    await count(list, 31);

    await page.focus(keySelector(first));
    await page.keyboard.press('Enter');
    await waitFocus(`${detail} h2`);
    await page.click(`${detail} header button`);
    await waitFocus(keySelector(first));
    await page.setViewport({ width: 390, height: 844, hasTouch: true });
    await page.tap(keySelector(last));
    await waitFocus(`${detail} h2`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.tap(`${detail} header button`);
    await waitFocus(keySelector(last));

    const textDraft = '此更正需要在刷新和切池后保留';
    await page.tap(keySelector(first));
    await waitFocus(`${detail} h2`);
    await edit('#memory-edit', textDraft);
    await page.click('#memory-refresh');
    await count(list, 25);
    await page.click(keySelector(first));
    await waitEditor(textDraft);
    await page.select('#memory-pool-view', 'travel');
    await page.waitForFunction(() => document.querySelector('#memory-applied-scope').textContent.includes('travel')
      && document.querySelector('#memory-list').textContent.includes('没有符合条件'));
    await page.select('#memory-pool-view', 'fish');
    await count(list, 25);
    await page.click(keySelector(first));
    await waitEditor(textDraft);

    const accepted = '另一窗口已提交的正文';
    assert.equal((await memory.call('/v1/remember', { requestId: 'view-other-window', key: first,
      text: accepted, expectedRevision: 1 })).status, 200);
    await page.click('#memory-refresh');
    await count(list, 25);
    await page.click(keySelector(first));
    await waitEditor(textDraft);
    assert.match(await page.$eval(detail, target => target.textContent), /草稿基于第 1 版，当前为第 2 版/u);
    await page.click(`${detail} > .button.primary`);
    await page.waitForSelector('#memory-status.error');
    assert.equal((await memory.call('/v1/memory?key=' + first)).body.current.text, accepted);
    await page.click(`${detail} > .button:not(.primary)`);
    await waitEditor(accepted);

    const history = '#memory-history-list .memory-row';
    await page.click('#memory-tab-history');
    await count(history, 20);
    await edit('#memory-query', 'viewhistory');
    assert(await page.$eval('#memory-history-more', more => more.disabled));
    await page.click('#memory-search');
    await page.waitForFunction(() => !document.querySelector('#memory-history-more').hidden
      && !document.querySelector('#memory-history-more').disabled);
    await page.click('#memory-history-more');
    await count(history, 23);
    assert(await page.$eval('#memory-history-more', more => more.hidden));
    assert.match(await page.$eval('#memory-coverage', coverage => coverage.textContent), /23 个回合/u);
    await page.click(history);
    await waitFocus('#memory-original h2');
    await page.click('#memory-original header button');
    await waitFocus(history);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
