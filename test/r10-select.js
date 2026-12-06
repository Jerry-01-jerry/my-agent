'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertLegacyWriteScope, createProjectManager, runIndependentReview, validateRoundPlan } = require('../project/run');
const { createLeader } = require('../leader');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry } = require('../workers');
const { createCodexWorker } = require('../workers/codex');
const { openAutonomyEventStore } = require('../project/autonomy-events');
const { openMemberEventStore } = require('../project/member-events');
const { createDraftingApprovalStore, freezeAutonomyCard } = require('../project/leader-budget');
const { measureChatRequestBytes } = require('../providers/chat-completions');
const { planRecovery, revisePendingPlan } = require('../project/member-dispatch');

const patchTask = (id, fields = {}) => ({ id, title: id, instruction: id, providerId: 'openai',
  writeScope: ['src.js'], acceptanceIds: ['A1'], selectionReason: '符合本地验收要求',
  deviationReason: '本地证据更直接，调用次数相同', ...fields });
const reviewer = { providerId: 'zhipu', model: 'glm-4.7-flash', selectionReason: '免费异厂复核',
  deviationReason: '复核独立，且走免费额度' };
const draftOutput = (tasks, review = reviewer) => ({
  goal: '验证派发', acceptance: [{ id: 'A1', text: '通过测试' }], testCommand: 'npm test',
  roundPlan: { title: '验证派发', tasks, reviewer: review },
});
const textResult = value => ({ ok: true, message: { content: JSON.stringify(value) } });
const failedReview = () => textResult({ verdict: 'fail', summary: '验收未完成', unmetAcceptanceIds: ['A1'], evidence: [] });
const freeGemini = { 'gemini:gemini-3.8-flash': { paid: false, unit: 'calls', enforceableCap: true } };

async function withProjectFixture({ planning, work, getProvider = () => null,
  getReviewerProvider = id => id === 'zhipu' ? { projectChat: async () => failedReview() } : null,
  isReady = id => ['openai', 'zhipu'].includes(id), onLog = () => {} }, exercise) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10-ef-project-')));
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(root, 'legacy'), { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'autonomy'), { mode: 0o700 });
  fs.writeFileSync(path.join(folder, 'package.json'), '{"name":"selection","scripts":{"test":"node -e \\"process.exit(1)\\""}}');
  const spaceId = 'spc-r10-ef';
  const pauses = [];
  const pm = createProjectManager({
    getDefaultLeader: () => 'openai',
    spaceId, autonomyEventsV2: true, getProvider, getReviewerProvider, appendLog: onLog,
    // These scenarios explicitly approve a free-tier text worker.
    autonomyPricingTable: freeGemini,
    groupChat: createGroupChat({ getProvider, availabilityOf: async () => false }),
    memberDataDir: path.join(root, 'legacy'), autonomyDataDir: path.join(root, 'autonomy'),
    lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
    projectAvailabilityOf: async id => ({ available: isReady(id) }),
    runProjectTests: async () => ({ ran: true, passed: false, exitCode: 1, steps: [
      { command: 'npm test', exitCode: 1, passed: false, stderr: 'AssertionError: acceptance' },
    ] }),
    workerRegistry: {
      ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
      getExecutor: id => id === 'openai' ? { start: request => ({
        result: Promise.resolve(request.mode === 'read-only' && !request.id
          ? { ok: true, text: JSON.stringify(planning(request.instruction)) }
          : work?.(request) || { ok: true, text: '已执行' }),
      }) } : null,
    },
    onEvent: event => {
      if (event.type !== 'project-paused') return;
      pauses.push(event.action);
      pm.resolveAction({ ...event.action, decision: 'stop' });
    },
  });
  try {
    assert.equal(pm.bindFolder(folder).ok, true);
    await exercise({ pm, root, spaceId, pauses });
  } finally {
    pm.closeMemberStores();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function approveProjectCard(pm, spaceId, { maxCalls = 12, selections = [], paidGrants = [] } = {}) {
  const result = pm.approveDraftingCard({ card: freezeAutonomyCard({
    cardId: 'card-r10-ef', cardVersion: 2, planRevision: 1, priorApprovalRef: null, source: 'leader', spaceId,
    bindingEpoch: pm.getMemberBindingEpoch(), modeRevision: 1, goal: '验证派发', acceptanceIds: ['A1'],
    testFingerprint: 'a'.repeat(64), risks: [], deadline: new Date(Date.now() + 600_000).toISOString(),
    roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', settingsRevision: 1, round: 1 },
    scopePolicy: { paths: ['src.js'], acceptanceIds: ['A1'], capabilities: ['projectWrite', 'text', 'projectRead'], quality: 'balanced' },
    selections, referenceSnapshotRef: { kind: 'reference-snapshot', sha256: 'b'.repeat(64) },
    budget: { estimatedCalls: maxCalls, maxCalls, maxSpend: [{ unit: 'cny_fen', amount: 100 }],
      estimatedSpend: [], acceptanceReserve: { calls: 0, spend: [] }, estimateRevision: 1, draftingUsed: { calls: 0, spend: [] } },
    paidGrants, collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
    alternatives: null, assumptions: [], decompositionReason: '验证运行边界', clarificationRef: null,
  }).card });
  assert.equal(result.ok, true, JSON.stringify(result));
  return { draftingApprovalRef: result.approvalRef };
}

async function runProjectDraft(pm, options = {}) {
  const draft = await pm.proposeProject({ text: '验证派发', ...options });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const dispatched = await pm.dispatchProject({ planId: draft.draft.planId, revision: draft.draft.revision });
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  await dispatched.done;
  return pm.getState().lastRun;
}

async function runR10SelectTests(test) {
  const task = (id) => ({ id, title: id, instruction: id, providerId: 'openai', writeScope: ['src.js'], acceptanceIds: ['A1'] });
  await test('R10-E 新计划七项可校验，旧计划仍限六项', () => {
    const plan = { tasks: Array.from({ length: 7 }, (_, i) => task('T' + i)) };
    assert.equal(validateRoundPlan(plan, { autonomyEventsV2: true }).ok, true);
    assert.equal(validateRoundPlan(plan).error, 'INVALID_TASK_COUNT');
  });
  await test('R10-E 稳定问题键最多一次改计划和三轮', () => {
    const used = new Set();
    const keys = [{ key: 'acc:A1', streak: 2 }];
    assert.equal(planRecovery(keys, used, true), 'revise');
    used.add('acc:A1');
    assert.equal(planRecovery(keys, used, true), 'stop');
    assert.equal(planRecovery([{ key: 'acc:A2', streak: 3 }], new Set(), true), 'stop');
    assert.equal(planRecovery(keys, new Set(), false), 'stop');
  });
  await test('R10-E 只改未开始任务，范围或额度扩大需差额卡', () => {
    const base = { revision: 1, tasks: [{ ...task('T1'), status: 'completed' }, { ...task('T2'), status: 'pending' }] };
    const amend = (next, limits = {}) => revisePendingPlan(base, { baseRevision: 1, reason: '拆分', tasks: next }, {
      allowedPaths: ['src.js'], acceptanceIds: ['A1'], remainingCalls: 2, ...limits,
    });
    assert.equal(amend([task('T2')]).plan.revision, 2);
    assert.equal(amend([task('T1')]).error, 'TASK_ALREADY_STARTED');
    assert.equal(amend([{ ...task('T2'), writeScope: ['other.js'] }]).error, 'PLAN_DELTA_APPROVAL_REQUIRED');
    assert.equal(amend([task('T2'), task('T3')], { remainingCalls: 1 }).error, 'PLAN_DELTA_APPROVAL_REQUIRED');
  });
  await test('R10-E 七项预算内通过，两个调用超卡时停在预检', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r10-e-budget-'));
    try {
      const store = createDraftingApprovalStore({ dataDir: root, spaceId: 'spc-r10-e-budget' });
      const requests = Array.from({ length: 7 }, () => ({ provider: 'openai', model: 'codex-cli', purpose: 'work' }));
      assert.equal(store.buildFreeDefaultLedger('budget-yes', 1, 8).previewWork(requests, { requiredReviewCalls: 1 }).ok, true);
      assert.deepEqual(store.buildFreeDefaultLedger('budget-no', 1, 2).previewWork(requests.slice(0, 2),
        { requiredReviewCalls: 1 }), { ok: false, error: 'CALL_BUDGET_EXCEEDED', addedCalls: 1 });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  await test('R10-E 只读执行器过限时无进程、无 stdin', async () => {
    let launches = 0;
    const worker = createCodexWorker({ binFinder: () => 'fake-codex', spawnFn: () => { launches++; throw Error('spawn'); } });
    const handle = worker.start({ mode: 'read-only', instruction: '必保契约', maxPromptBytes: 1 }, { realPath: os.tmpdir() });
    assert.equal((await handle.result).error, 'PROMPT_PROTECTED_OVERFLOW');
    assert.equal(launches, 0);
  });
  await test('R10-E v1 宿主写前读取 v2，按群、绑定、运行和草稿隔离', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r10-e-formats-'));
    const spaceId = 'spc-r10-e';
    const scope = { spaceId, bindingEpoch: 8, runId: 'run-one', round: 1, taskId: null, attempt: null };
    const draftScope = { ...scope, runId: null, round: null, taskId: 'draft-one' };
    const options = { dataDir: root, spaceId, authorize: () => true, supportedVersions: [1, 2],
      groupSettings: { spaceId, autonomyEventsV2: true } };
    const store = openAutonomyEventStore(options);
    const who = { id: 'leader', role: 'leader' };
    const makeProposal = (scope, requestId) => JSON.stringify({ schemaVersion: 2, requestId, scope, to: null,
      action: 'plan.amendmentProposed', causationId: null,
      result: { basePlanRevision: 1, deltaRef: { kind: 'delta', sha256: 'a'.repeat(64) }, reason: '修订', requiresApproval: false },
    });
    try {
      store.append(makeProposal(scope, 'req-1'), who);
      assert.throws(() => assertLegacyWriteScope({ ...scope, taskId: 'work', attempt: 1 }, root, spaceId),
        { code: 'RUN_FORMAT_CONFLICT' });
      assert.doesNotThrow(() => assertLegacyWriteScope(draftScope, root, spaceId));
      assert.doesNotThrow(() => assertLegacyWriteScope({ ...scope, bindingEpoch: 9 }, root, spaceId));
      const v1 = openMemberEventStore(options);
      try {
        const legacyRun = { ...scope, runId: 'legacy-run', round: null };
        v1.appendInternal({ scope: legacyRun, action: 'run.started', to: null, causationId: null,
          host: { approvalRef: { kind: 'checkpoint', sha256: 'b'.repeat(64) },
            limits: { maxCalls: 4, maxRounds: 1, maxReviewCallsPerRound: 2, wallTimeoutMs: 60000 },
            deadline: '2026-11-28T09:00:00.000Z' } });
        assert.throws(() => store.append(makeProposal({ ...legacyRun, round: 1 }, 'req-2'), who),
          { code: 'RUN_FORMAT_CONFLICT' });
      } finally { v1.close(); }
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await test('R10-E 正常入口两轮失败后只改一次，同一验收项改名也在第三轮停机', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r10-e-recovery-')));
    const folder = path.join(root, 'project');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'package.json'), '{"name":"recovery","scripts":{"test":"node -e \"process.exit(1)\""}}');
    const plan = id => ({ title: '测试修复', tasks: [{ ...task(id), selectionReason: '本地写手', strength: 'default' }],
      reviewer: { providerId: 'zhipu', model: 'glm-4.7-flash', strength: 'default', selectionReason: '免费异厂' } });
    const review = { projectChat: async () => ({ ok: true, message: { content: '{"verdict":"fail","unmetAcceptanceIds":["A1"],"evidence":[],"summary":"未修复"}' } }) };
    const writes = [];
    const planningRounds = [];
    let stopped;
    let scheduled;
    let pm;
    const getProvider = () => null;
    pm = createProjectManager({
      getDefaultLeader: () => 'openai',
      spaceId: 'spc-r10-e-recovery', autonomyEventsV2: true, getProvider,
      memberDataDir: path.join(root, 'data'), lockDir: path.join(root, 'locks'), backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ getProvider, availabilityOf: async () => false }),
      projectAvailabilityOf: async id => ({ available: id === 'openai' || id === 'zhipu' }),
      getReviewerProvider: id => id === 'zhipu' ? review : null,
      runProjectTests: async () => ({ ran: true, passed: false, exitCode: 1, steps: [
        { command: 'npm test', exitCode: 1, passed: false, stderr: 'AssertionError: fixed evidence' },
      ] }),
      workerRegistry: {
        ...createWorkerRegistry({ codexOptions: { binFinder: () => null } }),
        getExecutor: id => id === 'openai' ? { start: (request) => {
          const match = request.instruction.match(/当前准备进入第 (\d+)\//);
          let output;
          if (match) {
            const round = Number(match[1]);
            planningRounds.push(round);
            output = { ...plan('renamed-' + round), baseRevision: round - 1, reason: '调整任务',
              ...(round === 3 ? { recovery: { whereWrong: '遗漏失败条件', newPlan: '重新检查失败条件' } } : {}) };
          } else if (request.mode === 'read-only') {
            output = { goal: '修复测试', acceptance: [{ id: 'A1', text: '修复' }], testCommand: 'npm test', roundPlan: plan('original') };
          } else {
            writes.push([request.id, request.strength]);
            output = { wrote: false };
          }
          return { result: Promise.resolve({ ok: true, text: JSON.stringify(output) }) };
        } } : null,
      },
      onEvent: (event) => {
        if (!scheduled && event.type === 'project-update' && event.projectRun.rounds.at(-1)?.status === 'needs_more') {
          const { runId } = event.projectRun;
          assert.equal(pm.scheduleRoundLeader({ runId, expectedRevision: 0, providerId: 'deepseek',
            model: 'deepseek-v4-pro' }).error, 'PLAN_DELTA_APPROVAL_REQUIRED');
          scheduled = {};
          scheduled = pm.scheduleRoundLeader({ runId, expectedRevision: 0, providerId: 'openai', model: 'codex-cli' });
        }
        if (event.type !== 'project-paused') return;
        stopped = event.action;
        assert.equal(pm.resolveAction({ ...event.action, decision: 'approve' }).error, 'NEW_CARD_REQUIRED');
        pm.resolveAction({ ...event.action, decision: 'stop' });
      },
    });
    try {
      assert.equal(pm.bindFolder(folder).ok, true);
      const draft = await pm.proposeProject({ text: '修复测试', maxRounds: 4 });
      assert.equal(draft.ok, true, JSON.stringify(draft));
      const dispatched = await pm.dispatchProject({ planId: draft.draft.planId, revision: draft.draft.revision });
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      await dispatched.done;
      assert.deepEqual(planningRounds, [2, 3]);
      assert.equal(scheduled?.effectiveRound, 2);
      assert.equal(pm.getState().lastRun.roundLeader.settingsRevision, 1);
      assert.deepEqual(writes, [['original', 'default'], ['renamed-2', 'default'], ['renamed-3', 'default']]);
      assert.equal(stopped?.type, 'stuck');
      assert.deepEqual(pm.getState().lastRun.collapsibleDetails.planChanges.at(-1), {
        round: 3, revision: 3, reason: '调整任务', issueKeys: ['acc:A1', 'test:assertionerror: fixed evidence'],
        whereWrong: '遗漏失败条件', newPlan: '重新检查失败条件',
      });
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await test('R10-E 复核强度传到所选适配器，同厂与 Auto 在发送前被剔除', async () => {
    const registry = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
    const calls = [];
    const review = (providerId) => ({
      projectChat: async (_messages, options) => {
        calls.push([providerId, options.model, options.reasoningEffort]);
        return { ok: true, message: { content: '{"verdict":"pass","unmetAcceptanceIds":[],"evidence":[],"summary":"通过"}' } };
      },
    });
    const result = await runIndependentReview({
      writerProviderId: 'qoder', writerFamilies: new Set(['alibaba']),
      reviewerPreference: { providerId: 'deepseek', model: 'deepseek-v4-pro', strength: 'low' },
      approvedReviewers: ['qoder', 'copilot', 'deepseek'],
      diff: { files: [] }, testResult: { ran: true, passed: true, exitCode: 0 },
      workerRegistry: registry, getReviewerProvider: review, availabilityFn: async () => ({ available: true }),
      invokeReview: (_candidate, _messages, _strength, send) => send(),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [['deepseek', 'deepseek-v4-pro', 'low']]);
  });
  await test('R10-EF 起草拒绝只有选人理由的偏离', async () => {
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'gemini'].includes(id),
      planning: () => draftOutput([patchTask('T1', { providerId: 'gemini', model: 'gemini-3.8-flash', capability: 'text',
        writeScope: [], deviationReason: undefined })]),
    }, async ({ pm }) => {
      const top = pm.getAutonomyReferenceTable({ role: 'member', readyMemberIds: ['openai', 'zhipu', 'gemini'] })
        .snapshot.recommended[0];
      assert.notEqual(top.memberId, 'gemini');
      assert.equal((await pm.proposeProject({ text: '验证偏离' })).error, 'DEVIATION_REASON_REQUIRED');
    });
  });
  await test('R10-EF 起草保留草稿、次轮拒绝未就绪且省略模型的复核员', async () => {
    let stage = 'draft-unready';
    let sends = 0;
    const unready = { providerId: 'qoder', selectionReason: '希望异厂复核' };
    await withProjectFixture({
      planning: prompt => prompt.includes('当前准备进入第 2/')
        ? draftOutput([patchTask('T2')], unready).roundPlan
        : draftOutput([patchTask('T1')], stage === 'draft-unready' ? unready : reviewer),
      getReviewerProvider: id => id === 'qoder'
        ? { projectChat: async () => { sends++; return failedReview(); } }
        : id === 'zhipu' ? { projectChat: async () => failedReview() } : null,
    }, async ({ pm, pauses }) => {
      const proposed = await pm.proposeProject({ text: '验证未就绪复核' });
      stage = 'next-unready';
      const run = await runProjectDraft(pm, { maxRounds: 2 });
      assert.equal(proposed.ok, true);
      assert.equal(proposed.draft.roundPlan.reviewerPreference, null);
      assert.match(proposed.draft.roundPlan.reviewerPreferenceRejected.reason, /NOT_READY/);
      assert.match(run.summary, /INELIGIBLE_SELECTION.*NOT_READY/);
      assert.equal(pauses.length, 0);
      assert.equal(sends, 0);
    });
  });
  await test('R10-EF 已批准的非默认复核模型实际发送，身份不符仍拒收', async () => {
    const calls = [];
    const registry = createWorkerRegistry({ codexOptions: { binFinder: () => null } });
    for (const actualModel of ['deepseek-flash', 'deepseek-v4-pro']) {
      const result = await runIndependentReview({
        writerFamilies: new Set(['openai']), approvedReviewers: ['deepseek'],
        reviewerPreference: { providerId: 'deepseek', model: 'deepseek-flash', strength: 'medium' },
        diff: { files: [] }, testResult: { ran: true, passed: false, exitCode: 1 }, workerRegistry: registry,
        getReviewerProvider: () => ({ projectChat: async (_messages, options) => {
          calls.push([options.model, options.reasoningEffort]);
          return { ...failedReview(), actualModel, actualVendor: 'deepseek' };
        } }),
        invokeReview: (selected, _messages, strength, send) => {
          assert.deepEqual([selected.model, strength], ['deepseek-flash', 'medium']);
          return send();
        },
      });
      assert.equal(result.ok, actualModel === 'deepseek-flash', JSON.stringify(result));
      if (!result.ok) assert.equal(result.attempts[0].error, 'REVIEWER_IDENTITY_MISMATCH');
    }
    assert.deepEqual(calls, [['deepseek-flash', 'medium'], ['deepseek-flash', 'medium']]);
  });
  await test('R10-EF 轮内改派先归一化，再按卡内非写成员执行', async () => {
    const textCalls = [];
    const executed = [];
    const member = { memberId: 'gemini', provider: 'gemini', model: 'gemini-3.8-flash', family: 'google',
      strength: 'default', quotaSource: '免费层', paid: false };
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'gemini'].includes(id),
      planning: prompt => prompt.includes('任务 Failed 失败')
        ? { baseRevision: 1, reason: '换成卡内文字成员', tasks: [patchTask('New', {
          providerId: ' gemini ', model: ' gemini-3.8-flash ', capability: ' text ', writeScope: [],
          dependsOn: [' Done '],
        })] }
        : draftOutput([patchTask('Done'), patchTask('Failed', { dependsOn: ['Done'] }), patchTask('Original')]),
      work: request => {
        executed.push(request.id);
        return request.id === 'Failed' ? { ok: false, error: 'CLI_FAILED' } : { ok: true };
      },
      getProvider: id => id === 'gemini' ? { projectChat: async (_messages, options) => {
        textCalls.push(options.model);
        return textResult('分析完成');
      } } : null,
    }, async ({ pm, spaceId, pauses }) => {
      const run = await runProjectDraft(pm, { maxRounds: 1, ...approveProjectCard(pm, spaceId, {
        selections: [{ role: 'writer', selected: member, alternatives: [], selectionReason: '卡内文字成员', deviationReason: null }],
      }) });
      assert.deepEqual(pauses.map(action => action.type), []);
      assert.deepEqual(executed, ['Done', 'Failed']);
      assert.deepEqual(textCalls, ['gemini-3.8-flash']);
      assert.equal(run.collapsibleDetails.planChanges[0]?.revision, 2);
    });
  });
  await test('R10-EF 轮内改派拒空选人理由，失败任务不能保住验收覆盖', async () => {
    for (const invalid of ['reason', 'coverage']) {
      const executed = [];
      await withProjectFixture({
        planning: prompt => prompt.includes('任务 Failed 失败')
          ? { baseRevision: 1, reason: '改派', tasks: [patchTask('New', invalid === 'reason'
            ? { selectionReason: ' ' } : { acceptanceIds: [] })] }
          : draftOutput([patchTask('Failed'), patchTask('Original')]),
        work: request => {
          executed.push(request.id);
          return request.id === 'Failed' ? { ok: false, error: 'CLI_FAILED' } : { ok: true };
        },
      }, async ({ pm }) => {
        await runProjectDraft(pm, { maxRounds: 1 });
        assert.deepEqual(executed, ['Failed', 'Original'], invalid);
      });
    }
  });
  await test('R10-EF 第三轮仅余两次调用时不发规划', async () => {
    const rounds = [];
    await withProjectFixture({
      planning: prompt => {
        const next = Number(prompt.match(/当前准备进入第 (\d+)\//)?.[1]);
        if (!next) return draftOutput([patchTask('T1')]);
        rounds.push(next);
        return { ...draftOutput([patchTask('T' + next)]).roundPlan, baseRevision: next - 1,
          reason: '调整任务', recovery: { whereWrong: '验收失败', newPlan: '重新执行' } };
      },
    }, async ({ pm, spaceId, pauses }) => {
      await runProjectDraft(pm, { maxRounds: 3, ...approveProjectCard(pm, spaceId, { maxCalls: 8 }) });
      assert.deepEqual(rounds, [2]);
      assert.deepEqual(pauses.map(action => action.type), ['stuck']);
    });
  });
  await test('R10-EF 次轮未授权付费改派出差额卡且零付费调用', async () => {
    const paidCalls = [];
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'deepseek'].includes(id),
      planning: prompt => prompt.includes('当前准备进入第 2/')
        ? draftOutput([patchTask('T2', { providerId: 'deepseek', capability: 'text', writeScope: [] })]).roundPlan
        : draftOutput([patchTask('T1')]),
      getProvider: id => id === 'deepseek' ? { projectChat: async () => {
        paidCalls.push(id);
        return textResult('不可发送');
      } } : null,
    }, async ({ pm, pauses }) => {
      await runProjectDraft(pm, { maxRounds: 2 });
      assert.deepEqual(paidCalls, []);
      assert.equal(pauses[0]?.type, 'plan_delta');
      assert.equal(pauses[0].terminal, true);
      assert.equal(pauses[0].planDelta.selections[0].providerId, 'deepseek');
    });
  });
  await test('R10-EF 运行态复核失败后跨池及付费回退零调用', async () => {
    const calls = [];
    const makeProvider = id => ({ projectChat: async () => {
      calls.push(id);
      return { ok: false, error: 'RATE_LIMIT' };
    } });
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'deepseek', 'kimi', 'qoder'].includes(id),
      planning: () => draftOutput([patchTask('T1')]),
      getProvider: id => ['deepseek', 'kimi'].includes(id) ? makeProvider(id) : null,
      getReviewerProvider: id => ['qoder', 'zhipu'].includes(id) ? makeProvider(id) : null,
    }, async ({ pm, pauses }) => {
      await runProjectDraft(pm, { maxRounds: 1 });
      assert.deepEqual(calls, ['zhipu']);
      assert.equal(pauses[0]?.type, 'no_independent_reviewer');
    });
  });
  await test('R10-EF 获准文字成员的非默认强度传到适配器', async () => {
    const calls = [];
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'deepseek'].includes(id),
      planning: () => draftOutput([patchTask('Text', { providerId: 'deepseek', model: 'deepseek-flash',
        strength: 'medium', capability: 'text', writeScope: [] })]),
      getProvider: id => id === 'deepseek' ? { projectChat: async (_messages, options) => {
        calls.push([options.model, options.reasoningEffort]);
        return textResult('分析完成');
      } } : null,
    }, async ({ pm, spaceId }) => {
      await runProjectDraft(pm, { maxRounds: 1, ...approveProjectCard(pm, spaceId, {
        paidGrants: [{ provider: 'deepseek', model: 'deepseek-flash', family: 'deepseek', strength: 'medium',
          purpose: 'work', unit: 'cny_fen', maxSpend: 100 }],
      }) });
      assert.deepEqual(calls, [['deepseek-flash', 'medium']]);
    });
  });
  await test('R10-EF 项目宿主补记气泡与跨目录授权均阻断混写', async () => {
    await withProjectFixture({}, async ({ pm, root, spaceId }) => {
      const v1 = openMemberEventStore({ dataDir: path.join(root, 'legacy'), spaceId, authorize: () => true });
      const v2 = openAutonomyEventStore({ dataDir: path.join(root, 'autonomy'), spaceId, authorize: () => true,
        supportedVersions: [1, 2], groupSettings: { spaceId, autonomyEventsV2: true } });
      const scope = { spaceId, bindingEpoch: pm.getMemberBindingEpoch(), runId: 'conflict-run',
        round: null, taskId: null, attempt: null };
      try {
        // Produce the v2 fact first. The separate v1 fixture simulates an older, unreconciled journal.
        const nextScope = { ...scope, round: 1 };
        v2.append(JSON.stringify({ schemaVersion: 2, requestId: 'amend-one', scope: nextScope, to: null,
          action: 'plan.amendmentProposed', causationId: null, result: {
            basePlanRevision: 1, deltaRef: { kind: 'delta', sha256: 'a'.repeat(64) }, reason: '修订', requiresApproval: false,
          } }), { id: 'project-leader', role: 'leader' });
        v1.appendInternal({ action: 'run.finished', scope, to: null, causationId: null,
          host: { outcome: 'ok', reason: '完成', summary: '旧运行' } });
      } finally {
        v2.close();
        v1.close();
      }
      const nextScope = { ...scope, round: 1 };
      assert.deepEqual(pm.appendMissingBubbles(spaceId), { ok: false, error: 'RUN_FORMAT_CONFLICT' });
      assert.throws(() => pm.authorizeAutonomyEvent({ who: { id: 'project-leader', role: 'leader' },
        scope: nextScope, action: 'plan.amendmentProposed' }), { code: 'RUN_FORMAT_CONFLICT' });
      pm.closeMemberStores();
      const inspected = openMemberEventStore({ dataDir: path.join(root, 'legacy'), spaceId, authorize: () => true });
      try {
        assert.equal(inspected.read().events.some(event => event.action === 'bubble.rendered'), false);
      } finally { inspected.close(); }
    });
  });
  await test('R10-EF 普通计划全部任务可返工且保留一次最终总结', async () => {
    const taskIds = ['T1', 'T2'];
    const calls = [];
    const assessments = verdict => taskIds.map(taskId => ({ taskId, verdict, reason: '核对交付要求' }));
    const getProvider = id => id === 'gemini' ? { chat: async () => {
      calls.push('worker');
      return textResult({ changedFiles: [], testExitCode: 0, contentSummary: '完成分析' });
    } } : id === 'openai' ? {
      getCliAvailability: async () => ({ available: true }),
      chatCli: async ([system]) => {
        if (system.content.includes('逐项审核')) {
          calls.push('review');
          return textResult({ reviews: assessments('revise') });
        }
        if (system.content.includes('返工轮次已经结束')) {
          calls.push('final');
          return textResult({ finalReviews: assessments('pass'), summary: '返工验收完成' });
        }
        return textResult({ schemaVersion: 1, title: '返工验证', tasks: taskIds.map(id => ({
          id, title: id, kind: 'code', providerId: 'gemini', instruction: '分析', capability: 'text', dependsOn: [],
        })) });
      },
    } : null;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r10-ef-plain-'));
    const avail = async id => ({ available: ['openai', 'gemini'].includes(id) });
    const manager = createLeader({ autonomyEventsV2: true, autonomyDataDir: root, getProvider,
      autonomyPricingTable: freeGemini,
      availabilityOf: avail, projectAvailabilityOf: avail,
      groupChat: createGroupChat({ getProvider, availabilityOf: avail }) });
    try {
      const draft = await manager.propose({ providerId: 'openai', text: '验证返工', skipFolderSearch: true });
      assert.equal(draft.ok, true, JSON.stringify(draft));
      const run = await manager.dispatch({ providerId: 'openai', planId: draft.draft.planId, revision: draft.draft.revision });
      assert.equal(run.ok, true, JSON.stringify(run));
      await run.done;
      assert.deepEqual(calls, ['worker', 'worker', 'review', 'worker', 'worker', 'final']);
    } finally {
      manager.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  await test('R10-E 普通 DeepSeek、Kimi 与旧自动回退按最终请求体上限裁剪', async () => {
    const getModel = (id) => id === 'deepseek' ? 'deepseek-v4-pro' : require('../providers/kimi').getChatModel();
    for (const providerId of ['deepseek', 'kimi', 'auto']) {
      const limits = [];
      const getProvider = id => {
        if (id === 'openai') return { getCliAvailability: async () => ({ available: false, error: 'CLI_NOT_FOUND' }) };
        return id === (providerId === 'auto' ? 'deepseek' : providerId) ? {
          chat: async (messages, options) => {
            limits.push({ cap: options.maxRequestBytes, model: options.model, size: measureChatRequestBytes(id, messages, options) });
            return { ok: true, message: { content: JSON.stringify({ schemaVersion: 1, title: '计划', tasks: [
              { id: 'T1', title: '分析', kind: 'code', providerId: id, instruction: '分析', capability: 'text', dependsOn: [] },
            ] }) } };
          },
        } : null;
      };
      const avail = async id => ({ available: id === (providerId === 'auto' ? 'deepseek' : providerId) });
      const manager = createLeader({
        leaderPromptMaxBytes: 12000, getProvider, availabilityOf: avail, projectAvailabilityOf: avail,
        groupChat: createGroupChat({ getProvider, availabilityOf: avail }),
      });
      try {
        const result = await manager.propose({ providerId, text: '"很长\n"'.repeat(6000), skipFolderSearch: true });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(limits.length, 1);
        assert.equal(limits[0].cap, 12000);
        assert.equal(limits[0].model, getModel(providerId === 'auto' ? 'deepseek' : providerId));
        assert.ok(limits[0].size <= limits[0].cap);
      } finally { manager.closeMemberStores(); }
    }
  });
  await test('R10-F P3-1 次轮计划遗漏未达成验收项被拒 ACCEPTANCE_COVERAGE_LOST', async () => {
    const unitLost = revisePendingPlan(
      { revision: 1, tasks: [] },
      { baseRevision: 1, reason: '第2轮', tasks: [patchTask('T2', { acceptanceIds: ['A1'] })] },
      { allowedPaths: ['src.js'], acceptanceIds: ['A1', 'A2'], requiredAcceptanceIds: ['A1', 'A2'], remainingCalls: 3 }
    );
    assert.equal(unitLost.ok, false);
    assert.equal(unitLost.error, 'ACCEPTANCE_COVERAGE_LOST');

    const round2Writes = [];
    await withProjectFixture({
      planning: prompt => prompt.includes('当前准备进入第 2/')
        ? draftOutput([patchTask('T2', { acceptanceIds: ['A1'] })]).roundPlan
        : { goal: '验证次轮覆盖', acceptance: [{ id: 'A1', text: '条件1' }, { id: 'A2', text: '条件2' }],
          testCommand: 'npm test', roundPlan: { title: '首轮', reviewer, tasks: [patchTask('T1', { acceptanceIds: ['A1', 'A2'] })] } },
      work: request => {
        if (request.id === 'T2') round2Writes.push(request.id);
        return { ok: true };
      },
      getReviewerProvider: id => id === 'zhipu' ? { projectChat: async () => textResult({
        verdict: 'fail', summary: 'A1与A2均未达成', unmetAcceptanceIds: ['A1', 'A2'], evidence: [],
      }) } : null,
    }, async ({ pm }) => {
      const run = await runProjectDraft(pm, { maxRounds: 2 });
      assert.equal(run.status, 'failed');
      assert.match(run.summary, /ACCEPTANCE_COVERAGE_LOST/);
      assert.deepEqual(round2Writes, []);
    });
  });
  await test('R10-F P3-2 轮内修订被程序驳回时写审计事件并在折叠区可见', async () => {
    const logs = [];
    const executed = [];
    let autonomyDir = null;
    await withProjectFixture({
      onLog: entry => logs.push(entry),
      planning: prompt => prompt.includes('任务 Failed 失败')
        ? { baseRevision: 1, reason: '无效选人理由修订', tasks: [patchTask('New', { selectionReason: ' ' })] }
        : draftOutput([patchTask('Failed'), patchTask('Original')]),
      work: request => {
        executed.push(request.id);
        return request.id === 'Failed' ? { ok: false, error: 'CLI_FAILED' } : { ok: true };
      },
    }, async ({ pm, root, spaceId }) => {
      autonomyDir = path.join(root, 'autonomy');
      const run = await runProjectDraft(pm, { maxRounds: 1 });
      assert.deepEqual(executed, ['Failed', 'Original']);
      assert.ok(logs.some(entry => entry && entry.event === 'plan.amendmentRejected' && entry.error === 'SELECTION_REASON_REQUIRED'), JSON.stringify(logs));
      assert.ok(Array.isArray(run.collapsibleDetails?.rejectedPlanChanges) && run.collapsibleDetails.rejectedPlanChanges.length === 1, JSON.stringify(run.collapsibleDetails));
      assert.equal(run.collapsibleDetails.rejectedPlanChanges[0].error, 'SELECTION_REASON_REQUIRED');
      pm.closeMemberStores();
      const store = openAutonomyEventStore({
        dataDir: autonomyDir, spaceId, authorize: () => true, supportedVersions: [1, 2],
        groupSettings: { spaceId, autonomyEventsV2: true },
      });
      try {
        const auditEv = store.read().events.find(e => e.action === 'effect.resolved' && e.host.outcome === 'SELECTION_REASON_REQUIRED');
        assert.ok(auditEv, 'v2 审计日志必须记录轮内修订驳回事件');
      } finally {
        store.close();
      }
    });
  });
  await test('R10-F P3-3 次轮与轮内偏离无理由均被拒 DEVIATION_REASON_REQUIRED', async () => {
    let geminiCalls = 0;
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'gemini'].includes(id),
      planning: prompt => prompt.includes('当前准备进入第 2/')
        ? draftOutput([patchTask('T2', { providerId: 'gemini', model: 'gemini-3.8-flash', capability: 'text',
          writeScope: [], deviationReason: undefined })]).roundPlan
        : draftOutput([patchTask('T1')]),
      getProvider: id => id === 'gemini' ? { projectChat: async () => { geminiCalls++; return textResult('不应调用'); } } : null,
    }, async ({ pm }) => {
      const run = await runProjectDraft(pm, { maxRounds: 2 });
      assert.equal(run.status, 'failed');
      assert.match(run.summary, /DEVIATION_REASON_REQUIRED/);
      assert.equal(geminiCalls, 0);
    });

    const executed = [];
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'gemini'].includes(id),
      planning: prompt => prompt.includes('任务 Failed 失败')
        ? { baseRevision: 1, reason: '改派偏离无理由', tasks: [patchTask('New', {
          providerId: 'gemini', model: 'gemini-3.8-flash', capability: 'text', writeScope: [], deviationReason: undefined,
        })] }
        : draftOutput([patchTask('Failed'), patchTask('Original')]),
      work: request => {
        executed.push(request.id);
        return request.id === 'Failed' ? { ok: false, error: 'CLI_FAILED' } : { ok: true };
      },
      getProvider: id => id === 'gemini' ? { projectChat: async () => { geminiCalls++; return textResult('不应调用'); } } : null,
    }, async ({ pm }) => {
      const run = await runProjectDraft(pm, { maxRounds: 1 });
      assert.deepEqual(executed, ['Failed', 'Original']);
      assert.equal(run.collapsibleDetails.rejectedPlanChanges?.[0]?.error, 'DEVIATION_REASON_REQUIRED');
      assert.equal(geminiCalls, 0);
    });
  });
  await test('R10-F P3-3 轮内改派卡外免费模型出差额卡且零调用', async () => {
    let geminiCalls = 0;
    await withProjectFixture({
      isReady: id => ['openai', 'zhipu', 'gemini'].includes(id),
      planning: prompt => prompt.includes('任务 Failed 失败')
        ? { baseRevision: 1, reason: '改派卡外免费文字模型', tasks: [patchTask('New', {
          providerId: 'gemini', model: 'gemini-3.8-flash', capability: 'text', writeScope: [],
          selectionReason: '免费分析辅助', deviationReason: '偏离首位使用免费文字模型',
        })] }
        : draftOutput([patchTask('Failed'), patchTask('Original')]),
      work: request => request.id === 'Failed' ? { ok: false, error: 'CLI_FAILED' } : { ok: true },
      getProvider: id => id === 'gemini' ? { projectChat: async () => { geminiCalls++; return textResult('不应调用'); } } : null,
    }, async ({ pm, pauses }) => {
      await runProjectDraft(pm, { maxRounds: 1 });
      assert.equal(geminiCalls, 0);
      assert.equal(pauses[0]?.type, 'plan_delta');
      assert.equal(pauses[0]?.terminal, true);
      assert.equal(pauses[0]?.planDelta?.selections?.[0]?.providerId, 'gemini');
    });
  });
}

module.exports = { runR10SelectTests };
if (require.main === module) {
  (async () => {
    let passed = 0, failed = 0;
    await runR10SelectTests(async (name, fn) => {
      try { await fn(); passed++; console.log('PASS', name); }
      catch (error) { failed++; console.error('FAIL', name, error.message); }
    });
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  })();
}
