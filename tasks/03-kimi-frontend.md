# 给 Kimi 的任务：前端界面

你是资料馆长兼前端审核，负责界面。
先读 /Users/a1/Desktop/my-agent 里的 index.html、preload.js、main.js，再读 tasks/01-gpt-architecture.md（有就按它来）。

## 要做的

1. 聊天框顶部加一排 AI 切换：自动 / DeepSeek / GPT / Kimi / Gemini / 豆包，默认自动
2. 每条回答下面显示一行小字：当前是谁在回，例如“DeepSeek 回复 · 总调度分给 DeepSeek”或“GPT 回复 · 手动选择”
3. 总调度分派时显示一步提示，例如“正在分给 GPT…”；provider 回退时显示“GPT 不可用，已回退 DeepSeek”
4. 没有 key 的 AI 在切换里置灰，点它提示去 .env 里填 key，不许让用户在界面里直接贴真 key
5. 保持现有深色界面、简洁风格，不要大改布局，不要加花哨动效

## 约束

- 只改 index.html 和 preload.js 里放行的接口，不改 main.js 的 agent 逻辑
- 界面文字用中文，简短
- 改完说明：改了哪些地方、手动怎么测（切换自动/手动各测一次、缺 key 测一次）


