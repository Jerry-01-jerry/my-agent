# R10-ER · R10-E 只读复核报告

## 起因

R10-E（GPT / Codex 编写）按 `docs/round10-leader-autonomy-arch.md` 第⑥节 E 行与⑦裁定实现了「放行选人与轮内改计划」、规划行 ⑩「卡住先改一次计划再停」、R10-BR P2-1「v1/v2 混写拦截」以及 R10-DGR 遗留的 4 条 P3，交付文档见 [handoff-r10-e.md](handoff-r10-e.md)。本行按 `tasks/BOARD.md` R10-ER 要求执行异厂只读复核：逐条核对 R10-E 行内要求、架构⑥ E 行与交付文档是否成立，重点核验「自选人能否绕过异厂复核/付费点头」「改计划次数与轮数硬卡是否程序强制」「v1/v2 混写是否双向拦截」，并实跑指定 4 条测试。

## 改了什么

- 新增 `docs/review-r10-er.md`（本报告）：记录逐条判定、三大重点专项核查、4 条指定测试实跑计数、冻结文件 SHA-256 校验与 P0–P3 分级问题清单。
- 修改 `tasks/BOARD.md`：仅将 `R10-ER` 行的状态格由 `可做` 改为 `待验收`。
- 未修改任何生产代码、测试文件或其他文档；未运行任何 git 命令；未读取 `.env` 或任何登录凭证文件；未发起真实模型或余额调用。

## 总结论

- **P0 / P1：无。** 三大重点核查核心安全线均守住：
  1. **自选人不能绕过异厂复核与付费点头**：写手≠复核厂商按实际模型家族在入池前与回包后双层校验，Auto/未知厂商发送前即剔除；v2 开启下所有付费模型（起草/规划/子任务/复核/摘要）均须经过宿主账本 `paidGrants`，自动模式与失败回退永不切付费。
  2. **改计划次数与轮数硬卡由程序强制**：`revisedIssues` + `planRecovery` + `stopForStuck`（`terminal: true`）+ `resolveAction`（拒 `approve` 返回 `NEW_CARD_REQUIRED`）确保同一问题最多改计划 1 次、第 3 轮仍失败即强制停机，改任务名不重置计数，继续按钮不可绕过。
  3. **v1/v2 混写双向拦截成立**：v2→v1 由冻结 `autonomy-events.js` 与 `authorizeAutonomyEvent`（跨目录时）拦；v1→v2 由宿主 `memberStores` 包装 `append`/`appendInternal` 统一调 `assertLegacyWriteScope` 拦，v2 开关关闭时同样生效。
- **发现 5 条 P2（建议 Muse 裁定是否开小修行或并入 R10-F/G）与 5 条 P3**：
  - **P2-1**：`checkAutonomySelections` 将 `deviationReason` 静默回退为 `selectionReason`，导致偏离推荐首位不填 `deviationReason` 永不触发 `DEVIATION_REASON_REQUIRED`，且未向复核员检查传 `readyMemberIds`。
  - **P2-2**：`checkAutonomySelections` 放行多模型复核员（如 `deepseek-flash`），但 `runIndependentReview` 的 `rawOrder` 硬编码默认单模型并用 `c.model !== reviewerPreference.model` 过滤，导致已获准的非默认复核模型在运行时被静默剔除。
  - **P2-3**：轮内改计划 `amendAfterTaskFailure` 未调用 `checkAutonomySelections`（空 `selectionReason` 可过）、在 `validateRoundPlan` 归一化前就对原始 `amendment.tasks` 调 `allowsSelection`，且 `revisePendingPlan` 把已失败任务算进 `acceptanceIds` 覆盖集合。
  - **P2-4**：R10-E 交付全量 `npm test` 为 `567 passed, 3 failed`（违反规则 8 澄清「不要跳过或拦截临时目录 git 用例，照常跑全量」），缺少全量全绿基线证据。
  - **P2-5**：范围与文档合规偏差——改了 R10-E「只改这些文件」之外的 5 个文件（含归属 R10-G 的 `leader.html`，以及 `project/member-dispatch.js`、`skills/leader/SKILL.md`、`providers/kimi.js`、`test/r10-budget.js`），且 `docs/handoff-r10-e.md` 开头缺少规则 7 要求的「起因 / 改了什么」两段。

**冻结文件 SHA-256 校验（本地实算，与 `docs/handoff-r10-dg.md`、`docs/handoff-r10-e.md` 逐字一致）：**

