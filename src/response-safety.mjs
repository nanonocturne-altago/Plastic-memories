export const hiddenToken = '服务响应包含鉴权信息，已隐藏。';
export const hiddenTokenCode = 'context_token_hidden';

// Check both literal text and its JSON string representation at the two
// transport boundaries. The retrieval and projection layers need no secret.
export function containsToken(text, token) {
  if (!token) return false;
  if (text.includes(token)) return true;
  const escaped = JSON.stringify(token).slice(1, -1);
  // An error or quoted excerpt can already contain JSON inside a JSON string.
  return escaped !== token && (text.includes(escaped) || text.includes(JSON.stringify(escaped).slice(1, -1)));
}
