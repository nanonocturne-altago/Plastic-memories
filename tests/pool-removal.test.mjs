import assert from 'node:assert/strict';
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { startMemory, tempDir, token } from './helpers.mjs';
import { restoreBackup } from '../src/restore-backup.mjs';

const preview = (memory, name) => memory.call('/v1/pools/removal-preview', { name });
const remove = (memory, name, ticket) => memory.call('/v1/pools/remove', { name, ticket });
const poolHeaders = name => ({ headers: { 'x-fish-memory-pool': name } });
const absent = file => assert.rejects(access(file), { code: 'ENOENT' });

test('删除原默认池、次池及待建池；核对会话、防止过期确认，重启与备份恢复保留其余池', async t => {
  const dir = await tempDir(), data = join(dir, 'data'), configDir = join(dir, 'config');
  const env = { FISH_MEMORY_CONFIG_DIR: configDir, FISH_MEMORY_POOLS: 'fish,keep,other' };
  const memory = await startMemory(t, data, env);
  await mkdir(configDir);
  await writeFile(join(configDir,'console-state.json'), JSON.stringify({version:1, revision:1,pools:['fish','keep','other'],activePool:'fish',
    sessions:[{ pool:'fish', selected:true, sessionId:'offline',title:'离线会话',agentName:'DSH',updatedAt:null }]}));
  const write = (name, key) => memory.call('/v1/remember',{requestId:key,key,text:name + '的' + key},poolHeaders(name));
  assert.equal((await write('fish','one')).status,200);
  assert.equal((await write('keep','keep')).status,200);
  await memory.call('/v1/turns',{sessionId:'offline',turnId:'t1',user:'原文',assistant:'回应'},poolHeaders('fish'));
  const otherFile = join(dir, 'preserve.md');
  await writeFile(otherFile, 'foreign');
  await t.test('归档目录支持文件软链接时放入外部目标', async t => {
    try { await symlink(otherFile, join(data,'archive','link.md')); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      t.skip('当前 Windows 用户没有创建文件软链接的权限');
    }
  });
  const originalId = (await memory.call('/v1/pools')).body.pools.find(p=>p.name==='fish').storeId;
  const first = await preview(memory,'fish');
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.data.memories,1);
  assert.equal(first.body.archiveFiles,1);
  assert.deepEqual(first.body.sessions.map(s=>s.sessionId),['offline']);
  assert.equal((await remove(memory,'other',first.body.ticket)).status,409);
  await write('fish','two');
  assert.equal((await remove(memory,'fish',first.body.ticket)).status,409);
  const fresh = await preview(memory,'fish');
  const result = await remove(memory,'fish',fresh.body.ticket);
  assert.equal(result.status,200, JSON.stringify(result.body));
  assert.deepEqual(result.body.pools.map(p=>p.name),['keep','other']);
  assert.equal((await readFile(otherFile,'utf8')),'foreign');
  assert.deepEqual(JSON.parse(await readFile(join(configDir,'console-state.json'))).sessions,[]);
  await absent(join(data,'fish-memory.sqlite'));
  assert.equal((await remove(memory,'fish',fresh.body.ticket)).status,404);
  assert.equal((await memory.call('/v1/memories')).status,409);
  assert.equal((await memory.call('/v1/memories',undefined,poolHeaders('fish'))).status,404);
  assert.equal((await memory.call('/v1/stats',undefined,poolHeaders('keep'))).body.active,1);
  const next = await preview(memory,'other');
  assert.equal((await remove(memory,'other',next.body.ticket)).status,200);
  await absent(join(data,'pools','other','fish-memory.sqlite'));
  assert.equal((await preview(memory,'keep')).status,409);
  const planned = await memory.call('/v1/pools/removal-preview',{name:'draft',allowPending:true});
  assert.equal(planned.body.pendingOnly,true);
  assert.equal((await remove(memory,'draft',planned.body.ticket)).status,200);
  await memory.stop();
  const reopened = await startMemory(t,data,env);
  const pools = (await reopened.call('/v1/pools')).body;
  assert.deepEqual(pools.pools.map(p=>p.name),['keep']);
  assert.equal((await reopened.call('/v1/pools',{name:'fish'})).status,409);
  const response = await fetch(reopened.base+'/v1/backup',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({category:'all'})});
  assert.equal(response.status,200);
  const zip = join(dir,'isolated.zip');
  await writeFile(zip,Buffer.from(await response.arrayBuffer()));
  const restored = await restoreBackup(zip,dir);
  assert.equal(restored.pools,1);
  const again = await reopened.call('/v1/pools',{name:'fish',recreate:true});
  assert.equal(again.status,200);
  assert.notEqual(again.body.pools.find(p=>p.name==='fish').storeId,originalId);
  assert.equal((await reopened.call('/v1/stats',undefined,poolHeaders('fish'))).body.active,0);
});

