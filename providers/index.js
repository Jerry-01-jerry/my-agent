// 注册表：五个 provider 的统一入口。
// 每个 provider 模块导出 { id, label, keyEnv?, modelEnv?, chat, getApiKey?,
//   supportsToolCalls?, getAvailability?, replayAssistant? }。
// hasKey / getProviderStatus / availabilityOf 都是异步：GPT 走 Codex CLI 时
// 要问 `codex login status`，没法同步给出「有没有 key」。
const env = require('./env');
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

function getProvider(id) {
  return providers[id] || null;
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
  const p = providers[id];
  if (!p) return { authKind: 'apiKey', available: false };
  if (typeof p.getAvailability === 'function') {
    return p.getAvailability();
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
  const p = providers[id];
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
function loadHostReviewerConfig(envMod = env) {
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
  getReviewerProvider,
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
};
