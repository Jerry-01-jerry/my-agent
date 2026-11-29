'use strict';

// R11-E：失败归因与恢复策略（docs/round11-role-split-arch.md 第 5 节）。
//
// 只读消费 B（project/role-plan.js）、C2（project/role-scope.js）、
// C1（project/role-dependencies.js）与 R10（project/member-dispatch.js、workers/index.js），
// 不修改上述模块，不发任何真实模型或付费请求，不写项目真实目录。
// R11-D 测试归属为软依赖：缺席时保留 pending_verification 并暂停需定位到测试模块的动作，
// 到位后由 R11-G 通过 externalTestOwnership 接入。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { normalizeAcceptanceItems } = require('./role-plan');
const { buildScopeTable, normalizeScopePath } = require('./role-scope');
const { detectConflict, compareContracts } = require('./role-dependencies');
const { planRecovery } = require('./member-dispatch');
const { resolveModelVendorPolicy } = require('../workers');

const RECOVERY_STATE_VERSION = 1;
const MAX_ISSUE_ROUNDS = 3;
const STRICT_MAX_ISSUE_ROUNDS = 2;
const MAX_PLAN_REVISIONS_PER_ISSUE = 1;
// 上面这个上限真正生效的地方在 decide() 的判定链：已改过计划的 issueKey 会落进
// state.revisedIssues，下一轮 revisedSet.has(issueKey) / prev.planRevisions >= 上限
// 直接判 roundCapExceeded → STOP_STUCK，交老板处理（planRecovery 只负责在
// revisedIssues 已含该 key 时给 'stop'）。这里不是死常量，改大改小都会改行为。
const RECOVERY_STORE_INVALID_OPTIONS = 'RECOVERY_STORE_INVALID_OPTIONS';
const STORE_OPTION_KEYS = Object.freeze(['storePath', 'now']);

const FAILURE_CATEGORIES = Object.freeze([
  'rate_limit',
  'environment',
  'task_too_large',
  'weak_capability',
]);

const HARD_BLOCK_REASONS = Object.freeze([
  'scope_violation',
  'sandbox_isolation',
  'cancelled',
  'stale_result',
  'ledger_inconsistency',
  'unknown_spend_hold',
  'sent_call_timeout',
]);

const RECOVERY_ACTIONS = Object.freeze({
  STOP_HARD_BLOCK: 'stop_hard_block',
  STOP_STUCK: 'stop_stuck',
  STOP_INCOMPLETE_EVIDENCE: 'stop_incomplete_evidence',
  HOLD_PENDING_TEST_EVIDENCE: 'hold_pending_test_evidence',
  WAIT_COOLDOWN: 'wait_cooldown',
  RECHECK_QUOTA: 'recheck_quota',
  SKIP_CHANNEL: 'skip_channel',
  REPAIR_TEMP_ENV: 'repair_temp_env',
  FALLBACK_SAME_TOOL_MODEL: 'fallback_same_tool_model',
  SPLIT_PENDING_TASKS: 'split_pending_tasks',
  REASSIGN_MEMBER: 'reassign_member',
  REQUIRE_DELTA_CARD: 'require_delta_card',
  PAUSE_FOR_OWNER: 'pause_for_owner',
});

const isPlainRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// ---------------------------------------------------------------- 稳定问题键

function normalizeAcceptanceIdList(input = {}) {
  const ids = new Set();
  const addId = (raw) => {
    if (typeof raw === 'string' && raw.trim()) ids.add(raw.trim());
  };
  if (Array.isArray(input.acceptanceIds)) {
    for (const id of input.acceptanceIds) addId(id);
  }
  addId(input.acceptanceId);
  if (Array.isArray(input.acceptanceItems)) {
    for (const item of normalizeAcceptanceItems({ acceptanceItems: input.acceptanceItems })) {
      addId(item.id);
    }
  }
  return [...ids].sort();
}

function normalizeTargetPaths(paths = []) {
  const out = new Set();
  if (!Array.isArray(paths)) return [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const norm = normalizeScopePath(raw.trim(), { caseInsensitive: false });
    out.add(norm.ok ? norm.path : raw.trim());
  }
  return [...out].sort();
}

function normalizeContractRefs(contracts = []) {
  const out = new Set();
  if (!Array.isArray(contracts)) return [];
  for (const c of contracts) {
    if (!isPlainRecord(c)) continue;
    const fromN = typeof c.from === 'string' ? normalizeScopePath(c.from.trim()) : null;
    const toN = typeof c.to === 'string' ? normalizeScopePath(c.to.trim()) : null;
    const from = fromN && fromN.ok ? fromN.path : String(c.from || '').trim();
    const to = toN && toN.ok ? toN.path : String(c.to || '').trim();
    const id = String(c.id || '').trim();
    if (from || to || id) out.add(JSON.stringify([from, to, id]));
  }
  return [...out].sort();
}

/**
 * 基于宿主稳定锚点（验收 ID、契约边、测试案例/目标路径）生成问题键。
 * 刻意忽略 taskId、taskTitle、taskName、displayName、memberId、providerId、model，
 * 确保重命名任务、换人、同工具换模型或拆项重编组均不重置计数。
 */
