# R11-I5A8 交付文档

## 起因

R11-I5A7R 复核（`docs/review-r11-i5a7.md`「新增缺口」节）在未变异生产源码上复现 3 条 P2（4 个新增反例 0/4）与 1 条漏网变异（N30）：
1. **P2-1（导出面）**：`project/run.js` 的 `isModuleExportsExpr` 只认点号 `module.exports`，未认静态方括号 `module['exports']`，且对非常规 `module`/`exports` 导出形态（`Object.assign`、`Object.defineProperty`、别名 `const m = module`、计算属性等）缺少「认不出就保守」的未知兜底，导致间接导出变更漏弹 C1 差额卡。
2. **P2-2（纯删除公开入口）**：`project/run.js` 在 `package.json` 同时声明 `exports` 与 `main`/`module`/`bin` 时把全部目标并入接口包，未遵循 Node 自身「有 `exports` 只认 `exports`」的单入口解析规则；`isProjectTestPath` 也未剔除 `scripts.test` 或冻结测试命令所引用的测试文件（如 `verify.js`），且清单歧义时未保守拒收 `PUBLIC_ENTRY_UNAVAILABLE`。
3. **P2-3（波前额度预检）**：`project/run.js` 仅在波后做事后超额复算，当上一波耗尽全部工作额度（剩余 0）或剩余额度不足下一波并发任务数时，仍会启动下一波写手后才停在补额卡。
4. **N30（漏网变异）**：关闭 D 入口前二次预算闸门时，原专项被 C1 提前覆盖而仍为 29/0，缺少「C1 未拦住、仅靠 D 前二次预算闸门独立拦截」的回归。

## 改了什么

### 1. `project/run.js`
- **根因 → 修法（P2-1 导出面「认不出就保守」）**：
  - `extractModuleExportSurface`（`project/run.js:10814–11075`）：`isModuleExportsExpr`（`:10815`）同时识别点号 `module.exports` 与静态字符串方括号 `module['exports']`；对对象计算键、未解析展开、动态调用默认导出等非常规形状标记 `unknownSurface: true`；新增第三遍全 AST 扫描 `walkAst`（`:11029–11064`），凡出现不在已认顶层导出语句中的 `module`/`exports` 引用（含 `Object.assign(module.exports, ...)`、`Object.defineProperty(exports, ...)`、别名 `const m = module`、计算属性 `module[key]`、分支/函数内修改等），整个文件导出面一律返回 `{ exists: true, unknownSurface: true, reason, exports: [] }`。
  - `derivePostWriteContracts`（`:11108–11120`）：将 `baseSurf.unknownSurface || candSurf.unknownSurface` 纳入 `surfaceUnknown`，触发宿主契约变更并弹 C1 差额卡，绝不按无变化放行。
  - 顺修 `getTrustedProposal`（`:3271`）：分级摘要补传 `requiresSerialByOpaqueDependency: host.built.classification.requiresSerialByOpaqueDependency === true`，避免含不透明依赖（如 `module[key]`）的基线文件在出卡时与复算摘要发生假冲突。
  - **回归测试名**：`R11-I5A8 P2-1（复核反例 1）：静态方括号 module["exports"] 间接导出参数变更必须弹差额卡且 D 零调用`、`R11-I5A8 兜底 A/B（未识别导出形态→保守未知弹差额卡）：Object.assign / defineProperty / 别名 module / 计算属性均弹卡`。
- **根因 → 修法（P2-2 纯删除公开入口单入口与测试命令剔除）**：
  - `blindTest`（`project/run.js:12193–12360`）：读取冻结树 `package.json`，抽取 `scripts.test` 与卡面/运行态冻结测试命令（含 `npm test` / `npm run <script>` 递归展开）引用的全部文件路径存入 `commandTestPaths`（`:12202–12266`），在 `isProjectTestPath`（`:12266`）中一并剔除。
  - 新增 `resolveNodeManifestEntry`（`:12275–12316`）：严格按 Node 自身解析规则选出唯一入口——声明 `exports` 时只认 `exports`（绝不并入 `main`/`module`/`bin`），遇到数组回退、缺根入口 `.`、通配符 `*`、子路径与条件键混用、不支持条件或无 `exports`/`main` 等歧义/不可解析形状一律返回 `null`，由 `:12349–12356` 拒并归因 `PUBLIC_ENTRY_UNAVAILABLE`。
  - **回归测试名**：`R11-I5A8 P2-2（复核反例 2a/2b + 歧义清单兜底）：纯删除严格按 Node 规则只交唯一公开入口且剔除 scripts.test 引用文件`。
