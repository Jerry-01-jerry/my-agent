# R9-L8R 异厂复核：二期派工链合并

- 执行者：WorkBuddy · GLM-5.4（接手本对话中 Kimi 被限频打断的复核；与写手 GPT、Gemini 异厂）
- 日期：2026-11-27
- 结论：**不通过（待裁定）**。未发现 P0；有 1 条 P1：问题转交后，任务投影仍向界面提供旧的 `questionRevision`，专用答复入口必然拒绝新答复者。另有撤销/停止事实落盘、异步 IPC 重验和未确认卡跨进程恢复等缺口。
- 分级汇总：**P0 × 0；P1 × 1；P2 × 4；P3 × 4**
- 标注规则：**「沿用 Kimi 已查」**表示直接采用接手前已经读取、实跑的结果；**「GLM 复核确认」**表示本次按需核对后确认。未做临时副本变异，所有“删掉后会不会红”均为代码推演。

## 起因

R9-L4G、R9-L7、R9-L7F、R9-L8H、R9-L7H（GPT 写）与 R9-L8（Gemini 写）已交付，本行对合并后的派工链做只读异厂复核：两种来源是否真正同卡同树，桌面 IPC、反问宿主、事实事件、双视图和撤销是否仍符合二期架构及冻结 IPC 清单。Kimi 已读取六份交付、架构指定章节和主要实现，并实跑 4 条允许的命令；GLM 不从头重读，补齐行内 ①–⑨。

## 改了什么

- 新增本报告 `docs/review-r9-phase2-dispatch.md`。
- 仅把 `tasks/BOARD.md` 中 R9-L8R 的状态格改为「待验收」。
- 未修改任何代码、测试或其他文档；未联网、未读取 `.env` 或任何凭证文件；未发起真实模型调用。

## 一、行内 ①–⑨ 逐条结论

| 项 | 结论与标注 | 证据、限制 |
|---|---|---|
| ① 两种来源同卡同冻结树，L7R-P1 是否关闭 | **主路径关闭；沿用 Kimi 已查。** | 负责人真实结构化输出在 `project/run.js:3196-3207` 进入 `proposeMemberTask`，老板 @ 直派在 `main.js:879-882` 进入同一宿主提案；两者最终都走 `project/member-dispatch.js:84-155` 和 `project/run.js:3656` 起的同一执行链。`run.js:3674-3675` 已拒绝旧路绕开成员卡，`:4254-4260` 在测试后、每次复核前和发布前复验同一 `treeHash`，`:4597` 再比发布树。旧 Codex 入口保留，`@Codex` 仍拒直派。直接提案的测试/轮数透传另见 P3-1。 |
| ② actor 是否处处由主进程写死 | **符合；沿用 Kimi 已查。** | `main.js:865-877、920-922、952-960、985-987、1016-1022` 均自行构造净化载荷，不转发 renderer 的 `actor/who/role/source`。`leader.js:3091-3098` 仅从宿主内部入口动作；负责人身份只来自结构化模型输出。`project/run.js:1598-1599、3651、5783-5784` 固定 owner/leader。现有伪造 actor 用例有内容断言。 |
| ③ IPC 作用域、代次、对象版本、requestId 与冻结清单逐条一致 | **不一致；GLM 复核确认。** | sender、群选择、会话、绑定代次及输入净化的主框架存在，但确认/答复缺少 await 后重验，旧 `leader:dispatch` 成员卡路径把本应必需的模式版本设为可选且不要求 `requestId`（P2-3）；停止缺尝试代次（P2-2）；问题转交后的对象版本错误（P1-1）。撤销有原生确认后的 `stillCurrent()`，未把它误报为同一缺口。 |
| ④ MCP 端口/令牌不进 IPC、preload、renderer | **当前 C 阶段未发现泄露；出站清洗有防御性缺口；GLM 复核确认。** | `workers/index.js:165-176` 的 `ASK_A1_OPEN=false`，`mcpServers` 恒为 `[]`；`run.js:1601-1603、2182-2183、4206` 保持生产休眠并显式传空配置。`main.js:594、638-642` 拒收顶层宿主/MCP 字段，preload 只有白名单调用。裸端点、数值 `port` 等清洗不完整见 P3-3；这不是当前已发生泄露。 |
| ⑤ 单写者、事实由 run.js 在一期提交后追加、契约 v1 | **主框架符合，撤销/停止顺序不符合；GLM 复核确认。** | `run.js:1606-1661` 由项目管理器唯一持有事件/证据库，`member-events.js:466` 的 `WRITER_ACTIVE` 阻止第二写者；main 不直接写事实。测试、复核、发布事件位于对应提交点之后。问题：`undo.requested` 在文件恢复后才追加，`cancel.requested` 全文件没有写入点（P2-1、P2-2）。当前动作/角色与 v1 清单一致；本行没有历史基线，不能独立证明文件“从未被改”。 |
| ⑥ 暂停→放锁→恢复→reassign、跨重开一次授权、生产 C 休眠 | **宿主实现与实跑符合；转交投影另有 P1；GLM 复核确认。** | `member-questions.js:214-320` 与 `run.js:2006-2170` 先停机冻结、落 `run.paused` 后放锁；恢复时重验基线/卡/树/预算，换树返回 `reassign`。`run.js:2120-2138` 先持久化 `effect.intended` 再授权，`test/r9-member-host.js:157-176` 覆盖关闭及新建宿主后仍只授权一次。生产 `main.js` 不传 `memberQuestionOptions`。转交后界面版本错误见 P1-1。 |
| ⑦ 双视图及测试-复核-发布同树、撤销顺序 | **同树符合，撤销顺序不符合；GLM 复核确认。** | 同树证据见 ①。任务/群聊都从 `events.jsonl` 重建，`test/r9-member-ui.js:1033-1047` 验证关闭再重开事件库后的状态、顺序和文案一致。撤销在 `run.js:5683` 先恢复文件，`:5691-5703` 才追加请求/完成/失效事件，有崩溃分叉窗口（P2-1）。该回放用例只重开事件库，未覆盖整管理器重建后的未确认卡（P2-4）。 |
| ⑧ 宿主线程/气泡 ID 不命中凭证正则 | **宿主生成 ID 符合；沿用 Kimi 已查。用户线程输入另有 P3-2。** | `member-views.js:35-43、97-100` 已使用 `task:`、`q-` 和 `b-`，不再由 `task-` 与任务 ID 拼出 `sk-`。`test/r9-member-ui.js` 的 R9-L8-2 对实际线程和气泡 ID 逐项断言零命中，实跑通过。`postChat` 的 renderer 自定义线程 ID 未在 IPC 先做安全字符限制，但事件库会拒绝凭证形态，未见落盘泄露。 |
| ⑨ 测试是否假绿 | **4 组全绿，但至少 5 类变异可保持绿色；沿用 Kimi 实跑结果，GLM 复核确认推演。** | 结果见第三节。删除关键树校验、负责人生产入口或 actor 写死会被现有用例捕获；删除/扰乱异步重验、撤销前请求事件、转交版本同步、停止尝试校验则没有对应用例。未实际执行变异。 |

