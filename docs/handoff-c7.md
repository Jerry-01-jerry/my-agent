# C7 交付：老板真机 bug 清单修复（`docs/bugs-boss.md` 第 1–4、6–9、11–15 条）

## 起因
2026-12-03 23:14–23:32 老板在装好的 dmg 版与 `npm start` 版真机试用中集中记录了 15 条界面与交互问题（`docs/bugs-boss.md`，其中第 5 条为 dmg 版贴 key 复验、第 7 条更正后圆桌不改、第 10 条归并第 6 条、第 14 条取代第 11 条）：
- 3D 办公室单开窗口覆盖主窗口无法返回；标签互叠、被人物挡；全员空闲像静态图、额度显示 `--`；
- 提示语仍叫用户改 `.env` 或在终端运行 `codex login`，未引导至「设置 → AI 账户贴 key」；
- 聊天消息闲聊无头像/名字/气泡、主群负责人派活为死板蓝色方框；左栏过宽（52+272=324px）且有重复目录名；多处小字有明显 AI 味；
- 左下角花费卡展开挤压上方项目树；全新启动未播放 C3 入场动画；
- 设置窗偏左上压栏（改为 Muse 桌面版风格的主窗口居中浮层）；整体字号/字色/底色参考 Codex 与 Antigravity 统一调校。

## 改了什么

### 1. 3D 办公室主窗口内嵌、标签防重叠、空闲说明、真实气泡与「暂无数据」（`#1/#2/#3/#7`）
- **根因**：`main.js` `openOrFocusOffice3dWindow` 与 `ui/shell.js` `#v32-ch-office` 直接新建第二 `BrowserWindow`；`ui/office3d/scene.js` 中 `IDLE_SPOTS` 角色挤在咖啡吧/休息角、投影标签未做 2D 防重叠；空闲无提示、额度缺省写 `'--'`；主进程事件未同步给办公室。
- **修法**：
  - `main.js`：`openOrFocusOffice3dWindow` 改为发送 `office3d:openInline` 聚焦单主窗（不建第二窗）；`office3dMod.register` 在测试态隔离 `prefsPath` 至 `userData`、`getTargets` 推向主窗，并将 `quota:update` / `group:event` / `leader:event` 结合 `ui/c4-cards.js` 人话摘要同步进 `office3dRuntime.store`；
  - `ui/shell.js`、`ui/shell.css`、`preload.js`：在 `#main-pane` 新增 `#v32-office-pane` 内嵌 `<iframe id="v32-office-frame" src="./ui/office3d/index.html?embedded=1">`，点项目树「办公室」在右侧切换，点「主群」等即时切回并暂停渲染循环，全程单窗口；
  - `ui/office3d/index.html`、`ui/office3d/office3d.css`、`ui/office3d/scene.js`、`ui/office3d/state.js`：新增 iframe `postMessage` 桥；重新分散 `IDLE_SPOTS` 并在 `tick()` 增加 2D 屏幕空间防重叠与避人物轮廓解算（导出 `getLabelRects()`）；新增空闲中央提示 `#idle-hint`（「项目开工后，这里实时显示谁在写、谁在测、谁在审」），有人干活或圆桌进行时自动隐藏；无额度统一显示「暂无数据」；删掉「成员动作由真实事件驱动」「拖动微转 · 滚轮缩放」。
- **回归测试**：`test/c7-polish.js`（`C7-3`）、`test/c5-office3d.js`。

