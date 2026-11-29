# R11-GF3 交接：卡面看得见、批得对、日期不掺假、null 不当缺省

## 起因

R11-GF2R 复核（`docs/review-r11-gf2.md`）把 GF2 交付放到真 Electron 双窗里点了一遍，查出的都是「宿主已经算对了，但老板看不到 / 批得到不该批的东西」这一类问题：

1. **P2（最高优先，最荒谬的一条）分工卡被整个藏起来**：新建项目第一次出分工卡时，负责人窗 `#plan-content` 仍是 `display:none`（父容器只在「计划草案/进行中计划」时才打开），实测 `#leader-rolesplit-card`、预算行、批准按钮的布局矩形全是 0 —— 老板根本点不到批准。成员窗父容器本来就会显示，问题只在负责人窗。另外一次合并发布成功之后 `pendingMergeCard` 没清，下一次出新分工卡时两窗标题仍是「合并发布确认卡」，把新卡的预算和批准按钮压在一个说错话的标题下面。
2. **P2 旧差额卡能批到新计划**：`approveDelta` 只比 `deltaId`/`revision` 和 `bindingEpoch`/`modeRevision`，从不比 `planId`/`planRevision`。计划 A 被计划 B 替换后，A 上那张「再给我 1 次调用、再写一个文件」的差额卡仍然能批，批下去直接推进 B 的修订号、记进 B 的 `approvedDelta` —— 老板以为在批 A 的尾巴，实际给 B 扩了权。
3. **P2 不存在的日期被当成真的**：`parseProcStartTime` 只做字段范围校验（day 1–31），然后直接 `Date.UTC(2026, 1, 31, …)` —— JS 会静默进位成 3 月 3 日，于是「2 月 31 日 10:15:42」变成一个有效启动时刻。ps 输出被污染/被伪造时，探活会拿一个假时刻去比对，可能把活锁判成「PID 被复用」而回收。
4. **P2 `tasks: null` 被当缺省**：`normalizeRoleSplitTasks` 开头 `tasks === undefined || tasks === null` 一起放行成空清单。渲染进程传 `tasks: null` 就能凭空出一张「0 任务」分工卡（上限按 0 任务算），把真正待批的卡顶掉。
5. **P3 变异表缺卡面这一格**：原有 M1–M12 全在宿主逻辑上，卡面「父容器不显示分工卡」这种一眼可见的回归没有任何守卫。

## 改了什么

只动本行允许的文件：`project/role-run.js`、`project/role-proc-time.js`、`main.js`（未改，roleSplit IPC 原样够用）、`index.html`、`leader.html`（只为分工卡显示）、`test/r11-role-run.js`、`test/integration.js`（只为分工卡用例）、`docs/handoff-r11-gf3.md`。`project/role-integration.js`、`project/role-admission.js`、`project/test-runner.js`、`project/run.js` 未改动。

### 1. 不存在的日期（要求 ③）— `project/role-proc-time.js`

- **根因**：`Date.UTC` 对越界的日/时/分/秒一律进位，不回验就等于接受「2 月 31 日」。
- **修法**：`parseProcStartTime` 先算 `epochMs = Date.UTC(...)`，再用 `new Date(epochMs)` 把年/月/日/时/分/秒**逐项反查**，任何一项与原文不等就 `return null`（不可信 → 探活转 `uncertain` → 保留锁交老板）。闰日（2028-02-29）是真日期，反查相等，照常解析。
- **回归测试**：`GF3 P2-1 不存在的日期（2 月 30/31、4 月 31、平年 2 月 29）解析成 null → 探活 uncertain 保留锁；真日期与闰日照常解析`（含真 `ps` 脚本吐 `Feb 31` 时 `defaultProbeLockOwner` 必须 `uncertain`）。

### 2. `tasks: null` 一律拒（要求 ④）— `project/role-run.js: normalizeRoleSplitTasks`

- **根因**：`undefined` 与 `null` 共用一个分支，`null` 悄悄变成空清单。
- **修法**：只有 `tasks === undefined`（字段省略）才回默认空清单；`tasks === null` 直接 `fail('INVALID_TASKS', 'tasks 显式传 null 不被当作缺省：请省略该字段或传数组。')`。空数组 `[]` 仍是合法的「零任务卡」，与被拒的 `null` 分开。
- **回归测试**：`GF3 P2-2 tasks 显式传 null 一律 INVALID_TASKS，只有省略字段才用默认空清单（旧卡不被顶掉）`（还断言被拒的提案不能顶掉当前 `pendingPlanCard`）。
- 集成侧：两窗 IPC 都走同一条控制器入口，`propose` 转发口不清洗 payload，`null` 会原样落到这里 → `error: INVALID_TASKS`（集成用例 6c 段之前的分工链已验过两窗同源）。

