# R11-GFR 只读复核

发现 **1 项 P1**。两窗分工确认卡都隐藏了调用上限，64 个任务能把宿主批准的上限从 7 抬到 195 次，卡面仍只显示验收预留 2 次。完整 `npm test` 退出码 0，**774 passed / 0 failed**。四个亲手制造的变异均被对应套件抓到。

## G2R 六项复测

| 项目 | 本次实测 |
| --- | --- |
| P1-1 IPC 预算字段及批准复算 | 实际 Electron 两窗各自提交 `estimatedCalls`、`testerCalls`、`hostMaxCalls`、`requiredAdapters`，八次均返回 `FORBIDDEN_PAYLOAD_FIELD` 并点名字段。正常批准保留宿主复算的预算，完整套件对批准侧口径漂移断言 `BUDGET_MISMATCH`。任务数间接放大及确认卡显示见下方 P1。 |
| P1-2 准入范围 | 宿主只点名一个适配器时，健康卡仍列出三个实装适配器。另一个实装适配器版本失配后，提案及已有卡批准均返回 `ADAPTER_VERSION_MISMATCH`，状态 `enabled:false`。注册表中启用但未出现在实装表的适配器见下方 P2。 |
| P1-3 锁探活 | 垃圾、中文、en_GB、ISO 形状、空输出、`ps` 报错及缺失记录时间均保持 `RESUME_REQUIRED`，活锁原字节保留。真实子进程退出后收到 `ESRCH`，实体锁被移除，journal 顺序为 `applying → lock_reclaimed → aborted`。本夹具的续撤返回 `BINDING_LOCKED`，把未对账状态交给老板处理。 |
| P2-1 缺步数 | 无命令且实跑 0、1 或 2 步、shell 包装命令、单行 `&&` 均被 `MISSING_TEST_STEP_PLAN` 拦下。0 步另带 `TEST_STEPS_MISSING`。单步命令实跑 1 步可通过，显式 2 步或解析出的两行命令只跑 1 步均返回 `TESTS_PARTIAL`。证据自带 `totalSteps` 的边界见下方 P2。 |
| P2-2 缺执行器 | 已批准分工计划并暂存有效合并卡后，调用无 `applyFn` 的批准得到 `APPLY_REQUIRED`，发布日志 0 条、无实体锁、`lastPublishState:null`。 |
| P2-3 任务和差额校验 | 控制器拒绝非数组、重复任务 ID、越界路径及错误差额类型，重复路径归一去重，差额排序拒绝未知任务。实际 IPC 的类型转换、部分缺失校验和复算一致性见下方 P2。 |

独立核心探针退出码 0，7 passed / 0 failed。双窗探针保留现有集成用例，使用原来的测试准入夹具，把附加场景放进临时副本中的双窗用例。集成退出码 0，46 passed / 0 failed，7 条为原有默认跳过的真实工具用例。[核心探针日志](/tmp/r11-gfr.X7j5mw/clean-core-probe.log) · [Electron 双窗日志](/tmp/r11-gfr.X7j5mw/electron-probe.log)

## Muse · 进程启动时刻

本机真实 macOS `/bin/ps` 在 `LC_ALL=C` 下输出 `Sun Nov 29 18:15:42 2026`。解析值 `1795976142000` 与同一进程真实 `claimLock` 记录的数值逐项相等，同环境探活为 `alive`。假 `ps` 同时检查子进程收到的 `LC_ALL/LC_TIME/LANG` 为 `C/C/C`。

