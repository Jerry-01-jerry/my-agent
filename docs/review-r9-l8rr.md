# R9-L8RR 只读短复核：R9-L8RF 修复

- 执行者：WorkBuddy · GLM-5.4（与写手 GPT 异厂）
- 日期：2026-11-27
- 结论：**通过（待验收）**。L8R 的 P1-1、P2-1～P2-4、P3-1/2/4 共 8 项均已真关闭，未发现修法引入 P0/P1；有 1 条 P2 需 Muse 裁定取舍，另有 7 条 P3。
- 分级汇总：**P0 × 0；P1 × 0；P2 × 1；P3 × 7**
- 标注规则：**「实跑」**表示本行跑了允许的命令并看到结果；**「读码」**表示逐行读了代码；**「推演」**表示未改代码、只按代码推断。本行未做任何变异（只读），「删掉后会不会红」全部是推演。

## 起因

R9-L8RF（GPT）按 `docs/review-r9-phase2-dispatch.md` 修了二期派工链的 1 条 P1、4 条 P2 和 3 条 P3，本行在 Muse 验收前做异厂只读短复核：逐项核对是否真关闭、修法有没有带来新问题，重点盯 P2-1 是否守裁定 D-4、P2-4 用的 `draft.closed` 是不是契约 v1 原有动作、以及新测试是否假绿。

## 改了什么

- 新增本报告 `docs/review-r9-l8rr.md`。
- 仅把 `tasks/BOARD.md` 中 R9-L8RR 的状态格改为「待验收」。
- 未修改任何代码、测试或其他文档；未联网、未读取 `.env` 或任何凭证文件；未发起真实模型调用。

## 一、实跑结果

只跑了行内允许的 5 条命令，各跑一遍确认退出码（第一遍经管道只看了尾部，又跑了一遍取真实退出码）。

| 命令 | 结果 | 退出码 |
|---|---|---|
| `node test/r9-l8rf.js` | **8 passed, 0 failed** | 0 |
| `node test/r9-member-ui.js` | **6 passed, 0 failed** | 0 |
| `node test/r9-member-host.js` | **6 passed, 0 failed** | 0 |
| `node test/r9-member-host-api.js` | **5 passed, 0 failed** | 0 |
| `node test/r9-dispatch.js` | **14 passed, 0 failed** | 0 |

没有跑 `npm test` 和集成套件（本行不在允许范围）；交付文件里的 477 / 43+7 本报告不当作独立实跑结果。

## 二、逐项核对

