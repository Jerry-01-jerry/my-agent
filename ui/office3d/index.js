'use strict';

/**
 * ui/office3d 统一入口（C5）
 *
 * 线 C 在 main.js 只需一行接入：
 *   const office3d = require('./ui/office3d');
 *   const office3dRuntime = office3d.register(ipcMain, { getTargets: () => [officeWin?.webContents].filter(Boolean) });
 * 收到真实成员事件或 A2 圆桌事件时直接调用：
 *   office3dRuntime.store.applyMemberEvent({ memberId: 'gemini', status: 'writing', taskText: '正在写 R10-F' });
 *   office3dRuntime.store.applyRoundtableEvent({ type: 'roundtable:start', topic: '架构评审', participants: ['leader', 'gemini', 'claude'] });
 */

const path = require('path');
const stateMod = require('./state');

function getOffice3dHtmlPath() {
  return path.join(__dirname, 'index.html');
}

function getOffice3dPreloadPath() {
  return path.join(__dirname, 'preload.js');
}

/**
 * 打开（或聚焦）3D 办公室窗口。
 * 若用户在设置中关闭了 3D 办公室（enabled === false），除非传入 force: true，否则不弹窗并返回 { ok: false, disabled: true }。
 */
function openOffice3dWindow(BrowserWindow, options = {}) {
  if (!BrowserWindow) {
    throw new Error('openOffice3dWindow requires Electron BrowserWindow constructor');
  }
  const store = options.store;
  if (store && !store.isEnabled() && !options.force) {
    return { ok: false, disabled: true, window: null };
  }

  const win = new BrowserWindow({
    width: options.width || 1280,
    height: options.height || 800,
    minWidth: 960,
    minHeight: 620,
    title: options.title || 'my-agent · 3D 办公室',
    backgroundColor: '#f6f6f7',
    show: options.show !== false,
    webPreferences: {
      preload: getOffice3dPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(getOffice3dHtmlPath());
  return { ok: true, disabled: false, window: win };
}

module.exports = {
  ...stateMod,
  getOffice3dHtmlPath,
  getOffice3dPreloadPath,
  openOffice3dWindow,
};
