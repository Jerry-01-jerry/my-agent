# 交付文档：D1（用 ChatGPT 登录 · Sign in with ChatGPT 开源直连流程）

> **给老板的一句终端真登录验证命令（自动拉起浏览器完成登录，并用真实套餐令牌跑一次最小 Responses API 请求，打印 `observedModel` 回显）：**
> ```bash
> cd ~/Desktop/my-agent && node auth/login-cli.js
> ```
> （如需强制重登：`cd ~/Desktop/my-agent && node auth/login-cli.js --relogin`；指定探测模型：`--model gpt-5-mini`）

- **行号 / 线**：`D1`（线 D · `Gemini 桌面版 · 任务模式 · Neon`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`
- **参考官方现行文档**：
  - [Sign in with ChatGPT Cookbook](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)
  - [Token Sharing (Open Source) — Sign In](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
  - [Token Sharing (Open Source) — Profiles & Sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
  - [Token Sharing (Open Source) — Models & Inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
  - [Token Sharing (Open Source) — Token Reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)

## 起因

没有 OpenAI API Key 但已有 ChatGPT Plus / Pro 订阅的学生用户，目前无法直接用自己的 ChatGPT 套餐驱动 `my-agent` 的内置写手或负责人。看板新增 `D1` 要求在独立目录 `auth/` 按 OpenAI 官方「Sign in with ChatGPT（SIWC）」开源应用流程实现免 Client Secret 的本机 OAuth 登录、令牌安全持久化与 30 天刷新自动续期，并向外导出 `getChatGptPlanToken()` 供线 B 接入 `providers/`、提供 `ipc/` 契约供线 C 挂接「用 ChatGPT 登录」按钮。

## 改了什么

### 1. 新增 [`auth/storage.js`](file:///Users/a1/Desktop/my-agent/auth/storage.js)（本机主机 ID 与令牌持久化层）
- **本机 `ext_agent_host_id`**：首次初始化生成 `urn:uuid:<uuid>` 并持久保存，跨重登、换号复用同一主机标识。
- **优先复用 B2 `safeStorage` 加密存储**：检测到 B2 已交付 [`providers/secret-store.js`](file:///Users/a1/Desktop/my-agent/providers/secret-store.js) 时，默认通过 `createSecretStoreTokenStorage` 复用 B2 的通用密钥口（`chatgpt_siwc_auth_state`），Electron 主进程下经 `safeStorage.encryptString/decryptString` 加密落盘（磁盘零明文），Node CLI 下自动落盘到项目外 `0600` 文件。
- **独立兜底与切换口**：同时保留 `createFileTokenStorage`（默认 `~/.my-agent/auth/chatgpt-siwc.json`，`0o700` 目录 + 原子重命名 `0o600` 文件）与 `enableSafeStorage(safeStorage)` 切换口。
- **脱敏工具**：`redactAuthSecrets` 过滤 Bearer Token 与 JWT，避免令牌泄露到日志或报错文案。

### 2. 新增 [`auth/siwc.js`](file:///Users/a1/Desktop/my-agent/auth/siwc.js)（SIWC 开源协议实现）
- **OIDC 发现与默认端点**：支持拉取 `https://auth.openai.com/.well-known/openid-configuration`，默认指向官方授权端点 `/api/accounts/authorize`、令牌端点 `/api/accounts/oauth/token`、JWKS `/.well-known/jwks.json`。
- **首次动态注册与 PKCE（S256）**：
  - 首次登录传 `client_id=dynamic_agent_client`、`agent_name_hint=my-agent`、`ext_agent_host_id=urn:uuid:...`、`code_challenge_method=S256`、`resource=https://api.openai.com/v1`，无 Client Secret；
  - 请求权限：`openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`；
  - 回调强制绑定 `127.0.0.1` 随机回环端口（绝不使用 `localhost`），提取纯函数 `evaluateCallbackUrl` 供真实回环服务与沙箱测试共用；
  - 严格校验 `state`、拒绝保存 `dynamic_agent_client`、仅保存回调签发的 `oaiapp_...` 真实 `client_id`。
- **ID Token 验签与令牌换取 / 续期 / 吊销**：
  - 使用 `node:crypto` 拉取 JWKS 验证 RS256/ES256 签名，并核对 `iss`、`aud`（等于签发的 `client_id`）、`nonce` 与 `exp`；
  - `refreshAccessToken` 按官方规范**省略 `scope`**，支持 30 天滚动刷新令牌；
  - `revokeRefreshToken` 调用官方吊销端点并清除本地令牌，同时按规范保留 `issuedClientId` 与 `ext_agent_host_id` 供下次重登复用（重登时自动省略 `agent_name_hint`）。
- **套餐模型与 Responses API 探测**：
  - `fetchChatGptPlanModels` 请求 `GET https://api.openai.com/v1/models` 并过滤 `visibility === "list"`；
  - `probeChatGptPlanResponses` 请求 `POST https://api.openai.com/v1/responses`（强制 `store: false, stream: true`），解析 SSE 中的 `response.model`（`observedModel`）与输出文本。

