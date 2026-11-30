# R11-I5A5 交付文档

## 起因

`R11-I5A4R`（`docs/review-r11-i5a4.md`）复核结论为不通过，在四组常规探针与 13/13 独立变异全绿的基础上，通过 4 条新增边界探针暴露出四个缺口，并指出旧探针夹具中的 Qoder 写手应替换为独立登记 ID 的非回填适配器纳入正式回归：

1. **缺口 ①（运行时适配器 `echoBackfill` 透传缺失）**：`workers/index.js:508–519` 归一化运行时注册的写手/测试适配器时丢弃了 `echoBackfill` 字段，导致外部或运行时注册且声明 `echoBackfill: true` 的适配器在选人层无法被排除（仅内置 Qoder 被专门拦截）。
2. **缺口 ②（同 ID 契约签名变更与重排预算失真）**：`project/run.js` 写手阶段直接使用适配器返回体 `response.contracts`（未由宿主从候选树自算写后契约）；`project/role-run.js:checkPostFreezeNewEdges` 在 `conflicts.length === 0` 分支未检查同 ID 契约签名变更，导致单任务/无两两冲突波次漏弹 C1 差额卡并直接进入 D 盲测；`project/run.js:roleSplitWaveRecompute` 固定传 `currentPlan: null` 与 `candidateExtraCalls: 0`，未按真实剩余调用预算计算差额调用数。
3. **缺口 ③（批准任务不支持 `deletes` 且须保住老板删除确认 `R9-DEL`）**：`project/role-run.js` 的 `ROLE_SPLIT_TASK_KEYS` 与任务校验拒绝 `deletes` 字段，`project/run.js` 写前未发放 `delete` 租约、冻结归属表未生成 `operation: 'delete'`；接入后仍必须保证合并发布阶段强制触发老板删除确认（`R9-DEL`），不能因任务已批准而绕过。
4. **缺口 ④（E 归因计数未按计划/任务/契约隔离）**：`project/run.js:attributeRoleSplitFailure` 的计数键仅包含 `${memberSpaceId}:${stage}:${code}` 且无条件写死 `sameContract: true`，导致同一项目下两张不同任务卡各失败一次被错误累计为 `weak_capability`。

---

## 改了什么

本次严格只在 `R11-I5A5` 允许文件清单内修改，未碰 `index.html`、`leader.html`、`project/role-tests.js`、`.env` 与 `.git/`。

### 1. `workers/index.js`（缺口 ①）
- **根因**：`normalizeRoleSplitAdapter` 构造归一化对象时未复制 `input.echoBackfill`，导致运行时注册适配器声明 `echoBackfill: true` 后在目录条目中丢失。
- **修法**：
  - `workers/index.js:517`：在 `normalizeRoleSplitAdapter` 返回对象中保留 `echoBackfill: input.echoBackfill === true`。
  - `workers/index.js:603`：在 `buildQoderRoleSplitAdapter` 显式声明 `echoBackfill: true`，与运行时适配器统一走选人层 `echoBackfill` 闸门。
- **回归测试名**：
  - `test/r11-role-host-evidence.js`：`R11-I5A5 缺口①：运行时写手/测试适配器声明 echoBackfill:true 保留标记并在选人层被排除`
  - `test/r11-role-execution.js`：`R11-I5A5 缺口①（边界探针转正）：真实项目管理器拒绝 echoBackfill:true 运行时写手，放行独立注册非回填写手`

### 2. `project/role-run.js`（缺口 ②、缺口 ③）
- **缺口 ② 根因**：`checkPostFreezeNewEdges` 仅比对新增契约 ID，未调用 `compareContracts` 识别同 ID 契约签名/端点变化；且在 `conflicts.length === 0` 时未将 `affectedContracts` 纳入 `needsDeltaApproval` 判定，单任务波修改既有契约签名会直接放行进入 D。
- **缺口 ② 修法**：
  - 引入 `./role-dependencies` 的 `compareContracts`。
  - `project/role-run.js:704`：合并 `addedContracts` 与 `changedContracts` 得到 `affectedContracts`。
  - `project/role-run.js:787–866`：在无两两冲突与有冲突分支均将 `affectedContracts.length > 0` 纳入差额判定，使同 ID 契约签名变化稳定停在 C1 并产出差额卡（`addedContracts` / `changedContracts` / `addedCalls`），不进入 D。
- **缺口 ③ 根因**：`ROLE_SPLIT_TASK_KEYS` 缺少 `'deletes'`，`normalizeRoleSplitTasks` 拒绝带 `deletes` 的任务卡；`stageMergeCard` 未自动把 `ops` 中的 `delete` 操作沉淀进 `sensitiveOps`。
- **缺口 ③ 修法**：
  - `project/role-run.js:1422–1481`：`ROLE_SPLIT_TASK_KEYS` 新增 `'deletes'`，`normalizeRoleSplitTasks` 按与 `writes`/`entries` 相同的路径规范化与越界校验逻辑校验 `deletes`。
  - `project/role-run.js:2751–2771`：`stageMergeCard` 自动扫描 `ops`（兼容 `op.relPath` 与 `op.path`），对所有 `delete` 操作自动追加 `{ id: 'delete:' + opPath, type: 'delete', path: opPath }` 到 `sensitiveOps`，确保 `approveMerge` 仍走 `parseApprovedSensitiveOps` 强制老板逐项确认删除（不绕过 `R9-DEL`）。
