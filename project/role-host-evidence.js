'use strict';

/**
 * R11-I1：可信提案 / 适配器证据 / 实际回显复验的纯逻辑层。
 *
 * 设计（docs/round11-orchestration.md §2.1/§2.2/§2.4）要求：
 * - 提案只接受群作用域 + 任务意图；tier/classificationInput/vendorSelectionInput 等
 *   渲染端自报结论一律 FORBIDDEN_PAYLOAD_FIELD。
 * - 宿主自己枚举路径与哈希、算依赖图与契约、再调 classifyProjectPlan，卡上只存摘要与
 *   指纹，批准时复验同一指纹。
 * - 选角证据由宿主适配器目录 + 准入注册表 + 实装清单拼成，版本/能力/验收指纹失配即拒。
 * - 写手/测试/复核返回后，用适配器可信响应元数据里的实际模型复验家族；请求模型回填、
 *   缺失回显、冒名或串厂都不能当证据。
 *
 * 本模块不做 IO：宿主把已经读好的证据交进来，这里只做校验、归一与指纹。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const roleDeps = require('./role-dependencies');
const rolePlan = require('./role-plan');
const { classifyProjectPlan } = rolePlan;
const {
  makeVendorRegistry,
  resolveVendor,
  selectRoleVendors,
} = require('./role-tests');
const { verifySelectedAdapters } = require('./role-admission');

// R11-I4：toolId 显式无效值不再静默回退、选角必须落到已实装适配器、回显必须来自宿主
// 自己构造的传输元数据（不再认写手正文里的 response.echo）。
const ROLE_HOST_EVIDENCE_VERSION = 'r11-i4.1';

// 宿主传输凭证的私有标记：只有本模块 createHostEchoTransport 造出来的对象带它。
// 写手正文（JSON/IPC 文本）解析出来的普通对象不可能有这个 symbol，冒充不了。
const HOST_TRANSPORT_TOKEN = Symbol('role-split-host-transport');
const HOST_TRANSPORT_FIELDS = Object.freeze([
  'callId',
  'sessionId',
  'stageId',
  'treeHash',
  'model',
  'toolId',
  'family',
  'adapterId',
  'recordedAt',
  'nonce',
]);

// 宿主证据里不允许出现「结论型」字段：这些只能由宿主分类器/选角器算出来。
const FORBIDDEN_PROPOSAL_FIELDS = Object.freeze([
  'tier',
  'classification',
  'classificationInput',
  'vendorSelection',
  'vendorSelectionInput',
  'dispatchAllowed',
  'needsCompletion',
  'fastTrackKind',
  'policyVersion',
  'verifiedAdapters',
  'admissionSummary',
]);

// R11-I1F ③：任务里不允许夹带「厂商/分级」自报字段。任务是执行意图，不是选角证据；
// tasks[0].vendor 这类字段过去能穿过归一化进入宿主提供者与卡面，等于给渲染端留了
// 一条「按任务改厂商」的旁路。归一化入口先整棵扫一遍，命中即 FORBIDDEN_PAYLOAD_FIELD。
const FORBIDDEN_TASK_FIELDS = Object.freeze([
  'vendor',
  'vendors',
  'vendorId',
  'vendorSelection',
  'vendorSelectionInput',
  'family',
  'modelFamily',
  'tier',
  'classification',
  'classificationInput',
  'dispatchAllowed',
  'needsCompletion',
  'fastTrackKind',
  'policyVersion',
  'verifiedAdapters',
  'admissionSummary',
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * 在任务数组里递归找自报字段，返回首个命中点的路径（如 tasks[0].vendor）。
 * 只走自有属性与数组，避免原型链/符号键夹带。
 */
function findForbiddenTaskField(tasks, { maxDepth = 6 } = {}) {
  if (!Array.isArray(tasks)) return null;
  const walk = (node, path, depth) => {
    // R11-I1G ②：到上限还往下有容器，不能当「没有命中」——否则第 7 层可以夹带
    // 厂商/分级字段穿过入口。超限即报 limitExceeded，由调用方拒出卡。
    if (depth > maxDepth) {
      if (Array.isArray(node) || isPlainRecord(node)) return { limitExceeded: true, path };
      return null;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = walk(node[i], `${path}[${i}]`, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (!isPlainRecord(node)) return null;
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_TASK_FIELDS.includes(key)) return { field: key, path: `${path}.${key}` };
    }
    for (const key of Object.keys(node)) {
      const hit = walk(node[key], `${path}.${key}`, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(tasks, 'tasks', 0);
}

const ECHO_SOURCE_ADAPTER = 'adapter-response';
const ROLE_GROUP_BY_CALL = Object.freeze({
  writer: 'writers',
  tester: 'testers',
  reviewer: 'reviewers',
  contributor: 'contributors',
});

// R11-I4H ①：厂商没核实就没有资格进任何角色候选池。目录里 family 写成 uncertain / unknown
// 的（例如 Copilot：family uncertain、默认模型 auto、厂商策略对 auto 返回 vendorKnown:false），
// 一律按未核实处理。
const UNVERIFIED_VENDOR_FAMILIES = new Set(['uncertain', 'unknown']);
// R11-I5A3 ②（P2-1）：回显只认适配器传输层的实际值。内置 Qoder 适配器把请求模型回填成
// meta.model（workers/index.js:615、:637–640 的 call.model → meta.model），它的「回显」按定义
// 就是 request-backfill，永远过不了 verifyActualEcho。选人层直接排除，不等运行阶段偶然的
// 「写手列表为空」把它挡掉（那个门槛只要有别的写手登记就消失了）。
const HOST_REQUEST_BACKFILL_TOOLS = new Set(['sandbox-writer:qoder']);
// R11-I5A ⑦：目录里的模型也必须过厂商策略。之前只信 family 字符串，`model: 'auto'`
// （resolveModelVendorPolicy 返回 vendorKnown:false）能被写成 openai 混进候选池。
let resolveModelVendorPolicyFn = null;
function modelVendorPolicy(model) {
  if (!resolveModelVendorPolicyFn) {
    try {
      const workers = require('../workers');
      resolveModelVendorPolicyFn = typeof workers.resolveModelVendorPolicy === 'function'
        ? workers.resolveModelVendorPolicy
        : null;
    } catch (_) {
      resolveModelVendorPolicyFn = null;
    }
  }
  if (!resolveModelVendorPolicyFn) return { vendor: null, vendorKnown: true };
  try {
    return resolveModelVendorPolicyFn(model) || { vendor: null, vendorKnown: true };
  } catch (_) {
    return { vendor: null, vendorKnown: true };
  }
}
// R11-I4H ②：盲测通道能力，由 role-admission 的适配器登记声明。
const TESTER_CHANNEL_CAPABILITY = 'tester_text_channel';

let getRoleSplitAdapterFn = null;
function runtimeRoleSplitAdapter(toolId) {
  if (!getRoleSplitAdapterFn) {
    try {
      const workers = require('../workers');
      getRoleSplitAdapterFn = typeof workers.getRoleSplitAdapter === 'function'
        ? workers.getRoleSplitAdapter
        : null;
    } catch (_) {
      getRoleSplitAdapterFn = null;
    }
  }
  if (!getRoleSplitAdapterFn) return null;
  try {
    return getRoleSplitAdapterFn(toolId) || null;
  } catch (_) {
    return null;
  }
}

function isVerifiedVendorEntry(entry) {
  const family = entry && typeof entry.family === 'string' ? entry.family.trim().toLowerCase() : '';
  if (!family || UNVERIFIED_VENDOR_FAMILIES.has(family)) return false;
  if (entry && entry.vendorUncertain === true) return false;
  // R11-I5A4（P2-1）：回显必定是请求回填的工具没有资格进任何角色池。
  if (entry && entry.echoBackfill === true) return false;
  const toolId = entry && typeof entry.toolId === 'string' ? entry.toolId.trim() : '';
  if (toolId && HOST_REQUEST_BACKFILL_TOOLS.has(toolId)) return false;
  return true;
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, detail, extra = {}) {
  return { ok: false, code, error: code, detail, ...extra };
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    return fail('INVALID_HOST_EVIDENCE', `宿主证据字段 ${field} 必须是非空字符串。`, { field });
  }
  return { ok: true, value: value.trim() };
}

function canonical(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'function' || typeof value === 'symbol') return null;
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value instanceof Map) {
    return {
      $map: [...value.entries()]
        .map(([key, val]) => [String(key), canonical(val)])
        .sort((a, b) => a[0].localeCompare(b[0])),
    };
  }
  if (value instanceof Set) {
    return { $set: [...value].map((item) => canonical(item)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return null;
}

function fingerprintOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value)), 'utf8').digest('hex');
}

/**
 * 基线文件条目归一：允许 "a/b.js" 或 { path, sha256 }。返回去重后的 { path, sha256 }。
 * 同一路径两次登记、空路径、非 64 位十六进制哈希都按证据不合法拒。
 */
function normalizeBaselineFiles(list) {
  if (!Array.isArray(list) || list.length === 0) return { ok: false };
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    let pathValue = '';
    let sha256 = null;
    if (typeof raw === 'string') {
      pathValue = raw.trim();
    } else if (isPlainRecord(raw)) {
      pathValue = typeof raw.path === 'string' ? raw.path.trim() : '';
      if (Object.hasOwn(raw, 'sha256')) {
        const hash = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
        if (!SHA256_HEX_RE.test(hash)) return { ok: false };
        sha256 = hash;
      }
    } else {
      return { ok: false };
    }
    if (!pathValue || seen.has(pathValue)) return { ok: false };
    seen.add(pathValue);
    out.push({ path: pathValue, sha256 });
  }
  return { ok: true, files: out.sort((a, b) => a.path.localeCompare(b.path)) };
}

function normalizeTreeHash(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase().replace(/^sha256:/, '');
  return SHA256_HEX_RE.test(value) ? value : null;
}

