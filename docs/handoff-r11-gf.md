# R11-GF 交接：把「预算 / 准入范围 / 锁探活依据」收回宿主

## 起因

R11-G2R（`docs/review-r11-g2.md`）实测出六处「渲染进程能决定宿主安全口径」的问题，以及三处覆盖缺口，这一行把它们全部修掉：

1. **P1-1 预算可伪造**：`validateRoleSplitIpcPayload` 用的是**黑名单**（`FORBIDDEN_ROLE_SPLIT_IPC_FIELDS`），而黑名单里没有 `testerCalls` / `estimatedCalls` / `hostMaxCalls` / `requiredAdapters`；`main.js` 的 `roleSplit:propose` 又把 `testerCalls`、`estimatedCalls` 逐字透传进 `proposePlan`，于是渲染进程能直接决定卡上的预估/上限调用数（等于自己决定能烧多少调用）。
2. **P1-2 准入范围可收窄**：`project/role-admission.js` 的 `verifySelectedAdapters` 只遍历 `requiredAdapters` 里点名的那几个；而 `role-run.js` 的 `buildRequiredAdapters` 优先取 `payload.requiredAdapters`。少报一项 = 那一项可以带着失配的版本/指纹进流程，卡上 `verifiedAdapters` 只剩子集。
3. **P1-3 锁探活没有可比依据**：全仓没有 `procStartTime` 写入点，`Publish.lock` 只有 `{pid, at}`；探活却拿 `ps` 的**原始文本**逐字节比较，于是任何格式漂移（`LC_ALL` 不同、procps/BusyBox 变体、垃圾输出）都会被判成「不一样 → pid 复用 → 锁可回收」，而回收锁会直接续撤别的窗口正在进行的发布。
4. **P2-1 步数算不出来就放行**：`verifyReleaseEvidence` 在 `parseTestCommand` 失败时把 `expectedSteps` 传成 `null`，`evaluateTestEvidence` 于是不核步数；写一条 `npm test && npm run lint` 就能绕过 `TESTS_PARTIAL`。
5. **P2-2 缺执行器也能「发布成功」**：`approveMerge` 在宿主没注入 `applyFn` 时自造 `{ok:true, receipt:{receiptId:`pub-<mergeCardId>`}}`，卡片显示已发布，磁盘上什么都没发生。
6. **P2-3 卡上没有形状校验**：`proposePlan` 直接 `tasks.slice()` 入卡，`stageDeltaCard` 直接 `structuredClone(delta)` 入卡，未知字段/重复 `taskId`/越界路径原样带进去。
7. **P3-1 / P3-3 / P3-4**：同波冲突剔除分支零覆盖；`lastLockError` 只在「不可重试锁码」时改写，`PUBLISH_FAILED` 之后界面还留着上一次的锁错误；交付文档措辞超前于实现。

## 改了什么

只动本行允许的文件：`project/role-run.js`、`project/role-integration.js`（只为 `claimLock` 的启动时刻）、`project/role-admission.js`、`main.js`（只为 roleSplit IPC 透传）、`test/r11-role-run.js`、`test/r11-role-integration.js`、`docs/handoff-r11-gf.md`，新增 `project/role-proc-time.js`（`role-run` 与 `role-integration` 共用的启动时刻探针，避免两侧各写一套口径）。`test/integration.js` **未改动**：它两条伪造用例（`budget`、`roleSplitEnabled`）在新白名单下依旧 `FORBIDDEN_PAYLOAD_FIELD`，无需适配。

### 1. `project/role-run.js` — IPC 白名单（P1-1）

