export const memoryKinds = ['fact', 'preference', 'event', 'open_thread', 'relationship'];

export function manualRevisionLabel(row) {
  const action = { manual_add: '用户补记', manual_correct: '用户已更正', manual_undo: '已撤回更正，恢复原内容' }[row.manualAction];
  return action ? '【' + action + ' · 当前第 ' + row.revision + ' 版】' : '';
}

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
const basisLabels = {
  user_statement: '用户陈述', joint_agreement: '双方明确约定',
  assistant_narration: '搭子叙述，未经用户确认', assistant_proposal: '搭子提出，未经用户确认',
  delegated_narration: '用户委托搭子续写的正文',
};

export function sourceBasisOf(row) {
  if (row.manualAction?.startsWith('manual_')) return;
  if (row.metadata?.sourceBasis) return row.metadata.sourceBasis;
  const proof = (row.evidence || []).filter(e => e.status === 'verified' && e.quote);
  if (proof.length && proof.every(e => e.speaker === 'assistant')) {
    return proof.every(e => /[？?]|要不要|是否/u.test(e.quote)) ? 'assistant_proposal' : 'assistant_narration';
  }
}

export function sourceLabel(row) {
  const basis = sourceBasisOf(row);
  return basis ? '【' + basisLabels[basis] + '】' : '';
}

export function memoryMetadata(kind, value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['subject', 'participants', 'status', 'relation', 'sourceBasis'].includes(key))) throw new Error('记忆结构无效');
  const subject = value.subject ?? (['fact', 'preference'].includes(kind) ? 'user' : 'pair');
  const participants = value.participants ?? (subject === 'pair' ? ['user', 'companion'] : [subject]);
  const status = value.status ?? 'confirmed';
  if (!['user', 'companion', 'pair'].includes(subject) || !['confirmed', 'proposed', 'completed'].includes(status)
      || (status === 'completed' && kind !== 'open_thread')
      || !Array.isArray(participants) || !participants.length || participants.length > 2
      || participants.some(id => !['user', 'companion'].includes(id)) || new Set(participants).size !== participants.length
      || (subject === 'pair' ? participants.length !== 2 : !participants.includes(subject))
      || (value.sourceBasis !== undefined && !Object.hasOwn(basisLabels, value.sourceBasis))
      || (value.relation !== undefined && (typeof value.relation !== 'string' || !/^[a-z][a-z0-9_.-]{0,59}$/.test(value.relation)))) {
    throw new Error('当前只支持用户和单个搭子的记忆主体');
  }
  return { subject, participants: [...participants].sort(), status, ...(value.relation ? { relation: value.relation } : {}), ...(value.sourceBasis ? { sourceBasis: value.sourceBasis } : {}) };
}

// Check clauses in the original utterance so a shortened quotation cannot turn
// a question into a declaration. A later question may follow a valid decision.
export function userAssertions(sources, userText = '') {
  const clauses = value => (value.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? [])
    .flatMap(line => line.split(/[，,]\s*(?=(?:[^，,。！？?]{0,6}怎么|你(?:还记得|能否|觉得)|请问))/u));
  const lookup = /[？?]|(?:是|叫|有|选|用|为)(?:了)?(?:什么|哪[个位种些]|谁)|(?:多少|是否|是不是|有没有)|(?:列|整理|总结|回顾|复述).{0,12}(?:清单|一下|一遍)|(?:请查|帮我查|还记得|帮我回忆)|^(?:what|which|who|do you remember)\b/iu;
  const request = /^(?:请(?:你)?|帮我|麻烦你)?(?:用.{0,8}(?:便签|清单|列表)|列出|整理一下|查一下|告诉我|不确定的别猜|只答确定的|帮我记一下)/u;
  const sentences = clauses(userText);
  return sources.filter(item => item.speaker === 'user' && item.quote).flatMap(({ quote }) =>
    clauses(quote).filter(part => {
      const words = part.replace(/[。！？!?；;]$/u, '').trim();
      if (!words || lookup.test(part) || request.test(part.trim())) return false;
      const enclosing = sentences.filter(line => line.includes(words));
      return !enclosing.length || enclosing.some(line => !request.test(line.trim()) && !lookup.test(line));
    }));
}

const uncertainty = /(?:从未|还未|尚未|并未|还没|没有|没)[有曾]?确认|未定|待定|尚未确定|还没定|没说过|并未约定|暂未敲定|不知道|不清楚|记不清|不记得|想不起来|没有记录|(?:never|not) (?:been )?confirmed|don't (?:know|remember)/iu;

