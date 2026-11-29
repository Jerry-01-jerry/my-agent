# R11-F · 集成与发布交付说明

## 起因

[R11 按项目分工架构](round11-role-split-arch.md) 第 6 节与第 8 节 R11-F 行要求：各模块候选（R11-C1 依赖图、R11-C2 写域与租约、R11-D 测试归属）都已备齐，但**没有任何一层负责把它们按正确顺序合到一起、也没有一层负责「合完了能不能发布」**。R10 的 `qoder-writer.publishFrozenToBinding` 只认单份冻结结果，等于把「多模块并行改动」压成「一个人改一锅」：谁先谁后没有图依据，两个人的候选撞在同一文件上也没人拒，测试证据可以是上一次的树，复核报告可以是上一版文案，发布中途崩了重启会盲目重放。R11-F 补的就是这条从「候选」到「发布」的链路本身：

1. **合并顺序不能靠猜**：必须按 C1 依赖图拓扑序施加差异，被依赖的模块先进合成树；写集重叠不是排序能解决的，必须归回 C2 重做归属。
2. **旧哈希是唯一的并发护栏**：候选给出的是「我以为基线长这样」，真实目录若被老板手改过，合并前就得停下（`CONCURRENT_WORKSPACE_EDIT`），不能覆盖。
3. **谁改了什么必须留痕**：每次落盘都要消费 C2 租约回执，发布闸门逐条核对回执，缺一条不放行。
4. **绿灯只对一棵树有效**：`npm test` 退出码 0 不代表这棵树能发——部分测试、非零、信号、超时、测试后树变化，全部按不合格处理（`test-runner.evaluateTestEvidence`）。
5. **复核报告是字节，不是结论**：报告摘要与报告字节不一致即作废（`REVIEW_TAMPERED`），且必须绑同一棵树。
6. **失败要成组回退**：证据落到某个模块，沿 C1 反向依赖边带走全部下游，绝不只撤一格留下半截调用方。
7. **发布是一次性事务**：中断后重启按发布日志对账，只撤「我确实写过」的那几步；一旦发现那些文件被外部编辑过，锁定发布、一个字节都不覆盖；两个窗口同时点发布，只能真正发一次。

本行不接 UI、不改 `test/unit.js`（归 R11-G 注册），真机点（真实测试进程的非零/信号/后置树变化、发布中断重启）全部用系统临时目录里的临时项目复现，不发任何真实模型调用。

## 改了什么

### 1. [`project/role-integration.js`](../project/role-integration.js)（新增，1203 行；只读调用 C1/C2/D 与既有 `candidate-gate`/`test-runner`/`snapshot`/`files`）

导出：`INTEGRATION_VERSION`、`PUBLISH_PHASES`、`BLOCKER`、`planMerge`、`checkBaselineHashes`、`verifyCandidateContent`、`createCompositeTree`、`applyCandidateToComposite`、`consumeCandidateLease`、`mergeCandidates`、`evaluateReleaseGate`、`computeRollbackGroup`、`createPublishJournal`、`reconcileJournalOps`、`resumeInterruptedPublish`、`createPublishCoordinator`、`sha256Buffer`、`sha256Text`、`isHash`、`normalizeRel`。

