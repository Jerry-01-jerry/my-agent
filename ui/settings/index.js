'use strict';
// 设置页窗口入口（C2）
const path = require('path');
const {
  DEFAULT_SETTINGS,
  LOCKED_EXCLUDED_PATTERNS,
  CHANNELS,
  sanitizeSettings,
  createSettingsStore,
  registerSettingsIpc,
} = require('./state');

function getSettingsHtmlPath() {
  return path.join(__dirname, 'index.html');
}

function getSettingsPreloadPath() {
  return path.join(__dirname, 'preload.js');
}

function openSettingsWindow({ BrowserWindow, parent = null, section = '' } = {}) {
  if (!BrowserWindow) return null;
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 760,
    minHeight: 540,
    title: '设置 · my-agent',
    backgroundColor: '#0b0b0c',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {}),
    ...(parent && !parent.isDestroyed() ? { parent } : {}),
    webPreferences: {
      preload: getSettingsPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const hash = section ? '#' + String(section).replace(/[^a-z0-9_-]/gi, '') : '';
  win.loadFile(getSettingsHtmlPath(), hash ? { hash } : undefined);
  return win;
}

module.exports = {
  DEFAULT_SETTINGS,
  LOCKED_EXCLUDED_PATTERNS,
  CHANNELS,
  sanitizeSettings,
  createSettingsStore,
  register: registerSettingsIpc,
  openSettingsWindow,
  getSettingsHtmlPath,
  getSettingsPreloadPath,
};
