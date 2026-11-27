# R7C-D 交付说明：DSH 备用写手草案 + AutoClaw 网关复核 + Kiro 复核骨架 + O-1 修复

> 任务行：`R7C-D`（Gemini，依据 `tasks/15-round7c.md` 末尾「Muse 补充（11-24 20:12）」）
> 安全边界确认：未读写 `.env` 及任何登录凭据目录（`$DSH_HOME/profiles`、`~/.openclaw`、`~/.autoclaw`、`~/.codex`、`~/.codebuddy`、`~/.copilot`、`~/.qoder-cn` 等）；未修改或删除 `~/.local/node-global/bin/dsh` 符号链接；未安装 `kiro-cli`；未改动 `workers/codex.js` 写手权限部分；未改动任何 CLI 或桌面应用的全局配置。

---

## 一、开工前声明的实际改动文件清单

### 新增文件
- `workers/dsh.js`：DSH（DeepSeek Harness）备用写手可用性检测（可信 PATH → 应用包内真实路径，识别悬空符号链接但不改链接）与写手参数草案常量/构造器（仅草案，不启用写手资格）
- `workers/autoclaw.js`：AutoClaw / OpenClaw 本机网关独立复核适配器（仅 `127.0.0.1` 白名单主机、拒重定向、超时、仅主进程注入 token、拒绝 `tool_calls`、智谱默认厂商与异厂回显核验、无副作用探测）
- `workers/kiro.js`：Kiro CLI（`kiro-cli`）独立复核适配器骨架与可用性检测（拒绝 IDE `kiro` 启动器、禁止 `--trust-all-tools` / `--trust-workspace`、拒绝工具调用、固定 Claude Sonnet 4.5 / Anthropic 厂商；实际参数标「待 kiro-cli 安装后核实」）
- `test/round7d.js`：R7C-D 单元测试
- `docs/handoff-r7c-d.md`：本交付文件

### 修改文件
- `.env.example`：新增空值配置项 `AUTOCLAW_GATEWAY_TOKEN=` 及说明注释（不读写 `.env`）
- `workers/index.js`：将 `kiro`、`autoclaw` 纳入 `UNINTEGRATED_WORKERS`（保留 `dsh`），并将 `kiro`、`autoclaw` 按 `qoder → codebuddy → kiro → autoclaw → copilot` 顺序注册到 `CLI_REVIEWER_IDS` / `CLI_REVIEWER_CATALOG`（仅 `review` 能力，不开放写手）
- `providers/index.js`：注册 `kiro`、`autoclaw` 复核适配器及 `dsh` 备用写手可用性检测；`loadHostReviewerConfig` 支持主进程读取 `AUTOCLAW_GATEWAY_TOKEN`（及可选端口/模型）；`projectAvailabilityOf`、`getCliReviewerStatus` 与新增 `getBackupWriterStatus` 同步支持
- `providers/quota.js`：`ALL_PROVIDER_IDS` 与 `ESTIMATED_PROVIDER_IDS` 加入 `kiro`、`autoclaw`（本地今日调用估算 + 统一冷却/退避状态机）
- `project/run.js`：复核池顺序更新为 `DeepSeek Pro → Kimi → Qoder → CodeBuddy → Kiro → AutoClaw → Copilot`；`computeReviewerStatus` / `sanitizeDraft` 同步支持 `kiro`、`autoclaw` 并通过 `onReviewerAvailabilityObserved` 回调把草稿实算可用性同步推送给面板（修 R7C-C O-1）；`resolveAllHostSecrets` 包含 AutoClaw 网关 token
- `leader.js`：向 `createProjectManager` 透传 `onReviewerAvailabilityObserved`
- `main.js`：`collectKnownSecrets` 包含 AutoClaw token；`refreshCliReviewerStatus` / `buildReviewerStatusDto` 加入 `kiro`、`autoclaw` 与 `backupWriters`（DSH）；实现 `syncCliReviewerStatusFromObserved` 广播 `reviewer:update`（修 R7C-C O-1）
- `index.html`：左侧栏「复核 CLI」区加入 `Kiro`、`AutoClaw`，新增「备用写手」区展示 `DSH`（含「链接失效，已用应用内路径」）；实现 O-1「状态未知」旁显示可点击的「点刷新重新检测」
- `leader.html`：更新 `PROVIDER_LABEL` 与确认卡默认复核链文案
- `test/unit.js`：挂载 `test/round7d.js`
- `test/integration.js`：新增 R7C-D 集成回归（左侧栏展示新成员与 DSH 悬空链接文案、O-1 状态未知提示与草稿实算同步刷新面板；真实 CLI 检测用例默认跳过、设 `RUN_REAL_CLI=1` 才跑）
- `tasks/BOARD.md`：完成后将 `R7C-D` 状态改为 `待验收`

