import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readdir, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { buildContext } from '../src/context.mjs';
import { openStore } from '../src/store.mjs';
import { createVectorIndex } from '../src/vector.mjs';
import { createHistoryService } from '../src/history.mjs';
import { loadConfig } from '../src/config.mjs';
import { createBackup } from '../src/backup.mjs';
import { restoreBackup } from '../src/restore-backup.mjs';
import { erasePool, removalInventory, storageSignature } from '../src/pool-removal.mjs';
import { archiveContext, realMemoryContext } from '../dsh/context-formatter.mjs';
import { candidateSignals } from '../src/retrieval.mjs';
import { realScope, scopeKey } from '../dsh/scope.mjs';
import { startTestQdrant, tempDir, token } from './helpers.mjs';

const realTest = { skip: !process.env.FISH_MEMORY_TEST_QDRANT_BIN };
const query = '昨天下午我整理了桌面，又把展览门票放进抽屉，晚饭过后顺手给窗台植物浇水。现在翻到另一张便签，想核对上次留下的那个编号。青铜雨燕';
const rp = { mode: 'roleplay', worldId: 'test', timelineId: 'one' };

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const dir = await tempDir();
  const controls = { embed: true, rerank: true, queryCalls: 0, rankCalls: 0, embedCalls: 0 };
  const model = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/rerank') {
      controls.rankCalls++;
      if (!controls.rerank) return res.writeHead(503).end();
      return res.end(JSON.stringify({ results: body.documents.map((text,index) =>
        ({ index, relevance_score: text.includes('青铜雨燕') ? 1 : 0 })) }));
    }
    controls.embedCalls++;
    if (body.input === query) {
      controls.queryCalls++;
      if (controls.stallQuery) return;
    }
    if (!controls.embed) return res.writeHead(503).end();
    return res.end(JSON.stringify({ data: [{ embedding: body.input === query ? [0,1] : [1,0] }] }));
  });
  const address = await startTestQdrant(t, join(dir, 'qdrant'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  const config = loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_DATA_DIR: dataDir,
    FISH_MEMORY_CONFIG_DIR: join(dir, 'config'), FISH_MEMORY_QDRANT_URL: address,
    FISH_MEMORY_EMBED_URL: model, FISH_MEMORY_EMBED_MODEL: 'fixture', FISH_MEMORY_EMBED_DIM: '2' });
  const store = openStore(join(dataDir, 'fish-memory.sqlite'));
  await mkdir(config.archiveDir, { recursive: true });
  let closed = false;
  function closeStore() {
    if (!closed) store.close();
    closed = true;
  }
  t.after(closeStore);
  const history = createHistoryService(config, store);
  const makeIndex = options => createVectorIndex({ ...config, ...options }, store, history);
  const put = (key, text, scope = realScope) => store.remember({ key, text, scope,
    requestId: key + scopeKey(scope), kind: 'fact', importance: 0.5 });
  return { config, store, history, model, address, controls, dir, makeIndex, put, closeStore };
}

test('BM25 只接收当前范围和有效修订的正有限分，保留高于 1 的原分', () => {
  const store = openStore(':memory:');
  try {
    const row = store.remember({ key: 'bird', text: '青铜雨燕', kind: 'fact', importance: 0.5, requestId: 'bird' });
    const id = store.keywords(['雨燕'])[0].id;
    const point = score => ({ id, score, payload: { revision: row.revision } });
    const hits = [point(NaN), point(-1), point(0), { ...point(3), payload: { revision: 0 } }, point(7)];
    const result = candidateSignals(query, [], null, store, realScope, {}, '', [], [], hits);
    assert.equal(result.staleVectorCount, 1);
    assert.equal(result.candidates[0].bm25Score, 7);
    assert.equal(result.candidates[0].vectorScore, null);
    assert.equal(candidateSignals(query, [], null, store, rp, {}, '', [], [], hits).candidates.length, 0);
  } finally { store.close(); }
});

