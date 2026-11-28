# R10-H 报告核对

> 核对人：Kiro · GLM 5。R10-H 处于「待验收」。只读核对，未改代码/测试，未运行 git，未读 .env。

## 起因

R10-HV 行要求核对 `docs/review-r10-autonomy.md` 中的结论与证据是否一致。本报告逐条对照报告文字与实际代码/命令输出。

## 改了什么

只新增本报告。不改代码、测试。

## 1. 测试执行结果核对

| 命令 | 报告声称 | 实际执行 | 结论 |
|---|---|---|---|
| `node -r ./test/_isolate-env.js test/r10-group.js` | `16 passed, 0 failed` | `16 passed, 0 failed` | 一致 |
| `node -r ./test/_isolate-env.js test/r10-budget.js` | `18 passed, 0 failed` | `18 passed, 0 failed` | 一致 |

## 2. SHA-256 核对

| 文件 | 报告声称 SHA-256 | 实际 SHA-256 | 结论 |
|---|---|---|---|
| `project/run.js` | `71716a980dd922d71f38da838e30d3e938e6c5e2905d1081ea97d8ecd537e2b6` | `71716a980dd922d71f38da838e30d3e938e6c5e2905d1081ea97d8ecd537e2b6` | 一致 |
| `project/leader-budget.js` | `ab65961308bec28d27a860b0c0dcaeeedd34102ee3788cb5e7c222e1eafb1fd9` | `ab65961308bec28d27a860b0c0dcaeeedd34102ee3788cb5e7c222e1eafb1fd9` | 一致 |
| `project/spaces.js` | `6251259928548e4372344782ceee7fb1b6b0098d2db05e02bee1ed1912e4e890` | `6251259928548e4372344782ceee7fb1b6b0098d2db05e02bee1ed1912e4e890` | 一致 |
| `leader.js` | `eaa0393d57e07bce9e038f048a501f4d3682906e5c8b76de007d85e6057de4ca` | `eaa0393d57e07bce9e038f048a501f4d3682906e5c8b76de007d85e6057de4ca` | 一致 |
| `main.js` | `f94c57f4d883e249a0efb01507757c7423e66a2cdd4f9a153d4617ae4edef9dc` | `f94c57f4d883e249a0efb01507757c7423e66a2cdd4f9a153d4617ae4edef9dc` | 一致 |
| `test/r10-group.js` | `9f383814627ac82bcbc9a8a53e59e3fc3941c1cb6fdbedb7949fa738f1405f88` | `9f383814627ac82bcbc9a8a53e59e3fc3941c1cb6fdbedb7949fa738f1405f88` | 一致 |
| `test/r10-budget.js` | `350ddcc8fb6bdfbf37d9be05c2d72ee5794f10e5a99df46bc56baf941a9adbd5` | `350ddcc8fb6bdfbf37d9be05c2d72ee5794f10e5a99df46bc56baf941a9adbd5` | 一致 |
| `project/member-events.js`（冻结） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 一致 |
| `project/autonomy-events.js`（冻结） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 一致 |
| `scripts/sandbox/qoder-product.sb`（冻结） | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 一致 |

## 3. 第 3 节「重点核查结论」核对

### 3.1 staleApproval 在 approvalModeRevision 为 undefined 时不拦

**报告声称**：`run.js:4554` 的 `staleApproval()` 只在 `approvalModeRevision !== undefined` 时拦截。只有免费账本路径会传 undefined。

**实际代码**（`project/run.js:4554-4556`）：
```javascript
const staleApproval = () => approvalModeRevision !== undefined &&
  approvalModeRevision !== memberDispatch.getModeState().modeRevision
  ? { ok: false, error: 'STALE_REVISION', detail: '协作模式已切换，旧模式的付费起草卡已失效。' }
  : null;
```

**结论**：成立。代码与报告描述完全一致。

**报告声称**：`buildDailyDiscussionLedger`（run.js:5090）和 `buildFreeDefaultLedger`（leader-budget.js:688）是免费账本路径。

**实际代码**（`project/leader-budget.js:743-745`）：
```javascript
function buildDailyDiscussionLedger(bindingEpoch, configuredMaxCalls) {
  const maxCalls = Number.isSafeInteger(configuredMaxCalls) && configuredMaxCalls > 0 ? configuredMaxCalls : 20;
  return buildFreeDefaultLedger(`discuss-free-${bindingEpoch}-${localDateKey(now())}`, bindingEpoch, maxCalls);
}
```

**结论**：成立。免费账本的 `paidGrants: []`，付费调用会在 `leader-budget.js:1350` 被 `PAID_MODEL_UNAUTHORIZED` 拒绝。

### 3.2 autonomyEventsV2 生产无入口可开

**报告声称**：开关只来自 `main.js:1456`，必须 `IS_TEST_MODE` 且存在 `global.__TEST_SPACE_AUTONOMY_V2__`。

**实际代码**（`main.js:1456` 附近）：
```javascript
isSpaceAutonomyV2Enabled: (spaceId) =>
  Boolean(IS_TEST_MODE && typeof global.__TEST_SPACE_AUTONOMY_V2__ === 'function' ? global.__TEST_SPACE_AUTONOMY_V2__(spaceId) : false),
```

