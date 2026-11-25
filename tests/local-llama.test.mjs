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