test('长查询末尾专名实际进入现实与 RP 回复上下文，单路及重排故障独立回退', realTest, async t => {
  const { config, store, model, controls, makeIndex, put } = await fixture(t);
  const index = makeIndex(); t.after(() => index.close());
  for (const [scope, marker] of [[realScope, '松绿'], [rp, '浅蓝']]) {
    put('target', '青铜雨燕由' + marker + '小组保管。', scope);
    put('generic', '我们最近都在整理事情。', scope);
    for (let i = 0; i < 6; i++) put('filler' + i, '陶罐放在仓库的第' + i + '排。', scope);
  }
  await index.sync();
  assert.equal(index.status().bm25, true);
  for (const [scope, marker, other] of [[realScope,'松绿','浅蓝'], [rp,'浅蓝','松绿']]) {
    for (const mode of ['conservative', 'rerank', 'fallback']) {
      controls.rerank = mode !== 'fallback';
      const before = controls.queryCalls;
      const cfg = mode === 'conservative' ? config : { ...config, rerankUrl: model, rerankTimeout: 3000 };
      const result = await buildContext(query, cfg, store, index, null, scope);
      assert.equal(controls.queryCalls - before, 1);
      const prompt = scope.mode === 'real' ? realMemoryContext(result, false) : result.context;
      assert(prompt.includes(marker)); assert(!prompt.includes(other));
      assert.deepEqual(result.memories.map(m => m.key), ['target']);
      const hit = result.trace.candidates.find(e => e.selected);
      assert.equal(hit.vectorScore, null); assert(hit.bm25Score > 1); assert.equal(hit.bm25Rank, 0);
      if (mode === 'fallback') assert.equal(result.strategy, 'conservative_fallback');
      if (mode === 'rerank') assert(result.reranked);
    }
  }
  controls.embed = false;
  assert((await buildContext(query, config, store, index)).context.includes('松绿'));
  assert.equal(await index.search(query), null);
  controls.embed = true;
  controls.stallQuery = true;
  const timedOut = await buildContext(query, config, store, index);
  assert.deepEqual(timedOut.memories.map(row => row.key), ['target']);
  assert.equal(timedOut.trace.candidates.find(c => c.selected).vectorScore, null);
});

test('真实冷档 BM25 引文包含切片末端专名，改页、删页与 RP 范围不泄漏', realTest, async t => {
  const { config, history, makeIndex } = await fixture(t);
  const index = makeIndex(); t.after(() => index.close());
  const folder = join(config.archiveDir, 'contexts/real/conversations', '01234567-89ab-cdef-0123-456789abcdef', 'a'.repeat(64));
  await mkdir(folder, { recursive: true });
  const path = join(folder, '2026-11-18-000001.md');
  const markdown = '### 用户\n' + '雨'.repeat(1320) + '青铜雨燕交给松绿小组。';
  await writeFile(path, markdown);
  const deadline = Date.now() + 25000;
  do {
    await index.sync();
    if (index.archiveStatus().bm25 && index.archiveStatus().indexed === 1) break;
    await delay(200);
  } while (Date.now() < deadline);
  assert(index.archiveStatus().bm25);
  const result = await index.searchWithArchive(query, realScope);
  assert.deepEqual(result.archive, []); assert(result.archiveBm25.length > 0);
  const recalled = await history.recallArchive(query, result.archive, result.archiveBm25);
  assert.equal(recalled[0]?.speaker, '用户');
  assert.match(archiveContext(recalled), /青铜雨燕/);
  assert.equal((await index.searchWithArchive(query, rp)).archiveBm25, null);
  await writeFile(path, markdown + '已修改');
  assert.deepEqual(await history.recallArchive(query, [], result.archiveBm25), []);
  await rm(path);
  assert.deepEqual(await history.recallArchive(query, [], result.archiveBm25), []);
});

test('旧服务拒绝创建 BM25 索引时，温层仍可同步及稠密召回', realTest, async t => {
  const { config, store, address, makeIndex, put } = await fixture(t);
  let attempts = 0;
  const proxy = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url.includes('/index?') && JSON.parse(body).field_name === 'text') {
      attempts++; return res.writeHead(400).end();
    }
    const upstream = await fetch(address + req.url, { method: req.method, headers: { 'content-type': 'application/json' },
      ...(body.length ? { body } : {}) });
    res.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()));
  });
  const index = makeIndex({ qdrantUrl: proxy }); t.after(() => index.close());
  put('dense', '旧实例依旧能定位橘子。');
  await index.sync(); await index.sync();
  assert.equal(attempts, 1);
  assert.equal(index.status().bm25, false);
  assert.equal(index.status().state, 'ready');
  const result = await buildContext('香蕉水果', config, store, index);
  assert(result.context.includes('定位橘子'));
  assert.equal(result.trace.candidates[0].bm25Score, null);
});

