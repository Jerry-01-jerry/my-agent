# R10-F · 独立候选 + 敏感操作确认 + R10-EFR P3-1–4 交付

## 起因

1. 按 [docs/round10-leader-autonomy-arch.md](round10-leader-autonomy-arch.md) 第②节「协作模式」独立写代码段、第④节「删除/移动」行、第⑥节 F 行与第⑦节第 3 问裁定，补齐 `autonomyEventsV2` 下的两项核心能力：
   - **各自独立模式**：此前 `memberDispatch` 仅保存模式枚举与禁负责人直派校验，缺少老板显式选 N 名成员、计算 N 倍额度预算卡、单写手排队在各自基线副本分别生成并冻结候选、按候选 ID 唯一选定、落选立即销毁作废、仅选中树进最终测试/异厂复核/发布，以及防两窗异选、过期批准、篡改树、基线变动和发布中断回滚的端到端运行闭环。
   - **敏感操作确认与隔离执行**：此前普通写手（非 Qoder）路径直接写入绑定目录并在事后自动还原，无法做到「确认前对真实目录零副作用」；Qoder 与普通路径的删除/移动确认卡缺少「移动双方路径（`from -> to`）、前置哈希（`beforeHash`）与候选树散列（`candidateTreeHash`）」的硬校验绑定，且发布中断时缺少原子逆序自动回滚。
2. 按 [docs/review-r10-efr.md](review-r10-efr.md) 遗留的 4 条 P3（Muse 并入本行顺带修复）：
   - **P3-1**：次轮 `planNextRound` 调 `revisePendingPlan` 时传空基准 `tasks: []`，导致次轮计划遗漏未达成验收项时不会被程序拦下。
   - **P3-2**：轮内修订被程序驳回时只返回 `null`，无日志、无 v2 审计事件，确认卡折叠区不可见。
   - **P3-3**：`test/r10-select.js` 缺少次轮与轮内「偏离无理由被拒」及「轮内改派卡外免费模型出差额卡」运行时用例。
   - **P3-4**：`project/run.js` 次轮校验处存在冗余 `INELIGIBLE_SELECTION` 判断顺序。

## 改了什么

### 按文件清单

- [`project/leader-budget.js`](../project/leader-budget.js)
  - 新增并导出 `buildIndependentAlternativesPlan` 与 `buildIndependentAutonomyCard`：校验 `N`（1–16 名唯一成员）与 64 位基线树散列，按渠道算单份基准、各份估算、比较与最终异厂复核开销、合计调用与金额，生成「同规格约 N 倍额度」提示与符合冻结 `autonomy-events.js` 契约的 `alternatives` + `collaboration(mode='independent', source='owner', discussionMaxCalls=0)` v2 确认卡。
- [`project/candidate-gate.js`](../project/candidate-gate.js)
  - 新增并导出 `detectSensitiveDiffOperations` 与 `computeCandidateTreeHash`：按同哈希配对识别移动/重命名双方（`from -> to`、`beforeHash`、`afterHash`）与纯删除项（`beforeHash`），兼容保留原有 `deletedFiles` 与 `CANDIDATE_DELETES_FILES`。
  - `evaluateCandidate` 与 `buildConfirmationCard` 补充 `movedFiles`、`sensitiveOperations`、`baselineTreeHash`、`candidateTreeHash` 与 `CANDIDATE_MOVES_FILES`，在确认卡明示移动双方路径、前置哈希绑定与候选树散列。
- [`project/snapshot.js`](../project/snapshot.js)
  - 新增并导出 `rollbackPartialPublish(binding, baselineSnapshot, appliedOps)`：在发布中断或部分写入失败时按已应用操作逆序删除新增（含清理空父目录）并原子恢复修改/删除文件，最后调用 `verifyWorkingTreeMatchesSnapshot` 逐字节与指纹核验。
- [`workers/qoder-writer.js`](../workers/qoder-writer.js)
  - `evaluateFrozenCandidateWithBaseline` 透传 `movedFiles`、`sensitiveOperations`、`baselineTreeHash`、`candidateTreeHash`，并在 `movedFiles.length > 0` 时同样判 `needs-owner`。
  - `publishFrozenToBinding` 新增 `verifySensitivePublishApproval`（可选 `ownerApproval` 与 `requireSensitiveApproval`，校验证明批准状态、过期时间 `expiresAt`、`candidateTreeHash`、`baselineTreeHash` 及每项删除/移动的 `beforeHash`/`afterHash`）与 `onBeforeApply` 钩子 + 发布中断自动调用 `rollbackPartialPublish`（返回 `PUBLISH_INTERRUPTED` 与 `rolledBack`）。不传 `ownerApproval` 且 `requireSensitiveApproval=false` 时保持既有 R9-W5G 调用方兼容。
