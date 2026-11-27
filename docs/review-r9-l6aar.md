# R9-L6aAR 复核：A1 单工具例外的异厂只读复核

- 复核人：WorkBuddy · GLM-5.4（智谱）。被复核的 R9-L6aA1 写手是 Gemini（Antigravity），异厂成立。
- 日期：2026-11-27
- 方式：**只读**。只跑了任务板允许的两条：`node test/r9-ask-server.js`、`node test/r9-session-qoder.js`。另用 `shasum` 实算了 sb 的 SHA-256（只读）。没有改代码，没有联网，没有读 `.env` 或任何凭证文件，没有运行任何 git 命令。`scripts/sandbox/probe-ask.js`（真实 CLI 探针）不在允许范围内，**没有跑**。
- 一句话结论：**通过。** P0 ×0、P1 ×0、P2 ×4、P3 ×10。sb 确实只多一条网络规则，`mcp_*` 与 `--tools` 没有被放宽，令牌不进事件和 IPC；U1–U4 与 C1–C4 不是假绿。四条 P2 都是休眠代码或 A2 之前要补的测试，不影响第一段验收，但建议在 A2 真机调用之前处理（见第七节）。

## 起因

`docs/review-r9-p6m.md`（R9-P6M）裁定二期反问载体用 A1：宿主进程内的 `127.0.0.1` 短端口 Streamable HTTP MCP 单工具 `my_agent_ask`。§2.1 单工具例外要求「此例外须单独做异厂复核」（P6M-P1-7），本行就是这次复核。

R9-L6aA1（Gemini）已交付第一段：`project/member-ask-server.js`、`acp.js`、`qoder-product.sb`、`gen-profile.js`、`launcher.js`、`session-store.js`、`qoder-writer.js`、`test/r9-ask-server.js`、`scripts/sandbox/probe-ask.js`，自报 U1–U4 + C1–C4 共 8/8、Z1–Z10 共 10/10（`promptsSent = 0`）。复核通过后 R9-L6aA2 才做唯一一次真机 `session/prompt`。

Muse 开行时另查两项：`qoder-writer` 的 `tool_rejected` 门禁口径；握手时 CLI 试探 `prompts/list` 被放行是否安全。见第三节。

## 改了什么

1. `docs/review-r9-l6aar.md`：新增，即本文。
2. `tasks/BOARD.md`：只把 R9-L6aAR 行的状态格改为 `待验收`，其他格不动。

本行**没有改任何代码、`.sb` 或测试**。

---

## 一、哪些是实跑，哪些是推演

| 方式 | 内容 |
|---|---|
| 实跑 | `node test/r9-ask-server.js` → **8 passed, 0 failed**；`node test/r9-session-qoder.js` → **19 passed, 0 failed** |
| 实算 | `shasum -a 256 scripts/sandbox/qoder-product.sb` = `c84c99ed…786`；去掉末 5 行后 = `709d05da…976`，与 P6M 记录的基线逐字节一致；文件末尾是单个 `\n`，无 CRLF |
| 只读核对 | 第二节全部条目（逐行读代码）+ 各文件 mtime |
| **推演，未实跑** | Z1–Z10（真实 CLI 探针）：只看了 `probe-ask.js` 的代码和交付摘录，没有复现 |
| 推演，未实跑 | `test/r9-member-ui.js:937-941`（preload / renderer 不含端口令牌）是 L8 的用例，本行不许跑 |
| 无法验证 | `test/unit.js`「只加一行」：不许跑 git，只能确认现在只有第 1051 行一处引用 `r9-ask-server` |

禁改文件的 mtime 都早于 L6aA1 的改动时间（18:14–18:20）：`run.js` 17:59、`main.js` / `index.html` / `leader.html` 17:38、`workers/index.js` 13:31、`member-events.js` 11-26、`member-questions.js` 13:20、`member-dispatch.js` 13:31、`member-views.js` 17:59、`candidate-gate.js` 13:19、架构文档 12:33、`leader.js` 16:09、`skills/leader/SKILL.md` 13:33、`test/r9-session-qoder.js` 12:37。与交付的「未动」清单一致。

