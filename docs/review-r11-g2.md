# R11-G2R 只读复核

三件套全过：`test/r11-role-run.js` 12 / 0（退出码 0），`npm test` 766 / 0（退出码 0），集成 46 / 0 + 7 skipped（退出码 0）。架构五条变异我逐条手改重做，全部被抓。但复核出 **3 条 P1**，根因集中在同一处设计取向：**宿主托管的口径（预算、准入范围、锁探活依据）允许渲染进程或字符串比较来决定**。Muse 三点里 ① 放行、② 不是一律保持、③ 成立。

## 复跑计数

| 套件 | 命令 | 退出码 | passed / failed |
| --- | --- | ---: | ---: |
| 分工控制面单测 | `node test/r11-role-run.js`（文件自载 `test/_isolate-env.js`） | 0 | 12 / 0 |
| 完整单测 | `npm test` | 0 | 766 / 0 |
| 集成 | `npm run test:integration`（串行，前一条结束后起） | 0 | 46 / 0（7 skipped） |

三条与 `docs/handoff-r11-g2.md` 声明的 12 / 766 / 46+7 完全一致；集成里两条 R11-G2 双窗用例、R10-G 偶发用例本次均通过。

## 逐条核对 G2 行

| 要求 | 实测 | 结论 |
| --- | --- | --- |
| 开关关 / 记录缺失 / 版本失配 / 散列篡改 → 零派工 | 生产清单为空 → `ACCEPTANCE_MANIFEST_MISSING`；适配器版本改成 9.9.9 → 宿主口径 `ADAPTER_VERSION_MISMATCH` | 宿主口径成立，**IPC 口径不成立**（P1-2） |
| IPC 伪造预算被拒 | 传 `budget` / `maxCalls` / `acceptanceReserve` → `FORBIDDEN_PAYLOAD_FIELD` | 字段名成立，**等价字段不成立**（P1-1） |
| 两窗只发布一次 | 两个协调器同 `dataDir` 并发同一 `publishKey`：`apply` 实跑 1 次，第二窗 `duplicate:true`，串行重放仍 `duplicate:true` | 通过 |
| 锁定码不自动重试 | `publishOnce` 全程无重试循环；`PUBLISH_LOCKED` / `BINDING_LOCKED` / `RESUME_REQUIRED` / `LEGACY_LOCK_NEEDS_MIGRATION` / `JOURNAL_VERSION_UNSUPPORTED` / `EXTERNAL_EDIT_CONFLICT` 原样回传，`approveMerge` 只在命中集合时记 `lastLockError` | 通过 |
| 合并卡未批零发布 | `validateMergeReceipt` 逐项比对卡号/版本/两棵散列/spaceId/bindingEpoch/敏感操作/批准人 | 通过 |
| 解锁只给 owner、原因必填 | `unlockPublish` 先 `actor.role !== 'owner'` 拒，再 `validateReason`，且解锁与扫描同在发布锁内 | 通过 |
| 一个绑定一份 journal 一把锁 | `bindingPublishPaths` 按 `folderId`/`realPath` 派生 slug，路径互不共用 | 通过 |
| FR P2-2 显式传 `expectedSteps` | 只在调用方显式传整数时才真的核步数 | **默认路径放行**（P2-1） |
| FFR P2-2 死进程遗留锁回收 | 只有 `ESRCH` 分支可用；锁文件从不写 `procStartTime` | **功能只落一半**（P1-3） |

## Muse 三点

### ① `verifyReleaseEvidence` 缺步数时放行

构造合法 64 位散列与完整 `review{verdict:'approved', digest, reportBytes, treeHash}`（`validateMergeReceipt` 之外的全部前置都满足），逐情形实测：

| 情形 | `expectedSteps` | 实际步数 | 结果 |
| --- | ---: | ---: | --- |
| 不传 `expectedSteps`、无命令行 | null | 1 | **ok:true，无 blocker** |
| 不传、`baselineTestCommand` 是 shell 组合（`bash -lc "make && ./run.sh"`） | null | 1 | **ok:true** |
| 不传、命令行 `npm test && npm run lint` | null | 1 | **ok:true** |
| 不传、命令行 `npm test` | 1 | 1 | ok:true |
| 显式 `expectedSteps:2` | 2 | 1 | ok:false / `TESTS_PARTIAL` |
| 不传、`steps:[]` | null | 0 | ok:false / `TEST_STEPS_MISSING` |
| 不传、实际 2 步 | null | 2 | ok:true |

