# R11-I4 交付报告

## 起因

R11-I4 是「批准 → 同树证据」的收口行，要看板列出的三批移交全部闭合，而不是把失败断言调松：

1. **I2R 移交（派发前复验）**：真实写手启动前没有复验「当前已批卡 / 绑定 / 模式 / 认领」是否仍然一一对应。`markPlanDispatched` 只查认领记录存在就推成 `dispatched`，卡作废、换绑、改模式之后旧 `claimId` 仍能把写手放出去。
2. **I3FR 移交三条**：第二窗回读分支缺两条负例（同键 applying/aborted、伪造 `journalFormatVersion:1` 的 completed）；日志版本不受支持时回的是 `PROJECT_LOCKED`（看起来像目录被占）；`coordinator.waitMs` 与界面「正在发布，请稍候」的文案时长不同源。
3. **I1 / I1R / I1GR 移交**：`project/run.js` 只注入了 `getDispatchEvidence` 之外的半个证据源、`getTrustedProposal` 完全没接（G2 因此在 `CLASSIFICATION_INCOMPLETE` 处红）；G2 夹具是空目录（改期望消红的路子被明确禁止）；分段回显包装层没接；回显依旧可以靠写手正文自称 `source:'adapter-response'` 伪造；双窗 `approvedSensitiveOps` 四种输入没回归；`integration.js:827` 采样偶发只看到 1 条指派；`verifyAdapterEvidence` 把「toolId 字段缺失」与「显式空串/数字/null」混为一谈；选角与实装证据没有成对绑定。

此外，本行必须让集成从 45/1/7 回到 **46/0/7**，并给出变异计数。

## 改了什么

未运行任何 git 命令（`npm test` 内部的临时 git 仓库除外），未读取 `.env`，未屏蔽/跳过任何测试。**没有新增看板文件清单之外的文件**：宿主证据构造器最终并回 `project/role-host-evidence.js`（中途曾以独立文件写过，交付前已合并删除）。

### 1. `project/role-run.js`（批准与派发）

- **派发前复验**：新增 `verifyDispatchPreconditions(rec)`，逐项核对 `getBinding()` 仍可用、模式仍允许、`bindingEpoch`/`modeRevision` 与认领时一致、`approvedPlanCard` 仍在且 `planId`/`revision`/`claimId`/`planRunKey(card)` 与认领记录完全一致；任何不符返回 `STALE_CONTEXT` + `reason:'DISPATCH_CONTEXT_MISMATCH'`（带 `mismatched`/`claimId`/`claimKey`/`expected`/`claim`），绑定没了报 `DISPATCH_BINDING_MISSING`，模式不允许报 `DISPATCH_MODE_NOT_ALLOWED`。
  `markPlanDispatched` 在 `state !== 'dispatched'` 时先跑它，失败原样返回，**不写 `dispatched`、不置 `startedAt`**。
- **选角×实装成对绑定**：`readTrustedProposal` 在两份证据都在时调 `bindSelectionToAdapterEvidence`，产出 `selectionAdapterBinding`；`proposePlan` 把 `selectionAdapterBindingFingerprint` 写进卡面；`approvePlan` 比对卡面与复算值，缺一侧 → `SELECTION_ADAPTER_UNBOUND`（`SELECTION_ADAPTER_BINDING_EVIDENCE_MISSING` / `..._MISSING_ON_CARD`），两边都有但不等 → `SELECTION_ADAPTER_MISMATCH`（`SELECTION_ADAPTER_BINDING_CHANGED`）。
  **顺序调整（有意为之）**：该比对被前移到「两份指纹各自比对」之前，这样缺证据时报的是「没成对」而不是泛泛的 `ADAPTER_EVIDENCE_CHANGED`/`VENDOR_SELECTION_CHANGED`；两处指纹比对仍在其后，没有放宽任何一条。
