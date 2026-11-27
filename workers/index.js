// 通用工人注册表（项目模式）。
// 写手/执行型工人仅接入 GPT (Codex CLI)；
// 第七轮 C 步新增 Qoder / CodeBuddy / Copilot 作为【独立复核者】（通过 CLI_REVIEWER_CATALOG 独立注册），
// 写手/执行工人侧仍保留在 UNINTEGRATED_WORKERS 中，禁止在项目计划中指派为写手或执行工人。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodexWorker, WRITE_INTERCEPTION_MODE } = require('./codex');
const { createQoderReviewer, findQoderBinary, DEFAULT_MODEL: QODER_DEFAULT_MODEL } = require('./qoder');
const {
  createQoderSandboxWriter,
  ensureSandboxAppDataLayout,
  EXPERIMENTAL_QODER_WRITER_META,
} = require('./qoder-writer');
const { openSessionStore, QODER_1_1_96_ADMISSION } = require('./harness/session-store');
const { ACP_PROTOCOL_VERSION } = require('./harness/acp');
const { ALLOWED_WRITER_TOOLS } = require('./sandbox/launcher');
const {
  createCodeBuddyReviewer,
  DEFAULT_MODEL: CODEBUDDY_DEFAULT_MODEL,
  getCodeBuddyModelVendor,
} = require('./codebuddy');
const {
  createZhipuReviewer,
  DEFAULT_MODEL: ZHIPU_DEFAULT_MODEL,
  DEFAULT_FAMILY: ZHIPU_DEFAULT_FAMILY,
} = require('../providers/zhipu');
const { createKiroReviewer, DEFAULT_MODEL: KIRO_DEFAULT_MODEL } = require('./kiro');
const { createAutoClawReviewer, DEFAULT_MODEL: AUTOCLAW_DEFAULT_MODEL } = require('./autoclaw');
const { createCopilotReviewer, DEFAULT_MODEL: COPILOT_DEFAULT_MODEL } = require('./copilot');

const UNINTEGRATED_WORKERS = new Set([
  'qoder',
  'qodercn',
  'workbuddy',
  'codebuddy',
  'zhipu',
  'kiro',
  'autoclaw',
  'copilot',
  'manus',
  'dsh',
  'opencode',
  'claude',
  'agy',
]);

const CLI_REVIEWER_IDS = Object.freeze(['qoder', 'codebuddy', 'zhipu', 'kiro', 'autoclaw', 'copilot']);

// 独立复核 CLI/网关元信息（只具 review 能力，绝不开放 projectWrite / projectRead）
const CLI_REVIEWER_CATALOG = {
  qoder: {
    id: 'qoder',
    label: 'Qoder CLI',
    family: 'alibaba',
    kind: 'cli_reviewer',
    model: QODER_DEFAULT_MODEL,
    quotaSource: 'Qoder CN Pro（本地估算）',
    capabilities: ['review'],
  },
  codebuddy: {
    id: 'codebuddy',
    label: 'CodeBuddy CLI',
    family: getCodeBuddyModelVendor(CODEBUDDY_DEFAULT_MODEL),
    kind: 'cli_reviewer',
    model: CODEBUDDY_DEFAULT_MODEL,
    quotaSource: 'WorkBuddy 积分（本地估算）',
    capabilities: ['review'],
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱 GLM',
    family: ZHIPU_DEFAULT_FAMILY,
    kind: 'api_reviewer',
    model: ZHIPU_DEFAULT_MODEL,
    quotaSource: '智谱 API（本地估算）',
    capabilities: ['review'],
  },
  kiro: {
    id: 'kiro',
    label: 'Kiro CLI',
    family: 'anthropic',
    kind: 'cli_reviewer',
    model: KIRO_DEFAULT_MODEL,
    quotaSource: 'Kiro（本地估算）',
    capabilities: ['review'],
  },
  autoclaw: {
    id: 'autoclaw',
    label: 'AutoClaw 网关',
    family: 'zhipu',
    kind: 'gateway_reviewer',
    model: AUTOCLAW_DEFAULT_MODEL,
    quotaSource: 'AutoClaw 本机网关（本地估算）',
    capabilities: ['review'],
  },
  copilot: {
    id: 'copilot',
    label: 'Copilot CLI',
    family: 'uncertain',
    vendorUncertain: true,
    kind: 'cli_reviewer',
    model: COPILOT_DEFAULT_MODEL,
    quotaSource: 'GitHub Copilot（本地估算）',
    capabilities: ['review'],
  },
};

