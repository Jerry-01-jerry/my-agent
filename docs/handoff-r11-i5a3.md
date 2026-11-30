# R11-I5A3 交付：收 I5A 复核五项 P2 与三项 P3

## 起因

`docs/review-r11-i5a.md` 判定 I5A / I5A2 未通过，证据是复核实跑出来的五条现场：

1. **P2-2 写后复算形同虚设**：正式链调 `runRoleSplitExecution` 时没传批准时的基线图、没传契约与剩余预算，
   排波器用空图/空契约/零预算硬跑；`checkPostFreezeNewEdges` 对单任务波直接返回 clean。复核现场：
   两个同波任务直接 `ROLE_SPLIT_RUN_THREW`（`Cannot read properties of null (reading 'keyOf')`，
   `role-dependencies.js:607`）；单任务在已批准的 `a.js` 里加一句 `require('./b.js')` 仍记 `lastWaveCheck: clean`。
2. **P2-1 写手回显不复验**：`verifyActualEcho` 从来没在正式链上调用，写手回包自称 `deepseek`、批准的是
   `alibaba`，照样记 `writers-done`。
3. **P2-3 盲测不是正式链**：`runBlindTesterPhase`（只读接口包、空工具/历史、结构化提交 + 宿主复验）没被调用，
   测试员拿到的是私有副本路径；测试员回 `passed:false` 仍记 `writers-done`。
4. **P2-4 租约只发不收**：写前没有 `createWriteAuthorizer` 校验代次/有效期/阶段/操作；失败早退不回租约。
   `RATE_LIMIT` 之后账本里租约仍是 `active`。
5. **P2-5 未核实厂商照样入池**：`vendorKnown:false` 的 `space-bunny`（`isAuto:false`）被当成合法测试通道。
6. **P3**：`test/r11-role-execution.js` 没有 `require.main` 入口，不能单跑打印计数；复核的 M8（交换冻结基线/
   候选目录）、M9（成功路径不关租约）两条变异当时**没被任何断言抓住**。

本行按批准清单只动 `project/run.js`、`project/role-execution.js`、`project/role-run.js`、
`project/role-host-evidence.js`、`project/role-scope.js`（只读使用）、`project/role-recovery.js`（只读使用）、
`workers/index.js`（只读使用）与对应测试文件，把上面六条逐条收口。

## 改了什么

### 1) `project/run.js`：正式链补齐宿主真值（P2-2）

- 排波前置：`runApprovedRoleSplitPlan` 在拿到 `approvedPaths` 后用同一份 `hostProposalFor(...)` 现算
  **批准基线图**，失败即 `abortRun`（`BASELINE_GRAPH_UNAVAILABLE` 或宿主码），绝不拿空图硬跑。
- 传入 `runRoleSplitExecution` 的 `dependencyGraph` / `beforeContracts` / `afterContracts` / `approvedContracts` /
  `remainingCalls` 全部改成真值（`card.budget.maxCalls`、`task.contracts` 摊平）。
- `roleSplitWaveRecompute` 重写：写手改过的路径由 `startWriter` 的真实差异给出（`actualPaths`），
  再与基线快照算 `changedPaths`；`checkPostFreezeNewEdges` 收到真基线图、真写后图、真契约、真预算。
  失败时把 `discardParallelDiffs`、`changedPaths`、`addedEdges` 一并带出。
- `afterWave` 把 `discardParallelDiffs` / `addedEdges` 记进运行状态；`stageConflict` 把依赖边另存
  `deltaEdges`（卡面差额 schema 只认路径/契约/调用三类，塞 `addedEdges` 会被 `INVALID_DELTA` 拒），
  并且只有差额卡真的暂存成功，状态才是 `awaiting-delta`，否则一律 `failed`。
- 运行状态新增 `frozenPaths` / `frozenTreeHash`：冻结归属表的真值落盘，交换基线/候选立刻露馅。

