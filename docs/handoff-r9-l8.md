# R9-L8 交付：二期群聊与模式界面

## 起因

R9-L8 负责落地二期项目群聊、协作模式切换与桌面 IPC 边界（对照 [round9-phase2-arch.md](round9-phase2-arch.md) §6 L8 行与 §6.1）。第 0 步先在本文件冻结了完整桌面 IPC 清单；针对前期核查发现的两个宿主接口缺口，经 Muse 16:04 裁定拆入前置行 **R9-L8H**（[handoff-r9-l8h.md](handoff-r9-l8h.md)）后，本行严格按 R9-L8H 交付末尾的方法签名表及 Muse 16:40 裁定完成桌面端 IPC、双窗 UI 与先红后绿测试。

在实施专项测试时还暴露了一个阻塞级投影缺陷：`project/member-views.js` 的 `taskThread()` 原用 `'task-' + (scope.taskId || scope.runId || 'project')` 拼接线程 ID，当 `taskId` 为 `pplan-member-*` 或 `work-prun-*` 时，`task-` 尾部的 `sk-` 与其后 ID 拼出 `sk-pplan-member-...` / `sk-work-prun-...`，误命中 `project/candidate-gate.js` 的 `openai_sk` 正则（`/sk-[A-Za-z0-9_-]{16,}/`），导致 `appendMissingBubbles()` 在写入 `bubble.rendered` 时报 `SENSITIVE_INPUT`、二期任务气泡全部无法落盘。按 Muse 16:40 裁定，不放宽凭证扫描，特许仅调整 `project/member-views.js` 的任务线程分隔符（改为 `'task:' + ...`）并补全零命中回归断言。

## 改了什么

- `main.js`：新增 `computeMemberBindingEpoch`、`sanitizeMemberPublicPayload` 与 `createProjectMemberIpcBridge`，按 §6.1 冻结清单注册 `projectMember:listDispatchable`、`projectMember:propose`、`projectMember:confirm`、`projectMember:answer`、`projectMember:setMode`、`projectMember:postChat`、`projectMember:readEvidence`、`projectMember:readView`、`projectMember:stop`、`projectMember:undo` 及 `projectMember:event` 推送；严格校验 sender、`spaceId !== 'casual'`、`selectionRevision`、通道 `sessionId`、`bindingEpoch`、对象版本与 `requestId`，主进程按入口写死老板身份（忽略并禁止透传任何 `actor/who/role/source` 与 `host/mcpServers/cwd/realPath`）；对齐 `leader:dispatch` 对 `pplan-member-*` 卡的绑定代次与模式版本校验；切群时立即退订旧空间防止迟到推送，退出前调用 `closeAllStores()` 释放成员库句柄；生产不传 `memberQuestionOptions`，不自开 `r9-members`，不把 `qoder` 加入 `providerIds`。
- `preload.js`、`leader-preload.js`：按白名单暴露 `projectMember*` IPC 与 `onProjectMemberEvent` 订阅桥（`leader-preload.js` 不暴露 `projectMemberPropose` 与 `projectMemberPostChat`）；源码不包含任何 MCP 端口、令牌或 `mcpServers` 配置。
- `index.html`：项目群聊视图新增二期协作条（`自动 / 群聊协作 / 各自独立` 模式切换、可派写手状态、`auto` 展开过程开关、`@成员派任务` 弹窗）、统一确认卡（来源/绑定代次/模式/目标/验收项/写手与复核池家族/测试指纹/「不支持反问」/上限/残余风险及确认/停止/撤销按钮）、纯文本项目群聊输入条，以及纯函数 `filterMemberBubblesForMode`、`buildMemberBubbleElement`、`applyMemberEvent`（严格 `textContent` 渲染、零 `<a>`、零 `<img>`、问题气泡标注「来自成员，未经核实」、仅宿主登记开放问题渲染「回答此问题」入口、普通输出无答复入口、支持「查看依据」及 `MEMBER_QUESTIONS_UNAVAILABLE` / `USE_QUESTION_ANSWER` / `CHAT_DAILY_LIMIT` 优雅提示）；同步加固 `onSwitchSpace` 与 `refreshLeaderEntry` 兼容性守卫避免污染 `R9K-1` 沙盒提取。
- `leader.html`：在项目栏增加协作模式选择器，新增二期统一确认卡 `#leader-member-card`、二期任务视图与开放问题纯文本面板 `#leader-member-tasks-panel`（标注「来自成员，未经核实」与「回答此问题」），接入 `onProjectMemberEvent` 作用域校验刷新。
- `project/member-views.js`（Muse 16:40 特许修改）：根因：`taskThread()` 的 `'task-'` 前缀与 `pplan-member-*`/`work-prun-*` 拼接后产生 `sk-` 子串误命中 `CREDENTIAL_SIGNATURES` 的 `openai_sk` → 修法：将 `taskThread()` 改为 `'task:' + (scope.taskId || scope.runId || 'project')`（不含 `'sk-'`）→ 回归用例：`R9-L8-2` 全量气泡及合成宿主 ID 零命中 `CREDENTIAL_SIGNATURES` 断言 + `test/r9-member-views.js`（18/18 通过）。
- `test/r9-member-ui.js`（新增）、`test/unit.js`（只加一行接入 `runR9MemberUiTests`）、`test/integration.js`（新增 1 条双窗二期项目群聊与模式 Electron 集成用例）。

