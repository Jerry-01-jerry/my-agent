const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const { createProjectManager } = require('../project/run');
const { actionRoles } = require('../project/member-events');
const { createSpacesManager } = require('../project/spaces');
const { diffTrees } = require('../project/candidate-gate');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

const SPACE = 'spc-hostapi';
const proposal = { memberId: 'qoder', goal: '更新示例', acceptance: [{ id: 'A1', text: '示例已更新' }], modeRevision: 0 };

async function fixture(fn, { realLeader = false, spaceId = SPACE, writerFails = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l8h-')));
  function mkdir(name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  }
  const project = mkdir('project');
  const home = mkdir('home');
  const app = mkdir('app');
  const staging = mkdir('app/staging');
  const copies = mkdir('app/copies');
  const memberDataDir = path.join(root, 'r9-members');
  fs.writeFileSync(path.join(project, 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{"scripts":{"test":"node index.js"}}');
  let probes = 0;
  let ready = true;
  const getProvider = () => ({ projectChat: async () => ({ ok: true, actualVendor: 'deepseek',
    message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], summary: '通过',
      evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: '已更新' }] }) } }) });
  const groupChat = createGroupChat({ spaceId, getProvider, availabilityOf: async () => true });
  const options = { spaceId, memberDataDir, groupChat, getProvider, experimentalQoderSandbox: true,
    getSpaceMembers: () => ['deepseek'],
    projectAvailabilityOf: async id => ({ available: id === 'deepseek' }),
    getProjectProviderStatus: async () => [{ id: 'deepseek', availability: 'ready' }],
    memberChatDailyLimit: 2, lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backup'),
    qoderSandboxWriter: {
      getSandboxConfirmStatus: async () => { probes++; return { cliAvailable: ready }; },
      async runSandboxedWriteAndFreeze() {
        if (writerFails) return { ok: false, error: 'FIXTURE_FAILED', detail: '假写手启动失败' };
        const baselineDir = mkdir('baseline');
        const sourceDir = mkdir('app/copies/candidate');
        for (const file of ['index.js', 'package.json']) {
          fs.copyFileSync(path.join(project, file), path.join(baselineDir, file));
          fs.copyFileSync(path.join(project, file), path.join(sourceDir, file));
        }
        fs.writeFileSync(path.join(sourceDir, 'index.js'), 'module.exports = 2;\n');
        const frozen = freezeCandidateToStaging({ runId: 'fixture', sourceDir, stagingRoot: staging,
          realHome: home, appDataRoot: app, copiesRoot: copies });
        return { ok: true, baselineDir, frozen, writerOutput: { actualVendor: 'alibaba' }, text: '已更新示例',
          async evaluateGate() {
            return { status: 'pass', releaseAllowed: true, diff: diffTrees(baselineDir, frozen.stagingDir),
              test: { ran: true, passed: true, exitCode: 0, isolated: true } };
          },
          cleanup: () => cleanupReadOnlyStagingDir(frozen.stagingDir),
        };
      },
    },
  };
  const leader = realLeader ? createLeader(options) : null;
  const pm = leader?.projectManager || createProjectManager(options);
  const log = path.join(memberDataDir, 'spaces', spaceId, 'events.jsonl');
  try {
    assert.equal(pm.bindFolder(project).ok, true);
    await fn({ pm, leader, project, root, log, probes: () => probes, unavailable: () => { ready = false; },
      readEvents: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) });
  } finally {
    pm.closeMemberStores?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runMemberHostApiTests(test) {
  await test('R9-L8H 单写者持久化模式、依据、聊天、气泡及跨重开回执', () =>
    fixture(async ({ pm, root, readEvents }) => {
      const signals = [];
      const off = pm.subscribe(SPACE, push => signals.push(push));
      assert.equal(pm.setMemberMode({ mode: 'group', modeRevision: 0, requestId: 'mode' }).ok, true);
      const mode = readEvents().find(e => e.action === 'mode.changed');
      assert.equal(pm.readEvidence(SPACE, mode.host.eventId, 'log').fields.message, '老板更新项目协作模式');
      assert.deepEqual(pm.readEvidence('spc-wrong', mode.host.eventId, 'log'), { ok: false, reason: 'unavailable' });
      const chat = { threadId: 'deepseek', threadRevision: 0, memberId: 'deepseek', text: '@Qoder 只是文字', requestId: 'chat' };
      assert.equal(pm.postChat(SPACE, { ...chat, memberId: 'qoder', requestId: 'invalid' }).error, 'MEMBER_UNAVAILABLE');
      const first = pm.postChat(SPACE, chat);
      assert.equal(first.ok, true);
      assert.equal(pm.postChat(SPACE, { ...chat, requestId: 'stale' }).error, 'STALE_REVISION');
      assert.equal(pm.postChat(SPACE, { ...chat, threadRevision: 1, requestId: 'second' }).ok, true);
      assert.equal(pm.postChat(SPACE, { ...chat, threadRevision: 2, requestId: 'third' }).error, 'CHAT_DAILY_LIMIT');
      assert.equal(pm.appendMissingBubbles(SPACE).pending, 0);
      const before = pm.readView(SPACE, 'chat');
      assert.equal(before.ok, true);
      assert.equal(before.view.bubbles.at(-1).text, chat.text);
      assert.equal(pm.readView(SPACE, 'chat', mode.host.seq).view.bubbles.length, 0);
      assert.equal(signals.at(-1).version, before.version);
      assert.deepEqual(fs.readdirSync(path.join(root, 'r9-members', 'spaces')), [SPACE]);
      off();
      pm.closeMemberStores(SPACE);
      assert.deepEqual(pm.readView(SPACE, 'chat'), before);
      assert.equal(pm.postChat(SPACE, chat).eventId, first.eventId);
      assert.equal(pm.postChat(SPACE, { ...chat, text: '变更' }).error, 'REQUEST_CONFLICT');
      assert.equal(pm.getMemberMode().mode, 'group');
      assert.equal(pm.postChat(SPACE, { ...chat, threadRevision: 2, requestId: 'after-reopen' }).error, 'CHAT_DAILY_LIMIT');
      assert.equal(readEvents().filter(e => e.action === 'chat.posted').length, 2);
    }));

  await test('R9-L8H 只在就绪项目群列出 Qoder 写手，群成员只显示文本模型', async () => {
    await fixture(async ({ pm, project, root, unavailable }) => {
      const spaces = createSpacesManager({ userDataDir: path.join(root, 'spaces'), providerIds: ['qoder', 'deepseek'] });
      const created = spaces.createSpace({ rawDir: project, memberIds: ['qoder', 'deepseek'] });
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.ok(spaces.listSpaces().spaces.every(space => !space.memberIds.includes('qoder')));
      assert.deepEqual(await pm.listDispatchableMembers(SPACE), ['qoder']);
      unavailable();
      assert.deepEqual(await pm.listDispatchableMembers(SPACE), []);
      await pm.setExperimentalQoderSandbox(false);
      assert.deepEqual(await pm.listDispatchableMembers(SPACE), []);
    });
    await fixture(async ({ pm, probes }) => {
      const before = probes();
      assert.deepEqual(await pm.listDispatchableMembers('casual'), []);
      assert.equal(probes(), before);
    }, { spaceId: 'casual' });
  });

  await test('R9-L8H 真宿主假写手记录有序事实，复核证据按运行鉴权，撤销后才追加', () =>
    fixture(async ({ pm, project, readEvents }) => {
      const card = await pm.proposeMemberTask({ ...proposal, requestId: 'draft' });
      assert.equal(card.ok, true, JSON.stringify(card));
      const run = await pm.confirmMemberTask({ ...card.card, requestId: 'approve' });
      assert.equal(run.ok, true, JSON.stringify(run));
      await run.done;
      assert.equal(pm.getState().lastRun.status, 'completed', pm.getState().lastRun.failReason);
      assert.equal(fs.readFileSync(path.join(project, 'index.js'), 'utf8'), 'module.exports = 2;\n');
      const undo = pm.undoRound({ runId: run.runId });
      assert.equal(undo.ok, true, JSON.stringify(undo));
      assert.equal(fs.readFileSync(path.join(project, 'index.js'), 'utf8'), 'module.exports = 1;\n');
      const facts = readEvents().filter(e => e.action !== 'bubble.rendered');
      assert.deepEqual(facts.map(e => e.action), ['draft.proposed', 'approval.requested', 'approval.decided', 'draft.closed',
        'run.started', 'task.assigned', 'round.started', 'task.delivered', 'test.started', 'test.finished',
        'review.assigned', 'review.decided', 'publish.started', 'publish.finished', 'round.finished', 'run.finished',
        'undo.requested', 'undo.finished', 'result.invalidated']);
      for (const event of facts) assert.ok(actionRoles[event.action].includes(event.who.role));
      const review = facts.find(e => e.action === 'review.decided');
      assert.deepEqual(pm.readEvidence(SPACE, review.host.eventId, 'findings'), { ok: false, reason: 'unavailable' });
      assert.equal(pm.readEvidence(SPACE, review.host.eventId, 'findings', { runId: run.runId }).fields.verdict, 'pass');
      assert.deepEqual(pm.readEvidence(SPACE, review.host.eventId, 'findings', { runId: 'wrong' }), { ok: false, reason: 'unavailable' });
      assert.equal(Object.values(pm.readView(SPACE, 'task').view.tasks).find(task => task.runId === run.runId).status, 'undone');
    }));

  await test('R9-L8H 写手失败只记录失败和结束，回放任务保持失败', () =>
    fixture(async ({ pm, readEvents }) => {
      const { card } = await pm.proposeMemberTask(proposal);
      const run = await pm.confirmMemberTask(card);
      await run.done;
      assert.equal(pm.getState().lastRun.status, 'failed');
      const facts = readEvents().filter(e => e.action !== 'bubble.rendered').map(e => e.action);
      assert.deepEqual(facts.slice(-3), ['round.finished', 'run.failed', 'run.finished']);
      for (const action of ['task.delivered', 'review.decided', 'publish.finished']) assert.ok(!facts.includes(action));
      assert.equal(Object.values(pm.readView(SPACE, 'task').view.tasks).find(task => task.runId === run.runId).status, 'failed');
    }, { writerFails: true }));

  await test('R9-L8H 负责人 IPC 入口固定老板身份，忽略上下文及表单伪造身份', () =>
    fixture(async ({ leader, readEvents }) => {
      const forged = { id: 'forged', role: 'leader' };
      const context = { spaceId: SPACE, sessionId: leader.getSessionId(), actor: forged };
      assert.equal(leader.setMemberMode({ mode: 'independent', modeRevision: 0, actor: forged }, context).ok, true);
      assert.equal(leader.postChat(SPACE, { threadId: 'deepseek', threadRevision: 0, memberId: 'deepseek',
        text: '普通消息', requestId: 'identity', actor: forged }).ok, true);
      for (const action of ['mode.changed', 'chat.posted']) {
        assert.deepEqual(readEvents().find(e => e.action === action).who, { id: 'project-owner', role: 'owner' });
      }
    }, { realLeader: true }));
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runMemberHostApiTests(async (name, fn) => {
    try { await fn(); passed++; }
    catch (error) { failed++; console.error(name, error); }
  }).then(() => { console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; });
}

module.exports = { runMemberHostApiTests };
