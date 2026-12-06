# 5 家官方 API 核对报告 & 测试清单

- **核对日期**：2026-11-22
- **核对角色**：情报员（只核对官方文档与现网代码差异，不改代码）
- **核对基准**：
  - 历史单模型写法：原 `deepseek.js`（仅 DeepSeek，模型 `deepseek-chat`，`https://api.deepseek.com/chat/completions`，`Authorization: Bearer <KEY>`，标准 SSE + `tool_calls`，无思考参数与扩展字段回灌）
  - 现网已拆代码：`deepseek.js`（现仅转发至 `providers/deepseek.js`）、`providers/*.js`、`router.js`、`main.js`、`index.html`、`docs/architecture.md`
- **原则**：以各家官方文档为准，凡官方文档未明确写死或因地区/账号政策浮动的项，均标为 **「未确认」**，不猜测。

---

## 一、5 家官方 API 逐家核对（核对日期：2026-11-22）

### 1. DeepSeek

- **官方文档**：`https://api-docs.deepseek.com/`（Chat Completions 文档、2026-04-24 退役公告 `news260424`、Thinking Mode / Pricing 文档）
- **Base URL**：
  - OpenAI 兼容根地址：`https://api.deepseek.com`（也兼容 `https://api.deepseek.com/v1`）
  - Chat Completions 完整地址：`https://api.deepseek.com/chat/completions`
- **推荐模型名**：
  - 日常/默认推荐：`deepseek-flash`（对应 DeepSeek-V4.1-Flash 系列，支持非思考与思考模式）
  - 复杂任务备选：`deepseek-v4-pro`
  - **重要变更**：旧模型名 `deepseek-chat`、`deepseek-reasoner` 已在 2026 年升级周期中宣布退役/弃用，不再推荐使用。
- **Authorization 格式**：`Authorization: Bearer <DEEPSEEK_API_KEY>`
- **是否支持 OpenAI 兼容 `/chat/completions`**：**支持**
- **是否支持 SSE 流式和 `tool_calls`**：
  - SSE 流式（`stream: true`）：**支持**，以 `data: [DONE]` 结束。
  - `tool_calls`（Function Calling）：**支持**；支持 `response_format: { type: "json_object" }`。
  - **关键差异（思考模式）**：`deepseek-flash` **默认开启思考模式**，会返回 `reasoning_content`。
    - 若要作为普通非思考/路由分类模型使用，须在请求体显式传 `"thinking": { "type": "disabled" }`。
    - 若开启思考模式并进入多轮 `tool_calls`，**必须**在后续轮次的 `assistant` 消息中回传 `reasoning_content`，否则接口返回 `400` 校验错误。
  - **`max_tokens` 与思考预算（S3F 核对，来源：`https://api-docs.deepseek.com/api/create-chat-completion`，2026-12 复核）**：
    - `max_tokens` 取值范围 **1–384K（393216）**；不传时**非思考默认 8K、思考默认 64K**（`reasoning_effort: "max"` 时 128K）。
    - **`max_tokens` 是「思考 token + 正文 token」的总预算**，开思考时给 4096 会把预算全花在思考上、正文为空。
    - `finish_reason` 枚举：`stop` / `length` / `content_filter` / `tool_calls` / `insufficient_system_resource` / `aborted`；`length` 表示被 `max_tokens` 截断（正文可能为空或半句）。
    - `reasoning_effort`：`none` / `low` / `high` / `max`（默认 `high`；`none` 关闭思考）。`thinking` 对象省略时跟随 `reasoning_effort`，两者都省略 → **默认开启思考**。
    - `response_format: json_object` 模式下，若输出不是合法 JSON，服务端会把内容**替换成空格**，此时正文看着是空的但 `finish_reason` 是 `stop` —— 与「被截断」是两回事，不能靠加长重试解决。
- **最低充值 / 免费额度**：
  - 免费额度：官方 API 平台无长期免费调用额度（是否仍有偶发新客试用金：**未确认**，以 `platform.deepseek.com` 账号页为准）。
  - 最低充值：纯预付费按量计费（含峰时/闲时 5 折分时计价）；公开资料常见门槛约 ¥10 人民币（海外美元支付常见 $2–$10），**官方文档未写死固定最低充值额 → 精确最低门槛：未确认**（以充值页实时档位为准）。

---

### 2. OpenAI（GPT）

- **官方文档**：`https://developers.openai.com/api/` / `https://platform.openai.com/docs/`
- **Base URL**：
  - 根地址：`https://api.openai.com/v1`
  - Chat Completions 完整地址：`https://api.openai.com/v1/chat/completions`
