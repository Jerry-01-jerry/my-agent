# R11-I1F 交付：可信提案强制、跨源冲突与证据指纹加固

执行人：DeepSeek（DSH · DeepSeek V4.1 Flash · High，回 I1 原会话）
依据：`docs/review-r11-i1.md` 第 1–3 节；`tasks/BOARD.md` R11-I1F 行。
未跑任何 git 命令，未读 `.env`，未拦截 git，未跳过/屏蔽任何测试。
没有改 `main.js`、`project/run.js`、`test/integration.js`、`project/role-publish-host.js`、`project/role-integration.js`。

## 1. 结论

| 项 | 结果 |
| --- | --- |
| `node test/r11-role-host-evidence.js` | **18 passed, 0 failed** |
| `node test/r11-role-run.js`（已含上者） | **58 passed, 0 failed** |
| `npm test` | **824 passed, 0 failed** |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **45 passed, 1 failed, 7 skipped** |
| 独立探针（I1R 六条中属本行的五条） | **5 passed, 0 failed** |
| 手工变异（/tmp 副本，基线 host 18/0） | 6 条，全部被回归捕获 |

集成唯一失败仍是 `R11-G2` 第 6 步，现在报 `CLASSIFICATION_INCOMPLETE / PROPOSAL_EVIDENCE_MISSING`：生产装配点 `project/run.js:3125` 仍只注入 `getAdmissionConfig`，没有 `getTrustedProposal` 与完整提案证据。归因与 I1R 相同（I4 行范围），预期 45/1/7 保持不变。

## 2. 五条缺口与修法

### ① 批准必须有可信提案（`project/role-run.js`）

`approvePlan` 在装配「已批卡」之前新增一段无条件复验：

- 卡上必须有 `proposalEvidenceFingerprint` 且 `classification` 是普通对象，否则 `CLASSIFICATION_INCOMPLETE / PROPOSAL_EVIDENCE_MISSING`；
- `getTrustedProposal` 未注入 → `TRUSTED_PROPOSAL_PROVIDER_MISSING`；
- `readTrustedProposal` 用**卡上的任务**重算（`buildTrustedProposal` 或宿主自算摘要 + 证据），指纹不一致 `STALE_REVISION / PROPOSAL_EVIDENCE_CHANGED`；
- 选角、适配器指纹分别比对，变化报 `VENDOR_SELECTION_CHANGED` / `ADAPTER_EVIDENCE_CHANGED`；
- 卡的 `dispatchAllowed` 与复算值不同 → `CLASSIFICATION_CHANGED`。

只接一个返回 `true` 的 `getDispatchEvidence` 不再能放行：提案侧没有宿主证据，第一条就拒。

### ② 重算分级 `dispatchAllowed !== true` 与冲突码

- 复算结论本身不是 `true` → `CLASSIFICATION_INCOMPLETE / DISPATCH_NOT_ALLOWED`，回执带 `classification`、`needsCompletion`。
- 复算 `true`、而批准时的派发证据**明确写了** `dispatchAllowed:false` → `CLASSIFICATION_CONFLICT / DISPATCH_EVIDENCE_CONFLICT`，回执同时给 `trustedDispatchAllowed:true`、`dispatchAllowed:false` 与 `dispatchClassification`。
- 只看得到「字段缺失/非 true」时不能假装成矛盾：`resolvePlanDispatchGate` 的回执新增 `dispatchVerdict`（`missing` / `not-true` / `explicit-false`），只有 `explicit-false` 才升级成冲突码；缺字段仍是证据不完整，继承来的字段仍是 `missing`。这条差异有正反两个回归。

### ③ 嵌套自报字段（`project/role-run.js` + `project/role-host-evidence.js`）

- `ROLE_SPLIT_TASK_KEYS` 移除 `'vendor'`。
- `normalizeRoleSplitTasks` 在长度校验后先跑 `findForbiddenTaskField(tasks)`：深度优先、只走自有键、最多 6 层，命中 `vendor/vendors/vendorId/vendorSelection/vendorSelectionInput/family/modelFamily/tier/classification/classificationInput/dispatchAllowed/needsCompletion/fastTrackKind/policyVersion/verifiedAdapters/admissionSummary` 一律 `FORBIDDEN_PAYLOAD_FIELD`，回执给 `field` 与 `path`（如 `tasks[0].meta.selection.vendor`）。
- 先查自报字段再查未知字段：`{taskId, vendor}` 报的是禁用字段而不是 `INVALID_TASKS`，渲染端能看懂该删什么。
- 原型上的同名键不算自有字段，不误伤（有对照）。

### ④ 指纹纳入真实内容哈希与分类输入

`fingerprintProposalEvidence` 现在：

- 接受 `baselineFiles` 为字符串或 `{path, sha256}`，强制 64 位十六进制；要么每个文件带 `sha256`，要么给 `baselineTreeHash`（允许 `sha256:` 前缀），两者都没有 → `INVALID_HOST_EVIDENCE`，`missing: ['baselineContentHash']`；
- 指纹载荷新增 `baselineFiles[].sha256`、`baselineTreeHash`、`acceptanceItems`、`aliases`；
- 只改一个基线文件的字节（`module.exports = 1` → `2`）指纹必变；`acceptanceItems`、`aliases`、整树哈希变化都有独立断言。

