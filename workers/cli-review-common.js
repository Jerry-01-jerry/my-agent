// CLI 复核适配器公共底座（Qoder / CodeBuddy / Copilot 共用）。
// 安全约束：
// - 只从空环境构造子进程 env 白名单，绝不透传任何 API key / token / 代理 / NODE_OPTIONS / SSH_AUTH_SOCK；
// - 每次复核在全新空临时目录运行，绝不指向项目目录或家目录；
// - 输入仅走 stdin，不把 diff 或提示词放进 argv；
// - 超时或取消时通过 detached 进程组彻底杀清子进程树；
// - 绝不读写 .env 或任何 CLI 凭据目录，不修改 CLI 全局配置。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  buildTrustedPath,
  createJsonlLineParser,
} = require('../providers/openai');
const {
  ErrorCode,
  sanitizeErrorDetail,
  notifyInferenceStart,
  notifyInferenceEnd,
} = require('../providers/chat-completions');

const DEFAULT_REVIEW_TIMEOUT_MS = 90 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 6000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_ENV_KEY_RE = /(key|token|secret|pass|auth|cookie|credential|session|bearer|proxy|node_options|ssh_auth_sock|ld_preload|dyld_)/i;

function findCliBinary(binName, { envOverrideKey = null, extraDirs = [] } = {}) {
  if (envOverrideKey && typeof process.env[envOverrideKey] === 'string' && process.env[envOverrideKey].trim()) {
    return process.env[envOverrideKey].trim();
  }

  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = path.resolve(d);
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(norm);
  };

  for (const d of (process.env.PATH || '').split(path.delimiter)) addDir(d);
  const home = os.homedir();
  if (home) {
    addDir(path.join(home, '.local', 'bin'));
    addDir(path.join(home, '.npm-global', 'bin'));
    addDir(path.join(home, 'bin'));
  }
  addDir('/opt/homebrew/bin');
  addDir('/usr/local/bin');
  addDir('/usr/bin');
  for (const d of Array.isArray(extraDirs) ? extraDirs : []) addDir(d);

  for (const dir of dirs) {
    const full = path.join(dir, binName);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch (_) {}
  }
  return null;
}

// 构造最小化白名单子进程环境：不含任何 API key / token / 代理 / NODE_OPTIONS。
function buildCliReviewerEnv({ binPath = null, tmpDir = null, extraSafeEnv = {} } = {}) {
  const out = {
    PATH: buildTrustedPath(binPath),
    LANG: process.env.LANG || 'en_US.UTF-8',
  };
  if (process.env.HOME) out.HOME = process.env.HOME;
  if (process.env.LC_ALL) out.LC_ALL = process.env.LC_ALL;
  if (tmpDir) {
    out.TMPDIR = tmpDir;
    out.TMP = tmpDir;
    out.TEMP = tmpDir;
  }
  if (extraSafeEnv && typeof extraSafeEnv === 'object') {
    for (const [k, v] of Object.entries(extraSafeEnv)) {
      if (typeof k !== 'string' || !k || v === undefined || v === null) continue;
      if (FORBIDDEN_ENV_KEY_RE.test(k)) continue;
      out[k] = String(v);
    }
  }
  return out;
}

function createEmptyTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function cleanupTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

// 适配器层专用进程组清理：语义同 providers/openai.js 的 killProcAndWait，
// 但所有定时器保持 ref'd —— openai 版全部 unref，独立脚本里事件循环排空后
// 进程静默退出、await 永不返回（R8-A3 根因）。这里保证 maxWaitMs 内必 resolve。
function killCliProcGroup(child, { graceMs = 1000, maxWaitMs = 3000 } = {}) {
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
      if (err && err.code === 'EPERM') return true;
      return false;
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

    killTimer = setTimeout(() => {
      sendSignal('SIGKILL');
    }, graceMs);

    pollTimer = setInterval(() => {
      if (!isGroupAlive()) finish();
    }, 50);

    hardTimer = setTimeout(() => {
      sendSignal('SIGKILL');
      finish();
    }, maxWaitMs);
  });
}

