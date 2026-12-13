window.createMemoryHistory = function (core, navigation, { openDialog, destination, selectTab, compareTexts }) {
  const { state, el, node, button, connection, request, loadView, status } = core;
  const { date, viewAvailable, cancelSearch, updatePaging, rowAnchor, detailHeader, focusDetail } = navigation;

  const reasons = { selected: '已选中', open_thread: '未完成约定，使用独立预算', weak_match: '相关性不足', insufficient_evidence: '原问句证据不足', superseded_for_topic: '该事项已有当前决定', no_topic_evidence: '弱向量候选未匹配所问事项',
    rerank_low: '重排分不足', relative_score_low: '与最佳候选差距较大', candidate_limit: '超过候选池上限',
    fallback_excluded: '重排失败后未通过保守召回', stale: '修订已过期', duplicate: '相同内容已选中', item_limit: '超过条数上限', char_budget: '超过字数预算', candidate: '候选未选入' };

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
      + (result.nextCursor === undefined && result.hits.length === state.listing.args.limit ? ' 已显示前 20 条，可按日期或关键词缩小范围。' : '');
    const target = el('memory-history-list');
    if (!append) target.replaceChildren();
    if (!append && !result.hits.length) target.append(node('p', 'memory-empty', '覆盖范围内没有找到这段原文。'));
    for (const hit of result.hits) {
      const row = button('', () => void showOriginal(hit.documentId, hit.offset, false, row, hit.contentHash), 'memory-row');
      const match = hit.identifierMatch === 'exact' ? '精确匹配 · ' : hit.identifierMatch === 'similar' ? '近似匹配 · ' : '';
      row.append(node('span', 'memory-row-text', hit.volume && !match ? hit.title.replace(/\.md$/u, '') : hit.excerpt),
        node('span', 'memory-row-meta', `${match}${hit.date} · ${hit.kind === 'turn' ? '回合副本' : hit.volume ? '会话归档 · ' + hit.volume.label + ' · ' + hit.volume.turns + ' 轮' : '归档文件 · ' + hit.title}${hit.truncated ? ' · 记录可能截断' : ''}`));
      target.append(row);
    }
    state.nextPage = result.nextCursor ?? null;
    updatePaging();
  }

  async function showOriginal(documentId, offset = 0, append = false, row, contentHash) {
    if (!viewAvailable() || !state.listing) return;
    cancelSearch();
    const ticket = ++state.originalGeneration, view = state.generation;
    if (row) state.historyAnchor = rowAnchor(row);
    try {
      const result = await request('expand', { documentId, offset, maxChars: 2500, contentHash }, state.listing.location);
      if (ticket !== state.originalGeneration || view !== state.generation || state.tab !== 'history') return;
      if (result.documentId !== documentId || result.offset !== offset || (contentHash && contentHash !== result.contentHash))
        throw new Error('原文版本或位置已变化，请重新查找。');
      const target = el('memory-original'); target.hidden = false;
      if (!append) {
        target.replaceChildren();
        const heading = detailHeader(target, result.kind === 'turn' ? '回合副本' : result.title || '归档文件', state.historyAnchor);
        target.append(node('p', 'memory-row-meta', [result.date, result.volume ? '会话归档 · ' + result.volume.label + ' · ' + result.volume.turns + ' 轮' : result.kind === 'archive' ? '归档文件' : '', '只读'].filter(Boolean).join(' · ')));
        if (offset) target.append(button('从头查看', () => void showOriginal(documentId, 0, false, row, result.contentHash)));
        if (result.truncated) target.append(node('p', 'memory-boundary', '这份文字副本可能截断，以下仅为当时保存的内容。'));
        target.append(node('pre', 'memory-source', result.text));
        focusDetail(heading);
      } else target.querySelector('.memory-source').textContent += result.text;
      target.querySelector('.memory-expand-more')?.remove();
      if (result.nextOffset !== null) {
        if (result.kind === 'archive' && !result.contentHash) target.append(node('p', 'memory-boundary', '旧版服务未提供归档版本，无法安全续页。'));
        else target.append(button('继续展开', () => void showOriginal(documentId, result.nextOffset, true, row, result.contentHash), 'button memory-expand-more'));
      }
      status('');
    } catch (error) {
      if (ticket !== state.originalGeneration || view !== state.generation || state.tab !== 'history') return;
      const message = error.message || '原文不可用。';
      status(message, true);
      if (append) {
        const target = el('memory-original');
        target.querySelector('.memory-expand-more')?.replaceWith(
          node('p', 'memory-boundary', message + ' 已停止续页，以上内容来自先前打开的版本。'),
          button('从头打开最新原文', () => void showOriginal(documentId, 0, false, row), 'button memory-reopen'));
      }
    }
  }

  const rerankReasons = {
    success: '成功', disabled: '未启用', empty_query: '查询为空', no_candidates: '没有候选',
    http_error: '服务返回错误', timeout: '请求超时', network_error: '网络连接失败',
    invalid_json: 'JSON 无法解析', incomplete_response: '模型输出未完成',
    invalid_response: '响应缺少判别结果', invalid_decision: '候选编号无效', invalid_scores: '返回的评分无效',
  };

  function renderRecalls(result) {
    state.listing.traces = result.traces;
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

  function renderBasis(target, basis) {
    const unavailable = {
      unversioned: '旧记录未保存当时的修订号，无法核对当时的正文。',
      forgotten: '这条记忆已遗忘，当时的正文和引文已清除。',
      unavailable: '找不到当时版本，无法还原此次依据。',
    };
    if (basis.state !== 'ready') {
      target.append(node('p', 'memory-boundary', unavailable[basis.state] || unavailable.unavailable));
      return;
    }
    const { atRecall, current, evidence } = basis;
    const versions = node('div', 'memory-basis-versions');
    for (const [label, text] of [
      ['当时第 ' + atRecall.revision + ' 版', atRecall.text],
      ['现行第 ' + current.revision + ' 版', current.deleted ? '已退出召回' : current.text],
    ]) {
      const column = node('div', 'memory-basis-column');
      column.append(node('strong', '', label), node('p', 'memory-version-text', text));
      versions.append(column);
    }
    target.append(versions);
    if (basis.truncated || basis.projected) target.append(node('p', 'memory-row-meta',
      '此处展示版本原文。当时的上下文' + (basis.projected ? '经过整理' : '') + (basis.truncated ? '有截短' : '') + '。'));
    if (!current.deleted && current.revision !== atRecall.revision) {
      target.append(compareTexts(atRecall.text, current.text, '对比当时与现行正文'));
    }
    if (!evidence || basis.evidenceIncomplete) target.append(node('p', 'memory-boundary', '当时未完整记录引文标识，无法补查缺失的原句。'));
    else if (!evidence.length) target.append(node('p', 'memory-row-meta', '服务生成的上下文未为此项附加引文。'));
    if (basis.evidenceTruncated) target.append(node('p', 'memory-row-meta', '当时的引文有截短，以下展示对应的完整来源原句。'));
    for (const proof of evidence ?? []) {
      if (proof.status !== 'verified') {
        target.append(node('p', 'memory-boundary', proof.status === 'mismatch' ? '当时引用的来源与存档不一致，已停用。' : '当时引用的原句在当前范围内不可用。'));
        continue;
      }
      const check = { submitted: '已核对提交文本，尚无回合存档', archived: '已与存档核对', quote_only: '旧记录仅核对过引文' };
      target.append(node('p', 'memory-row-meta', '当时引用的' + (proof.speaker === 'assistant' ? '助手' : '用户') + '原句 · ' + check[proof.sourceCheck]),
        node('blockquote', 'memory-quote', proof.quote));
      if (proof.documentId && proof.sourceScope && core.sameScope(proof.sourceScope, state.activeScope)) {
        target.append(button('查看这轮原文', async () => {
          if (!viewAvailable() || !target.isConnected) return;
          selectTab('history');
          if (await loadView() === state.generation && state.tab === 'history') await showOriginal(proof.documentId);
        }));
      }
    }
    if (!current.deleted) target.append(button('打开现行记忆', () => {
      if (!viewAvailable() || !target.isConnected) return;
      selectTab('facts');
      void loadView(basis.key);
    }, 'button memory-basis-current'));
  }

  function selection(trace, row) {
    const item = node('section', 'memory-selection'), header = node('div', 'memory-basis-header');
    const text = node('div', 'memory-basis-caption');
    text.append(node('span', 'memory-key', row.key));
    if (row.revision) text.append(node('span', 'memory-row-meta', '第 ' + row.revision + ' 版'));
    header.append(text); item.append(header);
    if (row.forgotten || !row.revision) {
      item.append(node('p', 'memory-row-meta', row.forgotten ? '记忆已遗忘，依据已清除。' : '旧记录缺少修订号，无法定位当时版本。'));
      return item;
    }
    const body = node('div', 'memory-basis');
    body.hidden = true;
    const toggle = button('查看当时依据', async () => {
      if (!viewAvailable() || !item.isConnected) return;
      body.replaceChildren();
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded', String(!body.hidden));
      toggle.textContent = body.hidden ? '查看当时依据' : '收起依据';
      if (body.hidden) return;
      const view = state.generation;
      toggle.disabled = true;
      body.append(node('p', 'memory-row-meta', '正在核对当时版本…'));
      try {
        const basis = await request('recallBasis', { traceId: trace.id, key: row.key }, state.listing.location);
        if (!item.isConnected || view !== state.generation || state.tab !== 'recalls' || !viewAvailable()) return;
        body.replaceChildren();
        renderBasis(body, basis);
      } catch {
        if (item.isConnected && view === state.generation) body.replaceChildren(node('p', 'memory-boundary',
          '无法读取当时依据。记录可能已过期，请刷新召回记录并确认服务已更新。'));
      } finally { toggle.disabled = false; }
    }, 'button memory-basis-toggle');
    toggle.setAttribute('aria-expanded', 'false');
    header.append(toggle); item.append(body);
    return item;
  }

  function showRecall(trace, response) {
    const target = el('memory-recalls'), record = node('article', 'library-record');
    el('memory-recall-tools').hidden = true;
    const back = button('返回召回记录', () => {
      renderRecalls({ traces: state.listing.traces });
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
    }
    const picked = trace.candidates.filter(row => row.selected);
    if (response && picked.length) record.append(node('h4', '', '当时入选的温层记忆'));
    if (picked.length) record.append(node('p', 'memory-row-meta', '仅记录服务端的入选结果。宿主可能重新排版或截短，无法据此判断模型实际看到了什么。'));
    else if (!response) record.append(node('p', 'memory-row-meta', '这次没有温层记忆入选。'));
    for (const row of picked) record.append(selection(trace, row));
    const block = node('details', 'library-disclosure memory-trace');
    block.append(node('summary', '', '检索详情'));
    // Construct the shareable value from numbers only. The full trace also
    // contains the user's query, memory keys, and matched words.
    const selected = trace.candidates.filter(row => row.selected).length;
    const summary = JSON.stringify({ candidates: trace.candidates.length, selected,
      elapsedMs: Number.isFinite(trace.durationMs) ? Math.round(trace.durationMs) : null });
    const copy = button('复制诊断摘要', async () => {
      if (!viewAvailable() || !copy.isConnected) return;
      const view = state.generation;
      try {
        await navigator.clipboard.writeText(summary);
        if (view === state.generation && viewAvailable()) status('已复制候选数、选中数和耗时。');
      } catch {
        if (view !== state.generation || !viewAvailable() || !copy.isConnected) return;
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
    if (trace.sourcePointerCheck) {
      const { outcome, reads, match } = trace.sourcePointerCheck;
      const label = { no_new_source: '没有更新来源', same_value: '重复确认同一值', ambiguous: '同一时间有不同说法',
        unverified: '较晚来源未能核实', verified_change: '已核实用户后来的变动' }[outcome];
      const method = { adjacent: '同会话相邻发言', semantic: '属性语义复核', exact: '同一对象和属性' }[match];
      block.append(node('p', 'memory-row-meta', ['来源核对', label, method, '读取原文 ' + reads + ' 条'].filter(Boolean).join(' · ')));
    }
    if (trace.lexicon) {
      const { lexiconId, lexiconVersion, matchedEntryIds, addedTerms } = trace.lexicon;
      block.append(node('p', 'memory-row-meta', '查询词表 ' + lexiconId + ' v' + lexiconVersion
        + ' · 命中条目 ' + (matchedEntryIds.join('、') || '无') + ' · 追加词 ' + (addedTerms.join('、') || '无')));
    }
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
      const signals = [row.matchedTerms?.length ? '关键词：' + row.matchedTerms.join('、') : null,
        row.lexiconTerms?.length ? '词表：' + row.lexiconTerms.join('、') : null,
        Number.isFinite(row.vectorScore) ? '向量分 ' + row.vectorScore.toFixed(3) : null,
        Number.isFinite(row.bm25Score) ? 'BM25 第 ' + (row.bm25Rank + 1) + ' 名 · 分数 ' + row.bm25Score.toFixed(3) : null,
        Number.isFinite(row.rerankScore) ? '重排分 ' + row.rerankScore.toFixed(3) : null].filter(Boolean);
      if (signals.length) item.append(node('p', 'memory-row-meta', signals.join(' · ')));
      block.append(item);
    }
    record.append(block);
    target.replaceChildren(record);
    heading.focus({ preventScroll: true });
  }

  function tryRecall() {
    if (!viewAvailable() || state.listing?.action !== 'recalls') return;
    const view = state.generation, dest = state.listing.location, label = node('label', 'library-dialog-body', '想查找什么？');
    const input = node('input', 'memory-edit');
    input.type = 'search'; input.id = 'memory-recall-query'; input.maxLength = 2000;
    input.placeholder = '输入想让 Agent 回忆的问题'; label.append(input);
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); el('memory-dialog-save').click(); }
    };
    openDialog({ title: '试问一次', body: label, initial: input, destination: destination(dest, true),
      confirm: '查看结果', ready: () => Boolean(input.value.trim()), submit: () => {
        const live = connection();
        if (view !== state.generation || !viewAvailable() || live.serviceUrl !== dest.connection.serviceUrl || live.token !== dest.connection.token)
          throw new Error('查询范围已变化，请重新试问。');
        return request('recall', { query: input.value.trim() }, dest);
      }, afterSave: result => {
        if (view !== state.generation || !viewAvailable()) return;
        el('memory-trace-filter').value = '';
        if (!result?.trace?.id) { void loadView(); return; }
        state.listing.traces = [result.trace, ...state.listing.traces.filter(trace => trace.id !== result.trace.id)].slice(0, 50);
        showRecall(result.trace, result);
      } });
  }

  return { renderHistory, showOriginal, renderRecalls, tryRecall };
};
