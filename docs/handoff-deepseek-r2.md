# DeepSeek 第二轮交接（B · Codex CLI 版 openai provider）（2026-11-22）

任务 B：按 docs/architecture.md §CLI（A 已写完，53–79 行）实现 GPT 走本机 Codex CLI 的 openai provider，保留 API key 版开关；补 openai CLI 单测（假 codex 脚本）；跑两套测试。

结论：已完成。`providers/openai.js` 整体重写为「CLI 主 + API 备选」，接线全部到位。单测 26/26、集成 11/11 通过。

## 一、实现要点

### providers/openai.js（整文件重写）
- 传输开关 `transport()`：读 `OPENAI_TRANSPORT`，默认 `cli`；`api` 切回 OpenAI 兼容 HTTP（旧路径，`OPENAI_BASE_URL`/`OPENAI_MODEL`/`max_completion_tokens` 覆盖保留）。
- `chatCli(messages, options)`：`spawn(codex, ['exec','--json','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only','--disable','shell_tool','--disable','unified_exec','-c','web_search="disabled"','-'])`；`cwd` 空临时目录；`env=cliEnv()` 只透传 PATH/HOME/CODEX_HOME/代理（不泄漏应用密钥）；`stdin` = 固定提示 + 每条消息一行 `JSON {role,content}` 写完即关；`stdout` 按 `\n` 拆 JSONL、半行缓冲、`close` 时解析剩半行。
- 事件判定顺序：`turn.failed` 终态错误 → `mapCliError`；无任何事件 / 无 `turn.completed` / 正文为空 → `BAD_RESPONSE`；退出码非 0 → `CLI_FAILED`；成功取**最后一条** `item.completed` 且 `item.type==='agent_message'` 的 `text`，`onDelta` 至多一次。
- `mapCliError`：401/unauthorized/not logged in/missing bearer/authentication/session → `AUTH`；rate limit/throttl → `RATE_LIMIT`；insufficient_quota/usage limit/quota/billing/balance → `QUOTA`；其余 → `CLI_FAILED`。
- `getAvailability()`：`api` → `{authKind:'apiKey', available: env.hasKey(OPENAI_API_KEY)}`；`cli` → `findCodexBinary()` 为 null → `{available:false, error:'CLI_NOT_FOUND'}`，否则 `loginStatus()`（`spawn('codex',['login','status'])` 3s 超时）→ 已登录 `available:true`、未登录 `available:false,error:'AUTH'`、超时/未知 `available:null`。
- `supportsToolCalls:false`；`rejectsTools`：带 `tools` 或历史有 tool 角色/assistant.tool_calls → `TOOLS_UNSUPPORTED`。
- 超时默认 60000ms / `options.timeoutMs` / `signal`；`settle` 一次，回收先 `SIGTERM` 进程组、2s 后 `SIGKILL`；丢弃迟到输出。

### 接线
- providers/chat-completions.js：`ErrorCode` 补 `CLI_NOT_FOUND / CLI_FAILED / TOOLS_UNSUPPORTED`。
- providers/index.js：`hasKey` / `getProviderStatus` / 新增 `availabilityOf` 全部改异步。`getProviderStatus` 返回 `{id,label,authKind,availability('ready'|'unavailable'|'unknown'),error?,keyEnv?(仅 apiKey),hasKey(兼容布尔)}`。
- router.js：导出 `detectLocal(text)`。
- main.js：预检改 `await availabilityOf()`（GPT 按 CLI 登录态、其余按 key）；工具门控 `supportsToolCalls!==false`；GPT+本地文件意图 → 回退 DeepSeek 并提示「GPT 的 CLI 模式无法调用文件工具」；`ERROR_TEXT` 补 3 项；`availUnavailableText` 给 CLI 专属文案（未登录→`codex login`、缺二进制→装 codex）。
- index.html：`authKind:'cli'` 分支（GPT 不再有 keyEnv），标题/黄条/提示不显示「undefined」，GPT 不可用提示「在终端运行 codex login」。
- .env.example：4 个 HTTP key（DEEPSEEK/MOONSHOT/GEMINI/DOUBAO）+ 注释块说明 GPT 走 Codex、以及 `OPENAI_TRANSPORT=api` 切换。
- test/integration.js：setup 加 `process.env.OPENAI_TRANSPORT='api'`，让既有 3 条 GPT 断言继续对着假 HTTP 服务跑（CLI 路径由单测假 codex 覆盖）。

