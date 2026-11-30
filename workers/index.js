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
  CODEBUDDY_MODELS,
  DEFAULT_MODEL: CODEBUDDY_DEFAULT_MODEL,
  getCodeBuddyModelVendor,
} = require('./codebuddy');
const {
  createZhipuReviewer,
  ZHIPU_MODELS,
  DEFAULT_MODEL: ZHIPU_DEFAULT_MODEL,
  DEFAULT_FAMILY: ZHIPU_DEFAULT_FAMILY,
} = require('../providers/zhipu');
const { DEFAULT_MODEL: DOUBAO_DEFAULT_MODEL } = require('../providers/doubao');
const { inferVendorFromModel } = require('./cli-review-common');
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

const REVIEW_POLICY_LABEL_ELIGIBLE = '可复核';
const REVIEW_POLICY_LABEL_UNELIGIBLE = '可写不可复核';
const KNOWN_CONCRETE_VENDORS = new Set([
  'openai', 'deepseek', 'kimi', 'zhipu', 'doubao', 'gemini',
  'tencent', 'alibaba', 'anthropic', 'minimax', 'stepfun', 'xiaomi',
]);

/**
 * Resolves the underlying model vendor and whether it may participate in cross-vendor review.
 * Models with undisclosed vendors (e.g. space-bunny) or automatic routing (auto/fusion)
 * are strictly marked writable_not_reviewable.
 */
function resolveModelVendorPolicy(modelName, explicitVendor = null) {
  const raw = typeof modelName === 'string' ? modelName.trim() : '';
  const low = raw.toLowerCase();
  if (!low || low === 'auto' || low === 'fusion') {
    return {
      vendor: 'uncertain',
      vendorKnown: false,
      isAuto: true,
      reviewEligible: false,
      reviewPolicy: 'writable_not_reviewable',
      reviewPolicyLabel: REVIEW_POLICY_LABEL_UNELIGIBLE,
    };
  }
  if (low === 'space-bunny') {
    return {
      vendor: 'unknown',
      vendorKnown: false,
      isAuto: false,
      reviewEligible: false,
      reviewPolicy: 'writable_not_reviewable',
      reviewPolicyLabel: REVIEW_POLICY_LABEL_UNELIGIBLE,
    };
  }

  let vendor = null;
  const cb = CODEBUDDY_MODELS.find((m) => m.id.toLowerCase() === low);
  if (cb) vendor = cb.vendor;
  if (!vendor) {
    const zp = ZHIPU_MODELS.find((m) => m.id.toLowerCase() === low);
    if (zp) vendor = zp.vendor;
  }
  if (!vendor && /^(?:doubao|seed)/.test(low)) {
    vendor = 'doubao';
  }
  if (!vendor) {
    const inferred = inferVendorFromModel(raw, null);
    if (inferred !== 'uncertain' && inferred !== 'unknown') {
      vendor = inferred;
    } else if (typeof explicitVendor === 'string' && KNOWN_CONCRETE_VENDORS.has(explicitVendor.trim().toLowerCase())) {
      vendor = explicitVendor.trim().toLowerCase();
    } else {
      vendor = inferred;
    }
  }

  const vendorKnown = Boolean(vendor && vendor !== 'unknown' && vendor !== 'uncertain');
  return {
    vendor: vendor || 'uncertain',
    vendorKnown,
    isAuto: false,
    reviewEligible: vendorKnown,
    reviewPolicy: vendorKnown ? 'reviewable' : 'writable_not_reviewable',
    reviewPolicyLabel: vendorKnown ? REVIEW_POLICY_LABEL_ELIGIBLE : REVIEW_POLICY_LABEL_UNELIGIBLE,
  };
}

