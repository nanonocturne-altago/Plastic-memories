import { readFileSync } from 'node:fs';
import { sourceRule } from './source-statements.mjs';
import { draftPageTitle } from './page-language.mjs';
import { roleplayMessages } from './roleplay.mjs';
import { normalizeScope, realScope, scopeCommand, scopeKey, storyRecallRule } from './scope.mjs';
import { revisionAccessNote, isManualCorrection, startComparison, collectFacts, collectChat, comparisonReceipt, comparisonStream, verifyDecisionStream } from './revision-comparison.mjs';
import { asksAboutRevision, asksForPage, asksForShortDecision, standaloneMemoryQuestion, autoRecallIntent, readTools, LOOKUP_COMPLETE_PROMPT, lookupToolClosed, memoryUnavailable } from './query-intent.mjs';
import { clip, userText, realMemoryContext, archiveContext, historyReceipt, endPreviousScope, archiveLegacyMemoryPrompts,
  appendRevisionNote, revisionGuidance, revisionFooterInstruction, revisionStyleInstruction } from './context-formatter.mjs';

const answeringRules = readFileSync(new URL('./ANSWERING.md', import.meta.url), 'utf8').trim();

function skipTurnMemory(state, memoryOnly = state.turn?.memoryOnly) {
  state.transition = undefined;
  state.context = '记忆服务暂不可用，本轮不注入记忆';
  if (state.turn) Object.assign(state.turn, { scopeReady: false, profile: null, lookupStatus: 'unavailable', memoryOnly });
}

function currentUserText(messages) {
  // DSH appends runtime context after the user. Never take instructions from
  // it, from an older user behind a tool reply, or from ambiguous user turns.
  const visible = messages.filter(m => m.source?.kind !== 'runtime-context');
  const last = visible.at(-1);
  return last?.role === 'user' && visible.at(-2)?.source?.kind !== 'user' ? userText(last) : '';
}

const sentences = new Intl.Segmenter('und', { granularity: 'sentence' });

