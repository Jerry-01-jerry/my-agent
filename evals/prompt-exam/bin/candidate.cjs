#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createSSEDecoder } = require('../../../providers/sse');

const apiSeats = require('./api-seats.cjs');
const EXAM_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CANDIDATES_PATH = path.join(EXAM_ROOT, 'candidates.json');
const REQUESTED_MODEL_NOTE = '模型：请求值、未经回显';
const DEEPSEEK_API_URL = 'https://api.deepseek.com/chat/completions';
// DeepSeek official /chat/completions wire ID for DeepSeek-V4.1-Flash is `deepseek-flash`
// (see providers/deepseek.js DEFAULT_MODEL and docs/api-check.md).
const DEEPSEEK_WIRE_MODEL_MAP = Object.freeze({
  'deepseek-v4.1-flash': 'deepseek-flash',
});
const EXAM_ENV_MARKER = '\n\n【考场环境】仅依据本题材料作答。不调用工具、不联网、不访问文件。\n\n';

const ALLOWED_ADAPTERS = Object.freeze(new Set(['codex', 'dsh', 'api']));
const FORBIDDEN_LABELS = Object.freeze(new Set(['kimi-code', 'kimi', 'auto']));
const FORBIDDEN_MODEL_VALUES = Object.freeze(
  new Set(['auto', 'fusion', 'default', 'unknown', 'uncertain', 'any', ''])
);
const FORBIDDEN_VENDOR_VALUES = Object.freeze(
  new Set(['auto', 'unknown', 'uncertain', 'any', ''])
);
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CONTROL_CHAR_RE = /[\0\r\n]/;

const DSH_DISABLED_PLUGINS = Object.freeze([
  'mcp-resources',
  'tool-web',
  'web',
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-agent-team',
  'tool-workflow',
  'session-telemetry-otel',
]);

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_INPUT_BYTES = 262_144;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

const TRUSTED_SYSTEM_PATHS = Object.freeze([
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]);

const FORBIDDEN_ENV_KEY_RE =
  /(key|token|secret|pass|auth|cookie|credential|session|bearer|proxy|node_options|ssh_auth_sock|ld_preload|dyld_)/i;

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function validateCandidateEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw makeError('INVALID_CANDIDATE', 'Candidate entry must be an object.');
  }

  const label = typeof entry.label === 'string' ? entry.label.trim() : '';
  if (!LABEL_RE.test(label)) {
    throw makeError('INVALID_CANDIDATE_LABEL', `Invalid candidate label: ${JSON.stringify(entry.label)}`);
  }
  if (FORBIDDEN_LABELS.has(label.toLowerCase())) {
    throw makeError('FORBIDDEN_CANDIDATE', `Candidate label is forbidden: ${label}`);
  }

  const adapter = typeof entry.adapter === 'string' ? entry.adapter.trim().toLowerCase() : '';
  if (!ALLOWED_ADAPTERS.has(adapter)) {
    throw makeError('UNSUPPORTED_ADAPTER', `Unsupported candidate adapter for ${label}: ${adapter}`);
  }

  const cliPath = typeof entry.cliPath === 'string' ? entry.cliPath : '';
  if (adapter !== 'api' && (!cliPath || CONTROL_CHAR_RE.test(cliPath) || !path.isAbsolute(cliPath))) {
    throw makeError('INVALID_CLI_PATH', `cliPath for ${label} must be an absolute path without control chars.`);
  }

  const model = typeof entry.model === 'string' ? entry.model.trim() : '';
  if (!model || CONTROL_CHAR_RE.test(model) || /\s/.test(model) || FORBIDDEN_MODEL_VALUES.has(model.toLowerCase())) {
    throw makeError('INVALID_MODEL_ID', `Model for ${label} must be an explicit non-auto model ID, got: ${JSON.stringify(entry.model)}`);
  }

  const tier = typeof entry.tier === 'string' ? entry.tier.trim() : '';
  if (!tier || CONTROL_CHAR_RE.test(tier) || FORBIDDEN_MODEL_VALUES.has(tier.toLowerCase())) {
    throw makeError('INVALID_TIER', `Tier for ${label} must be an explicit non-auto value, got: ${JSON.stringify(entry.tier)}`);
  }

  const vendor = typeof entry.vendor === 'string' ? entry.vendor.trim().toLowerCase() : '';
  if (!vendor || FORBIDDEN_VENDOR_VALUES.has(vendor)) {
    throw makeError('INVALID_VENDOR', `Vendor for ${label} must be explicit and known, got: ${JSON.stringify(entry.vendor)}`);
  }

  const family = typeof entry.family === 'string' ? entry.family.trim().toLowerCase() : '';
  if (!family || FORBIDDEN_VENDOR_VALUES.has(family)) {
    throw makeError('INVALID_FAMILY', `Family for ${label} must be explicit and known, got: ${JSON.stringify(entry.family)}`);
  }

  if (entry.readOnly !== true) {
    throw makeError('CANDIDATE_NOT_READ_ONLY', `Candidate ${label} must have readOnly: true.`);
  }

  const timeoutMs =
    Number.isInteger(entry.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxInputBytes =
    Number.isInteger(entry.maxInputBytes) && entry.maxInputBytes > 0
      ? entry.maxInputBytes
      : DEFAULT_MAX_INPUT_BYTES;
  const maxOutputBytes =
    Number.isInteger(entry.maxOutputBytes) && entry.maxOutputBytes > 0
      ? entry.maxOutputBytes
      : DEFAULT_MAX_OUTPUT_BYTES;

  return Object.freeze({
    label,
    vendor,
    family,
    adapter,
    cliPath,
    cliVersion: typeof entry.cliVersion === 'string' ? entry.cliVersion.trim() : '',
    model,
    tier,
    readOnly: true,
    inputTransport: 'stdin',
    outputFormat: 'jsonl',
    timeoutMs,
    maxInputBytes,
    maxOutputBytes,
  });
}

