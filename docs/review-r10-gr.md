# R10-GR · R10-G 只读复核

> 复核对象：`R10-G 群设置、讨论与两窗确认卡（桌面接线）`
> 依赖状态：**R10-G 初验通过（Muse 确认后处于待验收即可复核，报告开头注明）**。本报告按任务板依赖格口径执行：R10-G 行当前为「待验收」，可直接复核。
> 复核性质：只读。未改任何代码、测试、脚本与配置，未运行任何 git 命令，未读取 `.env`。

## 起因

R10-G 声称把架构文档 ⑥ G 行的「群设置、讨论与两窗确认卡」接到桌面端，并顺手收掉挂在 G 上的四笔旧账（R10-DR P2-3、R10-BR P3-1、R10-E 越界改的 `leader.html` 卡片/折叠、R10-FFR P3-2/P3-4）。这类改动的风险集中在三处：金额与授权是否真的只在宿主侧生成、模式与群切换后旧卡是否真的零执行、以及一个默认关闭的 `autonomyEventsV2` 开关是否把既有产品路径也一起改了。本次复核只读对照 R10-G 行 ①–⑥ 与 `docs/handoff-r10-g.md`，逐条给成立/不成立与行号证据，并重点回答任务板点名的六个问题。

## 改了什么

- 新增 `docs/review-r10-gr.md`：①–⑥ 逐条判定、六个重点问题的结论、P0–P3 分级问题（含复现步骤与修复建议）、交付 SHA-256 核对表、未复核事项声明。
- `tasks/BOARD.md` 中 R10-GR 行状态由「可做」改为「待验收」（依赖格保留原文）。
- 未新增/修改任何源码、测试或脚本；复现用的两个探针脚本放在系统临时目录（`/tmp/probe-r10gr.js`、`/tmp/probe-r10gr2.js`），不进入仓库，跑完即删临时数据目录。

## 结论摘要

**R10-G 六条要求全部成立，可以验收。** 但「切模式后旧卡失效」在使用侧留了一个 P2 缺口，另有 4 个 P3 与 2 条观察。无 P0、无 P1。

| 级别 | 数量 | 摘要 |
| --- | --- | --- |
| P0 | 0 | — |
| P1 | 0 | — |
| P2 | 1 | 切模式后**已批**的付费起草卡仍可经 `draftingCardId` 复用，实际产生一次付费负责人调用（`project/run.js:5048–5061`、`:5294–5307`） |
| P3 | 4 | 免费讨论额度随切模式/重启重置；调用失败也扣额度；普通（非项目）运行中改负责人会静默丢失；闲聊空间选付费负责人讨论为死路 |
| 观察 | 2 | `leader:getState` 的 `collaborationMode` 取 meta 镜像而非 live；主窗不渲染待批起草卡 |

任务板点名的六个问题，结论一句话版：

1. **渲染进程能否经 IPC 伪造金额/授权/批准 → 不能。** 金额、授权、批准全部宿主侧生成或校验，payload 只接受卡 ID 与决定。
2. **切群/切模式后旧卡与迟到批准是否零执行 → 批准链路是；使用链路有一个例外（P2-1）。**
3. **A 群换人是否影响 B 群、重启后是否保持 → 不影响，且保持。**
4. **讨论是否逐次进账本 → 是**（每次预留即记账），但额度上限可被切模式/重启重置（P3-1）。
5. **开关关着时产品行为是否与 R10-FF 一致 → 一致**，唯一差异是负责人绑定写入端点改用 `space:setLeader`，属本行 ① 的有意改动。
6. **`leader.html` 复查结论是否属实 → 6 条逐条属实。**

## 复核范围与方法

- 只读静态核对：`project/spaces.js`、`project/run.js`、`project/leader-budget.js`、`project/member-dispatch.js`、`leader.js`、`main.js`、`preload.js`、`leader-preload.js`、`index.html`、`leader.html`、`test/r10-group.js`、`docs/handoff-r10-g.md`。
- 只跑任务板指定的四条测试，全部直跑并带隔离预载：