## 二、改了哪些文件

| 文件 | 改动 |
| --- | --- |
| providers/openai.js | 整文件重写：Codex CLI 主路径 + API 备选 + 可用性/错误映射 |
| providers/chat-completions.js | ErrorCode +3（CLI_NOT_FOUND/CLI_FAILED/TOOLS_UNSUPPORTED） |
| providers/index.js | 异步 availabilityOf/hasKey/getProviderStatus，新状态契约 |
| router.js | 导出 detectLocal |
| main.js | 异步预检、工具门控、GPT 本地文件回退、错误文案 |
| index.html | cli authKind 分支，去掉 GPT 的 keyEnv 假设 |
| .env.example | 4 key + OPENAI_TRANSPORT 说明 |
| test/unit.js | 新增 6 条 openai CLI 用例（假 codex 二进制） |
| test/integration.js | setup 加 OPENAI_TRANSPORT=api |

未动：preload.js（IPC 名未变，返回形状在 index/main 里变）、tools.js、config.json、deepseek.js、providers/deepseek/kimi/gemini/doubao.js。

## 三、测试结果

- `npm test`（node test/unit.js）：**26/26 通过**。新增 openai CLI 段（假 `codex` 二进制，配置写脚本同目录 JSON）：成功路径取最后一条 agent_message / stdin 固定提示+角色顺序 / 半行 JSONL 切包 / `turn.failed` 401→AUTH（退出码 0 也判失败）/ 带 tools→TOOLS_UNSUPPORTED / 缺二进制→CLI_NOT_FOUND / 超时→TIMEOUT（进程被回收）/ getAvailability 登录态 + index.hasKey/getProviderStatus 异步。
- `npm run test:integration`（electron test/integration.js）：**11/11 通过**。注意：本沙箱预设 `ELECTRON_RUN_AS_NODE=1` 会让 electron 当纯 Node 跑、`require('electron')` 变路径字符串；先 `unset ELECTRON_RUN_AS_NODE` 再跑即可。真机直接 `npm run test:integration`。
- `npm start`：无 key 且 codex 未登录时界面锁输入并提示（前端负责渲染）；本沙箱同样受 `ELECTRON_RUN_AS_NODE` 限制，真机正常开窗。

## 四、与真实 CLI 的差异 / 留待事项

1. **`codex exec -` 的 stdin 是原始 prompt 文本，不是 JSON 会话**。架构 §CLI 写「JSON 序列化角色文本」，B 照架构实现（固定提示 + 每消息一行 JSON）。真实 CLI 把它当纯文本读、照样能答，但「角色顺序」严格意义上只是文本约定，不是结构化会话。若要严格对齐真实 CLI 的会话语义，需 A 改架构后 B 再调 stdin 序列化。
2. **`codex exec` 即使 `turn.failed` 退出码也是 0**：不能用退出码判失败，B 已改为以 `turn.failed` 终态为准（与架构「禁止用退出码 1 推断」一致）。
3. **CLI 凭证不落盘、不读**：只通过 `codex login status` 判断登录态，未读 `~/.codex/auth.json`；`cliEnv()` 白名单过滤避免向子进程泄漏应用自身的 key。
4. **集成测试的 GPT 走 HTTP 假服务**（`OPENAI_TRANSPORT=api`），CLI 真帧补测留给 E（AutoClaw，需用户先 `codex login`）。
5. **GPT 不调工具**：`supportsToolCalls:false`，本地文件意图回退 DeepSeek；历史带 tool 调用时拒绝 `TOOLS_UNSUPPORTED`。
