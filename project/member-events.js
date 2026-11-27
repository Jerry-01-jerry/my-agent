// R9 L1: host-side event validation and durable storage. Electron owns the
// single application process; stores enforce one synchronous writer per space.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { CREDENTIAL_SIGNATURES, collectHostSecrets } = require('./candidate-gate');

const SCHEMA_VERSION = 1;
const ROLE_NAMES = ['owner', 'leader', 'writer', 'reviewer', 'host', 'tester'];
const INTERNAL_ROLES = ['host', 'tester'];
const SCOPE_FIELDS = ['spaceId', 'bindingEpoch', 'runId', 'round', 'taskId', 'attempt'];
const REQUEST_FIELDS = ['schemaVersion', 'requestId', 'scope', 'to', 'action', 'causationId', 'result'];
const HOST_FIELDS = ['eventId', 'seq', 'recordedAt', 'logRef'];
const SCOPE_LOCATORS = ['runId', 'round', 'taskId', 'attempt'];
const SCOPE_SHAPES = {
  project: [],
  draft: ['taskId'],
  run: ['runId'],
  round: ['runId', 'round'],
  task: ['runId', 'taskId'],
  attempt: ['runId', 'round', 'taskId', 'attempt'],
};
const QUESTION_ACTIONS = ['member.answered', 'question.rerouted', 'question.closed'];
const SPACE_ID = /^(?:casual|spc-[a-z0-9_-]{4,48})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SOURCE_ID = /^[a-z0-9-]{1,64}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_TEXT_BYTES = 64 * 1024;

// Each row lists allowed roles, result fields, host fields and scope shapes.
const ACTIONS = {
  'mode.changed': ['owner', 'mode expectedModeRevision', 'modeRevision', ['project']],
  'draft.proposed': ['owner leader', 'memberId goal acceptanceIds expectedModeRevision', 'draftId revision source modeRevision', ['draft']],
  'draft.closed': ['host', '', 'draftId revision reason', ['draft']],
  'approval.requested': ['host', '', 'cardRef revision scopeSummary limits deadline', ['draft', 'run']],
  'approval.decided': ['owner', 'cardId revision decision', 'cardRef', ['draft', 'run']],
  'task.assigned': ['host', '', 'goal acceptanceIds approvalRef source memberId mode', ['task']],
  'run.started': ['host', '', 'approvalRef limits deadline', ['run']],
  'round.started': ['host', '', 'snapshotRef writerId', ['round']],
  'round.finished': ['host', '', 'outcome reason treeRef', ['round']],
  'run.finished': ['host', '', 'outcome reason summary checkpointRef', ['run']],
  'lease.created': ['host', '', 'leaseRef memberId expiresAt', ['attempt']],
  'lease.revoked': ['host', '', 'leaseRef reason', ['attempt']],
  'session.opened': ['host', '', 'memberId method baseCheckpointRef', ['attempt']],
  'session.invalidated': ['host', '', 'memberId checkpointRef reason', ['project', 'run']],
  'effect.intended': ['host', '', 'effectId kind subjectRef', ['project', 'run']],
  'effect.resolved': ['host', '', 'effectId outcome evidenceRef', ['project', 'run']],
  'usage.reserved': ['host', '', 'reservationId purpose limits', ['project', 'run']],
  'usage.settled': ['host', '', 'reservationId callId amount unit quality released', ['project', 'run']],
  'member.blocked': ['writer', 'reason question', 'questionId questionRevision deadline', ['attempt']],
  'question.rerouted': ['host', '', 'questionId questionRevision answererId deadline reason', ['attempt']],
  'member.answered': ['owner leader', 'questionId questionRevision answer', '', ['attempt']],
  'question.closed': ['host', '', 'questionId reason', ['attempt']],
  'run.paused': ['host', '', 'reason pendingRef', ['run']],
  'run.resumed': ['host', '', 'pendingRef approvalRef', ['attempt']],
  'cancel.requested': ['owner', 'targetId reason', 'targetRef', ['run']],
  'run.failed': ['host', '', 'stage reason recoverable', ['run']],
  'task.delivered': ['writer', 'summary', 'diffRef checkpointRef', ['attempt']],
  'test.started': ['tester', '', 'treeRef commandFingerprint', ['attempt']],
  'test.finished': ['tester', '', 'treeRef exitCode termination', ['attempt']],
  'review.assigned': ['host', '', 'treeRef reviewerId writerFamily reviewerFamily', ['attempt']],
  'review.reassigned': ['host', '', 'treeRef oldReviewerId newReviewerId reason', ['attempt']],
  'review.decided': ['reviewer', 'verdict summary', 'treeRef findingsRef', ['attempt']],
  'publish.started': ['host', '', 'treeRef baseCheckpointRef', ['attempt']],
  'publish.finished': ['host', '', 'treeRef checkpointRef outcome', ['attempt']],
  'note.committed': ['host', '', 'memberId checkpointRef noteHash', ['task']],
  'undo.requested': ['owner', 'checkpointId', 'checkpointRef', ['run']],
  'undo.finished': ['host', '', 'checkpointRef restoredRef outcome', ['run']],
  'result.invalidated': ['host', '', 'targetEventId reason', ['run']],
  // The causation check also requires the bubble's scope to equal the fact's.
  'bubble.rendered': ['host', '', 'bubbleId factEventId threadId speakerId recipientId text style', Object.keys(SCOPE_SHAPES)],
  'log.repaired': ['host', '', 'lastGoodSeq reason', ['project']],
  'chat.posted': ['owner host', 'threadId threadRevision memberId text', '', ['project']],
};