async function allocatedBytes(dir) {
  let total = 0;
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) total += await allocatedBytes(path);
    else if (item.isFile()) {
      const info = await stat(path);
      total += Number.isFinite(info.blocks) ? info.blocks * 512 : info.size;
    }
  }
  return total;
}

test('旧池升级中断续建、环境开关回切、忘记、两代快照恢复及删池', realTest, async t => {
  const { config, store, address, dir, makeIndex, put, closeStore } = await fixture(t);
  const off = loadConfig({ FISH_MEMORY_TOKEN: token, FISH_MEMORY_QDRANT_BM25: '0' }).qdrantBm25;
  assert.equal(off, false); assert.equal(config.qdrantBm25, true);
  let index = makeIndex({ qdrantBm25: off });
  t.after(() => index.close());
  const folder = join(config.archiveDir, 'contexts/real/conversations', '01234567-89ab-cdef-0123-456789abcdef', 'b'.repeat(64));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '2026-11-18-000001.md'), '### 用户\n冷档保留铜铃的准确编号。');
  for (let i = 0; i < 20; i++) put('seed' + i, i === 0 ? '青铜雨燕保存在北楼。' : '临时语料第' + i + '份。');
  await index.sync(); await index.sync();
  const old = index.status().collection;
  const oldArchive = index.archiveStatus().collection;
  const payloads = async name => {
    const response = await fetch(address + '/collections/' + name + '/points/scroll', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: 64, with_payload: true }),
    });
    assert(response.ok); return (await response.json()).result.points.map(point => point.payload);
  };
  assert((await payloads(old)).every(p => !Object.hasOwn(p, 'text')));
  assert.equal((await payloads(oldArchive))[0].text, undefined);
  assert(!(await buildContext(query, config, store, index)).context.includes('青铜雨燕'));
  const disk = () => allocatedBytes(join(dir, 'qdrant', 'storage'));
  const before = await disk(), start = performance.now();
  await index.close(); index = makeIndex();
  await index.sync();
  assert.equal(index.status().pending, 4);
  const firstBatch = await disk();
  const current = index.status().collection;
  assert.notEqual(old, current);
  await index.close(); index = makeIndex();
  await index.sync(); assert.equal(index.status().pending, 0);
  assert.equal(index.status().collection, current);
  assert.equal((await payloads(current)).filter(p => p.text).length, 20);
  const currentArchive = index.archiveStatus().collection;
  assert.notEqual(currentArchive, oldArchive);
  assert.match((await payloads(currentArchive))[0].text, /铜铃/);
  const elapsed = performance.now() - start;
  const peak = Math.max(before, firstBatch, await disk());
  t.diagnostic('20 条旧记忆分批续建 ' + Math.round(elapsed) + ' ms，Qdrant storage 基线 ' + before + ' B，阶段采样峰值 ' + peak + ' B');
  assert((await buildContext(query, config, store, index)).context.includes('青铜雨燕'));
  const id = store.id;
  store.forget({ requestId: 'forget-seed', key: 'seed0', expectedRevision: 1, scope: realScope });
  assert(!(await buildContext(query, config, store, index)).context.includes('青铜雨燕'));
  await index.sync();
  await index.close(); index = makeIndex({ qdrantBm25: false });
  await index.sync(); await index.sync();
  assert.equal(index.status().collection, old);
  assert.equal((await payloads(old)).length, 19);
  assert.equal((await payloads(current)).length, 19);
  const backup = await createBackup({ config, store, index, category: 'vectors', signal: AbortSignal.timeout(30000) });
  t.after(backup.cleanup);
  const restored = await restoreBackup(backup.path, join(dir, 'restores'));
  assert.equal(restored.snapshots, 4);
  const manifest = JSON.parse(await readFile(join(restored.directory, 'backup-manifest.json')));
  const owned = [old, oldArchive, current, currentArchive].sort();
  assert.deepEqual(manifest.collections.map(c => c.name).sort(), owned);
  const fresh = await startTestQdrant(t, join(dir, 'restored-qdrant'));
  const snapshot = manifest.collections.find(c => c.name === currentArchive);
  const upload = new FormData();
  upload.set('snapshot', new Blob([await readFile(join(restored.directory, snapshot.path))]), 'archive.snapshot');
  const imported = await fetch(fresh + '/collections/' + currentArchive + '/snapshots/upload?wait=true', { method: 'POST', body: upload });
  assert(imported.ok, await imported.text());
  const recall = await fetch(fresh + '/collections/' + currentArchive + '/points/query', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: { text: '铜铃' }, using: 'text', with_payload: true }) });
  assert.match((await recall.json()).result.points[0].payload.text, /冷档保留铜铃/);
  const inventory = await removalInventory(config, { config, store }, true);
  assert.deepEqual(inventory.collections, owned);
  // Only this isolated store owns the collections and database.
  await index.close(); closeStore();
  await erasePool(config, { ...inventory, root: true, storage: storageSignature(config), storeId: id, name: config.companion });
  assert.deepEqual((await (await fetch(address + '/collections')).json()).result.collections, []);
});

