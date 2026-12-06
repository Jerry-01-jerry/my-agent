'use strict';
// C3：引导页统一入口
// 线 C 在 main.js 中只需加一行即可接入：
//   const onboarding = require('./ui/onboarding');
//   onboarding.register(ipcMain, { onComplete: (state) => { ... } });

const path = require('path');
const {
  INTRO_DURATION_MS,
  ONBOARDING_CHANNELS,
  DEFAULT_ONBOARDING_STATE,
  getDefaultOnboardingStatePath,
  createOnboardingStore,
  createOnboardingHandlers,
  registerOnboardingIpc,
} = require('./state');

function getOnboardingHtmlPath() {
  return path.join(__dirname, 'index.html');
}

function getOnboardingPreloadPath() {
  return path.join(__dirname, 'preload.js');
}

function getAppIconPath(format = 'png') {
  const iconsDir = path.join(__dirname, '..', '..', 'build', 'icons');
  if (format === 'icns') return path.join(iconsDir, 'icon.icns');
  if (format === 'ico') return path.join(iconsDir, 'icon.ico');
  if (format === 'svg') return path.join(iconsDir, 'icon.svg');
  return path.join(iconsDir, 'icon.png');
}

function openOnboardingWindow(opts = {}) {
  const { BrowserWindow } = opts.electron || require('electron');
  const win = new BrowserWindow({
    width: opts.width || 1180,
    height: opts.height || 760,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#000000',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    icon: getAppIconPath('png'),
    show: false,
    webPreferences: {
      preload: getOnboardingPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('ready-to-show', () => win.show());
  win.loadFile(getOnboardingHtmlPath(), opts.query ? { query: opts.query } : undefined);
  return win;
}

function shouldShowOnboarding(opts = {}) {
  const store = opts.store || createOnboardingStore(opts);
  return store.shouldShow(opts);
}

module.exports = {
  INTRO_DURATION_MS,
  ONBOARDING_CHANNELS,
  DEFAULT_ONBOARDING_STATE,
  getDefaultOnboardingStatePath,
  getOnboardingHtmlPath,
  getOnboardingPreloadPath,
  getAppIconPath,
  createOnboardingStore,
  createOnboardingHandlers,
  shouldShowOnboarding,
  openOnboardingWindow,
  register: registerOnboardingIpc,
};
