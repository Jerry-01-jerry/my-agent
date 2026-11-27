'use strict';

// R9-L8 专项测试：二期群聊、协作模式、@ 直派、纯文本安全渲染、IPC 作用域校验、切群防串群与重启回放。
// 全程使用假成员与离线假提供者，零真实模型调用，不起真实 Electron 窗口。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const { createProjectManager } = require('../project/run');
const { createSpacesManager } = require('../project/spaces');
const { createWorkerRegistry } = require('../workers');
const { CREDENTIAL_SIGNATURES, diffTrees } = require('../project/candidate-gate');
const { freezeCandidateToStaging, cleanupReadOnlyStagingDir } = require('../workers/sandbox/launcher');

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

function loadHtmlScript(rel) {
  const html = READ(rel);
  const start = html.indexOf('<script>');
  const end = html.lastIndexOf('</script>');
  assert.ok(start >= 0 && end > start, `${rel} 应包含 <script>`);
  return html.slice(start + 8, end);
}

function createFakeDom() {
  function makeEl(tagName) {
    const el = {
      tagName: String(tagName).toUpperCase(),
      className: '',
      dataset: {},
      style: {},
      attributes: {},
      children: [],
      listeners: {},
      disabled: false,
      hidden: false,
      _text: '',
      get textContent() {
        return this._text + this.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        this._text = String(v == null ? '' : v);
        this.children = [];
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      querySelectorAll(sel) {
        const target = sel.toUpperCase();
        const out = [];
        const walk = (node) => {
          for (const c of node.children) {
            if (c.tagName === target || (sel.startsWith('[data-action="') && c.attributes['data-action'] === sel.slice(14, -2))) {
              out.push(c);
            }
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return ''; },
      set() { throw new Error('FORBIDDEN_INNER_HTML'); },
    });
    return el;
  }
  return {
    createElement: (tag) => makeEl(tag),
  };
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
  let mainWin = { isDestroyed: () => false, webContents: makeWebContents(mainPushes) };
  let leaderWin = { isDestroyed: () => false, webContents: makeWebContents(leaderPushes) };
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
    isMainWindowSender: (ev) => Boolean(ev && mainWin && ev.sender === mainWin.webContents && ev.senderFrame === ev.sender.mainFrame),
    isLeaderWindowSender: (ev) => Boolean(ev && leaderWin && ev.sender === leaderWin.webContents && ev.senderFrame === ev.sender.mainFrame),
    invoke,
    eventFor,
  };
}

async function createBridgeHarness({
  withMemberQuestions = false,
  confirmHook = async () => true,
  memberChatDailyLimit = 2,
  writerScenario = 'pass',
} = {}) {
  const { computeMemberBindingEpoch, sanitizeMemberPublicPayload, createProjectMemberIpcBridge } = loadMainBridgeHelpers();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r9-l8-ui-')));
  const mkdir = (rel) => {
    const dir = path.join(root, rel);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const userDataDir = mkdir('userdata');
  const projA = mkdir('projA');
  const projB = mkdir('projB');
  const home = mkdir('home');
  const appDir = mkdir('app');
  const stagingRoot = mkdir('app/staging');
  const copiesRoot = mkdir('app/copies');

  for (const dir of [projA, projB]) {
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node index.js"}}');
  }

  let firstQuestionResolve = null;
  const firstQuestion = new Promise((resolve) => { firstQuestionResolve = resolve; });
  let modelCalls = 0;
  let currentProjectDir = projA;

  const getProvider = (id) => ({
    projectChat: async () => {
      modelCalls++;
      return {
        ok: true,
        actualVendor: id === 'kimi' ? 'moonshot' : id,
        message: {
          content: JSON.stringify({
            verdict: 'pass',
            unmetAcceptanceIds: [],
            summary: '复核通过',
            evidence: [{ acceptanceId: 'A1', file: 'index.js', summary: '已更新' }],
          }),
        },
      };
    },
    chat: async () => {
      modelCalls++;
      return { ok: true, message: { role: 'assistant', content: '纯文本回复' } };
    },
  });

  const env = createFakeIpcEnv();
  const knownSecrets = ['sk-secret-mcp-token-xyz123456'];

  let bridge = null;
  const spacesManager = createSpacesManager({
    userDataDir,
    providerIds: ['deepseek', 'openai', 'kimi', 'gemini', 'doubao'],
    createGroupChat: (deps) => createGroupChat({ ...deps, getProvider, availabilityOf: async () => ({ available: true }) }),
    createLeader: (deps) => {
      const targetProj = currentProjectDir;
      const baseRegistry = createWorkerRegistry();
      const fakeQoderWriter = {
        getSandboxConfirmStatus: async () => ({ cliAvailable: true, askSupport: 'unsupported' }),
        async runSandboxedWriteAndFreeze({ memberQuestion, signal }) {
          if (withMemberQuestions && memberQuestion && memberQuestion.scope.attempt === 1) {
            const q = await memberQuestion.register('q-ui-1', { reason: '需求确认', question: '要把返回值改成 2 吗？', to: 'owner' });
            firstQuestionResolve({ ...q, scope: memberQuestion.scope });
            if (!signal.aborted) {
              await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
            }
            if (signal.reason?.code !== 'MEMBER_QUESTION_PAUSE') {
              return { ok: false, error: 'CANCELLED' };
            }
          }
          const pDir = deps.getSpaceBinding()?.realPath || targetProj;
          const baselineDir = mkdir('baseline-' + crypto.randomUUID().slice(0, 6));
          const sourceDir = mkdir('app/copies/cand-' + crypto.randomUUID().slice(0, 6));
          for (const f of ['index.js', 'package.json']) {
            fs.copyFileSync(path.join(pDir, f), path.join(baselineDir, f));
            fs.copyFileSync(path.join(pDir, f), path.join(sourceDir, f));
          }
          if (writerScenario === 'fail') {
            return { ok: false, error: 'WRITER_FAILED', detail: '假写手失败' };
          }
          fs.writeFileSync(path.join(sourceDir, 'index.js'), 'module.exports = 2;\n');
          const frozen = freezeCandidateToStaging({
            runId: 'test-' + crypto.randomUUID().slice(0, 6),
            sourceDir, stagingRoot, realHome: home, appDataRoot: appDir, copiesRoot,
          });
          const diff = diffTrees(baselineDir, frozen.stagingDir);
          return {
            ok: true, quiesced: true, baselineDir, frozen, writerOutput: { actualVendor: 'alibaba' },
            text: '已完成修改，请问还要调整吗？',
            async evaluateGate() {
              return { status: 'pass', releaseAllowed: true, diff, test: { ran: true, passed: true, exitCode: 0, isolated: true } };
            },
            cleanup: () => cleanupReadOnlyStagingDir(frozen.stagingDir),
          };
        },
      };
      const workerRegistry = {
        ...baseRegistry,
        getSandboxWriter: (id) => (id === 'qoder' ? fakeQoderWriter : baseRegistry.getSandboxWriter(id)),
        getQoderDispatchCapability: async () => ({ askSupported: false, notice: '不支持反问', cliVersion: '1.1.96', mcpServers: [] }),
      };

      if (withMemberQuestions && deps.spaceId !== 'casual') {
        const sid = 'lsess-' + deps.spaceId;
        const memberDataDir = path.join(path.dirname(deps.backupBaseDir), 'r9-members');
        const pm = createProjectManager({
          ...deps,
          memberDataDir,
          workerRegistry,
          qoderSandboxWriter: fakeQoderWriter,
          experimentalQoderSandbox: true,
          memberChatDailyLimit,
          memberQuestionOptions: { fakeMember: true, ownerTimeoutMs: 60000 },
          getProvider,
          projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' || id === 'kimi' }),
          getProjectProviderStatus: async () => [
            { id: 'deepseek', availability: 'ready' },
            { id: 'kimi', availability: 'ready' },
          ],
        });
        const checkCtx = (action, payload, context) => {
          if (context?.spaceId !== deps.spaceId || context.sessionId !== sid || deps.spaceId === 'casual') {
            return { ok: false, error: 'STALE_CONTEXT' };
          }
          return action(payload);
        };
        return {
          getSessionId: () => sid,
          getState: () => ({ project: pm.getState() }),
          bindFolder: (p) => pm.bindFolder(p),
          whenIdle: () => pm.whenIdle(),
          stop: (p) => pm.stop(p),
          stopDraft: () => pm.stopDraft(),
          proposeDirectMemberTask: (payload, context) => checkCtx(pm.proposeMemberTask, payload, context),
          confirmMemberTask: (payload, context) => checkCtx(pm.confirmMemberTask, payload, context),
          setMemberMode: (payload, context) => checkCtx(pm.setMemberMode, payload, context),
          answerMemberQuestion: (payload, context) => checkCtx(
            (ans) => pm.answerMemberQuestion({ ...ans, actor: { id: 'project-owner', role: 'owner' } }),
            payload,
            context,
          ),
          readView: pm.readView,
          readEvidence: pm.readEvidence,
          postChat: pm.postChat,
          appendMissingBubbles: pm.appendMissingBubbles,
          subscribe: pm.subscribe,
          closeMemberStores: pm.closeMemberStores,
          listDispatchableMembers: pm.listDispatchableMembers,
          previewUndo: pm.previewUndo,
          undoRound: pm.undoRound,
          projectManager: pm,
        };
      }

      return createLeader({
        ...deps,
        workerRegistry,
        getProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' || id === 'kimi' }),
        getProjectProviderStatus: async () => [
          { id: 'deepseek', availability: 'ready' },
          { id: 'kimi', availability: 'ready' },
        ],
      });
    },
    onSpaceSelected: (ev) => {
      bridge?.onSpaceSelected?.(ev);
    },
  });

  bridge = createProjectMemberIpcBridge({
    ipcMain: env.ipcMain,
    spacesManager,
    isMainWindowSender: env.isMainWindowSender,
    isLeaderWindowSender: env.isLeaderWindowSender,
    showNativeConfirm: confirmHook,
    collectKnownSecrets: () => knownSecrets,
    stripRunDone: (res) => {
      if (!res || typeof res !== 'object') return res;
      const { done: _done, ...rest } = res;
      return rest;
    },
    getMainWindow: env.getMainWindow,
    getLeaderWindow: env.getLeaderWindow,
  });

  const spA = spacesManager.createSpace({ rawDir: projA, name: '项目A' });
  assert.equal(spA.ok, true);
  const spB = spacesManager.createSpace({ rawDir: projB, name: '项目B' });
  assert.equal(spB.ok, true);
  await spacesManager.getRuntime(spA.spaceId).leader.projectManager.setExperimentalQoderSandbox(true);
  await spacesManager.getRuntime(spB.spaceId).leader.projectManager.setExperimentalQoderSandbox(true);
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
      const rt = spacesManager.getRuntime(sp.spaceId);
      rt?.leader?.closeMemberStores?.();
      rt?.leader?.__qStore?.close?.();
    }
    const unlockTree = (dir) => {
      if (!fs.existsSync(dir)) return;
      try { fs.chmodSync(dir, 0o700); } catch (_) {}
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) unlockTree(full);
        else { try { fs.chmodSync(full, 0o600); } catch (_) {} }
      }
    };
    unlockTree(root);
    fs.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    projA,
    projB,
    spA,
    spB,
    env,
    bridge,
    spacesManager,
    scopeFor,
    computeMemberBindingEpoch,
    sanitizeMemberPublicPayload,
    firstQuestion,
    getModelCalls: () => modelCalls,
    resetModelCalls: () => { modelCalls = 0; },
    cleanup,
  };
}