## 验证

- **专项测试先红后绿**：`node test/r9-member-ui.js` 初始红灯 **0 passed, 6 failed**；完成代码与 Muse 裁定修补后转绿 **6 passed, 0 failed**（覆盖：生产 C 阶段 `MEMBER_QUESTIONS_UNAVAILABLE` 与无反问气泡、假成员反问时普通群聊返 `USE_QUESTION_ANSWER` 不恢复任务与 `@Qoder` 直派经专用入口写死 `owner` 回答并恢复交付、两窗并发确认/查看依据/撤销还原、三模式切换与 `filterMemberBubblesForMode`、伪造 `@`/纯文本零 `<a>` 零 `<img>`/聊天 50 条每日上限/MCP 零泄露、切群防迟到推送、`closeMemberStores` 后重启回放零外部调用、以及所有宿主线程/气泡 ID 零命中 `CREDENTIAL_SIGNATURES`）。
- **视图专项回归**：`node test/r9-member-views.js` **18 ok**。
- **全量单元测试**：`npm test` **469 passed, 0 failed**。
- **全量集成测试**：`env -u ELECTRON_RUN_AS_NODE npm run test:integration` **43 passed, 0 failed, 7 skipped**（含新增 `R9-L8 集成` 双窗测试，真机开关均未打开）。
- **边界核查**：真实模型调用 **0 次**；事件契约 v1（`project/member-events.js`）未改；`project/candidate-gate.js`、`project/run.js`、`leader.js`、`workers/`、`skills/`、`*.sb`、`docs/round9-phase2-arch.md` 均未改动。

---

## 第 0 步：冻结的完整桌面 IPC 清单（§6.1）

### 3.1 公共安全与作用域不变量（全入口强制生效）

1. **Sender 认证**：
   - 每个 `ipcMain.handle` 入口首先校验 `event.sender` 未销毁、`event.senderFrame === event.sender.mainFrame`，且严格匹配白名单窗口的 `webContents`（`mainWindow` 或 `leaderWindow`，复用 `isMainWindowSender` / `isLeaderWindowSender` / `isKnownWindowSender`）。
   - 不满足时直接返回 `{ ok: false, error: 'INVALID_SENDER' }`。
2. **Actor 身份写死（L7R-P3-7c）**：
   - 所有桌面 IPC 入口由主进程按入口固定构造 `actor = { id: 'owner', role: 'owner' }`，**绝不读取或透传** renderer 传入的 `actor`、`who`、`role`、`source` 等字段；若请求体携带伪造的 `actor` / `who` 字段，主进程直接忽略或拒收。
   - `leader` 身份只能来自宿主内负责人结构化通道（如 `leader.js` 内部调 `proposeMemberPlan`），任何桌面 IPC 不得触发 `role: 'leader'`。
3. **作用域与绑定代次校验**：
   - 二期 `projectMember:*` 入口仅限已绑定项目群（`spaceId !== 'casual'`），先经 `spacesManager.validateScope(payload.scope, { channel })` 校验当前选中群 `spaceId`、`selectionRevision` 及窗口对应通道的 `sessionId`（主窗核 `group` 通道、负责人窗核 `leader` 通道）。
   - 写操作及需要访问项目目录的入口额外校验群绑定健康度与绑定代次：`meta.bindingStatus === 'ok'` 且 `bindingEpoch`（与宿主按 `projectId:dev:ino` SHA-256 前 6 字节计算的 `bindingEpoch` 一致）；若调用方传入 `bindingEpoch` 或 `folderId` 与当前绑定不一致，或异步/原生弹窗返回后作用域已变更，一律返回 `STALE_CONTEXT` / `STALE_REVISION` / `BINDING_CHANGED`。
