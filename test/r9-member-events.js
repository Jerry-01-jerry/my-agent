const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const spaceId = 'spc-r9p1';
const scope = { spaceId, bindingEpoch: 1, runId: null, round: null, taskId: null, attempt: null };
const owner = { id: 'owner-1', role: 'owner' };
const writer = { id: 'writer-1', role: 'writer' };
const logRef = { sourceId: 'runtime-1', record: 1 };

function request(changes = {}) {
  return {
    schemaVersion: 1, requestId: 'request-1', scope, to: null, action: 'mode.changed',
    causationId: null, result: { mode: 'auto', expectedModeRevision: 1 }, ...changes,
  };
}

function openFixture(openMemberEventStore, fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r9-p1-'));
  const directory = path.join(dataDir, 'spaces', spaceId);
  const log = path.join(directory, 'events.jsonl');
  const options = {
    dataDir, spaceId, now: () => Date.parse('2026-11-26T00:00:00.000Z'),
    authorize: ({ scope: current }) => current.bindingEpoch === 1,
    secrets: ['example-local-credential'],
  };
  let store;
  const open = (overrides) => {
    store?.close();
    store = openMemberEventStore({ ...options, ...overrides });
    return store;
  };
  try { fn({ open, log, directory, options }); } finally {
    store?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function append(store, value = request(), who = owner, deriveHost = () => ({ modeRevision: 2, logRef })) {
  return store.append(JSON.stringify(value), who, deriveHost);
}

function lines(log) {
  return fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(JSON.parse);
}

async function runMemberEventTests(test) {
  const title = 'R9-P1';
  const use = (fn) => () => openFixture(require('../project/member-events').openMemberEventStore, fn);

  await test(title + ' 封闭动作与角色表，逐项匹配架构文档', () => {
    const { actionRoles } = require('../project/member-events');
    const doc = fs.readFileSync(path.join(__dirname, '../docs/round9-phase2-arch.md'), 'utf8');
    const table = doc.slice(doc.indexOf('### 4.1'), doc.indexOf('### 4.2'));
    const expected = Object.fromEntries(
      [...table.matchAll(/^\| `([^\s`]+)` \| ([^|]+) \|/gm)].map(([, action, roles]) =>
        [action, roles.match(/owner|leader|writer|reviewer|host|tester/g)]),
    );
    assert.equal(Object.keys(expected).length, 41);
    assert.deepEqual(actionRoles, expected);
  });

  await test(title + ' 外部角色、字段、来源和授权校验', use(({ open }) => {
    const store = open();
    const invalid = [
      [request({ action: 'toString' }), owner, 'UPGRADE_REQUIRED'],
      [request({ schemaVersion: 2 }), owner, 'UPGRADE_REQUIRED'],
      [request(), writer, 'INVALID_ROLE'],
      [request(), { id: 'x', role: 'chat' }, 'INVALID_ROLE'],
      [request({ host: {} }), owner, 'INVALID_EVENT'],
      [request({ who: owner }), owner, 'INVALID_EVENT'],
      [request({ result: { mode: 'busy', expectedModeRevision: 1 } }), owner, 'INVALID_EVENT'],
      [request({ result: { mode: 'auto' } }), owner, 'INVALID_EVENT'],
      [request({ scope: { ...scope, bindingEpoch: 2 } }), owner, 'OUT_OF_SCOPE'],
      [request({ scope: { ...scope, spaceId: 'spc-other' } }), owner, 'OUT_OF_SCOPE'],
    ];
    for (const [input, who, code] of invalid) {
      assert.throws(() => append(store, input, who, () => assert.fail('无权请求进入宿主转换')), { code });
    }
    assert.equal(store.read().events.length, 0);
    assert.throws(() => append(store, request(), owner, () => ({ modeRevision: 2, logRef: null })), {
      code: 'INVALID_EVENT',
    });
    assert.throws(() => append(store, request(), owner, () => ({ modeRevision: 2, logRef, seq: 10 })), {
      code: 'INVALID_EVENT',
    });
    assert.deepEqual(append(store).event.who, owner);
  }));

  const runtimeScope = { ...scope, runId: 'run-1' };
  const roundScope = { ...runtimeScope, round: 0 };
  const taskScope = { ...roundScope, taskId: 'task-1' };
  const attemptScope = { ...taskScope, attempt: 0 };
  const ref = { kind: 'tree', sha256: 'a'.repeat(64) };
  const deadline = '2026-11-26T02:00:00.000Z';

  for (const [action, validScope, missing, host] of [
    ['run.started', runtimeScope, 'runId', { approvalRef: ref, limits: {}, deadline }],
    ['round.started', roundScope, 'round', { snapshotRef: ref, writerId: writer.id }],
    ['task.assigned', taskScope, 'taskId', {
      goal: '目标', acceptanceIds: [], approvalRef: ref, source: 'owner', memberId: writer.id, mode: 'auto',
    }],
    ['review.assigned', attemptScope, 'attempt', {
      treeRef: ref, reviewerId: 'reviewer-1', writerFamily: 'writer-family', reviewerFamily: 'reviewer-family',
    }],
  ]) {
    await test(title + ' ' + action + ' 要求 scope.' + missing, use(({ open }) => {
      const store = open();
      const input = { action, scope: validScope, to: null, causationId: null, host };
      assert.throws(() => store.appendInternal({ ...input, scope: { ...validScope, [missing]: null } }), {
        code: 'INVALID_EVENT',
      });
      assert.deepEqual(store.appendInternal(input).event.scope, validScope);
      assert.equal(open().read().events.length, 1);
    }));
  }

  await test(title + ' 外部写手阻塞需要完整的尝试定位', use(({ open }) => {
    const store = open();
    const input = request({ action: 'member.blocked', scope: attemptScope, to: owner.id,
      result: { reason: '澄清', question: '怎么做？' } });
    const deriveHost = () => ({ questionId: 'q-1', questionRevision: 1, deadline, logRef });
    assert.throws(() => append(store, { ...input, scope: { ...attemptScope, taskId: null } }, writer, deriveHost), {
      code: 'INVALID_EVENT',
    });
    assert.deepEqual(append(store, input, writer, deriveHost).event.scope, attemptScope);
  }));

  await test(title + ' 无调用 ID 的结算只接受 unknown', use(({ open }) => {
    const store = open();
    const host = { reservationId: 'reserve-1', callId: null, amount: 0, unit: 'CNY', quality: 'unknown', released: 1 };
    const input = { action: 'usage.settled', scope: runtimeScope, to: null, causationId: null, host };
    for (const quality of ['reported', 'estimated']) {
      assert.throws(() => store.appendInternal({ ...input, host: { ...host, quality } }), { code: 'INVALID_EVENT' });
    }
    assert.equal(store.appendInternal(input).event.host.callId, null);
    assert.equal(store.appendInternal({ ...input, host: { ...host, callId: 'call-1', quality: 'reported' } })
      .event.host.quality, 'reported');
  }));

  await test(title + ' 用量结算只接受冻结的五种单位', use(({ open }) => {
    const store = open();
    const settle = unit => store.appendInternal({ action: 'usage.settled', scope: runtimeScope, to: null, causationId: null,
      host: { reservationId: 'reserve-1', callId: 'call-1', amount: 1, unit, quality: 'reported', released: 0 },
    });
    for (const unit of ['EUR', 'usd']) assert.throws(() => settle(unit), { code: 'INVALID_EVENT' });
    for (const unit of ['CNY', 'USD', 'credits', 'calls', 'percent']) assert.equal(settle(unit).event.host.unit, unit);
  }));

  await test(title + ' ID 拒绝控制字符和 Unicode 行分隔符', use(({ open }) => {
    const store = open();
    for (const character of ['\0', '\t', '\n', '\x1f', '\x7f', '\x85', '\u2028', '\u2029']) {
      const id = 'id' + character + '1';
      assert.throws(() => append(store, request({ requestId: id })), { code: 'INVALID_EVENT' });
      assert.throws(() => append(store, request(), { ...owner, id }), { code: 'INVALID_ROLE' });
    }
    assert.equal(append(store, request({ requestId: '请求-1' })).event.requestId, '请求-1');
  }));

  await test(title + ' 发送方文本每字段上限为 64 KiB UTF-8', use(({ open }) => {
    const store = open();
    const text = '测'.repeat(21845) + 'x';
    const chat = text => request({ action: 'chat.posted',
      result: { threadId: 'thread-1', threadRevision: 1, memberId: writer.id, text } });
    assert.throws(() => append(store, chat(text + 'x'), owner, () => ({ logRef })), { code: 'INVALID_EVENT' });
    assert.equal(append(store, chat(text), owner, () => ({ logRef })).event.result.text, text);
  }));

  await test(title + ' 宿主文本每字段上限为 64 KiB UTF-8', use(({ open }) => {
    const store = open();
    const text = 'a'.repeat(64 * 1024);
    const finish = (reason, summary) => store.appendInternal({
      action: 'run.finished', scope: runtimeScope, to: null, causationId: null, host: { outcome: 'ok', reason, summary },
    });
    assert.throws(() => finish(text, text + 'a'), { code: 'INVALID_EVENT' });
    assert.equal(finish(text, text).event.host.summary, text);
    assert.equal(open().read().issue, null);
  }));

  await test(title + ' JCS 保留码点和数组顺序，按 UTF-16 排键，使用 ECMAScript 数字序列化', () => {
    const { canonicalize, parseIJson } = require('../project/member-events');
    assert.equal(canonicalize(parseIJson('{"\\ufffd":2,"😀":[1.0,-0,1e-7,0.000001],"text":"e\\u0301"}')),
      '{"text":"é","😀":[1,0,1e-7,0.000001],"�":2}');
    assert.equal(canonicalize(parseIJson('{"b":{"2":2,"10":1},"a":"你好"}')),
      '{"a":"你好","b":{"10":1,"2":2}}');
  });

  await test(title + ' I-JSON 拒绝重复键、非法 Unicode、非有限数、非安全整数和非法 UTF-8', () => {
    const { parseIJson } = require('../project/member-events');
    for (const raw of [
      '{"x":1,"\\u0078":2}', '{"x":[{"a":1,"a":2}]}', '"\\ud800"', '{"\\udc00":0}',
      '"\\ufdd0"', '"\\udbff\\udfff"', '[1e400]', '[9007199254740992]', 'NaN', Buffer.from([0x22, 0xff, 0x22]),
    ]) assert.throws(() => parseIJson(raw), { code: 'INVALID_JSON' });
    assert.equal(parseIJson('{"__proto__":{"x":1}}').__proto__.x, 1);
    assert.equal({}.x, undefined);
  });

  await test(title + ' 对象换序和等值数重试，异文、换收件人和数组换序冲突', use(({ open }) => {
    const store = open();
    const first = append(store);
    const raw = JSON.stringify(request({ result: { expectedModeRevision: 1, mode: 'auto' } }))
      .replace('"expectedModeRevision":1', '"expectedModeRevision":1.0');
    const retry = store.append(raw, owner, () => assert.fail('重试执行了转换'));
    assert.equal(retry.eventId, first.eventId);
    assert.equal(retry.repeated, true);
    for (const changed of [request({ to: 'member-2' }), request({ result: { mode: 'group', expectedModeRevision: 1 } })]) {
      assert.throws(() => append(store, changed), { code: 'REQUEST_CONFLICT' });
    }
    const draft = request({
      requestId: 'draft-1', scope: { ...scope, taskId: 'task-1' }, action: 'draft.proposed',
      result: { memberId: 'writer-1', goal: '测试', acceptanceIds: ['a', 'b'], expectedModeRevision: 1 },
    });
    append(store, draft, owner, () => ({ draftId: 'draft-1', revision: 1, source: 'owner', modeRevision: 1, logRef }));
    assert.throws(() => append(store, { ...draft, result: { ...draft.result, acceptanceIds: ['b', 'a'] } }), {
      code: 'REQUEST_CONFLICT',
    });
  }));

  await test(title + ' 认证主体参与幂等且重试时再次核对授权', use(({ open }) => {
    let allowed = true;
    const store = open({ authorize: () => allowed });
    const first = append(store);
    const second = append(store, request(), { ...owner, id: 'owner-2' });
    assert.notEqual(first.eventId, second.eventId);
    allowed = false;
    assert.throws(() => append(store), { code: 'OUT_OF_SCOPE' });
  }));

  await test(title + ' 假时钟、宿主期限变化与重启后原回执', use(({ open, log, directory }) => {
    const task = { ...scope, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1 };
    const value = request({ scope: task, to: owner.id, action: 'member.blocked', result: { reason: '说明', question: '如何做？' } });
    const deadline = '2026-11-26T02:00:00.000Z';
    const first = append(open(), value, writer, () => ({ questionId: 'question-1', questionRevision: 1, deadline, logRef }));
    const after = open({ now: () => Date.parse('2026-11-26T04:00:00.000Z') });
    const retry = append(after, value, writer, () => assert.fail('重新推导了宿主期限'));
    assert.equal(retry.eventId, first.eventId);
    assert.equal(retry.event.host.deadline, deadline);
    assert.equal(retry.event.host.recordedAt, '2026-11-26T00:00:00.000Z');
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
    const receipts = path.join(directory, 'event-receipts');
    assert.equal(fs.statSync(receipts).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(receipts, first.eventId + '.json')).mode & 0o777, 0o600);
    assert.deepEqual(lines(log), [first.event]);
    assert.equal(Object.hasOwn(first.event.host, 'digest'), false);
  }));

  await test(title + ' 子进程无应答退出后，同键重试返回已落盘的原事件', use(({ open, log, options }) => {
    const script = `
      const { openMemberEventStore } = require(process.argv[1]);
      const store = openMemberEventStore({ dataDir: process.argv[2], spaceId: process.argv[3], authorize: () => true });
      store.append(process.argv[4], JSON.parse(process.argv[5]), () => JSON.parse(process.argv[6]));
      process.exit(23);
    `;
    const child = spawnSync(process.execPath, ['-e', script, require.resolve('../project/member-events'),
      options.dataDir, spaceId, JSON.stringify(request()), JSON.stringify(owner), JSON.stringify({ modeRevision: 2, logRef })]);
    assert.equal(child.status, 23, child.stderr.toString());
    const [persisted] = lines(log);
    assert.equal(append(open()).eventId, persisted.host.eventId);
    assert.equal(lines(log).length, 1);
  }));

  await test(title + ' 无对应持久事件的预写回执不消费请求', use(({ open, log }) => {
    const first = append(open());
    fs.truncateSync(log, 0);
    const next = append(open());
    assert.notEqual(next.eventId, first.eventId);
    assert.equal(next.event.host.seq, 1);
    assert.equal(next.repeated, false);
  }));

  await test(title + ' 宿主和测试器的空日志指针、内部请求 ID 与空 result', use(({ open }) => {
    const store = open();
    const base = { scope, to: null, causationId: null };
    const ref = { kind: 'tree', sha256: 'a'.repeat(64) };
    const host = store.appendInternal({ ...base, action: 'effect.intended',
      host: { effectId: 'effect-1', kind: 'prompt', subjectRef: ref } }).event;
    const tester = store.appendInternal({ ...base, scope: attemptScope, action: 'test.finished',
      who: { id: 'local-tester', role: 'tester' }, host: { treeRef: ref, exitCode: null, termination: 'signal' } }).event;
    for (const event of [host, tester]) {
      assert.deepEqual(event.result, {});
      assert.equal(event.host.logRef, null);
      assert.equal(event.requestId, 'host-' + event.host.eventId);
    }
    assert.equal(open().read().events.length, 2);
  }));

  await test(title + ' 尾部半写保留原字节，修复标记顺序正确，重开不重复修复', use(({ open, log }) => {
    const first = append(open()).event;
    const torn = Buffer.from([0x7b, 0x22, 0xe4, 0xb8]);
    fs.appendFileSync(log, torn);
    const repaired = open().read();
    assert.equal(repaired.issue, null);
    assert.deepEqual(fs.readFileSync(log + '.torn-2'), torn);
    assert.deepEqual(repaired.events.map(e => e.host.seq), [1, 2]);
    assert.deepEqual(repaired.events[0], first);
    assert.equal(repaired.events[1].action, 'log.repaired');
    assert.equal(repaired.events[1].host.lastGoodSeq, 1);
    assert.deepEqual(open().read(), repaired);
    assert.equal(append(open()).eventId, first.host.eventId);
  }));

  await test(title + ' 首行半写和已截断未写修复标记都能恢复', use(({ open, log }) => {
    open();
    fs.appendFileSync(log, '{"half":');
    assert.equal(open().read().events[0].host.lastGoodSeq, 0);
    assert.equal(fs.readFileSync(log + '.torn-1', 'utf8'), '{"half":');
    fs.truncateSync(log, 0);
    assert.equal(open().read().events[0].action, 'log.repaired');
    assert.equal(open().read().events.length, 1);
  }));

  await test(title + ' 真实中段损坏、完整坏末行与序号缺口都保留原盘并冻结', use(({ open, log }) => {
    const store = open();
    append(store);
    append(store, request({ requestId: 'request-2' }));
    const [one, two] = lines(log);
    for (const suffix of ['{bad}\n' + JSON.stringify(two) + '\n', '{bad}\n',
      JSON.stringify({ ...two, host: { ...two.host, seq: 3 } }) + '\n',
      JSON.stringify({ ...two, host: { ...two.host, eventId: one.host.eventId } }) + '\n']) {
      const bytes = JSON.stringify(one) + '\n' + suffix;
      fs.writeFileSync(log, bytes);
      const reopened = open();
      assert.equal(reopened.read().issue.code, 'LOG_CORRUPT');
      assert.deepEqual(reopened.read().events, [one]);
      assert.throws(() => append(reopened), { code: 'LOG_CORRUPT' });
      assert.equal(fs.readFileSync(log, 'utf8'), bytes);
    }
  }));

  await test(title + ' 未知版本或动作保留原行并提示升级', use(({ open, log }) => {
    const store = open();
    append(store);
    append(store, request({ requestId: 'request-2' }));
    const [one, two] = lines(log);
    for (const entry of [{ ...two, schemaVersion: 2 }, { ...two, action: 'future.action' }]) {
      const bytes = [one, entry].map(JSON.stringify).join('\n') + '\n';
      fs.writeFileSync(log, bytes);
      const reopened = open();
      assert.equal(reopened.read().issue.code, 'UPGRADE_REQUIRED');
      assert.deepEqual(reopened.read().events, [one]);
      assert.throws(() => append(reopened), { code: 'UPGRADE_REQUIRED' });
      assert.equal(fs.readFileSync(log, 'utf8'), bytes);
    }
  }));

  await test(title + ' 问答和气泡引用同范围内的先行事实', use(({ open }) => {
    const store = open();
    const task = { ...scope, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1 };
    const question = append(store, request({ scope: task, to: owner.id, action: 'member.blocked',
      result: { reason: '澄清', question: '问题？' } }), writer, () => ({
      questionId: 'q-1', questionRevision: 1, deadline: '2026-11-26T02:00:00.000Z', logRef,
    }));
    const answer = request({ requestId: 'answer-1', scope: task, to: writer.id, action: 'member.answered',
      causationId: question.eventId, result: { questionId: 'q-1', questionRevision: 1, answer: '答复\n ' } });
    assert.throws(() => append(store, { ...answer, scope: { ...task, taskId: 'task-2' } }, owner, () => ({ logRef })), {
      code: 'INVALID_CAUSATION',
    });
    const committed = append(store, answer, owner, () => ({ logRef }));
    assert.equal(committed.event.result.answer, '答复\n ');
    assert.throws(() => store.appendInternal({ scope: task, to: null, action: 'bubble.rendered', causationId: committed.eventId,
      host: { bubbleId: 'bubble-1', factEventId: question.eventId, threadId: 'thread-1', speakerId: owner.id,
        recipientId: writer.id, text: '答复', style: 'answer' } }), { code: 'INVALID_CAUSATION' });
  }));

  await test(title + ' 凭证字面量和令牌特征在写入前拒收', use(({ open, log }) => {
    const store = open();
    for (const token of ['example-local-credential', 'sk-r9P1TestOnly0000000000']) {
      const value = request({ action: 'chat.posted',
        result: { threadId: 'thread-1', threadRevision: 1, memberId: 'writer-1', text: token } });
      assert.throws(() => append(store, value, owner, () => assert.fail('凭证进入转换')), { code: 'SENSITIVE_INPUT' });
    }
    assert.equal(fs.statSync(log).size, 0);
  }));

  await test(title + ' 同项目只打开一个写者，发布的对象不能改写存储状态', use(({ open, options }) => {
    const store = open();
    assert.throws(() => require('../project/member-events').openMemberEventStore(options), { code: 'WRITER_ACTIVE' });
    const { event } = append(store);
    event.scope.bindingEpoch = 999;
    assert.equal(store.read().events[0].scope.bindingEpoch, 1);
  }));
}

module.exports = { runMemberEventTests };

if (require.main === module) {
  let failed = 0;
  runMemberEventTests(async (name, fn) => {
    try { await fn(); console.log('ok ' + name); } catch (err) {
      failed += 1;
      console.error('FAIL ' + name + '\n' + err.message);
    }
  }).then(() => { process.exitCode = failed ? 1 : 0; });
}