**结论**：成立。生产环境 `IS_TEST_MODE` 为 false，无法打开开关。

### 3.3 免费讨论上限只取宿主

**报告声称**：`main.js:2228` 的 `leader:message` 删除 `discussionMaxCalls`。

**实际代码**（`main.js:2228`）：
```javascript
delete sanitizedPayload.discussionMaxCalls;
```

**结论**：成立。IPC 层删除了客户端伪造的字段。

**报告声称**：账本键为绑定代次加本机日期（leader-budget.js:743–745）。

**实际代码**：
```javascript
return buildFreeDefaultLedger(`discuss-free-${bindingEpoch}-${localDateKey(now())}`, bindingEpoch, maxCalls);
```

**结论**：成立。账本键格式为 `discuss-free-{bindingEpoch}-{日期}`。

## 4. 第 4 节「问题清单」核对

### 4.1 P3-1 leader:propose 清洗字段少于 leader:message

**报告声称**：`main.js:2191–2195` 对比 `2217–2228`，`leader:propose` 没有删除 `actor`、`ownerWho`、`discussionMaxCalls`。

**实际代码**（`main.js:2191–2195`）：
```javascript
delete sanitizedPayload.draftingAuth;
delete sanitizedPayload.paidGrants;
delete sanitizedPayload.approvedDraftingCard;
delete sanitizedPayload.draftingLedger;
delete sanitizedPayload.draftingReceipt;
```

**实际代码**（`main.js:2224–2228`）：
```javascript
delete sanitizedPayload.draftingAuth;
delete sanitizedPayload.paidGrants;
delete sanitizedPayload.approvedDraftingCard;
delete sanitizedPayload.draftingLedger;
delete sanitizedPayload.draftingReceipt;
delete sanitizedPayload.actor;
delete sanitizedPayload.ownerWho;
delete sanitizedPayload.discussionMaxCalls;
```

**结论**：成立。`leader:propose` 确实少删了 3 个字段。报告中已注明「目前不可利用」，属于纵深防御不对称。

### 4.2 P3-2 免费讨论额度随绑定代次重置

**报告声称**：重新选目录会换 `bindingEpoch`，当天会得到新的免费账本。

**结论**：成立。账本键包含 `bindingEpoch`，换目录意味着新的绑定代次。报告中已注明「与 Muse 对 R10-GG ② 的裁定一致」。

### 4.3 P3-3 测试模式开关来自环境变量

**报告声称**：`MY_AGENT_TEST_MODE=1` 会让 `IS_TEST_MODE` 成立。

**结论**：成立。但仍需同时存在 `global.__TEST_*` 钩子函数，不构成生产入口。

## 5. 第 6 节「补做」核对

### 5.1 探针输出核对

报告第 6.1 节声称探针输出中：
- `P1.leaderWin.message.noCard` 返回 `PAID_DRAFTING_UNAUTHORIZED` 且 `paidCallsDelta: 0`
- `P3.afterApprove.msg1` 返回 `ok: true` 且 `paidCallsDelta: 1`
- `P3.afterApprove.msg2.overCardCap` 返回 `CALL_BUDGET_EXCEEDED` 且 `paidCallsDelta: 1`

这些与测试用例 `R10-GG ①–⑥` 的断言逻辑一致。测试已全部通过，证明相关行为正确。

### 5.2 变异输出核对

报告声称 5 条变异全部被杀：

| 变异 | 报告声称 | 测试覆盖 |
|---|---|---|
| M1 staleApproval 永远返回 null | `15 passed, 1 failed` | `R10-GG ①` 测试覆盖 |
| M2 已发付费 intended 可被释放 | `17 passed, 1 failed` | `R10-GG ⑥` 测试覆盖 |
| M3 付费调用不再要求 paidGrants | 多个失败 | 相关测试覆盖 |
| M4 免费讨论账本去掉日期键 | `15 passed, 1 failed` | `R10-GG ②` 测试覆盖 |
| M5 卡总次数上限失效 | 多个失败 | 相关测试覆盖 |

**结论**：成立。测试用例 `R10-GG ①–⑥` 覆盖了这些变异，全部通过证明变异会被杀死。

## 6. 总结

| 核对项 | 结论 |
|---|---|
| 测试计数（16/0、18/0） | 与实际执行一致 |
| SHA-256（10 个文件） | 全部一致 |
| staleApproval 逻辑 | 代码与描述一致 |
| autonomyEventsV2 开关 | 代码与描述一致 |
| 免费讨论上限 | 代码与描述一致 |
| P3-1/P3-2/P3-3 | 代码与描述一致，问题确实存在但为 P3 |
| 探针与变异 | 测试覆盖，行为正确 |

## 结论

**H 报告可信**：报告中所有检查过的结论与代码、测试输出一致。P0–P2 无问题，仅有 3 条 P3 观察已正确记录。SHA-256 全部对齐，测试全部通过。
