'use strict';
// B2：余额查询与本地估算 IPC 契约
// - DeepSeek / Kimi 走官方余额接口（复用 providers/quota.js 的 fetchDeepSeekBalance / fetchKimiBalance，固定官方域名 + redirect:'error'）；
// - 其余内置与自定义厂商记录本地调用次数、token 与估算花费，界面明确标「本地估算」。
// 线 C 在 main.js 中加一行 require('./ipc/balance').register(ipcMain) 即可接入。
//
// 频道列表：
// - balance:get              ({ providerId?, forceRefresh? })                              → { ok, items, updatedAt }
// - balance:record           ({ providerId, inputTokens, outputTokens, model?, estimatedFen? }) → { ok, entry }
// - balance:reset-estimates  ({ providerId? })                                             → { ok }

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  BUILTIN_API_PROVIDERS,
  defaultSecretStore,
} = require('../providers/secret-store');
const {
  fetchDeepSeekBalance,
  fetchKimiBalance,
} = require('../providers/quota');

const CHANNELS = Object.freeze({
  GET: 'balance:get',
  RECORD: 'balance:record',
  RESET_ESTIMATES: 'balance:reset-estimates',
});

// 粗估单价（元 / 百万 token：[输入, 输出]），用于无官方余额接口的厂商做本地估算
const ESTIMATE_RATES_YUAN_PER_M = Object.freeze({
  deepseek: [2, 8],
  kimi: [4, 16],
  doubao: [0.8, 2],
  zhipu: [1, 4],
  gemini: [9, 36],
  openai: [18, 72],
  minimax: [5, 20],
});

