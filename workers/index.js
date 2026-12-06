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
const { DEFAULT_MODEL: DEEPSEEK_DEFAULT_MODEL } = require('../providers/deepseek');
const { DEFAULT_MODEL: KIMI_DEFAULT_MODEL } = require('../providers/kimi');
const { DEFAULT_MODEL: DOUBAO_DEFAULT_MODEL } = require('../providers/doubao');
const { DEFAULT_MODEL: GEMINI_DEFAULT_MODEL } = require('../providers/gemini');
const {
  resolveDefaultMcpConfigPath,
  loadMcpConfig,
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  toggleMcpServer,
  createMcpToolSession,
  testMcpServer,
} = require('./mcp-client');
let toolboxIndex = null;
try { toolboxIndex = require('../toolbox'); } catch (_) { toolboxIndex = null; }
const TOOLBOX_TOOL_DEFS = (toolboxIndex && toolboxIndex.TOOLBOX_TOOL_DEFS) || Object.freeze([]);
const TOOLBOX_TASK_CAPABILITIES = (toolboxIndex && toolboxIndex.TOOLBOX_TASK_CAPABILITIES) || Object.freeze([]);
const {
  createApiRoleSplitAdapter,
  createApiWriterExecutor,
  checkApiWriterEligibility,
  parseApiTestSubmission,
  createWebTools,
  WEB_TOOL_DEFS,
  selectEditStyleForModel,
  compactConversationMessages,
} = require('./api-writer');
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
    kind: 'builtin_api_writer',
    model: 'deepseek-v4-pro',
    quotaSource: 'DeepSeek API 按量',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
    writerEngine: 'builtin-api',
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi',
    family: 'kimi',
    kind: 'builtin_api_writer',
    model: 'kimi-k3.1-pro',
    quotaSource: 'Kimi API 按量',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review', 'longDocument'],
    writerEngine: 'builtin-api',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    family: 'gemini',
    kind: 'builtin_api_writer',
    model: GEMINI_DEFAULT_MODEL,
    quotaSource: 'Gemini API',
    capabilities: ['projectRead', 'projectWrite', 'text', 'publicWeb'],
    writerEngine: 'builtin-api',
  },
  doubao: {
    id: 'doubao',
    label: '豆包',
    family: 'doubao',
    kind: 'builtin_api_writer',
    model: DOUBAO_DEFAULT_MODEL,
    quotaSource: '豆包 API',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
    writerEngine: 'builtin-api',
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
      capabilities: WORKER_CATALOG.doubao.capabilities,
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
        capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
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

  for (const custom of CUSTOM_API_WRITERS.values()) {
    if (!custom || !custom.id) continue;
    const baseDesc = makeDescriptor({
      memberId: custom.id,
      label: custom.label || custom.id,
      model: custom.model || custom.id,
      capabilities: Array.isArray(custom.capabilities) && custom.capabilities.length
        ? custom.capabilities
        : ['projectRead', 'projectWrite', 'text'],
      supportedStrengths: ['default'],
      defaultStrength: 'default',
      billingMode: 'per_token',
      paid: true,
      nativeUnit: 'cny_fen',
      quotaSource: custom.quotaSource || `${custom.label || custom.id} API`,
    });
    if (custom.provider && custom.provider.countsAsCrossVendor === false) {
      baseDesc.reviewEligible = false;
      baseDesc.reviewPolicy = 'writable_not_reviewable';
      baseDesc.reviewPolicyLabel = REVIEW_POLICY_LABEL_UNELIGIBLE;
    }
    items.push(baseDesc);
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
  const kind = input.kind === 'tester' ? 'tester'
    : (input.kind === 'writer' ? 'writer' : (input.kind === 'reviewer' ? 'reviewer' : null));
  if (!kind) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `适配器 ${toolId} 的 kind 只能是 writer、tester 或 reviewer。` };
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
  if (kind === 'reviewer' && !capabilities.includes('review')) {
    return { ok: false, error: 'INVALID_ROLE_SPLIT_ADAPTER', detail: `复核适配器 ${toolId} 必须声明 review 能力。` };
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
      // R11-HV2F ②：CLI 适配器靠这几项真正启动；归一化不能把它们吞掉，否则默认登记出来的写手没有可执行路径。
      binPath: typeof input.binPath === 'function' ? input.binPath : (typeof input.binPath === 'string' ? input.binPath : null),
      buildArgv: typeof input.buildArgv === 'function' ? input.buildArgv : null,
      env: input.env && typeof input.env === 'object' ? { ...input.env } : {},
      timeoutMs: Number.isSafeInteger(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : null,
      spawnFn: typeof input.spawnFn === 'function' ? input.spawnFn : null,
      allowModelBackfill: input.allowModelBackfill === true,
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

// ── R11-I5C：可信回显的 CLI 角色适配器 ───────────────────────────────────────
// 规矩：meta.model / meta.family 只取 CLI 输出里的实报（JSONL 里的 model 字段），
// 请求参数（call.model）绝不回填；缺回显或与登记的厂商不符就拒，并把原因码返回宿主。
function parseCliModelEcho(stdout) {
  const text = String(stdout || '');
  let found = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    let evt = null;
    try {
      evt = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (!evt || typeof evt !== 'object') continue;
    const candidates = [evt.model, evt.model_name, evt.modelName];
    let model = null;
    for (const cand of candidates) {
      if (typeof cand === 'string' && cand.trim()) {
        model = cand.trim();
        break;
      }
    }
    if (!model && evt.message && typeof evt.message === 'object') {
      for (const cand of [evt.message.model, evt.message.model_name]) {
        if (typeof cand === 'string' && cand.trim()) {
          model = cand.trim();
          break;
        }
      }
    }
    if (!model) continue;
    const family = typeof evt.family === 'string' && evt.family.trim()
      ? evt.family.trim().toLowerCase()
      : (typeof evt.vendor === 'string' && evt.vendor.trim() ? evt.vendor.trim().toLowerCase() : null);
    found = { model, family, event: evt.type || null };
  }
  return found;
}

// 测试位回传：CLI 最后一条 JSON 里必须带 files（路径/源码/用例），由宿主再跑来源检查。
function parseCliTestSubmission(stdout) {
  let found = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let evt = null;
    try {
      evt = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (!evt || typeof evt !== 'object') continue;
    const body = evt.response && typeof evt.response === 'object' ? evt.response : evt;
    if (Array.isArray(body.files)) found = body;
  }
  if (!found) return { ok: false, code: 'EMPTY_SUBMISSION', detail: '输出里没有 files 数组（测试提交）。' };
  const files = [];
  for (const item of found.files.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const rel = typeof item.path === 'string' ? item.path.replace(/\\/g, '/').replace(/^\.\//, '') : '';
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
      return { ok: false, code: 'INVALID_SUBMISSION', detail: `用例文件路径非法：${String(item.path || '')}` };
    }
    if (typeof item.source !== 'string' || !item.source.trim()) {
      return { ok: false, code: 'INVALID_SUBMISSION', detail: `用例文件缺少源码：${rel}` };
    }
    files.push({
      path: rel,
      source: item.source,
      acceptanceId: typeof item.acceptanceId === 'string' ? item.acceptanceId : null,
      cases: Array.isArray(item.cases) ? item.cases : [],
    });
  }
  if (files.length === 0) return { ok: false, code: 'EMPTY_SUBMISSION', detail: 'files 数组为空。' };
  return { ok: true, passed: found.passed !== false, files };
}

function createCliRoleSplitAdapter({
  toolId,
  kind,
  label = null,
  declaredFamily = null,
  declaredModel = null,
  capabilities = null,
  binPath = () => null,
  buildArgv = () => ['--version'],
  env = {},
  timeoutMs = 10 * 60 * 1000,
  spawnFn = null,
  getDshKey = null,
  // 官方 CLI 强制了提供方（如 codex 二进制 + 参数锁死 openai）时，可以按登记模型记「请求值、未经回显」，
  // 由宿主在卡上标明；普通第三方 CLI 保持缺回显即拒（ECHO_MISSING）。
  allowModelBackfill = false,
} = {}) {
  const caps = Array.isArray(capabilities) && capabilities.length > 0
    ? capabilities
    : (kind === 'writer' ? ['projectWrite'] : (kind === 'tester' ? ['tester_text_channel'] : ['review']));
  return {
    toolId,
    kind,
    label: label || toolId,
    model: declaredModel,
    family: declaredFamily,
    capabilities: caps,
    echoBackfill: false,
    // R11-HV2F ②：登记必须带上真实启动参数，否则归一化后适配器永远不可启动（binPath 丢失）。
    binPath: typeof binPath === 'function' ? binPath : (binPath || null),
    buildArgv,
    env: env && typeof env === 'object' ? { ...env } : {},
    timeoutMs,
    spawnFn,
    allowModelBackfill: allowModelBackfill === true,
    invoke: async ({ call = {}, request = {} } = {}) => {
      const bin = typeof binPath === 'function' ? binPath() : binPath;
      if (!bin) {
        return { ok: false, code: 'ROLE_ADAPTER_UNAVAILABLE', detail: `${toolId} 的 CLI 不在本机，拒绝派发。` };
      }
      const cwd = (request && (request.sandboxDir || request.baselineDir)) || process.cwd();
      const argv = buildArgv({ call, request, cwd, toolId });
      const spawnImpl = spawnFn || require('node:child_process').spawn;
      const childEnv = { ...process.env, ...env };
      delete childEnv.DEEPSEEK_API_KEY;
      const key = getDshKey ? getDshKey()?.trim() : '';
      if (getDshKey && !key) return require('./dsh').dshCredentialStatus({ env: {} });
      if (key) childEnv.DEEPSEEK_API_KEY = key;
      const child = spawnImpl(bin, argv, {
        cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = await new Promise((resolve) => {
        const finish = (payload) => {
          if (settled) return;
          settled = true;
          resolve(payload);
        };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) {}
          finish({ timedOut: true, code: null, signal: 'SIGKILL' });
        }, timeoutMs);
        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        child.on('error', (err) => {
          clearTimeout(timer);
          finish({ spawnError: (err && err.message) || String(err) });
        });
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          finish({ code, signal });
        });
        if (kind === 'writer' || kind === 'tester') {
          // 写手用任务正文；测试位用宿主渲染好的 wire（只含接口包与响应格式），不能要求它读 instruction。
          const promptText = kind === 'tester'
            ? String((request && (request.wire || request.instruction)) || '')
            : String((request && request.instruction) || '');
          try {
            child.stdin.write(promptText);
          } catch (_) {}
        }
        try { child.stdin.end(); } catch (_) {}
      });
      // Drop a diagnostic or submission that accidentally echoes the private credential.
      if (key && [stdout, stderr, done.spawnError].some(value => value && value.includes(key))) {
        return { ok: false, code: 'ROLE_ADAPTER_FAILED', detail: 'DSH 输出包含凭据，已丢弃。' };
      }
      if (done.spawnError) {
        return { ok: false, code: 'ROLE_ADAPTER_SPAWN_FAILED', detail: `${toolId} 启动失败：${done.spawnError}` };
      }
      if (done.timedOut) {
        return { ok: false, code: 'ROLE_ADAPTER_TIMEOUT', detail: `${toolId} 超时未结束。` };
      }
      let echo = parseCliModelEcho(stdout);
      let modelEchoed = Boolean(echo && echo.model);
      if (!modelEchoed) {
        if (!allowModelBackfill || !declaredModel) {
          return {
            ok: false,
            code: 'ECHO_MISSING',
            detail: `${toolId} 的 CLI 输出里没有实报模型，拒绝用请求参数当回显。`,
            stderrTail: stderr.slice(-400),
          };
        }
        // 官方 CLI 该版本不输出 model 字段：记「请求值、未经回显」，宿主在卡上标明。
        echo = { model: declaredModel, family: declaredFamily || null, event: null };
      }
      const policy = resolveModelVendorPolicy(echo.model, echo.family || declaredFamily);
      if (!policy.vendorKnown) {
        return {
          ok: false,
          code: 'ECHO_UNVERIFIED',
          detail: `${toolId} 实报模型 ${echo.model} 的厂商未核实（${policy.vendor}），拒绝派发。`,
        };
      }
      if (declaredFamily && policy.vendor !== declaredFamily) {
        return {
          ok: false,
          code: 'VENDOR_FAMILY_MISMATCH',
          detail: `${toolId} 实报模型 ${echo.model} 属于 ${policy.vendor}，与登记的 ${declaredFamily} 不符。`,
        };
      }
      if (done.code !== 0) {
        return {
          ok: false,
          code: 'ROLE_ADAPTER_FAILED',
          detail: `${toolId} 退出码 ${done.code}：${stderr.slice(-200) || stdout.slice(-200)}`,
        };
      }
      let testerResponse = null;
      if (kind === 'tester') {
        const submission = parseCliTestSubmission(stdout);
        if (!submission.ok) {
          return { ok: false, code: submission.code, detail: `${toolId} 没有按宿主格式回传测试提交：${submission.detail}` };
        }
        testerResponse = {
          channel: 'tester_text_channel',
          toolId,
          passed: submission.passed,
          files: submission.files,
        };
      }
      return {
        ok: true,
        meta: {
          callId: call.callId,
          sessionId: call.sessionId,
          stageId: call.stageId,
          treeHash: call.treeHash,
          model: echo.model,
          family: policy.vendor,
          toolId,
          adapterId: toolId,
          echoSource: modelEchoed ? 'cli-output' : 'request-model-unverified',
          modelEchoed,
        },
        response: kind === 'tester' ? testerResponse : { edits: [] },
      };
    },
  };
}