## 二、逐条核对（对照 P6M §4.4 与 §五）

### P6M-P0-1　`mcp_*` 和 `--tools` 不得放宽 — 成立

- `workers/sandbox/launcher.js:64-79`：`ALLOWED_WRITER_TOOLS` 仍是 `Read Edit Write Glob Grep`；`REQUIRED_DISALLOWED_TOOLS` 仍含 `Bash WebFetch WebSearch mcp_call mcp_get mcp_list`。
- `launcher.js:294-299` 生成参数、`:345-412` `validateQoderCliArgs` 的校验逻辑，L6aA1 没有改动的痕迹，`--mcp-config {"mcpServers":{}} --strict-mcp-config` 原样在。
- `workers/index.js:165` `ASK_A1_OPEN = false`；`workers/harness/session-store.js:43-44` 准入记录 `askSupported: false`、`mcpServersAllowed: []`。
- 生产路径没有任何调用方传 `enableAskA1` 或 `askOptions`（全仓 grep 只命中 `test/r9-ask-server.js`）。A1 在生产里是休眠的。

### P6M-P0-2　A1 服务四项安全基线 — 成立

| 基线 | 位置 | 结论 |
|---|---|---|
| 只绑 127.0.0.1、系统分配、不等于代理端口 | `project/member-ask-server.js:611` `listen(0, '127.0.0.1')`；`:627` 端口不在 1024–65535 或等于 `proxyPort` 就重试，最多 6 次 | 成立 |
| 256 位令牌、常量时间比较、绑定作用域 | `:240` `randomBytes(32)`；`:64-74` SHA-256 后 `timingSafeEqual` 并比长度；`:76-104` 校验 `(spaceId, bindingEpoch, runId, taskId, attempt, memberId)` | 成立。绑定是「令牌只在持该作用域的服务实例里生成」这种构造性的绑定，请求本身不带作用域，对单写手进程够用 |
| Host 精确、带 Origin 即拒、只收 POST + JSON、请求体上限 | `:413-460` | 成立。校验顺序是 Host → Origin → 路径 → 方法 → Content-Type → 令牌 → 作用域 → 读请求体，**没有令牌的请求不会让服务读请求体** |
| 监听活到孤儿扫描通过 | `:646-663` `close()`；`launcher.js:1517-1519` 第一步 `revoke()`，`:1535-1540` 扫描通过后才关 | 成立，C3 和 Z9 都对得上 |

另外核对的两项：`/:well-known/` 以外的路径返回 404，`/.well-known/*` 返回 404 且不带 OAuth 元数据；401 不带 `WWW-Authenticate`。RPC 只放行五个方法（`:18-24`），`initialize` 只声明 `tools` 能力（`:526-528`）。

### P6M-P0-3　sb 只多一条 `network-outbound` — 成立（实算）

- 新增的是 `qoder-product.sb:291-295` 一条带条件的规则 `(if (param "MCP_PORT") (allow network-outbound (remote ip (string-append "localhost:" (param "MCP_PORT")))))`。
- 去掉这 5 行后散列等于基线，所以前面 290 行一个字节都没变：没有新增 `process-exec`、文件读写或 mach 规则，解释器没有放行。
- `gen-profile.js:459-466` `validateMcpPort`：整数、1024–65535、不等于 `PROXY_PORT`；`:504-506`、`:525-527` 只在传了 `mcpPort` 时才加 `-D MCP_PORT=`。C2 的「不传就不生成」属实。

### 令牌能否进事件 / IPC / 日志 — 不能进事件和 IPC；日志有兜底

