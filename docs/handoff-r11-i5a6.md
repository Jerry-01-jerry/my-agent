# R11-I5A6 交付文档

## 起因

`R11-I5A5R`（`docs/review-r11-i5a5.md` 第 2、3 节）复核结论为不通过：缺口 ①（运行时适配器 `echoBackfill`）与缺口 ④（跨计划/任务/契约 E 归因计数）已修复通过，独立变异 19/19 捕获且合并发布删除确认（`R9-DEL`）已实测生效；但残余套件 6 条（0/6）与额外边界套件 2 条失败暴露出三条 P2 缺口，另需补一条项目管理器自然耗尽预算时 `addedCalls` 的回归：

1. **P2-1（C1 契约来源与合并缺陷）**：
   - `project/run.js:10715–10775` 的导出面提取仅识别内联导出，未解析局部函数/变量绑定与间接导出（先赋给变量再 `module.exports`/`exports.x` 导出），导致间接导出函数参数变化漏弹差额卡。
   - `project/run.js:10821–10852` 允许返回体 `response.contracts` 在没有宿主签名证据时替换或新增契约，导致导出面未变却因返回体自报生成虚假差额卡。
   - `project/run.js:10836,11469–11475,11507–11513` 让每个写手带回未触及的批准契约并在波内后写覆盖，导致两件同波任务中后一份沙盒的旧签名覆盖首份的实算新签名。
   - 既有预算回归仅在 `checkPostFreezeNewEdges` 入口手工构造剩余调用数，未覆盖项目管理器真实执行自然耗尽预算后计算 `addedCalls` 的场景。
2. **P2-2（写后差异只验路径、未核操作类型）**：
   - `project/run.js:11419–11429` 只向 `assertWriterScope` 传 `changedPaths` 与 `allowedPaths`，未按操作类型（`add`/`modify`/`delete`）对照批准的 `writes`/`deletes`。普通 `writes` 授权下写手在私有副本直接删文件并回送空 `edits`，会被误记 `writers-done` 并进入冻结归属。
3. **P2-3（仅删除任务在分类与 D 阶段受阻）**：
   - `project/role-plan.js:875` 分类写集仅解析 `task.writes`、忽略 `task.deletes`，纯删除任务（`writes: []`）被判 `CLASSIFICATION_INCOMPLETE / DISPATCH_NOT_ALLOWED`。
   - `project/role-run.js:520` 排波冲突检测写集未纳入 `task.deletes`。
   - `project/run.js:11785–11803` 盲测公开入口只从写手 `actualPaths` 筛选冻结树尚存文件，仅删除任务结果为空，触发 `project/role-tests.js:267` 的 `EMPTY_RESOLUTION`（`role-tests.js` 冻结不可改）。

---

## 改了什么

本次严格只在 `R11-I5A6` 允许文件清单内修改，未碰 `index.html`、`leader.html`、`project/role-tests.js`、`.env` 与 `.git/`。

### 1. `project/run.js`（P2-1、P2-2、P2-3）
- **P2-1 根因**：`extractModuleExportSurface` 缺局部绑定解析；`derivePostWriteContracts` 在无宿主签名变化时仍用 `declaredContracts` 替换/新增并回传未触及契约；`afterWave` 按同 ID 后写覆盖；`currentRemainingCalls` 未扣除验收预留调用且未累加传输层实际多轮调用消耗。
- **P2-1 修法**：
  - `project/run.js:10715–10866`：在 `extractModuleExportSurface` 中新增局部绑定采集（函数声明、`const/let/var` 函数/箭头函数、单参箭头、重新赋值、对象字面量与别名链 `resolveLocal`），支持 `module.exports = { calc }`、`module.exports = { alias: calc }`、`exports.calc = calc`、`module.exports = calc`、`module.exports = apiObj`、`export { calc }`、`export default calc` 等间接导出提取。
  - `project/run.js:10868–10913`：重构 `derivePostWriteContracts`，只对本写手实际触及且宿主导出面确实发生变化的端点派生契约变更；返回体 `declaredContracts` 无宿主签名证据时绝不替换或新增，仅在存在宿主证据时附带 `declaredHint` 作为差额卡提示；未改动的批准契约不再由写手回传。
  - `project/run.js:11566–11605`：在 `afterWave` 中按改动合并各写手契约，防止后一份沙盒覆盖前一份实算新签名；若同波多份沙盒对同一契约 ID 给出不同实算签名，合并 `__hostSurface` 并标记 `__waveConflict: true`，保证触发 C1 差额卡。
  - `project/run.js:11353–11358` 与 `:11459–11463`：`currentRemainingCalls` 扣除 `card.budget.acceptanceReserve.calls`，并累加宿主传输层返回的 `invoked.callsUsed`（默认 1，多轮写手按真实消耗扣减），使项目管理器自然耗尽预算后 C1 重排的 `addedCalls` 按真实剩余量计算。