function summarizeClassification(classification) {
  const c = isPlainRecord(classification) ? classification : {};
  return {
    policyVersion: typeof c.policyVersion === 'string' ? c.policyVersion : null,
    tier: typeof c.tier === 'string' ? c.tier : null,
    fastTrackKind: typeof c.fastTrackKind === 'string' ? c.fastTrackKind : null,
    dispatchAllowed: c.dispatchAllowed === true,
    needsCompletion: c.needsCompletion === true,
    requiresSerialByOpaqueDependency: c.requiresSerialByOpaqueDependency === true,
  };
}

/**
 * R11-I1F：宿主可以在证据之外直接给出自己算好的分级摘要（生产装配由宿主进程计算）。
 * 这里只接受**自有**且类型正确的字段：dispatchAllowed / needsCompletion 必须是布尔，
 * policyVersion 必须是非空字符串，tier/fastTrackKind 允许 null。结论不允许继承、不允许缺省
 * ——缺 dispatchAllowed 的摘要等于没有结论，不能当 true 用。
 */
function normalizeTrustedClassification(raw) {
  if (!isPlainRecord(raw)) {
    return fail('INVALID_HOST_EVIDENCE', '宿主分级摘要必须是对象。', { missing: ['classification'] });
  }
  const missing = [];
  if (!Object.hasOwn(raw, 'dispatchAllowed') || typeof raw.dispatchAllowed !== 'boolean') missing.push('dispatchAllowed');
  if (!Object.hasOwn(raw, 'needsCompletion') || typeof raw.needsCompletion !== 'boolean') missing.push('needsCompletion');
  if (!Object.hasOwn(raw, 'policyVersion') || typeof raw.policyVersion !== 'string' || !raw.policyVersion.trim()) {
    missing.push('policyVersion');
  }
  for (const field of ['tier', 'fastTrackKind']) {
    if (!Object.hasOwn(raw, field)) {
      missing.push(field);
    } else if (raw[field] !== null && (typeof raw[field] !== 'string' || !raw[field].trim())) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return fail('INVALID_HOST_EVIDENCE', `宿主分级摘要字段不完整：${missing.join('、')}`, { missing });
  }
  return { ok: true, classification: summarizeClassification(raw) };
}

/**
 * 校验宿主枚举的提案证据，返回稳定的证据指纹。
 * 指纹覆盖「宿主看到的项目事实」：基线文件、依赖图、候选图、前后契约、测试指纹。
 * 任务本身不进指纹（任务由提案携带，批准时用卡上的任务复验分类）。
 */
function fingerprintProposalEvidence(evidence) {
  if (!isPlainRecord(evidence)) {
    return fail('INVALID_HOST_EVIDENCE', '宿主提案证据必须是对象。', { missing: ['evidence'] });
  }
  const forged = FORBIDDEN_PROPOSAL_FIELDS.filter((field) => Object.hasOwn(evidence, field));
  if (forged.length > 0) {
    return fail(
      'FORBIDDEN_PAYLOAD_FIELD',
      `宿主提案证据不得携带自报结论字段：${forged.join('、')}`,
      { field: forged[0], fields: forged }
    );
  }

  const missing = [];
  const files = normalizeBaselineFiles(evidence.baselineFiles);
  if (!files.ok) missing.push('baselineFiles');
  const treeHash = normalizeTreeHash(evidence.baselineTreeHash);
  // R11-I1F ④：指纹必须覆盖基线文件真实内容——只记路径的指纹在「把 a.js 的内容从 1 改成 2、
  // 依赖图重建后仍相同」时毫无变化。宿主要么给每个文件的内容哈希，要么给整树哈希，二者
  // 都没有就是证据不完整，不允许出卡。
  const contentCovered = treeHash !== null || (files.ok && files.files.every((f) => f.sha256));
  if (files.ok && !contentCovered) missing.push('baselineContentHash');
  if (!isPlainRecord(evidence.dependencyGraph)) missing.push('dependencyGraph');
  if (!isPlainRecord(evidence.adapter)) missing.push('adapter');
  if (!isPlainRecord(evidence.testFingerprint)) missing.push('testFingerprint');
  if (evidence.beforeContracts !== undefined && !Array.isArray(evidence.beforeContracts)) missing.push('beforeContracts');
  if (evidence.afterContracts !== undefined && !Array.isArray(evidence.afterContracts)) missing.push('afterContracts');
  // R11-I1F ④：分类会读 acceptanceItems 与 aliases，它们进分类输入就必须进指纹，
  // 否则「换一批验收项/别名」不需要重出卡。
  if (evidence.acceptanceItems !== undefined && !Array.isArray(evidence.acceptanceItems)) missing.push('acceptanceItems');
  if (evidence.aliases !== undefined && !(evidence.aliases instanceof Map) && !isPlainRecord(evidence.aliases)) {
    missing.push('aliases');
  }
  if (evidence.baselineTreeHash !== undefined && treeHash === null) missing.push('baselineTreeHash');
  if (missing.length > 0) {
    return fail('INVALID_HOST_EVIDENCE', `宿主提案证据不完整：缺 ${missing.join('、')}。`, { missing });
  }

  const fingerprint = fingerprintOf({
    baselineFiles: files.files.map((f) => ({ path: f.path, sha256: f.sha256 || null })),
    baselineTreeHash: treeHash,
    dependencyGraph: evidence.dependencyGraph,
    candidateGraph: evidence.candidateGraph ?? null,
    beforeContracts: evidence.beforeContracts ?? [],
    afterContracts: evidence.afterContracts ?? evidence.beforeContracts ?? [],
    testFingerprint: evidence.testFingerprint,
    acceptanceItems: evidence.acceptanceItems ?? [],
    aliases: evidence.aliases ?? {},
    adapter: {
      supported: evidence.adapter.supported,
      supportsFileListing: evidence.adapter.supportsFileListing,
      supportsEntryRecognition: evidence.adapter.supportsEntryRecognition,
      supportsTestExecution: evidence.adapter.supportsTestExecution,
      riskVerifiable: evidence.adapter.riskVerifiable,
    },
  });
  return { ok: true, evidenceFingerprint: fingerprint };
}

/**
 * 用宿主证据 + 任务意图重算分级。任务必须由调用方（控制器）先归一化。
 */
function buildTrustedProposal({ evidence, tasks } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.some((task) => !isPlainRecord(task))) {
    return fail('INVALID_TASKS', '可信提案需要至少一个任务对象。');
  }
  const fp = fingerprintProposalEvidence(evidence);
  if (!fp.ok) return fp;

  const files = normalizeBaselineFiles(evidence.baselineFiles);
  const classificationInput = {
    draft: {
      tasks,
      ...(Array.isArray(evidence.acceptanceItems) ? { acceptanceItems: evidence.acceptanceItems } : {}),
    },
    baselineFiles: files.ok ? files.files.map((f) => f.path) : evidence.baselineFiles,
    dependencyGraph: evidence.dependencyGraph,
    candidateGraph: evidence.candidateGraph,
    beforeContracts: evidence.beforeContracts ?? [],
    afterContracts: evidence.afterContracts ?? evidence.beforeContracts ?? [],
    adapter: evidence.adapter,
    testFingerprint: evidence.testFingerprint,
    aliases: evidence.aliases,
  };
  const classification = classifyProjectPlan(classificationInput);
  return {
    ok: true,
    classification: summarizeClassification(classification),
    classificationFull: classification,
    evidenceFingerprint: fp.evidenceFingerprint,
  };
}

/**
 * 校验宿主给出的选角（W/T/R/contributors）并冻结成可存卡的普通对象。
 * 注册表条目必须由宿主提供；渲染端提交的选角在 IPC 白名单就被挡掉。
 */
function verifyVendorSelection({ selection, registryEntries } = {}) {
  if (!isPlainRecord(selection)) {
    return fail('INVALID_HOST_EVIDENCE', '宿主选角证据必须是对象。', { missing: ['vendorSelection'] });
  }
  const reg = makeVendorRegistry(registryEntries);
  if (!reg.ok) return reg;
  const picked = selectRoleVendors({
    writers: selection.writers,
    testers: selection.testers,
    reviewers: selection.reviewers,
    contributors: selection.contributors ?? [],
    registry: reg,
  });
  if (!picked.ok) return picked;
  // R11-I5A4（P2-1）：selectRoleVendors 不保留原始 model 字段；这里把原始选角里的真实模型名
  // 保留到冻结选角上（仅在原条目提供非空字符串 model 时附加，避免破坏无 model 老夹具的指纹），
  // 供回显复验时把 Qwen4-Max 等目录模型名注册进别名表。
  const preserveModel = (groupName, list) => {
    const rawList = Array.isArray(selection[groupName]) ? selection[groupName] : [];
    const modelByRoleId = new Map();
    for (const raw of rawList) {
      if (isPlainRecord(raw) && typeof raw.roleId === 'string' && raw.roleId.trim()
        && typeof raw.model === 'string' && raw.model.trim()) {
        modelByRoleId.set(raw.roleId.trim(), raw.model.trim());
      }
    }
    return list.map((p) => {
      const model = modelByRoleId.get(p.roleId);
      return model ? { ...p, model } : { ...p };
    });
  };
  const frozen = {
    writers: preserveModel('writers', picked.selection.writers),
    testers: preserveModel('testers', picked.selection.testers),
    reviewers: preserveModel('reviewers', picked.selection.reviewers),
    contributors: preserveModel('contributors', picked.selection.contributors),
  };
  return {
    ok: true,
    selection: frozen,
    vendorSelectionFingerprint: fingerprintOf(frozen),
  };
}