- **拓扑合并计划 `planMerge({graph, candidates})`**：候选必须写明 `taskId` / `moduleId` / `acceptanceId`，差异不能为空，路径必须能规范化（否则 `INVALID_CANDIDATE`），同任务重复提交为 `DUPLICATE_TASK`。每份候选的「用到的文件」= `reachable(graph, [...entries, ...inputs, ...writePaths])` 的闭包；写集两两相交（含目录包含关系，`pathIntersects`）直接 `OVERLAPPING_WRITE` 拒绝——这是归属重做，不是排序问题。随后对每个 `from→to`：`from` 写的路径落在 `to` 的依赖闭包里且不是 `to` 自己写的，则加 `write-dependency` 边；`candidate.dependsOn` 加 `declared-order` 边（依赖不在本批为 `INVALID_CANDIDATE`）。Kahn 分层，**层内按 taskId 稳定排序**，排不进去的即环（`MERGE_CYCLE`）。C1 报的不透明依赖原样透传为 `opaque` 并置 `conservative: true`（不静默猜顺序）。
- **旧哈希核对 `checkBaselineHashes({candidate, baselineEntries, baselineTreeHash})`**：先用 `candidate-gate.computeCandidateTreeHashFromEntries`（新增，见下）把基线清单算成**候选口径**的树散列，与 `baselineTreeHash`（真实目录当次重算）或候选自报的 `inputTreeHash` 不一致即 `INPUT_TREE_MISMATCH`；再逐条比对：`added` 但基线里已存在、`modified`/`deleted` 但基线里没有、候选期望的旧哈希不是 64 位 hex 或与基线实算不同，一律 `OLD_HASH_MISMATCH`。注意这里**只用候选口径**，绝不拿 `snapshot.computeTreeHash`（含 mode）互比。
- **候选内容自证 `verifyCandidateContent({candidate, sourceTree})`**：拒绝符号链接与非普通文件，逐个从候选目录读字节重算 sha256 并要求等于候选自报的 `candidateHash`，同时产出 `planned: [{op, relPath, buffer, mode, sha256, beforeHash}]`——真正的字节来源是候选目录，不是候选的元数据。
- **合成树 `createCompositeTree` / `applyCandidateToComposite`**：以基线目录为源复制出私有合成树（逐文件核源哈希、拒绝特殊文件）；施加时再核一次「合成树当前内容 == 这份候选以为的旧内容」，tmp+rename 原子落盘；返回 `treeHash` 用候选口径实算。
- **合并主流程 `mergeCandidates`**：`planMerge` 排序 → 若给了 `baselineBinding` + `baselineSnapshot`，先 `snapshot.verifyWorkingTreeMatchesSnapshot(..., {includeHostMeta:false})`，不一致即 `CONCURRENT_WORKSPACE_EDIT`（连第一个候选都不施加）→ 按 `plan.order` **串行**：核旧哈希 → 核候选字节 → `ledger.consume` 拿回执（`leaseId`/`generation`/`frozenHash`/`diffHash`/`treeHash` 任一不合规即 `LEASE_MISSING`，账本报错即 `LEASE_CONSUME_FAILED`）→ 施加到合成树。任一候选失败即 `break`，前面的保留为检查点并记 `stoppedAt`；全绿后可选 `commitStage({stage, treeRef, receipts, runId})` 交给 C2，被拒即 `STAGE_COMMIT_REJECTED`。返回 `{ok, order, receipts, applied, treeHash, stoppedAt, blockers}`。
- **发布闸门 `evaluateReleaseGate`**：`expectedTreeHash` 必须是 64 位 hex（否则 `INVALID_TREE_HASH`）；合成树散列不等即 `TREE_MISMATCH`；测试证据整段交给 `test-runner.evaluateTestEvidence`（见下）；复核 `digest` 必须存在且 `sha256(reportBytes|report) === digest`，否则 `REVIEW_TAMPERED` / `REVIEW_DIGEST_MISSING`，`verdict` 必须是 `approved`（否则 `REVIEW_REJECTED`），复核绑的树/差异与本次不符为 `REVIEW_TREE_MISMATCH` / `REVIEW_DIFF_MISMATCH`；每个候选必须有 `receiptId`（否则 `MISSING_CONSUMPTION_RECEIPT`），回执里的 `frozenHash` 不符同样计入。**只有 `blockers` 为空才 `releaseAllowed: true`**。
- **最小回退组 `computeRollbackGroup({graph, evidence, candidates})`**：证据（路径/契约路径/验收 ID）命中的候选为起点，`reachable(graph, roots, {direction:'reverse'})` 取全部下游，组 = 命中候选 ∪ 与下游路径相交的候选，按 taskId 排序；没有起点即 `NO_EVIDENCE` + `fallback: 'NEAREST_GREEN_CHECKPOINT'`；反向闭包不完整则整批回退（`conservative`）。绝不只回一个模块。
- **发布日志 `createPublishJournal`**：append-only JSONL（每条记录整体追加 + `revision` 递增 + fsync 文件与目录），API `begin({key, baselineTreeHash, finalTreeHash, ops, publishId})` / `complete({key, receipt})` / `markRolledBack({key, reverted, pending, externalEdits, reason})` / `abort({key, reason, detail})` / `latest(key)` / `records()`；`publishId = pub-${sha256(key:baseline:final:opCount).slice(0,16)}`。
- **对账 `reconcileJournalOps({record, readCurrent})`**：`add` 不存在→`pending`、等于 `afterHash`→`applied`、其它→`conflict`；`modify` 等于 `afterHash`→`applied`、等于 `beforeHash`→`pending`、缺失或其它→`conflict`；`delete` 不存在→`applied`、等于 `beforeHash`→`pending`、其它→`conflict`。**分不清是不是外部改动就判 conflict，绝不猜。**
- **续撤 `resumeInterruptedPublish({binding, journal, key, baselineSnapshot})`**：无记录 `NO_JOURNAL`；`completed` → `{ok:true, duplicate:true, receipt}` 不重放；非 `applying` → `NOT_RESUMABLE`；`conflict > 0` → 记 `abort` 并返回 `{ok:false, locked:true, error: EXTERNAL_EDIT_CONFLICT, conflicts}`，**一个字节都不写**；否则把「确实写过」的 ops 交给 `snapshot.rollbackPartialPublish(..., {tolerateUnrelatedChanges:true})` 逆序撤销，成功后 `markRolledBack` 并返回 `{reverted, pending, externalEdits}`。
- **单飞发布 `createPublishCoordinator({journalPath, lockPath, waitMs, waitIntervalMs})`**：`publishOnce({key, baselineTreeHash, finalTreeHash, ops, apply})` 先查日志已完成 → 直接回放同一张回执（`duplicate: true`）；否则 `fs.openSync(lockPath, 'wx', 0o600)` 独占抢锁，抢不到就轮询 `journal.latest(key)` 直到对方 `completed`（拿回同一张回执）或超时 `PUBLISH_IN_PROGRESS`；抢到锁后**二次**查完成、无记录才 `begin`，`await apply(...)` 成功则 `complete`（`published: true`），失败/抛错则 `abort`（`PUBLISH_FAILED`），`finally` 释放锁。

