'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function onChannel(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const listener = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('hudApi', {
  platform: process.platform,
  getSnapshot: () => ipcRenderer.invoke('hud:getSnapshot'),
  setDock: (dock) => ipcRenderer.invoke('hud:setDock', { dock }),
  setVisible: (visible) => ipcRenderer.invoke('hud:setVisible', { visible }),
  focusProject: (spaceId) => ipcRenderer.invoke('hud:focusProject', { spaceId }),
  approvePending: (payload) => ipcRenderer.invoke('hud:approvePending', payload || {}),
  openSettings: () => ipcRenderer.invoke('settings:openWindow'),
  setHitRegions: (regions) => ipcRenderer.send('hud:hitRegions', regions),
  drag: (action, expanded) => ipcRenderer.send('hud:drag', { action, expanded }),
  onDragState: (cb) => onChannel('hud:drag-state', cb),
  onHover: (cb) => onChannel('hud:hover', cb),
  onUpdate: (cb) => onChannel('hud:update', cb),
  onDispatchAnim: (cb) => onChannel('hud:dispatchAnim', cb),
  onToast: (cb) => onChannel('hud:toast', cb),
});
