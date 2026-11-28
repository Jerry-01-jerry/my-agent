# R10-GFR · R10-GF 只读复核

> 复核对象：`R10-GF 修 R10-GR 的 P2-1 与 P3-1–P3-4`（Codex / GPT-6.2 Sol 写）
> 依赖状态：**R10-GF 初验通过（Muse 确认后处于待验收即可复核，报告开头注明）**。复核时 R10-GF 行为「待验收」，R10-GFR 行为「可做」。
> 复核方：智谱（GLM-5.4，WorkBuddy）。只读：未改任何源码、测试、脚本；未运行 git；未读 `.env`/凭证。

## 起因

R10-GR 复核 R10-G 时留下一个 P2（切模式后**已批**的付费起草卡仍可经 `draftingCardId` 复用）和四个 P3（免费讨论额度随切模式重置、调用失败也扣额度、普通运行中改负责人丢失、闲聊选付费负责人是死路）。R10-GF 声称五条全修。这类改动的风险点在于：存储层拦截是否覆盖了全部取回路径、有没有漏网路径能在切模式后花钱；「失败不扣额度」会不会反过来成为绕过付费记账的口子；闲聊路径会不会偷偷切到付费。本报告对照 R10-GF 行 ①–⑤ 与 `docs/handoff-r10-gf.md` 逐条判定，并重点回答任务板点名的三个问题。

## 改了什么

- 新增 `docs/review-r10-gfr.md`（本文件）：①–⑤ 逐条判定、三个重点问题的结论、P0–P3 分级问题、交付 SHA-256 核对、未复核事项。
- `tasks/BOARD.md` 中 R10-GFR 行状态由「可做」改为「待验收」（依赖格保留原文）。
- 未新增/修改任何源码、测试、脚本。探针与变异脚本放在系统临时目录（`/tmp/probe-r10gfr.js`、`/tmp/probe-r10gfr-mut.js`、`/tmp/r10gfr-mut-loop.sh`），不进仓库；探针只在临时目录建 space，用完删除。变异只改测试进程内载入的源码。

## 结论摘要

**R10-GF 五条全部成立，可以验收。** 没有 P0/P1/P2；新增 5 个 P3 和 2 条观察，均不涉及资金放大或越权执行。

| 级别 | 数量 | 摘要 |
| --- | --- | --- |
| P0 | 0 | — |
| P1 | 0 | — |
| P2 | 0 | — |
| P3 | 5 | ①切模式与实际发出调用之间有竞态窗口（1 次已批额度内调用，零执行）；②免费讨论上限变成「绑定代次终身 20 次」且无合法重置；③`discussionMaxCalls` 仍由渲染进程 payload 决定；④闲聊「出计划」选付费负责人仍是旧文案死路；⑤普通运行期间改负责人后应用退出，`pending` 永久挂起 |
| 观察 | 2 | 交付称「重启清零」实际不清零（优于声明）；`abortUnsent` 的付费守卫在 codex 路径与闲聊路径是单点 |

任务板点名的三个问题，一句话版：

1. **resolveApprovedDrafting 的全部调用点是否都拦住旧 modeRevision → 是。** 仓库内 6 个调用点全部传入当前版本，漏传时因 `undefined !== 数字` 也一律拒绝（默认关死）；存储层之后没有任何绕过它取账本的路径。唯一残留是「取回已通过 → 切模式 → 调用才发出」的竞态窗口（P3-1），派发时被存储层再次拦住。
2. **失败不扣额度能否被用来绕过付费记账 → 不能。** 释放条件限定为「非 v2 账本 + 起草用途 + 宿主定价为非付费」且由账本记录里的 `paid` 决定，调用方传不进来；付费调用两层守卫（`run.js` 与 `leader-budget.js`），进程内双重变异才会让回归变红。
3. **闲聊付费负责人是否绝不自动切付费 → 是。** 手选付费在调用前被拒并给明确提示；自动模式三条回退路径在开关开启时全部拒绝（`leader.js:1569`、`:1787`、`:3494` 的 `allowFallback:false`），探针付费调用数 0。

## 复核范围与方法

