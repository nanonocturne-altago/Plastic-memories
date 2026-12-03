// Build 81 spellings used for write review and the host's bounded replies.
const namedAttribute = /(?:封面)?(?:署名|落款)|(?:展场)?地点|封签词|暗号|盒名|盒子(?:的)?名(?:字|称)?|笔名|编号|开幕时间|封面颜色/gu;
export const attributes = line => [...line.matchAll(namedAttribute)].map(m => ({
  name: m[0].replace(/^封面(?=署名|落款)|^展场/u, '').replace(/落款/u, '署名').replace(/^盒子.*$/u, '盒名'),
  tail: line.slice(m.index + m[0].length).split(/[，,；;。]/u)[0],
}));

export const legacyPersonalQuestion = query => /盒名|封签词|署名|落款/u.test(query);
export const legacyShortAnswer = query => /(?:只答|只说|只写)(?:(?:当前|现行|确定)(?:的)?)?(?:署名|落款)(?=[。，,？?！!\s]|$)/u.test(query) ||
  /^(?:请问)?《[^》]+》的?(?:现行|现在的|目前的)?(?:封面)?(?:署名|落款)(?:究竟|到底)?是什么[？?。\s]*$/u.test(query);
