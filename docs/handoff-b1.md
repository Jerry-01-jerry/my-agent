# 交付文档：B1（MCP 客户端与设置页 IPC）

- **行号 / 线**：`B1`（线 B · `Antigravity · Gemini 4 Neon · High`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`

---

## 起因

此前内置写手与负责人仅支持内置文件/搜索/命令行/网页工具，用户无法将外部标准 MCP（Model Context Protocol）服务器（如官方 filesystem、fetch、数据库或内部工具服务）接入到写手与负责人工具循环里，设置页也缺少管理与测试 MCP 服务器的 IPC 接口。

---

## 改了什么

### 1. 新增 [`workers/mcp-client.js`](file:///Users/a1/Desktop/my-agent/workers/mcp-client.js)
零外部依赖实现标准 MCP JSON-RPC 2.0 客户端与用户级配置存储：
- **项目外用户配置存储**：默认路径按 `MY_AGENT_MCP_CONFIG` → Electron `app.getPath('userData')/mcp-servers.json` → `~/.my-agent/mcp-servers.json` 解析，绝不读/写项目目录；目录 `0o700`、文件 `0o600`、原子临时文件重命名写入；提供 `loadMcpConfig` / `saveMcpConfig` / `listMcpServers` / `addMcpServer` / `removeMcpServer` / `toggleMcpServer` / `sanitizeServerForUi`（凭据型 env 与 header 自动脱敏仅留末 4 位）。
- **Stdio 传输（`createStdioMcpConnection`）**：`shell: false` 启动子进程，采用最小白名单环境（`PATH`/`HOME`/`TMPDIR`/`LANG`/`NODE_ENV` 等）+ 显式 `server.env`，绝不向子进程泄漏宿主 API key；同时支持标准换行分隔 JSON-RPC 与 `Content-Length` 帧；支持超时/取消与进程组回收。
- **HTTP 传输（`createHttpMcpConnection`）**：支持 MCP Streamable HTTP（`POST` JSON-RPC 2.0 + `Mcp-Session-Id` 续传 + 同时兼容 `application/json` 与 `text/event-stream` SSE 响应），强制 `redirect: 'error'` 防跳转泄漏 Bearer 令牌，禁止 URL 内嵌账号密码。
- **工具循环桥接（`createMcpToolSession`）**：自动完成 `initialize` → `notifications/initialized` → `tools/list`，将各服务器工具映射为无冲突 OpenAI function calling 工具名 `mcp__<serverId>__<toolName>`；单个故障服务器优雅降级记录到 `failed`，不影响主流程；返回值标 `untrustedExternalTool: true`、脱敏并限长。
- **连接探测（`testMcpServer`）**：按已保存 `id` 或完整配置实测握手与 `tools/list`，返回 `serverInfo`、`protocolVersion`、`toolCount`、`tools` 与 `latencyMs`，结束自动关闭连接。

### 2. 新增 [`ipc/mcp.js`](file:///Users/a1/Desktop/my-agent/ipc/mcp.js)（线 B → 线 C 契约）
- 导出 `register(ipcMain, opts)`（供线 C 在 `main.js` 加一行 `require('./ipc/mcp').register(ipcMain)` 接入）、`CHANNELS` 与 `createMcpHandlers(opts)`。
- 注册 5 个 IPC 频道：
  - `mcp:list` → `{ ok, configPath, servers }`（脱敏）
  - `mcp:add` `(serverSpec)` → `{ ok, configPath, server, servers }`
  - `mcp:remove` `(id | { id })` → `{ ok, configPath, removedId, servers }`
  - `mcp:toggle` `({ id, enabled })` → `{ ok, configPath, server, servers }`
  - `mcp:test` `(id | { id } | fullServerSpec)` → `{ ok, serverInfo, protocolVersion, latencyMs, toolCount, tools, error?, detail? }`

### 3. 更新 [`workers/harness-tools.js`](file:///Users/a1/Desktop/my-agent/workers/harness-tools.js)、[`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js) 与 [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js)
- **MCP 进写手/负责人循环**：`buildToolsForRun` 支持追加 `extraToolDefs`；`createSandboxToolExecutor` 接管 `mcpSession.isMcpTool(name)` 路由到 `mcpSession.callTool(...)`。`runApiWriterLoop` 在生产环境自动加载已启用的用户 MCP 服务器（测试模式下隔离，显式传 `mcpServers`/`mcpConfigPath`/`enableMcp: true` 生效），在 `finally` 中自动回收所有子进程/会话，并在结果与 R11 适配器 `meta`/`response` 中附带 `mcpSummary`。`workers/index.js` 透出全套 MCP 客户端与会话接口供负责人链与 CLI 复用。
- **`load_skill` 按需读说明书（14:30 补）**：在 `workers/harness-tools.js` 实现 `LOAD_SKILL_TOOL_DEF`、`listSkillsInLibrary`、`loadSkillFromLibrary`，严格限定仅读取 `skills/library/<name>/SKILL.md`（拒 `..`/符号链接/二进制、不常驻系统提示词、最大 16KB），接入 `workers/api-writer.js`。
- **`screenshot` 无头网页截图（14:30 补）**：在 `workers/harness-tools.js` 实现 `SCREENSHOT_TOOL_DEF`、`supportsImageInputForModel`、`captureSandboxWebpageScreenshot`（仅允许副本内 HTML 文件；Electron 主进程走 offscreen `BrowserWindow`，非 Electron 走无头 Chrome/Chromium）；支持视觉的模型（Gemini / GPT-4o+ / vision 变体）在 `tool` 返回后自动附带 `image_url` 多模态 `user` 消息，不支持视觉的模型（如纯文 DeepSeek）如实返回 `visionSupported: false` + `「看不了图」` 并将截图落盘供审查员/用户查看。
- **角色身份卡置系统提示词最前（14:30 补）**：`resolveRoleCardPrefix` 优先读取显式传入的 `roleCard` 或线 A 的 A1 角色卡导出模块（自动探测 `project/role-cards.js` / `project/identity-cards.js`），A1 未交付时使用五栏程序占位卡，固定置于 `buildWriterSystemPrompt` 最前。

