# R11-I5A12 交付文档（Gemini）

## 起因

- **来源与决策**：`R11-I5A11R` 复核报告（`docs/review-r11-i5a11.md`）暴露纯静态 AST 骨架白名单方案存在 5 类新绕过（顶层块内 `var`、外层占位吞掉内层默认参数、`Object.defineProperty` 别名调用、`Array.prototype.push` 修改导出数组、外层保留后内层仍占位），触及原「写手改了含导出文件即弹卡」退路。老板于 12-01 13:31 批准**换思路**（作废频繁弹卡退路，避免用户一直点确认），并于 12-01 13:36 补充威胁模型为「正常干活但粗心的 AI」并要求补齐 6 类常规错回归。
- **核心问题**：
  1. 写后 C1 发现的「接口变化」与「新增内部依赖边」属于 AI 间协调问题，此前直接停机弹差额卡打断老板。
  2. 静态 AST 导出面 / 骨架推算难以穷举 JS 运行时动态构造的导出形状，且易在「仅改实现/返回值」与「真改导出接口」之间陷入拉锯。

## 改了什么

### 1. 沙箱内运行时导出形状实测取代静态闸门（`project/run.js`）

- **根因**：此前 `derivePostWriteContracts` 以 AST 骨架比对和静态导出面提取作为放行/弹卡闸门，遇到动态挂载、别名、不可枚举属性或运行时求值时与真实导出形状脱节。
- **修法**：
  - 在 `project/run.js:13570–13895` 实现并导出 `probeModuleRuntimeExportShape`（正式导出 `project/run.js:14028`），通过 `child_process.spawn` 启动隔离 Node 子进程（`node --permission --allow-fs-read=<realRoot> -e <bootstrap>`，`project/run.js:13791`）：
    - **断网**：引导脚本在加载目标模块前拦截 `net` / `tls` / `http` / `https` / `http2` / `dgram` / `dns` / `fetch` / `WebSocket`，调用即抛 `SANDBOX_NETWORK_BLOCKED`（`project/run.js:13581`）。
    - **禁写副本外**：依靠 Node `--permission --allow-fs-read=<realRoot>` 在内核/运行时权限层阻断一切写盘与越界读（`ERR_ACCESS_DENIED`）。
    - **进程组超时杀**：`detached: true`，超时后对 `-child.pid` 发送 `SIGKILL` 清理整个进程组。
    - **CJS/ESM 统一加载与形状提取**：自动适配 CommonJS `require` 与 ESM `import`，提取全量属性名（`Object.getOwnPropertyNames` 含不可枚举属性与 Symbol，`project/run.js:13624`）、值类型、函数参数个数 `arity: val.length`（`project/run.js:13697`）、`class` 与普通 `function` 区分（含原型方法形状，`project/run.js:13681`）、数组长度与元素形状，嵌套限深 3 层；忽略函数体与返回值。
  - 在 `project/run.js:13902–13965` 实现并导出 `compareRuntimeExportShapes`（正式导出 `project/run.js:14029`），并行探测基线与候选文件（`project/run.js:13942–13943`）：形状不同 / 候选加载失败而基线成功 / 超时均判 `interfaceChanged: true`；两边均失败或新增文件存在导出语法/解析错误亦判 `interfaceChanged: true`。
  - 重写 `derivePostWriteContracts` 为异步函数（`project/run.js:11783`），由 `startWriter` 正式调用（`project/run.js:12619`），内部调用 `compareRuntimeExportShapes`（`project/run.js:11808`）作为唯一接口变化闸门；AST 骨架与静态导出面仅保留在契约元信息中供日志/卡片展示，不再参与放行决策。
