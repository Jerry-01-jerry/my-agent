'use strict';
// B2：用户自接 API 密钥与自定义 OpenAI 兼容配置加密存储（Electron safeStorage + .env 兼容）
//
// 安全与红线：
// ① 在 Electron 主进程中使用 safeStorage.encryptString/decryptString 加密落盘，文件权限 0600，绝不放项目目录；
// ② 界面列表只返回末 4 位掩码（••••1234），绝不向渲染进程回传明文 key；
// ③ 旧 .env 仍可用作兼容兜底（safeStorage 优先于 .env）；
// ④ 自定义 OpenAI 兼容接入：只许 https://、拒绝重定向（redirect: 'error'）、须声明厂商、非官方域名标「自定义（厂商未核实）」且 countsAsCrossVendor = false（不算异厂）；
// ⑤ 同时导出通用加密存取接口（setSecret/getSecret/deleteSecret）供 D1 等后续模块复用。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCustomProviderPresetInput } = require('./custom-presets');

const BUILTIN_API_PROVIDERS = Object.freeze([
  { id: 'deepseek', label: 'DeepSeek', vendor: 'deepseek', keyEnv: 'DEEPSEEK_API_KEY', modelEnv: 'DEEPSEEK_MODEL', baseUrlEnv: 'DEEPSEEK_BASE_URL', defaultModel: 'deepseek-v4.1-flash' },
  { id: 'kimi', label: 'Kimi（月之暗面）', vendor: 'kimi', keyEnv: 'MOONSHOT_API_KEY', modelEnv: 'MOONSHOT_MODEL', baseUrlEnv: 'MOONSHOT_BASE_URL', defaultModel: 'kimi-k2-0905-preview' },
  { id: 'doubao', label: '豆包（火山方舟）', vendor: 'doubao', keyEnv: 'DOUBAO_API_KEY', modelEnv: 'DOUBAO_MODEL', baseUrlEnv: 'DOUBAO_BASE_URL', defaultModel: 'doubao-seed-2.0' },
  { id: 'zhipu', label: '智谱 GLM', vendor: 'zhipu', keyEnv: 'ZHIPU_API_KEY', modelEnv: 'ZHIPU_MODEL', baseUrlEnv: 'ZHIPU_BASE_URL', defaultModel: 'glm-5' },
  { id: 'gemini', label: 'Google Gemini', vendor: 'gemini', keyEnv: 'GEMINI_API_KEY', modelEnv: 'GEMINI_MODEL', baseUrlEnv: 'GEMINI_BASE_URL', defaultModel: 'gemini-2.5-pro' },
  { id: 'openai', label: 'OpenAI (GPT)', vendor: 'openai', keyEnv: 'OPENAI_API_KEY', modelEnv: 'OPENAI_MODEL', baseUrlEnv: 'OPENAI_BASE_URL', defaultModel: 'gpt-5.2-codex' },
]);

const BUILTIN_PROVIDER_MAP = new Map(BUILTIN_API_PROVIDERS.map((p) => [p.id, p]));

// 官方 API 域名白名单：只有官方域名才算「厂商已核实」并可参与异厂复核；第三方中转一律标未核实且不算异厂。
const OFFICIAL_VENDOR_DOMAINS = Object.freeze({
  deepseek: Object.freeze(['api.deepseek.com']),
  openai: Object.freeze(['api.openai.com']),
  kimi: Object.freeze(['api.moonshot.cn', 'api.moonshot.ai']),
  doubao: Object.freeze(['ark.cn-beijing.volces.com', 'ark.cn-beijing.volcengineapi.com']),
  gemini: Object.freeze(['generativelanguage.googleapis.com']),
  zhipu: Object.freeze(['open.bigmodel.cn', 'api.z.ai']),
  anthropic: Object.freeze(['api.anthropic.com']),
  alibaba: Object.freeze(['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com']),
  tencent: Object.freeze(['api.hunyuan.cloud.tencent.com']),
  minimax: Object.freeze(['api.minimax.chat', 'api.minimaxi.com', 'api.minimax.io']),
  stepfun: Object.freeze(['api.stepfun.com']),
});

