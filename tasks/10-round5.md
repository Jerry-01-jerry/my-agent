# 第五轮：联网搜索换 GPT + 错误原因透出 + 联网触发词（负责人 Muse，2026-11-22 23:00）

## 背景（已实测，不要再查）
- Gemini 普通聊天：已通（用户 .env 设了 GEMINI_MODEL=gemini-3.6-flash；默认 3.8-flash 返回 503 过载）。
- Gemini 联网搜索：**免费 key 不可用**。interactions + google_search 返回 429 “exceeded your current quota”；Google 官方价格页写免费层 Gemini 3+ 的 Google 搜索 “Not available”；gemini-2.5-flash 返回 404 “no longer available to new users”。
- 决定：**联网搜索改由 GPT（Codex CLI）做**。Codex CLI 自带官方 web_search 工具，走用户的 ChatGPT Plus 订阅，不花 API 钱。
  - 官方说明：web_search 取值 disabled / cached（默认，OpenAI 缓存索引，可能不新）/ live（实时）。
  - `--search` 只对交互模式有效，**对 `codex exec` 无效**；必须用 `-c web_search="live"`（放在 exec 的 -c 参数里）。
  - `--json` 输出里会出现 `web_search` 类型的 item。
- 前提已实测（2026-11-22 23:00，用户本机）：`codex exec --skip-git-repo-check -c web_search='"live"' "搜索今天的科技新闻，列出3条，每条附来源链接"` → gpt-6.2-sol 执行了多次 web search，返回 3 条 2026-11-22 当天新闻，每条带 markdown 链接，约 3.4 万 tokens。注意该次沙箱是默认 workspace-write；应用里必须保持 `--sandbox read-only`，请用假 codex 单测 + 交付前用真 codex 跑一次 read-only + live 确认仍能搜。

## 任务 1：GPT 联网模式（providers/openai.js）
1. `chat(messages, options)` 在 `options.mode === 'web'` 时走 CLI 联网：在现有 `codex exec` 参数基础上，**只开 web_search=live**，仍保持 `--sandbox read-only`、空临时目录、白名单环境变量、shell 工具关闭。普通 mode 仍然 web_search 关闭，行为不变。
2. 联网模式的提示词要求：先搜索再回答，用中文，答案末尾列出来源链接。
3. 来源：从 JSONL 里的 `web_search` item 和最终 agent_message 文本里提取 http(s) 链接，去重后放入 `meta.sources: [{title, url}]`（最多 20 条），和 Gemini 的 sources 格式一致，界面已有来源行可直接显示。
4. 联网模式下不允许带本地文件工具（仍是 TOOLS_UNSUPPORTED 规则）。

## 任务 2：联网路由改派 GPT（router.js、main.js、leader.js、config.json）
1. 自动模式：`live` / `research` 类别改为 `provider: 'openai', mode: 'web'`。
2. 联网回退顺序：GPT（CLI 联网）→ Gemini（原 web 路径，留着以后付费用）→ DeepSeek 普通回答 + “本次未联网”提示。
3. 手动选 GPT 或 Gemini 且命中联网词 → 该家走 web；手动选其他家仍是普通对话 + 未联网提示。
4. 负责人：`publicWeb` 能力允许的执行者增加 openai（Codex CLI 联网），config.json `leader.preferences.research` 首选改为 openai、其次 gemini。**本地数据不得经依赖链流向联网执行者的规则（LOCAL_TO_WEB_FORBIDDEN）对 openai 同样生效。**

## 任务 3：联网触发词放宽（router.js WEB_PATTERN）
- 新增强意图：`(今天|今日|最近|刚刚|本周|这周|昨天).{0,8}(新闻|消息|动态|资讯|发布|大事|热点)`、`(天气|股价|汇率|比分|价格)怎么样|现在.{0,6}(价格|天气|汇率)`。
- 不能误伤：“写一个获取最新数据的函数”“读一下桌面上的新闻稿”不得走联网（后者应是本地）。每个新词补一条正例、一条反例单测。

## 任务 4：错误原因透出（providers/chat-completions.js、providers/gemini.js、main.js、group-chat.js、index.html）
1. 新增错误码 `OVERLOADED`：HTTP 503 或 status `UNAVAILABLE` → 界面“{名字} 繁忙，稍后再试（可在 .env 换模型）”。
2. 429 且 message 含 quota / exceeded / billing → 归 `QUOTA`（“额度不足”），不是 RATE_LIMIT。
3. gemini.js webSearch：非 200 时读取错误体，按上面规则归类，并带上 status，不再一律 WEB_UNAVAILABLE。
4. 保留 provider 返回的 `status` 和精简后的 `detail`（去掉任何 key/链接参数，限 200 字），一路带到：单聊回退事件、单聊错误气泡、群聊失败说明行。界面用一行灰色小字显示“HTTP 503：This model is currently experiencing high demand…”。
5. detail 只用文本节点渲染；绝不包含 key。

## 禁止
- 不读、不写 .env；不读 ~/.codex/ 下任何文件；不运行 codex logout。
- 不改界面布局（第四轮刚验收），只加错误小字和来源显示。
- 不加 DEEPSEEK_MODEL。

## 验收
- 现有 59 单测 + 25 集成全过；新增：CLI web 参数（假 codex 断言收到 web_search=live，普通 mode 没有）、来源提取、联网路由与回退顺序、触发词正反例、503→OVERLOADED、429 quota→QUOTA、detail 在三处显示且不含 key。
- 交付：docs/handoff-r5-a.md。