- **根因**：黑名单只挡了「已知的坏字段」，新增/漏写的字段天然放行。
- **修法**：
  - 新增 `ROLE_SPLIT_IPC_ENVELOPE_FIELDS = ['scope','requestId','sessionId','selectionRevision']` 与 `ROLE_SPLIT_IPC_OPERATION_FIELDS`（`propose`：`goal/tier/tasks/classificationInput/vendorSelectionInput`；`approvePlan`：`planId/revision/expectedModeRevision`；`approveDelta`：`deltaId/revision`；`approveMerge`：`mergeCardId/mergeCardVersion/approvedSensitiveOps`；`unlockPublish`：`reason`；`recover`：无）。
  - `validateRoleSplitIpcPayload(payload, operation)` 改成**按操作取白名单**：`Object.keys(payload)` 里任何不在「信封 ∪ 本操作字段」的键一律 `FORBIDDEN_PAYLOAD_FIELD` + `{field}`；`operation` 为空时用并集（`main.js` 的通用校验走这条）。
  - 旧 `FORBIDDEN_ROLE_SPLIT_IPC_FIELDS` 保留导出仅为兼容，不再参与判定。
  - 预算改为**整块宿主推导**：新增 `deriveRoleSplitBudget(tasks, {archReviewCalls, acceptanceSpend})`（每任务 2 次起草调用 + 1 次基线，测试员 1 次、终审 1 次；`maxCalls = estimatedCalls + max(2, 任务数)`），`proposePlan` 只认 `payload.tasks`，`testerCalls/estimatedCalls/hostMaxCalls` 不再有任何读取点。
  - `approvePlan` 按同一口径**重算并核对**卡上预算，三项（预估/上限/验收预留）任一不同即 `BUDGET_MISMATCH` 拒批，不静默覆盖。
- **回归测试**（`test/r11-role-run.js`）：
  - `P1-1 预算与准入字段改白名单：IPC 传 estimatedCalls/testerCalls/hostMaxCalls/requiredAdapters 一律拒；批准按宿主口径重算核对，对不上拒批`
  - 变异体 M2 `白名单退化成放行`（把白名单换成 `new Set(Object.keys(payload))`）必须被抓。

### 2. `project/role-admission.js` + `project/role-run.js` — 准入范围只由宿主决定（P1-2）

- **根因**：`verifySelectedAdapters` 只验点名的子集；`buildRequiredAdapters` 优先信 payload。
- **修法**：
  - `role-run.js` 的 `hostRequiredAdapters()` 只读 `getAdmissionConfig().requiredAdapters`（payload 不参与）；`checkAdmission()` 不再透传 payload。
  - `role-admission.js` 的 `verifySelectedAdapters` 在点名循环之后新增第二遍：遍历**所有已安装适配器**，未登记/已禁用 → `ADAPTER_NOT_REGISTERED`，记录无效 → `ADAPTER_NOT_INSTALLED`，版本 → `ADAPTER_VERSION_MISMATCH`，实装能力超出注册表 → `ADAPTER_CAPABILITY_MISMATCH`，指纹 → `ADAPTER_FINGERPRINT_MISMATCH`；任一失配整轮关闭。
  - 返回值补 `checkedAdapters`（点名 ∪ 已安装，排序去重），`evaluateRoleSplitAdmission` 透出；卡上记 `admissionSummary = {ok, code, verifiedAdapterIds, checkedAdapterIds}`（**全量**结论，不再只记子集）。
- **回归测试**：
  - `P1-2 准入范围只由宿主决定：payload 里的 requiredAdapters 收不窄；未点名但已安装的适配器失配也整轮关闭`
  - 变异体 M6 `只验点名适配器`（第二遍循环退化成空数组）必须被抓。

### 3. `project/role-proc-time.js`（新增）、`project/role-integration.js`、`project/role-run.js` — 锁探活（P1-3）

- **根因**：锁里没有启动时刻；探活拿 `ps` 原始文本比较，格式漂移即误判 pid 复用。
- **修法**：
  - 新增 `project/role-proc-time.js`：`psExecEnv()` 每次调用时构造 `{...process.env, LC_ALL:'C', LC_TIME:'C', LANG:'C'}`；`parseProcStartTime(raw)` 用 `^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$` 解析成 **epoch 毫秒数值**（月份表 + day/hour/minute/second/year 越界检查），认不出返回 `null`；`readProcessStartTime(pid)` → 数值或 `null`（ps 报错/超时/空输出/垃圾一律 `null`）；`normalizeRecordedStartTime(value)` 兼容旧文本锁（能解析就用，解析不了 → `null`）。
  - `role-integration.js` 的 `claimLock` 写 `{pid, at, procStartTime: <数值|null>}`——只存数值，不存原始文本。
  - `role-run.js` 的 `defaultProbeLockOwner`：`ESRCH` → `dead`；锁里没有启动时刻 → `uncertain/PID_ALIVE_OR_REUSE_UNVERIFIED`；记录的启动时刻解析不出 → `uncertain/RECORDED_START_TIME_MALFORMED`；现读值读不到 → `uncertain/PROC_START_TIME_UNVERIFIABLE`；两者都是数值且不等 → `dead/PID_REUSED`；相等 → `alive`。
  - `recoverOnRestart` 只接受 `recover` 白名单里的信封字段，`baselineSnapshot` 强制 `null`、`probeLockOwner` 强制用模块内的 `defaultProbeLockOwner`（渲染进程不能再塞探活函数）。