> 说明：`workers/codex.js` **零改动**。

---

## 二、D1：DSH 备用写手参数调研与草案（不启用写手资格）

### 1. 本机悬空符号链接实测核对（只读 `ls -l`，未修改或删除）
- `~/.local/node-global/bin/dsh` → `/Users/a1/.local/node-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js`
- `~/.local/node-global/lib/node_modules/@deepseek-ai/dsh` → `/private/var/folders/.../T/AppTranslocation/.../DeepSeekWhaleFloat.app/.../@deepseek-ai/dsh`（已失效的 macOS AppTranslocation 临时路径，属于二级悬空符号链接）。
- 真实可执行文件：`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`（实测 `--version` 输出 `0.2.2-rc.5`）。
- 可用性检测策略：按「可信 PATH（含 `~/.local/node-global/bin`、`~/.local/bin` 等）→ `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`」顺序探测；遇悬空链接记录 `danglingSymlink: true` 并回退应用包内真实路径，在空临时目录配合临时 `DSH_HOME` 运行 `--version` 确认可执行（零模型调用、不读用户 `$DSH_HOME/profiles`），面板显示「**链接失效，已用应用内路径**」。

### 2. CLI 参数调研实测记录（`--help`、`--profile headless --help` 及空临时 `DSH_HOME` 下 `--dump-default-config`）
- **顶层入口**：`dsh [--profile] <name> [options] [app-args...]`
  - 选项：`-V/--version`、`--profile <name>`、`--from-default-profile <name>`、`--patch <path>`（可重复，会话级叠加 YAML 补丁层，不改用户 `$DSH_HOME/profiles`）、`--dump-config`、`--dump-config-schema`、`--dump-default-config`。
- **无交互调用**：`dsh --profile headless [options] [task...]`；传 `-` 或管道从 `stdin` 读入任务，最终回复写 `stdout`，诊断信息写 `stderr`。
- **JSON 输出**：`--json`（输出 newline-delimited run events JSONL 到 `stdout`）。
- **工作目录**：无独立 `-C`/`-w` 选项，通过 `spawn(..., { cwd: projectRealPath })` 指定，配置中 `sandbox-policy.config.workspaceRoot` 绑定 `process.cwd()`。
- **权限预设与审批策略**：
  - `--permission-mode <preset>`：支持 `read-only`、`workspace-write`、`danger-full-access`（严禁 `danger-full-access`）。
  - `--approval-policy <policy>`：`ask` | `never`。
  - `--add-dir <path>`：在 `workspace-write` 下额外放行物理目录（写手模式禁止传项目外目录）。
- **能否关闭 MCP / 工具 / 联网 / 遥测**：
  - `headless` 无独立 `--tools`/`--mcp-config` 命令行开关，但底层是插件叠层架构（`@deepseek-ai/dsh-headless`），内置插件含 `mcp-resources`、`tool-web`、`web-fetch-http`、`tool-bash`、`tool-subagent`、`tool-agent-team`、`tool-workflow`、`session-telemetry-otel` 等。
  - 可通过会话级 `--patch <tmpOverlayYml>` 将 `mcp-resources`、`tool-web`、`tool-bash`、`tool-subagent`、`tool-agent-team`、`tool-workflow`、`session-telemetry-otel` 等置为 `disabled: true`，**不改动用户 `$DSH_HOME/profiles` 全局配置**。
- **能否选模型**：无独立 `--model` CLI 标志；可通过 `--patch` 覆盖 `agent-default-model` 插件的 `config.model`（默认模板为 `deepseek-official` / `deepseek-flash`）。
- **无副作用登录检查**：`dsh` 未提供 `status` / `login status` 子命令；且 `headless` 默认模板中 `authorization`、`deepseek-account`、`credentials` 均默认为 `disabled: true`。因此目前无副作用检测仅能验证二进制存在与 `--version` 可运行，无法无副作用确认登录态。