function loadCandidateRegistry(candidatesPath = DEFAULT_CANDIDATES_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(candidatesPath, 'utf8');
  } catch (err) {
    throw makeError('CANDIDATES_READ_FAILED', `Failed to read candidates registry: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw makeError('CANDIDATES_PARSE_FAILED', `Failed to parse candidates registry JSON: ${err.message}`);
  }
  if (!parsed || !Array.isArray(parsed.candidates) || parsed.candidates.length === 0) {
    throw makeError('CANDIDATES_EMPTY', 'candidates.json must contain a non-empty candidates array.');
  }

  const byLabel = new Map();
  const list = [];
  for (const item of parsed.candidates) {
    const validated = validateCandidateEntry(item);
    if (byLabel.has(validated.label)) {
      throw makeError('DUPLICATE_CANDIDATE_LABEL', `Duplicate candidate label: ${validated.label}`);
    }
    byLabel.set(validated.label, validated);
    list.push(validated);
  }

  return {
    schemaVersion: parsed.schemaVersion || 1,
    promptfooVersion: parsed.promptfooVersion || '0.126.0',
    candidates: Object.freeze(list),
    byLabel,
  };
}

function resolveCandidateByLabel(label, candidatesPath = DEFAULT_CANDIDATES_PATH) {
  if (typeof label !== 'string' || !LABEL_RE.test(label)) {
    throw makeError('UNKNOWN_CANDIDATE', `Invalid or unregistered candidate label: ${JSON.stringify(label)}`);
  }
  const registry = loadCandidateRegistry(candidatesPath);
  const candidate = registry.byLabel.get(label);
  if (!candidate) {
    throw makeError('UNKNOWN_CANDIDATE', `Candidate label is not registered: ${label}`);
  }
  return candidate;
}

function isPinnedOpenAICodex(candidate, candidatesPath = DEFAULT_CANDIDATES_PATH) {
  return path.resolve(candidatesPath) === DEFAULT_CANDIDATES_PATH &&
    candidate.label === 'codex' && candidate.adapter === 'codex' && candidate.vendor === 'openai';
}

function isPinnedDeepSeekLeader(candidate, candidatesPath = DEFAULT_CANDIDATES_PATH) {
  return path.resolve(candidatesPath) === DEFAULT_CANDIDATES_PATH &&
    candidate.label === 'dsh' && candidate.vendor === 'deepseek';
}

function resolveDeepSeekWireModel(registeredModel) {
  const key = typeof registeredModel === 'string' ? registeredModel.trim().toLowerCase() : '';
  return DEEPSEEK_WIRE_MODEL_MAP[key] || registeredModel;
}

function buildDeepSeekLeaderMessages(promptStr) {
  const idx = promptStr.indexOf(EXAM_ENV_MARKER);
  if (idx >= 0) {
    const skillContent = promptStr.slice(0, idx);
    const caseWire = promptStr.slice(idx + EXAM_ENV_MARKER.length);
    return [
      {
        role: 'system',
        content: [
          '你是多 AI 团队的项目技术负责人。你必须严格遵守下方 Skill 规则与 JSON 输出格式。',
          '【负责人 Skill（实时热读）】',
          skillContent,
          '',
          '【考场环境】仅依据本题材料作答。不调用工具、不联网、不访问文件。',
        ].join('\n'),
      },
      { role: 'user', content: caseWire },
    ];
  }
  return [
    {
      role: 'system',
      content: '你是多 AI 团队的项目技术负责人。你必须严格遵守下方 Skill 规则与 JSON 输出格式。\n【考场环境】仅依据本题材料作答。不调用工具、不联网、不访问文件。',
    },
    { role: 'user', content: promptStr },
  ];
}

function buildDeepSeekLeaderRequestBody(candidate, promptStr) {
  // Matches product leader call in project/run.js + providers/deepseek.js (mode: 'chat', leaderMode: true).
  return {
    model: resolveDeepSeekWireModel(candidate.model),
    messages: buildDeepSeekLeaderMessages(promptStr),
    stream: true,
    thinking: { type: 'enabled' },
  };
}

function sanitizeApiErrorDetail(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  s = s.replace(/(https?:\/\/[^\s"'<>)\]}?#]+)[?#][^\s"'<>)\]}]*/gi, '$1');
  s = s.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 240 ? `${s.slice(0, 239)}…` : s;
}

function classifyHttpStatus(status, rawText) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 402) return 'QUOTA';
  if (status === 429) {
    if (/quota|exceeded|billing|insufficient|balance|credit|额度|余额|欠费/i.test(rawText)) return 'QUOTA';
    return 'RATE_LIMIT';
  }
  if (status === 503) return 'OVERLOADED';
  if (/quota|billing|insufficient|balance|credit|额度|余额|欠费/i.test(rawText)) return 'QUOTA';
  return 'HTTP';
}

function parseDeepSeekApiUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const inputTokens =
    typeof rawUsage.prompt_tokens === 'number'
      ? rawUsage.prompt_tokens
      : typeof rawUsage.input_tokens === 'number'
        ? rawUsage.input_tokens
        : typeof rawUsage.inputTokens === 'number'
          ? rawUsage.inputTokens
          : null;
  const outputTokens =
    typeof rawUsage.completion_tokens === 'number'
      ? rawUsage.completion_tokens
      : typeof rawUsage.output_tokens === 'number'
        ? rawUsage.output_tokens
        : typeof rawUsage.outputTokens === 'number'
          ? rawUsage.outputTokens
          : null;
  const cachedInputTokens =
    typeof rawUsage.prompt_cache_hit_tokens === 'number'
      ? rawUsage.prompt_cache_hit_tokens
      : typeof rawUsage.prompt_tokens_details?.cached_tokens === 'number'
        ? rawUsage.prompt_tokens_details.cached_tokens
        : typeof rawUsage.cached_input_tokens === 'number'
          ? rawUsage.cached_input_tokens
          : typeof rawUsage.cachedInputTokens === 'number'
            ? rawUsage.cachedInputTokens
            : null;
  if (inputTokens === null && outputTokens === null && cachedInputTokens === null) return null;
  return { inputTokens, outputTokens, cachedInputTokens };
}

function collectToolCallsFromDelta(toolCallMap, rawCalls) {
  if (!Array.isArray(rawCalls)) return;
  for (const tc of rawCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const key = typeof tc.index === 'number' ? tc.index : (tc.id || toolCallMap.size);
    const entry = toolCallMap.get(key) || { type: 'tool_call', name: '' };
    if (typeof tc.function?.name === 'string') entry.name += tc.function.name;
    else if (typeof tc.name === 'string' && !entry.name) entry.name = tc.name;
    toolCallMap.set(key, entry);
  }
}

async function readDeepSeekApiResponse(res, maxOutputBytes) {
  const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ctype.includes('application/json') && !ctype.includes('text/event-stream')) {
    const rawText = await res.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxOutputBytes) {
      return { outputExceeded: true };
    }
    let body;
    try {
      body = JSON.parse(rawText);
    } catch (_) {
      return { corruptJson: true };
    }
    const choice = body?.choices?.[0];
    const msg = choice?.message;
    const toolCallMap = new Map();
    collectToolCallsFromDelta(toolCallMap, msg?.tool_calls);
    return {
      outputExceeded: false,
      corruptJson: false,
      streamError: null,
      sawDone: true,
      sawFinish: Boolean(choice?.finish_reason || msg),
      eventsCount: 1,
      reportedModel: pickString(body?.model),
      finalText: typeof msg?.content === 'string' ? msg.content : '',
      usage: parseDeepSeekApiUsage(body?.usage),
      toolCalls: [...toolCallMap.values()].map((tc) => (tc.name ? tc : { type: 'tool_call' })),
    };
  }

  if (!ctype.includes('text/event-stream') || !res.body) {
    try { res.body?.cancel?.(); } catch (_) {}
    return { nonSse: true };
  }

  let content = '';
  let contentBytes = 0;
  let totalStreamBytes = 0;
  let outputExceeded = false;
  let corruptJson = false;
  let streamError = null;
  let sawDone = false;
  let sawFinish = false;
  let eventsCount = 0;
  let reportedModel = null;
  let usage = null;
  const toolCallMap = new Map();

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
      corruptJson = true;
      return;
    }
    if (!json || typeof json !== 'object') return;
    eventsCount += 1;
    if (json.error) {
      const errStatus =
        typeof json.error.code === 'number'
          ? json.error.code
          : typeof json.error.status === 'number'
            ? json.error.status
            : 0;
      const errMsg = pickString(json.error.message, typeof json.error === 'string' ? json.error : null) || 'DeepSeek stream error';
      streamError = {
        code: classifyHttpStatus(errStatus, errMsg),
        detail: sanitizeApiErrorDetail(errMsg),
      };
      return;
    }
    const evModel = pickString(json.model);
    if (evModel) reportedModel = evModel;
    if (json.usage && typeof json.usage === 'object') {
      const u = parseDeepSeekApiUsage(json.usage);
      if (u) usage = u;
    }
    const choice = json.choices?.[0];
    if (choice?.finish_reason) sawFinish = true;
    const delta = choice?.delta;
    if (delta && typeof delta === 'object') {
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        contentBytes += Buffer.byteLength(delta.content, 'utf8');
        if (contentBytes > maxOutputBytes) {
          outputExceeded = true;
          return;
        }
        content += delta.content;
      }
      collectToolCallsFromDelta(toolCallMap, delta.tool_calls);
    }
  });

  // Cap raw SSE bytes at 8x maxOutputBytes so runaway reasoning/noise streams cannot OOM.
  const maxRawStreamBytes = maxOutputBytes * 8;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalStreamBytes += buf.length;
    if (totalStreamBytes > maxRawStreamBytes) {
      outputExceeded = true;
      try { res.body?.cancel?.(); } catch (_) {}
      break;
    }
    sse.push(buf);
    if (outputExceeded) {
      try { res.body?.cancel?.(); } catch (_) {}
      break;
    }
  }
  if (!outputExceeded) sse.end();

  return {
    outputExceeded,
    corruptJson,
    streamError,
    nonSse: false,
    sawDone,
    sawFinish,
    eventsCount,
    reportedModel,
    finalText: content,
    usage,
    toolCalls: [...toolCallMap.values()].map((tc) => (tc.name ? tc : { type: 'tool_call' })),
  };
}

async function runDeepSeekLeaderApiInvocation({
  candidate,
  promptStr,
  promptBuf,
  caseId,
  repeatIndex,
  sidecarDir,
  effectiveTimeoutMs,
  startedAt,
  fetchFn = globalThis.fetch,
  endpointUrl = null,
}) {
  const seat = candidate.adapter === 'api' ? apiSeats.seats.get(candidate.label) : null;
  const keyEnv = seat?.keyEnv || 'DEEPSEEK_API_KEY';
  const apiKey = process.env[keyEnv]?.trim();
  const url = seat?.url || endpointUrl || DEEPSEEK_API_URL;
  const wireModel = seat ? candidate.model : resolveDeepSeekWireModel(candidate.model);

  let ok = false;
  let errorCode = null;
  let errorDetail = '';
  let modelEchoMatched = false;
  let modelIdentitySource = null;
  let vendorIdentitySource = null;
  let scoreEligible = false;
  let actualModel = null;
  let actualVendor = null;
  let reportedModel = null;
  let finalText = '';
  let usage = null;
  let eventsCount = 0;
  let toolCalls = [];
  let httpStatus = null;

  if (!apiKey) {
    errorCode = 'AUTH';
    errorDetail = 'Missing ' + keyEnv + ' environment variable (exam runner never reads .env).';
  } else if (typeof fetchFn !== 'function') {
    errorCode = 'NETWORK';
    errorDetail = 'No fetch implementation available for DeepSeek API.';
  } else {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    try {
      const payload = JSON.stringify(seat ? { model: wireModel, messages: buildDeepSeekLeaderMessages(promptStr), stream: true, ...seat.body } : buildDeepSeekLeaderRequestBody(candidate, promptStr));
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${apiKey}`,
        },
        body: payload,
        redirect: 'error',
        signal: controller.signal,
      });
      httpStatus = typeof res?.status === 'number' ? res.status : null;

      if (!res || !res.ok) {
        const rawErr = res && typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        let msg = rawErr;
        if (rawErr && !rawErr.trim().startsWith('<')) {
          try {
            const parsedErr = JSON.parse(rawErr);
            msg = pickString(parsedErr?.error?.message, parsedErr?.message, parsedErr?.error?.code) || rawErr;
          } catch (_) {}
        }
        errorCode = classifyHttpStatus(httpStatus || 0, String(msg || ''));
        errorDetail = `${candidate.vendor} API HTTP ${httpStatus ?? 'error'}${msg ? `: ${sanitizeApiErrorDetail(String(msg))}` : ''}`;
      } else {
        const parsed = await readDeepSeekApiResponse(res, candidate.maxOutputBytes);
        eventsCount = parsed.eventsCount || 0;
        usage = parsed.usage || null;
        toolCalls = Array.isArray(parsed.toolCalls) ? parsed.toolCalls : [];
        reportedModel = parsed.reportedModel || null;

        if (parsed.outputExceeded) {
          errorCode = 'OUTPUT_LIMIT_EXCEEDED';
          errorDetail = `Candidate ${candidate.label} exceeded maxOutputBytes (${candidate.maxOutputBytes}).`;
        } else if (parsed.nonSse) {
          errorCode = 'BAD_RESPONSE';
          errorDetail = 'API response was neither SSE nor JSON.';
        } else if (parsed.streamError) {
          errorCode = parsed.streamError.code;
          errorDetail = parsed.streamError.detail;
        } else if (parsed.corruptJson) {
          errorCode = 'BAD_RESPONSE';
          errorDetail = 'API SSE stream contained malformed JSON.';
        } else if (!parsed.sawDone && !parsed.sawFinish) {
          errorCode = 'BAD_RESPONSE';
          errorDetail = 'API stream ended without finish_reason or [DONE].';
        } else if (typeof parsed.finalText !== 'string' || parsed.finalText.length === 0) {
          errorCode = 'MISSING_FINAL_ANSWER';
          errorDetail = 'API completed without final answer text.';
        } else {
          finalText = parsed.finalText;
          // Canonicalize DeepSeek's wire ID (`deepseek-flash`) to registered `deepseek-v4.1-flash`
          // while preserving exact `reportedModel` in the sidecar for auditability.
          if (reportedModel) {
            const lowered = reportedModel.toLowerCase();
            if (lowered === candidate.model.toLowerCase() || lowered === wireModel.toLowerCase()) {
              actualModel = candidate.model;
            } else {
              actualModel = reportedModel;
            }
          }
          actualVendor = candidate.vendor;
          const policy = evaluateIdentityAndPolicy(candidate, {
            actualModel,
            actualVendor,
            toolCalls,
          });
          modelEchoMatched = policy.modelEchoMatched;
          modelIdentitySource = actualModel ? 'api-response' : null;
          vendorIdentitySource = 'api-endpoint';
          scoreEligible = policy.scoreEligible;
          errorCode = policy.errorCode;
          errorDetail = policy.errorDetail;
          ok = policy.scoreEligible;
        }
      }
    } catch (err) {
      if (timedOut || controller.signal.aborted) {
        errorCode = 'TIMEOUT';
        errorDetail = `Candidate ${candidate.label} timed out after ${effectiveTimeoutMs}ms.`;
      } else {
        errorCode = 'NETWORK';
        errorDetail = sanitizeApiErrorDetail(err?.message || String(err));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const rawAnswer = typeof finalText === 'string' ? finalText : '';
  const rawAnswerBuf = Buffer.from(rawAnswer, 'utf8');
  const record = {
    candidateLabel: candidate.label,
    caseId,
    repeatIndex,
    transport: candidate.vendor + '-chat-api',
    registeredModel: candidate.model,
    registeredVendor: candidate.vendor,
    registeredTier: candidate.tier,
    requestedWireModel: wireModel,
    reportedModel,
    actualModel,
    actualVendor,
    modelEchoMatched,
    modelIdentitySource,
    vendorIdentitySource,
    modelNote: null,
    scoreEligible,
    ok,
    errorCode,
    errorDetail,
    exitCode: ok ? 0 : (httpStatus || 1),
    signal: null,
    durationMs: Date.now() - startedAt,
    promptBytes: promptBuf.length,
    promptSha256: sha256Hex(promptBuf),
    rawAnswer,
    rawAnswerBytes: rawAnswerBuf.length,
    rawAnswerSha256: sha256Hex(rawAnswerBuf),
    trimmedDiffers: rawAnswer !== rawAnswer.trim(),
    toolCalls,
    toolCallsCount: toolCalls.length,
    usage,
    eventsCount,
    isolatedCwd: null,
    timestamp: new Date().toISOString(),
  };

  const sidecarPath = writeSidecarRecord(sidecarDir, record);
  return {
    ...record,
    finalText: ok ? rawAnswer : '',
    sidecarPath,
  };
}

function hasRequestedCodexModel(candidate, record, candidatesPath) {
  return isPinnedOpenAICodex(candidate, candidatesPath) && record.actualModel === null &&
    record.modelEchoMatched === false && record.modelIdentitySource === 'request-value';
}

function writeDshReadOnlyPatch(isolatedCwd) {
  const patchPath = path.join(isolatedCwd, '.dsh-exam-readonly-patch.yml');
  const lines = ['plugins:', '  disabled:'];
  for (const p of DSH_DISABLED_PLUGINS) {
    lines.push(`    - ${p}`);
  }
  fs.writeFileSync(patchPath, lines.join('\n') + '\n', { mode: 0o600 });
  return patchPath;
}

// Fixed CLI argv per adapter. Test variables and prompt text NEVER participate in
// constructing the executable name or CLI options.
function buildCandidateArgv(candidate, { isolatedCwd, patchPath = null, useCodexKeyring = false } = {}) {
  if (!isolatedCwd || !path.isAbsolute(isolatedCwd) || CONTROL_CHAR_RE.test(isolatedCwd)) {
    throw makeError('INVALID_ISOLATED_CWD', 'isolatedCwd must be a valid absolute path.');
  }

  if (candidate.adapter === 'codex') {
    return [
      'exec',
      '--json',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-C',
      isolatedCwd,
      '--disable',
      'plugins',
      '--disable',
      'hooks',
      '--disable',
      'apps',
      '--disable',
      'multi_agent',
      '--disable',
      'view_image',
      '--disable',
      'shell_tool',
      '--disable',
      'unified_exec',
      '--disable',
      'shell_snapshot',
      '-c',
      'web_search="disabled"',
      '-c',
      'model_provider="openai"',
      ...(useCodexKeyring ? ['-c', 'cli_auth_credentials_store="keyring"'] : []),
      '-m',
      candidate.model,
      '-c',
      `model_reasoning_effort=${JSON.stringify(candidate.tier)}`,
      '-',
    ];
  }

  if (candidate.adapter === 'dsh') {
    if (!patchPath || !path.isAbsolute(patchPath)) {
      throw makeError('MISSING_DSH_PATCH', 'DSH adapter requires an isolated read-only patch file.');
    }
    return [
      '--profile',
      'headless',
      '--patch',
      patchPath,
      '--json',
      '--permission-mode',
      'read-only',
      '--approval-policy',
      'never',
      '--model',
      candidate.model,
      '-',
    ];
  }

  throw makeError('UNSUPPORTED_ADAPTER', `Unsupported adapter: ${candidate.adapter}`);
}

function buildTrustedPath(cliPath) {
  const dirs = [];
  const seen = new Set();
  const add = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = path.resolve(d);
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(norm);
  };
  if (cliPath) add(path.dirname(cliPath));
  for (const d of TRUSTED_SYSTEM_PATHS) add(d);
  return dirs.join(path.delimiter);
}

