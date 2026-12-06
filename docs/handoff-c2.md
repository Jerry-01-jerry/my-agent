# C2 交接单：HUD 小条 + 设置页 + 跨线统一接线

## 起因

根据 `tasks/BOARD.md` 阶段 13 **C2** 要求，对照 `docs/ui-mockups/hud.html` 与 `docs/ui-mockups/settings.html` 实现桌面悬浮 HUD 状态条和完整设置页，并完成 `main.js` 中对 B1（MCP）、B2（API Key 与余额）、B6（外部软件）、C3（引导与交付结尾）、C5（3D 办公室）、D1（用 ChatGPT 登录）的统一真实 IPC 接线，同时保证测试模式完全隔离本地目录、不破坏既有单测与集成测试。

## 改了什么

### 1. 悬浮 HUD 小条（`ui/hud/`）
- `ui/hud/preload.js`：最小权限 `contextBridge`，暴露 `window.hudApi`（`getSnapshot`、`setDock`、`setVisible`、`focusProject`、`approvePending`、`dragToEdge`、`setMouseThrough`、`onUpdate`、`onDispatchAnim`、`onToast`）。
- `ui/hud/hud.css` / `ui/hud/index.html` / `ui/hud/hud.js`：
  - 对照 `docs/ui-mockups/hud.html` 实现透明圆角药丸收起条（`52px`，左右贴边竖排 / 顶边横排）与悬停展开面板（`330px`）；
  - 使用 `ui/logos.js` 渲染真实厂商官方 Logo 圆形头像 + 额度进度环 + 实时状态点（工作脉冲 / 等待 / 复核通过）；
  - 展示真实项目列表、步骤与进度条、待批卡（`打开看看` / `去确认`），支持拖拽吸附到左/上/右三边及面板顶部快捷停靠按钮；
  - 内置纸飞机派活轨迹动画（`flyPaperPlane`）与完成通知气泡（`toast`）。
- `ui/hud/index.js`：管理无边框透明置顶 `BrowserWindow`（`frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true`），计算主屏三边停靠坐标并注册 `hud:*` IPC，透明区域在非测试桌面模式下自动点击穿透（`setIgnoreMouseEvents`）。

### 2. 完整设置页（`ui/settings/`）
- `ui/settings/state.js`：持久化非敏感设置（原子写入 `0o600`，绝不写任何 API Key 或令牌），包含档位、预算上限（每轮 / 每月）、默认协作模式与负责人、圆桌与 3D 办公室开关、HUD 开关与停靠位置、开场/结尾动画开关、记忆列表、通知/免打扰、代理检测、安全锁定排除规则等，并广播 `settings:changed`。
- `ui/settings/preload.js` / `ui/settings/index.js` / `ui/settings/settings.css` / `ui/settings/index.html` / `ui/settings/settings.js`：
  - 对照 `docs/ui-mockups/settings.html` 实现左侧导航（含搜索过滤与弧形滑块）+ 右侧全部分组：
    - **AI 账户与余额**：接入 D1 `auth:chatgpt:*`（官方标准文案「用 ChatGPT 登录」与 Plus/Pro 提示）、B2 `keys:*`（仅显示末 4 位掩码，零明文回传，支持自定义 OpenAI 兼容端点与连接测试）和 B2 `balance:*`（DeepSeek/Kimi 官方余额 + 其余厂商本地估算）；
    - **工具（MCP）**：接入 B1 `mcp:*`（增删、开关、stdio/http 连接测试）；
    - **外部软件**：接入 B6 `external:*`（只读检测、状态表、默认全关；对 `requiresConfirmation` 条目如 Qoder / CodeBuddy 首次开启弹出老板要求的风险确认卡）；
    - **档位、费用、协作与圆桌、外观与动效（3D 办公室 / HUD / 开场 / 结尾）、记忆、通知与网络、安全与排除规则**。

### 3. 主进程与主窗口统一接线（`main.js`、`preload.js`、`ui/shell.js`）
- `main.js`：
  - 新增 `initC2AndCrossLineModules()` 一次性接入 `ipc/keys.js`、`ipc/balance.js`、`ipc/mcp.js`、`ipc/external.js`、`auth`（`createChatGptAuthIpcHandlers`）、`ui/onboarding`、`ui/outro`、`ui/office3d`（含 `office3d:openWindow`）、`ui/settings`、`ui/hud`；
  - `IS_TEST_MODE` 下所有持久化与凭据存储自动隔离到 `app.getPath('userData')` 临时目录，且启动不自动多弹 HUD 窗口，确保测试隔离；
  - 设置变更实时联动 `office3dRuntime.store.setEnabled`、`outroGate.setEnabled`、`hudRuntime.setVisible` / `setDock`；`space:list` 放行受信任的设置窗；`before-quit` 统一清理辅助窗口。
- `preload.js`：在 `window.api` 暴露 `settingsGet`、`settingsUpdate`、`settingsOpenWindow`、`onSettingsChanged`、`hudGetSnapshot`、`hudSetVisible`、`hudSetDock`、`office3dOpenWindow`、`office3dGetState`、`keysList`、`balanceGet`、`onboardingGetState`、`outroGetState`。
- `ui/shell.js`：
  - 左细栏齿轮（`#v32-settings-btn`）与 `⋯` 菜单直达真实设置窗口；
  - 项目树「办公室」入口打开真实 C5 3D 办公室窗口；
  - 订阅 `settings:changed`，关闭圆桌或 3D 办公室时即时隐藏左侧树对应入口，档位与月预算同步更新至底部额度卡，并在 `⋯` 菜单提供 HUD 显隐快捷开关。

### 4. 测试（`test/c2-hud-settings.js`）
- 覆盖设置 0600 原子持久化、HUD 三边坐标与拖拽吸附算法、主进程全量跨线 IPC 联通、真实设置窗口读写（Key 掩码/MCP/外部软件/ChatGPT 状态/开关实时隐藏主窗口圆桌与办公室、联动关闭 3D 办公室门控）、真实 HUD 窗口显隐与三边停靠切换。

## 测试结果（串行执行）

- `npx electron test/c2-hud-settings.js`：**5 passed, 0 failed**
- `node test/c2-hud-settings.js`：**2 passed, 0 failed**
- `npx electron test/c1-shell.js`：**9 passed, 0 failed**
- `npm test`：**933 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

## 实机运行方式

```bash
npm start
```

1. 点击左下角齿轮图标即可打开完整设置页，可配置 API Key、测试连接、登录 ChatGPT 套餐、管理 MCP / 外部软件、切换档位与预算；
2. 在「设置 → 外观与动效」或主窗口 `⋯` 菜单中开启「桌面悬浮 HUD 小条」，即可在桌面边缘看到透明 HUD 药丸，悬停展开、拖拽吸附到左/上/右三边；
3. 在设置里开关「圆桌会议室」或「3D 办公室」时，主窗口左侧项目树会即时显示或隐藏对应入口。
