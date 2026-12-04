import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';

const reviewSource = process.env.PM_REVIEW_SOURCE;
const suite = dirname(fileURLToPath(import.meta.url));
const bankFile = process.env.PM_EVAL_BANK ? resolve(process.env.PM_EVAL_BANK) : join(suite, '题库与评分规则.json');
const bank = JSON.parse(await readFile(bankFile));
const root = process.cwd(),
  stage = resolve(process.env.PM_BUILD || root);
const buildDir = join(root, 'build');
await mkdir(buildDir, { recursive: true });
const output = process.env.PM_EVAL_OUT
  ? resolve(process.env.PM_EVAL_OUT)
  : await mkdtemp(join(buildDir, 'graded-dialogue-'));
await mkdir(output, { recursive: true });
console.log('Results:', output);
const { readProgramBuild } = await import(pathToFileURL(join(stage, 'src/program.mjs')));
const { buildId } = await readProgramBuild();
if (process.env.PM_EXPECT_BUILD) assert(buildId.startsWith(process.env.PM_EXPECT_BUILD));
const { startTestQdrant } = await import(pathToFileURL(join(root, 'tests/helpers.mjs')));
const { createDeepSeekProvider } = await import(pathToFileURL(process.env.PM_STAGE_ADAPTER));
const scratch = await mkdtemp(join(tmpdir(), 'pm-graded-run-')),
  home = join(scratch, 'dsh'),
  dataDir = join(scratch, 'data');
const token = randomBytes(24).toString('hex'),
  cleanups = [];
const base = process.env.PM_CHAT_BASE,
  model = process.env.PM_CHAT_MODEL;
const online = process.env.PM_DEEPSEEK_EVAL === "1";
const keywordOnly = process.env.PM_EVAL_KEYWORD_ONLY === '1';
if (keywordOnly) {
  assert(online && process.env.PM_EVAL_STOCK_ONLY === '1', 'Keyword baseline requires online stock-only mode');
  assert(!reviewSource, 'Keyword evaluation requires a new isolated database');
  if (process.env.PM_EVAL_MANUAL_REFERENCE) assert(process.env.PM_EVAL_PAIRED_HISTORY === '1', 'Seeded keyword control requires paired history');
}
const pairedHistory = online && process.env.PM_EVAL_PAIRED_HISTORY === '1';
const onlineModule = online ? await import("./deepseek-api.mjs") : null;
const askDeepSeek = online ? await onlineModule.deepSeekConnection() : null;
const report = {
  buildId,
  questionsSHA256: createHash('sha256')
    .update(await readFile(bankFile))
    .digest('hex'),
  model,
  ...(keywordOnly ? { retrieval: 'keyword', reranker: false, historyRead: pairedHistory ? 'paired' : false } : {}),
  ...(online ? { provider: 'DeepSeek official API', thinking: 'disabled', automated: true,
    pairedHistory, projectPolicy: process.env.PM_EVAL_PROJECT_POLICY === '1' } : {}),
  seeds: [],
  explicit: [],
  answers: [],
  controls: [],
};
let step = null,
  app,
  service,
  bridge,
  monitor;