function buildCandidateEnv({ cliPath, isolatedCwd, extraSafeEnv = {}, adapter, codexKeyringHome, codexKeyringUserHome } = {}) {
  const env = {
    PATH: buildTrustedPath(cliPath),
    LANG: process.env.LANG || 'en_US.UTF-8',
    TMPDIR: isolatedCwd,
    TMP: isolatedCwd,
    TEMP: isolatedCwd,
  };
  if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
  if (process.env.HOME) env.HOME = process.env.HOME;

  if (extraSafeEnv && typeof extraSafeEnv === 'object') {
    for (const [k, v] of Object.entries(extraSafeEnv)) {
      if (typeof k !== 'string' || !k || v === undefined || v === null) continue;
      if (FORBIDDEN_ENV_KEY_RE.test(k)) continue;
      env[k] = String(v);
    }
  }
  if (adapter === 'codex' && codexKeyringHome) {
    env.CODEX_HOME = codexKeyringHome;
    // macOS resolves the login Keychain using HOME. Codex still loads auth from CODEX_HOME.
    if (codexKeyringUserHome) env.HOME = codexKeyringUserHome;
  }
  if (adapter === 'dsh' && process.env.DEEPSEEK_API_KEY?.trim()) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
  return env;
}

function killProcGroup(child, { graceMs = 400, maxWaitMs = 2000 } = {}) {
  if (!child) return Promise.resolve();
  try {
    child.stdin?.destroy();
  } catch (_) {}

  const sendSignal = (sig) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch (_) {}
    }
    try {
      child.kill(sig);
      return true;
    } catch (_) {
      return false;
    }
  };

  const isGroupAlive = () => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'EPERM');
    }
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    if (!isGroupAlive()) return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    let pollTimer = null;
    let hardTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (hardTimer) clearTimeout(hardTimer);
      child.removeListener('close', onClose);
      child.removeListener('exit', onClose);
      resolve();
    };

    const onClose = () => {
      if (!isGroupAlive()) finish();
    };

    child.once('close', onClose);
    child.once('exit', onClose);

    sendSignal('SIGTERM');
    killTimer = setTimeout(() => sendSignal('SIGKILL'), graceMs);
    pollTimer = setInterval(() => {
      if (!isGroupAlive()) finish();
    }, 40);
    hardTimer = setTimeout(() => {
      sendSignal('SIGKILL');
      finish();
    }, maxWaitMs);
  });
}

