window.createSetupMcp = function (core, pools) {
  const { el, value, localServiceUrl, validToken, sameConnection, nativeHost, report } = core;
  const pool = el('mcp-pool'), format = el('mcp-format');
  const preview = el('mcp-preview'), full = el('mcp-copy-full');
  const redacted = '替换为本机记忆服务令牌';
  let catalogTarget, catalogTimer, catalogRequest = 0, liveCatalog, pathRequest = 0;

  let sourceDeployment, latestDeployment, checking = false;

  function deployment() {
    return latestDeployment && sourceDeployment === pools.deployment ? latestDeployment : pools.deployment;
  }

  function connection() {
    if (value('connectionMode') === 'custom') return { serviceUrl: value('serviceUrl'), token: value('token') };
    // The field can already contain a newly generated token or a pending rotation.
    return deployment()?.connection ?? { serviceUrl: localServiceUrl(), token: '' };
  }

  function loopbackOrigin(raw) {
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\/?$/i.test(raw)) return '';
    try { return new URL(raw).origin; } catch { return ''; }
  }

  function hasToken(token) {
    try { return Boolean(validToken(token || '')); } catch { return false; }
  }

  function unavailable(target, url, paths) {
    if (!url) return '本地 MCP 仅允许连接本机回环地址。请填写不含路径的 HTTP(S) 服务地址。';
    if (checking) return '正在核对本机部署信息…';
    if (!paths.script) return nativeHost
      ? '请在「服务与存储」选择含 src/mcp-server.mjs 的服务目录并启动。'
      : '未找到 MCP 脚本，请从完整的 Plastic memories 程序目录启动控制台。';
    if (!paths.command) return '未找到可执行的 Node，请检查 Plastic memories 安装目录。';
    if (!hasToken(target.token)) return value('connectionMode') === 'custom'
      ? '请在「更改连接」填写目标服务的有效令牌，再复制完整配置。'
      : '请先在「服务与存储」部署服务，取得已应用的令牌。';
    return '';
  }

  function configuration(paths, url, token) {
    const command = paths.command || '替换为 Node 可执行文件绝对路径';
    const script = paths.script || '替换为 src/mcp-server.mjs 绝对路径';
    const env = { FISH_MEMORY_URL: url || '替换为本机回环服务地址', FISH_MEMORY_TOKEN: token };
    if (pool.value) env.FISH_MEMORY_POOL = pool.value;
    if (!el('mcp-write').checked) env.FISH_MEMORY_ALLOW_WRITE = '0';
    if (el('mcp-history').checked) env.FISH_MEMORY_ALLOW_HISTORY_READ = '1';
    const escapeControls = text => text.replace(/[\u007f-\u009f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    if (format.value === 'json') {
      return escapeControls(JSON.stringify({ mcpServers: { 'plastic-memories': { command, args: [script], env } } }, null, 2));
    }
    const quote = text => escapeControls(JSON.stringify(text));
    return ['[mcp_servers.plastic-memories]', 'command = ' + quote(command), 'args = [' + quote(script) + ']',
      '', '[mcp_servers.plastic-memories.env]', ...Object.entries(env).map(([key, val]) => key + ' = ' + quote(val))].join('\n');
  }

  function render() {
    const target = connection(), url = loopbackOrigin(target.serviceUrl), paths = deployment()?.mcp ?? {};
    const text = configuration(paths, url, redacted);
    const problem = unavailable(target, url, paths);
    if (preview.textContent !== text || full.disabled !== Boolean(problem)) {
      preview.textContent = text;
      report('mcp-copy-status', '');
    }
    full.disabled = Boolean(problem);
    const guidance = el('mcp-guidance');
    guidance.textContent = problem;
    guidance.hidden = !problem;
    el('mcp-instructions').textContent = format.value === 'toml'
      ? '将此条目合并到 ~/.codex/config.toml，然后重载 MCP 服务。'
      : '将此条目合并到客户端的 mcpServers 配置。Cherry Studio 可选择「从 JSON 导入」。';
  }

  function setPools(names) {
    const selected = pool.value;
    const options = names.filter(name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name));
    pool.replaceChildren(new Option('跟随服务默认池', ''), ...options.map(name => new Option(name, name)));
    pool.value = options.includes(selected) ? selected : '';
  }

  async function readPools(target, request) {
    try {
      const result = await pools.request('memory-pools', { dshConfig: target });
      if (request !== catalogRequest || !sameConnection(target, connection())) return;
      setPools(result.pools.map(item => item.name));
      render();
    } catch {
      if (request === catalogRequest) { setPools([]); render(); }
    }
  }

  function sync(reload = false) {
    const target = connection();
    const changed = target.serviceUrl !== catalogTarget?.serviceUrl || target.token !== catalogTarget?.token;
    if (changed || reload) {
      clearTimeout(catalogTimer);
      const request = ++catalogRequest;
      catalogTarget = target;
      if (changed) {
        setPools([]);
        report('mcp-copy-status', '');
      }
      if (!el('dsh').hidden && loopbackOrigin(target.serviceUrl) && hasToken(target.token)) {
        catalogTimer = setTimeout(() => readPools(target, request), 150);
      }
    }
    render();
  }

  // A local pool becomes selectable only after the service confirms its creation.
  new MutationObserver(() => {
    if (liveCatalog === pools.livePools) return;
    liveCatalog = pools.livePools;
    if (!pools.livePoolsKnown || !sameConnection(pools.serviceConnection(), connection())) return;
    clearTimeout(catalogTimer);
    ++catalogRequest;
    setPools([...liveCatalog.keys()]);
    render();
  }).observe(el('service-companion'), { childList: true });

  async function readDeployment() {
    const previous = pools.deployment, request = ++pathRequest;
    checking = true;
    sync();
    try {
      const result = await pools.request('console-state');
      if (previous === pools.deployment && request === pathRequest) {
        sourceDeployment = previous;
        latestDeployment = result.deployment;
      }
    } catch {
      if (previous === pools.deployment && request === pathRequest) {
        sourceDeployment = previous;
        latestDeployment = {};
      }
    } finally {
      if (request === pathRequest) { checking = false; sync(true); }
    }
  }

  async function copy(includeToken) {
    const target = connection(), url = loopbackOrigin(target.serviceUrl), paths = deployment()?.mcp ?? {};
    if (includeToken) {
      const problem = unavailable(target, url, paths);
      if (problem) { report('mcp-copy-status', problem, true); return; }
    }
    try {
      const text = configuration(paths, url, includeToken ? target.token : redacted);
      if (nativeHost) await nativeHost.postMessage({ action: 'copy-text', text });
      else await navigator.clipboard.writeText(text);
      report('mcp-copy-status', includeToken ? '已复制完整配置，含服务令牌。' : '已复制脱敏示例。');
    } catch { report('mcp-copy-status', '复制失败，请检查剪贴板权限后重试。', true); }
  }

  // Client configuration options are independent of the console's unsaved settings and backups.
  for (const event of ['input', 'change']) {
    el('mcp-client-card').addEventListener(event, e => { e.stopPropagation(); render(); });
  }
  full.addEventListener('click', () => void copy(true));
  el('mcp-copy-example').addEventListener('click', () => void copy(false));
  return { open: readDeployment, sync };
};
