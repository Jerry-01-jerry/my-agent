# X10 交付说明：真机界面小修（#24 / #25 / #29 / #30 / #31 / #32 / #35 / #36 / #37）

## 宿主验证与截图命令（复制直接运行）

```bash
cd ~/Desktop/my-agent && node test/x10-ui-polish.js && npx electron scripts/capture-x10.js
```

## 起因

老板在 X8 真机体验中集中反馈了 9 项界面与交互体验问题（`docs/bugs-boss.md` #24、#25、#29 取代 #26、#30、#31、#32、#35、#36、#37）：用户消息像灰条看不出是自己发的、成员回复头像被压缩变形、回复套在带边框卡片里并乱折叠、给非视觉模型发图无提醒且模型回「没收到」、纯发图被注入假文字、全界面 AI 说明小字过多、联网按钮不亮且未传主进程、收起悬停面板有白边与常驻滚动条、「新对话」点不动。

## 改了什么

- **#24 用户气泡 + 老板头像（`ui/shell.css`、`index.html`、`apps/chat/`）**：老板消息改为靠右圆角气泡（`width: fit-content; max-width: 70%`）搭配右侧 `CH` 正圆头像，主群、私聊、独立聊天 App 同步一致。
- **#25 成员头像固定正圆（`ui/shell.css`、`apps/chat/styles.css`）**：聊天区成员头像固定 `28px × 28px`、`flex-shrink: 0` 正圆居中，不再被 flex 压扁变形。
- **#29 ChatGPT 风格无卡片排版（`ui/shell.css`、`ui/shell.js`、`apps/chat/`）**：成员回复去掉卡片背景与边框直接铺在背景上，居中阅读列宽 740px；升级 `formatMessageBody` 支持标题、列表、粗体、行内代码、代码块带复制按钮、Markdown 表格；默认取消回复折叠（仅圆桌显式 `forceFold: true` 时折）；回复下方悬停出现「复制 / 重试」操作栏。
- **#30 非视觉模型发图提示（`ui/shell.js`、`main.js`）**：给 DeepSeek 等不支持看图的成员发图前，在输入框上方提示「DeepSeek 看不了图，可以发给 Kimi/豆包/GPT」；确实发送时在发往模型的载荷里附上 X4 系统说明，让模型如实说明无法看图而不是回复「没收到」。
- **#31 纯发图不塞假字（`ui/shell.js`、`index.html`、`main.js`）**：删掉前端自动往输入框填「请看我附的 N 张图片。」的逻辑，允许空文本带图发送；用户气泡只显示老板自己打的字（纯图时仅显示缩略图），占位说明仅放进发往模型的载荷。
- **#32 全 App 去 AI 小字 + 自然口径（`docs/x10-copy.md`、`ui/shell.js`、`index.html`、`apps/chat/`、`skills/leader/SKILL.md`）**：脚本扫描生成 `docs/x10-copy.md`（保留比例 ≤ 50%）；输入框占位统一为「说点什么」；按钮悬停缩短为 2–4 字；去掉侧栏成员角色标签与项目行重复花费；`skills/leader/SKILL.md` 新增讨论/闲聊自然说话规则，不自报模式或状态。
- **#35 联网开关接通（`ui/shell.css`、`ui/shell.js`、`index.html`、`main.js`）**：开启状态变为清晰蓝色胶囊高亮；发送单聊请求时透传 `webSearch` 字段；删除 `main.js` 中 P1-5 项目群禁用联网的强制改写，开启即走 `web` 模式。
- **#36 收起悬停面板去白线（`ui/shell.css`、`ui/shell.js`）**：去掉 `body.folded .v32-side` 外圈亮边、隐藏常驻滚动条、隐藏多余分隔横线；文件夹图标提示仅在收起未展开时显示「项目」，展开后隐藏。
- **#37 真·新对话（`ui/shell.js`）**：点击「新对话」或按 `⌘N` 时将当前闲聊归档进本机历史列表（`ma.casual.history.v1`），清空右侧回欢迎页并聚焦输入框，左栏可随时点回历史对话。

## 验证结果

- `node --check main.js ui/shell.js apps/chat/renderer.js test/x10-ui-polish.js scripts/capture-x10.js`：全部通过。
- `node test/x10-ui-polish.js`：`9 passed, 0 failed`。
