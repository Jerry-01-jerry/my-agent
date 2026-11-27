'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openMemberEventStore } = require('../project/member-events');
const { buildViews, readMemberViews } = require('../project/member-views');

const spaceId = 'spc-r10b';
const groupSettings = { spaceId, autonomyEventsV2: true };
const project = { spaceId, bindingEpoch: 3, runId: null, round: null, taskId: null, attempt: null };
const run = { ...project, runId: 'run-1' };
const round = { ...run, round: 1 };
const draft = { ...project, taskId: 'draft-1' };
const owner = { id: 'owner-1', role: 'owner' };
const leader = { id: 'leader-1', role: 'leader' };
const stamp = '2026-11-27T14:00:00.000Z';
const ref = (kind, digit = 'a') => ({ kind, sha256: digit.repeat(64) });
const model = { provider: 'provider-a', model: 'model-a', family: 'family-a' };
const proposal = { basePlanRevision: 1, deltaRef: ref('plan-delta'), reason: '拆分导出任务', requiresApproval: false };

function api() {
  return require('../project/autonomy-events');
}

function request(action, scope, result, requestId = 'request-1', causationId = null) {
  return { schemaVersion: 2, requestId, scope, to: null, action, causationId, result };
}

function append(store, input, who = leader) {
  return store.append(JSON.stringify(input), who);
}

function internal(store, action, scope, host, causationId = null) {
  return store.appendInternal({ action, scope, host, causationId });
}

