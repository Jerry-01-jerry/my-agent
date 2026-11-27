# R7C-A 交付说明：接入 CodeBuddy / Copilot / Qoder CLI 复核者 + R7B-C O-A

> 任务行：`R7C-A`（Gemini，依据 `tasks/15-round7c.md`）
> 安全边界确认：未读写 `.env` 及任何登录凭据目录（`~/.codebuddy`、`~/.copilot`、`~/.qoder-cn`、`~/.codex` 等）；未执行任何登录/登出操作；未改动三个 CLI 的全局配置；未改动 `workers/codex.js` 写手权限部分。

---

## 一、开工前声明的实际改动文件清单

### 新增文件
- `workers/cli-review-common.js`：CLI 复核适配器共用底座（可信 PATH 与零密钥环境变量白名单、空临时工作目录创建与清理、进程组超时终止、错误归类与脱敏、模型厂商推断、ACP 无副作用登录探测辅助）
- `workers/qoder.js`：Qoder CLI（`qoderclicn`）独立复核适配器与可用性检测
- `workers/codebuddy.js`：CodeBuddy CLI（`codebuddy`）独立复核适配器、模型目录（含倍率，禁用 `space-bunny`）、显式 `--model` 与厂商计算、可用性检测
- `workers/copilot.js`：Copilot CLI（`copilot`）独立复核适配器、MCP/工具禁用、实际输出模型与厂商校验、可用性检测
- `test/round7c.js`：第七轮 C 步单元测试
- `docs/handoff-r7c-a.md`：本交付文件

### 修改文件
- `workers/index.js`：在保持 `UNINTEGRATED_WORKERS` 拦截写手/执行工人分配不变的前提下，新增独立的 `CLI_REVIEWER_CATALOG` / 复核适配器注册接口（不开启写手资格）
- `providers/index.js`：`projectAvailabilityOf` 支持 `qoder`/`codebuddy`/`copilot` 可用性探测，新增 `getCliReviewerStatus` / `getReviewerProvider`
- `providers/quota.js`：将 `qoder`、`codebuddy`、`copilot` 纳入额度服务（`source: 'estimated'` 本地今日次数统计 + 统一冷却/退避状态机）
- `project/run.js`：复核者池按 `DeepSeek Pro → Kimi → Qoder → CodeBuddy → Copilot` 顺序执行；严格校验写手≠复核者厂商（含 CodeBuddy 动态模型厂商与输出实际模型校验、Copilot Auto 输出实际模型非 OpenAI 校验）；更新确认卡复核状态文案
- `config.json`：新增 `reviewers.codebuddyModel`（默认 `"hy4std"`）
- `leader.js`：实现 R7B-C O-A（闲聊已有未派发草案时，新输入命中项目任务意图则在修订结果旁附带提示，并支持 `forceFolderSearch` 直接进入建议卡流程）
- `main.js`：注册 `reviewer:getStatus`、`reviewer:setCodeBuddyModel`、`leader:findFolder` IPC（含 sender/scope 校验），启动与「重新检查」时刷新 CLI 复核者状态，把 `codebuddyModel` 注入项目复核
- `preload.js` / `leader-preload.js`：暴露最小化白名单桥接方法
- `index.html`：左侧栏增加复核 CLI 状态与本地次数「估算」显示（`未安装` / `未登录` / `已就绪` / `状态未知`、`估·今N次` / `耗尽`）及 CodeBuddy 模型与倍率选择下拉框
- `leader.html`：实现 O-A 提示条与「找文件夹」按钮（直达建议卡流程），同步展示扩展后的独立复核状态
- `test/unit.js`：挂载 `test/round7c.js`
- `test/integration.js`：新增 R7C-A 集成回归（含默认跳过、设 `RUN_REAL_CLI=1` 才跑的真实 CLI 复核用例）
- `tasks/BOARD.md`：完成后将 `R7C-A` 状态改为 `待验收`

> 说明：`workers/codex.js` **零改动**。

---

## 二、任务 0：四个 CLI 参数调研实测记录（含顺带记录的 `dsh`）

> 以下均通过 `--help`、子命令 help、ACP `initialize`/`session/new` 及空临时目录极小无工具冒烟实测取得，未触碰任何全局配置或凭据目录。

