# R11-I5A9 交接文档（修 I5A8R 两条 P2：改结构不补写法）

## 起因

`R11-I5A8R` 复核（[`docs/review-r11-i5a8.md`](./review-r11-i5a8.md)「新发现」节）在真实项目管理器下跑出新增边界套件 **6 条失败**，归结为两条结构性 P2：

1. **P2-1（导出面漏扫与绑定覆盖）**：
   - `derivePostWriteContracts` 仅遍历 `approvedContracts` 端点，当计划未声明契约时，写手将静态 CJS 导出改成 `Object.assign(module.exports, ...)` 等未知形态会被直接忽略、未弹 C1 差额卡即放行进 D。
   - `extractModuleExportSurface` 第一遍用 `localBindings.set(left.name, ...)` 覆盖重赋值局部绑定，导致先赋给 `exports.calc`、后在文件下方重赋值的绑定按末次赋值覆盖，掩盖了真实导出函数参数变更。
2. **P2-2（纯删除入口自写解析与绕过）**：
   - `resolveNodeManifestEntry` 手写条件优先级（`['node', 'require', 'default']`）并配合 `resolveExistingFrozenFile` 自写补后缀（`.js`/`.cjs`/`.mjs`），违背 Node 按键声明顺序解析 `{ default: './a.js', require: './internal.js' }` 与 `exports: './a'` 报 `MODULE_NOT_FOUND` 的真实语义。
   - 纯删除回退链路先收 `task.entries` 与契约端点，允许任务 `entries` 绕过 `package.json` 导出清单交出 `./internal.js`。
   - 测试命令过滤仅做空白分词与文件探针，漏掉 `node -e "require('./verify')"` 等内联命令提及的入口文件。

## 改了什么

### 1. P2-1：全改动源码导出面核验 + 重赋值绑定整文件判未知（`project/run.js`）
- **重赋值/改写局部绑定全 AST 追踪**（`project/run.js:10825–10955`、`11068–11104`）：
  - 在 `extractModuleExportSurface` 引入 `reassignedBindings` 与全 AST 扫描 `scanReassignments`（`project/run.js:10898`），记录文件任意位置发生的 `AssignmentExpression`（含解构赋值与对象属性改写 `api.calc = ...`）、`UpdateExpression`、`delete obj.prop`、`Object.assign/defineProperty/defineProperties/setPrototypeOf(obj, ...)` 及顶层重复声明。
  - `resolveLocal`（`project/run.js:10935`）与 `ExportNamedDeclaration` / `ExportDefaultDeclaration`（`project/run.js:11068–11104`）只要发现参与导出的局部绑定属于 `reassignedBindings`，立即 `markUnknown('reassigned-export-binding:<name>')`，整文件判未知并触发 C1 差额卡，不做绑定时点推算。
- **扫描写手实际改动的每个存活源码文件**（`project/run.js:11162–11257`）：
  - `derivePostWriteContracts` 在遍历 `approvedContracts` 之后，继续遍历 `touchedSet` 中所有未被契约覆盖的存活 `.js/.cjs/.mjs` 源码文件（`project/run.js:11229–11255`；跳过纯删除任务删掉的 `!candSurf.exists` 文件）。
  - 凡基线与候选导出面不同，或任一侧出现 `unknownSurface` / `parseError`，即派生 `__surface__:<rel>` 变更条目进入 `addedContracts`，触发 C1 差额卡（`status: 'awaiting-delta'`、`D = 0` 次调用）。