function computeStableIssueKey(input = {}) {
  if (!isPlainRecord(input)) return 'issue-unknown';
  if (typeof input.parentIssueKey === 'string' && input.parentIssueKey.trim()) {
    return input.parentIssueKey.trim();
  }

  const acceptanceIds = normalizeAcceptanceIdList(input);
  const contracts = normalizeContractRefs(input.contractEdges || input.contracts);
  const targetPaths = normalizeTargetPaths([
    ...(Array.isArray(input.failingTestPaths) ? input.failingTestPaths : []),
    ...(Array.isArray(input.targetPaths) ? input.targetPaths : []),
  ]);
  const testCaseIds = Array.isArray(input.testCaseIds)
    ? [...new Set(input.testCaseIds.map((x) => String(x || '').trim()).filter(Boolean))].sort()
    : [];
  const failureSignature = typeof input.failureSignature === 'string' ? input.failureSignature.trim() : '';

  if (
    acceptanceIds.length === 0 &&
    contracts.length === 0 &&
    targetPaths.length === 0 &&
    testCaseIds.length === 0 &&
    !failureSignature
  ) {
    return 'issue-unknown';
  }

  const canonical = JSON.stringify({
    acceptanceIds,
    contracts,
    targetPaths,
    testCaseIds,
    failureSignature,
  });
  return 'issue-' + crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

// ---------------------------------------------------------------- 硬阻断前置检查

function hasPositiveUnknownHeld(unknownHeldByUnit) {
  if (!isPlainRecord(unknownHeldByUnit)) return false;
  return Object.values(unknownHeldByUnit).some((v) => Number(v) > 0);
}

/**
 * 边界/隔离、取消、迟到结果、账本一致性、未知金额与已发出后超时优先于一切自动恢复。
 */
function checkHardBlocks(context = {}) {
  const evidence = isPlainRecord(context.evidence) ? context.evidence : {};
  const run = isPlainRecord(context.run) ? context.run : {};
  const ledger = isPlainRecord(context.ledger) ? context.ledger : {};
  const call = isPlainRecord(context.call) ? context.call : {};

  const callStatus = call.status || evidence.callStatus || null;
  const callId = call.callId || evidence.callId || null;
  const isSent = callStatus === 'intended' || callStatus === 'sent';

  if (
    evidence.securityBlock === true ||
    evidence.sandboxViolation === true ||
    evidence.isolationFailed === true ||
    evidence.credentialLeak === true
  ) {
    return {
      blocked: true,
      reason: 'sandbox_isolation',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      needsOwner: true,
      detail: '触发沙盒隔离或安全边界阻断，优先停止自动恢复。',
    };
  }

  const scopeRecompute = evidence.scopeRecompute;
  if (
    evidence.scopeViolation === true ||
    (isPlainRecord(scopeRecompute) &&
      (scopeRecompute.mergeable === false ||
        (Array.isArray(scopeRecompute.violations) && scopeRecompute.violations.length > 0)))
  ) {
    return {
      blocked: true,
      reason: 'scope_violation',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      needsOwner: true,
      violations: isPlainRecord(scopeRecompute) ? clone(scopeRecompute.violations || []) : [],
      detail: 'C2 文件归属复算或边界校验失败，候选作废并阻断自动恢复。',
    };
  }

  if (evidence.cancelled === true || run.cancelled === true) {
    return {
      blocked: true,
      reason: 'cancelled',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      keepCharged: isSent,
      doNotResend: isSent,
      needsOwner: false,
      detail: '运行或任务已取消，终止自动恢复；已发出调用继续计账。',
    };
  }

  const mismatch = (a, b) => a !== undefined && a !== null && b !== undefined && b !== null && a !== b;
  if (
    evidence.staleResult === true ||
    mismatch(context.resultGeneration, context.currentGeneration) ||
    mismatch(context.resultEpoch, context.currentEpoch) ||
    mismatch(context.cardRevision, context.currentCardRevision) ||
    mismatch(context.planRevision, context.currentPlanRevision)
  ) {
    return {
      blocked: true,
      reason: 'stale_result',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      needsOwner: false,
      detail: '收到旧代次、旧 epoch 或过期卡版本的迟到结果，禁止触发自动恢复。',
    };
  }

  if (ledger.corrupt === true || ledger.consistent === false || ledger.hasOverage === true) {
    return {
      blocked: true,
      reason: 'ledger_inconsistency',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      needsOwner: true,
      detail: '账本一致性校验失败或存在超上界占用，停止自动恢复并交老板核对。',
    };
  }

  if (
    (Number(ledger.unknownSpendCount) || 0) > 0 ||
    ledger.hasUnknownSpend === true ||
    ledger.hasRecoveryHold === true ||
    hasPositiveUnknownHeld(ledger.unknownHeldByUnit) ||
    evidence.spendQuality === 'unknown'
  ) {
    return {
      blocked: true,
      reason: 'unknown_spend_hold',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      preserveHold: true,
      needsOwner: true,
      detail: '存在未知实付金额占位，保留冻结占位并交老板确认，禁止继续自动恢复或自动转付费。',
    };
  }

  const hasInFlightRecord = Boolean(
    callId &&
      Array.isArray(ledger.inFlightIntended) &&
      ledger.inFlightIntended.some((rec) => rec && rec.callId === callId)
  );
  if ((isSent || hasInFlightRecord) && (evidence.timedOut === true || evidence.inFlightUnsettled === true)) {
    return {
      blocked: true,
      reason: 'sent_call_timeout',
      action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
      allowAutoRecovery: false,
      keepCharged: true,
      doNotResend: true,
      needsOwner: true,
      detail: '模型调用已发出（intended/sent）后超时或未结算，继续计账并禁止自动重发。',
    };
  }

  return { blocked: false };
}

// ---------------------------------------------------------------- 宿主证据与测试归属（软依赖 D）

function verifyHostEvidence(evidence = {}, verifiedEvidenceIds = null) {
  const ev = isPlainRecord(evidence) ? evidence : {};
  const knownIds =
    verifiedEvidenceIds instanceof Set
      ? verifiedEvidenceIds
      : Array.isArray(verifiedEvidenceIds)
        ? new Set(verifiedEvidenceIds.map(String))
        : null;

  const invalidProposedCategory =
    ev.proposedCategory !== undefined &&
    ev.proposedCategory !== null &&
    !FAILURE_CATEGORIES.includes(ev.proposedCategory);

  const items = Array.isArray(ev.hostEvidences) ? ev.hostEvidences : [];
  const validItems = [];
  const rejectedItems = [];
  for (const item of items) {
    if (!isPlainRecord(item)) {
      rejectedItems.push({ reason: 'non-object-evidence' });
      continue;
    }
    const eid = typeof item.evidenceId === 'string' ? item.evidenceId.trim() : '';
    if (!eid || item.source === 'model' || item.selfReportedOnly === true) {
      rejectedItems.push({ evidenceId: eid || null, reason: 'unverified-or-model-self-report' });
      continue;
    }
    if (knownIds && !knownIds.has(eid)) {
      rejectedItems.push({ evidenceId: eid, reason: 'unknown-evidence-id' });
      continue;
    }
    validItems.push(item);
  }

  const singleId = typeof ev.evidenceId === 'string' ? ev.evidenceId.trim() : '';
  const singleValid = Boolean(
    singleId &&
      ev.source !== 'model' &&
      ev.selfReportedOnly !== true &&
      (!knownIds || knownIds.has(singleId))
  );

  const unknownTestEvidence =
    ev.testStatus === 'unknown' ||
    (isPlainRecord(ev.testEvidence) && ev.testEvidence.status === 'unknown');

  const onlyModelSelfReport = Boolean(
    ev.selfReportedOnly === true ||
      ev.source === 'model' ||
      (items.length > 0 && validItems.length === 0 && !singleValid)
  );

  return {
    invalidProposedCategory,
    unknownTestEvidence,
    onlyModelSelfReport,
    validEvidenceCount: validItems.length + (singleValid ? 1 : 0),
    rejectedItems,
  };
}

/**
 * 解析测试归属（软依赖 R11-D）：
 * 1) 若 G 传入 R11-D 的 externalTestOwnership 载荷，优先消费；
 * 2) 否则降级用 C2 归属表（buildScopeTable 输出）里的 tester 条目作桩核对；
 * 3) 若均缺席或标为 unknown，返回 pending_verification，暂停需定位测试模块的恢复动作。
 */
function resolveTestOwnership({
  scopeTable = null,
  failingTestPaths = [],
  failingAcceptanceIds = [],
  externalTestOwnership = null,
} = {}) {
  const normPaths = normalizeTargetPaths(failingTestPaths);
  const normAccIds = [...new Set(
    (Array.isArray(failingAcceptanceIds) ? failingAcceptanceIds : [])
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean)
  )];

  if (isPlainRecord(externalTestOwnership)) {
    if (externalTestOwnership.known === false || externalTestOwnership.status === 'unknown') {
      return {
        status: 'pending_verification',
        verified: false,
        source: externalTestOwnership.source || 'role-tests',
        softDependencyMissing: 'R11-D',
        missingPaths: normPaths,
        missingAcceptanceIds: normAccIds,
        ownerEntries: [],
      };
    }

    const byPath = isPlainRecord(externalTestOwnership.ownerByTestPath)
      ? externalTestOwnership.ownerByTestPath
      : {};
    const accMap = isPlainRecord(externalTestOwnership.acceptanceToTests)
      ? externalTestOwnership.acceptanceToTests
      : {};

    const normalizedByPath = new Map();
    for (const [rawPath, owner] of Object.entries(byPath)) {
      const n = normalizeScopePath(rawPath);
      if (n.ok && isPlainRecord(owner)) normalizedByPath.set(n.path, owner);
    }

    const ownerEntries = [];
    const missingPaths = [];
    for (const p of normPaths) {
      const owner = normalizedByPath.get(p);
      if (owner && (owner.moduleId || owner.taskId)) {
        ownerEntries.push({ path: p, ...owner });
      } else {
        missingPaths.push(p);
      }
    }

    const missingAcceptanceIds = [];
    for (const accId of normAccIds) {
      const mappedPaths = Array.isArray(accMap[accId]) ? accMap[accId] : [];
      const foundByAcc = mappedPaths.some((p) => {
        const n = normalizeScopePath(p);
        return n.ok && normalizedByPath.has(n.path);
      }) || [...normalizedByPath.values()].some((o) => Array.isArray(o.acceptanceIds) && o.acceptanceIds.includes(accId));

      if (!foundByAcc) missingAcceptanceIds.push(accId);
    }

    if (
      missingPaths.length === 0 &&
      missingAcceptanceIds.length === 0 &&
      (normPaths.length > 0 || normAccIds.length > 0)
    ) {
      return {
        status: 'verified',
        verified: true,
        source: externalTestOwnership.source || 'role-tests',
        softDependencyMissing: null,
        missingPaths: [],
        missingAcceptanceIds: [],
        ownerEntries,
      };
    }

    return {
      status: 'pending_verification',
      verified: false,
      source: externalTestOwnership.source || 'role-tests',
      softDependencyMissing: 'R11-D',
      missingPaths,
      missingAcceptanceIds,
      ownerEntries,
    };
  }

  // 降级：只读查询 C2 归属表里的 tester 归属条目
  if (!scopeTable || scopeTable.ok !== true || !Array.isArray(scopeTable.entries)) {
    return {
      status: 'pending_verification',
      verified: false,
      source: 'none',
      softDependencyMissing: 'R11-D',
      missingPaths: normPaths,
      missingAcceptanceIds: normAccIds,
      ownerEntries: [],
    };
  }

  const testerEntries = scopeTable.entries.filter((e) => e && e.role === 'tester');
  if (testerEntries.length === 0 || (normPaths.length === 0 && normAccIds.length === 0)) {
    return {
      status: 'pending_verification',
      verified: false,
      source: 'role-scope-stub',
      softDependencyMissing: 'R11-D',
      missingPaths: normPaths,
      missingAcceptanceIds: normAccIds,
      ownerEntries: [],
    };
  }

  const ownerEntries = [];
  const missingPaths = [];
  for (const p of normPaths) {
    const match = testerEntries.find((e) => e.path === p || e.toPath === p);
    if (match) {
      ownerEntries.push({
        path: match.path,
        moduleId: match.moduleId,
        taskId: match.taskId,
        acceptanceId: match.acceptanceId,
        role: match.role,
      });
    } else {
      missingPaths.push(p);
    }
  }

  const missingAcceptanceIds = [];
  for (const accId of normAccIds) {
    const matches = testerEntries.filter((e) => e.acceptanceId === accId);
    if (matches.length > 0) {
      for (const m of matches) {
        if (!ownerEntries.some((o) => o.path === m.path && o.taskId === m.taskId)) {
          ownerEntries.push({
            path: m.path,
            moduleId: m.moduleId,
            taskId: m.taskId,
            acceptanceId: m.acceptanceId,
            role: m.role,
          });
        }
      }
    } else {
      missingAcceptanceIds.push(accId);
    }
  }

  const verified = missingPaths.length === 0 && missingAcceptanceIds.length === 0;
  return {
    status: verified ? 'verified' : 'pending_verification',
    verified,
    source: 'role-scope-stub',
    softDependencyMissing: verified ? null : 'R11-D',
    missingPaths,
    missingAcceptanceIds,
    ownerEntries: verified ? ownerEntries : [],
  };
}

