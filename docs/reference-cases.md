# my-agent 外部参考案例（负责人整理，2026-11-25）

用途：做到对应看板行时，先读这里对应条目，借思路，不照抄代码。
规则：只借设计；要借代码先看许可证（MIT 可借注明出处；AGPL 不借）。

| # | 来源 | 借什么 | 对应看板行 | 什么时候用 |
|---|---|---|---|---|
| 1 | oh-my-codex / OMX（MIT）github.com/Yeachan-Heo/oh-my-codex | 每个写手一个独立 git worktree；按角色映射不同厂商 CLI（OMX_TEAM_WORKER_CLI_MAP）；澄清→计划→执行三段流程 | R9 全功能成员、负责人自主度 | R9 设计沙箱/并行写手时 |
| 2 | Google /teamwork 实践 | 上下文按构造切分（成员只拿自己那块）；复核者用干净上下文；硬性可证伪标准；强耦合代码改动走串行不并行 | R8-A4（负责人选复核）、多 AI 讨论 | 写复核分派规则、讨论模式时 |
| 3 | GitHub Copilot CLI 1.0.111/112 护栏 | 单次会话额度上限覆盖子任务；工作流不能启动自己的副本 | 负责人自主度（预算上限） | 直接对应 R8-B 被重跑多次的事故，做预算封顶时 |
| 4 | Anthropic / OpenAI harness 实践（二手综述） | JSON 功能清单，智能体只能改 pass/fail；进度文件 + git 提交；一次会话一个功能；派单要写目标/格式/工具/边界；AGENTS.md 约 100 行当索引 | 写手派单模板、负责人 Skill | 改派单模板、精简负责人 Skill 时 |
| 5 | 同上：评测方法 | 从 20–50 个真实失败任务起步建评测集；pass^k：单次 75% → 连续 3 次全过约 42% | bakeoff 重跑、worker-scorecard | 写 docs/worker-scorecard.md 时 |
| 6 | DynaFlow 论文（arXiv:2610.34467，NUS） | 负责人现场合成工作流，同底座 75.9%→88.1%；47% 的问题直接回答不拆分 | 负责人自主度、快慢思考路由（下个项目候选） | 让负责人判断“要不要拆”时 |

## 同类竞品（11-25 23:15 老板问「创新点在哪」时查到，只看了官方 README/介绍页）

| 来源 | 做了什么 | 和我们重合的点 | 对应看板行 |
|---|---|---|---|
| orkestra-runtime（pypi.org/project/orkestra-runtime） | 多个编程 CLI（Claude Code/Codex/Antigravity）同时做一个项目，每任务独立 git worktree，测试命令当裁判，必须另一家 agent 复核才合入，有界修复循环 | 异厂复核、只认测试结果、并行写手 | R9、按项目分工 |
| topology-loop（github.com/lgscvb/topology-loop，MIT） | 多账号额度池、限额自动换号，事件日志状态，「不信工人自述」，异厂盲审 | 额度耗尽换人、不信自述、异厂复核 | R8-C 模型回退、额度 |
| Shep（shep.bot，MIT） | 并行跑 Claude Code/Codex/Copilot/Cursor/Gemini/Kimi Code/Cline，每功能一个 worktree + 会话，走到 PR；agent 会带推荐答案反问 | 自带订阅、持久会话、反问 | R9 ⑤ |
| ai-jury（pypi.org/project/ai-jury） | 异厂复核陪审团：多家独立审同一 diff → 互驳 → 主席核实并裁决，支持 DeepSeek/Qwen 等 | 多 AI 讨论、独立验证 | 多 AI 讨论 |

| T3 Code（pingdotgg/t3code，MIT，约 6.5 万星） | 多编码 agent 统一控制面板，调本机已登录的官方 CLI，经 ACP 接 Qoder CLI/Kimi Code/DeepSeek Harness，每任务独立 worktree，主线程把子任务委派给别家；阿里云社区 11-24 实测：GPT 主线程 → Kimi、Qwen 各修一个 bug → DeepSeek 独立验证 | **几乎就是 my-agent 的流程**，含国产 CLI | R9 |
| 腾讯 LoopForge（github.com/Tencent/LoopForge，MIT，2026-11-14 开源） | 自托管，SOP 流水线编排约 10 个编码 CLI（CodeBuddy/Codex/Kimi Code/DeepSeek Harness…）；Script 节点无模型跑测试；写码与评审分角色；人工审批门；Docker 沙箱；中大任务强制澄清→设计→实现→独立评审→测试 | 国产 CLI、只认测试、异角色复核、确认卡、按项目分工 | 按项目分工、R9 |
| TeamAgentX（teamagentx.com，开源） | 「一个项目 = 一个群」，群里 @ 架构师/工程师/测试/Review，各自模型与长期记忆，派发深度/扇出/预算限制防死循环 | 项目群聊、@ 成员、预算封顶 | R9 ⑤、负责人自主度 |
| Qoder Experts 模式（docs.qoder.com） | Lead Agent + 调研/全栈/QA/审查/UI 操作/故障诊断专家并行，每个专家可单独指定模型（如 Qwen、DeepSeek） | 负责人拆任务、角色分工 | — |
| ACP（Agent Client Protocol），acpx.sh 注册表 | 各家 CLI 的标准会话协议：`qodercli --acp`、`kimi acp`、`dsh --profile acp`、`copilot --acp --stdio`；支持持久会话、取消、切模式 | **R9 ⑤ 持久会话应优先走 ACP，不每家手写 resume** | R9 |

复查（11-25 23:20，查国内同类后更正）：①「国产工具链」**不再是差异**——LoopForge、T3 Code 都已接 CodeBuddy/Qoder/Kimi/DeepSeek；③ 「非程序员群聊」有 TeamAgentX、Qoder Experts；② 沙盒只剩「不用 Docker 的本机系统沙盒」这一点小差异。唯一站得住的是③实验数据（未搜到有人发布「国产多模型协作 vs 海外单模型」实测；仅搜了网页，未查论文库）。

旧结论（23:15，已被上一段更正）：异厂复核、测试当裁判、自带订阅、并行 worktree **都不是我们独有**。差异只在：① 国产工具链（Qoder/CodeBuddy/豆包/智谱/DeepSeek/Kimi），国内不用海外账号能跑；② 系统级沙盒统一包住异构 CLI（topology-loop 实际用绕过权限参数跑）；③ 「多家国产能补多少差距」实验数据；④ 面向不懂代码的老板（中文确认卡、Notion 日志）。是否有国产同类未查。

## 看过但不用

| 来源 | 是什么 | 不用的原因 |
|---|---|---|
| Agent2API（AGPL-3.0）github.com/aimod-cc/Agent2API | 本地网关，复用 Qoder/AutoClaw/ZCode 等客户端登录态成一个 OpenAI 接口，带自动签到 | 非官方模拟客户端，README 自己写可能违反条款、封号自负；Qoder、AutoClaw 是我们在用的成员，号不能冒险；AGPL 代码不借 |
| Mostik（隐状态桥接） | 模型之间传隐状态 | 只有研究价值，文本 API 用不了；MCP 也是文本 |