function formatReviewMessagesToPrompt(messages = []) {
  const parts = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
    if (m.role === 'system') {
      parts.push(m.content.trim());
    } else if (m.role === 'user') {
      parts.push(m.content.trim());
    } else {
      parts.push(`[${m.role || 'context'}]\n${m.content.trim()}`);
    }
  }
  return parts.join('\n\n') + '\n';
}

function classifyCliError(rawText, exitCode = 1) {
  const text = String(rawText || '');
  if (/(?:not logged in|not authenticated|authentication required|unauthorized|please login|run .*login|401\b)/i.test(text)) {
    return { error: ErrorCode.AUTH, status: 401 };
  }
  if (/(?:quota|insufficient.*(?:credit|balance|quota)|usage limit|billing|out of credits|402\b)/i.test(text)) {
    return { error: ErrorCode.QUOTA, status: 402 };
  }
  if (/(?:rate[\s_-]?limit|too many requests|429\b|rpm|tpm|throttl)/i.test(text)) {
    return { error: ErrorCode.RATE_LIMIT, status: 429 };
  }
  if (/(?:503\b|502\b|504\b|overloaded|service unavailable|temporarily unavailable|bad gateway)/i.test(text)) {
    return { error: ErrorCode.OVERLOADED, status: 503 };
  }
  if (/(?:econnrefused|enotfound|etimedout|econnreset|network error|fetch failed|socket hang up)/i.test(text)) {
    return { error: ErrorCode.NETWORK, status: 0 };
  }
  return { error: ErrorCode.CLI_FAILED, status: exitCode === 0 ? 0 : 0 };
}

function inferVendorFromModel(modelName, explicitVendor = null) {
  const ev = typeof explicitVendor === 'string' ? explicitVendor.trim().toLowerCase() : '';
  if (ev) {
    if (ev === 'openai' || ev.includes('openai')) return 'openai';
    if (ev === 'anthropic' || ev.includes('anthropic') || ev.includes('claude')) return 'anthropic';
    if (ev === 'google' || ev === 'gemini' || ev.includes('google')) return 'gemini';
    if (ev === 'tencent' || ev.includes('tencent') || ev.includes('hunyuan')) return 'tencent';
    if (ev === 'alibaba' || ev.includes('alibaba') || ev.includes('qwen') || ev.includes('dashscope')) return 'alibaba';
    if (ev === 'deepseek' || ev.includes('deepseek')) return 'deepseek';
    if (ev === 'zhipu' || ev.includes('zhipu') || ev.includes('glm')) return 'zhipu';
    if (ev === 'kimi' || ev.includes('kimi') || ev.includes('moonshot')) return 'kimi';
    if (ev === 'minimax' || ev.includes('minimax')) return 'minimax';
    if (ev === 'step' || ev === 'stepfun' || ev.includes('step')) return 'stepfun';
    if (ev === 'xiaomi' || ev.includes('xiaomi') || ev.includes('mimo')) return 'xiaomi';
  }

  const m = typeof modelName === 'string' ? modelName.trim().toLowerCase() : '';
  if (!m || m === 'auto' || m === 'fusion') return 'uncertain';
  if (m === 'space-bunny') return 'unknown';
  if (/^(?:hy4|hunyuan)/.test(m)) return 'tencent';
  if (/^deepseek/.test(m)) return 'deepseek';
  if (/^glm/.test(m)) return 'zhipu';
  if (/^(?:kimi|moonshot)/.test(m)) return 'kimi';
  if (/^minimax/.test(m)) return 'minimax';
  if (/^step/.test(m)) return 'stepfun';
  if (/^mimo/.test(m)) return 'xiaomi';
  if (/^(?:qwen|qmodel)/.test(m)) return 'alibaba';
  if (/^(?:gpt|o1|o3|o4|codex|openai)/.test(m)) return 'openai';
  if (/^(?:claude|sonnet|opus|haiku)/.test(m)) return 'anthropic';
  if (/^gemini/.test(m)) return 'gemini';
  return 'uncertain';
}

