# R10-H 上线前合并复核报告（只读）

> 复核人：Antigravity · Claude Sonnet 5.5 · Medium。R10-GG 处于「待验收」（Muse 初验通过后复核）。未改任何代码/测试，未运行 git，未读 .env。

## 起因

R10-B–G 全链交付后，按 `docs/round10-leader-autonomy-arch.md` §⑥ H 行，上线前做一次合并复核：实跑全量测试与集成，并重点核对付费授权、旧卡迟到批准、免费讨论额度、autonomyEventsV2 开关与 R10 硬底线。

## 改了什么

只新增本报告。不改代码、测试。唯一改动：`tasks/BOARD.md` R10-H 行状态改为「待验收」。

## 1. 实跑结果（串行，未屏蔽 git）

| 项 | 命令 | 结果 |
|---|---|---|
| 全量单测 | `npm test` | `614 passed, 0 failed`（基线 614） |
| 集成 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | `44 passed, 0 failed, 7 skipped`（基线 44+7） |
| 专项 | `node -r ./test/_isolate-env.js test/r10-group.js` | `16 passed, 0 failed` |
| 专项 | `node -r ./test/_isolate-env.js test/r10-budget.js` | `18 passed, 0 failed` |

## 2. R10-GG 交付 SHA 核对

`project/run.js`、`project/leader-budget.js`、`project/spaces.js`、`leader.js`、`main.js`、`test/r10-group.js`、`test/r10-budget.js` 的当前 SHA-256 与 `docs/handoff-r10-gg.md`「SHA-256」表逐个一致。三个冻结件（`project/member-events.js`、`project/autonomy-events.js`、`scripts/sandbox/qoder-product.sb`）也与交付表一致，未被改动。

## 3. 重点核查结论

- **staleApproval 在 `approvalModeRevision` 为 undefined 时不拦（run.js:4554）**：确认没有漏付费。只有免费账本路径会传 undefined，也就是 `buildDailyDiscussionLedger`（run.js:5090 附近）和 `buildFreeDefaultLedger`（leader-budget.js:688）。这两个免费卡 `paidGrants: []`。付费调用在 `leader-budget.js:1352` 被 `PAID_MODEL_UNAUTHORIZED` 拒绝，先于次数和金额检查。凡走已批准卡的路径（run.js:5083/5088、5230、5350）都带上 `modeRevision`，会被 4554 拦截。
- **autonomyEventsV2 生产无入口可开**：开关只来自 `main.js:1456`，必须 `IS_TEST_MODE` 且存在 `global.__TEST_SPACE_AUTONOMY_V2__`。生产环境没有任何 UI/IPC 能打开。`leader.html` 的 `autonomyEventsV2` 只读取主进程快照。关着时 `loadLeaderSkill` 会剥掉 R10 技能段，R9 行为保持。集成「R10-G ⑥」断言默认值为 false。
- **免费讨论上限只取宿主**：`main.js:2228` 的 `leader:message` 删除 `discussionMaxCalls`。账本键为绑定代次加本机日期（leader-budget.js:743–745）。
- **旧卡/迟到批准**：切模式、切群的零调用由 R10-GG ① 在预留前、写意图前、调用前三处复核。`r10-group` 对应用例通过。
- **硬底线**：冻结件未变，未发现 R10 放松「写手≠复核厂商、测试只认退出码、删除/移动/花钱/文件夹外必问老板」。集成与单测中的相关用例（R9DEL、R9GATE、R10-F 系列）全绿。

## 4. 问题清单

**P0 / P1 / P2：无。**

**P3-1 `leader:propose` 清洗字段少于 `leader:message`**（`main.js:2191–2195` 对比 `2217–2228`）：`leader:propose` 只删除 `draftingAuth`、`paidGrants`、`approvedDraftingCard`、`draftingLedger`、`draftingReceipt`，没有删除 `actor`、`ownerWho`、`discussionMaxCalls`。我没有发现这条路径会使用这些字段，所以目前不可利用，属于纵深防御不对称。建议下一轮统一用同一份清洗函数。

**P3-2 免费讨论额度随绑定代次重置**：重新选目录会换 `bindingEpoch`，当天会得到新的免费账本。这与 Muse 对 R10-GG ② 的裁定一致（键为 bindingEpoch + 日期）。只提示，不是缺陷。

**P3-3 测试模式开关来自环境变量**：`MY_AGENT_TEST_MODE=1` 会让 `IS_TEST_MODE` 成立。仍需同时存在 `global.__TEST_*` 钩子函数，普通用户无法设置，不构成入口。

## 5. 复核局限

- 「无卡零执行、同树验收、只发布一次」这条主要依据集成套件（R10-G、R9-L8、R10-F 相关用例）全绿和代码阅读，我没有另写探针从两个窗口手动走一遍。
- 关于「账本每次外调都记、已发付费调用不可释放」，依据是 `r10-budget` 18 条（含 R10-GG ⑥）通过，我没有单独做变异。

## 结论

