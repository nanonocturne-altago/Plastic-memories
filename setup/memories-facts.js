window.createMemoryFacts = function (core, navigation, dialogs, { kinds, selectTab, showOriginal, mutate, reviewBox, reviewItems, destination }) {
  const { state, el, node, button, request, loadView, status, sameScope } = core;
  const { date, viewAvailable, cancelSearch, updatePaging, rowAnchor, detailHeader, focusDetail } = navigation;
  const { openDialog, previewLine, writeDialog, confirmRevision, previewUndo, revisionText, compareTexts } = dialogs;

  const actions = { manual_add: '手动补记', manual_correct: '手动更正', manual_undo: '撤回更正', manual_retracted: '撤回补记', remember: '保存', legacy: '从旧库迁入', classify: '确认记忆归属', restore: '恢复版本', conflict_accept: '采纳更正', forget: '从温层忘记', evidence_retracted: '撤回缺少依据的提取' };
  const systemDay = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });

  function renderEditor(target, current, key) {
    const content = node('p', 'memory-current-text', current.text);
    const correct = button('更正', () => {
      const body = node('div', 'library-dialog-body');
      const edit = node('textarea', 'memory-edit');
      edit.id = 'memory-edit'; edit.rows = 4; edit.maxLength = 600; edit.value = current.text;
      const label = node('label', 'memory-edit-label', '更正后的正文'); label.htmlFor = edit.id;
      body.append(previewLine('现行 · 第 ' + current.revision + ' 版', current.text), label, edit);
      const manual = state.listing.manualEdits;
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

  function arrangeFactRows() {
    if (!state.listing?.factRows) return;
    const target = el('memory-list');
    const grouped = el('memory-group-by-day').checked;
    const coverage = el('memory-day-coverage');
    const rows = state.listing.factRows;
    coverage.hidden = !grouped || !rows.length;
    coverage.textContent = coverage.hidden ? '' : '按日期分组 · 已加载 ' + rows.length + ' / ' + state.listing.factTotal + ' 条';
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
    if (!append) state.listing.factRows = [];
    state.listing.factTotal = result.total;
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
      state.listing.factRows.push({ day, row });
    }
    arrangeFactRows();
    state.nextPage = result.nextOffset;
    updatePaging();
  }

  async function showDetail(key, offset = 0, row) {
    if (!viewAvailable() || !state.listing) return;
    cancelSearch();
    const ticket = ++state.detailGeneration, view = state.generation;
    state.selectedKey = key;
    if (!offset) {
      state.factAnchor = rowAnchor(row ?? [...el('memory-list').querySelectorAll('[data-key]')].find(item => item.dataset.key === key));
      el('memory-detail').hidden = true;
    }
    try {
      const detail = await request('detail', { key, offset, limit: 20 }, state.listing.location);
      if (ticket !== state.detailGeneration || view !== state.generation || state.tab !== 'facts') return;
      if (offset && state.loadedVersions[0]?.revision !== detail.current.revision) return loadView(key);
      state.loadedVersions = offset ? [...state.loadedVersions, ...detail.versions] : detail.versions;
      const versionsByRevision = new Map(state.loadedVersions.map(version => [version.revision, version]));
      const target = el('memory-detail'), current = detail.current;
      const expanded = new Set([...target.querySelectorAll('.memory-version-row > details[open]')].map(block => Number(block.parentElement.dataset.revision)));
      const comparing = new Set([...target.querySelectorAll('.memory-version-row .memory-diff[open]')].map(block => Number(block.closest('.memory-version-row').dataset.revision)));
      target.hidden = false; target.replaceChildren();
      const heading = detailHeader(target, current.deleted ? '已移除的记忆' : current.scope?.mode === 'legacy' ? '待归类记忆' : '现行事实', state.factAnchor);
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
      if (!current.deleted && state.loadedVersions[0]?.evidence.some(e => e.status === 'mismatch')) {
        const effect = current.origin === 'dsh-extracted' ? '已暂停自动召回这条记忆。' : '已保留人工确认的正文。';
        target.append(node('p', 'memory-boundary', '引文来源与存档不一致。' + effect + '请在版本记录中核对。'));
      }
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
        const mismatch = candidate.evidenceStatus === 'mismatch';
        if (mismatch) block.append(node('p', 'memory-boundary', '引文来源与存档不一致，无法采纳这条候选。'));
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
          if (!mismatch) controls.append(accept);
          controls.append(reject); block.append(controls);
        }
        target.append(block);
      }
      const log = node('details', 'memory-version library-disclosure');
      log.id = 'memory-version-log';
      log.open = offset > 0;
      log.append(node('summary', '', '版本记录 · 第 ' + current.revision + ' 版'));
      target.append(log);
      if (detail.legacyHistoryIncomplete) log.append(node('p', 'memory-boundary', '旧版只保存了当时的最新正文，更早版本无法还原。'));
      for (const [i, version] of state.loadedVersions.entries()) {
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
          const speaker = evidence.speaker === 'assistant' ? '助手' : '用户';
          let label = '旧记录未保留原句';
          if (evidence.status === 'confirmed') label = '手动确认，未附原句';
          if (evidence.status === 'verified') {
            if (evidence.sourceCheck === 'submitted') label = `已核对提交的${speaker}原句，尚无回合存档。`;
            else if (evidence.sourceCheck === 'quote_only') label = `存档中有这句${speaker}原话，旧记录无法比对整段发言。`;
            else if (evidence.sourceCheck === 'archived') label = `已与存档核对${speaker}原句和整段发言。`;
            else label = `已核对${speaker}原句，旧版服务未提供存档核对结果。`;
            if (evidence.quoteRange === null) label += '这句话出现多次，无法确定具体位置。';
          }
          if (evidence.status === 'mismatch') label = `${speaker}引文来源与存档不一致，已停用这条引文。`;
          block.append(node('p', evidence.status === 'mismatch' ? 'memory-boundary' : 'memory-row-meta', label));
          if (evidence.documentId && evidence.sourceScope && !sameScope(evidence.sourceScope, state.activeScope)) {
            block.append(node('p', 'memory-boundary', '该证据的整轮原文仍在原范围，请切换到对应范围的历史原文查看。'));
          } else if (evidence.documentId) block.append(button('查看这轮原文', async () => {
            if (!viewAvailable()) return;
            selectTab('history');
            if (await loadView() === state.generation && state.tab === 'history') await showOriginal(evidence.documentId);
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
    } catch (error) { if (ticket === state.detailGeneration && view === state.generation) status(error.message || '无法读取详情。', true); }
  }

  async function showReviews() {
    if (!reviewBox.open || !state.listing) return;
    const view = state.generation, target = state.listing.location;
    const message = node('div', 'memory-empty', '正在读取候选…');
    message.setAttribute('role', 'status');
    reviewItems.replaceChildren(message);
    try {
      const { reviews } = await request('project', { action: state.listing.reviewCount === undefined ? 'list' : 'reviews' }, target);
      if (view !== state.generation || !reviewBox.open || !message.isConnected) return;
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
          if (review.sourceMismatch) body.append(node('p', 'memory-boundary', '引文来源与存档不一致，请独立核对。确认后只保存人工正文。'));
          if (review.quotes.length) body.append(node('p', 'memory-edit-label', review.sourceMismatch ? '待核对引文' : '依据原句'));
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
              if (view !== state.generation) throw new Error('浏览范围已改变，请重新打开候选。');
              const discard = choice.value === 'discard';
              return request('objectReview', { id: review.id, discard, ...(discard ? {} : { text: input.value.trim() }) }, target);
            },
            afterSave: () => { if (view === state.generation) return loadView(); } });
        }
        const row = button('', reviewDialog, 'memory-row');
        row.append(node('span', 'memory-row-text', review.text), node('span', 'memory-row-meta', review.sourceMismatch ? '来源不一致' : '核对原句'));
        rows.append(row);
      }
      reviewItems.replaceChildren(rows);
    } catch (error) {
      if (view === state.generation && reviewBox.open && message.isConnected) message.textContent = error.message || '无法读取候选，请重试。';
    }
  }

  return { arrangeFactRows, renderList, showDetail, showReviews };
};
