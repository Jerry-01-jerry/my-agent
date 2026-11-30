# R11-I5A2 交付：接真写手与真盲测通道

## 起因

R11-I5A 把 `runRoleSplitExecution` 接进了 `project/run.js` 的正式路径（批准后自动 dispatch、每波走
`createExecutionEchoInvoker`、写后复算、冻结复算、D 盲测），但**生产默认的写手传输与盲测驱动都是 null**：

- `project/run.js` 里 `roleSplitWriterTransport()` / `roleSplitBlindTestDriver()` 只认 `deps` 注入或
  `global.__TEST_ROLE_SPLIT_WRITER_TRANSPORT__` / `global.__TEST_ROLE_SPLIT_BLIND_TEST__` 两个全局后门；
- `main.js` 从来没传 `roleSplitWriterTransport` / `roleSplitBlindTest`；
- 结论：正式环境里老板批准之后，每一轮都稳定的 `WRITER_TRANSPORT_UNAVAILABLE`，I5A ②「经现有适配器启动
  受控写手」实际上没有做，只有测试代码路径能跑通。

另外 I5A 交付自认的残余 2「写手改了没报」也没有真正收口：实际写集当时取自写手回包里的 `response.edits`，
写手直接改私有副本、回包空 edits，就能让宿主以为「什么都没改」。

本行做三件事：生产默认按卡面 toolId 从 `workers/index.js` 的适配器目录取真写手/真盲测通道；写后实际改动
路径一律以「私有副本对基线副本的真实差异」为准；删掉两个全局后门，测试替身改走同一套适配器接口。

## 改了什么

### 1) `workers/index.js`：角色分工适配器目录（生产默认可查真适配器）

新增模块级 `ROLE_SPLIT_ADAPTERS` 与四个接口：

| 接口 | 作用 |
| --- | --- |
| `registerRoleSplitAdapter(adapter)` | 登记写手/测试适配器（`toolId`、`kind: writer\|tester`、`model`、`family`、`capabilities`、`invoke`），写手必须声明 `projectWrite`，测试必须声明 `tester_text_channel` |
| `getRoleSplitAdapter(toolId)` | 按 toolId 取；`sandbox-writer:qoder` 未登记时兜底装配内置 Qoder 写手适配器（懒建，不预起 launcher） |
| `listRoleSplitAdapters({kind, capability})` | 生产路径判断「目录里到底有没有可用写手/测试通道」 |
| `unregisterRoleSplitAdapter(toolId)` | 测试清理 |

内置 Qoder 适配器真的走 `runSandboxedWriteAndFreeze`（在 C2 私有副本里跑 CLI、沙盒与写前拦截照旧），
成功后把 `baselineDir ↔ frozen.stagingDir` 的文本差异转成 `response.edits`，`meta` 只由这一层给
（`callId/sessionId/stageId/treeHash/model/toolId/family/adapterId`），宿主不再自造传输证据。

### 2) `project/role-execution.js`：真实差异 + 失败码不被整轮中止盖掉

- 新增并导出 `diffTrees(baselineDir, candidateDir, {ignoreDirs})`：逐文件 sha256 比对，返回
  `{ok, changed, changedPaths, added, modified, deleted, symlinks}`，默认忽略 `.git` / `node_modules` / `.my-agent`，
  目录不可读报 `TREE_DIFF_UNREADABLE`。
- 新增并导出 `assertWriterScope({changedPaths, allowedPaths, symlinks})`：真实差异里有任何批准写集之外的路径、
  或出现符号链接 → `WRITE_NOT_APPROVED`（附 `paths` / `symlinks`）。
- 波内写手失败不再一律重写成 `WRITER_FAILED`：保留写手具体失败码（`code`），并补 `writerCode`、`failedTaskId`。
  于是越界写、`SCOPE_VIOLATION`、`TESTER_CHANNEL_MISSING` 这类「为什么停」能一路透到卡面与归因。

### 3) `project/run.js`：生产默认传输/驱动换成适配器目录，删两个全局后门

- `roleSplitWorkerAdapters()`：懒 `require('../workers')`。
- `roleSplitWriterTransport()`：`deps` 注入优先；否则 `listRoleSplitAdapters({kind:'writer'})` 为空 → 返回 null
  （上层如实报 `WRITE_TOOL_NOT_WRITABLE / WRITER_TRANSPORT_UNAVAILABLE`）；否则返回按 `call.toolId` 查表的传输，
  **查不到才算 `WRITER_TRANSPORT_UNAVAILABLE`**，不再「一律没有传输」。
- `roleSplitBlindTestDriver(tester)`：`deps` 注入优先；否则按卡面测试员 `toolId` 取 `kind==='tester'` 且声明
  `tester_text_channel` 的适配器；取不到 → 既有 `TESTER_CHANNEL_MISSING` 分支（生产准入清单为空时仍然默认关）。
- 删掉 `global.__TEST_ROLE_SPLIT_WRITER_TRANSPORT__` / `global.__TEST_ROLE_SPLIT_BLIND_TEST__` 两个后门（连同
  I5A 顺手加的 `global.__TEST_ROLE_SPLIT_RUN_STATE__`）。