const actionRoles = Object.freeze(Object.fromEntries(Object.entries(ACTIONS).map(
  ([action, [roles]]) => [action, Object.freeze(roles.split(' '))],
)));

function fail(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function isUnicode(value) {
  // A Unicode-mode character class sees only unpaired surrogates.
  if (/[\uD800-\uDFFF\uFDD0-\uFDEF]/u.test(value)) return false;
  for (const character of value) {
    if ((character.codePointAt(0) & 0xffff) >= 0xfffe) return false;
  }
  return true;
}

function validNumber(value) {
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

function parseIJson(input) {
  let text;
  try {
    text = typeof input === 'string' ? input : UTF8.decode(input);
  } catch {
    fail('INVALID_JSON');
  }

  // Tokenize the original input so duplicate names are checked after escape
  // decoding, while their distinct occurrences are still visible.
  const token = /[ \t\n\r]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,])/y;
  let offset = 0;
  function take() {
    token.lastIndex = offset;
    const match = token.exec(text);
    if (!match) fail('INVALID_JSON');
    offset = token.lastIndex;
    return match[1];
  }

  function atom(raw) {
    if ('{}[]:,'.includes(raw)) fail('INVALID_JSON');
    const value = JSON.parse(raw);
    if (typeof value === 'string' && !isUnicode(value)) fail('INVALID_JSON');
    if (typeof value === 'number' && !validNumber(value)) fail('INVALID_JSON');
    return value;
  }

  function read(raw) {
    if (raw === '[') {
      const values = [];
      let next = take();
      if (next === ']') return values;
      do {
        values.push(read(next));
        next = take();
        if (next === ']') return values;
        if (next !== ',') fail('INVALID_JSON');
        next = take();
      } while (true);
    }
    if (raw === '{') {
      const entries = new Map();
      let next = take();
      if (next === '}') return {};
      do {
        if (!next.startsWith('"')) fail('INVALID_JSON');
        const name = atom(next);
        if (entries.has(name) || take() !== ':') fail('INVALID_JSON');
        entries.set(name, read(take()));
        next = take();
        if (next === '}') return Object.fromEntries(entries);
        if (next !== ',') fail('INVALID_JSON');
        next = take();
      } while (true);
    }
    return atom(raw);
  }

  try {
    const value = read(take());
    if (!/^[ \t\n\r]*$/.test(text.slice(offset))) fail('INVALID_JSON');
    return value;
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof RangeError) fail('INVALID_JSON');
    throw err;
  }
}

function canonicalize(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string' && isUnicode(value)) return JSON.stringify(value);
  if (typeof value === 'number' && validNumber(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) fail('INVALID_JSON');
    const values = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) fail('INVALID_JSON');
      values.push(canonicalize(value[i]));
    }
    return '[' + values.join(',') + ']';
  }
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      canonicalize(key) + ':' + canonicalize(value[key])).join(',') + '}';
  }
  fail('INVALID_JSON');
}

function exactFields(value, required, optional = []) {
  return isObject(value) && required.every(field => Object.hasOwn(value, field))
    && Object.keys(value).every(field => required.includes(field) || optional.includes(field));
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function isText(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES;
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value) && !/[\r\n\u2028\u2029]/.test(value);
}

