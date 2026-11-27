'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { canonicalize, parseIJson } = require('./member-events');
const { CREDENTIAL_SIGNATURES } = require('./candidate-gate');

const VERSION = 2;
const SPACE_ID = /^(?:casual|spc-[a-z0-9_-]{4,48})$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const LOCATORS = ['runId', 'round', 'taskId', 'attempt'];
const SCOPES = {
  project: [], draft: ['taskId'], run: ['runId'], round: ['runId', 'round'],
  attempt: LOCATORS, candidate: ['runId', 'round', 'candidateId'],
};
const REQUEST = ['schemaVersion', 'requestId', 'scope', 'to', 'action', 'causationId', 'result'];
const META = ['eventId', 'seq', 'recordedAt'];
const INTERNAL_ROLES = ['host', 'tester'];
const activeJournals = new Set();

function fail(code) {
  const message = code === 'UPGRADE_REQUIRED' ? '负责人自主度事件格式需要升级' : code;
  throw Object.assign(new Error(message), { code });
}

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value) && !/[\r\n]/.test(value);
const object = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const counter = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => counter(value) && value > 0;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\p{Cc}\u2028\u2029]/u.test(value);
const shortText = value => typeof value === 'string' && Buffer.byteLength(value) <= 4096
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const reason = value => shortText(value) && Boolean(value.trim());
const boolean = value => typeof value === 'boolean';
const oneOf = (...choices) => value => choices.includes(value);
const nullable = validate => value => value === null || validate(value);
const list = validate => value => Array.isArray(value) && value.length <= 256 && value.every(validate);
const distinct = (values, key) => new Set(values.map(key)).size === values.length;
const stringSet = value => list(id)(value) && distinct(value, item => item);
const date = value => matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function fields(value, schema) {
  return object(value) && Object.keys(value).length === Object.keys(schema).length
    && Object.entries(schema).every(([name, check]) => Object.hasOwn(value, name) && check(value[name]));
}

