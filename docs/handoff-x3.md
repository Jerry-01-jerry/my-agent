cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --set hard --provider deepseek --model deepseek-flash

cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash

# X3 交付：整个 Harness 层对照表 + 结构化交接单压缩 + 窗口占比触发 + 考卷按钱封顶

（上面两条就是老板真跑命令：第一条难题集 10 题，第二条原 18 题；**真跑各一遍**，不碰 git。成绩单落盘 `evals/writer-exam/results/`，每题带 `budgetCapMode` / `maxSpendYuan` / `spendYuan` / `cacheHitRate`。难题集 ≥7/10 且原卷 ≥16/18 保留全部改动，否则 ①② 按文末回退指引回退、③ 保留。）

- **执行者**：Gemini（Antigravity · Gemini 4 Neon · High）
- **日期**：2026-12-05
- **Node 版本**：`v24.22.1`
- **开源许可声明**：`workers/harness-tools.js` 中七段结构化交接单模板参考 **OpenCode**（`https://github.com/anomalyco/opencode`，**MIT License**，原七段 `Objective / Requirements / Decisions / Work State / Next Move / Relevant Files / Important Context`），已在本仓库代码注释与本交付中保留来源与 MIT 许可声明。

---

## 0. 整个 Harness 层能力对照表（看板 ⓪，放交付最前面；只列不做，由 Muse 定做哪些）

> W1 的表只覆盖了单轮工具循环；下表按 X3 ⓪ 覆盖整个 harness 层，逐项对照 OpenCode（MIT）、OpenAI Codex CLI（Apache-2.0）、Google Gemini CLI（Apache-2.0），并核查本仓现有代码（附文件名与行号）。