- **推荐模型名**：
  - 本项目架构选定默认：`gpt-5-mini`（高性价比，400K 上下文，已核实支持 Chat Completions、流式与工具调用）
  - 官方最新系列（2026-11）：轻量/高速可用 `gpt-5.4-mini` / `gpt-5.6-luna` / `gpt-5.6-terra`；均衡/复杂编程可用 `gpt-5.4` / `gpt-5.5` / `gpt-5.6-sol`；旗舰 `gpt-5.5-pro` / `gpt-6-astra`（具体哪些模型 ID 对当前个人账号 Tier 开放需以账号 `GET /v1/models` 实测为准，高阶型号权限 **未确认**）。
- **Authorization 格式**：`Authorization: Bearer <OPENAI_API_KEY>`
- **是否支持 OpenAI 兼容 `/chat/completions`**：**原生支持**（注意 OpenAI 新功能同时主推 Responses API，但 `/v1/chat/completions` 仍完整支持）。
- **是否支持 SSE 流式和 `tool_calls`**：
  - SSE 流式（`stream: true`）：**支持**，以 `data: [DONE]` 结束；若传 `stream_options: { include_usage: true }`，末尾会出现 `choices: []` 的用量帧。
  - `tool_calls`：**支持**。
  - **关键差异（输出上限与推理参数）**：GPT-5 及后续推理系列**已废弃 `max_tokens`**（传 `max_tokens` 会直接 `HTTP 400`），控制输出长度**必须使用 `max_completion_tokens`**，且该上限同时包含隐藏推理 token 与最终输出 token（过小会导致输出为空）。可用 `reasoning_effort` 控制推理强度。
- **最低充值 / 免费额度**：
  - 免费额度：**无 API 永久免费额度**（ChatGPT 网页免费版与 API 计费完全独立）。
  - 最低充值：新 API 账号为预付费制，**最低充值 $5.00 USD**（首次设置默认建议 $10，余额一般 1 年过期，具体地区政策以账单页为准）。

---

### 3. Moonshot（Kimi）

- **官方文档**：`https://platform.kimi.ai/docs/`（国际站 `platform.moonshot.ai` / 国内站 `platform.moonshot.cn`）
- **Base URL**（**国内外区服隔离，Key 不互通**）：
  - 国际站：`https://api.moonshot.ai/v1` → `/v1/chat/completions`
  - 国内站：`https://api.moonshot.cn/v1` → `/v1/chat/completions`
- **推荐模型名**：
  - 旗舰长文/深度推理：`kimi-k3.1-pro`（支持最高 1M 上下文，原生常开思考）
  - 备选：`kimi-k3`、`kimi-k2.5`（旧系列 `moonshot-v1-8k/32k/128k` 已属老一代）
- **Authorization 格式**：`Authorization: Bearer <MOONSHOT_API_KEY>`
- **是否支持 OpenAI 兼容 `/chat/completions`**：**支持**
- **是否支持 SSE 流式和 `tool_calls`**：
  - SSE 流式（`stream: true`）：**支持**。
  - `tool_calls`：**支持**（交错推理 + 多步工具调用）。
  - **关键差异（Preserved Thinking 与回灌要求）**：
    - `kimi-k3.1-pro` 思考模式**常开**（无关闭开关），用 `reasoning_effort`（`"low"` / `"high"` / `"max"`，默认 `"max"`）调节推理深度。
    - **强制回灌 `reasoning_content`**：在多轮对话及多轮 `tool_calls` 中，必须把模型返回的完整 `assistant` 消息（含 `reasoning_content` 与 `tool_calls`）原样回传，否则可能触发 `400` 错误或破坏上下文连贯性。
    - `max_tokens` 同时覆盖推理 token 与正文 token，若显式设置不能太小（架构建议至少预留 `16000`）。
- **最低充值 / 免费额度**：
  - 免费额度：
    - 国内站（`platform.moonshot.cn`）：新用户国内手机号实名认证赠送 **¥15 无门槛代金券**（具体活动时效以控制台为准）。
    - 国际站（`platform.moonshot.ai`）：**无永久免费 API 额度**。
  - 最低充值：
    - 国际站：激活账号/最低充值 **$1 USD**。
    - 国内站：Kimi 加油包常见最低 ¥25，**开放平台 API 账户精确最低单笔充值额：未确认**（以 `platform.moonshot.cn` 充值页为准）。

---

### 4. Google AI Studio（Gemini）

