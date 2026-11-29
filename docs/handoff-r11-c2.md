# R11-C2 · 文件归属、租约与写前代理

## 起因

架构第 3 节要求写手改文件这件事有两层防线：冻结之后按**实际落盘的 diff** 复算一遍路径，越界候选一律不可合并（对所有写手都成立的事后硬保证）；经由我方文件工具的写手，还要在写入前就按租约、代次、阶段和精确路径挡住。

此前两层都缺。`workers/file-server.js` 的写模式只检查 `allowedPaths` 前缀，而且缺省或空表时直接 `return true`——等于回落为项目全根，写手能写绑定目录里的任何路径；读模式的 `list`/`read` 同样如此。冻结之后也没有复算环节，越界改动只能靠确认卡上那行提示和人眼事后复核发现，写手换了路径拼写、拿旧代次接着写、或者把移动拆成「删一个加一个」，都没有程序层面的拦截。

R11-C1 的依赖图（`project/role-dependencies.js`）产出归属与阶段信息后，这一行把两层补上，并把租约做成可持久化、可续核的账本，避免进程崩溃后旧代次的写租约被继承。

## 改了什么

### `project/role-scope.js`（新，1094 行）

只提供工具函数，不碰磁盘上的真实项目，也不发布任何东西。

- **路径归一化** `normalizeScopePath(raw, { caseInsensitive, unicodeNormalization })`：返回 `{ ok, path, key, segments, protected }`，拒绝绝对路径、`..` 上跳、反斜杠、空路径、以 `/` 结尾的目录、含 `*?[]{}` 的 glob 与受保护路径（`.env`、`certs/server.key`、`PROJECT.md` 等，走 `files.js` 的 `classifySensitiveName` / `isHostMetadataPath` 规则）。`./src/./app.js` 归一为 `src/app.js`。
- **磁盘拼写校验** `verifyExactPath(realRoot, rel, { allowMissingLeaf })`：逐段 `readdir` 比对真实目录项，只差大小写（APFS/NTFS 折叠）即 `PATH_CASE_MISMATCH`，中间段不存在即 `PATH_NOT_FOUND`，中间段是文件即 `PATH_NOT_READABLE`。大小写敏感与否由内部 `detectCaseInsensitiveFs(root)` 实测决定，不写死平台判断。
- **归属表** `buildScopeTable({ entries, caseInsensitive, protectedPaths, testPaths, testPathGrants, realRoot, stageOrder })`：把「阶段 × 任务 × 精确路径 × 操作 × 基线哈希」编译成 `byKey` / `byStage` / `byTask` 索引。空表返回 `EMPTY_SCOPE`（说明文案即「空表不授予任何写权限，也不回落为项目全根」）；另有 `INVALID_TABLE`、`TABLE_TOO_LARGE`、`PATH_CASE_COLLISION`、`PATH_MISSING`、`PROTECTED_PATH`、`SYMLINK_NOT_WRITABLE`、`STAGE_OWNERSHIP_CONFLICT`、`STAGE_ORDER_UNKNOWN`、`STAGE_HANDOFF_ORDER`、`PROTECTED_TEST_PATH`、`TEST_PATH_NOT_GRANTED`。
- **事后复算** `recomputeCandidateScope({ baselineDir, candidateDir, table, stage })`：用 C1 已在用的 `candidate-gate` 扫描两侧树（`walkTree` / `diffTrees` / `detectSensitiveDiffOperations` / `computeCandidateTreeHash`），逐条比对声明与实际，输出 `mergeable`、`violations`、`actual`（新增/修改/删除/移动/模式变更/未变）、`scan` 完整性与 `treeHash`。违规类型覆盖 `OUT_OF_SCOPE_PATH`、`BASELINE_HASH_MISMATCH`、`MODE_CHANGE_OUT_OF_SCOPE`、`MODE_MISMATCH`、`MOVE_SOURCE_OUT_OF_SCOPE`、`MOVE_TARGET_OUT_OF_SCOPE`、`UNDECLARED_MOVE`、`PROTECTED_TEST_PATH`；两侧扫描不完整（符号链接、超限、硬链接、受保护命中）即 `SCAN_INCOMPLETE` 且 `treeHash` 为 `null`，不给出「可以合并」的结论。整个复算只读，不改任何一侧目录。
- **租约账本** `createLeaseLedger({ storePath, now })`：`openRun` / `grant` / `close` / `revoke` / `handoff` / `consume` / `getLease` / `stageState` / `status` / `recover`。同一任务重发租约把旧租约置 `closed/superseded` 并递增代次；`handoff` 一次提交完成「冻结旧阶段 + 关旧租约 + 开新阶段 + 发新租约」，已冻结阶段重冻时散列不同报 `FROZEN_HASH_MISMATCH`、相同报 `STAGE_ALREADY_FROZEN`；`consume` 两阶段落盘（`pending` → 回执），同 `diffHash` 重复消费返回同一回执且 `duplicate: true`，不同 `diffHash` 报 `CONSUMPTION_CONFLICT`，旧代次报 `STALE_GENERATION`；`recover` 递增 epoch，把上一代进程留下的活跃租约按 `crash-orphan` 作废，并对未提交消费、冻结阶段里的活跃租约、无散列的冻结阶段分别记 `doubts`，有疑点时 `halt: true` 要求宿主先核对再继续；账本损坏时 `status().ok=false`、`recover().halt=true`、后续 `grant` 报 `LEDGER_CORRUPT`，宁可停机也不静默重发租约。
- **写前授权** `createWriteAuthorizer({ ledger, leaseId, generation, stage, now })`：`authorize({ path, operation, expectedSha256 })` 依次校验租约存在、代次、阶段、状态、期限、受保护路径、精确路径成员、操作类型与基线哈希。越界（`PATH_NOT_IN_SCOPE`）、操作不符（`OPERATION_MISMATCH`）、过期（`LEASE_EXPIRED`）会**当场吊销该租约**——一次越界写请求就关掉这个任务的写权限；`STALE_GENERATION` 与 `PATH_CASE_MISMATCH` 不吊销，因为错的是调用方的视图或拼写，不是租约本身。

