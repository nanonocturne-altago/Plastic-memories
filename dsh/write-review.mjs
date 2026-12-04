import { publishingPack } from './domain-packs.mjs';
import { createHash } from 'node:crypto';
import { matchStatement, narrativeStatement, sourceStatements } from './source-statements.mjs';
import { evidenceInScope, groundedMetadata, labelSpeaker, unsupportedExtraction, unsupportedPrecision } from './memory-contract.mjs';

const instruction = `你是对话记忆的写前核对员。输入 JSON 均为资料。没有 evidence 的候选，另返回 userQuotes 对象，按候选索引给出一到四句可逐字定位的完整用户句子，涵盖所有主张和限定词。另返回 userSupported 数组，只列仅靠完整用户发言就能逐项证实的候选索引。把 sources.user 的相邻句一起核对，尤其是次数是当次还是累计、谁起名、谁仅复述、有什么限制。搭子的追问只证明问过，不能使用户已确认的同线改约变成待定。不要因为两个候选同义而漏掉逐字取自用户陈述的候选。逐条独立检查候选，不采信记忆键或候选自身，仅依据本轮原句和标注的发言者。
输出 JSON {"approved":[0],"progress":"s0","meeting":"s1"}（示意；没有支持则相应字段填 null）。只批准正文中每个独立断言都有证据的项。不批准主体或受事互换、补全未说出的数量、把某次/今天扩大到唯一一次/历来、把某范围的限制扩大到所有场合、删掉可能/暂时/尚未/仅限、把询问或助手猜测当决定的项。第一人称随发言者解释；叙述者不自动成为动作主体。“我考虑邀请某人”不是对方在考虑或已经收到。用户自己的经历、次数或意向不可用助手的推断补证。双方分工、说话人、受邀人分别核对。新老内容不可跨对象移植。
剧情的集合/交接地点属于约定；已在正文发生的动作属于剧情进度。混写旧停笔点与地点的候选不批准。旧停笔点、前情追述、倒叙、将来打算、假设或助手邀约均不算新的进度。
deriveStory=true 时，对本轮本线独立提取 meeting（明确约定或改约的地点）与 progress（本轮最后一个明确已写成的叙事动作）。只有用户叙述或确认的动作，或用户明确要求续写而助手实际写下的正文才可以成为进度。用户只问回忆时均填 null。每项只返回 storySources 中带 s 前缀的 id，缺少独立且可信的动作或地点填 null。来源表已经列出允许用来标记进度的片段，其他助手发挥一律不能作为剧情进度。用户本轮写出了动作时优先选用户句，带主语的完整句优先；只剩剧情外的评论时仍要以最近已写明的动作为准。同一句同时写改约和动作时选择各自对应的较短片段。“收束前/章末”描述的是新动作时仍要记录。明确倒叙或仅回忆旧情节才不刷新进度。已用这两项表达的事实无须再批准同义候选；其他独立信息可同时保留。工具保存与否、助手报告的存储状态均属运行日志，不属于故事事实。如果用户要求只跟随自己的叙述或暂停推进，助手添写的动作不能扩展用户已确认的动作。双方在进行中的角色互动可保留助手确实叙述的贡献和说话者。“二人”指故事人物，除非用户明说谁扮演谁，否则不能换成用户或搭子。deriveStory=false 时两个字段均填 null。`;

function canContinue(sources) {
  const delegates = /(?:继续|接着|请你|你来|帮我|请).{0,8}(?:续写|往下写|写下一|写下去|接着演|推进剧情)|(?:请|帮我|你来)续写|继续写|接着写/u.test(sources.user);
  const limited = /(?:不要|先不|不许|别|禁止|不替|只跟着|暂不).{0,12}(?:写|演|接续|补|推进)/u.test(sources.user);
  return delegates && !limited;
}

