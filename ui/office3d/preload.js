'use strict';

/**
 * 3D 办公室窗口最小化 preload（contextIsolation: true, nodeIntegration: false）
 */

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = {
  GET_STATE: 'office3d:get-state',
  SET_ENABLED: 'office3d:set-enabled',
  UPDATE_MEMBER: 'office3d:update-member',
  ROUNDTABLE_EVENT: 'office3d:roundtable-event',
  ACTION: 'office3d:action',
  READ_MODEL: 'office3d:read-model',
  STATE_PUSH: 'office3d:state',
};

contextBridge.exposeInMainWorld('office3dApi', Object.freeze({
  getState: () => ipcRenderer.invoke(CHANNELS.GET_STATE),
  setEnabled: (enabled) => ipcRenderer.invoke(CHANNELS.SET_ENABLED, { enabled: Boolean(enabled) }),
  sendAction: (payload) => ipcRenderer.invoke(CHANNELS.ACTION, payload),
  readModel: (filename) => ipcRenderer.invoke(CHANNELS.READ_MODEL, String(filename || '')),
  onState: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, state) => listener(state);
    ipcRenderer.on(CHANNELS.STATE_PUSH, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.STATE_PUSH, wrapped);
  },
}));
