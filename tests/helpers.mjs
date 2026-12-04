import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const token = 'test-only-fish-memory-phase-one';
const temporaryDirectories = [];
// Per-test hooks close SQLite connections and stop service processes first.
after(async () => {
  await Promise.all(temporaryDirectories.map(dir => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })));
});
export function waitForProcessCleanup(child) {
  const closed = new Promise(resolve => child.once('close', resolve));
  return async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
}
export function setPublishingCompat(t, value) {
  const previous = process.env.FISH_MEMORY_PUBLISHING_COMPAT;
  const set = setting => {
    if (setting === undefined) delete process.env.FISH_MEMORY_PUBLISHING_COMPAT;
    else process.env.FISH_MEMORY_PUBLISHING_COMPAT = setting;
  };
  set(value);
  t.after(() => set(previous));
}

export async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'fish-memory-phase-one-'));
  temporaryDirectories.push(dir);
  return dir;
}
export async function freePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
export async function startTestQdrant(t, dir, bin = process.env.FISH_MEMORY_TEST_QDRANT_BIN) {
  const port = await freePort();
  const address = `http://127.0.0.1:${port}`;
  const config = join(dir, 'qdrant.yaml');
  await mkdir(dir, { recursive: true });
  await writeFile(config, `telemetry_disabled: true\nservice:\n  host: 127.0.0.1\n  http_port: ${port}\n  grpc_port: null\nstorage:\n  storage_path: ${JSON.stringify(join(dir, 'storage'))}\n  snapshots_path: ${JSON.stringify(join(dir, 'snapshots'))}\n`);
  const child = spawn(bin, ['--config-path', config], { cwd: dir, env: { PATH: process.env.PATH } });
  const stop = waitForProcessCleanup(child);
  t.after(stop);
  let log = '';
  child.stdout.on('data', part => { log += part; });
  child.stderr.on('data', part => { log += part; });
  child.on('error', error => { log += error.message; });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(address + '/healthz')).ok) return address; } catch {}
    await setTimeout(100);
  }
  assert.fail(log || 'Qdrant 未启动');
}
export async function startMemory(t, dir, extraEnv = {}, { envFile } = {}) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const args = [fileURLToPath(new URL('../src/server.mjs', import.meta.url))];
  if (envFile) args.unshift('--env-file=' + envFile);
  const defaults = envFile ? {} : { FISH_MEMORY_DATA_DIR: dir, FISH_MEMORY_TOKEN: token, FISH_MEMORY_CONFIG_DIR: join(dir, 'config') };
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
      ...defaults, FISH_MEMORY_PORT: String(port), ...extraEnv },
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const stop = waitForProcessCleanup(child);
  t.after(stop);
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await setTimeout(50);
  }
  assert(ready, log);
  const call = async (path, body, { method = body === undefined ? 'GET' : 'POST', authenticated = true, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json',
      ...(authenticated ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { base, call, stop, log: () => log };
}

export async function startSetup(t, dir, configPath) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/setup.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
      DSH_HOME: dir, FISH_MEMORY_SETUP_DIR: dir, FISH_MEMORY_DSH_CONFIG: configPath, FISH_MEMORY_SETUP_PORT: String(port),
      FISH_MEMORY_STAGE_DATA_DIR: join(dir, 'stage-data') },
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  t.after(waitForProcessCleanup(child));
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await setTimeout(50);
  }
  assert(ready, log);
  const call = async (operation, args = {}, extra = {}) => {
    const response = await fetch(base + '/api/memory', { method: 'POST',
      headers: { 'content-type': 'application/json', Origin: base, ...extra.headers },
      body: JSON.stringify({ useInstalled: true, operation, args, ...extra.payload }) });
    return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? await response.json() : null };
  };
  return { base, call };
}