// 工人家族与默认能力元信息（与写手/复核不同家校验绑定）
const WORKER_CATALOG = {
  openai: {
    id: 'openai',
    label: 'GPT',
    family: 'openai',
    kind: 'executor',
    model: 'codex-cli',
    quotaSource: 'ChatGPT Plus 订阅',
    capabilities: ['projectRead', 'projectWrite', 'text', 'publicWeb'],
    writeInterceptionMode: WRITE_INTERCEPTION_MODE,
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    family: 'deepseek',
    kind: 'text',
    model: 'deepseek-v4-pro',
    quotaSource: 'DeepSeek API 按量',
    capabilities: ['text', 'review'],
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi',
    family: 'kimi',
    kind: 'text',
    model: 'kimi-k3.1-pro',
    quotaSource: 'Kimi API 按量',
    capabilities: ['text', 'review', 'longDocument'],
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    family: 'gemini',
    kind: 'text',
    model: 'gemini',
    quotaSource: 'Gemini API',
    capabilities: ['text', 'publicWeb'],
  },
  doubao: {
    id: 'doubao',
    label: '豆包',
    family: 'doubao',
    kind: 'text',
    model: 'doubao',
    quotaSource: '豆包 API',
    capabilities: ['text'],
  },
};

// 实验性沙盒写手元信息（默认关闭，仅当用户显式开启「Qoder 沙盒写手（实验）」开关后生效）。
// R9-I2 代理约束：建立前 FIN 视为放弃，只读半关闭客户端不支持。
const EXPERIMENTAL_WRITER_CATALOG = {
  qoder: EXPERIMENTAL_QODER_WRITER_META,
};

const ASK_A1_OPEN = false;

function buildQoderDispatchCapability(cliVersion, admission) {
  const askSupported = Boolean(ASK_A1_OPEN && cliVersion && admission?.admitted && admission.evidenceRef
    && admission.meta?.askSupported === true);
  return {
    cliVersion: cliVersion || null,
    askSupported,
    notice: askSupported ? '反问：经 127.0.0.1 单端口 HTTP MCP，仅 my_agent_ask' : '不支持反问',
    recovery: 'new-from-notes',
    tools: askSupported ? [...ALLOWED_WRITER_TOOLS, 'my_agent_ask'] : [...ALLOWED_WRITER_TOOLS],
    mcpServers: [],
  };
}

