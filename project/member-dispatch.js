// Trusted host entry points. Desktop sender and selection checks belong to
// the caller, before it passes an authenticated actor to this module.
const { randomUUID } = require('node:crypto');
const { createMemberQuestions } = require('./member-questions');

const MODES = ['auto', 'group', 'independent'];
const DRAFT_TTL_MS = 30 * 60 * 1000;
const RECEIPT_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_DRAFTS = 128;
const MAX_CONFIRM_RECEIPTS = 256;

function reject(error, detail = error) {
  return { ok: false, error, detail };
}

function authenticated(actor, role) {
  return actor?.role === role && typeof actor.id === 'string' && actor.id.trim() === actor.id && actor.id.length > 0;
}

function isRoleSplitAllowedInMode(mode) {
  if (!MODES.includes(mode)) return reject('INVALID_MODE', `未知协作模式：${String(mode)}`);
  if (mode === 'independent') {
    return reject('MODE_FORBIDS_ROLE_SPLIT', '各自独立模式禁止按模块派工或拼取落选文件。');
  }
  return { ok: true, mode };
}

function sameBinding(left, right) {
  return Boolean(left && right && left.spaceId === right.spaceId
    && left.bindingEpoch === right.bindingEpoch && left.folderId === right.folderId);
}

function validateProposal(input) {
  const bounded = (text, max) => typeof text === 'string' && text.trim() && Buffer.byteLength(text, 'utf8') <= max;
  if (!bounded(input.goal, 8192) || !Array.isArray(input.acceptance) || !input.acceptance.length
    || input.acceptance.length > 20) return false;
  const ids = new Set(input.acceptance.map(entry => entry?.id));
  return ids.size === input.acceptance.length && input.acceptance.every(entry =>
    typeof entry?.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(entry.id) && bounded(entry.text, 2048));
}

function validateLeaderMemberProposal(input) {
  return Boolean(input && typeof input === 'object' && !Array.isArray(input)
    && input.memberId === 'qoder' && validateProposal(input)
    && typeof input.selectionReason === 'string' && input.selectionReason.trim()
    && Buffer.byteLength(input.selectionReason, 'utf8') <= 1024);
}

function planRecovery(stuckKeys, revisedIssues, canRetry) {
  if (stuckKeys.length === 0) return 'continue';
  if (!canRetry || stuckKeys.some(({ key, streak }) => streak >= 3 || revisedIssues.has(key))) return 'stop';
  return 'revise';
}

function revisePendingPlan(plan, amendment, limits) {
  if (amendment?.baseRevision !== plan.revision) return reject('STALE_PLAN_REVISION');
  if (typeof amendment.reason !== 'string' || !amendment.reason.trim()
    || !Array.isArray(amendment.tasks) || amendment.tasks.some(task => !task || typeof task !== 'object' || typeof task.id !== 'string'
      || (task.writeScope != null && !Array.isArray(task.writeScope))
      || (task.acceptanceIds != null && !Array.isArray(task.acceptanceIds)))) return reject('INVALID_PLAN_AMENDMENT');
  const started = plan.tasks.filter(task => task.status !== 'pending');
  const startedIds = new Set(started.map(task => task.id));
  if (amendment.tasks.some(task => startedIds.has(task.id))) return reject('TASK_ALREADY_STARTED');
  const allowedPaths = new Set(limits.allowedPaths);
  const acceptance = new Set(limits.acceptanceIds);
  const addedCalls = Math.max(0, amendment.tasks.length - limits.remainingCalls);
  const paths = [...new Set(amendment.tasks.flatMap(task => task.writeScope || []))]
    .filter(file => ![...allowedPaths].some(allowed => limits.isWithinWriteScope
      ? limits.isWithinWriteScope(file, allowed) : file === allowed));
  const acceptanceIds = [...new Set(amendment.tasks.flatMap(task => task.acceptanceIds || []))]
    .filter(id => !acceptance.has(id));
  const selections = amendment.tasks.filter(task => limits.allowsSelection && !limits.allowsSelection(task))
    .map(({ providerId, model, strength, capability }) => ({ providerId, model, strength, capability }));
  if (addedCalls || paths.length || acceptanceIds.length || selections.length) {
    return { ...reject('PLAN_DELTA_APPROVAL_REQUIRED'), delta: { addedCalls, paths, acceptanceIds, selections } };
  }
  const tasks = [...started, ...amendment.tasks.map(task => ({ ...task, status: 'pending' }))];
  const covered = new Set(tasks.filter(task => !['failed', 'skipped', 'cancelled'].includes(task.status))
    .flatMap(task => task.acceptanceIds || []));
  const requiredAcceptanceIds = Array.isArray(limits.requiredAcceptanceIds)
    ? limits.requiredAcceptanceIds
    : plan.tasks.flatMap(task => task.acceptanceIds || []);
  if (requiredAcceptanceIds.some(id => !covered.has(id))) {
    return reject('ACCEPTANCE_COVERAGE_LOST');
  }
  if (limits.validate) {
    const checked = limits.validate(tasks);
    if (!checked.ok) return checked;
  }
  return { ok: true, plan: { ...plan, revision: plan.revision + 1, reason: amendment.reason.trim(), tasks } };
}

