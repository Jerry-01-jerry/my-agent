# R11-I5A10 移交文档（Gemini · 首版收口）

## 起因

根据老板 12-01 12:08 批准的首版收口方案及 `docs/review-r11-i5a9.md`「新增实测」节的复核结论，上一轮（`R11-I5A9`）暴露了两类持续追打边角写法的结构性问题：
1. **导出面语义推算作弹卡闸门存在固有漏网风险**：仅靠枚举 CJS/ESM 导出语义难以穷尽动态与复合写法（如 `I5A9R` 新增的 4 条反例：同文件两次 `module.exports` 赋值对调顺序、`for-of` 非声明左值重赋值导出函数、ESM 重导出换源/本地绑定、新增文件 `public-new.js` 首次导出具名函数）。
2. **首版维护「只删除文件」任务的盲测公开入口回退链复杂度高且收益不匹配**：纯删除场景在 `scripts.test` 提及无后缀入口文件或批准契约混合端点等边角下仍需复杂兜底，而首版实际只需支持「有写有删」任务，纯删除文件由用户手动删除即可。

因此 `R11-I5A10` 完成两项首版收口改动：用 AST 骨架比对取代导出面语义推算作为 C1 弹卡闸门；在出卡/分类阶段直接拒派只删除任务（`DELETE_ONLY_UNSUPPORTED_V1`）并移除纯删除盲测入口回退链，同时保持「有写有删」任务及 `R9-DEL` 老板单独删除确认完整不变。

## 改了什么

### 1. 根因 → 改法（含正式调用点行号）→ 回归测试对照

| 编号 | 根因 | 改法与正式调用点行号 | 对应回归测试 |
|---|---|---|---|
| ① | 导出面语义推算 `extractModuleExportSurface` 决定 C1 放行/弹卡，遇到双根赋值换序、`for-of` 重赋值导出绑定、ESM 重导出换源、新增文件首次导出、默认参数/类方法参数/函数体内写 `exports` 等写法易漏网 | 在 `project/run.js:11163` 新增 `extractModuleSkeleton(absFilePath)`：用 `acorn` 解析 AST，剥离注释与位置元数据（`start/end/loc/range/raw/*Comments`），把所有函数体（`FunctionDeclaration`、`FunctionExpression`、`ArrowFunctionExpression`、`MethodDefinition`）统一替换为 `{ type: '__FunctionBody__' }`，**完整保留参数列表（含默认值）与顶层全部语句及顺序**；并独立扫描新增文件导出语法（`export`/`module`/`exports`）、解析失败、函数体内写 `module`/`exports` 或重赋值/变更顶层导出绑定（含 `ForInStatement`/`ForOfStatement` 非声明 `left`、`Object.assign/defineProperty`、`Reflect.*`）、以及顶层动态导出调用（`module.exports = makeApi()`）。<br>在 `project/run.js:11626` 改写 `derivePostWriteContracts`：**放行/弹卡决策 100% 由 `extractModuleSkeleton` 骨架比对承担**（无契约文件主差额 ID 为 `__skeleton__:<rel>`，批准契约端点写入 `__hostSkeleton`）；`extractModuleExportSurface` 仅作契约展示信息附带，绝不决定放行或拦截。 | `test/r11-role-execution.js`：<br>- `R11-I5A10 导出四例转正（I5A9R 边界失败 1/2/3/4）`<br>- `R11-I5A10 未见过写法反例（4 条）`<br>- `R11-I5A10 正控：仅改函数体、注释与空行` |
| ② | 只删除任务（`deletes` 非空且 `writes` 为空）仍进入写手与盲测流程，依赖复杂的 `package.json` Node 解析器与测试命令文本剔除回退链 | 1. 在 `project/role-run.js:1508–1516`（`normalizeRoleSplitTasks`）检测 `taskDeletes.length > 0 && taskWrites.length === 0`，直接返回 `fail('DELETE_ONLY_UNSUPPORTED_V1', '首版不支持只删除文件的任务，请手动删除。', { taskId, deletes })`，出卡阶段即拒派、写手与测试员零调用。<br>2. 在 `project/role-plan.js:893–898`、`1167–1168`、`1245`（`classifyProjectPlan`）检测只删除任务，置 `dispatchAllowed = false` 并返回 `code: 'DELETE_ONLY_UNSUPPORTED_V1'` 与 `detail: '首版不支持只删除文件的任务，请手动删除。'`（不污染 `large` 分级口径）。<br>3. 在 `project/run.js:12827–12869`（`blindTest`）移除整套纯删除公开入口回退链（`frozenPkg`、`collectTestCommandText`、`isMentionedInTestCommands`、`resolveNodeManifestEntry` 及顶部不再使用的 `Module` 引入），仅收录写手实际改动且存活于冻结树内的公开入口；同时保持有写有删与 `R9-DEL`（`project/role-run.js` `stageMergeCard` 删除敏感项确认）完全不变。 | `test/r11-role-plan.js`：<br>- `R11-I5A6 P2-3（R11-I5A10 首版收口更新期望）`<br>`test/r11-role-execution.js`：<br>- `R11-I5A10 首版拒派只删除（含 I5A9R P2-2 两例）与有写有删正控（R9-DEL 保持不变）` |

### 2. 获准更新期望的只删除旧用例清单（严格限定于只删除用例，其余旧期望零修改）

依据老板 12-01 12:08 批准的范围变更，仅将以下只删除旧用例的期望更新为「出卡/分类阶段拒派 `DELETE_ONLY_UNSUPPORTED_V1`、`首版不支持只删除文件的任务，请手动删除。`、写手与测试员零调用」，**未修改任何非删除旧用例期望**：

1. `test/r11-role-plan.js`：`R11-I5A6 P2-3`（纯 `deletes` 任务分类测试）
2. `test/r11-role-execution.js`：`R11-I5A6 P2-3`（仅 `deletes` 端到端测试）
3. `test/r11-role-execution.js`：`R11-I5A7 P2-2`（纯删除盲测清单严格入口 + 无公开入口）
4. `test/r11-role-execution.js`：`R11-I5A8 P2-2`（纯删除 Node 规则 + `scripts.test` + 歧义清单兜底）
5. `test/r11-role-execution.js`：`R11-I5A9 P2-2`（纯删除 Node 解析器 / `task.entries` / 内联测试命令）
6. `test/r11-role-execution.js`：`R11-I5A9 未见过写法反例` 中的**子用例 C1、C2、D**（仅更新纯删除子用例；同测试中的导出子用例 A、B 一字未改）

### 3. 修改文件清单与冻结文件校验

- **修改的文件（均在允许清单内）**：
  - `project/run.js`
  - `project/role-run.js`
  - `project/role-plan.js`
  - `test/r11-role-plan.js`
  - `test/r11-role-execution.js`
  - `docs/handoff-r11-i5a10.md`
  - `tasks/BOARD.md`（仅将 `R11-I5A10` 行状态改为 `待验收`）
- **未触碰受保护文件**：未修改 `index.html`、`leader.html`、`project/role-tests.js`、`.env`、`.git/`、`.gitignore`。
- **`project/role-tests.js` SHA-256 核验（未修改）**：
  `1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`

### 4. 测试结果（含沙箱限制如实说明）

- **语法检查**：`node --check project/run.js project/role-run.js project/role-plan.js test/r11-role-plan.js test/r11-role-execution.js` → 全部通过（`SYNTAX_OK`）。
- **R11 专项测试套件（全部带 `-r ./test/_isolate-env.js` 隔离 `.env`）**：
  - `test/r11-role-execution.js`：**41 passed, 0 failed**（含全部 4 条 `R11-I5A10` 新回归 + 10 条内置变异 10/10 捕获）
  - `test/r11-role-plan.js`：**13 passed, 0 failed**
  - `test/r11-role-dependencies.js`：**15 passed, 0 failed**
  - `test/r11-role-scope.js`：**18 passed, 0 failed**
  - `test/r11-role-tests.js`：**26 passed, 0 failed**
  - `test/r11-role-recovery.js`：**14 passed, 0 failed**
  - `test/r11-role-integration.js`：**71 passed, 0 failed**
  - `test/r11-role-host-evidence.js`：**29 passed, 0 failed**
  - `test/r11-role-run.js`：**125 passed, 2 failed**（失败的 2 条均为沙箱禁止 `/bin/ps` 查询外部进程权限导致的已知环境限制：`P1-3/P2-1` 与 `架构必抓变异`）
- **沙箱无法完整运行的宿主机套件（如实记录）**：
  - `npm test`：在无网沙箱中因禁止绑定本地回环端口报 `Error: listen EPERM: operation not permitted 127.0.0.1` 中止，待复核方在宿主机串行运行。
  - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：在沙箱中 Electron 进程因无图形/沙箱信号限制退出（`Electron exited with signal SIGTRAP`），待复核方在宿主机串行运行。

### 5. `/tmp` 副本独立变异测试（8/8 捕获，已清理临时目录）

基线（未变异 `/tmp/r11-i5a10-mut` 副本）：`test/r11-role-execution.js` **41 passed, 0 failed**；`test/r11-role-plan.js` **13 passed, 0 failed**。

| 变异编号 | 变异点与描述 | 目标套件 | 结果（精确计数） | 捕获状态 |
|---|---|---|---|---|
| M1 | `project/run.js`：AST 骨架丢弃函数参数列表（`params` 置空） | `test/r11-role-execution.js` | `31 passed, 10 failed` | CAPTURED |
| M2 | `project/run.js`：AST 骨架忽略顶层语句顺序（对 `Program.body` 排序） | `test/r11-role-execution.js` | `40 passed, 1 failed` | CAPTURED |
| M3 | `project/run.js`：跳过新增文件导出检查 | `test/r11-role-execution.js` | `40 passed, 1 failed` | CAPTURED |
| M4 | `project/run.js`：跳过函数体内写 `module`/`exports` 检查 | `test/r11-role-execution.js` | `40 passed, 1 failed` | CAPTURED |
| M5 | `project/run.js`：跳过 `for-in`/`for-of` 非声明左值重赋值导出绑定检查 | `test/r11-role-execution.js` | `40 passed, 1 failed` | CAPTURED |
| M6 | `project/role-run.js`：出卡阶段放行只删除任务 | `test/r11-role-execution.js` | `35 passed, 6 failed` | CAPTURED |
| M7 | `project/role-plan.js`：分类阶段放行只删除任务 | `test/r11-role-plan.js` | `12 passed, 1 failed` | CAPTURED |
| M8 | `project/run.js`：改函数体也弹差额卡（验证正控能变红） | `test/r11-role-execution.js` | `33 passed, 8 failed` | CAPTURED |

**变异汇总**：**8/8 捕获（0 漏网）**。
