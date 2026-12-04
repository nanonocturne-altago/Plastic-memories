// Build 81 retrieval semantics. These helpers never run on user lexicon data.
import { userAssertions, workTitles } from '../../evidence-language.mjs';
import { projectProperty } from './language.mjs';

export function rewritePublishingQuery(query) {
  return query.replace(/封面(?:上)?(?:该|要|应该)?(?:写|印|用)(?:谁的名字|哪个名字)/gu, '封面署名是什么')
    .replaceAll('封面落款', '封面署名').replaceAll('用的那个盒子', '盒子');
}

export const otherPublication = text => text.includes('其他刊物');
export const publishingStep = anchor => anchor.replace(/(?:寄出|寄送|邮寄)(?:样本|样品|样书)/u, '寄样');
export const publishingAttribute = text => text.replace(/(?:封面)?落款|封面署名/gu, '署名');
export function publishingTopics(query) {
  const titles = [...query.matchAll(/《[^》]+》/gu)].map(m => m[0]);
  if (titles.length === 1 && /首印(?:量|册数|数|数量)?(?:是|有)?多少(?:册|本)?/u.test(query) &&
      !/原来|以前|当初|增加|改到|从|分别|另外|以及|还有|[、；;]/u.test(query)) return [titles[0] + '首印量'];
  if (titles.length > 1 && /署名|落款/u.test(query) &&
      titles.every(title => query.includes(title + '现名')) &&
      !/原名|旧名|曾用|由来/u.test(query)) return [...new Set(titles)].slice(0,4).map(title => title + '署名');
  if (titles.length === 1 && /^(?:请问)?《[^》]+》的?(?:以前|之前|当初|原先)(?:打算|准备|计划)?用(?:什么|哪个)(?:封面)?(?:署名|落款)[？?，,。 ]*(?:(?:现在|目前)(?:还在用|还用)吗[？?。 ]*)?$/u.test(query.trim())) return [titles[0] + '的署名'];
}

export function printRunWitness(topic, row, proof) {
  const asked = projectProperty(topic);
  if (asked?.attribute !== '首印量') return;
  const property = projectProperty(row.text);
  if (property?.title !== asked.title || property.attribute !== asked.attribute) return;
  const count = /(?:改为|改成|调整为|定为|为|是)([零〇一二两三四五六七八九十百千万\d]+[册本])/gu;
  const affirmed = (text, match) => {
    const before = text.slice(0, match.index).split(/[，,。；;]/u).at(-1);
    const tail = text.slice(match.index + match[0].length);
    return !/原先|原定|此前|曾经|曾用|旧(?:的|方案|计划|数)|原计划|当初|曾$/u.test(before)
      && !/^[，,。；;]?\s*(?:现|现在|已|已经|随后|后来)?(?:作废|取消|撤回|弃用|失效)/u.test(tail);
  };
  const values = [...row.text.matchAll(count)];
  if (values.length !== 1 || !affirmed(row.text, values[0]) || /待定|未定|尚未|暂缓|可能|如果|拟定|考虑|并非|不(?:是|改|定|为)|没有(?:定|改)|计划取消/u.test(row.text)) return;
  for (const source of proof.filter(e => e.status === 'verified' && e.speaker === 'user')) {
    for (const line of userAssertions([source])) {
      if (projectProperty(line)?.title !== asked.title || projectProperty(line)?.attribute !== asked.attribute) continue;
      const evidence = [...line.matchAll(count)];
      if (evidence.length === 1 && evidence[0][1] === values[0][1] &&
          affirmed(line, evidence[0])) {
        const subject = '《' + asked.title + '》的首印量';
        return { subject, text: subject + '为' + values[0][1] + '。', clause: evidence[0][0], source };
      }
    }
  }
}

// Older facts sometimes refer to “该书”. Resolve only an explicit publication
// identifier with a unique, independently attested title in the current scope.
export function legacyProjectTitle(row, store, scope) {
  if (workTitles(row.text).length || !/^(?:该书|该刊|本书|本刊)(?:的)?装订暗号/u.test(row.text)) return;
  const identifier = text => {
    const clause = text.split(/[，,。；;！？?]/u).find(part => part.includes('装订暗号'));
    if (!clause || /原先|原定|以前|旧|取消|作废|撤回|停用|不再|可能|如果|并非|不是/u.test(clause)) return;
    return /装订暗号(?:是|为)\s*[「“"]?([\p{L}\p{N}_-]{3,48})(?=[」”"（(]|$)/u.exec(clause)?.[1];
  };
  const value = identifier(row.text);
  if (!value) return;
  const refs = store.namedReferences(value, scope);
  if (refs.length > 32) return;
  const titles = new Set();
  let attested = false;
  for (const ref of refs) {
    if (identifier(ref.text) !== value) continue;
    const names = workTitles(ref.text);
    for (const title of names) titles.add(title);
    if (names.length !== 1) continue;
    const proof = store.evidence({ key: ref.key, revision: ref.revision, scope });
    attested ||= userAssertions(proof.filter(e => e.speaker === 'user' && e.status === 'verified')).some(line =>
      workTitles(line).length === 1 && workTitles(line)[0] === names[0] && identifier(line) === value);
  }
  return attested && titles.size === 1 ? [...titles][0] : undefined;
}
