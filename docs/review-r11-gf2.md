# R11-GF2R 只读复核

原样串行复跑通过。完整单测 **778 passed / 0 failed**，Electron 集成 **46 passed / 0 failed、7 skipped**，发布与集成单文件 **55 passed / 0 failed**。成员窗可见卡的预算与回执一致。负责人窗在只有分工卡的项目中仍会隐藏预算和批准按钮。

## 套件结果

| 命令 | 退出码 | Passed / failed |
| --- | ---: | ---: |
| `env -u ELECTRON_RUN_AS_NODE npm test` | 0 | 778 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | 46 / 0，7 条原有默认 skip |
| `node test/r11-role-integration.js` | 0 | 55 / 0 |
| `node test/r11-role-run.js` | 0 | 24 / 0 |

原样 Electron 集成中的 R11-G2、R10-G 均通过。集成的 `HOME` 指向临时目录，保留全部原用例与既有运行条件。[退出码清单](/tmp/r11-gf2r.N8oLL2/exit-codes.txt) · [单测日志](/tmp/r11-gf2r.N8oLL2/npm-test.log) · [原样 Electron 日志](/tmp/r11-gf2r.N8oLL2/electron.log) · [55 条单跑日志](/tmp/r11-gf2r.N8oLL2/role-integration.log)

## GFR 逐项复测

### P1 · 卡面与批准

