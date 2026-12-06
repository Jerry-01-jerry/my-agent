老板真跑命令（用设置里已加的 MiniMax 服务跑写手考卷 1 题，费用 ≤ ¥1）：`cd ~/Desktop/my-agent && ./node_modules/.bin/electron evals/writer-exam/run.cjs --provider minimax --tasks t01-slugify`

# D4 交付：自定义服务厂商预设 + MiniMax-M4 多轮思考回灌 + 引导页第 22 条修复

## 起因

1. `docs/bugs-boss.md` 第 21 条：老板在设置里添加 MiniMax 自定义服务时，只有空白的名称/地址/模型/声明厂商四个输入框，不填地址报错「接口地址（baseUrl）格式非法」，「声明厂商」看不懂；同时 MiniMax-M4 / MiniMax-M3.1-Flash 多轮工具调用要求把完整回复（含 `reasoning_content` / `tool_calls`）放回历史，且基础地址 `/v1` 需要自动补全 `/chat/completions`。
2. `docs/bugs-boss.md` 第 22 条：D3 引导页「怎么提需求」截图暴露 4 处小问题（评审专家卡片「异厂逐条验收」太术语、场景 3 问评审专家「配色看着舒服吗」不对口、「第 4 / 4 步」与底部 6 个点对不上、演示头像为「经/工/评」单字与正式成员头像不一致）。

## 改了什么

- **`providers/custom-presets.js`（新增）**：新增常见 OpenAI 兼容厂商预设表 `CUSTOM_PROVIDER_PRESETS` 与读取/自动补全接口（`listCustomProviderPresets`、`getCustomProviderPreset`、`inferVendorFromBaseUrl`、`resolveCustomProviderPresetInput`），支持国内/海外端点切换、默认模型与推荐模型列表、自动填充 `declaredVendor`。
- **`providers/secret-store.js`**：
  - `OFFICIAL_VENDOR_DOMAINS` 补入 `api.minimax.io`（MiniMax 海外）与 `api.z.ai`（智谱海外）。
  - `addCustomProvider` 支持传入 `presetId` / `endpointId` 自动补全名称、接口地址、模型和 `declaredVendor`，未传 `presetId` 时也会按官方域名自动推断 `declaredVendor`。
  - `classifyCustomVendorEndpoint` 与 `addCustomProvider` 报错文案改为人话（保留原有 `INVALID_URL` / `HTTPS_REQUIRED` / `VENDOR_REQUIRED` 错误码）。
- **`providers/chat-completions.js`**：
  - 新增并导出 `deriveChatCompletionsUrl(rawUrl)`，`createOpenAICompatibleProvider` 发请求前自动将 `/v1` 等基础地址补全为 `/chat/completions`（已含 `/chat/completions` 则原样保留）。
  - `makeChatAccumulator` 兼容 `delta.reasoning_content`、`delta.reasoning` 与流式分块的 `delta.reasoning_details` 合并。
  - 新增并导出 `replayAssistantMessage(message, meta)`，完整保留 `tool_calls`、`reasoning_content`、`reasoning_details` 与 `callMeta`/`callFnMeta`；`createOpenAICompatibleProvider` 默认 `replayAssistant` 改为调用此函数。
- **`providers/index.js`**：重新导出 `providers/custom-presets.js` 的预设表与读取接口。
- **`ipc/keys.js`**：新增 `keys:presets` 频道（返回 `{ ok: true, presets }`）供设置页读取厂商预设表；本行按边界要求未改 `ui/settings` 与 `index.html`（界面接线留给 C8/C9 之后）。
- **`workers/api-writer.js`**：仅 2 处最小改动——引入 `replayAssistantMessage` 并在 `runApiWriterLoop` 里作为 `resolvedProvider.replayAssistant` 的兜底，未改动盲测适配器（`runApiBlindTester` / `createApiRoleSplitAdapter`）。
- **`evals/writer-exam/run.cjs`**：支持 `--provider <自定义服务名>` 直接读取设置里保存的自定义服务（兼容 Electron `safeStorage` 与 `plain-0600`），并加上 `require.main === module` 守卫与 MiniMax 价格估算，便于老板一键真跑单题。
- **`ui/onboarding/index.html`、`ui/onboarding/onboarding.js`、`ui/onboarding/onboarding.css`**（仅改 `ui/onboarding/`，修复第 22 条全部 4 处）：
  1. 评审专家卡片「异厂逐条验收」→「换一家 AI 逐条核对」；
  2. 场景 3 改为「@评审专家 这页的数字有来源吗？」，回复改为「第 2 项数据缺来源链接，已标出来等你确认」；
  3. 底部 `#dots` 改为 4 个点（对应第 1–4 / 4 步），欢迎页与完成页隐藏进度点，第 4 / 4 步准确点亮第 4 个点；
  4. 演示区头像统一改为 `ui/logos.js` 正式成员图标（DeepSeek / Gemini / GPT + `.logo-plate`），移除「经/工/评」单字头像。
