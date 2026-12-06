# X11 交付说明：圆桌会话页（#27）

## 宿主验证与截图命令（复制直接运行）

```bash
cd ~/Desktop/my-agent && node test/x11-roundtable-view.js && npx electron scripts/capture-x11.js
```

## 起因

老板在 X8 真机上点击左栏「圆桌」只闪出一句提示，没有真正的右侧会话页（`docs/bugs-boss.md` #27）。需要像「办公室」一样在右侧打开独立的圆桌会话页，按时间展示每场圆桌的四阶段发言并支持老板在底部直接发起圆桌。

## 改了什么

- **右侧圆桌会话页（`ui/shell.js`、`ui/shell.css`）**：
  - 点击左栏 `#v32-ch-roundtable` 进入 `enterRoundtableView()`（`activeView = 'roundtable'`），左栏高亮选中，点主群或任意成员私聊即可切回。
  - 按时间列出当前项目每场圆桌：顶栏议题与状态徽章，内部按「盲提方案 → 交叉质疑 → 项目经理拍板 → 独立验证」四阶段展示各成员头像、名字与气泡正文（ChatGPT 风格无卡片居中 740px，超 6 行显式 `forceFold: true` 折叠）。
  - 还没开过圆桌时显示空态提示：「遇到拿不准的事，几家 AI 在这商量。」。
- **底部输入框接通 A2F + 实时流式事件（`ui/shell.js`）**：
  - 底部 `#v32-rt-input` 提交老板问题后自动走 A2F 用户要求开圆桌路径（`请召集圆桌讨论：…`，保留花费确认卡）。
  - 订阅 `window.api.onLeaderEvent` 实时消费 `roundtable:start` / `roundtable:phase` / `roundtable:speak` / `roundtable:end`，边开会边刷出四阶段气泡并持久化至本机。
- **缺陷状态（`docs/bugs-boss.md`）**：#27 已更新为 `已修（X11）`。

## 验证结果

- `node --check ui/shell.js test/x11-roundtable-view.js scripts/capture-x11.js`：全部通过。
- `node test/x11-roundtable-view.js`：`4 passed, 0 failed`。
