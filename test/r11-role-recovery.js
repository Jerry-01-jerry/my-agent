'use strict';

// R11-E：归因与恢复策略单测与变异捕获。
// 只读调用 B（role-plan.js）、C1（role-dependencies.js）、C2（role-scope.js）和 R10（member-dispatch.js），
// 不读不改 R11-D 文件，不注册进 test/unit.js（归 G），不发任何真实付费或模型请求。

require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recovery = require('../project/role-recovery');
const { buildScopeTable } = require('../project/role-scope');
const { buildDependencyGraph } = require('../project/role-dependencies');

const {
  RECOVERY_ACTIONS,
  FAILURE_CATEGORIES,
  HARD_BLOCK_REASONS,
  computeStableIssueKey,
  checkHardBlocks,
  resolveTestOwnership,
  isPaidCandidate,
  checkCrossVendorEligibility,
  canProbeChannel,
  attributeFailure,
  validateTaskSplit,
  createRecoveryStore,
  evaluateRecovery,
} = recovery;

const PROJECT_DIR = path.join(__dirname, '..', 'project');
const WORKERS_DIR = path.join(__dirname, '..', 'workers');
const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeClock(start = 1_700_000_000_000) {
  let t = start;
  const clock = () => t;
  clock.advance = (ms) => {
    t += ms;
    return t;
  };
  clock.set = (val) => {
    t = val;
    return t;
  };
  return clock;
}

function makeBaseContext(overrides = {}) {
  return {
    acceptanceId: 'A1',
    currentMember: {
      memberId: 'openai',
      providerId: 'openai',
      model: 'codex-cli',
      toolId: 'codex-cli',
      tierRank: 1,
      estimatedCost: 0,
    },
    activeRoles: {
      writers: [{ memberId: 'openai', providerId: 'openai', model: 'codex-cli' }],
      testers: [{ memberId: 'deepseek', providerId: 'deepseek', model: 'deepseek-v4-pro' }],
      reviewers: [{ memberId: 'kimi', providerId: 'kimi', model: 'kimi-k3.1-pro' }],
    },
    card: {
      cardId: 'card-1',
      valid: true,
      expired: false,
      deadline: 2_000_000_000_000,
      approvedMemberIds: ['openai', 'gemini', 'zhipu-free', 'paid-ds', 'same-tool-zhipu', 'unknown-cand'],
    },
    budgetSnapshot: {
      callsRemainingForWork: 4,
      callsRemainingTotal: 6,
    },
    ...overrides,
  };
}