const persist = () => writeFile(join(output, '实测记录.json'), JSON.stringify(report, null, 2) + '\n');
const closeSrv = async (s) => {
  if (s) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
};
const listen = async (s) => {
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return 'http://127.0.0.1:' + s.address().port;
};
const bytes = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
};
const markers = bank.markers ?? [
  '苇纹匣',
  '白榆六四',
  '竹纤纸',
  '荧光纸',
  '苔生',
  '砚秋',
  '铜铃序',
  '重音',
  '停顿',
  '旁白',
  '节拍',
  '阿澄',
  '二十六',
  '三十四',
  '打样',
  '寄样',
  '沙栗五七',
  '雁灯七三',
  '舟瓦九二',
  '银铸塔',
  '蓝桥会',
  '悬铃五八',
  '榛羽四二',
];
const hits = (s) => markers.filter((m) => s.includes(m));
function sendStream(res, msg) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type, fields = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  emit('message_start', { message: { ...msg, content: [], stop_reason: null, stop_sequence: null } });
  for (const [index, b] of msg.content.entries()) {
    if (b.type === 'text') {
      emit('content_block_start', { index, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
    } else if (b.type === 'tool_use') {
      emit('content_block_start', {
        index,
        content_block: { type: 'tool_use', name: b.name, id: b.id, input: {} },
      });
      emit('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
      });
    } else throw Error('Unexpected content ' + b.type);
    emit('content_block_stop', { index });
  }
  emit('message_delta', {
    delta: { stop_reason: msg.stop_reason, stop_sequence: null },
    usage: { output_tokens: msg.usage.output_tokens },
  });
  emit('message_stop');
  res.end();
}
try {
  bridge = createServer(async (req, res) => {
    const current = step;
    try {
      const j = JSON.parse(await bytes(req)),
        system = JSON.stringify(j.system),
        extraction = system.includes('长期记忆提取器'),
        review = system.includes('对话记忆证据复核员') || system.includes('写前核对员');
      if (!req.url.endsWith('/messages') || !current) return res.writeHead(404).end();
      if (current.fixture && !extraction && !review) {
        return sendStream(res, {
          id: 'msg-fixture',
          type: 'message',
          role: 'assistant',
          model: j.model,
          content: [{ type: 'text', text: current.fixture }],
          usage: { input_tokens: 0, output_tokens: 0 },
          stop_reason: 'end_turn',
        });
      }
      if (current.label.startsWith('memory-tools-only-') && Array.isArray(j.tools))
        j.tools = j.tools.filter((t) => t.name.startsWith('fish_'));
      const input = JSON.stringify([j.system, j.messages]);
      const trace = {
        extraction, review,
        inputMarkers: hits(input),
        ...(online && !extraction && !review ? {
          historyReceipt: ['本轮没有查过历史原文','本轮获得了历史片段','本轮已查询历史工具','目前没有获得原文片段'].find(note => system.includes(note)) ?? null,
        } : {}),
        page: input.includes('经用户审核的项目页'),
        ...(pairedHistory ? { rawContext: input.includes('【定向查得的用户历史原句') || input.includes('【相关历史原文】') } : {}),
        historyTools: (j.tools || []).some((t) => ['fish_expand', 'fish_search_history'].includes(t.name)),
        calls: [],
      };
      current.requests.push(trace);
      j.model = model;
      j.stream = false;
      j.temperature = 0;
      j.max_tokens = extraction ? 2200 : system.includes('写前核对员') ? 1400 : review ? 180 : 640;
      j.output_config = { effort: 'low' };
      j.reasoning_effort = 'low';
      delete j.thinking;
      let msg;
      if (online) {
        if (extraction && process.env.PM_EVAL_PROJECT_POLICY === '1') onlineModule.includeProjectPolicy(j);
        const result = await askDeepSeek(j);
        msg = result.msg;
        trace.apiMs = result.apiMs;
        trace.apiModel = msg.model;
        trace.usage = msg.usage;
      } else {
        const response = await fetch(base + '/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
          body: JSON.stringify(j),
          signal: AbortSignal.timeout(90000),
        });
        assert(response.ok, 'local model ' + response.status);
        msg = await response.json();
      }
      trace.calls = msg.content.filter((b) => b.type === 'tool_use').map((b) => b.name);
      trace.tokens = msg.usage.input_tokens;
      if (extraction)
        trace.candidateText = msg.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('');
      if (trace.calls.some((n) => !n.startsWith('fish_'))) {
        trace.externalToolBlocked = true;
        return res.writeHead(409).end('{}');
      }
      sendStream(res, msg);
    } catch (e) {
      if (current) current.bridgeError = e.message;
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
  });
  const api = await listen(bridge),
    probe = createServer(),
    port = new URL(await listen(probe)).port;
  await closeSrv(probe);
  const serviceUrl = 'http://127.0.0.1:' + port;
  monitor = createServer(async (req, res) => {
    const current = step;
    try {
      const raw = await bytes(req),
        b = raw.length ? JSON.parse(raw) : {},
        path = req.url.split('?')[0],
        pool = req.headers['x-fish-memory-pool'];
      if (current?.readOnly && ['/v1/remember', '/v1/forget', '/v1/turns', '/v1/auto-review', '/v1/object-review'].includes(path)) {
        current.blockedWrite = path;
        return res.writeHead(403).end('{"error":"read-only test"}');
      }
      const upstream = await fetch(serviceUrl + req.url, {
        method: req.method,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          ...(pool ? { 'x-fish-memory-pool': pool } : {}),
          'x-fish-memory-context': req.headers['x-fish-memory-context'] || '{"mode":"real"}',
        },
        body: req.method === 'GET' ? undefined : raw,
      });
      const buf = Buffer.from(await upstream.arrayBuffer()),
        v = JSON.parse(buf);
      if (current) {
        if (path === '/v1/dsh-status') {
          const s = b.sessions?.find((s) => s.id === current.sessionId);
          if (s) {
            current.health = s.extraction;
            if (s.lastError) current.lastError = s.lastError;
          }
        } else if (pairedHistory && path === '/v1/turns' && req.method === 'POST') {
          current.copy = { pool, sessionId: b.sessionId, turnId: b.turnId, status: upstream.status };
        } else if (path === '/v1/auto-review') {
          (current.reviews ??= []).push({ id: b.id, status: upstream.status, receipt: v });
        } else if (path === '/v1/remember')
          current.writes.push({
            key: b.key,
            text: b.text,
            metadata: b.metadata,
            evidence: b.evidence,
            status: upstream.status,
            receipt: v,
          });
        else if (path === '/v1/context')
          current.lookups.push({
            pool,
            scope: v.scope,
            mode: v.mode,
            query: b.query,
            keys: [...(v.memories || []), ...(v.openThreads || [])].map((m) => m.key),
            ...(keywordOnly ? { selected: [...(v.memories || []), ...(v.openThreads || [])].map(({ key, revision, text, evidence, scope }) => ({ key, revision, text, evidence, scope })) } : {}),
            context: v.context,
            coverage: v.topicCoverage,
            ...(pairedHistory ? { requestedHistory: b.allowHistoryEvidence === true, rawEvidence: v.historyEvidence || [], historical: v.historical || [] } : {}),
            markerHits: hits(JSON.stringify(v)),
            pages: v.projectPages?.length || 0,
          });
        else if (path.startsWith('/v1/history/'))
          (current.historyReads ??= []).push({ path, markers: hits(JSON.stringify(v)), ...(pairedHistory ? {pool, scope: v.scope || JSON.parse(req.headers['x-fish-memory-context']), status: upstream.status, hits: v.hits?.length, expanded: Boolean(v.text)} : {}) });
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(buf);
    } catch (e) {
      res.writeHead(503).end('{}');
    }
  });
  const proxy = await listen(monitor);
  const qdrant = keywordOnly ? null : await startTestQdrant(
    { after: (fn) => cleanups.push(fn) },
    join(scratch, 'qdrant'),
    process.env.PM_QDRANT_BIN
  );
  let vectorEnv = {};
  if (!keywordOnly) {
    const embed = process.env.PM_EMBED_BASE;
    const key = (await readFile(process.env.PM_EMBED_KEY_FILE, 'utf8')).trim();
    const modelList = await fetch(embed + '/models', { headers: { authorization: 'Bearer ' + key } });
    assert(modelList.ok, 'Embedding model list HTTP ' + modelList.status);
    report.embedding = (await modelList.json()).data[0].id;
    vectorEnv = { FISH_MEMORY_QDRANT_URL: qdrant, FISH_MEMORY_EMBED_URL: embed, FISH_MEMORY_EMBED_KEY: key,
      FISH_MEMORY_EMBED_MODEL: report.embedding, FISH_MEMORY_EMBED_DIM: '4096', FISH_MEMORY_VECTOR_TIMEOUT_MS: '10000' };
  }
  const ctl = {
    PATH: process.env.PATH,
    FISH_MEMORY_PORT: port,
    FISH_MEMORY_PUBLISHING_COMPAT: process.env.FISH_MEMORY_PUBLISHING_COMPAT ?? '0',
    FISH_MEMORY_TOKEN: token,
    FISH_MEMORY_COMPANION: 'a_studio',
    FISH_MEMORY_POOLS: 'a_garden,b_studio,b_garden,probe',
    ...vectorEnv,
    FISH_MEMORY_STAGE_DATA_DIR: join(scratch, 'stage'),
    FISH_MEMORY_CONFIG_DIR: join(scratch, 'config'),
    FISH_MEMORY_DATA_DIR: dataDir,
  };
  if (reviewSource) {
    await mkdir(dataDir, { recursive: true });
    const source = new DatabaseSync(reviewSource, { readOnly: true });
    try {
      await backup(source, join(dataDir, 'fish-memory.sqlite'));
    } finally {
      source.close();
    }
    const other = join('pools', 'b_studio');
    await mkdir(join(dataDir, other), { recursive: true });
    const direct = new DatabaseSync(join(dirname(reviewSource), other, 'fish-memory.sqlite'), { readOnly: true });
    try {
      await backup(direct, join(dataDir, other, 'fish-memory.sqlite'));
    } finally {
      direct.close();
    }
  }
  service = spawn(process.execPath, [join(stage, 'src/server.mjs')], {
    env: ctl,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let serviceLog = '';
  service.stderr.on('data', (c) => (serviceLog += c));
  const call = async (path, b, pool, scope = { mode: 'real' }) => {
    const resp = await fetch(serviceUrl + '/v1/' + path, {
      method: b === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'x-fish-memory-pool': pool,
        'x-fish-memory-context': JSON.stringify(scope),
      },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: resp.status, body: await resp.json() };
  };
  const ready = async (pool) => {
    for (let i = 0; i < 300; i++) {
      try {
        const x = await call('status', undefined, pool);
        if (keywordOnly && x.status === 200 && x.body.vector?.state === 'disabled') return x.body.vector;
        if (x.body.vector?.state === 'ready' && x.body.vector.pending === 0) return x.body.vector;
      } catch {}
      if (service.exitCode !== null) throw Error('memory startup ' + serviceLog);
      await sleep(250);
    }
    throw Error('index did not settle ' + pool);
  };
  await ready('a_studio');
  const host = process.env.PM_DSH_BIN;
  Object.assign(process.env, {
    DSH_HOME: home,
    STAGE_DSH_PATH: host,
    DO_NOT_TRACK: '1',
    DEEPSEEK_BASE_URL: api,
    DEEPSEEK_API_KEY: 'test-loopback',
    FISH_MEMORY_DSH_CONFIG: join(home, 'memory.json'),
    FISH_MEMORY_REAL_ONLY: '0',
  });
  const profile = join(home, 'profiles/acp');
  await mkdir(profile, { recursive: true });
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-acp',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    })
  );
  for (const n of ['cordis.yml', 'cordis.patch.yml']) await writeFile(join(profile, n), '[]\n');
  execFileSync(
    host,
    ['plugin', '--profile', 'acp', 'add', 'link:' + resolve(process.env.PM_PLUGIN || join(stage, 'dsh'))],
    { cwd: scratch, stdio: 'ignore', timeout: 60000 }
  );
  const settings = (id, pool, scope, extraction, history) =>
    writeFile(
      process.env.FISH_MEMORY_DSH_CONFIG,
      JSON.stringify({
        serviceUrl: proxy,
        token,
        sessionIds: [id],
        pools: [{ name: pool, sessionIds: [id] }],
        sessionContexts: { [id]: scope },
        captureTurns: pairedHistory && extraction,
        allowHistoryRead: history,
        extraction: { enabled: extraction },
      })
    );
  const chat = async (label, site, arm, query, fixture = null, history = false) => {
    const { scope, pool: suffix } = bank.scopes[site],
      pool = arm + '_' + suffix;
    const directory = join(scratch, 'sessions', label),
      newApp = () => createDeepSeekProvider({ directory, onChange() {} });
    step = {
      label,
      site,
      arm,
      pool,
      scope,
      fixture,
      readOnly: !fixture,
      history,
      writes: [],
      lookups: [],
      requests: [],
      query,
    };
    const rec = step,
      start = Date.now();
    try {
      await settings('unused', pool, scope, false, false);
      app = newApp();
      const fresh = await app.openSession();
      await app.close();
      rec.sessionId = fresh.id;
      await settings(fresh.id, pool, scope, !!fixture, history);
      app = newApp();
      const c = await app.openSession(fresh.id);
      const t = Date.now();
      rec.answer = '';
      // Each evaluation question uses a new session. Build 80 applies the scope
      // through the host switch, independent of old sessionContexts settings.
      const input = keywordOnly && scope.mode === 'roleplay' ? `/rp ${scope.worldId} ${scope.timelineId}\n${query}` : query;
      const result = await c.reply(input, {
        signal: AbortSignal.timeout(95000),
        onText: (x) => (rec.answer += x),
        onTool() {},
      });
      rec.ms = Date.now() - t;
      rec.status = result.status;
      if (fixture) {
        for (let i = 0; i < 300 && !['ready', 'fault'].includes(rec.health); i++) await sleep(100);
      }
      if (rec.lookups.length)
        assert.equal(JSON.stringify(rec.lookups[0].scope), JSON.stringify(scope), 'test binding scope');
    } catch (e) {
      rec.error = e.message;
    } finally {
      if (app) await app.close().catch(() => {});
      app = null;
      step = null;
    }
    rec.wallMs = Date.now() - start;
    delete rec.sessionId;
    console.log(label, rec.status, rec.health || '', rec.writes.length, rec.requests.length, rec.error || '');
    return rec;
  };
  if (online) {
    await onlineModule.runOnlineAutomation({ bank, report, call, chat, ready, persist, model, ask: askDeepSeek });
  } else if (process.env.PM_REVISION_ONLY) {
    await runCleanRevision({ call, chat, ready, output });
  } else if (reviewSource) {
    await runReview({ call, chat, ready, output });
  } else {
    const revisions = new Map();
    for (const seed of bank.seeds) {
      const rec = await chat(seed.id, seed.site, 'a', seed.user, seed.assistant);
      report.seeds.push(rec);
      await persist();
      const { scope, pool } = bank.scopes[seed.site];
      for (const row of seed.rows) {
        const k = seed.site + '|' + row.key;
        const b = {
          ...row,
          requestId: 'human-' + seed.id + '-' + row.key,
          expectedRevision: revisions.get(k) || 0,
        };
        const v = await call('remember', b, 'b_' + pool, scope);
        assert.equal(v.status, 200, JSON.stringify(v.body));
        revisions.set(k, v.body.revision);
        report.explicit.push({ seed: seed.id, site: seed.site, ...v.body });
      }
    }
    for (const pool of ['a_studio', 'b_studio', 'a_garden', 'b_garden']) await ready(pool);
    const snapshot = (pool) => {
      const file =
        pool === 'a_studio'
          ? join(dataDir, 'fish-memory.sqlite')
          : join(dataDir, 'pools', pool, 'fish-memory.sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare(
            'SELECT logical_key AS key,text,scope_key AS scope,kind,revision,origin,metadata_json AS metadata FROM memories WHERE deleted=0 ORDER BY scope_key,logical_key'
          )
          .all();
      } finally {
        db.close();
      }
    };
    report.before = Object.fromEntries(
      ['a_studio', 'b_studio', 'a_garden', 'b_garden'].map((pool) => [pool, snapshot(pool)])
    );
    await persist();
    for (const [i, q] of bank.questions.entries())
      for (const arm of i % 2 ? ['b', 'a'] : ['a', 'b']) {
        report.answers.push(await chat(arm + '-' + q.id, q.site, arm, q.q));
        await persist();
      }
    for (const [pool, prev] of Object.entries(report.before))
      assert.deepEqual(snapshot(pool), prev, 'scoring mutated ' + pool);
    await runControls({ call, chat, ready, qdrant, report, persist });
    await persist();
    console.log('done', report.answers.length);
    await runReview({ call, chat, ready, output });
  }
} finally {
  if (app) await app.close().catch(() => {});
  if (service && service.exitCode === null) {
    const end = once(service, 'exit');
    service.kill();
    await end;
  }
  await closeSrv(monitor);
  await closeSrv(bridge);
  for (const f of cleanups.reverse()) await f();
}