- **回归测试**：
  - `P1-3 锁探活按 LC_ALL=C 解析成数值：垃圾/中文/en_GB/空输出/ps 报错一律 uncertain 不回收，真死进程才回收`（用写入 `PATH` 的假 `ps` 覆盖 5 种坏输出，外加「记录值为 1 小时前 → `dead/PID_REUSED`」「子进程退出 → `ESRCH/dead`」「垃圾输出整链路 `RESUME_REQUIRED` 且锁文件仍在」）
  - 变异体 M7 `解析失败判死`（把「读不到现读值」分支短路）必须被抓。

### 4. `project/role-run.js` — 缺步数直接拦（P2-1）

- **根因**：`verifyReleaseEvidence` 把 `expectedSteps` 的 `null` 原样传下去，`evaluateTestEvidence` 于是跳过步数核对。
- **修法**：`computedExpectedSteps` 不是整数时先 push blocker `MISSING_TEST_STEP_PLAN`（带命令文本），再照常合并 `evaluateTestEvidence` / 发布闸门的 blockers；`test-runner.js` 未改。
- **回归测试**：`P2-1 缺测试步数直接拦：组合命令/空命令/未给步数一律 MISSING_TEST_STEP_PLAN，显式步数才放行`（7 种情形：无命令无步数、`&&`、`;`、管道、空串、多行命令只跑 1 步、显式 `expectedSteps` / 单步基线各一条放行）；变异体 M8 `缺步数直接放行` 必须被抓。

### 5. `project/role-run.js` — 缺 applyFn 一律 `APPLY_REQUIRED`（P2-2）

- **根因**：`approveMerge` 里 `apply` 缺省值是自造的成功回执。
- **修法**：`const apply = typeof applyFn === 'function' ? applyFn : null;`，为 `null` 时直接 `fail('APPLY_REQUIRED', ...)`；删除 `payload._apply` 读取（现在它在白名单之外，`FORBIDDEN_PAYLOAD_FIELD`）。测试桩只保留在 `main.js` 的 `IS_TEST_MODE` + `global.__TEST_ROLE_SPLIT_APPLY__` 注入点。
- **回归测试**：`P2-2 缺 applyFn 一律 APPLY_REQUIRED：控制器内不再自造成功回执`（含 `_apply` 伪造被拒）。

### 6. `project/role-run.js` — tasks / 差额卡入卡校验（P2-3）

- **根因**：`proposePlan` 直接 `payload.tasks.slice()`，`stageDeltaCard` 直接 `structuredClone(delta)`。
- **修法**：新增 `normalizeRoleSplitTasks(tasks)`（必须数组、≤64 项、字段集合 `ROLE_SPLIT_TASK_KEYS`、`taskId` 必填且去重、`writes`/`entries` 走 `normalizeRelTaskPath` 拒绝对路径与 `..`、`stageIndex` 必须整数）与 `validateRoleSplitDelta(delta)`（字段集合 `addedPaths/addedContracts/addedCalls/reasons`、路径归一、`addedCalls` 非负整数）；`stageDeltaCard` 另要求 `serialOrder` 是数组且每项的 `taskId` 属于已批准卡。差额卡本身由宿主在 C1 冻结复算后生成（`checkPostFreezeNewEdges` 的 `delta`），没有任何 IPC 入口能直接写它。
- **回归测试**：`P2-3 tasks 与差额卡入卡前校验：类型/未知字段/重复 taskId/路径越界一律拒`

### 7. `project/role-run.js` — 同波冲突与锁错误刷新（P3-1 / P3-3）

- **P3-1**：`planExecutionWaves` 里「同波内已有任务与候选冲突就剔除」的分支补用例：`P3-1 同波两候选写同一模块：同波只放一个，其余推到下一波`。
- **P3-3**：`approveMerge` 的发布失败分支不再要求命中 `NON_RETRYABLE_LOCK_CODES`，**任何**失败都写 `lastLockError = {code, detail, lockedKeys, applyingKeys, retryable: !nonRetryable, requiresOwnerAction: nonRetryable}`；成功清空。用例：`P3-3 lastLockError 每次发布结果都刷新：锁失败后普通失败不能残留旧锁错误`。
- **P3-2 按看板不修**：仍 fail-closed。

