# X7 交付：成品扫除·后端余项（MiniMax 价格入表 / 确认卡调用次数解耦 / 负责人按需 MCP / X5·X6 挂入单测）

- **执行者**：Gemini（Antigravity · Gemini 4 Neon · High）
- **日期**：2026-12-05
- **Node 版本**：`v24.22.1`
- **真跑说明**：按看板要求不跑任何花钱的真调用，全部用离线桩模型与离线 stdio MCP 夹具验证；未碰 `ui/`、`main.js`、冻结 `.sb` 文件、`.env` 或任何 `git` 命令。

---

## 起因

1. **① MiniMax 价格缺失（X6 遗留）**：自定义服务 `minimax`（`providers/secret-store.js` 的 `slugifyCustomId` 将预设/服务名 `MiniMax` 归一为 `minimax`）在 `project/leader-budget.js` 的 `DEFAULT_PRICING_TABLE` 中缺条目，且 `workers/index.js` 的 `listMemberModelDescriptors` 未收录已登记的自定义 API 写手，导致 `minimax` 当工程师时确认卡算不出花费上界、落入 `UNBOUNDED_COST_CHANNEL`（无价不可封顶）。
2. **② 确认卡调用上限被写手工具轮撑爆（S2 暴露）**：内置写手循环的每一轮 LLM 调用都走 `ledger.reserve` 占用 1 次确认卡 `maxCalls`，导致单个小任务跑 15–30 轮工具就会撞 `CALL_BUDGET_EXCEEDED`（Muse 曾手改 `verify-s2.cjs` 16→24）。按 12-05 定案，硬上限只按 ¥，写手工具轮不应单独占确认卡调用次数。
3. **③ 负责人出计划缺少 MCP 按需调用能力（S5 遗留）**：此前只有内置写手接入了 `workers/mcp-client.js` 与 `createToolCatalogManager` 的按需折叠；负责人出计划阶段（`project/run.js` 的 `invokeProjectLeader`）无法按需调用用户已配置的 MCP 工具。
4. **④ X5 纯 Node 与 X6 回归测试未挂入全量单测**：`test/x5-restart-images.js`（纯 Node 4 条）与 `test/x6-cleanup.js`（5 条）此前为独立运行格式，尚未接入 `test/unit.js`。

---

## 改了什么（按文件）

### 1. `project/leader-budget.js`
- **① 补齐 MiniMax 官方定价与大小写容错查表**：
  - `DEFAULT_PRICING_TABLE` 新增（键名按自定义服务实际 ID `minimax` 与预设模型名，价格来源见 `docs/handoff-x6.md` ③ / `https://platform.minimaxi.com/docs/pricing/overview`）：
    - `minimax:MiniMax-M4`：`inputPer1M: 500`、`outputPer1M: 2000`、`cacheHitPer1M: 30`、`unit: 'cny_fen'`、`enforceableCap: true`；
    - `minimax:MiniMax-M3.1-Flash`：`inputPer1M: 100`、`outputPer1M: 400`、`cacheHitPer1M: 10`、`unit: 'cny_fen'`、`enforceableCap: true`。
  - 新增 `lookupPricingInTable` 支持同 provider 下模型名大小写不敏感匹配（如 `minimax:minimax-m4` 命中 `minimax:MiniMax-M4`），未命中仍安全回落 `unknown`（不影响任何未知模型拒入池测试）。
- **② 确认卡 `countCall` 开关（写手工具轮不单独占 `maxCalls`，¥ 硬上限不变）**：
  - `reserve(request)` 支持可选参数 `countCall = true`（默认 `true`，保持旧调用方与全部 R10/R11 单测零行为变化），在预留记录上保存 `countCall: effectiveCountCall`。
  - `countCall === false` 时跳过 `CALL_BUDGET_EXCEEDED` 校验并在 `summarizeLedgerState` 中不计入 `callsUsed`/`callsInFlight`，但**仍 100% 强制执行** `SPEND_BUDGET_EXCEEDED`（¥ `maxSpend`）、`paidGrants`、`acceptanceReserve.spend`、`APPROVAL_EXPIRED`、`SPEND_OVERAGE_NEEDS_OWNER` 与实算结算。
- **回归测试**：`test/x7-backend-cleanup.js`（`X7 ①a`、`X7 ①b`、`X7 ②a`、`X7 ②b`）。

### 2. `workers/index.js`
- **① 自定义 API 写手进描述符清单**：
  - `listMemberModelDescriptors()` 末尾追加 `CUSTOM_API_WRITERS` 中已登记的自定义服务（如 `minimax` / `MiniMax-M4`），声明 `capabilities`、`vendor` 与 `cny_fen` 按量计费；若自定义服务 `countsAsCrossVendor === false` 则强制 `reviewEligible = false`（不破坏异厂复核红线）。
- **回归测试**：`test/x7-backend-cleanup.js`（`X7 ①b`）。

