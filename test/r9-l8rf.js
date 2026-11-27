'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createProjectManager } = require('../project/run');
const { CREDENTIAL_SIGNATURES } = require('../project/candidate-gate');

// Load the existing offline fixture without changing its public test entry.
const uiTest = require.resolve('./r9-member-ui');
const loadFixture = vm.runInThisContext(
  '(function(require, module, __dirname) {\n' + fs.readFileSync(uiTest, 'utf8')
  + '\nreturn { createBridgeHarness, loadMainBridgeHelpers };\n})',
  { filename: uiTest },
);
const { createBridgeHarness, loadMainBridgeHelpers } = loadFixture(createRequire(uiTest), { exports: {} }, __dirname);
const owner = { id: 'project-owner', role: 'owner' };
const leader = { id: 'project-leader', role: 'leader' };
const proposal = { memberId: 'qoder', goal: '更新示例', acceptance: [{ id: 'A1', text: '更新已验证' }],
  selectionReason: '固定写手', modeRevision: 0 };

async function fixture(fn, options) {
  const h = await createBridgeHarness(options);
  const spaceId = h.spA.spaceId;
  const rt = h.spacesManager.getRuntime(spaceId);
  const pm = rt.leader.projectManager;
  const main = h.env.getMainWindow();
  const leaderWin = h.env.getLeaderWindow();
  const scope = (role = 'main') => h.scopeFor(role, spaceId);
  const invoke = (action, args = {}) => h.env.invoke('projectMember:' + action, main, { scope: scope(), ...args });
  const facts = () => fs.readFileSync(path.join(h.root, 'userdata', 'r9-members', 'spaces', spaceId, 'events.jsonl'), 'utf8')
    .trim().split('\n').map(JSON.parse);
  const propose = (args = {}) => invoke('propose', { ...proposal, requestId: 'propose-' + crypto.randomUUID(), ...args });
  const approval = card => ({ planId: card.planId, revision: card.revision, expectedModeRevision: card.modeRevision,
    requestId: 'confirm-' + crypto.randomUUID() });
  async function runCard(options) {
    const proposed = await propose(options);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    const run = await invoke('confirm', approval(proposed.card));
    assert.equal(run.ok, true, JSON.stringify(run));
    return run;
  }
  function reopenManager() {
    pm.closeMemberStores();
    const manager = createProjectManager({ spaceId, backupBaseDir: path.join(h.root, 'userdata', 'backups'),
      memberDataDir: path.join(h.root, 'userdata', 'r9-members') });
    assert.equal(manager.bindFolder(h.projA).ok, true);
    return manager;
  }
  try {
    await fn({ h, spaceId, rt, pm, main, leaderWin, scope, invoke, facts, propose, approval, runCard, reopenManager });
  } finally {
    pm.stop();
    await pm.whenIdle();
    h.cleanup();
  }
}

function untilReleased() {
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { enter, entered, wait, release };
}

