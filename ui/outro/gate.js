'use strict';
// C3：交付结尾动画 v3 播放门控与持久化
// 硬规矩：
// 1. 只在「整轮交付 + 测试通过 + 复核通过」同时满足时才播；
// 2. 每个 appVersion 最多自动播一次；
// 3. 可关（enabled: false 永久关闭自动播放，设置页可切回）；
// 4. 可跳（前端跳过按钮 / Esc / 点击画布 / 减少动态偏好，跳过同样记为本版本已播）。

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUTRO_CHANNELS = Object.freeze({
  GET_STATE: 'outro:get-state',
  SHOULD_PLAY: 'outro:should-play',
  MARK_PLAYED: 'outro:mark-played',
  SET_ENABLED: 'outro:set-enabled',
  CLOSE: 'outro:close',
  ACTION: 'outro:action',
});

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch (_) {}
  return '1.0.0';
}

function getDefaultOutroStatePath() {
  if (process.env.MY_AGENT_OUTRO_STATE_PATH) {
    return path.resolve(process.env.MY_AGENT_OUTRO_STATE_PATH);
  }
  return path.join(os.homedir(), '.my-agent', 'ui-outro.json');
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function normalizeOutroState(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const played = {};
  if (base.playedVersions && typeof base.playedVersions === 'object') {
    for (const [ver, meta] of Object.entries(base.playedVersions)) {
      if (typeof ver === 'string' && ver.trim() && meta && typeof meta === 'object') {
        played[ver.trim()] = {
          playedAt: typeof meta.playedAt === 'string' ? meta.playedAt : new Date().toISOString(),
          skipped: Boolean(meta.skipped),
        };
      }
    }
  }
  return {
    enabled: base.enabled !== false,
    playedVersions: played,
  };
}

/**
 * 纯函数：判断本次交付是否允许播放 outro-v3 动画
 * @param {object} delivery - { roundDelivered, testsPassed, reviewPassed, appVersion?, force? }
 * @param {object} persistedState - { enabled, playedVersions }
 * @param {string} [defaultVersion]
 */
function evaluateOutroEligibility(delivery = {}, persistedState = { enabled: true, playedVersions: {} }, defaultVersion = '1.0.0') {
  const st = normalizeOutroState(persistedState);
  const ver = (typeof delivery.appVersion === 'string' && delivery.appVersion.trim())
    ? delivery.appVersion.trim()
    : defaultVersion;

  if (delivery.force === true) {
    return { shouldPlay: true, reason: 'FORCED_REPLAY', appVersion: ver };
  }
  if (!st.enabled) {
    return { shouldPlay: false, reason: 'DISABLED_BY_USER', appVersion: ver };
  }
  if (delivery.roundDelivered !== true) {
    return { shouldPlay: false, reason: 'NOT_FULL_ROUND_DELIVERY', appVersion: ver };
  }
  if (delivery.testsPassed !== true) {
    return { shouldPlay: false, reason: 'TESTS_NOT_PASSED', appVersion: ver };
  }
  if (delivery.reviewPassed !== true) {
    return { shouldPlay: false, reason: 'REVIEW_NOT_PASSED', appVersion: ver };
  }
  if (st.playedVersions[ver]) {
    return { shouldPlay: false, reason: 'ALREADY_PLAYED_THIS_VERSION', appVersion: ver };
  }
  return { shouldPlay: true, reason: 'ELIGIBLE', appVersion: ver };
}

function createOutroGate(opts = {}) {
  const statePath = opts.statePath || getDefaultOutroStatePath();
  const appVersion = opts.appVersion || readPackageVersion();

  function getState() {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return normalizeOutroState(raw);
    } catch (_) {
      return normalizeOutroState({});
    }
  }

  function saveState(next) {
    const normalized = normalizeOutroState(next);
    writeJsonAtomic(statePath, normalized);
    return normalized;
  }

  function shouldPlay(delivery = {}) {
    return evaluateOutroEligibility(delivery, getState(), appVersion);
  }

  function markPlayed(meta = {}) {
    const st = getState();
    const ver = (typeof meta.appVersion === 'string' && meta.appVersion.trim())
      ? meta.appVersion.trim()
      : appVersion;
    st.playedVersions[ver] = {
      playedAt: new Date().toISOString(),
      skipped: Boolean(meta.skipped),
    };
    const saved = saveState(st);
    return { ok: true, appVersion: ver, state: saved };
  }

  function setEnabled(enabled) {
    const st = getState();
    st.enabled = Boolean(enabled);
    const saved = saveState(st);
    return { ok: true, enabled: saved.enabled, state: saved };
  }

  return {
    statePath,
    appVersion,
    getState,
    shouldPlay,
    markPlayed,
    setEnabled,
  };
}

function createOutroHandlers(opts = {}) {
  const gate = opts.gate || createOutroGate(opts);
  const onClose = typeof opts.onClose === 'function' ? opts.onClose : null;
  const onAction = typeof opts.onAction === 'function' ? opts.onAction : null;

  return {
    [OUTRO_CHANNELS.GET_STATE]: async () => ({
      ok: true,
      appVersion: gate.appVersion,
      state: gate.getState(),
    }),

    [OUTRO_CHANNELS.SHOULD_PLAY]: async (_event, delivery) => ({
      ok: true,
      ...gate.shouldPlay(delivery || {}),
    }),

    [OUTRO_CHANNELS.MARK_PLAYED]: async (_event, meta) => gate.markPlayed(meta || {}),

    [OUTRO_CHANNELS.SET_ENABLED]: async (_event, payload) => {
      const enabled = typeof payload === 'boolean' ? payload : Boolean(payload && payload.enabled);
      return gate.setEnabled(enabled);
    },

    [OUTRO_CHANNELS.CLOSE]: async (_event, payload) => {
      if (onClose) {
        try { await onClose(payload || {}); } catch (_) {}
      }
      return { ok: true };
    },

    [OUTRO_CHANNELS.ACTION]: async (_event, payload) => {
      if (onAction) {
        try { return await onAction(payload || {}); } catch (err) {
          return { ok: false, error: (err && err.message) || String(err) };
        }
      }
      return { ok: true, stub: true };
    },
  };
}

function registerOutroIpc(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ui/outro.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const handlers = createOutroHandlers(opts);
  for (const [channel, fn] of Object.entries(handlers)) {
    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(channel); } catch (_) {}
    }
    ipcMain.handle(channel, fn);
  }
  return { channels: Object.values(OUTRO_CHANNELS) };
}

module.exports = {
  OUTRO_CHANNELS,
  getDefaultOutroStatePath,
  evaluateOutroEligibility,
  createOutroGate,
  createOutroHandlers,
  registerOutroIpc,
};