function normalizeCatalogEntries(catalogs) {
  if (!Array.isArray(catalogs)) return fail('INVALID_ADAPTER_EVIDENCE', '适配器目录必须是数组。');
  const out = [];
  const seen = new Set();
  for (const raw of catalogs) {
    if (!isPlainRecord(raw)) return fail('INVALID_ADAPTER_EVIDENCE', '适配器目录条目必须是对象。');
    const toolId = typeof raw.toolId === 'string' ? raw.toolId.trim() : '';
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    const family = typeof raw.family === 'string' ? raw.family.trim().toLowerCase() : '';
    if (!toolId || !model || !family) {
      return fail('INVALID_ADAPTER_EVIDENCE', '适配器目录条目必须写明 toolId / model / family。', { toolId: toolId || null });
    }
    // R11-I5A ⑦（P2-2）：每条目录模型都过一遍厂商策略，结论随条目一起保留。
    // 但只有「自动选厂」（auto/fusion，厂商根本无法核实）才直接判未核实——旧目录里
    // qoder-pro / glm-4.7-flash 这类别名写成字符串本身仍指向确定厂商，不能一刀切杀掉。
    const policy = modelVendorPolicy(model);
    // R11-I5A3 ⑤（P2-5）：厂商策略说「厂商没核实」（vendorKnown:false，例如 space-bunny
    // 的 vendor:unknown / isAuto:false）就不能进池；过去只看 isAuto，space-bunny 能混进来。
    const vendorUncertain = raw.vendorUncertain === true
      || policy.vendorKnown === false
      || policy.isAuto === true;
    const echoBackfill = HOST_REQUEST_BACKFILL_TOOLS.has(toolId) || raw.echoBackfill === true;
    const vendorPolicy = {
      vendor: policy.vendor || null,
      vendorKnown: policy.vendorKnown !== false,
      isAuto: policy.isAuto === true,
    };
    const capabilities = Array.isArray(raw.capabilities)
      ? [...new Set(raw.capabilities.filter((cap) => typeof cap === 'string'))].sort()
      : [];
    if (seen.has(toolId)) {
      // R11-I5A ⑦：同一件工具既在目录里、又作为盲测通道登记，是**同一件工具的两份证据**，
      // 能力取并集即可；过去这里报「重复登记」，把通道工具直接顶掉。
      const existing = out.find((entry) => entry.toolId === toolId);
      if (!existing) return fail('INVALID_ADAPTER_EVIDENCE', `适配器目录重复登记：${toolId}`, { toolId });
      if (existing.model !== model || existing.family !== family) {
        return fail('INVALID_ADAPTER_EVIDENCE', `同一件工具登记了互相矛盾的目录证据：${toolId}`, {
          toolId,
          merged: { model: existing.model, family: existing.family },
          incoming: { model, family },
        });
      }
      existing.capabilities = [...new Set([...existing.capabilities, ...capabilities])].sort();
      existing.vendorUncertain = existing.vendorUncertain === true || vendorUncertain;
      existing.echoBackfill = existing.echoBackfill === true || echoBackfill;
      existing.vendorPolicy = existing.vendorPolicy || vendorPolicy;
      existing.kind = existing.kind || (typeof raw.kind === 'string' ? raw.kind : null);
      continue;
    }
    seen.add(toolId);
    out.push({
      toolId,
      kind: typeof raw.kind === 'string' ? raw.kind : null,
      model,
      family,
      vendorUncertain,
      echoBackfill,
      vendorPolicy,
      capabilities,
    });
  }
  return { ok: true, entries: out.sort((a, b) => a.toolId.localeCompare(b.toolId)) };
}

/**
/**
 * R11-I4（I1R ①）：toolId 的「缺失」和「显式无效值」不是一件事。
 * - 字段没有（或 undefined）：允许按模型匹配，这是旧形状（只写 model 的选角）。
 * - 字段显式写了空串 / 纯空白 / null / 数字 / 对象：这是**给了错的证据**，必须
 *   INVALID_HOST_EVIDENCE 拒绝。过去统一归一成空值再回退按模型查，等于「写错的工具名
 *   自动变成另一个已实装工具」，缺口就这样被静默吸收了。
 */
function readOptionalToolId(source, { roleId = null, group = null } = {}) {
  if (!isPlainRecord(source)) {
    return fail('INVALID_HOST_EVIDENCE', '选角成员必须是对象。', { roleId, group });
  }
  // R11-I4F ③：只有**字段真不存在**才算「没写」。自有 toolId:undefined 是显式给了个空值
  // （JSON 里能出现，渲染端也能拼出来），按显式无效拒，不再静默回退按模型匹配。
  if (!Object.hasOwn(source, 'toolId')) {
    return { ok: true, present: false, value: '' };
  }
  const raw = source.toolId;
  if (typeof raw !== 'string' || !raw.trim()) {
    // R11-I4（I1GR ①）：写了 toolId 字段就必须是「非空字符串工具名」；空串/纯空白/数字/null
    // 是**显式无效值**，不是「没写」，一律按「点名的工具不存在」拒，绝不回退按模型匹配。
    return fail(
      'ADAPTER_NOT_INSTALLED',
      `选角成员 ${roleId || '(未署名)'} 的 toolId 是显式无效值（${raw === null ? 'null' : typeof raw}），缺字段才允许按模型匹配。`,
      {
        reason: 'ADAPTER_TOOL_INVALID',
        roleId,
        group,
        toolIdType: raw === null ? 'null' : typeof raw,
        toolIdValue: typeof raw === 'string' ? raw : null,
      }
    );
  }
  return { ok: true, present: true, value: raw.trim() };
}

/**
 * R11-I4（I1R ②）：选角与「实装/已准入适配器」必须绑在一起看。
 * 过去两条证据都在卡上存在，但没人要求它们指同一批工具：选角可以是一套 vendorSelection，
 * 适配器证据是另一批已装工具，两份「都 ok」拼起来并不证明「被批准的人选跑的正是已准入的工具」。
 * 这里逐成员对上：优先用 modelSelection 复验过的 selected 明细（roleId+group），
 * 没有明细时退回「toolId 必须在 admittedToolIds 里」。
 */