// 生产默认目录：注册 ≠ 准入（是否真的派发仍由准入清单决定，默认空）。
function registerDefaultCliRoleSplitAdapters({
  env = process.env, credentialProbe = null, getDshKey = () => env.DEEPSEEK_API_KEY,
} = {}) {
  const results = [];
  // R11-HV2F ②：findCodexBinary 由 providers/openai 导出，codex.js 只在本模块内部用，不能再从它解构。
  const { findCodexBinary } = require('../providers/openai');
  const { buildCodexProjectArgv } = require('./codex');
  const dsh = require('./dsh');
  const dshBin = () => {
    const found = dsh.findDshBinary();
    // findDshBinary 返回 { bin, source, ... }，spawn 只认字符串路径。
    return found && typeof found.bin === 'string' && found.bin ? found.bin : null;
  };
  const register = (adapter) => {
    const res = registerRoleSplitAdapter(adapter);
    results.push(res);
    return res;
  };
  register(createCliRoleSplitAdapter({
    toolId: 'cli-writer:codex',
    kind: 'writer',
    label: 'Codex CLI 写手',
    declaredFamily: 'openai',
    declaredModel: 'gpt-5.1-codex',
    // 官方 codex 二进制 + 参数把提供方锁死在 openai；该版本 JSON 不输出 model，允许记「请求值、未经回显」。
    allowModelBackfill: true,
    binPath: () => {
      const found = findCodexBinary();
      return typeof found === 'string' && found ? found : null;
    },
    buildArgv: ({ cwd }) => buildCodexProjectArgv(cwd, 'workspace-write'),
  }));
  // R11-HV2F2 ④：DSH 拿不到凭据就不登记这两个工位，出卡前如实说明原因，绝不派出去再失败。
  const credentialEnv = { DEEPSEEK_API_KEY: getDshKey() };
  const dshCred = (credentialProbe || dsh.dshCredentialStatus)({ env: credentialEnv });
  if (!dshCred || dshCred.ok !== true) {
    unregisterRoleSplitAdapter('cli-writer:dsh');
    unregisterRoleSplitAdapter('cli-tester:dsh');
    results.push({
      ok: false,
      code: (dshCred && dshCred.code) || 'DSH_CREDENTIAL_MISSING',
      reason: (dshCred && dshCred.reason) || 'MISSING_CREDENTIAL',
      detail: (dshCred && dshCred.detail) || 'DSH 工位拿不到模型凭据，拒绝登记。',
      toolIds: ['cli-writer:dsh', 'cli-tester:dsh'],
    });
    return results;
  }
  register(createCliRoleSplitAdapter({
    toolId: 'cli-writer:dsh',
    kind: 'writer',
    label: 'DSH CLI 写手',
    declaredFamily: 'deepseek',
    declaredModel: 'deepseek-v4',
    allowModelBackfill: true,
    binPath: dshBin,
    getDshKey,
    // preset 服务的默认值由环境决定：不传 DSH_PERMISSION_MODE 时组合默认值匹配不到任何 preset，
    // 插件激活即失败（headless --permission-mode requires the permissionPresets service）。
    env: { DSH_PERMISSION_MODE: 'workspace-write' },
    buildArgv: () => dsh.buildDshWriterDraftArgv({ permissionMode: 'workspace-write' }),
  }));
  register(createCliRoleSplitAdapter({
    toolId: 'cli-tester:dsh',
    kind: 'tester',
    label: 'DSH CLI 测试通道',
    declaredFamily: 'deepseek',
    declaredModel: 'deepseek-v4',
    capabilities: ['tester_text_channel'],
    allowModelBackfill: true,
    binPath: dshBin,
    getDshKey,
    env: { DSH_PERMISSION_MODE: 'read-only' },
    buildArgv: () => dsh.buildDshWriterDraftArgv({ permissionMode: 'read-only' }),
  }));
  return results;
}

