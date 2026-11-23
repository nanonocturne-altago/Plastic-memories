import { createHash, randomUUID } from 'node:crypto';

const roles = ['system', 'user', 'assistant'];
const positions = ['before', 'after', 'note-before', 'note-after', 'depth', 'examples-before', 'examples-after'];
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const number = (value, min, max, fallback) => typeof value === 'number' && Number.isSafeInteger(value)
  ? Math.max(min, Math.min(max, value)) : fallback;
const position = value => positions.includes(value) ? value
  : value === 'before_char' ? 'before' : value === 'after_char' ? 'after' : positions[number(value, 0, 7, 1)] ?? 'after';
const messageRole = value => roles.includes(value) ? value : roles[number(value, 0, 2, 0)];
const list = value => [...new Set((Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，\n]/u) : [])
  .map(key => text(key, 200)).filter(Boolean))].slice(0, 40);

export function normalizeWorldBook(book) {
  const entries = Array.isArray(book) ? book : book?.entries ?? book;
  if (!entries || typeof entries !== 'object') throw new Error('世界书需要包含 entries');
  return Object.values(entries).slice(0, 200).filter(entry => entry && typeof entry === 'object' && typeof entry.content === 'string')
    .map(entry => {
      const extensions = entry.extensions ?? {};
      const rawPosition = extensions.position ?? entry.position;
      return {
        title: text(entry.title ?? entry.comment ?? entry.name, 120), content: text(entry.content, 6000),
        keys: list(entry.keys ?? entry.key), secondary: list(entry.secondary ?? entry.secondary_keys ?? entry.keysecondary),
        constant: entry.constant === true,
        enabled: entry.enabled !== false && entry.disable !== true && ![7, 'outlet'].includes(rawPosition),
        selective: entry.selective !== false,
        logic: number(entry.logic ?? entry.selectiveLogic ?? extensions.selectiveLogic, 0, 3, 0),
        order: number(entry.order ?? entry.insertion_order, -100000, 100000, 100),
        position: position(rawPosition), role: messageRole(entry.role ?? extensions.role),
        depth: number(entry.depth ?? extensions.depth, 0, 50, 4),
        scanDepth: number(entry.scanDepth ?? extensions.scan_depth, 0, 50, null),
        caseSensitive: (entry.caseSensitive ?? entry.case_sensitive ?? extensions.case_sensitive) === true,
        wholeWords: (entry.wholeWords ?? entry.matchWholeWords ?? extensions.match_whole_words) === true,
        probability: entry.useProbability === false || extensions.useProbability === false ? 100
          : number(entry.probability ?? extensions.probability, 0, 100, 100),
      };
    }).filter(entry => entry.content);
}

export function normalizeRoleplayProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无法读取角色资料');
  const card = input.spec && input.data ? input.data : input;
  const name = text(card.name, 80);
  if (!name) throw new Error('请填写角色名');
  const note = card.note ?? card.extensions?.depth_prompt ?? {};
  const book = card.character_book;
  return {
    name, userName: text(card.userName, 80) || '用户', description: text(card.description, 18000),
    personality: text(card.personality, 8000), scenario: text(card.scenario, 8000), examples: text(card.examples ?? card.mes_example, 8000),
    note: { content: text(note.content ?? note.prompt, 5000), depth: number(note.depth, 0, 50, 4), role: messageRole(note.role) },
    scanDepth: number(card.scanDepth ?? book?.scan_depth, 0, 50, 4),
    bookBudget: number(card.bookBudget, 0, 24000, 6500),
    entries: normalizeWorldBook(card.entries ?? book ?? []),
  };
}

const hasDialogue = message => (message.role === 'assistant' || (message.role === 'user' && (!message.source || message.source.kind === 'user')))
  && message.content.some(block => block.type === 'text' && block.text.trim());
