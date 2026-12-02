function createLocalLlamaManager(request, useConnection) {
  const section = document.getElementById('models');
  const dialog = document.getElementById('install-model-runtime');
  const warningDialog = document.getElementById('rerank-runtime-warning');
  warningDialog.querySelector('button').addEventListener('click', () => warningDialog.close());
  const template = document.getElementById('local-model-fields');
  const cards = new Map();
  let info, statusTask, installCard, installing = false;

  for (const panel of section.querySelectorAll('[data-role]')) {
    panel.querySelector('[data-local]').append(template.content.cloneNode(true));
    const card = { role: panel.dataset.role, panel, get: selector => panel.querySelector(selector),
      local: false, active: false, base: '', state: 'off', starting: false, stopping: false };
    cards.set(card.role, card);
  }

  function fileName(path) { return path.split(/[/\\]/).pop(); }
  function setFile(card, kind, path) {
    const output = card.get('[data-key=' + kind + ']');
    output.title = path;
    output.value = fileName(path) || (kind === 'server' ? '未选择程序' : '未选择模型');
  }
  function config(card) {
    return { server: card.get('[data-key=server]').title, model: card.get('[data-key=model]').title,
      port: card.get('[data-key=port]').valueAsNumber, cpu: card.get('[data-key=cpu]').checked };
  }
  function feedback(card, text, error = false) {
    const node = card.get('[data-feedback]');
    node.textContent = text;
    node.classList.toggle('error', error);
  }
  function renderRerankWarning(card) {
    const current = config(card);
    const gpu = card.gpuFailure;
    const sameGpuConfig = gpu && !current.cpu && gpu.model === current.model && gpu.server === current.server;
    const message = card.local && card.active ? card.portWarning || (sameGpuConfig ? gpu.message : '') : '';
    const node = card.get('[data-runtime-warning]');
    if (node.textContent === message) return;
    node.textContent = message;
    node.hidden = !message;
    if (!message) { if (warningDialog.open) warningDialog.close(); return; }
    card.get('.model-runtime').open = true;
    warningDialog.querySelector('p').textContent = message;
    if (!section.hidden && !document.querySelector('dialog[open]')) warningDialog.showModal();
  }
  async function checkRerankPort(card) {
    const ticket = ++card.portCheck;
    const port = config(card).port;
    if (!card.local || !card.active || !Number.isInteger(port) || port < 1 || port > 65535) return;
    try {
      const result = await request({ op: 'check-port', role: 'rerank', port });
      if (ticket !== card.portCheck || config(card).port !== port) return;
      card.portWarning = result.issue?.message || '';
      renderRerankWarning(card);
    } catch (error) {
      if (ticket === card.portCheck) feedback(card, error.message || String(error), true);
    }
  }
  function applyRerankEntry(card) {
    if (!card.enteringLocal || !info?.installed || !card.saved) return;
    card.enteringLocal = false;
    if (!card.saved.model) card.get('.model-runtime').open = true;
    else void checkRerankPort(card);
  }
  function paint(card) {
    const loaded = Boolean(info?.installed);
    const working = card.state !== 'off' || card.starting || card.stopping;
    const localControls = card.active && card.local;
    const install = card.get('[data-action=install]');
    install.hidden = !info?.supported || loaded;
    install.disabled = installing;
    card.get('[data-config]').hidden = !loaded;
    card.get('[data-device]').textContent = card.get('[data-key=cpu]').checked ? '仅用 CPU 和内存' : '自动选择设备';
    card.get('[data-address]').value = card.base || '启动后显示';
    card.get('[data-action=copy]').disabled = !card.base;
    for (const control of card.panel.querySelectorAll('[data-config] input, [data-action=pick]')) control.disabled = working;
    card.get('[data-process]').hidden = !(loaded && localControls || working);
    const start = card.get('[data-action=start]'), stop = card.get('[data-action=stop]');
    start.hidden = working;
    start.disabled = !loaded || !config(card).model;
    stop.hidden = !working;
    stop.disabled = card.stopping;
    const state = card.stopping ? 'stopping' : card.state === 'running' ? 'running' : working ? 'starting' : 'off';
    const label = { off: '已停止', starting: '正在加载', running: '运行中', stopping: '正在停止' }[state];
    card.get('[data-process] output').value = (localControls ? '' : '本地服务 · ') + label;
    const light = card.get('[data-process-light]');
    light.dataset.state = { off: 'off', starting: 'starting', running: 'ready', stopping: 'connecting' }[state];
    light.setAttribute('aria-label', label);
    if (info && !info.supported && localControls) feedback(card, '当前平台支持使用外部 API。');
    const dimensions = card.role === 'embed' && card.get('#dimensions-label')?.closest('.preference');
    if (card.role === 'rerank') {
      applyRerankEntry(card);
      renderRerankWarning(card);
    }
    if (dimensions) dimensions.hidden = card.local && (!loaded || !card.base);
  }
  function accept(status) {
    info = status;
    for (const card of cards.values()) {
      const values = status.profiles?.[card.role];
      if (values) {
        card.state = values.state;
        if (card.role === 'rerank') card.gpuFailure = values.gpuFailure;
        if (!card.saved || !card.saved.server && values.server) {
          setFile(card, 'server', values.server);
          setFile(card, 'model', values.model);
          card.get('[data-key=port]').value = values.port;
          card.get('[data-key=cpu]').checked = values.cpu;
          card.saved = config(card);
        }
        if (card.state === 'running' && !card.starting && values.model) {
          useConnection(card.role, { base: 'http://127.0.0.1:' + values.port + '/v1', alias: fileName(values.model).replace(/\.gguf$/i, ''), sha256: values.sha256 });
        }
      }
      paint(card);
    }
  }
  function refresh() {
    if (!statusTask) {
      statusTask = request({ op: 'status' }).then(accept).catch(error => {
        for (const card of cards.values()) if (card.local) feedback(card, error.message || String(error), true);
      }).finally(() => { statusTask = undefined; });
    }
    return statusTask;
  }
  function show(role, options) {
    const card = cards.get(role);
    if (card.local !== options.local || card.active !== options.active) feedback(card, '');
    if (role === 'rerank' && (card.local && card.active) !== (options.local && options.active)) {
      card.portCheck = (card.portCheck || 0) + 1;
      card.enteringLocal = options.local && options.active;
      card.portWarning = '';
      card.get('.model-runtime').open = false;
    }
    Object.assign(card, options);
    paint(card);
  }
  async function save() {
    const profiles = {};
    for (const card of cards.values()) {
      if (!card.saved || card.state !== 'off' || card.starting || card.stopping) continue;
      const current = config(card);
      if (JSON.stringify(current) !== JSON.stringify(card.saved)) profiles[card.role] = current;
    }
    if (!Object.keys(profiles).length) return;
    await request({ op: 'save-profiles', profiles });
    for (const [role, current] of Object.entries(profiles)) {
      const card = cards.get(role);
      if (current.port !== card.saved.port || current.model !== card.saved.model) useConnection(role, { base: '', alias: '' });
      card.saved = current;
    }
  }
  section.addEventListener('input', event => {
    const panel = event.target.closest('[data-role]');
    if (panel && event.target.matches('[data-key=cpu]')) paint(cards.get(panel.dataset.role));
  });
  section.addEventListener('change', event => {
    if (event.target.matches('[data-role=rerank] [data-key=port]')) {
      const card = cards.get('rerank');
      card.portWarning = '';
      renderRerankWarning(card);
      void checkRerankPort(card);
    }
  });
  section.addEventListener('click', async event => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const card = cards.get(button.closest('[data-role]')?.dataset.role) || installCard;
    const op = button.dataset.action;
    if (op === 'install') { installCard = card; dialog.showModal(); return; }
    if (op === 'cancel') { dialog.close(); return; }
    feedback(card, '');
    try {
      if (op === 'existing' || op === 'download') {
        dialog.close();
        installing = true;
        for (const other of cards.values()) paint(other);
        feedback(card, op === 'download' ? '正在安装 llama.cpp…' : '请选择 llama-server。');
        if (op === 'download') accept(await request({ op: 'install' }));
        else await request({ op: 'pick', kind: 'server' });
        feedback(card, '');
      } else if (op === 'pick') {
        const kind = button.dataset.kind;
        const result = await request({ op, kind });
        if (result.path) setFile(card, kind, result.path);
      } else if (op === 'copy') {
        if (window.webkit?.messageHandlers?.setupHost) {
          await window.webkit.messageHandlers.setupHost.postMessage({ action: 'copy-model-address', address: card.base });
        } else await navigator.clipboard.writeText(card.base);
        feedback(card, '已复制服务地址。');
      } else if (op === 'start') {
        card.starting = true;
        paint(card);
        const current = config(card);
        const rerank = card.role === 'rerank';
        if (rerank) card.portCheck++;
        const result = await request({ op, role: card.role, config: current, diagnostics: rerank });
        card.saved = current;
        if (rerank) {
          card.portWarning = result.issue?.code === 'port-in-use' ? result.issue.message : '';
          if (result.issue?.code === 'gpu-memory') card.gpuFailure = { ...current, message: result.issue.message };
          if (!result.issue) card.gpuFailure = undefined;
          renderRerankWarning(card);
          if (result.issue) { card.get('.model-runtime').open = card.local && card.active; return; }
        }
        card.state = 'running';
        useConnection(card.role, result, true);
      } else if (op === 'stop') {
        card.stopping = true;
        paint(card);
        accept(await request({ op, role: card.role }));
      }
    } catch (error) {
      feedback(card, error.message || String(error), true);
    } finally {
      if (op === 'download' || op === 'existing') installing = false;
      if (op === 'start') card.starting = false;
      if (op === 'stop') card.stopping = false;
      paint(card);
      await refresh();
    }
  });
  setInterval(() => { if (!document.hidden && !section.hidden) void refresh(); }, 4000);
  return { show, refresh, save };
}
