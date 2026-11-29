# R11-ER · R11-E 只读复核

复核人：DSH · DeepSeek V4.1 Flash · High（新会话，DSH 复核）。未跑任何 git 命令、未读 .env、未改 `project/` `test/` `workers/`。所有变异与脚本都在 `/tmp/r11er-mut/` 副本里做，仓库只读。

## 结论

**通过，无 P0/P1。** 亲跑 `11 passed, 0 failed`（exit 0）、全量单测 `614 passed, 0 failed`（exit 0）；亲手做 6 条变异，**5 条被抓、1 条存活**（存活的是测试覆盖缺口 M6，代码行为本身正确、fail-closed，判 P2，不阻断复核通过）。架构第 5 节八项要求逐条对上。

## 亲跑

| 命令 | exit | 结果 |
|---|---|---|
| `node -r ./test/_isolate-env.js test/r11-role-recovery.js` | 0 | **11 passed, 0 failed** |
| `node test/r11-role-recovery.js`（重复，核隔离） | 0 | 11 passed, 0 failed；`logs/audit.jsonl` 行数 1994 → 1994（单测不写仓库状态） |
| `npm test` | 0 | **614 passed, 0 failed**（与板上基线一致） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | **44 passed, 0 failed, 7 skipped**（与板上基线一致） |

测试自身 `require('./_isolate-env')`（`test/r11-role-recovery.js:7`），`_isolate-env` 只复制并重定向 `providers/env.js` 解析结果、清空各家 KEY，不读真实 `.env`。

## 亲手变异（`/tmp/r11er-mut/`，每条都从基线副本重新拷一份再改；锚点命中数由脚本断言必须为 1）

变异全部施加在 `project/role-recovery.js`，跑 `node test/r11-role-recovery.js`：

| # | 变异 | 锚点 | exit | passed/failed | 变红的用例 |
|---|---|---|---|---|---|
| 基线 | 无（干净副本） | — | 0 | 11 / 0 | — |
| M1 | 冷却到期后不再只查额度，改为发模型探测：`canProbeChannel` 尾部 `allowModelProbe:false, checkMode:'quota_only'` → `true, 'model_probe'` | 1 处 | 1 | 10 / 1 | 限频与冷却：冷却中严禁模型探测… |
| M2 | 付费模型自动回退：`decideCandidateFallback` 内插入 `const isPaidCandidate = () => false;`（屏蔽付费护栏） | 1 处 | 1 | 8 / 3 | 环境坏…；成员能力弱…；内置变异 4 条自测（第 11 条） |
| M3 | 测试归属缺失仍改派：`decide` 里 `resolvedTestOwnership` 缺省值改成伪造 `{verified:true,status:'verified'}` | 1 处 | 1 | 9 / 2 | 软依赖 R11-D 缺席时暂停…；内置变异 4 条自测 |
| M4 | 重命名后问题键被重置：`state.issues[issueKey]` 改为按 `issueKey + taskTitle` 分桶 | 1 处 | 1 | 9 / 2 | 轮数封顶…重命名不重置问题键；重启幂等与账本损坏闭锁 |
| M5 | 已发出后超时不再硬阻断：`checkHardBlocks` 里 `sent_call_timeout` 条件前加 `false &&` | 1 处 | 1 | 10 / 1 | 未知金额占位与已发出后超时… |
| **M6** | **D 载荷 unknown 不降级**：`resolveTestOwnership` 的 `externalTestOwnership.known === false \|\| status === 'unknown'` 条件整体改成 `false` | 1 处 | **0** | **11 / 0** | **无（存活）** |

M2/M3 多红一条是因为 `test/r11-role-recovery.js` 第 11 条把交付自述的 4 条变异做成了内置自测（锚点相同），属预期连带。

## 独立只读性检查（不靠交付自述）

`/tmp/r11er-mut/frozen-check.js`：把传给 `decideActionForCategory` / `validateTaskSplit` / `evaluateRecovery` / `computeStableIssueKey` 的输入**深度冻结**（含 `Map` 用 Proxy 拦 `set/delete/clear`），在 `'use strict'` 下任何写入都会抛 TypeError：

```
case1 decideActionForCategory: reassign_member gemini
case2 paidOnly: pause_for_owner PAID_AUTO_FALLBACK_FORBIDDEN
case3 validateTaskSplit: false require_delta_card entries-mtime-unchanged 1
case4 evaluateRecovery: true skip_channel true
case5 stableKey equal: true issue-afb255fc1247f7ea9d7266f6
case6 store: false
ALL-FROZEN-CHECKS-OK   (EXIT=0)
```

结论：B/C1/C2 的表与候选、上下文对象一律只读消费，未就地改写；问题键确实忽略 `taskTitle/taskId/memberId/providerId/model`（case5）。

## 逐条核对（R11-ER 行八项）