## 二、新问题与修法

### P1（验收前须处理，或由 Muse 明确裁定归属）

**L8R-P1-1 问题转交后投影不更新 `questionRevision`，新答复者通过界面必然得到 `STALE_QUESTION`。〔GLM 复核确认；代码推演〕**

- **根因：** `project/member-questions.js:193-196` 转交时把版本写成 `q.revision + 1`，问题读取函数也在 `:93-95` 采用新版本；但 `project/member-views.js:248-254` 处理 `question.rerouted` 时只更新 `answererId/deadline/reroutedSeq`，没有更新 `question.questionRevision`。
- **触发链：** 负责人转交给老板 → 事件中版本为 2 → `buildTaskView()` 仍输出 1 → `main.js:777-796` 的 `extractOpenQuestions()` 原样返回 1 → `index.html:3211-3217`（负责人窗同样见 `leader.html:2285-2291`）提交版本 1 → `member-questions.js:176` 在确认答复者后执行 `revision !== q.revision`，返回 `STALE_QUESTION`。
- **影响：** 转交后的老板知道自己是答复者，却无法通过正式 UI 回答，任务只能等待超时或人工重派。不是宿主授权错误，而是投影给错对象版本，直接破坏架构 §3 第 3–4 步。当前生产 C 阶段真实 Qoder 不产生反问，故不表述为现行真实用户故障；但它是本阶段明确要求验收的假成员转交链，建议按 P1 处理或由 Muse 降级。
- **为何现有测试没抓到：** `test/r9-member-questions.js:267-277` 只在转交后验证期限、旧答复者和到期，没有完成一次新答复者成功回答；`r9-member-ui.js` 的成功回答用例没有转交。
- **修法：** 在 `member.answered` 之前的投影状态中于 `question.rerouted` 分支同步 `question.questionRevision = event.host.questionRevision`，并保持转交事件序号用于状态判定。
- **回归：** 用真项目管理器和假成员完成“转交 → `readView('both')` 断言版本 2 → 通过 `projectMember:answer` 由 owner 成功答复 → `resume` 返回 `resumed` → 仅一个 `run.resumed`”。同时断言旧负责人答复被拒、转交前回放仍显示版本 1。

### P2（不阻塞安全边界，建议验收前明确归属）

