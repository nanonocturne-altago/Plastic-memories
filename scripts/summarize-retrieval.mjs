import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const dir = resolve(process.env.FISH_MEMORY_EVAL_OUTPUT || '../coding_records/2026-11-19_fish-memory-retrieval-eval');
const variants = [
  ['baseline', '0.3.0 原召回（关闭重排）'], ['hybrid_off', '新版混合召回，关闭重排'],
  ['hybrid_rerank06b', '混合召回 + Qwen 0.6B（比较基线）'],
  ['hybrid_rerank8b', '混合召回 + Qwen 8B Q8_0'],
  ['keyword_rerank8b', '仅关键词 + Qwen 8B Q8_0'],
  ['keyword_deepseek', '仅关键词 + DeepSeek Flash 判别'],
  ['hybrid_deepseek', '混合召回 + DeepSeek Flash 判别'],
];
const read = name => readFile(join(dir, name), 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
const fixture = await read('frozen-fixture.json'), results = {};
for (const [id] of variants) { const data = await read(`${id}-results.json`); if (data) results[id] = data; }
const pct = n => n == null ? '—' : (n * 100).toFixed(1) + '%';
const rows = variants.map(([id, name]) => {
  const m = results[id]?.metrics;
  return m ? `| ${name} | ${pct(m.precision)} | ${pct(m.recall)} | ${m.exact}/96（${pct(m.exactRate)}） | ${m.noAnswerCorrect}/${m.noAnswerCount} | ${m.scopeLeaks} | ${Math.round(m.p50ComponentMs)} ms |`
    : `| ${name} | 待实测 | 待实测 | 待实测 | — | — | — |`;
});
const paired = {};
for (const [a, b] of [['hybrid_rerank06b', 'hybrid_rerank8b'], ['hybrid_off', 'hybrid_rerank8b'], ['keyword_deepseek', 'hybrid_deepseek']]) {
  if (!results[a] || !results[b]) continue;
  const other = new Map(results[b].results.map(row => [row.id, row]));
  const outcomes = { improved: 0, regressed: 0, bothExact: 0, bothWrong: 0 };
  for (const row of results[a].results) {
    const target = other.get(row.id); if (!target) throw new Error('Unpaired query');
    outcomes[!row.exact && target.exact ? 'improved' : row.exact && !target.exact ? 'regressed' : row.exact ? 'bothExact' : 'bothWrong']++;
  }
  paired[`${a} -> ${b}`] = outcomes;
}
const timings = await read('fresh-pipeline-timings.json');
let timingText = '8B 下载与校验尚未完成，完整路径延迟尚待实测。';
if (timings) {
  timingText = ['| 策略 | 中位数 | 最大值（6 次） | 重排成功／回退 |', '| --- | ---: | ---: | ---: |',
    ...['hybrid_off', 'hybrid_deepseek', 'hybrid_rerank8b'].map(id => {
      const selected = timings.results.filter(r => r.variant === id), sorted = selected.map(r => r.durationMs).sort((a, b) => a - b);
      return `| ${variants.find(v => v[0] === id)[1]} | ${Math.round((sorted[2] + sorted[3]) / 2)} ms | ${Math.round(sorted.at(-1))} ms | ${selected.filter(r => r.reranked).length} / ${selected.filter(r => r.strategy === 'conservative_fallback').length} |`;
    })].join('\n');
}
let usage = { calls: 0, promptTokens: 0, completionTokens: 0 };
for (const name of await readdir(join(dir, 'cache'))) if (name.startsWith('deepseek-')) {
  const entry = JSON.parse(await readFile(join(dir, 'cache', name), 'utf8'));
  usage.calls++; usage.promptTokens += entry.response.usage?.prompt_tokens || 0; usage.completionTokens += entry.response.usage?.completion_tokens || 0;
}
const complete = variants.every(([id]) => results[id]) && Boolean(timings);
const artifact = await read('reranker-modelscope-artifact.json');
const rankArtifact = await read('reranker-rank-artifact.json');
const report = `# Plastic memories 0.3.1：召回对照

状态：${complete ? '全部预定策略及延迟测量已完成' : 'API 与关闭重排测试已完成，8B 测试进行中'}。版本 0.3.1 / Schema 3 / macOS build 43。

## 当前结果

同一批 76 条合成记忆、24 道校准题与 96 道留出题；表中质量指标只统计留出题。检索用真实 Qwen3-Embedding-8B（4096 维）及隔离临时 Qdrant；判别用真实模型调用。数据和参考标签由本轮助手编写，在评分前固定，未经用户或独立人员复核。

| 策略 | 查准率 | 查全率 | 完整集合匹配 | 空答案正确 | 范围串线 | 模型组件耗时中位数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join('\n')}

按本轮完整集合匹配指标，优先在 Plastic memories 试用“混合召回 + DeepSeek 判别”，同时保留无重排和本地 8B 的选择。8B 比 0.6B 有提升，但代价更高，不能把增参直接当成达到 90% 的保证。家庭 mem0 暂不迁移，先用真实对话和独立标签复核。

查准率是所选记忆中有多少属于参考集合；查全率是全部所需参考记忆找回多少。完整集合匹配要求所需记忆全部找到且没有额外记忆。返回的相关记忆和未完成约定全部计分，没有把约定从噪声统计中排除。空答案须返回空集合。

0.3.0 的严格集合匹配为 0%，主要因为无关约定常驻以及宽泛准入；这不表示它完全找不到记忆，其查全率仍有 90.4%。这是本轮前的 0.3.0 同库实现对照，不是重新测出的 0.2.0 封存版成绩。

## “Jev + 关键词能否达到 90%”

本次实际测试的是现有中文 FTS 双字词检索 + DeepSeek 判别，不能写成商业 Jev 或本地 Decider 的实测。其查准率 ${pct(results.keyword_deepseek?.metrics.precision)}、查全率 ${pct(results.keyword_deepseek?.metrics.recall)}、完整匹配 ${pct(results.keyword_deepseek?.metrics.exactRate)}。加入向量后，DeepSeek 路径完整匹配为 ${pct(results.hybrid_deepseek?.metrics.exactRate)}，查全率 ${pct(results.hybrid_deepseek?.metrics.recall)}。

仅关键词的候选集合在有答案题中找齐全部参考记忆的比例为 ${pct(results.keyword_deepseek?.metrics.candidateCompleteRate)}，混合候选为 ${pct(results.hybrid_deepseek?.metrics.candidateCompleteRate)}。例如“早饭”对应“早餐”、“入睡前的灯光”对应“关顶灯、留小夜灯”，原始词匹配会漏候选。判别模型无法选中没有进入候选池的记忆。

朋友的说法并未给出数据库、语料、关键词扩展或统计口径。本结果只能评价这一种实现，不能证明所有关键词方案都达不到 90%，也不能认证 Jev 已达到 90%。更复杂的词表路由、同义词扩展或本体查询没有在这里冒充已实测。官方 Jev 的 RAG 示例也采用先检索、再判别的两阶段流程。[TypeSafe 示例](https://docs.typesafe.ai/cookbooks/classifying_rag_passages)

“完整匹配 93.8%”不能推广为真实聊天稳定达到 90%：96 题的二项 Wilson 95% 近似区间约 87.0%–97.1%，且同一事实存在多种问法，样本相关。测试直接写入参考记忆，未衡量提取、长会话生成、人格一致性或真实使用中的记忆更新质量。

## 大小重排模型的比较

0.6B 仅用作参数比较的基线。0.6B 与 8B 均使用同一宽候选流程、相同数据与同一评分指标，各自在 24 道校准题中选择最低分门槛，随后冻结参数测 96 题。不会把曾经测试的 0.6B 对话提取模型混同于本轮重排器。

${results.hybrid_rerank8b ? `8B 完整匹配 ${pct(results.hybrid_rerank8b.metrics.exactRate)}，0.6B 为 ${pct(results.hybrid_rerank06b.metrics.exactRate)}；相差 ${((results.hybrid_rerank8b.metrics.exactRate - results.hybrid_rerank06b.metrics.exactRate) * 100).toFixed(1)} 个百分点。逐题变化见 report.json 的 paired 字段。8B 的校准门槛为 ${results.hybrid_rerank8b.settings.rerankMinScore}，0.6B 为 ${results.hybrid_rerank06b.settings.rerankMinScore}。` : '8B 尚未完成实测，不从参数量推断成绩。'}

8B 下载源是社区 GGUF Q8_0 转换，不是原始 BF16：${artifact.repo}，固定提交 ${artifact.revision}，${artifact.size} 字节，SHA256 ${artifact.sha256}。GGUF 内的原模型提交经官方 Qwen 仓库 API 核对，见 reranker8b-provenance.json。

较早的 GGUF 缺少当前 llama.cpp 所需的 rank 分类头和专用模板，首次预检未通过。正式测试前，从原有输出矩阵逐字节选取 yes/no 两行（令牌 9693/2152），按服务的 yes-first 约定打包成 cls.output.weight，并补齐模板和分类元数据，没有训练或重新量化。全部主体张量经逐字节哈希核对，下载源文件保持原样。另以原始完整 LM 输出头独立计算 3 个样例的两类概率，与打包后分类头的最大差为 0.0000345，低于预设 0.0001 容差，见 rank-readout-equivalence.json。

正式运行文件：${rankArtifact?.destination || '待转换'}；SHA256 ${rankArtifact?.sha256 || '待校验'}。转换脚本及每个张量的校验证据见 convert_qwen_rank_head.py、reranker8b-conversion.json。专用服务的 1／8／24／48 条候选预检通过后才进入正式评分；完成后关闭该测试进程。复用已验证模型可运行本目录 run-reranker8b-local.sh，并在配置界面填写 http://127.0.0.1:18441/v1。原有 0.6B 服务、嵌入服务和共享 Qdrant 不替换。

## 完整路径延迟

上表组件耗时取首次真实嵌入／判别请求的测量值，复跑时重放缓存；不是客户端端到端延迟。以下另用 6 道固定校准题，关闭评测响应缓存，实际执行 buildContext。包含嵌入、临时 Qdrant、判别及上下文拼装；不含模型加载、索引、DSH 或最终回复生成。样本少，最大值不称为稳定的 p95。

${timingText}

## 找到的旧 Jev 本地实现

本机保存的操作说明和历史摘要指向 [Mapika/decider](https://github.com/Mapika/decider)，与 [Jev-Assistant](https://github.com/zandy700/Jev-Assistant) 的聊天判别／候选回复用途相符。Windows 历史封存目录本次未挂载，不能确认其具体代码分支或当时参数。

Decider 用 state + typed questions，从选项字母对应的 logits 读出分布，而非生成普通聊天文本；支持 Jev 风格的 /v1/systemone，可通过 GGUF／llama.cpp 或 PyTorch 在本机运行。当前官方代码支持 CUDA、MPS、CPU，不能沿用历史“只支持 CUDA”的结论。[当前源码](https://github.com/Mapika/decider/tree/91b6fa9b94ab6c4dc2c63d3b14d413243b4fffcc)

按用户补充，本轮先用 DSH 已有 DeepSeek API 测替代判别流程。API 返回候选编号，0／1 是选中／拒绝，不是 Jev 的校准概率；模型分数 0.9 也不等于实测准确率 90%。商业 Jev 没有凭据，本地 Decider 尚未完成部署，两者均未记为实测。TypeSafe 示例的免密钥重放缓存也不是对新记忆的实时调用。

## 已实现和交付

- 保留 Qdrant。关闭重排：两路各 24 条、向量门槛 0.62、关键词覆盖 0.25、相对差距 0.08。打开：两路各 48 条、向量候选门槛 0.25、融合最多 48 条后逐条判别。
- 单条候选同样评分；删除 12 条之后的未评分放行；校验编号、数量、分数范围。失败时从宽结果重新计算窄候选和保守准入，不重复请求一次嵌入。
- 仍有效的旧事实不再被时间衰减大幅挤掉；约定通过相关性筛选，再使用单独预算；保留已完成／待确认标识及证据。
- 新增可选 chat 协议和 GUI 选择／导出。DeepSeek 使用 JSON 候选选择及非思考模式，只有显式配置才启用云端判别。[DeepSeek JSON 输出](https://api-docs.deepseek.com/guides/json_mode/)
- 现实／角色扮演／剧情线隔离、双方经历和关系、单用户加单个搭子的范围保持；不深化多角色群聊，不改家庭 mem0。
- 应用：fish-buddy-memory/build/macos/Plastic memories.app；插件：fish-buddy-memory/build/dsh/dsh-fish-buddy-memory-0.3.1.tgz。旧 0.2.0 封存 ZIP 和 SHA 的内容及修改时间经核对未变，见 archive-verification.json。

36 项服务测试、浏览器范围管理及 API 导出测试、Stage／DSH 接入均通过。Compose 通过只读配置展开校验，新的协议与门槛均传入容器配置，未启动生产容器。Stage 模型用确定性模拟响应验证集成；质量表来自另行真实模型调用。macOS 签名及包内源码一致性见 artifact-verification.json，原始输出保存在记录目录。

## 复跑和审计

执行 scripts/evaluate-retrieval.mjs 前设置 FISH_MEMORY_TEST_QDRANT_BIN 与嵌入端点／密钥环境变量；该脚本只启动自己的临时 Qdrant。FISH_MEMORY_EVAL_VARIANTS 选择策略，FISH_MEMORY_EVAL_OUTPUT 指定记录目录。baseline 读取本轮 rollback/src，或用 FISH_MEMORY_BASELINE_DIR 指定 0.3.0 源码。8B 测试设置 FISH_MEMORY_EVAL_RERANK_URL 与 FISH_MEMORY_EVAL_RERANK_SHA256。API 测试按用户授权在进程内读取 DSH 已有凭据文件，输出不保存密钥。

frozen-fixture.json 固定语料和标签，corpusHash 为 ${fixture.corpusHash}。calibration-lock.json 及 calibration-*.json 记录参数选择；*-results.json 保存每题预测、参考集合及候选信号。report.json 保存汇总和逐题比较。缓存内目前有 ${usage.calls} 次唯一 DeepSeek 请求，${usage.promptTokens} 输入 token、${usage.completionTokens} 输出 token（含校准与协议复跑，不含最后未缓存延迟调用）。

标签审阅限制：严格最小集合会扣除某些有帮助的背景，如关系问题附带边界信息；“尚未订机票”也能纠正询问航班号的前提，本标签仍将它计为额外信息。保留原始冻结标签和全部输出，不通过事后改标签提高成绩。真实部署决策应加入独立人员复核及真实对话样本。
`;
await writeFile(join(dir, 'report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), complete, corpusHash: fixture.corpusHash,
  labelsAuthor: 'assistant; no independent human review', summaries: Object.fromEntries(Object.entries(results).map(([id, d]) => [id, { settings: d.settings, metrics: d.metrics }])),
  paired, usage }, null, 2));
await writeFile(join(dir, 'REPORT.md'), report);
console.log(JSON.stringify({ complete, available: Object.keys(results), paired }));
