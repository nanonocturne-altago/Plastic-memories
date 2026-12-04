import { publishingPack } from '../dsh/domain-packs.mjs';

export function normalizeDecisionQuery(query, publishingCompat) {
  const text = publishingPack(publishingCompat)?.rewritePublishingQuery(query) ?? query;
  return text.replace(/(?:已经?|现在)?(?:确定|定下(?:来)?|定好|敲定|定)(?:了[吗没]|了吗|没有)/gu, '是什么');
}
