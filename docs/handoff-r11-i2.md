# R11-I2 交付：卡控制器——统一审批 + 只结案一次

执行者：DeepSeek（DSH · DeepSeek V4.1 Flash）｜只改：`project/role-run.js`、`test/r11-role-run.js`、本文件
依赖：R11-I0 `docs/round11-orchestration.md`（已完成）｜对应设计：第 2 节第 3 条、第 4 节第 3/4 条、第 6 节 I2 行

## 起因

1. **GF4R P2（首次审批与迟到回放批准项类型判定不一致）**：`validateMergeReceipt` 用 `new Set(approvedSensitiveOps)` 直接字符串匹配，而迟到回放走 `normalizeMergeOpKeys` 把请求里的 `{id}` / `{path}` 转成键再比。于是「对象当键」在回放侧能过、首次侧拒，两条路径口径不一致；同一张卡在「首次 / 并发第二窗 / 发布后迟到」三个时点对同一份入参给出不同结论。设计第 4 节第 3 条要求三条路径共用一个**严格**入口，值只收非空白字符串，输出校验并排序后的键集合。
2. **GF4R P3（并发重复响应覆盖结案审计）**：`approveMerge` 里 `if (pubRes && pubRes.ok)` 对**所有**成功请求写 `lastPublishState`。`publishOnce` 保证同键只有一个赢家（`published:true`），其余窗拿到 `duplicate:true` 的成功回执。败者随后用 `published:false` + `settled:false` + `PENDING_CARD_REPLACED` 覆写赢家刚写下的结案审计，快照里「上次合并发布」显示成没发布，回放缓存与待批位也被这条迟到响应牵着走。
3. **第 2 节第 3 条缺实现**：`approvePlan` 只校验卡版本/预算/上限回显，没有「分级证据未允许派发就不许写已批状态」，也没有「一版计划只认领一次运行」。设计要求的 `CLASSIFICATION_INCOMPLETE` 码根本不存在，并发第二次点击只能靠「卡已被置空」间接挡，拿不到占位 claim，宿主也无从判断「该不该启动写手」。

## 改了什么

### project/role-run.js

**① 批准项唯一严格解析入口（GF4R P2）** — 新增 `parseApprovedSensitiveOps(input, sensitiveOps)`、`trustedSensitiveOpKeys(sensitiveOps)`、`SENSITIVE_OP_REASONS`（三者已导出）。
- 根因：首次侧宽松集合匹配 + 回放侧对象转键，两套口径。
- 修法：`validateMergeReceipt` 里原先的 `approvedSet` 循环整段删除，改为调用 `parseApprovedSensitiveOps`；`replaySettledMerge` 里 `const requestedOps = normalizeMergeOpKeys(payload.approvedSensitiveOps)` 改为同一解析器，失败时把 `replay:true` 挂在原拒绝码上。解析规则：非数组（对象/字符串/数字/null）→ `reason:'NON_ARRAY'`；数组内非字符串 → `NON_STRING`（带 `index`）；空白串 → `BLANK_STRING`；卡外额外项 → `EXTRA`；卡内缺项 → `MISSING`；卡上敏感项缺可信键（既无 `id` 也无 `path`）→ `UNKNOWN_CARD_KEY`；全部落 `SENSITIVE_OP_UNAPPROVED`，附 `missingSensitiveOps` / `extraSensitiveOps`。`undefined` 仅在卡上无敏感项时等价空数组。返回值是 `cardKeys.slice().sort()`（去重、排序），不做空白裁剪（`' op-1 '` ≠ `'op-1'`，按缺项+额外项拒）。
- `normalizeMergeOpKeys` 保留，但只用于**卡侧/审计侧可信键**（`lastMergeCard.sensitiveOps` / `approvedSensitiveOps` 记录），不再接触请求入参。
- `approveMerge` 构造 `mergeReceipt` 时 `approvedSensitiveOps` 改为**原样下发**（原来是 `Array.isArray(...) ? slice() : []`，等于替调用方把对象洗成空数组再把错误推给下游）。

**② 只结案一次（GF4R P3）** — 控制器内新增 `settledPublishKeys` 账本。
- 根因：成功分支不区分赢家。
- 修法：`approveMerge` 先算 `isPublishWinner = pubRes.ok === true && pubRes.published === true && pubRes.duplicate !== true`，结案键 `publishSettlementKey = '<mergeCardId>@v<version>#<publishId>'`。仅赢家进入结案分支；同一结案键已结过案则直接回原回执。`duplicate` 成功走独立分支：**只** `return pubRes`，不动 `lastPublishState` / `lastMergeCard` / `pendingMergeCard` / `lastLockError`。`lastPublishState` 新增 `settlementKey`、`settledBy:'publish_winner'`、`settledAt`；`lastMergeCard` 记同一 `settlementKey`。GF4 原有守卫原样保留：`stillCurrentCard && scopeUnchanged` 才清待批位、建回放缓存，跳过时仍按 `BINDING_OR_MODE_CHANGED` / `PENDING_CARD_REPLACED` 报因。

**③ 计划批准：分级闸门 + 原子认领一次运行（第 2 节第 3 条）**
- 新增控制器选项 `getDispatchEvidence`（同步函数，返回 `{dispatchAllowed, needsCompletion, spaceId, planId, revision, bindingEpoch, modeRevision}`）。
- 新增 `resolvePlanDispatchGate(card, binding, modeState)`：证据源未注入时以 `card.classification.dispatchAllowed` 为准，卡上也无结论时保持旧行为（见「宿主依赖」）；证据源注入后必须 `dispatchAllowed === true`，并逐项核对 `spaceId/planId/revision/bindingEpoch/modeRevision`（任一不符 → `EVIDENCE_SCOPE_MISMATCH`，旧证据挪到新卡等于没证据）。拒绝码统一 `CLASSIFICATION_INCOMPLETE`，`reason` 取 `EVIDENCE_UNAVAILABLE` / `DISPATCH_NOT_ALLOWED` / `EVIDENCE_SCOPE_MISMATCH`。
- 新增运行认领：`planRunKey(card) = JSON.stringify([spaceId, bindingEpoch, modeRevision, planId, revision])`；`claimPlanRun` 在 `planRuns` 台账里占位（同一 `planId+revision` 已存在即 `STALE_REVISION`，附 `duplicate:true`、`runStarted`、占位 `claimId`）；`markPlanDispatched({planId, revision, claimId})` 供宿主启动写手后调用一次，第二次只报「已派发」（`duplicate:true`、`runStarted:true`），伪造 `claimId` 直接拒；`getPlanRuns()` 读台账。控制器返回值新增 `markPlanDispatched`、`getPlanRuns`。
- `approvePlan` 顺序固定为「全量校验 → 分级证据 → 认领 → 写已批状态」：门没开或已被认领时 **不写** `approvedPlanCard`、**不占**运行槽、待批卡原样留着可重试；成功时 `approvedPlanCard` 带 `claim:{claimId, claimKey, state:'claimed', claimedAt}` 与 `dispatchEvidence:{...classification, source:'host'|'card'|'legacy'}`，返回 `claimId` / `claimKey` / `claimState`。第二次点击（卡已置空）不再只说「卡不存在」，会把占位 claim 报出来。
- `proposePlan` 在卡上存宿主分类摘要 `classification:{policyVersion, tier, fastTrackKind, dispatchAllowed, needsCompletion, requiresSerialByOpaqueDependency}`（宿主算出，不是渲染进程回传字段）。
- `getState()` 新增 `planRun`（当前已批卡的 claim）与 `planRuns`（台账，按 `claimedAt` 排序）。

### test/r11-role-run.js

- 新增 4 个用例（本文件 31 → 35，全量 785 → 789）：
  - `R11-I2 ② 敏感项唯一严格入口：对象/混合/空白/额外/缺项在首次与迟到两时点全拒，合法字符串清单只发布一次` — 8 类非法入参在首次与回放两时点全拒且 `applyCalls` 保持 0 / 1；乱序+重复的合法清单只发布一次，回放不再执行 `apply`；解析器本身断言排序输出、缺省语义、空白不裁剪。
  - `R11-I2 ③ 结案只归发布赢家：并发第二窗的 duplicate 成功只回原回执，不覆写审计/回放缓存/待批位` — 两窗并发同一张卡，断言一赢一重复、`applyCalls===1`、重复窗拿到赢家回执且不带 `settlementKey`、快照审计仍为 `published:true / duplicate:false / settled:true / settlementSkippedReason:null / settledBy:'publish_winner'`、`pendingMergeCard===null`，迟到回放回同一回执且 `apply` 抛错也不执行。
  - `R11-I2 ① 计划批准：证据缺失/未放行/证据跑卡一律 CLASSIFICATION_INCOMPLETE 不写已批状态；一版计划只认领一次运行` — 证据缺失 / `dispatchAllowed:false` / `planId` 跑卡 / `bindingEpoch` 跑卡四条拒绝路径都断言 `approvedPlanCard===null`、待批卡保留、`planRuns===[]`；放行后 `claimId` 唯一，第二次点击 `STALE_REVISION + duplicate + 原 claimId + runStarted:false`，`markPlanDispatched` 一次成功、二次「已派发」、伪造 claimId 被拒；重新提案后旧 `planId/revision` 仍 `STALE_REVISION` 且台账不复制；模式变更作废卡后台账留档。
  - `R11-I2 变异：回放把对象转键 / 重复成功覆写审计 / 旧响应清新卡 / 未放行也批计划 全部被捕获，真实实现全部拦住` — 4 条变异体（M20–M23）各由一条探针复现 bug，真实实现四条探针全为 `false`。
