import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { restoreBackup } from '../src/restore-backup.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'fish-compose-'));
const project = 'fish-audit-' + randomBytes(6).toString('hex');
const image = project + ':test';
const token = randomBytes(32).toString('hex');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FISH_MEMORY_|COMPOSE_)/u.test(key)));
const active = [];
const real = { mode: 'real' };
const story = { mode: 'roleplay', worldId: 'studio', timelineId: 'main' };
const day = '2026-11-23';
const identity = 'Compose 备份恢复验收身份';
const markdown = '# Compose 冷档\n合成唱片归档。';
const facts = [
  { pool: 'fish', scope: real, text: '试验唱片存放处是东侧玻璃柜。' },
  { pool: 'sakana', scope: real, text: '试验唱片存放处是西侧松木柜。' },
  { pool: 'fish', scope: story, text: '试验唱片存放处是剧情仓的白石台。' },
];

async function freePort() {
  const held = createServer().listen(0, '127.0.0.1');
  await once(held, 'listening');
  const { port } = held.address();
  await new Promise(resolve => held.close(resolve));
  return port;
}

async function deployment(name) {
  const directory = join(scratch, name);
  await mkdir(join(directory, 'config'), { recursive: true });
  await chmod(join(directory, 'config'), 0o755);
  await cp(join(root, 'compose.yaml'), join(directory, 'compose.yaml'));
  const port = await freePort();
  const vectorPort = await freePort();
  const testFile = join(directory, 'compose.fixture.yaml');
  await writeFile(testFile, `services:
  memory:
    image: ${image}
  qdrant:
    ports:
      - "127.0.0.1:${vectorPort}:6333"
  embedding:
    image: node:24-bookworm-slim
    command: ["node", "/embedding.mjs"]
    volumes:
      - ./embedding.mjs:/embedding.mjs:ro
`);
  await writeFile(join(directory, 'embedding.mjs'), `import { createServer } from 'node:http';
createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'compose-fixture' }] }));
  if (request.url !== '/v1/embeddings') return response.writeHead(404).end('{}');
  request.resume();
  request.on('end', () => response.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] })));
}).listen(8035, '0.0.0.0');
`);
  return { directory, envFile: join(directory, 'fish-memory.env'), project: project + '-' + name,
    port, address: `http://127.0.0.1:${port}`, vectors: `http://127.0.0.1:${vectorPort}` };
}

async function compose(target, ...args) {
  const redact = output => output.replaceAll(token, '<test token>');
  try {
    const { stdout, stderr } = await run('docker', ['compose', '--env-file', target.envFile,
      '-p', target.project, '-f', 'compose.yaml', '-f', 'compose.fixture.yaml', ...args], {
      cwd: target.directory, env, timeout: 8 * 60_000, maxBuffer: 2 * 1024 * 1024,
    });
    process.stdout.write(redact(stdout));
    process.stderr.write(redact(stderr));
  } catch (error) {
    throw new Error(redact(String(error.stderr || error.message)));
  }
}

function memoryHeaders(pool = 'fish', scope = real) {
  return { 'content-type': 'application/json', authorization: 'Bearer ' + token,
    'x-fish-memory-pool': pool, 'x-fish-memory-context': JSON.stringify(scope) };
}

