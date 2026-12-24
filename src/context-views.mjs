// These positions preserve the historical T1b wire order. Membership comes
// solely from the producer's model group. New model hints follow existing ones.
const hintOrder = ['topicCoverage', 'lookupStatus', 'missingTopics', 'decisionGuidance', 'decisionAnswer',
  'timelineGuidance', 'currentAnswerKeys', 'historyReadMode', 'historyEvidence', 'projectPages'];

function reference({ key, revision, kind, date, manualAction }) {
  return { key, revision, kind, date, ...(manualAction !== undefined ? { manualAction } : {}) };
}

// Keep optional fields absent (and explicit nulls intact). A storage row can
// gain new columns without publishing them as part of an approved quotation.
function fields(value, names) {
  return Object.fromEntries(names.filter(name => Object.hasOwn(value, name)).map(name => [name, value[name]]));
}

function publicHints(hints) {
  if (hints.projectPages) hints.projectPages = hints.projectPages.map(page => ({
    ...fields(page, ['title', 'revision', 'id', 'text']),
    refs: page.refs.map(({ key, revision }) => ({ key, revision })), author: page.author,
  }));
  if (hints.historyEvidence) hints.historyEvidence = hints.historyEvidence.map(hit =>
    fields(hit, ['topic', 'quote', 'value', 'documentId', 'eventAt', 'source', 'checkedKeys', 'status']));
  if (hints.decisionAnswer) hints.decisionAnswer = fields(hints.decisionAnswer, ['current', 'asksPast', 'past']);
  if (hints.topicCoverage) hints.topicCoverage = hints.topicCoverage.map(({ topic, status }) => ({ topic, status }));
  return hints;
}

export function assembleContext({ model, records, diagnostics, decision = {} }) {
  const { scope, mode, reranked, context, ...hints } = model;
  const { evidenceChars, strategy, trace, ...internal } = diagnostics;
  const { memories, openThreads } = records;
  const reserved = ['memories', 'openThreads', 'recallId'];
  if (reserved.some(k => Object.hasOwn(model, k) || Object.hasOwn(diagnostics, k) || Object.hasOwn(decision, k))
      || ['scope', 'mode', 'reranked', 'context'].some(k => Object.hasOwn(decision, k))
      || Object.keys(diagnostics).some(k => Object.hasOwn(model, k) || Object.hasOwn(decision, k))) {
    throw new Error('召回字段受众冲突');
  }
  // A verified decision may override a provisional status or key list.
  // Apply it last, even when the initial field was absent.
  const visible = publicHints(hints);
  const full = { scope, evidenceChars, ...visible, context, mode, strategy, reranked,
    memories, openThreads, trace, ...decision, ...internal };
  function compact() {
    const guidance = { ...visible, ...decision };
    const ordered = fields(guidance, hintOrder);
    return { scope, mode, reranked, context, recallId: trace.id,
      memories: memories.map(reference), openThreads: openThreads.map(reference), ...ordered, ...guidance };
  }
  return { full, compact };
}
