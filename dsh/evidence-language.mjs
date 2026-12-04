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

export const workTitles = text => [...new Set([...String(text ?? '').matchAll(/《([^《》\n]{1,80})》/gu)].map(m => m[1]))];