test('中断的向量清理封锁旧池，重启后完成，同名旧确认无法重放', async t => {
  const data = await tempDir();
  const name = 'fish_buddy_test_123456789abcdef0_warm_v1';
  let owner, exists = true, fail = true;
  const mock = createServer((req,res) => {
    const send = (code,result) => res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify({status:'ok',result}));
    if (req.url === '/collections') return send(200,{collections:exists ? [{name}] : []});
    if (req.url !== '/collections/'+name || !exists) return send(404,null);
    if (req.method === 'GET') return send(200,{config:{metadata:{store_id:owner}}});
    if (req.method === 'DELETE' && fail) return send(503,null);
    if (req.method === 'DELETE') { exists = false; return send(200,true); }
    return send(400,null);
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(()=>new Promise(done=>mock.close(done)));
  const env = { FISH_MEMORY_POOLS:'test', FISH_MEMORY_QDRANT_URL:'http://127.0.0.1:'+mock.address().port };
  const first = await startMemory(t,data,env);
  owner = (await first.call('/v1/pools')).body.pools.find(p=>p.name==='test').storeId;
  const plan = await preview(first,'test');
  assert.equal(plan.body.vectorCollections,1);
  const interrupted = await remove(first,'test',plan.body.ticket);
  assert.equal(interrupted.status,503);
  const registry = (await first.call('/v1/pools')).body;
  assert.equal(registry.pendingRemoval,'test');
  assert.equal((await first.call('/v1/stats',undefined,poolHeaders('test'))).status,404);
  assert.equal((await first.call('/v1/pools',{name:'test',recreate:true})).status,409);
  assert.equal((await first.call('/v1/backup',{category:'all'})).status,409);
  await access(join(data,'pools/test/fish-memory.sqlite'));
  await first.stop();
  fail = false;
  const restarted = await startMemory(t,data,env);
  assert.equal(exists,false);
  assert.equal((await restarted.call('/v1/pools')).body.pendingRemoval,undefined);
  await absent(join(data,'pools/test/fish-memory.sqlite'));
  assert.equal((await restarted.call('/v1/pools',{name:'test',recreate:true})).status,200);
  assert.equal((await remove(restarted,'test',plan.body.ticket)).status,409);
});

test('只读配置目录下仍能完成删池、重启及备份', async t => {
  const dir = await tempDir(), config = join(dir, 'config'), data = join(dir, 'data');
  await mkdir(config);
  const state = { version: 1, revision: 0, pools: ['fish', 'other'], activePool: 'other', sessions: [] };
  const preferences = join(config, 'console-state.json');
  await writeFile(preferences, JSON.stringify(state));
  // Model a read-only mount at the exact write boundary, including on Windows and as root.
  const preload = join(dir, 'readonly.mjs');
  await writeFile(preload, [
    "import fs from 'node:fs/promises';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { join } from 'node:path';",
    "const mkdir = fs.mkdir;",
    "fs.mkdir = (path, ...args) => {",
    "  if (path === join(process.env.FISH_MEMORY_CONFIG_DIR, '.console-state.lock'))",
    "    throw Object.assign(new Error('read-only mount'), { code: 'EROFS' });",
    "  return mkdir(path, ...args);",
    "};",
    "syncBuiltinESMExports();",
  ].join('\n'));
  const env = { FISH_MEMORY_POOLS: 'other', FISH_MEMORY_CONFIG_DIR: config, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
  const memory = await startMemory(t, data, env);
  const plan = await preview(memory, 'other');
  assert.equal(plan.status, 200);
  assert.equal((await remove(memory, 'other', plan.body.ticket)).status, 200);
  assert.deepEqual(JSON.parse(await readFile(preferences)), state);
  await absent(join(data, 'pools/other/fish-memory.sqlite'));
  await memory.stop();
  const reopened = await startMemory(t, data, env);
  const { body } = await reopened.call('/v1/pools');
  assert.deepEqual(body.removed, ['other']);
  assert.equal(body.pendingRemoval, undefined);
  const res = await fetch(reopened.base + '/v1/backup', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{"category":"memory"}' });
  assert.equal(res.status, 200);
  assert.ok((await res.arrayBuffer()).byteLength);
});
