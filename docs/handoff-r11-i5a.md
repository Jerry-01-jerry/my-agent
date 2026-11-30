# R11-I5A 交付说明（DeepSeek）

## 起因

R11-I4R 用实证证明：`runRoleSplitExecution` / `createExecutionEchoInvoker` / `verifyActualEchoBatch` 三件东西在正式源码里**没有任何调用点**，只在 `test/` 里被跑。也就是说分工功能看着有 845 条绿灯，老板批准之后什么都不会发生——没有私有副本、没有写手、没有写后复算、没有盲测。R11-I4H 又留下四条残余（通道只是「声明即强制」、测试员可从复核池回退、通道厂商策略漏检、专用码只剩 code 没有 reason）。

本行把「批准 → 私有副本 + 租约 → 写手 → 写后复算 C1 → 冻结复算 C2 → D 私有盲测」这半条链接到 `project/run.js` 的正式路径上，并收掉 I4H 四条残余。

## 改了什么

### ① `project/run.js`：生产执行入口（根因：正式源码无人调用编排）

- 新增 `getRoleSplitRunState` / `startApprovedRoleSplitDispatch` / `runApprovedRoleSplitPlan` 等一整套生产实现（`ROLE_SPLIT_RUN_VERSION = 'r11-i5a.1'`），并在管理器返回对象里导出。
- `approveRoleSplitPlan` 不再只把 `approvePlan` 的结果透传回去：认领成功后立刻 `startApprovedRoleSplitDispatch({ card, claimId, claimKey })`，返回值加 `dispatch`；`getRoleSplitRunState(claimId)` 供外部（集成、IPC）轮询。
- `runApprovedRoleSplitPlan` 的真实动作（全部生产代码，不含测试分支）：
  1. 取当前绑定 `realPath`，在 `role-split/runs/<spaceId>/<claimId>` 下建 run 根；
  2. `createLeaseLedger({ storePath: runRoot/leases.json })` + `openRun({ runId, bindingId })`，每任务 `grant({ stage, taskId, paths, ttlMs })` 领租约、写完 `close({ frozenHash })`；
  3. 每任务复制两份树：`wave-N/<taskId>.baseline`（只读基线）与 `wave-N/<taskId>`（写手沙盒，即 C2 私有副本）；
  4. 经 `createHostTransportRegistry()` + `createExecutionEchoInvoker({ registry, invoke: transport })` 发起写手调用，**meta 只由适配器传输层给**（call 只带 callId/sessionId/stageId/treeHash/model/toolId/family，回显不来自 call）；
  5. `applyRoleSplitEdits` 做写前拦截（相对路径归一、拒绝 `../` 与绝对路径、白名单、`isProtectedScopePath`、`path.relative` 逃逸检查），写完算 `baselineHashes`（改文件的基线 sha256，新文件为 null）；
  6. `afterWave` 用**写后真实树**复算：`candidatePaths = 实际写过 − 基线自带`，`addedPaths = candidatePaths − 批准写集`，再跑 `checkPostFreezeNewEdges`；冲突时把差额卡**真的暂存**（`stageDeltaCard`）并把 `deltaCard` 放进结果，停下等老板；
  7. `freeze` 拒绝符号链接，并按写手实际写过的路径建**真实归属表**（modify 带基线哈希 / add 声明 `expectAbsent`），再对每一对「基线副本 ↔ 写后副本」跑 `recomputeCandidateScope`；
  8. `blindTest` 只从 `vendorSelection.testers` 取人，缺人 → `TESTER_CHANNEL_MISSING`；回来还要校验 `channel === 'tester_text_channel'` 与 `toolId` 与卡面一致；
  9. `attribute` 用 `role-recovery.decideActionForCategory` 做 E 归因，任何阶段失败都挂到结果上；
  10. 结果写入 run 记录（`writers-done` / `awaiting-delta` / `failed`），`settled` 显式打标。