Linux 默认形状不能一概归为 `uncertain`。这里未运行 Linux 内核下的 `ps`。procps-ng 4.0.6 上游源码的默认 `lstart` 日期形状与 macOS 兼容，按该定义造的夹具 `Sun Nov  8 06:07:08 2026` 实测被解析成数值。不同形状的 ISO 夹具实测走 `uncertain` 并保留活锁。交接应写成「未识别形状保留锁」。[本机及形状实测](/tmp/r11-gfr.X7j5mw/clean-supplementary.log) · [procps-ng 4.0.6 源码](https://raw.githubusercontent.com/procps-ng/procps/v4.0.6/src/ps/output.c#L971-L987)

## P0

无发现。

## P1

**任务数可以抬高批准上限，两窗确认卡都未展示变化。** 用准入开启的现有双窗接线，从成员窗实际 IPC 分别提交 1 个和 64 个仅带唯一 `taskId` 的任务，目标文字相同。宿主预估从 5 增至 131 次、上限从 7 增至 195 次，65 个任务被拒。两版卡在成员窗、负责人窗的预算文字均只有「必需验收预留：2 次」，没有预估、上限或任务数量。点击成员窗现有的「批准分工计划」，宿主记录 `approvedBy=project-owner`、64 个任务和 `maxCalls=195`。本次验证到批准为止，没有发模型调用。生产配置默认关闭，准入打开后使用的就是这套 IPC、卡面及批准逻辑。应在两窗的批准点显示宿主复算的预估、上限、验收预留和任务数，并用大小两张卡验证展示值与批准值一致。[宿主预算](../project/role-run.js#L1100) · [宿主批准](../project/role-run.js#L1434) · [成员窗](../index.html#L3430) · [负责人窗](../leader.html#L2953) · [实际点击日志](/tmp/r11-gfr.X7j5mw/electron-probe.log)

## P2

1. **时区变化可以把活锁判作 PID 复用。** 探针用真实协调器进入挂起的 `apply` 并持有发布锁。保持 PID 不变，同一真实 macOS `ps` 在 UTC 观察到 `10:15:42`，切换探活进程的 `TZ` 后观察到 `02:15:42`。两值都能解析，当前 `recoverOnRestart` 将仍在发布的进程判为 `dead`，删锁、写 `lock_reclaimed`，并把原 `applying` 续撤成 `aborted`。复现需要改变宿主进程的时区条件，当前应用生产入口默认单实例，未发现窗口 IPC 能改变 `TZ`，故列 P2。写入与探活应固定相同的时区或使用内核进程标识。旧数值也需明确口径后再比较。[探活环境](../project/role-proc-time.js#L30) · [回收分支](../project/role-run.js#L325) · [单实例](../main.js#L55) · [活锁实测](/tmp/r11-gfr.X7j5mw/clean-supplementary.log)
2. **启用且已登记的适配器从实装表消失时可以漏验。** 保持文件工具在验收注册表中启用，只从实装表移除，同时宿主点名其他工具。提案仍成功，卡只列 `cli`、`tester`，没有 `ADAPTER_NOT_INSTALLED`。循环实际覆盖「宿主点名 ∪ 实装」而非 GF 要求的全部已登记适配器。复现需要宿主清单出现缺项，渲染 IPC 缩窄范围仍会被拒。[适配器遍历](../project/role-admission.js#L354) · [缺项探针](/tmp/r11-gfr.X7j5mw/clean-supplementary.log)
3. **证据的 `totalSteps` 可以盖过显式核定的步数。** 构造同树、复核散列正确的证据，宿主指定 `expectedSteps:2`，实际只有 1 步。原样被 `TESTS_PARTIAL` 拦下，证据增加 `totalSteps:1` 后返回 `releaseEligible:true` 且无 blocker。`evaluateTestEvidence` 优先用证据的 `totalSteps`，发布闸门也保留了该值。当前没有窗口入口调用这个验证函数。接入发布执行前，宿主应显式核对已执行步数和计划步数。[调用侧](../project/role-run.js#L932) · [优先级](../project/test-runner.js#L794) · [实测](/tmp/r11-gfr.X7j5mw/extra.log)
4. **任务和差额卡只完成了部分校验。** 真实双窗 IPC 中，`tasks` 传字符串会在宿主被转换成空数组后出卡，控制器直接收到时才会拒绝。控制器也接受含数字的 `acceptanceIds` 和重复的差额排序任务。另用 C1 实际复算得 `src/observed.js`、追加 2 次，宿主暂存入口仍接受不同的路径和 0 次并允许批准。当前差额暂存只有宿主接口，渲染进程没有直接写入路径。后续接线应把暂存、批准与宿主复算的结果绑定。[IPC 转换](../main.js#L1468) · [任务类型](../project/role-run.js#L1179) · [差额暂存](../project/role-run.js#L1473) · [类型实测](/tmp/r11-gfr.X7j5mw/electron-probe.log) · [差额实测](/tmp/r11-gfr.X7j5mw/extra.log)

## P3

同波写冲突剔除与普通失败刷新旧锁码两项回归均通过。生产准入仍默认关闭。Linux 形状的交接措辞应按上面的实际解析范围修正。

## 亲手变异及执行环境

从排除 `.git` 和 `.env` 的整仓基线分别复制四份。每份只手改一处生产判断，随后串行原样运行完整的 `node test/r11-role-run.js`。

| 变异 | 退出码 | Passed / failed | 抓到的用例 |
| --- | ---: | ---: | --- |
| 未变异基线 | 0 | 20 / 0 | 全部通过 |
| 白名单特放 `testerCalls` | 1 | 19 / 1 | P1-1 预算与准入白名单 |
| 第二遍改为只迭代宿主点名适配器 | 1 | 18 / 2 | P1-2 未点名实装适配器失配、变异自检 |
| 当前启动时间解析失败时返回 `dead` | 1 | 18 / 2 | P1-3 坏 `ps`、变异自检 |
| 去掉 `MISSING_TEST_STEP_PLAN` 拦截 | 1 | 18 / 2 | P2-1 缺步数、变异自检 |

计数取自允许执行本机 `ps` 后的串行复跑。默认沙箱最初拒绝真实 `ps`，导致未变异单文件基线出现 19 / 1，当次结果未用于衡量变异。完整 `npm test` 串行运行，退出码 0，774 / 0。未直接调用 Git，原套件对临时夹具的 Git 子进程照常运行。未读取真实 `.env`。复核工作区只新增本报告、修改 R11-GFR 状态。[完整单测日志](/tmp/r11-gfr.X7j5mw/npm-test.log) · [退出码清单](/tmp/r11-gfr.X7j5mw/exit-codes-unrestricted.txt) · [变异及探针目录](/tmp/r11-gfr.X7j5mw)