| 文件 | SHA-256 | 结论 |
| --- | --- | --- |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 未改动 |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 未改动 |

---

## 一、三大重点核查

### 重点 1：负责人自选人能否绕过异厂复核 / 付费点头 / 永不自动切付费

**判定：不能绕过（核心安全线成立）。存在 2 条功能/校验层 P2（P2-1、P2-2）。**

1. **异厂复核与未公开/Auto 阻断**：
   - 草案与次轮校验：`validateRoundPlan` 限定 `REVIEWER_POOL_IDS`（[`project/run.js:565, 897`](../project/run.js#L897)）；`checkAutonomySelections` 调用 `validateSelectionDeviation` 与 `buildLeaderReferenceTable`，按模型家族排除 `!policy.reviewEligible`（Auto/未知厂商）及 `writerFamilies` 同厂候选（[`project/run.js:3656-3663`](../project/run.js#L3656)、[`project/leader-budget.js:2166-2170`](../project/leader-budget.js#L2166)）。
   - 发送前硬过滤：`runIndependentReview` 在传入 `invokeReview` 时，先用 `resolveModelVendorPolicy(c.model, ...)` 过滤掉 `!policy.reviewEligible`（如 Copilot `auto`）与 `writerFamilies?.has(policy.vendor)`（[`project/run.js:1265-1269`](../project/run.js#L1265)、[`project/run.js:7646-7648`](../project/run.js#L7646)）。
   - 回包后硬核验：检查 `observedActualModel !== cand.model`、实际模型/厂商与 `writerFamilies` 碰撞以及 `unknown`/`uncertain` 厂商，不符即拒收返回 `REVIEWER_IDENTITY_MISMATCH` 或 `SAME_VENDOR_REVIEWER`（[`project/run.js:1527-1565`](../project/run.js#L1527)）。
   - 测试只认退出码：`runIndependentReview`（[`project/run.js:1627`](../project/run.js#L1627)）与主循环（[`project/run.js:7706-7712`](../project/run.js#L7706)）在 v2 下强制 `exitCode === 0` 且 `!treeChangedDuringTest`。
2. **付费点头与永不自动切付费**：
   - 项目起草/规划：`autonomyEventsV2` 开启时，Codex 失败不再回退 DeepSeek（[`project/run.js:4461-4463`](../project/run.js#L4461)），自动模式且未显式选负责人时直接拒切 DeepSeek（[`project/run.js:4473-4476`](../project/run.js#L4473)）；显式指定 DeepSeek 须经 `budgetLedger.reserve` 核验宿主批准的 `paidGrants`（[`project/run.js:4514-4526`](../project/run.js#L4514)）。
   - 项目执行与复核：无批准起草卡时 `dispatchProject` 挂 `buildFreeDefaultLedger`（`paidGrants: []`）（[`project/run.js:5689-5691`](../project/run.js#L5689)），`previewProjectWork` 在执行前预检付费授权与余量（[`project/run.js:5702-5710`](../project/run.js#L5702)、[`project/leader-budget.js:1739-1762`](../project/leader-budget.js#L1739)）；所有子任务与复核调用走 `invokeRunMember` 先预留→记意图→finally 结算（[`project/run.js:5896-5926, 7067, 7091, 7658`](../project/run.js#L5896)）；`invokeReview` 额外拦截未指定或不在获准池的付费复核（[`project/run.js:7652-7657`](../project/run.js#L7652)）；自动切备用写手与文本改派在 `run.planChanges` 下关闭（[`project/run.js:6906, 7242`](../project/run.js#L6906)）。
   - 普通计划：`leader.js` 自动模式不回退付费 DeepSeek（[`leader.js:1762-1763`](../leader.js#L1762)），禁用自动改派候选（[`leader.js:2265`](../leader.js#L2265)），文本/工具子任务调用均走 `previewWork` + `invokeWithLeaderBudget`（[`leader.js:2465-2484`](../leader.js#L2465)）。
   - 轮中换负责人：`scheduleRoundLeader` 拒绝未在已批准卡 `leader` 选单中的新负责人并返回 `PLAN_DELTA_APPROVAL_REQUIRED`（[`project/run.js:5833-5838`](../project/run.js#L5833)）。
   - 边界说明（交付已明示）：实验 Qoder 沙盒与二期直派卡（`memberCard`）未设 `run.planChanges`（[`project/run.js:5616`](../project/run.js#L5616)），沿用其各自原授权链。

### 重点 2：改计划次数与轮数硬卡是否程序强制

**判定：成立。**

- **稳定问题键（改名不变）**：`extractRoundIssueKeys` 仅取 `acc:<acceptanceId>` 与去时间戳/行号的归一化 `test:...` 错误键，不依赖任务名称（[`project/run.js:944-1002`](../project/run.js#L944)）。
- **每问题最多改计划 1 次、最多 3 轮**：
  - `planRecovery` 在 `!canRetry` 或任一问题 `streak >= 3` 或已出现在 `revisedIssues` 时一律返回 `'stop'`（[`project/member-dispatch.js:41-45`](../project/member-dispatch.js#L41)）。
  - `handleAutonomyIssues` 先检查 `curKeys.filter(key => run.revisedIssues.has(key))`：只要曾改过一次计划的问题再次出现（无论连续第 3 轮还是隔轮复发），立即 `stopForStuck`；首次达到连续 2 轮且预算/轮数允许时，写入 `run.recoveryKeys` 并立即将问题键加入 `run.revisedIssues`（[`project/run.js:6008-6025`](../project/run.js#L6008)）。
  - 第 3 轮规划时 `planNextRound` 强校验 `recovery.whereWrong` 与 `recovery.newPlan` 非空且 ≤1024 字符，缺失则报 `RECOVERY_EXPLANATION_REQUIRED` 并由主循环转 `stopForStuck`（[`project/run.js:6110-6114, 6237-6240`](../project/run.js#L6110)）；改计划内容写入 `run.planChanges` 并通过 `collapsibleDetails.planChanges` 暴露给折叠区（[`project/run.js:4113-4115, 6133-6135`](../project/run.js#L6133)）。
  - 扩大范围或超预算：次轮 `planNextRound` 经 `revisePendingPlan` 与 `previewProjectWork` 拦截，返回 `PLAN_DELTA_APPROVAL_REQUIRED` 并弹 `terminal: true` 的差额卡停止（[`project/run.js:6124-6132, 6231-6236`](../project/run.js#L6124)）。
- **不可绕过继续**：`stopForStuck` 创建 `terminal: true` 的暂停动作，随后无论用户选 `reject`/`stop` 均置 `run.cancelled = true`；`resolveAction` 对 `act.terminal && decision === 'approve'` 硬拒绝返回 `NEW_CARD_REQUIRED`（[`project/run.js:5999-6006, 7922-7924`](../project/run.js#L7922)）。
- **端到端验证**：`test/r10-select.js:97-173` 通过 `createProjectManager` 真实驱动 3 轮（每轮改任务名 `original` → `renamed-2` → `renamed-3`），验证第 3 轮写入 `whereWrong`/`newPlan`、失败后停在 `stuck`、且 `approve` 被拒 `NEW_CARD_REQUIRED`。

### 重点 3：v1/v2 混写是否两个方向都拦

**判定：成立（宿主层两个方向均拦截）。**

- **方向 A（已有 v2 → v1 写入被拒）**：
  - 全仓生产代码中 `openMemberEventStore` 仅有 `project/run.js:2707` 一处调用点；宿主将其 `append` 与 `appendInternal` 统一包装，写前均调用 `assertLegacyWriteScope(scope, autonomyDataDir, memberSpaceId)`（[`project/run.js:2707-2718`](../project/run.js#L2707)）。`appendMemberEvent`（`:2861, :2870`）、`renderMemberBubbles`（`:2843`）、`writerSessionStore`（`:2937`）与 `createDispatchQuestions`（`:3493`）全部经此包装写入。
  - `assertLegacyWriteScope`（[`project/run.js:674-688`](../project/run.js#L674)）读取 `readAutonomyEvents({ dataDir, spaceId })`，按 `spaceId`、`bindingEpoch`、`runId` 或草稿 `(runId === null && taskId)` 精确匹配（与冻结 `autonomy-events.js:236-240` 的 `operationKey` 一致），命中即抛 `RUN_FORMAT_CONFLICT`；仅在目录/文件 `ENOENT` 时放行，损坏或权限异常失败关闭。且不受 `autonomyEventsV2` 开关关闭影响。
- **方向 B（已有 v1 → v2 写入被拒）**：
  - 同目录（`autonomyDataDir === memberDataDir`）时，冻结的 `openAutonomyEventStore` 在 `authorizeRequest` 内读 `events.jsonl` 并调 `selectRunEventVersion`，已存在 v1 操作键即抛 `RUN_FORMAT_CONFLICT`（[`project/autonomy-events.js:568-574`](../project/autonomy-events.js#L568)）。
  - 跨目录（`deps.memberDataDir !== autonomyDataDir`）时，宿主 `authorizeAutonomyEvent` 额外读取 `memberStores(binding).events.read()` 并调 `selectRunEventVersion`，命中 v1 同样抛 `RUN_FORMAT_CONFLICT`（[`project/run.js:2555-2562`](../project/run.js#L2555)）。
- 专项 `test/r10-select.js:63-96` 覆盖 v2→v1（同 run 拦、同群草稿与不同 `bindingEpoch` 不误拦）与 v1→v2 双向 `RUN_FORMAT_CONFLICT`。（小缺口记为 P3-1：测试直调 `assertLegacyWriteScope`，未经 `createProjectManager` 的 `memberStores` 包装做宿主端到端验证。）

---

## 二、逐条对照核验（R10-E 行内要求 + 架构⑥ E 行 + 交付文档）

| 核验项 | 判定 | 代码行号与证据 |
| --- | --- | --- |
| 放开每轮 6 项硬上限 / 12 次执行上限（v2 由预算约束，旧卡保持原限制） | **成立** | [`project/run.js:698`](../project/run.js#L698)、[`leader.js:280, 734, 2794, 2940`](../leader.js#L280)、[`project/leader-budget.js:1739-1762`](../project/leader-budget.js#L1739)；专项 [`test/r10-select.js:22-26, 46-55`](../test/r10-select.js#L22)（7 项预算内通过、2 项超预算拒、旧计划仍限 6 项）。 |
| 自选写手/复核员/推理强度并写 `selectionReason` 上确认卡；偏离须写理由 | **部分成立（见 P2-1、P2-2）** | 模型/强度/理由字段解析与卡片透出见 [`project/run.js:831-848, 891-907, 4037-4044, 4121-4133`](../project/run.js#L831)；复核强度传到 DeepSeek 见 [`project/run.js:1458-1465`](../project/run.js#L1458)、[`test/r10-select.js:174-193`](../test/r10-select.js#L174)。但 `checkAutonomySelections` 回退 `deviationReason` 且漏检复核 `readyIds`（P2-1），且多模型复核员在 `runIndependentReview` 被过滤（P2-2）。 |
| 范围内改未开始任务只记理由和版本；扩大范围/多花钱出差额卡 | **部分成立（见 P2-3）** | `revisePendingPlan` 守版本、禁改已开始项、查路径/验收/人选/调用差额并保拓扑（[`project/member-dispatch.js:47-79`](../project/member-dispatch.js#L47)）；`amendAfterTaskFailure` 接失败后安全点与差额卡（[`project/run.js:5948-5997, 7271-7280`](../project/run.js#L5948)）；越界写后快照还原并停机（[`project/run.js:7161-7171`](../project/run.js#L7161)）。但 `amendAfterTaskFailure` 存在校验缺口且缺运行时用例（P2-3）。 |
| 轮中换人下一轮首个模型调用前生效 | **成立** | `scheduleRoundLeader` 登记 `effectiveRound: run.round + 1` 并拦截未授权模型（[`project/run.js:5826-5845`](../project/run.js#L5826)）；主循环在 `run.round += 1` 后、`planNextRound` 前激活（[`project/run.js:6184-6189, 6228`](../project/run.js#L6184)）；专项 [`test/r10-select.js:140-146, 161-162`](../test/r10-select.js#L140)。 |
| ① R10-BR P2-1：v1/v2 混写拦截 | **成立** | 见重点 3。 |
| ② 规划行 ⑩：卡住先改一次计划再停 | **成立** | 见重点 2。 |
| ③ R10-DGR P3-1：普通 DeepSeek / Kimi / 自动回退按最终请求体计量并传 `maxRequestBytes` | **成立** | `leaderChatOptions` 与 `boundLeaderMessages` 统一用 `measureChatRequestBytes` 并传 `maxRequestBytes`（[`leader.js:1615-1637, 1658`](../leader.js#L1615)）；Kimi 导出 `getChatModel`（[`providers/kimi.js:116, 178`](../providers/kimi.js#L116)）；专项 [`test/r10-select.js:194-223`](../test/r10-select.js#L194)。 |
| ③ R10-DGR P3-2：`workers/codex.js` 只读截尾兜底改拒发 | **成立** | 在 `binFinder`/`spawnFn` 之前检查 `readOnlyPrompt` 字节数，超限返回 `PROMPT_PROTECTED_OVERFLOW` 并删去旧截尾逻辑（[`workers/codex.js:1389-1397, 1599-1605`](../workers/codex.js#L1389)）；专项 [`test/r10-select.js:56-62`](../test/r10-select.js#L56)。 |
| ③ R10-DGR P3-3：Flash / Kimi / 普通 Codex 三条拒发补零调用断言 | **成立** | Flash（[`test/r10-intent.js:1100-1111`](../test/r10-intent.js#L1100)）、Kimi 全库摘要（[`test/r10-intent.js:1159-1165`](../test/r10-intent.js#L1159)）、普通 Codex（[`test/r10-intent.js:1235-1247`](../test/r10-intent.js#L1235)）均断言 `PROMPT_PROTECTED_OVERFLOW` 且零调用。 |
| ③ R10-DGR P3-4：`readPlainTaskReport` 放宽 + 解析失败标「报告格式无法解析」+ 加用例 | **成立** | 支持代码围栏与尾随文本的括号配平解析（[`leader.js:801-826`](../leader.js#L801)），失败追加 `报告格式无法解析`（[`leader.js:854`](../leader.js#L854)）；专项覆盖围栏+尾随文字及坏 JSON 分支（[`test/r10-intent.js:1737-1738, 1790-1798`](../test/r10-intent.js#L1737)）。 |
| 开关隔离（新增放 `autonomyEventsV2` 内，①③ 除外） | **成立** | 开关默认关闭（[`project/run.js:2199`](../project/run.js#L2199)、[`leader.js:1109`](../leader.js#L1109)）；放开项数、自选校验、改计划与 `SKILL.md` §6 均受开关门控；① 与 ③ 两态均生效。 |
| 冻结文件未改、测试登记、进程内变异（≥4 条 + `-r ./test/_isolate-env.js`） | **成立** | 两个冻结文件 SHA-256 与基线一致；`test/r10-select.js` 开头隔离、有 `require.main` 入口打印计数，已登记 [`test/unit.js:1057`](../test/unit.js#L1057) 与 [`test/r9-isolation.js:10`](../test/r9-isolation.js#L10)；交付附 4 条 `-r ./test/_isolate-env.js` 进程内变异（已静态核对 4 条替换目标串在源码中均恰好匹配 1 次，无生产文件修改）。 |
| 交付范围、规则 7 文档格式与全量单测证据 | **不成立（见 P2-4、P2-5）** | 见下方 P2-4、P2-5。 |

---

## 三、指定测试实跑结果

本次按 R10-ER 要求仅直跑以下 4 条命令（各测试文件均自带 `_isolate-env.js` 隔离，未读 `.env`）：

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-select.js` | `9 passed, 0 failed` | `0` |
| `node test/r10-intent.js` | `16 passed, 0 failed` | `0` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` |

---

## 四、P0–P3 分级问题清单

### P0 / P1

无。

### P2

| 编号 | 位置 | 问题描述与影响 |
| --- | --- | --- |
| **P2-1** | `project/run.js:3635-3636, 3658-3660, 5020` | **偏离推荐首位不校验 `deviationReason`，且复核员漏检 `readyIds`**。`:3636` 传入 `deviationReason: task.deviationReason \|\| task.selectionReason`，导致偏离参考表首位但不写 `deviationReason` 时永远不会触发 `DEVIATION_REASON_REQUIRED`（且 `test/r10-select.js` 缺少架构⑥ E 要求的「偏离无理由拒」用例）。另外 `:3658-3660` 校验复核员时未传 `readyMemberIds: readyIds`，配合 `:5020` 仅在显式提供 `reviewer.model` 时查 `reviewerStatus.preference.accepted`，导致未就绪且未写 `model` 的复核员能通过起草与次轮校验（运行时仍会被 `runIndependentReview` 拦截）。 |
| **P2-2** | `project/run.js:1253-1269, 3630` | **多模型复核员获准后在运行时被静默过滤**。`checkAutonomySelections` 使用 `includeMultiModels: true` 放行如 `deepseek:deepseek-flash` 或非默认 `zhipu`/`codebuddy` 模型，但 `runIndependentReview` 的 `rawOrder` 为每家只硬编码一个默认模型，随后 `:1268` 又执行 `if (reviewerPreference?.providerId === c.id && reviewerPreference.model && c.model !== reviewerPreference.model) return false`，导致负责人合法选中的非默认复核模型在运行时直接被剔除。 |
| **P2-3** | `project/run.js:5858-5862, 5972-5995`、`project/member-dispatch.js:53, 70-72` | **轮内改计划 `amendAfterTaskFailure` 校验不完整且缺运行时用例**。① 在 `validateRoundPlan` 归一化之前直接把原始 `amendment.tasks` 交给 `revisePendingPlan` 跑 `allowsSelection`；② 从未调用 `checkAutonomySelections`，空 `selectionReason` 可直接通过；③ `planLimits.allowsSelection` 只放行 `role === 'writer'` + `projectWrite`，未覆盖卡内已批准的 `member` 角色非写任务；④ `revisePendingPlan` 将已失败的 `started` 任务算入 `acceptanceIds` 覆盖集合，撤回全部待办任务不会触发 `ACCEPTANCE_COVERAGE_LOST`。 |
| **P2-4** | `docs/handoff-r10-e.md:27, 30`、`tasks/BOARD.md:11, 35` | **全量 `npm test` 未产出全绿证据**。R10-E 在复跑 `npm test` 时自行屏蔽了 git，导致 3 条 R6 临时目录 git 夹具用例失败（`567 passed, 3 failed`），与规则 8 澄清「不要跳过或拦截这些用例，照常跑全量」不符，缺少全量全绿基线记录。 |
| **P2-5** | `leader.html`、`project/member-dispatch.js`、`skills/leader/SKILL.md`、`providers/kimi.js`、`test/r10-budget.js`、`docs/handoff-r10-e.md:1` | **超出「只改这些文件」清单且交付头缺规则 7 必填段**。按文件修改时间（`12:15–12:37`，晚于 R10-DGR 的 `12:09`）与源码核对，上述 5 个文件均不在 `tasks/BOARD.md` R10-E 的「只改这些文件」列中（其中 `leader.html` 按架构⑥ 明确归属 R10-G）；此外 `docs/handoff-r10-e.md` 开头直接写 `## 实现`，缺少规则 7 强制要求的「起因 / 改了什么」两段及逐文件改动清单。 |

### P3

| 编号 | 位置 | 问题描述 |
| --- | --- | --- |
| **P3-1** | `test/r10-select.js` | 架构⑥ E 部分验收场景未在 `test/r10-select.js` 做运行时覆盖：偏离无理由拒、非 `default` 写手/文本成员强度传递（`project/run.js:7087`）、项目运行态跨池/付费回退零调用、`amendAfterTaskFailure` 端到端链路，以及经 `createProjectManager` 宿主 `memberStores` 包装触发的 v1/v2 冲突。 |
| **P3-2** | `project/run.js:6015-6016`、`project/leader-budget.js:717` | 免费默认账本的 `acceptanceReserve.calls` 为 0，恢复轮实际需要 3 次调用（规划+执行+复核），但 `handleAutonomyIssues` 仅判断 `calls >= 2`。剩余恰好 2 次时会先发出 1 次规划调用再在 `previewProjectWork` 停下（仍不超预算，仅多消耗 1 次规划）。 |
| **P3-3** | `project/run.js:6115-6122, 6231` | 次轮若把子任务改派为未授权付费模型，在 `:6122` 先返回 `INELIGIBLE_SELECTION` 直接使运行失败，而非走到 `:6124` 弹出 `PLAN_DELTA_APPROVAL_REQUIRED` 差额卡（仍是零付费调用、失败关闭，仅交互与复核员不一致）。 |
| **P3-4** | `leader.js:2472-2474, 3257` | 普通计划免费默认账本分配 `tasks.length * 2 + 2` 次调用，但阶段 C 返工时 `callWorker` 仍按 `requiredReviewCalls: 2` 预检（此时首轮审查已做完，仅剩 1 次最终总结），若全部子任务都需要返工，最后一项返工会误报 `CALL_BUDGET_EXCEEDED`。 |
| **P3-5** | `docs/handoff-r10-e.md:17` | 交付诚实披露「一次直接运行入口隔离套件时漏加 Git 屏蔽随即中止，无法确认子进程是否已跑临时夹具 Git」——按规则 8 澄清，临时夹具 Git 本身不违规，记录备查。 |

## 验收建议

- 核心安全线（异厂复核、付费点头、改计划硬卡、v1/v2 双向隔离、R10-DGR 四条 P3、冻结文件保护）全部过关，4 条指定测试全绿。
- 建议 Muse 裁定：**P2-1 / P2-2 / P2-3**（小修）与 **P2-4**（无屏蔽复跑一次全量 `npm test` 取全绿基线）是否开一行短修复（R10-EF）收口，以及对 **P2-5**（越界改 `leader.html` 等 5 文件、补齐交付头）予以确认或追认。
