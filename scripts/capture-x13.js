'use strict';
// X13 HUD 照定稿重做宿主截图脚本：截取右侧收起细条与悬停展开面板（文件夹图标、>3 折叠、进度条、直接批准卡）。
// 宿主运行：cd ~/Desktop/my-agent && npx electron scripts/capture-x13.js
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const OUT_DIR = path.join(__dirname, '..', 'docs', 'screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 400,
    height: 540,
    frame: false,
    transparent: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'ui', 'hud', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'ui', 'hud', 'index.html'));
  await new Promise((r) => setTimeout(r, 800));

  const imgStrip = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x13-hud-strip.png'), imgStrip.toPNG());

  await win.webContents.executeJavaScript(`
    document.getElementById('hud').classList.add('open');
  `);
  await new Promise((r) => setTimeout(r, 400));
  const imgPanel = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x13-hud-panel.png'), imgPanel.toPNG());

  console.log('Saved X13 screenshots to docs/screenshots/x13-*.png');
  app.quit();
});