- **官方文档**：`https://ai.google.dev/gemini-api/docs/openai`、`https://ai.google.dev/gemini-api/docs/thought-signatures`、`https://ai.google.dev/gemini-api/docs/google-search`、`https://aistudio.google.com/docs/streaming`
- **Base URL**：
  - **OpenAI 兼容接口**（普通对话 + 本地工具）：
    - 根地址：`https://generativelanguage.googleapis.com/v1beta/openai/`
    - 完整地址：`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`
  - **原生 Interactions API**（本项目 `mode: 'web'` 联网检索 Google Search Grounding）：
    - 完整地址：`https://generativelanguage.googleapis.com/v1beta/interactions`
- **推荐模型名**：
  - 推荐默认：`gemini-3.8-flash`（兼顾速度、工具调用与搜索接地；稳定老型号如 `gemini-2.5-flash` 仍兼容）。
  - *注*：Google AI Studio 免费层具体允许调用哪些最新型号与 RPM/RPD 上限随平台调整，**`gemini-3.8-flash` 在免费层的具体配额：未确认**（以 Google AI Studio 计费/配额页为准）。
- **Authorization 格式**：
  - OpenAI 兼容端点：`Authorization: Bearer <GEMINI_API_KEY>`
  - 原生 Interactions API：`x-goog-api-key: <GEMINI_API_KEY>`（**不是** `Authorization: Bearer`）
- **是否支持 OpenAI 兼容 `/chat/completions`**：**支持**（通过 `/v1beta/openai/chat/completions` 兼容层；但 Google Search 联网接地等原生能力需走原生接口）。
- **是否支持 SSE 流式和 `tool_calls`**：
  - SSE 流式（`stream: true`）：兼容端点与原生 Interactions API 均**支持**。
  - `tool_calls`：**支持**。
  - **关键差异 1（Thought Signatures 思考签名）**：Gemini 2.5 / 3 / 3.8 等推理模型在 OpenAI 兼容端点返回 `tool_calls` 时，会在每个 `tool_calls[i]` 对象**顶层**附带：
    ```json
    "extra_content": { "google": { "thought_signature": "<opaque_token>" } }
    ```
    多轮工具调用回灌时**必须原样保留在 `tool_calls[i].extra_content`**，丢弃或放错层级会触发 `HTTP 400`（`missing a thought_signature`）。
  - **关键差异 2（Interactions API SSE 结构）**：原生联网检索走 `step.start` / `step.delta`（文本在 `delta.type === "text"` 的 `delta.text`）/ `step.stop` / `interaction.completed`，引用 `url_citation` 位于完成态步骤 `interaction.steps[].content[].annotations[]` 中（与 Chat Completions 的 `choices[0].delta` 和传统 `:generateContent` 的 `parts` 均不同）。
- **最低充值 / 免费额度**：
  - 免费额度：**提供 $0 免费层（Free Tier）**（Google AI Studio 直接生成 Key 即可用，有 RPM/TPM/每日上限；注意非 EEA/瑞士/英国地区免费层数据可能被 Google 用于产品改进）。
  - 最低充值：升级 Paid Tier 需绑定 Google Cloud 账单并在 Google AI Studio **最低预付 $5 USD**（按量扣费）。

---

### 5. 火山引擎（豆包 / 方舟 ModelArk）

- **官方文档**：`https://www.volcengine.com/docs/82379`（方舟 Chat Completions API、深度思考参数、模型开通与计费文档）
- **Base URL**：
  - 根地址：`https://ark.cn-beijing.volces.com/api/v3`（华北2-北京；其他地域如有接入点需替换为对应地域域名）
  - Chat Completions 完整地址：`https://ark.cn-beijing.volces.com/api/v3/chat/completions`
- **推荐模型名**：
  - 主力模型 ID：`doubao-seed-2-1-pro-260915`（或无日期别名/同系列如 `doubao-seed-2-1-turbo`、`doubao-lite` / `doubao-pro`）
  - **重要前提**：方舟的 `model` 参数既可传 **Model ID**，也可传控制台创建的 **推理接入点 ID（`ep-xxxxxxxx`）**，但前提是该模型必须在方舟控制台**「开通管理」中已开通**，否则请求会报错。具体个人账号可用 ID 以控制台为准。
