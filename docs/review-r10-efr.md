# R10-EFR · R10-EF 只读复核报告

> **依赖状态说明**：本复核开始时，依赖行 R10-EF 在 `tasks/BOARD.md` 中为 `待验收`（非 `完成`）。Muse 于 2026-11-28 15:24 确认「EF 已初验，待验收即可复核」并把 R10-EFR 依赖栏改为该说明，老板同日确认。本报告基于 EF 交付时点的文件（SHA-256 见下表，冻结文件与 `leader.html` 与 `docs/handoff-r10-ef.md` 逐字一致）。若 EF 之后再有改动，本报告结论需重核。

## 起因

R10-EF（GPT / Codex 编写）按 `docs/review-r10-er.md` 收口 P2-1（偏离理由可被选人理由代替、复核员漏检就绪）、P2-2（已获准的非默认复核模型在运行时被静默剔除）、P2-3（轮内改计划校验不完整、失败任务仍算验收覆盖）与 P3-1–P3-4（补运行时用例、恢复轮预检次数、次轮付费改派走差额卡、普通计划返工预检），交付见 [handoff-r10-ef.md](handoff-r10-ef.md)。本行按 `tasks/BOARD.md` R10-EFR 要求做异厂只读复核：逐条判定 7 项是否真修，重点查「偏离无理由是否真拒」「非默认复核模型放行后异厂与回包身份核验是否仍在」「轮内改计划能否绕过选人校验或验收覆盖」，并实跑指定 4 条测试。

## 改了什么

- 新增 `docs/review-r10-efr.md`（本报告）：逐条判定、三项重点核查、4 条指定测试实跑计数、变异位点静态核对、SHA-256 与 P0–P3 问题清单。
- 修改 `tasks/BOARD.md`：仅将 `R10-EFR` 行的状态格由 `可做` 改为 `待验收`。
- 未修改任何生产代码或测试文件；未运行任何 git 命令；未读取 `.env` 或任何凭证文件；未发起真实模型或余额调用。

## 总结论

- **P0 / P1 / P2：无。** P2-1、P2-2、P2-3 **成立**；P3-1、P3-2、P3-3、P3-4 **成立**。
- 三项重点全部守住：偏离无理由在起草、次轮、轮内三条路径都拒；非默认复核模型放行后，发送前厂商过滤、身份回包核验、账本与获准池门禁都按**获准模型**计算，没有放松；轮内改计划先归一化再过选人校验，失败/跳过/取消的任务不再充当验收覆盖，未找到绕过路径。
- 4 条指定测试全绿：`r10-select 20/0`、`r10-intent 16/0`、`r10-budget 17/0`、`r9-isolation 1/0`。
- 另记 5 条 P3（均为范围外既有行为、可观测性或测试覆盖缺口，不影响安全线），以及 3 项本次无法独立核对的事项（见第五节）。

**文件 SHA-256（本地实算）**

