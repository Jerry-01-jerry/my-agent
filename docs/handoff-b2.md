# 交付文档：B2（用户自接 API · safeStorage / 自定义接入 / 向导 / 余额 IPC）

> **给老板的一句 S5（B1 + BX + B2）终端真跑命令（直接复制运行，日志自动写入 `docs/real-run-s5.log`，供审查员审 S5）：**
> ```bash
> cd ~/Desktop/my-agent && node cli/real-run-s5.js
> ```

- **行号 / 线**：`B2`（线 B · `Antigravity · Gemini 4 Neon · High`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`

---

## 起因

此前模型 API Key 只能由用户手动编辑 `.env` 文件，设置页和引导页没有安全加密存 key、展示末 4 位掩码、接入自定义 OpenAI 兼容端点、显示申请向导或统一查询官方/本地估算余额的主进程 IPC 接口；同时后续 `D1`（ChatGPT 登录）也需要主进程 `safeStorage` 通用密钥存储口。

---

## 改了什么

### 1. 新增 [`providers/secret-store.js`](file:///Users/a1/Desktop/my-agent/providers/secret-store.js)
- **Electron `safeStorage` 加密存储**：落盘于项目外用户目录（`MY_AGENT_SECRETS_PATH` → `app.getPath('userData')/secrets.enc.json` → `~/.my-agent/secrets.enc.json`，目录 `0o700`、文件 `0o600`、原子重命名写盘）；在 Electron 主进程下经 `safeStorage.encryptString/decryptString` 加密，磁盘零明文 key；提供通用 `setSecret` / `getSecret` / `deleteSecret` / `hasSecret` 接口供 `D1` 复用。
- **仅展末 4 位 + `.env` 兼容**：`listConfiguredKeys()` 绝不返回明文，只返回 `••••1234` 与 `source`（`safeStorage` / `env` / `none`）；读取优先级为 `safeStorage` 覆盖旧 `.env`，删除后优雅退回旧 `.env`。
- **自定义 OpenAI 兼容端点校验（`classifyCustomVendorEndpoint`）**：
  - 严格只允许 `https://`（拒绝 `http://` 报 `HTTPS_REQUIRED`、拒绝 URL 内嵌账密与 query）；
  - 必须声明厂商（`declaredVendor`，缺失报 `VENDOR_REQUIRED`）；
  - 按 `OFFICIAL_VENDOR_DOMAINS` 核对主机名：官方域名标 `vendorVerified: true` / `countsAsCrossVendor: true`；非官方域名（中转站/代理）一律标 **`自定义（厂商未核实）`** 且 **`countsAsCrossVendor: false`**（绝不冒充独立异厂参与复核）。
- **接入向导数据（`PROVIDER_ONBOARDING_GUIDE`）**：覆盖 DeepSeek、Kimi、豆包、智谱 GLM、Gemini、OpenAI 6 家厂商的申请链接、官方文档、价格档、推荐用途与核对日期（`2026-12-03`）。

### 2. 更新 [`providers/chat-completions.js`](file:///Users/a1/Desktop/my-agent/providers/chat-completions.js) 与 [`providers/index.js`](file:///Users/a1/Desktop/my-agent/providers/index.js)
- `chatCompletions` 支持 `cfg.redirect`；`createOpenAICompatibleProvider` 强制传 `redirect: 'error'` 拒绝重定向，并在返回对象保留 `vendorVerified`、`badgeLabel`、`countsAsCrossVendor` 标记。
- `providers/index.js:loadHostReviewerConfig` 自动叠加主进程 `safeStorage` 中用户保存的 key（优先于 `.env`，`.env` 仍作兜底兼容），并导出 `secret-store` 全套接口。

### 3. 新增 [`ipc/keys.js`](file:///Users/a1/Desktop/my-agent/ipc/keys.js)（线 B → 线 C 契约）
- 导出 `register(ipcMain, opts)`（线 C 在 `main.js` 加一行 `require('./ipc/keys').register(ipcMain)` 即可接入）。
- 注册 7 个频道：`keys:list`、`keys:set`、`keys:delete`、`keys:add-custom`、`keys:remove-custom`、`keys:test`（强制 `https://` + `redirect: 'error'` + 报错脱敏）、`keys:guide`；添加/删除自定义接入时自动同步注册/注销到 `providers/` 与 `workers/` 内置写手。