async function fixture(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r10-contract-'));
  const options = {
    dataDir, spaceId, groupSettings, supportedVersions: [1, 2], now: () => Date.parse(stamp),
    authorize: ({ who, scope }) => scope.bindingEpoch === 3 && ['leader-1', 'owner-1', 'host'].includes(who.id),
    secrets: ['synthetic-credential-for-test'],
  };
  let v1;
  let v2;
  const openV1 = () => {
    v1?.close();
    return (v1 = openMemberEventStore(options));
  };
  const openV2 = (overrides) => {
    v2?.close();
    return (v2 = api().openAutonomyEventStore({ ...options, ...overrides }));
  };
  try {
    return await fn({ dataDir, options, openV1, openV2 });
  } finally {
    v2?.close();
    v1?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function card() {
  const candidate = { memberId: 'member-a', ...model, strength: 'high', quotaSource: 'subscription', paid: false };
  return {
    cardId: 'card-1', cardVersion: 2, planRevision: 1, priorApprovalRef: null, source: 'leader',
    spaceId, bindingEpoch: 3, modeRevision: 1, goal: '导出月账单', acceptanceIds: ['csv'],
    testFingerprint: ref('test-command').sha256, risks: ['覆盖已有结果'], deadline: '2026-11-27T15:00:00.000Z',
    roundLeader: { ...model, settingsRevision: 2, round: 1 },
    scopePolicy: { paths: ['reports/'], acceptanceIds: ['csv'], capabilities: ['write'], quality: 'balanced' },
    selections: [{
      role: 'writer', selected: candidate, alternatives: [{ ...candidate, memberId: 'member-b', model: 'model-b' }],
      selectionReason: '额度充足', deviationReason: null,
    }],
    referenceSnapshotRef: ref('reference-snapshot'),
    budget: {
      estimatedCalls: 3, estimatedSpend: [{ unit: 'credits', amount: null }], maxCalls: 6,
      maxSpend: [{ unit: 'credits', amount: 0 }], acceptanceReserve: { calls: 2, spend: [] },
      estimateRevision: 1, draftingUsed: { calls: 1, spend: [{ unit: 'credits', amount: 0 }] },
    },
    paidGrants: [],
    collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 1 },
    alternatives: null, assumptions: ['用 CSV'], decompositionReason: '验收样例可共用', clarificationRef: null,
  };
}

async function runR10ContractTests(test) {
  await test('R10-B v1 历史、逐字日志、回执和投影保持原样，未知动作仍拒', () => fixture(({ openV1, options }) => {
    let store = openV1();
    const input = { ...request('mode.changed', project, { mode: 'group', expectedModeRevision: 1 }), schemaVersion: 1 };
    const receipt = store.append(JSON.stringify(input), owner, () => ({ modeRevision: 2, logRef: { sourceId: 'test', record: 1 } }));
    const log = path.join(options.dataDir, 'spaces', spaceId, 'events.jsonl');
    const bytes = fs.readFileSync(log);
    assert.throws(() => store.append(JSON.stringify({ ...input, action: 'plan.amendmentProposed' }), leader),
      { code: 'UPGRADE_REQUIRED' });
    store = openV1();
    const retried = store.append(JSON.stringify(input), owner, () => assert.fail('不应重做 v1 转换'));
    assert.deepEqual(retried, { ...receipt, repeated: true });
    assert.deepEqual(readMemberViews({ ...options, readV1: store.read }), buildViews([receipt.event]));
    assert.deepEqual(fs.readFileSync(log), bytes);
    assert.equal(fs.existsSync(path.join(path.dirname(log), 'autonomy-events')), false);
  }));

  await test('R10-B 默认关、逐群协商、既有运行选定格式及跨版本混写拒绝', () => fixture(({ options, openV1, openV2 }) => {
    const { selectRunEventVersion } = api();
    assert.equal(selectRunEventVersion({ scope: run }), 1);
    assert.equal(selectRunEventVersion({ scope: run, groupSettings, supportedVersions: [1, 2] }), 2);
    assert.equal(selectRunEventVersion({ scope: { ...run, spaceId: 'spc-other' }, groupSettings, supportedVersions: [1, 2] }), 1);
    assert.equal(selectRunEventVersion({ scope: run, groupSettings, supportedVersions: [1] }), 1);
    assert.throws(() => append(openV2({ groupSettings: undefined }), request('plan.amendmentProposed', round, proposal)),
      { code: 'AUTONOMY_DISABLED' });
    assert.equal(fs.existsSync(path.join(options.dataDir, 'spaces', spaceId, 'autonomy-events')), false);
    const v1 = openV1();
    const old = v1.appendInternal({ scope: run, to: null, action: 'run.started', causationId: null,
      host: { approvalRef: ref('approval'), limits: {}, deadline: stamp } }).event;
    assert.equal(selectRunEventVersion({ ...options, scope: run, v1Events: [old] }), 1);
    assert.throws(() => append(openV2(), request('plan.amendmentProposed', round, proposal)), { code: 'RUN_FORMAT_CONFLICT' });
    const otherRound = { ...round, runId: 'run-2' };
    const v2 = openV2();
    const newer = append(v2, request('plan.amendmentProposed', otherRound, proposal)).event;
    assert.equal(selectRunEventVersion({ scope: otherRound, supportedVersions: [1, 2], v2Events: [newer] }), 2);
    assert.throws(() => selectRunEventVersion({ scope: otherRound, v2Events: [newer] }), { code: 'UPGRADE_REQUIRED' });
    assert.throws(() => selectRunEventVersion({ ...options, scope: run, v1Events: [old], v2Events: [newer, { ...newer, scope: round }] }),
      { code: 'RUN_FORMAT_CONFLICT' });
    assert.throws(() => readMemberViews({ ...options, supportedVersions: [1], readV1: v1.read }), { code: 'UPGRADE_REQUIRED' });
  }));

  await test('R10-B v2 封闭动作、认证身份、精确作用域及未知字段逐层拒绝', () => fixture(({ openV2 }) => {
    const store = openV2();
    const input = request('plan.amendmentProposed', round, proposal);
    const invalid = [
      [{ ...input, action: 'constructor' }, leader, 'UPGRADE_REQUIRED'],
      [{ ...input, schemaVersion: 1 }, leader, 'UPGRADE_REQUIRED'],
      [input, owner, 'INVALID_ROLE'],
      [input, { ...leader, id: 'impostor' }, 'OUT_OF_SCOPE'],
      [{ ...input, scope: run }, leader, 'OUT_OF_SCOPE'],
      [{ ...input, scope: { ...round, taskId: 'surplus' } }, leader, 'OUT_OF_SCOPE'],
      [{ ...input, scope: { ...round, spaceId: 'spc-other' } }, leader, 'OUT_OF_SCOPE'],
      [{ ...input, scope: { ...round, bindingEpoch: 4 } }, leader, 'OUT_OF_SCOPE'],
      [{ ...input, host: {} }, leader, 'INVALID_EVENT'],
      [{ ...input, result: { ...proposal, free: true } }, leader, 'INVALID_EVENT'],
      [{ ...input, result: { ...proposal, deltaRef: { ...proposal.deltaRef, path: 'x' } } }, leader, 'INVALID_EVENT'],
      [{ ...input, result: { ...proposal, reason: 'synthetic-credential-for-test' } }, leader, 'SENSITIVE_INPUT'],
    ];
    for (const [value, identity, code] of invalid) {
      assert.throws(() => append(store, value, identity), { code });
    }
    assert.throws(() => internal(store, input.action, round, {}), { code: 'INVALID_ROLE' });
    assert.deepEqual(store.read().events, []);
  }));

  await test('R10-B v2 不可变卡、嵌套字段、预算未知和零、确认回执绑定原卡', () => fixture(({ openV2 }) => {
    const { freezeAutonomyCard } = api();
    const original = card();
    const frozen = freezeAutonomyCard(original);
    assert.equal(frozen.card.budget.estimatedSpend[0].amount, null);
    assert.equal(frozen.card.budget.maxSpend[0].amount, 0);
    assert.deepEqual(freezeAutonomyCard(Object.fromEntries(Object.entries(original).reverse())), frozen);
    original.budget.maxSpend[0].amount = 1;
    assert.equal(frozen.card.budget.maxSpend[0].amount, 0);
    assert.throws(() => { frozen.card.budget.maxCalls = 999; }, TypeError);
    for (const invalid of [
      { ...card(), extra: true },
      { ...card(), scopePolicy: { ...card().scopePolicy, paths: ['../private'] } },
      { ...card(), roundLeader: { ...card().roundLeader, hostToken: 'unexpected' } },
      { ...card(), budget: { ...card().budget, maxCalls: Number.MAX_SAFE_INTEGER + 1 } },
      { ...card(), budget: { ...card().budget, maxSpend: [{ unit: 'credits', amount: null }] } },
      { ...card(), paidGrants: [{ ...model, strength: 'high', purpose: 'review', unit: 'credits', maxSpend: -1 }] },
    ]) assert.throws(() => freezeAutonomyCard(invalid), { code: 'INVALID_CARD' });
    const store = openV2();
    assert.throws(() => internal(store, 'approval.requested', { ...draft, bindingEpoch: 2 }, { card: frozen.card }),
      { code: 'OUT_OF_SCOPE' });
    const requested = internal(store, 'approval.requested', draft, { card: frozen.card }).event;
    const input = request('approval.decided', draft, { cardId: 'card-1', cardVersion: 2, decision: 'approve' },
      'approve-1', requested.host.eventId);
    assert.throws(() => append(store, { ...input, result: { ...input.result, price: 0 } }, owner), { code: 'INVALID_EVENT' });
    assert.deepEqual(append(store, input, owner).event.host.cardRef, frozen.cardRef);
    assert.throws(() => append(store, { ...input, requestId: 'other-window' }, owner), { code: 'STATE_CONFLICT' });
  }));

  await test('R10-B 轮首绑定、补充批准、修订版本及草稿授权只供一个运行领用', () => fixture(({ openV2 }) => {
    const store = openV2();
    const scheduleInput = request('leader.bindingScheduled', project,
      { model, expectedSettingsRevision: 1, effectiveRound: 1 });
    const scheduled = append(store, scheduleInput, owner).event;
    const leaderSnapshot = { roundLeader: { ...model, settingsRevision: 2, round: 1 } };
    assert.throws(() => internal(store, 'leader.bindingActivated', { ...round, round: 2 },
      leaderSnapshot, scheduled.host.eventId), { code: 'STATE_CONFLICT' });
    internal(store, 'leader.bindingActivated', round, leaderSnapshot, scheduled.host.eventId);
    assert.throws(() => internal(store, 'leader.bindingActivated', round, leaderSnapshot, scheduled.host.eventId),
      { code: 'STATE_CONFLICT' });

    function approve(scope, input) {
      const requested = internal(store, 'approval.requested', scope, { card: input }).event;
      const decision = request('approval.decided', scope,
        { cardId: input.cardId, cardVersion: 2, decision: 'approve' }, input.cardId, requested.host.eventId);
      return append(store, decision, owner).event.host.approvalRef;
    }
    const original = approve(draft, card());
    internal(store, 'run.started', run, { approvalRef: original, deadline: card().deadline });
    assert.throws(() => internal(store, 'run.started', { ...run, runId: 'another-run' },
      { approvalRef: original, deadline: card().deadline }), { code: 'INVALID_CAUSATION' });
    const proposed = append(store, request('plan.amendmentProposed', round, { ...proposal, requiresApproval: true })).event;
    const applied = { planRevision: 2, approvalRef: original, remainingBudgetRef: ref('remaining-budget') };
    assert.throws(() => internal(store, 'plan.amendmentApplied', round, applied, proposed.host.eventId),
      { code: 'STATE_CONFLICT' });
    const supplement = approve(run, { ...card(), cardId: 'card-2', planRevision: 2, priorApprovalRef: original });
    internal(store, 'plan.amendmentApplied', round, { ...applied, approvalRef: supplement }, proposed.host.eventId);
    const nextRound = { ...round, round: 2 };
    const stale = append(store, request('plan.amendmentProposed', nextRound, proposal)).event;
    assert.throws(() => internal(store, 'plan.amendmentApplied', nextRound, applied, stale.host.eventId),
      { code: 'STATE_CONFLICT' });
    const within = append(store, request('plan.amendmentProposed', nextRound, { ...proposal, basePlanRevision: 2 },
      'next-amendment')).event;
    internal(store, 'plan.amendmentApplied', nextRound, { ...applied, planRevision: 3, approvalRef: supplement }, within.host.eventId);
    assert.equal(openV2().read().events.at(-1).host.planRevision, 3);
  }));

  await test('R10-B 同一需求只澄清一次，讨论按议题结算，候选只允许选同基线的唯一冻结树', () => fixture(({ openV2 }) => {
    let store = openV2();
    const question = { requirementId: 'need-1', questionRef: ref('question'), optionsRef: ref('options'),
      questionVersion: 1, optionIds: ['hide', 'delete'] };
    const asked = append(store, { ...request('clarification.requested', draft, question), to: owner.id }).event;
    store = openV2();
    assert.throws(() => append(store, request('clarification.requested', { ...draft, taskId: 'draft-2' }, question)),
      { code: 'STATE_CONFLICT' });
    const answer = request('clarification.answered', draft, { questionVersion: 1, optionId: 'hide' }, 'answer', asked.host.eventId);
    assert.throws(() => append(store, { ...answer, result: { ...answer.result, optionId: 'other' } }, owner),
      { code: 'INVALID_CAUSATION' });
    assert.throws(() => append(store, { ...answer, scope: { ...draft, taskId: 'draft-2' } }, owner), { code: 'INVALID_CAUSATION' });
    append(store, answer, owner);

    const discussion = append(store, request('discussion.requested', round, {
      topic: '校对验收范围', participantIds: ['member-a'], maxCalls: 1, planRevision: 1,
    })).event;
    const discussionEnd = { repliesRef: ref('replies'), settlementRef: ref('settlement') };
    assert.throws(() => internal(store, 'discussion.concluded', round, discussionEnd, asked.host.eventId),
      { code: 'INVALID_CAUSATION' });
    internal(store, 'discussion.concluded', round, discussionEnd, discussion.host.eventId);

    const candidate = { ...round, candidateId: 'candidate-a' };
    const frozen = { baselineRef: ref('baseline'), treeRef: ref('tree'), candidateVersion: 1 };
    const first = internal(store, 'alternative.frozen', candidate, frozen).event;
    const other = { ...candidate, candidateId: 'candidate-b' };
    assert.throws(() => internal(store, 'alternative.frozen', other, { ...frozen, baselineRef: ref('baseline', 'b') }),
      { code: 'STATE_CONFLICT' });
    const second = internal(store, 'alternative.frozen', other, { ...frozen, treeRef: ref('tree', 'b') }).event;
    const pick = request('alternative.selected', round, { candidateId: candidate.candidateId, candidateVersion: 1 },
      'pick-1', first.host.eventId);
    assert.throws(() => append(store, { ...pick, result: { ...pick.result, treeRef: ref('tree', 'b') } }, owner),
      { code: 'INVALID_EVENT' });
    const chosen = append(store, pick, owner);
    assert.deepEqual(chosen.event.host.treeRef, frozen.treeRef);
    assert.deepEqual(openV2().read().events.at(-1).who, owner);
    assert.throws(() => append(openV2(), request('alternative.selected', round,
      { candidateId: other.candidateId, candidateVersion: 1 }, 'pick-2', second.host.eventId), owner), { code: 'STATE_CONFLICT' });
  }));

  await test('R10-B 原子日志忽略崩溃暂存，未知版本和中段损坏使读写停在原记录', () => fixture(({ options, openV2 }) => {
    const store = openV2();
    append(store, request('plan.amendmentProposed', round, proposal));
    store.close();
    const directory = path.join(options.dataDir, 'spaces', spaceId, 'autonomy-events');
    const entry = path.join(directory, '0000000000000001.json');
    const bytes = fs.readFileSync(entry, 'utf8');
    fs.writeFileSync(path.join(directory, '.pending-01234567-0123-0123-0123-0123456789ab'), '{', { mode: 0o600 });
    assert.equal(api().readAutonomyEvents(options).events.length, 1);
    const changed = { ...JSON.parse(bytes), schemaVersion: 3 };
    fs.writeFileSync(entry, JSON.stringify(changed));
    assert.throws(() => openV2(), { code: 'UPGRADE_REQUIRED' });
    assert.throws(() => api().readAutonomyEvents(options), { code: 'UPGRADE_REQUIRED' });
    assert.deepEqual(JSON.parse(fs.readFileSync(entry, 'utf8')), changed);
    fs.writeFileSync(entry, '{');
    assert.throws(() => openV2(), { code: 'LOG_CORRUPT' });
    assert.equal(fs.readFileSync(entry, 'utf8'), '{');
  }));

  await test('R10-B 双窗同键同文原回执、异文拒、真实新进程重启及双视图零外调', async () => {
    await fixture(async ({ options, openV2, openV1 }) => {
      const store = openV2();
      const v1 = openV1();
      const input = request('plan.amendmentProposed', round, proposal);
      const same = { ...input, result: Object.fromEntries(Object.entries(proposal).reverse()) };
      const later = { ...input, result: { ...proposal, reason: '改交给另一成员' } };
      const windowSubmit = (value) => Promise.resolve().then(() => append(store, value));
      const [first, retry] = await Promise.all([windowSubmit(input), windowSubmit(same)]);
      assert.deepEqual(retry, { ...first, repeated: true });
      assert.throws(() => append(store, later), { code: 'REQUEST_CONFLICT' });
      const otherRound = { ...round, round: 2 };
      const second = append(store, { ...input, scope: otherRound });
      assert.equal(second.repeated, false);
      internal(store, 'bubble.rendered', otherRound, {
        bubbleId: 'bubble-2', factEventId: second.eventId, threadId: 'discussion', speakerId: leader.id,
        recipientId: null, text: '冻结文案', style: 'chat',
      }, second.eventId);
      store.close();
      const child = spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        let external = 0;
        const forbidden = () => { external++; throw new Error('unexpected external call'); };
        global.fetch = forbidden;
        for (const protocol of ['node:http', 'node:https', 'node:net', 'node:tls']) {
          const adapter = require(protocol);
          for (const name of ['request', 'get', 'connect', 'createConnection']) {
            if (adapter[name]) adapter[name] = forbidden;
          }
        }
        for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
          require('node:child_process')[name] = forbidden;
        }
        const { openAutonomyEventStore } = require('./project/autonomy-events');
        const { readMemberViews } = require('./project/member-views');
        const { options, input, who, first } = JSON.parse(process.argv[1]);
        const store = openAutonomyEventStore({ ...options, groupSettings: undefined, authorize: () => true,
          now: () => assert.fail('replay or retry read the clock') });
        assert.deepEqual(store.append(JSON.stringify(input), who), { ...first, repeated: true });
        const views = readMemberViews({ ...options, readV1: () => ({ events: [], issue: null }) });
        assert.equal(views.autonomy.lastSeq, 3);
        assert.equal(views.autonomy.task.lastSeq, 2);
        assert.equal(views.autonomy.chat.bubbles[0].text, '冻结文案');
        assert.deepEqual(views.autonomy.events[0], first.event);
        assert.deepEqual(views, readMemberViews({ ...options, readV1: () => ({ events: [], issue: null }) }));
        assert.equal(external, 0);
        store.close();
      `, JSON.stringify({ options, input: same, who: leader, first })], {
        cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000,
      });
      assert.equal(child.status, 0, child.stderr || String(child.error));
      assert.equal(readMemberViews({ ...options, readV1: v1.read }, { throughAutonomySeq: 1 }).autonomy.events.length, 1);
    });
  });
}

module.exports = { runR10ContractTests };

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runR10ContractTests(async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('ok  ' + name);
    } catch (error) {
      failed++;
      console.error('FAIL  ' + name, error);
    }
  }).then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  });
}
