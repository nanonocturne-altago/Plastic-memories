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
const effectiveAddress = name => value(name) || modelDefault(name);
const presets = {
  hypermode: {
    name: 'Hypermode', embedding: '8', reranker: '8',
    timing: { vectorMs: 2500, rerankMs: 10000, contextMs: 14000 },
  },
  lightweight: { name: 'Lightweight', embedding: '0.6', reranker: null, timing: defaultTiming },
};
let recallTiming = defaultTiming;
let dshRecallTimeoutOverride;
let installedDsh;
const embeddingPicker = { prefix: 'embed', model: 'embedModel', label: '嵌入', preferred: 'qwen3-embedding-8b', enabled: usesVectorRecall };
const rerankingPicker = { prefix: 'rerank', model: 'rerankModel', label: '重排', preferred: 'deepseek-flash', enabled: () => checked('reranking') };
const modelPickers = [embeddingPicker, rerankingPicker];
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
let rerankingReading;
const statusLabels = { off: '未启用', fault: '故障', connecting: '正在连接', starting: '准备中', ready: '工作正常',
  idle: '等待上线', partial: '部分在线', expired: '心跳过期' };
const overviewLights = document.querySelectorAll('#overview-status [data-light]:not(#overview-embed-light, #overview-recall-light)');
const modelLights = {
  embedding: el('embed-service-light'), reranking: el('rerank-service-light'), llama: el('llama-component-light'),
};
const localModelHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const envFields = ['token', 'companion', 'port', 'qdrantUrl', 'embedUrl', 'rerankUrl'];
const dshFields = ['token', 'serviceUrl', 'extractionModel'];
const paneFields = {
  service: ['runtime', 'port', 'qdrantUrl', 'qdrantKey'],
  models: ['recallMode', 'dimensions', 'embedUrl', 'embedKey', 'reranking', 'rerankProtocol', 'rerankUrl', 'rerankKey'],
  dsh: ['serviceUrl', 'token', 'captureTurns', 'extraction', 'extractionProvider', 'extractionModel'],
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
  if (id === 'models') void readActiveModels();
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

function overviewEmbeddingStatus() {
  if (!usesVectorRecall()) return { state: 'off', detail: '仅关键词召回无需嵌入。' };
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
  displayStatusLight(el('overview-embed-light'), overviewEmbeddingStatus());
  displayStatusLight(el('overview-recall-light'), overviewRecallStatus());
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
  displayRuntime(result);
}

async function refreshOverviewStatus() {
  clearTimeout(statusTimer);
  if (!statusVisible || document.hidden || statusPending) return;
  statusPending = true;
  const request = overviewStatusRequest();
  const requestKey = JSON.stringify(request);
  if (requestKey !== statusRequestKey) {
    statusRequestKey = requestKey;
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
    if (statusVisible && !document.hidden) statusTimer = setTimeout(refreshOverviewStatus, 4000);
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
  field('rerankUrl').placeholder = modelDefault('rerankUrl');
  const usesDeepSeek = value('rerankProtocol') === 'chat' && effectiveAddress('rerankUrl').replace(/\/+$/, '') === deepSeekJudgeAddress;
  el('rerank-key-hint').textContent = usesDeepSeek ? 'DeepSeek 需要' : '按服务要求';
  showFields('embed-fields', vector);
  el('embed-inactive').hidden = vector;
  showFields('rank-fields', checked('reranking'));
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
  const dimension = value('dimensions');
  el('summary-embed').textContent = vector
    ? `${value('embedModel').split(/[/\\]/).pop() || '未识别到模型'} · ${dimension ? dimension + ' 维' : '维度未知'}` : '未启用';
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

function applyPreset(preset) {
  field('recallMode').value = 'hybrid';
  if (preset.reranker && value('rerankProtocol') !== 'rerank') setRerankProtocol('rerank');
  field('reranking').checked = preset.reranker !== null;
  preferModel(embeddingPicker, `qwen3-embedding-${preset.embedding}b`);
  if (preset.reranker) preferModel(rerankingPicker, `qwen3-reranker-${preset.reranker}b`);
  recallTiming = preset.timing;
  dshRecallTimeoutOverride = preset.timing.contextMs;
  report('preset-status', '已应用 ' + preset.name + '。');
  refresh();
  void readActiveModels();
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
    FISH_MEMORY_TOKEN: token(),
    FISH_MEMORY_COMPANION: memoryPools.state.pools[0],
    FISH_MEMORY_POOLS: memoryPools.state.pools.join(','),
    FISH_MEMORY_PORT: String(field('port').valueAsNumber),
    FISH_MEMORY_QDRANT_URL: serviceAddress('qdrantUrl') || qdrantDefault(value('runtime') === 'compose'),
    FISH_MEMORY_QDRANT_KEY: value('qdrantKey'),
    FISH_MEMORY_EMBED_URL: vector ? serviceAddress('embedUrl') : '',
    FISH_MEMORY_EMBED_MODEL: value('embedModel'),
    FISH_MEMORY_EMBED_DIM: value('dimensions') || '4096',
    FISH_MEMORY_EMBED_KEY: vector ? value('embedKey') : '',
    FISH_MEMORY_VECTOR_TIMEOUT_MS: String(recallTiming.vectorMs),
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
    captureTurns: checked('captureTurns'), extraction,
  };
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
    ['reranking', 'captureTurns', 'extraction'].includes(name) ? checked(name) : value(name)]));
  if (pane === 'models') {
    for (const picker of modelPickers) settings[picker.model] = value(picker.model) || picker.preferred || '';
    settings.recallTiming = recallTiming;
    if (dshRecallTimeoutOverride !== undefined) settings.dshRecallTimeoutMs = dshRecallTimeoutOverride;
  }
  return settings;
}

