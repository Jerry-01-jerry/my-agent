# R11-I1 交付：可信提案、适配器证据与主进程入口

执行人：DeepSeek（DSH · DeepSeek V4.1 Flash · High）
依据：`docs/round11-orchestration.md` 第 2 节、第 6 节 I1 行；`tasks/BOARD.md` R11-I1 行（含 I2R、I2GR 两项移交）。
未跑任何 git 命令，未读 `.env`，未拦截 git，未跳过/屏蔽任何测试。

## 1. 结论

| 项 | 结果 |
| --- | --- |
| `node test/r11-role-host-evidence.js` | **13 passed, 0 failed** |
| `node test/r11-role-run.js`（已含上者） | **53 passed, 0 failed** |
| `npm test` | **819 passed, 0 failed** |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **45 passed, 1 failed, 7 skipped** |
| 手工变异（/tmp 副本） | 4 条，全部被回归捕获（基线 53/0） |

集成唯一失败是 `R11-G2` 第 6 步：`CLASSIFICATION_INCOMPLETE / EVIDENCE_PROVIDER_MISSING`。原因是 I1 把「准入开启必须由宿主注入分级证据」收紧成硬拒，而生产装配点 `project/run.js:3125` 仍只注入 `getAdmissionConfig`（I4 行范围，`project/run.js` 不在本行可改文件内）。这不是本行实现的漏判，而是跨行依赖：I4 必须在 `project/run.js` 注入 `getDispatchEvidence`（绑定目录、依赖图、适配器清单、测试指纹五件套），并把 G2 夹具里 `a.js/b.js` 这种「无归属写路径」改成真实模块内路径，否则按 §2.3 本来就该拒批。详见第 7 节。

## 2. 改动文件

| 文件 | 性质 |
| --- | --- |
| `project/role-host-evidence.js` | 新增，宿主侧证据/回显纯函数 |
| `project/role-run.js` | 提案白名单、宿主证据注入、批准前指纹复验、compact 自有属性、准入开启强制证据源 |
| `main.js` | 提案只转发 `goal/tasks`；批准项 `approvedSensitiveOps` 原样转发 |
| `workers/index.js` | 新增 `collectAdapterCatalogEntries()`，把写手/复核适配器目录整理成带 `toolId` 的可核清单 |
| `test/r11-role-host-evidence.js` | 新增 13 条回归 + 4 条变异自检 |
| `test/r11-role-run.js` | 注册新测试；12 个控制器夹具补 `getDispatchEvidence`（准入开启后必需） |
| `docs/handoff-r11-i1.md` | 本文件 |

没有改 `project/role-publish-host.js`、`project/role-integration.js`、`project/run.js`、`test/integration.js`。

## 3. 可信提案与分级证据

### 3.1 新模块 `project/role-host-evidence.js`

- `ROLE_HOST_EVIDENCE_VERSION = 'r11-i1.1'`
- `FORBIDDEN_PROPOSAL_FIELDS`：`tier / classification / classificationInput / vendorSelection / vendorSelectionInput / dispatchAllowed / needsCompletion / fastTrackKind / policyVersion / verifiedAdapters / admissionSummary`。渲染端或证据源只要自带这些自有字段，`fingerprintProposalEvidence` 直接 `FORBIDDEN_PAYLOAD_FIELD`——结论只能由宿主算，不能随证据夹带。
- `fingerprintProposalEvidence(evidence)`（:111）：要求 `baselineFiles`（非空字符串数组）、`dependencyGraph`、`adapter`、`testFingerprint` 等齐全，缺项 `INVALID_HOST_EVIDENCE` 并给 `missing`；指纹覆盖排序后的基线文件、依赖图、候选图、前后契约、测试指纹、适配器五项能力布尔值。文件顺序不改变指纹（有回归）。
- `buildTrustedProposal({ evidence, tasks })`（:163）：`tasks` 必须非空对象数组（`INVALID_TASKS`），然后调 `classifyProjectPlan` 得出 `tier/fastTrackKind/dispatchAllowed/needsCompletion/policyVersion/requiresSerialByOpaqueDependency`，同时返回 `evidenceFingerprint`。任务本身不参与指纹（同一份树可以配不同任务重算，但指纹不变）。
- `verifyVendorSelection({ selection, registryEntries })`（:197）：`makeVendorRegistry` → `selectRoleVendors`，冻结 `writers/testers/reviewers/contributors` 并给 `vendorSelectionFingerprint`。继承自 `role-tests.js`：`MISSING_ROLE / DUPLICATE_ROLE / SAME_VENDOR / UNKNOWN_VENDOR / VENDOR_FAMILY_MISMATCH / CONTRIBUTOR_SCOPE_UNKNOWN / INSUFFICIENT_VENDORS`。
- `verifyAdapterEvidence({ registry, installedAdapters, requiredAdapters, catalogs, modelSelection })`（:255）：先跑 `verifySelectedAdapters`（版本/能力/验收指纹），再把目录条目与选角按 `toolId` 或 `model` 对齐；目录缺条目 `ADAPTER_NOT_INSTALLED`、目录无 family `UNKNOWN_VENDOR`、目录 family 与选角 family 不一致 `VENDOR_FAMILY_MISMATCH`。目录必须是数组，`toolId` 唯一、`model/family` 非空。
- `verifyActualEcho({ approval, registryEntries, call, response, receivedContributors, expect })`（:380）：实际回显二次复验核心，见第 5 节。
- `verifyActualEchoBatch`（:511）：空批 `ECHO_CALL_INVALID(EMPTY_BATCH)`；逐项复验，任一分片失败整批拒并带 `index/callId`。

