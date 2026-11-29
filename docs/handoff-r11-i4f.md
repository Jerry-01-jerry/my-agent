# R11-I4F 交付说明（DeepSeek）

## 起因

I4 交付后经复核（`docs/review-r11-i4.md`）判「未闭合」，两条都是实证缺口：

1. 计划卡出了以后改基线文件内容（`a.js` 从 `A0` 改成别的），批准照样成功并给出新认领号——宿主提案缓存键只有绑定代次/模式修订/任务写集/goal，基线内容根本不参与，缓存把旧证据原样复用了。
2. 准入开启但正式代码从没调过 `collectAdapterCatalogEntries`，卡面 `vendorSelectionFingerprint` / `adapterEvidenceFingerprint` 都是 `null`；控制器只在「两组都有」时才做绑定，两侧同为 `null` 时被当成「一致」而放行，等于空证据也能批。

另外复核还点了四条更细的：`markPlanDispatched` 命中 claimId 就忽略调用参数里的 `planId/revision`；自有 `toolId: undefined` 被当成「没写」而按模型回退；同家族点名 tool-A、实装选中 tool-B 仍算绑定成功；回显兼容默认仍从正文取、批量入口不传每项 `transport`，导致两张单验能过的真凭证进批量立刻 `ECHO_TRANSPORT_MISSING`。

I4R 本人 5 条变异里 3 条在原专项里漏网（跳过独立选角指纹、跳过独立实装指纹、包装器用请求模型覆盖传输回显），`probe.js` 只过 2/6。

## 改了什么

### ① 基线变化必须拒批（`project/run.js`、`project/role-host-evidence.js`）

- 新增 `readBaselineFiles(root)`：走宿主自己的 `walkProjectFiles`，逐文件算 `sha256`，返回 `{ files, truncated, treeHash }`，`treeHash = fingerprintOf([[path, sha256], ...])`。
- `hostProposalFor` 每次先读基线，**缓存键追加 `baseline.treeHash`**；`buildHostProposalEvidence({ ..., baseline })` 复用这份已读基线，不重复扫盘。
- 出卡后改内容 → 缓存键变 → 重新构建 → `proposalEvidenceFingerprint` 变 → `approvePlan` 报 `STALE_REVISION` / reason `PROPOSAL_EVIDENCE_CHANGED`，不写已批卡、不发认领号；把字节放回去后同一张卡又能批（G2 里两个方向都断言了）。

### ② 选角与实装两组必须齐全（`project/run.js`、`project/role-host-evidence.js`、`project/role-run.js`）

- `buildRoleVendorEvidence({ registry, installedAdapters, requiredAdapters, catalogs, descriptors })`：目录取 `collectAdapterCatalogEntries()`，与 `installedAdapters` 取交集得「可派且已装」；家族不足三种直接报 `SELECTION_ADAPTER_FAMILIES_INSUFFICIENT`，目录为空报 `SELECTION_ADAPTER_CATALOG_EMPTY`。按家族排序取前三，`writers/testers/reviewers` 各占一组，`registryEntries` 由 `{id: family, aliases: [model]}` 现造。
- `run.js` 增 `roleSplitAdmissionConfig()`（复用 `deps.getRoleSplitAdmissionConfig` 与测试钩子）与 `hostVendorEvidence()`；`getTrustedProposal` 交出 `evidence + classification + vendorSelection + adapterEvidence`，采不到就抛（fail-closed）。
- `readTrustedProposal` 现在把显式 `null` 当「没采到」而不报错：卡照出、指纹留 `null`；批准侧新增「两组必填」，`missingGroups` 任一非空 → `SELECTION_ADAPTER_UNBOUND` / reason `SELECTION_ADAPTER_EVIDENCE_MISSING`，带 `missing` 清单。
- 原有「绑定指纹」检查保留，reason `SELECTION_ADAPTER_BINDING_EVIDENCE_MISSING` 只留给「两组都在、但绑定算不出来」的窄场景。