### 3. DSH 写手参数草案（仅设计记录，**未启用写手资格**）
- **推荐草案调用方式**：
  ```text
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
    --profile headless \
    --patch <sessionTmpOverlayYaml> \
    --json \
    --permission-mode workspace-write \
    --approval-policy never \
    -
  # spawn cwd = <projectRealPath>（不传 --add-dir，提示词走 stdin）
  ```
  其中 `<sessionTmpOverlayYaml>`（运行期生成在临时目录，用完即删，不改全局配置）显式禁用：`mcp-resources`、`tool-web`、`web`、`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-subagent`、`tool-subagent-fork`、`tool-agent-team`、`tool-workflow`、`session-telemetry-otel`，并可指定写手模型。
- **能做到**：
  - 无交互执行 + JSONL 结构化输出 + `stdin` 传指令。
  - `workspace-write` 限制写入根为 `process.cwd()`（项目目录），且可通过会话级 `--patch` 关闭 MCP、联网、Shell、子代理与遥测，不改全局配置。
- **目前做不到 / 启用前必须真机验证的阻塞项**：
  1. **读取隔离未证明**：DSH 未暴露类似 Codex `permissions.<profile>.filesystem`（`:root = none`）的 OS 级 Seatbelt 读白名单参数，`fs-observation-policy` 默认 `disabled: true`；`tool-fs` / `tool-fs-search` 是否拦截家目录或他项目绝对路径/`..` 读取尚未真机验证。
  2. **无头认证路径未核实**：`headless` 默认模板禁用了桌面账户/凭据插件；在零 API key 子进程 env 下能否复用本机登录态尚未验证（按安全红线绝不把 `DEEPSEEK_API_KEY` 塞进写手子进程 env）。
  3. **无无副作用登录检查命令**：无法在派发前确认已登录。
- **厂商与异厂复核联动规则**：
  - DSH 厂商 = **DeepSeek (`deepseek`)**。
  - 若未来启用 DSH 作为写手，独立复核池**严禁选用 DeepSeek Pro（同厂）**，且 **CodeBuddy 不得选用任何 `deepseek*` 模型**（如 `deepseek-v4-pro`、`deepseek-v4.1-flash`）；复核池须自动跳过 DeepSeek Pro，按 `Kimi → Qoder → CodeBuddy（非 deepseek* 模型，如 hy4std）→ Kiro → AutoClaw → Copilot` 顺序执行。
- **当前状态**：`dsh` 保留在 `UNINTEGRATED_WORKERS`，`validateRoundPlan` 严禁指派其为写手。

---

## 三、D2：AutoClaw 网关复核者（OpenClaw）官方文档调研与设计

### 1. 官方文档依据与原文要点
- **官方文档链接**：
  - OpenClaw OpenAI-Compatible HTTP API：`https://docs.openclaw.ai/gateway/openai-http-api`
  - OpenClaw Gateway Configuration / Security：`https://docs.openclaw.ai/gateway`
- **核实要点**：
  1. **本机网关与端口**：存在。OpenClaw Gateway（AutoClaw 桌面端底层封装的同款网关）默认监听本机回环地址 **`127.0.0.1`**，默认端口 **`18789`**（单端口复用 WebSocket 与 HTTP）。
  2. **接口形式**：提供标准 OpenAI 兼容 HTTP 接口：
     - `POST http://127.0.0.1:18789/v1/chat/completions`（默认关闭，需用户在 `~/.openclaw/openclaw.json` 中显式启用 `gateway.http.endpoints.chatCompletions.enabled: true`）
     - `GET http://127.0.0.1:18789/v1/models`（轻量无推理探活与鉴权校验）
     - 通过 `model`（如 `openclaw/default` 或 `openclaw:<agent-id>`）或 `x-openclaw-agent-id` 头指定目标智能体。
  3. **认证方式**：遵循 `gateway.auth.mode`（默认共享密钥 `token` 模式），HTTP 请求头传 `Authorization: Bearer <token>`（对应服务端 `gateway.auth.token` 或 `OPENCLAW_GATEWAY_TOKEN`）。
  4. **能否关闭工具/技能做纯文本对话（重要安全边界）**：
     - 官方文档明确警示：`POST /v1/chat/completions` 走标准 `openclaw agent` 执行路径，继承目标智能体已配置的工具与权限；使用共享密钥 Bearer Token 鉴权时，网关会忽略客户端 `x-openclaw-scopes` 头并赋予完整 operator 权限，**官方协议未提供纯单次请求级别的强制关停服务端所有工具/技能开关**。
     - 本适配器采取双层防护：① 请求体显式发送 `tool_choice: "none"` 且不声明 `tools`，并在响应解析时**硬拒收任何含 `tool_calls` / `function_call` 的返回**（`TOOLS_UNSUPPORTED`）；② 建议老板在 OpenClaw 侧为复核单独配一个无工具/禁自动加载技能的只读 agent（`tools.deny: ["*"]`、`skills.autoLoad: false`），通过可选 `AUTOCLAW_GATEWAY_MODEL=openclaw:<agent-id>` 指向该纯文本 agent。程序自身绝不修改 `~/.openclaw/openclaw.json`。
