// The overview and library use one applied target. Draft choices never change the counts.
window.createLayerOverview = function (viewer, pools) {
  const el = id => document.getElementById(id);
  const session = el('layers-session');
  const unavailable = '未取得状态，请检查服务连接和版本。';
  let generation = 0, permissionGeneration = 0, timer, permissionViewVisible = false;
  const poolPicker = el('permission-pool');
  let entries = [], permissionPool, chosenPool, lastCatalogGeneration, permissionMessage = '', permissionFailed = false;

  function displayPermission() {
    const live = entries.find(entry => entry.id === session.value)?.historyPermissions;
    const note = el('layers-permissions');
    note.classList.toggle('error', permissionFailed);
    note.textContent = permissionMessage || (!session.value
      ? (session.options.length > 1 ? '请选择会话查看运行回报。' : '此池暂无已绑定或已上报的会话。')
      : !live ? '尚未收到此会话的原文权限。请打开会话，并检查宿主适配器是否支持上报。'
      : '保存新副本' + (live.captureTurns ? '已开启' : '已关闭') + ' · 聊天读取原文' + (live.allowHistoryRead ? '已开启' : '已关闭'));
    if (live && !session.value.startsWith('agent:')) {
      const changed = ['captureTurns', 'allowHistoryRead'].some(key =>
        document.querySelector('#dsh [name="' + key + '"]').checked !== live[key]);
      if (changed) note.textContent += '。当前开关与该会话的运行回报不同。';
    }
  }
  for (const control of document.querySelectorAll('#dsh [name=captureTurns], #dsh [name=allowHistoryRead]')) {
    control.addEventListener('input', displayPermission);
  }
  session.onchange = displayPermission;
  poolPicker.onchange = () => { chosenPool = poolPicker.value; void refreshPermissions(); };

  async function refreshPermissions() {
    clearTimeout(timer);
    if (!pools.state.pools.includes(chosenPool)) chosenPool = undefined;
    const n = ++permissionGeneration, target = viewer.layerTarget(undefined, chosenPool);
    poolPicker.replaceChildren(...pools.state.pools.map(name => new Option(name, name, false, name === target.pool)));
    const records = pools.state.sessions.filter(s => s.selected && s.pool === target.pool && pools.canBind(s.sessionId, s.pool));
    const names = new Map(records.map(s => [s.sessionId, '[' + (s.agentName || s.agentId || 'DSH') + '] ' + s.title]));
    function show(rows, message = '', failed = false) {
      const selected = permissionPool === target.pool ? session.value : '';
      permissionPool = target.pool;
      permissionMessage = message;
      permissionFailed = failed;
      entries = rows;
      for (const { id } of rows) if (!names.has(id)) {
        const known = pools.localSessions.find(row => row.sessionId === id);
        const agent = known?.agentName || (/^agent:([^:]+):/.exec(id)?.[1] ?? 'DSH');
        names.set(id, '[' + agent + '] ' + (known?.title || id));
      }
      session.replaceChildren(new Option('选择会话', ''), ...Array.from(names, ([id, name]) => new Option(name, id)));
      session.value = names.has(selected) ? selected : names.size === 1 ? names.keys().next().value : '';
      session.disabled = !names.size;
      displayPermission();
    }
    if (permissionPool !== target.pool || lastCatalogGeneration !== pools.catalogGeneration) {
      lastCatalogGeneration = pools.catalogGeneration;
      show([], '正在读取所选记忆池的会话权限…');
    }
    try {
      const { sessions } = await target.read('layers', { view: 'permissions' });
      if (!Array.isArray(sessions)) throw Error('无效的权限回报');
      if (n === permissionGeneration) show(sessions);
    } catch {
      if (n === permissionGeneration) show([], '无法读取此池的会话权限。请检查记忆服务地址、令牌和运行状态。', true);
    }
    if (n === permissionGeneration && permissionViewVisible && !document.hidden) timer = setTimeout(refreshPermissions, 8000);
  }

  async function refresh() {
    if (!el('dsh').hidden) return refreshPermissions();
    const n = ++generation;
    const service = !el('service').hidden;
    const connection = service ? pools.serviceConnection() : null;
    const target = viewer.layerTarget(connection);
    const overview = !el('overview').hidden, legacy = target.scope.mode === 'legacy';
    const facts = el('layers-facts'), history = el('layers-history'), pages = el('layers-pages');
    el('overview-projects').disabled = legacy;
    el('layers-scope').textContent = target.label;
    facts.textContent = history.textContent = pages.textContent = '正在读取…';
    if (service) {
      el('archive-scope').textContent = target.label;
      el('archive-readability').textContent = connection ? '正在读取…' : '尚未连接部署';
      el('archive-path').textContent = '';
      el('archive-dates').hidden = true;
      if (!connection) return;
    }
    const stats = overview ? target.read('stats').then(data => {
      if (n === generation) facts.textContent = data.active + ' 条记忆';
    }).catch(() => { if (n === generation) facts.textContent = unavailable; }) : null;
    try {
      const data = await target.read('layers');
      if (n !== generation) return;
      const h = data.history;
      history.textContent = h.turns + ' 个回合副本 · ' + (data.archiveAvailable ? h.archives + ' 份归档' : '归档目录暂不可完整读取');
      if (service) {
        el('archive-readability').textContent = data.archiveAvailable ? '可读取' : '暂不可完整读取';
        el('archive-path').textContent = data.archiveDirectory ?? '';
        el('archive-dates').hidden = !data.archiveAvailable;
        el('archive-content-date').textContent = h.latestContentDate || (h.archives ? (Object.hasOwn(h, 'latestContentDate') ? '未记录内容日期' : '服务未提供') : '暂无归档');
        el('archive-file-write').textContent = h.fileModifiedLocal || (h.archives ? '服务未提供' : '暂无归档');
      }
      pages.textContent = legacy ? '请选择现实或剧情范围' : data.pages.effective + ' 页有生效内容 · ' + data.pages.draft + ' 页有待审草稿';
      if (!legacy) pages.append(document.createElement('br'), data.pages.staleRefs + ' 条失效引用');
    } catch {
      if (n === generation) {
        history.textContent = pages.textContent = unavailable;
        if (service) el('archive-readability').textContent = unavailable;
      }
    }
    await stats;
  }
  new IntersectionObserver(([entry]) => {
    permissionViewVisible = entry.isIntersecting;
    if (permissionViewVisible && !document.hidden) void refreshPermissions();
    else clearTimeout(timer);
  }).observe(session);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && permissionViewVisible) void refreshPermissions();
    else if (!document.hidden && !el('overview').hidden) void refresh();
  });
  return { refresh };
};
