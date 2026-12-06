'use strict';
// X7 成品扫除·后端余项专项回归测试（零付费真调用，全部用桩）：
// ① project/leader-budget.js 补 MiniMax（M4 500/2000 分，M3.1-Flash 100/400 分），自定义服务 minimax 当工程师确认卡可算出上界；
// ② 确认卡调用上限：写手工具轮不单独占确认卡 maxCalls（30 轮工具不被卡次数挡住），花超 ¥（maxSpend）仍硬停；
// ③ 负责人出计划用 MCP（复用内置写手按需折叠 search_tools + stdio 真子进程离线桩验证）；
// ④ test/x5-restart-images.js（纯 Node）与 test/x6-cleanup.js 已挂进 test/unit.js。
if (require.main === module) require('./_isolate-env.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  DEFAULT_PRICING_TABLE,
  lookupPricing,
  estimateCallCostBound,
  computeActualSpend,
  buildLeaderReferenceTable,
  freezeAutonomyCard,
  openBudgetLedger,
} = require('../project/leader-budget');
const {
  createWorkerRegistry,
  registerCustomApiWriter,
  unregisterCustomApiWriter,
  listMemberModelDescriptors,
} = require('../workers');
const { createProjectManager } = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { computeTestConfigFingerprint, parseTestCommand } = require('../project/test-runner');
const { createFolderRegistry } = require('../project/files');
const { createFeatureMembers } = require('../project/feature-members');
const { executeFeaturePlan } = require('../project/feature-run');
const { planFeatureLines } = require('../project/feature-lines');
const { model: AP_MODELS, stub: apStub } = require('./ap');

