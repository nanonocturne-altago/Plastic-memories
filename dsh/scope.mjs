// The current product has one user and one companion. These identifiers leave a
// place for future actors/worlds without implementing a group-chat engine.
export const realScope = Object.freeze({ mode: 'real' });
export const legacyScope = Object.freeze({ mode: 'legacy' });
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value);

export function normalizeScope(value = realScope, { allowLegacy = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['mode', 'worldId', 'timelineId', 'characterId'].includes(key))) throw new Error('记忆模式格式无效');
  if (value.mode === 'real' || (allowLegacy && value.mode === 'legacy')) {
    if (value.worldId !== undefined || value.timelineId !== undefined || value.characterId !== undefined) throw new Error('现实／待归类模式不能指定剧情角色');
    return { mode: value.mode };
  }
  if (value.mode !== 'roleplay') throw new Error('请选择现实或角色扮演模式');
  const worldId = value.worldId ?? 'default', timelineId = value.timelineId ?? 'main';
  if (!identifier(worldId) || !identifier(timelineId)) throw new Error('世界和剧情线 ID 需要 1–48 个字母、数字、下划线或连字符');
  if (value.characterId !== undefined && !identifier(value.characterId)) throw new Error('角色 ID 格式无效');
  return { mode: 'roleplay', worldId, timelineId, ...(value.characterId ? { characterId: value.characterId } : {}) };
}

export const scopeKey = value => {
  const scope = normalizeScope(value, { allowLegacy: true });
  return scope.mode === 'roleplay' ? `rp:${scope.worldId}:${scope.timelineId}${scope.characterId ? ':' + scope.characterId : ''}` : scope.mode;
};
export const scopeLabel = value => value.mode === 'roleplay' ? `角色扮演 · ${value.worldId} / ${value.timelineId}`
  : value.mode === 'legacy' ? '旧记忆 · 待归类' : '现实 · 线上对话';

export function scopeCommand(text) {
  const first = text.trim().split('\n')[0].trim();
  if (/^(?:\/real|【现实】)$/u.test(first)) return realScope;
  const match = /^\/rp(?:\s+([a-zA-Z0-9_-]{1,48}))?(?:\s+([a-zA-Z0-9_-]{1,48}))?$/u.exec(first);
  if (match) return normalizeScope({ mode: 'roleplay', worldId: match[1] ?? 'default', timelineId: match[2] ?? 'main' });
  if (first === '【角色扮演】') return normalizeScope({ mode: 'roleplay' });
  return null;
}

export function scopePrompt(scope, { allowRoleplay = true } = {}) {
  const switchHint = allowRoleplay ? '用户可用首行 /real 或 /rp 世界ID 剧情线ID 切换模式。' : '';
  return `【记忆模式】${scopeLabel(scope)}\n${scope.mode === 'real'
    ? '现实事实只以用户明确陈述为准；共同经历指线上对话中的互动，不把虚构动作当成现实经历。'
    : '以下记忆仅属于当前虚构世界和剧情线，不构成用户的现实身份、偏好或现实经历。'}\n用户是与你聊天的人，搭子是你。用户问“我做了什么”是问用户的动作，问“你做了什么”是问搭子的动作。回应双方分工时优先使用“用户”和“搭子”或已知的角色名字分别说明。依据发言方核对动作，未确认的提议和待定细节保持原状态。${switchHint}`;
}