- **事件**：服务交给 `member-questions.js` 的只有 `scope / writer / requestId / payload`（`member-ask-server.js:366-371`），令牌不经过。U3 用真实的事件库验证了落盘内容。
- **IPC / renderer**：令牌只在宿主进程内存里，经 `session/new` 的 stdin JSON 下发（`acp.js:872`），不在 argv 和环境变量里。`main.js:597` 的 `FORBIDDEN_INPUT_KEYS` 已含 `mcpPort` / `mcpToken` / `mcpServers`（L8 加的）；`launcher.js:1321-1331` 的 `handle` 不含端口和令牌，C3 有断言。
- **日志**：`launcher.js:573` 新增通用脱敏 `Bearer <32+hex>`；`acp.js:71-73` 代理错误消息脱敏；`launcher.js:1596-1602` `readSanitizedLogs` 把令牌加进脱敏名单；`session-store.js:188-297` 封存前扫明文、URL 编码、Base64 三种形态，遇到符号链接、硬链接或不可读文件抛 `SESSION_TOKEN_SCAN_FAILED` 拒绝封存。
- 残留面见 P3-3 和 P3-4。

### 其余 P6M 条目

| 条目 | 结论 |
|---|---|
| P1-2 ① `assertMcpSurface` 增加 http 变体并对 Qoder 拒 stdio | 成立。`acp.js:86-141`：字段封闭、`url` 必须严格等于 `http://127.0.0.1:<1024-65535>/mcp`、只许一个 `Authorization: Bearer <64 hex>`、`tools` 只许 `['my_agent_ask']`；`qoder-writer.js:1976` 固定传 `allowStdioMcp: false` |
| P1-2 ② 为 ask 工具返回 `allow_once` | **本段没做，也不该做**。`acp.js:576-581` 仍把一切 MCP 工具的权限请求判为 `TOOL_NOT_ALLOWED`。P6M 要求等 R1 取证之后再改，留给 A2 |
| P1-2 ③ `qoder-writer.js` 按准入判断，不接受调用方传入 | 成立。`qoder-writer.js:1415-1423` 调用方传非空 `mcpServers` 仍直接拒；`:1799`、`:1916`、`:2085` 三处都要求 `meta.askSupported === true` |
| P1-3 防提示注入外传 | 成立。U3 接真实的 `member-questions.js`：命中凭证时只给老板、`to` 被忽略、负责人拿到 `null` |
| P1-4 令牌轮换与残留 | 成立。每个服务实例一个新令牌；`session/load` 走同一个 `assertMcpSurface`（`acp.js:887`） |
| P1-5 握手闸门、不许静默降级 | eager 路径成立（`qoder-writer.js:2123-2142`）；握手失败走 `finalizeAbnormalExit`，不会回退到单次模式。但 `lazy` 分支有问题，见 P2-1 |
| P1-6 按 CLI 版本准入 | 成立，`askSupported` 仍是 `false` |
| P2-3 计数器 | 成立，`member-ask-server.js:243-260` |
| P2-6 端口校验与 sb 快照 | 成立，C2 |

## 三、Muse 另查的两项

**① `tool_rejected` 门禁的口径。** 门禁在 `qoder-writer.js:2112-2118`，判据是服务计数器 `tool_rejected > 0`。这个计数器只在一种情况下加一：`tools/call` 的 `name` 不是 `my_agent_ask`（`member-ask-server.js:311-317`）。CLI 握手时试探的 `prompts/list` 走的是另一条路，加的是 `rpc_method_rejected`（`:499-508`），和 `tool_rejected` 无关。

所以门禁**不会**被 `prompts/list` 触发，这一点是对的。但交付里那句「故门禁以 `tool_rejected > 0` 为越界判据，避免误伤正常发现流程」把两个计数器说混了：不是判据选得巧，而是两者根本不相通（P3-9）。

这个门禁本身的安全价值有限：它只在发 prompt 之前检查，而握手阶段模型还没运行，不会有 `tools/call`。prompt 之后如果模型调了别的工具名，由服务直接回 `-32602 UNKNOWN_TOOL` 拦下，那才是真正的防线。另外它没有单元测试（P2-2）。

**② 握手试探 `prompts/list` 被放行是否安全。** 安全。