- [`project/member-dispatch.js`](../project/member-dispatch.js)（**R10-EFR P3-1**）
  - **根因 → 修法 → 回归测试名**：`revisePendingPlan` 原仅检查 `plan.tasks` 的验收覆盖，次轮传入 `tasks: []` 时基准为空 → 支持 `limits.requiredAcceptanceIds`，显式传入时校验所有未达成验收项均被修订后的可运行任务覆盖，否则返回 `ACCEPTANCE_COVERAGE_LOST` → 回归测试 `R10-F P3-1 次轮计划遗漏未达成验收项被拒 ACCEPTANCE_COVERAGE_LOST`（`test/r10-select.js`）。
- [`project/run.js`](../project/run.js)
  - **各自独立模式编排**：新增并导出 `proposeIndependentCandidates`、`confirmIndependentCandidates`、`selectIndependentCandidate` 与 `executeIndependentCandidatesLoop`（及 `dispatchProject` 对 `pplan-indep-*` 的路由），全置于 `autonomyEventsV2` 开关内（关闭时返回 `AUTONOMY_DISABLED`）。在 `proposeProject` 与 `dispatchProjectDraft` 增加 `independent` 模式禁止负责人自动派发守卫（`MODE_FORBIDS_LEADER`）。执行顺序锁死：同基线各开独立副本 → 单写手排队生成并分别冻结至 `0500/0400` 暂存（记 `alternative.frozen`）→ 暂停选唯一候选（`alternative_selection`）→ 双窗竞选仅首位成功、同键同文幂等、异文 `REQUEST_CONFLICT`、其余候选立即销毁作废 → 仅选中树进测试（`test.started`/`finished`）、异厂复核（`review.decided`）、敏感操作确认卡（`candidate_gate_approval`）与发布（`publish.started`/`finished`）→ 任一步之前/期间过期（`APPROVAL_EXPIRED`）、篡改冻结树（`FROZEN_STAGING_TAMPERED`）或基线变动（`BASELINE_CHANGED`）立即停机零写入，发布中断自动回滚且不标已发布。
  - **普通写手与 Qoder 敏感操作确认**：`autonomyEventsV2` 下普通写手路径（`useNormalIsolatedSandbox`）改在每轮独立沙盒副本执行，先冻结只读暂存、过 `evaluateCandidate`（若遇已有基线未改动的预存无效 `package.json` 不误阻断）→ 测试 → 异厂复核，涉删除/移动/可执行配置/依赖变更时弹绑定 `candidateTreeHash`、`baselineTreeHash`、`deletedFiles`、`movedFiles`、`sensitiveOperations` 的 `candidate_gate_approval` 确认卡，确认前对真实目录零副作用；检测到符号链接/目录外越界立即 `outside_folder` 暂停（`resolveAction` 先判 `outside_folder` 返 `CANNOT_EXPAND_ROOT`）零写入；Qoder 路径确认卡与 `publishFrozenToBinding` 同样绑定前置哈希与候选树。
  - **R10-EFR P3-1 / P3-2 / P3-4**：
    - **P3-1 根因 → 修法 → 回归测试名**：`planNextRound` 调 `revisePendingPlan` 传 `tasks: []` 致覆盖基准为空 → 传入 `requiredAcceptanceIds: unmet.filter(id => knownAccIds.has(id))` → 回归测试 `R10-F P3-1 次轮计划遗漏未达成验收项被拒 ACCEPTANCE_COVERAGE_LOST`。
    - **P3-2 根因 → 修法 → 回归测试名**：`amendAfterTaskFailure` 多条驳回分支直接 `return null` 无日志事件 → 新增 `recordRejectedPlanAmendment`，在所有程序驳回分支写入 `run.rejectedPlanChanges`（经 `sanitizeRun` 透出至 `collapsibleDetails.rejectedPlanChanges`）、记 `appendLog`（`event: 'plan.amendmentRejected'`）并在 `autonomyEventsV2` 记 `effect.resolved` 审计事件 → 回归测试 `R10-F P3-2 轮内修订被程序驳回时写审计事件并在折叠区可见`。
    - **P3-4 根因 → 修法 → 回归测试名**：`planNextRound` `:6147` 先放过 `INELIGIBLE_SELECTION`、`:6154` 又原样返回，语义冗余 → 合并为单一 `canPromptReviewerDelta` 判断，行为不变（未批准付费复核员且非 `NOT_READY` 时走 `PLAN_DELTA_APPROVAL_REQUIRED`，其余选人拒绝直接返回）。
  - `authorizeAutonomyEvent` 在 `activeRun` 为独立模式或含 `approvedReviewers` / `approvedAutonomyCard` 复核人选时放行对应 `reviewer` 身份记账。
