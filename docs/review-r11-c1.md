# R11-C1 只读复核报告（R11-C1R）

复核对象：R11-C1「依赖图与契约边」（交付 docs/handoff-r11-c1.md，归属文件 3 个）
复核依据：docs/round11-role-split-arch.md 第 3 节（行 47–63）与第 8 节 R11-C1 行；tasks/BOARD.md:54（R11-C1R 行，含 Muse 23:20 追加的 ①–③）
复核人：DeepSeek V4.1 Flash（DSH）· 只读模式　复核时间：2026-11-28 23:2x

**结论：通过（P0=0，P1=0，P2=1，P3=4）。** 解析语义、不透明边、契约比较、冲突判定均与架构第 3 节一致；未加载被分析代码；未越界改文件；三条变异全部被抓；单测 9/0 在 Node v24.22.1 与 Electron 45.3.2 内置 Node v24.22.2 上均复现。唯一 P2 是解析器取自 Node 内部 acorn（`process.binding` + `new Function`），属可用性/可维护性单点，不构成语义错误，见第 5 节。

---

## 1. 起因 / 改了什么

R11-A 把「按项目分工」拆到实现行，C1 是并行写模块的地基：没有可靠的静态依赖图与冲突判定，B（分模块写）、C2（归属与代理）、F（集成）、G（注册与开关）都无法判断「两份候选能不能并行」。C1 只做只读图与冲突判定，不接线。

C1 新增 3 个文件（本报告未改动任何代码/测试）：

| 文件 | 内容 |
| --- | --- |
| project/role-dependencies.js（662 行，新） | 导出 `buildDependencyGraph` / `reachable` / `normalizeContract` / `compareContracts` / `detectConflict`（:662） |
| test/r11-role-dependencies.js（285 行，新） | 9 条用例，开头 `require('./_isolate-env')`（:3）、有 `require.main` 入口、打印 `N passed, M failed` |
| docs/handoff-r11-c1.md（新） | 交付说明 |

本报告新增 docs/review-r11-c1.md，并把 tasks/BOARD.md:54 的状态格 可做 → 待验收；此外零改动。

## 2. 复核方式（命令与结果）

```
# 1) 真实仓库直跑（只读）
node -r ./test/_isolate-env.js test/r11-role-dependencies.js
  → 9 passed, 0 failed        EXIT=0

# 2) Electron 45.3.2 内置 Node（v24.22.2）直跑
ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron -r ./test/_isolate-env.js test/r11-role-dependencies.js
  → 9 passed, 0 failed        EXIT=0

# 3) /tmp 变异实验室（副本，仓库零改动）
LAB=$(mktemp -d /tmp/r11-c1r-mut.XXXXXX)   # project/role-dependencies.js 副本 + project/files.js 软链 + test/ + providers/env.js
cd $LAB && node -r ./test/_isolate-env.js test/r11-role-dependencies.js   → 9 passed, 0 failed（基线）

# 4) 附加探针（全部在 os.tmpdir()，用完即删）
- 副作用探针：被解析文件里写 `fs.writeFileSync('PWNED.txt')`。结果 marker-exists=false → 构建过程确实不执行被分析代码。
- 语法错误文件 syn.js → 不透明 opaque reason=unsupported-syntax-or-invalid-config（不崩、不当空边）。
- 本仓库真实建图：entries=['main.js'] → nodes=53，opaque=0，耗时 330ms，其中 node_modules 节点 1 个。
```

## 3. 架构第 3 节逐项核对

