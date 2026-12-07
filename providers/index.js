// 注册表：五个 provider 的统一入口。
// 每个 provider 模块导出 { id, label, keyEnv?, modelEnv?, chat, getApiKey?,
//   supportsToolCalls?, getAvailability?, replayAssistant? }。
// hasKey / getProviderStatus / availabilityOf 都是异步：GPT 走 Codex CLI 时
// 要问 `codex login status`，没法同步给出「有没有 key」。
const env = require('./env');
const { createOpenAICompatibleProvider } = require('./chat-completions');
const qoderReviewer = require('../workers/qoder');
const codebuddyReviewer = require('../workers/codebuddy');
const zhipuReviewer = require('./zhipu');
const kiroReviewer = require('../workers/kiro');
const autoclawReviewer = require('../workers/autoclaw');
const copilotReviewer = require('../workers/copilot');
const dshWorker = require('../workers/dsh');

const providers = {
  deepseek: require('./deepseek'),
  openai: require('./openai'),
  kimi: require('./kimi'),
  gemini: require('./gemini'),
  doubao: require('./doubao'),
  qwen: require('./qwen'),
};

const cliReviewers = {
  qoder: qoderReviewer.defaultInstance,
  codebuddy: codebuddyReviewer.defaultInstance,
  zhipu: zhipuReviewer.defaultInstance,
  kiro: kiroReviewer.defaultInstance,
  autoclaw: autoclawReviewer.defaultInstance,
  copilot: copilotReviewer.defaultInstance,
};

const IDS = Object.keys(providers);
const CLI_REVIEWER_IDS = Object.keys(cliReviewers);
const customOpenAICompatProviders = new Map();
const customPresetsMod = require('./custom-presets');

// X3 ②：汇总各内置 provider 与自定义预设的模型上下文窗口（token），供按窗口占比决定压缩时机。
function buildAggregatedModelContextWindows() {
  const out = {};
  const addMap = (m) => {
    if (!m || typeof m !== 'object') return;
    for (const [k, v] of Object.entries(m)) {
      if (typeof k === 'string' && k.trim() && Number.isFinite(v) && v > 0) {
        out[k.trim().toLowerCase()] = Math.floor(v);
      }
    }
  };
  for (const p of Object.values(providers)) {
    addMap(p && p.MODEL_CONTEXT_WINDOWS);
  }
  addMap(zhipuReviewer && zhipuReviewer.MODEL_CONTEXT_WINDOWS);
  if (customPresetsMod && Array.isArray(customPresetsMod.CUSTOM_PROVIDER_PRESETS)) {
    for (const preset of customPresetsMod.CUSTOM_PROVIDER_PRESETS) {
      if (!preset || !Array.isArray(preset.models)) continue;
      for (const m of preset.models) {
        if (m && typeof m.id === 'string' && m.id.trim() && Number.isFinite(m.contextWindow) && m.contextWindow > 0) {
          out[m.id.trim().toLowerCase()] = Math.floor(m.contextWindow);
        }
      }
    }
  }
  return Object.freeze(out);
}

const MODEL_CONTEXT_WINDOWS = buildAggregatedModelContextWindows();

function lookupContextWindowInMap(mapObj, modelKey) {
  if (!mapObj || typeof mapObj !== 'object' || !modelKey) return null;
  if (Number.isFinite(mapObj[modelKey]) && mapObj[modelKey] > 0) return Math.floor(mapObj[modelKey]);
  for (const [k, v] of Object.entries(mapObj)) {
    if (String(k || '').trim().toLowerCase() === modelKey && Number.isFinite(v) && v > 0) {
      return Math.floor(v);
    }
  }
  return null;
}

