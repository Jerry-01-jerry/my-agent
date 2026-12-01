'use strict';
// R11-G2 按项目分工宿主运行编排器（连接 A/B/C1/C2/D/E/F 与 R10 预算/模式/双窗）。
//
// 职责：
// ① 准入闸门：派工、重启恢复、适配器变更前重验 roleSplitEnabled 与适配器注册表（缺失/失配一律拒派）；
// ② IPC 安全：拒绝任何渲染进程传入的预算、授权、回执、准入或 actor 字段；
// ③ 模式与确认卡：auto/group 允许，independent 禁止；无有效确认卡或代次/模式/群不匹配零执行；
// ④ 双层写防线：全部写手冻结复算（recomputeCandidateScope），仅经准入的 file-tool 写手获得写前租约拦截；
// ⑤ C1 并行波次与冻结后新边冲突检测：最多 2 个模块写手并发共用同一张卡的双预算账本；检出新边即废弃并行差异、
//    按确定序串行重做；若需要扩权（路径/契约/接口/次数），重做前先取差额卡批准；
// ⑥ 盲测隔离与 E 归因恢复：测试员只收接口包、空工具集、私有会话，必需验收调用从预算保留且不可借用；
//    将 D 的 externalTestOwnership 接入 E 的 createRecoveryStore({ storePath, now })（严格只传白名单键）；
// ⑦ 发布闸门与单飞发布：显式传 expectedSteps 给 evaluateTestEvidence；无合并回执零发布；
//    一个绑定一份 journal 一把锁；PUBLISH_LOCKED / BINDING_LOCKED / LEGACY_LOCK_NEEDS_MIGRATION /
//    JOURNAL_VERSION_UNSUPPORTED 一律原样交老板处理、绝不自动重试；重启按 FFR P2-2 探活并先续撤再发布。

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  ADAPTER_CAPABILITIES,
  createAdmissionGate,
} = require('./role-admission');
const {
  buildTrustedProposal,
  fingerprintProposalEvidence,
  normalizeTrustedClassification,
  findForbiddenTaskField,
  verifyVendorSelection,
  verifyAdapterEvidence,
  bindSelectionToAdapterEvidence,
} = require('./role-host-evidence');
const { detectConflict, compareContracts, compareExternalDependencies } = require('./role-dependencies');
const {
  recomputeCandidateScope,
  createWriteAuthorizer,
} = require('./role-scope');
const {
  buildInterfacePack,
  createTestRequest,
  createSubmission,
  attributeTestArtifact,
  reverifyAtFreeze,
} = require('./role-tests');
const {
  verifyHostResolution,
  planScratch,
  validateProposal,
  materializeScratch,
} = require('../workers/role-test-adapter');
const { createRecoveryStore } = require('./role-recovery');
const {
  INTEGRATION_VERSION,
  JOURNAL_FORMAT_VERSION,
  PUBLISH_WAIT_MS,
  BINDING_KEY,
  BLOCKER,
  createPublishCoordinator,
  evaluateReleaseGate,
  resumeInterruptedPublish,
  scanBindingState,
  PUBLISH_PHASES,
} = require('./role-integration');
const snapshot = require('./snapshot');
const { parseTestCommand, evaluateTestEvidence } = require('./test-runner');
const { createFileToolHandler } = require('../workers/file-server');
const {
  openBudgetLedger,
  buildRoleSplitCardBudget,
  computeRoleSplitAcceptanceReserve,
} = require('./leader-budget');
const { isRoleSplitAllowedInMode, revisePendingPlan } = require('./member-dispatch');

const MAX_CONCURRENT_MODULE_WRITERS = 2;

// 分工卡的必需验收口径（宿主常量，渲染进程无权改写）：
// 每张卡至少 1 次盲测 + 1 次异厂最终复核；架构审查按需由宿主侧另加。
const ROLE_SPLIT_REQUIRED_TESTER_CALLS = 1;
const ROLE_SPLIT_REQUIRED_FINAL_REVIEW_CALLS = 1;
const ROLE_SPLIT_DRAFTING_CALLS_PER_TASK = 2;
const ROLE_SPLIT_DRAFTING_CALLS_BASE = 1;
const ROLE_SPLIT_RETRY_CALLS_MIN = 2;

/**
 * R11-GF P1-1：IPC 载荷从「字段名黑名单」改成「按操作白名单」。
 * 黑名单天生挡不住同义字段（testerCalls / estimatedCalls / hostMaxCalls / requiredAdapters
 * 全是同一件事的不同名字），所以只认白名单，其余一律 FORBIDDEN_PAYLOAD_FIELD。
 * envelope 字段（scope / requestId / ...）由 IPC 层注入的成员校验上下文使用，不参与业务决策。
 */
const ROLE_SPLIT_IPC_ENVELOPE_FIELDS = Object.freeze(['scope', 'requestId', 'sessionId', 'selectionRevision']);

const ROLE_SPLIT_IPC_OPERATION_FIELDS = Object.freeze({
  // R11-I1：提案只收任务意图。分级证据、选角、适配器清单全部由宿主侧证据源提供，
  // 渲染端传 tier / classificationInput / vendorSelectionInput 一律 FORBIDDEN_PAYLOAD_FIELD。
  propose: Object.freeze(['goal', 'tasks']),
  // R11-GF2 P1：批准必须回传卡面展示的调用上限（宿主比对不一致即 BUDGET_MISMATCH），
  // 这不是「让渲染进程定预算」，而是让卡面数字与批准动作绑定，改一个字就批不了。
  approvePlan: Object.freeze(['planId', 'revision', 'expectedModeRevision', 'maxCalls']),
  approveDelta: Object.freeze(['deltaId', 'revision']),
  approveMerge: Object.freeze(['mergeCardId', 'mergeCardVersion', 'approvedSensitiveOps']),
  unlockPublish: Object.freeze(['reason']),
  recover: Object.freeze([]),
});

const ROLE_SPLIT_IPC_ALLOWED_FIELDS = Object.freeze([
  ...new Set([
    ...ROLE_SPLIT_IPC_ENVELOPE_FIELDS,
    ...Object.values(ROLE_SPLIT_IPC_OPERATION_FIELDS).flat(),
  ]),
].sort());

// 保留旧导出名，语义已反转为「曾经的黑名单」仅为兼容读取方；放行判断一律走白名单。
const FORBIDDEN_ROLE_SPLIT_IPC_FIELDS = Object.freeze([
  'budget',
  'maxCalls',
  'maxSpend',
  'paidGrants',
  'acceptanceReserve',
  'draftingAuth',
  'approvedDraftingCard',
  'draftingLedger',
  'draftingReceipt',
  'actor',
  'ownerWho',
  'discussionMaxCalls',
  'roleSplitEnabled',
  'admissionRecord',
  'adapterRegistry',
  'mergeReceipt',
  'consumptionReceipts',
]);

const NON_RETRYABLE_LOCK_CODES = new Set([
  'PUBLISH_LOCKED',
  BLOCKER.BINDING_LOCKED,
  'RESUME_REQUIRED',
  BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION,
  BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
  BLOCKER.EXTERNAL_EDIT_CONFLICT,
]);

function isPlainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function fail(code, detail, extra = {}) {
  return { ok: false, code, error: code, detail, ...extra };
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex');
}

function roleSplitAllowedIpcFields(operation) {
  const opFields = operation && Object.hasOwn(ROLE_SPLIT_IPC_OPERATION_FIELDS, operation)
    ? ROLE_SPLIT_IPC_OPERATION_FIELDS[operation]
    : null;
  if (!opFields) return new Set(ROLE_SPLIT_IPC_ALLOWED_FIELDS);
  return new Set([...ROLE_SPLIT_IPC_ENVELOPE_FIELDS, ...opFields]);
}

/**
 * 白名单校验：payload 的每个键都必须属于「该操作的业务字段 ∪ envelope 字段」，否则整张请求作废。
 * 预算、验收预留、准入清单、任务派工口径一律由宿主推导，不接受渲染进程提交。
 */
function validateRoleSplitIpcPayload(payload, operation = null) {
  if (!isPlainRecord(payload)) {
    return fail('INVALID_INPUT', '请求参数必须是对象。');
  }
  const allowed = roleSplitAllowedIpcFields(operation);
  for (const field of Object.keys(payload)) {
    if (allowed.has(field)) continue;
    return fail(
      'FORBIDDEN_PAYLOAD_FIELD',
      `禁止经 IPC 提交宿主托管字段：${field}`,
      { field }
    );
  }
  return { ok: true };
}

function bindingSlug(binding) {
  if (binding && typeof binding.folderId === 'string' && binding.folderId.trim()) {
    return binding.folderId.trim().replace(/[^A-Za-z0-9._-]/g, '_');
  }
  const identity = (binding && (binding.realPath || binding.spaceId)) || 'default';
  return `b-${sha256Text(identity).slice(0, 16)}`;
}

// 一个绑定一份 journal 一把锁：不同项目绑定绝不共用 publish.jsonl 或 publish.lock。
function bindingPublishPaths({ dataDir, binding } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('bindingPublishPaths 需要 dataDir 字符串。');
  }
  const slug = bindingSlug(binding);
  const dir = path.join(dataDir, 'role-split-publish', slug);
  return {
    dir,
    journalPath: path.join(dir, 'journal.jsonl'),
    lockPath: path.join(dir, 'publish.lock'),
  };
}

function createBindingPublishCoordinator({
  dataDir,
  binding,
  now = Date.now,
  sleep,
  waitMs = PUBLISH_WAIT_MS,
  waitIntervalMs = 25,
} = {}) {
  const paths = bindingPublishPaths({ dataDir, binding });
  fs.mkdirSync(paths.dir, { recursive: true });
  const coordinator = createPublishCoordinator({
    journalPath: paths.journalPath,
    lockPath: paths.lockPath,
    now,
    ...(typeof sleep === 'function' ? { sleep } : {}),
    waitMs,
    waitIntervalMs,
  });
  return { ...paths, coordinator };
}

// 启动时刻探针统一走 role-proc-time：强制 TZ=UTC + LC_ALL=C + 严格形状校验，形状不认识返回 null。
const {
  PROC_START_TIME_ZONE,
  normalizeRecordedStartTime,
  parseProcStartTime,
  readProcessStartTime,
} = require('./role-proc-time');

// 探活 + pid 复用校验：只有在确定进程已死或 pid 已被其他进程复用时才返回 dead；不确定一律返回 uncertain。
function defaultProbeLockOwner(lockInfo) {
  const pid = lockInfo && lockInfo.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: 'uncertain', reason: 'INVALID_LOCK_PID' };
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      return {
        status: 'dead',
        evidence: { pid, code: 'ESRCH', lockAt: lockInfo.at ?? null },
      };
    }
    return {
      status: 'uncertain',
      reason: (err && err.code) || 'KILL_PROBE_FAILED',
    };
  }
  // 进程号还在：只有「记录的启动时刻」与「OS 现读的启动时刻」都是带同一时区标记的可比记录、
  // 且明确不同，才可断定原进程已退出、PID 被复用。
  // R11-GF2 P2-1：没有时区标记的旧锁（裸数字 / 旧文本）无法判定它是 UTC 还是本地时区，
  // 一旦猜错就会把活锁判死 —— 一律 uncertain 保留锁。
  const recordedRaw = lockInfo.procStartTime;
  if (recordedRaw !== undefined && recordedRaw !== null) {
    const recorded = normalizeRecordedStartTime(recordedRaw);
    if (recorded === null) {
      return { status: 'uncertain', reason: 'RECORDED_START_TIME_UNZONED', pid };
    }
    const currentStart = readProcessStartTime(pid);
    if (!currentStart || !Number.isSafeInteger(currentStart.epochMs)) {
      return { status: 'uncertain', reason: 'PROC_START_TIME_UNVERIFIABLE', pid };
    }
    if (currentStart.zone !== PROC_START_TIME_ZONE) {
      return { status: 'uncertain', reason: 'PROC_START_TIME_ZONE_UNKNOWN', pid };
    }
    if (currentStart.epochMs !== recorded) {
      return {
        status: 'dead',
        evidence: {
          pid,
          reason: 'PID_REUSED',
          zone: PROC_START_TIME_ZONE,
          recordedStartTime: recorded,
          currentStartTime: currentStart.epochMs,
          lockAt: lockInfo.at ?? null,
        },
      };
    }
    return { status: 'alive', pid, zone: PROC_START_TIME_ZONE };
  }
  return { status: 'uncertain', reason: 'PID_ALIVE_OR_REUSE_UNVERIFIED', pid };
}

function appendLockReclaimedRecord(journal, { lockInfo, evidence, now = Date.now }) {
  const all = journal.records();
  const prevBinding = all.filter((r) => r && r.key === BINDING_KEY);
  const lastRev = prevBinding.length > 0 ? Number(prevBinding[prevBinding.length - 1].revision || 0) : -1;
  const full = {
    version: INTEGRATION_VERSION,
    journalFormatVersion: JOURNAL_FORMAT_VERSION,
    revision: lastRev + 1,
    updatedAt: now(),
    key: BINDING_KEY,
    scope: 'binding',
    phase: 'lock_reclaimed',
    reclaimedPid: lockInfo.pid,
    lockAt: lockInfo.at ?? null,
    reclaimedAt: now(),
    evidence: evidence || null,
  };
  fs.mkdirSync(path.dirname(journal.path), { recursive: true });
  const fd = fs.openSync(journal.path, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(full)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return full;
}

/**
 * 重启后死进程遗留锁回收（FFR P2-2 / docs/handoff-r11-fg.md）：
 * 1) 先查 journal 版本（缺/未知版本不碰锁与日志，直接 JOURNAL_VERSION_UNSUPPORTED）；
 * 2) 锁文件存在时探活+pid 复用校验；不确定或仍活着 → 保持 RESUME_REQUIRED 不清锁；
 * 3) 确认死进程 → 删锁 + 写 lock_reclaimed 可审计记录 + 先调 resumeInterruptedPublish 对账续撤，
 *    绝不「清锁即重发」；
 * 4) 绑定仍锁定（原有锁或续撤检测到外部编辑冲突）→ 返回 BINDING_LOCKED 交老板解锁。
 */
function recoverStalePublishLock({
  binding,
  coordinator,
  lockPath,
  baselineSnapshot = null,
  probeLockOwner = defaultProbeLockOwner,
  now = Date.now,
} = {}) {
  if (!coordinator || !coordinator.journal || typeof lockPath !== 'string' || !lockPath.trim()) {
    return fail('INVALID_ARGUMENT', 'recoverStalePublishLock 需要 coordinator 与 lockPath。');
  }
  const journal = coordinator.journal;
  const initial = scanBindingState(journal);
  if (initial.unsupportedVersion) {
    return fail(
      BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
      '发布日志格式版本缺失或不受支持，恢复阶段不自动迁移或删除，交老板处理。'
    );
  }

  let reclaimed = false;
  let lockReclaimedRecord = null;
  if (fs.existsSync(lockPath)) {
    let lockInfo = null;
    try {
      lockInfo = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (_) {
      return fail('RESUME_REQUIRED', '发布锁文件损坏或不可解析，保持 RESUME_REQUIRED 交老板处理。');
    }
    const probe = probeLockOwner(lockInfo);
    if (!probe || probe.status !== 'dead') {
      return fail(
        'RESUME_REQUIRED',
        '无法确认遗留锁对应的进程已退出（存活或 PID 复用不可排除），保持 RESUME_REQUIRED 交老板处理。',
        { probe: probe || { status: 'uncertain' } }
      );
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch (err) {
      return fail('RESUME_REQUIRED', `清理死进程遗留锁失败：${(err && err.message) || String(err)}`);
    }
    lockReclaimedRecord = appendLockReclaimedRecord(journal, {
      lockInfo,
      evidence: probe.evidence,
      now,
    });
    reclaimed = true;
  }

  const resumed = [];
  for (const key of initial.applying) {
    const r = resumeInterruptedPublish({
      binding,
      journal,
      key,
      baselineSnapshot,
    });
    resumed.push({ key, ...r });
    if (!r.ok && r.code === BLOCKER.JOURNAL_VERSION_UNSUPPORTED) {
      return fail(BLOCKER.JOURNAL_VERSION_UNSUPPORTED, r.detail, { reclaimed, resumed });
    }
  }

  const after = scanBindingState(journal);
  if (after.unsupportedVersion) {
    return fail(BLOCKER.JOURNAL_VERSION_UNSUPPORTED, '发布日志版本不受支持。', { reclaimed, resumed });
  }
  if (after.locked.length > 0) {
    return {
      ok: false,
      code: BLOCKER.BINDING_LOCKED,
      error: BLOCKER.BINDING_LOCKED,
      locked: true,
      lockedKeys: after.locked.slice(),
      requiresOwnerUnlock: true,
      reclaimed,
      lockReclaimedRecord,
      resumed,
      detail: `绑定发布锁仍未解除（${after.locked.join('、')}），需老板人工处理后解锁。`,
    };
  }
  if (after.applying.length > 0) {
    return fail('RESUME_REQUIRED', `仍有未对账的 applying 发布：${after.applying.join('、')}`, {
      reclaimed,
      lockReclaimedRecord,
      resumed,
      applyingKeys: after.applying.slice(),
    });
  }

  return {
    ok: true,
    reclaimed,
    lockReclaimedRecord,
    resumed,
  };
}

/**
 * 仅当适配器的已验收能力包含 file_tool_prewrite_gate 时才创建并授予我方文件写工具。
 * 未通过该能力准入的适配器一律被拒。
 */
function createAdmittedFileToolWriter({
  admissionResult,
  toolId,
  binding,
  leaseLedger,
  leaseId,
  generation,
  stage,
  allowedPaths,
  maxCalls = 24,
  onActionRequest = null,
} = {}) {
  if (!admissionResult || admissionResult.ok !== true) {
    return fail('ADMISSION_REQUIRED', 'R11 准入未通过，禁止创建文件工具写通道。');
  }
  const verified = admissionResult.verifiedAdapters && admissionResult.verifiedAdapters[toolId];
  if (!verified || !Array.isArray(verified.capabilities) || !verified.capabilities.includes(ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE)) {
    return fail(
      'ADAPTER_CAPABILITY_MISMATCH',
      `适配器 ${String(toolId || 'unknown')} 未经 file_tool_prewrite_gate 能力验收，禁止注入文件写工具。`
    );
  }
  if (!leaseLedger || !leaseId || !Number.isInteger(generation)) {
    return fail('LEASE_REQUIRED', '创建文件工具写手必须绑定活跃租约与代次。');
  }
  const authorizer = createWriteAuthorizer({
    ledger: leaseLedger,
    leaseId,
    generation,
    stage,
  });
  const handler = createFileToolHandler(binding, {
    mode: 'workspace-write',
    allowedPaths,
    writeLease: authorizer,
    stage,
    maxCalls,
    onActionRequest,
  });
  return { ok: true, handler, authorizer };
}

/**
 * C2 第一层硬保证：全部写手（CLI 与文件工具）冻结后按真实目录差异复算归属。
 */
function verifyFrozenCandidateScope({
  baselineDir,
  candidateDir,
  table,
  stage = null,
  protectedPaths = [],
} = {}) {
  const verdict = recomputeCandidateScope({
    baselineDir,
    candidateDir,
    table,
    stage,
    protectedPaths,
  });
  if (!verdict.ok || verdict.mergeable !== true) {
    return {
      ok: false,
      mergeable: false,
      roundAborted: true,
      code: verdict.error || 'SCOPE_VIOLATION',
      detail: verdict.detail || '冻结后归属复算失败，作废候选并终止本轮合并（真实目录零发布）。',
      violations: verdict.violations || [],
      verdict,
    };
  }
  return { ok: true, mergeable: true, verdict };
}

function buildTaskLookup(tasks) {
  const map = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t && t.taskId) map.set(t.taskId, t);
  }
  return map;
}

function compareStableTaskOrder(a, b) {
  const stageCmp = Number(a.stageIndex ?? 0) - Number(b.stageIndex ?? 0);
  if (stageCmp !== 0) return stageCmp;
  const topoCmp = Number(a.topoIndex ?? 0) - Number(b.topoIndex ?? 0);
  if (topoCmp !== 0) return topoCmp;
  return String(a.taskId).localeCompare(String(b.taskId));
}

function buildModuleInputForConflict(task) {
  const writes = Array.isArray(task.writes) ? task.writes : [];
  const deletes = Array.isArray(task.deletes) ? task.deletes : [];
  return {
    id: task.taskId,
    entries: Array.isArray(task.entries) ? task.entries : [],
    writes: [...new Set([...writes, ...deletes])],
    opaqueConfirmed: Boolean(task.opaqueConfirmed),
  };
}

/**
 * 依赖 DAG + C1 冲突检测调度波次：
 * - 就绪任务间无冲突且最多 MAX_CONCURRENT_MODULE_WRITERS=2 才同波并行；
 * - 有冲突边（写集重叠、传递依赖、不透明边或契约变更）按 (stageIndex, topoIndex, taskId) 确定性串行。
 */
function planExecutionWaves({
  tasks = [],
  dependencyGraph,
  candidateGraph = null,
  beforeContracts = [],
  afterContracts = beforeContracts,
  maxConcurrent = MAX_CONCURRENT_MODULE_WRITERS,
} = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && t.taskId) : [];
  if (list.length === 0) return fail('EMPTY_TASKS', '没有可排期的模块任务。');
  const byId = buildTaskLookup(list);
  if (byId.size !== list.length) return fail('DUPLICATE_TASK_ID', '存在重复的 taskId。');

  const inDegree = new Map();
  const children = new Map();
  for (const t of list) {
    inDegree.set(t.taskId, 0);
    children.set(t.taskId, []);
  }
  for (const t of list) {
    const deps = Array.isArray(t.dependsOn) ? [...new Set(t.dependsOn)] : [];
    for (const dep of deps) {
      if (!byId.has(dep)) return fail('UNKNOWN_DEPENDENCY', `任务 ${t.taskId} 依赖不存在的任务 ${dep}`);
      if (dep === t.taskId) return fail('DEPENDENCY_CYCLE', `任务 ${t.taskId} 自依赖成环。`);
      inDegree.set(t.taskId, inDegree.get(t.taskId) + 1);
      children.get(dep).push(t.taskId);
    }
  }

  // 先算确定性拓扑位次（Kahn）并检环
  const topoOrder = [];
  const tempIn = new Map(inDegree);
  const zero = list.filter((t) => tempIn.get(t.taskId) === 0).sort(compareStableTaskOrder);
  while (zero.length > 0) {
    const cur = zero.shift();
    topoOrder.push(cur.taskId);
    for (const nextId of children.get(cur.taskId)) {
      tempIn.set(nextId, tempIn.get(nextId) - 1);
      if (tempIn.get(nextId) === 0) {
        zero.push(byId.get(nextId));
        zero.sort(compareStableTaskOrder);
      }
    }
  }
  if (topoOrder.length !== list.length) {
    return fail('DEPENDENCY_CYCLE', '任务依赖存在环，停在草案重排。');
  }
  const topoRank = new Map(topoOrder.map((id, idx) => [id, idx]));
  for (const t of list) t.topoIndex = topoRank.get(t.taskId);

  const waves = [];
  const remaining = new Set(list.map((t) => t.taskId));
  const curIn = new Map(inDegree);
  const limit = Math.max(1, Math.min(MAX_CONCURRENT_MODULE_WRITERS, Number(maxConcurrent) || MAX_CONCURRENT_MODULE_WRITERS));

  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((id) => curIn.get(id) === 0)
      .map((id) => byId.get(id))
      .sort(compareStableTaskOrder);
    if (ready.length === 0) {
      return fail('DEPENDENCY_CYCLE', '调度过程中检测到环，停止派工。');
    }

    const wave = [ready[0]];
    for (let i = 1; i < ready.length && wave.length < limit; i += 1) {
      const candidate = ready[i];
      let hasConflict = false;
      for (const picked of wave) {
        const verdict = detectConflict(
          dependencyGraph,
          buildModuleInputForConflict(picked),
          buildModuleInputForConflict(candidate),
          { candidateGraph, beforeContracts, afterContracts }
        );
        if (verdict.conflict) {
          hasConflict = true;
          break;
        }
      }
      if (!hasConflict) wave.push(candidate);
    }

    waves.push(wave);
    for (const done of wave) {
      remaining.delete(done.taskId);
      for (const nextId of children.get(done.taskId)) {
        curIn.set(nextId, curIn.get(nextId) - 1);
      }
    }
  }

  return { ok: true, waves, maxConcurrent: limit };
}

