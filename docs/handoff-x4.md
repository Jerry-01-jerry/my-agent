# X4 交付：写手稳健（限频重试与备用模型续跑 / 写后轻量语法检查 / 任务与读文件图片输入）

- **执行者**：Gemini（Antigravity · Gemini 4 Neon · High）
- **日期**：2026-12-05
- **Node 版本**：`v24.22.1`
- **真跑说明**：按看板要求不跑任何花钱的真调用，全部通过桩模型验证。

---

## 起因

X3 ⓪ 对照表（OpenCode / Codex CLI / Gemini CLI）中，Muse 选定四项 harness 级短板由 X4/X5 补齐，其中写手引擎侧三项由 X4 落地：
1. **限频/报错直接中断**：此前 `workers/api-writer.js` 循环内遇到 `RATE_LIMIT`（429）、`OVERLOADED`（503）或临时网络错即直接失败返回，没有同模型退避重试，也不能在重试失败或额度耗尽时带着当前消息历史切换到项目层提供的备用模型接着跑。
2. **改完文件无即时语法反馈**：此前 `write_file`/`edit_file`/`hashline_edit`/`apply_patch` 只做文本/锚点匹配，写坏 JS/JSON/HTML 只能等写手后续想起来跑命令才暴露，多耗轮次。
3. **缺少用户图片输入通道**：此前只有写手调用 `screenshot` 后单向把网页截图喂给视觉模型；任务入参不支持本地图片路径列表，`read_file` 读 `.png/.jpg` 等图片文件会被 `looksBinary` 当成 `BINARY_FILE` 拒读。

---

## 改了什么（按文件）

### 1. `workers/harness-tools.js`
- **② 写后轻量语法检查**：
  - 新增 `SYNTAX_CHECK_TIMEOUT_MS = 2000`、`checkHtmlTagMatching(html)`、`runPostWriteSyntaxCheck(absPath, relPath, content, opts)`：
    - `.js` / `.cjs` / `.mjs`：调用 `spawnSync(process.execPath, ['--check', absPath], { timeout: <=2000, env: { PATH, ELECTRON_RUN_AS_NODE: '1' } })`（在 Electron 宿主里也能安全以纯 Node 校验，不弹窗），将绝对路径清洗为相对路径并截断报错；超时自动跳过不阻断写入。
    - `.json`：进程内 `JSON.parse(content)`。
    - `.html`：先剥离注释、`<!DOCTYPE>`、`<script>...</script>`、`<style>...</style>`（保行号，避免脚本里 `<` 误报），查未闭合 `<script>/<style>` 与标签栈配对（忽略 HTML5 void 标签与自闭合标签）。
    - 其他扩展名（`.md`/`.css`/`.txt`/`.py` 等）直接返回 `{ checked: false }` 不检查。
- **③ 本地图片附件工具 & 多模态目标摘要兼容**：
  - 新增 `IMAGE_MIME_TYPES`（`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`）、`MAX_IMAGE_INPUT_BYTES`（5MB）、`getImageMimeType`、`loadLocalImageAttachment`（校验扩展名、拒绝敏感文件名与符号链接、限制 ≤5MB、按需转 `data:<mime>;base64,...`）。
  - `extractGoalSummary` 兼容首条 `user` 消息 `content` 为多模态数组时提取文本部分。

### 2. `workers/api-writer.js`
- **① 限频/503/临时网络退避重试 + 备用模型无缝切换接口**：
  - 新增 `DEFAULT_MAX_TRANSIENT_RETRIES = 3`、`DEFAULT_RETRY_BASE_DELAY_MS = 1500`、`DEFAULT_RETRY_MAX_DELAY_MS = 30000`、`isQuotaErrorResult`、`isTransientRetryableError`、`sanitizeMessagesForFallback`。
  - `runApiWriterLoop` 新增参数 `fallbackModels = []`、`maxTransientRetries`、`retryBaseDelayMs`、`retryMaxDelayMs`（同步透传至 `createApiRoleSplitAdapter` 与 `createApiWriterExecutor` 留给 X2 线 A 接线）：
    - 遇 429（`RATE_LIMIT`）/ 503（`OVERLOADED`）/ 临时网络错（`NETWORK` 或抛异常）：同模型退避重试最多 3 次，有 `retryAfterMs` 时尊重 `Retry-After`、无则指数退避，推送 `onEvent({ type: 'retry', ... })`。
    - 遇额度耗尽/余额不足（`QUOTA` / HTTP 402）：**0 次重试**，直接尝试切换备用模型或返回 `resumable: true`。
    - 重试耗尽或额度耗尽时，若 `fallbackModels` 中有可用且已配置 key 的备用模型：带当前完整 `messages` 历史切换（跨厂自动剥离旧厂商 `reasoning_content` / `extra_content`，切到非视觉模型时自动把历史 `image_url` 降级为文字说明防 400），更新 `activeProvider`/`activeRequestModel`/`activeSupportsVision`（同步刷新 `toolExec.setSupportsVision` 与末尾回显厂商核验口径），推送 `onEvent({ type: 'model_switched', from, to, error, reason, message: '<X> 被限频，已换 <Y> 接着做' })` 并记录到返回结果 `modelSwitches`。