### 8. `main.js` — 只透传业务字段

- `roleSplit:propose` 只传 `goal/tier/tasks/classificationInput/vendorSelectionInput`；`approvePlan`/`approveDelta`/`approveMerge` 去掉 `requiredAdapters`；`recover` 传 `{}`。测试注入点（`__TEST_ROLE_SPLIT_ADMISSION__`、`__TEST_SPACE_AUTONOMY_V2__`、`__TEST_ROLE_SPLIT_APPLY__`）保持只在 `IS_TEST_MODE` 下生效。

### 9. `test/r11-role-integration.js` — 变异宿主补一条相对 require

- 该文件的变异体加载器会把 `role-integration.js` 里的相对依赖改写成绝对路径后再落到临时目录；`role-integration.js` 新增 `require('./role-proc-time')` 后临时目录里找不到，已把该模块加入改写表（仅此一处）。
- **回归测试**：`变异必须全部被抓到`、`真实实现自检：同款探针在未变异源码上全部拦住` 恢复通过。

## 测试结果（串行执行）

- `env -u ELECTRON_RUN_AS_NODE npm test` → **774 passed, 0 failed**（`test/r11-role-run.js` 由 12 条增至 20 条）。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **46 passed, 0 failed, 7 skipped**（7 条 skip 是既有的真实 CLI/Codex/智谱需要 `RUN_REAL_*` 开关的用例；R11-G2 双窗端到端用例 `R11-G2：按项目分工双窗端到端接线（默认关闭、IPC防伪造、改模式/切群失效、两窗并发只发布一次、锁定码不重试与指纹变更拒派）` 通过）。
- `node test/r11-role-integration.js` → **55 passed, 0 failed**。

## 变异自检（`test/r11-role-run.js` 最后一条用例，8 条全部被抓）

| 变异 | 锚点 | 探针期望 |
| --- | --- | --- |
| M1 开关关/记录失配仍派工 | `const admission = checkAdmission(payload);` | 提案成功 = 被抓 |
| M2 白名单退化成放行 | `const allowed = roleSplitAllowedIpcFields(operation);` | 带 `budget` 的提案成功 = 被抓 |
| M3 忽略冻结后新边冲突 | `if (verdict.conflict) {` | `hasConflict === false` = 被抓 |
| M4 少记一次验收调用 | `const calls = safeTester + safeFinal + safeArch;`（leader-budget.js） | `calls < 2` = 被抓 |
| M5 无合并回执仍发布 | `const receiptCheck = validateMergeReceipt(...)` | apply 被调用 = 被抓 |
| M6 只验点名适配器 | `for (const toolId of Object.keys(installedMap).sort()) {`（role-admission.js） | 未点名失配仍 `ok` = 被抓 |
| M7 解析失败判死 | `if (!currentStart) {` | 垃圾 ps 下 `dead` = 被抓 |
| M8 缺步数放行 | `if (!Number.isInteger(computedExpectedSteps)) {` | 组合命令下 `releaseEligible` = 被抓 |

## 按实际实现划清的边界（P3-4）

- 探活复用判定依赖「两边都是可解析的数值」：`LC_ALL=C` 下 macOS/BSD `ps -o lstart=` 的 `%a %b %d %H:%M:%S %Y` 形状；procps（Linux）`lstart` 形状不同，落到 `uncertain`（保住锁，不误回收），不会误判成 `dead`。要跨平台判死需要另加 `%T`/`etimes` 分支，本行未做。
- `recoverOnRestart` 不再接受 `baselineSnapshot`，续撤一律以 `null` 作基线（`recoverStalePublishLock` 本身仍支持显式传基线，`test/r11-role-run.js` 的死进程回收用例就是直接调它并传基线）。这是为了让渲染进程无法用「更新的基线」把外部改动伪装成自有改动。
- `stageDeltaCard` 校验的是「形状 + 序列里的任务属于已批准卡」，差额数值本身来自宿主 C1 复算的返回值；没有任何 IPC 能注入差额，因此这里不做二次复算。
- `P3-2` 未改：`PUBLISH_IN_PROGRESS` 仍是 fail-closed（另一个窗口正在发布时，本次发布不排队、不重试）。