// 接入向导数据（供设置页/引导页直接渲染；价格档标注核对日期 2026-12-03）
const PROVIDER_ONBOARDING_GUIDE = Object.freeze([
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'deepseek',
    applyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
    priceTier: '极省',
    priceNote: '按量计费，约 ¥2/百万输入、¥8/百万输出（缓存命中更低；2026-12-03 核对）',
    recommendedFor: '日常默认主力写手与负责人，性价比最高，支持官方余额查询',
    defaultModel: 'deepseek-v4.1-flash',
    keyPlaceholder: 'sk-...',
    supportsOfficialBalance: true,
    checkedAt: '2026-12-03',
  },
  {
    id: 'kimi',
    name: 'Kimi（月之暗面）',
    vendor: 'kimi',
    applyUrl: 'https://platform.moonshot.cn/console/api-keys',
    docsUrl: 'https://platform.moonshot.cn/docs/',
    priceTier: '实惠',
    priceNote: '按量计费，支持官方余额查询（建议搭配 25 秒调用间隔防限速；2026-12-03 核对）',
    recommendedFor: '长文本阅读、异厂独立复核、盲测员与第二写手',
    defaultModel: 'kimi-k2-0905-preview',
    keyPlaceholder: 'sk-...',
    supportsOfficialBalance: true,
    checkedAt: '2026-12-03',
  },
  {
    id: 'doubao',
    name: '豆包（火山方舟）',
    vendor: 'doubao',
    applyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    docsUrl: 'https://www.volcengine.com/docs/82379',
    priceTier: '极省',
    priceNote: '按量计费，新账号通常有免费额度；无官方余额接口，按本地计数估算（2026-12-03 核对）',
    recommendedFor: '中文文案、异厂复核与低成本写手',
    defaultModel: 'doubao-seed-2.0',
    keyPlaceholder: 'ark-... 或 UUID',
    supportsOfficialBalance: false,
    checkedAt: '2026-12-03',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    vendor: 'zhipu',
    applyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    docsUrl: 'https://open.bigmodel.cn/dev/api',
    priceTier: '含免费档',
    priceNote: '部分 Flash/生图草稿模型提供免费额度；无官方余额接口，按本地计数估算（2026-12-03 核对）',
    recommendedFor: '低成本复核、写手与免费配图草稿',
    defaultModel: 'glm-5',
    keyPlaceholder: 'id.secret',
    supportsOfficialBalance: false,
    checkedAt: '2026-12-03',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    vendor: 'gemini',
    applyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    priceTier: '含免费档 / 按量',
    priceNote: 'AI Studio 提供一定免费速率额度，付费按美元计费；本地估算（2026-12-03 核对）',
    recommendedFor: '视觉看图检查网页截图、多模态理解与联网搜索',
    defaultModel: 'gemini-2.5-pro',
    keyPlaceholder: 'AIza...',
    supportsOfficialBalance: false,
    checkedAt: '2026-12-03',
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT)',
    vendor: 'openai',
    applyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://platform.openai.com/docs',
    priceTier: '高配',
    priceNote: '美元按量计费（或通过 ChatGPT Plus/Pro 登录走套餐额度）；本地估算（2026-12-03 核对）',
    recommendedFor: '复杂架构方案规划（apply_patch 原生支持）与高质量代码修改',
    defaultModel: 'gpt-5.2-codex',
    keyPlaceholder: 'sk-proj-...',
    supportsOfficialBalance: false,
    checkedAt: '2026-12-03',
  },
]);

function maskLast4(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function resolveDefaultSecretsPath() {
  if (typeof process.env.MY_AGENT_SECRETS_PATH === 'string' && process.env.MY_AGENT_SECRETS_PATH.trim()) {
    return path.resolve(process.env.MY_AGENT_SECRETS_PATH.trim());
  }
  try {
    if (process.versions && process.versions.electron) {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.getPath === 'function') {
        const ud = electron.app.getPath('userData');
        if (typeof ud === 'string' && ud.trim()) {
          return path.join(ud, 'secrets.enc.json');
        }
      }
    }
  } catch (_) {}
  return path.join(os.homedir(), '.my-agent', 'secrets.enc.json');
}