### 3.2 `role-run.js` 提案入口

- `ROLE_SPLIT_IPC_OPERATION_FIELDS.propose = Object.freeze(['goal', 'tasks'])`（:90）。渲染端再传 `tier / classificationInput / vendorSelectionInput` 一律 `FORBIDDEN_PAYLOAD_FIELD`，注释里也写死了这条边界。
- `readTrustedProposal({ binding, modeState, tasks, goal })`（:1533）：
  - `getTrustedProposal` 未注入 → `{ ok: true, trusted: null }`（卡上没有分类结论，绝不回落到渲染端自报）；
  - provider 抛错 / 非对象 / 证据非对象 → `CLASSIFICATION_INCOMPLETE / EVIDENCE_UNAVAILABLE`；
  - 证据源可选带 `vendorSelection = { selection, registryEntries }`（或直接 selection，注册表用 `registryEntries` 兜底）→ `verifyVendorSelection`；
  - 可选带 `adapterEvidence` → `verifyAdapterEvidence`；
  - 返回 `trusted = { classification, evidenceFingerprint, selection, vendorSelectionFingerprint, adapterEvidence }`。
- `proposePlan` 先 `normalizeRoleSplitTasks` + `deriveRoleSplitBudget`，再读宿主证据；卡上新增 `proposalEvidenceFingerprint / vendorSelection / vendorSelectionFingerprint / adapterEvidenceFingerprint`，`tier` 只取宿主分类，缺省 `role_split`。

## 4. 批准前的复验与派发门

`approvePlan` 在 `resolvePlanDispatchGate` 之前（`project/role-run.js:2065`）按卡上指纹复验：

| 变化 | 返回 |
| --- | --- |
| 卡有指纹但批准时没有 `getTrustedProposal` | `CLASSIFICATION_INCOMPLETE / EVIDENCE_PROVIDER_MISSING` |
| 重算指纹 ≠ 卡上指纹 | `STALE_REVISION / PROPOSAL_EVIDENCE_CHANGED` |
| `vendorSelectionFingerprint` 变了 | `STALE_REVISION / VENDOR_SELECTION_CHANGED` |
| `adapterEvidenceFingerprint` 变了 | `STALE_REVISION / ADAPTER_EVIDENCE_CHANGED` |
| 宿主分类 `dispatchAllowed` 由 true 翻 false | `STALE_REVISION / CLASSIFICATION_CHANGED` |

以上任一失败都不写 `approvedPlanCard`、不 `claimPlanRun`、待批卡原样保留。

`resolvePlanDispatchGate(card, binding, modeState, { admissionEnabled })`（:1589）：

1. 五项作用域（`spaceId/planId/revision/bindingEpoch/modeRevision`）都必须 `Object.hasOwn` 且与当前绑定精确相等，否则 `EVIDENCE_SCOPE_MISMATCH`（I2R/I2G 成果保留）。
2. **I2R 移交 ①**：`admissionEnabled && !provider` → 直接 `CLASSIFICATION_INCOMPLETE / EVIDENCE_PROVIDER_MISSING`（:1622），legacy 分支只在准入关闭时可用。
3. provider 抛错或返回非对象 → `EVIDENCE_UNAVAILABLE`；`dispatchAllowed` 必须是自有 `true`，否则 `DISPATCH_NOT_ALLOWED`。
4. **I2GR 移交 ③**：`compact(evidence)` 四个字段只认自有属性（:1600 附近）——`policyVersion/tier/fastTrackKind` 非字符串或空 → `null`，`needsCompletion` 缺省 `false`，拒绝回执也走同一函数。回归里对四字段各放一次原型，并给自有控制组。

`approvePlan` 现在固定 `{ admissionEnabled: true }`（:2107），也就是生产路径不再可能落 legacy。

