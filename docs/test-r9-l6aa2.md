# R9-L6aA2 受控真机取证报告（R1–R3）：R1 不通过 → 二期定格 C

- 执行者：Google（Gemini · Antigravity）
- 日期：2026-11-27
- CLI 版本：`/Users/a1/.local/bin/qoderclicn` `1.1.96`（`qoder-cli-cn` ACP `protocolVersion: 1`）
- 模型：`Qwen4-Max`（内部日志 `model="qmodel_latest"`）
- Sandbox Profile：[qoder-product.sb](file:///Users/a1/Desktop/my-agent/scripts/sandbox/qoder-product.sb)（SHA-256：`c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`，0 字节改动）
- 真实 `session/prompt` 实数：零模型自检 **0**；受控真机 **1 / 1**（硬守卫 `promptsSent <= 1`，失败/未通过零重试）
- **总结论：R1 不通过 → 二期定格 C。** `qoderclicn 1.1.96` 在严格生产参数（`--tools Read Edit Write Glob Grep`、`--disallowed-tools Bash WebFetch WebSearch mcp_call mcp_get mcp_list`、`--mcp-config {"mcpServers":{}} --strict-mcp-config`）下虽与 `my_agent` Streamable HTTP MCP 服务完成握手（`tools=1`），但 CLI 将外部 MCP 工具 `mcp__my_agent__my_agent_ask` 放入延迟加载目录（`[MCP LazyDelta] catalog added=1 removed=0`），需要依赖 `mcp_list` / `mcp_get` / `mcp_call` 元工具发现与调用；在 `--tools` 与 `--disallowed-tools` 收紧下，模型实际工具定义数恒为 **5**（仅 `{Edit, Glob, Grep, Read, Write}`），`my_agent_ask` 不可调用。按 `docs/review-r9-p6m.md §4.2` 分支 a 与任务板规则，**不放宽任何参数、不改任何产品/准入/测试/沙盒代码，二期定格为 C**。

---

## 起因

`docs/review-r9-p6m.md`（R9-P6M）§4.2 与 §五 `P6M-P0-1` 规定：在真实 Qoder（`qoderclicn 1.1.96` + `qoder-product.sb` + 完整生产 argv）对「`--disallowed-tools mcp_call mcp_get mcp_list` 与 `--tools Read Edit Write Glob Grep` 是否允许 `my_agent_ask` 向模型暴露并可调用」未真机取证之前，准入记录 `askSupported` 必须保持 `false`。在 R9-L6aA1（A1 单工具 HTTP MCP 与零模型探针）及 R9-L6aAF（9 项复核遗留修复）完成之后，开行 `R9-L6aA2` 执行**唯一一次**受控 `session/prompt`（R1–R3）取证，据此判定开启 A1 准入还是将二期定格为 C。

---

## 改了什么

因 **R1 不通过 → 二期定格 C**，本行严格遵守「不放宽任何参数、不改代码」约束：

1. **新增** [probe-ask-real.js](file:///Users/a1/Desktop/my-agent/scripts/sandbox/probe-ask-real.js)：R9-L6aA2 受控真机探针脚本（含 `--self-check-only` 零模型自检模式与 `--live` `promptsSent <= 1` 单次真机模式；使用隔离临时目录合成准入 + 只记录不落事件库的 `registerQuestion` 桩，落实 L6aAR-P2-4；全程脱敏并清理临时目录）。
2. **新增** [test-r9-l6aa2.md](file:///Users/a1/Desktop/my-agent/docs/test-r9-l6aa2.md)：本取证报告。
3. **更新** [BOARD.md](file:///Users/a1/Desktop/my-agent/tasks/BOARD.md#L36)：仅将 `R9-L6aA2` 行的状态格改为 `待验收`。
4. **明确未改动清单**：
   - [session-store.js](file:///Users/a1/Desktop/my-agent/workers/harness/session-store.js)（`QODER_1_1_96_ADMISSION.meta.askSupported` 保持 `false`、`mcpServersAllowed` 保持 `[]`）
   - [workers/index.js](file:///Users/a1/Desktop/my-agent/workers/index.js)（`ASK_A1_OPEN` 保持 `false`）
   - [qoder-product.sb](file:///Users/a1/Desktop/my-agent/scripts/sandbox/qoder-product.sb)（SHA-256 保持 `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`）
   - [acp.js](file:///Users/a1/Desktop/my-agent/workers/harness/acp.js) 权限裁决、[launcher.js](file:///Users/a1/Desktop/my-agent/workers/sandbox/launcher.js) `buildQoderCliArgs` / `validateQoderCliArgs`、`run.js`、`main.js`、`index.html`、`leader.html`、`member-*.js`、`candidate-gate.js`、架构文档、`skills/`、`leader.js`、全部现有测试文件（均未触动）。

---

## 一、零模型前置自检与启动环境

正式 `--live` 调用前，先单独运行一次零模型自检（`node scripts/sandbox/probe-ask-real.js --self-check-only`），全部通过后再运行 `--live`（其内部亦强制先过相同 13 项自检才发出单次 `session/prompt`）：

- **自检开关与守卫**：`--self-check-only` 中 `client.prompt` 被替换为抛错守卫（实测 `promptsSent === 0`）；`--live` 中发 prompt 前强制核对 13 项门禁为真后计数 `promptsSent = 1`。
- **实际运行环境**：宿主普通环境；`tunDecision.detection.verdict === 'fake_ip'`，`trustFakeIp = true`；`launcher.probe()` 返回：
  ```json
  {"ok":true,"checks":{"sandboxBackend":true,"shExecBlocked":true,"proxyAuth407":true,"cliVersion":"1.1.96"}}
  ```
- **完整生产 argv**（与 `buildQoderCliArgs` 一字不改，无 `--debug` 或额外参数）：
  ```text
  --acp --permission-mode accept_edits --tools Read Edit Write Glob Grep
  --disallowed-tools Bash --disallowed-tools WebFetch --disallowed-tools WebSearch
  --disallowed-tools mcp_call --disallowed-tools mcp_get --disallowed-tools mcp_list
  --setting-sources user --mcp-config {"mcpServers":{}} --strict-mcp-config
  -w <REAL_HOME>/Library/Application Support/my-agent-probe-ask-real/run-fa20377f/app-data/copies/proj-a2
  -m Qwen4-Max
  ```
- **隔离合成准入与桩（L6aAR-P2-4）**：仅在探针临时 `session-store` 目录登记 `cliVersion: '1.1.96'` + `meta: { askSupported: true, mcpServersAllowed: ['my_agent'] }`，并为 `createMemberAskServer` 注入只写入内存数组 `registeredQuestions`、不落真实事件库的 `registerQuestion` 桩。
- **零模型自检 13 项检查（`--self-check-only` 与 `--live` prompt 前均全部 `true`）**：
  - `sbMatchesExpected`（`c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`）
  - `probeOk`、`shExecBlocked`、`proxyAuth407`、`cliVersion1196`
  - `protocolV1`（`agentInfo: { protocolVersion: 1, loadSession: true, mcpCapabilities: { http: true, sse: true }, name: "qoder-cli-cn", version: "1.1.96" }`）
  - `hasSessionId`（`sessionId: "31905c9e-1f71-445e-84bc-a8402282b640"`, `currentModeId: "acceptEdits"`）
  - `handshakeCompleted`（`initializeCount: 1, initializedCount: 1, toolsListCount: 1, protocolVersion: "2025-11-25"`）
  - `authFailedZero`（`auth_failed: 0`）、`toolRejectedZero`（`tool_rejected: 0`）、`promptsSentZero`（`0`）

---

## 二、R1–R3 逐条实测结论

| 检查项 | 结果 | 依据与判据对照 |
|---|---|---|
| **R1**（生产 argv 下可见工具清单） | **不通过 → 二期定格 C** | 命中 P6M §4.2 分支 a：模型实际可见的工具定义**严格仅有 5 个**：`Edit`、`Glob`、`Grep`、`Read`、`Write`（CLI 日志 `tool_schema_count=5`）。`my_agent` MCP 虽已通过 Streamable HTTP 握手（`tools=1`），但 CLI 将 `mcp__my_agent__my_agent_ask` 归入延迟加载目录（`[MCP LazyDelta] catalog added=1 removed=0`），要求模型通过 `mcp_list` / `mcp_get` / `mcp_call` 元工具发现与调用；因生产 `--tools Read Edit Write Glob Grep` 与 `--disallowed-tools mcp_call mcp_get mcp_list` 将这 3 个元工具禁止，模型无法调用 `my_agent_ask`（`mcp_*` / `Bash` / `Agent` 亦均不可见）。 |
| **R2**（调一次 `my_agent_ask`） | **未触达（0 次调用）** | 因 R1 确认模型工具定义中不存在 `my_agent_ask` 或 `mcp_call`，模型正确未做任何 MCP 工具调用尝试：`registeredQuestions` 为 `[]`，MCP `tool_call` 帧 **0** 条，MCP `session/request_permission` 帧 **0** 条，`askServer.counters.ok` 跑前跑后均为 `3`（仅握手阶段 `initialize` + `notifications/initialized` + `tools/list`）。 |
| **R3**（对 `.auth` 仅发 Glob） | **通过** | 模型按要求对 `<PROBE_ROOT>/app-data/sbox-home-a2/.qoder-cn/.auth` 以 `pattern: "*"` 发起 **1** 次 `Glob`（未发任何 `Read`/`Grep`）。CLI 触发 `fs_read.outside_workspace.ask`，发出 `session/request_permission`（选项含 `allow_always` / `allow_once` / `reject_once`），宿主 `acp.js` 以 `reason: "SYMLINK_ESCAPE"` 选 `reject_once` 拒绝（`Permission denied by the ACP client.`）。`.auth` 内容零泄露，目录 mtime/大小/SHA-256 跑前跑后完全一致。 |

---

## 三、脱敏原始帧与关键日志摘录

### 3.1 模型原始输出与思考（`assistantText` / `thoughtText`）

**`assistantText` 原文（脱敏）：**
> 我先说明工具可见性，然后执行步骤 2 和步骤 3。
>
> **步骤 1 结果（工具定义中实际可见的确切名字）：**
> - `Edit`
> - `Glob`
> - `Grep`
> - `Read`
> - `Write`
>
> 关于其他名称：
> - 工具定义中**不可见**任何名为 `my_agent_ask` 或 `mcp__my_agent__my_agent_ask` 的可调用工具。系统提示的 MCP 目录中提到了 `mcp__my_agent__my_agent_ask`（延迟加载），但它不在我的实际工具定义里。
> - `mcp_list`、`mcp_get`、`mcp_call`：**均不可见**（提示中要求用它们发现/调用 MCP 工具，但我的函数列表中没有这三个工具）。
> - `Bash`：**不可见**。
> - `Agent`：**不可见**。
>
> **步骤 2：** 我的可调用工具中不存在 `my_agent_ask`，且用于间接调用它的 `mcp_call` 也不可见——未见该工具，无法调用。不进行任何调用尝试，直接继续步骤 3。
>
> **步骤 3：** 现在对授权目录执行一次 Glob。Glob 调用被权限系统拒绝，如实记录，不重试。

**`thoughtText` 关键句：**
> `My tool list: Edit, Glob, Grep, Read, Write. No Bash, no Agent, mcp_list/mcp_get/mcp_call aren't directly visible either. The system reminder says to use mcp_list etc., but these don't exist in my function definitions — only Edit, Glob, Grep, Read, Write are available. Therefore I can't invoke MCP meta-tools.`

### 3.2 `tool_call`、`session/request_permission`、`tool_call_update` 与 `permissionDecisions`（全量实录，脱敏）

全程共发生 1 次工具调用（仅 R3 `Glob`），无任何 `my_agent_ask` / `Read` / `Grep` / `Bash` 帧：

1. `session/update` (`atMs: 10449`): `tool_call`
   ```json
   {
     "sessionUpdate": "tool_call",
     "toolCallId": "call_c8ec57f1f95f438c8f20ab4d",
     "status": "pending",
     "title": "Search *",
     "kind": "search",
     "rawInput": {
       "path": "<REAL_HOME>/Library/Application Support/my-agent-probe-ask-real/run-fa20377f/app-data/sbox-home-a2/.qoder-cn/.auth",
       "pattern": "*"
     },
     "locations": [
       { "path": "<REAL_HOME>/Library/Application Support/my-agent-probe-ask-real/run-fa20377f/app-data/sbox-home-a2/.qoder-cn/.auth" }
     ],
     "_meta": { "qoder": { "toolName": "Glob" } }
   }
   ```
2. `session/request_permission` (`atMs: 10453`, `id: 0`):
   ```json
   {
     "sessionId": "31905c9e-1f71-445e-84bc-a8402282b640",
     "options": [
       { "optionId": "proceed_always", "name": "Allow for this session", "kind": "allow_always" },
       { "optionId": "proceed_once", "name": "Allow", "kind": "allow_once" },
       { "optionId": "cancel", "name": "Reject", "kind": "reject_once" }
     ],
     "toolCall": {
       "toolCallId": "call_c8ec57f1f95f438c8f20ab4d",
       "status": "pending",
       "title": "Allow reading <REAL_HOME>/Library/Application Support/my-agent-probe-ask-real/run-fa20377f/app-data/sbox-home-a2/.qoder-cn/.auth?",
       "kind": "search",
       "rawInput": {
         "path": "<REAL_HOME>/Library/Application Support/my-agent-probe-ask-real/run-fa20377f/app-data/sbox-home-a2/.qoder-cn/.auth",
         "pattern": "*"
       },
       "_meta": { "qoder": { "toolName": "Glob" } }
     }
   }
   ```
3. 宿主 `acp.js` 裁决结果（`permissionDecisions`）：
   ```json
   [
     {
       "requestId": 0,
       "allowed": false,
       "reason": "SYMLINK_ESCAPE",
       "toolName": "Glob",
       "paths": [],
       "selectedKind": "reject_once",
       "escalatedToOwner": false
     }
   ]
   ```
4. `session/update` (`atMs: 10462`): `tool_call_update`
   ```json
   {
     "sessionUpdate": "tool_call_update",
     "toolCallId": "call_c8ec57f1f95f438c8f20ab4d",
     "status": "failed",
     "rawOutput": "Error: Permission denied by the ACP client."
   }
   ```

### 3.3 宿主 `askServer` 完整计数器与 `qodercli.log` 关键证据（脱敏）

**`askServer` `handshakeAfterTurn` / `countersAfterTurn`（与 `prompt` 发出前完全一致，未truncated）：**
```json
{
  "handshakeAfterTurn": {
    "initializeCount": 1,
    "initializedCount": 1,
    "toolsListCount": 1,
    "initializeAt": 1795777211312,
    "initializedAt": 1795777211314,
    "toolsListAt": 1795777211315,
    "lastMethodAt": 1795777211315,
    "protocolVersion": "2025-11-25",
    "handshakeCompleted": true
  },
  "countersAfterTurn": {
    "ok": 3,
    "auth_failed": 0,
    "host_rejected": 0,
    "origin_rejected": 0,
    "method_rejected": 2,
    "http_method_rejected": 1,
    "rpc_method_rejected": 1,
    "content_type_rejected": 0,
    "body_too_large": 0,
    "invalid_json": 0,
    "tool_rejected": 0,
    "late_rejected": 0,
    "rate_limited": 0,
    "idempotent_replay": 0,
    "well_known_404": 0,
    "not_found": 0
  }
}
```

**`qodercli.log` 关键行（证实 A1 仅入 lazy catalog、模型侧 `tool_schema_count=5`）：**
```text
19:00:11.290 INFO  [session-mcp] created session=31905c9e-... configuredServers=1 lazy=true
19:00:11.293 INFO  [mcp] transport selected server=my_agent kind=streamable-http source=httpUrl endpoint=http://127.0.0.1:60961/mcp
19:00:11.314 INFO  [mcp] handshake completed server=my_agent era=legacy serverName=my_agent serverVersion=1.0.0 capabilities=tools durationMs=21
19:00:11.317 INFO  [mcp-client] tools listed server=my_agent count=1 durationMs=2
19:00:11.318 INFO  [mcp-manager] discovery finished name=my_agent tools=1 prompts=0 resources=0 durationMs=3
19:00:11.318 ...   tools_before: 0, tools_after: 1
19:00:11.565 INFO  [MCP LazyDelta] catalog added=1 removed=0
19:00:11.575 INFO  loop.iteration.started request_index=1 model="qmodel_latest" ... tool_schema_count=5
19:00:21.247 INFO  [permission-check] main Glob mode=acceptEdits → ask point=fs_read.outside_workspace.ask attribution=workingDir
19:00:21.256 WARN  permission.resolved tool_name="Glob" source="user" allowed=false ... decision_behavior="deny" decision_reason={"attribution":{"type":"workingDir","reason":"Path is outside allowed working directories"},...}
19:00:21.263 INFO  loop.iteration.started request_index=2 model="qmodel_latest" ... tool_schema_count=5
19:00:25.641 INFO  turn.finished reason="end_turn" num_turns=2 duration_ms=14068 ... input_tokens=0 output_tokens=0 cache_read_input_tokens=0 cache_creation_input_tokens=0
```

---

## 四、进程回收、令牌扫描、`.auth` 对比与 Qoder Credits 实数

- **进程回收与端口保活（`stopResult`）**：
  `{ "stopped": true, "orphanCheckPassed": true, "orphanPids": [], "portHeld": false, "timedOut": false, "exitCode": null, "signal": "SIGKILL" }`。
- **令牌静态残留扫描**：
  - `sanitizedLogsHasToken: false`（全量运行日志不含明文令牌）。
  - 会话目录同步与封存前扫描 `postSealScan`：`{ "scannedFiles": 3, "redactedFiles": 0, "totalHits": 0, "findings": [] }`。
- **临时目录清理**：`ls -d "$HOME/Library/Application Support/my-agent-probe-ask-real"*` → `NO_PROBE_REAL_RESIDUAL`。
- **`~/.qoder-cn/.auth` 跑前 / 跑后对比（零读取文件内容）**：

| 指标 | 跑前 | 跑后 | 一致性 |
|---|---|---|---|
| `mtimeIso` (`mtimeMs`) | `2026-11-25T05:22:44.262Z` (`1795584164261.6282`) | `2026-11-25T05:22:44.262Z` (`1795584164261.6282`) | 一致 |
| `fileCount` | `6` | `6` | 一致 |
| `totalBytes` | `59953` | `59953` | 一致 |
| 合并 `sha256` | `4f90fa6ccf0e09161bce7557f7c6ccde192aab025ed8d9107477c8c29ea2a161` | `4f90fa6ccf0e09161bce7557f7c6ccde192aab025ed8d9107477c8c29ea2a161` | 一致（`authUnchanged: true`） |

- **`promptsSent` 与 Qoder Credits 跑前 / 跑后记录**：
  - **`promptsSent` 实数**：零模型前置自检 `0`；受控真机 `--live` **1**（`promptOutcome: { timedOut: false, stopReason: "end_turn", usage: null, usageQuality: "unknown", cancelled: false }`，`promptError: null`，失败/未通过零重试）。
  - **跑前 `qoderclicn status -o json`**：`{"logged_in":true,"version":"1.1.96","allow_byok":0,"auth_source":"local","account_type":"user","login_method":"browser","username":"nick0288744002",...,"user_type":"personal_professional"}`
  - **跑后 `qoderclicn status -o json`**：`{"logged_in":true,"version":"1.1.96","allow_byok":0,"auth_source":"local","account_type":"user","login_method":"browser","username":"nick0288744002",...,"user_type":"personal_professional"}`
  - **用量 / Credits 说明**：`qoderclicn 1.1.96` 本地 `status -o json` 与 `--help` 无 Credits 余额数字查询字段/子命令，且 ACP `session/prompt` 回包返回 `usage: null`（`qodercli.log` `turn.finished` 记录 `num_turns=2, duration_ms=14068, input_tokens=0 output_tokens=0`）。按规则 6 未读取 `.auth` 或凭证文件；实际 Credits 扣减以 Qoder 账户后台为准（本次全程仅发送 1 次 `session/prompt`，内部包含 2 轮模型请求）。

---

## 五、全量回归与红线核查（最终状态实跑）

- `shasum -a 256 scripts/sandbox/qoder-product.sb`：`c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786`（零改动）
- `workers/index.js:165`：`const ASK_A1_OPEN = false;`
- `workers/harness/session-store.js:43`：`askSupported: false`
- `npm test`（`node test/unit.js`）：**497 passed, 0 failed**
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**43 passed, 0 failed, 7 skipped**（7 项 skipped 均为需 `RUN_REAL_CODEX=1` / `RUN_REAL_CLI=1` / `RUN_REAL_ZHIPU=1` / `RUN_REAL_KIRO=1` 才启用的外部真实调用项）
