import { execFile } from 'node:child_process';
import { cp, readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort, tempDir } from './helpers.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));

test('macOS 保存运行中的部署配置，并在下次启动应用', { skip: process.platform !== 'darwin', timeout: 100000 }, async () => {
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
  try {
    await exec(executable, [directory, String(port)], { timeout: 65000, env: { PATH: process.env.PATH } });
  } catch (error) {
    const logs = join(directory, 'logs');
    for (const name of await readdir(logs).catch(() => [])) {
      console.error(await readFile(join(logs, name), 'utf8'));
    }
    throw error;
  }
});