// ── K-AW：内置 API 写手与盲测员登记（默认写手；无需安装 Codex / DSH 等外部 CLI）──
// 覆盖 providers/ 全部 API 模型（deepseek、kimi、doubao、gemini、zhipu）及自定义 OpenAI 兼容接入；
// 不支持工具调用的模型拒绝登记为写手（TOOLS_UNSUPPORTED），绝不静默降级。
const BUILTIN_API_WRITER_SPECS = Object.freeze([
  Object.freeze({
    providerId: 'deepseek',
    label: 'DeepSeek',
    family: 'deepseek',
    defaultModel: DEEPSEEK_DEFAULT_MODEL,
    quotaSource: 'DeepSeek API 按量',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
  }),
  Object.freeze({
    providerId: 'kimi',
    label: 'Kimi',
    family: 'kimi',
    defaultModel: KIMI_DEFAULT_MODEL,
    quotaSource: 'Kimi API 按量',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review', 'longDocument'],
  }),
  Object.freeze({
    providerId: 'doubao',
    label: '豆包',
    family: 'doubao',
    defaultModel: DOUBAO_DEFAULT_MODEL,
    quotaSource: '豆包 API',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
  }),
  Object.freeze({
    providerId: 'gemini',
    label: 'Gemini',
    family: 'gemini',
    defaultModel: GEMINI_DEFAULT_MODEL,
    quotaSource: 'Gemini API',
    capabilities: ['projectRead', 'projectWrite', 'text', 'publicWeb'],
  }),
  Object.freeze({
    providerId: 'zhipu',
    label: '智谱 GLM',
    family: ZHIPU_DEFAULT_FAMILY,
    defaultModel: ZHIPU_DEFAULT_MODEL,
    quotaSource: '智谱 API',
    capabilities: ['projectRead', 'projectWrite', 'text', 'review'],
  }),
]);