- **回归测试名**：
  - `test/r11-role-execution.js`：`R11-I5A5 缺口②（边界探针转正）：同 ID 契约签名变更（宿主自算候选树与返回体变更）触发 C1 差额卡且不进 D，重排按真实剩余量算差额`
  - `test/r11-role-execution.js`：`R11-I5A5 缺口③（边界探针转正）：批准任务 deletes 授予删除租约、冻结生成 delete 归属，合并发布仍强制老板删除确认（R9-DEL）`

### 3. `project/run.js`（缺口 ②、缺口 ③、缺口 ④）
- **缺口 ② 根因**：`startWriter` 直接信任写手适配器返回的 `response.contracts`；`roleSplitWaveRecompute` 固定传 `currentPlan: null` 与 `candidateExtraCalls: 0`。
- **缺口 ② 修法**：
  - `project/run.js:10778`（调用点 `project/run.js:11469`）：新增 `extractModuleExportSurface` 与 `derivePostWriteContracts`，在宿主侧对比 `baselineDir` 与 `sandboxDir` 导出面自算写后契约，不再单方面信任适配器返回体（同时校验声明契约，防止适配器返回空契约掩盖候选树真实签名变更）。
  - `project/run.js:10858`（调用点 `project/run.js:11518`）：`roleSplitWaveRecompute` 传入真实 `currentPlan`（含 `planRevision`），并按实际剩余调用预算计算 `candidateExtraCalls = Math.max(0, waveTaskList.length - safeRemainingCalls)`。
- **缺口 ③ 根因**：`hostProposalFor` 缓存键、批准路径集合、写前租约发放与冻结归属表均未处理 `task.deletes`；同时冻结生成的盲测入口此前写死 `acceptanceId: '${claim}:acceptance'`，与任务卡显式 `acceptanceIds` 不一致。
- **缺口 ③ 修法**：
  - `hostProposalFor` 缓存键纳入 `task.deletes`；`approvedPaths` 与 `allowedTaskPaths` 纳入 `deletes`。
  - `startWriter` 写前按 `operation: 'delete'` 向 `deletes` 路径发放删除租约。
  - `freeze` 对已删除的批准路径生成 `operation: 'delete'` 归属条目并记录 `deletedPaths` 与 `sensitiveOps`；盲测入口 `acceptanceId` 改为对齐 `card.tasks` 的首个 `acceptanceId`（缺省时回退 `${claim}:acceptance`）。
- **缺口 ④ 根因**：`attributeRoleSplitFailure` 计数键未包含 `planId`/`taskId`/`contractKey`，且硬编码 `sameContract: true`。
- **缺口 ④ 修法**：
  - `project/run.js:11089`（调用点 `project/run.js:11168`）：新增 `computeRoleSplitContractKey` 与 `isRoleSplitSameContract`，将计数键收敛为 `${planScope}:${taskScope}:${contractKey}:${stage}:${code}`，按真实契约比对与复现次数计算 `sameContract`。
  - `runApprovedRoleSplitPlan` 所有失败归因路径（`abortRun`、`attribute`、`catch`）均透传 `planId`、`taskId`、`writes`、`deletes`、`beforeContracts`、`afterContracts`。
- **回归测试名**：
  - `test/r11-role-execution.js`：`R11-I5A5 缺口④（边界探针转正）：同项目两张不同任务卡各失败一次不累计成 weak_capability`
  - `test/r11-role-execution.js`：`R11-I5A5 旧探针夹具去 Qoder 化回归：内置 Qoder 作负例被拒，独立非 Qoder 写手跑通双沙盒合图新边与错厂回显拒绝`

### 4. `test/r11-role-host-evidence.js` 与 `test/r11-role-execution.js`
- 未修改任何既有测试用例的期望值。
- 新增 6 条正式回归（覆盖 4 条 `I5A4R` 边界探针转正 + 1 条运行时适配器 `echoBackfill` 单测 + 1 条旧探针夹具去 Qoder 化回归）。

---

## 正式代码调用点核对（非 `test/`）

| 改动项 | 正式定义位置 | 正式调用点 |
|---|---|---|
| 运行时适配器保留 `echoBackfill` | `workers/index.js:517`、`workers/index.js:603` | `project/role-host-evidence.js` 选人过滤与 `project/run.js` 目录采集 |
| 宿主自算写后契约 `derivePostWriteContracts` | `project/run.js:10778` | `project/run.js:11469`（`startWriter` 写后阶段） |
| 波后真实预算重排 `roleSplitWaveRecompute` | `project/run.js:10858` | `project/run.js:11518`（`runApprovedRoleSplitPlan` 每波复算） |
| 同 ID 契约变更 C1 差额拦截 | `project/role-run.js:704,787–866` | `project/run.js:10858` → `roleRun.checkPostFreezeNewEdges` |
| 批准任务 `deletes` 校验与删除确认兜底 | `project/role-run.js:1422–1481,2751–2771` | `project/run.js` 出卡/批准/写前租约/冻结与 `stageMergeCard` |
| E 归因按计划/任务/契约收敛 | `project/run.js:11089,11168` | `project/run.js` `attributeRoleSplitFailure` 全失败路径 |