function bindSelectionToAdapterEvidence({ selection, adapterEvidence } = {}) {
  if (!isPlainRecord(selection)) {
    return fail('INVALID_HOST_EVIDENCE', '绑定选角与适配器证据需要选角对象。', { missing: ['selection'] });
  }
  if (!isPlainRecord(adapterEvidence)) {
    return fail('INVALID_HOST_EVIDENCE', '绑定选角与适配器证据需要适配器证据对象。', { missing: ['adapterEvidence'] });
  }
  const verified = isPlainRecord(adapterEvidence.verifiedAdapters) ? adapterEvidence.verifiedAdapters : null;
  if (!verified) {
    return fail('INVALID_HOST_EVIDENCE', '适配器证据缺少已实装清单，无法与选角绑定。', { reason: 'ADAPTER_EVIDENCE_INCOMPLETE' });
  }
  const admitted = new Set(Object.keys(verified));
  const selected = Array.isArray(adapterEvidence.selected) ? adapterEvidence.selected : [];
  // R11-I4G ② 控制器兜底：宿主万一递来一件「复核工具当写手」的选角，这里也必须拒。
  // 目录条目带能力表（projectWrite / review）；查不到条目就不插手，交给下面的未绑定分支。
  const catalogById = new Map();
  const echoBackfillToolIds = new Set(HOST_REQUEST_BACKFILL_TOOLS);
  for (const [toolId, meta] of Object.entries(verified)) {
    if (meta && meta.echoBackfill === true) echoBackfillToolIds.add(toolId);
  }
  const catalogInput = Array.isArray(adapterEvidence.catalogs) ? adapterEvidence.catalogs : [];
  for (const raw of catalogInput) {
    if (!isPlainRecord(raw) || typeof raw.toolId !== 'string') continue;
    const trimmedId = raw.toolId.trim();
    const capabilities = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((cap) => typeof cap === 'string')
      : [];
    catalogById.set(trimmedId, capabilities);
    if (raw.echoBackfill === true) echoBackfillToolIds.add(trimmedId);
  }
  const assertNotEchoBackfill = (group, roleId, toolId) => {
    if (!toolId || !echoBackfillToolIds.has(toolId)) return null;
    return fail(
      'UNKNOWN_VENDOR',
      `选角里 ${roleId || '(未署名)'} 指向的 ${toolId} 只能做请求模型回填（echoBackfill），不能进入分工选角。`,
      { reason: 'ECHO_BACKFILL_ONLY', roleId, group, toolId }
    );
  };
  const assertRoleCapability = (group, roleId, toolId) => {
    if (group !== 'writers' || !toolId || !catalogById.has(toolId)) return null;
    const capabilities = catalogById.get(toolId);
    if (capabilities.includes('projectWrite')) return null;
    // 目录条目没声明任何能力 = 这份证据说不清它能干什么（老夹具/旧证据），不在这里替它下结论；
    // 只要声明了能力（真实目录都会声明 projectWrite / review），写手位就必须有 projectWrite。
    if (capabilities.length === 0) return null;
    return fail(
      'SELECTION_ROLE_CAPABILITY_MISSING',
      `选角把 ${roleId} 摆在写手位，但 ${toolId} 没有写能力（能力：${capabilities.join('/') || '未声明'}），拒绝这个选角。`,
      { reason: 'WRITER_TOOL_NOT_WRITABLE', roleId, group, toolId, capabilities }
    );
  };
  // R11-I4H ② 控制器兜底：只要准入里出现了盲测通道工具，测试位就必须落在它上面；
  // 一件通道都没装（合成夹具）时不在这里替它下结论，交给出卡侧记 testerChannelMissing。
  const channelToolIds = new Set();
  for (const [toolId, meta] of Object.entries(verified)) {
    const capabilities = meta && Array.isArray(meta.capabilities) ? meta.capabilities : [];
    if (capabilities.includes(TESTER_CHANNEL_CAPABILITY)) channelToolIds.add(toolId);
  }
  for (const [toolId, capabilities] of catalogById.entries()) {
    if (capabilities.includes(TESTER_CHANNEL_CAPABILITY)) channelToolIds.add(toolId);
  }
  const assertTesterChannel = (group, roleId, toolId) => {
    if (group !== 'testers' || channelToolIds.size === 0) return null;
    if (channelToolIds.has(toolId)) return null;
    return fail(
      'SELECTION_ROLE_CAPABILITY_MISSING',
      `选角把 ${roleId} 摆在测试位，但 ${toolId} 没有盲测通道能力（只认 tester_text_channel），拒绝这个选角。`,
      { reason: 'TESTER_CHANNEL_MISSING', roleId, group, toolId, channelToolIds: [...channelToolIds].sort() }
    );
  };
  const bound = [];
  const missing = [];
  for (const group of ['writers', 'testers', 'reviewers', 'contributors']) {
    const parties = Array.isArray(selection[group]) ? selection[group] : [];
    for (const party of parties) {
      const roleId = party && typeof party.roleId === 'string' ? party.roleId : null;
      const family = party && typeof party.family === 'string' ? party.family : null;
      // R11-I4H ① 控制器兜底：选角里带未核实厂商，一律拒批，不许进任何角色位。
      if ((family && UNVERIFIED_VENDOR_FAMILIES.has(family.trim().toLowerCase())) || (party && party.vendorUncertain === true)) {
        return fail(
          'UNKNOWN_VENDOR',
          `选角里 ${roleId || '(未署名)'} 的厂商未核实（家族：${family || '未声明'}），不能出现在分工里。`,
          { reason: 'SELECTION_VENDOR_UNVERIFIED', roleId, group, family }
        );
      }
      const detail = selected.find((item) => item && item.roleId === roleId && item.group === group) || null;
      if (detail) {
        if (family && detail.family !== family) {
          return fail(
            'SELECTION_ADAPTER_MISMATCH',
            `选角里 ${roleId} 的家族是 ${family}，适配器证据复验的是 ${detail.family}。`,
            { reason: 'SELECTION_FAMILY_MISMATCH', roleId, group, selectionFamily: family, adapterFamily: detail.family }
          );
        }
        const namedToolId = party && typeof party.toolId === 'string' && party.toolId.trim() ? party.toolId.trim() : null;
        // R11-I4F ③：同家族不等于同一件工具。选角点名了 tool-A、实装证据复验的是 tool-B，
        // 过去家族一致就放行；现在点名与实装必须逐字相等。
        if (namedToolId && namedToolId !== detail.toolId) {
          return fail(
            'SELECTION_ADAPTER_MISMATCH',
            `选角里 ${roleId} 点名的工具是 ${namedToolId}，适配器证据复验的是 ${detail.toolId}。`,
            { reason: 'SELECTION_TOOL_MISMATCH', roleId, group, selectionToolId: namedToolId, adapterToolId: detail.toolId }
          );
        }
        if (!admitted.has(detail.toolId)) {
          return fail(
            'SELECTION_ADAPTER_MISMATCH',
            `选角里 ${roleId} 对应的工具 ${detail.toolId} 不在已实装清单里。`,
            { reason: 'SELECTION_TOOL_NOT_ADMITTED', roleId, group, toolId: detail.toolId }
          );
        }
        const backfillFailure = assertNotEchoBackfill(group, roleId, detail.toolId);
        if (backfillFailure) return backfillFailure;
        const capabilityFailure = assertRoleCapability(group, roleId, detail.toolId);
        if (capabilityFailure) return capabilityFailure;
        const testerFailure = assertTesterChannel(group, roleId, detail.toolId);
        if (testerFailure) return testerFailure;
        bound.push({ roleId, group, toolId: detail.toolId, family: detail.family, model: detail.model ?? null });
        continue;
      }
      const toolId = party && typeof party.toolId === 'string' && party.toolId.trim() ? party.toolId.trim() : null;
      if (!toolId || !admitted.has(toolId)) {
        missing.push({ roleId, group, toolId });
        continue;
      }
      const fallbackBackfillFailure = assertNotEchoBackfill(group, roleId, toolId);
      if (fallbackBackfillFailure) return fallbackBackfillFailure;
      const fallbackCapabilityFailure = assertRoleCapability(group, roleId, toolId);
      if (fallbackCapabilityFailure) return fallbackCapabilityFailure;
      const fallbackTesterFailure = assertTesterChannel(group, roleId, toolId);
      if (fallbackTesterFailure) return fallbackTesterFailure;
      bound.push({ roleId, group, toolId, family, model: null });
    }
  }
  if (missing.length > 0) {
    return fail(
      'SELECTION_ADAPTER_UNBOUND',
      '选角成员没有对应的已实装/已准入适配器，选角与适配器证据不能分开成立。',
      { reason: 'SELECTION_ADAPTER_UNBOUND', missing, admittedToolIds: [...admitted].sort() }
    );
  }
  return {
    ok: true,
    bound,
    bindingFingerprint: fingerprintOf(bound.map((item) => [item.group, item.roleId, item.toolId, item.family, item.model])),
  };
}

/**
 * R11-I4（I1R ③）：回显凭证。宿主在真实调用返回后，用**自己**看到的传输元数据造一份
 * 凭证；复验只认这份带私有 symbol 的凭证，不再认写手正文里自称 adapter-response 的 echo。
 * 凭证里的调用五元组必须与本次调用记录逐项相等，换一次调用就不能复用。
 */