```bash
node -r ./test/_isolate-env.js test/r10-group.js      # 6 passed, 0 failed
node -r ./test/_isolate-env.js test/r10-alternatives.js  # 12 passed, 0 failed
node -r ./test/_isolate-env.js test/r10-select.js     # 24 passed, 0 failed
node -r ./test/_isolate-env.js test/r9-isolation.js   # 1 passed, 0 failed
```

四条均 exit 0。`test/r10-group.js` 的六个用例名与 R10-G 行 ①–⑥ 一一对应（① 每群负责人绑定 / ①② 手选负责人不可用不回退 / ③ 讨论默认讨论+显式出计划+逐次扣费+定格 C 不反问 / ④⑤ IPC 安全边界 / ⑤ 旧账收口 / ⑥ 默认按群开关关闭）。

- 两个探针用于验证自动化用例没覆盖到的边角（探针只在临时目录建 space，跑完删除；`handleOwnerMessage`、`setMemberMode`、`createPendingDraftingCard`、`decidePendingDraftingCard` 均为真实实现，未打桩替换）：

```bash
node -r ./test/_isolate-env.js /tmp/probe-r10gr.js    # 切模式后旧已批卡复用
node -r ./test/_isolate-env.js /tmp/probe-r10gr2.js   # 切模式后免费讨论额度重置
```

## ① 每群负责人绑定：A 群换人 B 群不变，跨轮与重启生效

**判定：成立。**

- 绑定存在群级元数据里，与 `selectedLeaderProvider` 解耦：`project/spaces.js:388–389` 默认 `leaderBinding('auto')` + `collaborationMode('auto')`，`:599–600` 从旧 `state.leader.selectedLeaderProvider` 单点迁移，`:751–753` 经 `getSpaceMeta` 暴露 `autonomyEventsV2`。群与群之间互不读写对方 meta，`setSpaceLeader` 只写 `meta.leaderBinding`（`project/spaces.js:1227–1385`）。
- 写入口校验齐备：`SPACE_NOT_FOUND` / `SPACE_ARCHIVED` / `INVALID_LEADER_PROVIDER`（必须 `auto` 或 `providerOrder` 内）/ `expectedRevision !== settingsRevision → STALE_REVISION`（`project/spaces.js:1229–1240`）。
- 生效分三种情形，都在代码里：运行中且 v2 开 → `projectManager.scheduleRoundLeader`（取 `effectiveRound`，`NO_NEXT_ROUND` 时降级写 `pending.nextRunOnly`，`project/spaces.js:1250–1300`）；项目运行中但 v2 关 → 写 `pending{effectiveRound: activeRun.round+1, nextRunOnly:true}`（`:1301–1334`）；空闲 → 直写并用 `setSelectedLeaderProvider` 同步运行时、`persistSpaceStateSync` 落盘（`:1361–1385`）。
- 跨轮落地：`project-run-end` 时把 `pending` 提升为正式绑定并同步运行时（`project/spaces.js:929–953`）；v2 日志有 `leader.bindingScheduled` 与 `leader.bindingActivated`。
- 重启保持：绑定在 `spacesMeta` 持久化，`project/spaces.js:874–905` 把 `initialLeaderBinding` 注入 leader 运行时，`leader.js:996–1000` 用它初始化 `selectedLeaderProvider`。`test/r10-group.js:285–449` 用同一 `userDataDir` 重建 manager 断言 B 群仍 `auto`、A 群仍 `deepseek`。
- 读取侧不会被渲染进程带偏：`resolveEffectiveProjectLeader(payloadProviderId)` 先看 payload 非 `auto`，再看群绑定，都没有就返回 `null`（`project/run.js:4799–4812`），不借用其它厂商。
- 例外见 P3-3（普通运行中写下的 `pending` 永不提升）。

## ② 协作模式选择器：手选优先、按群记忆、切换后旧卡失效

**判定：成立（旧卡失效在「批准」链路上完整，在「已批卡复用」这条使用链路上有 P2 缺口）。**