- **② 写/改文件后自动轻量语法检查回传**：
  - `createSandboxToolExecutor` 在 `write_file`、`edit_file`、`hashline_edit` 与 `apply_patch`（逐个新建/修改文件）落盘后自动执行 `runPostWriteSyntaxCheck`（≤2s）；语法不通过时在工具结果里拼入 `syntaxError`、`syntaxCheck`（或 `syntaxErrors`）与 `hints`，不破坏写入结果结构，让模型下一轮立即看见并修复。
- **③ 任务入参与 `read_file` 图片多模态支持**：
  - `runApiWriterLoop` 支持 `images` 入参或 `task.images`（本地路径列表，同步在 `createApiRoleSplitAdapter` / `createApiWriterExecutor` 透传，供 X5 对接）：
    - 模型支持视觉（`supportsImageInputForModel`）：首条 `user` 消息改为 OpenAI 多模态数组，附上全部 `image_url`（`data:<mime>;base64,...`）。
    - 模型不支持视觉：首条 `user` 消息保持纯文本，写明 `用户附了 N 张图，当前模型看不了图（...）。`。
  - `read_file` 读 `.png/.jpg/.jpeg/.webp/.gif`（≤5MB）时不再报 `BINARY_FILE`：
    - 视觉模型：返回 `{ ok: true, isImage: true, visionSupported: true, imageAttached: true }` 并推入 `pendingVisionImages`，本批工具结果后紧跟多模态 `user` 消息附上 `image_url`。
    - 纯文本模型：返回 `{ ok: true, isImage: true, visionSupported: false, imageAttached: false, notice: '用户附了 1 张图，当前模型看不了图（...）。' }`，不发 `image_url`。

### 3. `test/x4-writer-resilience.js` & `test/unit.js`
- 新增 8 条专项单测（开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口，已挂入 `test/unit.js`），完整覆盖 ①a/①b/①c/①d、②a/②b、③a/③b。

---

## 对接接口约定（给 X2 线 A / X5 线 D）

1. **给 X2（项目层备用写手列表接线）**：
   - 调用 `runApiWriterLoop` / `createApiWriterExecutor` / `createApiRoleSplitAdapter` 时传入 `fallbackModels: [{ providerId, model?, provider?, hostConfig?, declaredFamily?, minCallIntervalMs? }]`。
   - 监听 `onEvent` 的 `type === 'retry'` 与 `type === 'model_switched'`（`ev.message` 直接可用于项目主群播报，如 `deepseek-flash 被限频，已换 kimi-k3.1-pro 接着做`）。
   - 返回结果新增 `modelSwitches`、`transientRetries`、`activeProviderId`、`activeModel`。
2. **给 X5（主群传图给写手）**：
   - 传入 `task.images = ['/abs/path/to/img1.png', ...]`（或 `runApiWriterLoop({ images: [...] })`），支持 `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`、单张 ≤5MB、最多 8 张。

---

## 测试证据（串行执行，Node `v24.22.1`，零真实 API 调用）

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| X4 专项单测 | `env -u ELECTRON_RUN_AS_NODE node test/x4-writer-resilience.js` | **8 passed, 0 failed** |
| 全量单元测试 | `env -u ELECTRON_RUN_AS_NODE npm test` | **1002 passed, 0 failed** |
| 全量集成测试 | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **47 passed, 0 failed, 7 skipped** |