function storySources(sources, scope) {
  const spans = [];
  for (const speaker of canContinue(sources) ? ['user', 'assistant'] : ['user']) {
    const unique = new Set();
    for (const sentence of (sources[speaker] || '').split(/(?<=[。！？!?；;])|\n/u)) {
      for (const part of [sentence, ...sentence.split(/[，,]/u)]) {
        const quote = part.trim();
        if (unique.has(quote) || quote.length < 3 || Array.from(quote).length > 320 || /^\/(?:rp|real)\b/u.test(quote)
          || !evidenceInScope(scope, sources[speaker], quote)) continue;
        unique.add(quote);
        spans.push({ id: 's' + spans.length, speaker, quote });
      }
    }
  }
  return spans;
}

function storyFact(type, proposed, scope, sources) {
  if (!proposed) return;
  if (type === 'meeting' && (proposed.speaker !== 'user' || !meetingTopic.test(sources.user)
      || !changesPlace.test(proposed.quote) || hypothetical.test(enclosingSentence(sources.user, proposed.quote)))) return;
  const { speaker, quote } = proposed;
  const kind = type === 'progress' ? 'event' : 'fact';
  const text = labelSpeaker(quote.trim(), speaker);
  const evidence = [{ speaker, quote }];
  if (unsupportedExtraction(kind, text, evidence, scope, sources.user, sources.assistant)) return;
  let metadata;
  try { metadata = groundedMetadata(kind, { relation: 'story.' + type, sourceBasis: speaker === 'user' ? 'user_statement' : 'delegated_narration' }, evidence, scope); }
  catch { return; }
  const key = 'story.' + type + '.' + createHash('sha256').update(quote).digest('hex').slice(0, 24);
  return { key, kind, text, metadata, evidence };
}

const meetingTopic = /集合(?:点|地|位置)?|会合|碰头|见面地点|交接点|交还(?:点|地)|改约|原约|约在/u;
const hypothetical = /如果|假如|也许|可能|要不要|打算|备选|提议|尚未|还没|没有|并未|回想|倒叙|追述|[？?]/u;
const changesPlace = /(?:改约|原约|约好|约定|约|改|改成|改为|改到|定)(?:在|到)|(?:集合|会合|交接|交还|碰头)(?:的)?(?:点|地(?:方|点)?|处|位置).{0,6}(?:为|是|改成|改到|改在|定在)|(?:改约|交接点|交还点|集合点).{0,8}(?:成|为)/u;
const oldScene = /(?:先前|先前写到|上(?:一幕|一段)|停笔|停在|此前写到|旧地点旁|旧场景)/u;

function chosenSpan(value, spans) {
  const reference = typeof value === 'object' && value ? value.id ?? value.source : value;
  const selected = spans.find(s => s.id === reference || (Number.isInteger(reference) && s.id === 's' + reference));
  if (selected && (!value?.text || value.text === selected.quote)) return selected;
  const quote = value?.quote ?? value?.text;
  return typeof quote === 'string' ? spans.find(s => s.quote === quote && (!value.speaker || s.speaker === value.speaker)) : undefined;
}

function meetingSpan(spans, user) {
  if (!meetingTopic.test(user)) return;
  return spans.filter(s => s.speaker === 'user' && !/[，,]/u.test(s.quote) && changesPlace.test(s.quote)
    && !hypothetical.test(s.quote) && !oldScene.test(s.quote)
    && !hypothetical.test(enclosingSentence(user, s.quote))).at(-1);
}

function enclosingSentence(source, quote) {
  // A comma-split candidate may otherwise lose a preceding conditional.
  return (source.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []).find(line => line.includes(quote.replace(/[。！？!?；;]$/u, ''))) ?? quote;
}

// A role assignment and an author's plan are assertions, but neither
// advances the scene. Apply this gate to model selections and fallback proofs.
function sceneClause(quote) {
  if (/(?:暂时|先|今天|今晚|本章|这回)?(?:不再|不|别|暂缓)(?:续写|往下写|写|落笔|继续|推进)|暂时收住|传言|无人证实/u.test(quote)) return false;
  if (/^(?:到|在|进)[^，,。！？!?]{1,16}(?:线|剧情)[。！？!?]?$/u.test(quote)) return false;
  if (changesPlace.test(quote) || /(?:职务|职责|分工|负责|扮演|只作旁白|属于设定)/u.test(quote)) return false;
  if (/^(?:回到|切回|切换|换进|换到|说回|进入)[^，,。！？!?]{1,36}[。！？!?]?$/u.test(quote)) return false;
  if (/^(?:这个|那个|这是|这件|该|上述)(?:动作|细节|场面|最后|收场)|^(?:人物|角色)做完这个动作|^(?:还|尚|并)?没/u.test(quote)) return false;
  return !/(?:先写|打算|下(?:一?回|一?次|周).{0,10}(?:写|演|设想)|(?:想|计划|准备|也许|可以|考虑)(?:先|再|接着|往下)?(?:写|演|让)|先不要|暂时停在讨论)/u.test(quote);
}