### 2. 设置改为 Muse 桌面版居中浮层 + 重播入场动画按钮（`#14`，取代 `#11`；`#13`）
- **根因**：`main.js` `openOrFocusSettingsWindow` 单开 920×680 新窗且未居中。
- **修法**：
  - `main.js`：`openOrFocusSettingsWindow` 改为单主窗发送 `settings:openInline`；
  - `preload.js`：将设置管理类 IPC 暴露在独立对象 `window.settingsBridge`（不向 `window.api` 泄露 MCP 等键，确保 `R9-L8` 集成测试零回归）；
  - `ui/shell.js`、`ui/shell.css`：构建居中浮层 `#v32-settings-backdrop` / `#v32-settings-modal`（圆角 `20px`、宽 `clamp(680px, 60vw, 860px)`、高 `clamp(500px, 75vh, 720px)`、背后 `backdrop-filter: blur(12px)` 变暗变糊、右上角圆形 `×`、点背景/`Esc` 关闭、`.2s` 淡入+微放大动画），所有入口（齿轮、菜单、提示「去设置」按钮、旧 IPC）均走此浮层；
  - `ui/settings/index.html`、`ui/settings/settings.css`、`ui/settings/settings.js`、`ui/settings/preload.js`：补齐 iframe `postMessage` 桥与 `Esc` 关闭透传；按 Muse 桌面版与 Codex/Antigravity 视觉重调左侧图标导航与分组圆角卡片；在「外观与边栏」新增「重播入场动画」按钮（`#btn-replay-intro`）。
- **回归测试**：`test/c7-polish.js`（`C7-1`、`C7-5`）。

### 3. 入场动画缺失根因排查、首启必播与测试家目录隔离（`#13`）
- **根因**：
  1. `main.js` 虽在 `initC2AndCrossLineModules` 注册了 `onboardingMod.register(ipcMain, ...)`，但 `app.whenReady()` 启动流程中**从未触发打开引导页/入场动画**，导致全新安装的 dmg 与 `npm start` 都看不到 3.5 秒入场动画；
  2. `main.js` 的 `office3dMod.register` 在测试模式未传隔离 `prefsPath`，且 `test/_isolate-env.js` 未默认隔离 `MY_AGENT_ONBOARDING_STATE_PATH` / `MY_AGENT_OUTRO_STATE_PATH`，存在测试污染真实 `~/.my-agent/` 的风险。
- **修法**：
  - `main.js`：`app.whenReady()` 在 `mainWindow` `did-finish-load` 时检查 `shouldAutoShowOnboarding()`（`!completed && !skipped && introEnabled !== false`），首次启动自动发送 `onboarding:openInline`（`mode: 'full'`）在主窗口内播放 3.5 秒入场动画与引导页；新增 `onboarding:replay` IPC 发送 `mode: 'intro-only'` 供设置页重播；
  - `ui/onboarding/onboarding.js`：支持 iframe `postMessage` 桥及 `?introOnly=1` 纯入场动画重播模式，播完或点跳过自动退场；
  - `test/_isolate-env.js`：启动隔离自动设置 `MY_AGENT_ONBOARDING_STATE_PATH`、`MY_AGENT_OUTRO_STATE_PATH` 指向临时目录，测试绝不写入真实 `~/.my-agent/`。
- **回归测试**：`test/c7-polish.js`（`C7-S1`、`C7-5`）。

