import { publishingPack } from './domain-packs.mjs';

// Bare names require an explicit command boundary. The title itself stays literal.
export function draftPageTitle(query) {
  const text = query.trim();
  const prefix = /^(?:请帮我|请你|帮我|请)?(?:整理|起草)(?:一下)?\s*/u;
  if (!prefix.test(text)) return;
  const rest = text.replace(prefix, '').replace(/[。！! ]+$/u, '');
  const wrapped = /^《([^《》\n]{1,80})》的?(?:项目|主题)?认识页$/u.exec(rest);
  return wrapped?.[1] ?? publishingPack()?.draftPageTitle(rest)
    ?? /^([\p{L}\p{N} +_.·-]{1,80}?)的(?:主题|项目)?认识页$/u.exec(rest)?.[1].trim();
}

export function requestedPageTitle(query) {
  return /^(?:请帮我|请你|帮我|请)?(?:查看|看看|阅读|回顾|总结|梳理|整理)?(?:一下)?\s*([\p{L}\p{N} +_.·-]{1,80}?)的(?:认识页|项目页|进展)[？?。！! ]*$/u.exec(query.trim())?.[1].trim();
}
