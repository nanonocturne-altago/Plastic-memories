/* Shared by the browser setup page and the macOS WebView. Render private text as
   text nodes only: archive Markdown and quoted conversations never become HTML. */
window.createMemoryViewer = function createMemoryViewer(transport, connection, applyPool) {
  let activeScope = { mode: 'real' };
  const el = id => document.getElementById(id);
  const poolPicker = el('memory-pool-view'), modePicker = el('memory-context-mode');
  const worldInput = el('memory-world'), timelineInput = el('memory-timeline');
  const characterPicker = el('memory-character-context');
  const validContextId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value);
  const sameScope = (a, b) => ['mode', 'worldId', 'timelineId', 'characterId'].every(key => a[key] === b[key]);
  const scopeLabels = { real: '现实／线上对话', roleplay: '角色扮演', legacy: '旧记忆／待归类' };
  let activePool = poolPicker.value, poolSwitching = false;
  const scopeDialog = el('memory-scope-dialog'), scopePool = el('memory-scope-pool');
  const searchFields = { facts: el('memory-facts-query'), history: el('memory-history-query') };
  let searchTimer;
  const kinds = { fact: '事实', preference: '偏好', event: '共同经历／事件', open_thread: '约定／提议', relationship: '角色关系' };
  const actions = { manual_add: '手动补记', manual_correct: '手动更正', manual_undo: '撤回更正', manual_retracted: '撤回补记', remember: '保存', legacy: '从旧库迁入', classify: '确认记忆归属', restore: '恢复版本', conflict_accept: '采纳更正', forget: '从温层忘记', evidence_retracted: '撤回缺少依据的提取' };
  const reasons = { selected: '已选中', open_thread: '未完成约定，使用独立预算', weak_match: '相关性不足', superseded_for_topic: '该事项已有当前决定', no_topic_evidence: '弱向量候选未匹配所问事项',
    rerank_low: '重排分不足', relative_score_low: '与最佳候选差距较大', candidate_limit: '超过候选池上限',
    fallback_excluded: '重排失败后未通过保守召回', stale: '修订已过期', duplicate: '相同内容已选中', item_limit: '超过条数上限', char_budget: '超过字数预算', candidate: '候选未选入' };
  const dates = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const date = value => Number.isFinite(Date.parse(value)) ? dates.format(new Date(value)) : '时间未知';
  const systemDay = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;
  let tab = 'facts', generation = 0, detailGeneration = 0, originalGeneration = 0;
  let listing, nextPage = null, paging = false, selectedKey = null, loadedVersions = [];
  let factAnchor, historyAnchor;
  const projectFilter = el('memory-project-filter'), historyKind = el('memory-history-kind');
  const projects = window.createProjectPanel(el('memory-project-content'), options => openDialog({ ...options, destination: destination(location()) }), revisionText);

  const location = () => ({ connection: connection(), pool: activePool, scope: activeScope });
  const request = (operation, args = {}, target = location()) => transport(operation, { ...args, context: target.scope }, target);
  const queryInput = () => searchFields[tab]?.value.trim() || '';
  const queryChanged = () => Boolean(listing && queryInput() !== listing.query);

  function updatePaging() {
    const changed = queryChanged();
    for (const [id, type] of [['memory-more', 'list'], ['memory-history-more', 'history']]) {
      const more = el(id);
      more.hidden = listing?.action !== type || nextPage == null;
      more.disabled = paging || changed;
    }
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function button(text, action, className = 'button') {
    const element = node('button', className, text);
    element.type = 'button'; element.addEventListener('click', action);
    return element;
  }
  function status(text, error = false) {
    el('memory-status').textContent = text;
    el('memory-status').classList.toggle('error', error);
  }
  function selectTab(value) {
    clearTimeout(searchTimer);
    tab = value;
    for (const target of document.querySelectorAll('[data-memory-tab]')) {
      const active = target.dataset.memoryTab === tab;
      target.setAttribute('aria-selected', active); target.tabIndex = active ? 0 : -1;
      el('memory-panel-' + target.dataset.memoryTab).hidden = !active;
    }
  }
  const reviewBox = el('memory-object-reviews'), reviewItems = el('memory-review-items');
  function clearView() {
    reviewBox.open = false; reviewBox.hidden = true;
    reviewItems.replaceChildren();
    projects.clear();
    selectedKey = null;
    loadedVersions = [];
    el('memory-manual').disabled = true;
    el('memory-manual').hidden = activeScope.mode === 'legacy';
    el('memory-manual-help').textContent = '正在检查当前记忆服务…';
    el('memory-manual-service').hidden = true;
    factAnchor = historyAnchor = undefined;
    for (const id of ['memory-detail', 'memory-original']) {
      const detail = el(id);
      detail.hidden = true;
      detail.replaceChildren();
    }
    el('memory-summary').textContent = '';
    el('memory-day-coverage').hidden = true;
    el('memory-day-coverage').textContent = '';
    el('memory-coverage').textContent = '';
    el('memory-date-label').textContent = '日期';
    el('memory-history-coverage').hidden = true;
    el('memory-history-coverage').open = false;
    for (const id of ['memory-list', 'memory-history-list', 'memory-recalls']) el(id).replaceChildren();
    listing = undefined; nextPage = null; paging = false;
    updatePaging();
    el('memory-recall-tools').hidden = false;
    el('memory-try-recall').disabled = true;
  }
  async function mutate(operation, args, trigger, key, committed) {
    if (!viewAvailable() || !listing || !trigger.isConnected || el('memory-detail').hidden) return;
    const view = generation, detailView = detailGeneration;
    const dest = listing.location, live = connection();
    if (dest.connection.serviceUrl !== live.serviceUrl || dest.connection.token !== live.token)
      return status('连接已变化，请刷新后再保存。', true);
    trigger.disabled = true;
    status('正在保存…');
    try {
      const receipt = await request(operation, { requestId: crypto.randomUUID(), ...args }, dest);
      committed?.();
      if (view === generation && detailView === detailGeneration && viewAvailable()) {
        const message = args.action === 'undo' ? '已撤回。' : '已保存。';
        await loadView(['add', 'add-character'].includes(args.action) ? receipt.key : (selectedKey === key ? key : null), message);
      }
    } catch (error) {
      if (view === generation && detailView === detailGeneration) status(error.message || '保存失败，请刷新后重试。', true);
    }
    finally { trigger.disabled = false; }
  }

  function rowAnchor(row) {
    return row && { row, top: el('main').scrollTop };
  }

  function detailHeader(target, title, anchor) {
    const heading = node('h2', '', title);
    heading.tabIndex = -1;
    const fact = target.id === 'memory-detail';
    const back = button(fact ? '返回长期记忆列表' : '返回历史原文列表', () => {
      target.hidden = true;
      if (fact) {
        selectedKey = null;
        detailGeneration++;
        anchor?.row.classList.remove('is-selected');
      } else originalGeneration++;
      if (queryChanged()) { searchFields[tab].focus(); void loadView(); return; }
      if (anchor?.row.isConnected) {
        el('main').scrollTop = anchor.top;
        anchor.row.focus({ preventScroll: true });
        anchor.row.scrollIntoView({ block: 'nearest' });
      } else searchFields[tab].focus();
    });
    const header = node('header', 'library-subhead');
    header.append(heading);
    target.append(back, header);
    return heading;
  }

  function focusDetail(heading) {
    if (el('memories').hidden) return;
    heading.closest('.library-record').scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  }

  function previewLine(label, text, highlight = false) {
    const group = node('div', 'memory-preview');
    group.append(node('p', 'memory-edit-label', label),
      node('p', highlight ? 'memory-result-text' : 'memory-version-text', text));
    return group;
  }

  let disposeDialog;
  function openDialog({ title, body, destination: target, confirm, initial, dirty = () => false,
    ready = () => true, submit, afterSave }) {
    const dialog = el('memory-edit-dialog');
    if (dialog.open) return;
    disposeDialog?.();
    const heading = node('h2', '', title);
    heading.id = 'memory-dialog-heading';
    const message = node('p', 'status error');
    message.setAttribute('role', 'alert');
    const actions = node('div', 'library-modal-actions');
    const prompt = node('div', 'library-discard');
    prompt.hidden = true;
    let busy = false;
    function update() { save.disabled = busy || !ready(); }
    function cancel() {
      if (busy) return;
      if (!dirty()) return dialog.close();
      prompt.hidden = false;
      actions.hidden = true;
      keep.focus();
    }
    const keep = button('继续编辑', () => {
      prompt.hidden = true; actions.hidden = false;
      (initial || close).focus();
    });
    const discard = button('放弃修改', () => dialog.close());
    prompt.append(node('p', '', '放弃尚未保存的修改？'), discard, keep);
    const close = button('取消', cancel);
    const save = button(confirm, async () => {
      if (busy || !ready()) return;
      busy = true; close.disabled = true; update();
      const controls = [...body.querySelectorAll('input, select, textarea, button')].filter(control => !control.disabled);
      for (const control of controls) control.disabled = true;
      message.textContent = '';
      let result;
      try { result = await submit(); }
      catch (error) { message.textContent = error.message || '保存失败，请重试。'; return; }
      finally {
        busy = false; close.disabled = false;
        for (const control of controls) control.disabled = false;
        update();
      }
      dialog.close();
      await afterSave?.(result);
    }, 'button primary');
    save.id = body.querySelector('#memory-add-text') ? 'memory-add-save' : 'memory-dialog-save';
    body.addEventListener('input', update);
    body.addEventListener('change', update);
    const onCancel = event => { event.preventDefault(); cancel(); };
    dialog.addEventListener('cancel', onCancel);
    const onClose = () => { if (!dialog.open) disposeDialog?.(); };
    disposeDialog = () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose);
      dialog.replaceChildren();
      disposeDialog = undefined;
    };
    dialog.addEventListener('close', onClose);
    actions.append(close, save);
    dialog.replaceChildren(heading);
    if (target) dialog.append(target);
    dialog.append(body);
    dialog.append(message, actions, prompt);
    update(); dialog.showModal(); (initial || close).focus();
  }

  function writeDialog(options, operation, makeArgs, key) {
    const dest = listing.location, view = generation;
    let previous, requestId;
    function matches() {
      const live = connection();
      return view === generation && activePool === dest.pool && sameScope(activeScope, dest.scope)
        && live.serviceUrl === dest.connection.serviceUrl && live.token === dest.connection.token;
    }
    openDialog({ ...options, destination: destination(dest), submit: async () => {
      if (!matches()) throw new Error('连接或浏览范围已改变，请取消后重新打开。');
      const args = makeArgs(), serialized = JSON.stringify(args);
      if (serialized !== previous) { requestId = crypto.randomUUID(); previous = serialized; }
      return request(operation, { ...args, requestId }, dest);
    }, afterSave: async receipt => {
      if (matches()) await loadView(receipt.key || key, '已保存。', listing.factRows?.length);
    } });
  }

  function showSupplement() {
    if (!viewAvailable() || tab !== 'facts' || !listing?.manualEdits || activeScope.mode === 'legacy') return;
    const body = node('div', 'library-dialog-body');
    const mode = node('select');
    mode.id = 'memory-write-mode';
    const character = () => mode.value === 'character';
    if (listing.characterWrites && activeScope.mode === 'roleplay' && activeScope.characterId) {
      const label = node('label', 'memory-edit-label', '写入类型');
      label.htmlFor = mode.id;
      mode.add(new Option('剧情记忆', 'fact')); mode.add(new Option('角色设定', 'character'));
      body.append(label, mode);
    }
    const typeLabel = node('label', 'memory-edit-label');
    const type = node('select'); type.id = 'memory-add-kind'; typeLabel.htmlFor = type.id;
    const label = node('label', 'memory-edit-label');
    const edit = node('textarea', 'memory-edit');
    edit.id = 'memory-add-text'; edit.rows = 4; edit.maxLength = 600; label.htmlFor = edit.id;
    function updateType() {
      typeLabel.textContent = character() ? '设定类别' : '补记类别';
      label.textContent = character() ? '设定内容' : '补记内容';
      const choices = character() ? { fact: '角色背景', preference: '角色偏好', relationship: '双方关系' } : kinds;
      type.replaceChildren(...Object.entries(choices).map(([value, name]) => new Option(name, value)));
    }
    mode.onchange = updateType; updateType();
    body.append(typeLabel, type, label, edit);
    writeDialog({ title: '补记一条', body, initial: edit, confirm: '保存', ready: () => Boolean(edit.value.trim()),
      dirty: () => Boolean(edit.value) || type.value !== 'fact' || character() }, 'manual',
      () => ({ action: character() ? 'add-character' : 'add', kind: type.value, text: edit.value.trim() }));
  }

  function destination({ pool, scope, connection: service }, read = false) {
    const block = node('section', 'memory-destination');
    block.setAttribute('aria-label', read ? '查询位置' : '写入位置');
    const details = node('dl');
    function field(label, value) {
      const row = node('div');
      row.append(node('dt', '', label + ' '), node('dd', '', value));
      details.append(row);
    }
    function named(name, id) { return name && name !== id ? name + '（' + id + '）' : id; }
    field(read ? '查询记忆池' : '写入记忆池', pool);
    field('范围', scopeLabels[scope.mode]);
    if (scope.mode === 'roleplay') {
      const catalog = contextCatalog.get(pool);
      const profile = catalog?.url === service.serviceUrl && catalog?.token === service.token
        ? catalog.rows.find(item => sameScope(item.scope, scope)) : null;
      field('世界', named(profile?.names?.worldName ?? (scope.worldId === 'default' ? '默认世界' : null), scope.worldId));
      field('剧情线', named(profile?.names?.timelineName ?? (scope.timelineId === 'main' ? '主线' : null), scope.timelineId));
      if (scope.characterId) field('角色', named(profile?.characterName, scope.characterId));
    }
    block.append(details);
    return block;
  }

  function renderEditor(target, current, key) {
    const content = node('p', 'memory-current-text', current.text);
    const correct = button('更正', () => {
      const body = node('div', 'library-dialog-body');
      const edit = node('textarea', 'memory-edit');
      edit.id = 'memory-edit'; edit.rows = 4; edit.maxLength = 600; edit.value = current.text;
      const label = node('label', 'memory-edit-label', '更正后的正文'); label.htmlFor = edit.id;
      body.append(previewLine('现行 · 第 ' + current.revision + ' 版', current.text), label, edit);
      const manual = listing.manualEdits;
      writeDialog({ title: '更正记忆', body, initial: edit, confirm: '保存更正',
        ready: () => Boolean(edit.value.trim()) && edit.value.trim() !== current.text,
        dirty: () => edit.value !== current.text }, manual ? 'manual' : 'remember',
        () => ({ key, text: edit.value.trim(), expectedRevision: current.revision,
          ...(manual ? { action: 'correct' } : { kind: current.kind, importance: current.importance, metadata: current.metadata }) }), key);
    });
    correct.id = 'memory-correct';
    target.querySelector('.library-subhead').append(correct);
    target.append(content);
  }

  function confirmRevision(current, key, version, undo) {
    const remove = undo && !version;
    const body = node('div', 'library-dialog-body');
    const title = undo ? (remove ? '撤回这条补记' : '撤回上次更正') : '恢复第 ' + version.revision + ' 版为现行';
    body.append(previewLine('当前 · 第 ' + current.revision + ' 版', current.deleted ? '已退出长期记忆召回' : current.text),
      previewLine(undo ? '撤回后' : '恢复后', remove ? '这条补记将退出长期记忆召回。' : version.text, true),
      node('p', 'status', '确认后将新增第 ' + (current.revision + 1) + ' 版，已有版本保留。'));
    writeDialog({ title, body, confirm: undo ? '确认撤回' : '恢复为现行' }, undo ? 'manual' : 'restore',
      () => ({ key, expectedRevision: current.revision, ...(undo ? { action: 'undo' } : { revision: version.revision }) }), key);
  }

  // An undo can point through a chain of older corrections, beyond the loaded page.
  async function previewUndo(detail, key) {
    if (detail.manualUndo === 'manual_add') return confirmRevision(detail.current, key, null, true);
    const ticket = detailGeneration, view = generation, target = listing.location;
    const head = loadedVersions[0];
    const revision = (head.action === 'manual_undo' ? head.restoredFrom : head.revision) - 1;
    let version = loadedVersions.find(item => item.revision === revision);
    try {
      if (!version) {
        const page = await request('detail', { key, offset: head.revision - revision, limit: 1 }, target);
        if (ticket !== detailGeneration || view !== generation) return;
        if (page.current.revision !== head.revision) return loadView(key, '版本已变化，请重新核对。');
        version = page.versions.find(item => item.revision === revision);
      }
      if (!version || version.deleted) throw new Error('未取得撤回后的正文，请刷新版本记录。');
      confirmRevision(detail.current, key, version, true);
    } catch (error) { if (ticket === detailGeneration && view === generation) status(error.message, true); }
  }

  // Keep the version row readable at a glance, including a multi-codepoint character edited in place.
  function revisionText(value, previous) {
    const line = node('p', 'memory-version-text');
    if (typeof previous !== 'string' || !value || value === previous) {
      line.textContent = value;
      return line;
    }
    const split = str => graphemes ? Array.from(graphemes.segment(str), item => item.segment) : Array.from(str);
    const old = split(previous), now = split(value);
    let left = 0, end = now.length, oldEnd = old.length;
    while (left < end && left < oldEnd && now[left] === old[left]) left++;
    while (end > left && oldEnd > left && now[end - 1] === old[oldEnd - 1]) { end--; oldEnd--; }
    line.append(now.slice(0, left).join(''));
    if (left < end) line.append(node('mark', '', now.slice(left, end).join('')));
    line.append(now.slice(end).join(''));
    return line;
  }

  // Work only when the comparison is opened. The service limits fact text to 600
  // characters. Oversized legacy values still have a readable whole-text fallback.
  function compareTexts(before, after, title) {
    const panel = node('details', 'memory-diff');
    panel.append(node('summary', '', title));
    panel.addEventListener('toggle', () => {
      if (!panel.open || panel.children.length > 1) return;
      if (before === after) {
        panel.append(node('p', 'memory-row-meta', '正文相同。'));
        return;
      }
      const oldLine = node('p', 'memory-version-text'), newLine = node('p', 'memory-version-text');
      oldLine.append(node('strong', '', '更改前　')); newLine.append(node('strong', '', '更改后　'));
      panel.append(oldLine, newLine);
      if (!graphemes || before.length > 2400 || after.length > 2400) {
        oldLine.append(node('del', '', before)); newLine.append(node('ins', '', after));
        return;
      }
      const split = value => Array.from(graphemes.segment(value), part => part.segment);
      const a = split(before), b = split(after);
      // Longest common subsequence, so two separate edits keep the text between them intact.
      const width = b.length + 1, lengths = new Uint16Array((a.length + 1) * width);
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
          const at = i * width + j;
          lengths[at] = a[i] === b[j] ? 1 + lengths[at + width + 1] : Math.max(lengths[at + width], lengths[at + 1]);
        }
      }
      let i = 0, j = 0, removed = '', inserted = '', same = '';
      function flushEdits() {
        if (removed) oldLine.append(node('del', '', removed));
        if (inserted) newLine.append(node('ins', '', inserted));
        removed = inserted = '';
      }
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
          flushEdits();
          same += a[i++]; j++;
        } else {
          if (same) { oldLine.append(same); newLine.append(same); same = ''; }
          const at = i * width + j;
          if (j === b.length || (i < a.length && lengths[at + width] >= lengths[at + 1])) removed += a[i++];
          else inserted += b[j++];
        }
      }
      flushEdits();
      if (same) { oldLine.append(same); newLine.append(same); }
    });
    return panel;
  }

  function arrangeFactRows() {
    if (!listing?.factRows) return;
    const target = el('memory-list');
    const grouped = el('memory-group-by-day').checked;
    const coverage = el('memory-day-coverage');
    const rows = listing.factRows;
    coverage.hidden = !grouped || !rows.length;
    coverage.textContent = coverage.hidden ? '' : '按日期分组 · 已加载 ' + rows.length + ' / ' + listing.factTotal + ' 条';
    if (!rows.length) {
      target.replaceChildren(node('p', 'memory-empty', '没有符合条件的记忆。'));
      return;
    }
    const content = document.createDocumentFragment();
    if (grouped) {
      const days = new Map();
      for (const { day, row } of rows) {
        if (!days.has(day)) {
          const group = node('section', 'memory-day');
          group.append(node('h3', 'memory-subheading', day || '日期未知'));
          days.set(day, group);
        }
        days.get(day).append(row);
      }
      for (const day of [...days.keys()].sort().reverse()) content.append(days.get(day));
    } else {
      for (const { row } of rows) content.append(row);
    }
    target.replaceChildren(content);
  }

  function renderList(result, append = false) {
    if (!append) listing.factRows = [];
    listing.factTotal = result.total;
    for (const memory of result.items) {
      const row = button('', () => void showDetail(memory.key, 0, row), 'memory-row');
      row.dataset.key = memory.key;
      row.append(node('span', 'memory-row-text', memory.action === 'manual_retracted' ? '已撤回补记 · ' + memory.text : memory.action === 'evidence_retracted' ? '已撤回自动提取 · ' + memory.text : memory.deleted ? '已从温层忘记' : memory.text));
      const meta = `${kinds[memory.kind] || memory.kind} · ${memory.date ?? date(memory.eventAt)} · 第 ${memory.revision} 版`;
      row.append(node('span', 'memory-row-meta', meta));
      if (memory.metadata?.status === 'proposed') row.append(node('span', 'memory-badge', '待确认提议'));
      if (memory.metadata?.status === 'completed') row.append(node('span', 'memory-badge', '约定已完成'));
      if (memory.pendingConflicts) row.append(node('span', 'memory-badge', `${memory.pendingConflicts} 条待处理更正`));
      const day = memory.date ?? (Number.isFinite(Date.parse(memory.eventAt)) ? systemDay.format(new Date(memory.eventAt)) : '');
      listing.factRows.push({ day, row });
    }
    arrangeFactRows();
    nextPage = result.nextOffset;
    updatePaging();
  }

  async function showDetail(key, offset = 0, row) {
    if (!viewAvailable() || !listing) return;
    clearTimeout(searchTimer);
    const ticket = ++detailGeneration, view = generation;
    selectedKey = key;
    if (!offset) {
      factAnchor = rowAnchor(row ?? [...el('memory-list').querySelectorAll('[data-key]')].find(item => item.dataset.key === key));
      el('memory-detail').hidden = true;
    }
    try {
      const detail = await request('detail', { key, offset, limit: 20 }, listing.location);
      if (ticket !== detailGeneration || view !== generation || tab !== 'facts') return;
      if (offset && loadedVersions[0]?.revision !== detail.current.revision) return loadView(key);
      loadedVersions = offset ? [...loadedVersions, ...detail.versions] : detail.versions;
      const versionsByRevision = new Map(loadedVersions.map(version => [version.revision, version]));
      const target = el('memory-detail'), current = detail.current;
      const expanded = new Set([...target.querySelectorAll('.memory-version-row > details[open]')].map(block => Number(block.parentElement.dataset.revision)));
      const comparing = new Set([...target.querySelectorAll('.memory-version-row .memory-diff[open]')].map(block => Number(block.closest('.memory-version-row').dataset.revision)));
      target.hidden = false; target.replaceChildren();
      const heading = detailHeader(target, current.deleted ? '已移除的记忆' : current.scope?.mode === 'legacy' ? '待归类记忆' : '现行事实', factAnchor);
      const metadata = node('p', 'memory-row-meta', `${kinds[current.kind] || current.kind} · ${current.date ?? date(current.eventAt)} · 第 ${current.revision} 版`);
      if (current.metadata?.relation === 'character.setting') metadata.append(' · 用户直写的角色设定');
      if (current.action === 'evidence_retracted') target.append(node('p', 'memory-boundary', '这条自动提取缺少用户确认，已从召回移除。可查看原句与旧版本，核实后手动恢复。'));
      else if (current.action === 'manual_retracted') target.append(node('p', 'memory-boundary', '这条补记已退出长期记忆召回。你仍可在下方查看和恢复之前的版本。'));
      else if (current.deleted) target.append(node('p', 'memory-boundary', '温层正文和版本已移除。原始对话与冷档按各自范围保留。'));
      else if (current.scope?.mode === 'legacy') {
        target.append(node('p', '', current.text), node('p', 'memory-boundary', '旧记录尚不确定属于现实还是剧情，不会自动注入聊天。请逐条核对归属；原始回合不会随单条记忆一起搬动。'));
        const mode = node('select'); mode.setAttribute('aria-label', '归类目标');
        for (const [value, title] of [['real', '现实／线上对话'], ['roleplay', '角色扮演']]) { const option = node('option', '', title); option.value = value; mode.append(option); }
        const world = node('input'); world.value = 'default'; world.maxLength = 48; world.setAttribute('aria-label', '归类的世界 ID');
        const timeline = node('input'); timeline.value = 'main'; timeline.maxLength = 48; timeline.setAttribute('aria-label', '归类的剧情线 ID');
        world.disabled = timeline.disabled = true;
        mode.addEventListener('change', () => { world.disabled = timeline.disabled = mode.value !== 'roleplay'; });
        const classify = button('确认归属', () => {
          const targetScope = mode.value === 'real' ? { mode: 'real' } : { mode: 'roleplay', worldId: world.value.trim(), timelineId: timeline.value.trim() };
          if (mode.value === 'roleplay' && ![targetScope.worldId, targetScope.timelineId].every(id => /^[a-zA-Z0-9_-]{1,48}$/.test(id))) return status('世界和剧情线 ID 需要 1–48 个字母、数字、下划线或连字符。', true);
          void mutate('classify', { key, expectedRevision: current.revision, targetScope }, classify);
        }, 'button primary');
        const controls = node('div', 'memory-filters'); controls.append(mode, world, timeline, classify); target.append(controls);
      } else renderEditor(target, current, key);
      target.append(metadata);
      if (detail.manualUndo && !current.deleted) {
        const undo = button(detail.manualUndo === 'manual_add' ? '撤回这条补记' : '撤回上次更正', () =>
          void previewUndo(detail, key));
        undo.id = 'memory-manual-undo'; target.append(undo);
      }
      const pending = detail.conflicts.filter(row => row.status === 'pending' || row.status === 'stale');
      if (pending.length) target.append(node('h3', 'memory-subheading', '更正候选'));
      for (const candidate of pending) {
        const block = node('section', 'memory-candidate');
        block.append(node('p', '', candidate.text), node('p', 'memory-row-meta', date(candidate.eventAt)));
        const base = versionsByRevision.get(candidate.baseRevision);
        if (!current.deleted && base && !base.deleted && typeof base.text === 'string' && typeof candidate.text === 'string') {
          block.append(compareTexts(base.text, candidate.text, '对比候选与第 ' + base.revision + ' 版'));
        }
        if (candidate.evidence) block.append(node('blockquote', 'memory-quote', candidate.evidence));
        if (candidate.status !== 'pending' || candidate.baseRevision !== current.revision) {
          block.append(node('p', 'memory-row-meta', '当前版本已变化，此候选仅供查阅。'));
        } else {
          const controls = node('div', 'memory-actions');
          const resolve = accept => {
            const body = node('div', 'library-dialog-body');
            body.append(previewLine('现行正文', current.text), previewLine('候选正文', candidate.text, accept));
            if (candidate.evidence) body.append(node('blockquote', 'memory-quote', candidate.evidence));
            const label = accept ? '采纳更正' : '保留原记忆';
            writeDialog({ title: label, body, confirm: label }, 'resolve',
              () => ({ conflictId: candidate.id, resolution: accept ? 'accept' : 'reject', expectedRevision: current.revision }), key);
          };
          const accept = button('采纳更正', () => resolve(true), 'button primary');
          const reject = button('保留原记忆', () => resolve(false));
          controls.append(accept, reject); block.append(controls);
        }
        target.append(block);
      }
      const log = node('details', 'memory-version library-disclosure');
      log.id = 'memory-version-log';
      log.open = offset > 0;
      log.append(node('summary', '', '版本记录 · 第 ' + current.revision + ' 版'));
      target.append(log);
      if (detail.legacyHistoryIncomplete) log.append(node('p', 'memory-boundary', '旧版只保存了当时的最新正文，更早版本无法还原。'));
      for (const [i, version] of loadedVersions.entries()) {
        const block = node('details', 'memory-version');
        block.open = offset ? expanded.has(version.revision) : i < 2;
        block.append(node('summary', '', `第 ${version.revision} 版 · ${actions[version.action] || version.action} · ${date(version.updatedAt)}`));
        const previous = versionsByRevision.get(version.revision - 1);
        const value = version.action === 'manual_retracted' ? '补记已退出召回' : version.action === 'evidence_retracted' && version.text ? '已退出召回' : version.deleted ? '正文已移除' : version.text;
        block.append(revisionText(value, !version.deleted && previous && !previous.deleted ? previous.text : undefined));
        if (!current.deleted && !version.deleted && previous && !previous.deleted
            && typeof version.text === 'string' && typeof previous.text === 'string') {
          const diff = compareTexts(previous.text, version.text, '与第 ' + previous.revision + ' 版对比');
          diff.open = Boolean(offset && comparing.has(version.revision));
          block.append(diff);
        }
        if (!version.evidence.length && !version.deleted) block.append(node('p', 'memory-row-meta', '未保存原句证据。'));
        for (const evidence of version.evidence) {
          if (evidence.quote) block.append(node('blockquote', 'memory-quote', evidence.quote));
          const label = evidence.status === 'verified' ? `已核对${evidence.speaker === 'assistant' ? '助手' : '用户'}原句` : evidence.status === 'confirmed' ? '手动确认，未附原句' : '旧记录未保留原句';
          block.append(node('p', 'memory-row-meta', label));
          if (evidence.documentId && evidence.sourceScope && !sameScope(evidence.sourceScope, activeScope)) {
            block.append(node('p', 'memory-boundary', '该证据的整轮原文仍在原范围，请切换到对应范围的历史原文查看。'));
          } else if (evidence.documentId) block.append(button('查看这轮原文', async () => {
            if (!viewAvailable()) return;
            selectTab('history');
            if (await loadView() === generation && tab === 'history') await showOriginal(evidence.documentId);
          }));
        }
        const row = node('div', 'memory-version-row');
        row.dataset.revision = String(version.revision);
        row.append(block);
        if (version.revision === current.revision) row.append(node('span', 'memory-badge', '现行'));
        else if (current.scope?.mode !== 'legacy' && (!current.deleted || ['manual_retracted', 'evidence_retracted'].includes(current.action)) && !version.deleted) {
          const restore = button('恢复为现行', () => confirmRevision(current, key, version, false));
          restore.setAttribute('aria-label', '将第 ' + version.revision + ' 版恢复为现行');
          row.append(restore);
        }
        log.append(row);
      }
      log.append(node('p', 'memory-key', key));
      if (detail.nextOffset !== null) log.append(button('更早版本', () => void showDetail(key, detail.nextOffset)));
      for (const row of el('memory-list').querySelectorAll('[data-key]')) row.classList.toggle('is-selected', row.dataset.key === key);
      const firstNew = offset && detail.versions[0] && log.querySelector('[data-revision="' + detail.versions[0].revision + '"] summary');
      if (firstNew) firstNew.focus(); else focusDetail(heading);
    } catch (error) { if (ticket === detailGeneration && view === generation) status(error.message || '无法读取详情。', true); }
  }

  function renderHistory(result, append = false) {
    const coverage = result.coverage;
    const coveragePanel = el('memory-history-coverage');
    coveragePanel.hidden = false;
    coveragePanel.querySelector('summary').textContent = result.archives.available ? '查看覆盖范围' : '查看覆盖范围 · 冷档暂不可用';
    const { earliest, latest } = coverage;
    const { filterOffset, earliestOffset, latestOffset } = result.calendar ?? {};
    const withOffset = (text, offset) => offset ? text + '（' + offset + '）' : text;
    el('memory-date-label').textContent = withOffset('日期', filterOffset);
    let range = '暂无日期';
    if (earliest && latest) {
      if (earliest === latest) range = withOffset(earliest, earliestOffset);
      else if (earliestOffset === latestOffset) range = withOffset(earliest + ' 至 ' + latest, earliestOffset);
      else range = withOffset(earliest, earliestOffset) + ' 至 ' + withOffset(latest, latestOffset);
    }
    el('memory-coverage').textContent = `${coverage.turns} 个回合，${coverage.archives} 份冷档；${range}。${result.boundary}`
      + (coverage.truncated ? ` 其中 ${coverage.truncated} 份记录可能截断。` : '')
      + (result.archives.available ? '' : ' 冷档暂不可完整读取，本次结果仅含已保存回合。')
      + (result.nextCursor === undefined && result.hits.length === listing.args.limit ? ' 已显示前 20 条，可按日期或关键词缩小范围。' : '');
    const target = el('memory-history-list');
    if (!append) target.replaceChildren();
    if (!append && !result.hits.length) target.append(node('p', 'memory-empty', '覆盖范围内没有找到这段原文。'));
    for (const hit of result.hits) {
      const row = button('', () => void showOriginal(hit.documentId, hit.offset, false, row), 'memory-row');
      row.append(node('span', 'memory-row-text', hit.volume ? hit.title.replace(/\.md$/u, '') : hit.excerpt),
        node('span', 'memory-row-meta', `${hit.date} · ${hit.kind === 'turn' ? '回合副本' : hit.volume ? '会话归档 · ' + hit.volume.label + ' · ' + hit.volume.turns + ' 轮' : '归档文件 · ' + hit.title}${hit.truncated ? ' · 记录可能截断' : ''}`));
      target.append(row);
    }
    nextPage = result.nextCursor ?? null;
    updatePaging();
  }

  async function showOriginal(documentId, offset = 0, append = false, row) {
    if (!viewAvailable() || !listing) return;
    clearTimeout(searchTimer);
    const ticket = ++originalGeneration, view = generation;
    if (row) historyAnchor = rowAnchor(row);
    try {
      const result = await request('expand', { documentId, offset, maxChars: 2500 }, listing.location);
      if (ticket !== originalGeneration || view !== generation || tab !== 'history') return;
      const target = el('memory-original'); target.hidden = false;
      if (!append) {
        target.replaceChildren();
        const heading = detailHeader(target, result.kind === 'turn' ? '回合副本' : result.title || '归档文件', historyAnchor);
        target.append(node('p', 'memory-row-meta', [result.date, result.volume ? '会话归档 · ' + result.volume.label + ' · ' + result.volume.turns + ' 轮' : result.kind === 'archive' ? '归档文件' : '', '只读'].filter(Boolean).join(' · ')));
        if (offset) target.append(button('从头查看', () => void showOriginal(documentId)));
        if (result.truncated) target.append(node('p', 'memory-boundary', '这份文字副本可能截断，以下仅为当时保存的内容。'));
        target.append(node('pre', 'memory-source', result.text));
        focusDetail(heading);
      } else target.querySelector('.memory-source').textContent += result.text;
      target.querySelector('.memory-expand-more')?.remove();
      if (result.nextOffset !== null) target.append(button('继续展开', () => void showOriginal(documentId, result.nextOffset, true), 'button memory-expand-more'));
    } catch (error) { if (ticket === originalGeneration && view === generation) status(error.message || '原文不可用。', true); }
  }

  const rerankReasons = {
    success: '成功', disabled: '未启用', empty_query: '查询为空', no_candidates: '没有候选',
    http_error: '服务返回错误', timeout: '请求超时', network_error: '网络连接失败',
    invalid_json: 'JSON 无法解析', incomplete_response: '模型输出未完成',
    invalid_response: '响应缺少判别结果', invalid_decision: '候选编号无效', invalid_scores: '返回的评分无效',
  };

  function renderRecalls(result) {
    listing.traces = result.traces;
    const target = el('memory-recalls'), query = el('memory-trace-filter').value.trim().toLowerCase();
    el('memory-recall-tools').hidden = false;
    el('memory-try-recall').disabled = false;
    target.replaceChildren();
    const traces = result.traces.filter(trace => !query || trace.query.toLowerCase().includes(query));
    if (!traces.length) target.append(node('p', 'memory-empty', query ? '没有符合条件的召回记录。' : '当前范围暂无召回记录。'));
    for (const trace of traces) {
      const selected = trace.candidates.filter(row => row.selected).length;
      const row = button('', () => showRecall(trace), 'memory-row');
      row.dataset.trace = trace.id;
      row.append(node('span', 'memory-row-text', trace.query || '空查询'),
        node('span', 'memory-row-meta', date(trace.createdAt) + ' · ' + selected + ' 条温层记忆入选'));
      target.append(row);
    }
  }

  function showRecall(trace, response) {
    const target = el('memory-recalls'), record = node('article', 'library-record');
    el('memory-recall-tools').hidden = true;
    const back = button('返回召回记录', () => {
      renderRecalls({ traces: listing.traces });
      const row = [...target.querySelectorAll('.memory-row')].find(r => r.dataset.trace === trace.id);
      (row || el('memory-trace-filter')).focus();
    });
    const heading = node('h3', '', trace.query || '空查询');
    heading.tabIndex = -1;
    record.append(back, heading, node('p', 'memory-row-meta', date(trace.createdAt)),
      node('h4', '', response ? '本次试问结果' : '当时入选的温层记忆'));
    if (response) {
      const groups = [['相关记忆', response.memories], ['未完成的事', response.openThreads], ['认识页', response.projectPages]];
      let count = 0;
      for (const [label, items] of groups) for (const item of items || []) {
        count++;
        record.append(node('p', 'memory-row-meta', item.title ? label + ' · 《' + item.title + '》' : label),
          node('p', 'memory-version-text', item.text));
      }
      if (!count) record.append(node('p', 'memory-version-text', '没有查到相关记忆。'));
    } else {
      const selected = trace.candidates.filter(row => row.selected);
      for (const row of selected) record.append(node('p', 'memory-key', row.key));
      record.append(node('p', 'memory-row-meta', selected.length ? '记录保存了当时入选的记忆标识。' : '这次没有温层记忆入选。'));
    }
    const block = node('details', 'library-disclosure memory-trace');
    block.append(node('summary', '', '检索详情'));
    // Construct the shareable value from numbers only. The full trace also
    // contains the user's query, memory keys, and matched words.
    const selected = trace.candidates.filter(row => row.selected).length;
    const summary = JSON.stringify({ candidates: trace.candidates.length, selected,
      elapsedMs: Number.isFinite(trace.durationMs) ? Math.round(trace.durationMs) : null });
    const copy = button('复制诊断摘要', async () => {
      if (!viewAvailable() || !copy.isConnected) return;
      const view = generation;
      try {
        await navigator.clipboard.writeText(summary);
        if (view === generation && viewAvailable()) status('已复制候选数、选中数和耗时。');
      } catch {
        if (view !== generation || !viewAvailable() || !copy.isConnected) return;
        let field = block.querySelector('.memory-summary-manual');
        if (!field) {
          field = node('textarea', 'memory-summary-manual');
          field.readOnly = true; field.rows = 2; field.value = summary;
          field.setAttribute('aria-label', '诊断摘要');
          copy.after(field);
        }
        field.focus(); field.select();
        let copied = false;
        try { copied = document.execCommand?.('copy'); } catch { /* The selected text is still available for manual copy. */ }
        if (copied) {
          field.remove(); copy.focus();
          status('已复制候选数、选中数和耗时。');
        } else status('已选中诊断摘要，可使用系统复制命令。');
      }
    }, 'button memory-summary-copy');
    const strategy = { broad_then_rerank: '扩大召回后重排', conservative_hybrid: '保守召回', conservative_fallback: '重排失败，回退保守召回' }[trace.strategy];
    block.append(node('p', 'memory-row-meta', `${selected} 条选中 · ${strategy || (trace.reranked ? '已重排' : trace.mode === 'hybrid' ? '关键词与向量融合' : '关键词检索')}`
      + (Number.isFinite(trace.durationMs) ? ` · 总耗时 ${trace.durationMs.toFixed(1)} ms` : '')));
    const diagnostic = trace.rerankDiagnostic;
    if (diagnostic) {
      const outcome = rerankReasons[diagnostic.reason] || diagnostic.reason;
      const http = Number.isInteger(diagnostic.httpStatus) ? ' · HTTP ' + diagnostic.httpStatus : '';
      const network = diagnostic.networkCode ? ' · ' + diagnostic.networkCode : '';
      const attempts = Number.isInteger(diagnostic.attempts) && diagnostic.attempted ? ' · 请求 ' + diagnostic.attempts + ' 次' : '';
      const first = diagnostic.firstNetworkCode && (diagnostic.attempts > 1 || diagnostic.networkCode !== diagnostic.firstNetworkCode)
        ? ' · 首次错误 ' + diagnostic.firstNetworkCode : '';
      const timing = diagnostic.attempted ? ' · 判别耗时 ' + diagnostic.durationMs.toFixed(1) + ' ms' : '';
      block.append(node('p', 'memory-row-meta', (diagnostic.attempted ? '已尝试重排 · ' : '未尝试重排 · ') + outcome + http + network + attempts + first + timing));
    }
    block.append(copy);
    if (!trace.candidates.length) block.append(node('p', 'memory-empty', '没有可注入的温层记忆。'));
    for (const row of trace.candidates) {
      const item = node('div', 'memory-trace-row');
      item.append(node('span', 'memory-key', row.key), node('span', row.selected ? 'memory-picked' : 'memory-row-meta', reasons[row.reason] || row.reason));
      const signals = [row.matchedTerms.length ? '关键词：' + row.matchedTerms.join('、') : null,
        row.vectorScore !== null ? '向量分 ' + row.vectorScore.toFixed(3) : null,
        row.rerankScore !== null ? '重排分 ' + row.rerankScore.toFixed(3) : null].filter(Boolean);
      if (signals.length) item.append(node('p', 'memory-row-meta', signals.join(' · ')));
      block.append(item);
    }
    record.append(block);
    target.replaceChildren(record);
    heading.focus({ preventScroll: true });
  }

  async function loadView(preserveKey = null, message = '', loadedCount = 0) {
    clearTimeout(searchTimer);
    const previousScroll = factAnchor?.top;
    if (!viewAvailable()) return;
    const view = ++generation;
    status('正在读取记忆…');
    clearView(); selectedKey = preserveKey;
    try {
      const query = queryInput();
      if (tab === 'projects') {
        const target=location();
        await projects.open((op,args)=>request(op,args,target),()=>view===generation && tab==='projects' && viewAvailable(), projectFilter.value);
        if(view===generation)status('');
        return view;
      }
      const action = tab === 'facts' ? 'list' : tab === 'history' ? 'history' : 'recalls';
      const args = tab === 'facts' ? { query, status: el('memory-filter').value, limit: 25 }
        : tab === 'history' ? { query, date: el('memory-date').value || undefined, kind: historyKind.value || undefined, limit: 20 } : {};
      const target = location();
      listing = { query, action, args, location: target };
      const [stats, result] = await Promise.all([request('stats', {}, target), request(action, args, target)]);
      if (view !== generation) return;
      el('memory-summary').textContent = `${stats.active} 条当前范围记忆 · ${stats.pendingConflicts} 条待处理更正${stats.unclassified ? ` · ${stats.unclassified} 条旧记忆待归类` : ''}`;
      if (tab === 'facts') {
        listing.reviewCount = stats.pendingObjectReviews;
        reviewBox.hidden = target.scope.mode === 'legacy' || listing.reviewCount === 0;
        el('memory-review-count').textContent = '待核对的提取候选' + (Number.isInteger(listing.reviewCount) ? ' · ' + listing.reviewCount + ' 条' : '');
        listing.manualEdits = stats.manualEdits === true;
        listing.characterWrites = stats.characterWrites === true && listing.manualEdits;
        const manual = el('memory-manual');
        manual.hidden = target.scope.mode === 'legacy';
        manual.disabled = !listing.manualEdits;
        el('memory-manual-help').textContent = manual.hidden
          ? '先打开一条旧记忆，确认归入现实或剧情后即可编辑。'
          : listing.manualEdits ? ''
          : '当前服务支持查看和编辑已有记忆。新增补记和撤回需要更新记忆服务，更新后点击「刷新」。';
        el('memory-manual-service').hidden = manual.hidden || listing.manualEdits;
        renderList(result);
      }
      else if (tab === 'history') renderHistory(result);
      else renderRecalls(result);
      updatePaging();
      status(message);
      if (preserveKey && tab === 'facts') {
        while (view === generation && nextPage != null && listing.factRows.length < loadedCount && !queryChanged()) {
          const priorPage = nextPage;
          await loadMore();
          if (priorPage === nextPage) break;
        }
        if (view === generation) {
          await showDetail(preserveKey);
          if (factAnchor && previousScroll != null) factAnchor.top = previousScroll;
        }
      }
      return view;
    } catch (error) {
      if (view === generation) {
        status(error.message || '无法连接记忆服务。请核对连接设置。', true);
        if (tab === 'facts') {
          el('memory-manual-help').textContent = '当前范围读取失败，暂时无法补记。请检查服务地址、令牌和记忆池，然后刷新。';
          el('memory-manual-service').hidden = false;
        }
      }
    }
  }

  reviewBox.addEventListener('toggle', async () => {
    if (!reviewBox.open || !listing) return;
    const view = generation, target = listing.location;
    const message = node('div', 'memory-empty', '正在读取候选…');
    message.setAttribute('role', 'status');
    reviewItems.replaceChildren(message);
    try {
      const { reviews } = await request('project', { action: listing.reviewCount === undefined ? 'list' : 'reviews' }, target);
      if (view !== generation || !reviewBox.open || !message.isConnected) return;
      if (!reviews?.length) {
        message.textContent = '当前范围没有待核对的提取候选。';
        return;
      }
      const rows = document.createDocumentFragment();
      for (const review of reviews) {
        function reviewDialog() {
          const body = node('div', 'library-dialog-body'), input = node('textarea', 'memory-edit');
          input.id = 'memory-review-text'; input.value = review.text; input.maxLength = 600;
          const label = node('label', 'memory-edit-label', '写入长期记忆'); label.htmlFor = input.id;
          const choice = node('select'); choice.id = 'memory-review-choice';
          const choiceLabel = node('label', 'memory-edit-label', '处理方式'); choiceLabel.htmlFor = choice.id;
          choice.add(new Option('确认为长期事实', 'accept')); choice.add(new Option('丢弃候选', 'discard'));
          if (review.quotes.length) body.append(node('p', 'memory-edit-label', '依据原句'));
          for (const q of review.quotes) body.append(node('blockquote', 'memory-quote', (q.speaker === 'assistant' ? '搭子' : '用户') + ' · ' + q.quote));
          const original = node('p', 'memory-version-text', review.text); original.hidden = true;
          choice.onchange = () => {
            const discard = choice.value === 'discard';
            label.textContent = discard ? '将丢弃的候选' : '写入长期记忆';
            input.hidden = discard; original.hidden = !discard;
          };
          body.append(label, input, original, choiceLabel, choice);
          openDialog({ title: '核对提取候选', body, destination: destination(target),
            confirm: '确认处理', initial: input,
            dirty: () => choice.value === 'discard' || input.value !== review.text, ready: () => choice.value === 'discard' || Boolean(input.value.trim()),
            submit: () => {
              if (view !== generation) throw new Error('浏览范围已改变，请重新打开候选。');
              const discard = choice.value === 'discard';
              return request('objectReview', { id: review.id, discard, ...(discard ? {} : { text: input.value.trim() }) }, target);
            },
            afterSave: () => { if (view === generation) return loadView(); } });
        }
        const row = button('', reviewDialog, 'memory-row');
        row.append(node('span', 'memory-row-text', review.text), node('span', 'memory-row-meta', '核对原句'));
        rows.append(row);
      }
      reviewItems.replaceChildren(rows);
    } catch (error) {
      if (view === generation && reviewBox.open && message.isConnected) message.textContent = error.message || '无法读取候选，请重试。';
    }
  });

  for (const target of document.querySelectorAll('[data-memory-tab]')) {
    target.addEventListener('click', () => { projectFilter.value = 'all'; selectTab(target.dataset.memoryTab); void loadView(); });
    target.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...document.querySelectorAll('[data-memory-tab]')], index = tabs.indexOf(target);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus(); tabs[next].click();
    });
  }
  el('memory-manual').addEventListener('click', showSupplement);
  for (const id of ['memory-refresh', 'memory-history-refresh']) el(id).addEventListener('click', () => void loadView());
  for (const [viewTab, field] of Object.entries(searchFields)) {
    function find() {
      if (tab !== viewTab || !viewAvailable() || el('memories').hidden || !el(viewTab === 'facts' ? 'memory-detail' : 'memory-original').hidden) return;
      if (el('memory-edit-dialog').open) return;
      void loadView();
    }
    function schedule(event) {
      clearTimeout(searchTimer);
      updatePaging();
      if (!event.isComposing && (!listing || queryChanged())) searchTimer = setTimeout(find, 300);
    }
    field.addEventListener('compositionstart', () => clearTimeout(searchTimer));
    field.addEventListener('input', schedule);
    field.addEventListener('compositionend', schedule);
    field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); find(); }
    });
  }
  el('memory-edit-dialog').addEventListener('close', () => {
    if (tab === 'facts' && !el('memories').hidden && el('memory-detail').hidden && queryChanged()) void loadView();
  });
  for (const control of [el('memory-filter'), historyKind, projectFilter]) control.addEventListener('change', () => void loadView());
  el('memory-group-by-day').addEventListener('change', arrangeFactRows);
  const contextCatalog = new Map();
  let characterContexts = [], draftCharacter = null, contextRefresh = 0;
  function selectedScope() {
    const mode = modePicker.value;
    if (mode !== 'roleplay') return { mode };
    return draftCharacter ?? { mode, worldId: worldInput.value.trim(), timelineId: timelineInput.value.trim() };
  }
  function viewAvailable() {
    return !poolSwitching;
  }
  function appliedLocation(target = { pool: activePool, scope: activeScope }) {
    const { mode, worldId, timelineId, characterId } = target.scope;
    return [target.pool, scopeLabels[mode], worldId, timelineId, characterId].filter(Boolean).join(' / ');
  }
  function updateScopeControls() {
    const isRoleplay = modePicker.value === 'roleplay';
    el('memory-roleplay-fields').hidden = !isRoleplay;
    worldInput.disabled = timelineInput.disabled = !isRoleplay || Boolean(draftCharacter);
    el('memory-applied-scope').textContent = appliedLocation();
    el('memory-workspace').hidden = poolSwitching;
  }
  function renderCharacterContexts(rows) {
    characterContexts = rows;
    let selected = draftCharacter ? rows.findIndex(({ scope }) => sameScope(scope, draftCharacter)) : -1;
    if (draftCharacter && selected < 0) {
      selected = rows.length;
      characterContexts = [...rows, { scope: draftCharacter }];
    }
    characterPicker.replaceChildren(new Option('自填世界和剧情线', ''), ...characterContexts.map(({ scope, characterName, names }, index) =>
      new Option([characterName ?? scope.characterId, names?.worldName ?? scope.worldId,
        names?.timelineName ?? scope.timelineId].filter(Boolean).join(' · '), String(index), false, selected === index)));
    el('memory-character-picker').hidden = modePicker.value !== 'roleplay' || !characterContexts.length;
  }
  async function loadCharacterContexts() {
    const requestNumber = ++contextRefresh;
    renderCharacterContexts([]);
    if (poolSwitching || modePicker.value !== 'roleplay') return;
    try {
      const target = { ...location(), pool: scopeDialog.open ? scopePool.value : activePool };
      const result = await request('contexts', {}, target);
      if (requestNumber === contextRefresh) {
        const rows = [...(result.characterContexts ?? []), ...(result.contexts ?? [])
          .filter(scope => scope.mode === 'roleplay' && !scope.characterId).map(scope => ({ scope }))];
        contextCatalog.set(target.pool, { url: target.connection.serviceUrl, token: target.connection.token, rows });
        renderCharacterContexts(rows);
      }
    } catch { /* The manual scope fields remain available with older services. */ }
  }
  function changeDraft() {
    el('memory-scope-warning').textContent = '';
    updateScopeControls();

  }
  characterPicker.addEventListener('change', () => {
    draftCharacter = characterPicker.value ? characterContexts[Number(characterPicker.value)].scope : null;
    if (draftCharacter) {
      worldInput.value = draftCharacter.worldId;
      timelineInput.value = draftCharacter.timelineId;
    }
    changeDraft();
  });
  modePicker.addEventListener('change', () => {
    changeDraft();
    void loadCharacterContexts();
  });
  for (const input of [worldInput, timelineInput]) input.addEventListener('input', changeDraft);
  function resetScopeDraft() {
    draftCharacter = activeScope.characterId ? activeScope : null;
    modePicker.value = activeScope.mode;
    worldInput.value = activeScope.worldId || 'default';
    timelineInput.value = activeScope.timelineId || 'main';
    scopePool.replaceChildren(...[...poolPicker.options].map(option => new Option(option.text, option.value)));
    scopePool.value = activePool;
    el('memory-scope-warning').textContent = '';
    updateScopeControls();
  }
  function openScope() {
    activePool = poolPicker.value;
    resetScopeDraft();
    scopeDialog.showModal();
    void loadCharacterContexts();
  }
  for (const id of ['memory-scope-open', 'overview-scope-open']) el(id).addEventListener('click', openScope);
  scopePool.addEventListener('change', () => {
    draftCharacter = null;
    modePicker.value = 'real';
    worldInput.value = 'default';
    timelineInput.value = 'main';
    updateScopeControls();
    void loadCharacterContexts();
  });
  const scopeApply = el('memory-context-apply'), scopeCancel = el('memory-scope-cancel');
  scopeCancel.addEventListener('click', () => scopeDialog.close());
  scopeDialog.addEventListener('cancel', event => { if (scopeApply.disabled) event.preventDefault(); });
  scopeDialog.addEventListener('close', () => { resetScopeDraft(); void loadCharacterContexts(); });
  scopeApply.addEventListener('click', async () => {
    const scope = selectedScope(), pool = scopePool.value;
    if (scope.mode === 'roleplay' && ![scope.worldId, scope.timelineId].every(validContextId)) {
      el('memory-scope-warning').textContent = '世界和剧情线 ID 需要 1–48 个字母、数字、下划线或连字符。';
      return;
    }
    scopeApply.disabled = scopeCancel.disabled = true;
    try {
      if (pool !== activePool) await applyPool(pool);
      if (activePool !== pool || !sameScope(scope, activeScope)) {
        for (const id of ['memory-facts-query', 'memory-history-query', 'memory-trace-filter', 'memory-project-search']) el(id).value = '';
      }
      activePool = pool;
      activeScope = scope;
      scopeDialog.close();
      updateScopeControls();
      if (el('overview').hidden) await loadView();
      else el('overview').dispatchEvent(new Event('memory-scope-applied'));
    } catch (error) { el('memory-scope-warning').textContent = error.message || '切换失败，请重试。'; }
    finally { scopeApply.disabled = scopeCancel.disabled = false; }
  });
  el('memory-date').addEventListener('change', () => void loadView());
  poolPicker.addEventListener('change', () => {
    poolSwitching = true;
    generation++;
    clearView();
    updateScopeControls();
    void loadCharacterContexts();
  });
  poolPicker.addEventListener('memory-pool-settled', event => {
    poolSwitching = false;
    activePool = poolPicker.value;
    el('memory-scope-warning').textContent = event.detail.error ?? '';
    updateScopeControls();
    void loadCharacterContexts();
    void loadView();
  });
  async function loadMore() {
    if (!viewAvailable() || !listing || nextPage == null || paging || queryChanged()) {
      updatePaging();
      return;
    }
    const view = generation, { action, args, location: target } = listing;
    paging = true;
    updatePaging();
    try {
      const facts = action === 'list';
      const result = await request(action, { ...args, [facts ? 'offset' : 'cursor']: nextPage }, target);
      if (view === generation && !queryChanged()) (facts ? renderList : renderHistory)(result, true);
    } catch (error) { if (view === generation) status(error.message, true); }
    finally {
      if (view === generation) { paging = false; updatePaging(); }
    }
  }
  for (const id of ['memory-more', 'memory-history-more']) el(id).addEventListener('click', loadMore);
  el('memory-trace-filter').addEventListener('input', () => {
    if (tab === 'recalls' && listing?.traces) renderRecalls({ traces: listing.traces });
  });
  el('memory-recalls-refresh').addEventListener('click', () => void loadView());
  el('memory-try-recall').addEventListener('click', () => {
    if (!viewAvailable() || listing?.action !== 'recalls') return;
    const view = generation, dest = listing.location, label = node('label', 'library-dialog-body', '想查找什么？');
    const input = node('input', 'memory-edit');
    input.type = 'search'; input.id = 'memory-recall-query'; input.maxLength = 2000;
    input.placeholder = '输入想让 Agent 回忆的问题'; label.append(input);
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); el('memory-dialog-save').click(); }
    };
    openDialog({ title: '试问一次', body: label, initial: input, destination: destination(dest, true),
      confirm: '查看结果', ready: () => Boolean(input.value.trim()), submit: () => {
        const live = connection();
        if (view !== generation || !viewAvailable() || live.serviceUrl !== dest.connection.serviceUrl || live.token !== dest.connection.token)
          throw new Error('查询范围已变化，请重新试问。');
        return request('recall', { query: input.value.trim() }, dest);
      }, afterSave: result => {
        if (view !== generation || !viewAvailable()) return;
        el('memory-trace-filter').value = '';
        if (!result?.trace?.id) { void loadView(); return; }
        listing.traces = [result.trace, ...listing.traces.filter(trace => trace.id !== result.trace.id)].slice(0, 50);
        showRecall(result.trace, result);
      } });
  });
  updateScopeControls();
  return {
    layerTarget(overrideConnection) {
      const target = { connection: overrideConnection ?? connection(), scope: activeScope, pool: poolPicker.value };
      return { label: appliedLocation(target), pool: target.pool, scope: target.scope, read: (operation, args) => request(operation, args, target) };
    },
    open(view, filter) {
      if (view) {
        selectTab(view);
        projectFilter.value = filter || 'all';
        if (view === 'facts') el('memory-filter').value = 'active';
        if (view === 'history') { el('memory-date').value = ''; historyKind.value = ''; }
        if (searchFields[view]) searchFields[view].value = '';
      }
      if (!poolSwitching && activePool !== poolPicker.value) {
        activePool = poolPicker.value;
        void loadCharacterContexts();
      }
      updateScopeControls();
      return loadView();
    },
    restorePreferences(saved) {
      if (['facts', 'history', 'projects', 'recalls'].includes(saved.tab)) selectTab(saved.tab);
      if (['active', 'conflicts', 'all'].includes(saved.filter)) el('memory-filter').value = saved.filter;
      const remembered = saved.scope;
      draftCharacter = null;
      if (remembered?.mode === 'roleplay' && [remembered.worldId, remembered.timelineId].every(validContextId)) {
        const { worldId, timelineId, characterId } = remembered;
        activeScope = { mode: 'roleplay', worldId, timelineId, ...(validContextId(characterId) ? { characterId } : {}) };
        draftCharacter = activeScope.characterId ? activeScope : null;
        worldInput.value = worldId;
        timelineInput.value = timelineId;
      } else activeScope = { mode: remembered?.mode === 'legacy' ? 'legacy' : 'real' };
      modePicker.value = activeScope.mode;
      updateScopeControls();
      void loadCharacterContexts();
      if (!el('memories').hidden) void loadView();
    },
  };
};
