const status = (state, detail) => ({ state, detail });
const off = status('off', '功能未启用或尚未配置。');
const reportLifetime = 25000;
const loadingModel = body => body?.error?.type === 'unavailable_error'
  && /loading model|model is loading/i.test(body.error.message || '');

async function modelHealth(url, key, model, dimensions, lastResult) {
  if (!url) return off;
  const name = model.split(/[/\\]/).at(-1);
  try {
    const options = {
      headers: key ? { authorization: 'Bearer ' + key } : {},
      redirect: 'error', signal: AbortSignal.timeout(1800),
    };
    const response = await fetch(url + '/models', options);
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return status('fault', '模型服务拒绝访问，请检查 API Key。');
    }
    if (!response.ok && response.status !== 503) {
      await response.body?.cancel();
      if (response.status === 404 && lastResult === true) return status('ready', `${name} 最近一次请求成功。`);
      return status('fault', `模型服务返回 HTTP ${response.status}。`);
    }
    const body = await response.json();
    if (response.status === 503 && loadingModel(body)) {
      return status('starting', `${name} 正在加载。`);
    }
    if (!response.ok) return status('fault', `模型服务返回 HTTP ${response.status}。`);
    const selected = Array.isArray(body.data) && body.data.find(entry => entry?.id === model);
    if (!selected) return status('fault', `模型服务中找不到 ${name}。`);
    const state = selected.status?.value;
    if (selected.status?.failed || ['unloaded', 'incomplete'].includes(state)) {
      return status('fault', `${name} 尚未载入或载入失败。`);
    }
    if (['loading', 'downloading'].includes(state)) return status('starting', `${name} 正在准备。`);
    if (selected.meta === null && !state) {
      const ready = await fetch(url + '/health', options);
      if (ready.status === 503) {
        return loadingModel(await ready.json().catch(() => null))
          ? status('starting', `${name} 正在加载。`) : status('fault', '模型服务暂不可用。');
      }
      await ready.body?.cancel();
    }
    if (dimensions && Number.isInteger(selected.meta?.n_embd) && selected.meta.n_embd !== dimensions && lastResult !== true) {
      return status('fault', `模型报告 ${selected.meta.n_embd} 维，服务配置为 ${dimensions} 维。`);
    }
    if (lastResult === false) return status('fault', `${name} 最近一次请求失败。`);
    return status('ready', `${name} 可用。`);
  } catch {
    return status('fault', '模型服务连接失败、超时或返回无效数据。');
  }
}

export function summarizeDSH(entries, extractionEnabled) {
  const total = entries.length;
  const online = entries.filter(entry => entry.online).length;
  const lastHeartbeatAt = entries.reduce((latest, entry) =>
    entry.lastHeartbeatAt && (!latest || entry.lastHeartbeatAt > latest) ? entry.lastHeartbeatAt : latest, null);
  let state = 'off', detail = '尚未绑定会话。';
  if (total) {
    const count = `在线 ${online}/${total}。`;
    if (entries.some(entry => entry.state === 'fault')) {
      state = 'fault';
      detail = count + ' 有会话绑定或召回出错。';
    } else if (!online) {
      state = 'idle';
      detail = count + (entries.some(entry => entry.state === 'expired') ? ' 已有心跳过期。' : ' 等待会话打开。');
    } else {
      state = online === total ? 'ready' : 'partial';
      detail = count;
    }
  }
  const sessions = { ...status(state, detail), online, total, lastHeartbeatAt, entries };
  const extractionStates = entries.filter(entry => entry.online).map(entry => entry.extraction);
  const extracting = extractionStates.filter(value => value !== 'off');
  let extraction = extractionEnabled === false
    ? status('off', '自动事实提取已关闭，当前配置为手动记忆。')
    : status('off', total ? '在线会话未启用自动事实提取。' : '尚未绑定会话。');
  if (extractionEnabled !== false && (extracting.length || (extractionEnabled && online < total))) {
    if (extracting.includes('fault')) extraction = status('fault', '有在线会话最近一次事实提取失败。');
    else if (!online) extraction = status('idle', '会话闲置，等待新对话。');
    else if (online < total) extraction = status('partial', `在线 ${online}/${total}，有会话尚未报告提取状态。`);
    else if (extracting.includes('starting')) extraction = status('starting', '正在执行事实提取。');
    else if (extracting.includes('pending')) extraction = status('starting', '等待已绑定的 DSH 会话完成首轮新对话。');
    else extraction = status('ready', '已启用提取的在线会话最近一次处理成功。');
  }
  return { sessions, extraction };
}

