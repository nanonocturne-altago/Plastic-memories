# DSH 分级记忆测评

题库包含 18 段写入材料、6 档 24 题，以及每题的必答项、禁项和跨域校验词。A 组由 DSH 插件自动提取，B 组用相同材料中预先整理好的事实建立对照。每组每题都创建新会话。

从 fish-buddy-memory 项目根目录运行。需要支持 node:sqlite 和 backup 的 Node.js、可运行的 Qdrant 二进制、已安装的 DSH 和相应 Stage 会话适配器。聊天模型需要提供本地兼容 Anthropic 的 messages 接口并支持工具调用。嵌入服务需要提供 models、embeddings 接口并输出 4096 维向量。本轮使用的聊天服务在环回地址免鉴权。

| 环境变量 | 用途 |
|---|---|
| PM_DSH_BIN | DSH 可执行文件的绝对路径 |
| PM_STAGE_ADAPTER | 导出 createDeepSeekProvider 的 Stage 会话适配器绝对路径 |
| PM_QDRANT_BIN | Qdrant 可执行文件绝对路径，脚本会启动独立实例 |
| PM_CHAT_BASE、PM_CHAT_MODEL | 本地聊天服务的 /v1 基址与模型名 |
| PM_EMBED_BASE、PM_EMBED_KEY_FILE | 嵌入服务的 /v1 基址与保存其密钥的文件路径 |
| PM_BUILD、PM_PLUGIN | 可选，指定待测服务目录和匹配的 DSH 插件。默认使用当前源码及其 dsh 子目录 |
| PM_EXPECT_BUILD | 可选，核对构建标识前缀 |
| PM_EVAL_OUT | 可选，显式指定本次结果目录。每次主测使用新目录，避免覆盖旧记录 |

配置好上述环境后，使用同一个新的结果目录分别跑主测和历史修订对照。

```sh
export PM_EVAL_OUT="$(mktemp -d)"
node eval/graded-dialogue/run.mjs
PM_REVISION_ONLY=1 node eval/graded-dialogue/run.mjs
```

脚本会创建临时数据库和 DSH 配置。主测文件包含各轮的写入回执、检索结果、进入模型的校验词、工具选择和最终回答。按[冻结题库](题库与评分规则.json)中的语义要求逐题评定。以 24 为每组分母，记录部分命中、无最终回答和越界标记，另外统计正式写入和待核回执。候选确认、认识页、原文权限及修订对照不计入主测。

### DeepSeek 在线自动写入对照

沿用相同的 DSH、Stage、Qdrant 和嵌入配置。设置 `PM_DEEPSEEK_EVAL=1`、`PM_CHAT_MODEL=deepseek-v4-pro` 与新的 `PM_EVAL_OUT` 后运行同一脚本。模型地址固定为 DeepSeek 官方 Anthropic 兼容接口。可用 `PM_DEEPSEEK_KEY_FILE` 指定独立密钥文件，留空则从本机 DSH 标准配置中读取其命名的 DeepSeek API Key。脚本不导出凭据。

在线组从原始合成对话自动提取，只把两个说话者的当轮发言送入写入流程，不使用题库中的人工事实。先用 24 个新会话测现有流程。随后自动复核这一轮实际生成的待核候选，逐条校验原话和说话者，把通过的原候选交给隔离库的审核接口，再用另外 24 个新会话复问。两轮答题均只读。评测脚本的事后复核会走人工确认接口。修订版也会在提取阶段复核带有已校验原句的候选。设置 PM_EVAL_STOCK_ONLY=1 仅测产品自动链路，可在 seeds[].reviews 核对产品复核提交的实际回执。

另一独立实验可设置 `PM_EVAL_PROJECT_POLICY=1`，以同样的模型和索引复跑。它只在提取请求里补充项目资料、剧情设定和真实鉴权信息的边界。主测结束后再发送两段合成反例。不同实验使用不同的输出目录。每次运行产生的模型输出、延迟、候选、写入回执和最终答案都保存在各自的实测记录中。

### 原文兜底的同库开关对照

在线测评可指定 `PM_CHAT_MODEL=deepseek-flash`。将 `PM_EVAL_PAIRED_HISTORY=1` 一起传给同一脚本时，写入阶段由 DSH 保存合成对话的双方原文。脚本按记忆池、范围、会话 ID 和回合 ID 回读全文，并逐字核对 18 段材料。答题阶段停止写入，在同一份事实和原文上对每题分别开启和关闭 `allowHistoryRead`，每次创建新会话，交替安排先后顺序。报告分别记录检索服务附带的原句、历史工具调用、模型输入中的隔离标记及最终答案。额外的「雪笺」校验词只存在于独立池的一轮历史原文，供核对开关实际生效。


### 更换盲测材料与人工录入对照

可以用 PM_EVAL_BANK 指定冻结的 JSON 题库，PM_EXPECT_BUILD 锁定产品指纹。在线配对测试只会把当轮双方台词送入提取流程，问答只发问题。题库可另设 markers 以核对越界标记，rawOnly 可指定独立池的历史阳性对照。测试代理记录各次推理实际收到的来源状态。

若要比较用户自行录入，在独立环境另跑一轮，设置 PM_EVAL_MANUAL_REFERENCE 指向按种子 ID 分组的事实数组，并开启 PM_EVAL_PAIRED_HISTORY=1 和 PM_EVAL_STOCK_ONLY=1。该组经服务的 remember 接口写入，沿用修订检查和索引；同时保存相同的两人原文，使用相同的冷、热读取条件。输出 inputMode 为 explicit-service-writes。应用默认配置独立于这些评测选项。