### 2. [`project/candidate-gate.js`](../project/candidate-gate.js)（既有文件，最小改动）

- 新增 `computeCandidateTreeHashFromEntries(entries)`（`:1362`）：接受 `Map` 或普通对象（值取 `sha256 || hash`），跳过宿主元数据与 `DEFAULT_IGNORE_DIRS` 子目录，行格式 `${rel}\0${size}\0${hash}\n`，`rows.sort()` 后 sha256——**与 `computeCandidateTreeHash(walkTree(...))` 及 `launcher.js` 的 `treeInput` 完全同口径**，用来判「候选声明的输入树 / 真实目录当次树」是否和基线清单一致。已加入 `module.exports`。旧导出与实现一字未动，误删的「凭证扫描」分节注释已原样补回。

### 3. [`project/test-runner.js`](../project/test-runner.js)（既有文件，最小改动）

- 新增 `evaluateTestEvidence(result, {expectedTreeHash, requiredCases, executedCases, expectedSteps})`：**只认退出码与宿主观测**，不看模型怎么说。规则：无结果 `TEST_EVIDENCE_MISSING`；`ran !== true` `TESTS_NOT_RUN`；`ok`/`passed` 非真 `TESTS_FAILED`；`steps` 为空 `TEST_STEPS_MISSING`；计划步数（`totalSteps || plannedSteps || expectedSteps`）与实跑步数不等 `TESTS_PARTIAL`（**部分测试 = 不合格**）；每步逐项 `passed` / `exitCode !== 0` / `signal` / `timedOut` / `spawnError` 记 `TEST_STEP_*`；顶层非零退出 `TEST_RUN_NONZERO_EXIT`、信号、超时各自成条；`treeChangedDuringTest` → `TREE_CHANGED_DURING_TEST`；给定 `expectedTreeHash` 时 `treeHash` 与 `postTreeHash` 必须都等于它（`TEST_TREE_MISMATCH` / `POST_TEST_TREE_MISMATCH`），否则旧树的绿灯一律作废；`requiredCases` 未被 `executedCases` 覆盖 → `REQUIRED_CASES_MISSING`（带 `missing` 列表）。返回 `{releaseEligible, blockers}`，已加入 `module.exports`。旧 `runProjectTests` 与其所有拦截未改。

### 4. [`project/snapshot.js`](../project/snapshot.js)（既有文件，最小改动）