`buildTrustedProposal` 传给分类器的 `baselineFiles` 仍是规范化后的路径数组，分类器行为不变。

### ⑤ 选中的角色/贡献者必须绑定已准入实装

`verifyAdapterEvidence` 用 `verifySelectedAdapters` 的 `verifiedAdapters` 建 `admittedToolIds`，每个选角成员命中的目录条目若 `toolId` 不在其中 → `ADAPTER_NOT_INSTALLED / ADAPTER_NOT_ADMITTED`（带 `roleId`、`group`、`toolId`）。目录里有条目但没实装、实装但没准入，都不能当分工证据。

### compact 其余三字段与拒绝路径

`compact` 的 `policyVersion/tier/fastTrackKind/needsCompletion` 全部只认 `Object.hasOwn`：缺省分别 `null/null/null/false`。新增回归同时覆盖批准摘要（已批卡 `dispatchEvidence`）与拒绝回执（`dispatchClassification`），并把四个字段放在证据对象原型上，两条路径都不许泄入。

## 3. 附加接口变化

- `readTrustedProposal` 支持宿主直接交「自己算好的分级摘要 + 证据」（`{ classification, evidence }`），与「只交证据由控制器复算」走同一套证据指纹与字段校验（`normalizeTrustedClassification`：`dispatchAllowed`/`needsCompletion` 必须是自有布尔，`policyVersion` 非空串，`tier`/`fastTrackKind` 必须自有且允许 `null`）。生产宿主可以用前者，避免控制器重复跑分类器。
- `ROLE_HOST_EVIDENCE_VERSION = 'r11-i1.2'`；新增导出 `FORBIDDEN_TASK_FIELDS`、`findForbiddenTaskField`、`normalizeTrustedClassification`。

## 4. 手工变异（自己在 /tmp 副本里改源码后跑）

基线：`node test/r11-role-host-evidence.js` → 18 passed, 0 failed。每条单独还原后再改下一处。

| 变异 | 通过 / 失败 | 首要捕获点 |
| --- | ---: | --- |
| M1 去掉「卡上必须有提案指纹与分级」硬拒 | 17 / 1 | ① 批准必须有可信提案 |
| M2 冲突判定一律降级成 `missing` | 16 / 2 | ② 跨源矛盾；compact 拒绝路径 |
| M3 跳过 `findForbiddenTaskField` | 17 / 1 | ③ 嵌套自报厂商 |
| M4 指纹只留路径、不带内容哈希 | 16 / 2 | ④ 字节变化必须改指纹 |
| M5 不查 `admittedToolIds` | 17 / 1 | ⑤ 选中工具未准入 |
| M6 `compact` 改回读原型 | 16 / 2 | compact 四字段原型回归；既有「compact 读原型」自检 |

（M4 那一轮因为上一处变异未还原，连带 ③ 报红；单独还原后 ③ 恢复绿，计入的是最终稳定读数。）

## 5. 独立探针

按 I1R 第 4 节的六条失败复跑，属本行的五条已转绿（**5 passed, 0 failed**）：无提案证据仍获批、提案分级 false 仍获批、嵌套厂商穿过入口、字节变化未改指纹、选中工具未绑定实装。第六条「正文被提升为回显」按 I1R 归 I4：`verifyActualEcho` 只读 `response.echo` 自有对象，拒绝 `request-backfill`/`requested-model` 与 `source !== 'adapter-response'`，但「调用方把写手正文解析成 `response`」这一层必须在 I4 的传输边界堵，本行不碰写手调用链。

## 6. 集成失败归因（不变）

`R11-G2` 第 6 步：夹具注入准入、成功出卡，`project/run.js:3125` 建控制器只注入 `getAdmissionConfig`。I1F 之后拒批码从 `EVIDENCE_PROVIDER_MISSING` 变成 `PROPOSAL_EVIDENCE_MISSING`，同一根因：宿主没有可信提案证据源。I4 必须：

1. 在 `project/run.js` 注入 `getTrustedProposal`（`buildTrustedProposal` + `collectAdapterCatalogEntries` + `verifyAdapterEvidence`，证据由宿主自己采）与 `getDispatchEvidence`；
2. 把 G2 夹具的 `a.js/b.js` 改成带模块声明的真实树，否则分类本就是 `dispatchAllowed:false`；
3. 集成回到 46/0/7。

## 7. 测试改动

- `test/r11-role-host-evidence.js`：13 → **18** 条。新增 ① 可信提案强制、② explicit false/缺字段两条路径、③ 嵌套厂商三层、④ 内容哈希/acceptanceItems/aliases/树哈希四组、compact 原型（批准 + 拒绝）。
- `test/r11-role-run.js`：12 个控制器夹具补 `getTrustedProposal`（与 `getDispatchEvidence` 配套，否则准入开启后提案卡没有可信分级）；`makeI2GateRig` 同样补；I2 ① 的 `dispatchAllowed:false` 用例改成期望冲突码；M23 变异体同时拆掉 gate 与冲突检查两道（只拆一道会被另一道拦住，探针测不到变异）。
