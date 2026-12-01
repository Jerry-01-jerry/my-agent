# R11-I5A11 移交文档（Gemini · 函数体白名单占位 + G2 双窗夹具同步）

## 起因

根据 `docs/review-r11-i5a10.md` 复核报告及老板 12-01 13:04 批准的结构性改造方案，`R11-I5A10` 存在两类问题：
1. **P2（被无条件占位的函数体能实际改变导出）**：此前 AST 骨架序列化无条件把所有函数体替换为占位符，并仅靠黑名单式作用域/左值扫描拦截，导致四种实际改变导出函数签名的写法漏过 C1 直接进入 D（块级同名 `let` 遮蔽后离开块重赋顶层导出绑定、函数内对象解构直接以 `exports.f` 为赋值目标、函数通过局部别名修改顶层导出对象、默认参数中的箭头函数写 `exports.f` 且其函数体被占位）。
2. **P3（正式集成基线为红）**：`test/integration.js` 中 R11-G2 双窗用例的模拟夹具（`:4401`、`:5134–5139`）把顶层 `module.exports` 字面量从 `"b-a"` 改为 `"i5a-written"`，被 AST 骨架保守拦在 `awaiting-delta`（`__skeleton__:a.js`），导致正式集成报 `45/1/7`。

因此 `R11-I5A11` 从结构上将函数体占位改为「纯本地白名单」、参数列表内一切嵌套函数体绝不占位，并按 `I5A10R` 报告的 `fixture-replay` 思路同步 R11-G2 双窗夹具合成输入（不改任何状态/隔离/调用次数断言）。

## 改了什么

### 1. 根因 → 改法（含正式调用点行号）→ 回归测试对照

| 编号 | 根因 | 改法与正式调用点行号 | 对应回归测试 |
|---|---|---|---|
| ① | `extractModuleSkeleton` 对所有函数体无条件占位，且 `scanBodyNode` 把块级声明计入整函数遮蔽、忽略解构成员目标与局部别名成员写入，导致函数体内实际改导出漏卡 | 在 `project/run.js:11611–11732` 新增纯本地白名单判定 `isPureLocalFunctionBody(fnNode)`（配 `patternHasMemberTarget` `:11621`、`isNonPureWriteTarget` `:11638`）：只有确认纯本地的函数体才允许占位；函数体（含其内嵌套的任何函数）只要出现以下任一即**整个保留进骨架**（改了即弹卡）：<br>- 任何成员写入（`obj.x=` / `obj[k]=` / 复合赋值 / `++`/`--` / `delete` / 对象或数组解构里的成员目标 / `for-in`/`for-of` 非声明成员目标）；<br>- 对任何与 `topLevelBindings` 顶层绑定同名的标识符赋值（不做作用域或块级遮蔽分析，同名即算）；<br>- 引用 `module` / `exports` / `this` / `globalThis` / `global` / `require` / `eval` / `Function` / `Object.assign` / `Object.defineProperty(ies)` / `Object.setPrototypeOf` / `Reflect.*` / `with` / `super` / `import()`。<br>同时在 `project/run.js:11481–11605` 补全 `collectTargetRoots` 与参数内 `scanBodyNode` 扫描作为第二道防线（且绝不放行任何骨架已变的文件）。 | `test/r11-role-execution.js`：<br>- `R11-I5A11 四例转正（I5A10R P2-1/2/3/4）`<br>- `R11-I5A11 未见过写法反例（4 条）`<br>- `R11-I5A11 纯本地函数体正控` |
| ② | `serializeSkeletonNode` 序列化函数 `params` 时对默认参数中的箭头函数/函数表达式也做了函数体占位，导致默认参数里函数体改动被抹平 | 在 `project/run.js:11737–11764` 改写 `serializeSkeletonNode(node, inParams = false)`：序列化函数节点的 `params` 时传入 `inParams = true`，当 `inParams === true` 时 `canPlaceholdBody` 恒为 `false`，参数列表（含默认值）内的一切嵌套函数体绝不占位、原样序列化；正式调用点仍为 `project/run.js:11782`（`derivePostWriteContracts`）→ `project/run.js:12616`（写后 C1 复算）。 | `test/r11-role-execution.js`：<br>- `R11-I5A11 四例转正`（例 4：默认参数箭头写 `exports.f`）<br>- `R11-I5A11 未见过写法反例`（例 4：默认参数内纯箭头函数体变更） |
| ③ | `test/integration.js` R11-G2 双窗夹具把已有模块顶层 `module.exports` 字符串字面量直接替换、且普通新增文件写入 `module.exports`，触及骨架保守闸门 | 按 `I5A10R` 报告 `fixture-replay` 思路仅调整 `test/integration.js` R11-G2 双窗夹具的合成输入与对应字节断言（见下节 diff 要点），所有状态、隔离、租约与调用次数断言一条未改。 | `test/integration.js` R11-G2 双窗用例（待复核方在宿主机串行跑 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 验证 `46/0/7`） |

### 2. `test/integration.js` R11-G2 双窗夹具 Diff 要点（仅合成输入与字节断言同步）

- `test/integration.js:4401`（`projB/a.js` 基线）：
  - 旧：`module.exports = "b-a";\n`
  - 新：`function value() { return "b-a"; }\nmodule.exports = value;\n`
