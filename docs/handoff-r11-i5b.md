# R11-I5B 交付：生产执行入口·后半（合成 → 发布 → 续撤）

## 起因

R11-I5A 把「批准 → 写手 → 盲测」接进了 `project/run.js` 的生产路径，但链路停在写手结束：合成冻结树、执行副本全量测试、异厂分段复核、自动暂存合并卡、老板批准后的真实发布（锁内复验 + 基线快照 + `publishOnce`）都没有生产实现，`main.js` 只在测试模式下才注入 `applyFn`，`recoverOnRestart` 的 `baselineSnapshot` 恒为 `null`。

Muse 14:30 追加一项：合成树全量测试必须接住四类常规接口变化（返回格式对象改数组、加带默认值参数影响原调用、构造函数原型方法改名、同步改异步），项目自带测试红时不许出合并卡；写后运行时形状探针在生产路径关掉，只因探针存在的旧期望可以改并逐条列出。

## 改了什么

### 1. `project/role-execution.js`（F 阶段的可复用原语）

- 新增 `scanTreeFiles(root, { ignoreDirs, skipHostMeta })` / `treeHashFromFiles(files)`（launcher 口径 `rel\0size\0sha\n`）/ `entriesFromFiles(files)`。
- 新增 `planPublishOps(baselineEntries, finalFiles)`：按基线 vs 最终树算出 `add/modify/delete` 三类操作，删除项单列。
- 新增 `composeMergeTree({ baselineDir, sources, targetDir })`：复制基线后只覆盖各写手私有副本的真实差异，并按 `deleted` 真删；`sealFrozenTree` / `unsealTree` 负责冻结树权限（文件 0400；**目录不封**，否则临时目录清理 `ENOTEMPTY`）。
- 波后判定新增「协调类差额」通道：`coordinationClass = edges.needsDeltaCard === true && edges.needsDeltaApproval !== true`，这类差额交给宿主 `afterWave` 决定放行/串行重做/差额卡，不再在编排层直接判冲突（否则 I5A12 的自动重做、`pass-no-dependents` 永远走不到）。

### 2. `project/test-runner.js`（执行副本口径）

`runProjectTests` 尾部改为按**执行副本**枚举算 `postTreeHash`，并与来源绑定 `sourceTreeHash` 分开记录；返回新增 `sourceTreeHash / execTreeChanged / sourceChangedDuringTest`。这样「后置树哈希」不再取自来源绑定。

### 3. `project/run.js`（生产 F + 发布材料）

- `finalizeRoleSplitPublish`：合成合并树 → 扫基线/最终树 → 封冻 → `planPublishOps`（空则 `MERGE_DIFF_EMPTY`）→ 解封复制到 `<runRoot>/publish/exec` 再封回 → 以执行副本为绑定跑 `node test.js` → `evaluateTestEvidence`（不过 → `PROJECT_TESTS_FAILED`，`stage: 'test'`）→ 逐写手分段复核（`roleSplitReviewerTransport` + `createExecutionEchoInvoker` 宿主凭证 + `verifyActualEchoBatch`）→ 闸门 `evaluateCandidate` 自己跑测试 → `stageMergeCard`。
- 闸门参数对齐其硬要求：`candidateDir` = `<runRoot>/publish/frozen`（`copiesRoot` 的直接叶子）、`copiesRoot`/`appDataRoot`/`sandboxTmp` 全部 `realpath`（macOS `/var` → `/private/var`），并显式传入 `nodeBin: resolveExecutable('node')`——Electron 主进程里 `process.execPath` 是 Electron 本体，闸门拿它跑 `node test.js` 会在沙盒里 `SIGABRT`。
- 运行终态：成功 → `merge-card-staged`；失败在 `stage` 上区分 `test` / `review` / `gate` / `lease`；只有「差额卡真的暂存成功」才是 `awaiting-delta`。
- 发布材料落到宿主内存表 `roleSplitPublishMaterials`，新增 `getRoleSplitPublishMaterials(planIdOrMergeCardId)`、`getRoleSplitBinding()`，供 `main.js` 生产发布使用。
- 启动时给控制器传 `buildBaselineSnapshot`，`recoverOnRestart` 拿到真实快照，不再是 `null`。
- 写后运行时形状探针：生产默认关（`ROLE_SPLIT_RUNTIME_SHAPE_PROBE_ENABLED = false`，只保留诊断），仅在 `deps.roleSplitRuntimeShapeProbe === true` 时打开。

