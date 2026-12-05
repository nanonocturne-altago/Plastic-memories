const validSessionId = value => typeof value === 'string' && /^[\p{L}\p{N}_.:@/-]{1,150}$/u.test(value);
const compareSessions = (a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1);

function sessionMetadata(record) {
  const agentId = record.agentId || 'dsh';
  return { agentId, agentName: record.agentName || (agentId === 'dsh' ? 'DSH' : agentId),
    title: typeof record.title === 'string' && record.title.trim() ? record.title.trim().slice(0, 1000) : '未命名会话',
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null };
}

// Draft keys survive a page reload only while this console process is running.
// Bind each entry to its destination so an edited URL cannot inherit a key.
function transferDraftCredentials(preferences, drafts, saving) {
  function field(group, name, slot, destination) {
    if (!group) return;
    const id = JSON.stringify([slot, name, destination ?? '']);
    if (saving) {
      if (typeof group[name] === 'string') drafts[id] = group[name];
      delete group[name];
    } else if (typeof drafts?.[id] === 'string') group[name] = drafts[id];
  }
  const { service, models, dsh } = preferences ?? {};
  field(service, 'localToken', 'service', service?.port);
  field(service, 'qdrantKey', 'service', service?.qdrantUrl);
  field(dsh, 'token', 'dsh', dsh?.serviceUrl);
  for (const role of ['embed', 'rerank', 'page']) {
    field(models, role + 'Key', role, models?.[role + 'Url']);
    const group = models?.connections?.[role];
    field(group, 'key', role + '/connection', group?.url ?? group?.base);
    for (const source of ['local', 'external']) {
      const connection = models?.connections?.[role]?.[source];
      field(connection, 'key', role + '/' + source, connection?.url ?? connection?.base);
    }
  }
}

function deployedCredentials(deployment, connection) {
  const service = { port: deployment.port, localToken: deployment.connection?.token,
    qdrantUrl: deployment.qdrantUrl, qdrantKey: deployment.qdrantKey };
  const models = { connections: {} };
  for (const [role, { url, key }] of Object.entries(deployment.modelConnections ?? {})) {
    if (!url) continue;
    models[role + 'Url'] = url;
    models[role + 'Key'] = key ?? '';
    models.connections[role] = { external: { url, key: key ?? '' } };
  }
  const keys = {};
  transferDraftCredentials({ service, models, dsh: { ...connection } }, keys, true);
  return keys;
}