| # | 要求（arch §3） | 判定 | 证据 |
| --- | --- | --- | --- |
| 1 | 只读文件、用语法树解析静态 require/ESM | **成立** | :29–93 用 acorn AST 栈遍历，只认 ImportDeclaration / ExportAll / ExportNamed.source / ImportExpression / `require` 调用；注释、字符串、正则里的 `require(` 不误判（test:103） |
| 2 | 按 Node 模块解析语义：扩展名 / index / 包入口 | **成立** | :170–380：CJS 走 `.js/.json/.node`→目录 `package.json main`→`index.*`（:9，test:51）；ESM 严格精确（目录导入/缺扩展名返回 null，test:74/207）；exports/imports 通配与条件、包自引用、`node-addons`、`module-sync` 均覆盖；CJS/ESM 用例都拿本机 Node 的真实解析结果做对照 |
| 3 | 绝不加载被分析项目的代码 | **成立** | 只有 `tree.read()` + acorn parse，无 `require()`/`import()`/`vm`；副作用探针 marker 未产生；`outside.js` 里的 `throw` 夹具也未触发（test:232） |
| 4 | 动态 / 未解析边标不透明，不当空边 | **成立** | `unresolved()`（:382 附近）写入 `graph.opaque` 且 `to=null`；覆盖：动态说明符、`module['require']`、`createRequire`/`eval`/`Function`、未登记别名、越界路径、符号链接/硬链接、受保护名（.env 等）、缺解析器、`complete:false`（test:103/207/232）。探针：`.node` 原生插件 → `unsupported-source-format` 不透明，而非静默空边 |
| 5 | 直接边 + 反向索引 + 传递可达 | **成立** | `direct`/`reverse` 双索引（:399–521 建图，`addIndex` :390），`walk` :523–551 按方向遍历、跳过 `null` 与 `node:`、遇环不重复；`reachable` :543 未扫根返回 `unscanned-root:`；test:121 用多跳环验证正反两向 |
| 6 | 规范化契约比较 | **成立** | `normalizeContract` :553–560 只接受 JSON 数据（键排序、数组保序、拒 NaN/undefined/类实例/稀疏数组）；`compareContracts` :562–593 新增=兼容、修改/删除=不兼容、重复键或非法签名 → `{known:false}`；test:168 覆盖键序无关、数组/协议差异、四类变化与未知 |
| 7 | 冲突判定（写交叠/写-依赖/共享解析配置/测试启动器/声明顺序/不透明子图） | **成立** | `detectConflict` :600–660 依次判 overlapping-write、write-dependency、shared-input（package.json/别名目标/登记入口）、declared-order、opaque、契约变化、候选树 added-edge；reasons 去重后 `conflict = reasons.length > 0`；compareContracts 抛错 → `unknown-contract` 也算冲突（fail-closed）。test:121/137/207/247 逐项覆盖 |
| 8 | 冻结后重建图只报真实新增边 | **成立** | `candidateGraph` 分支只把 `edge.from ∈ related` 的边算新增，同一条边仅换位置不算（test:247） |
| 9 | 只判图与冲突，不接线、不改 run.js/main.js | **成立** | 仓库内 `require('project/role-dependencies')` 的引用为零；run.js / main.js mtime 仍是 19:4x，无 23:1x 改动（见第 6 节） |
| 10 | 单测按清单全覆盖、开头隔离、require.main、打印计数、不注册 unit.js | **成立** | test:3 `require('./_isolate-env')`、:268 `require.main` 入口、:281 打印 `N passed, M failed`；`test/unit.js`、`test/r9-isolation.js` 中均无 r11-role-dependencies 登记（按行归 G） |
| 11 | 变异 3 条须全被抓 | **成立** | 见下表（我自做的 3 条，与执行者口径不同但覆盖同一三类） |

## 4. 变异实测（/tmp 副本，仓库零改动）

| 变异 | 改法（副本内） | 结果 | 抓住的用例 |
| --- | --- | --- | --- |
| M1 去传递闭包 | walk 里删掉 `pending.push(edge[target])` | **5 passed, 4 failed**，exit 1 | CJS 多跳/ESM 再导出/传递依赖/冻结后新增边，共 4 条 |
| M2 漏判契约变更 | compareContracts 改为 `if (left.has(key) && right.has(key)) continue;`（跳过 modified） | **8 passed, 1 failed**，exit 1 | test:168 契约比较 |
| M3 动态边当空边 | unresolved() 里删掉 `addIndex(opaque, from, value)` | **6 passed, 3 failed**，exit 1 | test:103 动态证据 / test:207 不透明与冲突 / test:232 受保护名（后续断言连锁失败） |

三条都是「用例先红」而非「实现先改」，说明测试确实咬住行为而不是自述。

## 5. ① 专项：process.binding('natives') + new Function 取内置 acorn

现状（project/role-dependencies.js:17–27）：

```js
const source = process.binding('natives')['internal/deps/acorn/acorn/dist/acorn'];
if (!source) throw moduleError('parser-unavailable');
const builtinModule = { exports: {} };
new Function('exports', 'module', source)(builtinModule.exports, builtinModule);
```