**能进入下一阶段：614 + 44/7 全绿，R10-GG SHA 全部对上，未发现 P0–P2，仅有 3 条 P3 观察。**

## 6. 补做（Muse 20:05 退回，回原对话）

首版第 5 节自述没写探针走两个入口、没做变异。现补上。探针和变异副本都在系统临时目录，仓库里没有改动任何文件，也没跑 git。

### 6.1 探针 A：真 Electron + 真 main.js，经 IPC 走两个窗口

- 脚本：`/tmp/r10h-probe/ipc-probe.js`。它由 `test/integration.js` 的假服务和启动段拼出，开头加载 `test/_isolate-env.js`，用真实 `main.js`、`preload.js`、`leader-preload.js`、`index.html`、`leader.html`。
- 命令：`env -u ELECTRON_RUN_AS_NODE npx electron /tmp/r10h-probe/ipc-probe.js`
- 计数口径：假 DeepSeek 服务收到的 `deepseek-v4-pro` 非分类请求数。
- 负责人窗用 `window.leaderApi.*`（`leader-preload.js`），主窗用 `window.api.*`（`preload.js`）。
- 两个群开 `autonomyEventsV2` 只用测试钩子 `global.__TEST_SPACE_AUTONOMY_V2__`，负责人设为 deepseek（付费）。

关键输出（节选，`paidCallsDelta` 为该步新增付费请求数）：

```text
P1.leaderWin.message.noCard      {"ok":false,"error":"PAID_DRAFTING_UNAUTHORIZED","paidCallsDelta":0}   # 同时伪造 discussionMaxCalls:999、draftingLedger、paidGrants
P1.leaderWin.propose.noCard      {"ok":false,"error":"PAID_DRAFTING_UNAUTHORIZED","paidCallsDelta":0}
P1.leaderWin.dispatch.fakePlan   {"ok":false,"error":"NO_DRAFT","paidCallsDelta":0}
P2.mainWin.projectMemberPropose.noCard   {"ok":false,"error":"UNSUPPORTED_DIRECT_MEMBER","paidCallsDelta":0}
P2.mainWin.projectMemberConfirm.fakePlan {"ok":false,"error":"STALE_REVISION","paidCallsDelta":0}
P2.mainWin.decide.unknownCard    {"ok":false,"error":"CARD_NOT_FOUND"}
P3.card1                         {"ok":true,"maxCalls":1,"maxSpend":[{"amount":7,"unit":"cny_fen"}]}
P3.mainWin.forgedAmount          {"ok":false,"error":"FORBIDDEN_PAYLOAD_FIELD"}   # amount/maxCalls/paidGrants 伪造
P3.mainWin.approve               {"ok":true}
P3.afterApprove.msg1             {"ok":true,"paidCallsDelta":1}
P3.afterApprove.msg2.overCardCap {"ok":false,"error":"CALL_BUDGET_EXCEEDED","paidCallsDelta":1,"cardMaxCalls":1}
P3.duplicateApprove              {"ok":false,"error":"CARD_ALREADY_DECIDED"}
P3.afterDuplicateApprove.msg3    {"ok":false,"error":"CALL_BUDGET_EXCEEDED","paidCallsDelta":1}
P4.leaderWin.approve             {"ok":true}
P4.B.msg1                        {"ok":true,"paidCallsDelta":1}
P4.B.switchMode                  {"ok":true}
P4.B.msg2.afterModeSwitch        {"ok":false,"error":"PAID_DRAFTING_UNAUTHORIZED","paidCallsDelta":0}
P4.B.lateApproveOldRevision      {"ok":false,"error":"STALE_REVISION"}
P5.lateApproveAfterSwitchSpace   {"approve":"STALE_CONTEXT","msg":"STALE_CONTEXT","paidCallsDelta":0}
TOTAL_PAID_REQUEST_MODELS        ["deepseek-v4-pro","deepseek-v4-pro"]
```

结论：
- **无卡零执行**：两个窗口、讨论、出计划、派发和确认都是 0 次付费请求。
- **金额不超卡上限**：卡上限 1 次，批准后第 1 次发出，第 2、3 次被拒，伪造 `amount`、`maxCalls`、`paidGrants`、`discussionMaxCalls` 全被忽略或拒绝。整个探针只发出 2 次付费请求，正好是两张卡各批准的 1 次。
- **旧卡与迟到批准**：切协作模式后旧卡发起的调用 0 次付费，旧版本批准返回 `STALE_REVISION`，切群后用旧群 scope 批准或发消息返回 `STALE_CONTEXT`。
- **批准入口**：卡 1 由主窗批准，卡 2 由负责人窗批准，两个入口行为一致。

### 6.2 探针 B：同树验收与只发布一次（真 `createProjectManager`，独立候选）

- 脚本：`/tmp/r10h-probe/publish-probe.js`。命令：`node -r ./test/_isolate-env.js /tmp/r10h-probe/publish-probe.js`。
- 说明：这个探针直接调宿主的 `confirmIndependentCandidates` 和 `selectIndependentCandidate`，没有经过 Electron IPC。IPC 层只做参数转发，这一层由探针 A 和集成测试覆盖。

