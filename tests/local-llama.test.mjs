import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalLlama } from '../src/local-llama.mjs';

const supported = ['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(process.platform + '-' + process.arch);

test('两份启动配置独立保存，端口冲突不会终止已有服务', { skip: !supported }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-model-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new LocalLlama(root, root);
  const release = join(root, 'b12556');
  await mkdir(release);
  const server = join(release, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const model = join(root, '测试模型.gguf');
  await writeFile(server, 'placeholder'); await writeFile(model, 'GGUF');
  const initial = await manager.request({ op: 'status' });
  assert.equal(initial.profiles.embed.server, server);
  const draft = { server, model: '', port: 18399, cpu: true };
  await manager.request({ op: 'save-profiles', profiles: { rerank: draft } });
  await assert.rejects(manager.request({ op: 'start', role: 'rerank', config: draft }), /GGUF/);
  await assert.rejects(manager.request({ op: 'save-profiles', profiles: {
    embed: { ...draft, model }, rerank: { ...draft, port: -1 },
  } }), /端口/);
  assert.equal(manager.profiles().embed, undefined);
  assert.deepEqual(manager.profiles().rerank, draft);
  const listener = createServer();
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const config = { server, model, port: listener.address().port, cpu: true };
  await manager.request({ op: 'save', role: 'embed', config });
  await manager.request({ op: 'save', role: 'rerank', config: { ...config, cpu: false, port: 18436 } });
  await assert.rejects(manager.request({ op: 'start', role: 'embed', config }), /端口/);
  await manager.request({ op: 'stop', role: 'embed' });
  assert(listener.listening);
  const restored = await new LocalLlama(root, root).request({ op: 'status' });
  assert.deepEqual(restored.profiles.embed, { ...config, state: 'off' });
  assert.equal(restored.profiles.rerank.cpu, false);
  assert.equal(restored.profiles.rerank.port, 18436);
  await assert.rejects(manager.request({ op: 'save', role: 'embed', config: { ...config, server: process.execPath } }), /选择/);
});

test('安装包校验失败可重试，安装目录无半成品', { skip: !supported }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-model-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, 'install');
  const name = process.platform === 'win32' ? 'win-vulkan-x64.zip' : 'macos-' + process.arch + '.tar.gz';
  await writeFile(join(root, 'llama-b12556-bin-' + name), 'incomplete archive');
  const manager = new LocalLlama(destination, root);
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(manager.install(), /校验失败/);
    assert.deepEqual(await readdir(destination), []);
  }
});

test('重排只按本次失败日志判断 GPU 内存不足，CPU 和普通加载错误不误报', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-rerank-diagnostic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new LocalLlama(root, root), server = join(root, 'llama-server'), model = join(root, 'test.gguf');
  const config = { server, model, port: 0, cpu: false };
  const port = createServer();
  port.listen(0, '127.0.0.1'); await once(port, 'listening');
  config.port = port.address().port;
  await new Promise(resolve => port.close(resolve));
  await writeFile(model, 'GGUF');
  manager.write({ server });
  const run = () => manager.request({ op: 'start', role: 'rerank', config, diagnostics: true });
  const fixture = message => writeFile(server, '#!/bin/sh\necho "' + message + '" >&2\nexit 1\n', { mode: 0o755 });
  for (const log of ['VK_ERROR_OUT_OF_DEVICE_MEMORY', 'ggml_metal_buffer_init: failed to allocate buffer of size 500', 'HIP error: out of memory']) {
    await fixture(log);
    assert.equal((await run()).issue.code, 'gpu-memory');
    assert.equal((await new LocalLlama(root, root).status()).profiles.rerank.gpuFailure.model, model);
  }
  await fixture('CUDA device initialized\ninvalid model format\nCPU malloc: out of memory\ncudaMallocHost failed: out of memory');
  await assert.rejects(run(), /模型启动失败/);
  assert.equal((await manager.status()).profiles.rerank.gpuFailure, undefined);
  config.cpu = true;
  await fixture('CUDA error: out of memory');
  await assert.rejects(run(), /模型启动失败/);
  assert.equal((await manager.status()).profiles.rerank.gpuFailure, undefined);
});

test('运行中的重排占用自己的端口正常，异常退出仍保留 GPU 诊断', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-rerank-exit-'));
  const manager = new LocalLlama(root, root);
  t.after(async () => { manager.close(); await rm(root, { recursive: true, force: true }); });
  const server = join(root, 'llama-server'), model = join(root, 'crash.gguf');
  const listener = createServer();
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port;
  await writeFile(model, 'GGUF');
  await writeFile(server, `#!/usr/bin/env node
require('node:http').createServer((req, res) => {
  if (req.url === '/exit-test') {
    res.end('{}', () => { console.error('MTLCommandBufferErrorOutOfMemory'); process.exit(1); });
  } else res.end(JSON.stringify(req.url === '/health' ? {status:'ok'} : {data:[{id:'crash'}]}));
}).listen(` + port + `, '127.0.0.1');
`, { mode: 0o755 });
  manager.write({ server });
  const start = () => manager.request({ op: 'start', role: 'rerank', diagnostics: true, config: { model, server, cpu: false, port } });
  const conflict = await start();
  assert.equal(conflict.issue.code, 'port-in-use');
  assert(listener.listening);
  await new Promise(resolve => listener.close(resolve));
  const { base } = await start();
  assert.deepEqual(await manager.request({ op: 'check-port', role: 'rerank', port }), {});
  const done = manager.running.get('rerank').done;
  await fetch(new URL('/exit-test', base));
  await done;
  const status = (await manager.status()).profiles.rerank;
  assert.equal(status.state, 'off');
  assert.equal(status.gpuFailure.model, model);
});
