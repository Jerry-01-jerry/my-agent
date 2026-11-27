// GitHub Copilot CLI (copilot) 独立复核适配器。
// - 仅用于项目模式独立复核，不赋予写手权限；
// - 彻底关闭所有 MCP（含 computer-use、github-mcp-server 及 `copilot mcp list` 发现的服务器），且禁止插件自动发现；
// - 通过 `--available-tools __none__` + `--deny-tool` 将模型可见工具清零（实测 tool_count=0）；
// - 在空临时目录中以 `-C <tmp> -p "" --output-format json` 运行，输入仅走 stdin，不信任目录、不用 --allow-all/--yolo；
// - 厂商默认记为 'uncertain'（Student 账号只能 Auto）；从 JSONL 输出提取 chosenModel 与 vendor，
//   若写手为 GPT 且实际模型属于 OpenAI 或厂商不确定，由复核者池硬拒绝采纳；
// - 可用性检查通过官方 stdio ACP 握手（initialize -> session/new -> session/close），不读 ~/.copilot。
const { spawn, spawnSync } = require('child_process');
const {
  DEFAULT_REVIEW_TIMEOUT_MS,
  findCliBinary,
  buildCliReviewerEnv,
  classifyCliError,
  inferVendorFromModel,
  probeAcpLoginStatus,
  runCliReviewProcess,
} = require('./cli-review-common');
const { ErrorCode, sanitizeErrorDetail } = require('../providers/chat-completions');

const ID = 'copilot';
const LABEL = 'Copilot CLI';
const BIN_NAME = 'copilot';
const DEFAULT_MODEL = 'auto';
const DEFAULT_FAMILY = 'uncertain';

// R8-A4 ④：Copilot 冷启动可超过通用 6s 探测上限（R7C-F 实测首次刷新未知、
// 第二次 12s 内就绪；bakeoff 6 题全因 6s 单次探测判 UNAVAILABLE、0 调用）。
// 默认放宽到 20s，并对「不确定」（null）结果补探一次；明确 false/true 不重试。
const COPILOT_PROBE_TIMEOUT_MS = 20 * 1000;

const BASELINE_DISABLED_MCPS = Object.freeze([
  'computer-use',
  'github-mcp-server',
  'WorkIQ',
  'browser-use',
  'github-copilot-browser',
]);

const COPILOT_SAFE_ENV = Object.freeze({
  COPILOT_PLUGIN_DIR_ONLY: 'true',
  COPILOT_TELEMETRY_DISABLED: 'true',
  COPILOT_AUTO_UPDATE: 'false',
  COPILOT_DISABLE_LOGIN_SHELL_ENV: 'true',
});

function findCopilotBinary() {
  return findCliBinary(BIN_NAME, { envOverrideKey: 'COPILOT_CLI_BIN' });
}

// 通过 `copilot mcp list` 获取用户/内置 MCP 名称以便会话级禁用（不直接读取 ~/.copilot 文件）。
function discoverCopilotMcpNames(bin, { spawnSyncFn = spawnSync, tmpDir = null } = {}) {
  const names = new Set(BASELINE_DISABLED_MCPS);
  if (!bin || typeof spawnSyncFn !== 'function') return [...names];
  try {
    const res = spawnSyncFn(bin, ['mcp', 'list'], {
      cwd: tmpDir || undefined,
      env: buildCliReviewerEnv({ binPath: bin, tmpDir, extraSafeEnv: COPILOT_SAFE_ENV }),
      encoding: 'utf8',
      timeout: 2500,
    });
    const out = typeof res.stdout === 'string' ? res.stdout : '';
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s{2,}([A-Za-z0-9._:/-]+)\s*(?:\(|$)/);
      if (m && m[1] && !/^(?:none|no)$/i.test(m[1])) {
        names.add(m[1]);
      }
    }
  } catch (_) {}
  return [...names];
}

