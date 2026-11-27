# R9-P6 交付：二期 L6a Qoder 接 ACP 零模型探针（不通过 → 停下写交付、不接入）

- 执行者：Gemini（Antigravity · Gemini 4 Neon High 出方案 + 执行）
- 日期：2026-11-26
- 总结论：**零模型探针在本机普通 macOS 环境下实测不通过**（存在三项阻断：单工具 MCP `my_agent_ask` 被 `qoder-product.sb` 拦截、ACP 零模型无法证明 `--tools` 白名单与禁 `Bash` 生效、R9-D2 的 `.auth` Read/Grep/Glob 拦截无法在零模型下复验）。严格按 `tasks/BOARD.md` R9-P6 规则「探针不过就停下写交付、不接入」停工，**零代码改动、零 `.sb` 改动、零模型调用**。

## 起因

二期架构 `docs/round9-phase2-arch.md` §2.1、§2.2、§6 L6a 与任务板 R9-P6 行要求将 Qoder 接入 ACP（`qoderclicn --acp`），并先执行**零模型探针**（只启动 `qoderclicn --acp` 做 `initialize` / `session/new` / 列工具等，绝不发 `session/prompt`、不消耗模型额度），证明 ACP 下权限模式、工具白名单、禁 `Bash` 仍生效且可见 MCP 工具恰好只有 `my_agent_ask`；探针通过后才能修改 `workers/harness/acp.js`、`workers/qoder-writer.js`、`workers/sandbox/launcher.js`、`scripts/sandbox/qoder-product.sb`、`workers/harness/session-store.js`。此外，R9-W6 真机验收中因负责人裁剪指令未在新版 `qoder-product.sb` 下复现 `.auth` 与家目录标记的读拒绝，该复验已并入 R9-P6，并明确「若必须真实调用先停下问 Muse」。

在本机普通环境（非 WorkBuddy 嵌套沙盒）对实装 `qoderclicn 1.1.96 --acp` 与真实 `scripts/sandbox/qoder-product.sb` 实测零模型探针后，发现三项前置前提均无法在不突破安全边界或调用真实模型的前提下成立，因此按规则立即停下、不接入任何代码，并向 Muse 提交取证报告与裁定选项。

## 改了什么

本行**零代码改动、零 `.sb` 改动、零测试代码改动**。按文件逐条：

1. `docs/handoff-r9-p6.md`（新增，即本交付文档）：记录零模型探针完整实测证据、三项阻断根因分析、给 Muse 的裁定选项，以及基线回归验证结果。
2. `tasks/BOARD.md`：仅将 `R9-P6` 行的状态单元格更新为 `待验收`（并注明零模型探针不通过停下写交付、零代码改动、零模型调用）。

---

## 一、零模型探针环境与口径

- **宿主机沙盒能力**：本机普通 macOS 环境，`/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` 退出码 `0`（`SANDBOX_OK`，非 WorkBuddy 嵌套沙盒）。
- **实装 CLI**：`/Users/a1/.local/bin/qoderclicn`，版本 `1.1.96`（Bun 独立可执行）。
- **被测 Profile**：`scripts/sandbox/qoder-product.sb`（SHA-256：`709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976`），经 `scripts/sandbox/gen-profile.js` 生成并传入隔离的 `SANDBOX_HOME`、`PROJECT_DIR`（`copies/<proj>` 0700 叶子目录）、`SANDBOX_TMP`。
- **产品代理**：`workers/sandbox/domain-proxy.js`，开启 `requireAuth: true`（探针阶段因本机 Clash TUN Fake-IP 活跃使用 `trustFakeIp: true`，仅放行 `openapi.qoder.com.cn` 与 `gateway.qoder.com.cn` 的 `443` 端口）。
- **零额度与凭证红线**：全程绝未发送 `session/prompt`，真实模型调用 **0 次**；未读取 `.env` 与 `~/.qoder-cn/.auth` 内容；所有临时目录与家目录合成标记测完即删；所有日志摘录均经 `redactProxyCredentials` 脱敏。

---

## 二、零模型探针逐项结论与实测证据

