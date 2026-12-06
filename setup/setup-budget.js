window.createSetupBudget = function ({ el, report }, { pools, connection, viewer }) {
  const get = id => el('budget-' + id);
  const picker = get('pool'), preset = get('rp-preset');
  const fields = {
    recallCount: '普通记忆条数', recallChars: '普通记忆字数',
    openCount: '未完成约定条数', openChars: '未完成约定字数', evidenceChars: '附带原句证据字数',
  };
  const presets = {
    balanced: { recallCount: 7, recallChars: 1350, openCount: 5, openChars: 550, evidenceChars: 900 },
    conservative: { recallCount: 6, recallChars: 1200, openCount: 5, openChars: 500, evidenceChars: 800 },
  };
  const modes = ['roleplay', 'real'];
  const input = (mode, key) => get(mode + '-' + key);
  let target, signature, activePool, snapshot, busy = false;
  const status = (message, error = false) => report('budget-status', message, error);

  for (const mode of modes) {
    for (const [key, title] of Object.entries(fields)) {
      const label = document.createElement('label'), caption = document.createElement('span');
      const node = document.createElement('input');
      label.className = 'preference';
      caption.textContent = title;
      node.type = 'number'; node.required = true; node.step = '1';
      node.id = 'budget-' + mode + '-' + key;
      label.append(caption, node);
      get(mode).append(label);
    }
  }

  function render() {
    if (snapshot) presets.relaxed = snapshot.defaults.roleplay;
    for (const mode of modes) {
      for (const [key, title] of Object.entries(fields)) {
        const node = input(mode, key);
        node.value = snapshot?.[mode][key] ?? '';
        if (snapshot) {
          const [min, max] = snapshot.bounds[key];
          node.min = min; node.max = max;
          node.previousElementSibling.textContent = title + '（' + min + '–' + max + '）';
        }
      }
    }
    preset.value = Object.keys(presets).find(name =>
      snapshot && Object.keys(fields).every(key => presets[name][key] === snapshot.roleplay[key])) ?? 'custom';
  }

  function buttons() {
    get('controls').disabled = get('save').disabled = get('reset').disabled = busy || !snapshot;
    get('refresh').disabled = busy || !target;
  }

  async function operate(args, message) {
    if (busy || !target) return;
    const dest = target;
    busy = true; buttons(); status('正在访问记忆服务…');
    try {
      const state = await dest.read('recallBudget', args);
      if (target !== dest) return;
      snapshot = state; render(); status(message);
    } catch (error) {
      if (target !== dest) return;
      if (args.action === 'get') { snapshot = null; render(); }
      status(error.message || '无法连接记忆服务，请刷新重试。', true);
    } finally {
      if (target === dest) { busy = false; buttons(); }
    }
  }

  function sync() {
    const { pools: names, activePool: active } = pools.state;
    if (JSON.stringify([...picker.options].map(o => o.value)) !== JSON.stringify(names)) {
      const previous = picker.value;
      picker.replaceChildren(...names.map(name => new Option(name, name)));
      picker.value = names.includes(previous) ? previous : active;
    }
    if (activePool !== active) { activePool = active; picker.value = active; }
    const live = connection(), hidden = el('models').hidden;
    const key = JSON.stringify([picker.value, live.serviceUrl, live.token, hidden]);
    if (key === signature) return;
    signature = key;
    target = !hidden && picker.value && live.serviceUrl && live.token ? viewer.layerTarget(live, picker.value) : null;
    snapshot = null; busy = false; render(); buttons();
    if (target) void operate({ action: 'get' }, '');
    else status(hidden ? '' : '请先连接记忆服务并选择记忆池。');
  }

  picker.addEventListener('change', sync);
  get('refresh').addEventListener('click', () => void operate({ action: 'get' }, '已刷新。'));
  get('reset').addEventListener('click', () => void operate({ action: 'reset' }, '已恢复本池两种模式的默认预算。'));
  preset.addEventListener('change', () => {
    if (preset.value !== 'custom') {
      for (const [key, value] of Object.entries(presets[preset.value])) input('roleplay', key).value = value;
    }
  });
  get('roleplay').addEventListener('input', () => { preset.value = 'custom'; });
  get('save').addEventListener('click', () => {
    const args = { action: 'save' };
    for (const mode of modes) {
      const values = {};
      for (const key of Object.keys(fields)) {
        const node = input(mode, key);
        if (!node.validity.valid) {
          node.closest('details').open = true;
          node.reportValidity(); return;
        }
        values[key] = node.valueAsNumber;
      }
      if (Object.keys(fields).some(key => snapshot[mode][key] !== values[key])) args[mode] = values;
    }
    void operate(args, '已保存，下一轮聊天使用新预算。');
  });
  return { sync };
};