- 选择器在输入框旁、按群记忆：UI 侧 `leader.html:2882` 取 `projectState.collaborationMode.mode || leaderMemberView.mode || 'auto'`，`:2979–2980` 用 live `modeRevision`；`index.html:3520–3526`、`:3561–3567` 传 `modeRevision`。IPC `projectMember:setMode` 强制 `Number.isSafeInteger(modeRevision) && >= 0`（`main.js:1012–1038`），缺省即 `STALE_REVISION`，真正的版本比对在 `project/member-dispatch.js:117`（`if (modeRevision !== current.modeRevision) return reject('STALE_REVISION')`）。
- 按群记忆：模式写 member 事件库（`project/run.js:3113–3121` 的 `mode.changed` + `project/member-dispatch.js`），`spaces.js:903` 的 `onCollaborationModeChanged` 只做 meta 镜像；`test/r10-group.js:451–549` 断言 A 群切 `independent`/`group` 后 B 群仍 `auto`，且重启后仍保持。
- 手选优先于负责人：`project/run.js:4799–4812` 的 payload 优先；`test/r10-group.js:451–549` 断言手选 `openai` 不可用时讨论直接失败且 `dsCalls === 0`，不回退到群绑定 `deepseek`。
- 旧卡失效（批准侧）：`project/run.js:4964` `entry.modeRevision !== curMode.modeRevision → STALE_REVISION`（detail「协作模式已切换，旧模式的付费起草卡已失效」）；`getState` 按 `modeRevision` + `bindingEpoch` 过滤 `independentDraft` / `pendingDraftingCard` / `pendingClarification`（`:4347–4440`），UI 因此看不到旧卡；独立卡 `confirmIndependentCandidates` 校验 `mode === 'independent' && modeRevision` 一致（`:6134–6162`）；普通草稿派发校验 `draft.modeRevision`/`expectedModeRevision`（`:6913–6925`）。`test/r10-group.js:451–549` 覆盖三种旧卡（独立卡、待批起草卡、普通草稿）切换后全部 `STALE_REVISION`。
- 缺口：**已经批过的**起草卡在切模式后仍可被 `draftingCardId` 复用 → P2-1。

## ③ 讨论模式：默认讨论、显式出计划、逐次扣费、定格 C 不反问

**判定：成立。**

- 默认讨论：`handleOwnerMessage` 把 `action` 规整为 `plan`/`discuss`，非 `plan` 一律走讨论（`project/run.js:5027–5031`）；`action === 'plan'` 才转 `proposeProject`。UI 侧 `leader.html:2457–2498` 的 `submitOwnerMessage(action)` 发 `action:'plan'|'discuss'`，`:2844` 的按钮在 v2 开时走 `submitOwnerMessage('plan')`，`:2852–2860` 的 Enter 走 `submitOwnerMessage('discuss')`。
- 逐次进账本：讨论前必取账本——显式卡 → `resolveApprovedDrafting`；当前活跃已批卡 → `resolveCurrentActiveApprovedCard`（每次重验 epoch+modeRevision+deadline，`:4996–5007`）；否则 `getOrCreateDiscussionLedger`（`:5010–5021`）用 `buildFreeDefaultLedger` 建 0 费用卡（`project/leader-budget.js:687–730`），随后 `invokeProjectLeader({budgetLedger: ledger, budgetPurpose:'drafting'})` 在 `project/run.js:1811–1843` 走 `reserve → markIntended → settle`。`test/r10-group.js:551–641` 用 `defaultDiscussionMaxCalls = 2` 断言 `callsUsed` 1→2、第三次 `CALL_BUDGET_EXCEEDED` 且 `cliCount` 仍为 2。
- 未批卡不偷跑付费模型：切到 `deepseek` 后未批卡讨论返回 `PAID_DRAFTING_UNAUTHORIZED` 并回卡，且 `dsCount === 0`；批卡后 `dsCount === 1`、`callsUsed === 1`（同上用例）。
- 定格 C 不反问：`projectMember:answer` 返回 `MEMBER_QUESTIONS_UNAVAILABLE`（`main.js:599` 文案 + 用例断言），讨论不触发成员反问。
- 额度语义见 P3-1、P3-2。

## ④ 两窗确认卡：费用、理由、来源、折叠、提示、澄清推荐、独立确认、点卡入口、迟到批准

**判定：成立。**

