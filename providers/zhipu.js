// 智谱 GLM 纯文本复核适配器（路 A：直连智谱开放平台官方按量 API）。
// 官方文档核实（docs.bigmodel.cn）：
// - 通用按量端点：https://open.bigmodel.cn/api/paas/v4/chat/completions（POST，Authorization: Bearer <ZHIPU_API_KEY>）
// - 默认模型：glm-4.7-flash（pricing.md 明确标注免费，200K 上下文，128K 最大输出）
// - 安全红线：
//   1) 绝不自行读取 .env；仅通过主进程 hostConfig 注入或 process.env.ZHIPU_API_KEY 读取；
//   2) 严格主机白名单仅限 https://open.bigmodel.cn/api/paas/v4/...；redirect: 'error' 且显式拒收 3xx；
//   3) 纯文本复核：请求体严禁带 tools / tool_choice / functions / function_call；
//      响应若出现 tool_calls / function_call 或 finish_reason 为工具调用，一律以 TOOLS_UNSUPPORTED 拒收；
//   4) 免费模型并发低：适配器内置并发=1 串行队列，同一时刻最多 1 个在途请求；
//   5) 错误码严格按官方 api-code.md 分类：1113/1308-1310/1316-1321 -> QUOTA（耗尽换人）；
//      1302/1313 -> RATE_LIMIT（走 quota.js 短退避->冷却阶梯）；
//      1305：HTTP 429 时归 RATE_LIMIT（R7C-I：免费模型并发限流实测返回 429+1305，
//      必须进 quota.js 退避，绝不能被当成可立即重试的瞬时过载）；仅 HTTP 503 时归 OVERLOADED；
//      1000/1001/1003/1005/1220 -> AUTH。
const {
  ErrorCode,
  sanitizeErrorDetail,
  parseRetryAfterHeader,
  getQuotaObserver,
  notifyInferenceStart,
  notifyInferenceEnd,
} = require('./chat-completions');
const { inferVendorFromModel } = require('../workers/cli-review-common');

const ID = 'zhipu';
const LABEL = '智谱 GLM';
const KEY_ENV = 'ZHIPU_API_KEY';
const MODEL_ENV = 'ZHIPU_MODEL';
const DEFAULT_HOST = 'open.bigmodel.cn';
const ALLOWED_HOSTS = Object.freeze([DEFAULT_HOST]);
const DEFAULT_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const DEFAULT_MODEL = 'glm-4.7-flash';
const DEFAULT_FAMILY = 'zhipu';
const DEFAULT_TIMEOUT_MS = 60 * 1000;

// 仅列出 docs.bigmodel.cn/cn/guide/start/pricing.md「文本模型」页确认存在的文本模型，明确标注免费/付费。
const ZHIPU_MODELS = Object.freeze([
  Object.freeze({ id: 'glm-4.7-flash', free: true, priceLabel: '免费', context: '200K', contextWindow: 200000, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-4-flash-250414', free: true, priceLabel: '免费', context: '128K', contextWindow: 131072, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-z1-flash', free: true, priceLabel: '免费', context: '128K', contextWindow: 131072, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-4.7-flashx', free: false, priceLabel: '付费 0.5/3元', context: '200K', contextWindow: 200000, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-4.5-air', free: false, priceLabel: '付费 0.8/2-6元', context: '128K', contextWindow: 131072, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-4.7', free: false, priceLabel: '付费 2-4/8-16元', context: '200K', contextWindow: 200000, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-5', free: false, priceLabel: '付费 4-6/18-22元', context: '按量', contextWindow: 200000, vendor: 'zhipu', vendorLabel: '智谱' }),
  Object.freeze({ id: 'glm-5.3', free: false, priceLabel: '付费 8/28元', context: '1M', contextWindow: 1000000, vendor: 'zhipu', vendorLabel: '智谱' }),
]);

