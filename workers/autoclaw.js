// AutoClaw / OpenClaw 本机网关独立复核适配器（R7C-D D2）。
// 【Muse 裁定（11-24 21:20，R7C-E 执行）：暂不接入】
// 官方 /v1/chat/completions 走完整 agent 运行，共享 token 等同网关管理员凭据，
// 服务端工具无法用 tool_choice:none + 拒收 tool_calls 拦住 → 适配器代码保留但入口硬停用：
// 默认零调用（即使填了 token 也不发任何 HTTP 请求），面板显示「未启用（网关无法关工具）」。
// 重开条件见 tasks/15-round7c.md：官方支持无工具 agent + 更窄鉴权 + 真机证明零工具执行。
// 官方文档依据：https://docs.openclaw.ai/gateway/openai-http-api
// - 默认监听 127.0.0.1:18789，OpenAI 兼容接口 POST /v1/chat/completions 与 GET /v1/models；
// - 认证方式：Authorization: Bearer <AUTOCLAW_GATEWAY_TOKEN>（由用户在 .env 自填，程序不读 .env 文件或 ~/.openclaw 配置目录）；
// - 安全红线：
//   1. 严格白名单主机仅允许 http://127.0.0.1:<port>/...，拒绝任意其他主机/协议；
//   2. 拒绝 HTTP 重定向（redirect: 'error' + 3xx 硬拦截）；
//   3. token 仅在主进程内存 HTTP 请求头使用，绝不进子进程 env、日志、renderer、报告或错误 detail；
//   4. 请求显式传 tool_choice: "none" 且不声明 tools，响应含 tool_calls/function_call 一律硬拒收；
//   5. 厂商默认归属智谱（zhipu）；若回显模型显示路由到他厂按实际厂商算，识别不出则记 uncertain 拒收。
const {
  ErrorCode,
  sanitizeErrorDetail,
  notifyInferenceStart,
  notifyInferenceEnd,
} = require('../providers/chat-completions');
const {
  DEFAULT_REVIEW_TIMEOUT_MS,
  inferVendorFromModel,
} = require('./cli-review-common');

const ID = 'autoclaw';
const LABEL = 'AutoClaw 网关';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18789;
const DEFAULT_MODEL = 'openclaw/default';
const DEFAULT_FAMILY = 'zhipu';
const DEFAULT_PROBE_TIMEOUT_MS = 3500;
const TOKEN_ENV = 'AUTOCLAW_GATEWAY_TOKEN';
const PORT_ENV = 'AUTOCLAW_GATEWAY_PORT';
const MODEL_ENV = 'AUTOCLAW_GATEWAY_MODEL';

const REVIEW_ENABLED = false;
const DISABLED_ERROR = 'REVIEWER_DISABLED';
const DISABLED_STATUS_TEXT = '未启用（网关无法关工具）';

function parseValidPort(rawPort) {
  if (rawPort === undefined || rawPort === null || rawPort === '') return DEFAULT_PORT;
  const n = Number(rawPort);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

// 严格白名单：仅允许 http://127.0.0.1:<port>/...，不含用户名/密码
function assertAllowedGatewayUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch (_) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: 'AutoClaw 网关地址格式非法。' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: 'DISALLOWED_HOST', detail: 'AutoClaw 网关仅允许 http://127.0.0.1 本机回环。' };
  }
  if (parsed.hostname !== DEFAULT_HOST) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: `AutoClaw 网关仅允许访问 ${DEFAULT_HOST}，已拒绝主机 ${parsed.hostname}。` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: 'AutoClaw 网关地址不得包含内嵌凭据。' };
  }
  return { ok: true, url: parsed.toString(), parsed };
}

function buildGatewayUrl(pathname, { port = DEFAULT_PORT, baseUrl = null } = {}) {
  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    const full = trimmed.endsWith(pathname) ? trimmed : `${trimmed}${pathname}`;
    return assertAllowedGatewayUrl(full);
  }
  const validPort = parseValidPort(port);
  if (!validPort) {
    return { ok: false, error: 'DISALLOWED_HOST', detail: 'AutoClaw 网关端口非法（需为 1–65535 整数）。' };
  }
  return assertAllowedGatewayUrl(`http://${DEFAULT_HOST}:${validPort}${pathname}`);
}