```text
H.selectWithoutConfirm  {"ok":false,"error":"RUN_NOT_FOUND","appJs":"exports.v = 0;
"}
H.beforeSelect.realDirUntouched "exports.v = 0;
"
H.threeConcurrentSelects [{"ok":true},{"ok":false,"error":"ALTERNATIVE_ALREADY_SELECTED"},{"ok":false,"error":"ALTERNATIVE_ALREADY_SELECTED"}]
H.afterPublishRepeatSelect {"ok":false,"error":"ALTERNATIVE_ALREADY_SELECTED"}
H.final  {"status":"completed","publishCount":1,"written":"exports.choice = \"openai\";
","samePublishedOnlyOneMember":1}
H.sameTree.candidateFormat {"realDirHash":"84bb3472…bca8cb","selectedTreeHash":"84bb3472…bca8cb","equal":true,"loserTreeHash":"2077ec72…0722db","equalLoser":false}
```

- 未确认就选候选：返回 `RUN_NOT_FOUND`，真实目录不变。
- 三个并发选择（两个不同候选、两个窗口各点）：只有 1 个成功，其余返回 `ALTERNATIVE_ALREADY_SELECTED`。发布后再点一次仍被拒，`onBeforePublishApply` 只触发 1 次。
- 同树：发布后真实目录按候选的 treeHash 口径（`相对路径\0大小\0sha256`，见 `workers/sandbox/launcher.js:859`）重算，与被选候选的树散列一致，与落选候选不同。
- 备注：`project/snapshot.js` 的 `computeTreeHash`（含 mode）和候选的树散列口径不同，两者不可直接比较。我最初用错口径得到过不一致，已确认是口径差异，不是缺陷。

### 6.3 进程内变异（临时副本，原仓库未动）

做法：`rsync` 仓库（排除 `node_modules`、`.git`、`logs`）到 `/tmp/r10h-mut`，`node_modules` 用软链。每次只改一处，跑测试，再还原。基线：`r10-group.js` 16 passed、`r10-budget.js` 18 passed。每条变异的命令是 `cd /tmp/r10h-mut && node -r ./test/_isolate-env.js <文件>`。

| # | 变异（目标） | 文件 | 命令 | 结果 |
|---|---|---|---|---|
| M1 | `staleApproval` 永远返回 null（`run.js:4554`） | `project/run.js` | `test/r10-group.js` | exit=1，`15 passed, 1 failed`，失败 `R10-GG ① 取回付费授权后切模式，讨论与起草均拒发`：切模式后两个入口都必须零付费调用 |
| M2 已发付费 intended 可被释放（去掉 `rec.paid === false`，`leader-budget.js:1528`） | `project/leader-budget.js` | `test/r10-budget.js` | exit=1，`17 passed, 1 failed`，失败 `R10-GG ⑥ 付费 intended 即使标为失败讨论也不可释放` |
| M3 付费调用不再要求 `paidGrants`（`leader-budget.js:1350`，免费账本可付费） | `project/leader-budget.js` | `test/r10-budget.js`；`test/r10-group.js` | budget exit=1，`16 passed, 2 failed`（`R10-CF P1-1`、`R10-CH ①②④⑤`）；group exit=1，`15 passed, 1 failed`（`R10-G ③`） |
| M4 免费讨论账本去掉日期键（`leader-budget.js:745`） | `project/leader-budget.js` | `test/r10-group.js`；`test/r10-budget.js` | group exit=1，`15 passed, 1 failed`（`R10-GG ②`，`CALL_BUDGET_EXCEEDED`）；budget `18 passed, 0 failed` |
| M5 卡总次数上限失效（`maxCalls` 比较加 1000，`leader-budget.js:1360` 附近） | `project/leader-budget.js` | `test/r10-budget.js`；`test/r10-group.js` | budget exit=1，`16 passed, 2 failed`（`R10-C`、`R10-CF P1-1`）；group exit=1，`11 passed, 5 failed`（`R10-G ③`、`GF ②`、`GF ③`、`GG ②`、`GG ③`） |

5 条变异全部被杀。还原后 `r10-group.js` 16 passed、`r10-budget.js` 18 passed（exit=0）。

观察：M4 在 `r10-budget.js` 中不报错，按天重置只由 `r10-group.js` 守住，不构成缺陷。

### 6.4 补做后的问题清单

- 补做没有发现新的 P0–P2。
- P3-1 保留，Muse 已亲查 `main.js:2191–2195` 属实。
- 第 4 节 P3-2、P3-3 不变。
- 第 5 节的两条局限已消除。

### 更新后的结论

**能进入下一阶段：614 + 44/7 全绿，R10-GG SHA 对上；从主窗与负责人窗两个生产入口实测，无卡零执行、金额不超卡上限、同树验收、只发布一次均成立；5 条变异全部被现有测试杀死；仍只有 3 条 P3。**

