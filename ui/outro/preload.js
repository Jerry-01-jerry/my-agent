'use strict';
// C3：交付结尾动画 v3 最小权限预加载桥接脚本
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('outroApi', {
  getState: () => ipcRenderer.invoke('outro:get-state'),
  shouldPlay: (delivery) => ipcRenderer.invoke('outro:should-play', delivery),
  markPlayed: (meta) => ipcRenderer.invoke('outro:mark-played', meta),
  setEnabled: (enabled) => ipcRenderer.invoke('outro:set-enabled', { enabled: Boolean(enabled) }),
  close: (payload) => ipcRenderer.invoke('outro:close', payload),
  triggerAction: (action, payload) => ipcRenderer.invoke('outro:action', { action, payload }),
  onPayload: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('outro:payload', handler);
    return () => ipcRenderer.removeListener('outro:payload', handler);
  },
});