- 新增 `readWorkingFileState(binding, relPath)` 与 `classifyAppliedOp(binding, baselineSnapshot, op)` → `{ok, state: 'applied' | 'untouched' | 'conflict'}`：`add` 存在且等于写入哈希→applied、不存在→untouched、其它→conflict；`modify` 等于写入哈希→applied、等于基线→untouched、缺失或其它→conflict；`delete` 不存在→applied、等于基线→untouched、其它→conflict。
- `rollbackPartialPublish(binding, baselineSnapshot, appliedOps = [], options = {})` 新增两个可选开关 `{verifyApplied, tolerateUnrelatedChanges}`：`verifyApplied` 时先逐项 `classifyAppliedOp`，有 conflict 直接返回 `{ok:false, error:'EXTERNAL_EDIT_CONFLICT', locked:true, conflicts}` 且**不写任何字节**；末尾全树核验失败且 `tolerateUnrelatedChanges` 时，把差异按「本次撤销涉及路径」拆成 related / unrelated——related 为空则返回 `{ok:true, verified:false, externalEdits: unrelated, preservedExternalEdits: true}`，否则 `{ok:false, ..., mismatches: related, externalEdits: unrelated}`。旧调用方式与旧返回字段（`restoredCount`/`removedCount`/`verified`/`error`/`detail`/`mismatches`）全部保留，默认 `externalEdits: []`。**`computeTreeHash` 含 mode 的口径没动**——集成侧一律用候选口径互比，不跨口径比较。

### 5. [`workers/qoder-writer.js`](../workers/qoder-writer.js)（既有文件，最小改动）

- 新增 `describePublishOperations({frozen, baselineSnapshot, gateResult})`（`:1097`，放在「④ Qoder 写手输出解析」之前）：先 `verifyFrozenStaging(frozen)`（冻结暂存目录 0500 / 文件 0400 / 数量与逐文件哈希全核），再核 `baselineSnapshot.entries` 与 `frozen.files`，拒绝宿主元数据；然后用**与 `publishFrozenToBinding` 同一套** `toDiffEntries` + `compareFileEntries` 重算差异（给了 `gateResult.diff` 就必须 `isDeepStrictEqual` 五项，否则 `PUBLISH_DIFF_MISMATCH`），最后按 `added`→`modified`→`deleted` 生成 `ops: [{op, relPath, beforeHash, afterHash, mode}]`（`deleted` 的 `afterHash` 为 null，`added` 的 `beforeHash` 为 null）。已加入 `module.exports`。`publishFrozenToBinding` 本体、`onBeforeApply` 钩子、`abortWithRollback` 一字未改。

### 6. [`test/r11-role-integration.js`](../test/r11-role-integration.js)（新增，1001 行，未注册进 `test/unit.js`，按分工归 R11-G）

- 顶部 `require('./_isolate-env')`，有 `require.main === module` 直跑入口，逐条打印 `ok` / `FAIL` 与末行 `N passed, M failed`，`process.exitCode` 按失败数置位；导出 `runRoleIntegrationTests`。
- 26 条用例：拓扑顺序与同层稳定、写集重叠、成环、不透明依赖、旧哈希不符/输入树过期、真实目录外部改动、租约按序消费 + 幂等回执 + 跨差异 `CONSUMPTION_CONFLICT`、缺租约/缺账本、合成树落盘与散列重算、闸门全绿、合成树≠冻结树、旧树绿灯、部分/非零/信号/超时/空步骤、测试后树变化/未跑、复核篡改/缺摘要/旧树/拒绝、缺回执、必需用例缺失、最小回退组与无证据回退、续撤只撤已写三步（`c.js` 未写不动）、外部编辑锁定（`a.js` 保留 `BOSS EDIT`、`d.js` 不被撤、日志转 `aborted`）、已完成重放不撤、两窗单飞只发一次（`applyCalls === 1`、同一张回执、`published` 一真一假）、`describePublishOperations` 顺序与前后哈希、5 条变异全抓、真实实现同款探针全拦住。
- 变异用「读源码字符串替换锚点 → 写临时文件 → `require`」的方式，锚点缺失即报错（源码漂移时测试不会静默失效）；临时项目一律建在 `os.tmpdir()` 下并在结束时递归清理（含 `chmod` 复位）。

### 7. [`tasks/BOARD.md`](../tasks/BOARD.md)

- 仅把 `R11-F` 行状态由 `可做` 改为 `待验收`。未读未改 C1/C2/D 任何文件，未改 `test/unit.js`，未运行任何 git 命令，未读 `.env`，未发任何真实模型调用。

## 变异验证（5 条，全部被断言抓到）

判定方式：同一探针在真实实现上必须返回「拦住」（`false`），在变异体上必须返回「违规已发生」（`true`）。

