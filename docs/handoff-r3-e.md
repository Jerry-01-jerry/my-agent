# R3-E 交付说明：第三轮阶段② 负责人窗口实现与验收测试

- 执行方：Gemini（Antigravity · Gemini 4 Neon High）
- 依据文档：`docs/group-chat.md` §②、`tasks/BOARD.md` R3-E、`docs/handoff-qoder-r3.md` §五、`tasks/08-round3.md`
- 范围：严格按任务板 R3-E 文件清单实现阶段②「负责人窗口」及阶段②单测与双窗集成测试，未触碰他人任务行，未读写 `.env` 或任何登录凭证。

---

## 一、改动文件清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `config.json` | 修改 | 新增 `leader.deepseekModel`（默认 `deepseek-v4-pro`）与 `leader.preferences`（5 类任务 `code / review / longDocument / research / chineseChat` 候选排序），保留原有 `allowedDirs` / `maxFileKB` |
| `providers/openai.js` | 修改 | 新增并导出 CLI 专用可用性检测 `getCliAvailability()`（不受 `OPENAI_TRANSPORT` 影响）；`loginStatus()` 补齐 `ENOENT → CLI_NOT_FOUND` 归一；`chatCli()` 支持可选 `options.cliPrompt`（默认仍为 `FIXED_PROMPT` 保持兼容） |
| `providers/deepseek.js` | 修改 | `buildBody()` 支持调用级 `options.leaderMode` / `options.thinking` / `options.reasoningEffort` / `options.maxTokens`，配合 `options.model` 供负责人走 DeepSeek Pro（`deepseek-v4-pro` + 推理开启）；旧 DeepSeek Flash 分类和普通单聊默认行为不变 |
| `agent-tools.js` | 新建 | 从单聊抽出可复用的固定 provider 受控只读工具回灌循环（`MAX_ROUNDS = 6`、`toolResultJson`、`stableArgs`、`runToolCached`、`executeToolCalls`、`runFixedProviderToolLoop`），沿用 `TOOL_DEFS` / 白名单 / 审计 / `replayAssistant`，每次模型调用和每次工具执行前均检查 `signal` |
| `group-chat.js` | 修改 | ① `labelOf` 增加 `leader → 负责人`；`addMessage` 保留 `planId / taskId / attempt`；② 阶段② `assignment` / `summary` 接入 `buildGroupMessages`（以 `[负责人] ` 署名进入 `user` 讨论材料），与 `bodyCostOf` 和 `truncateSignedText` 保持精确预算守恒；③ 暴露共享运行槽接口（`acquireExternalRun` / `isExternalRunActive` / `publishExternalMessage` / `appendExternalChunk` / `updateExternalMessage` / `releaseExternalRun`），使已派发计划与群聊共用唯一 `activeRun` 槽和统一 `stop()` 取消路径 |
| `leader.js` | 新建 | 负责人核心纯逻辑与状态机：严格计划 JSON 解析与字段/枚举/任务数(1~6)/依赖/无环校验、稳定拓扑排序、偏好与能力过滤（`localFiles` 仅 DeepSeek/Kimi、`publicWeb` 仅 Gemini、禁止 `localFiles → publicWeb` 直接与传递依赖）、默认 GPT Codex CLI 与受控一次回退 DeepSeek Pro、手动选择不自动切换、起草独立于群聊运行槽、派发同步提交+异步预检同 `runId` 再确认、串行执行/审查/最多 1 次返工/版本跟踪与「基于旧版依赖，需复核」标注、确定性事实清单与单次双窗一致汇总 |
| `leader-preload.js` | 新建 | 负责人窗口专用 preload 白名单桥（`window.leaderApi`：`getState` / `getProviderStatus` / `propose` / `dispatch` / `stop` / `onEvent`） |
| `leader.html` | 新建 | 负责人独立窗口界面：展示当前负责人模型与回退原因、手动换模型与重查、沟通与审查记录、完整草案卡片（含完整指令/指派/能力/依赖、数据外发与返工说明、阻断项提示）、确认派发与停止按钮；纯文本节点渲染（无 `innerHTML`）；先订阅事件再拉快照按 `eventSeq` 去重恢复状态 |
| `main.js` | 修改 | 复用 `agent-tools.js` 执行单聊工具调用（保留原有路由与回退逻辑）；管理唯一主窗口与唯一负责人窗口（`contextIsolation: true`、`nodeIntegration: false`）；注册 `leader:openWindow` 及负责人窗专用 `leader:*` IPC（严格校验 sender 与 `mainFrame`）；关负责人窗仅取消在途起草（已派发计划继续执行），关主窗停止群聊与已派发计划 |
| `preload.js` | 修改 | 仅新增主窗口的 `openLeaderWindow` 入口；主窗口保持只读群聊记录与 `groupStop({ runId })` 停止权限 |
| `index.html` | 修改 | 顶栏新增「负责人」入口按钮与计划运行中的快捷「停止计划」按钮；群聊视图新增 `assignment`（指派）、`summary`（汇总）及带 `taskId / attempt` 标签与 `sources` 来源的 `reply` 渲染（全文本节点） |
| `test/leader.js` | 新建 | 阶段② 13 组单元测试，覆盖 `docs/group-chat.md`「阶段②验收」全部单测项、R3-C 交接的 `bodyCostOf` 同步守恒及 `agent-tools` 循环边界 |
| `test/unit.js` | 修改 | 接入 `runLeaderTests(test)`，保留全部原有 44 项单测 |
| `test/integration.js` | 修改 | 隔离 `CODEX_BIN`、在本地假服务补充 Gemini Interactions 与 DeepSeek Pro 响应，保留全部原有 16 项集成测试并新增 4 项阶段②两窗 Electron 端到端测试 |

