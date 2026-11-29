# R11-C1 · 依赖图与契约边

## 起因

R11 派工前需要用轮首树判断两个任务是否能并行，冻结后还要用实际源码重新判断。B 分级、C2 归属检查、F 回退和 G 接线共用同一个只读图计算模块。

## 改了什么

- [project/role-dependencies.js](../project/role-dependencies.js) 对冻结树做 AST 分析，识别静态 CommonJS `require`、ESM 导入和再导出，以及字面量 `import()`。按调用方式区分扩展名、目录 `index`、包入口、条件 `exports` 和 `imports`。解析路径和读取文件时检查树边界及文件身份，始终不执行被分析项目的代码。
- 图保留直接边、反向索引、解析配置边以及不透明边。未解析、动态加载、未支持的源码格式和扫描不完整都能触发保守串行。前后两棵树独立建图，相关子图中新增的边单独报告。
- [test/r11-role-dependencies.js](../test/r11-role-dependencies.js) 可直接运行，先加载测试环境隔离，输出 passed / failed 计数。测试集中覆盖 Node 解析对照、多跳与反向依赖、别名、共享只读与写入冲突、契约、不透明边和冻结后新增边。主流程接线和测试注册由后续任务承担。

## 调用约定

| 接口 | 输入与结果 |
| --- | --- |
| `buildDependencyGraph({ root, entries, aliases, adapterDependencies, conditions, complete, caseInsensitive, unicodeNormalization })` | 宿主提供冻结树、任务入口及待分析的现有写路径。`aliases` 是受信任的 `Map<specifier, { target, inputs? }>`，精确别名目标和解析配置均为项目相对路径。`adapterDependencies` 是源文件到完整依赖路径列表的映射。扫描不完整时传 `complete: false`。待新增路径的大小写及 Unicode 规则由宿主按目标卷传入。返回 `nodes`、`direct`、`reverse`、`opaque`、`edges` 和 `issues`。 |
| `reachable(graph, roots, { direction })` | 默认正向遍历，支持 `reverse`，返回含根的 `paths` 以及不透明和扫描证据。反查同时返回全图的不透明证据，因为其他不透明节点可能存在指向这些根的边。 |
| `normalizeContract(signature)` / `compareContracts(before, after)` | 契约形状为 `{ from, to, id, signature }`，端点是项目相对文件路径，签名须为 JSON 数据。字典以键序规范化，数组顺序及字符串原样比较。返回新增、删除和修改；重复键或非法签名返回 `known: false`。修改和删除均标为可能不兼容，直到适配器提供更细的语义判定。 |
| `detectConflict(graph, left, right, { candidateGraph, beforeContracts, afterContracts })` | 任务提供 `{ id, entries, writes, inputs?, dependsOn? }`。共享契约文件、测试启动器等可通过 `inputs` 登记；如需遍历其出边，同时登记为入口。返回 `{ conflict, reasons }`。在基线及候选树上分别检查写入交叉、传递依赖、不透明性及契约变化，并报告候选相关子图中新出现的直接边。 |

AST 使用宿主 Node 随二进制发行的 Acorn，通过固定内建模块名读取解析器，省去额外的 npm 依赖。此接口依赖 Node 的内部实现，升级宿主 Node 或 Electron 后应复跑定向用例。Node 解析限定在冻结树内，并使用默认加载条件加宿主显式提供的条件。树外包、链接、未登记的自定义加载规则和无法证明的指向按不透明处理。动态识别基于可判定的语法与加载器用法，适配器仍须标明自己的扫描覆盖。

解析依据为 Node 的 [CommonJS 解析规范](https://nodejs.org/api/modules.html#all-together)、[ESM 解析算法](https://nodejs.org/api/esm.html#resolution-algorithm-specification)和[包解析文档](https://nodejs.org/api/packages.html)。

## 验证

Node v24.22.1 与 Electron 45.3.2 内置 Node 分别直跑，均为 **9 passed, 0 failed**。真实运行时探针通过 `require.resolve` 和 `import.meta.resolve` 对照目标路径，测试夹具的依赖源码包含顶层抛异常语句，建图仍正常。A → B → C 夹具覆盖传递冲突和反查；冻结后增加一条依赖并独立建图，得到 `added-edge` 冲突。

| 临时副本变异 | 结果 |
| --- | --- |
| 仅展开直接边，移除传递闭包 | 7 passed, 2 failed，退出 1 |
| 忽略同键契约签名修改 | 8 passed, 1 failed，退出 1 |
| 将动态加载边当成空边 | 7 passed, 2 failed，退出 1 |

回归在临时工作区按 `npm test`、`npm run test:integration` 顺序执行。临时预加载保护在进程创建前拦截 Git 调用，并拒绝读取工作区 `.env`。C1 的测试文件尚未注册到回归入口，因此另行直跑。

- `npm test` 退出 1，**611 passed, 3 failed**。三项失败均是测试主动调用 Git 时被拦截，分别为 R6 文件夹黑名单、R6 Git 快照与撤销、R6-C 事后拦截。
- `npm run test:integration` 最终退出 0，**44 passed, 0 failed, 7 skipped**。七项为套件默认跳过的真实 CLI/API 用例。临时桌面笔记路径已对齐夹具；此前一次复跑的 R10-G 负责人选择器断言未在最终回归中复现。
