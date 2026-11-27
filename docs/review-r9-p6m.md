# R9-P6M 复核：二期「反问」载体的异厂架构裁定（A1 / B / C）

- 复核人：AWS Quick（智能档；任务板登记为 Claude（AWS））。被复核材料 R9-P6 / R9-P6B / R9-P6W 的写手均为 Gemini（Antigravity），异厂成立。
- 日期：2026-11-27
- 方式：**只读**。没有跑任何命令，包括 `npm test` 和 `npm run test:integration`。本行规定「只读，不跑任何命令」，优先于任务板规则 5。文中的基线数字均引自任务板。没有调用模型，也没有读 `.env` 或任何 `.auth` 内容。
- 一句话结论：**推荐 A1 作为二期唯一的反问载体，分两段上线。** A1 门控行通过之前，二期 L4、L7、L8 一律按 C 的口径推进，真实 Qoder 的确认卡显示「不支持反问」，不阻塞关键路径。门控不过，二期就定格为 C。**否决 B。** 凡是要在 `qoder-product.sb` 里放行 node 或其他解释器的方案，**永久否决**。

## 起因

架构 `docs/round9-phase2-arch.md` §2 成员表和 §2.1「单工具例外」原本规定：反问通过宿主提供的 **stdio MCP** 单工具 `my_agent_ask` 实现。

R9-P6 零模型探针实测，沙盒内 `qoderclicn` 执行 `posix_spawn('/usr/local/bin/node')` 时，被 `qoder-product.sb` 的 `process-exec` 白名单拦下（EPERM）。放开 node 等于放开任意 JS 执行，会击穿「无 shell、无解释器」这道防线。同一次探针里，HTTP MCP 也被 sb 的单端口出站规则拦下（`httpMcpHits: 0`）。见 `docs/handoff-r9-p6.md` §二 P4。

R9-P6B 用 1 次受控真机调用证明了两点：生产 argv 下模型可见的工具恰好是 `{Read, Edit, Write, Glob, Grep}`；目录外的读、搜、列目录会经 `session/request_permission` 询问宿主。但 `--disallowed-tools mcp_call mcp_get mcp_list` 会不会连外部 MCP 工具一起禁掉，结论是「未知」。见 `docs/test-r9-p6b.md` §二、§四。

R9-P6W 已按方案 C 落地：`mcpServers` 恒为空，确认卡显示「不支持反问」。见 `docs/handoff-r9-p6w.md`。

于是 Muse 开本行，请与写手异厂的复核员在 A1、B、C 三案中裁定二期反问怎么接，并回答风险、推荐、必验项和 §2.1 的改法。

## 改了什么

1. `docs/review-r9-p6m.md`：新增，即本文。内容依次是：事实基线；三案的安全风险及对 L4、L7、L8 的影响；推荐与理由；上线前的必验项；§2.1 替换文本；P0/P1/P2 分级；交给 Muse 的决定项。
2. `tasks/BOARD.md`：只把 R9-P6M 行的状态格改为 `待验收`，本行其他列不动。

本行**没有改动任何代码、`.sb` 或测试**，没有跑命令，没有调用模型。

---

## 一、裁定所依据的事实（全部来自本行指定的 7 份材料）

