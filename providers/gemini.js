// Gemini（Google AI Studio）。
// 普通对话走 OpenAI 兼容端点；公开资料检索走原生 Interactions SSE（mode:'web'）。
// 思考签名在 tool_calls[i] 顶层的 extra_content 里，回灌必须原层级放回。
const env = require('./env');
const {
  chatCompletions,
  normalizeHttpError,
  sanitizeErrorDetail,
  parseRetryAfterHeader,
  notifyInferenceStart,
  notifyInferenceEnd,
  ErrorCode,
} = require('./chat-completions');
const { createSSEDecoder } = require('./sse');

const ID = 'gemini';
const LABEL = 'Gemini';
const KEY_ENV = 'GEMINI_API_KEY';
const MODEL_ENV = 'GEMINI_MODEL';
const DEFAULT_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const DEFAULT_MODEL = 'gemini-3.8-flash';
// 模型上下文窗口（token），取自 Google AI Studio 官方文档
const MODEL_CONTEXT_WINDOWS = Object.freeze({
  'gemini-3.8-flash': 1048576,
  'gemini-3.6-flash': 1048576,
  'gemini-2.5-flash': 1048576,
  'gemini-2.5-pro': 1048576,
});

function getApiKey() {
  return env.get(KEY_ENV);
}

function apiUrl() {
  return env.get('GEMINI_BASE_URL') || DEFAULT_URL;
}

function interactionsUrl() {
  return env.get('GEMINI_INTERACTIONS_URL') || DEFAULT_INTERACTIONS_URL;
}

function model() {
  return env.get(MODEL_ENV) || DEFAULT_MODEL;
}

// 项目专用配置读取：仅取宿主注入配置或进程环境变量，严禁触发 providers/env.js 的 .env 兜底。
function getProjectConfig(hostConfig = null) {
  const cfg = hostConfig && typeof hostConfig === 'object' ? hostConfig : {};
  const rawKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim()
    ? cfg.apiKey.trim()
    : (typeof process.env[KEY_ENV] === 'string' ? process.env[KEY_ENV].trim() : '');
  const rawUrl = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()
    ? cfg.baseUrl.trim()
    : (typeof process.env.GEMINI_BASE_URL === 'string' && process.env.GEMINI_BASE_URL.trim()
      ? process.env.GEMINI_BASE_URL.trim()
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
  const { key, url, model: resolvedModel } = getProjectConfig(options.hostConfig);
  if (!key) {
    return { ok: false, error: ErrorCode.NO_KEY };
  }
  return chatCompletions(
    { providerId: ID, channel: ID, url, key, model: resolvedModel },
    messages,
    options
  );
}

async function chat(messages, options = {}) {
  if (options.mode === 'web') {
    return webSearch(messages, options);
  }
  return chatCompletions(
    { providerId: ID, channel: ID, url: apiUrl(), key: getApiKey(), model: model() },
    messages,
    options
  );
}

// 恢复扩展字段到原层级：tc 顶层的（extra_content.google.thought_signature）
// 回 tc 顶层，tc.function 内的回 function 内。放错层级 Gemini 会 400。
function replayAssistant(message, meta) {
  if (!message.tool_calls) return message;
  const calls = message.tool_calls.map((c, i) => {
    const top = meta && meta.callMeta && meta.callMeta[i];
    const fn = meta && meta.callFnMeta && meta.callFnMeta[i];
    let out = top ? { ...c, ...top } : c;
    if (fn) out = { ...out, function: { ...out.function, ...fn } };
    return out;
  });
  return { ...message, tool_calls: calls };
}

// 从对话里取最后一条用户文本。搜索只带当前这条，不带跨轮历史（§2）。
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      const c = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) {
        const t = c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
        if (t) return t;
      }
    }
  }
  return '';
}

// 在完成态的 interaction.steps[].content[].annotations[] 里找 url_citation。
// 兼容 { type:'url_citation', url, title } 和 { type:'url_citation', url_citation:{…} } 两种形状。
function collectCitations(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectCitations(n, out));
    return;
  }
  if (node.type === 'url_citation') {
    const c = node.url_citation || node;
    const url = c.url || c.uri || '';
    if (url) out.push({ title: c.title || url, url });
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') collectCitations(v, out);
  }
}