// ---------------------------------------------------------------- 厂商与费用护栏

function isPaidCandidate(candidate) {
  if (!isPlainRecord(candidate)) return true;
  if (candidate.paid === true) return true;
  if (candidate.requiresPaidGrant === true) return true;
  if (candidate.billingMode === 'per_token' || candidate.billingMode === 'pay_per_use') return true;
  if (Number(candidate.estimatedCost) > 0 && candidate.billingMode !== 'free') return true;
  return false;
}

function getVendorPolicy(member) {
  if (!isPlainRecord(member)) return { vendor: 'uncertain', vendorKnown: false, isAuto: true };
  return resolveModelVendorPolicy(member.model, member.providerId || member.provider || null);
}

/**
 * 校验候选成员与卡内活跃写手/测试员/复核员两两异厂，且不接受 unknown / auto。
 */
function checkCrossVendorEligibility({ candidate, role = 'writer', activeRoles = {} } = {}) {
  const policy = getVendorPolicy(candidate);
  if (!policy.vendorKnown || policy.isAuto || policy.vendor === 'unknown' || policy.vendor === 'uncertain') {
    return { ok: false, reason: 'VENDOR_UNKNOWN', vendor: policy.vendor };
  }

  const writers = Array.isArray(activeRoles.writers) ? activeRoles.writers : [];
  const testers = Array.isArray(activeRoles.testers) ? activeRoles.testers : [];
  const reviewers = Array.isArray(activeRoles.reviewers) ? activeRoles.reviewers : [];

  const peersToDisjoint =
    role === 'writer'
      ? [...testers, ...reviewers]
      : role === 'tester'
        ? [...writers, ...reviewers]
        : [...writers, ...testers];

  for (const peer of peersToDisjoint) {
    const peerPolicy = getVendorPolicy(peer);
    if (!peerPolicy.vendorKnown || peerPolicy.isAuto) {
      return { ok: false, reason: 'PEER_VENDOR_UNKNOWN', vendor: policy.vendor };
    }
    if (peerPolicy.vendor === policy.vendor) {
      return {
        ok: false,
        reason: 'SAME_VENDOR_CONFLICT',
        vendor: policy.vendor,
        conflictWith: peer.memberId || peer.providerId || peer.model,
      };
    }
  }

  return { ok: true, vendor: policy.vendor };
}

/**
 * 冷却期内严禁向该渠道发模型探针请求；冷却到期且在截止与卡有效期内也仅重查额度。
 */
function canProbeChannel({ cooldown = null, now = Date.now(), card = null } = {}) {
  if (isPlainRecord(cooldown)) {
    if (cooldown.blocked === true) {
      return {
        allowed: false,
        allowModelProbe: false,
        reason: 'IN_COOLDOWN',
        resumeAt: Number.isFinite(cooldown.until) ? cooldown.until : null,
      };
    }
    if (Number.isFinite(cooldown.until) && now < cooldown.until) {
      return {
        allowed: false,
        allowModelProbe: false,
        reason: 'IN_COOLDOWN',
        resumeAt: cooldown.until,
      };
    }
  }

  if (isPlainRecord(card)) {
    if (card.expired === true || card.valid === false) {
      return { allowed: false, allowModelProbe: false, reason: 'CARD_INVALID', resumeAt: null };
    }
    if (Number.isFinite(card.deadline) && now >= card.deadline) {
      return { allowed: false, allowModelProbe: false, reason: 'DEADLINE_EXCEEDED', resumeAt: null };
    }
  }

  return { allowed: true, allowModelProbe: false, checkMode: 'quota_only' };
}

// ---------------------------------------------------------------- 四类失败归因