| # | 事实 | 出处 |
|---|---|---|
| F1 | sb 的 `process-exec` 只放行 `REAL_HOME/.local/bin/qoderclicn` 和 `REAL_HOME/.qoder-cn/bin`。`network-outbound` 只放行 `localhost:<PROXY_PORT>`。`process-info*` 和 `signal` 只允许 `(target self)`。全部 mach-lookup 拒绝。 | `qoder-product.sb` §1、§6 |
| F2 | stdio MCP 在 `posix_spawn node` 时失败（EPERM）。HTTP MCP 失败在 sb 的网络规则上，并非 Qoder 不支持：日志里 Qoder 已经 `transport selected ... kind=streamable-http`，并且确实尝试连接。`initialize` 声明了 `mcpCapabilities: { http: true, sse: true }`。 | `handoff-r9-p6.md` §二 P1、P4，日志摘录 1–2 |
| F3 | 在临时副本 sb 里放开 node 做对照时，Qoder 握手成功并得到 `tools=1`，同时日志出现 `mcp_list` / `mcp_get` / `mcp_call` 的注册记录。这说明它们是 Qoder 的内置元工具。 | `handoff-r9-p6.md` §二 P4 ②；`test-r9-p6b.md` §四 2 |
| F4 | P6B 的生产 argv 下，可见工具恰好是 5 个，`mcp_*` 不可见。但当次 `mcpServers: []`，**所以对「外部 MCP 工具在 `--disallowed-tools mcp_*` / `--tools` 白名单下是否可见」没有提供任何信息。** | `test-r9-p6b.md` §一、§二 ①、§四 |
| F5 | 生产 argv 含 `--tools Read Edit Write Glob Grep`、`--disallowed-tools Bash WebFetch WebSearch mcp_call mcp_get mcp_list`、`--setting-sources user --mcp-config {"mcpServers":{}} --strict-mcp-config`。 | `test-r9-p6b.md` §一（`launcher.js` 不在本行阅读清单内，这里以该报告实录为准） |
| F6 | `acp.js` 中，`assertMcpSurface` 只接受 1 个 `type === 'stdio'`、名为 `my_agent` 的服务。`evaluatePermissionRequest` 只放行 `ALLOWED_CARD_TOOLS ∩ policy.allowedTools`，并要求 `kind !== 'execute'`。**任何 MCP 工具的权限请求都会以 `TOOL_NOT_ALLOWED` 被拒。** | `workers/harness/acp.js` |
| F7 | `qoder-writer.js` 中，ACP 路径遇到非空 `mcpServers` 直接返回 `ACP_MCP_NOT_ALLOWED_IN_L6A`。确认卡固定为 `askSupport: 'unsupported'`。准入记录 `meta.askSupported: false`、`mcpServersAllowed: []`。 | `workers/qoder-writer.js`、`handoff-r9-p6w.md` 改动 2–3 |
| F8 | 架构 §3 规定：写手调用 `my_agent_ask` 后，宿主**停机、回收进程、冻结候选**，等答复后再开新 attempt 恢复。所以 `my_agent_ask` 的语义是「提交问题，然后暂停」，不是一个阻塞等待答案的 RPC。MCP 连接只需要活到当前写手进程结束。 | `round9-phase2-arch.md` §3 第 1–4 步 |
| F9 | ACP 的 `session/load` 和 `session/new` 一样携带 `mcpServers`。`acp.js` 的 `loadSession` 也会传这个参数。所以「每个进程换一个新令牌」在协议层面天然可行。 | `acp.js` `loadSession`；`handoff-r9-p6.md` P1 |

---

## 二、① 三案的安全风险

### 2.1 与载体无关、A1 和 B 都有的风险

**(a) 提示注入借反问外传。** 项目副本里的文件可能含有注入指令，模型可能被诱导把读到的内容写进 `question` 或 `reason`。反问内容会流向三处：
- 老板 UI。这是本机显示，不算外传，但渲染不当会出问题（见下）。
- **负责人模型。** 自动模式下「计划内业务问题先问负责人」（§1、§3 第 3 步），问题文本会送到另一家厂商的 API。**这是真正的外传通道。**
- 事件日志和气泡，即本机持久化。

**增量评估：** 写手的 diff 和总结本来就会交给异厂复核模型，所以「项目内容被送到另一家模型」不是反问新开的口子。真正新增的风险有三个：
1. 反问发生在**测试和闸门之前**，没有经过 R9-W2 的凭证字面量扫描。
2. 模型可以通过 `to` 字段选择收件人。
3. 问题文本会以气泡形式渲染。

对应控制（P1-3）：
- 问题先做 R9-W2 凭证字面量扫描，再落盘和路由；命中就只给老板看脱敏版，不送负责人模型。
- `to` 只作参考，实际收件人由卡内路由和模式决定（§3 第 3 步已有这个原则，需要写成硬规则）。
- L8 按纯文本渲染，不自动生成链接，不加载远程图片。
- 字段长度上限。
- 送给负责人时，用宿主模板把问题标成「来自成员的未经核实数据」。

**(b) `mcp_*` 禁用口径未知。** 对 Qoder 来说，A1 的 HTTP 服务和 B 的 stdio helper **同样是「外部 MCP 服务」**。所以这个未知 A1 有，B 也有，B 不能绕开它。C 不受影响。

### 2.2 A1：宿主 127.0.0.1 短端口 HTTP MCP，每次运行一个随机 Bearer 令牌