function createHostEchoTransport(meta = {}) {
  if (!isPlainRecord(meta)) return fail('INVALID_HOST_EVIDENCE', '传输元数据必须是对象。');
  const out = {};
  const missing = [];
  for (const field of ['callId', 'sessionId', 'stageId', 'treeHash', 'model']) {
    const checked = nonEmptyString(meta[field], field);
    if (!checked.ok) {
      missing.push(field);
      continue;
    }
    out[field] = checked.value;
  }
  if (missing.length > 0) {
    return fail('INVALID_HOST_EVIDENCE', `传输元数据缺少 ${missing.join('、')}，无法把回显绑到本次调用。`, {
      reason: 'TRANSPORT_FIELD_MISSING',
      missing,
    });
  }
  const optional = (field) => (typeof meta[field] === 'string' && meta[field].trim() ? meta[field].trim() : null);
  out.toolId = optional('toolId');
  out.family = optional('family');
  out.adapterId = optional('adapterId');
  out.recordedAt = Number.isFinite(meta.recordedAt) ? meta.recordedAt : null;
  out.nonce = optional('nonce') || crypto.randomBytes(8).toString('hex');
  Object.defineProperty(out, HOST_TRANSPORT_TOKEN, {
    value: HOST_TRANSPORT_TOKEN,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.freeze(out);
  return {
    ok: true,
    transport: out,
    transportFingerprint: fingerprintOf(HOST_TRANSPORT_FIELDS.map((field) => [field, out[field] === undefined ? null : out[field]])),
  };
}

function isHostEchoTransport(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && value[HOST_TRANSPORT_TOKEN] === HOST_TRANSPORT_TOKEN
  );
}

/**
 * 宿主侧凭证台账：一次真实调用记一条，复验按 callId 取回。
 * 没有记录的 callId 一律当「没有凭证」，绝不凭 response 自称补一份。
 */
function createHostTransportRegistry() {
  const byCallId = new Map();
  return {
    record(meta) {
      const made = createHostEchoTransport(meta);
      if (!made.ok) return made;
      byCallId.set(made.transport.callId, made.transport);
      return made;
    },
    get(callId) {
      if (typeof callId !== 'string') return null;
      return byCallId.get(callId) || null;
    },
    has(callId) {
      return typeof callId === 'string' && byCallId.has(callId);
    },
    size() {
      return byCallId.size;
    },
  };
}

/**
 * 适配器证据：准入注册表（版本/能力/验收指纹）+ 目录（模型家族）+ 点名的选角。
 * 目录里没有的选角成员、家族对不上、版本/能力/指纹失配，全部拒绝。
 */
function verifyAdapterEvidence({
  registry,
  installedAdapters,
  requiredAdapters = [],
  catalogs = [],
  modelSelection = null,
} = {}) {
  const verified = verifySelectedAdapters({ registry, installedAdapters, requiredAdapters });
  if (!verified.ok) return verified;

  const catalog = normalizeCatalogEntries(catalogs);
  if (!catalog.ok) return catalog;
  const byToolId = new Map(catalog.entries.map((entry) => [entry.toolId, entry]));
  const byModel = new Map();
  for (const entry of catalog.entries) if (!byModel.has(entry.model)) byModel.set(entry.model, entry);
  // R11-I1F ⑤：目录只说明「这个工具存在、模型属于哪个家族」，不说明它已实装且过准入。
  // 选中的角色/贡献者必须落到 verifySelectedAdapters 真正核过的 toolId 上，否则光凭一条
  // 目录条目就能把未安装/未准入的工具写成「已核实」。
  const admittedToolIds = new Set(Object.keys(verified.verifiedAdapters || {}));

  const selected = [];
  if (modelSelection !== null && modelSelection !== undefined) {
    if (!isPlainRecord(modelSelection)) {
      return fail('INVALID_HOST_EVIDENCE', '选角证据必须是对象。');
    }
    for (const group of ['writers', 'testers', 'reviewers', 'contributors']) {
      const parties = modelSelection[group];
      if (parties === undefined) continue;
      if (!Array.isArray(parties)) return fail('INVALID_HOST_EVIDENCE', `选角 ${group} 必须是数组。`, { group });
      for (const party of parties) {
        if (!isPlainRecord(party) || typeof party.roleId !== 'string' || !party.roleId.trim()) {
          return fail('INVALID_HOST_EVIDENCE', '选角成员必须写明 roleId。', { group });
        }
        const toolIdRead = readOptionalToolId(party, { roleId: party.roleId, group });
        if (!toolIdRead.ok) return toolIdRead;
        const toolId = toolIdRead.present ? toolIdRead.value : '';
        const model = typeof party.model === 'string' ? party.model.trim() : '';
        // R11-I1G ③：写了 toolId 就只按 toolId 精确查。查不到 = 该工具没有实装证据，
        // 不许拿模型回退命中另一个已装工具（否则 absent-cli + codex 的模型就能冒充）。
        let entry = null;
        if (toolId) {
          entry = byToolId.get(toolId) || null;
          if (!entry) {
            return fail(
              'ADAPTER_NOT_INSTALLED',
              `选角成员 ${party.roleId} 点名的工具 ${toolId} 没有实装/目录证据，不能用模型回退。`,
              { roleId: party.roleId, group, toolId, model: model || null, reason: 'ADAPTER_TOOL_NOT_FOUND' }
            );
          }
        } else {
          entry = (model && byModel.get(model)) || null;
        }
        if (!entry) {
          return fail(
            'ADAPTER_NOT_INSTALLED',
            `选角成员 ${party.roleId} 没有可核实的适配器目录证据（toolId=${toolId || 'missing'}）。`,
            { roleId: party.roleId, group, toolId: toolId || null }
          );
        }
        if (!admittedToolIds.has(entry.toolId)) {
          return fail(
            'ADAPTER_NOT_INSTALLED',
            `选角成员 ${party.roleId} 指向的适配器 ${entry.toolId} 未实装或未通过准入，不能作为分工证据。`,
            { roleId: party.roleId, group, toolId: entry.toolId, reason: 'ADAPTER_NOT_ADMITTED' }
          );
        }
        const family = typeof party.family === 'string' ? party.family.trim().toLowerCase() : '';
        if (!family) {
          return fail('UNKNOWN_VENDOR', `选角成员 ${party.roleId} 没有已核实的模型家族。`, { roleId: party.roleId });
        }
        if (entry.family !== family) {
          return fail(
            'VENDOR_FAMILY_MISMATCH',
            `选角成员 ${party.roleId} 批准的家族是 ${family}，适配器证据登记的是 ${entry.family}。`,
            { roleId: party.roleId, approvedFamily: family, adapterFamily: entry.family, toolId: entry.toolId }
          );
        }
        selected.push({
          roleId: party.roleId,
          group,
          toolId: entry.toolId,
          model: entry.model,
          family: entry.family,
        });
      }
    }
  }

  const adapterEvidenceFingerprint = fingerprintOf({
    verifiedAdapters: verified.verifiedAdapters,
    selected,
  });
  return {
    ok: true,
    verifiedAdapters: verified.verifiedAdapters,
    checkedAdapters: verified.checkedAdapters,
    // R11-I4：把「每个选角成员落在哪个工具」的明细一并交出去，供 bindSelectionToAdapterEvidence 逐项比对。
    selected,
    // R11-I4G ②：目录条目（含能力表）也要往下传，否则批准侧的「写手工具必须有写能力」兜底
    // 看不到 projectWrite / review，只能干瞪眼。
    catalogs: catalog.entries,
    adapterEvidenceFingerprint,
  };
}

function normalizeCall(call) {
  if (!isPlainRecord(call)) return fail('ECHO_CALL_INVALID', '宿主调用记录缺失。', { reason: 'CALL_MISSING' });
  const fields = ['callId', 'sessionId', 'stageId', 'treeHash', 'role', 'roleId'];
  for (const field of fields) {
    const checked = nonEmptyString(call[field], field);
    if (!checked.ok) {
      return fail('ECHO_CALL_INVALID', `宿主调用记录缺少 ${field}，无法把回显绑到这次调用。`, { reason: 'CALL_FIELD_MISSING', field });
    }
  }
  const role = call.role.trim();
  if (!Object.hasOwn(ROLE_GROUP_BY_CALL, role)) {
    return fail('ECHO_CALL_INVALID', `宿主调用记录的角色不可复验：${role}`, { reason: 'CALL_ROLE_UNKNOWN', role });
  }
  if (role === 'contributor') {
    const scope = typeof call.contributesTo === 'string' ? call.contributesTo.trim() : '';
    if (scope !== 'implementation' && scope !== 'tests') {
      return fail('ECHO_CALL_INVALID', '贡献者调用必须写明 contributesTo（implementation / tests）。', { reason: 'CALL_CONTRIBUTOR_SCOPE' });
    }
  }
  return { ok: true, call: { ...call, role } };
}

function mergeContributors(approved, received) {
  const out = [];
  const byRoleId = new Map();
  const add = (party) => {
    if (!isPlainRecord(party)) return;
    const roleId = typeof party.roleId === 'string' ? party.roleId.trim() : '';
    if (!roleId) return;
    const copy = { ...party, roleId };
    if (byRoleId.has(roleId)) {
      out[byRoleId.get(roleId)] = copy;
    } else {
      byRoleId.set(roleId, out.length);
      out.push(copy);
    }
  };
  for (const party of Array.isArray(approved) ? approved : []) add(party);
  for (const party of Array.isArray(received) ? received : []) add(party);
  return out;
}

/**
 * 实际回显复验（I1 核心）。
 *
 * 可信回显来自适配器传输层元数据，形状固定为：
 *   response.echo = { source: 'adapter-response', model, toolId?, family? }
 * 只读 response.echo；response.actualModel / 请求模型回填 / 正文自报一律不算。
 *
 * call 记录绑定角色、会话、调用 ID、阶段与树；选角用批准名单 + 已接收贡献者重算，
 * 实际模型经厂商注册表解析出家族，再与批准人选的家族/厂商逐项比对。
 */
/**
 * 把宿主传输凭证解析成本次调用的回显。没有凭证时：
 * - requireHostTransport=true → 直接拒（宿主已切到严格模式，正文自称不作数）；
 * - 否则返回 echo:null，交给上层走旧的「正文回显」分支（兼容旧调用点）。
 * 有凭证时凭证就是唯一事实来源；正文回显只用来发现矛盾。
 */
function resolveEchoFromTransport({ transport = null, bound, requireHostTransport = false } = {}) {
  if (transport === null || transport === undefined) {
    if (requireHostTransport) {
      return fail('UNKNOWN_VENDOR', '本次调用没有宿主传输凭证，写手正文自称的回显不能作为实际模型证据。', {
        reason: 'ECHO_TRANSPORT_MISSING',
        callId: bound.callId,
      });
    }
    return { ok: true, echo: null, transportFingerprint: null };
  }
  if (!isHostEchoTransport(transport)) {
    return fail('UNKNOWN_VENDOR', '回显凭证不是宿主构造的对象（缺私有标记），不能作为实际模型证据。', {
      reason: 'ECHO_TRANSPORT_UNTRUSTED',
      callId: bound.callId,
    });
  }
  for (const field of ['callId', 'sessionId', 'stageId', 'treeHash']) {
    if (transport[field] !== bound[field]) {
      return fail('ECHO_CONTEXT_MISMATCH', `回显凭证不属于本次调用（${field} 不符）。`, {
        reason: 'TRANSPORT_CALL_MISMATCH',
        field,
        expected: bound[field] ?? null,
        actual: transport[field] ?? null,
      });
    }
  }
  if (bound.toolId !== undefined && bound.toolId !== null
    && transport.toolId !== null && transport.toolId !== bound.toolId) {
    return fail('ECHO_CONTEXT_MISMATCH', '回显凭证里的工具与宿主调用记录不一致。', {
      reason: 'TOOL_MISMATCH', expectedToolId: bound.toolId ?? null, actualToolId: transport.toolId,
    });
  }
  return {
    ok: true,
    echo: {
      source: ECHO_SOURCE_ADAPTER,
      model: transport.model,
      toolId: transport.toolId,
      family: transport.family,
    },
    transportFingerprint: fingerprintOf([
      transport.callId,
      transport.sessionId,
      transport.stageId,
      transport.treeHash,
      transport.model,
      transport.toolId,
      transport.family,
      transport.adapterId,
      transport.nonce,
    ]),
  };
}

function verifyActualEcho({
  approval,
  registryEntries,
  call,
  response,
  receivedContributors = [],
  expect = null,
  transport = null,
  // R11-I4F ⑤：默认严格——正文自称的回显不许当证据。确需兼容旧调用点（还没有宿主传输
  // 元数据的接线）必须显式写 requireHostTransport:false，不能靠「不传就宽松」蒙过去。
  requireHostTransport = true,
} = {}) {
  const callCheck = normalizeCall(call);
  if (!callCheck.ok) return callCheck;
  const bound = callCheck.call;

  if (!isPlainRecord(approval)) {
    return fail('INVALID_HOST_EVIDENCE', '回显复验缺少已批准选角。', { missing: ['approval'] });
  }
  if (expect !== null && expect !== undefined) {
    if (!isPlainRecord(expect)) return fail('INVALID_HOST_EVIDENCE', 'expect 必须是对象。');
    if (expect.stageId !== undefined && expect.stageId !== bound.stageId) {
      return fail('ECHO_CONTEXT_MISMATCH', '调用阶段与本次复验作用域不一致。', {
        reason: 'STAGE_MISMATCH', expectedStageId: expect.stageId, actualStageId: bound.stageId,
      });
    }
    if (expect.treeHash !== undefined && expect.treeHash !== bound.treeHash) {
      return fail('ECHO_CONTEXT_MISMATCH', '调用树与本次复验作用域不一致。', {
        reason: 'TREE_MISMATCH', expectedTreeHash: expect.treeHash, actualTreeHash: bound.treeHash,
      });
    }
  }

  const claimedEcho = isPlainRecord(response) && Object.hasOwn(response, 'echo') && isPlainRecord(response.echo)
    ? response.echo
    : null;
  // 适配器旧形状（qoder-writer.js parseQoderWriterOutput）：actualModel 直接等于 requestedModel，
  // 这是请求回填，不是回显。
  const backfilled = Boolean(
    response && isPlainRecord(response) && Object.hasOwn(response, 'actualModel')
    && bound.requestedModel !== undefined
    && response.actualModel === bound.requestedModel
  );

  // R11-I4（I1R ③）：回显只认宿主传输凭证。response 是写手可影响的数据，正文里自称
  // source:'adapter-response' 的对象过去能直接过验；现在必须先有宿主凭证，凭证再与正文
  // 逐项对照，有矛盾一律拒（矛盾本身就说明其中一份在编）。
  const transportCheck = resolveEchoFromTransport({ transport, bound, requireHostTransport });
  if (!transportCheck.ok) return transportCheck;
  const echo = transportCheck.echo || claimedEcho;
  if (!echo) {
    if (backfilled) {
      return fail('UNKNOWN_VENDOR', '适配器只回填了请求模型，没有可信回显，不能证明实际模型。', { reason: 'ECHO_BACKFILLED' });
    }
    return fail('UNKNOWN_VENDOR', '适配器响应缺少可信回显（response.echo），不能证明实际模型。', { reason: 'ECHO_MISSING' });
  }
  const source = typeof echo.source === 'string' ? echo.source.trim() : '';
  if (source === 'request-backfill' || source === 'requested-model' || echo.fromRequest === true) {
    return fail('UNKNOWN_VENDOR', '适配器回显来自请求模型回填，不能作为实际模型证据。', { reason: 'ECHO_BACKFILLED' });
  }
  if (source !== ECHO_SOURCE_ADAPTER) {
    return fail('UNKNOWN_VENDOR', `适配器回显来源不可信：${source || 'missing'}。`, { reason: 'ECHO_UNTRUSTED_SOURCE' });
  }
  const model = typeof echo.model === 'string' ? echo.model.trim() : '';
  if (!model) {
    return fail('UNKNOWN_VENDOR', '适配器回显缺少实际模型。', { reason: 'ECHO_MODEL_MISSING' });
  }
  // 凭证与正文自称矛盾：两份证据不可能都对，一律拒（不挑一份信的）。
  if (transportCheck.echo && claimedEcho) {
    const claimedModel = typeof claimedEcho.model === 'string' ? claimedEcho.model.trim() : '';
    if (claimedModel && claimedModel !== model) {
      return fail('ECHO_CONTEXT_MISMATCH', `写手正文自称模型 ${claimedModel}，宿主凭证是 ${model}。`, {
        reason: 'TRANSPORT_CONFLICT',
        field: 'model',
        claimedModel,
        hostModel: model,
      });
    }
    const claimedToolId = typeof claimedEcho.toolId === 'string' && claimedEcho.toolId.trim() ? claimedEcho.toolId.trim() : null;
    if (claimedToolId && transportCheck.echo.toolId && claimedToolId !== transportCheck.echo.toolId) {
      return fail('ECHO_CONTEXT_MISMATCH', '写手正文自称的工具与宿主凭证不一致。', {
        reason: 'TRANSPORT_CONFLICT',
        field: 'toolId',
        claimedToolId,
        hostToolId: transportCheck.echo.toolId,
      });
    }
  }
  const toolId = typeof echo.toolId === 'string' && echo.toolId.trim() ? echo.toolId.trim() : null;
  if (toolId && bound.toolId !== undefined && bound.toolId !== toolId) {
    return fail('ECHO_CONTEXT_MISMATCH', '回显的工具与宿主调用记录不一致。', {
      reason: 'TOOL_MISMATCH', expectedToolId: bound.toolId ?? null, actualToolId: toolId,
    });
  }

  const reg = makeVendorRegistry(registryEntries);
  if (!reg.ok) return reg;
  const resolved = resolveVendor(reg, { vendor: model, modelFamily: echo.family });
  if (!resolved.ok) return resolved;
  if (typeof echo.family === 'string' && echo.family.trim()
    && echo.family.trim().toLowerCase() !== resolved.family) {
    return fail('VENDOR_FAMILY_MISMATCH', `回显自称家族 ${echo.family}，注册表解析实际是 ${resolved.family}。`, {
      reason: 'ECHO_FAMILY_CLAIM_MISMATCH', actualFamily: resolved.family, claimedFamily: echo.family,
    });
  }

  const selectionCheck = verifyVendorSelection({ selection: {
    writers: approval.writers,
    testers: approval.testers,
    reviewers: approval.reviewers,
    contributors: mergeContributors(approval.contributors, receivedContributors),
  }, registryEntries });
  if (!selectionCheck.ok) return selectionCheck;
  const group = ROLE_GROUP_BY_CALL[bound.role];
  const pool = selectionCheck.selection[group];
  const party = pool.find((entry) => entry.roleId === bound.roleId) || null;
  if (!party) {
    return fail('ROLE_NOT_APPROVED', `调用角色 ${bound.roleId} 不在已批准选角里。`, {
      roleId: bound.roleId, role: bound.role,
    });
  }
  if (bound.role === 'contributor' && party.contributesTo !== bound.contributesTo) {
    return fail('ECHO_CONTEXT_MISMATCH', '贡献者调用的贡献范围与批准的人选不一致。', {
      reason: 'CONTRIBUTOR_SCOPE_MISMATCH', roleId: bound.roleId,
      approvedScope: party.contributesTo ?? null, actualScope: bound.contributesTo,
    });
  }
  if (party.family !== resolved.family) {
    return fail(
      'VENDOR_FAMILY_MISMATCH',
      `实际模型 ${model} 属于 ${resolved.family}，批准给 ${bound.roleId} 的是 ${party.family}。`,
      { reason: 'FAMILY_CHANGED', roleId: bound.roleId, approvedFamily: party.family, actualFamily: resolved.family, actualModel: model }
    );
  }
  if (party.vendor !== resolved.vendor) {
    return fail(
      'VENDOR_FAMILY_MISMATCH',
      `实际模型 ${model} 解析到厂商 ${resolved.vendor}，批准的是 ${party.vendor}。`,
      { reason: 'VENDOR_CHANGED', roleId: bound.roleId, approvedVendor: party.vendor, actualVendor: resolved.vendor, actualModel: model }
    );
  }

  return {
    ok: true,
    callId: bound.callId,
    sessionId: bound.sessionId,
    stageId: bound.stageId,
    treeHash: bound.treeHash,
    role: bound.role,
    roleId: bound.roleId,
    echo: { source, model, toolId, family: resolved.family },
    vendor: resolved.vendor,
    family: resolved.family,
    echoFingerprint: fingerprintOf({
      callId: bound.callId, sessionId: bound.sessionId, stageId: bound.stageId,
      treeHash: bound.treeHash, roleId: bound.roleId, model, toolId,
    }),
  };
}

/**
 * 分片/批次复验：任一分片缺回显或家族不符，整批拒绝（带上失败分片下标）。
 */
function verifyActualEchoBatch({ calls = [], ...rest } = {}) {
  if (!Array.isArray(calls) || calls.length === 0) {
    return fail('ECHO_CALL_INVALID', '回显复验批次为空。', { reason: 'EMPTY_BATCH' });
  }
  const verified = [];
  for (let index = 0; index < calls.length; index += 1) {
    const item = calls[index];
    if (!isPlainRecord(item)) {
      return fail('ECHO_CALL_INVALID', `第 ${index} 个复验项不是对象。`, { index });
    }
    // R11-I4F ⑤：批量必须按每项读自己的凭证。过去 rest.transport 只认入口那一个，
    // 两张单验都能过的真凭证放进来反而报 ECHO_TRANSPORT_MISSING。
    const itemTransport = Object.hasOwn(item, 'transport') ? item.transport : rest.transport;
    const result = verifyActualEcho({ ...rest, call: item.call, response: item.response, transport: itemTransport });
    if (!result.ok) return { ...result, index, callId: item.call && item.call.callId ? item.call.callId : null };
    verified.push(result);
  }
  return { ok: true, verified, echoFingerprint: fingerprintOf(verified.map((item) => item.echoFingerprint)) };
}

// ── R11-I4：宿主可信提案证据的生产构造 ─────────────────────────────────
// R11-I4：宿主可信提案证据的**生产**构造器。
//
// 职责（I1 只做了「证据进来之后怎么验」，这里补「证据从哪来」）：
// ① 基线文件清单与逐文件 SHA-256 一律从绑定的真实项目目录现扫，不信任何来自渲染进程或写手的清单；
// ② 依赖图用 C1 的 buildDependencyGraph 在真实根目录上现建，入口取真实源文件；
// ③ 模块归属用真实的 Node 适配器（顶层目录 + 根级源码）判定，未归属路径如实标成不可验证；
// ④ 测试指纹只认项目 package.json 里的脚本，项目没登记测试就如实报「不可验证」而不是编一个；
// ⑤ 分级只调 classifyProjectPlan 用同一批证据现算，宿主不给任何「先放行再补证据」的口子。

const HOST_PROPOSAL_VERSION = 'r11-i4.1';
// R11-I4：宿主侧「证据从哪来」的构造器（原 project/role-host-proposal.js，按看板文件清单并回本模块）。
const HOST_PROPOSAL_MAX_FILES = 600;
const HOST_PROPOSAL_HOST_PROPOSAL_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.cache', 'dist', 'build', 'out',
  'coverage', '.next', '.nuxt', '.turbo', '.venv', 'vendor',
]);
const HOST_PROPOSAL_HOST_PROPOSAL_SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']);
const HOST_PROPOSAL_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.cache', 'dist', 'build', 'out',
  'coverage', '.next', '.nuxt', '.turbo', '.venv', 'vendor',
]);
const HOST_PROPOSAL_SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']);

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 真实目录扫描：只走普通文件，符号链接不跟（防止拿链接把项目外的文件塞进基线）。
function walkProjectFiles(root, { maxFiles = HOST_PROPOSAL_MAX_FILES } = {}) {
  const out = [];
  const stack = [''];
  let truncated = false;
  while (stack.length > 0) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (HOST_PROPOSAL_SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        stack.push(childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (out.length >= maxFiles) {
        truncated = true;
        continue;
      }
      out.push(childRel);
    }
  }
  out.sort();
  return { files: out, truncated };
}