### 4. 新增 [`ipc/balance.js`](file:///Users/a1/Desktop/my-agent/ipc/balance.js)（线 B → 线 C 契约）
- 导出 `register(ipcMain, opts)`（线 C 在 `main.js` 加一行 `require('./ipc/balance').register(ipcMain)` 即可接入）。
- 注册 3 个频道：`balance:get`、`balance:record`、`balance:reset-estimates`。
- DeepSeek 与 Kimi 复用 [`providers/quota.js`](file:///Users/a1/Desktop/my-agent/providers/quota.js) 的官方接口 `fetchDeepSeekBalance` / `fetchKimiBalance` 返回真实余额（`source: 'official-api'`, `isEstimate: false`）；其余内置与自定义厂商按本地调用计数和 token 费率估算并持久化到项目外 `0o600` 文件，统一明确标注 `source: 'local-estimate'`, `isEstimate: true` 与「本地估算」文案。

### 5. 新增 [`test/b2-keys-balance.js`](file:///Users/a1/Desktop/my-agent/test/b2-keys-balance.js) 与 [`cli/real-run-s5.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s5.js)
- `test/b2-keys-balance.js` 覆盖 safeStorage 加密/零明文/末 4 位/`.env` 兼容/通用 secret 口、自定义 HTTPS/未核实/不算异厂/拒重定向、接入向导与官方/本地估算余额全部场景；
- `cli/real-run-s5.js` 为 S5（B1 + BX + B2）提供老板终端一句真跑验证脚本（桩模式自证通过）。

---

## 正式代码调用点（非 `test/`，按 K-JX ① 核对）

| 新模块 / 导出 | 正式代码调用文件 | 行号 |
|---|---|---|
| `providers/secret-store.js` 接入 `loadHostReviewerConfig` 与模块透出 | [`providers/index.js`](file:///Users/a1/Desktop/my-agent/providers/index.js#L339-L361) / [`providers/index.js`](file:///Users/a1/Desktop/my-agent/providers/index.js#L394-L396) | L339–L361, L394–L396 |
| `ipc/keys.js` 调用 `secret-store`、`providers/index.js`、`workers/index.js` 并导出 `register(ipcMain)` | [`ipc/keys.js`](file:///Users/a1/Desktop/my-agent/ipc/keys.js#L16-L24) / [`ipc/keys.js`](file:///Users/a1/Desktop/my-agent/ipc/keys.js#L211-L227) | L16–L24, L211–L227 |
| `ipc/balance.js` 调用 `providers/quota.js` 官方接口与 `secret-store` 并导出 `register(ipcMain)` | [`ipc/balance.js`](file:///Users/a1/Desktop/my-agent/ipc/balance.js#L16-L24) / [`ipc/balance.js`](file:///Users/a1/Desktop/my-agent/ipc/balance.js#L247-L258) | L16–L24, L247–L258 |
| `cli/real-run-s5.js` 串联 B1/BX/B2 真跑入口 | [`cli/real-run-s5.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s5.js#L11-L15) | L11–L15 |

---

## 测试证据

1. **B2 专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/b2-keys-balance.js`）：
   - **`4 passed, 0 failed`**
2. **S5 真跑脚本桩自证**（`env -u ELECTRON_RUN_AS_NODE node cli/real-run-s5.js --stub --log /tmp/s5-smoke.log`）：
   - **`B1-MCP` / `BX-Harness` / `B2-Keys-Balance` 全部 `PASS`**
3. **全量单元测试**（`env -u ELECTRON_RUN_AS_NODE npm test`）：
   - `929 passed, 4 failed`（4 条均为并行负载下 `R11-I5A12` 运行时沙盒探测 `RUNTIME_PROBE_TIMEOUT`），随即单跑 `env -u ELECTRON_RUN_AS_NODE node test/r11-role-execution.js` 复核：**`64 passed, 0 failed`**，确认零回归。