| 能力项 | OpenCode (MIT) | Codex CLI (Apache-2.0) | Gemini CLI (Apache-2.0) | 本仓现状（文件名 + 行号） | 差距与备注（待 Muse 定做哪些） |
| --- | --- | --- | --- | --- | --- |
| **1. 限频/报错时自动换模型接着做** | 支持 provider/插件级 fallback 链与退避重试，出错时可在同一会话切备用模型续跑 | 同模型指数退避与速率重试，不做跨厂自动换模型 | 内置模型降级路由（如 Pro 429 自动降级 Flash 续跑，`fallback` handler） | **闲聊/单聊有**：`main.js:2116-2117, 3603-3664, 3878`（非 DeepSeek 失败/冷却回退 DeepSeek；联网 GPT→Gemini→DeepSeek）+ `providers/quota.js:582`；**项目复核有**：`project/run.js:1229, 1476-1540`（复核员遇限流/不可用按异厂表顺延）；**内置写手循环内没有**：`workers/api-writer.js:2453-2465`（遇 `RATE_LIMIT`/`QUOTA`/`HTTP` 直接终止并返回可续跑状态） | 内置写手循环内遇到 429/503/额度耗尽不会自动退避或切换备用模型接着跑（目前靠返回 `resumable:true` 交上层/人工处理） |
| **2. 改完文件自动拿语法/类型报错（LSP 回传）** | 内置 LSP 客户端管理器（tsserver/pyright/rust-analyzer 等），`edit`/`write` 后自动拉取 diagnostics 拼进工具返回 | 无内置 LSP 回传（靠写手自跑编译/测试命令或 `apply_patch` 文本校验） | 无内置 LSP 回传（靠 shell 工具自查） | **没有**。`workers/api-writer.js:1119-1215` 写入/编辑工具只做文本与锚点诊断（`applyEditWithDiagnostics`），改完后不触发语法/类型检查；仅在提示词 `workers/api-writer.js:1561` 提醒写手手动跑 `node --check` | 轻量低成本可先做「写后本地 `node --check` / `JSON.parse` / TypeScript 语法检查回传」，重型方案再接 LSP |
| **3. 用户中途插话或打断后接着做** | 支持运行中 Abort 打断，并在同一 session 追加新用户消息或排入后续指令（queue/steer）继续 | 支持运行中 interrupt 打断，并在同一 thread 追加新指令续跑 | 支持 Ctrl+C 打断当前轮次后在同一对话中直接补充要求继续 | **仅有中止/暂停 + 断点续跑，无运行中实时插话（steer）**。中止：`main.js:3475-3489`、`workers/api-writer.js:2309-2311, 2571-2573`；成员提问暂停：`project/run.js:3866, 3958`；撞上限/打转续跑：`workers/api-writer.js:2130-2221`（`.my-agent-resume.json`）与 `main.js:3328`（`leader:resumeWriter`） | 写手执行中途用户无法直接「插一句纠偏并保留当前消息历史接着跑」，只能先停再续跑或重派 |
| **4. App 重启后进行中任务恢复** | SQLite 持久化 `session_message`/`session_part`，服务重启后自动注入 `"The server restarted while you were working..."` 续跑 | 逐轮写 rollout `.jsonl`，通过 `codex resume` 恢复任意历史线程 | 逐轮落盘 `chats/session-*.json`，支持 `--resume latest` 恢复 | **有底层状态与恢复模块，未全自动弹窗续跑**。角色分工重启核对：`project/role-recovery.js:21-52, 1406`（`reconcileOnRestart`）+ `main.js:1945-1949`（`roleSplit:recover` IPC）；会话存储：`workers/harness/session-store.js:24-25, 301`（`openSessionStore`）；写手断点文件：`workers/api-writer.js:2130-2166`（`.my-agent-resume.json`，默认 `resumeFromDisk: true`） | App 启动时未自动扫描所有未完成任务/副本断点并提示用户一键恢复（R11-后续已登记 journal 续撤） |
| **5. 自动读项目说明文件（AGENTS.md 等）** | 自动向上查找合并 `AGENTS.md` / `CLAUDE.md` 及全局配置说明 | 分层加载全局 `~/.codex/AGENTS.md` + 仓库根到当前目录的 `AGENTS.md` / `AGENTS.override.md` | 分层加载全局 + 项目根 + 子目录 `GEMINI.md`（支持自定义文件名列表） | **已有（副本根目录）**。`workers/harness-tools.js:618-655`（`loadProjectInstructions` 读副本根目录 `AGENTS.md` 与 `PROJECT.md`），在 `workers/api-writer.js:1926, 2098, 1602-1609` 注入系统提示词 | 仅支持根目录 `AGENTS.md` / `PROJECT.md`，不支持子目录就近覆盖、`CLAUDE.md`/`GEMINI.md` 兼容或用户全局说明 |
| **6. 自定义命令 / 钩子（Commands / Hooks）** | `.opencode/commands/*.md` 自定义斜杠命令 + JS/TS 插件生命周期钩子（tool/compaction/permission） | 自定义 prompts/skills + `hooks` 生命周期配置（`workers/codex.js:516` 调用时显式关闭） | `.gemini/commands/*.toml` 自定义斜杠命令 + `BeforeTool`/`AfterTool`/`BeforeModel` 钩子 | **无用户自定义命令与外部生命周期钩子**。仅内置按需说明书库：`workers/harness-tools.js:1375-1435`（`LOAD_SKILL_TOOL_DEF` 读 `skills/library/*/SKILL.md`）+ `workers/api-writer.js:1280-1287`（`main.js:2364-2390` 的 `HOOK` 仅是测试桩） | 缺少项目级自定义斜杠命令模板，也缺少用户可配置的 tool-before/after 钩子（如自动格式化、自定义 lint） |
| **7. 图片输入（多模态视觉）** | 支持用户拖入/粘贴图片与读本地图片转多模态消息 | 支持 `-i/--image` 附加多张图片进会话 | 支持 `@image.png` / 剪贴板图片原生多模态输入 | **仅写手自拍网页截图单向支持，无用户主动传图**。`workers/api-writer.js:1288-1346, 1999, 2773-2782`（`screenshot` 截副本网页，模型支持视觉时以 `image_url` 多模态 `user` 消息回传）；普通聊天与项目任务单尚无用户上传/粘贴图片入口，`read_file` 也不把本地图片转为多模态 | 学生常需要贴设计稿/报错截图提需求，目前只能在网页完成后由写手自己 `screenshot` 自查 |
| **8. 权限模式分档（Permission Modes）** | 按工具/路径/命令细粒度配 `allow`/`ask`/`deny` + `plan` 只读模式 | 审批策略（`untrusted`/`on-failure`/`on-request`/`never`）× OS 沙盒（`read-only`/`workspace-write`/`danger-full-access` + `permissions.<profile>`） | `default` / `autoEdit` / `yolo` 三档 + Policy Engine 规则 | **已有两层分档（写手模式 + 项目红线卡），缺工具/命令级用户策略规则**。写手模式：`workers/api-writer.js:638, 444-455`（`read-only`/`workspace-write` + `allowedPaths`/`allowedDeletes` + macOS `sandbox-exec` `workers/api-writer.js:735-765`）；角色卡：`project/role-cards.js:13-28`；协作与红线卡：`project/collaboration-policy.js:3-25`、`project/run.js:2808` | 尚无面向用户的「按命令/工具自定义自动放行/每次询问/禁止」策略表与交互式只读 `plan` 切换档 |
| **9. 长命令后台运行与超时** | bash 支持自定义超时、截断落盘与长任务进程管理 | `unified_exec` 持久 PTY 会话（`exec_command` + `write_stdin`），支持后台进程交互与按需续读输出 | shell 支持后台运行/交互式 PTY、自定义超时与进程组清理 | **仅同步前台命令 + 固定超时强杀，无后台/PTY**。`workers/api-writer.js:153-154, 662-835`（`DEFAULT_COMMAND_TIMEOUT_MS = 30s`，`MAX_COMMAND_TIMEOUT_MS = 120s`，超时用 `detached: true` + `killCliProcGroup` 杀进程组） | 写手无法在副本里启动一个后台 dev server 再做接口/页面联调，也无法操作交互式 CLI |
| **10. [三家发现] MCP 扩展与工具按需发现** | 支持 stdio/HTTP MCP 服务器工具接入 | 支持 MCP 服务器接入与工具暴露 | 支持 MCP 服务器、扩展包与工具管理 | **已有（且领先做了按需折叠）**。`workers/mcp-client.js` + `workers/api-writer.js:1880-1920`；超 6 个扩展工具自动折叠进 `search_tools`（`workers/harness-tools.js:1837-1935`） | 已覆盖核心需求 |
| **11. [三家发现] 子代理 / 探索隔离（Subagents）** | `task` 工具支持多角色独立会话（含 explore/general，支持并行） | 支持多代理协同与独立子线程 | 支持专业化 Subagents 独立上下文执行 | **已有只读子任务**。`SPAWN_SUBTASK_TOOL_DEF`（`workers/harness-tools.js:1731`、`workers/api-writer.js:2005-2055`，只读禁写、最多 4 轮返回精简摘要） | 不支持并发派发多个可写子代理（项目层多写手由 `project/run.js` 编排而非写手内自派生） |
| **12. [三家发现] 文件级 Checkpoint / 会话分叉回滚** | git tree 快照 + `/undo` / revert 回退任意步 | rollout 线程 fork/resume | 影子 git checkpoint + `/restore` 回滚单步修改 | **项目级有快照与一键撤销，单轮写手循环内没有**。`project/snapshot.js`、`main.js:3394`（项目合并后可一键撤销；写手改坏单步时靠自己在副本里再改） | 写手长任务改歪时无法一键退回 3 轮前的副本快照（注意仓库规则禁止对项目自身跑 git，若做需纯文件拷贝快照） |
| **13. [三家发现] 先规划后动手 / 双模型（Plan / Architect）** | 内置 `plan` 只读代理切 `build` 代理 | Plan mode 先出计划确认再写码 | Plan mode 独立只读规划再执行 | **已有后端能力，默认关闭**。`workers/api-writer.js:1740-1745, 1960-1998`（`planFirst` + `architectProvider`/`architectModel`，S5F-B 在大改时自动开启） | 缺少面向用户的「看计划→改计划→执行」交互式切换开关 |
| **14. [三家发现] 内置联网搜索 / 网页读取** | 内置 `webfetch` / `websearch` | 原生 `web_search`（live/cached） | 内置 `google_web_search` / `web_fetch` | **已有（带安全隔离）**。`WEB_TOOL_DEFS`（`workers/harness-tools.js:1063`、`workers/requested-pages.js`），且有红线隔离与访问域名日志（`workers/api-writer.js:1789, 2277`） | 已覆盖核心需求 |