### 2) `project/role-execution.js` + `project/run.js`：写手回显必须与批准选角一致（P2-1）

- 新增 `roleSplitEchoCheck({card, call, role, party, response, transport})`：从卡面 `vendorSelection` 推注册表
  （id = 家族、aliases = 模型名与 toolId），空表直接 `VENDOR_REGISTRY_EMPTY`，其余交给
  `role-host-evidence.verifyActualEcho` 严格模式（`requireHostTransport:true`）。
- 写手与测试员的回包都要先过这一关：回显 `source` 不是 `adapter`、正文自称、模型/家族与批准选角不符、
  传输凭证与正文矛盾，全部当场停，不写盘、不记 `writers-done`。

### 3) `project/run.js`：盲测改走正式链（P2-3）

- `freeze` 成功后缓存 `lastFrozen = {candidateDir, table, treeHash}`，并把**测试员所有权**登记进冻结归属表
  （`roleSplitBlindTestPaths` 给出的路径：存在则 `modify` + `baselineHash`，否则 `add` + `expectAbsent`，
  `stage:'blind'`、`role:'tester'`）——否则复验会按「公共测试入口只读」把测试员的产出判成越界。
- 盲测整段改成 `roleRun.runBlindTesterPhase`：只读接口包（`acceptanceIds` / `allowedTestPaths` /
  `resolution.publicEntries` 只列冻结树里真实存在的文件）、`tools:[]`、`history:[]`、结构化提交
  （文件 + 验收 ID + 用例）、宿主 `verifyHostResolution` + `planScratch` + `materializeScratch` + `reverifyAtFreeze`。
- 冻结的测试发现规则随基线一起冻结：`discovery = {frozen:true, command: roleSplitTestCommand(realPath),
  discovered:[], entry:{approved:true, path:allowedTestPaths[0]}}`。
- `invokeTester` 先做测试员回显严格复验，再要求 `channel === 'tester_text_channel'`、
  `toolId === tester.toolId`；`passed === false` 直接 `TESTER_FAILED`，不许当成功。

### 4) `project/run.js`：写前租约校验 + 失败必收租约（P2-4）

- `startWriter` 拿到租约后建 `roleScope.createWriteAuthorizer({ledger, leaseId, generation, stage})`，
  `applyRoleSplitEdits` 的每条 edit 都要过 `authorize({path, operation})`（代次/阶段/有效期/操作/保护路径/越界），
  拒了就地停。
- 成功路径 `closeLease('writers-done', finalTreeHash)` 带冻结树哈希；回执不可用 → `LEASE_CLOSE_FAILED`。
- `finally` 里兜底：租约仍 `active` 就用 `closeLease('early-exit')` 收掉——任何早退都不留活租约。
- E 归因改走 `attributeFailure` + `decideActionForCategory`：新增 `roleSplitFailureEvidence`（429/额度→
  `rate_limit`、CLI 缺失/环境→`environment`、超长/超上下文→`task_too_large`、能力/通道缺失→可复现失败），
  配置准备早退、排波抛错、盲测失败也走同一条归因，不再出现「传错误码字符串给 `decideActionForCategory`」
  导致永远 `pause_for_owner` 的情况。

### 5) `project/role-host-evidence.js`：未核实厂商一律不入池（P2-5）

- 目录条目：`vendorUncertain = raw.vendorUncertain === true || policy.vendorKnown === false || policy.isAuto === true`。
- 通道候选：**只有显式声明了模型**的通道才过厂商策略；没写模型的宿主本地文本通道按 `host` 家族放行
  （否则所有登记在注册表里的宿主测试通道都会被一刀切掉）。
- 拒绝原因结构化：`refusedVendors` / `refusedChannels` 带 `reason`（`VENDOR_UNVERIFIED` / `ECHO_BACKFILL_ONLY`）
  与 `vendorPolicy`，卡面能看出到底是「模型让模型自己挑厂」还是「厂商认不出」。