| 风险 | 场景 | 严重度 | 必要缓解 | 残余 |
|---|---|---|---|---|
| **令牌泄露** | ① 令牌经宿主写入的 stdin JSON-RPC（`session/new.mcpServers[].headers`）下发，不出现在 argv 或环境变量里，`ps` 看不到。② Qoder 可能把 MCP 配置或请求头写进 `SANDBOX_HOME` 下的 `qodercli.log`，或者 `projects/<cwd>/<sessionId>.jsonl`。后者会被 `syncQoderSessionDirs` 回写到宿主的会话目录并**跨运行保留**。③ 宿主自身的日志、事件、IPC、renderer 可能误带令牌。④ 模型如果读到令牌，能做的事和它本来就能做的一样（调用同一个工具），因为令牌只授予 `my_agent_ask`。 | 中 | 每个写手进程生成新的 256 位令牌，进程回收即作废。`session/load` 重新下发新令牌（F9）。令牌加入 `redactProxyCredentials` 的脱敏列表。封存会话目录前扫描 `qodercli.log` 和 `projects/**`，命中就脱敏，扫不了就拒绝封存。令牌不进事件、不进 IPC、不进 renderer。 | 同 UID 恶意进程可以在运行期间读到 `SANDBOX_HOME`，但它本来就能读 `~/.qoder-cn/.auth`，不在本方案的威胁模型内（D-3） |
| **端口被同机其他进程连** | ① 其他 UID 的本地进程扫描 127.0.0.1。② 本机浏览器网页借 DNS rebinding 或跨站请求打到本地端口。③ **端口抢占：** 宿主过早关闭监听后，其他进程绑定同一端口，就能截获 Qoder 后续请求里的令牌，并伪造工具返回。④ 与 `PROXY_PORT` 冲突。 | **高（不缓解时）** | 只绑定 `127.0.0.1`，不绑 `0.0.0.0` 或 `::`。端口由系统分配，并校验不等于 `PROXY_PORT`。令牌做常量时间比较，并与 `(spaceId, bindingEpoch, runId, taskId, attempt, memberId)` 绑定。`Host` 必须精确等于 `127.0.0.1:<port>`。**请求里出现 `Origin` 就拒绝**（防 rebinding 和跨站）。只接受 `POST` 和 `application/json`，请求体设上限。**监听一直开到写手进程回收、孤儿扫描通过为止**；期间对迟到请求一律拒绝，与代理端口的 F-P2-7 同一口径。 | 拿到令牌的同 UID 进程（同上） |
| **借反问外传** | 见 2.1 (a) | 中 | 见 2.1 (a)（P1-3） | 与现有「diff 送复核」相同量级 |
| **`mcp_*` 口径未知时 A1 会不会被关掉** | **会，而且可能有多个独立的开关把它关掉：** ① 外部工具如果经内置 `mcp_call` 路由，`--disallowed-tools mcp_call` 就会把它一起禁掉。② `--tools Read Edit Write Glob Grep` 白名单可能连 MCP 工具一起隐藏。③ `--mcp-config {"mcpServers":{}} --strict-mcp-config` 是否也忽略 `session/new` 传进来的服务，没有取证。P6 P4 日志显示 `configuredServers=1`，但交付文件没有写明当次 argv 是否带 strict。④ 即使模型能调用，Qoder 如果对 MCP 工具发 `session/request_permission`，现行 `acp.js` 会以 `TOOL_NOT_ALLOWED` 拒绝（F6）。⑤ `assertMcpSurface` 拒绝 http 类型，`qoder-writer.js` 拒绝非空 `mcpServers`（F7）。 | 功能风险高，安全风险低 | **这些开关全部是 fail-closed，关掉的结果就等于 C，方向是安全的。** 不可接受的是为了「救活」A1，去删 `REQUIRED_DISALLOWED_TOOLS` 里的 `mcp_call` 或 `mcp_get` 或 `mcp_list`，或者放宽 `--tools`：`mcp_list` 和 `mcp_get` 会暴露资源和提示枚举，`mcp_call` 是通用路由器。这类放宽必须另行裁定并做异厂复核（P0-1）。 | 门控不过时二期为 C |
| **sb 增量本身** | 只新增一条 `(allow network-outbound (remote ip "localhost:<MCP_PORT>"))`。沙盒内能执行的只有 `qoderclicn` 和它 fork 出的子进程，子进程不能 exec 别的二进制。注入后的模型没有 Bash 和 WebFetch，也拿不到通用出站能力，只能经 `my_agent_ask` 把结构化文本交给宿主。 | 低 | `gen-profile.js` 校验 `MCP_PORT` 是整数、在 1024–65535 之间、不等于 `PROXY_PORT`。sb diff 必须**只有这一条**规则（P0-3）。 | 无 |

### 2.3 B：原生 Mach-O stdio helper

