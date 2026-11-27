'use strict';

// R9 二期 L2 套件：证据记录（§4.1）、查看依据闸门（§4.3）与两视图投影（§4.2）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openMemberEventStore, canonicalize } = require('../project/member-events');
const { openEvidenceStore, SOURCE_TYPES, REF_TYPES } = require('../project/member-evidence');
const {
  buildViews, buildTaskView, buildChatView, renderBubble, missingBubbles, appendMissingBubbles,
} = require('../project/member-views');

const SPACE_ID = 'spc-r9p2';
const NOW = Date.parse('2026-11-26T00:00:00.000Z');
const SECRETS = ['example-local-credential'];
const DEADLINE = '2026-11-26T02:00:00.000Z';

const PROJECT = Object.freeze({
  spaceId: SPACE_ID, bindingEpoch: 1, runId: null, round: null, taskId: null, attempt: null,
});
const RUN = Object.freeze({ ...PROJECT, runId: 'run-1' });
const ROUND = Object.freeze({ ...RUN, round: 1 });
const TASK = Object.freeze({ ...ROUND, taskId: 'task-1' });
const ATTEMPT = Object.freeze({ ...TASK, attempt: 1 });
const OTHER_RUN_ATTEMPT = Object.freeze({
  spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-2', round: 1, taskId: 'task-2', attempt: 1,
});

const WRITER = Object.freeze({ id: 'writer-1', role: 'writer' });
const OWNER = Object.freeze({ id: 'owner-1', role: 'owner' });
const REVIEWER = Object.freeze({ id: 'reviewer-1', role: 'reviewer' });

function fakeRef(kind) {
  return { kind, sha256: 'a'.repeat(64) };
}

function openContext(dataDir) {
  const events = openMemberEventStore({
    dataDir, spaceId: SPACE_ID, now: () => NOW, authorize: () => true, secrets: SECRETS,
  });
  const evidence = openEvidenceStore({ dataDir, spaceId: SPACE_ID, now: () => NOW, secrets: SECRETS });
  return { dataDir, events, evidence };
}

