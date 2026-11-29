# R11-I1G 移交：可信摘要不得盖过复算、深层夹带即拒、toolId 精确匹配、反向矛盾

本行只修 I1FR 复核（docs/review-r11-i1f.md 第 1–2 节）四条，不碰 main.js / project/run.js / test/integration.js /
project/role-publish-host.js / project/role-integration.js。

## 1. 四条修法

### ① 直接摘要不得盖过复算（project/role-run.js `readTrustedProposal`）

- 现在**无条件**执行 `fingerprintProposalEvidence(raw.evidence)` + `buildTrustedProposal({ evidence, tasks })`，
  摘要只作为宿主自己的读数参与逐字段核对。
- 摘要字段集固定为 `policyVersion / tier / fastTrackKind / dispatchAllowed / needsCompletion /
  requiresSerialByOpaqueDependency`，任一不等 → `CLASSIFICATION_CONFLICT`，附
  `reason: 'TRUSTED_SUMMARY_CONFLICT'`、`mismatchedFields`、`summary`、`recomputed`；不出卡、不写待批位。
- 零任务提案（`tasks.length === 0`）不产生分级（旧行为允许空清单），`trusted: null`；这类卡没有提案指纹，
  批准入口仍然拒批。
- 受控夹具同步改成只交 `evidence`（`test/r11-role-run.js` 的 `defaultTrustedProposal(dir)` 在夹具目录里真实写
  `src/a.js`、`src/b.js`、`src/shared.js` 并计算 sha256），不再有绕过复算的入口。

### ② 深层字段失败即拒（project/role-host-evidence.js / project/role-run.js）

- `findForbiddenTaskField` 到 `maxDepth` 仍遇到容器（对象/数组）时返回 `{ limitExceeded: true, path }`，
  不再当「没命中」；调用方报 `FORBIDDEN_PAYLOAD_FIELD` + `reason: 'TASK_NESTING_LIMIT_EXCEEDED'`。
- `title / moduleId / role / stage` 必须是字符串，否则 `INVALID_TASKS`（带 `field`）；`title` 允许空串，
  其余 trim。

### ③ 显式 toolId 精确匹配（project/role-host-evidence.js `verifyAdapterEvidence`）

- 写了 `toolId` 就只按 `toolId` 查目录；查不到 → `ADAPTER_NOT_INSTALLED` +
  `reason: 'ADAPTER_TOOL_NOT_FOUND'`（回执带 `toolId`、`model`），不再按模型回退。
- 只有缺 `toolId` 时才按 `model` 查；命中后仍然要过 `admittedToolIds`（`ADAPTER_NOT_ADMITTED`）与家族一致性。

### ④ 反向矛盾报冲突码（project/role-run.js `approvePlan`）

- 派发闸门提前到「复算结论」判定之前求值：`dispatchExplicitlyAllowed = gate.ok && gate.classification.dispatchAllowed === true`。
- `!freshDispatch && dispatchExplicitlyAllowed` → `CLASSIFICATION_CONFLICT`，`reason: 'DISPATCH_EVIDENCE_CONFLICT'`，
  `trustedDispatchAllowed: false`、`dispatchAllowed: true`、`dispatchClassification`、`classification`；不批、不认领。
- 只有「复算 false 且派发证据不是明确 true」才落 `DISPATCH_NOT_ALLOWED`（附 `dispatchVerdict`）。

## 2. 测试

| 命令 | 结果 |
| --- | ---: |
| `node test/r11-role-host-evidence.js` | **22 passed, 0 failed**（原 18，新增 4） |
| `node test/r11-role-run.js` | **62 passed, 0 failed**（原 58） |
| `npm test` | **828 passed, 0 failed**（原 824） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **45 passed, 1 failed, 7 skipped** |

新增回归（test/r11-role-host-evidence.js）：

1. 「宿主摘要不得盖过复算」：`supportsFileListing:false` 的证据 + `dispatchAllowed:true` 的摘要 → `CLASSIFICATION_CONFLICT`，
   `mismatchedFields` 含 `dispatchAllowed`，`recomputed.dispatchAllowed === false`，无待批卡。
2. 「深层夹带失败即拒」：第 7 层对象与第 7 层数组（`title` 夹带）都报 `TASK_NESTING_LIMIT_EXCEEDED`；浅层仍报
   `FORBIDDEN_PAYLOAD_FIELD`；`title` 为对象/数组/数字/布尔 → `INVALID_TASKS`。
3. 「toolId 精确匹配」：`toolId:'absent-cli'` + 已装 codex 的模型 → `ADAPTER_NOT_INSTALLED / ADAPTER_TOOL_NOT_FOUND`。
4. 「反向矛盾」：任务写 `vendor/elsewhere.js`（复算拒绝派发）→ 批准报 `CLASSIFICATION_CONFLICT / DISPATCH_EVIDENCE_CONFLICT`，
   `approvedPlanCard` 与 `planRun` 都保持 null。

role-run 侧连带修正：`defaultTrustedProposal(dir)` 改为只交证据；旧夹具补 `writes`（GF2 P1、GF3 P2-2/P2-3、M11、M14、
`makeMutantMergeRig`），因为分类器对无写集任务本就会给 `dispatchAllowed:false`。

## 3. 变异（/tmp 副本，基线 host 22/0、role-run 62/0）

| 变异 | host | role-run |
| --- | ---: | ---: |
| M1 摘要不比对复算（`mismatched = []`） | 21 / 1 | — |
| M2 遍历超限当没命中（返回 null） | 21 / 1 | — |
| M3 去掉文本字段类型校验 | 21 / 1 | — |
| M4 toolId 查不到按模型回退 | 21 / 1 | — |
| M5 反向矛盾不报冲突码（`if (false && ...)`） | 21 / 1 | 61 / 1 |

五条全部被捕获；变异后逐条还原，随后复跑基线确认 22/0 与 62/0。

## 4. 集成唯一红

`R11-G2` 第 6 步仍是 `CLASSIFICATION_INCOMPLETE / PROPOSAL_EVIDENCE_MISSING`：`project/run.js:3125` 只注入了
`getAdmissionConfig`，没有可信提案证据源；属 I4 范围，预期 45/1/7 不变。

## 5. 未做的事

- 未跑任何 git 命令，未读 `.env`，未拦截 git，未屏蔽或跳过任何测试。
- 未改 I1G 允许列表之外的文件。