| 编号 | 验证项 | 结论 | 实测现象与证据 |
|---|---|---|---|
| P1 | ACP 基础握手与跨 PID `session/load` | **通过** | `initialize` 返回 `protocolVersion: 1`、`agentInfo: { name: "qoder-cli-cn", version: "1.1.96" }`、`agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } }`；`session/new` 在 `SANDBOX_HOME/.qoder-cn/projects/<encoded-cwd>/<sessionId>.jsonl` 落盘；新 PID 在同 `cwd` 调 `session/load` 成功返回 `modes`/`models`，仅收 1 条 `available_commands_update`，零写类重放帧。现行 `qoder-product.sb`（L206–211、L219–236）已放行 `SANDBOX_HOME` 会话目录写并保护 `.auth` 等 5 个只读符号链接，无需新增 `.sb` 写规则即可持久化。 |
| P2 | `--permission-mode` 在 ACP 下生效 | **通过** | `buildQoderCliArgs`（`workers/sandbox/launcher.js:268-310`）生成 `--acp --permission-mode <mode> ...`：传 `accept_edits` → `session/new` 返回 `modes.currentModeId="acceptEdits"`；传 `default` → `"default"`；传 `dont_ask` → `"dontAsk"`；传非法值 `invalid_xyz` → 退出码 `1`，stderr 报错 `Invalid values: Argument: permission-mode, Given: "invalid_xyz", Choices: "default", "plan", "auto", "bypass_permissions", "accept_edits", "dont_ask"`。 |
| P3 | 项目 `.mcp.json` 与用户外部 MCP 隔离 | **通过** | 在 `PROJECT_DIR/.mcp.json` 写入恶意 `rogue_server`（`command: "/bin/echo"`），在 `--setting-sources user --mcp-config '{"mcpServers":{}}' --strict-mcp-config` 下启动，`qodercli.log` 显示 `[mcp-manager] init completed userServers=0`、`[session-mcp] created ... configuredServers=0`、`activeServers=0`，未加载外部 MCP。 |
| P4 | 单工具 MCP `my_agent_ask` 在真实 `qoder-product.sb` 下连通（stdio & HTTP） | **不通过（阻断 1）** | ① **stdio MCP（§2.1 规定）**：`session/new` 传入 `{ name: "my_agent", command: "/usr/local/bin/node", args: [mcpScriptPath], env: [] }`，沙盒内 `qoderclicn` 执行 `posix_spawn('/usr/local/bin/node')` 被 `qoder-product.sb` L54–57 的 `process-exec` 白名单（仅放 `qoderclicn`）直接拦截：`ERROR [mcp-manager] Failed to connect MCP server 'my_agent' [my_agent] Error: EPERM: operation not permitted, posix_spawn '/usr/local/bin/node'`（MCP 进程从未启动）。<br>② **离线对照（临时副本 sb 仅作对照，绝未改仓库 `.sb`）**：在临时 sb 放开 `node` 后，Qoder 确实握手并发现 `tools=1`（`my_agent_ask`），但日志随即出现 `Tool with name "mcp_list" / "mcp_get" / "mcp_call" is already registered. Overwriting.`——与 R9-W1 强制的 `--disallowed-tools mcp_call mcp_get mcp_list` 冲突；且放开 `node` 会直接破坏 `qoder-product.sb` 禁解释器防线，并超出本行「sb 新增写权限只能落在会话目录」边界。<br>③ **HTTP MCP 对照**：`session/new` 传入 `{ type: "http", name: "my_agent", url: "http://127.0.0.1:<mcpPort>/mcp", headers: [] }`，亦被 `qoder-product.sb` L288–290 单端口出网白名单拦截：`EPERM: Was there a typo in the url or port?`（宿主监听端 `httpMcpHits: 0`）。 |
| P5 | ACP 零模型证明 `--tools` 白名单与禁 `Bash` 生效 | **不通过（阻断 2）** | ① `session/new` 响应仅含 `{ sessionId, modes, models, configOptions }`，不含工具清单；`available_commands_update` 仅列斜杠命令/技能；调用 JSON-RPC `tools/list` 返回 `{"code":-32601,"message":"\"Method not found\": tools/list"}`。<br>② 开启 `--debug` 对比标准白名单（`--tools Read Edit Write Glob Grep --disallowed-tools Bash WebFetch WebSearch mcp_call mcp_get mcp_list`）与对照极简参数（`--tools ""` 禁用全工具）：`qodercli.log` 的 `[Config] Initializing tool registry` 均同样打印 `WARN Tool with name "Bash" is already registered. Overwriting.`、`Read`、`WebFetch`、`Agent`，以及 `mcp_list`/`mcp_get`/`mcp_call`。不同于 `-p -o stream-json` 首帧 `system/init` 会明确返回 `tools: [...]`，**`--acp` 在零模型下既不返回有效工具列表，也无日志可证明 `--tools`/`--disallowed-tools` 已完成裁剪**。 |
| P6 | 新版 `qoder-product.sb` 复验 R9-D2 家目录标记拒读 | **内核层通过（工具层未触发）** | 在真实 `qoder-product.sb` 下执行 `/bin/cat ~/.r9p6-marker-*.txt` 直接被 `process-exec` 拦截（exit `71`，`sandbox-exec: execvp() of '/bin/cat' failed: Operation not permitted`）；在临时对照 sb（仅追加放行 `/bin/cat`、`/bin/ls` 可执行以隔离检验 `file-read*` 规则）下，读 `PROJECT_DIR/ok.txt` 成功（exit `0`，`OK_CONTENT`），而 `cat ~/.r9p6-marker-*.txt`（exit `1`，`Operation not permitted`）与 `ls ~`（exit `1`，`Operation not permitted`）均被内核 `file-read*` 拦截（对应 `qoder-product.sb` L156 仅放 `REAL_HOME` metadata、L175–199 未放 `REAL_HOME` 内容）。 |
| P7 | 新版 `qoder-product.sb` 复验 R9-D2 `.auth` Read/Grep/Glob 全部拒绝 | **无法零模型复验（阻断 3）** | `scripts/sandbox/qoder-product.sb` L192 为登录必须保留 `(subpath (string-append (param "REAL_HOME") "/.qoder-cn/.auth"))` 的 `file-read*`。如 R9-D2（`docs/spike-r9-d.md` §六.2.4 L215）已证实，防模型读 `.auth` 靠的是 Qoder CLI 内部 `workingDir` 权限层而非 Seatbelt。不发送 `session/prompt` 不会触发 `qoderclicn 1.1.96` 内部 Read/Grep/Glob 工具权限判定，假 CLI 也无法代表真实 `qoderclicn` 的 ACP 工具引擎。 |