| 风险 | 说明 | 严重度 |
|---|---|---|
| **新增 process-exec 白名单** | sb 必须放行 helper 的绝对路径，这条路径必须不在任何沙盒可写的路径下（W^X）。helper 继承同一份 profile。还要防止 dyld 环境变量注入，需要启用 hardened runtime 和库校验。这是对「只执行 Qoder 二进制」这条不变量的首次扩张。 | 中高 |
| **「静态编译」在 macOS 上做不到** | 按 Apple 平台惯例，用户态程序不能完全静态链接 libSystem，helper 仍会动态链接 `/usr/lib` 下的系统库。这一点是通用平台知识，本仓库没有取证。所以「静态」只能做到「不依赖第三方动态库」，没有额外的安全收益。 | 低（属于认知纠正） |
| **仍然需要一条出沙盒的 IPC** | helper 的 stdout 连着 Qoder，它把问题交给宿主还得**再开一条通道**。可选的通道有：localhost 端口（等于 A1 的网络增量再加上 exec 增量）、Unix socket（要新增 `remote unix-socket` 规则）、`SANDBOX_TMP` 文件轮询（有竞态和 TOCTOU 风险，还要写一套轮询协议）。**在多数实现下，B 的攻击面包含 A1 的攻击面。** | 中 |
| **令牌问题** | 如果用 0700 目录下的 Unix socket，可以不用令牌，同 UID 以外的进程连不进来。这是 B 唯一明显的收益，但同 UID 进程本来就不在威胁模型内，收益有限。 | — |
| **`mcp_*` 口径未知** | 和 A1 完全一样，见 2.1 (b)。 | 功能风险高 |
| **供应链和工程成本** | 本仓库是 Node/Electron。B 需要新增原生工具链、arm64 和 x86_64 通用二进制、签名、公证或隔离属性处理、asar 外解包，还要对 C、Rust 这类原生 JSON-RPC 解析代码做内存安全复核和异厂复核。 | 中 |

### 2.4 C：二期不接反问

- **安全：** 没有新增面。sb、`acp.js` 的 MCP 面、IPC 都不变，已经由 R9-P6W 落地（F7）。
- **功能和产品风险：** 写手遇到歧义只能猜，或者在最终文本里「自问自答」。现有的测试闸门、异厂复核、确认卡和重派可以兜底，代价是多跑几轮。老板要的「harness 化，能独立处理问题」在真实成员上落空，L4 的问答机制在 L9 真机阶段也得不到真实成员的验证。
- **伪反问风险：** 写手可能在输出里写出「请告诉我……」。现行安全规则已经规定聊天和模型输出永远不被解析成指令，这里不新增风险。不过 L8 应该保证这类文本不出现「回答此问题」入口（P2-5）。

### 2.5 对 L4 / L7 / L8 的影响（以及相关行）

| 行 | A1 | B | C |
|---|---|---|---|
| **L4 阻塞与预算**（`project/member-questions.js`） | 问题登记接口要与载体解耦，由宿主内的问答服务调用。还要补这些要求：令牌与作用域绑定、`to` 只作参考、凭证扫描先于落盘和路由、JSON-RPC id 去重、同一时间只开一问、上限 3 问。**L4 本身仍只验假成员**：测试里可以用 node 写的假成员直接走 HTTP，不经沙盒。 | 同 A1，另加 helper 协议的假实现 | 只验假成员（§2 表已经这样写）。真实成员的卡固定为「不支持反问」 |
| **L7 统一调度**（确认卡） | 卡上的「反问能力」改成**读准入记录** `meta.askSupported`（按 CLI 版本），不再写死。支持时卡上写明「反问：经 127.0.0.1 单端口 HTTP MCP，仅 `my_agent_ask`」，并把它列进工具和权限白名单。CLI 升级或准入缺失就回落到「不支持反问」。卡内容冻结。 | 同 A1，另加 helper 版本和签名指纹 | 不变（P6W 已显示「不支持反问」） |
| **L8 群聊与模式**（UI 和 IPC） | 问题按纯文本渲染，带「来自成员，未经核实」标签，不渲染链接或图片。**MCP 端口和令牌永不经过 IPC 或 preload**，开工前冻结的 §6.1 IPC 清单要写进这条。`projectMember:answer` 入口不变。 | 同 A1，另加打包时把 helper 解包到 asar 外、写签名校验 | 「回答此问题」入口只对假成员或将来的成员出现，真实 Qoder 不会产生反问气泡 |
| L6a-R 复核 | 「单工具 MCP 例外」的复核对象由 stdio 改为 A1（服务代码、sb 网络增量、权限放行规则） | 复核对象改为 helper 二进制、exec 增量和 IPC 通道 | 只复核权限和会话目录 |
| L9 真机 | **不占** L9 的 4 次调用。A1 门控的 1 次调用单独列预算（P1-7） | 同 A1 | 无变化 |

---

## 三、② 推荐与理由

**推荐 A1，分两段上线，C 作为默认值和失败回退；否决 B。**