- [`test/r10-alternatives.js`](../test/r10-alternatives.js)（新增）
  - 9 组独立候选与敏感操作专项测试（含开头 `require('./_isolate-env')`、`require.main` 入口及计数输出）。
- [`test/r10-select.js`](../test/r10-select.js)
  - **R10-EFR P3-3**：新增 4 条运行时用例覆盖次轮验收覆盖丢失、轮内修订驳回审计与折叠区可见、次轮/轮内偏离无理由被拒、轮内改派卡外免费模型出差额卡。
- [`test/unit.js`](../test/unit.js) 与 [`test/r9-isolation.js`](../test/r9-isolation.js)
  - 仅登记 `r10-alternatives`。
- [`tasks/BOARD.md`](../tasks/BOARD.md)
  - 仅将 `R10-F` 行状态从 `可做` 改为 `待验收`。

## 先红后绿（Red → Green）摘要

- **RED**：先写入 `test/r10-select.js` 新增 P3 用例与全新 `test/r10-alternatives.js` 后直跑：
  - `node test/r10-select.js` → `21 passed, 3 failed`（P3-1 `ACCEPTANCE_COVERAGE_LOST`、P3-2 驳回审计与折叠区、P3-3 次轮/轮内无偏离理由均按预期红灯）。
  - `node test/r10-alternatives.js` → `0 passed, 9 failed`（全部 9 条 R10-F 专项用例红灯）。
- **GREEN**：实现生产模块与 `project/run.js` 编排后：
  - `node test/r10-alternatives.js` → `9 passed, 0 failed`
  - `node test/r10-select.js` → `24 passed, 0 failed`

## 改动与冻结文件 SHA-256

| 文件 | SHA-256 | 说明 |
| --- | --- | --- |
| `project/run.js` | `1878d6253e8a180ab47b28265589d61595cf97b9565a906390daa0ed99de16a7` | 本行修改 |
| `project/candidate-gate.js` | `8a5510ee8ed2f57ca3876c81ad84de86b95d136b3354e2e6c176210a0d356e73` | 本行修改 |
| `workers/qoder-writer.js` | `73e3bb5fe8514bdc12b07602983e484471a01273bdea5d3ed2211086a025f2f4` | 本行修改 |
| `project/snapshot.js` | `e6db15a6c862c7ee53597e3ca8beb275e940f3e9b1516ff3a05b93cf644a27a0` | 本行修改 |
| `project/member-dispatch.js` | `75b6a68955e435e086def452a8201211ffad2cf2f65e085ff462340913a31c6b` | 本行修改 |
| `project/leader-budget.js` | `10db05118b08572575bbf7cf1875475e28f6b8c6e39a2d169f285de0b71965bb` | 本行修改 |
| `test/r10-alternatives.js` | `e6a8cb665d36cc1ed058bd589151a0195416020357abd5916959447525b893be` | 本行新增 |
| `test/r10-select.js` | `98340385129489fe5a91830f9bf39a54543c40ff34f44ad266db5b85074e0d96` | 本行修改 |
| `test/unit.js` | `a944fee2e16c5ac1d337ff89a212b17719a8eb4ee217eb41a7397a7789ef7828` | 仅登记 |
| `test/r9-isolation.js` | `a551eea99c0dfc3781337b3b2d473a1026a855382d0e6ac39967704af0ee4e3b` | 仅登记 |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 冻结未改 |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 冻结未改 |
| `leader.html` | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` | 禁动未改 |
| `main.js` | `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d` | 禁动未改 |
| `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 冻结未改 |

## 全量与专项测试实跑结果（最终编辑后，未屏蔽 git）

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-alternatives.js` | `9 passed, 0 failed` | `0` |
| `node test/r10-select.js` | `24 passed, 0 failed` | `0` |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` |
| `npm test` | `594 passed, 0 failed` | `0` |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped`（7 条为需 `RUN_REAL_*` 的真机跳过项） | `0` |

## 进程内变异测试（6 条，均使用 `-r ./test/_isolate-env.js`、不写生产文件）

### 1. 屏蔽 `candidate-gate.js` 对 `deletedFiles` 触发 `needs-owner`

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('project/candidate-gate.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split(\"else if (executableConfigFiles.length > 0 || dependencyChanges.requiresHostRebuild || deletedFiles.length > 0) status = 'needs-owner';\");
      assert.strictEqual(parts.length, 2);
      content = parts.join(\"else if (executableConfigFiles.length > 0 || dependencyChanges.requiresHostRebuild) status = 'needs-owner';\");
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-alternatives').runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F 发布后撤销恢复删除/移动/修改并移除新增，旧测试与复核失效 :: 含删除、移动或需确认的改动必须持有老板批准回执，拒绝发布。
CAUGHT_FAIL R10-F 敏感操作（删除与移动双方出卡、绑定前置哈希与候选树）：普通写手路径与 Qoder 路径未批零写入 :: Expected values to be strictly equal:
MUT_RESULT 7 passed, 2 failed
EXIT_CODE=1
```

