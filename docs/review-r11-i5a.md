# R11-I5AR 复核报告

## 起因

R11-I5A 把批准后的角色分工接入后台执行。初验发现写手与盲测只能靠注入启动，I5A2 补了按工具 ID 取适配器的默认入口。此次一并复核两行，并实测 Muse 指出的 Qoder 请求模型回填和选人闸门。

## 改了什么

- `docs/review-r11-i5a.md` 记录正式调用点、复现结果、专项和全量计数，以及在 `/tmp` 副本逐个写入的独立变异。
- `tasks/BOARD.md` 将 R11-I5AR 标为待验收。

**结论：I5A 和 I5A2 一并复核未通过。** 单任务批准能经默认适配器接口启动写手，真实差异能拦下未申报的越界改动。当前还有五项 P2，涉及实际回显、C1 排波、D 盲测、C2 租约与 E 归因、厂商策略。生产空准入保持默认关闭。已合成准入条件下，内置 Qoder **能获批并认领**，选人层未挡住它。

## 正式调用链

| 环节 | 调用点与已核实行为 |
| --- | --- |
| 老板批准、认领 | `index.html:3787`、`leader.html:3200` → `preload.js:114`、`leader-preload.js:65` → `main.js:1482–1495` 调项目管理器。 `project/run.js:11154–11159` 调批准控制器，`project/role-run.js:2406–2435` 认领并返回卡。 |
| 后台调度 | `project/run.js:11047–11059` 调 `runApprovedRoleSplitPlan`，`:11014–11027` 调 `runRoleSplitExecution`。 `project/role-execution.js:306–328` 复验认领并排波，`:339–347` 每波执行 `startWriter`。 |
| C2 副本、租约与写手默认传输 | `project/run.js:10718–10738` 创建租约账本和回显包装，`:10750–10789` 为任务复制基线和候选、发租约、调用 `createExecutionEchoInvoker` 包装的写手。默认传输 `:10460–10478` 查 `workers/index.js:537–543,651–659` 的适配器接口。宿主在 `project/run.js:10794–10821` 检查回送编辑，再据两个副本的差异判定实际改动，成功路径尝试关闭租约。 |
| C1 波后复算与差额卡 | `project/role-execution.js:398–431,456–465` 进入复算和差额钩子。宿主 `project/run.js:10838–10853` 调 `:10621–10658` 建图和复算，`:10856–10866` 调控制器 `stageDeltaCard`。该控制器在 `project/role-run.js:2498–2513` 写入 `pendingDeltaCard` 并通知视图。 |
| 冻结、测试通道 | `project/role-execution.js:496–535` 先冻结后调用盲测回调。宿主在 `project/run.js:10875–10951` 逐对复算 C2 归属，`:10954–10996` 找卡面测试员，`:10483–10498` 按 ID 取 `tester_text_channel` 适配器。这里能调用适配器，D 的接口包和测试提交链尚未接入。 |
| E 与运行结果 | `project/role-execution.js:244–259` 将返回型失败交给宿主归因回调。 `project/run.js:10999–11044` 决定动作并记运行状态，实际缺少四类归因。 |

## 发现

### P2-1　Qoder 能获批并认领，且写手实际回显未与批准选角复验

- `workers/index.js:615` 把 `call.model` 作为请求发给 CLI，`:637–640` 再用它填 `meta.model`，家族取固定目录元数据。选人目录 `:826–837` 里的该条目是 `Qwen4-Max / alibaba / projectWrite`，实测厂商策略返回 `vendorKnown:true`。 `project/role-host-evidence.js:159–163,1327–1335` 检查的是目录家族和未核实标志。
- 用真实目录和合成准入通过项目管理器出卡、批准，写手为 `sandbox-writer:qoder`，收到 `claimId`。纯默认进程的写手运行列表为空，虽按 ID 能取出内置 Qoder，但 `project/run.js:10463–10466` 在查 ID 前因写手列表为空退出。该次运行记录是 `WRITER_TOOL_NOT_WRITABLE`，原因 `WRITER_TRANSPORT_UNAVAILABLE`。这是运行阶段的查表门槛；有其他写手登记时该门槛便不构成 Qoder 专用拦截。复核未启动真实 CLI。
- `project/role-execution.js:209–235` 把传输层字段写进凭证，`project/run.js:10790–10828` 接着处理编辑，仅留凭证指纹。检索正式源码，`verifyActualEcho` 只在 `verifyActualEchoBatch` 内被调用，生产写手段未调用两者。将批准为 Alibaba 的测试替身响应改成实际 DeepSeek 模型和家族，真项目管理器仍给 `writers-done`。I5C 已承接可信适配器，验收还应覆盖选人先排除 Qoder，以及任何写手实际身份偏离时停止推进。