/**
 * 冻结后按实际生成/修改的文件调用同一份 C1 图实现复算新边冲突。
 * 检出新边 → 废弃受影响并行差异，按 (stageIndex, topoIndex, taskId) 串行重排；
 * 若需新增写路径、接口或额外调用次数，重做前必须先获差额卡批准。
 */
function checkPostFreezeNewEdges({
  waveTasks = [],
  baselineGraph,
  candidateGraph,
  beforeContracts = [],
  afterContracts = beforeContracts,
  approvedPaths = [],
  approvedContracts = beforeContracts,
  currentPlan = null,
  remainingCalls = 0,
  candidateActualPaths = null,
  candidateExtraCalls = 0,
  budgetOverrunCalls = 0,
  baselineDir = null,
  candidateDirs = [],
  externalDependencies = null,
} = {}) {
  const tasks = Array.isArray(waveTasks) ? waveTasks.filter((t) => t && t.taskId) : [];
  if (tasks.length === 0) {
    return { ok: true, hasConflict: false, conflicts: [], serialOrder: tasks, needsDeltaApproval: false, addedPaths: [] };
  }

  const conflicts = [];
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i];
      const b = tasks[j];
      const verdict = detectConflict(
        baselineGraph,
        buildModuleInputForConflict(a),
        buildModuleInputForConflict(b),
        { candidateGraph, beforeContracts, afterContracts }
      );
      if (verdict.conflict) {
        conflicts.push({ taskA: a.taskId, taskB: b.taskId, reasons: verdict.reasons || [] });
      }
    }
  }

  const serialOrder = tasks.slice().sort(compareStableTaskOrder);
  const approvedSet = new Set(Array.isArray(approvedPaths) ? approvedPaths : []);
  const actualPaths = Array.isArray(candidateActualPaths)
    ? candidateActualPaths
    : tasks.flatMap((t) => (Array.isArray(t.writes) ? t.writes : []));
  const addedPaths = [...new Set(actualPaths.filter((p) => !approvedSet.has(p)))];

  // R11-I5A5（缺口 ②）：按同一份契约比较逻辑同时检出「新增契约 ID」与「同 ID 签名变更 / 端点变更 / 删除」，
  // 不再只看 !approvedContractIds.has(c.id)，避免单任务保留契约 ID 改签名漏过 C1 直接进入 D。
  const normalizeContractList = (list) => (Array.isArray(list) ? list : [])
    .filter((c) => c && typeof c.id === 'string' && c.id.trim())
    .map((c) => ({
      id: c.id.trim(),
      from: String(c.from || c.fromModule || '').trim() || '__unknown__',
      to: String(c.to || c.toModule || '').trim() || '__unknown__',
      signature: c.signature === undefined ? {} : c.signature,
    }));
  const normApprovedContracts = normalizeContractList(approvedContracts);
  const normAfterContracts = normalizeContractList(afterContracts);
  const approvedContractIds = new Set(normApprovedContracts.map((c) => c.id));
  const addedContracts = [...new Set(
    normAfterContracts.filter((c) => !approvedContractIds.has(c.id)).map((c) => c.id)
  )].sort();
  const contractCmp = (normApprovedContracts.length > 0 || normAfterContracts.length > 0)
    ? compareContracts(normApprovedContracts, normAfterContracts)
    : { known: true, changes: [] };
  const changedContracts = (() => {
    if (!contractCmp.known) {
      return [...new Set([...normApprovedContracts.map((c) => c.id), ...normAfterContracts.map((c) => c.id)])].sort();
    }
    return [...new Set(
      contractCmp.changes
        .filter((ch) => ch && ch.id && ch.status !== 'added')
        .map((ch) => ch.id)
    )].sort();
  })();
  const affectedContracts = [...new Set([...addedContracts, ...changedContracts])].sort();

  let planDeltaCheck = null;
  if (currentPlan && Array.isArray(currentPlan.tasks)) {
    planDeltaCheck = revisePendingPlan(
      currentPlan,
      {
        baseRevision: currentPlan.revision,
        reason: 'C1 冻结复算检出新边，串行重做',
        tasks: serialOrder.map((t) => ({
          id: t.taskId,
          writeScope: Array.isArray(t.writes) ? t.writes : [],
          acceptanceIds: Array.isArray(t.acceptanceIds) && t.acceptanceIds.length > 0
            ? t.acceptanceIds
            : (t.acceptanceId ? [t.acceptanceId] : []),
        })),
      },
      {
        allowedPaths: [...approvedSet],
        acceptanceIds: serialOrder.flatMap((t) => (
          Array.isArray(t.acceptanceIds) && t.acceptanceIds.length > 0
            ? t.acceptanceIds
            : (t.acceptanceId ? [t.acceptanceId] : [])
        )),
        remainingCalls: Math.max(0, Number(remainingCalls) || 0),
      }
    );
  }

  const budgetOverrun = Math.max(0, Number(budgetOverrunCalls) || 0);
  const extraCallsNeeded = Math.max(
    0,
    Number(candidateExtraCalls) || 0,
    budgetOverrun,
    planDeltaCheck && planDeltaCheck.error === 'PLAN_DELTA_APPROVAL_REQUIRED'
      ? Number(planDeltaCheck.delta?.addedCalls || 0)
      : 0
  );
  // R11-I5A3 ①（P2-2）：单任务波没有「成对冲突」可算，但新加的**依赖边**同样是新边。
  // 按真实基线图与写后图逐边比对：本轮改过的模块（candidateActualPaths）新增的边必须进判定。
  // 过去单任务波只看「有没有批准外路径」，在批准的 a.js 里加一句 require('./b.js') 会被判 clean。
  const addedEdges = (() => {
    if (!baselineGraph || !candidateGraph) return [];
    const baseEdges = Array.isArray(baselineGraph.edges) ? baselineGraph.edges : null;
    const candEdges = Array.isArray(candidateGraph.edges) ? candidateGraph.edges : null;
    if (!baseEdges || !candEdges) return [];
    const baseIds = new Set(baseEdges.map((edge) => edge && edge.id));
    const touched = new Set((Array.isArray(candidateActualPaths) ? candidateActualPaths : [])
      .map((rel) => String(rel).replace(/\\/g, '/').replace(/^\.\//, '')));
    const out = [];
    for (const edge of candEdges) {
      if (!edge || baseIds.has(edge.id)) continue;
      // 新增源文件天然会带来它自己到配置输入的边（b.js → package.json）。那是解析输入，
      // 不是模块间接口变化：写手新加一个被批准的文件，不该因此被判「需要补差额卡」。
      if (edge.kind === 'resolution-input') continue;
      if (touched.size > 0 && !touched.has(edge.from)) continue;
      out.push({ from: edge.from, to: edge.to, kind: edge.kind, specifier: edge.specifier });
    }
    return out;
  })();
  // R11-I5A4（P2-2 外部依赖）：保留上面的 resolution-input 过滤（新增普通批准源文件不误报），
  // 单独比对 package.json 依赖声明变化与代码新增未解析外部包引用，任一命中都必须触发差额卡。
  const extDeps = isPlainRecord(externalDependencies)
    ? externalDependencies
    : (Array.isArray(candidateActualPaths)
      ? compareExternalDependencies({
          baselineGraph,
          candidateGraph,
          baselineDir,
          candidateDirs,
          touchedPaths: candidateActualPaths,
        })
      : { addedUnresolvedPackages: [], manifestDependencyChanges: [] });
  const addedUnresolvedPackages = Array.isArray(extDeps.addedUnresolvedPackages) ? extDeps.addedUnresolvedPackages : [];
  const manifestDependencyChanges = Array.isArray(extDeps.manifestDependencyChanges) ? extDeps.manifestDependencyChanges : [];
  const hasExternalDepChange = addedUnresolvedPackages.length > 0 || manifestDependencyChanges.length > 0;

  // 只有拿到写后真实改动路径时才按「新边 / 外部依赖变化」判：没有实报路径时无法归因到本轮写手。
  if ((addedEdges.length > 0 || hasExternalDepChange) && Array.isArray(candidateActualPaths)) {
    const reasons = [];
    if (addedEdges.length > 0) reasons.push('added-dependency-edge');
    if (addedUnresolvedPackages.length > 0) reasons.push('added-external-dependency');
    if (manifestDependencyChanges.length > 0) reasons.push('manifest-dependency-changed');
    if (changedContracts.length > 0) reasons.push('changed-contract');
    if (addedContracts.length > 0) reasons.push('added-contract');
    const needsDeltaApproval = addedPaths.length > 0 || affectedContracts.length > 0 || extraCallsNeeded > 0;
    return {
      ok: false,
      hasConflict: true,
      discardParallelDiffs: true,
      conflicts: [{ reasons: reasons.map((type) => ({ type })), addedEdges, addedUnresolvedPackages, manifestDependencyChanges, changedContracts }],
      serialOrder,
      needsDeltaApproval,
      needsDeltaCard: true,
      delta: {
        addedPaths,
        addedContracts: affectedContracts,
        addedCalls: extraCallsNeeded,
        addedEdges,
        addedUnresolvedPackages,
        manifestDependencyChanges,
        changedContracts,
        reasons,
      },
      addedPaths,
      addedEdges,
      addedUnresolvedPackages,
      manifestDependencyChanges,
      changedContracts,
    };
  }

  // R11-I5A ③ + R11-I5A5（缺口 ②）+ R11-I5A7（P2-3）：单任务波次（或无成对冲突波次）同样复算批准外路径、契约变更与总预算耗尽。
  if (conflicts.length === 0) {
    // 没有实报路径（candidateActualPaths）时不能拿计划写集顶替——那是提案而不是真实树，
    // 否则单任务波次每次都会被自己声明的写路径判成「新边」。
    const realAdded = Array.isArray(candidateActualPaths) ? addedPaths : [];
    if (realAdded.length === 0 && affectedContracts.length === 0 && budgetOverrun === 0) {
      return { ok: true, hasConflict: false, conflicts: [], serialOrder: tasks, needsDeltaApproval: false, addedPaths: [], changedContracts: [] };
    }
    const reasons = [];
    if (realAdded.length > 0) reasons.push('added-path');
    if (changedContracts.length > 0) reasons.push('changed-contract');
    if (addedContracts.length > 0) reasons.push('added-contract');
    if (budgetOverrun > 0) reasons.push('budget-exhausted');
    const cleanExtraCalls = Math.max(extraCallsNeeded, budgetOverrun);
    if (cleanExtraCalls > 0) reasons.push('extra-calls-needed');
    return {
      ok: false,
      hasConflict: affectedContracts.length > 0,
      discardParallelDiffs: affectedContracts.length > 0,
      conflicts: affectedContracts.length > 0
        ? [{ reasons: reasons.map((type) => ({ type })), changedContracts, addedContracts }]
        : [],
      serialOrder,
      needsDeltaApproval: true,
      needsDeltaCard: true,
      delta: {
        addedPaths: realAdded,
        addedContracts: affectedContracts,
        addedCalls: cleanExtraCalls,
        changedContracts,
        reasons,
      },
      addedPaths: realAdded,
      changedContracts,
    };
  }

  const hasContractChange = conflicts.some((c) =>
    c.reasons.some((r) => r.type === 'changed-contract' || r.type === 'unknown-contract')
  ) || affectedContracts.length > 0;

  const needsDeltaApproval = addedPaths.length > 0 || hasContractChange || extraCallsNeeded > 0;

  return {
    ok: false,
    hasConflict: true,
    discardParallelDiffs: true,
    conflicts,
    serialOrder,
    needsDeltaApproval,
    changedContracts,
    delta: needsDeltaApproval
      ? {
          addedPaths,
          addedContracts: affectedContracts,
          addedCalls: extraCallsNeeded,
          reasons: conflicts.flatMap((c) => c.reasons),
        }
      : null,
  };
}

/**
 * 盲测隔离执行：
 * - 先在双预算账本预留并结算必需验收调用（isAcceptance: true，不可借用）；
 * - 测试员只接收 D 的接口包，tools=[]，history=[]，私有会话；
 * - 校验提交、通过 role-test-adapter 写接口桩与映射表、冻结复验；
 * - 提取 D 的测试归属证据（externalTestOwnership）供 E 使用。
 */
async function runBlindTesterPhase({
  packInput,
  resolutionInput,
  root,
  table,
  stage = null,
  discovery = null,
  contractsAfter = null,
  session,
  invokeTester,
  budgetLedger = null,
  reservationId = null,
  testerProvider = 'deepseek',
  testerModel = 'deepseek-flash',
} = {}) {
  const packRes = buildInterfacePack(packInput);
  if (!packRes.ok) return packRes;

  const reqRes = createTestRequest({
    pack: packRes.pack,
    resolution: packRes.resolution,
    session,
    tools: [],
    history: [],
  });
  if (!reqRes.ok) return reqRes;

  let reserved = null;
  if (budgetLedger) {
    const resId = reservationId || `tester-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    reserved = await budgetLedger.reserve({
      reservationId: resId,
      purpose: 'acceptance_test_generation',
      provider: testerProvider,
      model: testerModel,
      isAcceptance: true,
      promptText: reqRes.wire,
    });
    if (!reserved.ok) return reserved;
    const intended = await budgetLedger.markIntended(resId);
    if (!intended.ok) return intended;
  }

  let testerOutput = null;
  let settled = false;
  try {
    if (typeof invokeTester !== 'function') {
      return fail('TESTER_CHANNEL_MISSING', '缺少测试员无工具文本调用通道。');
    }
    testerOutput = await invokeTester({
      request: reqRes.request,
      wire: reqRes.wire,
      tools: [],
      history: [],
      session: reqRes.request.session,
    });
    if (budgetLedger && reserved) {
      await budgetLedger.settle(reserved.reservation.reservationId, {
        callId: testerOutput && testerOutput.callId ? testerOutput.callId : reserved.reservation.reservationId,
        outcome: testerOutput && testerOutput.ok === false ? (testerOutput.error || 'error') : 'ok',
        unit: reserved.reservation.unit,
        amount: testerOutput && Number.isSafeInteger(testerOutput.amount) ? testerOutput.amount : 0,
        quality: testerOutput && testerOutput.quality ? testerOutput.quality : 'calls_only',
      });
      settled = true;
    }
  } catch (err) {
    if (budgetLedger && reserved && !settled) {
      await budgetLedger.settle(reserved.reservation.reservationId, {
        outcome: 'error',
        unit: reserved.reservation.unit,
        amount: 0,
        quality: 'unknown',
      }).catch(() => {});
    }
    return fail('TESTER_INVOCATION_FAILED', (err && err.message) || String(err));
  }

  if (!testerOutput || testerOutput.ok === false) {
    return fail((testerOutput && testerOutput.error) || 'TESTER_FAILED', (testerOutput && testerOutput.detail) || '测试员生成失败。');
  }

  const subRes = createSubmission({
    pack: packRes.pack,
    request: reqRes.request,
    resolution: packRes.resolution,
    files: testerOutput.files,
    discovery,
    table,
    stage,
  });
  if (!subRes.ok) return subRes;

  const verifiedHost = verifyHostResolution({
    root,
    resolution: resolutionInput || packInput.resolution,
  });
  if (!verifiedHost.ok) return verifiedHost;

  const scratchPlan = planScratch({
    pack: packRes.pack,
    resolution: verifiedHost.resolution,
    submission: subRes.submission,
  });
  if (!scratchPlan.ok) return scratchPlan;

  const materialized = materializeScratch({
    root,
    plan: scratchPlan.plan,
    pack: packRes.pack,
    resolution: verifiedHost.resolution,
  });
  if (!materialized.ok) return materialized;

  const reverified = reverifyAtFreeze({
    submission: subRes.submission,
    root,
    resolution: verifiedHost.resolution,
    pack: packRes.pack,
    discovery,
    table,
    contractsAfter: contractsAfter || packInput.contracts,
    stage,
    manifest: scratchPlan.plan.manifest,
  });
  if (!reverified.ok) return reverified;

  // 提取 D 的真实测试归属证据供 E（role-recovery.js）使用
  const ownerByTestPath = {};
  const acceptanceByTestPath = {};
  for (const file of subRes.submission.files) {
    const attr = attributeTestArtifact({
      table,
      path: file.path,
      stage,
      acceptanceIds: packRes.pack.acceptanceIds,
    });
    if (attr.ok && attr.entry) {
      ownerByTestPath[file.path] = {
        role: attr.entry.role,
        taskId: attr.entry.taskId,
        moduleId: attr.entry.moduleId,
        acceptanceId: attr.entry.acceptanceId,
      };
      acceptanceByTestPath[file.path] = attr.entry.acceptanceId;
    }
  }

  return {
    ok: true,
    pack: packRes.pack,
    request: reqRes.request,
    submission: subRes.submission,
    scratch: materialized,
    externalTestOwnership: {
      known: Object.keys(ownerByTestPath).length > 0,
      status: Object.keys(ownerByTestPath).length > 0 ? 'verified' : 'unknown',
      ownerByTestPath,
      acceptanceByTestPath,
    },
  };
}

/**
 * E 归因恢复接线：严格只向 createRecoveryStore 传入 { storePath, now }（G1 提示 STORE_OPTION_KEYS），
 * 并把 D 产出的 externalTestOwnership 注入 decide()。
 */
function decideRoleRecovery({
  storePath = null,
  now = Date.now,
  externalTestOwnership = null,
  ...decideInput
} = {}) {
  const store = createRecoveryStore({ storePath, now });
  if (store && store.ok === false) return store;
  return store.decide({
    ...decideInput,
    externalTestOwnership: externalTestOwnership || null,
  });
}

/**
 * 同树测试 + 复核 + 消费回执发布前核验：
 * 按 FR P2-2 显式向 evaluateTestEvidence 传入 expectedSteps（基线测试步数 + 获批追加步数）。
 */
function verifyReleaseEvidence({
  expectedTreeHash,
  mergedTreeHash,
  tests,
  baselineTestCommand = null,
  approvedExtraSteps = 0,
  expectedSteps = null,
  review,
  candidates = [],
  receipts = [],
  requiredCases = [],
  executedCases = null,
  frozenHash = null,
  diffHash = null,
} = {}) {
  let computedExpectedSteps = expectedSteps;
  if (!Number.isInteger(computedExpectedSteps) && typeof baselineTestCommand === 'string' && baselineTestCommand.trim()) {
    const parsed = parseTestCommand(baselineTestCommand);
    if (parsed.ok && Array.isArray(parsed.steps)) {
      computedExpectedSteps = parsed.steps.length + Math.max(0, Number(approvedExtraSteps) || 0);
    }
  }

  // R11-GF2 P2-3：步数以 **宿主核定** 为准，证据自带的 totalSteps 只是被核对的对象，绝不允许覆盖宿主口径。
  // 旧实现只在证据没写 totalSteps 时才补 plannedSteps，于是「证据写 totalSteps: 1」就能把
  // 宿主核定的 2 步测试盖掉，TESTS_PARTIAL 永远触发不了。
  const hostSteps = Number.isInteger(computedExpectedSteps) ? computedExpectedSteps : null;
  const evidenceClaimedSteps = tests && typeof tests === 'object' && Number.isInteger(tests.totalSteps)
    ? tests.totalSteps
    : null;
  const evidenceStepsMismatch = hostSteps !== null && evidenceClaimedSteps !== null && evidenceClaimedSteps !== hostSteps;
  const authoritativeTests = hostSteps !== null && tests && typeof tests === 'object'
    ? { ...tests, totalSteps: hostSteps }
    : tests;

  const evidence = evaluateTestEvidence(authoritativeTests, {
    expectedTreeHash,
    requiredCases,
    executedCases,
    expectedSteps: hostSteps,
  });

  const gateTests = authoritativeTests;

  const gate = evaluateReleaseGate({
    expectedTreeHash,
    mergedTreeHash,
    tests: gateTests,
    review,
    candidates,
    receipts,
    requiredCases,
    executedCases,
    frozenHash,
    diffHash,
  });

  const blockers = [];
  const seen = new Set();
  // R11-GF P2-1：拿不到权威步数 = 放行不能成立。旧的 null 路径让「shell 组合命令（&& / $()）」
  // 恰好退化成「不核步数」，等于按文档写测试命令就绕过 TESTS_PARTIAL。
  if (!Number.isInteger(computedExpectedSteps)) {
    blockers.push({
      code: 'MISSING_TEST_STEP_PLAN',
      detail: typeof baselineTestCommand === 'string' && baselineTestCommand.trim()
        ? `基线测试命令解析不出可核对的步数，禁止发布：${baselineTestCommand.trim()}`
        : '缺少基线测试命令或显式 expectedSteps，无法核对测试步数，禁止发布。',
    });
  }
  if (evidenceStepsMismatch) {
    blockers.push({
      code: 'TESTS_PARTIAL',
      detail: `测试证据自报 ${evidenceClaimedSteps} 步，与宿主核定 ${hostSteps} 步不符，按宿主步数核对，禁止发布。`,
    });
  }
  for (const b of [...(evidence.blockers || []), ...(gate.blockers || [])]) {
    const key = `${b.code}:${b.detail || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      blockers.push(b);
    }
  }

  return {
    ok: blockers.length === 0 && evidence.releaseEligible === true && gate.releaseAllowed === true,
    releaseEligible: blockers.length === 0 && evidence.releaseEligible === true && gate.releaseAllowed === true,
    expectedSteps: Number.isInteger(computedExpectedSteps) ? computedExpectedSteps : null,
    blockers,
  };
}

function createMergeConfirmationCard({
  mergeCardId = `mcard-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
  mergeCardVersion = 1,
  planCard,
  finalTreeHash,
  baselineTreeHash,
  ops = [],
  sensitiveOps = [],
  testEvidence,
  reviewEvidence,
  // R11-HV2F2 ③：模型名是否只是请求值，必须跟着合并卡一起给老板看。
  modelEchoSummary = null,
  consumptionReceipts = [],
  spaceId,
  bindingEpoch,
  modeRevision,
} = {}) {
  const publishKey = `merge-${mergeCardId}-v${mergeCardVersion}`;
  return Object.freeze({
    mergeCardId,
    mergeCardVersion,
    publishKey,
    planId: planCard ? planCard.planId : null,
    planRevision: planCard ? planCard.revision : null,
    spaceId,
    bindingEpoch,
    modeRevision,
    baselineTreeHash,
    finalTreeHash,
    ops: ops.map((o) => ({ ...o })),
    sensitiveOps: sensitiveOps.map((s) => ({ ...s })),
    testEvidenceSummary: {
      passed: Boolean(testEvidence && testEvidence.releaseEligible),
      expectedSteps: testEvidence && testEvidence.expectedSteps ? testEvidence.expectedSteps : null,
    },
    reviewSummary: reviewEvidence ? {
      verdict: reviewEvidence.verdict,
      digest: reviewEvidence.digest,
      treeHash: reviewEvidence.treeHash,
    } : null,
    modelEchoSummary: modelEchoSummary ? {
      requestValue: Array.isArray(modelEchoSummary.requestValue) ? [...modelEchoSummary.requestValue] : [],
      echoVerified: Array.isArray(modelEchoSummary.echoVerified) ? [...modelEchoSummary.echoVerified] : [],
      note: modelEchoSummary.note || null,
      entries: Array.isArray(modelEchoSummary.entries) ? modelEchoSummary.entries.map((e) => ({ ...e })) : [],
    } : null,
    consumptionReceiptIds: (Array.isArray(consumptionReceipts) ? consumptionReceipts : []).map((r) => r.receiptId).filter(Boolean),
  });
}

function validateMergeReceipt({ mergeCard, mergeReceipt } = {}) {
  if (!mergeCard || typeof mergeCard !== 'object') {
    return fail('MERGE_CARD_MISSING', '缺少合并确认卡，禁止发布。');
  }
  if (!mergeReceipt || typeof mergeReceipt !== 'object' || mergeReceipt.approved !== true) {
    return fail('MERGE_RECEIPT_REQUIRED', '合并确认卡未经老板批准，禁止写入真实项目目录。');
  }
  if (mergeReceipt.actor !== 'owner') {
    return fail('MERGE_RECEIPT_FORBIDDEN', '合并确认回执只能由 owner 签发。');
  }
  if (mergeReceipt.mergeCardId !== mergeCard.mergeCardId || mergeReceipt.mergeCardVersion !== mergeCard.mergeCardVersion) {
    return fail('MERGE_RECEIPT_MISMATCH', '合并回执与当前合并卡版本不匹配，需重新确认。');
  }
  if (mergeReceipt.finalTreeHash !== mergeCard.finalTreeHash || mergeReceipt.baselineTreeHash !== mergeCard.baselineTreeHash) {
    return fail('MERGE_RECEIPT_TREE_MISMATCH', '合并回执绑定的树散列与冻结树不一致，需重新确认。');
  }
  if (mergeReceipt.spaceId !== mergeCard.spaceId || mergeReceipt.bindingEpoch !== mergeCard.bindingEpoch) {
    return fail('MERGE_RECEIPT_SCOPE_MISMATCH', '合并回执与当前群绑定不匹配。');
  }
  // R11-I2 ②（GF4R P2）：敏感项校验只走 parseApprovedSensitiveOps 这一个严格入口。
  // 旧实现直接字符串匹配、迟到反馈时还把请求对象 id/path 转成键，等于替调用方补键，
  // 于是对象入参也能过门。现在首次 / 并发 / 回放三条路径共用同一解析。
  const approvedOps = parseApprovedSensitiveOps(mergeReceipt.approvedSensitiveOps, mergeCard.sensitiveOps);
  if (!approvedOps.ok) return approvedOps;
  return { ok: true, approvedSensitiveOps: approvedOps.approvedSensitiveOps };
}

// R11-I2 ②（GF4R P2）：批准项的**唯一**解析入口。首次批准、并发第二窗、迟到回放都走这里，
// 任何路径都不得把请求里的对象（{id}/{path}）当键转过来。
//   合法：非空白字符串数组；缺省（undefined）只在卡上没有敏感项时等价于空数组。
//   非法：非数组（对象/字符串/数字/null）、数组内含非字符串或空白串、卡外额外项、卡内缺项。
// 返回的是「已校验并按字典序排序」的键集合，宿主只拿它跟卡上的可信键比较。
const SENSITIVE_OP_REASONS = Object.freeze({
  NON_ARRAY: 'NON_ARRAY',
  NON_STRING: 'NON_STRING',
  BLANK_STRING: 'BLANK_STRING',
  UNKNOWN_CARD_KEY: 'UNKNOWN_CARD_KEY',
  MISSING: 'MISSING',
  EXTRA: 'EXTRA',
});

// 卡上的敏感项由宿主生成（{id,path} 或键字符串），这里取的是它们的**可信键**。
function trustedSensitiveOpKeys(sensitiveOps) {
  const keys = [];
  const unknown = [];
  for (const op of Array.isArray(sensitiveOps) ? sensitiveOps : []) {
    let key = null;
    if (typeof op === 'string') key = op.trim() ? op : null;
    else if (isPlainRecord(op) && typeof op.id === 'string' && op.id.trim()) key = op.id;
    else if (isPlainRecord(op) && typeof op.path === 'string' && op.path.trim()) key = op.path;
    if (key === null) {
      unknown.push(op);
      continue;
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return { keys, unknown };
}

function parseApprovedSensitiveOps(input, sensitiveOps) {
  const trusted = trustedSensitiveOpKeys(sensitiveOps);
  const cardKeys = trusted.keys.slice().sort();
  if (trusted.unknown.length > 0) {
    return fail('SENSITIVE_OP_UNAPPROVED', '合并卡上的敏感项缺少可信键（id/path），无法逐项核对，拒绝批准。', {
      reason: SENSITIVE_OP_REASONS.UNKNOWN_CARD_KEY,
      missingSensitiveOps: cardKeys,
      extraSensitiveOps: [],
    });
  }
  const values = input === undefined ? [] : input;
  if (!Array.isArray(values)) {
    return fail('SENSITIVE_OP_UNAPPROVED', '批准项必须是敏感项键的字符串数组（不接受对象键转换）。', {
      reason: SENSITIVE_OP_REASONS.NON_ARRAY,
      receivedType: input === null ? 'null' : typeof input,
      missingSensitiveOps: cardKeys,
      extraSensitiveOps: [],
    });
  }
  const approved = [];
  for (let i = 0; i < values.length; i += 1) {
    const item = values[i];
    if (typeof item !== 'string') {
      return fail('SENSITIVE_OP_UNAPPROVED', `批准项第 ${i + 1} 项不是字符串（${item === null ? 'null' : typeof item}），拒绝批准。`, {
        reason: SENSITIVE_OP_REASONS.NON_STRING,
        index: i,
        missingSensitiveOps: cardKeys,
        extraSensitiveOps: [],
      });
    }
    if (!item.trim()) {
      return fail('SENSITIVE_OP_UNAPPROVED', `批准项第 ${i + 1} 项是空白字符串，拒绝批准。`, {
        reason: SENSITIVE_OP_REASONS.BLANK_STRING,
        index: i,
        missingSensitiveOps: cardKeys,
        extraSensitiveOps: [],
      });
    }
    // 重复键折叠；值本身不做裁剪（' op-1 ' 不等于卡上的 'op-1'，按缺项 + 额外项拒）。
    if (!approved.includes(item)) approved.push(item);
  }
  const approvedSet = new Set(approved);
  const missing = cardKeys.filter((key) => !approvedSet.has(key));
  const cardSet = new Set(cardKeys);
  const extra = approved.filter((key) => !cardSet.has(key)).sort();
  if (missing.length > 0 || extra.length > 0) {
    return fail(
      'SENSITIVE_OP_UNAPPROVED',
      missing.length > 0
        ? `敏感操作尚未获老板逐项批准：${missing.join('、') || 'unknown'}`
        : `批准项包含卡上不存在的敏感操作：${extra.join('、')}`,
      {
        reason: missing.length > 0 ? SENSITIVE_OP_REASONS.MISSING : SENSITIVE_OP_REASONS.EXTRA,
        missingSensitiveOps: missing,
        extraSensitiveOps: extra,
      }
    );
  }
  return { ok: true, approvedSensitiveOps: cardKeys };
}

// R11-GF4 ①：合并回放缓存只记「原确认内容」的指纹，不记「允许谁回放」。
// 迟到请求必须重跑一遍首次的敏感项 / 群绑定 / 模式版本校验，逐项一致才回放原回执。
// R11-I2 ②：这个归一函数只用于**卡侧/审计侧的可信键**，不再用于把请求入参转键。
function normalizeMergeOpKeys(list) {
  return trustedSensitiveOpKeys(list).keys.slice().sort();
}

// 指纹字段一个都不能少：缺任一字段就说明缓存不可信，宁可当过期也不回放回执。
const MERGE_REPLAY_FINGERPRINT_FIELDS = Object.freeze([
  'mergeCardId',
  'mergeCardVersion',
  'publishKey',
  'planId',
  'planRevision',
  'spaceId',
  'bindingEpoch',
  'modeRevision',
  'baselineTreeHash',
  'finalTreeHash',
  'sensitiveOps',
  'approvedSensitiveOps',
]);

function mergeConfirmationDigest(record) {
  const r = record || {};
  return sha256Text(JSON.stringify({
    mergeCardId: r.mergeCardId ?? null,
    mergeCardVersion: r.mergeCardVersion ?? null,
    publishKey: r.publishKey ?? null,
    planId: r.planId ?? null,
    planRevision: r.planRevision ?? null,
    spaceId: r.spaceId ?? null,
    bindingEpoch: r.bindingEpoch ?? null,
    modeRevision: r.modeRevision ?? null,
    baselineTreeHash: r.baselineTreeHash ?? null,
    finalTreeHash: r.finalTreeHash ?? null,
    sensitiveOps: normalizeMergeOpKeys(r.sensitiveOps),
    approvedSensitiveOps: normalizeMergeOpKeys(r.approvedSensitiveOps),
  }));
}

/**
 * 合并回执门禁 + 单飞发布：
 * - 无有效合并回执 → MERGE_RECEIPT_REQUIRED（零写入、零发布）；
 * - 全部经 createPublishCoordinator.publishOnce 发布；
 * - PUBLISH_LOCKED / BINDING_LOCKED / RESUME_REQUIRED / LEGACY_LOCK_NEEDS_MIGRATION /
 *   JOURNAL_VERSION_UNSUPPORTED 一律原样返回给老板处理，绝不自动重试。
 */
async function publishWithMergeReceipt({
  coordinator,
  mergeCard,
  mergeReceipt,
  ops,
  apply,
} = {}) {
  const receiptCheck = validateMergeReceipt({ mergeCard, mergeReceipt });
  if (!receiptCheck.ok) {
    return { ...receiptCheck, published: false };
  }
  if (!coordinator || typeof coordinator.publishOnce !== 'function') {
    return fail('COORDINATOR_REQUIRED', '缺少 createPublishCoordinator 发布协调器。');
  }

  const effectiveOps = Array.isArray(ops) && ops.length > 0 ? ops : (mergeCard.ops || []);
  const res = await coordinator.publishOnce({
    key: mergeCard.publishKey,
    baselineTreeHash: mergeCard.baselineTreeHash,
    finalTreeHash: mergeCard.finalTreeHash,
    ops: effectiveOps,
    apply,
  });

  if (res && !res.ok && NON_RETRYABLE_LOCK_CODES.has(res.code)) {
    return {
      ...res,
      requiresOwnerAction: true,
      autoRetried: false,
    };
  }
  return res;
}

/**
 * R11-GF P1-1：分工卡预算整块由宿主按项目体量与卡口径推导。
 * 输入只有「已校验的任务清单」与宿主常量，不存在任何渲染进程可写的数字入口。
 */
function deriveRoleSplitBudget(tasks = [], { archReviewCalls = 0, acceptanceSpend = [] } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t.taskId === 'string' && t.taskId.trim()) : [];
  const draftingCalls = ROLE_SPLIT_DRAFTING_CALLS_BASE + list.length * ROLE_SPLIT_DRAFTING_CALLS_PER_TASK;
  const acceptanceCalls = ROLE_SPLIT_REQUIRED_TESTER_CALLS + ROLE_SPLIT_REQUIRED_FINAL_REVIEW_CALLS;
  const estimatedCalls = draftingCalls + acceptanceCalls;
  // 上限给重试用：估算值 + 至少 2 次（每个任务再多 1 次，避免长任务卡在边界）。
  const maxCalls = estimatedCalls + Math.max(ROLE_SPLIT_RETRY_CALLS_MIN, list.length);
  return buildRoleSplitCardBudget({
    estimatedCalls,
    maxCalls,
    testerCalls: ROLE_SPLIT_REQUIRED_TESTER_CALLS,
    finalReviewCalls: ROLE_SPLIT_REQUIRED_FINAL_REVIEW_CALLS,
    archReviewCalls,
    acceptanceSpend,
  });
}

const ROLE_SPLIT_TASK_KEYS = Object.freeze([
  'taskId',
  'role',
  'stage',
  'stageIndex',
  'entries',
  'writes',
  'deletes',
  'acceptanceId',
  'acceptanceIds',
  'dependsOn',
  'title',
  'moduleId',
  'contracts',
]);

function normalizeRelTaskPath(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (path.isAbsolute(value)) return null;
  const norm = path.posix.normalize(value.replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm.startsWith('../') || norm === '..') return null;
  return norm;
}

/**
 * R11-GF P2-3：入卡前校验任务形状。G3 会照卡派工，卡上字段必须是宿主可执行的类型与去重结果。
 */
function normalizeRoleSplitTasks(tasks) {
  // R11-GF3 ③：只有「字段省略」才代表「老板没提任务清单」可以用默认空清单。
  // 显式传 null 是调用方明确给了一个非数组值（含 IPC 传 null / 前端把未填写序列化成 null），
  // 一律按形状错误拒，绝不悄悄当成"没传"——否则卡上会凭空出现一张零任务分工卡。
  if (tasks === undefined) return { ok: true, tasks: [] };
  if (tasks === null) return fail('INVALID_TASKS', 'tasks 显式传 null 不被当作缺省：请省略该字段或传数组。');
  if (!Array.isArray(tasks)) return fail('INVALID_TASKS', 'tasks 必须是数组。');
  if (tasks.length > 64) return fail('INVALID_TASKS', 'tasks 数量超过单卡上限（64）。');
  // R11-I1F ③：任务里夹带厂商/分级自报字段一律拒。这类字段会跟着 tasks 进入宿主提供者
  // 与待批卡，等于让渲染端按任务改写厂商证据；任务是执行意图，不承担选角语义。
  const forged = findForbiddenTaskField(tasks);
  if (forged) {
    // R11-I1G ②：超过遍历上限的容器不能当「没命中」放过去，直接拒出卡。
    if (forged.limitExceeded === true) {
      return fail('FORBIDDEN_PAYLOAD_FIELD', `任务嵌套层级超过可核验上限：${forged.path}`, {
        path: forged.path,
        reason: 'TASK_NESTING_LIMIT_EXCEEDED',
      });
    }
    return fail('FORBIDDEN_PAYLOAD_FIELD', `任务不得携带自报厂商/分级字段：${forged.path}`, {
      field: forged.field,
      path: forged.path,
    });
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const raw = tasks[i];
    if (!isPlainRecord(raw)) return fail('INVALID_TASKS', `第 ${i + 1} 个任务是无效对象。`);
    for (const key of Object.keys(raw)) {
      if (!ROLE_SPLIT_TASK_KEYS.includes(key)) {
        return fail('INVALID_TASKS', `第 ${i + 1} 个任务含未知字段：${key}`, { field: key });
      }
    }
    const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
    if (!taskId) return fail('INVALID_TASKS', `第 ${i + 1} 个任务缺少 taskId。`);
    if (seen.has(taskId)) return fail('DUPLICATE_TASK_ID', `任务 ID 重复：${taskId}`);
    seen.add(taskId);
    const task = { ...raw, taskId };
    for (const field of ['writes', 'deletes', 'entries']) {
      if (task[field] === undefined) continue;
      if (!Array.isArray(task[field])) return fail('INVALID_TASKS', `任务 ${taskId} 的 ${field} 必须是数组。`);
      const normalized = [];
      for (const item of task[field]) {
        const rel = normalizeRelTaskPath(item);
        if (!rel) return fail('INVALID_TASKS', `任务 ${taskId} 的 ${field} 含非法路径：${String(item)}`);
        normalized.push(rel);
      }
      task[field] = [...new Set(normalized)];
    }
    // R11-I5A10：首版不支持只删除文件的任务（有 deletes 且无 writes），在出卡阶段直接拒派，零写手、零测试员调用。
    const taskWrites = Array.isArray(task.writes) ? task.writes : [];
    const taskDeletes = Array.isArray(task.deletes) ? task.deletes : [];
    if (taskDeletes.length > 0 && taskWrites.length === 0) {
      return fail('DELETE_ONLY_UNSUPPORTED_V1', '首版不支持只删除文件的任务，请手动删除。', {
        taskId,
        deletes: taskDeletes,
      });
    }
    if (task.dependsOn !== undefined) {
      if (!Array.isArray(task.dependsOn) || task.dependsOn.some((d) => typeof d !== 'string' || !d.trim())) {
        return fail('INVALID_TASKS', `任务 ${taskId} 的 dependsOn 必须是字符串数组。`);
      }
      task.dependsOn = [...new Set(task.dependsOn.map((d) => d.trim()))];
    }
    // R11-GF2 P2-4：验收号只收非空字符串。数字/布尔/空白串一律拒，避免卡上出现
    // 「acceptanceIds: [1, true]」这种宿主侧没东西可核对的指纹。
    if (task.acceptanceIds !== undefined) {
      if (!Array.isArray(task.acceptanceIds)) {
        return fail('INVALID_TASKS', `任务 ${taskId} 的 acceptanceIds 必须是数组。`);
      }
      const ids = [];
      for (const item of task.acceptanceIds) {
        if (typeof item !== 'string' || !item.trim()) {
          return fail('INVALID_TASKS', `任务 ${taskId} 的 acceptanceIds 只接受非空字符串：${String(item)}`);
        }
        ids.push(item.trim());
      }
      task.acceptanceIds = [...new Set(ids)];
    }
    if (task.acceptanceId !== undefined) {
      if (typeof task.acceptanceId !== 'string' || !task.acceptanceId.trim()) {
        return fail('INVALID_TASKS', `任务 ${taskId} 的 acceptanceId 必须是非空字符串。`);
      }
      task.acceptanceId = task.acceptanceId.trim();
    }
    if (task.stageIndex !== undefined && !Number.isSafeInteger(task.stageIndex)) {
      return fail('INVALID_TASKS', `任务 ${taskId} 的 stageIndex 必须是整数。`);
    }
    // R11-I1G ②：这些字段在宿主/卡面都按文本使用，对象或数组会把它们变成夹带容器。
    for (const field of ['title', 'moduleId', 'role', 'stage']) {
      if (task[field] === undefined) continue;
      if (typeof task[field] !== 'string') {
        return fail('INVALID_TASKS', `任务 ${taskId} 的 ${field} 必须是字符串。`, { field });
      }
      if (field !== 'title') task[field] = task[field].trim();
    }
    // R11-I5A4（P2-3）：允许任务显式声明经过严格校验的接口契约，供盲测接口包与写后契约比对消费。
    if (task.contracts !== undefined) {
      if (!Array.isArray(task.contracts) || task.contracts.length > 64) {
        return fail('INVALID_TASKS', `任务 ${taskId} 的 contracts 必须是长度不超过 64 的数组。`, { field: 'contracts' });
      }
      const normalizedContracts = [];
      for (let ci = 0; ci < task.contracts.length; ci += 1) {
        const rawContract = task.contracts[ci];
        if (!isPlainRecord(rawContract)) {
          return fail('INVALID_TASKS', `任务 ${taskId} 的第 ${ci + 1} 条契约必须是对象。`, { field: 'contracts' });
        }
        const id = typeof rawContract.id === 'string' ? rawContract.id.trim() : '';
        const fromVal = typeof rawContract.fromModule === 'string' && rawContract.fromModule.trim()
          ? rawContract.fromModule.trim()
          : (typeof rawContract.from === 'string' ? rawContract.from.trim() : '');
        const toVal = typeof rawContract.toModule === 'string' && rawContract.toModule.trim()
          ? rawContract.toModule.trim()
          : (typeof rawContract.to === 'string' ? rawContract.to.trim() : '');
        if (!id || !fromVal || !toVal) {
          return fail('INVALID_TASKS', `任务 ${taskId} 的第 ${ci + 1} 条契约必须写明 id、from/fromModule 与 to/toModule。`, { field: 'contracts' });
        }
        let signature = {};
        if (rawContract.signature !== undefined) {
          try {
            signature = JSON.parse(JSON.stringify(rawContract.signature));
          } catch (_) {
            return fail('INVALID_TASKS', `任务 ${taskId} 的契约 ${id} 签名必须是可序列化 JSON 数据。`, { field: 'contracts' });
          }
        }
        normalizedContracts.push({ id, from: fromVal, to: toVal, fromModule: fromVal, toModule: toVal, signature });
      }
      task.contracts = normalizedContracts;
    }
    out.push(task);
  }
  return { ok: true, tasks: out };
}

const ROLE_SPLIT_DELTA_KEYS = Object.freeze(['addedPaths', 'addedContracts', 'addedCalls', 'reasons']);

/**
 * R11-GF P2-3：差额卡同样按白名单校验，形状对上宿主复算结果才允许暂存。
 */
function validateRoleSplitDelta(delta) {
  if (delta === undefined || delta === null) return { ok: true, delta: {} };
  if (!isPlainRecord(delta)) return fail('INVALID_DELTA', '差额必须是对象。');
  for (const key of Object.keys(delta)) {
    if (!ROLE_SPLIT_DELTA_KEYS.includes(key)) {
      return fail('INVALID_DELTA', `差额含未知字段：${key}`, { field: key });
    }
  }
  const out = {};
  if (delta.addedPaths !== undefined) {
    if (!Array.isArray(delta.addedPaths)) return fail('INVALID_DELTA', 'addedPaths 必须是数组。');
    const paths = [];
    for (const item of delta.addedPaths) {
      const rel = normalizeRelTaskPath(item);
      if (!rel) return fail('INVALID_DELTA', `addedPaths 含非法路径：${String(item)}`);
      paths.push(rel);
    }
    out.addedPaths = [...new Set(paths)];
  }
  if (delta.addedContracts !== undefined) {
    if (!Array.isArray(delta.addedContracts) || delta.addedContracts.some((c) => typeof c !== 'string' || !c.trim())) {
      return fail('INVALID_DELTA', 'addedContracts 必须是字符串数组。');
    }
    out.addedContracts = [...new Set(delta.addedContracts.map((c) => c.trim()))];
  }
  if (delta.addedCalls !== undefined) {
    if (!Number.isSafeInteger(delta.addedCalls) || delta.addedCalls < 0) {
      return fail('INVALID_DELTA', 'addedCalls 必须是非负整数。');
    }
    out.addedCalls = delta.addedCalls;
  }
  if (delta.reasons !== undefined) {
    if (!Array.isArray(delta.reasons)) return fail('INVALID_DELTA', 'reasons 必须是数组。');
    out.reasons = delta.reasons.map((r) => (isPlainRecord(r) ? { ...r } : r));
  }
  return { ok: true, delta: out };
}

/**
 * R11-GF2 P2-4：差额卡的唯一合法来源是宿主 C1 冻结复算。
 * 这里把 C1 的返回值（checkPostFreezeNewEdges 的结果）归一成可比对的形状；
 * 调用方塞进来的任何「自己算的差额」都必须与它逐项一致，对不上直接 DELTA_MISMATCH。
 */
function normalizeDeltaRecompute(recompute) {
  if (!isPlainRecord(recompute)) {
    return fail(
      'MISSING_DELTA_RECOMPUTE',
      '暂存差额卡必须携带宿主 C1 冻结复算结果（recompute），不接受渲染进程自算差额。'
    );
  }
  const source = isPlainRecord(recompute.delta) ? recompute.delta : recompute;
  const paths = [];
  for (const item of Array.isArray(source.addedPaths) ? source.addedPaths : []) {
    const rel = normalizeRelTaskPath(item);
    if (!rel) return fail('INVALID_DELTA', `C1 复算的 addedPaths 含非法路径：${String(item)}`);
    paths.push(rel);
  }
  const contracts = [];
  for (const item of Array.isArray(source.addedContracts) ? source.addedContracts : []) {
    if (typeof item !== 'string' || !item.trim()) {
      return fail('INVALID_DELTA', `C1 复算的 addedContracts 只接受非空字符串：${String(item)}`);
    }
    contracts.push(item.trim());
  }
  const rawCalls = source.addedCalls === undefined ? 0 : source.addedCalls;
  if (!Number.isSafeInteger(rawCalls) || rawCalls < 0) {
    return fail('INVALID_DELTA', 'C1 复算的 addedCalls 必须是非负整数。');
  }
  const orderSource = Array.isArray(recompute.serialOrder) ? recompute.serialOrder : null;
  let taskOrder = null;
  if (orderSource) {
    taskOrder = [];
    for (const item of orderSource) {
      const taskId = typeof item === 'string'
        ? item.trim()
        : (isPlainRecord(item) && typeof item.taskId === 'string' ? item.taskId.trim() : '');
      if (!taskId) return fail('INVALID_DELTA', 'C1 复算的 serialOrder 含无 taskId 的项。');
      taskOrder.push(taskId);
    }
  }
  return {
    ok: true,
    value: {
      addedPaths: [...new Set(paths)].sort(),
      addedContracts: [...new Set(contracts)].sort(),
      addedCalls: rawCalls,
      taskOrder,
    },
  };
}

function sameStringList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 宿主有状态控制器（供 project/run.js 与 main.js 双窗 IPC 接入）。
 */
function createRoleSplitController({
  spaceId,
  getBinding = () => null,
  isAutonomyV2Enabled = () => false,
  getMemberMode = () => ({ mode: 'auto', modeRevision: 0 }),
  getAdmissionConfig = () => null,
  dataDir = null,
  // R11-I2 ①：宿主分级证据源（I1 接线）。返回 { dispatchAllowed, needsCompletion, spaceId,
  // planId, revision, bindingEpoch, modeRevision }；仍返回同步值，宿主在这里读自己算好的结论。
  getDispatchEvidence = null,
  // R11-I1：宿主可信提案证据源。返回 { evidence, vendorSelection?, adapterEvidence? }；
  // 分级由宿主证据重算，渲染端不再有 classificationInput / vendorSelectionInput 入口。
  getTrustedProposal = null,
  now = Date.now,
  onEvent = () => {},
  // R11-I5B ③：恢复发布锁时用的真实基线快照构造器（宿主注入；返回 snapshot 对象或 null）。
  buildBaselineSnapshot = null,
  // R11-I5B3 ④：发布前快照所在目录（读回 snapshotRef 时必须用同一个根）。
  backupBaseDir = null,
} = {}) {
  const gate = createAdmissionGate(getAdmissionConfig);

  let pendingPlanCard = null;
  let approvedPlanCard = null;
  let pendingDeltaCard = null;
  let pendingMergeCard = null;
  // R11-GF3 ①：已发布合并卡的结案记录。卡本身发布即失效（不再算待批卡），但两窗并发点同一个
  // 发布的第二窗必须拿到与第一窗一致的成功回执，所以按发布记录做幂等回放。
  let lastMergeCard = null;
  let lastPublishState = null;
  let lastLockError = null;
  const coordinatorsByBinding = new Map();
  // R11-I2 ③（GF4R P3）：结案账本。键 = 卡标识@版本#发布号，保证同一次发布只结一次案；
  // 并发的第二窗拿到 duplicate 成功只回原回执，不许覆写审计、回放缓存、待批位或错误状态。
  const settledPublishKeys = new Set();
  // R11-I2 ①：计划运行认领账本。键 = spaceId+bindingEpoch+modeRevision+planId+revision，
  // 一版计划只能被认领一次；第二次点击返回 STALE_REVISION（带上占位 claimId 与 runStarted）。
  const planRuns = new Map();

  function getBindingCoordinator(binding) {
    if (!binding || !dataDir) return null;
    const slug = bindingSlug(binding);
    let entry = coordinatorsByBinding.get(slug);
    if (!entry) {
      entry = createBindingPublishCoordinator({ dataDir, binding, now });
      coordinatorsByBinding.set(slug, entry);
    }
    return entry;
  }

  function currentModeState() {
    const m = typeof getMemberMode === 'function' ? getMemberMode() : null;
    return m && typeof m.mode === 'string'
      ? { mode: m.mode, modeRevision: Number.isSafeInteger(m.modeRevision) ? m.modeRevision : 0 }
      : { mode: 'auto', modeRevision: 0 };
  }

  // R11-I1：宿主可信提案。证据读取/重算/选角/适配器校验任一失败都按不可用拒绝出卡，
  // 绝不退回渲染端自报的 tier 或选角。
  function readTrustedProposal({ binding, modeState, tasks, goal }) {
    const provider = typeof getTrustedProposal === 'function' ? getTrustedProposal : null;
    if (!provider) return { ok: true, trusted: null };
    let raw = null;
    try {
      raw = provider({ spaceId, binding, modeState, tasks, goal });
    } catch (err) {
      // R11-I4H ④：宿主证据源抛出的专用码（WRITER_TOOL_NOT_WRITABLE / TESTER_CHANNEL_MISSING /
      // UNKNOWN_VENDOR …）不能在重包时丢掉——项目管理器和转发它的 IPC 要能读到原因。
      const causeCode = err && typeof err.code === 'string' && err.code ? err.code : null;
      const causeReason = err && typeof err.reason === 'string' && err.reason ? err.reason : null;
      return fail(
        'CLASSIFICATION_INCOMPLETE',
        `宿主可信提案证据读取失败：${err && err.message ? err.message : String(err)}`,
        {
          reason: 'EVIDENCE_UNAVAILABLE',
          causeCode,
          causeReason,
          cause: causeCode ? { code: causeCode, reason: causeReason } : null,
        }
      );
    }
    if (!isPlainRecord(raw) || !isPlainRecord(raw.evidence)) {
      return fail('CLASSIFICATION_INCOMPLETE', '宿主没有给出可用的提案证据，拒绝出卡。', { reason: 'EVIDENCE_UNAVAILABLE' });
    }
    // 零任务提案没有可分类的执行意图（旧行为允许空清单），不做可信分级；批准入口
    // 仍要求卡上带提案指纹，所以这类卡不可能被批准派发。
    if (Array.isArray(tasks) && tasks.length === 0) return { ok: true, trusted: null };
    // R11-I1G ①：不论宿主是否交了分级摘要，都对同一份证据跑分类器复算。摘要只能作为
    // 「宿主自己的读数」与复算逐字段核对，绝不能替代复算；矛盾直接拒，不许出卡。
    const fp = fingerprintProposalEvidence(raw.evidence);
    if (!fp.ok) return fp;
    const built = buildTrustedProposal({ evidence: raw.evidence, tasks });
    if (!built.ok) return built;
    if (raw.classification !== undefined) {
      const summary = normalizeTrustedClassification(raw.classification);
      if (!summary.ok) return summary;
      const fields = [
        'policyVersion',
        'tier',
        'fastTrackKind',
        'dispatchAllowed',
        'needsCompletion',
        'requiresSerialByOpaqueDependency',
      ];
      const mismatched = fields.filter((field) => summary.classification[field] !== built.classification[field]);
      if (mismatched.length > 0) {
        return fail('CLASSIFICATION_CONFLICT', '宿主提交的分级摘要与同一份证据的复算结果不一致，拒绝出卡。', {
          reason: 'TRUSTED_SUMMARY_CONFLICT',
          mismatchedFields: mismatched,
          summary: summary.classification,
          recomputed: built.classification,
        });
      }
    }

    let selection = null;
    // R11-I4F ②：宿主显式交 null 等同于「没采到」，不在这一步报错——要让卡真的出得来、
    // 卡面留 null，再由批准侧的「两组必填」统一拒（否则空证据会被当成一致而放行）。
    if (raw.vendorSelection !== undefined && raw.vendorSelection !== null) {
      const payloadSelection = isPlainRecord(raw.vendorSelection) && isPlainRecord(raw.vendorSelection.selection)
        ? raw.vendorSelection.selection
        : raw.vendorSelection;
      const registryEntries = isPlainRecord(raw.vendorSelection) && Object.hasOwn(raw.vendorSelection, 'registryEntries')
        ? raw.vendorSelection.registryEntries
        : raw.registryEntries;
      const picked = verifyVendorSelection({ selection: payloadSelection, registryEntries });
      if (!picked.ok) return picked;
      selection = { ...picked.selection, fingerprint: picked.vendorSelectionFingerprint };
    }

    let adapterEvidence = null;
    if (raw.adapterEvidence !== undefined && raw.adapterEvidence !== null) {
      const checked = verifyAdapterEvidence(raw.adapterEvidence);
      if (!checked.ok) return checked;
      adapterEvidence = {
        fingerprint: checked.adapterEvidenceFingerprint,
        checkedAdapters: checked.checkedAdapters,
        verifiedAdapters: checked.verifiedAdapters,
        selected: Array.isArray(checked.selected) ? checked.selected : [],
        // R11-I4G ②：目录（含 projectWrite / review 能力表）一并留下，批准侧才能核「写手位是不是写手工具」。
        catalogs: Array.isArray(checked.catalogs) ? checked.catalogs : [],
      };
    }

    // R11-I4（I1R ②）：两份证据都在时，必须证明它们指同一批工具——被批准的人选
    // 跑的正是已实装、已准入的那个适配器。只有一份时保持旧行为（卡上只带单侧指纹），
    // 批准侧再要求「要么两件都有且绑定一致，要么都没有」。
    let selectionAdapterBinding = null;
    if (selection && adapterEvidence) {
      const bindCheck = bindSelectionToAdapterEvidence({ selection, adapterEvidence });
      if (!bindCheck.ok) return bindCheck;
      selectionAdapterBinding = {
        fingerprint: bindCheck.bindingFingerprint,
        bound: bindCheck.bound,
      };
    }

    return {
      ok: true,
      trusted: {
        classification: built.classification,
        evidenceFingerprint: fp.evidenceFingerprint,
        selection,
        adapterEvidence,
        selectionAdapterBinding,
      },
    };
  }

  // R11-I2 ①：派发闸门。dispatchAllowed !== true 时禁止写已批状态、禁止占运行槽。
  // 证据源由宿主注入（I1 接线）；未注入时以提案时宿主分类器写在卡上的结论为准；卡上也没有
  // 结论（旧宿主 / 未接分类）保持原行为，接入证据源后该兼容分支自然失效。
  function resolvePlanDispatchGate(card, binding, modeState, { admissionEnabled = false } = {}) {
    // R11-I2G / R11-I1：只认自有属性。原型链继承来的字段不算宿主结论；缺省口径固定为
    // policyVersion/tier/fastTrackKind = null，needsCompletion = false。
    const compact = (source) => {
      const own = (field) => isPlainRecord(source) && Object.hasOwn(source, field);
      return {
        policyVersion: own('policyVersion') && typeof source.policyVersion === 'string' && source.policyVersion
          ? source.policyVersion
          : null,
        tier: own('tier') && typeof source.tier === 'string' && source.tier ? source.tier : null,
        fastTrackKind: own('fastTrackKind') && typeof source.fastTrackKind === 'string' && source.fastTrackKind
          ? source.fastTrackKind
          : null,
        dispatchAllowed: own('dispatchAllowed') ? source.dispatchAllowed === true : null,
        needsCompletion: own('needsCompletion') ? source.needsCompletion === true : false,
      };
    };
    const notAllowed = (source, reason, verdict = 'missing') => fail(
      'CLASSIFICATION_INCOMPLETE',
      '计划分级未允许派发（dispatchAllowed !== true），补齐分类/验收后重新提案。',
      {
        dispatchAllowed: false,
        needsCompletion: isPlainRecord(source) && Object.hasOwn(source, 'needsCompletion')
          ? source.needsCompletion === true
          : false,
        reason,
        dispatchVerdict: verdict,
        classification: compact(source || {}),
      }
    );

    const provider = typeof getDispatchEvidence === 'function' ? getDispatchEvidence : null;
    // R11-I1 移交 ①：准入已开时证据源必须由宿主注入。缺失就拒批，绝不落到卡上自报结论
    // 或 legacy 放行分支——否则准入一开，伪造卡反而比接入证据源更容易过。
    if (admissionEnabled && !provider) {
      return fail(
        'CLASSIFICATION_INCOMPLETE',
        '准入已开启但宿主未接入分级证据源，拒绝派发。',
        { reason: 'EVIDENCE_PROVIDER_MISSING', dispatchAllowed: false }
      );
    }
    if (!provider) {
      const cardSide = isPlainRecord(card && card.classification) ? card.classification : null;
      if (cardSide && typeof cardSide.dispatchAllowed === 'boolean') {
        if (cardSide.dispatchAllowed !== true) {
          return notAllowed(cardSide, 'DISPATCH_NOT_ALLOWED', cardSide.dispatchAllowed === false ? 'explicit-false' : 'not-true');
        }
        return { ok: true, classification: compact(cardSide), evidenceSource: 'card' };
      }
      return { ok: true, classification: cardSide ? compact(cardSide) : null, evidenceSource: 'legacy' };
    }

    let evidence = null;
    try {
      evidence = provider({
        spaceId,
        planId: card.planId,
        revision: card.revision,
        bindingEpoch: card.bindingEpoch ?? null,
        modeRevision: card.modeRevision ?? null,
        binding,
        modeState,
      });
    } catch (err) {
      return fail('CLASSIFICATION_INCOMPLETE', `宿主分级证据读取失败：${err && err.message ? err.message : String(err)}`, {
        reason: 'EVIDENCE_UNAVAILABLE',
      });
    }
    if (!isPlainRecord(evidence)) {
      return fail('CLASSIFICATION_INCOMPLETE', '宿主没有给出可用的分级证据，拒绝派发。', { reason: 'EVIDENCE_UNAVAILABLE' });
    }
    // R11-I2F ①：证据必须绑定同一张卡与同一作用域——五个自有字段（spaceId/planId/revision/
    // bindingEpoch/modeRevision）**全部必须存在**且与当前作用域精确相等。缺任一项即「证据无法
    // 证明自己属于这张卡」，按作用域不符拒；跳过 undefined 的写法等于给旧证据开口子。
    // R11-I2G：必须用 Object.hasOwn 确认是**自有属性**——原型链继承来的字段（Object.create({...})
    // 之类）不算提供，否则外部对象能借自定义原型伪造整份作用域。自有但值是 undefined 仍算缺项。
    // modeRevision 允许 0（合法值），精确相等比较不看真假。
    const expectedScope = {
      spaceId: spaceId ?? null,
      planId: card.planId,
      revision: card.revision,
      bindingEpoch: card.bindingEpoch ?? null,
      modeRevision: card.modeRevision ?? null,
    };
    const missingFields = [];
    const mismatchedFields = [];
    for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {
      if (!Object.hasOwn(evidence, field) || evidence[field] === undefined) {
        missingFields.push(field);
        continue;
      }
      if (evidence[field] !== expectedScope[field]) mismatchedFields.push(field);
    }
    if (missingFields.length > 0 || mismatchedFields.length > 0) {
      const parts = [];
      if (missingFields.length > 0) parts.push(`缺 ${missingFields.join('、')}`);
      if (mismatchedFields.length > 0) parts.push(`不符 ${mismatchedFields.join('、')}`);
      return fail('CLASSIFICATION_INCOMPLETE', `分级证据与当前计划卡作用域不一致（${parts.join('；')}），拒绝派发。`, {
        reason: 'EVIDENCE_SCOPE_MISMATCH',
        missingFields,
        mismatchedFields,
        expectedScope,
        evidenceScope: {
          spaceId: evidence.spaceId === undefined ? null : evidence.spaceId,
          planId: evidence.planId === undefined ? null : evidence.planId,
          revision: evidence.revision === undefined ? null : evidence.revision,
          bindingEpoch: evidence.bindingEpoch === undefined ? null : evidence.bindingEpoch,
          modeRevision: evidence.modeRevision === undefined ? null : evidence.modeRevision,
        },
      });
    }
    // R11-I2G：结论也必须是自有属性——继承来的 dispatchAllowed:true 不算宿主结论。
    if (!Object.hasOwn(evidence, 'dispatchAllowed') || evidence.dispatchAllowed !== true) {
      // R11-I1F ②：只有「证据明确写了 false」才算与可信提案矛盾；缺字段/非 true 仍是证据不完整。
      const verdict = !Object.hasOwn(evidence, 'dispatchAllowed')
        ? 'missing'
        : (evidence.dispatchAllowed === false ? 'explicit-false' : 'not-true');
      return notAllowed(evidence, 'DISPATCH_NOT_ALLOWED', verdict);
    }
    return { ok: true, classification: compact(evidence), evidenceSource: 'host' };
  }

  // R11-I2 ①：运行认领。键 = spaceId+bindingEpoch+modeRevision+planId+revision；
  // 同一版计划（planId+revision）无论作用域如何都只能认领一次，已认领即 STALE_REVISION。
  function planRunKey(card) {
    return JSON.stringify([
      spaceId ?? null,
      card.bindingEpoch ?? null,
      card.modeRevision ?? null,
      card.planId,
      card.revision,
    ]);
  }

  function planRunState() {
    return [...planRuns.values()]
      .map((r) => ({ ...r }))
      .sort((a, b) => (a.claimedAt - b.claimedAt) || String(a.claimId).localeCompare(String(b.claimId)));
  }

  function findPlanRun({ claimId, planId, revision } = {}) {
    if (claimId) {
      for (const rec of planRuns.values()) if (rec.claimId === claimId) return rec;
      return null;
    }
    if (!planId) return null;
    for (const rec of planRuns.values()) {
      if (rec.planId === planId && (revision === undefined || rec.revision === revision)) return rec;
    }
    return null;
  }

  function claimPlanRun(card) {
    const claimKey = planRunKey(card);
    const existing = planRuns.get(claimKey) || findPlanRun({ planId: card.planId, revision: card.revision });
    if (existing) {
      return fail(
        'STALE_REVISION',
        existing.state === 'dispatched'
          ? '这一版计划已经派发过运行，第二次点击不再启动写手；请等首轮结果或改 modeRevision 重提。'
          : '这一版计划已被另一个窗口认领、正在派发；第二次点击不再启动写手。',
        {
          duplicate: true,
          staleRevision: true,
          runStarted: existing.state === 'dispatched',
          claimId: existing.claimId,
          claimKey: existing.claimKey,
          claimedAt: existing.claimedAt,
        }
      );
    }
    const record = {
      claimId: `rsclaim-${now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      claimKey,
      spaceId: spaceId ?? null,
      planId: card.planId,
      revision: card.revision,
      bindingEpoch: card.bindingEpoch ?? null,
      modeRevision: card.modeRevision ?? null,
      state: 'claimed',
      claimedAt: now(),
      startedAt: null,
    };
    planRuns.set(claimKey, record);
    return { ok: true, claimId: record.claimId, claimKey, claim: { ...record } };
  }

  // 宿主真正启动写手时调用一次；第二次调用只报「已派发」，绝不重复启动。
  /**
   * R11-I4（I2R ①）：派发前的四项复验。
   * 过去只要认领记录还在就能推到 dispatched——已批卡被后来的提案/模式变更清掉、
   * 群绑定换了目录、协作模式改了修订号，都照样启动写手。这里把「这单到底是哪一单」
   * 重新对一遍：已批卡 ↔ 认领记录 ↔ 当前绑定 ↔ 当前模式，任何一项对不上就不许启动。
   */
  function verifyDispatchPreconditions(rec) {
    const binding = getBinding();
    if (!binding) {
      return fail('STALE_CONTEXT', '当前未绑定有效项目目录，拒绝启动写手。', {
        reason: 'DISPATCH_BINDING_MISSING',
        claimId: rec.claimId,
      });
    }
    const modeState = currentModeState();
    const modeCheck = isRoleSplitAllowedInMode(modeState.mode);
    if (!modeCheck.ok) {
      return fail('STALE_CONTEXT', '当前协作模式不允许分工派发，拒绝启动写手。', {
        reason: 'DISPATCH_MODE_NOT_ALLOWED',
        mode: modeState.mode,
        claimId: rec.claimId,
      });
    }
    const mismatched = [];
    if (rec.bindingEpoch !== (binding.bindingEpoch ?? 0)) mismatched.push('bindingEpoch');
    if (rec.modeRevision !== modeState.modeRevision) mismatched.push('modeRevision');
    const card = approvedPlanCard;
    if (!card) {
      mismatched.push('approvedPlanCard');
    } else {
      if (card.planId !== rec.planId || card.revision !== rec.revision) mismatched.push('planId');
      if ((card.bindingEpoch ?? 0) !== (binding.bindingEpoch ?? 0)) mismatched.push('cardBindingEpoch');
      if (card.modeRevision !== modeState.modeRevision) mismatched.push('cardModeRevision');
      const claimOnCard = isPlainRecord(card.claim) && typeof card.claim.claimId === 'string' ? card.claim.claimId : null;
      if (claimOnCard && claimOnCard !== rec.claimId) mismatched.push('claimId');
      if (planRunKey(card) !== rec.claimKey) mismatched.push('claimKey');
    }
    if (mismatched.length > 0) {
      return fail('STALE_CONTEXT', `派发前复验失败（${mismatched.join('、')} 与当前已批卡/绑定/模式不一致），拒绝启动写手。`, {
        reason: 'DISPATCH_CONTEXT_MISMATCH',
        mismatched,
        claimId: rec.claimId,
        claimKey: rec.claimKey,
        expected: { bindingEpoch: binding.bindingEpoch ?? 0, modeRevision: modeState.modeRevision },
        claim: { bindingEpoch: rec.bindingEpoch, modeRevision: rec.modeRevision, planId: rec.planId, revision: rec.revision },
      });
    }
    return { ok: true };
  }

  function markPlanDispatched({ planId, revision, claimId } = {}) {
    const rec = findPlanRun({ claimId, planId, revision });
    if (rec && claimId && (planId !== undefined || revision !== undefined)) {
      // R11-I4F ④：命中 claimId 只是「这单存在」，不证明调用方点的是这一单。
      // 过去传了 claimId 就完全忽略调用参数里的 planId/revision，拿一张有效认领记录
      // 配错计划/修订也能推进到 dispatched。两处都必须逐字相等。
      const mismatched = [];
      if (planId !== undefined && planId !== rec.planId) mismatched.push('planId');
      if (revision !== undefined && revision !== rec.revision) mismatched.push('revision');
      if (mismatched.length > 0) {
        return fail('STALE_CONTEXT', `派发参数与认领记录不一致（${mismatched.join('、')}），拒绝启动写手。`, {
          reason: 'DISPATCH_CLAIM_ARGUMENT_MISMATCH',
          mismatched,
          claimId: rec.claimId,
          expected: { planId: rec.planId, revision: rec.revision },
          received: { planId: planId ?? null, revision: revision ?? null },
        });
      }
    }
    if (!rec) {
      return fail('STALE_REVISION', '没有对应的运行认领记录，拒绝启动写手。', {
        duplicate: false,
        runStarted: false,
        claimId: claimId || null,
      });
    }
    // 已派发过的第二窗只报状态，不做上下文复验（它没有要启动的东西）。
    if (rec.state !== 'dispatched') {
      const pre = verifyDispatchPreconditions(rec);
      if (!pre.ok) return pre;
    }
    if (rec.state === 'dispatched') {
      return fail('STALE_REVISION', '这次运行已经派发过，不再二次启动写手。', {
        duplicate: true,
        runStarted: true,
        claimId: rec.claimId,
        claimKey: rec.claimKey,
        planId: rec.planId,
        revision: rec.revision,
      });
    }
    rec.state = 'dispatched';
    rec.startedAt = now();
    return {
      ok: true,
      dispatched: true,
      claimId: rec.claimId,
      claimKey: rec.claimKey,
      planId: rec.planId,
      revision: rec.revision,
      planRun: { ...rec },
    };
  }

  // R11-GF P1-2：准入范围只认宿主配置。渲染进程提交的 requiredAdapters 不再参与判定
  // （白名单也会先把它拒掉），否则「少报一项」就能跳过已失配适配器直接出卡。
  function hostRequiredAdapters() {
    const cfg = typeof getAdmissionConfig === 'function' ? getAdmissionConfig() : getAdmissionConfig;
    if (cfg && Array.isArray(cfg.requiredAdapters) && cfg.requiredAdapters.length > 0) {
      return cfg.requiredAdapters;
    }
    return [];
  }

  function checkAdmission(_payload) {
    return gate.evaluate({
      autonomyEventsV2: Boolean(typeof isAutonomyV2Enabled === 'function' ? isAutonomyV2Enabled() : false),
      requiredAdapters: hostRequiredAdapters(),
    });
  }

  function admissionSummary(admission) {
    const verified = admission && admission.verifiedAdapters && isPlainRecord(admission.verifiedAdapters)
      ? Object.keys(admission.verifiedAdapters).sort()
      : [];
    const checked = admission && Array.isArray(admission.checkedAdapters)
      ? admission.checkedAdapters.slice().sort()
      : [];
    return {
      ok: Boolean(admission && admission.ok),
      code: admission && !admission.ok ? (admission.code || admission.error || null) : null,
      verifiedAdapterIds: verified,
      checkedAdapterIds: checked,
    };
  }

  function snapshotState() {
    const cfg = typeof getAdmissionConfig === 'function' ? getAdmissionConfig() : getAdmissionConfig;
    const admission = cfg ? checkAdmission({}) : { ok: false, code: 'ADMISSION_RECORD_MISSING' };
    return {
      enabled: Boolean(admission && admission.ok),
      admissionCode: admission && !admission.ok ? admission.code : null,
      admission: admissionSummary(admission),
      pendingPlanCard: pendingPlanCard ? structuredClone(pendingPlanCard) : null,
      approvedPlanCard: approvedPlanCard ? structuredClone(approvedPlanCard) : null,
      pendingDeltaCard: pendingDeltaCard ? structuredClone(pendingDeltaCard) : null,
      pendingMergeCard: pendingMergeCard ? structuredClone(pendingMergeCard) : null,
      lastPublishState: lastPublishState ? structuredClone(lastPublishState) : null,
      lastLockError: lastLockError ? structuredClone(lastLockError) : null,
      // R11-I2 ①：运行认领台账（一版计划一条，dispatched 即写手已启动）。
      planRun: approvedPlanCard && approvedPlanCard.claim ? structuredClone(approvedPlanCard.claim) : null,
      planRuns: planRunState(),
    };
  }

  function emitUpdate() {
    try {
      onEvent({ type: 'role-split-updated', spaceId, roleSplit: snapshotState() });
    } catch (_) {}
  }

  function getState() {
    return snapshotState();
  }

  /**
   * R11-GF3 ②：差额卡与「暂存时那张已批准计划」绑死。
   * 计划一换（新提案 / 新批准计划），旧差额卡立刻盖上失效标记：卡不删（老板要看得到为什么失效），
   * 但批准时一律 STALE_DELTA，绝不把旧计划的扩权差额记到新计划账上。
   */
  function markDeltaCardStale(reason, planId, planRevision) {
    if (!pendingDeltaCard) return;
    if (pendingDeltaCard.planId === planId && pendingDeltaCard.planRevision === planRevision) return;
    pendingDeltaCard.invalidated = {
      reason,
      currentPlanId: planId || null,
      currentPlanRevision: Number.isInteger(planRevision) ? planRevision : null,
      invalidatedAt: now(),
    };
  }

  function invalidatePendingOnModeChange(nextMode, nextModeRevision) {
    pendingPlanCard = null;
    pendingDeltaCard = null;
    pendingMergeCard = null;
    lastMergeCard = null;
    if (nextMode === 'independent') {
      approvedPlanCard = null;
    }
    emitUpdate({ nextMode, nextModeRevision });
  }

  function proposePlan(payload = {}) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'propose');
    if (!ipcCheck.ok) return ipcCheck;

    const modeState = currentModeState();
    const modeCheck = isRoleSplitAllowedInMode(modeState.mode);
    if (!modeCheck.ok) return fail(modeCheck.error, modeCheck.detail);

    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');

    const admission = checkAdmission(payload);
    if (!admission.ok) return admission;

    const planId = `rsplan-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const revision = 1;
    const normalizedTasks = normalizeRoleSplitTasks(payload.tasks);
    if (!normalizedTasks.ok) return normalizedTasks;
    // R11-GF P1-1：预算（含必需验收预留）一律由宿主按任务体量推导，payload 里的数字不参与。
    const hostBudget = deriveRoleSplitBudget(normalizedTasks.tasks);

    // R11-I1：分级 / 选角 / 适配器证据只从宿主证据源重算；payload 里已无可传字段。
    const trusted = readTrustedProposal({
      binding,
      modeState,
      tasks: normalizedTasks.tasks,
      goal: typeof payload.goal === 'string' ? payload.goal.trim() : '',
    });
    if (!trusted.ok) return trusted;
    const trustedProposal = trusted.trusted;
    const classification = trustedProposal ? trustedProposal.classification : null;

    pendingPlanCard = {
      planId,
      revision,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      mode: modeState.mode,
      modeRevision: modeState.modeRevision,
      goal: typeof payload.goal === 'string' ? payload.goal.trim() : '',
      tier: classification ? classification.tier : 'role_split',
      // R11-I2 ①：卡上存宿主分类摘要（含 dispatchAllowed），批准时据此判定能否占运行槽。
      // 这是宿主算出来的结论，不是渲染进程回传的字段。
      classification: classification ? {
        policyVersion: classification.policyVersion,
        tier: classification.tier,
        fastTrackKind: classification.fastTrackKind,
        dispatchAllowed: classification.dispatchAllowed === true,
        needsCompletion: classification.needsCompletion === true,
        requiresSerialByOpaqueDependency: classification.requiresSerialByOpaqueDependency === true,
      } : null,
      tasks: normalizedTasks.tasks,
      budget: hostBudget,
      implVersion: admission.implVersion,
      acceptanceReportSha256: admission.acceptanceReportSha256,
      verifiedAdapters: admission.verifiedAdapters,
      admissionSummary: admissionSummary(admission),
      // R11-I1：卡上只存证据指纹与冻结的选角，证据本体留在宿主；批准时按同一指纹复验。
      proposalEvidenceFingerprint: trustedProposal ? trustedProposal.evidenceFingerprint : null,
      vendorSelection: trustedProposal && trustedProposal.selection
        ? {
          writers: trustedProposal.selection.writers,
          testers: trustedProposal.selection.testers,
          reviewers: trustedProposal.selection.reviewers,
          contributors: trustedProposal.selection.contributors,
        }
        : null,
      vendorSelectionFingerprint: trustedProposal && trustedProposal.selection
        ? trustedProposal.selection.fingerprint
        : null,
      adapterEvidenceFingerprint: trustedProposal && trustedProposal.adapterEvidence
        ? trustedProposal.adapterEvidence.fingerprint
        : null,
      // R11-I4：选角指纹与实装指纹必须指向同一批工具；这份绑定指纹批准时按同一算法复验。
      selectionAdapterBindingFingerprint: trustedProposal && trustedProposal.selectionAdapterBinding
        ? trustedProposal.selectionAdapterBinding.fingerprint
        : null,
      createdAt: now(),
    };
    // R11-GF3 ②：新提案等于换计划，旧差额卡必须失效（否则会把旧计划的差额批进新计划）。
    markDeltaCardStale('PLAN_REPLACED', pendingPlanCard.planId, pendingPlanCard.revision);
    emitUpdate();
    return { ok: true, card: structuredClone(pendingPlanCard) };
  }

  function approvePlan(payload = {}, actor = null) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'approvePlan');
    if (!ipcCheck.ok) return ipcCheck;
    if (!actor || actor.role !== 'owner') {
      return fail('INVALID_ACTOR', '只有老板（owner）能批准分工确认卡。');
    }
    const modeState = currentModeState();
    const modeCheck = isRoleSplitAllowedInMode(modeState.mode);
    if (!modeCheck.ok) return fail(modeCheck.error, modeCheck.detail);

    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');

    const admission = checkAdmission(payload);
    if (!admission.ok) return admission;

    if (!pendingPlanCard || pendingPlanCard.planId !== payload.planId || pendingPlanCard.revision !== payload.revision) {
      // R11-I2 ①：卡已经不在了，但如果这一版计划已经认领过运行，必须把占位 claim 报出来，
      // 否则第二次点击只会看到「卡不存在」，界面分不清「过期」和「已被另一窗派发」。
      const priorClaim = findPlanRun({ planId: payload.planId, revision: payload.revision });
      if (priorClaim) {
        return fail(
          'STALE_REVISION',
          priorClaim.state === 'dispatched'
            ? '这一版计划已经派发过运行，第二次点击不再启动写手；请等首轮结果或改 modeRevision 重提。'
            : '这一版计划已被另一个窗口认领、正在派发；第二次点击不再启动写手。',
          {
            duplicate: true,
            staleRevision: true,
            runStarted: priorClaim.state === 'dispatched',
            claimId: priorClaim.claimId,
            claimKey: priorClaim.claimKey,
            claimedAt: priorClaim.claimedAt,
          }
        );
      }
      return fail('STALE_REVISION', '分工确认卡不存在或版本已过期。');
    }
    if (payload.expectedModeRevision !== undefined && payload.expectedModeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '协作模式已变化，请刷新确认卡后再派发。');
    }
    if (pendingPlanCard.bindingEpoch !== (binding.bindingEpoch ?? 0) || pendingPlanCard.modeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '群绑定或协作模式已变化，旧确认卡已失效。');
    }

    // R11-GF P1-1：批准不是「照抄提案数字」，而是按已批准任务清单**重算整块预算**再核对。
    // 卡上的预算只要和宿主口径对不上，就说明卡本身不可信（被改写、或提案时用的是旧口径），
    // 一律拒批并要求重新提案——不静默覆盖，否则缺口会被悄悄吸收进下一次发布。
    const approvedTasks = Array.isArray(pendingPlanCard.tasks) ? pendingPlanCard.tasks : [];
    const hostBudget = deriveRoleSplitBudget(approvedTasks);
    const cardBudget = pendingPlanCard.budget || null;
    const cardNumbers = {
      estimatedCalls: cardBudget && Number.isInteger(cardBudget.estimatedCalls) ? cardBudget.estimatedCalls : null,
      maxCalls: cardBudget && Number.isInteger(cardBudget.maxCalls) ? cardBudget.maxCalls : null,
      acceptanceCalls: cardBudget && cardBudget.acceptanceReserve && Number.isInteger(cardBudget.acceptanceReserve.calls)
        ? cardBudget.acceptanceReserve.calls
        : null,
    };
    const budgetMatches = cardNumbers.estimatedCalls === hostBudget.estimatedCalls
      && cardNumbers.maxCalls === hostBudget.maxCalls
      && cardNumbers.acceptanceCalls === hostBudget.acceptanceReserve.calls;
    if (!budgetMatches) {
      return fail(
        'BUDGET_MISMATCH',
        `分工确认卡预算与宿主口径不一致（卡：预估 ${cardNumbers.estimatedCalls ?? 'missing'} / 上限 ${cardNumbers.maxCalls ?? 'missing'} / 验收预留 ${cardNumbers.acceptanceCalls ?? 'missing'}；宿主：预估 ${hostBudget.estimatedCalls} / 上限 ${hostBudget.maxCalls} / 验收预留 ${hostBudget.acceptanceReserve.calls}），拒绝批准，请重新提案。`,
        {
          cardBudget: cardNumbers,
          hostBudget: {
            estimatedCalls: hostBudget.estimatedCalls,
            maxCalls: hostBudget.maxCalls,
            acceptanceCalls: hostBudget.acceptanceReserve.calls,
          },
        }
      );
    }

    // R11-GF2 P1：卡面展示的调用上限必须随批准回传，且与宿主复算值逐字相等。
    // 缺字段、非整数、数字对不上 —— 都说明「老板点的按钮」和「卡上写的上限」不是同一个数，
    // 一律 BUDGET_MISMATCH 拒批，不允许宿主静默按自己的数批准。
    const echoedMaxCalls = payload.maxCalls;
    if (!Number.isSafeInteger(echoedMaxCalls) || echoedMaxCalls !== hostBudget.maxCalls) {
      return fail(
        'BUDGET_MISMATCH',
        `批准回传的调用上限（${Number.isSafeInteger(echoedMaxCalls) ? echoedMaxCalls : 'missing'}）与卡面/宿主复算上限 ${hostBudget.maxCalls} 不一致，拒绝批准，请刷新确认卡后重试。`,
        {
          approvedMaxCalls: Number.isSafeInteger(echoedMaxCalls) ? echoedMaxCalls : null,
          cardMaxCalls: cardNumbers.maxCalls,
          hostMaxCalls: hostBudget.maxCalls,
        }
      );
    }

    // R11-I1F ①：批准必须建立在可信提案之上。准入固定开启，卡上必须同时有提案指纹与
    // 宿主分类；批准时必须有可信提案证据源复算。只接一个返回 true 的 getDispatchEvidence
    // 就放行，等于把结论权交回单一布尔源——卡上没有宿主提案证据一律拒批。
    if (!pendingPlanCard.proposalEvidenceFingerprint || !isPlainRecord(pendingPlanCard.classification)) {
      return fail('CLASSIFICATION_INCOMPLETE', '计划卡没有宿主可信提案证据（指纹或分级缺失），禁止批准，请让宿主重新提案。', {
        reason: 'PROPOSAL_EVIDENCE_MISSING',
      });
    }
    if (typeof getTrustedProposal !== 'function') {
      return fail('CLASSIFICATION_INCOMPLETE', '准入已开启但批准时没有可信提案证据源，拒绝批准。', {
        reason: 'TRUSTED_PROPOSAL_PROVIDER_MISSING',
      });
    }
    const rechecked = readTrustedProposal({
      binding,
      modeState,
      tasks: pendingPlanCard.tasks,
      goal: pendingPlanCard.goal,
    });
    if (!rechecked.ok) return rechecked;
    const trustedRecheck = rechecked.trusted;
    if (!trustedRecheck || !isPlainRecord(trustedRecheck.classification)) {
      return fail('CLASSIFICATION_INCOMPLETE', '宿主没有复算出可用的可信分级，拒绝批准。', {
        reason: 'PROPOSAL_EVIDENCE_MISSING',
      });
    }
    if (trustedRecheck.evidenceFingerprint !== pendingPlanCard.proposalEvidenceFingerprint) {
      return fail('STALE_REVISION', '提案证据已变化，计划卡作废，请重新提案。', {
        reason: 'PROPOSAL_EVIDENCE_CHANGED',
      });
    }
    // R11-I4F ②：选角与实装两组证据**必须成对存在**。过去两侧指纹可以同时为 null，
    // 于是「宿主根本没采选角/适配器证据」和「采了但一致」在批准侧长得一模一样，
    // 缺口就这样被静默放过。现在任一侧缺一项就拒，缺什么逐项列出来。
    const cardGroups = {
      vendorSelectionFingerprint: typeof pendingPlanCard.vendorSelectionFingerprint === 'string'
        && pendingPlanCard.vendorSelectionFingerprint ? pendingPlanCard.vendorSelectionFingerprint : null,
      adapterEvidenceFingerprint: typeof pendingPlanCard.adapterEvidenceFingerprint === 'string'
        && pendingPlanCard.adapterEvidenceFingerprint ? pendingPlanCard.adapterEvidenceFingerprint : null,
    };
    const freshGroups = {
      vendorSelectionFingerprint: trustedRecheck.selection && typeof trustedRecheck.selection.fingerprint === 'string'
        && trustedRecheck.selection.fingerprint ? trustedRecheck.selection.fingerprint : null,
      adapterEvidenceFingerprint: trustedRecheck.adapterEvidence
        && typeof trustedRecheck.adapterEvidence.fingerprint === 'string' && trustedRecheck.adapterEvidence.fingerprint
        ? trustedRecheck.adapterEvidence.fingerprint
        : null,
    };
    const missingGroups = [];
    if (!cardGroups.vendorSelectionFingerprint) missingGroups.push('card.vendorSelectionFingerprint');
    if (!cardGroups.adapterEvidenceFingerprint) missingGroups.push('card.adapterEvidenceFingerprint');
    if (!freshGroups.vendorSelectionFingerprint) missingGroups.push('fresh.vendorSelection');
    if (!freshGroups.adapterEvidenceFingerprint) missingGroups.push('fresh.adapterEvidence');
    if (missingGroups.length > 0) {
      return fail('SELECTION_ADAPTER_UNBOUND', `选角与实装适配器证据必须两组齐全（缺：${missingGroups.join('、')}），拒绝批准，请让宿主重新提案。`, {
        reason: 'SELECTION_ADAPTER_EVIDENCE_MISSING',
        missing: missingGroups,
      });
    }

    // R11-I4（I1R ② / I1GR ②）：单侧证据、或绑定关系变了，都不许批。
    // 顺序放在「两侧指纹各自比对」之前：缺一侧时先报「没绑上」，不把它混成泛泛的
    // *_EVIDENCE_CHANGED——复核要能一眼分清「证据变了」还是「根本没成对」。
    // 选角与实装清单必须成对出现（卡上有绑定指纹 ⇔ 复算也有），且按同一算法算出的指纹相等。
    const cardBindingFingerprint = typeof pendingPlanCard.selectionAdapterBindingFingerprint === 'string'
      && pendingPlanCard.selectionAdapterBindingFingerprint
      ? pendingPlanCard.selectionAdapterBindingFingerprint
      : null;
    const freshBinding = trustedRecheck.selectionAdapterBinding || null;
    const freshBindingFingerprint = freshBinding && typeof freshBinding.fingerprint === 'string'
      ? freshBinding.fingerprint
      : null;
    if (!cardBindingFingerprint && freshBindingFingerprint) {
      return fail('SELECTION_ADAPTER_UNBOUND', '提案时没有把选角与实装适配器绑定，复算却给出了绑定关系，计划卡作废，请重新提案。', {
        reason: 'SELECTION_ADAPTER_BINDING_MISSING_ON_CARD',
      });
    }
    if (cardBindingFingerprint && !freshBindingFingerprint) {
      return fail('SELECTION_ADAPTER_UNBOUND', '卡上绑定了选角与实装适配器，复算却缺一份证据，拒绝批准。', {
        reason: 'SELECTION_ADAPTER_BINDING_EVIDENCE_MISSING',
      });
    }
    if (cardBindingFingerprint && freshBindingFingerprint && cardBindingFingerprint !== freshBindingFingerprint) {
      return fail('SELECTION_ADAPTER_MISMATCH', '选角与实装适配器的绑定关系已变化，计划卡作废，请重新提案。', {
        reason: 'SELECTION_ADAPTER_BINDING_CHANGED',
        cardBindingFingerprint,
        freshBindingFingerprint,
      });
    }
    if (pendingPlanCard.vendorSelectionFingerprint
      && (!trustedRecheck.selection || trustedRecheck.selection.fingerprint !== pendingPlanCard.vendorSelectionFingerprint)) {
      return fail('STALE_REVISION', '选角证据已变化，计划卡作废，请重新提案。', {
        reason: 'VENDOR_SELECTION_CHANGED',
      });
    }
    if (pendingPlanCard.adapterEvidenceFingerprint
      && (!trustedRecheck.adapterEvidence
        || trustedRecheck.adapterEvidence.fingerprint !== pendingPlanCard.adapterEvidenceFingerprint)) {
      return fail('STALE_REVISION', '适配器证据已变化，计划卡作废，请重新提案。', {
        reason: 'ADAPTER_EVIDENCE_CHANGED',
      });
    }
    const cardDispatch = pendingPlanCard.classification.dispatchAllowed === true;
    const freshDispatch = trustedRecheck.classification.dispatchAllowed === true;
    if (cardDispatch !== freshDispatch) {
      return fail('STALE_REVISION', '分级结论已变化，计划卡作废，请重新提案。', {
        reason: 'CLASSIFICATION_CHANGED',
      });
    }

    // R11-I2 ①：顺序固定为「分级证据 → 原子认领 → 写已批状态」。
    // 证据不足或已被另一窗认领时，既不写已批状态也不占运行槽，待批卡原样留着刷新后可重试。
    const dispatchGate = resolvePlanDispatchGate(pendingPlanCard, binding, modeState, { admissionEnabled: true });
    const dispatchExplicitlyAllowed = dispatchGate.ok === true
      && isPlainRecord(dispatchGate.classification)
      && dispatchGate.classification.dispatchAllowed === true;

    // R11-I1G ④：反向矛盾也要报冲突码。可信复算说不行、派发证据明确说行，同样不批不认领；
    // 先读派发证据再决定归因，不能一律落成 DISPATCH_NOT_ALLOWED 把矛盾藏起来。
    if (!freshDispatch && dispatchExplicitlyAllowed) {
      return fail('CLASSIFICATION_CONFLICT', '可信提案与派发证据结论冲突：复算拒绝派发，派发证据允许。', {
        reason: 'DISPATCH_EVIDENCE_CONFLICT',
        trustedDispatchAllowed: false,
        dispatchAllowed: true,
        dispatchClassification: dispatchGate.classification,
        classification: trustedRecheck.classification,
      });
    }
    // R11-I1F ②：重算结论必须为 true。批准证据与提案分级任何一方说「不许派发」都不能过；
    // 一方 true 一方 false 属于跨源矛盾，用冲突码而不是静默采信任一侧。
    if (!freshDispatch) {
      return fail('CLASSIFICATION_INCOMPLETE', '重算的可信分级未允许派发（dispatchAllowed !== true），补齐分类/验收后重新提案。', {
        reason: 'DISPATCH_NOT_ALLOWED',
        dispatchAllowed: false,
        needsCompletion: trustedRecheck.classification.needsCompletion === true,
        classification: trustedRecheck.classification,
        dispatchVerdict: dispatchGate.dispatchVerdict || null,
      });
    }
    if (!dispatchGate.ok) {
      // R11-I1F ②：可信提案说可以派发、派发证据却说不行，不能挑一个信的。
      if (dispatchGate.reason === 'DISPATCH_NOT_ALLOWED' && dispatchGate.dispatchVerdict === 'explicit-false') {
        return fail('CLASSIFICATION_CONFLICT', '可信提案与派发证据结论冲突：提案允许派发，派发证据拒绝。', {
          reason: 'DISPATCH_EVIDENCE_CONFLICT',
          trustedDispatchAllowed: true,
          dispatchAllowed: false,
          dispatchClassification: dispatchGate.classification || null,
        });
      }
      return dispatchGate;
    }
    if (dispatchGate.classification && dispatchGate.classification.dispatchAllowed !== true) {
      return fail('CLASSIFICATION_CONFLICT', '派发证据没有给出明确的允许结论，与已批准的可信提案冲突。', {
        reason: 'DISPATCH_EVIDENCE_CONFLICT',
        trustedDispatchAllowed: true,
        dispatchAllowed: dispatchGate.classification.dispatchAllowed,
      });
    }
    const runClaim = claimPlanRun(pendingPlanCard);
    if (!runClaim.ok) return runClaim;

    approvedPlanCard = {
      ...structuredClone(pendingPlanCard),
      budget: hostBudget,
      approvalEcho: { maxCalls: echoedMaxCalls },
      // R11-I2 ①：卡上带认领标识；宿主启动写手时调 markPlanDispatched 推到 dispatched。
      claim: {
        claimId: runClaim.claimId,
        claimKey: runClaim.claimKey,
        state: 'claimed',
        claimedAt: runClaim.claim.claimedAt,
      },
      dispatchEvidence: dispatchGate.classification
        ? { ...dispatchGate.classification, source: dispatchGate.evidenceSource }
        : null,
      approvedAt: now(),
      approvedBy: actor.id || 'owner',
    };
    pendingPlanCard = null;
    // R11-GF3 ②：批准了另一张计划，则旧计划的差额卡同样失效。
    markDeltaCardStale('PLAN_REPLACED', approvedPlanCard.planId, approvedPlanCard.revision);
    emitUpdate();
    return {
      ok: true,
      card: structuredClone(approvedPlanCard),
      claimId: runClaim.claimId,
      claimKey: runClaim.claimKey,
      claimState: 'claimed',
    };
  }

  function stageDeltaCard({ delta, serialOrder, reason, recompute } = {}) {
    const binding = getBinding();
    const modeState = currentModeState();
    if (!approvedPlanCard || !binding) {
      return fail('NO_ACTIVE_PLAN', '没有已批准的分工计划，不能生成差额卡。');
    }
    const deltaCheck = validateRoleSplitDelta(delta);
    if (!deltaCheck.ok) return deltaCheck;
    const knownTaskIds = new Set((approvedPlanCard.tasks || []).map((t) => t && t.taskId).filter(Boolean));
    if (serialOrder !== undefined && !Array.isArray(serialOrder)) {
      return fail('INVALID_DELTA', 'serialOrder 必须是数组。');
    }
    const orderTasks = [];
    const orderSeen = new Set();
    for (const item of Array.isArray(serialOrder) ? serialOrder : []) {
      if (!isPlainRecord(item) || typeof item.taskId !== 'string' || !item.taskId.trim()) {
        return fail('INVALID_DELTA', 'serialOrder 里的任务必须是带 taskId 的对象。');
      }
      const taskId = item.taskId.trim();
      if (!knownTaskIds.has(taskId)) {
        return fail('INVALID_DELTA', `serialOrder 含未在已批准计划中的任务：${taskId}`);
      }
      // 同一任务在串行序列里出现两次 = 排序表本身不可执行，直接拒。
      if (orderSeen.has(taskId)) {
        return fail('INVALID_DELTA', `serialOrder 重复排列同一任务：${taskId}`, { taskId });
      }
      orderSeen.add(taskId);
      orderTasks.push({ ...item, taskId });
    }

    // R11-GF2 P2-4：差额必须是宿主 C1 复算的产物，逐项对上才允许暂存。
    const recomputeCheck = normalizeDeltaRecompute(recompute);
    if (!recomputeCheck.ok) return recomputeCheck;
    const host = recomputeCheck.value;
    const stagedPaths = [...new Set(deltaCheck.delta.addedPaths || [])].sort();
    const stagedContracts = [...new Set(deltaCheck.delta.addedContracts || [])].sort();
    const stagedCalls = deltaCheck.delta.addedCalls === undefined ? 0 : deltaCheck.delta.addedCalls;
    if (
      !sameStringList(stagedPaths, host.addedPaths)
      || !sameStringList(stagedContracts, host.addedContracts)
      || stagedCalls !== host.addedCalls
    ) {
      return fail(
        'DELTA_MISMATCH',
        '差额卡与宿主 C1 冻结复算不一致（按复算值逐项核对：路径/契约/新增调用），拒绝暂存。',
        {
          staged: { addedPaths: stagedPaths, addedContracts: stagedContracts, addedCalls: stagedCalls },
          host,
        }
      );
    }
    if (host.taskOrder && !sameStringList(orderTasks.map((t) => t.taskId), host.taskOrder)) {
      return fail(
        'DELTA_MISMATCH',
        '差额卡的串行排序与宿主 C1 复算的排序不一致，拒绝暂存。',
        { stagedOrder: orderTasks.map((t) => t.taskId), hostOrder: host.taskOrder }
      );
    }

    pendingDeltaCard = {
      deltaId: `rsdelta-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      revision: 1,
      planId: approvedPlanCard.planId,
      planRevision: approvedPlanCard.revision,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      modeRevision: modeState.modeRevision,
      reason: String(reason || 'C1 冻结复算检出新边扩权'),
      delta: deltaCheck.delta,
      serialOrder: orderTasks,
      hostRecompute: host,
      createdAt: now(),
    };
    emitUpdate();
    return { ok: true, deltaCard: structuredClone(pendingDeltaCard) };
  }

  function approveDelta(payload = {}, actor = null) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'approveDelta');
    if (!ipcCheck.ok) return ipcCheck;
    if (!actor || actor.role !== 'owner') {
      return fail('INVALID_ACTOR', '只有老板（owner）能批准差额卡。');
    }
    const modeState = currentModeState();
    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');
    const admission = checkAdmission(payload);
    if (!admission.ok) return admission;

    if (!pendingDeltaCard || pendingDeltaCard.deltaId !== payload.deltaId || pendingDeltaCard.revision !== payload.revision) {
      return fail('STALE_REVISION', '差额确认卡不存在或已过期。');
    }
    if (pendingDeltaCard.bindingEpoch !== (binding.bindingEpoch ?? 0) || pendingDeltaCard.modeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '绑定或协作模式已变化，差额卡已失效。');
    }
    // R11-GF3 ②：差额卡只对「暂存时那张已批准计划」有效。比较 planId 与修订号，
    // 对不上（计划被替换、或计划修订号已被别的差额推进过）= 旧卡，一律 STALE_DELTA。
    const currentApproved = approvedPlanCard;
    if (
      pendingDeltaCard.invalidated
      || !currentApproved
      || pendingDeltaCard.planId !== currentApproved.planId
      || pendingDeltaCard.planRevision !== currentApproved.revision
    ) {
      return fail(
        'STALE_DELTA',
        '差额卡对应的分工计划已被替换（planId / 修订号对不上），请按当前计划重新暂存差额卡。',
        {
          cardPlanId: pendingDeltaCard.planId || null,
          cardPlanRevision: Number.isInteger(pendingDeltaCard.planRevision) ? pendingDeltaCard.planRevision : null,
          currentPlanId: currentApproved ? currentApproved.planId : null,
          currentPlanRevision: currentApproved && Number.isInteger(currentApproved.revision) ? currentApproved.revision : null,
          invalidatedReason: pendingDeltaCard.invalidated ? pendingDeltaCard.invalidated.reason : null,
        }
      );
    }
    // 暂存时已与 C1 复算对齐；批准前再核一次卡内数字，卡被改写就批不了。
    const cardHost = pendingDeltaCard.hostRecompute || null;
    const cardDelta = pendingDeltaCard.delta || {};
    const cardPaths = [...new Set(cardDelta.addedPaths || [])].sort();
    const cardContracts = [...new Set(cardDelta.addedContracts || [])].sort();
    const cardCalls = cardDelta.addedCalls === undefined ? 0 : cardDelta.addedCalls;
    if (
      !cardHost
      || !sameStringList(cardPaths, cardHost.addedPaths || [])
      || !sameStringList(cardContracts, cardHost.addedContracts || [])
      || cardCalls !== (cardHost.addedCalls || 0)
    ) {
      return fail('DELTA_MISMATCH', '差额卡与宿主 C1 复算不再一致（卡面被改写），拒绝批准。');
    }

    const approved = {
      ...structuredClone(pendingDeltaCard),
      approvedAt: now(),
      approvedBy: actor.id || 'owner',
    };
    pendingDeltaCard = null;
    if (approvedPlanCard) {
      approvedPlanCard.revision += 1;
      approvedPlanCard.approvedDelta = approved;
    }
    emitUpdate();
    return { ok: true, deltaCard: approved };
  }

  function stageMergeCard(params = {}) {
    const binding = getBinding();
    const modeState = currentModeState();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');
    if (!approvedPlanCard) return fail('NO_ACTIVE_PLAN', '没有已批准的分工卡，禁止暂存合并卡。');

    // R11-I5A5（缺口 ③ / R9-DEL）：计划卡批准了 deletes 只是授予写手沙盒内的删除租约，
    // 合并发布到真实目录前仍必须走老板敏感项确认，绝不因计划卡已批准 deletes 而绕过。
    const mergedSensitiveOps = Array.isArray(params.sensitiveOps) ? params.sensitiveOps.map((s) => (isPlainRecord(s) ? { ...s } : s)) : [];
    const existingSensitiveKeys = new Set(trustedSensitiveOpKeys(mergedSensitiveOps).keys);
    const opsList = Array.isArray(params.ops) ? params.ops : [];
    for (const op of opsList) {
      if (!isPlainRecord(op)) continue;
      const opType = String(op.type || op.operation || op.op || '').trim().toLowerCase();
      const opPath = (typeof op.relPath === 'string' && op.relPath.trim())
        ? op.relPath.trim()
        : (typeof op.path === 'string' ? op.path.trim() : '');
      if (opType === 'delete' && opPath) {
        const delId = `delete:${opPath}`;
        if (!existingSensitiveKeys.has(delId) && !existingSensitiveKeys.has(opPath)) {
          mergedSensitiveOps.push({ id: delId, type: 'delete', path: opPath });
          existingSensitiveKeys.add(delId);
        }
      }
    }

    const card = createMergeConfirmationCard({
      ...params,
      sensitiveOps: mergedSensitiveOps,
      planCard: approvedPlanCard,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      modeRevision: modeState.modeRevision,
    });
    pendingMergeCard = card;
    emitUpdate();
    return { ok: true, mergeCard: structuredClone(card) };
  }

  /**
   * R11-GF4 ①：已结案合并卡的迟到回放。
   * 缓存里只有「原确认内容」的指纹，回放不是「看到卡号就发回执」：先重建首次那张卡与回执，
   * 重跑与首次完全相同的 validateMergeReceipt 门禁（敏感项、树散列、群作用域、绑定代次），
   * 再逐项比对原批准集合与指纹摘要；任一项对不上就按首次路径的拒绝码拒绝，绝不发回执。
   */
  function replaySettledMerge(payload, modeState, binding) {
    const rec = lastMergeCard || {};
    const missing = MERGE_REPLAY_FINGERPRINT_FIELDS.filter((f) => rec[f] === undefined || rec[f] === null);
    if (missing.length > 0 || !rec.confirmationDigest) {
      return fail(
        'STALE_REVISION',
        `合并回放记录缺少确认指纹（${missing.join(', ') || 'confirmationDigest'}），按过期处理，请重新暂存合并卡。`,
        { replay: true, missingFields: missing }
      );
    }
    if (rec.confirmationDigest !== mergeConfirmationDigest(rec)) {
      return fail('STALE_REVISION', '合并回放记录指纹对不上（缓存被改写），按过期处理，请重新暂存合并卡。', { replay: true });
    }
    // 绑定/群作用域变了：首次路径也拿不到这张卡，回放同样作废。
    if (rec.spaceId !== spaceId || rec.bindingEpoch !== (binding.bindingEpoch ?? 0)) {
      return fail('STALE_CONTEXT', '群绑定已变化，迟到的合并回执不再回放。', {
        replay: true,
        cachedSpaceId: rec.spaceId ?? null,
        currentSpaceId: spaceId ?? null,
        cachedBindingEpoch: rec.bindingEpoch ?? null,
        currentBindingEpoch: binding.bindingEpoch ?? 0,
      });
    }
    if (rec.modeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '协作模式已变化，迟到的合并回执不再回放。', {
        replay: true,
        cachedModeRevision: rec.modeRevision,
        currentModeRevision: modeState.modeRevision,
      });
    }
    // R11-I2 ②（GF4R P2）：迟到回放与首次共用严格解析——对象键、混合类型、空白串、
    // 卡外额外项与卡内缺项都在这里拒掉，绝不替调用方把 {id}/{path} 转成键。
    const requestedOpsCheck = parseApprovedSensitiveOps(payload.approvedSensitiveOps, rec.sensitiveOps);
    if (!requestedOpsCheck.ok) return { ...requestedOpsCheck, replay: true };
    const requestedOps = requestedOpsCheck.approvedSensitiveOps;
    const replayCard = {
      mergeCardId: rec.mergeCardId,
      mergeCardVersion: rec.mergeCardVersion,
      spaceId: rec.spaceId,
      bindingEpoch: rec.bindingEpoch,
      baselineTreeHash: rec.baselineTreeHash,
      finalTreeHash: rec.finalTreeHash,
      sensitiveOps: rec.sensitiveOps,
    };
    const replayReceipt = {
      approved: true,
      actor: 'owner',
      mergeCardId: rec.mergeCardId,
      mergeCardVersion: rec.mergeCardVersion,
      baselineTreeHash: rec.baselineTreeHash,
      finalTreeHash: rec.finalTreeHash,
      spaceId: rec.spaceId,
      bindingEpoch: rec.bindingEpoch,
      approvedSensitiveOps: requestedOps,
    };
    const receiptCheck = validateMergeReceipt({ mergeCard: replayCard, mergeReceipt: replayReceipt });
    if (!receiptCheck.ok) return { ...receiptCheck, replay: true };
    // 逐项一致：多批、少批、换键都不算「原确认」，一律按首次的敏感项拒绝码拒掉。
    if (!sameStringList(requestedOps, rec.approvedSensitiveOps)) {
      return fail('SENSITIVE_OP_UNAPPROVED', '迟到请求批准的敏感项与原确认不一致，不回放回执，请重新暂存合并卡。', {
        replay: true,
        requestedSensitiveOps: requestedOps,
        confirmedSensitiveOps: rec.approvedSensitiveOps.slice(),
      });
    }
    // R11-I2F ②：迟到回放是「只回原回执」的读操作。这里不许清 lastLockError，也不许改
    // lastPublishState / lastMergeCard / pendingMergeCard——否则一次幂等重放会把界面上的
    // 锁定错误（如 NOTHING_TO_UNLOCK）抹掉，制造「状态自己好了」的假象。
    return {
      ok: true,
      duplicate: true,
      replay: true,
      receipt: rec.receipt || null,
      publishId: rec.publishId || null,
    };
  }

  async function approveMerge(payload = {}, actor = null, applyFn = null) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'approveMerge');
    if (!ipcCheck.ok) return ipcCheck;
    if (!actor || actor.role !== 'owner') {
      return fail('INVALID_ACTOR', '只有老板（owner）能批准合并发布。');
    }
    const modeState = currentModeState();
    const modeCheck = isRoleSplitAllowedInMode(modeState.mode);
    if (!modeCheck.ok) return fail(modeCheck.error, modeCheck.detail);

    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');

    const admission = checkAdmission(payload);
    if (!admission.ok) return admission;

    // R11-GF3 ①：已经发布结案的同一张合并卡，第二窗再来点按幂等回放成功回执（不能报「卡不存在」）。
    // R11-GF4 ①：回放必须先过与首次相同的敏感项 / 绑定 / 模式校验，见 replaySettledMerge。
    if (
      !pendingMergeCard
      && lastMergeCard
      && lastMergeCard.mergeCardId === payload.mergeCardId
      && lastMergeCard.mergeCardVersion === payload.mergeCardVersion
    ) {
      return replaySettledMerge(payload, modeState, binding);
    }
    if (!pendingMergeCard || pendingMergeCard.mergeCardId !== payload.mergeCardId || pendingMergeCard.mergeCardVersion !== payload.mergeCardVersion) {
      return fail('STALE_REVISION', '合并确认卡不存在或版本已过期。');
    }
    if (pendingMergeCard.bindingEpoch !== (binding.bindingEpoch ?? 0) || pendingMergeCard.modeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '绑定或协作模式已变化，合并卡已失效。');
    }

    // R11-GF3 ①：先抓住这张卡。发布是异步的，另一窗并发点同一张卡时会在 await 期间把
    // pendingMergeCard 结案置空，之后再读它就会抛「Cannot read properties of null」。
    const mergeCard = pendingMergeCard;

    const coordEntry = getBindingCoordinator(binding);
    if (!coordEntry) return fail('COORDINATOR_UNAVAILABLE', '无法打开绑定发布协调器。');

    // R11-GF P2-2：没有宿主注入的合并执行器就不许批复。
    // 旧实现用「自造成功回执」的桩顶替，一旦 G3 接通真实合并而忘了接线，publishKey 会被记成
    // completed 却零写入，之后真实发布被 duplicate 永久挡死，审计上还显示「已发布」。
    const apply = typeof applyFn === 'function' ? applyFn : null;
    if (!apply) {
      return fail('APPLY_REQUIRED', '没有宿主注入的合并执行器（applyFn），禁止批复合并发布。');
    }

    const mergeReceipt = {
      approved: true,
      actor: 'owner',
      mergeCardId: mergeCard.mergeCardId,
      mergeCardVersion: mergeCard.mergeCardVersion,
      baselineTreeHash: mergeCard.baselineTreeHash,
      finalTreeHash: mergeCard.finalTreeHash,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      // R11-I2 ②：原样下发，由 validateMergeReceipt → parseApprovedSensitiveOps 统一严格解析。
      // 这里不许再做「非数组就降级成 []」的容错，否则对象入参会被悄悄洗成空数组。
      approvedSensitiveOps: payload.approvedSensitiveOps,
      approvedAt: now(),
    };

    // R11-I5B ③：生产执行器自己持锁并走 publishOnce（锁内复验 + 真实基线快照 + 发布），
    // 这里不能再套一层 publishWithMergeReceipt，否则同键内层重入拿不到同一份 prepared 上下文。
    const pubRes = apply.production === true
      ? await apply({ coordinator: coordEntry.coordinator, mergeCard, mergeReceipt })
      : await publishWithMergeReceipt({
          coordinator: coordEntry.coordinator,
          mergeCard,
          mergeReceipt,
          apply,
        });

    // R11-I2 ③（GF4R P3）：先判定「谁才是真正的发布赢家」。
    // publishOnce 保证同键只有一个赢家（published:true && duplicate!==true）；其余窗口拿到的是
    // duplicate 成功回执。结案审计只属于赢家，且按 卡标识@版本#发布号 只结一次。
    const isPublishWinner = Boolean(
      pubRes && pubRes.ok === true && pubRes.published === true && pubRes.duplicate !== true
    );
    const publishSettlementKey = isPublishWinner
      ? `${mergeCard.mergeCardId}@v${mergeCard.mergeCardVersion}#${pubRes.publishId || 'no-publish-id'}`
      : null;
    if (isPublishWinner && settledPublishKeys.has(publishSettlementKey)) {
      // 同一次发布已经结过案：审计以首结为准，这里只把原回执交回去。
      return pubRes;
    }
    if (isPublishWinner) {
      lastLockError = null;
      // R11-GF4 ②：结案（清待批卡 + 建回放缓存）只在「当前待批卡仍是进入时那张卡，且绑定代次 /
      // 模式版本没变」时成立。在途发布期间别的窗可能已经暂存了新卡 B，或宿主已用模式变更作废了
      // 整批卡；此时清空会误伤 B、重建缓存会让已失效的回执复活。成功回执本身照常返回、照常留审计。
      const stillCurrentCard = pendingMergeCard
        && pendingMergeCard === mergeCard
        && pendingMergeCard.mergeCardId === mergeCard.mergeCardId
        && pendingMergeCard.mergeCardVersion === mergeCard.mergeCardVersion;
      const bindingAfterPublish = typeof getBinding === 'function' ? getBinding() : null;
      const modeStateAfterPublish = currentModeState();
      const scopeUnchanged = Boolean(bindingAfterPublish)
        && mergeCard.bindingEpoch === (bindingAfterPublish.bindingEpoch ?? 0)
        && mergeCard.modeRevision === modeStateAfterPublish.modeRevision;
      const settleHere = Boolean(stillCurrentCard && scopeUnchanged);
      settledPublishKeys.add(publishSettlementKey);
      lastPublishState = {
        published: Boolean(pubRes.published),
        duplicate: Boolean(pubRes.duplicate),
        receipt: pubRes.receipt || null,
        publishId: pubRes.publishId || null,
        settlementKey: publishSettlementKey,
        settledBy: 'publish_winner',
        settledAt: now(),
        // R11-GF3 ①：已发布（含被判重复）的合并卡结案留档，供两窗单独呈现「上次合并发布」。
        mergeCardId: mergeCard.mergeCardId || null,
        mergeCardVersion: mergeCard.mergeCardVersion || null,
        planId: mergeCard.planId || null,
        settled: settleHere,
        // 两个原因可能同时成立（模式变更把整批卡清空，自然也就不是「当前那张卡」了）；
        // 作用域失效是更强的原因，优先报它。
        settlementSkippedReason: settleHere
          ? null
          : (!scopeUnchanged ? 'BINDING_OR_MODE_CHANGED' : 'PENDING_CARD_REPLACED'),
      };
      if (settleHere) {
        // R11-GF3 ①：合并卡一旦真正发布就不能再算"待批卡"。旧实现不清，下一次提案后两窗仍把
        // 旧合并卡当当前待批卡渲染标题，把新分工卡（预算与批准按钮）藏在「合并发布确认卡」标题下。
        // R11-GF4 ①：缓存带上原确认内容指纹 + 绑定代次 + 模式版本，迟到回放要逐项重验。
        lastMergeCard = {
          mergeCardId: mergeCard.mergeCardId,
          mergeCardVersion: mergeCard.mergeCardVersion,
          publishKey: mergeCard.publishKey || null,
          planId: mergeCard.planId || null,
          planRevision: mergeCard.planRevision === undefined ? null : mergeCard.planRevision,
          spaceId: mergeCard.spaceId === undefined ? null : mergeCard.spaceId,
          bindingEpoch: mergeCard.bindingEpoch === undefined ? null : mergeCard.bindingEpoch,
          modeRevision: mergeCard.modeRevision === undefined ? null : mergeCard.modeRevision,
          baselineTreeHash: mergeCard.baselineTreeHash || null,
          finalTreeHash: mergeCard.finalTreeHash || null,
          sensitiveOps: normalizeMergeOpKeys(mergeCard.sensitiveOps),
          approvedSensitiveOps: normalizeMergeOpKeys(mergeReceipt.approvedSensitiveOps),
          receipt: lastPublishState.receipt,
          publishId: lastPublishState.publishId,
          settlementKey: lastPublishState.settlementKey,
        };
        lastMergeCard.confirmationDigest = mergeConfirmationDigest(lastMergeCard);
        pendingMergeCard = null;
      }
    } else if (pubRes && pubRes.ok) {
      // R11-I2 ③（GF4R P3）：重复成功（另一窗已是赢家）只回原回执，一律不动结案审计、
      // 回放缓存、待批位与 lastLockError——否则败者的 published:false 会把赢家的结案记录冲掉。
      return pubRes;
    } else if (pubRes) {
      // R11-GF P3-3：任何失败都必须改写 lastLockError，否则 PUBLISH_FAILED / PUBLISH_IN_PROGRESS
      // 之后快照里还留着上一次的锁错误，界面会读成「还在锁着」。
      const nonRetryable = NON_RETRYABLE_LOCK_CODES.has(pubRes.code);
      lastLockError = {
        code: pubRes.code || 'PUBLISH_FAILED',
        detail: pubRes.detail || null,
        lockedKeys: pubRes.lockedKeys || [],
        applyingKeys: pubRes.applyingKeys || [],
        retryable: !nonRetryable,
        requiresOwnerAction: nonRetryable,
      };
    }
    emitUpdate();
    return pubRes;
  }

  async function unlockPublish(payload = {}, actor = null) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'unlockPublish');
    if (!ipcCheck.ok) return ipcCheck;
    if (!actor || actor.role !== 'owner') {
      return fail(BLOCKER.UNLOCK_FORBIDDEN, '只有老板（owner）能解锁绑定发布锁。');
    }
    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');
    const coordEntry = getBindingCoordinator(binding);
    if (!coordEntry) return fail('COORDINATOR_UNAVAILABLE', '无法打开绑定发布协调器。');

    // 解锁原因必填，且绝不自动重试，LEGACY_LOCK_NEEDS_MIGRATION / JOURNAL_VERSION_UNSUPPORTED 原样交老板。
    const res = await coordEntry.coordinator.unlock({
      actor: 'owner',
      reason: payload.reason,
    });
    if (res && res.ok) {
      lastLockError = null;
    } else if (res) {
      lastLockError = {
        code: res.code,
        detail: res.detail || null,
        lockedKeys: res.lockedKeys || [],
        requiresOwnerAction: true,
      };
    }
    emitUpdate();
    return res;
  }

  function recoverOnRestart(payload = {}) {
    const ipcCheck = validateRoleSplitIpcPayload(payload, 'recover');
    if (!ipcCheck.ok) return ipcCheck;
    const admission = checkAdmission(payload);
    if (!admission.ok) return admission;
    const binding = getBinding();
    if (!binding) return fail('INVALID_BINDING', '当前未绑定有效项目目录。');
    const coordEntry = getBindingCoordinator(binding);
    if (!coordEntry) return fail('COORDINATOR_UNAVAILABLE', '无法打开绑定发布协调器。');

    // R11-I5BF ④（保守兜底）：老板点 recover 时程序不再自动写回。
    // 只要还有未收尾的 applying 发布，就只如实报「没法自动恢复」+ 受影响文件 + 备份位置，
    // 日志保持待核实，绝不报「已恢复」。
    const journalHandle = coordEntry.coordinator && coordEntry.coordinator.journal;
    const applyingRecords = (journalHandle && typeof journalHandle.records === 'function' ? journalHandle.records() : [])
      .filter((rec) => rec && rec.phase === PUBLISH_PHASES.APPLYING);
    if (applyingRecords.length > 0) {
      const affectedFiles = [...new Set(applyingRecords.flatMap((rec) => (
        Array.isArray(rec.ops) ? rec.ops.map((op) => (op && op.relPath) || null) : []
      )).filter(Boolean))].sort();
      const applyingKeys = applyingRecords.map((rec) => rec.key);
      const snapshotRefs = applyingRecords.map((rec) => rec.snapshotRef).filter((ref) => ref && ref.snapshotId);
      const res = {
        ok: false,
        code: 'RECOVER_REQUIRES_OWNER',
        error: 'RECOVER_REQUIRES_OWNER',
        detail: `没法自动恢复：还有 ${applyingRecords.length} 笔发布停在 applying。受影响文件：${affectedFiles.join('、') || '见发布日志'}；`
          + `发布前备份在 ${backupBaseDir || '（未知备份根）'}${snapshotRefs.length > 0 ? `（快照 ${snapshotRefs.map((r) => r.snapshotId).join('、')}）` : ''}。`
          + '日志保持待核实，请老板核对后手工处理。',
        affectedFiles,
        backupBaseDir: backupBaseDir || null,
        snapshotRefs,
        applyingKeys,
        journalState: 'applying',
      };
      lastLockError = {
        code: res.code,
        detail: res.detail,
        affectedFiles,
        backupBaseDir: res.backupBaseDir,
        applyingKeys,
        requiresOwnerAction: true,
      };
      emitUpdate();
      return res;
    }
    const res = recoverStalePublishLock({
      binding,
      coordinator: coordEntry.coordinator,
      lockPath: coordEntry.lockPath,
      baselineSnapshot: null,
      probeLockOwner: defaultProbeLockOwner,
      now,
    });
    if (!res.ok && NON_RETRYABLE_LOCK_CODES.has(res.code)) {
      lastLockError = {
        code: res.code,
        detail: res.detail || null,
        lockedKeys: res.lockedKeys || [],
        applyingKeys: res.applyingKeys || [],
        requiresOwnerAction: true,
      };
    } else if (res.ok) {
      lastLockError = null;
    }
    emitUpdate();
    return res;
  }

  return {
    getState,
    proposePlan,
    approvePlan,
    // R11-I2 ①：宿主启动写手后调用一次，第二次只报「已派发」；也用于读认领台账。
    markPlanDispatched,
    getPlanRuns: () => planRunState(),
    stageDeltaCard,
    approveDelta,
    stageMergeCard,
    approveMerge,
    unlockPublish,
    recoverOnRestart,
    invalidatePendingOnModeChange,
    getCoordinatorEntry: () => getBindingCoordinator(getBinding()),
  };
}

