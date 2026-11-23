# Plastic memories 待办

- [x] 在 Plastic memories 聊天窗口增加独立的「角色扮演」按钮。默认现实，世界和剧情线可选。支持选择、编辑和导入角色人格及世界书、设置注入深度，一键返回现实。[实聊复测](../coding_records/2026-11-20_fish-roleplay/REPORT.md)
  - 验证角色人格只进入被选中的剧情和当前模型请求。回到现实或切换其他剧情线时移除先前的人格，同时保留原聊天和各自的长期记忆。复用现有范围切换和身份摘要接口，保留 `/real`、`/rp` 给已有会话使用。

- [x] 在 Ubuntu 和 Windows 虚拟机实测 Mapika Decider 的记忆相关性判别。使用本地 2B v12 GGUF 的 Choice 判别和 Plastic memories 兼容的 `/v1/rerank` 接口。[虚拟机实测](../coding_records/2026-11-20_fish-vm-decider/REPORT.md)
  - 完成关键词＋Decider、混合检索＋Decider、DeepSeek 判别及关闭判别的留出集对照。核对共同经历、约定、关系及现实和剧情切换，整轮原文兜底关闭。
  - 当前试用继续使用混合检索＋DeepSeek。两台虚拟机保留本地 Decider 服务。

家庭 mem0＋Qdrant 单独维护。后续只有用户直接明确授权时才将它纳入修改或测试范围。