实测：本机 Node v24.22.1 与 Electron 45.3.2 内置 Node v24.22.2 上该键都存在，acorn 版本 8.18.0（源码 245204 字节），加载与解析正常；仓库内没有 acorn npm 依赖（`require.resolve('acorn')` 失败，node_modules 只有 electron 相关）。

评价（分四层）：

1. **语义正确性**：不影响图结果。解析器只被当作「把源码变 AST」的工具，输入是项目源码文本，输出只用于取依赖边；acorn 版本差异只会让「能解析/不能解析」的边界移动，且同一次冲突判定里前后两张图用同一个解析器，结论自洽。
2. **失败模式**：是 fail-closed。键缺失 → `parser-unavailable` → 被 :462–509 的 try 捕获 → 该文件 `unresolved('source')` 不透明 → 一切相关任务判冲突 → 退化为串行，不会误判为「无依赖可并行」。这是正确的方向，也是这次能评「通过」的前提。
3. **风险**：`process.binding` 是未文档化的内部 API（Node 官方明确不承诺稳定），`internal/deps/acorn/...` 更是 Node 打包内部路径，升级 Node/Electron 时随时可能改名或消失；一旦消失，产品表现是「R11 并行度归零」而不是报错，很难被发现。另有 `new Function` 这层：被 eval 的是 Node 自带固定源，今天安全，但这个形状把「执行字符串」的能力留在了模块里，将来谁把参数换成项目源码就是一个 RCE 面；在 Electron 主进程里也更容易被安全评审盯上（`--disallow-code-generation-from-strings` 之类的开关会直接让它抛 EvalError）。
4. **结论：应改为锁版本的 acorn npm 依赖。** 具体建议：`dependencies` 里加 `"acorn": "8.18.0"`（精确版本、不带 `^`），随仓库提交 lockfile；加载方式退回 `require('acorn')`；保留「拿不到解析器就整体不透明」的兜底（删掉 `new Function` 那段，:17–27 缩成三行）。若出于打包体积/离线原因不愿引依赖，次优是 vendored acorn dist + 构建期 SHA-256 校验，仍优于读 Node 内部路径。此项定级 P2（可用性/可维护性单点，非语义错误、非安全漏洞），可在 G 行注册前顺手改掉，不必阻塞 C2/B。

## 6. ② 文件核对：除 3 个归属文件外无新增/改动

以文件系统 mtime 为准（**未运行任何 git 命令**），今晚 23:00 之后被写过的文件只有 6 个：

| 文件 | mtime | 归属 |
| --- | --- | --- |
| project/role-dependencies.js | 23:14:38 | C1 归属 |
| test/r11-role-dependencies.js | 23:14:39 | C1 归属 |
| docs/handoff-r11-c1.md | 23:16:51 | C1 归属 |
| tasks/BOARD.md | 23:18:31 | Muse 追加 ①–③ |
| logs/audit.jsonl | 23:19:59 | 测试运行追加的工具审计日志（r7a/qoder 夹具的 read_file 记录），非源码 |
| tasks/cost-ledger.md | 23:22:37 | Muse 记账 |

run.js、main.js、leader.js、preload*.js、index.html、leader.html、project/files.js、docs/round11-role-split-arch.md 等均无 23:1x 改动（仍是 19:4x 或更早），**没有越界改文件**。

关于「拦 git 的预加载脚本」：仓库内没有这类遗留物。全仓 `*.cjs` 只有 `preload.js`/`leader-preload.js`（Electron 渲染进程预加载，与 git 无关）；`test/r9-isolation.js:58` 的 `--require` 指向的是运行时在 `os.tmpdir()` 里临时生成的 `probe.cjs`（只统计 `.env` 兜底读取次数），不是仓库文件，也不拦 git。全仓 grep 未发现 `NODE_OPTIONS` 注入或 `GIT_*` 拦截逻辑（`project/snapshot.js` 里的 git 调用是产品自身功能）。

## 7. ③ 关于 npm test 611/3