### 3. 旧差额卡批到新计划一律 `STALE_DELTA`（要求 ②）— `project/role-run.js`

- **根因**：`approveDelta` 的守卫只覆盖 `deltaId`/`revision`/`bindingEpoch`/`modeRevision`，计划被替换（`planId` 变、修订号归 1）后旧卡仍「对得上」。
- **修法**：
  - 新增 `markDeltaCardStale(reason, planId, planRevision)`：差额卡所属计划与传入的当前计划不一致时，给卡盖 `invalidated = { reason, currentPlanId, currentPlanRevision, invalidatedAt }`（**不删卡**，留审计痕迹）。
  - `proposePlan`（新提案顶掉旧待批计划）与 `approvePlan`（计划正式换人）两处都调它，reason 固定 `PLAN_REPLACED`。
  - `approveDelta` 新增硬守卫：`pendingDeltaCard.invalidated` 为真，或 `planId`/`planRevision` 与当前 `approvedPlanCard` 对不上 → `fail('STALE_DELTA', …)`，detail 带 `cardPlanId` / `cardPlanRevision` / `currentPlanId` / `currentPlanRevision` / `invalidatedReason`。这一条排在 `deltaId` 匹配之后、绑定校验之后，所以旧卡不会走到「推进修订号 + 记 `approvedDelta`」那一步。
  - 两窗卡面：失效差额卡不再给批准按钮（`pDelta && !pDelta.invalidated`），并在**任何**当前待批卡下都带一行 `已失效：分工计划已被替换（请按当前计划重新暂存差额卡）`，老板不会以为它还能点。
- **回归测试**：
  - 单测 `GF3 P2-3 旧差额卡批到新计划一律 STALE_DELTA：计划一换旧卡即失效，新计划账上不记旧扩权`（覆盖：换计划 → 卡带 `invalidated` → 新计划待批时批旧卡被拒 → 新计划批准后修订号仍是 1、`approvedDelta` 仍未定义 → 按当前计划重新暂存后可正常批准，修订号 2）。
  - 集成 `R11-G2` 6c 段：真 Electron 双窗里暂存差额卡 → 提案替换计划 → 两窗差额批准按钮 `display === 'none'`、meta 含「已失效」→ 负责人窗 IPC `roleSplitApproveDelta` 回 `STALE_DELTA` → `approvedPlanCard.approvedDelta` 仍为空。

### 4. 负责人窗分工卡不再被藏起来 / 标题按当前卡类型取（要求 ①）— `leader.html`、`index.html`

- **根因（父容器）**：`renderPlanPanel` 的 `#plan-content` 显示条件只看「计划草案 / 进行中计划 / 待确认独立方案」，分工卡是独立的一块，没有草案时父容器保持 `display:none`。
- **修法**：新增 `roleSplitPendingCards()`（返回 `{ rs, pPlan, pDelta, pMerge, any }`）与 `revealRoleSplitOnlyPanel()`：父容器 `display:none` 且存在任一待批分工卡时，把它打开成 `flex`（column，gap 12px），隐藏「尚未生成计划草案」空态、项目确认卡、进行中横幅、轮次、派发说明等不相干块，`#plan-title` 写「按项目分工待老板确认」。`renderPlanPanel` 的显示条件改成 `if (hasAutonomyCard || hasRoleSplitCard)`。
- **根因（标题）**：`approveMerge` 成功后 `pendingMergeCard` 没清，两窗渲染优先级又把合并卡排在最前，新分工卡就被「合并发布确认卡」的标题罩住。同时旧代码没有「按卡类型取标题」的稳定优先级。
- **修法**：
  - `approveMerge` 成功分支把卡结案：`lastPublishState` 增加 `mergeCardId` / `mergeCardVersion` / `planId`，并 `pendingMergeCard = null`。卡不再是待批卡，改用 `lastPublishState` 单独一行「上次合并发布：已发布 ｜ publishId ｜ 合并卡」呈现（判重复时写「重复请求（已存在，未重复写入）」）。
  - 两窗标题优先级统一为 **新分工卡 > 差额卡 > 合并卡**，文案分别是「R11 按项目分工确认卡（planId · rev N）」「R11 扩权差额确认卡（deltaId · rev N）」「R11 合并发布确认卡（mergeCardId · vN）」。
  - **顺手修掉的真 bug（同一条要求的直接后果）**：`pendingMergeCard` 一旦在 `await publishWithMergeReceipt(...)` 之后被置空，另一窗并发的同一个 `approveMerge` 回来再读 `pendingMergeCard.mergeCardId` 就抛 `TypeError: Cannot read properties of null`（集成里表现为 `MEMBER_OPERATION_FAILED`，两窗并发只发布一次那条断言直接红）。修法两步：① 进异步之前先 `const mergeCard = pendingMergeCard;`，后续回执/发布/留档全用这个局部引用；② 新增 `lastMergeCard` 结案记录，同一 `mergeCardId + mergeCardVersion` 的迟到请求直接幂等回放成功回执（`duplicate: true`，不再执行 `apply`），别的卡/别的版本照旧 `STALE_REVISION`；`invalidatePendingOnModeChange` 里一并清掉。