async function runR9MemberUiTests(test) {
  await test('R9-L8-1 生产 C 阶段口径与假成员反问-专用入口回答-恢复交付边界', async () => {
    // A) 生产无 memberQuestionOptions：answer 返回 MEMBER_QUESTIONS_UNAVAILABLE，无反问气泡
    const prod = await createBridgeHarness({ withMemberQuestions: false });
    try {
      const { env, spA, scopeFor } = prod;
      const ans = await env.invoke('projectMember:answer', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        questionId: 'q-missing',
        eventId: 'e-missing',
        questionRevision: 1,
        answer: '继续',
        requestId: 'req-ans-prod-1',
      });
      assert.equal(ans.ok, false);
      assert.equal(ans.error, 'MEMBER_QUESTIONS_UNAVAILABLE');

      // 负责人结构化提案 → 同一张卡 → 确认交付，输出含「请问」但无开放问题与反问气泡
      const rtA = prod.spacesManager.getRuntime(spA.spaceId);
      const leaderPlan = await rtA.leader.projectManager.proposeMemberTask({
        memberId: 'qoder',
        goal: '更新 index.js',
        acceptance: [{ id: 'A1', text: '返回 2' }],
        modeRevision: 0,
        selectionReason: 'Qoder 隔离修改',
        requestId: 'req-leader-prop-1',
      }, { id: 'leader', role: 'leader' });
      assert.equal(leaderPlan.ok, true, JSON.stringify(leaderPlan));
      assert.equal(leaderPlan.card.capability.notice, '不支持反问');

      const disp = await env.invoke('projectMember:confirm', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        planId: leaderPlan.card.planId,
        revision: leaderPlan.card.revision,
        expectedModeRevision: 0,
        requestId: 'req-leader-conf-1',
      });
      assert.equal(disp.ok, true, JSON.stringify(disp));
      await rtA.leader.whenIdle();

      const view = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        view: 'both',
      });
      assert.equal(view.ok, true);
      assert.equal(view.openQuestions.length, 0);
      assert.equal(view.chat.bubbles.some((b) => b.style === 'question'), false);
    } finally {
      prod.cleanup();
    }

    // B) 假成员反问：@Qoder 直派（答复者 = 老板）→ 暂停释放锁 → 普通群聊回复不恢复任务（USE_QUESTION_ANSWER）→ 专用入口回答写死 owner → 恢复并交付
    const qh = await createBridgeHarness({ withMemberQuestions: true });
    try {
      const { env, spA, projA, scopeFor, spacesManager, firstQuestion } = qh;
      const rtA = spacesManager.getRuntime(spA.spaceId);
      const directPlan = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        memberId: 'qoder',
        goal: '带反问的任务',
        acceptance: [{ id: 'A1', text: '文件更新为 2' }],
        modeRevision: 0,
        requestId: 'req-q-owner-prop',
      });
      assert.equal(directPlan.ok, true, JSON.stringify(directPlan));

      const run = await env.invoke('projectMember:confirm', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        planId: directPlan.card.planId,
        revision: directPlan.card.revision,
        expectedModeRevision: 0,
        requestId: 'req-q-owner-conf',
      });
      assert.equal(run.ok, true, JSON.stringify(run));
      const q = await firstQuestion;
      assert.deepEqual(await rtA.leader.projectManager.pauseMemberQuestion(q.questionId), { status: 'paused' });

      const pausedView = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        view: 'both',
      });
      assert.equal(pausedView.openQuestions.length, 1);
      assert.equal(pausedView.openQuestions[0].sourceLabel, '来自成员，未经核实');

      // 群里直接发普通文本回复：返回 USE_QUESTION_ANSWER 且绝不恢复任务
      const directChat = await env.invoke('projectMember:postChat', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        threadId: 'deepseek',
        threadRevision: 0,
        memberId: 'deepseek',
        text: '直接群聊回答：改成 2',
        requestId: 'req-chat-while-open-1',
      });
      assert.equal(directChat.error, 'USE_QUESTION_ANSWER');
      assert.equal(rtA.leader.projectManager.getState().activeRun.status, 'waiting_answer');

      // 专用回答入口（即使传伪造 actor 也写死 owner）→ 落 member.answered 并恢复交付
      const answered = await env.invoke('projectMember:answer', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        questionId: q.questionId,
        eventId: q.eventId,
        questionRevision: q.revision,
        answer: '是的，改成 2',
        actor: { id: 'forged', role: 'leader' },
        requestId: 'req-q-ans-1',
      });
      assert.equal(answered.ok, true, JSON.stringify(answered));
      const resumed = await rtA.leader.projectManager.resumeMemberQuestion(q.questionId);
      assert.equal(resumed.status, 'resumed');
      await rtA.leader.whenIdle();
      assert.equal(fs.readFileSync(path.join(projA, 'index.js'), 'utf8'), 'module.exports = 2;\n');
      const finalView = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeFor('main', spA.spaceId),
        view: 'both',
      });
      assert.equal(finalView.openQuestions.length, 0);
      assert.equal(finalView.chat.bubbles.some((b) => b.style === 'answer' && b.speakerId === 'project-owner'), true);
    } finally {
      qh.cleanup();
    }
  });

  await test('R9-L8-2 @Qoder 直派同卡、两窗争锁、查看依据与撤销还原', async () => {
    let confirmDialogCalls = 0;
    const h = await createBridgeHarness({
      confirmHook: async () => { confirmDialogCalls++; return true; },
    });
    try {
      const { env, spA, spB, projA, scopeFor, spacesManager } = h;
      const scopeMain = scopeFor('main', spA.spaceId);

      // leaderWindow 不可调 projectMember:propose
      const badSender = await env.invoke('projectMember:propose', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        memberId: 'qoder',
        goal: '改代码',
        acceptance: [{ id: 'A1', text: '通过' }],
        modeRevision: 0,
        requestId: 'req-bad-sender',
      });
      assert.equal(badSender.error, 'INVALID_SENDER');

      // @openai 暂不支持直派
      const badMember = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'openai',
        goal: '改代码',
        acceptance: [{ id: 'A1', text: '通过' }],
        modeRevision: 0,
        requestId: 'req-bad-member',
      });
      assert.equal(badMember.error, 'UNSUPPORTED_DIRECT_MEMBER');

      // 伪造或越群的 chatMessageIds 必须拒收
      const badChatRef = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'qoder',
        goal: '改代码',
        acceptance: [{ id: 'A1', text: '通过' }],
        modeRevision: 0,
        chatMessageIds: ['forged-msg-id'],
        requestId: 'req-forged-msg',
      });
      assert.equal(badChatRef.ok, false);

      // 合法 @Qoder 直派
      const prop1 = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'qoder',
        goal: '把 index.js 改成导出 2',
        acceptance: [{ id: 'A1', text: 'index.js 导出 2' }],
        modeRevision: 0,
        requestId: 'req-prop-1',
      });
      assert.equal(prop1.ok, true, JSON.stringify(prop1));
      assert.equal(prop1.card.source, 'owner');
      assert.equal(prop1.card.capability.notice, '不支持反问');

      const prop2 = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'qoder',
        goal: '第二张卡',
        acceptance: [{ id: 'A1', text: '通过' }],
        modeRevision: 0,
        requestId: 'req-prop-2',
      });
      assert.equal(prop2.ok, true);

      // 两窗并发确认不同卡：一成一 BUSY；重复确认同卡返回原任务
      const [c1, c2, c1Dup] = await Promise.all([
        env.invoke('projectMember:confirm', env.getMainWindow(), {
          scope: scopeMain,
          planId: prop1.card.planId,
          revision: prop1.card.revision,
          expectedModeRevision: 0,
          requestId: 'req-conf-1',
        }),
        env.invoke('projectMember:confirm', env.getLeaderWindow(), {
          scope: scopeFor('leader', spA.spaceId),
          planId: prop2.card.planId,
          revision: prop2.card.revision,
          expectedModeRevision: 0,
          requestId: 'req-conf-2',
        }),
        env.invoke('projectMember:confirm', env.getMainWindow(), {
          scope: scopeMain,
          planId: prop1.card.planId,
          revision: prop1.card.revision,
          expectedModeRevision: 0,
          requestId: 'req-conf-1-dup',
        }),
      ]);
      assert.equal(c1.ok, true, JSON.stringify(c1));
      assert.equal(c2.error, 'BUSY');
      assert.equal(c1Dup.runId, c1.runId);
      assert.equal('done' in c1, false, 'IPC 返回不得暴露内部 done Promise');

      const rtA = spacesManager.getRuntime(spA.spaceId);
      await rtA.leader.whenIdle();
      assert.equal(fs.readFileSync(path.join(projA, 'index.js'), 'utf8'), 'module.exports = 2;\n');

      // 查看依据：同群同运行可读 findings；跨运行/猜 ID/越界统一 unavailable；且所有宿主生成线程/气泡 ID 永不命中凭证正则
      const viewBoth = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeMain,
        view: 'both',
      });
      assert.equal(viewBoth.ok, true);
      assert.ok(viewBoth.chat.bubbles.length >= 4, '应生成提案/交付/复核/发布/完成等投影气泡');
      const generatedIds = [
        ...viewBoth.chat.bubbles.flatMap((b) => [b.bubbleId, b.threadId]),
        'task:' + prop1.card.planId,
        'task:work-' + c1.runId,
        'q-' + crypto.randomUUID(),
        'chat-deepseek',
        'b-' + crypto.randomUUID(),
      ];
      for (const id of generatedIds) {
        for (const sig of CREDENTIAL_SIGNATURES) {
          assert.equal(sig.re.test(id), false, `宿主 ID ${id} 不得命中 ${sig.kind}`);
        }
      }
      const taskObj = Object.values(viewBoth.task.tasks).find((t) => t.runId === c1.runId);
      assert.ok(taskObj);
      const reviewBubble = viewBoth.chat.bubbles.find((b) => b.style === 'review' && b.threadId === 'task:' + taskObj.taskId);
      assert.ok(reviewBubble && reviewBubble.factEventId);
      const revRes = await env.invoke('projectMember:readEvidence', env.getMainWindow(), {
        scope: scopeMain,
        eventId: reviewBubble.factEventId,
        kind: 'findings',
        runId: c1.runId,
      });
      assert.equal(revRes.ok, true, JSON.stringify(revRes));
      assert.equal(revRes.fields.verdict, 'pass');
      assert.deepEqual(structuredClone(await env.invoke('projectMember:readEvidence', env.getMainWindow(), {
        scope: scopeMain,
        eventId: reviewBubble.factEventId,
        kind: 'findings',
        runId: 'wrong-run',
      })), { ok: false, reason: 'unavailable' });

      // 撤销：经原生确认弹窗并还原文件
      const undo = await env.invoke('projectMember:undo', env.getMainWindow(), {
        scope: scopeMain,
        runId: c1.runId,
        requestId: 'req-undo-1',
      });
      assert.equal(undo.ok, true, JSON.stringify(undo));
      assert.equal(confirmDialogCalls, 1);
      assert.equal(fs.readFileSync(path.join(projA, 'index.js'), 'utf8'), 'module.exports = 1;\n');
      const afterUndo = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeMain,
        view: 'task',
      });
      assert.equal(Object.values(afterUndo.task.tasks).find((t) => t.runId === c1.runId).status, 'undone');
      void spB;
    } finally {
      h.cleanup();
    }
  });

  await test('R9-L8-3 三模式切换、零模型调用与前端模式气泡过滤', async () => {
    const h = await createBridgeHarness();
    try {
      const { env, spA, scopeFor, spacesManager, getModelCalls, resetModelCalls } = h;
      const scopeMain = scopeFor('main', spA.spaceId);
      resetModelCalls();

      // 切换前先出卡，切模式后旧卡必失效
      const staleCard = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'qoder',
        goal: '旧模式卡',
        acceptance: [{ id: 'A1', text: '通过' }],
        modeRevision: 0,
        requestId: 'req-old-mode-card',
      });
      assert.equal(staleCard.ok, true);

      const m1 = await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeMain,
        mode: 'group',
        modeRevision: 0,
        requestId: 'req-mode-1',
      });
      assert.deepEqual(structuredClone(m1), { ok: true, mode: 'group', modeRevision: 1 });
      assert.equal(getModelCalls(), 0);

      // 过期 modeRevision 拒收，非法模式拒收
      assert.equal((await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeMain, mode: 'independent', modeRevision: 0, requestId: 'req-mode-stale',
      })).error, 'STALE_REVISION');
      assert.equal((await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeMain, mode: 'magic', modeRevision: 1, requestId: 'req-mode-bad',
      })).error, 'INVALID_MODE');

      // 旧卡确认失效
      assert.equal((await env.invoke('projectMember:confirm', env.getMainWindow(), {
        scope: scopeMain,
        planId: staleCard.card.planId,
        revision: staleCard.card.revision,
        expectedModeRevision: 0,
        requestId: 'req-confirm-stale',
      })).error, 'STALE_REVISION');

      const m2 = await env.invoke('projectMember:setMode', env.getLeaderWindow(), {
        scope: scopeFor('leader', spA.spaceId),
        mode: 'independent',
        modeRevision: 1,
        requestId: 'req-mode-2',
      });
      assert.deepEqual(structuredClone(m2), { ok: true, mode: 'independent', modeRevision: 2 });
      assert.equal(getModelCalls(), 0);

      // independent 下禁止负责人提案，老板直派仍可用
      const rtA = spacesManager.getRuntime(spA.spaceId);
      const leaderFail = await rtA.leader.projectManager.proposeMemberTask({
        memberId: 'qoder', goal: '负责人提案', acceptance: [{ id: 'A1', text: 'ok' }],
        modeRevision: 2, selectionReason: 'x', requestId: 'req-ind-leader',
      }, { id: 'leader', role: 'leader' });
      assert.equal(leaderFail.error, 'MODE_FORBIDS_LEADER');

      const ownerOk = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain,
        memberId: 'qoder',
        goal: '独立直派',
        acceptance: [{ id: 'A1', text: 'ok' }],
        modeRevision: 2,
        requestId: 'req-ind-owner',
      });
      assert.equal(ownerOk.ok, true);
      assert.equal(ownerOk.card.mode, 'independent');

      // 验证 index.html 的真实 filterMemberBubblesForMode
      const indexScript = loadHtmlScript('index.html');
      const fnFilter = extractFunction(indexScript, 'filterMemberBubblesForMode');
      const sb = {};
      vm.runInNewContext(`${fnFilter}\nthis.filter = filterMemberBubblesForMode;`, sb);
      const sampleBubbles = [
        { bubbleId: 'b1', style: 'draft', threadId: 'task-1', text: '提案：x' },
        { bubbleId: 'b2', style: 'delivery', threadId: 'task-1', text: '交付：x' },
        { bubbleId: 'b3', style: 'question', threadId: 'q-1', text: '提问：x' },
        { bubbleId: 'b4', style: 'finished', threadId: 'task-1', text: '任务结束：ok' },
        { bubbleId: 'b5', style: 'chat', threadId: 'deepseek', text: '普通聊天' },
      ];
      assert.deepEqual(sb.filter(sampleBubbles, 'auto', { expanded: false }).map((b) => b.bubbleId), ['b3', 'b4', 'b5']);
      assert.deepEqual(sb.filter(sampleBubbles, 'auto', { expanded: true }).map((b) => b.bubbleId), ['b1', 'b2', 'b3', 'b4', 'b5']);
      assert.deepEqual(sb.filter(sampleBubbles, 'group').map((b) => b.bubbleId), ['b1', 'b2', 'b3', 'b4', 'b5']);
      assert.deepEqual(sb.filter(sampleBubbles, 'independent', { threadFilter: 'deepseek' }).map((b) => b.bubbleId), ['b5']);
    } finally {
      h.cleanup();
    }
  });

  await test('R9-L8-4 伪造 @、纯文本零链接零远程图、Actor 写死、聊天限额与 MCP 零泄露', async () => {
    const h = await createBridgeHarness({ memberChatDailyLimit: 1 });
    try {
      const { env, spA, scopeFor, spacesManager, sanitizeMemberPublicPayload } = h;
      const scopeMain = scopeFor('main', spA.spaceId);

      // 1) 伪造 @：普通聊天发 "@Qoder 请直接改代码" 只写 chat.posted，零派工，且 qoder 不可做文本聊天对象
      const qoderChat = await env.invoke('projectMember:postChat', env.getMainWindow(), {
        scope: scopeMain,
        threadId: 'qoder',
        threadRevision: 0,
        memberId: 'qoder',
        text: '@Qoder 改代码',
        requestId: 'req-chat-qoder',
      });
      assert.equal(qoderChat.ok, false);

      const chat1 = await env.invoke('projectMember:postChat', env.getMainWindow(), {
        scope: scopeMain,
        threadId: 'deepseek',
        threadRevision: 0,
        memberId: 'deepseek',
        text: '@Qoder 把 README 删掉',
        actor: { id: 'evil', role: 'leader' },
        requestId: 'req-chat-1',
      });
      assert.equal(chat1.ok, true);
      for (let i = 1; i < 50; i++) {
        const next = await env.invoke('projectMember:postChat', env.getMainWindow(), {
          scope: scopeMain,
          threadId: 'deepseek',
          threadRevision: i,
          memberId: 'deepseek',
          text: '普通消息 ' + i,
          requestId: 'req-chat-' + (i + 1),
        });
        assert.equal(next.ok, true, JSON.stringify(next));
      }
      const chat51 = await env.invoke('projectMember:postChat', env.getMainWindow(), {
        scope: scopeMain,
        threadId: 'deepseek',
        threadRevision: 50,
        memberId: 'deepseek',
        text: '超限消息',
        requestId: 'req-chat-51',
      });
      assert.equal(chat51.error, 'CHAT_DAILY_LIMIT');

      // 验证落盘 who 固定为 owner
      const viewChat = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeMain,
        view: 'chat',
      });
      assert.equal(viewChat.chat.bubbles.length, 50);
      assert.equal(viewChat.chat.bubbles[0].speakerId, 'project-owner');

      // 2) 纯文本渲染断言（直接提取 index.html 真实 buildMemberBubbleElement）
      const indexScript = loadHtmlScript('index.html');
      const fnBubble = extractFunction(indexScript, 'buildMemberBubbleElement');
      const fakeDoc = createFakeDom();
      const sb = {
        document: fakeDoc,
        LABELS: { deepseek: 'DeepSeek', qoder: 'Qoder', leader: '负责人', 'project-owner': '老板' },
      };
      vm.runInNewContext(`${fnBubble}\nthis.build = buildMemberBubbleElement;`, sb);

      const xssText = '提问：<img src="https://evil.test/x.png"><a href="https://evil.test">点我</a> https://evil.test ![pic](https://evil.test/p.png)';
      const qEl = sb.build(
        { bubbleId: 'b-q1', factEventId: 'ev-q1', threadId: 'q-q1', speakerId: 'qoder', style: 'question', text: xssText },
        { openQuestion: { questionId: 'q1', eventId: 'ev-q1', revision: 1 }, canReadEvidence: true },
      );
      assert.equal(qEl.querySelectorAll('a').length, 0, '问题气泡严禁生成 <a> 链接');
      assert.equal(qEl.querySelectorAll('img').length, 0, '问题气泡严禁生成 <img> 远程图片');
      assert.ok(qEl.textContent.includes('来自成员，未经核实'));
      assert.ok(qEl.textContent.includes(xssText));
      assert.equal(qEl.querySelectorAll('[data-action="answer-question"]').length, 1);

      // 普通模型输出含「请问」绝不出现「回答此问题」入口
      const normEl = sb.build(
        { bubbleId: 'b-d1', factEventId: 'ev-d1', threadId: 'task-1', speakerId: 'qoder', style: 'delivery', text: '交付：已完成，请问还要改什么？' },
        { openQuestion: null, canReadEvidence: true },
      );
      assert.equal(normEl.querySelectorAll('[data-action="answer-question"]').length, 0);

      // 3) preload 与出站清理：MCP 端口与令牌永不进 IPC / preload / renderer
      const preloadSrc = READ('preload.js');
      const leaderPreloadSrc = READ('leader-preload.js');
      assert.equal(/mcpPort|mcpToken|mcpServers/i.test(preloadSrc), false);
      assert.equal(/mcpPort|mcpToken|mcpServers/i.test(leaderPreloadSrc), false);
      const cleaned = sanitizeMemberPublicPayload({
        ok: true,
        mcpPort: 51234,
        mcpToken: 'sk-secret-mcp-token-xyz123456',
        nested: {
          mcpServers: [{ url: 'http://127.0.0.1:51234/mcp', headers: { Authorization: 'Bearer sk-secret-mcp-token-xyz123456' } }],
          note: '连接 http://127.0.0.1:51234/mcp 使用 Bearer sk-secret-mcp-token-xyz123456',
        },
      }, ['sk-secret-mcp-token-xyz123456']);
      const serialized = JSON.stringify(cleaned);
      assert.equal(serialized.includes('51234'), false);
      assert.equal(serialized.includes('sk-secret-mcp-token-xyz123456'), false);
      assert.equal(serialized.includes('mcpServers'), false);
    } finally {
      h.cleanup();
    }
  });

  await test('R9-L8-5 切群迟到推送不串群，旧 scope 与前端作用域拦截', async () => {
    const h = await createBridgeHarness();
    try {
      const { env, spA, spB, scopeFor, spacesManager } = h;
      const scopeA = scopeFor('main', spA.spaceId);
      const scopeALeader = scopeFor('leader', spA.spaceId);

      // 在 A 群建立双窗订阅
      assert.equal((await env.invoke('projectMember:readView', env.getMainWindow(), { scope: scopeA, view: 'both' })).ok, true);
      assert.equal((await env.invoke('projectMember:readView', env.getLeaderWindow(), { scope: scopeALeader, view: 'both' })).ok, true);

      env.mainPushes.length = 0;
      env.leaderPushes.length = 0;

      // 切到 B 群
      spacesManager.selectSpace(spB.spaceId);

      // 此时就算 A 群底层发生事件，两窗均不得收到 A 群迟到推送
      const rtA = spacesManager.getRuntime(spA.spaceId);
      await rtA.leader.projectManager.setMemberMode({ mode: 'group', modeRevision: 0, requestId: 'late-a-mode' });
      assert.equal(env.mainPushes.filter((p) => p.payload?.spaceId === spA.spaceId).length, 0);
      assert.equal(env.leaderPushes.filter((p) => p.payload?.spaceId === spA.spaceId).length, 0);

      // 旧 scope 调 IPC 被拒
      assert.equal((await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeA, mode: 'independent', modeRevision: 1, requestId: 'stale-a-req',
      })).error, 'STALE_CONTEXT');

      // 前端 applyMemberEvent 同样拦截错群/旧版/错代次推送
      const indexScript = loadHtmlScript('index.html');
      const fnApply = extractFunction(indexScript, 'applyMemberEvent');
      let refreshed = 0;
      const sb = {
        currentSpaceId: spB.spaceId,
        currentSelectionRevision: spacesManager.getSelection().selectionRevision,
        currentMemberBindingEpoch: scopeFor('main', spB.spaceId).bindingEpoch,
        applyMemberViewState: () => {},
        loadMemberCollabView: () => { refreshed++; },
      };
      vm.runInNewContext(`${fnApply}\nthis.apply = applyMemberEvent;`, sb);
      sb.apply({ spaceId: spA.spaceId, selectionRevision: sb.currentSelectionRevision, bindingEpoch: sb.currentMemberBindingEpoch, seq: 1 });
      sb.apply({ spaceId: spB.spaceId, selectionRevision: sb.currentSelectionRevision - 1, bindingEpoch: sb.currentMemberBindingEpoch, seq: 1 });
      sb.apply({ spaceId: spB.spaceId, selectionRevision: sb.currentSelectionRevision, bindingEpoch: sb.currentMemberBindingEpoch + 1, seq: 1 });
      assert.equal(refreshed, 0);
      sb.apply({ spaceId: spB.spaceId, selectionRevision: sb.currentSelectionRevision, bindingEpoch: sb.currentMemberBindingEpoch, seq: 1 });
      assert.equal(refreshed, 1);
    } finally {
      h.cleanup();
    }
  });

  await test('R9-L8-6 重启回放状态/顺序/文案一致且零外部调用', async () => {
    const h = await createBridgeHarness();
    try {
      const { env, spA, scopeFor, spacesManager, getModelCalls, resetModelCalls } = h;
      const scopeMain = scopeFor('main', spA.spaceId);

      assert.equal((await env.invoke('projectMember:setMode', env.getMainWindow(), {
        scope: scopeMain, mode: 'group', modeRevision: 0, requestId: 'rb-mode',
      })).ok, true);
      assert.equal((await env.invoke('projectMember:postChat', env.getMainWindow(), {
        scope: scopeMain, threadId: 'deepseek', threadRevision: 0, memberId: 'deepseek', text: '回放前聊天', requestId: 'rb-chat',
      })).ok, true);

      const prop = await env.invoke('projectMember:propose', env.getMainWindow(), {
        scope: scopeMain, memberId: 'qoder', goal: '回放目标',
        acceptance: [{ id: 'A1', text: 'ok' }], modeRevision: 1, requestId: 'rb-prop',
      });
      const conf = await env.invoke('projectMember:confirm', env.getMainWindow(), {
        scope: scopeMain, planId: prop.card.planId, revision: prop.card.revision,
        expectedModeRevision: 1, requestId: 'rb-conf',
      });
      const rtA = spacesManager.getRuntime(spA.spaceId);
      await rtA.leader.whenIdle();
      assert.equal(conf.ok, true);

      const beforeBoth = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeMain, view: 'both',
      });
      assert.equal(beforeBoth.ok, true);

      // 模拟重启：关闭 memberStores 再零模型重读
      resetModelCalls();
      rtA.leader.closeMemberStores(spA.spaceId);

      const afterBoth = await env.invoke('projectMember:readView', env.getMainWindow(), {
        scope: scopeMain, view: 'both',
      });
      assert.equal(getModelCalls(), 0);
      assert.deepEqual(afterBoth.task, beforeBoth.task);
      assert.deepEqual(afterBoth.chat, beforeBoth.chat);
      assert.equal(afterBoth.mode, 'group');
      assert.equal(afterBoth.modeRevision, 1);
    } finally {
      h.cleanup();
    }
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runR9MemberUiTests(async (name, fn) => {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      console.error(name, err);
    }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
}

module.exports = { runR9MemberUiTests };
