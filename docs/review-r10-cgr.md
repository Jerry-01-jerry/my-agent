# R10-CGR · R10-CG 只读复核

**结论**　R10-CG 的 ①–⑦ 按行内要求逐条核对，七项全部成立，两条指定专项通过。另查出 1 个 P1 残留：开关开启后，普通起草的「找文件夹」负责人调用仍然不经账本、无预留即发出。该问题不是 R10-CG 引入，也不在它的 ①–⑦ 清单内，但正是本行要求重点查的那一类。本轮未改任何代码，未运行 git，未读 `.env` 或凭证。

## 起因

R10-CFR 复核 R10-CF 时留下 1 个 P1（普通起草修订的历史摘要先花钱后拦）和 6 个 P2，R10-CG 负责修。本行按看板要求只读复核 R10-CG 是否真修，并重点查开关开启后是否还有花钱调用能在预留之前发出。[R10-CG 交付](handoff-r10-cg.md) · [R10-CFR 复核](review-r10-cfr.md)

## 改了什么

- `docs/review-r10-cgr.md` 新建：记录 ①–⑦ 逐项结论、残留问题分级、文件哈希和两条专项的实测计数。
- `tasks/BOARD.md` 仅把 R10-CGR 状态格改成「待验收」。

## 文件哈希

R10-CG 交付只给了两份冻结文件的基准，6 个改动文件没有交付基准，下表为本次实测值。两份冻结文件与 R10-CF、R10-CFR 的基准一致，未被改动。

| 文件 | 当前 SHA-256 | 交付基准 |
| --- | --- | --- |
| `project/leader-budget.js` | `b8d68dde65108191c3b5a2af2801be05cdc15a5bd41459ee4a2b48fd64c25d31` | 未提供 |
| `project/run.js` | `82b5c518280b890e1946714b132ee539b8b43278a6e2efe0c84d3c89420ad242` | 未提供 |
| `leader.js` | `c309c60b7cc290cb6f14c0c1f0b8fa77f57e9aab5c00624822a100b98f4bf26e` | 未提供 |
| `context.js` | `e600c859eca071e2283a939a0d49c578cb6cfc76f152d5f40a5ec76d3078243d` | 未提供 |
| `project/files.js` | `d3b159ae39ff38a47d1cc9d3273e71ed94329bc9e9ea065096152be73312cd5c` | 未提供 |
| `test/r10-budget.js` | `ae00acf3b8a37bda9fd034c71a23e9ac1e8a728ff4e3dcfa47a02d10a3dbad24` | 未提供 |
| `project/member-events.js`（冻结） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 一致 |
| `project/autonomy-events.js`（冻结） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 一致 |

## ① 摘要须先批准、先预留　成立