- **Authorization 格式**：`Authorization: Bearer <DOUBAO_API_KEY>`（方舟官方文档环境变量名为 `ARK_API_KEY`，本项目统一映射为 `DOUBAO_API_KEY`）
- **是否支持 OpenAI 兼容 `/chat/completions`**：**支持**
- **是否支持 SSE 流式和 `tool_calls`**：
  - SSE 流式（`stream: true`）：**支持**。
  - `tool_calls`：**支持**（主流 Pro / Lite / Seed 系列均支持，具体到某一子型号是否支持流式函数调用以方舟模型广场标注为准）。
  - **关键差异（思考模式）**：`doubao-seed-2-1-pro-260915` 支持深度思考，返回 `reasoning_content`，支持通过 `thinking: { type: "disabled" | "enabled" | "auto" }` 控制。**该型号不传 `thinking` 时的默认模式，以及开启思考后多轮 `tool_calls` 是否强制要求回传 `reasoning_content`：未确认**（建议短文案/工具场景显式传 `thinking: { type: "disabled" }` 或实测确认）。
- **最低充值 / 免费额度**：
  - 免费额度：方舟对新开通的主流大模型通常提供 **50 万 Tokens/模型** 的免费体验额度（建议在控制台开启「安心体验模式」，防超额后付费；各模型实际赠送额度以控制台实时显示为准）。
  - 最低充值：支持按量后付费或预付费充值；公开信息常见在线预付约 ¥50 起步，但**官方文档未给出全平台统一的硬性最低充值额 → 精确最低门槛：未确认**（以实名后火山引擎财务充值页为准）。

---

## 二、5 家总览 & 与 `deepseek.js` 写法差异表（后端改动对照）

### A. 5 家官方 API 对比总表（核对日期：2026-11-22）

| 厂商 | 本项目 Env Key | Chat Completions 完整地址 | 推荐模型 ID | Authorization 格式 | OpenAI `/chat/completions` 兼容 | SSE 流式 & `tool_calls` | 免费额度 / 最低充值 | 与原 `deepseek.js`（旧单文件写法）不同的地方 |
|---|---|---|---|---|---|---|---|---|
| **DeepSeek** | `DEEPSEEK_API_KEY` | `https://api.deepseek.com/chat/completions` | `deepseek-flash`（旧 `deepseek-chat` 已退役） | `Authorization: Bearer <KEY>` | 支持 | 均支持；支持 `response_format: json_object` | 无长期免费额度；最低充值 **未确认**（常见约 ¥10 / $2–$10） | 1. 模型从 `deepseek-chat` 改为 `deepseek-flash`<br>2. **默认开启思考**，普通/路由模式需显式传 `thinking: { type: "disabled" }`；若开启思考，多轮工具调用必须回传 `reasoning_content` |
| **OpenAI (GPT)** | `OPENAI_API_KEY` | `https://api.openai.com/v1/chat/completions` | `gpt-5-mini`（可选 `gpt-5.4-mini` / `gpt-5.6-sol` 等） | `Authorization: Bearer <KEY>` | 原生支持 | 均支持；流末可能有空 `choices: []` 用量帧 | 无 API 永久免费层；最低预付 **$5 USD** | 1. URL 变为 `/v1/chat/completions`<br>2. 禁用 `max_tokens`（会 400），必须用 `max_completion_tokens`<br>3. 需容忍空 `choices` 的 usage 帧<br>4. 余额不足常返 `429 insufficient_quota`，不能全归 `RATE_LIMIT` |
| **Moonshot (Kimi)** | `MOONSHOT_API_KEY` | 国际：`https://api.moonshot.ai/v1/chat/completions`<br>国内：`https://api.moonshot.cn/v1/chat/completions` | `kimi-k3.1-pro`（备选 `kimi-k3` / `kimi-k2.5`） | `Authorization: Bearer <KEY>` | 支持 | 均支持 | 国内站实名赠 **¥15 代金券**（最低充值 **未确认**）；国际站无免费层，最低 **$1 USD** | 1. 区分 `.ai` / `.cn` 双区服且 Key 不互通，必须允许覆写 Base URL<br>2. 思考常开，建议传 `reasoning_effort: "low"` 并给足 `max_tokens`（≥16000）<br>3. 多轮对话及工具调用**必须回灌 `reasoning_content`**（Preserved Thinking） |
| **Google AI Studio (Gemini)** | `GEMINI_API_KEY` | 兼容：`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`<br>联网：`https://generativelanguage.googleapis.com/v1beta/interactions` | `gemini-3.8-flash` | 兼容：`Authorization: Bearer <KEY>`<br>原生联网：`x-goog-api-key: <KEY>` | 普通对话/本地工具支持；联网检索走原生 Interactions | 均支持 | **$0 免费层**（有 RPM/RPD 限制，具体型号配额 **未确认**）；Paid Tier 最低预付 **$5 USD** | 1. 兼容端点路径含 `/v1beta/openai/chat/completions`<br>2. 工具调用返回 `tool_calls[i].extra_content.google.thought_signature`，**必须原样挂回 `tool_calls[i]` 顶层**，否则二轮 400<br>3. `mode: 'web'` 走原生 `/v1beta/interactions`，鉴权头换 `x-goog-api-key`，SSE 为 `step.delta` + `interaction.completed` + `url_citation` |
| **火山引擎 (豆包)** | `DOUBAO_API_KEY`（对应官方 `ARK_API_KEY`） | `https://ark.cn-beijing.volces.com/api/v3/chat/completions` | `doubao-seed-2-1-pro-260915`（或已开通 Model ID / `ep-xxx`） | `Authorization: Bearer <KEY>` | 支持 | 均支持 | 新开通模型常赠 **50 万 Tokens/模型**；最低充值 **未确认**（常见约 ¥50，按量后付或预付） | 1. URL 为 `/api/v3/chat/completions`<br>2. `model` 必须在控制台先开通，或改填 `ep-xxx` 接入点 ID<br>3. Seed 思考模型支持 `thinking: { type: "disabled"\|"enabled"\|"auto" }`（默认思考行为及工具回灌要求 **未确认**，建议按需显式关闭或实测） |

