# X2 交付：写手续跑后端（接 X1）+ 备用模型切换与主群播报（接 X4）

- **执行者**：Codex（GPT-6.2 Astra · 高，完成前 10 个文件基础实现后额度耗尽）→ Gemini（Antigravity · Gemini 4 Neon · High，按看板「X2 换人接着做」逐条核查补齐边界细节、扩充桩测、串行回归并完成交付）
- **日期**：2026-12-05
- **Node 版本**：`v24.22.1`
- **真跑说明**：按看板要求不跑任何花钱的真调用，全部通过桩模型与隔离沙盒验证；未运行任何 `git` 命令。

---

## 起因

1. **接 X1 / W1 ④（写手可续跑后端）**：W1 已让内置写手在撞上限/原地打转时返回 `resumable: true` + `resume` 状态，X1 也已在项目主群界面落了「已花 ¥A，已经…，还差…。再花 ¥B 接着做？」卡片及 `leader:resumeWriter` IPC 通道，但项目层（`project/`）与 `leader.js` 尚未透传 `resumable` / `resume` 到 `project-update` 快照，也未实现 `resumeWriterTask`，导致点击「接着做」命中 `RESUME_NOT_WIRED` 兜底。
2. **接 X4 ①（项目层备用模型与主群播报）**：X4 已在 `workers/api-writer.js` 落好同模型退避重试与 `fallbackModels` 带历史无缝切换接口，但项目执行层尚未从成员名册构造按档位排序的 `fallbackModels`（已配 key、有价格、异于当前模型且不与复核同厂），也未将写手的 `retry` / `model_switched` 事件播报到项目主群。

---

## 改了什么（按文件）

### 1. `project/writer-resume.js`（新增）
- **根因**：写手在私有副本上撞上限暂停时，需要按任务维护挂起的续跑等待队列与按分硬停的本任务预算。
- **修法**：
  - 新增 `createWriterResumes()`：按 `taskId` 管理多条并行线各自独立的等待器（`wait` / `resume`）；核对 `resume` 状态深相等（防过期卡重复提交）与 `budgetYuan` 精确到分且与卡预算一致（防篡改金额），通过后把追加的分累加到 `task.writerBudget.limitFen` 并唤醒等待中的原调用栈；运行取消/停止时通过 `AbortSignal` 立即唤醒并拒绝。
  - 新增 `initialWriterBudget(task, run)` 与 `invokeWriterCall(...)`：调用前按 `estimateCallCostBound` 预留请求上界（分），超本任务 `limitFen` 时直接返回 `WRITER_TASK_BUDGET` 硬停；请求完成后按实际 `usage` 结算差额（无有效用量证据时保留预留上界），且与外层 `autonomyBudgetLedger` 各自独立守门。
- **回归测试**：`test/x2-writer-resume.js`（全部 8 条，重点第 1、2、4、5 条）。

### 2. `project/feature-run.js`
- **根因**：功能线执行器 `attempt()` 原本在写手返回失败后直接抛错结束，既不保留私有副本现场等待续跑，也不把 `resumable` / `resume` / `budgetYuan` 暴露给快照。
- **修法**：
  - 在 `attempt()` 内加入 `do ... while` 续跑循环：初始化 `task.writerBudget`；当写手返回 `resumable: true` 且带 `resume` 时，将 `task.status = 'failed'`、`task.errorCode`、`task.resumable = true`、`task.budgetYuan`、`task.resume`（含 `runId`、`taskId`、`attempts` 及按任务实算的 `spent.yuan`）写回任务并触发 `onUpdate()`，随后在原私有副本上 `await writerResumes.wait(task, pauseSignal, onUpdate)`；用户点「接着做」后带 `checkpoint`（含 `resume` 及当前 `activeWriterId`/`activeWriterModel`）原地续跑，跑完后照常走 `captureChanges`、宿主测试、异厂审查与合并卡。
  - 任一并行线失败时触发 `failedLine.abort()`，及时唤醒其他线等待中的续跑卡避免悬挂。
- **回归测试**：`test/x2-writer-resume.js`（第 1、2、4、5 条）、`test/ap.js`（9/0）。

### 3. `project/feature-members.js`
- **根因**：项目层调 `runApiWriterLoop` 时未透传 `resumeState` / `fallbackModels` / `onEvent`，也未在写手逐次调用处接入任务级预算硬停，且直接调用场景下缺无价模型过滤与切模后续跑档位解析。
- **修法**：
  - `sendChat` 对写手调用走 `invokeWriterCall` 按任务预算逐次预留与结算。
  - 构造 `fallbackModels`：从 `writerCandidates` 与 `roster` 中过滤当前模型、外部/订阅成员、与复核员同厂的成员、无 key 或不支持工具调用的成员，并显式通过 `estimateCallCostBound({ provider, model, pricingTable }).ok` 过滤无价模型；每个备用项均挂载带预算计费的 `sendChat`。
  - 调用 `runApiWriterLoop` 传入 `resumeState: checkpoint?.resume`、`resumeFromDisk: false`、`fallbackModels`，监听 `onEvent` 的 `retry` / `model_switched`，将脱敏后的 `ev.message`（重试缺省时生成人话）交给 `onWriterNotice`。
  - 续跑且此前已发生过模型切换时，按切换后模型解析可用 `strength`（`paidGrants` 优先，其次该成员默认档位），避免沿用旧模型不兼容的档位；合并多次暂停累积的 `filesChanged` / `done` / `remaining` 并脱敏。
  - 审查前校验 `writers` 集合汇总所有实际参与该功能写作的厂商，避免切换备用模型后与复核员同厂。