- 没有写手传输时**大声失败**：`status: 'failed'`、`code: 'WRITER_TOOL_NOT_WRITABLE'`、`reason: 'WRITER_TRANSPORT_UNAVAILABLE'`，绝不静默跳过写手假装成功。
- 修 P3-1（根因）：`hostVendorEvidence()` 失败时原来只挂 `err.code`，`role-run.readTrustedProposal` 重包后 `causeReason` 恒为 null。现在 `err.reason = vendor.reason || vendor.detail`，管理器返回 `causeReason: 'WRITER_TOOL_NOT_WRITABLE' / 'TESTER_CHANNEL_MISSING'`。
- 修 bug：`applyRoleSplitEdits` 一开始把**整棵沙箱树**当 `actualPaths` 返回，于是私有副本自带的 `package.json` 每波都被判成「批准外新边」，集成里第一次批准就撞 `DELTA_APPROVAL_REQUIRED`。改回只返回真正写过的路径。

### ② `project/role-execution.js`：单任务波复算、宿主钩子、盲测、归因（根因：`if (waveTasks.length > 1)` 让单任务波跳过复算）

- 复算条件改成 `waveTasks.length > 0`：单任务波也用 `candidateActualPaths`（写后实报路径）算新边，没有实报路径时**不拿计划写集顶替**，避免误报。
- 新增 `afterWave`（宿主写后复算钩子）与 `stageConflict`（差额卡暂存）：钩子报 `ok:false` 时先暂存差额卡再中止；`checkPostFreezeNewEdges` 自己判冲突时同样暂存。
- 新增 5b 段：冻结复算通过之后、发布证据之前跑 `blindTest`，失败码原样透传（`TESTER_CHANNEL_MISSING` 等），`stage: 'blind'`，成功则结果带 `blindTest`。
- `runRoleSplitExecution` 变薄包装：失败且调用方给了 `attribute` 时做 E 归因，返回 `{ ...result, attribution }`；归因器自身抛错包成 `ATTRIBUTION_FAILED`，不吞原始失败码。
- 回归：`test/r11-role-execution.js` 8 条行为用例（见下）。

### ③ `project/role-host-evidence.js`：通道无条件 + 通道厂商策略 + 同 ID 合并（根因：`declaresTesterChannel && testerChannels.length === 0` 只在「声明了」时才强制；`testerPool` 还留有复核池回退；目录规范化丢掉 `vendorUncertain`）

- 新增 `modelVendorPolicy(model)`（懒加载 `workers.resolveModelVendorPolicy`，取不到时按「厂商已知」保守处理）。
- `normalizeCatalogEntries`：每条按模型算策略，`vendorUncertain = raw.vendorUncertain === true || policy.vendorKnown === false`，并随条目往下传（不再在规范化时丢掉）。
- `testerChannels` 只收 `vendorUncertain !== true` 的通道；被拒的记进 `refusedChannels`（`auto` 模型的通道工具因此不入池）。
- `if (testerChannels.length === 0)` → 无条件 `SELECTION_ROLE_CAPABILITY_MISSING` / `reason: 'TESTER_CHANNEL_MISSING'` / `testerChannelMissing: true`，不再看 `requiredAdapters` 有没有声明；`testerPool = testerChannels`，**不再回退 reviewable**。
- 同 ID 目录条目与通道登记改为**合并能力**（`mergeChannelCatalogs` + 重复 toolId 合并 capabilities/kind），只有同 ID 的 model/family 互相矛盾才报错，不再报「适配器目录重复登记」。

### ④ `project/role-run.js`

- `readTrustedProposal` 的 `/tmp` 变异锚点仍在；本行只依赖它已有的 `causeCode` / `causeReason` 透传，未再改实现（`checkPostFreezeNewEdges` 的单任务早退改由 `role-execution.js` 的调用侧收口，避免破坏现有 46 条集成期望）。

### ⑤ 测试

