import { createHash } from 'node:crypto';
import { evidenceInScope, labelSpeaker, userAssertions } from './memory-contract.mjs';

const quantity = /[数几零〇一二两三四五六七八九十百千万\d]+\s*(?:次|遍|回|趟|场|轮)/u;
const joint = /我们|我俩|咱俩|咱们|你我|双方|两人|一起|一同|一块儿?|共同/u;
const naming = /取名|起名|命名|定名|叫(?:[作做]|[「“『])|称[为作]|叫它|管.{0,14}叫/u;
const total = /总数|总共|一共|历来|累计|总计|合计|以前.{0,12}(?:多少|次数|统计|清点)|(?:更早|往前|此前).{0,14}(?:多少|几[次遍回]|统计|清点|算过|数过)/u;
const uncertainty = /未|没|不清楚|不确定|不知|不详|无从|说不准/u;
const personal = /我(?:自己|独自|一个人|单独)|本人/u;
const secret = /密码|密钥|令牌|验证码|api[ _-]?key|access[ _-]?token|sk-[\w-]+/iu;

export const sourceRule = '每个断言按发言方和证据类型回答。用户陈述或明确采纳才算用户确认。搭子复述不能充当第二份独立证据。搭子扩写须注明作者，追问仅证明问过；用户没有回答不构成异议或待定，同线明确改约以用户最新原句为准。只有约地点不等于已到场。只问地点时只答所问地点。保留当次与历来、单方与双方的区别。未发邀请只能证明这份邀请未发，对方是否知情、有无其他联系取决于另外的原句。';

function parts(text) {
  return (text.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []).map(s => s.trim()).filter(Boolean);
}

function protectedKind(text) {
  if (quantity.test(text) || total.test(text)) return 'count';
  if (naming.test(text)) return 'name';
  if (joint.test(text)) return 'joint';
}

// Store the user's complete sentence. Keep an immediately related qualifier,
// including a later sentence about the total after the name of the exercise.
export function sourceStatements(sources, scope) {
  if (scope.mode !== 'real') return [];
  const sentences = parts(sources.user);
  const facts = [];
  for (const [i, quote] of sentences.entries()) {
    if (!quote || quote.startsWith('/') || !userAssertions([{ speaker: 'user', quote }], sources.user).length
        || /[？?]|假设|假如|打个比方|如果|举例|还记得|帮我回忆/u.test(quote)) continue;
    const type = protectedKind(quote);
    if (!type || (type === 'count' && !quantity.test(quote))
        || (type === 'name' && !joint.test(quote))
        || (type === 'joint' && !/(?:一起|共同|一同|一块儿?).*(?:过|了|完成|做完)/u.test(quote))) continue;
    const quotes = [quote];
    if (type === 'count') {
      for (const next of sentences.slice(i + 1, i + 4)) {
        if (/[？?]/u.test(next)) break;
        if ((total.test(next) || /(?:没|未)(?:有)?(?:统计|清点|盘点|数过|算过)/u.test(next)) && (uncertainty.test(next) || quantity.test(next))) {
          // A new named subject is a separate measurement.
          if (!/^(?:另外|至于|另一个|另有|另一项|换个|而)/u.test(next)) quotes.push(next);
          break;
        }
        if (naming.test(next) && /^(?:这|我们|咱们|我把这)/u.test(next)) { quotes.push(next); continue; }
        if (/^(?:这[几些一两\d]|均|都|全|只在|仅在)/u.test(next) && !quantity.test(next)) quotes.push(next);
        else break;
      }
    }
    const text = quotes.map(q => labelSpeaker(q, 'user')).join('');
    if (quotes.length > 4 || quotes.some(q => secret.test(q) || !evidenceInScope(scope, sources.user, q)) || Array.from(text).length > 420) continue;
    const subject = joint.test(quote) && !personal.test(quote) ? 'pair' : 'user';
    facts.push({ key: 'source.' + type + '.' + createHash('sha256').update(quotes.join('\n')).digest('hex').slice(0, 24),
      text, kind: 'fact', metadata: { subject, sourceBasis: 'user_statement' }, evidence: quotes.map(quote => ({ speaker: 'user', quote })) });
  }
  return facts;
}

function terms(text) {
  const words = text.replace(/用户|搭子|双方|我们|咱们|自己|共同|一起|一同|这次|本次|进行|已经|总数|记录/gu, ' ').match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.flatMap(w => Array.from(w).slice(1).map((c, i) => w[i] + c)));
}

// The summary selects a source; it never supplies the wording of a counted
// or joint act. Do not assign one event's number to another event in the turn.
export function matchStatement(fact, statements) {
  if (fact.kind !== 'event' && fact.kind !== 'fact') return;
  const exact = statements.find(s => s.text === fact.text);
  if (exact) return exact;
  const type = protectedKind(fact.text);
  const words = terms(fact.text);
  const options = statements.map(s => {
    const overlap = [...terms(s.text)].filter(t => words.has(t)).length;
    const isNamed = naming.test(fact.text) && naming.test(s.evidence[0].quote);
    const isCounted = type === 'count' && quantity.test(s.evidence[0].quote);
    const cites = fact.evidence?.some(e => e.speaker === 'user' && (s.evidence[0].quote.includes(e.quote) || e.quote.includes(s.evidence[0].quote)));
    return { s, score: overlap && (isNamed || isCounted || cites && type === 'joint') ? overlap + (cites ? 2 : 0) : 0 };
  }).filter(v => v.score > 0).sort((a, b) => b.score - a.score);
  if (options.length && options[0].score !== options[1]?.score) return options[0].s;
}

// For narrative claims the verified source sentences *are* the stored body.
// A model may select the right witness while adding an unsupported second
// clause to the summary. Source attribution alone cannot fix that error.
export function narrativeStatement(fact, evidence, sources, scope) {
  const selected = [];
  for (const e of evidence) {
    const quote = e.quote.trim();
    const sentences = parts(sources[e.speaker]).filter(s => !s.startsWith('/') && !secret.test(s)
      && evidenceInScope(scope, sources[e.speaker], s) && (s.includes(quote) || quote.includes(s)
        || s.includes(quote.replace(/[。！？!?；;]$/u, ''))));
    if (!sentences.length) return;
    // An explicit tool may cite a whole turn about several matters. Match
    // complete sentences to this particular candidate, never copy the turn.
    const words = terms(fact.text);
    const matches = sentences.length === 1 ? sentences : sentences.filter(s => [...terms(s)].some(w => words.has(w)));
    for (const s of matches) if (!selected.some(p => p.quote === s && p.speaker === e.speaker)) selected.push({speaker:e.speaker,quote:s});
  }
  if (!selected.length || selected.length > 4) return;
  const text = selected.map(e => labelSpeaker(e.quote, e.speaker)).join('');
  return Array.from(text).length <= 500 ? { text, evidence:selected } : undefined;
}