| L8R 编号 | 是否关闭 | 证据（文件:行号） | 标注 |
|---|---|---|---|
| P1-1 转交后投影版本不同步 | **已关闭** | `project/member-views.js:252` 在 `question.rerouted` 分支写入 `question.questionRevision = event.host.questionRevision`；回放按 `throughSeq` 截断，所以旧版本仍读出 1。`project/run.js:5933` 对外暴露既有问答服务的转交方法，`member-questions.js` 未动（修改时间 13:20）。回归 `test/r9-l8rf.js:71-91` 走真宿主转交 → IPC 读到版本 2 → 旧版本回放为 1 → 旧答复者 `NOT_ANSWERER` → owner 经 IPC 答复成功 → 恢复 → 只有一条 `run.resumed`。 | 读码 + 实跑 |
| P2-1 撤销事实落盘顺序 | **已关闭，守 D-4** | 顺序未改：`project/run.js:5804` 先做一期恢复，`:5812-5817` 才追加事件（一期提交在前）。补写在 `reconcileMemberStores`（`:1963-1980`）：事件库打开或绑定代次变化时，对每条未失效的成功发布，读一期私有快照与撤销日志（`completedMemberUndo`，`:1902-1921`），确认一期已完成后补写。以一期为准的依据：`project/snapshot.js:941` 建日志时 `completedAt: null`，`:997` 全部操作完成后才置值，且经 `:173-174` 原子写，不存在「恢复到一半被当成已撤销」的窗口。幂等三道键：`undo.requested` 按快照 ID 查重且用稳定 requestId `undo-<快照ID>`（`:1927-1933`）；`undo.finished` 按父事件查重（`:1935`）；`result.invalidated` 按目标事件查重（`:1940`）。回归 `test/r9-l8rf.js:93-123` 在三个追加点各注入一次失败，断言文件已恢复、三条事件顺序与因果链正确、重开两次不重复。 | 读码 + 实跑 |
| P2-2 停止缺尝试代次与取消事实 | **已关闭** | `main.js:1144-1152` 校验 `runId + attempt + requestId`，旧代次返回 `STALE_REVISION`；`project/run.js:5847-5849` 宿主侧再校验一次，`:5850-5862` 停止前追加 `cancel.requested`。旧群聊停止入口 `main.js:1847-1848` 与负责人窗停止入口 `:2004-2005` 遇到成员任务都转同一入口。界面传宿主给的代次：`index.html:2803`、`:3196-3202`，`leader.html:2137`。回归 `test/r9-l8rf.js:125-147`。备注：界面路径的 requestId 由渲染层给、不是宿主稳定键，去重靠内存里的 `run.cancelled`；只有无 requestId 的旧调用才用稳定键 `cancel-<runId>-<round>-<attempt>`。进程内效果等价，运行不跨进程存活，不算缺陷。 | 读码 + 实跑 |
| P2-3 await / 弹窗后重验、旧确认入口 | **已关闭** | `main.js:681-694` 的 `stillCurrent()` 重验发送者、会话、群选择、绑定代次、运行时与文件夹；`:826-834` 的 `checkedMemberResult` 统一包裹名单、提案、确认、答复（`:839`、`:904-908`、`:943-947`、`:977-987`），撤销弹窗返回后也走它（`:1185-1191`）；推送前 `:750-751` 检查订阅是否仍有效。旧 `leader:dispatch` 成员卡路径 `:1958-1961` 改走同一 `confirmMember`，缺 `expectedModeRevision` 返回 `STALE_REVISION`（`:935-936`），缺 `requestId` 返回 `INVALID_REQUEST_ID`（`:674-677`）。`leader.html:2081-2082` 已补两个字段。回归 `test/r9-l8rf.js:149-199`。 | 读码 + 实跑 |
| P2-4 未确认卡跨进程恢复 | **已关闭，契约未改** | 选了「启动时确定性关闭」：`project/run.js:1951-1961` 在事件库打开时，把没有存活内存卡的 `draft.proposed` 追加 `draft.closed`。`draft.closed` 是契约 v1 原有动作（架构文档 `:102`，`project/member-events.js:36`，角色 host，字段 `draftId revision reason`），且在修复前就用于确认成功时（`run.js:3984-3985`，reason `approved`）；`reason` 是自由文本，新值 `restart-unavailable` 合法。`member-events.js` 修改时间仍是 11-26 15:37，未被改。提示：`readView` 返回 `closedDrafts`（`:1707-1709`），重提旧卡返回 `MEMBER_DRAFT_LOST`（`:3758-3767`）。回归 `test/r9-l8rf.js:201-232`。 | 读码 + 实跑 |
| P3-1 直派透传测试命令与轮数 | **已关闭（单层）** | `main.js:892-902` 的提案白名单不再带 `testCommand/maxRounds`，与冻结清单 §3.1 第 5 条一致。回归 `test/r9-l8rf.js:237-239`。宿主侧仍见新问题 P3-3。 | 读码 + 实跑 |
| P3-2 线程 ID 未做安全约束 | **已关闭** | `main.js:1032-1033` 先按字符集 `[A-Za-z0-9_.:-]{1,128}`、再按凭证签名、再按出站清洗前后一致三道检查，命中即 `INVALID_INPUT`，不触达宿主。回归 `test/r9-l8rf.js:243-250` 断言三种非法 ID 零事件落盘。正常线程 ID 是成员 ID（`index.html:3254`），不会被误拒。 | 读码 + 实跑 |
| P3-4 活动运行时误拒上一运行证据 | **已关闭，未跨群放宽** | `main.js:1069-1076` 只允许当前活动运行或最近已结束运行；跨群仍由作用域校验拦。回归 `test/r9-l8rf.js:253-261`。 | 读码 + 实跑 |

禁改文件核对（按修改时间，本目录没有 git 历史）：`member-events.js`、`member-dispatch.js`、`member-questions.js`、`candidate-gate.js`、`leader.js`、`workers/*`、`skills/leader/SKILL.md`、`docs/round9-phase2-arch.md` 的修改时间都早于 L8RF 的改动窗口（17:37–17:38）。`test/unit.js:1044` 只加了一行注册。

