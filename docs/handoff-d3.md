# D3 交付：引导页新增「怎么提需求」一页与角色新名（`ui/onboarding/`）

- **宿主真机全新安装截图命令**（清掉引导已看标记的临时目录，不碰 `~/.my-agent/`，输出 3 张 1280×800 截图到 `docs/d3-assets/`）：
  ```bash
  cd ~/Desktop/my-agent && npx electron test/d3-capture-screenshot.js
  ```
- **行号 / 线**：`D3`（线 D · `Gemini 桌面版 · 任务模式 · Neon`，只改 `ui/onboarding/` 与自己的 `test/`，未碰 `index.html`、`ui/shell.css`、`main.js`）
- **日期**：2026-12-04
- **Node 版本**：`v24.22.1`

## 起因

老板于 12-04 17:44 要求在 C3 首次启动引导流程中增加一页「怎么提需求」，让新用户第一次打开就知道怎么跟 AI 团队说话：在主群提需求由项目经理拆活派给大家、想单独改某一块就私聊对应成员并由它转告项目经理、在群里 `@` 谁就是点名谁回；同时全引导页的角色显示名切换为新称呼（项目经理 / 工程师 / 测试工程师 / 评审专家），文案短、像人说话。

## 改了什么

1. [`ui/onboarding/index.html`](file:///Users/a1/Desktop/my-agent/ui/onboarding/index.html)
   - 在第 3 步「建第一个项目」与完成页之间新增第 4 步 `data-step="4" id="step-how-to-ask"`（「怎么提需求」），完成页顺延为 `data-step="5"`，底部进度点 `#dots` 由 5 个更新为 6 个，各步眉标改为 `第 1 / 4 步` 到 `第 4 / 4 步`。
   - 左侧用 3 条简短人话列出核心用法（主群提需求 / 私聊单独改 / `@` 成员点名），点击任意一条可切换对应动画示意；右侧新增 `#howto-demo` 动画卡片，内置 3 个分步动画场景：
     - 场景 0（`# 主群`）：用户提需求 → 项目经理拆成 3 块 → 工程师、测试工程师、评审专家三张任务卡片依次弹出；
     - 场景 1（`私聊 · 工程师`）：用户私聊改标题 → 工程师接话 → 流光连线「工程师 → 转告项目经理」→ 项目经理确认不冲突直接接着改；
     - 场景 2（`# 主群`）：用户 `@评审专家` 提问 → 工程师与测试工程师保持安静提示 → 评审专家被点名回复。
   - 引导页内所有旧角色显示名全部改为新名（`负责人` → `项目经理`，`写手` → `工程师`，`测试员` → `测试工程师`，`复核员/审查员` → `评审专家`）；不改程序内部取值（`leader` / `members` / `tier` / `firstProject`）。

2. [`ui/onboarding/onboarding.css`](file:///Users/a1/Desktop/my-agent/ui/onboarding/onboarding.css)
   - 沿用 C3 深色极简视觉（`#000` / `#141517` / `#1c1c1e`、`rgba(255,255,255,.08)` 细边与离线 `InterV` 字体），新增 `.howto-list`、`.howto-item`（含底部轮播进度条 `.howto-bar`）、`.howto-demo` 及分步淡入/连线流光关键帧（`howtoFadeUp`、`relayFlow`、`howtoProgress`）。
   - 同步补齐 `@media (prefers-reduced-motion: reduce)` 降级规则，零 CDN 依赖。

3. [`ui/onboarding/onboarding.js`](file:///Users/a1/Desktop/my-agent/ui/onboarding/onboarding.js)
   - `go(nextStep)` 步骤上限更新为 `5`，Step 4 时自动将右侧切换为动画示意模式（隐藏旧 `#preview-card`、显示 `#howto-demo`）并每 4.6 秒轮播 3 个场景，点击左侧列表项或右侧标签可手动切换；离开 Step 4 自动停止轮播；Step 5 正常渲染完成摘要。
   - 支持 `?step=4&scene=0|1|2&skipIntro=1` URL 参数直达指定场景，便于核验与截图。
   - 同步更新 `VENDORS` 副文案、成员卡「项目经理 / 设为项目经理」标签与右侧飘动背景中的角色称呼。

4. [`test/d3-onboarding-how-to-ask.js`](file:///Users/a1/Desktop/my-agent/test/d3-onboarding-how-to-ask.js)（新增专项测试）
   - 开头加载 `test/_isolate-env.js`，含 `require.main` 直跑入口与计数输出，覆盖：全新安装（空临时目录 `MY_AGENT_ONBOARDING_STATE_PATH`）触发引导、Step 4 结构与 3 场景 6 进度点、全量新角色名且零旧名残留、Node VM 模拟 DOM 全流程翻页与 3 场景切换、URL 参数直达。

5. [`test/d3-capture-screenshot.js`](file:///Users/a1/Desktop/my-agent/test/d3-capture-screenshot.js)（新增宿主真机截图脚本）
   - 供老板在宿主终端一键用全新临时目录启动 Electron 截取 Step 4 三个场景的 1280×800 截图到 `docs/d3-assets/`，不读写 `~/.my-agent/`。

## 验证结果（未读 `.env`，未跑任何 git 命令）

1. **语法检查**：
   ```bash
   node --check ui/onboarding/onboarding.js ui/onboarding/state.js ui/onboarding/index.js ui/onboarding/preload.js test/d3-onboarding-how-to-ask.js test/d3-capture-screenshot.js
   → exit 0
   ```
2. **D3 专项测试**：
   ```bash
   node test/d3-onboarding-how-to-ask.js
   → 5 passed, 0 failed
   ```
3. **C3 回归测试**：
   ```bash
   node test/c3-onboarding-outro-icons.js
   → 4 passed, 0 failed
   ```

## 遗留

- 线 D 沙盒受 macOS 沙箱限制无法拉起 Electron GUI（`bootstrap_check_in ... Permission denied`），无法在沙盒内直接落盘 Electron 渲染截图；已通过全新临时目录状态校验 + VM 前端交互回归测试验证逻辑，并附宿主一键截图脚本 `cd ~/Desktop/my-agent && npx electron test/d3-capture-screenshot.js`（执行后将在 `docs/d3-assets/` 生成 3 张 1280×800 真机截图）。