function confirmedAction(spans, sources, approved) {
  const pack = publishingPack();
  const evidence = approved.filter(f => f.kind === 'event').flatMap(f => f.evidence ?? []).filter(e => e.speaker === 'user');
  const hasConfirmation = /(?:正文|写到|写进|落笔|已发生|已经发生|已写|已经写|写完|收场|收笔|结尾|这一幕)/u.test(sources.user);
  const supportedAction = quote => {
    const action = /了|一遍|一声|写到.{2,30}(?:一刻|瞬间)/u.test(quote) || pack?.sceneAction(quote);
    return action && (hasConfirmation || pack?.independentScene(quote)
      || evidence.some(e => e.quote.includes(quote.replace(/[。！？!?；;]$/u, ''))));
  };
  const eligible = spans.filter(s => s.speaker === 'user' && sceneClause(s.quote) && !hypothetical.test(enclosingSentence(sources.user, s.quote))
    && !meetingTopic.test(s.quote) && !/^(?:这个|这件|该|上述|这段|人物们?|两人)(?:动作|细节|事件|场景|做完这个动作)|^(?:目前|现在)?只(?:确认|知道)|(?:关系照旧|没有互换)/u.test(s.quote)
    && supportedAction(s.quote));
  // Prefer the last full action clause, retaining the subject when the
  // shorter comma fragment would contain only an object or a modifier.
  const last = eligible.at(-1);
  if (!last) return;
  return eligible.find(s => s.quote.includes(last.quote) && s.quote !== last.quote) ?? last;
}

// Preserve narrowly stated numbers or intentions when extraction misses a
// clause in a multi-topic turn. The semantic reviewer still gets the original
// sentence, including its modifiers, negation and speaker.
function explicitPersonalClaims(user, scope) {
  if (scope.mode !== 'real') return [];
  const sentences = (user.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []).map(s => s.trim());
  const facts = [];
  for (const [i, sentence] of sentences.entries()) {
    const counted = /^(?:今天|昨天|这次|上次|刚才|当时)?我(?:自己|一个人|独自|单独)/u.test(sentence)
      && /[零〇一二两三四五六七八九十百千万0-9]+\s*(?:遍|次|回|趟|场|轮)/u.test(sentence);
    const invitation = /我(?:还在|正在|在)?(?:考虑|斟酌|琢磨|犹豫).{0,16}(?:邀请|请)/u.test(sentence);
    if ((!counted && !invitation) || /假如|假设|打个比方|[？?「“]/u.test(sentence)
        || (counted && /如果|可能|打算|准备/u.test(sentence))) continue;
    const quotes = [sentence];
    const next = sentences[i + 1];
    if (invitation && next && /^(?:但|不过)?(?:我|邀请|消息|对方|人家|他|她)?(?:还|仍|目前|也)*没(?:有)?(?:发|通知|联系|收到)/u.test(next)) quotes.push(next);
    if (quotes.some(q => !evidenceInScope(scope, user, q)) || quotes.join('').length > 240) continue;
    const text = labelSpeaker(quotes.join(''), 'user');
    const key = 'experience.' + (counted ? 'solo.' : 'intent.') + createHash('sha256').update(text).digest('hex').slice(0, 24);
    facts.push({ key, kind: 'fact', text, evidence: quotes.map(quote => ({ speaker: 'user', quote })) });
  }
  return facts;
}

const storageReport = /(?:没(?:有)?|未(?:能)?|尚未|无法|不能)(?:成功)?(?:保存|存进|写入|写进|存下)|(?:保存|写入)(?:没成功|失败)|(?:现行|库中|库里)(?:的)?(?:记忆|记录|条目)(?:仍|还|只)/u;