class MemoryPools {
  constructor({ changed, connected, connection }) {
    this.changed = changed;
    this.connected = connected;
    this.connection = connection;
    this.state = { version: 1, revision: 0, pools: ['fish'], activePool: 'fish', sessions: [] };
    this.localSessions = [];
    this.localRead = false;
    this.managedDsh = null;
    this.pending = Promise.resolve();
    this.livePools = new Map();
    this.livePoolsKnown = false;
    this.catalogGeneration = 0;
    this.dateFormat = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    this.ready = this.load();
    this.setupRemoval();
    this.setupPurposeEditor();
    document.getElementById('add-pool-toggle').addEventListener('click', () => {
      const editor = document.getElementById('new-pool-editor');
      editor.hidden = !editor.hidden;
      document.getElementById('add-pool-toggle').setAttribute('aria-expanded', String(!editor.hidden));
      this.editingPurpose = null;
      this.renderPurpose();
      if (!editor.hidden) document.getElementById('new-pool-name').focus();
    });
    document.getElementById('create-pool').addEventListener('click', () => this.addPool());
    document.getElementById('new-pool-editor').addEventListener('keydown', event => {
      if (event.target.tagName === 'INPUT' && event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void this.addPool(); }
    });
    document.getElementById('service-companion').addEventListener('change', event => {
      const name = event.target.value;
      void this.save(state => { state.activePool = name; }).catch(error => this.report('pool-status', error.message, true));
    });
    document.getElementById('memory-pool-view').addEventListener('change', async event => {
      const select = event.currentTarget, name = select.value;
      if (select.disabled) return;
      select.disabled = true;
      let error;
      try {
        await this.save(state => { state.activePool = name; });
      } catch (cause) {
        error = cause.message || '无法切换记忆池。';
      } finally {
        select.disabled = false;
        select.dispatchEvent(new CustomEvent('memory-pool-settled', { detail: { error } }));
      }
    });
    document.getElementById('read-stage-sessions').addEventListener('click', () => this.readSessions());
    document.getElementById('bind-manual-session').addEventListener('click', () => this.bindManual());
    document.getElementById('manual-session-id').addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void this.bindManual(); }
    });
    document.getElementById('session-search').addEventListener('input', () => this.renderSessions());
    document.getElementById('stage-sessions-list').addEventListener('change', event => {
      const select = event.target.closest('select[data-session-id]');
      if (!select || select.disabled) return;
      const id = select.dataset.sessionId, pool = select.value;
      const previous = this.state.sessions.find(row => row.sessionId === id);
      const record = this.localSessions.find(row => row.sessionId === id) ?? previous;
      if (!record || !this.canBind(id, pool || previous?.pool)) return;
      select.disabled = true;
      void this.storeBinding(record, pool).catch(error => this.report('stage-sessions-status', error.message, true));
    });
  }

  report(id, text, error = false) {
    const element = document.getElementById(id);
    element.textContent = text;
    element.classList.toggle('error', error);
  }

  async request(action, payload = {}) {
    if (action === 'console-state' && payload.state) {
      payload = { ...payload, state: structuredClone(payload.state), draftCredentials: {} };
      transferDraftCredentials(payload.state.preferences, payload.draftCredentials, true);
      for (const [id, key] of Object.entries(payload.draftCredentials)) {
        if (key === this.appliedCredentials?.[id]) delete payload.draftCredentials[id];
      }
    }
    const result = await this.send(action, payload);
    if (action === 'console-state' && result.state) {
      if (result.deployment) this.appliedCredentials = deployedCredentials(result.deployment, result.connection);
      this.draftCredentials = result.draftCredentials;
      this.restoreDraftCredentials(result.state.preferences);
    }
    return result;
  }

  restoreDraftCredentials(preferences) {
    transferDraftCredentials(preferences, this.appliedCredentials, false);
    transferDraftCredentials(preferences, this.draftCredentials, false);
  }

  async send(action, payload) {
    const native = window.webkit?.messageHandlers?.setupHost;
    if (native) return native.postMessage({ action, ...payload });
    if (location.protocol === 'file:') throw new Error('请在 macOS 预览或本机配置服务中管理记忆池。');
    const response = await fetch('/api/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '无法完成记忆池操作。');
    return result;
  }

  async load() {
    try {
      const { state, connection, deployment, managedDsh, embeddingDefaults, deployedEmbedding, windowsSystemCa, portableWindows, canRestartEmbedding, deployedShortQueries } = await this.request('console-state');
      this.deployment = deployment;
      this.installedConnection = connection;
      this.deployedShortQueries = deployedShortQueries;
      this.windowsSystemCa = windowsSystemCa;
      this.canRestartEmbedding = canRestartEmbedding === true;
      this.portableWindows = portableWindows === true;
      this.embeddingDefaults = embeddingDefaults;
      this.deployedEmbedding = deployedEmbedding;
      this.state = state;
      this.setManagedDsh(managedDsh);
      if (connection) this.connected(connection);
      const adoptManagedBindings = this.managedDsh && !state.preferences?.dsh && !this.sessionIds('dsh').length;
      if ((state.revision === 0 || adoptManagedBindings) && Array.isArray(connection?.sessionIds)) {
        const bindings = connection.pools || [{ name: state.pools[0], sessionIds: connection.sessionIds }];
        for (const binding of bindings) {
          if (!state.pools.includes(binding.name)) {
            if (deployment?.connection && (connection.serviceUrl !== deployment.connection.serviceUrl
                || connection.token !== deployment.connection.token)) continue;
            state.pools.push(binding.name);
          }
          for (const id of binding.sessionIds) {
            const record = state.sessions.find(record => record.sessionId === id);
            if (!this.canBind(id, binding.name)) continue;
            if (!record) state.sessions.push({ sessionId: id, ...sessionMetadata({ title: `会话 · ${id}` }), pool: binding.name, selected: true });
            else if (adoptManagedBindings) Object.assign(record, { selected: true, pool: binding.name });
          }
        }
      }
      this.render();
      this.changed(false);
      await this.refreshPools(true);
    } catch (error) {
      this.report('pool-status', error.message || '无法读取已保存的记忆池。', true);
      this.render();
    }
  }

  setManagedDsh(info) {
    this.managedDsh = info ? { pool: info.pool, sessions: new Set(info.sessionIds) } : null;
  }

  canBind(id, pool) {
    return !this.managedDsh || (pool === this.managedDsh.pool && this.managedDsh.sessions.has(id));
  }

  serviceConnection() {
    return this.deployment?.connection ?? null;
  }

  removeFromState(state, removed, primaryPool) {
    for (const name of removed) if (state.pendingPoolPurposes) delete state.pendingPoolPurposes[name];
    state.pools = state.pools.filter(name => !removed.includes(name));
    if (!state.pools.includes(primaryPool)) state.pools.unshift(primaryPool);
    state.sessions = state.sessions.filter(s => !removed.includes(s.pool));
    if (!state.pools.includes(state.activePool)) state.activePool = primaryPool;
  }

  async removalBindings(plan, connection) {
    const { state, connection: installed } = await this.request('console-state');
    const sessions = new Map(plan.sessions.map(s => [s.sessionId, s]));
    if (installed?.serviceUrl?.replace(/\/+$/, '') === connection.serviceUrl.replace(/\/+$/, '') && installed.token === connection.token) {
      const bindings = installed.pools ?? [{ name: plan.legacyPool, sessionIds: installed.sessionIds }];
      for (const binding of bindings.filter(b => b.name === plan.name)) {
        for (const id of binding.sessionIds || []) if (!sessions.has(id)) sessions.set(id, { sessionId: id, agentName: 'DSH' });
      }
    }
    for (const s of state.sessions.filter(s => s.selected && s.pool === plan.name)) sessions.set(s.sessionId, s);
    return { sessions: [...sessions.values()], revision: state.revision };
  }

  setupRemoval() {
    const button = document.getElementById('delete-pool');
    const preview = document.getElementById('pool-removal-preview');
    const confirm = document.getElementById('pool-removal-confirm');
    const commit = document.getElementById('pool-removal-commit');
    let target, busy = false;
    const list = (id, lines) => document.getElementById(id).replaceChildren(...lines.map(line => {
      const item = document.createElement('li');
      item.textContent = line;
      return item;
    }));
    const bindingStamp = ({ sessions, revision }) => JSON.stringify([revision, sessions.map(s => s.sessionId).sort()]);
    const clear = () => {
      target = undefined;
      if (preview.open) preview.close();
      if (confirm.open) confirm.close();
      button.focus();
    };
    for (const dialog of [preview, confirm]) {
      dialog.querySelector('[data-cancel]').onclick = clear;
      dialog.addEventListener('cancel', event => { event.preventDefault(); if (!busy) clear(); });
    }
    button.addEventListener('click', async () => {
      if (button.disabled || busy) return;
      button.disabled = true;
      try {
        await this.flush();
        const name = document.getElementById('service-companion').value;
        const connection = this.serviceConnection();
        if (!connection) throw Error('请先连接目标记忆服务，再查看删除范围。');
        const plan = await this.request('memory-pools', { dshConfig: connection, name, allowPending: this.state.pools.includes(name), operation: 'removal-preview' });
        const bindings = await this.removalBindings(plan, connection);
        target = { name, connection, plan, bindings: bindingStamp(bindings) };
        for (const dialog of [preview, confirm]) {
          dialog.querySelector('[data-service]').textContent = connection.serviceUrl;
          dialog.querySelector('[data-pool]').textContent = name;
        }
        document.getElementById('pool-removal-purpose').textContent =
          (plan.pendingOnly ? this.draftPurpose(name) : plan.purpose) || '未填写';
        const sessions = bindings.sessions;
        list('pool-removal-sessions', sessions.length ? sessions.map(s =>
          (s.agentName ? '[' + s.agentName + '] ' : '') + (s.title && s.title !== s.sessionId ? s.title + ' · ' : '') + s.sessionId) : ['当前服务和本机配置均未发现绑定会话。']);
        const d = plan.data;
        list('pool-removal-data', plan.pendingOnly ? ['此池尚未创建，仅移除本机登记和相关会话绑定。'] : [
          '长期记忆 ' + d.memories + ' 条，版本 ' + d.revisions + ' 条，包括关联证据、待核对候选和冲突。',
          '认识页 ' + d.pages + ' 个，包括草稿和历史版本；召回记录 ' + d.recalls + ' 条。',
          '回合副本 ' + d.turns + ' 条，Markdown 原文档案 ' + plan.archiveFiles + ' 份。',
          ...(plan.archiveFiles ? ['归档目录 · ' + plan.archive] : []),
          ...(plan.externalArchive ? ['自定义归档目录仅清理服务生成的会话分卷、日期档和会话分页。'] : []),
          '专用 Qdrant 向量集合 ' + plan.vectorCollections + ' 个，库内迁移快照 ' + plan.migrations + ' 份。',
          ...(sessions.length ? ['移除此池的控制台绑定。独立配置的 Agent 需重新选池。'] : []),
        ]);
        preview.showModal();
      } catch (error) { this.report('pool-status', error.message, true); }
      finally { button.disabled = false; }
    });
    document.getElementById('pool-removal-next').onclick = () => {
      if (!target || !preview.open) return;
      preview.close();
      confirm.showModal();
      confirm.querySelector('[data-cancel]').focus();
    };
    commit.onclick = async () => {
      if (busy || !target || !confirm.open) return;
      busy = true;
      commit.disabled = confirm.querySelector('[data-cancel]').disabled = true;
      const { name, connection, plan, bindings } = target;
      let deleted = false;
      try {
        const current = this.serviceConnection();
        if (current?.serviceUrl !== connection.serviceUrl || current.token !== connection.token
            || bindingStamp(await this.removalBindings(plan, connection)) !== bindings) {
          throw Error('目标服务或会话绑定已变化，请重新查看删除范围。');
        }
        const result = await this.request('memory-pools', { dshConfig: connection, name, operation: 'remove', ticket: plan.ticket });
        deleted = true;
        this.setLivePools(result);
        this.state = (await this.request('console-state')).state;
        if (result.removed.some(n => this.state.pools.includes(n))) {
          await this.save(state => this.removeFromState(state, result.removed, result.primaryPool));
        } else {
          this.render();
          this.changed(true);
        }
        this.report('pool-status', '已删除记忆池 ' + name + '。');
      } catch (error) {
        await this.refreshPools().catch(() => {});
        this.report('pool-status', (deleted ? '服务已删除此池。' : '') + error.message, true);
      } finally {
        busy = false;
        commit.disabled = confirm.querySelector('[data-cancel]').disabled = false;
        clear();
      }
    };
  }

  draftPurpose(name) {
    const drafts = this.state.pendingPoolPurposes;
    return drafts && Object.hasOwn(drafts, name) ? drafts[name] : '';
  }

  setLivePools(result) {
    this.livePools = new Map(result.pools.map(pool => [pool.name, pool]));
    this.livePoolsKnown = true;
  }

  renderPurpose() {
    const name = this.state.activePool;
    const live = this.livePools.get(name);
    const draft = this.draftPurpose(name);
    const value = live?.purpose || draft;
    if (this.editingPurpose?.name !== name) this.editingPurpose = null;
    const creating = !document.getElementById('new-pool-editor').hidden;
    const editor = document.getElementById('pool-purpose-editor');
    editor.hidden = creating || !this.editingPurpose;
    document.getElementById('pool-purpose-summary').hidden = creating || !editor.hidden;
    const text = document.getElementById('pool-purpose-text');
    text.textContent = value + (draft && draft !== live?.purpose ? (live?.purpose ? ' · 另有待同步用途' : ' · 待同步') : '');
    const edit = document.getElementById('edit-pool-purpose');
    edit.textContent = value ? '✎' : '添加用途';
    edit.setAttribute('aria-label', value ? '修改池用途' : '添加用途');
    edit.title = value ? '修改池用途' : '添加用途';
    edit.setAttribute('aria-expanded', String(!editor.hidden));
  }

  setupPurposeEditor() {
    const input = document.getElementById('pool-purpose-input');
    const edit = document.getElementById('edit-pool-purpose');
    const submit = document.getElementById('save-pool-purpose');
    const close = () => { this.editingPurpose = null; this.renderPurpose(); edit.focus(); };
    edit.onclick = async () => {
      try {
        await this.flush();
        if (!this.livePoolsKnown && this.serviceConnection()) await this.refreshPools();
        const name = this.state.activePool;
        const live = this.livePools.get(name);
        const draft = this.draftPurpose(name);
        if (!this.livePoolsKnown && !draft) throw Error('请先连接记忆服务，再读取池用途。');
        if (live && typeof live.purpose !== 'string') throw Error('请先更新记忆服务，再编辑用途。');
        this.editingPurpose = { name, live, connection: this.serviceConnection() };
        input.value = draft || live?.purpose || '';
        this.renderPurpose();
        input.focus();
      } catch (error) { this.report('pool-status', error.message, true); }
    };
    document.getElementById('cancel-pool-purpose').onclick = close;
    input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); submit.click(); }
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    };
    submit.onclick = async () => {
      const target = this.editingPurpose;
      if (submit.disabled || !target || target.name !== this.state.activePool) return;
      const { name, live, connection } = target;
      const purpose = input.value.trim();
      submit.disabled = true;
      try {
        if (live) {
          if (connection !== this.serviceConnection()) throw Error('目标服务已变化，请重新编辑。');
          const result = await this.request('memory-pools', { dshConfig: connection, operation: 'purpose', name,
            purpose, expectedPurpose: live.purpose, storeId: live.storeId });
          if (connection !== this.serviceConnection()) throw Error('目标服务已切换，请重新读取用途。');
          this.setLivePools(result);
        }
        if (!live || this.draftPurpose(name)) await this.save(state => {
          if (!live && purpose) (state.pendingPoolPurposes ??= {})[name] = purpose;
          else if (state.pendingPoolPurposes) delete state.pendingPoolPurposes[name];
        }, false);
        if (this.editingPurpose === target) close();
        this.report('pool-status', live ? '已保存 ' + name + ' 的用途。' : '已暂存用途，创建池后同步。');
      } catch (error) {
        // Refresh the snapshot for a deliberate retry, preserving what the user typed.
        await this.refreshPools().catch(() => {});
        const fresh = this.livePools.get(name);
        if (this.editingPurpose === target && fresh && fresh.storeId === live?.storeId) {
          target.live = fresh;
          if (fresh.purpose !== live.purpose) {
            this.report('pool-status', '用途已在其他窗口更新为「' + fresh.purpose + '」。可取消或再次保存。', true);
            return;
          }
        }
        this.report('pool-status', error.message, true);
      } finally { submit.disabled = false; }
    };
  }

  async reconcilePools(result, dshConfig, loading = false) {
    const drafts = Object.entries(this.state.pendingPoolPurposes || {});
    const applied = [];
    let syncError;
    for (const [name, purpose] of drafts) {
      if (dshConfig !== this.serviceConnection()) return;
      const live = result.pools.find(p => p.name === name);
      if (live?.purpose === '') {
        try {
          result = await this.request('memory-pools', { dshConfig, operation: 'purpose', name,
            purpose, expectedPurpose: '', storeId: live.storeId });
        } catch (error) { syncError = error; break; }
      }
      if (result.pools.some(p => p.name === name && p.purpose === purpose)) applied.push([name, purpose]);
    }
    if (dshConfig !== this.serviceConnection()) return;
    this.setLivePools(result);
    const removed = result.removed || [];
    if (applied.length || removed.some(n => this.state.pools.includes(n))) {
      const reconcile = state => {
        this.removeFromState(state, removed, result.primaryPool);
        for (const [name,value] of applied) {
          if (state.pendingPoolPurposes?.[name] === value) delete state.pendingPoolPurposes[name];
        }
      };
      if (loading) {
        const state = structuredClone(this.state);
        reconcile(state);
        this.state = (await this.request('console-state', { state })).state;
      } else await this.save(reconcile, false);
    }
    for (const name of this.livePools.keys()) if (!this.state.pools.includes(name)) this.state.pools.push(name);
    this.render();
    if (syncError) this.report('pool-status', '用途尚未同步。' + syncError.message, true);
    return result;
  }

  async refreshPools(loading = false) {
    const dshConfig = this.serviceConnection();
    if (!dshConfig) {
      // A paired service can supply names for browsing and binding without becoming a local deployment.
      if (loading && this.installedConnection) {
        const catalog = await this.request('memory-pools', { dshConfig: this.installedConnection }).catch(() => null);
        for (const { name } of catalog?.pools ?? []) if (!this.state.pools.includes(name)) this.state.pools.push(name);
        this.render();
      }
      return;
    }
    let result;
    try { result = await this.request('memory-pools', { dshConfig }); }
    catch { return; }
    if (Array.isArray(result.pools)) await this.reconcilePools(result, dshConfig, loading);
  }

  async activatePools(dshConfig, names) {
    this.livePools.clear();
    this.livePoolsKnown = false;
    this.editingPurpose = null;
    this.renderPurpose();
    let result = await this.request('memory-pools', { dshConfig });
    for (const name of names) {
      if (!result.removed?.includes(name) && !result.pools.some(pool => pool.name === name)) {
        result = await this.request('memory-pools', { dshConfig, name, purpose: this.draftPurpose(name) });
      }
    }
    await this.reconcilePools(result, dshConfig);
  }

  save(change, notify = true) {
    const task = this.pending.then(async () => {
      await this.ready;
      const previous = structuredClone(this.state);
      try {
        change(this.state);
        const result = await this.request('console-state', { state: this.state });
        this.state = result.state;
      } catch (error) {
        this.state = previous;
        throw error;
      } finally { this.render(); }
      if (notify) this.changed(true);
      return this.state;
    });
    this.pending = task.catch(() => {});
    return task;
  }

  async flush() { await this.ready; await this.pending; }
  sessionIds(agentId) {
    return this.state.sessions.filter(record => record.selected && this.canBind(record.sessionId, record.pool)
      && (!agentId || (record.agentId || 'dsh') === agentId))
      .map(record => record.sessionId);
  }
  bindings(agentId) {
    const selected = new Set(this.sessionIds(agentId));
    return this.state.pools.map(name => ({ name,
      sessionIds: this.state.sessions.filter(record => selected.has(record.sessionId) && record.pool === name).map(record => record.sessionId) }));
  }

  async addPool() {
    const input = document.getElementById('new-pool-name');
    const name = input.value.trim();
    const purposeInput = document.getElementById('new-pool-purpose');
    const purpose = purposeInput.value.trim();
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) {
      this.report('pool-status', '不能使用 Windows 保留名称，例如 con、nul 或 aux。', true);
      input.focus();
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
      this.report('pool-status', '名称需为 1–32 个小写字母、数字、下划线或连字符。', true);
      input.focus();
      return;
    }
    const button = document.getElementById('create-pool');
    if (button.disabled) return;
    button.disabled = true;
    try {
      await this.save(state => {
        if (state.pools.includes(name)) throw new Error('这个记忆池名称已存在，请在上方选择。');
        state.pools.push(name);
        if (purpose) (state.pendingPoolPurposes ??= {})[name] = purpose;
        state.activePool = name;
      });
      input.value = '';
      purposeInput.value = '';
      document.getElementById('new-pool-editor').hidden = true;
      document.getElementById('add-pool-toggle').setAttribute('aria-expanded', 'false');
      try {
        const dshConfig = this.serviceConnection();
        if (!dshConfig) throw new Error('请先部署服务。');
        const result = await this.request('memory-pools', { dshConfig, name, purpose, recreate: true });
        await this.reconcilePools(result, dshConfig);
        if (purpose && this.draftPurpose(name)) throw Error('用途待同步，请检查服务版本。');
        this.report('pool-status', `已创建记忆池 ${name}。`);
      } catch (error) {
        this.report('pool-status', `已在本机登记 ${name}。${purpose ? '用途已暂存。' : ''} ${error.message} 保存并启动服务后同步。`);
      }
      this.render();
    } catch (error) { this.report('pool-status', error.message, true); }
    finally { button.disabled = false; }
  }

  storeBinding(record, pool) {
    const generation = this.catalogGeneration;
    return this.save(state => {
      if (generation !== this.catalogGeneration) throw Error('服务连接已变更，请重新读取会话。');
      const previous = state.sessions.find(item => item.sessionId === record.sessionId);
      if (pool && !state.pools.includes(pool)) throw Error('目标记忆池已变更，请重新选择。');
      if (!pool && !previous) return;
      const next = { ...sessionMetadata(record), sessionId: record.sessionId, pool: pool || previous.pool, selected: Boolean(pool) };
      if (previous) Object.assign(previous, next);
      else state.sessions.push(next);
    }).then(() => {
      if ((record.agentId || 'dsh') === 'dsh') {
        this.report('save-dsh-status', this.managedDsh ? 'DSH 绑定已记入控制台，点击保存同步到试用聊天。' : 'DSH 绑定已记入控制台，导出配置并重新加载后生效。');
      } else this.report('save-dsh-status', '绑定已记入控制台；请在对应 Agent 的适配器中核对实际使用的记忆池。');
    });
  }

  invalidateSessionCatalog() {
    this.catalogGeneration++;
    this.localSessions = [];
    this.localRead = false;
    document.getElementById('session-search').value = '';
    this.report('manual-session-status', '');
    this.renderSessions();
  }

  async readSessions() {
    const button = document.getElementById('read-stage-sessions');
    if (button.disabled) return;
    button.disabled = true;
    const generation = this.catalogGeneration;
    this.report('stage-sessions-status', '正在读取本机会话…');
    try {
      await this.ready;
      if (generation !== this.catalogGeneration) return;
      const result = await this.request('local-sessions', this.connection());
      if (generation !== this.catalogGeneration) return;
      this.setManagedDsh(result.managedDsh);
      const ids = new Set();
      this.localSessions = result.sessions.map(record => ({
        ...sessionMetadata(record), sessionId: validSessionId(record.sessionId) ? record.sessionId : null,
      })).sort(compareSessions).filter(record => {
        if (!record.sessionId) return true;
        if (ids.has(record.sessionId)) return false;
        ids.add(record.sessionId);
        return true;
      });
      this.localRead = true;
      this.render();
    } catch (error) {
      if (generation === this.catalogGeneration) this.report('stage-sessions-status',
        (error.message || '无法读取本机会话。') + (this.localRead ? ' 下方仍显示上次读取的目录。' : ''), true);
    }
    finally { button.disabled = false; }
  }

  async bindManual() {
    const input = document.getElementById('manual-session-id');
    const id = input.value.trim();
    if (!validSessionId(id)) {
      this.report('manual-session-status', '请填写一条完整的会话 ID。', true);
      input.focus();
      return;
    }
    const button = document.getElementById('bind-manual-session');
    if (button.disabled) return;
    button.disabled = true;
    const generation = this.catalogGeneration;
    this.report('manual-session-status', '正在读取会话…');
    try {
      await this.ready;
      if (generation !== this.catalogGeneration) return;
      const pool = document.getElementById('manual-session-pool').value;
      const { session } = await this.request('lookup-session', { ...this.connection(), sessionId: id });
      if (generation !== this.catalogGeneration) return;
      if (session?.sessionId !== id) throw new Error('读取到的会话 ID 不一致，请重新读取。');
      if (!this.canBind(id, pool)) throw new Error('试用聊天仅允许绑定指定的会话和记忆池。');
      await this.storeBinding(session, pool);
      if (generation !== this.catalogGeneration) return;
      if (input.value.trim() === id) input.value = '';
      this.report('manual-session-status', `已绑定到 ${pool}。`);
    } catch (error) {
      if (generation === this.catalogGeneration) this.report('manual-session-status', error.message || '无法读取会话。', true);
    }
    finally { button.disabled = false; }
  }

  row(record, binding, sameTitle, catalogOnlyMissing) {
    const row = document.createElement('div'), label = document.createElement('div');
    row.className = 'stage-session';
    const title = document.createElement('span');
    title.className = 'stage-session-title';
    title.textContent = `[${sessionMetadata(record).agentName}] ${record.title}`;
    label.append(title);
    const date = new Date(record.updatedAt ?? NaN);
    const details = [];
    if (catalogOnlyMissing) details.push('控制台记录 · 本次目录未返回');
    if (Number.isFinite(date.getTime())) details.push(this.dateFormat.format(date));
    if (sameTitle && record.sessionId) details.push(record.sessionId);
    if (details.length) {
      const meta = document.createElement('small');
      meta.className = 'stage-session-updated';
      meta.textContent = details.join(' · ');
      label.append(meta);
    }
    row.append(label);
    const id = record.sessionId;
    const allowed = id && this.state.pools.filter(pool => this.canBind(id, pool));
    if (!allowed?.length) {
      const note = document.createElement('span');
      note.className = 'stage-session-pending';
      note.textContent = id ? '试用环境只读' : '待建立会话';
      row.append(note);
    } else {
      const select = document.createElement('select');
      select.dataset.sessionId = id;
      select.setAttribute('aria-label', title.textContent + ' 的绑定记忆池');
      select.add(new Option('未绑定', ''));
      for (const name of allowed) {
        const pending = this.livePoolsKnown && !this.livePools.has(name);
        select.add(new Option(name + (pending ? ' · 待创建' : ''), name));
      }
      select.value = binding?.selected ? binding.pool : '';
      row.append(select);
    }
    return row;
  }

  render() {
    this.renderPurpose();
    for (const [id, selected] of [['service-companion', this.state.activePool], ['memory-pool-view', this.state.activePool],
      ['manual-session-pool', document.getElementById('manual-session-pool').value || this.state.activePool]]) {
      const select = document.getElementById(id);
      const pools = id === 'manual-session-pool' && this.managedDsh ? [this.managedDsh.pool] : this.state.pools;
      select.replaceChildren(...pools.map(name => new Option(name, name, false, name === selected)));
    }
    this.renderSessions();
  }

  renderSessions() {
    const list = document.getElementById('stage-sessions-list');
    const focusId = list.contains(document.activeElement) && document.activeElement.dataset.sessionId;
    const bindings = new Map(this.state.sessions.map(row => [row.sessionId, row]));
    const records = [...this.localSessions];
    const seen = new Set(records.map(row => row.sessionId));
    for (const row of bindings.values()) if (!seen.has(row.sessionId)) records.push(row);
    records.sort(compareSessions);
    const search = document.getElementById('session-search');
    const query = search.value.trim().toLowerCase();
    document.getElementById('session-search-row').hidden = records.length < 8 && !query;
    const titles = new Map();
    for (const row of records) titles.set(row.title, (titles.get(row.title) || 0) + 1);
    const matches = records.filter(row => !query || [row.title, sessionMetadata(row).agentName, row.sessionId]
      .some(text => text?.toLowerCase().includes(query)));
    list.replaceChildren(...matches.map(row => this.row(row, bindings.get(row.sessionId), titles.get(row.title) > 1, this.localRead && !seen.has(row.sessionId))));
    if (focusId) [...list.querySelectorAll('select')].find(s => s.dataset.sessionId === focusId)?.focus({ preventScroll: true });
    const selected = this.sessionIds().length;
    let text = this.localRead ? `已读取 ${this.localSessions.length} 个本机会话 · 已绑定 ${selected} 个`
      : `已记录 ${selected} 个绑定。点击「读取本机会话」更新列表。`;
    if (query) text += ` · 筛选结果 ${matches.length} 个`;
    else if (this.localRead && !records.length) text = '当前服务暂无已接入 Agent 的会话。请先在 Agent 中打开会话后重新读取。';
    this.report('stage-sessions-status', text);
  }
}
