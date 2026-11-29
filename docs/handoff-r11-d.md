# R11-D · 盲测与厂商选择

## 起因

架构第 4 节把「测试员怎么写测试」拆成三个必须同时成立的约束，此前一个都没有：

- **测试员要真盲**。测试员拿到的如果只是「接口包」——契约、样例、验收 ID 和逻辑 specifier——那它写出来的测试才是在验接口，而不是在复述实现。但只要适配器多塞一段源码、一段差异、一截 stdout，或者干脆把工具集开着，盲测就退化成「照着实现抄断言」。
- **测试只能从接口进门**。测试文件是唯一允许测试员新增的产物，它的 import 面必须可静态核对：只准测试框架、接口桩和已登记的公开入口。实现内部路径（`../project/x.js`）、指向实现内部的深别名、`require(变量)` / `eval` / `createRequire` 这类不确定导入，任何一条漏过去，测试就能读到实现细节，接口契约也就不再是唯一事实来源。
- **三家角色必须真异厂**。写手、测试员、复核员的选型如果只比 `vendor` 字段，换个外壳名、改个自报家族就能绕开；unknown 厂商更是直接通关。

这三件事都要在**冻结时**复核一遍：宿主解析变了、桩被换掉、契约重签，旧测试就不再有效，不能拿「昨天绿过」当今天的证据。

## 改了什么

### `project/role-tests.js`（新，1315 行）

纯函数模块，只读 `node:crypto` / `node:path` / `acorn`，并复用 C1 的 `project/role-dependencies.js`（`normalizeContract` / `compareContracts`）与 C2 的 `project/role-scope.js`（`normalizeScopePath`，用于拒绝受保护路径与越界拼写）。不碰磁盘上的真实项目，不发布任何东西。

- **接口包** `buildInterfacePack({ acceptanceIds, contracts, examples, framework, allowedTestPaths, resolution, stubSources, notices, extraPack })`：产出 `kind: 'tester-interface-pack'`，字段固定为验收 ID、带摘要的契约、样例、框架白名单、获批测试路径、桩与公开入口的**逻辑 specifier + 导出名**、提示语、整体 `digest`；真实路径留在宿主侧。三道闸：禁止字段（`source` / `diff` / `history` / `logs` / `stack` / `projectRoot` / `root` / `link` / `url` …）→ `PACK_FIELD_FORBIDDEN`；绝对路径、栈帧、外链 → `PACK_LEAK`；specifier 必须是逻辑名或相对路径，否则 `INVALID_SPECIFIER`。
- **请求装配** `createTestRequest({ pack, resolution, session, tools, history })`：`tools` 必须为空数组（`TOOLS_NOT_EMPTY`），`history` 必须为空（`HISTORY_PRESENT`），会话必须带 `roleId` / `vendor` / `privateSessionId`（`MISSING_SESSION`）；宿主解析表的桩/公开入口集合必须与接口包一致，多一个少一个都 `RESOLUTION_MISMATCH`；最后对整段 wire（`{ interfacePack, responseSchema }`）再跑一次 `leaksIn`，命中 `REQUEST_LEAK` 就不发。
- **静态导入白名单** `analyzeTestSource({ source, path, resolution, pack, format })`：用 acorn 解析（script 失败回落 module），逐个说明符判定：
  - 框架：`node:test` / `node:assert` 与包内声明的框架包；
  - 相对导入：解到候选目标后命中桩/公开入口/夹具即放行，解构名不在登记导出里 → `UNREGISTERED_EXPORT`；
  - 其余相对导入：落在实现前缀（`project/`、`workers/`、`main.js`、`preload.js`、`index.html`）→ `INTERNAL_PATH`，否则 `UNLISTED_IMPORT`；越过项目根 → `PATH_ESCAPE`；
  - 别名/包名：命中别名后目标必须是登记过的实体，未登记且指向实现内部或绝对路径 → `DEEP_ALIAS`；裸包名 → `UNLISTED_PACKAGE`；
  - 内置模块不在框架白名单 → `FORBIDDEN_RUNTIME_MODULE`；`require(变量)`、`import(变量)`、`eval`、`Function`、`createRequire`、把 `require` 当值传递 → `NON_STATIC_IMPORT`。
  另做断言质量检查 `checkAssertionQuality`：`test.skip` / `it.skip` / `xit` → `SKIPPED_CASE`，`assert.ok(true)`、常量自比、空 `catch` → `WEAK_ASSERTION`，整份文件没有断言 → `NO_ASSERTION`。
