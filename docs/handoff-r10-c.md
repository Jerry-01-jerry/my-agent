# R10-C 交付

所用模型为 **Gemini 4 Neon**（Antigravity 规划 + 执行双阶段模式）。

## 起因

R10-A 架构梳理指出，现行二期成员卡仅按计费调用次数估算成本，缺乏按渠道原生单位封顶、跨单位隔离、外调前双不等式预留、结算未知保底占位、两窗并发锁防超发以及未经授权禁止付费起草的硬门禁；同时负责人选人还缺少统一汇总实时余额/重置建议、B 层历史花费、B 层程序履历、模型实际归属厂商及「可写不可复核」标记的内部参考表。R10-B 已冻结 v2 契约与独立日志；本行 R10-C 在不改动 `project/member-events.js` 与 `project/autonomy-events.js` 的前提下，交付预算计价账本、参考表与默认关闭的宿主增量接线。[R10 架构第②④⑤⑥⑦节](round10-leader-autonomy-arch.md) · [R10-B 交付](handoff-r10-b.md)

## 改了什么

- `project/leader-budget.js`（新增）
  - **定价与单次费用上界**：`DEFAULT_PRICING_TABLE`、`estimateCallCostBound`、`computeActualSpend`。按渠道原生单位（如 `cny_fen`、`credits`、`calls`）计算非负整数上界；对无法约束单次成本且无渠道侧硬限额的付费模型返回 `UNBOUNDED_COST_CHANNEL`。
  - **卡预算与起草门禁**：`buildCardBudget`、`checkPaidAuthorization`、`authorizeDraftingCall`。未经确认卡 `paidGrants`（`purpose: 'drafting'`）授权的付费模型连起草都拦截（`PAID_DRAFTING_UNAUTHORIZED`）。
  - **并发安全持久账本**：`openBudgetLedger` 在 `spaces/<spaceId>/budgets/` 下维护 `0o700/0o600` 原子 JSON 与 `O_EXCL`（`wx`）文件锁 + 进程内互斥队列，防止两窗同时预留超发；同一 `reservationId` 同文重放返回 `repeated: true`、异文返回 `RESERVATION_CONFLICT`。
    - `reserve` 严格核对次数（含 `acceptanceReserve.calls` 单次扣减保护）与按单位独立的金额上限（未声明单位返回 `UNDECLARED_SPEND_UNIT`，绝不跨单位折算）。
    - `markIntended` 记录外调意图；`abortUnsent` 仅允许释放尚未发送的 `reserved` 项，已记录意图的返回 `SEND_STATE_AMBIGUOUS`。
    - `settle` 对实报低于预留释放差额；未知费用（`amount: null` / `callId: null` / `quality: 'unknown'`）严格按 `unknown` 记、保留全额预留占位（绝不当 0 释放）；失败/取消/超时已发出仍计 1 次调用。开启 `autonomyStore` 时按 R10-B v2 契约写入 `usage.reserved`、`effect.intended`、`effect.resolved`、`usage.settled`。
    - `recordLocalTest` 单列本地测试耗时，模型调用计 0；`reconcileOnRestart` 重启后将未决 `intended` 标 `doNotResend: true` 并保持占用。
  - **B 层历史花费与履历**：`openSpendHistoryStore`、`openTrackRecordStore`。缺失历史与零真实样本均返回 `null` 字段（绝不显示为 `0`），老记录仅次数时单列次数不伪造金额，实报与估算分列；履历内置 B 层程序测评冷启动基线（`COLD_START_BASELINES`），程序自动累计测试过否/复核问题数/假绿/限频/超时，**绝不读取或引用 `tasks/cost-ledger.md`**。
  - **负责人内部参考表与偏离校验**：`buildLeaderReferenceTable`（标明 `audience: 'leader_internal'`、`advisoryOnly: true`，不做用户可见表现榜）与 `validateSelectionDeviation`（偏离推荐首位必须写 `deviationReason`，否则返 `DEVIATION_REASON_REQUIRED`）。