function buildCopilotReviewArgv(emptyTmpDir, { disableMcpNames = BASELINE_DISABLED_MCPS } = {}) {
  const argv = [
    '-C',
    emptyTmpDir,
    '-p',
    '',
    '--output-format',
    'json',
    '--model',
    DEFAULT_MODEL,
    '--disable-builtin-mcps',
  ];

  const uniqueMcps = new Set([...BASELINE_DISABLED_MCPS, ...(Array.isArray(disableMcpNames) ? disableMcpNames : [])]);
  for (const name of uniqueMcps) {
    if (typeof name === 'string' && name.trim()) {
      argv.push('--disable-mcp-server', name.trim());
    }
  }

  argv.push(
    '--available-tools',
    '__none__',
    '--deny-tool',
    'shell',
    '--deny-tool',
    'write',
    '--deny-tool',
    'read',
    '--deny-tool',
    'url',
    '--deny-tool',
    'computer-use',
    '--deny-tool',
    'github-mcp-server',
    '--disallow-temp-dir',
    '--no-ask-user',
    '--no-custom-instructions',
    '--no-auto-update',
    '--disable-client-telemetry',
    '--stream',
    'off'
  );
  return argv;
}

function parseCopilotOutput({ stdout = '', stderr = '', code = 0 } = {}) {
  const raw = String(stdout || '').trim();
  const events = [];
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const ev = JSON.parse(t);
        if (ev && typeof ev === 'object') events.push(ev);
      } catch (_) {}
    }
  }

  if (events.length > 0) {
    let actualModel = null;
    let explicitVendor = null;
    let content = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let resultExitCode = null;
    let errorMsg = '';

    for (const ev of events) {
      const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
      if (ev.type === 'session.mcp_servers_loaded' && Array.isArray(data.servers)) {
        // 只有明确 status === 'disabled' 才算已关闭；缺失/空状态一律视为未确认关闭 → 拒收
        const enabled = data.servers.filter((s) => !s || s.status !== 'disabled');
        if (enabled.length > 0) {
          return {
            ok: false,
            error: ErrorCode.TOOLS_UNSUPPORTED,
            detail: `Copilot 未能关闭 MCP 服务器（${enabled.map((s) => (s && s.name) || '未知').join(', ')}），已拒绝采纳。`,
          };
        }
      } else if (ev.type === 'session.auto_mode_resolved') {
        if (typeof data.chosenModel === 'string' && data.chosenModel.trim()) {
          actualModel = data.chosenModel.trim();
        }
      } else if (ev.type === 'assistant.message') {
        if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) {
          return {
            ok: false,
            error: ErrorCode.TOOLS_UNSUPPORTED,
            detail: 'Copilot 复核尝试调用工具被拦截。',
          };
        }
        if (typeof data.model === 'string' && data.model.trim()) {
          actualModel = data.model.trim();
        }
        if (typeof data.content === 'string' && data.content.trim()) {
          content = data.content;
        }
      } else if (ev.type === 'session.usage_checkpoint') {
        // 零工具硬核验：usage_checkpoint 暴露任何工具（即使本次未调用）也拒收
        if ((typeof data.tool_count === 'number' && data.tool_count > 0) || (Array.isArray(data.tools) && data.tools.length > 0)) {
          return {
            ok: false,
            error: ErrorCode.TOOLS_UNSUPPORTED,
            detail: 'Copilot 复核仍暴露内置工具（tool_count > 0），已拒绝采纳。',
          };
        }
        if (Array.isArray(data.promptCacheBreakState)) {
          for (const st of data.promptCacheBreakState) {
            if (!st || typeof st !== 'object') continue;
            if (typeof st.lastActiveModel === 'string' && st.lastActiveModel.trim()) {
              actualModel = st.lastActiveModel.trim();
            }
            if (st.models && typeof st.models === 'object') {
              const targetKey = actualModel && st.models[actualModel] ? actualModel : Object.keys(st.models)[0];
              const mInfo = targetKey ? st.models[targetKey] : null;
              if (mInfo && typeof mInfo === 'object') {
                if (typeof mInfo.model === 'string' && mInfo.model.trim()) actualModel = mInfo.model.trim();
                if (typeof mInfo.vendor === 'string' && mInfo.vendor.trim()) explicitVendor = mInfo.vendor.trim();
              }
            }
          }
        }
        const acct = data.accountingSnapshot && typeof data.accountingSnapshot === 'object' ? data.accountingSnapshot : null;
        if (acct) {
          if (typeof acct.currentModel === 'string' && acct.currentModel.trim() && !actualModel) {
            actualModel = acct.currentModel.trim();
          }
          if (typeof acct.lastCallInputTokens === 'number') inputTokens = acct.lastCallInputTokens;
          if (typeof acct.lastCallOutputTokens === 'number') outputTokens = acct.lastCallOutputTokens;
        }
      } else if (ev.type === 'session.error' || ev.type === 'error') {
        errorMsg = data.message || ev.message || JSON.stringify(data);
      } else if (ev.type === 'result') {
        if (typeof ev.exitCode === 'number') resultExitCode = ev.exitCode;
      }
    }

    if (errorMsg || (resultExitCode !== null && resultExitCode !== 0) || code !== 0) {
      const combined = `${errorMsg}\n${stderr}`;
      const cls = classifyCliError(combined, code);
      return {
        ok: false,
        error: cls.error,
        status: cls.status,
        detail: sanitizeErrorDetail(errorMsg || stderr || `Copilot CLI 退出码 ${code}`),
      };
    }

    if (!content.trim()) {
      return { ok: false, error: ErrorCode.BAD_RESPONSE, detail: 'Copilot CLI 返回内容为空。' };
    }

    const actualVendor = inferVendorFromModel(actualModel, explicitVendor);
    return {
      ok: true,
      message: { role: 'assistant', content },
      usage: { inputTokens, outputTokens },
      actualModel: actualModel || 'auto',
      observedModel: actualModel,
      actualVendor,
    };
  }

  const combined = `${stderr}\n${raw}`;
  const cls = classifyCliError(combined, code);
  return {
    ok: false,
    error: cls.error,
    status: cls.status,
    detail: sanitizeErrorDetail(stderr || raw || `Copilot CLI 执行失败（exit=${code}）`),
  };
}