const ZHIPU_MODEL_MAP = new Map(ZHIPU_MODELS.map((m) => [m.id, m]));
const MODEL_CONTEXT_WINDOWS = Object.freeze(
  Object.fromEntries(ZHIPU_MODELS.map((m) => [m.id, m.contextWindow]))
);

// 官方错误码分组（https://docs.bigmodel.cn/cn/api/api-code.md）
const AUTH_BIZ_CODES = new Set(['1000', '1001', '1003', '1005', '1220']);
const QUOTA_BIZ_CODES = new Set(['1113', '1308', '1309', '1310', '1316', '1317', '1318', '1319', '1320', '1321']);
const RATE_LIMIT_BIZ_CODES = new Set(['1302', '1313']);
const OVERLOADED_BIZ_CODES = new Set(['1305']);

function isAllowedZhipuModel(modelId) {
  if (typeof modelId !== 'string') return false;
  return ZHIPU_MODEL_MAP.has(modelId.trim());
}

function getZhipuModelMeta(modelId) {
  if (!isAllowedZhipuModel(modelId)) return null;
  return { ...ZHIPU_MODEL_MAP.get(modelId.trim()) };
}

function isAllowedZhipuUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: '智谱复核地址为空。' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: '智谱复核地址格式非法。' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'DISALLOWED_HOST', detail: '智谱复核接口仅允许 HTTPS 协议。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: '智谱复核地址禁止携带认证信息。' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.includes(host)) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: `智谱复核仅允许官方主机 ${DEFAULT_HOST}，已拒绝 ${host}。` };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'DISALLOWED_HOST', detail: `智谱复核禁止非标准端口：${parsed.port}。` };
  }
  if (!parsed.pathname.startsWith('/api/paas/v4/')) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: `智谱复核仅允许 /api/paas/v4/ 路径，已拒绝 ${parsed.pathname}。` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: '智谱复核地址禁止附带查询参数或片段。' };
  }
  return { ok: true, url: parsed.toString() };
}

function redactZhipuSecret(rawText, secret) {
  let out = String(rawText || '');
  const s = typeof secret === 'string' ? secret.trim() : '';
  if (s && s.length >= 6) {
    out = out.split(s).join('[REDACTED]');
    // 智谱 API Key 通常为 <id>.<secret> 两段式，逐段脱敏避免半截泄露
    const parts = s.split('.');
    for (const part of parts) {
      if (part && part.length >= 8 && out.includes(part)) {
        out = out.split(part).join('[REDACTED]');
      }
    }
  }
  return sanitizeErrorDetail(out);
}

function resolveZhipuVendor(echoedModel, requestedModel = DEFAULT_MODEL) {
  const raw = typeof echoedModel === 'string' ? echoedModel.trim() : '';
  if (!raw) {
    return isAllowedZhipuModel(requestedModel) ? DEFAULT_FAMILY : 'uncertain';
  }
  const low = raw.toLowerCase();
  if (/^(?:glm|chatglm|zhipu|codegeex)/.test(low)) return 'zhipu';
  const inferred = inferVendorFromModel(low);
  return inferred || 'uncertain';
}

