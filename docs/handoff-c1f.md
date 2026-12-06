# C1F 交付：去掉单独负责人窗口，所有入口统一切至主窗口内嵌「负责人」私聊

## 起因
2026-12-03 22:18 老板真机反馈「现在负责人还是单独一个」。排查定位到：`index.html` 中保留的旧 `#open-leader` 按钮（约 4028 行 `onclick`）仍调用 `window.api.openLeaderWindow()` → `main.js` `leader:openWindow` → `openLeaderWindow()` 创建第二个 `BrowserWindow` 加载 `leader.html`。按 C1F 要求将所有「打开负责人」入口（按钮、菜单、快捷键、旧 IPC 调用、HUD 待批聚焦）一律改为切入主窗口内的「负责人」私聊，保留 `leader.html` 文件作参考不删，并按新行为更新旧集成测试中「开负责人窗口」的断言。

## 改了什么

### 1. `main.js`
- **根因**：`openLeaderWindow()` 与 `ipcMain.handle('leader:openWindow', ...)` 直接 `new BrowserWindow` 加载 `leader.html`，导致触发旧按钮或旧 IPC 时弹出第二个独立负责人窗口。
- **修法**：
  - 新增 `focusMainWindowInlineLeader(payload)`：不建新窗，改为恢复/聚焦 `mainWindow` 并向主窗口发送 `leader:openInline` 事件，返回 `{ ok: true, inline: true, focused: true }`；
  - `openLeaderWindow()` 与 `leader:openWindow` IPC handler 统一改走 `focusMainWindowInlineLeader`，不再创建第二个 `BrowserWindow`；
  - HUD 待批审批回调 `onApprovePending` 同步改为调用 `focusMainWindowInlineLeader`，确保从悬浮 HUD 跳转审批时同样留在单一主窗口内嵌负责人私聊；
  - 仅在 `IS_TEST_MODE` 的 `global.__MY_AGENT_TEST_SERVICES__` 暴露只供历史 `leader.html` 回归用例（R2–R11）使用的 `openLegacyLeaderWindowForTest()`（生产态完全不可达，且不经过 `#open-leader` 或 `leader:openWindow`）。
- **回归测试**：`test/c1f-single-leader.js`（`C1F-S1`、`C1F-1`～`C1F-9`）、`test/c1-shell.js`（`C1-9`）、`test/integration.js`。

### 2. `preload.js`
- `openLeaderWindow(payload)` 透传参数至 `leader:openWindow`（现为单窗口内嵌路由，不再建窗）；
- 新增 `onLeaderOpenInline(cb)` 监听主进程推送的 `leader:openInline` 事件并返回取消订阅函数。

### 3. `index.html`
- `#open-leader` 按钮 `title` 更新为「切换到负责人私聊分解并派发任务」（保留 DOM `id="open-leader"` 与闲聊隐藏逻辑，兼容旧单测与集成测试）；
- `openLeaderBtn.onclick` 优先调用 `window.V32Shell.enterLeaderDm()` 直接切入主窗口内嵌负责人私聊，兜底调用 `window.api.openLeaderWindow({ source: 'open-leader-btn' })`（同样走单窗口内嵌路由，不开第二窗）。

### 4. `ui/shell.js`
- `init()` 注册 `window.api.onLeaderOpenInline(...)` 监听：收到主进程通知时自动调用 `enterLeaderDm()`；若携带跨项目 `spaceId`，通过 `pendingEnterLeaderDm` 在 `onSwitchSpace` 完成后无缝切入目标项目的负责人私聊；
- `enterLeaderDm()` 切换后自动关闭浮层并聚焦输入框；
- 顶部 `⋯` 菜单在项目群中增加「打开负责人私聊」入口（调用 `enterLeaderDm()`）；
- 全局快捷键监听新增 `Cmd/Ctrl + Shift + L`，直接切入主窗口内嵌负责人私聊（不建新窗）。
- `leader.html` 完整保留未删。

### 5. `test/c1f-single-leader.js`（新增）、`test/c1-shell.js`、`test/integration.js`
- 新增 `test/c1f-single-leader.js`（开头加载 `test/_isolate-env.js`，支持 Node 与真 Electron 直跑，打印计数）：真 Electron 点遍全部入口（闲聊态与项目群的 `#open-leader`、`window.api.openLeaderWindow()`、`#v32-dm-leader`、`#v32-plan-btn`、`#v32-hd-step-pill`、模式菜单「负责人私聊」、`⋯` 菜单「打开负责人私聊」、`Cmd/Ctrl+Shift+L` 快捷键与连续多次触发），断言每次触发后均切入内嵌负责人私聊且 `BrowserWindow.getAllWindows().length === 1`，同时核对 `leader.html` 保留未删；
- `test/c1-shell.js` `C1-9` 增补对旧 `#open-leader` 按钮与 `window.api.openLeaderWindow()` 的单窗口断言；
- `test/integration.js` 仅更新「开负责人窗口」断言（第 762–810 行）：验证点击 `#open-leader` 与调用 `window.api.openLeaderWindow()` 均保持 `BrowserWindow.getAllWindows().length === 1` 并切入内嵌负责人私聊；其余历史 R2–R11 参考页回归用例改经测试专用夹具 `openLegacyLeaderWindowForTest()` 运行，确保 47 条集成用例全部绿灯。

## 测试结果（串行执行）
- `node test/c1f-single-leader.js`：**1 passed, 0 failed**
- `npx electron test/c1f-single-leader.js`：**10 passed, 0 failed**
- `npx electron test/c1-shell.js`：**9 passed, 0 failed**
- `npx electron test/c4-cards.js`：**6 passed, 0 failed**
- `npm test`：**933 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

## 真机验证命令
```bash
cd ~/Desktop/my-agent && npx electron test/c1f-single-leader.js && npx electron test/c1-shell.js && npx electron test/c4-cards.js
```
启动桌面应用实机目检（任意入口切负责人均在单窗口内完成，无第二个窗口弹出）：
```bash
cd ~/Desktop/my-agent && npm start
```
