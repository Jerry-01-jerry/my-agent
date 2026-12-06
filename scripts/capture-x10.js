'use strict';
// X10 真机界面小修宿主截图脚本：截取主群 ChatGPT 风格消息流、联网高亮胶囊、收起悬停面板、新对话欢迎页。
// 宿主运行：cd ~/Desktop/my-agent && npx electron scripts/capture-x10.js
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
    (function () {
      const log = document.querySelector('#log .single-thread.active') || document.querySelector('#log');
      if (log) {
        log.innerHTML = '';
        const meRow = document.createElement('div');
        meRow.className = 'v32-me-row';
        const me = document.createElement('div');
        me.className = 'msg me';
        me.textContent = '帮我对比一下 DeepSeek 和 Kimi 的特点';
        const av = document.createElement('span');
        av.className = 'v32-me-avatar';
        av.textContent = 'CH';
        meRow.append(me, av);
        log.appendChild(meRow);

        const rep = document.createElement('div');
        rep.className = 'single-reply';
        const aAv = document.createElement('div');
        aAv.className = 'avatar-sm';
        aAv.style.background = '#4d6bfe';
        aAv.style.color = '#fff';
        aAv.textContent = 'D';
        const content = document.createElement('div');
        content.className = 'single-reply-content';
        const head = document.createElement('div');
        head.className = 'single-author';
        head.textContent = 'DeepSeek';
        const body = document.createElement('div');
        body.className = 'msg ai';
        content.append(head, body);
        if (window.V32Shell && window.V32Shell.formatMessageBody) {
          window.V32Shell.formatMessageBody(body, '### 快速对比\\n\\n| 模型 | 擅长 | 看图 |\\n| --- | --- | --- |\\n| **DeepSeek** | 推理与代码 | 否 |\\n| **Kimi** | 长文与图片 | 是 |\\n\\n\`\`\`js\\nconsole.log("ChatGPT style");\\n\`\`\`', { toggleHost: content });
        }
        rep.append(aAv, content);
        log.appendChild(rep);
      }
      const webBtn = document.querySelector('#v32-web-btn');
      if (webBtn && !webBtn.classList.contains('on')) webBtn.click();
    })();
  `);
  await new Promise((r) => setTimeout(r, 500));
  const img1 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x10-chatgpt-style.png'), img1.toPNG());

  await win.webContents.executeJavaScript(`
    if (window.V32Shell) {
      window.V32Shell.fold();
      window.V32Shell.setPeek(true, true);
    }
  `);
  await new Promise((r) => setTimeout(r, 500));
  const img2 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT_DIR, 'x10-folded-peek.png'), img2.toPNG());

  console.log('Saved X10 screenshots to docs/screenshots/x10-*.png');
  app.quit();
});
