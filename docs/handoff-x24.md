## 起因

12 月 6 日 18:00 的真机截图暴露了两个问题。GPT 私聊收到「？」后搜索了问号释义，回复正文和下方各列一遍来源。没有保存值时，「联网」默认开启，主进程把这个开关当成每次都必须联网，GPT 的联网提示也要求每次搜索并附链接。来源提取还会把模型没有引用的搜索结果补进列表。Markdown 渲染会把 URL 路径误当作文件路径，链接没有正确显示。

同一轮真机测试里，圆桌把 DeepSeek 和 Kimi 的长文收成「展开全部」，主进程也只把最终发言转给圆桌页。自动召集的圆桌另外会在发事件时把成员正文截到 240 字。

## 改了什么

- `main.js`、`providers/chat-display.js`、`providers/openai.js`。确认「联网」默认开启。开着时，纯标点和常见寒暄直接走普通聊天。GPT 的提示只要求核实需要来源的事实及数据。来源只收答案引用的链接，搜索结果可补充标题。回归覆盖「全部 AI GPT 私聊发问号无来源」「普通事实题收起来源」和 R5 假 Codex 联网。
- `ui/chat-message.js`、`ui/chat-message.css`。统一渲染完整 Markdown，先识别 HTTP(S) 链接再处理代码与文件路径。来源默认显示「来源 N ›」，展开只显示标题或站名，正文里的独立引用段去重。仅思考会在正文开始后收起。复制和重试在悬停或键盘聚焦时显示。回归覆盖嵌套括号和查询参数、长文首尾完整可见、悬停与键盘动作，以及展开后可读完整思考。
- `index.html`、`ui/shell.js`、`ui/shell.css`、`ui/leader-inline.js`。全部 AI、项目主群和私聊使用同一渲染器，删除圆桌专用的正文折叠入口。手动圆桌按消息 ID 更新实时思考和正文，结束时保存最终回复。回归验证同一场圆桌两家成员的正文和思考。
- `group-chat.js`、`project/run.js`、`project/roundtable.js`、`project/spaces.js`。群聊及项目经理聊天保留已经向用户流式显示的思考、耗时和有出处的回复。厂商用于跨轮回灌的私有字段仍由原逻辑单独处理。自动圆桌转发完整发言和思考，回归覆盖长于 240 字的发言和四阶段讨论。
- `apps/chat/main.js`、`apps/chat/service.js`、`apps/chat/store.js`、`apps/chat/index.html`、`apps/chat/renderer.js`、`apps/chat/styles.css`、`build/electron-builder-chat.yml`。独立聊天 App 使用同一渲染，通过现有 IPC 转发实时思考和正文，并保存思考与来源。重试按原厂商和原模型替换原位回复。打包清单包含共享渲染资源。回归覆盖独立 App 发长文、显示事实来源及重试后消息数和消息 ID 保持一致。
- `test/x24-chat-display.js` 用真正的 Electron 入口、IPC、窗口和临时用户目录验证上述行为，替换的是模型请求。同步更新旧测试里关于「正文默认折叠」和「直接展示完整来源网址」的断言。

## 验证

- X24 真窗口专项 **5 passed / 0 failed**。截图金额为临时账本按桩用量计算的估价，实际模型费用为零。
- 集成 **47 passed / 0 failed / 7 skipped**。7 条真实服务用例按默认配置跳过。
- 相关专项 **57 passed / 0 failed**。X10 9 条，X11 4 条，X12 6 条，群聊 16 条，独立聊天 App 5 条，S8F-D 5 条，自动圆桌 A2 12 条。
- 真 App 截图见 [问号无来源](x24-assets/01-全部AI-GPT私聊-问号无来源.png)、[事实题的来源入口](x24-assets/02-全部AI-GPT私聊-来源收起.png)、[展开后只列标题](x24-assets/03-全部AI-GPT私聊-来源只显示标题.png)、[主群完整长文](x24-assets/04-项目主群-长文和收起的思考.png)、[成员私聊链接](x24-assets/05-项目成员私聊-Markdown链接.png)、[圆桌实时思考](x24-assets/06-圆桌-实时思考.png)、[DeepSeek 完整发言](x24-assets/07a-圆桌-DeepSeek全文和收起的思考.png)、[Kimi 完整发言](x24-assets/07-圆桌-长文和收起的思考.png)、[独立 App 完整长文](x24-assets/08-独立聊天App-长文和收起的思考.png)和[独立 App 来源](x24-assets/09-独立聊天App-事实来源.png)。
- 复跑专项与集成可用 `cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE node test/x24-chat-display.js && env -u ELECTRON_RUN_AS_NODE npm run test:integration`。

## 遗留

按本次用户指令，全程未调用 Git。全量 `npm test` 的旧用例会启动 Git 操作临时仓库，因此本轮未跑，尚无 1038 条全量单测结果。未重打包。
