import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { tempDir } from './helpers.mjs';

test('Electron 便携启动器回报就绪地址，断开时释放服务，端口冲突时保留原进程', { timeout: 25000 }, async t => {
  const dir = await tempDir(), app = join(dir, 'app'), entry = join(app, 'windows', 'portable.mjs');
  const root = fileURLToPath(new URL('../', import.meta.url));
  await mkdir(join(app, 'windows'), { recursive: true });
  await copyFile(join(root, 'windows', 'portable.mjs'), entry);
  await symlink(join(root, 'src'), join(app, 'src'), process.platform === 'win32' ? 'junction' : 'dir');

  function launch() {
    const child = fork(entry, ['--electron'], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, DSH_HOME: dir } });
    const done = once(child, 'exit');
    t.after(async () => { if (child.connected) child.disconnect(); await done; });
    return { child, done };
  }

  const { child, done } = launch();
  const [ready] = await once(child, 'message');
  assert.equal(ready.type, 'console-ready');
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+\/$/u);
  const { FISH_MEMORY_PORT: port } = parseEnv(await readFile(join(dir, 'profile', 'fish-memory.env'), 'utf8'));
  const health = 'http://127.0.0.1:' + port + '/healthz';
  assert.equal((await fetch(health)).status, 200);
  assert.equal((await fetch(new URL('setup-mcp.js', ready.url))).status, 200);

  const other = launch();
  const [conflict] = await once(other.child, 'message');
  assert.deepEqual(conflict, { type: 'startup-failed', code: 'EADDRINUSE' });
  assert.equal((await other.done)[0], 1);
  assert.equal((await fetch(health)).status, 200);
  child.disconnect();
  assert.equal((await done)[0], 0);
  await assert.rejects(fetch(ready.url));
  await assert.rejects(fetch(health));

  const early = launch();
  early.child.disconnect();
  assert.equal((await early.done)[0], 0);
  const probe = createServer().listen(Number(port), '127.0.0.1');
  await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
});