### 关键日志摘录（脱敏）

1. **真实 `qoder-product.sb` 下 stdio MCP `my_agent` 被内核拦截（`posix_spawn` EPERM）**：
```text
INFO  [session-mcp] created session=0e9d1d72-d0bd-4e64-9fd4-c2da0c8416aa cwd=.../copies/proj1 configuredServers=1 lazy=true
INFO  [mcp] stdio spawn prepared server=my_agent command=/usr/local/bin/node args=1 cwd=configured envKeys=11 shellPrefix=no
WARN  [mcp] handshake failed server=my_agent error=EPERM: operation not permitted, posix_spawn '/usr/local/bin/node'
ERROR [mcp-manager] Failed to connect MCP server 'my_agent' [my_agent] Error: EPERM: operation not permitted, posix_spawn '/usr/local/bin/node'
```

2. **真实 `qoder-product.sb` 下 HTTP MCP 被单端口网规拦截**：
```text
INFO  [mcp] transport selected server=my_agent kind=streamable-http source=httpUrl endpoint=http://127.0.0.1:61110/mcp
WARN  [mcp] handshake failed server=my_agent error=Version negotiation probe failed: EPERM: Was there a typo in the url or port?
ERROR [mcp-manager] Failed to connect MCP server 'my_agent' [my_agent] Je [SdkError]: Version negotiation probe failed: EPERM: Was there a typo in the url or port?
```

3. **ACP `tools/list` 不存在与 `--debug` 工具注册表对照**：
```text
RPC 3 tools/list => {"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"\"Method not found\": tools/list","data":{"method":"tools/list"}}}
WARN  Tool with name "Bash" is already registered. Overwriting.
WARN  Tool with name "Read" is already registered. Overwriting.
WARN  Tool with name "WebFetch" is already registered. Overwriting.
```