- **回归测试名**：
  - `R11-I5A12 十三例转正（I5A9R 4 例 + I5A10R 4 例 + I5A11R 5 例）：有其他任务引用必触发自动重做（每任务最多 1 次、重做副本含上游新版本）、无引用直接放行`
  - `R11-I5A12 常规错六例（顺手改名 / 删导出 / 多加参数 / 改导出类型 / 新增导出 / 类改普通函数）：有引用触发自动重做、无引用直接放行`
  - `R11-I5A12 沙箱安全与运行时探测边界：加载超时按接口变化并按进程组杀 / 试图联网被沙箱拦 / 试图写副本外被沙箱拦`

### 2. 协调类差额改为程序自动串行重做，红线卡零放松（`project/run.js`、`project/role-execution.js`）

- **根因**：此前 `afterWave` 对任何写后接口变化或新增内部依赖边一律返回 `DELTA_APPROVAL_REQUIRED` 并弹差额卡给老板。
- **修法**：
  - 在 `project/run.js:12418–12420` 维护本计划的 `overlayFiles`（记录最新上游文件版本）与 `autoRedoCountByTask`（每任务自动重做次数）；`startWriter` 创建私有副本后自动叠加 `overlayFiles`（`project/run.js:12448`），并在波后将已写文件更新回 `overlayFiles`（`project/run.js:12666–12668`），保证重做副本看到上游新版本。
  - 在 `project/run.js` `afterWave` 中严格区分**红线**与**协调类差额**：
    - **红线不变（继续直接停机弹卡，零放松）**：删除（纯删除出卡即拒 `DELETE_ONLY_UNSUPPORTED_V1`，有写有删合并发布须老板确认 `R9-DEL`）、花钱/超预算（`budgetOverrunCalls > 0` / `addedCalls > 0` / `beforeWave` 预算不足）、文件夹外/未批准写（`addedPaths`）、新增未解析外部包（`addedUnresolvedPackages`）、`package.json` 依赖声明变更（`manifestDependencyChanges`）、付费模型、合并发布。
    - **协调类差额（接口变化、新增内部依赖边）**：用现有 C1 依赖图（`roleDeps.reachable`）与批准契约方向（仅 `from` 变触发 `to` 消费方）查找受影响的其他任务：
      - 无其他任务引用（`dependentTasks.length === 0`，`project/run.js:12817`）→ 直接放行（记录 `pass-no-dependents`），交由后续合成树全量测试与异厂复核兜底。
      - 有受影响任务且均未超限 → 递增 `autoRedoCountByTask`（`project/run.js:12868–12869`），返回 `autoRedoTasks` 交给 `project/role-execution.js:505–517` 插入后续串行重做波；每个重做波启动前必经 `beforeWave` 预算闸门（`project/role-execution.js:384–394`）。
      - 任一受影响任务已自动重做 1 次仍对不齐（`project/run.js:12835`）→ 停止并弹差额卡「`AI 之间对不齐（任务 <id> 已自动重做 1 次仍无法对齐）`」，D 调用 0 次。
  - `project/run.js` `freeze` 阶段以 `binding.realPath` 为底叠加冻结树，`blindTest` 透传协调后契约避免误报 `TEST_STALE_CONTRACT`。
- **回归测试名**：
  - `R11-I5A12 协调重做上限、重做前预算闸门与仅改返回值正控：第 2 次自动重做停卡「AI 之间对不齐」/ 重做前超预算停卡写手零调用 / 仅改返回值不触发重做`
  - `R11-I5A12 十三例转正…` 与 `R11-I5A12 常规错六例…`

### 3. 文档补充（`docs/round11-orchestration.md`）

- 新增第 8 节 `## 8. 协调差额交负责人（R11-I5A12 换思路）`，说明运行时导出形状沙箱探测口径、协调类差额自动串行重做（每任务最多 1 次 + 波前预算闸门 + 再对不齐弹卡）、无引用直接放行以及红线卡保持不变。

## 授权更新的协调类旧用例期望清单（共 15 处）

