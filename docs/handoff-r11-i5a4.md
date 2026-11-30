# R11-I5A4 交接文档

## 起因 / 改了什么

**起因**：`docs/review-r11-i5a3.md` 复核发现 R11-I5A3 残留 5 项 P2 问题及 1 项外部依赖差额卡缺口：选人层仅在目录打标却未在候选判定读 `echoBackfill` 且冻结选角丢失目录真实模型名（P2-1）；波后复算只取首个沙盒图、未传写后契约与真实剩余次数、外部依赖（`package.json` 依赖声明变化与未解析外部包引用）被忽略且差额卡暂存失败（`{ ok: false }`）因 truthy 误标为 `awaiting-delta`（P2-2）；盲测接口包契约为空且冻结树只取 `dirs[0]`（P2-3）；租约默认全按 `add` 发放导致修改既有文件报 `OPERATION_MISMATCH`、E 归因绕过 `decideRoleRecovery` 持久化并硬编码首次失败次数 2、异常 `catch` 分支缺少归因（P2-4）；测试通道缺模型时回退 `toolId` 绕过 `vendorKnown:false` 且未读取已注册运行时适配器模型元数据（P2-5）。

**改了什么**：逐项在允许修改的生产文件（`project/role-host-evidence.js`、`project/role-dependencies.js`、`project/role-scope.js`、`project/role-run.js`、`project/run.js`）完成修复，更新受 P2-1/P2-5 影响的旧夹具（未改动任何既有断言期望），并将复核员扩展探针与外部依赖 4 条套件全部落盘为正式回归测试，在 `/tmp` 副本执行 9 条独立变异测试（9/9 捕获）。

---

## 逐项根因 → 修法 → 回归名

### P2-1：三角色候选判定检查 `echoBackfill`（排除内置 Qoder）并保留目录真实模型名
- **根因**：
  1. `project/role-host-evidence.js` 中 `isVerifiedVendorEntry` 未检查 `entry.echoBackfill` / `HOST_REQUEST_BACKFILL_TOOLS`，`testerChannels` 未过滤 `echoBackfill`，`bindSelectionToAdapterEvidence` 未拦 `echoBackfill`，导致内置 `sandbox-writer:qoder` 在选人层未被排除。
  2. `project/role-tests.js` 的 `selectRoleVendors` 不保留原始 `model`，`verifyVendorSelection` 直接拷贝输出导致卡上丢掉 `Qwen4-Max` 等真实目录模型名。
  3. `project/run.js` 的 `hostVendorEvidence` 只读静态目录，未合并通过 `workers.listRoleSplitAdapters()` 注册的非回填运行时写手适配器。
- **修法**：
  1. `project/role-host-evidence.js`：`isVerifiedVendorEntry`、`bindSelectionToAdapterEvidence`、`testerChannels` 均拒绝 `echoBackfill === true` 与 `HOST_REQUEST_BACKFILL_TOOLS`（返回 `ECHO_BACKFILL_ONLY`）。
  2. `project/role-host-evidence.js`：`verifyVendorSelection` 通过 `preserveModel` 保留原条目非空 `model`（无 `model` 的旧夹具不增键，指纹不变）。
  3. `project/run.js`：`hostVendorEvidence` 合并 `workers.listRoleSplitAdapters()` 中带有效 `toolId/model/family` 的运行时适配器（不覆盖内置 Qoder 标记）。
- **回归名**：
  - `test/r11-role-host-evidence.js`：`R11-I5A4 P2-1 选人层排除 echoBackfill（含内置 Qoder）并保留目录真实模型名 Qwen4-Max`

### P2-2：多沙盒依赖图合并、写后契约、真实剩余次数、外部依赖差额卡与暂存失败收口
- **根因**：
  1. `project/run.js` 的 `roleSplitWaveRecompute` 在首个沙盒建图成功后即 `return`，忽略后续沙盒的新增依赖边；`afterContracts` 与 `remainingCalls` 未用写后真值与扣减后的剩余预算。
  2. 过滤 `resolution-input` 边后，未单独比对 `package.json` 依赖声明变化与代码新增未解析外部包引用，导致新增外部依赖漏出差额卡。
  3. `project/run.js` 仅检查 `result.deltaCard` 真值，暂存失败返回 `{ ok: false, code: 'NO_ACTIVE_PLAN' }` 时被误标为 `awaiting-delta`。