function classifyZhipuError(status, data, rawText = '', secret = '') {
  const bizCodeRaw =
    data && data.error && data.error.code !== undefined && data.error.code !== null
      ? String(data.error.code).trim()
      : data && data.code !== undefined && data.code !== null
        ? String(data.code).trim()
        : '';
  const msgRaw =
    (data && data.error && typeof data.error.message === 'string' && data.error.message) ||
    (data && typeof data.message === 'string' && data.message) ||
    (typeof rawText === 'string' ? rawText : '') ||
    `智谱接口 HTTP ${status}`;
  const cleanMsg = redactZhipuSecret(msgRaw, secret);
  const codePrefix = bizCodeRaw ? `[${bizCodeRaw}] ` : '';

  if (AUTH_BIZ_CODES.has(bizCodeRaw) || status === 401 || status === 403) {
    return {
      error: ErrorCode.AUTH,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
    };
  }
  if (QUOTA_BIZ_CODES.has(bizCodeRaw) || status === 402) {
    return {
      error: ErrorCode.QUOTA,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
    };
  }
  // R7C-I：429+1305 是并发限流而非瞬时过载，落到下方 429 分支归 RATE_LIMIT 走 quota.js 退避
  if ((OVERLOADED_BIZ_CODES.has(bizCodeRaw) && status !== 429) || status === 503) {
    return {
      error: ErrorCode.OVERLOADED,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
    };
  }
  if (RATE_LIMIT_BIZ_CODES.has(bizCodeRaw)) {
    const withHint = /rate[\s_-]?limit|concurrency|并发|速率限制/i.test(cleanMsg)
      ? `${codePrefix}${cleanMsg}`
      : `${codePrefix}${cleanMsg} (rate_limit)`;
    return {
      error: ErrorCode.RATE_LIMIT,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(withHint, secret),
    };
  }
  if (status === 429) {
    if (/quota|exceeded|billing|insufficient|balance|credit|额度|余额|欠费|上限|套餐已到期/i.test(msgRaw)) {
      return {
        error: ErrorCode.QUOTA,
        bizCode: bizCodeRaw || null,
        detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
      };
    }
    const withHint = /rate[\s_-]?limit|concurrency|并发|速率限制/i.test(cleanMsg)
      ? `${codePrefix}${cleanMsg}`
      : `${codePrefix}${cleanMsg} (rate_limit)`;
    return {
      error: ErrorCode.RATE_LIMIT,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(withHint, secret),
    };
  }
  if (/余额不足|欠费|insufficient balance/i.test(msgRaw)) {
    return {
      error: ErrorCode.QUOTA,
      bizCode: bizCodeRaw || null,
      detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
    };
  }
  return {
    error: ErrorCode.HTTP,
    bizCode: bizCodeRaw || null,
    detail: redactZhipuSecret(`${codePrefix}${cleanMsg}`, secret),
  };
}

// 项目专用配置读取：仅取宿主注入配置或进程环境变量，严禁触发 providers/env.js 的 .env 兜底。
function getProjectConfig(hostConfig = null, configuredModel = DEFAULT_MODEL) {
  const cfg = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawKey =
    typeof cfg.apiKey === 'string' && cfg.apiKey.trim()
      ? cfg.apiKey.trim()
      : typeof process.env[KEY_ENV] === 'string'
        ? process.env[KEY_ENV].trim()
        : '';
  const rawUrl =
    typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : typeof process.env.ZHIPU_BASE_URL === 'string' && process.env.ZHIPU_BASE_URL.trim()
        ? process.env.ZHIPU_BASE_URL.trim()
        : DEFAULT_URL;
  const rawModel =
    typeof cfg.model === 'string' && cfg.model.trim()
      ? cfg.model.trim()
      : typeof process.env[MODEL_ENV] === 'string' && process.env[MODEL_ENV].trim()
        ? process.env[MODEL_ENV].trim()
        : typeof configuredModel === 'string' && configuredModel.trim()
          ? configuredModel.trim()
          : DEFAULT_MODEL;
  return { key: rawKey, url: rawUrl, model: rawModel };
}

function getProjectAvailability(hostConfig = null) {
  const { key } = getProjectConfig(hostConfig);
  if (!key) {
    return {
      authKind: 'apiKey',
      available: false,
      error: 'UNCONFIGURED',
      statusText: '未配置',
    };
  }
  return {
    authKind: 'apiKey',
    available: true,
    statusText: '已就绪',
  };
}