- 静态核对：`project/leader-budget.js`、`project/run.js`、`project/spaces.js`、`project/member-dispatch.js`、`leader.js`、`main.js`、`test/r10-group.js`、`docs/handoff-r10-gf.md`、`docs/review-r10-gr.md`。
- 只跑任务板指定四条，全部直跑并带隔离预载，均 exit 0：

```bash
node -r ./test/_isolate-env.js test/r10-group.js         # 11 passed, 0 failed
node -r ./test/_isolate-env.js test/r10-budget.js        # 17 passed, 0 failed
node -r ./test/_isolate-env.js test/r10-alternatives.js  # 12 passed, 0 failed
node -r ./test/_isolate-env.js test/r9-isolation.js      # 1 passed, 0 failed
```

`r10-group` 的 11 条 = R10-G 原 6 条 + R10-GF 新 5 条（①–⑤ 各一条，用例名与行内要求一一对应）。

- 重放交付第 4 节的 5 条进程内变异（M1–M5，逐字照交付脚本），全部只变红对应那一条、exit 1：M1→①、M2→②、M3→③、M4→④、M5→⑤。「先红后绿」与「≥4 条变异」属实。
- 探针（真实实现，未打桩替换宿主逻辑）：调用点全路径、切模式竞态、重启后额度、`discussionMaxCalls`、闲聊出计划、改负责人后崩溃、付费释放双重变异。

## ① P2-1：modeRevision 下沉到 resolveApprovedDrafting

**判定：成立。**

- 存储层：`project/leader-budget.js:823–841`。批准时记录版本（`:757` `getModeRevision()` → `:807` 写入 entry），取回时 `:836–838` 比对 `entry.modeRevision !== modeRevision → STALE_REVISION`（文案「协作模式已切换，旧模式的付费起草卡已失效」）。版本来源 `run.js:2688` 是 `memberDispatch.getModeState().modeRevision`，即群内 live 状态。
- 默认关死：调用方漏传 `modeRevision` 时比较的是 `数字 !== undefined`，恒为 `STALE_REVISION`，不会放行。
- 切模式入口 `run.js:10292–10303` 成功后同时清掉 `activePendingDraftingCardId`、`activeApprovedDraftingCardId`、`latestIndependentDraftId`、`pendingClarification`；`member-dispatch.js:118` 同模式重复切换不升版本、`:119` 异模式切换版本单调 +1，旧版本的卡不可能在版本回绕后复活。

全部调用点（仓库内 `resolveApprovedDrafting` 共 6 处调用 + 1 处定义，与交付「起草授权调用点」表一致）：

| # | 调用点 | 版本来源 | 结论 |
| --- | --- | --- | --- |
| 1 | `run.js:5022` `resolveCurrentActiveApprovedCard`（当前活跃已批卡，讨论 `:5080` 与起草 `:5340` 共用） | `:5016` live `curMode.modeRevision`，且 `:5017–5021` 先比对 entry 的版本/代次/期限，不符即清空活跃卡 | 传入，拦住 |
| 2 | `run.js:5070` 显式带卡讨论 | `:5068` `curModeRev` | 传入，拦住 |
| 3 | `run.js:5212` 显式带卡起草 | `:5211` 现读 `currentMode.modeRevision`（不是 `:5185` 那个可能为 `{modeRevision:0}` 的 `mode`） | 传入，拦住 |
| 4 | `run.js:6202` 确认独立候选 | `:6186` 解构的当前 `modeRevision`，且 `:6187` 已先比对独立草稿版本与调用方期望版本 | 传入，拦住 |
| 5 | `run.js:7154` 派发普通项目草稿 | `:7156` 现读 | 传入，拦住 |
| 6 | `leader.js:1176` 无项目绑定的普通派工 | 固定 `0`；普通派工没有协作模式，所用存储 `:1157–1170` 未配 `getModeRevision`，默认也是 `0` | 一致 |

绕过存储层直接取账本的可能：`pendingDraftingCards` 的 entry 里没有 `ledger`/`approvalRef` 可直接用（`run.js:4946–4958` 只存卡与版本，批准回执在 `:4999` 才写入，且只能经 `resolveCurrentActiveApprovedCard` 取到账本）；`draftingLedger`/`draftingApprovalRef` 两个 payload 字段在 `main.js:2224` 与 `FORBIDDEN_DRAFTING_CARD_FIELDS`（`:615`）被删，渲染进程带不进账本对象。

