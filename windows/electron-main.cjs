const { app, BrowserWindow, dialog, Menu, session } = require('electron');
const { fork } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const profile = path.join(root, 'profile');
let backend, window, origin, stopping = false, failure;

function sameOrigin(url) {
  try { return Boolean(origin) && new URL(url).origin === origin; }
  catch { return false; }
}

function showConsole(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port || parsed.href !== parsed.origin + '/') {
    throw Error('启动器返回的控制台地址无效。');
  }
  origin = parsed.origin;
  const ses = session.defaultSession;
  const clipboard = (contents, permission, source) => contents === window?.webContents &&
    permission === 'clipboard-sanitized-write' && sameOrigin(source);
  ses.setPermissionCheckHandler((contents, permission, source) => clipboard(contents, permission, source));
  ses.setPermissionRequestHandler((contents, permission, reply, details) => {
    reply(clipboard(contents, permission, details.requestingUrl));
  });
  Menu.setApplicationMenu(null);
  window = new BrowserWindow({ title: 'Plastic memories', width: 1160, height: 820, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-redirect']) {
    window.webContents.on(event, e => { if (!sameOrigin(e.url)) e.preventDefault(); });
  }
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { window = undefined; });
  return window.loadURL(url);
}

function fail(message) {
  if (!stopping) dialog.showErrorBox('Plastic memories', message);
  app.quit();
}

function start() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  backend = fork(path.join(root, 'app', 'windows', 'portable.mjs'), ['--electron'], {
    cwd: root, execPath: path.join(root, 'runtime', 'node.exe'),
    execArgv: ['--env-file-if-exists=' + path.join(profile, 'fish-memory.env')],
    env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  backend.on('message', message => {
    if (stopping) return;
    if (message?.type === 'startup-failed') {
      failure = message.code === 'EADDRINUSE' ? '已保存的记忆服务端口正在使用。请关闭旧副本，或修改 profile\\fish-memory.env 中的端口。'
        : '记忆服务启动失败。请核对 profile 中的设置，以及解压目录的写入权限。';
    } else if (message?.type === 'console-ready' && !origin) {
      Promise.resolve().then(() => showConsole(message.url)).catch(() => fail('无法打开本机控制台窗口。'));
    }
  });
  backend.once('error', () => {
    if (!backend?.pid) {
      backend = undefined;
      fail('无法运行随包 Node，请将 ZIP 全部解压后再启动。');
    }
  });
  backend.once('exit', () => {
    backend = undefined;
    if (stopping) app.quit();
    else fail(failure || '本机记忆服务已退出。请重新启动应用。');
  });
}

app.on('before-quit', event => {
  stopping = true;
  if (backend) {
    event.preventDefault();
    if (backend.connected) backend.disconnect();
  }
});
app.on('window-all-closed', () => app.quit());
app.on('second-instance', () => {
  if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
});

try {
  const userData = path.join(profile, 'electron');
  mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
  if (app.requestSingleInstanceLock()) app.whenReady().then(start).catch(() => fail('无法启动桌面控制台。'));
  else app.quit();
} catch {
  fail('请先将 ZIP 全部解压到有写入权限的目录。');
}