---

## 起因

W1 真跑后（见 `docs/handoff-w1.md` §4.3 与 §4.4）暴露出三个直接拖累难题集分数与效率的结构性问题：
1. **压缩摘要信息稀疏且锚点陈旧**：旧版 `buildDeterministicHistorySummary` 只列扁平路径名和旧读入片段，丢失待办进度、已定方案、验证失败细节以及**已改文件的最新磁盘 `line:hash` 锚点**，导致写手压完经常被迫重读文件、浪费轮次与工具次数。
2. **压缩时机写死为 24,000 token，不看模型上下文窗口**：`deepseek-flash` 实际窗口是 1M token（且缓存命中率 90%+，命中价仅未命中价的 1/50），却在 24k（窗口 2.4%）就提前触发压缩，反而打断前缀缓存、增加重读成本。
3. **考卷 `maxTotalTokens` 把缓存命中与未命中一视同仁**：h06/h09/h10 都是 90%+ 缓存命中、实际只花了 ¥0.15–¥0.30 却在 300k 累计 token 处被拦停，而没能按真实花费（¥）公平封顶。

---

## 改了什么（按文件）

### 1. `providers/`（② 补齐模型 `contextWindow` 表与统一查询接口）
- **`providers/deepseek.js`、`providers/kimi.js`、`providers/doubao.js`、`providers/gemini.js`、`providers/qwen.js`、`providers/openai.js`、`providers/zhipu.js`**：按官方文档及 `docs/guide/02-keys-and-price.md` / `docs/api-check.md` 为各内置模型补齐 `MODEL_CONTEXT_WINDOWS`（如 `deepseek-flash`/`deepseek-v4-pro`: `1000000`、`kimi-k3.1-pro`: `1048576`、`gemini-3.8-flash`/`3.6-flash`: `1048576`、`doubao-seed-2-1-pro-260915`: `262144`、`glm-4.7-flash`/`glm-5`: `200000`、`qwen3-coder-plus`: `1000000`、`gpt-5-mini`: `400000` 等）。
- **`providers/custom-presets.js`**：为 MiniMax（`204800`）、千问、智谱、硅基流动、OpenRouter 预设模型逐条补齐 `contextWindow`。
- **`providers/chat-completions.js`**：`createOpenAICompatibleProvider` 支持可选 `contextWindow` 与 `modelContextWindows` 透传。
- **`providers/index.js`**：汇总导出 `MODEL_CONTEXT_WINDOWS` 与 `getModelContextWindow(providerId, model, providerInstance)`；按「实例方法/表 → 实例单值 → 内置 provider 表 → 汇总表」查找，查不到返回 `null`（绝不瞎猜，交调用方退回固定阈值）。