- `PUBLISH_WAIT_MS` 由 `role-integration` 引出并作为 `createBindingPublishCoordinator` 的默认 `waitMs`（③ 同源）。

### 2. `project/role-execution.js`（新）

编排「批准 → 同树证据」的六阶段：`dispatch`（`markPlanDispatched` 失败即原样返回）→ `plan`（`planExecutionWaves`）→ `writers`（每波并发，任一失败 `WRITER_FAILED`/`WRITER_THREW` 整轮中止）→ 波内 >1 任务跑 `checkPostFreezeNewEdges`（冲突 → `DELTA_APPROVAL_REQUIRED`/`FREEZE_CONFLICT`，禁止并写出）→ `scope`（可选冻结 + `verifyFrozenCandidateScope`）→ `release`（`verifyReleaseEvidence`，**步数一律用宿主 `hostExpectedSteps` 覆盖证据自报**）。
另含 `createExecutionEchoInvoker`（D/F 分段调用包装：调底层 `invoke`，用返回的 `meta` 交宿主 `registry.record` 造凭证，正文不参与）。

### 3. `project/role-host-evidence.js`

- `ROLE_HOST_EVIDENCE_VERSION` → `r11-i4.1`；新增 `HOST_PROPOSAL_VERSION` 与宿主编排用的证据构造器 `buildHostProposalEvidence`（基线清单与逐文件 `sha256` 现扫真实目录、`buildDependencyGraph` 现建图、真实 Node 适配器判模块归属、测试指纹只认 `package.json#scripts.test`、分级只调 `classifyProjectPlan` 现算）。
- `readOptionalToolId`：字段缺失 → 按模型匹配；**显式**空串/纯空白/数字/null → `ADAPTER_NOT_INSTALLED` + `reason:'ADAPTER_TOOL_INVALID'`；写了但实装里没有 → `ADAPTER_TOOL_NOT_FOUND`。
- `verifyAdapterEvidence` 返回值新增 `selected`（每成员的 roleId/group/toolId/model/family），供绑定比对。
- 新增 `bindSelectionToAdapterEvidence`、宿主传输凭证三件套 `createHostEchoTransport` / `createHostTransportRegistry` / `isHostEchoTransport` / `resolveEchoFromTransport`；`verifyActualEcho` 增加 `transport`/`requireHostTransport`：没有凭证（严格模式）→ `UNKNOWN_VENDOR`/`ECHO_TRANSPORT_MISSING`；凭证不是宿主造的 → `ECHO_TRANSPORT_UNTRUSTED`；凭证与本次调用不符 → `ECHO_CONTEXT_MISMATCH`/`TRANSPORT_CALL_MISMATCH`；**凭证与正文矛盾一律拒**（`TRANSPORT_CONFLICT`，`field:'model'|'toolId'`）。

### 4. `project/role-publish-host.js`

`executeProductionPublish` 的 `PROJECT_LOCKED` 分支最前面先看 `coordinator.journal.inspectFormatVersion()`，`valid === false` 直接返回 `BLOCKER.JOURNAL_VERSION_UNSUPPORTED`（`waited:false`、带 `unsupportedRecords`），不再进等待。

### 5. `project/role-integration.js`

`PUBLISH_WAIT_MS = 5000` 导出；`PUBLISH_IN_PROGRESS` 文案改用同一常量（「已等 ${waitMs/1000} 秒未出结果」），并回 `waitedMs`。

### 6. `project/run.js`

- 建控制器前加 `hostProposalCache`（上限 8）与 `hostProposalFor({binding,modeState,tasks,goal})`（键含 `bindingEpoch`/`modeRevision`/任务写集/`goal`，任务为空直接 `trusted:null`）。
- 注入 `getTrustedProposal`（交**证据**，由控制器复算；宿主自己算的摘要只作为摘要比对对象）与 `getDispatchEvidence`（作用域取**活值**，`planId`/`revision` 必须对得上当前待批卡，卡不在就 `null`）。