- **提交验收** `createSubmission({ pack, resolution, files, aliases, discovery, table, stage })`：路径必须在获批清单（`PATH_NOT_ALLOWED`）、源码必须过白名单与断言检查（`SOURCE_REJECTED` + 明细）、验收 ID 必须属于接口包（`UNKNOWN_ACCEPTANCE`）、每个文件至少一个用例（`NO_CASES`）、用例的验收 ID 要与文件一致（`CASE_ACCEPTANCE_MISMATCH`）、用例名必须真出现在源码里（`CASE_NOT_IN_SOURCE`）、必须被发现规则看见（`TEST_NOT_DISCOVERED`）、给了 C2 归属表就顺带判归属（`NOT_IN_SCOPE` / `NOT_TESTER` / `STAGE_MISMATCH` / `UNKNOWN_ACCEPTANCE`）。合格提交留档：`packDigest`、`requestDigest`、逐文件 `digest`、`sources`、`aliases`、`implementationPaths`。
- **发现与归属** `checkTestDiscovery`（`DISCOVERY_UNKNOWN` / `DISCOVERY_UNFROZEN` / `TEST_NOT_DISCOVERED`；获批固定入口时给 `separate: true`）、`isTestArtifactPath`、`attributeTestArtifact`（**直接吃 C2 `buildScopeTable` 的产物**，不另写归属逻辑）。
- **冻结复核** `invalidateTestsOnContractChange({ pack, submission, contractsAfter })`：用 C1 的 `compareContracts` 比接口包里的契约摘要与冻结时的契约，变了就按 `file.contractIds` 精确失效对应文件，没绑定契约的文件整份失效，返回 `TEST_STALE_CONTRACT` + `invalidated` + 逐条 `changes`；无法比较时 `CONTRACT_UNKNOWN`。`reverifyAtFreeze({ submission, root, resolution, pack, discovery, table, contractsAfter, stage, manifest })` 再核一遍落盘：源文件缺失 `SOURCE_MISSING`、字节变了 `SOURCE_CHANGED`、解析目标缺失 `TARGET_MISSING`、目标内容变了 `TARGET_CONTENT_CHANGED`、解析表不稳定/与接口包不符 `RESOLUTION_UNSTABLE` / `RESOLUTION_CHANGED`、适配器生成的桩与入口表被换 `SCRATCH_MISSING` / `SCRATCH_CHANGED`，再加发现、归属与契约四类。
- **诊断脱敏** `sanitizeDiagnostic({ error | message | detail, caseIds })`：输出只有闭集类别（`test-syntax` / `assertion-failed` / `stub-contract-mismatch` / `framework-error` / `timeout` / `import-rejected` / `case-mapping` / `unknown`）、用例 ID 和一行脱敏说明；`scrubText` 去栈帧、绝对路径、外链，绝不带源码与原始输出。
- **厂商选择** `makeVendorRegistry` / `resolveVendor` / `selectRoleVendors`：判定一律按**实际模型家族**——工具外壳名、厂商 id、自报家族都改不了结论（自报与登记不符反而 `VENDOR_FAMILY_MISMATCH`）。注册表要求每家写明家族、`unknown` 不许登记、别名不许撞车（`VENDOR_ALIAS_COLLISION`）；`verified: false` 与未登记 id 一律 `UNKNOWN_VENDOR`。`selectRoleVendors` 先把贡献者（必须写明 `contributesTo`）并进实现侧/测试侧，再对三组两两求家族交集，交集非空即 `SAME_VENDOR` 并列出冲突家族、涉事厂商与角色；候选池不足三家已核实家族直接 `INSUFFICIENT_VENDORS`。

### `workers/role-test-adapter.js`（新，445 行）

宿主侧的落地层，只负责把接口包变成可跑的临时树，不碰实现文件。