// 查询模型上下文窗口（token）。按「显式 provider 实例方法/表 → provider 实例单值 → 对应内置 provider 表 → 汇总表」查找；
// 查不到返回 null（调用方退回固定阈值）。
function getModelContextWindow(providerId, model, providerInstance = null) {
  const pid = typeof providerId === 'string' ? providerId.trim().toLowerCase() : '';
  const rawModel = typeof model === 'string' ? model.trim() : '';
  const inst = providerInstance || (pid === 'zhipu' ? zhipuReviewer.defaultToolChat : getProvider(pid));

  const effectiveModel = rawModel || (inst && typeof inst.DEFAULT_MODEL === 'string' ? inst.DEFAULT_MODEL.trim() : '');
  const modelKey = effectiveModel.toLowerCase();

  if (inst) {
    if (typeof inst.getContextWindow === 'function') {
      try {
        const w = inst.getContextWindow(effectiveModel);
        if (Number.isFinite(w) && w > 0) return Math.floor(w);
      } catch (_) {}
    }
    const fromInstMap = lookupContextWindowInMap(inst.MODEL_CONTEXT_WINDOWS, modelKey);
    if (fromInstMap) return fromInstMap;
    if (Number.isFinite(inst.contextWindow) && inst.contextWindow > 0) {
      return Math.floor(inst.contextWindow);
    }
  }

  if (!modelKey) return null;

  const builtIn = pid === 'zhipu' ? zhipuReviewer : providers[pid];
  if (builtIn && builtIn.MODEL_CONTEXT_WINDOWS) {
    const hit = lookupContextWindowInMap(builtIn.MODEL_CONTEXT_WINDOWS, modelKey);
    if (hit) return hit;
  }

  if (Number.isFinite(MODEL_CONTEXT_WINDOWS[modelKey]) && MODEL_CONTEXT_WINDOWS[modelKey] > 0) {
    return MODEL_CONTEXT_WINDOWS[modelKey];
  }

  return null;
}

function registerCustomOpenAICompatibleProvider(spec) {
  const provider = (spec && typeof spec.projectChat === 'function' && typeof spec.id === 'string')
    ? spec
    : createOpenAICompatibleProvider(spec);
  if (!provider || !provider.id || providers[provider.id] || cliReviewers[provider.id]) {
    return { ok: false, error: 'INVALID_CUSTOM_PROVIDER', detail: `自定义 provider id 不可用或与内置冲突：${provider && provider.id}` };
  }
  customOpenAICompatProviders.set(provider.id, provider);
  return { ok: true, id: provider.id, provider };
}

function unregisterCustomOpenAICompatibleProvider(id) {
  if (typeof id !== 'string' || !id.trim()) return { ok: false, removed: false };
  return { ok: true, removed: customOpenAICompatProviders.delete(id.trim()) };
}

function getCustomProvider(id) {
  if (typeof id !== 'string') return null;
  return customOpenAICompatProviders.get(id.trim()) || null;
}

function listCustomProviders() {
  return [...customOpenAICompatProviders.values()];
}

function getProvider(id) {
  return providers[id] || customOpenAICompatProviders.get(id) || null;
}

// 内置 API 写手专用 provider 查找：支持 deepseek、kimi、doubao、gemini、zhipu 及自定义 OpenAI 兼容接入。
// 智谱返回支持工具调用的 defaultToolChat，不影响纯文本复核 defaultInstance。
function getApiWriterProvider(id) {
  if (typeof id !== 'string') return null;
  const key = id.trim();
  if (!key) return null;
  if (key === 'zhipu') return zhipuReviewer.defaultToolChat;
  if (providers[key]) return providers[key];
  if (customOpenAICompatProviders.has(key)) return customOpenAICompatProviders.get(key);
  return null;
}

function getReviewerProvider(id) {
  return providers[id] || cliReviewers[id] || null;
}

function isValidId(id) {
  return Boolean(providers[id]);
}

