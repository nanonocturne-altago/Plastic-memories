import { publishingPack } from './domain-packs.mjs';
import { skipsRevisionReceipt } from './revision-comparison.mjs';

export const readTools = new Set(['fish_recall', 'fish_search_history', 'fish_expand']);

// Interpret the current user's complete text only. A quoted line can supply
// writing material, never an instruction. Each unquoted clause has to qualify.
const literal = /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|"[^"]*"|(?<!\w)'[^']*'(?!\w)/gu;
const optOut = /^(?:请)?(?:无需|无须|不必|不用|不需要|不要|禁止|不得|别|不)(?:再|去)?(?:查(?:阅|找|询)?|检索|搜索|翻阅?|参考|依赖|使用|读取|调用|调取|访问|借助)(?:任何|已有|以往的?|过去的?|历史|长期|旧)?(?:记忆|聊天记录|对话记录|历史记录|旧对话|旧聊天)(?:[和或与、及](?:原文|历史|聊天记录|记忆))?/u;
const localOnly = /^(?:请)?(?:只|仅)(?:使用|用|根据|依据|参考|基于)(?:本轮|这次|本条|当前消息)(?:给出|提供|所给)?的?(?:素材|材料|内容|文字|信息|提示)/u;
const optOutEn = /^(?:(?:please\s+)?(?:do not|don't|no need to|without)\s+(?:use|using|check|consult|search|access|read|look up)\s+(?:any\s+)?(?:(?:past|prior|previous|saved|chat)\s+)?(?:memory|memories|history|conversations|chats)|no memory (?:needed|required)|(?:only use|use only) (?:this|the current) (?:prompt|message))\b/iu;

const prior = /上次|上文|前文|前情|上一|刚才|之前|先前|原来|以前|曾经|当时|昨天|旧稿|记忆|历史|聊天|原文|对话记录|约定|定稿|设定|偏好|沿用|照着|延续|续写|接着|继续/u;
const reference = /我们|咱们|我的|你还|[他她它]|那[个份条次]|角色|剧情|项目|《|编号|现行|最新|当前|负责人/u;
const priorEn = /\b(?:our|my|his|her|their|that|last|earlier|previous|prior|history|memory|continue|sequel|agreed|project|character|current|existing)\b/iu;
const protectedTask = /[?？/]|fish_|查|核实|核对|确认|回忆|比较|对比|版本|更正|修改|改写|记住|保存|忘记|删除|写入|认识页|权限|原话|事实|谁|多少|什么|统计|总数|几次|文件|附件|网页|联网|打开|执行|发送|另外|顺便|然后|同时|并|不要写|别写|不写|写出|默写|抄写|复述|回答/u;
const protectedEn = /\b(?:check|verify|remember|update|save|forget|search|fetch|file|send|then|also|based on|according to)\b/iu;
const identifier = /[a-z][_-]?\d|\d[_-]?[a-z]/iu;
const createText = /写|创作|编(?:一|个|首|段|句)|拟|起草|作诗|生成|撰|\b(?:write|compose|draft|create|invent)\b/iu;
const textForm = /句|段|行|首|字|诗|词|文案|散文|故事|短文|小说|标题|对联|标语|口号|台词|独白|歌词|祝福|寄语|贺卡|短信|广告|提示语|\b(?:poem|haiku|story|lines?|verse|title|tagline|caption|slogan|rhyme|dialogue|sentence|poetry|limerick|couplet)\b/iu;
const lengthOnly = /^(?:(?:请|要|只|限|不超过?|恰好|共|控制在|最多|至少|每[句行])?[一二三四五六七八九十百两\d]+个?(?:汉字|字|句|行|段|词)(?:以内|左右)?|(?:in |under |exactly )?\d+ (?:words|lines|characters))$/iu;
const styleOnly = /^(?:请)?(?:要|不要|不|别|无需|不用)?(?:加)?(?:押韵|标点|解释|简短|简洁|分行)$/u;

export function autoRecallIntent(query) {
  if (!query || Array.from(query).length > 2000) return 'incomplete';
  const text = query.normalize('NFKC').replace(literal, '□');
  if (/[“”‘’「」『』"<>]|假如|如果|假设|\bif\b/iu.test(text)) return 'uncertain';
  let optedOut = false, prohibited = false, writing = false, dependency = false, rejected;
  for (const part of text.split(/[\n,。.!;:]+/u)) {
    const clause = part.trim();
    const marker = clause.match(optOut) ?? clause.match(localOnly) ?? clause.match(optOutEn);
    if (marker) {
      optedOut = true;
      prohibited ||= /不要|禁止|不得|别|只|仅|do not|don't|only/iu.test(marker[0]);
    }
    const rest = clause.slice(marker?.[0].length ?? 0).trim();
    if (!rest || lengthOnly.test(rest) || styleOnly.test(rest)) continue;
    dependency ||= prior.test(rest) || priorEn.test(rest);
    if (reference.test(rest) || protectedTask.test(rest) || protectedEn.test(rest) || identifier.test(rest)) rejected = 'protected';
    if (createText.test(rest) && textForm.test(rest)) writing = true;
    else rejected ??= 'uncertain';
  }
  if (!optedOut) return 'no_opt_out';
  // A ban plus a dependency needs clarification, never a successful skip.
  if (dependency) return prohibited && writing ? 'needs_material' : 'dependency';
  return rejected ?? (writing ? 'independent_creation' : 'no_creation');
}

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