function redactGatewaySecret(rawText, token) {
  let text = String(rawText || '');
  if (token && typeof token === 'string' && token.trim()) {
    const tok = token.trim();
    text = text.split(tok).join('[redacted]');
  }
  return sanitizeErrorDetail(text);
}

// 解析宿主注入或进程环境变量配置（绝不读 .env 文件或 ~/.openclaw 配置目录）。
function resolveAutoClawConfig(hostConfig = null) {
  const hc = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawToken =
    (typeof hc.token === 'string' && hc.token.trim()) ||
    (typeof hc.apiKey === 'string' && hc.apiKey.trim()) ||
    (typeof process.env[TOKEN_ENV] === 'string' && process.env[TOKEN_ENV].trim()) ||
    '';
  const rawPort =
    hc.port !== undefined && hc.port !== null && hc.port !== ''
      ? hc.port
      : process.env[PORT_ENV];
  const rawModel =
    (typeof hc.model === 'string' && hc.model.trim()) ||
    (typeof process.env[MODEL_ENV] === 'string' && process.env[MODEL_ENV].trim()) ||
    DEFAULT_MODEL;
  const baseUrl = typeof hc.baseUrl === 'string' && hc.baseUrl.trim() ? hc.baseUrl.trim() : null;
  const agentId = typeof hc.agentId === 'string' && hc.agentId.trim() ? hc.agentId.trim() : null;
  return {
    token: rawToken,
    port: parseValidPort(rawPort),
    model: rawModel,
    baseUrl,
    agentId,
  };
}

// 解析 AutoClaw 实际返回模型所属厂商：
// - 模型为空 / auto / openclaw* / autoclaw* / glm* / zhipu* → 按「智谱 (zhipu)」计；
// - 若显式回显其他厂商模型（如 gpt-5 / openai/gpt-5 / claude-* / deepseek-*）→ 按实际厂商计；
// - 若回显无法识别的非智谱模型名 → 记为 'uncertain'，由复核池按 Copilot 规则拒收。
function resolveAutoClawVendor(echoedModel, requestedModel = DEFAULT_MODEL) {
  const raw = typeof echoedModel === 'string' ? echoedModel.trim() : '';
  if (!raw) return DEFAULT_FAMILY;
  const low = raw.toLowerCase();
  if (
    low === 'auto' ||
    low === 'openclaw' ||
    low === 'autoclaw' ||
    low.startsWith('openclaw/') ||
    low.startsWith('openclaw:') ||
    low.startsWith('autoclaw/') ||
    low.startsWith('autoclaw:')
  ) {
    return DEFAULT_FAMILY;
  }

  // 支持 provider/model 形式（如 zhipu/glm-5.4、openai/gpt-5、anthropic/claude-sonnet-4.5）
  if (low.includes('/')) {
    const [prefix, rest] = low.split('/', 2);
    const byRest = inferVendorFromModel(rest, prefix);
    if (byRest && byRest !== 'uncertain') return byRest;
    const byPrefix = inferVendorFromModel('', prefix);
    if (byPrefix && byPrefix !== 'uncertain') return byPrefix;
  }

  const direct = inferVendorFromModel(low);
  if (direct && direct !== 'uncertain') return direct;

  // 若回显与请求名完全一致且请求的是 openclaw 默认路由名，则仍按智谱计；否则按不确定处理
  if (typeof requestedModel === 'string' && raw === requestedModel.trim() && /^(?:auto|openclaw|autoclaw)/i.test(raw)) {
    return DEFAULT_FAMILY;
  }
  return 'uncertain';
}

function classifyGatewayHttpStatus(status, rawBody = '') {
  const text = String(rawBody || '');
  if (status === 401 || status === 403) return ErrorCode.AUTH;
  if (status === 402) return ErrorCode.QUOTA;
  if (status === 429) {
    if (/(?:quota|insufficient|credit|balance|billing|exceeded)/i.test(text)) {
      return ErrorCode.QUOTA;
    }
    return ErrorCode.RATE_LIMIT;
  }
  if (status === 502 || status === 503 || status === 504) return ErrorCode.OVERLOADED;
  return ErrorCode.HTTP;
}