// 自定义 OpenAI 兼容写手运行期登记表（同时服务于 ROLE_SPLIT_ADAPTERS 与 createWorkerRegistry）
const CUSTOM_API_WRITERS = new Map();

function registerCustomApiWriter(spec, options = {}) {
  const providersIndex = require('../providers');
  const regProv = providersIndex.registerCustomOpenAICompatibleProvider(spec);
  if (!regProv.ok) return regProv;
  const prov = regProv.provider;
  const elig = checkApiWriterEligibility(prov);
  if (!elig.eligible) {
    providersIndex.unregisterCustomOpenAICompatibleProvider(prov.id);
    return {
      ok: false,
      code: elig.code,
      error: elig.code,
      writerEligible: false,
      detail: elig.reason,
    };
  }
  const family = prov.family || prov.id;
  const model = prov.DEFAULT_MODEL || (spec && spec.model) || prov.id;
  const quotaSource = (spec && spec.quotaSource) || `${prov.label} API`;
  const writerAdapter = createApiRoleSplitAdapter({
    toolId: `api-writer:${prov.id}`,
    kind: 'writer',
    providerId: prov.id,
    provider: prov,
    label: `${prov.label} 内置 API 写手`,
    declaredFamily: family,
    declaredModel: model,
    ...options,
  });
  const testerAdapter = createApiRoleSplitAdapter({
    toolId: `api-tester:${prov.id}`,
    kind: 'tester',
    providerId: prov.id,
    provider: prov,
    label: `${prov.label} 内置 API 盲测员`,
    declaredFamily: family,
    declaredModel: model,
    ...options,
  });
  const wRes = registerRoleSplitAdapter(writerAdapter);
  const tRes = registerRoleSplitAdapter(testerAdapter);
  const executor = createApiWriterExecutor({
    providerId: prov.id,
    provider: prov,
    label: `${prov.label} 内置 API 写手`,
    family,
    quotaSource,
    capabilities: ['projectRead', 'projectWrite', 'text'],
    ...options,
  });
  CUSTOM_API_WRITERS.set(prov.id, {
    id: prov.id,
    label: prov.label,
    family,
    kind: 'builtin_api_writer',
    model,
    quotaSource,
    capabilities: ['projectRead', 'projectWrite', 'text'],
    writerEngine: 'builtin-api',
    provider: prov,
    executor,
  });
  return {
    ok: Boolean(wRes.ok && tRes.ok),
    id: prov.id,
    writerToolId: writerAdapter.toolId,
    testerToolId: testerAdapter.toolId,
    writerRegistered: wRes,
    testerRegistered: tRes,
  };
}

