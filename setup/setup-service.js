window.createSetupService = function (core, deps) {
  const { field, value, checked, usesVectorRecall, el, nativeHost, report, localServiceUrl, dotenv, validToken } = core;

  const envFields = ['localToken', 'companion', 'port', 'qdrantPort', 'qdrantUrl', 'embedUrl', 'rerankUrl'];
  const dshFields = ['token', 'serviceUrl', 'extractionModel'];
  const defaultQdrantAddress = 'http://127.0.0.1:16333';
  const composeQdrantAddress = 'http://qdrant:6333';
  let qdrantLocalHost = '127.0.0.1';

  let serviceStarting = false;

  let runningMemoryPort;

  function qdrantDefault(compose) {
    return !compose && usesVectorRecall() ? defaultQdrantAddress : '';
  }

  function qdrantInputAddress() {
    if (!field('qdrantUrl').disabled) return value('qdrantUrl');
    const port = value('qdrantPort');
    return port ? `http://${qdrantLocalHost}:${Number(port)}` : '';
  }

  function setQdrantMode(custom) {
    const port = field('qdrantPort'), url = field('qdrantUrl');
    port.disabled = port.hidden = custom;
    url.disabled = url.hidden = !custom;
    el('qdrant-port-label').hidden = el('qdrant-port-help').hidden = custom;
    el('qdrant-url-label').hidden = el('qdrant-url-help').hidden = !custom;
    el('toggle-qdrant-url').textContent = custom ? '使用本机端口' : '使用自定义地址';
    el('toggle-qdrant-url').setAttribute('aria-expanded', String(custom));
    el('qdrant-field-error').hidden = true;
    for (const input of [port, url]) {
      input.setCustomValidity('');
      input.removeAttribute('aria-invalid');
    }
  }

  function restoreQdrantAddress(raw) {
    const local = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(raw);
    const isLocal = local && (!local[2] || (+local[2] >= 1 && +local[2] <= 65535));
    qdrantLocalHost = isLocal ? local[1] : '127.0.0.1';
    field('qdrantPort').value = isLocal ? String(Number(local[2] || 80)) : '';
    field('qdrantUrl').value = isLocal ? '' : raw;
    setQdrantMode(Boolean(raw && !isLocal));
  }

  function qdrantInputError() {
    const port = field('qdrantPort');
    if (!port.disabled) {
      if (port.validity.badInput || (port.value && (!/^\d+$/.test(port.value) || port.valueAsNumber < 1 || port.valueAsNumber > 65535))) {
        return '实例端口须为 1–65535 的整数。';
      }
    } else {
      try { if (address('qdrantUrl')) return ''; } catch { /* Report a single inline field error. */ }
      return '请填写有效的 HTTP(S) 地址，API Key 请填在单独的字段中。';
    }
    return '';
  }

  function qdrantEnvAddress() {
    return serviceAddress('qdrantUrl') || qdrantDefault(value('runtime') === 'compose');
  }

  function refreshServiceGuide(compose) {
    const fallback = qdrantDefault(compose);
    field('qdrantPort').placeholder = fallback ? new URL(fallback).port : '可留空';
    el('qdrant-port-help').textContent = compose ? '填写宿主机上的实例端口。留空使用 Compose 内置的 Qdrant。'
      : fallback ? '本机专用实例默认使用 16333，可按实际端口修改。' : '填写本机专用实例的端口。仅用关键词召回时可留空。';
    const error = qdrantInputError();
    const endpoint = error ? '' : qdrantEnvAddress();
    el('qdrant-address-preview').textContent = error ? '待填写有效配置' : endpoint || (compose ? composeQdrantAddress : '未配置');
    el('summary-qdrant').textContent = error ? '检查实例配置' : endpoint ? new URL(endpoint).host
      : compose ? '独立 Compose 服务' : '未配置 Qdrant';

    const portable = !compose && deps.memoryPools.portableWindows;
    const location = portable ? '本份便携目录的 profile\\fish-memory.env' : compose ? 'compose.yaml 同目录的 fish-memory.env' : '项目目录的 fish-memory.env';
    el('guide-env-location').textContent = '在「导出与备份」导出服务配置，保存到' + location + '。';
    el('export-env-location').textContent = portable ? '放入便携目录的 profile 文件夹' : compose ? '与 compose.yaml 放在同一目录' : '放入项目目录';
    el('guide-start-step').textContent = portable ? '在旧启动窗口输入 Q 并回车，然后双击下列文件。' : '在该目录打开终端，运行下列命令。';
    let command = portable ? 'Start Plastic memories.cmd' : 'npm ci\nnode --env-file=fish-memory.env src/server.mjs';
    if (compose) {
      command = 'docker compose --env-file fish-memory.env up -d --build';
      if (qdrantInputAddress()) command += ' memory';
    }
    el('service-start-command').textContent = command;
    const base = localServiceUrl();
    el('service-health-url').textContent = base ? base + '/healthz' : '设置有效端口后显示';
  }

  function address(name) {
    const raw = deps.models.effectiveAddress(name);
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

  async function serviceConfig() {
    await deps.memoryPools.flush();
    await deps.models.readActiveModels();
    deps.models.checkHostRerankTerms();
    const vector = usesVectorRecall();
    if (vector && !value('embedModel')) {
      throw new Error('请检查嵌入服务设置，并点击「读取模型」。');
    }
    if (vector && !deps.models.validDimensions(Number(value('dimensions')))) {
      throw new Error('请在「记忆嵌入」点击「测试」确认向量维度后再保存。');
    }
    if (checked('reranking') && !deps.models.hostRerank() && !value('rerankModel')) {
      throw new Error('请检查重排服务设置，并点击「读取模型」。');
    }
    const vars = {
      ...(typeof deps.memoryPools.windowsSystemCa === 'boolean' && value('runtime') === 'node'
        ? { FISH_MEMORY_WINDOWS_SYSTEM_CA: checked('windowsSystemCa') ? '1' : '0' } : {}),
      FISH_MEMORY_TOKEN: validToken(value('localToken')),
      FISH_MEMORY_COMPANION: deps.memoryPools.state.pools[0],
      FISH_MEMORY_POOLS: deps.memoryPools.state.pools.join(','),
      FISH_MEMORY_PORT: String(field('port').valueAsNumber),
      FISH_MEMORY_QDRANT_URL: qdrantEnvAddress(),
      FISH_MEMORY_QDRANT_KEY: value('qdrantKey'),
      ...(deps.memoryPools.deployment?.qdrantBm25 === false ? { FISH_MEMORY_QDRANT_BM25: '0' } : {}),
      FISH_MEMORY_EMBED_URL: vector ? serviceAddress('embedUrl') : '',
      FISH_MEMORY_EMBED_MODEL: value('embedModel'),
      FISH_MEMORY_EMBED_DIM: value('dimensions') || '4096',
      FISH_MEMORY_EMBED_GGUF_SHA256: vector && deps.models.embeddingPicker.source === 'local' ? deps.models.embeddingPicker.local.sha256 || '' : '',
      FISH_MEMORY_EMBED_KEY: vector ? value('embedKey') : '',
      FISH_MEMORY_VECTOR_TIMEOUT_MS: String(deps.settings.recallTiming.vectorMs),
      FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES: checked('shortQueries') ? '1' : '0',
      FISH_MEMORY_RERANK_AUTH: checked('reranking') && deps.models.hostRerank() ? 'host' : 'custom',
      FISH_MEMORY_RERANK_URL: checked('reranking') && !deps.models.hostRerank() ? serviceAddress('rerankUrl') : '',
      FISH_MEMORY_RERANK_MODEL: deps.models.hostRerank() ? '' : value('rerankModel'),
      FISH_MEMORY_RERANK_PROTOCOL: deps.models.hostRerank() ? 'chat' : value('rerankProtocol'),
      FISH_MEMORY_RERANK_KEY: checked('reranking') && !deps.models.hostRerank() ? value('rerankKey') : '',
      FISH_MEMORY_RERANK_TIMEOUT_MS: String(deps.settings.recallTiming.rerankMs),
    };
    const result = Object.entries(vars).map(([key, val]) => `${key}=${dotenv(val)}`).join('\n');
    return `${result}\n`;
  }

  function validateServiceFields() {
    const input = field('port');
    const valid = /^\d+$/.test(input.value) && Number.isInteger(input.valueAsNumber) && input.valueAsNumber >= 1 && input.valueAsNumber <= 65535;
    el('service-port-error').textContent = valid ? '' : '服务端口须为 1–65535 的整数。';
    el('service-port-error').hidden = valid;
    input.setAttribute('aria-invalid', String(!valid));
    return validateFields(['port', 'qdrantPort', 'qdrantUrl']) && valid;
  }
  field('port').addEventListener('input', () => {
    el('service-port-error').hidden = true;
    field('port').removeAttribute('aria-invalid');
  });
  el('toggle-qdrant-url').addEventListener('click', () => {
    const url = field('qdrantUrl'), custom = url.disabled;
    if (custom && !url.value) url.value = qdrantInputAddress();
    setQdrantMode(custom);
    deps.refresh();
    (custom ? url : field('qdrantPort')).focus();
  });
  for (const input of [field('qdrantPort'), field('qdrantUrl')]) input.addEventListener('input', () => {
    input.setCustomValidity('');
    input.removeAttribute('aria-invalid');
    el('qdrant-field-error').hidden = true;
  });

  function validateFields(names) {
    for (const name of names) {
      const input = field(name);
      if (!['localToken', 'token', 'serviceUrl', 'embedUrl', 'rerankUrl', 'extractionModel'].includes(name)) continue;
      let message = '';
      if (!input.matches(':disabled')) {
        try {
          if (name === 'token' || name === 'localToken') validToken(value(name));
          else if (name === 'extractionModel') {
            if (!value(name)) message = '请填写提取模型 ID。';
          } else address(name);
        } catch {
          message = (name === 'token' || name === 'localToken') ? '令牌需要 24–256 个 ASCII 非空白字符。' : '请填写 HTTP(S) 服务地址，密钥请填在独立字段。';
        }
      }
      input.setCustomValidity(message);
      input.setAttribute('aria-invalid', String(!input.checkValidity()));
    }
    if (names.includes('qdrantUrl')) {
      const error = qdrantInputError();
      const input = field('qdrantUrl').disabled ? field('qdrantPort') : field('qdrantUrl');
      input.setCustomValidity(error);
      input.setAttribute('aria-invalid', String(Boolean(error)));
      el('qdrant-field-error').textContent = error;
      el('qdrant-field-error').hidden = !error;
    }
    const fieldToCorrect = names.map(field).find(input => !input.checkValidity());
    if (fieldToCorrect) {
      deps.openPane(fieldToCorrect.closest('.pane').id, false);
      if (fieldToCorrect.closest('#agent-connection-editor')) deps.agent.setConnectionEditor(true);
      fieldToCorrect.focus();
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

  let servicePoll, serviceReading = 0;
  async function refreshServiceState() {
    clearTimeout(servicePoll);
    const ticket = ++serviceReading;
    if (el('service').hidden || document.hidden) return;
    await deps.memoryPools.ready;
    if (ticket !== serviceReading) return;
    const connection = deps.memoryPools.serviceConnection(), deployment = deps.memoryPools.deployment;
    el('deployment-address').textContent = connection?.serviceUrl || '';
    let state = 'off', text = '尚未配置服务', pending = false;
    if (connection) {
      try {
        const live = await deps.memoryPools.request('memory', { operation: 'status', args: {}, dshConfig: connection });
        if (typeof live.companion !== 'string' || !live.vector) throw new Error();
        state = 'ready';
        text = '运行中';
        pending = Boolean(deployment?.modifiedAt > Date.parse(live.startedAt));
      } catch {
        state = deployment?.stopped ? 'off' : 'fault';
        text = deployment?.stopped ? '已关闭' : '未能连接或验证服务';
      }
    }
    if (ticket !== serviceReading || el('service').hidden || document.hidden) return;
    const changed = el('deployment-light').dataset.state !== state;
    el('deployment-light').dataset.state = state;
    el('deployment-state').textContent = text;
    el('deployment-pending').hidden = !pending;
    if (!el('start-service').disabled) el('stop-service').disabled = state === 'off';
    if (changed) void deps.layerOverview.refresh();
    servicePoll = setTimeout(refreshServiceState, 4000);
  }
  document.addEventListener('visibilitychange', refreshServiceState);

  function setServiceButtonsBusy(busy) {
    el('start-service').disabled = busy;
    el('stop-service').disabled = busy;
  }

  async function startService() {
    if (!nativeHost || deps.settings.savingPane || el('start-service').disabled || !validateServiceFields() || !validateFields(envFields)) return;
    setServiceButtonsBusy(true);
    report('service-log-status', '');
    serviceFeedback('正在准备部署…', 'off');
    const draftToken = value('localToken');
    const previousToken = deps.memoryPools.deployment?.connection?.token;
    try {
      const content = await serviceConfig();
      if (!validateFields(envFields)) return;
      const names = [...deps.memoryPools.state.pools];
      const preferences = deps.settings.settingsSnapshot('service');
      const result = await nativeHost.postMessage({
        action: 'start-service', preferences, mode: value('runtime'), port: field('port').valueAsNumber, content,
        chooseDirectory: el('select-deployment').checked,
        expectedLocalToken: previousToken && previousToken !== draftToken ? previousToken : undefined,
      });
      if (result.cancelled) serviceFeedback('已取消启动。', 'off');
      else if (result.error) serviceFeedback(result.error, 'fault');
      else {
        el('select-deployment').checked = false;
        const serviceUrl = localServiceUrl(result.port);
        runningMemoryPort = result.port;
        const connection = { serviceUrl, token: result.token };
        deps.memoryPools.deployment = { ...result.deployment, connection };
        if (result.state) deps.memoryPools.state = result.state;
        if (value('localToken') === draftToken) field('localToken').value = result.token;
        if (value('connectionMode') === 'local') deps.agent.agentConnectionChanged();
        let feedback = '已保存配置，记忆服务已运行。';
        if (result.alreadyRunning) {
          feedback = result.configurationSaved
            ? '已保存配置，服务将在下次启动时应用。'
            : '记忆服务正在运行，磁盘配置与本次设置一致。';
        }
        try {
          await deps.memoryPools.activatePools(connection, names);
          serviceFeedback(feedback + (result.preferenceError || ''), result.preferenceError ? 'warning' : 'ready');
        } catch (error) {
          serviceFeedback(feedback + (result.preferenceError || '') + (error.message || '无法同步记忆池。'), 'fault');
        }
      }
    } catch (error) {
      serviceFeedback(error.message || '无法启动记忆服务。', 'fault');
    } finally {
      serviceStarting = false;
      void refreshServiceState();
      void deps.layerOverview.refresh();
      setServiceButtonsBusy(false);
      deps.refresh();
      void deps.overview.refreshOverviewStatus();
    }
  }

  async function stopService() {
    if (!nativeHost || el('stop-service').disabled) return;
    setServiceButtonsBusy(true);
    serviceFeedback('正在关闭记忆服务…', 'starting');
    try {
      const result = await nativeHost.postMessage({ action: 'stop-service' });
      runningMemoryPort = result.port;
      if (deps.memoryPools.deployment) deps.memoryPools.deployment.stopped = true;
      serviceFeedback(result.alreadyStopped ? '记忆服务当前已关闭。' : '已关闭记忆服务。', 'off');
    } catch (error) {
      serviceFeedback(error.message || '无法关闭记忆服务。', 'fault');
    } finally {
      setServiceButtonsBusy(false);
      void refreshServiceState();
      void deps.layerOverview.refresh();
      void deps.overview.refreshOverviewStatus();
    }
  }

  el('service-guide-toggle').addEventListener('click', event => {
    const steps = el('service-guide-steps');
    const expanded = steps.hidden;
    steps.hidden = !expanded;
    event.currentTarget.setAttribute('aria-expanded', expanded);
  });

  if (nativeHost) {
    el('select-deployment-row').hidden = false;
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

  return {
    envFields, dshFields,
    get serviceStarting() { return serviceStarting; },
    get runningMemoryPort() { return runningMemoryPort; },
    set runningMemoryPort(next) { runningMemoryPort = next; },
    qdrantInputAddress,
    restoreQdrantAddress, refreshServiceGuide, address, serviceAddress, serviceConfig,
    validateServiceFields, validateFields, refreshServiceState, setServiceButtonsBusy,
  };
};