- **修法**：
  1. `project/role-dependencies.js`：新增 `mergeDependencyGraphs(graphs, { ownerByPath })` 按写手路径归属合并多沙盒依赖图；新增 `compareExternalDependencies` 独立比对 `package.json` 四类依赖段（`dependencies`/`devDependencies`/`optionalDependencies`/`peerDependencies`）增删改与新增未解析外部包引用（`unresolved-specifier`/`unresolved-package-target`/`resolution-error`，排除相对路径、`#` 与 `node:` 内置模块）。
  2. `project/role-run.js`：`checkPostFreezeNewEdges` 保留 `resolution-input` 过滤（普通批准新文件 `fresh.js` 阳性对照不误报），并接入 `compareExternalDependencies`，任一变化均触发 `needsDeltaCard: true`。
  3. `project/run.js`：`roleSplitWaveRecompute` 为每个沙盒建图并调用 `mergeDependencyGraphs`，传入真实 `baselineDir`、`afterContracts`、`currentRemainingCalls()`（按 `maxCalls - spentCalls` 实时扣减）；仅在 `result.deltaCard && result.deltaCard.ok === true` 时标记 `awaiting-delta`，否则收口 `failed` 并记 `deltaCode`。
- **回归名**：
  - `test/r11-role-execution.js`：`R11-I5A4 P2-2 外部依赖套件（4 条）：新增普通文件放行；改 package.json 依赖/新增未解析外部包/两者同时触发差额卡`
  - `test/r11-role-execution.js`：`R11-I5A4 P2-2 多沙盒依赖图合并：sandbox[0] 无新边、sandbox[1] 新增跨模块依赖边 → 合并图必捕获`
  - `test/integration.js`：R11-G2 `6m`（普通新文件 `fresh.js` 放行 + 未解析外部包 `require('left-pad')` 触发 `awaiting-delta`）

### P2-3：盲测接口包携带核准契约 + 冻结合成包含全部写手改动的合并树
- **根因**：
  1. `project/role-run.js` 的 `ROLE_SPLIT_TASK_KEYS` 未包含 `contracts`，`project/run.js` 的 `blindTest` 硬编码 `contracts: []` 与 `contractsAfter: []`。
  2. `project/run.js` 的 `freeze` 直接将 `dirs[0]` 交给 `lastFrozen` 与盲测，多写手波次下其余写手的改动在盲测树中缺失，且 `freeze` 返回 `treeHash: null`。
- **修法**：
  1. `project/role-run.js`：`ROLE_SPLIT_TASK_KEYS` 增加 `'contracts'`，在 `normalizeRoleSplitTasks` 中严格校验 `id`/`from`/`to`/`signature`。
  2. `project/run.js`：`freeze` 复算全部沙盒通过后，在 `runRoot/frozen-merged` 基于基线复制并叠加全部写手的 `added`/`modified`/`deleted` 差异，计算 `mergedTreeHash`；`blindTest` 使用合并冻结树，传入核准 `packContracts` 与写后 `latestAfterContracts`。
- **回归名**：
  - `test/integration.js`：R11-G2 `6l`（双写手并行波次合并冻结树同时暴露 `./a.js` 与 `./b.js` 公开入口，盲测接口包携带核准契约 `c-a`）

### P2-4：租约真实操作类型 + `decideRoleRecovery` 持久化与真实失败计数 + `catch` 归因
- **根因**：
  1. `project/run.js` 发放租约时传字符串路径，被 `role-scope.js` 默认成 `operation: 'add'`，写手返回 `edits` 修改既有文件时触发 `OPERATION_MISMATCH`；`createWriteAuthorizer.authorize` 也未放行 `delete` 租约。
  2. `attributeRoleSplitFailure` 绕过 `role-run.js` 的 `decideRoleRecovery` 与持久化存储，首次调用即硬编码 `testFailureCount: 2`；`ROLE_SPLIT_RUN_THREW` 两处 `catch` 分支未执行归因。