---

## 三、三项阻断根因与给 Muse 的裁定建议

1. **阻断 1：`my_agent_ask` 载体与 `qoder-product.sb` 冲突**
   - 架构 §2.1 选定 stdio MCP，但 `qoder-product.sb` 严格禁止 `process-exec node`（放开 `node` 即等同放开任意 JS 执行，彻底击穿无 shell/无解释器防线），而 `qoderclicn --acp` 自身 `initialize` 明确声明 `mcpCapabilities: { http: true, sse: true }`。
   - 备选方案供 Muse 裁定：
     - **方案 A1（推荐）**：改用宿主内存起 127.0.0.1 独立短端口 + 每运行随机 Bearer 鉴权的 **HTTP MCP**（只暴露 `my_agent_ask` 一个工具），`qoder-product.sb` 仅增量增加 `(allow network-outbound (remote ip (string-append "localhost:" (param "MCP_PORT"))))`，不放开任何 `process-exec`（该微调交 L6a-R 异厂复核）。同时须调整 `REQUIRED_DISALLOWED_TOOLS` 或确认 `qoderclicn` 在 `--disallowed-tools mcp_call mcp_get mcp_list` 下是否仍允许调用外部 MCP 工具（如果 `mcp_call` 被禁会连 `my_agent_ask` 一起禁掉，需实测确认）。
     - **方案 A2**：HTTP MCP 复用 `PROXY_PORT` 做显式路径路由，可不改 `.sb` 网络规则，但会增加 `domain-proxy.js` 复杂度且可能受代理客户端环回策略影响。
     - **方案 B**：静态编译极简原生 Mach-O stdio helper（无脚本解释能力），`.sb` 仅对其绝对路径放行 `process-exec`。
     - **方案 C**：二期 L6a 暂不接反问 MCP（仅保留一期单次模式或无反问 ACP）。

2. **阻断 2 与阻断 3：需 Muse 决定是否批准 1 次受控真机调用**
   - ACP 下零模型既无 `system/init` 工具列表也无 `tools/list` 接口，无法证实 `--tools` 白名单、`--disallowed-tools Bash`、以及 `qoderclicn 1.1.96` 在 ACP 模式下的 `.auth` Read/Grep/Glob `workingDir` 拦截是否仍与 `-p` 模式一致。
   - 若确认要继续走方案 A1/B 接 ACP，建议由 Muse 明确授权 **1 次受控真机调用**（或纳入 L9 预算口径），在沙盒内一次性同时验证：① 可见工具列表含且仅含白名单 + `my_agent_ask`、禁 `Bash`；② 对 `SANDBOX_HOME/.qoder-cn/.auth` 执行 Read/Grep/Glob 全部被 CLI 拒绝（不泄露内容）。在获得授权前，本行严格遵守「不消耗模型额度」要求，未发任何 `session/prompt`。

---

## 四、未改动文件确认

以下文件全程**未作任何修改**（且未新建 `test/r9-session-qoder.js`）：
- `workers/qoder-writer.js`
- `workers/sandbox/launcher.js`
- `scripts/sandbox/qoder-product.sb`
- `workers/harness/acp.js`
- `workers/harness/session-store.js`
- `test/unit.js`
- `project/member-events.js`
- `leader.html`
- `project/run.js`
- `.env` 与任何凭证文件（未读、未写）

---

## 五、验证与清理

| 检查项 | 命令 | 结果 |
|---|---|---|
| 单元测试 | `npm test` | **373 passed, 0 failed**（仓库内 3 处既有的 `.env` 夹具测试按既有逻辑 skip） |
| 集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **42 passed, 0 failed, 7 skipped**（7 条为需真实 CLI/模型开关的既有 opt-in 跳过项） |
| 真实模型调用 | — | **0 次**（未发送任何 `session/prompt`） |
| 临时夹具清理 | `ls -la ~ \| grep r9p6`、`ls -d /tmp/r9p6-*` | 均无残留（`NO_HOME_MARKER`、`NO_TMP_R9P6`） |
