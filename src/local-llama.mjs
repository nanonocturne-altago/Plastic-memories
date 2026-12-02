import { spawn, execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const windows = process.platform === 'win32';
const binaryName = windows ? 'llama-server.exe' : 'llama-server';
const roles = ['embed', 'rerank'];
const host = '127.0.0.1';
const release = 'b12556';
const assets = {
  'darwin-arm64': ['macos-arm64.tar.gz', 'eb92254d5ada74c6753bd6ef0d23f498ffe2872b7222043eb48743abcaac8333'],
  'darwin-x64': ['macos-x64.tar.gz', 'df7cf8208e0aa67c2dd2303a969eb67495f4c55253863a5109fa6a3d765d402b'],
  'win32-x64': ['win-vulkan-x64.zip', '73f3346fbbad14db8f5a5b35c4e9dbae7debf306309bfc77aca4a17096cb2f93'],
};
const asset = assets[process.platform + '-' + process.arch];
function file(path) {
  return typeof path === 'string' && isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile();
}
function defaults(role) {
  return { server: '', model: '', port: role === 'embed' ? 18435 : 18436, cpu: false };
}
function runtimeError(code, message) {
  return Object.assign(new Error(message), { runtimeIssue: { code, message } });
}
function portConflict(port) {
  return runtimeError('port-in-use', '端口 ' + port + ' 已被占用。请在运行设置中更换端口，或手动停止占用它的服务。');
}
async function probePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('请输入 1 至 65535 之间的端口。');
  const probe = createServer();
  probe.listen(port, host);
  try { await once(probe, 'listening'); }
  catch (error) {
    if (error.code === 'EADDRINUSE') throw portConflict(port);
    throw Error('端口 ' + port + ' 无法使用，请检查端口和系统权限。');
  }
  await new Promise(resolve => probe.close(resolve));
}
function failureFromLog(path, config) {
  let fd;
  try { fd = openSync(path, 'r'); }
  catch { return; }
  let tail;
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    tail = buffer.toString('utf8', 0, length);
  } finally { closeSync(fd); }
  if (/address already in use|(?:WSA)?EADDRINUSE/i.test(tail)) return portConflict(config.port);
  if (config.cpu) return;
  const deviceCode = /(?:cuda|hip)Error(?:MemoryAllocation|OutOfMemory)|VK_ERROR_OUT_OF_DEVICE_MEMORY|ErrorOutOfDeviceMemory|MTLCommandBufferErrorOutOfMemory/i;
  const deviceMessage = /(?:CUDA|cuMem|HIP|Metal|Vulkan|GPU|VRAM).{0,160}(?:out of (?:device |GPU )?memory|insufficient (?:device )?memory)|ggml_(?:backend_)?metal.{0,100}failed to allocate (?:a |the )?(?:device )?buffer/i;
  const hostAllocation = /pinned memory|host (?:memory|buffer)|host[_ ]?(?:malloc|alloc)|mallocHost|MemAllocHost/i;
  const gpuOOM = tail.split(/\r?\n/).some(line =>
    !hostAllocation.test(line) && (deviceCode.test(line) || deviceMessage.test(line)));
  if (gpuOOM) return runtimeError('gpu-memory',
    '本地重排上次运行时 GPU 内存不足。请启用「仅用 CPU 和内存」，或选择更小的 GGUF 后重新启动。');
}
async function findInstalled(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return []; throw err;
  })) {
    const path = join(directory, entry.name);
    if (entry.isFile() && entry.name === binaryName) return path;
    if (entry.isDirectory()) { const pathFound = await findInstalled(path); if (pathFound) return pathFound; }
  }
  return '';
}

async function chooseFile(kind) {
  let result;
  if (windows) {
    const filter = kind === 'server' ? 'llama-server.exe|llama-server.exe' : 'GGUF|*.gguf';
    const code = `Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = '${filter}'; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.FileName) }`;
    const ps = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    result = await execute(ps, ['-STA', '-NoProfile', '-Command', code], { windowsHide: true });
  } else {
    const script = 'try\nreturn POSIX path of (choose file with prompt "' +
      (kind === 'server' ? '选择 llama-server' : '选择 GGUF 模型') + '")\non error number -128\nreturn ""\nend try';
    result = await execute('/usr/bin/osascript', ['-e', script]);
  }
  return result.stdout.trim();
}