// 原生公开检索。Interactions SSE 事件：step.start / step.delta（正文在
// delta.type==='text' 的 delta.text）/ step.stop / interaction.completed。
// 搜不到、没权限、格式对不上都归 WEB_UNAVAILABLE，交给上层回退。
async function webSearch(messages, options = {}) {
  const key = getApiKey();
  if (!key) return { ok: false, error: ErrorCode.WEB_UNAVAILABLE };

  const query = lastUserText(messages);
  if (!query) return { ok: false, error: ErrorCode.WEB_UNAVAILABLE };

  const body = {
    model: model(),
    input: query,
    stream: true,
    store: false,
    tools: [{ type: 'google_search' }],
  };
  const sys = messages.find((m) => m.role === 'system');
  if (sys && typeof sys.content === 'string') body.system_instruction = sys.content;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 60000);
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, error: ErrorCode.CANCELLED };
    }
    options.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let startedAt = null;
  const recordEnd = (out) => {
    if (startedAt !== null) {
      notifyInferenceEnd({
        providerId: ID,
        channel: ID,
        ok: Boolean(out && out.ok),
        errorCode: out && !out.ok ? out.error : null,
        status: out && typeof out.status === 'number' ? out.status : 0,
        retryAfterMs: out && typeof out.retryAfterMs === 'number' ? out.retryAfterMs : null,
        resetAtMs: out && typeof out.resetAtMs === 'number' ? out.resetAtMs : null,
        startedAt,
      });
    }
    return out;
  };

  try {
    startedAt = notifyInferenceStart({ providerId: ID, channel: ID });
    const res = await fetch(interactionsUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      let data = {};
      if (raw && !raw.trim().startsWith('<')) {
        try {
          data = JSON.parse(raw);
        } catch (_) {
          data = { message: raw };
        }
      }
      const norm = normalizeHttpError(res.status, data);
      const ra = parseRetryAfterHeader(res.headers);
      if (ra) {
        norm.retryAfterMs = ra.retryAfterMs;
        norm.resetAtMs = ra.resetAtMs;
      }
      return recordEnd(norm);
    }

    let text = '';
    let emitted = 0;
    let completed = false;
    let failed = false;
    let streamError = null;
    const citations = [];

    const sse = createSSEDecoder((ev) => {
      if (ev.data === '[DONE]') return;
      let json;
      try {
        json = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      if (json && json.error) {
        failed = true;
        const errCodeStatus =
          typeof json.error.code === 'number'
            ? json.error.code
            : typeof json.error.status === 'number'
              ? json.error.status
              : 0;
        streamError = normalizeHttpError(errCodeStatus, json);
        return;
      }
      const type = json?.type || ev.event;
      if (type === 'step.delta' && json.delta?.type === 'text' && typeof json.delta.text === 'string') {
        text += json.delta.text;
        if (options.onDelta && text.length > emitted) {
          options.onDelta(text.slice(emitted));
          emitted = text.length;
        }
      }
      if (type === 'interaction.completed') {
        const inter = json.interaction || json;
        const status = inter.status || json.status;
        if (!status || status === 'completed') {
          completed = true;
          collectCitations(inter.steps || inter, citations);
        }
      }
    });

    for await (const chunk of res.body) sse.push(chunk);
    sse.end();

    if (streamError) return recordEnd(streamError);
    if (failed || !completed || !text) return recordEnd({ ok: false, error: ErrorCode.WEB_UNAVAILABLE });

    // 去重后只把清洗过的 { title, url } 给界面
    const seen = new Set();
    const sources = [];
    for (const c of citations) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      sources.push(c);
    }

    return recordEnd({
      ok: true,
      message: { role: 'assistant', content: text },
      meta: { sources: sources.slice(0, 20) },
    });
  } catch (err) {
    if (controller.signal.aborted) {
      return recordEnd({ ok: false, error: options.signal?.aborted ? ErrorCode.CANCELLED : ErrorCode.TIMEOUT });
    }
    return recordEnd({
      ok: false,
      error: ErrorCode.WEB_UNAVAILABLE,
      detail: sanitizeErrorDetail(String((err && err.message) || err)),
    });
  } finally {
    clearTimeout(timer);
  }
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
  webSearch,
};