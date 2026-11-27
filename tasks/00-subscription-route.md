# 变更：优先走各家订阅，不先充 API（2026-11-22，负责人 Muse 定）

给 01 GPT 架构的硬性要求：my-agent 接入每家时，优先调用官方命令行工具（用户已在本机登录订阅账号），没有官方 CLI 的才用 API key。

| 家 | 接法 | 计费 | 状态 |
|---|---|---|---|
| GPT | Codex CLI，`codex login` 选 Sign in with ChatGPT，程序用 `codex exec --json` 调 | ChatGPT Plus 额度（5 小时 + 每周限额） | 可行，首选 |
| Kimi | Kimi Code CLI，`/login` 选 OAuth；或 Kimi Code 控制台生成的 key | Kimi 会员额度，Kimi Code 最低 Plus ¥99/月 | 可行，前提是开 Plus |
| Gemini | Antigravity CLI `agy -p` 无头模式 | Google AI Pro 额度 | 灰色：Google 说消费版不支持被第三方 agent/应用包装，可能封号。先用 AI Studio 免费 key |
| DeepSeek | 无订阅 | API，¥10 | 必须充 API |
| 豆包 | 无官方 CLI（未查到） | 火山方舟新号免费 50 万 tokens/模型 | 先用免费额度 |

约束：
- 不读、不复制、不转发各 CLI 的登录凭证文件（如 ~/.codex/auth.json），只启动官方程序读输出。
- 订阅额度有 5 小时限流，路由要能在某家限流时换下一家。