function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isDate(value) {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)) return false;
  const parsed = Date.parse(value);
  const normalized = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === normalized;
}

function isRef(value) {
  return exactFields(value, ['kind', 'sha256']) && isId(value.kind) && matches(value.sha256, SHA256);
}

function isLogRef(value) {
  return exactFields(value, ['sourceId', 'record']) && matches(value.sourceId, SOURCE_ID)
    && isCounter(value.record) && value.record >= 1;
}

const FIELD_TYPES = {
  mode: value => ['auto', 'group', 'independent'].includes(value),
  quality: value => ['reported', 'estimated', 'unknown'].includes(value),
  acceptanceIds: value => Array.isArray(value) && value.every(isId),
  chatMessageIds: value => Array.isArray(value) && value.every(isId),
  source: value => ['owner', 'leader'].includes(value),
  limits: isObject,
  scopeSummary: value => isObject(value) || isText(value),
  deadline: isDate,
  expiresAt: isDate,
  recoverable: value => typeof value === 'boolean',
  exitCode: value => value === null || isCounter(value),
  callId: value => value === null || isId(value),
  amount: value => value === null || isCounter(value),
  unit: value => ['CNY', 'USD', 'credits', 'calls', 'percent'].includes(value),
  released: isCounter,
  noteHash: value => matches(value, SHA256),
  goal: isText,
  question: isText,
  answer: isText,
  text: isText,
  reason: isText,
  summary: isText,
  recipientId: value => value === null || isId(value),
  expectedModeRevision: isCounter,
  modeRevision: isCounter,
  revision: isCounter,
  threadRevision: isCounter,
  questionRevision: isCounter,
  lastGoodSeq: isCounter,
};

function fields(list) {
  return list ? list.split(' ') : [];
}

function validateFields(value, required, optional = []) {
  if (!exactFields(value, required, optional)) fail('INVALID_EVENT');
  for (const [field, entry] of Object.entries(value)) {
    const validate = Object.hasOwn(FIELD_TYPES, field) ? FIELD_TYPES[field] : field.endsWith('Ref') ? isRef : isId;
    if (!validate(entry)) fail('INVALID_EVENT');
  }
}

function authenticateActor(who) {
  if (!exactFields(who, ['id', 'role']) || !isId(who.id) || !ROLE_NAMES.includes(who.role)) fail('INVALID_ROLE');
}

function validateProtocol(value) {
  if (!isObject(value) || !Number.isSafeInteger(value.schemaVersion) || !isId(value.action)) {
    fail('INVALID_EVENT');
  }
  if (value.schemaVersion !== SCHEMA_VERSION || !Object.hasOwn(ACTIONS, value.action)) {
    fail('UPGRADE_REQUIRED', '成员事件格式需要升级');
  }
}

function matchesScopeShape(scope, shape) {
  const required = SCOPE_SHAPES[shape];
  if (shape === 'project' || shape === 'draft') {
    return SCOPE_LOCATORS.every(field => (scope[field] !== null) === required.includes(field));
  }
  return required.every(field => scope[field] !== null);
}

function validateRequest(event, who, spaceId) {
  validateProtocol(event);
  if (!exactFields(event, REQUEST_FIELDS)) fail('INVALID_EVENT');
  authenticateActor(who);
  if (!actionRoles[event.action].includes(who.role)) fail('INVALID_ROLE');
  const { scope, requestId, to, causationId, action, result } = event;
  if (!isId(requestId) || (to !== null && !isId(to)) || (causationId !== null && !matches(causationId, UUID))) {
    fail('INVALID_EVENT');
  }
  if (!exactFields(scope, SCOPE_FIELDS) || !matches(scope.spaceId, SPACE_ID) || !isCounter(scope.bindingEpoch)
    || [scope.runId, scope.taskId].some(id => id !== null && !isId(id))
    || [scope.round, scope.attempt].some(n => n !== null && !isCounter(n))) fail('INVALID_EVENT');
  if (scope.spaceId !== spaceId) fail('OUT_OF_SCOPE');
  const [, resultFields, , scopeShapes] = ACTIONS[action];
  if (!scopeShapes.some(shape => matchesScopeShape(scope, shape))) fail('INVALID_EVENT');

  const required = INTERNAL_ROLES.includes(who.role) ? [] : fields(resultFields);
  const optional = action === 'draft.proposed' ? ['chatMessageIds'] : [];
  validateFields(result, required, optional);
}