**L8R-P2-1 撤销先改项目文件，后追加 `undo.requested`，崩溃会留下“已撤销但事实仍有效”的日志。〔GLM 复核确认；代码推演〕**

- `project/run.js:5683` 已调用 `snapshotUndoRound()` 恢复文件，`:5686-5690` 修改内存状态，直到 `:5691-5703` 才追加 `undo.requested → undo.finished → result.invalidated`。在文件提交后、事件追加前退出，任务/群聊视图仍可把旧发布和复核当作有效依据。
- 修法：取得撤销锁并校验目标后，先持久化 owner 的 `undo.requested`；请求落盘失败则不恢复。成功提交后再追加 `undo.finished` 与 `result.invalidated`，失败则记录对应结果并保留可恢复依据。补“恢复前/恢复后崩溃 + 重开事件库”的故障注入用例。现有 `r9-member-host-api.js:139-152` 只验证成功顺序。

**L8R-P2-2 停止链不追加 `cancel.requested`，且 IPC 不校验尝试代次。〔GLM 复核确认；代码推演〕**

- `project/run.js:3917-3931、5729-5745` 只中止运行；全文件没有 `cancel.requested` 的追加点。正常收尾会有 `run.failed/run.finished`，但在停止后、最终总结前退出，就没有 owner 停止事实。
- `main.js:1108-1120` 仅校验 `runId`，没有按冻结清单校验 `attempt`；`requestId` 只验格式，未传给宿主形成持久请求。
- 修法：主进程校验 `runId + attempt + requestId`，宿主在停止前以稳定键追加 `cancel.requested`，完成回收后再写终态；旧 attempt 必须返回 `STALE_REVISION`。补事件顺序和迟到停止请求用例。

**L8R-P2-3 冻结 IPC 清单的异步重验与旧确认入口约束未完全落实。〔GLM 复核确认；代码推演〕**

- `main.js:920-933` 的成员确认在 `await confirmMemberTask()` 后直接通知并返回，没有再调用 `ctx.stillCurrent()`；`:952-966` 的答复同样缺少 await 后重验。旧 `leader:dispatch` 成员路径 `:1932` 也在 await 后直接返回。宿主的绑定/模式 `isCurrent()` 能阻止部分旧卡执行，但不能替代 IPC 返回与推送前的会话/选择重验。
- 同一旧入口 `main.js:1919-1932` 只在 renderer 提供了 `expectedModeRevision` 时才比较，且净化载荷丢弃 `requestId`，与“成员卡模式版本校验、所有写操作必须有 requestId”的冻结清单不一致。
- 修法：所有 await/原生弹窗返回后统一重验 sender、`spaceId/selectionRevision/sessionId/bindingEpoch`；旧成员卡确认强制 `expectedModeRevision` 与合法 `requestId` 并传给宿主。补“确认/答复挂起时切群或换绑定”和“旧入口缺模式版本/ requestId”的用例。

**L8R-P2-4 未确认卡不能仅凭事件在整进程重建后恢复。〔GLM 复核确认；代码推演〕**

- 草稿和确认回执只存在 `project/member-dispatch.js:42-45` 的内存 Map；直接卡缓存也只在 `main.js:602、722-725`。`run.js:1855-1864` 虽落了 `draft.proposed/approval.requested`，但 `cardRef` 证据载荷只有 `label`，完整写手、复核池、能力和测试指纹没有可重建内容。新建管理器后，事件还在，但原卡无法按事件恢复。
- `test/r9-member-ui.js:1038-1047` 只关闭并重开事件库，调度器、草稿 Map 和 IPC 缓存都未重建，因此不能证明架构 §4 的“草稿以事件为权威、两视图只凭事件重建”。
- 修法：持久化并按事件重建完整待确认卡（含版本、来源、模式、能力、复核池、测试指纹和限额），或在启动时确定性关闭不可恢复草稿并给结构化提示；若选择后者，需同步修订“事件权威”口径。补新建项目管理器及 bridge 后的未确认卡回放用例。

### P3（以后修或明确契约）

**L8R-P3-1 老板直派可透传测试命令和轮数，超出冻结载荷白名单。〔GLM 复核确认〕**

- `main.js:875-876` 把 renderer 的 `testCommand/maxRounds` 放进提案，`run.js:3609-3619` 对 owner 来源采用这些值。卡面会显示并需 owner 确认，因此不是隐蔽执行；但与 handoff-r9-l8 第 0 步“仅限表单文本，预算覆盖禁传”不一致。
- 修法：若产品确需老板填写，修订冻结清单并明确白名单；否则删除这两项透传，统一由宿主基线产生。补“越权字段被忽略或拒收、卡仍用已验收命令与默认轮数”的断言。

