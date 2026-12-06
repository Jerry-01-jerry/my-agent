'use strict';
// 设置页专用最小权限 preload 桥（contextIsolation: true, nodeIntegration: false）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('settingsApi', {
  platform: process.platform,

  // ── 通用设置项（档位/费用/协作/外观/记忆/通知/网络/安全） ────
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  addMemory: (text) => ipcRenderer.invoke('settings:memoryAdd', { text }),
  removeMemory: (id) => ipcRenderer.invoke('settings:memoryRemove', { id }),
  openDataFolder: () => ipcRenderer.invoke('settings:openDataFolder'),
  onSettingsChanged: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on('settings:changed', h);
    return () => ipcRenderer.removeListener('settings:changed', h);
  },

  // ── B2 API Key 管理（仅末 4 位掩码，零明文返回） ──────────────
  keysList: () => ipcRenderer.invoke('keys:list'),
  keysSet: (payload) => ipcRenderer.invoke('keys:set', payload),
  keysDelete: (providerId) => ipcRenderer.invoke('keys:delete', { providerId }),
  keysAddCustom: (payload) => ipcRenderer.invoke('keys:add-custom', payload),
  keysRemoveCustom: (id) => ipcRenderer.invoke('keys:remove-custom', { id }),
  keysTest: (payload) => ipcRenderer.invoke('keys:test', payload),
  keysGuide: () => ipcRenderer.invoke('keys:guide'),
  keysPresets: () => ipcRenderer.invoke('keys:presets'),

  // ── B2 余额与本地估算 ────────────────────────────────────────
  balanceGet: (opts) => ipcRenderer.invoke('balance:get', opts || {}),
  balanceResetEstimates: (providerId) => ipcRenderer.invoke('balance:reset-estimates', { providerId }),

  // ── D1 用 ChatGPT 登录（SIWC） ───────────────────────────────
  chatgptStatus: () => ipcRenderer.invoke('auth:chatgpt:status'),
  chatgptSignIn: () => ipcRenderer.invoke('auth:chatgpt:sign-in'),
  chatgptSignOut: () => ipcRenderer.invoke('auth:chatgpt:sign-out'),

  // ── B1 MCP 服务器管理 ────────────────────────────────────────
  mcpList: () => ipcRenderer.invoke('mcp:list'),
  mcpAdd: (spec) => ipcRenderer.invoke('mcp:add', spec),
  mcpRemove: (id) => ipcRenderer.invoke('mcp:remove', { id }),
  mcpToggle: (id, enabled) => ipcRenderer.invoke('mcp:toggle', { id, enabled }),
  mcpTest: (payload) => ipcRenderer.invoke('mcp:test', payload),

  // ── B6 外部软件检测与开关 ────────────────────────────────────
  externalList: () => ipcRenderer.invoke('external:list'),
  externalDetect: (opts) => ipcRenderer.invoke('external:detect', opts || {}),
  externalToggle: (payload) => ipcRenderer.invoke('external:toggle', payload),

  // ── C3 / C5 开关联动与项目列表 ───────────────────────────────
  spaceList: () => ipcRenderer.invoke('space:list'),
  spaceCreate: (payload) => ipcRenderer.invoke('space:create', payload || {}),
  spaceUnarchive: (spaceId) => ipcRenderer.invoke('space:unarchive', { spaceId }),
  hudSetVisible: (visible) => ipcRenderer.invoke('hud:setVisible', { visible }),
  hudSetDock: (dock) => ipcRenderer.invoke('hud:setDock', { dock }),
  office3dOpen: () => ipcRenderer.invoke('office3d:openWindow'),
  replayIntro: () => ipcRenderer.invoke('onboarding:replay'),
});