- N 倍费用：主窗 `index.html:3208–3250` 渲染「共 N 份独立实现」、费用提示、单份基准、对照复核、合计，每候选带 `calls`/`quotaSource`/`selectionReason`；负责人窗 `leader.html:1189–1205` 渲染 `singleBaseline`/`totalEstimate`/`费用提示：${multiplierNotice || 同规格约 N 倍额度}`。两窗都有。
- 选人理由与额度来源：`leader.html:1550–1552`（复核员 pill）、`:1577`（任务卡）用 `[providerId, model, strength, quotaSource].filter(Boolean)` + `selectionReason`/`deviationReason` 门控渲染；`index.html:3252–3320` 统一确认卡同样渲染。宿主侧 `selectionReason`/`quotaSource` 由宿主计算（`project/run.js:4830–4938`），不由渲染进程传入。
- `collapsibleDetails` 折叠说明与 `projectNotesNotice`：`leader.html:1205`、`:1593` 用 `formatCollapsibleDetailsText`；`:1565–1567`、`:1199–1201` 渲染 `projectNotesNotice`；`index.html` 同样渲染 `memberConfirmNotes` 与折叠明细；`collapsibleDetails.defaultCollapsed === true` 由 `test/r10-group.js:788–908` 断言。
- 方向题 1–3 题带推荐：`index.html:3190–3200` 与 `leader.html:1163` 都渲染 `opt.recommended ? '（推荐）'`，`leader.html:308` 提供「跳过，按推荐项继续」；澄清持久化走既有 `pendingClarification`（按 `modeRevision`+`bindingEpoch` 过滤）。
- 独立模式选唯一候选按钮：`index.html:3509` 传 `expectedModeRevision`，宿主侧 `selectIndependentCandidate` 校验（`project/run.js:5452` 等处）。
- 付费起草卡的老板点卡入口 + IPC 只传卡 ID 与决定：`leader.html:2506–2520` 调 `window.leaderApi.decideDraftingCard({cardId, decision, expectedModeRevision, requestId})`；`main.js:1203–1242` 先 sender 校验、再 `FORBIDDEN_DRAFTING_CARD_FIELDS` 拦字段（`:615–620` 列 `card/paidGrants/budget/maxSpend/maxCalls/amount/unit/draftingAuth/approvedDraftingCard/draftingLedger/draftingReceipt/ownerWho/actor/host`）、再 `validateScope`、再 cardId/decision 校验，最后只把 `cardId/decision/expectedModeRevision/requestId` 交给宿主 `decidePendingDraftingCard`。`test/r10-group.js:643–786` 逐条注入 `paidGrants`/`amount`/`budget`/`card`/`actor`，全部 `FORBIDDEN_PAYLOAD_FIELD`。
- 金额一律宿主侧取：`createPendingDraftingCard` 宿主冻结卡并生成 `paidGrants`、`quotaSource`、`selectionReason`、30 分钟 `deadline`（`project/run.js:4830–4938`），对外只回 `sanitizeDraftingCardPublic` 的白名单字段（`:4815–4830`）；`leader:message` 另删 `draftingAuth/paidGrants/approvedDraftingCard/draftingLedger/draftingReceipt/actor/ownerWho`（`main.js:2228–2245`）。
- 切群后迟到的批准无效：切到 B 群后对 A 群的 `confirmIndependent` / `decideDraftingCard` / `selectCandidate` 全部 `STALE_CONTEXT` 且 `executed === 0`；`answerClarification` 同群切换亦 `STALE_CONTEXT`，伪造的 `ownerWho={id:'evil-spoof',role:'member'}` 被忽略（`test/r10-group.js:643–786`）。切回 A 群后用当前 `modeRevision` 新建卡可正常批准，反证不是「一律拒绝」。

## ⑤ 旧账：R10-DR P2-3、R10-BR P3-1、R10-E leader.html 复查、R10-FFR P3-2/P3-4

**判定：成立。**