### 2. 屏蔽 `workers/qoder-writer.js` 的 `ownerApproval.candidateTreeHash !== treeHash` 树绑定校检

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('workers/qoder-writer.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split('if (ownerApproval.candidateTreeHash !== treeHash) {');
      assert.strictEqual(parts.length, 2);
      content = parts.join('if (false && ownerApproval.candidateTreeHash !== treeHash) {');
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-alternatives').runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F 选中树被篡改或基线变动停下重验、绝不借用其它候选绿灯 :: Expected values to be strictly equal:
MUT_RESULT 8 passed, 1 failed
EXIT_CODE=1
```

### 3. 屏蔽 `project/run.js` 中 `selectIndependentCandidate` 的双窗单选锁

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('project/run.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split('const existing = roundRecord.selectionState;');
      assert.strictEqual(parts.length, 2);
      content = parts.join('const existing = null;');
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-alternatives').runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT-3_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F 两窗各选不同候选只准一次选择与一次发布，同键同文幂等、异文冲突 :: Expected values to be strictly equal:
MUT-3_RESULT 8 passed, 1 failed
MUT-3_EXIT=1
```

### 4. 绕过 `project/run.js` 普通写手 `autonomyEventsV2` 隔离副本执行

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('project/run.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split('const useNormalIsolatedSandbox = Boolean(autonomyEventsV2 && !run.experimentalQoderSandbox);');
      assert.strictEqual(parts.length, 2);
      content = parts.join('const useNormalIsolatedSandbox = false;');
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-alternatives').runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F 敏感操作（删除与移动双方出卡、绑定前置哈希与候选树）：普通写手路径与 Qoder 路径未批零写入 :: Expected values to be strictly equal:
CAUGHT_FAIL R10-F 目录外访问停止等老板另选绑定，推送维持不可执行，开关关闭时返回 AUTONOMY_DISABLED :: Expected values to be strictly equal:
MUT_RESULT 7 passed, 2 failed
EXIT_CODE=1
```

### 5. 屏蔽 `project/member-dispatch.js` 对 `limits.requiredAcceptanceIds` 的校检（P3-1）

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('project/member-dispatch.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split('const requiredAcceptanceIds = Array.isArray(limits.requiredAcceptanceIds)');
      assert.strictEqual(parts.length, 2);
      content = parts.join('const requiredAcceptanceIds = false && Array.isArray(limits.requiredAcceptanceIds)');
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-select').runR10SelectTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F P3-1 次轮计划遗漏未达成验收项被拒 ACCEPTANCE_COVERAGE_LOST :: Expected values to be strictly equal:
MUT_RESULT 23 passed, 1 failed
EXIT_CODE=1
```

### 6. 屏蔽 `project/snapshot.js` 的 `rollbackPartialPublish` 发布中断自动回滚

```bash
node -r ./test/_isolate-env.js -e "
  const Module = require('module'), path = require('path'), assert = require('assert');
  const target = path.resolve('project/snapshot.js');
  const orig = Module.prototype._compile;
  Module.prototype._compile = function(content, filename) {
    if (path.resolve(filename) === target) {
      const parts = content.split('function rollbackPartialPublish(binding, baselineSnapshot, appliedOps = []) {');
      assert.strictEqual(parts.length, 2);
      content = parts.join('function rollbackPartialPublish(binding, baselineSnapshot, appliedOps = []) { return { ok: true, restoredCount: 0, removedCount: 0, verified: true };');
    }
    return orig.call(this, content, filename);
  };
  (async () => {
    let passed = 0, failed = 0;
    await require('./test/r10-alternatives').runR10AlternativesTests(async (name, fn) => {
      try { await fn(); passed++; } catch (err) { failed++; console.log('CAUGHT_FAIL', name, '::', err.message.split('\n')[0]); }
    });
    console.log('MUT_RESULT', passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
"
```

输出：
```text
CAUGHT_FAIL R10-F 发布中断自动回滚至基线且不标记已发布 :: Expected values to be strictly deep-equal:
MUT_RESULT 8 passed, 1 failed
EXIT_CODE=1
```