### `workers/file-server.js`（289 → 378 行）

- **修 bug：写模式缺 `allowedPaths` 时回落为项目全根。** 根因是 `checkAllowedPath` 开头那句 `if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return true;`——「没给授权」被当成「不限制」，于是写模式的 `create` / `replace` 能落在绑定目录内任意路径，读模式的 `list` / `read` 也能读任意文件。修法是新增 `compileAllowedPaths(rawAllowed, { required })`：写模式 `required: true`，`null` / `undefined` / 非数组 / 空数组一律返回 `WRITE_SCOPE_REQUIRED`，元素含空串、目录、glob、上跳、受保护路径返回 `INVALID_WRITE_SCOPE`；只读模式保留「不给就不限制」的旧语义，但显式传 `[]` 也拒绝（空表不授予任何访问）。回归测试：`test/project.js` 的「文件工具…」用例新增断言 `WRITE_SCOPE_REQUIRED`、以及 `test/r11-role-scope.js` 的「写前代理：写模式缺 allowedPaths 一律拒绝，不再回落为项目全根」。
- **精确路径**：`matchPath(relPath, { exact })`，写入一律 `exact: true`，只用 `Set.has` 命中编译后的精确路径，不再按前缀放行子路径（`allowedPaths: ['src']` 不再等于 `src/a.js` 可写）；`list` / `read` 仍允许读取授权路径下的子路径。
- **写前代理 `gateWrite`**：顺序为 授权编译结果 → 租约构造问题 → 精确路径 → `verifyExactPath`（磁盘大小写与中间段存在性）→ `authorizer.authorize`（租约/代次/阶段/操作/基线哈希）。`createFileToolHandler` 新增 `writeLease`、`stage` 选项，`writeLease` 可传 `{ ledger, leaseId, generation, stage }` 也可直接传现成的 authorizer；返回对象新增 `getScope()` 暴露授权与租约视图。`requestAction` 语义不变，仍然只入队、零副作用。

### `test/project.js`

- 现有写模式夹具 `createFileToolHandler(binding, { mode: 'workspace-write', maxCalls: 5 })` 补上 `allowedPaths: ['a.txt']` 显式授权。
- 新增三条断言：无授权的写 handler `create` → `WRITE_SCOPE_REQUIRED` 且目标文件不存在；越界 `create('b.txt')` → `PATH_NOT_IN_SCOPE` 且不存在；`requestAction` 前后 `a.txt` 仍在。
- 旧断言一条未删、未削弱：错哈希 `HASH_MISMATCH`、正确哈希 `ok`、`requestAction` 零副作用全部保留。

### `test/r11-role-scope.js`（新，684 行）

顶部先 `require('./_isolate-env')`，`require.main` 入口打印 `ok` 行与 `passed/failed` 汇总，`module.exports = { runRoleScopeTests }`，未注册进 `test/unit.js`（归 G）。18 项覆盖：空表、路径归一化、大小写折叠与磁盘拼写、符号链接（目标与候选树两侧）、文件模式（chmod 声明与不符）、移动两端（含拆成删+增）、测试路径保护（实现写手与测试员两侧）、越界候选复算、基线哈希不符、阶段交接与重冻、旧代次、越界当场吊销与过期、重复消费幂等与冲突、崩溃续核，以及写前代理三项（缺授权、非精确/大小写/哈希/旧代次/过期/阶段、无租约时仍由归属表把关）。最后一项是变异组，见下。

依赖图只消费 C1 的 `project/role-dependencies.js` 与其仍在用的 `candidate-gate`，没有另写解析。

## 验证

改完先跑新测试：`node test/r11-role-scope.js` → **18 passed, 0 failed**。

变异组 4 条全部被抓（每条都以「真实实现判为合规 = false，变异体判为不合规 = true」双向断言，变异体写在 /tmp 临时目录、仓库不动；锚点不存在时直接失败，避免源码漂移后测试静默失效）：

| 临时副本变异 | 拦截它的检查 |
| --- | --- |
| 空归属表改为项目全根（`declaredEntries.size === 0` 判断失效 + 查表回落 root 条目） | 空表测试 + 复算越界测试 |
| 略过移动两端核对（`for (const move of [])`） | 移动两端测试 + 拆成删增的用例 |
| 允许旧代次写入（代次比较短路） | 旧代次测试 + 写前代理旧代次断言 |
| 重复消费再次应用（`diffHash` 相同判断去掉） | 重复消费幂等/冲突测试 |

全量回归（串行）：

- `npm test` 退出 0，**614 passed, 0 failed**，与 11-28 23:40 基线一致（新测试按行规不注册进 `test/unit.js`，故总数不变）。
- `npm run test:integration` 退出 0，**44 passed, 0 failed, 7 skipped**，与基线一致。七项为套件默认跳过的真实 CLI/API 用例。本机直跑 `npm run test:integration` 会先报 `TypeError: Cannot read properties of undefined (reading 'setPath')`，原因是当前 shell 里带着 `ELECTRON_RUN_AS_NODE=1`，`electron` 被当作 Node 运行、拿不到 `app`；用 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 正常跑完，没有改测试、没有加任何预加载或屏蔽。

没有执行任何 git 命令，没有改动 R11-B 的 `project/role-plan.js` / `test/r11-role-plan.js` / `docs/handoff-r11-b.md`，没有新增拦 git 的预加载。本轮全量测试未见对方文件引起的红色。
