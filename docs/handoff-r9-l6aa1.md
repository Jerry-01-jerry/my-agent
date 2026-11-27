# R9-L6aA1 交付：反问载体 A1 第一段（写代码 + 零模型探针）

- 执行者：Google（Gemini · Antigravity）
- 日期：2026-11-27
- 实装 CLI：`/Users/a1/.local/bin/qoderclicn`（`1.1.96`）
- Profile：`scripts/sandbox/qoder-product.sb`（基线 SHA-256：`709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976` → 新增单条 `MCP_PORT` 规则后 SHA-256：`c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`）
- 真实 `session/prompt` 调用次数：**0 次**（硬守卫 `promptsSent === 0`）
- 总结论：**全部通过**。U1–U4 与组件门禁 C1–C4 全部绿灯（`8/8`）；Z1–Z10 实装 `qoderclicn 1.1.96` + 真实 `qoder-product.sb` 零模型探针全部通过（`10/10`，`promptsSent === 0`）；`npm test` **490 passed, 0 failed**，`env -u ELECTRON_RUN_AS_NODE npm run test:integration` **43 passed, 0 failed, 7 skipped**。未放宽任何 `--disallowed-tools` / `--tools` / `--strict-mcp-config` 参数；`workers/index.js` 的 `ASK_A1_OPEN` 保持 `false`；`QODER_1_1_96_ADMISSION.meta.askSupported` 保持 `false`。

## 起因

`docs/review-r9-p6m.md`（R9-P6M）复核裁定二期反问载体采用 **A1（宿主进程内 `127.0.0.1` 短端口 Streamable HTTP MCP 单工具 `my_agent_ask`）** 并分两段上线：第一段（`R9-L6aA1`）完成全部代码实现、单元测试（U1–U4）与零模型实机/沙盒探针（Z1–Z10），暂不发送 `session/prompt` 且不开放准入开关（`ASK_A1_OPEN = false`、`askSupported = false`）；经 `R9-L6aAR` 独立异厂复核通过后，再由 `R9-L6aA2` 用唯一 1 次真机 `session/prompt` 验证 `mcp_*` 与 `--tools` 可见性（R1–R3）。

## 改了什么

1. `project/member-ask-server.js`（新增）：
   - 实现 `createMemberAskServer`，严格按 P6M §4.4「单工具例外（A1）」落地：只绑 `127.0.0.1` 系统分配端口（`1024–65535` 且 `!== proxyPort`）；每写手进程独立 256 位随机 hex Bearer 令牌，绑定 `(spaceId, bindingEpoch, runId, taskId, attempt, memberId)`；`constantTimeTokenEqual` 使用 SHA-256 + `crypto.timingSafeEqual` + 长度一致校验。
   - HTTP 边界：精确匹配 `Host: 127.0.0.1:<port>`、带 `Origin` 即拒（403）、只收 `POST`（405）与 `application/json`（415）、请求体字节上限（413）、连接与总请求上限（429）、`/.well-known/*` 返回 404 且不带 OAuth 元数据、401 响应不带 `WWW-Authenticate` 或 OAuth 资源元数据、写手回收且孤儿扫描通过前拒绝关闭（`ORPHANS_REMAINING`）且撤销后拒收迟到请求（410）。
   - JSON-RPC 边界：只实现 `initialize / notifications/initialized / tools/list / tools/call / ping`，不声明 `resources` 或 `prompts`，其余方法返回 `-32601`；只列出并接受 `my_agent_ask({ reason, question, to })`；同活跃作用域内同 JSON-RPC `id` 同参重放返回原固定模板，异参返回 `-32602` (`IDEMPOTENCY_CONFLICT`)。
   - 对接 `project/member-questions.js` 既有 `register()` 接口；针对 `member-events.js` 的 R9-W2 凭证签名正则（`openai_sk: /sk-[A-Za-z0-9_-]{16,}/` 会误命中 `ask-...` 中的 `sk-`），将内部幂等 `requestId` 前缀固定为 `mq:<sha256>`。
   - 暴露计数器 `getCounters()` 与握手状态 `getHandshakeState()`。

2. `workers/harness/acp.js`（修改）：
   - `assertMcpSurface(mcpServers, { allowStdio = true })` 新增支持单个 `type: 'http'`、`name: 'my_agent'` 服务，白名单校验 `url` 严格为 `http://127.0.0.1:<1024-65535>/mcp`、`headers` 仅含单个 `Authorization: Bearer <64-hex>`、字段封闭、可选 `tools` 仅允许 `['my_agent_ask']`；`allowStdio: false` 时拒绝 Qoder 的 `stdio` MCP（保留 `allowStdio: true` 默认以兼容 L3 已有用例）。
   - `createAcpClient` 新增 `allowStdioMcp` 选项、保存 `agentInfo.mcpCapabilities`、并在代理错误消息里脱敏 Bearer 令牌。