探针 `paths`（真实实现）：批卡（rev 0）→ 起草成功 → 切 `group` → 旧草稿派发 `STALE_REVISION` 且 `activeRun=false`；显式旧卡 ID / 旧回执讨论均 `STALE_REVISION`；不带卡讨论与起草均 `PAID_DRAFTING_UNAUTHORIZED` 并回新卡；独立模式下带当前版本卡起草 `MODE_FORBIDS_LEADER`、讨论放行。全程付费调用数停在 1（即切模式前那次合法起草）。

残留：P3-1（取回与发出之间的竞态窗口）。

## ② P3-1：免费讨论账本键只按 bindingEpoch

**判定：成立。**

- `run.js:5027–5038` `getOrCreateDiscussionLedger(bindingEpoch, maxCalls)`，内存键与账本文件名（`discuss-free-<epoch>`，`leader-budget.js:1012`）都只含绑定代次，不含模式版本；切模式、切回原模式沿用同一账本。回归「R10-GF ②」断言切模式后第 2 次 `CALL_BUDGET_EXCEEDED` 且实际调用数不变。
- 重启：交付称「免费讨论重启清零先记已知残留」，**实测不清零**——账本状态落盘在 `<dataDir>/spaces/<spaceId>/budgets/discuss-free-<epoch>.json`，重启后 `loadOrInitState`（`leader-budget.js:1018–1033`）原样读回。探针 `restart`：上限 1，用掉 1 次 → 关库重建 manager → 第 2 次仍 `CALL_BUDGET_EXCEEDED`，实际调用数不变。结果优于声明，但由此带出 P3-2、P3-3。
- 历史按模式分账的旧文件未迁移（交付已注明），旧文件不再被读取，影响只是磁盘残留。

## ③ P3-2：失败不扣额度

**判定：成立。**

- 释放只在账本锁内发生：`leader-budget.js:1508–1539`，条件 `:1522–1523`：`failedDiscussion && !recordV2 && rec.purpose === 'drafting' && rec.paid === false`。四个条件全部取自账本自己的记录或账本构造参数，调用方传不进 `paid`/`purpose`/`recordV2`。
- 付费调用必记账：`rec.paid === true` 时 `releaseFailedDiscussion` 为假，`:1524–1527` 返回 `SEND_STATE_AMBIGUOUS`，调用方随之走 `settle`，金额未知时按 `unknown` 记入次数并占住上界（`:1613`、`:1621–1623`）。v2 运行账本（`recordV2=true`）一律不释放。
- 调用点：`run.js:4637–4654`（codex）、`:4753–4779`（DeepSeek，外面多一层 `reservedBound?.paid === false`）、`leader.js:1733–1736`（闲聊）。三处都只在 `isDiscussion && !res.ok` 时尝试释放；成功调用照常 `settle` 计数。
- 预留前退出：负责人不可用时 `invokeProjectLeader` 在 `checkAvail` 之后、`reserve` 之前返回，没有预留也就不占额度（回归「R10-GF ③」第一步「解析失败」）。
- 回归「R10-GF ③」：免费三次失败后仍能成功且 `callsUsed=1`、再第 2 次 `CALL_BUDGET_EXCEEDED`；付费失败一次后第 2 次 `CALL_BUDGET_EXCEEDED`，付费调用数 1。
- 变异：交付 M3（关掉释放）变红。另做一条交付没列的变异——把 `leader-budget.js:1523` 的 `rec.paid === false` 改成 `true`：回归 ③ **仍绿**，因为 DeepSeek 路径外层 `run.js:4755` 的 `reservedBound?.paid === false` 独立挡住；两层同时改才变红（`'HTTP' !== 'CALL_BUDGET_EXCEEDED'`）。说明付费记账是双保险，见观察 2。

## ④ P3-3：普通运行中改负责人

**判定：成立。**

