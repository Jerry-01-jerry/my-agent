# 交付文档：S5F-C（修 S5 审查 P2-1：设置页余额区对齐 `ipc/balance.js` 真实字段）

> 终端复验命令（无需输入 key，零修改生产数据）：
> `cd ~/Desktop/my-agent && node test/s5f-c-settings-balance.js && npx electron test/s5f-c-settings-balance.js`

## 起因

S5 审查报告（[docs/review-s5.md](file:///Users/a1/Desktop/my-agent/docs/review-s5.md) P2-1）指出，设置页余额区与 `ipc/balance.js` 返回字段不一致：

1. 服务端 [ipc/balance.js](file:///Users/a1/Desktop/my-agent/ipc/balance.js#L205-L222) 对非 DeepSeek / Kimi 厂商返回 `estimatedSpendYuan`、`calls`、`inputTokens`、`outputTokens`、`displayText`，对官方接口厂商返回 `source: 'official-api'` 与 `displayText`（查询失败时带本地估算兜底文案）。
2. 设置页 [ui/settings/settings.js](file:///Users/a1/Desktop/my-agent/ui/settings/settings.js) 原先读取不存在的 `bal.estimatedCostCny` 与 `bal.display`，未读取 `estimatedSpendYuan` / `calls` / `displayText`，且将 `bal.source === 'official'` 写成旧字面量，导致本地估算厂商在有真实调用记录后仍始终显示 `—`，调用次数也未展示，官方接口厂商的来源说明同样误判为「本机用量估算」。

## 改了什么

### 1. [ui/settings/settings.js](file:///Users/a1/Desktop/my-agent/ui/settings/settings.js)
- **根因**：`renderProviders()` 余额区读取不存在的 `estimatedCostCny` / `display`、未渲染 `calls`、用 `bal.source === 'official'` 漏判 `'official-api'`，且使用 `innerHTML` 拼接文案；自定义 OpenAI 兼容服务行未展示余额估算。
- **修法**：
  - 新增 `formatBalanceDisplay(bal, configured)` 与 `buildBalanceEl(bal, configured)`：
    - 识别 `source === 'official-api'`（兼容 `'official'`），正确区分「官方余额接口」与「本机用量估算」说明；
    - 官方余额有效（`typeof bal.balance === 'number'`）时显示 `¥x.xx` / `$x.xx` 与「官方余额」，并将 `bal.displayText` 写入 `title`；
    - 本地估算（`typeof bal.estimatedSpendYuan === 'number'`）在已配置或已有调用/花费时显示 `.n`=`本月约 ¥x.xx`、`.s`=`（n 次调用 · 本地估算）`（整体文本即「本月约 ¥x（n 次调用 · 本地估算）」），未配置且无调用时显示 `—` / `未配置`；
    - 仅返回 `displayText` 或官方余额 `status === 'error'` 时消费 `bal.displayText` 展示（官方查询失败显示 `查询失败` + `displayText`，其余兜底显示 `displayText`）；
    - 全部改为 `textContent` 安全写入，避免 HTML 注入；
    - 自定义 OpenAI 兼容服务行（`#custom-providers-group`）同步复用 `buildBalanceEl(bal, true)` 展示本地估算，并补充 `data-provider-row`。
- **回归测试**：`S5F-C-U1`、`S5F-C-U2`、`S5F-C-E1`（[test/s5f-c-settings-balance.js](file:///Users/a1/Desktop/my-agent/test/s5f-c-settings-balance.js)）。

### 2. [test/s5f-c-settings-balance.js](file:///Users/a1/Desktop/my-agent/test/s5f-c-settings-balance.js)（新建）
- 开头加载 `test/_isolate-env.js`，支持 `node` 与 `npx electron` 直跑并打印 `N passed, M failed`。
- 使用真实 `ipc/balance.js` 的 `createBalanceService` 构造桩数据（复现 `review-s5.md` 中豆包 11 次调用 / 49,444 输入 / 1,453 输出 → `本月约 ¥0.04（11 次调用 · 本地估算）`，覆盖已配置 0 次调用 Gemini、未配置智谱、官方余额 DeepSeek `¥28.60`、官方查询失败 Kimi `displayText`、自定义服务 `本月约 ¥0.18（3 次调用 · 本地估算）`、纯 `displayText` 兜底及防 HTML 注入）。
- 在 Electron 模式下直接加载真实 `ui/settings/index.html` + 桩 `window.settingsApi`，验证真实 Chromium DOM 渲染结果。

## 串行测试结果

| 测试命令 | 结果 |
|---|---|
| `node --check ui/settings/settings.js test/s5f-c-settings-balance.js` | exit 0 |
| `node test/s5f-c-settings-balance.js` | **2 passed, 0 failed** |
| `npx electron test/s5f-c-settings-balance.js` | **3 passed, 0 failed** |
| `npx electron test/c2-hud-settings.js` | **5 passed, 0 failed** |
| `npm test` | **936 passed, 0 failed** |
| `npm run test:integration` | **47 passed, 0 failed, 7 skipped** |
