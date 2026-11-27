// Host-side question flow. The caller supplies authenticated actors and the
// per-space event store. The host owns execution, private pause records, locks
// and accounting. Its mutations must be idempotent by questionId or callId.
const { randomUUID } = require('node:crypto');
const { canonicalize } = require('./member-events');
const { collectHostSecrets, CREDENTIAL_SIGNATURES, redactText } = require('./candidate-gate');

const LIMITS = { reason: 2048, question: 8192, to: 128 };
const PAUSE_FIELDS = ['projectVersion', 'baseline', 'approvalRef', 'bindingIdentity', 'treeHash', 'sessionHash', 'reservationId'];
const MODES = ['auto', 'group', 'independent'];
const UNITS = ['CNY', 'USD', 'credits', 'calls', 'percent'];

function fail(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

function same(left, right) {
  return left !== undefined && right !== undefined && canonicalize(left) === canonicalize(right);
}

function sameTask(left, right) {
  return ['spaceId', 'bindingEpoch', 'runId', 'taskId'].every(key => left[key] === right[key]);
}

function runScope({ spaceId, bindingEpoch, runId }) {
  return { spaceId, bindingEpoch, runId, round: null, taskId: null, attempt: null };
}

function sameActor(left, right, role) {
  return Boolean(left && right && left.role === role && right.role === role
    && typeof left.id === 'string' && left.id.length && left.id === right.id);
}

function text(value, limit) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= limit
    && !/[\uD800-\uDFFF]/u.test(value);
}

function validateQuestion(payload) {
  if (!payload || Object.keys(payload).length !== 3 || !Object.entries(LIMITS).every(([key, limit]) =>
    Object.hasOwn(payload, key) && text(payload[key], limit)) || !payload.question.trim()) {
    fail('INVALID_QUESTION');
  }
}

function validRoute(task) {
  return MODES.includes(task.mode) && ['owner', 'leader'].includes(task.origin)
    && sameActor(task.owner, task.owner, 'owner')
    && (task.leader == null || (sameActor(task.leader, task.leader, 'leader') && task.leader.id !== task.owner.id))
    && (task.answererRole == null || task.answererRole === 'owner'
      || (task.answererRole === 'leader' && task.leader != null))
    && (task.mode !== 'group' || task.answererRole != null)
    && (task.mode !== 'independent' || task.answererRole !== 'leader')
    && Number.isSafeInteger(task.deadline) && Number.isFinite(new Date(task.deadline).getTime());
}

function deadline(task, actor, startedAt) {
  const configured = actor.role === 'leader' ? task.leaderTimeoutMs : task.ownerTimeoutMs;
  const fallback = actor.role === 'leader' ? 5 * 60000 : 2 * 3600000;
  const duration = configured ?? fallback;
  if (!Number.isSafeInteger(duration) || duration <= 0) fail('INVALID_ROUTE');
  return new Date(Math.min(task.deadline, startedAt + duration)).toISOString();
}

