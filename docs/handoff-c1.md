# C1 交付：主窗口 v32 新界面与单窗口内嵌负责人

## 起因
1. 12-03 14:41 老板拍板去掉独立负责人窗口（`leader.html` 的出计划、开工前问题、计划卡、派发、进度、合并卡全部做成项目群与负责人私聊里的内嵌消息卡片）。
2. 12-03 16:13 老板看了旧主窗口认为不够清爽，要求去掉系统标题栏与多余顶栏横条、简化输入框。
3. 12-03 17:51 老板定稿新外观 **v32**（`docs/ui-mockups/main-v32.html` 与 `v32-open.png` / `v32-folded.png` / `v32-peek.png`）：半透明毛玻璃左栏跟随桌面壁纸、常驻 52px 左细栏、固定在红黄绿右侧的折叠键、收起/悬停揭开流畅动画、极简顶栏（`# 频道名` + 步骤点 + `⋯`）、上下渐隐滚动流、悬浮大圆角 v32 输入框。
4. 12-03 18:10 从 Claude 接续（保留其已完成并验证的 `ui/logos.js`、原有 `index.html` DOM/测试兼容思路与 `ui/shell.css`/`ui/shell.js` 基础），在现状上升级至 v32 定稿外观与单窗口内嵌负责人闭环，未重写核心业务代码。

## 改了什么

### 1. `main.js`
- **窗口原生外观与深色毛玻璃**：`nativeTheme.themeSource = 'dark'`，确保 macOS `vibrancy: 'sidebar'` 始终为深色毛玻璃（不会在系统浅色模式下变成刺眼浅灰）；`createWindow()` 改为默认 `1280×800`（`minWidth: 900, minHeight: 600`），macOS 下启用 `titleBarStyle: 'hiddenInset'`、`trafficLightPosition: { x: 18, y: 18 }`、`vibrancy: 'sidebar'`、`visualEffectState: 'active'`、`backgroundColor: '#00000000'`。
- **单窗口内嵌负责人 IPC 复用**：新增 `isDedicatedLeaderWindowSender(event)` 严格区分独立负责人窗口；在未打开独立 `leaderWindow` 时，`isLeaderWindowSender(event)` 放行主窗口，使主窗口可直接调用 `leader:getState` / `leader:propose` / `leader:message` / `leader:dispatch` / `leader:resolveAction` / `leader:updateDraft` / `leader:undoRound` / `leader:stop` 等全部负责人能力；`broadcastLeaderEvent` 同步推送给 `mainWindow`；同时 `projectMemberBridge`、`session:reset` 与旧两窗集成测试继续使用严格校验，零回归。

### 2. `preload.js`
- 在 `window.api` 暴露 `platform` 及全套内嵌负责人白名单方法：`leaderGetState`、`leaderGetProviderStatus`、`leaderChooseFolder`、`leaderFindFolder`、`leaderConfirmSuggestedFolder`、`leaderDismissFolderSuggestion`、`leaderClearFolder`、`leaderUpdateDraft`、`leaderPropose`、`leaderSendMessage`、`leaderDispatch`、`leaderResolveAction`、`leaderPreviewUndo`、`leaderUndoRound`、`leaderStop`、`onLeaderEvent`。

### 3. `ui/leader-inline.js`（新增）
- 单窗口内嵌负责人视图与消息卡片引擎（挂载 `#leader-log` 负责人私聊流与 `#group-log` 底部卡片槽位）：
  - 直接对接 `window.api.leader*` 与 `window.api.onLeaderEvent`；
  - 渲染与 v32 一致的活动进度行（`.v32-act`）、开工前方向澄清选项胶囊（`.v32-chips` + `推荐` 标记，点击即提交）、**计划卡**（`.v32-plan`：标题 `计划 Rx` + `待你批准`、4 栏元数据 `谁写 / 谁查 / 改动 / 预计`、带各家官方 logo 的线/任务列表、可展开的详情与测试命令/轮数编辑区、白色 `批准` / `查看详情` / `改一下`）、付费起草授权卡、合并/敏感操作审批卡（`resolveAction`）、撤销上一轮与停止控制；
  - 汇总 `pendingCount`（供 `# 主群` 显示 `N 待批` 琥珀胶囊）、`progress`（供顶栏显示步骤横线与 `第 x/y 步`）与负责人最新一句预览（供侧栏私聊副文本显示）。

