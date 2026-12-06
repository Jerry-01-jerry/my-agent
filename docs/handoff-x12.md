# X12 交付说明：项目经理挑人进群（+ #33 / #34 / #38 / #39）

## 宿主验证与截图命令（复制直接运行）

```bash
cd ~/Desktop/my-agent && node test/x12-leader-roster.js && npx electron scripts/capture-x12.js
```

## 起因

新建项目时原本会把全部 AI 一次性塞进群里，缺乏项目经理按需组队的体验；同时老板在 X8 真机上反馈了 4 项相关体验问题（`docs/bugs-boss.md` #33 项目经理私聊里有群聊选项、#34 「出计划」不看前面聊的且必须自己点、#38 项目经理闲聊走起草重路径太慢且自报「纯讨论模式」、#39 等回复时无反馈）。

## 改了什么

- **新建项目仅老板 + 项目经理进群（`project/spaces.js`）**：`createSpace` 支持 `leaderProviderId`（默认 DeepSeek）并将新建项目初始 `memberIds` 设为 `[chosenLeader]`；旧项目从磁盘加载保持原有成员不变。
- **计划卡内拟邀进群阵容段 + 随时 @ 拉人（`ui/leader-inline.js`、`main.js`、`preload.js`、`ui/shell.js`）**：
  - 计划卡内嵌 `.v32-plan-roster` 阵容段，展示拟邀成员、任务分工与选择理由，不弹第二张卡；每行支持下拉换人或点「移除」。
  - 点击「批准」或随时在输入框 `@成员` 时调用 `space:admitMembers`（`spacesManager.admitMembers`），将成员拉进主群与左栏私聊。
- **#33 私聊去群控件（`ui/shell.js`）**：项目经理私聊与成员私聊自动隐藏群聊专属的选人下拉（`#v32-mode-btn`）和右上「⋯」（`#v32-more-btn`），只保留发图、联网、语音。
- **#34 主动出计划 + 空框汇总历史（`ui/shell.js`、`project/run.js`）**：输入框为空点「出计划」自动汇总近期对话内容发起计划；讨论快路在需求清楚时返回 `suggestPlan: true`。
- **#38 / #39 项目经理闲聊快路与 DeepSeek 风格反馈（`project/run.js`、`ui/shell.css`）**：去掉「当前为纯讨论模式」机械提示词，改走短提示词 + 近期聊天记录 + `fastChat: true` + `leader_delta` 流式事件；新增 `.v32-typing-dots` 跳动三点与 `.v32-think-box` 思考折叠样式。
- **缺陷状态（`docs/bugs-boss.md`）**：#33、#34、#38、#39 已更新为 `已修（X12）`。

## 验证结果

- `node --check project/spaces.js project/run.js main.js preload.js ui/leader-inline.js ui/shell.js test/x12-leader-roster.js scripts/capture-x12.js`：全部通过。
- `node test/x12-leader-roster.js`：`6 passed, 0 failed`。