- `test/integration.js:5134–5143`（模拟写手落地内容）：
  - 保留 `i5aRequireExternalPkg`（`require('left-pad')`）与 `i5aRequireB`（`require('./b')`）一字未动；
  - `target === 'a.js'`：`function value() { return "i5a-written"; }\nmodule.exports = value;\n`（同签名函数，仅改函数体返回值）；
  - `target === 'b.js'`：`function value() { return "i5a-written-b"; }\nmodule.exports = value;\n`（同签名函数，仅改函数体返回值）；
  - 普通新增文件（如 `fresh.js`）：`const freshLocal = "i5a-fresh";\n`（不含导出语法）。
- `test/integration.js:5358`、`:5391`（`projB/b.js` 基线）：
  - 旧：`module.exports = "b";\n`
  - 新：`function value() { return "b"; }\nmodule.exports = value;\n`
- `test/integration.js:5252–5253`、`:5385`（随合成输入同步的字节断言）：
  - 仅同步 `a.js` 的预期字节内容为上述 `function value() ...` 字符串；**所有状态断言、隔离断言、租约关闭断言与调用次数断言一条未改**。

### 3. 修改文件清单与冻结文件校验

- **修改的文件（均在允许清单内）**：
  - `project/run.js`
  - `test/r11-role-execution.js`
  - `test/integration.js`
  - `docs/handoff-r11-i5a11.md`
  - `tasks/BOARD.md`（仅将 `R11-I5A11` 行状态改为 `待验收`）
- **未触碰受保护文件**：未修改 `index.html`、`leader.html`、`project/role-tests.js`、`.env`、`.git/`、`.gitignore`。
- **`project/role-tests.js` SHA-256 核验（未修改）**：
  `1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`

### 4. 测试结果（含沙箱限制如实说明）

- **语法检查**：`node --check project/run.js test/r11-role-execution.js test/integration.js` → 全部通过（`SYNTAX_OK`）。
- **R11 专项测试套件（全部带 `-r ./test/_isolate-env.js` 隔离 `.env`）**：
  - `test/r11-role-execution.js`：**44 passed, 0 failed**（含全部 3 条 `R11-I5A11` 新回归 + 10 条内置变异 10/10 捕获）
  - `test/r11-role-plan.js`：**13 passed, 0 failed**
  - `test/r11-role-dependencies.js`：**15 passed, 0 failed**
  - `test/r11-role-scope.js`：**18 passed, 0 failed**
  - `test/r11-role-tests.js`：**26 passed, 0 failed**
  - `test/r11-role-recovery.js`：**14 passed, 0 failed**
  - `test/r11-role-integration.js`：**71 passed, 0 failed**
  - `test/r11-role-host-evidence.js`：**29 passed, 0 failed**
  - `test/r11-role-run.js`：**128 passed, 2 failed**（失败的 2 条均为沙箱禁止 `/bin/ps` 查询外部进程权限导致的已知环境限制：`P1-3/P2-1` 与 `架构必抓变异`）
- **沙箱无法完整运行的宿主机套件（如实记录）**：
  - `npm test`：在无网沙箱中因禁止绑定本地回环端口报 `Error: listen EPERM: operation not permitted 127.0.0.1` 中止，待复核方在宿主机串行运行。
  - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：在沙箱中 Electron 进程退出报 `Electron exited with signal SIGTRAP`，待复核方在宿主机串行运行（预期 `46/0/7`）。

### 5. `/tmp` 副本独立变异测试（7/7 捕获，已清理临时目录）

基线（未变异 `/tmp/r11-i5a11-mut` 副本）：`test/r11-role-execution.js` **44 passed, 0 failed**。

| 变异编号 | 变异点与描述 | 目标套件 | 结果（精确计数） | 捕获状态 |
|---|---|---|---|---|
| M1 | `project/run.js`：解构内成员写入仍占位（`patternHasMemberTarget` 跳过 `ArrayPattern`） | `test/r11-role-execution.js` | `43 passed, 1 failed` | CAPTURED |
| M2 | `project/run.js`：与顶层绑定同名赋值仍占位（`isNonPureWriteTarget` 去掉 `topLevelBindings.has(name)`） | `test/r11-role-execution.js` | `43 passed, 1 failed` | CAPTURED |
| M3 | `project/run.js`：参数列表里的嵌套函数体仍占位（`params` 传 `inParams = false`） | `test/r11-role-execution.js` | `43 passed, 1 failed` | CAPTURED |
| M4 | `project/run.js`：局部别名成员写入仍占位（跳过 `patternHasMemberTarget(lhsNode)`） | `test/r11-role-execution.js` | `42 passed, 2 failed` | CAPTURED |
| M5 | `project/run.js`：函数体内引用 `globalThis`/`Reflect` 仍占位 | `test/r11-role-execution.js` | `43 passed, 1 failed` | CAPTURED |
| M6 | `project/run.js`：纯本地函数体也保留不占位（验证正控能变红） | `test/r11-role-execution.js` | `35 passed, 9 failed` | CAPTURED |
| M7 | `project/run.js`：函数体白名单退化为无条件全占位 | `test/r11-role-execution.js` | `42 passed, 2 failed` | CAPTURED |

**变异汇总**：**7/7 捕获（0 漏网）**。
