'use strict';
// D4 ①：自定义 OpenAI 兼容服务的常见厂商预设表与读取接口（docs/bugs-boss.md 第 21 条）
// 供设置页（ipc/keys.js -> keys:presets）与 providers/secret-store.js 共用：
// 选厂商 → 自动填接口地址（支持国内/海外切换）、下拉选模型、自动填 declaredVendor，用户只需贴 API Key。
// 所有地址均于 2026-12-04 核对自各厂商官方文档。

const CUSTOM_PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'minimax',
    name: 'MiniMax',
    declaredVendor: 'minimax',
    defaultEndpointId: 'cn',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M4',
    supportsToolCalls: true,
    preserveReasoningContent: true,
    keyPlaceholder: '粘贴 MiniMax API Key',
    applyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    docsUrl: 'https://platform.minimax.io/docs/api-reference/text-openai-api',
    note: '国内账号选「国内」，海外平台（platform.minimax.io）账号选「海外」；多轮工具调用会自动保留思考过程。',
    checkedAt: '2026-12-04',
    endpoints: Object.freeze([
      Object.freeze({
        id: 'cn',
        label: '国内',
        region: 'cn',
        baseUrl: 'https://api.minimaxi.com/v1',
        chatCompletionsUrl: 'https://api.minimaxi.com/v1/chat/completions',
        default: true,
      }),
      Object.freeze({
        id: 'intl',
        label: '海外',
        region: 'intl',
        baseUrl: 'https://api.minimax.io/v1',
        chatCompletionsUrl: 'https://api.minimax.io/v1/chat/completions',
      }),
    ]),
    models: Object.freeze([
      Object.freeze({
        id: 'MiniMax-M4',
        label: 'MiniMax-M4（推荐）',
        default: true,
        supportsToolCalls: true,
        preserveReasoningContent: true,
        contextWindow: 204800,
      }),
      Object.freeze({
        id: 'MiniMax-M3.1-Flash',
        label: 'MiniMax-M3.1-Flash',
        supportsToolCalls: true,
        preserveReasoningContent: true,
        contextWindow: 204800,
      }),
    ]),
  }),
  Object.freeze({
    id: 'qwen',
    name: '千问（阿里云百炼）',
    declaredVendor: 'alibaba',
    defaultEndpointId: 'cn',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3-coder-plus',
    supportsToolCalls: true,
    preserveReasoningContent: false,
    keyPlaceholder: 'sk-...',
    applyUrl: 'https://bailian.console.aliyun.com/',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope',
    note: '使用阿里云百炼普通按量 API Key（按地域绑定：国内北京与海外新加坡 Key 不互通）；不支持 Coding Plan 专用 Key。',
    checkedAt: '2026-12-04',
    endpoints: Object.freeze([
      Object.freeze({
        id: 'cn',
        label: '国内（北京）',
        region: 'cn',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        chatCompletionsUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        default: true,
      }),
      Object.freeze({
        id: 'intl',
        label: '海外（新加坡）',
        region: 'intl',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        chatCompletionsUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
      }),
    ]),
    models: Object.freeze([
      Object.freeze({ id: 'qwen3-coder-plus', label: 'qwen3-coder-plus（推荐）', default: true, supportsToolCalls: true, contextWindow: 1000000 }),
      Object.freeze({ id: 'qwen3-max', label: 'qwen3-max', supportsToolCalls: true, contextWindow: 262144 }),
      Object.freeze({ id: 'qwen-plus', label: 'qwen-plus', supportsToolCalls: true, contextWindow: 131072 }),
    ]),
  }),
  Object.freeze({
    id: 'zhipu',
    name: '智谱 GLM',
    declaredVendor: 'zhipu',
    defaultEndpointId: 'cn',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-5',
    supportsToolCalls: true,
    preserveReasoningContent: true,
    keyPlaceholder: 'id.secret',
    applyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    docsUrl: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
    note: '国内智谱开放平台选「国内」，海外 Z.ai 平台选「海外」（两站 Key 不互通）。',
    checkedAt: '2026-12-04',
    endpoints: Object.freeze([
      Object.freeze({
        id: 'cn',
        label: '国内',
        region: 'cn',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        chatCompletionsUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        default: true,
      }),
      Object.freeze({
        id: 'intl',
        label: '海外（Z.ai）',
        region: 'intl',
        baseUrl: 'https://api.z.ai/api/paas/v4',
        chatCompletionsUrl: 'https://api.z.ai/api/paas/v4/chat/completions',
      }),
    ]),
    models: Object.freeze([
      Object.freeze({ id: 'glm-5', label: 'glm-5（推荐）', default: true, supportsToolCalls: true, contextWindow: 200000 }),
      Object.freeze({ id: 'glm-4.7-flash', label: 'glm-4.7-flash（免费）', supportsToolCalls: true, contextWindow: 200000 }),
    ]),
  }),
  Object.freeze({
    id: 'siliconflow',
    name: '硅基流动（SiliconFlow）',
    declaredVendor: 'siliconflow',
    defaultEndpointId: 'cn',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3.2',
    supportsToolCalls: true,
    preserveReasoningContent: true,
    keyPlaceholder: 'sk-...',
    applyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docsUrl: 'https://docs.siliconflow.com/en/userguide/quickstart',
    note: '模型聚合平台（国内站与海外站 Key 不互通）；聚合平台不计入异厂独立复核。',
    checkedAt: '2026-12-04',
    endpoints: Object.freeze([
      Object.freeze({
        id: 'cn',
        label: '国内',
        region: 'cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        chatCompletionsUrl: 'https://api.siliconflow.cn/v1/chat/completions',
        default: true,
      }),
      Object.freeze({
        id: 'intl',
        label: '海外',
        region: 'intl',
        baseUrl: 'https://api.siliconflow.com/v1',
        chatCompletionsUrl: 'https://api.siliconflow.com/v1/chat/completions',
      }),
    ]),
    models: Object.freeze([
      Object.freeze({ id: 'deepseek-ai/DeepSeek-V3.2', label: 'DeepSeek-V3.2（推荐）', default: true, supportsToolCalls: true, contextWindow: 131072 }),
      Object.freeze({ id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', label: 'Qwen3-Coder-480B', supportsToolCalls: true, contextWindow: 262144 }),
      Object.freeze({ id: 'zai-org/GLM-4.7', label: 'GLM-4.7', supportsToolCalls: true, contextWindow: 200000 }),
    ]),
  }),
  Object.freeze({
    id: 'openrouter',
    name: 'OpenRouter',
    declaredVendor: 'openrouter',
    defaultEndpointId: 'global',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-6.2-sol',
    supportsToolCalls: true,
    preserveReasoningContent: true,
    keyPlaceholder: 'sk-or-v1-...',
    applyUrl: 'https://openrouter.ai/keys',
    docsUrl: 'https://openrouter.ai/docs/api_reference/overview',
    note: '全球统一入口，模型名按「厂商/模型」填写；聚合平台不计入异厂独立复核。',
    checkedAt: '2026-12-05',
    endpoints: Object.freeze([
      Object.freeze({
        id: 'global',
        label: '全球',
        region: 'global',
        baseUrl: 'https://openrouter.ai/api/v1',
        chatCompletionsUrl: 'https://openrouter.ai/api/v1/chat/completions',
        default: true,
      }),
    ]),
    models: Object.freeze([
      Object.freeze({ id: 'openai/gpt-6.2-sol', label: 'openai/gpt-6.2-sol（推荐）', default: true, supportsToolCalls: true, contextWindow: 1050000 }),
      Object.freeze({ id: 'anthropic/claude-sonnet-5.5', label: 'anthropic/claude-sonnet-5.5', supportsToolCalls: true, contextWindow: 1000000 }),
      Object.freeze({ id: 'google/gemini-4-neon', label: 'google/gemini-4-neon', supportsToolCalls: true, contextWindow: 1000000 }),
    ]),
  }),
]);