---

## 二、核心实现要点对照（`docs/group-chat.md` §② & R3-E 备注）

1. **负责人模型与回退策略**：
   - 默认模式调用 `openai.getCliAvailability()` 与 `openai.chatCli()`，不受 `OPENAI_TRANSPORT=api` 影响。
   - GPT CLI 明确不可用（`CLI_NOT_FOUND` / `AUTH`）时自动选用 DeepSeek Pro（`config.json` 中 `leader.deepseekModel`，默认 `deepseek-v4-pro`），调用级开启 `thinking: { type: 'enabled' }`，界面徽标和日志标明实际模型与回退原因。
   - 运行中 GPT CLI 仅在 `AUTH` / `CLI_NOT_FOUND` 时最多切换一次 DeepSeek Pro；遇到 `CANCELLED` / `TIMEOUT` / 坏 JSON / `RATE_LIMIT` / 手动选择模型失败时不自动切换。确认派发后将本次运行的负责人模型与回退规则锁定。
   - 旧 DeepSeek Flash 路由分类和单聊默认行为完全不受影响。
2. **计划 JSON 严格校验与派发门槛**：
   - 严格 JSON 解析（拒绝夹带说明文字、未知字段、未知枚举），任务数限制 1~6 个，校验唯一 ID、非空限长标题/指令、无未知/重复/自依赖及无环；稳定拓扑排序在多任务同时就绪时按 JSON 出现顺序执行。
   - 能力策略：`localFiles` 仅允许 `deepseek` / `kimi`，`publicWeb` 仅允许 `gemini`，并禁止 `publicWeb` 直接或传递依赖 `localFiles`（`LOCAL_TO_WEB_FORBIDDEN`）。
   - 确认派发前零工人调用；仅最新 `(planId, revision)` 可派发；派发在主进程同步提交版本检查、状态冻结与共享运行槽占用，异步重查工人与负责人可用性后以同一 `runId` 二次确认，防止双击重入和成员掉线漏检。
