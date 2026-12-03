window.createSetupLexicon = function (core, { pools, connection, viewer }) {
  const { el, report, nativeHost, downloadFile } = core;
  const get = name => el('lexicon-' + name);
  const status = (message, error = false) => report('lexicon-status', message, error);
  let appliedPool, target, signature, snapshot, busy = false;
  const caption = pack => pack.name + ' · ' + pack.id + ' v' + pack.version;
  const selected = () => snapshot?.versions[get('versions').selectedIndex];

  function buttons() {
    const available = Boolean(snapshot) && !busy, draft = available && snapshot.draft;
    const active = available && snapshot.active, version = available && selected();
    const query = Boolean(get('query').value.trim());
    for (const [name, enabled] of Object.entries({
      stage: available && get('json').value.trim(), import: available, reload: !busy,
      'export-active': active, deactivate: active, versions: version, 'export-version': version,
      rollback: version && (active?.id !== version.id || active?.version !== version.version),
      preview: draft && query, 'preview-version': version && query, activate: draft, discard: draft, 'export-draft': draft,
    })) get(name).disabled = !enabled;
    for (const input of get('entries').querySelectorAll('input')) input.disabled = !available;
  }

  function render() {
    const active = snapshot?.active, draft = snapshot?.draft;
    get('active').textContent = !snapshot ? '' : active
      ? '当前生效 · ' + caption(active) + ' · ' + (active.count - active.disabledEntries.length) + '/' + active.count + ' 条启用' +
        (snapshot.fromStatic ? ' · 来自静态文件' : '') : '当前池未启用查询词表。';
    get('draft').textContent = !snapshot ? '' : draft ? '待启用草稿 · ' + caption(draft) : '当前池没有待启用草稿。';
    get('entries').replaceChildren(...(active?.entries ?? []).map(entry => {
      const label = document.createElement('label'), input = document.createElement('input'), text = document.createElement('span');
      label.className = 'preference';
      input.type = 'checkbox'; input.className = 'switch'; input.checked = !active.disabledEntries.includes(entry.id);
      text.textContent = entry.id + ' · ' + entry.aliases.join('、') + ' → ' + entry.addSearchTerms.join('、');
      input.addEventListener('change', () => {
        const enabled = input.checked;
        input.checked = !enabled;
        void change('toggle', { entryId: entry.id, enabled }, '已更新词条状态。');
      });
      label.append(text, input);
      return label;
    }));
    const versions = get('versions'), previous = versions.value;
    versions.replaceChildren(...(snapshot?.versions ?? []).map(p => new Option(caption(p), p.id + ':' + p.version)));
    if ([...versions.options].some(o => o.value === previous)) versions.value = previous;
    buttons();
  }

  function sync(force = false) {
    const picker = get('pool'), { activePool, pools: names } = pools.state;
    if (JSON.stringify([...picker.options].map(o => o.value)) !== JSON.stringify(names)) {
      const previous = picker.value;
      picker.replaceChildren(...names.map(name => new Option(name, name)));
      picker.value = names.includes(previous) ? previous : activePool;
    }
    if (activePool !== appliedPool) { appliedPool = activePool; picker.value = activePool; }
    const live = connection(), dest = viewer.layerTarget(live, picker.value);
    const key = JSON.stringify([picker.value, dest.scope, live.serviceUrl, live.token, el('models').hidden]);
    if (!force && key === signature) return;
    const changed = key !== signature;
    signature = key;
    target = dest;
    snapshot = null; busy = false;
    if (changed) { get('json').value = ''; get('query').value = ''; }
    get('result').replaceChildren();
    get('scope').textContent = dest.label;
    render();
    if (!el('models').hidden) void operate(async read => {
      const state = await read({ action: 'get' });
      if (target === dest) { snapshot = state; render(); status(''); }
    }, '正在读取词表…');
  }

  async function operate(work, message) {
    if (busy || !target) return;
    const dest = target;
    busy = true; buttons(); status(message);
    try { await work(args => dest.read('queryLexicon', args), dest); }
    catch (error) {
      if (dest !== target) return;
      if (error.status === 409) {
        get('result').replaceChildren();
        snapshot = null;
        try {
          const latest = await dest.read('queryLexicon', { action: 'get' });
          if (dest === target) snapshot = latest;
        } catch { /* Refresh is available for a disconnected service. */ }
        if (dest !== target) return;
        render();
      }
      status(error.message || String(error), true);
    } finally { if (dest === target) { busy = false; buttons(); } }
  }

  async function change(action, args, message, fileText) {
    const rev = snapshot.configRev;
    await operate(async (read, dest) => {
      if (fileText) {
        const text = await fileText();
        if (dest !== target) return;
        if (text === undefined) { status('已取消导入。'); return; }
        args = { text };
      }
      const state = await read({ action, expectedConfigRev: rev, ...args });
      if (dest !== target) return;
      snapshot = state;
      get('result').replaceChildren();
      if (action === 'stage') get('json').value = '';
      render(); status(message);
    }, '正在更新词表…');
  }

  function versionArgs() { const { id, version } = selected(); return { id, version }; }
  function line(parent, tag, text) {
    const node = document.createElement(tag); node.textContent = text; parent.append(node);
  }
  function display(result) {
    const panel = get('result'); panel.replaceChildren();
    for (const [name, trace] of [['当前配置', result.current], ['试跑版本', result.candidate]]) {
      line(panel, 'p', name + ' · 命中条目：' + (trace?.matchedEntryIds.join('、') || '无') +
        ' · 追加词：' + (trace?.addedTerms.join('、') || '无'));
    }
    for (const [name, diff] of [['新增', result.added], ['消失', result.removed]]) {
      line(panel, 'strong', name + '事实 ' + diff.facts.length + ' · 证据 ' + diff.evidence.length);
      for (const fact of diff.facts) line(panel, 'p', fact.key + ' · ' + fact.text);
      for (const e of diff.evidence) line(panel, 'p', [e.key, e.turnId || e.documentId, e.quote || e.status].filter(Boolean).join(' · '));
    }
  }
  function preview(args) {
    const query = get('query').value.trim(), expectedConfigRev = snapshot.configRev;
    get('result').replaceChildren();
    return operate(async (read, dest) => {
      const result = await read({ action: 'preview', query, expectedConfigRev, ...args });
      if (dest === target && query === get('query').value.trim()) { display(result); status('试跑完成。'); }
    }, '正在比较召回结果…');
  }
  function save(args) {
    return operate(async (read, dest) => {
      const { text } = await read({ action: 'export', ...args });
      if (dest !== target) return;
      const name = 'query-lexicon.json';
      if (nativeHost) {
        const result = await nativeHost.postMessage({ action: 'save', name, content: text });
        if (dest === target) status(result.cancelled ? '已取消导出。' : '已导出词表。');
      } else { downloadFile(name, new Blob([text], { type: 'application/json' })); status('已生成词表文件。'); }
    }, '正在导出词表…');
  }
  const click = (id, fn) => get(id).addEventListener('click', fn);
  get('pool').addEventListener('change', () => sync());
  get('json').addEventListener('input', buttons);
  for (const [id, event] of [['query', 'input'], ['versions', 'change']]) get(id).addEventListener(event, () => {
    get('result').replaceChildren(); buttons();
  });
  click('reload', () => sync(true));
  click('stage', () => change('stage', { text: get('json').value }, '已暂存草稿。'));
  click('import', () => {
    if (!nativeHost) return get('file').click();
    return change('stage', {}, '已导入草稿。', async () => {
      const result = await nativeHost.postMessage({ action: 'pick-query-lexicon' });
      return result.cancelled ? undefined : result.text;
    });
  });
  let fileTarget;
  get('file').addEventListener('click', () => { fileTarget = target; });
  get('file').addEventListener('change', event => {
    const [file] = event.target.files; event.target.value = '';
    if (!file || fileTarget && fileTarget !== target || !snapshot) return;
    void change('stage', {}, '已导入草稿。', async () => {
      if (file.size > 65536) throw Error('查询词表 $：文件超过 64 KiB。');
      try { return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
      catch { throw Error('查询词表 $：文件不是有效的 UTF-8。'); }
    });
  });
  click('preview', () => preview({}));
  click('preview-version', () => preview(versionArgs()));
  click('activate', () => change('activate', {}, '草稿已启用。'));
  click('deactivate', () => change('deactivate', {}, '已停用整包。'));
  click('discard', () => change('discard', {}, '已丢弃草稿。'));
  click('rollback', () => change('rollback', versionArgs(), '已切回所选版本。'));
  click('export-active', () => save({ id: snapshot.active.id, version: snapshot.active.version }));
  click('export-draft', () => save({ id: snapshot.draft.id, version: snapshot.draft.version }));
  click('export-version', () => save(versionArgs()));
  return { sync };
};