test('双跳前的 BM25 核对与现有通道同范围、同顺序，不请求问句嵌入', realTest, async t => {
  const { makeIndex, put, controls } = await fixture(t);
  const index = makeIndex({});
  t.after(() => index.close());
  assert.equal(await index.readWarmBm25(query, rp), null);
  put('ground', '青铜雨燕图样保存在蓝匣。', realScope);
  put('story', '青铜雨燕图样保存在灰柜。', rp);
  await index.sync();
  assert.equal(index.status().bm25, true);
  for (const s of [realScope,rp]) {
    const before = controls.queryCalls;
    const local = await index.readWarmBm25(query, s);
    assert.equal(controls.queryCalls, before);
    assert.ok(local?.length);
    assert.ok(local.every(p => p.payload.scope_key === scopeKey(s)));
    const full = await index.searchChannels(query, s, { limit:24, minScore:0.62 });
    assert.equal(controls.queryCalls, before + 1);
    assert.deepEqual(local, full.warmBm25);
  }
  await index.whilePaused(async () => assert.equal(await index.readWarmBm25(query, realScope), null));
});

test('真实 BM25 核对后按作用域整组返回，切回 always 立即复用原索引', realTest, async t => {
  const { config, model, address, store, controls, put, makeIndex } = await fixture(t);
  const options = mode => loadConfig({
    FISH_MEMORY_TOKEN:token, FISH_MEMORY_DATA_DIR:config.dataDir, FISH_MEMORY_CONFIG_DIR:config.configDir,
    FISH_MEMORY_QDRANT_URL:address, FISH_MEMORY_EMBED_URL:model, FISH_MEMORY_EMBED_MODEL:'fixture',
    FISH_MEMORY_EMBED_DIM:'2', FISH_MEMORY_RERANK_URL:model, FISH_MEMORY_RERANK_MODEL:'fixture',
    FISH_MEMORY_RERANK_MODE:mode
  });
  put('shape','青铜雨燕的翼尖刻有圆环。');
  put('owner','青铜雨燕暂由西馆保管。');
  put('shape','青铜雨燕在另一条剧情线中已经熔毁。',rp);
  const index = makeIndex({});
  t.after(() => index.close());
  await index.sync();
  assert.equal(index.status().bm25,true);
  const before = controls.embedCalls;
  const fast = await buildContext('青铜雨燕',options('adaptive'),store,index);
  assert.equal(fast.trace.rerankDiagnostic.reason,'adaptive_skip');
  assert.equal(fast.trace.adaptive.bm25Checks,1);
  assert.deepEqual(fast.trace.adaptive.checks.map(c => [c.phase,c.group]),[['local',true],['bm25',true]]);
  assert.deepEqual([controls.embedCalls,controls.rankCalls],[before,0]);
  assert.deepEqual(fast.memories.map(m => m.key).sort(),['owner','shape']);
  assert.match(fast.context,/圆环/);
  assert.match(fast.context,/西馆/);
  assert.doesNotMatch(fast.context,/熔毁/);
  const regular = await buildContext('青铜雨燕',options('always'),store,index);
  assert.equal(regular.trace.adaptive,undefined);
  assert.equal(regular.reranked,true);
  assert.deepEqual([controls.embedCalls,controls.rankCalls],[before+1,1]);
  assert.deepEqual(new Set(regular.memories.map(m => m.text)),new Set(fast.memories.map(m => m.text)));
});