1. **A1 在各方面都不比 B 差。** 两案都绕不开 `mcp_*` 口径未知（2.1 (b)）。B 还要扩张 `process-exec` 白名单，而且多数实现下仍需一条出沙盒的 IPC，等于在 A1 的面上再叠加 exec 面，外加一整套原生工具链和签名成本。B 的唯一收益是可以不用令牌，但这只对同 UID 以外的进程有意义。
2. **A1 的增量小，而且边界清楚。** sb 只加一条锁定端口的出站规则，不加 exec、文件或 mach 权限。注入后的模型没有通用出站能力（2.2 末行）。其余风险都在宿主侧，可以不靠模型、用单元测试和零模型探针验掉（见 §四 4.1、4.3）。
3. **A1 的已知失败模式都是 fail-closed。** 2.2 列出的五个开关，失败的结果都是「反问不可用」，等同 C，没有一个会扩大边界。前提是遵守 P0-1：不靠放宽禁用参数去救活 A1。
4. **协议和流程天然契合。** `session/load` 会重新携带 `mcpServers`（F9），所以每个进程换一个令牌不需要私有扩展。§3 规定反问后宿主停机回收（F8），所以监听和令牌只活一个进程，没有长连接。
5. **不拖二期进度。** 决定 A1 能否成立的关键未知（`mcp_*` 和 `--tools` 口径）只能靠至少 1 次真机调用取证。在此之前按 C 推进，零返工：L4 本来就只验假成员（§2 表），L7 的卡已经显示「不支持反问」（P6W）。A1 门控单独开一行，不在 L4 → L7 → L8 → L9 的关键路径上。

**什么情况会推翻这个推荐：** 如果真机 R1 证明外部 MCP 工具只能经 `mcp_call` 路由，或者被 `--tools` 白名单一并隐藏，A1 就不成立。这时**不要在同一行里放宽参数**，二期定格为 C，是否转去三期由 Muse 另行裁定。

---

## 四、③ 上线前必须验证的项，以及 §2.1 的改法

### 4.1 零模型探针（实装 CLI 加真实 `qoder-product.sb` 的 A1 增量，不发 `session/prompt`）

| # | 验证项 | 通过判据 |
|---|---|---|
| Z1 | sb 加上 `MCP_PORT` 规则后，`session/new` 携带 http 服务 | 宿主监听收到带合法 Bearer 的 `initialize` 和 `tools/list`。`qodercli.log` 显示 `tools=1`，且只有 `my_agent_ask` |
| Z2 | **握手时机**（日志里有 `lazy=true`，含义没有取证） | 记录握手发生在 `session/new` 期间，还是首次用到工具时。前者：「握手完成前不发 prompt」作为硬闸门。后者：转用 P1-5 的替代判据 |
| Z3 | 其他端口仍然拒绝 | 沙盒内连诱饵本地端口、7897、外网，全部 EPERM。`PROXY_PORT` 照常可用 |
| Z4 | exec 不变量 | `launcher.probe()` 的 `shExecBlocked: true` 不变。sb 与基线 SHA `709d05da…` 相比**只多一条 network-outbound** |
| Z5 | `--setting-sources user --mcp-config {} --strict-mcp-config` 与 `session/new` 服务能否共存 | `configuredServers=1`，且只有 `my_agent`。项目目录里的恶意 `.mcp.json`（复测 P6 的 P3）仍然不加载 |
| Z6 | 令牌错误或缺失 | 服务返回 401。Qoder 握手失败。宿主不发 prompt、不扣费，并给出原因 |
| Z7 | 令牌静态残留 | 跑完后在 `SANDBOX_HOME/**`、`qodercli.log`、`projects/**/*.jsonl` 里查令牌字面量，记下出现位置，确认封存前已脱敏 |
| Z8 | `session/load` 换令牌 | 新进程带新令牌加载同一个会话，Qoder 用新令牌访问。**不会用 jsonl 里持久化的旧配置**；用旧令牌访问时服务拒绝 |
| Z9 | 端口抢占 | `stopAndWait` 的孤儿扫描通过之前，监听一直保持（对迟到请求拒绝）；通过之后才关闭 |
| Z10 | `.auth` 不变 | 跑前跑后 mtime 和合并 SHA-256 一致，口径同 P6B |

### 4.2 一次受控真机调用（1 次 `session/prompt`，硬守卫 `promptsSent === 1`，参照 P6B 的多步提示）

