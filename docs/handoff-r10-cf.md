# R10-CF 交付记录：修复 R10-CR（P1-1、P2-2 至 P2-5）

- **执行模型**：Gemini 4 Neon
- **对应看板行**：R10-CF
- **说明**：P2-1 不在本行范围内（留归后续接线行；在此之前任何群默认不开启 `autonomyEventsV2`）。

---

## 起因

根据复核报告 `docs/review-r10-cr.md`，R10-C 在以下 5 处安全/并发/边界问题需在本行修补：
1. **P1-1**：付费起草授权原本允许 IPC/payload 直传 `draftingAuth` / `paidGrants` 绕过审批，提示词估算未基于实际拼好的输入、未透传 `maxTokens` 到 DeepSeek 适配器、失败未持久化扣减，且 `planNextRound`、Codex 优先与 `leader.js` 普通起草/自动回退未统一走持久预算门禁。
2. **P2-2**：预算账本锁未绑定宿主 PID 存活检查、`recordLocalTest` / `reconcileOnRestart` 未共用同一文件锁、重启时也未从已提交 v2 `autonomyStore` 事实补齐崩溃缺口并在重试同一笔时去重。
3. **P2-3**：`settle` 未强制要求同预留 + 同单位 + 先记发出意图（`effect.intended`）及拒绝异文冲突重结；实报超上界未按实报全额计账以阻断后续超额调用；`reserve` 的 `paid`/`unit`/`upperBoundAmount` 仍存在采信调用方参数的口子。
4. **P2-4**：`authorizeAutonomyEvent` 接受通用 `'owner'` / `'leader'` 身份且未在文件夹绑定失效时全拒；`openRunBudgetLedger(...options)` 允许外部参数覆盖宿主 `dataDir` / `spaceId` / `bindingEpoch` / `autonomyStore`。
5. **P2-5**：DeepSeek / Kimi 官方余额接口字段缺失、空串、非数字或 `is_available: false` 配空列表时不应 coerced 为 `0`，必须返回 `'unknown'` / `null`。

---

## 改了什么

### 允许修改文件清单
- `project/leader-budget.js`
- `providers/quota.js`
- `providers/deepseek.js`
- `project/run.js`
- `leader.js`
- `main.js`
- `test/r10-budget.js`
- `docs/handoff-r10-cf.md`（新建）
- `tasks/BOARD.md`（仅更新 R10-CF 状态格为 `待验收`）

### 逐项根因 → 修法 → 回归测试

1. **P1-1（付费起草授权、实际输入重算与 `maxTokens`、全路径门禁）**
   - **根因**：`main.js` 未剥离渲染端 `draftingAuth`/`paidGrants`；`project/run.js` `proposeProject` 与 `invokeProjectLeader` 直接采信调用方授权，未查宿主已批准卡快照与可消耗账本，未传递 `maxTokens` 给 DeepSeek，`planNextRound`、Codex 优先分支及 `leader.js` 普通起草/自动回退均未统一通过 `reserve -> markIntended -> settle`。
   - **修法**：
     - 在 `main.js` `leader:propose` 入口白名单过滤前剥离 `draftingAuth`、`paidGrants`、`approvedDraftingCard`、`draftingLedger`、`draftingReceipt`。
     - 在 `project/leader-budget.js` 新增 `DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS`、`estimatePromptInputTokens` 与 `createDraftingApprovalStore`（按 `approvalRef` / `cardId` 绑定当前 `bindingEpoch` + `cardRef` + v2 审批记录，未授权时用免费默认只读卡 `buildFreeDefaultLedger`；并在 `reserve()` 内把无 `paidGrants` 的付费调用前置为 `PAID_MODEL_UNAUTHORIZED`）。
     - 在 `providers/deepseek.js` `buildBody` 对正整数 `options.maxTokens` 严格映射为 `body.max_tokens`。
     - 在 `project/run.js` 增加 `approveDraftingCard` / `getMemberBindingEpoch`，在 `proposeProject`、`invokeProjectLeader`（Codex 与 DeepSeek 路径）及 `planNextRound` 强制验证宿主预算账本（缺少则拒 `RUN_BUDGET_REQUIRED`）并按实际拼装提示词估算输入+传递 `maxTokens`、先持久 `reserve -> markIntended`、调用结束 `try/finally settle`。
     - 在 `leader.js` 普通起草与 `callLeader` 自动回退（`openai -> deepseek`）接入同一套 `createDraftingApprovalStore` 与 `invokeWithLeaderBudget` 门禁。
   - **回归测试**：`R10-CF P1-1 宿主批准起草卡、拒认直传授权、实算输入/传 maxTokens、失败扣减与普通起草/回退/下轮门禁`

