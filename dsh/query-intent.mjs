import { publishingPack } from './domain-packs.mjs';
import { skipsRevisionReceipt } from './revision-comparison.mjs';

export const readTools = new Set(['fish_recall', 'fish_search_history', 'fish_expand']);
export const LOOKUP_COMPLETE_PROMPT = '当前绑定记忆池的查找已结束。对于回忆问题，若当前对话也没有答案，最终回复只写「没有查到」。直接结束回答。不要用文件、工作区、终端、网络或其他记忆池补查私人记忆。已有依据的事项照常回答，用户另外提出的普通问题或操作照常处理。';
export function memoryUnavailable(turn) {
  return turn?.scopeReady === false && turn.lookupStatus === 'unavailable';
}
export function lookupToolClosed(turn, name) {
  if (turn?.currentDecisionOnly && (name === 'fish_search_history' || name === 'fish_expand')) return true;
  if (readTools.has(name)) return Boolean(turn?.lookupStatus);
  return (memoryUnavailable(turn) || turn?.lookupStatus === 'no_direct_match') && ['fish_remember', 'fish_forget'].includes(name);
}
// Personal recall has a source boundary even when the host also offers
// filesystem and web tools. Keep those tools for independent or mixed tasks.
export function standaloneMemoryQuestion(query) {
  const clauses = query.trim().split(/[，,。！？!?；;\n]+/u).map(text => text.trim()).filter(Boolean);
  const personal = /记忆|还记得|上次|咱们|我们|我的|约定|分工|昵称|项目约定|行程安排|当前负责人|认识页|《[^》]+》/u;
  const otherSource = /文件|目录|路径|文档|仓库|附件|磁盘|终端|网页|网站|联网|上网|官网|公开资料|浏览器|搜索引擎|课文|教科书|论文|法条|典籍|https?:\/\/|[A-Za-z]:\\/iu;
  if (otherSource.test(query)) return false;
  // An explicit chat-history lookup stays inside the paired memory tools even
  // when the question omits personal pronouns (e.g. “翻一下原文，留字是哪四个字？”).
  const lookupOriginal = /(?:聊天|对话|会话|历史)(?:里的?|中的?|的)?(?:原文|原话|原句)|^(?:请(?:你)?|帮我)?(?:翻|查|找|读)(?:一下|下|一翻|一查)?(?:当时的?|以前的?)?原(?:文|话|句)(?=[，,。！？!?\s]|$)/u;
  const independentTask = /(?:另外|并且|同时|顺便|然后|再帮我|并请|并帮我).{0,12}(?:写|生成|创作|绘制|制作|修改|发给|运行|打开)|(?:写一|生成|创建|改写|画一|译成|翻译成|发给|算一)/u;
  if (lookupOriginal.test(query) && /[？?]|哪|什么|是否|能否|有没有|能判断/u.test(query) && !independentTask.test(query)) return true;
  if (!personal.test(query) && !publishingPack()?.legacyPersonalQuestion(query)) return false;
  return clauses.every(clause => /什么|哪个|哪位|谁|叫啥|是啥|定了[吗没]|定下来了吗|还用吗|还在用吗/u.test(clause)
    || /^(?:请)?(?:只答|只说|按最新决定回答|根据当前记忆|不知道就说|不确定的别猜|(?:梳理|回顾|整理|串联|总结)(?:这些|这两项|上述|《))/u.test(clause))
    && !/顺便|另外|并且|然后|同时请|再帮|写一|生成|创建|修改|查天气|运行|执行|发送|发给|算一/u.test(query);
}
export function asksForShortDecision(query) {
  return /(?:只答|只说|只写)(?:(?:当前|现行|确定)(?:的)?)?(?:答案|结果)(?=[。，,？?！!\s]|$)/u.test(query)
    || Boolean(publishingPack()?.legacyShortAnswer(query));
}

// A request for the contents of an approved page has one authorized source.
// A separate explicit request to open a file uses the host's normal workflow.
export function asksForPage(query) {
  if (!/认识页|项目页|审核页/u.test(query) || /(?:新建|删除|修改|编辑|保存|授权|撤权|起草|生成).{0,12}(?:认识页|项目页|审核页)/u.test(query)) return false;
  const clauses = query.split(/[。；;，,！？!?\n]/u);
  return !clauses.some(clause => !/不要|请勿|别|无需|不用|禁止/u.test(clause) &&
    /(?:打开|读取|查看|搜索|查找|比对|比较|编辑|写入|运行).{0,45}(?:文件|附件|目录|路径|脚本|命令|网页|网站|README|\.[a-z0-9]{1,8}\b)/iu.test(clause));
}

// Classify the user's own question once. Tool reformulations and role cards
// do not decide whether the conversation displays a version receipt.
export function asksAboutRevision(query) {
  // An extra paragraph would change a requested single value or machine-readable reply.
  if (skipsRevisionReceipt(query)) return false;
  const omitted = /(?:不用|不必|无需|不要|别|省略|跳过|不想|不问|先不).{0,8}(?:旧版|版本|修订|更正|新旧)/u;
  const revisionQuestions = [
    /(?:是否|有没有|有无|可曾|是不是).{0,6}(?:修订|更正)|(?:更正|修订)(?:过吗|了吗|了没|前)/u,
    /(?:以前|原先|读到|读过|读取|看到).{0,8}(?:那一版|哪一?版|哪个版本|版本)|版本记录/u,
    /(?:新旧|两个|两次)(?:修订|说法)|旧版(?:正文|内容|保存|还在|在哪|写了|怎么写)|(?:保存|保留|对比|比较|查看).{0,6}(?:旧版|两版)/u,
    /\b(?:revision history|previous revision|earlier revision|which revision|old version of (?:this|the) memory)\b/iu,
  ];
  return query.split(/[，,。！？!?；;\n]/u).some(clause =>
    !omitted.test(clause) && revisionQuestions.some(pattern => pattern.test(clause)));
}