按看板 `R11-I5A12` 授权范围，**仅更新**「因接口/骨架/导出面/新增内部依赖边而在单任务或协调场景停在 `awaiting-delta`」的旧用例期望；所有红线用例（删除、超预算、文件夹外、外部包依赖、`package.json` 依赖、合并发布、`R9-DEL`）及其余断言**一条未改**：

1. `test/integration.js:5388–5417`：`6k` 单任务新增内部边 `a.js -> b.js` → 改为期望 `writers-done` + `pass-no-dependents`（保留 `addedEdges` 校验；红线 `6m` 未改）
2. `test/r11-role-execution.js:910–973`：`R11-I5A5 缺口②` 子用例 1、2（单任务无下游引用改导出签名）→ 改为不弹差额卡 + `pass-no-dependents`
3. `test/r11-role-execution.js:1237`：`R11-I5A5 旧探针夹具去 Qoder 化回归` 子用例 2（`b.js -> a.js` 新增内部边无下游引用）→ 改为 `writers-done`（保留 `addedEdges` 校验）
4. `test/r11-role-execution.js:1323–1333`：`R11-I5A6 P2-1a`（单任务间接导出参数变更）→ 改为不弹差额卡 + `pass-no-dependents`
5. `test/r11-role-execution.js:1493–1504`：`R11-I5A6 P2-1c`（双任务同波，首份改导出签名且有关联契约 `c-ab`）→ 改为触发 `t2` 自动重做 1 次（`writerCalls === 3`）、不弹差额卡
6. `test/r11-role-execution.js:1748–1817`：`R11-I5A7 P2-1`（单任务多 declarator 与语法解析失败）→ 改为不弹差额卡 + `pass-no-dependents`
7. `test/r11-role-execution.js:2048`：`R11-I5A7 N26`（双任务同波 `t1` 改 `c-ab`）→ 状态期望改为 `writers-done`（`writerContracts` 核心断言未改）
8. `test/r11-role-execution.js:2168–2177`：`R11-I5A8 P2-1`（单任务 `module['exports']` 签名变更）→ 改为不弹差额卡 + `pass-no-dependents`
9. `test/r11-role-execution.js:2314–2323`：`R11-I5A8 兜底 A/B`（单任务动态导出写法）→ 改为不弹差额卡
10. `test/r11-role-execution.js:2729–2796`：`R11-I5A9 P2-1`（单任务无契约动态导出与重赋值绑定）→ 改为不弹差额卡
11. `test/r11-role-execution.js:2974–3024`：`R11-I5A9 未见过写法反例` 子用例 A、B（单任务）→ 改为不弹差额卡
12. `test/r11-role-execution.js:3169–3183`：`R11-I5A10 导出四例转正`（单任务）→ 改为不弹差额卡（有引用自动重做由 `R11-I5A12 十三例转正` 覆盖）
13. `test/r11-role-execution.js:3267–3277`：`R11-I5A10 未见过写法反例`（单任务）→ 改为不弹差额卡
14. `test/r11-role-execution.js:3631–3643`：`R11-I5A11 四例转正`（单任务）→ 改为不弹差额卡（有引用自动重做由 `R11-I5A12 十三例转正` 覆盖）
15. `test/r11-role-execution.js:3728–3738`：`R11-I5A11 未见过写法反例`（单任务）→ 改为不弹差额卡

## 测试与核验结果

- **Node 版本**：`v24.22.1`
- **语法检查**：`node --check project/run.js project/role-execution.js test/r11-role-execution.js test/integration.js` → `SYNTAX_OK`
- **冻结文件核验**：`project/role-tests.js` SHA-256 = `1d63fa6cf97c7cafbcc3301b04e25764c00715689d19c7a6c9882aa27f1a3637`（未改动）
- **R11 全部 9 个专项套件（带 `test/_isolate-env.js`）**：
  - `test/r11-role-execution.js`：**48 passed, 0 failed**
  - `test/r11-role-run.js`：**132 passed, 2 failed**（仅 2 条沙箱限制：`/bin/ps` 报 `Operation not permitted`）
  - `test/r11-role-plan.js`：**13 passed, 0 failed**
  - `test/r11-role-dependencies.js`：**15 passed, 0 failed**
  - `test/r11-role-scope.js`：**18 passed, 0 failed**
  - `test/r11-role-tests.js`：**26 passed, 0 failed**
  - `test/r11-role-recovery.js`：**14 passed, 0 failed**
  - `test/r11-role-integration.js`：**71 passed, 0 failed**
  - `test/r11-role-host-evidence.js`：**29 passed, 0 failed**