### 4. 新增 [`test/b1-mcp.js`](file:///Users/a1/Desktop/my-agent/test/b1-mcp.js)
- 顶部加载 `require('./_isolate-env')`，含 `require.main` 直跑入口与计数输出，覆盖项目外 0600 配置持久化/脱敏、真实 stdio MCP 子进程与密钥隔离、真实 Streamable HTTP（JSON + SSE + `Mcp-Session-Id` + 拒重定向）、内置写手循环调用 + 坏服降级、`ipc/mcp.js` 全部 5 频道，以及 `load_skill` 按需加载、`screenshot` 视觉/纯文双分支、角色卡置系统提示词最前。

---

## 正式代码调用点（非 `test/`，按 K-JX ① 核对）

| 新模块 / 导出 | 正式代码调用文件 | 行号 |
|---|---|---|
| `workers/mcp-client.js`（`createMcpToolSession`、`resolveDefaultMcpConfigPath`）接入内置写手工具循环与 `finally` 回收 | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L49-L52) / [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1318-L1354) / [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1728-L1734) | L49–L52, L930–L932, L1318–L1354, L1728–L1734 |
| `createApiRoleSplitAdapter` 与 `createApiWriterExecutor` 透传 MCP 参数并回传 `mcpSummary` | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L2104-L2155) / [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L2285-L2295) | L2104–L2155, L2285–L2295 |
| `workers/index.js` 导出全套 MCP 客户端与会话接口（供写手/负责人/CLI 共用） | [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js#L34-L43) / [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js#L1545-L1553) | L34–L43, L1545–L1553 |
| `ipc/mcp.js` 导出 `register(ipcMain)` 契约（待线 C 在 `C2` 接入 `main.js`） | [`ipc/mcp.js`](file:///Users/a1/Desktop/my-agent/ipc/mcp.js#L58-L70) | L58–L70 |

---

## 真机公开 MCP 实测证据

在本机直接用 `workers/mcp-client.js` 连接官方公开 MCP 服务器 **`@modelcontextprotocol/server-filesystem`**（`npx -y @modelcontextprotocol/server-filesystem <tmpDir>`）：
- `testMcpServer` 实测握手成功：`serverInfo = {"name":"secure-filesystem-server","version":"2.4.1"}`，自动发现 **`16`** 个工具（`read_file`、`read_text_file`、`read_media_file`、`read_multiple_files`、`write_file` 等）。
- `createMcpToolSession` 实测调用 `mcp__official-fs__read_file` 读取临时目录测试文件成功，返回 `{"ok":true,"serverId":"official-fs","tool":"read_file","content":"Hello from official MCP filesystem!","untrustedExternalTool":true}`，结束自动回收子进程。

---

## 测试证据

1. **B1 专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/b1-mcp.js`）：
   - **`6 passed, 0 failed`**（含 14:30 新增 `load_skill` / `screenshot` / A1 角色卡占位验证；同轮复跑 `test/k-aw2-harness.js` 7/0、`test/k-aw-api-writer.js` 7/0）
2. **全量单元测试**（`env -u ELECTRON_RUN_AS_NODE npm test`）：
   - **`933 passed, 0 failed`**
3. **串行集成测试**（`env -u ELECTRON_RUN_AS_NODE npm run test:integration`）：
   - **`44 passed, 3 failed, 7 skipped`**（全部后端/worker/provider/R6–R11 用例全绿；3 条失败均为并行线 C 改造 `index.html` 导致的旧 R4-A 样式断言，与线 B 无关）。