### 7. 测试

- `test/r11-role-run.js`（68 → **70**）：`R11-I4 ①` 派发前复验四场景（换绑/绑定消失/改模式/独立模式清卡）、`②` 编排器六阶段、`③` 宿主传输凭证、`④` 分段包装接 `verifyActualEcho`、`⑤` 控制器兜底；变异探针从 7 条扩到 **9 条（M20–M28）**。
- `test/r11-role-host-evidence.js`（22 → **24**）：`toolId` 显式无效值四值、选角与实装成对绑定（含家族不符）。
- `test/r11-role-integration.js`（68 → **70**）：I3FR ① 两条负例（真实 `createProjectLockManager` 被占 + 同键伪造 `journalFormatVersion:1` 的 completed）、日志版本不认时不进等待。
- `test/integration.js`：G2 夹具补真实小项目树（`package.json` + `scripts.test` + `a.js`/`b.js`/`test.js`，projB 同构），预算卡与 6c 的任务补 `writes`（分级才能真的 `dispatchAllowed:true`；预算数按任务数算，补写集不改任何卡面数字，**没有改任何期望值**）；双窗 `approvedSensitiveOps` 补缺省/对象/字符串/数组四种输入（缺省 `MISSING`、对象与字符串 `NON_ARRAY`、数组只回放同一张回执，`applyCalls` 恒为 1）；`:827` 普通负责人双窗用例采样改 `readMainUi()` + `waitUntil` 原子轮询（15s，等到 3 指派 / 3 回复 / 1 汇总落齐）。
  另：`waitUntil` 超时报错追加调用点栈（只增诊断信息，不收窄判据）；在此期间发现并修掉了 `readMainUi` 里模板字符串少一个 `)`（渲染端 `SyntaxError: Unexpected end of input`）——那是本行自己写坏的，已修。

### 8. `tasks/BOARD.md`

仅把 `R11-I4` 行状态由 `可做` 改为 `待验收`。

## 移交项闭合对照

| 移交 | 落点 |
|---|---|
| I2R：派发前复验 | `role-run.js` `verifyDispatchPreconditions` + `markPlanDispatched`；回归 `R11-I4 ①` |
| I3FR ①：第二窗两条负例 | `test/r11-role-integration.js` 两条 `R11-I4 第二窗回读负例` |
| I3FR ②：版本码 | `role-publish-host.js` `JOURNAL_VERSION_UNSUPPORTED` |
| I3FR ③：waitMs 对齐 | `role-integration.js` `PUBLISH_WAIT_MS` + 文案同源 |
| I1 ①：注入两个证据源 | `run.js` `getTrustedProposal` / `getDispatchEvidence` + `role-host-evidence.js` `buildHostProposalEvidence` |
| I1 ②：G2 真实树、回到 46/0/7 | `test/integration.js` G2 夹具 + 补 `writes` |
| I1 ③：分段包装接回显 | `role-execution.js` `createExecutionEchoInvoker`；回归 `R11-I4 ④` |
| I1R ①：宿主传输凭证 | `role-host-evidence.js` 凭证三件套 + `verifyActualEcho` 严格模式；`R11-I4 ④` 负例 |
| I1R ②：双窗四输入 | `test/integration.js` `opsInputs` 循环 |
| I1R ③：`:827` 偶发 | `readMainUi` + `waitUntil`；串行 5 次全绿 |
| I1GR ①：toolId 显式无效值 | `readOptionalToolId` + `R11-I4 toolId 显式无效值` |
| I1GR ②：选角×实装成对 | `bindSelectionToAdapterEvidence` + `approvePlan` 兜底 + `R11-I4 ⑤` |

## 实跑计数（Node v24.22.1，`env -u ELECTRON_RUN_AS_NODE` 跑集成）

