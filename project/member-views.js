'use strict';

// R9 二期 L2「投影」：一次事实两种显示（架构 §4.2）。
//
// 任务视图按 host.seq 归并事实；群聊视图只读 bubble.rendered 里已落盘的文案、发言人与
// 线程。两个视图都是纯函数：同一批事件回放到同一 seq 必然得到同一状态、金额、顺序与
// 文案，不读时钟、不调用模型、不写任何缓存。

const MAX_TEXT_BYTES = 64 * 1024;

function isObject(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

// 按码点截断，保证不切断代理对，也不超过 64 KiB（模板前缀计入）。
function clip(value) {
  const source = text(value);
  if (Buffer.byteLength(source, 'utf8') <= MAX_TEXT_BYTES) return source;
  let out = '';
  let bytes = 0;
  for (const character of source) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > MAX_TEXT_BYTES) break;
    out += character;
    bytes += size;
  }
  return out;
}

function taskThread(event) {
  const { scope } = event;
  return 'task:' + (scope.taskId || scope.runId || 'project');
}

function questionThread(event) {
  const questionId = event.result?.questionId ?? event.host?.questionId;
  return 'q-' + text(questionId);
}

// bubble.rendered.text 只由这张表生成；写手/老板的原文只经 chat.posted 透传。
const BUBBLE_RULES = Object.freeze({
  'member.blocked': Object.freeze({
    style: 'question', thread: questionThread, text: event => '提问：' + text(event.result.question),
  }),
  'member.answered': Object.freeze({
    style: 'answer', thread: questionThread, text: event => '回答：' + text(event.result.answer),
  }),
  'task.delivered': Object.freeze({
    style: 'delivery', thread: taskThread, text: event => '交付：' + text(event.result.summary),
  }),
  'review.decided': Object.freeze({
    style: 'review', thread: taskThread,
    text: event => '复核·' + text(event.result.verdict) + '：' + text(event.result.summary),
  }),
  'publish.finished': Object.freeze({
    style: 'publish', thread: taskThread, text: event => '发布：' + text(event.host.outcome),
  }),
  'run.finished': Object.freeze({
    style: 'finished', thread: taskThread, text: event => '任务结束：' + text(event.host.outcome)
      + (text(event.host.reason) ? '（' + text(event.host.reason) + '）' : ''),
  }),
  'run.failed': Object.freeze({
    style: 'failure', thread: taskThread,
    text: event => '任务失败：' + text(event.host.stage) + ' · ' + text(event.host.reason),
  }),
  'run.paused': Object.freeze({
    style: 'paused', thread: taskThread, text: event => '已暂停：' + text(event.host.reason),
  }),
  'run.resumed': Object.freeze({
    style: 'resumed', thread: taskThread, text: () => '已恢复',
  }),
  'undo.finished': Object.freeze({
    style: 'undo', thread: taskThread, text: event => '撤销：' + text(event.host.outcome),
  }),
  'draft.proposed': Object.freeze({
    style: 'draft', thread: taskThread, text: event => '提案：' + text(event.result.goal),
  }),
  'mode.changed': Object.freeze({
    style: 'mode', thread: taskThread, text: event => '协作模式：' + text(event.result.mode),
  }),
  'chat.posted': Object.freeze({
    style: 'chat',
    thread: event => 'chat-' + text(event.result?.threadId ?? event.host?.threadId),
    text: event => (event.who?.role === 'host' ? text(event.host.text) : text(event.result.text)),
  }),
});

function renderBubble(event) {
  if (!isObject(event) || !isObject(event.host) || !isObject(event.who)) return null;
  const rule = BUBBLE_RULES[event.action];
  if (!rule) return null;
  return {
    bubbleId: 'b-' + event.host.eventId,
    factEventId: event.host.eventId,
    threadId: rule.thread(event),
    speakerId: text(event.who.id),
    recipientId: event.to ?? null,
    text: clip(rule.text(event)),
    style: rule.style,
  };
}

function normalize(events, options = {}) {
  const throughSeq = Number.isSafeInteger(options.throughSeq) ? options.throughSeq : Infinity;
  const ordered = [];
  const seenIds = new Set();
  const seenSeqs = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (!isObject(event) || !isObject(event.host) || !isObject(event.scope)) continue;
    const { seq, eventId } = event.host;
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > throughSeq) continue;
    if (seenIds.has(eventId) || seenSeqs.has(seq)) continue;
    seenIds.add(eventId);
    seenSeqs.add(seq);
    ordered.push(event);
  }
  ordered.sort((left, right) => left.host.seq - right.host.seq);
  return ordered;
}

function missingBubbles(events, options = {}) {
  const list = normalize(events, options);
  const rendered = new Set();
  const facts = [];
  for (const event of list) {
    if (event.action === 'bubble.rendered') {
      if (typeof event.host.factEventId === 'string') rendered.add(event.host.factEventId);
    } else if (BUBBLE_RULES[event.action]) {
      facts.push(event);
    }
  }
  return facts
    .filter(event => !rendered.has(event.host.eventId))
    .map(event => ({
      scope: { ...event.scope },
      to: null,
      action: 'bubble.rendered',
      causationId: event.host.eventId,
      host: renderBubble(event),
    }));
}

function appendMissingBubbles({ events, append } = {}) {
  if (typeof append !== 'function') {
    throw Object.assign(new Error('INVALID_OPTIONS'), { code: 'INVALID_OPTIONS' });
  }
  const requests = missingBubbles(events);
  const appended = [];
  for (const request of requests) {
    const result = append(request);
    appended.push(result && result.event ? result.event : result);
  }
  return { appended, pending: requests.length };
}

const TERMINALS = [
  ['publish.finished', task => (task.publishOutcome === 'ok' ? 'published' : 'failed')],
  ['undo.finished', () => 'undone'],
  ['run.finished', task => {
    if (task.runOutcome === 'cancelled') return 'cancelled';
    return task.runOutcome === 'ok' ? 'finished' : 'failed';
  }],
  ['run.failed', () => 'failed'],
  ['cancel.requested', () => 'cancelled'],
  ['task.delivered', () => 'delivered'],
  ['review.decided', () => 'reviewed'],
];

function statusOf(task) {
  const candidates = [];
  for (const [action, resolve] of TERMINALS) {
    if (task.marks[action]) candidates.push({ seq: task.marks[action], status: resolve(task) });
  }
  const resumeSeq = task.marks['run.resumed'] || 0;
  const answered = task.questions
    .filter(question => question.state === 'answered' && question.answeredSeq > resumeSeq)
    .sort((left, right) => right.answeredSeq - left.answeredSeq)[0];
  if (answered) candidates.push({ seq: answered.answeredSeq, status: 'answered_pending_resume' });
  const open = task.questions
    .filter(question => question.state === 'open')
    .sort((left, right) => right.seq - left.seq)[0];
  if (open) candidates.push({ seq: open.seq, status: 'waiting_answer' });
  if ((task.marks['run.paused'] || 0) > resumeSeq) {
    candidates.push({ seq: task.marks['run.paused'], status: 'paused' });
  }
  candidates.push({ seq: 0, status: task.started ? 'running' : 'pending' });
  return candidates.reduce((best, item) => (item.seq >= best.seq ? item : best)).status;
}

function applyFact(task, event) {
  const seq = event.host.seq;
  const { action } = event;
  task.marks[action] = Math.max(task.marks[action] || 0, seq);
  switch (action) {
    case 'task.assigned':
      task.memberId = event.host.memberId;
      task.goal = event.host.goal;
      task.acceptanceIds = Array.isArray(event.host.acceptanceIds) ? event.host.acceptanceIds.slice() : [];
      task.started = true;
      break;
    case 'run.started':
    case 'round.started':
    case 'session.opened':
    case 'lease.created':
      task.started = true;
      break;
    case 'task.delivered':
      task.summary = event.result.summary;
      break;
    case 'review.decided':
      task.verdict = event.result.verdict;
      task.reviewSummary = event.result.summary;
      break;
    case 'publish.finished':
      task.publishOutcome = event.host.outcome;
      break;
    case 'run.finished':
      task.runOutcome = event.host.outcome;
      if (typeof event.host.summary === 'string') task.summary = event.host.summary;
      break;
    case 'member.blocked': {
      if (!task.questions.some(question => question.questionId === event.host.questionId)) {
        task.questions.push({
          questionId: event.host.questionId,
          questionRevision: event.host.questionRevision,
          seq,
          reason: event.result.reason,
          question: event.result.question,
          answererId: event.to,
          deadline: event.host.deadline,
          state: 'open',
        });
      }
      break;
    }
    case 'member.answered': {
      const question = task.questions.find(entry => entry.questionId === event.result.questionId);
      if (question && question.state !== 'closed') {
        question.state = 'answered';
        question.answer = event.result.answer;
        question.answeredSeq = seq;
        question.answeredBy = event.who.id;
      }
      break;
    }
    case 'question.rerouted': {
      const question = task.questions.find(entry => entry.questionId === event.host.questionId);
      if (question) {
        question.answererId = event.host.answererId;
        question.questionRevision = event.host.questionRevision;
        question.deadline = event.host.deadline;
        question.reroutedSeq = seq;
      }
      break;
    }
    case 'question.closed': {
      const question = task.questions.find(entry => entry.questionId === event.host.questionId);
      if (question) {
        question.state = 'closed';
        question.closedSeq = seq;
        question.closeReason = event.host.reason;
      }
      break;
    }
    default:
      break;
  }
  task.lastSeq = Math.max(task.lastSeq, seq);
  task.facts.push(seq);
}

