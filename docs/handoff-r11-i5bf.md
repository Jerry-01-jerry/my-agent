# R11-I5BF 交付：三条保守兜底（认不出就拒绝）

## 起因

R11-I5B3R 复核按看板只验 ③④⑤，三项都没过，于是按 Muse 21:46 的预定换做法：不再追漏洞，改成「认不出就拒绝」的保守兜底。

- ③ 提交两个具名必需用例，第二条只在某导出存在时才注册；导出已不存在，TAP 里只有第一条 `ok`，没有 SKIP/TODO——宿主仍暂存合并卡。I5B3 只数「有没有一条普通 ok、有没有 skip/todo」，没核对**每个登记用例名**是否执行。
- ④ 同一绑定第二笔中断（旧格式记录、无本次快照引用），recover IPC 仍 `ok:true`：控制器从历史记录里挑最近一个带 `snapshotRef` 的 `applying` 行（哪怕它早已 rolled_back），把上一笔的快照套到这一笔上，于是文件被覆盖成更早的基线，日志标 `rolled_back`。
- ⑤ `a.js → middle.js → b.js` 间接引用时仍反序：旧逻辑只看每条边两端是否都有写手，中间模块没人写就整条丢掉，传递可达没进排波输入。

## 改了什么

### ③ 每个登记用例名都要「执行并通过」（`project/run.js`）

- `blindTest.phase` 新增 `cases`：从盲测提交文件的 `cases[].name` 摊平记录（含所属文件）。
- `roleSplitParseTap` 除计数外收集**通过用例名**（TAP `ok N - name`，去掉尾部 `# …`）。
- 判定：提交里属于该文件的每个登记用例名，必须在通过名单里找到（同名或以 `> 名字` 结尾）；少一个即 `BLIND_CASES_SKIPPED`（detail 列出未执行的名字），配合原有 executed≥1 / skip=0 / todo=0，一律不出合并卡。

### ④ recover 不再自动写回（`project/role-run.js`）

老板点 recover（真实 IPC）时：

- 先看当前绑定发布日志；只要还有 `phase === applying` 的记录，就**不调用任何续撤**，直接返回
  `{ ok:false, code:'RECOVER_REQUIRES_OWNER', detail, affectedFiles, backupBaseDir, snapshotRefs, applyingKeys, journalState:'applying' }`，
  detail 写明「没法自动恢复 / 受影响文件 / 发布前备份在哪 / 日志保持待核实」。
- 日志一个字节都不动，文件一个字节都不改；绝不出现「已恢复」。
- 没有 applying 时仍走原来的锁回收（`baselineSnapshot: null`），只处理遗留锁，不写文件。

### ⑤ 传递可达 + 多任务串行（`project/run.js`）

`roleSplitTaskDependencies` 换成 `roleSplitDependencyPlan`：

- 文件级引用图先算**传递闭包**：`a.js → middle.js → b.js` 时 a 的可达集含 b，写 b 的任务必须先跑。
- 任务间按「写手文件的可达集 ∩ 其他任务写集」建依赖，拓扑排序后给出 `deps`；有依赖的任务一律串行（单任务波）。
- 完全没有引用的任务保持原波并行——既有红线用例把「同波无冲突并行」写死，不越线。
- 基线里本来就互相 `require` 的模块（`a ↔ b`）无法给出唯一顺序：按卡面顺序稳定执行，把 `orderCycle / cycleDetail` 记进依赖计划，不因此拒绝开工（同样受红线用例约束，见「按新口径改动的期望」）。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 913 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

新增回归：

- **③** `R11-I5BF ③`（单测）：提交 `always-runs` + 条件注册的 `conditional-never-runs`，后者源码里存在但因导出缺失没注册 → TAP 无 SKIP/TODO，仍判 `BLIND_CASES_SKIPPED`、无 `pendingMergeCard`。
- **④** 集成 G2 6m（真实 `window.api.roleSplitRecover` + 读盘）：`ok:false` / `code RECOVER_REQUIRES_OWNER` / `affectedFiles` 含 `a.js` / `backupBaseDir` 非空 / 磁盘仍是中断后字节 / 日志仍 `applying`。
- **⑤** `R11-I5BF ⑤`（单测）：`a.js → middle.js → b.js`，计划无手写 `dependsOn`，实际 `waves = [['provider'], ['consumer']]`、写手调用序 `['provider','consumer']`。

专项：`test/r11-role-execution.js` 单跑 56 passed / 0 failed，`变异计数：12 条，捕获 12 条，漏掉 0 条`。

## 按新口径改动的既有期望（逐条）

1. `test/integration.js` G2 6m 原断言「recover IPC 成功 + 磁盘回到发布前字节 + 日志 `rolled_back`」 → 改为「`ok:false` / `RECOVER_REQUIRES_OWNER` / 磁盘保持中断后字节 / 日志保持 `applying`」，并在用例末尾把 `a.js` 恢复为原内容供后续步骤使用。

除这一条外，没有修改任何既有测试期望；`role-run` / `role-host-evidence` / `role-integration` 专项与其余集成用例原样通过。

## 残余与边界

1. ⑤ 的成环情形按卡面顺序稳定执行并记录 `orderCycle`，不拒绝开工：既有红线用例（I5A12）的基线就是 `a.js ↔ b.js` 互相 `require`，拒绝会直接打红 911/0 基线。
2. recover 只报失败、不提供一键回滚命令；老板需按日志 `ops` 与备份快照手工处理。
3. ③ 的用例名匹配按「同名 / 以 `> 名字` 结尾」判定；若将来 reporter 改成完全不同的命名格式，需同步 `roleSplitParseTap`。
