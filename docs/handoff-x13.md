# X13 交付说明：HUD 照定稿重做（hud-v5）

## 宿主验证、截图与 X13 后统一重打包命令（复制直接运行）

```bash
cd ~/Desktop/my-agent && node test/x13-hud-v5.js && npx electron scripts/capture-x13.js
```

X9–X13 全部通过后统一重打包（主应用 dmg + 聊天 App dmg + CLI tgz）：

```bash
cd ~/Desktop/my-agent && npm run dist && npm run dist:chat && npm pack
```

## 起因

旧 HUD 顶部仍保留「左/上/右」切换按钮、项目用单字字母头像、且未与主窗口最小化/恢复自动联动。按 `docs/ui-mockups/hud.html`（hud-v5）定稿重做。

## 改了什么

- **最小化自动出 / 恢复自动收（`main.js`）**：监听主窗口 `minimize` 自动显示 HUD，监听 `restore` / `show` 自动隐藏 HUD；启动主窗口正常展开时不再强制弹出 HUD。
- **删掉「左/上/右」按钮，改直接拖动吸边（`ui/hud/hud.js`、`ui/hud/index.js`）**：移除 `.panel-bar` 中的 `左 / 上 / 右` 切换按钮；收起态和展开态按住非按钮区拖动即可按松手位置自动吸到左/上/右最近边缘并记住停靠边；顶边展开宽度保证 `>=` 小条宽度。
- **0.18s 悬停展开与文件夹图标（`ui/hud/hud.js`）**：悬停延迟对齐定稿 `180ms`（移出 `260ms`）；项目图标统一替换为线性文件夹 SVG（`FOLDER_SVG`）并保留待批准角标；超过 3 个项目时自动折叠空闲项目（小条只留图标、展开只留一行）；支持直接点「批准」、真实派活纸飞机动画、点项目名恢复主窗口并切到该项目主群。

## 验证结果

- `node --check main.js ui/hud/hud.js ui/hud/index.js test/x13-hud-v5.js scripts/capture-x13.js`：全部通过。
- `node test/x13-hud-v5.js`：`4 passed, 0 failed`。
