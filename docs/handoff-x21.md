## 起因

老板在 12 月 6 日 14:42 发现，开启 macOS 台前调度时，打包版点击左上角黄色按钮后没有 HUD。X19 的专项脚本曾人工触发 `minimize` 事件，漏掉了 #71 的系统行为。

先加入日志，在 macOS 27.3、Electron 45.3.2 上复现。关闭台前调度时，`NSWindow` 正常最小化，Electron 收到 `minimize`。开启台前调度时，WindowServer 把主窗口缩进左侧缩略区，Electron 只收到 `blur`，`isMinimized()` 仍是 `false`，主窗口的渲染页也仍报告 `visible`。修复前只监听 `minimize`，所以 HUD 连窗口都没创建。旧 HUD 的工作区设置还会通过 Electron 调用 `DockHide()`，影响从 Dock 恢复主窗口。 [Electron 45.3.2 原生窗口源码](https://raw.githubusercontent.com/electron/electron/v45.3.2/shell/browser/native_window_mac.mm)

## 改了什么

- `main.js` 记录明确的最小化操作并调用系统最小化。普通最小化通过原生 `minimize` 显示 HUD。台前调度只发 `blur` 时，用这次最小化请求和真实失焦显示 HUD。平常切换窗口的 `blur` 没有这次请求。窗口恢复或重新获得焦点后收起 HUD，从 Dock 重新创建主窗口时也绑定同一套生命周期。
- `preload.js`、`ui/shell.js`、`ui/shell.css` 让 macOS 左上角三个按钮走主窗口专用 IPC，保持原位置和大小。黄色按钮和 `⌘M` 走同一条最小化链路，红色关闭窗口，绿色切换全屏，按住 Option 点绿色切换缩放。
- `ui/hud/index.js` 在 macOS 使用非激活的原生面板，保留 Dock 图标。HUD 根据主窗口所在显示器的工作区定位。主窗口事件和 HUD 创建、显示请求、显示结果、加载、隐藏都写入同一份日志。
- `test/x19-order-outro-hud.js` 向真实 App 渲染器的黄色按钮发送鼠标输入，核对原生窗口状态和日志。保留悬停展开、拖到顶部和恢复收起的检查。`test/x13-hud-v5.js` 同步了最小化监听归属的断言。

## 验证

| 台前调度 | 主窗口 | HUD |
| --- | --- | --- |
| 开 | 黄色按钮后出现 `main.blur`、`main.stage-manager-parked`，`isMinimized` 为 `false` | WindowServer 在右侧列出置顶 HUD 窗口，渲染出 52 px 细条。主窗口重新获得焦点后 HUD 收起。 |
| 关 | 黄色按钮后出现原生 `main.minimize`，`isMinimized` 为 `true` | WindowServer 在右侧列出同一位置的 HUD。原生 `main.restore` 后收起，Dock 一直可见。 |

两种状态下，HUD 日志均记录 `hud.after-show` 的 `isVisible: true`、显示器 ID 1 和窗口边界 `x: 1098, y: 187, width: 370, height: 560`。坐标为测试机器的 Electron 逻辑像素。隔离的本机验证使用应用按钮和原生窗口，不耗模型额度，结束后恢复了原来的台前调度设置。

- X19 真 Electron 的 HUD 阶段，台前调度开启及关闭各 **3 passed, 0 failed**。
- `node test/x13-hud-v5.js` **4 passed, 0 failed**，`node test/c2-hud-settings.js` **2 passed, 0 failed**。
- `npm test` 尚未运行。`test/project.js` 会在测试子进程执行 Git，需要明确确认本次禁令是否允许任务板所列的临时仓库用例。`npm run test:integration` 的启动请求被自动审批拒绝，理由是项目用例可能派生 Git 命令。两项全量结果仍待补验。

## 真机复验

1. 退出旧版，终端执行 `cd ~/Desktop/my-agent && npm start`。
2. 在控制中心开启台前调度。点主窗口左上角黄色按钮，检查该显示器的右侧细条，已保存左侧或顶部停靠位置时看相应屏幕边缘。悬停应展开，点 Dock 或台前调度缩略图恢复主窗口后，细条应收起。
3. 关闭台前调度，重复点黄色按钮、悬停、从 Dock 恢复。两次都应出现并收起 HUD。
4. 最新记录可用 `tail -n 30 "$HOME/Library/Application Support/my-agent/hud-window.log"` 查看。日志在 Electron 的 `userData` 内，超过 256 KiB 时轮转为 `hud-window.log.1`。开启台前调度时通常看到 `main.stage-manager-parked`，关闭时看到 `main.minimize`，两次都应看到 `hud.created` 或已创建窗口的 `hud.show-requested`，随后是 `hud.after-show` 和 `hud.hide`。