### 4. `project/role-run.js` / `main.js`

- `createRoleSplitController` 接受 `buildBaselineSnapshot`，恢复路径用真实快照。
- `approveMerge`：生产执行器自带锁与 `publishOnce`，不再套第二层；`apply.production === true` 时直接调执行器。
- `main.js` 的 `roleSplit:approveMerge` 构造 `productionApply`（取发布材料 → 校验绑定 → `rolePublishHost.executeProductionPublish`），`applyFn` 不再「只有测试模式才传」。

## 测试与计数

```
npm test                 → 906 passed, 0 failed
npm run test:integration → 46 passed, 0 failed, 7 skipped
npm test 与集成串行，均加 env -u ELECTRON_RUN_AS_NODE（否则 electron 以 node 起，报 setPath 未定义）
```

新增回归：

- `test/r11-role-execution.js`：四类常规接口变化各 1 条（返回对象改数组 / 加默认值参数 / 原型方法改名 / 同步改异步），项目自带测试红 → `PROJECT_TESTS_FAILED` 且 `pendingMergeCard === null`。
- `test/integration.js` G2：夹具补 `projB/test.js` 与两件复核适配器替身，生产链自己跑到 `merge-card-staged`（状态断言由 `writers-done` 前进为 `merge-card-staged`，其余判据未改）。

变异（`test/r11-role-execution.js` 表驱动，12 条全捕获）：

```
变异计数：12 条，捕获 12 条，漏掉 0 条
```

其中 R11-I5B 新增 2 条：`合并操作漏掉删除（删除不进发布清单）`、`合成树不删已删文件`；其余 10 条为 I5A 系列（单任务波复算、宿主写后复算、盲测失败必停、差额卡暂存、E 归因、盲测落账、真实差异看新增/改内容、越界写、写手失败码透传）。

## 依赖探针的旧期望（逐条列出）

`test/r11-role-execution.js` 的 `createProjectManager({ roleSplitRuntimeShapeProbe: true })` 显式打开探针。依赖它的用例是「写手不报 `response.contracts`、宿主从候选树自算导出面」这一族：

1. R11-I5A5 缺口②：同 ID 契约签名变更 → C1 差额卡且不进 D。
2. R11-I5A5 缺口②（宿主自算候选树与返回体变更）。
3. R11-I5A6 P2-1a：变量间接导出函数由一参变两参。
4. R11-I5A7 P2-1：单条 `const` 多 declarator 间接导出。
5. R11-I5A7 N26：每个写手只回传自己实际改动的契约。
6. R11-I5A8 P2-1：静态方括号 `module["exports"]` 间接导出。
7. R11-I5A12 十三例 / 协调重做上限 / 常规错六例。

生产路径不放行、不重做、不弹卡；这条开关只存在于测试施工里，且只能来自 `deps` 显式注入，不看环境变量。

## 残余

1. G2 的差额卡与合并卡暂存仍保留一段夹具直调（用于覆盖 `approveDelta` / 锁定码 / 两窗并发只发布一次的 IPC 面）；生产链自己产出的合并卡由同一用例里 `status === 'merge-card-staged'` 与 `pendingMergeCard` 断言覆盖。
2. 发布阶段当前只到「合并卡已暂存 + 生产 apply 可用」，真实写盘发布仍由 `__TEST_ROLE_SPLIT_APPLY__` 替身在集成里替代；生产执行器的锁内复验与 `publishOnce` 由 `role-publish-host` 单元覆盖。
3. 自动续撤、两窗 `waitedMs` 提示按看板挪到 R11-后续行，本行不做。
