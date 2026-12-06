import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { freePort } from './helpers.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);
const memoryToken = 'isolated-real-qdrant-memory-token-26';
const qdrantKey = 'isolated-real-qdrant-api-key-26';
const secrets = { fish: 'fish 的校验口令是珊瑚灯塔', sakana: 'sakana 的校验口令是鲸鱼星河' };
const labels = { fish: '苍玉风铃', sakana: '琥珀灯船' };
const longPrefix = '昨天下午我整理了桌面，又把展览门票放进抽屉，晚饭过后顺手给窗台植物浇水。现在翻到另一张便签，想核对上次留下的那个编号。';

function startProcess(program, args, options) {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  child.on('error', error => { log += error.stack; });
  return { child, log: () => log, async stop() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    try { await Promise.race([exited, setTimeout(5000, undefined, { ref: false }).then(() => { throw new Error('Test process shutdown timed out'); })]); }
    catch { child.kill('SIGKILL'); await exited; }
  } };
}

async function waitFor(check, failure, milliseconds = 12000) {
  const end = Date.now() + milliseconds;
  let lastError;
  while (Date.now() < end) {
    try { const result = await check(); if (result) return result; }
    catch (error) { lastError = error; }
    await setTimeout(80);
  }
  assert.fail(failure() + (lastError ? '\n' + lastError.message : ''));
}