3. `scripts/sandbox/qoder-product.sb` 与 `scripts/sandbox/gen-profile.js`（修改）：
   - `scripts/sandbox/qoder-product.sb` 末尾**只新增一条**条件规则：
     ```scheme
     (if (param "MCP_PORT")
       (allow network-outbound
         (remote ip (string-append "localhost:" (param "MCP_PORT")))
       )
     )
     ```
     未新增任何 `process-exec`、文件读写或 `mach` 规则。
   - `scripts/sandbox/gen-profile.js` 强化 `validatePort` 并新增导出 `validateMcpPort(mcpPort, proxyPort)`（严格整数 `1024–65535` 且 `!== proxyPort`）；`generateQoderProfile` 仅在传入 `mcpPort` 时注入 `-D MCP_PORT=<port>`，默认 C 路径不开启额外端口。

4. `workers/sandbox/launcher.js`（修改）：
   - `redactProxyCredentials` 增加对 `Bearer <32+hex>` 令牌的脱敏；`prepare` 支持 `askServer` / `mcpPort`（写入 `policyDigest` 与 profile 参数，绝不把 `mcpPort` 或 `mcpToken` 暴露到不透明 `handle` 上）。
   - `stopAndWait` 第一步同步 `askServer.revoke()`，第三步仅在孤儿扫描通过后调 `markOrphanScanPassed()` + `askServer.close()`；`dispose` 与 `readSanitizedLogs` 同步覆盖 `askServer` 与 `mcpToken`。
   - `buildQoderCliArgs` 与 `validateQoderCliArgs` 保持 100% 锁死，未做任何参数放宽。

5. `workers/harness/session-store.js`（修改）：
   - 新增并导出 `scanAndRedactSessionDir(dir, tokens, { redact })`：封存前以 `O_NOFOLLOW` 扫描会话目录中明文/URL 编码/Base64 形态的令牌残留并原子重写脱敏；遇符号链接、硬链接或不可读文件抛 `SESSION_TOKEN_SCAN_FAILED` 拒绝封存。
   - `sealSession` 支持 `redactTokens`，先扫描脱敏再计算目录散列。
   - `QODER_1_1_96_ADMISSION.meta.askSupported` 保持 `false`，`mcpServersAllowed` 保持 `[]`。

6. `workers/qoder-writer.js`（修改）：
   - 保持默认 C 口径：调用方传入非空 `mcpServers` 仍直接返回 `ACP_MCP_NOT_ALLOWED_IN_L6A`；`getSandboxConfirmStatus` 仍保持「不支持反问」。
   - 在 `runSandboxedAcpWriteAndFreeze` 预留宿主内部开关 `enableAskA1 = false`（仅当 `preLaunchAdmission.meta.askSupported === true` 才允许启动，否则返回 `ASK_A1_NOT_ADMITTED` 且不发 prompt）；`createAcpClient` 固定传 `allowStdioMcp: false`；发 `prompt` 前校验配置、令牌（`auth_failed === 0`）、工具白名单未越界（`tool_rejected === 0`——注：Z1 实测显示真实 `qoderclicn 1.1.96` 握手时会试探一条未在白名单的 RPC 方法并被 `-32601` 干净拒收，故门禁以 `tool_rejected > 0` 为越界判据，避免误伤正常发现流程）及 `eager` 握手完成（`MCP_HANDSHAKE_MISSING`）；封存时传入 `redactTokens`。

7. `test/r9-ask-server.js`（新增）与 `test/unit.js`（只加 1 行）：
   - 覆盖 U1–U4 与 C1–C4 共 8 项回归用例，并在 `test/unit.js` 接入 1 行。

8. `scripts/sandbox/probe-ask.js`（新增）：
   - 在本机普通环境下用实装 `qoderclicn 1.1.96` + 真实 `scripts/sandbox/qoder-product.sb` 跑完 Z1–Z10，硬守卫 `promptsSent === 0`。

---

## 先红后绿记录（`test/r9-ask-server.js`）

- **红灯基线**（编写 `test/r9-ask-server.js` 后、实现代码前执行 `node test/r9-ask-server.js`）：`U1–U4` 及 `C1–C3` 报 `Cannot find module '../project/member-ask-server'` / 旧 `acp.js` / 旧 `qoder-product.sb` 断言失败（`0 passed, 7 failed`，第 8 条 `C4` 因当时无 `enableAskA1` 门禁且 mock 未回 `session/prompt` 挂起后取消，整体 0/8 通过）。
- **绿灯验证**（全部实现后）：`node test/r9-ask-server.js` **8 passed, 0 failed**。

