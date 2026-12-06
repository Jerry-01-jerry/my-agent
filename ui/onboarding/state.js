'use strict';
// C3：引导页状态持久化与 IPC 处理器（绝不保存任何 API Key 或令牌）

const fs = require('fs');
const os = require('os');
const path = require('path');

const INTRO_DURATION_MS = 3500;

const VALID_TIERS = new Set(['best', 'balanced', 'budget']);

const ONBOARDING_CHANNELS = Object.freeze({
  GET_STATE: 'onboarding:get-state',
  COMPLETE: 'onboarding:complete',
  SKIP: 'onboarding:skip',
  RESET: 'onboarding:reset',
  PICK_FOLDER: 'onboarding:pick-folder',
});

const DEFAULT_ONBOARDING_STATE = Object.freeze({
  completed: false,
  skipped: false,
  completedAt: null,
  appVersion: '1.0.0',
  leader: 'deepseek',
  members: ['deepseek', 'gemini'],
  tier: 'balanced',
  firstProject: null,
});

function getDefaultOnboardingStatePath() {
  if (process.env.MY_AGENT_ONBOARDING_STATE_PATH) {
    return path.resolve(process.env.MY_AGENT_ONBOARDING_STATE_PATH);
  }
  return path.join(os.homedir(), '.my-agent', 'ui-onboarding.json');
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch (_) {}
  return '1.0.0';
}

function sanitizeString(v, maxLen = 120) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, maxLen);
}

function sanitizeMembers(list, fallbackLeader) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const id = sanitizeString(raw, 48).toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (fallbackLeader && !seen.has(fallbackLeader)) {
    out.unshift(fallbackLeader);
  }
  return out.length > 0 ? out : ['deepseek'];
}

function sanitizeFirstProject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = sanitizeString(raw.name, 80);
  const folderPath = sanitizeString(raw.folderPath, 512);
  const initialPrompt = sanitizeString(raw.initialPrompt, 500);
  if (!name && !folderPath && !initialPrompt) return null;
  return {
    name: name || '我的第一个项目',
    folderPath: folderPath || null,
    initialPrompt: initialPrompt || '',
  };
}

function normalizeState(raw, appVersion) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const leader = sanitizeString(base.leader, 48).toLowerCase() || DEFAULT_ONBOARDING_STATE.leader;
  const tier = VALID_TIERS.has(base.tier) ? base.tier : DEFAULT_ONBOARDING_STATE.tier;
  return {
    completed: Boolean(base.completed),
    skipped: Boolean(base.skipped),
    completedAt: typeof base.completedAt === 'string' ? base.completedAt : null,
    appVersion: sanitizeString(base.appVersion, 32) || appVersion || readPackageVersion(),
    leader,
    members: sanitizeMembers(base.members, leader),
    tier,
    firstProject: sanitizeFirstProject(base.firstProject),
  };
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function createOnboardingStore(opts = {}) {
  const statePath = opts.statePath || getDefaultOnboardingStatePath();
  const appVersion = opts.appVersion || readPackageVersion();

  function getState() {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return normalizeState(raw, appVersion);
    } catch (_) {
      return normalizeState(DEFAULT_ONBOARDING_STATE, appVersion);
    }
  }

  function saveState(next) {
    const normalized = normalizeState(next, appVersion);
    writeJsonAtomic(statePath, normalized);
    return normalized;
  }

  function shouldShow(checkOpts = {}) {
    if (checkOpts && checkOpts.force) return true;
    const st = getState();
    return !st.completed && !st.skipped;
  }

  function complete(payload = {}) {
    const prev = getState();
    const next = saveState({
      ...prev,
      completed: true,
      skipped: false,
      completedAt: new Date().toISOString(),
      appVersion,
      leader: payload.leader || prev.leader,
      members: Array.isArray(payload.members) ? payload.members : prev.members,
      tier: payload.tier || prev.tier,
      firstProject: payload.firstProject !== undefined ? payload.firstProject : prev.firstProject,
    });
    return { ok: true, state: next };
  }

  function skip() {
    const prev = getState();
    const next = saveState({
      ...prev,
      completed: true,
      skipped: true,
      completedAt: new Date().toISOString(),
      appVersion,
    });
    return { ok: true, state: next };
  }

  function reset() {
    const next = saveState({ ...DEFAULT_ONBOARDING_STATE, appVersion });
    return { ok: true, state: next };
  }

  return {
    statePath,
    appVersion,
    getState,
    shouldShow,
    complete,
    skip,
    reset,
  };
}

function createOnboardingHandlers(opts = {}) {
  const store = opts.store || createOnboardingStore(opts);
  const onComplete = typeof opts.onComplete === 'function' ? opts.onComplete : null;
  const onSkip = typeof opts.onSkip === 'function' ? opts.onSkip : null;
  const pickFolderFn = typeof opts.pickFolder === 'function' ? opts.pickFolder : null;

  return {
    [ONBOARDING_CHANNELS.GET_STATE]: async () => ({
      ok: true,
      shouldShow: store.shouldShow(),
      introDurationMs: INTRO_DURATION_MS,
      state: store.getState(),
    }),

    [ONBOARDING_CHANNELS.COMPLETE]: async (_event, payload) => {
      const res = store.complete(payload || {});
      if (onComplete) {
        try { await onComplete(res.state); } catch (_) {}
      }
      return res;
    },

    [ONBOARDING_CHANNELS.SKIP]: async () => {
      const res = store.skip();
      if (onSkip) {
        try { await onSkip(res.state); } catch (_) {}
      }
      return res;
    },

    [ONBOARDING_CHANNELS.RESET]: async () => store.reset(),

    [ONBOARDING_CHANNELS.PICK_FOLDER]: async () => {
      if (pickFolderFn) {
        const picked = await pickFolderFn();
        return { ok: true, folderPath: picked || null };
      }
      try {
        const { dialog } = require('electron');
        if (dialog && typeof dialog.showOpenDialog === 'function') {
          const result = await dialog.showOpenDialog({
            properties: ['openDirectory', 'createDirectory'],
            title: '选择第一个项目的本地文件夹',
          });
          if (result.canceled || !result.filePaths || !result.filePaths[0]) {
            return { ok: true, folderPath: null, canceled: true };
          }
          return { ok: true, folderPath: result.filePaths[0] };
        }
      } catch (_) {}
      return { ok: false, error: 'DIALOG_UNAVAILABLE', detail: '打不开文件夹选择器，可以到项目里再选。' };
    },
  };
}

function registerOnboardingIpc(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ui/onboarding.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const handlers = createOnboardingHandlers(opts);
  for (const [channel, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(channel); } catch (_) {}
    }
    ipcMain.handle(channel, fn);
  }
  return { channels: Object.values(ONBOARDING_CHANNELS) };
}

module.exports = {
  INTRO_DURATION_MS,
  ONBOARDING_CHANNELS,
  DEFAULT_ONBOARDING_STATE,
  getDefaultOnboardingStatePath,
  createOnboardingStore,
  createOnboardingHandlers,
  registerOnboardingIpc,
};