**L8R-P3-2 `postChat` 自定义线程 ID 未执行安全 ID 规则。〔GLM 复核确认〕**

- `main.js:1006-1009` 只检查非空和长度；`member-events.js:198-200` 的通用 ID 规则较宽。形似 `sk-...` 的输入最终会由 `checkSensitive()`（`:359-363`）拒收，不会形成宿主泄露，但不符合冻结清单的“安全 ID”前置约束。
- 修法：IPC 先限制为约定字符集与长度，并对凭证签名做 fail-closed 检查；补零事件落盘断言。

**L8R-P3-3 MCP 出站清洗没有覆盖所有端口表现。〔GLM 复核确认〕**

- `main.js:544-545` 只识别 `http(s)://127.0.0.1:<port>`，`:594` 也未禁止通用 `port` 键；裸 `127.0.0.1:51234`、`localhost:端口` 或 `{config:{port:51234}}` 可穿过净化器。当前 C 没有这些配置的生产者，且现有 MCP 零泄露用例通过，所以定为防御性 P3。
- 修法：A1 接线前扩充键名和裸端点规则，并让任意宿主错误文本都走同一净化；补上述三形态及 IPv6/localhost 回归，保持令牌字面量清洗。

**L8R-P3-4 有活动运行时，上一运行的部分依据会被误判无权。〔GLM 复核确认〕**

- `main.js:1042-1050` 始终优先选择 `activeRun.runId`；renderer 明确请求 `lastRun.runId` 时也会因不等于该值而返回 `unavailable`，即便该运行就是界面正在查看的历史任务。
- 修法：按事件所属运行和当前窗口授权集合解析 `runId`，只允许当前活动或最近已结束运行，不做跨群/跨任意运行放宽；补“活动运行中查看上一运行证据”的用例。

## 三、实跑与假绿推演

### 3.1 实跑结果（沿用 Kimi 已查；GLM 未重复执行）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `node test/r9-member-ui.js` | **6 passed, 0 failed** | 0 |
| `node test/r9-member-host.js` | **6 passed, 0 failed** | 0 |
| `node test/r9-member-host-api.js` | **5 passed, 0 failed** | 0 |
| `node test/r9-dispatch.js` | **14 passed, 0 failed** | 0 |

未运行 `npm test` 或集成套件：本行明确只允许上述 4 条命令。交付文件里的全量数字仅作背景，本报告不将其列为独立实跑结果。

### 3.2 变异推演（均未实际修改代码）

| 推演变异 | 预期 | 依据 |
|---|---|---|
| 删除 `checkMemberTree()` 调用 | **会红** | `r9-dispatch.js:301-305` 明确断言换树后零复核、零发布及总结文案。 |
| 删除负责人真实 `memberProposal` 生产入口 | **会红** | `r9-dispatch.js:192-245` 走真实起草入口，断言来源、卡 ID 和仅启动一次。 |
| 删除答复入口 actor 写死 | **会红** | `r9-member-ui.js` 伪造 leader actor 后仍要求 owner 答复成功，且气泡 speaker 为 owner。 |
| 删除 `reserveLeaderCall` 的持久意图查重 | **会红** | `r9-member-host.js:173` 在原宿主再次调用时要求 `null`，并断言意图只有一条。 |
| 删除转交后的版本同步（当前已缺失） | **仍全绿** | 没有转交后成功回答的 UI/宿主用例，对应 P1-1。 |
| 把 `undo.requested` 继续后移或省略 | **仍全绿** | 成功用例只检查最终顺序，没有恢复文件后崩溃的窗口，对应 P2-1。 |
| 删除确认后的 `stillCurrent()`（当前已缺失） | **仍全绿** | 没有确认挂起时切群的用例，对应 P2-3。 |
| 删除停止 attempt 校验（当前已缺失） | **仍全绿** | 没有迟到停止请求或 `cancel.requested` 断言，对应 P2-2。 |
| 重建整个管理器后读取未确认卡 | **当前未覆盖** | 现有重启回放只重开事件库，对应 P2-4。 |

## 四、范围与未独立验证项

- GLM 接手后只按需复核了旧复核基线、转交/视图测试、事件 ID 与敏感扫描、preload 白名单、UI 回放夹具和停止/撤销调用点；其余沿用 Kimi 在本对话已读取的行号与结果。
- 没有把 4 组全绿解释为无缺陷：上述 P1/P2 均位于未覆盖的竞态、崩溃窗口或跨层版本链。
- 未独立验证历史文件是否“从未修改”、全量单测/集成数字及真实 Qoder 真机行为；这些不在本行允许执行范围内。
- 本复核未修改代码，修法仅供 Muse 分派后续修复行。