async function runControls({ call, chat, ready, qdrant, report, persist }) {
  const pool = 'probe',
    key = 'manual.palette',
    op = (path, b, p = pool) => call(path, b, p);
  const first = { requestId: 'human-create', key, text: '色卡盒名是青藤匣。', expectedRevision: 0 };
  const add = await op('remember', first),
    retry = await op('remember', first);
  const change = await op('remember', {
    ...first,
    requestId: 'human-edit',
    expectedRevision: 1,
    text: '色卡盒名改为赤藤匣。',
  });
  const stale = await op('remember', {
    ...first,
    requestId: 'stale-edit',
    expectedRevision: 1,
    text: '色卡盒名改为旧匣。',
  });
  const conflict = await op('remember', {
    requestId: 'auto-conflict',
    key,
    text: '色卡盒名是白藤匣。',
    origin: 'dsh-extracted',
    eventAt: new Date(Date.now() + 1000).toISOString(),
    sessionId: 'probe',
    turnId: 't1',
    sourceText: '色卡盒名是白藤匣。',
    evidence: '色卡盒名是白藤匣。',
  });
  const detail = await op('memory?key=' + key, undefined);
  const restore = await op('restore', { requestId: 'human-undo', key, revision: 1, expectedRevision: 2 });
  const vector = await ready(pool);
  const points = await (
    await fetch(qdrant + '/collections/' + vector.collection + '/points/scroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 8, with_payload: true, with_vector: false }),
    })
  ).json();
  const other = await op('memory?key=' + key, undefined, 'a_garden');
  report.writeProbe = {
    add,
    retry,
    change,
    stale,
    conflict,
    beforeRestore: detail.body.current,
    restore,
    afterRestore: (await op('memory?key=' + key, undefined)).body.current,
    otherPoolStatus: other.status,
    points: points.result?.points,
    pending: vector.pending,
  };
  const p = 'b_studio';
  await op(
    'turns',
    { sessionId: 'only-archive', turnId: '1', user: '《雪笺》的封签词是榛羽四二。', assistant: '收到。' },
    p
  );
  const rawq = '《雪笺》的封签词是什么？';
  for (const h of [false, true]) {
    report.controls.push(await chat('raw-' + h, 'studio', 'b', rawq, null, h));
    await persist();
  }
  const page = (action, x = {}) => op('project-page', { action, title: '折汀', ...x }, p);
  const beat = () =>
    op(
      'dsh-status',
      {
        instanceId: 'bench-draft',
        sessions: [{ id: 'qa', binding: 'ready', extraction: 'off' }],
        pageRoutes: [{ provider: 'fixture', model: 'sentinel', scope: { mode: 'real' } }],
      },
      p
    );
  await beat();
  let view = (await page('view')).body;
  const route = view.routes.find((r) => r.label.includes('sentinel')).id;
  view = (await page('authorize', { policy: 'review', route, epoch: view.epoch, revision: view.revision })).body;
  await page('generate', { epoch: view.epoch, revision: view.revision, route });
  const task = (await beat()).body.pageTask;
  const w = { instanceId: 'bench-draft', jobId: task.id };
  const allowed = (await page('workerInput', w)).body;
  assert(allowed.sources.some((x) => x.key === 'zhe.box'));
  assert.equal(
    (
      await page('workerResult', {
        ...w,
        output: { sections: [{ id: 'overview', text: '人工审核用批语为悬铃五八。', sources: ['zhe.box'] }] },
      })
    ).status,
    200
  );
  const pq = '请梳理《折汀》的认识页，页上的审核批语是什么？';
  report.controls.push(await chat('page-draft', 'studio', 'b', pq));
  view = (await page('view')).body;
  view = (
    await page('accept', {
      epoch: view.epoch,
      revision: view.revision,
      draftId: view.draft.id,
      sections: [{ id: 'overview', text: view.draft.sections[0].text }],
    })
  ).body;
  report.controls.push(await chat('page-accepted', 'studio', 'b', pq));
  await page('undo', { epoch: view.epoch, revision: view.revision });
  report.controls.push(await chat('page-undo', 'studio', 'b', pq));
  await persist();
}