module.exports = {
  MAX_CONCURRENT_MODULE_WRITERS,
  FORBIDDEN_ROLE_SPLIT_IPC_FIELDS,
  ROLE_SPLIT_IPC_ALLOWED_FIELDS,
  ROLE_SPLIT_IPC_OPERATION_FIELDS,
  NON_RETRYABLE_LOCK_CODES,
  validateRoleSplitIpcPayload,
  deriveRoleSplitBudget,
  normalizeRoleSplitTasks,
  validateRoleSplitDelta,
  readProcessStartTime,
  parseProcStartTime,
  normalizeRecordedStartTime,
  bindingPublishPaths,
  createBindingPublishCoordinator,
  defaultProbeLockOwner,
  recoverStalePublishLock,
  createAdmittedFileToolWriter,
  verifyFrozenCandidateScope,
  planExecutionWaves,
  checkPostFreezeNewEdges,
  runBlindTesterPhase,
  decideRoleRecovery,
  verifyReleaseEvidence,
  createMergeConfirmationCard,
  validateMergeReceipt,
  publishWithMergeReceipt,
  // R11-I2 ②：批准项的唯一严格解析入口（首次 / 并发 / 迟到回放共用）。
  parseApprovedSensitiveOps,
  trustedSensitiveOpKeys,
  SENSITIVE_OP_REASONS,
  createRoleSplitController,
  // re-export for budget helpers convenience
  openBudgetLedger,
  buildRoleSplitCardBudget,
  computeRoleSplitAcceptanceReserve,
};
