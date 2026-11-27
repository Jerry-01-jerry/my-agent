// Qoder CLI (qoderclicn) 独立复核适配器。
// - 仅用于项目模式独立复核，不赋予写手权限；
// - 在空临时目录中运行，通过 stdin 接收脱敏 diff/测试结果/验收项；
// - 强制关闭所有 MCP（--mcp-config '{"mcpServers":{}}' --strict-mcp-config）和内置工具（--tools ""）；
// - 默认显式传 -m Qwen4-Max（阿里 Qwen 厂商），不改全局配置；
// - 可用性检查通过 `qoderclicn status -o json`（无副作用、不读 ~/.qoder-cn）。
const { spawn } = require('child_process');
const {
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  findCliBinary,
  buildCliReviewerEnv,
  createEmptyTempDir,
  cleanupTempDir,
  classifyCliError,
  inferVendorFromModel,
  killCliProcGroup,
  runCliReviewProcess,
} = require('./cli-review-common');
const { ErrorCode, sanitizeErrorDetail } = require('../providers/chat-completions');

const ID = 'qoder';
const LABEL = 'Qoder CLI';
const BIN_NAME = 'qoderclicn';
const DEFAULT_MODEL = 'Qwen4-Max';
const DEFAULT_FAMILY = 'alibaba';

function findQoderBinary() {
  return findCliBinary(BIN_NAME, { envOverrideKey: 'QODER_CLI_BIN' });
}

function buildQoderReviewArgv(emptyTmpDir, { model = DEFAULT_MODEL } = {}) {
  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_MODEL;
  return [
    '-p',
    '-o',
    'json',
    '--no-session-persistence',
    '--permission-mode',
    'default',
    '--tools',
    '',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--strict-mcp-config',
    '-w',
    emptyTmpDir,
    '-m',
    effectiveModel,
  ];
}

function parseQoderOutput({ stdout = '', stderr = '', code = 0, requestedModel = DEFAULT_MODEL } = {}) {
  const raw = String(stdout || '').trim();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj && typeof obj === 'object') {
            parsed = obj;
            break;
          }
        } catch (_) {}
      }
    }
  }

  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0) {
      return {
        ok: false,
        error: ErrorCode.TOOLS_UNSUPPORTED,
        detail: 'Qoder 复核尝试调用工具被拦截。',
      };
    }
    // 输出里一旦出现工具调用痕迹（即使未被拦截）也必须拒收
    const hasToolCall =
      (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) ||
      (parsed.message && Array.isArray(parsed.message.tool_calls) && parsed.message.tool_calls.length > 0) ||
      (Array.isArray(parsed.content) &&
        parsed.content.some((c) => c && (c.type === 'tool_use' || c.type === 'function_call' || c.type === 'tool_call')));
    if (hasToolCall) {
      return {
        ok: false,
        error: ErrorCode.TOOLS_UNSUPPORTED,
        detail: 'Qoder 复核输出含工具调用，已拒绝采纳。',
      };
    }
    if (parsed.is_error === true || code !== 0) {
      const errText = `${parsed.result || parsed.error || ''}\n${stderr}`;
      const cls = classifyCliError(errText, code);
      return {
        ok: false,
        error: cls.error,
        status: cls.status,
        detail: sanitizeErrorDetail(parsed.result || stderr || `Qoder CLI 退出码 ${code}`),
      };
    }

    const content = typeof parsed.result === 'string' ? parsed.result : '';
    if (!content.trim()) {
      return { ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Qoder CLI 返回内容为空。' };
    }

    // 检查 modelUsage 中的实际模型名（qmodel_latest 归属阿里 Qwen；若显式返回他厂模型按实际厂商算）
    const usageKeys =
      parsed.modelUsage && typeof parsed.modelUsage === 'object'
        ? Object.keys(parsed.modelUsage).filter(Boolean)
        : [];
    const observedModel = usageKeys[0] || requestedModel;
    let actualVendor = inferVendorFromModel(observedModel);
    if (actualVendor === 'uncertain') {
      actualVendor = inferVendorFromModel(requestedModel);
    }
    if (actualVendor === 'uncertain') {
      actualVendor = DEFAULT_FAMILY;
    }

    const u = parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : {};
    return {
      ok: true,
      message: { role: 'assistant', content },
      usage: {
        inputTokens: Number(u.input_tokens) || 0,
        outputTokens: Number(u.output_tokens) || 0,
      },
      actualModel: requestedModel || observedModel,
      observedModel,
      actualVendor,
    };
  }

  const combined = `${stderr}\n${raw}`;
  const cls = classifyCliError(combined, code);
  return {
    ok: false,
    error: cls.error,
    status: cls.status,
    detail: sanitizeErrorDetail(stderr || raw || `Qoder CLI 执行失败（exit=${code}）`),
  };
}

