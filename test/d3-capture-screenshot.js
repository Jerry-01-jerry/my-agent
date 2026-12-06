'use strict';
// D3 宿主真机截图脚本（在宿主终端运行：npx electron test/d3-capture-screenshot.js）
// 使用全新临时目录（清掉引导已看标记），绝不读写用户真实 ~/.my-agent/

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'docs', 'd3-assets');

if (!process.versions || !process.versions.electron) {
  console.error('请用 Electron 运行：cd ~/Desktop/my-agent && npx electron test/d3-capture-screenshot.js');
  process.exit(1);
}

const { app, BrowserWindow } = require('electron');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd3-fresh-onboard-'));
const freshStatePath = path.join(tmpDir, 'ui-onboarding.json');
process.env.MY_AGENT_ONBOARDING_STATE_PATH = freshStatePath;
app.setPath('userData', path.join(tmpDir, 'user-data'));

async function captureScene(win, sceneIdx, fileName) {
  const info = await win.webContents.executeJavaScript(`
    (function () {
      const btn = document.querySelector('#howto-list .howto-item[data-scene="${sceneIdx}"]');
      if (btn) btn.click();
      return {
        step: document.querySelector('.step.on')?.dataset?.step,
        title: document.querySelector('.step.on h1')?.textContent?.trim(),
        channel: document.getElementById('howto-channel')?.textContent?.trim(),
        activeScene: document.querySelector('#howto-demo .howto-scene.on')?.dataset?.scene,
      };
    })();
  `);
  await new Promise((r) => setTimeout(r, 2400));
  const img = await win.webContents.capturePage();
  const outPath = path.join(OUT_DIR, fileName);
  fs.writeFileSync(outPath, img.toPNG());
  console.log(`CAPTURED ${fileName}:`, JSON.stringify(info), img.getSize());
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const onboarding = require(path.join(ROOT, 'ui', 'onboarding'));
  const shouldShow = onboarding.shouldShowOnboarding({ statePath: freshStatePath });
  if (!shouldShow) {
    throw new Error('全新临时目录下 shouldShowOnboarding 应为 true');
  }
  console.log('FRESH_INSTALL_VERIFIED: shouldShowOnboarding =', shouldShow);

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: onboarding.getOnboardingPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  await win.loadFile(onboarding.getOnboardingHtmlPath(), {
    query: { step: '4', skipIntro: '1' },
  });
  await new Promise((r) => setTimeout(r, 700));

  await captureScene(win, 0, 'd3-howto-scene0-group.png');
  await captureScene(win, 1, 'd3-howto-scene1-dm.png');
  await captureScene(win, 2, 'd3-howto-scene2-mention.png');

  win.destroy();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  app.quit();
}).catch((err) => {
  console.error(err);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  app.exit(1);
});