### 1. Qoder CLI（`qoderclicn` 1.1.96）
- **命令与路径**：`qoderclicn`（`/Users/a1/.local/bin/qoderclicn` → `~/.qoder-cn/bin/qoderclicn/qoderclicn-1.1.96`）
- **非交互模式**：`-p` / `--print`，支持从 `stdin` 读入 prompt；配合 `--no-session-persistence` 不落盘会话历史。
- **输出格式**：`-o json` / `--output-format json`（单行 JSON 对象，核心字段：`type: "result"`, `subtype: "success"`, `is_error`, `result`, `usage`, `modelUsage`, `permission_denials`）。也支持 `stream-json` / `text`。
- **指定工作目录**：`-w <dir>` / `--cwd <dir>`，同时 `spawn(..., { cwd: emptyTmpDir })`。
- **权限 / 只读模式**：`--permission-mode default`（枚举：`default, accept_edits, bypass_permissions, dont_ask, auto`；严禁 `--dangerously-skip-permissions` / `bypass_permissions`）。
- **关闭 MCP 与工具**：
  - 关闭全部 MCP：`--mcp-config '{"mcpServers":{}}' --strict-mcp-config`（`--strict-mcp-config` 明确仅加载 `--mcp-config` 中的服务器，忽略全局/项目 MCP）。
  - 关闭全部内置工具：`--tools ""`（`--help` 明确：`""` to disable all）。
  - 空目录实测通过：退出码 0，耗时约 3.9s，`permission_denials: []`，直接输出严格 JSON。
- **选模型**：`-m <model>` / `--model <model>`。`qoderclicn --list-models` 实测返回：`Auto, Fast, Qwen4-Max, Qwen3.8-Max, Qwen3.8-Flash, DeepSeek-V4-Pro, DeepSeek-Flash, GLM-5.4, GLM-5.3, GLM-5.3-Flash, Kimi-K3.1-Pro, Kimi-K2.8-Preview, Step-5-Preview, MiniMax-M3.1-Flash`。默认复核显式传 `-m Qwen4-Max`（明确阿里 Qwen 厂商）。
- **超时 / 退出码**：CLI 无内置超时 flag，由宿主 `setTimeout` + `detached: true` 进程组 `killProcAndWait` 控制；正常退出 0，错误非 0 或 JSON `is_error: true`。
- **无副作用登录检查**：`qoderclicn status -o json` → 退出码 0，输出 `{"logged_in": true, "version": "1.1.96", ...}`，零模型调用、零配置写入。
- **接入结论**：**可接入复核者**（可完全关闭 MCP 与内置工具，支持显式选模型、JSON 输出与无副作用登录检查）。

### 2. CodeBuddy CLI（`codebuddy` 2.186.0）
- **命令与路径**：`codebuddy`（`/Users/a1/.npm-global/bin/codebuddy`）
- **非交互模式**：`-p` / `--print`，支持从 `stdin` 读入 prompt；配合 `--no-session-persistence` 与 `--max-turns 1`。
- **输出格式**：`--output-format json`（返回 JSON 数组，含 `role: "assistant"` 消息项的 `providerData.model` / `providerData.requestModelId` / `providerData.usage`，以及末项 `type: "result"`, `is_error`, `result`, `permission_denials`）。也支持 `stream-json` / `text`。
- **指定工作目录**：CLI 无 `-C`/`-w` 目录切换参数（`-w` 是 `--worktree`），通过 `spawn(..., { cwd: emptyTmpDir })` 指定空临时目录。
- **权限 / 只读模式**：`--permission-mode default`（严禁 `-y` / `--dangerously-skip-permissions` / `bypassPermissions` / `CODEBUDDY_IS_SANDBOX=1`）。
- **关闭 MCP 与工具**：
  - 关闭全部 MCP：`--mcp-config '{"mcpServers":{}}' --strict-mcp-config`（`--help` 明确：`Use just the MCP servers given by --mcp-config and ignore every other MCP configuration`）。
  - 关闭全部内置工具：`--tools ""`（`--help` 明确：`Use "" to disable all`）。
  - 空目录实测通过：退出码 0，耗时约 3.3s，`providerData.requestModelId: "hy4std"`, `providerData.model: "hy4"`，`permission_denials: []`，直接输出严格 JSON。