2. **P2-2（PID 安全锁回收、全入口共用锁与 v2 崩溃缺口补齐）**
   - **根因**：旧锁只看文件 `mtime` 且不记持有者 PID；`recordLocalTest`/`reconcileOnRestart` 与 `reserve` 未共用同一文件锁；重启对账未从已提交 v2 `autonomyStore` 事件重建丢失的账本状态。
   - **修法**：在 `project/leader-budget.js` 为 `withLedgerLock` 写入 `{ pid, acquiredAt, token }`（`0o600`），仅当 `isPidAlive(pid)` 确认持有者已退出时通过原子重命名/卸载安全回收，释放时校验 `token`；将 `recordLocalTest` 与 `reconcileOnRestart` 改为异步并通过 `withLedgerLock` 串行；新增 `syncFromAutonomyEvents(state)` 在每次持有锁操作与 `reconcileOnRestart` 时从 `usage.reserved`/`effect.intended`/`effect.resolved`/`usage.settled` 补齐缺失记录并标 `doNotResend: true`，写入 v2 事件前先检查 `readCommittedRunV2Events()` 去重避免重复写。
   - **回归测试**：`R10-CF P2-2 锁文件所有者 PID 安全回收、全入口共用锁与崩溃后从 v2 事实补齐且不重复写`

3. **P2-3（宿主重算预留上界与严格结算不变量）**
   - **根因**：`reserve` 未强制忽略调用方传入的 `paid`/`unit`/`upperBoundAmount`；`settle` 未检查 `effect.intended`、`unit` 一致性与同键异文重结，也未确保超上界实报全额占扣额度。
   - **修法**：在 `project/leader-budget.js` 的 `reserve()` 固定由宿主按模型价格表与渠道策略推导 `family`/`paid`/`unit`/`upperBoundAmount`；在 `settle()` 校验 `unit !== rec.unit -> UNIT_MISMATCH`、`rec.status !== 'intended' -> INTENT_NOT_RECORDED`、`rec.settlementDigest !== settlementDigest -> SETTLEMENT_CONFLICT`，当实报 `amount > rec.upperBoundAmount` 时全额记入 `settledAmount`（`released = 0`）使后续超预算调用被 `SPEND_BUDGET_EXCEEDED` 拦截。
   - **回归测试**：`R10-CF P2-3 预留宿主重算、结算须匹配同一预留/同单位/已记意图、拒绝异文重试、超上界实报拦下一笔`

4. **P2-4（身份角色 1-to-1 绑定与防覆盖账本入口）**
   - **根因**：`authorizeAutonomyEvent` 接受通用 `'owner'`/`'leader'` ID 且未严卡绑定有效性；`openRunBudgetLedger(...options)` 通过尾随 `...options` 展开可被调用方覆写 `dataDir`/`spaceId`/`bindingEpoch`/`autonomyStore`。
   - **修法**：在 `project/run.js` 收紧 `authorizeAutonomyEvent`（必须有有效目录绑定、严格匹配当前 `spaceId`/`bindingEpoch`，并将 `owner -> memberOwner.id`、`leader -> memberLeader.id`、`tester -> 'project-tester'`、`host -> 'host'`、`reviewer -> activeRun.memberCard.reviewerPool` 1-to-1 绑定）；收紧 `openRunBudgetLedger(options)` 只解构白名单控制参数（`runId`, `card`, `isPidAlive`, `lockTimeoutMs`, `staleEmptyLockGraceMs`），宿主字段强制由运行期内部提供。
   - **回归测试**：
     - `R10-CF P2-4 authorize 逐一绑定身份与角色、缺失绑定必拒、账本入口不可被外部 options 覆盖`
     - `R10-CF P2-4 补充：直接校验宿主 authorizeAutonomyEvent 身份绑定与 clearFolder 断绑拒绝`

