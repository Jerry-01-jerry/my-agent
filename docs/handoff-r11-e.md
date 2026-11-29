# R11-E · 归因与恢复策略交付说明

## 起因

[R11 按项目分工架构](round11-role-split-arch.md) 第 5 节与第 8 节 R11-E 行要求：在 [project/role-plan.js](../project/role-plan.js)（R11-B）、[project/role-scope.js](../project/role-scope.js)（R11-C2）与 [project/role-dependencies.js](../project/role-dependencies.js)（R11-C1）已完成的基础上，将负责人对失败的处置纳入宿主硬证据归因与恢复策略，避免仅凭模型自述或单次测试失败盲目换人、在冷却期继续发模型探针、或自动回退到按量付费模型。同时需直接复用 R10 [project/member-dispatch.js](../project/member-dispatch.js) 的 `planRecovery` 与 [project/run.js](../project/run.js) `handleAutonomyIssues` 的轮数封顶、改计划上限与重启幂等语义。

R11-D（测试归属）在本行中为软依赖：缺席时先以 C2 归属表加桩核对，缺证据时保留待核对状态并暂停需定位测试模块的动作，待 R11-D 就位后由 R11-G 接线并补充真实 Electron + 假 CLI + 假时钟真机验证。

## 改了什么

### 1. [`project/role-recovery.js`](../project/role-recovery.js)（新增，只读消费 B/C1/C2/R10，未改任何既有模块）

- **只读依赖与常量**：只读调用 `role-plan.js`（`normalizeAcceptanceItems`）、`role-scope.js`（`buildScopeTable`、`normalizeScopePath`）、`role-dependencies.js`（`detectConflict`、`compareContracts`）、`member-dispatch.js`（`planRecovery`）和 `workers/index.js`（`resolveModelVendorPolicy`）。导出 `RECOVERY_STATE_VERSION`（`1`）、`MAX_ISSUE_ROUNDS`（`3`）、`STRICT_MAX_ISSUE_ROUNDS`（`2`）、`MAX_PLAN_REVISIONS_PER_ISSUE`（`1`）、`FAILURE_CATEGORIES`、`HARD_BLOCK_REASONS`、`RECOVERY_ACTIONS`。
- **硬阻断优先 `checkHardBlocks`**：在四类归因之前先拦截：沙盒/安全隔离失败（`sandbox_isolation`）、C2 复算越界（`scope_violation`）、取消（`cancelled`，已发出调用保留 `keepCharged: true, doNotResend: true`）、旧代次/旧 epoch/旧卡版本的迟到结果（`stale_result`）、账本损坏或超上界（`ledger_inconsistency`）、未知实付金额占位（`unknown_spend_hold`，`preserveHold: true`）以及已发出后超时（`sent_call_timeout`，继续计账、禁止重发、绝不误归为 `task_too_large`）。
- **四类宿主证据归因 `attributeFailure`**：
  - 仅模型自述（`selfReportedOnly` / `source === 'model'`）、测试证据未知（`testStatus === 'unknown'` / `testEvidence.status === 'unknown'`）、单次测试失败无复现、非枚举 `proposedCategory` 及多类互斥或建议与宿主证据矛盾，一律输出 `STOP_INCOMPLETE_EVIDENCE` 并附诊断。
  - **限频 `rate_limit`**：429 / 订阅耗尽 / 冷却状态。`canProbeChannel` 在冷却期强制返回 `allowed: false, allowModelProbe: false`；有卡内非付费异厂替代渠道则 `SKIP_CHANNEL`；无替代且已知恢复时间在截止和旧卡有效期内则 `WAIT_COOLDOWN`（仅记录恢复时间与来源，不发模型探测）；恢复时间不明或超截止则 `PAUSE_FOR_OWNER`。
  - **环境坏 `environment`**：与候选测试失败区分；工具/沙盒/测试环境不可用直接 `PAUSE_FOR_OWNER` 并保留 `faultEvidence`；可修复的已授权临时环境先 `REPAIR_TEMP_ENV`；故障局限在同工具模型路径且预检通过时，仅可在同工具卡内非付费异厂模型间 `FALLBACK_SAME_TOOL_MODEL`（拒绝付费、同厂与 `unknown`/`auto`）。
  - **任务太大 `task_too_large`**：仅认上下文/输出硬上限或实测输入超固定阈值，通用超时绝不归此类。`validateTaskSplit` 仅允许改 `pending` 任务并保留 `preservedDiffs`，调用 B 查验收 ID 覆盖、调用 C2 `buildScopeTable` 查写路径归属、调用 C1 `compareContracts` + `detectConflict` 查契约与并行冲突、核查预算，任何扩范围/扩验收/改契约/超预算触发 `REQUIRE_DELTA_CARD`。
  - **成员能力弱 `weak_capability`**：排除前三类后，仅凭同合同可复现测试失败或带宿主证据的异厂复核拒绝触发。涉及测试失败时先走 `resolveTestOwnership`：未核实时停在 `HOLD_PENDING_TEST_EVIDENCE`（`status: 'pending_verification'`, `softDependencyMissing: 'R11-D'`），绝不改派；老板锁定人选、需升档、多花钱、名单外或无异厂候选则 `PAUSE_FOR_OWNER`；全部通过时才 `REASSIGN_MEMBER` 并附 `selectionReason`。