function estimateFenFromTokens(providerId, inputTokens = 0, outputTokens = 0) {
  const inp = Math.max(0, Number(inputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const rates = ESTIMATE_RATES_YUAN_PER_M[String(providerId || '').toLowerCase()] || [4, 16];
  const yuan = (inp * rates[0] + out * rates[1]) / 1e6;
  return Math.round(yuan * 10000) / 100; // 分（保留两位小数）
}

function fenToYuanText(fen) {
  const yuan = (Number(fen) || 0) / 100;
  if (yuan === 0) return '0.00';
  if (yuan < 0.01) return yuan.toFixed(4);
  return yuan.toFixed(2);
}

function resolveDefaultBalanceStorePath() {
  if (typeof process.env.MY_AGENT_BALANCE_PATH === 'string' && process.env.MY_AGENT_BALANCE_PATH.trim()) {
    return path.resolve(process.env.MY_AGENT_BALANCE_PATH.trim());
  }
  try {
    if (process.versions && process.versions.electron) {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.getPath === 'function') {
        const ud = electron.app.getPath('userData');
        if (typeof ud === 'string' && ud.trim()) {
          return path.join(ud, 'balance-estimates.json');
        }
      }
    }
  } catch (_) {}
  return path.join(os.homedir(), '.my-agent', 'balance-estimates.json');
}

function currentMonthKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function currentDateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function createBalanceService({
  secretStore = defaultSecretStore,
  estimateStorePath = null,
  httpGet = undefined,
  clock = () => Date.now(),
} = {}) {
  const getPath = () => (typeof estimateStorePath === 'function'
    ? estimateStorePath()
    : (estimateStorePath || resolveDefaultBalanceStorePath()));

  function readEstimates() {
    const p = getPath();
    try {
      if (!fs.existsSync(p)) return { version: 1, month: currentMonthKey(clock()), entries: {}, daily: {} };
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const curMonth = currentMonthKey(clock());
      if (parsed && parsed.month !== curMonth) {
        return { version: 1, month: curMonth, entries: {}, daily: {} };
      }
      return {
        version: 1,
        month: (parsed && parsed.month) || curMonth,
        entries: parsed && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {},
        daily: parsed && typeof parsed.daily === 'object' && !Array.isArray(parsed.daily) ? parsed.daily : {},
      };
    } catch (_) {
      return { version: 1, month: currentMonthKey(clock()), entries: {}, daily: {} };
    }
  }

  function writeEstimates(data) {
    const p = getPath();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, p);
    try { fs.chmodSync(p, 0o600); } catch (_) {}
  }

  function buildSpendSummary(store, nowTs = clock()) {
    const todayKey = currentDateKey(nowTs);
    const todayEntry = (store.daily && store.daily[todayKey]) || { calls: 0, inputTokens: 0, outputTokens: 0, estimatedFen: 0 };
    let monthFen = 0;
    let monthCalls = 0;
    for (const entry of Object.values(store.entries || {})) {
      if (!entry || typeof entry !== 'object') continue;
      monthFen += Number(entry.estimatedFen) || 0;
      monthCalls += Number(entry.calls) || 0;
    }
    const todayFen = Math.round((Number(todayEntry.estimatedFen) || 0) * 100) / 100;
    monthFen = Math.round(monthFen * 100) / 100;
    return {
      month: store.month,
      date: todayKey,
      todayFen,
      monthFen,
      todaySpendCny: Math.round((todayFen / 100) * 10000) / 10000,
      monthSpendCny: Math.round((monthFen / 100) * 10000) / 10000,
      todayCalls: Number(todayEntry.calls) || 0,
      monthCalls,
    };
  }

  function getSpendSummary() {
    return buildSpendSummary(readEstimates(), clock());
  }

  function recordUsage({ providerId, inputTokens = 0, outputTokens = 0, estimatedFen = null, callsDelta = 1 } = {}) {
    const id = String(providerId || '').trim().toLowerCase();
    if (!id) return { ok: false, error: 'INVALID_ARGS', detail: '缺少 providerId。' };
    const nowTs = clock();
    const store = readEstimates();
    const prev = store.entries[id] || { calls: 0, inputTokens: 0, outputTokens: 0, estimatedFen: 0, updatedAt: null };
    const addInp = Math.max(0, Number(inputTokens) || 0);
    const addOut = Math.max(0, Number(outputTokens) || 0);
    const addCalls = Number.isFinite(Number(callsDelta)) ? Math.max(0, Math.floor(Number(callsDelta))) : 1;
    const addFen = Number.isFinite(estimatedFen) && estimatedFen >= 0
      ? estimatedFen
      : estimateFenFromTokens(id, addInp, addOut);

    const next = {
      calls: prev.calls + addCalls,
      inputTokens: prev.inputTokens + addInp,
      outputTokens: prev.outputTokens + addOut,
      estimatedFen: Math.round((prev.estimatedFen + addFen) * 100) / 100,
      updatedAt: nowTs,
    };
    store.entries[id] = next;

    const todayKey = currentDateKey(nowTs);
    if (!store.daily || typeof store.daily !== 'object') store.daily = {};
    const prevDay = store.daily[todayKey] || { calls: 0, inputTokens: 0, outputTokens: 0, estimatedFen: 0, updatedAt: null };
    store.daily[todayKey] = {
      calls: prevDay.calls + addCalls,
      inputTokens: prevDay.inputTokens + addInp,
      outputTokens: prevDay.outputTokens + addOut,
      estimatedFen: Math.round((prevDay.estimatedFen + addFen) * 100) / 100,
      updatedAt: nowTs,
    };

    writeEstimates(store);
    const spendSummary = buildSpendSummary(store, nowTs);
    return { ok: true, providerId: id, month: store.month, entry: next, today: store.daily[todayKey], spendSummary };
  }

  function resetEstimates(providerId = null) {
    const store = readEstimates();
    if (typeof providerId === 'string' && providerId.trim()) {
      delete store.entries[providerId.trim().toLowerCase()];
    } else {
      store.entries = {};
      store.daily = {};
    }
    writeEstimates(store);
    return { ok: true, month: store.month, spendSummary: buildSpendSummary(store, clock()) };
  }

  async function querySingleBalance(providerId, estimatesStore) {
    const id = String(providerId || '').trim().toLowerCase();
    const est = estimatesStore.entries[id] || { calls: 0, inputTokens: 0, outputTokens: 0, estimatedFen: 0, updatedAt: null };

    // DeepSeek 与 Kimi 走官方余额接口
    if (id === 'deepseek' || id === 'kimi') {
      const cred = secretStore.getProviderCredential(id);
      if (!cred || !cred.apiKey) {
        return {
          providerId: id,
          configured: false,
          source: 'official-api',
          isEstimate: false,
          currency: 'CNY',
          balance: null,
          status: 'no_key',
          displayText: '未配置 key',
          localEstimate: est,
        };
      }
      const fetchOpts = httpGet ? { httpGet } : {};
      const official = id === 'deepseek'
        ? await fetchDeepSeekBalance(cred.apiKey, fetchOpts)
        : await fetchKimiBalance(cred.apiKey, { ...fetchOpts, baseUrl: cred.baseUrl });

      if (official && official.status === 'ok' && typeof official.amount === 'number') {
        const currency = official.currency || 'CNY';
        const symbol = currency === 'USD' ? '$' : '¥';
        const amount = Number(official.amount);
        return {
          providerId: id,
          configured: true,
          source: 'official-api',
          isEstimate: false,
          currency,
          balance: amount,
          status: 'ok',
          displayText: `${symbol}${amount.toFixed(2)}（官方余额）`,
          fetchedAt: clock(),
          localEstimate: est,
        };
      }
      return {
        providerId: id,
        configured: true,
        source: 'official-api',
        isEstimate: false,
        currency: 'CNY',
        balance: null,
        status: 'error',
        error: (official && official.error) || 'BALANCE_FETCH_FAILED',
        displayText: `官方余额查询失败（本地估算已用约 ¥${fenToYuanText(est.estimatedFen)}）`,
        localEstimate: est,
      };
    }

    // 其余内置及自定义厂商：本地计数标估算
    const builtinCred = secretStore.getProviderCredential(id);
    const customCred = builtinCred ? null : secretStore.getCustomProviderCredential(id);
    const configured = Boolean((builtinCred && builtinCred.apiKey) || (customCred && customCred.apiKey));
    const yuanStr = fenToYuanText(est.estimatedFen);
    return {
      providerId: id,
      configured,
      source: 'local-estimate',
      isEstimate: true,
      currency: 'CNY',
      balance: null,
      estimatedSpendYuan: Number(yuanStr),
      calls: est.calls,
      inputTokens: est.inputTokens,
      outputTokens: est.outputTokens,
      status: configured ? 'estimated' : 'no_key',
      displayText: configured
        ? `本月估算已用约 ¥${yuanStr}（${est.calls} 次调用 · 本地估算）`
        : '未配置 key（本地估算）',
      month: estimatesStore.month,
    };
  }

  async function getBalances({ providerId = null } = {}) {
    const estimatesStore = readEstimates();
    if (typeof providerId === 'string' && providerId.trim()) {
      const item = await querySingleBalance(providerId.trim(), estimatesStore);
      return { ok: true, updatedAt: clock(), month: estimatesStore.month, items: [item] };
    }
    const keysInfo = secretStore.listConfiguredKeys();
    const ids = [
      ...BUILTIN_API_PROVIDERS.map((p) => p.id),
      ...((keysInfo && Array.isArray(keysInfo.customProviders) ? keysInfo.customProviders : []).map((c) => c.id)),
    ];
    const items = [];
    for (const id of ids) {
      items.push(await querySingleBalance(id, estimatesStore));
    }
    return { ok: true, updatedAt: clock(), month: estimatesStore.month, items, spendSummary: buildSpendSummary(estimatesStore, clock()) };
  }

  return {
    getBalances,
    getSpendSummary,
    recordUsage,
    resetEstimates,
  };
}

function createBalanceHandlers(opts = {}) {
  const svc = opts.balanceService || createBalanceService(opts);
  return {
    [CHANNELS.GET]: async (_event, payload) => svc.getBalances(payload || {}),
    [CHANNELS.RECORD]: async (_event, payload) => svc.recordUsage(payload || {}),
    [CHANNELS.RESET_ESTIMATES]: async (_event, payload) => {
      const id = typeof payload === 'string' ? payload : (payload && payload.providerId);
      return svc.resetEstimates(id || null);
    },
  };
}

function register(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipc/balance.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const handlers = createBalanceHandlers(opts);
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
  estimateFenFromTokens,
  resolveDefaultBalanceStorePath,
  createBalanceService,
  createBalanceHandlers,
  register,
};
