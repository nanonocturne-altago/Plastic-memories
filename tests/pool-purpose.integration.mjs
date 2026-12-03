import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { restoreBackup } from '../src/restore-backup.mjs';
import { startMemory, startSetup, tempDir, token } from './helpers.mjs';

test('通过控制台新建、补填、清空用途，重开和两类 ZIP 恢复后按池显示', { timeout: 90000 }, async t => {
  const root = await tempDir(), data = join(root, 'data'), cfg = join(root, 'config');
  await mkdir(cfg);
  const setup = await startSetup(t, root, join(root, 'unused-dsh.json'));
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  t.after(() => browser.close());
  const errors = [];
  const open = async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', err => errors.push(err.message));
    const loaded = page.waitForResponse(response => response.url().endsWith('/api/console-state') && response.ok());
    await page.goto(setup.base);
    await loaded;
    await page.click('.nav-item[data-go="service"]');
    await page.waitForSelector('#service-companion option:checked');
    return page;
  };
  const create = async (page, name, purpose) => {
    await page.click('#add-pool-toggle');
    await page.type('#new-pool-name', name);
    if (purpose) await page.type('#new-pool-purpose', purpose);
    await page.click('#create-pool');
    await page.waitForFunction(n => !document.querySelector('#create-pool').disabled && document.querySelector('#service-companion').value === n, {}, name);
  };
  const shown = (page, value) => page.waitForFunction(v => document.querySelector('#pool-purpose-text').textContent === v, {}, value);
  const edit = async (page, purpose) => {
    await page.click('#edit-pool-purpose');
    await page.waitForSelector('#pool-purpose-editor:not([hidden])');
    await page.$eval('#pool-purpose-input', el => { el.value = ''; });
    if (purpose) await page.type('#pool-purpose-input', purpose);
    await page.click('#save-pool-purpose');
    await page.waitForSelector('#pool-purpose-editor[hidden]', { visible: false });
    await shown(page,purpose);
  };
  const preview = async (page, purpose) => {
    await page.click('#delete-pool');
    await page.waitForSelector('#pool-removal-preview[open]');
    assert.equal(await page.$eval('#pool-removal-purpose', el => el.textContent),purpose);
    await page.click('#pool-removal-preview [data-cancel]');
  };
  const select = async (page, name) => {
    if (await page.$eval('#service-companion', el => el.value) === name) return;
    const saved = page.waitForResponse(response => response.url().endsWith('/api/console-state')
      && JSON.parse(response.request().postData() || '{}').state?.activePool === name);
    await page.select('#service-companion', name);
    assert.equal((await saved).status(), 200);
  };
  const notes = { fish: '写作约定', queued: '离线登记用途', letters: '编辑后的用途 <工作室> & 校对' };
  let page = await open();
  await create(page, 'queued', notes.queued);
  const disk = () => readFile(join(cfg,'console-state.json'),'utf8').then(JSON.parse);
  assert.equal((await disk()).pendingPoolPurposes.queued, notes.queued);
  await page.close();

  const env = { FISH_MEMORY_CONFIG_DIR: cfg, FISH_MEMORY_POOLS: 'fish,queued' };
  const pair = svc => writeFile(join(root,'fish-memory.env'),'FISH_MEMORY_TOKEN='+token+'\nFISH_MEMORY_PORT='+new URL(svc.base).port+'\n');
  const memory = await startMemory(t,data,env);
  await pair(memory);
  page = await open();
  await shown(page, notes.queued);
  assert.ok(!(await disk()).pendingPoolPurposes?.queued);
  await select(page,'fish');
  await shown(page,'');
  await edit(page,notes.fish);
  await create(page,'letters','初始用途');
  await shown(page,'初始用途');
  await preview(page,'初始用途');
  await edit(page,'');
  await preview(page,'未填写');
  await edit(page,notes.letters);
  await select(page,'fish');
  await shown(page,notes.fish);
  await select(page,'letters');
  await shown(page,notes.letters);
  await preview(page,notes.letters);
  const context = await memory.call('/v1/context',{query:'这个池记住了什么'},{headers:{'x-fish-memory-pool':'letters'}});
  assert.equal(context.status,200);
  assert.ok(!JSON.stringify(context.body).includes(notes.letters));
  const list = (await memory.call('/v1/pools')).body.pools;
  const target = list.find(p=>p.name==='letters');
  const stale = await memory.call('/v1/pools/purpose',{name:'letters',storeId:target.storeId,expectedPurpose:'旧值',purpose:'误写'});
  assert.equal(stale.status,409);
  const wrongPool = await memory.call('/v1/pools/purpose',{name:'fish',storeId:target.storeId,expectedPurpose:notes.fish,purpose:'误写'});
  assert.equal(wrongPool.status,409);
  await page.close();
  await memory.stop();

  const reopened = await startMemory(t,data,env);
  await pair(reopened);
  page = await open();
  await shown(page,notes.letters);
  const verify = async svc => {
    const result = (await svc.call('/v1/pools')).body.pools;
    assert.deepEqual(Object.fromEntries(result.map(p=>[p.name,p.purpose])),notes);
    assert.deepEqual(result.map(p=>p.storeId),list.map(p=>p.storeId));
  };
  await verify(reopened);
  for (const category of ['all','memory']) {
    const response = await fetch(reopened.base+'/v1/backup',{method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({category})});
    assert.equal(response.status,200);
    const zip = join(root,category+'.zip');
    await writeFile(zip,Buffer.from(await response.arrayBuffer()));
    const restored = await restoreBackup(zip,root);
    assert.equal(restored.pools,3);
    const restoredMemory = await startMemory(t,join(restored.directory,'data'));
    await verify(restoredMemory);
    assert.equal((await restoredMemory.call('/v1/pools/removal-preview',{name:'letters'})).body.purpose,notes.letters);
    await page.close();
    await pair(restoredMemory);
    page = await open();
    await shown(page,notes.letters);
    await select(page,'queued');
    await shown(page,notes.queued);
    await select(page,'letters');
    await preview(page,notes.letters);
  }
  assert.deepEqual(errors,[]);
});