### 3. 新增 [`auth/index.js`](file:///Users/a1/Desktop/my-agent/auth/index.js)（统一入口与串行自动续期）
- **核心导出 `getChatGptPlanToken(opts)`**：供线 B 在 `providers/` 中接入「ChatGPT 套餐」Responses API 厂商（内置写手和负责人均可调用）；access_token 距 1 小时过期不足 5 分钟时自动通过按账号加锁的 `inFlightRefreshes` 串行续期，避免并发请求把轮换 `refresh_token` 刷失效。
- **完整账号管理 API**：`signInWithChatGpt`、`signOutChatGpt`、`getChatGptAuthStatus`、`listChatGptAccounts`、`switchChatGptAccount`、`enableChatGptSafeStorage`、`createChatGptAuthIpcHandlers`。
- **界面规范文案 `CHATGPT_AUTH_UI_COPY`**：明确写明「仅支持 ChatGPT Plus / Pro 订阅账号；使用量计入你的 Codex 额度。」

### 4. 新增 [`auth/login-cli.js`](file:///Users/a1/Desktop/my-agent/auth/login-cli.js)（老板真登录自检 CLI）
- 命令行一键触发浏览器登录（已有有效套餐令牌时可直接复用，支持 `--relogin` 强制重登），拉取可用模型列表，并发起一次最小 Responses API 请求，脱敏打印 `observedModel` 与模型回复。

### 5. 新增 [`test/d1-siwc-auth.js`](file:///Users/a1/Desktop/my-agent/test/d1-siwc-auth.js)（专项测试）
- 开头加载 `require('./_isolate-env')`，含 `require.main === module` 直跑入口与 `N passed, M failed` 计数；
- 内置假 OpenAI OIDC/OAuth + Responses API 服务器（真 RSA-2048 RS256 签名 + JWKS 验签 + 真 `evaluateCallbackUrl` 回调校验），覆盖 5 项全流程与安全边界验证。

## 线 B / 线 C 接线说明

### 给线 B（`providers/` 接「ChatGPT 套餐」Responses API）
```js
const { getChatGptPlanToken } = require('../auth');

const tok = await getChatGptPlanToken();
if (!tok.ok) throw new Error(tok.detail || tok.error);

// 调用 Responses API（必须带 store: false, stream: true）
const res = await fetch(`${tok.apiBaseUrl}/responses`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${tok.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  },
  body: JSON.stringify({ model: 'gpt-5-mini', input: '...', store: false, stream: true }),
});
```
> 令牌存储已自动复用 B2 的 `providers/secret-store.js`，无需额外配置。

### 给线 B / 线 C（`ipc/` 通道与设置页「用 ChatGPT 登录」按钮）
线 B 可在 `ipc/chatgpt-auth.js` 中直接注册：
```js
const { createChatGptAuthIpcHandlers } = require('../auth');

function register(ipcMain) {
  const handlers = createChatGptAuthIpcHandlers();
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, fn);
  }
}
module.exports = { register };
```
IPC 通道契约：
- `auth:chatgpt:status` → `{ signedIn, planUsageEnabled, extAgentHostId, activeAccount, accounts, storage, uiCopy }`
- `auth:chatgpt:sign-in` → 拉起系统浏览器登录并返回 `{ ok, isNewRegistration, planUsageEnabled, account }`
- `auth:chatgpt:sign-out` → 吊销远端会话并清除本地令牌，保留 `issuedClientId` 与 `ext_agent_host_id`
- `auth:chatgpt:switch-account` → `{ accountId }` 切换活动账号
- `auth:chatgpt:models` → 返回当前套餐可见模型列表（`visibility === "list"`）

界面文案请直接使用 `uiCopy`（即 `CHATGPT_AUTH_UI_COPY`）：
- 按钮：`用 ChatGPT 登录`
- 提示文案：`仅支持 ChatGPT Plus / Pro 订阅账号；使用量计入你的 Codex 额度。`

## 测试证据

- 语法检查（`node --check auth/storage.js auth/siwc.js auth/index.js auth/login-cli.js`）：退出码 `0`。
- D1 专项测试（`node test/d1-siwc-auth.js`）：**`5 passed, 0 failed`**
  1. `PASS: 1. 本机 ext_agent_host_id 生成持久化、0600 权限落盘与 Electron safeStorage 加密切换口`
  2. `PASS: 2. 假服务器全流程：dynamic_agent_client + PKCE + 127.0.0.1 回调 + RS256 验签 + 自动续期防竞态 + Responses 探测 + 吊销重登`
  3. `PASS: 3. 安全边界：state 不匹配、access_denied、缺少签发 client_id 与 30 天 refresh 过期均被拦截`
  4. `PASS: 4. IPC 处理器映射与界面文案规范（Plus/Pro + Codex 额度）`
  5. `PASS: 5. 复用 B2（providers/secret-store.js）safeStorage 加密落盘，磁盘零明文令牌`

## 遗留

1. **收费版上线合规要求**：当前实现面向开源本地应用流程（`dynamic_agent_client`）。**如果未来上线收费版 / 商业发行版，上线前必须先向 OpenAI 提交官方申请表**（见 [Sign in with ChatGPT 文档](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)）。
2. **真机浏览器回调实测**：线 D 沙箱禁止监听本机 `127.0.0.1` 端口与拉起浏览器，全流程已由进程内假服务器（含真实 PKCE S256、RS256 JWKS 验签与 `evaluateCallbackUrl`）自证通过；真机浏览器登录与真实 `observedModel` 回显请老板在宿主终端运行顶部一句命令验证。
3. **跨线接线待落位**：`providers/` 接入「ChatGPT 套餐」Responses API 与 `ipc/chatgpt-auth.js` 注册归属线 B，设置页「用 ChatGPT 登录」按钮归属线 C，双方可按本交付文档直接接入。