- **根因 → 修法（P2-3 波前剩余工作额度预检）**：
  - 统一 `currentRemainingCalls`（`:11585–11589`）与 `currentBudgetOverrunCalls`（`:11590–11594`）使用同一写手上限 `Math.max(0, maxCallsBudget - requiredTesterCalls)`。
  - 新增 `beforeWave`（`:11596–11627`）并传入 `roleExecution.runRoleSplitExecution`（`:12520`）：每波启动写手前检查 `rem <= 0 || rem < needed`，不足即暂存补额差额卡、停在 `awaiting-delta`（`stage: 'pre-wave'`），本波写手零调用、D 零调用。
  - **回归测试名**：`R11-I5A8 P2-3（复核反例 3 + 波前并发不足兜底）：波前剩余工作额度为零或不足本波任务数时停在补额卡且本波写手零调用`。

### 2. `project/role-execution.js`
- **根因 → 修法**：`executeRoleSplitRun`（`project/role-execution.js:322, 384–418`）新增 `beforeWave` 钩子并在每波 `Promise.all(waveTasks.map(...startWriter...))` 之前调用；预检失败时经 `stageConflict` 暂存补额卡并直接返回 `stage: 'pre-wave'`、`code: 'DELTA_APPROVAL_REQUIRED'`，保证本波写手零调用。

### 3. `test/r11-role-execution.js`
- 新增 5 组回归（29 → 34 条）：
  - `R11-I5A8 P2-1（复核反例 1）：静态方括号 module["exports"] 间接导出参数变更必须弹差额卡且 D 零调用`（含同结构仅改实现体正控）
  - `R11-I5A8 兜底 A/B（未识别导出形态→保守未知弹差额卡）：Object.assign / defineProperty / 别名 module / 计算属性均弹卡`（6 种未识别导出形态双边同形反例）
  - `R11-I5A8 P2-2（复核反例 2a/2b + 歧义清单兜底）：纯删除严格按 Node 规则只交唯一公开入口且剔除 scripts.test 引用文件`（反例 2a + 2b + 5 种歧义清单）
  - `R11-I5A8 P2-3（复核反例 3 + 波前并发不足兜底）：波前剩余工作额度为零或不足本波任务数时停在补额卡且本波写手零调用`（反例 3 + 剩余 1 不够并行 2 任务兜底）
  - `R11-I5A8 N30（漏网变异转正）：C1 未拦预算超额时必须由 D 前二次预算闸门独立拦住并停在补额卡（D 零调用）`

### 4. 未触碰禁区核对
- 未改 `index.html`、`leader.html`、`project/role-tests.js`。
- `project/role-tests.js` SHA-256：`1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`（与 I5A7R 报告一致）。

## 正式调用点

| 环节 | 正式调用点 |
| --- | --- |
| 导出面静态方括号与未知兜底 | `project/run.js:10815`（`isModuleExportsExpr`）、`:11029–11069`（`walkAst` 全 AST 扫描与 `unknownSurface`）、`:11108–11120`（`derivePostWriteContracts` 触发差额卡）、`:3271`（`getTrustedProposal` 分级摘要 `requiresSerialByOpaqueDependency`） |
| 纯删除唯一公开入口与测试命令剔除 | `project/run.js:12202–12266`（`commandTestPaths` 与 `isProjectTestPath`）、`:12275–12316`（`resolveNodeManifestEntry`）、`:12346–12356`（仅交单入口，无则 `PUBLIC_ENTRY_UNAVAILABLE`） |
| 波前剩余工作额度预检 | `project/run.js:11596–11627`（`beforeWave`）、`project/run.js:12520`（传入 `runRoleSplitExecution`）→ `project/role-execution.js:384–418`（波次启动前拦截并 `stageConflict`） |
| D 前二次预算闸门 | `project/run.js:12131–12151`（`preBlindOverrun = currentBudgetOverrunCalls()`） |