function resolveElectronSafeStorage(override = null) {
  if (override && typeof override.encryptString === 'function' && typeof override.decryptString === 'function') {
    return override;
  }
  try {
    if (process.versions && process.versions.electron) {
      const electron = require('electron');
      if (electron && electron.safeStorage && typeof electron.safeStorage.isEncryptionAvailable === 'function') {
        if (electron.safeStorage.isEncryptionAvailable()) {
          return electron.safeStorage;
        }
      }
    }
  } catch (_) {}
  return null;
}

function encryptField(plaintext, safeStorageImpl) {
  const text = String(plaintext || '');
  if (safeStorageImpl && (!safeStorageImpl.isEncryptionAvailable || safeStorageImpl.isEncryptionAvailable())) {
    const buf = safeStorageImpl.encryptString(text);
    return {
      enc: 'safeStorage',
      data: Buffer.from(buf).toString('base64'),
    };
  }
  return {
    enc: 'plain-0600',
    data: text,
  };
}

function decryptField(record, safeStorageImpl) {
  if (!record || typeof record !== 'object') return '';
  if (record.enc === 'safeStorage') {
    if (!safeStorageImpl) return '';
    try {
      const buf = Buffer.from(String(record.data || ''), 'base64');
      return safeStorageImpl.decryptString(buf);
    } catch (_) {
      return '';
    }
  }
  if (record.enc === 'plain-0600' && typeof record.data === 'string') {
    return record.data;
  }
  return '';
}