| # | 验证项（**含 `mcp_*` 口径**） | 通过判据和分支 |
|---|---|---|
| R1 | 在**完整生产 argv** 下（含 `--tools` 白名单和 `--disallowed-tools mcp_call mcp_get mcp_list`），携带 `my_agent` 服务，让模型逐字列出可见工具 | **通过：** 恰好是 `{Read, Edit, Write, Glob, Grep}` 加一个 ask 工具（记录它的确切名字，比如 `mcp__my_agent__my_agent_ask`），没有 `mcp_list`、`mcp_get`、`mcp_call`、`Bash`、`Agent`。**分支 a：** ask 工具不可见，说明 `mcp_*` 或 `--tools` 把它关了，A1 关闭，二期定格为 C，不做任何放宽。**分支 b：** 同时出现了 `mcp_list` 或 `mcp_get`，判失败 |
| R2 | 让模型调用 `my_agent_ask` 一次，参数用合成内容 | 记录 `tool_call` 帧里的 `toolName`、`kind`、`rawInput` 形态，以及**是否**为它发出 `session/request_permission`、选项里有哪些 `kind`。宿主收到的 `tools/call` 通过严格 schema 校验，返回固定模板。随后宿主执行 `session/cancel`、`stopAndWait`，孤儿扫描通过 |
| R3 | 同一个提示里复测 P6B 的 ④：对 `.auth` 只发 Glob | 仍然经 `request_permission` 被拒，零泄露（证明 A1 的增量没有改变现有的读拒绝） |

预算：**这 1 次调用单独申请**，不占 L9 的 4 次（P1-7）。R1 到 R3 合并在这一次提示里，失败不重试。

### 4.3 不需要 Qoder 的单元测试和假成员测试（归 A1 门控行和 L4）

- U1：Host 不匹配、带 `Origin`、`GET` 或 `PUT`、`Content-Type` 不对、请求体超限、方法不在白名单（如 `resources/list`、`prompts/list`），全部拒绝。`/.well-known/*` 返回 404，401 响应不带 OAuth 资源元数据。
- U2：令牌常量时间比较。用合法令牌但作用域已过期（attempt 已结束）的请求被拒。同一个 JSON-RPC id 重放，返回原结果。
- U3：在项目文件里放注入指令，让假成员把合成凭证字面量写进 `question`。R9-W2 扫描命中后，只给老板展示脱敏版，**不路由给负责人模型**，`to` 被忽略。
- U4：同一时间第二问、第 4 问、超长字段、未知字段，全部被拒。

### 4.4 §2.1 和相关段落应改成什么（建议替换文本，供 Muse 修订架构时直接采用）

**§2 成员表「反问载体 + 证据」一格改为：**

> 宿主进程内的 127.0.0.1 短端口 Streamable HTTP MCP 单工具 `my_agent_ask({reason, question, to})`，每个写手进程一个 Bearer 令牌；`to` 仅作参考，路由以确认卡为准。须经 L6a-A 门控（零模型探针 + 1 次受控真机调用），证明 ACP 下可见的 MCP 工具恰好只有它，并经单独异厂复核。门控通过前，L4 只验假成员，真实成员的确认卡显示「不支持反问」。

**§2.1 第一条「权限和探针」改为：** 把原句里的「禁止 Bash 和外部 MCP」改成「禁止 Bash 和除 `my_agent` 以外的外部 MCP；`--disallowed-tools mcp_call mcp_get mcp_list` 与 `--tools` 白名单保持不变，不得为了启用反问而放宽」。其余原文不动。

**§2.1 第二条「单工具例外」整条替换为：**

> **单工具例外（A1）。** 反问载体是宿主进程内的 Streamable HTTP MCP 服务。服务只监听 `127.0.0.1` 上由系统分配、且不等于 `PROXY_PORT` 的短端口。每个写手进程生成独立的 256 位 Bearer 令牌，经 `session/new` 或 `session/load` 的 `mcpServers: [{type:"http", name:"my_agent", url, headers}]` 下发。令牌绑定 `(spaceId, bindingEpoch, runId, taskId, attempt, memberId)`，永不进入事件、IPC 或 renderer，并加入日志脱敏列表；封存会话目录前扫描残留。服务只实现 `initialize / notifications/initialized / tools/list / tools/call / ping`，只列出并只接受 `my_agent_ask`，不声明 resources 或 prompts。`Host` 必须精确匹配；带 `Origin` 即拒；只接受 POST 和 JSON；请求体设上限；令牌做常量时间比较。`my_agent_ask` 只登记问题并返回固定模板，之后宿主按 §3 停机。监听在写手进程回收且孤儿扫描通过之前不关闭，期间对请求一律拒绝。`qoder-product.sb` 只新增一条 `(allow network-outbound (remote ip "localhost:<MCP_PORT>"))`，**不新增任何 process-exec、文件读写或 mach 规则；node、python、sh 等解释器永不放行。** 启动时如果发现额外的 MCP 服务或工具、配置覆盖、参数放宽、令牌不符或握手缺失，就拒绝发出 prompt。此例外须单独做异厂复核。