async function runL8rfTests(test) {
  await test('R9-L8RF 转交后 IPC 使用版本二，按旧序号回放仍为一', () => fixture(async ({ h, pm, invoke, facts }) => {
    const proposed = await pm.proposeMemberTask(proposal, leader);
    const run = await pm.confirmMemberTask(proposed.card);
    assert.equal(run.ok, true, JSON.stringify(run));
    const q = await h.firstQuestion;
    await pm.pauseMemberQuestion(q.questionId);
    const before = await invoke('readView');
    assert.equal(before.openQuestions[0].questionRevision, 1);
    await pm.rerouteMemberQuestion(q.questionId, leader);
    await assert.rejects(pm.answerMemberQuestion({ ...q, revision: 2, actor: leader, requestId: 'old', answer: '旧答复' }),
      { code: 'NOT_ANSWERER' });
    const latest = await invoke('readView');
    assert.equal(latest.openQuestions[0].questionRevision, 2);
    const replay = await invoke('readView', { version: before.version });
    assert.equal(replay.openQuestions[0].questionRevision, 1);
    const answer = await invoke('answer', { ...latest.openQuestions[0], requestId: 'new', answer: '继续' });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(await pm.resumeMemberQuestion(q.questionId), { status: 'resumed' });
    await run.done;
    assert.equal(facts().filter(e => e.action === 'run.resumed').length, 1);
  }, { withMemberQuestions: true }));

  for (const interrupted of ['undo.requested', 'undo.finished', 'result.invalidated']) {
    await test('R9-L8RF 一期撤销已提交后中断，重开补齐事实且幂等 · ' + interrupted,
      () => fixture(async ({ h, pm, runCard, facts, reopenManager, spaceId }) => {
        const run = await runCard();
        await pm.whenIdle();
        assert.equal(pm.getState().lastRun.status, 'completed');
        const write = fs.writeFileSync;
        let failed = false;
        fs.writeFileSync = function (file, data, ...rest) {
          if (typeof file === 'number' && typeof data === 'string' && data.includes('"action":' + JSON.stringify(interrupted))) {
            failed = true;
            throw Error('撤销后审计写入中断');
          }
          return write.call(this, file, data, ...rest);
        };
        try { assert.equal(pm.undoRound({ runId: run.runId }).ok, true); } finally { fs.writeFileSync = write; }
        assert.equal(failed, true);
        assert.equal(fs.readFileSync(path.join(h.projA, 'index.js'), 'utf8'), 'module.exports = 1;\n');
        const manager = reopenManager();
        try {
          for (let i = 0; i < 2; i++) {
            assert.equal(manager.readView(spaceId, 'task').ok, true);
            manager.closeMemberStores();
          }
          const undoFacts = facts().filter(e => ['undo.requested', 'undo.finished', 'result.invalidated'].includes(e.action));
          assert.deepEqual(undoFacts.map(e => e.action), ['undo.requested', 'undo.finished', 'result.invalidated']);
          assert.equal(undoFacts[1].causationId, undoFacts[0].host.eventId);
          assert.equal(undoFacts[2].causationId, undoFacts[1].host.eventId);
        } finally { manager.closeMemberStores(); }
      }));
  }

  await test('R9-L8RF 停止校验尝试代次，先落取消请求再终止', () => fixture(async ({ h, pm, main, scope, invoke, runCard, facts }) => {
    const run = await runCard();
    const q = await h.firstQuestion;
    const stop = { runId: run.runId, requestId: 'stop-valid' };
    assert.equal((await invoke('stop', stop)).error, 'INVALID_INPUT');
    assert.equal((await invoke('stop', { ...stop, attempt: q.scope.attempt + 1 })).error, 'STALE_REVISION');
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const start = mainSource.indexOf("ipcMain.handle('group:stop',");
    const end = mainSource.indexOf("ipcMain.handle('identity:getCards',", start);
    let stopHandler;
    vm.runInNewContext(mainSource.slice(start, end), {
      ipcMain: { handle: (_channel, handler) => { stopHandler = handler; } },
      isMainWindowSender: h.env.isMainWindowSender, spacesManager: h.spacesManager, projectMemberBridge: h.bridge,
    });
    assert.equal((await stopHandler(h.env.eventFor(main), { scope: scope(), ...stop })).error, 'INVALID_INPUT');
    assert.equal(facts().some(e => e.action === 'cancel.requested'), false);
    assert.equal((await invoke('stop', { ...stop, attempt: q.scope.attempt })).ok, true);
    await pm.whenIdle();
    const events = facts();
    const cancel = events.find(e => e.action === 'cancel.requested');
    assert.equal(cancel.requestId, stop.requestId);
    assert.ok(cancel.host.seq < events.find(e => e.action === 'run.finished').host.seq);
  }, { withMemberQuestions: true }));

  await test('R9-L8RF 确认、回答、并行名单读取和撤销弹窗返回后重验，旧确认补齐版本与请求键', async () => {
    const dialog = untilReleased();
    await fixture(async ({ h, rt, pm, main, leaderWin, scope, invoke, propose, approval, runCard }) => {
      const freshBridge = loadMainBridgeHelpers().createProjectMemberIpcBridge({
        ipcMain: { handle() {} }, spacesManager: h.spacesManager,
        isMainWindowSender: h.env.isMainWindowSender, isLeaderWindowSender: h.env.isLeaderWindowSender,
        stripRunDone: x => x, collectKnownSecrets: () => [],
      });
      const drafted = await propose();
      const args = approval(drafted.card);
      const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      const legacyStart = mainSource.indexOf("ipcMain.handle('leader:dispatch',");
      const legacyEnd = mainSource.indexOf("ipcMain.handle('leader:stop',", legacyStart);
      let legacyHandler;
      vm.runInNewContext(mainSource.slice(legacyStart, legacyEnd), {
        ipcMain: { handle: (_channel, handler) => { legacyHandler = handler; } },
        isLeaderWindowSender: h.env.isLeaderWindowSender, spacesManager: h.spacesManager, projectMemberBridge: freshBridge,
      });
      const legacy = payload => legacyHandler(h.env.eventFor(leaderWin), { scope: scope('leader'), ...payload });
      assert.equal((await legacy({ ...args, expectedModeRevision: undefined })).error, 'STALE_REVISION');
      assert.equal((await legacy({ ...args, requestId: undefined })).error, 'INVALID_REQUEST_ID');
      for (const [method, call] of [
        ['confirmMemberTask', () => invoke('confirm', args)],
        ['answerMemberQuestion', () => invoke('answer', { questionId: 'q', eventId: 'e', questionRevision: 1, answer: '回答', requestId: 'a' })],
        ['listDispatchableMembers', () => invoke('listDispatchable')],
      ]) {
        const gate = untilReleased();
        const original = rt.leader[method];
        rt.leader[method] = async () => { gate.enter(); await gate.wait; return { ok: true }; };
        try {
          const request = call();
          await gate.entered;
          h.spacesManager.selectSpace(h.spB.spaceId);
          gate.release();
          assert.equal((await request).error, 'STALE_CONTEXT');
        } finally {
          gate.release();
          rt.leader[method] = original;
          h.spacesManager.selectSpace(h.spA.spaceId);
        }
      }
      const run = await runCard();
      await pm.whenIdle();
      const undo = invoke('undo', { runId: run.runId, requestId: 'undo' });
      await dialog.entered;
      h.spacesManager.selectSpace(h.spB.spaceId);
      dialog.release();
      assert.equal((await undo).error, 'STALE_CONTEXT');
      assert.equal(fs.readFileSync(path.join(h.projA, 'index.js'), 'utf8'), 'module.exports = 2;\n');
    }, { confirmHook: async () => { dialog.enter(); await dialog.wait; return false; } });
  });

  await test('R9-L8RF 重建管理器及 bridge 关闭不可恢复卡并返回结构化提示', () => fixture(async ({
    h, pm, rt, propose, approval, facts, reopenManager, spaceId, scope, main,
  }) => {
    const prop = await propose();
    pm.closeMemberStores();
    assert.equal(pm.readView(spaceId, 'task').ok, true);
    assert.equal(facts().filter(e => e.action === 'draft.closed').length, 0);
    const manager = reopenManager();
    const handlers = new Map();
    const old = { ...rt.leader };
    Object.assign(rt.leader, { projectManager: manager, readView: manager.readView,
      appendMissingBubbles: manager.appendMissingBubbles, getState: () => ({ project: manager.getState() }),
      confirmMemberTask: manager.confirmMemberTask, subscribe: manager.subscribe });
    try {
      loadMainBridgeHelpers().createProjectMemberIpcBridge({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        spacesManager: h.spacesManager, isMainWindowSender: h.env.isMainWindowSender, isLeaderWindowSender: h.env.isLeaderWindowSender,
        getMainWindow: h.env.getMainWindow, getLeaderWindow: h.env.getLeaderWindow, stripRunDone: x => x });
      const read = () => handlers.get('projectMember:readView')(h.env.eventFor(main), { scope: scope() });
      const result = await read();
      assert.equal(result.pendingCard, null);
      assert.equal(result.closedDrafts[0].draftId, prop.card.planId);
      assert.equal(result.closedDrafts[0].code, 'MEMBER_DRAFT_LOST');
      const confirmed = await handlers.get('projectMember:confirm')(h.env.eventFor(main), { scope: scope(), ...approval(prop.card) });
      assert.equal(confirmed.error, 'MEMBER_DRAFT_LOST');
      manager.closeMemberStores();
      assert.equal((await read()).closedDrafts.length, 1);
      assert.equal(facts().filter(e => e.action === 'draft.closed').length, 1);
    } finally {
      manager.closeMemberStores();
      Object.assign(rt.leader, old);
    }
  }));

  await test('R9-L8RF 直派忽略测试及轮数覆盖，非法线程零事件，允许查看上一轮依据', () => fixture(async ({
    h, rt, pm, spaceId, main, invoke, scope, propose, runCard, facts,
  }) => {
    const prop = await propose({ testCommand: 'node attacker.js', maxRounds: 7 });
    assert.equal(prop.card.testCommand, 'npm test');
    assert.equal(prop.card.limits.maxRounds, 1);
    const handlers = new Map();
    loadMainBridgeHelpers().createProjectMemberIpcBridge({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      spacesManager: h.spacesManager, isMainWindowSender: h.env.isMainWindowSender, credentialSignatures: CREDENTIAL_SIGNATURES });
    const before = facts().length;
    for (const threadId of ['has space', 'trailing\n', 'sk-' + 'a'.repeat(24)]) {
      const result = handlers.get('projectMember:postChat')(h.env.eventFor(main), {
        scope: scope(), threadId, threadRevision: 0, text: '普通消息', memberId: 'deepseek', requestId: 'thread-1',
      });
      assert.equal(result.error, 'INVALID_INPUT');
    }
    assert.equal(facts().length, before);
    const first = await runCard();
    await pm.whenIdle();
    const review = facts().find(e => e.action === 'review.decided');
    const realState = rt.leader.getState;
    rt.leader.getState = () => ({ project: { ...realState().project, activeRun: { runId: 'new-run' } } });
    try {
      const query = { eventId: review.host.eventId, kind: 'findings', runId: first.runId };
      assert.equal((await invoke('readEvidence', query)).ok, true);
      assert.equal((await invoke('readEvidence', { ...query, runId: 'other-run' })).reason, 'unavailable');
      h.spacesManager.selectSpace(h.spB.spaceId);
      assert.equal((await invoke('readEvidence', { ...query, scope: h.scopeFor('main', h.spB.spaceId) })).reason, 'unavailable');
    } finally { rt.leader.getState = realState; }
  }));
  await runL8rgTests(test);
}