function makeDescriptor({
  memberId,
  label,
  model,
  capabilities,
  supportedStrengths,
  defaultStrength,
  billingMode,
  paid,
  nativeUnit,
  quotaSource,
  multiplier = null,
}) {
  const policy = resolveModelVendorPolicy(model);
  return {
    memberId,
    label,
    model,
    family: policy.vendor,
    vendor: policy.vendor,
    vendorKnown: policy.vendorKnown,
    isAuto: policy.isAuto,
    reviewEligible: policy.reviewEligible,
    reviewPolicy: policy.reviewPolicy,
    reviewPolicyLabel: policy.reviewPolicyLabel,
    capabilities: capabilities.slice(),
    supportedStrengths: supportedStrengths.slice(),
    defaultStrength,
    billingMode,
    paid: Boolean(paid),
    nativeUnit,
    quotaSource,
    ...(multiplier !== null ? { multiplier } : {}),
  };
}

/**
 * Lists member x model descriptors with accurate vendor, review eligibility,
 * supported strength levels, and native billing units for the leader reference table.
 */
function listMemberModelDescriptors({ includeMultiModels = false, experimentalQoderEnabled = false } = {}) {
  const items = [
    makeDescriptor({
      memberId: 'openai',
      label: WORKER_CATALOG.openai.label,
      model: WORKER_CATALOG.openai.model,
      capabilities: WORKER_CATALOG.openai.capabilities,
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'subscription',
      paid: false,
      nativeUnit: 'calls',
      quotaSource: WORKER_CATALOG.openai.quotaSource,
    }),
    makeDescriptor({
      memberId: 'deepseek',
      label: WORKER_CATALOG.deepseek.label,
      model: WORKER_CATALOG.deepseek.model,
      capabilities: WORKER_CATALOG.deepseek.capabilities,
      supportedStrengths: ['low', 'medium', 'high'],
      defaultStrength: 'high',
      billingMode: 'per_token',
      paid: true,
      nativeUnit: 'cny_fen',
      quotaSource: WORKER_CATALOG.deepseek.quotaSource,
    }),
    makeDescriptor({
      memberId: 'kimi',
      label: WORKER_CATALOG.kimi.label,
      model: WORKER_CATALOG.kimi.model,
      capabilities: WORKER_CATALOG.kimi.capabilities,
      supportedStrengths: ['low'],
      defaultStrength: 'low',
      billingMode: 'per_token',
      paid: true,
      nativeUnit: 'cny_fen',
      quotaSource: WORKER_CATALOG.kimi.quotaSource,
    }),
    makeDescriptor({
      memberId: 'doubao',
      label: WORKER_CATALOG.doubao.label,
      model: DOUBAO_DEFAULT_MODEL,
      capabilities: ['text', 'review'],
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'per_token',
      paid: true,
      nativeUnit: 'cny_fen',
      quotaSource: WORKER_CATALOG.doubao.quotaSource,
    }),
    makeDescriptor({
      memberId: 'gemini',
      label: WORKER_CATALOG.gemini.label,
      model: 'gemini-3.8-flash',
      capabilities: WORKER_CATALOG.gemini.capabilities,
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'free_tier_or_api',
      paid: false,
      nativeUnit: 'calls',
      quotaSource: WORKER_CATALOG.gemini.quotaSource,
    }),
    makeDescriptor({
      memberId: 'qoder',
      label: CLI_REVIEWER_CATALOG.qoder.label,
      model: QODER_DEFAULT_MODEL,
      capabilities: experimentalQoderEnabled ? ['projectRead', 'projectWrite', 'review'] : ['review'],
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'subscription_or_credits',
      paid: false,
      nativeUnit: 'credits',
      quotaSource: CLI_REVIEWER_CATALOG.qoder.quotaSource,
    }),
    makeDescriptor({
      memberId: 'kiro',
      label: CLI_REVIEWER_CATALOG.kiro.label,
      model: KIRO_DEFAULT_MODEL,
      capabilities: ['review'],
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'credits',
      paid: true,
      nativeUnit: 'credits',
      quotaSource: CLI_REVIEWER_CATALOG.kiro.quotaSource,
    }),
    makeDescriptor({
      memberId: 'copilot',
      label: CLI_REVIEWER_CATALOG.copilot.label,
      model: COPILOT_DEFAULT_MODEL,
      capabilities: ['review'],
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'subscription',
      paid: false,
      nativeUnit: 'calls',
      quotaSource: CLI_REVIEWER_CATALOG.copilot.quotaSource,
    }),
  ];

  if (includeMultiModels) {
    items.push(
      makeDescriptor({
        memberId: 'deepseek',
        label: 'DeepSeek Flash',
        model: 'deepseek-flash',
        capabilities: ['text', 'review'],
        supportedStrengths: ['low', 'medium', 'high'],
        defaultStrength: 'low',
        billingMode: 'per_token',
        paid: true,
        nativeUnit: 'cny_fen',
        quotaSource: WORKER_CATALOG.deepseek.quotaSource,
      })
    );
    for (const m of CODEBUDDY_MODELS) {
      items.push(
        makeDescriptor({
          memberId: 'codebuddy',
          label: CLI_REVIEWER_CATALOG.codebuddy.label,
          model: m.id,
          capabilities: ['review'],
          supportedStrengths: ['default'],
          defaultStrength: 'default',
          billingMode: 'credits',
          paid: m.multiplier > 0,
          nativeUnit: 'credits',
          quotaSource: CLI_REVIEWER_CATALOG.codebuddy.quotaSource,
          multiplier: m.multiplier,
        })
      );
    }
    for (const m of ZHIPU_MODELS) {
      items.push(
        makeDescriptor({
          memberId: 'zhipu',
          label: CLI_REVIEWER_CATALOG.zhipu.label,
          model: m.id,
          capabilities: ['review'],
          supportedStrengths: ['default'],
          defaultStrength: 'default',
          billingMode: m.free ? 'free' : 'per_token',
          paid: !m.free,
          nativeUnit: 'cny_fen',
          quotaSource: CLI_REVIEWER_CATALOG.zhipu.quotaSource,
        })
      );
    }
  } else {
    items.push(
      makeDescriptor({
        memberId: 'codebuddy',
        label: CLI_REVIEWER_CATALOG.codebuddy.label,
        model: CODEBUDDY_DEFAULT_MODEL,
        capabilities: ['review'],
        supportedStrengths: ['default'],
        defaultStrength: 'default',
        billingMode: 'credits',
        paid: true,
        nativeUnit: 'credits',
        quotaSource: CLI_REVIEWER_CATALOG.codebuddy.quotaSource,
        multiplier: 0.29,
      }),
      makeDescriptor({
        memberId: 'zhipu',
        label: CLI_REVIEWER_CATALOG.zhipu.label,
        model: ZHIPU_DEFAULT_MODEL,
        capabilities: ['review'],
        supportedStrengths: ['default'],
        defaultStrength: 'default',
        billingMode: 'free',
        paid: false,
        nativeUnit: 'cny_fen',
        quotaSource: CLI_REVIEWER_CATALOG.zhipu.quotaSource,
      })
    );
  }

  return items;
}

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

