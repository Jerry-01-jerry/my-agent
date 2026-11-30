#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const EXAM_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CANDIDATES_PATH = path.join(EXAM_ROOT, 'candidates.json');

const ALLOWED_ADAPTERS = Object.freeze(new Set(['codex', 'dsh']));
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
  if (!cliPath || CONTROL_CHAR_RE.test(cliPath) || !path.isAbsolute(cliPath)) {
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
function buildCandidateArgv(candidate, { isolatedCwd, patchPath = null } = {}) {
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
      '-c',
      'web_search="disabled"',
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

function buildCandidateEnv({ cliPath, isolatedCwd, extraSafeEnv = {} } = {}) {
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

function evaluateIdentityAndPolicy(candidate, parsed) {
  const actualModel = typeof parsed.actualModel === 'string' ? parsed.actualModel.trim() : '';
  const actualVendor = typeof parsed.actualVendor === 'string' ? parsed.actualVendor.trim().toLowerCase() : '';

  if (!actualModel) {
    return {
      modelEchoMatched: false,
      vendorEchoMatched: !actualVendor || actualVendor === candidate.vendor,
      scoreEligible: false,
      errorCode: 'MODEL_ECHO_MISSING',
      errorDetail: `CLI response did not echo actual model identity; expected ${candidate.model}.`,
    };
  }

  if (FORBIDDEN_MODEL_VALUES.has(actualModel.toLowerCase())) {
    return {
      modelEchoMatched: false,
      vendorEchoMatched: !actualVendor || actualVendor === candidate.vendor,
      scoreEligible: false,
      errorCode: 'MODEL_ECHO_MISMATCH',
      errorDetail: `CLI echoed forbidden non-explicit model "${actualModel}"; expected "${candidate.model}".`,
    };
  }

  if (actualModel.toLowerCase() !== candidate.model.toLowerCase()) {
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
      modelEchoMatched: true,
      vendorEchoMatched: false,
      scoreEligible: false,
      errorCode: 'VENDOR_ECHO_MISMATCH',
      errorDetail: `Vendor echo mismatch: expected "${candidate.vendor}", got "${actualVendor}".`,
    };
  }

  if (Array.isArray(parsed.toolCalls) && parsed.toolCalls.length > 0) {
    return {
      modelEchoMatched: true,
      vendorEchoMatched: true,
      scoreEligible: false,
      errorCode: 'TOOLS_INVOKED',
      errorDetail: `Candidate invoked ${parsed.toolCalls.length} tool(s) in zero-tool exam mode.`,
    };
  }

  return {
    modelEchoMatched: true,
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
  candidatesPath = DEFAULT_CANDIDATES_PATH,
  sidecarDir = process.env.PROMPT_EXAM_SIDECAR_DIR || null,
  timeoutMs = null,
  spawnFn = spawn,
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
  const isolatedCwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `prompt-exam-cand-${candidate.label}-`))
  );
  let patchPath = null;
  if (candidate.adapter === 'dsh') {
    patchPath = writeDshReadOnlyPatch(isolatedCwd);
  }
  const argv = buildCandidateArgv(candidate, { isolatedCwd, patchPath });
  const env = buildCandidateEnv({
    cliPath: candidate.cliPath,
    isolatedCwd,
    extraSafeEnv,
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
    const policy = evaluateIdentityAndPolicy(candidate, parsed);
    modelEchoMatched = policy.modelEchoMatched;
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
    registeredModel: candidate.model,
    registeredVendor: candidate.vendor,
    registeredTier: candidate.tier,
    actualModel: parsed.actualModel,
    actualVendor: parsed.actualVendor,
    modelEchoMatched,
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

function extractCaseIdFromContextArg(contextArg) {
  if (typeof contextArg !== 'string' || !contextArg.trim()) return 'unknown';
  try {
    const ctx = JSON.parse(contextArg);
    if (ctx && ctx.vars && typeof ctx.vars.caseId === 'string' && ctx.vars.caseId.trim()) {
      return ctx.vars.caseId.trim();
    }
    if (ctx && ctx.test && typeof ctx.test.description === 'string' && ctx.test.description.trim()) {
      return ctx.test.description.trim().slice(0, 48);
    }
  } catch (_) {}
  return 'unknown';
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

  const caseId = extractCaseIdFromContextArg(contextArg);
  try {
    const res = await runCandidateInvocation({
      candidateLabel,
      prompt: promptText,
      caseId,
      candidatesPath,
    });
    if (!res.ok || !res.scoreEligible) {
      process.stderr.write(`[${res.errorCode || 'CANDIDATE_FAILED'}] ${res.errorDetail}\n`);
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
  killProcGroup,
  parseCandidateJsonl,
  evaluateIdentityAndPolicy,
  runCandidateInvocation,
};