- 同 ID 目录条目与通道登记合并能力，不再报「适配器目录重复登记」。

### 6) 测试

- `test/r11-role-execution.js`：新增 `require.main` 直跑入口（11 passed / 0 failed，打印计数）。
- `test/r11-role-run.js`：A/B/C 夹具换成真实模型（`qwen3-coder` / `claude-sonnet-4.5` / `hunyuan-code`），
  I4G 通道夹具补目录条目，I4H ① 断言改成「只比 toolId/family + 单独断言 reason 与 vendorPolicy」。
- `test/integration.js`（仍是 R11-G2 一条用例，计数保持 46/0/7）新增四段：
  - 6h 写手回显冒充别家模型 → `failed` + `UNKNOWN_VENDOR`/`VENDOR_FAMILY_MISMATCH`，`waves` 为 null；
  - 6i 失败轮账本里不许留 `active` 租约；
  - 6j 盲测 `passed:false` → `failed` + `TESTER_FAILED` + `stage:'blind'`；
  - 6k 单任务波写手新加 `require('./b.js')` → `awaiting-delta` + `DELTA_APPROVAL_REQUIRED` + 差额卡真的落到
    `pendingDeltaCard` + `addedEdges` 只有 `a.js→b.js`；
  - 成功路径补两条：租约必须**带冻结树哈希**关闭（靠 finally 兜底不算收工）、`frozenPaths` 只含真实改动的 `a.js`。

## 验证

串行亲跑（未跑任何 git 命令、未拦截任何测试）：

```
env -u ELECTRON_RUN_AS_NODE npm test                 → 864 passed, 0 failed
env -u ELECTRON_RUN_AS_NODE npm run test:integration → 46 passed, 0 failed, 7 skipped
env -u ELECTRON_RUN_AS_NODE node -r ./test/_isolate-env.js test/r11-role-execution.js → 11 passed, 0 failed
```

> 集成必须 `env -u ELECTRON_RUN_AS_NODE`：本机若带 `ELECTRON_RUN_AS_NODE=1`，electron 会以 node 启动，
> 报 `TypeError: Cannot read properties of undefined (reading 'setPath')`（test/integration.js:14），与本行无关。

### 变异计数

`test/r11-role-execution.js` 表驱动（每条只改一处，同一用例必须抓出来）：

```
变异计数：10 条，捕获 10 条，漏掉 0 条
  captured 单任务波跳过写后复算（真实=false / 变异=true）
  captured 丢弃宿主写后复算结果（真实=false / 变异=true）
  captured 盲测失败也继续往下跑（真实=false / 变异=true）
  captured 检出新边却不暂存差额卡（真实=1 / 变异=0）
  captured 失败不做 E 归因（真实=true / 变异=false）
  captured 盲测结果不落账（真实=true / 变异=false）
  captured 真实差异看不到新增文件（真实={"added":["new.js"]} / 变异={"added":[]}）
  captured 真实差异看不到内容变化（真实={"modified":["a.js"]} / 变异={"modified":[]}）
  captured 越界写不按真实差异拦（真实={"ok":false,"code":"WRITE_NOT_APPROVED"} / 变异={"ok":true}）
  captured 写手失败码被整轮中止盖掉（真实="WRITE_NOT_APPROVED" / 变异="WRITER_FAILED"）
```

复核点名的 M8 / M9 是在 `project/run.js` 闭包里，单测拿不到，因此按「改一处 → 跑集成 → 必须变红」实测：

| 变异 | 注入点 | 结果 |
| --- | --- | --- |
| M8 交换冻结基线/候选目录 | `recomputeCandidateScope({baselineDir: dirs[index], candidateDir: baselineDirs[index]})` | 集成红：`status failed` / `code SCOPE_VIOLATION` / `stage freeze`，断言「冻结归属只含 a.js」失败 → 45/1/7 |
| M9 成功路径不收租约 | `const closeReceipt = { ok: true }; `（跳过 `closeLease('writers-done', finalTreeHash)`） | 集成红：断言「成功路径必须带着冻结树哈希关租约」失败 → 45/1/7 |

