## 起因

12 月 6 日 12:58–13:04 老板真机核验 X18 后暴露 4 项问题（`docs/bugs-boss.md` #66–#69）：

1. **#66（X18 尾巴）**：重启后已回答的开工前问题、已开工的计划卡与已处理的合并卡一律显示「已过期」；项目经理自己接工程师活时仍发「@DeepSeek，请负责…」。
2. **#67（派活顺序乱＋复制常驻）**：`project/run.js` 在执行计划最开头就发出「@评审专家，请检查交付结果」，排在工程师「收到，我来做」上面；消息下方「复制」操作栏仅靠 `opacity: 0` 且受 `:focus-within` 和工作消息短句悬停影响容易常驻露出。
3. **#68（完成时无交付动画）**：C3 已实现 `ui/outro/`（outro v3b），但 `main.js` 从未在真实项目交付完成事件上触发它，也没有接通「打开文件 / 在访达中显示」回调。
4. **#69（HUD 不符定稿 hud-v5）**：`ui/hud/hud.css` 将 `.picon` 画成白底大方块（`#fff`）；`ui/hud/hud.js` 超过 3 个项目时仍把全部空闲项目平铺出来、未合成 1 个图标，且误读 `window.MY_AGENT_LOGOS` 导致官方 SVG 头像不显示、拖动未 `setPointerCapture`；`main.js` 在设置变更时未判断主窗口最小化态就显示 HUD，`ui/hud/index.js` 显示窗口时未启用透明区鼠标穿透导致压在别的窗口上。

## 改了什么

- `project/run.js`、`project/spaces.js`、`ui/leader-inline.js`、`ui/shell.css`（修 #66）：
  - **根因**：开工前问题回答、计划派发、合并审批后未向日志条目回写已处理状态，且 `project/spaces.js` 的 `sanitizeLeaderLogForDisk` 白名单会丢弃扩展状态字段，导致重启后非活跃卡全部回退渲染为「已过期」；派活与接手文案未判断 `task.providerId === manager`。
  - **修法**：在 `answerClarification`、`dispatchProjectDraft`、`respondPendingAction` 中用 `replaceLog` 回写 `resolvedStatus`（`answered` / `dispatched` / `approved` / `rejected`）及 `selectedLabels` / `selectedOptionIds`，并在 `project/spaces.js` 落盘白名单持久化；`ui/leader-inline.js` 分别渲染「已选：…」「已开工」「已批准合并」「已拒绝」，仅真正失效/未处理的卡显示「已过期」；项目经理自己接活/接手时改发「我来做「…」」「我来接手「…」」，不再自 @。
  - **回归测试**：`test/x19-order-outro-hud.js`（workflow + restart 两阶段）；同步更新 `test/x17-unit.js:427` 经理自接手文案断言（依据 Muse 12-06 12:58 #66 ② 裁定）。
- `project/run.js`、`project/feature-members.js`、`ui/leader-inline.js`、`ui/shell.css`、`ui/shell.js`、`apps/chat/styles.css`（修 #67）：
  - **根因**：`executeFeatureRun` 在 `executeFeaturePlan` 启动前就发出了 `@评审专家，请检查交付结果`。`.v32-reply-actions` 缺少 `visibility: hidden; pointer-events: none;` 且使用 `:focus-within` 导致点击后锁定常驻，工作流短消息（`work_message`）也附带了复制栏。
  - **修法**：移除开局提前发评审点名的代码，改为在 `project/feature-members.js` `review()` 实际进入评审前触发 `onReviewStart` 发出 `@评审专家，请检查交付结果。`，主群严格按「派活 → 接活 → 状态 → 完工 → 检查交付文件 → @评审专家 → 评审结论」顺序记录；`.v32-reply-actions`（及聊天 App `.msg-actions`）改为默认 `opacity: 0; visibility: hidden; pointer-events: none;`，仅 `:hover` 或 `:has(:focus-visible)` 时显示，点击复制后自动 `blur()`，且 `work_message` 工作流短句不附带多余复制栏。
  - **回归测试**：`test/x19-order-outro-hud.js`（校验主群 6 个里程碑下标严格递增及非悬停态 `.v32-reply-actions` 计算样式）。