- **`test/d4-presets-minimax-onboarding.js`（新增）**、**`test/d3-onboarding-how-to-ask.js`（同步 4 个进度点断言）**：覆盖厂商预设表、`keys:presets`、人话报错、URL 补全、MiniMax-M4 两轮工具调用完整保留 `reasoning_content`/`reasoning_details`/`tool_calls` 的桩端到端回归、写手考卷读取自定义服务与引导页第 22 条 4 处修复。

## 厂商预设官方文档来源（2026-12-04 核对）

| 厂商 | 预设接口地址 | 预设模型 | 官方文档来源 |
|---|---|---|---|
| MiniMax | 国内 `https://api.minimaxi.com/v1`；海外 `https://api.minimax.io/v1` | `MiniMax-M4`、`MiniMax-M3.1-Flash` | [MiniMax OpenAI SDK Docs](https://platform.minimax.io/docs/api-reference/text-openai-api) |
| 千问（阿里云百炼） | 国内 `https://dashscope.aliyuncs.com/compatible-mode/v1`；海外 `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `qwen3-coder-plus`、`qwen3-max`、`qwen-plus` | [阿里云百炼 OpenAI Chat 接口兼容](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope) |
| 智谱 GLM | 国内 `https://open.bigmodel.cn/api/paas/v4`；海外 `https://api.z.ai/api/paas/v4` | `glm-5`、`glm-4.7-flash` | [智谱 AI OpenAI API 兼容文档](https://docs.bigmodel.cn/cn/guide/develop/openai/introduction)、[Z.ai Connect Models](https://zcode.z.ai/en/docs/configuration) |
| 硅基流动（SiliconFlow） | 国内 `https://api.siliconflow.cn/v1`；海外 `https://api.siliconflow.com/v1` | `deepseek-ai/DeepSeek-V3.2`、`Qwen/Qwen3-Coder-480B-A35B-Instruct`、`zai-org/GLM-4.7` | [硅基流动中文文档](https://docs.siliconflow.cn/docs/usercases/use-siliconcloud-in-OpenClaw)、[SiliconFlow Quick Start](https://docs.siliconflow.com/en/userguide/quickstart) |
| OpenRouter | 全球 `https://openrouter.ai/api/v1` | `openai/gpt-5.2`、`anthropic/claude-sonnet-4.5`、`google/gemini-2.5-pro` | [OpenRouter API Reference](https://openrouter.ai/docs/api_reference/overview) |

## 测试结果

- `node test/d4-presets-minimax-onboarding.js`：**5 passed, 0 failed**（含 MiniMax-M4 两轮工具调用不丢 `reasoning_content` / `reasoning_details` / `tool_calls` 桩端到端验证）
- `node test/b2-keys-balance.js`：**4 passed, 0 failed**
- `node test/c3-onboarding-outro-icons.js`：**4 passed, 0 failed**
- `node test/d3-onboarding-how-to-ask.js`：**5 passed, 0 failed**
- `node test/writer-exam.js`：**6 passed, 0 failed**

## 遗留与宿主复验

- 本线沙盒禁止监听本地回环端口（`listen EPERM 127.0.0.1`），`npm test`（`test/unit.js` 内含本地 HTTP 假服务）与真实 Electron 进程需在宿主终端补跑：
  - 全量单测：`cd ~/Desktop/my-agent && npm test`
  - MiniMax 真跑写手考卷 1 题（自动读取设置里加密保存的 MiniMax 服务）：`cd ~/Desktop/my-agent && ./node_modules/.bin/electron evals/writer-exam/run.cjs --provider minimax --tasks t01-slugify`
- 设置页界面接入 `keys:presets` 下拉选厂商与国内/海外切换留待 C8/C9 之后由线 C 接线（本行已按要求不碰 `ui/settings` 与 `index.html`）。