function isSourceFile(relPath) {
  return HOST_PROPOSAL_SOURCE_EXTENSIONS.has(path.posix.extname(relPath).toLowerCase());
}

// 模块划分：顶层目录各自一个模块，根级源码归 mod:root。归属规则明确，未归属才算不可验证。
function buildModules(files) {
  const dirs = new Set();
  let hasRootSources = false;
  for (const rel of files) {
    if (!isSourceFile(rel)) continue;
    const idx = rel.indexOf('/');
    if (idx > 0) dirs.add(rel.slice(0, idx));
    else hasRootSources = true;
  }
  const modules = [...dirs].sort().map((dir) => ({ id: `mod:${dir}`, dir, kind: 'lib', entries: [] }));
  if (hasRootSources) modules.push({ id: 'mod:root', kind: 'lib', entries: [] });
  return modules;
}

function createHostAdapter(files) {
  const modules = buildModules(files);
  return rolePlan.createDefaultNodeAdapter({
    modules,
    supported: true,
    supportsFileListing: true,
    supportsEntryRecognition: true,
    supportsTestExecution: true,
    riskVerifiable: true,
    resolveModule: (relPath) => {
      const idx = relPath.indexOf('/');
      if (idx <= 0) return { id: 'mod:root', kind: 'lib', isNewPrivateSubdir: false };
      const top = relPath.slice(0, idx);
      return { id: `mod:${top}`, kind: 'lib', isNewPrivateSubdir: false };
    },
  });
}