结论：**放行**。`computedExpectedSteps` 非整数时按 `null` 传下去（[role-run.js:875-888](../project/role-run.js#L875)），而 `evaluateTestEvidence` 只在 `planned !== null` 时才判 `TESTS_PARTIAL`（[test-runner.js:794](../project/test-runner.js#L794)）。更糟的是 `parseTestCommand` 按换行切分、只认单条命令（[test-runner.js:124](../project/test-runner.js#L124)），`&&` 组合、`$(...)`、`bash -lc` 全部解析失败——项目清单里写单行组合命令是常态，于是「步数未知」不是边缘情况而是默认情况。探针 `/tmp/g2r-probe/probe-muse1.js`。

### ② `ps` 探活三个异常分支

| 锁文件／环境 | 探活结果 |
| --- | --- |
| 锁里没有 `procStartTime` | `uncertain` / `PID_ALIVE_OR_REUSE_UNVERIFIED` |
| `procStartTime` 与真实 `lstart` 一致（含空格重排） | `alive` |
| `procStartTime` 是别的时间 | `dead` / `PID_REUSED` |
| pid 非法（0） | `uncertain` / `INVALID_LOCK_PID` |
| pid 不存在 | `dead` / `ESRCH` |
| `ps` 不存在（PATH 打空） | `uncertain` |
| `ps` 退出 0 但**输出为空** | `uncertain` |
| `ps` 输出**不可解析的垃圾** | **`dead` / `PID_REUSED`** |

「报错/空输出 → 保持 `RESUME_REQUIRED`」成立；「日期格式不认识 → 保持」**不成立**。`readProcessStartTime` 只做 `execFileSync('ps',['-o','lstart=','-p',pid])` + `trim()`（[role-run.js:169](../project/role-run.js#L169)），比较是**逐字节**（[role-run.js:204](../project/role-run.js#L204)、[:216](../project/role-run.js#L216)），既没固定 `LC_ALL` 也没有「看起来不像时间」的分支，所以任何非预期文本都直接判成 PID 复用、删锁回收。`ps -o lstart=` 实测随 locale 变：默认 `Sun Nov 29 17:40:18 2026`、`LC_ALL=zh_CN.UTF-8` 得 `日 11月/29 17:40:18 2026`、`LC_TIME=en_GB` 得 `Sun 29 Nov 17:40:18 2026`。

### ③ 生产默认关

`PRODUCTION_ACCEPTANCE_MANIFEST` 为空（[role-admission.js:48](../project/role-admission.js#L48)）→ 不传清单时 `evaluateRoleSplitAdmission` 直接 `ACCEPTANCE_MANIFEST_MISSING`。宿主侧 `getAdmissionConfig`（[run.js:3130-3139](../project/run.js#L3130)）先走 `deps.getRoleSplitAdmissionConfig`——生产由 `main.js` 传入且只在 `IS_TEST_MODE` 时给函数，否则返回 `null`；之后才看 `MY_AGENT_TEST_MODE === '1' || global.__TEST_MODE__` 且 `global.__TEST_ROLE_SPLIT_ADMISSION__` 是函数。全仓只有 `test/integration.js:15` 设那个环境变量，`global.__TEST_MODE__` 无人赋值，生产启动读不到注入函数 → 一律 `null` → 分工关闭。**成立。**

## 亲手变异（/tmp 整仓副本，排除 `.git`、`.env`）

每份副本只手改一处生产判断，原样单跑 `node test/r11-role-run.js`。

| 变异 | 退出码 | passed / failed | 被抓的用例 |
| --- | ---: | ---: | --- |
| M1 开关关/记录失配仍派工（把 `checkAdmission` 结果换成恒 ok） | 1 | 11 / 1 | 架构五条必抓变异 + 真实实现自检 |
| M2 信任 IPC 预算（把黑名单判断改成 `false &&`） | 1 | 10 / 2 | 模式与无卡保护（IPC 伪造预算/准入字段被拒）+ 变异自检 |
| M3 忽略冲突边（`checkPostFreezeNewEdges` 的 `if (verdict.conflict)`） | 1 | 10 / 2 | C1 新边冲突重排与扩权差额卡 + 变异自检 |
| M4 少记一次验收调用（`computeRoleSplitAcceptanceReserve` 减 1） | 1 | 9 / 3 | 模式与无卡保护 + 双预算并发 + 变异自检 |
| M5 无合并回执仍发布（`validateMergeReceipt` 恒 ok） | 1 | 10 / 2 | 合并卡与跨绑定隔离 + 变异自检 |

日志：`/tmp/mut-run/M1.log` … `/tmp/mut-run/M5.log`。五条全部被抓，交付声称的「架构五条必抓」成立。

但有一个**锚点教训**：M3 我第一次打在 `planExecutionWaves` 同波装载的冲突剔除分支（`for (const picked of wave)` 里那句，[role-run.js:540](../project/role-run.js#L540)）上，单跑 **12 / 0、退出码 0——没被抓**（`/tmp/mut-run/M3b.log`）。测试只覆盖了「基线无冲突时同波并行」，没有一条用例让同一波候选之间产生新边；按测试文件里 `checkPostFreezeNewEdges` 的锚点重打才被抓。这属于覆盖缺口，见 P3-1。

## P0

无发现。

## P1

### P1-1 预算口径可被渲染进程改写（`testerCalls` / `estimatedCalls` 直通，`hostMaxCalls` 一旦放行即放大）

- 根因：`validateRoleSplitIpcPayload` 只按**字段名**做黑名单（[role-run.js:110-124](../project/role-run.js#L110)，名单 [:69](../project/role-run.js#L69)），名单里没有 `testerCalls`、`estimatedCalls`、`hostMaxCalls`、`requiredAdapters`。`main.js` 恰好把前两个逐字透传（[main.js:1470-1474](../main.js#L1470)），`proposePlan` 又直接拿它们算钱（[role-run.js:1160-1171](../project/role-run.js#L1160)）。
- 实测：`proposePlan({goal, estimatedCalls:5000, testerCalls:0})` → 卡上 `budget.estimatedCalls=5000`、`acceptanceReserve.calls` 从 2 降到 **1**；`approvePlan` 通过后 `approvedMaxCalls` 与卡一致，批准环节不重建预算（[role-run.js:1193](../project/role-run.js#L1193)）。同一路径传 `hostMaxCalls:9999` → `budget.maxCalls=9999`（今天 `main.js` 没透传这个字段，但只要谁补一行透传就成立）。
- 影响：M4「少记一次验收调用」不需要改代码就能达成——盲测预留被压到 1 次仍会被 `approvePlan` 批准；`estimatedCalls` 可让卡上承诺与实际闸门上限脱节，老板看卡做的确认等于按渲染进程的数字签。
- 修法：把黑名单换成**白名单**（`goal` / `tier` / `tasks` / `classificationInput` / `vendorSelectionInput` 之外一律拒），预算整块由宿主按项目体量与卡口径推导；即便保留 `testerCalls`/`estimatedCalls` 入口，也必须与 `computeRoleSplitAcceptanceReserve` 的下限取 max。

### P1-2 准入校验范围由渲染进程决定（可跳过已失配适配器出卡）

- 根因：`buildRequiredAdapters` 优先取 `payload.requiredAdapters`（[role-run.js:1080-1089](../project/role-run.js#L1080)），`main.js` 七个 handler 全部透传（[:1470](../main.js#L1470)、:1491、:1509、:1531、:1561），`verifySelectedAdapters` 只校验**被点名的那几个**（[role-admission.js:250](../project/role-admission.js#L250)）。
- 实测：`installedAdapters['host-file-tool'].toolVersion` 改成 9.9.9（注册表 1.4.0）后——宿主全量口径 `ok:false / ADAPTER_VERSION_MISMATCH`；同一状态下 `proposePlan({requiredAdapters:[{toolId:'codex-cli', ...}]})` → **ok:true**，卡上 `verifiedAdapters` 只有 `['codex-cli']`，文件工具与测试员通道根本没验。
- 影响：架构第 8 节要求「缺任一条件即整轮关闭，绝不能只关一个适配器」。现在「只关一个适配器」只要渲染进程少报一项就成立，失配状态下仍能出卡并推进到批准，把 G3 的真正派工挡在 `verifiedAdapters` 一层薄账上。
- 修法：`requiredAdapters` 只读宿主配置；IPC 传入值只允许作为「额外要求」求并集，出现宿主清单之外的工具/能力即 `FORBIDDEN_PAYLOAD_FIELD`；`snapshotState` 里对每个已登记适配器都给出校验结论，卡上不得只记录子集。

### P1-3 「死进程遗留锁回收」只有 `ESRCH` 分支可用，一旦补写入点就会误回收

- 根因一：全仓没有任何地方写 `procStartTime`——`claimLock` 只写 `{pid, at}`（[role-integration.js:1277-1291](../project/role-integration.js#L1277)），读取侧却在 [role-run.js:201-218](../project/role-run.js#L201) 等它。所以真实锁永远走 `uncertain` → `RESUME_REQUIRED`，「pid 复用校验」在推荐接线下永远不生效，交付说明里的「探活确认死亡先写 lock_reclaimed 再续撤」只有 `ps` 都不用的 `ESRCH` 那半条路。
- 根因二：补上写入点就会踩格式化坑。比较是逐字节，`ps -o lstart=` 随 `LC_ALL`/`LC_TIME` 变体给出三种完全不同的文本（上一节实测），而「不可解析的垃圾输出」已经实测被判 `PID_REUSED` → 删锁回收。两个窗口各自 `ps` 到不同格式（或用户切了系统语言、或 `ps` 被换成 BusyBox/procps 变体）就会把**活锁**当死锁回收，正是「两窗同时发布」的唯一入口。
- 修法：锁里记不可本地化的量——macOS/Linux 统一用 `ps -o lstart=` + 强制 `LC_ALL=C`（并在解析失败时返回 `uncertain`），或直接记 `/proc/<pid>/stat` 第 22 字段 / `sysctl kern.proc.pid` 的启动时刻数值；比较必须带「格式不认识 → `uncertain`」分支；`claimLock` 写入该字段，`recoverStalePublishLock` 的用例补「格式漂移不回收」与「垃圾输出不回收」两条。

## P2

### P2-1 `verifyReleaseEvidence` 在缺步数时放行（Muse ①）

证据与真值表见上。`computedExpectedSteps` 非整数时传 `null`，`evaluateTestEvidence` 没有计划步数就无从判「部分执行」；`parseTestCommand` 又不支持单行 `&&`/`$(...)`，于是「按文档写测试命令」恰好触发退化。修法二选一：解析不出步数时返回 `MISSING_TEST_STEP_PLAN` 直接拦；或让 `parseTestCommand` 支持 `&&`/`;` 拆分并强制调用方给 `expectedSteps`。回归要覆盖表里全部七种情形（尤其「shell 组合 + 只跑 1 步」）。

### P2-2 `approveMerge` 无 `applyFn` 时自造成功回执

[role-run.js:1342-1353](../project/role-run.js#L1342) 在没有 `applyFn` 时用一个返回 `{ok:true, receipt:{receiptId:'pub-'+mergeCardId, treeHash, completedAt}}` 的桩去 `publishOnce`；生产侧 `applyFn` 只在 `IS_TEST_MODE` 下由 `main.js:1522` 注入。今天生产路径上没有 worker 去 `stageMergeCard`，所以调用不到；但一旦 G3 接通真实合并而忘了注入 `applyFn`，`publishKey` 会被记成 `completed` 却零写入，此后真实发布被 `duplicate:true` 永久挡死，且审计上显示「已发布」。修法：缺 `applyFn` 一律 `APPLY_REQUIRED` 拒绝，桩只留在测试文件里。

### P2-3 `tasks` 与 `stageDeltaCard` 的形状不受校验

`proposePlan` 把 `payload.tasks` 原样拷进卡（[role-run.js:1185](../project/role-run.js#L1185)），`stageDeltaCard` 也不校验差额形状与 `serialOrder`；今天这些字段只用于展示与批准，但 G3 会按卡派工。修法：入卡前校验 `taskId`/`writes`/`acceptanceId`/`entries` 的类型与去重，差额卡的 `addedPaths`/`addedCalls` 必须能对上宿主复算结果。

## P3

- **P3-1 同波装载的冲突剔除分支无覆盖。** `planExecutionWaves` 里「候选与已入波者冲突则不并入」这段（[role-run.js:530-546](../project/role-run.js#L530)）变异后 12 / 0 全过。补一条「三个 readiness 同时就绪、其中两个写同一模块」的用例。
- **P3-2 `MY_AGENT_TEST_MODE` 是双通道开关。** `IS_TEST_MODE`（`main.js:56`）与 `run.js:3134` 都认环境变量，用户从带该变量的 shell 启动正式包会打开测试分支；因为还需要测试注入的 `global.__TEST_ROLE_SPLIT_ADMISSION__` 才真能开，实际仍 fail-closed，故列 P3。建议打包常量替代环境变量。
- **P3-3 `lastLockError` 会留旧值。** `approveMerge` 只在成功或命中不可重试码时改它（[role-run.js:1362-1373](../project/role-run.js#L1362)），`PUBLISH_FAILED` / `PUBLISH_IN_PROGRESS` 之后快照里仍是上一次的锁错误，界面容易读成「还在锁着」。
- **P3-4 交付文档的措辞超前于实现。** `docs/handoff-r11-g2.md` 写的是「死进程锁回收（探活+pid 复用→…）」，实际只有 `ESRCH`；建议按 P1-3 修完再保持该措辞，否则验收方按文档判断会误以为已覆盖 PID 复用。

## 执行环境

macOS，Node v24.22.1，仓库 HEAD `2b96d71`（本会话未跑任何 git 命令，工作区无改动）。探针在 `/tmp/g2r-probe/`（`probe.js`、`probe-muse1.js`、`probe-double.js` 与三个 fake `ps`），变异副本在 `/tmp/mut-run/M1…M5`、`/tmp/mut-run/M3b`，日志 `M1.log`…`M5.log`、`M3b.log`。未读 `.env`，未改 `project/`、`test/`、`workers/` 与界面文件。
