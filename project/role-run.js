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
const { classifyProjectPlan } = require('./role-plan');
const { detectConflict } = require('./role-dependencies');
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
  selectRoleVendors,
  makeVendorRegistry,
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
  BINDING_KEY,
  BLOCKER,
  createPublishCoordinator,
  evaluateReleaseGate,
  resumeInterruptedPublish,
  scanBindingState,
} = require('./role-integration');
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
  propose: Object.freeze(['goal', 'tier', 'tasks', 'classificationInput', 'vendorSelectionInput']),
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
  waitMs = 5000,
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
  return {
    id: task.taskId,
    entries: Array.isArray(task.entries) ? task.entries : [],
    writes: Array.isArray(task.writes) ? task.writes : [],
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
} = {}) {
  const tasks = Array.isArray(waveTasks) ? waveTasks.filter((t) => t && t.taskId) : [];
  if (tasks.length <= 1) {
    return { ok: true, hasConflict: false, conflicts: [], serialOrder: tasks, needsDeltaApproval: false };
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

  if (conflicts.length === 0) {
    return { ok: true, hasConflict: false, conflicts: [], serialOrder: tasks, needsDeltaApproval: false };
  }

  const serialOrder = tasks.slice().sort(compareStableTaskOrder);
  const approvedSet = new Set(Array.isArray(approvedPaths) ? approvedPaths : []);
  const actualPaths = Array.isArray(candidateActualPaths)
    ? candidateActualPaths
    : tasks.flatMap((t) => (Array.isArray(t.writes) ? t.writes : []));
  const addedPaths = [...new Set(actualPaths.filter((p) => !approvedSet.has(p)))];

  const approvedContractIds = new Set((Array.isArray(approvedContracts) ? approvedContracts : []).map((c) => c.id));
  const addedContracts = (Array.isArray(afterContracts) ? afterContracts : [])
    .filter((c) => c && c.id && !approvedContractIds.has(c.id))
    .map((c) => c.id);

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
          acceptanceIds: t.acceptanceId ? [t.acceptanceId] : [],
        })),
      },
      {
        allowedPaths: [...approvedSet],
        acceptanceIds: serialOrder.map((t) => t.acceptanceId).filter(Boolean),
        remainingCalls: Math.max(0, Number(remainingCalls) || 0),
      }
    );
  }

  const extraCallsNeeded = Math.max(
    0,
    Number(candidateExtraCalls) || 0,
    planDeltaCheck && planDeltaCheck.error === 'PLAN_DELTA_APPROVAL_REQUIRED'
      ? Number(planDeltaCheck.delta?.addedCalls || 0)
      : 0
  );
  const hasContractChange = conflicts.some((c) =>
    c.reasons.some((r) => r.type === 'changed-contract' || r.type === 'unknown-contract')
  ) || addedContracts.length > 0;

  const needsDeltaApproval = addedPaths.length > 0 || hasContractChange || extraCallsNeeded > 0;

  return {
    ok: false,
    hasConflict: true,
    discardParallelDiffs: true,
    conflicts,
    serialOrder,
    needsDeltaApproval,
    delta: needsDeltaApproval
      ? {
          addedPaths,
          addedContracts,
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
  if (Array.isArray(mergeCard.sensitiveOps) && mergeCard.sensitiveOps.length > 0) {
    const approvedSet = new Set(Array.isArray(mergeReceipt.approvedSensitiveOps) ? mergeReceipt.approvedSensitiveOps : []);
    for (const op of mergeCard.sensitiveOps) {
      const opKey = typeof op === 'string' ? op : (op && (op.id || op.path));
      if (!opKey || !approvedSet.has(opKey)) {
        return fail('SENSITIVE_OP_UNAPPROVED', `敏感操作尚未获老板逐项批准：${String(opKey || 'unknown')}`);
      }
    }
  }
  return { ok: true };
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
  'acceptanceId',
  'acceptanceIds',
  'dependsOn',
  'title',
  'moduleId',
  'vendor',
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
  if (tasks === undefined || tasks === null) return { ok: true, tasks: [] };
  if (!Array.isArray(tasks)) return fail('INVALID_TASKS', 'tasks 必须是数组。');
  if (tasks.length > 64) return fail('INVALID_TASKS', 'tasks 数量超过单卡上限（64）。');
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
    for (const field of ['writes', 'entries']) {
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
  now = Date.now,
  onEvent = () => {},
} = {}) {
  const gate = createAdmissionGate(getAdmissionConfig);

  let pendingPlanCard = null;
  let approvedPlanCard = null;
  let pendingDeltaCard = null;
  let pendingMergeCard = null;
  let lastPublishState = null;
  let lastLockError = null;
  const coordinatorsByBinding = new Map();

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

  function invalidatePendingOnModeChange(nextMode, nextModeRevision) {
    pendingPlanCard = null;
    pendingDeltaCard = null;
    pendingMergeCard = null;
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

    // 宿主侧分类（B）与厂商异厂校验（D）
    let classification = null;
    if (payload.classificationInput && isPlainRecord(payload.classificationInput)) {
      classification = classifyProjectPlan(payload.classificationInput);
    }

    if (payload.vendorSelectionInput && isPlainRecord(payload.vendorSelectionInput)) {
      const reg = makeVendorRegistry(payload.vendorSelectionInput.registry);
      if (!reg.ok) return reg;
      const sel = selectRoleVendors({
        ...payload.vendorSelectionInput,
        registry: reg,
      });
      if (!sel.ok) return sel;
    }

    const planId = `rsplan-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const revision = 1;
    const normalizedTasks = normalizeRoleSplitTasks(payload.tasks);
    if (!normalizedTasks.ok) return normalizedTasks;
    // R11-GF P1-1：预算（含必需验收预留）一律由宿主按任务体量推导，payload 里的数字不参与。
    const hostBudget = deriveRoleSplitBudget(normalizedTasks.tasks);

    pendingPlanCard = {
      planId,
      revision,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      mode: modeState.mode,
      modeRevision: modeState.modeRevision,
      goal: typeof payload.goal === 'string' ? payload.goal.trim() : '',
      tier: classification ? classification.tier : (payload.tier || 'role_split'),
      tasks: normalizedTasks.tasks,
      budget: hostBudget,
      implVersion: admission.implVersion,
      acceptanceReportSha256: admission.acceptanceReportSha256,
      verifiedAdapters: admission.verifiedAdapters,
      admissionSummary: admissionSummary(admission),
      createdAt: now(),
    };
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

    approvedPlanCard = {
      ...structuredClone(pendingPlanCard),
      budget: hostBudget,
      approvalEcho: { maxCalls: echoedMaxCalls },
      approvedAt: now(),
      approvedBy: actor.id || 'owner',
    };
    pendingPlanCard = null;
    emitUpdate();
    return { ok: true, card: structuredClone(approvedPlanCard) };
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

    const card = createMergeConfirmationCard({
      ...params,
      planCard: approvedPlanCard,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      modeRevision: modeState.modeRevision,
    });
    pendingMergeCard = card;
    emitUpdate();
    return { ok: true, mergeCard: structuredClone(card) };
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

    if (!pendingMergeCard || pendingMergeCard.mergeCardId !== payload.mergeCardId || pendingMergeCard.mergeCardVersion !== payload.mergeCardVersion) {
      return fail('STALE_REVISION', '合并确认卡不存在或版本已过期。');
    }
    if (pendingMergeCard.bindingEpoch !== (binding.bindingEpoch ?? 0) || pendingMergeCard.modeRevision !== modeState.modeRevision) {
      return fail('STALE_REVISION', '绑定或协作模式已变化，合并卡已失效。');
    }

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
      mergeCardId: pendingMergeCard.mergeCardId,
      mergeCardVersion: pendingMergeCard.mergeCardVersion,
      baselineTreeHash: pendingMergeCard.baselineTreeHash,
      finalTreeHash: pendingMergeCard.finalTreeHash,
      spaceId,
      bindingEpoch: binding.bindingEpoch ?? 0,
      approvedSensitiveOps: Array.isArray(payload.approvedSensitiveOps) ? payload.approvedSensitiveOps.slice() : [],
      approvedAt: now(),
    };

    const pubRes = await publishWithMergeReceipt({
      coordinator: coordEntry.coordinator,
      mergeCard: pendingMergeCard,
      mergeReceipt,
      apply,
    });

    if (pubRes && pubRes.ok) {
      lastLockError = null;
      lastPublishState = {
        published: Boolean(pubRes.published),
        duplicate: Boolean(pubRes.duplicate),
        receipt: pubRes.receipt || null,
        publishId: pubRes.publishId || null,
      };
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
  createRoleSplitController,
  // re-export for budget helpers convenience
  openBudgetLedger,
  buildRoleSplitCardBudget,
  computeRoleSplitAcceptanceReserve,
};
