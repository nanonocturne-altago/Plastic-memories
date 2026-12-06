import { randomUUID } from 'node:crypto';
import { labelSpeaker, manualRevisionLabel, sourceLabel } from './memory-contract.mjs';
import { scopePrompt, realScope } from './scope.mjs';
import { collectChat, collectFacts, isManualCorrection, revisionAccessNote } from './revision-comparison.mjs';

export const clip = (text, length) => Array.from(text).slice(0, length).join('');
export const textBlocks = content => (content || []).filter(block => block.type === 'text')
  .map(block => block.text).join('\n').trim();
export const userText = message => message?.source?.kind === 'user' && Array.isArray(message.content)
  && message.content.every(block => block.type === 'text') ? textBlocks(message.content) : '';

const REAL_MEMORY_INTRO = '以下为线上对话的历史资料，按发言方核对动作。只将明确约定的先后关系说成必要步骤。没有记录的事项说明没有查到。';
export const REAL_ONLY_SCOPE_PROMPT = scopePrompt(realScope, { allowRoleplay: false });

export const revisionGuidance = '【用户更正】仅适用于本轮实际命中的更正条目。核对当时的聊天原话，以历史原文读取回执为准；要看更正前的记忆正文，用户可在控制台打开版本记录。聊天和现行记忆写法有别，只能分别说明来源，不能推断旧版的内容、修订过程或实际发生过的变化。来源有歧义时问用户指旧聊天还是旧版记忆。';
export const revisionFooterInstruction = [
  '适配器会在最终回复末尾附上固定的版本读取说明，用户的版本存取问题由这句直接回答。',
  '你只写这句之前的正文，用当前人格回答用户问到的具体事实。问现状就给现行值。比较时分别写“旧聊天当时说……”和“现行记忆是……”。聊天原话和更正前的记忆可能不同，即使查过聊天，也只能据原文回执说明当时说了什么。',
  '正文到这里结束。凡涉及旧版正文、存没保存、控制台、查看入口的说明都留给末尾的固定句。省去复述修订说明、补充、建议和追问。',
].join('\n');
export const revisionStyleInstruction = '用户只问现状时，直接回答所问属性，省略旧值、检索过程和版本说明。若用户以其他说法明确追问记忆版本的保存或读取范围，原样使用上面这句说明一次。';

export async function* appendRevisionNote(stream, signal) {
  let nextIndex = 0, hasText = false, hasTool = false, hasNote = false;
  const blocks = new Map();
  const notePattern = new RegExp('(?:版本(?:读取)?说明[：:] ?)?' + revisionAccessNote, 'gu');
  const render = text => text.replace(notePattern, match => {
    if (hasNote) return '';
    hasNote = true;
    return match;
  });
  for await (let chunk of stream) {
    if (Number.isInteger(chunk.index)) nextIndex = Math.max(nextIndex, chunk.index + 1);
    // A provider can quote the receipt twice, split across arbitrary deltas.
    // Finish one line at a time so streamed text and the journal agree.
    if (chunk.type === 'text-delta') {
      const block = blocks.get(chunk.index) ?? { pending: '', rendered: '' };
      blocks.set(chunk.index, block);
      block.pending += chunk.text;
      const boundary = block.pending.lastIndexOf('\n') + 1;
      if (boundary) {
        const text = render(block.pending.slice(0, boundary));
        block.pending = block.pending.slice(boundary);
        block.rendered += text;
        if (text) yield { ...chunk, text };
      }
      continue;
    }
    if (chunk.type === 'block-end') {
      if (chunk.block.type === 'text') {
        const block = blocks.get(chunk.index);
        const tail = render(block ? block.pending : chunk.block.text);
        if (block && tail) yield { type: 'text-delta', index: chunk.index, text: tail };
        const text = (block?.rendered ?? '') + tail;
        blocks.delete(chunk.index);
        hasText ||= Boolean(text.trim());
        chunk = { ...chunk, block: { ...chunk.block, text } };
      } else if (chunk.block.type === 'tool-call') hasTool = true;
    }
    if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && hasText && !hasTool && !hasNote) {
      signal?.throwIfAborted();
      const text = '\n\n' + revisionAccessNote;
      yield { type: 'block-start', index: nextIndex, blockType: 'text' };
      yield { type: 'text-delta', index: nextIndex, text };
      yield { type: 'block-end', index: nextIndex, block: { type: 'text', text } };
    }
    yield chunk;
  }
}