function pickString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function classifyCliFailure(stderrText, failedErrorText) {
  const combined = `${failedErrorText || ''}\n${stderrText || ''}`;
  if (/(?:401\b|unauthorized|unauthenticated|not logged in|authentication required|please login)/i.test(combined)) {
    return 'AUTH';
  }
  if (/(?:429\b|rate[\s_-]?limit|too many requests|throttl)/i.test(combined)) {
    return 'RATE_LIMIT';
  }
  if (/(?:402\b|quota|insufficient.*credit|usage limit|billing)/i.test(combined)) {
    return 'QUOTA';
  }
  return 'CLI_FAILED';
}

function parseCandidateJsonl(rawStdout) {
  const lines = String(rawStdout || '').split(/\r?\n/);
  let eventsCount = 0;
  let malformedLines = 0;
  let finalText = null;
  let actualModel = null;
  let actualVendor = null;
  let usage = null;
  let turnCompleted = false;
  let turnFailedError = null;
  const toolCalls = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch (_) {
      malformedLines += 1;
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    eventsCount += 1;

    const evModel = pickString(
      ev.model,
      ev.actualModel,
      ev.session && ev.session.model,
      ev.meta && ev.meta.model,
      ev.response && ev.response.model,
      ev.item && ev.item.model
    );
    if (evModel) actualModel = evModel;

    const evVendor = pickString(
      ev.vendor,
      ev.actualVendor,
      ev.family,
      ev.session && ev.session.vendor,
      ev.meta && ev.meta.vendor,
      ev.response && ev.response.vendor
    );
    if (evVendor) actualVendor = evVendor.toLowerCase();

    if (ev.usage && typeof ev.usage === 'object') {
      usage = {
        inputTokens:
          typeof ev.usage.input_tokens === 'number'
            ? ev.usage.input_tokens
            : typeof ev.usage.inputTokens === 'number'
              ? ev.usage.inputTokens
              : null,
        outputTokens:
          typeof ev.usage.output_tokens === 'number'
            ? ev.usage.output_tokens
            : typeof ev.usage.outputTokens === 'number'
              ? ev.usage.outputTokens
              : null,
        cachedInputTokens:
          typeof ev.usage.cached_input_tokens === 'number'
            ? ev.usage.cached_input_tokens
            : typeof ev.usage.cachedInputTokens === 'number'
              ? ev.usage.cachedInputTokens
              : null,
      };
    }

    const type = typeof ev.type === 'string' ? ev.type : '';
    if (type === 'turn.completed' || type === 'response.completed' || type === 'done' || type === 'result') {
      turnCompleted = true;
      if (typeof ev.text === 'string') finalText = ev.text;
      else if (typeof ev.output === 'string') finalText = ev.output;
      else if (ev.result && typeof ev.result.text === 'string') finalText = ev.result.text;
    } else if (type === 'turn.failed' || type === 'error') {
      turnFailedError =
        pickString(ev.error && ev.error.message, typeof ev.error === 'string' ? ev.error : null, ev.message) ||
        'CLI reported turn failure';
    } else if (type === 'item.completed' && ev.item && typeof ev.item === 'object') {
      if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
        finalText = ev.item.text;
      } else if (ev.item.type && ev.item.type !== 'reasoning') {
        toolCalls.push({
          type: String(ev.item.type),
          ...(ev.item.name ? { name: String(ev.item.name) } : {}),
          ...(ev.item.command ? { command: String(ev.item.command).slice(0, 200) } : {}),
        });
      }
    } else if (type === 'assistant_message' || type === 'message') {
      if (typeof ev.text === 'string') finalText = ev.text;
      else if (typeof ev.content === 'string') finalText = ev.content;
    } else if (type === 'tool_call' || type === 'tool_use' || type === 'command_execution') {
      toolCalls.push({
        type,
        ...(ev.name ? { name: String(ev.name) } : {}),
        ...(ev.tool ? { name: String(ev.tool) } : {}),
      });
    }
  }

  return {
    eventsCount,
    malformedLines,
    finalText,
    actualModel,
    actualVendor,
    usage,
    turnCompleted,
    turnFailedError,
    toolCalls,
  };
}

