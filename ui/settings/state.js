'use strict';
// C2 设置页状态存储与 IPC（原子落盘 0o600，绝不保存 API Key 或令牌；Key 由 B2 ipc/keys.js 存 safeStorage）。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const LOCKED_EXCLUDED_PATTERNS = Object.freeze([
  '.env*',
  '*.key',
  '*.pem',
  'id_rsa*',
  'credentials*',
]);

const DEFAULT_SETTINGS = Object.freeze({
  tier: 'balanced', // 'best' | 'balanced' | 'budget'
  defaultMode: 'auto', // 'auto' | 'group' | 'independent'
  defaultLeader: 'auto', // 'auto' | 'openai' | 'deepseek' | 'gemini' | 'kimi' | 'doubao' | 'qwen'
  budgetPerRoundCny: 3.0,
  budgetMonthlyCny: 50.0,
  budgetWarnAt80: true,
  webSearchBeforeStart: true,
  crossReviewLargePlan: true,
  roundtableEnabled: true,
  roundtableMaxRounds: 2,
  messageWhileWorking: 'queue', // 'queue' | 'immediate'
  consecutiveFailPause: 3, // 2 | 3 | 5
  officeEnabled: false,
  officeSceneMode: '3d', // '3d' | 'simple'
  hudEnabled: true,
  hudDock: 'right', // 'left' | 'top' | 'right'
  hudPosition: null,
  planeAnimation: true,
  introEnabled: true,
  outroEnabled: true,
  quipEnabled: false,
  notifyOnConfirm: true,
  notifyOnInterrupt: true,
  notifyOnRoundDone: true,
  notifyOnStepDone: false,
  dndEnabled: true,
  dndRange: '23:00 – 07:00',
  proxyMode: 'system', // 'system' | 'manual' | 'none'
  proxyUrl: '',
  fakeIpDetect: true,
  exactQuotaOptIn: false,
  snapshotKeepDays: 30, // 7 | 30 | 0 (永久)
  hooksEnabled: false,
  excludedPatterns: [],
  memories: [],
});

const CHANNELS = Object.freeze({
  GET: 'settings:get',
  UPDATE: 'settings:update',
  OPEN_WINDOW: 'settings:openWindow',
  MEMORY_ADD: 'settings:memoryAdd',
  MEMORY_REMOVE: 'settings:memoryRemove',
  OPEN_DATA_FOLDER: 'settings:openDataFolder',
  CHANGED_EVENT: 'settings:changed',
});

function resolveDefaultStorePath() {
  return path.join(os.homedir(), '.my-agent', 'ui-settings.json');
}

function clampMoney(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(Math.min(100000, n) * 100) / 100;
}

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const next = { ...base };

  if (['best', 'balanced', 'budget'].includes(src.tier)) next.tier = src.tier;
  if (['auto', 'group', 'independent'].includes(src.defaultMode)) next.defaultMode = src.defaultMode;
  if (typeof src.defaultLeader === 'string' && /^[a-z0-9_-]{1,32}$/i.test(src.defaultLeader.trim())) {
    next.defaultLeader = src.defaultLeader.trim().toLowerCase();
  }
  if (src.budgetPerRoundCny !== undefined) next.budgetPerRoundCny = clampMoney(src.budgetPerRoundCny, base.budgetPerRoundCny);
  if (src.budgetMonthlyCny !== undefined) next.budgetMonthlyCny = clampMoney(src.budgetMonthlyCny, base.budgetMonthlyCny);

  for (const key of [
    'budgetWarnAt80', 'webSearchBeforeStart', 'crossReviewLargePlan',
    'roundtableEnabled', 'officeEnabled', 'hudEnabled', 'planeAnimation',
    'introEnabled', 'outroEnabled', 'quipEnabled', 'notifyOnConfirm',
    'notifyOnInterrupt', 'notifyOnRoundDone', 'notifyOnStepDone',
    'dndEnabled', 'fakeIpDetect', 'exactQuotaOptIn', 'hooksEnabled',
  ]) {
    if (typeof src[key] === 'boolean') next[key] = src[key];
  }

  if (src.roundtableMaxRounds === 1 || src.roundtableMaxRounds === 2) next.roundtableMaxRounds = src.roundtableMaxRounds;
  if (['queue', 'immediate'].includes(src.messageWhileWorking)) next.messageWhileWorking = src.messageWhileWorking;
  if ([2, 3, 5].includes(Number(src.consecutiveFailPause))) next.consecutiveFailPause = Number(src.consecutiveFailPause);
  if (['3d', 'simple'].includes(src.officeSceneMode)) next.officeSceneMode = src.officeSceneMode;
  if (['left', 'top', 'right'].includes(src.hudDock) && src.hudDock !== next.hudDock) {
    next.hudDock = src.hudDock;
    next.hudPosition = null;
  }
  if (src.hudPosition === null) next.hudPosition = null;
  if (Number.isFinite(src.hudPosition?.offset) && Number.isInteger(src.hudPosition.displayId)) {
    next.hudPosition = {
      offset: Math.max(0, Math.min(1, src.hudPosition.offset)),
      displayId: src.hudPosition.displayId,
    };
  }
  if (['system', 'manual', 'none'].includes(src.proxyMode)) next.proxyMode = src.proxyMode;
  if (typeof src.proxyUrl === 'string') next.proxyUrl = src.proxyUrl.trim().slice(0, 200);
  if (typeof src.dndRange === 'string' && src.dndRange.trim()) next.dndRange = src.dndRange.trim().slice(0, 40);
  if ([7, 30, 0].includes(Number(src.snapshotKeepDays))) next.snapshotKeepDays = Number(src.snapshotKeepDays);

  if (Array.isArray(src.excludedPatterns)) {
    const clean = [];
    const seen = new Set(LOCKED_EXCLUDED_PATTERNS);
    for (const p of src.excludedPatterns) {
      const s = String(p || '').trim().slice(0, 80);
      if (s && !seen.has(s)) {
        seen.add(s);
        clean.push(s);
      }
      if (clean.length >= 50) break;
    }
    next.excludedPatterns = clean;
  } else if (!Array.isArray(next.excludedPatterns)) {
    next.excludedPatterns = [];
  }

  if (Array.isArray(src.memories)) {
    next.memories = src.memories
      .filter((m) => m && typeof m.text === 'string' && m.text.trim())
      .slice(0, 200)
      .map((m) => ({
        id: String(m.id || ('mem-' + crypto.randomBytes(4).toString('hex'))),
        text: m.text.trim().slice(0, 500),
        createdAt: Number(m.createdAt) || Date.now(),
      }));
  } else if (!Array.isArray(next.memories)) {
    next.memories = [];
  }

  return next;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
}