function attributeFailure(input = {}) {
  const evidence = isPlainRecord(input.evidence) ? input.evidence : {};
  const currentMember = isPlainRecord(input.currentMember) ? input.currentMember : {};
  const hostCheck = verifyHostEvidence(evidence, input.verifiedEvidenceIds);

  if (hostCheck.invalidProposedCategory) {
    return {
      ok: false,
      status: 'conflicting_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: { reason: 'invalid-proposed-category', proposedCategory: evidence.proposedCategory },
    };
  }

  if (hostCheck.onlyModelSelfReport) {
    return {
      ok: false,
      status: 'insufficient_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: { reason: 'model-self-report-not-accepted', rejectedItems: hostCheck.rejectedItems },
    };
  }

  if (hostCheck.unknownTestEvidence) {
    return {
      ok: false,
      status: 'unknown_test_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: { reason: 'unknown-test-evidence' },
    };
  }

  const matched = [];

  // 1) 限频
  const cd = isPlainRecord(evidence.providerCooldown) ? evidence.providerCooldown : null;
  const isRateLimit = Boolean(
    evidence.httpStatus === 429 ||
      evidence.subscriptionQuotaExhausted === true ||
      (cd && (cd.active === true || cd.blocked === true))
  );
  if (isRateLimit) matched.push('rate_limit');

  // 2) 环境坏（与候选自身触发的测试失败区分）
  const hasExplicitEnvFault = Boolean(
    evidence.startupFailed === true ||
      evidence.preflightFailed === true ||
      evidence.adapterHandshakeError === true ||
      evidence.modelEnvError === true
  );
  const envReproducible = evidence.reproducibleEnvFailure !== false;
  const isEnvironment = Boolean(hasExplicitEnvFault && envReproducible);
  if (isEnvironment) matched.push('environment');

  // 3) 任务太大（通用超时不足以归此类）
  const hasMeasuredInputExceed =
    Number.isFinite(evidence.measuredInputTokens) &&
    Number.isFinite(evidence.fixedInputTokenLimit) &&
    evidence.measuredInputTokens > evidence.fixedInputTokenLimit;
  const hasMeasuredBytesExceed =
    Number.isFinite(evidence.measuredInputBytes) &&
    Number.isFinite(evidence.fixedInputByteLimit) &&
    evidence.measuredInputBytes > evidence.fixedInputByteLimit;
  const isTaskTooLarge = Boolean(
    evidence.contextLimitExceeded === true ||
      evidence.outputLimitExceeded === true ||
      hasMeasuredInputExceed ||
      hasMeasuredBytesExceed
  );
  if (isTaskTooLarge) matched.push('task_too_large');

  // 4) 成员能力弱（排除前三类；同一合同上可复现测试失败或异厂复核带证据）
  let sameContract = evidence.sameContract !== false;
  if (Array.isArray(input.beforeContracts) && Array.isArray(input.afterContracts)) {
    const cmp = compareContracts(input.beforeContracts, input.afterContracts);
    if (!cmp.known || cmp.changes.length > 0) sameContract = false;
  }

  const hasReproducibleTestFail = Boolean(
    evidence.reproducibleTestFailure === true &&
      ((Number(evidence.testFailureCount) || 0) >= 2 || evidence.reproducedOnSameContract === true)
  );

  let hasCrossVendorReject = false;
  if (
    isPlainRecord(evidence.crossVendorReview) &&
    evidence.crossVendorReview.verdict === 'reject' &&
    Array.isArray(evidence.crossVendorReview.evidenceIds) &&
    evidence.crossVendorReview.evidenceIds.length > 0
  ) {
    const revPolicy = getVendorPolicy(evidence.crossVendorReview);
    const writerPolicy = getVendorPolicy(currentMember);
    if (
      revPolicy.vendorKnown &&
      !revPolicy.isAuto &&
      (!writerPolicy.vendorKnown || revPolicy.vendor !== writerPolicy.vendor)
    ) {
      hasCrossVendorReject = true;
    }
  }

  const isWeakCapability = Boolean(
    sameContract &&
      !isRateLimit &&
      !isEnvironment &&
      !isTaskTooLarge &&
      (hasReproducibleTestFail || hasCrossVendorReject)
  );
  if (isWeakCapability) matched.push('weak_capability');

  if (matched.length > 1) {
    return {
      ok: false,
      status: 'conflicting_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: { reason: 'multiple-categories-matched', matched },
    };
  }

  if (matched.length === 0) {
    return {
      ok: false,
      status: 'insufficient_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: {
        reason: 'no-category-reached-host-threshold',
        candidateTestFailureOnly: Boolean(evidence.candidateTestFailure && !hasExplicitEnvFault),
        genericTimeoutOnly: Boolean(evidence.timedOut && !isTaskTooLarge),
        sameContract,
      },
    };
  }

  const category = matched[0];
  if (evidence.proposedCategory && evidence.proposedCategory !== category) {
    return {
      ok: false,
      status: 'conflicting_evidence',
      action: RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE,
      allowAutoRecovery: false,
      diagnostics: {
        reason: 'proposed-category-contradicts-host-evidence',
        proposedCategory: evidence.proposedCategory,
        hostCategory: category,
      },
    };
  }

  return {
    ok: true,
    category,
    hasTestFailureEvidence: Boolean(
      hasReproducibleTestFail ||
        evidence.candidateTestFailure === true ||
        (Array.isArray(evidence.failingTestPaths) && evidence.failingTestPaths.length > 0)
    ),
    resetAt: Number.isFinite(cd?.resetAt) ? cd.resetAt : Number.isFinite(evidence.resetAt) ? evidence.resetAt : null,
    resetSource: cd?.resetSource || evidence.resetSource || null,
  };
}

// ---------------------------------------------------------------- 拆项重验（B + C2 + C1）