- `startWriter`：给适配器传 `baselineDir`（只读基线副本）、`bindingId`、`instruction`；写手回包后仍先跑
  `applyRoleSplitEdits` 做写前拦截，但**实际写集改由 `diffTrees(baselineDir, sandboxDir)` + `assertWriterScope`
  决定**，越界即 `WRITE_NOT_APPROVED`，`treeHash` 用写后重算值，`ledger.close` 的 `frozenHash` 同源。

### 4) 测试：替身走适配器接口，新增越界负例

- `test/integration.js`（R11-G2 同一条用例内，计数保持 46/0/7）：
  - `require('../workers')` 后 `registerRoleSplitAdapter` 登记写手替身 `sandbox-writer:qoder` 与测试替身
    `role-test-adapter`（`tester_text_channel`），**不注入 deps、不设全局**，走的就是生产默认路径；
  - 正向：批准 → 自动 dispatch → `writers-done`、`waves [['w1']]`、盲测通道/工具/结论正确、写手只调一次；
  - 负向：写手偷偷多写 `sneaky.js` → `status failed` / `code WRITE_NOT_APPROVED`（自报 edits 为空也拦得住）；
  - `finally` 里反注册，避免污染同进程后续用例。
- `test/r11-role-execution.js`：补 `diffTrees` 行为用例（新增/修改/删除、忽略 `.git`）、
  `assertWriterScope` 越界与符号链接用例，并把归因用例的断言升级为「写手具体码不被盖」；变异表扩到 10 条。

## 验证

串行亲跑（不拦 git、不屏蔽任何测试；未运行任何 git 命令）：

```
env -u ELECTRON_RUN_AS_NODE npm test              → 864 passed, 0 failed
env -u ELECTRON_RUN_AS_NODE npm run test:integration → 46 passed, 0 failed, 7 skipped
```

> 集成必须用 `env -u ELECTRON_RUN_AS_NODE`：本机若带 `ELECTRON_RUN_AS_NODE=1`，electron 会以 node 启动，
> 报 `TypeError: Cannot read properties of undefined (reading 'setPath')`（test/integration.js:14），与本次改动无关。

专项：`test/r11-role-execution.js` 单跑 11 passed / 0 failed；`test/r11-role-run.js` 连同执行套件 92 passed / 0 failed。

### ③ 后门清理的 grep 证据

```
$ grep -rn "__TEST_ROLE_SPLIT_WRITER_TRANSPORT__\|__TEST_ROLE_SPLIT_BLIND_TEST__" \
    --include=*.js --include=*.html . | grep -v node_modules | grep -v "/test/"
（无输出）
```

非 `test/` 文件里的 `__TEST_ROLE_SPLIT_*` 只剩 I4 阶段就存在的两条测试模式钩子，不属本行 ③ 清单：

```
./project/run.js:3167-3168   global.__TEST_ROLE_SPLIT_ADMISSION__   （准入清单注入，测试模式）
./main.js:1522-1523, 1649-1650  __TEST_ROLE_SPLIT_APPLY__ / __TEST_ROLE_SPLIT_ADMISSION__（IS_TEST_MODE 门控）
```

### 变异计数（`test/r11-role-execution.js` 表驱动，每条只改一处，同一用例必须抓出来）

```
变异计数：10 条，捕获 10 条，漏掉 0 条
  captured 单任务波跳过写后复算（真实=false / 变异=true）
  captured 丢弃宿主写后复算结果（真实=false / 变异=true）
  captured 盲测失败也继续往下跑（真实=false / 变异=true）
  captured 检出新边却不暂存差额卡（真实=1 / 变异=0）
  captured 失败不做 E 归因（真实=true / 变异=false）
  captured 盲测结果不落账（真实=true / 变异=false）
  captured 真实差异看不到新增文件（真实={"added":["new.js"],...} / 变异={"added":[],...}）
  captured 真实差异看不到内容变化（真实={"modified":["a.js"]} / 变异={"modified":[]}）
  captured 越界写不按真实差异拦（真实={"ok":false,"code":"WRITE_NOT_APPROVED"} / 变异={"ok":true}）
  captured 写手失败码被整轮中止盖掉（真实="WRITE_NOT_APPROVED" / 变异="WRITER_FAILED"）
```

本行新增的后 4 条正对着本行新逻辑（`diffTrees` 的 added/modified、`assertWriterScope` 的越界、
写手失败码透传）；前 6 条是 I5A 的执行编排保证，仍全绿。

## 残余与边界

1. 生产默认写手适配器目前只内置了 `sandbox-writer:qoder`。其它厂商写手要能被派，需要先有对应的
   `runSandboxedWriteAndFreeze` 级适配器并 `registerRoleSplitAdapter` 登记；没有登记时该 toolId 会明确报
   `WRITER_TRANSPORT_UNAVAILABLE`，不会静默跳过写手。
2. 适配器的 `invoke` 是宿主信任边界：它在自己的私有副本里执行 CLI，宿主只用差异与写前拦截判它。若适配器
   绕过接口直接改宿主沙箱目录，检测只能靠写后差异（能查出，但拦不住写入瞬间）。
3. 合成（F）与发布（publishOnce）仍属 R11-I5B，本行只把「批准 → 写 → 复算 → 盲测」这一段接通。