- 服务只声明 `tools` 能力，`prompts/list` 回 `-32601 Method not found`，没有任何可被枚举或执行的东西。
- CLI 日志 `discovery finished … prompts=0 resources=0` 说明 CLI 接受了「没有 prompts」这个结论，没有继续尝试。
- 这是能力发现，不是「额外的工具或服务」。§4.4 要求拒绝 prompt 的情形里没有它。
- C4 第 3 段专门发了 `prompts/list` 再放行，证明这不是偶然。

## 四、分级

### P0：无

### P1：无

### P2：A2 真机调用之前建议处理（4 项）

**P2-1　`handshakeMode: 'lazy'` 会整段跳过握手闸门。**
`qoder-writer.js:2119-2123`：`handshakeMode` 取自调用方传入的 `askOptions`，只要传 `'lazy'`，`:2123-2142` 的等待与 `MCP_HANDSHAKE_MISSING` 判定全部不执行，prompt 照发。P6M-P1-5 对懒加载分支的要求是「换用替代判据」，这里没有替代判据，等于一个没有守卫的旁路。现在没有生产调用方传它，所以是休眠的。
修法：Z2 已实测握手发生在 `session/new` 期间，删掉 `lazy` 分支；或让非 `eager` 的值直接走 `finalizeAbnormalExit`。

**P2-2　两道门禁没有回归用例，删掉不会变红。**
`qoder-writer.js:2104-2111`（`auth_failed > 0` → `MCP_TOKEN_MISMATCH`）和 `:2112-2118`（`tool_rejected > 0` → `MCP_SURFACE_VIOLATION`）在 `test/r9-ask-server.js` 里没有任何用例走到。C4 的三段只覆盖了 `ASK_A1_NOT_ADMITTED`、`MCP_HANDSHAKE_MISSING` 和成功路径。把这两段代码删掉，8 条仍然全绿。
交付里 Z6「宿主门禁判定 `MCP_TOKEN_MISMATCH`」不能补这个缺口：`probe-ask.js:657` 是探针脚本**自己复刻**的一句判断，Z 探针用的是自己的 `createAcpClient`，从头到尾不经过 `qoder-writer.js` 的门禁。
修法：在 C4 里加两段，用假子进程——(a) 握手时用错误令牌访问一次，断言 `error === 'MCP_TOKEN_MISMATCH'` 且 `promptsSent === 0`；(b) 握手时调一次非白名单工具名，断言 `error === 'MCP_SURFACE_VIOLATION'` 且 `promptsSent === 0`。

**P2-3　`launcher.prepare` 可以不带反问服务、只凭一个裸端口给沙盒开口。**
`launcher.js:1220-1222`：没传 `askServer` 但传了 `mcpPort` 时，照样把端口写进 profile。校验只有「1024–65535 且不等于代理端口」（`gen-profile.js:459-466`），所以本机任何其他监听端口都能被放行，包括 Clash 的 7897。这等于让「sb 只为宿主反问服务多开一个口」这条不变量多了一个不设防的入口。现在唯一的使用者是探针脚本（`probe-ask.js:538`，Z3）。
修法：生产 launcher 删掉裸 `mcpPort` 入口，只认 `askServer`；Z3 需要的话另开一个只给探针用的工厂参数，或直接用 `askServer`（Z3 本来就建了 `z3Ask`）。

**P2-4　A2 的 R2 按现在的代码跑不到「返回固定模板」。** 这是 A2 的前置，不是安全缺陷，需要 Muse 在派活句里写明。
- `project/member-questions.js:136` 的 `register()` 要求 `task.fakeMember === true`，否则抛 `INACTIVE_ATTEMPT`。这是 L4「只验假成员」的硬规则。真实 Qoder 的问题走这个接口会被拒。
- 生产里没人传 `askOptions`，所以 `qoder-writer.js:1813-1814` 两个登记函数都是 `null`，服务走到 `member-ask-server.js:326-331` 直接回 `MEMBER_QUESTIONS_UNAVAILABLE`，不是固定模板。
- 还有先后循环：`enableAskA1` 要求准入记录 `askSupported === true`，而这个值按 P6M-P1-6 要等 R 通过之后才能写。
建议：A2 用隔离 store 里的合成准入加一个只记录、不落事件库的 `registerQuestion` 桩（C4 第 2、3 段就是这么做的），生产准入记录等 R 通过后再写。真实成员怎么取得登记资格，另行裁定。

