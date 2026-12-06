## 起因

12 月 6 日 15:15，老板开启台前调度后点击黄色按钮。HUD 已显示，但出现在顶部且鼠标拖不动。旧 HUD 显示时先打开整个窗口的点击穿透，能否交还鼠标按下事件依赖转发后的渲染事件。旧拖动处理也只记录是否移动，松手才换停靠边，拖动时没有移动原生窗口。展开面板的项目标题还被排除在拖动范围之外。

真机的 `~/.my-agent/ui-settings.json` 当前保存 `hudDock: "top"`。12 月 6 日 15:14:36，真机日志里该进程第一次创建 HUD 就使用顶部坐标 `x=425, y=37, 620×540`。现存设置文件的 inode 创建于 15:14:39，设置以原子替换方式重写，文件时间无法说明哪一次首次写入 `top`。能写此设置的入口有设置页、`hud:setDock` 命令和旧拖动吸边；旧日志没有来源字段，历史写入者无法确认。现存 X19/X20/X21 HUD 回归和 C2 的停靠测试均使用独立临时设置目录。此次核对了真实设置文件的时间，执行回归后仍为 15:14:39。产品沿用已保存的停靠边，新配置从右边开始。

## 改了什么

- `ui/hud/index.js`、`ui/hud/preload.js`。主进程根据原生鼠标坐标和 HUD、通知的实际位置控制点击穿透。非激活面板接受第一次鼠标按下，按住时锁住输入。拖动中移动原生窗口，松手后按鼠标所在显示器工作区内的左、上、右三条边算最近边并保存，取消时回原位置。
- `ui/hud/hud.js`。原生进入提示触发 180 毫秒展开，离开 260 毫秒收起。收起和展开状态都能捕获鼠标拖动，点项目标题依然打开项目，卡片按钮照常响应。发布实际命中区域，使透明空白处可点击后面的窗口。
- `main.js`。测试模式若仍使用 Electron 默认配置路径，启动时切到临时目录。停靠改动区分 `settings`、`command` 和 `drag` 三个来源，吸边沿用现有设置存储。
- `test/c2-hud-settings.js`、`test/x13-hud-v5.js`、`test/x19-order-outro-hud.js`。扩大最近边坐标覆盖，包含负坐标显示器、靠近顶边但更靠左的点。原 X19 HUD 阶段现在验证两个状态下窗口都在松手前移动、吸边和实际落盘，核对悬停与停靠事件。专项明确断言设置文件在临时 `userData` 内。

## 验证

- `npm test` 为 **1038 passed / 0 failed**，随后执行 `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 为 **47 passed / 0 failed / 7 skipped**。两条命令退出码均为 0，7 项为套件原有的真实服务用例跳过。
- `node test/x13-hud-v5.js` 为 4 passed / 0 failed，`node test/c2-hud-settings.js` 为 2 passed / 0 failed。
- 隔离 Electron HUD 阶段为 3 passed / 0 failed。台前调度开启时，黄色按钮触发主窗停放，HUD 悬停进入后约 182 毫秒展开。展开时从右边拖到左边，收起时从左边拖到顶边。两次都验证松手前窗口移动、松手后设置落盘。恢复主窗口后 HUD 收起。此项为自动化回归，真机鼠标验收由老板执行。

## 真机复验

1. 退出旧版，终端运行 `cd ~/Desktop/my-agent && npm start`。保持台前调度开启，点主窗口左上角黄色按钮。已保存顶部停靠时，从屏幕顶部中间找细条。
2. 鼠标移到细条，停约 0.18 秒应展开。从展开面板按住一个项目标题，拖到右侧再松手。移开鼠标，收起后再按住细条拖到左侧。两次都应跟手，松手时吸到最近边。
3. 恢复主窗口，退出并重开 App，再点黄色按钮。HUD 应在最后保存的边。也可关闭台前调度重复验证。
4. 任一步异常时，执行 `tail -n 40 "$HOME/Library/Application Support/my-agent/hud-window.log"`。关注 `hud.drag-start`、`hud.drag-snap`、`hud.dock-changed`、`hud.hover-enter`、`hud.hover-expanded`、`hud.hover-leave` 和 `hud.hover-collapsed`。`hud.dock-changed` 带来源，日志随 `userData` 保存。
