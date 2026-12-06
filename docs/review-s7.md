Node 版本：复审终端 `v22.23.2`；老板真跑环境 `v24.22.1`（`docs/real-run-s7.log:2`）

# S7 新界面审查（C1–C4）

**结论：P1 3 条、P2 3 条。** 真跑日志中的 19 项检查全部通过，但 C4 使用了合成事件与桩回执，C2 主要验证状态对象和模拟 HUD 快照，未覆盖下面的生产接线问题。

## P1

### P1-1：C4「交给负责人」始终返回假成功，负责人没有收到需求

`main.js:3697-3729` 只有在 `rt.leader.handleMemberEscalation` 存在时才可能真正处理上报；当前仓库没有该方法的实现或调用方，因此生产环境必然进入 fallback。fallback 直接生成 `escalation_receipt_id`，返回 `ok: true, reported: true`，并广播“已上报”，但没有调用负责人、写入负责人待办或持久化需求及决策记录。`ui/shell.js:181-199` 随后明确向老板展示“已上报给负责人”，形成可观测的假成功。

结果是写手点击后看似完成升级，实际负责人无法继续处理，也没有任何可恢复记录。`test/c4-cards.js:171-181` 只断言桩返回 `ok/reported` 和本地气泡，没有断言负责人状态发生变化，所以 `C4-E3` 通过不能证明链路可用。应实现真实的负责人接收与持久化路径；未接通前必须返回失败或“尚未支持”，不能返回 `reported: true`。

### P1-2：C4 人话气泡没有接入真实 leader 事件流

`ui/leader-inline.js:968-990` 只识别 `draft_ready`、`dispatch_started`、`task_started` 等下划线事件；`ui/c4-cards.js:247-271` 也只接受 `plan_proposed`、`test_result`、`review_result`、`merge_ready` 等结构化类型。当前生产代码没有发出这些类型，实际主要事件是 `project-draft-ready`、`project-update`（`project/run.js:5900,7786` 等）以及 `draft-ready`、`plan-update`、`run-end`（`leader.js:1531,2301,3353`）。这些真实事件经过 `mapRawLeaderEventToStructured` 后均返回 `null`，正常的测试、复核、发布和撤销过程不会生成 C4 气泡。

`C4-E2` 在 `test/c4-cards.js:182-187` 直接注入合成的 `test_result`，只证明渲染器能显示手工构造的数据，没有证明真实运行能产生该数据。应在主进程或唯一适配层把真实事件及 `projectRun/planRun` 快照转换为稳定的结构化事件，并增加从真实 leader emitter 到群消息 DOM 的端到端测试。

### P1-3：C2 每轮/每月费用上限只保存和展示，不进入运行时预算判定

设置页承诺“所有付费调用均受上限保护，达到上限自动停止”，并提供每轮、每月人民币上限（`ui/settings/index.html:74-85`）。但 `budgetPerRoundCny`、`budgetMonthlyCny` 只在设置状态、设置界面和主窗口额度展示中使用；`main.js:3870-3885` 的变更广播仅处理 Office 副驾、开场动画和 HUD 显隐，没有把费用配置传给任何执行运行时。

现有项目预算判定仍从调用参数构造账本，费用金额为 `null`，硬上限只有 `maxCalls`（`project/run.js:6364-6369`）。因此老板在 C2 中把每轮上限改为 ¥0.01 或每月上限改为 ¥1，都不会让实际付费调用触及该上限后停止，属于费用安全功能的假保护。`C2-E2` 只验证持久化及主窗口月额度文字同步（`test/c2-hud-settings.js:157-183`），未执行任何超限调用。应把两项设置接入主进程统一预算账本和每次调用前/累计后的硬停止判定，并补真实超限回归测试。

## P2

### P2-1：HUD 可见期间没有生产事件驱动刷新，项目、阶段、费用和待办会长期停留在旧快照

HUD 的状态来自 `buildHudProjectsSnapshot()`（`main.js:3739-3768`）。生产代码仅在页面加载完成、重新显示 HUD、Dock 恢复显示时推送快照（`main.js:3791-3800,3815-3820,3852`）；leader 事件、额度更新、项目切换和运行阶段变化均没有调用 `setProjects` 或 `pushUpdate`。`emitDispatchAnim`、`emitToast` 虽已实现（`main.js:3824-3831`），但仓库中没有生产调用方。

所以 HUD 打开后不会呈现其承诺的实时状态，派发动画和 Toast 也不会在真实流程中触发，只能等隐藏后重开等操作刷新。`test/c2-hud-settings.js:209-241` 通过测试专用的 `hud:update` 手工推送完整快照和动画，绕过了缺失的生产订阅。应在主进程订阅 leader/group/quota/space 状态变化，按项目隔离推送增量或新快照，并用真实事件源验证 HUD 更新。

### P2-2：HUD 从错误的对象层级读取待审批操作，敏感操作不会进入“待办”

`main.js:3747` 读取的是 `proj.pendingAction`，但项目公开状态把运行对象放在 `project.activeRun`，待审批字段实际位于 `project.activeRun.pendingAction`（`project/run.js:4501-4526,4721`）；同一界面的内联负责人也使用这一正确路径（`ui/leader-inline.js:414-416`）。

因此真实运行进入候选发布、删除/移动文件或其他敏感操作审批时，HUD 的 `pendingAction` 仍为 `null`，对应项目卡不会出现待办，老板也无法从 HUD 聚焦该审批。现有 C2 测试只向 HUD 塞入已包含顶层 `pendingAction` 的模拟项目，没有传入真实 `leader.getState().project` 结构。应改为读取 `activeRun.pendingAction`，并用真实状态快照覆盖候选发布和敏感操作待办。

### P2-3：C4 候选发布权限卡遗漏可执行配置、移动和依赖等关键事实，风险卡与待批准内容不一致

真实 `candidate_gate_approval` 会携带 `executableConfigFiles`、`deletedFiles`、`movedFiles`、`sensitiveOperations`、`dependencyChanges`、`confirmationCard` 和残余风险（`project/run.js:7177-7191`），公开状态也保留了这些字段（`project/run.js:4480-4494`）。但 `renderPendingActionCard` 只向权限卡传递 `detail`、`files/deletedFiles`、`newCommand`、费用、调用上限和 `canUndo`（`ui/leader-inline.js:422-447`），其余审批事实全部被丢弃。

同时，`candidate_gate_approval` 被统一归为 `merge`，在没有删除文件时只会得到黄色中风险（`ui/c4-cards.js:85-94`）。例如仅修改可执行配置的候选发布，S7 卡片不会列出该配置文件，而会显示成普通“发布结果”卡；原生二次确认虽可能补充部分信息，但不能修正首张结构化权限卡的误导。现有权限卡测试只覆盖手工提供的 `deletedFiles`，没有覆盖真实候选发布字段。应直接消费完整结构化 action，逐项展示实际文件、移动方向、配置/依赖变化及残余风险，并补对应回归测试。