- **修法**：
  1. `project/run.js`：`startWriter` 按基线文件是否存在分别授予 `modify`（附 `baselineHash`）/ `delete` / `add`；`applyRoleSplitEdits` 支持 `delete` 操作；`project/role-scope.js` 的 `createWriteAuthorizer.authorize` 放行 `entry.operation === 'delete' && operation === 'delete'`。
  2. `project/run.js`：`attributeRoleSplitFailure` 改走 `role-run.js` 的 `decideRoleRecovery` + 持久化 `storePath`，并按持久化计数文件真实递增失败次数（首轮为 1、二轮为 2，不再硬编码 2）；`runApprovedRoleSplitPlan` 与 `startApprovedRoleSplitDispatch` 两处 `catch` 均调用归因并落盘 `attribution`。
- **回归名**：
  - `test/r11-role-execution.js`：`R11-I5A4 P2-4 租约 delete 操作放行 + 真实失败计数（首轮 1 次不硬编码 2）与 decideRoleRecovery 持久化`
  - `test/integration.js`：R11-G2 `6l`（写手返回 `edits` 修改既有文件 `a.js` 通过租约校验不再报 `OPERATION_MISMATCH`）

### P2-5：测试通道无声明模型不得回退 `toolId` 绕过 `vendorKnown:false`，并读取运行时适配器元数据
- **根因**：`project/role-host-evidence.js` 在 `declaredModel === ''` 时用 `toolId` 顶替模型，且仅在 `declaredModel !== ''` 时检查 `policy.vendorKnown === false`，导致缺模型测试通道绕过厂商核验，且未查询 `workers.getRoleSplitAdapter(toolId)` 的运行时模型元数据。
- **修法**：`project/role-host-evidence.js` 新增 `runtimeRoleSplitAdapter(toolId)` 查询 `workers.getRoleSplitAdapter(toolId)`，解析顺序为 `meta.model → catalogEntry.model → runtimeAdapter.model`；当 `declaredModel === ''` 时无条件标为 `vendorUncertain: true`（`reason: 'TESTER_MODEL_MISSING'`），不再用 `toolId` 绕过 `vendorKnown:false`。
- **回归名**：
  - `test/r11-role-host-evidence.js`：`R11-I5A4 P2-5 测试通道缺模型拒入池，运行时适配器声明的 space-bunny/auto 拒、kimi-k2 过`

---

## 测试结果与沙箱限制说明

### 本机沙箱内可运行测试（全部实跑计数）
| 测试文件 | 结果 | 备注 |
| --- | --- | --- |
| `node test/r11-role-host-evidence.js` | **28 passed, 0 failed** | 含 P2-1 / P2-5 新增回归 |
| `node test/r11-role-execution.js` | **14 passed, 0 failed** | 含 P2-2 外部依赖 4 条 + 多沙盒合并 + P2-4 回归 + 原有 10 条内置变异全捕获 |
| `node test/r11-role-dependencies.js` | **15 passed, 0 failed** | 无回归 |
| `node test/r11-role-scope.js` | **18 passed, 0 failed** | 无回归 |
| `node test/r11-role-tests.js` | **26 passed, 0 failed** | 无回归 |
| `node test/r11-role-recovery.js` | **14 passed, 0 failed** | 无回归 |
| `node test/r11-role-plan.js` | **12 passed, 0 failed** | 无回归 |
| `node test/r11-role-integration.js` | **71 passed, 0 failed** | 无回归 |
| `node test/r11-role-run.js` | **96 passed, 2 failed** | 2 条失败（`P1-3/P2-1` 与 `架构必抓变异` 中 `readProcessStartTime`）均因当前沙箱禁止执行 `/bin/ps`（`/bin/sh: /bin/ps: Operation not permitted`），未屏蔽或改动该断言 |
| `node --check test/integration.js` | **syntax OK** | 语法检查通过 |

