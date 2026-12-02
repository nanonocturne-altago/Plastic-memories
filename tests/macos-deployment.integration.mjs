import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { cp, readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort, startTestQdrant, tempDir } from './helpers.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));

test('macOS 保存运行中的部署配置，并在下次启动应用', { skip: process.platform !== 'darwin', timeout: 120000 }, async t => {
  const directory = await tempDir();
  await Promise.all([
    ...['src', 'dsh', 'package.json', 'package-lock.json'].map(name =>
      cp(join(project, name), join(directory, name), { recursive: true })),
    symlink(join(project, 'node_modules'), join(directory, 'node_modules'), 'dir'),
  ]);
  const executable = join(directory, 'test-deployment');
  await exec('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', '-swift-version', '5', '-parse-as-library',
    join(project, 'macos/ServiceDeployment.swift'), join(project, 'macos/PoolSettings.swift'),
    join(project, 'tests/macos-deployment.swift'), '-o', executable],
  { timeout: 30000 });
  const port = await freePort();
  const args = [directory, String(port)];
  if (process.env.FISH_MEMORY_TEST_QDRANT_BIN) {
    const url = await startTestQdrant(t, join(directory, 'dedicated-qdrant'));
    const models = createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const model = JSON.parse(Buffer.concat(parts)).model;
      res.end(JSON.stringify({ data: [{ embedding: model === 'test/new' ? [0,1,0,0] : [1,0,0] }] }));
    }).listen(0, '127.0.0.1');
    await once(models, 'listening');
    t.after(() => new Promise(done => models.close(done)));
    args.push(url, 'http://127.0.0.1:' + models.address().port + '/v1');
  }
  try {
    await exec(executable, args, { timeout: 65000, env: { PATH: process.env.PATH } });
  } catch (error) {
    const logs = join(directory, 'logs');
    for (const name of await readdir(logs).catch(() => [])) {
      console.error(await readFile(join(logs, name), 'utf8'));
    }
    throw error;
  }
});
