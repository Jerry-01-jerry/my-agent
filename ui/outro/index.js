'use strict';
// C3：交付结尾动画 v3 统一入口
// 线 C 在 main.js 中只需加一行即可接入：
//   const outro = require('./ui/outro');
//   outro.register(ipcMain);
// 整轮交付且测试+复核都过时调用：
//   outro.maybeOpenOutroWindow(delivery, { parent: mainWindow });

const path = require('path');
const {
  OUTRO_CHANNELS,
  getDefaultOutroStatePath,
  evaluateOutroEligibility,
  createOutroGate,
  createOutroHandlers,
  registerOutroIpc,
} = require('./gate');

function getOutroHtmlPath() {
  return path.join(__dirname, 'index.html');
}

function getOutroPreloadPath() {
  return path.join(__dirname, 'preload.js');
}

function openOutroWindow(delivery = {}, opts = {}) {
  const { BrowserWindow } = opts.electron || require('electron');
  const win = new BrowserWindow({
    width: opts.width || 1240,
    height: opts.height || 780,
    minWidth: 960,
    minHeight: 620,
    parent: opts.parent || undefined,
    modal: Boolean(opts.modal),
    backgroundColor: '#000000',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    show: false,
    webPreferences: {
      preload: getOutroPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('ready-to-show', () => win.show());
  const query = {};
  if (delivery.kind === 'files' || delivery.kind === 'page') query.kind = delivery.kind;
  win.loadFile(getOutroHtmlPath(), Object.keys(query).length ? { query } : undefined);
  win.webContents.once('did-finish-load', () => {
    try { win.webContents.send('outro:payload', delivery); } catch (_) {}
  });
  return win;
}

/**
 * 带门控判断的便捷打开方法：只有满足整轮交付+测试过+复核过+本版本未播+未关闭才拉起窗口
 */
function maybeOpenOutroWindow(delivery = {}, opts = {}) {
  const gate = opts.gate || createOutroGate(opts);
  const verdict = gate.shouldPlay(delivery);
  if (!verdict.shouldPlay) {
    return { opened: false, ...verdict, window: null };
  }
  const win = openOutroWindow({ ...delivery, appVersion: verdict.appVersion }, opts);
  return { opened: true, ...verdict, window: win };
}

module.exports = {
  OUTRO_CHANNELS,
  getDefaultOutroStatePath,
  getOutroHtmlPath,
  getOutroPreloadPath,
  evaluateOutroEligibility,
  createOutroGate,
  createOutroHandlers,
  openOutroWindow,
  maybeOpenOutroWindow,
  register: registerOutroIpc,
};
