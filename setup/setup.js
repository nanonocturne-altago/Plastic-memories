const form = document.getElementById('configuration');
const field = name => form.elements.namedItem(name);
const value = name => field(name).value.trim();
const checked = name => field(name).checked;
const usesVectorRecall = () => value('recallMode') === 'hybrid';
const el = id => document.getElementById(id);
const nativeHost = window.webkit?.messageHandlers?.setupHost;
const defaultTiming = { vectorMs: 2500, rerankMs: 8000, contextMs: 12000 };
const defaultQdrantAddress = 'http://127.0.0.1:16333';
const deepSeekJudgeAddress = 'https://api.deepseek.com';
const defaultModelAddresses = {
  embedUrl: 'http://127.0.0.1:18435/v1',
  rerankUrl: 'http://127.0.0.1:18436/v1',
};
const modelDefault = name => name === 'rerankUrl' && value('rerankProtocol') === 'chat'
  ? deepSeekJudgeAddress : defaultModelAddresses[name] || '';
const effectiveAddress = name => {
  if (modelPickers.some(picker => picker.source === 'local' && name === picker.prefix + 'Url')) return value(name);
  return value(name) || modelDefault(name);
};
let recallTiming = defaultTiming;
let dshRecallTimeoutOverride;
let installedDsh;
const embeddingPicker = { prefix: 'embed', model: 'embedModel', label: '嵌入', preferred: 'qwen3-embedding-8b', enabled: usesVectorRecall };
const rerankingPicker = { prefix: 'rerank', model: 'rerankModel', label: '重排', preferred: 'deepseek-flash', enabled: () => checked('reranking') };
const modelPickers = [embeddingPicker, rerankingPicker];
for (const picker of modelPickers) {
  picker.source = 'external';
  picker.local = { base: '', alias: '' };
  picker.external = { url: value(picker.prefix + 'Url'), key: '', model: picker.preferred, protocol: 'chat' };
}

function externalConnection(picker) {
  return { url: value(picker.prefix + 'Url'), key: value(picker.prefix + 'Key'),
    model: value(picker.model) || picker.preferred || '',
    ...(picker === rerankingPicker ? { protocol: value('rerankProtocol') } : {}) };
}

function applySource(picker, source) {
  picker.source = source;
  field(picker.prefix + 'Source').value = source;
  const local = source === 'local';
  const external = picker.external;
  field(picker.prefix + 'Url').value = local ? picker.local.base : external.url;
  field(picker.prefix + 'Key').value = local ? '' : external.key;
  if (picker === rerankingPicker) field('rerankProtocol').value = local ? 'rerank' : external.protocol;
  picker.preferred = local ? picker.local.alias : external.model;
  picker.connection = undefined;
  field(picker.model).replaceChildren();
}

function selectSource(picker, source) {
  if (source === picker.source) return;
  if (picker.source === 'external') picker.external = externalConnection(picker);
  applySource(picker, source);
  refresh();
}

const backupButtons = [...document.querySelectorAll('[data-backup]')];
let useInstalledBackupConfig = true;
let preparedBackup;
let resourcesVisible = false;
let resourcesPending = false;
let resourcesTimer;
let statusUsesDraft = false;
let statusVisible = false;
let statusPending = false;
let statusTimer;
let lastStatus;
let statusRequestKey;
const connectionGraceMs = 15000;
const unavailableSince = new Map();
let serviceStarting = false;
let launchedConnection;
let runningMemoryPort;
let modelStatusVisible = false;
let modelStatusPending = false;
let modelStatusTimer;
let modelSettings = {};
let embeddingReading;
let poolIndexReadings;
let savedEmbeddingReference;
let rerankingReading;
const statusLabels = { off: '未启用', fault: '故障', warning: '需要注意', connecting: '正在连接', starting: '准备中', ready: '工作正常',
  idle: '等待上线', partial: '部分在线', expired: '心跳过期' };
const overviewLights = document.querySelectorAll('#overview-status [data-light]:not(#overview-embed-light, #overview-recall-light)');
const modelLights = {
  embedding: el('embed-service-light'), reranking: el('rerank-service-light'),
};
const localModelHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const envFields = ['token', 'companion', 'port', 'qdrantUrl', 'embedUrl', 'rerankUrl'];
const dshFields = ['token', 'serviceUrl', 'extractionModel'];
const paneFields = {
  service: ['runtime', 'port', 'qdrantUrl', 'qdrantKey'],
  models: ['recallMode', 'dimensions', 'embedUrl', 'embedKey', 'reranking', 'rerankProtocol', 'rerankUrl', 'rerankKey', 'shortQueries'],
  dsh: ['serviceUrl', 'token', 'captureTurns', 'allowHistoryRead', 'extraction', 'extractionProvider', 'extractionModel'],
};
let savingPane = false;
let loadedMemoryConnection;

const memoryPools = new MemoryPools({
  changed(edited) {
    if (edited) useInstalledBackupConfig = false;
    refresh();
    if (!el('memories').hidden) void memoryViewer.open();
  },
  connected(config) {
    loadedMemoryConnection = { serviceUrl: config.serviceUrl, token: config.token };
    if (typeof config.token === 'string') field('token').value = config.token;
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
    if (config.serviceUrl) {
      const url = new URL(config.serviceUrl);
      if (url.protocol === 'http:' && localModelHosts.has(url.hostname) && ['/', ''].includes(url.pathname)) {
        field('port').value = url.port || (url.protocol === 'https:' ? '443' : '80');
      } else field('serviceUrl').value = config.serviceUrl;
    }
  },
  connection() {
    return { useInstalled: !statusUsesDraft && !launchedConnection,
      dshConfig: { serviceUrl: value('serviceUrl') || localServiceUrl(), token: value('token'),
        ...(value('serviceUrl') ? {} : launchedConnection) } };
  },
});
const sessions = () => memoryPools.sessionIds('dsh');

function setExtractionProvider(route) {
  const select = field('extractionProvider');
  if (route && ![...select.options].some(option => option.value === route)) select.add(new Option(route, route));
  select.value = route;
}

function report(id, message, error = false) {
  el(id).textContent = message;
  el(id).classList.toggle('error', error);
}

function showFields(id, enabled) {
  el(id).hidden = !enabled;
  el(id).disabled = !enabled;
}

function openPane(id, focus = true) {
  for (const pane of form.querySelectorAll('.pane')) pane.hidden = pane.id !== id;
  for (const item of document.querySelectorAll('.nav-item')) {
    if (item.dataset.go === id) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  el('main').scrollTop = 0;
  if (focus) el(`${id}-title`).focus({ preventScroll: true });
  if (id === 'models') { void readActiveModels(); void localLlama.refresh(); }
  if (id === 'memories') void memoryViewer.open();
}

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
  const sessionIds = sessions();
  const activeConnection = value('serviceUrl') ? undefined : launchedConnection;
  return {
    memoryPort: runningMemoryPort ?? field('port').valueAsNumber,
    useInstalled: true,
    useDraft: Boolean(activeConnection || value('token')) || statusUsesDraft || sessionIds.length > 0,
    dshConfig: {
      serviceUrl: value('serviceUrl') || localServiceUrl(), token: value('token'), ...activeConnection, sessionIds, pools: memoryPools.bindings('dsh'),
      extraction: { enabled: checked('extraction') },
    },
  };
}