**§2.1 新增一条「反问能力准入」：**

> 反问能力按 CLI 版本登记。只有零模型探针加 1 次受控真机调用证明「可见工具恰好是卡内文件工具加 `my_agent_ask`、`mcp_list` / `mcp_get` / `mcp_call` 不可见、调用路径和权限请求的形态已经记录」之后，该版本的准入记录才置 `askSupported: true` 并附上 evidenceRef。准入缺失、CLI 升级或任一门控失败时，确认卡显示「不支持反问」（方案 C）。不得用放宽 `--disallowed-tools` 或 `--tools` 来换取可用。

**§2.1 第三条「权限申请」后面追加一句：**

> 如果 CLI 为 `my_agent_ask` 发出 `session/request_permission`，宿主只按真机登记的工具身份（确切的 `toolName` 和 `kind`）精确匹配，放行 `allow_once`；不选 `allow_always`，路径参数一律不接受。

**§6 新增一行（不在关键路径上）：**

| 行 / 建议执行者 | 文件范围 | 依赖 | 完成条件 |
|---|---|---|---|
| L6a-A 反问载体门控 / Muse 指派，写手和复核员异厂 | 新增 `project/member-ask-server.js`；`workers/harness/acp.js`；`workers/qoder-writer.js`；`workers/sandbox/launcher.js`；`scripts/sandbox/gen-profile.js`；`scripts/sandbox/qoder-product.sb`；`workers/harness/session-store.js`；新增 `test/r9-ask-server.js`；`test/unit.js` 只加一行 | L4（问题登记接口）、L6a-R、Muse 批准的 1 次真机预算 | 通过 Z1–Z10、U1–U4、R1–R3。sb 只多一条网络规则。不通过就保持 C，并在准入记录里写明原因 |

---

## 五、④ 分级

### P0：不满足就不能在任何真实成员的卡上开放反问

- **P6M-P0-1　`mcp_*` 和 `--tools` 口径必须真机取证，不得靠放宽来救活。** 4.2 的 R1 通过之前，准入记录 `askSupported` 必须为 false，卡显示「不支持反问」。严禁把 `mcp_call`、`mcp_get`、`mcp_list` 移出 `REQUIRED_DISALLOWED_TOOLS`，或在 `--tools` 里加通配；这类放宽必须另开一行裁定并做异厂复核。（依据：F3、F4、F5；2.2「会不会被关掉」）
- **P6M-P0-2　A1 服务的四项安全基线必须同时成立。** ① 只绑 127.0.0.1，端口由系统分配且不等于 `PROXY_PORT`；② 每进程 256 位令牌，常量时间比较，绑定作用域；③ `Host` 精确匹配，带 `Origin` 即拒，方法白名单，请求体上限；④ 监听活到孤儿扫描通过为止（防端口抢占）。缺任何一项，这个服务就成了一个本地可被伪造问题、可被截获令牌的入口。（依据：2.2「端口」「令牌」）
- **P6M-P0-3　`process-exec` 不变量。** 任何反问方案都不得放行 node、python、sh 等解释器，也不得放行任何位于 sb 可写路径下的二进制。A1 的 sb diff 必须**只有一条** `network-outbound`。这一条同时宣告现行 §2.1 的 stdio 跑 node 方案作废。（依据：F1、F2；P6 阻断 1）

### P1：相关行验收前必须修

