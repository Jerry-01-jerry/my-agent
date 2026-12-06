# C9 交付文档：全 App macOS 原生交互手感统一

## 起因

2026-12-04 17:58 老板试用反馈缺少清晰的点击感与鼠标悬停反馈。此前主窗口、设置浮层、HUD、3D 办公室控件、交付动画各自写死悬停色与 `cursor: pointer`，存在：
1. 按钮与列表普遍显示网页小手光标，不符合 macOS 桌面应用原生箭头习惯；
2. 缺少统一的按压缩放与回弹反馈，悬停进出无节拍区分；
3. 部分页面无键盘 `Tab` `:focus-visible` 聚焦圈，且禁用状态在悬停/按下时仍会响应样式；
4. 弹层/计划卡缺少轻量入场动画，图标提示走浏览器默认 `title` 延迟不可控；
5. 未在全 App 交互层统一遵守 `prefers-reduced-motion: reduce`。

---

## 改了什么（按文件逐条）

### 1. `ui/interact.css`（新增，全 App 公共交互样式单源）
- **① 悬停**：深色主题 `--ma-hover-bg: rgba(255, 255, 255, 0.06)`（浅一层约 6%），浅色主题 `[data-theme="light"]` 为 `rgba(0, 0, 0, 0.058)`；悬停进入 **100ms**、退出 **150ms**；已选中项（`.v32-row.on` 等）悬停轻抬至 `--ma-hover-bg-filled` 不回暗；保留 C8 ⑪ 左栏高速滚动中（`.v32-scrolling`）禁行重绘的零掉帧优化。
- **② 按下**：`:active` 背景再深一层（深色 `0.11` / 浅色 `0.105`，实心主按钮 `brightness(0.86)`），同时 `transform: scale(0.97)`（按下 60ms），松手以 **120ms** 轻量弹簧曲线 `cubic-bezier(0.2, 0.9, 0.3, 1)` 弹回。
- **③ 光标**：所有按钮、列表行、图标按钮、开关、菜单项统一 `cursor: default !important`（macOS 箭头），仅网页链接 `a[href]` 使用 `cursor: pointer !important`（小手）。
- **④ 键盘聚焦圈**：`:focus { outline: none }` 保证鼠标点击不出现聚焦框；键盘 Tab 命中 `:focus-visible` 时显示 `2px solid var(--ma-focus-ring)` + 柔和光晕（输入区 `#composer` / `.srch` 保持克制描边，不因首屏自动聚焦出现刺眼蓝框）。
- **⑤ 禁用状态**：`:disabled` / `[aria-disabled="true"]` / `.disabled` 统一变淡（`opacity: 0.42`）、光标保持箭头，悬停与按下强制 `transform: none`、`filter: none` 且不亮背景。
- **⑥ 弹层入场与提示浮层**：新增 `@keyframes ma-pop-in`（淡入 + `translateY(3px) scale(0.96) → 1`，**150ms**），统一应用于 `.v32-popover.open`、`.v32-plan`、`.c4-perm-card`、`.c4-bubble`、`.c4-receipt-bubble`、`.member-confirm-card`、`.c4-role-card`、`.modal-card`、`.modal-bg.open .modal-box`，并将 `.v32-settings-modal` 过渡时长对齐为 150ms；新增 `.ma-tooltip` 浮层样式。
- **⑦ 减弱动态效果**：`@media (prefers-reduced-motion: reduce)` 下 `--ma-active-scale: 1`、关闭所有 `transform` 与 `animation`，仅保留背景色/文字色/边框色/透明度的颜色变化。

### 2. `ui/tooltip.js`（新增，全 App 0.5s 延迟图标提示）
- 统一接管所有带 `title` / `data-tooltip` 的图标按钮与控件，默认悬停延迟 **`DELAY_MS = 500`**（0.5 秒）后弹出 `.ma-tooltip`，悬停期间暂存原生 `title` 防止双提示、移开立即还原；按下、移开、滚动、`Esc` 或按钮禁用时立即取消隐藏；支持键盘 Tab `:focus-visible` 触发与视口边缘自动夹紧/上下翻转。

### 3. 全 App 线 C 界面统一接线
- `index.html`：引入 `ui/interact.css`、`ui/tooltip.js`。
- `ui/shell.js`：给 `allAiRow` 补齐键盘 `Enter` / `Space` 激活支持。
- `ui/settings/index.html` & `ui/settings/settings.js`：引入 `../interact.css`、`../tooltip.js`；左侧导航项 `.ni` 补齐 `tabindex="0" role="button"` 与键盘 `Enter` / `Space` 激活，滚动遵守 `prefers-reduced-motion`。
- `ui/hud/index.html`：引入 `../interact.css`、`../tooltip.js`。
- `ui/office3d/index.html`：根节点标 `data-theme="light"` 激活浅色交互变量，引入 `../interact.css`、`../tooltip.js`（仅作用于右侧控件栏，不碰 3D 画布）。
- `ui/outro/index.html`：引入 `../interact.css`、`../tooltip.js`。
- 未改动：`ui/onboarding/`、`project/`、`workers/`、`providers/`、`skills/`、`evals/`、`apps/chat/`。

---

## 真窗口悬停 / 按下 / 聚焦 / 0.5s 提示截图证据

由 `CAPTURE_C9_SHOTS=1 npx electron test/c9-interact.js` 在真实 1280×800 Electron 窗口抓取：
- 悬停态 + 0.5s 延迟图标提示：`docs/c9-assets/c9-hover-tooltip.png`（左栏「全部 AI」悬停 6% 亮层 + 左下角设置图标悬停及 0.5s 延迟弹出的 `设置` 提示）
- 按下态 + 弹层 + 键盘 Tab 聚焦圈：`docs/c9-assets/c9-press-focus-popover.png`（左上折叠键 `focus-visible` 蓝圈 + 右下「出计划」按下 `scale(0.97)` 与更深底色 + 模式菜单 150ms 淡入微放大与首项悬停）

---

## 测试验证结果（全部串行执行）

- `node test/c9-interact.js`：**3 passed, 0 failed**
- `npx electron test/c9-interact.js`（真窗口验证 ①–⑦）：**8 passed, 0 failed**（带 `CAPTURE_C9_SHOTS=1`：**9 passed, 0 failed**）
- `npx electron test/c8-fixes.js`：**9 passed, 0 failed**
- `npx electron test/c7-polish.js`：**6 passed, 0 failed**
- `npm test`：**946 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**
