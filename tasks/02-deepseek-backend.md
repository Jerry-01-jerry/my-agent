# 给 DeepSeek 的任务：后端实现

你是主力干活，负责后端代码。
先读 /Users/a1/Desktop/my-agent 里的全部代码，再读 tasks/01-gpt-architecture.md 和 docs/architecture.md（如果 GPT 已经交了，就严格按它来；如果还没交，就按下面默认方案做）。

## 默认方案（GPT 没交时用）
- 新建 providers/ 目录，5 个文件统一接口 chat(messages, options)，和现在 deepseek.js 一样，支持 stream SSE 和 tool_calls
  - providers/deepseek.js：把现有 deepseek.js 搬过去，模型 deepseek-chat
  - providers/openai.js：OpenAI 兼容接口
  - providers/kimi.js：Moonshot 兼容接口
  - providers/gemini.js：Google AI Studio 兼容接口
  - providers/doubao.js：火山引擎兼容接口
  - providers/index.js：按名字导出 5 个，读对应 env key，没有 key 就标记不可用
- 新建 router.js：用 deepseek-chat 做分类，只输出 provider 名 + 一句话理由，不解题。手动选择优先于自动分类。
- 改 main.js：chat 流程先走 router 选 provider，再走原来 agent 循环（MAX_ROUNDS=6，tools 不变），provider 报错就回退 DeepSeek，并把回退写进 steps 里。
- 新建 .env.example：只写 5 个 key 名，不写真值。
- hasKey 改成按 provider 检查：返回每个 provider 有没有 key。

## 约束
- 不改 tools.js 的允许目录（Desktop、Documents、Downloads）和 200KB 限制
- 不写死 key，key 只从环境变量或 .env 读
- 保持 preload.js 的 window.api 不变，新增接口要先在 preload 里放行
- 改完跑 npm start 能打开窗口，没有 key 时界面要锁输入并提示，不白崩
- 交：改了哪些文件、每个文件改了什么、怎么测（至少写 3 条手动测试步骤）