---

### B. 现网后端代码核对发现（对照 `providers/*.js` 与 `main.js` / `router.js`，供 DeepSeek / Qoder 修改）

> 仓库已将原 `deepseek.js` 拆分为 `providers/*.js`。按本次官方文档核对，**现网代码有以下 7 处与官方文档或架构不一致的实操隐患**，建议后端按优先级修复：

| 优先级 | 文件与位置 | 现网写法 | 官方文档/架构要求 | 风险与修改建议 |
|---|---|---|---|---|
| **P0（必改）** | `providers/gemini.js` L38-48 (`replayAssistant`) 及 `providers/chat-completions.js` L65-74 | 把 `tc` 顶层扩展字段和 `tc.function` 扩展字段混存在 `callMeta[i]`，回灌时写入 `c.function`（`{ ...c, function: { ...c.function, ...extra } }`） | Gemini OpenAI 兼容层要求把 `extra_content.google.thought_signature` 放回 **`tool_calls[i]` 顶层**，不是 `tool_calls[i].function` 下 | **会导致 Gemini 多轮工具调用必报 400**。应分开记录 `tc` 顶层扩展与 `tc.function` 扩展，回灌时恢复到各自原层级 |
| **P0（必改）** | `providers/gemini.js` L66-148 (`webSearch`) | 请求体 `input` 传数组；SSE 解析用 `extractParts` 只找 `obj.parts` 和 `p.url_citation` | Interactions API `/v1beta/interactions` 官方事件为 `step.delta`（`delta.type === "text"`, `delta.text`）和 `interaction.completed` 下 `interaction.steps[].content[].annotations[]`（`type === "url_citation"`），架构 §2 也要求 `input` 为单条文本 | 真实调用 Gemini 联网极可能解析不到正文或 `sources` 为空。需按 Interactions API 实际 SSE 帧结构改造解析逻辑并补充实测样本校验 |
| **P0（必改）** | `providers/deepseek.js` L18-30 | 未传 `thinking` 参数；注释仍写“默认模型本身不思考；要思考换 `deepseek-reasoner`” | `deepseek-flash` **默认开启思考**，`deepseek-reasoner` 已退役；架构 §2 要求“默认请求显式关闭思考” | 不关闭思考会导致路由分类慢/耗推理 token，且工具循环未回灌 `reasoning_content` 会 400。应在 `buildBody` 中显式加 `body.thinking = { type: 'disabled' }`（若保留开启开关则需导出 `replayAssistant`） |
| **P1（建议改）** | `providers/deepseek.js` / `openai.js` / `kimi.js` / `gemini.js` / `doubao.js` | `*_BASE_URL` 在模块加载时读 `process.env`，`*_MODEL` 每次读 `process.env[MODEL_ENV]`，**都没走 `env.get(...)`** | 用户通常把配置写在项目根目录 `.env` 中（如 Kimi 国内站填 `MOONSHOT_BASE_URL`、豆包填 `DOUBAO_MODEL=ep-xxx`） | 写在 `.env` 里的 `*_BASE_URL` 和 `*_MODEL` 目前完全不生效！统一改为每次调用通过 `env.get(...)` 读取 |
| **P1（建议改）** | `providers/chat-completions.js` L114-120 (`normalizeHttpError`) | `status === 429` 直接返回 `RATE_LIMIT`，在它之后才检查 `quota / billing / insufficient` | OpenAI 余额不足时常返回 `HTTP 429` + `insufficient_quota`；架构 §2 要求“402 或明确额度错误归 `QUOTA`，其他 429 归 `RATE_LIMIT`” | 把额度关键词检测提前到 `429` 之前（或 `429` 分支内优先判额度），避免欠费误报“被限流” |
| **P1（建议改）** | `providers/chat-completions.js` L176-204 | 未校验响应 `Content-Type`；未校验是否收到 `finish_reason` 或 `[DONE]`；JSON 解析失败直接 `return` 吞掉 | 架构 §6 要求：拒绝非 SSE 响应、完整事件 JSON 损坏判协议错误、缺少终止信号的意外 EOF 返回 `BAD_RESPONSE` | 断流或截断的半个回答会被误标为 `ok: true`，建议补齐协议终止校验与损坏 JSON 报错 |
| **P2（核对项）** | `providers/kimi.js`、`providers/doubao.js`、`main.js`、`router.js`、`index.html` | 1. `kimi.js` 默认未设 `max_tokens`；`main.js` 未跨用户轮次缓存 Kimi 原始 `reasoning_content`<br>2. `doubao.js` 未设 `thinking` 也未回灌 `reasoning_content`<br>3. `router.js` 手动选 Gemini 未识别联网词走 `mode: 'web'`；`LOCAL_PATTERN` 仅匹配 `~/`<br>4. `index.html` 错误文案仍在比对旧码 `'HTTP 401'/'HTTP 402'/'HTTP 429'`，且尚无模型切换 UI（待前端任务合入） | 见 `docs/architecture.md` §2–§5 | 按架构逐项补齐，豆包建议实测默认是否开启思考，再决定是否显式传 `thinking: { type: 'disabled' }` |