// ---------------------------------------------------------------------------
// R11-I5A2：角色分工执行的适配器目录（生产默认写手 / 盲测通道）
//
// I5A 把调用链接进了 project/run.js，但生产默认写手传输只认 deps 注入和
// global.__TEST_* 后门 —— 正式环境批准后永远 WRITER_TRANSPORT_UNAVAILABLE。
// 这里给出一份**按 toolId 取真实适配器**的目录：生产路径直接查表，测试替身也
// 通过同一接口登记（走适配器接口，不再靠全局后门）。
// ---------------------------------------------------------------------------

const ROLE_SPLIT_ADAPTERS = new Map();

function normalizeRoleSplitAdapter(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: '适配器必须是对象。' };
  }
  const toolId = typeof input.toolId === 'string' ? input.toolId.trim() : '';
  if (!toolId) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: '适配器必须有非空 toolId。' };
  }
  const kind = input.kind === 'tester' ? 'tester' : (input.kind === 'writer' ? 'writer' : null);
  if (!kind) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `适配器 ${toolId} 的 kind 只能是 writer 或 tester。` };
  }
  if (typeof input.invoke !== 'function') {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `适配器 ${toolId} 必须实现 invoke()。` };
  }
  const capabilities = Array.isArray(input.capabilities)
    ? [...new Set(input.capabilities.map((item) => String(item)).filter(Boolean))].sort()
    : [];
  if (kind === 'writer' && !capabilities.includes('projectWrite')) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `写手适配器 ${toolId} 必须声明 projectWrite 能力。` };
  }
  if (kind === 'tester' && !capabilities.includes('tester_text_channel')) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `测试适配器 ${toolId} 必须声明 tester_text_channel 能力。` };
  }
  return {
    ok: true,
    adapter: {
      toolId,
      kind,
      model: input.model || null,
      family: input.family || null,
      label: input.label || toolId,
      capabilities,
      echoBackfill: input.echoBackfill === true,
      invoke: input.invoke,
      registeredAt: Date.now(),
    },
  };
}