function evaluateIdentityAndPolicy(candidate, parsed, { allowPinnedCodex = false } = {}) {
  const actualModel = typeof parsed.actualModel === 'string' ? parsed.actualModel.trim() : '';
  const actualVendor = typeof parsed.actualVendor === 'string' ? parsed.actualVendor.trim().toLowerCase() : '';

  if (!actualModel && !allowPinnedCodex) {
    return {
      modelEchoMatched: false,
      vendorEchoMatched: !actualVendor || actualVendor === candidate.vendor,
      scoreEligible: false,
      errorCode: 'MODEL_ECHO_MISSING',
      errorDetail: `CLI response did not echo actual model identity; expected ${candidate.model}.`,
    };
  }

  if (actualModel && FORBIDDEN_MODEL_VALUES.has(actualModel.toLowerCase())) {
    return {
      modelEchoMatched: false,
      vendorEchoMatched: !actualVendor || actualVendor === candidate.vendor,
      scoreEligible: false,
      errorCode: 'MODEL_ECHO_MISMATCH',
      errorDetail: `CLI echoed forbidden non-explicit model "${actualModel}"; expected "${candidate.model}".`,
    };
  }

  if (actualModel && actualModel.toLowerCase() !== candidate.model.toLowerCase()) {
    return {
      modelEchoMatched: false,
      vendorEchoMatched: !actualVendor || actualVendor === candidate.vendor,
      scoreEligible: false,
      errorCode: 'MODEL_ECHO_MISMATCH',
      errorDetail: `Model echo mismatch: expected "${candidate.model}", got "${actualModel}".`,
    };
  }

  if (actualVendor && actualVendor !== candidate.vendor) {
    return {
      modelEchoMatched: Boolean(actualModel),
      vendorEchoMatched: false,
      scoreEligible: false,
      errorCode: 'VENDOR_ECHO_MISMATCH',
      errorDetail: `Vendor echo mismatch: expected "${candidate.vendor}", got "${actualVendor}".`,
    };
  }

  if (Array.isArray(parsed.toolCalls) && parsed.toolCalls.length > 0) {
    return {
      modelEchoMatched: Boolean(actualModel),
      vendorEchoMatched: true,
      scoreEligible: false,
      errorCode: 'TOOLS_INVOKED',
      errorDetail: `Candidate invoked ${parsed.toolCalls.length} tool(s) in zero-tool exam mode.`,
    };
  }

  return {
    modelEchoMatched: Boolean(actualModel),
    modelIdentitySource: actualModel ? 'cli-output' : 'request-value',
    vendorIdentitySource: actualVendor ? 'cli-output' : allowPinnedCodex ? 'pinned-provider' : null,
    vendorEchoMatched: true,
    scoreEligible: true,
    errorCode: null,
    errorDetail: '',
  };
}

