// DeepSeek。把原来 deepseek.js 的逻辑迁到公共 chat-completions 上。
// 模型、端点都可被环境变量或 .env 覆盖；key 只从环境变量或 .env 读（providers/env.js）。
const env = require('./env');
const { chatCompletions } = require('./chat-completions');

const ID = 'deepseek';
const LABEL = 'DeepSeek';
const KEY_ENV = 'DEEPSEEK_API_KEY';
const MODEL_ENV = 'DEEPSEEK_MODEL';
// 完整地址覆盖：兼容本地假服务器（沿用原 deepseek.js 的开关）
const DEFAULT_URL = 'https://api.deepseek.com/chat/completions';
const DEFAULT_MODEL = 'deepseek-flash';
// 模型上下文窗口（token），取自官方文档与 docs/guide/02-keys-and-price.md（2026-12 核对）
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'deepseek-flash': 1000000,
  'deepseek-v4.1-flash': 1000000,
  'deepseek-v4-pro': 1000000,
  'deepseek-chat': 131072,
  'deepseek-reasoner': 131072,
});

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
    : (typeof process.env.DEEPSEEK_BASE_URL === 'string' && process.env.DEEPSEEK_BASE_URL.trim()
      ? process.env.DEEPSEEK_BASE_URL.trim()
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
  const { key, url, model } = getProjectConfig(options.hostConfig);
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

function buildBody(body, options = {}) {
  // deepseek-flash 默认开启思考；分类和普通对话都要显式关掉，
  // 否则分类慢、耗推理 token，且工具循环不回灌 reasoning_content 会 400。
  // 负责人专用路径可通过 options.thinking / options.leaderMode 覆盖模型与推理选项。
  // （旧 deepseek-chat / deepseek-reasoner 已退役，见 docs/api-check.md）
  if (options.thinking !== undefined) {
    if (options.thinking !== null) body.thinking = options.thinking;
  } else if (options.leaderMode) {
    body.thinking = { type: 'enabled' };
  } else {
    body.thinking = { type: 'disabled' };
  }
  if (options.reasoningEffort) {
    body.reasoning_effort = options.reasoningEffort;
  }
  if (Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = options.maxTokens;
  }
}

async function chat(messages, options = {}) {
  return chatCompletions(
    {
      providerId: ID,
      channel: ID,
      url: env.get('DEEPSEEK_BASE_URL') || DEFAULT_URL,
      key: getApiKey(),
      model: env.get(MODEL_ENV) || DEFAULT_MODEL,
      buildBody,
    },
    messages,
    options
  );
}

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
  MODEL_CONTEXT_WINDOWS,
  supportsToolCalls: true,
  chat,
  getApiKey,
  getProjectConfig,
  getProjectAvailability,
  projectChat,
  replayAssistant,
};