# X15 项目聊天与确认卡

## 起因

老板在真机发现 X10/X12 的消息样式与等待提示只覆盖了闲聊页。项目主群和项目经理私聊从另一条日志路径渲染，主群的「你好」会被按付费起草处理，授权分别出现在顶部和聊天内。主群调试气泡、已失效的批准按钮、重试换人和豆包私聊里的「出计划」也需要修正。对应 `docs/bugs-boss.md` #40–#44，截图按 #45 在真 App 后端采集。

## 改了什么

- `ui/shell.js`、`ui/leader-inline.js`、`index.html`、`ui/shell.css`。项目主群和私聊复用 CH 头像、右侧用户气泡、Markdown、流式等待和悬停操作。图片附件单独显示，空白文字保持空白。主群移除协作模式调试气泡和置顶的重复授权、计划摘要。项目经理的计划卡显示实际任务阵容、金额与「开工」。成员私聊显示「交给项目经理」。真窗口覆盖主群和项目经理私聊的等待与回复，以及豆包私聊的按钮。
- `project/leader-budget.js`、`project/run.js`、`leader.js`、`main.js`。旧快路借用起草账本，所以付费聊天要求先批准。现在同一项目当天的项目经理和成员对话共用独立账本，保留默认每天 20 次调用，并用设置中的每轮金额作为该项目每日聊天费用上限，默认 ¥3。按发送前估算预留，发送后结算。付费起草须经宿主批准，切换会话或模式会使旧卡失效。卡片变灰显示「已过期」，重新出计划会获得新卡。回归覆盖 `R10-CF P1-1`、`R10-G ③` 和 `X15 #41 主群与成员私聊共用日费用硬上限，超额零调用`。
- `providers/chat-completions.js`、`main.js`、`leader.js`、`project/run.js`、`project/spaces.js`、`group-chat.js`。流式事件带请求标识，支持思考与正文分别显示。重试从宿主历史找原用户消息和回答成员，成功时原位更新回复。同一条回复只有一个「重试」。项目经理的主群和私聊记录按入口保存，附件跟随原消息。真窗口覆盖主群项目经理、主群 @豆包 和豆包私聊的原位重试，也验证了只发图时气泡只有缩略图。
- `test/r10-group.js`、`test/x10-ui-polish.js`、`test/x15-project-chat.js`。两处旧的聊天付费断言按「Muse 12-05 19:20 裁定 #41」更新，起草授权门槛仍由原回归覆盖。补测日费用硬停和真实 IPC 的界面行为。

## 真窗口截图

- 主群「你好」[三点等待](x15-assets/main-01-thinking.png)、[流式正文](x15-assets/main-02-streaming.png)、[最终回复](x15-assets/main-03-final.png)
- [主群开工卡与灰色过期卡](x15-assets/plan-approval.png)
- [豆包私聊](x15-assets/doubao-dm.png)

截图来自 Electron 加载生产 `main.js`、`preload.js` 与 `index.html` 的项目会话。模型响应使用桩，验证范围止于开工确认卡。

## 验证

### 单测

`npm test` 为 1032 passed / 0 failed。

### 集成测试

`npm run test:integration` 为 47 passed / 0 failed / 7 skipped。默认跳过 7 项真实 CLI 或渠道实测。

### 真实窗口

Electron 专项 9 passed / 0 failed。终端和渲染进程均无 `No handler registered`。

- 真窗口复跑命令为 `cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x15-project-chat.js`。
- 单测和集成测试串行复跑命令为 `cd ~/Desktop/my-agent && npm test && env -u ELECTRON_RUN_AS_NODE npm run test:integration`。