// 测试指纹：只认项目自己的 package.json scripts。没有就是没有，绝不替项目编一个命令。
function readTestFingerprint(root) {
  const pkgPath = path.join(root, 'package.json');
  let raw;
  try {
    raw = fs.readFileSync(pkgPath, 'utf8');
  } catch {
    return { supportedCommand: false, command: '', fingerprint: null, source: 'package.json', reason: 'PACKAGE_JSON_MISSING' };
  }
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch {
    return { supportedCommand: false, command: '', fingerprint: null, source: 'package.json', reason: 'PACKAGE_JSON_UNPARSABLE' };
  }
  const scripts = isPlainRecord(pkg && pkg.scripts) ? pkg.scripts : {};
  const command = typeof scripts.test === 'string' ? scripts.test.trim() : '';
  if (!command) {
    return { supportedCommand: false, command: '', fingerprint: null, source: 'package.json', reason: 'TEST_SCRIPT_MISSING' };
  }
  return {
    supportedCommand: true,
    command,
    fingerprint: `sha256-${sha256Bytes(Buffer.from(`package.json#scripts.test\n${command}`, 'utf8'))}`,
    source: 'package.json',
  };
}

/**
 * 从绑定的真实目录现扫出一份可信提案证据。
 * 返回 {ok:true, evidence, classification, files} 或 {ok:false, code, detail}。
 */
/**
 * R11-I4F ①：把「真实基线内容」单独抽出来。宿主缓存键必须建立在**当下读到的内容**上，
 * 否则出卡后改一个字节，批准时读到的还是缓存里那份旧证据（I4R 实证的放行缺口）。
 * 返回 {ok:true, files:[{path,sha256}], truncated, treeHash} 或 {ok:false, code, detail}。
 */
function readBaselineFiles(root) {
  if (typeof root !== 'string' || !root) {
    return { ok: false, code: 'INVALID_BINDING', detail: '当前没有可用的项目绑定目录，拒绝生成提案证据。' };
  }
  const walked = walkProjectFiles(root);
  const files = [];
  for (const rel of walked.files) {
    try {
      files.push({ path: rel, sha256: sha256Bytes(fs.readFileSync(path.join(root, rel))) });
    } catch {
      return { ok: false, code: 'BASELINE_UNREADABLE', detail: `基线文件读取失败：${rel}` };
    }
  }
  return {
    ok: true,
    files,
    truncated: walked.truncated,
    treeHash: fingerprintOf(files.map((file) => [file.path, file.sha256])),
  };
}

/**
 * R11-I4F ②：宿主真采「选角 + 逐成员实装证据」。
 * 只用宿主自己看得到的东西：准入注册表（已验收的适配器）+ 已安装适配器 + 真实适配器目录
 * + 房间成员的模型描述符。渲染进程、写手、提案正文都影响不到这里。
 * 采不全（缺注册表/缺三种家族/没有可用工具）就返回 ok:false 的**证据缺失**，
 * 让控制器在批准侧按 SELECTION_ADAPTER_UNBOUND 拒，而不是编一份空证据糊过去。
 */
// R11-I5A ⑦：通道工具与目录条目可能是同一件工具——合并成一条（能力取并集），
// 不要造出两条同 ID 的目录证据让批准侧复验判「重复登记」。
function mergeChannelCatalogs(catalogs, channels) {
  const base = Array.isArray(catalogs) ? catalogs.map((entry) => ({ ...entry })) : [];
  for (const channel of Array.isArray(channels) ? channels : []) {
    const hit = base.find((entry) => entry && entry.toolId === channel.toolId);
    if (!hit) {
      base.push({ ...channel });
      continue;
    }
    hit.capabilities = [...new Set([...(hit.capabilities || []), ...(channel.capabilities || [])])].sort();
    if (hit.vendorUncertain === true) hit.vendorUncertain = true;
  }
  return base;
}