## 三、新问题

### P2（需 Muse 裁定取舍）

**L8RR-P2-1 事件库写不进时，界面停止成员任务会被拒绝，写手继续运行。〔读码 + 推演，未实跑〕**

- 位置：`project/run.js:5850-5862`。
- 现状：追加 `cancel.requested` 失败且调用带 `requestId` 时，`stopProjectRun` 直接返回失败，不执行 `groupChat.stop`。两个窗口的停止入口现在都带 `requestId`（`index.html:2803`、`:3196-3202`，`leader.html:2137`），所以界面上的停止全部是「审计写失败就不停」。
- 触发条件：磁盘写满、事件库被别的进程占用、或打开事件库时补写抛错（见 P3-1）之后。此时写手照常运行并继续消耗额度，而界面上没有任何办法停它。
- 修法建议：二选一由 Muse 定。甲：审计失败照常停止，给该运行打「成员事件待核对」标记并写主机日志（与 `recordMemberRun` 的容错口径一致）；乙：维持审计优先，但返回独立错误码并在界面明示「请到负责人窗口/终端手动停止」。倾向甲，停止是安全控制，不该被审计可用性挡住。
- 回归建议：故障注入让 `cancel.requested` 写失败，断言停止仍然生效、日志有提示。

### P3（以后修或明确口径）

**L8RR-P3-1 打开事件库时新增读一期备份文件，任何意外错误会让整个成员库不可用。〔读码 + 推演〕**

- 位置：`project/run.js:1890-1921`（`readUndoRecord` 的 `JSON.parse`、`completedMemberUndo` 只放过 `ENOENT/ENOTDIR/ELOOP`），`:1652-1658`（补写抛错即关闭事件库并上抛）。
- 现状：`undo-journal.json` 或 `manifest.json` 损坏、权限不对、读超时，都会让这个项目群的读写全部返回 `MEMBER_STORE_FAILED`，直到文件被修好。修复前打开事件库只读事件文件，没有这条依赖。
- 修法建议：补写是尽力修复，遇到任何错误都返回 `null` 并写一条主机日志，不要连累事件库。

**L8RR-P3-2 `closedDrafts` 没有任何界面在用。〔读码〕**

- 位置：`index.html`、`leader.html`、`preload.js`、`leader-preload.js` 里都搜不到 `closedDrafts`。
- 现状：结构化提示只在重新提交旧卡时以 `MEMBER_DRAFT_LOST` 出现；重启后卡本身已不在界面上，用户看不到「这张卡已关闭」的说明。
- 修法建议：项目群视图渲染一条「上次未确认的提案已关闭，请重新发起」；或由 Muse 明确「只在重提时提示」即算达标。

**L8RR-P3-3 宿主接口对老板来源仍接受测试命令与轮数覆盖。〔读码〕**

- 位置：`project/run.js:3719-3726`。
- 现状：P3-1 只靠 `main.js` 一层剥离；宿主的 `proposeMemberTask` 若被别的调用方带上 `input.testCommand/maxRounds` 仍会采用。
- 修法建议：老板来源也改用宿主选定的测试命令与默认轮数，与负责人来源一致。

**L8RR-P3-4 主窗停止依赖视图里的运行信息。〔读码 + 推演〕**

- 位置：`index.html:2803`、`:3196-3197`。
- 现状：`memberViewState.activeRun` 缺失或过期时不带 `attempt`，停止返回 `INVALID_INPUT`（缺少尝试代次）。负责人窗直接读项目状态，不受影响。
- 修法建议：主窗停止时若视图没有活动运行，先刷新视图再提交，或给独立错误文案。

**L8RR-P3-5 动作已执行却返回 `STALE_CONTEXT`。〔读码 + 推演〕**

- 位置：`main.js:826-834`、`:943-947`、`:977-987`。
- 现状：确认与答复在宿主里已经生效后，若用户恰好切群，界面收到的是「操作期间已变更」，容易以为没执行。切回原群后视图会显示真实状态，确认卡重提也会命中回执，所以不会重复执行。
- 修法建议：返回里带 `applied: true` 之类的标记，界面据此提示「已在原项目群生效」。

