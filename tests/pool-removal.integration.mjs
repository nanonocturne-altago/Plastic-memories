import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startMemory, startSetup, startTestQdrant, tempDir, token } from './helpers.mjs';

test('两次弹窗均可取消，确认后仅清理目标部署和所属向量，重开不复现', {timeout:90000}, async t => {
  const dir = await tempDir(), cfg = join(dir,'config'), paired = join(dir,'paired.json');
  await mkdir(cfg);
  const q = await startTestQdrant(t,join(dir,'vector-service'));
  const env = {FISH_MEMORY_CONFIG_DIR:cfg,FISH_MEMORY_POOLS:'orchard',FISH_MEMORY_QDRANT_URL:q};
  const a = await startMemory(t,join(dir,'data'),env);
  const b = await startMemory(t,join(dir,'independent'),{FISH_MEMORY_POOLS:'orchard'});
  await writeFile(join(dir,'fish-memory.env'),'FISH_MEMORY_PORT='+new URL(a.base).port+'\nFISH_MEMORY_TOKEN='+token+'\n');
  await writeFile(paired,JSON.stringify({serviceUrl:b.base,token,sessionIds:['foreign'],pools:[{name:'orchard',sessionIds:['foreign']}]}));
  const state = {version:1,revision:1,pools:['fish','orchard'],activePool:'orchard',sessions:[
    {selected:true,pool:'orchard',sessionId:'bound',agentName:'Hermes',title:'离线的测试会话',updatedAt:null}]};
  await writeFile(join(cfg,'console-state.json'),JSON.stringify(state));
  const ids = (await a.call('/v1/pools')).body.pools;
  const own = ids.find(p=>p.name==='orchard').storeId;
  const other = ids.find(p=>p.name==='fish').storeId;
  const collections = [
    ['fish_buddy_orchard_1111111111111111_warm_v1',own],
    ['fish_buddy_orchard_2222222222222222_archive_v1',own],
    ['fish_buddy_orchard_3333333333333333_warm_v1',other],
  ];
  for (const [name,id] of collections) {
    const create = await fetch(q+'/collections/'+name,{method:'PUT', headers:{'content-type':'application/json'},
      body:JSON.stringify({vectors:{size:4,distance:'Cosine'},metadata:{store_id:id}})});
    assert.equal(create.status,200);
  }
  const list = async () => (await (await fetch(q+'/collections')).json()).result.collections.map(c=>c.name).sort();
  const op = {headers:{'x-fish-memory-pool':'orchard'}};
  for (const service of [a,b]) assert.equal((await service.call('/v1/remember',{requestId:'fact',key:'fact',text:'隔离验收'},op)).status,200);
  await a.call('/v1/turns',{sessionId:'bound',turnId:'one',user:'测试原文',assistant:'测试回合'},op);
  const setup = await startSetup(t,dir,paired);
  const {default:puppeteer} = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:true});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror',err=>errors.push(err.message));
  await page.goto(setup.base);
  await page.click('.nav-item[data-go="service"]');
  await page.waitForFunction(()=>document.querySelector('#service-companion').value==='orchard');
  const open = async () => { await page.click('#delete-pool'); await page.waitForSelector('#pool-removal-preview[open]'); };
  await open();
  const preview = await page.$eval('#pool-removal-preview',el=>el.innerText);
  for (const match of [a.base,'orchard','[Hermes] 离线的测试会话','回合副本 1','向量集合 2']) assert.ok(preview.includes(match),preview);
  assert.ok(!preview.includes('foreign') && !preview.includes(b.base));
  await page.click('#pool-removal-preview [data-cancel]');
  await open();
  await page.click('#pool-removal-next');
  await page.waitForSelector('#pool-removal-confirm[open]');
  assert.equal(await page.$eval('#pool-removal-confirm',el=>el.contains(document.activeElement) && document.activeElement.hasAttribute('data-cancel')),true);
  await page.keyboard.press('Escape');
  assert.equal((await a.call('/v1/stats',undefined,op)).body.active,1);
  assert.equal((await list()).length,3);
  await open();
  await page.click('#pool-removal-next');
  await page.click('#pool-removal-commit');
  await page.waitForFunction(()=>document.querySelector('#pool-status').textContent.includes('已删除记忆池 orchard'));
  assert.deepEqual(await list(),[collections[2][0]]);
  assert.equal((await b.call('/v1/stats',undefined,op)).body.active,1);
  assert.equal((await a.call('/v1/stats',undefined,op)).status,404);
  const saved = JSON.parse(await readFile(join(cfg,'console-state.json')));
  assert.deepEqual(saved.pools,['fish']);
  assert.deepEqual(saved.sessions,[]);
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#service-companion').value==='fish');
  assert.equal(await page.$eval('#service-companion',el=>[...el.options].some(o=>o.value==='orchard')),false);
  assert.deepEqual(errors,[]);
});
