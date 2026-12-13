/* Shared by the browser setup page and the macOS WebView. Render private text as
   text nodes only: archive Markdown and quoted conversations never become HTML. */
window.createMemoryViewer = function createMemoryViewer(transport, connection, applyPool) {
  const el = id => document.getElementById(id);
  const poolPicker = el('memory-pool-view');
  const sameScope = (a, b) => ['mode', 'worldId', 'timelineId', 'characterId'].every(key => a[key] === b[key]);
  const searchFields = { facts: el('memory-facts-query'), history: el('memory-history-query') };
  let searchTimer;
  const kinds = { fact: '事实', preference: '偏好', event: '共同经历／事件', open_thread: '约定／提议', relationship: '角色关系' };
  const dates = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const date = value => Number.isFinite(Date.parse(value)) ? dates.format(new Date(value)) : '时间未知';
  const projectFilter = el('memory-project-filter'), historyKind = el('memory-history-kind');
  const reviewBox = el('memory-object-reviews'), reviewItems = el('memory-review-items');

  // Each viewer owns its current selection and its in-flight request counters.
  const state = {
    activePool: poolPicker.value, activeScope: { mode: 'real' }, poolSwitching: false,
    tab: 'facts', generation: 0, detailGeneration: 0, originalGeneration: 0,
    listing: undefined, nextPage: null, selectedKey: null, loadedVersions: [],
    factAnchor: undefined, historyAnchor: undefined,
  };
  let paging = false;
  const cancelSearch = () => clearTimeout(searchTimer);
  const location = () => ({ connection: connection(), pool: state.activePool, scope: state.activeScope });
  const request = (operation, args = {}, target = location()) => transport(operation, { ...args, context: target.scope }, target);
  const queryInput = () => searchFields[state.tab]?.value.trim() || '';
  const queryChanged = () => Boolean(state.listing && queryInput() !== state.listing.query);

  const core = { state, el, node, button, status, request, loadView, connection, sameScope };
  const scope = window.createMemoryScope(core, { poolPicker, location, applyPool, clearView });
  const { destination, viewAvailable } = scope;
  const navigation = { date, cancelSearch, viewAvailable, updatePaging, rowAnchor, detailHeader, focusDetail };
  const dialogs = window.createMemoryDialogs(core, { destination, kinds, viewAvailable });
  const { openDialog, showSupplement, revisionText } = dialogs;
  const history = window.createMemoryHistory(core, navigation, { openDialog, destination, selectTab, compareTexts: dialogs.compareTexts });
  const { renderHistory, renderRecalls, showOriginal } = history;
  const facts = window.createMemoryFacts(core, navigation, dialogs,
    { kinds, selectTab, showOriginal, mutate, reviewBox, reviewItems, destination });
  const { renderList, arrangeFactRows, showDetail } = facts;
  const projects = window.createProjectPanel(el('memory-project-content'), options => openDialog({ ...options, destination: destination(location()) }), revisionText);

  function updatePaging() {
    const changed = queryChanged();
    for (const [id, type] of [['memory-more', 'list'], ['memory-history-more', 'history']]) {
      const more = el(id);
      more.hidden = state.listing?.action !== type || state.nextPage == null;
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
    state.tab = value;
    for (const target of document.querySelectorAll('[data-memory-tab]')) {
      const active = target.dataset.memoryTab === state.tab;
      target.setAttribute('aria-selected', active); target.tabIndex = active ? 0 : -1;
      el('memory-panel-' + target.dataset.memoryTab).hidden = !active;
    }
  }

  function clearView() {
    reviewBox.open = false; reviewBox.hidden = true;
    reviewItems.replaceChildren();
    projects.clear();
    state.selectedKey = null;
    state.loadedVersions = [];
    el('memory-manual').disabled = true;
    el('memory-manual').hidden = state.activeScope.mode === 'legacy';
    el('memory-manual-help').textContent = '正在检查当前记忆服务…';
    el('memory-manual-service').hidden = true;
    state.factAnchor = state.historyAnchor = undefined;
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
    state.listing = undefined; state.nextPage = null; paging = false;
    updatePaging();
    el('memory-recall-tools').hidden = false;
    el('memory-try-recall').disabled = true;
  }
  async function mutate(operation, args, trigger, key, committed) {
    if (!viewAvailable() || !state.listing || !trigger.isConnected || el('memory-detail').hidden) return;
    const view = state.generation, detailView = state.detailGeneration;
    const dest = state.listing.location, live = connection();
    if (dest.connection.serviceUrl !== live.serviceUrl || dest.connection.token !== live.token)
      return status('连接已变化，请刷新后再保存。', true);
    trigger.disabled = true;
    status('正在保存…');
    try {
      const receipt = await request(operation, { requestId: crypto.randomUUID(), ...args }, dest);
      committed?.();
      if (view === state.generation && detailView === state.detailGeneration && viewAvailable()) {
        const message = args.action === 'undo' ? '已撤回。' : '已保存。';
        await loadView(['add', 'add-character'].includes(args.action) ? receipt.key : (state.selectedKey === key ? key : null), message);
      }
    } catch (error) {
      if (view === state.generation && detailView === state.detailGeneration) status(error.message || '保存失败，请刷新后重试。', true);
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
        state.selectedKey = null;
        state.detailGeneration++;
        anchor?.row.classList.remove('is-selected');
      } else state.originalGeneration++;
      if (queryChanged()) { searchFields[state.tab].focus(); void loadView(); return; }
      if (anchor?.row.isConnected) {
        el('main').scrollTop = anchor.top;
        anchor.row.focus({ preventScroll: true });
        anchor.row.scrollIntoView({ block: 'nearest' });
      } else searchFields[state.tab].focus();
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

  async function loadView(preserveKey = null, message = '', loadedCount = 0) {
    clearTimeout(searchTimer);
    const previousScroll = state.factAnchor?.top;
    if (!viewAvailable()) return;
    const view = ++state.generation;
    status('正在读取记忆…');
    clearView(); state.selectedKey = preserveKey;
    try {
      const query = queryInput();
      if (state.tab === 'projects') {
        const target=location();
        await projects.open((op,args)=>request(op,args,target),()=>view===state.generation && state.tab==='projects' && viewAvailable(), projectFilter.value);
        if(view===state.generation)status('');
        return view;
      }
      const action = state.tab === 'facts' ? 'list' : state.tab === 'history' ? 'history' : 'recalls';
      const args = state.tab === 'facts' ? { query, status: el('memory-filter').value, limit: 25 }
        : state.tab === 'history' ? { query, date: el('memory-date').value || undefined, kind: historyKind.value || undefined, limit: 20 } : {};
      const target = location();
      state.listing = { query, action, args, location: target };
      const [stats, result] = await Promise.all([request('stats', {}, target), request(action, args, target)]);
      if (view !== state.generation) return;
      el('memory-summary').textContent = `${stats.active} 条当前范围记忆 · ${stats.pendingConflicts} 条待处理更正${stats.unclassified ? ` · ${stats.unclassified} 条旧记忆待归类` : ''}`;
      if (state.tab === 'facts') {
        state.listing.reviewCount = stats.pendingObjectReviews;
        reviewBox.hidden = target.scope.mode === 'legacy' || state.listing.reviewCount === 0;
        el('memory-review-count').textContent = '待核对的提取候选' + (Number.isInteger(state.listing.reviewCount) ? ' · ' + state.listing.reviewCount + ' 条' : '');
        state.listing.manualEdits = stats.manualEdits === true;
        state.listing.characterWrites = stats.characterWrites === true && state.listing.manualEdits;
        const manual = el('memory-manual');
        manual.hidden = target.scope.mode === 'legacy';
        manual.disabled = !state.listing.manualEdits;
        el('memory-manual-help').textContent = manual.hidden
          ? '先打开一条旧记忆，确认归入现实或剧情后即可编辑。'
          : state.listing.manualEdits ? ''
          : '当前服务支持查看和编辑已有记忆。新增补记和撤回需要更新记忆服务，更新后点击「刷新」。';
        el('memory-manual-service').hidden = manual.hidden || state.listing.manualEdits;
        renderList(result);
      }
      else if (state.tab === 'history') renderHistory(result);
      else renderRecalls(result);
      updatePaging();
      status(message);
      if (preserveKey && state.tab === 'facts') {
        while (view === state.generation && state.nextPage != null && state.listing.factRows.length < loadedCount && !queryChanged()) {
          const priorPage = state.nextPage;
          await loadMore();
          if (priorPage === state.nextPage) break;
        }
        if (view === state.generation) {
          await showDetail(preserveKey);
          if (state.factAnchor && previousScroll != null) state.factAnchor.top = previousScroll;
        }
      }
      return view;
    } catch (error) {
      if (view === state.generation) {
        status(error.message || '无法连接记忆服务。请核对连接设置。', true);
        if (state.tab === 'facts') {
          el('memory-manual-help').textContent = '当前范围读取失败，暂时无法补记。请检查服务地址、令牌和记忆池，然后刷新。';
          el('memory-manual-service').hidden = false;
        }
      }
    }
  }

  async function loadMore() {
    if (!viewAvailable() || !state.listing || state.nextPage == null || paging || queryChanged()) {
      updatePaging();
      return;
    }
    const view = state.generation, { action, args, location: target } = state.listing;
    paging = true;
    updatePaging();
    try {
      const facts = action === 'list';
      const result = await request(action, { ...args, [facts ? 'offset' : 'cursor']: state.nextPage }, target);
      if (view === state.generation && !queryChanged()) (facts ? renderList : renderHistory)(result, true);
    } catch (error) { if (view === state.generation) status(error.message, true); }
    finally {
      if (view === state.generation) { paging = false; updatePaging(); }
    }
  }

  reviewBox.addEventListener('toggle', facts.showReviews);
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
      if (state.tab !== viewTab || !viewAvailable() || el('memories').hidden || !el(viewTab === 'facts' ? 'memory-detail' : 'memory-original').hidden) return;
      if (el('memory-edit-dialog').open) return;
      void loadView();
    }
    function schedule(event) {
      clearTimeout(searchTimer);
      updatePaging();
      if (!event.isComposing && (!state.listing || queryChanged())) searchTimer = setTimeout(find, 300);
    }
    field.addEventListener('compositionstart', () => clearTimeout(searchTimer));
    field.addEventListener('input', schedule);
    field.addEventListener('compositionend', schedule);
    field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); find(); }
    });
  }
  el('memory-edit-dialog').addEventListener('close', () => {
    if (state.tab === 'facts' && !el('memories').hidden && el('memory-detail').hidden && queryChanged()) void loadView();
  });
  for (const control of [el('memory-filter'), historyKind, projectFilter]) control.addEventListener('change', () => void loadView());
  el('memory-group-by-day').addEventListener('change', arrangeFactRows);

  el('memory-character-context').addEventListener('change', scope.changeCharacter);
  el('memory-context-mode').addEventListener('change', scope.changeMode);
  for (const id of ['memory-world', 'memory-timeline']) el(id).addEventListener('input', scope.changeDraft);
  for (const id of ['memory-scope-open', 'overview-scope-open']) el(id).addEventListener('click', scope.openScope);
  el('memory-scope-pool').addEventListener('change', scope.changeDraftPool);
  const scopeDialog = el('memory-scope-dialog'), scopeApply = el('memory-context-apply');
  el('memory-scope-cancel').addEventListener('click', () => scopeDialog.close());
  scopeDialog.addEventListener('cancel', event => { if (scopeApply.disabled) event.preventDefault(); });
  scopeDialog.addEventListener('close', () => { scope.resetScopeDraft(); void scope.loadCharacterContexts(); });
  scopeApply.addEventListener('click', scope.applyDraft);
  el('memory-date').addEventListener('change', () => void loadView());
  poolPicker.addEventListener('change', scope.startPoolChange);
  poolPicker.addEventListener('memory-pool-settled', scope.finishPoolChange);
  for (const id of ['memory-more', 'memory-history-more']) el(id).addEventListener('click', loadMore);
  el('memory-trace-filter').addEventListener('input', () => {
    if (state.tab === 'recalls' && state.listing?.traces) renderRecalls({ traces: state.listing.traces });
  });
  el('memory-recalls-refresh').addEventListener('click', () => void loadView());
  el('memory-try-recall').addEventListener('click', history.tryRecall);
  scope.updateScopeControls();

  return {
    layerTarget: scope.layerTarget,
    open(view, filter) {
      if (view) {
        selectTab(view);
        projectFilter.value = filter || 'all';
        if (view === 'facts') el('memory-filter').value = 'active';
        if (view === 'history') { el('memory-date').value = ''; historyKind.value = ''; }
        if (searchFields[view]) searchFields[view].value = '';
      }
      scope.syncPool();
      return loadView();
    },
    restorePreferences(saved) {
      if (['facts', 'history', 'projects', 'recalls'].includes(saved.tab)) selectTab(saved.tab);
      if (['active', 'conflicts', 'all'].includes(saved.filter)) el('memory-filter').value = saved.filter;
      scope.restoreScope(saved.scope);
      if (!el('memories').hidden) void loadView();
    },
  };
};