- **沙箱内无法运行的全量套件（如实说明，未改测试凑数，交 `R11-I5A12R` 实机串行亲跑）**：
  - `npm test`：当前沙箱禁止本地回环监听，触发 `EPERM listen 127.0.0.1`。
  - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：当前沙箱内 Electron 启动报 `SIGTRAP`。

## `/tmp` 副本独立单点变异测试（7 / 7 捕获）

在 `/tmp/r11-i5a12-mut` 完整副本先验证未变异基线为 `48 passed, 0 failed`，逐条单点注入并跑 `node -r ./test/_isolate-env.js test/r11-role-execution.js`，全部结束后清理 `/tmp/r11-i5a12-mut`：

| 编号 | 变异目标与单点改法 | 实测计数 | 结果 | 捕获用例摘要 |
|---|---|---|---|---|
| 基线 | 未变异 `/tmp` 副本 | `48 passed, 0 failed` | 基线绿 | — |
| M1 | 形状忽略函数参数个数（`project/run.js:13697` `arity: val.length` → `arity: 0`） | `38 passed, 10 failed` | **捕获** | `R11-I5A12 十三例转正`、`R11-I5A12 常规错六例`、`R11-I5A12 协调重做上限…` 等 10 条 |
| M2 | 形状只看可枚举属性（`project/run.js:13624` `Object.getOwnPropertyNames(obj)` → `Object.keys(obj)`） | `47 passed, 1 failed` | **捕获** | `R11-I5A12 十三例转正`（`I5A11R-3` 不可枚举属性） |
| M3 | 重做不限次数（`project/run.js:12835` `exhaustedTask` 置 `null`） | `47 passed, 1 failed` | **捕获** | `R11-I5A12 协调重做上限、重做前预算闸门与仅改返回值正控` |
| M4 | 重做不查预算（`project/role-execution.js:384` 跳过 `beforeWave`） | `47 passed, 1 failed` | **捕获** | `R11-I5A8 P2-3`（波前剩余工作额度预检） |
| M5 | 有引用也直接放行（`project/run.js:12817` `dependentTasks.length === 0` 恒真） | `44 passed, 4 failed` | **捕获** | `R11-I5A6 P2-1c`、`R11-I5A12 十三例转正`、`R11-I5A12 协调重做上限…`、`R11-I5A12 常规错六例` |
| M6 | 加载不进沙箱（`project/run.js:13791` 去掉 `--permission` 与 `--allow-fs-read`） | `47 passed, 1 failed` | **捕获** | `R11-I5A12 沙箱安全与运行时探测边界` |
| M7 | 仅改函数体/返回值也误判接口变化（正控应红，`project/run.js:13697` 加入 `Function.prototype.toString.call(val)`） | `43 passed, 5 failed` | **捕获** | `R11-I5A12 协调重做上限、重做前预算闸门与仅改返回值正控`、`R11-I5A6 P2-1b` 等 5 条 |

## 已知残余说明

- 运行时导出形状探测只检查模块加载完成后的导出结构（属性全集、类型、函数参数个数、类/普通函数、数组长度与元素形状，限深 3 层），不执行导出函数内部逻辑；若模块导出函数仅在被调用时才修改外部状态或返回值格式变化，属于行为变化而非导出接口形状变化，按设计由后续合成树全量测试与异厂复核兜底。