function registerRoleSplitAdapter(input) {
  const normalized = normalizeRoleSplitAdapter(input);
  if (!normalized.ok) return normalized;
  const replaced = ROLE_SPLIT_ADAPTERS.has(normalized.adapter.toolId);
  ROLE_SPLIT_ADAPTERS.set(normalized.adapter.toolId, normalized.adapter);
  return { ok: true, toolId: normalized.adapter.toolId, replaced, kind: normalized.adapter.kind };
}

function unregisterRoleSplitAdapter(toolId) {
  const key = typeof toolId === 'string' ? toolId.trim() : '';
  if (!key) return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: 'toolId 不能为空。' };
  return { ok: true, removed: ROLE_SPLIT_ADAPTERS.delete(key) };
}

function listRoleSplitAdapters({ kind = null, capability = null } = {}) {
  const items = [...ROLE_SPLIT_ADAPTERS.values()];
  return items.filter((adapter) => {
    if (kind && adapter.kind !== kind) return false;
    if (capability && !adapter.capabilities.includes(capability)) return false;
    return true;
  }).map((adapter) => ({ ...adapter }));
}

function readTextTree(root, rel, out, ignore) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (ignore.has(entry.name)) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      readTextTree(root, childRel, out, ignore);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      out.set(childRel, fs.readFileSync(path.join(root, ...childRel.split('/')), 'utf8'));
    } catch (_) {
      /* 二进制或读不动就跳过：由宿主侧真实差异复算兜底 */
    }
  }
  return out;
}

function diffFrozenToEdits(baselineDir, frozenDir) {
  const ignore = new Set(['.git', 'node_modules', '.my-agent']);
  const base = readTextTree(baselineDir, '', new Map(), ignore);
  const cand = readTextTree(frozenDir, '', new Map(), ignore);
  const edits = [];
  for (const [rel, text] of cand) {
    if (!base.has(rel) || base.get(rel) !== text) edits.push({ path: rel, content: text });
  }
  return edits;
}

let builtinQoderRoleSplitWriter = null;
function getBuiltinQoderRoleSplitWriter() {
  if (builtinQoderRoleSplitWriter === null) {
    try {
      builtinQoderRoleSplitWriter = createQoderSandboxWriter({});
    } catch (_) {
      builtinQoderRoleSplitWriter = false;
    }
  }
  return builtinQoderRoleSplitWriter || null;
}