- **选模型（会话级，必填）**：`--model <model>`（`--help` 明确：`Model for the current session`，不改全局设置）。支持列表：
  - `hy4std` (0.29x, 腾讯，**复核默认**)
  - `hy4flash-free` (0.00x, 腾讯)
  - `hy4flash` (0.03x, 腾讯)
  - `deepseek-v4.1-flash` (0.11x, DeepSeek)
  - `deepseek-v4-pro` (0.51x, DeepSeek)
  - `glm-5.3` (0.69x, 智谱)
  - `glm-5.3-flash` (0.08x, 智谱)
  - `glm-5.2` (0.79x, 智谱)
  - `minimax-m3.1-flash` (0.08x, MiniMax)
  - `minimax-m2.7` (0.19x, MiniMax)
  - `kimi-k3.1-pro` (0.97x, 月之暗面)
  - `kimi-k3-1` (1.62x, 月之暗面)
  - `kimi-k2.8-preview` (0.77x, 月之暗面)
  - `step-5-preview` (0.33x, 阶跃)
  - `mimo-v2.6-pro` (0.13x, 小米)
  - `space-bunny` (0.08x, 未知 — **按规则禁止选用**)
- **超时 / 退出码**：宿主控制超时并杀进程组；退出码 0 且末项 `is_error === false` 为成功。
- **无副作用登录检查**：`codebuddy doctor` 会交互暂停等待 `Press Enter to continue…`，不宜用于后台检测。改用官方 stdio ACP 握手：`codebuddy --acp --no-session-persistence --strict-mcp-config --mcp-config '{"mcpServers":{}}'`，发送 JSON-RPC `initialize` → `session/new`：
  - 已登录：返回 `result: { sessionId, models, ... }`（零模型推理、不写会话文件）。
  - 未登录（空 `HOME` 实测）：立即返回 `error: {"code":-32000,"message":"Authentication required","data":{"category":"auth"}}`。
- **接入结论**：**可接入复核者**（可完全关闭 MCP 与内置工具，支持会话级显式 `--model` 与实际模型回显，支持无副作用 ACP 登录检测）。

### 3. Copilot CLI（`copilot` 1.0.114）
- **命令与路径**：`copilot`（`/opt/homebrew/bin/copilot`）
- **非交互模式**：`-p ""`（或 `--prompt ""`）+ `stdin` 管道输入（`--help` 与实测均证实支持 piped stdin）；配合 `--stream off --no-ask-user --no-custom-instructions --no-auto-update --disable-client-telemetry --disallow-temp-dir`。
- **输出格式**：`--output-format json`（JSONL 逐行事件流），关键事件：
  - `session.auto_mode_resolved`：`data.chosenModel`（如 `"gpt-5.6-luna"`）
  - `session.mcp_servers_loaded`：`data.servers[]` 每个 MCP 的 `name` 与 `status`
  - `assistant.message`：`data.model`, `data.content`, `data.toolRequests`
  - `session.usage_checkpoint`：`promptCacheBreakState[0].models[model].vendor`、`tool_count`、`tools`、`accountingSnapshot`
  - `result`：`exitCode`, `usage`
- **指定工作目录**：`-C <emptyTmpDir>` + `spawn(..., { cwd: emptyTmpDir })`。注意空临时目录未加入 `trustedFolders`，且不传 `--trust-folder`，因此工作区 MCP 与仓库 hooks 自动跳过。
- **权限 / 只读模式**：非交互 `-p` 模式下凡需审批的工具默认拒绝；显式配合 `--deny-tool`（deny 规则优先级高于一切）且严禁 `--allow-all` / `--allow-all-tools` / `--allow-all-paths` / `--allow-all-urls` / `--yolo` / `--autopilot`。
- **关闭 MCP 与工具（实测验证）**：
  - 环境变量 `COPILOT_PLUGIN_DIR_ONLY=true`（关闭自动插件发现）。
  - 参数：`--disable-builtin-mcps --disable-mcp-server computer-use --disable-mcp-server github-mcp-server --disable-mcp-server WorkIQ --disable-mcp-server browser-use --disable-mcp-server github-copilot-browser`（加上对 `copilot mcp list` 发现的任何其他配置服务器名逐一追加 `--disable-mcp-server <name>`）。
  - 工具彻底置空：`--available-tools __none__` 叠加 `--deny-tool shell --deny-tool write --deny-tool read --deny-tool url --deny-tool computer-use --deny-tool github-mcp-server`。
  - **关键实测差异**：传入 `--available-tools ""` 时 Copilot 仍暴露 21 个内置工具；改为 `--available-tools __none__` 后，JSONL `session.usage_checkpoint` 实测确认 **`tool_count: 0`, `tools: []`**，且 `session.mcp_servers_loaded` 中全部 5 个 MCP（含 `computer-use`、`github-mcp-server`）状态均为 **`disabled`**！