function validateHost(event) {
  const { action, host, who } = event;
  const modelChat = action === 'chat.posted' && who.role === 'host';
  const required = fields(modelChat ? 'threadId memberId text' : ACTIONS[action][2]);
  // An early failure can have no candidate or checkpoint. A fresh session
  // also has no committed base checkpoint.
  const maybeAbsent = {
    'round.finished': ['treeRef'],
    'run.finished': ['checkpointRef'],
    'session.opened': ['baseCheckpointRef'],
    'session.invalidated': ['checkpointRef'],
    'task.delivered': ['checkpointRef'],
    'publish.finished': ['checkpointRef'],
  }[action] || [];
  if (!exactFields(host, [...HOST_FIELDS, ...required.filter(field => !maybeAbsent.includes(field))],
    ['verifiedFamily', ...maybeAbsent])) fail('INVALID_EVENT');
  const { eventId, seq, recordedAt, logRef, verifiedFamily, ...specific } = host;
  if (!matches(eventId, UUID) || !isCounter(seq) || seq < 1 || !isDate(recordedAt)
    || (Object.hasOwn(host, 'verifiedFamily') && !isId(verifiedFamily))
    || !(isLogRef(logRef) || (logRef === null && INTERNAL_ROLES.includes(who.role)))) fail('INVALID_EVENT');
  for (const field of maybeAbsent) {
    if (specific[field] === null) delete specific[field];
  }
  validateFields(specific, required.filter(field => !maybeAbsent.includes(field)), maybeAbsent);
  if (action === 'usage.settled' && (host.amount === null || host.callId === null)
    && host.quality !== 'unknown') fail('INVALID_EVENT');
  if (action === 'log.repaired' && host.lastGoodSeq !== seq - 1) fail('INVALID_EVENT');
}

function comparable(event) {
  const { schemaVersion, scope, who, to, action, causationId, result } = event;
  return { schemaVersion, scope, who, to, action, causationId, result };
}

function receiptKey(event) {
  return canonicalize([event.scope, event.who, event.requestId]);
}

function digest(event) {
  return createHash('sha256').update(canonicalize(comparable(event)), 'utf8').digest('hex');
}

function checkSensitive(value, secrets) {
  if (typeof value === 'string') {
    if (secrets.some(secret => value.includes(secret)) || CREDENTIAL_SIGNATURES.some(({ re }) => re.test(value))) {
      fail('SENSITIVE_INPUT', '事件内容包含凭证');
    }
  } else if (Array.isArray(value)) {
    for (const item of value) checkSensitive(item, secrets);
  } else if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      checkSensitive(key, secrets);
      checkSensitive(entry, secrets);
    }
  }
}

function sameCausalScope(event, earlier) {
  return SCOPE_FIELDS.every(field => {
    const parent = earlier.scope[field];
    if (parent === event.scope[field]) return true;
    if (field === 'spaceId' || field === 'bindingEpoch') return false;
    if (parent === null) return true;
    return field === 'attempt' && event.action === 'run.resumed' && parent < event.scope.attempt;
  });
}

function validateCausation(event, byId) {
  const { action, causationId } = event;
  const predecessor = byId.get(causationId);
  if (causationId !== null && (!predecessor || !sameCausalScope(event, predecessor))) {
    fail('INVALID_CAUSATION');
  }
  if (QUESTION_ACTIONS.includes(action)) {
    if (predecessor?.action !== 'member.blocked' || canonicalize(predecessor.scope) !== canonicalize(event.scope)) {
      fail('INVALID_CAUSATION');
    }
    const questionId = event.result.questionId ?? event.host?.questionId;
    if (questionId !== undefined && predecessor.host.questionId !== questionId) fail('INVALID_CAUSATION');
  }
  if (action === 'bubble.rendered' && (!predecessor || predecessor.action === 'bubble.rendered'
    || event.host.factEventId !== causationId || canonicalize(predecessor.scope) !== canonicalize(event.scope))) {
    fail('INVALID_CAUSATION');
  }
}

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR, O_APPEND, O_CREAT, O_EXCL, O_WRONLY } = fs.constants;
const activeDirectories = new Set();

