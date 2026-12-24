const filler = new Set(['你好', '在吗', '早安', '晚安', '哈喽', '什么', '怎么', '记得', '关于', '一下', '以前', '那个', '这个', '我们', '你还', '还记', '请问', '能不', '可以', 'the', 'what', 'about', 'please']);
const generic = new Set(['喜欢', '大家', '你们', '他们', '今天', '最近', '时候', '事情', '知道', '觉得', '是不是', '是否', '不是', '就是', '有没有', '有没有什么', '之前', '现在', '哪些', '多少', '怎样', '如何', '一下', '一个', '这样', '那样', '自己', '我的', '你的', '用户', '记忆', '回忆', '一下', 'really', 'something', 'anything', 'like', 'likes', 'does', 'have', 'with', 'that', 'this', 'your']);

export function terms(text) {
  const tokens = new Set();
  for (const match of String(text).normalize('NFKC').toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (/^\p{Script=Han}+$/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i += 1) tokens.add(chars[i - 1] + chars[i]);
    } else if (word.length > 1) tokens.add(word);
  }
  return [...tokens].filter(token => !filler.has(token));
}

// Keep the persisted tokenizer stable. Admission uses a separate, deliberately small
// stop list so a shared conversational word cannot nominate an unrelated fact.
export function recallTerms(text) {
  return terms(text).filter(term => !generic.has(term) && !/^[的了呢吗呀啊吧]|[的了呢吗呀啊吧]$/u.test(term));
}

// Query-time views only. The persisted terms() representation also contains
// unsplit Latin/numeric runs followed by Han text in existing databases.
export function separateScripts(text) {
  return String(text).normalize('NFKC').replace(
    /(\p{Script=Han})(?=[\p{Script=Latin}\p{N}])|([\p{Script=Latin}\p{N}])(?=\p{Script=Han})/gu, '$& ');
}

export function keywordPlan(text) {
  const split = separateScripts(text);
  const original = terms(text);
  const union = [...new Set([...original, ...terms(split)])];
  // Reserve capacity for both ends of long questions and embedded codes.
  const codes = union.filter(t => /^[a-z0-9]+$/u.test(t) && /\d/.test(t));
  const queryTerms = union.length <= 32 ? union : [...new Set([
    ...codes.slice(0, 8), ...union.slice(-12), ...union
  ])].slice(0, 32);
  // Prefix lookup can nominate legacy words with an attached suffix.
  // Actual admission still requires independent, boundary-checked evidence.
  const prefixes = /\p{Script=Han}/u.test(text)
    ? queryTerms.filter(t => /^[a-z][a-z0-9]{2,}$/u.test(t)) : [];
  return prefixes.length ? { queryTerms, prefixes } : { queryTerms };
}

// Only an intact phrase omitted from the SQLite nomination can rescue low coverage.
// A collection of disconnected matching bigrams is insufficient.
export function tailPhrases(query) {
  const tokens = terms(query);
  if (tokens.length <= 32) return [];
  const indexed = new Set(tokens.slice(0, 32));
  const phrases = query.normalize('NFKC').match(/[\p{Script=Han}]{4,}/gu) ?? [];
  const fragments = phrases.flatMap(phrase => phrase.split(/[的是在有了和与呢吗呀吧]/u));
  const candidates = new Set();
  for (const fragment of fragments) {
    const chars = Array.from(fragment);
    // A name can end a long unpunctuated clause as well as stand on its own.
    for (const length of [Math.min(chars.length, 16), 6, 4]) {
      if (chars.length >= length && length >= 4) candidates.add(chars.slice(-length).join(''));
    }
  }
  return [...candidates].filter(phrase => {
    const length = Array.from(phrase).length;
    const meaningful = recallTerms(phrase);
    return length >= 4 && length <= 16 && meaningful.length >= 3
      && meaningful.every(term => !indexed.has(term));
  });
}

const genericCharacters = new Set('的一是在有和我你他她它们个了么没未不很也就都还到去来做说会过着吗呢呀啊吧哦嗯这那谁啥好');

export function planKeywordQuery(query, experimental) {
  if (experimental) {
    const text = query.normalize('NFKC').trim().replace(/[？?！!。]+$/u, '').trim();
    if (text !== '未来' && /^(?:还|尚|暂)?(?:没|未)(?:有|去|来|做|好|完)?$/u.test(text)) {
      return { queryTerms: [], singleWord: '', incompleteNegation: true };
    }
    if (/^\p{Script=Han}$/u.test(text) && !genericCharacters.has(text)) {
      return { queryTerms: [], singleWord: text, incompleteNegation: false };
    }
  }
  return { ...keywordPlan(query), singleWord: '', incompleteNegation: false };
}

export const digest = value => value.trim().replace(/[。！？!?，,；;]+$/u, '');
export const ftsQuery = (tokens, prefixes = []) => tokens.slice(0, 32)
  .map(token => `"${token.replaceAll('"', '""')}"${prefixes.includes(token) ? '*' : ''}`).join(' OR ');
export const literalLike = text => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

export function similarMemory(a, b) {
  // Collapse punctuation/spacing copies only. Similar sentences can carry different
  // names, numbers or negation; display deduplication must not conceal those facts.
  return a.kind === b.kind && digest(a.text) === digest(b.text);
}