export function toolMemories(result, turn, keys) {
  if (result.historyReadMode === 'current_decision_only') turn.currentDecisionOnly = true;
  if (result.lookupStatus === 'decision_unverified') {
    turn.lookupStatus = result.lookupStatus;
    turn.memoryOnly = true;
    return [{ note: result.decisionGuidance }];
  }
  const newer = result.historyEvidence?.find(hit => hit.source === 'later_user_turn');
  if (newer) {
    turn.historySearched = true;
    turn.historyExcerpt = true;
    turn.currentQuestion = turn.originalQuery;
    turn.memoryOnly = true;
    turn.lookupStatus = 'facts_complete';
    collectChat(turn.comparison, newer.quote);
    return [{ source: newer.source, topic: newer.topic, quote: newer.quote, documentId: newer.documentId,
      eventAt: newer.eventAt, note: result.decisionGuidance }];
  }
  const rows = [...result.openThreads, ...result.memories];
  const selected = keys ? rows.filter(row => keys.includes(row.key)) : rows;
  collectFacts(turn.comparison, selected);
  if (selected.some(isManualCorrection)) turn.sawManualCorrection = true;
  return selected.map(memory => ({
    ...memory,
    ...(sourceLabel(memory) ? { sourceNote: sourceLabel(memory) } : {}),
    ...(isManualCorrection(memory) ? { revisionNote: revisionAccessNote } : {}),
    evidence: (memory.evidence || []).map(source => ({ ...source,
      quote: source.quote ? clip(source.quote, 200) : null,
      ...(source.quote && turn.scope.mode !== 'roleplay' && ['event', 'open_thread'].includes(memory.kind) ? { attributed: clip(labelSpeaker(source.quote, source.speaker), 200) } : {}),
      quoteTruncated: Boolean(source.quote && Array.from(source.quote).length > 200),
    })),
  }));
}

// This receipt is recomputed for every provider call and never written into
// the session journal. Permission alone does not establish a history read.
export function historyReceipt(allowed, turn) {
  if (!allowed) return '历史原文读取已关闭，本轮没有查过历史原文。事实附带的短引文属于长期记忆。回答有依据的部分；缺项说“长期记忆里没有查到”。';
  if (turn.historyExcerpt) return '本轮获得了历史片段。逐句区分已显示的目标原话与其他片段；只有实际显示的内容可以作为原文引用。';
  if (turn.historySearched) return '本轮已查询历史工具，尚未获得原文片段。查无结果只适用于本次检索。';
  return '本轮允许读取历史原文，目前没有获得原文片段。长期记忆自带的短引文不能作为翻阅历史对话的凭证。';
}