function validateTaskSplit({
  originalPlan = {},
  splitTasks = [],
  scopeTable = null,
  dependencyGraph = null,
  candidateGraph = null,
  beforeContracts = [],
  afterContracts = beforeContracts,
  budgetSnapshot = null,
  requiredReviewCalls = 1,
} = {}) {
  const originalTasks = Array.isArray(originalPlan.tasks) ? originalPlan.tasks : [];
  if (!Array.isArray(splitTasks) || splitTasks.length === 0) {
    return { ok: false, reason: 'EMPTY_SPLIT_TASKS', action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER };
  }

  const startedIds = new Set(
    originalTasks.filter((t) => t && t.status !== 'pending').map((t) => String(t.id))
  );
  for (const t of splitTasks) {
    if (!isPlainRecord(t) || !t.id) {
      return { ok: false, reason: 'INVALID_SPLIT_TASK', action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER };
    }
    if (startedIds.has(String(t.id))) {
      return {
        ok: false,
        reason: 'CANNOT_MODIFY_STARTED_TASK',
        taskId: t.id,
        action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      };
    }
  }

  // 1) B：验收 ID 覆盖与禁止扩验收项
  const originalAccIds = new Set();
  for (const t of originalTasks) {
    if (t && t.status === 'pending') {
      for (const id of normalizeAcceptanceIdList(t)) originalAccIds.add(id);
    }
  }
  const splitAccIds = new Set();
  for (const t of splitTasks) {
    for (const id of normalizeAcceptanceIdList(t)) splitAccIds.add(id);
  }
  const newAccIds = [...splitAccIds].filter((id) => !originalAccIds.has(id));
  const missingAccIds = [...originalAccIds].filter((id) => !splitAccIds.has(id));
  if (newAccIds.length > 0) {
    return {
      ok: false,
      reason: 'EXPANSION_REQUIRES_DELTA_CARD',
      action: RECOVERY_ACTIONS.REQUIRE_DELTA_CARD,
      delta: { acceptanceIds: newAccIds },
    };
  }
  if (missingAccIds.length > 0) {
    return {
      ok: false,
      reason: 'ACCEPTANCE_COVERAGE_LOST',
      action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      missingAcceptanceIds: missingAccIds,
    };
  }

  // 2) C2：归属表路径范围与同阶段冲突重验
  if (!scopeTable || scopeTable.ok !== true || !(scopeTable.byKey instanceof Map)) {
    return { ok: false, reason: 'MISSING_SCOPE_TABLE', action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER };
  }
  const outOfScopePaths = [];
  const rebuiltEntries = [];
  for (const t of splitTasks) {
    const writeList = Array.isArray(t.writes) ? t.writes : Array.isArray(t.writeScope) ? t.writeScope : [];
    const accList = normalizeAcceptanceIdList(t);
    const taskAcc = accList[0] || '';
    for (const rawW of writeList) {
      const pStr = typeof rawW === 'string' ? rawW : rawW?.path;
      const norm = normalizeScopePath(pStr, scopeTable.profile || {});
      if (!norm.ok) {
        outOfScopePaths.push(String(pStr || ''));
        continue;
      }
      const existing = scopeTable.byKey.get(norm.key);
      if (!existing) {
        outOfScopePaths.push(norm.path);
        continue;
      }
      rebuiltEntries.push({
        moduleId: t.moduleId || existing.moduleId,
        taskId: String(t.id),
        stage: t.stage || existing.stage,
        path: norm.path,
        operation: existing.operation,
        baselineHash: existing.baselineHash,
        toPath: existing.toPath,
        expectAbsent: existing.expectAbsent,
        acceptanceId: taskAcc || existing.acceptanceId,
        role: existing.role,
      });
    }
  }
  if (outOfScopePaths.length > 0) {
    return {
      ok: false,
      reason: 'WRITE_SCOPE_EXPANSION_REQUIRES_DELTA_CARD',
      action: RECOVERY_ACTIONS.REQUIRE_DELTA_CARD,
      delta: { paths: [...new Set(outOfScopePaths)] },
    };
  }
  if (rebuiltEntries.length > 0) {
    const scopeCheck = buildScopeTable({
      entries: rebuiltEntries,
      caseInsensitive: scopeTable.caseInsensitive,
      unicodeNormalization: scopeTable.unicodeNormalization,
      protectedPaths: scopeTable.protectedPaths || [],
      testPaths: scopeTable.testProtected || [],
      testPathGrants: scopeTable.testPathGrants || [],
      stageOrder: scopeTable.stageOrder || null,
    });
    if (!scopeCheck.ok) {
      return {
        ok: false,
        reason: scopeCheck.error,
        detail: scopeCheck.detail,
        action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      };
    }
  }

  // 3) C1：契约变更检查与依赖冲突检查
  const contractCmp = compareContracts(beforeContracts, afterContracts);
  if (!contractCmp.known || contractCmp.changes.length > 0) {
    return {
      ok: false,
      reason: 'CONTRACT_EXPANSION_REQUIRES_DELTA_CARD',
      action: RECOVERY_ACTIONS.REQUIRE_DELTA_CARD,
      delta: { contractChanges: contractCmp.changes },
    };
  }

  const serialPairs = [];
  if (dependencyGraph) {
    for (let i = 0; i < splitTasks.length; i++) {
      for (let j = i + 1; j < splitTasks.length; j++) {
        const left = splitTasks[i];
        const right = splitTasks[j];
        const leftWrites = normalizeTargetPaths(left.writes || left.writeScope || []);
        const rightWrites = normalizeTargetPaths(right.writes || right.writeScope || []);
        const leftEntries = normalizeTargetPaths(left.entries || leftWrites);
        const rightEntries = normalizeTargetPaths(right.entries || rightWrites);
        const conflict = detectConflict(
          dependencyGraph,
          { id: String(left.id), entries: leftEntries, writes: leftWrites, dependsOn: left.dependsOn || [] },
          { id: String(right.id), entries: rightEntries, writes: rightWrites, dependsOn: right.dependsOn || [] },
          { candidateGraph, beforeContracts, afterContracts }
        );
        if (conflict.conflict) {
          serialPairs.push({ leftId: left.id, rightId: right.id, reasons: conflict.reasons });
        }
      }
    }
  }

  // 4) 预算与模型授权
  if (isPlainRecord(budgetSnapshot)) {
    const callsForWork = Number(budgetSnapshot.callsRemainingForWork);
    const callsTotal = Number(budgetSnapshot.callsRemainingTotal);
    if (
      (Number.isFinite(callsForWork) && splitTasks.length > callsForWork) ||
      (Number.isFinite(callsTotal) && splitTasks.length + requiredReviewCalls > callsTotal)
    ) {
      return {
        ok: false,
        reason: 'CALL_BUDGET_EXCEEDED',
        action: RECOVERY_ACTIONS.REQUIRE_DELTA_CARD,
        delta: { addedCalls: splitTasks.length },
      };
    }
  }

  for (const t of splitTasks) {
    if (isPaidCandidate(t) && t.approvedInCard !== true) {
      return {
        ok: false,
        reason: 'PAID_EXPANSION_REQUIRES_DELTA_CARD',
        action: RECOVERY_ACTIONS.REQUIRE_DELTA_CARD,
        delta: { paidTaskId: t.id },
      };
    }
  }

  return {
    ok: true,
    splitTasks: clone(splitTasks),
    serialPairs,
    preservedDiffs: clone(originalPlan.preservedDiffs || []),
  };
}

// ---------------------------------------------------------------- 四类恢复动作决策

function isCandidateApprovedInCard(candidate, approvedMemberIds) {
  if (!isPlainRecord(candidate)) return false;
  if (candidate.approvedInCard === false) return false;
  if (approvedMemberIds instanceof Set && approvedMemberIds.size > 0) {
    const cid = candidate.memberId || candidate.id;
    return Boolean(cid && approvedMemberIds.has(cid));
  }
  return candidate.approvedInCard === true;
}

function decideCandidateFallback({
  candidates = [],
  currentMember = {},
  activeRoles = {},
  role = 'writer',
  approvedMemberIds = null,
  cooldowns = {},
  now = Date.now(),
  card = null,
  requireSameTool = false,
  requireSameOrLowerTier = false,
}) {
  const rejected = [];
  const currentId = currentMember.memberId || currentMember.id || null;
  const currentModel = currentMember.model || null;
  const currentToolId = currentMember.toolId || null;
  const currentTier = Number.isFinite(currentMember.tierRank) ? currentMember.tierRank : Infinity;
  const currentCost = Number.isFinite(currentMember.estimatedCost) ? currentMember.estimatedCost : 0;

  for (const cand of candidates) {
    if (!isPlainRecord(cand)) continue;
    const candKey = `${cand.memberId || cand.providerId || ''}:${cand.model || ''}`;
    if (cand.memberId && cand.memberId === currentId && (!requireSameTool || cand.model === currentModel)) {
      rejected.push({ candidate: candKey, reason: 'SAME_CANDIDATE' });
      continue;
    }
    if (requireSameTool && (!currentToolId || cand.toolId !== currentToolId)) {
      rejected.push({ candidate: candKey, reason: 'DIFFERENT_TOOL' });
      continue;
    }
    if (!isCandidateApprovedInCard(cand, approvedMemberIds)) {
      rejected.push({ candidate: candKey, reason: 'NOT_IN_APPROVED_CARD' });
      continue;
    }
    // 永不自动转到按量付费或新增付费渠道，无视工具付费回退开关
    if (isPaidCandidate(cand)) {
      rejected.push({ candidate: candKey, reason: 'PAID_AUTO_FALLBACK_FORBIDDEN' });
      continue;
    }
    if (requireSameOrLowerTier) {
      if (Number.isFinite(cand.tierRank) && cand.tierRank > currentTier) {
        rejected.push({ candidate: candKey, reason: 'TIER_UPGRADE_REQUIRES_OWNER' });
        continue;
      }
      if (Number.isFinite(cand.estimatedCost) && cand.estimatedCost > currentCost) {
        rejected.push({ candidate: candKey, reason: 'COST_INCREASE_REQUIRES_OWNER' });
        continue;
      }
    }
    const cd = cooldowns[cand.providerId] || cooldowns[cand.memberId] || cand.cooldown || null;
    const probe = canProbeChannel({ cooldown: cd, now, card });
    if (!probe.allowed && probe.reason === 'IN_COOLDOWN') {
      rejected.push({ candidate: candKey, reason: 'IN_COOLDOWN' });
      continue;
    }
    const vendorCheck = checkCrossVendorEligibility({ candidate: cand, role, activeRoles });
    if (!vendorCheck.ok) {
      rejected.push({ candidate: candKey, reason: vendorCheck.reason });
      continue;
    }
    return { selected: clone(cand), vendor: vendorCheck.vendor, rejected };
  }

  return { selected: null, rejected };
}

