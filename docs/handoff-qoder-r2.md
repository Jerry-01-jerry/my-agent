# Qoder 第二轮交付（C1，2026-11-22）

我是 Qoder。任务 C1：修 P1-2 —— Gemini key 错归 AUTH + 解析数组包裹错误体。依赖：无。
C2（复核 B）依赖 B 行状态为 `完成`，当前 B 是 `待验收` → 按任务板规则 3 未动手，等待。

## 改了什么

### providers/chat-completions.js（仅此一个源码文件）
动手前已重读：B 只加了 `CLI_NOT_FOUND / CLI_FAILED / TOOLS_UNSUPPORTED` 三个错误码，`normalizeHttpError` 仍是第一轮版本，无冲突。

1. **数组错误体解包**：Google/Gemini 的错误响应是 `[{ error: { code, message, status } }]`。原实现 `safeErrorText` 取不到 message，额度关键词也匹配不上。现在 `normalizeHttpError` 开头先解包（取第一个对象元素），后续所有判断和 detail 提取都基于解包后的 body。
2. **Gemini 无效 key 归 AUTH**：Gemini 兼容端点对无效 key 回 `400 + INVALID_ARGUMENT + "API key not valid…"`（不是 401）。新增判定：HTTP 400 且 message 含 `API key` 且（`error.status === 'INVALID_ARGUMENT'` 或 message 含 not valid/invalid）→ `AUTH`。位置在 401/403 之后、额度判断之前。普通 400（如 Invalid JSON payload）仍归 HTTP，不误伤。

### test/unit.js
- 新增测试「P1-2：Gemini 400+INVALID_ARGUMENT+API key → AUTH；数组错误体解包」，走真 gemini provider + 假服务，5 个用例：数组包 key 错→AUTH、对象包 key 错→AUTH、数组包普通 400→HTTP（且 detail 能取到 message）、对象普通 400→HTTP、数组包 429 额度→QUOTA。
- 规则 6 适配：两个 .env 夹具测试（覆盖项生效、.env 防读）加了保护——**项目已存在 .env 时直接跳过，不读不写**；不存在时夹具只写假 key 并立即删除。本次运行时 .env 不存在，按夹具路径跑过。

未动：B 的文件（openai.js / index.js / main.js）、index.html、其他 providers。

## 测试结果（规则 5）

- `npm test`：**27 passed, 0 failed**（第一轮 20 + B 的 Codex CLI 6 + 本次新增 1）。
- `npm run test:integration`：**11 passed, 0 failed**。
- 未读、未写真实 .env，未碰任何登录凭证文件。

## 留给 Muse / 后续

- C2 复核 B：等 B 行被 Muse 改成 `完成` 后开工。
- P1-2 的真实验证（真 Gemini key 填错发一条，界面应显示「key 无效」）在 E 的补测里顺带确认即可，单测已覆盖归一化逻辑。

---

# C2：复核 B（Codex CLI 版 openai provider，2026-11-22）

我是 Qoder。任务 C2：复核 B（对照 docs/handoff-deepseek-r2.md 第四节 5 条留待事项），并检查 B 与 Kimi 对 index.html 的改动是否冲突。依赖 B 已 `完成`，状态 `可做`。只修确认的 bug。

## 一、B 交付文档第四节 5 条留待事项逐条复核

1. **stdin 是「固定提示 + 每消息一行 JSON」而非结构化会话**：属实。代码与架构 §CLI 第 63 行一致（架构本身就要求 JSON 序列化角色文本），真实 CLI 把它当纯文本 prompt 读。这是架构层面的约定，不是实现 bug，**不改**；若要严格会话语义需 A 先改架构。
2. **turn.failed 退出码 0 也判失败**：已正确实现（close 处理顺序 turnFailedError 优先于退出码），B 的单测覆盖，复核通过。
3. **凭证不落盘不读**：复核通过。只跑 `codex login status` 读输出；`cliEnv()` 白名单（PATH/HOME/CODEX_HOME/代理）确认不泄漏四家 key；未触碰 `~/.codex/auth.json`。
4. **集成测试 GPT 走 HTTP 假服务**：确认 test/integration.js setup 设 `OPENAI_TRANSPORT='api'`，CLI 路径由单测假 codex 覆盖。真实 CLI 帧留给 E，符合分工。
5. **GPT 不调工具**：`supportsToolCalls:false`、`rejectsTools`、main.js 工具门控与本地意图回退均在。但发现一个边界 bug，见下。

## 二、确认并修复的 bug（先复现，后修）