- `main.js`、`preload.js`、`project/run.js`、`ui/shell.js`、`ui/shell.css`、`ui/outro/outro.js`（修 #68）：
  - **根因**：`main.js` 仅注册了 `outroMod` 门控 IPC，既未监听 `project-run-end` 触发播放，也未传递 `onAction` / `onClose`；`sanitizeRun` 未带出 `deliverables`。
  - **修法**：`sanitizeRun` 透传 `deliverables` / `userWords` / `qualityTier` / `startedAt`；`main.js` 在 `project-run-end` 时通过 `maybeTriggerOutroForRun` 严格判定「`status === 'completed' && !cancelled` + 已有合并发布 + 有真实交付文件落盘 + 测试与评审通过 + `outroGate.shouldPlay` 通过」，满足时经 `outro:openInline` 在主窗口内嵌播放 C3 的 `ui/outro/index.html`（v3b），失败/取消/无文件不播，同版本仅自动播一次；结尾卡片停在「打开文件」「在访达中显示」「回到主窗口」，按钮经 `outro:action` 安全校验路径后调用 `shell.openPath` / `shell.showItemInFolder`。
  - **回归测试**：`test/x19-order-outro-hud.js`（真后端 PPT 合并触发 outro、结尾按钮点击打开/访达验证、失败不播、同版本不重播）。
- `main.js`、`ui/hud/index.js`、`ui/hud/hud.js`、`ui/hud/hud.css`（修 #69）：
  - **根因**：`.picon` 背景写死 `#fff` 成白色大方块；超 3 个项目时收起态未合并空闲项目；误读 `window.MY_AGENT_LOGOS` 导致成员头像缺失官方 SVG；设置变更直接 `setVisible(next.hudEnabled)` 未校验主窗口最小化；透明窗口显示时 `setIgnoreMouseEvents(false)` 挡住其他窗口；拖动未 `setPointerCapture`。
  - **修法**：对照 `docs/ui-mockups/hud.html`（hud-v5），`.picon` 改为深色半透细线条文件夹图标（与主窗口同色）；超 3 个项目时将全部空闲项目合并为收起细条上的 1 个文件夹图标（带淡色数量角标），展开态保留干活项目的成员动作与进度条（`第 N/M 步`）及紧凑单行空闲项目；修正头像读取 `window.UiLogos.LOGOS`；主窗口最小化自动显示、恢复/聚焦自动收起；透明区默认 `setIgnoreMouseEvents(true, { forward: true })` 不压其他窗口；拖动增加 `setPointerCapture` 确保跨边吸附稳定并持久停靠位置。
  - **回归测试**：`test/x19-order-outro-hud.js`（HUD 阶段校验自动显隐、合并空闲图标、0.18s 悬停展开、拖动吸顶并生成 3 张同尺寸对比图），`test/x13-hud-v5.js` 4/0。

## 验收

- 隔离 Electron 真后端＋桩模型全流程与 HUD 对比验证（`test/x19-order-outro-hud.js`，未调用付费模型、不写实机 `userData`）：3 阶段 / 6 项全部通过（`3 passed, 0 failed`）。
- 截图存放在 `docs/x19-assets/`：
  - [主群完整顺序与合并卡](x19-assets/01-主群完整顺序与合并卡.png)（派活→接活→状态→完工→@评审→结论→合并卡，无常驻「复制」）
  - [交付动画构建过程](x19-assets/02-交付动画构建过程.png)（真实 PPT 合并完成触发 outro v3b）
  - [交付动画结束停在打开文件](x19-assets/03-交付动画结束停在打开文件.png)（结尾卡片停在「打开文件」「在访达中显示」「回到主窗口」）
  - [主群完成与打开文件](x19-assets/04-主群完成与打开文件.png)（回到主群后的交付消息与「打开文件 / 在访达中显示」）
  - [重启后状态准确](x19-assets/05-重启后状态准确.png)（已答澄清显示「已选：简洁清晰、项目目标」、已开工计划显示「已开工」、自己接活不自 @）
  - [HUD 对比 · 收起细条](x19-assets/06-HUD对比-收起细条.png)（小样 vs 真 App 最小化右边缘细条，细线条文件夹＋4 个空闲合并为 1 个图标）
  - [HUD 对比 · 悬停展开](x19-assets/07-HUD对比-悬停展开.png)（小样 vs 真 App 悬停 0.18s 展开，显示干活成员、进度条与紧凑空闲项）
  - [HUD 对比 · 拖到上边](x19-assets/08-HUD对比-拖到上边.png)（小样 vs 真 App 拖到上边吸附）
- `npm test`：**1038 passed, 0 failed**。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**47 passed, 0 failed, 7 skipped**。
- 复验命令（不花钱、不跑 git）：

```bash
cd ~/Desktop/my-agent && npm test && env -u ELECTRON_RUN_AS_NODE npm run test:integration && env -u ELECTRON_RUN_AS_NODE node test/x19-order-outro-hud.js
```
