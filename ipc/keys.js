'use strict';
// B2：用户自接 API Key 与自定义 OpenAI 兼容端点管理 IPC 契约
// 线 C 在 main.js 中加一行 require('./ipc/keys').register(ipcMain) 即可接入。
//
// 频道列表：
// - keys:list          ()                                                         → { ok, encryptionAvailable, providers, customProviders }（只含末4位掩码，零明文）
// - keys:set           ({ providerId, apiKey, model?, baseUrl? })                 → { ok, provider, list }
// - keys:delete        ({ providerId })                                           → { ok, providerId, configured, source, masked, list }
// - keys:add-custom    ({ id?, name, baseUrl, apiKey, model, declaredVendor })    → { ok, customProvider, list }
// - keys:remove-custom ({ id } | id)                                              → { ok, removedId, list }
// - keys:test          ({ providerId } | { customId } | { baseUrl, apiKey, model }) → { ok, latencyMs, status?, error?, detail? }（拒重定向、脱敏报错）
// - keys:guide         ()                                                         → { ok: true, guides: PROVIDER_ONBOARDING_GUIDE }
// - keys:presets       ()                                                         → { ok: true, presets: CUSTOM_PROVIDER_PRESETS }

const {
  PROVIDER_ONBOARDING_GUIDE,
  defaultSecretStore,
  classifyCustomVendorEndpoint,
} = require('../providers/secret-store');
const { listCustomProviderPresets } = require('../providers/custom-presets');
const { sanitizeErrorDetail } = require('../providers/chat-completions');
const providersIndex = require('../providers');
const workersIndex = require('../workers');

const CHANNELS = Object.freeze({
  LIST: 'keys:list',
  SET: 'keys:set',
  DELETE: 'keys:delete',
  ADD_CUSTOM: 'keys:add-custom',
  REMOVE_CUSTOM: 'keys:remove-custom',
  TEST: 'keys:test',
  GUIDE: 'keys:guide',
  PRESETS: 'keys:presets',
});

const BUILTIN_PROBE_ENDPOINTS = Object.freeze({
  deepseek: { url: 'https://api.deepseek.com/v1/models', authStyle: 'bearer' },
  kimi: { url: 'https://api.moonshot.cn/v1/models', authStyle: 'bearer' },
  openai: { url: 'https://api.openai.com/v1/models', authStyle: 'bearer' },
  doubao: { url: 'https://ark.cn-beijing.volces.com/api/v3/models', authStyle: 'bearer' },
  zhipu: { url: 'https://open.bigmodel.cn/api/paas/v4/models', authStyle: 'bearer' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models', authStyle: 'goog' },
});

function deriveModelsUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  const parsed = new URL(raw);
  if (/\/chat\/completions\/?$/i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/\/chat\/completions\/?$/i, '/models');
    return parsed.href;
  }
  if (/\/models\/?$/i.test(parsed.pathname)) {
    return parsed.href;
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') + '/models';
  return parsed.href;
}

function redactSecretFromText(text, secret) {
  let out = sanitizeErrorDetail(String(text || ''));
  if (typeof secret === 'string' && secret.trim().length >= 6) {
    out = out.split(secret.trim()).join('[REDACTED]');
  }
  return out;
}

function syncCustomProviderToRuntime(secretStore, customId) {
  const cred = secretStore.getCustomProviderCredential(customId);
  if (!cred || !cred.apiKey) return;
  const prov = providersIndex.registerCustomOpenAICompatibleProvider({
    id: cred.id,
    label: cred.name,
    family: cred.countsAsCrossVendor ? cred.declaredVendor : 'unverified-custom',
    baseUrl: cred.baseUrl,
    model: cred.model,
    apiKey: cred.apiKey,
    supportsToolCalls: cred.supportsToolCalls,
    vendorVerified: cred.vendorVerified,
    badgeLabel: cred.badgeLabel,
    countsAsCrossVendor: cred.countsAsCrossVendor,
  });
  if (typeof workersIndex.registerCustomApiWriter === 'function') {
    workersIndex.registerCustomApiWriter({
      id: cred.id,
      provider: prov,
      label: cred.name,
      family: cred.countsAsCrossVendor ? cred.declaredVendor : 'unverified-custom',
      model: cred.model,
    });
  }
}

function syncAllStoredCustomProviders(secretStore = defaultSecretStore) {
  try {
    const list = secretStore.listCustomProvidersWithSecrets();
    for (const cred of list) {
      if (cred && cred.apiKey) syncCustomProviderToRuntime(secretStore, cred.id);
    }
  } catch (_) {}
}