function createMemberDispatch({ getBinding, prepare, start, getMode, commitMode, now = Date.now }) {
  const drafts = new Map();
  const receipts = new Map();
  let localMode = { mode: 'auto', modeRevision: 0 };
  let modeBinding;
  let tail = Promise.resolve();

  function prune(binding) {
    const time = now();
    for (const [id, entry] of drafts) {
      if (!entry.starting && (entry.expiresAt <= time || !sameBinding(binding, entry.binding))) drafts.delete(id);
    }
    for (const [id, receipt] of receipts) {
      if (receipt.expiresAt <= time || !sameBinding(binding, receipt.binding)) receipts.delete(id);
    }
  }

  function modeFor(binding) {
    if (!sameBinding(binding, modeBinding)) {
      modeBinding = binding;
      localMode = { mode: 'auto', modeRevision: 0 };
    }
    return getMode ? getMode(binding) : localMode;
  }

  function setMode({ mode, modeRevision, requestId } = {}, actor) {
    if (!authenticated(actor, 'owner')) return reject('INVALID_ACTOR');
    if (!MODES.includes(mode)) return reject('INVALID_MODE');
    const binding = getBinding();
    prune(binding);
    if (!binding) return reject('INVALID_BINDING');
    const current = modeFor(binding);
    if (modeRevision !== current.modeRevision) return reject('STALE_REVISION');
    if (mode === current.mode) return { ok: true, ...current };
    const next = { mode, modeRevision: modeRevision + 1 };
    if (commitMode) commitMode({ binding, requestId, actor, current, next });
    localMode = next;
    for (const [id, draft] of drafts) {
      if (!draft.starting) drafts.delete(id);
    }
    return { ok: true, ...next };
  }

  async function propose(input = {}, actor) {
    const fromOwner = authenticated(actor, 'owner');
    if (!fromOwner && !authenticated(actor, 'leader')) return reject('INVALID_ACTOR');
    if (input.memberId !== 'qoder') {
      return fromOwner ? reject('UNSUPPORTED_DIRECT_MEMBER', '当前仅支持 @Qoder 直派。') : reject('UNSUPPORTED_MEMBER');
    }
    if (!validateProposal(input) || (!fromOwner && !validateLeaderMemberProposal(input))) return reject('INVALID_PROPOSAL');
    const binding = getBinding();
    prune(binding);
    if (!binding) return reject('INVALID_BINDING');
    const { mode, modeRevision } = modeFor(binding);
    if (input.modeRevision !== modeRevision) return reject('STALE_REVISION');
    if (!fromOwner && mode === 'independent') return reject('MODE_FORBIDS_LEADER');

    const source = fromOwner ? 'owner' : 'leader';
    const proposal = {
      source, memberId: 'qoder', goal: input.goal.trim(),
      acceptance: input.acceptance.map(({ id, text }) => ({ id, text: text.trim() })),
      selectionReason: fromOwner ? '' : input.selectionReason.trim(),
    };
    const prepared = await prepare({ input, proposal, binding });
    if (!prepared.ok) return prepared;
    if (!sameBinding(binding, getBinding()) || modeRevision !== modeFor(binding).modeRevision) return reject('STALE_REVISION');

    const planId = 'pplan-member-' + randomUUID();
    const revision = 1;
    prune(binding);
    if (drafts.size >= MAX_PENDING_DRAFTS) return reject('MEMBER_DRAFT_LIMIT');
    const { capability, reviewerPool, reviewerFamilies, testCommand, memberLimits, testFingerprint, qoderSandbox, writerFamily } = prepared.draft;
    const expiresAt = now() + DRAFT_TTL_MS;
    const card = {
      ...proposal, planId, revision, spaceId: binding.spaceId, bindingEpoch: binding.bindingEpoch,
      folderId: binding.folderId, projectName: prepared.draft.projectName, expiresAt,
      mode, modeRevision, capability, reviewerPool, reviewerFamilies, testCommand, testFingerprint, limits: memberLimits,
      writerFamily, risk: qoderSandbox?.residualRisk ?? null,
      answererRole: source === 'owner' || mode === 'independent' ? 'owner' : 'leader',
    };
    const draft = { ...prepared.draft, ...proposal, planId, revision, memberCard: structuredClone(card) };
    drafts.set(planId, { binding, draft, expiresAt, starting: false });
    return { ok: true, card: structuredClone(card) };
  }

  function confirm({ planId, revision } = {}, actor) {
    const work = tail.then(async () => {
      if (!authenticated(actor, 'owner')) return reject('INVALID_ACTOR');
      const binding = getBinding();
      prune(binding);
      const receipt = receipts.get(planId);
      if (receipt && receipt.revision === revision) return receipt.result;
      const entry = drafts.get(planId);
      if (!entry || entry.draft.revision !== revision) return reject('STALE_REVISION');
      const isCurrent = () => entry.expiresAt > now() && sameBinding(entry.binding, getBinding())
        && entry.draft.memberCard.modeRevision === modeFor(entry.binding).modeRevision;
      if (!isCurrent()) return reject('STALE_REVISION');
      entry.starting = true;
      try {
        const result = await start(entry.draft, { isCurrent, now });
        if (result.ok) {
          drafts.delete(planId);
          receipts.set(planId, { revision, binding: entry.binding, expiresAt: now() + RECEIPT_TTL_MS, result });
          if (receipts.size > MAX_CONFIRM_RECEIPTS) receipts.delete(receipts.keys().next().value);
        }
        return result;
      } catch (_) {
        return reject('MEMBER_START_FAILED', '派工启动失败，请核对项目状态后重试。');
      } finally {
        entry.starting = false;
        prune(getBinding());
      }
    });
    tail = work.catch(() => {});
    return work;
  }

  function getModeState() {
    const binding = getBinding();
    return binding ? { ...modeFor(binding) } : { mode: 'auto', modeRevision: 0 };
  }

  function getPendingDraft(planId) {
    prune(getBinding());
    const entry = drafts.get(planId);
    return entry ? structuredClone(entry.draft) : null;
  }

  return { propose, confirm, setMode, getModeState, getPendingDraft };
}

function createDispatchQuestions({ store, host, now = Date.now, secrets }) {
  function startAttempt(input) {
    // The host's commit point must also check this deadline after any budget
    // or lock wait it performs. Expired work must not reserve or commit.
    if (!Number.isSafeInteger(input.deadline) || now() >= input.deadline) return false;
    return host.startAttempt(input);
  }

  const questions = createMemberQuestions({ store, host: { ...host, startAttempt }, now, secrets });
  return { questions, startAttempt };
}

module.exports = {
  planRecovery,
  revisePendingPlan,
  createMemberDispatch,
  createDispatchQuestions,
  validateLeaderMemberProposal,
  isRoleSplitAllowedInMode,
};
