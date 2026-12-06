'use strict';

require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const { createProjectManager, mapGateAddedDependencies } = require('../project/run');
const { createSpacesManager } = require('../project/spaces');
const { createWorkerRegistry } = require('../workers');
const { openAutonomyEventStore } = require('../project/autonomy-events');

const ROOT = path.join(__dirname, '..');
const READ = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractFunction(src, name) {
  const marker = 'function ' + name + '(';
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `源码中未找到 function ${name}(...)`);
  let p = start + marker.length - 1;
  let pDepth = 0;
  for (; p < src.length; p++) {
    if (src[p] === '(') pDepth++;
    else if (src[p] === ')') {
      pDepth--;
      if (pDepth === 0) break;
    }
  }
  let i = src.indexOf('{', p);
  assert.ok(i >= 0, `function ${name} 缺少函数体`);
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`function ${name} 大括号未闭合`);
}

function loadMainBridgeHelpers() {
  const mainSrc = READ('main.js');
  const fnCompute = extractFunction(mainSrc, 'computeMemberBindingEpoch');
  const fnSanitize = extractFunction(mainSrc, 'sanitizeMemberPublicPayload');
  const fnBridge = extractFunction(mainSrc, 'createProjectMemberIpcBridge');
  const sandbox = {
    crypto,
    Buffer,
    URL,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Date,
    RegExp,
    Error,
    Promise,
    structuredClone,
  };
  vm.runInNewContext(`${fnCompute}\n${fnSanitize}\n${fnBridge}\nthis.__exports = { computeMemberBindingEpoch, sanitizeMemberPublicPayload, createProjectMemberIpcBridge };`, sandbox);
  return sandbox.__exports;
}

function createFakeIpcEnv() {
  const handlers = new Map();
  const mainPushes = [];
  const leaderPushes = [];
  const makeWebContents = (pushes) => ({
    isDestroyed: () => false,
    mainFrame: { id: 'main-frame' },
    send(channel, payload) {
      pushes.push({ channel, payload: structuredClone(payload) });
    },
  });
  const mainWin = { isDestroyed: () => false, webContents: makeWebContents(mainPushes) };
  const leaderWin = { isDestroyed: () => false, webContents: makeWebContents(leaderPushes) };
  const ipcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const eventFor = (win, overrides = {}) => ({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
    ...overrides,
  });
  const invoke = (channel, win, ...args) => {
    const fn = handlers.get(channel);
    assert.ok(fn, `IPC 通道 ${channel} 未注册`);
    return fn(eventFor(win), ...args);
  };
  return {
    ipcMain,
    handlers,
    mainPushes,
    leaderPushes,
    getMainWindow: () => mainWin,
    getLeaderWindow: () => leaderWin,
    isMainWindowSender: (ev) => Boolean(ev && ev.sender === mainWin.webContents && ev.senderFrame === ev.sender.mainFrame),
    isLeaderWindowSender: (ev) => Boolean(ev && ev.sender === leaderWin.webContents && ev.senderFrame === ev.sender.mainFrame),
    invoke,
    eventFor,
  };
}