### 2. P2-2：改用 Node 原生解析器 + 严拒绕过清单 + 全文测试提及剔除（`project/run.js`）
- **删掉自写补后缀与条件优先级**（`project/run.js:5`、`12306–12319`、`12419–12456`）：
  - 引入 `Module = require('module')`（`project/run.js:5`）；`resolveExactFrozenFile`（`project/run.js:12306`）仅校验冻结树内精确存在的常规文件，不再补 `.js`/`.cjs`/`.mjs` 或 `/index.*`。
  - `resolveNodeManifestEntry`（`project/run.js:12419`）改用 `Module.createRequire(frozenPkgPath)` 在冻结树内解析：有 `exports` 时校验非数组回退并调用 `pkgReq.resolve(pkg.name.trim())`；仅声明 `main` 时调用 `pkgReq.resolve(frozenRoot)` 并核验 `fs.realpathSync(dirResolved) === fs.realpathSync(pkgReq.resolve(path.resolve(frozenRoot, pkg.main.trim())))`（防止 `main` 失效时静默回退到未声明的 `index.js`）。任何报错、越界或无 `exports`/`main` 一律返回 `null` → `PUBLIC_ENTRY_UNAVAILABLE`。
- **任务 `entries` 与契约端点必须与 Node 解析结果完全一致**（`project/run.js:12472–12512`）：
  - 仅删除回退时，先以 Node 解析出 `nodeManifestEntry`；若任何任务声明了 `entries`，必须全部精确等于 `nodeManifestEntry` 否则拒 `PUBLIC_ENTRY_UNAVAILABLE`；若存在批准契约存活端点，也必须包含 `nodeManifestEntry` 否则拒 `PUBLIC_ENTRY_UNAVAILABLE`，且最终只向接口包交付 `nodeManifestEntry`。
- **测试命令文本提及（含无后缀）一律剔除**（`project/run.js:12330–12416`）：
  - `collectTestCommandText` 递归收集 `scripts.test`（含 `npm test` / `npm run <script>` 展开）与冻结测试命令全文；`isMentionedInTestCommands`（`project/run.js:12384`）以标识符边界正则匹配候选入口的完整路径、无后缀路径、文件名及无后缀主干名（含 `./` 前缀），凡在测试命令文本中出现过（如 `node -e "require('./verify')"`、`node -r ./src/runner`）即判定为测试文件并剔除。

### 3. 正式回归与未见过写法反例（`test/r11-role-execution.js`）
- **I5A8R 6 条新增边界失败全部转正（期望值未改）**：
  1. 无批准契约时静态导出改为 `Object.assign(module.exports, ...)` → C1 弹差额卡、`D = 0`、`addedContracts` 含 `__surface__:a.js`。
  2. `let fn = (a) => a; exports.calc = fn; fn = (a, b) => a + b;` 首定义一参改三参 → 重赋值绑定判未知、弹差额卡、`D = 0`。
  3. `exports: { default: './a.js', require: './internal.js' }` → Node 按声明顺序交 `['./a.js']`，不交 `internal.js`。
  4. `exports: './a'`（磁盘仅 `a.js`）→ Node 抛 `MODULE_NOT_FOUND`，拒 `PUBLIC_ENTRY_UNAVAILABLE`、`D = 0`、走 E 归因。
  5. 清单仅导出 `a.js`、任务 `entries: ['./internal.js']` → 拒 `PUBLIC_ENTRY_UNAVAILABLE`、`D = 0`、走 E 归因。
  6. 清单入口 `verify.js`、`scripts.test` 为 `node -e "require('./verify')"` → 剔除并拒 `PUBLIC_ENTRY_UNAVAILABLE`、`D = 0`、走 E 归因。
- **4 条未见过写法反例**：
  - 反例 A：导出局部对象被属性改写 `api.calc = (x, y) => x + y` → 整文件判未知弹差额卡、`D = 0`。
  - 反例 B：ESM `export let calc = ...; calc = ...;` 重赋值 → 整文件判未知弹差额卡、`D = 0`。
  - 反例 C：`main: './missing.js'` 且磁盘有未声明 `index.js` → 拒 `PUBLIC_ENTRY_UNAVAILABLE`、`D = 0`；同时验证嵌套条件 `{ '.': { node: { import: './esm.mjs' }, default: './a.js' } }` 由 Node 解析落到 `['./a.js']`（一并解决 I5A8R P3-1）。
  - 反例 D：递归脚本 `npm run check` → `node -r ./src/runner -e "process.exit(0)"` 无后缀提及入口 → 拒 `PUBLIC_ENTRY_UNAVAILABLE`、`D = 0`。
