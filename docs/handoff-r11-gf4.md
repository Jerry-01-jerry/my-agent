# R11-GF4 交接：迟到回放全量重验、在途结案不误伤、回退点击不复核就派发

## 起因

R11-GF3R 复核（`docs/review-r11-gf3.md`）盯着 GF3 新加的「合并卡发布即结案 + 迟到回放」看了一遍，P2×2 + P3 全出在那一小块：

1. **P2 迟到回放只比卡号版本，敏感项与作用域全不看**：`approveMerge` 的回放捷径只判 `mergeCardId + mergeCardVersion` 一致，然后直接吐 `cached.receipt`。可回执本身是对「某组敏感项 + 某个 baseline/final 树 + 某代绑定」的确认：换绑后（`bindingEpoch` +1）、切模式后（`modeRevision` +1）、或者迟到请求把 `approvedSensitiveOps` 删空，旧回执照样发出去，老板看到 `approved:true`。
2. **P2 在途结案无条件清卡、无条件建缓存**：`await publishWithMergeReceipt(...)` 期间另一窗完全可以暂存新卡 B；A 一回来 `pendingMergeCard = null` 把 B 清了，同时把 A 写成回放缓存。更糟的是 `invalidatePendingOnModeChange` 已经作废整批卡之后，在途发布回来又把缓存重建，等于让已失效的回执复活。
3. **P3 回退点击兜底不复核身份**：集成里 `realClick` 的兜底路径 `document.elementFromPoint(x,y)` 拿到什么就点什么，几何是快照、派发在当下，页面重排/按钮被换掉/被遮挡时，点击会落到别的控件上，用例还显示「点了真实按钮」。

## 改了什么

只动本行允许的文件：`project/role-run.js`、`test/r11-role-run.js`、`test/integration.js`（只为回退点击辅助与合并用例）、`docs/handoff-r11-gf4.md`。`project/role-integration.js`、`project/role-admission.js`、`main.js`、`index.html`、`leader.html` 未改（现有接线已够用：`roleSplit:approveMerge` 只透传三个字段，`lastPublishState.settled` 也不影响卡面渲染条件）。

### 1. 迟到回放必须全量重验（要求 ①）— `project/role-run.js`

- **根因**：`lastMergeCard` 只存 `{ mergeCardId, mergeCardVersion, receipt, publishId }`，回放判断降级成「同一张卡号」；而回执的有效性绑定在敏感项批准集合、树散列、`spaceId`/`bindingEpoch`、`modeRevision` 上，这些一个都没存、更没比。
- **修法**：
  - 新增 `normalizeMergeOpKeys(list)`（兼容字符串与 `{id|path}` 两种敏感项形态，去重后排序）、`MERGE_REPLAY_FINGERPRINT_FIELDS`（12 个指纹字段）、`mergeConfirmationDigest(record)`（对 12 字段 + 归一化敏感项做 sha256）。
  - 结案时 `lastMergeCard` 记全：`publishKey`、`planId`/`planRevision`、`spaceId`、`bindingEpoch`、`modeRevision`、`baselineTreeHash`/`finalTreeHash`、`sensitiveOps`、`approvedSensitiveOps`（原确认的那一组）、`receipt`/`publishId`，外加 `confirmationDigest`。
  - 新增 `replaySettledMerge(payload, modeState, binding)`，回放只走这一个入口，顺序是：缺字段/缺摘要 → `STALE_REVISION`；摘要对不上（缓存被改写）→ `STALE_REVISION`；`spaceId` 或 `bindingEpoch` 变了 → `STALE_CONTEXT`（detail 带 `cachedBindingEpoch`/`currentBindingEpoch`）；`modeRevision` 变了 → `STALE_REVISION`；再用缓存重建「首次那张卡 + 首次那份回执」重跑与首次完全相同的 `validateMergeReceipt(...)`，失败原样返回（`SENSITIVE_OP_UNAPPROVED` 等）；最后逐项比对迟到请求的批准集合与 `approvedSensitiveOps`，多批/少批/换键 → `SENSITIVE_OP_UNAPPROVED`。全过才 `duplicate: true` 回放原回执，且**不**再执行 `apply`。
  - 缓存里没有任何「信任缓存就等于放行」的分支：所有拒绝都复用首次路径的码，界面文案不变。
- **回归测试**：`GF4 P2-1 迟到回放必须全量重验：敏感项/绑定代次/模式版本任一不符都不发回执`（少批 / 多批 / 换键三条都吃 `SENSITIVE_OP_UNAPPROVED` 且 `applyCalls` 不涨；`bindingEpoch` +1 → `STALE_CONTEXT`；`modeRevision` +1 → `STALE_REVISION`；复原后仍能拿到 `duplicate: true`，证明不是「一律拒」）。

### 2. 在途结案不许误伤（要求 ②）— `project/role-run.js`