function restorePaneSettings() {
  const preferences = memoryPools.state.preferences ?? {};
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
    for (const picker of modelPickers) {
      const id = preferences.models[picker.model];
      if (typeof id === 'string' && id) preferModel(picker, id);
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
  const status = `save-${pane}-status`;
  savingPane = true;
  button.disabled = true;
  report(status, '正在保存…');
  let saved = false;
  try {
    await memoryPools.flush();
    const preferences = settingsSnapshot(pane);
    const managedConfig = pane === 'dsh' && memoryPools.managedDsh ? dshSettings(sessions()) : null;
    const state = await memoryPools.save(state => {
      state.preferences = { ...state.preferences, [pane]: preferences };
    }, false);
    saved = true;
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
    button.disabled = false;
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
  const { key, id, dimensions, configured, tested } = settings;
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
    if (dimensions && Number.isInteger(actual) && actual !== dimensions) {
      return { state: 'fault', detail: `模型报告 ${actual} 维，当前设置为 ${dimensions} 维。` };
    }
    return { state: 'ready', detail: '所选模型可用。', dimensions: actual };
  } catch {
    return { state: 'fault', detail: '模型服务地址无效、无法连接或返回无效数据。' };
  }
}

async function probeLlama(services, readHealth) {
  const readings = await Promise.all(services.map(async service => {
    try {
      const base = localModelBase(service.base);
      if (!base) return { state: 'off' };
      const { code, body } = await readHealth(base, service.key);
      if (code === 200 && body?.status === 'ok') return { state: 'ready' };
      if (code === 503 && modelLoading(body)) return { state: 'starting', detail: 'llama.cpp 正在加载模型。' };
      const detail = code === 200 ? 'llama.cpp 健康接口返回了无效数据。' : modelResponseError(code);
      return { state: 'fault', detail };
    } catch {
      return { state: 'fault', detail: '无法连接配置的本机 llama.cpp 服务。' };
    }
  }));
  return readings.find(reading => reading.state === 'fault')
    || readings.find(reading => reading.state === 'starting')
    || readings.find(reading => reading.state === 'ready')
    || { state: 'off' };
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
    llama: [embedding ? embed : null, reranking && value('rerankProtocol') === 'rerank' ? rerank : null]
      .filter(Boolean).map(({ base, key }) => ({ base, key })),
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
      const reading = await (name === 'llama' ? probeLlama(config, readHealth) : probeModel(config, readHealth));
      if (settings !== modelSettings) return;
      displayStatusLight(modelLights[name], reading);
      if (name === 'embedding') {
        embeddingReading = reading;
        if (validDimensions(reading.dimensions) && !config.dimensions && embeddingPicker.connection?.models?.has(config.id)) {
          embeddingPicker.connection.models.set(config.id, reading.dimensions);
          refresh();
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
  return JSON.stringify([effectiveAddress(picker.prefix + 'Url'), value(picker.prefix + 'Key')]);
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
  }
  const active = modelPickers.filter(picker => picker.enabled());
  el('detect').disabled = !active.length || active.some(picker => picker.connection?.pending);
  const messages = active.filter(picker => picker.connection?.message)
    .map(picker => `${picker.label}：${picker.connection.message}`);
  report('detection', messages.join('\n') || '读取已启用的嵌入和重排模型。',
    active.some(picker => picker.connection?.failed));
}

function chooseDiscoveredModel(picker) {
  const connection = picker.connection;
  const ids = [...connection.models.keys()];
  const select = field(picker.model);
  const current = select.value;
  const preferred = picker.preferred;
  const matching = preferred ? ids.filter(id => matchesModel(id, preferred)) : [];
  const choices = matching.length ? matching : ids;
  const id = choices.includes(current) ? current : choices[0];
  select.replaceChildren(...ids.map(candidate => new Option(candidate, candidate)));
  select.value = id;
  const description = ids.length === 1 ? '已自动选择服务提供的模型。' : `已读取 ${ids.length} 个模型，可在列表中选择。`;
  connection.message = preferred && !matching.length ? `服务未提供预设模型。${description}` : description;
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
  const dimensions = validDimensions(reported) ? reported : connection?.testedDimensions.get(id);
  const testing = connection?.dimensionTest?.id === id;
  const problem = connection?.dimensionError?.id === id ? connection.dimensionError.text : '';
  field('dimensions').value = dimensions ?? '';
  el('dimensions-display').value = dimensions ? `${dimensions} 维`
    : testing ? '正在测试向量维度…' : '维度未知，请点击测试';
  el('test-dimensions').hidden = Boolean(dimensions);
  el('test-dimensions').disabled = testing || connection?.pending || !connection?.base || !id;
  el('dimensions-error').textContent = problem;
  el('dimensions-error').hidden = !problem;
}

async function testSelectedEmbedding() {
  if (!usesVectorRecall() || el('test-dimensions').disabled || el('test-dimensions').hidden) return;
  const connection = embeddingPicker.connection;
  const id = value('embedModel');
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

function readActiveModels(force = false) {
  return Promise.all(modelPickers.filter(picker => picker.enabled()).map(picker => {
    const signature = modelConnectionKey(picker);
    const previous = picker.connection?.signature === signature ? picker.connection : undefined;
    if (!force && previous) return previous.task;
    const connection = { signature, key: value(picker.prefix + 'Key'), pending: true,
      message: '正在读取…', testedDimensions: previous?.testedDimensions ?? new Map() };
    picker.connection = connection;
    connection.task = discoverModels(picker, connection).finally(() => {
      connection.pending = false;
      if (connection === picker.connection) refresh();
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

void memoryPools.ready.then(restorePaneSettings);
for (const button of document.querySelectorAll('[data-save-pane]')) {
  button.addEventListener('click', () => void savePane(button));
}

el('detect').addEventListener('click', () => void readActiveModels(true));
el('test-dimensions').addEventListener('click', testSelectedEmbedding);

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
for (const button of document.querySelectorAll('[data-preset]')) {
  button.addEventListener('click', () => applyPreset(presets[button.dataset.preset]));
}

for (const picker of modelPickers) {
  field(picker.model).addEventListener('change', () => {
    picker.preferred = undefined;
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
    void refreshModelStatus();
  });
  modelObserver.observe(el('models'));
  document.addEventListener('visibilitychange', refreshModelStatus);
}