### P3：建议（10 项）

- **P3-1** `qoder-product.sb:21-22` 和 `:34-39` 的头注释仍写「network: ONLY … PROXY_PORT」，参数表里没有 `MCP_PORT`。规则本身没问题，注释漂了。
- **P3-2** `member-ask-server.js:48` 把 `to` 描述成「Optional recipient hint」，但 `:117` 要求三个键齐全，缺 `to` 回 `-32602`。真实模型照描述省掉 `to` 会被拒。二选一：把 `to` 改成可省（默认空串），或把描述改成「必填，仅作参考」。
- **P3-3** `qoder-writer.js:2037`、`:2060`、`:2159`、`:2213`、`:2284` 五处 `redactProxyCredentials(…, [])` 传的是空名单，只靠通用正则兜「Bearer + 令牌」这一种写法；不带 `Bearer ` 前缀的裸令牌不会被脱。另外 `acp.js:826` 把代理错误的 `error.data` 原样带出，没有过脱敏。现在没有已知的泄漏路径，建议统一把令牌加进名单。
- **P3-4** 封存时的扫描只覆盖 `sessionDataDir`（`projects`、`tasks`）。`SANDBOX_HOME/.qoder-cn/logs/qodercli.log` 不脱敏落盘，只在读取时脱敏（`launcher.js:650`）。Z7 实测 1.1.96 不往日志写令牌，但这是对当前 CLI 版本的观察，升级后未必成立。建议封存时一并处理 logs，或在交付里写明这个依赖。
- **P3-5** `test/r9-ask-server.js:283` 的 `notStrictEqual(info.port, 54321)` 对系统分配的临时端口恒真；`member-ask-server.js:627` 的「等于代理端口就重试」分支实际没有被测到。可以给 `listen` 加一个可注入的端口来源来测。
- **P3-6** C4 第 3 段 `:1027-1028` 断言 `sanitizedLogs` 里没有令牌，但没有先断言日志非空；如果读取结果恰好是 `{files: []}`，这条断言空过。建议加一条「读到了 `qodercli.log` 且内容含 `[REDACTED_MCP_TOKEN]`」。
- **P3-7** `acp.js:662` `createAcpClient` 的 `allowStdioMcp` 默认是 `true`。现在唯一的生产调用方显式传了 `false`，但默认值是宽的，以后新调用方漏传就会放开 stdio MCP。建议默认改 `false`，L3 的旧用例显式传 `true`。
- **P3-8** 本机任何进程只要在握手窗口内往该端口发一个错令牌请求，`auth_failed` 就会变成 1，这次运行在发 prompt 之前中止；无令牌刷请求也能耗尽 128 次上限。方向是 fail-closed，不扣费，只是可用性问题，记一笔。
- **P3-9** 交付文字有三处不够准确：§二③已说的 `tool_rejected` 理由；Z3 实际是在 `probe-ask.js:540-548` 写的一份**临时叠加 profile** 下跑的，叠加了 `process-exec node` 等四条规则（为了在沙盒里跑探测脚本），交付没有提；Z 探针不经过 `qoder-writer.js` 的门禁，交付「红线核查」一栏容易让人以为经过了。Z6 的计数器证据也被 `...` 截断，`rpc_method_rejected` 的实际值看不到。临时叠加文件写在每次运行独占的临时目录里，不进生产，没有安全问题，只是透明度。
- **P3-10** `candidate-gate.js:75` 的凭证正则 `/sk-[A-Za-z0-9_-]{16,}/` 会误伤普通词：`risk-assessment`、`task-management-system`、`disk-usage-statistics` 这类词里都藏着 `sk-…`。L6aA1 已经发现自己的 `requestId` 会中招，于是改用 `mq:` 前缀绕开（`member-ask-server.js:364`），但问题文本本身没有绕：真实成员问「请确认 risk-assessment 表在哪」会被判命中，文本被改写成 `ri[REDACTED:openai_sk]`，并且只送老板、不送负责人。方向是安全的，但问题会失真。这是既有问题且不在本行文件范围内，建议另开一行收紧正则并补用例。