// 通用无副作用 ACP 登录探测（initialize -> session/new -> 可选 session/close，不发任何模型推理请求）。
function probeAcpLoginStatus({
  bin,
  args = [],
  extraSafeEnv = {},
  spawnFn = spawn,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  sendSessionClose = false,
} = {}) {
  if (!bin) {
    return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
  }

  let tmpDir = null;
  try {
    tmpDir = createEmptyTempDir('my-agent-acp-probe-');
  } catch (_) {
    return Promise.resolve({ authKind: 'cli', available: null, error: null });
  }

  return new Promise((resolve) => {
    let settled = false;
    let stage = 'init';
    let stderrBuf = '';
    let stdoutRaw = '';
    let child = null;

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        try { child.stdin?.end(); } catch (_) {}
        await killCliProcGroup(child, { graceMs: 300, maxWaitMs: 1200 });
      }
      cleanupTempDir(tmpDir);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ authKind: 'cli', available: null, error: null });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnFn(bin, args, {
        cwd: tmpDir,
        env: buildCliReviewerEnv({ binPath: bin, tmpDir, extraSafeEnv }),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        finish({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
      return;
    }

    const parser = createJsonlLineParser((msg) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (stage === 'init' && msg.id === 1) {
        if (msg.error) {
          const errStr = JSON.stringify(msg.error);
          if (/auth|login|unauth|-32000/i.test(errStr)) {
            finish({ authKind: 'cli', available: false, error: 'AUTH' });
          } else {
            finish({ authKind: 'cli', available: null, error: null });
          }
          return;
        }
        stage = 'session';
        try {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: tmpDir, mcpServers: [] },
            }) + '\n'
          );
        } catch (_) {
          finish({ authKind: 'cli', available: null, error: null });
        }
        return;
      }

      if (stage === 'session' && msg.id === 2) {
        if (msg.error) {
          const errStr = JSON.stringify(msg.error);
          if (msg.error.code === -32000 || /auth|login|unauth|credential|sign in/i.test(errStr)) {
            finish({ authKind: 'cli', available: false, error: 'AUTH' });
          } else {
            finish({ authKind: 'cli', available: null, error: null });
          }
          return;
        }
        if (msg.result && typeof msg.result === 'object') {
          if (sendSessionClose && msg.result.sessionId) {
            try {
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 3,
                  method: 'session/close',
                  params: { sessionId: msg.result.sessionId },
                }) + '\n'
              );
            } catch (_) {}
          }
          finish({ authKind: 'cli', available: true });
          return;
        }
        finish({ authKind: 'cli', available: null, error: null });
      }
    });

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdoutRaw.length < 16384) stdoutRaw += chunk;
        if (!settled) parser.push(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 16384) stderrBuf += chunk;
      });
    }
    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: 'my_agent_availability_probe', version: '1' },
            },
          }) + '\n'
        );
      } catch (_) {
        finish({ authKind: 'cli', available: null, error: null });
        return;
      }
    }

    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        finish({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      parser.flush();
      if (settled) return;
      const combined = `${stderrBuf}\n${stdoutRaw}`;
      if (/(?:not logged in|not authenticated|authentication required|unauthorized|please login|401\b)/i.test(combined)) {
        finish({ authKind: 'cli', available: false, error: 'AUTH' });
      } else if (code !== 0) {
        finish({ authKind: 'cli', available: null, error: null });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
    });
  });
}