- 新增 `test/r11-role-execution.js`（9 条）：单任务波放行 / 单任务波越界 → `DELTA_APPROVAL_REQUIRED` 且差额卡暂存 / 无实报路径不误报 / 宿主钩子报新边中止 + 暂存 / 钩子通过继续 / 盲测失败停在 `blind` / 盲测在冻结复算之后（order `['after-wave','blind']`）/ 写手失败挂归因 / 变异汇总。
- `test/r11-role-run.js`：`runRoleRunTests` 第一行挂上 `runRoleExecutionTests`（`test/unit.js` 的注册表不在本行文件清单内，故走套件内挂载）；I4G ② 与 I4H ①③、M39/M41/M42/M44 夹具按新语义补通道工具，**期望值一律不动**（例如 I4H ③ 仍是写 B / 测 A / 复 C，M44 仍是 FAMILIES_INSUFFICIENT）。
- `test/integration.js` 的 G2 准入夹具补一件通道工具 `role-test-adapter`（registry + installedAdapters + requiredAdapters 三处，期望值不动），并在同一条用例内加两段断言：
  - 6f：`pmB.proposeRoleSplit` → 批准（无人工注入）→ 生产链自动进入写手阶段，无传输时 `status: 'failed'` / `WRITER_TOOL_NOT_WRITABLE` / `WRITER_TRANSPORT_UNAVAILABLE`；注入写手替身与盲测替身后 `status: 'writers-done'`、`waves: [['w1']]`、`blindTest.channel/toolId/passed` 正确、写手只调 1 次、`call.treeHash` 为 64 位、工作目录不在 `projB`、`projB/a.js` 一字节没动；
  - 6g：抽掉唯一通道工具（registry 字节备份 + 临时准入替换）→ `proposeRoleSplit` 返回 `CLASSIFICATION_INCOMPLETE` 且 `causeCode: 'SELECTION_ROLE_CAPABILITY_MISSING'`、`causeReason: 'TESTER_CHANNEL_MISSING'`，一张卡都不出（走项目管理器真入口，不是替身控制器）。

### 计数

- `npm test`：**862 passed, 0 failed**（基线 853/0，新增 9 条）。
- `npm run test:integration`：**46 passed, 0 failed, 7 skipped**（新增断言并入 G2 同一条用例，计数不变）。
- 专项：`test/r11-role-run.js` 单跑 **92 passed, 0 failed**（含新套件）。

### 变异（6 条，全部被捕获）

`test/r11-role-execution.js` 的变异汇总用例逐条只改 `project/role-execution.js` 一处，用同一批探针跑真实实现与变异实现并要求结果不同：

```
  变异计数：6 条，捕获 6 条，漏掉 0 条
    captured 单任务波跳过写后复算（真实=false / 变异=true）
    captured 丢弃宿主写后复算结果（真实=false / 变异=true）
    captured 盲测失败也继续往下跑（真实=false / 变异=true）
    captured 检出新边却不暂存差额卡（真实=1 / 变异=0）
    captured 失败不做 E 归因（真实=true / 变异=false）
    captured 盲测结果不落账（真实=true / 变异=false）
```

`role-run.js` / `role-host-evidence.js` 侧原有 M20–M46 探针（同波新边、通道回退、目录去重、重包丢码等）仍全部捕获，其中 M22 锚点随本行复算条件一起更新。

## 残余风险

1. 写手与盲测的真实适配器调用仍依赖注入的传输（`roleSplitWriterTransport()` / `roleSplitBlindTestDriver()`）——本行只把**调用链**接进生产代码，真实 Qoder 二进制启动与真实盲测驱动留给后续接线（I5B 之后）。
2. `freeze` 的归属表按「写手实报写过的路径」建，写手若谎报 `edits`（声称改了 A 却改 B），写前拦截会拒；但若写手绕过接口直接改沙箱文件，`afterWave` 只报新边、不报「改了但没报」，这部分仍靠下一次冻结复算兜。
3. 生产链目前只在写手阶段后 `status: 'writers-done'` 停住，合成/发布/续撤属 I5B。