export function realMemoryContext(result, allowHistoryRead) {
  const sections = [];
  // Older services used the fixed real-mode budget and do not send it.
  let remaining = result.evidenceChars ?? 640;
  const escapeReminder = text => text.replace(/<\/system-reminder\b/gi, tag => '<\\' + tag.slice(1));
  for (const [label, rows] of [['未完成的事', result.openThreads], ['相关记忆', result.memories]]) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const items = rows.map(row => {
      const status = row.metadata?.status === 'proposed' ? '【待确认提议】'
        : row.metadata?.status === 'completed' ? '【已完成】' : '';
      const evidence = ['user', 'assistant'].flatMap(speaker => {
        const source = row.evidence?.find(item => item.speaker === speaker && item.status === 'verified' && item.quote);
        if (!source || remaining < 24) return [];
        const prefix = '  ' + (speaker === 'user' ? '用户' : '搭子') + '证据「';
        const quote = escapeReminder(labelSpeaker(source.quote, speaker).replace(/\s+/gu, ' ')).replaceAll('」', '』');
        const excerpt = clip(quote, Math.min(100, remaining - prefix.length - 2));
        const line = prefix + excerpt + '」';
        remaining -= Array.from(line).length + 1;
        return [line];
      });
      return [`- ${row.date ?? ''} ${status}${sourceLabel(row)}${manualRevisionLabel(row)}${row.text}`, ...evidence].join('\n');
    });
    sections.push(`【${label}】\n${items.join('\n')}`);
  }
  if (result.decisionGuidance) sections.unshift(result.decisionGuidance);
  if (result.missingTopics?.length) sections.push('查询的对象和属性为' + JSON.stringify(result.topicCoverage?.map(t => t.topic) ?? []) + '。按这些对象及属性逐项回答，只回答有依据的内容。有缺项就说目前没有查到。不要推断双方从未讨论过，也不要猜缺失原因。');
  if (allowHistoryRead && result.historyEvidence?.length) sections.push('【定向查得的用户历史原句，仅作引文】\n' + result.historyEvidence.map(hit =>
    JSON.stringify({ topic: hit.topic, quote: hit.quote, eventAt: hit.eventAt, ...(hit.status ? { status: '旧值，后续已有修订' } : {}) })).join('\n'));
  const context = escapeReminder([REAL_MEMORY_INTRO, ...sections].join('\n\n'));
  return sections.length ? clip(context, 3600) : '';
}

export function archiveContext(rows) {
  const history = Array.isArray(rows) ? rows.filter(row => typeof row?.excerpt === 'string').slice(0, 2) : [];
  if (!history.length) return '';
  const quotes = history.map(({ date, speaker, excerpt }) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
    const owner = ['用户', '助手'].includes(speaker) ? `（片段开头为${speaker}发言）` : '';
    const safe = clip(excerpt, 420).replaceAll('<', '＜').replaceAll('>', '＞');
    return [`- ${day} 历史片段${owner}`, ...safe.split('\n').map(line => '> ' + line)].join('\n');
  });
  return ['【相关历史原文】\n以下是旧对话引文。按历史资料引用，当前事实以温层记忆为准。', ...quotes].join('\n\n');
}

function withoutLegacyMemorySection(section) {
  if (section.name === 'fish-buddy-memory') return section.text.startsWith(REAL_MEMORY_INTRO);
  if (section.name === 'fish-buddy-memory-scope') return section.text === REAL_ONLY_SCOPE_PROMPT;
  return true;
}

// Replace only the model-facing copies. DSH keeps the original events in its local journal.
export function archiveLegacyMemoryPrompts(session) {
  let changed = false;
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq);
    const message = event?.data;
    const source = message?.source;
    if (event?.type !== 'user/message' || source?.kind !== 'runtime-context' ||
        source.form !== 'snapshot' || !Array.isArray(source.sections)) continue;
    const sections = source.sections.filter(withoutLegacyMemorySection);
    if (sections.length === source.sections.length) continue;
    const text = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
    const content = text ? [{ type: 'text', text: `<system-reminder>\nThe following information describes your current session:\n\n${text}\n</system-reminder>` }] : [];
    session.append('user/message', { ...message, id: randomUUID(), content, source: { ...source, sections } },
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    changed = true;
  }
  return changed;
}

export function endPreviousScope(session, turn, step) {
  // DSH's append-only log retains the original conversation. The replacement
  // only ends the portion of that log that the model receives as current history.
  const nodes = [...session.surface.nodes];
  if (!nodes.length) return false;
  const replace = sourceEventSeqs => session.append('system/message', {
    turn, step, message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
  }, { surfaceOp: { op: 'replace', startSeq: sourceEventSeqs[0], endSeq: sourceEventSeqs.at(-1) }, sourceEventSeqs });
  // DSH reserves the leading system node and permits replacing it separately.
  if (session.eventAt(nodes[0])?.type === 'system/message') {
    if (nodes.length > 1) replace(nodes.slice(1));
    replace(nodes.slice(0, 1));
  } else replace(nodes);
  return true;
}