// 某个 provider 的可用性：{ authKind: 'apiKey'|'cli', available: true|false|null, error? }。
// 有 getAvailability 的（openai）走它；否则按 apiKey 判断。
async function availabilityOf(id) {
  if (id === 'zhipu' && cliReviewers.zhipu && typeof cliReviewers.zhipu.getProjectAvailability === 'function') {
    return cliReviewers.zhipu.getProjectAvailability(null);
  }
  const p = providers[id] || customOpenAICompatProviders.get(id);
  if (!p) return { authKind: 'apiKey', available: false };
  if (typeof p.getAvailability === 'function') {
    return p.getAvailability();
  }
  if (typeof p.getProjectAvailability === 'function') {
    return p.getProjectAvailability(null);
  }
  return { authKind: 'apiKey', available: env.hasKey(p.keyEnv) };
}

// hasKey(provider)：provider 是否可用（GPT = CLI 已登录）。异步。
async function hasKey(id = 'deepseek') {
  const a = await availabilityOf(id);
  return a.available === true;
}

// 全部 provider 状态（异步）。返回 { id, label, authKind, availability, error?, keyEnv?, hasKey }。
// availability = ready | unavailable | unknown（§IPC）；hasKey 兼容旧界面布尔。
async function getProviderStatus() {
  const out = [];
  for (const id of IDS) {
    const p = providers[id];
    const a = await availabilityOf(id);
    const availability =
      a.available === true ? 'ready' : a.available === false ? 'unavailable' : 'unknown';
    const item = { id, label: p.label, authKind: a.authKind, availability };
    if (a.error) item.error = a.error;
    if (a.authKind === 'apiKey') item.keyEnv = p.keyEnv;
    item.hasKey = a.available === true;
    out.push(item);
  }
  return out;
}