- 选择「普通运行收尾提升 pending」：`spaces.js:931–951` 同时监听 `project-run-end` 与 `run-end`，后者要求 `p.runId === ev.runId`，提升后同步运行时 `setSelectedLeaderProvider` 并 `commitIndexSync()`。
- `run-end` 的两个出口都覆盖：正常收尾 `leader.js:3101–3115`（finally），以及派发预检取消/拒绝 `leader.js:3331–3338`（`!launched` 时 finally）。`activePlanRun = null` 只有这两处，没有不发事件的出口。
- `setSpaceLeader` 普通运行中写 `pending{runId: plainActiveRun.runId, effectiveRound: null, nextRunOnly: true}`（`spaces.js:1335–1359`）；本次运行仍用拉起时选定的负责人，下一次才用新绑定。回归「R10-GF ④」断言运行中仍为 `auto`、结束后为 `deepseek`、重建 manager 后 `pending=null` 且仍为 `deepseek`。
- 该行为不受 `autonomyEventsV2` 门控，与 R10-G ⑥ 对 `space:setLeader` 的口径一致（回归 ④ 在开关关闭下跑通）。

残留：P3-5（应用在普通运行期间退出时 pending 挂起）。

## ⑤ P3-4：闲聊付费负责人的明确提示

**判定：成立（出计划路径未覆盖，见 P3-4）。**

- `leader.js:3458–3467`：讨论在调用前按宿主定价表 `estimateCallCostBound` 识别手选付费负责人，直接返回「闲聊不支持付费负责人，请换免费/订阅负责人或进项目群」；此时还没有预留、没有账本、零调用。
- 绝不自动切付费：`:3494` 调用时强制 `allowFallback:false`；即便回退条件成立，`:1787` 在开关开启时也返回 `PAID_MODEL_UNAUTHORIZED`；自动模式下 GPT CLI 不可用时 `:1569` 同样拒绝而非回退。
- 回归「R10-GF ⑤」：手选付费 → 明确文案；手选订阅 → 成功；改回自动且 CLI 不可用 → 失败且付费调用数 0。

## 任务板点名三问

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| resolveApprovedDrafting 全部调用点是否拦住旧 modeRevision | **是**（6/6，漏传默认拒） | `leader-budget.js:836–838`；`run.js:2688/5023/5073/5215/6202/7156`；`leader.js:1176`；探针 `paths` |
| 有没有漏网路径能切模式后花钱 | **没有能越权执行的路径**；有 1 次已批额度内调用的竞态窗口 | 探针 `toctou plan/discuss`；`run.js:7154–7158` 派发时二次拦截 |
| 失败不扣额度能否绕过付费记账 | **不能**（两层守卫） | `leader-budget.js:1522–1527`；`run.js:4755`；双重变异 |
| 闲聊付费负责人是否绝不自动切付费 | **是** | `leader.js:1569/1787/3464–3466/3494`；回归 ⑤ |

## 问题清单

### P3-1 · 取回授权与实际发出调用之间有切模式竞态窗口

**证据。** `run.js:5070`（讨论）与 `:5212`（起草）取回授权后，还要经过 `await computeQoderSandboxStatus`（`:5231`）、`invokeProjectLeader` 内的 `await checkAvail`（`:4558`、`:4681`）才到 `reserve → markIntended → 调用`。这段时间里 `setMemberMode` 可以插入，没有任何一处再核对版本。

**复现（探针 `toctou`，在 `checkAvail('deepseek')` 回调里切模式）。**

```json
{"res":{"ok":true},"switched":true,"paidCalls":1,"draftModeRevision":1,
 "dispatch":{"error":"STALE_REVISION","detail":"协作模式已切换，旧模式的付费起草卡已失效。"},
 "activeRunAfterDispatch":false}
{"res":{"ok":true},"switched":true,"paidCalls":1,
 "seqTail":["openai","deepseek","SWITCH:{\"ok\":true,\"mode\":\"group\",\"modeRevision\":1}","CALL"]}
```

切模式之后仍发出了 1 次付费调用；起草得到的草稿带上**新**版本号（`:5607` 事后读取），所以草稿层 `:6946` 的比对放行，最终靠 `:7154` 存储层比对拦下派发，零执行。对照组（不切模式）派发成功。

**影响。** 花费仍在已批卡的额度内，且结果无法执行；但「切模式后旧卡失效」在这条窄窗口内不是零调用。属隔离语义的边角，P3。