- **P2-2 根因**：写后范围检查未向 `assertWriterScope` 传递分操作类型的真实差异与批准写/删清单。
- **P2-2 修法**：
  - `project/run.js:11484–11495`：向 `roleExecution.assertWriterScope` 传入 `allowedWrites: writes`、`allowedDeletes: deletes`、`added: diff.added`、`modified: diff.modified`、`deleted: diff.deleted`。
- **P2-3 根因**：`blindTest` 仅从 `writerResults` 的 `actualPaths` 挑存活公开入口，纯删除任务导致 `publicEntries` 为空而报 `EMPTY_RESOLUTION`。
- **P2-3 修法**：
  - `project/run.js:11882–11926`：当 `actualPaths` 中无冻结树存活文件时，按「任务 `entries` → 批准契约端点 → 冻结树中存活的非测试源码文件（排除 `allowedTestPaths`）」顺序回退选取存活公开入口，严格仅传相对 `specifier`，不改 `project/role-tests.js`。
- **回归测试名**：
  - `test/r11-role-execution.js`：`R11-I5A6 P2-1a（残余套件转正）：经变量间接导出的函数由一参变两参，宿主自算导出面触发 C1 差额卡且不进 D`
  - `test/r11-role-execution.js`：`R11-I5A6 P2-1b（残余+额外边界转正）：导出面未变时返回体自报同 ID 签名变更或新增契约不替换/不新增且不弹虚假差额卡`
  - `test/r11-role-execution.js`：`R11-I5A6 P2-1c（残余套件转正）：两件同波任务中首份改导出签名、后份改另一文件，后份旧签名不覆盖首份新签名，C1 弹差额卡且 D 调用 0 次`
  - `test/r11-role-execution.js`：`R11-I5A6 P2-1d（预算自然耗尽回归）：项目管理器真实执行耗尽预算后触发 C1 重排，差额卡 addedCalls 按真实剩余量计算`
  - `test/r11-role-execution.js`：`R11-I5A6 P2-2（残余套件转正）：普通 writes 授权下写手在私有副本删文件（空 edits）被写后操作校验拒绝，不记 writers-done 且不进冻结归属`
  - `test/r11-role-execution.js`：`R11-I5A6 P2-3（残余+额外边界转正）：仅 deletes（writes:[]）任务分类通过、删除租约与冻结归属生效、盲测从存活公开入口跑通不报 EMPTY_RESOLUTION，合并发布仍强制老板删除确认（R9-DEL）`

### 2. `project/role-execution.js`（P2-1、P2-2）
- **根因**：`assertWriterScope` 仅做路径集合包含检查，未区分 `add`/`modify` 与 `delete`；`createExecutionEchoInvoker` 未透传宿主传输层 `meta.calls`。
- **修法**：
  - `project/role-execution.js:147–202`：扩展 `assertWriterScope`，在提供 `allowedWrites`/`allowedDeletes` 时逐项核对 `deleted ⊆ allowedDeletes` 且 `added ∪ modified ⊆ allowedWrites`，违者返回 `OPERATION_NOT_APPROVED`（含 `reason: 'DELETE_NOT_APPROVED'` / `'WRITE_OP_NOT_APPROVED'`）。
  - `project/role-execution.js:265–274`：`createExecutionEchoInvoker` 透传 `callsUsed`（取传输层正整数 `meta.calls`，缺省为 1）。