## 五、U / Z 测试是否假绿

**U1–U4、C1–C4：不是假绿。** 逐条推演「删掉关键实现会不会红」：

| 用例 | 删掉什么会红 | 判定 |
|---|---|---|
| U1 | Host 校验 → 403 断言红；Origin 校验 → 三条 403 红；405 / 415 / 413 → 对应状态码红；RPC 白名单 → `-32601` 红 | 实 |
| U2 | `idCache` → 重放会多写一条 `member.blocked`，`:523` 红；`isActive` → 410 红；`close()` 的孤儿检查 → `rejects` 红 | 实 |
| U3 | `member-questions.js` 的凭证路由 → `:621`、`:626` 红（接的是真实登记与事件库） | 实 |
| U4 | `keys.length !== 3` → 未知字段红；上限 → 超长红；`QUESTION_OPEN` / `QUESTION_LIMIT` 来自登记层 | 实 |
| C1 | `assertMcpSurface` 的各项校验 → 对应 `throws` 红 | 实 |
| C2 | **最强的一条**：末尾规则文本 + 去掉后散列等于基线，sb 任何位置的改动都会红 | 实 |
| C3 | `scanAndRedactSessionDir` → 读回文件含令牌红；不可读文件拒封存红；`handle` 不含端口红；孤儿未清时端口仍被占红 | 实 |
| C4 | `ASK_A1_NOT_ADMITTED`、`MCP_HANDSHAKE_MISSING`、成功路径封存后 jsonl 不含令牌 | 实，但覆盖不全（P2-2、P3-6） |

先红后绿的记录是自报的（0/8 → 8/8），本行无法复现红灯。

**Z1–Z10：未实跑，只能就脚本本身判断。**
- 硬守卫是真的：`probe-ask.js:50-56` 把 `client.prompt` 换成「计数并抛错」，`session/prompt` 发不出去。
- 各项的判据都查了内容，不是只看退出码。例如 Z1 要求宿主侧收到 `initialize` 和 `tools/list`、日志里有 `tools=1` 和 `streamable-http`；Z5 要求日志出现 `userServers=0` 且没有 `rogue_server` 连上的记录。
- Z4 的散列结论本行已用 `shasum` 独立证实。
- Z6 的「门禁判定」是探针自己的复刻（见 P2-2）；Z3 用了叠加 profile（见 P3-9）。

## 六、没有验证到的事项

- Z1–Z10 的真实 CLI 行为没有复现。
- 「不传 `MCP_PORT` 时 `(if (param "MCP_PORT") …)` 在真实 `sandbox-exec` 下不报错」依赖交付自报的集成测试结果（43 通过），本行没跑。
- `test/unit.js` 是否只加了一行，受「不许跑 git」限制无法确认。
- `npm test` 与 `npm run test:integration` 本行不许跑，交付自报 490 和 43+7，未复核。

## 七、给 A2 的提醒（供 Muse 写派活句时参考）

1. P2-4 的三个卡点：`fakeMember` 限制、没有登记函数、准入先后循环。
2. P2-1 和 P2-2 建议在真机调用之前补掉，否则 A2 那一次调用走的是没有测过的门禁路径。
3. `evaluatePermissionRequest` 现在仍会拒掉 `my_agent_ask` 的权限请求（`acp.js:576-581`）。R2 要观察的正是 CLI 会不会为它发 `session/request_permission`；如果会，这一次调用里工具会被拒，属于预期现象，不要在 A2 里顺手放开。

## 八、未改动确认

- 没有修改：`project/**`、`workers/**`、`scripts/**`、`test/**`、`docs/round9-phase2-arch.md`、`.sb`、`skills/`、`leader.js`、`.env` 与任何凭证文件、`.git/`、`.gitignore`。
- 没有调用模型，真实模型调用 0 次。