### P2-2　C1 多任务排波在写手启动前崩溃，单任务波漏掉依赖变化

- `project/run.js:11014–11027` 没有传批准基线图，`project/role-execution.js:269,320–328` 以 `null` 调排波。两个同波就绪任务经 `project/role-run.js:598–604` 进入 `detectConflict`，在 `project/role-dependencies.js:607` 访问空图。两件互不依赖、各写一个文件的任务获批后实测写手调用 **0 次**，以 `ROLE_SPLIT_RUN_THREW` 和 `Cannot read properties of null (reading 'keyOf')` 结束。
- 波后宿主只采用第一份成功建出的沙盒图，仍以空基线图、空契约和零剩余调用作比较（`project/run.js:10637–10658`）。单任务时 `project/role-run.js:649–674` 不会做成对比较，后续只看新增路径。实测在批准的 `a.js` 里加入对现有 `b.js` 的依赖，运行仍为 `lastWaveCheck:clean`、无差额卡。此探针证明该边未进入判定；是否需要差额审批应由契约、范围与调用预算复算决定。
- 差额卡暂存接口确实在线。独立 M3 变异触发后可见真实 `deltaId` 并停止，但该变异改变了 C2 判定。现有回归依赖替身返回冲突，尚未证明未变异生产路径会依据真实图和契约产生差额卡。另有两处状态缺口：宿主复算没有带出 `discardParallelDiffs`（`project/run.js:10659–10670`），暂存失败时最终记录仍能被 `DELTA_APPROVAL_REQUIRED` 写成 `awaiting-delta`（`:10867–10872,11031–11040`）。

### P2-3　D 盲测调用暴露实现材料，也接受失败回执

`project/run.js:10492–10498,10973–10996` 把完整卡与写手结果交给测试适配器，其中包含基线和候选目录。实测通道获得 `call/card/tester/waves/writerResults`，可见两个私有副本路径，返回 `ok:true, passed:false` 后运行仍为 `writers-done`。正式链未调用 `project/role-run.js:757–847` 的 `runBlindTesterPhase`，因此没有现成 D 的只读接口包、空工具/历史、结构化提交及其后续宿主复验。测试员实际回显也未进入严格复验。I5C 的通道适配器需要接到这条 D 链，适配器返回的通道标签只说明调用类型。

### P2-4　C2 租约未约束写前调用，E 未分类且失败租约仍活跃

- `project/run.js:10757–10789` 发租约后，适配器请求只带批准路径等上下文，宿主编辑入口 `:10570–10595` 检查路径、保护项及目录边界，没有使用 `project/role-scope.js:1030–1077` 的代次、有效期、阶段与操作校验。 `project/run.js:10821` 只在成功路径关闭租约且忽略关闭回执，前面的失败返回没有收回它。实测写手返回合成 `RATE_LIMIT`，运行已结束，账本中的租约仍为 `active`。
- 宿主 `project/run.js:10999–11006` 将错误码字符串传给 `decideActionForCategory`。它实际读取归因对象的 `.category`（`project/role-recovery.js:1056–1069`）。上面的失败结果里没有归因类别，得到通用 `pause_for_owner`。配置或准备阶段早退，以及排波抛错，也绕开回调。应走已有 `decideRoleRecovery` 和证据分类（`project/role-run.js:924–935`），验证限频、环境、任务过大、能力不足四类及清理结果。

### P2-5　厂商策略查了 `vendorKnown`，候选过滤只使用 `isAuto`