### 3. `project/role-plan.js` 与 `project/role-run.js`（P2-3）
- **根因**：`classifyProjectPlan` 与 `buildModuleInputForConflict` 仅消费 `task.writes`，导致纯 `deletes` 任务写集为空。
- **修法**：
  - `project/role-plan.js:875–926`：在 `classifyProjectPlan` 中解析 `task.deletes`（字符串或 `{ path }`），合并为 `combinedWriteEntries` 并记 `hasDelete = true`，纯删除任务不再报 `unverifiable-write-set` / `CLASSIFICATION_INCOMPLETE`，同时保持阻断小任务直通。
  - `project/role-run.js:516–524`：`buildModuleInputForConflict` 将 `task.deletes` 纳入排波冲突检测写集。
- **回归测试名**：
  - `test/r11-role-plan.js`：`R11-I5A6 P2-3（残余套件转正）：纯 deletes 任务（writes 为空）分类写集纳入 deletes 且允许派发、阻断小任务直通`

### 4. `test/r11-role-execution.js` 与 `test/r11-role-plan.js`
- `test/r11-role-plan.js` 新增 1 条正式回归（12 → 13）。
- `test/r11-role-execution.js` 新增 6 条正式回归（19 → 25）；并将 `R11-I5A5 缺口②` 中旧子用例 #2（原构造导出面未变却期望返回体自报触发差额卡，与 I5A5R P2-1 相反）对齐为「候选树真实导出面变更并携带自报提示时在 C1 拦截」，无宿主证据自报不弹卡由新增的 `R11-I5A6 P2-1b` 独立断言。其余既有测试期望值未改。

---

## 正式代码调用点核对（非 `test/`）

| 改动项 | 正式定义位置 | 正式调用点 |
|---|---|---|
| 间接导出面提取 `extractModuleExportSurface` | `project/run.js:10715–10866` | `project/run.js:10889–10890`（`derivePostWriteContracts`） |
| 宿主派生写后契约（无证据不替换）`derivePostWriteContracts` | `project/run.js:10868–10913` | `project/run.js:11535`（`startWriter` 写后阶段） |
| 波内按改动合并契约（防旧签名覆写） | `project/run.js:11566–11605` | `project/run.js:11555`（`afterWave`） |
| 预算预留扣除与多轮调用扣减 | `project/role-execution.js:265–274`、`project/run.js:11353–11358,11459–11463` | `project/run.js:11618`（`roleSplitWaveRecompute`） |
| 写后差异按操作类型核对 `writes`/`deletes` | `project/role-execution.js:147–202` | `project/run.js:11484–11495`（`startWriter` 写后校验） |
| 纯 `deletes` 分类写集与排波冲突写集 | `project/role-plan.js:875–926`、`project/role-run.js:516–524` | `project/role-host-evidence.js:1621`（`classifyProjectPlan`）、`project/role-run.js:530`（`planExecutionWaves`） |
| 仅删除任务盲测存活公开入口回退 | `project/run.js:11882–11926` | `project/run.js:11940`（`runBlindTesterPhase`） |

---

## 测试结果与沙箱限制说明

Node v24.22.1。所有未受沙箱限制的 R11 专项测试与语法检查均在本工作区最终代码上直接执行通过；受当前 macOS 沙箱限制无法运行的测试均已串行实测并如实记录，未跳过、未屏蔽、未改测试凑数。