- **回归测试**：
  - 单测 `GF3 P2-4 合并卡发布即结案：卡不再算待批、同一张卡重放拿成功回执且只执行一次 apply，换新提案后标题不再沿用旧合并卡`。
  - 集成 `R11-G2` 6c 段（**真 Electron、真按钮**）：提案 → 两窗重渲染 → 负责人窗断言 `#plan-content` 的 `display !== 'none'`、布局高度 > 0、批准按钮宽高 > 0、按钮中心 `elementFromPoint` 命中 `leader-rolesplit-approve-btn`（不可见/被遮挡都过不去）→ **用真实可见按钮点批准**（先按几何坐标发 `sendInputEvent` 系统点击；合成输入在离屏窗口上不派发时，退回对「命中测试命中的那个元素」派发 click，绝不点 `display:none` 的按钮）→ 断言宿主 `approvedPlanCard.planId` 就是这张卡；成员窗同样跑一遍（`#member-collab-panel` 可见、按钮有尺寸、命中测试、真实点击批卡）；标题断言两窗都以「R11 按项目分工确认卡」开头、meta 含「上次合并发布」。

### 5. 变异守卫（要求 ⑤）— `test/r11-role-run.js`

新增四条变异，全部必须被抓：

| 变异 | 手段 | 被抓方式 |
| --- | --- | --- |
| **M13 父容器不显示分工卡** | 静态摘掉 `leader.html` 里 `hasRoleSplitCard` 分支与 `revealRoleSplitOnlyPanel()` 调用（两个变体） | `m13Probe` 判据返回 true；**Electron 侧独立计数**：集成 6c 段把 `#plan-content` 临时改成 `display:none`，同一条可见性判据 `real=true / mutated=false` |
| **M14 批差额不查 planId/修订号** | `if (…invalidated…` 前置 `false &&` 并补齐括号 | `m14Probe`：旧计划的差额卡批进新计划 → 返回 ok → 判为被攻破 |
| **M15 日期不回验** | 删掉 `parseProcStartTime` 的 `new Date(epochMs)` 逐项反查块 | `m15Probe`：`parseProcStartTime('Sat Feb 31 10:15:42 2026') !== null` |
| **M16 tasks:null 当缺省** | 把两行守卫合回 `tasks === undefined \|\| tasks === null` | `m16Probe`：`proposePlan({ tasks: null })` 返回 ok |

真实实现自检：`m13/m14/m15/m16` 对真实现全部返回 `false`（=没有被攻破），四个变异体全部 `true`（=用例确实抓得住）。

## 回归

- `node test/r11-role-run.js`：**28 passed, 0 failed**（原 24 + 新增 4）。
- `npm test`（`node test/unit.js`）：**782 passed, 0 failed**（GF2R 基线 778 + 4）。
- `env -u ELECTRON_RUN_AS_NODE npx electron test/integration.js`：**46 passed, 0 failed, 7 skipped**（与 GF2R 基线同数、同跳过项；R11-G2 用例新增 6c 段）。
- 未跑任何 git 命令；未拦截/未屏蔽任何测试；未改 `.env`。

## 遗留

- 成员窗「分工卡是唯一待办」的情形本来就能显示（父容器按项目群聊状态打开），本次只补了标题优先级与失效提示；若后续把项目群聊面板也做成条件渲染，`#member-collab-panel` 需要同样的 `revealRoleSplitOnlyPanel` 守卫（集成 6c 段已把「面板可见 + 按钮有尺寸 + 命中测试」写成断言，届时会直接红）。
