import { workTitles } from '../../evidence-language.mjs';

// Build 81 aliases for named claims, host queries and single-valued facts.
export const namedAttributes = /(?:封面)?(?:署名|落款)|(?:展场)?地点|封签词|暗号|盒名|盒子(?:的)?名(?:字|称)?|笔名|编号|开幕时间|封面颜色/gu;
export const attributeName = name => name.replace(/^封面(?=署名|落款)|^展场/u, '').replace(/落款/u, '署名').replace(/^盒子.*$/u, '盒名');
export const legacyPersonalQuestion = query => /盒名|封签词|署名|落款|暗号/u.test(query);
export const legacyShortAnswer = query => /(?:只答|只说|只写)(?:(?:当前|现行|确定)(?:的)?)?(?:署名|落款)(?=[。，,？?！!\s]|$)/u.test(query) ||
  /^(?:请问)?《[^》]+》的?(?:现行|现在的|目前的)?(?:封面)?(?:署名|落款)(?:究竟|到底)?是什么[？?。\s]*$/u.test(query);
export const draftPageTitle = text => /^《([^《》\n]{1,80})》的?刊物认识页$/u.exec(text)?.[1];

// legacy-fact-slot-compat: preserve the exact title/attribute pair and property order for existing tombstones.
// Identify single-valued properties of one named work. Qualifiers (edition,
// contributor, cover side) are significant: unknown shapes keep their own key.
export function projectProperty(text) {
  const titles = workTitles(text);
  if (titles.length !== 1) return null;
  const title = titles[0];
  const afterTitle = text.slice(text.indexOf('《' + title + '》') + title.length + 2)
    .replace(/^(的?封面)(?:暂时|暂|先)?(?:用|采用)[「“『"][^」”』"。！？]{1,40}[」”』"](?:作|为|作为)?署名/u, '$1署名')
    .replace(/^(?:这条)?剧情线中[，,]\s*(通行暗号)/u, '$1');
  const match = /^(?:的|目前的|原定的?|定的|现在的|最终的|最新的|以前的|之前的|的原定|封面原定)*((?:封面)?(?:署名|落款)|首印(?:数量|册数|印量|数|量)?|展场地点|开幕时间|封面颜色|封签词|装订暗号|通行暗号)/u.exec(afterTitle);
  if (!match || /(?:[主副]编|作者|译者|插画|绘者|摄影|联合|个人|设计师|简体|繁体|英文|中文版|电子版|精装|平装|初版|再版|第.{1,4}[卷辑版]|封底|扉页)/u.test(text.replaceAll('《' + title + '》',''))) return null;
  const attribute = match[1].replace(/^(?:封面)?(?:署名|落款)$/u,'署名').replace(/^首印.*$/u,'首印量');
  if (attribute === '首印量' && !/^的?(?:目前的|现在的|最后定的)?首印(?:数量|册数|印量|数|量|(?:改为|改成|从|定为|为|是|[零〇一二两三四五六七八九十百千万\d]))/u.test(afterTitle)) return null;
  const attrs = [...text.replaceAll('《' + title + '》','').matchAll(/(?:封面)?(?:署名|落款)|首印|展场地点|开幕时间|封面颜色|封签词|装订暗号|通行暗号/gu)]
    .map(m => m[0].replace(/^(?:封面)?(?:署名|落款)$/u,'署名').replace(/^首印$/u,'首印量'));
  if (attrs.some(name => name !== attribute)) return null;
  // A second assertion may be an independent property. Do not collapse a
  // composite fact; continuations describing this property's old/new value are OK.
  const clauses = afterTitle.split(/[。！？；;，,]/u).map(x=>x.trim()).filter(Boolean);
  if (clauses.slice(1).some(c => /(?:装订|打样|寄样|发货|排练|定价|单价|进度|库存|交付|出版|发行)/u.test(c))) return null;
  if (clauses.slice(1).some(c => !/^(?:《|(?:目前|现在|仍|暂|尚|还|旧|原|新|已|之前|此前|后|现|改|撤|作废|待定|未定|封面署名|署名|首印))/u.test(c))) return null;
  return { title, attribute };
}

// The v3 reconciliation uses the original value and withdrawal grammar.
export function priorValues(text) {
  return [...text.matchAll(/[「“]([^」”]+)[」”]|([零〇一二两三四五六七八九十百千万\d]+[册本])/gu)].map(m => m[1] || m[2]);
}

export function withdrawsValue(line, title, prior) {
  return line.split(/[，,。；;]/u).some(clause => {
    const at = clause.indexOf(prior);
    if (at < 0 || (at > 0 && /[零〇一二两三四五六七八九十百千万\d]/u.test(prior[0]) &&
        /[零〇一二两三四五六七八九十百千万\d]/u.test(clause[at-1]))) return false;
    if (/(?:没有|尚未|不再|并未|并非|未曾|不应|不要)(?:被|将)?撤回|重新启用|恢复使用|改回/u.test(line)) return false;
    return /(?:撤回|弃用|取消)(?:了|原定|旧的?|的|封面|署名|落款|「|“)*$/u.test(clause.slice(0,at).replaceAll('《' + title + '》',''))
      || /^[」”]?(?:已|已经)?(?:撤回|作废|取消|弃用)/u.test(clause.slice(at + prior.length));
  });
}