### 2. `workers/harness-tools.js`（① 压缩摘要改成 OpenCode 七段结构化交接单）
- 新增 `HANDOVER_SECTION_HEADERS` 与 `buildStructuredHandoverSummary`（`buildDeterministicHistorySummary` 委托给它），按 OpenCode（MIT）七段模板组织交接单：
  1. `## 1. 目标`
  2. `## 2. 要求清单进度`（合并 `todo_write` 与实时 `todos`：已完成 / 进行中 / 未完成）
  3. `## 3. 已定做法`（助手关键决策 + 已加载说明书 `load_skill`）
  4. `## 4. 已改文件及关键行`（记录 `write_file`/`edit_file`/`hashline_edit`/`apply_patch` 改动；通过 `handoverContext.readCurrentFileFn` 实时刷新已改文件的最新磁盘 `line:hash` 锚点，≤2KB 全文原样保留、>2KB 提取关键行锚点；同时保留小文件原文与 grep 锚点）
  5. `## 5. 验证状态`（命令、退出码、通过/失败与失败报错尾部）
  6. `## 6. 下一步`（优先修复失败验证/补剩余待办，并明确提示无需重读已列出的文件）
  7. `## 7. 重要上下文`（历史工具报错码、`.my-agent-scratch/tool-output/` 全文落盘路径）
- `compactConversationMessages` 新增可选 `handoverContext` 参数，保持原有不变量：保留 `历史轮次上下文压缩摘要` 标识、最近一轮工具结果永不压缩、`tool_calls/tool` 成对完整、小文件（≤2KB）永不裁断、超目标 token 时稳定收敛。

### 3. `workers/api-writer.js`（② 按窗口占比触发压缩 + ③ 支持按钱封顶模式）
- 新增 `DEFAULT_COMPACT_CONTEXT_RATIO = 0.75` 与 `resolveCompactThreshold`：
  - 显式传入正数 `compactThresholdTokens`（如考卷长任务 `t11`/`t12`/`h08` 的 `3000`/`3200` 或测试指定值）→ 优先使用（`source: 'explicit'`）；
  - 未显式传入 → 查 `getModelContextWindow`，查到按 `Math.max(2000, Math.floor(contextWindow * ratio))` 触发（`source: 'context_window_ratio'`），查不到退回原固定阈值 `24000`（`source: 'default_fallback'`）。
- `runApiWriterLoop` 压缩时向 `compactConversationMessages` 注入 `handoverContext`（含 `taskGoal`/`testCommand`/`todos`/`readCurrentFileFn`），并在 `budget` 与 `compactions` 记录中透出 `compactThresholdTokens`/`compactThresholdSource`/`contextWindow`。
- 适配按钱封顶模式（`maxTotalTokens: Infinity` + `maxSpendFen` + `estimateSpendFen`）：
  - `resolveTaskBudget` 保留 `Infinity` 不再覆盖成预设 token 上限；
  - `buildWriterSystemPrompt` 与每轮 `_budget` 播报、70% 转交付阈值按 `spendRatio` 计算并显示剩余 `¥`（不出现 `Infinityk token`）；
  - 超 `maxSpendFen` 硬停文案明确显示 `¥` 与 `分`。