---

## 测试结果与沙箱限制说明

所有未受沙箱限制的 R11 专项测试与语法检查均在本工作区最终代码上直接执行通过；受当前 macOS 沙箱限制无法运行的测试均已如实记录，未跳过、未屏蔽、未改测试凑数。

| 测试命令 | 结果 | 说明 |
|---|---|---|
| `node test/r11-role-host-evidence.js` | **29 passed, 0 failed** | 较 I5A4（28/0）新增 1 条 |
| `node test/r11-role-execution.js` | **19 passed, 0 failed** | 较 I5A4（14/0）新增 5 条（含内置 10/10 变异检查） |
| `node test/r11-role-dependencies.js` | **15 passed, 0 failed** | 全绿 |
| `node test/r11-role-scope.js` | **18 passed, 0 failed** | 全绿 |
| `node test/r11-role-tests.js` | **26 passed, 0 failed** | 全绿 |
| `node test/r11-role-recovery.js` | **14 passed, 0 failed** | 全绿 |
| `node test/r11-role-plan.js` | **12 passed, 0 failed** | 全绿 |
| `node test/r11-role-integration.js` | **71 passed, 0 failed** | 全绿 |
| `node test/r11-role-run.js` | **103 passed, 2 failed** | 仅 2 条因沙箱禁止 `/bin/ps`（`Operation not permitted`：`P1-3/P2-1` 与 `架构必抓变异`）失败，其余 103 条全绿 |
| `node --check workers/index.js project/role-run.js project/run.js test/integration.js` | **0 errors** | 语法检查全通过 |
| `npm test`（`node test/unit.js`） | **沙箱受阻（未通过）** | 无网络沙箱禁止绑定 `127.0.0.1` 本地 mock HTTP 服务（`Error: listen EPERM: operation not permitted 127.0.0.1`），需在老板本机串行复跑 |
| `npm run test:integration`（`electron test/integration.js`） | **沙箱受阻（未通过）** | Electron 沙箱启动失败（`sandbox_extension_issue_file_to_process failed ... 1 (Operation not permitted)`、`ENOENT: .../Desktop/qoder-test-note.txt`、`SIGTRAP`），需在老板本机串行复跑 |

### 禁区核对
- `project/role-tests.js` SHA-256：`1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`（与 `R11-I5A4R` 基线完全一致，未改动）。
- `index.html`、`leader.html`、`.env`、`.git/` 均未改动；全程未运行任何 `git` 命令。

---

## 独立变异测试（`/tmp/r11-i5a5-mut` 副本亲手执行）

在 `/tmp/r11-i5a5-mut` 独立副本中先核对基线全绿（`r11-role-host-evidence.js` 29/0、`r11-role-execution.js` 19/0），随后逐条注入 8 个单点变异（四个缺口各 2 条），全部捕获后再清理 `/tmp/r11-i5a5-mut`：

| 编号 | 对应缺口 | 变异位置与内容 | 验证套件 | 变异后计数 | 结论 |
|---|---|---|---|---|---|
| M1 | 缺口 ① | `workers/index.js`：`normalizeRoleSplitAdapter` 丢弃 `echoBackfill` | `test/r11-role-host-evidence.js` | 28 passed, 1 failed | **捕获** |
| M2 | 缺口 ① | `project/role-host-evidence.js`：`isVerifiedVendorEntry` 忽略 `echoBackfill === true` | `test/r11-role-host-evidence.js` | 27 passed, 2 failed | **捕获** |
| M3 | 缺口 ② | `project/run.js`：`startWriter` 回退为直接信 `response.contracts`（不用 `derivePostWriteContracts`） | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |
| M4 | 缺口 ② | `project/role-run.js`：`checkPostFreezeNewEdges` 在 `conflicts.length === 0` 时忽略 `affectedContracts` | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |
| M5 | 缺口 ② | `project/role-run.js`：`checkPostFreezeNewEdges` 强制 `extraCallsNeeded = 0` | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |
| M6 | 缺口 ③ | `project/role-run.js`：`ROLE_SPLIT_TASK_KEYS` 移除 `'deletes'` | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |
| M7 | 缺口 ③ | `project/role-run.js`：`stageMergeCard` 跳过把 `delete` 操作写入 `sensitiveOps` | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |
| M8 | 缺口 ④ | `project/run.js`：`attributeRoleSplitFailure` 计数键回退为 `${memberSpaceId}:${stage}:${code}` | `test/r11-role-execution.js` | 18 passed, 1 failed | **捕获** |

**汇总**：**8 条变异，8 条捕获，0 条漏网**。