- 既有变异 M17（回放不验敏感项）的锚点补充了一条替换：先拆掉回放侧的严格解析入口退回对象转键，否则「不验敏感项」会被新入口挡住而测不出漏。M17 语义不变（仍要求变异体放行少批敏感项的迟到请求）。

### 变异（全部实测被捕获）

| 变异 | 改法 | 探针抓住的现象 |
|---|---|---|
| M20 回放把对象转键 | 回放侧解析退回 `normalizeMergeOpKeys(payload.approvedSensitiveOps)` | 迟到回放 `[{id:'op-1'}]` 拿到 `ok:true, replay:true` |
| M21 重复成功覆写审计 | 结案不再区分赢家；重复窗照写 `lastPublishState` | 并发后快照 `lastPublishState.published===false` 或 `duplicate===true` |
| M22 旧响应清新卡 | `settleHere = true` | 在途发布期间换上的新卡 B 被旧响应清成 `null` |
| M23 未放行也批计划 | 拆掉 `dispatchAllowed !== true` 闸门 | `dispatchAllowed:false` 的证据也拿到 `approvePlan().ok===true` |

## 测试结果（串行跑，本机 2026-11-29）

```
npm test
  789 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  46 passed, 0 failed, 7 skipped
```

- 与 R11-GF4 后基线（单测 785/0、集成 46 passed + 7 skipped）一致，新增 4 个用例全绿。
- 本机 shell 环境预置了 `ELECTRON_RUN_AS_NODE=1`，会让 `electron test/integration.js` 退化成 Node 跑、报 `app.setPath` undefined；集成测试需先 `env -u ELECTRON_RUN_AS_NODE`，这是环境变量问题，不是用例失败。
- 单文件直跑：`node test/r11-role-run.js` → `35 passed, 0 failed`（文件沿用既有 `require('./_isolate-env')` 与 `require.main` 入口）。
- 未运行任何 git 命令；未拦截任何测试进程；未跳过任何既有用例。

## 宿主依赖与遗留（给 I1 / I4）

1. **I1 必须注入 `getDispatchEvidence`**：`main.js` 的 `roleSplit:approvePlan` 需要把 `project/role-host-evidence.js` 从可信基线与实装适配器算出的结论（含 `spaceId/planId/revision/bindingEpoch/modeRevision` + `dispatchAllowed`）传给控制器。证据源注入前的兼容分支只为不打断既有集成用例（`test/integration.js:4523` 无 `classificationInput` 也要求批准成功），**生产接线必须注入**，否则闸门等于放行。
2. **I1 必须原样转发批准项**：`main.js:1531` 目前把非数组 `approvedSensitiveOps` 降级成 `[]` 再下发。控制器这一层已经严格（对象一定拒），但「对象转键」在 IPC 层已被洗成空数组，界面拿到的是 `MISSING` 而不是 `NON_ARRAY`——I1 应改为原样透传，让拒绝原因准确。
3. **I4 启动写手时调用 `markPlanDispatched({planId, revision, claimId})`**：`approvePlan` 返回的 `claimId` 是运行槽凭据；宿主真正启动写手前必须先用它把状态推到 `dispatched`，重复启动会被「已派发」挡掉。`getState().planRuns` 可给界面显示「已批未派发 / 已派发」。
4. 本行未改 `main.js`、未改 `test/integration.js`、未改 `project/role-integration.js`（发布执行与快照续撤属 I3），`publishOnce`、`createMergeConfirmationCard`、`stageMergeCard`、`recoverOnRestart` 行为未动。
