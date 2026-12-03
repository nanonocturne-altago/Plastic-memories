window.createMemoryDialogs = function (core, { destination, kinds, viewAvailable }) {
  const { state, el, node, button, status, request, loadView, sameScope, connection } = core;

  const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;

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
    const dest = state.listing.location, view = state.generation;
    let previous, requestId;
    function matches() {
      const live = connection();
      return view === state.generation && state.activePool === dest.pool && sameScope(state.activeScope, dest.scope)
        && live.serviceUrl === dest.connection.serviceUrl && live.token === dest.connection.token;
    }
    openDialog({ ...options, destination: destination(dest), submit: async () => {
      if (!matches()) throw new Error('连接或浏览范围已改变，请取消后重新打开。');
      const args = makeArgs(), serialized = JSON.stringify(args);
      if (serialized !== previous) { requestId = crypto.randomUUID(); previous = serialized; }
      return request(operation, { ...args, requestId }, dest);
    }, afterSave: async receipt => {
      if (matches()) await loadView(receipt.key || key, '已保存。', state.listing.factRows?.length);
    } });
  }

  function showSupplement() {
    if (!viewAvailable() || state.tab !== 'facts' || !state.listing?.manualEdits || state.activeScope.mode === 'legacy') return;
    const body = node('div', 'library-dialog-body');
    const mode = node('select');
    mode.id = 'memory-write-mode';
    const character = () => mode.value === 'character';
    if (state.listing.characterWrites && state.activeScope.mode === 'roleplay' && state.activeScope.characterId) {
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
    const ticket = state.detailGeneration, view = state.generation, target = state.listing.location;
    const head = state.loadedVersions[0];
    const revision = (head.action === 'manual_undo' ? head.restoredFrom : head.revision) - 1;
    let version = state.loadedVersions.find(item => item.revision === revision);
    try {
      if (!version) {
        const page = await request('detail', { key, offset: head.revision - revision, limit: 1 }, target);
        if (ticket !== state.detailGeneration || view !== state.generation) return;
        if (page.current.revision !== head.revision) return loadView(key, '版本已变化，请重新核对。');
        version = page.versions.find(item => item.revision === revision);
      }
      if (!version || version.deleted) throw new Error('未取得撤回后的正文，请刷新版本记录。');
      confirmRevision(detail.current, key, version, true);
    } catch (error) { if (ticket === state.detailGeneration && view === state.generation) status(error.message, true); }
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

  return { openDialog, previewLine, writeDialog, showSupplement, confirmRevision, previewUndo, revisionText, compareTexts };
};
