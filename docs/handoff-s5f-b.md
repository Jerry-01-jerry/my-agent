# 交付文档：S5F-B（修 S5 审查 P1-1 写手部分 / P1-2 / P2-2）

> 老板复验命令（一条）：
> `cd ~/Desktop/my-agent && node cli/real-run-s5.js`
> 离线自证：`cd ~/Desktop/my-agent && node cli/real-run-s5.js --stub`
> 零花费、零改生产数据：脚本自己建临时账本与临时 MCP 目录，跑完即删；真跑会在账本里记一次本地估算的豆包调用（假上游，不花钱）。

## 起因

[docs/review-s5.md](file:///Users/a1/Desktop/my-agent/docs/review-s5.md) 三个问题：

- **P1-2**：`providers/chat-completions.js` 拿到 usage 只通知了额度观察者，没有落账；`ipc/balance.js` 的 `recordUsage` 与 IPC `balance:record` 全仓生产代码零调用方。豆包 11 次真实调用（49,444 输入 / 1,453 输出）在余额页仍是 0。
- **P1-1（写手部分）**：`project/feature-members.js` 与 `cli/my-agent.js` 写死 `enableMcp: false`，用户启用的 MCP 永远进不了项目写手（负责人的 MCP 不属本行，已记遗留）。
- **P2-2**：`workers/api-writer.js` 的 `planFirst` 默认 `false`，只有显式传参才规划；`feature-members` 还额外传了 `allowSubtask: false`，只读子任务被关掉。

## 改了什么

### 1. [providers/chat-completions.js](file:///Users/a1/Desktop/my-agent/providers/chat-completions.js#L57-L94)（P1-2 生产路径记账）
- 新增 `setUsageRecorder(fn)` / `flushUsageRecords()` / `usageRecordingEnabled()` / `recordUsageToLedger(providerId, usage)`。
- [成功收尾处](file:///Users/a1/Desktop/my-agent/providers/chat-completions.js#L430) 一行接线：`if (out && out.ok) recordUsageToLedger(cfg.providerId, out.usage);`（失败响应不记，避免 4xx/5xx 刷假账）。
- 记账走**串行队列**（`usageQueue` 链式 `then`），懒加载 `ipc/balance` 的 `createBalanceService()`，并发请求不会互相覆盖账本。
- 开关：`MY_AGENT_BALANCE_RECORD=off` 关闭、`=on` 强制开；`MY_AGENT_BALANCE_PATH` 设了就视为开（测试/真跑用）；`MY_AGENT_TEST_MODE=1` 或 `global.__TEST_MODE__` 默认关（单元测试不污染真实账本，需要时显式开）。
- App 与 CLI 都走这条层，所以两端都记；CLI 打包目录含 `ipc/`（见 `build/make-cli-package.js`），懒加载可用。
- 只记 `inputTokens` / `outputTokens`，`estimatedFen` 由 `ipc/balance.js` 按厂商费率自己算，避免两处费率漂移。

### 2. [project/feature-members.js](file:///Users/a1/Desktop/my-agent/project/feature-members.js#L10-L27)（P1-1 写手 + P2-2 自动规划/子任务）
- 新增 `LARGE_CHANGE_RE` 与 `isLargeChange(task)`：`task.planFirst === true` → 真；`writeScope` 去空后长度 ≥ 3 → 真；否则任务标题/指令命中「大改/重构/整体改/跨文件/多个文件/多文件/批量改造」→ 真。
- `createFeatureMembers({ ..., mcp = null })` 新增 `mcp` 选项，收敛成 `mcpOptions`（`enableMcp` / `configPath` / `servers` / `connectTimeoutMs` / `callTimeoutMs`）。
- [写手调用改成](file:///Users/a1/Desktop/my-agent/project/feature-members.js#L66-L70)：`...mcpOptions, enableToolbox: false, toolboxHostConfig: {}, allowSubtask: true, planFirst: isLargeChange(task), signal: run.signal`。
  - 不传 `enableMcp` 时，`workers/api-writer.js` 自己按 `MY_AGENT_MCP_CONFIG` / userData 配置探测，且只加载 `enabled !== false` 的服务器；测试环境（`MY_AGENT_TEST_MODE=1`）不自动探测，避免单测被老板本机 MCP 拖慢。
- `project/run.js` 调用点无需改动（未传 `mcp` 即默认跟随用户配置）。

### 3. [cli/my-agent.js](file:///Users/a1/Desktop/my-agent/cli/my-agent.js#L58)（CLI 默认跟随 MCP）
- `parseCliArgs` 默认 `mcp: true`；新增 `--no-mcp` 关闭、`--mcp` 显式开（[参数解析](file:///Users/a1/Desktop/my-agent/cli/my-agent.js#L92)、[help 文案](file:///Users/a1/Desktop/my-agent/cli/my-agent.js#L147)）。
- [执行处](file:///Users/a1/Desktop/my-agent/cli/my-agent.js#L503-L504)：`enableMcp: mcp === false ? false : undefined`（`undefined` 交给 api-writer 自动探测，不再写死 `false`）。

### 4. [ipc/balance.js](file:///Users/a1/Desktop/my-agent/ipc/balance.js#L50-L56)（顺带修显示精度）
- 真记账后暴露出来：单次调用估算 0.1 分，原 `toFixed(2)` 显示成「本月估算已用约 ¥0.00」，看着像没记上。
- 新增 `fenToYuanText(fen)`：0 → `0.00`，小于 1 分 → 4 位小数（如 `0.0010`），其余 2 位；`estimatedSpendYuan` 仍是 `Number`，结构不变。

### 5. 测试隔离（[test/unit.js](file:///Users/a1/Desktop/my-agent/test/unit.js#L14-L16)、[test/_isolate-env.js](file:///Users/a1/Desktop/my-agent/test/_isolate-env.js#L26-L28)）
- 两条入口都把 `MY_AGENT_BALANCE_PATH` 指到 fixture 目录（未设才设），跑测试不会写真账本。

### 6. 新测试 [test/s5f-b.js](file:///Users/a1/Desktop/my-agent/test/s5f-b.js) + [test/fixtures/s5f-mcp-server.js](file:///Users/a1/Desktop/my-agent/test/fixtures/s5f-mcp-server.js)
- fixture 是一个 69 行的离线 MCP stdio 服务器（换行 JSON-RPC，`initialize` / `tools/list` / `tools/call`，工具名 `lookup`，回 `S5_MCP_OK:<text>`）。
- 三条用例：
  - [① 记账](file:///Users/a1/Desktop/my-agent/test/s5f-b.js#L118)：真 `chatCompletions` + 假上游 SSE（1000/500 tokens）→ `flushUsageRecords` → `getBalances({providerId:'doubao'})` 断言 `calls===1`、`inputTokens===1000`、`outputTokens===500`、文案含「1 次调用」；再直读账本 JSON 断言 `estimatedFen > 0`；再打一次 400 断言次数仍为 1。
  - [② 写手 MCP + 规划 + 子任务](file:///Users/a1/Desktop/my-agent/test/s5f-b.js#L168)：`createFeatureMembers` 传 `mcp:{servers:[离线 fixture]}`，`writeScope` 三个文件 → 断言 `ok`、`planPhase.enabled` 且有方案文本、`mcp__` 工具调用成功、`mcpSummary.connected.length===1`、`subtaskRuns.length===1`。
  - [③ 小改不规划](file:///Users/a1/Desktop/my-agent/test/s5f-b.js#L214)：`writeScope: ['a.js']` → `planPhase === null`。
- 挂进 [test/unit.js](file:///Users/a1/Desktop/my-agent/test/unit.js#L1074) 串行跑。

### 7. [cli/real-run-s5.js](file:///Users/a1/Desktop/my-agent/cli/real-run-s5.js)（老板可重跑的真跑脚本，四段）
- **B1-MCP**：真连 `npx -y @modelcontextprotocol/server-filesystem`，列出工具并读回 `S5_MCP_FILESYSTEM_OK`。
- **S5F-B-Writer**（新增，[第 114 行起](file:///Users/a1/Desktop/my-agent/cli/real-run-s5.js#L114)）：临时目录造 `a.js/b.js/c.js` + 标记文件，走 `createFeatureMembers().write()` 正式入口，**真开 MCP 服务器**（真跑用官方 filesystem server，桩跑用离线 fixture）；写手桩先 `search_tools` 按需加载（MCP 工具 16 个会超阈值被折叠）、再真调 `mcp__official-fs__read_file` 读回内容（含 `S5FB_WRITER_MCP_OK`）、再派只读子任务；断言 `ok && mcpCall.ok && marker 命中 && connected>=1 && planPhase 有文本 && subtaskRuns>=1`。
- **BX-Harness**：原样保留（项目地图 + todo_write + 真跑 `node test.js` 退出码 0）。
- **B2-Keys-Balance**（改）：先 `MY_AGENT_BALANCE_PATH` 指临时账本 → 用**生产层** `chatCompletions({providerId:'doubao'})` 打本地假上游（900/120 tokens）→ `flushUsageRecords()` → **从账本读回** `entries.doubao` → `getBalances()` 汇总；断言 `recorded.ok && estEntry.calls>=1 && estEntry.estimatedFen>0`，再顺带校验接入向导 6 家与 key 安全列表。跑完还原环境变量、删临时目录。
- 日志写 [docs/real-run-s5.log](file:///Users/a1/Desktop/my-agent/docs/real-run-s5.log)，标题含「S5F-B」。

## 真跑结果（刚跑完，本机真实环境）

`node cli/real-run-s5.js` → exit 0，耗时 6.3s：

| 段 | 结果 | 关键证据 |
|---|---|---|
| B1-MCP | PASS | `secure-filesystem-server@2.4.1`，16 个工具，读回 `S5_MCP_FILESYSTEM_OK` |
| S5F-B-Writer | PASS | `official-fs(16)` 连接成功，`mcp__official-fs__read_file` 调用成功并读回 `S5FB_WRITER_MCP_OK`，方案阶段 on（1 轮），只读子任务 1 次，4 轮收工 |
| BX-Harness | PASS | 真模型 `deepseek-flash`，项目地图注入，4 条 todo，`node test.js` 通过，5 轮 |
| B2-Keys-Balance | PASS | 豆包记账回读 `calls=1, in=900, out=120, fen=0.1`，余额页显示 `本月估算已用约 ¥0.0010（1 次调用 · 本地估算）`；官方余额 DeepSeek ¥13.15 / Kimi ¥7.31 |

`node cli/real-run-s5.js --stub` → exit 0，四段全 PASS（不联网、不花钱、不写真账本）。

## 串行测试

| 命令 | 结果 |
|---|---|
| `npm test` | **936 passed, 0 failed**（含新增 `S5F-B ①/②③/③` 三条） |
| `node cli/real-run-s5.js` | 4 段全 PASS，exit 0 |
| `node cli/real-run-s5.js --stub` | 4 段全 PASS，exit 0 |

## 遗留 / 风险

1. **负责人用 MCP 不在本行**（按任务单要求记录）：`project/leader-*` 那条链仍未接 MCP，需要单开一行。
2. **MCP 自动探测只在非测试环境生效**：`MY_AGENT_TEST_MODE=1` 时不探测老板本机配置，否则单测会连真实 MCP 服务器、变慢且不确定。
3. **超阈值折叠**：MCP 工具多（如官方 filesystem 16 个）会先折叠进 `search_tools`，写手要先搜再调；这是 BX ⑤ 既有设计，本次只保证折叠后仍能调通。
4. **`estimatedFen` 仍是两位小数**（分），单次调用可能四舍五入到 0.1 分；显示层已改成 4 位小数兜底，累计金额足够准。
5. **`recordUsage` 只记 token 不记金额**：金额一律由 `ipc/balance.js` 费率算，改费率只改一处。
6. 全程未执行任何 git 命令（按要求）。