function hasKeys(value, names) {
  return object(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

const record = schema => value => fields(value, schema);
const ref = record({ kind: id, sha256: value => matches(SHA256, value) });
const refOf = kind => value => ref(value) && value.kind === kind;
const hash = value => createHash('sha256').update(canonicalize(value)).digest('hex');
const same = (left, right) => canonicalize(left) === canonicalize(right);
const unit = value => matches(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, value)
  && !Object.hasOwn(Object.prototype, value);
const money = check => value => list(record({ unit, amount: check }))(value)
  && distinct(value, item => item.unit);
const usage = record({ calls: counter, spend: money(counter) });
const modelFields = { provider: id, model: id, family: id };
const model = record(modelFields);
const roundLeader = record({ ...modelFields, settingsRevision: counter, round: counter });
const candidate = record({ ...modelFields, memberId: id, strength: id, quotaSource: nullable(id), paid: boolean });
const role = oneOf('leader', 'writer', 'reviewer', 'tester', 'discussant');
const mode = oneOf('auto', 'group', 'independent');
const relativePath = value => id(value) && !/[\\:]/.test(value)
  && (value === '.' || value.replace(/\/$/, '').split('/').every(segment => segment && segment !== '..' && segment !== '.'));

const CARD = {
  cardId: id, cardVersion: oneOf(VERSION), planRevision: positive, priorApprovalRef: nullable(refOf('approval')),
  source: oneOf('owner', 'leader'), spaceId: value => matches(SPACE_ID, value), bindingEpoch: counter,
  modeRevision: counter, goal: reason, acceptanceIds: stringSet,
  testFingerprint: value => matches(SHA256, value), risks: list(reason), deadline: date,
  roundLeader,
  scopePolicy: record({
    paths: list(relativePath), acceptanceIds: stringSet, capabilities: stringSet, quality: oneOf('best', 'balanced', 'economy'),
  }),
  selections: list(record({
    role, selected: candidate, alternatives: list(candidate), selectionReason: reason, deviationReason: nullable(reason),
  })),
  referenceSnapshotRef: ref,
  budget: record({
    estimatedCalls: nullable(counter), estimatedSpend: money(nullable(counter)), maxCalls: counter,
    maxSpend: money(counter), acceptanceReserve: usage, estimateRevision: positive, draftingUsed: usage,
  }),
  paidGrants: list(record({ ...modelFields, strength: id, purpose: id, unit, maxSpend: counter })),
  collaboration: record({ mode, source: oneOf('default', 'owner', 'leader'), memberIds: stringSet, discussionMaxCalls: counter }),
  alternatives: nullable(record({
    count: positive, perCandidate: list(record({ memberId: id, calls: nullable(counter), spend: money(nullable(counter)) })),
    multiplier: positive, baselineRef: ref, selectionRule: oneOf('one'),
    candidates: list(record({ candidateId: id, treeRef: ref })),
  })),
  assumptions: list(reason), decompositionReason: reason, clarificationRef: nullable(ref),
};

function validateCard(card) {
  if (!fields(card, CARD)) fail('INVALID_CARD');
  const { planRevision, priorApprovalRef, acceptanceIds, scopePolicy, budget, collaboration, alternatives } = card;
  if ((planRevision === 1 && priorApprovalRef !== null)
    || !same([...acceptanceIds].sort(), [...scopePolicy.acceptanceIds].sort())
    || (collaboration.mode === 'independent') !== (alternatives !== null)
    || budget.acceptanceReserve.calls > budget.maxCalls - budget.draftingUsed.calls) fail('INVALID_CARD');
  const spendLimits = new Map(budget.maxSpend.map(({ unit, amount }) => [unit, amount]));
  const reserve = new Map(budget.acceptanceReserve.spend.map(({ unit, amount }) => [unit, amount]));
  const used = new Map(budget.draftingUsed.spend.map(({ unit, amount }) => [unit, amount]));
  for (const name of new Set([...reserve.keys(), ...used.keys()])) {
    if (!spendLimits.has(name) || (reserve.get(name) ?? 0) > spendLimits.get(name) - (used.get(name) ?? 0)) {
      fail('INVALID_CARD');
    }
  }
  if (alternatives && (collaboration.source !== 'owner' || collaboration.discussionMaxCalls !== 0
    || alternatives.count !== alternatives.perCandidate.length || alternatives.count !== collaboration.memberIds.length
    || !same([...collaboration.memberIds].sort(), alternatives.perCandidate.map(entry => entry.memberId).sort())
    || alternatives.candidates.length > alternatives.count || !distinct(alternatives.candidates, entry => entry.candidateId))) {
    fail('INVALID_CARD');
  }
}

function checkSensitive(value, secrets) {
  if (typeof value === 'string') {
    if (secrets.some(secret => value.includes(secret)) || CREDENTIAL_SIGNATURES.some(({ re }) => re.test(value))) {
      fail('SENSITIVE_INPUT');
    }
  } else if (Array.isArray(value)) {
    for (const item of value) checkSensitive(item, secrets);
  } else if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      checkSensitive(key, secrets);
      checkSensitive(item, secrets);
    }
  }
}

