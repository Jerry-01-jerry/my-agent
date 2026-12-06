'use strict';
// C3：引导页独立预加载桥接脚本（最小权限，不暴露 Node 或原始凭据）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('onboardingApi', {
  // 引导页状态
  getState: () => ipcRenderer.invoke('onboarding:get-state'),
  complete: (payload) => ipcRenderer.invoke('onboarding:complete', payload),
  skip: () => ipcRenderer.invoke('onboarding:skip'),
  reset: () => ipcRenderer.invoke('onboarding:reset'),
  pickFolder: () => ipcRenderer.invoke('onboarding:pick-folder'),

  // 复用 B2（ipc/keys.js）API Key 管理接口（若主进程尚未注册，前端自动平滑降级）
  listKeys: () => ipcRenderer.invoke('keys:list'),
  setKey: (payload) => ipcRenderer.invoke('keys:set', payload),
  testKey: (payload) => ipcRenderer.invoke('keys:test', payload),
  getKeyGuides: () => ipcRenderer.invoke('keys:guide'),

  // 复用 D1（auth/index.js）ChatGPT 套餐登录接口
  getChatGptStatus: () => ipcRenderer.invoke('auth:chatgpt:status'),
  signInChatGpt: () => ipcRenderer.invoke('auth:chatgpt:sign-in'),

  // 复用现有空间接口（新建第一个项目群）
  createSpace: (payload) => ipcRenderer.invoke('space:create', payload),
  setSpaceMembers: (payload) => ipcRenderer.invoke('space:setMembers', payload),
  setSpaceLeader: (payload) => ipcRenderer.invoke('space:setLeader', payload),
});