function buildTaskView(events, options = {}) {
  const list = normalize(events, options);
  const tasks = new Map();
  const runTasks = new Map();
  const pendingRunFacts = new Map();
  const usage = { settlements: [], totals: {}, released: {}, unknown: 0 };
  const failures = [];

  function noteUsage(event) {
    const { reservationId, callId, amount, unit, quality, released } = event.host;
    if (!Object.hasOwn(usage.totals, unit)) {
      usage.totals[unit] = 0;
      usage.released[unit] = 0;
    }
    if (amount !== null) usage.totals[unit] += amount;
    usage.released[unit] += released;
    if (quality === 'unknown') usage.unknown += 1;
    usage.settlements.push({
      seq: event.host.seq, reservationId, callId, amount, unit, quality, released,
    });
  }

  function ensureTask(scope, seq) {
    if (scope.taskId === null) return null;
    const existing = tasks.get(scope.taskId);
    if (existing) return existing;
    const task = {
      taskId: scope.taskId,
      runId: scope.runId,
      round: scope.round,
      attempt: scope.attempt,
      memberId: null,
      goal: null,
      acceptanceIds: [],
      started: false,
      status: 'pending',
      marks: {},
      questions: [],
      summary: null,
      verdict: null,
      publishOutcome: null,
      runOutcome: null,
      lastSeq: seq,
      facts: [],
    };
    tasks.set(scope.taskId, task);
    if (scope.runId !== null) {
      if (!runTasks.has(scope.runId)) runTasks.set(scope.runId, new Set());
      runTasks.get(scope.runId).add(scope.taskId);
      for (const pendingEvent of pendingRunFacts.get(scope.runId) || []) applyFact(task, pendingEvent);
    }
    return task;
  }

  // 气泡不是任务视图的事实：它只推进群聊视图，任务视图的水位停在最后一条事实。
  let watermark = 0;
  for (const event of list) {
    const { scope, action } = event;
    if (action === 'bubble.rendered') continue;
    watermark = Math.max(watermark, event.host.seq);
    if (action === 'usage.settled') noteUsage(event);
    if (scope.taskId !== null) {
      applyFact(ensureTask(scope, event.host.seq), event);
      continue;
    }
    if (scope.runId !== null) {
      const taskIds = runTasks.get(scope.runId);
      if (taskIds) {
        for (const taskId of taskIds) applyFact(tasks.get(taskId), event);
      } else {
        if (!pendingRunFacts.has(scope.runId)) pendingRunFacts.set(scope.runId, []);
        pendingRunFacts.get(scope.runId).push(event);
      }
    }
  }

  const order = [...tasks.keys()];
  for (const task of tasks.values()) task.status = statusOf(task);

  return {
    lastSeq: watermark,
    order,
    tasks: Object.fromEntries(order.map(taskId => [taskId, tasks.get(taskId)])),
    usage,
    failures,
  };
}

function buildChatView(events, options = {}) {
  const list = normalize(events, options);
  const bubbles = [];
  const seenBubbles = new Set();
  const seenFacts = new Set();
  const threads = new Map();
  for (const event of list) {
    if (event.action !== 'bubble.rendered') continue;
    const { bubbleId, factEventId, threadId } = event.host;
    if (typeof bubbleId !== 'string' || seenBubbles.has(bubbleId)) continue;
    if (typeof factEventId === 'string' && seenFacts.has(factEventId)) continue;
    seenBubbles.add(bubbleId);
    if (typeof factEventId === 'string') seenFacts.add(factEventId);
    const bubble = {
      seq: event.host.seq,
      bubbleId,
      factEventId,
      threadId,
      speakerId: event.host.speakerId,
      recipientId: event.host.recipientId,
      text: event.host.text,
      style: event.host.style,
    };
    bubbles.push(bubble);
    const key = text(threadId);
    if (!threads.has(key)) threads.set(key, { threadId: key, bubbles: [] });
    threads.get(key).bubbles.push(bubble);
  }
  return {
    lastSeq: list.length ? list.at(-1).host.seq : 0,
    bubbles,
    threads: Object.fromEntries(threads),
    counts: { bubbles: bubbles.length, threads: threads.size },
  };
}

function buildViews(events, options = {}) {
  const task = buildTaskView(events, options);
  const chat = buildChatView(events, options);
  return { lastSeq: Math.max(task.lastSeq, chat.lastSeq), task, chat };
}


// Read the two journals with independent sequence numbers. The caller supplies
// the existing authorized v1 reader, including its original recovery rules.
function readMemberViews({ dataDir, spaceId, readV1, supportedVersions = [1] }, options = {}) {
  const { assertSeparateRunFormats, readAutonomyEvents } = require('./autonomy-events');
  const { events, issue } = readV1();
  if (issue) throw Object.assign(new Error(issue.code), { code: issue.code });
  const autonomy = readAutonomyEvents({ dataDir, spaceId }).events;
  if (autonomy.length && !supportedVersions.includes(2)) {
    throw Object.assign(new Error('负责人自主度事件格式需要升级'), { code: 'UPGRADE_REQUIRED' });
  }
  assertSeparateRunFormats(events, autonomy);
  const views = buildViews(events, options);
  if (!autonomy.length) return views;
  const throughSeq = options.throughAutonomySeq;
  return {
    ...views,
    autonomy: {
      ...buildViews(autonomy, { throughSeq }),
      events: normalize(autonomy, { throughSeq }),
    },
  };
}

module.exports = {
  BUBBLE_RULES,
  appendMissingBubbles,
  buildChatView,
  buildTaskView,
  buildViews,
  missingBubbles,
  readMemberViews,
  renderBubble,
  statusOf,
};