| 文件 | SHA-256 | 结论 |
| --- | --- | --- |
| `project/member-events.js`（冻结） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 与 ER / EF 交付一致，未改 |
| `project/autonomy-events.js`（冻结） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 与 ER / EF 交付一致，未改 |
| `leader.html`（本行不许动） | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` | 与 EF 交付一致，未改 |
| `project/run.js` | `052621fdd5973c4263046d720140fa8740545cdf5f33db307aabec56df917c13` | EF 交付未列改动文件散列，此处存档供后续复核比对 |
| `project/member-dispatch.js` | `6dc702c26a69c0bc3ff09b9379ffe614a37f83ba425a903225e34535475e4cbf` | 同上 |
| `project/leader-budget.js` | `7f46e329c56f6c4773ca454069bb5f40eed7283924ca3d8057ae06eac92c49a5` | 同上 |
| `leader.js` | `20c87043137e5b585088bfe0c81c0331d9432e1f99d9092e3de2abcfa35e8ed8` | 同上 |
| `test/r10-select.js` | `bc3d1cee337bd3981331c67c63ca65f7da61daf0e0fdf4c11b0bee31fd4d67b5` | 同上 |
| `test/r10-intent.js` | `694c5c00947440e6e876e7c23a4eb30241cec0353b28eaf05b67734ae476ecf7` | 同上 |
| `test/r10-budget.js` | `f7618d388c5f96e556f4dfddc1f250bc3872d5754a2f584a28020528a2530e53` | 同上 |

范围核对：以 `docs/review-r10-er.md` 的修改时间为界，之后变动的仓库文件只有 R10-EF「只改这些文件」列内的 8 个文件，外加 `tasks/BOARD.md`、`tasks/cost-ledger.md`、`logs/audit.jsonl`。未发现越界改动。

---

## 一、三项重点核查

### 重点 1：偏离无理由是否真拒

**判定：成立，三条入口都拒。**

- 交付校验不再回退：`checkAutonomySelections` 传入 `deviationReason: task.deviationReason`（[`project/run.js:3644-3646`](../project/run.js#L3644)），全仓生产代码已无 `deviationReason || selectionReason` 写法（仅剩复核员归一化处的 `rv.deviationReason || null`，[`project/run.js:905`](../project/run.js#L905)，是取值不是回退）。
- 判定本身在 `validateSelectionDeviation`：选中项不是参考表首位且 `deviationReason` 为空白即返回 `DEVIATION_REASON_REQUIRED`（[`project/leader-budget.js:2279-2287`](../project/leader-budget.js#L2279)）；`selectionReason` 为空单独返回 `SELECTION_REASON_REQUIRED`（[`project/leader-budget.js:2250-2252`](../project/leader-budget.js#L2250)）。
- 三条入口全部调用：
  - 起草：[`project/run.js:5022-5025`](../project/run.js#L5022)（`drafting: true`）。
  - 次轮规划：[`project/run.js:6146`](../project/run.js#L6146)（`revising: true`）。
  - 轮内改计划：[`project/run.js:5998`](../project/run.js#L5998)（`revising: true`）。
- 付费候选不能靠「待批准」绕过：`requiresPaidApproval` 只在未通过原因**仅有** `PAID_MODEL_UNAUTHORIZED` 时成立（[`project/leader-budget.js:2260-2261`](../project/leader-budget.js#L2260)），成立后仍继续过档位与偏离检查；且付费候选不在推荐表里，等于必然「偏离」，所以**付费改派必须同时写 `deviationReason`**。
- 复核员同样过偏离检查（[`project/run.js:3666-3672`](../project/run.js#L3666)），且 `allowPendingPaidApproval` 对复核员恒为 `false`（[`project/run.js:3646`](../project/run.js#L3646)）——付费复核员未经授权直接 `INELIGIBLE_SELECTION`。
- 就绪名单：v2 下起草与次轮的 `readyIds` 会按 `projectAvailabilityOf` 逐个探测 CLI 复核员（[`project/run.js:3605-3627`](../project/run.js#L3605)），复核员校验传 `readyMemberIds: readyIds`（[`project/run.js:3667-3670`](../project/run.js#L3667)）；`resolveReadyIds` 探测不到的一律不算就绪，失败关闭。

### 重点 2：非默认复核模型放行后，异厂与回包身份核验是否仍在

**判定：成立，核验全部改为按获准模型计算，没有放松。**

- 候选替换只换 `model` 字段（[`project/run.js:1263-1266`](../project/run.js#L1263)），仅在提供 `invokeReview`（即 v2 计划改动路径）且有 `reviewerPreference.model` 时生效；非 v2 路径行为不变。
- 之后的过滤全部基于替换后的 `c.model`：
  - 获准池：`approvedReviewers`（[`project/run.js:1267`](../project/run.js#L1267)）。
  - 厂商资格与写手同厂：`resolveModelVendorPolicy(c.model, …)`，`!reviewEligible` 或同厂即剔除（[`project/run.js:1268-1271`](../project/run.js#L1268)）——按模型而非按工具判厂商。
  - CodeBuddy / 智谱模型白名单与同厂判断（[`project/run.js:1272-1282`](../project/run.js#L1272)）。
- 发送参数：`model: cand.model` 写在 `...cand.extraOpts` 之后，覆盖默认模型（[`project/run.js:1462-1466`](../project/run.js#L1462)）——实际请求体用的是获准模型，不是默认模型。
- 回包身份核验：`observedActualModel !== cand.model` 即 `REVIEWER_IDENTITY_MISMATCH`，并按实际模型重算厂商与写手比对（[`project/run.js:1529-1540`](../project/run.js#L1529)）。
- 账本与获准池门禁在发送前：`invokeReview` 闭包先查 `reviewSelectionAllowed`，付费模型还必须正是本轮指定复核员，否则 `REVIEWER_OUTSIDE_APPROVED_POOL`、零调用（[`project/run.js:7685-7696`](../project/run.js#L7685)、[`project/run.js:5904-5910`](../project/run.js#L5904)）；实际发送走 `invokeRunMember` 先预留、记意图、finally 结算。
- 用例「已批准的非默认复核模型实际发送，身份不符仍拒收」（[`test/r10-select.js:309-330`](../test/r10-select.js#L309)）断言按 `deepseek-flash` / `medium` 发送，回包 `actualModel` 为默认模型时被拒收；用例「运行态复核失败后跨池及付费回退零调用」（[`test/r10-select.js:415-431`](../test/r10-select.js#L415)）断言指定复核员失败后 DeepSeek、Kimi、Qoder 均零调用。

### 重点 3：轮内改计划能否绕过选人校验或验收覆盖

**判定：成立，未找到绕过路径。**

`amendAfterTaskFailure`（[`project/run.js:5964-6023`](../project/run.js#L5964)）的顺序现在是：

1. 负责人输出先做字段形状检查，再用 `validateRoundPlan`（`autonomyEventsV2: true`）把「已开始任务 + 修订任务」整体归一化（[`project/run.js:5987-5995`](../project/run.js#L5987)）——`model`、`strength`、`selectionReason`、`deviationReason`、`writeScope` 都先规整再校验。
2. 对归一化后的待办任务调 `checkAutonomySelections(…, { revising: true })`（[`project/run.js:5996-5999`](../project/run.js#L5996)）：空 `selectionReason`、偏离无理由、未就绪、同厂等一律返回，整份修订丢弃，原计划照跑。
3. `revisePendingPlan` 配 `planLimits`（[`project/run.js:6000-6003`](../project/run.js#L6000)）：
   - 已开始任务不得被改写（[`project/member-dispatch.js:53-55`](../project/member-dispatch.js#L53)）。
   - 选人只许两类：与首轮计划完全相同的选人，或**卡内已批准**的选人；非写任务还要求能力在卡 `scopePolicy.capabilities` 内（[`project/run.js:5870-5878`](../project/run.js#L5870)）。卡外选人、卡外路径、新增验收 ID、调用数超额 → `PLAN_DELTA_APPROVAL_REQUIRED`（[`project/member-dispatch.js:56-68`](../project/member-dispatch.js#L56)）。
   - 验收覆盖：只有成功和仍可执行的任务承担覆盖，`failed` / `skipped` / `cancelled` 不算（[`project/member-dispatch.js:69-74`](../project/member-dispatch.js#L69)）；基准是修订前的完整任务表，所以「撤掉失败任务的验收项而不补」会被 `ACCEPTANCE_COVERAGE_LOST` 拦下。
4. 待批准付费选人、预算不足、花费增加，一律弹 `terminal: true` 的差额卡并取消运行（[`project/run.js:6004-6015`](../project/run.js#L6004)），不会自动切付费。
5. 执行的任务对象就是第 1–2 步归一化并解析后的对象（[`project/run.js:6016-6022`](../project/run.js#L6016)），不存在「校验一份、执行另一份」。

附带核对：每轮最多考虑一次修订（`roundRecord.amendmentConsidered`，[`project/run.js:5968`](../project/run.js#L5968)）、修订期间版本号变化即丢弃（[`project/run.js:5983`](../project/run.js#L5983)）、剩余调用不富余时不发起修订（[`project/run.js:5967`](../project/run.js#L5967)）。

---

## 二、逐条判定

| 项 | 判定 | 行号与证据 |
| --- | --- | --- |
| **P2-1** ① 偏离必须单独写 `deviationReason` | **成立** | [`project/run.js:3644-3646`](../project/run.js#L3644) 不再回退；[`project/leader-budget.js:2279-2287`](../project/leader-budget.js#L2279) 拒空；三条入口见重点 1。用例 [`test/r10-select.js:275-286`](../test/r10-select.js#L275)（只给选人理由 → `DEVIATION_REASON_REQUIRED`）。 |
| **P2-1** ② 复核员校验传 `readyMemberIds`，未就绪起草/次轮即拒 | **成立** | [`project/run.js:3667-3670`](../project/run.js#L3667)、就绪探测 [`project/run.js:3605-3627`](../project/run.js#L3605)。用例 [`test/r10-select.js:287-308`](../test/r10-select.js#L287)（起草与次轮均 `INELIGIBLE_SELECTION` 且 `reasons` 含 `NOT_READY`，复核发送数 0）。 |
| **P2-2** 已获准非默认复核模型按获准模型发送，异厂与回包核验不变 | **成立** | 见重点 2。用例 [`test/r10-select.js:309-330`](../test/r10-select.js#L309)。 |
| **P2-3** ① 先 `validateRoundPlan` 归一化再校验 | **成立** | [`project/run.js:5991-5995`](../project/run.js#L5991) → [`project/run.js:5998`](../project/run.js#L5998)。用例 [`test/r10-select.js:331-361`](../test/r10-select.js#L331)（字段带首尾空格、依赖已开始任务，归一化后按卡内文字成员执行）。 |
| **P2-3** ② 调 `checkAutonomySelections`，空 `selectionReason` 拒 | **成立** | [`project/run.js:5998-5999`](../project/run.js#L5998)、[`project/leader-budget.js:2250-2252`](../project/leader-budget.js#L2250)。用例 [`test/r10-select.js:362-379`](../test/r10-select.js#L362)（`reason` 分支）。 |
| **P2-3** ③ `allowsSelection` 覆盖卡内已批 `member` 非写任务 | **成立** | [`project/run.js:5870-5878`](../project/run.js#L5870)。用例同 [`test/r10-select.js:331-361`](../test/r10-select.js#L331)。 |
| **P2-3** ④ 已失败任务不计入验收覆盖 | **成立** | [`project/member-dispatch.js:69-74`](../project/member-dispatch.js#L69)。用例 [`test/r10-select.js:362-379`](../test/r10-select.js#L362)（`coverage` 分支：撤掉验收项 → 整份修订被弃，原任务照跑）。 |
| **P3-1** 补 5 类运行时用例 | **成立** | 偏离无理由拒 [`:275`](../test/r10-select.js#L275)；非默认强度传递 [`:432-449`](../test/r10-select.js#L432)；跨池/付费回退零调用 [`:415-431`](../test/r10-select.js#L415)；`amendAfterTaskFailure` 端到端 [`:331`](../test/r10-select.js#L331)、[`:362`](../test/r10-select.js#L362)；经 `createProjectManager` 宿主包装触发 v1/v2 冲突 [`:450-480`](../test/r10-select.js#L450)。文件开头加载隔离、有 `require.main` 入口、打印计数（[`test/r10-select.js:3, 554-564`](../test/r10-select.js#L554)），已登记 [`test/unit.js:1057`](../test/unit.js#L1057) 与 [`test/r9-isolation.js:10`](../test/r9-isolation.js#L10)。 |
| **P3-2** 恢复轮按 3 次调用预检 | **成立** | [`project/run.js:6041-6043`](../project/run.js#L6041)：`callsRemainingForWork >= 2 && callsRemainingTotal >= 3`，与 `previewWork` 的「工作调用 + 复核调用 ≤ 总余额」口径一致（[`project/leader-budget.js:1741-1742`](../project/leader-budget.js#L1741)、余额定义 [`project/leader-budget.js:933-935`](../project/leader-budget.js#L933)）。用例 [`test/r10-select.js:380-395`](../test/r10-select.js#L380)。 |
| **P3-3** 次轮改派未授权付费模型走差额卡 | **成立** | 待批准付费选人 → `PLAN_DELTA_APPROVAL_REQUIRED`（[`project/run.js:6155-6158`](../project/run.js#L6155)）→ 主循环弹 `terminal: true` 差额卡并取消（[`project/run.js:6266-6272`](../project/run.js#L6266)）。用例 [`test/r10-select.js:396-414`](../test/r10-select.js#L396)（零付费调用）。 |
| **P3-4** 普通计划返工阶段按剩余复核次数预检 | **成立** | [`leader.js:2472-2474`](../leader.js#L2472)：`run.phase === 'reworking' ? 1 : 2`；返工阶段只剩一次最终总结（返工入口 [`leader.js:2901`](../leader.js#L2901)，首轮审查 [`leader.js:2835-2841`](../leader.js#L2835)）。用例 [`test/r10-select.js:481-520`](../test/r10-select.js#L481)（两项全部返工，`final` 仍发出）。 |

其他行内要求：

| 要求 | 判定 | 说明 |
| --- | --- | --- |
| 新增行为放 `autonomyEventsV2` 开关内 | **成立** | 选人校验三条入口均在 `autonomyEventsV2`（或其下才存在的 `run.planChanges`）内：[`project/run.js:5022`](../project/run.js#L5022)、[`project/run.js:6139`](../project/run.js#L6139)、[`project/run.js:5965`](../project/run.js#L5965)；复核模型替换要求 `invokeReview`（[`project/run.js:1264`](../project/run.js#L1264)）；普通计划预检在 `autonomyEventsV2` 分支内（[`leader.js:2466`](../leader.js#L2466)）。`revisePendingPlan` 的覆盖修正只被 v2 路径调用。 |
| ≥4 条变异、带 `-r ./test/_isolate-env.js`、附完整命令与输出 | **成立（静态核对）** | 交付列 8 条，命令带 `-r ./test/_isolate-env.js`（[handoff:56](handoff-r10-ef.md)）。本地静态计数：8 个变异位点串在当前源码中**各恰好出现 1 次**（与脚本 `Expected exactly one mutation site` 一致）。脚本只替换传给 `Module.prototype._compile` 的源码字符串，不写生产文件。本次按行内要求未重跑变异。 |
| 全量 `npm test` 不屏蔽 git、全绿 | **未能独立核对** | 见第五节。 |
| 交付开头有「起因 / 改了什么」 | **成立** | [`docs/handoff-r10-ef.md:1-14`](handoff-r10-ef.md)。 |
| 冻结两文件不改；`leader.html` 不动 | **成立** | 散列见上表。 |
| 旧夹具改动限于就绪状态与选人理由、逐条列出 | **部分核对** | 交付列出 3 处；静态核对与描述一致，见第五节。 |

---

## 三、指定测试实跑结果

只直跑行内列的 4 条。前三个文件开头均有 `if (require.main === module) require('./_isolate-env')`；`r9-isolation.js` 本身是隔离验证器，子进程用临时目录的假 `.env` 探测并断言真实 `.env` 零读取。

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-select.js` | `20 passed, 0 failed` | `0` |
| `node test/r10-intent.js` | `16 passed, 0 failed` | `0` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` |

与 EF 交付自述一致（`r10-select` 9 → 20，新增 11 条 R10-EF 用例；`r10-intent` 16、`r10-budget` 17 与 ER 时点持平）。

---

## 四、P0–P3 分级问题清单

### P0 / P1 / P2

无。

### P3

| 编号 | 位置 | 问题描述 |
| --- | --- | --- |
| **P3-1** | [`project/run.js:6160-6164`](../project/run.js#L6160)、[`project/member-dispatch.js:72`](../project/member-dispatch.js#L72) | **次轮计划不检查验收覆盖（范围外既有行为）**。本行修的是轮内改计划；次轮 `planNextRound` 调 `revisePendingPlan` 时传 `tasks: []`，覆盖检查基准为空，等于不检查。次轮计划可以只覆盖部分未达成验收项而不出差额卡。不涉安全线（独立复核仍会报未达成，且不会自动通过），但与轮内路径不对称。建议并入后续行裁定。 |
| **P3-2** | [`project/run.js:5995-6003`](../project/run.js#L5995) | **轮内修订被程序驳回时无任何记录**。归一化失败、选人校验不过、覆盖丢失等分支都直接 `return null`，没有日志、事件或卡片；老板看不到负责人改过计划且被驳回，事后只能从证据库推断。建议至少写一条审计日志。 |
| **P3-3** | [`test/r10-select.js`](../test/r10-select.js) | **偏离无理由的运行时用例只覆盖起草路径**。次轮与轮内两条路径的「偏离无理由被拒」、以及「轮内改派到卡外免费模型 → 差额卡」没有运行时用例（本次静态核对代码路径成立）。变异 `deviation` 只打在起草用例上。 |
| **P3-4** | [`project/run.js:6147-6154`](../project/run.js#L6147) | **次轮校验的判断顺序冗余**：`:6147` 先放过 `INELIGIBLE_SELECTION`，`:6154` 又原样返回；中间只夹了一段复核员差额判断。结果仍是拒绝，但读起来像有意放行，建议合并成一处。 |
| **P3-5** | [`project/run.js:6035-6043`](../project/run.js#L6035) | **`callsRemainingTotal >= 3` 写死了恢复轮的最小形状**（1 规划 + 1 执行 + 1 复核）。若恢复轮计划有 2 个以上子任务，仍会先发出 1 次规划调用，再在派发预检处停出差额卡。不超预算，只多消耗 1 次规划调用，与 ER 的 P3-2 同性质、程度更轻。 |

## 五、本次无法独立核对的事项

1. **全量 `npm test`（交付称 `581 passed, 0 failed`）及「未屏蔽 git」**：行内只允许跑 4 条指定测试，全量未重跑。数字与 ER 时点 `567 passed, 3 failed` 加新增 11 条用例的算术吻合，但「全绿、未屏蔽」目前只有交付自述。
2. **`project/leader-budget.js` 的具体改动点**：不许运行 git，无基线可比对。EF 交付把该文件的改动归为 P2-1、P3-3；静态阅读可见相关逻辑在 `validateSelectionDeviation`（[`project/leader-budget.js:2237-2296`](../project/leader-budget.js#L2237)）且行为正确，ER 引用的行号（`:717`、`:1739`、`:2094`、`:2166-2170`）与当前文件一致。
3. **旧夹具「只改了就绪状态与选人理由、未删断言」**：无基线不能做差分。静态核对的 3 处与交付描述一致——`test/r10-intent.js:1378`（R10-DF ②：就绪列表为 `openai/kimi/zhipu`）、`test/r10-intent.js:1496`（R10-DF ③：`openai/zhipu`）、`test/r10-budget.js:137`（R10-CH 两轮计划夹具补 `deviationReason`）；三处所在用例的断言仍在。是否存在交付未列的第 4 处改动，本次无法排除。

## 验收建议

- 7 项全部成立，三项重点守住，指定 4 条测试全绿，冻结文件与 `leader.html` 未动，改动未越界。建议 Muse 验收通过。
- 验收时可要求补一项证据：无屏蔽的全量 `npm test` 完整输出（对应第五节第 1 点）。
- P3-1 建议并入后续规划行裁定是否开小修；P3-2、P3-3、P3-4 可顺手处理；P3-5 仅记录。
