(() => {
  const core = window.createSetupCore();
  const { form, field, value, checked, el, nativeHost, report, showFields, newToken } = core;
  const memoryPools = new MemoryPools({
    changed(edited) {
      if (edited) backup.useDraftConnection();
      refresh();
      if (!el('memories').hidden) void memoryViewer.open();
      else if (!el('overview').hidden || !el('service').hidden || !el('dsh').hidden) void layerOverview.refresh();
    },
    connected(config) { agent.restoreConnection(config); },
    connection() {
      return { useInstalled: false, dshConfig: agent.agentConnection() };
    },
  });

  // Peer controllers are resolved when their event handlers run.
  const agent = window.createSetupAgent(core, {
    get backup() { return backup; },
    get layerOverview() { return layerOverview; },
    memoryPools,
    get service() { return service; },
    get settings() { return settings; },
  });
  const models = window.createSetupModels(core, {
    openPane, refresh,
    get modelPreferencesReady() { return modelPreferencesReady; },
    get modelStatus() { return modelStatus; },
    get service() { return service; },
  });
  const modelStatus = window.createSetupModelStatus(core, {
    refresh, models,
    memoryPools,
    get modelPreferencesReady() { return modelPreferencesReady; },
    get overview() { return overview; },
    get service() { return service; },
    get settings() { return settings; },
  });
  const overview = window.createSetupOverview(core, {
    agent, modelStatus, models,
    memoryPools,
    get service() { return service; },
  });
  const service = window.createSetupService(core, {
    agent, openPane, refresh, models, overview,
    get layerOverview() { return layerOverview; },
    memoryPools,
    get settings() { return settings; },
  });
  const settings = window.createSetupSettings(core, {
    agent, refresh, modelStatus, models, overview, service,
    get backup() { return backup; },
    get localLlama() { return localLlama; },
    memoryPools,
    get memoryViewer() { return memoryViewer; },
  });
  const backup = window.createSetupBackup(core, {
    agent, service,
    memoryPools,
  });

  const mcp = window.createSetupMcp(core, memoryPools);

  let initialPluginCheck;

  function openPane(id, focus = true, view, filter) {
    for (const pane of form.querySelectorAll('.pane')) pane.hidden = pane.id !== id;
    for (const item of document.querySelectorAll('.nav-item')) {
      if (item.dataset.go === id) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    el('main').scrollTop = 0;
    if (focus) el(`${id}-title`).focus({ preventScroll: true });
    if (id === 'dsh') mcp.open();
    if (id === 'dsh' && initialPluginCheck) { void initialPluginCheck(); initialPluginCheck = undefined; }
    if (id === 'models') { void models.readActiveModels(); void localLlama.refresh(); }
    if (id === 'memories') void memoryViewer.open(view, filter);
    if (id === 'overview' || id === 'service' || id === 'dsh') void layerOverview.refresh();
    lexicon.sync();
    budget.sync();
    void service.refreshServiceState();
  }

  function refresh() {
    models.render(localLlama);
    modelStatus.updateModelSettings();
    showFields('extraction-fields', checked('extraction'));
    const specifyRoute = checked('extraction') && Boolean(value('extractionProvider'));
    el('extract-model-field').hidden = !specifyRoute;
    field('extractionModel').disabled = !specifyRoute;

    const compose = value('runtime') === 'compose';
    service.refreshServiceGuide(compose);
    try {
      const source = backup.backupSource();
      el('backup-source').textContent = '目标服务 ' + source.serviceUrl + ' · DSH 配置取自' + (source.paired ? '载入的已配对文件' : '当前控制台设置');
    } catch {
      el('backup-source').textContent = '请在「Agent 会话」核对服务地址和令牌后备份。';
    }
    agent.refreshAgentConnection();
    mcp.sync();
    el('dsh-apply-help').textContent = memoryPools.managedDsh ? '保存会把 DSH 绑定、原文权限和提取设置同步到试用聊天。'
      : '保存后，在「导出与备份」导出 DSH 配置并让 DSH 重新加载。其他 Agent 由各自的适配器应用绑定。';
    modelStatus.displayOverviewModelStatus();
    lexicon.sync();
    budget.sync();
  }

  const memoryViewer = window.createMemoryViewer(async (operation, args, target) => {
    if (!target.connection.serviceUrl || !target.connection.token) throw new Error('请在「Agent 会话」核对服务地址和令牌。');
    const request = { operation, args, pool: target.pool, dshConfig: target.connection };
    await memoryPools.flush();
    if (nativeHost) {
      const result = await nativeHost.postMessage({ action: 'memory', ...request });
      if (result?.conflict === true && operation === 'queryLexicon') throw Object.assign(Error(result.error), { status: 409 });
      return result;
    }
    if (location.protocol === 'file:') throw new Error('请从桌面应用或本地配置服务查看记忆。');
    const response = await fetch(operation === 'queryLexicon' ? '/api/query-lexicon' : '/api/memory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(Error(result.error || '无法读取记忆服务。'), { status: response.status });
    return result;
  }, () => {
    try { return agent.agentEndpoint(); }
    catch { return { serviceUrl: '', token: '' }; }
  }, name => memoryPools.save(state => { state.activePool = name; }, false));

  const localLlama = createLocalLlamaManager(async payload => {
    if (nativeHost) return nativeHost.postMessage({ action: 'local-llama', ...payload });
    const response = await fetch('/api/local-llama', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }, (role, { base, alias, sha256 }, started = false) => {
    const picker = models.modelPickers.find(item => item.prefix === role);
    if (!started && picker.local.base === base && picker.local.alias === alias && picker.local.sha256 === sha256) return;
    picker.local = { base, alias, sha256 };
    if (picker.source === 'local') {
      models.applySource(picker, 'local');
      refresh();
      if (base) {
        void models.readActiveModels(true, [picker]);
        if (started && role === 'embed') void modelStatus.recheckEmbeddingIdentity();
      }
    }
  });
  const lexicon = window.createSetupLexicon(core, { pools: memoryPools, connection: agent.agentConnection, viewer: memoryViewer });
  const budget = window.createSetupBudget(core, { pools: memoryPools, connection: agent.agentConnection, viewer: memoryViewer });
  el('overview').addEventListener('memory-scope-applied', () => lexicon.sync());
  const layerOverview = window.createLayerOverview(memoryViewer, memoryPools);
  el('overview').addEventListener('memory-scope-applied', () => void layerOverview.refresh());
  const modelPreferencesReady = memoryPools.ready.then(settings.restorePaneSettings);
  void modelPreferencesReady.then(() => layerOverview.refresh());

  for (const button of document.querySelectorAll('[data-go]')) {
    button.addEventListener('click', () => {
      if (button.dataset.go === 'memories') el('memory-back-overview').hidden = !button.closest('#overview');
      const section = el(button.dataset.section);
      openPane(button.dataset.go, !section, button.dataset.memoryView, button.dataset.pageFilter);
      if (section) {
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: 'start' });
      }
    });
  }

  form.addEventListener('change', () => {
    refresh();
    if (overview.statusVisible || !el('models').hidden) void models.readActiveModels();
  });

  form.addEventListener('input', event => {
    const input = event.target;
    if (input.closest('#dsh') && settings.paneFields.dsh.includes(input.name)) {
      backup.useDraftConnection();
      report('save-dsh-status', '有变更，尚未保存。');
    } else if (input.name === 'localToken') {
      report('save-service-status', '本机令牌有变更，尚未保存。');
    } else if (input.closest('#models') && (input.name || input.dataset.key)) {
      for (const id of ['save-models-status', 'save-rerank-status']) report(id, '有变更，尚未保存。');
    }
    if (['localToken', 'token', 'serviceUrl', 'embedUrl', 'rerankUrl', 'extractionModel'].includes(input.name)) {
      input.setCustomValidity('');
      input.removeAttribute('aria-invalid');
    }
    if (backup.preparedBackup) {
      backup.clearPreparedBackup();
      report('backup-status', '');
    }
    refresh();
  });
  form.addEventListener('submit', event => event.preventDefault());

  if (!nativeHost) el('dsh-plugin-title').textContent = 'DSH 接入指南';
  const guideLink = el('export-plugin-guide');
  if (!nativeHost && location.protocol === 'file:') guideLink.href = '../dsh/HOST-COMPATIBILITY.md';
  if (nativeHost) {
    guideLink.addEventListener('click', async event => {
      event.preventDefault();
      try {
        const result = await nativeHost.postMessage({ action: 'export-plugin-guide' });
        report('plugin-guide-status', result.cancelled ? '已取消导出。' : '已导出 ' + result.name);
      } catch (error) {
        report('plugin-guide-status', error.message || '未能导出兼容指南。', true);
      }
    });
    const profile = el('dsh-plugin-profile');
    const check = el('dsh-plugin-check'), install = el('dsh-plugin-install');
    el('dsh-plugin-manager').hidden = false;
    async function checkPlugin(operation = 'status') {
      check.disabled = profile.disabled = install.disabled = true;
      const selected = profile.value;
      el('dsh-plugin-target').textContent = '';
      report('dsh-plugin-status', operation === 'install' ? '正在安装并核对插件…' : '正在检测本机 DSH…');
      try {
        const result = await nativeHost.postMessage({ action: 'dsh-plugin', operation, profile: selected });
        profile.replaceChildren(...result.profiles.map(id => new Option(
          ({ acp: 'acp · Stage 聊天', desktop: 'desktop · DSH 桌面端' })[id] ?? id, id, false, id === selected)));
        install.disabled = !result.available || result.current;
        install.textContent = result.current ? '已是随包版本' : result.exists ? '更新插件' : '安装插件';
        el('dsh-plugin-target').textContent = result.directory;
        report('dsh-plugin-status', result.message);
      } catch (error) {
        report('dsh-plugin-status', error.message || '检测失败，请重新检测。', true);
      } finally { check.disabled = profile.disabled = false; }
    }
    profile.addEventListener('change', () => void checkPlugin());
    check.addEventListener('click', () => void checkPlugin());
    install.addEventListener('click', () => void checkPlugin('install'));
    initialPluginCheck = checkPlugin;

  }

  newToken();
  refresh();
  if (location.hash === '#dsh') void memoryPools.ready.then(() => openPane('dsh', false));
})();