function displayStatusLight(light, reading) {
  const state = Object.hasOwn(statusLabels, reading.state) ? reading.state : 'fault';
  const text = reading.detail ? `${statusLabels[state]}。${reading.detail}` : statusLabels[state];
  light.dataset.state = state;
  light.title = text;
  light.setAttribute('aria-label', text);
}

function embeddingChangeWarning() {
  if (!usesVectorRecall()) return null;
  const saved = memoryPools.state.preferences?.models;
  const sameSelection = saved && saved.embedModel === embeddingPicker.preferred
    && (saved.embedUrl || modelDefault('embedUrl')) === effectiveAddress('embedUrl');
  const selected = value('embedModel') || (sameSelection ? saved.embedModel : '');
  const selectedDimensions = Number(value('dimensions') || (sameSelection && selected === saved.embedModel ? saved.dimensions : 0));
  const fallback = memoryPools.deployedEmbedding ?? savedEmbeddingReference;
  const pools = poolIndexReadings ?? (fallback ? [{ embedding: { indexed: fallback } }] : []);
  const warnings = [];
  for (const { name, embedding, pending, archivePending } of pools) {
    const { indexed, configured, rebuilding, observedDimensions } = embedding;
    const pool = name ? `记忆池「${name}」` : '已保存的配置';
    if (validDimensions(observedDimensions) && configured && observedDimensions !== configured.dimensions) {
      warnings.push({ state: 'fault', title: '服务输出维度不匹配',
        detail: `${pool}的运行配置为 ${configured.dimensions} 维，服务实际返回 ${observedDimensions} 维。请测试嵌入维度，保存并启动正确的配置，维度变化后须重建旧记忆的向量索引。` });
      continue;
    }
    const fingerprint = embedding.fingerprint;
    const sameShape = selected === configured?.model && selectedDimensions === configured?.dimensions;
    const localChanged = sameShape && embeddingPicker.source === 'local' && embeddingPicker.local.sha256
      && fingerprint?.sha256 && fingerprint.sha256 !== embeddingPicker.local.sha256;
    if (fingerprint?.state === 'changed' || localChanged) {
      const local = localChanged || fingerprint.method === 'gguf-sha256';
      warnings.push({ state: 'warning', title: local ? '同名 GGUF 已变化' : '同名模型输出已变化',
        detail: pool + (local ? '的 GGUF 文件 SHA-256 与索引基线不同。'
          : '的固定文本连续两轮检测到向量偏移。') + '如要使用新模型，请按新配置重启记忆服务，复核后将重建向量索引。' });
      continue;
    }
    if (!indexed) continue;
    const model = selected || configured?.model;
    const dimensions = selectedDimensions || (model === configured?.model ? configured?.dimensions : null);
    const dimChanged = validDimensions(dimensions) && validDimensions(indexed.dimensions) && dimensions !== indexed.dimensions;
    const modelChanged = model && indexed.model && model !== indexed.model;
    const before = [indexed.model, indexed.dimensions && `${indexed.dimensions} 维`].filter(Boolean).join(' · ') || '旧索引';
    const after = [model || configured?.model, dimensions ? `${dimensions} 维` : '维度待检测'].filter(Boolean).join(' · ');
    const applied = configured && model === configured.model && (!dimensions || dimensions === configured.dimensions);
    if (applied && rebuilding) {
      warnings.push({ state: dimChanged || (indexed.dimensions && indexed.dimensions !== configured?.dimensions) ? 'fault' : 'warning',
        title: '向量索引重建中', detail: `${pool}正在从「${before}」重建至「${configured.model} · ${configured.dimensions} 维」。待处理温记忆 ${pending} 条、冷档 ${archivePending} 页。` });
    } else if (applied && (dimChanged || modelChanged)) {
      warnings.push({ state: dimChanged ? 'fault' : 'warning', title: '向量索引待重建',
        detail: `${pool}已加载「${after}」，旧索引为「${before}」。正在等待索引初始化，如持续等待请检查 Qdrant 连接。` });
    } else if (dimChanged || modelChanged) {
      const apply = nativeHost ? '请在「服务与存储」关闭正在运行的服务，再点「保存并启动」。'
        : '请在「导出与备份」导出服务配置，按新配置重启记忆服务。';
      warnings.push({ state: dimChanged ? 'fault' : 'warning', title: dimChanged ? '维度变化 · 需重建' : '模型变化 · 需重建',
        detail: `${pool}从「${before}」切换到「${after}」。${dimChanged ? '新旧维度不兼容。' : '不同模型的向量空间可能不同。'}${apply}服务将自动重建索引。` });
    } else if (!indexed.model && !indexed.dimensions && model) {
      warnings.push({ state: 'warning', title: '旧索引待核对', detail: `${pool}已有向量，但旧版未记录模型信息。应用新配置后，服务会核对索引并按需重建。` });
    }
  }
  if (!warnings.length) return null;
  const first = warnings.find(item => item.state === 'fault') ?? warnings[0];
  return { state: first.state, title: first.title, detail: warnings.map(item => item.detail).join(' ')
    + (poolIndexReadings ? ' 重建完成后才能完整地用新模型向量召回旧记忆，期间仍可用关键词查找。'
      : ' 当前未取得索引状态。如果已有向量，须重建索引才能用新模型完整召回旧记忆。') };
}

function overviewEmbeddingStatus() {
  if (!usesVectorRecall()) return { state: 'off', detail: '仅关键词召回无需嵌入。' };
  const failure = embeddingPicker.connection?.dimensionError;
  if (failure && failure.id === value('embedModel')) return { state: 'fault', detail: failure.text };
  if (embeddingReading?.state === 'ready' && !value('dimensions')) {
    return { state: 'fault', detail: '向量维度未知，请在「记忆嵌入」点击「测试」。' };
  }
  return embeddingReading ?? { state: 'off' };
}

function overviewRecallStatus() {
  if (!checked('reranking')) return { state: 'off', detail: '重排器未启用。' };
  return rerankingReading ?? { state: 'off', detail: '等待读取重排器状态。' };
}

function displayOverviewModelStatus() {
  const reports = poolIndexReadings?.map(row => row.embedding.fingerprint).filter(Boolean) || [];
  const fingerprint = reports.find(row => ['unavailable', 'unstable', 'changed'].includes(row.state)) || reports[0];
  const note = el('embed-fingerprint-status');
  note.hidden = !usesVectorRecall() || !fingerprint;
  if (!note.hidden) {
    const method = fingerprint.method === 'gguf-sha256' ? 'GGUF SHA-256' : '固定文本向量';
    const result = { unchecked: '等待检测', matched: '已建立基线并通过检测', changed: '已确认变化',
      unstable: '两轮结果不一致，等待复测', unavailable: '暂时无法完成检测，稍后重试' };
    note.textContent = '运行中记忆库 · ' + method + ' · ' + result[fingerprint.state];
  }
  const warning = embeddingChangeWarning();
  const box = el('embed-index-warning');
  box.hidden = !warning;
  const summary = el('summary-embed');
  const dimensions = value('dimensions');
  summary.textContent = warning?.title ?? (usesVectorRecall()
    ? `${value('embedModel').split(/[/\\]/).pop() || '未识别到模型'} · ${dimensions ? dimensions + ' 维' : '维度未知'}` : '未启用');
  summary.dataset.state = warning?.state ?? '';
  if (warning) {
    box.dataset.state = warning.state;
    const title = box.querySelector('strong');
    if (title.textContent !== warning.title) title.textContent = warning.title;
    const detail = box.querySelector('p');
    if (detail.textContent !== warning.detail) detail.textContent = warning.detail;
  }
  const reading = warning ?? overviewEmbeddingStatus();
  displayStatusLight(el('overview-embed-light'), reading);
  displayStatusLight(modelLights.embedding, reading);
  displayStatusLight(el('overview-recall-light'), overviewRecallStatus());
  for (const row of document.querySelectorAll('.overview-row')) {
    row.title = row.querySelector('.row-value').textContent + ' · ' + row.querySelector('.status-light').title;
  }
}

const heartbeatClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const errorStages = { registration: '工具注册', scope: '切换范围', recall: '召回', 'turn-copy': '保存文字副本', binding: '会话连接',
  extraction: '事实提取', 'extraction-route': '选择提取模型', 'extraction-model': '提取模型请求',
  'extraction-write': '记忆写入', 'missing-pool': '记忆池未创建' };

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
  if (program?.buildId) row('服务版本', `${program.version} · ${program.buildId.slice(0, 12)}`, program.buildId);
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
  const selected = new Map(memoryPools.bindings('dsh').flatMap(({ name, sessionIds }) => sessionIds.map(id => [id, name])));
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
  if (result.lights) lastStatus = result.lights;
  else if (!result.configured) lastStatus = undefined;
  const configured = { sessions: result.sessionsConfigured, extraction: result.extractionConfigured };
  const connection = connectionReading('sessions', result);
  for (const light of overviewLights) {
    const key = light.dataset.light;
    if (key === 'memory') {
      const reading = serviceStarting ? { state: 'starting', detail: '正在启动记忆服务。' } : connectionReading('memory', result.memory);
      displayStatusLight(light, reading ?? { state: 'off', detail: '暂时无法读取记忆服务与 Qdrant 状态。' });
      continue;
    }
    let reading = result.lights?.[key];
    if (!reading) {
      const previous = lastStatus?.[key];
      const selected = sessions().length > 0 && (key === 'sessions' || checked('extraction'));
      const enabled = configured[key] ?? (previous ? previous.state !== 'off' : selected);
      reading = result.configured && enabled
        ? { state: connection.state || 'fault', detail: connection.detail || '暂时无法读取运行状态。' }
        : { state: 'off', detail: key === 'sessions' ? '尚未绑定会话。' : '' };
    }
    displaySessionLight(light, reading, result);
  }
  if (Array.isArray(result.indexes)) {
    const pools = result.indexes.filter(item => item.vector?.embedding);
    poolIndexReadings = pools.length ? pools.map(({ name, vector, archiveIndex }) => ({
      name, embedding: vector.embedding, pending: vector.pending, archivePending: archiveIndex?.pending ?? 0,
    })) : undefined;
  }
  displayRuntime(result);
  displayOverviewModelStatus();
}

async function refreshOverviewStatus() {
  clearTimeout(statusTimer);
  if (!(statusVisible || modelStatusVisible) || document.hidden || statusPending) return;
  statusPending = true;
  const request = overviewStatusRequest();
  const requestKey = JSON.stringify(request);
  if (requestKey !== statusRequestKey) {
    statusRequestKey = requestKey;
    poolIndexReadings = undefined;
    lastStatus = undefined;
  }
  try {
    let result;
    if (nativeHost) result = await nativeHost.postMessage({ action: 'overview-status', ...request });
    else {
      const response = await fetch('/api/overview-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: requestKey,
        signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) throw new Error('无法读取运行状态。');
      result = await response.json();
    }
    if (requestKey === JSON.stringify(overviewStatusRequest())) displayOverviewStatus(result);
  } catch {
    if (requestKey === JSON.stringify(overviewStatusRequest())) {
      displayOverviewStatus({ configured: request.useDraft || Boolean(lastStatus), state: 'fault', retryable: true,
        detail: '无法读取会话状态。', memory: { state: 'fault', retryable: true, detail: '无法检测记忆服务与 Qdrant 状态。' } });
    }
  } finally {
    statusPending = false;
    if ((statusVisible || modelStatusVisible) && !document.hidden) statusTimer = setTimeout(refreshOverviewStatus, 4000);
  }
}

function qdrantDefault(compose) {
  return !compose && usesVectorRecall() ? defaultQdrantAddress : '';
}

function summarizeQdrant(compose) {
  const raw = value('qdrantUrl') || qdrantDefault(compose);
  if (!raw) return compose ? '独立 Compose 服务' : '未配置 Qdrant';
  try { return new URL(raw).host || '待配置专用实例'; }
  catch { return '检查实例地址'; }
}

function localServiceUrl(port = field('port').valueAsNumber) {
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : '';
}

function refreshServiceGuide(compose) {
  const qdrant = field('qdrantUrl');
  qdrant.placeholder = qdrantDefault(compose)
    || (compose ? '留空使用独立 Compose 服务' : '留空使用关键词召回');
  el('service-qdrant-node-help').hidden = compose;
  el('service-qdrant-compose-help').hidden = !compose;
  qdrant.setAttribute('aria-describedby', compose ? 'service-qdrant-compose-help' : 'service-qdrant-node-help');

  let command = 'npm ci\nnode --env-file=fish-memory.env src/server.mjs';
  if (compose) {
    command = 'docker compose --env-file fish-memory.env up -d --build';
    if (value('qdrantUrl')) command += ' memory';
  }
  el('service-start-command').textContent = command;
  const base = localServiceUrl();
  el('service-health-url').textContent = base ? base + '/healthz' : '设置有效端口后显示';
  field('serviceUrl').placeholder = base || '请先设置有效的服务端口';
}

function refresh() {
  const vector = usesVectorRecall();
  el('short-query-option').hidden = vector || checked('reranking');
  field('rerankUrl').placeholder = modelDefault('rerankUrl');
  const usesDeepSeek = value('rerankProtocol') === 'chat' && effectiveAddress('rerankUrl').replace(/\/+$/, '') === deepSeekJudgeAddress;
  el('rerank-key-hint').textContent = usesDeepSeek ? 'DeepSeek 需要' : '按服务要求';
  showFields('embed-fields', vector);

  showFields('rank-fields', checked('reranking'));
  for (const picker of modelPickers) {
    const card = el('models').querySelector('[data-role=' + picker.prefix + ']');
    const local = picker.source === 'local';
    const active = picker.enabled();
    card.querySelector('[data-external]').hidden = local;
    // Hidden URL fields still supply the active route to configuration export.
    for (const input of card.querySelectorAll('[data-external] input, [data-external] select')) input.disabled = local;
    card.querySelector('[data-local]').hidden = !local;
    card.querySelector('[data-api-health]').hidden = local || !active;
    el(picker.prefix + '-inactive').hidden = active;
    localLlama.show(picker.prefix, { local, active, base: picker.local.base });
  }
  updateModelPickers();
  updateDimensionDisplay();
  updateModelSettings();
  showFields('extraction-fields', checked('extraction'));
  const specifyRoute = checked('extraction') && Boolean(value('extractionProvider'));
  el('extract-model-field').hidden = !specifyRoute;
  field('extractionModel').disabled = !specifyRoute;

  const compose = value('runtime') === 'compose';
  refreshServiceGuide(compose);
  el('summary-qdrant').textContent = summarizeQdrant(compose);
  const judgement = usesDeepSeek ? 'DeepSeek 判别' : value('rerankProtocol') === 'chat' ? 'API 判别' : '重排';
  el('summary-recall').textContent = (vector ? '关键词 + 向量' : '仅关键词') + (checked('reranking') ? ` · ${judgement}` : '');
  displayOverviewModelStatus();
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  field('token').value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function matchesModel(id, alias) {
  const name = id.split(/[/\\]/).pop().toLowerCase().replaceAll('_', '-');
  return name === alias || name.startsWith(alias + '-') || name.startsWith(alias + '.');
}

function address(name) {
  const raw = effectiveAddress(name);
  if (!raw) return '';
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('服务地址需要使用 HTTP(S)，并将密钥填在独立的字段里。');
  }
  return url.href.replace(/\/+$/, '');
}