- **夹具对齐说明**：`R11-I5A5 缺口①` 与 `缺口③` 的原有断言（`writers-done`、删除租约与 R9-DEL 确认）均未改动；仅将其模拟写手顺手改写 `a.js` 导出键的占位文本改为保持原导出面、仅改函数体/注释，以符合 I5A9「无契约文件导出面变动必弹差额卡」的新结构约束。

## 串行测试结果（沙箱环境如实记录）

- Node：`/usr/local/bin/node` `v24.22.1`，`project/role-tests.js` SHA-256 未变：`1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`（未碰 `index.html`、`leader.html`、`project/role-tests.js`）。

| 测试命令 | 结果 | 备注 |
| --- | --- | --- |
| `node -r ./test/_isolate-env.js test/r11-role-plan.js` | **13 passed, 0 failed** | 全过 |
| `node -r ./test/_isolate-env.js test/r11-role-host-evidence.js` | **29 passed, 0 failed** | 全过 |
| `node -r ./test/_isolate-env.js test/r11-role-execution.js` | **37 passed, 0 failed** | 全过（含内置 10/10 变异 + I5A9 新增 3 组 10 条场景） |
| `node -r ./test/_isolate-env.js test/r11-role-integration.js` | **71 passed, 0 failed** | 全过 |
| `node -r ./test/_isolate-env.js test/r11-role-run.js` | **121 passed, 2 failed** | 2 失败为沙箱禁 `/bin/ps` 已知限制（`P1-3/P2-1 锁探活`、`架构必抓变异`），其余 121 条全过 |
| `npm test` | 沙箱阻断（exit=1） | 在 `test/unit.js` 首个本地回环监听报 `Error: listen EPERM: operation not permitted 127.0.0.1` |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 沙箱阻断（exit=1） | 沙箱禁 Electron 权限扩展（`sandbox_extension_issue_file_to_process ... Operation not permitted`）且隔离 `$HOME` 无 Desktop 目录导致 `ENOENT` → `SIGTRAP` |

## `/tmp` 副本独立变异验证（8/8 捕获，0 漏网）

每条变异均在独立 `/tmp/r11-i5a9-mut-*/` 副本（不复制 `.env` 与 `.git`，软链 `node_modules`）中单点修改 `project/run.js`，随后运行 `node -r ./test/_isolate-env.js test/r11-role-execution.js`：

| 编号 | 变异描述 | 结果 | 计数 |
| --- | --- | --- | --- |
| M1 | **只扫契约端点**（跳过未签约改动源码文件导出面扫描） | **CAUGHT** | `35 passed, 2 failed` |
| M2 | 局部绑定重赋值不判未知（`resolveLocal` 忽略 `reassignedBindings`） | **CAUGHT** | `36 passed, 1 failed` |
| M3 | ESM `export let` 重赋值不判未知 | **CAUGHT** | `36 passed, 1 failed` |
| M4 | **用自写条件优先级解析不用 Node**（`require` 先于 `default`，无视声明顺序） | **CAUGHT** | `36 passed, 1 failed` |
| M5 | `exports` 解析失败时自写补 `.js` 后缀回退 | **CAUGHT** | `31 passed, 6 failed` |
| M6 | **任务入口 `entries` 优先于清单**（绕过 Node 清单解析） | **CAUGHT** | `36 passed, 1 failed` |
| M7 | 测试命令文本提及（含内联 `require`/`node -r`）不剔除入口文件 | **CAUGHT** | `34 passed, 3 failed` |
| M8 | `main` 失效时不校验 `mainResolved`，静默回退未声明 `index.js` | **CAUGHT** | `36 passed, 1 failed` |

汇总：`TOTAL=8, CAUGHT=8, MISSED=0`。