async function call(target, path, { body, method = body === undefined ? 'GET' : 'POST', authenticated = true, pool, scope } = {}) {
  const response = await fetch(target.address + path, { method, signal: AbortSignal.timeout(5000),
    headers: authenticated ? memoryHeaders(pool, scope) : undefined,
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}

async function waitFor(check, label) {
  for (let i = 0; i < 120; i++) {
    const result = await check().catch(() => null);
    if (result) return result;
    await setTimeout(250);
  }
  throw new Error(label);
}

async function ready(target) {
  return waitFor(async () => (await call(target, '/healthz?storage=1')).data.storage?.state === 'ready', 'Compose 记忆服务或 Qdrant 未就绪');
}

async function recall(target) {
  await waitFor(async () => {
    const { data } = await call(target, '/v1/pools');
    return data.pools?.length === 2 && data.pools.every(pool => pool.vector.state === 'ready' && pool.vector.pending === 0);
  }, '两个 Compose 记忆池的向量索引未追平');
  for (const { pool, scope, text } of facts) {
    const { status, data } = await call(target, '/v1/context', { body: { query: '试验唱片存放处' }, pool, scope });
    assert.equal(status, 200);
    assert.equal(data.mode, 'hybrid');
    assert.deepEqual(data.memories.map(memory => [memory.key, memory.text]), [['fixture.album', text]]);
  }
}

async function seed(target) {
  assert.equal((await call(target, '/v1/pools', { body: { name: 'sakana' } })).status, 200);
  for (const { pool, scope, text } of facts) {
    assert.equal((await call(target, '/v1/remember', { body: { requestId: 'compose-fixture', key: 'fixture.album', text }, pool, scope })).status, 200);
  }
  assert.equal((await call(target, '/v1/turns', { body: { sessionId: 'compose-real', turnId: '1',
    user: '测试原文记录。', assistant: 'Compose 已记录原文。' } })).status, 200);
  assert.equal((await call(target, '/v1/archives/' + day, { method: 'PUT', body: { markdown } })).status, 200);
}

async function recover(source, destination, dsh) {
  const response = await fetch(source.address + '/v1/backup', { method: 'POST', headers: memoryHeaders(),
    body: JSON.stringify({ dshConfig: dsh }), signal: AbortSignal.timeout(90_000) });
  assert.equal(response.status, 200, response.ok ? '' : await response.text());
  const zip = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha256').update(zip).digest('hex'), response.headers.get('X-Fish-Backup-Sha256'));
  const file = join(scratch, 'backup.zip');
  await writeFile(file, zip, { flag: 'wx', mode: 0o600 });
  const restored = await restoreBackup(file, join(scratch, 'restored'));
  assert.equal(restored.pools, 2);
  assert.equal(restored.hasDsh, true);
  const restoredEnv = await readFile(join(restored.directory, restored.serviceConfig), 'utf8');
  const vars = parseEnv(restoredEnv);
  assert.equal(vars.FISH_MEMORY_TOKEN, token);
  assert.equal(vars.FISH_MEMORY_EMBED_MODEL, 'compose-fixture');
  assert.deepEqual(JSON.parse(await readFile(join(restored.directory, '.dsh', 'fish-buddy-memory.json'), 'utf8')), dsh);
  await writeFile(destination.envFile, restoredEnv.replace(/^FISH_MEMORY_PORT=.*$/m, `FISH_MEMORY_PORT=${destination.port}`), { mode: 0o600 });
  await cp(join(restored.directory, 'config'), join(destination.directory, 'config'), { recursive: true });
  // The test config consists only of the fixture identity file. Make it readable by the container's node user.
  await chmod(join(destination.directory, 'config'), 0o755);
  await chmod(join(destination.directory, 'config', 'identity.md'), 0o644);
  active.push(destination);
  await compose(destination, 'up', '-d', '--no-build', 'qdrant', 'embedding');
  await compose(destination, 'run', '--rm', '--no-deps', '-T', '--user', '0:0',
    '-v', `${restored.directory}:/restore:ro`, 'memory', 'sh', '-ec', 'cp -a /restore/data/. /data/ && chown -R node:node /data');

  const vectors = destination.vectors + '/collections';
  const empty = await waitFor(async () => {
    const result = await fetch(vectors, { signal: AbortSignal.timeout(3000) });
    return result.ok && result.json();
  }, '恢复目标 Qdrant 未就绪');
  assert.deepEqual(empty.result.collections, []);
  const manifest = JSON.parse(await readFile(join(restored.directory, 'backup-manifest.json'), 'utf8'));
  assert.equal(manifest.collections.filter(item => item.name.endsWith('_warm_v1')).length, 2);
  let warmPoints = 0;
  for (const snapshot of manifest.collections) {
    const collection = vectors + '/' + encodeURIComponent(snapshot.name);
    const form = new FormData();
    form.set('snapshot', new Blob([await readFile(join(restored.directory, snapshot.path))]), 'restore.snapshot');
    const upload = await fetch(collection + '/snapshots/upload?priority=snapshot', { method: 'POST', body: form,
      signal: AbortSignal.timeout(60_000) });
    assert.equal(upload.status, 200, await upload.text());
    const { result } = await (await fetch(collection)).json();
    assert(manifest.pools.some(pool => pool.storeId === result.config.metadata.store_id));
    if (snapshot.name.endsWith('_warm_v1')) warmPoints += result.points_count;
  }
  assert.equal(warmPoints, 3);
  console.log(`已校验全量 ZIP 并在空 Qdrant 导入 ${restored.snapshots} 份快照、${warmPoints} 个温层向量`);
  await compose(destination, 'up', '-d', '--no-build', 'memory');
  await ready(destination);
  const { data } = await call(destination, '/v1/pools');
  assert.deepEqual(data.pools.map(({ name, storeId }) => [name, storeId]), manifest.pools.map(({ name, storeId }) => [name, storeId]));
  assert.equal(await readFile(join(destination.directory, 'config', 'identity.md'), 'utf8'), identity + '\n');
  assert.equal((await call(destination, '/v1/archives/' + day)).data.markdown, markdown + '\n');
  assert.match((await call(destination, '/v1/history/search', { body: { query: '测试原文记录' } })).data.hits[0]?.excerpt,
    /Compose 已记录原文/u);
}

try {
  const source = await deployment('source');
  const destination = await deployment('restored');
  for (const name of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'src', 'dsh', 'config/mcp-client.example.json']) {
    await cp(join(root, name), join(source.directory, name), { recursive: true });
  }
  await writeFile(source.envFile, `FISH_MEMORY_TOKEN=${token}\nFISH_MEMORY_PORT=${source.port}\n`
    + 'FISH_MEMORY_EMBED_URL=http://embedding:8035/v1\nFISH_MEMORY_EMBED_MODEL=compose-fixture\nFISH_MEMORY_EMBED_DIM=3\n', { mode: 0o600 });
  await writeFile(join(source.directory, 'config', 'identity.md'), identity + '\n');
  await chmod(join(source.directory, 'config', 'identity.md'), 0o644);
  await compose(source, 'build', '--pull', '--no-cache', 'memory');
  active.push(source);
  await compose(source, 'up', '-d', '--no-build');
  await ready(source);
  assert.equal((await call(source, '/v1/status', { authenticated: false })).status, 401);
  const { data: initial } = await call(source, '/v1/status');
  assert.match(initial.program.buildId, /^[a-f0-9]{64}$/u);
  await seed(source);
  await recall(source);
  await compose(source, 'restart', 'qdrant', 'memory');
  await ready(source);
  await recall(source);
  await recover(source, destination, { token, serviceUrl: source.address, sessionIds: ['compose-real', 'compose-story'],
    captureTurns: false, extraction: { enabled: false }, sessionContexts: { 'compose-story': story },
    pools: [{ name: 'fish', sessionIds: ['compose-real'] }, { name: 'sakana', sessionIds: ['compose-story'] }] });
  assert.deepEqual((await call(destination, '/v1/status')).data.program, initial.program);
  await recall(destination);
  console.log(`PASS Compose 干净构建、写入、混合召回、重启及全量恢复 · ${initial.program.version} ${initial.program.buildId}`);
} finally {
  try {
    const cleanup = await Promise.allSettled(active.map(target => compose(target, 'down', '--volumes')));
    const failure = cleanup.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }); }
}
