# 给 GPT 的任务：架构设计

你是总军师，负责架构，不负责写全部代码。
先读 /Users/a1/Desktop/my-agent 里的 main.js、deepseek.js、preload.js、index.html、tools.js、config.json、package.json，再设计。

## 目标
一个聊天框，5 个 AI：DeepSeek、GPT、Kimi、Gemini、豆包。
DeepSeek 当总调度：收到用户问题，先用一句话判断给谁，难推理、复杂问题转 GPT，日常问题 DeepSeek 自己做，用户手动选了就按手动的来。出错、没 key、超时要能回退到 DeepSeek，并告诉用户。

## 你要交的
只交设计，不要直接改代码。输出一份 docs/architecture.md，包含：
1. 文件清单：新增哪些文件，改哪些旧文件，每个文件负责什么
2. providers 接口：统一成和现在 deepseek.js 一样的 chat(messages, options) 签名，返回 { ok, message }，支持 SSE 流式和 tool_calls
3. router.js 接口：输入是用户消息和手动选择，输出是 provider 名 + 理由（一句话），分类规则写清楚（写代码 / 查资料 / 长文 / 联网 / 闲聊各给谁）
4. main.js 怎么改：现在的 agent 循环怎么接 router，怎么在 provider 之间切换，MAX_ROUNDS=6 保持不变
5. key 管理：5 个 key 的 env 名（见 README），.env.example 怎么写，缺 key 时界面怎么提示
6. 风险点：各家 API 格式不一样的地方、流式 tool_calls 拆包问题（deepseek.js 里已经处理过一次，照着来）

## 约束
- 保持 Electron 现有结构，不换框架
- 保持中文、简短回答的人设
- 不写死 key，不把 key 写进文档例子里的真值
- 设计要让 DeepSeek 下一步能直接照着写代码，不要只写空话
