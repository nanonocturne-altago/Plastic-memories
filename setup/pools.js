const validSessionId = value => typeof value === 'string' && /^[\p{L}\p{N}_.:@/-]{1,150}$/u.test(value);
const compareSessions = (a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1);

function sessionMetadata(record) {
  const agentId = record.agentId || 'dsh';
  return { agentId, agentName: record.agentName || (agentId === 'dsh' ? 'DSH' : agentId),
    title: typeof record.title === 'string' && record.title.trim() ? record.title.trim().slice(0, 1000) : '未命名会话',
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null };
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
    this.livePools = new Set();
    this.livePoolsKnown = false;
    this.expandedPools = new Map();
    this.dateFormat = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    this.ready = this.load();
    document.getElementById('add-pool-toggle').addEventListener('click', () => {
      const editor = document.getElementById('new-pool-editor');
      editor.hidden = !editor.hidden;
      document.getElementById('add-pool-toggle').setAttribute('aria-expanded', String(!editor.hidden));
      if (!editor.hidden) document.getElementById('new-pool-name').focus();
    });
    document.getElementById('create-pool').addEventListener('click', () => this.addPool());
    document.getElementById('new-pool-name').addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); void this.addPool(); }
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
      if (event.key === 'Enter') { event.preventDefault(); void this.bindManual(); }
    });
    document.getElementById('stage-sessions-list').addEventListener('change', event => {
      const input = event.target;
      if (!input.matches('input[type="checkbox"]') || !this.canBind(input.value, input.dataset.pool)) return;
      const record = this.localSessions.find(item => item.sessionId === input.value)
        || this.state.sessions.find(item => item.sessionId === input.value);
      void this.save(state => {
        const previous = state.sessions.find(item => item.sessionId === input.value);
        const next = { sessionId: input.value, ...sessionMetadata(record ?? { title: input.value }),
          pool: input.dataset.pool, selected: input.checked };
        if (previous) Object.assign(previous, next);
        else state.sessions.push(next);
      }).catch(error => this.report('stage-sessions-status', error.message, true));
    });
  }

  report(id, text, error = false) {
    const element = document.getElementById(id);
    element.textContent = text;
    element.classList.toggle('error', error);
  }

  async request(action, payload = {}) {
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
      const { state, connection, managedDsh, embeddingDefaults, deployedEmbedding, windowsSystemCa, deployedShortQueries } = await this.request('console-state');
      this.deployedShortQueries = deployedShortQueries;
      this.windowsSystemCa = windowsSystemCa;
      this.embeddingDefaults = embeddingDefaults;
      this.deployedEmbedding = deployedEmbedding;
      this.state = state;
      this.setManagedDsh(managedDsh);
      if (connection) this.connected(connection);
      const adoptManagedBindings = this.managedDsh && !state.preferences?.dsh && !this.sessionIds('dsh').length;
      if ((state.revision === 0 || adoptManagedBindings) && Array.isArray(connection?.sessionIds)) {
        const bindings = connection.pools || [{ name: state.pools[0], sessionIds: connection.sessionIds }];
        for (const binding of bindings) {
          if (!state.pools.includes(binding.name)) state.pools.push(binding.name);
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
      await this.refreshPools();
    } catch (error) {
      this.report('pool-status', error.message || '无法读取已保存的记忆池。', true);
      this.render();
    }
  }

  setManagedDsh(info) {
    if (info) this.managedDsh = { pool: info.pool, sessions: new Set(info.sessionIds) };
  }

  canBind(id, pool) {
    return !this.managedDsh || (pool === this.managedDsh.pool && this.managedDsh.sessions.has(id));
  }

  async refreshPools() {
    let result;
    try { result = await this.request('memory-pools', this.connection()); }
    catch { return; }
    const names = result.pools?.map(pool => pool.name);
    if (!Array.isArray(names) || !names.every(name => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name))) return;
    this.livePools = new Set(names);
    this.livePoolsKnown = true;
    for (const name of names) if (!this.state.pools.includes(name)) this.state.pools.push(name);
    this.render();
  }

  async activatePools() {
    const connection = this.connection();
    let result = await this.request('memory-pools', connection);
    for (const name of this.state.pools) {
      if (!result.pools.some(pool => pool.name === name)) result = await this.request('memory-pools', { ...connection, name });
    }
    this.livePools = new Set(result.pools.map(pool => pool.name));
    this.livePoolsKnown = true;
    for (const name of this.livePools) if (!this.state.pools.includes(name)) this.state.pools.push(name);
    this.render();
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
        state.activePool = name;
      });
      input.value = '';
      document.getElementById('new-pool-editor').hidden = true;
      document.getElementById('add-pool-toggle').setAttribute('aria-expanded', 'false');
      try {
        const result = await this.request('memory-pools', { ...this.connection(), name });
        this.livePools = new Set(result.pools.map(pool => pool.name));
        this.livePoolsKnown = true;
        this.report('pool-status', `已创建记忆池 ${name}。`);
      } catch {
        this.report('pool-status', `已保存 ${name}。保存并启动记忆服务后会创建该记忆池。`);
      }
      this.render();
    } catch (error) { this.report('pool-status', error.message, true); }
    finally { button.disabled = false; }
  }

  async readSessions() {
    const button = document.getElementById('read-stage-sessions');
    if (button.disabled) return;
    button.disabled = true;
    this.report('stage-sessions-status', '正在读取本机会话…');
    try {
      await this.ready;
      const result = await this.request('local-sessions', this.connection());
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
    } catch (error) { this.report('stage-sessions-status', error.message || '无法读取本机会话。', true); }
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
    this.report('manual-session-status', '正在读取会话…');
    try {
      await this.ready;
      const pool = document.getElementById('manual-session-pool').value;
      const { session } = await this.request('lookup-session', { ...this.connection(), sessionId: id });
      if (session?.sessionId !== id) throw new Error('读取到的会话 ID 不一致，请重新读取。');
      if (!this.canBind(id, pool)) throw new Error('此会话在当前测试构建中仅可查看。');
      await this.save(state => {
        const record = state.sessions.find(item => item.sessionId === id);
        const next = { sessionId: id, ...sessionMetadata(session), pool, selected: true };
        if (record) Object.assign(record, next);
        else state.sessions.push(next);
        this.expandedPools.set(pool, true);
      });
      input.value = '';
      this.report('manual-session-status', `已绑定到 ${pool}。`);
    } catch (error) { this.report('manual-session-status', error.message || '无法读取会话。', true); }
    finally { button.disabled = false; }
  }

  row(record, pool, showTime) {
    const row = document.createElement('label');
    row.className = 'stage-session';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = record.sessionId || '';
    input.dataset.pool = pool;
    const readOnly = Boolean(record.sessionId && !this.canBind(record.sessionId, pool));
    input.disabled = !record.sessionId || readOnly;
    const binding = this.state.sessions.find(item => item.sessionId === record.sessionId && item.selected
      && this.canBind(item.sessionId, item.pool));
    input.checked = binding?.pool === pool;
    const title = document.createElement('span');
    title.className = 'stage-session-title';
    title.textContent = `[${sessionMetadata(record).agentName}] ${record.title}`;
    if (showTime) {
      const date = new Date(record.updatedAt ?? NaN);
      const known = Number.isFinite(date.getTime());
      const time = document.createElement(known ? 'time' : 'span');
      time.className = 'stage-session-updated';
      time.textContent = known ? `更新于 ${this.dateFormat.format(date)}` : '更新时间未知';
      if (known) time.dateTime = date.toISOString();
      title.append(time);
    }
    row.append(input, title);
    if (readOnly || !record.sessionId || (binding && binding.pool !== pool)) {
      const badge = document.createElement('span');
      badge.className = 'stage-session-pending';
      badge.textContent = readOnly ? '仅查看' : record.sessionId ? `已绑定 ${binding.pool}` : '待建立会话';
      row.append(badge);
    }
    return row;
  }

  render() {
    const focused = document.activeElement;
    const selectedRow = focused?.matches('.stage-session input') ? { id: focused.value, pool: focused.dataset.pool } : null;
    for (const [id, selected] of [['service-companion', this.state.activePool], ['memory-pool-view', this.state.activePool],
      ['manual-session-pool', document.getElementById('manual-session-pool').value || this.state.activePool]]) {
      const select = document.getElementById(id);
      select.replaceChildren(...this.state.pools.map(name => new Option(name, name, false, name === selected)));
    }
    const groups = this.state.pools.map(pool => {
      const group = document.createElement('details');
      group.className = 'memory-pool-group';
      group.open = this.expandedPools.get(pool) ?? true;
      group.addEventListener('toggle', () => this.expandedPools.set(pool, group.open));
      const heading = document.createElement('summary');
      const name = document.createElement('span');
      name.textContent = pool;
      const count = document.createElement('span');
      count.className = 'memory-pool-count';
      count.textContent = `${this.state.sessions.filter(record => record.pool === pool && record.selected && this.canBind(record.sessionId, pool)).length} 个会话`;
      if (this.livePoolsKnown && !this.livePools.has(pool)) count.textContent += ' · 待创建';
      heading.append(name, count);
      const options = document.createElement('fieldset');
      options.setAttribute('aria-label', pool + ' 的会话绑定');
      const records = [...this.localSessions];
      for (const record of this.state.sessions) {
        if (record.pool === pool && !records.some(item => item.sessionId === record.sessionId)) records.push(record);
      }
      records.sort(compareSessions);
      const titles = new Map();
      for (const record of records) titles.set(record.title, (titles.get(record.title) ?? 0) + 1);
      options.append(...records.map(record => this.row(record, pool, titles.get(record.title) > 1)));
      if (!records.length) {
        const empty = document.createElement('p');
        empty.className = 'session-picker-status status';
        empty.textContent = '读取本机会话，或在下方输入会话 ID 绑定。';
        options.append(empty);
      }
      group.append(heading, options);
      return group;
    });
    document.getElementById('stage-sessions-list').replaceChildren(...groups);
    if (selectedRow) {
      const restored = [...document.querySelectorAll('.stage-session input')]
        .find(input => input.value === selectedRow.id && input.dataset.pool === selectedRow.pool);
      restored?.focus({ preventScroll: true });
    }
    const selected = this.sessionIds().length;
    const anyRecord = this.localSessions.length || this.state.sessions.length;
    let text = this.localRead ? `已读取 ${this.localSessions.length} 个本机会话，已选择 ${selected} 个会话。`
      : `已选择 ${selected} 个会话。每个会话绑定一个记忆池，改选时自动调整归属。`;
    if (!anyRecord) text = this.localRead ? '暂无已接入 Agent 的本机会话。' : '按记忆池选择允许使用记忆的会话。';
    else if (!this.localSessions.some(record => record.sessionId) && !this.state.sessions.length) {
      text = '请先在 Agent 里发送一条消息，建立会话后再读取。';
    }
    this.report('stage-sessions-status', text);
  }
}
