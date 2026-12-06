// X9 宿主截图脚本：在隔离测试模式下打开主窗口，截取「项目经理切换弹层」与「设置页默认项目经理」两张图到 docs/x9-assets/。
// 用法（宿主机）：cd ~/Desktop/my-agent && npx electron scripts/capture-x9.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow } = require('electron');

const outDir = path.join(__dirname, '..', 'docs', 'x9-assets');
fs.mkdirSync(outDir, { recursive: true });

process.env.MY_AGENT_TEST_MODE = '1';
global.__TEST_MODE__ = true;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-x9-shot-'));
app.setPath('userData', tmpHome);

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function capture(win, filename) {
  const img = await win.webContents.capturePage();
  const fp = path.join(outDir, filename);
  fs.writeFileSync(fp, img.toPNG());
  console.log('saved:', fp);
}

app.whenReady().then(async () => {
  require('../main');
  await sleep(1800);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    console.error('未找到主窗口');
    app.exit(1);
    return;
  }
  win.setSize(1280, 820);
  await sleep(600);

  // 1) 打开主群项目经理切换弹层
  await win.webContents.executeJavaScript(`
    (async () => {
      const trigger = document.querySelector('[data-leader-picker-trigger="1"]') || document.getElementById('v32-more-btn');
      if (trigger && window.V32Shell && window.V32Shell.openLeaderPickerPopover) {
        window.V32Shell.openLeaderPickerPopover(trigger);
      }
    })();
  `);
  await sleep(500);
  await capture(win, 'leader-picker.png');

  // 2) 打开设置页并滚动到「默认项目经理」
  await win.webContents.executeJavaScript(`
    (async () => {
      if (window.V32Shell && window.V32Shell.openSettingsModal) {
        window.V32Shell.openSettingsModal('work');
      }
    })();
  `);
  await sleep(800);
  await capture(win, 'settings-default-leader.png');

  fs.rmSync(tmpHome, { recursive: true, force: true });
  app.exit(0);
});