const PRESET_BY_ID = new Map(CUSTOM_PROVIDER_PRESETS.map((p) => [p.id, p]));

const HOSTNAME_TO_VENDOR = new Map([
  ['api.minimaxi.com', 'minimax'],
  ['api.minimax.io', 'minimax'],
  ['api.minimax.chat', 'minimax'],
  ['dashscope.aliyuncs.com', 'alibaba'],
  ['dashscope-intl.aliyuncs.com', 'alibaba'],
  ['open.bigmodel.cn', 'zhipu'],
  ['api.z.ai', 'zhipu'],
  ['api.siliconflow.cn', 'siliconflow'],
  ['api.siliconflow.com', 'siliconflow'],
  ['openrouter.ai', 'openrouter'],
  ['api.deepseek.com', 'deepseek'],
  ['api.openai.com', 'openai'],
  ['api.moonshot.cn', 'kimi'],
  ['api.moonshot.ai', 'kimi'],
  ['ark.cn-beijing.volces.com', 'doubao'],
  ['ark.cn-beijing.volcengineapi.com', 'doubao'],
  ['generativelanguage.googleapis.com', 'gemini'],
  ['api.anthropic.com', 'anthropic'],
  ['api.hunyuan.cloud.tencent.com', 'tencent'],
  ['api.stepfun.com', 'stepfun'],
]);

