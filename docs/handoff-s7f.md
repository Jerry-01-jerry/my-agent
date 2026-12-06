# 交付文档：S7F（S7 审查 P1×3 + P2×3 & S8 审查 P1-3 + P2-1 接线收口）

> 终端复验命令（无需输入 key，零修改生产数据）：
> `cd ~/Desktop/my-agent && node test/s7f-wiring.js && npx electron test/s7f-wiring.js`

## 起因

S7 审查（[docs/review-s7.md](file:///Users/a1/Desktop/my-agent/docs/review-s7.md)）与 S8 审查（[docs/review-s8.md](file:///Users/a1/Desktop/my-agent/docs/review-s8.md)）在核对 C1–C5 界面与主进程真实运行时事件/状态对接时，暴露出 8 个断链或伪状态问题：

1. **S7 P1-1**：私聊成员点「交给负责人」时，在 A1 的 `rt.leader.handleMemberEscalation` 尚未交付的情况下，主进程兼容桩返回 `status: 'reported'`、气泡谎称「已上报给负责人」，实际无持久化且未通知负责人。
2. **S7 P1-2**：`ui/leader-inline.js` 仅监听手构的 C4 合成事件名，主进程真实的 `project-draft-ready` / `project-update` / `draft-ready` / `plan-update` / `run-end` 事件没有经过统一适配层翻译，导致群聊气泡在真实运行中收不到进度事件。
3. **S7 P1-3**：设置页的 `budgetPerRoundCny` / `budgetMonthlyCny` / `budgetWarnAt80` 仅保存在 `settingsStore`，未从 `main.js` 传入运行时（`leader.js` / `projectManager`）实时读取与热更新，导致 S7F-A 无法读取当前费用上限。
4. **S7 P2-1**：悬浮 HUD 小条打开后仅在 `getSnapshot` 时被动拉取一次，未订阅 `leader` / `group` / `quota` / `space` / `settings` 实时事件推送快照；`hudRuntime.emitDispatchAnim`（纸飞机动画）与 `hudRuntime.emitToast` 缺少生产调用方。
5. **S7 P2-2**：`main.js` 的 `buildHudProjectsSnapshot()` 读取了不存在的 `proj.pendingAction`，而真实项目运行态把待老板确认操作挂在 `proj.activeRun.pendingAction`，导致 HUD 永远看不到真实的合并/权限待办卡。
6. **S7 P2-3**：C4 权限卡与 `ui/leader-inline.js` 未透传和逐项渲染真实 `candidate_gate_approval` 的 `executableConfigFiles`、`movedFiles`、`dependencyChanges`、`sensitiveOperations`、`confirmationCard`、`residualRisk`；且仅修改可执行配置文件时风险被误标为灰灯（`low`）。
7. **S8 P1-3**：3D 办公室此前仅有基于子串猜测的零散同步，未通过唯一权威事件适配层消费真实写/测/审/限流休息/圆桌/额度/待办事件，且后续事件无 `quotaDto` 时会误覆盖已有额度显示。
8. **S8 P2-1**：3D 办公室开关存在 `settingsStore.officeEnabled` 与 `ui/office3d` 自身 `ui-office3d.json` 两份状态，从 3D 办公室内部切开关时不走 `settingsStore` 事务，重启后会产生状态漂移。

## 改了什么

### 1. [ui/runtime-event-adapter.js](file:///Users/a1/Desktop/my-agent/ui/runtime-event-adapter.js)（新建）
- **根因**：S7 P1-2 / P2-1 / S8 P1-3 缺乏唯一权威的运行时事件适配层，导致 C4 群聊气泡、HUD 实时推送/动效与 3D 办公室状态各自脱节。
- **修法**：实现 `createRuntimeEventAdapter(deps)`，以单一去重游标消费真实生产事件（`project-draft-ready`、`draft-ready`、`project-update`、`plan-update`、`run-end`、`roundtable:*`、`group:event`、`quota:update`、空间变更）：
  - 翻译出结构化 C4 事件数组（`plan_proposed`、`task_started`、`test_result`、`review_result`、`merge_ready`、`merge_published`、`round_undone`、`roundtable_started`）；
  - 实时驱动 `office3dRuntime.store.applyMemberEvent`（含 `RATE_LIMIT` / `QUOTA` / `OVERLOADED` → `'resting'`）、`applyRoundtableEvent` 与 `updateHud`（缓存最新真实额度并合并实时 `pendingApprovals`，防止无额度事件覆盖已收到的真实额度）；
  - 实时触发 `hudRuntime.pushUpdate()`、派活时调用 `hudRuntime.emitDispatchAnim()`（遵循 `settings.planeAnimation`）、计划就绪/待审批/合并完成/撤销时调用 `hudRuntime.emitToast()`。
- **回归测试**：`S7F-U2`、`S7F-E2`、`S7F-E4`、`S7F-E5`（[test/s7f-wiring.js](file:///Users/a1/Desktop/my-agent/test/s7f-wiring.js)）。

### 2. [main.js](file:///Users/a1/Desktop/my-agent/main.js) & [preload.js](file:///Users/a1/Desktop/my-agent/preload.js)
- **S7 P1-1 根因 → 修法**：原 `projectMember:escalateToLeader` 在无 `rt.leader.handleMemberEscalation` 时谎报 `status: 'reported'`。改为原子持久化（`0o600`）到 `<userData>/project-escalations.json`，诚实返回 `{ ok: true, reported: false, queued: true, status: 'queued_for_leader', message: '负责人还没接上，这条先记下了' }`；新增 `projectMember:listEscalations` IPC（同步暴露 `window.api.projectMemberListEscalations`，且严格遵守 `window.api` 无 `/mcp/i` 键约束）；当 A1 交付 `handleMemberEscalation` 后自动先补交该项目历史积压再处理当前条目。
  - **回归测试**：`S7F-E1`（[test/s7f-wiring.js](file:///Users/a1/Desktop/my-agent/test/s7f-wiring.js)）、`C4-E3`（[test/c4-cards.js](file:///Users/a1/Desktop/my-agent/test/c4-cards.js)）。
- **S7 P1-2 / P2-1 / S8 P1-3 根因 → 修法**：移除 C7 临时分散的 `syncOffice3dFrom*` 函数，在 `initC2AndCrossLineModules()` 实例化唯一 `runtimeEventAdapter`；`broadcastLeaderEvent` 经适配层产出 `__c4Events` 附带下发给 `mainWindow`；`broadcastGroupEvent`、`broadcastQuotaUpdate`、`broadcastSpaceSelected` 及 `space:create/rename/archive/unarchive/setMembers` 均接入同一适配层实时刷新 HUD 与 3D 办公室。
  - **回归测试**：`S7F-E2`、`S7F-E4`、`S7F-E5`。
- **S7 P1-3 根因 → 修法**：在 `spacesManager` 的 `runtimeDeps` 注入 `getBudgetLimits`，初始化完成后同步给已存在的 leader；`settingsReg.onChange` 监听 `budgetPerRoundCny` / `budgetMonthlyCny` / `budgetWarnAt80` 变更，立即调用 `pushBudgetLimitsToAllLeaders()` 热推给全部空间的 `rt.leader.setBudgetLimits(...)` 并刷新 HUD。
  - **回归测试**：`S7F-E3`。
- **S7 P2-2 根因 → 修法**：修正 `buildHudProjectsSnapshot()` 优先读取 `proj.activeRun.pendingAction`（兼容兜底 `proj.pendingAction`），对真实 `candidate_gate_approval` 生成待办卡与删除/移动/可执行配置/敏感操作摘要，并结合 `activeRun.rounds` 展示真实成员工作态与进度。
  - **回归测试**：`S7F-E4`。
- **S8 P2-1 根因 → 修法**：将 `settingsStore` 初始化前移至 `office3dMod.register` 之前，通过 `onSetEnabled` 回调把 `office3d:set-enabled` 统一路由到 `settingsStore.update({ officeEnabled })` + `settingsReg.broadcast(updated)`；`settingsReg.onChange` 仅在值不等时同步 `office3dRuntime.store.setEnabled`，彻底消除双源漂移。
  - **回归测试**：`S7F-E6`。

### 3. [leader.js](file:///Users/a1/Desktop/my-agent/leader.js)
- **根因**：S7 P1-3 缺少供运行时（及 S7F-A 在 `project/run.js` 中）读取和热更新当前费用上限的接口。
- **修法**：在 `createLeader(deps)` 新增 `getBudgetLimits()` 与 `setBudgetLimits(next)`（带正数校验与 `source` 标记），透传 `getBudgetLimits` 进 `createProjectManager(...)`，在 `getState()` 中暴露 `budgetLimits` 并在 leader 实例上导出 `{ getBudgetLimits, setBudgetLimits }`。未触碰 `project/run.js`（硬停归 S7F-A）。
- **回归测试**：`S7F-U3`、`S7F-E3`。

### 4. [ui/c4-cards.js](file:///Users/a1/Desktop/my-agent/ui/c4-cards.js) & [ui/leader-inline.js](file:///Users/a1/Desktop/my-agent/ui/leader-inline.js) & [ui/shell.js](file:///Users/a1/Desktop/my-agent/ui/shell.js)
- **S7 P2-3 根因 → 修法**：
  - `ui/c4-cards.js` 新增 `extractExecutableConfigList` / `extractMovedList` / `extractSensitiveOpsList` / `extractDependencyList`；更新 `classifyPermissionRisk(op)` 使修改可执行配置文件、移动文件、依赖变更、敏感操作或 `candidate_gate_approval` 至少标为黄色中风险（`medium`），删文件/越出目录/高危敏感操作标红（`high`）；`buildPermissionCardModel` 逐项输出 `可执行配置`、`移动/重命名`、`依赖变更`、`敏感操作`、`确认要点`、`残余风险` 到 `facts.rows`。
  - `ui/leader-inline.js` 的 `renderPendingActionCard` 完整透传上述真实字段至 `UiC4Cards.renderPermissionCard`，并在 `onLeaderEvent` 中直接消费主进程适配层产出的 `ev.__c4Events` 渲染至 `#group-log`（`#v32-c4-bubbles`）。
- **S7 P1-1 & S8 P2-1 前端对齐**：
  - `ui/c4-cards.js` 新增 `escalation_queued` 摘要与 `queued_for_leader` 诚实回执气泡渲染（`负责人还没接上，这条先记下了`）。
  - `ui/shell.js` 的 `triggerEscalateToLeader()` 根据 `reported === false || status === 'queued_for_leader'` 渲染排队气泡；移除 3D 办公室 bridge 中冗余的二次 `settingsUpdate` 调用，完全交由主进程单一设置事务处理。
- **回归测试**：`S7F-U1`、`S7F-E1`、`S7F-E2`、`S7F-E6`、`C4-E3`。

### 5. [ui/office3d/state.js](file:///Users/a1/Desktop/my-agent/ui/office3d/state.js)
- **根因**：S8 P2-1 `office3d:set-enabled` IPC 处理器仅直接改写自身 `store`，未允许宿主挂接权威设置事务。
- **修法**：`register(ipcMain, opts)` 的 `OFFICE3D_CHANNELS.SET_ENABLED` 支持异步 `opts.onSetEnabled(next)` 回调，以宿主权威值落地 `store.setEnabled(finalEnabled)`。
- **回归测试**：`S7F-E6`、`test/c5-office3d.js`。

### 6. 测试文件
- **[test/s7f-wiring.js](file:///Users/a1/Desktop/my-agent/test/s7f-wiring.js)**（新建）：以真实生产数据结构（非手构假字段）覆盖 S7 P1-1/P1-2/P1-3/P2-1/P2-2/P2-3 与 S8 P1-3/P2-1 全部 8 项（3 项纯 Node 单测 + 6 项完整 Electron 端到端测试），首行加载 `test/_isolate-env.js`，支持直跑并打印 `N passed, M failed`。
- **[test/c4-cards.js](file:///Users/a1/Desktop/my-agent/test/c4-cards.js)**：对齐 `C4-E3` 为 S7 P1-1 诚实排队回执断言（`reported: false`、`queued: true`、`负责人还没接上，这条先记下了`）。
- **[test/c2-hud-settings.js](file:///Users/a1/Desktop/my-agent/test/c2-hud-settings.js)**：对齐 `C2-E2` 为 C7 落地后的主窗口居中设置浮层（`#v32-settings-backdrop.open` + `#v32-settings-frame`），保持全部真实 IPC 断言不变。

## 串行测试结果

全部测试按串行顺序执行，100% 通过：

| 测试命令 | 结果 |
|---|---|
| `node --check main.js preload.js leader.js ui/runtime-event-adapter.js ui/office3d/state.js ui/c4-cards.js ui/leader-inline.js ui/shell.js` | exit 0 |
| `node test/s7f-wiring.js` | **3 passed, 0 failed** |
| `npx electron test/s7f-wiring.js` | **9 passed, 0 failed** |
| `npx electron test/c1-shell.js` | **9 passed, 0 failed** |
| `npx electron test/c1f-single-leader.js` | **10 passed, 0 failed** |
| `npx electron test/c2-hud-settings.js` | **5 passed, 0 failed** |
| `node test/c3-onboarding-outro-icons.js` | **4 passed, 0 failed** |
| `npx electron test/c4-cards.js` | **6 passed, 0 failed** |
| `node test/c5-office3d.js` | **5 passed, 0 failed** |
| `npx electron test/c7-polish.js` | **6 passed, 0 failed** |
| `npm test` | **933 passed, 0 failed** |
| `npm run test:integration` | **47 passed, 0 failed, 7 skipped** |

## 协作边界与留待其他线配合

- `project/run.js` 严格未触碰；每轮/每月费用上限的付费调用前/后累计与硬停弹窗由 **S7F-A** 读取本行已注入 `createProjectManager` 的 `deps.getBudgetLimits()`（以及 `leader.getBudgetLimits()`）完成。
- 私聊成员「交给负责人」待上报积压已落盘在 `<userData>/project-escalations.json`（`0o600`），**A1** 在 leader 实例上交付 `handleMemberEscalation` 后无需改线 C 代码即可自动补交历史积压并转入真裁决。