// 无副作用可用性探测：未填 token → 未配置（零请求）；已填 token → GET http://127.0.0.1:<port>/v1/models。
async function getAutoClawAvailability(
  hostConfig = null,
  { fetchFn = fetch, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}
) {
  if (!REVIEW_ENABLED) {
    return { authKind: 'gateway', available: false, error: 'DISABLED', statusText: DISABLED_STATUS_TEXT };
  }
  const cfg = resolveAutoClawConfig(hostConfig);
  if (!cfg.token) {
    return {
      authKind: 'gateway',
      available: false,
      error: 'UNCONFIGURED',
      statusText: '未配置',
    };
  }
  const urlCheck = buildGatewayUrl('/v1/models', { port: cfg.port, baseUrl: cfg.baseUrl });
  if (!urlCheck.ok) {
    return {
      authKind: 'gateway',
      available: false,
      error: urlCheck.error,
      statusText: '主机被拒',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(urlCheck.url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + cfg.token,
      },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res && res.status >= 300 && res.status < 400) {
      return { authKind: 'gateway', available: false, error: 'REDIRECT_BLOCKED', statusText: '重定向被拒' };
    }
    if (res && res.ok) {
      return { authKind: 'gateway', available: true, statusText: '已就绪' };
    }
    if (res && (res.status === 401 || res.status === 403)) {
      return { authKind: 'gateway', available: false, error: 'AUTH', statusText: '认证失败' };
    }
    if (res && (res.status === 404 || res.status === 405)) {
      return { authKind: 'gateway', available: false, error: 'ENDPOINT_DISABLED', statusText: '端点未启用' };
    }
    return { authKind: 'gateway', available: null, error: null, statusText: '状态未知' };
  } catch (err) {
    if (controller.signal.aborted) {
      return { authKind: 'gateway', available: null, error: null, statusText: '状态未知' };
    }
    const msg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`;
    if (/redirect/i.test(msg)) {
      return { authKind: 'gateway', available: false, error: 'REDIRECT_BLOCKED', statusText: '重定向被拒' };
    }
    return { authKind: 'gateway', available: false, error: 'GATEWAY_OFFLINE', statusText: '网关未启动' };
  } finally {
    clearTimeout(timer);
  }
}

function createAutoClawReviewer({
  fetchFn = fetch,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
} = {}) {
  async function reviewChat(messages, options = {}) {
    if (!REVIEW_ENABLED) {
      return { ok: false, error: DISABLED_ERROR, detail: DISABLED_STATUS_TEXT };
    }
    const cfg = resolveAutoClawConfig(options.hostConfig || null);
    if (!cfg.token) {
      return {
        ok: false,
        error: ErrorCode.NO_KEY,
        detail: `未配置 ${TOKEN_ENV}`,
      };
    }

    const urlCheck = buildGatewayUrl('/v1/chat/completions', {
      port: cfg.port,
      baseUrl: options.baseUrl || cfg.baseUrl,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        error: urlCheck.error,
        detail: urlCheck.detail,
      };
    }

    const signal = options.signal || null;
    if (signal && signal.aborted) {
      return { ok: false, error: ErrorCode.CANCELLED, detail: '复核已取消' };
    }

    const effectiveTimeout =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : timeoutMs;
    const requestedModel =
      typeof options.model === 'string' && options.model.trim() ? options.model.trim() : cfg.model;

    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({
        role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
        content: m.content,
      }));

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Bearer ' + cfg.token,
    };
    if (cfg.agentId) {
      headers['x-openclaw-agent-id'] = cfg.agentId;
    }

    const body = JSON.stringify({
      model: requestedModel,
      messages: cleanMessages,
      stream: false,
      temperature: 0,
      tool_choice: 'none',
    });

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);
    timer.unref?.();

    const startedAt = notifyInferenceStart({ providerId: ID, channel: ID });
    let outcome = null;

    try {
      const res = await fetchFn(urlCheck.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: controller.signal,
      });

      if (!res) {
        outcome = { ok: false, error: ErrorCode.NETWORK, status: 0, detail: 'AutoClaw 网关无响应。' };
        return outcome;
      }

      if (res.status >= 300 && res.status < 400) {
        outcome = {
          ok: false,
          error: ErrorCode.NETWORK,
          status: res.status,
          detail: 'AutoClaw 网关拒绝重定向响应。',
        };
        return outcome;
      }

      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (!res.ok) {
        const errCode = classifyGatewayHttpStatus(res.status, rawText);
        const detail =
          res.status === 404 || res.status === 405
            ? 'AutoClaw 网关 /v1/chat/completions 端点未启用（请在 openclaw.json 开启 chatCompletions）。'
            : redactGatewaySecret(rawText || `AutoClaw 网关 HTTP ${res.status}`, cfg.token);
        outcome = { ok: false, error: errCode, status: res.status, detail };
        return outcome;
      }

      let json = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch (_) {
        json = null;
      }
      if (!json || typeof json !== 'object' || !Array.isArray(json.choices) || json.choices.length === 0) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: 'AutoClaw 网关返回格式异常（缺少 choices）。',
        };
        return outcome;
      }

      const choice = json.choices[0] || {};
      const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};

      // 严禁复核阶段出现工具调用
      if (
        choice.finish_reason === 'tool_calls' ||
        (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) ||
        Boolean(msg.function_call)
      ) {
        outcome = {
          ok: false,
          error: ErrorCode.TOOLS_UNSUPPORTED,
          status: res.status,
          detail: 'AutoClaw 网关复核返回了工具调用，已拒绝采纳。',
        };
        return outcome;
      }

      const content = typeof msg.content === 'string' ? msg.content : '';
      if (!content.trim()) {
        outcome = {
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          status: res.status,
          detail: 'AutoClaw 网关返回内容为空。',
        };
        return outcome;
      }

      const echoedModel = typeof json.model === 'string' ? json.model.trim() : '';
      const actualVendor = resolveAutoClawVendor(echoedModel, requestedModel);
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
          detail: `AutoClaw 网关复核超时（${Math.round(effectiveTimeout / 1000)}s）`,
        };
        return outcome;
      }
      const msg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`.trim();
      const detail = /redirect/i.test(msg)
        ? 'AutoClaw 网关拒绝重定向。'
        : redactGatewaySecret(msg || 'AutoClaw 网关连接失败', cfg.token);
      outcome = { ok: false, error: ErrorCode.NETWORK, status: 0, detail };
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
        startedAt,
      });
    }
  }

  return {
    id: ID,
    label: LABEL,
    family: DEFAULT_FAMILY,
    defaultModel: DEFAULT_MODEL,
    authKind: 'gateway',
    keyEnv: TOKEN_ENV,
    supportsToolCalls: false,
    projectChat: reviewChat,
    chat: reviewChat,
    getAvailability: (hostConfig = null, opts = {}) =>
      getAutoClawAvailability(hostConfig, { fetchFn, ...opts }),
    getProjectAvailability: (hostConfig = null, opts = {}) =>
      getAutoClawAvailability(hostConfig, { fetchFn, ...opts }),
  };
}

const defaultInstance = createAutoClawReviewer();

module.exports = {
  ID,
  LABEL,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_MODEL,
  DEFAULT_FAMILY,
  DEFAULT_PROBE_TIMEOUT_MS,
  TOKEN_ENV,
  PORT_ENV,
  MODEL_ENV,
  REVIEW_ENABLED,
  DISABLED_ERROR,
  DISABLED_STATUS_TEXT,
  parseValidPort,
  assertAllowedGatewayUrl,
  buildGatewayUrl,
  redactGatewaySecret,
  resolveAutoClawConfig,
  resolveAutoClawVendor,
  getAutoClawAvailability,
  createAutoClawReviewer,
  defaultInstance,
};
