'use strict';
// X12 项目经理挑人进群宿主截图脚本：截取计划卡内阵容段（可换人/移除）与私聊干净控件。
// 宿主运行：cd ~/Desktop/my-agent && npx electron scripts/capture-x12.js
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const OUT_DIR = path.join(__dirname, '..', 'docs', 'screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'index.html'));
  await new Promise((r) => setTimeout(r, 1400));

  await win.webContents.executeJavaScript(`
    if (window.V32Shell) window.V32Shell.enterLeaderDm();
  `);
  await new Promise((r) => setTimeout(r, 400));
  const imgDm = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x12-leader-dm-clean.png'), imgDm.toPNG());

  console.log('Saved X12 screenshots to docs/screenshots/x12-*.png');
  app.quit();
});
