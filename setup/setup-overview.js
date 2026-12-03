window.createSetupOverview = function (core, deps) {
  const { field, value, checked, el, nativeHost, statusLabels, displayStatusLight, sameConnection } = core;

  let resourcesVisible = false;
  let resourcesPending = false;
  let resourcesTimer;
  let statusVisible = false;
  let statusPending = false;
  let statusTimer;
  let lastStatus;
  let statusRequestKey;
  const connectionGraceMs = 15000;
  const unavailableSince = new Map();

  let poolIndexReadings;

  const overviewLights = document.querySelectorAll('#overview-status [data-light]:not(#overview-embed-light, #overview-recall-light)');

  function displayResourcePercent(id, percent) {
    const reading = el(id);
    const available = Number.isFinite(percent) && percent >= 0 && percent <= 100;
    reading.classList.toggle('unavailable', !available);
    reading.textContent = available ? `${Math.round(percent)}%` : '—';
    reading.title = available ? '' : '等待采样或系统未提供读数';
  }

  function displayResources(sample) {
    displayResourcePercent('resource-cpu', sample.cpuPercent);
    displayResourcePercent('resource-gpu', sample.gpuPercent);
    displayResourcePercent('resource-memory', sample.memoryPercent);

    const cpuModel = typeof sample.cpuModel === 'string' ? sample.cpuModel.trim() : '';
    el('resource-cpu-model').textContent = cpuModel || '—';
    const gib = 1024 ** 3;
    const memory = sample.memoryTotal;
    el('resource-memory-total').textContent = Number.isSafeInteger(memory) && memory > 0
      ? `${Number((memory / gib).toFixed(1))} GiB` : '—';

    const used = sample.gpuMemoryUsed;
    const total = sample.gpuMemoryTotal;
    const hasUsed = Number.isSafeInteger(used) && used >= 0;
    const hasTotal = Number.isSafeInteger(total) && total > 0;
    const unit = Math.max(hasUsed ? used : 0, hasTotal ? total : 0) >= gib ? gib : 1024 ** 2;
    const format = bytes => (bytes / unit).toFixed(unit === gib ? 1 : 0);
    el('resource-vram').textContent = hasUsed || hasTotal
      ? `${hasUsed ? format(used) : '—'} / ${hasTotal ? format(total) : '—'} ${unit === gib ? 'GiB' : 'MiB'}`
      : '—';
    el('resource-vram-budget').hidden = !hasTotal || sample.gpuMemoryRecommended !== true;
  }

  async function refreshResources() {
    clearTimeout(resourcesTimer);
    if (!resourcesVisible || document.hidden || resourcesPending) return;
    resourcesPending = true;
    try {
      let sample;
      if (nativeHost) {
        sample = await nativeHost.postMessage({ action: 'resources' });
      } else {
        const response = await fetch('/api/resources', { signal: AbortSignal.timeout(4500) });
        if (!response.ok) throw new Error('系统资源暂不可用');
        sample = await response.json();
      }
      displayResources(sample);
    } catch {
      displayResources({});
    } finally {
      resourcesPending = false;
      if (resourcesVisible && !document.hidden) resourcesTimer = setTimeout(refreshResources, 2000);
    }
  }

  if (nativeHost || location.protocol !== 'file:') {
    const observer = new IntersectionObserver(([entry]) => {
      resourcesVisible = entry.isIntersecting;
      void refreshResources();
    });
    observer.observe(el('resource-monitor'));
    document.addEventListener('visibilitychange', refreshResources);
  }

  function overviewStatusRequest() {
    const sessionIds = deps.agent.sessions();
    const target = deps.agent.agentConnection();
    return {
      memoryPort: deps.service.runningMemoryPort ?? field('port').valueAsNumber,
      useInstalled: sameConnection(target, deps.agent.installedDsh),
      useDraft: Boolean(target.token) || sessionIds.length > 0,
      dshConfig: {
        ...target, sessionIds, pools: deps.memoryPools.bindings('dsh'),
        extraction: { enabled: checked('extraction') },
      },
    };
  }

  const heartbeatClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const errorStages = { registration: '工具注册', scope: '切换范围', recall: '召回', 'turn-copy': '保存文字副本', binding: '会话连接',
    extraction: '事实提取', 'extraction-route': '选择提取模型', 'extraction-model': '提取模型请求',
    'extraction-source-truncated': '本轮用户原句超出完整核对长度', 'extraction-write': '记忆写入', 'missing-pool': '记忆池未创建' };

  function displayRuntime({ program, indexes, lights }) {
    const data = indexes?.find(entry => entry.name === value('service-companion')) ?? indexes?.[0];
    const sessions = lights?.sessions;
    const entries = sessions?.entries ?? [];
    el('overview-runtime').hidden = !(data || program || entries.length);
    const values = el('overview-indexes');
    values.replaceChildren();
    function row(label, text, title) {
      const term = document.createElement('dt'), value = document.createElement('dd');
      term.textContent = label;
      value.textContent = text;
      if (title) value.title = title;
      values.append(term, value);
    }
    if (program?.buildId) row('聊天服务版本', `${program.version} · ${program.buildId.slice(0, 12)}`, program.buildId);
    if (data?.vector && data.archiveIndex) {
      const { vector, archiveIndex } = data;
      const states = { disabled: '关闭', starting: '初始化中', ready: '已追平', indexing: '索引中', degraded: '等待重试' };
      const warm = vector.state === 'ready' && vector.pending > 0 ? 'indexing' : vector.state;
      row('温层向量', `${data.name} · ${states[warm]} · 待索引 ${vector.pending} 条`);
      row('会话冷档向量', `${data.name} · ${states[archiveIndex.state]} · ${archiveIndex.indexed}/${archiveIndex.total} 页`);
    }
    el('overview-session-details').hidden = entries.length === 0;
    const clock = at => at && Number.isFinite(Date.parse(at)) ? heartbeatClock.format(new Date(at)) : '';
    el('overview-session-count').textContent = entries.length
      ? `DSH 在线 ${sessions.online}/${sessions.total}${sessions.lastHeartbeatAt ? ' · 最近心跳 ' + clock(sessions.lastHeartbeatAt) : ''}` : '';
    el('overview-session-list').replaceChildren(...entries.map(entry => {
      const row = document.createElement('li'), details = document.createElement('span');
      row.append(document.createTextNode(`${entry.id} · ${entry.pool} `));
      const items = [statusLabels[entry.state]];
      const extraction = { ready: '最近提取成功', starting: '提取中', pending: '等待首轮', off: '提取关闭', fault: '提取失败' };
      if (entry.extraction) items.push(extraction[entry.extraction]);
      if (entry.lastHeartbeatAt) items.push(`心跳 ${clock(entry.lastHeartbeatAt)}`);
      if (entry.lastError) items.push(`最近错误 ${errorStages[entry.lastError.stage] ?? '会话报告'} ${clock(entry.lastError.at)}`.trim());
      if (entry.lastChatInterruption) {
        const chat = entry.lastChatInterruption;
        const stages = { before_request: '模型请求准备中', awaiting_response: '等待模型回复', streaming: '接收模型回复中',
          tool_call: '工具调用阶段', after_tool: '收到工具结果后' };
        items.push(`聊天中断 · 第 ${chat.turn} 轮 / 第 ${chat.step} 步 · ${stages[chat.stage]} · ${chat.toolResults} 个工具结果 · ${chat.code} ${clock(chat.at)}`);
      }
      details.textContent = items.filter(Boolean).join(' · ');
      row.append(details);
      return row;
    }));
  }

  function bindingChangesPending(entries) {
    const selected = new Map(deps.memoryPools.bindings('dsh').flatMap(({ name, sessionIds }) => sessionIds.map(id => [id, name])));
    return selected.size !== entries.length || entries.some(entry => selected.get(entry.id) !== entry.pool);
  }

  function connectionReading(key, reading) {
    if (reading?.state !== 'fault' || !reading.retryable) {
      unavailableSince.delete(key);
      return reading;
    }
    const now = performance.now();
    const since = unavailableSince.get(key) ?? now;
    unavailableSince.set(key, since);
    return now - since < connectionGraceMs
      ? { state: 'connecting', detail: '正在连接记忆服务，稍后自动重试。' } : reading;
  }

  function displaySessionLight(light, reading, result) {
    if (light.dataset.light === 'extraction') {
      const label = reading.state === 'off' && result.extractionEnabled === false
        ? '自动提取已关闭 · 手动记忆' : reading.detail || statusLabels[reading.state];
      const pending = result.usingInstalled && typeof result.extractionEnabled === 'boolean'
        && result.extractionEnabled !== checked('extraction');
      el('summary-extract').textContent = label + (pending ? ' · 提取设置待保存' : '');
      displayStatusLight(light, { ...reading, detail: reading.detail || label });
      return;
    }

    const live = result.lights?.sessions;
    const pending = result.usingInstalled && live?.entries && bindingChangesPending(live.entries);
    let label = reading.detail || statusLabels[reading.state];
    if (live?.total) {
      const online = `在线 ${live.online}/${live.total}`;
      const prefix = result.usingInstalled ? `已配对 ${live.total} · ` : '';
      const state = { idle: ' · 等待上线', fault: ' · 有故障' }[reading.state] || '';
      label = prefix + online + state;
    }
    if (pending) label += ' · 绑定变更待应用';
    el('summary-sessions').textContent = label;
    displayStatusLight(light, { ...reading, detail: `${reading.detail || ''}${pending ? ' 当前勾选与宿主已安装的绑定不同。' : ''}`.trim() });
  }

  function displayOverviewStatus(result) {
    deps.models.updateRerankRoute(result.indexes?.[0]?.recall, true);
    if (result.lights) lastStatus = result.lights;
    else if (!result.configured) lastStatus = undefined;
    const configured = { sessions: result.sessionsConfigured, extraction: result.extractionConfigured };
    const connection = connectionReading('sessions', result);
    for (const light of overviewLights) {
      const key = light.dataset.light;
      if (key === 'memory') {
        const reading = deps.service.serviceStarting ? { state: 'starting', detail: '正在启动记忆服务。' } : connectionReading('memory', result.memory);
        displayStatusLight(light, reading ?? { state: 'off', detail: '暂时无法读取记忆服务与 Qdrant 状态。' });
        continue;
      }
      let reading = result.lights?.[key];
      if (!reading) {
        const previous = lastStatus?.[key];
        const selected = deps.agent.sessions().length > 0 && (key === 'sessions' || checked('extraction'));
        const enabled = configured[key] ?? (previous ? previous.state !== 'off' : selected);
        reading = result.configured && enabled
          ? { state: connection.state || 'fault', detail: connection.detail || '暂时无法读取运行状态。' }
          : { state: 'off', detail: key === 'sessions' ? '尚未绑定会话。' : '' };
      }
      displaySessionLight(light, reading, result);
    }
    if (Array.isArray(result.indexes)) {
      const pools = result.indexes.filter(item => item.vector?.embedding);
      poolIndexReadings = pools.length ? pools.map(({ name, vector, archiveIndex, recall }) => ({
        name, embedding: vector.embedding, state: vector.state, archiveState: archiveIndex?.state, recall, pending: vector.pending, archivePending: archiveIndex?.pending ?? 0,
      })) : undefined;
    } else poolIndexReadings = undefined;
    displayRuntime(result);
    deps.modelStatus.displayOverviewModelStatus();
  }

  async function refreshOverviewStatus() {
    clearTimeout(statusTimer);
    if (!(statusVisible || deps.modelStatus.modelStatusVisible) || document.hidden || statusPending) return;
    statusPending = true;
    const request = overviewStatusRequest();
    const deployment = deps.modelStatus.managedEmbeddingDeployment();
    const requestKey = JSON.stringify([request, deployment]);
    if (requestKey !== statusRequestKey) {
      statusRequestKey = requestKey;
      deps.models.updateRerankRoute(undefined, false);
      poolIndexReadings = undefined;
      lastStatus = undefined;
    }
    async function readChatStatus() {
      if (nativeHost) return nativeHost.postMessage({ action: 'overview-status', ...request });
      const response = await fetch('/api/overview-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
        signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) throw new Error('无法读取会话状态。');
      return response.json();
    }
    try {
      const [result, localPools] = await Promise.all([
        readChatStatus().catch(() => ({ configured: request.useDraft || Boolean(lastStatus), state: 'fault', retryable: true,
          detail: '无法读取会话状态。', memory: { state: 'fault', retryable: true, detail: '无法检测记忆服务与 Qdrant 状态。' } })),
        deployment ? deps.memoryPools.request('memory-pools', { dshConfig: deployment }).catch(() => null) : null,
      ]);
      if (requestKey === JSON.stringify([overviewStatusRequest(), deps.modelStatus.managedEmbeddingDeployment()])) {
        displayOverviewStatus(deployment ? { ...result, indexes: localPools?.pools } : result);
      }
    } finally {
      statusPending = false;
      if ((statusVisible || deps.modelStatus.modelStatusVisible) && !document.hidden) statusTimer = setTimeout(refreshOverviewStatus, 4000);
    }
  }

  if (nativeHost || location.protocol !== 'file:') {
    const observer = new IntersectionObserver(([entry]) => {
      statusVisible = entry.isIntersecting;
      if (statusVisible) void deps.models.readActiveModels();
      void refreshOverviewStatus();
      void deps.modelStatus.refreshModelStatus();
    });
    observer.observe(el('overview-status'));
    document.addEventListener('visibilitychange', refreshOverviewStatus);
  }

  return {
    get statusVisible() { return statusVisible; },
    get poolIndexReadings() { return poolIndexReadings; },
    refreshOverviewStatus,
  };
};
