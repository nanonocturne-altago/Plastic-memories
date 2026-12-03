import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { readConsoleState, saveConsoleState } from '../src/console-state.mjs';
import { portableService } from '../src/portable-service.mjs';
import { loadConfig } from '../src/config.mjs';

const profile = fileURLToPath(new URL('../../profile/', import.meta.url));
const envPath = join(profile, 'fish-memory.env');
const host = '127.0.0.1';
const desktop = process.argv.includes('--electron') && typeof process.send === 'function';
let closeRequested = false;
let closeConsole;

function requestClose() {
  closeRequested = true;
  closeConsole?.();
}

if (desktop) process.once('disconnect', requestClose);

async function availablePort(port) {
  const probe = createServer();
  probe.listen(port, host);
  await once(probe, 'listening');
  const available = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return available;
}

async function readProfile() {
  try { return parseEnv(await readFile(envPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const port = await availablePort(8787).catch(error => {
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) return availablePort(0);
    throw error;
  });
  const token = randomBytes(32).toString('hex');
  const content = `FISH_MEMORY_TOKEN=${token}\r\nFISH_MEMORY_PORT=${port}\r\nFISH_MEMORY_RERANK_PROTOCOL=chat\r\n`;
  try { await writeFile(envPath, content, { flag: 'wx', flush: true }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return parseEnv(await readFile(envPath, 'utf8'));
}

async function start() {
  await mkdir(profile, { recursive: true });
  process.chdir(profile);
  const settings = await readProfile();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('FISH_MEMORY_')) delete process.env[key];
  }
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith('FISH_MEMORY_')) process.env[key] = value;
  }
  Object.assign(process.env, {
    FISH_MEMORY_HOST: host, FISH_MEMORY_DATA_DIR: join(profile, 'data'),
    FISH_MEMORY_CONFIG_DIR: join(profile, 'config'), FISH_MEMORY_SETUP_DIR: profile,
    FISH_MEMORY_SETUP_PORT: '0', FISH_MEMORY_WINDOWS_PORTABLE: '1',
  });
  const state = await readConsoleState(profile);
  const windowsSystemCa = state.preferences?.service?.windowsSystemCa;
  if (typeof windowsSystemCa === 'boolean') process.env.FISH_MEMORY_WINDOWS_SYSTEM_CA = windowsSystemCa ? '1' : '0';
  const config = loadConfig();
  const localUrl = `http://${host}:${config.port}`;
  // Only adopt the host's existing DSH preferences if it is paired to this copy.
  const dsh = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'fish-buddy-memory.json');
  const installed = await readFile(dsh, 'utf8').then(JSON.parse).catch(() => null);
  if (installed?.token !== config.token || installed.serviceUrl?.replace(/\/$/, '') !== localUrl) {
    process.env.FISH_MEMORY_DSH_CONFIG = join(profile, 'config', 'fish-buddy-memory.json');
  }
  // Check before opening the databases, including when another copy is already running.
  await availablePort(config.port);
  const managed = portableService(envPath, process.env);
  try {
    await managed.start();
    if (!state.revision && !state.preferences) {
      state.preferences = {
        models: { recallMode: config.embedUrl ? 'hybrid' : 'keyword', reranking: Boolean(config.rerankUrl) || config.rerankAuth === 'host', rerankAuth: config.rerankAuth, rerankProtocol: config.rerankProtocol },
        dsh: { captureTurns: false },
      };
      await saveConsoleState(state, profile);
    }
    const { server: ui, manageEmbedding } = await import('../src/setup.mjs');
    manageEmbedding(managed.restart);
    if (!ui.listening) await once(ui, 'listening');
    const url = `http://${host}:${ui.address().port}/`;
    let input;
    closeConsole = () => {
      closeConsole = undefined;
      input?.close();
      ui.close();
      void managed.close().catch(error => console.error(error.message));
    };
    process.once('SIGINT', requestClose);
    process.once('SIGTERM', requestClose);
    if (desktop) {
      if (closeRequested || !process.connected) requestClose();
      else process.send({ type: 'console-ready', url }, error => { if (error) requestClose(); });
      return;
    }
    console.log(`\n控制台地址  ${url}\n记忆服务    ${localUrl}\n数据目录    ${profile}\n\n输入 Q 并回车可关闭服务。`);
    input = createInterface({ input: process.stdin });
    input.on('line', line => {
      if (line.trim().toLowerCase() === 'q') requestClose();
    });
    const browser = spawn(join(process.env.SystemRoot, 'explorer.exe'), [url], {
      cwd: process.env.SystemRoot, stdio: 'ignore', windowsHide: true,
    });
    browser.on('error', () => console.log('请在浏览器中打开上方控制台地址。'));
    browser.unref();
  } catch (error) {
    await managed.close();
    throw error;
  }
}

start().catch(error => {
  const detail = error.code === 'EADDRINUSE' ? '服务端口已占用。请查看已打开的启动窗口，或修改 profile\\fish-memory.env 中的 FISH_MEMORY_PORT。' : error.message;
  console.error('启动失败。' + detail);
  process.exitCode = 1;
  if (desktop && process.connected) {
    process.send({ type: 'startup-failed', code: error.code || '' }, () => {
      if (process.connected) process.disconnect();
    });
  }
});
