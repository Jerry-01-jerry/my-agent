// CodeBuddy CLI (codebuddy) 独立复核适配器。
// - 仅用于项目模式独立复核，不赋予写手权限；
// - 每次调用必须显式传会话级 --model <id>（不改全局配置）；默认 hy4std（腾讯，0.29x）；
// - 严禁选用未知厂商模型 space-bunny；
// - 厂商按模型名与实际输出模型双校验（hy4*=腾讯、deepseek*=DeepSeek、glm*=智谱、kimi*=月之暗面、minimax*=MiniMax、step*=阶跃、mimo*=小米）；
// - 在空临时目录中运行，强制关闭所有 MCP（--mcp-config '{"mcpServers":{}}' --strict-mcp-config）与内置工具（--tools ""）；
// - 可用性检查通过官方 stdio ACP 握手（--acp --no-session-persistence，initialize -> session/new），无模型推理、不读 ~/.codebuddy。
const { spawn } = require('child_process');
const {
  DEFAULT_REVIEW_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  findCliBinary,
  classifyCliError,
  inferVendorFromModel,
  probeAcpLoginStatus,
  runCliReviewProcess,
} = require('./cli-review-common');
const { ErrorCode, sanitizeErrorDetail } = require('../providers/chat-completions');

const ID = 'codebuddy';
const LABEL = 'CodeBuddy CLI';
const BIN_NAME = 'codebuddy';
const DEFAULT_MODEL = 'hy4std';

// 依据 Muse 11-24 18:14 补充：列出可选模型与积分倍率，剔除未知厂商 space-bunny。
const CODEBUDDY_MODELS = Object.freeze([
  { id: 'hy4std', multiplier: 0.29, multiplierText: '0.29x', vendor: 'tencent', vendorLabel: '腾讯' },
  { id: 'hy4flash-free', multiplier: 0.0, multiplierText: '0.00x', vendor: 'tencent', vendorLabel: '腾讯' },
  { id: 'hy4flash', multiplier: 0.03, multiplierText: '0.03x', vendor: 'tencent', vendorLabel: '腾讯' },
  { id: 'deepseek-v4.1-flash', multiplier: 0.11, multiplierText: '0.11x', vendor: 'deepseek', vendorLabel: 'DeepSeek' },
  { id: 'deepseek-v4-pro', multiplier: 0.51, multiplierText: '0.51x', vendor: 'deepseek', vendorLabel: 'DeepSeek' },
  { id: 'glm-5.3', multiplier: 0.69, multiplierText: '0.69x', vendor: 'zhipu', vendorLabel: '智谱' },
  { id: 'glm-5.3-flash', multiplier: 0.08, multiplierText: '0.08x', vendor: 'zhipu', vendorLabel: '智谱' },
  { id: 'glm-5.2', multiplier: 0.79, multiplierText: '0.79x', vendor: 'zhipu', vendorLabel: '智谱' },
  { id: 'minimax-m3.1-flash', multiplier: 0.08, multiplierText: '0.08x', vendor: 'minimax', vendorLabel: 'MiniMax' },
  { id: 'minimax-m2.7', multiplier: 0.19, multiplierText: '0.19x', vendor: 'minimax', vendorLabel: 'MiniMax' },
  { id: 'kimi-k3.1-pro', multiplier: 0.97, multiplierText: '0.97x', vendor: 'kimi', vendorLabel: '月之暗面' },
  { id: 'kimi-k3-1', multiplier: 1.62, multiplierText: '1.62x', vendor: 'kimi', vendorLabel: '月之暗面' },
  { id: 'kimi-k2.8-preview', multiplier: 0.77, multiplierText: '0.77x', vendor: 'kimi', vendorLabel: '月之暗面' },
  { id: 'step-5-preview', multiplier: 0.33, multiplierText: '0.33x', vendor: 'stepfun', vendorLabel: '阶跃' },
  { id: 'mimo-v2.6-pro', multiplier: 0.13, multiplierText: '0.13x', vendor: 'xiaomi', vendorLabel: '小米' },
]);