### 4. `evals/writer-exam/run.cjs`（③ 考卷 `maxTotalTokens` 改按钱封顶，题面与 grader 未动）
- `PRICES` 按 `docs/guide/02-keys-and-price.md` 补齐各模型 `cacheHit` 单价（如 `deepseek-flash`: 未命中 ¥2 / 命中 ¥0.04 / 输出 ¥8；`deepseek-v4-pro`: ¥9 / ¥0.30 / ¥27；`kimi-k3.1-pro`: ¥13 / ¥1.30 / ¥68；`doubao-seed-2-1-pro`: ¥6 / ¥1.20 / ¥30），新增 `lookupPrice` 与 `computeTaskBudgetYuan`。
- `estimateYuan` 按「未命中输入 × 未命中价 + 命中输入 × 命中价 + 输出 × 输出价」精确计费（厂商未上报命中时退回全未命中价）。
- `runOne` 对付费有价模型按 `task.maxTotalTokens × inputPrice / 1e6` 换算成 ¥ 上限传入 `maxSpendFen`（并设 `maxTotalTokens: Infinity`）；免费/桩/无定价模型自动保留原 `maxTotalTokens` 上限；`maxTurns`、`maxToolCalls`、`compactThresholdTokens`、所有题目 `meta.json` 与 `grader.cjs` 均未改动。

### 5. `test/x3-handover-budget.js` & `test/unit.js`
- 新增 8 条专项单测覆盖 ①a/①b、②a/②b/②c、③a/③b/③c，开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口并挂入 `test/unit.js`。

---

## 测试与桩验证证据（全部串行执行，零真实付费调用）

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| X3 专项单测 | `env -u ELECTRON_RUN_AS_NODE node test/x3-handover-budget.js` | **8 passed, 0 failed** |
| 历史压缩与 W1 回归 | `test/s1f-fixes.js` / `test/s1f2-compact-visibility.js` / `test/k-aw2-harness.js` / `test/w1-writer-acceptance.js` | **3/0、4/0、7/0、12/0** |
| 考卷单测 | `env -u ELECTRON_RUN_AS_NODE node test/writer-exam.js` | **6 passed, 0 failed**（含桩模型 18/18 与长任务压缩） |
| 难题集桩考卷 | `env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --set hard --stub` | **10/10**（h08 触发 6 次结构化交接单压缩） |
| 全量单元测试 | `env -u ELECTRON_RUN_AS_NODE npm test` | **994 passed, 0 failed** |
| 全量集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |

---

## 回退指引（按看板 ④ 口径：若真跑未达 难题集 ≥7/10 且原卷 ≥16/18，①② 回退、③ 保留）

- **保留 ③（考卷按钱封顶）**：保留 `evals/writer-exam/run.cjs` 全部改动，以及 `workers/api-writer.js` 中 `maxTotalTokens === Infinity` / `maxSpendYuan` 预算播报适配。
- **回退 ①（结构化交接单）**：将 `workers/harness-tools.js` 中 `buildStructuredHandoverSummary` 还原为原 `buildDeterministicHistorySummary`（并去掉 `compactConversationMessages` 的 `handoverContext` 传参）。
- **回退 ②（按窗口占比触发压缩）**：将 `workers/api-writer.js` 的 `compactThresholdTokens` 默认值恢复为 `DEFAULT_COMPACT_THRESHOLD_TOKENS`（`24000`），移除 `resolveCompactThreshold` 调用（`providers/` 中的 `MODEL_CONTEXT_WINDOWS` 与 `getModelContextWindow` 为纯只读元数据，无副作用，可按需保留或一并回退）。
- 全程未运行任何 `git` 命令，未碰 `project/`、`ui/`、`.env` 或考卷题面/grader。

---

## 13:29 裁定跟进（只回退 ②，保留 ①③ 与 `contextWindow` 表）

- **改动**：`workers/api-writer.js` 的 `resolveCompactThreshold` 已恢复默认固定阈值 `24000`（`source: 'fixed_default'`，不再按模型窗口占比自动放大；显式 `compactThresholdTokens` 仍优先）；`providers/` 中各模型 `MODEL_CONTEXT_WINDOWS` 与 `getModelContextWindow` 保留；① 结构化交接单压缩（`workers/harness-tools.js`）与 ③ 考卷按钱封顶（`evals/writer-exam/run.cjs`）均保留。
- **单测更新**：`test/x3-handover-budget.js` 的 ②b/②c 同步改为验证固定 24000 回归行为；`node test/x3-handover-budget.js` **8 passed, 0 failed**，`npm test` **994 passed, 0 failed**。