function writeSidecarRecord(sidecarDir, record) {
  if (!sidecarDir) return null;
  fs.mkdirSync(sidecarDir, { recursive: true, mode: 0o700 });
  const safeCase = String(record.caseId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const rand = crypto.randomBytes(4).toString('hex');
  const fileName = `${Date.now()}-${safeCase}-${record.candidateLabel}-${rand}.json`;
  const filePath = path.join(sidecarDir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  return filePath;
}

async function runCandidateInvocation({
  candidateLabel,
  prompt,
  caseId = 'unknown',
  repeatIndex = null,
  candidatesPath = DEFAULT_CANDIDATES_PATH,
  sidecarDir = process.env.PROMPT_EXAM_SIDECAR_DIR || null,
  timeoutMs = null,
  spawnFn = spawn,
  fetchFn = globalThis.fetch,
  endpointUrl = null,
  useDeepSeekApi = null,
  extraSafeEnv = {},
} = {}) {
  const startedAt = Date.now();
  const candidate = resolveCandidateByLabel(candidateLabel, candidatesPath);
  const promptStr = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  const promptBuf = Buffer.from(promptStr, 'utf8');

  if (promptBuf.length > candidate.maxInputBytes) {
    const rec = {
      candidateLabel: candidate.label,
      caseId,
      repeatIndex,
      registeredModel: candidate.model,
      registeredVendor: candidate.vendor,
      registeredTier: candidate.tier,
      actualModel: null,
      actualVendor: null,
      modelEchoMatched: false,
      scoreEligible: false,
      ok: false,
      errorCode: 'INPUT_TOO_LARGE',
      errorDetail: `Prompt byte length ${promptBuf.length} exceeds limit ${candidate.maxInputBytes}.`,
      exitCode: null,
      signal: null,
      durationMs: Date.now() - startedAt,
      promptBytes: promptBuf.length,
      promptSha256: sha256Hex(promptBuf),
      rawAnswer: '',
      rawAnswerBytes: 0,
      rawAnswerSha256: sha256Hex(''),
      trimmedDiffers: false,
      toolCalls: [],
      toolCallsCount: 0,
      usage: null,
      eventsCount: 0,
      isolatedCwd: null,
      timestamp: new Date().toISOString(),
    };
    const sidecarPath = writeSidecarRecord(sidecarDir, rec);
    return { ...rec, finalText: '', sidecarPath };
  }

  const effectiveTimeoutMs =
    Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : candidate.timeoutMs;
  const apiCandidate = candidate.adapter === 'api';
  if (apiCandidate && (path.resolve(candidatesPath) !== apiSeats.registryPath || !apiSeats.seats.has(candidateLabel))) {
    throw makeError('UNREGISTERED_API_SEAT', 'API candidate requires the registered endpoint.');
  }
  if (apiCandidate || useDeepSeekApi === true || (useDeepSeekApi !== false && isPinnedDeepSeekLeader(candidate, candidatesPath))) {
    return runDeepSeekLeaderApiInvocation({
      candidate,
      promptStr,
      promptBuf,
      caseId,
      repeatIndex,
      sidecarDir,
      effectiveTimeoutMs,
      startedAt,
      fetchFn,
      endpointUrl,
    });
  }
  const isolatedCwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `prompt-exam-cand-${candidate.label}-`))
  );
  let patchPath = null;
  if (candidate.adapter === 'dsh') {
    patchPath = writeDshReadOnlyPatch(isolatedCwd);
  }
  const codexKeyringHome = candidate.adapter === 'codex' ? process.env.PROMPT_EXAM_CODEX_KEYRING_HOME : null;
  const argv = buildCandidateArgv(candidate, { isolatedCwd, patchPath, useCodexKeyring: Boolean(codexKeyringHome) });
  const env = buildCandidateEnv({
    cliPath: candidate.cliPath,
    isolatedCwd,
    extraSafeEnv,
    adapter: candidate.adapter,
    codexKeyringHome,
    codexKeyringUserHome: process.env.PROMPT_EXAM_CODEX_KEYRING_USER_HOME,
  });

  let child = null;
  let settled = false;
  let timedOut = false;
  let outputExceeded = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timer = null;

  const cleanupIsolatedDir = () => {
    try {
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
    } catch (_) {}
  };

  const onParentSignal = () => {
    if (child) {
      killProcGroup(child, { graceMs: 150, maxWaitMs: 600 }).finally(cleanupIsolatedDir);
    } else {
      cleanupIsolatedDir();
    }
  };
  process.once('SIGINT', onParentSignal);
  process.once('SIGTERM', onParentSignal);

  const rawRun = await new Promise((resolve) => {
    const finish = async (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.removeListener('SIGINT', onParentSignal);
      process.removeListener('SIGTERM', onParentSignal);
      if (child) {
        await killProcGroup(child, { graceMs: 300, maxWaitMs: 1500 });
      }
      cleanupIsolatedDir();
      resolve(res);
    };

    try {
      child = spawnFn(candidate.cliPath, argv, {
        cwd: isolatedCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      finish({
        spawnError: err,
        exitCode: null,
        signal: null,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      finish({
        spawnError: null,
        exitCode: null,
        signal: 'SIGTERM',
      });
    }, effectiveTimeoutMs);

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        stdoutBytes += buf.length;
        if (stdoutBytes > candidate.maxOutputBytes) {
          outputExceeded = true;
          finish({ spawnError: null, exitCode: null, signal: 'SIGTERM' });
          return;
        }
        stdoutBuf += buf.toString('utf8');
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        stderrBytes += buf.length;
        if (stderrBytes <= candidate.maxOutputBytes) {
          stderrBuf += buf.toString('utf8');
        }
      });
    }

    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        child.stdin.write(promptBuf);
        child.stdin.end();
      } catch (_) {}
    }

    child.on('error', (err) => {
      finish({ spawnError: err, exitCode: null, signal: null });
    });

    child.on('close', (exitCode, signal) => {
      finish({ spawnError: null, exitCode, signal: signal || null });
    });
  });

  const durationMs = Date.now() - startedAt;
  const parsed = parseCandidateJsonl(stdoutBuf);

  let ok = false;
  let errorCode = null;
  let errorDetail = '';
  let modelEchoMatched = false;
  let modelIdentitySource = null;
  let vendorIdentitySource = null;
  let scoreEligible = false;

  if (rawRun.spawnError) {
    errorCode = rawRun.spawnError.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'CLI_FAILED';
    errorDetail = rawRun.spawnError.message || String(rawRun.spawnError);
  } else if (timedOut) {
    errorCode = 'TIMEOUT';
    errorDetail = `Candidate ${candidate.label} timed out after ${effectiveTimeoutMs}ms.`;
  } else if (outputExceeded) {
    errorCode = 'OUTPUT_LIMIT_EXCEEDED';
    errorDetail = `Candidate ${candidate.label} exceeded maxOutputBytes (${candidate.maxOutputBytes}).`;
  } else if (parsed.turnFailedError) {
    errorCode = classifyCliFailure(stderrBuf, parsed.turnFailedError);
    errorDetail = parsed.turnFailedError;
  } else if (rawRun.exitCode !== 0) {
    errorCode = classifyCliFailure(stderrBuf, '');
    errorDetail = `CLI exited with code ${rawRun.exitCode}${stderrBuf ? `: ${stderrBuf.trim().slice(0, 300)}` : ''}`;
  } else if (parsed.eventsCount === 0 || !parsed.turnCompleted) {
    errorCode = 'BAD_RESPONSE';
    errorDetail = 'CLI did not emit a completed JSONL turn.';
  } else if (typeof parsed.finalText !== 'string' || parsed.finalText.length === 0) {
    errorCode = 'MISSING_FINAL_ANSWER';
    errorDetail = 'CLI completed without a final answer text.';
  } else {
    const policy = evaluateIdentityAndPolicy(candidate, parsed, {
      allowPinnedCodex: isPinnedOpenAICodex(candidate, candidatesPath),
    });
    modelEchoMatched = policy.modelEchoMatched;
    modelIdentitySource = policy.modelIdentitySource ?? null;
    vendorIdentitySource = policy.vendorIdentitySource ?? null;
    scoreEligible = policy.scoreEligible;
    errorCode = policy.errorCode;
    errorDetail = policy.errorDetail;
    ok = policy.scoreEligible;
  }

  const rawAnswer = typeof parsed.finalText === 'string' ? parsed.finalText : '';
  const rawAnswerBuf = Buffer.from(rawAnswer, 'utf8');
  const record = {
    candidateLabel: candidate.label,
    caseId,
    repeatIndex,
    registeredModel: candidate.model,
    registeredVendor: candidate.vendor,
    registeredTier: candidate.tier,
    actualModel: parsed.actualModel,
    actualVendor: parsed.actualVendor,
    modelEchoMatched,
    modelIdentitySource,
    vendorIdentitySource,
    modelNote: modelIdentitySource === 'request-value' ? REQUESTED_MODEL_NOTE : null,
    scoreEligible,
    ok,
    errorCode,
    errorDetail,
    exitCode: rawRun.exitCode,
    signal: rawRun.signal,
    durationMs,
    promptBytes: promptBuf.length,
    promptSha256: sha256Hex(promptBuf),
    rawAnswer,
    rawAnswerBytes: rawAnswerBuf.length,
    rawAnswerSha256: sha256Hex(rawAnswerBuf),
    trimmedDiffers: rawAnswer !== rawAnswer.trim(),
    toolCalls: parsed.toolCalls,
    toolCallsCount: parsed.toolCalls.length,
    usage: parsed.usage,
    eventsCount: parsed.eventsCount,
    isolatedCwd,
    timestamp: new Date().toISOString(),
  };

  const sidecarPath = writeSidecarRecord(sidecarDir, record);
  return {
    ...record,
    finalText: ok ? rawAnswer : '',
    sidecarPath,
  };
}