**建议。** 在 `reserve`（或 `markIntended`）之前紧挨着再核一次 `memberDispatch.getModeState().modeRevision`，不等则返回 `STALE_REVISION`；或切模式时取消在途 `activeDraft`。

### P3-2 · 免费讨论上限成了「绑定代次终身上限」，没有合法重置

**证据。** 账本文件 `discuss-free-<epoch>.json` 落盘且没有任何清理/轮换/`reconcileOnRestart` 调用（全仓 grep `discuss-free` 只有 `run.js:5032` 一处）。默认上限 20（`run.js:2253–2255`）。一个项目群只要绑定不变，免费讨论累计成功 20 次后就永久 `CALL_BUDGET_EXCEEDED`，切模式、重启都不恢复；只有换绑目录（代次变化）才会换新账本。进程崩溃时留在 `intended` 的预留也永久占位。

**影响。** 只影响免费/订阅额度，不产生费用；但 P3-1（GR）修完后上限从「可重置的软限」变成「不可恢复的硬限」，老板用完 20 次就没有任何入口再讨论。属可用性问题，P3。建议给一个合法的重置口径（按天/按会话窗口，或重启时对讨论账本调一次 `reconcileOnRestart` 后重开），由 Muse 定。

### P3-3 · `discussionMaxCalls` 仍由渲染进程 payload 决定

**证据。** `main.js:2218–2228` 的 `leader:message` 只删授权/金额类字段，不删 `discussionMaxCalls`；`run.js:5084–5087` 与 `leader.js:3479–3481` 直接采信 `payload.discussionMaxCalls`。内存账本映射为空时（首次、以及**每次重启后**）这个值决定新建卡片的 `maxCalls`，而磁盘上已用的次数照常计入。

**复现（探针 `maxcalls`，`defaultDiscussionMaxCalls=1`）。**

```json
{"rs":[{"ok":true,"maxCalls":50,"used":1},{"ok":true,"maxCalls":50,"used":2},
       {"ok":true,"maxCalls":50,"used":3},{"ok":true,"maxCalls":50,"used":4}],"calls":4}
```

**影响。** 仅免费/订阅额度（免费账本对付费模型一律 `PAID_MODEL_UNAUTHORIZED`，与上限无关），不是资金问题；但「上限由宿主定」这一原则在该字段上没守住。R10-G 遗留，非本行引入。建议 `main.js` 删该字段，上限只取宿主配置。

### P3-4 · 闲聊「出计划」选付费负责人仍是旧文案死路

**证据。** ⑤ 的明确提示只加在讨论路径（`leader.js:3464–3466`）。闲聊里点「出计划」走 `propose`：`:2075–2091` 无卡时建免费默认账本，付费模型在 `reserve` 被 `PAID_MODEL_UNAUTHORIZED`，经 `:1683` 映射成通用文案。

**复现（探针 `casualPlan`，闲聊群绑定 deepseek）。**

```json
{"discuss":{"error":"PAID_DRAFTING_UNAUTHORIZED","detail":"闲聊不支持付费负责人，请换免费/订阅负责人或进项目群"},
 "planViaOwnerMessage":{"error":"PAID_DRAFTING_UNAUTHORIZED","detail":"负责人（DeepSeek）生成计划失败：PAID_DRAFTING_UNAUTHORIZED（未经确认卡授权的付费模型禁止调用。）"},
 "planViaPropose":{同上},"paidCalls":0}
```

**影响。** 零付费调用、不自动切付费（核心要求成立）；只是老板在闲聊里「出计划」时仍看不到「请换免费/订阅负责人」的指引。建议把同一判断前移到闲聊 `propose` 入口。

### P3-5 · 普通运行期间改负责人后应用退出，`pending` 永久挂起

**证据。** `spaces.js:934` 的提升条件是 `p.runId === ev.runId`。应用在普通运行进行中退出/崩溃时，该 runId 对应的进程内运行随进程消失，不会再有 `run-end`；重启后新运行的 runId 不同，永远匹配不上。

**复现（探针 `orphan`：普通运行进行中改负责人 → 不结束运行直接重建 manager → 跑完一次新的普通运行）。**