// The keyword budget favors the ends of a long request. Front-load the
// explicit lookup instruction only if its argument recurs in a separate
// question. Keep all wording except the tool name, including the handoff.
function automaticQuery(text) {
  if (/[`<>]/u.test(text)) return text;
  const tools = [...text.matchAll(/(?<![\p{L}\p{N}_.-])fish_\w+(?![\p{L}\p{N}_.-])/gu)];
  if (tools.length !== 1 || tools[0][0] !== 'fish_recall') return text;
  const parts = [...sentences.segment(text)];
  const instruction = parts.find(p => p.index <= tools[0].index && tools[0].index < p.index + p.segment.length);
  const questions = parts.filter(p => /[?？]/u.test(p.segment));
  // No preamble, a question about the tool itself, or multiple requests.
  if (!instruction?.index || questions.length !== 1 || instruction.index >= questions[0].index) return text;

  const quotes = [...instruction.segment.matchAll(/\p{Quotation_Mark}/gu)];
  if (quotes.length !== 2) return text;
  const [open, close] = quotes;
  const offset = tools[0].index - instruction.index;
  if (open.index <= offset || /[\p{L}\p{N}]/u.test(instruction.segment.slice(close.index + 1))
      || !['“”', '‘’', '「」', '『』', '""', "''", '«»'].includes(open[0] + close[0])) return text;
  const term = instruction.segment.slice(open.index + 1, close.index);
  const question = questions[0].segment;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]*[\p{L}\p{N}]$/u.test(term) || !question.includes(term)
      || !/\p{L}.*\p{L}/u.test(question.replaceAll(term, ''))) return text;

  const literal = open[0] + term + close[0];
  // Do not promote part of an identifier, for example a prefix of a longer code.
  if (/[\p{Script=Latin}\p{N}]/u.test(term) && !question.includes(literal)) return text;
  const rest = text.slice(0, instruction.index) + text.slice(instruction.index + instruction.segment.length);
  // A different or ambiguous quoted target may be equally important.
  if (/\p{Quotation_Mark}/u.test(rest.replace(literal, ''))) return text;
  const request = instruction.segment.slice(0, offset) + instruction.segment.slice(offset + tools[0][0].length).trimStart();
  return request.trim() + '\n' + rest.trim();
}

export function registerTurnHooks({ ctx, config, bindings, realOnly, memoryScopePrompt, lifetime, recordFault, publishStatus }) {
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const state = bindings.get(agent.session);
    if (!state || step !== 1) return next();
    const decision = await next();
    if (decision.kind !== 'enter') return decision;
    let query = decision.messages.map(userText).filter(Boolean).at(-1) || '';
    if (!query) return decision;
    const original = query;
    const command = realOnly ? null : scopeCommand(query);
    let scopeConfirmed = false;
    try {
      const loaded = await state.post('session-context', {
        sessionId: agent.id, initial: realScope,
        ...(realOnly ? {} : { resolveRoleplay: true }),
      }, 2000, signal);
      state.scope = normalizeScope(loaded.scope ?? realScope);
      const selected = loaded.selection?.scope;
      const pendingSelection = selected && (scopeKey(selected) !== scopeKey(state.scope)
        || (loaded.profile?.revision ?? null) !== (loaded.appliedRevision ?? null));
      const textSwitch = pendingSelection ? null : command;
      const nextScope = realOnly ? realScope : normalizeScope(textSwitch ?? selected ?? state.scope);
      const profile = nextScope.characterId ? loaded.profile : null;
      if (nextScope.characterId && profile?.id !== nextScope.characterId) throw new Error('角色范围与人格不匹配');
      const revision = profile?.revision ?? null;
      const reset = scopeKey(nextScope) !== scopeKey(state.scope) || revision !== (loaded.appliedRevision ?? null);
      const clearSelection = Boolean(textSwitch && loaded.selection);
      if (reset || clearSelection) {
        state.transition = { turn, scope: nextScope, reset,
          activation: realOnly ? undefined : { generation: loaded.selection?.generation ?? null, revision, clearSelection } };
      }
      scopeConfirmed = true;
      // The first line selected the scope. Recall the question on the following
      // lines while retaining the original turn for capture and attribution.
      if (textSwitch && query.includes('\n')) query = query.trim().split('\n').slice(1).join('\n').trim();
      if (state.turn) { state.turn.scope = nextScope; state.turn.scopeReady = true; state.turn.profile = profile; }
      state.context = realOnly ? '' : memoryScopePrompt(nextScope);
      const pageRequest = draftPageTitle(query);
      if(pageRequest && state.turn) {
        state.turn.memoryOnly=true;
        state.turn.lookupStatus='page_request';
        try {
          const job=await state.post('project-page',{action:'chatGenerate',title:pageRequest},config.recallTimeout,signal,nextScope);
          state.turn.pageReceipt='已提交《'+pageRequest+'》的起草请求。整理模型为 '+job.model+'。草稿生成后可在「记忆库 → 认识页」审核。';
        } catch {
          state.turn.pageReceipt='未启动新的起草任务。请在「记忆库 → 认识页」查看现有任务、所选模型与授权。';
        }
        return decision;
      }
      if (state.turn) {
        state.turn.originalQuery = query.trim();
        state.turn.memoryOnly = standaloneMemoryQuestion(query);
        state.turn.comparison = startComparison(query);
        state.turn.asksPast = state.turn.comparison?.target === 'past' || /以前|曾经|过去|当初|起初|原先|撤回前|更改前/u.test(query);
      }
      if (state.turn && asksForPage(query)) {
        state.turn.pageOnly = true;
        state.turn.memoryOnly = true;
        state.turn.lookupStatus = 'page_read';
        state.turn.pageQuery = clip(query, 2000);
        return decision;
      }
      // The scope transition still commits in agent/request. Only the automatic
      // first lookup is optional, never a recovery probe or an explicit tool.
      const currentTurnOK = state.binding !== 'fault' && state.turn && state.turn.id === turn && state.turn.scopeReady
        && !state.turn.userTruncated && (!state.turn.user || state.turn.user === original)
        && currentUserText(decision.messages) === original
        && !(pendingSelection && command);
      const intent = currentTurnOK && autoRecallIntent(query);
      if (intent === 'needs_material') {
        state.context = '';
        state.turn.needsMaterial = true;
        return decision;
      }
      if (intent === 'independent_creation' && !state.turn.memoryOnly && !state.turn.comparison
          && !state.turn.asksPast && !asksAboutRevision(query)) {
        state.turn.autoContextSkipped = true;
        state.turn.known = [];
        return decision;
      }
      const clipped = clip(query, 2000);
      const recallQuery = currentTurnOK && clipped === query && query.includes('fish_recall') && intent === 'no_opt_out'
        && !state.turn.comparison && !state.turn.asksPast && !asksAboutRevision(query)
        ? automaticQuery(query) : clipped;
      const result = await state.post('context', { query: recallQuery, ...(config.allowHistoryRead ? { allowHistoryEvidence: true } : {}),
        ...(realOnly && config.allowHistoryRead ? { includeArchive: true } : {}) },
        config.recallTimeout, signal, nextScope);
      state.context = realOnly ? realMemoryContext(result, config.allowHistoryRead) :
        typeof result.context === 'string' ? clip(result.context, 3600) : '';
      if (state.turn) {
        state.turn.currentDecisionOnly = result.historyReadMode === 'current_decision_only';
        if (realOnly && config.allowHistoryRead) state.turn.archive = archiveContext(result.historical);
        // Only acknowledge excerpts that made it through the prompt character limit.
        if (config.allowHistoryRead && (state.turn.archive || result.historyEvidence?.some(hit =>
          hit.quote && state.context.includes(JSON.stringify(hit.quote))))) state.turn.historyExcerpt = true;
        state.turn.timelineGuidance = result.timelineGuidance;
        state.turn.userCanonOnly = nextScope.mode === 'roleplay' && /(?:用户|我)(?:自己|亲自|正式|明确|已经|曾经|所|亲口|已|当时|最后|实际|的)*(?:确认|采纳|采用|定稿)/u.test(query);
        state.turn.checkExtent = /总数|总共|一共|几次|多少次|次数|是不是只有|谁.{0,10}(?:邀请|考虑|打算)|等.{0,6}(?:答复|回复)/u.test(query);
        state.turn.explainRevision = asksAboutRevision(query);
        if (config.allowHistoryRead && state.turn.comparison) {
          for (const hit of result.historyEvidence ?? []) {
            if (hit.quote && state.context.includes(JSON.stringify(hit.quote))) collectChat(state.turn.comparison, hit.quote);
          }
          if (realOnly) for (const hit of (result.historical ?? []).slice(0, 2)) collectChat(state.turn.comparison, hit.excerpt);
        }
        state.turn.memoryOnly = standaloneMemoryQuestion(query);
        if (state.turn.memoryOnly && result.topicCoverage?.some(t => t.status !== 'supported') && result.lookupStatus !== 'no_direct_match') {
          const coverage = result.topicCoverage.map(({ topic, status }) => [topic, { supported: '有依据', unavailable: '服务未查全',
            not_found: '当前可读材料未查到', history_disabled: '长期记忆未查到，原文读取关闭' }[status]]);
          state.context = '逐项回答；缺项只说明本轮查到的范围。' + JSON.stringify(coverage) + '\n' + state.context;
          if (result.topicCoverage.some(t=>t.status==='unavailable')) state.turn.lookupStatus='unavailable';
          else if (!/原文|原话|原句|历史|之前|以前/u.test(query)) state.turn.lookupStatus='partial_complete';
        }
        if (!(state.turn.comparison && config.allowHistoryRead) && state.turn.memoryOnly && result.topicCoverage?.length && result.topicCoverage.every(t=>t.status==='supported')
            && !/原文|原话|原句|逐字|以前|曾经|过去|起初|当时|历史|旧值|怎么改|改过|后来|来龙去脉|变化/u.test(query)) {
          state.turn.lookupStatus='facts_complete';
          state.context+='\n本轮所问各项已有有效事实，直接根据这些依据回答。';
        }
        if (result.lookupStatus === 'no_direct_match') {
          state.turn.lookupStatus = result.lookupStatus;
          state.context = '【本轮记忆查询结果】' + JSON.stringify(result.missingTopics ?? []) + '：没有查到。\n'
            + LOOKUP_COMPLETE_PROMPT + '\n' + state.context;
        }
        const answer = result.decisionAnswer;
        if (state.turn.memoryOnly && typeof answer?.current === 'string' && answer.current.trim() && !result.memories?.some(isManualCorrection)) {
          state.turn.comparison = undefined;
          if (answer.asksPast) {
            state.turn.lookupStatus = 'facts_complete';
            state.turn.decisionReceipt = answer.past
              ? '这是该作品本轮已核实的过去依据：' + JSON.stringify(answer.past) + '。用户问过去的方案，说明以前的值及现状。仅在依据明确记载撤回时说已撤回。现行记录：' + answer.current
              : '当前状态为' + answer.current + '。请用自己的话说明本轮无法核实以前的值。';
            if (!answer.past) state.turn.decisionToVerify = answer;
          } else if (asksForShortDecision(query)) {
            state.turn.lookupStatus = 'facts_complete';
            state.turn.decisionToVerify = answer;
            state.turn.decisionReceipt = '已核实的现行状态为「' + answer.current + '」。请按用户要求简短回答，沿用当前对话的语气。';
          } else if (state.turn.lookupStatus === 'facts_complete') {
            state.turn.decisionReceipt = '本轮已核实该作品所问属性的现行状态：' + answer.current + '。';
          }
        }
        if (state.turn.decisionReceipt) state.turn.decisionQuery = clip(query, 2000);
        if (result.lookupStatus === 'decision_unverified') {
          state.turn.memoryOnly = true;
          state.turn.lookupStatus = result.lookupStatus;
        }
        state.turn.pageQuery = result.projectPages?.length ? clip(query,2000) : null;
        if (!(state.turn.comparison && config.allowHistoryRead) && result.currentAnswerKeys?.length) state.turn.currentQuestion = clip(query, 2000);
        if (config.allowHistoryRead && result.historyEvidence?.some(hit => hit.source === 'later_user_turn')) {
          state.turn.memoryOnly = true;
          state.turn.currentQuestion = clip(query, 2000);
          if (state.turn.historyExcerpt) state.turn.lookupStatus = 'facts_complete';
        }
        const recalled = [...(result.memories || []), ...(result.openThreads || [])];
        collectFacts(state.turn.comparison, recalled.filter(row => row.text && state.context.includes(row.text)));
        if (recalled.some(isManualCorrection)) state.turn.sawManualCorrection = true;
        state.turn.known = recalled
          .map(({ key, text, kind, metadata, manualAction }) => ({ key, text, kind, metadata, ...(manualAction ? { manualAction } : {}) }));
      }
      if (state.binding === 'fault') {
        state.binding = 'ready';
        publishStatus();
      }
    } catch (error) {
      skipTurnMemory(state, standaloneMemoryQuestion(query));
      if (!signal?.aborted && !lifetime.signal.aborted) {
        recordFault(state, 'binding', scopeConfirmed ? 'recall' : 'scope');
        if (!scopeConfirmed) ctx.logger.warn(`[fish-memory] 记忆模式未切换：${error.message}`);
      }
    }
    return decision;
  });

  ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
    const request = await next();
    const state = bindings.get(agent.session);
    const transition = state?.transition;
    const switching = transition && transition.turn === turn;
    const archiveMemory = realOnly && step === 1 && state?.turn?.scopeReady === true && !state.archivedLegacyPrompts;
    if (!switching && !archiveMemory) return request;
    // This is the first boundary after step/start. Model-facing replacements
    // must be logged inside a step for DSH to replay the saved session.
    let savingScope = false;
    try {
      signal?.throwIfAborted();
      const changed = switching && transition.reset ? endPreviousScope(agent.session, turn, step)
        : archiveMemory && archiveLegacyMemoryPrompts(agent.session);
      if (changed) await ctx.sessions.flush(agent.session);
      if (archiveMemory) state.archivedLegacyPrompts = true;
      if (!switching) return request;
      savingScope = true;
      const saved = await state.post('session-context', { sessionId: agent.id, context: transition.scope,
        activateRoleplay: transition.activation }, 2000, signal, transition.scope);
      if (!saved.scope || scopeKey(saved.scope) !== scopeKey(transition.scope)) throw new Error('服务未确认目标范围');
      state.scope = normalizeScope(saved.scope);
      state.transition = undefined;
    } catch (error) {
      if (!signal?.aborted && !lifetime.signal.aborted) {
        recordFault(state, 'binding', 'scope');
        if (savingScope) {
          skipTurnMemory(state);
          return request;
        }
      }
      // Cancellation and host journal failures still follow the host error path.
      state.context = '';
      if (state.turn) { state.turn.scopeReady = false; state.turn.profile = null; }
      throw error;
    }
    return request;
  });

  ctx.on('llm/stream', (request, next) => {
    if (!request.sessionId || request.purpose) return next();
    const state = [...bindings.values()].find(value => value.agent.id === request.sessionId);
    if (state?.turn) state.turn.chatStage = state.turn.toolResults ? 'after_tool' : 'awaiting_response';
    // The harness resolves its first tool set before pre-step recall. Project
    // the freshly completed lookup into this request as well as later steps.
    let projected = request;
    if ((state?.turn?.lookupStatus || state?.turn?.memoryOnly || state?.turn?.currentDecisionOnly) && request.tools?.length) {
      const tools = request.tools.filter(tool => !lookupToolClosed(state.turn, tool.name)
        && (!state.turn.memoryOnly || (!state.turn.lookupStatus && readTools.has(tool.name))));
      projected = { ...request, tools, toolHistory: undefined, purpose: 'fish-lookup' };
    }
    // A failed scope activation can leave receipts or a role card from pre-step.
    if (memoryUnavailable(state?.turn)) return projected === request ? next() : ctx.llm.stream(projected);
    if (state?.turn?.pageReceipt || state?.turn?.needsMaterial) {
      const text = state.turn.pageReceipt ?? '请在本轮补充需要沿用的资料，我会按要求只使用你提供的内容。';
      // Deliver a service receipt or ask for missing material without a model call.
      return (async function* () {
        request.signal?.throwIfAborted();
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text};
        yield {type:'block-end',index:0,block:{type:'text',text}};
        yield {type:'finish',reason:{kind:'stop'}};
      })();
    }
    const attachRevisionNote = state?.turn?.sawManualCorrection && state.turn.explainRevision;
    const comparison = comparisonReceipt(state?.turn?.comparison, config.allowHistoryRead);
    if (state?.turn) {
      const receipt = '【本轮记忆来源】' + historyReceipt(config.allowHistoryRead, state.turn) + '\n' + sourceRule + '\n' + answeringRules
        + (state.turn.decisionReceipt ? '\n' + state.turn.decisionReceipt : '')
        + (state.turn.checkExtent ? '\n核对所问动作的主体、对象和范围。区分有记录的次数与用户明确说过的总次数；在特定时间或由一方独自完成的计数不可借给双方。邀请是否发出、谁考虑邀请、谁在等答复分别看当事人原句。助手自己的复述不补足用户证据。' : '')
        + (state.turn.userCanonOnly ? '\n用户问自己确认的剧情。仅复述用户确认的动作及限定，陈述到此为止；历史片段中助手另外描述的细节不属于本题答案。' : '')
        + (state.turn.timelineGuidance ? '\n' + state.turn.timelineGuidance : '')
        + (state.turn.asksPast ? '\n询问过去时，只用实际读到的、属于同一对象和属性的依据。只有当前状态或查无旧值时，说明本轮无法核实以前的值；不能据此断定过去从未决定、从未发生。' : '')
        + (state.turn.comparison?.target === 'compare' && !comparison ? '\n先用本轮可用的记忆工具核对资料，再分别说明旧聊天原话和现行记忆。两处有差异不能证明修订前的内容或实际发生了改动。来源不清时，询问用户指聊天原话还是记忆版本。' : '')
        + (state.turn.sawManualCorrection ? '\n' + [revisionGuidance, revisionAccessNote,
          comparison?.instruction ?? (attachRevisionNote ? revisionFooterInstruction : revisionStyleInstruction)].join('\n') : '')
        + (state.turn.scope.mode === 'roleplay' ? '\n【剧情回顾的证据】' + storyRecallRule : '');
      const system = Array.isArray(projected.system) ? [...projected.system, { type: 'text', text: receipt }]
        : [projected.system, receipt].filter(Boolean).join('\n\n');
      projected = { ...projected, system, purpose: projected.purpose ?? 'fish-grounded-chat' };
    }
    const send = req => {
      // On in-history hosts, keep the selection format near the tool results.
      // Only the provider copy gets this fixed reminder, never the journal or the lookup query.
      if (comparison && state.agent.session.requestContext?.()?.systemPromptUpdate === 'in-history') {
        const index = req.messages.findLastIndex(m => m.role === 'user' && Array.isArray(m.content));
        if (index >= 0) {
          const messages = req.messages.slice();
          const message = messages[index];
          messages[index] = { ...message, content: [...message.content, { type: 'text', text: comparison.reminder }] };
          req = { ...req, messages };
        }
      }
      const stream = ctx.llm.stream(req);
      if (state?.turn?.decisionToVerify) return verifyDecisionStream(stream, state.turn.decisionToVerify, req.signal);
      if (state?.turn?.comparison && (comparison || !attachRevisionNote)) return comparisonStream(stream, comparison, req.signal);
      return attachRevisionNote ? appendRevisionNote(stream, req.signal) : stream;
    };
    if (state?.turn?.decisionQuery && !state.turn.profile) {
      const messages = [{ role: 'user', content: [
        { type: 'text', text: state.turn.decisionQuery },
        { type: 'text', text: '【记忆服务核验结果】' + state.turn.decisionReceipt },
      ] }];
      return send({ ...projected, messages, tools: [], toolHistory: undefined, purpose:'fish-decision' });
    }
    if (state?.turn?.pageQuery) {
      // Revalidate at every provider boundary. Page text never enters DSH's journal.
      const turn=state.turn;
      return (async function* () {
        let pages=[], pageReadFailed=false;
        try {
          const result=await state.post('project-page',{action:'chatRead',query:turn.pageQuery},config.recallTimeout,request.signal,turn.scope);
          pages=result.pages ?? [];
        } catch { pageReadFailed=true; }
        const blocks=[];
        if(realOnly && turn.archive)blocks.push({type:'text',text:'<system-reminder>\n'+turn.archive+'\n</system-reminder>'});
        let budget=2200;
        for(const {title,text,id,refs} of pages) {
          const note=JSON.stringify({title,id,text,refs});
          if(note.length>budget)continue;
          blocks.push({type:'text',text:'【经用户审核的项目页，作为解释性资料】'+note});
          budget-=note.length;
        }
        // A previous assistant answer or tool result in the same session can
        // itself contain the revoked text. Build page-only reads afresh.
        if (turn.pageOnly) blocks.unshift({type:'text',text:pageReadFailed
          ? '本轮未能核实认识页，请说明服务暂时不可用。'
          : '仅依据本轮返回的已批准段落回答；没有相关段落时，请说当前可读的认识页未查到此项。'});
        let messages=turn.pageOnly ? [{role:'user',content:[{type:'text',text:turn.pageQuery}]}] : projected.messages.slice();
        const at=messages.findLastIndex(m=>m.role==='user' && Array.isArray(m.content));
        if(at>=0 && blocks.length)messages[at]={...messages[at],content:[...messages[at].content,...blocks]};
        if(turn.profile)messages=roleplayMessages(messages,turn.profile,{seed:request.sessionId+':'+turn.id,inlineSystem:state.agent.session.requestContext?.()?.systemPromptUpdate==='in-history'});
        yield* send({ ...projected, messages, ...(turn.pageOnly ? { tools: [], toolHistory: undefined } : {}), purpose: 'fish-page-read' });
      })();
    }
    const forward = () => projected === request ? next() : send(projected);
    if (realOnly) {
      const archive = state?.turn?.archive;
      if (!archive) return forward();
      // Modify the provider-bound copy so the session journal cannot replay this reminder.
      const messages = request.messages.slice();
      const index = messages.findLastIndex(message => message.role === 'user' && Array.isArray(message.content));
      if (index < 0) return forward();
      const message = messages[index];
      messages[index] = { ...message, content: [...message.content,
        { type: 'text', text: `<system-reminder>\n${archive}\n</system-reminder>` }] };
      return send({ ...projected, messages, purpose: 'fish-archive' });
    }
    const profile = state?.turn?.profile;
    if (!profile) return forward();
    // DSH's loop request is frozen. Forward a separate provider-bound copy.
    const messages = roleplayMessages(request.messages, profile, {
      seed: `${request.sessionId}:${state.turn.id}`,
      inlineSystem: state.agent.session.requestContext?.()?.systemPromptUpdate === 'in-history',
    });
    return send({ ...projected, messages, purpose: 'fish-roleplay' });
  });
}
