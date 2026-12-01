# R11-I5B2 交付：合并卡到真实写盘的五项收口

## 起因

R11-I5BR 复核实测指出 I5B 的合并发布链路「修法到位、结果没到位」，五个可复现的问题（Muse 17:50 定稿，按结果验）：

1. 老板批准程序自动生成的合并卡后，项目文件夹里**零写入**——G2 里 `global.__TEST_ROLE_SPLIT_APPLY__` 一直在，`main.js` 只有在测试模式才注入 `applyFn`，生产路径根本没走到真实发布执行器。
2. 异厂复核分段结果没有真读 `verdict`，`reviewEvidence.verdict` 恒为 `'pass'`——复核判不通过也照样出合并卡。
3. 盲测用例是宿主写进**冻结树**的，而合成树只拼写手私有副本，执行副本里从来没有这些用例，「必有用例在合成树上真跑」是空话。
4. 续撤回执只说「已恢复」，`ok:true` 就结案，磁盘字节其实没核对（`tolerateUnrelatedChanges` 也会返回 ok）。
5. 有代码依赖的任务仍按同波并发跑，被依赖方不保证先跑；靠计划里手写 `dependsOn` 不算数（草案本就不写）。

## 改了什么

### ① 生产发布真的写盘（`test/integration.js` + 既有 `project/role-publish-host.js` 接线）

G2 新增 6h 段：删掉 `global.__TEST_ROLE_SPLIT_APPLY__`，用 `pmB.getRoleSplitPublishMaterials(planId)` 取自动暂存的合并卡材料，把 `rolePublishHost.executeProductionPublish` 作为 `applyFn`（`production = true`，锁内复验 + 真实基线快照 + `publishOnce`）交给 `approveRoleSplitMerge`，随后**直接读 `projB/a.js` 的字节**断言等于写手写入的内容，并断言 `pendingMergeCard === null`。为了让这条链路真能走通，`project/run.js` 的 F 段补齐了三处口径：

- `frozen.files` 按 `relPath` 排序、`frozen.treeHash` 用 launcher 口径（`rel\0size\0sha`），另存 `snapshotTreeHash`（`rel\0mode\0sha`）给合并卡与测试证据——混用会依次撞上 `FROZEN_STAGING_TAMPERED`、`MERGE_RECEIPT_TREE_MISMATCH`。
- 合并卡 `ops` 改成交付发布侧的形状 `{op, relPath, beforeHash, afterHash}`，并按 add → modify → delete 各自按路径排序；否则锁内重算判 `PUBLISH_DIFF_MISMATCH`。
- `sealFrozenTree` 现在把目录也封成 0500（`verifyFrozenStaging` 认这个口径），测试夹具清理前先 `unsealTree`。

### ② 复核不通过不出卡（`project/run.js`）

`finalizeRoleSplitPublish` 读完每段 `response.verdict`，任一不等于 `'pass'` 直接返回 `REVIEW_REJECTED`（detail 带通过段数），不再无条件写 `verdict: 'pass'`。

### ③ 盲测必需用例在合成树上真跑（`project/run.js`）

- 合成树造好之后，按 `blindTest.phase.submitted` 把盲测用例从冻结树来源复制进合成树（复制失败 → `BLIND_CASES_MISSING`，stage `merge`）。
- 必需集 = 盲测提交的路径 ∪ 卡面 `task.testPaths`；不在执行副本里 → `BLIND_CASES_MISSING`；逐条 `node --test <rel>` 跑，没过 → `BLIND_CASES_FAILED`（stage `test`）。两处都空（老夹具的空提交）时证据由项目自带测试承担，既有红线期望不动。

### ④ 续撤必须字节级核实（`project/role-integration.js`）

`journal.markRolledBack` 之前逐条核对：`add` 要求文件不存在；`modify`/`delete` 要求现盘 sha256 等于基线快照。不符即 `ROLLBACK_UNVERIFIED`，保持 `applying` 待核实，不写「已恢复」。字段用 `readBindingFileState` 的真实返回 `{ exists, sha256 }`（不是 `{state}`）。

### ⑤ 被依赖方先跑（`project/run.js` + `project/role-execution.js`）

- `roleSplitTaskDependencies(tasks, baselineGraph)`：只认基线上**真实存在**的代码引用边（`a.js → b.js` 表示 a 引用 b，所以写 b 的任务先跑），跳过 `resolution-input` 边、跳过已被契约点名的边（那类由自动重做/差额卡协调）、反向已排过则跳过防环；不读计划里手写的 `dependsOn`。
- 依赖只交给**排波器**：`executeRoleSplitRun` 新增 `taskDependencies`，排波时克隆一份带 `dependsOn` 的 `planTasks`，排完把波次元素换回原任务对象——复算/差额仍按原任务的写集与验收口算，所以 `R11-I5A6 P2-1d` 的 `addedCalls = 2` 等红线期望一条没改。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 909 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

`test/r11-role-execution.js` 单跑 52 passed / 0 failed，其中含本轮新增：`变异计数：12 条，捕获 12 条，漏掉 0 条`。

新增/变更的回归：

- `R11-I5B2 ①`（集成 G2 6h）：自动出卡 → 批准合并卡（生产执行器）→ 读 `projB/a.js` 真实字节 = 写手内容；发布后无悬挂合并卡。
- `R11-I5B2 ②`（单测）：复核 `verdict: 'reject'` → `status failed` / `code REVIEW_REJECTED` / 无 `pendingMergeCard`。
- `R11-I5B2 ③`（单测）：盲测提交一只永远失败的用例 → `status failed` / `code BLIND_CASES_FAILED` / 无合并卡。
- `R11-I5B2 ⑤`（单测）：`a.js → b.js` 真实引用，计划里 `dependsOn` 全为 null，实际 `waves = [['t2'], ['t1']]`、写手调用顺序 `['t2','t1']`。
- `R11-I5B2 ④`（既有续撤/启动恢复用例）：`ROLLBACK_UNVERIFIED` 分支使「回执说恢复」必须字节对得上，5 条相关用例全绿。

## 残余与边界

1. 生产发布的锁与 `publishOnce` 走 `executeProductionPublish` 自持；看板说明「锁接线不在本行」，本轮未额外验证跨进程并发。
2. G2 的真实发布发生在既有用例内部（计数仍 46/0/7），发布后把 `projB/a.js` 还原、删掉 `projB/tests`，避免影响后续用例基线。
3. 依赖排序只在同一张卡的任务之间生效；跨卡依赖仍由契约/重做机制处理。