function createKeysHandlers(opts = {}) {
  const store = opts.secretStore || defaultSecretStore;
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const probeTimeoutMs = Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : 8000;

  async function probeEndpoint({ url, apiKey, authStyle = 'bearer' }) {
    let parsed;
    try { parsed = new URL(url); } catch (_) {
      return { ok: false, error: 'INVALID_URL', detail: '测试地址格式非法。' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'HTTPS_REQUIRED', detail: '测试连接仅允许 https:// 接口。' };
    }
    const headers = authStyle === 'goog'
      ? { 'x-goog-api-key': apiKey }
      : { Authorization: `Bearer ${apiKey}` };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    const startedAt = Date.now();
    try {
      const resp = await fetchFn(parsed.href, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      if (resp.ok) {
        return { ok: true, status: resp.status, latencyMs };
      }
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        status: resp.status,
        latencyMs,
        error: resp.status === 401 || resp.status === 403 ? 'AUTH' : 'HTTP',
        detail: redactSecretFromText(`HTTP ${resp.status}: ${errText.slice(0, 180)}`, apiKey),
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      if (controller.signal.aborted) {
        return { ok: false, latencyMs, error: 'TIMEOUT', detail: '连接测试超时。' };
      }
      return {
        ok: false,
        latencyMs,
        error: 'NETWORK',
        detail: redactSecretFromText((err && err.message) || String(err), apiKey),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    [CHANNELS.LIST]: async () => store.listConfiguredKeys(),

    [CHANNELS.SET]: async (_event, payload) => {
      const res = store.setProviderKey(payload || {});
      if (!res.ok) return res;
      return { ...res, list: store.listConfiguredKeys() };
    },

    [CHANNELS.DELETE]: async (_event, payload) => {
      const providerId = typeof payload === 'string' ? payload : (payload && payload.providerId);
      const res = store.deleteProviderKey(providerId);
      if (!res.ok) return res;
      return { ...res, list: store.listConfiguredKeys() };
    },

    [CHANNELS.ADD_CUSTOM]: async (_event, payload) => {
      const res = store.addCustomProvider(payload || {});
      if (!res.ok) return res;
      syncCustomProviderToRuntime(store, res.customProvider.id);
      return { ...res, list: store.listConfiguredKeys() };
    },

    [CHANNELS.REMOVE_CUSTOM]: async (_event, payload) => {
      const id = typeof payload === 'string' ? payload : (payload && payload.id);
      const res = store.removeCustomProvider(id);
      if (!res.ok) return res;
      providersIndex.unregisterCustomOpenAICompatibleProvider(res.removedId);
      if (typeof workersIndex.unregisterCustomApiWriter === 'function') {
        workersIndex.unregisterCustomApiWriter(res.removedId);
      }
      return { ...res, list: store.listConfiguredKeys() };
    },

    [CHANNELS.TEST]: async (_event, payload = {}) => {
      if (payload && typeof payload.customId === 'string' && payload.customId.trim()) {
        const cred = store.getCustomProviderCredential(payload.customId);
        if (!cred || !cred.apiKey) {
          return { ok: false, error: 'NOT_FOUND', detail: `未找到自定义接入或缺少密钥：${payload.customId}` };
        }
        return probeEndpoint({ url: deriveModelsUrl(cred.baseUrl), apiKey: cred.apiKey, authStyle: 'bearer' });
      }
      if (payload && typeof payload.baseUrl === 'string' && payload.baseUrl.trim()) {
        const check = classifyCustomVendorEndpoint(payload.baseUrl, payload.declaredVendor || 'other');
        if (!check.ok) return check;
        const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
        if (!apiKey) return { ok: false, error: 'NO_KEY', detail: '缺少 API Key。' };
        return probeEndpoint({ url: deriveModelsUrl(check.normalizedUrl), apiKey, authStyle: 'bearer' });
      }
      const providerId = typeof payload === 'string' ? payload : (payload && payload.providerId);
      const id = String(providerId || '').trim().toLowerCase();
      const cred = store.getProviderCredential(id);
      const probe = BUILTIN_PROBE_ENDPOINTS[id];
      if (!probe) return { ok: false, error: 'UNKNOWN_PROVIDER', detail: `未知厂商：${providerId}` };
      if (!cred || !cred.apiKey) return { ok: false, error: 'NO_KEY', detail: `尚未配置 ${id} 的 API Key。` };
      const url = cred.baseUrl ? deriveModelsUrl(cred.baseUrl) : probe.url;
      return probeEndpoint({ url, apiKey: cred.apiKey, authStyle: probe.authStyle });
    },

    [CHANNELS.GUIDE]: async () => ({
      ok: true,
      guides: PROVIDER_ONBOARDING_GUIDE,
    }),

    [CHANNELS.PRESETS]: async () => ({
      ok: true,
      presets: listCustomProviderPresets(),
    }),
  };
}

function register(ipcMain, opts = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('ipc/keys.register 需要有效的 Electron ipcMain 实例（含 handle 方法）。');
  }
  const store = opts.secretStore || defaultSecretStore;
  if (opts.syncCustomOnRegister !== false) {
    syncAllStoredCustomProviders(store);
  }
  const handlers = createKeysHandlers(opts);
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
  deriveModelsUrl,
  syncAllStoredCustomProviders,
  createKeysHandlers,
  register,
};