| # | 变异内容 | 篡改点 | 真实实现 | 变异体 | 被哪条用例抓到 |
|---|---|---|---|---|---|
| 1 | 忽略旧哈希 | `checkBaselineHashes` 的 `if (!isHash(file.baselineHash) \|\| file.baselineHash !== actual)` → `if (false)` | 拦住（`OLD_HASH_MISMATCH`） | 放行 | 「旧哈希不符」「变异必须全部被抓到」 |
| 2 | 丢掉拓扑边 | `planMerge` 的 `if (toUses.has(relPath) && !writes.get(to).has(relPath))` → `if (false)`，顺序退化成任务 ID 排序 `a-core,m-feature,z-config` | 顺序 `z-config,a-core,m-feature` | 顺序错 | 「拓扑顺序」「变异必须全部被抓到」 |
| 3 | 跨树使用绿灯 | 闸门把 `expectedTreeHash: isHash(...) ? ... : null` 改成恒 `null`，测试证据不再绑树 | 拦住（`TEST_TREE_MISMATCH`） | 放行 | 「绿灯只对同一棵树有效」「变异必须全部被抓到」 |
| 4 | 跳过敏感回执 | 闸门 `if (!hit \|\| !hit.receiptId) {` → `if (!hit) {`，空回执不再拦 | 拦住（`MISSING_CONSUMPTION_RECEIPT`） | 放行 | 「缺消费回执」「变异必须全部被抓到」 |
| 5 | 恢复时覆盖外部编辑 | `reconcileJournalOps` 的 `modify` 分支 conflict → applied | 拦住（`EXTERNAL_EDIT_CONFLICT`，`a.js` 保留 `BOSS EDIT`） | 把 `a.js` 覆盖回基线 `A0` | 「遇到外部编辑锁定发布」「变异必须全部被抓到」 |

第 5 条最初只改 `add` 分支时探针抓不到——因为 `snapshot.rollbackPartialPublish` 的 `verifyApplied` 还会再拦一层（纵深防御生效）。改成 `modify` 分支后变异体才能真的把老板的编辑覆盖掉，说明两层拦截缺一不可，测试保留的是「真违规必须被观测到」这一判定。

## 实跑验证（串行；未加拦 git 预加载、未屏蔽任何测试、未读 `.env`、未跑任何 git 命令）

| 检查项 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| R11-F 专项单测（含 5 条变异） | `node test/r11-role-integration.js` | 0 | `26 passed, 0 failed` |
| 全量单测（基线 614/0） | `npm test` | 0 | `614 passed, 0 failed` |
| 集成（基线 44+7） | `npm run test:integration`（需 `env -u ELECTRON_RUN_AS_NODE`，本机 shell 默认带该变量） | 0 | `44 passed, 0 failed, 7 skipped` |

真机点说明：真实测试进程的「非零退出 / 信号 / 超时 / 测试后树变化」用真实 `spawn` 结果结构做单测证据（`test-runner.evaluateTestEvidence` 逐条判定），发布中断重启用临时项目 + 真实 JSONL 发布日志 + 真实文件字节核验复现，全部在系统临时目录完成，不碰真实 `my-agent` 目录，不发任何真实模型调用。

## 给 R11-G 的接线说明

1. 合并阶段：`planMerge({graph, candidates})` 拿顺序与阻塞项；`mergeCandidates({graph, candidates, baselineEntries, baselineBinding, baselineSnapshot, ledger, runId, stage, compositeDir, candidateDirs, commitStage})` 串行落合成树并拿回执。`baselineEntries` 直接传 `candidateGate.walkTree(realPath).files`（Map）或快照 `entries`。
2. 测试阶段：`runProjectTests` 的原始返回值整段喂给 `evaluateTestEvidence(result, {expectedTreeHash: 合成树散列, requiredCases, executedCases})`，只有 `releaseEligible === true` 才继续。
3. 发布阶段：`evaluateReleaseGate({expectedTreeHash, mergedTreeHash, tests, review, candidates, receipts, requiredCases, frozenHash, diffHash})` 放行后，`createPublishCoordinator().publishOnce({key, baselineTreeHash, finalTreeHash, ops, apply})`，`ops` 用 `qoderWriter.describePublishOperations({frozen, baselineSnapshot, gateResult})` 生成，`apply` 内部照旧调 `publishFrozenToBinding`（`onBeforeApply` 里可把 ops 索引写进日志的 `applying` 记录）。
4. 重启：`resumeInterruptedPublish({binding, journal, key, baselineSnapshot})`；`ok: false, locked: true` 时把控制权交老板，不要重试覆盖。
5. 回退：`computeRollbackGroup({graph, evidence, candidates})` 拿组，按组内顺序（`order` 反序）逐模块撤；`NO_EVIDENCE` 时退最近通过检查点。