function buildRoleVendorEvidence({ registry, installedAdapters, requiredAdapters = [], catalogs = [], descriptors = [] } = {}) {
  const catalog = normalizeCatalogEntries(catalogs);
  if (!catalog.ok) return catalog;
  const admittedToolIds = isPlainRecord(installedAdapters) ? Object.keys(installedAdapters) : [];
  const usable = catalog.entries.filter((entry) => admittedToolIds.includes(entry.toolId));
  if (usable.length === 0) {
    return fail('SELECTION_ADAPTER_UNBOUND', '宿主没有可用的已安装适配器目录，无法采选角与实装证据。', {
      reason: 'SELECTION_ADAPTER_CATALOG_EMPTY',
      admittedToolIds,
    });
  }
  // R11-I4G ②：按**角色能力**选人，不按位置填。
  // 目录里写手条目带 projectWrite、复核条目带 review（workers/index.js:637–662）；
  // 以前这里只按家族排序取前三，结果会把 cli-reviewer:kiro 当写手发出去，派下去一定跑不动。
  const byTool = (left, right) => (left.family === right.family
    ? left.toolId.localeCompare(right.toolId)
    : left.family.localeCompare(right.family));
  const sorted = [...usable].sort(byTool);
  const canWrite = (entry) => entry.capabilities.includes('projectWrite');
  const canReview = (entry) => entry.capabilities.includes('review');
  // R11-I4H ①：未核实厂商（uncertain / unknown / vendorUncertain）不进任何候选池。
  // 以前这里只看能力表和家族字符串，Copilot（family uncertain）就能被摆上复核位并拿到认领。
  const verifiedOnly = sorted.filter(isVerifiedVendorEntry);
  const writable = verifiedOnly.filter(canWrite);
  const reviewable = verifiedOnly.filter(canReview);
  const refusedVendors = sorted.filter((entry) => !isVerifiedVendorEntry(entry))
    .map((entry) => ({
      toolId: entry.toolId,
      family: entry.family,
      reason: entry.echoBackfill === true ? 'ECHO_BACKFILL_ONLY' : 'VENDOR_UNVERIFIED',
      ...(entry.vendorPolicy ? { vendorPolicy: entry.vendorPolicy } : {}),
    }));
  if (writable.length === 0) {
    return fail('SELECTION_ROLE_CAPABILITY_MISSING', '宿主没有任何具备写能力的已装工具，拒绝出卡：这样的选角派下去写手一定跑不动。', {
      reason: 'WRITER_TOOL_NOT_WRITABLE',
      role: 'writers',
      admittedToolIds,
      refusedVendors,
      catalog: sorted.map((entry) => ({ toolId: entry.toolId, family: entry.family, capabilities: entry.capabilities })),
    });
  }
  if (reviewable.length === 0) {
    return fail('SELECTION_ROLE_CAPABILITY_MISSING', '宿主没有任何具备复核能力的、厂商已核实的已装工具，拒绝出卡。', {
      reason: 'REVIEW_TOOL_NOT_AVAILABLE',
      role: 'reviewers',
      admittedToolIds,
      refusedVendors,
      catalog: sorted.map((entry) => ({ toolId: entry.toolId, family: entry.family, capabilities: entry.capabilities })),
    });
  }

  // R11-I4H ②：测试位必须有盲测通道。通道来自准入登记里带 tester_text_channel 的适配器；
  // 声明了要求却一件都没装 → 直接拒出卡（TESTER_CHANNEL_MISSING）。
  const admittedEntries = isPlainRecord(installedAdapters) ? Object.entries(installedAdapters) : [];
  const channelCandidates = admittedEntries
    .filter(([, meta]) => isPlainRecord(meta)
      && Array.isArray(meta.capabilities)
      && meta.capabilities.includes(TESTER_CHANNEL_CAPABILITY))
    .map(([toolId, meta]) => {
      // R11-I5A4（P2-5）：测试通道模型解析顺序：已装记录 → 目录条目 → 已注册运行时适配器元数据。
      // 严禁用 toolId 顶替缺失模型绕过 vendorKnown:false——未声明模型一律按 vendorUncertain:true 拒入池。
      const catalogEntry = catalog.entries.find((entry) => entry && entry.toolId === toolId) || null;
      const runtimeAdapter = runtimeRoleSplitAdapter(toolId);
      const declaredModel = (typeof meta.model === 'string' && meta.model.trim())
        ? meta.model.trim()
        : (catalogEntry && typeof catalogEntry.model === 'string' && catalogEntry.model.trim())
          ? catalogEntry.model.trim()
          : (runtimeAdapter && typeof runtimeAdapter.model === 'string' && runtimeAdapter.model.trim())
            ? runtimeAdapter.model.trim()
            : '';
      const rawFamily = (typeof meta.family === 'string' && meta.family.trim())
        ? meta.family.trim()
        : (catalogEntry && typeof catalogEntry.family === 'string' && catalogEntry.family.trim())
          ? catalogEntry.family.trim()
          : (runtimeAdapter && typeof runtimeAdapter.family === 'string' && runtimeAdapter.family.trim())
            ? runtimeAdapter.family.trim()
            : 'host';
      const family = rawFamily.toLowerCase();
      const policy = declaredModel
        ? modelVendorPolicy(declaredModel)
        : { vendor: null, vendorKnown: false, isAuto: false };
      const vendorUncertain = meta.vendorUncertain === true
        || Boolean(catalogEntry && catalogEntry.vendorUncertain === true)
        || declaredModel === ''
        || policy.vendorKnown === false
        || policy.isAuto === true
        || UNVERIFIED_VENDOR_FAMILIES.has(family);
      const echoBackfill = HOST_REQUEST_BACKFILL_TOOLS.has(toolId)
        || meta.echoBackfill === true
        || Boolean(catalogEntry && catalogEntry.echoBackfill === true)
        || Boolean(runtimeAdapter && runtimeAdapter.echoBackfill === true);
      return {
        toolId,
        kind: 'tester',
        model: declaredModel || toolId,
        modelMissing: declaredModel === '',
        family,
        vendorUncertain,
        echoBackfill,
        vendorPolicy: {
          vendor: policy.vendor || null,
          vendorKnown: policy.vendorKnown !== false,
          isAuto: policy.isAuto === true,
        },
        capabilities: [TESTER_CHANNEL_CAPABILITY],
      };
    });
  // R11-I5A4（P2-1 / P2-5）：测试通道同样必须过 echoBackfill 与已核实模型检查。
  const testerChannels = channelCandidates.filter((entry) => entry.vendorUncertain !== true && entry.echoBackfill !== true);
  const refusedChannels = channelCandidates
    .filter((entry) => entry.vendorUncertain === true || entry.echoBackfill === true)
    .map((entry) => ({
      toolId: entry.toolId,
      family: entry.family,
      reason: entry.echoBackfill === true
        ? 'ECHO_BACKFILL_ONLY'
        : (entry.modelMissing ? 'TESTER_MODEL_MISSING' : 'VENDOR_UNVERIFIED'),
    }));
  // R11-I5A ⑥：测试位**无条件**必须是登记了 tester_text_channel 的工具——不再「声明才强制」，
  // 也不再从复核池回退。一件通道都没有就不出卡。
  if (testerChannels.length === 0) {
    return fail(
      'SELECTION_ROLE_CAPABILITY_MISSING',
      '没有任何已装适配器登记 tester_text_channel（或登记的通道工具厂商未核实），测试位无私有盲测通道，拒绝出卡。',
      {
        reason: 'TESTER_CHANNEL_MISSING',
        role: 'testers',
        testerChannelMissing: true,
        admittedToolIds,
        requiredAdapters,
        refusedChannels,
      }
    );
  }

  // R11-I4H ③：不再固定 writable[0]。枚举「写手 × 测试 × 复核」三方异厂、互不重复工具的组合，
  // 取排序后的第一个可行解——固定首个写手时，可写 A/B + 可复核 A/C 会误报凑不齐。
  const testerPool = testerChannels;
  let combo = null;
  for (const writerPick of writable) {
    for (const testerPick of testerPool) {
      for (const reviewerPick of reviewable) {
        const tools = new Set([writerPick.toolId, testerPick.toolId, reviewerPick.toolId]);
        const families = new Set([writerPick.family, testerPick.family, reviewerPick.family]);
        if (tools.size < 3 || families.size < 3) continue;
        combo = { writerPick, testerPick, reviewerPick };
        break;
      }
      if (combo) break;
    }
    if (combo) break;
  }
  if (!combo) {
    const families = [...new Set(verifiedOnly.map((entry) => entry.family))].sort();
    return fail('SELECTION_ADAPTER_UNBOUND', `已核实的工具只覆盖 ${families.length} 个家族，凑不齐写手/测试员/复核员的异厂要求。`, {
      reason: 'SELECTION_ADAPTER_FAMILIES_INSUFFICIENT',
      families,
      refusedVendors,
      roleCapabilities: {
        writers: writable.map((e) => e.toolId),
        testers: testerPool.map((e) => e.toolId),
        reviewers: reviewable.map((e) => e.toolId),
      },
    });
  }
  const { writerPick, testerPick, reviewerPick } = combo;
  const picks = [writerPick, testerPick, reviewerPick];
  const registryEntries = picks.map((entry) => ({ id: entry.family, family: entry.family, aliases: [entry.model] }));
  const member = (roleId, entry, contributesTo = null) => {
    const party = { roleId, vendor: entry.model, family: entry.family, toolId: entry.toolId, model: entry.model };
    if (contributesTo) party.contributesTo = contributesTo;
    return party;
  };
  const selection = {
    writers: [member('role-writer-1', picks[0])],
    testers: [member('role-tester-1', picks[1])],
    reviewers: [member('role-reviewer-1', picks[2])],
    contributors: [],
  };
  const modelSelection = {
    writers: [member('role-writer-1', picks[0])],
    testers: [member('role-tester-1', picks[1])],
    reviewers: [member('role-reviewer-1', picks[2])],
    contributors: [],
  };
  return {
    ok: true,
    vendorSelection: { selection, registryEntries },
    // 复验时目录里必须能查到测试通道条目，否则 verifyAdapterEvidence 会把测试员判成未安装。
    adapterEvidence: {
      registry,
      installedAdapters,
      requiredAdapters,
      catalogs: mergeChannelCatalogs(catalogs, testerChannels),
      modelSelection,
    },
    testerChannels: testerChannels.map((entry) => entry.toolId),
    testerChannelMissing: testerChannels.length === 0,
    refusedVendors,
    toolIds: picks.map((entry) => entry.toolId),
    families: [...new Set(picks.map((entry) => entry.family))].sort(),
    roleCapabilities: {
      writers: writable.map((entry) => entry.toolId),
      reviewers: reviewable.map((entry) => entry.toolId),
    },
    descriptorCount: Array.isArray(descriptors) ? descriptors.length : 0,
  };
}

function buildHostProposalEvidence({ binding, tasks, goal = '', acceptanceItems = [], aliases = {}, baseline = null } = {}) {
  const root = binding && typeof binding.realPath === 'string' ? binding.realPath : '';
  if (!root) return { ok: false, code: 'INVALID_BINDING', detail: '当前没有可用的项目绑定目录，拒绝生成提案证据。' };
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { ok: false, code: 'INVALID_BINDING', detail: `项目目录不可读：${root}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, code: 'INVALID_BINDING', detail: `项目根不是目录：${root}` };
  }

  // 调用方（run.js 的缓存键）可能已经读过同一批内容，直接复用，避免同一秒内读两遍。
  const read = baseline && baseline.ok === true && Array.isArray(baseline.files) ? baseline : readBaselineFiles(root);
  if (!read.ok) return read;
  const { files: baselineFiles, truncated } = read;

  const sources = baselineFiles.map((f) => f.path).filter(isSourceFile);
  const graph = roleDeps.buildDependencyGraph({ root, entries: sources });
  const adapter = createHostAdapter(baselineFiles.map((f) => f.path));
  const testFingerprint = readTestFingerprint(root);

  const evidence = {
    baselineFiles,
    dependencyGraph: graph,
    adapter,
    testFingerprint,
    acceptanceItems: Array.isArray(acceptanceItems) ? acceptanceItems : [],
    aliases: isPlainRecord(aliases) ? aliases : {},
  };

  const classification = rolePlan.classifyProjectPlan({
    draft: { tasks: Array.isArray(tasks) ? tasks : [], acceptanceItems: evidence.acceptanceItems },
    baselineFiles: evidence.baselineFiles,
    dependencyGraph: graph,
    adapter,
    testFingerprint,
    aliases: evidence.aliases,
  });

  return {
    ok: true,
    version: HOST_PROPOSAL_VERSION,
    root,
    goal: typeof goal === 'string' ? goal : '',
    baselineCount: baselineFiles.length,
    baselineTruncated: truncated,
    sourceCount: sources.length,
    evidence,
    classification,
  };
}

module.exports = {
  HOST_PROPOSAL_VERSION,
  buildHostProposalEvidence,
  readBaselineFiles,
  buildRoleVendorEvidence,
  readTestFingerprint,
  walkProjectFiles,
  buildModules,
  createHostAdapter,
  ROLE_HOST_EVIDENCE_VERSION,
  FORBIDDEN_PROPOSAL_FIELDS,
  FORBIDDEN_TASK_FIELDS,
  findForbiddenTaskField,
  ECHO_SOURCE_ADAPTER,
  HOST_TRANSPORT_FIELDS,
  HOST_TRANSPORT_TOKEN,
  fingerprintOf,
  readOptionalToolId,
  bindSelectionToAdapterEvidence,
  createHostEchoTransport,
  createHostTransportRegistry,
  isHostEchoTransport,
  resolveEchoFromTransport,
  summarizeClassification,
  fingerprintProposalEvidence,
  buildTrustedProposal,
  normalizeTrustedClassification,
  verifyVendorSelection,
  verifyAdapterEvidence,
  verifyActualEcho,
  verifyActualEchoBatch,
};