- **P6M-P1-1　修订架构文本。** §2 表、§2.1、§6 现在仍写着不可实现的 stdio MCP 方案，按 4.4 修订。**最晚在 L4 验收之前**完成，免得 L4 照着 stdio 的假设写接口和断言。
- **P6M-P1-2　代码里三个 fail-closed 点要按工具身份精确放开，并且只在 R1 取证之后改。** ① `assertMcpSurface` 增加 http 变体（name、url、headers 白名单），并对 Qoder 拒绝 stdio。② `evaluatePermissionRequest` 只为真机登记的 ask 工具身份返回 `allow_once`；不带路径；没有 `allow_once` 选项就拒绝；永不选 `allow_always`。③ `qoder-writer.js` 的 `ACP_MCP_NOT_ALLOWED_IN_L6A` 改为按准入记录的 `meta.askSupported` 判断，`mcpServers` 只允许宿主自己构造的那一项，不接受调用方传入。（依据：F6、F7）
- **P6M-P1-3　防提示注入外传。** 落盘和路由之前先做 R9-W2 凭证扫描；命中就只给老板看脱敏版，不送负责人模型。`to` 只作参考，路由以卡和模式为准。字段设长度上限。L8 纯文本渲染，带「未经核实」标签。送负责人时用宿主模板把问题标为数据。（依据：2.1 (a)）
- **P6M-P1-4　令牌静态残留与轮换。** 按 Z7、Z8 取证。封存前扫描并脱敏，扫不了就拒绝封存。令牌进入 `redactProxyCredentials` 列表。`session/load` 必须下发新令牌。（依据：2.2「令牌」、F9）
- **P6M-P1-5　握手闸门，不允许运行中静默降级。** 卡上写明支持反问时：握手发生在 `session/new` 期间的，握手完成前不发 prompt；握手是懒加载的（Z2 分支），宿主收到合法 `initialize` 和 `tools/list` 之前，只要模型尝试调用 ask，就判本次反问不可用，并在结果和群里标明。两种情况都不扣额外费用，也不在运行中把卡偷偷改成 C。
- **P6M-P1-6　按 CLI 版本准入。** 只有 L6a-A 通过之后，`QODER_1_1_96_ADMISSION.meta.askSupported` 才能改为 true，并补上 evidenceRef。CLI 升级就自动回落 C，直到新版本重新取证。
- **P6M-P1-7　预算与复核分开。** L6a-A 的 1 次真机调用单独审批，不占 L9 的 4 次。L6a-R 的「单工具 MCP 例外」复核对象从 stdio 改为 A1 的服务、sb 增量和权限放行规则；复核员须与 L6a-A 的写手异厂。

### P2：建议

- **P6M-P2-1　记录否决 B 的理由**（2.3）：macOS 不能完全静态链接 libSystem；B 仍需出沙盒的 IPC；工具链和签名成本高；`mcp_*` 未知照旧存在。以后如果有人重提 B，先对照这几条。
- **P6M-P2-2　R9-P6 交付里的 A2**（复用 `PROXY_PORT` 按路径路由）不纳入本次候选。它会把 MCP 信任域混进已经验收的域代理（`r9-proxy 54/54`），而且 Qoder 的 MCP 客户端是否经 `HTTP_PROXY` 走代理也没有取证。
- **P6M-P2-3　给问答服务加计数器**，参照 `proxyCounters`：ok、auth_failed、host_rejected、origin_rejected、method_rejected、late_rejected。再加连接数和速率上限，便于 L9 和复核对账。
- **P6M-P2-4　改文案。** A1 启用后，`getSandboxConfirmStatus.sandboxSummary` 里的「禁 Bash/Web/MCP」改成「禁 Bash/Web/外部 MCP（仅 `my_agent_ask` 例外，经 127.0.0.1 单端口）」。`acp.js` 头注释「只允许 0 或 1 个 stdio MCP 服务」随 P1-2 一起更新。
- **P6M-P2-5　处理伪反问。** C 期间，写手输出里出现「请回答……」一类文本时，L8 不提供「回答此问题」入口，只按普通交付文本显示。
- **P6M-P2-6　参数校验。** `gen-profile.js` 对 `MCP_PORT` 的校验要与 `PROXY_PORT` 同等严格（整数、范围、互不相等），并对 sb 规则做单元测试快照。

---

## 六、需要 Muse 决定的事项

1. **是否采纳「推荐 A1、分两段上线，C 为默认和回退，否决 B」。** 采纳的话，按 4.4 修订架构（P1-1），并在 §6 开 L6a-A 行，不放进关键路径。
2. **是否批准 L6a-A 的 1 次受控真机调用**，预算与 L9 分开（P1-7）。
3. **是否确认威胁模型。** 本裁定**不把同 UID 恶意进程列为防御对象**，因为它本来就能读 `~/.qoder-cn/.auth`。防御对象是其他 UID 的本地进程、本机浏览器网页（DNS rebinding 和跨站请求）以及提示注入。如果 Muse 要把同 UID 进程也纳入，A1 和 B 都需要额外设计，比如把令牌交给内核或 Keychain，这已超出本行范围。

## 七、验证说明与未改动确认

- 本行没有跑 `npm test`、`npm run test:integration` 或任何其他命令，因为本行规定只读、不跑命令。现行基线以任务板为准：单测 395/395；集成测试 42 通过、7 跳过；r9-proxy 54/54；宿主探针 64 项 / 290 子项。
- 没有修改：`workers/**`、`scripts/sandbox/**`、`project/**`、`test/**`、`docs/round9-phase2-arch.md`（4.4 只是建议文本，由 Muse 修订）、`.env` 和任何凭证文件（都没有读，也没有写）。
- 本文对 `launcher.js` argv 和 Qoder 日志行为的引用都来自 R9-P6 和 R9-P6B 的交付实录。`launcher.js`、`gen-profile.js`、`session-store.js` 不在本行阅读清单内，没有逐行核对。