function decideActionForCategory(attribution, context = {}) {
  const now = Number.isFinite(context.now) ? context.now : Date.now();
  const card = isPlainRecord(context.card) ? context.card : null;
  const currentMember = isPlainRecord(context.currentMember) ? context.currentMember : {};
  const candidates = Array.isArray(context.candidates) ? context.candidates : [];
  const cooldowns = isPlainRecord(context.cooldowns) ? context.cooldowns : {};
  const activeRoles = isPlainRecord(context.activeRoles) ? context.activeRoles : {};
  const approvedMemberIds =
    card && Array.isArray(card.approvedMemberIds) ? new Set(card.approvedMemberIds) : null;
  const ownerLocked = Boolean(context.ownerLocked || currentMember.ownerLocked);
  const evidence = isPlainRecord(context.evidence) ? context.evidence : {};

  if (attribution.category === 'rate_limit') {
    const currentCd =
      cooldowns[currentMember.providerId] ||
      cooldowns[currentMember.memberId] ||
      evidence.providerCooldown ||
      (Number.isFinite(attribution.resetAt) ? { blocked: true, until: attribution.resetAt } : { blocked: true });
    const probeCheck = canProbeChannel({ cooldown: currentCd, now, card });

    if (!ownerLocked) {
      const alt = decideCandidateFallback({
        candidates,
        currentMember,
        activeRoles,
        role: context.role || 'writer',
        approvedMemberIds,
        cooldowns,
        now,
        card,
      });
      if (alt.selected) {
        return {
          action: RECOVERY_ACTIONS.SKIP_CHANNEL,
          allowAutoRecovery: true,
          allowModelProbe: false,
          selectedCandidate: alt.selected,
          reason: `跳过限频/冷却渠道，改用异厂卡内非付费渠道 ${alt.selected.memberId || alt.selected.providerId}`,
          rejectedCandidates: alt.rejected,
        };
      }
    }

    const deadline = card && Number.isFinite(card.deadline) ? card.deadline : null;
    const cardValid = !card || (card.expired !== true && card.valid !== false);
    const resetAt = attribution.resetAt;
    if (!probeCheck.allowed && Number.isFinite(resetAt) && cardValid && (deadline === null || resetAt < deadline)) {
      return {
        action: RECOVERY_ACTIONS.WAIT_COOLDOWN,
        allowAutoRecovery: true,
        allowModelProbe: false,
        resumeAt: resetAt,
        resetSource: attribution.resetSource || 'provider-cooldown',
        recheckMode: 'quota_only',
        reason: '渠道冷却中：不发模型探针，等待已知恢复时间后重查额度。',
      };
    }

    if (probeCheck.allowed) {
      return {
        action: RECOVERY_ACTIONS.RECHECK_QUOTA,
        allowAutoRecovery: true,
        allowModelProbe: false,
        recheckMode: 'quota_only',
        reason: '冷却已到期且旧卡有效，仅重查额度。',
      };
    }

    return {
      action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      allowAutoRecovery: false,
      allowModelProbe: false,
      needsOwner: true,
      reason: ownerLocked
        ? '当前人选被老板锁定且处于限频冷却，暂停等待老板处理。'
        : '恢复时间不明或超出截止期限，且无合格免费替代渠道，暂停交老板处理。',
    };
  }

  if (attribution.category === 'environment') {
    const envMeta = isPlainRecord(context.environment) ? context.environment : {};
    const toolPreflightOk = envMeta.toolPreflightOk !== false && !evidence.toolUnavailable;
    const sandboxPreflightOk = envMeta.sandboxPreflightOk !== false && !evidence.sandboxUnavailable;
    const testEnvOk = envMeta.testEnvOk !== false && !evidence.testEnvUnavailable;

    if (!toolPreflightOk || !sandboxPreflightOk || !testEnvOk) {
      return {
        action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
        allowAutoRecovery: false,
        needsOwner: true,
        faultEvidence: clone({
          startupFailed: Boolean(evidence.startupFailed),
          preflightFailed: Boolean(evidence.preflightFailed),
          adapterHandshakeError: Boolean(evidence.adapterHandshakeError),
          modelEnvError: Boolean(evidence.modelEnvError),
          toolPreflightOk,
          sandboxPreflightOk,
          testEnvOk,
        }),
        reason: '工具、沙盒或测试环境不可用，立即停止并保留故障证据。',
      };
    }

    if (evidence.tempEnvRepairable === true && !evidence.tempEnvRepaired) {
      return {
        action: RECOVERY_ACTIONS.REPAIR_TEMP_ENV,
        allowAutoRecovery: true,
        faultEvidence: clone(evidence.faultEvidence || {}),
        reason: '先修复已授权的临时环境。',
      };
    }

    const localizedToModel = Boolean(evidence.modelEnvError === true || evidence.modelPathFault === true);
    if (localizedToModel && !ownerLocked) {
      const sameTool = decideCandidateFallback({
        candidates,
        currentMember,
        activeRoles,
        role: context.role || 'writer',
        approvedMemberIds,
        cooldowns,
        now,
        card,
        requireSameTool: true,
      });
      if (sameTool.selected) {
        return {
          action: RECOVERY_ACTIONS.FALLBACK_SAME_TOOL_MODEL,
          allowAutoRecovery: true,
          selectedCandidate: sameTool.selected,
          verifiedVendor: sameTool.vendor,
          rejectedCandidates: sameTool.rejected,
          reason: `同工具模型路径故障且预检通过，回退至同工具异厂免费模型 ${sameTool.selected.model}`,
        };
      }
    }

    return {
      action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      allowAutoRecovery: false,
      needsOwner: true,
      faultEvidence: clone(evidence.faultEvidence || {}),
      reason: ownerLocked
        ? '环境/模型故障且人选已由老板锁定，暂停交老板确认。'
        : '环境故障无法在同工具安全回退（已拒绝付费/同厂/未知厂商模型），暂停并保留故障证据。',
    };
  }

  if (attribution.category === 'task_too_large') {
    const splitRes = validateTaskSplit({
      originalPlan: context.originalPlan,
      splitTasks: context.splitTasks,
      scopeTable: context.scopeTable,
      dependencyGraph: context.dependencyGraph,
      candidateGraph: context.candidateGraph,
      beforeContracts: context.beforeContracts,
      afterContracts: context.afterContracts,
      budgetSnapshot: context.budgetSnapshot,
      requiredReviewCalls: context.requiredReviewCalls,
    });
    if (splitRes.ok) {
      return {
        action: RECOVERY_ACTIONS.SPLIT_PENDING_TASKS,
        allowAutoRecovery: true,
        splitTasks: splitRes.splitTasks,
        serialPairs: splitRes.serialPairs,
        preservedDiffs: splitRes.preservedDiffs,
        reason: '已按 B 验收 ID、C2 归属与 C1 契约边验证拆分待开工项并保留已成功差异。',
      };
    }
    return {
      action: splitRes.action || RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      allowAutoRecovery: false,
      needsOwner: true,
      delta: splitRes.delta || null,
      reason: splitRes.reason || '无法在不扩权的情况下拆小待开工项，需要补卡或老板确认。',
    };
  }

  // weak_capability
  if (attribution.hasTestFailureEvidence) {
    const ownership = isPlainRecord(context.testOwnership) ? context.testOwnership : null;
    if (!ownership || ownership.verified !== true) {
      return {
        action: RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE,
        status: 'pending_verification',
        allowAutoRecovery: false,
        softDependencyMissing: 'R11-D',
        missingPaths: ownership?.missingPaths || [],
        missingAcceptanceIds: ownership?.missingAcceptanceIds || [],
        reason: '缺少测试归属证据（R11-D 软依赖未到位），保留待核对状态并暂停改派。',
      };
    }
  }

  if (ownerLocked) {
    return {
      action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      allowAutoRecovery: false,
      needsOwner: true,
      reason: '当前人选已被老板锁定，需老板确认后才可替换或升档。',
    };
  }

  const budgetSnap = isPlainRecord(context.budgetSnapshot) ? context.budgetSnapshot : null;
  if (budgetSnap && Number.isFinite(budgetSnap.callsRemainingTotal) && budgetSnap.callsRemainingTotal < 2) {
    return {
      action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
      allowAutoRecovery: false,
      needsOwner: true,
      reason: '预算不足以支持换人重跑与后续复核，暂停交老板确认。',
    };
  }

  const replacement = decideCandidateFallback({
    candidates,
    currentMember,
    activeRoles,
    role: context.role || 'writer',
    approvedMemberIds,
    cooldowns,
    now,
    card,
    requireSameOrLowerTier: true,
  });

  if (replacement.selected) {
    const selectionReason =
      typeof replacement.selected.selectionReason === 'string' && replacement.selected.selectionReason.trim()
        ? replacement.selected.selectionReason.trim()
        : `同合同能力不足，在预算内换用卡内同价位异厂免费成员 ${replacement.selected.memberId || replacement.selected.model}`;
    return {
      action: RECOVERY_ACTIONS.REASSIGN_MEMBER,
      allowAutoRecovery: true,
      selectedCandidate: replacement.selected,
      verifiedVendor: replacement.vendor,
      selectionReason,
      rejectedCandidates: replacement.rejected,
      reason: selectionReason,
    };
  }

  return {
    action: RECOVERY_ACTIONS.PAUSE_FOR_OWNER,
    allowAutoRecovery: false,
    needsOwner: true,
    rejectedCandidates: replacement.rejected,
    reason: '卡内无合格同价位非付费异厂替代人选（需升档、名单外或多花钱均需老板确认）。',
  };
}

