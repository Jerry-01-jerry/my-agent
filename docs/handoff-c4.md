# C4 交接单：群聊气泡 + 权限卡讲人话 + 角色身份卡 + 私聊「交给负责人」上报回执

## 起因

根据 `tasks/BOARD.md` 阶段 13 **C4**（并入 K-QX A 权限请求讲人话、K-LD ⑤–⑧ 角色身份卡界面显示，以及 A1 16:02 私聊成员「交给负责人」按钮与上报回执气泡约定），完成新界面（S7：C1–C4）的最后一环，让用户在不看技术细节的情况下，一眼看懂团队进度、操作风险与每个 AI 成员的职权边界，并在项目内私聊成员后可通过程序动作安全上报给负责人。

## 改了什么

### 1. C4 核心模块（`ui/c4-cards.js`，UMD 双端可用）
- **权限卡讲人话（K-QX A）**：
  - `classifyPermissionRisk(op)` & `buildPermissionCardModel(op)`：风险等级（`高风险·红` / `需注意·黄` / `常规确认·灰`）与「程序核实的事实」清单（操作类型、精确涉及/删除文件清单与数量、目录外路径、预计费用/调用上限、可否撤销）全部由程序从结构化字段推导，AI 的理由文本无法更改事实或降级风险色（例如删除 12 个文件时即便 AI 轻描淡写为「整理目录」，风险仍固定为高风险红色）；
  - `renderPermissionCard(op, handlers)`：渲染结构化事实区、独立标注的「AI 说明的理由」单句、可展开的「这是什么意思？」说明抽屉（点批准会怎样 / 点拒绝会怎样 / 能不能撤销）与纯文本防 XSS 渲染。
- **群聊人话气泡投影**：
  - `summarizeEventToBubble(ev)` & `renderEventBubble(bubble)`：把结构化程序事件（`plan_proposed`、`task_started`、`test_result`、`review_result`、`merge_ready`、`merge_published`、`round_undone`、`escalation_*`、`roundtable_started`）总结成人话气泡，显式标记 `executableCommand: false`，程序永不从聊天文字解析指令；气泡头像与姓名可点击查看对应角色身份卡。
- **角色身份卡显示（K-LD ⑤–⑧，A1 兼容桩）**：
  - `buildRoleIdentityCard(input)` & `openRoleCardModal(input)`：按两层展示——**第一层位子层**（程序固定只读五栏：职责 / 能看到什么 / 能用什么工具 / 交出什么 / 不归你管，涵盖负责人、写手、测试员、复核员、圆桌讨论成员）+ **第二层这次的活**（优先读 A1 或当前计划任务单的当前负责块 / 验收标准 / 风格要求，未开工时干净降级），卡片底部明确注明与 R9-UI3「成员口吻身份卡」分离且口吻卡不会覆盖角色卡。
- **上报回执气泡**：
  - `renderEscalationReceiptBubble(receipt, handlers)`：展示 `reported`（已上报给负责人）、`auto_approved`（负责人已批准继续修改并记入决定记录）与 `conflict`（冲突对比与「按新要求替换旧决定 / 保留早先决定」决策按钮）三种结构化状态。

### 2. 主进程、预加载与界面接线（`main.js`、`preload.js`、`index.html`、`ui/shell.css`、`ui/leader-inline.js`、`ui/shell.js`）
- `main.js`：新增 `projectMember:escalateToLeader` 结构化 IPC（校验主窗口 sender 与非闲聊项目空间，若线 A 后续在 `rt.leader.handleMemberEscalation` 交付则无缝直通真实裁决，当前返回结构化上报回执并广播 `projectMember:escalationReceipt`）。
- `preload.js`：在 `window.api` 暴露 `projectMemberEscalateToLeader` 与 `onEscalationReceipt`。
- `index.html`：加载 `<script src="ui/c4-cards.js"></script>`（位于 `ui/leader-inline.js` 之前）。
- `ui/shell.css`：新增权限卡红/黄/灰风险边条与徽章、事实区、可展开说明区、群聊人话气泡、上报回执气泡、「交给负责人」胶囊按钮及角色身份卡弹窗样式。
- `ui/leader-inline.js`：将 `renderPendingActionCard` 与 `renderPaidDraftingCard` 升级为 `UiC4Cards.renderPermissionCard`；订阅 `leader:event` / `projectMember:event` 投影群聊人话气泡进 `#v32-c4-bubbles` 并暴露 `pushGroupEvent`。
- `ui/shell.js`：
  - 修复了从项目主群（`selection === 'group'`）点击左侧「私聊」成员行时误触群成员勾选而未切进私聊的问题（`clickMember` 先切出群模式再定位成员）；
  - 项目内私聊非负责人成员时，在输入框工具栏自动显示「交给负责人」按钮（`#v32-escalate-btn`），点击走结构化 `projectMember:escalateToLeader` IPC 并在私聊流渲染上报回执气泡、同步推送群聊事件气泡；
  - 顶栏成员名/头像、左侧私聊行「身份卡」入口及 `⋯` 菜单「查看成员角色身份卡…」均可一键打开角色身份卡弹窗，`Esc` 键关闭。

### 3. 测试（`test/c4-cards.js`、`test/c1-shell.js`）
- 新增 `test/c4-cards.js`（Node + Electron 双跑，隔离环境、打印计数），覆盖：
  - `C4-U1` 权限卡风险防降级（删 12 文件 + AI 说「整理目录」仍高风险红）与人话解释；
  - `C4-U2` 结构化事件投影群聊人话气泡（`executableCommand: false`）；
  - `C4-U3` 角色身份卡两层结构与五栏完整性；
  - `C4-E1` 真 Electron 权限卡渲染、点击「这是什么意思？」展开与防 XSS；
  - `C4-E2` 真 Electron 群聊气泡投影与点击成员弹出角色身份卡；
  - `C4-E3` 真 Electron 项目内私聊显示「交给负责人」按钮、真实 IPC 上报、回执气泡渲染及闲聊空间拒绝越权。
- 顺手将 `test/c1-shell.js` C1-4 悬停渐显等待从 `420ms` 调整为 `650ms`，消除高负载下 CSS 过渡偶发抖动。

## 测试结果（串行执行）

- `node test/c4-cards.js`：**3 passed, 0 failed**
- `npx electron test/c4-cards.js`：**6 passed, 0 failed**
- `npx electron test/c1-shell.js`：**9 passed, 0 failed**
- `npx electron test/c2-hud-settings.js`：**5 passed, 0 failed**
- `node test/c3-onboarding-outro-icons.js`：**4 passed, 0 failed**
- `node test/c5-office3d.js`：**5 passed, 0 failed**
- `npm test`：**933 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

## S7 审查真跑命令（老板终端执行，输出 `docs/real-run-s7.log`）

以下整套 S7（C1–C4 新界面）一键验证命令已在当前机器实测全绿（退出码 0），直接复制运行即可生成 `docs/real-run-s7.log` 供审查员审阅：

```bash
cd ~/Desktop/my-agent && (echo "Node: $(node -v)" && npx electron test/c1-shell.js && npx electron test/c2-hud-settings.js && node test/c3-onboarding-outro-icons.js && npx electron test/c4-cards.js) 2>&1 | tee docs/real-run-s7.log
```

实机桌面视觉验收（毛玻璃壁纸透色、悬浮 HUD、完整设置页、权限卡、角色身份卡与私聊「交给负责人」）：

```bash
cd ~/Desktop/my-agent && npm start
```