export function createHealthOverview(config, index, now = Date.now) {
  const clients = new Map();
  const lastSeen = new Map();
  let lastRerank;

  function discardExpired(now) {
    for (const [id, client] of clients) {
      if (now - client.at >= reportLifetime) clients.delete(id);
    }
  }

  function sessionEntries(sessionIds) {
    const time = now();
    discardExpired(time);
    const selected = sessionIds === undefined ? null : new Set(sessionIds);
    const active = new Map();
    for (const { sessions, at } of clients.values()) {
      for (const session of sessions) {
        if (selected && !selected.has(session.id)) continue;
        if (!active.has(session.id) || active.get(session.id).at <= at) active.set(session.id, { ...session, at });
      }
    }
    return [...(selected ?? active.keys())].map(id => {
      const live = active.get(id), last = lastSeen.get(id);
      const stamp = live?.at ?? last?.at;
      const expired = last && !last.closed && time - last.at >= reportLifetime;
      return { id, pool: config.companion, online: Boolean(live),
        state: live?.binding ?? (expired ? 'expired' : 'idle'),
        ...(live?.binding === 'ready' && live.historyPermissions ? { historyPermissions: live.historyPermissions } : {}),
        extraction: live?.extraction ?? null, lastHeartbeatAt: stamp === undefined ? null : new Date(stamp).toISOString(),
        lastError: last?.error ?? null, lastChatInterruption: last?.chat ?? null };
    });
  }

  async function storageHealth() {
    if (!config.qdrantUrl) return status('ready', '记忆服务和 SQLite 可用。');
    try {
      await index.checkQdrant();
      return status('ready', '记忆服务和专用 Qdrant 可用。');
    } catch (error) {
      if (error.status === 404 && index.status().state === 'starting') {
        return status('starting', '专用 Qdrant 集合正在初始化。');
      }
      return status('fault', '专用 Qdrant 无法访问、认证失败或集合异常。');
    }
  }

  return {
    storageHealth,
    sessionEntries,
    sessionHealth: (sessionIds, extractionEnabled) => summarizeDSH(sessionEntries(sessionIds), extractionEnabled),
    reportRerank: succeeded => { lastRerank = succeeded; },
    reportDSH(instanceId, sessions) {
      const time = now();
      discardExpired(time);
      const reported = new Set(sessions.map(session => session.id));
      for (const { id } of clients.get(instanceId)?.sessions ?? []) {
        const last = lastSeen.get(id);
        if (last?.instanceId === instanceId && !reported.has(id)) last.closed = true;
      }
      for (const session of sessions) {
        const previous = lastSeen.get(session.id);
        const fault = session.binding === 'fault' ? 'binding' : session.extraction === 'fault' ? 'extraction' : null;
        const fallback = fault && previous?.fault !== fault ? { stage: fault, at: new Date(time).toISOString() } : null;
        const errorReport = session.lastError ?? fallback;
        const error = errorReport && (!previous?.error || errorReport.at >= previous.error.at) ? errorReport : previous?.error ?? null;
        const incoming = session.lastChatInterruption;
        const chat = incoming && (!previous?.chat || incoming.at >= previous.chat.at) ? incoming : previous?.chat;
        lastSeen.delete(session.id);
        lastSeen.set(session.id, { at: time, instanceId, fault, error, chat });
      }
      while (lastSeen.size > 2048) lastSeen.delete(lastSeen.keys().next().value);
      if (sessions.length) clients.set(instanceId, { sessions, at: time });
      else clients.delete(instanceId);
    },
    async snapshot(sessionIds, extractionEnabled) {
      const [memory, embedding, reranking] = await Promise.all([
        storageHealth(),
        modelHealth(config.embedUrl, config.embedKey, config.embedModel, config.dimensions, index.lastEmbedding()),
        config.rerankAuth === 'host' && !config.chatApi
          ? status('fault', '宿主尚未提供官方对话 API 凭据，当前沿用基础召回。')
          : modelHealth(config.rerankUrl, config.rerankKey, config.rerankModel, undefined, lastRerank),
      ]);
      const profile = index.status?.().embedding;
      let embeddingStatus = embedding;
      if (profile?.configured && profile.observedDimensions && profile.observedDimensions !== config.dimensions) {
        embeddingStatus = status('fault', `实际输出 ${profile.observedDimensions} 维，运行配置为 ${config.dimensions} 维。请核对配置并重建向量索引。`);
      } else if (profile?.fingerprint?.state === 'changed') {
        embeddingStatus = status('warning', '同名嵌入模型的指纹已变化。旧向量索引已暂停，请核对模型后重启服务以重建。');
      } else if (profile?.rebuilding) {
        embeddingStatus = status(profile.indexed?.dimensions && profile.indexed.dimensions !== config.dimensions ? 'fault' : 'warning',
          '嵌入索引正在重建，完成后可完整召回旧记忆。');
      }
      return { memory, embedding: embeddingStatus, reranking, ...summarizeDSH(sessionEntries(sessionIds), extractionEnabled) };
    },
  };
}