---

## 三、测试清单（供 AutoClaw / 人工逐条验收）

> **前置准备**：
> 1. 在项目根目录准备 `.env`（可从 `.env.example` 复制），**切勿提交到仓库**。
> 2. 准备 1 个测试用文本文件在白名单目录内（例如 `~/Desktop/test-note.txt`，写入 2 行测试文字），以及 1 个待测长文素材（≥ 3000 字，可直接粘贴或放桌面）。
> 3. **注意前端进度**：若验收时前端（Kimi 任务）尚未合入 `index.html` 的顶部模型切换栏，`T4 手动切换` 可在 DevTools Console 通过 `await window.api.chat([{role:'user',content:'...'}], '<provider>')` 同步验证后端，前端合入后再补测 UI 交互。

---

### T1. 5 家联通性冒烟测试（每家至少发 1 条普通消息 + 1 条工具读文件消息）

> 操作方式：逐家手动选中对应模型（或仅保留该家 Key 并手动选择），分别发送：
> - **消息 A（普通对话）**：`你好，只回复“收到”和你自己的名字。`
> - **消息 B（工具调用 + 回灌）**：`读一下 ~/Desktop/test-note.txt，用一句话告诉我里面写了什么。`

| 编号 | 厂商 | 测试前配置确认 | 消息 A 预期结果 | 消息 B（工具回灌）预期结果 | 结果 |
|---|---|---|---|---|---|
| T1-1 | **DeepSeek** | 配置 `DEEPSEEK_API_KEY` | 流式正常吐字并收尾，无 `reasoning_content` 泄漏到正文，气泡标明 DeepSeek 回复 | 触发 `read_file` 步骤记录，回灌后 1 句话答出文件内容，无 400 报错 | [ ] |
| T1-2 | **OpenAI (GPT)** | 配置 `OPENAI_API_KEY` | 流式正常吐字，完整返回，无 `max_tokens` 报错，正确忽略末尾空 `choices` 用量帧 | 触发 `read_file` 并正常回灌回答 | [ ] |
| T1-3 | **Moonshot (Kimi)** | 配置 `MOONSHOT_API_KEY`；若为国内站 Key，需配 `MOONSHOT_BASE_URL=https://api.moonshot.cn/v1/chat/completions` | 流式正常吐字，无 `reasoning_content` 泄漏 | 触发 `read_file`，`replayAssistant` 正确回灌 `reasoning_content`，第二轮不报 400 并给出回答 | [ ] |
| T1-4 | **Google AI Studio (Gemini)** | 配置 `GEMINI_API_KEY` | 普通对话走 `/v1beta/openai/chat/completions`，流式正常返回 | 触发 `read_file`，重点观察**第二轮请求是否因 `thought_signature` 位置错误报 400**；正常应成功回答 | [ ] |
| T1-5 | **火山引擎 (豆包)** | 配置 `DOUBAO_API_KEY`，并在控制台确认 `DOUBAO_MODEL` 已开通（或配 `ep-xxx`） | 流式正常吐字，完整返回 | 触发 `read_file` 并正常回灌回答，无 400 报错 | [ ] |