function readPromptfooContext(contextArg) {
  const metadata = { caseId: 'unknown', repeatIndex: null };
  if (typeof contextArg !== 'string' || !contextArg.trim()) return metadata;
  try {
    const ctx = JSON.parse(contextArg);
    if (ctx && ctx.vars && typeof ctx.vars.caseId === 'string' && ctx.vars.caseId.trim()) {
      metadata.caseId = ctx.vars.caseId.trim();
    } else if (ctx && ctx.test && typeof ctx.test.description === 'string' && ctx.test.description.trim()) {
      metadata.caseId = ctx.test.description.trim().slice(0, 48);
    }
    if (Number.isInteger(ctx?.repeatIndex) && ctx.repeatIndex >= 0) metadata.repeatIndex = ctx.repeatIndex;
  } catch (_) {}
  return metadata;
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const candidateLabel = process.argv[2];
  const promptArg = process.argv[3];
  const contextArg = process.argv[5];
  const candidatesPath = process.env.PROMPT_EXAM_CANDIDATES_PATH || DEFAULT_CANDIDATES_PATH;

  if (!candidateLabel) {
    process.stderr.write('Usage: node ./bin/candidate.cjs <candidateLabel> [prompt]\n');
    process.exit(2);
  }

  let promptText;
  if (promptArg === undefined || promptArg === '--stdin') {
    promptText = await readAllStdin();
  } else {
    promptText = promptArg;
  }

  try {
    const res = await runCandidateInvocation({
      candidateLabel,
      prompt: promptText,
      ...readPromptfooContext(contextArg),
      candidatesPath,
    });
    if (!res.ok || !res.scoreEligible) {
      if (contextArg && process.env.PROMPT_EXAM_SIDECAR_DIR) {
        // Promptfoo retries error messages marked as transient. Keep the exact reason in the sidecar.
        process.stderr.write('[CANDIDATE_FAILED] See the exam sidecar.\n');
      } else {
        process.stderr.write(`[${res.errorCode || 'CANDIDATE_FAILED'}] ${res.errorDetail}\n`);
      }
      process.exit(1);
    }
    process.stdout.write(res.finalText);
  } catch (err) {
    process.stderr.write(`[${err.code || 'CANDIDATE_ERROR'}] ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  EXAM_ROOT,
  DEFAULT_CANDIDATES_PATH,
  REQUESTED_MODEL_NOTE,
  DEEPSEEK_API_URL,
  DEEPSEEK_WIRE_MODEL_MAP,
  EXAM_ENV_MARKER,
  ALLOWED_ADAPTERS,
  FORBIDDEN_LABELS,
  FORBIDDEN_MODEL_VALUES,
  DSH_DISABLED_PLUGINS,
  validateCandidateEntry,
  loadCandidateRegistry,
  resolveCandidateByLabel,
  writeDshReadOnlyPatch,
  buildCandidateArgv,
  buildCandidateEnv,
  hasRequestedCodexModel,
  isPinnedOpenAICodex,
  isPinnedDeepSeekLeader,
  resolveDeepSeekWireModel,
  buildDeepSeekLeaderMessages,
  buildDeepSeekLeaderRequestBody,
  killProcGroup,
  parseCandidateJsonl,
  evaluateIdentityAndPolicy,
  runCandidateInvocation,
};
