import { createHash } from 'node:crypto';
import { extractFacts, generatePageDraft, verifyCandidate } from './extract.mjs';
import { reviewWrites } from './write-review.mjs';
import { scopeKey } from './scope.mjs';

export function createBackgroundTasks({ ctx, config, bindings, lifetime, instanceId, post, recordFault, publishStatus }) {
  function pageRoutes(pool) {
    const routes=[];
    for (const state of bindings.values()) {
      if (state.pool!==pool || state.binding!=='ready') continue;
      for (const route of [state.agent.model?.current?.(),config.extractionRoute]) {
        if (route?.provider && route?.model) routes.push({provider:route.provider,model:route.model,scope:state.scope});
      }
    }
    return routes;
  }
  async function draftPage(task,pool) {
    const args={jobId:task.id,instanceId};
    const matches=()=>pageRoutes(pool).some(r=>scopeKey(r.scope)===scopeKey(task.scope)
      && r.provider===task.route.provider && r.model===task.route.model);
    try {
      if(!matches()) throw Error('route offline');
      const input=await post('project-page',{...args,action:'workerInput'},2000,undefined,pool,task.scope);
      if(!matches())throw Error('route changed');
      const output=await generatePageDraft(ctx.llm,task.route,input,AbortSignal.any([lifetime.signal,AbortSignal.timeout(60000)]));
      await post('project-page',{...args,action:'workerResult',output},2000,undefined,pool,task.scope);
    } catch {
      await post('project-page',{...args,action:'workerResult',failed:true},2000,undefined,pool,task.scope).catch(()=>{});
    }
  }

  function extractLater(state, turn, eventAt) {
    if (turn.pageReceipt || turn.scopeReady === false || !/[\p{L}\p{N}]/u.test(turn.user)) return;
    const route = config.extractionRoute || state.agent.model.current();
    if (!route) {
      recordFault(state, 'extraction', 'extraction-route');
      return;
    }
    if (turn.userTruncated) {
      recordFault(state, 'extraction', 'extraction-source-truncated');
      return;
    }
    const user = turn.user, assistant = turn.assistantTruncated ? '' : turn.assistant;
    const scope = turn.scope;
    const sessionId = state.agent.id;
    const turnId = String(turn.id);
    let errorStage = 'extraction-model';
    state.extractionQueue = state.extractionQueue.then(async () => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]);
      state.extraction = 'starting';
      publishStatus();
      const candidates = await extractFacts(ctx.llm, route, { user, assistant, scope, turnId }, turn.known, signal);
      const facts = await reviewWrites(ctx.llm, route, scope, { user, assistant }, candidates, signal, scope.mode === 'roleplay', true);
      errorStage = 'extraction-write';
      let writeError;
      const pending = [];
      for (const fact of facts) {
        const requestId = createHash('sha256').update(JSON.stringify(['extract', sessionId, turnId, scope, fact.key])).digest('hex');
        try {
          const receipt = await state.post('remember', { ...fact, sources: { user, assistant }, requestId, sessionId, turnId, eventAt, origin: 'dsh-extracted' }, 2000, undefined, scope);
          if (receipt.canAutoReview && receipt.pendingObjectReview) pending.push({ fact, id: receipt.pendingObjectReview });
        } catch (error) {
          lifetime.signal.throwIfAborted();
          writeError ??= error;
        }
      }
      if (writeError) throw writeError;
      errorStage = 'extraction-review';
      for (const { fact, id } of pending) {
        if (!await verifyCandidate(ctx.llm, route, scope, { user, assistant }, fact, signal)) continue;
        try {
          await state.post('auto-review', { id }, 2000, signal, scope);
        } catch (error) {
          if (error.status !== 404 && error.status !== 409) throw error;
        }
      }
      state.extraction = 'ready';
      publishStatus();
    }).catch(() => {
      if (!lifetime.signal.aborted) {
        recordFault(state, 'extraction', errorStage);
        ctx.logger.warn('[fish-memory] 本轮事实提取未完成');
      }
    });
  }

  function queueArchive(state, path, body, scope) {
    state.archiveQueue = state.archiveQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await state.post(path, body, 5000, undefined, scope); }
        catch (error) {
          if (attempt >= 2 || lifetime.signal.aborted || (error.status && error.status < 500 && error.status !== 409)) throw error;
          await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    }).catch(() => ctx.logger.warn('[fish-memory] 会话归档写入未获确认'));
  }

  return { pageRoutes, draftPage, extractLater, queueArchive };
}
