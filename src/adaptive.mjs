// Read-only decision over a conservative selection. Never rank or add a row here.
const id = e => JSON.stringify([e.key, e.revision]);
const ids = rows => new Set(rows.map(id));
const equal = (a, b) => a.size === b.size && [...a].every(k => b.has(k));
const lex = e => ((e.lexicalRank >= 0 && e.lexicalRank < 24) || (e.bm25Rank >= 0 && e.bm25Rank < 24))
  && e.matchedTerms?.length > 0 && !e.lexiconOnly;
const strong = e => lex(e) && (e.lexicalAnchor === true || e.coverage === 1);

export function eligibleRequest(config, query, terms, scope, options) {
  return config.rerankMode === 'adaptive' && Boolean(config.embedUrl && config.rerankUrl)
    && query.trim().length > 0 && terms.queryTerms.length > 0 && scope.mode !== 'legacy'
    && !terms.incompleteNegation && !options.decisionTarget && options.decisionOnlyFor === undefined
    && !options.allowHistoryEvidence;
}

// Only the scope bound to this call participates. Keep sets of keys, revisions and
// source IDs in memory. Do not leave a second copy of forgotten keys in the trace.
export function equivalent(a, b) {
  return equal(a.selected, b.selected) && equal(a.evidence, b.evidence) && equal(a.witnesses, b.witnesses);
}

function inspect(p, plan, valid, reasons) {
  const { diagnostics, priority, current, memories, openThreads } = p;
  const rows = [...openThreads, ...memories];
  const selected = ids(rows), evidence = new Set(), witnesses = new Set();
  const required = new Set(priority.map(row => row.key));
  for (const t of plan.topics) {
    const witness = plan.witnesses.get(t);
    if (!witness || !selected.has(id(witness))) reasons.add('missing_topic');
    else {
      required.add(witness.key);
      witnesses.add(JSON.stringify([t,id(witness)]));
    }
  }
  for (const row of priority) if (!selected.has(id(row))) reasons.add('priority_missing');
  if (!rows.length) reasons.add('empty_selection');
  for (const row of current) {
    const reason = diagnostics.get(row.key)?.reason;
    if (reason === 'item_limit' || reason === 'char_budget') reasons.add(reason);
  }
  for (const row of rows) {
    const e = diagnostics.get(row.key);
    if (!e?.selected || !valid(e) || id(e) !== id(row)) reasons.add('invalid');
    if (!e || !strong(e)) reasons.add('weak_lexical');
    if (e?.truncated !== false) reasons.add('truncated');
    if (!(required.has(row.key) || e?.projected)) continue;
    if (row.scope?.mode !== 'roleplay' && !['event','open_thread','relationship'].includes(row.kind)) continue;
    const quotes = ['user','assistant'].map(s => row.evidence.find(v =>
      v.speaker === s && v.status === 'verified' && v.quote)).filter(Boolean);
    if (!quotes.length && row.origin === 'explicit') continue;
    const expected = new Set(quotes.map(q => q.evidenceId));
    if (!expected.size || expected.has(undefined) || !Array.isArray(e?.evidenceIds)
        || !equal(expected, new Set(e.evidenceIds)) || e.evidenceIncomplete || e.evidenceTruncated) {
      reasons.add('evidence_missing');
    }
    for (const proof of expected) evidence.add(JSON.stringify([id(row), proof]));
  }
  return { selected, evidence, witnesses };
}

export function assessSelection(plan, normal, reversed) {
  const { store, scope, supported, decisions, previous, topics, competition,
    candidates, witnesses, admitted, poolsOK, addedTerms } = plan;
  const valid = e => e.row && e.revision != null && e.subjectConflict !== true
    && e.row.metadata?.status !== 'proposed' && supported(e)
    && store.currentById(e.row.id, scope)?.revision === e.revision;
  const reasons = new Set();
  if (decisions.size) reasons.add('decisions');
  if (previous) reasons.add('previous');
  if (!admitted.length) reasons.add('empty_admission');
  const p = inspect(normal, plan, valid, reasons);
  const q = inspect(reversed, plan, valid, reasons);
  if (!equivalent(p, q)) reasons.add('unstable');
  const full = ids(candidates.filter(e => lex(e) && e.coverage === 1 && valid(e)));
  const named = topics.length > 0 && topics.every(t => {
    const w = witnesses.get(t), options = competition.get(t);
    return w && options?.complete && options.entries.length === 1 && id(w) === id(options.entries[0])
      && p.selected.has(id(w));
  });
  const exact = !topics.length && poolsOK && equal(p.selected, full);
  const single = exact && full.size === 1;
  const group = exact && full.size > 1 && !witnesses.size && !normal.priority.length && !addedTerms.length
    && equal(ids(admitted), full) && equal(q.selected, full) && [normal, reversed].every(view =>
      !view.openThreads.length && view.memories.every(row => {
        const e = view.diagnostics.get(row.key);
        return e.coverage === 1 && !e.projected;
      }));
  if (!(named || single || group)) reasons.add('ambiguous');
  const summary = { decisions: decisions.size, topics: topics.length, full: full.size, named, single, group,
    poolsOK, counts: [p.selected.size, q.selected.size], veto: [...reasons] };
  return { ...p, pass: reasons.size === 0, summary };
}

export function indexReady(index) {
  const status = index.status?.();
  return status?.state === 'ready' && status.pending === 0
    && status.embedding?.fingerprint?.state === 'matched' && status.embedding.rebuilding === false;
}

export function snapshotValid(plan, selection, budget) {
  const { store, scope } = plan;
  const live = store.recallBudget?.()[scope.mode] ?? budget;
  return Object.keys(budget).every(k => live[k] === budget[k])
    && [...selection.memories, ...selection.openThreads].every(row => {
      const e = selection.diagnostics.get(row.key);
      return e && store.currentById(e.row.id, scope)?.revision === row.revision;
    });
}
