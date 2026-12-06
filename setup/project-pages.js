window.createProjectPanel = function (panel, openDialog, revisionText) {
  let timer,
    generation = 0;
  const tools = document.getElementById('memory-project-tools');
  const search = document.getElementById('memory-project-search');
  const create = document.getElementById('memory-project-new');
  const names = { overview: '项目概况', decisions: '决定与更正', followup: '待办与疑问' };
  function node(tag, text, cls) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  const button = (label, fn) => {
    const b = node('button', label, 'button');
    b.type = 'button';
    b.onclick = fn;
    return b;
  };
  function clear() {
    generation++;
    clearTimeout(timer);
    panel.replaceChildren();
    tools.hidden = false;
    search.oninput = create.onclick = null;
    create.disabled = true;
  }
  async function open(request, active, filter = 'all') {
    clear();
    const g = generation,
      valid = () => g === generation && active();
    let catalog = await request('project', { action: 'list' });
    if (!valid()) return;
    const details = node('div', undefined, 'library-record'), listing = node('div', undefined, 'project-index');
    const status = node('p', '', 'status');
    status.setAttribute('role', 'status');
    let ticket = 0, currentTitle = '', lastRow, dirty = false;
    const labels = { effective: '已生效内容', draft: '待审核草稿', staleRefs: '失效引用' };
    const showError = e => { if (valid()) status.textContent = e.message || '操作失败。'; };
    function showIndex() {
      const term = search.value.trim().toLowerCase();
      const matches = catalog.pages.filter(p => !(filter in labels) || p[filter]);
      const visible = matches.filter(p => p.title.toLowerCase().includes(term));
      listing.replaceChildren();
      for (const p of visible) {
        const row = button('', () => {
          lastRow = p.title;
          currentTitle = p.title;
          dirty = false;
          void perform({ action: 'view' });
        });
        row.className = 'memory-row';
        row.dataset.title = p.title;
        const states = Object.keys(labels).filter(key => p[key]).map(key => labels[key]);
        const meta = [Number.isInteger(p.rev) && p.rev > 0 ? '第 ' + p.rev + ' 版' : '', ...states].filter(Boolean);
        row.append(node('span', '《' + p.title + '》', 'memory-row-text'),
          node('span', meta.join(' · ') || (p.policy === 'off' ? '已收回授权' : '暂无生效内容'), 'memory-row-meta'));
        listing.append(row);
      }
      if (!visible.length) listing.append(node('p', term ? '没有匹配主题名称的认识页。' :
        '当前范围没有' + (labels[filter] || '认识页') + '。', 'memory-empty'));
      return matches;
    }
    function back() {
      ticket++; clearTimeout(timer); currentTitle = ''; dirty = false;
      status.textContent = ''; details.replaceChildren(); details.hidden = true;
      tools.hidden = listing.hidden = false;
      const row = [...listing.children].find(item => item.dataset.title === lastRow);
      (row || search).focus();
    }
    search.oninput = showIndex;
    if (filter in labels && catalog.classifications !== true) {
      panel.append(node('p', '未取得分类状态，请更新记忆服务后刷新。', 'status'));
      return;
    }
    create.disabled = false;
    create.onclick = () => {
      const body = node('div', undefined, 'library-dialog-body');
      const title = node('input');
      title.type = 'text'; title.maxLength = 80;
      const label = node('label', '主题名称');
      label.append(title);
      body.append(label, node('p', '新页默认仅手动编辑。可在整理授权中启用模型起草。', 'status'));
      openDialog({ title: '新建认识页', body, initial: title, confirm: '创建',
        ready: () => Boolean(title.value.trim()), dirty: () => Boolean(title.value.trim()),
        submit: async () => {
          if (!valid()) throw new Error('范围已变化，请重新打开认识页。');
          const name = title.value.trim();
          const existing = await request('project', { action: 'view', title: name });
          if (existing.policy) throw new Error('此主题已有认识页，请从列表打开。');
          if (!valid()) throw new Error('范围已变化，请重新打开认识页。');
          const page = await request('project', { action: 'authorize', title: name, revision: existing.revision,
            epoch: existing.epoch, policy: 'manual', route: null });
          if (!valid()) return;
          filter = document.getElementById('memory-project-filter').value = 'all';
          search.value = ''; currentTitle = lastRow = page.title;
          catalog.pages = [...catalog.pages.filter(p => p.title !== page.title), { title: page.title, rev: page.revision, policy: page.policy }]
            .sort((a, b) => a.title.localeCompare(b.title));
          showIndex(); render(page);
        } });
    };
    showIndex();
    details.hidden = true;
    panel.append(listing, status, details);
    async function perform(fields, propagate = false) {
      if (!valid()) return;
      const n = ++ticket;
      clearTimeout(timer);
      try {
        const page = await request('project', { title: currentTitle, ...fields });
        if (!valid() || n !== ticket) return;
        if (fields.action === 'poll' || (fields.action === 'view' && dirty)) return;
        if (fields.action !== 'view') {
          catalog = await request('project', { action: 'list' });
          if (!valid() || n !== ticket) return;
          if (!showIndex().some(p => p.title === currentTitle)) {
            back();
            status.textContent = '已更新。';
            return;
          }
        }
        dirty = false;
        render(page);
        status.textContent = page.error || (page.pending ? '正在使用所选连接起草…' : '');
        if (page.pending)
          timer = setTimeout(() => {
            if (valid() && !dirty) void perform({ action: 'view' });
          }, 1200);
      } catch (e) {
        if (propagate) throw e;
        if (valid() && n === ticket) showError(e);
      }
    }
    function render(p) {
      details.replaceChildren();
      const stamp = { revision: p.revision, epoch: p.epoch };
      const act = (action, args = {}, propagate = false) => perform({ action, ...stamp, ...args }, propagate);
      function sheet(title, fields, confirm, submit, dirty = () => false, ready) {
        const body = node('div', undefined, 'library-dialog-body');
        body.append(node('p', '《' + p.title + '》 · 第 ' + p.revision + ' 版', 'status'), ...fields);
        if (p.pending) {
          clearTimeout(timer);
          document.getElementById('memory-edit-dialog').addEventListener('close', () => {
            if (valid() && currentTitle === p.title) void perform({ action: 'view' });
          }, { once: true });
        }
        openDialog({ title, body, confirm, dirty, ready, submit });
      }
      tools.hidden = listing.hidden = true;
      details.hidden = false;
      const heading = node('h3', '《' + p.title + '》');
      heading.tabIndex = -1;
      const access = node('select');
      access.setAttribute('aria-label', '页面整理授权');
      for (const [v, label] of [
        ['', '请选择整理方式'],
        ['manual', '仅手动编辑'],
        ['review', '手动编辑并允许模型起草'],
        ['off', '收回页面授权'],
      ])
        access.add(new Option(label, v));
      const savedAccess = p.policy === 'manual' && p.route ? 'review' : p.policy || '';
      access.value = savedAccess;
      const model = node('select');
      model.setAttribute('aria-label', '整理模型');
      model.add(new Option('请选择起草模型', ''));
      for (const r of p.routes) model.add(new Option(r.label, r.id));
      if (p.route && !p.routes.some((r) => r.id === p.route)) model.add(new Option('原连接离线', p.route));
      model.value = p.route || '';
      const modelField = node('label', '整理模型');
      modelField.append(model);
      const modelHint = node('p', '可从本页或已绑定聊天请求草稿。逐段接受后生效。', 'status');
      function showModelChoice() {
        modelField.hidden = modelHint.hidden = access.value !== 'review';
      }
      access.onchange = showModelChoice;
      const header = node('header', undefined, 'library-subhead');
      details.append(button('返回认识页列表', back), header,
        node('p', access.selectedOptions[0].textContent + (savedAccess === 'review' ? ' · ' + model.selectedOptions[0].textContent + '（草稿需确认）' : '') + ' · 第 ' + p.revision + ' 版', 'memory-row-meta'));
      header.append(heading, button('调整整理授权', () => {
          access.value = savedAccess; model.value = p.route || ''; showModelChoice();
          sheet('整理授权', [access, modelField, modelHint], '保存授权', () =>
            act('authorize', { policy: access.value, route: access.value === 'review' ? model.value : null }, true),
            () => access.value !== savedAccess || (access.value === 'review' && model.value !== (p.route || '')),
            () => Boolean(access.value) && (access.value !== 'review' || p.routes.some(r => r.id === model.value)));
        }));
      if (!p.policy || p.policy === 'off') return;
      const inputs = new Map();
      const refsLabel = (refs) => refs.map((r) => r.key + ' · v' + r.revision).join('、');
      const sourceList = node('details');
      sourceList.append(node('summary', '当前可用依据（' + p.sources.length + '）'));
      for (const f of p.sources) sourceList.append(node('p', f.key + ' · v' + f.revision + '　' + f.text));
      const drafts = node('details', undefined, 'library-disclosure project-drafts');
      const draft = p.draft;
      if (draft) {
        drafts.append(node('summary', '审核草稿 · ' + draft.sections.length + ' 段'));
        drafts.open = filter === 'draft';
      }
      if (draft?.omitted)
        details.append(
          node('p', '模型返回的 ' + draft.omitted + ' 段缺少有效内容或引用，已从草稿中略去。', 'status')
        );
      for (const s of p.sections) {
        const suggestion = draft?.sections.find(item => item.id === s.id);
        if (filter === 'draft' && !suggestion || filter === 'effective' && (!s.text || s.stale)
            || filter === 'staleRefs' && !s.stale && !suggestion?.stale) continue;
        const block = node('article', undefined, 'project-section');
        const sectionHead = node('header', undefined, 'library-subhead');
        sectionHead.append(node('h4', names[s.id]));
        block.append(sectionHead);
        const text = node('textarea');
        text.setAttribute('aria-label', names[s.id] + '生效内容');
        text.value = s.text;
        const lock = node('input');
        lock.type = 'checkbox';
        lock.checked = s.locked;
        const lockLabel = node('label');
        lockLabel.append(lock, document.createTextNode('锁定此段'));
        const check = node('details');
        check.append(node('summary', '引用当前事实'));
        // Keep existing references first, even on services that only return recent candidates.
        const isRef = (f, ref) => f.key === ref.key && f.revision === ref.revision;
        const candidates = [
          ...s.refs.map(ref => p.sources.find(f => isRef(f, ref)) || ref),
          ...p.sources.filter(f => !s.refs.some(ref => isRef(f, ref))),
        ];
        const sources = candidates.map((f) => {
          const cb = node('input');
          cb.type = 'checkbox';
          cb.checked = s.refs.some((ref) => ref.key === f.key && ref.revision === f.revision);
          const label = node('label');
          label.append(cb, document.createTextNode((f.text || '已有引用，请核对版本') + ' · ' + f.key + ' v' + f.revision));
          check.append(label);
          return [cb, f];
        });
        inputs.set(s.id, () => ({
          id: s.id,
          text: text.value,
          locked: lock.checked,
          refs: sources.filter(([cb]) => cb.checked).map(([, f]) => ({ key: f.key, revision: f.revision })),
        }));
        block.append(
          node(
            'p',
            s.stale
              ? '依据已失效，这段已退出聊天。'
              : s.text ? (s.author === 'user' ? '手动编辑' : s.author) + (s.locked ? ' · 已锁定' : '') +
                (s.refs.length ? ' · ' + refsLabel(s.refs) : '') : s.locked ? '已锁定' : '',
            'status'
          ),
          node('p', s.text || '暂无生效内容', 'memory-version-text')
        );
        sectionHead.append(button(s.stale ? '核对来源' : '编辑这段', () => {
          text.value = s.text; lock.checked = s.locked;
          for (const [cb, f] of sources) cb.checked = s.refs.some(ref => ref.key === f.key && ref.revision === f.revision);
          const initial = JSON.stringify(inputs.get(s.id)());
          sheet('编辑' + names[s.id], [text, lockLabel, check], '保存这段',
            () => act('save', { sections: [inputs.get(s.id)()] }, true), () => JSON.stringify(inputs.get(s.id)()) !== initial);
        }));
        if (suggestion && filter !== 'effective') {
          const draftRow = node('div', undefined, 'library-draft-row');
          draftRow.append(node('h4', names[s.id]), node('p', draft.author + ' · ' + refsLabel(suggestion.refs), 'memory-row-meta'));
          const edit = node('textarea');
          edit.setAttribute('aria-label', names[s.id] + '拟改内容');
          edit.value = suggestion.text;
          const accept = button('审核这段', () => {
            edit.value = suggestion.text;
            sheet('审核' + names[s.id], [node('p', '现行正文'), node('p', s.text || '暂无生效内容', 'memory-version-text'), node('p', '拟改内容'), edit], '接受这段',
              () => act('accept', { draftId: draft.id, sections: [{ id: s.id, text: edit.value }] }, true),
              () => edit.value !== suggestion.text);
          });
          accept.disabled = draft.stale || s.locked || suggestion.stale;
          draftRow.append(accept,
            button('丢弃这段草稿', () => sheet('丢弃这段草稿', [node('p', suggestion.text)], '确认丢弃',
              () => act('discard', { draftId: draft.id, sectionId: s.id }, true))));
          drafts.append(draftRow);
        }
        details.append(block);
      }
      if (sourceList.children.length > 1) { sourceList.className = 'library-disclosure'; details.append(sourceList); }
      if (draft && filter !== 'effective') details.append(drafts);
      const bar = node('div', undefined, 'project-actions');
      const generate = button('帮我整理这页', () => act('generate', { route: p.route }));
      generate.disabled = p.pending || !p.routes.some((r) => r.id === p.route);
      if (savedAccess === 'review') bar.append(generate);
      if (draft) drafts.append(button('丢弃草稿', () => sheet('丢弃整份草稿',
        [node('p', '将丢弃《' + p.title + '》的 ' + draft.sections.length + ' 段待审内容。已生效的正文会保留。')],
        '确认丢弃整稿', () => act('discard', { draftId: draft.id }, true))));
      function pageRevision(target, undo = false) {
        const snapshots = p.versions.find(v => v.rev === target)?.sections;
        let sections = snapshots;
        if (!sections) {
          // Older servers return only changed sections. A complete chain back to v1 is sufficient.
          const history = p.versions.filter(v => v.rev <= target).sort((a, b) => a.rev - b.rev);
          if (history.length !== target || !history.every((v, i) => v.rev === i + 1)) {
            status.textContent = '请更新记忆服务，以取得这个历史版本的完整预览。';
            return;
          }
          const byId = new Map();
          for (const v of history) for (const section of v.changed) byId.set(section.id, section);
          sections = [...byId.values()];
        }
        const result = node('div', undefined, 'memory-preview');
        result.append(node('p', undo ? '撤回后' : '恢复后', 'memory-edit-label'));
        for (const [id, name] of Object.entries(names)) {
          const s = sections.find(item => item.id === id);
          result.append(node('p', s?.stale ? name + ' · 依据已失效，该段退出聊天。' : name, 'status'), node('p', s?.text || '暂无生效内容', 'memory-result-text'));
        }
        sheet(undo ? '撤销上次修改' : '恢复第 ' + target + ' 版为现行', [result],
          undo ? '确认撤回' : '恢复为现行', () => act('undo', { restoreRevision: target }, true));
      }
      if (p.revision) bar.append(button('撤销上次修改', () => pageRevision(p.revision - 1, true)));
      details.append(bar);
      if (draft?.stale) details.append(node('p', '草稿版本或依据已改变，请对照生效段落重新起草。', 'status'));
      if (p.versions.length) {
        const log = node('details', undefined, 'memory-version library-disclosure project-versions');
        log.append(node('summary', '版本记录 · 第 ' + p.revision + ' 版'));
        for (const [i, v] of p.versions.entries()) {
          const row = node('div', undefined, 'memory-version-row'), version = node('details', undefined, 'memory-version');
          version.open = i < 2;
          row.dataset.revision = v.rev;
          version.append(node('summary', '第 ' + v.rev + ' 版 · ' + v.action + ' · ' + new Date(v.at).toLocaleString('zh-CN')));
          for (const section of v.changed) {
            const previous = p.versions[i + 1]?.sections?.find(entry => entry.id === section.id);
            if (section.stale) version.append(node('p', '依据已失效，该段退出聊天。', 'status'));
            const value = section.text || '已清空';
            const line = revisionText(value, !previous?.stale && !section.stale ? previous?.text : undefined);
            version.append(node('p', names[section.id] + (section.locked ? ' · 已锁定' : ''), 'memory-edit-label'), line,
              node('p', (section.author === 'user' ? '手动编辑' : section.author) + (section.refs.length ? ' · ' + refsLabel(section.refs) : ''), 'memory-row-meta'));
          }
          if (!v.changed.length) version.append(node('p', '本版各段正文与引用相同。', 'memory-row-meta'));
          row.append(version);
          if (v.rev === p.revision) row.append(node('span', '现行', 'memory-badge'));
          else {
            const restore = button('恢复为现行', () => pageRevision(v.rev));
            restore.setAttribute('aria-label', '将第 ' + v.rev + ' 版恢复为现行');
            row.append(restore);
          }
          log.append(row);
        }
        details.append(log);
      }
      details.oninput = () => {
        dirty = true;
        clearTimeout(timer);
      };
    }

  }
  return { open, clear };
};