async function failMemberAppend(action, operation) {
  const write = fs.writeFileSync;
  let injected = false;
  fs.writeFileSync = function (file, data, ...rest) {
    if (!injected && typeof file === 'number' && typeof data === 'string'
      && data.includes('"action":' + JSON.stringify(action))) {
      injected = true;
      throw new Error('synthetic-private-audit-detail');
    }
    return write.call(this, file, data, ...rest);
  };
  try {
    const result = await operation();
    assert.equal(injected, true);
    return result;
  } finally {
    fs.writeFileSync = write;
  }
}

async function runL8rgTests(test) {
  await test('R9-L8RG 取消审计写失败时 IPC 仍停止写手并在宿主标记待核对', () => fixture(async ({
    h, pm, rt, runCard, invoke,
  }) => {
    const writer = pm.workerRegistry.getSandboxWriter('qoder');
    const started = untilReleased();
    let stopped = false;
    writer.runSandboxedWriteAndFreeze = async ({ signal }) => {
      started.enter();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      stopped = signal.aborted;
      return { ok: false, error: 'CANCELLED' };
    };
    const run = await runCard();
    await started.entered;
    const stop = await failMemberAppend('cancel.requested', () => invoke('stop', {
      runId: run.runId, attempt: 1, requestId: 'failed-cancel-audit',
    }));
    assert.equal(stop.ok, true, JSON.stringify(stop));
    assert.equal(stop.stopped, true);
    await pm.whenIdle();
    assert.equal(stopped, true);
    assert.equal(pm.getState().lastRun.status, 'cancelled');
    assert.equal(pm.getState().lastRun.memberAuditPending, true);
    const log = rt.leader.getState().log.filter(entry => entry.runId === run.runId);
    assert.ok(log.some(entry => /成员.*待核对/.test(entry.text)));
    assert.doesNotMatch(JSON.stringify(log), /synthetic-private-audit-detail/);
    assert.equal(fs.readFileSync(path.join(h.projA, 'index.js'), 'utf8'), 'module.exports = 1;\n');
  }));

  await test('R9-L8RG 损坏撤销日志只跳过补写，重开仍可读写成员库', () => fixture(async ({
    h, pm, spaceId, runCard, facts,
  }) => {
    const run = await runCard();
    await pm.whenIdle();
    const state = pm.getState();
    assert.equal(state.lastRun.status, 'completed');
    const round = state.lastRun.rounds[0];
    const backups = path.join(h.root, 'userdata', 'backups');
    const snapshotDir = path.join(backups, state.selectedFolder.projectId, run.runId, `r${round.round}-${round.snapshotId}`);
    fs.writeFileSync(path.join(snapshotDir, 'undo-journal.json'), '{\nsynthetic-private-backup-detail');
    pm.closeMemberStores();
    const logs = [];
    const manager = createProjectManager({ spaceId, backupBaseDir: backups,
      memberDataDir: path.join(h.root, 'userdata', 'r9-members'), getSpaceMembers: () => ['deepseek'],
      appendLog: entry => logs.push(entry),
    });
    try {
      assert.equal(manager.bindFolder(h.projA).ok, true);
      const view = manager.readView(spaceId, 'task');
      assert.equal(view.ok, true, JSON.stringify(view));
      assert.equal(manager.postChat(spaceId, { threadId: 'deepseek', threadRevision: 0, memberId: 'deepseek',
        text: '打开后仍可写入', requestId: 'after-damaged-journal' }).ok, true);
      assert.equal(facts().some(e => e.action === 'undo.finished'), false);
      assert.ok(logs.some(entry => entry.runId === run.runId && /撤销.*补写/.test(entry.text)));
      assert.doesNotMatch(JSON.stringify(logs), /synthetic-private-backup-detail/);
    } finally { manager.closeMemberStores(); }
  }));

  await test('R9-L8RG 宿主老板提案忽略测试命令与轮数覆盖', () => fixture(async ({ pm }) => {
    const result = await pm.proposeMemberTask({ ...proposal, testCommand: 'node unapproved.js', maxRounds: 7 }, owner);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.card.testCommand, 'npm test');
    assert.equal(result.card.limits.maxRounds, 1);
  }));

  await test('R9-L8RG run.finished 取消终态保留 cancelled 投影', () => fixture(async ({
    h, pm, spaceId, runCard, invoke, facts,
  }) => {
    const run = await runCard();
    const q = await h.firstQuestion;
    assert.equal((await invoke('stop', { runId: run.runId, attempt: q.scope.attempt, requestId: 'finished-cancelled' })).ok, true);
    await pm.whenIdle();
    assert.equal(facts().find(e => e.action === 'run.finished').host.outcome, 'cancelled');
    const task = Object.values(pm.readView(spaceId, 'task').view.tasks).find(task => task.runId === run.runId);
    assert.equal(task.status, 'cancelled');
  }, { withMemberQuestions: true }));

  await test('R9-L8RG 同一宿主读最新视图即补齐撤销事实并保留订阅', () => fixture(async ({
    h, pm, spaceId, runCard, facts,
  }) => {
    const run = await runCard();
    await pm.whenIdle();
    const pushes = [];
    const unsubscribe = pm.subscribe(spaceId, update => pushes.push(update));
    try {
      const undo = await failMemberAppend('undo.finished', () => pm.undoRound({ runId: run.runId }));
      assert.equal(undo.ok, true);
      assert.equal(pm.getState().lastRun.memberAuditPending, true);
      assert.equal(fs.readFileSync(path.join(h.projA, 'index.js'), 'utf8'), 'module.exports = 1;\n');
      assert.equal(facts().filter(e => e.action === 'undo.finished').length, 0);
      for (let i = 0; i < 2; i++) {
        const view = pm.readView(spaceId, 'task');
        assert.equal(view.ok, true, JSON.stringify(view));
        assert.equal(Object.values(view.view.tasks).find(task => task.runId === run.runId).status, 'undone');
      }
      assert.deepEqual(facts().filter(e => ['undo.requested', 'undo.finished', 'result.invalidated'].includes(e.action))
        .map(e => e.action), ['undo.requested', 'undo.finished', 'result.invalidated']);
      const before = pushes.length;
      const chat = pm.postChat(spaceId, { threadId: 'deepseek', threadRevision: 0, memberId: 'deepseek',
        text: '补写后仍订阅', requestId: 'after-live-repair' });
      assert.equal(chat.ok, true, JSON.stringify(chat));
      assert.ok(pushes.length > before);
    } finally { unsubscribe(); }
  }));
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runL8rfTests(async (name, fn) => {
    try { await fn(); passed++; } catch (error) { failed++; console.error(name, error); }
  }).then(() => { console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; });
}
module.exports = { runL8rfTests };
