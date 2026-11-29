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
const { classifyProjectPlan } = require('./role-plan');
const {
  makeVendorRegistry,
  resolveVendor,
  selectRoleVendors,
} = require('./role-tests');
const { verifySelectedAdapters } = require('./role-admission');

const ROLE_HOST_EVIDENCE_VERSION = 'r11-i1.2';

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
    if (depth > maxDepth) return null;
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
  const frozen = {
    writers: picked.selection.writers.map((p) => ({ ...p })),
    testers: picked.selection.testers.map((p) => ({ ...p })),
    reviewers: picked.selection.reviewers.map((p) => ({ ...p })),
    contributors: picked.selection.contributors.map((p) => ({ ...p })),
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
    if (seen.has(toolId)) return fail('INVALID_ADAPTER_EVIDENCE', `适配器目录重复登记：${toolId}`, { toolId });
    seen.add(toolId);
    out.push({
      toolId,
      kind: typeof raw.kind === 'string' ? raw.kind : null,
      model,
      family,
      capabilities: Array.isArray(raw.capabilities)
        ? [...new Set(raw.capabilities.filter((cap) => typeof cap === 'string'))].sort()
        : [],
    });
  }
  return { ok: true, entries: out.sort((a, b) => a.toolId.localeCompare(b.toolId)) };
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
        const toolId = typeof party.toolId === 'string' ? party.toolId.trim() : '';
        const model = typeof party.model === 'string' ? party.model.trim() : '';
        const entry = (toolId && byToolId.get(toolId)) || (model && byModel.get(model)) || null;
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
function verifyActualEcho({
  approval,
  registryEntries,
  call,
  response,
  receivedContributors = [],
  expect = null,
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

  const echo = isPlainRecord(response) && Object.hasOwn(response, 'echo') && isPlainRecord(response.echo)
    ? response.echo
    : null;
  // 适配器旧形状（qoder-writer.js parseQoderWriterOutput）：actualModel 直接等于 requestedModel，
  // 这是请求回填，不是回显。
  const backfilled = Boolean(
    response && isPlainRecord(response) && Object.hasOwn(response, 'actualModel')
    && bound.requestedModel !== undefined
    && response.actualModel === bound.requestedModel
  );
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
    const result = verifyActualEcho({ ...rest, call: item.call, response: item.response });
    if (!result.ok) return { ...result, index, callId: item.call && item.call.callId ? item.call.callId : null };
    verified.push(result);
  }
  return { ok: true, verified, echoFingerprint: fingerprintOf(verified.map((item) => item.echoFingerprint)) };
}

module.exports = {
  ROLE_HOST_EVIDENCE_VERSION,
  FORBIDDEN_PROPOSAL_FIELDS,
  FORBIDDEN_TASK_FIELDS,
  findForbiddenTaskField,
  ECHO_SOURCE_ADAPTER,
  fingerprintOf,
  summarizeClassification,
  fingerprintProposalEvidence,
  buildTrustedProposal,
  normalizeTrustedClassification,
  verifyVendorSelection,
  verifyAdapterEvidence,
  verifyActualEcho,
  verifyActualEchoBatch,
};