1. **四类归因** ✔ `attributeFailure`（`project/role-recovery.js:607-771`）：rate_limit=429/配额耗尽/`cooldown.active|blocked`；environment 需显式环境故障且 `reproducibleEnvFailure!==false`；task_too_large 只认 context/output 硬上限或实测超固定阈值（通用超时不入）；weak_capability 要求 `sameContract`（`compareContracts` 判定，未知即不满足）且（可复现 ≥2 次或同合同复现，或异厂带证据复核）。非枚举/自述/单次失败/证据未知/多类冲突一律 `STOP_INCOMPLETE_EVIDENCE`。
2. **安全阻断优先** ✔ `checkHardBlocks`（`:159-282`）在 `decide` 里先于计数与归因（`:1457-1471`），7 类：scope 复算、沙盒/隔离、取消、迟到（generation/epoch/cardRevision/planRevision）、账本不一致、未知金额留 hold、已发出后超时。用例 2 与用例 10 分别守住；M5 证实超时那条有测试。
3. **付费永不自动回退** ✔ `isPaidCandidate`（`:518-525`）+ `decideCandidateFallback` 的 `PAID_AUTO_FALLBACK_FORBIDDEN`（`:1000` 附近，无视 `toolConfig.paidFallbackConfig`）；M2 一改就红 2 条业务用例。
4. **冷却不探测** ✔ `canProbeChannel`（`:573-603`）冷却期直接 `allowed:false`；到期也只 `quota_only`；rate_limit 分支只发 `WAIT_COOLDOWN`/`RECHECK_QUOTA`，`allowModelProbe` 恒 false（`:1090-1112`）。M1 被抓。
5. **轮数封顶** ✔ `MAX_ISSUE_ROUNDS=3`、`STRICT_MAX_ISSUE_ROUNDS=2`、改计划 1 次（`revisedSet`，`:1490-1509`）；重命名/换人/换模型/重启都不重置键（`computeStableIssueKey`，`:112-147`）。M4 被抓。
6. **重启幂等** ✔ `processedEvents[eventId]` 直接回放（`:1428` 附近），`reconcileOnRestart` 把 intended/sent 标 `doNotResend/charged`，corrupt 状态 fail-closed（`:1325-1399`）。
7. **只读调用 B/C1/C2 不改** ✔ 见上节冻结检查；`project/role-plan.js`、`project/role-scope.js`、`project/role-dependencies.js` mtime 仍为 01:04 / 00:00 / 00:58，未被动过。
8. **只动 3 个文件** ✔ 无 git，按 mtime 扫描今日 12:05 之后改动：E 名下只有 `project/role-recovery.js`（12:18:23）、`test/r11-role-recovery.js`（12:18:39）、`docs/handoff-r11-e.md`（12:21:25）；其余为 R11-D/DR 行文件与 `tasks/`、`logs/audit.jsonl`（全量单测写审计日志，属既有行为）。`test/unit.js` 未被注册（grep 无 `r11-role-recovery`），符合"归 G"。

其它核查：`role-recovery.js` 内无 `child_process`/`spawn`/`fetch`/`http`，不发真实请求；测试有 `require.main` 入口、打印 passed/failed、置 `process.exitCode`（`:893-908`）；内置自测把变异体写 `os.tmpdir()`，不碰仓库。

## 问题

- **P0**：无。
- **P1**：无。
- **P2-1（测试覆盖缺口，代码行为正确）**：`resolveTestOwnership` 的 D 载荷降级分支 `externalTestOwnership.known === false || status === 'unknown'`（`project/role-recovery.js:367`）没有任何断言——测试只喂 `known:true` 的正常载荷（`test/r11-role-recovery.js:275-277`）。我把该条件整体改成 `false`（M6），`11 passed, 0 failed` 全绿通过，说明"D 报 unknown 就保留待核对"没有回归保护。代码本身 fail-closed、与架构一致，故只判 P2：建议 E/G 补一条 `externalTestOwnership: { source:'role-tests', known:false }` → `pending_verification` + `softDependencyMissing:'R11-D'` 的断言。
- **P3-1**：第 11 条内置变异是"新增 predicate 对真实实现为 false、对变异体为 true"的元断言，只能证明探针本身有区分力，不证明既有业务用例会红；锚点还是整串源码匹配，改措辞会退化成"锚点不存在"。真正抓不抓得住以本报告的独立变异为准（这与 R11-DR 的观察一致）。
- **P3-2**：`MAX_PLAN_REVISIONS_PER_ISSUE`（`:24`）只在 `:1627` 导出，代码里没参与判断，"改计划最多 1 次"实际由 `revisedSet` + `planRecovery` 的 `revisedIssues.has(key)` 承担。行为正确，但 G 若直接依赖该常量会误判，建议加注释或真正接线。
- **P3-3**：`project/role-recovery.js:11-19` 通过 `require('../workers')` 拉进整条适配器链（codex/qoder/session-store/providers/copilot…），纯策略模块耦合偏重。单测实测无副作用、启动很快，可接受；G 接入时留意加载顺序。
- **P3-4**：`validateTaskSplit` 对 `approvedInCard === true` 的付费拆项放行（`:954`），只核整体 `callsRemainingForWork/Total`（`:938`），不单独核该拆项成本是否在卡内预算。按"卡内已授权即不算新增付费渠道"可以接受，建议 G 接入时确认预算口径。
- **P3-5**：`createRecoveryStore({ state })` 会静默忽略未知选项（只认 `storePath`/`now`），换人重启的接线必须走 `storePath`，否则看似持久化实则内存态。建议交付或注释里点明。