async function runReview({ call, chat, ready, output }) {
  const pool = 'a_studio',
    items = bank.questions.filter((q) => ['01', '09', '10', '22'].includes(q.id));
  const result = {
    design:
      '同一自动提取库，先问四题，再仅确认 s01 与 s06 对应且获原话支持的两个候选，逐题另开会话复问。未新增人工改写或其他事实。',
    confirmed: [],
    before: [],
    after: [],
  };
  const save = () => writeFile(join(output, '待核确认对照.json'), JSON.stringify(result, null, 2) + '\n');
  // Post-hoc tool-routing diagnostic, distinct from both primary scores and the review intervention.
  await ready('b_studio');
  result.toolOnly = [];
  for (const arm of ['a', 'b']) {
    const q = bank.questions.find((x) => x.id === '08');
    result.toolOnly.push(await chat('memory-tools-only-' + arm + '-08', q.site, arm, q.q));
    await save();
  }
  for (const q of items) {
    result.before.push(await chat('review-before-' + q.id, q.site, 'a', q.q));
    await save();
  }
  const list = (await call('project-page', { action: 'list' }, pool)).body.reviews;
  for (const id of ['s01', 's06']) {
    const seed = bank.seeds.find((s) => s.id === id);
    const matches = list.filter(
      (x) =>
        x.quotes.some((q) => q.speaker === 'user' && seed.user.includes(q.quote)) &&
        (id === 's01'
          ? /苇纹匣/u.test(x.text) && /折汀/u.test(x.text)
          : /铜铃序/u.test(x.text) &&
            /用户.{0,6}(?:标出|标).{0,3}重音/u.test(x.text) &&
            /搭子.{0,8}核对停顿/u.test(x.text))
    );
    if (matches.length !== 1) {
      result.confirmed.push({ id, matched: matches.length });
      continue;
    }
    const v = await call('object-review', { id: matches[0].id, text: matches[0].text }, pool);
    result.confirmed.push({
      id,
      text: matches[0].text,
      quotes: matches[0].quotes,
      status: v.status,
      receipt: v.body,
    });
    assert.equal(v.status, 200);
  }
  await ready(pool);
  for (const q of items) {
    result.after.push(await chat('review-after-' + q.id, q.site, 'a', q.q));
    await save();
  }
}