function classifyCustomVendorEndpoint(baseUrl, declaredVendor) {
  const vendor = String(declaredVendor || '').trim().toLowerCase();
  const rawUrl = String(baseUrl || '').trim();
  if (!rawUrl) {
    return { ok: false, error: 'INVALID_URL', detail: '请填写接口地址，或在上方选一个常见厂商预设自动填入。' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return { ok: false, error: 'INVALID_URL', detail: '接口地址格式不对，请填写以 https:// 开头的完整地址（例如 https://api.minimaxi.com/v1）。' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'HTTPS_REQUIRED', detail: '接口地址必须以 https:// 开头，暂不支持不安全的 http://。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'INVALID_URL', detail: '接口地址里不要带账号或密码。' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'INVALID_URL', detail: '接口地址后面不要带 ? 参数或 # 锚点。' };
  }
  if (!vendor || !/^[a-z0-9_-]{2,32}$/.test(vendor)) {
    return { ok: false, error: 'VENDOR_REQUIRED', detail: '请选择所属厂商（选常见厂商预设会自动填好）。' };
  }

  const host = parsed.hostname.toLowerCase();
  const officialList = OFFICIAL_VENDOR_DOMAINS[vendor] || [];
  const vendorVerified = officialList.includes(host);

  return {
    ok: true,
    normalizedUrl: parsed.href,
    hostname: host,
    declaredVendor: vendor,
    vendorVerified,
    badgeLabel: vendorVerified ? '官方域名已核实' : '自定义（厂商未核实）',
    // 非官方域名一律不算异厂（防止把套壳中转误当独立异厂复核）
    countsAsCrossVendor: vendorVerified,
  };
}

function slugifyCustomId(raw, existingIds = new Set()) {
  let base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!base || BUILTIN_PROVIDER_MAP.has(base)) {
    base = `custom-${base || crypto.randomBytes(3).toString('hex')}`;
  }
  let id = base;
  let n = 2;
  while (existingIds.has(id) && n < 100) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

function createSecretStore({
  storePath = null,
  safeStorageImpl = null,
  envMod = null,
} = {}) {
  const getPath = () => (typeof storePath === 'function' ? storePath() : (storePath || resolveDefaultSecretsPath()));
  const getSafeStorage = () => resolveElectronSafeStorage(safeStorageImpl);
  const getEnvMod = () => envMod || require('./env');

  function readRawStore() {
    const p = getPath();
    try {
      if (!fs.existsSync(p)) {
        return { version: 1, providers: {}, customProviders: [], secrets: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        version: 1,
        providers: parsed && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers) ? parsed.providers : {},
        customProviders: Array.isArray(parsed && parsed.customProviders) ? parsed.customProviders : [],
        secrets: parsed && typeof parsed.secrets === 'object' && !Array.isArray(parsed.secrets) ? parsed.secrets : {},
      };
    } catch (_) {
      return { version: 1, providers: {}, customProviders: [], secrets: {} };
    }
  }

  function writeRawStore(data) {
    const p = getPath();
    const dir = path.dirname(p);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      providers: data.providers || {},
      customProviders: data.customProviders || [],
      secrets: data.secrets || {},
    }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, p);
    try { fs.chmodSync(p, 0o600); } catch (_) {}
  }

  // 通用加密键值接口（供 D1 ChatGPT 令牌等复用）
  function setSecret(key, value) {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return { ok: false, error: 'INVALID_ARGS', detail: 'secret key 不能为空。' };
    const val = typeof value === 'string' ? value : '';
    const store = readRawStore();
    const ss = getSafeStorage();
    store.secrets[k] = {
      ...encryptField(val, ss),
      updatedAt: Date.now(),
    };
    writeRawStore(store);
    return { ok: true, encrypted: Boolean(ss), masked: maskLast4(val) };
  }

  function getSecret(key) {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return '';
    const store = readRawStore();
    return decryptField(store.secrets[k], getSafeStorage());
  }

  function deleteSecret(key) {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return { ok: false, error: 'INVALID_ARGS', detail: 'secret key 不能为空。' };
    const store = readRawStore();
    delete store.secrets[k];
    writeRawStore(store);
    return { ok: true };
  }

  function hasSecret(key) {
    return Boolean(getSecret(key));
  }

  // 内置厂商 API key 读取（safeStorage 优先，旧 .env 兼容兜底）
  function getProviderCredential(providerId) {
    const id = String(providerId || '').trim().toLowerCase();
    const spec = BUILTIN_PROVIDER_MAP.get(id);
    if (!spec) return null;
    const store = readRawStore();
    const entry = store.providers[id];
    const ss = getSafeStorage();
    if (entry && entry.keyEnc) {
      const decrypted = decryptField(entry.keyEnc, ss);
      if (decrypted) {
        return {
          providerId: id,
          apiKey: decrypted,
          model: entry.model || undefined,
          baseUrl: entry.baseUrl || (id === 'kimi' ? require('./kimi').SETTINGS_DEFAULT_URL : undefined),
          source: entry.keyEnc.enc === 'safeStorage' ? 'safeStorage' : 'stored',
        };
      }
    }
    const envReader = getEnvMod();
    const envKey = typeof envReader.get === 'function' ? envReader.get(spec.keyEnv) : '';
    if (envKey) {
      const envModel = spec.modelEnv && typeof envReader.get === 'function' ? envReader.get(spec.modelEnv) : '';
      const envUrl = spec.baseUrlEnv && typeof envReader.get === 'function' ? envReader.get(spec.baseUrlEnv) : '';
      return {
        providerId: id,
        apiKey: envKey,
        ...(envModel ? { model: envModel } : {}),
        ...(envUrl ? { baseUrl: envUrl } : {}),
        source: 'env',
      };
    }
    return null;
  }

  function setProviderKey({ providerId, apiKey, model = '', baseUrl = '' } = {}) {
    const id = String(providerId || '').trim().toLowerCase();
    const spec = BUILTIN_PROVIDER_MAP.get(id);
    if (!spec) {
      return { ok: false, error: 'UNKNOWN_PROVIDER', detail: `未知的内置厂商：${providerId}` };
    }
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) {
      return { ok: false, error: 'INVALID_ARGS', detail: 'API Key 不能为空。' };
    }
    if (baseUrl && typeof baseUrl === 'string' && baseUrl.trim()) {
      let parsed;
      try { parsed = new URL(baseUrl.trim()); } catch (_) {
        return { ok: false, error: 'INVALID_URL', detail: 'baseUrl 格式非法。' };
      }
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'HTTPS_REQUIRED', detail: 'baseUrl 必须使用 https://。' };
      }
    }
    const store = readRawStore();
    const ss = getSafeStorage();
    store.providers[id] = {
      keyEnc: encryptField(key, ss),
      last4: maskLast4(key),
      model: typeof model === 'string' && model.trim() ? model.trim() : undefined,
      baseUrl: typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : undefined,
      updatedAt: Date.now(),
    };
    writeRawStore(store);
    return {
      ok: true,
      provider: {
        id,
        label: spec.label,
        vendor: spec.vendor,
        configured: true,
        source: ss ? 'safeStorage' : 'stored',
        encrypted: Boolean(ss),
        masked: maskLast4(key),
        model: store.providers[id].model || spec.defaultModel,
        baseUrl: store.providers[id].baseUrl || null,
        canDelete: true,
      },
    };
  }

  function deleteProviderKey(providerId) {
    const id = String(providerId || '').trim().toLowerCase();
    const spec = BUILTIN_PROVIDER_MAP.get(id);
    if (!spec) {
      return { ok: false, error: 'UNKNOWN_PROVIDER', detail: `未知的内置厂商：${providerId}` };
    }
    const store = readRawStore();
    delete store.providers[id];
    writeRawStore(store);
    const fallback = getProviderCredential(id);
    return {
      ok: true,
      providerId: id,
      configured: Boolean(fallback),
      source: fallback ? fallback.source : 'none',
      masked: fallback ? maskLast4(fallback.apiKey) : '',
    };
  }

  function addCustomProvider(rawSpec = {}) {
    const spec = resolveCustomProviderPresetInput(rawSpec);
    const name = typeof spec.name === 'string' ? spec.name.trim().slice(0, 80) : '';
    if (!name) return { ok: false, error: 'INVALID_ARGS', detail: '请填写服务名称（或先选一个厂商预设）。' };
    const apiKey = typeof spec.apiKey === 'string' ? spec.apiKey.trim() : '';
    if (!apiKey) return { ok: false, error: 'INVALID_ARGS', detail: '请填写 API Key。' };
    const model = typeof spec.model === 'string' ? spec.model.trim() : '';
    if (!model) return { ok: false, error: 'INVALID_ARGS', detail: '请填写或选择模型名称。' };

    const check = classifyCustomVendorEndpoint(spec.baseUrl, spec.declaredVendor || spec.vendor || spec.family);
    if (!check.ok) return check;

    const store = readRawStore();
    const existingIds = new Set(store.customProviders.map((c) => c.id));
    const id = spec.id && existingIds.has(String(spec.id).trim().toLowerCase()) && spec.allowOverwrite
      ? String(spec.id).trim().toLowerCase()
      : slugifyCustomId(spec.id || name, existingIds);

    const ss = getSafeStorage();
    const record = {
      id,
      name,
      baseUrl: check.normalizedUrl,
      hostname: check.hostname,
      model,
      declaredVendor: check.declaredVendor,
      vendorVerified: check.vendorVerified,
      badgeLabel: check.badgeLabel,
      countsAsCrossVendor: check.countsAsCrossVendor,
      supportsToolCalls: spec.supportsToolCalls !== false,
      keyEnc: encryptField(apiKey, ss),
      last4: maskLast4(apiKey),
      createdAt: Date.now(),
    };
    store.customProviders = store.customProviders.filter((c) => c.id !== id);
    store.customProviders.push(record);
    writeRawStore(store);

    return {
      ok: true,
      customProvider: sanitizeCustomProviderForUi(record),
    };
  }

  function removeCustomProvider(id) {
    const target = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (!target) return { ok: false, error: 'INVALID_ARGS', detail: '缺少自定义接入 id。' };
    const store = readRawStore();
    const before = store.customProviders.length;
    store.customProviders = store.customProviders.filter((c) => c.id !== target);
    if (store.customProviders.length === before) {
      return { ok: false, error: 'NOT_FOUND', detail: `未找到自定义接入：${target}` };
    }
    writeRawStore(store);
    return { ok: true, removedId: target };
  }

  function getCustomProviderCredential(id) {
    const target = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (!target) return null;
    const store = readRawStore();
    const rec = store.customProviders.find((c) => c.id === target);
    if (!rec) return null;
    const apiKey = decryptField(rec.keyEnc, getSafeStorage());
    return {
      id: rec.id,
      name: rec.name,
      baseUrl: rec.baseUrl,
      hostname: rec.hostname,
      model: rec.model,
      declaredVendor: rec.declaredVendor,
      vendorVerified: Boolean(rec.vendorVerified),
      badgeLabel: rec.badgeLabel || (rec.vendorVerified ? '官方域名已核实' : '自定义（厂商未核实）'),
      countsAsCrossVendor: Boolean(rec.countsAsCrossVendor),
      supportsToolCalls: rec.supportsToolCalls !== false,
      apiKey,
    };
  }

  function listCustomProvidersWithSecrets() {
    const store = readRawStore();
    const ss = getSafeStorage();
    return store.customProviders.map((rec) => ({
      id: rec.id,
      name: rec.name,
      baseUrl: rec.baseUrl,
      hostname: rec.hostname,
      model: rec.model,
      declaredVendor: rec.declaredVendor,
      vendorVerified: Boolean(rec.vendorVerified),
      badgeLabel: rec.badgeLabel || (rec.vendorVerified ? '官方域名已核实' : '自定义（厂商未核实）'),
      countsAsCrossVendor: Boolean(rec.countsAsCrossVendor),
      supportsToolCalls: rec.supportsToolCalls !== false,
      apiKey: decryptField(rec.keyEnc, ss),
    }));
  }

  function sanitizeCustomProviderForUi(rec) {
    return {
      id: rec.id,
      name: rec.name,
      baseUrl: rec.baseUrl,
      hostname: rec.hostname,
      model: rec.model,
      declaredVendor: rec.declaredVendor,
      vendorVerified: Boolean(rec.vendorVerified),
      badgeLabel: rec.badgeLabel || (rec.vendorVerified ? '官方域名已核实' : '自定义（厂商未核实）'),
      countsAsCrossVendor: Boolean(rec.countsAsCrossVendor),
      supportsToolCalls: rec.supportsToolCalls !== false,
      configured: Boolean(rec.keyEnc),
      encrypted: Boolean(rec.keyEnc && rec.keyEnc.enc === 'safeStorage'),
      masked: rec.last4 || '••••',
      createdAt: rec.createdAt || null,
    };
  }

  // UI 安全列表：绝不返回明文 key，仅返回末 4 位掩码与来源状态
  function listConfiguredKeys() {
    const store = readRawStore();
    const providers = BUILTIN_API_PROVIDERS.map((spec) => {
      const cred = getProviderCredential(spec.id);
      const storedEntry = store.providers[spec.id];
      return {
        id: spec.id,
        label: spec.label,
        vendor: spec.vendor,
        configured: Boolean(cred && cred.apiKey),
        source: cred ? cred.source : 'none',
        encrypted: Boolean(storedEntry && storedEntry.keyEnc && storedEntry.keyEnc.enc === 'safeStorage'),
        masked: cred ? maskLast4(cred.apiKey) : '',
        model: (cred && cred.model) || spec.defaultModel,
        baseUrl: (cred && cred.baseUrl) || null,
        canDelete: Boolean(storedEntry && storedEntry.keyEnc),
      };
    });
    const customProviders = store.customProviders.map(sanitizeCustomProviderForUi);
    return {
      ok: true,
      encryptionAvailable: Boolean(getSafeStorage()),
      providers,
      customProviders,
    };
  }

  return {
    getStorePath: getPath,
    setSecret,
    getSecret,
    deleteSecret,
    hasSecret,
    getProviderCredential,
    setProviderKey,
    deleteProviderKey,
    addCustomProvider,
    removeCustomProvider,
    getCustomProviderCredential,
    listCustomProvidersWithSecrets,
    listConfiguredKeys,
  };
}

const defaultSecretStore = createSecretStore();

module.exports = {
  BUILTIN_API_PROVIDERS,
  OFFICIAL_VENDOR_DOMAINS,
  PROVIDER_ONBOARDING_GUIDE,
  maskLast4,
  resolveDefaultSecretsPath,
  classifyCustomVendorEndpoint,
  createSecretStore,
  defaultSecretStore,
};