## 5. 实际回显二次复验

`verifyActualEcho` 只承认适配器回执里的结构化回显（`response.echo`，且 `source === 'adapter-response'`）：

- 调用登记必须完整：`callId/sessionId/stageId/treeHash/role/roleId` 非空（`ECHO_CALL_INVALID`）；`contributor` 额外要 `contributesTo`。
- 上下文对齐：`expect.stageId/treeHash` 与调用不符 → `ECHO_CONTEXT_MISMATCH`；调用登记的 `toolId` 与回显不符 → `ECHO_CONTEXT_MISMATCH / TOOL_MISMATCH`。
- 回显缺失：没有 `echo` 且 `response.actualModel === call.requestedModel` → `UNKNOWN_VENDOR / ECHO_BACKFILLED`（专抓「请求模型回填」）；否则 `ECHO_MISSING`。
- 来源不可信：`source` 为 `request-backfill/requested-model` 或 `fromRequest === true` → `ECHO_BACKFILLED`；其它非 `adapter-response` 的来源 → `ECHO_UNTRUSTED_SOURCE`。`qoder-writer.js:1250` 那种 `actualModel = requestedModel` 的回填就在这里被拦。
- 模型/家族解析：`resolveVendor({ vendor: echo.model, modelFamily: echo.family })`，未登记 `UNKNOWN_VENDOR`，自称家族与注册表冲突 `VENDOR_FAMILY_MISMATCH`。
- 重算选角：`selectRoleVendors` 用「已批准选角 + 已接收贡献者」重算（同 `roleId` 以收到者覆盖）；角色未在批准名单 → `ROLE_NOT_APPROVED`；贡献者 `contributesTo` 与批准范围不符 → `ECHO_CONTEXT_MISMATCH / CONTRIBUTOR_SCOPE_MISMATCH`；家族变了 `FAMILY_CHANGED`；厂商变了（同家族）`VENDOR_CHANGED`；跨组合并冲突 `SAME_VENDOR`。
- 成功返回 `{ ok, callId, sessionId, stageId, treeHash, role, roleId, echo:{source,model,toolId,family}, vendor, family, echoFingerprint }`，宿主可把 `echoFingerprint` 落到任务/回执上。

## 6. 主进程入口与适配器目录

- `main.js:1462` `roleSplit:propose` 只转发 `goal`（字符串才带）与 `tasks`（原样，不复制、不裁剪）；`tier/classificationInput/vendorSelectionInput` 不再出现，否则控制器白名单会拒——现在连转都不转。
- `main.js:1519` `roleSplit:approveMerge` 的 `approvedSensitiveOps: payload.approvedSensitiveOps` 原样转发（:1533）。`undefined` 与显式非数组的区别必须保留：前者首次发布按 `[]`，后者由 `parseApprovedSensitiveOps` 报 `NON_ARRAY`，绝不在这里洗成 `[]`。`test/r11-role-run.js` 的两窗回归覆盖「undefined 首次发布 / 显式对象 NON_ARRAY / 原样 [] 只回放不二次发布」。
- `workers/index.js:637` `collectAdapterCatalogEntries()`：把 `EXPERIMENTAL_WRITER_CATALOG`（`sandbox-writer:<id>`）和 `CLI_REVIEWER_CATALOG`（`cli-reviewer:<id>`）整理成 `{ toolId, kind, id, label, model, family, capabilities }`，已导出（:674）。I4 装配宿主证据时直接拿这份清单喂 `verifyAdapterEvidence` 的 `catalogs`。

## 7. 集成失败说明（跨行依赖，非本行漏判）

`R11-G2` 在「主窗批计划」一步失败：

```
{"ok":false,"code":"CLASSIFICATION_INCOMPLETE","error":"CLASSIFICATION_INCOMPLETE",
 "detail":"准入已开启但宿主未接入分级证据源，拒绝派发。","reason":"EVIDENCE_PROVIDER_MISSING","dispatchAllowed":false}
```

链路：`test/integration.js:4432` 打开准入 → `project/run.js:3125` 建控制器时只给 `getAdmissionConfig` → `approvePlan` 固定 `admissionEnabled: true` → 控制器按 I1 语义拒批。

需要 I4（其文件清单含 `project/run.js`、`test/integration.js`）：

