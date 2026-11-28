// 公共 Chat Completions 请求逻辑。
// 五家里有四家走 OpenAI 兼容的 /chat/completions（DeepSeek、OpenAI、Kimi、
// Gemini 的兼容端点、豆包），差异只在 URL / 模型 / 请求和回灌的小字段。
// 所以把「发请求、读 SSE、拼 tool_calls、翻译错误」抽到这里，各家只填配置。
const { createSSEDecoder } = require('./sse');

// 错误码固定集合（docs/architecture.md §2）。前端和回退逻辑靠这些字符串判断。
const ErrorCode = {
  NO_KEY: 'NO_KEY',
  AUTH: 'AUTH',
  QUOTA: 'QUOTA',
  RATE_LIMIT: 'RATE_LIMIT',
  OVERLOADED: 'OVERLOADED',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  HTTP: 'HTTP',
  BAD_RESPONSE: 'BAD_RESPONSE',
  WEB_UNAVAILABLE: 'WEB_UNAVAILABLE',
  CLI_NOT_FOUND: 'CLI_NOT_FOUND',
  CLI_FAILED: 'CLI_FAILED',
  TOOLS_UNSUPPORTED: 'TOOLS_UNSUPPORTED',
  CANCELLED: 'CANCELLED',
  PROMPT_PROTECTED_OVERFLOW: 'PROMPT_PROTECTED_OVERFLOW',
};

// 全局推理调用观察器（由主进程额度服务注册，避免循环依赖）
let quotaObserver = null;
function setQuotaObserver(observer) {
  quotaObserver = observer && typeof observer === 'object' ? observer : null;
}
function getQuotaObserver() {
  return quotaObserver;
}
function notifyInferenceStart(info = {}) {
  if (!quotaObserver || typeof quotaObserver.recordInferenceStart !== 'function') return Date.now();
  try {
    return quotaObserver.recordInferenceStart(info);
  } catch (_) {
    return Date.now();
  }
}
function notifyInferenceEnd(info = {}) {
  if (!quotaObserver || typeof quotaObserver.recordInferenceOutcome !== 'function') return;
  try {
    quotaObserver.recordInferenceOutcome(info);
  } catch (_) {}
}

// 解析 HTTP Retry-After（秒数或 HTTP-date），返回 { retryAfterMs, resetAtMs } 或 null
function parseRetryAfterHeader(headers, nowTs = Date.now()) {
  if (!headers) return null;
  const raw = typeof headers.get === 'function'
    ? headers.get('retry-after')
    : (headers['retry-after'] || headers['Retry-After']);
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    if (Number.isFinite(secs) && secs > 0 && secs < 365 * 24 * 3600) {
      const ms = Math.round(secs * 1000);
      return { retryAfterMs: ms, resetAtMs: nowTs + ms };
    }
    return null;
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed) && parsed > nowTs) {
    return { retryAfterMs: parsed - nowTs, resetAtMs: parsed };
  }
  return null;
}

// 单次分类超时 5 秒，单次回答超时 60 秒（§2）。
const ROUTE_TIMEOUT_MS = 5000;
const CHAT_TIMEOUT_MS = 60000;