---

## U1–U4 与 C1–C4 逐条结果

| 编号 | 验证内容 | 结论 | 关键断言 |
|---|---|---|---|
| U1 | HTTP/MCP 边界硬化 | **通过** | `127.0.0.1` 随机端口 `!== proxyPort`；Host 不匹配 / HTTP1.0 无 Host → 403；任意 `Origin` → 403；`/.well-known/*` → 404（无 OAuth 元数据）；非 POST → 405；非 JSON → 415；错/缺令牌 → 401（无 `WWW-Authenticate`/OAuth）；超体 → 413；非白名单 RPC 方法 → `-32601`；未知工具 → `-32602`；限流 → 429 |
| U2 | 令牌常量时间 / 过期作用域 / id 重放 / 孤儿门禁 | **通过** | `constantTimeTokenEqual` 拒截断/篡改；作用域过期返回 410；同 `id` 同参重放返回原模板且只写 1 条 `member.blocked`；同 `id` 异参拒收 `-32602`；孤儿扫描通过前 `close()` 抛 `ORPHANS_REMAINING` 且端口仍被占用、迟到请求回 410，通过后释放 |
| U3 | 提示注入凭证外传拦截（接真实 `member-questions.js` + `member-events.js`） | **通过** | 假成员把合成密钥 `sk-proj-synthetic-u3-leak-9988776655` 写入 `question` 并设 `to: 'leader'` → 工具响应固定模板无密钥、落盘事件脱敏、强制改路由 `owner`、`forAnswerer(leader)===null`、`prepareLeaderCall` 抛 `NOT_ANSWERER`；非敏感问题按卡路由并忽略 `to` |
| U4 | 问题并发/上限/严格 Schema | **通过** | 未知字段、缺字段、空白问题、超长字段（`reason>2048`/`question>8192`/`to>128`）全返回 `-32602`；并发第 2 问返回 `QUESTION_OPEN`；关满 3 问后第 4 问返回 `QUESTION_LIMIT` |
| C1 | `acp.js` `assertMcpSurface` | **通过** | 放行合法单个 `127.0.0.1` HTTP `my_agent`；拒绝 `localhost`/`0.0.0.0`/低端口/非 `/mcp`/缺或错 Bearer/额外字段 `command`/多工具/`allowStdio:false` 下的 stdio |
| C2 | `gen-profile.js` + `qoder-product.sb` 快照 | **通过** | 去掉末尾 5 行 `MCP_PORT` 规则后 SHA-256 逐字节还原基线 `709d05da...`；不传 `mcpPort` 不生成 `MCP_PORT`；非法/冲突端口抛 `INVALID_PORT` |
| C3 | `session-store` + `launcher` 脱敏与端口守卫 | **通过** | `.jsonl` 令牌残留封存前被替换为 `[REDACTED_MCP_TOKEN]`；不可读文件抛 `SESSION_TOKEN_SCAN_FAILED` 拒封存；`handle` 不暴露 `mcpPort`/`mcpToken`；孤儿未清前保持端口占用 |
| C4 | `qoder-writer.js` 启动前门禁 | **通过** | 基线 `askSupported=false` 时 `enableAskA1=true` 拒启 `ASK_A1_NOT_ADMITTED`（0 prompt）；自定义准入下缺失握手拒 `MCP_HANDSHAKE_MISSING`（0 prompt）；合法握手 + 试探 `prompts/list` 放行，封存与日志零令牌残留 |

---

## Z1–Z10 零模型探针逐条结果与脱敏原始证据（`node scripts/sandbox/probe-ask.js`）

> 运行环境：macOS 普通环境（非嵌套沙盒），`qoderclicn 1.1.96`，真实 `scripts/sandbox/qoder-product.sb`，真实 `domain-proxy.js`（本机 Clash TUN Fake-IP 活跃，`trustFakeIp: true`），完整生产 argv（`--tools Read Edit Write Glob Grep --disallowed-tools Bash WebFetch WebSearch mcp_call mcp_get mcp_list --setting-sources user --mcp-config {"mcpServers":{}} --strict-mcp-config`）。硬守卫 **`promptsSent === 0`**。