function createZhipuReviewer({
  fetchFn = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  getConfiguredModel = () => DEFAULT_MODEL,
} = {}) {
  // 免费模型并发限制严格（通常 1 并发）：同一实例内强制串行，同一时刻仅发 1 个请求。
  let queueTail = Promise.resolve();

  async function runSerialized(signal, fn) {
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '复核已取消' };
    }
    const prev = queueTail;
    let releaseSelf;
    const selfDone = new Promise((resolve) => {
      releaseSelf = resolve;
    });
    queueTail = prev.then(() => selfDone, () => selfDone);

    if (signal) {
      let abortedWhileWaiting = false;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
          resolve();
        };
        const onAbort = () => {
          abortedWhileWaiting = true;
          done();
        };
        if (signal.aborted) {
          abortedWhileWaiting = true;
          done();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(done, done);
      });
      if (abortedWhileWaiting || signal.aborted) {
        releaseSelf();
        return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '复核已取消' };
      }
    } else {
      await prev.catch(() => {});
    }

    try {
      return await fn();
    } finally {
      releaseSelf();
    }
  }

  async function executeReviewRequest(messages, options = {}) {
    const signal = options.signal || null;
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '复核已取消' };
    }

    const configured =
      typeof getConfiguredModel === 'function' ? getConfiguredModel() : DEFAULT_MODEL;
    const cfg = getProjectConfig(options.hostConfig, configured);

    // 未配置 key → 零请求直接返回 NO_KEY
    if (!cfg.key) {
      return { ok: false, error: ErrorCode.NO_KEY, status: 0, detail: '未配置 ZHIPU_API_KEY。' };
    }

    const requestedModel =
      typeof options.model === 'string' && options.model.trim()
        ? options.model.trim()
        : cfg.model || DEFAULT_MODEL;
    if (!isAllowedZhipuModel(requestedModel)) {
      return {
        ok: false,
        error: 'INVALID_MODEL',
        status: 0,
        detail: `智谱复核模型不受支持：${requestedModel || '(空)'}`,
      };
    }

    const urlCheck = isAllowedZhipuUrl(options.baseUrl || cfg.url);
    if (!urlCheck.ok) {
      return {
        ok: false,
        error: urlCheck.error,
        status: 0,
        detail: urlCheck.detail,
      };
    }

    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && typeof m.content === 'string')
      .map((m) => ({
        role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
        content: m.content,
      }));

    // 纯文本复核请求体：严禁包含 tools / tool_choice / functions / function_call；
    // thinking 使用模型文档默认值（不传）。
    const payload = {
      model: requestedModel,
      messages: cleanMessages,
      stream: false,
    };
    if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
      payload.max_tokens = Math.floor(options.maxTokens);
    }

    const effectiveTimeout =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);

    const hadGlobalObserver = Boolean(getQuotaObserver());
    const startedAt = notifyInferenceStart({ providerId: ID, channel: ID });
    let outcome = null;

    try {
      const res = await fetchFn(urlCheck.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + cfg.key,
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal,
      });

      if (!res) {
        outcome = { ok: false, error: ErrorCode.NETWORK, status: 0, detail: '智谱接口无响应。' };
        return outcome;
      }

      if (res.redirected === true || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        outcome = {
          ok: false,
          error: 'REDIRECT_BLOCKED',
          status: typeof res.status === 'number' ? res.status : 0,
          detail: '智谱复核接口拒绝重定向响应。',
        };
        return outcome;
      }

      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      let json = null;
      if (rawText && !rawText.trim().startsWith('<')) {
        try {
          json = JSON.parse(rawText);
        } catch (_) {
          json = null;
        }
      }

      if (!res.ok) {
        const cls = classifyZhipuError(res.status, json, rawText, cfg.key);
        const ra = parseRetryAfterHeader(res.headers);
        outcome = {
          ok: false,
          error: cls.error,
          status: res.status,
          ...(cls.bizCode ? { bizCode: cls.bizCode } : {}),
          detail: cls.detail,
          ...(ra ? { retryAfterMs: ra.retryAfterMs, resetAtMs: ra.resetAtMs } : {}),
          quotaRecorded: hadGlobalObserver,
        };
        return outcome;
      }

      if (!json || typeof json !== 'object' || !Array.isArray(json.choices) || json.choices.length === 0) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: '智谱复核返回格式异常（缺少 choices）。',
        };
        return outcome;
      }

      const choice = json.choices[0] || {};
      const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};

      // 纯文本复核严禁工具调用：一旦响应含 tool_calls / function_call 即拒收
      if (
        choice.finish_reason === 'tool_calls' ||
        choice.finish_reason === 'function_call' ||
        (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) ||
        Boolean(msg.function_call)
      ) {
        outcome = {
          ok: false,
          error: ErrorCode.TOOLS_UNSUPPORTED,
          status: res.status,
          detail: '智谱复核禁止工具调用，已拒收含 tool_calls/function_call 的响应。',
        };
        return outcome;
      }

      const content = typeof msg.content === 'string' ? msg.content : '';
      if (!content.trim()) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: '智谱复核返回内容为空。',
        };
        return outcome;
      }

      const echoedModel = typeof json.model === 'string' ? json.model.trim() : '';
      const actualVendor = resolveZhipuVendor(echoedModel, requestedModel);
      const u = json.usage && typeof json.usage === 'object' ? json.usage : {};

      outcome = {
        ok: true,
        message: { role: 'assistant', content },
        usage: {
          inputTokens: Number(u.prompt_tokens || u.input_tokens) || 0,
          outputTokens: Number(u.completion_tokens || u.output_tokens) || 0,
        },
        actualModel: echoedModel || requestedModel,
        observedModel: echoedModel || null,
        actualVendor,
        quotaRecorded: hadGlobalObserver,
      };
      return outcome;
    } catch (err) {
      if (signal && signal.aborted) {
        outcome = { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '复核已取消' };
        return outcome;
      }
      if (timedOut || controller.signal.aborted) {
        outcome = {
          ok: false,
          error: ErrorCode.TIMEOUT,
          status: 0,
          detail: `智谱复核超时（${Math.round(effectiveTimeout / 1000)}s）`,
        };
        return outcome;
      }
      const errMsg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`.trim();
      if (/redirect/i.test(errMsg)) {
        outcome = {
          ok: false,
          error: 'REDIRECT_BLOCKED',
          status: 0,
          detail: '智谱复核接口拒绝重定向。',
        };
        return outcome;
      }
      outcome = {
        ok: false,
        error: ErrorCode.NETWORK,
        status: 0,
        detail: redactZhipuSecret(errMsg || '智谱接口连接失败', cfg.key),
      };
      return outcome;
    } finally {
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      }
      notifyInferenceEnd({
        providerId: ID,
        channel: ID,
        ok: Boolean(outcome && outcome.ok),
        errorCode: outcome && !outcome.ok ? outcome.error : null,
        status: outcome && typeof outcome.status === 'number' ? outcome.status : 0,
        detail: outcome && !outcome.ok ? outcome.detail || '' : '',
        retryAfterMs: outcome && typeof outcome.retryAfterMs === 'number' ? outcome.retryAfterMs : null,
        resetAtMs: outcome && typeof outcome.resetAtMs === 'number' ? outcome.resetAtMs : null,
        startedAt,
      });
    }
  }

  async function reviewChat(messages, options = {}) {
    return runSerialized(options.signal || null, () => executeReviewRequest(messages, options));
  }

  return {
    id: ID,
    label: LABEL,
    family: DEFAULT_FAMILY,
    defaultModel: DEFAULT_MODEL,
    authKind: 'apiKey',
    keyEnv: KEY_ENV,
    modelEnv: MODEL_ENV,
    supportsToolCalls: false,
    projectChat: reviewChat,
    chat: reviewChat,
    getAvailability: (hostConfig = null) => Promise.resolve(getProjectAvailability(hostConfig)),
    getProjectAvailability: (hostConfig = null) => Promise.resolve(getProjectAvailability(hostConfig)),
  };
}

const defaultInstance = createZhipuReviewer();

// 智谱 GLM 工具调用通道（K-AW 内置写手专用）：
// 保留纯文本复核 defaultInstance（严禁工具调用，旧期望不改）；本通道仅用于内置写手/测试员。
// 安全红线同纯文本复核：不读 .env、仅官方主机白名单（或显式注入 fetchFn 测试桩）、
// redirect:'error' 且拒收 3xx、并发=1 串行队列、全量密钥脱敏、严格回显模型名（绝不回填请求参数）。
function sanitizeToolMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = ['system', 'user', 'assistant', 'tool'].includes(m.role) ? m.role : 'user';
    const msg = { role };
    if (typeof m.content === 'string') msg.content = m.content;
    else if (m.content === null) msg.content = null;
    else msg.content = '';
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      msg.tool_calls = m.tool_calls;
    }
    if (role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content) {
      msg.reasoning_content = m.reasoning_content;
    }
    if (role === 'tool' && typeof m.tool_call_id === 'string' && m.tool_call_id) {
      msg.tool_call_id = m.tool_call_id;
    }
    out.push(msg);
  }
  return out;
}

function normalizeZhipuToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return { ok: true, toolCalls: null };
  const clean = [];
  for (const tc of rawCalls) {
    if (!tc || typeof tc !== 'object') {
      return { ok: false, detail: '智谱返回的 tool_calls 元素格式非法。' };
    }
    const id = typeof tc.id === 'string' ? tc.id.trim() : '';
    const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
    const name = fn && typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!id || !name) {
      return { ok: false, detail: '智谱返回的 tool_call 缺少 id 或工具名。' };
    }
    let argsStr = '';
    if (typeof fn.arguments === 'string') {
      argsStr = fn.arguments;
    } else if (fn.arguments && typeof fn.arguments === 'object') {
      argsStr = JSON.stringify(fn.arguments);
    }
    if (argsStr !== '') {
      try {
        const parsed = JSON.parse(argsStr);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, detail: '智谱返回的 tool_call 参数不是 JSON 对象。' };
        }
      } catch (_) {
        return { ok: false, detail: '智谱返回的 tool_call 参数 JSON 不完整。' };
      }
    }
    clean.push({ id, type: 'function', function: { name, arguments: argsStr } });
  }
  return { ok: true, toolCalls: clean };
}

function replayAssistant(message, meta) {
  if (meta && meta.reasoning) {
    return { ...message, reasoning_content: meta.reasoning };
  }
  return message;
}

function createZhipuToolChat({
  fetchFn = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  getConfiguredModel = () => DEFAULT_MODEL,
} = {}) {
  let queueTail = Promise.resolve();

  async function runSerialized(signal, fn) {
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '请求已取消' };
    }
    const prev = queueTail;
    let releaseSelf;
    const selfDone = new Promise((resolve) => {
      releaseSelf = resolve;
    });
    queueTail = prev.then(() => selfDone, () => selfDone);

    if (signal) {
      let abortedWhileWaiting = false;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
          resolve();
        };
        const onAbort = () => {
          abortedWhileWaiting = true;
          done();
        };
        if (signal.aborted) {
          abortedWhileWaiting = true;
          done();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(done, done);
      });
      if (abortedWhileWaiting || signal.aborted) {
        releaseSelf();
        return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '请求已取消' };
      }
    } else {
      await prev.catch(() => {});
    }

    try {
      return await fn();
    } finally {
      releaseSelf();
    }
  }

  async function executeToolRequest(messages, options = {}) {
    const signal = options.signal || null;
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '请求已取消' };
    }
    const configured = typeof getConfiguredModel === 'function' ? getConfiguredModel() : DEFAULT_MODEL;
    const cfg = getProjectConfig(options.hostConfig, configured);
    if (!cfg.key) {
      return { ok: false, error: ErrorCode.NO_KEY, status: 0, detail: '未配置 ZHIPU_API_KEY。' };
    }
    const requestedModel =
      typeof options.model === 'string' && options.model.trim()
        ? options.model.trim()
        : cfg.model || DEFAULT_MODEL;
    if (!isAllowedZhipuModel(requestedModel)) {
      return {
        ok: false,
        error: 'INVALID_MODEL',
        status: 0,
        detail: `智谱模型不受支持：${requestedModel || '(空)'}`,
      };
    }
    const urlCheck = isAllowedZhipuUrl(options.baseUrl || cfg.url);
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.error, status: 0, detail: urlCheck.detail };
    }

    const payload = {
      model: requestedModel,
      messages: sanitizeToolMessages(messages),
      stream: false,
    };
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      payload.tools = options.tools;
      payload.tool_choice = options.toolChoice !== undefined ? options.toolChoice : 'auto';
    }
    if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
      payload.max_tokens = Math.floor(options.maxTokens);
    }

    const effectiveTimeout =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);

    const hadGlobalObserver = Boolean(getQuotaObserver());
    const startedAt = notifyInferenceStart({ providerId: ID, channel: ID });
    let outcome = null;
    const fetchImpl = typeof options.fetchFn === 'function' ? options.fetchFn : fetchFn;

    try {
      const res = await fetchImpl(urlCheck.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + cfg.key,
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal,
      });

      if (!res) {
        outcome = { ok: false, error: ErrorCode.NETWORK, status: 0, detail: '智谱接口无响应。' };
        return outcome;
      }
      if (res.redirected === true || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        outcome = {
          ok: false,
          error: 'REDIRECT_BLOCKED',
          status: typeof res.status === 'number' ? res.status : 0,
          detail: '智谱接口拒绝重定向响应。',
        };
        return outcome;
      }

      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      let json = null;
      if (rawText && !rawText.trim().startsWith('<')) {
        try { json = JSON.parse(rawText); } catch (_) { json = null; }
      }

      if (!res.ok) {
        if (
          res.status === 400 &&
          /(?:tool_calls?|tools?|function[_ ]?call(?:ing)?)\s+(?:is\s+|are\s+)?(?:not\s+supported|unsupported)|does\s+not\s+support\s+(?:tools?|function[_ ]?call(?:ing)?)|不支持\s*(?:工具调用|函数调用|tools?)/i.test(rawText)
        ) {
          outcome = {
            ok: false,
            error: ErrorCode.TOOLS_UNSUPPORTED,
            status: res.status,
            detail: redactZhipuSecret(rawText || '该智谱模型不支持工具调用。', cfg.key),
            quotaRecorded: hadGlobalObserver,
          };
          return outcome;
        }
        const cls = classifyZhipuError(res.status, json, rawText, cfg.key);
        const ra = parseRetryAfterHeader(res.headers);
        outcome = {
          ok: false,
          error: cls.error,
          status: res.status,
          ...(cls.bizCode ? { bizCode: cls.bizCode } : {}),
          detail: cls.detail,
          ...(ra ? { retryAfterMs: ra.retryAfterMs, resetAtMs: ra.resetAtMs } : {}),
          quotaRecorded: hadGlobalObserver,
        };
        return outcome;
      }

      if (!json || typeof json !== 'object' || !Array.isArray(json.choices) || json.choices.length === 0) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: '智谱返回格式异常（缺少 choices）。',
        };
        return outcome;
      }

      const choice = json.choices[0] || {};
      const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};
      const normCalls = normalizeZhipuToolCalls(msg.tool_calls);
      if (!normCalls.ok) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: normCalls.detail,
        };
        return outcome;
      }

      const content = typeof msg.content === 'string' ? msg.content : '';
      if (!normCalls.toolCalls && !content.trim()) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: '智谱返回内容与工具调用均为空。',
        };
        return outcome;
      }

      const echoedModel = typeof json.model === 'string' && json.model.trim() ? json.model.trim() : null;
      const actualVendor = resolveZhipuVendor(echoedModel || '', requestedModel);
      const u = json.usage && typeof json.usage === 'object' ? json.usage : {};
      const inputTokens = Number(u.prompt_tokens || u.input_tokens) || 0;
      const outputTokens = Number(u.completion_tokens || u.output_tokens) || 0;
      const reasoning = typeof msg.reasoning_content === 'string' && msg.reasoning_content ? msg.reasoning_content : null;

      const assistantMessage = normCalls.toolCalls
        ? { role: 'assistant', content: content || null, tool_calls: normCalls.toolCalls }
        : { role: 'assistant', content };

      outcome = {
        ok: true,
        message: assistantMessage,
        ...(reasoning ? { meta: { reasoning } } : {}),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: Number(u.total_tokens) || (inputTokens + outputTokens),
        },
        actualModel: echoedModel || requestedModel,
        observedModel: echoedModel,
        actualVendor,
        quotaRecorded: hadGlobalObserver,
      };
      return outcome;
    } catch (err) {
      if (signal && signal.aborted) {
        outcome = { ok: false, error: ErrorCode.CANCELLED, status: 0, detail: '请求已取消' };
        return outcome;
      }
      if (timedOut || controller.signal.aborted) {
        outcome = {
          ok: false,
          error: ErrorCode.TIMEOUT,
          status: 0,
          detail: `智谱请求超时（${Math.round(effectiveTimeout / 1000)}s）`,
        };
        return outcome;
      }
      const errMsg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`.trim();
      if (/redirect/i.test(errMsg)) {
        outcome = { ok: false, error: 'REDIRECT_BLOCKED', status: 0, detail: '智谱接口拒绝重定向。' };
        return outcome;
      }
      outcome = {
        ok: false,
        error: ErrorCode.NETWORK,
        status: 0,
        detail: redactZhipuSecret(errMsg || '智谱接口连接失败', cfg.key),
      };
      return outcome;
    } finally {
      clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      }
      notifyInferenceEnd({
        providerId: ID,
        channel: ID,
        ok: Boolean(outcome && outcome.ok),
        errorCode: outcome && !outcome.ok ? outcome.error : null,
        status: outcome && typeof outcome.status === 'number' ? outcome.status : 0,
        detail: outcome && !outcome.ok ? outcome.detail || '' : '',
        retryAfterMs: outcome && typeof outcome.retryAfterMs === 'number' ? outcome.retryAfterMs : null,
        resetAtMs: outcome && typeof outcome.resetAtMs === 'number' ? outcome.resetAtMs : null,
        startedAt,
      });
    }
  }

  async function projectToolChat(messages, options = {}) {
    return runSerialized(options.signal || null, () => executeToolRequest(messages, options));
  }

  return {
    id: ID,
    label: LABEL,
    family: DEFAULT_FAMILY,
    DEFAULT_MODEL,
    MODEL_CONTEXT_WINDOWS,
    defaultModel: DEFAULT_MODEL,
    authKind: 'apiKey',
    keyEnv: KEY_ENV,
    modelEnv: MODEL_ENV,
    supportsToolCalls: true,
    getProjectConfig,
    getProjectAvailability,
    projectChat: projectToolChat,
    chat: projectToolChat,
    replayAssistant,
  };
}

const defaultToolChat = createZhipuToolChat();

module.exports = {
  ID,
  LABEL,
  KEY_ENV,
  MODEL_ENV,
  DEFAULT_HOST,
  ALLOWED_HOSTS,
  DEFAULT_URL,
  DEFAULT_MODEL,
  DEFAULT_FAMILY,
  DEFAULT_TIMEOUT_MS,
  ZHIPU_MODELS,
  MODEL_CONTEXT_WINDOWS,
  AUTH_BIZ_CODES,
  QUOTA_BIZ_CODES,
  RATE_LIMIT_BIZ_CODES,
  OVERLOADED_BIZ_CODES,
  supportsWriterToolCalls: true,
  isAllowedZhipuModel,
  getZhipuModelMeta,
  isAllowedZhipuUrl,
  redactZhipuSecret,
  resolveZhipuVendor,
  classifyZhipuError,
  getProjectConfig,
  getProjectAvailability,
  createZhipuReviewer,
  createZhipuToolChat,
  projectToolChat: defaultToolChat.projectChat,
  replayAssistant,
  defaultInstance,
  defaultToolChat,
};
