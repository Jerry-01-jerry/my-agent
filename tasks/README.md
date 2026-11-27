# 统一 AI 聊天框 - 任务书

项目：my-agent，Mac 桌面 Electron 应用，路径 /Users/a1/Desktop/my-agent
目标：一个聊天框里用 5 个 AI，DeepSeek 当总调度，难的转 GPT，用户也能手动切。
总负责人：Muse（只派活、验收，不自己写代码）。用户只负责传话、提要求。

## 能派活的 7 个
DeepSeek、GPT、Kimi、Gemini、豆包、Qoder、AutoClaw。Claude 不能，号被封了。

## 顺序
1. 01 GPT：先出架构
2. 04 Gemini：同时核对 5 家 API（和 GPT 并行）
3. 02 DeepSeek：按 GPT 的架构写后端第一版
4. 05 Qoder：复核后端，补齐修 bug，跑通
5. 03 Kimi：做前端
6. 06 AutoClaw：本地跑验收，按测试清单逐条测，只记 bug 不改代码
7. Muse 验收

## 通用现状（7 份任务书都一样）
- main.js：agent 循环，MAX_ROUNDS=6，ipc 有 chat / hasKey，SYSTEM_PROMPT 中文、简短
- deepseek.js：只有 DeepSeek，模型 deepseek-chat，SSE 流式，key 从环境变量或 .env 的 DEEPSEEK_API_KEY 读
- preload.js：window.api 提供 chat / hasKey / onChunk / onStep
- tools.js：读文件工具，只允许 ~/Desktop、~/Documents、~/Downloads，单个文件最大 200KB
- config.json：allowedDirs 如上
- package.json：electron ^45.3.2，npm start 是 electron .
- 没有 .env，key 不许写死在代码里，不许提交到仓库

## 5 家和 key 名（聊天框里要接的）
- DeepSeek：DEEPSEEK_API_KEY
- GPT / OpenAI：OPENAI_API_KEY
- Kimi / Moonshot：MOONSHOT_API_KEY
- Gemini / Google AI Studio：GEMINI_API_KEY
- 豆包 / 火山引擎：DOUBAO_API_KEY

## 使用方法
把对应文件全文贴给对应的 AI App，让它先读 /Users/a1/Desktop/my-agent 里的代码再干活。干完把结果贴回给 Muse 验收。
