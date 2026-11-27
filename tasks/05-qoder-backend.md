# 给 Qoder 的任务：后端第二主力

你是阿里 Qoder，Agentic 编程平台，仓库级理解，目标定了自动交付。
先读 /Users/a1/Desktop/my-agent 里的全部代码，再读 tasks/01-gpt-architecture.md 和 docs/architecture.md（有就按它来）。

## 要做的
和 DeepSeek 是同一份后端活，分工：
- DeepSeek 先做 providers/ + router.js 的第一版
- 你负责复核 + 补齐：检查 DeepSeek 的实现有没有漏 provider、有没有漏回退、有没有把 key 写死，修掉 bug，跑通 npm start
- 重点看仓库级问题：main.js、deepseek.js、providers/、router.js、preload.js 之间接口对不对得上，tool_calls 流式拆包有没有丢
- 如果 GPT 架构和实际代码冲突，以能跑通为准，冲突点写进交接里

## 约束
- 不改 tools.js 的允许目录（Desktop、Documents、Downloads）和 200KB 限制
- 不写死 key，key 只从环境变量或 .env 读
- 不改界面，只改后端
- 交：复核发现的问题清单、改了哪些文件、测试结果（npm start 能开、5 家里至少 DeepSeek 能回）