### 沙箱内无法运行的测试（如实记录，未屏蔽）
1. **`npm test`（`node test/unit.js`）**：运行至 `chatCompletions 协议与错误归一化` 启动本地 mock HTTP 服务时被当前无网络沙箱阻断，报错 `Error: listen EPERM: operation not permitted 127.0.0.1`（前 5 条 SSE 解码测试正常通过）。
2. **`npm run test:integration`（`electron test/integration.js`）**：Electron 进程在当前沙箱报错 `sandbox_extension_issue_file_to_process failed ... Operation not permitted`、`ENOENT: /Users/a1/.gemini/users/user1/Desktop/qoder-test-note.txt` 并以 `SIGTRAP` 退出（且后续亦需绑定 `127.0.0.1` 本地 mock 服务）。上述两项需在非受限本机环境串行复跑验收。

---

## 独立变异测试记录（`/tmp/r11-i5a4-mut` 副本，9/9 捕获）

先验证 `/tmp/r11-i5a4-mut` 副本基线全绿（`r11-role-host-evidence.js` 28/0、`r11-role-execution.js` 14/0），再逐条注入独立变异并还原：

| 编号 | 目标文件 | 变异内容 | 执行套件 | 结果与计数 |
| --- | --- | --- | --- | --- |
| M1 | `project/role-host-evidence.js` | `isVerifiedVendorEntry` 跳过 `echoBackfill` / `HOST_REQUEST_BACKFILL_TOOLS` 检查 | `test/r11-role-host-evidence.js` | **KILLED**（27 passed, 1 failed） |
| M2 | `project/role-host-evidence.js` | `verifyVendorSelection` 丢弃 `model` 字段 | `test/r11-role-host-evidence.js` | **KILLED**（27 passed, 1 failed） |
| M3 | `project/role-dependencies.js` | `mergeDependencyGraphs` 只返回第一个沙盒图（不合并） | `test/r11-role-execution.js` | **KILLED**（13 passed, 1 failed） |
| M4 | `project/role-dependencies.js` | `compareExternalDependencies` 禁用 `package.json` 依赖段比对 | `test/r11-role-execution.js` | **KILLED**（13 passed, 1 failed） |
| M5 | `project/role-dependencies.js` | `compareExternalDependencies` 禁用未解析外部包引用比对 | `test/r11-role-execution.js` | **KILLED**（13 passed, 1 failed） |
| M6 | `project/role-run.js` | `checkPostFreezeNewEdges` 去掉 `resolution-input` 过滤（破坏普通新文件阳性对照） | `test/r11-role-execution.js` | **KILLED**（13 passed, 1 failed） |
| M7 | `project/role-scope.js` | `createWriteAuthorizer.authorize` 移除 `delete` 操作放行 | `test/r11-role-execution.js` | **KILLED**（13 passed, 1 failed） |
| M8 | `project/role-host-evidence.js` | 测试通道缺模型时按旧逻辑用 `declaredModel !== ''` 绕过 `vendorKnown:false` | `test/r11-role-host-evidence.js` | **KILLED**（27 passed, 1 failed） |
| M9 | `project/role-host-evidence.js` | 测试通道不查询 `workers.getRoleSplitAdapter(toolId)` 运行时适配器模型元数据 | `test/r11-role-host-evidence.js` | **KILLED**（27 passed, 1 failed） |

- **变异统计**：共 9 条独立变异，捕获 **9 条**，逃逸 **0 条**（捕获率 100%）。

## 允许修改文件范围核对
仅修改了本行允许清单内文件：`project/role-host-evidence.js`、`project/role-dependencies.js`、`project/role-scope.js`、`project/role-run.js`、`project/run.js`、`test/r11-role-host-evidence.js`、`test/r11-role-execution.js`、`test/r11-role-run.js`、`test/integration.js`、`docs/handoff-r11-i5a4.md`、`tasks/BOARD.md`（仅改 R11-I5A4 行状态）。未触碰任何禁改文件，全程未执行任何 git 命令，未读取 `.env`。