复核口径：**不接受执行者自报的 611/3**。该结果的 3 个失败（R6 文件夹黑名单、R6 Git 快照与撤销、R6-C 事后拦截）出自执行者为自保而在进程创建前加的临时 git 拦截预加载，属于把被测行为改掉后得到的绿/红，不能作为回归证据；同理，这类拦截若留在仓库里还会污染后续所有行。第 6 节已确认仓库内没有留下这类脚本。

本报告只对 C1 自己的单测与三条变异负责（9/0 + 3/3 被抓，Node 与 Electron 两条运行时都跑过）。全量 `npm test` 与集成请老板本机补跑，把计数写回 C1 行或 G 行；本报告不对全量回归下结论。

## 8. 问题清单

### P0

无。

### P1

无。

### P2

**P2-1　解析器依赖 Node 内部 acorn（project/role-dependencies.js:17–27）**
`process.binding('natives')['internal/deps/acorn/acorn/dist/acorn']` 是未文档化内部路径，Node/Electron 升级随时可能失效，且失效表现为「并行度静默归零」；`new Function` 还留了一个执行字符串的面。改法见第 5 节：改为精确版本 acorn npm 依赖 + lockfile，保留「无解析器则整体不透明」的兜底。

### P3

**P3-1　原生插件与非脚本资源一律不透明，含原生依赖的项目会长期串行（:475–505）**
`.node` 文件被解析为节点后落到 `unsupported-source-format` → 不透明（探针：`x.node` → `{"reason":"unsupported-source-format"}`），于是任何到达原生插件的任务都判冲突。`.node` 是二进制叶子、结构上不可能有 JS 依赖，建议直接当叶子（无边、不透明置空），只对 `.ts/.tsx/.jsx/.vue` 这类「可能有依赖但没登记 adapter」的源码保留不透明。本仓库实测不受影响（main.js 建图 opaque=0），但换了带原生模块的项目就会退化成全串行。

**P3-2　reverse 方向的 opaque 语义与 forward 不对称（:543–551）**
forward 只返回访问到的节点的 opaque；reverse 额外返回全图 opaque。若 B/C2 用 reverse 判断「谁依赖我这份改动」并顺手拿 opaque 做并行性判断，任何角落里的一个动态 require 都会污染结论。当前 `detectConflict` 只用 forward，所以只是接口隐患；建议要么两边统一，要么在注释/文档里写明 reverse 的 opaque 是「全图保守集」。

**P3-3　契约签名含 undefined 即整体 unknown（:553–560）**
`normalizeContract` 拒绝 `undefined`，适配器只要把可选字段以 `undefined` 形式带上，`compareContracts` 就返回 `{known:false}`，`detectConflict` 判 `unknown-contract` → 永久冲突。建议在文档里写死「缺省字段必须省略，不得传 undefined」，或实现对 `undefined` 值做剔除（等价于省略）。

**P3-4　不存在的根 package.json 也产生 resolution-input 边（:176–180）**
`manifest()` 先 `inputs.add(entry?.rel || config)` 再判存在，于是没有 package.json 的项目里，任意文件的解析输入集合都含一个不存在的 `package.json` 节点（探针 edges 里可见）。后果是「只改 package.json」的任务与所有任务判冲突——方向保守、不错，但会让这类改动永远串行；若后续想放宽，改这里即可。

### 观察（不计级）

- 单测没有一条**显式**断言「构建过程不执行被分析代码」（test:232 用 `throw` 夹具间接触及）。建议 G 行注册时补一条副作用探针用例（写文件后断言文件不存在），把这条硬要求钉成回归。
- `require.resolve(...)` 不产生边（不加载模块，判定上说得通），但紧随其后的动态加载会落到 `module['require']`/`require(变量)` 那条不透明分支，实际不漏；只是路径依赖他人写法，记录备查。
- 别名（aliases）与 adapter 依赖都要求「未登记即不透明」，比架构要求更严，属可接受保守。

## 9. 结论

C1 交付与架构第 3 节吻合：图接口五件套齐全（直接边、反向索引、传递可达、契约规范化比较、冲突判定），动态与未解析边一律不透明、不当空边，被分析代码从未被执行，仓库只动了 3 个归属文件，三条变异全部被抓。**判定通过**，状态改为待验收。P2-1 建议在 G 行注册（引入 roleSplitEnabled 与适配器注册表）时顺手换成锁版本 acorn；P3-1/P3-2 是可维护性改进，不阻塞 C2/B。