function syncDirectory(dir) {
  const fd = fs.openSync(dir, O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function owned(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function createPrivateDirectory(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(path.dirname(dir));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !owned(stat) || (stat.mode & 0o777) !== 0o700) fail('UNSAFE_STORAGE');
}

function openPrivateFile(file, flags) {
  const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) fail('UNSAFE_STORAGE');
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readPrivateFile(file) {
  const fd = openPrivateFile(file, O_RDONLY);
  try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}

function persistNewFile(file, bytes) {
  const tmp = file + '.tmp-' + randomUUID();
  const fd = openPrivateFile(tmp, O_WRONLY | O_CREAT | O_EXCL);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function openMemberEventStore({ dataDir, spaceId, authorize, now = Date.now, secrets = collectHostSecrets() }) {
  if (!matches(spaceId, SPACE_ID) || typeof authorize !== 'function'
    || typeof now !== 'function' || !Array.isArray(secrets)) fail('INVALID_STORE_OPTIONS');
  const credentialLiterals = secrets.filter(secret => typeof secret === 'string' && secret.length >= 8);
  const spacesDir = path.join(fs.realpathSync(dataDir), 'spaces');
  const dir = path.join(spacesDir, spaceId);
  if (activeDirectories.has(dir)) fail('WRITER_ACTIVE');
  createPrivateDirectory(spacesDir);
  createPrivateDirectory(dir);
  const receiptsDir = path.join(dir, 'event-receipts');
  createPrivateDirectory(receiptsDir);
  const logPath = path.join(dir, 'events.jsonl');
  const fd = openPrivateFile(logPath, O_RDWR | O_APPEND | O_CREAT);
  activeDirectories.add(dir);

  const events = [];
  const byId = new Map();
  const receipts = new Map();
  let issue = null;
  let busy = false;
  let closed = false;

  function addEvent(event, receipt) {
    events.push(event);
    byId.set(event.host.eventId, event);
    if (receipt) receipts.set(receipt.key, receipt);
  }

  function validatePersisted(event) {
    validateProtocol(event);
    if (!exactFields(event, [...REQUEST_FIELDS, 'who', 'host'])) fail('INVALID_EVENT');
    const { who, host, ...request } = event;
    validateRequest(request, who, spaceId);
    validateHost(event);
    validateCausation(event, byId);
    if (host.seq !== events.length + 1 || byId.has(host.eventId)) fail('INVALID_EVENT');

    if (INTERNAL_ROLES.includes(who.role)) {
      if (event.requestId !== 'host-' + host.eventId) fail('INVALID_EVENT');
      return null;
    }
    const receipt = parseIJson(readPrivateFile(path.join(receiptsDir, host.eventId + '.json')));
    if (!exactFields(receipt, ['eventId', 'key', 'digest']) || receipt.eventId !== host.eventId
      || receipt.key !== receiptKey(event) || receipt.digest !== digest(event) || receipts.has(receipt.key)) {
      fail('INVALID_EVENT');
    }
    return receipt;
  }

  function commit(event, receipt) {
    const line = canonicalize(event) + '\n';
    try {
      // Prewrite the receipt. Only a matching complete event commits it.
      if (receipt) persistNewFile(path.join(receiptsDir, receipt.eventId + '.json'), canonicalize(receipt));
      fs.writeFileSync(fd, line, 'utf8');
      fs.fsyncSync(fd);
    } catch (err) {
      issue = { code: 'RECOVERY_REQUIRED', lastGoodSeq: events.length };
      throw err;
    }
    addEvent(event, receipt);
    return { eventId: event.host.eventId, repeated: false, event: structuredClone(event) };
  }

  function makeEvent(request, who, derived, eventId) {
    const stamp = new Date(now()).toISOString();
    if (!isObject(derived) || ['eventId', 'seq', 'recordedAt'].some(field => Object.hasOwn(derived, field))) {
      fail('INVALID_EVENT');
    }
    const host = { logRef: null, ...derived, eventId, seq: events.length + 1, recordedAt: stamp };
    const event = { ...request, who, host };
    validateHost(event);
    validateCausation(event, byId);
    checkSensitive(event, credentialLiterals);
    return event;
  }

  function appendTrusted({ scope, to, action, causationId, host, who = { id: 'host', role: 'host' } }) {
    if (!INTERNAL_ROLES.includes(who?.role)) fail('INVALID_ROLE');
    const eventId = randomUUID();
    const request = {
      schemaVersion: SCHEMA_VERSION, requestId: 'host-' + eventId, scope, to, action, causationId, result: {},
    };
    validateRequest(request, who, spaceId);
    const event = makeEvent(request, who, host, eventId);
    // Detach the trusted caller's objects before adding them to the replay index.
    return commit(parseIJson(canonicalize(event)), null);
  }

  function recoverTail(bytes, offset) {
    const tornPath = logPath + '.torn-' + (events.length + 1);
    let archived;
    try { archived = readPrivateFile(tornPath); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (offset === bytes.length && !archived) return;
    if (offset < bytes.length) {
      const tail = bytes.subarray(offset);
      if (!archived) {
        persistNewFile(tornPath, tail);
      } else if (!archived.equals(tail)) {
        // The process may also have crashed during an earlier repair.
        persistNewFile(tornPath + '-' + randomUUID(), tail);
      }
      fs.ftruncateSync(fd, offset);
    }
    fs.fsyncSync(fd);
    appendTrusted({
      scope: { spaceId, bindingEpoch: events.at(-1)?.scope.bindingEpoch ?? 0, runId: null,
        round: null, taskId: null, attempt: null },
      to: null, action: 'log.repaired', causationId: null,
      host: { lastGoodSeq: events.length, reason: 'torn_tail' },
    });
  }

  try {
    syncDirectory(dir);
    const bytes = fs.readFileSync(fd);
    let offset = 0;
    for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, offset)) {
      try {
        const event = parseIJson(bytes.subarray(offset, lf));
        addEvent(event, validatePersisted(event));
      } catch (err) {
        issue = {
          code: err.code === 'UPGRADE_REQUIRED' ? 'UPGRADE_REQUIRED' : 'LOG_CORRUPT',
          lastGoodSeq: events.length,
        };
        break;
      }
      offset = lf + 1;
    }
    if (!issue) recoverTail(bytes, offset);
    // A complete line can survive a crash before its fsync returned.
    // Sync it before returning a recovered receipt to a retrying client.
    if (!issue) fs.fsyncSync(fd);
  } catch (err) {
    activeDirectories.delete(dir);
    fs.closeSync(fd);
    throw err;
  }

  function writable(fn) {
    if (closed) fail('STORE_CLOSED');
    if (busy) fail('WRITER_ACTIVE');
    if (issue) fail(issue.code, issue.code === 'UPGRADE_REQUIRED' ? '成员事件格式需要升级' : '成员事件日志需要核对');
    busy = true;
    try { return fn(); } finally { busy = false; }
  }

  return {
    append(raw, authenticatedWho, deriveHost) {
      return writable(() => {
        const request = parseIJson(raw);
        const who = structuredClone(authenticatedWho);
        validateRequest(request, who, spaceId);
        if (INTERNAL_ROLES.includes(who.role)) fail('INVALID_ROLE');
        const input = { ...request, who };
        const { scope, to, action } = request;
        if (authorize(structuredClone({ who, scope, to, action })) !== true) fail('OUT_OF_SCOPE');
        checkSensitive(input, credentialLiterals);
        const key = receiptKey(input);
        const hash = digest(input);
        const previous = receipts.get(key);
        if (previous) {
          if (previous.digest !== hash) fail('REQUEST_CONFLICT');
          return { eventId: previous.eventId, repeated: true, event: structuredClone(byId.get(previous.eventId)) };
        }

        validateCausation(input, byId);
        const eventId = randomUUID();
        const derived = deriveHost(structuredClone(input), { eventId, readEvents: () => structuredClone(events) });
        const event = makeEvent(request, who, derived, eventId);
        return commit(parseIJson(canonicalize(event)), { eventId, key, digest: hash });
      });
    },
    appendInternal(input) {
      return writable(() => {
        if (input?.action === 'log.repaired' || !exactFields(input, ['scope', 'to', 'action', 'causationId', 'host'], ['who'])) {
          fail('INVALID_EVENT');
        }
        return appendTrusted(input);
      });
    },
    read() {
      if (closed) fail('STORE_CLOSED');
      return structuredClone({ events, issue });
    },
    close() {
      if (busy) fail('WRITER_ACTIVE');
      if (closed) return;
      try { fs.closeSync(fd); } finally {
        closed = true;
        activeDirectories.delete(dir);
      }
    },
  };
}

module.exports = { actionRoles, canonicalize, openMemberEventStore, parseIJson };
