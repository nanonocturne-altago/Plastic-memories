export const memoryKinds = ['fact', 'preference', 'event', 'open_thread', 'relationship'];

// Model-facing projection only. Stored quotes and their source hashes stay exact.
export function labelSpeaker(quote, speaker) {
  const author = speaker === 'user' ? '用户' : '搭子';
  const listener = speaker === 'user' ? '搭子' : '用户';
  return quote.replace(/「[^」]*」|“[^”]*”|『[^』]*』|自我|忘我|无我|你我|我俩|咱俩|我们(?:俩)?|咱们(?:俩)?|我|你(?!们)/gu, word => {
    if (word === '我') return author;
    if (word === '你') return listener;
    if (/^(?:你我|我俩|咱俩|我们(?:俩)?|咱们(?:俩)?)$/u.test(word)) return '双方';
    return word;
  });
}

export function evidenceInScope(scope, source, quote) {
  const at = source.indexOf(quote);
  if (at < 0) return false;
  const neighborhood = source.slice(Math.max(0, at - 48), at + quote.length + 24);
  return scope.mode === 'real'
    ? !/(?:角色.{0,8}(?:台词|设定)|不是我的经历|假设|假如|假装|引用的|这是.{0,8}小说)/u.test(neighborhood)
    : !/(?:现实(?:里|中|生活)?|戏外|出戏|\bOOC\b)/iu.test(neighborhood);
}
export function memoryMetadata(kind, value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['subject', 'participants', 'status', 'relation'].includes(key))) throw new Error('记忆结构无效');
  const subject = value.subject ?? (['fact', 'preference'].includes(kind) ? 'user' : 'pair');
  const participants = value.participants ?? (subject === 'pair' ? ['user', 'companion'] : [subject]);
  const status = value.status ?? 'confirmed';
  if (!['user', 'companion', 'pair'].includes(subject) || !['confirmed', 'proposed', 'completed'].includes(status)
      || (status === 'completed' && kind !== 'open_thread')
      || !Array.isArray(participants) || !participants.length || participants.length > 2
      || participants.some(id => !['user', 'companion'].includes(id)) || new Set(participants).size !== participants.length
      || (subject === 'pair' ? participants.length !== 2 : !participants.includes(subject))
      || (value.relation !== undefined && (typeof value.relation !== 'string' || !/^[a-z][a-z0-9_.-]{0,59}$/.test(value.relation)))) {
    throw new Error('当前只支持用户和单个搭子的记忆主体');
  }
  return { subject, participants: [...participants].sort(), status, ...(value.relation ? { relation: value.relation } : {}) };
}

// Exact quotes establish provenance, not the truth of an interpretation. Real
// user facts must never gain authority from something the assistant invented.
export function groundedMetadata(kind, metadata, evidence, scope) {
  const value = memoryMetadata(kind, metadata);
  const speakers = new Set(evidence.map(item => item.speaker));
  const words = evidence.map(item => item.quote ?? '').join('\n');
  if (!speakers.size) throw new Error('双方对话记忆需要原句证据');
  if (scope.mode === 'real' && ['fact', 'preference'].includes(kind)
      && (value.subject !== 'user' || !speakers.has('user'))) throw new Error('现实用户事实需要用户原句');
  if (scope.mode === 'real' && kind === 'event' && !speakers.has('user')) throw new Error('现实共同经历需要用户原句');
  if (kind === 'event' && /明天|明晚|下次|下周|将会|要不要|提议|等你决定|以后/u.test(words)
      && !/已经|刚才|昨日|昨天|昨晚|完成|练完/u.test(words)) throw new Error('未来计划或提议应记为约定，不能当成已发生的事件');
  if (kind === 'open_thread' && !speakers.has('user')
      && /(?:旧约|原约|那个约|约定)[^。！？\n]{0,12}(?:照旧|(?:还(?:是)?|仍(?:然)?)算数)|按原约/u.test(words)) {
    throw new Error('助手对旧约的复述不新增约定');
  }
  if (['open_thread', 'relationship'].includes(kind) && value.subject === 'pair'
      && !speakers.has('user')) value.status = 'proposed';
  if (kind === 'open_thread' && value.subject === 'pair' && value.status === 'confirmed'
      && !speakers.has('assistant') && /愿意|要不要|可以吗|好吗|吗[？?]?$|[？?]/u.test(words)) value.status = 'proposed';
  if (kind === 'open_thread' && evidence.some(item => item.speaker === 'user'
      && !/[？?]|是不是|是否|如果|假如/u.test(item.quote)
      && /(?:已经|刚才|都|已).*(?:完成|练完|做完|兑现|办完|结束)/u.test(item.quote))) value.status = 'completed';
  return value;
}

// Only these public classifications may be included in chat interruption reports.
export const chatInterruptionStages = ['before_request', 'awaiting_response', 'streaming', 'tool_call', 'after_tool'];
export const chatFailureCodes = ['TRANSPORT', 'NETWORK_ERROR', 'HTTP_ERROR', 'RATE_LIMITED',
  'UNAVAILABLE', 'TIMEOUT', 'AUTHENTICATION', 'SERVER_ERROR', 'INTERRUPTED', 'UNKNOWN'];