修订路径先解析宿主批准，再进入上下文准备。没有批准时 `allowSummary` 为假，历史仍超预算则按 `rejectOversizedHistory` 返回「内容过长」，摘要请求不会发出。有批准时每一批摘要都经 `invokeWithLeaderBudget`：先预留，再记意图，之后才调用，并在 `finally` 结算成功或失败。开关关闭时三个新参数都退回原行为。[leader.js:1907](../leader.js#L1907) · [leader.js:1937](../leader.js#L1937) · [leader.js:1940](../leader.js#L1940) · [leader.js:1545](../leader.js#L1545) · [context.js:246](../context.js#L246) · [context.js:459](../context.js#L459) · [context.js:506](../context.js#L506)

用例断言：未批准时摘要调用数为 0 并返回 `INPUT_TOO_LONG`；批准后发出时账本里已有 `intended` 记录且输出上限为 1024；摘要抛错时仍留下已结算记录。[r10-budget.js:1203](../test/r10-budget.js#L1203) · [r10-budget.js:1217](../test/r10-budget.js#L1217) · [r10-budget.js:1221](../test/r10-budget.js#L1221)

## ② 下一轮从已批准卡打开账本　成立

派发时按草案上宿主保存的回执重新解析批准（代次、期限、v2 批准事实），用同一张卡的持久账本打开，记 `run.started` 后挂到 `run.autonomyBudgetLedger`。`planNextRound` 把它传入规划调用；传了回执但草案未获批时，第二轮仍以 `RUN_BUDGET_REQUIRED` 拒绝且零调用。[run.js:4432](../project/run.js#L4432) · [run.js:4597](../project/run.js#L4597) · [run.js:3355](../project/run.js#L3355) · [leader-budget.js:1034](../project/leader-budget.js#L1034)

用例保留了负向断言，并新增「批准后第 2 轮实际调用 1 次、写入 1 条 `planning` 预留和 1 条金额大于 0 的结算」。[r10-budget.js:1148](../test/r10-budget.js#L1148) · [r10-budget.js:1155](../test/r10-budget.js#L1155)

## ③ 锁回收改名后核对　成立

持有者先把完整记录写进临时文件，再用硬链接发布，锁路径上不会出现半写文件。回收者先建回收目录登记，读到旧锁后改名，再比较改名后文件的内容、设备号和 inode 与刚才读到的是否一致。不一致时用硬链接放回，不覆盖已存在的新锁，并返回失败让调用方重试。存活 PID 的锁不回收。[leader-budget.js:335](../project/leader-budget.js#L335) · [leader-budget.js:260](../project/leader-budget.js#L260) · [leader-budget.js:276](../project/leader-budget.js#L276) · [leader-budget.js:236](../project/leader-budget.js#L236)

用例对空白、半写、完整三种旧锁各模拟一次「回收者改名时另一回收者已换上新锁」，断言新锁内容原样保留、本次操作以 `LOCK_BUSY` 结束、没有写入记录。[r10-budget.js:1230](../test/r10-budget.js#L1230)

## ④ 补回金额未知按占满处理　成立

从 v2 事实补回的记录金额和单位都是 `null`，不记 0，并标记占满。汇总时把该单位剩余额度全部占用，后续付费预留返回 `SPEND_RECOVERY_NEEDS_OWNER`，免费预留不受影响。同键重试必须通过原散列核对，才能补回单位、上界和授权索引；多个授权条款都可能匹配时逐条计入用量。旧版本写下的 0 值占位会被改回未知。[leader-budget.js:1085](../project/leader-budget.js#L1085) · [leader-budget.js:1125](../project/leader-budget.js#L1125) · [leader-budget.js:939](../project/leader-budget.js#L939) · [leader-budget.js:1243](../project/leader-budget.js#L1243) · [leader-budget.js:926](../project/leader-budget.js#L926)

用例断言补回后金额为 `null`、该单位占用 100、下一笔付费预留被拒、同键重试补回授权索引 0、重试不增加事件数、结算后同额授权仍被拒。[r10-budget.js:1354](../test/r10-budget.js#L1354) · [r10-budget.js:1356](../test/r10-budget.js#L1356) · [r10-budget.js:1366](../test/r10-budget.js#L1366) · [r10-budget.js:1373](../test/r10-budget.js#L1373)

交付文字有一句与代码不符，见下方 P3-1。

## ⑤ 超上界拦下一笔、硬限额只认宿主　成立

结算时实报高于上界的差额记为 `overageAmount`，本卡任何一条记录有超支，后续付费预留一律返回 `SPEND_OVERAGE_NEEDS_OWNER`。`estimateCallCostBound` 只从宿主定价表读 `channelHardLimit`，整个模块不再读取请求里的同名字段；定价表查不到的渠道按无法约束处理并拒绝。[leader-budget.js:1565](../project/leader-budget.js#L1565) · [leader-budget.js:1289](../project/leader-budget.js#L1289) · [leader-budget.js:391](../project/leader-budget.js#L391) · [leader-budget.js:405](../project/leader-budget.js#L405)

用例断言实报 85 分后 1 分付费预留仍被拒、免费预留可继续、请求传 0 分硬限额无效、宿主表 7 分硬限额生效。[r10-budget.js:1436](../test/r10-budget.js#L1436) · [r10-budget.js:1442](../test/r10-budget.js#L1442) · [r10-budget.js:1443](../test/r10-budget.js#L1443)

## ⑥ 每次重新核对目录身份　成立

`currentMemberBinding` 在开关开启时每次都调用 `files.js` 现有的 `revalidateBinding`，核对真实路径、设备号和 inode。`authorizeAutonomyEvent` 与 `openRunBudgetLedger` 都以它为入口，目录消失或被替换时返回 `null` 并拒绝。开关关闭时不做这一步，行为不变。[run.js:1767](../project/run.js#L1767) · [run.js:1654](../project/run.js#L1654) · [run.js:1733](../project/run.js#L1733) · [files.js:442](../project/files.js#L442)

用例在绑定后先把目录改名移走、再在同路径新建目录，两入口均被拒；恢复目录后解绑，再拒一次。[r10-budget.js:1546](../test/r10-budget.js#L1546)

## ⑦ 变异命令与计数　成立

交付文件写出了 8 条变异的完整 shell 命令和实际输出，每条都是 `14 passed, 1 failed`、退出码 1，失败用例与变异目标对应。[handoff-r10-cg.md:37](handoff-r10-cg.md#L37) · [handoff-r10-cg.md:99](handoff-r10-cg.md#L99)

本行按要求只跑两条专项，没有复跑变异，只做了静态核对：

- 运行器先加载 `test/_isolate-env`，再在子进程里改写传给编译器的源码字符串，不写任何生产文件。
- 8 条变异的锚点在目标文件里各只出现 1 次，能通过脚本自带的「恰好一处」检查。
- 测试文件直跑入口在第 3 行先加载隔离，符合看板规则 9。

## 残留问题

**P1 · 「找文件夹」的负责人调用不经账本。**　闲聊空间里输入项目类需求、且当前没有未派发草案时，`propose` 会进入目录扫描分支，用负责人模型匹配文件夹。这次 `callLeader` 没有传账本，`invokeWithLeaderBudget` 直接落到裸调用：无批准卡、无预留、无意图、无结算。负责人选的是按量付费模型时，这就是一次预留之前发出的花钱调用。R10-CG 的用例带 `skipFolderSearch: true`，没有覆盖这条路径。[leader.js:1695](../leader.js#L1695) · [leader.js:1767](../leader.js#L1767) · [leader.js:1548](../leader.js#L1548) · [r10-budget.js:1201](../test/r10-budget.js#L1201)

**P2 · 项目路径的 Kimi 全库摘要不经账本。**　首次确认派发后若草案开了 `kimiSummaryEnabled`，会直接调用 Kimi 做全库摘要，没有预留和结算。该开关默认关闭，需显式打开。[run.js:4635](../project/run.js#L4635) · [run.js:1202](../project/run.js#L1202) · [run.js:3859](../project/run.js#L3859)

**P2 · 普通派发执行阶段的负责人审查与总结不经账本。**　普通草案确认派发后，首轮审查和最终总结两次 `callLeader` 都没有传账本。它们发生在老板确认派发之后，不在 R10-CG 清单内，但开关开启时同样不计账。[leader.js:2669](../leader.js#L2669) · [leader.js:2829](../leader.js#L2829)

**P3-1 · 补回记录经 v2 结算事实结算后仍永久占满。**　交付写「取得已核实的结算金额后恢复正常审查」。代码里 `recoveredFromV2` 只在同键重试时清除；补回记录若由 v2 的 `usage.settled` 事实结算，状态变为已结算但占满标记仍在，本卡付费预留继续被拒，授权用量也不计入。方向是保守拒绝，不漏钱；生产里负责人预留号带随机数，同键重试基本不会发生，所以崩溃恢复后这张卡的付费调用只能等老板处理。该路径没有用例。[leader-budget.js:896](../project/leader-budget.js#L896) · [leader-budget.js:903](../project/leader-budget.js#L903) · [leader-budget.js:1162](../project/leader-budget.js#L1162) · [leader-budget.js:1269](../project/leader-budget.js#L1269) · [leader.js:1555](../leader.js#L1555)

**P3-2 · 免费草案无法进入第 2 轮。**　没有批准卡的草案用免费默认账本起草，派发时不挂账本，第 2 轮以 `RUN_BUDGET_REQUIRED` 结束。这符合本行「无账本就拒」的要求，用例也这样断言；但意味着只用订阅制免费模型的项目在开关开启后也必须先批卡才能多轮，请 Muse 确认是否有意为之。[run.js:3714](../project/run.js#L3714) · [r10-budget.js:1148](../test/r10-budget.js#L1148)

**P3-3 · 两个回收者同时登记时可能一起退避。**　双方都在对方检查前建好回收目录时，互相看到对方存活，都返回失败，直到超时报 `LOCK_BUSY`。结果是不会误删锁，只是这次操作失败。[leader-budget.js:262](../project/leader-budget.js#L262) · [leader-budget.js:265](../project/leader-budget.js#L265)

**范围说明**　项目路径里的写手、复核员调用（`run.js:961`、`5488`、`5632`）不在负责人预算账本内，属于 R10 之外的派工预算，本行不评级。另：`main.js` 与 `project/spaces.js` 目前都没有注入 `autonomyEventsV2`，以上开关开启后的问题在现行产品里都还不会触发。

## 离线测试

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | `15 passed, 0 failed` | 0 |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | 0 |

两条都在默认沙箱里一次通过，没有遇到 `EPERM`。只跑了这两条，没有跑全量 `npm test` 和集成。余额和模型调用都走测试替身；隔离专项的旧用例只在系统临时目录里自建临时仓库，工作仓库没有运行 git 命令。
