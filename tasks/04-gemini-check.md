# 给 Gemini 的任务：核对 API + 测试清单

你是情报员，负责核对，不负责改代码。

## 要做的

1. 逐家核对 5 家的官方 API（以官方文档为准，注明查到的日期）：
   - DeepSeek、OpenAI、Moonshot（Kimi）、Google AI Studio（Gemini）、火山引擎（豆包）
   - 每家写：base URL、推荐模型名、Authorization 格式、是否支持 OpenAI 兼容的 /chat/completions、是否支持 SSE 流式和 tool_calls、最低充值 / 免费额度
2. 输出一张表，标出和 deepseek.js 现在写法不一样的地方，DeepSeek 后端照这张表改
3. 写一份测试清单，至少包括：
   - 5 家各发 1 条测试消息，能回
   - 自动分派：写代码、查最新消息、读长文各测 1 次，看分得对不对
   - 缺 key、key 错、断网各测 1 次，看提示和回退对不对
   - 手动切换各测 1 次
4. 有不确定的写“未确认”，不要猜

## 交的

一份 docs/api-check.md，含上面的表 + 测试清单。


