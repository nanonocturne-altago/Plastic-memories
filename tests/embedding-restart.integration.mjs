import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import test from 'node:test';
import { createFishMemoryProvider } from '../dsh/provider.mjs';
import { freePort, startMemory, startTestQdrant, tempDir, token } from './helpers.mjs';

test('便携控制台真实按钮重启服务，在两个池中重建记忆及冷档并保留配对', {
  skip: !process.env.FISH_MEMORY_TEST_BROWSER_MODULE || !process.env.FISH_MEMORY_TEST_QDRANT_BIN, timeout: 110000,
}, async t => {
  const dir = await tempDir(), app = join(dir, 'app'), profile = join(dir, 'profile');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const qdrant = await startTestQdrant(t, join(dir, 'qdrant'));
  let rejectTest = false, alternate = false;
  const model = createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'first' }, { id: 'second' }] }));
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    if (rejectTest && body.input === 'Plastic memories 维度检测') return res.writeHead(503).end();
    const vector = body.model === 'first' ? [1,0,0] : alternate ? [0,1,0,0] : [1,0,0,0];
    res.end(JSON.stringify({ data: [{ embedding: vector }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(done => model.close(done)));
  const embedUrl = 'http://127.0.0.1:' + model.address().port + '/v1';
  await mkdir(join(app,'windows'), { recursive: true });
  await mkdir(profile);
  await cp(join(root,'windows/portable.mjs'), join(app,'windows/portable.mjs'));
  await symlink(join(root, 'src'), join(app, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const path = join(profile,'fish-memory.env');
  const original = ['# unrelated settings survive', 'FISH_MEMORY_TOKEN=' + token, 'FISH_MEMORY_PORT=' + port,
    'FISH_MEMORY_QDRANT_URL=' + qdrant, 'FISH_MEMORY_EMBED_URL=' + embedUrl, 'FISH_MEMORY_EMBED_MODEL=first',
    'FISH_MEMORY_EMBED_DIM=3', 'FISH_MEMORY_POOLS=studio', 'FISH_MEMORY_VECTOR_TIMEOUT_MS=2100',''].join('\n');
  await writeFile(path, original);
  const proc = spawn(process.execPath, [join(app,'windows/portable.mjs')], {
    env: { ...process.env, SystemRoot: process.env.SystemRoot || dir, DSH_HOME: dir }, stdio: ['pipe','pipe','pipe'],
  });
  const done = once(proc, 'close');
  t.after(async () => { if (proc.exitCode == null) proc.stdin.end('Q\n'); await done; });
  let log = '';
  proc.stdout.on('data', x => { log += x; });
  proc.stderr.on('data', x => { log += x; });
  async function until(check) {
    for (let i = 0; i < 150; i++) { if (await check()) return; await setTimeout(100); }
    assert.fail('condition timed out: ' + log.slice(-1000));
  }
  await until(() => log.includes('控制台地址'));
  const ui = log.match(/控制台地址\s+(http:\/\/[^\s]+)/u)[1];
  const call = async (path, body, pool = 'fish') => {
    const r = await fetch(base+'/v1/'+path, { method: body ? 'POST' : 'GET', headers: {
      authorization:'Bearer '+token, 'content-type':'application/json','x-fish-memory-pool':pool },body:body && JSON.stringify(body)});
    assert(r.ok); return r.json();
  };
  for (const pool of ['fish','studio']) {
    await call('remember',{key:'note',text:pool+' 的玉扣存放在第三个抽屉。',requestId:randomUUID()},pool);
  }
  const provider = createFishMemoryProvider({serviceUrl:base,token,getBinding:()=>({pool:'studio',scope:{mode:'real'}})});
  const source = { conversationId:randomUUID(),providerId:'host-test',sessionId:'paired' };
  const markdown = '### 用户\n我们曾一起核对展品。';
  await provider.saveArchive({source, markdown,day:'2026-11-29',checksum:createHash('sha256').update(markdown).digest('hex')},
    {scopeId:(await provider.resolveScope(source)).id});
  await until(async () => (await call('pools')).pools.every(p => p.vector.embedding.indexed && !p.vector.pending));
  const before = (await call('pools')).pools;
  // Pair chat to a different live service and leave a stale token in the editor.
  const otherToken = 'different-isolated-chat-service-token';
  const other = await startMemory(t, join(dir, 'other-data'), { FISH_MEMORY_TOKEN: otherToken });
  const pairing = JSON.stringify({ serviceUrl: other.base, token: otherToken, sessionIds: ['separate-chat'] });
  const pairPath = join(profile, 'config/fish-buddy-memory.json');
  await writeFile(pairPath, pairing);
  const otherHeaders = { authorization: 'Bearer ' + otherToken };
  const otherBefore = await (await fetch(other.base + '/v1/status', { headers: otherHeaders })).json();
  const {default:puppeteer} = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const browser = await puppeteer.launch({ executablePath:process.env.FISH_MEMORY_TEST_CHROME ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(ui);
  await page.click('.nav-item[data-go=dsh]');
  await page.waitForFunction(url => document.getElementById('dsh-service-url').value === url, {}, other.base);
  await page.click('#edit-agent-connection');
  await page.click('#memory-token', { clickCount: 3 });
  await page.type('#memory-token', 'stale-isolated-chat-session-token');
  await page.click('.nav-item[data-go=models]');
  assert((await page.$eval('#embed-rebuild-help', el => el.textContent)).includes(base));
  await page.waitForFunction(() => document.querySelector('[name=embedModel]').value === 'first');
  await page.select('[name=embedModel]','second');
  const button = '#restart-embedding';
  await page.waitForFunction(() => document.querySelector('[name=dimensions]').value === '4');
  assert.equal(await page.$eval(button, b => b.hidden || b.disabled),false);
  rejectTest = true;
  await page.click(button);
  await page.waitForFunction(() => document.querySelector('#embed-rebuild-status').classList.contains('error'));
  assert.equal(await readFile(path,'utf8'),original);
  assert.equal((await call('status')).vector.embedding.configured.model,'first');
  rejectTest = false;
  await page.click(button);
  const finished = () => page.waitForFunction(() =>
    document.querySelector('#embed-rebuild-status').textContent.includes('2 个记忆池已就绪'));
  await finished();
  const after = (await call('pools')).pools;
  for (const [i,pool] of after.entries()) {
    assert.deepEqual(pool.vector.embedding.indexed,{model:'second',dimensions:4});
    assert.equal(pool.storeId,before[i].storeId);
    assert.notEqual(pool.vector.collection,before[i].vector.collection);
    const answer = await call('context',{query:'另一个语义查询'},pool.name);
    assert.equal(answer.mode,'hybrid');
    assert(answer.memories.some(row => row.text.includes(pool.name+' 的玉扣')));
  }
  assert.equal(after.find(p=>p.name==='studio').archiveIndex.indexed,1);
  const fresh = await readFile(path,'utf8');
  assert(fresh.includes('# unrelated settings survive'));
  assert.equal(parseEnv(fresh).FISH_MEMORY_VECTOR_TIMEOUT_MS,'2100');
  await page.reload();
  await page.click('.nav-item[data-go=models]');
  await page.waitForFunction(() => document.querySelector('[name=embedModel]').value === 'second');
  alternate = true;
  await page.click('#test-dimensions');
  await page.waitForFunction(() => document.querySelector('#embed-index-warning strong').textContent.includes('同名模型输出已变化'));
  await page.click(button);
  await finished();
  const swapped = (await call('pools')).pools;
  assert(swapped.every((p,i)=>p.vector.collection!==after[i].vector.collection && p.storeId===after[i].storeId));
  assert.equal(swapped.find(p=>p.name==='studio').archiveIndex.indexed,1);
  assert.equal(await readFile(pairPath,'utf8'), pairing);
  const otherAfter = await (await fetch(other.base + '/v1/status', { headers: otherHeaders })).json();
  assert.equal(otherAfter.startedAt, otherBefore.startedAt);
  assert.deepEqual(otherAfter.vector.embedding, otherBefore.vector.embedding);
  assert.deepEqual(errors,[]);
});