5. **P2-5（DeepSeek / Kimi 畸形余额不 coerced 为 0）**
   - **根因**：`fetchDeepSeekBalance` 与 `fetchKimiBalance` 使用宽泛的 `Number(...)` 且将 `is_available: false`（无数字余额时）强行置为 `amount: 0`，导致空白/缺失/`NaN` 误显示为 `¥0.00`。
   - **修法**：在 `providers/quota.js` 新增并导出 `parseStrictBalanceAmount(raw)`（仅接受有限数字及纯数字格式字符串，拒绝空串/非数字/`NaN`/`boolean`/`null`），更新 `fetchDeepSeekBalance`、`fetchKimiBalance` 与 `refreshSingleProvider('deepseek')`：缺失或非法数值统一返回 `{ status: 'unknown', amount: null }`（`isAvailable === false` 时仍照常触发冷却 `markExhausted`，但不把未知金额伪造成 `0`）。
   - **回归测试**：`R10-CF P2-5 DeepSeek/Kimi 缺数值/空串/非数字余额必须返回 unknown 且参考表绝不显示为 0`

---

## 先红后绿与仅测试进程内变异记录

1. **先红**：先在 `test/r10-budget.js` 对齐 R10-C 宿主侧预期并追加上述 6 条 R10-CF 回归用例，运行 `node test/r10-budget.js`：
   - 结果：`6 passed, 7 failed`（退出码 `1`）。
2. **后绿 + 环境隔离**：完成全部生产修复后运行 `node test/r10-budget.js && node test/r9-isolation.js`：
   - `node test/r10-budget.js`：`13 passed, 0 failed`（全部 7 条 R10-C + 6 条 R10-CF 通过）
   - `node test/r9-isolation.js`：`1 passed, 0 failed`
3. **测试进程内变异（4 条，均通过 `Module.prototype._compile` 仅在子进程内存替换源码，磁盘文件零改动）**：
   - **M1（P1-1，`project/run.js` 跳过 `autonomyEventsV2 && !budgetLedger` 检查）**：`node -e` 子进程退出码 `1`，捕获失败 1 条（`R10-CF P1-1 ...`）。
   - **M2（P2-2，`project/leader-budget.js` 使 `syncFromAutonomyEvents` 直接返回 `false`）**：`node -e` 子进程退出码 `1`，捕获失败 1 条（`R10-CF P2-2 ...`）。
   - **M3（P2-3，`project/leader-budget.js` 跳过 `settle` 单位匹配检查）**：`node -e` 子进程退出码 `1`，捕获失败 1 条（`R10-CF P2-3 ...`）。
   - **M4（P2-5，`providers/quota.js` 使 `parseStrictBalanceAmount` 退回 `Number(raw)`）**：`node -e` 子进程退出码 `1`，捕获失败 1 条（`R10-CF P2-5 ...`）。
   - **变异前后 SHA-256 校验（完全一致，生产文件与冻结文件均未被临时修改）**：
     - `project/leader-budget.js`: `c8f806e53c4f985caa38b4b5fa5742f79cda737cc42ca29defb3c1e1a63059e1`
     - `providers/quota.js`: `ae5433bf79ac06dec7b6efde693807c24893071ac2ea08455972586cfd61290a`
     - `providers/deepseek.js`: `28e342f535b2cb690f17689407f3b58660595e9257b2ad47184df706657f16e6`
     - `project/run.js`: `4a8a9dbac2b4d30018d5a78836e0148753a4688733f383e1cdc3afc943d314f5`
     - `leader.js`: `bd92f29095af0f3df2f2e32b39ceaa0ea2713818a4501a44854195c2247650ae`
     - `main.js`: `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d`
     - `project/member-events.js`（禁改冻结）: `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5`
     - `project/autonomy-events.js`（禁改冻结）: `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda`

---

## 全量验证结果

- `node test/r10-budget.js`：`13 passed, 0 failed`（退出码 `0`）
- `node test/r9-isolation.js`：`1 passed, 0 failed`（退出码 `0`）
- `npm test`（`node test/unit.js`，无跳过用例）：`541 passed, 0 failed`（退出码 `0`）
- `npm run test:integration`：`43 passed, 0 failed, 7 skipped`（退出码 `0`；7 个跳过项为默认需显式开启真机/联网标志 `RUN_REAL_CODEX` / `RUN_REAL_CLI` / `RUN_REAL_ZHIPU` / `RUN_REAL_KIRO` 的真调测试，全程未发真实模型或余额 API 调用、未读 `.env`/凭证文件、未运行 `git`）
