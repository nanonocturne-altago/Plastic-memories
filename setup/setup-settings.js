window.createSetupSettings = function (core, deps) {
  const { form, field, value, checked, usesVectorRecall, el, nativeHost, localModelHosts, report, localServiceUrl, sameConnection } = core;

  const defaultTiming = { vectorMs: 2500, rerankMs: 8000, contextMs: 12000 };

  let recallTiming = defaultTiming;
  let dshRecallTimeoutOverride;

  const paneFields = {
    service: ['runtime', 'port', 'localToken', 'qdrantUrl', 'qdrantKey'],
    models: ['recallMode', 'dimensions', 'embedUrl', 'embedKey', 'reranking', 'rerankAuth', 'rerankProtocol', 'rerankUrl', 'rerankKey', 'shortQueries'],
    dsh: ['connectionMode', 'serviceUrl', 'token', 'captureTurns', 'allowHistoryRead', 'extraction', 'extractionProvider', 'extractionModel'],
  };
  let savingPane = false;

  function settingsSnapshot(pane) {
    const settings = Object.fromEntries(paneFields[pane].map(name => [name,
      ['reranking', 'captureTurns', 'allowHistoryRead', 'extraction', 'shortQueries'].includes(name) ? checked(name) : value(name)]));
    if (pane === 'service') {
      if (settings.localToken === deps.memoryPools.deployment?.connection?.token) delete settings.localToken;
      settings.qdrantUrl = deps.service.qdrantInputAddress();
      const windowsSystemCa = typeof deps.memoryPools.windowsSystemCa === 'boolean' ? checked('windowsSystemCa')
        : deps.memoryPools.state.preferences?.service?.windowsSystemCa;
      if (typeof windowsSystemCa === 'boolean') settings.windowsSystemCa = windowsSystemCa;
    }
    if (pane === 'models') {
      const indexed = deps.overview.poolIndexReadings?.find(pool => pool.embedding.indexed?.model)?.embedding.indexed;
      const reference = indexed ?? deps.memoryPools.deployedEmbedding ?? deps.modelStatus.savedEmbeddingReference;
      if (reference) settings.embeddingReference = reference;
      settings.connections = {};
      for (const picker of deps.models.modelPickers) {
        settings[picker.model] = value(picker.model) || picker.preferred || '';
        settings.connections[picker.prefix] = { source: picker.source, local: { ...picker.local },
          external: picker.source === 'external' ? deps.models.externalConnection(picker) : { ...picker.external } };
      }
      settings.confirmedRerankProvider = deps.models.confirmedRerankProvider;
      settings.recallTiming = recallTiming;
      if (dshRecallTimeoutOverride !== undefined) settings.dshRecallTimeoutMs = dshRecallTimeoutOverride;
    }
    return settings;
  }

  function restorePaneSettings() {
    const preferences = structuredClone(deps.memoryPools.state.preferences ?? {});
    const deployment = deps.memoryPools.deployment;
    if (deployment?.connection) {
      preferences.service = { port: deployment.port, qdrantUrl: deployment.qdrantUrl, ...preferences.service };
      deps.service.runningMemoryPort = Number(deployment.port);
      if (deployment.managed) {
        preferences.service.port = deployment.port;
        preferences.service.runtime = 'node';
        field('runtime').disabled = true;
        field('port').readOnly = true;
        el('select-deployment-row').hidden = true;
        el('service-port-help').textContent = '当前试用服务使用固定的本机端口。';
        el('service-runtime-help').textContent = '当前试用服务由本机 Node.js 托管。';
      }
    }
    field('shortQueries').checked = preferences.models?.shortQueries ?? deps.memoryPools.deployedShortQueries ?? false;
    el('windows-system-ca-row').hidden = typeof deps.memoryPools.windowsSystemCa !== 'boolean';
    field('windowsSystemCa').checked = preferences.service?.windowsSystemCa ?? deps.memoryPools.windowsSystemCa ?? false;
    if (deps.memoryPools.embeddingDefaults) {
      // Actual user-saved model settings always include an address or source.
      preferences.models = { ...preferences.models, ...deps.memoryPools.embeddingDefaults, recallMode: 'hybrid' };
    }
    if (deployment?.qdrantUrl) (preferences.service ??= {}).qdrantUrl ??= deployment.qdrantUrl;
    for (const [role, actual] of Object.entries(deployment?.modelConnections ?? {})) {
      if (!actual.url) continue;
      const models = preferences.models ??= {};
      models[role + 'Url'] ??= actual.url;
    }
    // Explicit edits in this running console outrank the last applied settings.
    deps.memoryPools.restoreDraftCredentials(preferences);
    for (const [pane, names] of Object.entries(paneFields)) {
      for (const name of names) {
        const saved = preferences[pane]?.[name];
        if (typeof saved === 'boolean' && field(name).type === 'checkbox') field(name).checked = saved;
        if (typeof saved === 'string' && field(name).type !== 'checkbox') {
          if (name === 'qdrantUrl') deps.service.restoreQdrantAddress(saved);
          else if (name === 'extractionProvider') deps.agent.setExtractionProvider(saved);
          else field(name).value = saved;
        }
      }
    }
    const savedDsh = preferences.dsh;
    // Older consoles stored one token on the Agent page, even for an implicit local route.
    const legacyRoute = savedDsh && !savedDsh.connectionMode && ('token' in savedDsh || 'serviceUrl' in savedDsh);
    const legacyLocal = legacyRoute && !savedDsh.serviceUrl;
    if (!preferences.service?.localToken && (deployment?.connection?.token || (legacyLocal && savedDsh.token))) {
      field('localToken').value = deployment?.connection?.token || savedDsh.token;
    }
    if (legacyLocal && !deployment?.connection && !preferences.service?.port && deps.agent.installedDsh?.serviceUrl) {
      const paired = new URL(deps.agent.installedDsh.serviceUrl);
      if (paired.protocol === 'http:' && localModelHosts.has(paired.hostname) && paired.pathname === '/') field('port').value = paired.port || '80';
    }
    const local = deps.agent.localAgentConnection();
    if (deps.memoryPools.managedDsh || !['local', 'custom'].includes(savedDsh?.connectionMode)) {
      let route = deps.agent.installedDsh;
      let explicitAddress = false;
      if (legacyRoute && !deps.memoryPools.managedDsh) {
        explicitAddress = Boolean(savedDsh.serviceUrl);
        const serviceUrl = savedDsh.serviceUrl || localServiceUrl();
        const defaultToken = serviceUrl === local.serviceUrl ? local.token
          : serviceUrl === deps.agent.installedDsh?.serviceUrl ? deps.agent.installedDsh.token : '';
        route = { serviceUrl, token: savedDsh.token || defaultToken };
      }
      const custom = !!route && (explicitAddress || !sameConnection(route, local));
      field('connectionMode').value = custom ? 'custom' : 'local';
      field('serviceUrl').value = custom ? route.serviceUrl : '';
      field('token').value = custom ? route.token || '' : '';
    }
    if (deps.memoryPools.managedDsh) {
      field('localToken').value = deployment?.connection?.token || deps.agent.installedDsh?.token || value('localToken');
      field('localToken').readOnly = true;
      el('new-token').hidden = el('edit-agent-connection').hidden = true;
      el('deployment-token-help').textContent = '本机试用服务已配对，可复制当前令牌。';
    }
    if (preferences.models) {
      const saved = preferences.models;
      deps.models.confirmedRerankProvider = typeof saved.confirmedRerankProvider === 'string' ? saved.confirmedRerankProvider : '';
      if (!['host', 'custom'].includes(saved.rerankAuth) &&
          (saved.connections?.rerank || saved.rerankUrl || saved.rerankKey || saved.rerankProtocol)) field('rerankAuth').value = 'custom';
      deps.modelStatus.savedEmbeddingReference = saved.embeddingReference ?? (saved.recallMode === 'hybrid' && saved.embedModel
        && deps.models.validDimensions(Number(saved.dimensions)) ? { model: saved.embedModel, dimensions: Number(saved.dimensions) } : null);
      for (const picker of deps.models.modelPickers) {
        const id = preferences.models[picker.model];
        if (typeof id === 'string' && id) deps.models.preferModel(picker, id);
        const saved = preferences.models.connections?.[picker.prefix];
        if (saved && ['local', 'external'].includes(saved.source)) {
          const external = saved.external ?? {};
          for (const key of Object.keys(picker.external)) {
            if (typeof external[key] === 'string') picker.external[key] = external[key];
          }
          if (/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(saved.local?.base) && typeof saved.local.alias === 'string') {
            picker.local = { base: saved.local.base, alias: saved.local.alias,
              sha256: /^[a-f0-9]{64}$/.test(saved.local.sha256) ? saved.local.sha256 : undefined };
          }
          deps.models.applySource(picker, saved.source);
        } else {
          picker.external = deps.models.externalConnection(picker);
        }
      }
      const timing = preferences.models.recallTiming;
      if (timing && Object.keys(defaultTiming).every(key => Number.isInteger(timing[key]) && timing[key] >= 100 && timing[key] <= 25000)) {
        recallTiming = timing;
      }
      const timeout = preferences.models.dshRecallTimeoutMs;
      if (Number.isInteger(timeout) && timeout >= 100 && timeout <= 25000) dshRecallTimeoutOverride = timeout;
    }
    deps.agent.customTokenAddress = value('serviceUrl').replace(/\/+$/, '');
    if (preferences.dsh) deps.backup.useDraftConnection();
    if (preferences.memories) deps.memoryViewer.restorePreferences(preferences.memories);
    deps.refresh();
    void deps.overview.refreshOverviewStatus();
  }

  async function savePane(button) {
    if (savingPane) return;
    const pane = button.dataset.savePane;
    if (pane === 'service' && (!deps.service.validateServiceFields() || !deps.service.validateFields(['localToken']) || el('start-service').disabled)) return;
    const saveButtons = form.querySelectorAll(`[data-save-pane="${pane}"]`);
    const status = button.dataset.saveStatus ?? `save-${pane}-status`;
    if ((pane === 'dsh' && !deps.service.validateFields(deps.service.dshFields)) || (pane === 'models' && !deps.service.validateFields(['embedUrl', 'rerankUrl']))) {
      report(status, '尚未保存，请修正标出的字段。', true);
      return;
    }
    savingPane = true;
    for (const saveButton of saveButtons) {
      saveButton.disabled = true;
      if (saveButton !== button) report(saveButton.dataset.saveStatus ?? `save-${pane}-status`, '');
    }
    report(status, '正在保存…');
    let saved = false;
    try {
      await deps.memoryPools.flush();
      if (pane === 'models') await deps.localLlama.save();
      const preferences = settingsSnapshot(pane);
      const agentConfig = pane === 'dsh' ? deps.agent.dshSettings(deps.agent.sessions()) : null;
      const managedConfig = deps.memoryPools.managedDsh && agentConfig;
      const state = await deps.memoryPools.save(state => {
        state.preferences = { ...state.preferences, [pane]: preferences };
        if (pane === 'dsh' && value('connectionMode') === 'local' && !deps.memoryPools.deployment?.connection && !state.preferences.service?.localToken) {
          state.preferences.service = { ...state.preferences.service, port: value('port'), localToken: value('localToken') };
        }
      }, false);
      saved = true;
      if (pane === 'models' && !deps.modelStatus.savedEmbeddingReference && deps.models.validDimensions(Number(preferences.dimensions))) {
        deps.modelStatus.savedEmbeddingReference = { model: preferences.embedModel, dimensions: Number(preferences.dimensions) };
      }
      if (managedConfig) {
        await deps.memoryPools.request('apply-managed-dsh', { config: managedConfig, revision: state.revision });
        deps.agent.installedDsh = managedConfig;
        report(status, '已保存，并更新本机测试聊天配置。');
      } else if (pane === 'dsh') report(status, '已保存。导出的 DSH 配置由聊天宿主加载。');
      else if (pane === 'models') {
        const result = deps.modelStatus.draftEmbeddingStatus();
        if (checked('reranking') && deps.models.hostRerank() && !checked('rerankTerms')) {
          report(status, '已保存草稿。导出或应用宿主判别配置前，请先确认服务条款。');
          return;
        }
        report(status, usesVectorRecall() && result.state !== 'ready'
          ? '已保存草稿。请先完成嵌入测试。' + result.detail : '已保存本页设置。' + (nativeHost ? '在「服务与存储」应用部署配置。' : '导出服务配置并重新启动记忆服务后生效。'));
      } else report(status, '已保存到控制台。启动服务时会写入部署配置。');
    } catch (error) {
      report(status, saved ? `设置已保存。测试聊天配置未应用。${error.message}` : error.message || '保存失败。', true);
    } finally {
      savingPane = false;
      for (const saveButton of saveButtons) saveButton.disabled = false;
      deps.refresh();
      void deps.overview.refreshOverviewStatus();
    }
  }

  for (const button of document.querySelectorAll('[data-save-pane]')) {
    button.addEventListener('click', () => void savePane(button));
  }

  return {
    get recallTiming() { return recallTiming; },
    get dshRecallTimeoutOverride() { return dshRecallTimeoutOverride; },
    paneFields,
    get savingPane() { return savingPane; },
    settingsSnapshot, restorePaneSettings,
  };
};