### ③ 成对绑定精确到工具（`project/role-tests.js`、`project/role-host-evidence.js`）

- `selectRoleVendors` 规范化保留 `toolId`（contributors 同改），否则绑定退化成「同家族随便哪个工具都算对上」。
- `bindSelectionToAdapterEvidence` 新增 `SELECTION_ADAPTER_MISMATCH` / reason `SELECTION_TOOL_MISMATCH`，带 `selectionToolId` / `adapterToolId`。
- `readOptionalToolId` 改用 `Object.hasOwn`：只有键真不存在才允许按模型匹配；自有 `toolId: undefined` 与空串/空白/数字/null 一样按 `ADAPTER_NOT_INSTALLED` / `ADAPTER_TOOL_INVALID` 拒。

### ④ 派发参数必须核对（`project/role-run.js`）

`markPlanDispatched` 命中 `claimId` 且调用方给了 `planId`/`revision` 时逐字比对，不符 → `STALE_CONTEXT` / reason `DISPATCH_CLAIM_ARGUMENT_MISMATCH`，状态停在 `claimed`，不写 `startedAt`。

### ⑤ 回显严格化（`project/role-host-evidence.js`）

- `verifyActualEcho` 的 `requireHostTransport` 默认改为 `true`；要兼容必须显式写 `false`（测试里 15 处显式写了）。
- `verifyActualEchoBatch` 逐项读 `item.transport`（没写才回退到批级），两把真凭证对调会报 `TRANSPORT_CALL_MISMATCH`。
- 传输凭证与正文矛盾一律拒：`model` 不同报 `ECHO_CONTEXT_MISMATCH` / `TRANSPORT_CONFLICT`（field `model`），工具不同 field `toolId`。

### ⑥ 回归与变异

- `test/r11-role-run.js`：新增「两组同空」「点名工具与实装不符」「派发参数不符」三条回归；变异探针扩到 **16 条（M20–M35）**，其中 M29–M35 为本行新增：选角规范化丢 `toolId`、跳过独立实装指纹、请求模型覆盖传输回显、跳过两组必填、派发忽略调用参数、绑定只比家族不比工具、基线树哈希不算内容。
- `test/r11-role-host-evidence.js`：新增「自有 `toolId: undefined` 按显式无效拒」「批量严格默认 + 逐项凭证 + 凭证对调」「旧兼容必须显式写出」三条。
- `test/r11-role-integration.js`：新增第二窗负例③——同键已 `aborted` 时不给回执、不写盘、报 `PROJECT_LOCKED` 而不是「还在跑」。
- `test/integration.js`：G2 新增 6d（基线漂移拒批 → 放回字节后能批）；G2 准入夹具补三件 vendor 工具（`sandbox-writer:qoder` / `cli-reviewer:kiro` / `cli-reviewer:codebuddy`），让宿主真能从「已验收 ∩ 真实目录」里采出三种家族；`approvedSensitiveOps` 四输入沿用；`waitUntil` 超时报错附调用点（只加诊断，不放宽判据）。
- 变异计数：**16/16 全部被捕获**（`R11-I4 + I4F 变异探针：16/16`）。

## 计数

| 命令 | 结果 |
|---|---|
| `npm test` | 845 passed / 0 failed |
| `node test/r11-role-run.js` | 75 / 0 |
| `node test/r11-role-host-evidence.js` | 26 / 0 |
| `node test/r11-role-integration.js` | 71 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 46 / 0 / 7（串行 5 次同结果） |

## 残余风险

- 选角只按「家族排序取前三」这份默认策略，老板想要的家族偏好（比如必须 anthropic 当复核）当前表达不了；要等 I5 的选角界面落地再接。
- 基线上限 `MAX_BASELINE_FILES = 600`：超大项目会被截断，`baselineTruncated` 会如实上报，但截断后的树哈希只覆盖已读部分。
- 宿主提案缓存上限 8 条，超出后最旧条目被淘汰，命中率下降（只影响性能，不影响正确性）。
