import { scopeKey } from '../dsh/scope.mjs';
import { decisionInTurn, stateDigest } from './decision-language.mjs';
import { equivalentSourceField } from './rerank.mjs';
export { currentDecisionTarget } from './decision-language.mjs';

export async function checkCurrentDecision(target, rows, diagnostics, store, scope, config, index, allowSemantic) {
  if (!target || !rows.length) return;
  const anchors = [];
  for (const row of rows) {
    if (row.manualAction || row.origin === 'explicit') return;
    if (row.origin !== 'dsh-extracted' || row.metadata?.status === 'proposed') continue;
    // The model-facing projection may abbreviate a verified withdrawal to
    // “待定”. Match against the original fact evidence, without opening a turn.
    for (const proof of store.evidence(row)) {
      if (proof.status !== 'verified' || proof.speaker !== 'user' || !proof.documentId ||
          !proof.sourceScope || scopeKey(proof.sourceScope) !== scopeKey(scope)) continue;
      const claim = proof.quote && decisionInTurn({ user_text: proof.quote }, target, scope);
      if (!claim?.quote) continue;
      const source = store.history.metadata(proof.documentId);
      const factTime = diagnostics.get(row.key)?.row.event_at;
      if (source && Number.isFinite(Date.parse(factTime))) anchors.push({ key: row.key, state: stateDigest(claim.value),
        after: Date.parse(source.event_at) > Date.parse(factTime) ? source.event_at : factTime });
    }
  }
  if (!anchors.length) return;
  const keys = [...new Set(anchors.map(a => a.key))];
  const after = anchors.reduce((a, b) => Date.parse(a) >= Date.parse(b.after) ? a : b.after, anchors[0].after);
  let references = store.pointers.latest(scope, after, target);
  let alias;
  if (allowSemantic && config.rerankUrl && config.rerankProtocol === 'chat') {
    const cutoff = references.reduce((at, ref) => ref.event_at > at ? ref.event_at : at, after);
    let labels = store.pointers.otherLabels(scope, cutoff, target);
    if (labels.length) {
      const signal = AbortSignal.timeout(Math.min(config.rerankTimeout ?? 2500, 2500));
      if (config.embedUrl) labels = await index.similarSourceLabels(target.attribute, labels, signal);
      alias = await equivalentSourceField(target.attribute, labels, config, signal);
      if (rows.some(row => store.currentById(diagnostics.get(row.key).row.id, scope)?.revision !== row.revision)) return { retry: true };
      references = store.pointers.latest(scope, after, target);
      if (alias) references.push(...store.pointers.latest(scope, after, { owner: target.owner, attribute: alias }));
    }
  }
  references.sort((a,b) => b.event_at.localeCompare(a.event_at));
  const latest = references[0];
  const receipt = { outcome: 'no_new_source', reads: 0 };
  const result = { keys, receipt, evidence: null };
  if (!latest) return result;
  receipt.match = !latest.owner ? 'adjacent' : latest.attribute === alias ? 'semantic' : 'exact';
  if (references.some(ref => ref.event_at === latest.event_at && ref.state_hash !== latest.state_hash)) {
    receipt.outcome = 'ambiguous';
    return result;
  }
  if (anchors.filter(a => a.after === after).every(a => a.state === latest.state_hash)) {
    receipt.outcome = 'same_value';
    return result;
  }
  const turn = store.pointers.userTurn(scope, latest.doc_id);
  receipt.reads = turn ? 1 : 0;
  receipt.outcome = 'unverified';
  if (!turn || turn.user_truncated) return result;
  const sourceTarget = { owner: latest.owner, attribute: latest.attribute,
    topic: latest.owner ? latest.owner + '的' + latest.attribute : latest.attribute };
  const hit = decisionInTurn(turn, sourceTarget, scope);
  if (!hit?.quote || stateDigest(hit.value) !== latest.state_hash ||
      store.supersededQuote(turn.session_id, turn.turn_id, hit.quote, scope, true)) return result;
  receipt.outcome = 'verified_change';
  result.evidence = { topic: target.topic, quote: hit.quote, value: hit.value, documentId: turn.id,
    eventAt: turn.event_at, source: 'later_user_turn', checkedKeys: keys };
  return result;
}