- `verifyHostResolution({ root, resolution })`：逐条核对桩、公开入口、夹具在宿主上真实存在（`MISSING_TARGET`）、摘要一致（`DIGEST_MISMATCH`）、不许重复登记同一目标（`DUPLICATE_TARGET`）；桩与夹具落在实现前缀即 `TARGET_IS_IMPLEMENTATION`（公开入口是被测接口本身，允许），别名指向未登记实体 `ALIAS_UNRESOLVED`，导出名非法 `INVALID_EXPORT_NAME`。
- `stubModuleSource({ specifier, exports })`：生成**只转发不实现**的接口桩，调用落进 `globalThis.__DSH_ROLE_STUBS__`，没装弹就抛 `STUB_NOT_ARMED`——测试不可能顺手拿到真实实现。
- `planScratch({ pack, resolution, submission })`：产出 `{ root, files[{ path, source, kind: 'stub' | 'test' | 'entries' }], entries, manifest[{ path, sha256 }] }`；目录名只由验收 ID、契约 ID 与获批测试路径的摘要决定；桩必须落在 `test-support/` 下（`STUB_PATH_OUTSIDE_SCRATCH`），接口包里的 specifier 没映射 `ENTRY_UNMAPPED`、多出来 `ENTRY_UNKNOWN`，文件含路径/栈/外链 `SCRATCH_LEAK`。
- `validateProposal` / `assertPlanShape`：对外部提案做同一套结构检查，另外核 `packDigest`（`PACK_MISMATCH`）、文件类型闭集（`PLAN_FILE_KIND`）、测试路径获批（`TEST_PATH_NOT_ALLOWED`）、每个接口桩都备了桩文件。
- `materializeScratch({ plan, root, pack, resolution })`：只新建不覆盖，`path.resolve` 之后必须仍在根内（`PLAN_PATH_ESCAPE`），同名文件内容不同即 `SCRATCH_CONFLICT`，返回 `written` / `skipped`。

### `test/r11-role-tests.js`（新，793 行）

首行 `require('./_isolate-env')`，`require.main === module` 时逐条打印 `ok` / `FAIL` 与 `N passed, M failed`，`module.exports = { runRoleTestsSuite }`；**未注册进 `test/unit.js`**（归 G）。26 项，按验收条目分四组：

1. 接口包与请求（5 项）：包里没有源码/路径；工具非空、历史非空、缺私有会话都拒发；包字段禁止与外链；解析表多一个桩即 `RESOLUTION_MISMATCH`。
2. 静态白名单（5 项）：框架/桩/公开入口放行并给出解析目标；`../project/...` → `INTERNAL_PATH`、裸包 `UNLISTED_PACKAGE`、`../../outside.js` → `PATH_ESCAPE`、绝对路径、`node:fs` / `node:child_process` → `FORBIDDEN_RUNTIME_MODULE`；`require(变量)`、`eval`、`require('node:module').createRequire` → `NON_STATIC_IMPORT` / `FORBIDDEN_RUNTIME_MODULE`；深别名指向实现内部 → `DEEP_ALIAS`，未登记导出 → `UNREGISTERED_EXPORT`；弱断言三连。
3. 提交/发现/归属/重签/冻结（5 项）：`PATH_NOT_ALLOWED`、`CASE_ACCEPTANCE_MISMATCH`、`UNKNOWN_ACCEPTANCE`、`CASE_NOT_IN_SOURCE`、`TEST_NOT_DISCOVERED`、`DISCOVERY_UNFROZEN`、获批固定入口 `separate`、C2 归属表的 `NOT_TESTER` / `NOT_IN_SCOPE` / `STAGE_MISMATCH`、重签后 `TEST_STALE_CONTRACT`；冻结链路走真磁盘临时树：干净通过 → 改源码 `SOURCE_CHANGED` → 换桩 `SCRATCH_CHANGED` → 挪走公开入口 `RESOLUTION_CHANGED` + `TARGET_MISSING`；冻结时再重签 → `TEST_STALE_CONTRACT`；适配器拒收实现路径、只生成 `test/` 与 `test-support/` 两类文件、已存在不同内容 `SCRATCH_CONFLICT`。
4. 诊断与厂商（5 项）：诊断不带栈与路径、类别落在闭集；三家异厂放行（换外壳名不影响）；角色同厂、同家族不同 id 的冒充、少于三家都拦；unknown、未核实、自报家族不符都拦；贡献者与写手同厂拦、贡献面没写明 `CONTRIBUTOR_SCOPE_UNKNOWN`、第四家异厂贡献者放行。

### 测出来的四个实现缺陷（根因 → 修法 → 回归测试）