function createSettingsStore(opts = {}) {
  const storePath = opts.storePath || resolveDefaultStorePath();
  let state = { ...DEFAULT_SETTINGS, excludedPatterns: [], memories: [] };

  try {
    if (fs.existsSync(storePath)) {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      state = sanitizeSettings(parsed, state);
    }
  } catch (_) {}

  function save() {
    try { atomicWriteJson(storePath, state); } catch (_) {}
  }

  function get() {
    return {
      ...state,
      excludedPatterns: state.excludedPatterns.slice(),
      memories: state.memories.map((m) => ({ ...m })),
      lockedExcludedPatterns: LOCKED_EXCLUDED_PATTERNS.slice(),
      storePath,
    };
  }

  function update(patch = {}) {
    state = sanitizeSettings(patch, state);
    save();
    return get();
  }

  function addMemory(text) {
    const clean = String(text || '').trim().slice(0, 500);
    if (!clean) return { ok: false, error: 'EMPTY_MEMORY' };
    const entry = { id: 'mem-' + crypto.randomBytes(4).toString('hex'), text: clean, createdAt: Date.now() };
    state.memories = [...state.memories, entry].slice(-200);
    save();
    return { ok: true, entry, settings: get() };
  }

  function removeMemory(id) {
    const target = String(id || '').trim();
    const before = state.memories.length;
    state.memories = state.memories.filter((m) => m.id !== target);
    if (state.memories.length !== before) save();
    return { ok: true, removedId: target, settings: get() };
  }

  return { get, update, addMemory, removeMemory, storePath };
}

function registerSettingsIpc(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ui/settings.register 需要有效的 ipcMain 实例');
  }
  const store = opts.store || createSettingsStore({ storePath: opts.storePath });
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
  const onOpenWindow = typeof opts.onOpenWindow === 'function' ? opts.onOpenWindow : null;
  const onOpenDataFolder = typeof opts.onOpenDataFolder === 'function' ? opts.onOpenDataFolder : null;
  const getTargets = typeof opts.getTargets === 'function' ? opts.getTargets : () => [];

  function broadcast(settings) {
    for (const wc of getTargets()) {
      try {
        if (wc && !wc.isDestroyed()) wc.send(CHANNELS.CHANGED_EVENT, settings);
      } catch (_) {}
    }
  }

  const handlers = {
    [CHANNELS.GET]: async () => ({ ok: true, settings: store.get() }),
    [CHANNELS.UPDATE]: async (_event, patch) => {
      const prev = store.get();
      const next = store.update(patch || {});
      if (onChange) {
        try { await onChange(next, prev); } catch (_) {}
      }
      broadcast(next);
      return { ok: true, settings: next };
    },
    [CHANNELS.OPEN_WINDOW]: async (_event, payload) => {
      if (onOpenWindow) return onOpenWindow(payload || {});
      return { ok: false, error: 'NO_WINDOW_HANDLER' };
    },
    [CHANNELS.MEMORY_ADD]: async (_event, payload) => {
      const text = typeof payload === 'string' ? payload : (payload && payload.text);
      const res = store.addMemory(text);
      if (res.ok) broadcast(res.settings);
      return res;
    },
    [CHANNELS.MEMORY_REMOVE]: async (_event, payload) => {
      const id = typeof payload === 'string' ? payload : (payload && payload.id);
      const res = store.removeMemory(id);
      if (res.ok) broadcast(res.settings);
      return res;
    },
    [CHANNELS.OPEN_DATA_FOLDER]: async () => {
      if (onOpenDataFolder) return onOpenDataFolder();
      return { ok: true, path: path.dirname(store.storePath) };
    },
  };

  for (const [channel, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(channel); } catch (_) {}
    }
    ipcMain.handle(channel, fn);
  }

  return { store, channels: Object.values(CHANNELS), broadcast };
}

module.exports = {
  DEFAULT_SETTINGS,
  LOCKED_EXCLUDED_PATTERNS,
  CHANNELS,
  sanitizeSettings,
  createSettingsStore,
  registerSettingsIpc,
};