- `workers/index.js`
  - 新增 `resolveModelVendorPolicy(modelName, explicitVendor)`：厂商按实际模型算不按工具算（如 CodeBuddy 选 `kimi-k3.1-pro` → `kimi`、`glm-5.3` → `zhipu`）；厂商未公开（`space-bunny`）及 `auto`/`fusion` 标 `reviewEligible: false`、`reviewPolicyLabel: '可写不可复核'`。
  - 新增 `listMemberModelDescriptors`：输出成员×模型能力、支持推理强度、计费方式与原生单位，暴露于 `createWorkerRegistry` 及模块导出。
- `providers/quota.js`
  - 新增 `buildQuotaReferenceView` 与 `createQuotaService().getReferenceQuotaView`：只读官方余额/Codex 窗口快照；未知余额与估算渠道 `amount` 保持 `null`（`displayBalance` 分别标 `'未知'` 或 `'估算'`，绝不转 `0`）；Codex 窗口在 5h ≤ 1h 或周 ≤ 24h 且剩余 ≥ 20% 时标 `nearResetWithSurplus: true` 与高档建议。
- `project/run.js`
  - 新增默认关闭的按群开关 `autonomyEventsV2`（默认 `false`，关闭时行为与现行基线完全一致、零 `autonomy-events/` 目录创建）。
  - 开关开启时：`invokeProjectLeader` 回退付费 `deepseek` 前强制过 `authorizeDraftingCall`，未授权直接拦截、零模型调用；`proposeProject` 传递 `draftingAuth` 并结转 `draftingUsed`；`executeProjectLoop` 在沙盒/常规两路轮末自动记录写手与复核员 B 层履历；暴露 `isAutonomyV2Enabled`、`getAutonomyReferenceTable`、`openRunBudgetLedger`、`recordMemberTrackRecord`。
- `test/r10-budget.js`（新增）
  - 新增 7 条全离线专项（含 `require.main === module` 直跑入口并输出 `passed/failed` 计数与非零失败退出码）。
- `test/unit.js`
  - 在末尾登记 `require('./r10-budget').runR10BudgetTests(test)`。

## 先红后绿与变异

| 阶段 | 结果 |
|---|---|
| 先红 | 写入 `test/r10-budget.js` 后运行 `node test/r10-budget.js`：**0 passed, 7 failed**，退出码 1（均命中 `Cannot find module '../project/leader-budget'`）。 |
| 后绿 | 完成 `workers/index.js`、`providers/quota.js`、`project/leader-budget.js`、`project/run.js` 并修复测试桩异步退出与 `reviewer` grant 映射后，运行 `node test/r10-budget.js`：**7 passed, 0 failed**，退出码 0。 |
| 变异 1（未知费用不当 0） | 临时将 `project/leader-budget.js` 中 `settle` 的未知费用分支改为按 `0` 结算并释放预留。运行 `node test/r10-budget.js`：**5 passed, 2 failed**，退出码 1（未知结算用例及 v2 契约一致性校验均变红）。随后立即恢复原代码。 |
| 变异 2（绕过付费起草门禁） | 临时使 `authorizeDraftingCall` 跳过 `!auth.ok` 拦截。运行 `node test/r10-budget.js`：**6 passed, 1 failed**，退出码 1（未授权付费起草被拦用例变红）。随后立即恢复原代码。 |
| 恢复后复跑 | `node test/r10-budget.js`：**7 passed, 0 failed**，退出码 0。 |

## 全量验证

| 命令 | 结果 |
|---|---|
| `node test/r10-budget.js` | **7 passed, 0 failed**，退出码 0。 |
| `npm test` | **535 passed, 0 failed**（含既有 528 条 + R10-C 新增 7 条，0 跳过），退出码 0。 |
| `npm run test:integration` | **43 passed, 0 failed, 7 skipped**，退出码 0（7 条为默认关闭的 `RUN_REAL_*` 真机集成用例）。 |

## 红线与不可变校验

- `project/member-events.js` 未改动（SHA-256：`a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5`）。
- `project/autonomy-events.js` 未改动（SHA-256：`0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda`）。
- 本次零真实模型调用、零真实余额接口请求（测试全部使用假 HTTP / 假 Codex app-server / 假 provider 桩）、未读 `.env` 或凭证文件、未运行任何 `git` 命令。