- **根因**：`if (pubRes && pubRes.ok)` 分支无条件 `pendingMergeCard = null` 并重写 `lastMergeCard`，既不认「当前待批卡还是不是进入时那张」，也不认「发布期间绑定/模式有没有变」。
- **修法**：
  - 发布前已把卡抓到局部 `mergeCard`，结案时再比：`stillCurrentCard`（`pendingMergeCard === mergeCard` 且 id/版本一致）、`scopeUnchanged`（`mergeCard.bindingEpoch/modeRevision` 与当下 `getBinding()`/`currentModeState()` 一致）。
  - `settleHere = stillCurrentCard && scopeUnchanged` 才清卡、才写回放缓存；否则**不动**新暂存的卡、**不建**缓存，但成功回执照常返回、`lastPublishState` 照常留审计。
  - `lastPublishState` 增加 `settled` 与 `settlementSkippedReason`（`BINDING_OR_MODE_CHANGED` / `PENDING_CARD_REPLACED`，两者同时成立时优先报作用域失效），审计能看出「这次为什么没结案」。
- **回归测试**：
  - `GF4 P2-2 在途结案不许误伤：发布期间换上的新卡不被清、旧卡缓存不复活`（apply 延时 30ms，期间暂存 `mc-gf4-b`；完成后 `pendingMergeCard` 仍是 B、`settled:false`、原因 `PENDING_CARD_REPLACED`；A 迟到回放 `STALE_REVISION` 且不触发发布；B 仍可正常批）。
  - `GF4 P2-2 模式变更后在途发布结案不重建缓存：迟到的成功回执不再回放`（在途期间 `modeRevision` 0→1 并 `invalidatePendingOnModeChange('auto', 1)`；完成后 `pendingMergeCard` 仍为 null、原因 `BINDING_OR_MODE_CHANGED`；A 迟到回放 `STALE_REVISION`，缓存没有复活）。

### 3. 回退点击派发前复核身份与尺寸（要求 ③）— `test/integration.js`

- **根因**：兜底脚本 `elementFromPoint(x,y)` 拿到元素就派发三个事件，`realClick` 只断言「命中了某个元素」，几何快照过期时点的是谁完全不查。
- **修法**：
  - 抽出页面侧脚本 `fallbackDispatchSource(x, y, expectedId)`：命中为空 → `NO_ELEMENT`；`el.id !== expectedId` → `HIT_ID_MISMATCH:<实际id>`；`getBoundingClientRect()` 宽或高 ≤ 0 → `HIT_NOT_RENDERED`；`disabled` → `HIT_DISABLED`；`display:none`/`visibility:hidden`/`pointer-events:none` → `HIT_NOT_CLICKABLE`；全过才派发并回 `DISPATCHED`。
  - `realClick(contents, geom, effect, label, expectedId)` 把 `expectedId` 变成**强制参数**：先断言几何快照的 `hitId` 就是它，兜底派发再要求返回 `DISPATCHED` 才继续等效果，否则直接判失败。
  - 两个调用点补上目标 id：`leader-rolesplit-approve-btn`、`member-rolesplit-approve-btn`。
- **回归测试**：集成 `R11-G2：按项目分工双窗端到端接线` 内新增自证——把期望 id 换成同卡上此刻 `display:none` 的 `leader-rolesplit-delta-approve-btn`，回退派发必须返回 `HIT_ID_MISMATCH:leader-rolesplit-approve-btn`，并断言 `pendingPlanCard` 原封不动（被拒的派发没有副作用）；随后两次真实点击分别批掉两张卡。

### 4. 变异守卫（要求 ⑤）— `test/r11-role-run.js`

新增三条变异，全部必须被抓（都跑在真实控制器上、各自独立临时目录，互不共用状态）：

| 变异 | 手段 | 被抓方式 |
| --- | --- | --- |
| M17 回放不验敏感项 | `replaySettledMerge` 里 `validateMergeReceipt` 退化成 `{ok:true}`，逐项比对 `if (false)` | 批 `['op-1']` 后拿 `[]` 回放 → `ok:true` 即泄漏 → `m17Probe` 为真 |
| M18 回放不验绑定代次 | `if (rec.spaceId !== spaceId \|\| rec.bindingEpoch !== …)` → `if (false)` | 发布后 `bindingEpoch` +1 回放 → `ok:true` 即泄漏 → `m18Probe` 为真 |
| M19 结案无条件清待批卡 | `settleHere = Boolean(stillCurrentCard && scopeUnchanged)` → `true` | 在途 A 期间暂存 B，A 完成后 `pendingMergeCard === null` → `m19Probe` 为真 |

同一用例先跑真实实现自检（三条探头在原源码上必须全为 `false`），再跑三份变异体（必须全为 `true`）。

## 测试与计数

串行跑，未并发、未跳测：

- `npm test` → **785 passed, 0 failed**（本行新增 3 条 GF4 用例；GF3 基线 782）
- `env -u ELECTRON_RUN_AS_NODE npx electron test/integration.js` → **46 passed, 0 failed, 7 skipped**（skip 全是需要真 CLI / 真实 API 的既有开关用例）
- `node test/r11-role-integration.js` → **55 passed, 0 failed**
- `node test/r11-role-run.js` → **31 passed, 0 failed**

未跑任何 git 命令；未加拦 git 预加载；未改测试筛选/跳过；未读 `.env`。

## 边界

- 回放缓存只保留「最后一张已结案卡」。同一张卡迟到的重复回放在结案卡之后仍成立；但如果结案之后又发布了 B，A 的迟到回放按首次路径 `STALE_REVISION`（缓存已被 B 覆盖）——这是有意的：回执只对最近一次确认负责，旧卡要重批就得重新暂存。
- `settlementSkippedReason` 仅用于审计呈现，不参与卡面显示条件；两窗卡面仍按「当前待批卡类型」取标题。