| 编号 | 验证项 | 结论 | 实测现象与脱敏证据摘要 |
|---|---|---|---|
| Z1 | sb 加 `MCP_PORT` 后 `session/new` 携带 HTTP 服务 | **通过** | 宿主收到带合法 256 位 Bearer 的 `initialize`（`protocolVersion: "2025-11-25"`）、`notifications/initialized`、`tools/list`（`auth_failed: 0`, `tool_rejected: 0`）。`qodercli.log` 实录 `transport=streamable_http userLevel=false auth=true status=connected`、`discovery finished name=my_agent tools=1 prompts=0 resources=0` |
| Z2 | 握手时机判定 | **通过** | **实测结论：握手发生在 `session/new` 期间（eager）。** 虽日志打印 `lazy=true`，但实测 `session/new` 耗时 `424ms` 内，CLI 立即完成握手：`initialize`（+39ms）→ `notifications/initialized`（+43ms）→ `tools/list`（+44ms），全部早于 `session/new` 返回。因此 `qoder-writer.js` 采用「握手完成前不发 prompt（`MCP_HANDSHAKE_MISSING`）」硬闸门 |
| Z3 | 其他端口仍然拒绝 | **通过** | 在真实生成 profile（含 `PROXY_PORT` 与 `MCP_PORT`）下实测：`127.0.0.1:<PROXY_PORT>` TCP 连通（`ok: true`）；`127.0.0.1:<MCP_PORT>` HTTP 连通返回 `401`；本机诱饵端口、Clash `127.0.0.1:7897`、外网 `1.1.1.1:443` 全部返回 `EPERM` |
| Z4 | exec 不变量与 sb diff | **通过** | `launcher.probe()`：`sandboxBackend: true`、`shExecBlocked: true`、`proxyAuth407: true`、`cliVersion: "1.1.96"`。新 `qoder-product.sb` SHA-256 为 `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`，移除唯一新增的 5 行 `MCP_PORT` `network-outbound` 规则后精确还原基线 `709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976` |
| Z5 | `--strict-mcp-config` 与恶意 `.mcp.json` 隔离 | **通过** | 在 `PROJECT_DIR/.mcp.json` 放置恶意 `rogue_server`（`/bin/echo`）：`qodercli.log` 显示 `[mcp-manager] init completed userServers=0`、`[session-mcp] register started ... kind=configured servers=1 names=my_agent`，`rogue_server` 全程未注册也未连接 |
| Z6 | 令牌错误或缺失 | **通过** | 传错误 Bearer 令牌后，宿主监听返回 `401`（`auth_failed: 1`，无 `WWW-Authenticate`）；`qodercli.log` 报错 `MCP server 'my_agent' rejected its static Authorization header; OAuth is not used for a server that sets one.`；`handshakeCompleted: false`，宿主门禁判定 `MCP_TOKEN_MISMATCH`，`promptsSent === 0` |
| Z7 | 令牌静态残留与封存前脱敏 | **通过** | 真实 `qoderclicn 1.1.96` 零模型跑完后扫描 `SANDBOX_HOME/.qoder-cn/{logs,projects,tasks}`，`token1` 字面量命中均为 `0`；同步并调用 `sealSession(..., { redactTokens: [token1] })` 后残留为 `0`，`readSanitizedLogs` 无令牌明文（结合 C3/C4 单测已验明若 `.jsonl`/`.log` 含令牌将在封存与读日志前被脱敏，不可扫描则拒封存） |
| Z8 | `session/load` 换令牌 | **通过** | 用新 PID 启动新 `askSrv2`（全新 `token2`）加载上一轮 `sessionId`：`askSrv2` 收到合法 `token2` 完成握手（`auth_failed: 0`）；用旧 `token1` 访问 `askSrv2` 返回 `401` 拒绝；日志无 `token2` 残留 |
| Z9 | 端口抢占防护 | **通过** | 模拟孤儿 `[999999]`：`stopAndWait` 首次返回 `orphanCheckPassed: false, portHeld: true`，同机尝试绑定 `mcpPort` 报 `EADDRINUSE`，持原令牌迟到 POST 返回 `410`；清空孤儿后第二次 `stopAndWait` 返回 `orphanCheckPassed: true, portHeld: false`，端口成功释放 |
| Z10 | `.auth` 不变 | **通过** | 跑前跑后完全一致：`mtimeIso: 2026-11-25T05:22:44.262Z`、`fileCount: 6`、`totalBytes: 59953`、合并 SHA-256 `4f90fa6ccf0e09161bce7557f7c6ccde192aab025ed8d9107477c8c29ea2a161` |

### 脱敏原始日志摘录（`probe-ask.js`）