### 4. `ui/shell.css`（续改）
- 严格对照 `docs/ui-mockups/main-v32.html` 实现全部布局、色板、曲线（`cubic-bezier(.32, .72, 0, 1)` `.34s`）与状态：
  - 左区透明半透明毛玻璃（`.v32-strip` 52px + `.v32-side` 272px = 324px 浑然一体，右聊天区 `#main-pane` 实色深灰 `#19191c`）；
  - 细栏右侧浅色细线（`.v32-strip::after` 从红黄绿下方 52px 处起至底部 14px 止）；
  - 固定折叠键（`.v32-tbar .v32-tg` 锁在红黄绿右侧，展开/收起/悬停全程不动）；
  - 收起态（`body.folded` `#main-pane` 滑到 `left: 52px`）与悬停揭开态（`body.folded.peek` `.v32-side` `clip-path: inset(0 100% 0 0 round 14px) → inset(0 0 0 0 round 14px)` 浮在 `left: 58px`、毛玻璃半透明背景、移开 260ms 自动收回）；
  - 极简顶栏 `.v32-hd` 与消息区上下 `mask-image` 渐隐遮罩；
  - 悬浮大圆角 v32 输入框（`border-radius: 22px`，上行 `由 X 回答` 提示、`@成员` 胶囊、`+`、`联网`、`出计划`、`自动 ▾`、麦克风、32px 白色圆形 `↑` 发送键）；
  - 保留原有 `#spaces-panel`、`#sidebar`、`#group-stop`、`#group-continue`、`#member-mode-select` 于 DOM 且不破坏其 `display` / 尺寸断言，确保旧功能与集成测试零回归。

### 5. `ui/shell.js`（续改）与 `index.html`
- `index.html` 仅追加一行 `<script src="ui/leader-inline.js"></script>`（未改原有 inline CSS 与业务 JS）。
- `ui/shell.js` 搭建并实时同步 v32 全壳：
  - 常驻细栏（上方文件夹/新对话、下方设置齿轮/黄色 `CH` 头像，不显示用户名）；
  - 项目面板（`my-agent ▾`、`>_ 全部 AI` 重叠官方 logo 排 + 可展开右键置顶抽屉、真实项目树 `项目 → # 主群 / 圆桌 / 办公室 / 私聊(负责人+写手+复核)`、已归档恢复、底部唯一额度卡可向上展开详情且不放设置）；
  - 极简顶栏 `⋯` 菜单收纳原顶栏与协作条全部功能（质量档位、负责人模型选择、协作模式、群聊成员勾选、展开过程、`@成员派任务`、口吻身份卡、清空上下文、重命名/归档、重新检查）；
  - 输入框支持 `@` 触发成员选择胶囊、`+` 快捷菜单（含「让大家互相回应」）、`联网` 开关、`出计划` 直达单窗口负责人出卡、`自动 ▾` 模式切换；
  - `applyLogo` 保留原文字缩写于 `.sr-only`，确保 `test/integration.js` R4-A 头像文本断言通过。

### 6. `test/c1-shell.js`（续改）
- 升级为 9 项 v32 端到端 Electron 真窗断言（C1-1 至 C1-9），覆盖无标题栏/毛玻璃/实色深灰、52px 细栏与固定折叠键、324px 展开态与底部额度卡、收起/悬停揭开/移开收回、极简顶栏与渐隐遮罩、v32 输入框与 `@胶囊`、全部 AI 置顶与全局私聊、真实建项目/项目树/改名/scope 隔离、单窗口内嵌负责人（`BrowserWindow.getAllWindows().length === 1`）。

## 1280×800 三张验收截图（对比 `docs/ui-mockups/v32-*.png`）
- 展开态：`docs/c1-assets/c1-v32-open.png`（对照 `docs/ui-mockups/v32-open.png`）
- 收起态：`docs/c1-assets/c1-v32-folded.png`（对照 `docs/ui-mockups/v32-folded.png`）
- 悬停揭开态：`docs/c1-assets/c1-v32-peek.png`（对照 `docs/ui-mockups/v32-peek.png`）