// ---------------------------------------------------------------- 状态存储与主判定

function blankRecoveryState() {
  return {
    version: RECOVERY_STATE_VERSION,
    issues: {},
    revisedIssues: [],
    processedEvents: {},
    sentCalls: {},
    cooldowns: {},
  };
}

function normalizeRecoveryState(raw) {
  if (!isPlainRecord(raw) || raw.version !== RECOVERY_STATE_VERSION) return null;
  const state = blankRecoveryState();
  if (isPlainRecord(raw.issues)) state.issues = clone(raw.issues);
  if (Array.isArray(raw.revisedIssues)) state.revisedIssues = raw.revisedIssues.map(String);
  if (isPlainRecord(raw.processedEvents)) state.processedEvents = clone(raw.processedEvents);
  if (isPlainRecord(raw.sentCalls)) state.sentCalls = clone(raw.sentCalls);
  if (isPlainRecord(raw.cooldowns)) state.cooldowns = clone(raw.cooldowns);
  return state;
}

function createRecoveryStore(options = {}) {
  // 选项是白名单：多传一个（拼错的 storePath、或者想当然的 state / persist）就返回错误，
  // 不静默忽略。静默忽略最坑的是「以为持久化了」——换人/重启后计数其实活在内存里，
  // 轮数封顶和「改计划只改一次」当场归零。要持久化必须走 storePath。
  const invalid = (detail, unknownOptions = []) => ({
    ok: false,
    error: RECOVERY_STORE_INVALID_OPTIONS,
    code: RECOVERY_STORE_INVALID_OPTIONS,
    detail,
    unknownOptions,
  });
  if (!isPlainRecord(options)) return invalid('createRecoveryStore 只接受选项对象（{ storePath, now }）。');
  const unknownOptions = Object.keys(options).filter((key) => !STORE_OPTION_KEYS.includes(key));
  if (unknownOptions.length > 0) {
    return invalid(
      `createRecoveryStore 不认识的选项：${unknownOptions.join('、')}（只认 ${STORE_OPTION_KEYS.join('、')}）。`
        + '换人 / 重启要沿用计数必须显式传 storePath，否则只是内存态。',
      unknownOptions,
    );
  }
  const { storePath = null, now = Date.now } = options;
  if (storePath !== null && (typeof storePath !== 'string' || !storePath.trim())) {
    return invalid('createRecoveryStore 的 storePath 必须是非空字符串或 null。');
  }
  if (typeof now !== 'function' && !Number.isFinite(now)) {
    return invalid('createRecoveryStore 的 now 必须是函数或有限数字。');
  }
  const clock = typeof now === 'function' ? now : () => now;
  let state = blankRecoveryState();
  let corrupt = false;

  if (storePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      const normalized = normalizeRecoveryState(raw);
      if (!normalized) corrupt = true;
      else state = normalized;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') corrupt = true;
    }
  }

  function persist() {
    if (corrupt) return { ok: false, error: 'RECOVERY_STORE_CORRUPT' };
    if (!storePath) return { ok: true };
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
      const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, storePath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: 'RECOVERY_STORE_WRITE_FAILED', detail: err?.message || String(err) };
    }
  }

  function recordSentCall(call, evidence) {
    const callId = call?.callId || evidence?.callId || null;
    const status = call?.status || evidence?.callStatus || null;
    if (!callId || !status) return;
    const existing = state.sentCalls[callId];
    const isSent = status === 'intended' || status === 'sent' || Boolean(existing?.charged);
    state.sentCalls[callId] = {
      callId,
      status,
      charged: isSent,
      doNotResend: Boolean(
        existing?.doNotResend ||
          ((status === 'intended' || status === 'sent') &&
            (evidence?.timedOut || evidence?.cancelled || evidence?.inFlightUnsettled))
      ),
      updatedAt: clock(),
    };
  }

  function reconcileOnRestart() {
    if (corrupt) {
      return { ok: false, halt: true, error: 'RECOVERY_STORE_CORRUPT', inFlightCalls: [] };
    }
    const inFlightCalls = [];
    let changed = false;
    for (const rec of Object.values(state.sentCalls)) {
      if (rec && (rec.status === 'intended' || rec.status === 'sent')) {
        if (!rec.doNotResend || !rec.charged) {
          rec.doNotResend = true;
          rec.charged = true;
          rec.updatedAt = clock();
          changed = true;
        }
        inFlightCalls.push(clone(rec));
      }
    }
    if (changed) persist();
    return {
      ok: true,
      halt: false,
      inFlightCalls,
      issueCount: Object.keys(state.issues).length,
      revisedIssues: state.revisedIssues.slice(),
    };
  }

  function decide(input = {}) {
    if (corrupt) {
      return {
        ok: false,
        action: RECOVERY_ACTIONS.STOP_HARD_BLOCK,
        reason: 'ledger_inconsistency',
        allowAutoRecovery: false,
        halt: true,
      };
    }

    const eventId = typeof input.eventId === 'string' && input.eventId.trim() ? input.eventId.trim() : null;
    if (eventId && state.processedEvents[eventId]) {
      return {
        ...clone(state.processedEvents[eventId]),
        idempotentReplay: true,
      };
    }

    const nowTs = Number.isFinite(input.now) ? input.now : clock();
    const evidence = isPlainRecord(input.evidence) ? input.evidence : {};
    const call = isPlainRecord(input.call) ? input.call : {};
    recordSentCall(call, evidence);

    // 同步冷却状态（若本次出现新的已知限频冷却）
    const currentMember = isPlainRecord(input.currentMember) ? input.currentMember : {};
    const cd = isPlainRecord(evidence.providerCooldown) ? evidence.providerCooldown : null;
    if (cd && (cd.active || cd.blocked) && currentMember.providerId) {
      state.cooldowns[currentMember.providerId] = {
        blocked: true,
        until: Number.isFinite(cd.resetAt) ? cd.resetAt : null,
        resetSource: cd.resetSource || null,
        updatedAt: nowTs,
      };
    }

    const issueKey = computeStableIssueKey({
      ...(isPlainRecord(input.issue) ? input.issue : {}),
      parentIssueKey: input.parentIssueKey || input.issue?.parentIssueKey,
      acceptanceId: input.acceptanceId,
      acceptanceIds: input.acceptanceIds,
      acceptanceItems: input.acceptanceItems,
      contractEdges: input.contractEdges || input.beforeContracts,
      failingTestPaths: evidence.failingTestPaths,
      targetPaths: input.targetPaths,
      testCaseIds: evidence.testCaseIds,
      failureSignature: evidence.failureSignature,
    });

    const saveResult = (res) => {
      if (eventId) state.processedEvents[eventId] = clone(res);
      persist();
      return res;
    };

    // 1. 硬阻断优先
    const hardBlock = checkHardBlocks(input);
    if (hardBlock.blocked) {
      return saveResult({
        ok: false,
        issueKey,
        action: hardBlock.action,
        reason: hardBlock.reason,
        allowAutoRecovery: false,
        hardBlock,
        idempotentReplay: false,
      });
    }

    // 2. 更新连续失败计数与单问题轮数封顶（绝不因重启/换人/改任务名重置）
    const prev = state.issues[issueKey] || {
      issueKey,
      streak: 0,
      totalRounds: 0,
      planRevisions: 0,
      history: [],
    };
    const nextStreak = prev.streak + 1;
    const nextTotalRounds = prev.totalRounds + 1;
    const revisedSet = new Set(state.revisedIssues);

    const budget = isPlainRecord(input.budgetSnapshot) ? input.budgetSnapshot : {};
    const canRetryByBudget =
      input.canRetry !== false &&
      (!Number.isFinite(budget.callsRemainingForWork) || budget.callsRemainingForWork >= 2) &&
      (!Number.isFinite(budget.callsRemainingTotal) || budget.callsRemainingTotal >= 3);
    const withinGlobalRoundCap =
      !isPlainRecord(input.run) ||
      !Number.isFinite(input.run.round) ||
      !Number.isFinite(input.run.maxRounds) ||
      input.run.round < input.run.maxRounds;

    const strictTwoRoundPath = Boolean(input.strictTwoRoundPath);
    const stuckKeys = nextStreak >= 2 ? [{ key: issueKey, streak: nextStreak }] : [];
    const r10PlanAction = planRecovery(
      stuckKeys,
      revisedSet,
      Boolean(canRetryByBudget && withinGlobalRoundCap)
    );

    let roundCapExceeded = false;
    let requiresPlanRevision = false;
    if (strictTwoRoundPath && (nextStreak >= STRICT_MAX_ISSUE_ROUNDS || nextTotalRounds >= STRICT_MAX_ISSUE_ROUNDS)) {
      roundCapExceeded = true;
    } else if (nextTotalRounds >= MAX_ISSUE_ROUNDS || nextStreak >= MAX_ISSUE_ROUNDS) {
      roundCapExceeded = true;
    } else if (prev.planRevisions >= MAX_PLAN_REVISIONS_PER_ISSUE) {
      // 已经改过一次计划：改计划的额度用完，不再「再改一次看看」。
      // revisedSet 是同一件事的持久化形式（state.revisedIssues），两条都查，日志被手改也拦得住。
      roundCapExceeded = true;
    } else if (revisedSet.has(issueKey)) {
      roundCapExceeded = true;
    } else if (r10PlanAction === 'stop') {
      roundCapExceeded = true;
    } else if (r10PlanAction === 'revise') {
      requiresPlanRevision = true;
      revisedSet.add(issueKey);
    }

    const nextPlanRevisions = requiresPlanRevision ? prev.planRevisions + 1 : prev.planRevisions;
    state.issues[issueKey] = {
      issueKey,
      streak: nextStreak,
      totalRounds: nextTotalRounds,
      planRevisions: nextPlanRevisions,
      history: [...prev.history, { eventId, at: nowTs, round: nextTotalRounds, revised: requiresPlanRevision }],
    };
    state.revisedIssues = [...revisedSet];

    if (roundCapExceeded) {
      return saveResult({
        ok: false,
        issueKey,
        streak: nextStreak,
        totalRounds: nextTotalRounds,
        planRevisions: nextPlanRevisions,
        action: RECOVERY_ACTIONS.STOP_STUCK,
        allowAutoRecovery: false,
        needsOwner: true,
        reason: strictTwoRoundPath
          ? '更严路径达到两轮上限，停止自动恢复。'
          : '同一问题已达轮数/改计划上限（最多 3 轮且只改计划 1 次），停止交老板处理。',
        idempotentReplay: false,
      });
    }

    // 3. 四类归因
    const attribution = attributeFailure(input);
    if (!attribution.ok) {
      return saveResult({
        ok: false,
        issueKey,
        streak: nextStreak,
        totalRounds: nextTotalRounds,
        planRevisions: nextPlanRevisions,
        requiresPlanRevision,
        status: attribution.status,
        action: attribution.action,
        allowAutoRecovery: false,
        diagnostics: attribution.diagnostics,
        idempotentReplay: false,
      });
    }

    // 4. 若涉及测试失败且调用方未显式传入已核实的 testOwnership，自动用 C2 归属表或 D 外部载荷核对
    let resolvedTestOwnership = input.testOwnership || null;
    if (!resolvedTestOwnership && attribution.hasTestFailureEvidence) {
      resolvedTestOwnership = resolveTestOwnership({
        scopeTable: input.scopeTable || null,
        failingTestPaths: evidence.failingTestPaths || [],
        failingAcceptanceIds: normalizeAcceptanceIdList(input),
        externalTestOwnership: input.externalTestOwnership || null,
      });
    }

    const mergedCooldowns = { ...state.cooldowns, ...(isPlainRecord(input.cooldowns) ? input.cooldowns : {}) };
    const decision = decideActionForCategory(attribution, {
      ...input,
      now: nowTs,
      cooldowns: mergedCooldowns,
      testOwnership: resolvedTestOwnership,
    });

    return saveResult({
      ok: true,
      issueKey,
      streak: nextStreak,
      totalRounds: nextTotalRounds,
      planRevisions: nextPlanRevisions,
      requiresPlanRevision,
      category: attribution.category,
      testOwnership: resolvedTestOwnership,
      ...decision,
      idempotentReplay: false,
    });
  }

  function markIssueResolved(issueKey) {
    if (corrupt) return { ok: false, error: 'RECOVERY_STORE_CORRUPT' };
    if (typeof issueKey === 'string' && state.issues[issueKey]) {
      state.issues[issueKey].streak = 0;
      persist();
      return { ok: true, issue: clone(state.issues[issueKey]) };
    }
    return { ok: true, issue: null };
  }

  function status() {
    if (corrupt) return { ok: false, error: 'RECOVERY_STORE_CORRUPT' };
    return { ok: true, ...clone(state) };
  }

  return {
    storePath,
    decide,
    markIssueResolved,
    reconcileOnRestart,
    status,
  };
}

function evaluateRecovery(input = {}) {
  const store = createRecoveryStore({ now: Number.isFinite(input.now) ? input.now : Date.now() });
  return store.decide(input);
}

module.exports = {
  RECOVERY_STATE_VERSION,
  MAX_ISSUE_ROUNDS,
  STRICT_MAX_ISSUE_ROUNDS,
  MAX_PLAN_REVISIONS_PER_ISSUE,
  FAILURE_CATEGORIES,
  HARD_BLOCK_REASONS,
  RECOVERY_ACTIONS,
  computeStableIssueKey,
  checkHardBlocks,
  verifyHostEvidence,
  resolveTestOwnership,
  isPaidCandidate,
  checkCrossVendorEligibility,
  canProbeChannel,
  attributeFailure,
  validateTaskSplit,
  decideActionForCategory,
  createRecoveryStore,
  evaluateRecovery,
};