- **选模型与厂商口径**：Student 账号只能 `--model auto`；JSONL 输出中明确给出 `chosenModel` 与 `vendor`（如本次实测 `chosenModel: "gpt-5.6-luna", vendor: "openai"`）。复核适配器据此回传 `actualModel` 与 `actualVendor`：当写手为 GPT（`openai`）且实际模型属于 OpenAI 或厂商不确定时，**程序硬拒绝采纳该复核结果**。
- **超时 / 退出码**：宿主控制超时并杀进程组；`result.exitCode === 0` 为成功。
- **无副作用登录检查**：`copilot --acp --stdio --no-auto-update --disable-client-telemetry --disable-builtin-mcps --disable-mcp-server computer-use --disable-mcp-server github-mcp-server` 发送 `initialize` → `session/new`（已登录立即返回 `result: { sessionId, models, ... }`，随后发送 `session/close` 并退出；未登录返回 JSON-RPC auth 错误或退出码非 0；超时则标记 `unknown` 不报错）。
- **接入结论**：**可接入复核者（末位条件备选）**（实测可彻底关闭 `computer-use` 等全部 MCP 并将内置工具清零，且能从 JSONL 读取真实模型与厂商做异厂硬校验）。

### 4. DSH（DeepSeek Harness `dsh` 0.2.2-rc.5，仅按任务 0 顺带记录参数，本步不写适配器）
- **命令与路径发现**：`~/.local/node-global/bin/dsh` 当前是指向已失效 AppTranslocation 路径的悬空符号链接；应用本体内可执行路径为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`（底层 Node 入口 `.../Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`）。
- **顶层用法**：`dsh [--profile] <name> [options] [app-args...]`
  - 选项：`-V/--version`, `--profile <name>`, `--from-default-profile <name>`, `--patch <path>`, `--dump-config`, `--dump-config-schema`, `--dump-default-config`。
- **非交互模式**：`dsh --profile headless [options] [task...]`（位置参数 `-` 或管道读 stdin；答案输出至 stdout，诊断信息至 stderr）。
- **输出格式**：`--json`（newline-delimited run events JSONL 到 stdout，否则输出最终文本）。
- **会话与权限参数**：
  - `--session-id <id>`：续接已有会话
  - `--permission-mode <preset>`：选择权限预设（如 `workspace-write`）
  - `--approval-policy <policy>`：审批策略（`ask` | `never`）
  - `--add-dir <path>`：在 `workspace-write` 下额外放行绝对物理目录（可重复）
- **MCP / 选模型 / 登录状态**：`dsh --profile headless --help` 未暴露独立 `--mcp-config`、`--model` 或 `login status` 子命令；配置通过 `$DSH_HOME/profiles` 与 `--patch <path>` 覆盖（具体第二批 R7C-D 再核对与设计）。

---

## 三、任务 4：写手预留参数草案（仅设计记录，本步不启用）

> 所有写手资格须在后续单独一步真机验证「读不到家目录与他项目合成标记、仅项目目录可读写、不触发 MCP/越界写」后才可打开。本步 `workers/index.js` 仍把三者留在 `UNINTEGRATED_WORKERS`，`validateRoundPlan` 严禁指派为写手。

### 1. Qoder CLI（`qoderclicn`）写手草案
- **推荐参数**：
  ```text
  qoderclicn -p -o stream-json --no-session-persistence \
    -w <projectRealPath> \
    -m Qwen4-Max \
    --permission-mode accept_edits \
    --tools "Read,Edit,Write,Glob,Grep" \
    --disallowed-tools "Bash,WebFetch,WebSearch" \
    --mcp-config '{"mcpServers":{}}' --strict-mcp-config
  ```
- **能做到**：
  - 彻底关闭所有 MCP（`--mcp-config '{"mcpServers":{}}' --strict-mcp-config`）。
  - 禁用 Shell 与联网工具（`--tools` 白名单 + `--disallowed-tools`），仅保留文件读写工具，避免通过任意 shell 绕过目录约束。
  - 指定模型与工作目录（`-w` + `-m`），不落盘会话历史。
- **目前做不到 / 待后续真机验证**：
  - `qoderclicn` 未提供类似 Codex `permissions.<profile>.filesystem` 的 OS 级 Seatbelt 读取隔离参数；内置 `Read`/`Glob`/`Grep` 工具是否拦截指向家目录或项目外路径的绝对路径/`..` 读取，**尚未真机证明**。若内置读工具不锁死在 `-w` 内，则需外层 macOS `sandbox-exec` 包装并实测登录凭据（`~/.qoder-cn`）在沙箱内是否仍可用。

### 2. CodeBuddy CLI（`codebuddy`）写手草案
- **候选写手模型**（Muse 18:14 指定，按需选择）：`glm-5.3`（0.69x，智谱）、`kimi-k3.1-pro`（0.97x，月之暗面）、`deepseek-v4-pro`（0.51x，DeepSeek）。
- **推荐参数**：
  ```text
  codebuddy -p --output-format stream-json --no-session-persistence \
    --model <glm-5.3 | kimi-k3.1-pro | deepseek-v4-pro> \
    --permission-mode acceptEdits \
    --tools "Read,Edit,Write,Glob,Grep" \
    --disallowedTools "Bash,WebFetch,WebSearch" \
    --mcp-config '{"mcpServers":{}}' --strict-mcp-config \
    --max-turns 20
  # spawn cwd = <projectRealPath>
  ```
- **能做到**：
  - 每次调用显式 `--model`，不改全局设置，按模型精确归属厂商。
  - 彻底关闭全部 MCP（`--mcp-config '{"mcpServers":{}}' --strict-mcp-config`）。
  - 限制内置工具白名单（`--tools` 仅文件读写，去掉 `Bash`/联网工具），避免任意 shell 执行。
- **目前做不到 / 待后续真机验证**：
  - 同样缺少类似 Codex `permissions.<profile>.filesystem` 的本地 OS 级读取白名单（`--sandbox` 为 Docker/Podman 容器或 E2B 云沙箱，不直接等价于本机 Seatbelt 只读白名单）。
  - 实测发现 `--output-format json` 下其内部系统提示会引用 `~/.codebuddy/projects/.../memory` 路径；需在后续写手步骤实测关闭 `Bash` 后内置 `Read` 工具能否读家目录/项目外路径，以及外层 `sandbox-exec` 包装下的兼容性。

### 3. Copilot CLI（`copilot`）写手草案
- **推荐参数**：
  ```text
  COPILOT_PLUGIN_DIR_ONLY=true COPILOT_DISABLE_LOGIN_SHELL_ENV=true \
  copilot -C <projectRealPath> -p "" --output-format json --stream off \
    --model auto \
    --disable-builtin-mcps \
    --disable-mcp-server computer-use --disable-mcp-server github-mcp-server \
    --disallow-temp-dir --no-ask-user --no-custom-instructions --no-auto-update \
    --disable-client-telemetry \
    --available-tools view apply_patch edit create rg glob \
    --allow-tool 'write(<projectRealPath>/**)' \
    --deny-tool 'shell' --deny-tool 'url' --deny-tool 'computer-use' \
    --deny-tool 'write(**/.env)' --deny-tool 'write(**/.git/**)' \
    --deny-tool 'read(**/.env)' --deny-tool 'read(~/.ssh/**)'
  ```
- **能做到**：
  - 彻底关闭 `computer-use` 与全部 MCP；禁掉 `shell` 与 `url`；`--disallow-temp-dir` 关闭 `/tmp` 自动访问；文件默认限制在工作目录（`-C`），不传 `--allow-all-paths` / `--allow-all` / `--yolo`；并支持 `--sandbox`（macOS Seatbelt MXC，针对 shell 命令）。
- **目前做不到 / 待后续真机验证**：
  - `copilot help sandbox` 明确注明「Built-in file edits aren't OS-sandboxed, but still follow the same policy on a best-effort basis」，且 `--sandbox` 的 `userPolicy.filesystem` 需写入 `~/.copilot/settings.json`（与「不改全局配置」冲突，除非确认支持会话级 `--config`/临时 `COPILOT_HOME` 且不影响钥匙串登录）。
  - Student 账号只能 `--model auto`，无法锁定写手厂商，需写后按实际输出模型动态计算写手厂商再排重选复核者。

### 4. DSH（`dsh`，第二批 R7C-D 备用写手草案参考）
- **初步参数方向**：
  `dsh --profile headless --json --permission-mode workspace-write --approval-policy never -`（`cwd = <projectRealPath>`，不传 `--add-dir`）。
- **待第二批核对**：`workspace-write` 预设是否具备 OS 级只读隔离、能否在会话级关闭外部 MCP、以及如何解决 `~/.local/node-global/bin/dsh` 悬空链接问题。

---

## 四、实现摘要与测试结果

### 实现摘要
1. **三个独立复核适配器（任务 1）**：
   - 新增 `workers/cli-review-common.js`、`workers/qoder.js`、`workers/codebuddy.js`、`workers/copilot.js`。
   - 统一约束：每次复核在全新空临时目录执行并于 `finally` 清理；仅通过 `stdin` 接收与现有复核者一致的脱敏 diff + 程序测试结果 + 验收条目；子进程 `env` 严格从空环境白名单构造（零 API key / token / 代理 / `NODE_OPTIONS`）；`detached: true` 超时或取消时整组终止；严禁 `--yolo` / `--dangerously-skip-permissions` / `--allow-all`。
   - MCP 与工具拦截：Qoder 与 CodeBuddy 使用 `--tools "" --mcp-config '{"mcpServers":{}}' --strict-mcp-config --no-session-persistence`；Copilot 使用 `COPILOT_PLUGIN_DIR_ONLY=true --disable-builtin-mcps --disable-mcp-server <含 computer-use 与 mcp list 全部项> --available-tools __none__ --deny-tool ... --disallow-temp-dir`，且输出 JSONL 若检测到任意 MCP 非 `disabled` 或出现工具调用直接拒收（`TOOLS_UNSUPPORTED`）。
   - CodeBuddy 会话级显式 `--model <id>`（默认 `hy4std`，0.29x，腾讯），内置 15 个允许模型与积分倍率表，严禁 `space-bunny`；厂商按请求模型与实际回显模型双重核验。
2. **复核者池与额度面板（任务 2 & 任务 3）**：
   - `project/run.js` `runIndependentReview` 按 `DeepSeek Pro → Kimi → Qoder → CodeBuddy → Copilot` 顺序执行，遵守写手≠复核者厂商；Copilot Auto 若实际输出模型属于 OpenAI 或厂商不确定则硬拒收（`SAME_VENDOR_REVIEWER`），仅当确认实际模型非写手同厂时采纳。
   - `workers/index.js` 保持三者在 `UNINTEGRATED_WORKERS` 中，仅通过独立 `CLI_REVIEWER_CATALOG` 提供复核能力，写手资格未打开，`workers/codex.js` 零改动。
   - `providers/quota.js` 纳入 `qoder` / `codebuddy` / `copilot`（`source: 'estimated'` 本地今日调用计数 + 统一冷却/退避状态机）。
   - 启动时与「重新检查」执行无副作用可用性检测（Qoder `status -o json`、CodeBuddy/Copilot stdio ACP `initialize` + `session/new`），在左侧栏「复核 CLI」区展示 `已就绪` / `未安装` / `未登录` / `状态未知`、`估·今N次` / `耗尽`，并提供 CodeBuddy 模型倍率下拉框（写入 `config.json`，不改 CLI 全局配置）。
3. **R7B-C O-A（任务 5）**：
   - `leader.js` 在闲聊空间已有未派发草案时，若新输入命中 `isProjectWorkIntent(text)`，保留修订路径并在修订结果旁附带提示「这像是一个项目任务；要换到项目文件夹执行，请先重置负责人或点『找文件夹』」及 `findFolder` 入口。
   - `leader.html` 展示该提示条与「找文件夹」按钮，点击通过 `leader:findFolder` 直接走建议卡流程，确认前零写入、零工人调用。

### 测试结果
- `npm test`：**122 passed, 0 failed**（含新增 `test/round7c.js` R7C-T1 至 R7C-T5 全部回归，及既有全部 R1–R7B 单测）。
- `npm run test:integration`（默认跳过真实 CLI 与真实 Codex）：**36 passed, 0 failed, 2 skipped**（含新增 R7C-A 左侧栏 CLI 复核状态/倍率下拉/禁用 `space-bunny` + O-A 提示与「找文件夹」直达建议卡集成用例；`RUN_REAL_CODEX=1` 与 `RUN_REAL_CLI=1` 均默认跳过）。
- `RUN_REAL_CLI=1 npm run test:integration`（真机实测 Qoder / CodeBuddy / Copilot 可用性与真实独立复核）：**37 passed, 0 failed, 1 skipped**（Qoder `Qwen4-Max`、CodeBuddy `hy4std` 均真实复核通过；Copilot Auto 按实际输出模型完成异厂核验/OpenAI 拒收；无残留子进程）。

### 剩余观察 / 边界说明
- `workers/codex.js` 零改动；三个 CLI 的全局配置零改动；未读写 `.env` 或任何凭据目录。
- 写手预留参数草案仅记录于第三节，未启用写手资格；后续需按 R7-G/R7-H 标准真机证明读取隔离后再独立放开。