function freezeJson(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function freezeAutonomyCard(input) {
  validateCard(input);
  checkSensitive(input, []);
  const card = parseIJson(canonicalize(input));
  return freezeJson({ card, cardRef: { kind: 'card', sha256: hash(card) } });
}

// Each row declares the actor, exact scope, request payload and persisted host fields.
const ACTIONS = {
  'leader.bindingScheduled': ['owner', ['project'], {
    model, expectedSettingsRevision: counter, effectiveRound: counter,
  }, { settingsRevision: positive }],
  'leader.bindingActivated': ['host', ['round'], {}, { roundLeader }],
  'plan.amendmentProposed': ['leader', ['round'], {
    basePlanRevision: positive, deltaRef: ref, reason, requiresApproval: boolean,
  }, {}],
  'plan.amendmentApplied': ['host', ['round'], {}, {
    planRevision: positive, approvalRef: refOf('approval'), remainingBudgetRef: ref,
  }],
  'clarification.requested': ['leader', ['draft'], {
    requirementId: id, questionRef: ref, optionsRef: ref, questionVersion: positive,
    optionIds: value => stringSet(value) && value.length >= 2 && value.length <= 8,
  }, {}],
  'clarification.answered': ['owner', ['draft'], { questionVersion: positive, optionId: id }, {}],
  'discussion.requested': ['leader', ['round'], { topic: reason, participantIds: stringSet, maxCalls: positive, planRevision: positive }, {}],
  'discussion.concluded': ['host', ['round'], {}, { repliesRef: ref, settlementRef: ref }],
  'alternative.frozen': ['host', ['candidate'], {}, { baselineRef: ref, treeRef: ref, candidateVersion: positive }],
  'alternative.selected': ['owner', ['round'], { candidateId: id, candidateVersion: positive }, { treeRef: ref }],
  'approval.requested': ['host', ['draft', 'run'], {}, { card: object, cardRef: refOf('card') }],
  'approval.decided': ['owner', ['draft', 'run'], {
    cardId: id, cardVersion: oneOf(VERSION), decision: oneOf('approve', 'reject'),
  }, { cardRef: refOf('card'), approvalRef: refOf('approval') }],
  // Shared facts retain their R9 meanings and are encoded in this journal.
  'run.started': ['host', ['run'], {}, { approvalRef: refOf('approval'), deadline: date }],
  'round.started': ['host', ['round'], {}, { snapshotRef: ref, writerId: id }],
  'effect.intended': ['host', ['run', 'round'], {}, { effectId: id, kind: id, subjectRef: ref }],
  'effect.resolved': ['host', ['run', 'round'], {}, { effectId: id, outcome: id, evidenceRef: ref }],
  'usage.reserved': ['host', ['run'], {}, { reservationId: id, purpose: id, reservationRef: ref }],
  'usage.settled': ['host', ['run'], {}, {
    reservationId: id, callId: nullable(id), amount: nullable(counter), unit,
    quality: oneOf('reported', 'estimated', 'unknown'), released: counter,
  }],
  'test.started': ['tester', ['attempt'], {}, { treeRef: ref, commandFingerprint: id }],
  'test.finished': ['tester', ['attempt'], {}, { treeRef: ref, exitCode: nullable(counter), termination: id }],
  'review.decided': ['reviewer', ['attempt'], { verdict: id, summary: shortText }, { treeRef: ref, findingsRef: ref }],
  'publish.started': ['host', ['attempt'], {}, { treeRef: ref, baseCheckpointRef: ref }],
  'publish.finished': ['host', ['attempt'], {}, { treeRef: ref, checkpointRef: nullable(ref), outcome: id }],
  'bubble.rendered': ['host', ['project', 'draft', 'run', 'round', 'attempt'], {}, {
    bubbleId: id, factEventId: value => matches(UUID, value), threadId: id, speakerId: id,
    recipientId: nullable(id), text: value => typeof value === 'string' && Buffer.byteLength(value) <= 64 * 1024, style: id,
  }],
};

const autonomyActionRoles = Object.freeze(Object.fromEntries(Object.entries(ACTIONS).map(([action, [actor]]) => [action, actor])));

function validateScope(scope, allowed, spaceId) {
  if (!object(scope) || !matches(SPACE_ID, scope.spaceId) || !counter(scope.bindingEpoch)
    || !LOCATORS.every(name => Object.hasOwn(scope, name))
    || ![scope.runId, scope.taskId].every(nullable(id))
    || ![scope.round, scope.attempt].every(nullable(counter))) fail('INVALID_EVENT');
  if (scope.spaceId !== spaceId) fail('OUT_OF_SCOPE');
  const isCandidate = Object.hasOwn(scope, 'candidateId');
  const names = ['spaceId', 'bindingEpoch', ...LOCATORS, ...(isCandidate ? ['candidateId'] : [])];
  if (!hasKeys(scope, names) || (isCandidate && !id(scope.candidateId))) fail('INVALID_EVENT');
  const locators = [...LOCATORS.filter(name => scope[name] !== null), ...(isCandidate ? ['candidateId'] : [])];
  if (!allowed.some(name => SCOPES[name].length === locators.length
    && SCOPES[name].every(locator => locators.includes(locator)))) fail('OUT_OF_SCOPE');
}

function validateRequest(input, who, spaceId) {
  if (!object(input) || !positive(input.schemaVersion) || !id(input.action)) fail('INVALID_EVENT');
  if (input.schemaVersion !== VERSION || !Object.hasOwn(ACTIONS, input.action)) fail('UPGRADE_REQUIRED');
  const [actor, allowed, result] = ACTIONS[input.action];
  if (!fields(who, { id, role: oneOf(actor) })) fail('INVALID_ROLE');
  if (!hasKeys(input, REQUEST) || !id(input.requestId) || !nullable(id)(input.to)
    || !nullable(value => matches(UUID, value))(input.causationId) || !fields(input.result, result)) fail('INVALID_EVENT');
  validateScope(input.scope, allowed, spaceId);
}

function sameBinding(left, right) {
  return left.spaceId === right.spaceId && left.bindingEpoch === right.bindingEpoch;
}

function withinScope(child, parent) {
  return sameBinding(child, parent) && LOCATORS.every(name => parent[name] === null || child[name] === parent[name])
    && (!parent.candidateId || child.candidateId === parent.candidateId);
}

function operationKey(scope) {
  if (scope.runId !== null) return canonicalize([scope.spaceId, scope.bindingEpoch, 'run', scope.runId]);
  if (scope.taskId !== null) return canonicalize([scope.spaceId, scope.bindingEpoch, 'draft', scope.taskId]);
  return null;
}

function assertSeparateRunFormats(v1Events, v2Events) {
  const v1 = new Set(v1Events.map(event => operationKey(event.scope)).filter(Boolean));
  if (v2Events.some(event => v1.has(operationKey(event.scope)))) fail('RUN_FORMAT_CONFLICT');
}

function supportsV2(supportedVersions) {
  return Array.isArray(supportedVersions) && supportedVersions.includes(VERSION);
}

function selectRunEventVersion({ scope, groupSettings, supportedVersions = [1], v1Events = [], v2Events = [] }) {
  validateScope(scope, Object.keys(SCOPES), scope?.spaceId);
  assertSeparateRunFormats(v1Events, v2Events);
  const key = operationKey(scope);
  if (key && v1Events.some(event => operationKey(event.scope) === key)) return 1;
  if (key && v2Events.some(event => operationKey(event.scope) === key)) {
    if (!supportsV2(supportedVersions)) fail('UPGRADE_REQUIRED');
    return VERSION;
  }
  return scope.spaceId !== 'casual' && groupSettings?.spaceId === scope.spaceId && groupSettings.autonomyEventsV2 === true
    && supportsV2(supportedVersions) ? VERSION : 1;
}

function approvalReference(event, cardRef) {
  const { scope, who, host, result } = event;
  return { kind: 'approval', sha256: hash({ scope, who, eventId: host.eventId, cardRef, decision: result.decision }) };
}

function validateFact(event, journal) {
  const { action, scope, result, host, causationId } = event;
  const parent = journal.byId.get(causationId);
  // A selection is round-wide and names its candidate in the request.
  const causalScope = action === 'alternative.selected' ? { ...scope, candidateId: result.candidateId } : scope;
  if (causationId !== null && (!parent || !withinScope(causalScope, parent.scope))) fail('INVALID_CAUSATION');

  const prior = name => journal.events.filter(entry => entry.action === name && sameBinding(entry.scope, scope));
  const inRound = name => prior(name).filter(entry => entry.scope.runId === scope.runId && entry.scope.round === scope.round);
  function causedBy(name, exactScope = true) {
    if (parent?.action !== name || (exactScope && !same(parent.scope, scope))) fail('INVALID_CAUSATION');
    return parent;
  }
  function once() {
    if (prior(action).some(entry => entry.causationId === causationId)) fail('STATE_CONFLICT');
  }
  function approved(reference) {
    const decision = prior('approval.decided').find(entry => same(entry.host.approvalRef, reference));
    if (!decision || decision.result.decision !== 'approve') fail('INVALID_CAUSATION');
    const direct = withinScope(scope, decision.scope);
    const draftApproval = decision.scope.runId === null && decision.scope.taskId !== null;
    const claimed = draftApproval && prior('run.started').find(entry => same(entry.host.approvalRef, reference));
    if (!direct && !(scope.runId !== null && draftApproval
      && (claimed ? claimed.scope.runId === scope.runId : action === 'run.started'))) fail('INVALID_CAUSATION');
    return journal.byId.get(decision.causationId).host.card;
  }

  switch (action) {
    case 'leader.bindingScheduled': {
      const latest = prior(action).at(-1);
      if (host.settingsRevision !== result.expectedSettingsRevision + 1
        || (latest && latest.host.settingsRevision !== result.expectedSettingsRevision)) fail('STATE_CONFLICT');
      break;
    }
    case 'leader.bindingActivated': {
      const scheduled = causedBy('leader.bindingScheduled', false);
      const { settingsRevision } = scheduled.host;
      const { model: desired, effectiveRound } = scheduled.result;
      if (scope.round !== effectiveRound || !same(host.roundLeader, { ...desired, settingsRevision, round: effectiveRound })
        || scheduled !== prior('leader.bindingScheduled').at(-1) || prior(action).some(entry => entry.causationId === causationId)
        || journal.events.some(entry => sameBinding(entry.scope, scope) && entry.scope.runId === scope.runId
          && entry.scope.round === scope.round)) fail('STATE_CONFLICT');
      break;
    }
    case 'plan.amendmentApplied': {
      const proposed = causedBy('plan.amendmentProposed');
      once();
      const baseline = prior(action).findLast(entry => entry.scope.runId === scope.runId);
      const base = proposed.result.basePlanRevision;
      const card = approved(host.approvalRef);
      const latestRevision = baseline?.host.planRevision ?? (card.priorApprovalRef
        ? approved(card.priorApprovalRef).planRevision : card.planRevision);
      const validApproval = proposed.result.requiresApproval
        ? card.priorApprovalRef !== null && card.planRevision === host.planRevision
        : card.planRevision <= base;
      if (host.planRevision !== base + 1 || latestRevision !== base || !validApproval) fail('STATE_CONFLICT');
      break;
    }
    case 'clarification.requested':
      if (prior(action).some(entry => entry.result.requirementId === result.requirementId)) fail('STATE_CONFLICT');
      break;
    case 'clarification.answered': {
      const question = causedBy('clarification.requested');
      if (question.result.questionVersion !== result.questionVersion || !question.result.optionIds.includes(result.optionId)
        || (question.to !== null && question.to !== event.who.id)) fail('INVALID_CAUSATION');
      once();
      break;
    }
    case 'discussion.requested':
      if (!result.participantIds.length) fail('INVALID_EVENT');
      break;
    case 'discussion.concluded':
      causedBy('discussion.requested');
      once();
      break;
    case 'alternative.frozen': {
      const frozen = inRound(action);
      const latest = frozen.findLast(entry => entry.scope.candidateId === scope.candidateId);
      if (inRound('alternative.selected').length || (latest && latest.host.candidateVersion >= host.candidateVersion)
        || (frozen.length && !same(frozen[0].host.baselineRef, host.baselineRef))) fail('STATE_CONFLICT');
      break;
    }
    case 'alternative.selected': {
      const frozen = causedBy('alternative.frozen', false);
      if (inRound(action).length || frozen !== inRound('alternative.frozen')
        .findLast(entry => entry.scope.candidateId === result.candidateId)) fail('STATE_CONFLICT');
      if (frozen.host.candidateVersion !== result.candidateVersion || !same(frozen.host.treeRef, host.treeRef)) {
        fail('INVALID_CAUSATION');
      }
      break;
    }
    case 'approval.requested': {
      const { card } = host;
      const frozen = freezeAutonomyCard(card);
      if (!sameBinding(card, scope) || !same(frozen.cardRef, host.cardRef)) fail('OUT_OF_SCOPE');
      if (prior(action).some(entry => same(entry.scope, scope) && entry.host.card.cardId === card.cardId)) fail('STATE_CONFLICT');
      if (card.priorApprovalRef !== null && approved(card.priorApprovalRef).planRevision >= card.planRevision) fail('STATE_CONFLICT');
      break;
    }
    case 'approval.decided': {
      const requested = causedBy('approval.requested');
      once();
      if (requested.host.card.cardId !== result.cardId || requested.host.card.cardVersion !== result.cardVersion
        || !same(requested.host.cardRef, host.cardRef)
        || !same(approvalReference(event, host.cardRef), host.approvalRef)) fail('INVALID_CAUSATION');
      if (result.decision === 'approve' && host.recordedAt >= requested.host.card.deadline) fail('STATE_CONFLICT');
      break;
    }
    case 'run.started': {
      const card = approved(host.approvalRef);
      if (prior(action).some(entry => same(entry.scope, scope)) || host.deadline > card.deadline) fail('STATE_CONFLICT');
      break;
    }
    case 'usage.settled':
      if ((host.amount === null || host.callId === null) && host.quality !== 'unknown') fail('INVALID_EVENT');
      break;
    case 'bubble.rendered':
      if (!parent || parent.action === action || host.factEventId !== causationId || !same(scope, parent.scope)) fail('INVALID_CAUSATION');
      once();
      break;
    default:
      break;
  }
}

function receiptKey({ scope, who, requestId }) {
  return canonicalize([scope, who, requestId]);
}

function requestDigest({ schemaVersion, scope, who, to, action, causationId, result }) {
  return hash({ schemaVersion, scope, who, to, action, causationId, result });
}

function validatePersisted(event, spaceId, journal) {
  if (!hasKeys(event, [...REQUEST, 'who', 'host'])) fail('INVALID_EVENT');
  const { who, host, ...input } = event;
  validateRequest(input, who, spaceId);
  if (!hasKeys(host, [...META, ...Object.keys(ACTIONS[event.action][3])])) fail('INVALID_EVENT');
  const { eventId, seq, recordedAt, ...specific } = host;
  if (!matches(UUID, eventId) || seq !== journal.events.length + 1 || !date(recordedAt)
    || journal.byId.has(eventId) || !fields(specific, ACTIONS[event.action][3])) fail('INVALID_EVENT');
  if (INTERNAL_ROLES.includes(who.role)) {
    if (input.requestId !== 'host-' + eventId) fail('INVALID_EVENT');
  } else if (journal.receipts.has(receiptKey(event))) {
    fail('INVALID_EVENT');
  }
  validateFact(event, journal);
}

function add(journal, event) {
  journal.events.push(event);
  journal.byId.set(event.host.eventId, event);
  if (!INTERNAL_ROLES.includes(event.who.role)) {
    journal.receipts.set(receiptKey(event), { event, digest: requestDigest(event) });
  }
}

function safeOwner(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function privateDirectory(directory, create = false) {
  if (create) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      syncDir(path.dirname(directory));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT' && !create) return false;
    throw error;
  }
  if (!stat.isDirectory() || !safeOwner(stat) || (stat.mode & 0o777) !== 0o700) fail('UNSAFE_STORAGE');
  return true;
}

function syncDir(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readPrivateFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !safeOwner(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) fail('UNSAFE_STORAGE');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function locations(dataDir, spaceId) {
  if (typeof dataDir !== 'string' || !matches(SPACE_ID, spaceId)) fail('INVALID_STORE_OPTIONS');
  const root = fs.realpathSync(dataDir);
  const spaces = path.join(root, 'spaces');
  const space = path.join(spaces, spaceId);
  return { spaces, space, dir: path.join(space, 'autonomy-events') };
}

function fileName(seq) {
  return String(seq).padStart(16, '0') + '.json';
}

function loadJournal({ spaces, space, dir }, spaceId) {
  const journal = { events: [], byId: new Map(), receipts: new Map() };
  if (!privateDirectory(spaces) || !privateDirectory(space) || !privateDirectory(dir)) return journal;
  const files = fs.readdirSync(dir).filter(name => !/^\.pending-[a-f0-9-]{36}$/.test(name)).sort();
  for (const file of files) {
    if (file !== fileName(journal.events.length + 1)) fail('LOG_CORRUPT');
    try {
      const event = parseIJson(readPrivateFile(path.join(dir, file)));
      validatePersisted(event, spaceId, journal);
      add(journal, event);
    } catch (error) {
      if (['UPGRADE_REQUIRED', 'UNSAFE_STORAGE'].includes(error.code)) throw error;
      fail('LOG_CORRUPT');
    }
  }
  return journal;
}

function readAutonomyEvents({ dataDir, spaceId }) {
  return { events: loadJournal(locations(dataDir, spaceId), spaceId).events, issue: null };
}

function readLegacyEvents(space) {
  let bytes;
  try {
    bytes = readPrivateFile(path.join(space, 'events.jsonl'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!bytes.length) return [];
  const events = [];
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    if (end === -1) fail('LOG_CORRUPT');
    const event = parseIJson(bytes.subarray(start, end));
    if (event?.schemaVersion !== 1) fail('UPGRADE_REQUIRED');
    if (!object(event.scope)) fail('LOG_CORRUPT');
    events.push(event);
    start = end + 1;
  }
  return events;
}

function persistEvent(dir, event) {
  const temporary = path.join(dir, '.pending-' + randomUUID());
  const target = path.join(dir, fileName(event.host.seq));
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, canonicalize(event) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Each complete event is its own journal entry. A crash before rename
    // leaves a staging file; after rename the entry is recovered as a receipt.
    if (fs.existsSync(target)) fail('WRITER_ACTIVE');
    fs.renameSync(temporary, target);
    syncDir(dir);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function openAutonomyEventStore({ dataDir, spaceId, authorize, groupSettings, supportedVersions = [1],
  now = Date.now, secrets = [] }) {
  if (typeof authorize !== 'function' || typeof now !== 'function' || !Array.isArray(secrets)) fail('INVALID_STORE_OPTIONS');
  const dirs = locations(dataDir, spaceId);
  if (activeJournals.has(dirs.dir)) fail('WRITER_ACTIVE');
  const journal = loadJournal(dirs, spaceId);
  if (privateDirectory(dirs.dir)) syncDir(dirs.dir);
  const literals = secrets.filter(secret => typeof secret === 'string' && secret.length >= 8);
  let busy = false;
  let closed = false;
  let recovery = false;
  activeJournals.add(dirs.dir);

  function writable(fn) {
    if (closed) fail('STORE_CLOSED');
    if (busy) fail('WRITER_ACTIVE');
    if (recovery) fail('RECOVERY_REQUIRED');
    busy = true;
    try { return fn(); } finally { busy = false; }
  }

  function authorizeRequest(input, who) {
    const { scope, action, to, causationId, result } = input;
    if (authorize(structuredClone({ scope, action, to, who, causationId, result })) !== true) fail('OUT_OF_SCOPE');
    const legacy = privateDirectory(dirs.spaces) && privateDirectory(dirs.space) ? readLegacyEvents(dirs.space) : [];
    const version = selectRunEventVersion({ scope, groupSettings, supportedVersions, v1Events: legacy, v2Events: journal.events });
    if (version === 1) {
      const key = operationKey(scope);
      if (key && legacy.some(event => operationKey(event.scope) === key)) fail('RUN_FORMAT_CONFLICT');
      fail('AUTONOMY_DISABLED');
    }
    checkSensitive(input, literals);
  }

  function commit(input, who, hostFields, eventId) {
    const event = { ...input, who, host: {
      ...hostFields, eventId, seq: journal.events.length + 1, recordedAt: new Date(now()).toISOString(),
    } };
    const stored = parseIJson(canonicalize(event));
    validatePersisted(stored, spaceId, journal);
    checkSensitive(stored, literals);
    try {
      privateDirectory(dirs.spaces, true);
      privateDirectory(dirs.space, true);
      privateDirectory(dirs.dir, true);
      persistEvent(dirs.dir, stored);
    } catch (error) {
      recovery = true;
      throw error;
    }
    add(journal, stored);
    return { eventId, repeated: false, event: structuredClone(stored) };
  }

  return {
    append(raw, authenticatedWho, deriveHost) {
      return writable(() => {
        const input = parseIJson(raw);
        const who = structuredClone(authenticatedWho);
        validateRequest(input, who, spaceId);
        if (INTERNAL_ROLES.includes(who.role)) fail('INVALID_ROLE');
        authorizeRequest(input, who);
        checkSensitive(who, literals);
        const request = { ...input, who };
        const previous = journal.receipts.get(receiptKey(request));
        if (previous) {
          if (previous.digest !== requestDigest(request)) fail('REQUEST_CONFLICT');
          return { eventId: previous.event.host.eventId, repeated: true, event: structuredClone(previous.event) };
        }

        const eventId = randomUUID();
        const parent = journal.byId.get(input.causationId);
        let derived = {};
        if (input.action === 'leader.bindingScheduled') {
          derived = { settingsRevision: input.result.expectedSettingsRevision + 1 };
        } else if (input.action === 'alternative.selected' || input.action === 'approval.decided') {
          const parentAction = input.action === 'alternative.selected' ? 'alternative.frozen' : 'approval.requested';
          if (parent?.action !== parentAction) fail('INVALID_CAUSATION');
          if (input.action === 'alternative.selected') derived = { treeRef: parent.host.treeRef };
          else {
            const { cardRef } = parent.host;
            derived = { cardRef, approvalRef: approvalReference({ ...request, host: { eventId } }, cardRef) };
          }
        } else if (input.action === 'review.decided') {
          if (typeof deriveHost !== 'function') fail('INVALID_EVENT');
          derived = deriveHost(structuredClone(request));
        }
        if (!fields(derived, ACTIONS[input.action][3])) fail('INVALID_EVENT');
        return commit(input, who, derived, eventId);
      });
    },
    appendInternal(entry) {
      return writable(() => {
        const allowed = ['action', 'scope', 'host', 'causationId'];
        if (!hasKeys(entry, allowed) && !hasKeys(entry, [...allowed, 'who'])) fail('INVALID_EVENT');
        const { action, scope, causationId, host, who = { id: 'host', role: 'host' } } = entry;
        const eventId = randomUUID();
        const input = { schemaVersion: VERSION, requestId: 'host-' + eventId, action, scope, to: null, causationId, result: {} };
        validateRequest(input, who, spaceId);
        if (!INTERNAL_ROLES.includes(who.role)) fail('INVALID_ROLE');
        authorizeRequest(input, who);
        const derived = action === 'approval.requested' && hasKeys(host, ['card']) ? freezeAutonomyCard(host.card) : host;
        if (!fields(derived, ACTIONS[action][3])) fail('INVALID_EVENT');
        return commit(input, who, derived, eventId);
      });
    },
    read() {
      if (closed) fail('STORE_CLOSED');
      if (recovery) fail('RECOVERY_REQUIRED');
      return { events: structuredClone(journal.events), issue: null };
    },
    close() {
      if (busy) fail('WRITER_ACTIVE');
      if (closed) return;
      activeJournals.delete(dirs.dir);
      closed = true;
    },
  };
}

module.exports = {
  assertSeparateRunFormats, autonomyActionRoles, freezeAutonomyCard, openAutonomyEventStore,
  readAutonomyEvents, selectRunEventVersion,
};