function unregisterCustomApiWriter(id) {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return { ok: false, removed: false };
  const removed = CUSTOM_API_WRITERS.delete(key);
  unregisterRoleSplitAdapter(`api-writer:${key}`);
  unregisterRoleSplitAdapter(`api-tester:${key}`);
  try {
    require('../providers').unregisterCustomOpenAICompatibleProvider(key);
  } catch (_) {}
  return { ok: true, removed };
}

function registerBuiltinApiRoleSplitAdapters({
  getHostConfig = null,
  customProviders = [],
  ...sharedOpts
} = {}) {
  const results = [];
  for (const spec of BUILTIN_API_WRITER_SPECS) {
    const writerRes = registerRoleSplitAdapter(createApiRoleSplitAdapter({
      toolId: `api-writer:${spec.providerId}`,
      kind: 'writer',
      providerId: spec.providerId,
      label: `${spec.label} 内置 API 写手`,
      declaredFamily: spec.family,
      declaredModel: spec.defaultModel,
      getHostConfig,
      ...sharedOpts,
    }));
    const testerRes = registerRoleSplitAdapter(createApiRoleSplitAdapter({
      toolId: `api-tester:${spec.providerId}`,
      kind: 'tester',
      providerId: spec.providerId,
      label: `${spec.label} 内置 API 盲测员`,
      declaredFamily: spec.family,
      declaredModel: spec.defaultModel,
      getHostConfig,
      ...sharedOpts,
    }));
    results.push(writerRes, testerRes);
  }
  for (const customSpec of Array.isArray(customProviders) ? customProviders : []) {
    results.push(registerCustomApiWriter(customSpec, { getHostConfig, ...sharedOpts }));
  }
  return results;
}

