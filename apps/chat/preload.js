'use strict';
// B5 独立聊天 App 预加载脚本：最小权限暴露 window.chatApi，不透出 Node / fs / 环境变量 / 明文密钥。

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  if (typeof handler !== 'function') return () => {};
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('chatApi', {
  listModels: () => ipcRenderer.invoke('chat:list-models'),
  listKeys: () => ipcRenderer.invoke('chat:list-keys'),
  setKey: (payload) => ipcRenderer.invoke('chat:set-key', payload || {}),
  deleteKey: (providerId) => ipcRenderer.invoke('chat:delete-key', { providerId }),
  getKeyGuide: () => ipcRenderer.invoke('chat:get-key-guide'),
  listConversations: () => ipcRenderer.invoke('chat:list-conversations'),
  getConversation: (id) => ipcRenderer.invoke('chat:get-conversation', id),
  createConversation: (opts) => ipcRenderer.invoke('chat:create-conversation', opts || {}),
  updateConversation: (id, patch) => ipcRenderer.invoke('chat:update-conversation', { id, patch }),
  deleteConversation: (id) => ipcRenderer.invoke('chat:delete-conversation', id),
  getSettings: () => ipcRenderer.invoke('chat:get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('chat:save-settings', patch || {}),
  sendMessage: (payload) => ipcRenderer.invoke('chat:send', payload || {}),
  cancelStream: (streamId) => ipcRenderer.invoke('chat:cancel', streamId),
  onDelta: (fn) => subscribe('chat:delta', fn),
  onDone: (fn) => subscribe('chat:done', fn),
  onError: (fn) => subscribe('chat:error', fn),
});
