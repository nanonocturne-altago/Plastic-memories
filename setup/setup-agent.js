window.createSetupAgent = function (core, deps) {
  const { field, value, checked, el, nativeHost, report, showFields, localServiceUrl, newToken, validToken, sameConnection } = core;

  let installedDsh;

  const sessions = () => deps.memoryPools.sessionIds('dsh');

  function setExtractionProvider(route) {
    const select = field('extractionProvider');
    if (route && ![...select.options].some(option => option.value === route)) select.add(new Option(route, route));
    select.value = route;
  }

  function localAgentConnection() {
    return deps.memoryPools.deployment?.connection ?? { serviceUrl: localServiceUrl(), token: value('localToken') };
  }

  let customTokenAddress = '';

  function agentConnection() {
    if (value('connectionMode') !== 'custom') return localAgentConnection();
    let serviceUrl = '';
    try { serviceUrl = deps.service.address('serviceUrl'); } catch { /* Show invalid input in the editor only. */ }
    return { serviceUrl, token: value('token') };
  }

  function agentEndpoint() {
    const target = agentConnection();
    if (!target.serviceUrl) throw Error('请核对所选记忆服务的地址。');
    validToken(target.token);
    return target;
  }

  function refreshAgentConnection() {
    const custom = value('connectionMode') === 'custom';
    const target = agentConnection();
    showFields('agent-remote-fields', custom);
    if (!deps.memoryPools.managedDsh) {
      const deployed = deps.memoryPools.deployment?.connection;
      el('deployment-token-help').textContent = deployed && deployed.token !== value('localToken')
        ? '新令牌待应用。重启并应用服务配置后，请同步更新已配对的 Agent。'
        : '接入本机服务时使用此令牌。更换后需要同步更新已配对的 Agent。';
    }
    el('agent-target-mode').textContent = custom ? '连接其他服务' : '使用本机部署';
    el('agent-target-url').textContent = target.serviceUrl || '待填写有效地址';
    el('agent-connection-help').textContent = custom ? '填写目标服务提供的地址和令牌。保存后下次打开也会使用此连接。'
      : '跟随「服务与存储」的本机部署。地址和令牌在部署卡片中管理。';
    const differences = [];
    if (installedDsh && !sameConnection(target, installedDsh)) {
      if (target.serviceUrl !== installedDsh.serviceUrl.replace(/\/+$/, '')) differences.push('地址');
      if (target.token !== installedDsh.token) differences.push('令牌');
    }
    el('dsh-connection-difference').hidden = !differences.length || !!deps.memoryPools.managedDsh;
    if (differences.length) el('dsh-connection-difference-text').textContent =
      '当前' + differences.join('和') + '与 DSH 已配对的连接不同。已配对地址为 ' + installedDsh.serviceUrl + '。';
  }

  function setConnectionEditor(open) {
    el('agent-connection-editor').hidden = !open;
    const button = el('edit-agent-connection');
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? '收起' : '更改连接';
  }

  function dshSettings(sessionIds) {
    const endpoint = agentEndpoint();
    const extraction = { enabled: checked('extraction') };
    const provider = value('extractionProvider'), model = value('extractionModel');
    if (extraction.enabled && provider && !model) throw new Error('已指定提取认证，请填写提取模型 ID。');
    if (provider.trim() && model.trim()) {
      extraction.provider = provider;
      extraction.model = model;
    }
    const config = {
      ...endpoint, sessionIds, pools: deps.memoryPools.bindings('dsh'),
      captureTurns: checked('captureTurns'), allowHistoryRead: checked('allowHistoryRead'), extraction,
    };
    if (typeof deps.memoryPools.windowsSystemCa === 'boolean') config.windowsSystemCa = checked('windowsSystemCa');
    else if (typeof installedDsh?.windowsSystemCa === 'boolean') config.windowsSystemCa = installedDsh.windowsSystemCa;
    const timeout = deps.settings.dshRecallTimeoutOverride ?? (installedDsh ? installedDsh.recallTimeoutMs : deps.settings.recallTiming.contextMs);
    if (timeout != null) config.recallTimeoutMs = timeout;
    if (installedDsh?.sessionContexts && installedDsh.token === config.token
        && installedDsh.serviceUrl.replace(/\/+$/, '') === config.serviceUrl) {
      const selected = new Set(sessionIds);
      config.sessionContexts = Object.fromEntries(Object.entries(installedDsh.sessionContexts).filter(([id]) => selected.has(id)));
    }
    return config;
  }

  function restoreConnection(config) {
    if (Array.isArray(config.sessionIds)) {
      installedDsh = config;
      field('captureTurns').checked = config.captureTurns === true;
      field('allowHistoryRead').checked = config.allowHistoryRead === true;
      field('extraction').checked = config.extraction?.enabled !== false;
      const route = config.extraction?.provider;
      const model = config.extraction?.model;
      if (typeof route === 'string' && route.trim() && typeof model === 'string' && model.trim()) {
        setExtractionProvider(route);
        field('extractionModel').value = model;
      }
    }
  }

  function agentConnectionChanged() {
    deps.backup.useDraftConnection();
    deps.memoryPools.invalidateSessionCatalog();
    if (!el('dsh').hidden) void deps.layerOverview.refresh();
  }
  el('edit-agent-connection').addEventListener('click', () => {
    setConnectionEditor(el('agent-connection-editor').hidden);
  });
  field('serviceUrl').addEventListener('input', () => {
    const address = value('serviceUrl').replace(/\/+$/, '');
    if (address !== customTokenAddress) field('token').value = '';
    customTokenAddress = address;
  });
  for (const name of ['connectionMode', 'serviceUrl', 'token']) field(name).addEventListener('input', agentConnectionChanged);
  for (const name of ['port', 'localToken']) field(name).addEventListener('input', () => {
    if (value('connectionMode') === 'local' && !deps.memoryPools.deployment?.connection) agentConnectionChanged();
  });

  for (const [id, name] of [['copy-token', 'localToken'], ['copy-agent-token', 'token']]) {
    const button = el(id), status = el(id + '-status'), title = button.title;
    let feedback;
    button.addEventListener('click', async () => {
      clearTimeout(feedback);
      status.textContent = '';
      button.disabled = true;
      try {
        const current = validToken(value(name));
        if (nativeHost) await nativeHost.postMessage({ action: 'copy-token', token: current });
        else await navigator.clipboard.writeText(current);
        button.dataset.copyState = 'done';
        status.textContent = button.title = '已复制令牌';
      } catch {
        button.dataset.copyState = 'failed';
        status.textContent = button.title = '复制失败，请重试';
      } finally {
        button.disabled = false;
        feedback = setTimeout(() => {
          delete button.dataset.copyState;
          button.title = title;
          status.textContent = '';
        }, 2500);
      }
    });
  }
  el('restore-paired-connection').addEventListener('click', () => {
    if (!installedDsh || deps.memoryPools.managedDsh) return;
    const local = sameConnection(installedDsh, localAgentConnection());
    field('connectionMode').value = local ? 'local' : 'custom';
    if (!local) {
      field('serviceUrl').value = installedDsh.serviceUrl;
      field('token').value = installedDsh.token;
      customTokenAddress = value('serviceUrl').replace(/\/+$/, '');
    }
    field('connectionMode').dispatchEvent(new Event('input', { bubbles: true }));
    report('save-dsh-status', '已填入 DSH 的配对地址和令牌。保存后下次打开也会使用此连接。');
  });
  el('new-token').addEventListener('click', () => {
    newToken();
    field('localToken').dispatchEvent(new Event('input', { bubbles: true }));
  });

  return {
    restoreConnection,
    get installedDsh() { return installedDsh; },
    set installedDsh(next) { installedDsh = next; },
    sessions, setExtractionProvider, localAgentConnection,
    get customTokenAddress() { return customTokenAddress; },
    set customTokenAddress(next) { customTokenAddress = next; },
    agentConnection, agentEndpoint,
    refreshAgentConnection, setConnectionEditor, dshSettings, agentConnectionChanged,
  };
};