- **回归测试**：`test/x2-writer-resume.js`（第 1、2、3、5、6、7 条）。

### 4. `project/feature-history.js`
- **根因**：任务中途切换备用写手后，原先只按初始 `task.providerId/model` 记履历，无法按实际参与的每个模型分别统计花费与结果。
- **修法**：按 `[call.member, call.requestedModel]` 分组记录每个实际参与写手模型的履历与花费。
- **回归测试**：`test/x2-writer-resume.js`、`test/ap.js`、`test/a3.js`。

### 5. `project/run.js`
- **根因**：① `sanitizeRun` 未透传任务级 `resumable` / `resume` / `budgetYuan` 及当前 `activeWriterId` / `activeWriterModel`；② 未暴露 `resumeWriterTask`；③ 未按档位整理写手备用候选与把写手通知发到项目主群。
- **修法**：
  - 计划校验允许任务级正数精确到分的 `budgetYuan`（autonomyV2）。
  - `sanitizeRun(run)` 在 `project-update` 任务快照中透传 `resumable: true`、`resume`（深拷贝）与 `budgetYuan`，并用 `activeWriterId` / `activeWriterModel` 反映当前实际执行写手。
  - 新增并导出 `resumeWriterTask(payload)`：校验 `activeRun` 存活、匹配 `runId` 后委托 `activeRun.writerResumes.resume(payload)`，否则返回结构化 `STALE_RESUME` 人话提示。
  - `executeProjectFeatures(run)` 中从 `getAutonomyReferenceTable({ includeMultiModels: true, role: 'writer', readyMemberIds, paidGrants })` 取有价且已授权的写手候选，按档位排序（`budget` 按上界从低到高、`balanced` 免费优先、`best` 保持综合分从高到低）；通过 `onWriterNotice` 调用 `groupChat.publishExternalMessage({ runId, planId, taskId, kind: 'notice', authorId, text, status: 'complete' })` 将重试与切模消息播报到项目主群。
- **回归测试**：`test/x2-writer-resume.js`（全部 8 条）。

### 6. `leader.js`
- **根因**：`main.js` 的 `leader:resumeWriter` 调用的是 `rt.leader.resumeWriterTask`，而 `leader.js` 返回对象此前未转发该入口（按看板 Muse 15:19 补充允许加一行）。
- **修法**：在 `createLeader` 返回对象增加一行 `resumeWriterTask: projectManager.resumeWriterTask`。
- **回归测试**：`test/x2-writer-resume.js`（第 8 条）。

### 7. `project/verify-s2.cjs`
- **修法**：新增可选 `onProjectUpdate(event, pm)` 钩子（不影响默认行为与真跑），便于桩测拦截真实 `project-update` 快照并驱动 `resumeWriterTask`。

### 8. `test/x2-writer-resume.js`（新增）与 `test/unit.js`
- 新增 8 条纯桩单测（文件开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口与 `N passed, M failed` 计数，已挂入 `test/unit.js`）：
  1. 工具撞限 → `project-update` 透传 `resumable`/`resume` → X1 适配层弹主群续跑卡 → 校验非法 `runId`/`budgetYuan`/篡改 `resume` 与重复点击拒收 → 点「接着做」带 `【续跑】` 简报在原副本完成（不重头写已完成待办）→ 宿主测试、异厂审查、合并卡全通；
  2. 一分钱任务按请求上界硬停（`WRITER_TASK_BUDGET`），每张卡追加一分并保留此前用量直到完成合并；
  3. 备用模型按序跳过当前模型、无价模型、无 key 成员，逐次计费并触发重试与切模通知；
  4. 并行线续跑卡独立追加互不干扰、停止信号立即唤醒等待中的任务；
  5. 原地打转停（`WRITER_SPIN_DETECTED`）透传至续跑卡人话（「卡在『…』上反复试了 8 次」）→ 续跑换思路完成并合并；
  6. 项目层按 `budget` 档优先切 `deepseek-flash` 并把重试与切模 `ev.message` 播到项目主群；
  7. 项目层按 `best` 档优先切 `deepseek-v4-pro` 并把重试与切模 `ev.message` 播到项目主群；
  8. `leader.js` `createLeader().resumeWriterTask` 转发接线验证。

---

## 测试证据（全部串行执行，Node `v24.22.1`，零付费真调用）

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| X2 专项单测 | `env -u ELECTRON_RUN_AS_NODE node test/x2-writer-resume.js` | **8 passed, 0 failed** |
| AP 多线回归 | `env -u ELECTRON_RUN_AS_NODE node test/ap.js` | **9 passed, 0 failed** |
| X1 界面续跑卡回归 | `env -u ELECTRON_RUN_AS_NODE node test/x1-resume-card.js` | **9 passed, 0 failed** |
| 全量单元测试 | `env -u ELECTRON_RUN_AS_NODE npm test` | **1010 passed, 0 failed** |
| 全量集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |
