window.createSetupModelStatus = function (core, deps) {
  const { form, value, checked, usesVectorRecall, el, nativeHost, statusLabels, report, displayStatusLight } = core;

  let applyingEmbedding = false;
  let requestedRebuild, rebuildStartedAt;

  let modelStatusVisible = false;
  let modelStatusPending = false;
  let modelStatusTimer;
  let modelSettings = {};
  let embeddingReading;

  let savedEmbeddingReference;
  let rerankingReading;

  const modelLights = {
    embedding: el('embed-service-light'), reranking: el('rerank-service-light'),
  };

  function embeddingModelLabel(id = '') {
    // Keep provider/model IDs intact. Only shorten filesystem paths for display.
    return /^(?:[A-Za-z]:|~)?[/\\]/.test(id) ? id.split(/[/\\]/).pop() : id;
  }

  function embeddingChangeWarning() {
    const vectorDraft = usesVectorRecall();
    const saved = deps.memoryPools.state.preferences?.models;
    const sameSelection = saved && saved.embedModel === deps.models.embeddingPicker.preferred
      && (saved.embedUrl || deps.models.modelDefault('embedUrl')) === deps.models.effectiveAddress('embedUrl');
    const selected = value('embedModel') || (sameSelection ? saved.embedModel : '');
    const selectedDimensions = Number(value('dimensions') || (sameSelection && selected === saved.embedModel ? saved.dimensions : 0));
    const fallback = deps.memoryPools.deployedEmbedding ?? savedEmbeddingReference;
    const pools = deps.overview.poolIndexReadings ?? (fallback ? [{ embedding: { indexed: fallback } }] : []);
    const groups = new Map();
    let needsApply = false;
    for (const { name, embedding, pending, archivePending } of pools) {
      const { indexed, configured, rebuilding, observedDimensions } = embedding;
      function warn(state, title, detail, apply = false) {
        const key = JSON.stringify([state, title, detail, indexed?.model, configured?.model]);
        if (!groups.has(key)) groups.set(key, { state, title, detail, pools: [] });
        if (name) groups.get(key).pools.push(name);
        if (apply) needsApply = true;
      }
      if (deps.models.validDimensions(observedDimensions) && configured && observedDimensions !== configured.dimensions) {
        warn('fault', '服务输出维度不匹配', `配置为 ${configured.dimensions} 维，实测 ${observedDimensions} 维。请先复测维度。`, true);
        continue;
      }
      const fingerprint = embedding.fingerprint;
      const sameShape = selected === configured?.model && selectedDimensions === configured?.dimensions;
      const localChanged = vectorDraft && sameShape && deps.models.embeddingPicker.source === 'local' && deps.models.embeddingPicker.local.sha256
        && fingerprint?.sha256 && fingerprint.sha256 !== deps.models.embeddingPicker.local.sha256;
      if (fingerprint?.state === 'changed' || localChanged) {
        const local = localChanged || fingerprint.method === 'gguf-sha256';
        warn('warning', local ? '同名 GGUF 已变化' : '同名模型输出已变化',
          local ? 'GGUF 文件的 SHA-256 与索引基线不同。' : '固定文本连续两次检测到向量偏移。', true);
        continue;
      }
      if (!indexed) continue;
      if (!vectorDraft && !configured) continue;
      const model = (vectorDraft && selected) || configured?.model;
      const dimensions = (vectorDraft && selectedDimensions) || (model === configured?.model ? configured?.dimensions : null);
      const dimChanged = deps.models.validDimensions(dimensions) && deps.models.validDimensions(indexed.dimensions) && dimensions !== indexed.dimensions;
      const modelChanged = model && indexed.model && model !== indexed.model;
      const oldName = embeddingModelLabel(indexed.model);
      const newName = embeddingModelLabel(model);
      const before = [oldName, indexed.dimensions && `${indexed.dimensions} 维`].filter(Boolean).join(' · ') || '旧索引';
      const after = [newName, dimensions ? `${dimensions} 维` : '维度待检测'].filter(Boolean).join(' · ');
      const applied = configured && model === configured.model && (!dimensions || dimensions === configured.dimensions);
      if (applied && rebuilding) {
        const state = dimChanged || (indexed.dimensions && indexed.dimensions !== configured?.dimensions) ? 'fault' : 'warning';
        warn(state, '向量索引重建中', `「${before}」→「${newName} · ${configured.dimensions} 维」，每池待处理记忆 ${pending} 条、原文 ${archivePending} 页。`);
      } else if (applied && (dimChanged || modelChanged)) {
        warn(dimChanged ? 'fault' : 'warning', '向量索引待重建', `已加载「${after}」，旧索引为「${before}」。若长时间未开始，请检查 Qdrant 连接。`);
      } else if (dimChanged || modelChanged) {
        let change = `旧索引「${before}」 → 所选「${after}」。`;
        if (!dimChanged && deps.models.validDimensions(dimensions) && dimensions === indexed.dimensions) {
          const sameFileLabel = oldName.replace(/\.gguf$/i, '') === newName.replace(/\.gguf$/i, '');
          change = (sameFileLabel ? `已选 ${newName}` : `${oldName} → ${newName}`) + `（仍为 ${dimensions} 维）。`;
        }
        warn(dimChanged ? 'fault' : 'warning', dimChanged ? '维度变化 · 需重建' : '模型标识变化 · 需重建', change, true);
      } else if (!indexed.model && !indexed.dimensions && model) {
        warn('warning', '旧索引待核对', '旧索引缺少模型信息，应用配置后将核对并按需重建。');
      }
    }
    if (!groups.size) return null;
    const warnings = [...groups.values()];
    const first = warnings.find(item => item.state === 'fault') ?? warnings[0];
    const lines = warnings.map(item => (item.pools.join('、') || '已保存的配置') + ' · ' + item.detail);
    if (!deps.overview.poolIndexReadings) lines.push('当前索引状态待读取。');
    lines.push((needsApply ? applyEmbeddingHelp() : '') + '重建期间可用关键词查找。');
    return { state: first.state, title: first.title, detail: lines.join('\n') };
  }

  function draftEmbeddingStatus() {
    if (!usesVectorRecall()) return { state: 'off', detail: '仅关键词召回无需嵌入。' };
    const picker = deps.models.embeddingPicker.connection, failure = picker?.dimensionError;
    if (failure && failure.id === value('embedModel')) return { state: 'fault', detail: '所选模型未通过嵌入测试。' + failure.text };
    if (picker?.failed) return { state: 'fault', detail: picker.message };
    if (picker?.pending || picker?.dimensionTest) return { state: 'starting', detail: '正在检测嵌入模型。' };
    if (embeddingReading?.state === 'fault') return embeddingReading;
    if (picker?.testedDimensions.has(value('embedModel'))) return { state: 'ready', detail: '嵌入请求成功。' };
    return { state: 'starting', detail: '等待读取模型并验证实际嵌入输出。' };
  }

  let draftEndpoint = '', draftEndpointId = '';
  function refreshEndpointIdentity() {
    let base = '';
    try { base = usesVectorRecall() ? deps.service.serviceAddress('embedUrl') : ''; } catch { /* Incomplete draft URL. */ }
    if (base === draftEndpoint) return;
    draftEndpoint = base;
    draftEndpointId = '';
    if (base && globalThis.crypto?.subtle) {
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(base)).then(bytes => {
        if (draftEndpoint !== base) return;
        draftEndpointId = [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        displayOverviewModelStatus();
      });
    }
  }

  function applyEmbeddingHelp() {
    if (nativeHost || deps.memoryPools.canRestartEmbedding) return '点击「重启服务并重建索引」更新本部署全部记忆池。';
    return '请导出服务配置，按原部署方式重启记忆服务。';
  }

  function liveEmbeddingStatus(live) {
    if (!live) return { state: 'off', detail: '等待读取记忆服务的运行状态。' };
    if (!live.embedding.configured) return { state: 'off', detail: '当前运行的服务仅使用关键词。' };
    const fp = live.embedding.fingerprint?.state;
    if (live.state === 'degraded' || ['unavailable', 'unstable'].includes(fp)) {
      return { state: 'fault', detail: '运行中的向量召回暂不可用，当前使用关键词。' };
    }
    if (fp === 'changed') return { state: 'warning', detail: '已暂停使用旧向量，等待确认模型。' };
    if (live.state !== 'ready' || fp === 'unchecked' || live.pending) return { state: 'starting', detail: '运行中的向量索引正在准备。' };
    return { state: 'ready', detail: '运行中的嵌入模型和向量索引已就绪。' };
  }

  function managedEmbeddingDeployment() {
    return (nativeHost || deps.memoryPools.canRestartEmbedding) ? deps.memoryPools.deployment?.connection : undefined;
  }

  function displayOverviewModelStatus() {
    const reports = deps.overview.poolIndexReadings?.map(row => row.embedding.fingerprint).filter(Boolean) || [];
    const fingerprint = reports.find(row => row.state === 'changed')
      ?? reports.find(row => row.state === 'unstable' || row.state === 'unavailable') ?? reports[0];
    const note = el('embed-fingerprint-status');
    note.hidden = !fingerprint;
    if (!note.hidden) {
      const method = fingerprint.method === 'gguf-sha256' ? 'GGUF SHA-256' : '固定文本向量';
      const result = { unchecked: '等待检测', matched: '已建立基线并通过检测', changed: '已确认变化',
        unstable: '两轮结果不一致，等待复测', unavailable: '暂时无法完成检测，稍后重试' };
      note.textContent = '运行中记忆库 · ' + method + ' · ' + result[fingerprint.state];
    }
    const warning = embeddingChangeWarning();
    const box = el('embed-index-warning');
    box.hidden = !warning;
    refreshEndpointIdentity();
    const live = deps.overview.poolIndexReadings?.find(row => row.name === deps.memoryPools.state.activePool) ?? deps.overview.poolIndexReadings?.[0];
    const active = live?.embedding.configured;
    const runtime = liveEmbeddingStatus(live);
    const draft = draftEmbeddingStatus();
    const pending = live && (usesVectorRecall() !== Boolean(active) || (usesVectorRecall() && active && (
      value('embedModel') && value('embedModel') !== active.model ||
      value('dimensions') && Number(value('dimensions')) !== active.dimensions ||
      draftEndpointId && live.recall?.embeddingEndpointId && draftEndpointId !== live.recall.embeddingEndpointId)));
    const activeName = active ? active.model + ' · ' + active.dimensions + ' 维' : live ? '仅关键词' : '运行状态未知';
    const action = el('restart-embedding');
    action.hidden = !usesVectorRecall() || !(nativeHost || deps.memoryPools.canRestartEmbedding);
    const rebuilding = deps.overview.poolIndexReadings?.some(row => row.embedding.rebuilding);
    const highlightRebuild = !action.hidden && !rebuilding && Boolean(warning || pending);
    action.classList.toggle('primary', highlightRebuild);
    el('models').querySelector('[data-role="embed"] [data-save-pane]').classList.toggle('primary', !highlightRebuild);
    const deployment = managedEmbeddingDeployment();
    const help = el('embed-rebuild-help');
    help.hidden = action.hidden;
    if (!action.hidden) help.textContent = deployment
      ? '重建目标 ' + deployment.serviceUrl + (warning ? '。' : '。操作将更新本部署全部记忆池，期间可用关键词查找。')
      : '请先在「服务与存储」保存并启动目标部署，然后返回此处重建。';
    action.disabled = !deployment || applyingEmbedding || deps.settings.savingPane || el('start-service').disabled || !value('embedModel') ||
      (!pending && rebuilding && deps.overview.poolIndexReadings.every(row => row.embedding.fingerprint?.state !== 'changed'));
    if (!applyingEmbedding && requestedRebuild && deps.overview.poolIndexReadings?.length &&
        deps.overview.poolIndexReadings.every(row => row.embedding.rebuildId === requestedRebuild)) {
      const warm = deps.overview.poolIndexReadings.reduce((sum, row) => sum + row.pending, 0);
      const cold = deps.overview.poolIndexReadings.reduce((sum, row) => sum + row.archivePending, 0);
      const done = deps.overview.poolIndexReadings.every(row => row.state === 'ready' && row.archiveState === 'ready' &&
        row.embedding.fingerprint?.state === 'matched' && !row.embedding.rebuilding) && !warm && !cold;
      const failed = deps.overview.poolIndexReadings.some(row => row.state === 'degraded' || row.archiveState === 'degraded');
      rebuildFeedback(done ? '重建完成，' + deps.overview.poolIndexReadings.length + ' 个记忆池已就绪。' :
        (failed ? '索引暂不可用，请检查嵌入服务和 Qdrant。' : '正在核对并重建索引。') + '待处理记忆 ' + warm + ' 条、冷档 ' + cold + ' 页。', failed);
      if (done) requestedRebuild = undefined;
    } else if (!applyingEmbedding && requestedRebuild && deps.overview.poolIndexReadings?.length &&
        Date.now() - rebuildStartedAt > 15000 && deps.overview.poolIndexReadings.every(row => !row.embedding.rebuildId)) {
      requestedRebuild = undefined;
      rebuildFeedback('服务已重启。当前服务未返回本次重建标记，请核对「概览」的索引状态，并使用随包的记忆服务查看进度。');
    }
    const summary = el('summary-embed');
    const reading = warning ?? (pending ? { state: 'warning', detail: '嵌入设置待应用。' + applyEmbeddingHelp() } : runtime);
    summary.textContent = warning?.title ?? (pending ? '待应用 · 当前' + activeName : activeName);
    summary.dataset.state = reading.state;
    const mode = !live ? '运行状态未知' : !active ? '仅关键词' :
      ['fault', 'warning'].includes(runtime.state) ? '关键词回退' : runtime.state === 'starting' ? '向量索引准备中' : '关键词 + 向量';
    const ranker = live?.recall?.reranker;
    el('summary-recall').textContent = mode + (ranker ? ' · ' + (ranker.protocol === 'chat' ? 'API 判别' : '重排') : '');
    if (pending && !warning) {
      note.hidden = false;
      note.textContent = '当前运行' + activeName + '。设置待应用。' + applyEmbeddingHelp();
    }
    if (warning) {
      box.dataset.state = warning.state;
      const title = box.querySelector('strong');
      if (title.textContent !== warning.title) title.textContent = warning.title;
      const detail = box.querySelector('p');
      if (detail.textContent !== warning.detail) detail.textContent = warning.detail;
    }
    displayStatusLight(el('overview-embed-light'), reading);
    displayStatusLight(modelLights.embedding, draft.state === 'fault' ? draft : warning ?? draft);
    if (usesVectorRecall() && deps.models.embeddingPicker.source === 'external') report('embed-detection', draft.detail, draft.state === 'fault');
    displayStatusLight(el('overview-recall-light'), live && !active ? { state: 'ready', detail: '关键词召回已启用。' } : runtime);
    for (const row of el('overview-status').querySelectorAll('.overview-row')) {
      row.title = row.querySelector('.row-value').textContent + ' · ' + row.querySelector('.status-light').title;
    }
  }

  function rebuildFeedback(message, failed = false) {
    el('embed-rebuild-status').hidden = false;
    report('embed-rebuild-status', message, failed);
  }

  async function applyEmbedding() {
    if (el('restart-embedding').disabled || applyingEmbedding) return;
    applyingEmbedding = true;
    requestedRebuild = undefined;
    deps.service.setServiceButtonsBusy(true);
    const saveButtons = [...form.querySelectorAll('[data-save-pane=models]')];
    for (const button of saveButtons) button.disabled = true;
    el('restart-embedding').disabled = true;
    let restarted = false;
    try {
      const deployment = managedEmbeddingDeployment();
      if (!deployment) throw Error('请先在「服务与存储」保存并启动目标部署。');
      const connection = deps.models.embeddingPicker.connection, model = value('embedModel');
      if (!model || !connection?.models?.has(model)) throw Error('请先读取并选择嵌入模型。');
      rebuildFeedback('正在用所选模型生成测试向量…');
      const dimensions = await deps.models.testEmbedding(connection, model);
      if (connection !== deps.models.embeddingPicker.connection || model !== value('embedModel') || !usesVectorRecall())
        throw Error('检测期间模型选择已改变，请重试。');
      connection.testedDimensions.set(model, dimensions);
      deps.models.updateDimensionDisplay();
      const snapshot = deps.settings.settingsSnapshot('models');
      if (deployment !== managedEmbeddingDeployment()) throw Error('所选部署已变化，请核对重建目标后重试。');
      const request = { ...deployment, mode: value('runtime'), embedding: { url: connection.base, model,
        key: connection.key || '', dimensions, sha256: deps.models.embeddingPicker.source === 'local' ? deps.models.embeddingPicker.local.sha256 || '' : '' } };
      rebuildFeedback('正在重启记忆服务，随后重建所有记忆池的向量索引…');
      const result = await deps.memoryPools.request('restart-embedding', request);
      if (result.cancelled) { rebuildFeedback('已取消。'); return; }
      if (result.error) throw Error(result.error);
      restarted = true;
      requestedRebuild = result.rebuildId;
      rebuildStartedAt = Date.now();
      await deps.memoryPools.save(state => {
        const models = state.preferences?.models ?? {};
        const fields = ['recallMode','embedUrl','embedKey','embedModel','dimensions','embeddingReference'];
        const changes = Object.fromEntries(fields.filter(name => snapshot[name] !== undefined).map(name => [name, snapshot[name]]));
        state.preferences = { ...state.preferences, models: { ...models, ...changes,
          connections: { ...models.connections, embed: snapshot.connections.embed } } };
      }, false);
      rebuildFeedback('服务已重启，正在等待各记忆池报告索引进度。');
    } catch (error) {
      rebuildFeedback((restarted ? '服务已应用，控制台设置保存失败。' : '') + error.message, true);
      if (restarted) requestedRebuild = undefined;
    } finally {
      applyingEmbedding = false;
      deps.service.setServiceButtonsBusy(false);
      for (const button of saveButtons) button.disabled = false;
      deps.refresh();
      void deps.overview.refreshOverviewStatus();
    }
  }
  el('restart-embedding').addEventListener('click', applyEmbedding);

  async function probeModel(settings, readHealth) {
    if (!settings) return { state: 'off' };
    const { key, id, configured, tested } = settings;
    try {
      const base = configured ? settings.base : deps.models.localModelBase(settings.base);
      if (!base) {
        return { state: 'off', detail: '此卡片检测本机服务。' };
      }
      const { code, body } = await deps.models.readModelEndpoint({ base, key, configured });
      const loading = { state: 'starting', detail: '模型正在加载。' };
      if (code === 503 && deps.models.modelLoading(body)) return loading;
      if (code === 404 && tested) return { state: 'ready', detail: '最近一次测试嵌入成功。' };
      if (code < 200 || code >= 300) return { state: 'fault', detail: deps.models.modelResponseError(code) };
      if (!Array.isArray(body?.data)) return { state: 'fault', detail: '模型服务返回了无法识别的列表。' };
      if (!id) return { state: 'fault', detail: '尚未识别到模型，请点击「读取模型」。' };
      const selected = body.data.find(model => model?.id === id);
      if (!selected) return { state: 'fault', detail: '模型服务中找不到所选模型。' };
      const state = selected.status?.value;
      if (selected.status?.failed || ['unloaded', 'incomplete'].includes(state)) {
        return { state: 'fault', detail: '所选模型尚未载入或载入失败。' };
      }
      if (['loading', 'downloading'].includes(state)) return loading;
      if (selected.meta === null && !state) {
        const health = await readHealth(base, key, configured);
        if (health.code === 503 && deps.models.modelLoading(health.body)) return loading;
        if (health.code < 200 || health.code >= 300) {
          return { state: 'fault', detail: deps.models.modelResponseError(health.code) };
        }
      }
      const actual = selected.meta?.n_embd;
      return { state: 'ready', detail: '所选模型可用。', dimensions: actual };
    } catch {
      return { state: 'fault', detail: '模型服务地址无效、无法连接或返回无效数据。' };
    }
  }

  function updateModelSettings() {
    const embedConnection = deps.models.embeddingPicker.connection;
    const rankConnection = deps.models.rerankingPicker.connection;
    const embedId = value('embedModel');
    const embed = { base: embedConnection?.base || deps.models.effectiveAddress('embedUrl'), key: value('embedKey'), id: embedId,
      configured: Boolean(embedConnection?.base), dimensions: Number(value('dimensions')),
      tested: embedConnection?.testedDimensions.has(embedId) ?? false };
    const rerank = { base: rankConnection?.base || deps.models.effectiveAddress('rerankUrl'), key: value('rerankKey'),
      id: value('rerankModel'), configured: Boolean(rankConnection?.base) };
    const embedding = usesVectorRecall() && embed.base;
    const reranking = checked('reranking') && !deps.models.hostRerank() && rerank.base;
    const next = {
      embedding: embedding ? embed : null,
      reranking: reranking ? rerank : null,

    };
    const changed = Object.keys(next).filter(name => JSON.stringify(next[name]) !== JSON.stringify(modelSettings[name]));
    if (!changed.length) return;
    modelSettings = next;
    if (changed.includes('embedding')) embeddingReading = undefined;
    if (changed.includes('reranking')) rerankingReading = undefined;
    for (const name of changed) displayStatusLight(modelLights[name], { state: 'off' });
    clearTimeout(modelStatusTimer);
    if (modelStatusInView() && !modelStatusPending) modelStatusTimer = setTimeout(refreshModelStatus, 250);
  }

  const modelStatusInView = () => (modelStatusVisible || deps.overview.statusVisible) && !document.hidden;

  async function refreshModelStatus() {
    await deps.modelPreferencesReady;
    clearTimeout(modelStatusTimer);
    if (!modelStatusInView() || modelStatusPending) return;
    modelStatusPending = true;
    const settings = modelSettings;
    const healthChecks = new Map();
    const readHealth = (base, key, configured = false) => {
      const id = JSON.stringify([base, key]);
      if (!healthChecks.has(id)) healthChecks.set(id, deps.models.readModelEndpoint({ base, key, health: true, configured }));
      return healthChecks.get(id);
    };
    try {
      await Promise.all(Object.entries(settings).map(async ([name, config]) => {
        const reading = await probeModel(config, readHealth);
        if (settings !== modelSettings) return;
        displayStatusLight(modelLights[name], reading);
        const picker = name === 'embedding' ? deps.models.embeddingPicker : deps.models.rerankingPicker;
        if (picker.source === 'external' && !picker.connection?.failed && !picker.connection?.pending) {
          report(picker.prefix + '-detection', reading.detail || statusLabels[reading.state], reading.state === 'fault');
        }
        if (name === 'embedding') {
          embeddingReading = reading;
          const connection = deps.models.embeddingPicker.connection;
          if (deps.models.validDimensions(reading.dimensions) && connection?.models?.has(config.id)
              && connection.models.get(config.id) !== reading.dimensions) {
            connection.models.set(config.id, reading.dimensions);
            void deps.models.testSelectedEmbedding();
          }
        } else if (name === 'reranking') {
          rerankingReading = reading;
        }
        displayOverviewModelStatus();
      }));
    } finally {
      modelStatusPending = false;
      if (modelStatusInView()) {
        modelStatusTimer = setTimeout(refreshModelStatus, settings === modelSettings ? 4000 : 250);
      }
    }
  }

  async function recheckEmbeddingIdentity() {
    try {
      const deployment = managedEmbeddingDeployment();
      if ((nativeHost || deps.memoryPools.canRestartEmbedding) && !deployment) {
        report('embed-detection', '请在「服务与存储」选择部署后复核记忆库的嵌入指纹。');
        return;
      }
      const target = deployment ? { dshConfig: deployment } : deps.memoryPools.connection();
      await deps.memoryPools.request('memory', { ...target, operation: 'checkEmbedding', args: {} });
      await deps.overview.refreshOverviewStatus();
    } catch {
      report('embed-detection', '无法复核运行中记忆库的嵌入指纹，请检查记忆服务连接和版本。', true);
    }
  }

  if (nativeHost || location.protocol !== 'file:') {
    const modelObserver = new IntersectionObserver(([entry]) => {
      modelStatusVisible = entry.isIntersecting;
      void deps.overview.refreshOverviewStatus();
      void refreshModelStatus();
    });
    modelObserver.observe(el('models'));
    document.addEventListener('visibilitychange', refreshModelStatus);
  }

  return {
    get modelStatusVisible() { return modelStatusVisible; },
    get embeddingReading() { return embeddingReading; },
    get savedEmbeddingReference() { return savedEmbeddingReference; },
    set savedEmbeddingReference(next) { savedEmbeddingReference = next; },
    get rerankingReading() { return rerankingReading; },
    draftEmbeddingStatus,
    managedEmbeddingDeployment, displayOverviewModelStatus, updateModelSettings, refreshModelStatus,
    recheckEmbeddingIdentity,
  };
};
