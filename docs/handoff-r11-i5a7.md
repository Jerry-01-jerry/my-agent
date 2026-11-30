# R11-I5A7 交接报告（Gemini）

## 起因

`R11-I5A6R` 复核报告（`docs/review-r11-i5a6.md`）确认上一轮三项 P2 均已收住、子用例 #2 改写正当、删除发布老板单独确认成立，但新增探针复现 3 条 P2 及 1 条漏网变异（N26）：

1. **P2-1（多 declarator 间接导出漏判）**：`project/run.js` 原正则局部绑定扫描仅匹配单条 `const`/`let`/`var` 声明的第一个变量，漏掉第 2、3 个 declarator，导致 `const pad = 1, calc = (x) => ...` 改为两参后波后被判 `clean` 并直接进入 D。
2. **P2-2（纯删除盲测扩大公开入口）**：`project/run.js` 仅删除任务在缺少任务显式 `entries` 与契约端点时，回退枚举冻结树全部存活源码文件，把 `internal.js` 及根目录 `test.js` 一并塞进盲测接口包。
3. **P2-3（写手耗尽总预算仍启动 D）**：无结构冲突的干净波在写手实际消耗超过卡面预算（扣验收预留后）时，`project/role-run.js:821–824` 干净波分支未检查预算耗尽，`project/run.js` 起 D 前也缺少总预算闸门，仍启动测试员并记 `writers-done`。
4. **N26（漏网变异）**：原测试只校验波后合并最终停在 `awaiting-delta`，未直接断言每个写手只回传自己实际改动的契约；写手把未改动的批准契约一并回传时未被现有测试标红。

## 改了什么

### 1. P2-1：改用 `acorn` AST 提取导出面，解析失败保守视未知发差额卡
- **根因**：正则无法可靠覆盖单语句多 declarator、嵌套参数与复杂语法，且解析异常风险高。
- **修复与正式调用点**：
  - `project/run.js:10711–10980`（`extractModuleExportSurface`）：替换为已装 `acorn`（`package.json` 锁定 `8.18.0`）AST 解析（支持 `.js`/`.cjs`/`.mjs` 的 `script`/`module` 回退及 `.json`），遍历 `VariableDeclaration.declarations` 全部 declarator（涵盖第 2、3 个及后续变量）、`FunctionDeclaration`、`ClassDeclaration`、顶层赋值与 CJS/ESM 间接导出；若 `acorn` 解析失败，保守返回 `{ exists: true, parseError: true, exports: [] }`。
  - `project/run.js:10985–11033`（`derivePostWriteContracts`）：新增 `surfaceUnknown = Boolean(baseSurf.parseError || candSurf.parseError)` 判定；解析失败时视导出面未知并写入 `__hostSurface[ep] = { exists, unknown: true, parseError: true }`，强制走 C1 差额卡，绝不当无变化放行。
- **正式回归**：`test/r11-role-execution.js` — `R11-I5A7 P2-1（I5A6R 反例转正）：单条 const 多 declarator 间接导出变更触发 C1 差额卡，AST 解析失败保守视未知发卡而非当无变化放行`。

### 2. P2-2：纯删除盲测严格只取清单声明的真实项目公开入口，无入口时拒绝并走 E 归因
- **根因**：原兜底逻辑在任务 `entries` 与契约端点为空时调用 `listRoleSplitTree(frozenRoot)` 枚举全部存活源码文件，且未过滤根目录 `test.js` 等测试文件。
- **修复与正式调用点**：
  - `project/run.js:12036–12131`（`blindTest` 公开入口构建与回退）：
    - 新增 `isProjectTestPath` 严格排除 `allowedTestPaths`、`test/`、`tests/`、`__tests__/`、`spec/`、`specs/` 以及任意层级的 `test.*`/`tests.*`/`spec.*`/`specs.*`/`*.test.*`/`*.spec.*`（含根目录 `test.js`）。
    - 仅删除任务回退严格限定为：任务显式 `entries` → 批准契约端点 → `package.json` 声明的真实公开入口（`main`、`module`、`exports` 字符串/数组/条件映射、`bin`，跳过通配符与 `package.json`），彻底移除 `listRoleSplitTree(frozenRoot)` 兜底。
    - 若冻结树中无任何真实公开入口存活，立即返回 `{ ok: false, code: 'PUBLIC_ENTRY_UNAVAILABLE', detail }`（测试员调用 0 次），并由 `project/role-execution.js:285–290` 自动走 E 归因。
  - **既有夹具对齐说明**：`test/r11-role-execution.js` 中 `R11-I5A6 P2-3` 用例（原由 I5A6 编写）的测试夹具 `package.json` 原未写 `main` 字段；本轮仅在该夹具 `package.json` 补上 `"main": "./a.js"`（全部既有断言原封不动保留），使其符合新规范下「清单声明真实公开入口」的正控场景。
- **正式回归**：`test/r11-role-execution.js` — `R11-I5A7 P2-2（I5A6R 反例转正）：纯删除盲测只取 package.json 真实公开入口（严禁内部模块与根目录 test.js/测试文件入包）；无公开入口时拒绝并走 E 归因`。

