import { evidenceInScope } from '../dsh/memory-contract.mjs';
import { createHash } from 'node:crypto';

// The question supplies both literals. No industry vocabulary or aliases may
// widen permission to read a turn. Compound, historical and ambiguous questions
// continue through the ordinary recall path.
const noun = /^[\p{L}\p{N}《》· +_.-]{1,60}$/u;
const nonCurrent = /以前|之前|过去|原先|当初|曾经|当时|原来|假如|假设|如果|各自|分别|以及|还有|怎么改|原文|历史|写入|帮我记/u;
const questionEnding = /(?:现在|目前|当前|如今)?(?:究竟|到底)?(?:确定了吗|定了吗|定了没|定下来了吗|敲定了吗|是什么|是谁|定在哪里|定在哪[里儿]?|是哪(?:位|个|种|天|里)|是多少)[？?。 ]*$/u;
export function currentDecisionTarget(query) {
  const text = query.trim().replace(/^请问[，, ]?/u, '');
  if (nonCurrent.test(text) || !questionEnding.test(text)) return;
  const phrase = text.replace(questionEnding, '').replace(/(?:现在|目前|当前|如今)的/u, '的');
  const split = phrase.lastIndexOf('的');
  const owner = phrase.slice(0, split).trim(), attribute = phrase.slice(split + 1).trim();
  if (split < 1 || !noun.test(owner) || !noun.test(attribute) || /[和与及]/u.test(attribute)) return;
  return { owner, attribute, topic: owner + '的' + attribute };
}

const indirect = /[“”「」『』"‘’]|如果|假如|假设|倘若|假装|转述|引用|原话|举例|比如|开玩笑|考虑|打算|拟议|^(?:听说|据说)|[：:]/u;
const pendingWords = /(?:仍然|还是|暂时|目前|现在|仍|暂|现)?(?:待定|未定|尚未确定|还没定下来|还没定)/u;
const assignmentWords = /(?:现在|目前|最终|重新|已经|仍然|依旧|仍|已)?(?:定[为在]|确定为|改[为成用]|改订|选定为|指定为|是)/u;
const pending = new RegExp('^' + pendingWords.source + '$','u');
const pendingEnd = new RegExp(pendingWords.source + '$','u');
const assigned = new RegExp('^' + assignmentWords.source + '([^，,。！？!?；;：:\\n]{1,60})$','u');
const beforePredicate = new RegExp('^(.+?)(?:' + assignmentWords.source + '|' + pendingWords.source + ')','u');
const withdrawal = /^(?:我(?:们)?(?:决定)?|现正式|正式)?(?:撤回|取消|撤销)(.+)$/u;
function assignment(line, target) {
  if (!line.startsWith(target.topic)) return;
  return assigned.exec(line.slice(target.topic.length))?.[1];
}

export function decisionInTurn(turn, target, scope) {
  const raw = turn.user_text.trim();
  // Keep the enclosing speaker and modality intact, including multiline quotes.
  if (indirect.test(raw)) return;
  const sentences = raw.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? [];
  for (const sentence of sentences.reverse()) {
    const quote = sentence.trim();
    if (/[？?]|什么|是否|是不是|谁|哪[里个位天]|[吗么][。！! ]*$/u.test(quote) || !evidenceInScope(scope, raw, quote)) continue;
    const line = quote.replace(/[。！!；;]$/u, '');
    const value = assignment(line, target);
    if (value && !/不|没|待定|未定|可能|也许|或者|还是|暂缓/u.test(value)) return { quote, value };
    const parts = line.split(/[，,]/u).map(p => p.trim());
    const withdrawn = withdrawal.exec(parts[0]);
    if (withdrawn) {
      const subject = withdrawn[1].replace(/(?:之前|原先|此前|原来)的/u, '的');
      if ([target.topic, target.topic + '安排', target.topic + '决定'].includes(subject)) {
        if (parts.length === 1) return { quote, value: '已撤回' };
        const status = parts[1];
        // The second clause may abbreviate the attribute ("封面署名" → "署名").
        // Its predicate must still belong to the same grammatical subject.
        const predicate = status.match(pendingEnd);
        const subject = predicate && status.slice(0, predicate.index);
        if (parts.length === 2 && predicate && (!subject || target.topic === subject ||
            (subject.length >= 2 && target.attribute.endsWith(subject)))) return { quote, value: '待定' };
        // A second clause may already give a replacement. Do not project only
        // the withdrawal or continue to an older decision.
        return { ambiguous: true };
      }
    }
    if (line.startsWith(target.topic)) {
      if (pending.test(line.slice(target.topic.length))) return { quote, value: '待定' };
      return { ambiguous: true };
    }
    if (line.includes(target.topic) && /更正|更改|改用|改为|恢复|重新|确认/u.test(line)) return { ambiguous: true };
  }
}

export const stateDigest = value => createHash('sha256').update(value).digest('hex');

// Capture candidate references independently of model extraction. The index
// keeps topic labels and a state fingerprint. Only a scoped read supplies text.
export function sourceMentions(raw, scope) {
  const found = new Map();
  if (scope.mode === 'legacy' || indirect.test(raw)) return [];
  for (const sentence of raw.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []) {
    if (/[？?]/u.test(sentence) || !evidenceInScope(scope, raw, sentence)) continue;
    const first = sentence.trim().split(/[，,。！!；;]/u)[0];
    const revoked = withdrawal.exec(first);
    const verb = revoked ? null : first.match(beforePredicate);
    const subject = revoked ? revoked[1].replace(/(?:之前|原先|此前|原来)的/u, '的') :
      /^(?:更正|更改|恢复)(.+)$/u.exec(first)?.[1] ?? verb?.[1];
    if (!subject) continue;
    const split = subject.lastIndexOf('的');
    const owner = split < 0 ? '' : subject.slice(0, split);
    const attr = subject.slice(split + 1);
    if ((owner && !noun.test(owner)) || !noun.test(attr) || (!owner && !revoked)) continue;
    const attributes = [attr];
    if (revoked && /(?:安排|决定)$/u.test(attr) && attr.length > 2) attributes.push(attr.slice(0,-2));
    for (const attribute of attributes) {
      const topic = owner ? owner + '的' + attribute : attribute;
      const hit = decisionInTurn({ user_text: raw }, { owner, attribute, topic }, scope);
      if (hit) found.set(topic, { owner, attribute, state: hit.quote ? stateDigest(hit.value) : null });
    }
  }
  return [...found.values()];
}

