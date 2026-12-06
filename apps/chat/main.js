'use strict';
// B5 独立聊天 App Electron 主进程入口：只使用 providers/，提供多家模型切换、流式回答与本机历史持久化。
// 启动方式：npx electron apps/chat  或  npx electron apps/chat/main.js

const path = require('node:path');
const { createChatService } = require('./service');
const { getDefaultDataDir } = require('./store');

function registerChatIpc(ipcMain, service) {
  ipcMain.handle('chat:list-models', () => service.listModels());
  ipcMain.handle('chat:list-keys', () => service.listKeys());
  ipcMain.handle('chat:set-key', (_ev, payload) => service.setKey(payload || {}));
  ipcMain.handle('chat:delete-key', (_ev, payload) => {
    const providerId = typeof payload === 'string' ? payload : (payload && payload.providerId);
    return service.deleteKey(providerId);
  });
  ipcMain.handle('chat:get-key-guide', () => service.getKeyGuide());
  ipcMain.handle('chat:list-conversations', () => service.listConversations());
  ipcMain.handle('chat:get-conversation', (_ev, id) => service.getConversation(id));
  ipcMain.handle('chat:create-conversation', (_ev, opts) => service.createConversation(opts || {}));
  ipcMain.handle('chat:update-conversation', (_ev, { id, patch } = {}) => service.updateConversation(id, patch || {}));
  ipcMain.handle('chat:delete-conversation', (_ev, id) => service.deleteConversation(id));
  ipcMain.handle('chat:get-settings', () => service.getSettings());
  ipcMain.handle('chat:save-settings', (_ev, patch) => service.saveSettings(patch || {}));
  ipcMain.handle('chat:cancel', (_ev, streamId) => service.cancelStream(streamId));

  ipcMain.handle('chat:send', async (event, payload = {}) => {
    const sender = event && event.sender;
    const streamId = typeof payload.streamId === 'string' && payload.streamId.trim()
      ? payload.streamId.trim()
      : `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    const res = await service.sendMessage({
      conversationId: payload.conversationId || null,
      content: payload.content,
      providerId: payload.providerId || null,
      model: payload.model || null,
      retryId: payload.retryId || null,
      streamId,
      onDelta: (delta, meta) => {
        if (sender && typeof sender.isDestroyed === 'function' && !sender.isDestroyed()) {
          sender.send('chat:delta', {
            streamId: meta.streamId,
            conversationId: meta.conversationId,
            delta,
            reasoning: meta.reasoning,
          });
        }
      },
    });

    if (sender && typeof sender.isDestroyed === 'function' && !sender.isDestroyed()) {
      sender.send(res.ok ? 'chat:done' : 'chat:error', {
        streamId,
        conversationId: res.conversationId || payload.conversationId || null,
        ok: Boolean(res.ok),
        cancelled: Boolean(res.cancelled),
        error: res.error || null,
        detail: res.detail || '',
        observedModel: res.observedModel || null,
        usage: res.usage || null,
      });
    }

    return res;
  });
}

function createWindow(BrowserWindow, nativeTheme) {
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#212121' : '#ffffff',
    title: 'my-agent 聊天',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) require('electron').shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!String(url || '').startsWith('file://')) {
      e.preventDefault();
    }
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  return win;
}

function bootElectronApp() {
  const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
  app.setName('my-agent 聊天');

  let service = null;
  let mainWindow = null;

  app.whenReady().then(() => {
    const dataDir = path.join(app.getPath('userData') || getDefaultDataDir(), 'chat-history');
    service = createChatService({ dataDir });
    registerChatIpc(ipcMain, service);
    mainWindow = createWindow(BrowserWindow, nativeTheme);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow(BrowserWindow, nativeTheme);
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  return { getWindow: () => mainWindow, getService: () => service };
}

if (require.main === module) {
  bootElectronApp();
}

module.exports = {
  registerChatIpc,
  createWindow,
  bootElectronApp,
};