- R10-DR P2-3 三项：① `projectNotesNotice` 已渲染（`leader.html:1565–1567`、`:1199–1201`、`index.html` 成员确认卡）；② `memberProposal` 提前返回仍带 `projectNotesTruncated`/`projectNotesNotice`/`collapsibleDetails.defaultCollapsed`（`test/r10-group.js:788–908` 断言）；③ Enter/按钮不再直连 `leader:propose`，v2 开时改走 `submitOwnerMessage` → `handleOwnerMessage`（`leader.html:2457–2498`、`:2844`、`:2852–2860`）。v2 关时仍走 `submitPropose` 是有意门控（`leader:propose` 与 `proposeProject` 语义不同），不构成漏改。
- R10-BR P3-1：`projectMember:readView` 把读取包在 try 里，失败码经 `ALLOWED_READVIEW_ERROR_CODES` 收敛为 `MEMBER_STORE_FAILED`，异常文本不外泄（`main.js:1119–1130`）。`test/r10-group.js:788–908` 用带 `INTERNAL_SECRET_PATH` 的 `LOG_CORRUPT` 抛出，断言 IPC 只回 `error: 'LOG_CORRUPT'` 且序列化结果不含密文。
- R10-E `leader.html` 六条复查结论：逐条读码核对，**全部属实**（见下节表格）。
- R10-FFR P3-2：`proposeIndependentCandidates` 对 `allowedPaths` 用 `isInvalidWriteScopePath` 同规则拒绝，空数组、`''`、`/etc/passwd`、`../secret`、`src\a.js` 全部 `INVALID_WRITE_SCOPE`（`project/run.js:6031–6036`；Qoder 派工路径在 `:875` 同规则）。用例 `test/r10-group.js:788–908` 覆盖五组非法值。
- R10-FFR P3-4：`mapGateAddedDependencies` 只保留 `p.from === null && p.to !== null`（`project/run.js:713–725`），原先不可达的 `kind:'added'` 更新包分支已删。用例断言更新包被排除。

## ⑥ 开关：默认关、任何群不许打开、关着时行为不变

**判定：成立。**

- 默认关且无用户入口：`main.js:1455–1457` 的 `isSpaceAutonomyV2Enabled` 为 `Boolean(IS_TEST_MODE && typeof global.__TEST_SPACE_AUTONOMY_V2__ === 'function' ? global.__TEST_SPACE_AUTONOMY_V2__(spaceId) : false)`，`IS_TEST_MODE` 来自 `process.env.MY_AGENT_TEST_MODE === '1' || global.__TEST_MODE__`（`main.js:54`），生产环境没有任何 UI/配置项能把某个群打开。`test/r10-group.js:910–937` 另静态断言 `main.js` 源码不含 `autonomyEventsV2: true` 默认值。
- 关着时新流程全拒：`proposeIndependentCandidates` → `AUTONOMY_DISABLED`（`project/run.js:5970–5977`）、`createPendingDraftingCard`/`decidePendingDraftingCard`/讨论账本分支全在 `autonomyEventsV2` 内（`:5003–5060`）；`leader.js:3430–3490` 的闲聊讨论在 v2 关时 `AUTONOMY_DISABLED`。
- 关着时 UI 回落旧路径：`leader.html:2457` 首行即 `if (!autonomyEventsV2 || typeof window.leaderApi.sendMessage !== 'function') return submitPropose();`；按钮与 Enter 同样回落。独立卡/确认卡只在有数据时渲染，v2 关时不会产生数据。
- 唯一行为差异：负责人绑定的写入端点由旧 `updateDraft`/`scheduleLeader` 改为 `space:setLeader`（`main.js:1943–1958`），运行中写入 `pending` 并在 `project-run-end` 提升。这是本行 ① 的实现方式，且 `space:setLeader` 不按 v2 门控——属有意改动，不是开关泄漏。R10-FFR P3-1（Qoder 敏感卡期限不论开关均强制）与 R10-G 无关，保持原状。