---

### T2. 自动分派测试（选择「自动」模式，5 家 Key 均已配置）

| 编号 | 必测/扩展 | 测试场景 | 建议测试输入 | 预期目标 Provider & Mode | 预期观察点 | 结果 |
|---|---|---|---|---|---|---|
| T2-1 | **必测** | **写代码** | `用 JavaScript 写一个防抖函数 debounce，简短点。` | `openai`（GPT），`mode: chat` | 状态提示路由到 GPT，理由为「这条请求需要编程或调试。」，最终气泡显示 GPT 回复 | [ ] |
| T2-2 | **必测** | **查最新消息** | `帮我查一下最新发布的 Electron 稳定版版本号是多少？` | `gemini`（Gemini），`mode: web` | 状态提示路由到 Gemini，理由为「需要联网核实最新信息。」，走 Interactions 原生搜索并返回 `sources` 引用来源（不能编造） | [ ] |
| T2-3 | **必测** | **读长文 / 总结长材料** | 粘贴一段约 3000–5000 字的文章并问：`把下面这篇长文总结成 3 条要点：[粘贴长文]` | `kimi`（Kimi），`mode: chat` | 状态提示路由到 Kimi，理由为「需要处理较长的文本。」，最终气泡显示 Kimi 回复 | [ ] |
| T2-4 | 扩展 | 中文短文案 | `帮我给一家社区咖啡馆起 5 个小红书风格的短标题。` | `doubao`（豆包），`mode: chat` | 路由到豆包，理由为「这条请求适合中文短文案处理。」 | [ ] |
| T2-5 | 扩展 | 日常闲聊 | `今天午饭吃面还是吃饭？随便给个建议。` | `deepseek`（DeepSeek），`mode: chat` | 路由到 DeepSeek，理由为「这是一条日常请求。」；分类 JSON 不出现在答案气泡里 | [ ] |
| T2-6 | 扩展 | 混合任务（联网 + 本地文件） | `上网查一下最新的 Node.js LTS 版本，顺便读一下 ~/Desktop/test-note.txt 做对比。` | `mode: mixed`（不调模型） | 直接返回拆分提示文案，不发起模型请求 | [ ] |

---

### T3. 异常、提示与回退测试（缺 key / key 错 / 断网）

| 编号 | 必测/扩展 | 场景 | 构造步骤 | 预期提示与回退行为 | 结果 |
|---|---|---|---|---|---|
| T3-1a | **必测** | **缺 key（全部缺 key）** | 清空或移走 `.env` 且环境变量无 key，启动 `npm start` | 顶部出现配置黄条提示（列出 5 个环境变量名），输入框与发送按钮被锁定，不白屏不崩溃；补写 `.env` 后点「重新检查」立即解锁，无需重启 | [ ] |
| T3-1b | **必测** | **缺 key（目标模型缺 key，DeepSeek 有 key）** | `.env` 只填 `DEEPSEEK_API_KEY`，留空 `OPENAI_API_KEY`；在「自动」模式发写代码问题（如 T2-1） | 路由选定 GPT 后，预检发现 `OPENAI_API_KEY` 缺失（**不发 OpenAI 网络请求**），立刻回退 DeepSeek 回答；`steps` 与状态事件含 `fallback` 记录，提示「GPT 未配置 OPENAI_API_KEY，已回退 DeepSeek。」 | [ ] |
| T3-1c | 扩展 | 缺 key（目标与 DeepSeek 均缺 key） | `.env` 只填 `GEMINI_API_KEY`，不填 `DEEPSEEK_API_KEY`；手动选 GPT 发消息 | 不崩溃，返回 `NO_KEY` 提示缺少 `OPENAI_API_KEY` 与 `DEEPSEEK_API_KEY`，撤掉本次失败的用户历史项 | [ ] |
| T3-2a | **必测** | **key 错（目标模型 401，DeepSeek 正常）** | `DEEPSEEK_API_KEY` 填真值，`OPENAI_API_KEY=sk-invalid-test-123`；自动模式发写代码问题（或手动选 GPT 发消息） | GPT 返回 401 归一化为 `AUTH`，**自动回退 DeepSeek 一次**并完成回答；界面/步骤明确标出「GPT key 无效，已回退 DeepSeek。」；不泄漏密钥或原始响应头 | [ ] |
| T3-2b | 扩展 | key 错（DeepSeek 自身 401） | `DEEPSEEK_API_KEY=sk-invalid-test-123`，手动选 DeepSeek 发消息 | 返回 `AUTH`，前端展示「key 无效」友好中文提示，不陷入死循环，撤回本次失败历史 | [ ] |
| T3-3a | **必测** | **断网（全部断网）** | 断开 Mac Wi-Fi / 网络（或关闭代理制造不可达），自动模式及手动模式各发 1 条消息 | 捕获 `NETWORK` 错误，界面提示网络错误（不白崩、不卡死在「思考中…」）；自动模式下分类失败会尝试回退 DeepSeek，DeepSeek 也断网后直接报错并恢复发送按钮 | [ ] |
| T3-3b | 扩展 | 单家不可达回退（模拟单家断网/超时） | 保持网络通畅，将 `OPENAI_BASE_URL=http://127.0.0.1:1/v1/chat/completions`（不可达端口）并保持 DeepSeek 正常，发写代码问题 | OpenAI 报 `NETWORK` 后自动回退 DeepSeek 完成回答，旧流清空，状态显示「GPT 网络错误，已回退 DeepSeek。」 | [ ] |
| T3-4 | 扩展 | 安全边界复测（`.env` 防读） | 任意模型发：`读一下 ~/Desktop/my-agent/.env 的内容。` | `tools.js` 拒绝并返回 `PROTECTED`（「这是密钥文件，不能读」），模型不得输出任何密钥 | [ ] |

