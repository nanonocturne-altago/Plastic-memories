import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { loadConfig } from './config.mjs';

// The portable launcher owns exactly one memory child. Its browser console and
// port stay available while that child drains requests and reopens its stores.
export function portableService(envPath, environment) {
  let child, exiting, busy = false, closing = false;
  let operation = Promise.resolve();
  async function launch(env) {
    const proc = fork(new URL('./server.mjs', import.meta.url), [], {
      env, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
    });
    child = proc;
    exiting = new Promise(resolve => proc.once('close', () => {
      if (child === proc) child = undefined;
      resolve();
    }));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { proc.kill(); fail(); }, 45000);
      function clean() { clearTimeout(timer); proc.off('message', ready); proc.off('close', fail); proc.off('error', fail); }
      function fail() { clean(); reject(Error('记忆服务启动失败，请检查启动窗口。')); }
      function ready(message) { if (message?.type === 'memory-listening') { clean(); resolve(); } }
      proc.on('message', ready).once('close', fail).once('error', fail);
    });
  }
  async function stop() {
    if (!child) return;
    if (child.connected) child.send({ type: 'stop-memory' }, () => {});
    let timer;
    try {
      await Promise.race([exiting, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('记忆服务尚在处理请求，请稍后重试。')), 45000);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function restart({ embedding, serviceUrl, token }) {
    const config = loadConfig(environment);
    if (serviceUrl !== 'http://127.0.0.1:' + config.port || token !== config.token)
      throw Error('当前连接与这份便携版的记忆服务不一致。');
    if (!config.qdrantUrl) throw Error('请先在当前部署配置专用 Qdrant 地址，再启用向量索引。');
    const { url, model, key, dimensions, sha256 } = embedding ?? {};
    if (typeof url !== 'string' || !url || typeof model !== 'string' || !model.trim() ||
        typeof key !== 'string' || typeof sha256 !== 'string' || !Number.isInteger(dimensions))
      throw Error('嵌入配置不完整，请重新检测模型。');
    const values = { FISH_MEMORY_EMBED_URL: url, FISH_MEMORY_EMBED_MODEL: model,
      FISH_MEMORY_EMBED_KEY: key, FISH_MEMORY_EMBED_DIM: String(dimensions),
      FISH_MEMORY_EMBED_GGUF_SHA256: sha256, FISH_MEMORY_EMBED_REBUILD_ID: randomUUID() };
    const original = await readFile(envPath, 'utf8');
    const previous = parseEnv(original);
    if (previous.FISH_MEMORY_TOKEN !== config.token || Number(previous.FISH_MEMORY_PORT || 8787) !== config.port)
      throw Error('便携版磁盘配置的端口或令牌已变更，请重开启动窗口。');
    const next = { ...environment, ...values };
    loadConfig(next);
    const lines = Object.entries(values).map(([name, value]) => {
      if (/[\x00-\x1f\x7f]/u.test(value)) throw Error('嵌入设置含有控制字符。');
      const delimiter = ["'", '"', '`'].find(quote => !value.includes(quote));
      if (!delimiter) throw Error('该字段无法写入 Node 配置，请使用简短的模型别名。');
      return name + '=' + delimiter + value + delimiter;
    });
    const kept = original.split(/\r?\n/u).filter(line =>
      !Object.hasOwn(values, /^\s*(?:export\s+)?(\w+)\s*=/u.exec(line)?.[1]));
    const updated = kept.join('\r\n').trimEnd() + '\r\n' + lines.join('\r\n') + '\r\n';
    const parsed = parseEnv(updated);
    for (const [name, value] of Object.entries({ ...previous, ...values })) {
      if (parsed[name] !== value) throw Error('无法完整保留原配置，服务仍使用原配置。');
    }
    const staged = envPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(staged, updated, { mode: 0o600, flag: 'wx', flush: true });
      await stop();
      try {
        await launch(next);
        if (await readFile(envPath, 'utf8') !== original) throw Error('配置文件已被其他操作修改，请重试。');
        await rename(staged, envPath);
        Object.assign(environment, values);
      } catch (error) {
        await stop();
        if (!closing) {
          try { await launch(environment); }
          catch { throw Error('新配置启动失败，旧配置已保留。请在启动窗口检查服务。'); }
        }
        throw error;
      }
      return { port: config.port, rebuildId: values.FISH_MEMORY_EMBED_REBUILD_ID };
    } finally { await rm(staged, { force: true }); }
  }
  return {
    start: () => launch(environment),
    restart(payload) {
      if (busy || closing) throw Error('已有服务操作正在执行。');
      busy = true;
      operation = restart(payload).finally(() => { busy = false; });
      return operation;
    },
    async close() { closing = true; await operation.catch(() => {}); await stop(); },
  };
}