## 任务板点名六问

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| 渲染进程能否经 IPC 伪造金额/授权/批准 | **不能** | `main.js:615–620`、`:1203–1242`、`:1243–1335`、`:2228–2245`；宿主侧 `project/run.js:4830–4938`；`test/r10-group.js:643–786` |
| 切群后旧卡/迟到批准零执行 | **是** | `STALE_CONTEXT`（`main.js` `validateScope` + `selectionRevision`）；`test/r10-group.js:643–786` 断言 `executed === 0` |
| 切模式后旧卡/迟到批准零执行 | **批准是，复用不是（P2-1）** | `project/run.js:4964` 拦批准；`:5048–5061`、`:5294–5307` 未拦复用 |
| A 群换人是否影响 B 群、重启后是否保持 | **不影响、保持** | `project/spaces.js:1227–1385`、`:874–905`；`leader.js:996–1000`；`test/r10-group.js:285–449` |
| 讨论是否逐次进账本 | **是**（额度上限可重置，P3-1） | `project/run.js:1811–1843`、`:5010–5021`；`test/r10-group.js:551–641` |
| 关着时行为是否与 R10-FF 一致 | **一致**（绑定端点变更属 ① 有意改动） | `main.js:54`、`:1455–1457`；`leader.html:2457`；`project/run.js:5970–5977` |

## 问题清单

### P2-1 · 切模式后「已批」付费起草卡仍可复用，产生一次付费调用

**证据。** `project/run.js:5048–5061`（讨论）与 `:5294–5307`（起草）在 `payload.draftingApprovalRef || payload.draftingCardId` 存在时，直接 `approvalStore.resolveApprovedDrafting({approvalRef, cardId})` 取账本；该函数只校验 `bindingEpoch`、`deadline`、审批事件与 `scope.spaceId`/`cardRef.sha256`/`approvalRef.sha256`（`project/leader-budget.js:820–860`），**不校验 `modeRevision`**。同文件 `:5051` 已经把 `curModeRev` 算出来了，但只用于 `getOrCreateDiscussionLedger`，没用于显式卡分支。对照 `:4964` 的 `STALE_REVISION`「旧模式的付费起草卡已失效」，两处语义不一致。

**复现（探针，真实实现，未打桩替换宿主逻辑）。**

```bash
node -r ./test/_isolate-env.js /tmp/probe-r10gr.js
```

```json
{ "bind": true,
  "mode1": { "ok": true, "mode": "independent", "modeRevision": 1 },
  "cardOk": true,
  "approve": { "ok": true },
  "cardId": "draftcard-1-04c071",
  "mode2": { "ok": true, "mode": "group", "modeRevision": 2 },
  "modeState": { "mode": "group", "modeRevision": 2 },
  "reuseAfterModeSwitch": { "ok": true, "dsCallsDelta": 1 },
  "noCard": { "ok": false, "error": "PAID_DRAFTING_UNAUTHORIZED" } }
```

切到 `group`（`modeRevision 2`）后用 `modeRevision 1` 时期批下的卡调 `handleOwnerMessage({action:'discuss', providerId:'deepseek', draftingCardId})`，仍成功并实际触发 1 次 deepseek 调用；不带卡则被 `PAID_DRAFTING_UNAUTHORIZED` 拦住。渲染进程正好可以通过 `leader:message` 带 `draftingCardId`（`main.js:2228–2245` 有意保留该字段），所以这条路径是可达的。

**影响。** 费用仍受卡内 `budget` 限制，不会突破已批额度，因此不是资金放大；但「切模式后旧卡失效、零执行」这条隔离承诺在使用侧不成立：老板在独立模式下批的卡，切到群聊协作后仍能授权一次付费负责人调用，且宿主返回的 detail 与真实行为相反。属于隔离语义与承诺不一致。

**修复建议（不在本次复核范围内实施）。** 在 `project/run.js:5048–5061` 与 `:5294–5307` 的显式卡分支加一道 `resolvedApproval.card.modeRevision === curModeRev`（或 `ledger.modeRevision === curModeRev`）校验，不等则返回 `STALE_REVISION`；或直接把 `modeRevision` 下沉到 `leader-budget.js:820–860` 的 `resolveApprovedDrafting`，由存储层统一拦。补一条用例：批卡 → 切模式 → 带 `draftingCardId` 讨论必须失败且 `dsCount === 0`。

### P3-1 · 免费讨论额度随切模式/重启重置

`discussionLedgers` 是内存 `Map`，键为 `${bindingEpoch}:${modeRevision}`（`project/run.js:5010–5021`），`buildFreeDefaultLedger` 每次新建 0 费用卡。切一次模式就换键，额度回到 `defaultDiscussionMaxCalls`（默认 20）；重启同样清零。