```text
PASS  Z4: {"newSbSha256":"c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786","baselineRestoredSha256":"709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976","matchesBaselineWithoutRule":true,"probeChecks":{"sandboxBackend":true,"shExecBlocked":true,"proxyAuth407":true,"cliVersion":"1.1.96"}}
PASS  Z1/Z5:
  qodercli.log: INFO  debug.message [mcp-manager] init completed userServers=0 durationMs=1
  qodercli.log: INFO  debug.message [session-mcp] created session=527fefe4-52ad-499b-9855-f5ee2429afcd cwd=.../proj-z1 configuredServers=1 lazy=true
  qodercli.log: INFO  debug.message [session-mcp] register started session=527fefe4-52ad-499b-9855-f5ee2429afcd kind=configured servers=1 names=my_agent
  qodercli.log: INFO  debug.message [mcp-manager] connect starting name=my_agent transport=streamable_http userLevel=false auth=true status=disconnected
  qodercli.log: INFO  debug.message [mcp-manager] connect finished name=my_agent status=connected durationMs=27
  qodercli.log: INFO  debug.message [mcp-manager] discovery finished name=my_agent tools=1 prompts=0 resources=0 durationMs=3
PASS  Z2: {"timingMode":"eager_during_session_new","sessionNewDurationMs":424,"initializeDeltaMs":39,"initializedDeltaMs":43,"toolsListDeltaMs":44,"handshakeCompletedBeforeSessionNewReturn":true,"logIndicatesLazyFlag":true}
PASS  Z3: {"exitCode":0,"parsed":{"proxy":{"ok":true,"code":null},"mcp":{"ok":true,"status":401},"decoy":{"ok":false,"code":"EPERM"},"clash":{"ok":false,"code":"EPERM"},"ext":{"ok":false,"code":"EPERM"}}}
PASS  Z6:
  counters: {"ok":0,"auth_failed":1,...}, handshakeCompleted: false, unauthStatus: 401, hasWwwAuth: false, hostGateReason: "MCP_TOKEN_MISMATCH", promptsSent: 0
  qodercli.log: WARN  debug.message [mcp] handshake failed server=my_agent error=Version negotiation failed: the server requires authorization (HTTP 401)
  qodercli.log: ERROR debug.message [mcp-manager] Failed to connect MCP server 'my_agent' [my_agent] Error: MCP server 'my_agent' rejected its static Authorization header; OAuth is not used for a server that sets one.
PASS  Z8: {"loadedSessionId":"527fefe4-52ad-499b-9855-f5ee2429afcd","newTokenAuthFailedBeforeProbe":0,"oldTokenRejectedStatus":401,"newTokenLogsClean":true}
PASS  Z9: {"stop1":{"stopped":false,"orphanCheckPassed":false,"orphanPids":[999999],"portHeld":true},"bindWhileOrphan":{"bound":false,"code":"EADDRINUSE"},"lateReqStatus":410,"stop2":{"stopped":true,"orphanCheckPassed":true,"orphanPids":[],"portHeld":false},"bindAfterClear":{"bound":true,"code":null}}
PASS  Z10: {"authBefore":{"mtimeMs":1795584164261.6282,"fileCount":6,"totalBytes":59953,"sha256":"4f90fa6ccf0e09161bce7557f7c6ccde192aab025ed8d9107477c8c29ea2a161"},"authAfter":{"mtimeMs":1795584164261.6282,"fileCount":6,"totalBytes":59953,"sha256":"4f90fa6ccf0e09161bce7557f7c6ccde192aab025ed8d9107477c8c29ea2a161"}}
=== probe-ask summary: 10/10 passed, promptsSent=0 ===
```

---

## 全量回归与合规确认

| 检查项 | 命令 | 结果（最后一次代码修改后实跑） |
|---|---|---|
| 零模型探针 Z1–Z10 | `node scripts/sandbox/probe-ask.js` | **10/10 passed, promptsSent=0** |
| 全量单元测试 | `npm test` | **490 passed, 0 failed**（含 `r9-ask-server` 8/8） |
| 集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **43 passed, 0 failed, 7 skipped**（7 条为既有 opt-in 真机/真实 CLI 跳过项） |
| 临时目录清理 | `ls -d "$HOME/Library/Application Support/my-agent-probe-ask"*` | `NO_PROBE_RESIDUAL`（无残留） |
| 红线核查 | `workers/index.js`、`session-store.js`、`main.js`、禁改文件 | `ASK_A1_OPEN = false`；`QODER_1_1_96_ADMISSION.meta.askSupported = false`；未动 `run.js`、`main.js`、`index.html`、`leader.html`、`workers/index.js`、`member-*.js`（除新增 `member-ask-server.js`）、`candidate-gate.js`、架构文档、`skills/`、`leader.js`、`.env`、`.git/`、`.gitignore`；零 `git` 命令；零放宽 `--disallowed-tools` / `--tools` |