function createWorkerRegistry({
  codexOptions = {},
  qoderOptions = {},
  qoderWriterOptions = {},
  enableExperimentalQoderWriter = false,
  codebuddyOptions = {},
  zhipuOptions = {},
  kiroOptions = {},
  autoclawOptions = {},
  copilotOptions = {},
} = {}) {
  let experimentalQoderEnabled = Boolean(enableExperimentalQoderWriter);
  const codexWorker = createCodexWorker(codexOptions);
  const qoderSandboxWriter = createQoderSandboxWriter(qoderWriterOptions);

  async function getQoderDispatchCapability() {
    const root = qoderWriterOptions.appDataRoot;
    const cliBin = (qoderWriterOptions.binFinder || findQoderBinary)();
    if (!root || !cliBin) return buildQoderDispatchCapability(null, null);
    const launcher = qoderSandboxWriter.launcher;
    let handle;
    let projectDir;
    let sandboxHome;
    let sandboxTmp;
    try {
      const layout = ensureSandboxAppDataLayout(root);
      projectDir = fs.mkdtempSync(path.join(layout.copiesRoot, 'dispatch-probe-'));
      sandboxHome = fs.mkdtempSync(path.join(layout.appDataRoot, 'dispatch-home-'));
      sandboxTmp = fs.mkdtempSync(path.join(layout.sandboxTmpRoot, 'dispatch-probe-'));
      handle = await launcher.prepare({
        realHome: qoderWriterOptions.realHome || os.homedir(), appDataRoot: layout.appDataRoot,
        copiesRoot: layout.copiesRoot, projectDir, sandboxHome, sandboxTmp,
        stagingRoot: layout.stagingRoot, cliBin, mode: 'acp', permissionMode: 'accept_edits',
      });
      const probe = await launcher.probe(handle);
      const cliVersion = probe?.ok === true ? probe.checks?.cliVersion?.trim() : null;
      if (!cliVersion) return buildQoderDispatchCapability(null, null);
      const store = openSessionStore({ rootDir: path.join(layout.appDataRoot, 'harness-sessions') });
      const record = store.resolveAdmission({ cliVersion, protocolVersion: ACP_PROTOCOL_VERSION });
      const admission = !record.admitted && cliVersion === QODER_1_1_96_ADMISSION.cliVersion
        && ACP_PROTOCOL_VERSION === QODER_1_1_96_ADMISSION.protocolVersion
        ? { ...QODER_1_1_96_ADMISSION, admitted: true } : record;
      return buildQoderDispatchCapability(cliVersion, admission);
    } catch (_) {
      return buildQoderDispatchCapability(null, null);
    } finally {
      // The probe never launches a writer. Still let the launcher release its
      // private proxy and profile before removing its temporary directories.
      const disposed = !handle || (await launcher.dispose(handle).catch(() => ({ disposed: false })))?.disposed;
      if (disposed) {
        for (const dir of [projectDir, sandboxHome, sandboxTmp]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  const executors = {
    openai: codexWorker,
  };
  const cliReviewers = {
    qoder: createQoderReviewer(qoderOptions),
    codebuddy: createCodeBuddyReviewer(codebuddyOptions),
    zhipu: createZhipuReviewer(zhipuOptions),
    kiro: createKiroReviewer(kiroOptions),
    autoclaw: createAutoClawReviewer(autoclawOptions),
    copilot: createCopilotReviewer(copilotOptions),
  };

  function getExecutor(id) {
    if (typeof id !== 'string') return null;
    if (id.toLowerCase() === 'qoder') {
      return experimentalQoderEnabled ? qoderSandboxWriter : null;
    }
    if (UNINTEGRATED_WORKERS.has(id.toLowerCase())) return null;
    return executors[id] || null;
  }

  function getSandboxWriter(id) {
    if (typeof id !== 'string') return null;
    return id.toLowerCase() === 'qoder' ? qoderSandboxWriter : null;
  }

  function getSandboxWriterMeta(id) {
    if (typeof id !== 'string') return null;
    const meta = EXPERIMENTAL_WRITER_CATALOG[id.toLowerCase()];
    return meta ? { ...meta, capabilities: meta.capabilities.slice() } : null;
  }

  function isExperimentalQoderWriterEnabled() {
    return experimentalQoderEnabled;
  }

  function setExperimentalQoderWriterEnabled(enabled) {
    experimentalQoderEnabled = Boolean(enabled);
    return experimentalQoderEnabled;
  }

  function getCliReviewer(id) {
    if (typeof id !== 'string') return null;
    return cliReviewers[id] || null;
  }

  function getCliReviewerMeta(id, { codebuddyModel, zhipuModel } = {}) {
    if (typeof id !== 'string') return null;
    const base = CLI_REVIEWER_CATALOG[id];
    if (!base) return null;
    const copy = { ...base, capabilities: base.capabilities.slice() };
    if (id === 'codebuddy' && typeof codebuddyModel === 'string' && codebuddyModel.trim()) {
      copy.model = codebuddyModel.trim();
      copy.family = getCodeBuddyModelVendor(copy.model);
    } else if (id === 'zhipu' && typeof zhipuModel === 'string' && zhipuModel.trim()) {
      copy.model = zhipuModel.trim();
    }
    return copy;
  }

  function getWorkerMeta(id) {
    if (typeof id !== 'string') return null;
    if (id.toLowerCase() === 'qoder' && experimentalQoderEnabled) {
      return getSandboxWriterMeta('qoder');
    }
    if (UNINTEGRATED_WORKERS.has(id.toLowerCase())) return null;
    return WORKER_CATALOG[id] ? { ...WORKER_CATALOG[id], capabilities: WORKER_CATALOG[id].capabilities.slice() } : null;
  }

  function supportsCapability(id, capability) {
    const meta = getWorkerMeta(id);
    if (!meta) return false;
    return meta.capabilities.includes(capability);
  }

  function filterReadyWorkers(readyIds = [], capability = null) {
    const readySet = new Set(Array.isArray(readyIds) ? readyIds : []);
    const out = [];
    for (const id of Object.keys(WORKER_CATALOG)) {
      if (!readySet.has(id)) continue;
      if (capability && !WORKER_CATALOG[id].capabilities.includes(capability)) continue;
      out.push(getWorkerMeta(id));
    }
    return out;
  }

  return {
    getExecutor,
    getSandboxWriter,
    getSandboxWriterMeta,
    getQoderDispatchCapability,
    isExperimentalQoderWriterEnabled,
    setExperimentalQoderWriterEnabled,
    getCliReviewer,
    getCliReviewerMeta,
    listCliReviewerIds: () => CLI_REVIEWER_IDS.slice(),
    getWorkerMeta,
    supportsCapability,
    filterReadyWorkers,
    listRegisteredIds: () => Object.keys(WORKER_CATALOG),
    writeInterceptionMode: WRITE_INTERCEPTION_MODE,
  };
}

module.exports = {
  UNINTEGRATED_WORKERS,
  WORKER_CATALOG,
  EXPERIMENTAL_WRITER_CATALOG,
  CLI_REVIEWER_IDS,
  CLI_REVIEWER_CATALOG,
  WRITE_INTERCEPTION_MODE,
  buildQoderDispatchCapability,
  createWorkerRegistry,
};