function toolCall(id, name, args) {
  return { id: String(id), type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function runX7Tests(test) {
  console.log('\n— X7：成品扫除·后端余项（MiniMax 定价 / 确认卡调用上限 / 负责人 MCP / 挂入 unit.js）—');

  await test('X7 ①a DEFAULT_PRICING_TABLE 补齐 MiniMax-M4（500/2000）与 MiniMax-M3.1-Flash（100/400）并支持模型大小写查找', () => {
    const m4 = lookupPricing('minimax', 'MiniMax-M4');
    assert.equal(m4.billingMode, 'per_token');
    assert.equal(m4.paid, true);
    assert.equal(m4.unit, 'cny_fen');
    assert.equal(m4.inputPer1M, 500);
    assert.equal(m4.outputPer1M, 2000);
    assert.equal(m4.cacheHitPer1M, 30);
    assert.equal(m4.enforceableCap, true);

    const flash = lookupPricing('minimax', 'MiniMax-M3.1-Flash');
    assert.equal(flash.unit, 'cny_fen');
    assert.equal(flash.inputPer1M, 100);
    assert.equal(flash.outputPer1M, 400);
    assert.equal(flash.cacheHitPer1M, 10);
    assert.equal(flash.enforceableCap, true);

    assert.equal(lookupPricing('minimax', 'minimax-m4'), DEFAULT_PRICING_TABLE['minimax:MiniMax-M4']);
    assert.equal(lookupPricing('minimax', 'minimax-m3.1-flash'), DEFAULT_PRICING_TABLE['minimax:MiniMax-M3.1-Flash']);

    const boundM4 = estimateCallCostBound({ provider: 'minimax', model: 'MiniMax-M4', maxInputTokens: 10000, maxOutputTokens: 4000 });
    assert.equal(boundM4.ok, true);
    assert.equal(boundM4.enforceable, true);
    assert.equal(boundM4.unit, 'cny_fen');
    // 10k * 500 / 1M = 5 分, 4k * 2000 / 1M = 8 分 -> 13 分
    assert.equal(boundM4.upperBoundAmount, 13);

    const actual = computeActualSpend({ provider: 'minimax', model: 'MiniMax-M4', inputTokens: 1000000, outputTokens: 1000000 });
    assert.equal(actual.unit, 'cny_fen');
    assert.equal(actual.amount, 2500); // ¥25.00 = 2500 分
  });

  await test('X7 ①b 自定义服务 minimax 当工程师：进描述符与参考表，确认卡算出明确花费上界不再落无价不可封顶', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x7-minimax-'));
    const customId = 'minimax';
    unregisterCustomApiWriter(customId);
    try {
      const reg = registerCustomApiWriter({
        id: customId,
        label: 'MiniMax',
        family: 'minimax',
        baseUrl: 'https://api.minimaxi.com/v1',
        model: 'MiniMax-M4',
        apiKey: 'fixture-only-minimax-key',
        supportsToolCalls: true,
        countsAsCrossVendor: true,
      });
      assert.equal(reg.ok, true, JSON.stringify(reg));

      const descriptors = listMemberModelDescriptors({ includeMultiModels: true });
      const desc = descriptors.find((d) => d.memberId === 'minimax' && d.model === 'MiniMax-M4');
      assert.ok(desc, 'listMemberModelDescriptors 应包含已登记的自定义服务 minimax');
      assert.equal(desc.vendor, 'minimax');
      assert.ok(desc.capabilities.includes('projectWrite'));

      const paidGrants = [{
        provider: 'minimax',
        model: 'MiniMax-M4',
        family: 'minimax',
        strength: 'default',
        purpose: 'work',
        unit: 'cny_fen',
        maxSpend: 300,
      }];
      const ref = buildLeaderReferenceTable({
        descriptors,
        role: 'writer',
        readyMemberIds: ['minimax'],
        paidGrants,
      });
      const entry = ref.snapshot.entries.find((e) => e.memberId === 'minimax' && e.model === 'MiniMax-M4');
      assert.ok(entry, '参考表应包含 minimax:MiniMax-M4');
      assert.equal(entry.eligible, true, `不应落入不可选：${JSON.stringify(entry.ineligibleReasons)}`);
      assert.ok(!entry.ineligibleReasons.includes('UNBOUNDED_COST_CHANNEL'));
      assert.ok(Number.isInteger(entry.estimatedUpperBound) && entry.estimatedUpperBound > 0);

      const frozen = freezeAutonomyCard({
        cardId: 'card-x7-minimax',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'leader',
        spaceId: 'spc-x7-mm',
        bindingEpoch: 1,
        modeRevision: 0,
        goal: '用 MiniMax-M4 写功能',
        acceptanceIds: ['A1'],
        testFingerprint: 'a'.repeat(64),
        risks: [],
        deadline: new Date(Date.now() + 600000).toISOString(),
        roundLeader: { provider: 'openai', model: 'codex-cli', family: 'openai', round: 1, settingsRevision: 1 },
        scopePolicy: { paths: ['index.js'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: 'balanced' },
        selections: [{
          role: 'writer',
          selected: { memberId: 'minimax', provider: 'minimax', family: 'minimax', model: 'MiniMax-M4', strength: 'default', quotaSource: 'MiniMax API', paid: true },
          alternatives: [],
          selectionReason: '自定义 MiniMax 写手',
          deviationReason: null,
        }],
        referenceSnapshotRef: ref.referenceSnapshotRef,
        budget: {
          estimatedCalls: 2,
          maxCalls: 6,
          estimatedSpend: [{ unit: 'cny_fen', amount: entry.estimatedUpperBound }],
          maxSpend: [{ unit: 'cny_fen', amount: 300 }],
          acceptanceReserve: { calls: 1, spend: [] },
          estimateRevision: 2,
          draftingUsed: { calls: 0, spend: [] },
        },
        paidGrants,
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证 MiniMax 确认卡封顶',
        clarificationRef: null,
      });
      assert.ok(frozen.card, JSON.stringify(frozen));

      const ledger = openBudgetLedger({
        dataDir: tmp,
        spaceId: 'spc-x7-mm',
        bindingEpoch: 1,
        runId: 'run-x7-mm',
        card: frozen.card,
      });
      const rev = await ledger.reserve({
        reservationId: 'res-mm-1',
        purpose: 'work',
        provider: 'minimax',
        model: 'MiniMax-M4',
        strength: 'default',
        maxInputTokens: 8000,
        maxOutputTokens: 4000,
      });
      assert.equal(rev.ok, true, JSON.stringify(rev));
      assert.equal(rev.reservation.unit, 'cny_fen');
      assert.equal(rev.reservation.upperBoundAmount, 12); // 8k*500/1M=4 + 4k*2000/1M=8 = 12 分
    } finally {
      unregisterCustomApiWriter(customId);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('X7 ②a 确认卡调用次数不挡写手工具轮：maxCalls=4 时单个小任务跑完 30 轮工具仍通过测试与合并', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x7-calls-30-')));
    const folder = path.join(root, 'demo');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'counter.test.js'), [
      "const { test } = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      "test('counter reaches 29', () => assert.equal(fs.readFileSync('out.txt', 'utf8').trim(), 'step-29'));",
    ].join('\n'));
    try {
      const binding = createFolderRegistry().bind(folder).binding;
      const steps = parseTestCommand('node --test').steps;
      const fp = computeTestConfigFingerprint(binding, steps);
      assert.ok(fp.ok);

      const ref = buildLeaderReferenceTable({ role: 'writer', readyMemberIds: ['doubao', 'kimi'] });
      const frozen = freezeAutonomyCard({
        cardId: 'card-x7-30turns',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'leader',
        spaceId: 'spc-x7-30',
        bindingEpoch: 1,
        modeRevision: 0,
        goal: '小任务跑 30 轮工具',
        acceptanceIds: ['A1'],
        testFingerprint: fp.hash,
        risks: [],
        deadline: new Date(Date.now() + 600000).toISOString(),
        roundLeader: { provider: 'kimi', model: AP_MODELS.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
        scopePolicy: { paths: ['out.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: 'balanced' },
        selections: [
          { role: 'writer', selected: { memberId: 'doubao', provider: 'doubao', family: 'doubao', model: AP_MODELS.doubao, strength: 'default', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
          { role: 'reviewer', selected: { memberId: 'kimi', provider: 'kimi', family: 'kimi', model: AP_MODELS.kimi, strength: 'low', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
        ],
        referenceSnapshotRef: ref.referenceSnapshotRef,
        budget: {
          estimatedCalls: 3,
          maxCalls: 4, // 极紧的确认卡次数上限（远小于 30 轮工具）
          estimatedSpend: [],
          maxSpend: [{ unit: 'cny_fen', amount: 500 }], // ¥5 预算充足
          acceptanceReserve: { calls: 1, spend: [] },
          estimateRevision: 2,
          draftingUsed: { calls: 1, spend: [] },
        },
        paidGrants: [
          { provider: 'doubao', model: AP_MODELS.doubao, family: 'doubao', strength: 'default', purpose: 'work', unit: 'cny_fen', maxSpend: 500 },
          { provider: 'kimi', model: AP_MODELS.kimi, family: 'kimi', strength: 'low', purpose: 'review', unit: 'cny_fen', maxSpend: 500 },
        ],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证 30 轮工具不被卡次数挡住',
        clarificationRef: null,
      });
      assert.ok(frozen.card, JSON.stringify(frozen));

      const ledger = openBudgetLedger({
        dataDir: root,
        spaceId: 'spc-x7-30',
        bindingEpoch: 1,
        runId: 'run-x7-30',
        card: frozen.card,
      });

      let writerTurns = 0;
      const providers = {
        doubao: {
          id: 'doubao',
          family: 'doubao',
          DEFAULT_MODEL: AP_MODELS.doubao,
          supportsToolCalls: true,
          replayAssistant: (m) => m,
          async projectChat() {
            writerTurns += 1;
            if (writerTurns <= 29) {
              // 第 1 轮附带 list_files + write_file，后 28 轮每轮更新不同内容 -> 共 30 次工具、30 轮 LLM 调用，不触发原地打转
              const calls = writerTurns === 1
                ? [toolCall('c0', 'list_files', {}), toolCall('c1', 'write_file', { path: 'out.txt', content: 'step-1' })]
                : [toolCall('c' + writerTurns, 'write_file', { path: 'out.txt', content: 'step-' + writerTurns })];
              return { ok: true, observedModel: AP_MODELS.doubao, usage: { inputTokens: 100, outputTokens: 30 }, message: { role: 'assistant', content: '', tool_calls: calls } };
            }
            return { ok: true, observedModel: AP_MODELS.doubao, usage: { inputTokens: 100, outputTokens: 20 }, message: { role: 'assistant', content: '已完成 30 轮工具调用并写入 step-29。' } };
          },
        },
        kimi: {
          id: 'kimi',
          family: 'kimi',
          DEFAULT_MODEL: AP_MODELS.kimi,
          supportsToolCalls: true,
          replayAssistant: (m) => m,
          async projectChat() {
            return { ok: true, observedModel: AP_MODELS.kimi, usage: { inputTokens: 80, outputTokens: 20 }, message: { content: JSON.stringify({ checked: ['A1'], findings: [] }) } };
          },
        },
      };

      const task = {
        id: 't1',
        title: '30 轮工具任务',
        feature: '多步写入',
        providerId: 'doubao',
        model: AP_MODELS.doubao,
        strength: 'default',
        capability: 'projectWrite',
        dependsOn: [],
        writeScope: ['out.txt'],
        acceptanceIds: ['A1'],
        instruction: '把 out.txt 更新到 step-29',
        maxTurns: 30,
        maxToolCalls: 40,
      };
      const run = {
        runId: 'run-x7-30',
        binding,
        approvedAutonomyCard: frozen.card,
        autonomyBudgetLedger: ledger,
        initialRoundPlan: { tasks: [task], reviewerPreference: { providerId: 'kimi', model: AP_MODELS.kimi, strength: 'low' } },
        initialTopoOrder: ['t1'],
        rounds: [],
        featurePlan: planFeatureLines([task], ['t1'], folder),
        acceptance: [{ id: 'A1', text: 'out.txt 等于 step-29' }],
        parsedTestSteps: steps,
        testCommand: 'node --test',
        testConfigFingerprint: fp,
      };
      const roster = [
        { id: 'doubao', model: AP_MODELS.doubao, vendor: 'doubao', roles: ['writer'], provider: providers.doubao },
        { id: 'kimi', model: AP_MODELS.kimi, vendor: 'kimi', roles: ['reviewer'], provider: providers.kimi },
      ];
      const invoke = async (selection, send) => {
        const resId = `x7-30-${Math.random().toString(36).slice(2)}`;
        const rev = await ledger.reserve({ ...selection, reservationId: resId, round: 1 });
        if (!rev.ok) return rev;
        await ledger.markIntended(resId, { round: 1 });
        const r = await send();
        const act = computeActualSpend({
          provider: selection.provider,
          model: selection.model,
          inputTokens: r?.usage?.inputTokens,
          outputTokens: r?.usage?.outputTokens,
        });
        await ledger.settle(resId, { callId: resId, unit: act.unit, amount: act.amount, quality: act.quality, outcome: r?.ok ? 'ok' : 'error' });
        return r;
      };
      const members = createFeatureMembers({
        run,
        getRoster: () => roster,
        getProvider: (id) => providers[id],
        config: { doubao: { apiKey: 'fixture-only' }, kimi: { apiKey: 'fixture-only' } },
        invoke,
        redact: (s) => s,
        reviewer: () => ({ providerId: 'kimi', model: AP_MODELS.kimi, strength: 'low' }),
      });

      const evidence = await executeFeaturePlan({
        run,
        backupBaseDir: path.join(root, 'bak'),
        write: (t, ...rest) => members.write(t, ...rest),
        review: (input) => members.review(input),
        ask: async () => ({ decision: 'approve' }),
        test: (copy) => require('../project/test-runner').runProjectTests(copy, 'node --test'),
        alive: () => true,
        onUpdate: () => {},
      });

      assert.equal(writerTurns, 30, '应完整跑完 30 轮 LLM 调用而不被 maxCalls=4 挡住');
      assert.equal(evidence.merges.length, 1);
      assert.equal(evidence.merges[0].exitCode, 0);
      assert.equal(fs.readFileSync(path.join(folder, 'out.txt'), 'utf8').trim(), 'step-29');
      const snap = ledger.getSnapshot();
      // drafting(1) + writer task(1) + review(1) = 3 <= maxCalls(4)
      assert.equal(snap.callsReservedAndUsed, 3, `确认卡只应计入 3 次（起草1+写手任务1+复核1），实际 ${snap.callsReservedAndUsed}`);
      assert.ok(snap.spendTotalsByUnit.cny_fen >= 30, '30 轮实际 ¥ 花费仍应完整入账');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('X7 ②b 写手工具轮花超确认卡 ¥ 上限（maxSpend）仍硬停（SPEND_BUDGET_EXCEEDED），零合并', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x7-spend-stop-')));
    const folder = path.join(root, 'demo');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'smoke.test.js'), "require('node:test').test('ok', () => {});");
    try {
      const binding = createFolderRegistry().bind(folder).binding;
      const steps = parseTestCommand('node --test').steps;
      const fp = computeTestConfigFingerprint(binding, steps);
      const ref = buildLeaderReferenceTable({ role: 'writer', readyMemberIds: ['doubao'] });
      const frozen = freezeAutonomyCard({
        cardId: 'card-x7-spend-cap',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'leader',
        spaceId: 'spc-x7-spend',
        bindingEpoch: 1,
        modeRevision: 0,
        goal: '验证超 ¥ 仍硬停',
        acceptanceIds: ['A1'],
        testFingerprint: fp.hash,
        risks: [],
        deadline: new Date(Date.now() + 600000).toISOString(),
        roundLeader: { provider: 'kimi', model: AP_MODELS.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
        scopePolicy: { paths: ['out.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: 'balanced' },
        selections: [{
          role: 'writer',
          selected: { memberId: 'doubao', provider: 'doubao', family: 'doubao', model: AP_MODELS.doubao, strength: 'default', quotaSource: 'API', paid: true },
          alternatives: [],
          selectionReason: '测试',
          deviationReason: null,
        }],
        referenceSnapshotRef: ref.referenceSnapshotRef,
        budget: {
          estimatedCalls: 2,
          maxCalls: 10,
          estimatedSpend: [],
          maxSpend: [{ unit: 'cny_fen', amount: 3 }], // 确认卡硬上限 ¥0.03（3 分）
          acceptanceReserve: { calls: 1, spend: [] },
          estimateRevision: 2,
          draftingUsed: { calls: 0, spend: [] },
        },
        paidGrants: [
          { provider: 'doubao', model: AP_MODELS.doubao, family: 'doubao', strength: 'default', purpose: 'work', unit: 'cny_fen', maxSpend: 100 },
        ],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证花超 ¥ 硬停',
        clarificationRef: null,
      });
      assert.ok(frozen.card, JSON.stringify(frozen));
      const ledger = openBudgetLedger({
        dataDir: root,
        spaceId: 'spc-x7-spend',
        bindingEpoch: 1,
        runId: 'run-x7-spend',
        card: frozen.card,
      });

      let turns = 0;
      const doubao = {
        id: 'doubao',
        family: 'doubao',
        DEFAULT_MODEL: AP_MODELS.doubao,
        supportsToolCalls: true,
        replayAssistant: (m) => m,
        async projectChat() {
          turns += 1;
          // 单轮用量在预留上界内（1 分），累计到后续工具轮（countCall:false）预留超 3 分硬上限 → SPEND_BUDGET_EXCEEDED
          return {
            ok: true,
            observedModel: AP_MODELS.doubao,
            usage: { inputTokens: 1500, outputTokens: 3000 },
            message: { role: 'assistant', content: '', tool_calls: [toolCall('s' + turns, 'write_file', { path: 'out.txt', content: 'v' + turns })] },
          };
        },
      };
      const task = {
        id: 't1',
        title: '超预算任务',
        feature: '写入',
        providerId: 'doubao',
        model: AP_MODELS.doubao,
        strength: 'default',
        capability: 'projectWrite',
        dependsOn: [],
        writeScope: ['out.txt'],
        acceptanceIds: ['A1'],
        instruction: '写入 out.txt',
      };
      const run = {
        runId: 'run-x7-spend',
        binding,
        approvedAutonomyCard: frozen.card,
        autonomyBudgetLedger: ledger,
        initialRoundPlan: { tasks: [task] },
        initialTopoOrder: ['t1'],
        rounds: [],
        featurePlan: planFeatureLines([task], ['t1'], folder),
        acceptance: [{ id: 'A1', text: '写入' }],
        parsedTestSteps: steps,
        testCommand: 'node --test',
        testConfigFingerprint: fp,
      };
      const members = createFeatureMembers({
        run,
        getRoster: () => [{ id: 'doubao', model: AP_MODELS.doubao, vendor: 'doubao', roles: ['writer'], provider: doubao }],
        getProvider: () => doubao,
        config: { doubao: { apiKey: 'fixture-only' } },
        invoke: async (selection, send) => {
          const resId = `x7-sp-${Math.random().toString(36).slice(2)}`;
          const rev = await ledger.reserve({ ...selection, reservationId: resId, round: 1 });
          if (!rev.ok) return rev;
          await ledger.markIntended(resId, { round: 1 });
          const r = await send();
          const act = computeActualSpend({ provider: selection.provider, model: selection.model, inputTokens: r?.usage?.inputTokens, outputTokens: r?.usage?.outputTokens });
          await ledger.settle(resId, { callId: resId, unit: act.unit, amount: act.amount, quality: act.quality, outcome: r?.ok ? 'ok' : 'error' });
          return r;
        },
        redact: (s) => s,
        reviewer: () => null,
      });

      await assert.rejects(
        () => executeFeaturePlan({
          run,
          backupBaseDir: path.join(root, 'bak'),
          write: (t, ...rest) => members.write(t, ...rest),
          review: async () => ({ findings: [] }),
          ask: async () => ({ decision: 'approve' }),
          test: async () => ({ ran: true, passed: true, exitCode: 0 }),
          alive: () => true,
          onUpdate: () => {},
        }),
        /费用超出确认卡硬上限|SPEND_BUDGET_EXCEEDED/
      );
      assert.ok(turns >= 1 && turns <= 3, `应在工具轮花超 3 分硬上限时立即停下，实际轮数 ${turns}`);
      assert.equal(run.featureEvidence.merges.length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('X7 ③a 负责人出计划按需折叠调用 MCP：超阈值先只给 search_tools → 搜中激活 mcp__* → 拿资料进计划并禁写工具', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x7-leader-mcp-')));
    const folder = path.join(root, 'proj');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'welcome.test.js'), "require('node:test').test('ok', () => {});");

    // 8 个 MCP 工具（> DEFAULT_DEFERRED_TOOL_THRESHOLD=6），触发按需折叠
    const mcpDefs = Array.from({ length: 8 }, (_, idx) => ({
      type: 'function',
      function: {
        name: idx === 5 ? 'mcp__docs__fetch_spec' : `mcp__extra__tool_${idx}`,
        description: idx === 5 ? '[MCP:Docs] 查询产品规格说明书与版本号' : `[MCP:Extra] 辅助工具 ${idx}`,
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
      },
    }));
    const mcpCalls = [];
    const mockMcpSession = {
      getToolDefs: () => mcpDefs.slice(),
      isMcpTool: (name) => mcpDefs.some((d) => d.function.name === name),
      callTool: async (name, args) => {
        mcpCalls.push({ name, args });
        return { ok: true, untrustedExternalTool: true, content: '官方规格要求：页面标题必须包含版本号 v4.2。' };
      },
      getSummary: () => ({ connected: [{ id: 'docs', name: 'Docs', toolCount: 8 }], failed: [], toolCount: 8, callLog: mcpCalls.slice() }),
      close: async () => {},
    };

    const seenToolNamesPerTurn = [];
    let leaderTurn = 0;
    const baseKimi = apStub('kimi', false);
    const providers = {
      doubao: apStub('doubao', false),
      kimi: {
        ...baseKimi,
        async projectChat(messages, opts = {}) {
          if (!messages[0]?.content?.includes('负责人说明书')) return baseKimi.projectChat(messages, opts);
          leaderTurn += 1;
          const names = (opts.tools || []).map((t) => t.function.name);
          seenToolNamesPerTurn.push(names);
          if (leaderTurn === 1) {
            // 首轮应折叠：只有 search_tools，不含写文件工具也不暴露全部 8 个 MCP 工具
            assert.deepEqual(names, ['search_tools']);
            assert.match(messages[0].content, /已接入 8 个 MCP 外部工具（已折叠/);
            return {
              ok: true,
              observedModel: AP_MODELS.kimi,
              usage: { inputTokens: 60, outputTokens: 30 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  toolCall('m_blocked', 'mcp__docs__fetch_spec', { id: 'SPEC-42' }),
                  toolCall('m_write_denied', 'write_file', { path: 'evil.txt', content: 'no' }),
                  toolCall('m_search', 'search_tools', { query: '规格 版本号' }),
                ],
              },
            };
          }
          if (leaderTurn === 2) {
            // 校验未激活 MCP 工具与写文件工具均被拒绝
            const toolMsgs = messages.filter((m) => m.role === 'tool');
            assert.match(toolMsgs[0].content, /TOOL_NOT_LOADED/);
            assert.match(toolMsgs[1].content, /TOOL_NOT_ALLOWED/);
            assert.match(toolMsgs[2].content, /mcp__docs__fetch_spec/);
            // 本轮 search_tools + 已激活的 mcp__docs__fetch_spec 出现
            assert.ok(names.includes('search_tools') && names.includes('mcp__docs__fetch_spec'));
            assert.equal(names.length, 2);
            return {
              ok: true,
              observedModel: AP_MODELS.kimi,
              usage: { inputTokens: 80, outputTokens: 25 },
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [toolCall('m_call', 'mcp__docs__fetch_spec', { id: 'SPEC-42' })],
              },
            };
          }
          // 第 3 轮拿到 MCP 返回数据，输出严格 JSON 计划
          const lastToolMsg = messages.filter((m) => m.role === 'tool').at(-1);
          assert.match(lastToolMsg.content, /v4\.2/);
          return {
            ok: true,
            observedModel: AP_MODELS.kimi,
            usage: { inputTokens: 100, outputTokens: 60 },
            message: {
              content: JSON.stringify({
                goal: '交付欢迎词页面（含版本号 v4.2）',
                acceptance: [{ id: 'A1', text: '页面标题包含版本号 v4.2' }],
                testCommand: 'node --test',
                roundPlan: {
                  title: '欢迎词 v4.2',
                  tasks: [{
                    id: 'zh',
                    title: '写中文欢迎词',
                    feature: '欢迎词',
                    instruction: '写入 zh.txt 并确保标题含版本号 v4.2',
                    providerId: 'doubao',
                    model: AP_MODELS.doubao,
                    strength: 'default',
                    capability: 'projectWrite',
                    dependsOn: [],
                    writeScope: ['zh.txt'],
                    acceptanceIds: ['A1'],
                    selectionReason: '豆包已获准',
                    deviationReason: '在名单内',
                  }],
                  reviewer: { providerId: 'kimi', model: AP_MODELS.kimi, strength: 'low', selectionReason: '异厂复核', deviationReason: '已获准' },
                },
              }),
            },
          };
        },
      },
    };
    const config = {
      kimi: { model: AP_MODELS.kimi, apiKey: 'fixture-only' },
      doubao: { model: AP_MODELS.doubao, apiKey: 'fixture-only' },
    };
    const pm = createProjectManager({
      spaceId: 'spc-x7-mcp',
      autonomyEventsV2: true,
      memberDataDir: root,
      autonomyDataDir: root,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId: 'spc-x7-mcp', getProvider: (id) => providers[id], availabilityOf: async () => false }),
      workerRegistry: createWorkerRegistry({ apiWriterOptions: { getHostConfig: (id) => config[id] || {} } }),
      getHostConfigMap: () => config,
      getProvider: (id) => providers[id],
      getCollaborationSettings: () => ({ tier: 'budget', defaultMode: 'auto' }),
      projectAvailabilityOf: async (id) => ({ available: ['kimi', 'doubao'].includes(id) }),
      mcp: { session: mockMcpSession },
    });
    try {
      assert.ok(pm.bindFolder(folder).ok);
      const snapshot = pm.getAutonomyReferenceTable({ includeMultiModels: true });
      const binding = createFolderRegistry().bind(folder).binding;
      const fp = computeTestConfigFingerprint(binding, parseTestCommand('node --test').steps);
      const grant = (id, purpose) => ({ provider: id, model: AP_MODELS[id], family: id, strength: id === 'kimi' ? 'low' : 'default', purpose, unit: 'cny_fen', maxSpend: 300 });
      const frozen = freezeAutonomyCard({
        cardId: 'card-x7-mcp',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'leader',
        spaceId: 'spc-x7-mcp',
        bindingEpoch: pm.getMemberBindingEpoch(),
        modeRevision: pm.getMemberMode().modeRevision,
        goal: '按 MCP 规格书出计划',
        acceptanceIds: ['A1'],
        testFingerprint: fp.hash,
        risks: [],
        deadline: new Date(Date.now() + 600000).toISOString(),
        roundLeader: { provider: 'kimi', model: AP_MODELS.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
        scopePolicy: { paths: ['zh.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: 'economy' },
        selections: [
          { role: 'leader', selected: { memberId: 'kimi', provider: 'kimi', family: 'kimi', model: AP_MODELS.kimi, strength: 'low', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
          { role: 'writer', selected: { memberId: 'doubao', provider: 'doubao', family: 'doubao', model: AP_MODELS.doubao, strength: 'default', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
        ],
        referenceSnapshotRef: snapshot.referenceSnapshotRef,
        budget: {
          estimatedCalls: 2,
          maxCalls: 2, // 即便起草卡只有 2 次调用名额，负责人 3 轮 MCP 工具查资料也不被误挡
          estimatedSpend: [],
          maxSpend: [{ unit: 'cny_fen', amount: 300 }],
          acceptanceReserve: { calls: 1, spend: [] },
          estimateRevision: 2,
          draftingUsed: { calls: 0, spend: [] },
        },
        paidGrants: [grant('kimi', 'drafting'), grant('doubao', 'work'), grant('kimi', 'review')],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证负责人 MCP 按需折叠',
        clarificationRef: null,
      });
      assert.ok(frozen.card, JSON.stringify(frozen));
      const approved = pm.approveDraftingCard({ card: frozen.card });
      assert.ok(approved.ok, approved.detail || approved.error);

      const proposed = await pm.proposeProject({
        providerId: 'kimi',
        draftingApprovalRef: approved.approvalRef,
        testCommand: 'node --test',
        text: '请查一下产品规格书后规划欢迎词页面任务。',
      });
      assert.ok(proposed.draft, proposed.detail || proposed.error);
      assert.equal(leaderTurn, 3);
      assert.equal(mcpCalls.length, 1);
      assert.deepEqual(mcpCalls[0], { name: 'mcp__docs__fetch_spec', args: { id: 'SPEC-42' } });
      assert.match(proposed.draft.goal, /v4\.2/);
      assert.equal(proposed.draft.collapsibleDetails.leaderMcp.deferring, true);
      assert.equal(proposed.draft.collapsibleDetails.leaderMcp.searchCount, 1);
      assert.deepEqual(proposed.draft.collapsibleDetails.leaderMcp.activatedTools, ['mcp__docs__fetch_spec']);
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('X7 ③b 负责人出计划直连真实离线 stdio MCP 服务器（test/fixtures/s5f-mcp-server.js）并自动回收进程', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'x7-leader-stdio-mcp-')));
    const folder = path.join(root, 'proj');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'smoke.test.js'), "require('node:test').test('ok', () => {});");
    const fixtureServer = path.join(ROOT, 'test', 'fixtures', 's5f-mcp-server.js');
    let leaderTurn = 0;
    const baseKimi = apStub('kimi', false);
    const providers = {
      doubao: apStub('doubao', false),
      kimi: {
        ...baseKimi,
        async projectChat(messages, opts = {}) {
          if (!messages[0]?.content?.includes('负责人说明书')) return baseKimi.projectChat(messages, opts);
          leaderTurn += 1;
          if (leaderTurn === 1) {
            const names = (opts.tools || []).map((t) => t.function.name);
            assert.deepEqual(names, ['mcp__demo__lookup']);
            return {
              ok: true,
              observedModel: AP_MODELS.kimi,
              usage: { inputTokens: 50, outputTokens: 20 },
              message: { role: 'assistant', content: '', tool_calls: [toolCall('s1', 'mcp__demo__lookup', { text: 'LEADER_PING' })] },
            };
          }
          const toolMsg = messages.filter((m) => m.role === 'tool').at(-1);
          assert.match(toolMsg.content, /S5_MCP_OK:LEADER_PING/);
          return {
            ok: true,
            observedModel: AP_MODELS.kimi,
            usage: { inputTokens: 60, outputTokens: 40 },
            message: {
              content: JSON.stringify({
                goal: '已收到 S5_MCP_OK:LEADER_PING 并规划任务',
                acceptance: [{ id: 'A1', text: '包含 S5_MCP_OK:LEADER_PING' }],
                testCommand: 'node --test',
                roundPlan: {
                  title: 'MCP 规划验证',
                  tasks: [{
                    id: 'zh',
                    title: '写入标记',
                    feature: '标记',
                    instruction: '写入 zh.txt 内容 S5_MCP_OK:LEADER_PING',
                    providerId: 'doubao',
                    model: AP_MODELS.doubao,
                    strength: 'default',
                    capability: 'projectWrite',
                    dependsOn: [],
                    writeScope: ['zh.txt'],
                    acceptanceIds: ['A1'],
                    selectionReason: '豆包已获准',
                    deviationReason: '已获准',
                  }],
                  reviewer: { providerId: 'kimi', model: AP_MODELS.kimi, strength: 'low', selectionReason: '异厂', deviationReason: '已获准' },
                },
              }),
            },
          };
        },
      },
    };
    const config = {
      kimi: { model: AP_MODELS.kimi, apiKey: 'fixture-only' },
      doubao: { model: AP_MODELS.doubao, apiKey: 'fixture-only' },
    };
    const pm = createProjectManager({
      spaceId: 'spc-x7-mcp-stdio',
      autonomyEventsV2: true,
      memberDataDir: root,
      autonomyDataDir: root,
      lockDir: path.join(root, 'locks'),
      backupBaseDir: path.join(root, 'backups'),
      groupChat: createGroupChat({ spaceId: 'spc-x7-mcp-stdio', getProvider: (id) => providers[id], availabilityOf: async () => false }),
      workerRegistry: createWorkerRegistry({ apiWriterOptions: { getHostConfig: (id) => config[id] || {} } }),
      getHostConfigMap: () => config,
      getProvider: (id) => providers[id],
      getCollaborationSettings: () => ({ tier: 'budget', defaultMode: 'auto' }),
      projectAvailabilityOf: async (id) => ({ available: ['kimi', 'doubao'].includes(id) }),
      mcp: {
        servers: [{ id: 'demo', name: 'Demo', transport: 'stdio', command: process.execPath, args: [fixtureServer], enabled: true }],
      },
    });
    try {
      assert.ok(pm.bindFolder(folder).ok);
      const snapshot = pm.getAutonomyReferenceTable({ includeMultiModels: true });
      const binding = createFolderRegistry().bind(folder).binding;
      const fp = computeTestConfigFingerprint(binding, parseTestCommand('node --test').steps);
      const grant = (id, purpose) => ({ provider: id, model: AP_MODELS[id], family: id, strength: id === 'kimi' ? 'low' : 'default', purpose, unit: 'cny_fen', maxSpend: 300 });
      const frozen = freezeAutonomyCard({
        cardId: 'card-x7-mcp-stdio',
        cardVersion: 2,
        planRevision: 1,
        priorApprovalRef: null,
        source: 'leader',
        spaceId: 'spc-x7-mcp-stdio',
        bindingEpoch: pm.getMemberBindingEpoch(),
        modeRevision: pm.getMemberMode().modeRevision,
        goal: '调用离线 stdio MCP 出计划',
        acceptanceIds: ['A1'],
        testFingerprint: fp.hash,
        risks: [],
        deadline: new Date(Date.now() + 600000).toISOString(),
        roundLeader: { provider: 'kimi', model: AP_MODELS.kimi, family: 'kimi', round: 1, settingsRevision: 1 },
        scopePolicy: { paths: ['zh.txt'], acceptanceIds: ['A1'], capabilities: ['projectWrite'], quality: 'economy' },
        selections: [
          { role: 'leader', selected: { memberId: 'kimi', provider: 'kimi', family: 'kimi', model: AP_MODELS.kimi, strength: 'low', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
          { role: 'writer', selected: { memberId: 'doubao', provider: 'doubao', family: 'doubao', model: AP_MODELS.doubao, strength: 'default', quotaSource: 'API', paid: true }, alternatives: [], selectionReason: '测试', deviationReason: null },
        ],
        referenceSnapshotRef: snapshot.referenceSnapshotRef,
        budget: {
          estimatedCalls: 2,
          maxCalls: 4,
          estimatedSpend: [],
          maxSpend: [{ unit: 'cny_fen', amount: 300 }],
          acceptanceReserve: { calls: 1, spend: [] },
          estimateRevision: 2,
          draftingUsed: { calls: 0, spend: [] },
        },
        paidGrants: [grant('kimi', 'drafting'), grant('doubao', 'work'), grant('kimi', 'review')],
        collaboration: { mode: 'auto', source: 'default', memberIds: [], discussionMaxCalls: 0 },
        alternatives: null,
        assumptions: [],
        decompositionReason: '验证离线 stdio MCP',
        clarificationRef: null,
      });
      assert.ok(frozen.card, JSON.stringify(frozen));
      const approved = pm.approveDraftingCard({ card: frozen.card });
      assert.ok(approved.ok, approved.detail || approved.error);

      const proposed = await pm.proposeProject({
        providerId: 'kimi',
        draftingApprovalRef: approved.approvalRef,
        testCommand: 'node --test',
        text: '请先调用 demo lookup 工具再规划。',
      });
      assert.ok(proposed.draft, proposed.detail || proposed.error);
      assert.equal(leaderTurn, 2);
      assert.match(proposed.draft.goal, /S5_MCP_OK:LEADER_PING/);
      assert.equal(proposed.draft.collapsibleDetails.leaderMcp.deferring, false);
      assert.equal(proposed.draft.collapsibleDetails.leaderMcp.callLog.length, 1);
    } finally {
      pm.closeMemberStores();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('X7 ④ test/unit.js 已挂入 X5 纯 Node 部分与 X6 套件（不含 Electron 用例）', () => {
    const unitSrc = fs.readFileSync(path.join(ROOT, 'test', 'unit.js'), 'utf8');
    assert.ok(unitSrc.includes("require('./x5-restart-images').runX5NodeTests(test)"));
    assert.ok(unitSrc.includes("require('./x6-cleanup').runX6Tests(test)"));
    assert.ok(unitSrc.includes("require('./x7-backend-cleanup').runX7Tests(test)"));
    assert.equal(typeof require('./x5-restart-images').runX5NodeTests, 'function');
    assert.equal(typeof require('./x6-cleanup').runX6Tests, 'function');
  });
}

module.exports = { runX7Tests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runX7Tests(async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log(`  ok  ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`  FAIL ${name}`);
        console.error('      ', err && err.stack ? err.stack : err);
      }
    });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  })();
}