function clonePreset(preset) {
  return {
    ...preset,
    endpoints: preset.endpoints.map((e) => ({ ...e })),
    models: preset.models.map((m) => ({ ...m })),
  };
}

function listCustomProviderPresets() {
  return CUSTOM_PROVIDER_PRESETS.map(clonePreset);
}

function getCustomProviderPreset(id) {
  const key = typeof id === 'string' ? id.trim().toLowerCase() : '';
  if (!key) return null;
  const hit = PRESET_BY_ID.get(key);
  return hit ? clonePreset(hit) : null;
}

function inferVendorFromBaseUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!raw) return '';
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return HOSTNAME_TO_VENDOR.get(host) || '';
  } catch (_) {
    return '';
  }
}

// 供设置页与 secret-store 使用：若传入 presetId（及可选 endpointId），自动补齐名称、地址、模型与 declaredVendor。
function resolveCustomProviderPresetInput(spec = {}) {
  const out = { ...(spec && typeof spec === 'object' ? spec : {}) };
  const preset = getCustomProviderPreset(out.presetId || out.preset);
  if (preset) {
    const epId = typeof out.endpointId === 'string' ? out.endpointId.trim().toLowerCase() : '';
    const ep = preset.endpoints.find((e) => e.id === epId)
      || preset.endpoints.find((e) => e.default)
      || preset.endpoints[0];
    if (!out.name || !String(out.name).trim()) out.name = preset.name;
    if (!out.baseUrl || !String(out.baseUrl).trim()) out.baseUrl = ep ? ep.baseUrl : preset.defaultBaseUrl;
    if (!out.model || !String(out.model).trim()) out.model = preset.defaultModel;
    if (!out.declaredVendor && !out.vendor && !out.family) out.declaredVendor = preset.declaredVendor;
    if (out.supportsToolCalls === undefined) out.supportsToolCalls = preset.supportsToolCalls;
  } else if (!out.declaredVendor && !out.vendor && !out.family && out.baseUrl) {
    const inferred = inferVendorFromBaseUrl(out.baseUrl);
    if (inferred) out.declaredVendor = inferred;
  }
  return out;
}

module.exports = {
  CUSTOM_PROVIDER_PRESETS,
  listCustomProviderPresets,
  getCustomProviderPreset,
  inferVendorFromBaseUrl,
  resolveCustomProviderPresetInput,
};