## 串行测试结果

Node v24.22.1，npm 11.19.1（沙箱环境）：

| 套件 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 计划专项 | `node -r ./test/_isolate-env.js test/r11-role-plan.js` | **13 passed, 0 failed** | 全绿 |
| 执行专项 | `node -r ./test/_isolate-env.js test/r11-role-execution.js` | **34 passed, 0 failed** | 全绿（较 I5A7 增加 5 组 I5A8 回归） |
| 宿主证据专项 | `node -r ./test/_isolate-env.js test/r11-role-host-evidence.js` | **29 passed, 0 failed** | 全绿 |
| 发布集成专项 | `node -r ./test/_isolate-env.js test/r11-role-integration.js` | **71 passed, 0 failed** | 全绿 |
| 运行专项 | `node -r ./test/_isolate-env.js test/r11-role-run.js` | **118 passed, 2 failed** | 2 条失败为沙箱禁止 `/bin/ps`（`P1-3/P2-1 锁探活` 与 `架构必抓变异`，与 I5A5/I5A6/I5A7 沙箱环境表现一致），非本行改动引入 |
| 全量单测 | `npm test` | **沙箱无法运行** | 沙箱无网络监听权限，在 `test/unit.js` 首条本地 HTTP mock 处报 `Error: listen EPERM: operation not permitted 127.0.0.1` |
| 全量集成 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **沙箱无法运行** | Electron 沙箱报 `sandbox_extension_issue_file_to_process failed ... 1 (Operation not permitted)` 及 `$HOME/Desktop/qoder-test-note.txt` `ENOENT` 后 `SIGTRAP` 退出 |

> 需由复核员（R11-I5A8R）在非沙箱环境串行补跑 `npm test` 与 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 核对全量计数。

## 独立变异测试（/tmp 副本亲手执行）

在 `/tmp/r11-i5a8-mut-*` 独立副本中逐条写入变异、执行 `node --check` 语法检查后运行 `node -r ./test/_isolate-env.js test/r11-role-execution.js`（基线 **34 passed, 0 failed**），每条跑完恢复原文件并清理临时目录：

| 变异 | 文件 | 改动 | 实跑计数 | 捕获用例 |
| --- | --- | --- | --- | --- |
| M1 | `project/run.js` | `isModuleExportsExpr` 去掉静态方括号 `module['exports']` 分支 | **33/1** | `R11-I5A8 P2-1` |
| M2 | `project/run.js` | `derivePostWriteContracts` 忽略 `unknownSurface`（未知形态按没变化放行） | **33/1** | `R11-I5A8 兜底 A/B` |
| M3 | `project/run.js` | 跳过全 AST 第三遍未识别 `module`/`exports` 引用扫描 `walkAst` | **33/1** | `R11-I5A8 兜底 A/B` |
| M4 | `project/run.js` | 纯删除有 `exports` 时仍并入 `main`（多交入口） | **33/1** | `R11-I5A8 P2-2` |
| M5 | `project/run.js` | 纯删除 `isProjectTestPath` 不剔除 `commandTestPaths`（`scripts.test` / 冻结测试命令引用文件） | **33/1** | `R11-I5A8 P2-2` |
| M6 | `project/run.js` | 纯删除清单歧义（`exports` 回退数组）时取首项放行而非拒绝 | **33/1** | `R11-I5A8 P2-2` |
| M7 | `project/role-execution.js` | 波前跳过 `beforeWave` 额度预检 | **33/1** | `R11-I5A8 P2-3` |
| M8（N30） | `project/run.js` | 只关闭 D 入口前二次预算闸门（`preBlindOverrun = 0`） | **33/1** | `R11-I5A8 N30` |

**变异汇总：8/8 捕获（0 漏网）。**