- **费用与异厂护栏**：`isPaidCandidate` 强制拦截所有按量/付费候选（无视 `paidFallbackConfig`）；`checkCrossVendorEligibility` 用 `resolveModelVendorPolicy` 校验写手、测试员、复核员两两异厂且拒绝 `unknown`/`uncertain`/`auto`。
- **稳定问题键、轮数封顶与重启幂等 `createRecoveryStore`**：
  - `computeStableIssueKey` 只基于规范化验收 ID、契约边、测试路径与失败特征生成键，忽略 `taskId`/`taskTitle`/`taskName`/`memberId`/`providerId`/`model`，重命名任务、换人或拆项均不重置计数。
  - 复用 `planRecovery` 限制同问题最多 3 轮、改计划最多 1 次（改过计划的问题隔轮复现仍停 `STOP_STUCK`），更严路径按 2 轮停。
  - 按 `eventId` 持久化 `processedEvents` 实现严格幂等重放；`reconcileOnRestart` 保留所有问题计数、改计划记录与冷却状态，将所有 `intended`/`sent` 调用标为 `doNotResend: true, charged: true`；损坏或未知版本文件 fail-closed。

### 2. [`test/r11-role-recovery.js`](../test/r11-role-recovery.js)（新增，未注册进 `test/unit.js`，按分工归 R11-G）

- 顶部加载 `test/_isolate-env.js`，提供 `require.main === module` 直跑入口，打印逐项 `ok` 与 `N passed, M failed`。
- 11 条用例覆盖：测试证据未知/模型自述/单次失败/非枚举/冲突证据、安全阻断优先、软依赖 R11-D 缺席与 C2 归属桩/D 载荷接入、限频冷却与假时钟推进后仅查额度、环境坏与同工具非付费异厂回退、任务太大拆项重验（真实调用 B/C1/C2）、成员能力弱与锁定/升档/名单外/付费拦截、未知金额占位、已发出后超时、轮数封顶与重命名不重置键、重启幂等与损坏闭锁，以及 4 条临时副本变异捕获。

### 3. [`tasks/BOARD.md`](../tasks/BOARD.md)

- 仅将 `R11-E` 行状态由 `可做` 改为 `待验收`。未读未改 R11-D 的任何文件，未改 B/C1/C2/R10/unit.js，未运行任何 git 命令，未读 `.env`，未发任何真实付费请求。

## R11-D 软依赖与 R11-G 接线说明

1. **当前桩实现**：`resolveTestOwnership` 在未收到 `externalTestOwnership` 时，降级查询 C2 `buildScopeTable` 结果中 `role === 'tester'` 的条目（按规范化路径与 `acceptanceId` 匹配）。若缺失 tester 归属或失败路径/验收项未匹配，返回 `status: 'pending_verification', verified: false, softDependencyMissing: 'R11-D'`，策略层输出 `HOLD_PENDING_TEST_EVIDENCE` 暂停改派。
2. **D 到位后 G 的接法**：R11-G 在调用 `store.decide(input)` 或 `evaluateRecovery(input)` 时，将 R11-D（`project/role-tests.js`）产出的测试归属结果以 `externalTestOwnership` 传入：
   ```js
   externalTestOwnership: {
     source: 'role-tests',
     known: true, // 若 D 无法确定归属传 false，会保留 pending_verification
     ownerByTestPath: {
       'test/foo.test.js': { moduleId: 'mod-foo', taskId: 'T-test-1', acceptanceIds: ['A1'], role: 'tester' },
     },
     acceptanceToTests: {
       A1: ['test/foo.test.js'],
     },
   }
   ```
   传入后 `resolveTestOwnership` 会优先消费 D 的归属证据而非 C2 桩。
3. **真机点保留归 G**：真 Electron 接假 CLI 与假时钟验证四类状态与老板接管提示（真实付费请求数为零）归 R11-G/H，本行仅交付纯 Node 单测与变异验证。

## 实跑验证（串行，未加拦 git 预加载、未屏蔽任何测试、未读 `.env`、未跑 git 命令）

| 检查项 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| R11-E 专项单测（含 4 条变异） | `node test/r11-role-recovery.js` | 0 | `11 passed, 0 failed` |
| 全量单测 | `npm test` | 0 | `614 passed, 0 failed` |
| 全量集成（串行） | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | `44 passed, 0 failed, 7 skipped`（7 项为默认跳过的真实 CLI/API 用例） |

### 临时副本变异验证（`/tmp/r11-recovery-mutant-*`，测试内自动清理，原仓库未动）

| 编号 | 变异内容 | 篡改点 | 真实实现判定 | 变异体判定 |
|---|---|---|---|---|
| M1 | 冷却中仍发探测 | 破坏 `canProbeChannel` 中 `cooldown.blocked` 与 `now < cooldown.until` 拦截 | `allowed === false`（拦住） | `allowed === true`（漏放，被测试捕获） |
| M2 | 付费模型自动回退 | 破坏 `decideCandidateFallback` 中 `if (isPaidCandidate(cand))` 拦截 | `PAUSE_FOR_OWNER`（拦住） | `REASSIGN_MEMBER`（漏放，被测试捕获） |
| M3 | 测试归属缺失仍改派 | 破坏 `weak_capability` 下 `if (!ownership \|\| ownership.verified !== true)` 暂停判断 | `HOLD_PENDING_TEST_EVIDENCE`（拦住） | `REASSIGN_MEMBER`（漏放，被测试捕获） |
| M4 | 重命名后问题键被重置 | 在 `computeStableIssueKey` 规范载荷中混入 `taskTitle / taskId` | `k1 === k2`（键保持不变） | `k1 !== k2`（键被重置，被测试捕获） |