- **接入结论**：**官方文档明确完整，可按安全边界接入为独立复核者**（顺序位于 Kiro 之后、Copilot 之前）。

### 2. 安全约束与厂商口径
- **仅主进程 Token**：`.env.example` 新增空值 `AUTOCLAW_GATEWAY_TOKEN=`；程序不读 AutoClaw/OpenClaw 配置目录，token 仅由主进程 `loadHostReviewerConfig` 注入内存 HTTP 请求，绝不进子进程 env、日志、renderer、报告或磁盘。未填 token → 面板显示「**未配置**」且自动跳过，发 0 请求。
- **网络白名单**：严格锁定 `http://127.0.0.1:<port>/v1/...`（默认 18789），拒绝任何非 `127.0.0.1` 主机与非 `http:` 协议；`redirect: 'error'` 且拒绝 3xx 响应；带超时与 `AbortSignal` 取消。
- **厂商判定**：默认厂商 = **智谱 (`zhipu`)**；当回显模型为空、为 `auto` 或为 `openclaw*`/`autoclaw*`/`glm*` 时按 `zhipu` 计；若回显模型显式暴露为其他厂商（如 `gpt-*` / `openai/*` / `claude-*` / `deepseek-*`），按实际厂商计并在与写手同厂时拒收；若回显为无法识别的非智谱/非 Auto 模型名，则记为 `uncertain` 并按 Copilot 规则严格核验拒收。

---

## 四、D3：Kiro 复核者骨架（条件接入，未安装）

- **本机核实**：终端 `command -v kiro-cli` 返回未找到（仅装有 Kiro.app，按任务要求**未安装 `kiro-cli`**）。
- **官方文档依据**（`https://kiro.dev` CLI headless 文档）：
  - 命令名严格为 `kiro-cli`（适配器显式拒绝指向 IDE 启动器 `kiro`）。
  - 非交互模式：`kiro-cli chat --no-interactive --model <显式模型> --output-format stream-json --trust-tools=`（所有实际参数标注「**待 kiro-cli 安装后核实**」）。
  - 严禁 `--trust-all-tools` / `--trust-workspace` / `shell` / `write` 等危险参数，参数构造器硬抛错拦截。
  - 若 `stream-json` 输出中出现任何工具调用/权限请求事件，直接拒收（`TOOLS_UNSUPPORTED`）。
  - 厂商 = **Anthropic (`anthropic`)**，固定模型 **`claude-sonnet-4.5`**；复核池顺序位于 **CodeBuddy 之后、AutoClaw 之前**。
  - 未安装时可用性检测返回 `CLI_NOT_FOUND`，面板显示「**未安装**」并自动跳过。

---

## 五、实现摘要与测试结果

