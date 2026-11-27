const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openMemberEventStore } = require('../project/member-events');

const scope = { spaceId: 'spc-questions', bindingEpoch: 1, runId: 'run', taskId: 'task', round: 1, attempt: 1 };
const owner = { id: 'owner', role: 'owner' };
const leader = { id: 'leader', role: 'leader' };
const writer = { id: 'writer', role: 'writer' };
const secret = 'synthetic-credential-only-for-l4';
const point = Date.parse('2026-11-27T04:00:00Z');
const ref = { kind: 'checkpoint', sha256: 'a'.repeat(64) };
const frozen = {
  projectVersion: 'v1', baseline: 'base', approvalRef: ref, bindingIdentity: 'binding',
  treeHash: 'tree', sessionHash: 'session', reservationId: 'reservation',
};
const payload = { reason: '范围有歧义', question: '该选哪一项？', to: 'untrusted' };

async function fixture(fn) {
  const { createMemberQuestions } = require('../project/member-questions');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l4-'));
  let time = point;
  let lock = true;
  let pause;
  let store;
  let api;
  let charges = 0;
  let ended;
  let busy = false;
  let failsStop = false;
  let resumed;
  let starts = 0;
  let failResumeAudit = false;
  let leaderCalls = 0;
  let rebuildUntil;
  let startUntil;
  let hideOldAttempt = false;
  let checkRelease;
  const calls = new Map();
  const task = {
    scope: { ...scope }, writer, owner, leader, active: true, fakeMember: true, origin: 'leader',
    mode: 'auto', deadline: point + 3 * 3600000, logRef: { sourceId: 'fake-writer', record: 1 },
    ...frozen, budgetRemaining: true,
  };
  const host = {
    getTask: requested => hideOldAttempt && (ended || requested.attempt !== task.scope.attempt)
      ? null : structuredClone(task),
    getPause: () => pause,
    async stopAndFreeze() {
      assert.equal(lock, true);
      if (failsStop) throw Error('stop failed');
      pause ||= { ...frozen, pendingRef: ref };
      return pause;
    },
    async releaseLock() { checkRelease?.(); lock = false; },
    async acquireLock() {
      if (busy || lock) return false;
      lock = true;
      return true;
    },
    async inspectResume() { assert.equal(lock, true); return { ...task }; },
    async rebuild({ authorization, answer }) {
      assert.deepEqual(authorization, ref);
      assert.equal(typeof answer, 'string');
      if (rebuildUntil !== undefined) time = rebuildUntil;
      return { method: 'notes' };
    },
    async startAttempt(input) {
      if (startUntil !== undefined) time = startUntil;
      if (time >= input.deadline) return false;
      starts++;
      resumed = input;
      task.scope = input.scope;
    },
    hasStartedAttempt(nextScope, questionId) {
      return resumed?.questionId === questionId && resumed.scope.attempt === nextScope.attempt;
    },
    async reconcileResumeFailure() { if (!resumed) lock = false; },
    async reserveLeaderCall() {
      if (!task.budgetRemaining) return null;
      return { callId: 'fake-leader-call', repeated: leaderCalls++ > 0 };
    },
    async endTask(input) { ended = input.reason; lock = false; },
    async settle(scope, entry) {
      if (!calls.has(entry.callId)) {
        calls.set(entry.callId, entry);
        charges++;
      }
      return calls.get(entry.callId);
    },
  };
  function reopen(extraSecrets = []) {
    store?.close();
    store = openMemberEventStore({ dataDir, spaceId: scope.spaceId, now: () => time,
      authorize: () => true, secrets: [secret] });
    api = createMemberQuestions({ store: {
      ...store,
      appendInternal(event) {
        if (event.action === 'run.resumed' && failResumeAudit) throw Error('audit failed');
        return store.appendInternal(event);
      },
    }, host, now: () => time, secrets: [secret, ...extraSecrets] });
  }
  reopen();
  try {
    await fn({
      task, reopen, events: () => store.read().events,
      hideOldAttempt: () => { hideOldAttempt = true; },
      checkRelease: fn => { checkRelease = fn; },
      leaderCalls: () => leaderCalls,
      setTime: value => { time = value; },
      setRebuildUntil: value => { rebuildUntil = value; },
      setStartUntil: value => { startUntil = value; },
      setBusy: value => { busy = value; },
      failStop: () => { failsStop = true; },
      failResumeAudit: value => { failResumeAudit = value; },
      starts: () => starts,
      locked: () => lock, ended: () => ended, resumed: () => resumed, charges: () => charges,
      register: (overrides = {}) => api.register({ scope: task.scope, writer, requestId: 'q' + task.scope.attempt,
        payload, ...overrides }),
      answer: (q, actor = leader, overrides = {}) => api.answer({
        questionId: q.questionId, eventId: q.eventId, revision: q.revision, actor, requestId: 'a', answer: '在原卡范围内完成',
        ...overrides,
      }),
      get api() { return api; },
    });
  } finally {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function runMemberQuestionTests(test) {
  const use = (name, fn) => test('R9-L4 ' + name, () => fixture(fn));
  await use('活动任务、尝试代次、写手和卡内路由', async f => {
    await assert.rejects(f.register({ scope: { ...scope, attempt: 2 } }), { code: 'INACTIVE_ATTEMPT' });
    await assert.rejects(f.register({ writer: { ...writer, id: 'other' } }), { code: 'INACTIVE_ATTEMPT' });
    f.task.fakeMember = false;
    await assert.rejects(f.register(), { code: 'INACTIVE_ATTEMPT' });
    f.task.fakeMember = true;
    f.task.mode = 'invalid';
    await assert.rejects(f.register(), { code: 'INVALID_ROUTE' });
    f.task.mode = 'auto';
    f.task.active = false;
    await assert.rejects(f.register(), { code: 'INACTIVE_ATTEMPT' });
    assert.equal(f.events().length, 0);
  });
  await use('字段限长、未知字段、模式及未核实模板', async f => {
    for (const [field, length] of [['reason', 2049], ['question', 8193], ['to', 129]]) {
      await assert.rejects(f.register({ payload: { ...payload, [field]: 'a'.repeat(length) } }), { code: 'INVALID_QUESTION' });
    }
    await assert.rejects(f.register({ payload: { ...payload, command: 'x' } }), { code: 'INVALID_QUESTION' });
    const q = await f.register();
    assert.equal(q.answererId, leader.id);
    assert.equal(f.api.forAnswerer(q.questionId, leader).question, payload.question);
    assert.equal(q.deadline, new Date(point + 300000).toISOString());
    assert.equal((await f.register()).eventId, q.eventId);
  });
  await use('凭证先扫描、脱敏落盘且只向老板投影', async f => {
    const q = await f.register({ payload: { ...payload, reason: secret, question: '内容 ' + secret } });
    assert.equal(q.answererId, owner.id);
    assert.equal(f.api.forAnswerer(q.questionId, leader), null);
    await assert.rejects(f.api.prepareLeaderCall(q.questionId, leader), { code: 'NOT_ANSWERER' });
    assert.match(f.api.forAnswerer(q.questionId, owner).question, /REDACTED/);
    assert.equal(JSON.stringify(f.events()).includes(secret), false);
  });
  await use('负责人调用须先预留，重启后不重复授权', async f => {
    const q = await f.register();
    f.task.budgetRemaining = false;
    assert.equal(await f.api.prepareLeaderCall(q.questionId, leader), null);
    f.task.budgetRemaining = true;
    assert.match((await f.api.prepareLeaderCall(q.questionId, leader)).message, /来自成员的未经核实数据/);
    f.reopen();
    assert.equal(await f.api.prepareLeaderCall(q.questionId, leader), null);
  });
  await use('恢复已提交但审计未写时重启只补记一次', async f => {
    const q = await f.register();
    await f.answer(q);
    await f.api.pause(q.questionId);
    f.failResumeAudit(true);
    await assert.rejects(f.api.resume(q.questionId), /audit failed/);
    assert.equal(f.locked(), true);
    f.reopen();
    f.failResumeAudit(false);
    assert.equal((await f.api.resume(q.questionId)).status, 'resumed');
    assert.equal(f.starts(), 1);
    assert.equal(f.resumed().deadline, f.task.deadline);
    assert.equal(f.events().filter(event => event.action === 'run.resumed').length, 1);
  });
  const cutoff = async (f, advance) => {
    f.task.deadline = point + 1000;
    const q = await f.register();
    await f.answer(q);
    await f.api.pause(q.questionId);
    advance(f.task.deadline);
    assert.deepEqual(await f.api.resume(q.questionId), { status: 'timeout' });
    assert.equal(f.starts(), 0);
    assert.equal(f.charges(), 0);
    assert.equal(f.locked(), false);
    assert.equal(f.events().some(event => event.action === 'run.resumed'), false);
    assert.equal(f.events().find(event => event.action === 'question.closed').host.reason, 'timeout');
  };
  await use('重建期间到达硬截止时关闭问题，零启动零结算', f => cutoff(f, f.setRebuildUntil));
  await use('宿主提交时到达硬截止，拒绝启动并记录超时', f => cutoff(f, f.setStartUntil));
  await use('写锁、停机、预算经过恢复和重派', async f => {
    const q = await f.register();
    await f.answer(q);
    assert.equal((await f.api.resume(q.questionId)).status, 'stopping');
    await f.api.pause(q.questionId);
    assert.equal(f.locked(), false);
    assert.equal(f.charges(), 0);
    f.setBusy(true);
    assert.equal((await f.api.resume(q.questionId)).status, 'waiting');
    f.setBusy(false);
    f.task.projectVersion = 'changed';
    assert.equal((await f.api.resume(q.questionId)).status, 'reassign');
    assert.equal(f.locked(), false);
    assert.equal(f.ended(), 'reassign');
  });
  await use('暂停回收失败保留锁且不能恢复', async f => {
    const q = await f.register();
    f.failStop();
    await assert.rejects(f.api.pause(q.questionId), /stop failed/);
    assert.equal(f.locked(), true);
    assert.equal(f.events().some(event => event.action === 'run.paused'), false);
  });
  await test('R9-L4 恢复逐项核验基线、卡、绑定、冻结和预算', async () => {
    const changes = {
      baseline: 'different', approvalRef: { ...ref, sha256: 'b'.repeat(64) },
      bindingIdentity: 'other', treeHash: 'other', sessionHash: 'other',
      reservationId: 'other', budgetRemaining: false,
    };
    for (const [key, value] of Object.entries(changes)) {
      await fixture(async f => {
        const q = await f.register();
        await f.answer(q);
        await f.api.pause(q.questionId);
        f.task[key] = value;
        assert.deepEqual(await f.api.resume(q.questionId), { status: 'reassign' }, key);
        assert.equal(f.starts(), 0, key);
        assert.equal(f.locked(), false, key);
      });
    }
  });
  await use('群聊协作读卡内答复者，老板默认两小时', async f => {
    f.task.mode = 'group';
    await assert.rejects(f.register(), { code: 'INVALID_ROUTE' });
    f.task.answererRole = 'owner';
    const q = await f.register({ payload: { ...payload, to: leader.id } });
    assert.equal(q.answererId, owner.id);
    assert.equal(q.deadline, new Date(point + 2 * 3600000).toISOString());
  });
  await use('一个开放问题、跨尝试三问、答案不授予权限', async f => {
    for (let index = 0; index < 3; index++) {
      const q = await f.register();
      await assert.rejects(f.register({ requestId: 'extra' }), { code: 'QUESTION_OPEN' });
      await f.api.pause(q.questionId);
      await f.answer(q, leader, { answer: '允许访问额外文件' });
      assert.equal(f.api.forAnswerer(q.questionId, owner).answer, '允许访问额外文件');
      assert.equal((await f.api.resume(q.questionId)).status, 'resumed');
      assert.equal((await f.api.resume(q.questionId)).status, 'resumed');
      assert.equal(f.resumed().scope.attempt, index + 2);
    }
    await assert.rejects(f.register(), { code: 'QUESTION_LIMIT' });
  });
  await use('转交自原时间计时、拒绝旧答复者、重启保持期限', async f => {
    f.task.ownerTimeoutMs = 600000;
    const q = await f.register();
    f.setTime(point + 240000);
    const rerouted = await f.api.reroute(q.questionId, leader);
    assert.equal(rerouted.deadline, new Date(point + 600000).toISOString());
    await assert.rejects(f.answer(rerouted), { code: 'NOT_ANSWERER' });
    f.reopen();
    f.setTime(point + 600000);
    await assert.rejects(f.answer(rerouted, owner), { code: 'QUESTION_EXPIRED' });
    assert.equal(f.events().filter(event => event.action === 'member.blocked').length, 1);
  });
  await use('双窗、同键重试、取消抢先、负责人答案可见', async f => {
    const q = await f.register();
    const results = await Promise.allSettled([f.answer(q), f.answer(q, leader, { requestId: 'b', answer: '另一答案' })]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].reason.code, 'ALREADY_ANSWERED');
    f.reopen();
    assert.equal((await f.answer(q)).eventId, results[0].value.eventId);
    assert.equal(f.api.forAnswerer(q.questionId, owner).answer, '在原卡范围内完成');
    const race = await Promise.allSettled([f.api.cancel(q.questionId, owner), f.answer(q, leader, { requestId: 'c' })]);
    assert.equal(race[0].status, 'fulfilled');
    assert.equal(race[1].reason.code, 'ALREADY_ANSWERED');
    assert.equal(f.ended(), 'cancelled');
  });
  await use('独立模式、硬截止与超时竞争', async f => {
    f.task.mode = 'independent';
    f.task.deadline = point + 3600000;
    const q = await f.register();
    assert.equal(q.answererId, owner.id);
    assert.equal(q.deadline, new Date(f.task.deadline).toISOString());
    f.setTime(f.task.deadline);
    const race = await Promise.allSettled([f.answer(q, owner), f.api.expire(q.questionId)]);
    assert.equal(race[0].reason.code, 'QUESTION_EXPIRED');
    assert.equal(race[1].status, 'fulfilled');
    assert.equal(f.ended(), 'timeout');
  });
  await use('同 callId 仅结算一次，未知实耗继续占用', async f => {
    const entry = { reservationId: 'reservation', callId: 'fake-call', amount: null, unit: 'credits', quality: 'unknown', released: 0 };
    await Promise.all([f.api.settle(scope, entry), f.api.settle(scope, entry)]);
    f.reopen();
    await f.api.settle(scope, entry);
    assert.equal(f.charges(), 1);
    assert.equal(f.events().filter(event => event.action === 'usage.settled').length, 1);
    await assert.rejects(f.api.settle(scope, { ...entry, released: 1 }), { code: 'INVALID_SETTLEMENT' });
  });
  for (const outcome of ['resumed', 'cancelled']) {
    await use('L4G ' + outcome + '：旧尝试不可查时同键重试仍返回原回执', async f => {
      const q = await f.register();
      const initial = await f.answer(q);
      if (outcome === 'resumed') {
        await f.api.pause(q.questionId);
        assert.deepEqual(await f.api.resume(q.questionId), { status: outcome });
      } else {
        assert.deepEqual(await f.api.cancel(q.questionId, owner), { status: outcome });
      }
      f.hideOldAttempt();
      f.reopen();
      const retry = await f.answer(q);
      assert.equal(retry.eventId, initial.eventId);
      assert.equal(retry.repeated, true);
      await assert.rejects(f.answer(q, leader, { requestId: 'other', answer: '另一答案' }),
        { code: 'ALREADY_ANSWERED', message: '已回答' });
      await assert.rejects(f.answer(q, leader, { answer: '同键异文' }), { code: 'REQUEST_CONFLICT' });
      await assert.rejects(f.answer(q, { ...leader, id: 'other' }), { code: 'NOT_ANSWERER' });
      assert.equal(f.events().filter(event => event.action === 'member.answered').length, 1);
    });
  }
  await use('L4G 负责人预留前对落盘的问题重新扫描', async f => {
    const marker = 'synthetic-later-classified-marker';
    const q = await f.register({ payload: { ...payload, question: marker } });
    assert.equal(q.answererId, leader.id);
    f.reopen([marker]);
    await assert.rejects(f.api.prepareLeaderCall(q.questionId, leader), { code: 'SENSITIVE_INPUT' });
    assert.equal(f.leaderCalls(), 0);
  });
  await use('L4G 暂停事件沿用阻塞作用域，落盘后才放锁', async f => {
    const q = await f.register();
    f.checkRelease(() => {
      const paused = f.events().find(event => event.action === 'run.paused');
      assert.equal(paused?.causationId, q.eventId);
      assert.deepEqual(paused.scope, scope);
      assert.equal(f.locked(), true);
    });
    await f.api.pause(q.questionId);
    assert.equal(f.locked(), false);
  });
  await use('L4G to 命中凭证也只给老板，提示文本不落盘', async f => {
    const q = await f.register({ payload: { ...payload, to: secret } });
    assert.equal(q.answererId, owner.id);
    assert.equal(f.api.forAnswerer(q.questionId, leader), null);
    assert.equal(JSON.stringify(f.events()).includes(secret), false);
  });
  await use('L4G UTF-8 字节边界与非字符串字段', async f => {
    const atLimit = {
      reason: '汉'.repeat(682) + 'ab',
      question: '汉'.repeat(2730) + 'ab',
      to: '汉'.repeat(42) + 'ab',
    };
    for (const [field, value] of Object.entries(atLimit)) {
      for (const invalid of [value + 'a', 123]) {
        await assert.rejects(f.register({ payload: { ...atLimit, [field]: invalid } }),
          { code: 'INVALID_QUESTION' });
      }
    }
    const q = await f.register({ payload: atLimit });
    assert.equal(f.api.forAnswerer(q.questionId, leader).question, atLimit.question);
    assert.equal(f.api.forAnswerer(q.questionId, leader).reason, atLimit.reason);
  });
  await use('L4G 未答问题在截止时关闭，重启保持超时', async f => {
    const q = await f.register();
    const cutoff = Date.parse(q.deadline);
    f.setTime(cutoff - 1);
    assert.deepEqual(await f.api.expire(q.questionId), { status: 'waiting' });
    assert.equal(f.locked(), true);
    f.setTime(cutoff);
    assert.deepEqual(await f.api.expire(q.questionId), { status: 'timeout' });
    f.reopen();
    assert.deepEqual(await f.api.expire(q.questionId), { status: 'timeout' });
    assert.equal(f.locked(), false);
    const closed = f.events().filter(event => event.action === 'question.closed');
    assert.equal(closed.length, 1);
    assert.equal(closed[0].host.reason, 'timeout');
    assert.equal(closed[0].causationId, q.eventId);
    await assert.rejects(f.answer(q), { code: 'QUESTION_CLOSED' });
  });
  await use('L4G 结算事件作用域为 run，跨尝试重试仍命中原回执', async f => {
    const entry = { reservationId: 'reservation', callId: 'run-call', amount: 1, unit: 'credits', quality: 'reported', released: 0 };
    const initial = await f.api.settle(scope, entry);
    const { spaceId, bindingEpoch, runId } = scope;
    assert.deepEqual(f.events().find(event => event.action === 'usage.settled').scope,
      { spaceId, bindingEpoch, runId, round: null, taskId: null, attempt: null });
    f.reopen();
    assert.deepEqual(await f.api.settle({ ...scope, attempt: 2 }, entry), { eventId: initial.eventId, repeated: true });
    assert.equal(f.charges(), 1);
  });
  await use('L4G 同 callId 异内容或跨 run 拒绝重复结算', async f => {
    const entry = { reservationId: 'reservation', callId: 'conflict', amount: 1, unit: 'credits', quality: 'reported', released: 0 };
    await f.api.settle(scope, entry);
    await assert.rejects(f.api.settle(scope, { ...entry, amount: 2 }), { code: 'SETTLEMENT_CONFLICT' });
    await assert.rejects(f.api.settle({ ...scope, runId: 'other' }, entry), { code: 'SETTLEMENT_CONFLICT' });
    assert.equal(f.charges(), 1);
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runMemberQuestionTests(async (name, fn) => {
    try { await fn(); passed++; } catch (error) { failed++; console.error(name, error.code || error); }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
}

module.exports = { runMemberQuestionTests };