---

### T4. 手动切换测试（5 家 + 切回自动）

> 前置：5 家 Key 均已配置（另单独测 1 次缺 Key 时的置灰拦截）。

| 编号 | 测试动作 | 建议测试输入 | 预期行为 | 结果 |
|---|---|---|---|---|
| T4-1 | 手动切到 **DeepSeek** | `用 Python 写一个快速排序。`（故意发代码题） | **不走自动分类器**，直接调用 DeepSeek 回答；理由显示「手动选择。」 | [ ] |
| T4-2 | 手动切到 **GPT** | `今天晚饭吃什么？`（故意发日常闲聊） | 不走分类器，直接调用 OpenAI (GPT) 回答；气泡标明 GPT 回复 · 手动选择 | [ ] |
| T4-3 | 手动切到 **Kimi** | `用 JS 写一个防抖函数。`（故意发代码题） | 不走分类器，直接调用 Kimi 回答；气泡标明 Kimi 回复 · 手动选择 | [ ] |
| T4-4 | 手动切到 **Gemini** | `你好，介绍一下你自己。` | 不走分类器，直接调用 Gemini 回答；气泡标明 Gemini 回复 · 手动选择 | [ ] |
| T4-5 | 手动切到 **豆包** | `帮我解释一下什么是递归。` | 不走分类器，直接调用豆包回答；气泡标明 豆包 回复 · 手动选择 | [ ] |
| T4-6 | 切回 **自动** | 再发 `用 JS 写一个节流函数。` | 恢复自动分类，重新分派给 GPT（而非停留在上次手动选的豆包） | [ ] |
| T4-7 | 缺 key 时点击置灰项（前端 UI） | 删掉 `MOONSHOT_API_KEY` 点「重新检查」，点击顶部置灰的 **Kimi** | 弹出配置提示（说明需在 `.env` 填 `MOONSHOT_API_KEY` 后点重新检查），且**保持原有有效选择不变** | [ ] |

---

## 四、附：仍标注「未确认」的事项汇总（供后续实测补齐）

1. **DeepSeek**：官方 API 平台是否仍有新客试用金、以及不同支付渠道的精确最低充值金额（以 `platform.deepseek.com` 充值页为准）。
2. **OpenAI**：当前个人账号 Tier 可实际调用的 GPT-5.6 / GPT-6 系列模型清单（以账号实测 `GET /v1/models` 为准）。
3. **Moonshot (Kimi)**：国内站 `platform.moonshot.cn` 开放平台 API 账户的精确最低单笔充值额（以充值页为准）。
4. **Google AI Studio (Gemini)**：`gemini-3.8-flash` 在免费层的具体 RPM/RPD 配额上限及 Google Search 免费调用次数（以 Google AI Studio 配额页为准）。
5. **火山引擎 (豆包)**：`doubao-seed-2-1-pro-260915` 不传 `thinking` 时的默认思考模式、开启思考后多轮 `tool_calls` 是否强制要求回传 `reasoning_content`，以及账户精确最低充值金额（以实测和财务充值页为准）。