### 3. `project/feature-members.js`
- **② 写手任务单名额占卡 + 透传可选轮次/工具上限**：
  - `write()` 为本次写手任务创建共享 `callSlot = { used: Boolean(checkpoint) }` 传入 `sendChat`（覆盖主模型与 `fallbackModels`）：仅任务首次真实发请求占 1 个确认卡调用名额，后续工具循环轮次及续跑/切模轮次传 `countCall: false`，不再单独消耗确认卡 `maxCalls`，同时继续由 `invokeWriterCall`（本任务 ¥ 上限）、`ledger.reserve`（确认卡 ¥ 硬上限）与 `runApiWriterLoop`（打转检测）共同约束。
  - 若任务显式带整数 `task.maxTurns` / `task.maxToolCalls`，透传给 `runApiWriterLoop`。
- **回归测试**：`test/x7-backend-cleanup.js`（`X7 ②a`、`X7 ②b`）、`test/x2-writer-resume.js`（8/0）。

### 4. `project/leader-mcp.js`（新增）
- **③ 负责人出计划阶段的按需 MCP 会话**：
  - 复用 `workers/mcp-client.js`（`createMcpToolSession`、`resolveDefaultMcpConfigPath`）与 `workers/harness-tools.js`（`createToolCatalogManager`、`DEFAULT_DEFERRED_TOOL_THRESHOLD = 6`）：工具数超阈值时先只暴露 `search_tools`，模型按关键词搜中后再动态激活对应 `mcp__*` 工具；≤ 阈值时直接暴露已接入的 `mcp__*` 工具。
  - **严格只读边界**：仅允许 `search_tools` 与已激活的 `mcp__*` 工具，未激活工具返回 `TOOL_NOT_LOADED`，任何写文件/命令工具（如 `write_file`）返回 `TOOL_NOT_ALLOWED`；返回结果脱敏并按 8192 字符（头 4096 + 尾 1024）截断；自有连接在 `close()` 时自动关闭。
- **回归测试**：`test/x7-backend-cleanup.js`（`X7 ③a`、`X7 ③b`）。

### 5. `project/run.js`
- **③ 负责人出计划接入按需 MCP**：
  - `createProjectManager(deps)` 读取可选 `deps.mcp`，透传给 `invokeProjectLeader` 与 `createFeatureMembers`。
  - `invokeProjectLeader` 在出计划阶段（`budgetPurpose === 'drafting' && !isDiscussion` 且所选 API 负责人支持工具调用）调用 `openLeaderMcp(...)`；若接入了 MCP 工具，将按需提示拼入系统提示词并开启受限工具循环（默认最多 6 轮，首轮记 1 次起草调用、后续工具轮传 `countCall: false` 但逐轮预留与结算 ¥，达上限后自动收口要求输出严格 JSON 计划），退出前在 `finally` 中关闭自有 MCP 连接；并将 `mcpSummary` 记录在 `collapsibleDetails.leaderMcp`。未配置 MCP 时保持零 `tools` 参数，与旧路径逐字一致。
- **回归测试**：`test/x7-backend-cleanup.js`（`X7 ③a`、`X7 ③b`）。

### 6. `test/x5-restart-images.js`、`test/x6-cleanup.js`、`test/x7-backend-cleanup.js`（新增）、`test/unit.js`
- **④ 挂载 X5 纯 Node 与 X6 回归测试进 `test/unit.js`**：
  - `test/x5-restart-images.js`：`runNodeTests(testFn = runCase)` 支持注入外部 `test` 跑手并导出 `runX5NodeTests`（仅 4 条纯 Node 用例，不触碰 Electron 用例）；`_isolate-env.js` 仅在独立直跑/Electron 入口加载。
  - `test/x6-cleanup.js`：导出 `runX6Tests(testFn)`（5 条用例），`_isolate-env.js` 仅在独立直跑时加载。
  - 新增 `test/x7-backend-cleanup.js`（7 条纯桩单测，含独立直跑入口与计数输出），并将 `x5-restart-images`（纯 Node）、`x6-cleanup`、`x7-backend-cleanup` 全部挂入 `test/unit.js`。

---

## 测试证据（全部串行执行，Node `v24.22.1`，零付费真调用）

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| X7 专项单测 | `env -u ELECTRON_RUN_AS_NODE node test/x7-backend-cleanup.js` | **7 passed, 0 failed** |
| X5 纯 Node 独立直跑 | `env -u ELECTRON_RUN_AS_NODE node test/x5-restart-images.js` | **4 passed, 0 failed** |
| X6 独立直跑 | `env -u ELECTRON_RUN_AS_NODE node test/x6-cleanup.js` | **5 passed, 0 failed** |
| 全量单元测试（含 X5 Node + X6 + X7） | `env -u ELECTRON_RUN_AS_NODE npm test` | **1026 passed, 0 failed** |
| 全量集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |
