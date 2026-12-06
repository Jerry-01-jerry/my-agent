'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openAutonomyEventStore, freezeAutonomyCard, readAutonomyEvents } = require('../project/autonomy-events');
const { readMemberViews } = require('../project/member-views');
const { createQuotaService, fetchDeepSeekBalance, fetchKimiBalance } = require('../providers/quota');
const deepseekProvider = require('../providers/deepseek');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { createProjectManager } = require('../project/run');
const { createLeader } = require('../leader');
const { createContextManager } = require('../context');

const SPACE_ID = 'spc-r10c';
const STAMP = '2026-11-28T00:15:00.000Z';
const TEST_FP = 'b'.repeat(64);
const REF_HASH = 'a'.repeat(64);
const freeGemini = { 'gemini:gemini-3.8-flash': { paid: false, unit: 'calls', enforceableCap: true } };

function budgetApi() {
  return require('../project/leader-budget');
}

function makeTempDir(prefix = 'r10-budget-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeCard({
  cardId = 'card-r10c-1',
  spaceId = SPACE_ID,
  bindingEpoch = 1,
  maxCalls = 4,
  maxSpend = [{ unit: 'cny_fen', amount: 100 }],
  acceptanceReserve = { calls: 2, spend: [] },
  draftingUsed = { calls: 0, spend: [] },
  paidGrants = [],
  selections = null,
  deadline = new Date(Math.max(Date.now(), Date.parse(STAMP)) + 3600_000).toISOString(),
} = {}) {
  const defaultSelected = {
    memberId: 'openai',
    provider: 'openai',
    model: 'codex-cli',
    family: 'openai',
    strength: 'default',
    quotaSource: 'ChatGPT Plus 订阅',
    paid: false,
  };
  return freezeAutonomyCard({
    cardId,
    cardVersion: 2,
    planRevision: 1,
    priorApprovalRef: null,
    source: 'leader',
    spaceId,
    bindingEpoch,
    modeRevision: 1,
    goal: '预算测试目标',
    acceptanceIds: ['A1'],
    testFingerprint: TEST_FP,
    risks: ['测试风险'],
    deadline,
    roundLeader: {
      provider: 'openai',
      model: 'codex-cli',
      family: 'openai',
      settingsRevision: 1,
      round: 1,
    },
    scopePolicy: {
      paths: ['src/'],
      acceptanceIds: ['A1'],
      capabilities: ['projectWrite'],
      quality: 'balanced',
    },
    selections: selections || [{
      role: 'writer',
      selected: defaultSelected,
      alternatives: [],
      selectionReason: '本地默认写手',
      deviationReason: null,
    }],
    referenceSnapshotRef: { kind: 'reference-snapshot', sha256: REF_HASH },
    budget: {
      estimatedCalls: maxCalls,
      estimatedSpend: maxSpend.map(({ unit, amount }) => ({ unit, amount })),
      maxCalls,
      maxSpend,
      acceptanceReserve,
      estimateRevision: 1,
      draftingUsed,
    },
    paidGrants,
    collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
    alternatives: null,
    assumptions: ['仅用于测试'],
    decompositionReason: '单步验证预算闸门',
    clarificationRef: null,
  }).card;
}

function openTestAutonomyStore(dataDir, now = () => Date.parse(STAMP)) {
  return openAutonomyEventStore({
    dataDir,
    spaceId: SPACE_ID,
    groupSettings: { spaceId: SPACE_ID, autonomyEventsV2: true },
    supportedVersions: [1, 2],
    now,
    authorize: () => true,
  });
}

async function exerciseR10ChProjectPaths() {
  const root = makeTempDir('r10-ch-project-');
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(projDir);
  let npPm;
  try {
    let deepSeekCalls = 0;
    let nextRoundDsCalls = 0;
    let nextRoundCodexCalls = 0;
    let kimiSummaryCalls = 0;
    let summaryIntentWasRecorded = false;
    let throwKimiSummary = false;
    let freeDraft = false;
    const notices = [];
    const readEvents = () => readAutonomyEvents({ dataDir: path.join(root, 'np-data'), spaceId: SPACE_ID }).events;
    const draftPlan = {
      goal: '修复报错', statusSummary: '现状',
      acceptance: [{ id: 'A1', text: '测试通过' }], testCommand: 'node -e "process.exit(1)"', maxRounds: 2,
      roundPlan: { title: '两轮计划', reviewer: { providerId: 'zhipu', selectionReason: '免费复核' }, tasks: [{
        id: 'T1', title: '只读分析', providerId: 'gemini', model: 'gemini-3.8-flash',
        selectionReason: '分析', deviationReason: '本轮仅需读证据，Gemini 能完成文字分析且使用免费额度',
        quotaSource: '免费层', capability: 'text', writeScope: [],
        acceptanceIds: ['A1'], instruction: '分析原因', dependsOn: [],
      }] },
    };
    const review = async () => ({
      ok: true, usage: { inputTokens: 30, outputTokens: 20 },
      message: { content: JSON.stringify({
        verdict: 'fail', summary: '测试未通过', unmetAcceptanceIds: ['A1'], issues: ['exit 1'],
      }) },
    });
    const npProv = (id) => {
      if (id === 'gemini') return {
        chat: async () => ({ ok: true, message: { content: '只读检查完成' } }),
      };
      if (id === 'kimi') {
        const summarize = async (msgs, opts) => {
          kimiSummaryCalls++;
          const events = readEvents();
          const reservation = events.findLast(e => e.action === 'usage.reserved' && e.host.purpose === 'summary');
          summaryIntentWasRecorded = Boolean(reservation && opts.maxTokens > 0 &&
            msgs[0].content.includes('代码架构分析助手') &&
            events.some(e => e.action === 'effect.intended' && e.causationId === reservation.host.eventId));
          if (throwKimiSummary) throw new Error('fake Kimi summary failure');
          return { ok: true, usage: { inputTokens: 30, outputTokens: 20 }, message: { content: '摘要' } };
        };
        return { chat: summarize, projectChat: summarize };
      }
      if (id !== 'deepseek') return null;
      const handleCall = async (msgs) => {
        deepSeekCalls++;
        const sysText = String(msgs?.[0]?.content || '');
        const usrText = String(msgs?.[msgs.length - 1]?.content || '');
        if (usrText.includes('当前准备进入第 2/')) {
          nextRoundDsCalls++;
          const evt = readEvents();
          const reservation = evt.find(e => e.action === 'usage.reserved' && e.host.purpose === 'planning');
          assert.ok(reservation);
          assert.ok(evt.some(e => e.action === 'effect.intended' && e.scope.round === 2 && e.causationId === reservation.host.eventId));
          return { ok: true, usage: { inputTokens: 100, outputTokens: 50 }, message: { content: JSON.stringify(draftPlan.roundPlan) } };
        }
        if (sysText.includes('项目技术负责人') && !usrText.includes('当前准备进入第 2/')) {
          return {
            ok: true,
            usage: { inputTokens: 100, outputTokens: 50 },
            message: {
              content: JSON.stringify(draftPlan),
            },
          };
        }
        return { ok: true, usage: { inputTokens: 50, outputTokens: 20 }, message: { content: '只读检查完成' } };
      };
      return { chat: handleCall, projectChat: handleCall };
    };
    npPm = createProjectManager({
      spaceId: SPACE_ID,
      // This fixture exercises a free Gemini seat alongside paid planning and summary calls.
      autonomyPricingTable: freeGemini,
      groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: npProv, availabilityOf: async id => id === 'gemini' }),
      getProvider: npProv,
      getReviewerProvider: id => id === 'zhipu' ? { projectChat: review } : null,
      getSpaceMembers: () => ['gemini', 'zhipu', 'openai'],
      projectAvailabilityOf: async id => ({ available: ['deepseek', 'kimi', 'gemini', 'zhipu'].includes(id) ||
        (freeDraft && id === 'openai') }),
      hostConfigMap: { kimi: { model: 'kimi-k3.1-pro' } },
      appendLog: entry => notices.push(entry.text),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: (id) => id === 'openai' && freeDraft ? {
          start: ({ instruction }) => {
            const next = instruction.includes('当前准备进入第 2/');
            if (next) nextRoundCodexCalls++;
            return { result: Promise.resolve({ ok: true, text: JSON.stringify(next ? draftPlan.roundPlan : draftPlan) }), stop: () => {} };
          },
        } : null,
      },
      onEvent: (ev) => {
        if (ev.type === 'project-paused') {
          npPm.resolveAction({ ...ev.action, decision: 'stop' });
        }
      },
      memberDataDir: path.join(root, 'np-data'),
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      autonomyEventsV2: true,
    });
    assert.equal(npPm.bindFolder(projDir).ok, true);
    const npCard = makeCard({
      cardId: 'card-np-draft',
      bindingEpoch: npPm.getMemberBindingEpoch(),
      // S3F：开思考负责人单次上限抬到 32768（思考+正文总预算），单次预留约 30 分；
      // 这张卡的额度跟着抬高，否则会在预留处被 SPEND_BUDGET_EXCEEDED 挡住，测不到路径本身。
      maxCalls: 6,
      maxSpend: [{ unit: 'cny_fen', amount: 200 }],
      acceptanceReserve: { calls: 0, spend: [] },
      paidGrants: [
        ...['drafting', 'planning'].map(purpose => ({ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose, unit: 'cny_fen', maxSpend: 80 })),
        { provider: 'kimi', model: 'kimi-k3.1-pro', family: 'kimi', strength: 'default', purpose: 'summary', unit: 'cny_fen', maxSpend: 80 },
      ],
    });
    freeDraft = true;
    const npDraft = await npPm.proposeProject({ text: '两轮排查', providerId: 'openai', kimiSummaryEnabled: true });
    freeDraft = false;
    assert.equal(npDraft.ok, true, JSON.stringify(npDraft));
    const npRun = await npPm.dispatchProject({
      planId: npDraft.draft.planId,
      revision: npDraft.draft.revision,
      testCommand: 'node -e "process.exit(1)"',
      maxRounds: 2,
    });
    assert.equal(npRun.ok, true, JSON.stringify(npRun));
    await npRun.done;
    const npState = npPm.getState();
    assert.equal(npState.activeRun, null);
    assert.equal(npState.lastRun?.status, 'failed');
    const unapprovedPaidCalls = { deepSeek: deepSeekCalls, kimi: kimiSummaryCalls };
    const npApp = npPm.approveDraftingCard({ card: npCard });
    assert.equal(npApp.ok, true);
    freeDraft = true;
    const secondFree = await npPm.proposeProject({ text: '免费两轮排查', providerId: 'openai' });
    assert.equal(secondFree.ok, true, JSON.stringify(secondFree));
    const freeRun = await npPm.dispatchProject({
      planId: secondFree.draft.planId, revision: secondFree.draft.revision, draftingApprovalRef: npApp.approvalRef,
    });
    assert.equal(freeRun.ok, true, JSON.stringify(freeRun));
    await freeRun.done;
    assert.deepEqual({ ...unapprovedPaidCalls, subscriptionRound2: nextRoundCodexCalls },
      { deepSeek: 0, kimi: 0, subscriptionRound2: 1 });
    assert.equal(readEvents().some(event => event.action === 'run.started' && event.scope.runId === freeRun.runId), false);
    assert.match(npState.lastRun?.summary || '', /CLI_NOT_FOUND/);
    assert.ok(notices.some(text => /Kimi 全库摘要已跳过（PAID_MODEL_UNAUTHORIZED）/.test(text)));
    freeDraft = false;

    throwKimiSummary = true;
    const approvedDraft = await npPm.proposeProject({ text: '获准两轮排查', providerId: 'deepseek', draftingApprovalRef: npApp.approvalRef, kimiSummaryEnabled: true });
    assert.equal(approvedDraft.ok, true, JSON.stringify(approvedDraft));
    const approvedRun = await npPm.dispatchProject({ planId: approvedDraft.draft.planId, revision: approvedDraft.draft.revision });
    assert.equal(approvedRun.ok, true, JSON.stringify(approvedRun));
    await approvedRun.done;
    assert.equal(nextRoundDsCalls, 1, '批准后第 2 轮必须实际调用规划并计账');
    const events = readEvents().filter(e => e.scope.runId === approvedRun.runId);
    assert.equal(events.filter(e => e.action === 'usage.reserved' && e.host.purpose === 'planning').length, 1);
    assert.equal(events.filter(e => e.action === 'usage.settled' && e.host.amount > 0).length, 1);
    assert.equal(kimiSummaryCalls, 1);
    assert.equal(summaryIntentWasRecorded, true);
    const summaryReservation = events.find(e => e.action === 'usage.reserved' && e.host.purpose === 'summary');
    assert.ok(summaryReservation);
    assert.ok(events.some(e => e.action === 'usage.settled' && e.host.quality === 'unknown' &&
      e.host.reservationId === summaryReservation.host.reservationId));

  } finally {
    npPm?.closeMemberStores();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function exerciseR10ChPlainPaths() {
  const root = makeTempDir('r10-ch-plain-');
  const spaceId = 'spc-r10-ch-plain';
  const records = () => Object.values(JSON.parse(fs.readFileSync(
    path.join(root, 'spaces', spaceId, 'budgets', 'draft-card-plain-paths.json'), 'utf8'
  )).reservations);
  const plan = JSON.stringify({ schemaVersion: 1, title: '计划', tasks: [{
    id: 't1', title: '检视', providerId: 'gemini', instruction: '读一遍', kind: 'code', capability: 'text', dependsOn: [],
  }] });
  let approvedCall = false;
  const paidCalls = [];
  const reached = [];
  const getProvider = id => {
    if (id === 'gemini') return { chat: async () => ({ ok: true, message: { content: '任务完成' } }) };
    if (id === 'openai') return {
      getCliAvailability: async () => ({ available: true }),
      chatCli: async () => ({ ok: true, message: { content: plan } }),
    };
    if (id !== 'deepseek') return null;
    return { chat: async (messages, options) => {
      const sys = messages[0].content;
      const purpose = sys.includes('首轮') ? 'review' : sys.includes('总结') ? 'summary' : 'drafting';
      paidCalls.push(purpose);
      if (approvedCall) {
        assert.ok(records().some(rec => rec.status === 'intended' && rec.purpose === purpose &&
          rec.maxInputTokens === budgetApi().estimatePromptInputTokens(messages) && rec.maxOutputTokens === options.maxTokens));
      }
      return {
        ok: true, usage: { inputTokens: 140, outputTokens: 40 },
        message: { content: purpose === 'drafting' ? plan : purpose === 'review' ?
            '{"reviews":[{"taskId":"t1","verdict":"pass","reason":"完成"}]}' : '最终总结' },
      };
    } };
  };
  const availabilityOf = async id => ({ available: ['openai', 'deepseek', 'gemini'].includes(id) });
  const leader = createLeader({
    spaceId, getProvider, autonomyEventsV2: true, autonomyDataDir: root,
    autonomyPricingTable: freeGemini,
    groupChat: createGroupChat({ spaceId, getProvider, availabilityOf }),
    availabilityOf,
    projectAvailabilityOf: availabilityOf,
    config: { preferences: { code: ['gemini'] } },
    onEvent: event => {
      if (event.type === 'plan-update' && ['reviewing', 'summarizing'].includes(event.planRun?.phase)) {
        if (reached.at(-1) !== event.planRun.phase) reached.push(event.planRun.phase);
      }
    },
  });
  const casual = createLeader({
    spaceId: 'casual', getProvider, autonomyEventsV2: true, autonomyDataDir: root,
    groupChat: createGroupChat({ spaceId: 'casual', getProvider, availabilityOf }),
    availabilityOf,
    projectAvailabilityOf: availabilityOf,
    scanCandidateFolders: () => {
      reached.push('folder');
      return { candidates: [{ id: 'cand-1', displayPath: '/fixture', markers: ['README'] }] };
    },
  });
  try {
    const paid = { providerId: 'deepseek', skipFolderSearch: true };
    const first = await leader.propose({ ...paid, text: '付费起草' });
    const free = await leader.propose({ text: '订阅起草', providerId: 'openai', skipFolderSearch: true });
    assert.equal(free.ok, true, JSON.stringify(free));
    const revision = await leader.propose({ ...paid, text: '付费修订', baseRevision: free.draft.revision });
    const deniedScan = await casual.propose({ ...paid, text: '找文件夹', skipFolderSearch: false, forceFolderSearch: true });
    const dispatch = async draft => {
      const run = await leader.dispatch({ ...paid, planId: draft.planId, revision: draft.revision });
      assert.equal(run.ok, true, JSON.stringify(run));
      await run.done;
      return leader.getState().lastPlanRun;
    };
    const deniedRun = await dispatch(free.draft);
    assert.deepEqual(reached, ['reviewing', 'summarizing']);
    assert.equal(paidCalls.length, 0, JSON.stringify(paidCalls));
    assert.equal(first.error, 'PAID_DRAFTING_UNAUTHORIZED');
    assert.equal(revision.error, 'PAID_DRAFTING_UNAUTHORIZED');
    assert.equal(deniedScan.error, 'PAID_DRAFTING_UNAUTHORIZED');
    assert.match(deniedScan.detail, /闲聊不支持付费负责人/);
    assert.equal(deniedRun.review.errorCode, 'RUN_BUDGET_REQUIRED');
    assert.match(deniedRun.summary, /RUN_BUDGET_REQUIRED/);

    const card = makeCard({
      spaceId, cardId: 'card-plain-paths', bindingEpoch: 0, maxCalls: 5,
      acceptanceReserve: { calls: 0, spend: [] },
      paidGrants: ['drafting', 'review', 'summary'].map(purpose => ({
        provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose, unit: 'cny_fen', maxSpend: 30,
      })),
    });
    const casualApproval = casual.approveDraftingCard({ card: { ...card, spaceId: 'casual' } });
    assert.equal(casualApproval.ok, true);
    const paidScan = await casual.propose({
      ...paid, draftingApprovalRef: casualApproval.approvalRef, text: '批准找文件夹', skipFolderSearch: false, forceFolderSearch: true,
    });
    assert.equal(paidScan.error, 'PAID_DRAFTING_UNAUTHORIZED');
    assert.match(paidScan.detail, /闲聊不支持付费负责人/);
    assert.equal(reached.includes('folder'), false);
    assert.deepEqual(paidCalls, []);

    const approval = leader.approveDraftingCard({ card });
    assert.equal(approval.ok, true);
    approvedCall = true;
    const authorized = { ...paid, draftingApprovalRef: approval.approvalRef };
    const hostDraft = await leader.propose({ ...authorized, text: '批准起草' });
    assert.equal(hostDraft.ok, true, JSON.stringify(hostDraft));
    await dispatch(hostDraft.draft);
    assert.deepEqual(paidCalls, ['drafting', 'review', 'summary']);
    assert.deepEqual(records().map(rec => rec.purpose), ['drafting', 'work', 'review', 'summary']);
    assert.ok(records().every(rec => rec.status === 'settled' && (rec.purpose === 'work' ? rec.settledAmount === 0 : rec.settledAmount > 0)));
  } finally {
    casual.closeMemberStores();
    leader.closeMemberStores();
    fs.rmSync(root, { recursive: true, force: true });
  }
}


async function runR10BudgetTests(test) {
  await test('R10-C 次数先尽、必需验收保留额只计一次及本地测试计零调用', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        maxCalls: 4,
        maxSpend: [{ unit: 'calls', amount: 0 }, { unit: 'cny_fen', amount: 0 }],
        acceptanceReserve: { calls: 2, spend: [] },
      });
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-calls', card });

      // 本地测试单列耗时、模型调用计 0
      const lt = await ledger.recordLocalTest({ testId: 'npm-test-1', durationMs: 120, passed: true });
      assert.equal(lt.ok, true);
      assert.equal(ledger.getSnapshot().localTests.length, 1);
      assert.equal(ledger.getSnapshot().callsUsed, 0);

      // 2 次普通调用成功（保留 2 次必需验收名额）
      const r1 = await ledger.reserve({
        reservationId: 'res-1', purpose: 'draft_or_work', provider: 'openai', model: 'codex-cli',
        strength: 'default', isAcceptance: false,
      });
      assert.equal(r1.ok, true);
      await ledger.markIntended('res-1', { effectId: 'eff-1' });
      await ledger.settle('res-1', { callId: 'call-1', outcome: 'ok', amount: 0, unit: 'calls', quality: 'reported' });

      const r2 = await ledger.reserve({
        reservationId: 'res-2', purpose: 'work', provider: 'openai', model: 'codex-cli',
        strength: 'default', isAcceptance: false,
      });
      assert.equal(r2.ok, true);
      await ledger.markIntended('res-2', { effectId: 'eff-2' });
      await ledger.settle('res-2', { callId: 'call-2', outcome: 'ok', amount: 0, unit: 'calls', quality: 'reported' });

      // 第 3 次普通调用必须被拦（保护必需验收保留额）
      const r3 = await ledger.reserve({
        reservationId: 'res-3', purpose: 'work', provider: 'openai', model: 'codex-cli',
        strength: 'default', isAcceptance: false,
      });
      assert.equal(r3.ok, false);
      assert.equal(r3.error, 'CALL_BUDGET_EXCEEDED');

      // 进入必需验收复核：动用已保留的 2 次名额，只计一次
      const a1 = await ledger.reserve({
        reservationId: 'acc-1', purpose: 'review', provider: 'zhipu', model: 'glm-4.7-flash',
        strength: 'default', isAcceptance: true,
      });
      assert.equal(a1.ok, true);
      await ledger.markIntended('acc-1', { effectId: 'eff-a1' });
      await ledger.settle('acc-1', { callId: 'call-a1', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      const a2 = await ledger.reserve({
        reservationId: 'acc-2', purpose: 'review', provider: 'zhipu', model: 'glm-4.7-flash',
        strength: 'default', isAcceptance: true,
      });
      assert.equal(a2.ok, true);
      await ledger.markIntended('acc-2', { effectId: 'eff-a2' });
      await ledger.settle('acc-2', { callId: 'call-a2', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      const a3 = await ledger.reserve({
        reservationId: 'acc-3', purpose: 'review', provider: 'zhipu', model: 'glm-4.7-flash',
        strength: 'default', isAcceptance: true,
      });
      assert.equal(a3.ok, false);
      assert.equal(a3.error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(ledger.getSnapshot().callsUsed, 4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C 金额先尽、实报释放差额、跨单位隔离及不可约束计费渠道拒绝', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger, estimateCallCostBound } = budgetApi();
      const card = makeCard({
        maxCalls: 10,
        maxSpend: [{ unit: 'cny_fen', amount: 100 }, { unit: 'credits', amount: 50 }],
        acceptanceReserve: { calls: 1, spend: [{ unit: 'cny_fen', amount: 20 }] },
        paidGrants: [
          { provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 100 },
          { provider: 'codebuddy', model: 'hy4std', family: 'tencent', strength: 'default', purpose: 'review', unit: 'credits', maxSpend: 50 },
        ],
      });
      const customPricing = {
        'custom:usd-only': {
          billingMode: 'per_call', paid: true, unit: 'usd_cent', perCallAmount: 5, enforceableCap: true,
        },
        'custom:unbounded-pro': {
          billingMode: 'per_token', paid: true, unit: 'cny_fen',
          inputPer1M: 100, outputPer1M: 400, enforceableCap: false,
        },
      };
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-spend', card, pricingTable: customPricing });

      // 预留 60 分 cny_fen（50k in + 62.5k out），实报 30 分 → 释放 30 分，剩余可用 100 - 30 - 20(保留) = 50 分
      const r1 = await ledger.reserve({
        reservationId: 'spend-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 50000, maxOutputTokens: 62500, isAcceptance: false,
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.reservation.upperBoundAmount, 60);
      await ledger.markIntended('spend-1', { effectId: 'eff-s1' });
      const s1 = await ledger.settle('spend-1', {
        callId: 'call-s1', outcome: 'ok', amount: 30, unit: 'cny_fen', quality: 'reported',
      });
      assert.equal(s1.ok, true);
      assert.equal(s1.released, 30);

      // 55 > 50 → 金额先尽拦截
      const rTooMuch = await ledger.reserve({
        reservationId: 'spend-too-much', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 50000, maxOutputTokens: 56250, isAcceptance: false,
      });
      assert.equal(rTooMuch.ok, false);
      assert.equal(rTooMuch.error, 'SPEND_BUDGET_EXCEEDED');

      // 未声明单位 usd_cent 被拒（跨单位不互相折算）
      const rUndeclared = await ledger.reserve({
        reservationId: 'spend-usd', purpose: 'review', provider: 'custom', model: 'usd-only',
        strength: 'default', isAcceptance: false,
      });
      assert.equal(rUndeclared.ok, false);
      assert.equal(rUndeclared.error, 'UNDECLARED_SPEND_UNIT');

      // credits 51 超出 credits 50 上限
      const rCredFail = await ledger.reserve({
        reservationId: 'cred-over', purpose: 'review', provider: 'codebuddy', model: 'hy4std',
        strength: 'default', maxTurns: 51, isAcceptance: false,
      });
      assert.equal(rCredFail.ok, false);
      assert.equal(rCredFail.error, 'SPEND_BUDGET_EXCEEDED');

      // credits 40 成功，且不占用 cny_fen 额度
      const rCredOk = await ledger.reserve({
        reservationId: 'cred-ok', purpose: 'review', provider: 'codebuddy', model: 'hy4std',
        strength: 'default', maxTurns: 40, isAcceptance: false,
      });
      assert.equal(rCredOk.ok, true);

      // cny_fen 预留 50 依然可用（credits 独立核算）
      const rCnyExact = await ledger.reserve({
        reservationId: 'cny-exact', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 50000, maxOutputTokens: 50000, isAcceptance: false,
      });
      assert.equal(rCnyExact.ok, true);

      // 无法约束内部成本且无渠道侧硬限额的付费模型必须拦截
      const boundRes = estimateCallCostBound({
        provider: 'custom', model: 'unbounded-pro', maxInputTokens: 4000, maxOutputTokens: 2000,
        pricingTable: customPricing,
      });
      assert.equal(boundRes.ok, false);
      assert.equal(boundRes.error, 'UNBOUNDED_COST_CHANNEL');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C 两窗同时预留不超发、同键幂等去重与异文冲突拒绝', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        maxCalls: 1,
        maxSpend: [{ unit: 'cny_fen', amount: 50 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [
          { provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 50 },
        ],
      });
      const winA = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-race', card });
      const winB = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-race', card });

      // 场景 A：两窗不同 reservationId 并发抢最后 1 次名额 → 仅 1 个成功
      const [resA, resB] = await Promise.all([
        winA.reserve({
          reservationId: 'winA-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
          strength: 'high', maxInputTokens: 40000, maxOutputTokens: 40000,
        }),
        winB.reserve({
          reservationId: 'winB-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
          strength: 'high', maxInputTokens: 40000, maxOutputTokens: 40000,
        }),
      ]);
      const okCount = [resA, resB].filter(r => r.ok).length;
      const failCount = [resA, resB].filter(r => !r.ok).length;
      assert.equal(okCount, 1);
      assert.equal(failCount, 1);
      assert.equal(winA.getSnapshot().callsInFlight, 1);

      // 场景 B：同 reservationId 同文并发 → 仅扣 1 次，另一个返回 repeated: true；异文拒绝
      const card2 = makeCard({
        cardId: 'card-idem',
        maxCalls: 2,
        maxSpend: [{ unit: 'cny_fen', amount: 50 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [
          { provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 50 },
        ],
      });
      const idemA = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-idem', card: card2 });
      const idemB = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-idem', card: card2 });
      const req = {
        reservationId: 'same-id-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 30000, maxOutputTokens: 30000,
      };
      const [first, second] = await Promise.all([idemA.reserve(req), idemB.reserve({ ...req })]);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      assert.equal([first.repeated, second.repeated].filter(Boolean).length, 1);
      assert.equal(idemA.getSnapshot().callsInFlight, 1);

      const conflict = await idemB.reserve({ ...req, maxInputTokens: 35000 });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.error, 'RESERVATION_CONFLICT');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-GG ⑥ 付费 intended 即使标为失败讨论也不可释放', async () => {
    const root = makeTempDir();
    try {
      const card = makeCard({
        maxCalls: 1,
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{
          provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek',
          strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 30,
        }],
      });
      const ledger = budgetApi().openBudgetLedger({
        dataDir: root, spaceId: SPACE_ID, runId: 'draft-paid-failed-discussion', card, recordV2: false,
      });
      const reserved = await ledger.reserve({
        reservationId: 'paid-discussion', purpose: 'drafting', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 1000, maxOutputTokens: 1000,
      });
      assert.equal(reserved.ok, true, JSON.stringify(reserved));
      assert.equal(reserved.reservation.paid, true);
      const intended = await ledger.markIntended('paid-discussion');
      assert.equal(intended.reservation.status, 'intended');
      const aborted = await ledger.abortUnsent('paid-discussion', { failedDiscussion: true });
      assert.equal(aborted.error, 'SEND_STATE_AMBIGUOUS');
      assert.equal(ledger.getSnapshot().callsInFlight, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C 结算未知按未知记不当 0、保持占位、失败取消仍计次及重启对账不重发', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        maxCalls: 4,
        maxSpend: [{ unit: 'cny_fen', amount: 100 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [
          { provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 100 },
        ],
      });
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-unknown', card });

      // 1) 未知费用保留占位（70 分未知后剩余可用仅 30 分，不当 0）
      await ledger.reserve({
        reservationId: 'unk-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 50000, maxOutputTokens: 75000,
      });
      await ledger.markIntended('unk-1', { effectId: 'eff-u1' });
      const sUnk = await ledger.settle('unk-1', {
        callId: 'call-u1', outcome: 'ok', amount: null, unit: 'cny_fen', quality: 'unknown',
      });
      assert.equal(sUnk.ok, true);
      assert.equal(sUnk.amount, null);
      assert.equal(sUnk.quality, 'unknown');
      assert.equal(sUnk.released, 0);

      const snapAfterUnk = ledger.getSnapshot();
      assert.equal(snapAfterUnk.unknownSpendCount, 1);
      assert.equal(snapAfterUnk.unknownHeldByUnit.cny_fen, 70);

      const r40 = await ledger.reserve({
        reservationId: 'after-unk', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 40000, maxOutputTokens: 40000,
      });
      assert.equal(r40.ok, false);
      assert.equal(r40.error, 'SPEND_BUDGET_EXCEEDED');

      // 2) 未发送的预留可 abortUnsent 释放；已 markIntended 的不允许释放且失败/超时仍计 1 次
      await ledger.reserve({
        reservationId: 'unsent-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 20000, maxOutputTokens: 20000,
      });
      const abortOk = await ledger.abortUnsent('unsent-1', { reason: 'pre_send_abort' });
      assert.equal(abortOk.ok, true);
      assert.equal(ledger.getSnapshot().callsUsed, 1);

      await ledger.reserve({
        reservationId: 'timeout-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 15000, maxOutputTokens: 15000,
      });
      await ledger.markIntended('timeout-1', { effectId: 'eff-t1' });
      const abortAmb = await ledger.abortUnsent('timeout-1', { reason: 'too_late' });
      assert.equal(abortAmb.ok, false);
      assert.equal(abortAmb.error, 'SEND_STATE_AMBIGUOUS');

      // 模拟重启：未决 intended 标记 doNotResend=true，继续占用次数与金额
      const reopened = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-unknown', card });
      const rec = await reopened.reconcileOnRestart();
      assert.equal(rec.inFlightIntended.length, 1);
      assert.equal(rec.inFlightIntended[0].reservationId, 'timeout-1');
      assert.equal(rec.inFlightIntended[0].doNotResend, true);
      assert.equal(reopened.getSnapshot().callsReservedAndUsed, 2);

      // 结算该超时调用后仍计 1 次调用
      await reopened.settle('timeout-1', {
        callId: null, outcome: 'timeout', amount: null, unit: 'cny_fen', quality: 'unknown',
      });
      assert.equal(reopened.getSnapshot().callsUsed, 2);
      assert.equal(reopened.getSnapshot().unknownSpendCount, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C v2 契约记账写入 autonomy-events 且开关默认关闭', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        maxCalls: 3,
        maxSpend: [{ unit: 'cny_fen', amount: 80 }],
        acceptanceReserve: { calls: 1, spend: [] },
        paidGrants: [
          { provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 80 },
        ],
      });
      const autonomyStore = openTestAutonomyStore(root);
      const ledger = openBudgetLedger({
        dataDir: root, spaceId: SPACE_ID, runId: 'run-v2', bindingEpoch: 1, card, autonomyStore,
      });

      await ledger.reserve({
        reservationId: 'v2-r1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 30000, maxOutputTokens: 30000,
      });
      await ledger.markIntended('v2-r1', { effectId: 'eff-v2-1' });
      await ledger.settle('v2-r1', {
        callId: 'call-v2-1', outcome: 'ok', amount: 18, unit: 'cny_fen', quality: 'reported',
      });

      await ledger.reserve({
        reservationId: 'v2-r2', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 20000, maxOutputTokens: 20000,
      });
      await ledger.markIntended('v2-r2', { effectId: 'eff-v2-2' });
      await ledger.settle('v2-r2', {
        callId: null, outcome: 'error', amount: null, unit: 'cny_fen', quality: 'unknown',
      });

      const events = autonomyStore.read().events;
      assert.ok(events.some(e => e.action === 'usage.reserved'));
      assert.ok(events.some(e => e.action === 'effect.intended'));
      assert.ok(events.some(e => e.action === 'effect.resolved'));
      assert.ok(events.some(e => e.action === 'usage.settled'));
      autonomyStore.close();

      const views = readMemberViews({
        dataDir: root, spaceId: SPACE_ID, supportedVersions: [1, 2], readV1: () => ({ events: [], issue: null }),
      });
      assert.equal(views.autonomy.task.usage.totals.cny_fen, 18);
      assert.equal(views.autonomy.task.usage.released.cny_fen, 12);
      assert.equal(views.autonomy.task.usage.unknown, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C 未经卡上授权的付费模型连起草都拦，已授权可结转，开关关闭保持原样', async () => {
    const root = makeTempDir();
    const projDir = path.join(root, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"demo","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n');
    try {
      const { authorizeDraftingCall } = budgetApi();
      // 单测：未授权付费模型起草被拦
      const unauth = authorizeDraftingCall({
        provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high',
        paidGrants: [],
      });
      assert.equal(unauth.ok, false);
      assert.equal(unauth.error, 'PAID_DRAFTING_UNAUTHORIZED');

      let deepseekCalls = 0;
      const fakeProvider = (id) => ({
        projectChat: async () => {
          if (id === 'deepseek') deepseekCalls++;
          return {
            ok: true,
            message: {
              content: JSON.stringify({
                goal: '测试项目',
                statusSummary: '已有 package.json',
                acceptance: [{ id: 'A1', text: '测试通过' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: '第1轮',
                  tasks: [{
                    id: 'T1', title: '生成文本', providerId: 'deepseek', model: 'deepseek-v4-pro',
                    selectionReason: '本地默认', quotaSource: '按量', capability: 'text',
                    writeScope: [], acceptanceIds: ['A1'], instruction: '完成', dependsOn: [],
                  }],
                },
              }),
            },
          };
        },
      });
      const makePm = (autonomyEventsV2) => {
        const groupChat = createGroupChat({ spaceId: SPACE_ID, getProvider: fakeProvider, availabilityOf: async () => true });
        const pm = createProjectManager({
          spaceId: SPACE_ID,
          groupChat,
          getProvider: fakeProvider,
          projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' }),
          memberDataDir: path.join(root, autonomyEventsV2 ? 'data-v2' : 'data-v1'),
          lockDir: path.join(root, 'locks'),
          backupBaseDir: path.join(root, 'backups'),
          autonomyEventsV2,
          workerRegistry: createWorkerRegistry({
            codexOptions: { binFinder: () => null },
          }),
        });
        assert.equal(pm.bindFolder(projDir).ok, true);
        return pm;
      };

      // 1) 开关开启、无付费起草授权（含直传伪造 draftingAuth/paidGrants）→ 直接拦截、deepseek 调用 0 次
      const pmV2 = makePm(true);
      assert.equal(pmV2.isAutonomyV2Enabled(), true);
      const blocked = await pmV2.proposeProject({
        text: '做个小功能',
        draftingAuth: {
          paidGrants: [{
            provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek',
            strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 20,
          }],
        },
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(deepseekCalls, 0);

      // 2) 开关开启、经宿主批准起草卡并传入引用 → 放行 1 次并记录 draftingUsed 结转
      const draftCard = makeCard({
        cardId: 'card-draft-ok',
        bindingEpoch: pmV2.getMemberBindingEpoch(),
        maxCalls: 1,
        maxSpend: [{ unit: 'cny_fen', amount: 30 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{
          provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek',
          strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 30,
        }],
      });
      const approved = pmV2.approveDraftingCard({ card: draftCard });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      const authorized = await pmV2.proposeProject({
        text: '做个小功能',
        providerId: 'deepseek',
        draftingApprovalRef: approved.approvalRef,
      });
      assert.equal(authorized.ok, true, JSON.stringify(authorized));
      assert.equal(deepseekCalls, 1);
      assert.equal(authorized.draft.draftingUsed.calls, 1);
      pmV2.closeMemberStores();

      // 3) 默认关闭开关 → 保持原行为不变且不创建 autonomy-events 目录
      const pmOff = makePm(false);
      assert.equal(pmOff.isAutonomyV2Enabled(), false);
      const offRes = await pmOff.proposeProject({ text: '做个小功能' });
      assert.equal(offRes.ok, true, JSON.stringify(offRes));
      assert.equal(deepseekCalls, 2);
      assert.equal(fs.existsSync(path.join(root, 'data-v1', 'spaces', SPACE_ID, 'autonomy-events')), false);
      pmOff.closeMemberStores();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-C 参考表：实时/估算/未知余额绝不当 0、临近重置建议、模型归属、可写不可复核、B 层履历与偏离理由', async () => {
    const root = makeTempDir();
    try {
      const {
        openSpendHistoryStore, openTrackRecordStore, buildLeaderReferenceTable, validateSelectionDeviation,
      } = budgetApi();

      // 确认 project/leader-budget.js 绝不读取或引用 tasks/cost-ledger.md
      const src = fs.readFileSync(path.join(__dirname, '..', 'project', 'leader-budget.js'), 'utf8');
      assert.equal(src.includes('cost-ledger'), false);

      let nowTs = Date.parse('2026-11-28T00:00:00.000Z');
      const fakeHttpGet = async (url) => {
        if (url.includes('deepseek')) return { ok: false, status: 500, json: null }; // 未知
        if (url.includes('moonshot')) return { ok: true, status: 200, json: { status: true, data: { available_balance: 8.5 } } };
        return { ok: false, status: 404, json: null };
      };
      const fakeSpawn = () => {
        const { EventEmitter } = require('node:events');
        const { PassThrough } = require('node:stream');
        const child = new EventEmitter();
        child.pid = 999999;
        child.exitCode = null;
        child.signalCode = null;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => { setImmediate(() => { child.exitCode = 0; child.emit('close', 0); }); return true; };
        child.stdin.on('data', (chunk) => {
          const lines = chunk.toString('utf8').trim().split('\n').filter(Boolean);
          for (const line of lines) {
            const req = JSON.parse(line);
            if (req.id === 1) child.stdout.write(JSON.stringify({ id: 1, result: { ok: true } }) + '\n');
            if (req.id === 2) {
              child.stdout.write(JSON.stringify({
                id: 2,
                result: {
                  rateLimitsByLimitId: {
                    codex: {
                      primary: { windowDurationMins: 300, usedPercent: 35, resetsAt: Math.floor((nowTs + 30 * 60 * 1000) / 1000) },
                      secondary: { windowDurationMins: 10080, usedPercent: 40, resetsAt: Math.floor((nowTs + 4 * 24 * 3600 * 1000) / 1000) },
                    },
                  },
                },
              }) + '\n');
            }
          }
        });
        return child;
      };

      const quotaService = createQuotaService({
        clock: () => nowTs,
        httpGet: fakeHttpGet,
        binFinder: () => '/usr/local/bin/codex',
        spawnFn: fakeSpawn,
        getHostConfig: () => ({ deepseek: { apiKey: 'ds-test-key' }, kimi: { apiKey: 'km-test-key' } }),
      });
      await quotaService.refreshBackground(['deepseek', 'kimi', 'openai']);
      const quotaView = quotaService.getReferenceQuotaView(nowTs);

      // 未知余额及估算类绝不为 0
      assert.equal(quotaView.providers.deepseek.balanceKind, 'unknown');
      assert.equal(quotaView.providers.deepseek.amount, null);
      assert.equal(quotaView.providers.deepseek.displayBalance, '未知');
      assert.equal(quotaView.providers.kimi.balanceKind, 'realtime');
      assert.equal(quotaView.providers.kimi.amount, 8.5);
      assert.equal(quotaView.providers.gemini.balanceKind, 'estimated');
      assert.equal(quotaView.providers.gemini.amount, null);
      assert.equal(quotaView.providers.gemini.displayBalance, '估算');
      assert.equal(quotaView.providers.openai.fiveHourRemainingPercent, 65);
      assert.equal(quotaView.providers.openai.nearResetWithSurplus, true);
      assert.ok(quotaView.providers.openai.suggestion);

      // 缺历史时不显示为 0
      const spendStore = openSpendHistoryStore({ dataDir: root, now: () => nowTs });
      const emptyHist = spendStore.summarizeSpendHistory({ taskType: 'review', provider: 'kimi', model: 'kimi-k3.1-pro', strength: 'low' });
      assert.equal(emptyHist.hasHistory, false);
      assert.equal(emptyHist.recentCalls, null);
      assert.equal(emptyHist.reported, null);
      assert.equal(emptyHist.estimated, null);

      // 老记录仅有次数 → 只列次数不伪造金额；实报与估算分列
      spendStore.recordSettledSpend({
        taskType: 'review', provider: 'kimi', model: 'kimi-k3.1-pro', strength: 'low',
        unit: null, amount: null, quality: 'calls_only', calls: 2,
      });
      spendStore.recordSettledSpend({
        taskType: 'review', provider: 'kimi', model: 'kimi-k3.1-pro', strength: 'low',
        unit: 'cny_fen', amount: 12, quality: 'reported', calls: 1,
      });
      spendStore.recordSettledSpend({
        taskType: 'review', provider: 'kimi', model: 'kimi-k3.1-pro', strength: 'low',
        unit: 'cny_fen', amount: 15, quality: 'estimated', calls: 1,
      });
      const kimiHist = spendStore.summarizeSpendHistory({ taskType: 'review', provider: 'kimi', model: 'kimi-k3.1-pro', strength: 'low' });
      assert.equal(kimiHist.hasHistory, true);
      assert.equal(kimiHist.callsOnlyCount, 1);
      assert.equal(kimiHist.reported.cny_fen.samples, 1);
      assert.equal(kimiHist.reported.cny_fen.recent, 12);
      assert.equal(kimiHist.estimated.cny_fen.samples, 1);
      assert.equal(kimiHist.estimated.cny_fen.recent, 15);

      // 厂商按模型算；Auto / 未公开标「可写不可复核」
      const reg = createWorkerRegistry();
      assert.equal(reg.resolveModelVendorPolicy('kimi-k3.1-pro', 'codebuddy').vendor, 'kimi');
      assert.equal(reg.resolveModelVendorPolicy('glm-5.3', 'codebuddy').vendor, 'zhipu');
      const spaceBunnyPolicy = reg.resolveModelVendorPolicy('space-bunny', 'codebuddy');
      assert.equal(spaceBunnyPolicy.reviewEligible, false);
      assert.equal(spaceBunnyPolicy.reviewPolicyLabel, '可写不可复核');
      const autoPolicy = reg.resolveModelVendorPolicy('auto', 'copilot');
      assert.equal(autoPolicy.reviewEligible, false);
      assert.equal(autoPolicy.reviewPolicyLabel, '可写不可复核');

      // 履历自动记录与冷启动
      const trackStore = openTrackRecordStore({ dataDir: root, now: () => nowTs });
      const cold = trackStore.getTrackRecord('kimi', 'kimi-k3.1-pro');
      assert.equal(cold.source, 'cold_start');
      assert.equal(cold.live.samples, 0);
      assert.equal(cold.live.testPassRate, null);

      trackStore.recordDispatchOutcome({
        memberId: 'kimi', model: 'kimi-k3.1-pro', role: 'reviewer', taskType: 'review',
        testRan: true, testPassed: true, reviewIssueCount: 1, falseGreen: false, rateLimited: false, timedOut: false,
      });
      const updated = trackStore.getTrackRecord('kimi', 'kimi-k3.1-pro');
      assert.equal(updated.source, 'live_and_cold_start');
      assert.equal(updated.live.samples, 1);
      assert.equal(updated.live.testPassRate, 1);

      // 参考表与偏离推荐校验
      const descriptors = reg.listMemberModelDescriptors({ includeMultiModels: true });
      const { snapshot, referenceSnapshotRef } = buildLeaderReferenceTable({
        descriptors,
        quotaSnapshot: quotaService.getPublicSnapshot(nowTs),
        spendHistoryStore: spendStore,
        trackRecordStore: trackStore,
        role: 'reviewer',
        taskType: 'review',
        readyMemberIds: ['kimi', 'deepseek', 'doubao', 'codebuddy', 'copilot'],
        writerFamily: 'openai',
        paidGrants: [
          { provider: 'kimi', model: 'kimi-k3.1-pro', family: 'kimi', strength: 'low', purpose: 'review', unit: 'cny_fen', maxSpend: 50 },
          { provider: 'doubao', model: 'doubao-seed-2-1-pro-260915', family: 'doubao', strength: 'default', purpose: 'review', unit: 'cny_fen', maxSpend: 50 },
        ],
        nowTs,
      });
      assert.equal(snapshot.audience, 'leader_internal');
      assert.equal(snapshot.advisoryOnly, true);
      assert.equal(referenceSnapshotRef.kind, 'reference-snapshot');
      assert.match(referenceSnapshotRef.sha256, /^[a-f0-9]{64}$/);

      const copilotRow = snapshot.entries.find(e => e.memberId === 'copilot' && e.model === 'auto');
      assert.equal(copilotRow.reviewPolicyLabel, '可写不可复核');
      assert.equal(copilotRow.eligible, false);

      const spaceBunnyRow = snapshot.entries.find(e => e.memberId === 'codebuddy' && e.model === 'space-bunny');
      assert.equal(spaceBunnyRow, undefined); // space-bunny 已被禁用或即使传入也不得复核

      const recFirst = snapshot.recommended[0];
      const second = snapshot.recommended[1];
      assert.ok(recFirst && second, '应至少有两位合格复核候选以测试偏离');

      // 选推荐第 2 位但无 deviationReason → 必须拦截
      const noDevReason = validateSelectionDeviation({
        referenceSnapshot: snapshot,
        selected: { memberId: second.memberId, model: second.model, strength: second.defaultStrength },
        selectionReason: '想换一个试试',
        deviationReason: null,
      });
      assert.equal(noDevReason.ok, false);
      assert.equal(noDevReason.error, 'DEVIATION_REASON_REQUIRED');

      const withDevReason = validateSelectionDeviation({
        referenceSnapshot: snapshot,
        selected: { memberId: second.memberId, model: second.model, strength: second.defaultStrength },
        selectionReason: '备选复核稳定',
        deviationReason: '首位留给长 diff 任务，仍在预算内',
      });
      assert.equal(withDevReason.ok, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P1-1 宿主批准起草卡、拒认直传授权、实算输入/传 maxTokens、失败扣减与普通起草/回退/下轮门禁', async () => {
    const root = makeTempDir('r10-cf-p1-');
    const projDir = path.join(root, 'proj');
    const projDir2 = path.join(root, 'proj2');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(projDir2, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p1","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n');
    fs.writeFileSync(path.join(projDir2, 'package.json'), '{"name":"p2","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n');

    // 验证 deepseek buildBody 严格传递 max_tokens 且拒非正整数
    const origFetch = global.fetch;
    const seenBodies = [];
    global.fetch = async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ choices: [{ message: { content: '{}' } }] }),
        text: async () => JSON.stringify({ choices: [{ message: { content: '{}' } }] }),
      };
    };
    try {
      await deepseekProvider.projectChat([{ role: 'user', content: 'hi' }], {
        hostConfig: { apiKey: 'sk-test-fake', baseUrl: 'https://api.deepseek.com/chat/completions' },
        maxTokens: 2048,
      });
      await deepseekProvider.projectChat([{ role: 'user', content: 'hi' }], {
        hostConfig: { apiKey: 'sk-test-fake', baseUrl: 'https://api.deepseek.com/chat/completions' },
        maxTokens: -5,
      });
      assert.equal(seenBodies[0].max_tokens, 2048);
      assert.equal(Object.hasOwn(seenBodies[1], 'max_tokens'), false);
    } finally {
      global.fetch = origFetch;
    }

    try {
      // 1) 项目路径：伪造 payload.draftingAuth 被拒；大提示词重算超上界调用前拦截；失败也持久扣减；重绑目录失效
      let dsCalls = 0;
      let dsMode = 'fail';
      const seenMaxTokens = [];
      const fakeProjProvider = () => ({
        projectChat: async (_msgs, opts = {}) => {
          dsCalls++;
          seenMaxTokens.push(opts.maxTokens);
          if (dsMode === 'fail') return { ok: false, error: 'HTTP', detail: 'simulated error' };
          return {
            ok: true,
            usage: { inputTokens: 200, outputTokens: 100 },
            message: {
              content: JSON.stringify({
                goal: '目标',
                statusSummary: '现状',
                acceptance: [{ id: 'A1', text: '通过' }],
                testCommand: 'npm test',
                roundPlan: {
                  title: 'R1',
                  tasks: [{
                    id: 'T1', title: '文本', providerId: 'deepseek', model: 'deepseek-v4-pro',
                    selectionReason: 'ok', quotaSource: '按量', capability: 'text',
                    writeScope: [], acceptanceIds: ['A1'], instruction: 'go', dependsOn: [],
                  }],
                },
              }),
            },
          };
        },
      });
      const gc1 = createGroupChat({ spaceId: SPACE_ID, getProvider: fakeProjProvider, availabilityOf: async () => true });
      const pm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: gc1,
        getProvider: fakeProjProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' }),
        memberDataDir: path.join(root, 'pm-data'),
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
        workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      });
      assert.equal(pm.bindFolder(projDir).ok, true);

      // 伪造 payload.draftingAuth 必须无效
      const forgedRes = await pm.proposeProject({
        text: '测试',
        draftingAuth: {
          paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 999 }],
        },
      });
      assert.equal(forgedRes.ok, false);
      assert.equal(forgedRes.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(dsCalls, 0);

      // 批准一张仅允许 1 次、20 分的起草卡；用大输入导致重算超额在调用前即拦
      const tightCard = makeCard({
        cardId: 'card-tight',
        bindingEpoch: pm.getMemberBindingEpoch(),
        maxCalls: 1,
        maxSpend: [{ unit: 'cny_fen', amount: 1 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 1 }],
      });
      const tightApp = pm.approveDraftingCard({ card: tightCard });
      assert.equal(tightApp.ok, true);
      const bigText = 'x'.repeat(20000);
      const overPromptRes = await pm.proposeProject({ text: bigText, providerId: 'deepseek', draftingApprovalRef: tightApp.approvalRef });
      assert.equal(overPromptRes.ok, false);
      assert.equal(overPromptRes.error, 'SPEND_BUDGET_EXCEEDED');
      assert.equal(dsCalls, 0);

      // 批准 1 次 30 分卡，首调失败后回执已消耗，第 2 次必须被 CALL_BUDGET_EXCEEDED 拦截
      const oneShotCard = makeCard({
        cardId: 'card-oneshot',
        bindingEpoch: pm.getMemberBindingEpoch(),
        maxCalls: 1,
        maxSpend: [{ unit: 'cny_fen', amount: 30 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 30 }],
      });
      const oneApp = pm.approveDraftingCard({ card: oneShotCard });
      assert.equal(oneApp.ok, true);
      const failCall = await pm.proposeProject({ text: '正常目标', providerId: 'deepseek', draftingApprovalRef: oneApp.approvalRef });
      assert.equal(failCall.ok, false);
      assert.equal(dsCalls, 1);
      assert.ok(Number.isSafeInteger(seenMaxTokens[0]) && seenMaxTokens[0] > 0, '必须把 maxTokens 传给适配器');

      dsMode = 'ok';
      const replayFail = await pm.proposeProject({ text: '正常目标', providerId: 'deepseek', draftingApprovalRef: oneApp.approvalRef });
      assert.equal(replayFail.ok, false);
      assert.equal(replayFail.error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(dsCalls, 1);

      // 重绑新目录后旧 approvalRef 必须因代次不符被拒绝
      const freshCard = makeCard({
        cardId: 'card-rebind',
        bindingEpoch: pm.getMemberBindingEpoch(),
        maxCalls: 2,
        maxSpend: [{ unit: 'cny_fen', amount: 50 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 50 }],
      });
      const rebindApp = pm.approveDraftingCard({ card: freshCard });
      assert.equal(pm.bindFolder(projDir2).ok, true);
      const staleEpochRes = await pm.proposeProject({ text: '目标2', providerId: 'deepseek', draftingApprovalRef: rebindApp.approvalRef });
      assert.equal(staleEpochRes.ok, false);
      assert.equal(staleEpochRes.error, 'STALE_BINDING_EPOCH');
      pm.closeMemberStores();

      // 2) Codex 优先路径也必须先预留再启动，失败时持久结算扣减
      let codexStarts = 0;
      const codexFailReg = createWorkerRegistry({
        codexOptions: {
          binFinder: () => '/usr/local/bin/codex',
          spawnFn: () => { throw new Error('unexpected spawn'); },
        },
      });
      // 用可控假 executor 测 Codex 优先预留
      const fakeCodexPm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: fakeProjProvider, availabilityOf: async () => true }),
        getProvider: fakeProjProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
        memberDataDir: path.join(root, 'codex-data'),
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
        workerRegistry: {
          ...codexFailReg,
          getExecutor: (id) => id === 'openai' ? {
            start: () => {
              codexStarts++;
              return { result: Promise.resolve({ ok: false, error: 'HTTP', detail: 'codex fail' }), stop: () => {} };
            },
          } : null,
        },
      });
      assert.equal(fakeCodexPm.bindFolder(projDir).ok, true);
      const codexCard = makeCard({
        cardId: 'card-codex-1',
        bindingEpoch: fakeCodexPm.getMemberBindingEpoch(),
        maxCalls: 1,
        maxSpend: [{ unit: 'calls', amount: 0 }],
        acceptanceReserve: { calls: 0, spend: [] },
      });
      const codexApp = fakeCodexPm.approveDraftingCard({ card: codexCard });
      const c1 = await fakeCodexPm.proposeProject({ text: 'codex test', draftingApprovalRef: codexApp.approvalRef });
      assert.equal(c1.ok, false);
      assert.equal(codexStarts, 1);
      const c2 = await fakeCodexPm.proposeProject({ text: 'codex test', draftingApprovalRef: codexApp.approvalRef });
      assert.equal(c2.ok, false);
      assert.equal(c2.error, 'CALL_BUDGET_EXCEEDED');
      assert.equal(codexStarts, 1);
      fakeCodexPm.closeMemberStores();

      // 3) leader.js 普通起草（手动选 DeepSeek 与自动回退 DeepSeek）在 autonomyEventsV2: true 下同样受门禁约束
      let leaderDsCalls = 0;
      const leaderMaxTokens = [];
      const leaderGetProv = (id) => {
        if (id === 'openai') {
          return {
            chatCli: async () => ({ ok: false, error: 'AUTH', detail: 'not logged in' }),
          };
        }
        if (id === 'deepseek') {
          return {
            chat: async (_msgs, opts = {}) => {
              leaderDsCalls++;
              leaderMaxTokens.push(opts.maxTokens);
              return {
                ok: true,
                usage: { inputTokens: 150, outputTokens: 80 },
                message: {
                  content: JSON.stringify({
                    schemaVersion: 1,
                    title: '普通计划',
                    tasks: [{
                      id: 't1', title: '任务1', providerId: 'deepseek', instruction: '完成',
                      kind: 'code', capability: 'text', dependsOn: [],
                    }],
                  }),
                },
              };
            },
          };
        }
        return null;
      };
      const leaderGc = createGroupChat({
        spaceId: SPACE_ID,
        getProvider: leaderGetProv,
        availabilityOf: async (id) => id === 'openai' || id === 'deepseek',
      });
      const leaderInst = createLeader({
        spaceId: SPACE_ID,
        groupChat: leaderGc,
        getProvider: leaderGetProv,
        availabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        projectAvailabilityOf: async (id) => ({ available: id === 'deepseek' }),
        autonomyEventsV2: true,
        autonomyDataDir: path.join(root, 'leader-v2'),
        backupBaseDir: path.join(root, 'backups'),
        lockDir: path.join(root, 'locks'),
        config: {
          deepseekModel: 'deepseek-v4-pro',
          preferences: { code: ['deepseek'], review: ['deepseek'], longDocument: ['deepseek'], research: ['deepseek'], chineseChat: ['deepseek'] },
        },
      });

      // 手动选 DeepSeek 且未批准 → 拦截 0 调用
      const lManualUnauth = await leaderInst.propose({
        text: '写个脚本', providerId: 'deepseek', skipFolderSearch: true,
        draftingAuth: { paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 99 }] },
      });
      assert.equal(lManualUnauth.ok, false);
      assert.equal(lManualUnauth.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(leaderDsCalls, 0);

      // 自动回退到 DeepSeek 且未批准 → 拦截 0 调用
      const lAutoFallbackUnauth = await leaderInst.propose({ text: '写个脚本', providerId: 'auto', skipFolderSearch: true });
      assert.equal(lAutoFallbackUnauth.ok, false);
      assert.equal(lAutoFallbackUnauth.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(leaderDsCalls, 0);

      // 经宿主批准普通起草卡 → 放行、传 maxTokens、消耗额度
      const lCard = makeCard({
        cardId: 'card-leader-casual',
        bindingEpoch: 0,
        maxCalls: 2,
        maxSpend: [{ unit: 'cny_fen', amount: 30 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 30 }],
      });
      const lApp = leaderInst.approveDraftingCard({ card: lCard });
      assert.equal(lApp.ok, true, JSON.stringify(lApp));
      const autoWithApproval = await leaderInst.propose({
        text: '写个脚本', providerId: 'auto', skipFolderSearch: true, draftingApprovalRef: lApp.approvalRef,
      });
      assert.equal(autoWithApproval.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(leaderDsCalls, 0);
      const lOk = await leaderInst.propose({
        text: '写个脚本', providerId: 'deepseek', skipFolderSearch: true, draftingApprovalRef: lApp.approvalRef,
      });
      assert.equal(lOk.ok, true, JSON.stringify(lOk));
      assert.equal(leaderDsCalls, 1);
      assert.ok(Number.isSafeInteger(leaderMaxTokens[0]) && leaderMaxTokens[0] > 0);
      leaderInst.closeMemberStores();

    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CG ① 普通起草长历史摘要须获宿主批准并先计账，失败也结算', async () => {
    const root = makeTempDir('r10-cg-summary-');
    const budgetFile = path.join(root, 'spaces', SPACE_ID, 'budgets', 'draft-card-summary.json');
    const readRecords = () => Object.values(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).reservations);
    let summaryCalls = 0;
    let failSummary = false;
    let checkedBeforeSend = false;
    const getProvider = id => {
      if (id === 'openai') return { chatCli: async () => ({ ok: true, message: { content: JSON.stringify({
        schemaVersion: 1, title: '普通计划', tasks: [{ id: 't1', title: '任务', providerId: 'deepseek',
          instruction: '完成', kind: 'code', capability: 'text', dependsOn: [] }],
      }) } }) };
      if (id !== 'deepseek') return null;
      return { chat: async (messages, opts) => {
        summaryCalls++;
        if (!fs.existsSync(budgetFile)) return { ok: true, message: { content: '短摘要' } };
        const rec = readRecords().find(r => r.model === 'deepseek-flash' && r.status === 'intended');
        checkedBeforeSend = Boolean(rec && rec.maxOutputTokens === opts.maxTokens && opts.maxTokens === 1024 &&
          rec.maxInputTokens === budgetApi().estimatePromptInputTokens(messages));
        if (failSummary) throw new Error('fake summary failure');
        return { ok: true, usage: { inputTokens: 100, outputTokens: 10 }, message: { content: '短摘要' } };
      } };
    };
    const context = createContextManager({ getProvider });
    const leader = createLeader({
      spaceId: SPACE_ID, getProvider, autonomyEventsV2: true, autonomyDataDir: root,
      groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider, availabilityOf: async () => true }),
      availabilityOf: async id => ({ available: id === 'openai' || id === 'deepseek' }),
      projectAvailabilityOf: async id => ({ available: id === 'openai' || id === 'deepseek' }),
      contextManager: { prepareContext: opts => context.prepareContext({
        ...opts, existingSummary: null,
        maxInputBytes: Buffer.byteLength(opts.systemPrompt) + 6000,
        history: [{ role: 'user', seq: 1, content: 'x'.repeat(3000) }, { role: 'user', seq: 2, content: 'recent' }],
      }) },
    });
    try {
      const opts = { providerId: 'openai', skipFolderSearch: true };
      assert.equal((await leader.propose({ ...opts, text: '起草第一版' })).ok, true);
      const denied = await leader.propose({ ...opts, text: '更新草案', paidGrants: [{ model: 'deepseek-flash' }] });
      assert.equal(summaryCalls, 0, '未批准不得发摘要请求');
      assert.equal(denied.error, 'INPUT_TOO_LONG');
      assert.match(denied.detail, /内容过长/);

      const card = makeCard({ cardId: 'card-summary', bindingEpoch: 0, maxCalls: 4,
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-flash', family: 'deepseek', strength: 'high',
          purpose: 'drafting', unit: 'cny_fen', maxSpend: 100 }],
      });
      const approval = leader.approveDraftingCard({ card });
      assert.equal(approval.ok, true);
      const revise = () => leader.propose({ ...opts, text: '更新草案', draftingApprovalRef: approval.approvalRef });
      assert.equal((await revise()).ok, true);
      assert.equal(summaryCalls, 1);
      assert.equal(checkedBeforeSend, true);
      assert.ok(readRecords().some(r => r.model === 'deepseek-flash' && r.status === 'settled' && r.settledAmount > 0));
      failSummary = true;
      assert.equal((await revise()).error, 'INPUT_TOO_LONG');
      assert.equal(summaryCalls, 2);
      assert.ok(readRecords().some(r => r.model === 'deepseek-flash' && r.status === 'settled' && r.settledQuality === 'unknown'));
    } finally {
      leader.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮', async () => {
    const results = await Promise.allSettled([exerciseR10ChPlainPaths(), exerciseR10ChProjectPaths()]);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, '负责人路径回归失败');
  });

  await test('R10-CG ③ 两个锁回收者交错时保留新锁，覆盖空白、半写和完整锁', async () => {
    const root = makeTempDir('r10-cg-lock-');
    const card = makeCard();
    const originalRename = fs.renameSync;
    try {
      for (const [index, stale] of ['', '{"pid":', '{"pid":10001,"token":"dead"}'].entries()) {
        const runId = `lock-race-${index}`;
        const ledger = budgetApi().openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId, bindingEpoch: 1, card,
          isPidAlive: pid => pid !== 10001, lockTimeoutMs: 30, staleEmptyLockGraceMs: 0 });
        const lockPath = path.join(root, 'spaces', SPACE_ID, 'budgets', `${runId}.lock`);
        fs.writeFileSync(lockPath, stale);
        const live = JSON.stringify({ pid: process.pid, token: `live-${index}` });
        let interleaved = false;
        fs.renameSync = (src, dst) => {
          if (!interleaved && src === lockPath) {
            // 另一个回收者先移走旧锁，新持有者已取得同名锁。
            interleaved = true;
            originalRename(src, `${src}.other-reclaimer`);
            fs.writeFileSync(src, live, { flag: 'wx' });
          }
          return originalRename(src, dst);
        };
        await assert.rejects(ledger.recordLocalTest({ testId: 'blocked' }), { code: 'LOCK_BUSY' });
        assert.equal(interleaved, true);
        assert.equal(fs.readFileSync(lockPath, 'utf8'), live);
        assert.equal(ledger.getSnapshot().localTests.length, 0);
      }
    } finally {
      fs.renameSync = originalRename;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P2-2 锁文件所有者 PID 安全回收、全入口共用锁与崩溃后从 v2 事实补齐且不重复写', async () => {
    const root = makeTempDir('r10-cf-p22-');
    try {
      const { openBudgetLedger, estimateCallCostBound } = budgetApi();
      const card = makeCard({
        cardId: 'card-p22',
        bindingEpoch: 1,
        maxCalls: 4,
        maxSpend: [{ unit: 'cny_fen', amount: 100 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 100 }],
      });

      // 1) 死进程残留锁可安全回收；活进程持有的锁绝不回收
      const budgetsDir = path.join(root, 'spaces', SPACE_ID, 'budgets');
      fs.mkdirSync(budgetsDir, { recursive: true, mode: 0o700 });
      const deadLockPath = path.join(budgetsDir, 'run-lock-dead.lock');
      fs.writeFileSync(deadLockPath, JSON.stringify({ pid: 999991, acquiredAt: 1000, token: 'dead-tok' }), { mode: 0o600 });

      const ledgerDead = openBudgetLedger({
        dataDir: root, spaceId: SPACE_ID, runId: 'run-lock-dead', bindingEpoch: 1, card,
        isPidAlive: (pid) => pid !== 999991,
      });
      const recDead = await ledgerDead.reserve({
        reservationId: 'dead-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high',
      });
      assert.equal(recDead.ok, true);

      const aliveLockPath = path.join(budgetsDir, 'run-lock-alive.lock');
      fs.writeFileSync(aliveLockPath, JSON.stringify({ pid: 888881, acquiredAt: Date.now(), token: 'alive-tok' }), { mode: 0o600 });
      const ledgerAlive = openBudgetLedger({
        dataDir: root, spaceId: SPACE_ID, runId: 'run-lock-alive', bindingEpoch: 1, card,
        isPidAlive: () => true,
        lockTimeoutMs: 60,
      });
      await assert.rejects(() => ledgerAlive.reserve({
        reservationId: 'alive-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high',
      }), (err) => err && (err.code === 'LOCK_BUSY' || err.code === 'EEXIST'));
      assert.equal(fs.existsSync(aliveLockPath), true, '存活进程持有的锁不得被误删');

      // 2) recordLocalTest 与 reconcileOnRestart 走同一锁，与并发 reserve 串行不互相覆盖
      const ledgerSync = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-lock-sync', bindingEpoch: 1, card });
      const [ltRes, rRes, recRes] = await Promise.all([
        ledgerSync.recordLocalTest({ testId: 'lt-1', durationMs: 50, passed: true }),
        ledgerSync.reserve({ reservationId: 'sync-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high' }),
        ledgerSync.reconcileOnRestart(),
      ]);
      assert.equal(ltRes.ok, true);
      assert.equal(rRes.ok, true);
      assert.ok(recRes);
      const snapAfterRace = ledgerSync.getSnapshot();
      assert.equal(snapAfterRace.localTests.length, 1);
      assert.equal(snapAfterRace.callsInFlight, 1);

      // 3) 崩溃缺口恢复：v2 store 已提交 usage.reserved + effect.intended，但账本 JSON 未落盘
      const v2Store = openTestAutonomyStore(root);
      const runIdGap = 'run-v2-gap';
      const runScope = { spaceId: SPACE_ID, bindingEpoch: 1, runId: runIdGap, round: null, taskId: null, attempt: null };
      const gapBound = estimateCallCostBound({ provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high' });
      const reqPayload = {
        reservationId: 'gap-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: gapBound.unit, upperBoundAmount: gapBound.upperBoundAmount, paid: true, isAcceptance: false,
      };
      const crypto = require('node:crypto');
      const { canonicalize } = require('../project/member-events');
      const refHash = (kind, obj) => ({ kind, sha256: crypto.createHash('sha256').update(canonicalize(obj)).digest('hex') });
      const revEv = v2Store.appendInternal({
        action: 'usage.reserved',
        scope: runScope,
        causationId: null,
        host: { reservationId: 'gap-1', purpose: 'review', reservationRef: refHash('usage-reservation', reqPayload) },
      });
      v2Store.appendInternal({
        action: 'effect.intended',
        scope: runScope,
        causationId: revEv.eventId,
        host: { effectId: 'eff-gap-1', kind: 'model_call', subjectRef: refHash('effect-subject', { reservationId: 'gap-1', provider: 'deepseek', model: 'deepseek-v4-pro' }) },
      });
      const eventsCountBefore = v2Store.read().events.length;

      const gapCard = makeCard({
        maxCalls: 5, acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ ...card.paidGrants[0], maxSpend: gapBound.upperBoundAmount }],
      });
      const ledgerGap = openBudgetLedger({
        dataDir: root, spaceId: SPACE_ID, runId: runIdGap, bindingEpoch: 1, card: gapCard, autonomyStore: v2Store,
      });
      const recon = await ledgerGap.reconcileOnRestart();
      assert.equal(recon.inFlightIntended.length, 1);
      assert.equal(recon.inFlightIntended[0].reservationId, 'gap-1');
      assert.equal(recon.inFlightIntended[0].doNotResend, true);
      assert.equal(recon.inFlightIntended[0].upperBoundAmount, null);
      assert.equal(recon.unknownHeldByUnit.cny_fen, 100);
      const blocked = await ledgerGap.reserve({ ...reqPayload, reservationId: 'gap-next' });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error, 'SPEND_RECOVERY_NEEDS_OWNER');

      // 重试同笔 reserve / markIntended 不产生重复 v2 事实
      const retryReserve = await ledgerGap.reserve({
        reservationId: 'gap-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high',
      });
      assert.equal(retryReserve.ok, true);
      assert.equal(retryReserve.repeated, true);
      assert.equal(retryReserve.reservation.grantIndex, 0);
      assert.equal((await ledgerGap.reserve({ ...reqPayload, reservationId: 'gap-still-held' })).error, 'SPEND_RECOVERY_NEEDS_OWNER');
      const retryIntended = await ledgerGap.markIntended('gap-1', { effectId: 'eff-gap-1' });
      assert.equal(retryIntended.ok, true);
      assert.equal(retryIntended.repeated, true);
      assert.equal(v2Store.read().events.length, eventsCountBefore, '重试已恢复事实绝不可产生重复事件');
      assert.equal((await ledgerGap.settle('gap-1', { callId: 'gap-call', amount: 1, unit: 'cny_fen', quality: 'reported' })).ok, true);
      assert.equal((await ledgerGap.reserve({ ...reqPayload, reservationId: 'gap-grant-spent' })).error, 'PAID_GRANT_EXCEEDED');
      assert.equal((await ledgerGap.reserve({ ...reqPayload, reservationId: 'gap-after-settlement', maxInputTokens: 1, maxOutputTokens: 1 })).ok, true);

      v2Store.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CH ③ v2 已知结算解除占满并恢复授权用量，未知结算继续占满', async () => {
    const root = makeTempDir('r10-ch-recovery-');
    const store = openTestAutonomyStore(root);
    try {
      const request = { provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high',
        purpose: 'planning', maxInputTokens: 1, maxOutputTokens: 1000 };
      const card = makeCard({
        maxCalls: 12, acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: request.provider, model: request.model, strength: request.strength,
          purpose: request.purpose, family: 'deepseek', unit: 'cny_fen', maxSpend: 2 }],
      });
      for (const [name, amount, quality] of [['known', 1, 'reported'], ['unknown', null, 'unknown'], ['overage', 3, 'reported']]) {
        const runId = `recovery-${name}`;
        const open = () => budgetApi().openBudgetLedger({
          dataDir: root, spaceId: SPACE_ID, runId, bindingEpoch: 1, card, autonomyStore: store,
        });
        const ledger = open();
        const reservationId = `original-${name}`;
        assert.equal((await ledger.reserve({ ...request, maxOutputTokens: 2000, reservationId })).ok, true);
        assert.equal((await ledger.markIntended(reservationId)).ok, true);
        assert.equal((await ledger.settle(reservationId, { callId: `receipt-${name}`, amount, quality })).ok, true);
        fs.unlinkSync(path.join(root, 'spaces', SPACE_ID, 'budgets', `${runId}.json`));

        const recovered = open();
        if (name === 'known') {
          const exceedsGrant = await recovered.reserve({
            ...request, maxOutputTokens: 2000, reservationId: 'first-after-recovery',
          });
          assert.equal(exceedsGrant.error, 'PAID_GRANT_EXCEEDED', '第一次同步账本时就要计入已核实金额');
        }
        await recovered.reconcileOnRestart();
        await recovered.reconcileOnRestart();
        const snapshot = recovered.getSnapshot();
        assert.equal(snapshot.callsUsed, 1);
        assert.equal(snapshot.unknownHeldByUnit.cny_fen, amount === null ? 100 : 0);
        assert.equal(snapshot.spendTotalsByUnit.cny_fen, amount ?? 0);
        const next = () => recovered.reserve({ ...request, reservationId: `next-${name}` });
        if (name === 'known') {
          assert.equal((await next()).ok, true);
          assert.equal((await recovered.reserve({ ...request, reservationId: 'one-too-many' })).error, 'PAID_GRANT_EXCEEDED');
        } else {
          assert.equal((await next()).error, amount === null ? 'SPEND_RECOVERY_NEEDS_OWNER' : 'SPEND_OVERAGE_NEEDS_OWNER');
        }
      }
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P2-3 预留宿主重算、结算须匹配同一预留/同单位/已记意图、拒绝异文重试、超上界实报拦下一笔', async () => {
    const root = makeTempDir('r10-cf-p23-');
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        cardId: 'card-p23',
        bindingEpoch: 1,
        maxCalls: 5,
        maxSpend: [{ unit: 'cny_fen', amount: 100 }],
        acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 100 }],
      });
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-p23', bindingEpoch: 1, card });

      // 1) 调用方伪造 paid=false / unit=calls / upperBoundAmount=0 → 宿主按模型重算为 paid=true, cny_fen, >0
      const spoofed = await ledger.reserve({
        reservationId: 'p23-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', family: 'openai', paid: false, unit: 'calls', upperBoundAmount: 0, channelHardLimit: 0,
      });
      assert.equal(spoofed.ok, true);
      assert.equal(spoofed.reservation.paid, true);
      assert.equal(spoofed.reservation.unit, 'cny_fen');
      assert.equal(spoofed.reservation.family, 'deepseek');
      assert.ok(spoofed.reservation.upperBoundAmount > 0);

      // 2) 未记发出意图直接结算 → INTENT_NOT_RECORDED
      const settleNoIntent = await ledger.settle('p23-1', {
        callId: 'call-1', outcome: 'ok', amount: 10, unit: 'cny_fen', quality: 'reported',
      });
      assert.equal(settleNoIntent.ok, false);
      assert.equal(settleNoIntent.error, 'INTENT_NOT_RECORDED');

      // 3) 记意图后传错单位结算 → UNIT_MISMATCH
      await ledger.markIntended('p23-1', { effectId: 'eff-p23-1' });
      const wrongUnit = await ledger.settle('p23-1', {
        callId: 'call-1', outcome: 'ok', amount: 10, unit: 'credits', quality: 'reported',
      });
      assert.equal(wrongUnit.ok, false);
      assert.equal(wrongUnit.error, 'UNIT_MISMATCH');

      // 4) 超过单笔上界即冻结后续付费，即使总额仍有 15 分可用。
      const overSettle = await ledger.settle('p23-1', {
        callId: 'call-1', outcome: 'ok', amount: 85, unit: 'cny_fen', quality: 'reported',
      });
      assert.equal(overSettle.ok, true);
      assert.equal(overSettle.amount, 85);
      assert.equal(overSettle.released, 0);

      const conflictSettle = await ledger.settle('p23-1', {
        callId: 'call-1', outcome: 'ok', amount: 10, unit: 'cny_fen', quality: 'reported',
      });
      assert.equal(conflictSettle.ok, false);
      assert.equal(conflictSettle.error, 'SETTLEMENT_CONFLICT');

      const nextOver = await ledger.reserve({
        reservationId: 'p23-2', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        strength: 'high', maxInputTokens: 1, maxOutputTokens: 1,
      });
      assert.equal(nextOver.ok, false);
      assert.equal(nextOver.error, 'SPEND_OVERAGE_NEEDS_OWNER');
      assert.equal((await ledger.reserve({ reservationId: 'free-after-overage', provider: 'openai', model: 'codex-cli' })).ok, true);
      const hostCapped = budgetApi().openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'host-capped', bindingEpoch: 1, card,
        pricingTable: { 'deepseek:deepseek-v4-pro': { paid: true, unit: 'cny_fen', enforceableCap: false, channelHardLimit: 7 } } });
      const capped = await hostCapped.reserve({ reservationId: 'capped', purpose: 'review', provider: 'deepseek',
        model: 'deepseek-v4-pro', strength: 'high', channelHardLimit: 0 });
      assert.equal(capped.ok, true);
      assert.equal(capped.reservation.upperBoundAmount, 7);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P2-4 authorize 逐一绑定身份与角色、缺失绑定必拒、账本入口不可被外部 options 覆盖', async () => {
    const root = makeTempDir('r10-cf-p24-');
    const projDir = path.join(root, 'proj');
    const evilDir = path.join(root, 'evil-data');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p24"}\n');
    try {
      const dataDir = path.join(root, 'host-data');
      const pm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        memberDataDir: dataDir,
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });

      // 未绑定目录前不可打开运行账本
      const card = makeCard({
        cardId: 'card-p24', bindingEpoch: 1, maxCalls: 2,
        maxSpend: [{ unit: 'cny_fen', amount: 50 }], acceptanceReserve: { calls: 0, spend: [] },
      });
      assert.equal(pm.openRunBudgetLedger({ runId: 'run-nobind', card }), null);

      assert.equal(pm.bindFolder(projDir).ok, true);
      const epoch = pm.getMemberBindingEpoch();
      const boundCard = makeCard({
        cardId: 'card-p24-bound', bindingEpoch: epoch, maxCalls: 2,
        maxSpend: [{ unit: 'cny_fen', amount: 50 }], acceptanceReserve: { calls: 0, spend: [] },
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek', strength: 'high', purpose: 'review', unit: 'cny_fen', maxSpend: 50 }],
      });

      // 1) openRunBudgetLedger 忽略恶意 dataDir / spaceId / autonomyStore / bindingEpoch
      let evilStoreCalled = false;
      const evilStore = {
        appendInternal: () => { evilStoreCalled = true; return { eventId: 'x' }; },
        read: () => ({ events: [] }),
      };
      const ledger = pm.openRunBudgetLedger({
        runId: 'run-p24',
        card: boundCard,
        dataDir: evilDir,
        spaceId: 'spc-evil',
        bindingEpoch: 999999,
        autonomyStore: evilStore,
      });
      assert.ok(ledger);
      const r = await ledger.reserve({
        reservationId: 'p24-r1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro', strength: 'high',
      });
      assert.equal(r.ok, true);
      assert.equal(evilStoreCalled, false);
      assert.equal(fs.existsSync(path.join(evilDir, 'spaces')), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'spaces', SPACE_ID, 'budgets', 'run-p24.json')), true);
      pm.closeMemberStores();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P2-4 补充：直接校验宿主 authorizeAutonomyEvent 身份绑定与 clearFolder 断绑拒绝', async () => {
    const root = makeTempDir('r10-cf-p24-auth-');
    const projDir = path.join(root, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'package.json'), '{"name":"p24a"}\n');
    try {
      const pm = createProjectManager({
        spaceId: SPACE_ID,
        groupChat: createGroupChat({ spaceId: SPACE_ID, getProvider: () => null, availabilityOf: async () => false }),
        memberDataDir: path.join(root, 'data'),
        lockDir: path.join(root, 'locks'),
        backupBaseDir: path.join(root, 'backups'),
        autonomyEventsV2: true,
      });
      assert.equal(pm.bindFolder(projDir).ok, true);
      const epoch = pm.getMemberBindingEpoch();
      const draftScope = { spaceId: SPACE_ID, bindingEpoch: epoch, runId: null, round: null, taskId: 'draft-1', attempt: null };
      const runScope = { spaceId: SPACE_ID, bindingEpoch: epoch, runId: 'run-1', round: 1, taskId: null, attempt: null };

      // 合法精确配对放行
      assert.equal(pm.authorizeAutonomyEvent({ scope: draftScope, action: 'clarification.answered', who: { id: 'project-owner', role: 'owner' } }), true);
      assert.equal(pm.authorizeAutonomyEvent({ scope: runScope, action: 'plan.amendmentProposed', who: { id: 'project-leader', role: 'leader' } }), true);
      assert.equal(pm.authorizeAutonomyEvent({ scope: runScope, action: 'usage.reserved', who: { id: 'host', role: 'host' } }), true);

      // 通用 owner/leader 与角色错配、错代次一律拒
      assert.equal(pm.authorizeAutonomyEvent({ scope: draftScope, action: 'clarification.answered', who: { id: 'owner', role: 'owner' } }), false);
      assert.equal(pm.authorizeAutonomyEvent({ scope: runScope, action: 'plan.amendmentProposed', who: { id: 'leader', role: 'leader' } }), false);
      assert.equal(pm.authorizeAutonomyEvent({ scope: draftScope, action: 'clarification.answered', who: { id: 'project-leader', role: 'owner' } }), false);
      assert.equal(pm.authorizeAutonomyEvent({ scope: { ...runScope, bindingEpoch: epoch + 1 }, action: 'plan.amendmentProposed', who: { id: 'project-leader', role: 'leader' } }), false);

      const card = makeCard({ cardId: 'card-directory-identity', bindingEpoch: epoch });
      const assertInvalidIdentity = () => {
        assert.equal(pm.authorizeAutonomyEvent({ scope: runScope, action: 'usage.reserved', who: { id: 'host', role: 'host' } }), false);
        assert.equal(pm.openRunBudgetLedger({ runId: 'run-stale-directory', card }), null);
      };
      const originalDir = path.join(root, 'old-proj');
      fs.renameSync(projDir, originalDir);
      assertInvalidIdentity();
      fs.mkdirSync(projDir);
      assertInvalidIdentity();
      fs.rmSync(projDir, { recursive: true });
      fs.renameSync(originalDir, projDir);

      // 解绑目录后全部拒绝
      assert.equal(pm.clearFolder().ok, true);
      assert.equal(pm.authorizeAutonomyEvent({ scope: runScope, action: 'plan.amendmentProposed', who: { id: 'project-leader', role: 'leader' } }), false);
      pm.closeMemberStores();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R10-CF P2-5 DeepSeek/Kimi 缺数值/空串/非数字余额必须返回 unknown 且参考表绝不显示为 0', async () => {
    // DeepSeek 畸形余额形状
    for (const payload of [
      { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: null }] },
      { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '' }] },
      { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '   ' }] },
      { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: 'abc' }] },
      { is_available: false, balance_infos: [] },
      { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: null }] },
    ]) {
      const res = await fetchDeepSeekBalance('sk-ds-fake', {
        httpGet: async () => ({ ok: true, status: 200, json: payload }),
      });
      assert.equal(res.status, 'unknown', JSON.stringify(payload));
      assert.equal(res.amount, null, JSON.stringify(payload));
    }

    // 真实 '0.00' 仍正常解析为 0
    const realZeroDs = await fetchDeepSeekBalance('sk-ds-fake', {
      httpGet: async () => ({ ok: true, status: 200, json: { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] } }),
    });
    assert.equal(realZeroDs.status, 'ok');
    assert.equal(realZeroDs.amount, 0);

    // Kimi 畸形余额形状
    for (const payload of [
      { status: true, data: { available_balance: null } },
      { status: true, data: { available_balance: '' } },
      { status: true, data: { available_balance: '   ' } },
      { status: true, data: { available_balance: false } },
      { status: true, data: { available_balance: 'NaN' } },
      { status: true, data: {} },
    ]) {
      const res = await fetchKimiBalance('sk-kimi-fake', {
        httpGet: async () => ({ ok: true, status: 200, json: payload }),
      });
      assert.equal(res.status, 'unknown', JSON.stringify(payload));
      assert.equal(res.amount, null, JSON.stringify(payload));
    }

    // 参考视图结合 quotaService：is_available=false + 空列表 → 触发冷却，但金额仍为 null / '未知'
    const qs = createQuotaService({
      httpGet: async (url) => {
        if (url.includes('deepseek')) return { ok: true, status: 200, json: { is_available: false, balance_infos: [] } };
        if (url.includes('moonshot')) return { ok: true, status: 200, json: { status: true, data: { available_balance: '' } } };
        return { ok: false, status: 404, json: null };
      },
      binFinder: () => null,
      getHostConfig: () => ({ deepseek: { apiKey: 'sk-ds' }, kimi: { apiKey: 'sk-km' } }),
    });
    await qs.refreshBackground(['deepseek', 'kimi']);
    const refView = qs.getReferenceQuotaView();
    assert.equal(refView.providers.deepseek.balanceKind, 'unknown');
    assert.equal(refView.providers.deepseek.amount, null);
    assert.equal(refView.providers.deepseek.displayBalance, '未知');
    assert.equal(qs.isOnCooldown('deepseek'), true);
    assert.equal(refView.providers.kimi.balanceKind, 'unknown');
    assert.equal(refView.providers.kimi.amount, null);
    assert.equal(refView.providers.kimi.displayBalance, '未知');
  });
}

module.exports = { runR10BudgetTests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  (async () => {
    await runR10BudgetTests(async (name, fn) => {
      try {
        await fn();
        passed++;
        console.log('ok  ' + name);
      } catch (err) {
        failed++;
        console.error('FAIL  ' + name, err);
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  })();
}