function buildQoderRoleSplitAdapter() {
  return {
    toolId: 'sandbox-writer:qoder',
    kind: 'writer',
    label: EXPERIMENTAL_QODER_WRITER_META.label,
    model: EXPERIMENTAL_QODER_WRITER_META.model || QODER_DEFAULT_MODEL,
    family: EXPERIMENTAL_QODER_WRITER_META.family,
    capabilities: ['projectWrite'],
    echoBackfill: true,
    invoke: async ({ call = {}, request = {} } = {}) => {
      const writer = getBuiltinQoderRoleSplitWriter();
      if (!writer || typeof writer.runSandboxedWriteAndFreeze !== 'function') {
        return { ok: false, code: 'WRITER_ADAPTER_UNAVAILABLE', detail: 'Qoder 沙盒写手未就绪，拒绝派发。' };
      }
      const run = await writer.runSandboxedWriteAndFreeze({
        runId: call.callId || 'role-split',
        binding: {
          spaceId: call.spaceId || null,
          folderId: request.bindingId || null,
          realPath: request.baselineDir || request.sandboxDir,
        },
        instruction: request.instruction || '',
        model: call.model || QODER_DEFAULT_MODEL,
      });
      if (!run || run.ok !== true) {
        return {
          ok: false,
          code: (run && run.error) || 'WRITER_ADAPTER_FAILED',
          detail: (run && run.detail) || 'Qoder 沙盒写手执行失败。',
        };
      }
      const edits = diffFrozenToEdits(run.baselineDir, run.frozen && run.frozen.stagingDir);
      if (typeof run.cleanup === 'function') {
        try {
          await run.cleanup();
        } catch (_) { /* 清理失败不影响本轮结论 */ }
      }
      return {
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: call.model || QODER_DEFAULT_MODEL,
          toolId: 'sandbox-writer:qoder',
          family: EXPERIMENTAL_QODER_WRITER_META.family,
          adapterId: 'qoder-sandbox-writer',
        },
        response: { edits },
      };
    },
  };
}

/**
 * 按 toolId 取适配器。Qoder 经典写手按需装配（不预建 launcher，保持启动轻量）。
 */
function getRoleSplitAdapter(toolId) {
  const key = typeof toolId === 'string' ? toolId.trim() : '';
  if (!key) return null;
  const registered = ROLE_SPLIT_ADAPTERS.get(key);
  if (registered) return { ...registered };
  if (key === 'sandbox-writer:qoder') {
    return normalizeRoleSplitAdapter(buildQoderRoleSplitAdapter()).adapter || null;
  }
  return null;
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
    resolveModelVendorPolicy,
    listMemberModelDescriptors: (opts = {}) =>
      listMemberModelDescriptors({ experimentalQoderEnabled, ...opts }),
    writeInterceptionMode: WRITE_INTERCEPTION_MODE,
  };
}

// R11-I1：宿主选角/适配器证据的唯一目录来源。只读快照（数组与能力表都复制），
// 渲染进程拿不到、也不能改写目录里的家族。toolId 用「kind:id」拼，避免与准入
// 注册表里的 codex-cli / host-file-tool 等工具 ID 混用。
function collectAdapterCatalogEntries() {
  const entries = [];
  for (const [id, meta] of Object.entries(EXPERIMENTAL_WRITER_CATALOG)) {
    entries.push({
      toolId: `sandbox-writer:${id}`,
      kind: meta.kind,
      id,
      label: meta.label,
      model: meta.model,
      family: meta.family,
      capabilities: meta.capabilities.slice(),
    });
  }
  for (const id of CLI_REVIEWER_IDS) {
    const meta = CLI_REVIEWER_CATALOG[id];
    if (!meta) continue;
    entries.push({
      toolId: `cli-reviewer:${id}`,
      kind: meta.kind,
      id,
      label: meta.label,
      model: meta.model,
      family: meta.family,
      capabilities: meta.capabilities.slice(),
    });
  }
  return entries;
}

module.exports = {
  UNINTEGRATED_WORKERS,
  WORKER_CATALOG,
  EXPERIMENTAL_WRITER_CATALOG,
  CLI_REVIEWER_IDS,
  CLI_REVIEWER_CATALOG,
  WRITE_INTERCEPTION_MODE,
  buildQoderDispatchCapability,
  collectAdapterCatalogEntries,
  resolveModelVendorPolicy,
  registerRoleSplitAdapter,
  unregisterRoleSplitAdapter,
  listRoleSplitAdapters,
  getRoleSplitAdapter,
  listMemberModelDescriptors,
  createWorkerRegistry,
};