1. **AST 遍历只下钻数组子节点**。`for (const [key, child] of Object.entries(node)) { if (Array.isArray(child)) for (...) ...; else if (child?.type) ... }` 里 `else` 挂在了内层 `if (item?.type)` 上，非数组子节点（`VariableDeclarator.init`、`ExpressionStatement.expression`、箭头函数体……）根本没进栈，嵌在函数体里的 `require` / `eval` / `Function` 全部漏检。修法给两层都加花括号。回归测试：「动态装载与不确定导入拒收：require(变量)、eval、模块内部路径」。
2. **别名分支漏了未登记导出检查**。`const { missing } = require('order-api')` 走别名路径时只登记 verdict，不比对 `exports`，于是公开入口可以随手解构出没登记的导出。修法在别名分支补同一段 `UNREGISTERED_EXPORT` 判定。回归测试：「深层别名指向实现内部、未登记导出都拒收」。
3. **成员链上的 `require` 漏收**。`require('node:module').createRequire(__filename)` 的说明符不在 `VariableDeclarator` / `ExpressionStatement` 形态里，只报了运行期装载器，`node:module` 这个禁用内置反而没被拦。修法在 `CallExpression` 层补收一次（声明语句与裸语句已收过的不重复）。回归测试：同上「动态装载…」。
4. **`INSUFFICIENT_VENDORS` 原为不可达兜底**。它写在两两冲突之后，可三组角色只要家族不足三家就必然先命中 `SAME_VENDOR`，这个分支永远走不到。修法把它前移到注册表级：已核实的候选家族不足三家直接 `INSUFFICIENT_VENDORS`，冲突判定保持原顺序（诊断更具体）。回归测试：「角色同厂、冒充家族、少于三家都拦」。

### 变异组

5 条，全部在 `/tmp` 的源码副本上做，仓库不动；每条先断言「真实实现 probe 为 false」，再断言「变异体 probe 为 true」（削弱后违规被放过），锚点原文不在源码里会直接报「变异锚点不存在」：

1. 回传诊断附上源码与原始失败栈 → `RAW_STACK` 命中。
2. 接受导入实现内部路径（同时绕过 `INTERNAL_PATH` 与 `UNLISTED_IMPORT`）→ 内部模块导入被放行。
3. 只比第一个写手的厂商（`resolved.writers.slice(0, 1)`）→ 第二个写手与测试员同厂时通过。
4. 允许 `unknown` 通过厂商约束（跳过登记校验与 `UNKNOWN_VENDOR`）→ `unknown` 入选。
5. 工具集非空也当盲测请求放行 → 带 `['write', 'read']` 的请求被发出。

## 实测

- `node test/r11-role-tests.js`：**26 passed, 0 failed**。
- `npm test`：**614 passed, 0 failed**（本文件未注册进 `test/unit.js`，与基线一致）。
- `npm run test:integration`：**44 passed, 0 failed, 7 skipped**（与基线一致；本机环境带 `ELECTRON_RUN_AS_NODE=1`，需 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 才能起真 Electron，与代码无关）。
- 全程未发任何真实模型调用：接口包装配、提交验收、落盘、重验都在本地完成，桩未装弹即 `STUB_NOT_ARMED`。

## 留给 G / H 的真机点

本行只做纯函数与本地临时树，以下留给下游：

1. **空会话实装**：用真适配器起一个只带接口包的会话（无工具、无历史），确认宿主侧 `createTestRequest` 的 wire 就是模型收到的全部输入。
2. **真模型盲测**：让真测试员按接口包写测试，走 `createSubmission` 落盘，再让真写手改实现触发 `invalidateTestsOnContractChange`，确认旧测试在冻结时被 `reverifyAtFreeze` 判失效而不是「照旧绿」。
3. **厂商台账对接**：`makeVendorRegistry` 的家族字段要接真实台账（谁家什么模型），`verified` 由台账侧给出，不要在适配器里硬编码。
4. **测试注册**：`test/r11-role-tests.js` 尚未挂进 `test/unit.js`，由 G 统一注册；挂之前 `npm test` 的 614 条不包含这 26 项。
5. **与 R11-E 的衔接**：本行的 `attributeTestArtifact` / `invalidateTestsOnContractChange` 是 E 判「测试归属缺失」时的输入，接口已按纯函数定住，E 到位后直接传 C2 归属表即可。
