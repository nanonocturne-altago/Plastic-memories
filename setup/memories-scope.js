window.createMemoryScope = function (core, { poolPicker, location, applyPool, clearView }) {
  const { state, el, node, request, loadView, sameScope, connection } = core;

  const modePicker = el('memory-context-mode');
  const worldInput = el('memory-world'), timelineInput = el('memory-timeline');
  const characterPicker = el('memory-character-context');
  const validContextId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value);
  const scopeLabels = { real: '现实／线上对话', roleplay: '角色扮演', legacy: '旧记忆／待归类' };
  const scopeDialog = el('memory-scope-dialog'), scopePool = el('memory-scope-pool');
  const scopeApply = el('memory-context-apply'), scopeCancel = el('memory-scope-cancel');
  const contextCatalog = new Map();
  let characterContexts = [], draftCharacter = null, contextRefresh = 0;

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

  function selectedScope() {
    const mode = modePicker.value;
    if (mode !== 'roleplay') return { mode };
    return draftCharacter ?? { mode, worldId: worldInput.value.trim(), timelineId: timelineInput.value.trim() };
  }
  function viewAvailable() {
    return !state.poolSwitching;
  }
  function appliedLocation(target = { pool: state.activePool, scope: state.activeScope }) {
    const { mode, worldId, timelineId, characterId } = target.scope;
    return [target.pool, scopeLabels[mode], worldId, timelineId, characterId].filter(Boolean).join(' / ');
  }
  function updateScopeControls() {
    const isRoleplay = modePicker.value === 'roleplay';
    el('memory-roleplay-fields').hidden = !isRoleplay;
    worldInput.disabled = timelineInput.disabled = !isRoleplay || Boolean(draftCharacter);
    el('memory-applied-scope').textContent = appliedLocation();
    el('memory-workspace').hidden = state.poolSwitching;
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
    if (state.poolSwitching || modePicker.value !== 'roleplay') return;
    try {
      const target = { ...location(), pool: scopeDialog.open ? scopePool.value : state.activePool };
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

  function changeCharacter() {
    draftCharacter = characterPicker.value ? characterContexts[Number(characterPicker.value)].scope : null;
    if (draftCharacter) {
      worldInput.value = draftCharacter.worldId;
      timelineInput.value = draftCharacter.timelineId;
    }
    changeDraft();
  }

  function changeMode() {
    changeDraft();
    void loadCharacterContexts();
  }

  function resetScopeDraft() {
    draftCharacter = state.activeScope.characterId ? state.activeScope : null;
    modePicker.value = state.activeScope.mode;
    worldInput.value = state.activeScope.worldId || 'default';
    timelineInput.value = state.activeScope.timelineId || 'main';
    scopePool.replaceChildren(...[...poolPicker.options].map(option => new Option(option.text, option.value)));
    scopePool.value = state.activePool;
    el('memory-scope-warning').textContent = '';
    updateScopeControls();
  }
  function openScope() {
    state.activePool = poolPicker.value;
    resetScopeDraft();
    scopeDialog.showModal();
    void loadCharacterContexts();
  }

  function changeDraftPool() {
    draftCharacter = null;
    modePicker.value = 'real';
    worldInput.value = 'default';
    timelineInput.value = 'main';
    updateScopeControls();
    void loadCharacterContexts();
  }

  async function applyDraft() {
    const scope = selectedScope(), pool = scopePool.value;
    if (scope.mode === 'roleplay' && ![scope.worldId, scope.timelineId].every(validContextId)) {
      el('memory-scope-warning').textContent = '世界和剧情线 ID 需要 1–48 个字母、数字、下划线或连字符。';
      return;
    }
    scopeApply.disabled = scopeCancel.disabled = true;
    try {
      if (pool !== state.activePool) await applyPool(pool);
      if (state.activePool !== pool || !sameScope(scope, state.activeScope)) {
        for (const id of ['memory-facts-query', 'memory-history-query', 'memory-trace-filter', 'memory-project-search']) el(id).value = '';
      }
      state.activePool = pool;
      state.activeScope = scope;
      scopeDialog.close();
      updateScopeControls();
      if (el('overview').hidden) await loadView();
      else el('overview').dispatchEvent(new Event('memory-scope-applied'));
    } catch (error) { el('memory-scope-warning').textContent = error.message || '切换失败，请重试。'; }
    finally { scopeApply.disabled = scopeCancel.disabled = false; }
  }

  function startPoolChange() {
    state.poolSwitching = true;
    state.generation++;
    clearView();
    updateScopeControls();
    void loadCharacterContexts();
  }

  function finishPoolChange(event) {
    state.poolSwitching = false;
    state.activePool = poolPicker.value;
    el('memory-scope-warning').textContent = event.detail.error ?? '';
    updateScopeControls();
    void loadCharacterContexts();
    void loadView();
  }

  function syncPool() {
    if (!state.poolSwitching && state.activePool !== poolPicker.value) {
      state.activePool = poolPicker.value;
      void loadCharacterContexts();
    }
    updateScopeControls();
  }

  function restoreScope(remembered) {
    draftCharacter = null;
    if (remembered?.mode === 'roleplay' && [remembered.worldId, remembered.timelineId].every(validContextId)) {
      const { worldId, timelineId, characterId } = remembered;
      state.activeScope = { mode: 'roleplay', worldId, timelineId, ...(validContextId(characterId) ? { characterId } : {}) };
      draftCharacter = state.activeScope.characterId ? state.activeScope : null;
      worldInput.value = worldId;
      timelineInput.value = timelineId;
    } else state.activeScope = { mode: remembered?.mode === 'legacy' ? 'legacy' : 'real' };
    modePicker.value = state.activeScope.mode;
    updateScopeControls();
    void loadCharacterContexts();
  }

  function layerTarget(overrideConnection, pool = poolPicker.value) {
    const target = { connection: overrideConnection ?? connection(), scope: state.activeScope, pool };
    return { label: appliedLocation(target), pool: target.pool, scope: target.scope, read: (operation, args) => request(operation, args, target) };
  }

  return { destination, viewAvailable, layerTarget, updateScopeControls, syncPool, restoreScope,
    openScope, resetScopeDraft, loadCharacterContexts, changeDraft, changeCharacter, changeMode,
    changeDraftPool, applyDraft, startPoolChange, finishPoolChange };
};
