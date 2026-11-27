'use strict';

if (require.main === module) require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openAutonomyEventStore, freezeAutonomyCard } = require('../project/autonomy-events');
const { readMemberViews } = require('../project/member-views');
const { createQuotaService } = require('../providers/quota');
const { createWorkerRegistry } = require('../workers');
const { createGroupChat } = require('../group-chat');
const { createProjectManager } = require('../project/run');

const SPACE_ID = 'spc-r10c';
const STAMP = '2026-11-28T00:15:00.000Z';
const TEST_FP = 'b'.repeat(64);
const REF_HASH = 'a'.repeat(64);

function budgetApi() {
  return require('../project/leader-budget');
}

function makeTempDir(prefix = 'r10-budget-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeCard({
  cardId = 'card-r10c-1',
  maxCalls = 4,
  maxSpend = [{ unit: 'cny_fen', amount: 100 }],
  acceptanceReserve = { calls: 2, spend: [] },
  draftingUsed = { calls: 0, spend: [] },
  paidGrants = [],
  selections = null,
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
    spaceId: SPACE_ID,
    bindingEpoch: 1,
    modeRevision: 1,
    goal: '预算测试目标',
    acceptanceIds: ['A1'],
    testFingerprint: TEST_FP,
    risks: ['测试风险'],
    deadline: '2026-11-28T02:00:00.000Z',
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

async function runR10BudgetTests(test) {
  await test('R10-C 次数先尽、必需验收保留额只计一次及本地测试计零调用', async () => {
    const root = makeTempDir();
    try {
      const { openBudgetLedger } = budgetApi();
      const card = makeCard({
        maxCalls: 4,
        maxSpend: [{ unit: 'cny_fen', amount: 0 }],
        acceptanceReserve: { calls: 2, spend: [] },
      });
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-calls', card });

      // 本地测试单列耗时、模型调用计 0
      const lt = ledger.recordLocalTest({ testId: 'npm-test-1', durationMs: 120, passed: true });
      assert.equal(lt.ok, true);
      assert.equal(ledger.getSnapshot().localTests.length, 1);
      assert.equal(ledger.getSnapshot().callsUsed, 0);

      // 2 次普通调用成功（保留 2 次必需验收名额）
      const r1 = await ledger.reserve({
        reservationId: 'res-1', purpose: 'draft_or_work', provider: 'openai', model: 'codex-cli',
        family: 'openai', strength: 'default', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: false,
      });
      assert.equal(r1.ok, true);
      await ledger.markIntended('res-1', { effectId: 'eff-1' });
      await ledger.settle('res-1', { callId: 'call-1', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      const r2 = await ledger.reserve({
        reservationId: 'res-2', purpose: 'work', provider: 'openai', model: 'codex-cli',
        family: 'openai', strength: 'default', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: false,
      });
      assert.equal(r2.ok, true);
      await ledger.markIntended('res-2', { effectId: 'eff-2' });
      await ledger.settle('res-2', { callId: 'call-2', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      // 第 3 次普通调用必须被拦（保护必需验收保留额）
      const r3 = await ledger.reserve({
        reservationId: 'res-3', purpose: 'work', provider: 'openai', model: 'codex-cli',
        family: 'openai', strength: 'default', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: false,
      });
      assert.equal(r3.ok, false);
      assert.equal(r3.error, 'CALL_BUDGET_EXCEEDED');

      // 进入必需验收复核：动用已保留的 2 次名额，只计一次
      const a1 = await ledger.reserve({
        reservationId: 'acc-1', purpose: 'review', provider: 'kimi', model: 'kimi-k3.1-pro',
        family: 'kimi', strength: 'low', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: true,
      });
      assert.equal(a1.ok, true);
      await ledger.markIntended('acc-1', { effectId: 'eff-a1' });
      await ledger.settle('acc-1', { callId: 'call-a1', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      const a2 = await ledger.reserve({
        reservationId: 'acc-2', purpose: 'review', provider: 'kimi', model: 'kimi-k3.1-pro',
        family: 'kimi', strength: 'low', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: true,
      });
      assert.equal(a2.ok, true);
      await ledger.markIntended('acc-2', { effectId: 'eff-a2' });
      await ledger.settle('acc-2', { callId: 'call-a2', outcome: 'ok', amount: 0, unit: 'cny_fen', quality: 'reported' });

      const a3 = await ledger.reserve({
        reservationId: 'acc-3', purpose: 'review', provider: 'kimi', model: 'kimi-k3.1-pro',
        family: 'kimi', strength: 'low', unit: 'cny_fen', upperBoundAmount: 0, paid: false, isAcceptance: true,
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
      const ledger = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-spend', card });

      // 预留 60 分 cny_fen，实报 30 分 → 释放 30 分，剩余可用 100 - 30 - 20(保留) = 50 分
      const r1 = await ledger.reserve({
        reservationId: 'spend-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 60, paid: true, isAcceptance: false,
      });
      assert.equal(r1.ok, true);
      await ledger.markIntended('spend-1', { effectId: 'eff-s1' });
      const s1 = await ledger.settle('spend-1', {
        callId: 'call-s1', outcome: 'ok', amount: 30, unit: 'cny_fen', quality: 'reported',
      });
      assert.equal(s1.ok, true);
      assert.equal(s1.released, 30);

      // 55 > 50 → 金额先尽拦截
      const rTooMuch = await ledger.reserve({
        reservationId: 'spend-too-much', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 55, paid: true, isAcceptance: false,
      });
      assert.equal(rTooMuch.ok, false);
      assert.equal(rTooMuch.error, 'SPEND_BUDGET_EXCEEDED');

      // 未声明单位 usd_cent 被拒（跨单位不互相折算）
      const rUndeclared = await ledger.reserve({
        reservationId: 'spend-usd', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'usd_cent', upperBoundAmount: 5, paid: true, isAcceptance: false,
      });
      assert.equal(rUndeclared.ok, false);
      assert.equal(rUndeclared.error, 'UNDECLARED_SPEND_UNIT');

      // credits 51 超出 credits 50 上限
      const rCredFail = await ledger.reserve({
        reservationId: 'cred-over', purpose: 'review', provider: 'codebuddy', model: 'hy4std',
        family: 'tencent', strength: 'default', unit: 'credits', upperBoundAmount: 51, paid: true, isAcceptance: false,
      });
      assert.equal(rCredFail.ok, false);
      assert.equal(rCredFail.error, 'SPEND_BUDGET_EXCEEDED');

      // credits 40 成功，且不占用 cny_fen 额度
      const rCredOk = await ledger.reserve({
        reservationId: 'cred-ok', purpose: 'review', provider: 'codebuddy', model: 'hy4std',
        family: 'tencent', strength: 'default', unit: 'credits', upperBoundAmount: 40, paid: true, isAcceptance: false,
      });
      assert.equal(rCredOk.ok, true);

      // cny_fen 预留 50 依然可用（credits 独立核算）
      const rCnyExact = await ledger.reserve({
        reservationId: 'cny-exact', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 50, paid: true, isAcceptance: false,
      });
      assert.equal(rCnyExact.ok, true);

      // 无法约束内部成本且无渠道侧硬限额的付费模型必须拦截
      const customPricing = {
        'custom:unbounded-pro': {
          billingMode: 'per_token', paid: true, unit: 'cny_fen',
          inputPer1M: 100, outputPer1M: 400, enforceableCap: false,
        },
      };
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
          family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 40, paid: true,
        }),
        winB.reserve({
          reservationId: 'winB-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
          family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 40, paid: true,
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
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 30, paid: true,
      };
      const [first, second] = await Promise.all([idemA.reserve(req), idemB.reserve({ ...req })]);
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      assert.equal([first.repeated, second.repeated].filter(Boolean).length, 1);
      assert.equal(idemA.getSnapshot().callsInFlight, 1);

      const conflict = await idemB.reserve({ ...req, upperBoundAmount: 35 });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.error, 'RESERVATION_CONFLICT');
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
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 70, paid: true,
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
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 40, paid: true,
      });
      assert.equal(r40.ok, false);
      assert.equal(r40.error, 'SPEND_BUDGET_EXCEEDED');

      // 2) 未发送的预留可 abortUnsent 释放；已 markIntended 的不允许释放且失败/超时仍计 1 次
      await ledger.reserve({
        reservationId: 'unsent-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 20, paid: true,
      });
      const abortOk = await ledger.abortUnsent('unsent-1', { reason: 'pre_send_abort' });
      assert.equal(abortOk.ok, true);
      assert.equal(ledger.getSnapshot().callsUsed, 1);

      await ledger.reserve({
        reservationId: 'timeout-1', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 15, paid: true,
      });
      await ledger.markIntended('timeout-1', { effectId: 'eff-t1' });
      const abortAmb = await ledger.abortUnsent('timeout-1', { reason: 'too_late' });
      assert.equal(abortAmb.ok, false);
      assert.equal(abortAmb.error, 'SEND_STATE_AMBIGUOUS');

      // 模拟重启：未决 intended 标记 doNotResend=true，继续占用次数与金额
      const reopened = openBudgetLedger({ dataDir: root, spaceId: SPACE_ID, runId: 'run-unknown', card });
      const rec = reopened.reconcileOnRestart();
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
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 30, paid: true,
      });
      await ledger.markIntended('v2-r1', { effectId: 'eff-v2-1' });
      await ledger.settle('v2-r1', {
        callId: 'call-v2-1', outcome: 'ok', amount: 18, unit: 'cny_fen', quality: 'reported',
      });

      await ledger.reserve({
        reservationId: 'v2-r2', purpose: 'review', provider: 'deepseek', model: 'deepseek-v4-pro',
        family: 'deepseek', strength: 'high', unit: 'cny_fen', upperBoundAmount: 20, paid: true,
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

      // 1) 开关开启、无付费起草授权 → 直接拦截、deepseek 调用 0 次
      const pmV2 = makePm(true);
      assert.equal(pmV2.isAutonomyV2Enabled(), true);
      const blocked = await pmV2.proposeProject({ text: '做个小功能' });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error, 'PAID_DRAFTING_UNAUTHORIZED');
      assert.equal(deepseekCalls, 0);

      // 2) 开关开启、带已批准付费起草授权 → 放行 1 次并记录 draftingUsed 结转
      const authorized = await pmV2.proposeProject({
        text: '做个小功能',
        draftingAuth: {
          paidGrants: [{
            provider: 'deepseek', model: 'deepseek-v4-pro', family: 'deepseek',
            strength: 'high', purpose: 'drafting', unit: 'cny_fen', maxSpend: 20,
          }],
        },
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