4. **写操作 `requestId` 幂等与格式校验**：
   - 所有写操作入口（`propose`、`confirm`、`answer`、`setMode`、`postChat`、`stop`、`undo`）必须提供合法的非空字符串 `requestId`（整串匹配 `/^[A-Za-z0-9_.:-]{1,128}$/`，不含控制字符与换行）；缺省或非法直接返回 `{ ok: false, error: 'INVALID_REQUEST_ID' }`。
   - 相同作用域与 `requestId` 的幂等语义由下游宿主/事件库（JCS + SHA-256 回执索引）保证。
5. **受限载荷与禁传字段**：
   - renderer 仅可提交项目内 ID、版本号、`requestId` 及限长纯文本表单字段（`goal`、`acceptance`、`answer`、`text`）。
   - 严禁 renderer 提交或覆盖磁盘路径、`cwd`、CLI 会话 ID、`host`、`mcpServers`、工具/权限白名单、测试命令覆盖（负责人来源）或预算上限覆盖。
6. **MCP 端口与令牌零泄露**：
   - 本地反问 HTTP MCP 端口、Bearer 令牌及含二者的配置对象严禁出现在任何 IPC 请求、响应、错误 `detail`、`projectMember:event` 推送、preload 桥或 renderer 状态中；测试须显式断言跨 IPC/preload/renderer 零出现。
7. **R9-L8H 宿主边界（Muse 16:04 裁定）**：
   - `main.js` 永不自行打开 `r9-members` 目录、永不把 `'qoder'` 加入 `providerIds` / `memberIds`、永不直接向 `events.jsonl` 写执行期事实事件。
   - 视图读取、依据鉴权读取、聊天消息写入、缺失气泡补写、事件订阅及可派写手列表查询，全部通过 R9-L8H 在 `projectManager`（并经 `leader.js` 透传）暴露的宿主方法执行。
8. **阶段 C 口径（门控通过前默认）**：
   - 生产环境 `main.js` 不传入 `memberQuestionOptions`；真实 Qoder 运行不产生反问气泡，普通模型输出不渲染「回答此问题」入口。
   - 开放问题（假成员 / 已登记问题场景）气泡以纯文本渲染并固定标明「来自成员，未经核实」，禁止自动生成可点链接、禁止加载远程图片。
   - 有开放问题时气泡显示「回答此问题」入口，直接在普通群聊发送消息**不会**恢复任务并提示使用该入口；生产中 `projectMember:answer` 因门控未开返回 `MEMBER_QUESTIONS_UNAVAILABLE` 时，界面须优雅展示不可用提示而不崩溃或误导恢复。

---

### 3.2 冻结 IPC 总表（Invoke + Push + 现有项目入口 §6.1 对齐）

> 注：表中「下游宿主入口」所列 `projectManager` / `leader` 新方法名将在 `R9-L8H` 完成后按 `docs/handoff-r9-l8h.md` 末尾的方法签名表严格对齐，本表冻结的是桌面 IPC 通道名、Preload 暴露名、Sender 白名单、全套作用域/版本/`requestId` 校验规则及主进程写死 `actor` 约束。