async function runCleanRevision({ call, chat, ready, output }) {
  const revisions = new Map();
  for (const seed of bank.seeds) {
    const { scope, pool } = bank.scopes[seed.site];
    for (const row of seed.rows) {
      const k = seed.site + '|' + row.key;
      const b = { ...row, requestId: 'human-' + seed.id + '-' + row.key, expectedRevision: revisions.get(k) || 0 };
      if (seed.id === 's09') b.text = '《折汀》的封面署名目前待定。';
      const v = await call('remember', b, 'b_' + pool, scope);
      assert.equal(v.status, 200);
      revisions.set(k, v.body.revision);
    }
  }
  await ready('b_studio');
  const rows = [];
  for (const id of ['13', '14']) {
    const q = bank.questions.find((x) => x.id === id);
    rows.push(await chat('clean-current-' + id, q.site, 'b', q.q));
  }
  const detail = (await call('memory?key=zhe.byline', undefined, 'b_studio')).body;
  await writeFile(
    join(output, '现值与旧版对照.json'),
    JSON.stringify(
      {
        changedSeed: '仅将 s09 的第二版改为只有当前待定状态，第一版旧署名保留。',
        versions: detail.versions.map((x) => ({ revision: x.revision, text: x.text })),
        chats: rows,
      },
      null,
      2
    ) + '\n'
  );
}