function getQoderAvailability({
  binFinder = findQoderBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const bin = typeof binFinder === 'function' ? binFinder() : null;
  if (!bin) {
    return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
  }

  let tmpDir = null;
  try {
    tmpDir = createEmptyTempDir('my-agent-qoder-status-');
  } catch (_) {
    return Promise.resolve({ authKind: 'cli', available: null, error: null });
  }

  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let errBuf = '';
    let child = null;

    const finish = async (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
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
      child = spawnFn(bin, ['status', '-o', 'json'], {
        cwd: tmpDir,
        env: buildCliReviewerEnv({ binPath: bin, tmpDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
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

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        if (out.length < 16384) out += c;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => {
        if (errBuf.length < 16384) errBuf += c;
      });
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
      try {
        const parsed = JSON.parse(out.trim());
        if (parsed && typeof parsed.logged_in === 'boolean') {
          if (parsed.logged_in) {
            finish({ authKind: 'cli', available: true });
          } else {
            finish({ authKind: 'cli', available: false, error: 'AUTH' });
          }
          return;
        }
      } catch (_) {}
      const combined = `${out}\n${errBuf}`;
      if (/(?:not logged in|not authenticated|logged_in["']?\s*:\s*false)/i.test(combined)) {
        finish({ authKind: 'cli', available: false, error: 'AUTH' });
      } else if (code === 0 && /logged in|authenticated/i.test(combined)) {
        finish({ authKind: 'cli', available: true });
      } else {
        finish({ authKind: 'cli', available: null, error: null });
      }
    });
  });
}

function createQoderReviewer({
  binFinder = findQoderBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
} = {}) {
  async function reviewChat(messages, options = {}) {
    const bin = typeof binFinder === 'function' ? binFinder() : null;
    const requestedModel =
      typeof options.model === 'string' && options.model.trim() ? options.model.trim() : DEFAULT_MODEL;
    return runCliReviewProcess({
      providerId: ID,
      bin,
      buildArgv: (tmpDir) => buildQoderReviewArgv(tmpDir, { model: requestedModel }),
      parseOutput: (io) => parseQoderOutput({ ...io, requestedModel }),
      messages,
      options,
      spawnFn,
      timeoutMs,
    });
  }

  return {
    id: ID,
    label: LABEL,
    family: DEFAULT_FAMILY,
    defaultModel: DEFAULT_MODEL,
    authKind: 'cli',
    supportsToolCalls: false,
    projectChat: reviewChat,
    chat: reviewChat,
    getAvailability: (opts = {}) => getQoderAvailability({ binFinder, spawnFn, ...opts }),
    getProjectAvailability: (opts = {}) => getQoderAvailability({ binFinder, spawnFn, ...opts }),
  };
}

const defaultInstance = createQoderReviewer();

module.exports = {
  ID,
  LABEL,
  BIN_NAME,
  DEFAULT_MODEL,
  DEFAULT_FAMILY,
  findQoderBinary,
  buildQoderReviewArgv,
  parseQoderOutput,
  getQoderAvailability,
  createQoderReviewer,
  defaultInstance,
};