test('真实 Qdrant、Stage 和 DSH 验证双池创建、界面绑定、隔离与完整重启', { timeout: 180000 }, async t => {
  assert(process.env.FISH_MEMORY_TEST_QDRANT_BIN, '请指定隔离运行的 Qdrant 可执行文件');
  assert(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER, '请指定 Stage app/chat/deepseek.mjs');
  assert(process.env.FISH_MEMORY_TEST_BROWSER_MODULE, '请指定 puppeteer-core 模块');
  const { createDeepSeekProvider } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER));
  const { createChatService } = await import(new URL('service.mjs', pathToFileURL(process.env.FISH_MEMORY_TEST_STAGE_ADAPTER)));
  const { default: puppeteer } = await import(pathToFileURL(process.env.FISH_MEMORY_TEST_BROWSER_MODULE));
  const scratch = await mkdtemp(join(tmpdir(), 'fish-real-pools-'));
  const dshHome = join(scratch, 'dsh');
  const consoleDirectory = join(scratch, 'console');
  const dataDirectory = join(scratch, 'memory');
  const stageDataDirectory = join(scratch, 'stage-data');
  const stageDirectory = join(stageDataDirectory, 'isolated-profile', 'deepseek');
  const downloads = join(scratch, 'downloads');
  const dshConfig = join(dshHome, 'fish-buddy-memory.json');
  const dshHost = process.env.FISH_MEMORY_TEST_DSH_HOST || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  const report = { scratchDirectory: scratch, checkpoints: [], modelResponses: 'local deterministic fixtures' };
  const logs = [];
  let qdrant;
  let memory;
  let setup;
  let stage;
  let chat;
  let browser;
  let phase = 'bootstrap';
  let messageId = 0;
  const captures = [];
  const sessionIds = {};
  const qdrantPort = await freePort();
  const memoryPort = await freePort();
  const setupPort = await freePort();
  const qdrantAddress = `http://127.0.0.1:${qdrantPort}`;
  const memoryAddress = `http://127.0.0.1:${memoryPort}`;
  const setupAddress = `http://127.0.0.1:${setupPort}`;
  const environmentBefore = new Map();
  const fixture = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
      if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'isolated-test-embedding', meta: { n_embd: 4 } }] }));
      if (request.url === '/v1/embeddings') {
        assert.equal(body.model, 'isolated-test-embedding');
        const embedding = String(body.input).startsWith(longPrefix) ? [-1, 0, 0, 0] : [1, 0.5, 0.25, 0.125];
        return response.end(JSON.stringify({ data: [{ embedding }] }));
      }
      if (request.method !== 'POST' || !request.url.endsWith('/messages')) return response.writeHead(404).end();
      const capturedPhase = phase;
      captures.push({ phase: capturedPhase, body });
      const callId = 'toolu_isolated_' + capturedPhase;
      const action = capturedPhase.startsWith('write-') ? 'fish_remember'
        : capturedPhase.startsWith('recall-') ? 'fish_recall' : null;
      const review = JSON.stringify(body.system || '').includes('写前核对员');
      let reviewResult;
      if (review) {
        const content = body.messages.at(-1).content;
        const input = JSON.parse(typeof content === 'string' ? content : content.find(block => block.type === 'text').text);
        const approved = input.candidates.flatMap(({ text }, i) => input.sources.user.includes(text) ? [i] : []);
        reviewResult = JSON.stringify({ approved, userSupported: approved });
      }
      const callTool = !review && action && body.tools?.some(tool => tool.name === action) && !JSON.stringify(body.messages).includes(callId);
      const pool = capturedPhase.split('-')[1];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type, data) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      event('message_start', { message: { type: 'message', id: 'msg_isolated_' + ++messageId, role: 'assistant',
        model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } });
      if (callTool) {
        event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: callId, name: action, input: {} } });
        const input = action === 'fish_remember' ? { key: 'pool.secret', text: secrets[pool], kind: 'fact' }
          : { query: '校验口令' };
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reviewResult ?? '独立测试完成' } });
      }
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: callTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
      event('message_stop', {});
      response.end();
    } catch (error) { response.destroy(error); }
  });

  const call = async (path, body, pool) => {
    const response = await fetch(memoryAddress + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + memoryToken,
        ...(pool ? { 'x-fish-memory-pool': pool } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const qdrantCall = async path => {
    const response = await fetch(qdrantAddress + path, { headers: { 'api-key': qdrantKey } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const poolsReady = () => waitFor(async () => {
    const result = await call('/v1/pools');
    return result.body.pools?.length === 2 && result.body.pools.every(pool => pool.vector.state === 'ready' && pool.vector.pending === 0) && result.body.pools;
  }, () => memory.log());
  const reply = async (session, text, nextPhase) => {
    phase = nextPhase;
    let visible = '';
    const result = await session.reply(text, { signal: AbortSignal.timeout(22000), onText: chunk => { visible += chunk; } });
    assert.equal(result.status, 'completed');
    assert.match(visible, /独立测试完成/);
  };
  const startQdrant = async () => {
    qdrant = startProcess(process.env.FISH_MEMORY_TEST_QDRANT_BIN, ['--config-path', join(scratch, 'qdrant.yaml')], {
      cwd: scratch, env: { PATH: process.env.PATH },
    });
    logs.push(['qdrant-' + logs.length + '.log', qdrant]);
    await waitFor(async () => (await fetch(qdrantAddress + '/healthz', { headers: { 'api-key': qdrantKey } })).ok, () => qdrant.log());
  };
  const startMemory = async fixtureAddress => {
    memory = startProcess(process.execPath, [join(project, 'src/server.mjs')], { cwd: scratch, env: {
      PATH: process.env.PATH, FISH_MEMORY_TOKEN: memoryToken, FISH_MEMORY_PORT: String(memoryPort),
      FISH_MEMORY_DATA_DIR: dataDirectory, FISH_MEMORY_CONFIG_DIR: join(consoleDirectory, 'config'),
      FISH_MEMORY_COMPANION: 'fish', FISH_MEMORY_POOLS: 'fish',
      FISH_MEMORY_QDRANT_URL: qdrantAddress, FISH_MEMORY_QDRANT_KEY: qdrantKey,
      FISH_MEMORY_EMBED_URL: fixtureAddress + '/v1', FISH_MEMORY_EMBED_MODEL: 'isolated-test-embedding', FISH_MEMORY_EMBED_DIM: '4',
      ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
    } });
    logs.push(['memory-' + logs.length + '.log', memory]);
    await waitFor(async () => (await fetch(memoryAddress + '/healthz')).ok, () => memory.log());
  };

  try {
    await Promise.all([dshHome, consoleDirectory, stageDirectory, downloads].map(directory => mkdir(directory, { recursive: true })));
    await writeFile(join(scratch, 'qdrant.yaml'), `telemetry_disabled: true\nservice:\n  host: 127.0.0.1\n  http_port: ${qdrantPort}\n  grpc_port: null\n  api_key: ${qdrantKey}\nstorage:\n  storage_path: ${JSON.stringify(join(scratch, 'qdrant-storage'))}\n  snapshots_path: ${JSON.stringify(join(scratch, 'qdrant-snapshots'))}\n`);
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const fixtureAddress = `http://127.0.0.1:${fixture.address().port}`;
    const environment = { DSH_HOME: dshHome, DEEPSEEK_BASE_URL: fixtureAddress,
      DEEPSEEK_API_KEY: 'isolated-test-provider-key', DO_NOT_TRACK: '1', STAGE_DSH_PATH: dshHost, FISH_MEMORY_DSH_CONFIG: dshConfig };
    for (const [key, value] of Object.entries(environment)) { environmentBefore.set(key, process.env[key]); process.env[key] = value; }
    await startQdrant();
    assert.deepEqual((await qdrantCall('/collections')).result.collections, []);
    report.qdrant = { version: (await qdrantCall('/')).version, address: qdrantAddress, pid: qdrant.child.pid };
    report.checkpoints.push('Qdrant started with an empty, dedicated storage directory');
    await startMemory(fixtureAddress);
    const profile = join(dshHome, 'profiles/acp');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'isolated-pools-acp', private: true, dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } } }));
    await writeFile(join(profile, 'cordis.yml'), '[]\n');
    await writeFile(join(profile, 'cordis.patch.yml'), '[]\n');
    await exec(dshHost, ['plugin', '--profile', 'acp', 'add', 'link:' + join(project, 'dsh')], {
      cwd: scratch, env: process.env, timeout: 60000, maxBuffer: 1024 * 1024,
    });
    await writeFile(dshConfig, JSON.stringify({ serviceUrl: memoryAddress, token: memoryToken, sessionIds: [], captureTurns: true, extraction: { enabled: false } }));
    stage = createDeepSeekProvider({ directory: stageDirectory, onChange() {} });
    chat = createChatService({ directory: join(stageDataDirectory, 'isolated-profile', 'conversations'), providers: [stage], onChange() {} });
    for (const name of ['fish', 'sakana']) {
      phase = 'bootstrap-' + name;
      const { id } = await chat.create();
      await chat.send(id, '建立独立测试会话 ' + name);
      const current = await waitFor(async () => {
        const { current } = await chat.snapshot(id);
        if (current.turns.at(-1)?.status === 'failed') assert.fail(current.turns.at(-1).note);
        return current.turns.at(-1)?.status === 'completed' && current;
      }, () => 'Stage did not complete the new conversation');
      sessionIds[name] = current.sessionId;
      assert(sessionIds[name]);
    }
    await chat.shutdown();
    chat = undefined;
    stage = undefined;
    report.sessionIds = sessionIds;

    await writeFile(join(consoleDirectory, 'fish-memory.env'), 'FISH_MEMORY_PORT=' + memoryPort + '\nFISH_MEMORY_TOKEN=' + memoryToken);
    setup = startProcess(process.execPath, [join(project, 'src/setup.mjs')], { cwd: scratch, env: {
      PATH: process.env.PATH, DSH_HOME: dshHome, FISH_MEMORY_DSH_CONFIG: dshConfig,
      FISH_MEMORY_STAGE_DATA_DIR: stageDataDirectory,
      FISH_MEMORY_SETUP_DIR: consoleDirectory, FISH_MEMORY_SETUP_PORT: String(setupPort),
      ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
    } });
    logs.push(['setup.log', setup]);
    await waitFor(async () => (await fetch(setupAddress)).ok, () => setup.log());
    browser = await puppeteer.launch({ executablePath: process.env.FISH_MEMORY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.url().endsWith('/api/models')) {
        return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 503, body: {} }) });
      }
      if (request.url().endsWith('/api/overview-status')) {
        return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: false }) });
      }
      return request.continue();
    });
    const downloadSession = await page.createCDPSession();
    await downloadSession.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await page.goto(setupAddress, { waitUntil: 'networkidle0' });
    await page.click('.nav-item[data-go="service"]');
    await page.click('#add-pool-toggle');
    await page.type('#new-pool-name', 'sakana');
    await page.click('#create-pool');
    await page.waitForFunction(() => document.querySelector('#pool-status').textContent.includes('已创建'));
    const initialPools = await poolsReady();
    assert.deepEqual(initialPools.map(pool => pool.name), ['fish', 'sakana']);
    report.pools = initialPools;
    report.checkpoints.push('The GUI created sakana alongside fish in the real Qdrant process');
    await page.click('.nav-item[data-go="dsh"]');
    for (const name of ['fish', 'sakana']) {
      if (!await page.$eval('.session-manual', el => el.open)) await page.click('.session-manual summary');
      await page.select('#manual-session-pool', name);
      await page.type('#manual-session-id', sessionIds[name]);
      await page.click('#bind-manual-session');
      await page.waitForFunction(() => !document.querySelector('#bind-manual-session').disabled, { timeout: 12000 });
      assert.equal(await page.$eval('#manual-session-status', element => element.textContent), '已绑定到 ' + name + '。');
    }
    await page.click('.nav-item[data-go="export"]');
    await page.click('#export-dsh');
    const exported = await waitFor(async () => {
      try { return JSON.parse(await readFile(join(downloads, 'fish-buddy-memory.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }, () => 'The GUI did not export the DSH configuration');
    assert.deepEqual(exported.pools, ['fish', 'sakana'].map(name => ({ name, sessionIds: [sessionIds[name]] })));
    assert.deepEqual(new Set(exported.sessionIds), new Set(Object.values(sessionIds)));
    exported.extraction.enabled = false;
    await writeFile(dshConfig, JSON.stringify(exported));
    const savedDshConfig = await readFile(dshConfig, 'utf8');
    report.checkpoints.push('The GUI looked up both real ACP session IDs and exported their pool bindings');

    stage = createDeepSeekProvider({ directory: stageDirectory, onChange() {} });
    for (const name of ['fish', 'sakana']) {
      const session = await stage.openSession(sessionIds[name]);
      await reply(session, '帮我记住：' + secrets[name] + '。', 'write-' + name);
      const detail = await call('/v1/memory?key=pool.secret', undefined, name);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.current.text, secrets[name]);
      const unique = await call('/v1/remember', { requestId: 'same-request-id', key: name + '.only', text: name + ' 的专属隔离标记是' + labels[name] }, name);
      assert.equal(unique.status, 200);
    }
    await poolsReady();
    for (const name of ['fish', 'sakana']) {
      const other = name === 'fish' ? 'sakana' : 'fish';
      assert.equal((await call('/v1/memory?key=' + other + '.only', undefined, name)).status, 404);
      const context = (await call('/v1/context', { query: '校验口令' }, name)).body;
      assert.equal(context.mode, 'hybrid');
      assert(context.memories.some(memory => memory.text === secrets[name]));
      assert(!JSON.stringify(context).includes(secrets[other]));
      assert(context.trace.candidates.some(candidate => candidate.vectorScore > 0));
      const session = await stage.openSession(sessionIds[name]);
      // This fact has only been written by HTTP. It cannot come from earlier chat turns.
      const textQuery = longPrefix + labels[name];
      const verified = (await call('/v1/context', { query: textQuery }, name)).body;
      const selected = verified.trace.candidates.find(c => c.key === name + '.only' && c.selected);
      assert(selected?.bm25Rank === 0 && selected.vectorScore === null);
      await reply(session, textQuery, 'bm25-' + name);
      const firstPrompt = captures.find(capture => capture.phase === 'bm25-' + name).body;
      assert(JSON.stringify(firstPrompt).includes(name + ' 的专属隔离标记是' + labels[name]));
      assert(!JSON.stringify(firstPrompt).includes(labels[other]));
      await reply(session, '回忆校验口令。', 'recall-' + name);
      const prompts = JSON.stringify(captures.filter(capture => capture.phase === 'recall-' + name).map(capture => capture.body.messages));
      assert(prompts.includes(secrets[name]));
      assert(!prompts.includes(secrets[other]));
      const binding = await waitFor(async () => {
        const result = await call('/v1/overview-status', { sessionIds: [sessionIds[name]], extractionEnabled: false, sessionOnly: true }, name);
        return result.body.lights?.sessions.state === 'ready';
      }, () => 'DSH did not report the bound session for ' + name);
      assert(binding);
      const wrongPool = await call('/v1/overview-status', { sessionIds: [sessionIds[name]], extractionEnabled: false, sessionOnly: true }, other);
      assert.equal(wrongPool.body.lights.sessions.state, 'idle');
    }
    report.checkpoints.push('Real DSH tools, automatic recall, same-key facts and same request IDs stayed inside their assigned pools');
    for (const pool of initialPools) {
      const info = (await qdrantCall('/collections/' + pool.vector.collection)).result;
      assert.equal(info.points_count, 2);
      assert.equal(info.config.metadata.store_id, pool.storeId);
    }
    assert.equal((await qdrantCall('/collections')).result.collections.length, 2);

    const unbound = await stage.openSession();
    await reply(unbound, '查看校验口令。', 'unbound');
    const unboundRequest = captures.find(capture => capture.phase === 'unbound').body;
    assert(!unboundRequest.tools?.some(tool => tool.name.startsWith('fish_')));
    assert(!JSON.stringify(unboundRequest.messages).includes(secrets.fish));
    assert(!JSON.stringify(unboundRequest.messages).includes(secrets.sakana));
    report.checkpoints.push('An unbound ACP session received no memory tools or pool memories');
    await stage.close();
    stage = undefined;
    await memory.stop();
    await qdrant.stop();
    const oldQdrantPid = qdrant.child.pid;
    await startQdrant();
    assert.notEqual(qdrant.child.pid, oldQdrantPid);
    await startMemory(fixtureAddress);
    const restoredPools = await poolsReady();
    assert.deepEqual(restoredPools.map(pool => [pool.name, pool.storeId, pool.vector.collection]),
      initialPools.map(pool => [pool.name, pool.storeId, pool.vector.collection]));
    assert.equal(await readFile(dshConfig, 'utf8'), savedDshConfig);
    stage = createDeepSeekProvider({ directory: stageDirectory, onChange() {} });
    for (const name of ['fish', 'sakana']) {
      assert.equal((await call('/v1/memory?key=pool.secret', undefined, name)).body.current.text, secrets[name]);
      const session = await stage.openSession(sessionIds[name]);
      assert.equal(session.id, sessionIds[name]);
      await reply(session, '重启后回忆校验口令。', 'recall-' + name + '-restart');
      const prompts = JSON.stringify(captures.filter(capture => capture.phase === 'recall-' + name + '-restart').map(capture => capture.body.messages));
      assert(prompts.includes(secrets[name]));
      assert(!prompts.includes(secrets[name === 'fish' ? 'sakana' : 'fish']));
      const count = (await qdrantCall('/collections/' + restoredPools.find(pool => pool.name === name).vector.collection)).result.points_count;
      assert.equal(count, 2);
    }
    await page.reload({ waitUntil: 'networkidle0' });
    await page.click('.nav-item[data-go="dsh"]');
    assert.equal(await page.$$eval('.stage-session select', selects => selects.filter(select => select.value).length), 2);
    assert.deepEqual(pageErrors, []);
    report.checkpoints.push('Qdrant, memory service and DSH restarted with the same pool IDs, collections, vectors, session bindings and isolated recall');
    report.status = 'passed';
    t.diagnostic('真实 Qdrant ' + report.qdrant.version + '，独立端口、存储及 DSH_HOME，两个池各保存 2 个向量。');
    for (const checkpoint of report.checkpoints) t.diagnostic(checkpoint);
  } catch (error) {
    report.status = 'failed';
    report.error = error.stack;
    throw error;
  } finally {
    await browser?.close();
    await chat?.shutdown();
    await stage?.close();
    await setup?.stop();
    await memory?.stop();
    await qdrant?.stop();
    if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
    if (process.env.FISH_MEMORY_TEST_REPORT_DIR) {
      await mkdir(process.env.FISH_MEMORY_TEST_REPORT_DIR, { recursive: true });
      for (const [name, handle] of logs) await writeFile(join(process.env.FISH_MEMORY_TEST_REPORT_DIR, name), handle.log());
      await writeFile(join(process.env.FISH_MEMORY_TEST_REPORT_DIR, 'real-pools-result.json'), JSON.stringify(report, null, 2) + '\n');
    }
    for (const [key, value] of environmentBefore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  }
});