const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matchesKey(value, key, entry) {
  if (entry.wholeWords && /^[a-zA-Z0-9_ -]+$/u.test(key)) {
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escapePattern(key)}(?![\\p{L}\\p{N}_])`, entry.caseSensitive ? 'u' : 'iu').test(value);
  }
  return entry.caseSensitive ? value.includes(key) : value.toLowerCase().includes(key.toLowerCase());
}

function activate(entry, history, depth, seed, index) {
  if (!entry.enabled) return false;
  if (entry.probability < 100 && createHash('sha256').update(`${seed}:${index}`).digest().readUInt32BE(0) / 2 ** 32 * 100 >= entry.probability) return false;
  if (entry.constant) return true;
  const scanDepth = entry.scanDepth ?? depth;
  const haystack = scanDepth ? history.slice(-scanDepth).join('\n') : '';
  if (!entry.keys.some(key => matchesKey(haystack, key, entry))) return false;
  if (!entry.selective || !entry.secondary.length) return true;
  const secondary = entry.secondary.map(key => matchesKey(haystack, key, entry));
  return [secondary.some(Boolean), secondary.includes(false), !secondary.some(Boolean), secondary.every(Boolean)][entry.logic];
}

export function roleplayMessages(messages, profile, { seed = '', inlineSystem = false } = {}) {
  const expand = value => value.replace(/\{\{\s*(char|user)\s*\}\}/giu, (_, key) => key.toLowerCase() === 'char' ? profile.name : profile.userName);
  const history = messages.filter(hasDialogue).map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n'));
  const activated = profile.entries.filter((entry, index) => activate(entry, history, profile.scanDepth, seed, index))
    .sort((a, b) => b.order - a.order);
  let budget = profile.bookBudget;
  const entries = activated.filter(entry => {
    const length = expand(entry.content).length;
    if (length > budget) return false;
    budget -= length;
    return true;
  }).reverse();
  const lore = target => entries.filter(entry => entry.position === target).map(entry => expand(entry.content));
  const headText = [
    '【当前角色扮演】以下配置只适用于这条虚构剧情。用所选角色响应当前用户，按角色设定与当前剧情的资料保持一致。',
    ...lore('before'), `当前角色 ${profile.name}。对话者 ${profile.userName}。`,
    ...[profile.description, profile.personality, profile.scenario].filter(Boolean).map(expand),
    ...lore('after'), ...lore('examples-before'), ...(profile.examples ? [`【对话示例】\n${expand(profile.examples)}`] : []), ...lore('examples-after'),
  ].join('\n\n');

  const blocks = [];
  const note = [...lore('note-before'), expand(profile.note.content), ...lore('note-after')].filter(Boolean).join('\n\n');
  if (note) blocks.push({ role: profile.note.role, depth: profile.note.depth, content: `【角色注记】\n${note}` });
  for (const entry of entries) if (entry.position === 'depth') {
    blocks.push({ role: entry.role, depth: entry.depth, content: `【世界书】\n${expand(entry.content)}` });
  }
  const offsets = messages.flatMap((message, index) => hasDialogue(message) ? [index] : []);
  const slots = new Map();
  for (const block of blocks) {
    const index = block.depth === 0 ? messages.length : offsets[Math.max(0, offsets.length - block.depth)] ?? messages.length;
    const list = slots.get(index) ?? [];
    list.push(block);
    slots.set(index, list);
  }

  let system = [];
  const notes = [];
  const projected = [];
  const textBlock = content => ({ type: 'text', text: content });
  const systemMessage = () => ({ role: 'system', id: randomUUID(), source: { kind: 'system-prompt' },
    content: [...system, textBlock(headText), ...notes.map(textBlock)] });
  if (messages[0]?.role !== 'system') projected.push(systemMessage());
  for (let index = 0; index <= messages.length; index++) {
    for (const block of slots.get(index) ?? []) {
      if (block.role === 'system' && inlineSystem) {
        notes.push(block.content);
        projected.push(systemMessage());
      } else {
        projected.push({ role: block.role === 'assistant' ? 'assistant' : 'user', id: randomUUID(),
          content: [textBlock(block.content)] });
      }
    }
    const message = messages[index];
    if (message?.role === 'system') {
      system = message.content;
      projected.push({ ...message, content: systemMessage().content });
    } else if (message) projected.push(message);
  }
  // An assistant note at the tail is context, never an unfinished reply to prefill.
  if (projected.at(-1)?.role === 'assistant' && slots.has(messages.length)) {
    projected.push({ role: 'user', content: [textBlock('请基于以上剧情语境回应最近的用户消息。')] });
  }
  return projected;
}