async function hashGguf(model, signal) {
  const split = /^(.*)-\d{5}-of-(\d{5})\.gguf$/i.exec(model);
  const files = split ? Array.from({ length: Number(split[2]) }, (_, i) =>
    split[1] + '-' + String(i + 1).padStart(5, '0') + '-of-' + split[2] + '.gguf') : [model];
  const stamp = async path => {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(':');
  };
  const stamps = await Promise.all(files.map(stamp));
  const hash = createHash('sha256');
  for (const path of files) {
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), async verify() {
    const current = await Promise.all(files.map(stamp));
    if (current.some((value, i) => value !== stamps[i])) throw Error('GGUF 在加载期间已变化，请重新启动模型。');
  } };
}

export class LocalLlama {
  constructor(root, archives) {
    this.root = root;
    this.archives = archives;
    this.settings = join(root, 'profiles.json');
    this.running = new Map();
    this.picked = new Set();
    this.installing = false;
  }
  profiles() {
    try { return JSON.parse(readFileSync(this.settings, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; return {}; }
  }
  write(settings) {
    mkdirSync(this.root, { recursive: true });
    const temp = this.settings + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify(settings, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, this.settings);
  }
  async runningExecutable() {
    if (this.lastLookup && Date.now() - this.lastLookup.time < 30000) return this.lastLookup.path;
    let path = '';
    try {
      const command = windows ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/ps';
      const args = windows ? ['-NoProfile', '-NonInteractive', '-Command',
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Get-Process -Name llama-server -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }; exit 0"]
        : ['-A', '-o', 'comm='];
      const { stdout } = await execute(command, args, { timeout: 5000, windowsHide: true, maxBuffer: 4194304 });
      path = stdout.split(/\r?\n/).map(line => line.trim()).find(candidate =>
        basename(candidate).toLowerCase() === binaryName && file(candidate)) || '';
    } catch { /* Users can select a binary installed outside the search locations. */ }
    this.lastLookup = { time: Date.now(), path };
    return path;
  }
  async status() {
    if (!asset) return { supported: false, installed: false };
    const saved = this.profiles();
    const bundled = await findInstalled(join(this.root, release));
    const executable = [saved.embed?.server, saved.rerank?.server, saved.server,
      bundled, ...(process.env.PATH || '').split(delimiter)
        .filter(isAbsolute).map(dir => join(dir, binaryName)), ...(!windows ? ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server'] : [])]
      .find(path => file(path) && basename(path).toLowerCase() === binaryName) || await this.runningExecutable();
    if (executable) this.picked.add(executable);
    const profiles = Object.fromEntries(roles.map(role => {
      const config = { ...defaults(role), ...saved[role] };
      return [role, { ...config, server: config.server || executable, state: this.running.get(role)?.state || 'off',
        ...(role === 'rerank' && saved.rerankGpuFailure ? { gpuFailure: saved.rerankGpuFailure } : {}),
        ...(this.running.get(role)?.sha256 ? { sha256: this.running.get(role).sha256 } : {}) }];
    }));
    return { supported: true, installed: Boolean(executable), bundled: Boolean(bundled), profiles };
  }
  async install() {
    if (!asset) throw Error('此平台暂未提供本地运行时。');
    if (this.installing) throw Error('正在安装服务。');
    this.installing = true;
    let stage;
    try {
      mkdirSync(this.root, { recursive: true });
      const target = join(this.root, release);
      if (await findInstalled(target)) return;
      stage = await mkdtemp(join(this.root, '.install-'));
      const name = 'llama-' + release + '-bin-' + asset[0];
      let archive = join(this.archives, name);
      if (!file(archive)) {
        archive = join(stage, name);
        const curl = windows ? join(process.env.SystemRoot, 'System32/curl.exe') : '/usr/bin/curl';
        await execute(curl, ['--fail','--location','--silent','--show-error','--retry','2','--max-time','300','--output',archive,
          'https://github.com/ggml-org/llama.cpp/releases/download/' + release + '/' + name], { windowsHide: true });
      }
      if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== asset[1]) throw Error('llama.cpp 安装包校验失败。');
      const extract = join(stage, 'runtime');
      mkdirSync(extract);
      await execute(windows ? join(process.env.SystemRoot, 'System32/tar.exe') : '/usr/bin/tar',
        ['-xf',archive,'-C',extract], { windowsHide: true });
      const exe = await findInstalled(extract);
      if (!exe) throw Error('安装包缺少 llama-server。');
      // Publish verified files before the OS loader opens DLLs in this directory.
      for (let attempt = 0; ; attempt++) {
        try { renameSync(extract, target); break; }
        catch (error) {
          if (await findInstalled(target)) break;
          if (!windows || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 12) throw error;
          await sleep(250);
        }
      }
    } finally {
      this.installing = false;
      if (stage) await rm(stage, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
  async pick(kind) {
    if (!['server', 'model'].includes(kind)) throw Error('未知的文件类型。');
    const path = await chooseFile(kind);
    if (!path) return {};
    if (kind === 'server') {
      if (!file(path) || basename(path).toLowerCase() !== binaryName) throw Error('请选择 ' + binaryName);
      this.picked.add(path);
      this.write({ ...this.profiles(), server: path });
    } else if (!file(path) || extname(path).toLowerCase() !== '.gguf') throw Error('请选择 GGUF 文件。');
    return { path };
  }
  validated(role, data, saved, draft = false) {
    if (this.running.has(role)) throw Error('请先停止该模型，再修改配置。');
    const { server, model, port, cpu } = data || {};
    if (!file(server) || basename(server).toLowerCase() !== binaryName ||
        !(this.picked.has(server) || [saved.server, saved.embed?.server, saved.rerank?.server].includes(server))) throw Error('请通过选择按钮指定 llama-server。');
    if (!(draft && model === '') && (!file(model) || extname(model).toLowerCase() !== '.gguf')) throw Error('请选择本机可读取的 GGUF 文件。');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof cpu !== 'boolean') throw Error('请核对端口和 CPU 选项。');
    return { server, model, port, cpu };
  }
  save(role, data) {
    const saved = this.profiles();
    this.write({ ...saved, [role]: this.validated(role, data, saved) });
  }
  recordRerankFailure(config, error) {
    const saved = this.profiles();
    if (error?.runtimeIssue?.code === 'gpu-memory') {
      saved.rerankGpuFailure = { model: config.model, server: config.server, message: error.message };
    } else if (saved.rerankGpuFailure) delete saved.rerankGpuFailure;
    else return;
    this.write(saved);
  }
  async start(role, config) {
    this.save(role, config);
    const job = { port: config.port, state: 'starting', cancelled: false, controller: new AbortController() };
    this.running.set(role, job);
    const { server, model, port, cpu } = config;
    const base = 'http://' + host + ':' + port + '/v1';
    const alias = basename(model, extname(model));
    try {
      await probePort(port);
      if (job.cancelled) throw Error('启动已取消。');
      const fingerprint = role === 'embed' ? await hashGguf(model, job.controller.signal) : null;
      if (job.cancelled) throw Error('启动已取消。');
      const args = ['--model', model, '--host', host, '--port', String(port), '--alias', alias,
        '--embedding', '--parallel', '1', '--ctx-size', '4096', '--batch-size', '2048', '--ubatch-size', '2048'];
      if (role === 'rerank') args.push('--reranking', '--pooling', 'rank');
      if (cpu) args.push('--device', 'none', '--n-gpu-layers', '0', '--no-kv-offload', '--no-op-offload');
      const log = join(this.root, role + '.log');
      const fd = openSync(log, 'w', 0o600);
      try {
        job.child = spawn(realpathSync(server), args, { cwd: dirname(server), windowsHide: true, stdio: ['ignore',fd,fd],
          ...(fingerprint ? { env: { ...process.env, LLAMA_ARG_TAGS: [process.env.LLAMA_ARG_TAGS, 'pm-gguf-sha256-' + fingerprint.sha256].filter(Boolean).join(',') } } : {}) });
      } finally { closeSync(fd); }
      const child = job.child;
      job.done = new Promise(resolve => {
        child.once('error', error => { job.error = error.message; });
        child.once('close', (code, signal) => {
          job.ended = true;
          // While starting, keep the slot until this attempt has finished reading its log.
          if (job.state === 'running' && this.running.get(role) === job) {
            this.running.delete(role);
            if (role === 'rerank' && !job.cancelled && (signal || code !== 0)) {
              try { this.recordRerankFailure(config, failureFromLog(log, config)); }
              catch (error) { console.error('保存重排运行诊断失败', error.message); }
            }
          }
          resolve();
        });
      });
      const deadline = Date.now() + 240000;
      while (!job.ended && !job.cancelled && Date.now() < deadline) {
        try {
          const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(2500) });
          const health = await fetch('http://' + host + ':' + port + '/health', options());
          const healthBody = await health.json();
          if (health.ok && healthBody.status === 'ok') {
            const response = await fetch(base + '/models', options());
            const models = await response.json();
            if (!response.ok || !models.data?.some(entry => entry.id === alias)) throw Error('模型尚未就绪');
            job.ready = true;
            break;
          }
        } catch { /* Model is still loading. */ }
        await sleep(250);
      }
      if (!job.cancelled && !job.ended && job.ready) {
        await fingerprint?.verify();
        if (job.cancelled || job.ended) throw Error('嵌入服务已退出。');
        if (role === 'rerank') this.recordRerankFailure(config);
        job.state = 'running';
        job.sha256 = fingerprint?.sha256;
        return { base, alias, ...(job.sha256 ? { sha256: job.sha256 } : {}) };
      }
      if (role === 'rerank' && !job.cancelled) {
        const error = failureFromLog(log, config);
        if (error?.runtimeIssue.code !== 'port-in-use') this.recordRerankFailure(config, error);
        if (error) throw error;
      }
      throw Error(job.cancelled ? '启动已取消。' : (job.error || '模型启动失败或超时。请检查日志 ' + log));
    } catch (error) {
      this.terminate(job);
      if (job.done) await job.done;
      if (this.running.get(role) === job) this.running.delete(role);
      throw error;
    }
  }
  terminate(job) {
    job.cancelled = true;
    job.controller.abort();
    if (!job.child || job.ended) return;
    job.child.kill();
    const timeout = setTimeout(() => { if (!job.ended) job.child.kill('SIGKILL'); }, 3500);
    timeout.unref();
    job.done.finally(() => clearTimeout(timeout));
  }
  close() { for (const job of this.running.values()) this.terminate(job); }
  async request({ op, role, config, kind, profiles, diagnostics, port }) {
    if (op === 'status') return this.status();
    if (!asset) throw Error('当前平台支持连接外部模型服务。');
    if (op === 'pick') return this.pick(kind);
    if (op === 'install') { await this.install(); return this.status(); }
    if (op === 'save-profiles') {
      const saved = this.profiles();
      const next = { ...saved };
      for (const [name, draft] of Object.entries(profiles ?? {})) {
        if (!roles.includes(name)) throw Error('未知模型用途。');
        next[name] = this.validated(name, draft, saved, true);
      }
      this.write(next);
      return {};
    }
    if (!roles.includes(role)) throw Error('未知模型用途。');
    if (op === 'save') this.save(role, config);
    else if (op === 'check-port' && role === 'rerank') {
      if (this.running.get(role)?.port !== port) {
        try { await probePort(port); }
        catch (error) { if (error.runtimeIssue) return { issue: error.runtimeIssue }; throw error; }
      }
      return {};
    } else if (op === 'start') {
      try { return await this.start(role, config); }
      catch (error) {
        if (diagnostics && role === 'rerank' && error.runtimeIssue) return { issue: error.runtimeIssue };
        throw error;
      }
    } else if (op === 'stop') {
      const job = this.running.get(role);
      if (job) { this.terminate(job); await job.done; }
    } else throw Error('未知的模型操作。');
    return this.status();
  }
}