const CODEBUDDY_MODEL_MAP = new Map(CODEBUDDY_MODELS.map((m) => [m.id, m]));
const FORBIDDEN_CODEBUDDY_MODELS = new Set(['space-bunny']);

function isAllowedCodeBuddyModel(modelId) {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  if (!trimmed || FORBIDDEN_CODEBUDDY_MODELS.has(trimmed.toLowerCase())) return false;
  return CODEBUDDY_MODEL_MAP.has(trimmed);
}

function getCodeBuddyModelMeta(modelId) {
  if (!isAllowedCodeBuddyModel(modelId)) return null;
  return { ...CODEBUDDY_MODEL_MAP.get(modelId.trim()) };
}

function getCodeBuddyModelVendor(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) return 'unknown';
  const trimmed = modelId.trim();
  if (FORBIDDEN_CODEBUDDY_MODELS.has(trimmed.toLowerCase())) return 'unknown';
  const meta = CODEBUDDY_MODEL_MAP.get(trimmed);
  if (meta) return meta.vendor;
  const inferred = inferVendorFromModel(trimmed);
  return inferred === 'uncertain' ? 'unknown' : inferred;
}

function findCodeBuddyBinary() {
  return findCliBinary(BIN_NAME, { envOverrideKey: 'CODEBUDDY_CLI_BIN' });
}

function buildCodeBuddyReviewArgv(_emptyTmpDir, { model = DEFAULT_MODEL } = {}) {
  const chosen = typeof model === 'string' ? model.trim() : '';
  if (!chosen || !isAllowedCodeBuddyModel(chosen)) {
    throw new Error(`INVALID_CODEBUDDY_MODEL:${chosen || '(empty)'}`);
  }
  return [
    '-p',
    '--output-format',
    'json',
    '--no-session-persistence',
    '--permission-mode',
    'default',
    '--tools',
    '',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--max-turns',
    '1',
    '--model',
    chosen,
  ];
}

function parseCodeBuddyOutput({ stdout = '', stderr = '', code = 0, requestedModel = DEFAULT_MODEL } = {}) {
  const raw = String(stdout || '').trim();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      parsed = null;
    }
  }

  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  if (items.length > 0) {
    const resultItem = [...items].reverse().find((it) => it && it.type === 'result') || null;
    const assistantMsg =
      [...items].reverse().find((it) => it && it.type === 'message' && it.role === 'assistant') || null;

    // 拒绝任何工具调用行为
    const usedTool = items.some((it) => {
      if (!it || typeof it !== 'object') return false;
      if (it.type === 'tool_use' || it.type === 'function_call' || it.type === 'tool_call') return true;
      if (Array.isArray(it.content) && it.content.some((c) => c && (c.type === 'tool_use' || c.type === 'function_call'))) {
        return true;
      }
      return false;
    });
    if (usedTool || (resultItem && Array.isArray(resultItem.permission_denials) && resultItem.permission_denials.length > 0)) {
      return {
        ok: false,
        error: ErrorCode.TOOLS_UNSUPPORTED,
        detail: 'CodeBuddy 复核尝试调用工具被拦截。',
      };
    }

    if ((resultItem && resultItem.is_error === true) || code !== 0) {
      const errText = `${(resultItem && (resultItem.result || resultItem.error)) || ''}\n${stderr}`;
      const cls = classifyCliError(errText, code);
      return {
        ok: false,
        error: cls.error,
        status: cls.status,
        detail: sanitizeErrorDetail((resultItem && resultItem.result) || stderr || `CodeBuddy CLI 退出码 ${code}`),
      };
    }

    let content = resultItem && typeof resultItem.result === 'string' ? resultItem.result : '';
    if (!content && assistantMsg && Array.isArray(assistantMsg.content)) {
      content = assistantMsg.content
        .filter((c) => c && typeof c.text === 'string')
        .map((c) => c.text)
        .join('');
    }
    if (!content.trim()) {
      return { ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'CodeBuddy CLI 返回内容为空。' };
    }

    const pData = assistantMsg && assistantMsg.providerData && typeof assistantMsg.providerData === 'object'
      ? assistantMsg.providerData
      : {};
    const callModel =
      pData.rawUsage &&
      Array.isArray(pData.rawUsage.model_calls) &&
      pData.rawUsage.model_calls[0] &&
      typeof pData.rawUsage.model_calls[0].model === 'string'
        ? pData.rawUsage.model_calls[0].model
        : null;
    const observedModel = callModel || pData.model || pData.requestModelId || requestedModel;

    // 按实际输出模型算厂商；若输出仅为无歧义别名或未回传则回退请求模型厂商
    let actualVendor = inferVendorFromModel(observedModel);
    if (actualVendor === 'uncertain') {
      actualVendor = getCodeBuddyModelVendor(pData.requestModelId || requestedModel);
    }

    const usageSrc =
      (resultItem && resultItem.usage) ||
      (pData && pData.usage) ||
      {};
    return {
      ok: true,
      message: { role: 'assistant', content },
      usage: {
        inputTokens: Number(usageSrc.input_tokens ?? usageSrc.inputTokens) || 0,
        outputTokens: Number(usageSrc.output_tokens ?? usageSrc.outputTokens) || 0,
      },
      actualModel: pData.requestModelId || requestedModel,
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
    detail: sanitizeErrorDetail(stderr || raw || `CodeBuddy CLI 执行失败（exit=${code}）`),
  };
}