| 测试命令 | 结果 | 说明 |
|---|---|---|
| `node test/r11-role-plan.js` | **13 passed, 0 failed** | 较 I5A5（12/0）新增 1 条 |
| `node test/r11-role-execution.js` | **25 passed, 0 failed** | 较 I5A5（19/0）新增 6 条（含内置 10/10 变异检查） |
| `node test/r11-role-host-evidence.js` | **29 passed, 0 failed** | 全绿 |
| `node test/r11-role-dependencies.js` | **15 passed, 0 failed** | 全绿 |
| `node test/r11-role-scope.js` | **18 passed, 0 failed** | 全绿 |
| `node test/r11-role-tests.js` | **26 passed, 0 failed** | 全绿 |
| `node test/r11-role-recovery.js` | **14 passed, 0 failed** | 全绿 |
| `node test/r11-role-integration.js` | **71 passed, 0 failed** | 全绿 |
| `node test/r11-role-run.js` | **109 passed, 2 failed** | 仅 2 条因沙箱禁止 `/bin/ps`（`Operation not permitted`：`P1-3/P2-1` 与 `架构必抓变异`）失败，其余 109 条全绿 |
| `node --check project/run.js project/role-plan.js project/role-run.js project/role-execution.js test/r11-role-plan.js test/r11-role-execution.js test/integration.js` | **0 errors** | 语法检查全通过 |
| `npm test`（`node test/unit.js`） | **沙箱受阻（未通过）** | 无网络沙箱禁止绑定 `127.0.0.1`（`Error: listen EPERM: operation not permitted 127.0.0.1`），交由 `R11-I5A6R` 本机串行亲跑 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **沙箱受阻（未通过）** | 沙箱桌面路径 `ENOENT: .../Desktop/qoder-test-note.txt` 与 Electron `SIGTRAP`，交由 `R11-I5A6R` 本机串行亲跑 |

### 禁区核对
- `project/role-tests.js` SHA-256：`1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`（与 `R11-I5A4R` / `R11-I5A5R` 基线完全一致，未改动）。
- `index.html`、`leader.html`、`.env`、`.git/` 均未改动；全程未运行任何 `git` 命令。

---

## 独立变异测试（`/tmp/r11-i5a6-mut` 副本亲手执行）

在 `/tmp/r11-i5a6-mut` 独立副本（链接 `node_modules` 并补齐根目录源码）中先核对基线全绿（`r11-role-plan.js` **13 passed, 0 failed**、`r11-role-execution.js` **25 passed, 0 failed**），随后逐条注入 8 条独立变异（三条 P2 各 ≥ 2 条），全部捕获后再清理 `/tmp/r11-i5a6-mut`：

| 编号 | 对应 P2 | 变异位置与内容 | 验证套件 | 变异后计数 | 结论 |
|---|---|---|---|---|---|
| M1 | P2-1 | `project/run.js`：`extractModuleExportSurface` 中 `resolveLocal` 直接返回 `null`（关闭间接导出解析） | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |
| M2 | P2-1 | `project/run.js`：`derivePostWriteContracts` 在无宿主签名证据时允许返回体 `declaredById` 替换契约 | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |
| M3 | P2-1 | `project/run.js`：回退 `derivePostWriteContracts` 回传未改契约且 `afterWave` 后写覆盖（`prev = null`） | `test/r11-role-execution.js` | 23 passed, 2 failed | **捕获** |
| M4 | P2-1 | `project/run.js`：`startWriter` 关闭 `invoked.callsUsed` 多轮消耗累加 | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |
| M5 | P2-2 | `project/run.js`：调用 `assertWriterScope` 时省略 `allowedWrites`/`allowedDeletes`/`deleted` | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |
| M6 | P2-2 | `project/role-execution.js`：`assertWriterScope` 跳过 `unauthorizedDeletes` 判定 | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |
| M7 | P2-3 | `project/role-plan.js`：`classifyProjectPlan` 仅取 `parsedWrites.entries`（忽略 `parsedDeletes.entries`） | `test/r11-role-plan.js` | 12 passed, 1 failed | **捕获** |
| M8 | P2-3 | `project/run.js`：`blindTest` 关闭 `publicEntries.length === 0` 时的存活公开入口回退 | `test/r11-role-execution.js` | 24 passed, 1 failed | **捕获** |

**汇总**：**8 条变异，8 条捕获，0 条漏网**。