| 命令 | 结果 |
|---|---|
| `npm test` | **839 passed, 0 failed** |
| `node test/r11-role-run.js` | **70 passed, 0 failed** |
| `node test/r11-role-host-evidence.js` | **24 passed, 0 failed** |
| `node test/r11-role-integration.js` | **70 passed, 0 failed** |
| `node test/r9-isolation.js` | **1 passed, 0 failed** |
| `npm run test:integration` | **46 passed, 0 failed, 7 skipped**（串行连跑 5 次，五次全同） |

## 变异计数

**套内探针（`test/r11-role-run.js`「R11-I4 变异探针」）**：先断言真实实现全 false，再逐条注入变异断言必须被抓，末尾打印计数。

```
  R11-I4 变异探针：9/9 条全部被捕获（M20–M28）
```

| 变异 | 注入点 | 期望被哪条抓 |
|---|---|---|
| M20 派发闸门不看复验 | `role-execution.js` `if (!dispatched \|\| dispatched.ok !== true)` → `if (false)` | `R11-I4 ②` |
| M21 写手失败也继续 | `if (failed.length > 0)` → `if (false)` | `R11-I4 ②` |
| M22 同波不复算新边 | `if (waveTasks.length > 1)` → `if (false)` | `R11-I4 ②` |
| M23 证据自报步数优先 | 用 `release.tests.totalSteps` 覆盖 `expectedSteps` | `R11-I4 ②` |
| M24 正文自称回显当凭证 | `meta` 回落到 `raw.response.echo` | `R11-I4 ③` |
| M25 派发前不复验 | `if (!pre.ok) return pre` → `if (false)` | `R11-I4 ①` |
| M26 忽略获批追加步数 | `extra = 0` | `R11-I4 ③` |
| M27 空 toolId 回退按模型查 | `readOptionalToolId` 的 `typeof raw !== 'string' \|\| !raw.trim()` → `false` | `R11-I4 toolId 显式无效值` |
| M28 选角错配当已绑定 | `missing.push(...)` → `bound.push(...)` | `R11-I4 选角与实装成对绑定` |

**独立副本变异（`/tmp/r11i4-copy`，测试完毕已清理）**：基线 `70/0` + `70/0`，恢复后复跑仍 `70/0` + `70/0`。

| 变异 | 文件 | 结果 |
|---|---|---|
| A 日志版本不认也照旧进等待 | `role-publish-host.js` `if (format && format.valid === false)` → `if (false)` | **CAUGHT**：`R11-I4 日志版本不认时绝不进等待` + `R11-I4 第二窗回读负例②`（68/2） |
| B 卡上有绑定、复算缺证据也放行 | `role-run.js` `if (cardBindingFingerprint && !freshBindingFingerprint)` → `if (false)` | **CAUGHT**：`R11-I4 ⑤ 控制器兜底`（69/1） |
| C 派发前不复验上下文 | `role-run.js` `if (!pre.ok) return pre` → `if (false)` | **CAUGHT**：`R11-I4 ① 派发前复验` + 套内探针（68/2） |

**合计：12 条变异，12 条被捕获（套内 9/9 + 独立 3/3），存活 0。**

## 残余风险

1. `buildHostProposalEvidence` 每次提案都重扫项目树（上限 600 文件、跳过 `node_modules`/构建产物），大仓首屏提案会慢；当前用 key 缓存（上限 8）挡重复调用，未做增量。
2. `getDispatchEvidence` 读的是控制器**当前**待批卡的任务清单；若宿主在批准与派发之间改了卡内容，会按 `DISPATCH_CONTEXT_MISMATCH` 拒——这是有意的保守选择，代价是必须重新提案。
3. 回显严格模式（`requireHostTransport`）目前由 `createExecutionEchoInvoker` 默认开启；真实写手接线的调用方若绕开该包装层仍能传 `transport:null`，那属于 I4 之后「真实写手接线」的收口范围，本行只在包装层与校验层堵住。