// 通用 CLI 复核执行器：空临时目录、stdin 喂入、白名单 env、超时与取消清理、quota 记账。
async function runCliReviewProcess({
  providerId,
  bin,
  buildArgv,
  parseOutput,
  messages,
  options = {},
  extraSafeEnv = {},
  spawnFn = spawn,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
}) {
  if (!bin) {
    return { ok: false, error: ErrorCode.CLI_NOT_FOUND, detail: `未安装 ${providerId} CLI` };
  }
  const signal = options.signal || null;
  if (signal && signal.aborted) {
    return { ok: false, error: ErrorCode.CANCELLED, detail: '复核已取消' };
  }

  let tmpDir = null;
  let argv = null;
  try {
    tmpDir = createEmptyTempDir(`my-agent-review-${providerId}-`);
    argv = buildArgv(tmpDir);
  } catch (err) {
    cleanupTempDir(tmpDir);
    return {
      ok: false,
      error: ErrorCode.CLI_FAILED,
      detail: sanitizeErrorDetail((err && err.message) || err),
    };
  }

  const effectiveTimeout =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : timeoutMs;
  const promptText = formatReviewMessagesToPrompt(messages);
  const envObj = buildCliReviewerEnv({ binPath: bin, tmpDir, extraSafeEnv });
  const startedAt = notifyInferenceStart({ providerId, channel: providerId });

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let child = null;

    const finalize = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      }
      if (child) {
        await killCliProcGroup(child, { graceMs: 1000, maxWaitMs: 3000 });
      }
      cleanupTempDir(tmpDir);
      notifyInferenceEnd({
        providerId,
        channel: providerId,
        ok: Boolean(res && res.ok),
        errorCode: res && !res.ok ? res.error : null,
        status: (res && typeof res.status === 'number' ? res.status : 0),
        detail: res && !res.ok ? res.detail || '' : '',
        retryAfterMs: res && typeof res.retryAfterMs === 'number' ? res.retryAfterMs : null,
        resetAtMs: res && typeof res.resetAtMs === 'number' ? res.resetAtMs : null,
        startedAt,
      });
      resolve(res);
    };

    const onAbort = () => {
      cancelled = true;
      finalize({ ok: false, error: ErrorCode.CANCELLED, detail: '复核已取消' });
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      finalize({ ok: false, error: ErrorCode.TIMEOUT, detail: `${providerId} CLI 复核超时（${Math.round(effectiveTimeout / 1000)}s）` });
    }, effectiveTimeout);
    timer.unref?.();

    try {
      child = spawnFn(bin, argv, {
        cwd: tmpDir,
        env: envObj,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? ErrorCode.CLI_NOT_FOUND : ErrorCode.CLI_FAILED;
      finalize({ ok: false, error: code, detail: sanitizeErrorDetail((err && err.message) || err) });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT_BYTES) {
          stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
        }
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_OUTPUT_BYTES) {
          stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
        }
      });
    }
    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        child.stdin.end(promptText, 'utf8');
      } catch (_) {}
    }

    child.on('error', (err) => {
      const code = err && err.code === 'ENOENT' ? ErrorCode.CLI_NOT_FOUND : ErrorCode.CLI_FAILED;
      finalize({ ok: false, error: code, detail: sanitizeErrorDetail((err && err.message) || err) });
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      if (cancelled) {
        finalize({ ok: false, error: ErrorCode.CANCELLED, detail: '复核已取消' });
        return;
      }
      if (timedOut) {
        finalize({ ok: false, error: ErrorCode.TIMEOUT, detail: `${providerId} CLI 复核超时` });
        return;
      }
      try {
        const parsed = parseOutput({ stdout, stderr, code, signal: exitSignal, argv, tmpDir });
        finalize(parsed);
      } catch (err) {
        finalize({
          ok: false,
          error: ErrorCode.BAD_RESPONSE,
          detail: sanitizeErrorDetail((err && err.message) || err),
        });
      }
    });
  });
}

module.exports = {
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  FORBIDDEN_ENV_KEY_RE,
  findCliBinary,
  buildCliReviewerEnv,
  createEmptyTempDir,
  cleanupTempDir,
  formatReviewMessagesToPrompt,
  classifyCliError,
  inferVendorFromModel,
  killCliProcGroup,
  probeAcpLoginStatus,
  runCliReviewProcess,
};
