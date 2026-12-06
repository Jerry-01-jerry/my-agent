'use strict';
// 千问（阿里云百炼 DashScope API Key，OpenAI 兼容接口）。
// 约束（B6 ⑦）：
// - 使用阿里云百炼普通按量 API Key（QWEN_API_KEY，兼容 DASHSCOPE_API_KEY）；
// - 拒绝阿里云百炼 Coding Plan 专用 key/端点（条款限官方工具）；
// - 支持工具调用（supportsToolCalls: true）与真实模型回显，接口与 deepseek.js / doubao.js 完全一致。

const env = require('./env');
const { chatCompletions, ErrorCode } = require('./chat-completions');

const ID = 'qwen';
const LABEL = '千问（百炼）';
const FAMILY = 'alibaba';
const KEY_ENV = 'QWEN_API_KEY';
const FALLBACK_KEY_ENV = 'DASHSCOPE_API_KEY';
const MODEL_ENV = 'QWEN_MODEL';
const DEFAULT_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const DEFAULT_MODEL = 'qwen3-coder-plus';
// 模型上下文窗口（token），取自阿里云百炼官方文档
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'qwen3-coder-plus': 1000000,
  'qwen3-max': 262144,
  'qwen-plus': 131072,
});

// 粗估单价（元 / 百万 token：[输入, 输出]），供余额估算展示「本地估算」
const ESTIMATE_RATES_YUAN_PER_M = Object.freeze([2, 8]);

// 接入向导元信息（供设置页/引导页拼接进 PROVIDER_ONBOARDING_GUIDE）
const ONBOARDING_GUIDE = Object.freeze({
  id: ID,
  label: LABEL,
  vendor: FAMILY,
  keyEnv: KEY_ENV,
  fallbackKeyEnv: FALLBACK_KEY_ENV,
  defaultModel: DEFAULT_MODEL,
  applyUrl: 'https://bailian.console.aliyun.com/',
  pricingTier: '按量付费（约 ¥2~¥8 / 百万 token，新客常有免费额度）',
  note: '请使用阿里云百炼普通按量 API Key；百炼 Coding Plan 专用 Key 条款限官方工具，暂不接入。',
});

/**
 * 识别阿里云百炼 Coding Plan 专用 key 或端点（条款限官方工具，不接入）。
 */
function isBailianCodingPlanConfig({ apiKey = '', baseUrl = '' } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const url = typeof baseUrl === 'string' ? baseUrl.trim().toLowerCase() : '';
  if (/^sk-sp-/i.test(key)) {
    return {
      rejected: true,
      code: 'CODING_PLAN_UNSUPPORTED',
      detail: '百炼 Coding Plan 专用 key（sk-sp-）条款仅限官方工具，暂不接入；请改用阿里云百炼普通按量 API key（sk-）。',
    };
  }
  if (url && /(?:coding\.dashscope\.aliyuncs\.com|coding-intl\.dashscope\.aliyuncs\.com)/i.test(url)) {
    return {
      rejected: true,
      code: 'CODING_PLAN_UNSUPPORTED',
      detail: '百炼 Coding Plan 专属端点条款仅限官方工具，暂不接入；请改用百炼普通按量 OpenAI 兼容端点。',
    };
  }
  return { rejected: false };
}

function getApiKey() {
  return env.get(KEY_ENV) || env.get(FALLBACK_KEY_ENV);
}

// 项目专用配置读取：仅取宿主注入配置或进程环境变量，严禁触发 providers/env.js 的 .env 兜底。
function getProjectConfig(hostConfig = null) {
  const cfg = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim()
    ? cfg.apiKey.trim()
    : (typeof process.env[KEY_ENV] === 'string' && process.env[KEY_ENV].trim()
      ? process.env[KEY_ENV].trim()
      : (typeof process.env[FALLBACK_KEY_ENV] === 'string' ? process.env[FALLBACK_KEY_ENV].trim() : ''));
  const rawUrl = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()
    ? cfg.baseUrl.trim()
    : (typeof process.env.QWEN_BASE_URL === 'string' && process.env.QWEN_BASE_URL.trim()
      ? process.env.QWEN_BASE_URL.trim()
      : DEFAULT_URL);
  const rawModel = typeof cfg.model === 'string' && cfg.model.trim()
    ? cfg.model.trim()
    : (typeof process.env[MODEL_ENV] === 'string' && process.env[MODEL_ENV].trim()
      ? process.env[MODEL_ENV].trim()
      : DEFAULT_MODEL);
  return { key: rawKey, url: rawUrl, model: rawModel };
}

function getProjectAvailability(hostConfig = null) {
  const { key, url } = getProjectConfig(hostConfig);
  if (!key) return { authKind: 'apiKey', available: false };
  const planCheck = isBailianCodingPlanConfig({ apiKey: key, baseUrl: url });
  if (planCheck.rejected) {
    return {
      authKind: 'apiKey',
      available: false,
      error: planCheck.code,
      detail: planCheck.detail,
    };
  }
  return { authKind: 'apiKey', available: true };
}

function buildBody(body, options = {}) {
  if (Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = options.maxTokens;
  }
}

async function projectChat(messages, options = {}) {
  if (options.signal && options.signal.aborted) {
    return { ok: false, error: ErrorCode.CANCELLED };
  }
  const { key, url, model } = getProjectConfig(options.hostConfig);
  if (!key) {
    return { ok: false, error: ErrorCode.NO_KEY };
  }
  const planCheck = isBailianCodingPlanConfig({ apiKey: key, baseUrl: url });
  if (planCheck.rejected) {
    return { ok: false, error: planCheck.code, detail: planCheck.detail };
  }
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

async function chat(messages, options = {}) {
  const key = getApiKey();
  const url = env.get('QWEN_BASE_URL') || DEFAULT_URL;
  const planCheck = isBailianCodingPlanConfig({ apiKey: key, baseUrl: url });
  if (planCheck.rejected) {
    return { ok: false, error: planCheck.code, detail: planCheck.detail };
  }
  return chatCompletions(
    {
      providerId: ID,
      channel: ID,
      url,
      key,
      model: env.get(MODEL_ENV) || DEFAULT_MODEL,
      buildBody,
    },
    messages,
    options
  );
}

function estimateFenFromTokens(inputTokens = 0, outputTokens = 0) {
  const inp = Math.max(0, Number(inputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const yuan = (inp * ESTIMATE_RATES_YUAN_PER_M[0] + out * ESTIMATE_RATES_YUAN_PER_M[1]) / 1e6;
  return Math.round(yuan * 10000) / 100;
}

module.exports = {
  id: ID,
  label: LABEL,
  family: FAMILY,
  keyEnv: KEY_ENV,
  fallbackKeyEnv: FALLBACK_KEY_ENV,
  modelEnv: MODEL_ENV,
  DEFAULT_URL,
  DEFAULT_MODEL,
  MODEL_CONTEXT_WINDOWS,
  ESTIMATE_RATES_YUAN_PER_M,
  ONBOARDING_GUIDE,
  supportsToolCalls: true,
  isBailianCodingPlanConfig,
  estimateFenFromTokens,
  chat,
  getApiKey,
  getProjectConfig,
  getProjectAvailability,
  projectChat,
};