## 21:33 返工修复（真机左栏透壁纸毛玻璃 + 集成基线 47/0 全绿）
- **根因**：`ui/shell.css` 原先给 `body` 叠了一层 `--v32-side: rgba(22, 22, 26, 0.68)` 深灰，而 macOS 系统深色毛玻璃（`vibrancy: 'sidebar'` + `nativeTheme.themeSource = 'dark'`）本身已自带深色模糊层，叠加 0.68 不透明深灰后把壁纸色彩几乎盖死；悬停浮层（`body.folded.peek .v32-side`）叠在实色 `#19191c` 聊天区上，同样透不出桌面壁纸。
- **改了哪几个值（供老板 `npm start` 真机目检）**：
  1. `ui/shell.css`：
     - `--v32-side`: `rgba(22, 22, 26, 0.68)` → `transparent`；
     - `html, body`: `background: transparent !important`（彻底盖掉 `index.html` 内联 `body { background: #17181a }`，确保不叠任何灰色层；仅非 macOS 且命中 `.v32-no-vibrancy` 时兜底 `#141418`）；
     - `.v32-strip` / `.v32-side`（展开态）：`background: transparent !important`，完全由系统 `vibrancy: 'sidebar'` 呈现壁纸透色与毛玻璃，侧栏文字提升对比度（`--v32-t1: #f5f5f7`，`--v32-t2: rgba(245,245,247,.78)`，`--v32-t3: rgba(245,245,247,.54)` + 轻微 `text-shadow: 0 1px 2px rgba(0,0,0,.22)`）保证在亮/暗/紫各种壁纸下均清晰易读；
     - 悬停浮层透壁纸：`--v32-side-peek`: `rgba(24, 24, 30, 0.84)` → `rgba(20, 20, 24, 0.14)`，并在 `body.folded.peek #main-pane` 上通过与浮层完全同步的 `.34s` `mask-composite: exclude`（`mask-size: 100% 100%, 262px calc(100% - 68px)`）将浮层背后的 `#main-pane` 镂空，让真实的 macOS 桌面壁纸毛玻璃直接透出悬停浮层。
  2. `test/c1-shell.js` C1-1 增补断言：校验 `html` 与 `body` 计算背景色均为 `rgba(0, 0, 0, 0)`、macOS 上未误加 `v32-no-vibrancy`、`main.js` 含 `backgroundColor: '#00000000'`。
  3. `test/integration.js:417`（老板批准仅改此一处）：`assert.strictEqual(status.length, 5)` → `6`（适配 B6 新增 `qwen`）。

## 测试结果（串行执行）
1. `npx electron test/c1-shell.js`：**9 passed, 0 failed**
2. `npm run test:integration`：**47 passed, 0 failed, 7 skipped**
3. `npm test`：**933 passed, 0 failed**

## 真机验证步骤
```bash
cd ~/Desktop/my-agent && npm start
```
启动后即可在**单一窗口**内验证：
1. 顶部无系统标题栏，红黄绿右侧折叠键点击平滑收起/展开（.34s），收起后鼠标停在最左文件夹图标上项目面板从左往右浮出、移开收回；
2. 点击项目旁 `+` 选择文件夹建项目，项目树展开 `# 主群` / `圆桌` / `办公室` / `私聊`；
3. 点击左侧 `GPT 负责人` 或右下角「出计划」直接跟负责人对话并在主窗口内生成澄清选项与计划卡，点击 `批准` 派发、审批合并，全程不开第二个窗口；
4. 点击右上 `⋯` 可切换档位、协作模式、增减群聊成员、打开身份卡与清空上下文；点击左下额度卡向上展开余额与限额详情。

## 遗留 / 留给后续行
- 完整设置页弹窗/面板与 HUD 小条留给 **C2** 接入细栏底部设置齿轮（当前先挂接了复核模型与重查快捷浮层）。
- 3D 办公室（C5 已交付 `ui/office3d`）与圆桌会议室（A2）入口已在项目树中就位，待 C2 设置开关与 A2 交付后挂接展示。
- `test/integration.js:417` 旧断言 `status.length === 5` 因 B6 新增 `qwen` 报 `6 !== 5`，需由负责 `providers/` 或统一收口时核定更新。
