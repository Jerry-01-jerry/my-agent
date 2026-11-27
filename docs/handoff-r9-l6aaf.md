# R9-L6aAF 交付说明（修 R9-L6aAR 遗留 ①–⑨）

## 起因

[review-r9-l6aar.md](file:///Users/a1/Desktop/my-agent/docs/review-r9-l6aar.md) 在 §四、§七 指出 R9-L6aA1 验收后仍存在 9 项 P2/P3 遗留与表述偏差（对应任务板 `R9-L6aAF` 的 ①–⑨）：
1. **P2-1**：`qoder-writer.js` 存在 `handshakeMode === 'lazy'` 豁免分支，可能在未确认 MCP 握手面时继续后续流程；
2. **P2-2**：`test/r9-ask-server.js` 的 `C4` 尚无假子进程在握手期触发错令牌 / 非白名单工具后被 `qoder-writer.js` 门禁阻断且 `promptsSent === 0` 的实跑覆盖与变异检验；
3. **P2-3**：生产 `launcher.prepare` 仍接受裸 `mcpPort` 且 `scripts/sandbox/probe-ask.js` Z3 通过 `generateQoderProfile({ mcpPort })` 传入，绕开 `askServer` 实例来源绑定；
4. **P3-2**：`project/member-ask-server.js` 中 `to` 字段描述为可省，但 schema `required` 与校验逻辑仍要求必填非空；
5. **P3-3**：`qoder-writer.js` 调用 `redactProxyCredentials` 时未显式传入本次 MCP 令牌名单，无 `Bearer ` 前缀的裸令牌存在漏脱敏风险；
6. **P3-5**：`createMemberAskServer` 端口冲突重试分支缺少可注入的 `listenOnce` 钩子及确定性单测；
7. **P3-6**：`C4` 先前未先断言读取到 `qodercli.log` 且包含 `[REDACTED_MCP_TOKEN]`，且 `launcher.js` 通用 `Bearer` 正则先于 MCP 令牌标记脱敏导致标记被覆盖；
8. **P3-7**：`createAcpClient` 与 `assertMcpSurface` 默认 `allowStdioMcp` / `allowStdio` 仍为 `true`，不符合 fail-closed 默认收紧原则；
9. **P3-9**：需如实更正 L6aA1 交付中关于 Z3 叠加 profile、Z 探针不经过 `qoder-writer.js` 门禁、`tool_rejected` 与 `rpc_method_rejected` 边界以及 Z6 完整计数器的表述。

本次修复全程按「先红后绿」执行，未改动 `scripts/sandbox/qoder-product.sb`（保持零字节改动，SHA-256 为 `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`），未放宽 `--tools` / `--disallowed-tools`，`ASK_A1_OPEN` 保持 `false`、`askSupported` 保持 `false`，`acp.js` 对 `my_agent_ask` 权限请求仍拒绝，真实 LLM 调用次数 `0`（`promptsSent === 0`）。

---

## 改了什么

### 允许文件变更清单

- [workers/qoder-writer.js](file:///Users/a1/Desktop/my-agent/workers/qoder-writer.js)
- [workers/sandbox/launcher.js](file:///Users/a1/Desktop/my-agent/workers/sandbox/launcher.js)
- [project/member-ask-server.js](file:///Users/a1/Desktop/my-agent/project/member-ask-server.js)
- [workers/harness/acp.js](file:///Users/a1/Desktop/my-agent/workers/harness/acp.js)
- [scripts/sandbox/probe-ask.js](file:///Users/a1/Desktop/my-agent/scripts/sandbox/probe-ask.js)
- [test/r9-ask-server.js](file:///Users/a1/Desktop/my-agent/test/r9-ask-server.js)
- [test/r9-session.js](file:///Users/a1/Desktop/my-agent/test/r9-session.js)（仅在第 961 行 `R9P3-20` 显式传入 `{ allowStdioMcp: true }`）

### 逐项明细（根因 → 修法 → 回归测试名）

#### ① P2-1：移除 `handshakeMode: 'lazy'` 分支，非 `'eager'` 一律异常收尾且不发 prompt
- **根因**：`workers/qoder-writer.js` 原本对 `handshakeMode === 'lazy'` 放行，未在 `session/new` 握手阶段拦截异常分支。
- **修法**：在 [qoder-writer.js](file:///Users/a1/Desktop/my-agent/workers/qoder-writer.js) 删除 `'lazy'` 豁免，仅 `handshakeMode === 'eager'` 可继续；任何非 `'eager'`（含 `'lazy'` 与未知值）均直接走 `finalizeAbnormalExit`（失败码 `UNSUPPORTED_HANDSHAKE_MODE`），绝不调用 `session/prompt`。
- **回归测试名**：`R9L6AAF-1`（`P2-1：handshakeMode 为 lazy 或未知值时直接走异常收尾，绝不发 prompt`）。

#### ② P2-2：C4 假子进程握手失败双用例 + 门禁变异检验实跑证据
- **根因**：仅测到「缺握手 / 超时」不足以证明 `qoder-writer.js` 握手后 `auth_failed > 0`（`MCP_TOKEN_MISMATCH`）与 `tool_rejected > 0`（`MCP_SURFACE_VIOLATION`）两条门禁生效并阻止发 prompt。
- **修法**：在 [test/r9-ask-server.js](file:///Users/a1/Desktop/my-agent/test/r9-ask-server.js) 新增两段假子进程用例：
  - `R9L6AAF-2a`：假 CLI 在 `initialize/session/new` 握手期使用错误令牌请求宿主 ask 服务，断言 `qoder-writer.js` 以 `MCP_TOKEN_MISMATCH` 终止且 `promptsSent === 0`；
  - `R9L6AAF-2b`：假 CLI 在握手期调用非白名单工具名（`tools/call`），断言 `qoder-writer.js` 以 `MCP_SURFACE_VIOLATION` 终止且 `promptsSent === 0`。
- **回归测试名**：`R9L6AAF-2a`、`R9L6AAF-2b`。
- **删除门禁变红实跑记录（均已还原）**：
  1. **Mutation A（旁路 `ctrs.auth_failed > 0` 门禁）**：在 `workers/qoder-writer.js` 临时将 `ctrs.auth_failed > 0` 改为 `false && ctrs.auth_failed > 0`，运行 `node test/r9-ask-server.js`：
     - 结果：**14 passed, 1 failed**（`FAIL R9L6AAF-2a`，`AssertionError: true !== false` at `test/r9-ask-server.js:1185:14`）；随后还原。
  2. **Mutation B（旁路 `ctrs.tool_rejected > 0` 门禁）**：在 `workers/qoder-writer.js` 临时将 `ctrs.tool_rejected > 0` 改为 `false && ctrs.tool_rejected > 0`，运行 `node test/r9-ask-server.js`：
     - 结果：**14 passed, 1 failed**（`FAIL R9L6AAF-2b`，`AssertionError: true !== false` at `test/r9-ask-server.js:1265:14`）；随后还原。

#### ③ P2-3：生产 `launcher.prepare` 禁用裸 `mcpPort`，只认 `askServer`，同步改造 Z3
- **根因**：`launcher.prepare` 此前兼容直接传入 `spec.mcpPort`，与 `askServer` 实例绑定脱节；`probe-ask.js` Z3 也走 `generateQoderProfile({ mcpPort })` 拼接轮廓。
- **修法**：
  1. [launcher.js](file:///Users/a1/Desktop/my-agent/workers/sandbox/launcher.js) 的 `prepare` 拒绝任何传入裸 `mcpPort` 的调用（抛出 `BARE_MCP_PORT_FORBIDDEN`），只从 `spec.askServer` 读取监听端口；
  2. [probe-ask.js](file:///Users/a1/Desktop/my-agent/scripts/sandbox/probe-ask.js) Z3 移除 `generateQoderProfile({ mcpPort })` 直接调用，改为通过 `z3Launcher.prepare({ ..., askServer: z3Ask })` 生成基础配置后，再为临时探针路径 `qoder-${z3Handle.handleId}.sb` 追加 `NODE_BIN` 临时只读/执行叠加规则（详见 ⑨）。
- **回归测试名**：`R9L6AAF-3`（`P2-3：launcher.prepare 传裸 mcpPort 不传 askServer → BARE_MCP_PORT_FORBIDDEN 且无含 MCP_PORT 的 .sb 落盘`）。

#### ④ P3-2：`my_agent_ask` 的 `to` 字段改为可选（默认空串）
- **根因**：工具描述允许省略 `to`，但 `MY_AGENT_ASK_TOOL_SCHEMA.inputSchema.required` 与 `validateQuestionArguments` 均强校验非空 `to`。
- **修法**：在 [project/member-ask-server.js](file:///Users/a1/Desktop/my-agent/project/member-ask-server.js) 将 `required` 收敛为 `['reason', 'question']`，校验函数对缺失或 `undefined` 的 `to` 默认归一化为空串 `''`，保持描述与 schema/校验一致。
- **回归测试名**：`R9L6AA1-U4`（新增省略 `to` 默认空串的覆盖）。

#### ⑤ P3-3：`qoder-writer.js` 全量传入 `mcpTokens`，裸令牌与 Bearer 令牌均脱敏
- **根因**：`qoder-writer.js` 各失败路径调用 `redactProxyCredentials` 时未传本次会话的 MCP 令牌；若子进程 stderr/error 中出现无 `Bearer ` 前缀的裸令牌（或编码变体），原正则无法识别；`acp.js` 的 `error.data` 也仅依赖通用脱敏而未做裸令牌替换。
- **修法**：
  1. [qoder-writer.js](file:///Users/a1/Desktop/my-agent/workers/qoder-writer.js) 在 `runSandboxedAcpWriteAndFreeze` 内维护 `activeMcpTokens()`，为 6 处 `redactProxyCredentials` 调用均传入 `{ mcpTokens: activeMcpTokens() }`；
  2. [launcher.js](file:///Users/a1/Desktop/my-agent/workers/sandbox/launcher.js) 更新 `redactProxyCredentials`、`readSandboxLogsSanitized` 与 `readSanitizedLogs`，在通用凭据正则之前优先按精确 `mcpTokens`（含原文、URL 编码、Base64 形式）替换为 `[REDACTED_MCP_TOKEN]`；
  3. [acp.js](file:///Users/a1/Desktop/my-agent/workers/harness/acp.js) 记录 `mcpTokens` 并通过 `redactTokenValue` 对 `error.message` 与 `error.data` 中的 `Bearer` 及裸 MCP 令牌执行脱敏。
- **回归测试名**：`R9L6AAF-4`（`P3-3：无 Bearer 前缀的裸 MCP 令牌在 qoder-writer detail 与 acp error.data 中均被脱敏`）。

#### ⑥ P3-5：`createMemberAskServer` 支持 `listenOnce` 注入并覆盖代理/低端口重试
- **根因**：`createMemberAskServer` 先前直接绑定 `server.listen`，无法在单测中确定性复现「随机端口恰与 `proxyPort` 或保留低端口撞号时的关闭重试与耗尽报错」分支。
- **修法**：在 [project/member-ask-server.js](file:///Users/a1/Desktop/my-agent/project/member-ask-server.js) 为 `createMemberAskServer` 增加可选 `listenOnce` 依赖注入（默认仍使用原生监听逻辑）。
- **回归测试名**：`R9L6AAF-5`（`P3-5：askServer listen 命中 proxyPort 或低端口时关闭并重试；全部冲突抛 ASK_SERVER_PORT_COLLISION`）。

#### ⑦ P3-6：`C4` 先断言读到 `qodercli.log` 且含 `[REDACTED_MCP_TOKEN]` 再断言无裸令牌
- **根因**：原 `C4` 只检查日志不含原始令牌，未先确认 `sanitizedLogs.files` 非空且确实读到 `qodercli.log` 并替换出 `[REDACTED_MCP_TOKEN]`；同时 `launcher.js` 原本 `Authorization: Bearer ...` 正则排在 `mcpTokens` 替换之前，导致实际输出为通用 `Bearer [REDACTED]` 而非 `[REDACTED_MCP_TOKEN]`。
- **修法**：调整 [launcher.js](file:///Users/a1/Desktop/my-agent/workers/sandbox/launcher.js) 脱敏先后顺序（先精确替换 `mcpTokens` 为 `[REDACTED_MCP_TOKEN]`），并在 [test/r9-ask-server.js](file:///Users/a1/Desktop/my-agent/test/r9-ask-server.js) `R9L6AA1-C4` 先断言 `sanitizedLogs.files` 非空、存在 `qodercli.log` 且包含 `[REDACTED_MCP_TOKEN]`，再断言不含原始令牌。
- **回归测试名**：`R9L6AA1-C4`（`qoder-writer.js 启动前门禁：未准入/握手缺失/令牌不符绝不发 prompt；准入后完整脱敏`）。

#### ⑧ P3-7：`createAcpClient` / `assertMcpSurface` 默认拒绝 stdio MCP
- **根因**：`assertMcpSurface` 的 `allowStdio` 与 `createAcpClient` 的 `allowStdioMcp` 原默认值为 `true`，只有调用方显式传 `false` 才拦截 stdio MCP。
- **修法**：在 [acp.js](file:///Users/a1/Desktop/my-agent/workers/harness/acp.js) 将 `assertMcpSurface` 默认改为 `allowStdio = false`、`createAcpClient` 默认改为 `allowStdioMcp = false`；仅保留旧遗留 stdio 用例 [test/r9-session.js](file:///Users/a1/Desktop/my-agent/test/r9-session.js) 第 961 行（`R9P3-20`）显式传入 `{ allowStdioMcp: true }`。
- **回归测试名**：`R9L6AAF-6`、`R9P3-20`。

#### ⑨ P3-9：更正表述误差并补齐 Z6 完整计数器
1. **关于 Z3 沙箱轮廓**：`scripts/sandbox/probe-ask.js` 的 Z3 使用的是 `z3Launcher.prepare({ ..., askServer: z3Ask })` 为该次探针生成的临时轮廓 `qoder-${z3Handle.handleId}.sb`，在其上临时叠加 `NODE_BIN` 可读/可执行规则，以运行 `node` mock HTTP 客户端探针；生产静态轮廓 `scripts/sandbox/qoder-product.sb` 保持零改动（SHA-256 仍为 `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`）。
2. **关于 Z 探针与 `qoder-writer.js` 门禁的关系**：Z1–Z10 是直接使用 `createAcpClient` + `createMemberAskServer` + `launcher` 运行的零 LLM 实机/进程探针，它们**不经过** `workers/qoder-writer.js` 的 `runSandboxedAcpWriteAndFreeze` 门禁层（`qoder-writer.js` 启动前/握手后门禁由 `R9L6AA1-C4` 与 `R9L6AAF-2a` / `R9L6AAF-2b` 通过假子进程端到端验证，并附 Mutation A/B 实跑）。
3. **关于 `tool_rejected` 与 `rpc_method_rejected` 计数口径**：在 `project/member-ask-server.js` 中，`tool_rejected` 仅在收到 `tools/call` 且工具名不是 `my_agent_ask` 时递增（此时 `qoder-writer.js` 门禁判定为 `MCP_SURFACE_VIOLATION`）；而调用 `prompts/list` 等非白名单 JSON-RPC 方法时，返回 `-32601` 且计数记入 `rpc_method_rejected`（同时总 `method_rejected` 包含 `http_method_rejected` 与 `rpc_method_rejected`），并非 `tool_rejected`。
4. **Z6 完整未截断计数器**（来自最新 `node scripts/sandbox/probe-ask.js` 实跑输出）：
   ```json
   {
     "counters": {
       "ok": 0,
       "auth_failed": 1,
       "host_rejected": 0,
       "origin_rejected": 0,
       "method_rejected": 0,
       "http_method_rejected": 0,
       "rpc_method_rejected": 0,
       "content_type_rejected": 0,
       "body_too_large": 0,
       "invalid_json": 0,
       "tool_rejected": 0,
       "late_rejected": 0,
       "rate_limited": 0,
       "idempotent_replay": 0,
       "well_known_404": 0,
       "not_found": 0
     },
     "handshakeCompleted": false,
     "unauthStatus": 401,
     "hasWwwAuth": false,
     "hostGateReason": "MCP_TOKEN_MISMATCH",
     "promptsSent": 0
   }
   ```

---

## 验证记录

1. **先红后绿基线**
   - 改测试前（仅落新增/收紧用例 `R9L6AA1-U1/U4/C4` 与 `R9L6AAF-1..6`），运行 `node test/r9-ask-server.js`：**7 passed, 8 failed**（均按预期在未修复前变红）。
   - 修复实现后复跑：`r9-ask-server` **15 passed, 0 failed**；`r9-session` **20 passed, 0 failed**；`r9-session-qoder` **19 passed, 0 failed**；`r9-launcher` **9 passed, 0 failed**。
2. **P2-2 门禁变异实跑**
   - 旁路 `ctrs.auth_failed > 0` → `node test/r9-ask-server.js`：**14 passed, 1 failed**（`FAIL R9L6AAF-2a`），已还原。
   - 旁路 `ctrs.tool_rejected > 0` → `node test/r9-ask-server.js`：**14 passed, 1 failed**（`FAIL R9L6AAF-2b`），已还原。
3. **零 LLM 探针与静态红线核验（全部还原并完成最终修改后实跑）**
   - `shasum -a 256 scripts/sandbox/qoder-product.sb`：`c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`（与基线一字未改）。
   - `workers/index.js`：`const ASK_A1_OPEN = false;`；`workers/harness/session-store.js`：`askSupported: false`。
   - `node scripts/sandbox/probe-ask.js`：`10/10 passed, promptsSent=0`（Z1–Z10 全过，Z4 `matchesBaselineWithoutRule: true`）。
4. **全量单测与集成测试（最终修改后实跑）**
   - `npm test`（`node test/unit.js`）：**497 passed, 0 failed**。
   - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**43 passed, 0 failed, 7 skipped**（7 项 skipped 均为需 `RUN_REAL_CODEX=1` / `RUN_REAL_CLI=1` / `RUN_REAL_ZHIPU=1` / `RUN_REAL_KIRO=1` 才启用的外部真实调用项）。
   - `~/Library/Application Support/my-agent-probe-ask*` 残留检查：`NO_PROBE_RESIDUAL`（无残留）。