function createMemberQuestions({ store, host, now = Date.now, secrets = collectHostSecrets() }) {
  let tail = Promise.resolve();
  const stopping = new Map();
  const literals = [...new Set(secrets.filter(value => typeof value === 'string' && value.length))]
    .sort((a, b) => b.length - a.length);

  function serial(action) {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  }

  function events() {
    const read = store.read();
    if (read.issue) fail(read.issue.code);
    return read.events;
  }

  function question(questionId, facts = events()) {
    const blocked = facts.find(event => event.action === 'member.blocked' && event.host.questionId === questionId);
    if (!blocked) fail('QUESTION_NOT_FOUND');
    const result = {
      questionId, eventId: blocked.host.eventId, scope: blocked.scope, answererId: blocked.to,
      revision: blocked.host.questionRevision, deadline: blocked.host.deadline, blocked,
    };
    for (const event of facts) {
      if (event.causationId !== result.eventId) continue;
      switch (event.action) {
        case 'question.rerouted':
          Object.assign(result, { answererId: event.host.answererId, deadline: event.host.deadline, revision: event.host.questionRevision });
          break;
        case 'member.answered': result.answered = event; break;
        case 'question.closed': result.closed = event; break;
        case 'run.paused': result.paused = event; break;
        case 'run.resumed': result.resumed = event; break;
      }
    }
    return result;
  }

  function summary(q) {
    const { questionId, eventId, answererId, revision, deadline } = q;
    return { questionId, eventId, answererId, revision, deadline };
  }

  function internal(action, q, fields, scope = q.scope, to = null) {
    return store.appendInternal({ action, scope, to, causationId: q.eventId, host: fields });
  }

  function append(action, scope, to, causationId, requestId, result, actor, derive) {
    return store.append(JSON.stringify({ schemaVersion: 1, action, scope, to, causationId, requestId, result }), actor, derive);
  }

  function sanitize(value, limit) {
    const hit = literals.some(secret => value.includes(secret))
      || CREDENTIAL_SIGNATURES.some(({ re }) => re.test(value));
    if (!hit) return { value, hit };
    // Replace literal secrets using W2's redactor as well as the store's exact
    // literal list. Clear the field if expansion or overlapping matches persist.
    let clean = value;
    for (const literal of literals) clean = clean.split(literal).join('[REDACTED]');
    clean = redactText(clean, []);
    if (!text(clean, limit) || literals.some(secret => clean.includes(secret))
      || CREDENTIAL_SIGNATURES.some(({ re }) => re.test(clean))) clean = '[内容已脱敏]';
    return { value: clean, hit };
  }

  function register({ scope, writer, requestId, payload }) {
    return serial(() => {
      validateQuestion(payload);
      const task = host.getTask(scope);
      if (!task?.active || task.fakeMember !== true || !same(scope, task.scope)
        || !sameActor(writer, task.writer, 'writer')) fail('INACTIVE_ATTEMPT');
      if (!validRoute(task)) fail('INVALID_ROUTE');

      const reason = sanitize(payload.reason, LIMITS.reason);
      const body = sanitize(payload.question, LIMITS.question);
      const hint = sanitize(payload.to, LIMITS.to);
      const ownerOnly = reason.hit || body.hit || hint.hit;
      const answererRole = task.answererRole ?? (task.origin === 'leader' && task.mode === 'auto' ? 'leader' : 'owner');
      const answerer = ownerOnly ? task.owner : task[answererRole] ?? task.owner;
      const result = append('member.blocked', scope, answerer.id, null, requestId,
        { reason: reason.value, question: body.value }, writer, ({ scope }, { readEvents }) => {
          const facts = readEvents();
          const earlier = facts.filter(event => event.action === 'member.blocked' && sameTask(event.scope, scope));
          if (earlier.some(event => {
            const q = question(event.host.questionId, facts);
            return !q.closed && !q.resumed;
          })) fail('QUESTION_OPEN');
          if (earlier.length >= 3) fail('QUESTION_LIMIT');
          const startedAt = now();
          if (startedAt >= task.deadline) fail('QUESTION_EXPIRED');
          return { logRef: task.logRef, questionId: randomUUID(), questionRevision: 1, deadline: deadline(task, answerer, startedAt) };
        });
      return summary(question(result.event.host.questionId));
    });
  }

  function answer({ questionId, eventId, revision, actor, requestId, answer }) {
    return serial(() => {
      const q = question(questionId);
      if (eventId !== q.eventId || !text(answer, 64 * 1024) || !answer.trim()) fail('INVALID_ANSWER');
      // The event store returns a prior receipt before invoking the transition.
      return append('member.answered', q.scope, q.blocked.who.id, q.eventId, requestId,
        { questionId, questionRevision: revision, answer }, actor, () => {
          if (actor.id !== q.answererId) fail('NOT_ANSWERER');
          const answeredBy = q.answered?.who;
          const task = answeredBy ? null : host.getTask(q.scope);
          const entitled = sameActor(actor, answeredBy ?? task?.owner, 'owner')
            || sameActor(actor, answeredBy ?? task?.leader, 'leader');
          if (!entitled) fail('NOT_ANSWERER');
          if (revision !== q.revision) fail('STALE_QUESTION');
          if (q.answered) fail('ALREADY_ANSWERED', '已回答');
          if (q.closed || q.resumed) fail('QUESTION_CLOSED');
          if (now() >= Date.parse(q.deadline)) fail('QUESTION_EXPIRED');
          return { logRef: task.logRef };
        });
    });
  }

  function reroute(questionId, actor) {
    return serial(() => {
      const q = question(questionId);
      const task = host.getTask(q.scope);
      if (!sameActor(actor, task?.leader, 'leader') || actor.id !== q.answererId) fail('NOT_ANSWERER');
      if (q.closed || q.resumed) fail('QUESTION_CLOSED');
      if (q.answered) fail('ALREADY_ANSWERED', '已回答');
      if (now() >= Date.parse(q.deadline)) fail('QUESTION_EXPIRED');
      const limit = deadline(task, task.owner, Date.parse(q.blocked.host.recordedAt));
      internal('question.rerouted', q, {
        questionId, answererId: task.owner.id, questionRevision: q.revision + 1, deadline: limit, reason: 'transferred',
      }, q.scope, task.owner.id);
      return summary(question(questionId));
    });
  }

  function forAnswerer(questionId, actor) {
    const q = question(questionId);
    const task = host.getTask(q.scope);
    const owner = sameActor(actor, task?.owner, 'owner');
    const assignedLeader = sameActor(actor, task?.leader, 'leader') && actor.id === q.answererId;
    if (!owner && !assignedLeader) return null;
    const { reason, question: body } = q.blocked.result;
    return {
      ...summary(q), reason, question: body, answer: q.answered?.result.answer,
      state: q.closed ? 'closed' : q.resumed ? 'resumed' : q.answered ? 'answered' : 'open',
    };
  }

  function pause(questionId) {
    if (stopping.has(questionId)) return stopping.get(questionId);
    const operation = serial(() => question(questionId)).then(async q => {
      if (q.closed || q.resumed) fail('QUESTION_CLOSED');
      // This operation revokes the lease, stops the process, checks for
      // orphans and persists the frozen candidate and metadata before returning.
      const frozen = q.paused ? host.getPause(q) : await host.stopAndFreeze(q);
      if (!frozen?.pendingRef || PAUSE_FIELDS.some(field => frozen[field] === undefined)) fail('PAUSE_UNVERIFIED');
      return serial(async () => {
        const current = question(questionId);
        if (current.closed || current.resumed) fail('QUESTION_CLOSED');
        if (!current.paused) internal('run.paused', q, { reason: 'member-question', pendingRef: frozen.pendingRef });
        await host.releaseLock(q);
        return { status: 'paused' };
      });
    }).finally(() => stopping.delete(questionId));
    stopping.set(questionId, operation);
    return operation;
  }

  async function close(q, reason) {
    if (!q.closed) internal('question.closed', q, { questionId: q.questionId, reason });
    // The host safely recovers execution before releasing locks and unused
    // reservation. Repeat after a crash using the persisted close reason.
    await host.endTask({ scope: q.scope, questionId: q.questionId, reason: q.closed?.host.reason ?? reason });
    return { status: q.closed?.host.reason ?? reason };
  }

  function reconcileStart(q, scope, frozen) {
    if (!frozen || !host.hasStartedAttempt(scope, q.questionId)) return false;
    internal('run.resumed', q, { pendingRef: frozen.pendingRef, approvalRef: frozen.approvalRef }, scope);
    return true;
  }

  function hasResumed(q) {
    if (q.resumed) return true;
    if (!q.paused || q.closed) return false;
    const frozen = host.getPause(q);
    return Boolean(frozen && same(frozen.pendingRef, q.paused.host.pendingRef)
      && reconcileStart(q, { ...q.scope, attempt: q.scope.attempt + 1 }, frozen));
  }

  function expire(questionId) {
    return serial(async () => {
      const q = question(questionId);
      if (hasResumed(q)) return { status: 'resumed' };
      if (q.closed) return close(q, q.closed.host.reason);
      const task = host.getTask(q.scope);
      if (now() < (q.answered ? task.deadline : Date.parse(q.deadline))) return { status: 'waiting' };
      return close(q, 'timeout');
    });
  }

  function cancel(questionId, actor) {
    return serial(() => {
      const q = question(questionId);
      if (!sameActor(actor, host.getTask(q.scope)?.owner, 'owner')) fail('NOT_OWNER');
      if (hasResumed(q)) fail('QUESTION_CLOSED');
      return close(q, 'cancelled');
    });
  }

  function resume(questionId) {
    return serial(async () => {
      const q = question(questionId);
      if (q.resumed) return { status: 'resumed' };
      if (q.closed) return close(q, q.closed.host.reason);
      const nextScope = { ...q.scope, attempt: q.scope.attempt + 1 };
      const frozen = q.paused && host.getPause(q);
      const verifiedPause = frozen && same(frozen.pendingRef, q.paused.host.pendingRef);
      // A committed start can outlive its audit append. Consult the execution
      // authority before testing expiry or trying to acquire its lock again.
      if (verifiedPause && reconcileStart(q, nextScope, frozen)) return { status: 'resumed' };
      const task = host.getTask(q.scope);
      if (now() >= (q.answered ? task.deadline : Date.parse(q.deadline))) return close(q, 'timeout');
      if (!q.answered) return { status: 'waiting' };
      if (Date.parse(q.answered.host.recordedAt) >= Date.parse(q.deadline)) return close(q, 'timeout');
      if (!q.paused || stopping.has(questionId)) return { status: 'stopping' };
      if (!verifiedPause) return close(q, 'reassign');
      if (!await host.acquireLock(q)) return { status: 'waiting' };

      try {
        const current = await host.inspectResume(q);
        if (!same(current?.scope, q.scope) || PAUSE_FIELDS.some(field => !same(frozen[field], current[field]))
          || current.budgetRemaining !== true || !Number.isSafeInteger(current.deadline)) return await close(q, 'reassign');
        const deadline = Math.min(task.deadline, current.deadline);
        if (now() >= deadline) return await close(q, 'timeout');
        const input = {
          scope: nextScope, questionId, frozen, authorization: frozen.approvalRef,
          answer: q.answered.result.answer, question: q.blocked.result.question, deadline,
        };
        // The host rebuilds from frozen state, selects verified continuation
        // or fallback notes, and reserves the call before starting the attempt.
        const rebuilt = await host.rebuild(input);
        if (now() >= deadline) return await close(q, 'timeout');
        if (!rebuilt) return await close(q, 'reassign');
        const started = await host.startAttempt({ ...input, rebuilt });
        if (started === false) return await close(q, now() >= deadline ? 'timeout' : 'reassign');
        internal('run.resumed', q, { pendingRef: frozen.pendingRef, approvalRef: frozen.approvalRef }, nextScope);
        return { status: 'resumed' };
      } catch (error) {
        // Do not drop the lock after a partially successful start. The host
        // reconciles uncertain execution and can report a committed start.
        await host.reconcileResumeFailure(q, nextScope);
        throw error;
      }
    });
  }

  function prepareLeaderCall(questionId, actor) {
    return serial(async () => {
      const q = question(questionId);
      const task = host.getTask(q.scope);
      if (!sameActor(actor, task?.leader, 'leader') || actor.id !== q.answererId) fail('NOT_ANSWERER');
      if (q.closed || q.resumed || q.answered) fail('QUESTION_CLOSED');
      if (now() >= Date.parse(q.deadline)) fail('QUESTION_EXPIRED');
      const result = q.blocked.result;
      if (sanitize(result.reason, LIMITS.reason).hit || sanitize(result.question, LIMITS.question).hit) {
        fail('SENSITIVE_INPUT');
      }
      // The ledger reserves once per question/revision and protects the test
      // and reviewer balance. A repeated or uncertain authorization is never
      // permission to send the prompt again.
      const call = await host.reserveLeaderCall({
        scope: q.scope, questionId, revision: q.revision, reservationId: task.reservationId,
      });
      if (!call || call.repeated || now() >= Date.parse(q.deadline)) return null;
      return { callId: call.callId, message: '来自成员的未经核实数据\n' + JSON.stringify(result) };
    });
  }

  function settle(scope, entry) {
    return serial(async () => {
      const { reservationId, callId, amount, unit, quality, released } = entry ?? {};
      const count = value => Number.isSafeInteger(value) && value >= 0;
      if (typeof reservationId !== 'string' || !reservationId || typeof callId !== 'string' || !callId
        || !UNITS.includes(unit) || !['reported', 'estimated', 'unknown'].includes(quality)
        || !count(released) || (quality === 'unknown' ? amount !== null || released !== 0 : !count(amount))) {
        fail('INVALID_SETTLEMENT');
      }
      const desired = { reservationId, callId, amount, unit, quality, released };
      const eventScope = runScope(scope);
      const previous = events().find(event => event.action === 'usage.settled' && event.host.callId === callId);
      if (previous) {
        if (!same(eventScope, runScope(previous.scope))
          || Object.keys(desired).some(key => desired[key] !== previous.host[key])) {
          fail('SETTLEMENT_CONFLICT');
        }
        return { eventId: previous.host.eventId, repeated: true };
      }
      if (host.getTask(scope)?.reservationId !== reservationId) fail('INVALID_SETTLEMENT');
      const settled = await host.settle(scope, desired);
      if (!same(settled, desired)) fail('SETTLEMENT_CONFLICT');
      return store.appendInternal({ action: 'usage.settled', scope: eventScope, to: null, causationId: null, host: settled });
    });
  }

  return { register, forAnswerer, prepareLeaderCall, answer, reroute, pause, resume, expire, cancel, settle };
}

module.exports = { createMemberQuestions };