function serviceAddress(name) {
  const addressValue = address(name);
  if (!addressValue || value('runtime') !== 'compose') return addressValue;
  const url = new URL(addressValue);
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = 'host.docker.internal';
  return url.href.replace(/\/+$/, '');
}

function dotenv(val) {
  if (/^[\p{L}\p{N}_:/@.\-+]*$/u.test(val)) return val;
  if (/[\x00-\x1f\x7f]/.test(val)) throw new Error('配置字段中有控制字符。');
  if (!val.includes("'")) return `'${val}'`;
  if (!/["$\\]/.test(val)) return `"${val}"`;
  throw new Error('配置字段无法同时写入 Node 和 Compose 的 .env。请为该模型使用简短别名。');
}

async function saveFile(name, body, { message } = {}) {
  if (nativeHost) {
    const result = await nativeHost.postMessage({ action: 'save', name, content: body });
    report('export-status', result.cancelled ? '已取消保存。' : `已保存 ${result.name}`);
    return;
  }
  downloadFile(name, new Blob([body], { type: 'application/octet-stream' }));
  report('export-status', message || `已生成 ${name}`);
}

function downloadFile(name, blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function token() {
  const t = value('token');
  if (!/^[\x21-\x7e]{24,256}$/.test(t)) throw new Error('记忆服务令牌需要 24–256 个 ASCII 非空白字符。');
  return t;
}

async function serviceConfig() {
  await memoryPools.flush();
  await readActiveModels();
  const vector = usesVectorRecall();
  if (vector && !value('embedModel')) {
    throw new Error('请检查嵌入服务设置，并点击「读取模型」。');
  }
  if (vector && !validDimensions(Number(value('dimensions')))) {
    throw new Error('请在「记忆嵌入」点击「测试」确认向量维度后再保存。');
  }
  if (checked('reranking') && !value('rerankModel')) {
    throw new Error('请检查重排服务设置，并点击「读取模型」。');
  }
  const vars = {
    ...(typeof memoryPools.windowsSystemCa === 'boolean' && value('runtime') === 'node'
      ? { FISH_MEMORY_WINDOWS_SYSTEM_CA: checked('windowsSystemCa') ? '1' : '0' } : {}),
    FISH_MEMORY_TOKEN: token(),
    FISH_MEMORY_COMPANION: memoryPools.state.pools[0],
    FISH_MEMORY_POOLS: memoryPools.state.pools.join(','),
    FISH_MEMORY_PORT: String(field('port').valueAsNumber),
    FISH_MEMORY_QDRANT_URL: serviceAddress('qdrantUrl') || qdrantDefault(value('runtime') === 'compose'),
    FISH_MEMORY_QDRANT_KEY: value('qdrantKey'),
    FISH_MEMORY_EMBED_URL: vector ? serviceAddress('embedUrl') : '',
    FISH_MEMORY_EMBED_MODEL: value('embedModel'),
    FISH_MEMORY_EMBED_DIM: value('dimensions') || '4096',
    FISH_MEMORY_EMBED_GGUF_SHA256: vector && embeddingPicker.source === 'local' ? embeddingPicker.local.sha256 || '' : '',
    FISH_MEMORY_EMBED_KEY: vector ? value('embedKey') : '',
    FISH_MEMORY_VECTOR_TIMEOUT_MS: String(recallTiming.vectorMs),
    FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: checked('shortQueries') ? '1' : '0',
    FISH_MEMORY_RERANK_URL: checked('reranking') ? serviceAddress('rerankUrl') : '',
    FISH_MEMORY_RERANK_MODEL: value('rerankModel'),
    FISH_MEMORY_RERANK_PROTOCOL: value('rerankProtocol'),
    FISH_MEMORY_RERANK_KEY: checked('reranking') ? value('rerankKey') : '',
    FISH_MEMORY_RERANK_TIMEOUT_MS: String(recallTiming.rerankMs),
  };
  const result = Object.entries(vars).map(([key, val]) => `${key}=${dotenv(val)}`).join('\n');
  return `${result}\n`;
}

async function exportEnv() {
  const content = await serviceConfig();
  if (!validateFields(envFields)) return;
  return saveFile('fish-memory.env', content, { message: '已生成 fish-memory.env。放入项目目录并保留文件名。' });
}

async function exportDsh() {
  await memoryPools.flush();
  const sessionIds = sessions();
  if (!sessionIds.length) {
    openPane('dsh', false);
    report('stage-sessions-status', '请先选择允许使用记忆的会话。', true);
    el('read-stage-sessions').focus();
    return;
  }
  const config = dshSettings(sessionIds);
  return saveFile('fish-buddy-memory.json', `${JSON.stringify(config, null, 2)}\n`);
}

function dshSettings(sessionIds) {
  const serviceUrl = address('serviceUrl') || localServiceUrl();
  if (!serviceUrl) throw new Error('请先设置有效的服务端口，或填写 DSH 记忆服务地址。');
  const extraction = { enabled: checked('extraction') };
  const provider = field('extractionProvider').value, model = field('extractionModel').value;
  if (provider.trim() && model.trim()) {
    extraction.provider = provider;
    extraction.model = model;
  }
  const config = {
    serviceUrl, token: token(), sessionIds, pools: memoryPools.bindings('dsh'),
    captureTurns: checked('captureTurns'), allowHistoryRead: checked('allowHistoryRead'), extraction,
  };
  if (typeof memoryPools.windowsSystemCa === 'boolean') config.windowsSystemCa = checked('windowsSystemCa');
  else if (typeof installedDsh?.windowsSystemCa === 'boolean') config.windowsSystemCa = installedDsh.windowsSystemCa;
  const timeout = dshRecallTimeoutOverride ?? (installedDsh ? installedDsh.recallTimeoutMs : recallTiming.contextMs);
  if (timeout != null) config.recallTimeoutMs = timeout;
  if (installedDsh?.sessionContexts) {
    const selected = new Set(sessionIds);
    config.sessionContexts = Object.fromEntries(Object.entries(installedDsh.sessionContexts).filter(([id]) => selected.has(id)));
  }
  return config;
}

function settingsSnapshot(pane) {
  const settings = Object.fromEntries(paneFields[pane].map(name => [name,
    ['reranking', 'captureTurns', 'allowHistoryRead', 'extraction', 'shortQueries'].includes(name) ? checked(name) : value(name)]));
  if (pane === 'service') {
    const windowsSystemCa = typeof memoryPools.windowsSystemCa === 'boolean' ? checked('windowsSystemCa')
      : memoryPools.state.preferences?.service?.windowsSystemCa;
    if (typeof windowsSystemCa === 'boolean') settings.windowsSystemCa = windowsSystemCa;
  }
  if (pane === 'models') {
    const indexed = poolIndexReadings?.find(pool => pool.embedding.indexed?.model)?.embedding.indexed;
    const reference = indexed ?? memoryPools.deployedEmbedding ?? savedEmbeddingReference;
    if (reference) settings.embeddingReference = reference;
    settings.connections = {};
    for (const picker of modelPickers) {
      settings[picker.model] = value(picker.model) || picker.preferred || '';
      settings.connections[picker.prefix] = { source: picker.source, local: { ...picker.local },
        external: picker.source === 'external' ? externalConnection(picker) : { ...picker.external } };
    }
    settings.recallTiming = recallTiming;
    if (dshRecallTimeoutOverride !== undefined) settings.dshRecallTimeoutMs = dshRecallTimeoutOverride;
  }
  return settings;
}

function restorePaneSettings() {
  const preferences = { ...memoryPools.state.preferences };
  field('shortQueries').checked = preferences.models?.shortQueries ?? memoryPools.deployedShortQueries ?? false;
  el('windows-system-ca-row').hidden = typeof memoryPools.windowsSystemCa !== 'boolean';
  field('windowsSystemCa').checked = preferences.service?.windowsSystemCa ?? memoryPools.windowsSystemCa ?? false;
  if (memoryPools.embeddingDefaults) {
    // Actual user-saved model settings always include an address or source.
    preferences.models = { ...preferences.models, ...memoryPools.embeddingDefaults, recallMode: 'hybrid' };
  }
  for (const [pane, names] of Object.entries(paneFields)) {
    for (const name of names) {
      const saved = preferences[pane]?.[name];
      if (typeof saved === 'boolean' && field(name).type === 'checkbox') field(name).checked = saved;
      if (typeof saved === 'string' && field(name).type !== 'checkbox') {
        if (name === 'extractionProvider') setExtractionProvider(saved);
        else field(name).value = saved;
      }
    }
  }
  if (preferences.models) {
    const saved = preferences.models;
    savedEmbeddingReference = saved.embeddingReference ?? (saved.recallMode === 'hybrid' && saved.embedModel
      && validDimensions(Number(saved.dimensions)) ? { model: saved.embedModel, dimensions: Number(saved.dimensions) } : null);
    for (const picker of modelPickers) {
      const id = preferences.models[picker.model];
      if (typeof id === 'string' && id) preferModel(picker, id);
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
        applySource(picker, saved.source);
      } else {
        picker.external = externalConnection(picker);
      }
    }
    const timing = preferences.models.recallTiming;
    if (timing && Object.keys(defaultTiming).every(key => Number.isInteger(timing[key]) && timing[key] >= 100 && timing[key] <= 25000)) {
      recallTiming = timing;
    }
    const timeout = preferences.models.dshRecallTimeoutMs;
    if (Number.isInteger(timeout) && timeout >= 100 && timeout <= 25000) dshRecallTimeoutOverride = timeout;
  }
  if (preferences.memories) memoryViewer.restorePreferences(preferences.memories);
  refresh();
  void refreshOverviewStatus();
}

async function savePane(button) {
  if (savingPane) return;
  const pane = button.dataset.savePane;
  const saveButtons = form.querySelectorAll(`[data-save-pane="${pane}"]`);
  const status = button.dataset.saveStatus ?? `save-${pane}-status`;
  savingPane = true;
  for (const saveButton of saveButtons) {
    saveButton.disabled = true;
    if (saveButton !== button) report(saveButton.dataset.saveStatus ?? `save-${pane}-status`, '');
  }
  report(status, '正在保存…');
  let saved = false;
  try {
    await memoryPools.flush();
    if (pane === 'models') await localLlama.save();
    const preferences = settingsSnapshot(pane);
    const managedConfig = pane === 'dsh' && memoryPools.managedDsh ? dshSettings(sessions()) : null;
    const state = await memoryPools.save(state => {
      state.preferences = { ...state.preferences, [pane]: preferences };
    }, false);
    saved = true;
    if (pane === 'models' && !savedEmbeddingReference && validDimensions(Number(preferences.dimensions))) {
      savedEmbeddingReference = { model: preferences.embedModel, dimensions: Number(preferences.dimensions) };
    }
    if (managedConfig) {
      await memoryPools.request('apply-managed-dsh', { config: managedConfig, revision: state.revision });
      statusUsesDraft = false;
      report(status, '已保存，并更新本机测试聊天配置。');
    } else if (pane === 'dsh') report(status, '已保存。导出的 DSH 配置由聊天宿主加载。');
    else report(status, '已保存设置。运行中的服务在下次按此配置启动时加载。');
  } catch (error) {
    report(status, saved ? `设置已保存。测试聊天配置未应用。${error.message}` : error.message || '保存失败。', true);
  } finally {
    savingPane = false;
    for (const saveButton of saveButtons) saveButton.disabled = false;
    refresh();
    void refreshOverviewStatus();
  }
}

function backupName(dimensions, title) {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${title || `记忆备份-${dimensions}-`}[${date.getFullYear()}.${month}.${day}].zip`;
}

function setBackupBusy(busy) {
  for (const button of backupButtons) button.disabled = busy;
  el('restore-backup').disabled = busy;
}

function clearPreparedBackup() {
  if (!preparedBackup) return;
  preparedBackup.button.textContent = preparedBackup.label;
  preparedBackup = undefined;
}

async function savePreparedBackup() {
  const { name, archive } = preparedBackup;
  if (typeof window.showSaveFilePicker === 'function') {
    const file = await window.showSaveFilePicker({ suggestedName: name,
      types: [{ description: 'ZIP 备份', accept: { 'application/zip': ['.zip'] } }] });
    const writer = await file.createWritable();
    try {
      await writer.write(archive);
      await writer.close();
    } catch (err) {
      await writer.abort().catch(() => {});
      throw err;
    }
    report('backup-status', '已保存 ' + file.name);
  } else {
    downloadFile(name, archive);
    report('backup-status', '已交给浏览器保存 ' + name);
  }
  clearPreparedBackup();
}

async function backupMemory(button) {
  const category = button.dataset.backup;
  setBackupBusy(true);
  try {
    if (preparedBackup?.button === button) return await savePreparedBackup();
    clearPreparedBackup();
    report('backup-status', '正在打包并校验记忆备份…');
    const request = { category, useInstalled: useInstalledBackupConfig, dshConfig: dshSettings(sessions()) };
    if (nativeHost) {
      const result = await nativeHost.postMessage({ action: 'backup', ...request });
      report('backup-status', result.cancelled ? '已取消保存。' : '已保存 ' + result.name);
      return;
    }
    if (location.protocol === 'file:') throw new Error('请从桌面应用或本地配置服务备份。');
    const response = await fetch('/api/backup', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error((await response.json()).error || '未能完成备份。');
    const dimensions = Number(response.headers.get('X-Fish-Backup-Dimensions'));
    if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 65536) throw new Error('备份维度无效。');
    const title = button.closest('.preference')?.querySelector('h3').textContent;
    preparedBackup = { name: backupName(dimensions, title), archive: await response.blob(), button, label: button.textContent };
    button.textContent = '保存备份…';
    report('backup-status', '备份已校验。请选择保存位置。');
  } catch (err) {
    report('backup-status', err.name === 'AbortError' ? '已取消保存。可以再次选择位置。'
      : err.message || '未能完成备份。', err.name !== 'AbortError');
  } finally {
    setBackupBusy(false);
  }
}

async function restoreMemory(file) {
  setBackupBusy(true);
  try {
    report('backup-status', '正在校验 ZIP 并恢复到新目录…');
    let result;
    if (nativeHost) result = await nativeHost.postMessage({ action: 'restore-backup' });
    else {
      const response = await fetch('/api/restore-backup', {
        method: 'POST', headers: { 'content-type': 'application/zip' }, body: file,
      });
      result = await response.json();
      if (!response.ok) throw new Error(result.error || '未能恢复备份。');
    }
    const pools = result.pools ? `（${result.pools} 个记忆池）` : '';
    report('backup-status', result.cancelled ? '已取消恢复。' : `已恢复${pools}到 ${result.directory}`);
  } catch (err) {
    report('backup-status', err.message || '未能恢复备份。', true);
  } finally {
    setBackupBusy(false);
  }
}

function validateFields(names) {
  const fieldToCorrect = names.map(field).find(input => !input.checkValidity());
  if (fieldToCorrect) {
    openPane(fieldToCorrect.closest('.pane').id, false);
    fieldToCorrect.reportValidity();
    return false;
  }
  return true;
}

function serviceFeedback(text, state) {
  el('service-launch-feedback').hidden = false;
  el('service-launch-light').dataset.state = state;
  report('service-launch-status', text, state === 'fault');
}

function setServiceButtonsBusy(busy) {
  el('start-service').disabled = busy;
  el('stop-service').disabled = busy;
}

async function startService() {
  if (!nativeHost || el('start-service').disabled || !validateFields(envFields)) return;
  setServiceButtonsBusy(true);
  report('service-log-status', '');
  serviceFeedback('正在准备部署…', 'off');
  const draftToken = value('token');
  try {
    const content = await serviceConfig();
    if (!validateFields(envFields)) return;
    const result = await nativeHost.postMessage({
      action: 'start-service', mode: value('runtime'), port: field('port').valueAsNumber, content,
    });
    if (result.cancelled) serviceFeedback('已取消启动。', 'off');
    else if (result.error) serviceFeedback(result.error, 'fault');
    else {
      const serviceUrl = localServiceUrl(result.port);
      runningMemoryPort = result.port;
      launchedConnection = { serviceUrl, token: result.token };
      if ((value('serviceUrl') || localServiceUrl()) === serviceUrl && value('token') === draftToken) {
        field('token').value = result.token;
      }
      let feedback = '已保存配置，记忆服务已运行。';
      if (result.alreadyRunning) {
        feedback = result.configurationSaved
          ? '已保存配置，服务将在下次启动时应用。'
          : '记忆服务正在运行，磁盘配置与本次设置一致。';
      }
      try {
        await memoryPools.activatePools();
        serviceFeedback(feedback, 'ready');
      } catch (error) {
        serviceFeedback(feedback + (error.message || '无法同步记忆池。'), 'fault');
      }
    }
  } catch (error) {
    serviceFeedback(error.message || '无法启动记忆服务。', 'fault');
  } finally {
    serviceStarting = false;
    setServiceButtonsBusy(false);
    refresh();
    void refreshOverviewStatus();
  }
}

async function stopService() {
  if (!nativeHost || el('stop-service').disabled) return;
  setServiceButtonsBusy(true);
  serviceFeedback('正在关闭记忆服务…', 'starting');
  try {
    const result = await nativeHost.postMessage({ action: 'stop-service' });
    runningMemoryPort = result.port;
    launchedConnection = undefined;
    serviceFeedback(result.alreadyStopped ? '记忆服务当前已关闭。' : '已关闭记忆服务。', 'off');
  } catch (error) {
    serviceFeedback(error.message || '无法关闭记忆服务。', 'fault');
  } finally {
    setServiceButtonsBusy(false);
    void refreshOverviewStatus();
  }
}

async function exportConfiguration(generate, names) {
  if (!validateFields(names)) return;
  const buttons = [el('export-env'), el('export-dsh')];
  for (const button of buttons) button.disabled = true;
  report('export-status', '');
  try { await generate(); }
  catch (error) { report('export-status', error.message, true); }
  finally { for (const button of buttons) button.disabled = false; }
}

async function readModelEndpoint(request) {
  if (nativeHost) return nativeHost.postMessage({ action: 'models', ...request });
  if (location.protocol === 'file:') throw new Error('请在 macOS 配置应用或 npm run setup 启动的页面中读取模型。');
  const response = await fetch('/api/models', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

function modelResponseError(code) {
  if (code === 401 || code === 403) return '模型服务拒绝访问，请检查 API Key。';
  return `模型服务返回 HTTP ${code}。`;
}

const modelLoading = body => body?.error?.type === 'unavailable_error'
  && /loading model|model is loading/i.test(body.error.message || '');

function localModelBase(base) {
  const url = new URL(base);
  return localModelHosts.has(url.hostname) ? url.href.replace(/\/+$/, '') : '';
}

async function probeModel(settings, readHealth) {
  if (!settings) return { state: 'off' };
  const { key, id, configured, tested } = settings;
  try {
    const base = configured ? settings.base : localModelBase(settings.base);
    if (!base) {
      return { state: 'off', detail: '此卡片检测本机服务。' };
    }
    const { code, body } = await readModelEndpoint({ base, key, configured });
    const loading = { state: 'starting', detail: '模型正在加载。' };
    if (code === 503 && modelLoading(body)) return loading;
    if (code === 404 && tested) return { state: 'ready', detail: '最近一次测试嵌入成功。' };
    if (code < 200 || code >= 300) return { state: 'fault', detail: modelResponseError(code) };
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
      if (health.code === 503 && modelLoading(health.body)) return loading;
      if (health.code < 200 || health.code >= 300) {
        return { state: 'fault', detail: modelResponseError(health.code) };
      }
    }
    const actual = selected.meta?.n_embd;
    return { state: 'ready', detail: '所选模型可用。', dimensions: actual };
  } catch {
    return { state: 'fault', detail: '模型服务地址无效、无法连接或返回无效数据。' };
  }
}

function updateModelSettings() {
  const embedConnection = embeddingPicker.connection;
  const rankConnection = rerankingPicker.connection;
  const embedId = value('embedModel');
  const embed = { base: embedConnection?.base || effectiveAddress('embedUrl'), key: value('embedKey'), id: embedId,
    configured: Boolean(embedConnection?.base), dimensions: Number(value('dimensions')),
    tested: embedConnection?.testedDimensions.has(embedId) ?? false };
  const rerank = { base: rankConnection?.base || effectiveAddress('rerankUrl'), key: value('rerankKey'),
    id: value('rerankModel'), configured: Boolean(rankConnection?.base) };
  const embedding = usesVectorRecall() && embed.base;
  const reranking = checked('reranking') && rerank.base;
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

const modelStatusInView = () => (modelStatusVisible || statusVisible) && !document.hidden;

async function refreshModelStatus() {
  await modelPreferencesReady;
  clearTimeout(modelStatusTimer);
  if (!modelStatusInView() || modelStatusPending) return;
  modelStatusPending = true;
  const settings = modelSettings;
  const healthChecks = new Map();
  const readHealth = (base, key, configured = false) => {
    const id = JSON.stringify([base, key]);
    if (!healthChecks.has(id)) healthChecks.set(id, readModelEndpoint({ base, key, health: true, configured }));
    return healthChecks.get(id);
  };
  try {
    await Promise.all(Object.entries(settings).map(async ([name, config]) => {
      const reading = await probeModel(config, readHealth);
      if (settings !== modelSettings) return;
      displayStatusLight(modelLights[name], reading);
      const picker = name === 'embedding' ? embeddingPicker : rerankingPicker;
      if (picker.source === 'external' && !picker.connection?.failed && !picker.connection?.pending) {
        report(picker.prefix + '-detection', reading.detail || statusLabels[reading.state], reading.state === 'fault');
      }
      if (name === 'embedding') {
        embeddingReading = reading;
        const connection = embeddingPicker.connection;
        if (validDimensions(reading.dimensions) && connection?.models?.has(config.id)
            && connection.models.get(config.id) !== reading.dimensions) {
          connection.models.set(config.id, reading.dimensions);
          void testSelectedEmbedding();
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

function modelConnectionKey(picker) {
  return JSON.stringify([picker.source, effectiveAddress(picker.prefix + 'Url'), value(picker.prefix + 'Key')]);
}

function updateModelPickers() {
  for (const picker of modelPickers) {
    const select = field(picker.model);
    if (picker.connection && picker.connection.signature !== modelConnectionKey(picker)) {
      picker.connection = undefined;
      select.replaceChildren();
    }
    const connection = picker.connection;
    const display = el(picker.prefix + '-model-display');
    const multiple = (connection?.models?.size ?? 0) > 1;
    select.hidden = select.disabled = !multiple;
    display.hidden = multiple;
    display.textContent = connection?.models?.size ? select.value
      : connection?.pending ? '正在读取…' : connection?.failed ? '未识别到模型' : '待读取';
    display.title = display.textContent;
    el(picker.prefix + '-detect').disabled = !picker.enabled() || Boolean(connection?.pending);
    const reading = picker === embeddingPicker ? embeddingReading : rerankingReading;
    report(picker.prefix + '-detection', connection?.failed || connection?.pending ? connection.message
      : reading?.detail || connection?.message || '等待读取模型。', Boolean(connection?.failed || reading?.state === 'fault'));
  }
}

function chooseDiscoveredModel(picker) {
  const connection = picker.connection;
  const ids = [...connection.models.keys()];
  const select = field(picker.model);
  const current = select.value;
  const preferred = picker.preferred;
  const matching = ids.includes(preferred) ? [preferred] : preferred ? ids.filter(id => matchesModel(id, preferred)) : [];
  const choices = matching.length ? matching : ids;
  const id = choices.includes(current) ? current : choices[0];
  select.replaceChildren(...ids.map(candidate => new Option(candidate, candidate)));
  select.value = id;
  const description = ids.length === 1 ? '已自动选择服务提供的模型。' : `已读取 ${ids.length} 个模型，可在列表中选择。`;
  connection.message = preferred && !matching.length ? `服务未提供首选模型。${description}` : description;
}

function preferModel(picker, alias) {
  picker.preferred = alias;
  if (picker.connection?.models?.size) chooseDiscoveredModel(picker);
}

function validDimensions(count) {
  return Number.isInteger(count) && count >= 1 && count <= 65536;
}

async function testEmbedding(connection, id) {
  const { code, body } = await readModelEndpoint({ base: connection.base, key: connection.key, configured: true, model: id });
  if (code < 200 || code >= 300) throw new Error(modelResponseError(code));
  const vector = body?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || !validDimensions(vector.length) ||
      !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) {
    throw new Error('服务未返回有效的测试向量。');
  }
  return vector.length;
}

function updateDimensionDisplay() {
  const connection = embeddingPicker.connection;
  const id = value('embedModel');
  const reported = connection?.models?.get(id);
  const tested = connection?.testedDimensions.get(id);
  const dimensions = tested ?? (validDimensions(reported) ? reported : null);
  const testing = connection?.dimensionTest?.id === id;
  const problem = connection?.dimensionError?.id === id ? connection.dimensionError.text : '';
  field('dimensions').value = testing || problem ? '' : dimensions ?? '';
  el('dimensions-display').value = testing ? '正在测试向量维度…' : !problem && dimensions
    ? `${dimensions} 维` : '维度未知，请点击测试';
  el('test-dimensions').textContent = dimensions && !problem ? '重新测试' : '测试';
  el('test-dimensions').disabled = testing || connection?.pending || !connection?.base || !id;
  el('dimensions-error').textContent = problem;
  el('dimensions-error').hidden = !problem;
}

async function testSelectedEmbedding() {
  const connection = embeddingPicker.connection;
  const id = value('embedModel');
  if (!usesVectorRecall() || !connection?.models?.has(id) || connection.dimensionTest?.id === id) return;
  const probe = { id };
  connection.dimensionTest = probe;
  connection.dimensionError = undefined;
  refresh();
  try {
    const count = await testEmbedding(connection, id);
    if (connection.dimensionTest === probe) connection.testedDimensions.set(id, count);
  } catch (error) {
    if (connection.dimensionTest === probe) {
      connection.dimensionError = { id, text: error.message || '测试嵌入失败。' };
    }
  } finally {
    if (connection.dimensionTest === probe) connection.dimensionTest = undefined;
    if (connection === embeddingPicker.connection) refresh();
  }
}

async function discoverModels(picker, connection) {
  try {
    connection.base = address(picker.prefix + 'Url');
    if (!connection.base) throw new Error('请填写服务基地址。');
    if (picker === rerankingPicker && connection.base === deepSeekJudgeAddress && !connection.key) {
      throw new Error('请填写 DeepSeek API Key。');
    }
    const { code, body } = await readModelEndpoint({ base: connection.base, key: connection.key, configured: true });
    if (code < 200 || code >= 300) throw new Error(modelResponseError(code));
    if (!Array.isArray(body?.data)) throw new Error('服务返回的模型列表无效。');
    const models = new Map(body.data.filter(model => typeof model?.id === 'string' && model.id.trim())
      .map(model => [model.id.trim(), model.meta?.n_embd]));
    if (!models.size) throw new Error('服务当前没有返回模型。');
    if (connection !== picker.connection) return;
    connection.models = models;
    chooseDiscoveredModel(picker);
  } catch (error) {
    if (connection !== picker.connection) return;
    field(picker.model).replaceChildren();
    connection.failed = true;
    connection.message = `${error.message || '无法读取模型。'}修正服务设置后可重新读取。`;
  }
}

async function readActiveModels(force = false, pickers = modelPickers) {
  await modelPreferencesReady;
  return Promise.all(pickers.filter(picker => picker.enabled() && (picker.source === 'external' || picker.local.base)).map(picker => {
    const signature = modelConnectionKey(picker);
    const previous = picker.connection?.signature === signature ? picker.connection : undefined;
    if (!force && previous) return previous.task;
    const connection = { signature, key: value(picker.prefix + 'Key'), pending: true,
      message: '正在读取…', testedDimensions: previous?.testedDimensions ?? new Map() };
    picker.connection = connection;
    connection.task = discoverModels(picker, connection).finally(() => {
      connection.pending = false;
      if (connection === picker.connection) {
        refresh();
        if (picker === embeddingPicker && !connection.failed) return testSelectedEmbedding();
      }
    });
    refresh();
    return connection.task;
  }));
}

const memoryViewer = window.createMemoryViewer(async (operation, args, target) => {
  const request = { operation, args, pool: target.pool, dshConfig: target.connection };
  await memoryPools.flush();
  if (nativeHost) return nativeHost.postMessage({ action: 'memory', ...request });
  if (location.protocol === 'file:') throw new Error('请从桌面应用或本地配置服务查看记忆。');
  const response = await fetch('/api/memory', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '无法读取记忆服务。');
  return result;
}, () => {
  const config = launchedConnection || (useInstalledBackupConfig && loadedMemoryConnection) || dshSettings(sessions());
  return { serviceUrl: config.serviceUrl, token: config.token };
});

const localLlama = createLocalLlamaManager(async payload => {
  if (nativeHost) return nativeHost.postMessage({ action: 'local-llama', ...payload });
  const response = await fetch('/api/local-llama', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}, (role, { base, alias, sha256 }, started = false) => {
  const picker = modelPickers.find(item => item.prefix === role);
  if (!started && picker.local.base === base && picker.local.alias === alias && picker.local.sha256 === sha256) return;
  picker.local = { base, alias, sha256 };
  if (picker.source === 'local') {
    applySource(picker, 'local');
    refresh();
    if (base) {
      void readActiveModels(true, [picker]);
      if (started && role === 'embed') void recheckEmbeddingIdentity();
    }
  }
});
const modelPreferencesReady = memoryPools.ready.then(restorePaneSettings);
for (const button of document.querySelectorAll('[data-save-pane]')) {
  button.addEventListener('click', () => void savePane(button));
}

for (const picker of modelPickers) {
  for (const radio of field(picker.prefix + 'Source')) {
    radio.addEventListener('change', () => selectSource(picker, radio.value));
  }
  el(picker.prefix + '-detect').addEventListener('click', () => void readActiveModels(true, [picker]));
}
async function recheckEmbeddingIdentity() {
  try {
    await memoryPools.request('memory', { ...memoryPools.connection(), operation: 'checkEmbedding', args: {} });
    await refreshOverviewStatus();
  } catch {
    report('embed-detection', '无法复核运行中记忆库的嵌入指纹，请检查记忆服务连接和版本。', true);
  }
}

el('test-dimensions').addEventListener('click', async () => {
  await testSelectedEmbedding();
  await recheckEmbeddingIdentity();
});

for (const button of document.querySelectorAll('[data-go]')) {
  button.addEventListener('click', () => {
    const section = el(button.dataset.section);
    openPane(button.dataset.go, !section);
    if (section) {
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'start' });
    }
  });
}

for (const picker of modelPickers) {
  field(picker.model).addEventListener('change', () => {
    picker.preferred = value(picker.model);
    if (picker === embeddingPicker) void testSelectedEmbedding();
  });
}
form.addEventListener('change', () => {
  refresh();
  if (statusVisible || !el('models').hidden) void readActiveModels();
});
function setRerankProtocol(protocol) {
  const base = value('rerankUrl');
  field('rerankProtocol').value = protocol;
  const switchedDefault = protocol === 'chat' ? base === defaultModelAddresses.rerankUrl : base === deepSeekJudgeAddress;
  if (!base || switchedDefault) {
    field('rerankUrl').value = protocol === 'chat' ? deepSeekJudgeAddress : '';
    field('rerankKey').value = '';
  }
  preferModel(rerankingPicker, protocol === 'chat' ? 'deepseek-flash' : 'qwen3-reranker-8b');
}

field('rerankProtocol').addEventListener('change', () => {
  setRerankProtocol(value('rerankProtocol'));
  refresh();
});
form.addEventListener('input', refresh);
form.addEventListener('submit', event => event.preventDefault());
for (const name of ['serviceUrl', 'token']) field(name).addEventListener('input', () => {
  useInstalledBackupConfig = false;
  statusUsesDraft = true;
  launchedConnection = undefined;
});
for (const button of backupButtons) button.addEventListener('click', () => void backupMemory(button));
el('restore-backup').addEventListener('click', () => {
  if (nativeHost) void restoreMemory();
  else if (location.protocol === 'file:') report('backup-status', '请从桌面应用或本地配置服务恢复备份。', true);
  else el('restore-backup-file').click();
});
el('restore-backup-file').addEventListener('change', event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (file) void restoreMemory(file);
});
el('export-env').addEventListener('click', () => exportConfiguration(exportEnv, envFields));
el('export-dsh').addEventListener('click', () => exportConfiguration(exportDsh, dshFields));
el('service-guide-toggle').addEventListener('click', event => {
  const steps = el('service-guide-steps');
  const expanded = steps.hidden;
  steps.hidden = !expanded;
  event.currentTarget.setAttribute('aria-expanded', expanded);
});
let tokenCopyFeedback;
el('copy-token').addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = el('copy-token-status');
  clearTimeout(tokenCopyFeedback);
  delete button.dataset.copyState;
  status.textContent = '';
  button.disabled = true;
  try {
    const current = token();
    if (nativeHost) await nativeHost.postMessage({ action: 'copy-token', token: current });
    else await navigator.clipboard.writeText(current);
    button.dataset.copyState = 'done';
    status.textContent = button.title = '已复制记忆服务令牌';
  } catch {
    button.dataset.copyState = 'failed';
    status.textContent = button.title = '复制失败，请重试';
  } finally {
    button.disabled = false;
    tokenCopyFeedback = setTimeout(() => {
      delete button.dataset.copyState;
      button.title = '复制记忆服务令牌';
      status.textContent = '';
    }, 2500);
  }
});
el('new-token').addEventListener('click', () => {
  newToken();
  statusUsesDraft = true;
});
if (nativeHost) {
  el('app-mode').textContent = 'macOS 配置预览';
  for (const id of ['show-start-log', 'start-service', 'stop-service']) el(id).hidden = false;
  el('service-manual').hidden = true;
  el('start-service').addEventListener('click', startService);
  el('stop-service').addEventListener('click', stopService);
  el('show-start-log').addEventListener('click', async () => {
    report('service-log-status', '');
    try {
      const result = await nativeHost.postMessage({ action: 'show-start-log' });
      if (result.message) report('service-log-status', result.message);
    } catch { report('service-log-status', '无法打开日志。', true); }
  });
  window.fishServiceProgress = text => {
    if (!el('start-service').disabled) return;
    serviceStarting = true;
    serviceFeedback(text, 'starting');
  };
}
for (const [name, base] of Object.entries(defaultModelAddresses)) field(name).placeholder = base;
newToken();
refresh();
if (nativeHost || location.protocol !== 'file:') {
  const observer = new IntersectionObserver(([entry]) => {
    statusVisible = entry.isIntersecting;
    if (statusVisible) void readActiveModels();
    void refreshOverviewStatus();
    void refreshModelStatus();
  });
  observer.observe(el('overview-status'));
  document.addEventListener('visibilitychange', refreshOverviewStatus);
  const modelObserver = new IntersectionObserver(([entry]) => {
    modelStatusVisible = entry.isIntersecting;
    void refreshOverviewStatus();
    void refreshModelStatus();
  });
  modelObserver.observe(el('models'));
  document.addEventListener('visibilitychange', refreshModelStatus);
}
