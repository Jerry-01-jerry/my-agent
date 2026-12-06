## 起因

12 月 6 日 18:21，老板试用发现左栏透出桌面壁纸，界面配色和聊天字号影响阅读。#79 定案改用深浅中性色，要求主窗口、独立聊天 App 和附属界面使用统一配色。

## 改了什么

- `ui/theme.css` 集中定义深浅主题，包括主区、侧栏、输入框和用户气泡、选中行、分割线、正文与次要文字。深色主区为 `#212121`、侧栏为 `#181818`、输入框与气泡为 `#303030`。浅色对应 `#FFFFFF`、`#F9F9F9`、`#F4F4F4`。
- `main.js`、`index.html`、`ui/shell.js`、`ui/shell.css`。主窗口跟随系统外观，移除系统毛玻璃和折叠侧栏下方的镂空。主群、私聊和圆桌使用实色侧栏与主区，输入区改圆角胶囊。回归覆盖「主群深浅主题、正文、老板气泡、选中行及折叠侧栏」「项目成员私聊深浅主题」「圆桌深浅主题，两位成员都有正文」。
- `ui/chat-message.css`、`ui/interact.css`。共用正文 16px、行高 1.6，侧栏项目和成员为 14px，次要文字从 13px 起。键盘聚焦用中性灰。聊天输入区的聚焦提示沿外层圆角显示。沿用现有的消息阅读宽度。
- `apps/chat/index.html`、`apps/chat/styles.css`、`apps/chat/main.js`、`build/electron-builder-chat.yml`。独立聊天 App 引用同一主题，发送按钮为白底黑箭头。打包清单包含共享主题资源。回归覆盖「独立聊天 App 深浅主题、发送按钮与正文」。
- `ui/settings/`、`ui/hud/`、`ui/office3d/`、`ui/onboarding/`、`ui/outro/`。各页面加载同一主题。设置浮层和 HUD 可见面板采用实色，HUD 窗体边缘以外仍透明。3D 场景的画布让底色跟随主题，保留办公场景模型材质。回归覆盖「设置深浅主题，导航和弹层均为实色」「办公室、引导、交付卡和 HUD 加载两套共享颜色」。
- `test/x25-theme.js` 使用两个 App 的实际 Electron 入口、真实 IPC、临时用户目录和桩模型，检查颜色与字号的计算样式并截图。同步更新 `test/c1-shell.js`、`test/c9-interact.js`、`test/x10-ui-polish.js` 里被 #79 取代的旧视觉断言。C1 建项目测试补上现有的项目经理选择，并在临时设置里开启办公室，以保留原有入口断言。

## 验证

- 真窗口专项 **6 passed / 0 failed**。同时检查输入框、气泡、选中行、侧栏悬停展开和设置浮层。截图用量为桩模型生成的临时记账数据，实际模型花费为零。
- 集成 **47 passed / 0 failed / 7 skipped**。7 条需要真实服务的用例按默认配置跳过。
- C1 真窗口回归 **9 passed / 0 failed**。
- 纯 Node 相关专项 **27 passed / 0 failed**，覆盖独立聊天 App、公共交互样式、X10、X11、X12。

| 真 App 页面 | 深色 | 浅色 |
| --- | --- | --- |
| 项目主群 | [截图](x25-assets/dark-01-项目主群.png) | [截图](x25-assets/light-01-项目主群.png) |
| 项目成员私聊 | [截图](x25-assets/dark-02-项目成员私聊.png) | [截图](x25-assets/light-02-项目成员私聊.png) |
| 圆桌 | [截图](x25-assets/dark-03-圆桌.png) | [截图](x25-assets/light-03-圆桌.png) |
| 设置 | [截图](x25-assets/dark-04-设置.png) | [截图](x25-assets/light-04-设置.png) |
| 独立聊天 App | [截图](x25-assets/dark-05-独立聊天App.png) | [截图](x25-assets/light-05-独立聊天App.png) |
| 3D 办公室 | [截图](x25-assets/dark-06-办公室.png) | [截图](x25-assets/light-06-办公室.png) |

复跑专项和集成可用 `cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE node test/x25-theme.js && env -u ELECTRON_RUN_AS_NODE npm run test:integration`。

## 遗留

全量 `npm test` 含调用 Git 的旧用例。依照本次用户指令，未执行这套全量单测，因此缺少 ≥1038 条全量通过的证据。未重打包。与老板 Mac 上的 ChatGPT App 并排查看留给真机验收。