function makeFakeProjectTree(root, name, files = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const defaults = {
    'package.json': JSON.stringify({ name, scripts: { test: 'node test.js' } }),
    'test.js': 'process.exit(0);\n',
    'src/app.js': 'exports.v = 1;\n',
    ...files,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function makeSpaceHarness({
  autonomyV2 = false,
  getProvider = null,
  getReviewerProvider = null,
  projectAvailabilityOf = null,
  workerExecutor = null,
  runProjectTests = null,
  pricingTable = null,
  defaultDiscussionMaxCalls = 20,
  getDefaultLeader = null,
  now = Date.now,
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10-group-')));
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const projA = makeFakeProjectTree(root, 'proj-a');
  const projB = makeFakeProjectTree(root, 'proj-b');
  const env = createFakeIpcEnv();
  const { computeMemberBindingEpoch, createProjectMemberIpcBridge } = loadMainBridgeHelpers();

  const defaultProvider = getProvider || (() => ({
    getCliAvailability: async () => ({ available: true }),
    chatCli: async () => ({ ok: true, text: '讨论回复' }),
    chat: async () => ({ ok: true, message: { content: '讨论回复' }, usage: { inputTokens: 100, outputTokens: 50 } }),
    projectChat: async () => ({ ok: true, message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], summary: 'ok', evidence: [] }) } }),
  }));
  const defaultAvail = projectAvailabilityOf || (async (id) => ({ available: ['openai', 'deepseek', 'zhipu'].includes(id) }));

  let managerRef = null;
  const buildManager = () => createSpacesManager({
    userDataDir,
    providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
    isSpaceAutonomyV2Enabled: (spaceId) => (typeof autonomyV2 === 'function' ? autonomyV2(spaceId) : Boolean(autonomyV2)),
    createGroupChat: (deps) => createGroupChat({ ...deps, getProvider: defaultProvider, availabilityOf: defaultAvail }),
    createLeader: (deps) => {
      const baseReg = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
      const workerRegistry = {
        ...baseReg,
        getExecutor: (id) => (workerExecutor ? workerExecutor(id) : baseReg.getExecutor(id)),
      };
      return createLeader({
        ...deps,
        ...(getDefaultLeader ? { getDefaultLeader } : {}),
        workerRegistry,
        getProvider: defaultProvider,
        getReviewerProvider: getReviewerProvider || ((id) => (id === 'zhipu' ? defaultProvider(id) : null)),
        availabilityOf: defaultAvail,
        projectAvailabilityOf: defaultAvail,
        getProjectProviderStatus: async () => {
          const list = [];
          for (const id of ['openai', 'deepseek', 'kimi', 'gemini', 'doubao', 'zhipu']) {
            const a = await defaultAvail(id);
            list.push({ id, availability: a && a.available ? 'ready' : 'unavailable' });
          }
          return list;
        },
        autonomyPricingTable: pricingTable || undefined,
        defaultDiscussionMaxCalls,
        now,
        runProjectTests: runProjectTests || (async () => ({ ran: true, passed: true, exitCode: 0, steps: [{ command: 'npm test', exitCode: 0, passed: true }] })),
      });
    },
    onSpaceSelected: (ev) => managerRef?.bridge?.onSpaceSelected?.(ev),
  });

  const spacesManager = buildManager();
  const bridge = createProjectMemberIpcBridge({
    ipcMain: env.ipcMain,
    spacesManager,
    isMainWindowSender: env.isMainWindowSender,
    isLeaderWindowSender: env.isLeaderWindowSender,
    showNativeConfirm: async () => true,
    collectKnownSecrets: () => ['sk-secret-r10g-token'],
    stripRunDone: (res) => {
      if (!res || typeof res !== 'object') return res;
      const { done: _d, ...rest } = res;
      return rest;
    },
    getMainWindow: env.getMainWindow,
    getLeaderWindow: env.getLeaderWindow,
  });
  managerRef = { bridge };

  const spA = spacesManager.createSpace({ rawDir: projA, name: '群A' });
  const spB = spacesManager.createSpace({ rawDir: projB, name: '群B' });
  assert.equal(spA.ok, true);
  assert.equal(spB.ok, true);
  spacesManager.selectSpace(spA.spaceId);

  const scopeFor = (winRole, spaceId = spacesManager.getSelection().spaceId) => {
    const rt = spacesManager.getRuntime(spaceId);
    const meta = spacesManager.getSpaceMeta(spaceId);
    return {
      spaceId,
      selectionRevision: spacesManager.getSelection().selectionRevision,
      sessionId: winRole === 'leader' ? rt.leader.getSessionId() : rt.groupChat.getSessionId(),
      bindingEpoch: meta.binding ? computeMemberBindingEpoch(meta.binding) : undefined,
    };
  };

  const cleanup = () => {
    for (const sp of spacesManager.listSpaces().spaces) {
      try { spacesManager.getRuntime(sp.spaceId)?.leader?.closeMemberStores?.(); } catch (_) {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { root, userDataDir, projA, projB, spA, spB, env, bridge, spacesManager, buildManager, scopeFor, cleanup };
}

async function runR10GroupTests(test) {
  await test('R10-G ① 每群负责人绑定：A 群换人 B 群不变，重启保持，轮中切换下一轮前激活并记事件', async () => {
    const planningLeaders = [];
    let failedTests = 0;
    const h = makeSpaceHarness({
      autonomyV2: true,
      getProvider: (id) => {
        if (id === 'deepseek') {
          return {
            projectChat: async () => {
              planningLeaders.push('deepseek');
              return { ok: true, message: { content: JSON.stringify({
                goal: '测试轮中切换',
                acceptance: [{ id: 'A1', text: '通过测试' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: '计划',
                  reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂' },
                  tasks: [{ id: 'T1', title: '改代码', providerId: 'openai', model: 'codex-cli', selectionReason: '写手', capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '修改' }],
                },
              }) } };
            },
            chat: async () => ({ ok: true, message: { content: 'ds' } }),
          };
        }
        return {
          getCliAvailability: async () => ({ available: true }),
          projectChat: async () => ({ ok: true, message: { content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], summary: 'ok', evidence: [] }) } }),
        };
      },
      workerExecutor: (id) => id === 'openai' ? {
        start: (req) => ({
          result: Promise.resolve().then(() => {
            if (req.mode === 'read-only') {
              planningLeaders.push('openai');
              return { ok: true, text: JSON.stringify({
                goal: '测试轮中切换',
                acceptance: [{ id: 'A1', text: '通过测试' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: '首轮',
                  reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂' },
                  tasks: [{ id: 'T1', title: '改代码', providerId: 'openai', model: 'codex-cli', selectionReason: '写手', capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '修改' }],
                },
              }) };
            }
            return { ok: true, text: 'wrote' };
          }),
          stop: () => {},
        }),
      } : null,
      runProjectTests: async () => {
        failedTests += 1;
        return failedTests === 1
          ? { ran: true, passed: false, exitCode: 1, steps: [{ command: 'npm test', exitCode: 1, passed: false, stderr: 'fail r1' }] }
          : { ran: true, passed: true, exitCode: 0, steps: [{ command: 'npm test', exitCode: 0, passed: true }] };
      },
    });
    let reopened = null;
    try {
      const { spA, spB, spacesManager, buildManager } = h;
      const setA = spacesManager.setSpaceLeader({ spaceId: spA.spaceId, providerId: 'deepseek' });
      assert.equal(setA.ok, true, JSON.stringify(setA));
      assert.equal(spacesManager.getSpaceMeta(spA.spaceId).leaderBinding.providerId, 'deepseek');
      assert.equal(spacesManager.getSpaceMeta(spB.spaceId).leaderBinding.providerId, 'auto');

      // 模拟重启：新建 spacesManager 读同一 userDataDir
      for (const sp of spacesManager.listSpaces().spaces) {
        spacesManager.getRuntime(sp.spaceId)?.leader?.closeMemberStores?.();
      }
      reopened = buildManager();
      assert.equal(reopened.getSpaceMeta(spA.spaceId).leaderBinding.providerId, 'deepseek');
      assert.equal(reopened.getSpaceMeta(spB.spaceId).leaderBinding.providerId, 'auto');

      // 切回 openai 做轮中切换验证（轮 1 用 openai 冻结，运行中把 spA 切到 deepseek，轮 2 首调激活 deepseek）
      reopened.setSpaceLeader({ spaceId: spA.spaceId, providerId: 'openai' });
      const rtA = reopened.getRuntime(spA.spaceId);
      const pmA = rtA.leader.projectManager;
      const cardRes = await pmA.createPendingDraftingCard({ providerId: 'deepseek', maxCalls: 4, goal: '轮中切负责人' });
      assert.equal(cardRes.ok, true, JSON.stringify(cardRes));
      const draftRes = await pmA.proposeProject({ text: '轮中切负责人', maxRounds: 2, draftingCardId: cardRes.card.cardId });
      // 未批准卡时先批卡再起草
      assert.equal(draftRes.ok, false);
      const appRes = pmA.decidePendingDraftingCard({ cardId: cardRes.card.cardId, decision: 'approve' });
      assert.equal(appRes.ok, true, JSON.stringify(appRes));

      // 手动建一张把 deepseek 列为备选 leader 的卡验证轮中授权激活
      const binding = rtA.leader.projectManager.getMemberBindingEpoch();
      const { freezeAutonomyCard } = require('../project/leader-budget');
      const cardWithAltLeader = freezeAutonomyCard({
        cardId: 'card-leader-switch',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'owner',
        spaceId: spA.spaceId,
        bindingEpoch: binding,
        modeRevision: 0,
        goal: '轮中切负责人',
        acceptanceIds: ['A1'],
        testFingerprint: 'a'.repeat(64),
        risks: [],
        deadline: new Date(Date.now() + 600_000).toISOString(),
        roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 0, round: 1 },
        scopePolicy: { paths: ['src/'], acceptanceIds: ['A1'], capabilities: ['projectWrite', 'projectRead'], quality: 'balanced' },
        selections: [{
          role: 'leader',
          selected: { memberId: 'openai', provider: 'openai', model: 'codex-cli', family: 'openai', strength: 'default', quotaSource: 'ChatGPT Plus', paid: false },
          alternatives: [{ memberId: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', quotaSource: 'API', paid: true }],
          selectionReason: '主用 Codex，允许切 DeepSeek',
          deviationReason: null,
        }],
        referenceSnapshotRef: { kind: 'reference-snapshot', sha256: 'b'.repeat(64) },
        budget: { estimatedCalls: 6, estimatedSpend: [{ unit: 'cny_fen', amount: 10 }], maxCalls: 8, maxSpend: [{ unit: 'cny_fen', amount: 100 }], acceptanceReserve: { calls: 1, spend: [{ unit: 'cny_fen', amount: 10 }] }, estimateRevision: 1, draftingUsed: { calls: 0, spend: [] } },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'planning', unit: 'cny_fen', maxSpend: 80 }],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证轮中切负责人',
        clarificationRef: null,
      }).card;
      const directApp = pmA.approveDraftingCard({ card: cardWithAltLeader });
      assert.equal(directApp.ok, true);

      const pDraft = await pmA.proposeProject({ text: '轮中切负责人', maxRounds: 2, draftingApprovalRef: directApp.approvalRef });
      assert.equal(pDraft.ok, true, JSON.stringify(pDraft));
      const disp = await pmA.dispatchProject({ planId: pDraft.draft.planId, revision: pDraft.draft.revision });
      assert.equal(disp.ok, true, JSON.stringify(disp));

      // 运行中通过 spacesManager.setSpaceLeader 排定 deepseek
      const sched = reopened.setSpaceLeader({ spaceId: spA.spaceId, providerId: 'deepseek', model: 'deepseek-v4-pro' });
      assert.equal(sched.ok, true, JSON.stringify(sched));
      assert.equal(sched.scheduled, true);
      assert.equal(sched.effectiveRound, 2);

      await disp.done;
      // 第 1 轮规划是 openai，第 2 轮规划是 deepseek，运行结束后 spA 负责人持久化更新为 deepseek
      assert.equal(planningLeaders[0], 'openai');
      assert.ok(planningLeaders.includes('deepseek'), `第 2 轮应由 deepseek 规划，实际: ${JSON.stringify(planningLeaders)}`);
      assert.equal(reopened.getSpaceMeta(spA.spaceId).leaderBinding.providerId, 'deepseek');

      // 验证 v2 日志写入了 leader.bindingScheduled 与 leader.bindingActivated
      const autonomyDir = path.join(h.userDataDir, 'backups', '..', 'r9-members');
      for (const sp of reopened.listSpaces().spaces) {
        reopened.getRuntime(sp.spaceId)?.leader?.closeMemberStores?.();
      }
      const st = openAutonomyEventStore({
        dataDir: autonomyDir, spaceId: spA.spaceId, authorize: () => true, supportedVersions: [1, 2],
        groupSettings: { spaceId: spA.spaceId, autonomyEventsV2: true },
      });
      try {
        const actions = st.read().events.map((e) => e.action);
        assert.ok(actions.includes('leader.bindingScheduled'));
        assert.ok(actions.includes('leader.bindingActivated'));
      } finally {
        st.close();
      }
    } finally {
      if (reopened) {
        for (const sp of reopened.listSpaces().spaces) {
          try { reopened.getRuntime(sp.spaceId)?.leader?.closeMemberStores?.(); } catch (_) {}
        }
      }
      h.cleanup();
    }
  });

  await test('R10-G ①② 手选负责人不可用停在该群不回退；切模式后旧草稿/独立卡/成员卡/起草卡全失效', async () => {
    let dsCalls = 0;
    let openaiReady = false;
    const h = makeSpaceHarness({
      autonomyV2: true,
      projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' || id === 'zhipu' || (openaiReady && id === 'openai') }),
      getProvider: (id) => ({
        getCliAvailability: async () => ({ available: openaiReady && id === 'openai', error: openaiReady ? undefined : 'AUTH' }),
        chat: async () => { dsCalls++; return { ok: true, message: { content: '不应被借调' } }; },
        projectChat: async () => { dsCalls++; return { ok: true, message: { content: '不应被借调' } }; },
      }),
      workerExecutor: (id) => (openaiReady && id === 'openai') ? {
        start: () => ({
          result: Promise.resolve({
            ok: true,
            text: JSON.stringify({
              goal: '验证模式优先与切模式失效',
              acceptance: [{ id: 'A1', text: '过测试' }],
              testCommand: 'npm test',
              roundPlan: {
                title: '计划',
                reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂' },
                tasks: [{ id: 'T1', title: '写', providerId: 'openai', model: 'codex-cli', selectionReason: '写手', capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '改' }],
              },
            }),
          }),
          stop: () => {},
        }),
      } : null,
    });
    try {
      const { spA, spacesManager } = h;
      // A 群显式手选 openai（不可用），B 群保持 auto；发消息给 A 群时绝不能借用 deepseek 付费调用
      spacesManager.setSpaceLeader({ spaceId: spA.spaceId, providerId: 'openai' });
      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;
      const discussRes = await pmA.handleOwnerMessage({ action: 'discuss', text: '讨论一下' });
      assert.equal(discussRes.ok, false);
      assert.equal(dsCalls, 0, '手选 openai 不可用绝不借用 deepseek');

      // 协作模式按群记忆 + 切模式旧卡失效
      const mode1 = pmA.setMemberMode({ mode: 'independent', modeRevision: 0 });
      assert.equal(mode1.ok, true);
      assert.equal(spacesManager.getSpaceMeta(spA.spaceId).collaborationMode.mode, 'independent');
      assert.equal(spacesManager.getSpaceMeta(h.spB.spaceId).collaborationMode.mode, 'auto');

      // 各自独立模式禁止负责人自动派发
      const leaderTry = await pmA.proposeProject({ text: '禁止负责人出计划' });
      assert.equal(leaderTry.ok, false);
      assert.equal(leaderTry.error, 'MODE_FORBIDS_LEADER');

      // 在 independent 下生成独立候选卡 + 创建待批起草卡
      const indepDraft = await pmA.proposeIndependentCandidates({
        goal: '独立两份',
        acceptance: [{ id: 'A1', text: '测试过' }],
        testCommand: 'npm test',
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      assert.equal(indepDraft.ok, true, JSON.stringify(indepDraft));
      const pendingDraftCard = pmA.createPendingDraftingCard({ providerId: 'deepseek', maxCalls: 2, goal: '起草付费' });
      assert.equal(pendingDraftCard.ok, true);

      // 切换到 group 模式 → 旧模式卡（独立候选卡 + 待批起草卡）立即失效，批准返回错误码且零执行
      const mode2 = pmA.setMemberMode({ mode: 'group', modeRevision: 1 });
      assert.equal(mode2.ok, true);

      const confirmOldIndep = await pmA.confirmIndependentCandidates({
        planId: indepDraft.draft.planId,
        revision: indepDraft.draft.revision,
        expectedModeRevision: 1,
      });
      assert.equal(confirmOldIndep.ok, false);
      assert.equal(confirmOldIndep.error, 'STALE_REVISION');

      const decideOldDrafting = pmA.decidePendingDraftingCard({
        cardId: pendingDraftCard.card.cardId,
        decision: 'approve',
        expectedModeRevision: 1,
      });
      assert.equal(decideOldDrafting.ok, false);
      assert.equal(decideOldDrafting.error, 'STALE_REVISION');

      // group 模式优先于模型建议：切换为 group 后出普通计划并切回 auto，旧计划在 modeRevision 变更后确认派发应报 STALE_REVISION
      openaiReady = true;
      const groupDraft = await pmA.proposeProject({ text: '验证模式优先与切模式失效' });
      assert.equal(groupDraft.ok, true, JSON.stringify(groupDraft));
      assert.equal(groupDraft.draft.collaborationMode, 'group');
      assert.equal(groupDraft.draft.modeSource, 'owner');
      assert.equal(pmA.setMemberMode({ mode: 'auto', modeRevision: 2 }).ok, true);
      const dispatchOldModeDraft = await pmA.dispatchProject({
        planId: groupDraft.draft.planId,
        revision: groupDraft.draft.revision,
        expectedModeRevision: 2,
      });
      assert.equal(dispatchOldModeDraft.ok, false);
      assert.equal(dispatchOldModeDraft.error, 'STALE_REVISION');
    } finally {
      h.cleanup();
    }
  });

  await test('R10-G ③ 讨论模式默认讨论/显式出计划/逐次扣费进账本/定格 C 不反问', async () => {
    let cliCount = 0;
    let dsCount = 0;
    const h = makeSpaceHarness({
      getDefaultLeader: () => 'openai',
      autonomyV2: true,
      defaultDiscussionMaxCalls: 3,
      getProvider: (id) => ({
        getCliAvailability: async () => ({ available: true }),
        projectChat: async () => { dsCount++; return { ok: true, message: { content: '付费讨论回执' }, usage: { inputTokens: 120, outputTokens: 60 } }; },
      }),
      workerExecutor: (id) => id === 'openai' ? {
        start: (req) => ({
          result: Promise.resolve().then(() => {
            cliCount++;
            if (req.systemPrompt.includes('自然对话')) {
              return { ok: true, text: `第 ${cliCount} 次讨论结论` };
            }
            return {
              ok: true,
              text: JSON.stringify({
                goal: '显式出计划目标',
                acceptance: [{ id: 'A1', text: '通过' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: '计划',
                  reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂' },
                  tasks: [{ id: 'T1', title: '写', providerId: 'openai', model: 'codex-cli', selectionReason: '免费写手', capability: 'projectWrite', writeScope: ['src/'], acceptanceIds: ['A1'], instruction: '改代码' }],
                },
              }),
            };
          }),
          stop: () => {},
        }),
      } : null,
    });
    try {
      const { spA, env, scopeFor, spacesManager } = h;
      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;

      // 默认讨论（两次），复用同一账本累计扣费到 maxCalls=2，第 3 次被账本拦下（零调用）
      const d1 = await pmA.handleOwnerMessage({ text: '方案一和方案二怎么选？' });
      assert.equal(d1.ok, true);
      assert.equal(d1.mode, 'discuss');
      assert.equal(d1.planCreated, false);
      assert.equal(d1.budgetSnapshot.callsUsed, 1);

      const d2 = await pmA.handleOwnerMessage({ text: '继续分析边界情况' });
      assert.equal(d2.ok, true);
      assert.equal(d2.budgetSnapshot.callsUsed, 2);

      // 显式出计划才调用规划并产生草稿
      const pRes = await pmA.handleOwnerMessage({ action: 'plan', text: '现在出正式计划' });
      assert.equal(pRes.ok, true, JSON.stringify(pRes));
      assert.ok(pRes.draft && pRes.draft.planId);

      // Muse 12-05 19:20 裁定 #41：聊天无需起草卡，与免费讨论共用本日额度。
      spacesManager.setSpaceLeader({ spaceId: spA.spaceId, providerId: 'deepseek' });
      const paid = await pmA.handleOwnerMessage({ action: 'discuss', text: '用付费模型讨论' });
      assert.equal(paid.ok, true, JSON.stringify(paid));
      assert.equal(paid.draftingCard, undefined);
      assert.equal(pmA.getState().pendingDraftingCard, null);
      assert.equal(paid.budgetSnapshot.callsUsed, 3);
      assert.ok(paid.budgetSnapshot.spendTotalsByUnit.cny_fen > 0);
      const exhausted = await pmA.handleOwnerMessage({ text: '第四次超额讨论' });
      assert.equal(exhausted.error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(dsCount, 1, '超预算讨论必须零调用');

      // 定格 C 不反问：生产配置下 projectMember:answer 返回 MEMBER_QUESTIONS_UNAVAILABLE
      const ansC = await env.invoke('projectMember:answer', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        questionId: 'q1',
        eventId: 'ev1',
        questionRevision: 1,
        answer: '继续',
        requestId: 'c-ans-1',
      });
      assert.equal(ansC.error, 'MEMBER_QUESTIONS_UNAVAILABLE');
      // X26 文案：继续指向计划卡，内部阶段名不再显示。
      assert.match(ansC.detail, /这个问题先在计划卡里回答/);
    } finally {
      h.cleanup();
    }
  });

  await test('X15 #41 主群与成员私聊共用日费用硬上限，超额零调用', async () => {
    const h = makeSpaceHarness({
      autonomyV2: true,
      pricingTable: {
        'deepseek:deepseek-v4-pro': { billingMode: 'per_token', paid: true, unit: 'cny_fen',
          inputPer1M: 0, outputPer1M: 72000, perCallAmount: 0, enforceableCap: true },
      },
      getProvider: () => ({
        projectChat: async () => ({ ok: true, message: { content: '已到账' }, usage: { inputTokens: 1, outputTokens: 200 } }),
      }),
    });
    try {
      const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
      const reply = await pm.handleOwnerMessage({ providerId: 'deepseek', text: '你好' });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.ok(reply.budgetSnapshot.spendTotalsByUnit.cny_fen > 0);
      const capped = await pm.callOwnerChat({
        provider: 'deepseek', model: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: '私聊' }], options: { maxTokens: 4096 },
        send: () => assert.fail('超预算时不得发送'),
      });
      assert.equal(capped.error, 'SPEND_BUDGET_EXCEEDED');
      assert.equal(pm.getState().pendingDraftingCard, null);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-G ④⑤ IPC 安全边界：起草卡只传卡 ID 与决定；切群迟到批准无效；方向澄清与独立候选 IPC 闭环', async () => {
    let executed = 0;
    let nextLeaderText = 'done';
    const h = makeSpaceHarness({
      getDefaultLeader: () => 'openai',
      autonomyV2: true,
      workerExecutor: (id) => id === 'openai' ? {
        start: (req) => ({
          result: Promise.resolve().then(() => {
            if (req.mode === 'read-only') return { ok: true, text: nextLeaderText };
            executed++;
            return { ok: true, text: 'done' };
          }),
          stop: () => {},
        }),
      } : null,
    });
    try {
      const { spA, spB, env, scopeFor, spacesManager } = h;
      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;
      const scopeALeader = scopeFor('leader', spA.spaceId);
      const scopeAMain = scopeFor('main', spA.spaceId);

      // 1) 付费起草卡 IPC 严禁传入 paidGrants / amount / budget / card / actor
      const cardCreated = pmA.createPendingDraftingCard({ providerId: 'deepseek', maxCalls: 3, goal: 'IPC 防伪造' });
      assert.equal(cardCreated.ok, true);
      for (const badPayload of [
        { paidGrants: [{ provider: 'deepseek', maxSpend: 999999 }] },
        { amount: 9999 },
        { budget: { maxSpend: [{ unit: 'cny_fen', amount: 99999 }] } },
        { card: { cardId: 'fake' } },
        { actor: { id: 'evil', role: 'owner' } },
      ]) {
        const bad = await env.invoke('leader:decideDraftingCard', env.getLeaderWindow(), {
          scope: scopeALeader,
          cardId: cardCreated.card.cardId,
          decision: 'approve',
          requestId: 'bad-dc-' + Math.random().toString(36).slice(2),
          ...badPayload,
        });
        assert.equal(bad.ok, false);
        assert.equal(bad.error, 'FORBIDDEN_PAYLOAD_FIELD', JSON.stringify(bad));
      }

      // 2) 独立候选 IPC：切群后旧群迟到批准/选择/起草卡审批全部返回 STALE_CONTEXT 且零执行
      const setIndep = await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeAMain, mode: 'independent', modeRevision: 0, requestId: 'indep-mode-1',
      });
      assert.equal(setIndep.ok, true);
      const propIndep = await env.invoke('projectMember:proposeIndependent', env.getLeaderWindow(), {
        scope: scopeALeader,
        goal: '两份独立',
        acceptance: [{ id: 'A1', text: '测试通过' }],
        testCommand: 'npm test',
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
        requestId: 'indep-prop-1',
      });
      assert.equal(propIndep.ok, true, JSON.stringify(propIndep));

      // 切到 B 群
      spacesManager.selectSpace(spB.spaceId);
      const lateConfirmIndep = await env.invoke('projectMember:confirmIndependent', env.getMainWindow(), {
        scope: scopeAMain,
        planId: propIndep.draft.planId,
        revision: propIndep.draft.revision,
        expectedModeRevision: 1,
        requestId: 'late-indep-conf',
      });
      assert.equal(lateConfirmIndep.error, 'STALE_CONTEXT');

      const lateDraftCard = await env.invoke('leader:decideDraftingCard', env.getMainWindow(), {
        scope: scopeAMain,
        cardId: cardCreated.card.cardId,
        decision: 'approve',
        requestId: 'late-dc-1',
      });
      assert.equal(lateDraftCard.error, 'STALE_CONTEXT');

      const lateSelect = await env.invoke('projectMember:selectCandidate', env.getLeaderWindow(), {
        scope: scopeALeader,
        runId: 'run-missing',
        round: 1,
        candidateId: 'cand-1',
        candidateVersion: 1,
        requestId: 'late-sel-1',
      });
      assert.equal(lateSelect.error, 'STALE_CONTEXT');
      assert.equal(executed, 0);

      // 切回 A 群，正常通过 IPC 批准待批起草卡（只传 cardId 与 decision）
      spacesManager.selectSpace(spA.spaceId);
      const scopeA2 = scopeFor('main', spA.spaceId);
      // 切到 independent 时之前的 cardCreated modeRevision=0 已失效，新建当前 modeRevision=1 卡片走完合法审批
      const card2 = pmA.createPendingDraftingCard({ providerId: 'deepseek', maxCalls: 3, goal: '合法审批' });
      const okDc = await env.invoke('leader:decideDraftingCard', env.getMainWindow(), {
        scope: scopeA2,
        cardId: card2.card.cardId,
        decision: 'approve',
        expectedModeRevision: 1,
        requestId: 'ok-dc-1',
      });
      assert.equal(okDc.ok, true, JSON.stringify(okDc));

      // 3) leader:answerClarification IPC：切回 auto 模式后产生真实方向澄清 → 切群返回 STALE_CONTEXT → 切回并忽略伪造身份成功作答
      assert.equal(pmA.setMemberMode({ mode: 'auto', modeRevision: 1 }).ok, true);
      nextLeaderText = JSON.stringify({
        clarification: {
          questions: [{
            id: 'q1',
            prompt: '优先走哪条方向？',
            options: [
              { id: 'opt-a', label: '方案 A（最小改动）', recommended: true },
              { id: 'opt-b', label: '方案 B（全面重构）', recommended: false },
            ],
          }],
        },
      });
      const clarifyNeed = await pmA.proposeProject({ text: '模糊方向需求' });
      assert.equal(clarifyNeed.ok, true, JSON.stringify(clarifyNeed));
      assert.equal(clarifyNeed.needsClarification, true);
      const reqId = clarifyNeed.requirementId;

      spacesManager.selectSpace(spB.spaceId);
      const staleClarify = await env.invoke('leader:answerClarification', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        requirementId: reqId,
        answers: { q1: 'opt-a' },
      });
      assert.equal(staleClarify.ok, false);
      assert.equal(staleClarify.error, 'STALE_CONTEXT');

      spacesManager.selectSpace(spA.spaceId);
      const clarifyResult = await env.invoke('leader:answerClarification', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        requirementId: reqId,
        answers: { q1: 'opt-b' },
        ownerWho: { id: 'evil-spoof', role: 'member' },
      });
      assert.equal(clarifyResult.ok, true, JSON.stringify(clarifyResult));
      assert.equal(clarifyResult.requirementId, reqId);
      assert.equal(clarifyResult.resolved?.[0]?.optionId, 'opt-b');
    } finally {
      h.cleanup();
    }
  });

  await test('R10-G ⑤ 旧账收口：P3-1 错误码收敛 / P3-2 非法 allowedPaths / P3-4 依赖映射 / P2-3 memberProposal 透传', async () => {
    // 1) R10-FFR P3-4：mapGateAddedDependencies 去掉 kind 分支，仅认 from===null && to!==null
    assert.deepEqual(
      mapGateAddedDependencies({
        dependencyChanges: {
          packages: [
            { name: 'updated-pkg', kind: 'added', from: '1.0.0', to: '2.0.0', group: 'dependencies' },
            { name: 'real-new', from: null, to: '^1.2.3', group: 'devDependencies' },
          ],
        },
      }),
      [{ name: 'real-new', version: '^1.2.3', section: 'devDependencies', source: 'package.json' }],
    );

    const h = makeSpaceHarness({
      autonomyV2: true,
      workerExecutor: (id) => id === 'openai' ? {
        start: () => ({
          result: Promise.resolve({
            ok: true,
            text: JSON.stringify({
              memberProposal: {
                goal: '用 Qoder 实现',
                acceptance: [{ id: 'A1', text: '过测试' }],
                memberId: 'qoder',
                selectionReason: '需要沙盒写手',
              },
            }),
          }),
          stop: () => {},
        }),
      } : null,
    });
    try {
      const { spA, env, scopeFor, spacesManager, root } = h;
      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;

      // 2) R10-FFR P3-2：proposeIndependentCandidates 拒绝非法 allowedPaths
      pmA.setMemberMode({ mode: 'independent', modeRevision: 0 });
      for (const badPaths of [[], [''], ['/etc/passwd'], ['../secret'], ['src\\a.js']]) {
        const badRes = await pmA.proposeIndependentCandidates({
          goal: '非法写范围',
          acceptance: [{ id: 'A1', text: '通过' }],
          testCommand: 'npm test',
          allowedPaths: badPaths,
          members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
        });
        assert.equal(badRes.ok, false);
        assert.equal(badRes.error, 'INVALID_WRITE_SCOPE', `allowedPaths=${JSON.stringify(badPaths)} 应拒收`);
      }

      // 3) R10-BR P3-1：readView 遇到 readMemberViews 抛错时在 IPC 边界转成错误码返回，不把异常文本漏给渲染进程
      const rtA = spacesManager.getRuntime(spA.spaceId);
      const origReadView = rtA.leader.readView;
      rtA.leader.readView = () => {
        throw Object.assign(new Error('INTERNAL_SECRET_PATH=/Users/secret/token'), { code: 'LOG_CORRUPT' });
      };
      try {
        const rvErr = await env.invoke('projectMember:readView', env.getMainWindow(), {
          scope: scopeFor('main', spA.spaceId),
          view: 'both',
        });
        assert.equal(rvErr.ok, false);
        assert.equal(rvErr.error, 'LOG_CORRUPT');
        assert.equal(JSON.stringify(rvErr).includes('INTERNAL_SECRET_PATH'), false);
      } finally {
        rtA.leader.readView = origReadView;
      }

      // 4) R10-DR P2-3：memberProposal 提前返回仍透传 projectNotesNotice 与 collapsibleDetails
      pmA.setMemberMode({ mode: 'auto', modeRevision: 1 });
      const bigNotes = '# 手写笔记\n' + '笔记内容 '.repeat(5000);
      fs.writeFileSync(path.join(h.projA, 'PROJECT.md'), `${bigNotes}\n<!-- my-agent:managed:start -->\n<!-- my-agent:managed:end -->\n`, 'utf8');
      // 注入 qoder 沙盒可用以开启 memberWriterReady
      const pmWithQoder = createProjectManager({
        getDefaultLeader: () => 'openai',
        spaceId: spA.spaceId,
        autonomyEventsV2: true,
        autonomyDataDir: path.join(root, 'userdata', 'qoder-autonomy'),
        memberDataDir: path.join(root, 'userdata', 'qoder-members'),
        lockDir: path.join(root, 'locks-q'),
        backupBaseDir: path.join(root, 'backups-q'),
        groupChat: createGroupChat({ spaceId: spA.spaceId, getProvider: () => null, availabilityOf: async () => false }),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'zhipu' }),
        getReviewerProvider: (id) => (id === 'zhipu' ? { projectChat: async () => ({ ok: true, message: { content: '{}' } }) } : null),
        qoderSandboxWriter: { getSandboxConfirmStatus: async () => ({ cliAvailable: true, askSupport: 'unsupported' }) },
        experimentalQoderSandbox: true,
        workerRegistry: {
          ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
          getExecutor: (id) => (id === 'openai' ? {
            start: () => ({
              result: Promise.resolve({
                ok: true,
                text: JSON.stringify({
                  memberProposal: {
                    goal: '用 Qoder 实现',
                    acceptance: [{ id: 'A1', text: '过测试' }],
                    memberId: 'qoder',
                    selectionReason: '需要沙盒写手',
                  },
                }),
              }),
              stop: () => {},
            }),
          } : null),
        },
        parseMemberPlan: (obj) => (obj?.memberProposal ? { ok: true, proposal: obj.memberProposal } : { ok: false }),
      });
      try {
        assert.equal(pmWithQoder.bindFolder(h.projA).ok, true);
        const mpRes = await pmWithQoder.proposeProject({ text: '交给 Qoder 改', experimentalQoderSandbox: true });
        assert.equal(mpRes.ok, true, JSON.stringify(mpRes));
        assert.equal(mpRes.draft.projectNotesTruncated, true);
        assert.match(mpRes.draft.projectNotesNotice || '', /笔记太长/);
        assert.ok(mpRes.draft.collapsibleDetails && mpRes.draft.collapsibleDetails.defaultCollapsed === true);
      } finally {
        pmWithQoder.closeMemberStores();
      }
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GF ① 旧已批卡的 ID 和回执在切模式后禁止讨论与起草', async () => {
    let paidCalls = 0;
    const h = makeSpaceHarness({
      autonomyV2: true,
      getProvider: () => ({
        projectChat: async () => {
          paidCalls++;
          return { ok: true, message: { content: '付费回复' } };
        },
      }),
    });
    try {
      const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
      const pending = pm.createPendingDraftingCard({ providerId: 'deepseek', maxCalls: 8, goal: '批准当前模式' });
      assert.equal(pending.ok, true);
      const draftingCardId = pending.card.cardId;
      const approved = pm.decidePendingDraftingCard({ cardId: draftingCardId, decision: 'approve' });
      assert.equal(approved.ok, true);
      const errors = [];
      for (const [mode, modeRevision] of [['group', 0], ['independent', 1], ['auto', 2]]) {
        assert.equal(pm.setMemberMode({ mode, modeRevision }).ok, true);
        for (const ref of [{ draftingCardId }, { draftingApprovalRef: approved.approvalRef }]) {
          for (const action of ['discuss', 'plan']) {
            const result = await pm.handleOwnerMessage({ ...ref, action, providerId: 'deepseek', text: '尝试复用旧卡' });
            errors.push(result.error);
          }
        }
      }
      assert.equal(paidCalls, 0, '旧卡必须零付费调用');
      assert.deepEqual(errors, Array(12).fill('STALE_REVISION'));
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GF ② 切模式继续沿用同一免费讨论额度', async () => {
    let calls = 0;
    const h = makeSpaceHarness({
      getDefaultLeader: () => 'openai',
      autonomyV2: true,
      defaultDiscussionMaxCalls: 1,
      workerExecutor: id => id === 'openai' ? {
        start: () => {
          calls++;
          return { result: Promise.resolve({ ok: true, text: '免费讨论' }), stop: () => {} };
        },
      } : null,
    });
    try {
      const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
      assert.equal((await pm.handleOwnerMessage({ text: '用完额度' })).budgetSnapshot.callsUsed, 1);
      assert.equal(pm.setMemberMode({ mode: 'group', modeRevision: 0 }).ok, true);
      assert.equal((await pm.handleOwnerMessage({ text: '切模式后再试' })).error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(calls, 1);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GF ③ 免费讨论失败归还额度，已发付费失败照常记账', async () => {
    let paidCalls = 0;
    let cliFailure = 'CLI_NOT_FOUND';
    let cliAvailable = false;
    const h = makeSpaceHarness({
      autonomyV2: true,
      defaultDiscussionMaxCalls: 2,
      projectAvailabilityOf: async id => ({ available: id === 'openai' ? cliAvailable : id === 'deepseek' }),
      getProvider: () => ({
        projectChat: async () => {
          paidCalls++;
          throw new Error('网络调用中断');
        },
      }),
      workerExecutor: id => id === 'openai' ? {
        start: () => ({
          result: Promise.resolve(cliFailure ? { ok: false, error: cliFailure } : { ok: true, text: '已恢复' }),
          stop: () => {},
        }),
      } : null,
    });
    try {
      const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
      const discuss = (providerId, payload = {}) => pm.handleOwnerMessage({ providerId, text: '讨论', ...payload });
      assert.equal((await discuss('openai')).error, 'CLI_NOT_FOUND', '解析失败');
      cliAvailable = true;
      assert.equal((await discuss('openai')).error, 'CLI_NOT_FOUND', '启动失败');
      cliFailure = 'HTTP_ERROR';
      assert.equal((await discuss('openai')).error, 'HTTP_ERROR', '调用失败');
      cliFailure = null;
      const recovered = await discuss('openai');
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      assert.equal(recovered.budgetSnapshot.callsUsed, 1);
      // Muse 12-05 19:20 裁定 #41：付费失败保持账本占位，后续全渠道聊天受同一日额度约束。
      assert.equal((await discuss('deepseek')).error, 'HTTP');
      assert.equal((await discuss('deepseek')).error, 'CALL_BUDGET_EXCEEDED');
      assert.equal((await discuss('openai')).error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(paidCalls, 1);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GF ④ 普通运行结束时激活并持久化下一任负责人', async () => {
    const plan = {
      schemaVersion: 1,
      title: '普通派工',
      tasks: [{ id: 'T1', title: '写说明', providerId: 'deepseek', instruction: '写说明', kind: 'code', capability: 'text', dependsOn: [] }],
    };
    let finishWork;
    const work = new Promise(resolve => { finishWork = resolve; });
    const h = makeSpaceHarness({
      autonomyV2: false,
      getDefaultLeader: () => 'openai',
      getProvider: id => ({
        getCliAvailability: async () => ({ available: true }),
        chatCli: async () => ({ ok: true, message: { content: JSON.stringify(plan) } }),
        chat: () => id === 'deepseek' ? work : Promise.resolve({ ok: true, message: { content: '完成' } }),
      }),
    });
    try {
      const leader = h.spacesManager.getRuntime('casual').leader;
      const proposal = await leader.propose({ text: '写说明', skipFolderSearch: true });
      assert.equal(proposal.ok, true, JSON.stringify(proposal));
      const { planId, revision } = proposal.draft;
      const run = await leader.dispatch({ planId, revision });
      assert.equal(run.ok, true, JSON.stringify(run));
      try {
        const change = h.spacesManager.setSpaceLeader({ spaceId: 'casual', providerId: 'deepseek' });
        assert.equal(change.scheduled, true);
        assert.equal(leader.getState().selectedLeaderProvider, 'auto');
      } finally {
        finishWork({ ok: true, message: { content: '说明' } });
        await run.done;
      }
      assert.equal(leader.getState().selectedLeaderProvider, 'deepseek');
      const reopened = h.buildManager();
      assert.equal(reopened.getSpaceMeta('casual').leaderBinding.pending, null);
      assert.equal(reopened.getRuntime('casual').leader.getState().selectedLeaderProvider, 'deepseek');
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GF ⑤ 闲聊明确拒绝付费负责人，自动选择零付费调用', async () => {
    let cliAvailable = true;
    let paidCalls = 0;
    const h = makeSpaceHarness({
      autonomyV2: true,
      getProvider: id => ({
        getCliAvailability: async () => ({ available: cliAvailable }),
        chatCli: async () => ({ ok: true, message: { content: '订阅回复' } }),
        chat: async () => {
          assert.equal(id, 'deepseek');
          paidCalls++;
          return { ok: true, message: { content: '付费回复' } };
        },
      }),
    });
    try {
      const leader = h.spacesManager.getRuntime('casual').leader;
      assert.equal(h.spacesManager.setSpaceLeader({ spaceId: 'casual', providerId: 'deepseek' }).ok, true);
      const paid = await leader.handleOwnerMessage({ text: '聊聊' });
      assert.equal(paid.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(paid.detail, '闲聊不支持付费负责人，请换免费/订阅负责人或进项目群');
      assert.equal((await leader.handleOwnerMessage({ providerId: 'openai', text: '订阅讨论' })).ok, true);
      assert.equal(h.spacesManager.setSpaceLeader({ spaceId: 'casual', providerId: 'auto' }).ok, true);
      cliAvailable = false;
      assert.equal((await leader.handleOwnerMessage({ text: '自动讨论' })).ok, false);
      assert.equal(paidCalls, 0);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GG ① 取回付费授权后切模式，讨论与起草均拒发', async () => {
    let paidCalls = 0;
    let switchAtAvailability = null;
    let deepseekChecks = 0;
    const h = makeSpaceHarness({
      autonomyV2: true,
      projectAvailabilityOf: async (id) => {
        if (id === 'deepseek' && switchAtAvailability && ++deepseekChecks === 2) {
          const changeMode = switchAtAvailability;
          switchAtAvailability = null;
          changeMode();
        }
        return { available: id === 'openai' || id === 'deepseek' };
      },
      getProvider: () => ({
        projectChat: async () => {
          paidCalls++;
          return { ok: true, message: { content: '付费回复' } };
        },
      }),
    });
    try {
      const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
      const errors = [];
      for (const [action, mode, modeRevision] of [['discuss', 'group', 0], ['plan', 'auto', 1]]) {
        const pending = pm.createPendingDraftingCard({ providerId: 'deepseek', goal: '允许当前模式', maxCalls: 1 });
        assert.equal(pending.ok, true, JSON.stringify(pending));
        const draftingCardId = pending.card.cardId;
        const approval = pm.decidePendingDraftingCard({ cardId: draftingCardId, decision: 'approve', expectedModeRevision: modeRevision });
        assert.equal(approval.ok, true, JSON.stringify(approval));
        deepseekChecks = 0;
        switchAtAvailability = () => assert.equal(pm.setMemberMode({ mode, modeRevision }).ok, true);
        // 讨论显式取卡，起草隐式复用活跃的已批卡。
        const payload = action === 'discuss' ? { draftingCardId } : {};
        const result = await pm.handleOwnerMessage({ ...payload, action, providerId: 'deepseek', text: '预算前切模式' });
        assert.equal(switchAtAvailability, null, '必须在适配器可用性检查期间切换');
        errors.push(result.error);
      }
      assert.equal(paidCalls, 0, '切模式后两个入口都必须零付费调用');
      assert.deepEqual(errors, ['STALE_REVISION', 'STALE_REVISION']);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GG ② 免费讨论按本机日期换账本，当天重启与切模式保持额度', async () => {
    let now = new Date(2026, 10, 28, 23, 59).getTime();
    let calls = 0;
    let markDispatched;
    let finish;
    const dispatched = new Promise(resolve => { markDispatched = resolve; });
    const interrupted = new Promise(resolve => { finish = resolve; });
    const h = makeSpaceHarness({
      getDefaultLeader: () => 'openai',
      autonomyV2: true,
      now: () => now,
      defaultDiscussionMaxCalls: 1,
      workerExecutor: id => id === 'openai' ? {
        start: () => {
          calls++;
          markDispatched();
          return {
            result: calls === 1 ? interrupted : Promise.resolve({ ok: true, text: '次日免费讨论' }),
            stop: () => {},
          };
        },
      } : null,
    });
    const pm = h.spacesManager.getRuntime(h.spA.spaceId).leader.projectManager;
    const pending = pm.handleOwnerMessage({ text: '崩溃前已记录发送意图' });
    try {
      await Promise.race([dispatched, pending.then(result => assert.fail(JSON.stringify(result)))]);
      assert.equal(pm.setMemberMode({ mode: 'group', modeRevision: 0 }).ok, true);
      pm.closeMemberStores();
      const reopenedManager = h.buildManager();
      const reopened = reopenedManager.getRuntime(h.spA.spaceId).leader.projectManager;
      const blocked = await reopened.handleOwnerMessage({ text: '同日重启' });
      assert.equal(blocked.error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(calls, 1);

      now = new Date(2026, 10, 29, 0, 1).getTime();
      const nextDay = await reopened.handleOwnerMessage({ text: '跨本机午夜' });
      assert.equal(nextDay.ok, true, JSON.stringify(nextDay));
      assert.equal(nextDay.budgetSnapshot.callsUsed, 1);
      assert.equal(calls, 2);
      await reopenedManager.flushAll();
      reopened.closeMemberStores();
      const restartedAgain = h.buildManager().getRuntime(h.spA.spaceId).leader.projectManager;
      assert.equal((await restartedAgain.handleOwnerMessage({ text: '次日用完后重启' })).error, 'CALL_BUDGET_EXCEEDED');
      restartedAgain.closeMemberStores();
    } finally {
      finish({ ok: true, text: '旧账本迟到结果' });
      await pending;
      h.cleanup();
    }
  });

  await test('R10-GG ③ 免费讨论上限只取宿主，leader:message 清除伪造字段', async () => {
    const h = makeSpaceHarness({
      autonomyV2: true,
      defaultDiscussionMaxCalls: 1,
      workerExecutor: id => id === 'openai' ? {
        start: () => ({ result: Promise.resolve({ ok: true, text: '项目讨论' }), stop: () => {} }),
      } : null,
    });
    try {
      const { spacesManager, spA } = h;
      const project = spacesManager.getRuntime(spA.spaceId).leader.projectManager;
      const casual = spacesManager.getRuntime('casual').leader;
      for (const target of [project, casual]) {
        const payload = { text: '试图覆盖额度', discussionMaxCalls: 50 };
        const first = await target.handleOwnerMessage(payload);
        assert.equal(first.ok, true, JSON.stringify(first));
        assert.equal(first.budgetSnapshot.maxCalls, 1);
        assert.equal((await target.handleOwnerMessage(payload)).error, 'CALL_BUDGET_EXCEEDED');
      }

      const main = READ('main.js');
      const start = main.indexOf("ipcMain.handle('leader:message',");
      const end = main.indexOf("ipcMain.handle('leader:dispatch',", start);
      assert.ok(start >= 0 && end > start);
      let messageHandler;
      const received = [];
      vm.runInNewContext(main.slice(start, end), {
        ipcMain: { handle: (_channel, handler) => { messageHandler = handler; } },
        isLeaderWindowSender: () => true,
        spacesManager: {
          validateScope: () => ({ ok: true, spaceId: 'casual' }),
          getSpaceMeta: () => ({ isCasual: true }),
          getRuntime: () => ({ leader: { handleOwnerMessage: async payload => { received.push(payload); return { ok: true }; } } }),
        },
      });
      assert.equal((await messageHandler({}, { text: '讨论', discussionMaxCalls: 50 })).ok, true);
      assert.equal(received.length, 1);
      assert.equal(received[0].text, '讨论');
      assert.equal(Object.hasOwn(received[0], 'discussionMaxCalls'), false);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GG ④ 闲聊出计划明确拒绝付费负责人且零付费调用', async () => {
    let paidCalls = 0;
    const h = makeSpaceHarness({
      autonomyV2: true,
      getProvider: (id) => ({
        getCliAvailability: async () => ({ available: true }),
        chatCli: async () => ({ ok: false, error: 'CLI_NOT_FOUND' }),
        chat: async () => {
          if (id === 'deepseek') paidCalls++;
          return { ok: false };
        },
      }),
    });
    try {
      const leader = h.spacesManager.getRuntime('casual').leader;
      assert.equal(h.spacesManager.setSpaceLeader({ spaceId: 'casual', providerId: 'deepseek' }).ok, true);
      const payload = { text: '出一个计划', skipFolderSearch: true };
      for (const result of [await leader.propose(payload), await leader.handleOwnerMessage({ ...payload, action: 'plan' })]) {
        assert.equal(result.error, 'PAID_DRAFTING_UNAUTHORIZED');
        assert.equal(result.detail, '闲聊不支持付费负责人，请换免费/订阅负责人或进项目群');
      }
      assert.equal((await leader.propose({ ...payload, providerId: 'auto' })).ok, false);
      assert.equal(paidCalls, 0);
    } finally {
      h.cleanup();
    }
  });

  await test('R10-GG ⑤ 启动时激活无在途运行的负责人变更并持久化', async () => {
    const h = makeSpaceHarness();
    try {
      const { indexPath } = h.spacesManager;
      const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const casual = index.spaces.find(space => space.spaceId === 'casual');
      casual.leaderBinding.settingsRevision = 1;
      casual.leaderBinding.pending = {
        providerId: 'deepseek', model: 'deepseek-v4-pro', settingsRevision: 2,
        effectiveRound: null, runId: 'prun-previous-process', nextRunOnly: true,
      };
      fs.writeFileSync(indexPath, JSON.stringify(index));
      const reopened = h.buildManager();
      assert.equal(reopened.getRuntime('casual').leader.getState().selectedLeaderProvider, 'deepseek');
      const persisted = JSON.parse(fs.readFileSync(indexPath, 'utf8')).spaces.find(space => space.spaceId === 'casual');
      assert.deepEqual(persisted.leaderBinding, {
        providerId: 'deepseek', model: 'deepseek-v4-pro', settingsRevision: 2, pending: null,
      });
    } finally {
      h.cleanup();
    }
  });

  await test('R10-G ⑥ 默认按群开关关闭（autonomyEventsV2=false），主进程默认配置不开', async () => {
    const h = makeSpaceHarness({ autonomyV2: false });
    try {
      const { spA, spacesManager } = h;
      assert.equal(spacesManager.isSpaceAutonomyV2Enabled(spA.spaceId), false);
      const pmA = spacesManager.getRuntime(spA.spaceId).leader.projectManager;
      assert.equal(pmA.isAutonomyV2Enabled(), false);
      const indepDisabled = await pmA.proposeIndependentCandidates({
        goal: '关开关禁独立',
        acceptance: [{ id: 'A1', text: 'ok' }],
        members: [{ memberId: 'openai', provider: 'openai', model: 'codex-cli', estimatedCalls: 1 }],
      });
      assert.equal(indepDisabled.ok, false);
      assert.equal(indepDisabled.error, 'AUTONOMY_DISABLED');

      const mainSrc = READ('main.js');
      assert.match(mainSrc, /isSpaceAutonomyV2Enabled:/);
      assert.equal(/\bautonomyEventsV2:\s*true\b/.test(mainSrc), false, 'main.js 绝不允许默认打开 autonomyEventsV2');
    } finally {
      h.cleanup();
    }
  });
}

module.exports = { runR10GroupTests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runR10GroupTests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('PASS', name);
      } catch (err) {
        failed++;
        console.error('FAIL', name, err && err.stack ? err.stack : err);
      }
    });
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  })();
}