| 序号 | IPC 通道名 | Preload 暴露 | 允许 Sender | 作用域与绑定代次校验 | 对象归属 / 版本 / `requestId` 校验 | 写死 Actor 与下游宿主动作 |
|---|---|---|---|---|---|---|
| 1 | `projectMember:listDispatchable`（读） | `window.api.projectMemberListDispatchable(scope)`（`preload.js`）<br>`window.leaderApi.projectMemberListDispatchable(scope)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId` 非 `casual`、`selectionRevision`、对应通道 `sessionId`），核对绑定状态与 `bindingEpoch` | 只读查询，无需 `requestId`；若传 `bindingEpoch` 须与当前绑定一致 | 无写操作；调 L8H 暴露的 `listDispatchableMembers(spaceId)` 返回可派写手列表与模式摘要（群文本 `memberIds` 仍不含 `qoder`） |
| 2 | `projectMember:propose`（写） | `window.api.projectMemberPropose(payload)`（`preload.js`） | 仅 `mainWindow`（老板项目群直接 @ 派活入口） | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、`group` `sessionId`）；核 `meta.bindingStatus === 'ok'` 及 `bindingEpoch` | 校验 `requestId`；校验 `memberId`（`@openai`/`@Codex` 返 `UNSUPPORTED_DIRECT_MEMBER`，仅认 `'qoder'`）、`expectedModeRevision === currentMode.modeRevision`、限长纯文本 `goal` / `acceptance`；可选 `chatMessageIds` 须全部属于当前 `spaceId` 当前群聊消息且非伪造片段，缺项或越群即拒；拒绝任何 `actor`/`host`/`mcpServers`/路径覆盖字段 | 主进程写死 `actor = { id: 'owner', role: 'owner' }`；调 `rt.leader.proposeDirectMemberTask(sanitizedPayload, { spaceId, sessionId, actor })`（进入 `member-dispatch.js` 同一确认卡，不经聊天文字解析） |
| 3 | `projectMember:confirm`（写） | `window.api.projectMemberConfirm(payload)`（`preload.js`）<br>`window.leaderApi.projectMemberConfirm(payload)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、对应通道 `sessionId`）；核 `meta.bindingStatus === 'ok'` 及 `bindingEpoch`；任何异步/弹窗后重验 scope 与 `bindingEpoch` | 校验 `requestId`；校验 `planId`（`pplan-member-*`）、整数 `revision >= 1`、整数 `expectedModeRevision`（须匹配当前模式版本）；拒绝 `actor`/`testCommand`（对 leader 来源）等越权覆盖；同卡重复确认返回原任务，两窗争用返回 `BUSY` | 主进程写死 `actor = { id: 'owner', role: 'owner' }`；若独立复核暂不可用走原生二次确认并重验 scope；调 `rt.leader.confirmMemberTask({ planId, revision }, { spaceId, sessionId, actor })`，返回前脱除内部非公开字段（如 `done`） |
| 4 | `projectMember:answer`（写） | `window.api.projectMemberAnswer(payload)`（`preload.js`）<br>`window.leaderApi.projectMemberAnswer(payload)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、对应通道 `sessionId`）；核 `meta.bindingStatus === 'ok'` 及 `bindingEpoch` | 校验 `requestId`；校验非空 `questionId`、阻塞 `eventId`、整数 `questionRevision >= 1`；校验 `answer` 为非空合法 Unicode 纯文本且 UTF-8 ≤ 64 KiB；拒绝前端指定 `answererRole`/`actor` | 主进程写死 `actor = { id: 'owner', role: 'owner' }`；调 `rt.leader.answerMemberQuestion(...)`（生产 C 阶段门控未开固定返 `MEMBER_QUESTIONS_UNAVAILABLE`，界面优雅提示，普通群聊消息绝不路由至此） |
| 5 | `projectMember:setMode`（写） | `window.api.projectMemberSetMode(payload)`（`preload.js`）<br>`window.leaderApi.projectMemberSetMode(payload)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、对应通道 `sessionId`）；核 `meta.bindingStatus === 'ok'` 及 `bindingEpoch` | 校验 `requestId`；校验 `mode` 属封闭集合 `['auto', 'group', 'independent']`；校验整数 `modeRevision`（须等于当前模式版本，否则 `STALE_REVISION`） | 主进程写死 `actor = { id: 'owner', role: 'owner' }`；调 `rt.leader.setMemberMode({ mode, modeRevision, requestId }, { spaceId, sessionId, actor })`（零模型调用；成功后补齐缺失气泡并向已授权当前作用域窗口推送更新） |
| 6 | `projectMember:postChat`（写） | `window.api.projectMemberPostChat(payload)`（`preload.js`） | 仅 `mainWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、`group` `sessionId`）；核 `meta.bindingStatus === 'ok'` 及 `bindingEpoch` | 校验 `requestId`；校验 `threadId`（安全 ID）、整数 `threadRevision >= 0`、`memberId` 须属当前群已选文本成员（严禁 `'qoder'` 或伪造 ID）；校验纯文本 `text` 非空且限长；聊天侧禁用全部项目工具并执行项目级每日调用/费用上限；若当前任务存在开放问题，普通聊天消息不恢复任务并在响应附带使用「回答此问题」入口的提示 | 主进程写死 `actor = { id: 'owner', role: 'owner' }`；调 L8H 暴露的 `postChat(...)`（写 `chat.posted` + `appendMissingBubbles` + `role=chat` 独立文本对话并计入用量账本） |
| 7 | `projectMember:readEvidence`（读） | `window.api.projectMemberReadEvidence(payload)`（`preload.js`）<br>`window.leaderApi.projectMemberReadEvidence(payload)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、对应通道 `sessionId`）与当前 `bindingEpoch` | 只读查询；校验非空 `eventId`、`kind` 属封闭白名单 `['log', 'tree', 'diff', 'findings', 'checkpoint', 'snapshot']`、可选 `runId` 作用域匹配；严禁传入文件路径、`sourceId` 或 `record` | 主进程按窗口授权调 L8H 暴露的 `readEvidence(...)`（遵循 §4.3：跨群、同群跨运行、越权与不存在统一返回 `{ ok: false, reason: 'unavailable' }`；命中已删略/过期/缺失记录返回对应墓碑） |
| 8 | `projectMember:readView`（读） | `window.api.projectMemberReadView(payload)`（`preload.js`）<br>`window.leaderApi.projectMemberReadView(payload)`（`leader-preload.js`） | `mainWindow \| leaderWindow` | 校验 `scope`（`spaceId !== 'casual'`、`selectionRevision`、对应通道 `sessionId`）与当前 `bindingEpoch` | 只读查询；校验 `view` 属封闭集合 `['chat', 'task', 'both']`、可选 `taskId` 与安全整数 `throughSeq`；返回投影视图（`task` / `chat`、`lastSeq`、`mode`、`modeRevision`、开放问题摘要、待确认成员卡、可派写手状态），并在主进程登记/刷新该窗口在当前 `(spaceId, selectionRevision, bindingEpoch)` 下的事件推送订阅 | 调 L8H 暴露的 `readView(...)`（基于 `member-views.js` 纯函数重建，外部调用计数为零；出站前做 MCP/凭证脱敏检查） |
| 9 | `projectMember:event`（主→渲染推送） | `window.api.onProjectMemberEvent(cb)`（`preload.js`）<br>`window.leaderApi.onProjectMemberEvent(cb)`（`leader-preload.js`） | `mainWindow \| leaderWindow`（仅已鉴权且订阅作用域仍匹配的窗口） | 推送前重验目标窗口未销毁、当前 `spacesManager.getSelection()` 的 `spaceId` 与 `selectionRevision` 及当前 `bindingEpoch` 与事件一致；切群时立即失效旧订阅，迟到事件绝不推送至错误项目群窗口；renderer 侧收到事件亦双重核对 `ev.spaceId === currentSpaceId` 与 `ev.bindingEpoch` | 携带 `spaceId`、`selectionRevision`、`bindingEpoch`、`seq`、`lastSeq`、`viewDelta` / `task` / `chat` / `mode` / `modeRevision`；出站过滤并断言不含 MCP 端口、Bearer 令牌与任何密钥 | 由主进程桥接 L8H `subscribe(...)`；切群或重绑时取消旧回调并通知前端重置投影游标 |
| 10 | 现有项目确认、停止、撤销入口（§6.1 对齐） | `window.leaderApi.dispatch` / `stop` / `previewUndo` / `undoRound`（`leader-preload.js`）及按需复用的停止/撤销入口 | `leader:dispatch` / `stop` / `previewUndo` / `undoRound` 维持 `leaderWindow`；若主窗提供成员任务停止/撤销入口须同时校验 `mainWindow` | 全入口校验 `scope`（`spaceId`、`selectionRevision`、对应通道 `sessionId`）与 `meta.bindingStatus === 'ok'`、`bindingEpoch`；弹窗返回后重验 scope 与 `bindingEpoch` | `leader:dispatch` 校验 `planId`、`revision`（兼容二期 `pplan-member-*` 卡并在确认前刷复核状态/重验作用域）；`stop` 校验 `runId`（及尝试代次 `attempt`）；`previewUndo` / `undoRound` 校验 `runId` / `round` / `checkpointId` / `projectVersion`，强制原生确认与冲突检测 | 写死 `actor = { id: 'owner', role: 'owner' }`；调用 `rt.leader` / `projectManager` 对应确认、停止与撤销接口（二期成员卡确认统一走 `confirmMemberTask` / `dispatchProjectDraft`，由 L8H 落对应事实事件） |

---

### 3.3 后续衔接说明（待 R9-L8H 完成后执行）

1. 本文件第 0 步冻结完成后，**暂停修改任何代码**，等待 **R9-L8H** 完成并交付 `docs/handoff-r9-l8h.md`。
2. `R9-L8H` 待验收/完成后，重读 `docs/handoff-r9-l8h.md` 末尾的方法签名表及可能同步更新的 `main.js` / `leader.html` / `test/integration.js` / `test/unit.js`，再依次实现：
   - `main.js`、`preload.js`、`leader-preload.js` 的 IPC 与窗口作用域校验；
   - `index.html`、`leader.html` 的项目群聊、协作模式切换、@ 派活与纯文本气泡/开放问题/依据查看 UI；
   - `test/r9-member-ui.js`（先红后绿）与 `test/integration.js`、`test/unit.js`（仅加一行）。
3. 全部 `npm test` 与 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 通过且补充本文件最终「改了什么 / 验证」记录后，再将 `tasks/BOARD.md` 中 R9-L8 行状态改为 `待验收`。