```json
{"afterCrashMeta":{"providerId":"auto","pending":{"providerId":"deepseek","runId":"prun-…-2d02f64a","nextRunOnly":true}},
 "afterCrashRuntime":"auto","afterNextPlainRun":"auto",
 "pendingAfterNextPlainRun":{"providerId":"deepseek","runId":"prun-…-2d02f64a"}}
```

**影响。** 界面当时提示「已排定、下一轮生效」，实际既不生效也不清除，直到某次**项目**运行结束或老板再设一次。不涉及花钱。建议加载时发现 `pending.runId` 对应的运行在新进程里不存在，就直接提升（新进程没有任何在途运行，提升是安全的）。

### 观察 1 · 交付称「重启清零」与实际不符（实际更严）

`handoff-r10-gf.md` 第 29 行把「免费讨论重启清零」记为已知残留，实测因账本文件只含代次且落盘，重启不清零。对 P3-1 的修复目标是利好，但请 Muse 验收时知悉：实际语义是「每个绑定代次累计」，由此产生 P3-2。

### 观察 2 · 付费释放守卫在两条路径上是单点

`run.js:4639`（codex）与 `leader.js:1733`（闲聊）没有外层 `paid` 判断，只靠 `leader-budget.js:1523`。这两条路径当前只跑免费/订阅模型（codex-cli），所以不出问题；但单改 `leader-budget.js:1523` 回归 ③ 仍绿，说明没有用例单独钉住这一层。建议补一条直接对 `abortUnsent({failedDiscussion:true})` 的单元断言（`recordV2=false`、`paid=true`、`status='intended'` → `SEND_STATE_AMBIGUOUS`）。

## 交付 SHA-256 核对

| 文件 | 交付值 | 实算 | 结果 |
| --- | --- | --- | --- |
| `project/leader-budget.js` | `0849ae82…d5138b` | `0849ae8252c8af396c94cdd1e661529103acf2a961fece45027d6a9e5cd5138b` | 一致 |
| `project/run.js` | `c50d27cb…074b366` | `c50d27cb5f57cbfa7c5739334511ccdbf69589ea1c605fe29b097cfe5074b366` | 一致 |
| `project/spaces.js` | `41965eff…6965066` | `41965eff26ad1317361f0a9272e824de6f0fb45beba2c13bd0f61941b6965066` | 一致 |
| `leader.js` | `00bce132…e9be5b` | `00bce13283a5a0ea50b8e73064b527d904d041575e8e47815ef3720125e9be5b` | 一致 |
| `test/r10-group.js` | `09e7e4e4…455bfbb` | `09e7e4e245b7e4ec1f787a9a53c6d3f263f9e4f620239abeb0bbaf5a3455bfbb` | 一致 |
| `tasks/BOARD.md` | `d9ff0441…aba67` | `9418f82eb0efdbc2a793557df3285fa3d3cbec46af12b797ead184c3f57b0563` | **不一致** |
| 冻结件 `project/member-events.js` | `a3cac3a2…9d313a5` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 一致 |
| 冻结件 `project/autonomy-events.js` | `0fc82b0c…cb7eda` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 一致 |
| 冻结件 `scripts/sandbox/qoder-product.sb` | `c84c99ed…01b786` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 一致 |

`BOARD.md` 不一致属预期：交付写于 19:22，看板在 19:24 被 Muse 改过（开 R10-GFR 行并置「可做」），不是代码文件，不影响结论。五个代码/测试文件与三个冻结件逐字一致，冻结件未被触碰。

## 未复核事项

- `handoff-r10-gf.md` 自述的全量 `npm test` 608 passed 与集成 44 passed + 7 skipped，未复跑（任务板限定只跑四条）。
- 交付自述「读取任务行前误执行了一次只读 `git status --short`」无法从工作树核实，按交付自述记录。
- 真实 Electron 两窗下 `run-end` → `pending` 提升的端到端表现未验，只验了宿主逻辑（回归 ④ 与探针 `orphan`）。

## 建议

R10-GF 五条成立，可按「待验收」提交。五条 P3 都不影响资金与越权执行，建议合并成一行收口：P3-1（调用前再核版本）与 P3-4（出计划入口前移判断）各几行改动；P3-2 需 Muse 先定「免费讨论额度的合法重置口径」再动手；P3-3 与观察 2 是一次性小补丁。