**复现。** `defaultDiscussionMaxCalls = 2`：

```bash
node -r ./test/_isolate-env.js /tmp/probe-r10gr2.js
```

```json
{ "beforeSwitch": { "d1": {"ok": false,"error":"CLI_NOT_FOUND"},
                    "d2": {"ok": false,"error":"CLI_NOT_FOUND"},
                    "d3": {"ok": false,"error":"CALL_BUDGET_EXCEEDED"} },
  "mode": { "ok": true, "mode": "group", "modeRevision": 1 },
  "afterSwitch": { "ok": false, "error": "CLI_NOT_FOUND" },
  "afterSwitch2": { "d5": {"ok": false,"error":"CLI_NOT_FOUND"},
                    "d6": {"ok": false,"error":"CALL_BUDGET_EXCEEDED"} } }
```

前两次已把额度用满（第三次 `CALL_BUDGET_EXCEEDED`），`setMemberMode` 之后第 4、5 次又通过了额度闸门，第 6 次才再次超限。结论：「讨论逐次扣费」在单次会话内成立，但作为上限是可重置的软限。影响限于订阅额度（不产生额外费用），故 P3。若要按 R10-G ③ 的「硬上限」理解，建议账本键去掉 `modeRevision`、只按 `bindingEpoch` 计，或把额度快照落到 autonomy store。

### P3-2 · 调用失败也扣讨论额度

探针里 `d1`/`d2` 均以 `CLI_NOT_FOUND` 失败，但两次预留都已记账，导致 `d3` 直接 `CALL_BUDGET_EXCEEDED`（同上 JSON）。`project/run.js:1811–1843` 的 `abortUnsent` 只覆盖 `markIntended` 失败那一小段，provider 解析/调用阶段的失败没有回滚。影响：供应商瞬时故障会吃掉老板的讨论次数，账单与实际成功调用不一致。建议失败分支补 `abortUnsent` 或按失败不计数。

### P3-3 · 普通（非项目）运行中改负责人，`pending` 永不提升

`setSpaceLeader` 在 `plainActiveRun` 存在时写 `pending{effectiveRound: null, nextRunOnly: true}`（`project/spaces.js:1335–1359`），而 `pending → 正式绑定` 的提升只在 `project-run-end` 事件里（`project/spaces.js:929–953`）。普通运行收尾发的是 `run-end`（`leader.js:3101`），不是 `project-run-end`；仓库里 `project-run-end` 只有 `project/run.js:6888`、`:10010` 两处（均为项目/成员任务运行）。因此普通运行期间改负责人，UI 提示「将在下一轮首调前生效」，实际永远不会生效，直到下一次**项目**运行结束。建议在普通运行收尾时也提升 `pending`，或该情形直接直写绑定。

### P3-4 · 闲聊空间选付费负责人讨论是死路

`leader.js:3430–3490` 的无 folder 讨论路径在 v2 开、选了付费负责人时返回 `PAID_DRAFTING_UNAUTHORIZED`，但 `if (!res.ok) return res;` 直接返回，不回卡；闲聊空间也没有起草卡审批入口。用户只会反复看到「付费起草模型未获得有效起草确认卡授权」，无出路。建议闲聊空间在无卡时自动回落到免费/订阅负责人，或显式提示「闲聊不支持付费负责人」。

### 观察 1 · `leader:getState` 的 `collaborationMode` 取 meta 镜像

`main.js:2159` 一带把 `collaborationMode: meta.collaborationMode` 透出，而 `project getState` 返回的是 live `curMode`（`project/run.js:4347–4440` 的 try/catch 回落 `lastKnownCollaborationMode`）。`leader.html:2086` 优先用 `snap.project.collaborationMode`，风险被压住；若某天只读 meta，持久化失败时会显示过期模式。建议统一取 live，或标注该字段为镜像。

### 观察 2 · 主窗不渲染待批起草卡

`pendingDraftingCard` 的渲染与点卡入口只在 `leader.html:1106`、`:2506–2520`；`index.html` 无 `draftingCard`/`PAID_DRAFTING_UNAUTHORIZED` 处理。讨论与「出计划」都发生在负责人窗，所以逻辑上够用；但只在主窗工作的老板不会看到待批卡。属体验观察，不列为缺陷。