实际 Electron 两窗都用 `textContent` 写入预算。卡面和点击事件都从对应的待批卡读取 `budget.maxCalls`。点击事件把该字段交给 IPC，宿主按计划 ID、修订号和自身重算值校验，并将实收整数保存在 `approvalEcho.maxCalls`。回传取自卡对象的预算字段。[成员窗卡面](../index.html#L3428) · [成员窗按钮](../index.html#L3774) · [负责人窗卡面](../leader.html#L2950) · [负责人窗按钮](../leader.html#L3142) · [宿主校验](../project/role-run.js#L1563)

| 任务数 | 两窗 DOM 中的预估 / 上限 / 验收预留 | 成员窗可见按钮批准 / 回执 | 负责人窗 DOM 按钮批准 / 回执 |
| ---: | --- | --- | --- |
| 1 | 5 / 7 / 2 | 7 / 7 | 7 / 7 |
| 64 | 131 / 195 / 2 | 195 / 195 | 195 / 195 |

成员窗的预算和按钮都实际参与布局，点击现有按钮批准。负责人窗用 Electron 调用现有 DOM 按钮的 `.click()`，验证回传路径；该按钮在本夹具中隐藏，用户无法直接点击。两种任务数下，缺上限和回传错误上限均返回 `BUDGET_MISMATCH`，待批卡保留。附加 Electron 全套退出码 0，46 / 0，7 条原有默认 skip。[双窗数字、布局和拒批证据](/tmp/r11-gf2r.N8oLL2/electron-probe-final.log)

### P2-1 · 锁启动时刻

`project/role-integration.js` 与 GFR 留存副本逐字节一致。`claimLock` 直接把共享读取函数的返回值序列化进锁文件，单文件依然 **55 / 0**。独立探针让真实协调器进入尚未结束的发布，再直接读锁文件。其中 `procStartTime={"zone":"UTC","epochMs":1795948609000}`，与同一 PID 的真实 macOS `ps` UTC 时间一致。持锁期间将宿主时区切换到上海、纽约和柏林，三次都得到 `RESUME_REQUIRED`、`probe.status=alive`，锁字节未变，journal 仍只有 `applying`。活 PID 的裸数字、旧文本、无时区及非 UTC 对象均返回 `RECORDED_START_TIME_UNZONED`，常见不可识别的 `ps` 输出也保留锁。[写锁位置](../project/role-integration.js#L1281) · [启动时刻实现](../project/role-proc-time.js#L66) · [真实锁探针](/tmp/r11-gf2r.N8oLL2/core-probe.log)

### P2-2 · 适配器范围

原启用、现缺实装的 `file` 适配器同时阻断出卡和批准。两条入口均返回 `ADAPTER_NOT_INSTALLED`，并点名 `file`，整轮 `enabled:false`。同一注册项明确禁用且未实装时不进入校验范围，卡仍准确列出其余两项。[并集边界](../project/role-admission.js#L361) · [独立探针](/tmp/r11-gf2r.N8oLL2/core-probe.log)

### P2-3 · 宿主步数

宿主核定 2 步时，实跑 1、证据自报 1，以及实跑 2、证据自报 1 或 5，全部为 `TESTS_PARTIAL`。实跑 2 且自报 2 的同树证据正常通过，返回的计划步数均为 2。[宿主步数覆盖与不一致拦截](../project/role-run.js#L942) · [独立探针](/tmp/r11-gf2r.N8oLL2/core-probe.log)

### P2-4 · IPC 与 C1 差额

两窗把字符串 `tasks` 交给当前控制器，均拒绝为 `INVALID_TASKS`。独立探针确认数字、布尔值、空白验收 ID 被拒，合法字符串 trim 后去重。用真实 C1 图复算出新增 `src/observed.js`、追加 2 次、排序 `core → peer`。缺复算、重复任务、顺序相反、单独改路径、改次数或改契约均被挡，匹配的卡正常批准。[IPC 参数](../main.js#L1468) · [暂存校验](../project/role-run.js#L1589) · [E2E 实测](/tmp/r11-gf2r.N8oLL2/electron-probe-final.log) · [C1 探针](/tmp/r11-gf2r.N8oLL2/core-probe.log)

## P0

无发现。

## P1

未复现 GFR 所述的预算上限静默放大。老板可点击的成员窗批准路径展示了实际预算，宿主也拒绝缺失或不同的回传。负责人窗有显示阻塞，见 P2。

## P2

- **负责人窗在只有分工计划卡时隐藏整张卡。** 真 Electron 在新项目的第一张卡实测 `#plan-content` 为 `display:none`，预算和批准按钮的布局矩形均为 0。同一条件也出现在 1 和 64 个任务的探针。父容器的显示只依赖普通项目草案、运行状态以及独立草案／付费／澄清卡，未计入待批分工卡。现有集成只查预算元素自己的 `display`，随后脚本 `.click()` 能触发隐藏按钮。这是负责人窗批准入口不可见，成员窗仍有可见预算和按钮。另在一次合并发布后出新分工卡，复现了两窗沿用旧「合并发布确认卡」标题，同时渲染新计划预算和批准按钮。应按当前卡类型管理容器显示，完成的合并卡应与新待批卡分开呈现，并补测父容器与按钮的实际可见性。[负责人窗父容器](../leader.html#L1270) · [卡片标题优先级](../leader.html#L2961) · [布局与残留标题实测](/tmp/r11-gf2r.N8oLL2/electron-probe-final.log)
- **旧差额卡可被批准到新的分工计划。** 在同一绑定、同一模式中，先批准计划 A，用 C1 复算暂存 A 的差额，再批准计划 B。现有宿主 `approveDelta` 接受旧卡，并把 `approvedDelta.planId=A` 写进 B，B 的修订升到 2。批准时只检查差额卡 ID、绑定和模式，没有比对当前计划 ID 与修订。当前实际入口中，暂存仍只接宿主方法，仓内只有测试在调用它，尚未复现正式流程自动暂存后的用户触发，因此列 P2。应在替换计划时失效旧差额卡，并在批准时比对计划 ID 和修订。[计划替换](../project/role-run.js#L1577) · [差额批准](../project/role-run.js#L1666) · [实测](/tmp/r11-gf2r.N8oLL2/supplementary.log)
- **日期形状正确但日期不存在的 `ps` 输出仍会触发活锁回收。** 对真实持锁进程，探针让替身 `ps` 输出 `Mon Feb 31 14:00:00 2026`。解析器接受 1–31 的日，`Date.UTC` 将 2 月 31 日归一到 3 月，结果被当作 PID 复用，记录 `lock_reclaimed`、删除活锁。复现需要异常的宿主 `ps` 输出，原生 `ps` 固定 UTC 的实测正常。日期应做有效性回验，无法确认时保留锁。[日期解析](../project/role-proc-time.js#L50) · [回收实测](/tmp/r11-gf2r.N8oLL2/supplementary.log)
- **明确传 `tasks:null` 仍可生成零任务卡。** 成员窗、负责人窗都能复现。当前控制器把 `null` 当作字段缺省。若按 GF2 的「非数组拒绝」，应仅对省略字段保留默认行为，对明确传入的 `null` 报 `INVALID_TASKS`。这条未抬高预算上限。[任务规范化](../project/role-run.js#L1170) · [真实 IPC 实测](/tmp/r11-gf2r.N8oLL2/electron-probe-final.log)

## P3

交接的变异表未提供对卡面变异的独立 Electron 计数。`test/r11-role-run.js` 的汇总用例名称提到「卡面不显示上限」，该单文件不运行 Electron。下方独立变异直接验证这条界面回归。

## 亲手变异

从排除 `.git`、`.env` 的整仓基线复制四份，每份只改一个行为。变异后完整串行运行对应的原样套件，断言没有删改。Electron 行另有 7 条原有默认 skip。

| 变异 | 套件 | 退出码 | Passed / failed | 抓到的断言 |
| --- | --- | ---: | ---: | --- |
| 移除成员窗的「调用上限」文本 | Electron 集成 | 1 | 45 / 1 | R11-G2 卡面必须显示上限 |
| `ps` 改为继承调用方时区 | `test/r11-role-run.js` | 1 | 22 / 2 | TZ 探活与变异自检 |
| 准入遍历去掉仅登记未实装项 | `test/r11-role-run.js` | 1 | 22 / 2 | 未实装必须整轮关闭与变异自检 |
| 证据自带步数时沿用它，同时关闭不一致拦截 | `test/r11-role-run.js` | 1 | 22 / 2 | 宿主步数优先与变异自检 |

独立核心探针退出码 0，5 passed / 0 failed。额外反例探针退出码 1，5 passed / 3 failed，三个失败对应旧差额、无效日历与 `tasks:null`。未直接调用 Git，既有测试的临时夹具子进程照常运行。真实 `.env` 未读取。本仓只写本报告和 R11-GF2R 状态。[卡面变异](/tmp/r11-gf2r.N8oLL2/mutation-no-cap.log) · [时区变异](/tmp/r11-gf2r.N8oLL2/mutation-inherit-tz.log) · [适配器变异](/tmp/r11-gf2r.N8oLL2/mutation-installed-only.log) · [步数变异](/tmp/r11-gf2r.N8oLL2/mutation-evidence-priority.log)