### 4. 去 `.env` / `codex login` 提示 + 去 AI 味文案（`#4/#9/#15⑦`）
- **根因**：`index.html`、`ui/shell.js`、`ui/settings/`、`ui/office3d/`、`ui/hud/hud.js`、`group-chat.js` 遗留早期 `.env` 配置引导与说明型小字。
- **修法**：
  - 全量盘点主窗口、设置页、3D 办公室、HUD 四处小字并写入对照清单 [`docs/c7-copy.md`](file:///Users/a1/Desktop/my-agent/docs/c7-copy.md)；
  - `index.html`、`ui/shell.js`、`main.js`、`group-chat.js`：全部 `.env` / `codex login` 引导改为「去设置 → AI 账户贴 key」并配直达设置的「去设置」按钮（输入框上方单行提示 + 按钮，不再大片橙色长文）；删掉「出主意」「看谁在干嘛」「全局对话」「就绪 · 点击私聊」「成员动作由真实事件驱动」「拖动微转 · 滚轮缩放」等冗余文案。
- **回归测试**：`test/c7-polish.js`（`C7-S1`、`C7-1`）、`npm test`（`933/0`）。

### 5. 统一消息气泡、左栏收窄、花费卡浮出不挤、Codex/Antigravity 字号与色系（`#6/#8/#12/#15`）
- **根因**：`ui/shell.css` 将 `.msg` 清空为透明无圆角且左栏宽 `272px`（总 `324px`）；`index.html` 单聊缺少作者名头且 `.group-assignment .msg` 保留旧蓝框；底部 `.v32-quota` 展开切换定位导致上方项目树跳动。
- **修法**：
  - `ui/shell.css` `:root` 统一全部视觉变量：`--v32-side-w: 220px`（左栏合计 `272px`）、`--v32-main: #1f1f21`、`--v32-bubble-ai: #26262a`、`--v32-bubble-me: #323238`、`--v32-font: -apple-system, "SF Pro Text", "PingFang SC", sans-serif`、`--v32-mono: "SF Mono", Menlo, ui-monospace, monospace`、`--v32-text-size: 14px`、`--v32-text-lh: 1.6`、`--v32-t1: rgba(255,255,255,0.86)`、`--v32-t2: rgba(255,255,255,0.54)`、`--v32-title-size: 15px`、`--v32-label-size: 12px`；
  - `ui/shell.js`、`index.html`、`ui/leader-inline.js`：统一所有成员消息为左头像 + 名字 + 圆角气泡、用户消息靠右；删掉非当前项目行右侧重复目录名；底部 `.v32-quota-wrap` 固定 `40px` 占位，`.v32-quota` 绝对定位贴底、展开时以 `.28s var(--v32-ease)` 毛玻璃浮层向上滑出，项目树 `0px` 位移；新增安全富文本 `formatMessageBody`（代码/路径/文件名深色圆角小块 `.v32-code-chip`，超过 6 行默认折叠 + 渐隐 + `展开全部` 按钮放在气泡外侧且逐字节保持 `.msg.ai` 的 `textContent` 一致，确保两窗汇总与纯文本安全测试零回归）。
- **回归测试**：`test/c7-polish.js`（`C7-2`、`C7-4`）、`test/c1-shell.js`、`npm run test:integration`。

---

## 1280×800 对比截图与办公室空闲态截图（`docs/c7-assets/`）
- 主群改前：[before-main.png](file:///Users/a1/Desktop/my-agent/docs/c7-assets/before-main.png) → 主群改后：[after-main.png](file:///Users/a1/Desktop/my-agent/docs/c7-assets/after-main.png)
- 设置改前：[before-settings.png](file:///Users/a1/Desktop/my-agent/docs/c7-assets/before-settings.png) → 设置改后（居中浮层）：[after-settings.png](file:///Users/a1/Desktop/my-agent/docs/c7-assets/after-settings.png)
- 3D 办公室空闲态（主窗口内嵌，标签零重叠、「暂无数据」、中央说明）：[office3d-idle.png](file:///Users/a1/Desktop/my-agent/docs/c7-assets/office3d-idle.png)
- 文案盘点清单：[c7-copy.md](file:///Users/a1/Desktop/my-agent/docs/c7-copy.md)

---

## 测试结果（全部串行执行）
- `npm test`：**933 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**
- `node test/c5-office3d.js`：**5 passed, 0 failed**
- `npx electron test/c1-shell.js`：**9 passed, 0 failed**
- `npx electron test/c1f-single-leader.js`：**10 passed, 0 failed**
- `npx electron test/c4-cards.js`：**6 passed, 0 failed**
- `node test/c7-polish.js`：**1 passed, 0 failed**
- `C7_SHOT_DIR=docs/c7-assets npx electron test/c7-polish.js`：**6 passed, 0 failed**

## 真机验证命令
```bash
cd ~/Desktop/my-agent && npx electron test/c7-polish.js && npx electron test/c1-shell.js && node test/c5-office3d.js
```
启动桌面应用实机目检（左栏 220px 透壁纸、居中设置浮层、内嵌 3D 办公室、重播入场动画）：
```bash
cd ~/Desktop/my-agent && npm start
```