### 3. P2-3：起 D 前总预算闸门与 `role-run.js` 干净波预算耗尽拦截
- **根因**：`project/run.js` 只在波后扣减 `spentCalls` 并传给 `remainingCalls`，`project/role-run.js:821–824` 干净波分支未检出预算耗尽，且起 D 前无总预算闸门。
- **修复与正式调用点**：
  - `project/role-run.js:644,736–743,820–853`（`checkPostFreezeNewEdges`）：新增 `budgetOverrunCalls` 参数；在 `conflicts.length === 0` 干净波分支校验 `budgetOverrun === 0`，耗尽时返回 `ok: false`、`needsDeltaApproval: true`、`needsDeltaCard: true`、`delta.addedCalls = Math.max(extraCallsNeeded, budgetOverrun)` 及 `reasons: ['budget-exhausted', 'extra-calls-needed']`。
  - `project/run.js:11474–11484,11751,11761`：新增 `currentBudgetOverrunCalls()`（基于 `maxCallsBudget - Math.max(1, acceptanceReserveCalls)` 计算写手超额次数），波后传给 `roleSplitWaveRecompute` → `checkPostFreezeNewEdges`。
  - `project/run.js:11988–12008`（`blindTest` 入口）：起 D 前再次执行总预算闸门，若 `preBlindOverrun > 0` 直接暂存补额差额卡并返回 `DELTA_APPROVAL_REQUIRED`，零启动测试员。
  - `project/role-execution.js:573–588`：`blindTest` 返回 `deltaCard`/`delta` 时透传给上层，确保状态收口为 `awaiting-delta`。
- **正式回归**：`test/r11-role-execution.js` — `R11-I5A7 P2-3（I5A6R 反例转正）：无结构冲突干净波写手耗尽预算（卡面 7 次、写手回执 8 次）必须停在补额差额卡、零启动 D，且 role-run clean-wave 分支同步拦截`。

### 4. N26：直接断言每个写手只回传实际改动的契约
- **根因**：波内合并容忍了未改动沙盒回传旧批准契约，导致 N26 变异未触发断言失败。
- **修复与正式调用点**：
  - `project/run.js:12315–12320`（`recordRoleSplitRun`）：在运行态落账 `writerContracts`（按 `taskId` 记录各写手 `derivePostWriteContracts` 实际回传的契约列表）。
- **正式回归**：`test/r11-role-execution.js` — `R11-I5A7 N26（漏网变异转正）：每个写手只回传自己实际改动的契约，未改动批准契约的写手必须回传空契约列表`（覆盖双任务同波未改导出面写手必为 `[]` 与单任务仅改实现体写手必为 `[]`）。

## 冻结文件完整性核验

- `project/role-tests.js` 未做任何修改，SHA-256 与基线逐字节一致：
  `1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`
- 未修改 `index.html`、`leader.html`、`.env`、`.git/`、`.gitignore`，全程未运行任何 `git` 命令。

## 测试结果（Node v24.22.1，串行 + 隔离 `.env`）

| 套件 / 命令 | 结果 | 备注 |
| --- | --- | --- |
| `node --check project/run.js project/role-run.js project/role-execution.js test/r11-role-execution.js` | 全通过 | 0 错误 |
| `node -r ./test/_isolate-env.js test/r11-role-execution.js` | **29 passed, 0 failed** | 新增 4 条 R11-I5A7 正式回归全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-plan.js` | **13 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-host-evidence.js` | **29 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-dependencies.js` | **15 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-scope.js` | **18 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-tests.js` | **26 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-recovery.js` | **14 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-integration.js` | **71 passed, 0 failed** | 全绿 |
| `node -r ./test/_isolate-env.js test/r11-role-run.js` | **113 passed, 2 failed** | 2 条失败均为沙箱禁 `/bin/ps`（`Operation not permitted`）：`P1-3/P2-1`、`架构必抓变异`（较上轮新增 4 条全绿） |
| `npm test` | 沙箱受阻 | 无网络沙箱禁止绑定 `127.0.0.1`（`Error: listen EPERM: operation not permitted 127.0.0.1`），需宿主机验收复跑 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 沙箱受阻 | 沙箱内 `ENOENT: open '/Users/a1/.gemini/users/user1/Desktop/qoder-test-note.txt'` + Electron `SIGTRAP`，需宿主机验收复跑 |

## `/tmp` 副本独立变异测试（8/8 全部捕获）

在 `/tmp/r11-i5a7-mut` 独立副本（不含 `.git`/`.env`）先确认基线 `test/r11-role-execution.js` **29 passed, 0 failed**，再逐条单点注入、做 `node --check`、跑完完整套件后恢复，最后清理临时目录：

| 编号 | 对应项 | 注入变异 | 语法检查 | `r11-role-execution.js` 计数 | 捕获结果 |
| --- | --- | --- | --- | --- | --- |
| M1 | P2-1 | `collectVarDecl` 遍历完第 1 个 declarator 即 `break` | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-1` 失败） |
| M2 | P2-1 | AST 解析失败当作无变化放行（不置 `surfaceUnknown`、不发差额卡） | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-1` 失败） |
| M3 | P2-1 | 禁用局部绑定间接导出解析（`resolveLocal` 恒返回 `null`） | OK | 27 passed, 2 failed | 已捕获（`R11-I5A6 P2-1a`、`R11-I5A7 P2-1` 失败） |
| M4 | P2-2 | 纯删除盲测扩大到冻结树任意存活 `.js`（含 `internal.js`、根目录 `test.js`） | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-2` 失败） |
| M5 | P2-2 | 无清单公开入口时不返回 `PUBLIC_ENTRY_UNAVAILABLE` 而回退到任意存活内部文件 | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-2` 失败） |
| M6 | P2-3 | 关闭 `project/run.js` `currentBudgetOverrunCalls()`（恒返回 `0`） | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-3` 失败） |
| M7 | P2-3 | 关闭 `project/role-run.js:824` 干净波分支的 `budgetOverrun === 0` 检查 | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 P2-3` 失败） |
| M8 | N26 | `derivePostWriteContracts` 将未改动批准契约也推入 `changedContracts` 回传 | OK | 28 passed, 1 failed | 已捕获（`R11-I5A7 N26` 失败） |
