const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { diffTrees } = require('../project/candidate-gate');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

const owner = { id: 'project-owner', role: 'owner' };
const leader = { id: 'project-leader', role: 'leader' };
const proposal = { memberId: 'qoder', goal: '更新示例', selectionReason: '固定写手',
  acceptance: [{ id: 'A1', text: '更新已验证' }], modeRevision: 0 };

async function fixture(fn, { fromLeader = false, stopFails = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l7h-')));
  const dir = name => {
    const target = path.join(root, name);
    fs.mkdirSync(target, { mode: 0o700 });
    return target;
  };
  const project = dir('project');
  const realHome = dir('home');
  const appDataRoot = dir('app');
  const stagingRoot = dir('app/staging');
  const copiesRoot = dir('app/copies');
  const memberDataDir = path.join(root, 'r9-members');
  fs.writeFileSync(path.join(project, 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{"scripts":{"test":"node index.js"}}');
  let time = Date.now();
  let seq = 0;
  let questionReady;
  const firstQuestion = new Promise(resolve => { questionReady = resolve; });
  const attempts = [];
  const managers = [];
  const getProvider = () => ({ projectChat: async () => ({ ok: true, actualVendor: 'deepseek',
    message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], summary: '通过',
      evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: '已更新' }] }) } }) });

  function makeManager(spaceId, ask = true, output = 2) {
    const groupChat = createGroupChat({ spaceId, getProvider, availabilityOf: async () => true });
    const pm = createProjectManager({ spaceId, groupChat, getProvider, memberDataDir, experimentalQoderSandbox: true,
      memberQuestionOptions: ask ? { fakeMember: true, now: () => time, ownerTimeoutMs: 60_000 } : undefined,
      getSpaceMembers: () => ['deepseek'], projectAvailabilityOf: async id => ({ available: id === 'deepseek' }),
      lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      qoderSandboxWriter: {
        getSandboxConfirmStatus: async () => ({ cliAvailable: true }),
        async runSandboxedWriteAndFreeze({ memberQuestion, signal, instruction, mcpServers }) {
          assert.deepEqual(mcpServers, []);
          if (ask && memberQuestion?.scope.attempt === 1) {
            const q = await memberQuestion.register('question-one', { reason: '确认范围', question: '继续吗？', to: 'owner' });
            questionReady({ ...q, scope: memberQuestion.scope });
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            if (stopFails || signal.reason?.code !== 'MEMBER_QUESTION_PAUSE') return { ok: false, error: 'CANCELLED' };
          }
          attempts.push({ spaceId, attempt: memberQuestion?.scope.attempt, instruction });
          const id = ++seq;
          const baselineDir = dir('baseline-' + id);
          const sourceDir = dir('app/copies/copy-' + id);
          for (const name of ['index.js', 'package.json']) {
            fs.copyFileSync(path.join(project, name), path.join(baselineDir, name));
            fs.copyFileSync(path.join(project, name), path.join(sourceDir, name));
          }
          fs.writeFileSync(path.join(sourceDir, 'index.js'), `module.exports = ${output};\n`);
          const frozen = freezeCandidateToStaging({ runId: 'fixture-' + id, sourceDir, stagingRoot, realHome, appDataRoot, copiesRoot });
          const diff = diffTrees(baselineDir, frozen.stagingDir);
          return { ok: true, quiesced: true, baselineDir, frozen, writerOutput: { actualVendor: 'alibaba' },
            async evaluateGate() {
              return { status: 'pass', releaseAllowed: true, diff, test: { ran: true, passed: true, exitCode: 0, isolated: true } };
            },
            cleanup: () => cleanupReadOnlyStagingDir(frozen.stagingDir),
          };
        },
      },
    });
    assert.equal(pm.bindFolder(project).ok, true);
    managers.push(pm);
    return pm;
  }

  async function dispatch(pm, actor = owner) {
    const proposed = await pm.proposeMemberTask(proposal, actor);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    return pm.confirmMemberTask(proposed.card);
  }

  const spaceId = 'spc-l7h-main';
  const pm = makeManager(spaceId);
  try {
    const run = await dispatch(pm, fromLeader ? leader : owner);
    assert.equal(run.ok, true, JSON.stringify(run));
    const q = await Promise.race([firstQuestion, run.done.then(() => assert.fail('真实执行链未登记假成员问题'))]);
    const facts = () => fs.readFileSync(path.join(memberDataDir, 'spaces', spaceId, 'events.jsonl'), 'utf8')
      .trim().split('\n').map(JSON.parse);
    const readProject = () => fs.readFileSync(path.join(project, 'index.js'), 'utf8');
    const answer = (actor = owner) => pm.answerMemberQuestion({ ...q, actor, requestId: 'answer-one', answer: '按原验收项继续' });
    await fn({ pm, run, q, spaceId, makeManager, dispatch, attempts, facts, answer, readProject,
      time: value => { time = value; } });
  } finally {
    for (const manager of managers) {
      manager.stop();
      await manager.whenIdle();
      manager.closeMemberStores();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runMemberHostTests(test) {
  await test('R9-L7H 冻结放锁后另一任务真实发布，原答案恢复须重派', () =>
    fixture(async ({ pm, run, q, makeManager, dispatch, attempts, facts, answer, readProject }) => {
      const other = makeManager('spc-l7h-other', false, 3);
      assert.equal((await dispatch(other)).error, 'PROJECT_LOCKED');
      assert.deepEqual(await pm.pauseMemberQuestion(q.questionId), { status: 'paused' });
      assert.equal(pm.getState().activeRun.status, 'waiting_answer');
      const change = await dispatch(other);
      assert.equal(change.ok, true, JSON.stringify(change));
      await change.done;
      assert.equal(readProject(), 'module.exports = 3;\n');
      await answer();
      assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'reassign' });
      await run.done;
      assert.ok(attempts.every(item => item.attempt !== 2));
      assert.equal(facts().some(event => event.action === 'run.resumed'), false);
      assert.equal(readProject(), 'module.exports = 3;\n');
    }));

  await test('R9-L7H 答复后原卡新 attempt，冻结 diff 与问答标为数据，重试只启动一次', () =>
    fixture(async ({ pm, run, q, facts, attempts, answer, readProject }) => {
      await answer();
      assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'stopping' });
      await pm.pauseMemberQuestion(q.questionId);
      assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'resumed' });
      assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'resumed' });
      await run.done;
      assert.equal(pm.getState().lastRun.status, 'completed');
      const next = attempts.filter(item => item.attempt === 2);
      assert.equal(next.length, 1);
      assert.match(next[0].instruction, /未经核实.*原验收项/s);
      assert.match(next[0].instruction, /module.exports = 2/);
      assert.equal(readProject(), 'module.exports = 2;\n');
      assert.equal(facts().filter(event => event.action === 'run.resumed').length, 1);
      assert.equal(facts().find(event => event.action === 'task.delivered').scope.attempt, 2);
    }));

  await test('R9-L7H 到期拒答且恢复请求关闭原任务，候选零发布', () =>
    fixture(async ({ pm, run, q, answer, readProject, time, facts }) => {
      await pm.pauseMemberQuestion(q.questionId);
      time(Date.parse(q.deadline));
      await assert.rejects(answer(), { code: 'QUESTION_EXPIRED' });
      assert.deepEqual(await pm.expireMemberQuestion(q.questionId), { status: 'timeout' });
      await run.done;
      assert.equal(readProject(), 'module.exports = 1;\n');
      assert.equal(facts().find(event => event.action === 'question.closed').host.reason, 'timeout');
    }));

  await test('R9-L7H 负责人 Call ID 落盘只授权一次，关闭和新建宿主后仍识别', () =>
    fixture(async ({ pm, run, q, spaceId, makeManager, facts }) => {
      await pm.pauseMemberQuestion(q.questionId);
      const call = await pm.prepareLeaderCall(q.questionId, leader);
      assert.match(call.message, /未经核实/);
      const entry = { reservationId: 'reserve-' + run.runId, callId: call.callId,
        amount: null, unit: 'calls', quality: 'unknown', released: 0 };
      const result = await pm.settleMemberQuestion(q.scope, entry);
      assert.equal((await pm.settleMemberQuestion(q.scope, entry)).eventId, result.eventId);
      await assert.rejects(pm.settleMemberQuestion(q.scope, { ...entry, quality: 'reported', amount: 1 }), { code: 'SETTLEMENT_CONFLICT' });
      pm.closeMemberStores();
      const restarted = makeManager(spaceId);
      assert.equal(await restarted.prepareLeaderCall(q.questionId, leader), null);
      assert.equal(facts().filter(event => event.action === 'effect.intended' && event.host.effectId === call.callId).length, 1);
      assert.equal(facts().filter(event => event.action === 'usage.settled').length, 1);
      restarted.closeMemberStores();
      assert.equal(await pm.prepareLeaderCall(q.questionId, leader), null);
      await pm.cancelMemberQuestion(q.questionId, owner);
      await run.done;
    }, { fromLeader: true }));

  await test('R9-L7H 恢复已提交但审计追加失败，重开事件库只补事件', () =>
    fixture(async ({ pm, run, q, facts, attempts, answer }) => {
      await pm.pauseMemberQuestion(q.questionId);
      await answer();
      const writeFileSync = fs.writeFileSync;
      let injected = false;
      fs.writeFileSync = function (file, data, ...args) {
        if (!injected && typeof file === 'number' && typeof data === 'string' && data.includes('"action":"run.resumed"')) {
          injected = true;
          throw Error('合成审计追加失败');
        }
        return writeFileSync.call(this, file, data, ...args);
      };
      try {
        await assert.rejects(pm.resumeMemberQuestion(q.questionId), /合成审计追加失败/);
      } finally {
        fs.writeFileSync = writeFileSync;
      }
      assert.equal(injected, true);
      pm.closeMemberStores();
      assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'resumed' });
      await run.done;
      assert.equal(attempts.filter(item => item.attempt === 2).length, 1);
      assert.equal(facts().filter(event => event.action === 'run.resumed').length, 1);
    }));

  await test('R9-L7H 未确认回收和冻结时继续持锁，取消后不重启、不发布', () =>
    fixture(async ({ pm, run, q, makeManager, dispatch, facts, readProject }) => {
      await assert.rejects(pm.pauseMemberQuestion(q.questionId), { code: 'PAUSE_UNVERIFIED' });
      assert.equal((await dispatch(makeManager('spc-l7h-other', false))).error, 'PROJECT_LOCKED');
      assert.deepEqual(await pm.cancelMemberQuestion(q.questionId, owner), { status: 'cancelled' });
      await run.done;
      assert.equal(readProject(), 'module.exports = 1;\n');
      assert.equal(facts().some(event => ['run.paused', 'run.resumed', 'publish.finished'].includes(event.action)), false);
    }, { stopFails: true }));
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runMemberHostTests(async (name, fn) => {
    try { await fn(); passed++; } catch (error) { failed++; console.error(name, error); }
  }).then(() => { console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; });
}

module.exports = { runMemberHostTests };