`project/role-host-evidence.js:430–436,1365–1384` 保存了策略结果，未核实标志只受 `isAuto` 和显式标志驱动。 `space-bunny` 的真实策略是 `vendorKnown:false, isAuto:false`（`workers/index.js:194–202`）。给合成准入的测试通道登记这个模型及一个具名家族，真项目管理器仍出卡并把该通道摆到测试位。普通目录用的是同样的判断。无通道的正向拒绝已通过，项目管理器返回 `causeReason: TESTER_CHANNEL_MISSING`。同 ID 的一致目录证据与通道能力走能力并集（`project/role-host-evidence.js:440–455,1295–1305`）。

### P3　执行专项缺直跑入口，两条变异漏网

`node test/r11-role-execution.js` 退出 0 且无计数，文件只导出 `runRoleExecutionTests`（`test/r11-role-execution.js:396`）。本次通过外置计数器调用完整导出。原专项可漏掉颠倒基线/候选目录的 M8；独立生产入口冒烟可漏掉成功租约完全未关闭的 M9。应增加实际冻结材料及成功租约回执断言。

## 测试和独立变异

Node v24.22.1，npm 11.19.1。原仓库运行适用专项，再串行跑全量单测和 Electron 集成。

| 命令或专项 | 通过 | 失败 | 跳过 |
| --- | ---: | ---: | ---: |
| `test/r11-role-execution.js` 完整导出 | 11 | 0 | 0 |
| `node test/r11-role-run.js` | 94 | 0 | 0 |
| `node test/r11-role-host-evidence.js` | 26 | 0 | 0 |
| `node test/r11-role-integration.js` | 71 | 0 | 0 |
| `npm test` | 864 | 0 | 0 |
| `npm run test:integration` | 46 | 0 | 7 |

默认沙箱初跑时，专项中的两项系统进程探活相关用例失败，单测本地回环监听报 `EPERM`，Electron 因 `SIGABRT` 退出。获准后重跑，结果如上。7 项是原集成套件默认的真服务/CLI 冒烟跳过项。I5A2 的主路径在 `test/integration.js:5091–5189` 走真实项目管理器，用运行目录注册测试替身；实际写入只在私有副本，未申报的写入被 `WRITE_NOT_APPROVED` 拦下。仓库源码检索未发现旧的 `__TEST_ROLE_SPLIT_WRITER_TRANSPORT__` 或 `__TEST_ROLE_SPLIT_BLIND_TEST__`，原来的测试模式准入和发布夹具钩子仍在。

独立副本为 `/tmp/r11-i5ar.9IFgOD/repo`，未复制仓库环境文件或版本库元数据。自行编写的项目管理器冒烟基线 **3/0**，专项副本基线 **11/0**。另外七项审计探针以设计要求为预期，**0/7**，对应上面逐项复现。逐次落盘一项变异，做语法检查，运行对应完整专项或完整冒烟，恢复原文件后再做下一项。

| 编号 | 单点变异 | 执行的套件 | 通过/失败 | 结果 |
| --- | --- | --- | ---: | --- |
| M1 | 默认写手回调不调用选定适配器 | 自写项目管理器冒烟 | 1/2 | 抓到 |
| M2 | 默认测试回调把调用参数当返回值，不实际调用适配器 | 自写项目管理器冒烟 | 2/1 | 抓到 |
| M3 | 写后范围判定改信回送编辑路径，忽略真实变更路径 | 自写项目管理器冒烟 | 2/1 | 抓到 |
| M4 | 宿主丢失拒卡专用原因 | 自写项目管理器冒烟 | 2/1 | 抓到 |
| M5 | 批准认领后不启动后台调度 | 自写项目管理器冒烟 | 1/2 | 抓到 |
| M6 | 单任务波跳过宿主写后复算 | 执行专项 | 7/4 | 抓到 |
| M7 | 倒置宿主冲突路径暂存差额卡的条件 | 执行专项 | 10/1 | 抓到 |
| M8 | 交换冻结复验的基线目录与候选目录 | 执行专项 | 11/0 | 漏网 |
| M9 | 成功路径不关闭写手租约 | 自写项目管理器冒烟 | 3/0 | 漏网 |

独立共 **9 条，抓到 7 条，漏网 2 条**。计数来自本次在磁盘副本的运行，原套件内嵌的变异统计未计入这 9 条。未对工作仓库执行版本库命令，测试按原入口执行。