**L8RR-P3-6 同一进程内审计写失败后，视图要到事件库重开才补齐。〔读码 + 推演〕**

- 位置：`project/run.js:1652-1654`（补写只在打开或代次变化时跑）。
- 现状：撤销后事件追加失败（`run.memberAuditPending`），任务视图在本次进程里一直显示旧发布仍有效，重启后才修复。与修复前相比窗口已大幅缩小，但没有完全关闭 L8R-P2-1 描述的「已撤销但事实仍有效」。
- 修法建议：`readView` 发现有待核对运行时重跑一次补写。

**L8RR-P3-7 停止后任务状态不会显示「已取消」。〔推演〕**

- 位置：`project/member-views.js:161-169` 与 `project/run.js:5678-5680`。
- 现状：`cancel.requested` 之后必有 `run.finished`，投影取序号最大的终态，结果是 `finished/failed`，`cancelled` 永远被盖住。这是 `cancel.requested` 第一次真正落盘后才暴露的旧映射。
- 修法建议：`run.finished` 的 outcome 为 `cancelled` 时映射为「已取消」。

## 四、测试是否假绿（全部为推演，未改代码）

| 推演：删掉哪处修复 | 会不会红 | 依据 |
|---|---|---|
| 删 `member-views.js:252` 的版本同步 | **会红** | `r9-l8rf.js:83` 断言版本 2，`:86-87` 走真 IPC 答复，版本仍为 1 时会被拒。 |
| 删 `run.js:1963-1980` 的撤销补写 | **会红** | `r9-l8rf.js:117-118` 要求重开后恰好三条且顺序固定。 |
| 删 `:1935` 或 `:1940` 的查重 | **会红** | `:113-118` 重开两次后比对完整序列，会多出重复事件。 |
| 删 `:1951-1961` 的关闭旧草稿 | **会红** | `r9-l8rf.js:219-222` 读 `closedDrafts[0]`，为空即抛错。 |
| 删 `main.js:1152` 的代次校验 | **不会红** | `run.js:5847` 宿主侧还有同一道校验。两层都删才红（`:130`）。两层同校验，单层无独立用例。 |
| 删 `main.js:829` / `:831` 的 `stillCurrent()` | **会红** | `r9-l8rf.js:170-189` 三个入口都断言 `STALE_CONTEXT`。 |
| 删 `run.js:5857-5859` 的 `cancel.requested` | **会红** | `r9-l8rf.js:144-146` 取不到事件即抛错。 |
| 删 `main.js:935-936` 或 `:674-677` | **会红** | `r9-l8rf.js:168-169` 两条旧入口断言。 |
| 删 `main.js:900-902` 的白名单（改回透传） | **会红** | `r9-l8rf.js:238-239` 断言卡上仍是 `npm test` 与 1 轮。 |
| 删 `main.js:1033` 的凭证签名检查 | **会红** | 出站清洗只处理密钥字面量、Bearer 与本地端点，`sk-…` 只能由签名拦；`r9-l8rf.js:248` 断言 `INVALID_INPUT`。 |
| 删 `main.js:1070-1073` 的运行授权 | **会红** | `r9-l8rf.js:259` 要求任意运行返回 `unavailable`。 |
| 删 P3-1 的界面消费（本来就没有） | **不适用** | 见 L8RR-P3-2，没有用例覆盖「界面显示提示」。 |
| 让补写在备份文件损坏时抛错 | **仍全绿** | 没有损坏备份的用例，见 L8RR-P3-1。 |
| 让取消审计失败时仍停止 / 拒绝 | **仍全绿** | 没有审计失败的停止用例，见 L8RR-P2-1。 |

结论：8 项修复都有能变红的用例，不是假绿；唯一单层不红的是停止代次（双层同校验）。新问题 P2-1、P3-1、P3-2 目前没有用例覆盖。

## 五、范围与未独立验证项

- 本目录没有 git 历史，「禁改文件未动」只按修改时间判断，不能逐字节证明。
- 新问题全部来自读码与推演，没有做故障注入实跑（只读行不许改代码，也没有现成夹具）。
- 没有复核 L8RF 范围之外的内容，例如旧负责人草稿派发在原生弹窗后的重验不带会话 ID、宿主重启后 `lastRun` 为空导致历史证据不可读；这两条修复前就存在，仅在此备注，不要求本行处理。
