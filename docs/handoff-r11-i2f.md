# R11-I2F 交付：修 I2R 两条

执行者：DeepSeek（DSH · DeepSeek V4.1 Flash）｜只改：`project/role-run.js`、`test/r11-role-run.js`、本文件
依赖：R11-I2R（`docs/review-r11-i2.md`，待验收）｜对应：复核报告「必查 (a)」与「迟到回放仍改错误状态」

## 起因

R11-I2R 复核给 R11-I2 打回两条：

1. **必查 (a)：宿主分级证据的作用域字段可以缺。** `resolvePlanDispatchGate` 只对**出现过的**字段做比较（`if (evidence.spaceId !== undefined && ...)`），缺字段等于跳过。独立补测因此拿到 6/6：逐项省略 `spaceId`/`planId`/`revision`/`bindingEpoch`/`modeRevision` 以及五项全省，只要 `dispatchAllowed: true`，批准都成功、写已批卡、各认领一条运行。这样的证据证明不了自己属于这张卡——旧卡、旧绑定、旧模式版本、甚至别的计划的结论都能被当成当前结论用。
2. **迟到回放仍改错误状态。** 已结案后，先显式解锁失败让 `NOTHING_TO_UNLOCK` 落在 `lastLockError` 上，再提交合法的迟到批准：回放返回了原发布回执、`applyCalls` 仍是 1，但 `lastLockError` 被清成 `null`。第 4 节第 4 条要求重复成功「只回原回执」，一次幂等重放不该把界面上的锁定错误抹掉，制造「状态自己好了」的假象。

## 改了什么

### project/role-run.js

**① `resolvePlanDispatchGate` 作用域五项必填且精确相等**（`project/role-run.js:1575` 起）
- 根因：比较条件带 `!== undefined` 短路，缺字段被当成「没提供就不校验」。
- 修法：先建 `expectedScope = {spaceId, planId, revision, bindingEpoch, modeRevision}`（取 `spaceId ?? null`、`card.bindingEpoch ?? null`、`card.modeRevision ?? null`），再逐字段 `value === undefined → missingFields`、`value !== expectedScope[field] → mismatchedFields`；任一类非空即 `CLASSIFICATION_INCOMPLETE` + `reason: 'EVIDENCE_SCOPE_MISMATCH'`，detail 写明「缺 a、b；不符 c」。错误体新增 `missingFields`、`mismatchedFields`、`expectedScope`、`evidenceScope`（未提供的字段以 `null` 呈现，便于宿主/界面定位）。
- `modeRevision: 0` 是合法值：比较用严格相等而非真值判断，`0 === 0` 放行（回归里专门锁了这一条）。
- 只改宿主证据分支；`provider` 未注入时的 `card` / `legacy` 兼容分支按 I2R 意见保持原样（归 I1）。

**② 迟到回放成功分支变成纯读**（`project/role-run.js:2211` 附近）
- 根因：`replaySettledMerge` 成功返回前有一句 `lastLockError = null;`。
- 修法：删除该赋值，回放路径不再写任何状态（`lastPublishState` / `lastMergeCard` / `pendingMergeCard` / `planRuns` / `lastLockError` 全部不动），只返回 `{ok:true, duplicate:true, replay:true, receipt, publishId}`。

### test/r11-role-run.js（35 → 38 条）

- `R11-I2F ① 证据作用域五项必填：逐项省略×5/全省/错值×5 全拒且不认领，modeRevision:0 合法放行`
  - 逐项 `delete evidence[field]` ×5 → `EVIDENCE_SCOPE_MISMATCH`，`missingFields` 恰为该项，且每次都断言 `approvedPlanCard === null`、`planRuns === []`、待批卡原样留着；
  - 只给 `{dispatchAllowed:true}`（五项全省）→ `missingFields` 恰为五项全清单；
  - 错值 ×5（`spaceId:'sp-other'` / `planId:'rsplan-other'` / `revision:2` / `bindingEpoch:9` / `modeRevision:3`）→ `mismatchedFields` 恰为该项，同样不写已批、不认领；
  - 五项齐全且 `modeRevision:0` → 批准成功、`dispatchEvidence.source==='host'`、台账 `planRuns[0].modeRevision === 0`。
- `R11-I2F ② 迟到回放只回原回执：解锁错误、结案审计、回放缓存、待批位、计划台账全部不动`
  - 发布赢家结案 → `unlockPublish({reason:'人工检查'})` 得到 `NOTHING_TO_UNLOCK` 并留在 `lastLockError` → 迟到回放断言 `replay.receipt.receiptId` 为原回执、`applyCalls` 仍 1、`lastLockError.code === 'NOTHING_TO_UNLOCK'`、`lastPublishState`/`lastMergeCard`/`pendingMergeCard`/`planRun`/`planRuns` 与回放前 `deepEqual`；连放两次仍不变。
- `R11-I2F 变异：恢复 !== undefined 跳过 / 回放重新清 lastLockError 全部被捕获，真实实现全拦`
  - 探针 `i2m24Probe`（缺 `modeRevision`、结论 true → 变异体批准即复现）、`i2m25Probe`（结案 → 解锁留 `NOTHING_TO_UNLOCK` → 回放 → `lastLockError===null` 即复现）；真实实现两条探针都 `false`。
- 顺带修了既有 `i2m23Probe`：I2F 的作用域收紧后，它原来那份不带 `planId/revision/...` 的证据会先撞 `EVIDENCE_SCOPE_MISMATCH`，测不到 `dispatchAllowed` 闸门本身；改成先建夹具、按 `proposed.card` 填齐五项、只把结论设成 `false`，语义回到「只测闸门」。

## 变异（实测被捕获）

| 变异 | 改法 | 探针抓住的现象 |
|---|---|---|
| M24 恢复 `!== undefined` 跳过 | 循环体 `missingFields.push(field)` 改回 `continue` | 只给四项（省 `modeRevision`）+ `dispatchAllowed:true` 拿到 `approvePlan().ok===true` 并认领 |
| M25 回放重新清 `lastLockError` | 在回放 `return` 前插回 `lastLockError = null` | 解锁留下 `NOTHING_TO_UNLOCK` 后，一次回放把错误状态变成 `null` |

## 测试结果（串行，本机 2026-11-29）

```
npm test
  792 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  46 passed, 0 failed, 7 skipped

node test/r11-role-run.js
  38 passed, 0 failed
```

- 相对 R11-I2R 实测基线（单测 789/0、集成 46+7 skipped、专项 35/0）：单测 +3、专项 +3，集成不变。
- 本机 shell 预置 `ELECTRON_RUN_AS_NODE=1`，直接 `npm run test:integration` 会让 electron 退化成 Node 跑（`app.setPath` undefined），需 `env -u ELECTRON_RUN_AS_NODE`；环境问题，不是用例失败。
- 未运行任何 git 命令；未拦截任何测试进程；未跳过任何既有用例。

## 不在本行（按 BOARD 归 I1 / I4）

1. `main.js:1520` 仍把非数组 `approvedSensitiveOps` 降级成 `[]`，需原样转发（I1，含双窗 IPC 回归）。
2. `getDispatchEvidence` 未在 `project/run.js` 生产构造处注入，`legacy` 兼容放行仍在（I1：准入打开时必须同时接通可信证据，缺证据一律拒批）。
3. `markPlanDispatched` 不核当前已批卡/绑定/模式与认领的对应关系，旧 `claimId` 仍能被标成 `dispatched`（I4：真实写手启动前复验作用域）。
