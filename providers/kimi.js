// Kimi（Moonshot）。OpenAI 兼容接口。
// 思考常开（kimi-k3.1-pro 无关闭开关），多轮必须回灌 reasoning_content，否则 400。
// 国内站 key 不互通国际站：在 .env 配 MOONSHOT_BASE_URL=https://api.moonshot.cn/v1/chat/completions
const env = require('./env');
const { chatCompletions, ErrorCode } = require('./chat-completions');

const ID = 'kimi';
const LABEL = 'Kimi';
const KEY_ENV = 'MOONSHOT_API_KEY';
const MODEL_ENV = 'MOONSHOT_MODEL';
const DEFAULT_URL = 'https://api.moonshot.ai/v1/chat/completions';
const SETTINGS_DEFAULT_URL = 'https://api.moonshot.cn/v1/chat/completions';
const DEFAULT_MODEL = 'kimi-k3.1-pro';
// 模型上下文窗口（token），取自官方定价/文档与 docs/guide/02-keys-and-price.md（kimi-k3.1-pro = 1,048,576）
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'kimi-k3.1-pro': 1048576,
  'kimi-k3': 262144,
  'kimi-k2.5': 262144,
});
// max_tokens 同时覆盖推理和正文，太小会把正文挤没（架构 §2：至少 16000）
const MIN_OUTPUT_TOKENS = 16000;

// 60 秒滑动窗口：记录发起时间；旧单聊照原规则发起但计入窗口，
// 新群聊通过 options.enforceRateLimit 启用每分钟最多 3 次本地限额。
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 3;
// 红线：Kimi 多轮/写手调用间隔 ≥ 25 秒（防止 3次/分钟 限流被瞬间打爆）
const MIN_CALL_INTERVAL_MS = 25 * 1000;
const requestTimestamps = [];
let clock = () => Date.now();

function pruneRateWindow(now, windowMs = RATE_WINDOW_MS) {
  const cutoff = now - windowMs;
  while (requestTimestamps.length > 0 && requestTimestamps[0] <= cutoff) {
    requestTimestamps.shift();
  }
}

function getRateWindowCount(now = clock(), windowMs = RATE_WINDOW_MS) {
  pruneRateWindow(now, windowMs);
  return requestTimestamps.length;
}

function resetRateWindow() {
  requestTimestamps.length = 0;
}

function setClock(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

function getApiKey() {
  return env.get(KEY_ENV);
}

// 项目专用配置读取：仅取宿主注入配置或进程环境变量，严禁触发 providers/env.js 的 .env 兜底。
function getProjectConfig(hostConfig = null) {
  const cfg = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim()
    ? cfg.apiKey.trim()
    : (typeof process.env[KEY_ENV] === 'string' ? process.env[KEY_ENV].trim() : '');
  const rawUrl = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()
    ? cfg.baseUrl.trim()
    : (typeof process.env.MOONSHOT_BASE_URL === 'string' && process.env.MOONSHOT_BASE_URL.trim()
      ? process.env.MOONSHOT_BASE_URL.trim()
      : DEFAULT_URL);
  const rawModel = typeof cfg.model === 'string' && cfg.model.trim()
    ? cfg.model.trim()
    : (typeof process.env[MODEL_ENV] === 'string' && process.env[MODEL_ENV].trim()
      ? process.env[MODEL_ENV].trim()
      : DEFAULT_MODEL);
  return { key: rawKey, url: rawUrl, model: rawModel };
}

function getProjectAvailability(hostConfig = null) {
  const { key } = getProjectConfig(hostConfig);
  return { authKind: 'apiKey', available: Boolean(key) };
}

async function projectChat(messages, options = {}) {
  if (options.signal && options.signal.aborted) {
    return { ok: false, error: ErrorCode.CANCELLED };
  }
  const { key, url, model } = getProjectConfig(options.hostConfig);
  if (!key) {
    return { ok: false, error: ErrorCode.NO_KEY };
  }

  const now = typeof options.now === 'number' ? options.now : clock();
  const windowMs = typeof options.rateWindowMs === 'number' ? options.rateWindowMs : RATE_WINDOW_MS;
  const maxRequests = typeof options.rateLimitMax === 'number' ? options.rateLimitMax : RATE_LIMIT_MAX;

  pruneRateWindow(now, windowMs);
  if (options.enforceRateLimit && requestTimestamps.length >= maxRequests) {
    return {
      ok: false,
      error: ErrorCode.RATE_LIMIT,
      detail: `Kimi 本地限流（${Math.round(windowMs / 1000)} 秒内最多 ${maxRequests} 次）`,
      localRateLimited: true,
    };
  }

  requestTimestamps.push(now);

  return chatCompletions(
    {
      providerId: ID,
      channel: ID,
      url,
      key,
      model,
      buildBody,
    },
    messages,
    options
  );
}

function buildBody(body, options) {
  // 思考常开，默认压低推理投入，省 token 也更快。
  body.reasoning_effort = 'low';
  body.max_tokens = options.maxTokens || MIN_OUTPUT_TOKENS;
}

function getChatModel() {
  return env.get(MODEL_ENV) || DEFAULT_MODEL;
}

async function chat(messages, options = {}) {
  if (options.signal && options.signal.aborted) {
    return { ok: false, error: ErrorCode.CANCELLED };
  }
  const key = getApiKey();
  if (!key) {
    return { ok: false, error: ErrorCode.NO_KEY };
  }

  const now = typeof options.now === 'number' ? options.now : clock();
  const windowMs = typeof options.rateWindowMs === 'number' ? options.rateWindowMs : RATE_WINDOW_MS;
  const maxRequests = typeof options.rateLimitMax === 'number' ? options.rateLimitMax : RATE_LIMIT_MAX;

  pruneRateWindow(now, windowMs);
  if (options.enforceRateLimit && requestTimestamps.length >= maxRequests) {
    return {
      ok: false,
      error: ErrorCode.RATE_LIMIT,
      detail: `Kimi 本地限流（${Math.round(windowMs / 1000)} 秒内最多 ${maxRequests} 次）`,
      localRateLimited: true,
    };
  }

  // 启动即计入窗口：后续失败、取消和多轮工具调用均计入请求次数。
  requestTimestamps.push(now);

  return chatCompletions(
    {
      providerId: ID,
      channel: ID,
      url: env.get('MOONSHOT_BASE_URL') || DEFAULT_URL,
      key,
      model: getChatModel(),
      buildBody,
    },
    messages,
    options
  );
}

// Kimi 连续对话要回灌它自己的完整 assistant 消息，带上 reasoning_content。
// meta.reasoning 是 chat() 从流里攒下来的（见 chat-completions 的 accumulator）。
function replayAssistant(message, meta) {
  if (meta && meta.reasoning) {
    return { ...message, reasoning_content: meta.reasoning };
  }
  return message;
}

module.exports = {
  id: ID,
  label: LABEL,
  keyEnv: KEY_ENV,
  modelEnv: MODEL_ENV,
  DEFAULT_MODEL,
  SETTINGS_DEFAULT_URL,
  MODEL_CONTEXT_WINDOWS,
  RATE_WINDOW_MS,
  RATE_LIMIT_MAX,
  MIN_CALL_INTERVAL_MS,
  supportsToolCalls: true,
  chat,
  getApiKey,
  getChatModel,
  getProjectConfig,
  getProjectAvailability,
  projectChat,
  replayAssistant,
  getRateWindowCount,
  resetRateWindow,
  setClock,
};