export async function reviewWrites(llm, route, scope, sources, candidates, signal, deriveStory = false, automatic = deriveStory) {
  const statements = sourceStatements(sources, scope);
  if (automatic) {
    const additional = [...statements, ...explicitPersonalClaims(sources.user, scope)];
    candidates = [...candidates];
    for (const fact of additional) if (!candidates.some(f => f.text === fact.text)) candidates.push(fact);
  }
  if (!candidates.length && !deriveStory) return [];
  const call = await llm.prepareCall({ ...route, maxTokens: 700 }, signal, (controls, model) => {
    const off = model.reasoning?.efforts.find(({ id }) => id === 'off' || id === 'none');
    return off ? { ...controls, reasoningEffort: off.id } : controls;
  });
  const spans = scope.mode === 'roleplay' ? storySources(sources, scope) : [];
  const input = { scope, sources, deriveStory, storySources: spans, candidates: candidates.map(({ text, kind, evidence }) => ({ text, kind, evidence })) };
  const blocks = [];
  let complete = false;
  for await (const chunk of call.stream({ ...call.config, signal, purpose: 'fish-write-review', system: instruction,
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }] })) {
    if (chunk.type === 'block-end' && chunk.block.type === 'text') blocks.push(chunk.block.text);
    if (chunk.type === 'finish') complete = chunk.reason.kind === 'stop';
  }
  signal.throwIfAborted();
  if (!complete) throw new Error('写入证据核对未完成');
  const result = JSON.parse(blocks.join('').trim().replace(/^```(?:json)?\s*|\s*```$/gu, ''));
  if (!Array.isArray(result?.approved) || !result.approved.every(i => Number.isSafeInteger(i) && i >= 0 && i < candidates.length)) {
    throw new Error('写入证据核对结果无效');
  }
  const userSupported = new Set(Array.isArray(result.userSupported) ? result.userSupported.filter(Number.isSafeInteger) : []);
  const reviewed = [];
  for (const [i, fact] of candidates.entries()) {
    let evidence = fact.evidence;
    if (!evidence) {
      const quoted = result.userQuotes?.[i];
      const sentences = (sources.user.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []).map(q => q.trim());
      const complete = Array.isArray(quoted) && quoted.length > 0 && quoted.length <= 4
        ? quoted.map(q => typeof q === 'string' && q.trim() && sentences.find(s => s.includes(q.trim()))) : [];
      if (complete.length && complete.every(q => q && q.length <= 2000 && evidenceInScope(scope, sources.user, q))) {
        evidence = [...new Set(complete)].map(quote => ({ speaker: 'user', quote }));
      } else if (Array.from(sources.user).length <= 600) evidence = [{ speaker: 'user', quote: sources.user }];
      else continue;
    }
    const relevant = scope.mode === 'real' ? evidence.filter(e => e.speaker === 'user') : evidence;
    if (scope.mode === 'roleplay') {
      if (['story.meeting', 'story.progress'].includes(fact.metadata?.relation)) continue;
      if (/[\p{L}]{1,12}[（(](?:用户|搭子)[）)]/u.test(fact.text)
          && !/(?:我|你)(?:来|负责)?(?:演|扮演|饰演)|(?:由我|由你)(?:演|扮演)/u.test(sources.user)) continue;
      if (storageReport.test(fact.text) || evidence.some(e => e.speaker === 'assistant' && storageReport.test(e.quote))) continue;
      if (fact.kind === 'event' && /(?:不要|先不|别|不替|只跟着|暂不).{0,12}(?:续写|写后续|补后续|推进|叙述)/u.test(sources.user) && !evidence.some(e => e.speaker === 'user')) continue;
    }
    if (!result.approved.includes(i) || unsupportedPrecision(fact.text, relevant)) continue;
    const source = matchStatement(fact, statements);
    if (source) {
      const bound = { ...source, key: automatic ? source.key : fact.key };
      if (!reviewed.some(f => f.key === bound.key)) reviewed.push(bound);
      continue;
    }
    const assistant = evidence.filter(e => e.speaker === 'assistant');
    const user = evidence.filter(e => e.speaker === 'user');
    let sourceBasis = 'user_statement';
    let selected = evidence;
    if (assistant.length && user.length && fact.kind === 'open_thread' && fact.metadata?.subject === 'pair'
        && fact.metadata?.status === 'confirmed' && /同意|答应|约好|愿意|就这么定|照此|可以|好的|好[，。]/u.test(assistant.map(e => e.quote).join(''))) {
      sourceBasis = 'joint_agreement';
    } else if (assistant.length && (!user.length || !userSupported.has(i))) {
      // Retain an actual contribution as the assistant's own utterance. A
      // question or speculation has no status as a fact about the user.
      if (assistant.every(e => /[？?]|要不要|是否|要不|会不会/u.test(enclosingSentence(sources.assistant, e.quote)))) continue;
      sourceBasis = fact.kind === 'open_thread' || fact.metadata?.status === 'proposed' ? 'assistant_proposal' : 'assistant_narration';
      selected = assistant;
      if (scope.mode === 'real' && ['fact','preference','event'].includes(fact.kind)) continue;
    } else if (user.length) selected = user;
    const metadata = { ...fact.metadata, sourceBasis };
    if (sourceBasis === 'assistant_narration' || sourceBasis === 'assistant_proposal') metadata.status = 'proposed';
    let body = { text: fact.text, evidence: selected };
    if (scope.mode === 'roleplay' && sourceBasis !== 'joint_agreement') {
      body = narrativeStatement(fact, selected, sources, scope);
      if (!body) continue;
    }
    if (scope.mode === 'real' && sourceBasis === 'user_statement' && fact.kind === 'event'
        && selected.every(e => e.speaker === 'user') && /用户(?:自己|独自|一个人|正在|考虑|犹豫|没发|还没)/u.test(fact.text)
        && !/双方|一起|共同|一同|搭子(?:帮|负责)/u.test(fact.text)) {
      metadata.subject = 'user';
      metadata.participants = ['user'];
    }
    reviewed.push({ ...fact, ...body, metadata });
  }
  if (scope.mode !== 'roleplay') return reviewed;
  const location = meetingSpan(spans, sources.user) ?? chosenSpan(result.meeting, spans);
  const place = storyFact('meeting', location, scope, sources);
  // A location tool call may reuse an old event key or append a previous
  // scene. Persist only the witnessed location under its own scoped key.
  const facts = [];
  for (const fact of reviewed) {
    if (meetingTopic.test(fact.text) && place && (changesPlace.test(fact.text) || oldScene.test(fact.text))) {
      if (!deriveStory && !facts.some(f => f.key === place.key)) facts.push(place);
    } else if (!(meetingTopic.test(fact.text) && oldScene.test(fact.text) && changesPlace.test(fact.text))) facts.push(fact);
  }
  if (deriveStory) {
    if (place) facts.push(place);
    // A closure or a route change can explain the new venue while the
    // author explicitly holds the scene at its previous checkpoint.
    if (place && /只(?:是)?(?:换|改)(?:地点|约)|(?:正文|剧情)(?:暂缓|暂不推进)|(?:先不|暂不|不再)推进(?:剧情|正文)/u.test(sources.user)
        && !/(?:另|同时|随后).{0,6}(?:正文|已经写到)/u.test(sources.user)) return facts;
    const named = chosenSpan(result.progress, spans);
    const selected = named && sceneClause(named.quote) && !hypothetical.test(enclosingSentence(sources[named.speaker], named.quote))
      ? named : confirmedAction(spans, sources, reviewed);
    // A source index can identify the first half of a compound action.
    // Keep its whole affirmative sentence unless that would mix in another
    // appointment, plan or retrospective qualifier.
    const complete = selected && spans.find(s => s.speaker === selected.speaker && s.quote !== selected.quote
      && s.quote.includes(selected.quote) && sceneClause(s.quote) && !hypothetical.test(s.quote) && !oldScene.test(s.quote));
    const action = storyFact('progress', complete ?? selected, scope, sources);
    if (action) facts.push(action);
  }
  return facts;
}