3. **执行、工具隔离、审查、返工与汇总**：
   - 与群聊共用 `groupChat` 单一运行槽（禁止并发/抢占），草案起草独立进行且可单独停止。
   - 串行拓扑执行，前置失败跳过依赖分支并记录 `blockedBy`，独立分支继续；执行前重查成员可用性，不自动换人；不转发无关群聊上下文；Gemini `publicWeb` 将完整指令与公开依赖拼入单条 `user` 消息走 `mode: 'web'`；`localFiles` 经 `agent-tools.js` 跑最多 6 轮受控只读工具，原始工具输出与 Kimi `reasoning_content` 留在调用内部不泄露。
   - 首轮全终态后单次负责人审查（严格校验 `reviews` 覆盖全部成功任务各一次）；无效审查输出标明审核未完成且零自动返工。
   - 返工按拓扑序执行，每任务最多返工 1 次（总执行上限 12 次）；记录每次尝试使用的依赖版本，上游更新至 v2 或返工失败后，未重跑的下游标「基于旧版依赖，需复核」；返工队列中依赖上游返工失败的任务标跳过并保留 v1 结果。
   - 始终先由主进程构造确定性事实清单，再附负责人总结（停止或总结失败时降级为事实清单）；通过 `summarySettled` 保证每个 `runId` 仅结算一次，向主窗群聊与负责人窗同步完全一致的汇总正文。
4. **阶段②消息接入 `group-chat.js` 历史投影与 `bodyCostOf`**：
   - `assignment` 与 `summary` 在普通群聊历史投影中均转为 `[负责人] ...`（`role: 'user'`），与 `SIGNATURE_RE` 和 `bodyCostOf` 同角色相邻换行核算完全一致，单测验证在 80/120/200 字符小预算下总正文恒 ≤ 预算且不截坏 `[负责人] ` 署名。

---

## 三、测试验证结果

执行环境：Node v24.22.1，Electron 45.3.2（darwin arm64）。全部使用本地假服务与内存注入，未读写 `.env` 或任何登录凭证。

| 命令 | 结果 | 详情 |
|---|---|---|
| `npm test` | **通过（退出码 0）** | **57 passed, 0 failed**：原有 44 项单测（含 3 处 `.env` 夹具按规则自动 skip）全部通过，新增 13 项阶段②负责人与 `agent-tools` / `bodyCostOf` 单测全部通过 |
| `npm run test:integration` | **通过（退出码 0）** | **20 passed, 0 failed**：原有 11 项单聊 + 5 项群聊 Electron 集成全部通过，新增 4 项阶段②两窗集成测试（打开/聚焦唯一窗 + DeepSeek Pro 回退 + 改版拒旧版 + 零工人调用；确认派发本地/公搜/纯文本全链路 + 两窗汇总一致；主窗 Stop；关负责人窗计划继续 → 重开恢复状态 → 负责人窗 Stop）全部通过 |

---

## 四、交接备注（给 R3-F 复核 / R3-D 真机验收）

- `providers/openai.js` 顺带修复了 `CODEX_BIN` 指向不存在路径时 `loginStatus()` 返回 `loggedIn: null`（导致 `getCliAvailability()` 误判 `unknown` 而非 `CLI_NOT_FOUND`）的边界问题，R3-F 复核时可重点检查。
- 集成测试中通过 `process.env.CODEX_BIN = '/nonexistent/codex-bin'` 隔离本机真实 Codex CLI；R3-D 真机验收时正常启动 `npm start` 即可实测真实 GPT Codex CLI 路径以及拔掉/未登录时的 DeepSeek Pro 回退路径。
- 主窗口权限边界：`leader:propose` / `leader:dispatch` / `leader:stop` / `leader:getState` 在 `main.js` 均校验 `event.sender === leaderWindow.webContents`，主窗口只保留 `leader:openWindow` 与共享运行槽的 `group:stop`。
