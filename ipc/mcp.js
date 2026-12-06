'use strict';
// B1：MCP 设置页 IPC 契约（线 B 提供，线 C 在 main.js 中 require('./ipc/mcp').register(ipcMain) 接入）
//
// 频道列表：
// - mcp:list   ()                                  → { ok, configPath, servers }
// - mcp:add    (serverSpec)                        → { ok, configPath, server, servers }
// - mcp:remove (id | { id })                       → { ok, configPath, removedId, servers }
// - mcp:toggle ({ id, enabled })                   → { ok, configPath, server, servers }
// - mcp:test   (id | { id } | fullServerSpec)      → { ok, id, name, transport, protocolVersion, serverInfo, latencyMs, toolCount, tools, error?, detail? }

const {
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  toggleMcpServer,
  testMcpServer,
} = require('../workers/mcp-client');

const CHANNELS = Object.freeze({
  LIST: 'mcp:list',
  ADD: 'mcp:add',
  REMOVE: 'mcp:remove',
  TOGGLE: 'mcp:toggle',
  TEST: 'mcp:test',
});

function createMcpHandlers(opts = {}) {
  const getConfigPath = () => (typeof opts.configPath === 'function' ? opts.configPath() : opts.configPath);
  const ioOpts = () => {
    const cfg = getConfigPath();
    return cfg ? { configPath: cfg } : {};
  };

  return {
    [CHANNELS.LIST]: async () => listMcpServers(ioOpts()),
    [CHANNELS.ADD]: async (_event, spec) => addMcpServer(spec, ioOpts()),
    [CHANNELS.REMOVE]: async (_event, payload) => {
      const id = typeof payload === 'string' ? payload : (payload && typeof payload.id === 'string' ? payload.id : '');
      return removeMcpServer(id, ioOpts());
    },
    [CHANNELS.TOGGLE]: async (_event, payload) => {
      const id = payload && typeof payload.id === 'string' ? payload.id : '';
      const enabled = Boolean(payload && payload.enabled);
      return toggleMcpServer(id, enabled, ioOpts());
    },
    [CHANNELS.TEST]: async (_event, payload) => testMcpServer(payload, {
      ...ioOpts(),
      ...(opts.spawnFn ? { spawnFn: opts.spawnFn } : {}),
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
      ...(opts.connectTimeoutMs ? { connectTimeoutMs: opts.connectTimeoutMs } : {}),
    }),
  };
}

function register(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipc/mcp.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const handlers = createMcpHandlers(opts);
  for (const [channel, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(channel); } catch (_) {}
    }
    ipcMain.handle(channel, fn);
  }
  return { channels: Object.values(CHANNELS) };
}

module.exports = {
  CHANNELS,
  createMcpHandlers,
  register,
};
