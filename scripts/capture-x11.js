'use strict';
// X11 圆桌会话页宿主截图脚本：截取空态页与四阶段气泡页。
// 宿主运行：cd ~/Desktop/my-agent && npx electron scripts/capture-x11.js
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
    if (window.V32Shell) window.V32Shell.enterRoundtableView();
  `);
  await new Promise((r) => setTimeout(r, 400));
  const imgEmpty = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x11-roundtable-empty.png'), imgEmpty.toPNG());

  await win.webContents.executeJavaScript(`
    if (window.V32Shell && window.V32Shell.handleRoundtableEvent) {
      const id = 'rt_demo_1';
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:start', roundtableId: id, topic: '模块按业务拆还是按技术层拆', participants: ['deepseek', 'kimi', 'doubao'] });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:phase', roundtableId: id, phase: 'blind_draft' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:speak', roundtableId: id, speakerId: 'kimi', summary: '建议按业务域拆分，每个域独立维护状态和接口，改动范围更可控。' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:speak', roundtableId: id, speakerId: 'doubao', summary: '如果共享基础设施多，按层拆更利于统一复用。' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:phase', roundtableId: id, phase: 'cross_critique' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:speak', roundtableId: id, speakerId: 'kimi', summary: '按层拆会让一次小改动跨 4 个目录，合并冲突率更高。' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:phase', roundtableId: id, phase: 'leader_decide' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:speak', roundtableId: id, speakerId: 'deepseek', summary: '拍板：采用按业务域拆分，公共校验抽一层轻量 utils。' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:phase', roundtableId: id, phase: 'reproduce' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:speak', roundtableId: id, speakerId: 'doubao', summary: '独立复现通过：按业务域拆分满足并行交付与低冲突目标。' });
      window.V32Shell.handleRoundtableEvent({ type: 'roundtable:end', roundtableId: id, status: 'verified' });
    }
  `);
  await new Promise((r) => setTimeout(r, 400));
  const imgLive = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x11-roundtable-live.png'), imgLive.toPNG());

  console.log('Saved X11 screenshots to docs/screenshots/x11-*.png');
  app.quit();
});
