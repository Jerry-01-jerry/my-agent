# R11-I5B3 交付：合并卡前置三项收口

## 起因

R11-I5B2R 复核（Node v24.22.1）按结果实测，五项里两项过、三项没过，本行是这条链的最后一轮：

- ③ 提交一条 `{ skip: true }` 的必需盲测用例，`node --test` 退出 0，宿主仍挂出待批合并卡——`project/run.js` 只看进程退出码与文件是否存在，没核对用例是否真执行。
- ④ 真实 `roleSplit:recover` IPC 返回 `ok:true / restoredCount:1 / verified:true`，日志进 `rolled_back`，但磁盘还是中断后的字节。根因是 `recoverOnRestart` 用 `buildBaselineSnapshot` 在恢复那一刻现拍快照，错误基线同时也成了校验依据。
- ⑤ 计划里没有手写 `dependsOn`、`a.js` 真实 `require('./b.js')`，只要这个引用被批准契约点名，`roleSplitTaskDependencies` 就整条跳过，结果消费方先跑、读到旧的 `b.js`，最后还停在 `merge-card-staged`。

## 改了什么

### ③ 必需用例必须真跑到（`project/run.js`）

逐条改用 TAP 复算：`node --test --test-reporter=tap <rel>`，新增 `roleSplitParseTap(caseRun)` 从步骤 stdout 里数 `ok/not ok` 行，带 `# SKIP` / `# TODO` 的算没跑。判据变为「进程通过 **且** 执行数 ≥1 **且** skip=0 **且** todo=0」，否则 `BLIND_CASES_SKIPPED`（stage `test`），不出合并卡。原来的 `BLIND_CASES_FAILED` / `BLIND_CASES_MISSING` 保持。

### ④ 恢复只认发布前快照（`project/role-run.js`）

- `recoverOnRestart` 不再现拍：从当前绑定的发布日志里找 `phase === applying` 记录，取它的 `snapshotRef`，用 `snapshot.loadVerifiedSnapshot(binding, ref, { backupBaseDir })` 读回**发布当时**那份快照并验完整性、验 `treeHash` 与日志摘要一致。
- 读不到就传 `null`，让续撤自己报 `SNAPSHOT_MISSING`，并把它升级为 `RESUME_REQUIRED` + 「无法证明磁盘已回到发布前字节，保持待核实」——如实失败，不伪造成功。
- `createRoleSplitController` 新增 `backupBaseDir` 参数（`project/run.js` 已有同名变量，直接透传），并给项目管理器加只读访问器 `getRoleSplitBackupDir()`。
- 续撤侧原有的逐条字节核对（`ROLLBACK_UNVERIFIED`）继续生效：`add` 必须不存在、`modify/delete` 必须等于快照 sha256。

### ⑤ 真实引用一律串行（`project/run.js`）

删掉 `roleSplitTaskDependencies` 里「被消费任务契约点名就跳过」的整段逻辑：契约负责「接口变了怎么协调」，不负责「谁先跑」。保留两条必要保护——跳过 `resolution-input` 解析输入边、反向边已排则跳过（防 `require` 互指造环）。依赖仍然只喂给排波器（`executeRoleSplitRun` 的 `taskDependencies`），排完换回原任务对象，所以 `role-run` 的 `planDeltaCheck`（`serialOrder → addedCalls`）红线期望一条没动。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 911 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

（首次跑出现 `R8A4-8` 一次性红：`补探后应判可用` 得到 `available:null`，属该用例的时序抖动；原样重跑同一套件 911/0，未改任何测试代码。）

新增回归：

- **③** `R11-I5B3 ③`（单测）：盲测提交 `test('skipped-only', { skip: true }, …)` → `status failed` / `code BLIND_CASES_SKIPPED` / 无 `pendingMergeCard`。
- **④** 集成 G2 6m：真实 `window.api.roleSplitRecover({ scope, reason, requestId })`——先按宿主快照根（`pmB.getRoleSplitBackupDir()`）留发布前快照、登记 `applying` 记录与意图，把 `a.js` 改成中断后字节，切到 B 群发 recover IPC，**读盘**断言字节回到发布前内容，并断言日志进入 `rolled_back`。
- **⑤** 单测 `R11-I5B3 ⑤`：同一真实引用边外加批准契约，计划两个 `dependsOn` 仍为空，实际 `waves = [['z-provider'], ['a-consumer']]`、写手调用序 `['z-provider','a-consumer']`。

专项：`test/r11-role-execution.js` 单跑 54 passed / 0 failed，变异 `变异计数：12 条，捕获 12 条，漏掉 0 条`（本次新增用例沿用同一探针集）。

## 残余与边界

1. 恢复只认发布日志里带 `snapshotRef` 的记录；老日志（I5B 之前）没有该字段时按 `RESUME_REQUIRED` 如实失败，交老板核对，不做自动迁移。
2. TAP 解析依赖 `node --test --test-reporter=tap` 的输出格式；若将来 Node 改版输出，需同步 `roleSplitParseTap`（当前 Node v24.22.1 实测可用）。
3. 依赖串行只覆盖同一张卡内、基线图上可见的真实引用边；跨卡与外部包仍由契约/差额卡机制处理。