合计变异 12 条（10 条表驱动 + 2 条 run.js 级实测），全部被捕获，漏掉 0 条。

## 残余与边界

1. 写手回显注册表的 id 取自卡面家族名、aliases 取模型名与 toolId；若某个适配器回显用第三套标识
   （既不是模型名也不是 toolId），会被判 `UNKNOWN_VENDOR`——这是有意的严格，宁可停也不放过。
2. 冻结的测试发现规则目前只认「项目 `scripts.test` + 单独执行的获批测试入口」；测试命令改成动态发现
   （如 `node --test` glob）时，`discovered` 仍为空，靠 `entry` 单文件执行，不覆盖多文件产出。
3. 差额卡只覆盖路径/契约/调用三类；依赖边另记 `deltaEdges` 供卡面展示，不参与 `approveDelta` 的逐项核对。
4. 写手仍可绕过适配器接口直接改私有副本——但真实差异会把它算进实际写集与冻结归属，越界即 `WRITE_NOT_APPROVED`。

## 补测（Muse 15:35 初验退回项）

初验退回的唯一缺口：复核员实测崩掉的现场是「两个同波任务」，而当时新增的 6h–6k 全是单任务，
既证明不了崩溃已修，也没有对应的变异证据。

### 补了什么

- `test/integration.js` 新增 6l：走生产路径批准两件互不依赖、各写一个文件的任务
  （`p1 → a.js`、`p2 → b.js`），断言
  - `pairRun.code !== 'ROLE_SPLIT_RUN_THREW'`、`status 'writers-done'`、`code null`；
  - `waves` 深等于 `[['p1','p2']]`（真的是同波并行，不是串行糊过去）；
  - 写手被调用 **2 次**，`taskId` 集合是 `['p1','p2']`，两件任务各有自己的私有副本；
  - **冻结归属同时认下 `a.js` 与 `b.js`**，且 `projB/a.js` 一字节未动。
- 写手替身改为按 `request.task.writes[0]` 落地（原来写死 `a.js`，两件任务会撞在同一份文件上）。
- `project/role-run.js` 修正一处因此暴露的真问题：新建源文件天然带一条
  `b.js → package.json`（`kind:'resolution-input'`）的边，它属于解析输入、不是模块间接口变化，
  过去会被当成「新依赖边必须补差额卡」把干净的并行波判成 `DELTA_APPROVAL_REQUIRED`。
  现在 `addedEdges` 过滤 `resolution-input`，接口级新边（`require`/`import`）照旧进判定。

### 补测的变异（第 11 条，run.js 级实测）

| 变异 | 注入点 | 结果 |
| --- | --- | --- |
| M10 不传批准基线图 | `dependencyGraph: null, candidateGraph: null`（原为 `baselineGraph`） | 集成红：`code 'ROLE_SPLIT_RUN_THREW'`、`detail "Cannot read properties of null (reading 'keyOf')"`、`stage null`、`waves null` → 45/1/7 |

这条变异正是复核员复现的原现场：不传基线图 → 排波在 `role-dependencies.js:607` 的 `keyOf` 上崩。
还原后 `grep -c MUT10` = 0。

### 补测后的验证

```
env -u ELECTRON_RUN_AS_NODE npm test                 → 864 passed, 0 failed
env -u ELECTRON_RUN_AS_NODE npm run test:integration → 46 passed, 0 failed, 7 skipped   （期望值未改）
env -u ELECTRON_RUN_AS_NODE node -r ./test/_isolate-env.js test/r11-role-execution.js → 11 passed, 0 failed
```

变异合计 **13 条**（10 条表驱动 + M8 / M9 / M10 三条 run.js 级实测），捕获 13 条，漏掉 0 条。