1. 在 `project/run.js:3125` 的控制器选项里注入 `getDispatchEvidence`：以当前绑定 `realPath` 采基线文件、`buildDependencyGraph`、适配器能力、基线测试命令指纹，走 `buildTrustedProposal` 拿分类，再把五项作用域 + `dispatchAllowed/needsCompletion/policyVersion/tier/fastTrackKind` 回给控制器。
2. G2 夹具的 `tasks: [{ taskId:'t1', writes:['a.js'] }]` 在空 `projA` 里属于 `unowned-path`，真实宿主分类必然 `dispatchAllowed:false`（§2.3 要求 unowned 写路径需 completion）。要么把 `projA` 造成带模块声明的真实树，要么把 G2 期望改成「拒批 + 待在完成分类后放行」。

在这两步完成前，集成保持 45/1/7；专项与全量单测均绿（53/0、819/0）。

## 8. 回归清单

`test/r11-role-host-evidence.js`（13 条）：

1. 提案证据指纹：11 个自报字段逐个拒；缺项 `INVALID_HOST_EVIDENCE`；基线顺序不影响指纹；测试指纹变则指纹变。
2. 宿主分级：齐全放行；适配器不可验证 / 图缺失 / 测试指纹缺失一律不完整（后两者按 `INVALID_HOST_EVIDENCE`）。
3. 异厂选角：同家族 / 未登记 / 家族自称不符 / 角色重复 / 贡献者越界逐项报码；正常三厂通过。
4. 适配器证据：未安装 / 版本 / 能力 / 指纹 / 家族不符分别报码，全绿给指纹。
5. 实际回显：适配器元数据可复验；缺回显 / 请求模型回填 / 旧 `actualModel` / 来源不可信 / 家族自称不符全拒。
6. 回显偏离：换厂 / 换家族 / 未登记模型 / 工具不符 / 调用登记不全 / 阶段或树不符 / 角色未批准全拒。
7. 回显批：空批拒、首批坏即整批拒、贡献者收到后参与重算且越界拒。
8. 控制器：卡上存指纹与冻结选角；`tier/classificationInput/vendorSelectionInput` 一律 `FORBIDDEN_PAYLOAD_FIELD`；证据漂移 `STALE_REVISION / PROPOSAL_EVIDENCE_CHANGED`；恢复后同一张卡可批。
9. 控制器：准入已开而证据源未接 → 拒批、已批位不写、待批卡保留；证据在但结论缺 `dispatchAllowed` → 同样拒。
10. `main.js` 转发：propose 只传 `goal/tasks`；`approvedSensitiveOps` 原样转发。
11. 两窗语义：undefined → `[]` 首次发布；显式对象 `NON_ARRAY`；原样 `[]` 只回放不二次发布。
12. 适配器目录：条目带 `toolId/model/family/capabilities`，模型→厂商策略可复核。
13. 变异自检：4 条变异体全部被断言抓住，真实实现全拦。

`test/r11-role-run.js`：新增注册行 :3267 `await require('./r11-role-host-evidence').runHostEvidenceTests(test);`；12 个控制器夹具补 `getDispatchEvidence`（默认返回五项作用域 + `dispatchAllowed:true`），否则准入开启后旧夹具按新语义本就该拒。

## 9. 手工变异（/tmp 副本，自己动手）

基线副本 `/tmp/r11i1-base`：`node test/r11-role-run.js` → **53 passed, 0 failed**。每条变异单独复制一份副本、只改一处、跑同一命令：

| # | 变异 | 结果 | 被抓的回归 |
| --- | --- | --- | --- |
| M1 | 删掉 `admissionEnabled && !provider` 的拒批（legacy 放行） | **52 passed, 1 failed** | 准入已开而证据源未接 |
| M2 | `main.js` 的 `approvedSensitiveOps` 降级成 `Array.isArray ? ... : []` | **52 passed, 1 failed** | 两窗语义（显式非数组必须 `NON_ARRAY`） |
| M3 | `compact` 的 `policyVersion` 改读原型 | **52 passed, 1 failed** | 控制器自有属性控制组 |
| M4 | `verifyActualEcho` 用 `response.actualModel` 补回显 | **51 passed, 2 failed** | 缺回显 / 请求模型回填 |

变异体没有留在交付目录，全部在 `/tmp/r11i1-m1..m4`。

## 10. 遗留 / 给下游

- I4：`project/run.js` 注入 `getDispatchEvidence`（第 7 节）；把 `collectAdapterCatalogEntries()` 与 `verifyAdapterEvidence` 接进装配；G2 夹具改成真实模块树。
- 运行时 `getTrustedProposal` 同样需要 I4 装配（本行只做控制器侧读取与拒批语义，生产未注入时卡上没有分类结论，但批准仍被 dispatch 证据门挡住）。
- `docs/round11-orchestration.md` 第 2.4 节的 D/F 分段复验：`invokeTester` / `invokeReview` 的包装层属 I4 编排，本行提供 `verifyActualEcho/verifyActualEchoBatch` 作为可调用件。
