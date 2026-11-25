/* Shared by the browser setup page and the macOS WebView. Render private text as
   text nodes only: archive Markdown and quoted conversations never become HTML. */
window.createMemoryViewer = function createMemoryViewer(transport, connection) {
  let activeScope = { mode: 'real' };
  const el = id => document.getElementById(id);
  const poolPicker = el('memory-pool-view'), modePicker = el('memory-context-mode');
  const worldInput = el('memory-world'), timelineInput = el('memory-timeline');
  const characterPicker = el('memory-character-context');
  const validContextId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value);
  const sameScope = (a, b) => ['mode', 'worldId', 'timelineId', 'characterId'].every(key => a[key] === b[key]);
  const scopeLabels = { real: '现实／线上对话', roleplay: '角色扮演', legacy: '旧记忆／待归类' };
  let activePool = poolPicker.value, poolSwitching = false, reloadAfterDraft = false;
  const kinds = { fact: '事实', preference: '偏好', event: '共同经历／事件', open_thread: '约定／提议', relationship: '角色关系' };
  const actions = { remember: '保存', legacy: '从旧库迁入', classify: '确认记忆归属', restore: '恢复版本', conflict_accept: '采纳更正', forget: '从温层忘记' };
  const reasons = { selected: '已选中', open_thread: '未完成约定，使用独立预算', weak_match: '相关性不足',
    rerank_low: '重排分不足', relative_score_low: '与最佳候选差距较大', candidate_limit: '超过候选池上限',
    fallback_excluded: '重排失败后未通过保守召回', stale: '修订已过期', duplicate: '相同内容已选中', item_limit: '超过条数上限', char_budget: '超过字数预算', candidate: '候选未选入' };
  const dates = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const date = value => Number.isFinite(Date.parse(value)) ? dates.format(new Date(value)) : '时间未知';
  const shanghaiDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;
  let tab = 'facts', generation = 0, detailGeneration = 0, originalGeneration = 0;
  let listing, nextPage = null, paging = false, selectedKey = null, loadedVersions = [];
  let factAnchor, historyAnchor;
  const drafts = new Map();

  const location = () => ({ connection: connection(), pool: activePool, scope: activeScope });
  const request = (operation, args = {}, target = location()) => transport(operation, { ...args, context: target.scope }, target);
  const queryInput = () => el('memory-query').value.trim();
  const queryChanged = () => Boolean(listing && queryInput() !== listing.query);

  function updatePaging() {
    const changed = queryChanged();
    el('memory-query-status').textContent = changed ? '关键词已更改，按回车或点击「查找」更新结果。' : '';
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
    tab = value;
    for (const target of document.querySelectorAll('[data-memory-tab]')) {
      const active = target.dataset.memoryTab === tab;
      target.setAttribute('aria-selected', active); target.tabIndex = active ? 0 : -1;
      el('memory-panel-' + target.dataset.memoryTab).hidden = !active;
    }
  }
  function clearView() {
    selectedKey = null;
    loadedVersions = [];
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
    for (const id of ['memory-list', 'memory-history-list', 'memory-recalls']) el(id).replaceChildren();
    listing = undefined; nextPage = null; paging = false;
    updatePaging();
    el('memory-try-recall').disabled = false;
  }
  async function mutate(operation, args, trigger, key, committed) {
    if (!viewAvailable() || !listing || !trigger.isConnected || el('memory-detail').hidden) return;
    const view = generation;
    trigger.disabled = true;
    status('正在保存…');
    try {
      await request(operation, { requestId: crypto.randomUUID(), ...args }, listing.location);
      committed?.();
      if (view === generation) await loadView(selectedKey === key ? key : null, '已保存。');
    } catch (error) {
      if (view === generation) status(error.message || '保存失败，请刷新后重试。', true);
    }
    finally { trigger.disabled = false; }
  }

  function rowAnchor(row) {
    return row && { row, top: el('main').scrollTop };
  }

  function detailHeader(target, title, anchor) {
    const heading = node('h2', '', title);
    heading.tabIndex = -1;
    const back = button('返回列表', () => {
      target.hidden = true;
      if (target.id === 'memory-detail') {
        selectedKey = null;
        anchor?.row.classList.remove('is-selected');
      }
      if (anchor?.row.isConnected) {
        el('main').scrollTop = anchor.top;
        anchor.row.focus({ preventScroll: true });
        anchor.row.scrollIntoView({ block: 'nearest' });
      } else el('memory-query').focus();
    });
    const header = node('header', 'memory-detail-header');
    header.append(heading, back);
    target.append(header, node('p', 'status', appliedLocation(listing.location)));
    return heading;
  }

  function focusDetail(heading) {
    if (el('memories').hidden) return;
    heading.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
  }

  function renderEditor(target, current, key) {
    const { pool, scope, connection: { serviceUrl, token } } = listing.location;
    const draftKey = JSON.stringify([serviceUrl, token, pool, scope.mode, scope.worldId, scope.timelineId, scope.characterId, key]);
    let draft = drafts.get(draftKey);
    const label = node('label', 'memory-edit-label', '更正内容');
    const edit = node('textarea', 'memory-edit');
    edit.id = 'memory-edit'; edit.rows = 3; edit.maxLength = 600; edit.value = draft?.text ?? current.text;
    label.htmlFor = edit.id;
    const hint = node('p', 'status');
    hint.setAttribute('role', 'status');
    const discard = button('放弃修改', () => {
      drafts.delete(draftKey);
      draft = undefined;
      edit.value = current.text;
      updateDraftControls();
      edit.focus();
    });
    function updateDraftControls() {
      discard.hidden = !draft;
      hint.hidden = !draft;
      hint.textContent = !draft ? '' : draft.revision === current.revision
        ? '当前窗口保留了未保存的更正。'
        : `草稿基于第 ${draft.revision} 版，当前为第 ${current.revision} 版。保存时会核对版本。`;
    }
    edit.addEventListener('input', () => {
      if (edit.value === current.text) {
        drafts.delete(draftKey);
        draft = undefined;
      } else {
        draft = { text: edit.value, revision: draft?.revision ?? current.revision };
        drafts.set(draftKey, draft);
      }
      updateDraftControls();
    });
    const save = button('保存更正', () => {
      if (!edit.value.trim()) return status('请填写记忆内容。', true);
      const submitted = draft;
      void mutate('remember', { key, text: edit.value.trim(), kind: current.kind,
        importance: current.importance, metadata: current.metadata, expectedRevision: submitted?.revision ?? current.revision }, save, key,
      () => { if (drafts.get(draftKey) === submitted) drafts.delete(draftKey); });
    }, 'button primary');
    target.append(label, edit, hint, save, discard);
    updateDraftControls();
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
    coverage.textContent = coverage.hidden ? '' : '按上海日期 · 已加载 ' + rows.length + ' / ' + listing.factTotal + ' 条';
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
      row.append(node('span', 'memory-row-text', memory.deleted ? '已从温层忘记' : memory.text));
      const meta = `${kinds[memory.kind] || memory.kind} · ${memory.date ?? date(memory.eventAt)} · 第 ${memory.revision} 版`;
      row.append(node('span', 'memory-row-meta', meta));
      if (memory.metadata?.status === 'proposed') row.append(node('span', 'memory-badge', '待确认提议'));
      if (memory.metadata?.status === 'completed') row.append(node('span', 'memory-badge', '约定已完成'));
      if (memory.pendingConflicts) row.append(node('span', 'memory-badge', `${memory.pendingConflicts} 条待处理更正`));
      const day = memory.date ?? (Number.isFinite(Date.parse(memory.eventAt)) ? shanghaiDay.format(new Date(memory.eventAt)) : '');
      listing.factRows.push({ day, row });
    }
    arrangeFactRows();
    nextPage = result.nextOffset;
    updatePaging();
  }

  async function showDetail(key, offset = 0, row) {
    if (!viewAvailable() || !listing) return;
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
      target.hidden = false; target.replaceChildren();
      const heading = detailHeader(target, '记忆详情', factAnchor);
      target.append(node('p', 'memory-key', key));
      target.append(node('p', 'memory-row-meta', `${kinds[current.kind] || current.kind} · ${current.date ?? date(current.eventAt)} · 第 ${current.revision} 版`));
      if (current.deleted) target.append(node('p', 'memory-boundary', '温层正文和版本已移除。原始对话与冷档按各自范围保留。'));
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
          const accept = button('采纳更正', () => void mutate('resolve', {
            conflictId: candidate.id, resolution: 'accept', expectedRevision: current.revision,
          }, accept, key), 'button primary');
          const reject = button('保留原记忆', () => void mutate('resolve', {
            conflictId: candidate.id, resolution: 'reject', expectedRevision: current.revision,
          }, reject, key));
          controls.append(accept, reject); block.append(controls);
        }
        target.append(block);
      }
      target.append(node('h3', 'memory-subheading', '版本与证据'));
      if (detail.legacyHistoryIncomplete) target.append(node('p', 'memory-boundary', '旧版只保存了当时的最新正文，更早版本无法还原。'));
      for (const version of loadedVersions) {
        const block = node('details', 'memory-version');
        block.open = version.revision === current.revision;
        block.append(node('summary', '', `第 ${version.revision} 版 · ${actions[version.action] || version.action} · ${date(version.updatedAt)}`));
        block.append(node('p', 'memory-version-text', version.deleted ? '正文已移除' : version.text));
        const previous = versionsByRevision.get(version.revision - 1);
        if (!current.deleted && !version.deleted && previous && !previous.deleted
            && typeof version.text === 'string' && typeof previous.text === 'string') {
          block.append(compareTexts(previous.text, version.text, '与第 ' + previous.revision + ' 版对比'));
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
        if (current.scope?.mode !== 'legacy' && !current.deleted && !version.deleted && version.revision !== current.revision) {
          const restore = button('恢复此版本', () => void mutate('restore', {
            key, revision: version.revision, expectedRevision: current.revision,
          }, restore, key));
          block.append(restore);
        }
        target.append(block);
      }
      if (detail.nextOffset !== null) target.append(button('更早版本', () => void showDetail(key, detail.nextOffset)));
      for (const row of el('memory-list').querySelectorAll('[data-key]')) row.classList.toggle('is-selected', row.dataset.key === key);
      focusDetail(heading);
    } catch (error) { if (ticket === detailGeneration && view === generation) status(error.message || '无法读取详情。', true); }
  }

  function renderHistory(result, append = false) {
    const coverage = result.coverage;
    el('memory-coverage').textContent = `${coverage.turns} 个回合，${coverage.archives} 份冷档；${coverage.earliest || '—'} 至 ${coverage.latest || '—'}。${result.boundary}`
      + (coverage.truncated ? ` 其中 ${coverage.truncated} 份记录可能截断。` : '')
      + (result.archives.available ? '' : ' 冷档暂不可完整读取，本次结果仅含已保存回合。')
      + (result.nextCursor === undefined && result.hits.length === listing.args.limit ? ' 已显示前 20 条，可按日期或关键词缩小范围。' : '');
    const target = el('memory-history-list');
    if (!append) target.replaceChildren();
    if (!append && !result.hits.length) target.append(node('p', 'memory-empty', '覆盖范围内没有找到这段原文。'));
    for (const hit of result.hits) {
      const row = button('', () => void showOriginal(hit.documentId, hit.offset, false, row), 'memory-row');
      row.append(node('span', 'memory-row-meta', `${hit.date} · ${hit.kind === 'turn' ? '对话回合' : hit.title}${hit.truncated ? ' · 记录可能截断' : ''}`));
      row.append(node('span', 'memory-row-text', hit.excerpt)); target.append(row);
    }
    nextPage = result.nextCursor ?? null;
    updatePaging();
  }

  async function showOriginal(documentId, offset = 0, append = false, row) {
    if (!viewAvailable() || !listing) return;
    const ticket = ++originalGeneration, view = generation;
    if (row) historyAnchor = rowAnchor(row);
    if (!append) el('memory-original').hidden = true;
    try {
      const result = await request('expand', { documentId, offset, maxChars: 2500 }, listing.location);
      if (ticket !== originalGeneration || view !== generation || tab !== 'history') return;
      const target = el('memory-original'); target.hidden = false;
      if (!append) {
        target.replaceChildren();
        const heading = detailHeader(target, '历史原文', historyAnchor);
        target.append(node('p', 'memory-row-meta', `${result.date} · ${result.kind === 'turn' ? '对话回合' : result.title}`));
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
    const target = el('memory-recalls'), query = listing.query.toLowerCase();
    target.replaceChildren();
    const traces = result.traces.filter(trace => !query || trace.query.toLowerCase().includes(query));
    if (!traces.length) target.append(node('p', 'memory-empty', '没有符合条件的召回记录。'));
    for (const [index, trace] of traces.entries()) {
      const block = node('details', 'memory-trace'); block.open = index === 0;
      block.append(node('summary', '', `${trace.query || '空查询'} · ${date(trace.createdAt)}`));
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
      target.append(block);
    }
  }

  async function loadView(preserveKey = null, message = '') {
    if (!viewAvailable()) { reloadAfterDraft = true; return; }
    reloadAfterDraft = false;
    const view = ++generation;
    status('正在读取记忆…');
    clearView(); selectedKey = preserveKey;
    try {
      const query = queryInput();
      const action = tab === 'facts' ? 'list' : tab === 'history' ? 'history' : 'recalls';
      const args = tab === 'facts' ? { query, status: el('memory-filter').value, limit: 25 }
        : tab === 'history' ? { query, date: el('memory-date').value || undefined, limit: 20 } : {};
      const target = location();
      listing = { query, action, args, location: target };
      const [stats, result] = await Promise.all([request('stats', {}, target), request(action, args, target)]);
      if (view !== generation) return;
      el('memory-summary').textContent = `${stats.active} 条当前范围记忆 · ${stats.pendingConflicts} 条待处理更正${stats.unclassified ? ` · ${stats.unclassified} 条旧记忆待归类` : ''}`;
      if (tab === 'facts') renderList(result);
      else if (tab === 'history') renderHistory(result);
      else renderRecalls(result);
      updatePaging();
      status(message);
      if (preserveKey && tab === 'facts') await showDetail(preserveKey);
      return view;
    } catch (error) { if (view === generation) status(error.message || '无法连接记忆服务。请核对连接设置。', true); }
  }

  for (const target of document.querySelectorAll('[data-memory-tab]')) {
    target.addEventListener('click', () => { selectTab(target.dataset.memoryTab); void loadView(); });
    target.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...document.querySelectorAll('[data-memory-tab]')], index = tabs.indexOf(target);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus(); tabs[next].click();
    });
  }
  el('memory-search').addEventListener('click', () => void loadView());
  el('memory-refresh').addEventListener('click', () => void loadView());
  el('memory-query').addEventListener('input', updatePaging);
  el('memory-query').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void loadView(); } });
  el('memory-filter').addEventListener('change', () => void loadView());
  el('memory-group-by-day').addEventListener('change', arrangeFactRows);
  let characterContexts = [], draftCharacter = null, contextRefresh = 0;
  function selectedScope() {
    const mode = modePicker.value;
    if (mode !== 'roleplay') return { mode };
    return draftCharacter ?? { mode, worldId: worldInput.value.trim(), timelineId: timelineInput.value.trim() };
  }
  function viewAvailable() {
    return !poolSwitching && sameScope(selectedScope(), activeScope);
  }
  function appliedLocation(target = { pool: activePool, scope: activeScope }) {
    const { mode, worldId, timelineId, characterId } = target.scope;
    return [target.pool, scopeLabels[mode], worldId, timelineId, characterId].filter(Boolean).join(' / ');
  }
  function updateScopeControls() {
    const isRoleplay = modePicker.value === 'roleplay';
    el('memory-roleplay-fields').hidden = !isRoleplay;
    worldInput.disabled = timelineInput.disabled = !isRoleplay || Boolean(draftCharacter);
    const available = viewAvailable();
    const hint = poolSwitching ? '。正在切换记忆池。' : available ? '' : '。范围已修改，请点击“查看此范围”。';
    el('memory-applied-scope').textContent = '已应用范围 · ' + appliedLocation() + hint;
    el('memory-query-controls').hidden = !available;
    el('memory-workspace').hidden = !available;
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
        names?.timelineName ?? scope.timelineId].join(' · '), String(index), false, selected === index)));
    el('memory-character-picker').hidden = modePicker.value !== 'roleplay' || !characterContexts.length;
  }
  async function loadCharacterContexts() {
    const requestNumber = ++contextRefresh;
    renderCharacterContexts([]);
    if (poolSwitching || modePicker.value !== 'roleplay') return;
    try {
      const result = await request('contexts');
      if (requestNumber === contextRefresh) renderCharacterContexts(result.characterContexts ?? []);
    } catch { /* The manual scope fields remain available with older services. */ }
  }
  function changeDraft() {
    el('memory-scope-warning').textContent = '';
    updateScopeControls();
    if (reloadAfterDraft && viewAvailable()) void loadView();
  }
  characterPicker.addEventListener('change', () => {
    draftCharacter = characterPicker.value ? characterContexts[Number(characterPicker.value)].scope : null;
    changeDraft();
  });
  modePicker.addEventListener('change', () => {
    changeDraft();
    void loadCharacterContexts();
  });
  for (const input of [worldInput, timelineInput]) input.addEventListener('input', changeDraft);
  el('memory-context-apply').addEventListener('click', () => {
    const scope = selectedScope();
    if (scope.mode === 'roleplay' && ![scope.worldId, scope.timelineId].every(validContextId)) {
      el('memory-scope-warning').textContent = '世界和剧情线 ID 需要 1–48 个字母、数字、下划线或连字符。';
      return;
    }
    activeScope = scope;
    el('memory-scope-warning').textContent = '';
    updateScopeControls();
    void loadView();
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
  el('memory-try-recall').addEventListener('click', async event => {
    if (!viewAvailable()) return;
    const query = el('memory-query').value.trim();
    if (!query) return status('请输入要试问的问题。', true);
    const view = generation, trigger = event.currentTarget;
    trigger.disabled = true;
    status('正在召回…');
    try {
      await request('recall', { query });
      if (view === generation) await loadView();
    } catch (error) { if (view === generation) status(error.message, true); }
    finally { if (view === generation) trigger.disabled = false; }
  });
  updateScopeControls();
  return {
    open() {
      if (!poolSwitching && activePool !== poolPicker.value) {
        activePool = poolPicker.value;
        void loadCharacterContexts();
      }
      updateScopeControls();
      return loadView();
    },
    restorePreferences(saved) {
      if (['facts', 'history', 'recalls'].includes(saved.tab)) selectTab(saved.tab);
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
