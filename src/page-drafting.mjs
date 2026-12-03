import { createHash } from 'node:crypto';
import { pageTitle, PageError } from './project-pages.mjs';
import { pageDraftPrompt, pageDraftInput } from '../dsh/extract.mjs';

const live = new WeakMap();
function runtime(store) {
  if (!live.has(store)) live.set(store, { workers: new Map(), jobs: new Map() });
  return live.get(store);
}
const routeId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const scopeEquals = (a, b) => ['mode', 'worldId', 'timelineId', 'characterId'].every((k) => a[k] === b[k]);
function routes(config, store, scope) {
  const result = [];
  const http = (provider, base, model, key) => {
    if (base && model)
      result.push({
        id: routeId(provider, base, model),
        label: provider + ' · ' + model + ' · ' + base,
        provider,
        model,
        base,
        key,
      });
  };
  http('整理 API', config.pageUrl, config.pageModel, config.pageKey);
  if (config.rerankProtocol === 'chat' && config.rerankAuth !== 'host')
    http('对话判别 API', config.rerankUrl, config.rerankModel, config.rerankKey);
  for (const [instance, w] of runtime(store).workers) {
    if (Date.now() - w.at > 30000) {
      runtime(store).workers.delete(instance);
      continue;
    }
    for (const route of w.routes.filter((r) => scopeEquals(r.scope, scope))) {
      const id = routeId('DSH', instance, route.provider, route.model);
      if (!result.some((r) => r.id === id))
        result.push({
          id,
          label: 'DSH · ' + route.provider + ' · ' + route.model + ' · ' + instance.slice(0, 8),
          provider: route.provider,
          model: route.model,
        });
    }
  }
  return result;
}
function prune(store) {
  for (const [id, w] of runtime(store).jobs) {
    if (Date.now() - w.job.started < 90000 && store.pages.active(w.job)) continue;
    store.pages.fail(w.job, '任务已超时或依据已改变，请重新起草。');
    runtime(store).jobs.delete(id);
  }
}
export function pageWorker(store, instance, offered) {
  const state = runtime(store);
  const routes = Array.isArray(offered)
    ? offered
        .slice(0, 128)
        .filter(
          (r) =>
            r?.scope &&
            ['real', 'roleplay'].includes(r.scope.mode) &&
            [r.model, r.provider].every((s) => typeof s === 'string' && s.trim() && s.length <= 180)
        )
    : [];
  state.workers.set(instance, { routes, at: Date.now() });
  prune(store);
  for (const w of state.jobs.values()) {
    const route = routes.find(
      (r) => routeId('DSH', instance, r.provider, r.model) === w.job.route && scopeEquals(r.scope, w.job.scope)
    );
    if (!route || w.owner) continue;
    w.owner = instance;
    return { id: w.job.id, scope: w.job.scope, route: { provider: route.provider, model: route.model } };
  }
}
async function generateHTTP(store, job, r) {
  try {
    if (!store.pages.active(job)) throw Error();
    const result = await fetch(r.base.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
      headers: { 'content-type': 'application/json', ...(r.key ? { authorization: 'Bearer ' + r.key } : {}) },
      body: JSON.stringify({
        model: r.model,
        temperature: 0,
        max_tokens: 1800,
        messages: [
          { role: 'system', content: pageDraftPrompt },
          { role: 'user', content: JSON.stringify(pageDraftInput(job)) },
        ],
      }),
    });
    if (!result.ok) throw Error();
    const reply = (await result.json()).choices?.[0];
    if (reply?.finish_reason !== 'stop') throw Error();
    store.pages.finish(job, JSON.parse(reply.message.content.replace(/^```(?:json)?\s*|\s*```$/gu, '')));
  } catch {
    store.pages.fail(job, '指定模型未完成起草，或起草期间来源已变更。原有草稿仍保留。');
  } finally {
    runtime(store).jobs.delete(job.id);
  }
}
export function pageAction(config, store, scope, input) {
  if (scope.mode === 'legacy') throw new PageError(400, '请先选定现实或剧情范围。');
  const { action } = input,
    pages = store.pages,
    state = runtime(store);
  prune(store);
  if (action === 'reviews') return { reviews: store.objectReviews(scope) };
  if (action === 'chatRead') return { pages: pages.recall(scope, String(input.query ?? '').slice(0, 2000)) };
  if (action === 'workerInput' || action === 'workerResult') {
    const w = state.jobs.get(input.jobId);
    if (!w || w.owner !== input.instanceId || !scopeEquals(w.job.scope, scope) || !pages.active(w.job))
      throw new PageError(409, '起草任务已失效。');
    if (action === 'workerInput') return pageDraftInput(w.job);
    try {
      if (input.failed) pages.fail(w.job, '所选 DSH 模型未完成起草，原有草稿仍保留。');
      else pages.finish(w.job, input.output);
    } catch (e) {
      pages.fail(w.job, '草稿内容或依据未通过校验。');
      throw e;
    } finally {
      state.jobs.delete(w.job.id);
    }
    return { ok: true };
  }
  const available = routes(config, store, scope),
    list = () => available.map(({ id, label }) => ({ id, label }));
  if (action === 'list') return { classifications: true, pages: pages.list(scope), routes: list(), reviews: store.objectReviews(scope) };
  const title = pageTitle(input.title);
  if (action === 'authorize' && input.policy === 'review' && !input.route)
    throw new PageError(400, '请选择实际起草模型。');
  if (action === 'authorize' && input.route && !available.some((r) => r.id === input.route))
    throw new PageError(409, '所选模型已离线。');
  if (action === 'generate' || action === 'chatGenerate') {
    if (action === 'chatGenerate') {
      const current = pages.view(scope, title);
      if (!['manual', 'review'].includes(current.policy) || !current.route)
        throw new PageError(403, '请在记忆库的认识页选择整理模型，保存起草授权，或手动索取一次草稿。');
      if (current.pending) throw new PageError(409, '这页已有起草任务。');
      input = { ...input, revision: current.revision, epoch: current.epoch, route: current.route };
    }
    const r = available.find((r) => r.id === input.route);
    if (!r) throw new PageError(409, '指定模型不可用，请重新选择。');
    const job = pages.begin(scope, title, input, r);
    state.jobs.set(job.id, { job, owner: r.base ? 'http' : null });
    if (r.base) void generateHTTP(store, job, r);
    if (action === 'chatGenerate') return { started: true, model: r.label };
  } else if (action !== 'view') pages.change(scope, title, input);
  return { ...pages.view(scope, title), routes: list() };
}