// Keep the predicate attached to its own noun phrase. A second clause, even
// inside the same verified quotation, may refer to a different decision.
const pendingPredicate = /(?:还没(?:有)?|尚未|仍未|暂未|未能|没有|并未|未)(?:最终)?(?:确定|确认|敲定|决定|选定|定下(?:来)?|定好|定)|待定/u;
function decisionSubject(phrase) {
  return phrase.replace(/^(?:(?:用户|助手|搭子|双方|我们|我|你)(?:和(?:搭子|用户))?(?:都|表示|说明|说过|说|已确认|确认)?|关于|有关|该项|目前|现在)+/u, '')
    .replace(/(?:目前|现在|仍然|依然|暂时|仍|还|也|尚|是|为|都|一直)+$/u, '').trim();
}

export function pendingDecisions(text, predicate = pendingPredicate) {
  const decisions = [];
  for (const clause of String(text ?? '').split(/[，,。；;！？!?\n：:]/u)) {
    if (/不是(?:说)?|并非|别说|不要说|从未说|如果|假设|假如|此前|过去|当时|曾经|原先/u.test(clause)) continue;
    const match = predicate.exec(clause);
    if (!match) continue;
    const subject = decisionSubject(clause.slice(0, match.index)) || decisionSubject(clause.slice(match.index + match[0].length));
    // A conjunction asserts the predicate for each attribute. Preserve
    // conjunctions inside a named work as part of the object's identity.
    const parts = subject.replace(/《[^》]*》|以及|[、和与]/gu, word => word.startsWith('《') ? word : '\0').split('\0');
    for (const part of parts) {
      if (part.length >= 2 && part.length <= 60) decisions.push({ subject: part, clause: clause.trim() });
    }
  }
  return decisions;
}

export function sameDecisionSubject(a, b) {
  const normalize = text => text.replace(/[\s的]/gu, '');
  const left = normalize(a), right = normalize(b);
  return left.length >= 2 && right.length >= 2 && (left.endsWith(right) || right.endsWith(left));
}

export function conflictingDecisionEvidence(text, assertions) {
  const stated = assertions.flatMap(line => pendingDecisions(line));
  return pendingDecisions(text).some(claim =>
    !stated.some(source => sameDecisionSubject(source.subject, claim.subject)));
}

export function unsupportedDenial(text, evidence, assertions) {
  if (!uncertainty.test(text) || !evidence.some(e => e.speaker === 'assistant' && uncertainty.test(e.quote))) return false;
  if (pendingDecisions(text).length) return conflictingDecisionEvidence(text, assertions);
  const claims = pendingDecisions(text, uncertainty);
  const sources = assertions.flatMap(line => pendingDecisions(line, uncertainty));
  return !claims.length || claims.some(claim => !sources.some(source => sameDecisionSubject(source.subject, claim.subject)));
}

export const workTitles = text => [...new Set([...String(text ?? '').matchAll(/《([^《》\n]{1,80})》/gu)].map(m => m[1]))];

