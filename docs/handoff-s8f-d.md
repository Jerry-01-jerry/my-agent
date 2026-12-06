# S8F-D 交付：修复聊天 App 密钥存储（P1-2）与切厂商模型串用（P1-4）

## 起因
S8 审查报告（`docs/review-s8.md`）暴露了独立聊天 App（`apps/chat/`）的两条 P1 问题：
1. **P1-2**：打包后的聊天 App 排除了 `.env`，`availabilityOf()` 与 `sendMessage()` 仅读环境变量/`.env`，既未接入主应用 B2 的 `safeStorage` 密钥库，设置弹窗里也没有填写 API Key 的入口，导致干净机器安装 DMG 后所有模型均不可用且无处配置。
2. **P1-4**：界面 `selectProvider()` 切换厂商时只更新了 `providerId`、未同步重置 `model`；随后发送时 `service.js` 见 `conv.providerId === effectiveProviderId` 便复用旧 `conv.model`，导致从 DeepSeek 切到 Kimi 后实际请求携带 `provider: kimi, model: deepseek-flash`，真机调用必报错。

## 改了什么

### 1. `apps/chat/service.js`
- **P1-2 根因 → 修法**：
  - 根因：可用性检测与发送路径未读取 `providers/secret-store.js`，且未指定与主应用共享的 `~/.my-agent/secrets.enc.json` 路径；同时 `providers/openai.js` 无 `projectChat`，仅在 `safeStorage` 有 OpenAI key 时无法直连 API。
  - 修法：引入 `providers/secret-store.js` 的 `createSecretStore`（未修改 `secret-store.js`）并默认绑定共享路径 `getSharedSecretsPath()`（`~/.my-agent/secrets.enc.json`，支持 `MY_AGENT_SECRETS_PATH` 覆盖）；新增统一凭据解析 `resolveEffectiveHostConfig()`，按 `显式注入 hostConfig > safeStorage（secret-store）> 环境变量/.env` 优先级读取，使 `listModels()` 与 `sendMessage()` 口径完全一致；对仅有 `safeStorage` API Key 的 OpenAI 补齐 `chatCompletions` 直连路径；暴露 `listKeys` / `setKey` / `deleteKey` / `getKeyGuide` 服务方法（仅返回末 4 位掩码，绝不回传明文）。
  - 回归测试：`test/s8f-d-chat-fixes.js` 第 1、2、3 项。
- **P1-4 根因 → 修法**：
  - 根因：`sendMessage()` 仅比对 `conv.providerId === effectiveProviderId` 就复用 `conv.model`，未校验该模型是否属于新厂商；`updateConversation()` 切换 `providerId` 时也未重置 `model`。
  - 修法：新增 `BUILTIN_MODEL_PATTERNS`、`getDefaultModelForProvider()` 与 `isModelCompatibleWithProvider()`；在 `service.updateConversation()` 中检测到厂商变更且未传入兼容模型时自动重置为新厂商默认模型；在 `sendMessage()` 中同样校验 `conv.model` 是否属于目标厂商，不兼容则拒绝复用并回退为当前厂商默认模型。
  - 回归测试：`test/s8f-d-chat-fixes.js` 第 4、5 项。

### 2. `apps/chat/store.js`
- **根因 → 修法**：`updateConversation()` 修改 `providerId` 但未传 `model` 时会保留旧厂商模型名；改为检测 `conv.providerId !== prevProviderId` 且未显式传 `model` 时清空 `conv.model`，从持久层杜绝跨厂商模型残留。
- 回归测试：`test/s8f-d-chat-fixes.js` 第 5 项。

### 3. `apps/chat/main.js` & `apps/chat/preload.js`
- 在 `registerChatIpc()` 新增 `chat:list-keys`、`chat:set-key`、`chat:delete-key`、`chat:get-key-guide` 四个主进程 IPC 通道，并通过 `preload.js` 最小权限暴露 `window.chatApi.listKeys / setKey / deleteKey / getKeyGuide`（零明文 key 透出）。
- 回归测试：`test/s8f-d-chat-fixes.js` 第 4 项、`test/b5-chat-app.js` 第 1、5 项。

### 4. `apps/chat/index.html`、`apps/chat/styles.css`、`apps/chat/renderer.js`
- **P1-2 界面入口**：在设置弹窗新增「AI 账户」标签页（默认首屏）与「通用设置」标签页，支持粘贴保存/清除各内置厂商 API Key、仅展示末 4 位掩码及密钥来源（`已加密保存` / `来自环境变量/.env`），保存或清除后立即刷新顶栏模型就绪状态；并在未配置任何模型时于欢迎页与报错横幅提供直达「AI 账户」按钮。
- **P1-4 前端原子切厂商**：`selectProvider(providerId)` 在调用 `api.updateConversation()` 时同一步传入 `{ providerId, model: nextModel }`，将模型原子重置为新厂商默认模型。
- 回归测试：`test/s8f-d-chat-fixes.js` 第 4 项（在 `vm` 沙盒中真实加载 `apps/chat/renderer.js`，完整走通 `renderer → IPC → service` 切换链路）。

### 5. `test/s8f-d-chat-fixes.js`（新增）
- 开头加载 `test/_isolate-env.js`，具备 `require.main === module` 直跑入口并打印计数，覆盖无环境变量仅 `safeStorage` 发送、`safeStorage` 优先级与回退、与主应用共享 `~/.my-agent/secrets.enc.json`、`renderer → IPC → service` 切厂商回归、以及 `service` 侧跨厂商残留兜底。

## 测试结果（Node v24.22.1）
- `node test/s8f-d-chat-fixes.js`：**5 passed, 0 failed**
- `node test/b5-chat-app.js`：**5 passed, 0 failed**

## 遗留 / 宿主终端复验命令
- 桌面沙箱禁止本地回环端口监听（`listen EPERM 127.0.0.1`），无法在本沙箱跑全量 `npm test`；请在宿主终端执行全量复验：
```bash
cd ~/Desktop/my-agent && node test/s8f-d-chat-fixes.js && node test/b5-chat-app.js && npm test
```