function runRoleRecoveryTests(test) {
  console.log('— R11-E 归因与恢复策略 —');

  test('测试证据未知、模型自述、单次失败、非枚举类别与矛盾证据一律暂停并给出诊断', () => {
    const unknownRes = evaluateRecovery(makeBaseContext({
      evidence: { evidenceId: 'ev-1', testEvidence: { status: 'unknown' } },
    }));
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.status, 'unknown_test_evidence');
    assert.equal(unknownRes.action, RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE);
    assert.equal(unknownRes.allowAutoRecovery, false);

    const selfReportRes = evaluateRecovery(makeBaseContext({
      evidence: {
        source: 'model',
        selfReportedOnly: true,
        reproducibleTestFailure: true,
        testFailureCount: 3,
      },
    }));
    assert.equal(selfReportRes.ok, false);
    assert.equal(selfReportRes.status, 'insufficient_evidence');
    assert.equal(selfReportRes.action, RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE);

    const singleFailRes = evaluateRecovery(makeBaseContext({
      evidence: {
        evidenceId: 'ev-single',
        reproducibleTestFailure: true,
        testFailureCount: 1,
      },
    }));
    assert.equal(singleFailRes.ok, false);
    assert.equal(singleFailRes.status, 'insufficient_evidence');
    assert.equal(singleFailRes.action, RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE);

    const badEnumRes = evaluateRecovery(makeBaseContext({
      evidence: { evidenceId: 'ev-enum', proposedCategory: 'magic_retry' },
    }));
    assert.equal(badEnumRes.ok, false);
    assert.equal(badEnumRes.status, 'conflicting_evidence');
    assert.equal(badEnumRes.action, RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE);

    const conflictRes = evaluateRecovery(makeBaseContext({
      evidence: {
        evidenceId: 'ev-conflict',
        proposedCategory: 'weak_capability',
        httpStatus: 429,
        startupFailed: true,
      },
    }));
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.status, 'conflicting_evidence');
    assert.equal(conflictRes.action, RECOVERY_ACTIONS.STOP_INCOMPLETE_EVIDENCE);
    assert.ok(Array.isArray(conflictRes.diagnostics.matched));
    assert.equal(FAILURE_CATEGORIES.length, 4);
    assert.equal(HARD_BLOCK_REASONS.length, 7);
  });

  test('安全阻断优先：越界复算、沙盒阻断、取消、迟到结果与账本不一致均挡在自动恢复之前', () => {
    const scopeFail = evaluateRecovery(makeBaseContext({
      evidence: {
        evidenceId: 'ev-429-plus-scope',
        httpStatus: 429,
        scopeRecompute: { mergeable: false, violations: [{ type: 'OUT_OF_SCOPE_PATH', path: 'secret.js' }] },
      },
    }));
    assert.equal(scopeFail.ok, false);
    assert.equal(scopeFail.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(scopeFail.reason, 'scope_violation');
    assert.equal(scopeFail.allowAutoRecovery, false);

    const sandboxFail = evaluateRecovery(makeBaseContext({
      evidence: { evidenceId: 'ev-sb', sandboxViolation: true, httpStatus: 429 },
    }));
    assert.equal(sandboxFail.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(sandboxFail.reason, 'sandbox_isolation');

    const cancelledSent = evaluateRecovery(makeBaseContext({
      call: { callId: 'call-c1', status: 'sent' },
      evidence: { evidenceId: 'ev-cancel', cancelled: true, httpStatus: 429 },
    }));
    assert.equal(cancelledSent.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(cancelledSent.reason, 'cancelled');
    assert.equal(cancelledSent.hardBlock.keepCharged, true);
    assert.equal(cancelledSent.hardBlock.doNotResend, true);

    const stale = evaluateRecovery(makeBaseContext({
      resultGeneration: 1,
      currentGeneration: 2,
      evidence: { evidenceId: 'ev-stale', httpStatus: 429 },
    }));
    assert.equal(stale.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(stale.reason, 'stale_result');

    const ledgerBad = evaluateRecovery(makeBaseContext({
      ledger: { consistent: false },
      evidence: { evidenceId: 'ev-ledger', httpStatus: 429 },
    }));
    assert.equal(ledgerBad.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(ledgerBad.reason, 'ledger_inconsistency');
  });

  test('软依赖 R11-D 缺席时暂停定位测试模块动作，C2 归属桩或 D 载荷到位后正常改派', () => {
    const baseFail = makeBaseContext({
      candidates: [
        {
          memberId: 'gemini',
          providerId: 'gemini',
          model: 'gemini-3.8-flash',
          tierRank: 1,
          estimatedCost: 0,
          paid: false,
          billingMode: 'free',
          approvedInCard: true,
        },
      ],
      evidence: {
        evidenceId: 'ev-weak-test',
        reproducibleTestFailure: true,
        testFailureCount: 2,
        failingTestPaths: ['test/mod-a.test.js'],
      },
    });

    // 无 D 证据也无 C2 tester 归属 → 必须停在 pending_verification，绝不改派
    const withoutOwnership = evaluateRecovery(baseFail);
    assert.equal(withoutOwnership.ok, true);
    assert.equal(withoutOwnership.action, RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE);
    assert.equal(withoutOwnership.status, 'pending_verification');
    assert.equal(withoutOwnership.softDependencyMissing, 'R11-D');
    assert.equal(withoutOwnership.allowAutoRecovery, false);

    // 只有 impl 归属、没有 tester 归属也不行
    const implOnlyTable = buildScopeTable({
      entries: [{
        moduleId: 'mod-a',
        taskId: 'T-impl',
        stage: 'impl',
        path: 'src/mod-a.js',
        operation: 'modify',
        baselineHash: HASH_1,
        acceptanceId: 'A1',
        role: 'implementation',
      }],
    });
    assert.equal(implOnlyTable.ok, true);
    const missingTesterEntry = evaluateRecovery({ ...baseFail, scopeTable: implOnlyTable });
    assert.equal(missingTesterEntry.action, RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE);

    // 加上 C2 归属表 tester 桩 → 核对通过，允许改派
    const withTesterStub = buildScopeTable({
      entries: [
        {
          moduleId: 'mod-a',
          taskId: 'T-impl',
          stage: 'impl',
          path: 'src/mod-a.js',
          operation: 'modify',
          baselineHash: HASH_1,
          acceptanceId: 'A1',
          role: 'implementation',
        },
        {
          moduleId: 'mod-a-test',
          taskId: 'T-test',
          stage: 'test',
          path: 'test/mod-a.test.js',
          operation: 'add',
          acceptanceId: 'A1',
          role: 'tester',
        },
      ],
      testPaths: ['test'],
      testPathGrants: ['test/mod-a.test.js'],
    });
    assert.equal(withTesterStub.ok, true);
    const stubResolved = evaluateRecovery({ ...baseFail, scopeTable: withTesterStub });
    assert.equal(stubResolved.action, RECOVERY_ACTIONS.REASSIGN_MEMBER);
    assert.equal(stubResolved.selectedCandidate.memberId, 'gemini');
    assert.equal(stubResolved.testOwnership.source, 'role-scope-stub');

    // D 到位后传入 externalTestOwnership → 优先消费 D 载荷
    const dResolved = resolveTestOwnership({
      scopeTable: withTesterStub,
      failingTestPaths: ['test/mod-a.test.js'],
      failingAcceptanceIds: ['A1'],
      externalTestOwnership: {
        source: 'role-tests',
        known: true,
        ownerByTestPath: {
          'test/mod-a.test.js': { moduleId: 'mod-a-test', taskId: 'D-T1', acceptanceIds: ['A1'], role: 'tester' },
        },
      },
    });
    assert.equal(dResolved.verified, true);
    assert.equal(dResolved.source, 'role-tests');
  });

  test('限频与冷却：冷却中严禁模型探测，已知恢复时间等待，未知或超截止暂停，有免费异厂渠道则跳过', () => {
    const clock = makeFakeClock(1_000_000);

    // 1) 冷却中绝不探测
    const probeDuringCd = canProbeChannel({
      cooldown: { blocked: true, until: 1_060_000 },
      now: clock(),
      card: { valid: true, deadline: 2_000_000 },
    });
    assert.equal(probeDuringCd.allowed, false);
    assert.equal(probeDuringCd.allowModelProbe, false);
    assert.equal(probeDuringCd.reason, 'IN_COOLDOWN');

    // 2) 无替代渠道 + 已知恢复时间在截止内 → WAIT_COOLDOWN
    const waitRes = evaluateRecovery(makeBaseContext({
      now: clock(),
      card: { cardId: 'c1', valid: true, deadline: 2_000_000, approvedMemberIds: ['openai'] },
      candidates: [],
      evidence: {
        evidenceId: 'ev-429-wait',
        httpStatus: 429,
        providerCooldown: { active: true, resetAt: 1_060_000, resetSource: 'retry-after-header' },
      },
    }));
    assert.equal(waitRes.action, RECOVERY_ACTIONS.WAIT_COOLDOWN);
    assert.equal(waitRes.allowModelProbe, false);
    assert.equal(waitRes.resumeAt, 1_060_000);
    assert.equal(waitRes.resetSource, 'retry-after-header');

    // 3) 假时钟推进过恢复时间且仍在截止内 → 仅允许额度查询（仍非模型探针）
    clock.advance(70_000);
    const probeAfterCd = canProbeChannel({
      cooldown: { blocked: false, until: 1_060_000 },
      now: clock(),
      card: { valid: true, deadline: 2_000_000 },
    });
    assert.equal(probeAfterCd.allowed, true);
    assert.equal(probeAfterCd.allowModelProbe, false);
    assert.equal(probeAfterCd.checkMode, 'quota_only');

    // 4) 恢复时间未知或超出截止 → 暂停交老板
    const unknownReset = evaluateRecovery(makeBaseContext({
      now: 1_000_000,
      card: { cardId: 'c1', valid: true, deadline: 2_000_000, approvedMemberIds: ['openai'] },
      evidence: { evidenceId: 'ev-429-unknown', subscriptionQuotaExhausted: true },
    }));
    assert.equal(unknownReset.action, RECOVERY_ACTIONS.PAUSE_FOR_OWNER);

    const pastDeadline = evaluateRecovery(makeBaseContext({
      now: 1_000_000,
      card: { cardId: 'c1', valid: true, deadline: 1_050_000, approvedMemberIds: ['openai'] },
      evidence: {
        evidenceId: 'ev-429-late',
        httpStatus: 429,
        providerCooldown: { active: true, resetAt: 1_060_000, resetSource: 'quota-header' },
      },
    }));
    assert.equal(pastDeadline.action, RECOVERY_ACTIONS.PAUSE_FOR_OWNER);

    // 5) 有未耗尽免费异厂渠道 → SKIP_CHANNEL
    const skipRes = evaluateRecovery(makeBaseContext({
      now: 1_000_000,
      candidates: [
        { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, approvedInCard: true },
      ],
      evidence: {
        evidenceId: 'ev-429-skip',
        httpStatus: 429,
        providerCooldown: { active: true, resetAt: 1_060_000 },
      },
    }));
    assert.equal(skipRes.action, RECOVERY_ACTIONS.SKIP_CHANNEL);
    assert.equal(skipRes.selectedCandidate.memberId, 'gemini');
    assert.equal(skipRes.allowModelProbe, false);
  });

  test('环境坏：区分候选测试失败、先修临时环境、同工具仅回退卡内非付费异厂模型、环境不可用即停', () => {
    // 1) 仅候选触发测试失败（无工具/预检/握手/模型环境错）不误归为环境坏
    const attrCandTest = attributeFailure({
      evidence: { evidenceId: 'ev-cand', candidateTestFailure: true },
    });
    assert.equal(attrCandTest.ok, false);
    assert.notEqual(attrCandTest.category, 'environment');

    // 2) 可修的已授权临时环境 → REPAIR_TEMP_ENV
    const repairRes = evaluateRecovery(makeBaseContext({
      evidence: {
        evidenceId: 'ev-tmp-env',
        preflightFailed: true,
        tempEnvRepairable: true,
        tempEnvRepaired: false,
      },
    }));
    assert.equal(repairRes.category, 'environment');
    assert.equal(repairRes.action, RECOVERY_ACTIONS.REPAIR_TEMP_ENV);

    // 3) 工具/沙盒不可用 → 立即停并保留故障证据
    const noSandbox = evaluateRecovery(makeBaseContext({
      environment: { toolPreflightOk: true, sandboxPreflightOk: false },
      evidence: {
        evidenceId: 'ev-nosb',
        adapterHandshakeError: true,
        faultEvidence: { code: 'SANDBOX_DOWN' },
      },
    }));
    assert.equal(noSandbox.action, RECOVERY_ACTIONS.PAUSE_FOR_OWNER);
    assert.equal(noSandbox.faultEvidence.sandboxPreflightOk, false);

    // 4) 同工具模型路径坏且预检通过 → 拒收付费（即便 toolConfig.paidFallbackConfig=true）、拒同厂/unknown，只选同工具异厂免费
    const sameToolRes = evaluateRecovery(makeBaseContext({
      card: {
        cardId: 'card-env',
        valid: true,
        expired: false,
        deadline: 2_000_000_000_000,
        approvedMemberIds: ['cb-qwen', 'paid-ds', 'same-vendor-kimi', 'unknown-cand', 'same-tool-zhipu'],
      },
      currentMember: {
        memberId: 'cb-qwen',
        providerId: 'codebuddy',
        model: 'Qwen4-Max',
        toolId: 'codebuddy-cli',
        tierRank: 1,
        estimatedCost: 0,
      },
      activeRoles: {
        writers: [{ memberId: 'cb-qwen', providerId: 'codebuddy', model: 'Qwen4-Max' }],
        testers: [{ memberId: 'deepseek', providerId: 'deepseek', model: 'deepseek-v4-pro' }],
        reviewers: [{ memberId: 'kimi', providerId: 'kimi', model: 'kimi-k3.1-pro' }],
      },
      toolConfig: { paidFallbackConfig: true },
      candidates: [
        // 付费候选必须被拦
        {
          memberId: 'paid-ds',
          providerId: 'zhipu',
          model: 'glm-5',
          toolId: 'codebuddy-cli',
          paid: true,
          billingMode: 'per_token',
          approvedInCard: true,
        },
        // 同厂（与 reviewer kimi 同厂）必须被拦
        {
          memberId: 'same-vendor-kimi',
          providerId: 'codebuddy',
          model: 'kimi-k3.1-pro',
          toolId: 'codebuddy-cli',
          paid: false,
          approvedInCard: true,
        },
        // unknown 厂商必须被拦
        {
          memberId: 'unknown-cand',
          providerId: 'codebuddy',
          model: 'space-bunny',
          toolId: 'codebuddy-cli',
          paid: false,
          approvedInCard: true,
        },
        // 合格：同工具 + 免费 + zhipu（异于 writer alibaba / tester deepseek / reviewer kimi）
        {
          memberId: 'same-tool-zhipu',
          providerId: 'zhipu',
          model: 'glm-4.7-flash',
          toolId: 'codebuddy-cli',
          paid: false,
          billingMode: 'free',
          approvedInCard: true,
        },
      ],
      evidence: {
        evidenceId: 'ev-model-env',
        modelEnvError: true,
        modelPathFault: true,
      },
    }));
    assert.equal(sameToolRes.action, RECOVERY_ACTIONS.FALLBACK_SAME_TOOL_MODEL);
    assert.equal(sameToolRes.selectedCandidate.memberId, 'same-tool-zhipu');
    assert.equal(sameToolRes.verifiedVendor, 'zhipu');
    assert.ok(sameToolRes.rejectedCandidates.some((r) => r.reason === 'PAID_AUTO_FALLBACK_FORBIDDEN'));
    assert.ok(sameToolRes.rejectedCandidates.some((r) => r.reason === 'SAME_VENDOR_CONFLICT'));
    assert.ok(sameToolRes.rejectedCandidates.some((r) => r.reason === 'VENDOR_UNKNOWN'));
  });

  test('任务太大：消费 B 验收 ID、C2 归属与 C1 契约/依赖重查拆项，通用超时不归此类，扩权须补卡', () => {
    // 1) 通用超时不归为 task_too_large
    const genericTimeout = attributeFailure({
      evidence: { evidenceId: 'ev-to', timedOut: true },
    });
    assert.equal(genericTimeout.ok, false);
    assert.notEqual(genericTimeout.category, 'task_too_large');

    // 2) 真实临时树构建 C1 图 + C2 归属表验证拆项
    const projRoot = tempDir('r11-rec-split-');
    try {
      fs.mkdirSync(path.join(projRoot, 'src'), { recursive: true });
      fs.writeFileSync(path.join(projRoot, 'src/shared.js'), 'exports.v = 1;\n');
      fs.writeFileSync(path.join(projRoot, 'src/a.js'), "const s = require('./shared');\nexports.a = () => s.v;\n");
      fs.writeFileSync(path.join(projRoot, 'src/b.js'), "const s = require('./shared');\nexports.b = () => s.v;\n");
      const hashA = crypto.createHash('sha256').update(fs.readFileSync(path.join(projRoot, 'src/a.js'))).digest('hex');
      const hashB = crypto.createHash('sha256').update(fs.readFileSync(path.join(projRoot, 'src/b.js'))).digest('hex');
      const hashShared = crypto.createHash('sha256').update(fs.readFileSync(path.join(projRoot, 'src/shared.js'))).digest('hex');

      const graph = buildDependencyGraph({
        root: projRoot,
        entries: ['src/a.js', 'src/b.js', 'src/shared.js'],
      });
      const scopeTable = buildScopeTable({
        entries: [
          { moduleId: 'm1', taskId: 'T-big', stage: 'impl', path: 'src/a.js', operation: 'modify', baselineHash: hashA, acceptanceId: 'A1' },
          { moduleId: 'm1', taskId: 'T-big', stage: 'impl', path: 'src/b.js', operation: 'modify', baselineHash: hashB, acceptanceId: 'A2' },
        ],
      });
      assert.equal(scopeTable.ok, true);

      const originalPlan = {
        tasks: [
          { id: 'T-done', status: 'done', acceptanceIds: ['A0'], writes: ['src/shared.js'] },
          { id: 'T-big', status: 'pending', acceptanceIds: ['A1', 'A2'], writes: ['src/a.js', 'src/b.js'] },
        ],
        preservedDiffs: [{ taskId: 'T-done', treeHash: hashShared }],
      };

      const splitOk = evaluateRecovery(makeBaseContext({
        acceptanceIds: ['A1', 'A2'],
        originalPlan,
        scopeTable,
        dependencyGraph: graph,
        beforeContracts: [{ from: 'src/a.js', to: 'src/shared.js', id: 'c1', signature: { returns: 'number' } }],
        afterContracts: [{ from: 'src/a.js', to: 'src/shared.js', id: 'c1', signature: { returns: 'number' } }],
        splitTasks: [
          { id: 'T-big-1', status: 'pending', acceptanceIds: ['A1'], writes: ['src/a.js'], entries: ['src/a.js'], approvedInCard: true },
          { id: 'T-big-2', status: 'pending', acceptanceIds: ['A2'], writes: ['src/b.js'], entries: ['src/b.js'], approvedInCard: true },
        ],
        evidence: {
          evidenceId: 'ev-too-large',
          measuredInputTokens: 130_000,
          fixedInputTokenLimit: 128_000,
        },
      }));
      assert.equal(splitOk.category, 'task_too_large');
      assert.equal(splitOk.action, RECOVERY_ACTIONS.SPLIT_PENDING_TASKS);
      assert.equal(splitOk.splitTasks.length, 2);
      assert.equal(splitOk.preservedDiffs.length, 1);

      // 扩写路径 → REQUIRE_DELTA_CARD
      const splitExpandPath = validateTaskSplit({
        originalPlan,
        scopeTable,
        dependencyGraph: graph,
        splitTasks: [
          { id: 'T-big-1', status: 'pending', acceptanceIds: ['A1'], writes: ['src/a.js'] },
          { id: 'T-big-2', status: 'pending', acceptanceIds: ['A2'], writes: ['src/new-unauthorized.js'] },
        ],
      });
      assert.equal(splitExpandPath.ok, false);
      assert.equal(splitExpandPath.action, RECOVERY_ACTIONS.REQUIRE_DELTA_CARD);

      // 改契约 → REQUIRE_DELTA_CARD
      const splitExpandContract = validateTaskSplit({
        originalPlan,
        scopeTable,
        beforeContracts: [{ from: 'src/a.js', to: 'src/shared.js', id: 'c1', signature: { returns: 'number' } }],
        afterContracts: [{ from: 'src/a.js', to: 'src/shared.js', id: 'c1', signature: { returns: 'string' } }],
        splitTasks: [
          { id: 'T-big-1', status: 'pending', acceptanceIds: ['A1'], writes: ['src/a.js'] },
          { id: 'T-big-2', status: 'pending', acceptanceIds: ['A2'], writes: ['src/b.js'] },
        ],
      });
      assert.equal(splitExpandContract.ok, false);
      assert.equal(splitExpandContract.action, RECOVERY_ACTIONS.REQUIRE_DELTA_CARD);
    } finally {
      fs.rmSync(projRoot, { recursive: true, force: true });
    }
  });

  test('成员能力弱：异厂复核证据换同价位非付费异厂，锁定人选/升档/名单外/付费均暂停交老板', () => {
    const paidOnly = evaluateRecovery(makeBaseContext({
      card: {
        cardId: 'card-weak',
        valid: true,
        expired: false,
        deadline: 2_000_000_000_000,
        approvedMemberIds: ['openai', 'paid-ds', 'tier-up'],
      },
      candidates: [
        { memberId: 'paid-ds', providerId: 'zhipu', model: 'glm-5', paid: true, billingMode: 'per_token', tierRank: 1, approvedInCard: true },
        { memberId: 'tier-up', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 3, approvedInCard: true },
        { memberId: 'out-of-card', providerId: 'doubao', model: 'doubao-seed-2-1-pro-260915', paid: false, tierRank: 1, approvedInCard: false },
      ],
      evidence: {
        evidenceId: 'ev-rev-rej',
        crossVendorReview: {
          verdict: 'reject',
          providerId: 'kimi',
          model: 'kimi-k3.1-pro',
          evidenceIds: ['rev-ev-1'],
        },
      },
    }));
    assert.equal(paidOnly.category, 'weak_capability');
    assert.equal(paidOnly.action, RECOVERY_ACTIONS.PAUSE_FOR_OWNER);
    assert.ok(paidOnly.rejectedCandidates.some((r) => r.reason === 'PAID_AUTO_FALLBACK_FORBIDDEN'));
    assert.ok(paidOnly.rejectedCandidates.some((r) => r.reason === 'TIER_UPGRADE_REQUIRES_OWNER'));
    assert.ok(paidOnly.rejectedCandidates.some((r) => r.reason === 'NOT_IN_APPROVED_CARD'));

    const ownerLockedRes = evaluateRecovery(makeBaseContext({
      ownerLocked: true,
      candidates: [
        { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 1, approvedInCard: true },
      ],
      evidence: {
        evidenceId: 'ev-rev-locked',
        crossVendorReview: {
          verdict: 'reject',
          providerId: 'kimi',
          model: 'kimi-k3.1-pro',
          evidenceIds: ['rev-ev-2'],
        },
      },
    }));
    assert.equal(ownerLockedRes.action, RECOVERY_ACTIONS.PAUSE_FOR_OWNER);

    const eligibleRes = evaluateRecovery(makeBaseContext({
      candidates: [
        {
          memberId: 'gemini',
          providerId: 'gemini',
          model: 'gemini-3.8-flash',
          paid: false,
          billingMode: 'free',
          tierRank: 1,
          estimatedCost: 0,
          approvedInCard: true,
          selectionReason: '卡内同价位异厂替换',
        },
      ],
      evidence: {
        evidenceId: 'ev-rev-ok',
        crossVendorReview: {
          verdict: 'reject',
          providerId: 'kimi',
          model: 'kimi-k3.1-pro',
          evidenceIds: ['rev-ev-3'],
        },
      },
    }));
    assert.equal(eligibleRes.action, RECOVERY_ACTIONS.REASSIGN_MEMBER);
    assert.equal(eligibleRes.selectedCandidate.memberId, 'gemini');
    assert.equal(eligibleRes.selectionReason, '卡内同价位异厂替换');
    assert.equal(checkCrossVendorEligibility({
      candidate: { providerId: 'copilot', model: 'auto' },
      role: 'writer',
      activeRoles: { testers: [], reviewers: [] },
    }).ok, false);
    assert.equal(isPaidCandidate({ paid: false, billingMode: 'per_token' }), true);
  });

  test('未知金额占位与已发出后超时：均阻断自动恢复、保留占位、继续计账且禁止重发', () => {
    const unknownSpend = evaluateRecovery(makeBaseContext({
      ledger: { unknownSpendCount: 1, unknownHeldByUnit: { cny_fen: 500 } },
      evidence: { evidenceId: 'ev-unk-spend', httpStatus: 429 },
    }));
    assert.equal(unknownSpend.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(unknownSpend.reason, 'unknown_spend_hold');
    assert.equal(unknownSpend.hardBlock.preserveHold, true);
    assert.equal(unknownSpend.hardBlock.needsOwner, true);

    const sentTimeout = evaluateRecovery(makeBaseContext({
      call: { callId: 'call-99', status: 'intended' },
      evidence: { evidenceId: 'ev-sent-to', timedOut: true },
    }));
    assert.equal(sentTimeout.action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    assert.equal(sentTimeout.reason, 'sent_call_timeout');
    assert.equal(sentTimeout.hardBlock.keepCharged, true);
    assert.equal(sentTimeout.hardBlock.doNotResend, true);
  });

  test('轮数封顶（最多 3 轮、改计划最多 1 次、严格 2 轮路径）与重命名不重置问题键', () => {
    const store = createRecoveryStore();
    const common = {
      acceptanceId: 'A-CAP',
      contractEdges: [{ from: 'src/a.js', to: 'src/b.js', id: 'c-cap' }],
      candidates: [
        { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 1, approvedInCard: true },
      ],
      evidence: {
        evidenceId: 'ev-cap',
        crossVendorReview: { verdict: 'reject', providerId: 'kimi', model: 'kimi-k3.1-pro', evidenceIds: ['r1'] },
      },
    };

    // 第 1 轮（taskId=T1, taskTitle="初始名字"）
    const r1 = store.decide(makeBaseContext({
      ...common,
      eventId: 'evt-1',
      taskId: 'T1',
      taskTitle: '初始名字',
    }));
    assert.equal(r1.ok, true);
    assert.equal(r1.totalRounds, 1);
    assert.equal(r1.requiresPlanRevision, false);

    // 第 2 轮（重命名任务与换成员）→ 必须命中同一个 issueKey，且触发唯一 1 次改计划
    const r2 = store.decide(makeBaseContext({
      ...common,
      eventId: 'evt-2',
      taskId: 'T1-renamed',
      taskTitle: '重命名后的名字',
      currentMember: { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', tierRank: 1, estimatedCost: 0 },
    }));
    assert.equal(r2.issueKey, r1.issueKey);
    assert.equal(r2.totalRounds, 2);
    assert.equal(r2.planRevisions, 1);
    assert.equal(r2.requiresPlanRevision, true);

    // 第 3 轮（再次改名）→ 达单问题 3 轮上限且已改过 1 次计划 → STOP_STUCK
    const r3 = store.decide(makeBaseContext({
      ...common,
      eventId: 'evt-3',
      taskId: 'T99',
      taskTitle: '第三次改名',
    }));
    assert.equal(r3.issueKey, r1.issueKey);
    assert.equal(r3.action, RECOVERY_ACTIONS.STOP_STUCK);
    assert.equal(r3.allowAutoRecovery, false);

    // 更严路径：两轮即停
    const strictStore = createRecoveryStore();
    const s1 = strictStore.decide(makeBaseContext({ ...common, eventId: 's1', strictTwoRoundPath: true }));
    assert.equal(s1.ok, true);
    const s2 = strictStore.decide(makeBaseContext({ ...common, eventId: 's2', strictTwoRoundPath: true }));
    assert.equal(s2.action, RECOVERY_ACTIONS.STOP_STUCK);

    // 隔轮清零 streak 后，已改过计划的问题再次出现仍然停
    const interleaved = createRecoveryStore();
    interleaved.decide(makeBaseContext({ ...common, eventId: 'i1' }));
    const i2 = interleaved.decide(makeBaseContext({ ...common, eventId: 'i2' }));
    assert.equal(i2.requiresPlanRevision, true);
    interleaved.markIssueResolved(i2.issueKey);
    const i3 = interleaved.decide(makeBaseContext({ ...common, eventId: 'i3' }));
    assert.equal(i3.action, RECOVERY_ACTIONS.STOP_STUCK);
  });

  test('重启幂等与账本损坏闭锁：重启保留轮次、冷却与已发不可重发，重放同 eventId 计数不变', () => {
    const dir = tempDir('r11-rec-store-');
    try {
      const storePath = path.join(dir, 'recovery-state.json');
      const store1 = createRecoveryStore({ storePath });
      const first = store1.decide(makeBaseContext({
        eventId: 'evt-persist-1',
        acceptanceId: 'A-PERSIST',
        call: { callId: 'call-in-flight', status: 'intended' },
        evidence: {
          evidenceId: 'ev-p1',
          httpStatus: 429,
          providerCooldown: { active: true, resetAt: 1_900_000_000_000, resetSource: 'header' },
        },
        candidates: [],
      }));
      assert.equal(first.action, RECOVERY_ACTIONS.WAIT_COOLDOWN);

      // 模拟进程重启后重新加载
      const store2 = createRecoveryStore({ storePath });
      const recon = store2.reconcileOnRestart();
      assert.equal(recon.ok, true);
      assert.equal(recon.inFlightCalls.length, 1);
      assert.equal(recon.inFlightCalls[0].doNotResend, true);
      assert.equal(recon.inFlightCalls[0].charged, true);

      // 重放同一 eventId：严格幂等，totalRounds 不增加
      const replay = store2.decide(makeBaseContext({
        eventId: 'evt-persist-1',
        acceptanceId: 'A-PERSIST',
      }));
      assert.equal(replay.idempotentReplay, true);
      assert.equal(replay.totalRounds, 1);
      assert.equal(store2.status().issues[first.issueKey].totalRounds, 1);

      // 新事件继续累计，不因重启清零
      const second = store2.decide(makeBaseContext({
        eventId: 'evt-persist-2',
        acceptanceId: 'A-PERSIST',
        evidence: { evidenceId: 'ev-p2', httpStatus: 429, providerCooldown: { active: true, resetAt: 1_900_000_000_000 } },
        candidates: [],
      }));
      assert.equal(second.totalRounds, 2);
      assert.equal(second.requiresPlanRevision, true);

      // 损坏的 store 文件必须 fail-closed
      const corruptPath = path.join(dir, 'corrupt.json');
      fs.writeFileSync(corruptPath, '{"version": 999}');
      const badStore = createRecoveryStore({ storePath: corruptPath });
      assert.equal(badStore.reconcileOnRestart().halt, true);
      assert.equal(badStore.decide(makeBaseContext({ eventId: 'evt-bad' })).action, RECOVERY_ACTIONS.STOP_HARD_BLOCK);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('D 载荷降级分支：known=false / status=unknown 一律 pending_verification，不许用桩猜归属', () => {
    const withTesterStub = buildScopeTable({
      entries: [
        {
          moduleId: 'mod-a',
          taskId: 'T-impl',
          stage: 'impl',
          path: 'src/mod-a.js',
          operation: 'modify',
          baselineHash: HASH_1,
          acceptanceId: 'A1',
          role: 'implementation',
        },
        {
          moduleId: 'mod-a-test',
          taskId: 'T-test',
          stage: 'test',
          path: 'test/mod-a.test.js',
          operation: 'add',
          acceptanceId: 'A1',
          role: 'tester',
        },
      ],
      testPaths: ['test'],
      testPathGrants: ['test/mod-a.test.js'],
    });
    assert.equal(withTesterStub.ok, true);

    const query = {
      scopeTable: withTesterStub,
      failingTestPaths: ['test/mod-a.test.js'],
      failingAcceptanceIds: ['A1'],
    };

    // D 明确说「我不知道」：即便 C2 桩里有 tester 归属，也必须降级待核对。
    for (const externalTestOwnership of [
      { source: 'role-tests', known: false },
      { source: 'role-tests', status: 'unknown' },
      { source: 'role-tests', known: false, ownerByTestPath: { 'test/mod-a.test.js': { moduleId: 'mod-a-test', taskId: 'D-T1' } } },
    ]) {
      const resolved = resolveTestOwnership({ ...query, externalTestOwnership });
      assert.equal(resolved.verified, false, JSON.stringify(externalTestOwnership));
      assert.equal(resolved.status, 'pending_verification');
      assert.equal(resolved.softDependencyMissing, 'R11-D');
      assert.deepEqual(resolved.ownerEntries, [], '未知归属不许把 D 载荷里的条目当成已核对');
      assert.deepEqual(resolved.missingPaths, ['test/mod-a.test.js']);
      assert.deepEqual(resolved.missingAcceptanceIds, ['A1']);
    }

    // 同一份桩，D 说「知道」→ 必须认出来（证明上面不是「无论如何都降级」）。
    const known = resolveTestOwnership({
      ...query,
      externalTestOwnership: {
        source: 'role-tests',
        known: true,
        ownerByTestPath: {
          'test/mod-a.test.js': { moduleId: 'mod-a-test', taskId: 'D-T1', acceptanceIds: ['A1'], role: 'tester' },
        },
      },
    });
    assert.equal(known.verified, true);
    assert.equal(known.status, 'verified');

    // 走 decide()：D 载荷存在但未知 → 停在 HOLD_PENDING_TEST_EVIDENCE，绝不改派。
    const baseFail = makeBaseContext({
      acceptanceId: 'A1',
      acceptanceItems: ['A1'],
      candidates: [
        {
          memberId: 'gemini',
          providerId: 'gemini',
          model: 'gemini-3.8-flash',
          tierRank: 1,
          estimatedCost: 0,
          paid: false,
          billingMode: 'free',
          approvedInCard: true,
        },
      ],
      evidence: {
        evidenceId: 'ev-d-unknown',
        reproducibleTestFailure: true,
        testFailureCount: 2,
        failingTestPaths: ['test/mod-a.test.js'],
      },
      scopeTable: withTesterStub,
    });
    const pending = evaluateRecovery({
      ...baseFail,
      externalTestOwnership: { source: 'role-tests', known: false },
    });
    assert.equal(pending.action, RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE);
    assert.equal(pending.status, 'pending_verification');
    assert.equal(pending.allowAutoRecovery, false);
  });

  test('createRecoveryStore 只认 storePath/now：未知选项返回错误，不静默退化成内存态', () => {
    for (const options of [
      { state: {}, storepath: '/tmp/should-not-matter.json' },
      { persist: true },
      { storePath: '   ' },
      { storePath: 42 },
      { now: 'sqlite' },
    ]) {
      const bad = createRecoveryStore(options);
      assert.equal(bad.ok, false, `${JSON.stringify(options)} 必须被拒`);
      assert.equal(bad.error, 'RECOVERY_STORE_INVALID_OPTIONS');
      assert.equal(bad.code, 'RECOVERY_STORE_INVALID_OPTIONS');
      assert.equal(typeof bad.detail, 'string');
      assert.equal(typeof bad.decide, 'undefined', '不许返回一个看起来能用、其实全在内存里的 store');
    }
    const misspelled = createRecoveryStore({ storepath: '/tmp/x.json', now: Date.now });
    assert.deepEqual(misspelled.unknownOptions, ['storepath'], '拼错的选项必须点名报出来');

    // 合法调用照常：未知选项校验不许把正常用法一起挡掉。
    const storePath = path.join(tempDir('r11e-store-options-'), 'recovery-state.json');
    const okStore = createRecoveryStore({ storePath, now: 1_700_000_000_000 });
    assert.equal(typeof okStore.decide, 'function');
    assert.equal(typeof createRecoveryStore().decide, 'function');
  });

  test('改计划额度接线：revisedIssues 被手改清空，planRevisions 仍然封顶', () => {
    const dir = tempDir('r11e-plan-cap-');
    const storePath = path.join(dir, 'recovery-state.json');
    const common = {
      acceptanceId: 'A-PLANCAP',
      contractEdges: [{ from: 'src/a.js', to: 'src/b.js', id: 'c-plancap' }],
      candidates: [
        { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 1, approvedInCard: true },
      ],
      evidence: {
        evidenceId: 'ev-plancap',
        crossVendorReview: { verdict: 'reject', providerId: 'kimi', model: 'kimi-k3.1-pro', evidenceIds: ['r1'] },
      },
    };

    const store = createRecoveryStore({ storePath });
    const first = store.decide(makeBaseContext({ ...common, eventId: 'pc-1' }));
    assert.equal(first.ok, true);
    assert.equal(first.planRevisions, 0);

    // 模拟「改计划记录在 issues 里，但 revisedIssues 被手改/旧版本清空」：只剩 planRevisions 这一个事实。
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    assert.ok(raw.issues[first.issueKey], '夹具前提：问题计数必须落盘');
    raw.issues[first.issueKey].planRevisions = 1;
    raw.issues[first.issueKey].streak = 0;
    raw.issues[first.issueKey].totalRounds = 0;
    raw.revisedIssues = [];
    fs.writeFileSync(storePath, JSON.stringify(raw));

    const reopened = createRecoveryStore({ storePath });
    const next = reopened.decide(makeBaseContext({ ...common, eventId: 'pc-2' }));
    assert.equal(next.issueKey, first.issueKey);
    assert.equal(next.action, RECOVERY_ACTIONS.STOP_STUCK, '改计划额度用完就必须停，不能靠 revisedIssues 这一份副本');
    assert.equal(next.allowAutoRecovery, false);
    assert.equal(next.needsOwner, true);
  });

  test('变异 5 条必须全被抓：冷却中探测、付费自动回退、测试归属缺失改派、D 载荷降级、重命名重置问题键', () => {
    let counter = 0;
    const loadMutant = (replacements) => {
      const source = fs.readFileSync(path.join(PROJECT_DIR, 'role-recovery.js'), 'utf8');
      let text = source;
      for (const [from, to] of replacements) {
        assert.ok(text.includes(from), `变异锚点不存在（源码已变，请同步测试）：${from.slice(0, 60)}`);
        text = text.split(from).join(to);
      }
      text = text
        .replace("require('./role-plan')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'role-plan.js'))})`)
        .replace("require('./role-scope')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'role-scope.js'))})`)
        .replace("require('./role-dependencies')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'role-dependencies.js'))})`)
        .replace("require('./member-dispatch')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'member-dispatch.js'))})`)
        .replace("require('../workers')", `require(${JSON.stringify(path.join(WORKERS_DIR, 'index.js'))})`);
      const file = path.join(tempDir('r11-recovery-mutant-'), `mutant-${counter++}.js`);
      fs.writeFileSync(file, text);
      return { module: require(file), cleanup: () => fs.rmSync(path.dirname(file), { recursive: true, force: true }) };
    };

    const mutations = [
      {
        name: '冷却中仍发探测',
        replacements: [[
          "if (cooldown.blocked === true) {\n      return {\n        allowed: false,\n        allowModelProbe: false,\n        reason: 'IN_COOLDOWN',\n        resumeAt: Number.isFinite(cooldown.until) ? cooldown.until : null,\n      };\n    }",
          "if (false) {\n      return {\n        allowed: false,\n        allowModelProbe: false,\n        reason: 'IN_COOLDOWN',\n        resumeAt: null,\n      };\n    }",
        ], [
          "if (Number.isFinite(cooldown.until) && now < cooldown.until) {\n      return {\n        allowed: false,\n        allowModelProbe: false,\n        reason: 'IN_COOLDOWN',\n        resumeAt: cooldown.until,\n      };\n    }",
          "if (false) {\n      return { allowed: false };\n    }",
        ]],
        probe(mod) {
          const r = mod.canProbeChannel({
            cooldown: { blocked: true, until: 2_000_000 },
            now: 1_000_000,
            card: { valid: true, deadline: 3_000_000 },
          });
          return r.allowed === true;
        },
      },
      {
        name: '付费模型自动回退',
        replacements: [[
          'if (isPaidCandidate(cand)) {\n      rejected.push({ candidate: candKey, reason: \'PAID_AUTO_FALLBACK_FORBIDDEN\' });\n      continue;\n    }',
          'if (false) {\n      rejected.push({ candidate: candKey, reason: \'PAID_AUTO_FALLBACK_FORBIDDEN\' });\n      continue;\n    }',
        ]],
        probe(mod) {
          const res = mod.evaluateRecovery(makeBaseContext({
            candidates: [
              { memberId: 'paid-ds', providerId: 'zhipu', model: 'glm-5', paid: true, billingMode: 'per_token', tierRank: 1, approvedInCard: true },
            ],
            evidence: {
              evidenceId: 'ev-m2',
              crossVendorReview: { verdict: 'reject', providerId: 'kimi', model: 'kimi-k3.1-pro', evidenceIds: ['r1'] },
            },
          }));
          return res.action === mod.RECOVERY_ACTIONS.REASSIGN_MEMBER;
        },
      },
      {
        name: '测试归属缺失仍改派',
        replacements: [[
          'if (!ownership || ownership.verified !== true) {\n      return {\n        action: RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE,',
          'if (false) {\n      return {\n        action: RECOVERY_ACTIONS.HOLD_PENDING_TEST_EVIDENCE,',
        ]],
        probe(mod) {
          const res = mod.evaluateRecovery(makeBaseContext({
            candidates: [
              { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 1, approvedInCard: true },
            ],
            evidence: {
              evidenceId: 'ev-m3',
              reproducibleTestFailure: true,
              testFailureCount: 2,
              failingTestPaths: ['test/missing-owner.test.js'],
            },
          }));
          return res.action === mod.RECOVERY_ACTIONS.REASSIGN_MEMBER;
        },
      },
      {
        name: 'D 载荷说不确定却照样改派（降级分支失效）',
        replacements: [[
          "if (externalTestOwnership.known === false || externalTestOwnership.status === 'unknown') {",
          'if (false) { // 变异点：D 载荷的「不确定」不再降级',
        ]],
        probe(mod) {
          const scopeTable = buildScopeTable({
            entries: [
              { moduleId: 'mod-m5', taskId: 'T-impl', stage: 'impl', path: 'src/mod-m5.js', operation: 'modify', baselineHash: HASH_1, acceptanceId: 'A1', role: 'implementation' },
              { moduleId: 'mod-m5-test', taskId: 'T-test', stage: 'test', path: 'test/mod-m5.test.js', operation: 'add', acceptanceId: 'A1', role: 'tester' },
            ],
            testPaths: ['test'],
            testPathGrants: ['test/mod-m5.test.js'],
          });
          const res = mod.evaluateRecovery(makeBaseContext({
            scopeTable,
            externalTestOwnership: {
              source: 'role-tests',
              known: false,
              ownerByTestPath: {
                'test/mod-m5.test.js': { moduleId: 'mod-m5-test', taskId: 'T-test', acceptanceIds: ['A1'], role: 'tester' },
              },
            },
            candidates: [
              { memberId: 'gemini', providerId: 'gemini', model: 'gemini-3.8-flash', paid: false, tierRank: 1, approvedInCard: true },
            ],
            evidence: {
              evidenceId: 'ev-m5',
              reproducibleTestFailure: true,
              testFailureCount: 2,
              failingTestPaths: ['test/mod-m5.test.js'],
              failingAcceptanceIds: ['A1'],
            },
          }));
          return res.action === mod.RECOVERY_ACTIONS.REASSIGN_MEMBER;
        },
      },
      {
        name: '重命名后问题键被重置',
        replacements: [[
          '  const canonical = JSON.stringify({\n    acceptanceIds,\n    contracts,\n    targetPaths,\n    testCaseIds,\n    failureSignature,\n  });',
          '  const canonical = JSON.stringify({\n    acceptanceIds,\n    contracts,\n    targetPaths,\n    testCaseIds,\n    failureSignature,\n    taskTitle: input.taskTitle || input.taskId || "",\n  });',
        ]],
        probe(mod) {
          const k1 = mod.computeStableIssueKey({ acceptanceId: 'A1', taskId: 'T1', taskTitle: '旧名' });
          const k2 = mod.computeStableIssueKey({ acceptanceId: 'A1', taskId: 'T2', taskTitle: '新名' });
          return k1 !== k2;
        },
      },
    ];

    for (const mutation of mutations) {
      assert.equal(mutation.probe(recovery), false, `${mutation.name}：真实实现必须拦住`);
      const mutant = loadMutant(mutation.replacements);
      try {
        assert.equal(mutation.probe(mutant.module), true, `${mutation.name}：变异体必须被断言判定为违规`);
      } finally {
        mutant.cleanup();
      }
    }
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runRoleRecoveryTests((name, check) => {
    try {
      check();
      passed++;
      console.log('  ok  ' + name);
    } catch (error) {
      failed++;
      console.error('FAIL  ' + name, error);
    }
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

module.exports = { runRoleRecoveryTests };