function withFixture(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p2-'));
  const ctx = openContext(dataDir);
  try {
    return fn(ctx, dataDir);
  } finally {
    ctx.events.close();
    ctx.evidence.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// 一条完整事实链：提问 → 回答 → 暂停 → 恢复 → 交付 → 复核 → 发布。
function seed(ctx) {
  const { events, evidence } = ctx;
  const put = (kind, payload) => evidence.putRecord({ kind, version: 1, scope: ATTEMPT, payload }).ref;

  evidence.registerSource({
    sourceId: 'runtime-1', sourceType: 'runtime-log', bindingEpoch: 1, runId: 'run-1',
    lines: [
      { at: '2026-11-26T00:00:01.000Z', level: 'info', message: '运行开始' },
      { at: '2026-11-26T00:00:02.000Z', level: 'info', message: '读取候选树' },
      { at: '2026-11-26T00:00:03.000Z', level: 'warn', message: '需要确认发布范围' },
      { at: '2026-11-26T00:00:04.000Z', level: 'info', message: '老板回答：先跑单测' },
      { at: '2026-11-26T00:00:05.000Z', level: 'info', message: '写手交付' },
    ],
  });

  const tree = put('tree', { summary: 'L2 候选树', fileCount: 3 });
  const diff = put('diff', { summary: '改动 2 个文件', patch: '@@ -1 +1 @@\n-a\n+b' });
  const findings = put('findings', { verdict: 'pass', summary: '无阻塞问题', items: ['P3-1'] });
  const checkpoint = put('checkpoint', { label: 'cp-1', treeSha256: tree.sha256 });
  const snapshot = put('snapshot', { label: 'snap-1', fileCount: 3 });
  const card = fakeRef('card');

  const assigned = events.appendInternal({
    action: 'task.assigned', scope: TASK, to: null, causationId: null,
    host: {
      goal: '完成 L2 证据与投影', acceptanceIds: ['a-1'], approvalRef: card,
      source: 'owner', memberId: 'writer-1', mode: 'auto',
    },
  }).event;

  const round = events.appendInternal({
    action: 'round.started', scope: ROUND, to: null, causationId: null, host: { snapshotRef: snapshot, writerId: 'writer-1' },
  }).event;

  const blocked = events.append(JSON.stringify({
    schemaVersion: 1, requestId: 'req-blocked', scope: ATTEMPT, to: 'owner-1', action: 'member.blocked',
    causationId: null, result: { reason: '发布前需要确认范围', question: '集成测试要不要一起跑？' },
  }), WRITER, () => ({
    questionId: 'q1', questionRevision: 1, deadline: DEADLINE, logRef: { sourceId: 'runtime-1', record: 3 },
  })).event;

  const bubbleBlocked = events.appendInternal({
    action: 'bubble.rendered', scope: ATTEMPT, to: null, causationId: blocked.host.eventId, host: renderBubble(blocked),
  }).event;

  const answered = events.append(JSON.stringify({
    schemaVersion: 1, requestId: 'req-answered', scope: ATTEMPT, to: 'writer-1', action: 'member.answered',
    causationId: blocked.host.eventId,
    result: { questionId: 'q1', questionRevision: 1, answer: '不用，先跑单测。' },
  }), OWNER, () => ({ logRef: { sourceId: 'runtime-1', record: 4 } })).event;

  const bubbleAnswered = events.appendInternal({
    action: 'bubble.rendered', scope: ATTEMPT, to: null, causationId: answered.host.eventId, host: renderBubble(answered),
  }).event;

  const paused = events.appendInternal({
    action: 'run.paused', scope: RUN, to: null, causationId: null,
    host: { reason: '等待老板确认恢复', pendingRef: fakeRef('pending') },
  }).event;

  const resumed = events.appendInternal({
    action: 'run.resumed', scope: ATTEMPT, to: null, causationId: null,
    host: { pendingRef: fakeRef('pending'), approvalRef: card },
  }).event;

  const delivered = events.append(JSON.stringify({
    schemaVersion: 1, requestId: 'req-delivered', scope: ATTEMPT, to: 'owner-1', action: 'task.delivered',
    causationId: null, result: { summary: 'L2 已完成，单测与集成均通过' },
  }), WRITER, () => ({
    diffRef: diff, checkpointRef: checkpoint, logRef: { sourceId: 'runtime-1', record: 5 },
  })).event;

  const reviewAssigned = events.appendInternal({
    action: 'review.assigned', scope: ATTEMPT, to: null, causationId: null,
    host: { treeRef: tree, reviewerId: 'reviewer-1', writerFamily: 'flash', reviewerFamily: 'pro' },
  }).event;

  const decided = events.append(JSON.stringify({
    schemaVersion: 1, requestId: 'req-decided', scope: ATTEMPT, to: 'owner-1', action: 'review.decided',
    causationId: null, result: { verdict: 'pass', summary: '复核通过' },
  }), REVIEWER, () => ({
    treeRef: tree, findingsRef: findings, logRef: { sourceId: 'runtime-1', record: 5 },
  })).event;

  const publishStarted = events.appendInternal({
    action: 'publish.started', scope: ATTEMPT, to: null, causationId: null, host: { treeRef: tree, baseCheckpointRef: checkpoint },
  }).event;

  const publishFinished = events.appendInternal({
    action: 'publish.finished', scope: ATTEMPT, to: null, causationId: null,
    host: { treeRef: tree, checkpointRef: checkpoint, outcome: 'ok' },
  }).event;

  const settlements = [
    { reservationId: 'r-1', callId: 'call-1', amount: 120, unit: 'CNY', quality: 'reported', released: 0 },
    { reservationId: 'r-2', callId: 'call-2', amount: 3, unit: 'credits', quality: 'estimated', released: 1 },
    { reservationId: 'r-3', callId: null, amount: null, unit: 'calls', quality: 'unknown', released: 0 },
  ].map(host => events.appendInternal({ action: 'usage.settled', scope: RUN, to: null, causationId: null, host }).event);

  return {
    refs: { tree, diff, findings, checkpoint, snapshot, card },
    assigned, round, blocked, bubbleBlocked, answered, bubbleAnswered,
    paused, resumed, delivered, reviewAssigned, decided, publishStarted, publishFinished, settlements,
  };
}

function seqOf(event) {
  return event.host.seq;
}

async function runMemberViewTests(test) {
  test('R9-P2 视图：两次回放深相等、按 seq/eventId 去重、不修改入参', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const first = buildViews(events);
    const second = buildViews(events);
    assert.deepStrictEqual(first, second);
    assert.deepStrictEqual(buildTaskView(events), first.task);
    assert.deepStrictEqual(buildChatView(events), first.chat);
    assert.deepStrictEqual(buildViews([...events, ...events]), first);
    const before = canonicalize(events);
    buildViews(events);
    assert.equal(canonicalize(events), before);
    assert.equal(first.lastSeq, seqOf(seeded.settlements.at(-1)));
    assert.equal(first.task.tasks['task-1'].memberId, 'writer-1');
    assert.equal(first.task.tasks['task-1'].goal, '完成 L2 证据与投影');
  }));

  test('R9-P2 视图：任务状态按 seq 推进', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const statusAt = seq => buildViews(events, { throughSeq: seq }).task.tasks['task-1'].status;

    assert.equal(statusAt(seqOf(seeded.round)), 'running');
    assert.equal(statusAt(seqOf(seeded.bubbleBlocked)), 'waiting_answer');
    assert.equal(statusAt(seqOf(seeded.answered)), 'answered_pending_resume');
    assert.equal(statusAt(seqOf(seeded.bubbleAnswered)), 'answered_pending_resume');
    assert.equal(statusAt(seqOf(seeded.paused)), 'paused');
    assert.equal(statusAt(seqOf(seeded.resumed)), 'running');
    assert.equal(statusAt(seqOf(seeded.delivered)), 'delivered');
    assert.equal(statusAt(seqOf(seeded.decided)), 'reviewed');
    assert.equal(statusAt(seqOf(seeded.publishFinished)), 'published');

    const full = buildViews(events).task.tasks['task-1'];
    assert.equal(full.status, 'published');
    assert.equal(full.questions.length, 1);
    assert.equal(full.questions[0].state, 'answered');
    assert.equal(full.questions[0].questionId, 'q1');
    assert.equal(full.questions[0].answer, '不用，先跑单测。');
    assert.equal(full.questions[0].answererId, 'owner-1');
  }));

  test('R9-P2 视图：群聊按 seq 排序、一问一答同线程、落盘文案逐字重放', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const chat = buildViews(events).chat;
    assert.deepEqual(chat.bubbles.map(b => b.seq), [
      seqOf(seeded.bubbleBlocked), seqOf(seeded.bubbleAnswered),
    ]);
    const [question, answer] = chat.bubbles;
    assert.equal(question.bubbleId, 'b-' + seeded.blocked.host.eventId);
    assert.equal(question.factEventId, seeded.blocked.host.eventId);
    assert.equal(question.threadId, 'q-q1');
    assert.equal(question.speakerId, 'writer-1');
    assert.equal(question.recipientId, 'owner-1');
    assert.match(question.text, /^提问：集成测试要不要一起跑？$/);
    assert.equal(answer.threadId, 'q-q1');
    assert.equal(answer.speakerId, 'owner-1');
    assert.match(answer.text, /^回答：不用，先跑单测。$/);
    assert.equal(chat.threads['q-q1'].bubbles.length, 2);

    // 已落盘文案即使与模板不同，也逐字显示落盘值。
    const forged = renderBubble(seeded.answered);
    const rewritten = { ...forged, text: ' 老板原话：先跑单测（模板外文案）' };
    const withRewrite = events.map(event =>
      (event.action === 'bubble.rendered' && event.host.factEventId === seeded.answered.host.eventId
        ? { ...event, host: { ...event.host, text: rewritten.text } }
        : event));
    const replay = buildViews(withRewrite).chat.bubbles[1];
    assert.equal(replay.text, rewritten.text);
  }));

  test('R9-P2 视图：投影缓存丢失后重开日志回放到同一 seq 得到相同视图', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p2-'));
    let ctx = openContext(dataDir);
    let seeded;
    let warm;
    try {
      seeded = seed(ctx);
      warm = buildViews(ctx.events.read().events, { throughSeq: seqOf(seeded.answered) });
      ctx.events.close();
      ctx.evidence.close();

      ctx = openContext(dataDir);
      const cold = buildViews(ctx.events.read().events, { throughSeq: seqOf(seeded.answered) });
      assert.deepStrictEqual(cold, warm);
      const full = buildViews(ctx.events.read().events);
      assert.equal(full.task.tasks['task-1'].status, 'published');
      assert.equal(full.chat.bubbles.length, 2);
    } finally {
      ctx.events.close();
      ctx.evidence.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('R9-P2 气泡：漏写时逐条补齐模板、再补为零、视图前后一致', () => withFixture((ctx) => {
    const patch = ctx.evidence.putRecord({
      kind: 'diff', version: 1, scope: ATTEMPT, payload: { summary: '改动 1 个文件' },
    }).ref;
    const delivered = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-leak', scope: ATTEMPT, to: 'owner-1', action: 'task.delivered',
      causationId: null, result: { summary: '交付但气泡漏写' },
    }), WRITER, () => ({ diffRef: patch, logRef: { sourceId: 'runtime-1', record: 1 } })).event;

    const before = buildViews(ctx.events.read().events);
    assert.equal(before.chat.bubbles.length, 0);
    assert.equal(before.task.tasks['task-1'].status, 'delivered');

    const pending = missingBubbles(ctx.events.read().events);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].causationId, delivered.host.eventId);
    assert.equal(pending[0].host.bubbleId, 'b-' + delivered.host.eventId);
    assert.deepEqual(pending[0].scope, { ...ATTEMPT });

    const first = appendMissingBubbles({
      events: ctx.events.read().events,
      append: request => ctx.events.appendInternal(request),
    });
    assert.equal(first.appended.length, 1);
    assert.equal(first.appended[0].causationId, delivered.host.eventId);
    assert.deepEqual(first.appended[0].scope, { ...ATTEMPT });

    const after = buildViews(ctx.events.read().events);
    assert.equal(after.chat.bubbles.length, 1);
    assert.equal(after.chat.bubbles[0].factEventId, delivered.host.eventId);
    assert.deepEqual(after.task, before.task);

    const second = appendMissingBubbles({
      events: ctx.events.read().events,
      append: request => ctx.events.appendInternal(request),
    });
    assert.equal(second.appended.length, 0);
    assert.equal(second.pending, 0);
    assert.equal(buildViews(ctx.events.read().events).chat.bubbles.length, 1);
  }));

  test('R9-P2 气泡：一次事实只显示一条气泡，重复模板补写只留第一条', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const duplicated = [...events, ...events];
    assert.equal(buildViews(duplicated).chat.bubbles.length, 2);

    // 同一条事实再补一条不同 bubbleId 的气泡：视图仍只显示一条。
    const factEvent = seeded.delivered;
    const template = events.find(event => event.action === 'bubble.rendered');
    const extra = {
      ...template,
      host: {
        ...template.host,
        eventId: '00000000-0000-4000-8000-0000000000ff',
        seq: Math.max(...events.map(event => event.host.seq)) + 1,
        bubbleId: 'b-duplicate',
        factEventId: factEvent.host.eventId,
        text: '重复气泡',
      },
    };
    const chat = buildViews([...events, extra]).chat;
    const forFact = chat.bubbles.filter(bubble => bubble.factEventId === factEvent.host.eventId);
    assert.equal(forFact.length, 1);
  }));

  test('R9-P2 气泡：超长回答按码点截断到 64 KiB 以内', () => withFixture((ctx) => {
    const blocked = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-long-q', scope: ATTEMPT, to: 'owner-1', action: 'member.blocked',
      causationId: null, result: { reason: '超长样例', question: '能写多长？' },
    }), WRITER, () => ({
      questionId: 'q-long', questionRevision: 1, deadline: DEADLINE,
      logRef: { sourceId: 'runtime-1', record: 1 },
    })).event;
    const long = 'a'.repeat(65524) + '🙂';
    const answer = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-long', scope: ATTEMPT, to: 'writer-1', action: 'member.answered',
      causationId: blocked.host.eventId, result: { questionId: 'q-long', questionRevision: 1, answer: long },
    }), OWNER, () => ({
      logRef: { sourceId: 'runtime-1', record: 1 },
    })).event;
    const bubble = renderBubble(answer);
    assert.ok(Buffer.byteLength(bubble.text, 'utf8') <= 64 * 1024);
    assert.ok(!/[\uD800-\uDBFF]$/.test(bubble.text));
  }));

  test('R9-P2 金额：只汇总非空 amount，released 单列，unknown 计数', () => withFixture((ctx) => {
    seed(ctx);
    const usage = buildViews(ctx.events.read().events).task.usage;
    assert.deepEqual(usage.totals, { CNY: 120, credits: 3, calls: 0 });
    assert.deepEqual(usage.released, { CNY: 0, credits: 1, calls: 0 });
    assert.equal(usage.unknown, 1);
    assert.equal(usage.settlements.length, 3);
    assert.equal(usage.settlements[0].reservationId, 'r-1');
  }));

  test('R9-P2 引用缺失时视图仍能复原', () => withFixture((ctx) => {
    const missingTree = { kind: 'diff', sha256: 'c'.repeat(64) };
    const delivered = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-missing-ref', scope: ATTEMPT, to: 'owner-1',
      action: 'task.delivered', causationId: null, result: { summary: '引用目标已被删除' },
    }), WRITER, () => ({ diffRef: missingTree, logRef: { sourceId: 'runtime-1', record: 1 } })).event;

    const views = buildViews(ctx.events.read().events);
    assert.equal(views.task.tasks['task-1'].status, 'delivered');
    assert.equal(views.task.tasks['task-1'].summary, '引用目标已被删除');
    assert.equal(views.chat.bubbles.length, 0);

    const read = ctx.evidence.readEvidence({
      eventId: delivered.host.eventId, kind: 'diff', events: ctx.events.read().events,
      context: { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true },
    });
    assert.deepEqual(read, { ok: false, tombstone: true, reason: 'missing' });
  }));

  test('R9-P2 记录：内容寻址、同内容同散列、跨实例可读、私有权限', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p2-'));
    let ctx = openContext(dataDir);
    try {
      const payload = { summary: '同一份候选树', fileCount: 2 };
      const one = ctx.evidence.putRecord({ kind: 'tree', version: 1, scope: ATTEMPT, payload });
      const two = ctx.evidence.putRecord({ kind: 'tree', version: 1, scope: ATTEMPT, payload: { ...payload } });
      assert.equal(one.ref.sha256, two.ref.sha256);
      assert.equal(one.ref.kind, 'tree');
      assert.match(one.ref.sha256, /^[a-f0-9]{64}$/);
      assert.deepEqual(one.ref, two.ref);

      const recordsDir = path.join(dataDir, 'spaces', SPACE_ID, 'records');
      const file = path.join(recordsDir, one.ref.sha256 + '.json');
      const stat = fs.statSync(file);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(fs.statSync(recordsDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(dataDir, 'spaces', SPACE_ID)).mode & 0o777, 0o700);

      const content = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(content.kind, 'tree');
      assert.equal(content.version, 1);
      assert.deepEqual(content.scope, { ...ATTEMPT });
      assert.deepEqual(content.payload, payload);
      assert.equal(require('node:crypto').createHash('sha256')
        .update(canonicalize(content), 'utf8').digest('hex'), one.ref.sha256);

      // 跨实例：关掉再开，同一散列仍可读回同一内容。
      const event = ctx.events.appendInternal({
        action: 'review.assigned', scope: ATTEMPT, to: null, causationId: null,
        host: { treeRef: one.ref, reviewerId: 'reviewer-1', writerFamily: 'flash', reviewerFamily: 'pro' },
      }).event;
      ctx.events.close();
      ctx.evidence.close();
      ctx = openContext(dataDir);
      const read = ctx.evidence.readEvidence({
        eventId: event.host.eventId, kind: 'tree', events: ctx.events.read().events,
        context: { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true },
      });
      assert.equal(read.ok, true);
      assert.equal(read.kind, 'tree');
      assert.deepEqual(read.fields, payload);
      assert.equal(read.version, 1);
    } finally {
      ctx.events.close();
      ctx.evidence.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('R9-P2 记录：篡改与符号链接都被拒绝', () => withFixture((ctx) => {
    const ref = ctx.evidence.putRecord({
      kind: 'diff', version: 1, scope: ATTEMPT, payload: { summary: '原始改动' },
    }).ref;
    const event = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-tamper', scope: ATTEMPT, to: 'owner-1', action: 'task.delivered',
      causationId: null, result: { summary: '交付' },
    }), WRITER, () => ({ diffRef: ref, logRef: { sourceId: 'runtime-1', record: 1 } })).event;
    const events = ctx.events.read().events;
    const context = { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true };
    const file = path.join(ctx.dataDir, 'spaces', SPACE_ID, 'records', ref.sha256 + '.json');

    const ok = ctx.evidence.readEvidence({ eventId: event.host.eventId, kind: 'diff', events, context });
    assert.equal(ok.ok, true);

    fs.writeFileSync(file, canonicalize({ ...JSON.parse(fs.readFileSync(file, 'utf8')), payload: { summary: '被替换' } }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    assert.deepEqual(ctx.evidence.readEvidence({ eventId: event.host.eventId, kind: 'diff', events, context }),
      { ok: false, reason: 'invalid' });

    // 换回正确内容，再用符号链接指向自己：O_NOFOLLOW 必须拒绝。
    ctx.evidence.putRecord({ kind: 'diff', version: 1, scope: ATTEMPT, payload: { summary: '原始改动' } });
    fs.rmSync(file);
    fs.symlinkSync(path.join(ctx.dataDir, 'spaces', SPACE_ID, 'records', 'd'.repeat(64) + '.json'), file);
    assert.deepEqual(ctx.evidence.readEvidence({ eventId: event.host.eventId, kind: 'diff', events, context }),
      { ok: false, reason: 'invalid' });
  }));

  test('R9-P2 记录：种类、版本与作用域校验', () => withFixture((ctx) => {
    const tree = ctx.evidence.putRecord({
      kind: 'tree', version: 1, scope: ATTEMPT, payload: { summary: '作用域内候选树' },
    }).ref;
    const review = ctx.events.appendInternal({
      action: 'review.assigned', scope: ATTEMPT, to: null, causationId: null,
      host: { treeRef: tree, reviewerId: 'reviewer-1', writerFamily: 'flash', reviewerFamily: 'pro' },
    }).event;
    const context = { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true };
    const events = ctx.events.read().events;
    assert.equal(ctx.evidence.readEvidence({ eventId: review.host.eventId, kind: 'tree', events, context }).ok, true);

    // kind 不符：treeRef 挂着 diff 记录。
    const otherRun = ctx.events.appendInternal({
      action: 'publish.started', scope: OTHER_RUN_ATTEMPT, to: null, causationId: null,
      host: { treeRef: tree, baseCheckpointRef: fakeRef('checkpoint') },
    }).event;
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: otherRun.host.eventId, kind: 'tree', events: ctx.events.read().events, context,
    }), { ok: false, reason: 'unavailable' });

    // 版本 0 的记录不接受。
    assert.throws(() => ctx.evidence.putRecord({
      kind: 'tree', version: 0, scope: ATTEMPT, payload: { summary: '坏版本' },
    }), err => err.code === 'INVALID_RECORD');
    assert.throws(() => ctx.evidence.putRecord({
      kind: 'tree', version: 1, scope: ATTEMPT, payload: { summary: '多余字段', extra: 1 },
    }), err => err.code === 'INVALID_RECORD');
    assert.throws(() => ctx.evidence.putRecord({
      kind: 'card', version: 1, scope: ATTEMPT, payload: { summary: '未知种类' },
    }), err => err.code === 'INVALID_KIND');

    // 记录作用域跨运行：同空间另一 run 的事件读不到本 run 的记录。
    const diffRef = ctx.evidence.putRecord({
      kind: 'diff', version: 1, scope: ATTEMPT, payload: { summary: '本 run 的改动' },
    }).ref;
    const foreign = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-foreign', scope: OTHER_RUN_ATTEMPT, to: 'owner-1',
      action: 'task.delivered', causationId: null, result: { summary: '跨运行读取' },
    }), WRITER, () => ({ diffRef, logRef: { sourceId: 'runtime-1', record: 1 } })).event;
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: foreign.host.eventId, kind: 'diff', events: ctx.events.read().events,
      context: { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-2', authorized: true },
    }), { ok: false, reason: 'unavailable' });
  }));

  test('R9-P2 墓碑：记录缺失、已删略、已到期', () => withFixture((ctx) => {
    ctx.evidence.registerSource({
      sourceId: 'runtime-1', sourceType: 'runtime-log', bindingEpoch: 1, runId: 'run-1',
      lines: [
        { at: '2026-11-26T00:00:01.000Z', level: 'info', message: '第一行' },
        { at: '2026-11-26T00:00:02.000Z', level: 'info', message: '第二行' },
      ],
    });
    const ref = ctx.evidence.putRecord({
      kind: 'findings', version: 1, scope: ATTEMPT, payload: { verdict: 'pass', summary: '无阻塞' },
    }).ref;
    const decided = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-decided-2', scope: ATTEMPT, to: 'owner-1', action: 'review.decided',
      causationId: null, result: { verdict: 'pass', summary: '复核通过' },
    }), REVIEWER, () => ({ treeRef: fakeRef('tree'), findingsRef: ref, logRef: { sourceId: 'runtime-1', record: 1 } })).event;
    const context = { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true };
    const events = ctx.events.read().events;
    assert.equal(ctx.evidence.readEvidence({
      eventId: decided.host.eventId, kind: 'findings', events, context,
    }).ok, true);

    fs.rmSync(path.join(ctx.dataDir, 'spaces', SPACE_ID, 'records', ref.sha256 + '.json'));
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: decided.host.eventId, kind: 'findings', events, context,
    }), { ok: false, tombstone: true, reason: 'missing' });

    // 日志源的删略与到期。
    ctx.evidence.setRetention({ sourceId: 'runtime-1', retention: 'redacted' });
    const blockedLog = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-log-redacted', scope: ATTEMPT, to: 'owner-1', action: 'member.blocked',
      causationId: null, result: { reason: '查看依据', question: '能否看到原日志？' },
    }), WRITER, () => ({
      questionId: 'q2', questionRevision: 1, deadline: DEADLINE, logRef: { sourceId: 'runtime-1', record: 2 },
    })).event;
    const after = ctx.events.read().events;
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: blockedLog.host.eventId, kind: 'log', events: after, context,
    }), { ok: false, tombstone: true, reason: 'redacted' });

    ctx.evidence.setRetention({ sourceId: 'runtime-1', retention: 'expired' });
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: blockedLog.host.eventId, kind: 'log', events: ctx.events.read().events, context,
    }), { ok: false, tombstone: true, reason: 'expired' });
  }));

  test('R9-P2 查看依据：正确行、字段白名单与脱敏', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const context = { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true };
    const read = ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events, context,
    });
    assert.equal(read.ok, true);
    assert.equal(read.sourceType, 'runtime-log');
    assert.equal(read.record, 3);
    assert.deepEqual(read.fields, {
      at: '2026-11-26T00:00:03.000Z', level: 'warn', message: '需要确认发布范围',
    });

    // 只返回指定的那一条。
    const fourth = ctx.evidence.readEvidence({
      eventId: seeded.answered.host.eventId, kind: 'log', events, context,
    });
    assert.equal(fourth.record, 4);
    assert.equal(fourth.fields.message, '老板回答：先跑单测');
    assert.equal(Object.hasOwn(fourth, 'lines'), false);

    // 日志里混入凭证时，输出按字面量脱敏。
    ctx.evidence.registerSource({
      sourceId: 'runtime-2', sourceType: 'transcript', bindingEpoch: 1, runId: 'run-1',
      lines: [{ at: '2026-11-26T00:00:06.000Z', speaker: 'writer-1', text: 'token=example-local-credential' }],
    });
    const leaky = ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-leaky', scope: ATTEMPT, to: 'owner-1', action: 'member.blocked',
      causationId: null, result: { reason: '脱敏样例', question: '带凭证的日志？' },
    }), WRITER, () => ({
      questionId: 'q3', questionRevision: 1, deadline: DEADLINE, logRef: { sourceId: 'runtime-2', record: 1 },
    })).event;
    const redacted = ctx.evidence.readEvidence({
      eventId: leaky.host.eventId, kind: 'log', events: ctx.events.read().events, context,
    });
    assert.equal(redacted.ok, true);
    assert.equal(redacted.fields.text.includes('example-local-credential'), false);
    assert.match(redacted.fields.text, /\[REDACTED\]/);

    // 源类型字段白名单是封闭的。
    assert.throws(() => ctx.evidence.registerSource({
      sourceId: 'runtime-3', sourceType: SOURCE_TYPES ? 'runtime-log' : 'runtime-log', bindingEpoch: 1,
      runId: 'run-1', lines: [{ message: 'ok', password: 'x' }],
    }), err => err.code === 'INVALID_SOURCE');
    assert.deepEqual(Object.keys(REF_TYPES).sort(), ['checkpoint', 'diff', 'findings', 'snapshot', 'tree']);
  }));

  test('R9-P2 查看依据：无权与不存在返回同一结果', () => withFixture((ctx) => {
    const seeded = seed(ctx);
    const events = ctx.events.read().events;
    const authorized = { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true };
    const unavailable = { ok: false, reason: 'unavailable' };

    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events,
      context: { ...authorized, authorized: false },
    }), unavailable);
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events,
      context: { ...authorized, spaceId: 'spc-other' },
    }), unavailable);
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events,
      context: { ...authorized, bindingEpoch: 2 },
    }), unavailable);
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events,
      context: { ...authorized, runId: 'run-2' },
    }), unavailable);
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: '00000000-0000-4000-8000-000000000000', kind: 'log', events, context: authorized,
    }), unavailable);
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'diff', events, context: authorized,
    }), unavailable);

    // 路径片段与越界序号：伪造的 logRef 不改变外部结果。
    const forged = events.map(event => (event.host.eventId === seeded.blocked.host.eventId
      ? { ...event, host: { ...event.host, logRef: { sourceId: '../runtime-1', record: 1 } } }
      : event));
    assert.deepEqual(ctx.evidence.readEvidence({
      eventId: seeded.blocked.host.eventId, kind: 'log', events: forged, context: authorized,
    }), unavailable);
    for (const record of [0, 1.5, '3', -1, 99]) {
      const bad = events.map(event => (event.host.eventId === seeded.blocked.host.eventId
        ? { ...event, host: { ...event.host, logRef: { sourceId: 'runtime-1', record } } }
        : event));
      const result = ctx.evidence.readEvidence({
        eventId: seeded.blocked.host.eventId, kind: 'log', events: bad, context: authorized,
      });
      assert.equal(result.ok, false);
      assert.ok(result.reason === 'unavailable' || result.reason === 'missing');
    }

    // 跨群：另一个空间读同一个事件 ID。
    const otherSpace = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p2-x-'));
    try {
      const foreign = openMemberEventStore({
        dataDir: otherSpace, spaceId: 'spc-other1', now: () => NOW, authorize: () => true, secrets: SECRETS,
      });
      const foreignEvidence = openEvidenceStore({
        dataDir: otherSpace, spaceId: 'spc-other1', now: () => NOW, secrets: SECRETS,
      });
      try {
        assert.deepEqual(foreignEvidence.readEvidence({
          eventId: seeded.blocked.host.eventId, kind: 'log', events: foreign.read().events,
          context: { spaceId: 'spc-other1', bindingEpoch: 1, runId: 'run-1', authorized: true },
        }), unavailable);
      } finally {
        foreign.close();
        foreignEvidence.close();
      }
    } finally {
      fs.rmSync(otherSpace, { recursive: true, force: true });
    }
  }));

  test('R9-P2 查看依据：无日志指针的宿主事件展示随事件持久化的依据', () => withFixture((ctx) => {
    const effect = ctx.events.appendInternal({
      action: 'effect.intended', scope: RUN, to: null, causationId: null,
      host: { effectId: 'effect-1', kind: 'prompt', subjectRef: fakeRef('prompt'), logRef: null },
    }).event;
    const read = ctx.evidence.readEvidence({
      eventId: effect.host.eventId, kind: 'log', events: ctx.events.read().events,
      context: { spaceId: SPACE_ID, bindingEpoch: 1, runId: 'run-1', authorized: true },
    });
    assert.equal(read.ok, true);
    assert.equal(read.inline, true);
    assert.equal(read.action, 'effect.intended');
    assert.deepEqual(read.fields, { effectId: 'effect-1', kind: 'prompt', subjectRef: fakeRef('prompt') });
    assert.equal(Object.hasOwn(read.fields, 'eventId'), false);
  }));

  test('R9-P2 证据源：sourceId 规则、1 基序号与单写者', () => withFixture((ctx) => {
    assert.throws(() => ctx.evidence.registerSource({
      sourceId: '../etc/passwd', sourceType: 'runtime-log', bindingEpoch: 1, runId: 'run-1', lines: [],
    }), err => err.code === 'INVALID_SOURCE');
    assert.throws(() => ctx.evidence.registerSource({
      sourceId: 'UPPER', sourceType: 'runtime-log', bindingEpoch: 1, runId: 'run-1', lines: [],
    }), err => err.code === 'INVALID_SOURCE');
    assert.throws(() => ctx.evidence.registerSource({
      sourceId: 'runtime-9', sourceType: 'not-a-type', bindingEpoch: 1, runId: 'run-1', lines: [],
    }), err => err.code === 'INVALID_SOURCE');

    ctx.evidence.registerSource({
      sourceId: 'runtime-7', sourceType: 'test-output', bindingEpoch: 1, runId: 'run-1',
      lines: [{ command: 'npm test', exitCode: 0, at: '2026-11-26T00:00:07.000Z', tail: 'ok' }],
    });
    ctx.evidence.appendSourceLines({
      sourceId: 'runtime-7', lines: [{ command: 'npm run test:integration', exitCode: 0, tail: 'ok' }],
    });
    const file = path.join(ctx.dataDir, 'spaces', SPACE_ID, 'evidence', 'runtime-7.jsonl');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    assert.equal(fs.statSync(path.join(ctx.dataDir, 'spaces', SPACE_ID)).mode & 0o777, 0o700);

    assert.throws(() => openEvidenceStore({
      dataDir: ctx.dataDir, spaceId: SPACE_ID, now: () => NOW, secrets: SECRETS,
    }), err => err.code === 'WRITER_ACTIVE');
  }));

  test('R9-P2 记录：凭证输入被拒，日志与记录都不落明文', () => withFixture((ctx) => {
    assert.throws(() => ctx.evidence.putRecord({
      kind: 'tree', version: 1, scope: ATTEMPT,
      payload: { summary: 'api_key sk-abcdefghijklmnopqrst' },
    }), err => err.code === 'SENSITIVE_INPUT');

    const token = 'sk-abcdefghijklmnopqrst';
    assert.throws(() => ctx.events.append(JSON.stringify({
      schemaVersion: 1, requestId: 'req-secret', scope: ATTEMPT, to: 'owner-1', action: 'task.delivered',
      causationId: null, result: { summary: '泄露 ' + token },
    }), WRITER, () => ({ diffRef: fakeRef('diff'), logRef: { sourceId: 'runtime-1', record: 1 } })),
    err => err.code === 'SENSITIVE_INPUT');
    const log = fs.readFileSync(path.join(ctx.dataDir, 'spaces', SPACE_ID, 'events.jsonl'), 'utf8');
    assert.equal(log.includes(token), false);
  }));
}

module.exports = { runMemberViewTests };

if (require.main === module) {
  const results = [];
  const test = (name, fn) => {
    try {
      fn();
      results.push(name);
      console.log('ok   ' + name);
    } catch (err) {
      console.log('FAIL ' + name + '\n     ' + (err && err.message));
      process.exitCode = 1;
    }
  };
  runMemberViewTests(test).then(() => {
    console.log('\n' + results.length + ' ok');
  });
}