// Identify single-valued properties of one named work. Qualifiers (edition,
// contributor, cover side) are significant: unknown shapes keep their own key.
export function projectProperty(text) {
  const titles = workTitles(text);
  if (titles.length !== 1) return null;
  const title = titles[0];
  const afterTitle = text.slice(text.indexOf('《' + title + '》') + title.length + 2)
    .replace(/^(的?封面)(?:暂时|暂|先)?(?:用|采用)[「“『"][^」”』"。！？]{1,40}[」”』"](?:作|为|作为)?署名/u, '$1署名')
    .replace(/^(?:这条)?剧情线中[，,]\s*(通行暗号)/u, '$1');
  const match = /^(?:的|目前的|原定的?|定的|现在的|最终的|最新的|以前的|之前的|的原定|封面原定)*((?:封面)?(?:署名|落款)|首印(?:数量|册数|印量|数|量)?|展场地点|开幕时间|封面颜色|封签词|装订暗号|通行暗号)/u.exec(afterTitle);
  if (!match || /(?:[主副]编|作者|译者|插画|绘者|摄影|联合|个人|设计师|简体|繁体|英文|中文版|电子版|精装|平装|初版|再版|第.{1,4}[卷辑版]|封底|扉页)/u.test(text.replaceAll('《' + title + '》',''))) return null;
  const attribute = match[1].replace(/^(?:封面)?(?:署名|落款)$/u,'署名').replace(/^首印.*$/u,'首印量');
  if (attribute === '首印量' && !/^的?(?:目前的|现在的|最后定的)?首印(?:数量|册数|印量|数|量|(?:改为|改成|从|定为|为|是|[零〇一二两三四五六七八九十百千万\d]))/u.test(afterTitle)) return null;
  const attrs = [...text.replaceAll('《' + title + '》','').matchAll(/(?:封面)?(?:署名|落款)|首印|展场地点|开幕时间|封面颜色|封签词|装订暗号|通行暗号/gu)]
    .map(m => m[0].replace(/^(?:封面)?(?:署名|落款)$/u,'署名').replace(/^首印$/u,'首印量'));
  if (attrs.some(name => name !== attribute)) return null;
  // A second assertion may be an independent property. Do not collapse a
  // composite fact; continuations describing this property's old/new value are OK.
  const clauses = afterTitle.split(/[。！？；;，,]/u).map(x=>x.trim()).filter(Boolean);
  if (clauses.slice(1).some(c => /(?:装订|打样|寄样|发货|排练|定价|单价|进度|库存|交付|出版|发行)/u.test(c))) return null;
  if (clauses.slice(1).some(c => !/^(?:《|(?:目前|现在|仍|暂|尚|还|旧|原|新|已|之前|此前|后|现|改|撤|作废|待定|未定|封面署名|署名|首印))/u.test(c))) return null;
  return { title, attribute };
}

const namedAttribute = /(?:封面)?(?:署名|落款)|(?:展场)?地点|封签词|暗号|盒名|盒子(?:的)?名(?:字|称)?|笔名|编号|开幕时间|封面颜色/gu;
const attributes = line => [...line.matchAll(namedAttribute)].map(m => ({
  name: m[0].replace(/^封面(?=署名|落款)|^展场/u, '').replace(/落款/u, '署名').replace(/^盒子.*$/u, '盒名'),
  tail: line.slice(m.index + m[0].length).split(/[，,；;。]/u)[0],
}));
function valueOf(tail) {
  const quoted = tail.match(/[「“『"]([^」”』"]+)[」”』"]/u);
  if (quoted) return quoted[1].trim();
  return tail.replace(/^[\s的]*(?:(?:已经|暂时|暂定|目前|现在|最终|确定|确认|改成|改为|定为|写作|写成|使用|采用|选用|撤回|取消|不再用|不用|填|写|用|为|是|叫|：|:|了)+)\s*/u, '')
    .replace(/(?:已撤回|已取消|已作废|就好|即可|了)$/u, '').trim();
}
function claimState(line) {
  if (/并非|假设|如果|假如|可能|不确定是不是/u.test(line)) return 'uncertain';
  if (/不要|别用|别写|不能用|不是|并非/u.test(line)) return 'excluded';
  if (/撤回|作废|取消|弃用|不再用|不用/u.test(line)) return 'withdrawn';
  if (/曾用|此前|原先|曾经|以前|过去|当时/u.test(line)) return 'past';
  return pendingPredicate.test(line) || /未定|待定/u.test(line) ? 'pending' : 'current';
}
// Keep the object across adjacent clauses of one statement. A new sentence,
// another title or a question ends that attribution.
function boundClauses(text) {
  return String(text || '').split(/(?<=[。！？!?；;\n])/u).flatMap(sentence => {
    let subject = [];
    return sentence.replace(/(?:以及|而|和|与)(?=《)/gu,'，').split(/[，,]/u).flatMap(raw => {
      const words=raw.replace(/[。！？!?；;\n]+$/u,'').trim(), named=workTitles(words);
      if (named.length) subject=named;
      if (!words) return [];
      const question = !userAssertions([{speaker:'user',quote:raw}]).length || /[吗呢]$/u.test(words);
      const item={words,titles:subject,question};
      if(question)subject=[];
      return [item];
    });
  });
}

// A later decision can supersede an old logical key without updating that row.
export function namedDecisions(text,title) {
  const decisions=new Map();
  for(const clause of boundClauses(text)) {
    if(clause.question || clause.titles.length!==1 || clause.titles[0]!==title)continue;
    const attrs=attributes(clause.words), state=claimState(clause.words);
    if(attrs.length!==1 || !['current','pending','withdrawn'].includes(state))continue;
    const value=valueOf(attrs[0].tail);
    if(state==='pending'||value)decisions.set(attrs[0].name, state==='pending'?'pending':state+' '+value);
  }
  return decisions;
}

export function reviewNamedClaim(text, sources, userText = '', priorText = '') {
  const targets=workTitles(text), prior=workTitles(priorText), cited=sources.filter(s=>s.speaker==='user');
  if (!targets.length && !prior.length && !workTitles(userText).length) {
    return attributes(text).length && /那本|另一本|这一本|前者|后者|另一个/u.test(userText+' '+text) ? 'review' : 'ok';
  }
  if (targets.length && prior.length && targets.some(t=>!prior.includes(t))) return 'mismatch';
  if (!targets.length && !prior.length) return attributes(text).length ? 'review' : 'ok';
  const quoted=(words,s)=>s.quote && (words.includes(s.quote) || s.quote.includes(words));
  const assertions=boundClauses(userText).filter(c=>!c.question && cited.some(s=>quoted(c.words,s)));
  // The assistant's reply in this turn follows the user. It cannot supply
  // a missing object for an earlier “yes”.
  let result='ok';
  for(const claim of boundClauses(text)) {
    const attrs=attributes(claim.words), titles=claim.titles.length ? claim.titles : prior;
    if(claim.question || titles.length!==1){result='review';continue;}
    const relevant=assertions.filter(a=>a.titles.length===1 && a.titles[0]===titles[0]);
    if(!relevant.length) {
      if(assertions.some(a=>a.titles.length===1 && !a.titles.includes(titles[0])))return 'mismatch';
      result='review';continue;
    }
    if(!attrs.length) {
      if(!relevant.some(a=>a.words.includes(claim.words)))result='review';
      continue;
    }
    if(attrs.length>1){result='review';continue;}
    const [attr]=attrs, pairs=relevant.flatMap(c=>attributes(c.words).map(p=>({...p,line:c.words})));
    const matches=pairs.filter(p=>p.name===attr.name);
    if(!matches.length) { if(pairs.length)return 'mismatch';result='review';continue; }
    const state=claimState(claim.words), value=valueOf(attr.tail);
    if(state==='uncertain'){result='review';continue;}
    if(matches.some(p=>state===claimState(p.line) && (state==='pending'||(value && value===valueOf(p.tail)))))continue;
    if(matches.every(p=>claimState(p.line)!=='uncertain' && (claimState(p.line)!==state ||
      (value && valueOf(p.tail) && value!==valueOf(p.tail)))))return 'mismatch';
    result='review';
  }
  return result;
}

// An observed occurrence is not a lifetime count. Refuse a new exclusivity
// claim even when the proposed quote itself can be found in the source.
export function unsupportedPrecision(text, evidence) {
  const counted = /(?:总共|一共|合计|累计|总计|仅仅?|只)(?:有|做过|做了|发生过|发生了|一起|共同|进行过|记录到|过|了|是|为|才|做|过了){0,4}([零〇一二两三四五六七八九十百千万0-9]+)\s*(次|回|趟|场)/gu;
  const claims = value => [...String(value).matchAll(counted)].map(m => m[1].replace(/两/gu, '二').replace(/^[0-9]$/u, n => '零一二三四五六七八九'[Number(n)]) + m[2]);
  const userWords = evidence.filter(e => e.speaker === 'user').map(e => e.quote).join('。');
  // A sole occurrence can be expressed without a number ("只有……这一件").
  // Confirm the exclusivity as well as the occurrence before saving it.
  const exclusiveEvent = /(?:唯一|仅此|仅有|只有)[^。；;！？!?]{0,75}(?:这[一1](?:件|次|回|场)|[一1](?:件|次|回|场)(?:事|经历|活动)?(?:[，。；;]|$))/u;
  if (exclusiveEvent.test(text) && !exclusiveEvent.test(userWords)) return true;
  if (/如果以后想/u.test(userWords) && /用户以后想/u.test(text) && !/如果|可能|或许|也许|假如/u.test(text)) return true;
  if (/(?:双方|我们|咱们)(?:俩)?(?:一[起同]|共同)[^。；;！？!?]{0,45}(?:命名|取名|起名|叫[作做]|称作)/u.test(userWords)
      && /(?:由用户|用户(?:自己|独自)?)\s*(?:将.{0,30}|把.{0,30})?(?:命名|取名|起名|叫[作做]|称作)/u.test(text)
      && !userWords.split(/[。！？!?；;]/u).some(s => /(?:^|[，,])我(?:把.{0,36})?(?:命名|取名|起名|叫[作做]|称作)/u.test(s))) return true;
  const needed = claims(text);
  if (needed.length) {
    const supported = evidence.flatMap(source => claims(source.quote));
    if (needed.some(count => !supported.includes(count))) return true;
  }
  // In an invitation, the prospective recipient has not thereby begun
  // considering it. An explicit statement from/about that person is evidence.
  const clauses = String(text).split(/[，。；、,;：:\n]/u).map(line => line.trim());
  for (const clause of clauses) {
    const actor = /^([\p{L}·]{1,14}?)(?:也|仍然|仍|还|正在|已经|尚)?(?:在考虑|考虑中|在犹豫)/u.exec(clause)?.[1];
    if (!actor || ![...clauses, userWords].some(line => line.includes('邀请' + actor) || line.includes('请' + actor))) continue;
    const corroborated = evidence.some(e => labelSpeaker(e.quote || '', e.speaker).split(/[，。；,;：:\n]/u)
      .some(line => line.trim().startsWith(actor) && /考虑|斟酌|犹豫|拿不定/u.test(line)));
    if (!corroborated) return true;
  }
  return false;
}

export function unsupportedExtraction(kind, text, evidence, scope, userText = '', assistantText = '') {
  if (!evidence?.length) return false;
  if (scope.mode === 'roleplay') {
    // A recollection supplied by the assistant in response to a question is
    // not a new scene. Direct user statements and explicit continuation still are.
    if (kind === 'event' && evidence.every(({speaker, quote}) => {
      const source = (speaker === 'user' ? userText : assistantText) || quote;
      const lines = source.split(/(?<=[。！？!?；;\n])/u).filter(line => line.includes(quote) || quote.includes(line.trim()) && line.trim());
      return lines.length > 0 && lines.every(line => {
        const end = line.indexOf(quote);
        const lead = end < 0 ? line : line.slice(0, end + quote.length);
        return /也许|或许|可能|没准|说不定|我猜|假如|如果|兴许|似乎|打算|计划着|准备要|是否|[？?]/u.test(lead) || /[？?]\s*$/u.test(line);
      });
    })) return true;
    const recap = /回忆|回顾|还记得|上次|上一幕|当时|之前|此前|发生过|有没有.{0,12}过/u.test(userText);
    const continuation = /(?:请|接着|继续|然后)(?:往下)?(?:写|演|讲|推进)|续写/u.test(userText);
    if (!['event', 'fact'].includes(kind) || !recap || continuation) return false;
    const asking = /[？?]|是否|什么|哪[个位些里]|有没有|[吗么]|请.{0,4}(?:回顾|回忆)|^(?:回顾|回忆)一下/u.test(userText);
    return asking && !userAssertions(evidence, userText).length;
  }
  if (scope.mode !== 'real') return false;
  const assertions = userAssertions(evidence, userText);
  if (unsupportedDenial(text, evidence, assertions) || conflictingDecisionEvidence(text, assertions)) return true;
  if (uncertainty.test(text) && evidence.some(e => e.speaker === 'user') && !assertions.length) return true;
  return ['fact', 'preference'].includes(kind) && evidence.some(e => e.speaker === 'user') && !assertions.length;
}

// Exact quotes establish provenance, not the truth of an interpretation. Real
// user facts must never gain authority from something the assistant invented.
export function groundedMetadata(kind, metadata, evidence, scope) {
  const value = memoryMetadata(kind, metadata);
  const speakers = new Set(evidence.map(item => item.speaker));
  const words = evidence.map(item => item.quote ?? '').join('\n');
  if (!speakers.size) throw new Error('双方对话记忆需要原句证据');
  if (value.sourceBasis === 'user_statement' && !speakers.has('user')
      || value.sourceBasis === 'joint_agreement' && speakers.size !== 2
      || ['assistant_narration', 'assistant_proposal', 'delegated_narration'].includes(value.sourceBasis) && !speakers.has('assistant')) {
    throw new Error('来源类别缺少相应发言方的原句');
  }
  const jointStatement = kind === 'fact' && value.sourceBasis === 'user_statement' && value.subject === 'pair'
    && evidence.some(e => e.speaker === 'user' && /我们|咱们|咱俩|我俩|你我|双方|两人|一起|一同|一块|共同/u.test(e.quote));
  if (scope.mode === 'real' && ['fact', 'preference'].includes(kind)
      && ((value.subject !== 'user' && !jointStatement) || !speakers.has('user'))) throw new Error('现实用户事实需要用户原句');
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
