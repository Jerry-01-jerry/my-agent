# C3 交付：引导页 + 交付结尾动画 v3 + 应用图标（`ui/onboarding/`、`ui/outro/`、`build/icons/`）

- **行号 / 线**：`C3`（线 D · `Gemini 桌面版 · 任务模式 · Neon`，老板 15:50 从线 C 移入；只新建 `ui/onboarding/`、`ui/outro/`、`build/icons/` 下文件，不改 `main.js`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`

## 起因

第十三阶段主窗口改版与打包前，缺少首次启动引导流程、整轮交付结尾动画以及跨平台应用图标资产。老板于 15:50 将 `C3` 从线 C 移交线 D，要求严格照 `docs/ui-mockups/onboarding.html`、`docs/ui-mockups/outro-v3.html` 与 `docs/ui-mockups/icon-F2` 落成独立生产模块：引导页带约 3.5 秒定稿入场动画和「贴 key → 选成员 → 建第一个项目」一步一页向导；交付动画只在「整轮交付且测试+复核都过」时播、每版本一次、可关可跳；图标落到 `build/icons/`；主进程接线留给线 C 一行挂接。

## 改了什么

### 1. 应用图标（`build/icons/`，全部基于 `docs/ui-mockups/icon-F2` 生成）
- [`build/icons/icon.icns`](file:///Users/a1/Desktop/my-agent/build/icons/icon.icns)：标准 macOS `.icns` 图标（含 `icp4`–`ic14` 共 11 档 Retina/标准 PNG 块，`127,839` 字节，`file` 校验为 `Mac OS X icon`），供 C6 Mac `.dmg` 打包与 Electron Dock 图标直接使用。
- [`build/icons/icon.png`](file:///Users/a1/Desktop/my-agent/build/icons/icon.png)、[`build/icons/icon.svg`](file:///Users/a1/Desktop/my-agent/build/icons/icon.svg)、[`build/icons/icon.ico`](file:///Users/a1/Desktop/my-agent/build/icons/icon.ico) 及 `16x16.png` / `32x32.png` / `64x64.png` / `128x128.png` / `256x256.png` / `512x512.png` / `1024x1024.png`：全套 8-bit RGBA PNG、矢量源与 5 档尺寸 ICO。

### 2. 引导页模块（`ui/onboarding/`）
- [`ui/onboarding/fonts.css`](file:///Users/a1/Desktop/my-agent/ui/onboarding/fonts.css)：从原型提取的离线 `InterV` + `ISerif`（normal/italic）Base64 WOFF2 字体，零 CDN 依赖，供引导页与交付动画共用。
- [`ui/onboarding/state.js`](file:///Users/a1/Desktop/my-agent/ui/onboarding/state.js)：状态持久化与 IPC 处理器（`createOnboardingStore`、`registerOnboardingIpc`、`INTRO_DURATION_MS = 3500`）。原子写入 `~/.my-agent/ui-onboarding.json`（`0o600`），仅存完成状态、默认负责人/成员、档位与首个项目名/路径，**绝不保存任何 API Key 或令牌**。
- [`ui/onboarding/preload.js`](file:///Users/a1/Desktop/my-agent/ui/onboarding/preload.js)：最小权限 `contextBridge` 桥接，暴露 `window.onboardingApi`（复用 `onboarding:*`、B2 `keys:*`、D1 `auth:chatgpt:*` 与 `space:*` 通道）。
- [`ui/onboarding/index.js`](file:///Users/a1/Desktop/my-agent/ui/onboarding/index.js)：统一导出入口（`register`、`shouldShowOnboarding`、`openOnboardingWindow`、`getAppIconPath`）。
- [`ui/onboarding/index.html`](file:///Users/a1/Desktop/my-agent/ui/onboarding/index.html)、[`ui/onboarding/onboarding.css`](file:///Users/a1/Desktop/my-agent/ui/onboarding/onboarding.css)、[`ui/onboarding/onboarding.js`](file:///Users/a1/Desktop/my-agent/ui/onboarding/onboarding.js)：
  - 精确 3.5 秒定稿入场动画（`Welcome to the Age of AGI`，支持「跳过」、`Esc` 与 `prefers-reduced-motion: reduce`）；
  - 一步一页引导：欢迎页 → **第 1 步贴 Key**（支持 DeepSeek / OpenAI（含「用 ChatGPT 登录」Plus/Pro 提示）/ Gemini / Kimi / 豆包 / 智谱，复用 `ui/logos.js` 官方图标、支持保存并测试与「怎么获取」折叠向导、仅显示末 4 位掩码）→ **第 2 步选成员与默认档位**（单选负责人 + 多选成员 + 实时异厂互查校验 + 最好/均衡/省钱档位）→ **第 3 步建第一个项目**（项目名、可选绑定文件夹、首句需求）→ 完成摘要进入主窗口。

### 3. 交付结尾动画 v3 模块（`ui/outro/`）
- [`ui/outro/gate.js`](file:///Users/a1/Desktop/my-agent/ui/outro/gate.js)：播放门控与持久化（`evaluateOutroEligibility`、`createOutroGate`、`registerOutroIpc`），严格落实现行 4 条硬规矩：
  1. 只在 `roundDelivered === true && testsPassed === true && reviewPassed === true` 同时成立时才允许播放；
  2. 每个 `appVersion` 最多自动播放一次（记录在 `~/.my-agent/ui-outro.json`，升级版本后自动重新解锁一次）；
  3. 可关（`setEnabled(false)` 永久关闭自动播，设置页可随时切回，`force: true` 仍支持手动重播）；
  4. 可跳（跳过同样记录该版本已播，避免反复打扰）。
- [`ui/outro/preload.js`](file:///Users/a1/Desktop/my-agent/ui/outro/preload.js)、[`ui/outro/index.js`](file:///Users/a1/Desktop/my-agent/ui/outro/index.js)：最小权限桥接与门控打开方法 `maybeOpenOutroWindow(delivery, opts)`。
- [`ui/outro/index.html`](file:///Users/a1/Desktop/my-agent/ui/outro/index.html)、[`ui/outro/outro.css`](file:///Users/a1/Desktop/my-agent/ui/outro/outro.css)、[`ui/outro/outro.js`](file:///Users/a1/Desktop/my-agent/ui/outro/outro.js)：完整移植 `outro-v3.html` 精密仪表台 + 四家 AI 光标协作构建 + 弹簧飞入交付卡动效（支持 `page` / `files` 两种形态、复用 `ui/logos.js` 与 `../onboarding/fonts.css`、接入真实交付摘要数据、底部提供「跳过」「不再自动播放」「回到主窗口」控制）。

### 4. 专项测试
- [`test/c3-onboarding-outro-icons.js`](file:///Users/a1/Desktop/my-agent/test/c3-onboarding-outro-icons.js)：开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口与计数输出，覆盖图标资产二进制校验、引导页状态与零密钥落盘、交付动画 4 项门控规则与前端零 CDN 完整性检查。

## 线 C 接入 `main.js` 的一行说明

```js
// 在 main.js 初始化 IPC 时各加一行即可接入（不需改 ui/onboarding 或 ui/outro 内部）：
const onboarding = require('./ui/onboarding');
onboarding.register(ipcMain, { onComplete: (state) => { /* 打开主窗口并按 state.firstProject 建首个项目 */ } });

const outro = require('./ui/outro');
outro.register(ipcMain, { onClose: () => { /* 聚焦主窗口 */ } });
// 整轮交付完成时：outro.maybeOpenOutroWindow({ roundDelivered: true, testsPassed: true, reviewPassed: true, ... }, { parent: mainWindow });
// 窗口/Dock 图标路径：onboarding.getAppIconPath('png') 或 build/icons/icon.icns
```

## 验证结果（未读 `.env`，未跑任何 git 命令）

1. **语法检查**：
   ```bash
   node --check ui/onboarding/state.js ui/onboarding/preload.js ui/onboarding/index.js ui/onboarding/onboarding.js ui/outro/gate.js ui/outro/preload.js ui/outro/index.js ui/outro/outro.js test/c3-onboarding-outro-icons.js
   → exit 0
   ```
2. **C3 专项测试**：
   ```bash
   node test/c3-onboarding-outro-icons.js
   → 4 passed, 0 failed
   ```

## 遗留

- 线 D 沙盒不跑 Electron GUI 进程与全量 `npm test`，已按看板规则完成本行专项测试（`4 passed, 0 failed`）与全文件语法检查。
- `main.js` 接入行与设置页「交付结尾动画开关」绑定按分工留给线 C。
