window.createSetupModels = function (core, deps) {
  const { field, value, checked, usesVectorRecall, el, nativeHost, localModelHosts, report, showFields } = core;

  const deepSeekJudgeAddress = 'https://api.deepseek.com';
  const defaultModelAddresses = {
    embedUrl: 'http://127.0.0.1:18435/v1',
    rerankUrl: 'http://127.0.0.1:18436/v1',
  };
  const modelDefault = name => name === 'rerankUrl' && value('rerankProtocol') === 'chat'
    ? deepSeekJudgeAddress : defaultModelAddresses[name] || '';
  const effectiveAddress = name => {
    if (name === 'qdrantUrl') return deps.service.qdrantInputAddress();
    if (modelPickers.some(picker => picker.source === 'local' && name === picker.prefix + 'Url')) return value(name);
    return value(name) || modelDefault(name);
  };

  const embeddingPicker = { prefix: 'embed', model: 'embedModel', label: '嵌入', preferred: 'qwen3-embedding-8b', enabled: usesVectorRecall };
  const rerankingPicker = { prefix: 'rerank', model: 'rerankModel', label: '重排', preferred: 'deepseek-flash', enabled: () => checked('reranking') };
  const hostRerank = () => rerankingPicker.source === 'external' && value('rerankAuth') === 'host';
  let deployedRerankRoute;
  let rerankRouteChecked = false;
  let confirmedRerankProvider = '';
  const rerankTermsTarget = () => deployedRerankRoute?.chatApi?.provider || 'unspecified';
  function updateRerankRoute(route, checkedRoute) {
    deployedRerankRoute = route;
    rerankRouteChecked = checkedRoute;
    showHostRerank();
  }

  function showHostRerank() {
    const active = hostRerank();
    el('rerank-custom').hidden = active;
    showFields('rerank-host-options', active);
    if (!active) return;
    const route = deployedRerankRoute?.chatApi;
    const labels = { deepseek: 'DeepSeek', openai: 'OpenAI', gemini: 'Gemini', qwen: '千问' };
    const warning = el('rerank-host-warning');
    const info = el('rerank-host-info');
    warning.hidden = Boolean(route) || !rerankRouteChecked;
    info.hidden = !warning.hidden;
    if (warning.hidden) {
      const message = route
        ? (deployedRerankRoute.rerankAuth === 'host' ? '已应用' : '已读取，应用部署配置后生效') + ' · ' + (labels[route.provider] || route.provider) + ' / ' + route.model
        : '正在核对记忆服务提供的凭据信息…';
      if (info.textContent !== message) info.textContent = message;
    } else {
      const message = deployedRerankRoute && Object.hasOwn(deployedRerankRoute, 'chatApi')
        ? '宿主尚未提供可用的官方 API Key。请在对话宿主中配置共享，或选择「输入自定义」。'
        : '暂时无法从记忆服务核对凭据。请检查服务连接，并确认该版本支持共享对话 API Key。';
      const detail = warning.querySelector('p');
      if (detail.textContent !== message) detail.textContent = message;
    }
    const terms = field('rerankTerms');
    terms.checked = confirmedRerankProvider === rerankTermsTarget();
    if (terms.checked) terms.setCustomValidity('');
  }
  function checkHostRerankTerms() {
    if (!checked('reranking') || !hostRerank() || confirmedRerankProvider === rerankTermsTarget()) return;
    deps.openPane('models', false);
    field('rerankTerms').focus();
    field('rerankTerms').setCustomValidity('请先确认本次接入符合服务商条款。');
    field('rerankTerms').reportValidity();
    throw Error('请在「记忆重排」核对服务条款并勾选确认。');
  }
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
    deps.refresh();
  }

  function matchesModel(id, alias) {
    const name = id.split(/[/\\]/).pop().toLowerCase().replaceAll('_', '-');
    return name === alias || name.startsWith(alias + '-') || name.startsWith(alias + '.');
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

  function modelConnectionKey(picker) {
    return JSON.stringify([picker.source, effectiveAddress(picker.prefix + 'Url'), value(picker.prefix + 'Key')]);
  }

  function render(localLlama) {
    const vector = usesVectorRecall();
    el('short-query-option').hidden = vector || checked('reranking');
    field('rerankUrl').placeholder = modelDefault('rerankUrl');
    const usesDeepSeek = value('rerankProtocol') === 'chat' && effectiveAddress('rerankUrl').replace(/\/+$/, '') === deepSeekJudgeAddress;
    el('rerank-key-hint').textContent = usesDeepSeek ? 'DeepSeek 需要' : '按服务要求';
    showFields('embed-fields', vector);

    showFields('rank-fields', checked('reranking'));
    showHostRerank();
    for (const picker of modelPickers) {
      const card = el('models').querySelector('[data-role=' + picker.prefix + ']');
      const local = picker.source === 'local';
      const active = picker.enabled();
      card.querySelector('[data-external]').hidden = local;
      // Hidden URL fields still supply the active route to configuration export.
      for (const input of card.querySelectorAll('[data-external] input, [data-external] select')) input.disabled = local || (picker === rerankingPicker && hostRerank() && input.closest('#rerank-custom') !== null);
      card.querySelector('[data-local]').hidden = !local;
      card.querySelector('[data-api-health]').hidden = local || !active || (picker === rerankingPicker && hostRerank());
      el(picker.prefix + '-inactive').hidden = active;
      localLlama.show(picker.prefix, { local, active, base: picker.local.base });
    }
    updateModelPickers();
    updateDimensionDisplay();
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
      const reading = picker === embeddingPicker ? deps.modelStatus.embeddingReading : deps.modelStatus.rerankingReading;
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
    deps.refresh();
    try {
      const count = await testEmbedding(connection, id);
      if (connection.dimensionTest === probe) connection.testedDimensions.set(id, count);
    } catch (error) {
      if (connection.dimensionTest === probe) {
        connection.testedDimensions.delete(id);
        connection.dimensionError = { id, text: error.message || '测试嵌入失败。' };
      }
    } finally {
      if (connection.dimensionTest === probe) connection.dimensionTest = undefined;
      if (connection === embeddingPicker.connection) deps.refresh();
    }
  }

  async function discoverModels(picker, connection) {
    try {
      connection.base = deps.service.address(picker.prefix + 'Url');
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
    await deps.modelPreferencesReady;
    return Promise.all(pickers.filter(picker => picker.enabled() && !(picker === rerankingPicker && hostRerank()) && (picker.source === 'external' || picker.local.base)).map(picker => {
      const signature = modelConnectionKey(picker);
      const previous = picker.connection?.signature === signature ? picker.connection : undefined;
      if (!force && previous) return previous.task;
      const connection = { signature, key: value(picker.prefix + 'Key'), pending: true,
        message: '正在读取…', testedDimensions: previous?.testedDimensions ?? new Map() };
      picker.connection = connection;
      connection.task = discoverModels(picker, connection).finally(() => {
        connection.pending = false;
        if (connection === picker.connection) {
          deps.refresh();
          if (picker === embeddingPicker && !connection.failed) return testSelectedEmbedding();
        }
      });
      deps.refresh();
      return connection.task;
    }));
  }

  for (const picker of modelPickers) {
    for (const radio of field(picker.prefix + 'Source')) {
      radio.addEventListener('change', () => selectSource(picker, radio.value));
    }
    el(picker.prefix + '-detect').addEventListener('click', async () => {
      await readActiveModels(true, [picker]);
      if (picker === embeddingPicker && !picker.connection?.failed) await deps.modelStatus.recheckEmbeddingIdentity();
    });
  }

  el('test-dimensions').addEventListener('click', async () => {
    await testSelectedEmbedding();
    await deps.modelStatus.recheckEmbeddingIdentity();
  });

  for (const picker of modelPickers) {
    field(picker.model).addEventListener('change', () => {
      picker.preferred = value(picker.model);
      if (picker === embeddingPicker) void testSelectedEmbedding();
    });
  }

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

  field('rerankTerms').addEventListener('input', event => {
    confirmedRerankProvider = event.target.checked ? rerankTermsTarget() : '';
    event.target.setCustomValidity('');
  });
  field('rerankAuth').addEventListener('change', () => {
    rerankingPicker.connection = undefined;
    if (value('rerankModel')) rerankingPicker.preferred = value('rerankModel');
    field('rerankModel').replaceChildren();
  });
  field('rerankProtocol').addEventListener('change', () => {
    setRerankProtocol(value('rerankProtocol'));
    deps.refresh();
  });

  for (const [name, base] of Object.entries(defaultModelAddresses)) field(name).placeholder = base;

  return {
    render, modelDefault, effectiveAddress, embeddingPicker, rerankingPicker, hostRerank,
    updateRerankRoute,
    get confirmedRerankProvider() { return confirmedRerankProvider; },
    set confirmedRerankProvider(next) { confirmedRerankProvider = next; },
    showHostRerank,
    checkHostRerankTerms, modelPickers, externalConnection, applySource, readModelEndpoint,
    modelResponseError, modelLoading, localModelBase, updateModelPickers, preferModel, validDimensions,
    testEmbedding, updateDimensionDisplay, testSelectedEmbedding, readActiveModels,
  };
};