### providers/openai.js（3 处）
1. **loginStatus 误判已登录**：正向正则 `/logged in|using chatgpt|authenticated/i` 会命中「Not logged in」「Not authenticated」的子串。若 `codex login status` 输出否定短语且退出码 0，会误报 `available:true`，界面放行后实际请求才失败。已用正则复现确认。**修**：否定短语判定提前。
2. **chatCli 写 stdin 无 error 监听 → 主进程崩溃**：CLI 提前退出（启动失败、参数错等）时，向已关闭的管道写大 prompt 触发 EPIPE，未捕获异常直接炸掉 Electron 主进程。已用「立即退出的假 codex + 2MB 消息」复现（uncaughtException: EPIPE）。**修**：`child.stdin.on('error', …)` 接住 + write/end 包 try/catch，失败由 close 事件正常结算为错误码。
3. **killProc 名为组杀实为单杀**：注释和架构 §CLI 都要求「向进程组发 SIGTERM」，但 `child.kill()` 只杀子进程本身；chatCli 以 `detached:true` 启动，codex 的孙进程会漏杀残留。**修**：`killProc(child, useGroup)`，chatCli 传 true，用 `process.kill(-pid, sig)`，组不存在时退回单杀（loginStatus 的非 detached 子进程不受影响）。

### main.js（2 处）
4. **GPT 本地文件意图 + DeepSeek 不可用 → 静默放行**：原逻辑回退失败时什么都不做，GPT 不带工具继续回答「读文件」请求，只会编内容（违反系统提示「读不到就如实说」）。**修**：该分支返回 `TOOLS_UNSUPPORTED` 错误，detail 说明 DeepSeek 也不可用。
5. **GPT 未登录的回退摘要误写「key 无效」**：预检回退的 steps.summary 用 `friendlyError('AUTH')`，对走 CLI 的 GPT 显示「key 无效」（它根本没有 key）。**修**：改用已有的 `availUnavailableText`，显示「GPT 未登录 Codex（请在终端运行 codex login）」。

### index.html（1 处，B/Kimi 改动交汇的语义冲突）
6. **回退元信息里 GPT 的 AUTH 显示「key 无效」**：Kimi 的 `ERROR_LABELS.AUTH='key 无效'` 是 key 语义，B 的 CLI 模式下 GPT AUTH 是未登录。`addReplyMeta` 和 onStatus 的 fallback 行都直接查这张表。**修**：新增 `errorLabel(id, code)`，来源是 cli provider 且 AUTH 时显示「未登录 Codex」，其余不变。showError 里 Kimi 已区分 cli/apiKey，无需动。

## 三、index.html 两边改动冲突检查结论

逐段核对 B（cli authKind 分支、CLI 错误码、codex login 提示）与 Kimi（availability 三态门控、notice 渲染、showError 清理）的改动：黄条、置灰逻辑、提示文案、错误分支均已正确合并，无结构冲突；唯一语义冲突是上面第 6 条，已修。内联 JS 语法检查通过。

## 四、测试结果（规则 5）

- `npm test`：**30 passed, 0 failed**（原 27 + 本次新增 3 条 C2 回归：否定短语登录态、EPIPE 不崩进程、进程组回收孙进程）。
- `npm run test:integration`：**11 passed, 0 failed**。
- 环境变化说明：本轮运行时项目 **.env 已存在**（用户已配置，未读内容）。原「无 key → NO_KEY」断言前提不成立（key 从 .env 读到，真发请求得 NETWORK），已按规则 6 给该断言加「.env 存在即跳过」保护，与既有两个夹具测试一致。这不是代码 bug。
- 未读、未写 .env，未读任何登录凭证文件。

## 五、改动文件清单

| 文件 | 改动 |
| --- | --- |
| providers/openai.js | loginStatus 否定短语优先；stdin error 接住；killProc 支持进程组 |
| main.js | GPT 本地意图且 DeepSeek 不可用 → 报 TOOLS_UNSUPPORTED；预检回退摘要用 CLI 专属文案 |
| index.html | errorLabel：cli provider 的 AUTH 显示「未登录 Codex」（仅修冲突） |
| test/unit.js | +3 条 C2 回归；假 codex 支持 grandchild 配置；NO_KEY 断言加 .env 保护 |

未动：providers/index.js、router.js、providers/chat-completions.js、.env.example、test/integration.js（复核无需改）。

## 六、留给 Muse / E

- 第 1 条（stdin 会话语义）是架构约定问题，如需改由 A 决策，不在 C2 范围。
- E 真机补测时建议顺带验证：`codex login status` 真实输出格式、超时后无 codex 残留进程（`pgrep -f codex`）、GPT 未登录时界面回退文案。