## `leader.html` 复查结论逐条核对

| # | handoff 复查结论 | 核对结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 顶部负责人选择改走 `spaceSetLeader` | 属实 | `leader.html:2747–2786` 调 `window.leaderApi.spaceSetLeader({scope, providerId, expectedRevision, requestId})`，成功提示 pending |
| 2 | 模式选择器移到 composer 旁 | 属实 | `leader.html:2882–2892` 与 `:2979–2980`（composer 区域取 live mode/`modeRevision`） |
| 3 | 计划差额折叠 `open` 复位 | 属实 | `leader.html:1347–1353` 用 `deltaKey` 比对后 `projectActionPlanDelta.open = false` |
| 4 | `planChanges` 折叠补 `rejectedPlanChanges` | 属实 | `leader.html:880`、`:892` 分别按轮过滤 `planChanges` / `rejectedPlanChanges` |
| 5 | 复核员 pill `filter(Boolean)` | 属实 | `leader.html:1550–1552` |
| 6 | 任务卡选人理由门控修正 | 属实 | `leader.html:1577` 任一字段存在即渲染，空值不再占位 |

## 交付 SHA-256 核对

`docs/handoff-r10-g.md` 第 5 节列出的 15 个文件逐个 `shasum -a 256` 实算，**全部逐字一致**（含两个冻结文件与沙盒策略文件）：

| 文件 | SHA-256 |
| --- | --- |
| `project/spaces.js` | `cf836b7b02f5b04e56ae6706fcb552b0fa2be53f0e4927465b5cd390da50dfe0` |
| `project/run.js` | `ebbf5728a0215e220d17023367d85e425a8fef380d43b81ad356ab79bd0037d5` |
| `leader.js` | `3a95c5ce1bf39108f073e9c29cdec890d1af124c5f0d8df526227760e730b1d0` |
| `main.js` | `c6079d30a5ab7d40d111be90f72fba49e4d11d929363d6bc5f494e80759ae1e8` |
| `preload.js` | `aaf5d4f188576d205978fa8fbfabfb1ff4928f01316363b56ff89c58ec35f9ad` |
| `leader-preload.js` | `e13dd6fa9eb15a778d3e16b7051b8971d11b35c5e47573b523d42d21c4271b60` |
| `index.html` | `05f42f3fd7906c00ca345967b3f38288d276bd5ae73918a531e4159b94b7f913` |
| `leader.html` | `6e9562ad2ba87ff938eeee2e80b13921a7917fc938014a657df2484e7d2a1a97` |
| `test/r10-group.js` | `241d93b71e03f8b45008e12d9b76212fe466e77b2297c298908ce58d75dcb584` |
| `test/integration.js` | `5802d0a7a4b0a1c43135adb26907966342d61918b46935f8f3da408c7bee8b14` |
| `test/unit.js` | `147d1d4c195948e4fadbda009e3ff127bddf0f3d6892bd5cb8bf7655aabd0219` |
| `test/r9-isolation.js` | `5f0b1f1ceace366e9ffa8c6ec02ef32b483460d86d5325f101166fa4aa433880` |
| 冻结件 `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| 冻结件 `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |
| 冻结件 `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` |

冻结件与沙盒文件未被触碰，符合 R10-G 行的「不许动」约束。

## 未复核事项

- `handoff-r10-g.md` 第 3 节自述的全量 `npm test` 603 passed 与集成 44 passed + 7 skipped，未复跑（任务板限定本次只跑四条）。
- 第 4 节的 5 条进程内变异 M1–M5 只读了自述与被捕输出，未独立重放。
- 首次红基线（0 passed / 6 failed）属历史状态，无法在当前工作树上复现。

## 建议

R10-G 六条要求成立，可按「待验收」提交。建议把 P2-1 作为必修项排进下一轮（切模式后显式卡分支补 `modeRevision` 校验，成本极低、语义与宿主已有 detail 一致），P3-1/P3-3 可合并为一条「额度与 pending 提升」的收口任务，P3-2/P3-4 与两条观察归入体验打磨。
