# 第二轮任务（负责人 Muse 验收后定，2026-11-22）

## 验收结论
- 6 份任务书全部交付：architecture / api-check / providers+router / Qoder 复核 / 前端 / AutoClaw 验收。
- 单测 20/20、集成 11/11；无 key 可测项 28 项全过，15 项因缺 key 未测。
- **驳回 P1-1**：DeepSeek 官方文档（api-docs.deepseek.com/zh-cn，2026-11-22 08:45 UTC 复核）写明“模型名请使用 deepseek-flash”，已升级为 V4.1-Flash-1017；deepseek-v4-flash 是旧名。代码默认 deepseek-flash 正确，不改，.env 不要加 DEEPSEEK_MODEL 覆盖。

## 架构变更（见 00-subscription-route.md）
GPT 不再走 OPENAI_API_KEY（用户无法绑卡充 API），改为调用本机 Codex CLI（ChatGPT Plus 登录）。其余：DeepSeek / Kimi 用户自有 key，Gemini 用 AI Studio 免费 key（默认 gemini-3.8-flash 保留），豆包用火山免费额度。

## 派活
| # | 派给 | 模型 | 任务 |
|---|---|---|---|
| A | GPT | GPT-6.2 Astra | 在 docs/architecture.md 增加“CLI provider”一节：openai provider 改为 spawn `codex exec --json`，定义输入输出、超时、未登录/限额用尽的错误码、是否支持工具循环。不读 ~/.codex/auth.json。 |
| B | DeepSeek | DeepSeek V4 Pro | 按 A 实现 providers/openai.js 的 Codex CLI 版，保留 API key 版作备选开关。 |
| C | Qoder | Qwen4-Max，高 | 修 P1-2：Gemini 400 + INVALID_ARGUMENT + “API key” 归 AUTH；解析数组包裹错误体。并复核 B。 |
| D | Kimi | Kimi K3.1 Pro | 前端修 P2-4（渲染 notice “本次未联网”）、清 P2-6 死代码。 |
| E | AutoClaw | Auto 0.40x，终验 GLM-5.3 | 用户填好 .env 后跑 test-report 第七节补测；重点实测 P1-3（Gemini 联网 sources 是否为空）。**不要加 DEEPSEEK_MODEL 覆盖**。 |

顺序：C、D 可先做；A → B → C 复核；E 在 key 填好 + B/C/D 完成后。