// 把流里的碎片拼成完整回答 + 完整 tool_calls。
//
// 流式下 tool_calls 是拆开发过来的，要按 index 累加；name 被拆成
// 「read_」+「file」这类情况就靠 += 拼回来。缺 index 的兼容端点按
// 已知 ID 归位；无 ID 片段只有映射唯一时才敢归到已有调用（§6）。
//
// 扩展元数据分两层记：tc 顶层（Gemini 的 extra_content.google.thought_signature
// 就在这层）和 tc.function 内。回灌时必须各回各家，放错层级 Gemini 会 400。
function makeChatAccumulator(onDelta) {
  let content = '';
  let reasoning = '';
  const calls = [];
  const callMeta = [];   // 每个 index 的 tc 顶层扩展字段
  const callFnMeta = []; // 每个 index 的 tc.function 内扩展字段
  const extra = {};      // delta 顶层非标准字段
  let protocolError = null;

  function fail(reason) {
    if (!protocolError) protocolError = reason;
  }

  function noteMeta(list, i, k, v) {
    if (v === undefined || v === null) return;
    if (!list[i]) list[i] = {};
    list[i][k] = v;
  }

  function resolveIndex(tc) {
    if (typeof tc.index === 'number') return tc.index;
    if (tc.id) {
      const found = calls.findIndex((c) => c && c.id === tc.id);
      return found >= 0 ? found : calls.length;
    }
    const existing = calls.filter(Boolean).length;
    if (existing === 0) return 0;
    if (existing === 1) return calls.findIndex(Boolean);
    fail('无法确定 tool_call 片段归属');
    return -1;
  }

  return {
    push(delta) {
      if (!delta) return;

      if (typeof delta.content === 'string') {
        content += delta.content;
        if (delta.content && onDelta) onDelta(delta.content);
      }
      if (typeof delta.reasoning_content === 'string') {
        reasoning += delta.reasoning_content;
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const i = resolveIndex(tc);
          if (i < 0) continue;
          if (!calls[i]) {
            calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
          }
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].function.name += tc.function.name;
          if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;

          for (const k of Object.keys(tc)) {
            if (k === 'index' || k === 'id' || k === 'type' || k === 'function') continue;
            noteMeta(callMeta, i, k, tc[k]);
          }
          if (tc.function && typeof tc.function === 'object') {
            for (const k of Object.keys(tc.function)) {
              if (k === 'name' || k === 'arguments') continue;
              noteMeta(callFnMeta, i, k, tc.function[k]);
            }
          }
        }
      }

      // delta 顶层非标准字段（某些兼容端点把思考签名放这一层）
      for (const k of Object.keys(delta)) {
        if (k === 'content' || k === 'reasoning_content' || k === 'tool_calls' || k === 'role') continue;
        extra[k] = delta[k];
      }
    },
    // 流结束后做完整性检查：有洞的 index、缺 ID / 工具名、参数 JSON 截断，
    // 都算协议错误 —— 半个调用绝不能拿去执行（§6）。
    result() {
      for (let i = 0; i < calls.length; i++) {
        if (!calls[i]) fail('tool_call 索引不完整');
      }
      for (const c of calls) {
        if (!c) continue;
        if (!c.id || !c.function.name) fail('tool_call 缺少 ID 或工具名');
        const a = c.function.arguments;
        if (a !== '') {
          try {
            const parsed = JSON.parse(a);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              fail('tool_call 参数不是对象');
            }
          } catch (_) {
            fail('tool_call 参数 JSON 不完整');
          }
        }
      }

      const clean = calls.filter(Boolean);
      const meta = {};
      if (reasoning) meta.reasoning = reasoning;
      if (clean.length && callMeta.some(Boolean)) meta.callMeta = callMeta;
      if (clean.length && callFnMeta.some(Boolean)) meta.callFnMeta = callFnMeta;
      if (Object.keys(extra).length) meta.extra = extra;

      const message = clean.length
        ? { role: 'assistant', content: content || null, tool_calls: clean }
        : { role: 'assistant', content };
      return { message, meta: Object.keys(meta).length ? meta : null, protocolError };
    },
  };
}

