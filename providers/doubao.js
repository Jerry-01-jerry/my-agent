// 豆包（火山引擎方舟）。OpenAI 兼容接口。
// 方舟文档里的 ARK_API_KEY 对应本项目的 DOUBAO_API_KEY。
const env = require('./env');
const { chatCompletions, ErrorCode } = require('./chat-completions');

const ID = 'doubao';
const LABEL = '豆包';
const KEY_ENV = 'DOUBAO_API_KEY';
const MODEL_ENV = 'DOUBAO_MODEL';
const DEFAULT_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
// 方舟要求填「已开通、支持流式函数调用」的模型 ID 或推理接入点 ID（ep-xxx）。
// 账户里没有的话在 .env 用 DOUBAO_MODEL 覆盖成自己开通的。
const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260915';
// 模型上下文窗口（token），取自火山引擎方舟模型规格
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'doubao-seed-2-1-pro-260915': 262144,
  'doubao-seed-2-1-pro': 262144,
  'doubao-seed-2-1-turbo': 262144,
});

function getApiKey() {
  return env.get(KEY_ENV);
}

// 项目专用配置读取（R8-A4 ①）：仅取宿主注入配置或进程环境变量，
// 严禁触发 providers/env.js 的 .env 兜底（同 deepseek/kimi 的 projectChat 模式）。
function getProjectConfig(hostConfig = null) {
  const cfg = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim()
    ? cfg.apiKey.trim()
    : (typeof process.env[KEY_ENV] === 'string' ? process.env[KEY_ENV].trim() : '');
  const rawUrl = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()
    ? cfg.baseUrl.trim()
    : (typeof process.env.DOUBAO_BASE_URL === 'string' && process.env.DOUBAO_BASE_URL.trim()
      ? process.env.DOUBAO_BASE_URL.trim()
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
  return chatCompletions(
    { providerId: ID, channel: ID, url, key, model, buildBody },
    messages,
    options
  );
}

function buildBody(body) {
  // Seed 系列默认思考行为官方未写死（docs/api-check.md「未确认」项），
  // 短文案 / 工具场景显式关闭，避免推理 token 拖慢和回灌要求不确定。
  body.thinking = { type: 'disabled' };
}

async function chat(messages, options = {}) {
  return chatCompletions(
    {
      providerId: ID,
      channel: ID,
      url: env.get('DOUBAO_BASE_URL') || DEFAULT_URL,
      key: getApiKey(),
      model: env.get(MODEL_ENV) || DEFAULT_MODEL,
      buildBody,
    },
    messages,
    options
  );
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
};