async function getCopilotAvailability({
  binFinder = findCopilotBinary,
  spawnFn = spawn,
  timeoutMs = COPILOT_PROBE_TIMEOUT_MS,
} = {}) {
  const bin = typeof binFinder === 'function' ? binFinder() : null;
  if (!bin) {
    return Promise.resolve({ authKind: 'cli', available: false, error: 'CLI_NOT_FOUND' });
  }
  const probeOpts = {
    bin,
    args: [
      '--acp',
      '--stdio',
      '--no-auto-update',
      '--disable-client-telemetry',
      '--disable-builtin-mcps',
      '--disable-mcp-server',
      'computer-use',
      '--disable-mcp-server',
      'github-mcp-server',
    ],
    extraSafeEnv: COPILOT_SAFE_ENV,
    spawnFn,
    timeoutMs,
    sendSessionClose: true,
  };
  const first = await probeAcpLoginStatus(probeOpts);
  if (first.available !== null) return first;
  return probeAcpLoginStatus(probeOpts);
}

function createCopilotReviewer({
  binFinder = findCopilotBinary,
  spawnFn = spawn,
  spawnSyncFn = spawnSync,
  timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
} = {}) {
  async function reviewChat(messages, options = {}) {
    const bin = typeof binFinder === 'function' ? binFinder() : null;
    return runCliReviewProcess({
      providerId: ID,
      bin,
      buildArgv: (tmpDir) => {
        const mcpNames = discoverCopilotMcpNames(bin, { spawnSyncFn, tmpDir });
        return buildCopilotReviewArgv(tmpDir, { disableMcpNames: mcpNames });
      },
      parseOutput: parseCopilotOutput,
      messages,
      options,
      extraSafeEnv: COPILOT_SAFE_ENV,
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
    getAvailability: (opts = {}) => getCopilotAvailability({ binFinder, spawnFn, ...opts }),
    getProjectAvailability: (opts = {}) => getCopilotAvailability({ binFinder, spawnFn, ...opts }),
  };
}

const defaultInstance = createCopilotReviewer();

module.exports = {
  ID,
  LABEL,
  BIN_NAME,
  DEFAULT_MODEL,
  DEFAULT_FAMILY,
  BASELINE_DISABLED_MCPS,
  COPILOT_SAFE_ENV,
  COPILOT_PROBE_TIMEOUT_MS,
  findCopilotBinary,
  discoverCopilotMcpNames,
  buildCopilotReviewArgv,
  parseCopilotOutput,
  getCopilotAvailability,
  createCopilotReviewer,
  defaultInstance,
};