// 精简错误详情：去掉任何可能的密钥、认证头、URL 查询参数/片段，压缩空白并限制在 200 字以内。
function sanitizeErrorDetail(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  // 去掉 http(s) URL 的查询参数与片段（防止 ?key=... 透出）
  s = s.replace(/(https?:\/\/[^\s"'<>)\]}?#]+)[?#][^\s"'<>)\]}]*/gi, '$1');
  // 去掉残留的敏感查询参数片段
  s = s.replace(/[?&](?:api[_-]?key|key|token|access[_-]?token|access[_-]?key|refresh[_-]?token|client[_-]?secret|secret|password|auth|signature|sig)=[^&\s"'<>)\]}]+/gi, '');
  // 脱敏常见密钥/认证头形态
  s = s.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  s = s.replace(/x-goog-api-key\s*[:=]\s*[^\s"'<>)\]},;]+/gi, 'x-goog-api-key=[REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]');
  s = s.replace(
    /\b(api[_-]?key|apikey|client[_-]?secret|access[_-]?token|access[_-]?key|refresh[_-]?token|secret|password|authorization|key|token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
    '$1=[REDACTED]'
  );
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 200) s = s.slice(0, 199) + '…';
  return s;
}

// 把非 2xx 状态码翻译成固定错误码（§2）。
// 顺序：认证 → 503/UNAVAILABLE(过载) → 402/429额度 → 429限流 → 其余额度关键词 → HTTP。
function normalizeHttpError(status, data) {
  // Google/Gemini 的错误体是数组包的：[{ error: { code, message, status } }]，
  // 先解包再判断，否则 message 取不到、额度关键词也匹配不上。
  if (Array.isArray(data)) {
    data = data.find((d) => d && typeof d === 'object') || {};
  }
  // 归类用原始文本：脱敏会剥掉 URL 查询参数，若先脱敏再匹配，
  // 关键词只在链接参数里（如 ?reason=quota_exceeded）的 429 会被误判成限流。
  const rawMsg =
    data?.error?.message ||
    data?.message ||
    data?.error?.code ||
    (typeof data === 'string' ? data : '');
  const rawText = typeof rawMsg === 'string' ? rawMsg : '';
  const text = sanitizeErrorDetail(rawText);
  const errStatus =
    typeof data?.error?.status === 'string'
      ? data.error.status
      : typeof data?.status === 'string'
        ? data.status
        : '';
  const codeStatus =
    typeof status === 'number' && status > 0
      ? status
      : typeof data?.error?.code === 'number' && data.error.code > 0
        ? data.error.code
        : status;

  if (codeStatus === 401 || codeStatus === 403) {
    return { ok: false, error: ErrorCode.AUTH, status: codeStatus, detail: text };
  }
  // Gemini 兼容端点对无效 key 回 400 + INVALID_ARGUMENT（不是 401），
  // 消息明确说 API key 时归 AUTH，让界面提示「key 无效」而不是「接口错误」。
  if (
    codeStatus === 400 &&
    /api key/i.test(rawText) &&
    (errStatus === 'INVALID_ARGUMENT' || /not valid|invalid/i.test(rawText))
  ) {
    return { ok: false, error: ErrorCode.AUTH, status: codeStatus, detail: text };
  }
  if (codeStatus === 503 || errStatus === 'UNAVAILABLE') {
    return { ok: false, error: ErrorCode.OVERLOADED, status: codeStatus, detail: text };
  }
  if (codeStatus === 402) {
    return { ok: false, error: ErrorCode.QUOTA, status: codeStatus, detail: text };
  }
  if (codeStatus === 429) {
    if (/quota|exceeded|billing|insufficient|balance|credit|额度|余额|欠费/i.test(rawText)) {
      return { ok: false, error: ErrorCode.QUOTA, status: codeStatus, detail: text };
    }
    return { ok: false, error: ErrorCode.RATE_LIMIT, status: codeStatus, detail: text };
  }
  if (/quota|billing|insufficient|balance|credit|额度|余额|欠费/i.test(rawText)) {
    return { ok: false, error: ErrorCode.QUOTA, status: codeStatus, detail: text };
  }
  return { ok: false, error: ErrorCode.HTTP, status: codeStatus, detail: text };
}

function serializeChatRequest(cfg, messages, options) {
  const body = {
    model: options.model || cfg.model,
    messages,
    stream: true,
  };
  if (options.tools && options.tools.length) {
    body.tools = options.tools;
    body.tool_choice = 'auto';
  }
  if (options.mode === 'route') {
    // 分类模式：要 DeepSeek 回 JSON，且不带工具（见 router.js）
    body.response_format = { type: 'json_object' };
  }
  if (cfg.buildBody) cfg.buildBody(body, options);

  return JSON.stringify(body);
}

// 负责人在预留前使用已确定的模型及渠道选项。发送层仍对适配器构造的最终正文执行同一上限。
function measureChatRequestBytes(channel, messages, options) {
  const buildBody = (body) => {
    if (channel === 'kimi') {
      body.reasoning_effort = 'low';
      body.max_tokens = options.maxTokens || 16000;
    } else if (channel === 'deepseek') {
      if (options.thinking === undefined) {
        body.thinking = { type: options.leaderMode ? 'enabled' : 'disabled' };
      } else if (options.thinking !== null) {
        body.thinking = options.thinking;
      }
      if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
      if (Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) body.max_tokens = options.maxTokens;
    }
  };
  return Buffer.byteLength(serializeChatRequest({ buildBody }, messages, options), 'utf8');
}

function promptProtectedOverflow() {
  return {
    ok: false,
    error: ErrorCode.PROMPT_PROTECTED_OVERFLOW,
    detail: '必保提示内容或固定请求结构超出字节上限。',
  };
}

// cfg 各字段：
//   url        string            请求地址
//   key        string            已读出的密钥
//   model      string            默认模型（options.model 可覆盖）
//   headers?   object            额外请求头
//   auth?      (key) => object   自定义认证头（默认 Authorization: Bearer）
//   buildBody? (body, options)   各家往 body 上补字段（kimi reasoning_effort 等）
async function chatCompletions(cfg, messages, options = {}) {
  if (!cfg.key) return { ok: false, error: ErrorCode.NO_KEY };

  const payload = serializeChatRequest(cfg, messages, options);
  if (options.maxRequestBytes > 0 && Buffer.byteLength(payload, 'utf8') > options.maxRequestBytes) {
    return promptProtectedOverflow();
  }

  const timeoutMs = options.timeoutMs || (options.mode === 'route' ? ROUTE_TIMEOUT_MS : CHAT_TIMEOUT_MS);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, error: ErrorCode.CANCELLED };
    }
    options.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...(cfg.auth ? cfg.auth(cfg.key) : { Authorization: 'Bearer ' + cfg.key }),
    ...(cfg.headers || {}),
  };

  let startedAt = null;
  const recordEnd = (out) => {
    if (cfg.providerId && startedAt !== null) {
      notifyInferenceEnd({
        providerId: cfg.providerId,
        channel: cfg.channel || null,
        ok: Boolean(out && out.ok),
        errorCode: out && !out.ok ? out.error : null,
        status: out && typeof out.status === 'number' ? out.status : 0,
        detail: out && typeof out.detail === 'string' ? out.detail : '',
        retryAfterMs: out && typeof out.retryAfterMs === 'number' ? out.retryAfterMs : null,
        resetAtMs: out && typeof out.resetAtMs === 'number' ? out.resetAtMs : null,
        startedAt,
      });
    }
    return out;
  };

  try {
    if (cfg.providerId) {
      startedAt = notifyInferenceStart({ providerId: cfg.providerId, channel: cfg.channel || null });
    }
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers,
      body: payload,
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

    // 成功但回来的不是 SSE（比如代理塞了个 HTML 错误页）：协议错误（§6）
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('text/event-stream')) {
      res.body?.cancel().catch(() => {});
      return recordEnd({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: '响应不是 SSE 流' });
    }

    const acc = makeChatAccumulator(options.onDelta);
    let corruptJson = false;
    let streamError = null;
    let sawDone = false;
    let sawFinish = false;

    const sse = createSSEDecoder((ev) => {
      const data = ev.data;
      if (data === '[DONE]') {
        sawDone = true;
        return;
      }
      let json;
      try {
        json = JSON.parse(data);
      } catch (_) {
        // 完整事件里的 JSON 损坏属于协议错误，不能吞掉当没事（§6）
        corruptJson = true;
        return;
      }
      if (json && json.error) {
        // 流内显式错误帧：归一化成可回退错误
        const errCodeStatus =
          typeof json.error.code === 'number'
            ? json.error.code
            : typeof json.error.status === 'number'
              ? json.error.status
              : 0;
        streamError = normalizeHttpError(errCodeStatus, json);
        return;
      }
      const choice = json.choices?.[0];
      if (choice?.finish_reason) sawFinish = true;
      if (choice?.delta) acc.push(choice.delta);
      // 空 choices、用量帧、纯角色帧没有 delta，不产生正文（§6）
    });

    for await (const chunk of res.body) {
      sse.push(chunk);
    }
    sse.end();

    if (streamError) return recordEnd(streamError);
    if (corruptJson) return recordEnd({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'SSE 事件 JSON 损坏' });

    const { message, meta, protocolError } = acc.result();
    if (protocolError) return recordEnd({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: protocolError });
    // 没收到 finish_reason 也没收到 [DONE] 就 EOF：断流，半个回答不能算成功
    if (!sawDone && !sawFinish) {
      return recordEnd({ ok: false, error: ErrorCode.BAD_RESPONSE, detail: '流缺少终止信号' });
    }

    const out = { ok: true, message };
    if (meta) out.meta = meta;
    return recordEnd(out);
  } catch (err) {
    if (controller.signal.aborted) {
      return recordEnd({ ok: false, error: options.signal?.aborted ? ErrorCode.CANCELLED : ErrorCode.TIMEOUT });
    }
    return recordEnd({ ok: false, error: ErrorCode.NETWORK, detail: sanitizeErrorDetail(String((err && err.message) || err)) });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  chatCompletions,
  measureChatRequestBytes,
  promptProtectedOverflow,
  makeChatAccumulator,
  normalizeHttpError,
  sanitizeErrorDetail,
  parseRetryAfterHeader,
  setQuotaObserver,
  getQuotaObserver,
  notifyInferenceStart,
  notifyInferenceEnd,
  ErrorCode,
  ROUTE_TIMEOUT_MS,
  CHAT_TIMEOUT_MS,
};