### 实现摘要
1. **D1（DSH 备用写手检测 + 草案，`workers/dsh.js`）**：
   - 按「可信 PATH（含 `~/.local/node-global/bin`）→ 应用包内真实路径 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`」顺序探测，识别悬空符号链接且**不修改或删除符号链接**。
   - 无副作用探活：在空临时目录 + 隔离临时 `DSH_HOME` 下仅运行 `--version`，零密钥 env，不触碰用户 `$DSH_HOME/profiles` 或凭据；面板显示「**链接失效，已用应用内路径**」。
   - 本机实测验证：`findDshBinary()` 返回 `danglingSymlink: true, source: "app_bundle"`，`getDshAvailability()` 返回 `available: true, version: "0.2.2-rc.5", statusText: "链接失效，已用应用内路径", writerEnabled: false`；`~/.local/node-global/bin/dsh` 链接保持原样未改动。
   - `dsh` 仍保留在 `UNINTEGRATED_WORKERS`，`validateRoundPlan` 严禁派发为写手；参数草案及未来写手=DeepSeek 时的异厂复核排除规则（跳过 DeepSeek Pro 与 CodeBuddy `deepseek*` 模型）已写入 `DSH_WRITER_DRAFT_SPEC` 与本文件第二节。
2. **D2（AutoClaw / OpenClaw 本机网关复核者，`workers/autoclaw.js`）**：
   - 依据官方文档 `https://docs.openclaw.ai/gateway/openai-http-api`（默认端口 `18789`、`POST /v1/chat/completions`、`GET /v1/models`、Bearer Token 鉴权）接入为独立复核者。
   - 安全边界：仅允许 `http://127.0.0.1:<port>/...` 白名单主机；`redirect: 'error'` + 3xx 与 `err.cause` 重定向硬拦截；请求带 `tool_choice: "none"` 且不传 `tools`，响应含 `tool_calls` / `function_call` 一律拒收（`TOOLS_UNSUPPORTED`）；仅主进程通过 `loadHostReviewerConfig` 注入 `AUTOCLAW_GATEWAY_TOKEN`（`.env.example` 已加空值行），绝不进子进程 env、日志、renderer、报告或磁盘。
   - 未配置 token 时发 0 请求，面板显示「**未配置**」并自动跳过；默认厂商 = 智谱（`zhipu`），回显他厂模型（如 `openai/gpt-*`）或无法识别的非智谱模型时按实际厂商 / `uncertain` 硬拒收。
3. **D3（Kiro CLI 复核者骨架与检测，`workers/kiro.js`）**：
   - 仅认 `kiro-cli`，硬拒绝 IDE 启动器 `kiro`；本机实测未安装 → `CLI_NOT_FOUND`，面板显示「**未安装**」并自动跳过（未安装 `kiro-cli`）。
   - 骨架参数 `kiro-cli chat --no-interactive --model claude-sonnet-4.5 --output-format stream-json --trust-tools=`（标注「**待 kiro-cli 安装后核实**」），硬禁止 `--trust-all-tools` / `--trust-workspace` / 非只读工具；假 `stream-json` 输出单测覆盖 pass 解析（Anthropic 厂商）、工具调用拒收、鉴权/trust-all 报错拦截、空临时目录与零密钥 env（阻断 `KIRO_API_KEY`）。
   - `kiro`、`autoclaw` 均纳入 `UNINTEGRATED_WORKERS`，禁止作为写手。
4. **复核池、确认卡、面板与 R7C-C O-1 修复**：
   - 复核池顺序更新为：`DeepSeek Pro → Kimi → Qoder → CodeBuddy → Kiro → AutoClaw → Copilot`；`providers/quota.js` 纳入 `kiro` / `autoclaw` 本地今日次数估算与统一冷却状态机；确认卡文案同步更新。
   - 左侧栏「复核 CLI」区新增 `Kiro`、`AutoClaw`，下方新增「备用写手」区展示 `DSH (未启用)` 及悬空链接回退文案。
   - **R7C-C O-1 修复**：① 面板状态为「状态未知」时，旁边显示可点击按钮「**点刷新重新检测**」；② `project/run.js` `computeReviewerStatus()` 新增 `onReviewerAvailabilityObserved` 回调，主进程 `syncCliReviewerStatusFromObserved` 在生成/刷新项目草稿时将实算可用性即时写入缓存并广播 `reviewer:update` 同步刷新面板。

### 测试结果
- `npm test`：**127 passed, 0 failed**（含新增 `test/round7d.js` R7C-D1 至 R7C-D4 全部回归，及既有全部 R1–R7C 单测）。
- `npm run test:integration`（默认跳过真实 Codex 与真实 CLI）：**37 passed, 0 failed, 3 skipped**（含新增 R7C-D 集成用例：面板展示 Kiro/AutoClaw/DSH 悬空链接文案 + O-1「状态未知」旁「点刷新重新检测」+ 项目草稿实算同步推送刷新面板；`RUN_REAL_CODEX=1` 1 条与 `RUN_REAL_CLI=1` 2 条均默认跳过）。

### 安全与边界核对
- `workers/codex.js` **零改动**（写手 permissions profile 保持不变）。
- 未读写 `.env` 或任何凭据/配置目录；未改动任何 CLI 或桌面应用的全局配置；未修改或删除 `~/.local/node-global/bin/dsh` 符号链接；未安装 `kiro-cli`。
- O-2、O-3 按要求未改。
