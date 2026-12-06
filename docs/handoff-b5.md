# B5 交付：独立聊天 App（`apps/chat/`）

## 起因

除了多 AI 协作干活的 Harness 主程序，用户还需要一个轻量、纯粹的独立桌面聊天应用：只调用 `providers/`、不触碰项目文件、支持多家模型随时切换、流式实时回答并把历史记录保存在本机。按任务板第十三阶段线 D 的 B5 要求，在独占目录 `apps/chat/` 下实现独立 Electron 聊天入口，界面样式严格对齐 `docs/ui-mockups/design-system.html` 与 `docs/ui-mockups/main-v31.html` 的聊天区规范。

## 改了什么

### 1. `apps/chat/` 新增独立聊天 App（零新增外部依赖，只引用 `providers/`）

- [`apps/chat/package.json`](file:///Users/a1/Desktop/my-agent/apps/chat/package.json)：独立应用入口描述（`"main": "main.js"`），支持 `npx electron apps/chat` 直接启动，也便于后续 C6 独立打包为 Mac `.dmg`。
- [`apps/chat/store.js`](file:///Users/a1/Desktop/my-agent/apps/chat/store.js)：本机历史与设置持久化模块（`createChatStore`、`getDefaultDataDir`、`deriveTitleFromContent`）：
  - 会话文件原子写入 `dataDir/conversations/<id>.json`（`0o600` 权限，先写 `.tmp` 再 `renameSync`），绝不存储任何 API Key；
  - 支持创建、按 `updatedAt` 倒序列出、读取、追加消息（自动从首条用户消息生成标题）、更新、删除对话及系统提示词设置；严格校验 ID 格式防止路径穿越。
- [`apps/chat/service.js`](file:///Users/a1/Desktop/my-agent/apps/chat/service.js)：聊天核心业务层（`createChatService`、`VENDOR_META`、`resolveChatProvider`），**严格只使用 `providers/`**（不依赖 `workers/` 或 `project/`）：
  - 支持 DeepSeek、GPT（OpenAI）、Kimi、Gemini、豆包、智谱 GLM（免费纯文本通道）及自定义 OpenAI 兼容模型的多家切换，实时检测各家 `availability`；
  - 透传 `onDelta` 流式增量回调（非流式通道如智谱纯文本自动补发一次完整增量，保持前端统一流式体验）；
  - 支持同一会话内中途切换模型续聊、随时取消流式生成（`cancelStream` 保留已生成片段并标记 `cancelled: true`）、错误全量脱敏（`sanitizeErrorDetail`）。
- [`apps/chat/main.js`](file:///Users/a1/Desktop/my-agent/apps/chat/main.js)：独立 Electron 主进程入口（`registerChatIpc`、`createWindow`、`bootElectronApp`）：
  - 安全窗口配置：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`，拦截外部导航与弹窗，窗口最小 `1024×700`、纯黑底 `#000000`、macOS `hiddenInset` 标题栏；
  - 注册 `chat:list-models`、`chat:list-conversations`、`chat:get-conversation`、`chat:create-conversation`、`chat:update-conversation`、`chat:delete-conversation`、`chat:get-settings`、`chat:save-settings`、`chat:send`（推流 `chat:delta` / `chat:done` / `chat:error`）、`chat:cancel` 共 10 个 IPC 通道。
- [`apps/chat/preload.js`](file:///Users/a1/Desktop/my-agent/apps/chat/preload.js)：最小权限 `contextBridge` 桥接脚本，仅暴露 `window.chatApi`。
- [`apps/chat/index.html`](file:///Users/a1/Desktop/my-agent/apps/chat/index.html)、[`apps/chat/styles.css`](file:///Users/a1/Desktop/my-agent/apps/chat/styles.css)、[`apps/chat/renderer.js`](file:///Users/a1/Desktop/my-agent/apps/chat/renderer.js)：
  - 视觉严格对齐 `docs/ui-mockups/design-system.html` 与 `main-v31.html` 聊天区：纯黑底 `#000`、浮起圆角侧栏 `#111113`、灰卡片 `#1c1c1e`、灰气泡 `#2c2c2e`、唯一白底主按钮、厂商色圆点（DeepSeek `#4d6bfe` / GPT `#ececf1` / Kimi `#b9c3d3` / Gemini `#8b9cff` / 豆包 `#4ea1ff` / 智谱 `#c38cff`）、唯一强调绿 `#34c77b`、错误红 `#ff6961`、消息列宽 `740px`、`16px/1.8` 正文与底部圆角指挥条输入框；
  - 支持可收起历史侧栏、历史搜索、新建/切换/删除会话、顶栏一键切换模型、实时流式打字光标与停止按钮、安全 HTML 转义 Markdown 渲染（代码块一键复制）与系统提示词设置弹窗。

### 2. 专项测试

- [`test/b5-chat-app.js`](file:///Users/a1/Desktop/my-agent/test/b5-chat-app.js)：新增 B5 专项测试（开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口并打印计数），覆盖架构边界检查（不依赖 `workers/` 与 `project/`）、本机历史持久化与非法 ID 拦截、多家模型切换与 SSE 流式回答（DeepSeek → Kimi 同会话续聊）、中途取消生成保留片段、Electron IPC 推流与密钥脱敏。

## 验证结果（未跑任何 git 命令，未读 `.env`）

1. **语法检查**：
   ```bash
   node --check apps/chat/store.js apps/chat/service.js apps/chat/main.js apps/chat/preload.js apps/chat/renderer.js
   → exit 0
   ```
2. **B5 专项测试**：
   ```bash
   node test/b5-chat-app.js
   → 5 passed, 0 failed
   ```

## 本地启动与 C6 打包说明

- **本地真机运行**（宿主终端）：
  ```bash
  npx electron apps/chat
  ```
- **C6 打包入口**：独立聊天 App 的 Electron 入口为 `apps/chat/main.js`（目录 `apps/chat/` 已含独立 `package.json`），运行时仅依赖项目根 `providers/` 目录。

## 遗留

- 线 D 沙盒无法直接启动 Electron GUI 进程与全量 `npm test`，已按任务板规则完成本行专项测试（`5 passed, 0 failed`）与全文件语法检查。
- 后续若线 B（B2）交付 `ipc/keys.js` 的 `safeStorage` 密钥存取，C6 打包前可在 `apps/chat/main.js` 接入同一宿主密钥源。