// 目录条目：供宿主出卡时做厂商证据（model/family 是登记值，实际回显另由 invoke 复验）。
function collectRoleSplitCatalogEntries() {
  return [...ROLE_SPLIT_ADAPTERS.values()].map((adapter) => ({
    toolId: adapter.toolId,
    kind: adapter.kind,
    label: adapter.label,
    model: adapter.model || adapter.toolId,
    family: adapter.family || 'host',
    capabilities: [...adapter.capabilities],
  }));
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
          // R11-I5C ③：内置 Qoder 的回显取自宿主请求（request-backfill），
          // 不是 CLI 实报，一律标成不可信，不许再拿 call.model 当实际模型证据。
          model: null,
          modelUntrusted: true,
          vendorUncertain: true,
          echoSource: 'request-backfill',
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
  apiWriterOptions = {},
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
  const builtinApiWriters = {};
  for (const spec of BUILTIN_API_WRITER_SPECS) {
    const perProviderOpts =
      apiWriterOptions && apiWriterOptions[spec.providerId] && typeof apiWriterOptions[spec.providerId] === 'object'
        ? apiWriterOptions[spec.providerId]
        : {};
    builtinApiWriters[spec.providerId] = createApiWriterExecutor({
      providerId: spec.providerId,
      label: `${spec.label} 内置 API 写手`,
      family: spec.family,
      quotaSource: spec.quotaSource,
      capabilities: spec.capabilities,
      ...apiWriterOptions,
      ...perProviderOpts,
    });
  }
  const executors = {
    openai: codexWorker,
    deepseek: builtinApiWriters.deepseek,
    kimi: builtinApiWriters.kimi,
    doubao: builtinApiWriters.doubao,
    gemini: builtinApiWriters.gemini,
  };
  const cliReviewers = {
    qoder: createQoderReviewer(qoderOptions),
    codebuddy: createCodeBuddyReviewer(codebuddyOptions),
    zhipu: createZhipuReviewer(zhipuOptions),
    kiro: createKiroReviewer(kiroOptions),
    autoclaw: createAutoClawReviewer(autoclawOptions),
    copilot: createCopilotReviewer(copilotOptions),
  };

  function hasApiWriterCredential(id) {
    if (apiWriterOptions && apiWriterOptions.requireCredential === false) return true;
    if (apiWriterOptions && typeof apiWriterOptions.fetchFn === 'function') return true;
    const perOpts =
      apiWriterOptions && apiWriterOptions[id] && typeof apiWriterOptions[id] === 'object'
        ? apiWriterOptions[id]
        : null;
    if (perOpts && (typeof perOpts.fetchFn === 'function' || perOpts.provider || perOpts.hostConfig)) return true;
    if (apiWriterOptions && typeof apiWriterOptions.getHostConfig === 'function') {
      try {
        const hc = apiWriterOptions.getHostConfig(id);
        if (hc && typeof hc.apiKey === 'string' && hc.apiKey.trim()) return true;
      } catch (_) {}
    }
    try {
      const providersIndex = require('../providers');
      const hcMap = typeof providersIndex.loadHostReviewerConfig === 'function'
        ? providersIndex.loadHostReviewerConfig()
        : null;
      if (hcMap && hcMap[id] && typeof hcMap[id].apiKey === 'string' && hcMap[id].apiKey.trim()) {
        return true;
      }
      const prov = typeof providersIndex.getApiWriterProvider === 'function'
        ? providersIndex.getApiWriterProvider(id)
        : null;
      if (prov && typeof prov.getProjectConfig === 'function') {
        const cfg = prov.getProjectConfig(null);
        if (cfg && typeof cfg.key === 'string' && cfg.key.trim()) return true;
      }
    } catch (_) {}
    return false;
  }

  function getExecutor(id) {
    if (typeof id !== 'string') return null;
    if (id.toLowerCase() === 'qoder') {
      return experimentalQoderEnabled ? qoderSandboxWriter : null;
    }
    if (UNINTEGRATED_WORKERS.has(id.toLowerCase())) return null;
    if (id === 'openai') return executors.openai || null;
    if (executors[id]) {
      return hasApiWriterCredential(id) ? executors[id] : null;
    }
    const custom = CUSTOM_API_WRITERS.get(id);
    if (custom && custom.executor) return custom.executor;
    return null;
  }

  // 内置 API 写手查询：覆盖 deepseek、kimi、doubao、gemini、zhipu 及所有自定义 OpenAI 兼容接入。
  // 不支持工具调用的模型返回 null（不静默降级）。
  function getBuiltinApiWriter(id) {
    if (typeof id !== 'string') return null;
    const key = id.trim();
    if (!key) return null;
    if (builtinApiWriters[key]) return builtinApiWriters[key];
    const custom = CUSTOM_API_WRITERS.get(key);
    if (custom && custom.executor) return custom.executor;
    return null;
  }

  function isBuiltinApiWriterEligible(id) {
    if (typeof id !== 'string') return { eligible: false, code: 'TOOLS_UNSUPPORTED', reason: '无效的模型 ID。' };
    const key = id.trim();
    const custom = CUSTOM_API_WRITERS.get(key);
    if (custom && custom.provider) return checkApiWriterEligibility(custom.provider);
    try {
      const prov = require('../providers').getApiWriterProvider(key);
      return checkApiWriterEligibility(prov);
    } catch (_) {
      return { eligible: false, code: 'TOOLS_UNSUPPORTED', reason: '无法解析模型提供方。' };
    }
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
    if (WORKER_CATALOG[id]) return { ...WORKER_CATALOG[id], capabilities: WORKER_CATALOG[id].capabilities.slice() };
    const custom = CUSTOM_API_WRITERS.get(id);
    if (custom) {
      return {
        id: custom.id,
        label: custom.label,
        family: custom.family,
        kind: custom.kind,
        model: custom.model,
        quotaSource: custom.quotaSource,
        capabilities: custom.capabilities.slice(),
        writerEngine: custom.writerEngine,
      };
    }
    return null;
  }

  function supportsCapability(id, capability) {
    const meta = getWorkerMeta(id);
    if (!meta) return false;
    return meta.capabilities.includes(capability);
  }

  function filterReadyWorkers(readyIds = [], capability = null) {
    const readySet = new Set(Array.isArray(readyIds) ? readyIds : []);
    const out = [];
    for (const id of [...Object.keys(WORKER_CATALOG), ...CUSTOM_API_WRITERS.keys()]) {
      if (!readySet.has(id)) continue;
      const meta = getWorkerMeta(id);
      if (!meta) continue;
      if (capability && !meta.capabilities.includes(capability)) continue;
      out.push(meta);
    }
    return out;
  }

  return {
    getExecutor,
    getBuiltinApiWriter,
    isBuiltinApiWriterEligible,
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
    listRegisteredIds: () => [...Object.keys(WORKER_CATALOG), ...CUSTOM_API_WRITERS.keys()],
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

// R11-I5C ①：生产默认目录登记两件可信回显写手 + 一件测试通道（登记 ≠ 准入）。
try {
  registerDefaultCliRoleSplitAdapters();
} catch (_) {
  // 注册失败不影响其它适配器；派发时按 toolId 查不到会如实报 ROLE_ADAPTER_UNAVAILABLE。
}

// K-AW：生产默认目录登记内置 API 写手与盲测员（deepseek、kimi、doubao、gemini、zhipu），
// 无需安装任何外部 CLI，贴 key 即可当默认写手/测试员。
try {
  registerBuiltinApiRoleSplitAdapters();
} catch (_) {
  // 注册失败不影响其它适配器。
}

module.exports = {
  UNINTEGRATED_WORKERS,
  WORKER_CATALOG,
  BUILTIN_API_WRITER_SPECS,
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
  createCliRoleSplitAdapter,
  createApiRoleSplitAdapter,
  createApiWriterExecutor,
  checkApiWriterEligibility,
  createWebTools,
  WEB_TOOL_DEFS,
  TOOLBOX_TOOL_DEFS,
  TOOLBOX_TASK_CAPABILITIES,
  selectEditStyleForModel,
  compactConversationMessages,
  resolveDefaultMcpConfigPath,
  loadMcpConfig,
  listMcpServers,
  addMcpServer,
  removeMcpServer,
  toggleMcpServer,
  createMcpToolSession,
  testMcpServer,
  parseCliModelEcho,
  registerDefaultCliRoleSplitAdapters,
  registerBuiltinApiRoleSplitAdapters,
  registerCustomApiWriter,
  unregisterCustomApiWriter,
  parseCliTestSubmission,
  parseApiTestSubmission,
  collectRoleSplitCatalogEntries,
  listMemberModelDescriptors,
  createWorkerRegistry,
};