// 项目专用可用性探测：不触发 providers/env.js 的 .env 兜底，仅取宿主注入配置或 process.env（GPT 与 CLI 复核走无副作用检测）。
async function projectAvailabilityOf(id, hostConfigMap = null) {
  const hostCfg = hostConfigMap && typeof hostConfigMap === 'object' ? hostConfigMap[id] : null;
  if (cliReviewers[id]) {
    const rev = cliReviewers[id];
    if ((id === 'autoclaw' || id === 'zhipu') && typeof rev.getProjectAvailability === 'function') {
      return rev.getProjectAvailability(hostCfg);
    }
    if (typeof rev.getAvailability === 'function') {
      return rev.getAvailability();
    }
    return { authKind: rev.authKind || 'cli', available: false, error: 'CLI_NOT_FOUND' };
  }
  const p = providers[id] || customOpenAICompatProviders.get(id);
  if (!p) return { authKind: 'apiKey', available: false };
  if (id === 'openai') {
    if (typeof p.getCliAvailability === 'function') return p.getCliAvailability();
    return { authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' };
  }
  if (typeof p.getProjectAvailability === 'function') {
    return p.getProjectAvailability(hostCfg);
  }
  const injected = hostCfg && typeof hostCfg.apiKey === 'string' && hostCfg.apiKey.trim();
  const fromEnv = p.keyEnv && typeof process.env[p.keyEnv] === 'string' && process.env[p.keyEnv].trim();
  return { authKind: 'apiKey', available: Boolean(injected || fromEnv) };
}

function formatReviewerStatusText(a, availability) {
  if (a && typeof a.statusText === 'string' && a.statusText.trim()) {
    return a.statusText.trim();
  }
  if (availability === 'ready') return '已就绪';
  if (availability === 'unknown') return '状态未知';
  if (a && a.error === 'CLI_NOT_FOUND') return '未安装';
  if (a && a.error === 'UNCONFIGURED') return '未配置';
  if (a && a.error === 'AUTH') return '未登录';
  if (a && a.error === 'GATEWAY_OFFLINE') return '网关未启动';
  if (a && a.error === 'ENDPOINT_DISABLED') return '端点未启用';
  return '不可用';
}

async function getCliReviewerStatus({
  codebuddyModel = codebuddyReviewer.DEFAULT_MODEL,
  zhipuModel = zhipuReviewer.DEFAULT_MODEL,
  hostConfigMap = null,
} = {}) {
  const out = [];
  for (const id of CLI_REVIEWER_IDS) {
    const rev = cliReviewers[id];
    let a;
    try {
      if (id === 'autoclaw') {
        const acCfg = hostConfigMap && typeof hostConfigMap === 'object' ? hostConfigMap.autoclaw : null;
        a = await rev.getProjectAvailability(acCfg);
      } else if (id === 'zhipu') {
        const zpCfg = hostConfigMap && typeof hostConfigMap === 'object' ? hostConfigMap.zhipu : null;
        a = await rev.getProjectAvailability(zpCfg);
      } else {
        a = await rev.getAvailability();
      }
    } catch (_) {
      a = { authKind: rev.authKind || 'cli', available: null, error: null };
    }
    const availability =
      a && a.available === true ? 'ready' : a && a.available === false ? 'unavailable' : 'unknown';
    const item = {
      id,
      label: rev.label,
      authKind: (a && a.authKind) || rev.authKind || 'cli',
      availability,
      hasKey: availability === 'ready',
      role: 'reviewer',
    };
    if (a && a.error) item.error = a.error;
    item.statusText = formatReviewerStatusText(a, availability);
    if (id === 'codebuddy') {
      item.model = codebuddyModel || codebuddyReviewer.DEFAULT_MODEL;
      item.vendor = codebuddyReviewer.getCodeBuddyModelVendor(item.model);
    } else if (id === 'zhipu') {
      item.model = zhipuModel || zhipuReviewer.DEFAULT_MODEL;
      item.vendor = zhipuReviewer.DEFAULT_FAMILY;
    } else if (id === 'qoder') {
      item.model = qoderReviewer.DEFAULT_MODEL;
      item.vendor = qoderReviewer.DEFAULT_FAMILY;
    } else if (id === 'kiro') {
      item.model = kiroReviewer.DEFAULT_MODEL;
      item.vendor = kiroReviewer.DEFAULT_FAMILY;
    } else if (id === 'autoclaw') {
      const acCfg = hostConfigMap && typeof hostConfigMap === 'object' ? hostConfigMap.autoclaw : null;
      item.model = (acCfg && acCfg.model) || autoclawReviewer.DEFAULT_MODEL;
      item.vendor = autoclawReviewer.DEFAULT_FAMILY;
    } else if (id === 'copilot') {
      item.model = copilotReviewer.DEFAULT_MODEL;
      item.vendor = copilotReviewer.DEFAULT_FAMILY;
    }
    out.push(item);
  }
  return out;
}

// 备用写手可用性检测（仅展示状态，不启用写手资格）。
async function getBackupWriterStatus() {
  let a;
  try {
    a = await dshWorker.getDshAvailability();
  } catch (_) {
    a = { authKind: 'cli', available: null, error: null, statusText: '状态未知', danglingSymlink: false };
  }
  const availability =
    a && a.available === true ? 'ready' : a && a.available === false ? 'unavailable' : 'unknown';
  return [
    {
      id: dshWorker.ID,
      label: dshWorker.LABEL,
      authKind: 'cli',
      availability,
      hasKey: false,
      role: 'backup_writer',
      writerEnabled: false,
      vendor: dshWorker.VENDOR,
      danglingSymlink: Boolean(a && a.danglingSymlink),
      source: (a && a.source) || null,
      ...(a && a.version ? { version: a.version } : {}),
      ...(a && a.error ? { error: a.error } : {}),
      statusText: formatReviewerStatusText(a, availability),
    },
  ];
}

async function getProjectProviderStatus(hostConfigMap = null) {
  const out = [];
  for (const id of IDS) {
    const p = providers[id];
    const a = await projectAvailabilityOf(id, hostConfigMap);
    const availability =
      a.available === true ? 'ready' : a.available === false ? 'unavailable' : 'unknown';
    const item = { id, label: p.label, authKind: a.authKind, availability };
    if (a.error) item.error = a.error;
    if (a.authKind === 'apiKey') item.keyEnv = p.keyEnv;
    item.hasKey = a.available === true;
    out.push(item);
  }
  return out;
}

// 供主进程在派发/复核时显式读取普通模式已加载的 DeepSeek/Kimi 配置作为 hostConfigMap 注入项目复核。
// 注意：projectAvailabilityOf / getProjectProviderStatus 本身不调用本函数，仍保持「绝不自行读 .env 兜底」；
// 只有主进程显式调用并注入后，key 才留在主进程内的 HTTP 请求里，绝不写进 process.env、子进程、日志或 renderer。
function loadHostReviewerConfig(envMod = env, { secretStore = null } = {}) {
  const out = {};
  const dsKey = envMod.get('DEEPSEEK_API_KEY');
  if (dsKey) {
    const dsCfg = { apiKey: dsKey };
    const dsUrl = envMod.get('DEEPSEEK_BASE_URL');
    if (dsUrl) dsCfg.baseUrl = dsUrl;
    out.deepseek = dsCfg;
  }
  const kimiKey = envMod.get('MOONSHOT_API_KEY');
  if (kimiKey) {
    const kimiCfg = { apiKey: kimiKey };
    const kimiUrl = envMod.get('MOONSHOT_BASE_URL');
    if (kimiUrl) kimiCfg.baseUrl = kimiUrl;
    const kimiModel = envMod.get('MOONSHOT_MODEL');
    if (kimiModel) kimiCfg.model = kimiModel;
    out.kimi = kimiCfg;
  }
  // 豆包纯文本复核（R8-A4 ① 入正式池）：仅主进程内存调用方舟接口，绝不进子进程/renderer/日志/磁盘
  const doubaoKey = envMod.get('DOUBAO_API_KEY');
  if (doubaoKey) {
    const dbCfg = { apiKey: doubaoKey };
    const dbUrl = envMod.get('DOUBAO_BASE_URL');
    if (dbUrl) dbCfg.baseUrl = dbUrl;
    const dbModel = envMod.get('DOUBAO_MODEL');
    if (dbModel) dbCfg.model = dbModel;
    out.doubao = dbCfg;
  }
  // 智谱 GLM 纯文本复核（路 A）：仅主进程内存调用 https://open.bigmodel.cn，绝不进子进程/renderer/日志/磁盘
  const zhipuKey = envMod.get('ZHIPU_API_KEY');
  if (zhipuKey) {
    const zpCfg = { apiKey: zhipuKey };
    const zpUrl = envMod.get('ZHIPU_BASE_URL');
    if (zpUrl) zpCfg.baseUrl = zpUrl;
    const zpModel = envMod.get('ZHIPU_MODEL');
    if (zpModel) zpCfg.model = zpModel;
    out.zhipu = zpCfg;
  }
  // Gemini API（内置写手/项目调用）：仅主进程内存调用，绝不进子进程/renderer/日志/磁盘
  const geminiKey = envMod.get('GEMINI_API_KEY');
  if (geminiKey) {
    const gmCfg = { apiKey: geminiKey };
    const gmUrl = envMod.get('GEMINI_BASE_URL');
    if (gmUrl) gmCfg.baseUrl = gmUrl;
    const gmModel = envMod.get('GEMINI_MODEL');
    if (gmModel) gmCfg.model = gmModel;
    out.gemini = gmCfg;
  }
  // OpenAI API（可选）
  const openaiKey = envMod.get('OPENAI_API_KEY');
  if (openaiKey) {
    const oaCfg = { apiKey: openaiKey };
    const oaUrl = envMod.get('OPENAI_BASE_URL');
    if (oaUrl) oaCfg.baseUrl = oaUrl;
    const oaModel = envMod.get('OPENAI_MODEL');
    if (oaModel) oaCfg.model = oaModel;
    out.openai = oaCfg;
  }
  // 千问（阿里云百炼按量 API，B6 ⑦）
  const qwenKey = envMod.get('QWEN_API_KEY') || envMod.get('DASHSCOPE_API_KEY');
  if (qwenKey) {
    const qwCfg = { apiKey: qwenKey };
    const qwUrl = envMod.get('QWEN_BASE_URL');
    if (qwUrl) qwCfg.baseUrl = qwUrl;
    const qwModel = envMod.get('QWEN_MODEL');
    if (qwModel) qwCfg.model = qwModel;
    out.qwen = qwCfg;
  }
  // AutoClaw / OpenClaw 本机网关复核 token（仅主进程内用于 http://127.0.0.1 HTTP 请求，绝不进子进程/renderer/日志）
  const autoclawToken = envMod.get('AUTOCLAW_GATEWAY_TOKEN');
  if (autoclawToken) {
    const acCfg = { apiKey: autoclawToken, token: autoclawToken };
    const acPort = envMod.get('AUTOCLAW_GATEWAY_PORT');
    if (acPort) acCfg.port = acPort;
    const acModel = envMod.get('AUTOCLAW_GATEWAY_MODEL');
    if (acModel) acCfg.model = acModel;
    const acAgentId = envMod.get('AUTOCLAW_GATEWAY_AGENT_ID');
    if (acAgentId) acCfg.agentId = acAgentId;
    out.autoclaw = acCfg;
  }
  // B2：优先叠加主进程 safeStorage 中用户自接的 API Key（旧 .env 继续兜底兼容；测试隔离环境除非显式传入 secretStore 否则不读全局用户目录）
  const isIsolatedTest = process.env.MY_AGENT_TEST_MODE === '1' || Boolean(global.__TEST_MODE__);
  const activeStore = secretStore || (!isIsolatedTest && envMod === env ? require('./secret-store').defaultSecretStore : null);
  if (activeStore && typeof activeStore.getProviderCredential === 'function') {
    for (const id of ['deepseek', 'kimi', 'doubao', 'zhipu', 'gemini', 'openai', 'qwen']) {
      try {
        const cred = activeStore.getProviderCredential(id);
        if (cred && cred.apiKey && cred.source !== 'env') {
          out[id] = {
            ...(id === 'kimi' ? {} : out[id]),
            apiKey: cred.apiKey,
            ...(cred.baseUrl ? { baseUrl: cred.baseUrl } : {}),
            ...(cred.model ? { model: cred.model } : {}),
          };
        }
      } catch (_) {}
    }
  }
  return out;
}

// 供主进程在项目运行结束后写入 Notion 工作日志：沿用与 DeepSeek/Kimi 相同的宿主配置通道。
// key 与 databaseId 仅留在主进程内存调用 api.notion.com，绝不进 renderer、日志、磁盘或任何子进程 env。
function loadHostNotionConfig(envMod = env) {
  const apiKey = envMod.get('NOTION_API_KEY');
  const databaseId = envMod.get('NOTION_DATABASE_ID');
  if (!apiKey && !databaseId) return null;
  return {
    apiKey: apiKey || '',
    databaseId: databaseId || '',
  };
}

module.exports = {
  providers,
  cliReviewers,
  IDS,
  CLI_REVIEWER_IDS,
  getProvider,
  getApiWriterProvider,
  getReviewerProvider,
  registerCustomOpenAICompatibleProvider,
  unregisterCustomOpenAICompatibleProvider,
  getCustomProvider,
  listCustomProviders,
  createOpenAICompatibleProvider,
  isValidId,
  hasKey,
  getProviderStatus,
  getCliReviewerStatus,
  getBackupWriterStatus,
  formatReviewerStatusText,
  availabilityOf,
  projectAvailabilityOf,
  getProjectProviderStatus,
  loadHostReviewerConfig,
  loadHostNotionConfig,
  MODEL_CONTEXT_WINDOWS,
  getModelContextWindow,
  ...require('./secret-store'),
  ...customPresetsMod,
};