function getCodeBuddyAvailability({
  binFinder = findCodeBuddyBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const bin = typeof binFinder === 'function' ? binFinder() : null;
  if (!bin) {
    return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
  }
  return probeAcpLoginStatus({
    bin,
    args: ['--acp', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
    spawnFn,
    timeoutMs,
  });
}

function createCodeBuddyReviewer({
  binFinder = findCodeBuddyBinary,
  spawnFn = spawn,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
  getConfiguredModel = () => DEFAULT_MODEL,
} = {}) {
  async function reviewChat(messages, options = {}) {
    const bin = typeof binFinder === 'function' ? binFinder() : null;
    const rawModel =
      typeof options.model === 'string' && options.model.trim()
        ? options.model.trim()
        : typeof getConfiguredModel === 'function'
          ? getConfiguredModel()
          : DEFAULT_MODEL;
    if (!isAllowedCodeBuddyModel(rawModel)) {
      return {
        ok: false,
        error: 'INVALID_MODEL',
        detail: `CodeBuddy 模型不受支持或已禁用：${rawModel || '(空)'}`,
      };
    }
    return runCliReviewProcess({
      providerId: ID,
      bin,
      buildArgv: (tmpDir) => buildCodeBuddyReviewArgv(tmpDir, { model: rawModel }),
      parseOutput: (io) => parseCodeBuddyOutput({ ...io, requestedModel: rawModel }),
      messages,
      options,
      spawnFn,
      timeoutMs,
    });
  }

  return {
    id: ID,
    label: LABEL,
    defaultModel: DEFAULT_MODEL,
    authKind: 'cli',
    supportsToolCalls: false,
    projectChat: reviewChat,
    chat: reviewChat,
    getAvailability: (opts = {}) => getCodeBuddyAvailability({ binFinder, spawnFn, ...opts }),
    getProjectAvailability: (opts = {}) => getCodeBuddyAvailability({ binFinder, spawnFn, ...opts }),
  };
}

const defaultInstance = createCodeBuddyReviewer();

module.exports = {
  ID,
  LABEL,
  BIN_NAME,
  DEFAULT_MODEL,
  CODEBUDDY_MODELS,
  FORBIDDEN_CODEBUDDY_MODELS,
  isAllowedCodeBuddyModel,
  getCodeBuddyModelMeta,
  getCodeBuddyModelVendor,
  findCodeBuddyBinary,
  buildCodeBuddyReviewArgv,
  parseCodeBuddyOutput,
  getCodeBuddyAvailability,
  createCodeBuddyReviewer,
  defaultInstance,
};
