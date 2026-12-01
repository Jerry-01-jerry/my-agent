'use strict';

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');

const admission = require('../project/role-admission');
const roleRun = require('../project/role-run');
const roleDeps = require('../project/role-dependencies');
const roleScope = require('../project/role-scope');
const roleTests = require('../project/role-tests');
const roleIntegration = require('../project/role-integration');
const roleProcTime = require('../project/role-proc-time');
const rolePlan = require('../project/role-plan');
const roleExecution = require('../project/role-execution');
const roleHostEvidence = require('../project/role-host-evidence');
const { createFolderRegistry } = require('../project/files');
const { createSnapshot } = require('../project/snapshot');
const { openBudgetLedger } = require('../project/leader-budget');


// R11-I4F ②：选角 + 逐成员实装证据的夹具。三件工具、三种家族，工具的验收指纹由
// 准入模块现算，保证与 verifySelectedAdapters 读的是同一套算法。
function roleAdapterEvidenceFixture() {
  const toolIds = ['codex-cli', 'ds-cli', 'kimi-cli'];
  const adapters = {};
  const installed = {};
  for (const toolId of toolIds) {
    const fp = admission.computeAdapterFingerprint({
      toolId,
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      binaryDigest: `bin-${toolId}`,
    });
    adapters[toolId] = {
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      acceptanceFingerprint: fp,
      enabled: true,
    };
    installed[toolId] = {
      installed: true,
      toolId,
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      acceptanceFingerprint: fp,
    };
  }
  return {
    vendorSelection: {
      selection: {
        writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai' }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat', family: 'deepseek' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2', family: 'kimi' }],
      },
      registryEntries: [
        { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
        { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
        { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
      ],
    },
    adapterEvidence: {
      registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters },
      installedAdapters: installed,
      requiredAdapters: toolIds.map((toolId) => ({
        toolId,
        requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE,
      })),
      catalogs: [
        { toolId: 'codex-cli', model: 'gpt-5', family: 'openai' },
        { toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' },
        { toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' },
      ],
      modelSelection: {
        writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
        testers: [{ roleId: 't1', toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' }],
        reviewers: [{ roleId: 'r1', toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' }],
      },
    },
  };
}

function defaultTrustedProposal(dir) {
  // R11-I1G ①：夹具也只交证据，由控制器统一复算——摘要入口不再能绕开分类器。
  // 建一棵最小的真实树：src 下三个模块文件，写入路径都能落到模块归属里。
  const files = {
    'src/a.js': 'module.exports = 1;\n',
    'src/b.js': 'module.exports = 2;\n',
    'src/shared.js': 'module.exports = {};\n',
  };
  const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return {
    evidence: {
      baselineFiles: Object.entries(files).map(([rel, content]) => ({ path: rel, sha256: sha(content) })),
      dependencyGraph: roleDeps.buildDependencyGraph({ root: dir, entries: ['src/a.js', 'src/b.js'] }),
      adapter: rolePlan.createDefaultNodeAdapter({
        modules: [{ id: 'mod-src', dir: 'src', entries: ['src/a.js', 'src/b.js', 'src/shared.js'], kind: 'lib' }],
        // 夹具树是临时目录，写入路径不保证都落在 src 下；任何代码文件都归到同一模块，
        // 让分类器只考「能否核实归属」，不因夹具路径制造 unowned-path。
        resolveModule: (relPath) => (/\.[a-z0-9]+$/i.test(relPath) ? { id: 'mod-src', kind: 'lib' } : null),
      }),
      testFingerprint: { supportedCommand: true, command: 'node test', fingerprint: 'sha256-r11-i1g-fixture' },
      acceptanceItems: [],
      aliases: {},
    },
    // R11-I4F ②：批准侧现在要求选角与实装两组证据齐全，默认夹具就按真链路各交一份。
    ...roleAdapterEvidenceFixture(),
  };
}

function defaultDispatchEvidence(req = {}) {
  return {
    spaceId: req.spaceId ?? null,
    planId: req.planId ?? null,
    revision: req.revision ?? null,
    bindingEpoch: req.bindingEpoch ?? null,
    modeRevision: req.modeRevision ?? null,
    dispatchAllowed: true,
    needsCompletion: false,
    policyVersion: 'r11-i1-test',
    tier: 'architecture',
    fastTrackKind: null,
  };
}

async function runRoleRunTests(test) {
  // R11-I5A：执行编排补测独立成文件，随本套件一起跑（unit.js 的注册表不在本轮改动范围）。
  await require('./r11-role-execution').runRoleExecutionTests(test);
  // R11-HV2F：一句话草稿单次确认直通分工、默认适配器可启动、无 model 回显照常成功、合并基线口径一致。
  await require('./r11-hv2f').runR11Hv2fTests(test);
  const tempDirs = [];
  function makeTemp(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeValidAdmissionFixture(dir, overrides = {}) {
    const reportPath = path.join(dir, 'acceptance-report.md');
    const reportContent = '# R11-H 验收报告\n测试全量通过，指纹一致。\n';
    fs.writeFileSync(reportPath, reportContent, 'utf8');
    const reportSha = admission.computeSha256(reportContent);

    const recordPath = path.join(dir, 'role-split-enabled.json');
    const record = {
      schemaVersion: admission.ADMISSION_SCHEMA_VERSION,
      enabled: true,
      implVersion: admission.ROLE_SPLIT_IMPL_VERSION,
      acceptanceReportSha256: reportSha,
      acceptanceReportPath: reportPath,
      ...(overrides.record || {}),
    };
    fs.writeFileSync(recordPath, JSON.stringify(record, null, 2), 'utf8');

    const cliFp = admission.computeAdapterFingerprint({
      toolId: 'codex-cli',
      toolVersion: '2.1.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      binaryDigest: 'bin-codex-210',
    });
    const fileToolFp = admission.computeAdapterFingerprint({
      toolId: 'host-file-tool',
      toolVersion: '1.4.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
      binaryDigest: 'bin-file-140',
    });
    const testerFp = admission.computeAdapterFingerprint({
      toolId: 'role-test-adapter',
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
      binaryDigest: 'bin-tester-100',
    });

    const registryPath = path.join(dir, 'adapter-registry.json');
    const registry = {
      schemaVersion: admission.ADMISSION_SCHEMA_VERSION,
      adapters: {
        'codex-cli': {
          toolVersion: '2.1.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
          acceptanceFingerprint: cliFp,
          enabled: true,
        },
        'host-file-tool': {
          toolVersion: '1.4.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
          acceptanceFingerprint: fileToolFp,
          enabled: true,
        },
        'role-test-adapter': {
          toolVersion: '1.0.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
          acceptanceFingerprint: testerFp,
          enabled: true,
        },
        ...(overrides.registryAdapters || {}),
      },
    };
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');

    const installedAdapters = {
      'codex-cli': {
        installed: true,
        toolId: 'codex-cli',
        toolVersion: '2.1.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: cliFp,
      },
      'host-file-tool': {
        installed: true,
        toolId: 'host-file-tool',
        toolVersion: '1.4.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
        acceptanceFingerprint: fileToolFp,
      },
      'role-test-adapter': {
        installed: true,
        toolId: 'role-test-adapter',
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
        acceptanceFingerprint: testerFp,
      },
      ...(overrides.installedAdapters || {}),
    };

    const acceptanceManifest = overrides.acceptanceManifest || {
      [admission.ROLE_SPLIT_IMPL_VERSION]: { approvedReportSha256: reportSha },
    };

    return {
      reportPath,
      reportSha,
      recordPath,
      registryPath,
      installedAdapters,
      acceptanceManifest,
      requiredAdapters: overrides.requiredAdapters || [
        { toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE },
        { toolId: 'host-file-tool', requiredCapability: admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE },
        { toolId: 'role-test-adapter', requiredCapability: admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL },
      ],
    };
  }

  function makeVendorPool() {
    return [
      { id: 'openai', family: 'openai' },
      { id: 'deepseek', family: 'deepseek' },
      { id: 'kimi', family: 'moonshot' },
      { id: 'qoder', family: 'alibaba' },
    ];
  }

  function loadRoleRunMutant(replacements, targetRelPath = 'role-run.js') {
    const projectDir = path.join(__dirname, '..', 'project');
    const sourcePath = path.join(projectDir, targetRelPath);
    const original = fs.readFileSync(sourcePath, 'utf8');
    let mutated = original;
    for (const [from, to] of replacements) {
      assert.ok(mutated.includes(from), `变异锚点缺失（${targetRelPath}）：${from.slice(0, 70)}`);
      mutated = mutated.split(from).join(to);
    }
    const mod = new Module(`mutant:${targetRelPath}:${Date.now()}:${Math.random()}`);
    mod.filename = sourcePath;
    mod.paths = Module._nodeModulePaths(projectDir);
    mod._compile(mutated, sourcePath);
    return mod.exports;
  }

  // ── 1. 准入与适配器注册表全边界 ────────────────────────────────────
  await test('准入控制：生产默认清单为空必关；缺失/损坏/未知版本/开关关/版本失配/散列篡改全部拒派', () => {
    const dir = makeTemp('r11g2-adm-');
    const fix = makeValidAdmissionFixture(dir);

    // 生产默认清单为空 → 即使记录存在也必须关
    const prodVerdict = admission.evaluateRoleSplitAdmission({
      autonomyEventsV2: true,
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
    });
    assert.equal(prodVerdict.ok, false);
    assert.equal(prodVerdict.code, admission.ADMISSION_ERRORS.ACCEPTANCE_MANIFEST_MISSING);

    // 合成验收清单放行
    const okVerdict = admission.evaluateRoleSplitAdmission({
      autonomyEventsV2: true,
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      acceptanceManifest: fix.acceptanceManifest,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
    });
    assert.equal(okVerdict.ok, true);

    // autonomyEventsV2 关
    const noV2 = admission.evaluateRoleSplitAdmission({
      autonomyEventsV2: false,
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      acceptanceManifest: fix.acceptanceManifest,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
    });
    assert.equal(noV2.code, admission.ADMISSION_ERRORS.AUTONOMY_V2_DISABLED);

    // 记录缺失 / 损坏 / 未知版本 / enabled:false / implVersion 失配 / 报告被篡改
    assert.equal(
      admission.evaluateRoleSplitAdmission({
        autonomyEventsV2: true,
        recordPath: path.join(dir, 'missing.json'),
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }).code,
      admission.ADMISSION_ERRORS.ADMISSION_RECORD_MISSING
    );

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{bad json', 'utf8');
    assert.equal(
      admission.evaluateRoleSplitAdmission({
        autonomyEventsV2: true,
        recordPath: corruptPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }).code,
      admission.ADMISSION_ERRORS.ADMISSION_RECORD_CORRUPT
    );

    const unknownVerPath = path.join(dir, 'unknown-ver.json');
    fs.writeFileSync(unknownVerPath, JSON.stringify({ schemaVersion: 99, enabled: true }), 'utf8');
    assert.equal(
      admission.evaluateRoleSplitAdmission({
        autonomyEventsV2: true,
        recordPath: unknownVerPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }).code,
      admission.ADMISSION_ERRORS.ADMISSION_RECORD_UNSUPPORTED_VERSION
    );

    const mismatchImplPath = path.join(dir, 'mismatch-impl.json');
    fs.writeFileSync(mismatchImplPath, JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      implVersion: 'r11-role-split-v0',
      acceptanceReportSha256: fix.reportSha,
      acceptanceReportPath: fix.reportPath,
    }), 'utf8');
    assert.equal(
      admission.evaluateRoleSplitAdmission({
        autonomyEventsV2: true,
        recordPath: mismatchImplPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }).code,
      admission.ADMISSION_ERRORS.IMPL_VERSION_MISMATCH
    );

    // 篡改归档验收报告字节 → 立即关闭
    fs.writeFileSync(fix.reportPath, '# 被篡改的报告\n', 'utf8');
    assert.equal(
      admission.evaluateRoleSplitAdmission({
        autonomyEventsV2: true,
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }).code,
      admission.ADMISSION_ERRORS.ACCEPTANCE_REPORT_HASH_MISMATCH
    );

    // IPC/renderer 写准入一律拒
    assert.equal(admission.rejectUntrustedAdmissionWrite('renderer').code, admission.ADMISSION_ERRORS.IPC_WRITE_FORBIDDEN);
  });

  await test('适配器注册表校验：工具未登记、未安装、版本变化、能力不匹配、指纹变化、重启后重验全部拒派', () => {
    const dir = makeTemp('r11g2-adapter-');
    const fix = makeValidAdmissionFixture(dir);

    let liveInstalled = structuredClone(fix.installedAdapters);
    const gate = admission.createAdmissionGate(() => ({
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      acceptanceManifest: fix.acceptanceManifest,
      getInstalledAdapters: () => liveInstalled,
      requiredAdapters: fix.requiredAdapters,
    }));

    assert.equal(gate.evaluate({ autonomyEventsV2: true }).ok, true);

    // 适配器版本变化（即使指纹没动也要抓）
    liveInstalled['codex-cli'].toolVersion = '2.2.0';
    assert.equal(
      gate.evaluate({ autonomyEventsV2: true }).code,
      admission.ADMISSION_ERRORS.ADAPTER_VERSION_MISMATCH
    );
    liveInstalled['codex-cli'].toolVersion = '2.1.0';

    // 适配器指纹变化
    liveInstalled['host-file-tool'].acceptanceFingerprint = 'f'.repeat(64);
    assert.equal(
      gate.evaluate({ autonomyEventsV2: true }).code,
      admission.ADMISSION_ERRORS.ADAPTER_FINGERPRINT_MISMATCH
    );
    liveInstalled['host-file-tool'] = structuredClone(fix.installedAdapters['host-file-tool']);

    // 能力不匹配（CLI 适配器冒充写前拦截能力）
    assert.equal(
      gate.evaluate({
        autonomyEventsV2: true,
        requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE }],
      }).code,
      admission.ADMISSION_ERRORS.ADAPTER_CAPABILITY_MISMATCH
    );

    // 模拟重启：新建 gate 实例、注册表删掉一个工具 → 立即拒派
    const regObj = JSON.parse(fs.readFileSync(fix.registryPath, 'utf8'));
    delete regObj.adapters['role-test-adapter'];
    fs.writeFileSync(fix.registryPath, JSON.stringify(regObj), 'utf8');
    const restartedGate = admission.createAdmissionGate(() => ({
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      acceptanceManifest: fix.acceptanceManifest,
      getInstalledAdapters: () => liveInstalled,
      requiredAdapters: fix.requiredAdapters,
    }));
    assert.equal(
      restartedGate.evaluate({ autonomyEventsV2: true }).code,
      admission.ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED
    );
  });

  // ── 2. 三种模式、无卡零执行、IPC 防伪造、双预算并发 ────────────────
  await test('模式与无卡保护：auto/group 允许、independent 拒派；无批准卡零执行；IPC 伪造预算/准入字段被拒', () => {
    const dir = makeTemp('r11g2-ctrl-');
    const fix = makeValidAdmissionFixture(dir);
    let currentMode = { mode: 'auto', modeRevision: 0 };
    const binding = { spaceId: 'sp1', folderId: 'fld-1', bindingEpoch: 1, realPath: dir };

    const ctrl = roleRun.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp1',
      getBinding: () => binding,
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => currentMode,
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });

    // IPC 伪造预算/准入/回执字段一律拒绝
    for (const badField of ['budget', 'maxCalls', 'paidGrants', 'roleSplitEnabled', 'actor', 'mergeReceipt']) {
      const forged = ctrl.proposePlan({ goal: '实现模块', [badField]: { hacked: true } });
      assert.equal(forged.ok, false);
      assert.equal(forged.code, 'FORBIDDEN_PAYLOAD_FIELD');
    }

    // auto 模式提案成功
    const pAuto = ctrl.proposePlan({ goal: 'auto 下分工', tasks: [{ taskId: 't1' }] });
    assert.equal(pAuto.ok, true, JSON.stringify(pAuto));
    assert.ok(pAuto.card.budget.acceptanceReserve.calls >= 2);

    // group 模式提案成功（先切换模式，旧卡必须作废）
    currentMode = { mode: 'group', modeRevision: 1 };
    ctrl.invalidatePendingOnModeChange('group', 1);
    const staleApprove = ctrl.approvePlan(
      { planId: pAuto.card.planId, revision: pAuto.card.revision, expectedModeRevision: 0 },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(staleApprove.ok, false);
    assert.equal(staleApprove.code, 'STALE_REVISION');

    const pGroup = ctrl.proposePlan({ goal: 'group 下分工', tasks: [{ taskId: 't1' }] });
    assert.equal(pGroup.ok, true);

    // 未经 owner 批准禁止 approvePlan；无卡时禁止 stageMergeCard
    const nonOwner = ctrl.approvePlan({ planId: pGroup.card.planId, revision: 1 }, { role: 'leader', id: 'l' });
    assert.equal(nonOwner.ok, false);
    assert.equal(nonOwner.code, 'INVALID_ACTOR');
    assert.equal(ctrl.stageMergeCard({}).code, 'NO_ACTIVE_PLAN');

    // independent 模式彻底禁止分工
    currentMode = { mode: 'independent', modeRevision: 2 };
    ctrl.invalidatePendingOnModeChange('independent', 2);
    const pIndep = ctrl.proposePlan({ goal: '独立模式试图分工' });
    assert.equal(pIndep.ok, false);
    assert.equal(pIndep.code, 'MODE_FORBIDS_ROLE_SPLIT');
  });

  await test('双预算并发：2 个并行写手共享同一张卡账本，必需验收次数不可被写手借用', async () => {
    const dir = makeTemp('r11g2-budget-');
    const budget = roleRun.buildRoleSplitCardBudget({
      estimatedCalls: 4,
      maxCalls: 4,
      testerCalls: 1,
      finalReviewCalls: 1,
    });
    assert.equal(budget.acceptanceReserve.calls, 2, '盲测 1 次 + 复核 1 次 = 2 次必需验收预留');

    const ledgerDir = path.join(dir, 'ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    const ledger = openBudgetLedger({
      spaceId: 'sp-b',
      runId: 'run-b',
      dataDir: ledgerDir,
      card: {
        cardId: 'rs-card-1',
        cardVersion: 2,
        budget,
        paidGrants: [],
        deadline: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    // 两个并行写手同时预留（各占 1 次，共 2 次；剩余 2 次为必需验收预留）
    const [w1, w2] = await Promise.all([
      ledger.reserve({ reservationId: 'w1', purpose: 'work', provider: 'openai', model: 'codex-cli' }),
      ledger.reserve({ reservationId: 'w2', purpose: 'work', provider: 'openai', model: 'codex-cli' }),
    ]);
    assert.equal(w1.ok, true);
    assert.equal(w2.ok, true);

    // 第 3 个工作调用试图借用必需验收预留 → 必须被拒
    const w3 = await ledger.reserve({ reservationId: 'w3', purpose: 'work', provider: 'openai', model: 'codex-cli' });
    assert.equal(w3.ok, false);
    assert.equal(w3.error, 'CALL_BUDGET_EXCEEDED');

    // 而标注 isAcceptance: true 的盲测与复核仍可正常消耗预留
    const tCall = await ledger.reserve({
      reservationId: 'tester-1',
      purpose: 'acceptance_test_generation',
      provider: 'openai',
      model: 'codex-cli',
      isAcceptance: true,
    });
    const rCall = await ledger.reserve({
      reservationId: 'review-1',
      purpose: 'final_review',
      provider: 'openai',
      model: 'codex-cli',
      isAcceptance: true,
    });
    assert.equal(tCall.ok, true);
    assert.equal(rCall.ok, true);
  });

  // ── 3. C2 两层写防线与 C1 新边冲突重排 + 差额卡 ──────────────────
  await test('C2 两层写防线：文件工具按能力准入与写前租约拦截；CLI 写手由冻结复算拦截（真实目录零修改）', () => {
    const dir = makeTemp('r11g2-c2-');
    const fix = makeValidAdmissionFixture(dir);
    const adm = admission.evaluateRoleSplitAdmission({
      autonomyEventsV2: true,
      recordPath: fix.recordPath,
      registryPath: fix.registryPath,
      acceptanceManifest: fix.acceptanceManifest,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
    });
    assert.equal(adm.ok, true);

    const baselineDir = path.join(dir, 'baseline');
    const candidateDir = path.join(dir, 'candidate');
    fs.mkdirSync(path.join(baselineDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(baselineDir, 'src', 'a.js'), 'exports.a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(baselineDir, 'src', 'b.js'), 'exports.b = 1;\n', 'utf8');
    fs.cpSync(baselineDir, candidateDir, { recursive: true });

    const table = roleScope.buildScopeTable({
      root: baselineDir,
      stageOrder: ['s1'],
      entries: [
        { moduleId: 'mA', taskId: 'tA', stage: 's1', role: 'implementation', path: 'src/a.js', operation: 'modify', baselineHash: roleIntegration.sha256Text('exports.a = 1;\n'), acceptanceId: 'A1' },
      ],
    });
    assert.equal(table.ok, true, JSON.stringify(table));

    const candReg = createFolderRegistry({ appRoot: path.join(__dirname, '..') }).bind(candidateDir);
    assert.equal(candReg.ok, true, JSON.stringify(candReg));
    const candBinding = candReg.binding;

    const ledger = roleScope.createLeaseLedger({ storePath: path.join(dir, 'leases.json') });
    assert.equal(ledger.openRun({ runId: 'run-1', bindingId: candBinding.folderId }).ok, true);
    const granted = ledger.grant({
      runId: 'run-1',
      stage: 's1',
      taskId: 'tA',
      role: 'implementation',
      paths: [{ path: 'src/a.js', operation: 'modify', baselineHash: roleIntegration.sha256Text('exports.a = 1;\n') }],
    });
    assert.equal(granted.ok, true, JSON.stringify(granted));

    // 仅 CLI 能力的适配器不能获取文件写工具
    const deniedTool = roleRun.createAdmittedFileToolWriter({
      admissionResult: adm,
      toolId: 'codex-cli',
      binding: candBinding,
      leaseLedger: ledger,
      leaseId: granted.lease.leaseId,
      generation: granted.lease.generation,
      stage: 's1',
      allowedPaths: ['src/a.js'],
    });
    assert.equal(deniedTool.ok, false);
    assert.equal(deniedTool.code, 'ADAPTER_CAPABILITY_MISMATCH');

    // 已验收 FILE_TOOL_PREWRITE_GATE 能力的文件工具写手：写前拦截越界路径 src/b.js，并关闭租约
    const admittedTool = roleRun.createAdmittedFileToolWriter({
      admissionResult: adm,
      toolId: 'host-file-tool',
      binding: candBinding,
      leaseLedger: ledger,
      leaseId: granted.lease.leaseId,
      generation: granted.lease.generation,
      stage: 's1',
      allowedPaths: ['src/a.js'],
    });
    assert.equal(admittedTool.ok, true);
    const oobWrite = admittedTool.handler.invoke('replace', {
      path: 'src/b.js',
      expectedSha256: roleIntegration.sha256Text('exports.b = 1;\n'),
      content: 'hacked\n',
    });
    assert.equal(oobWrite.ok, false);
    assert.equal(oobWrite.error, 'PATH_NOT_IN_SCOPE');
    assert.equal(fs.readFileSync(path.join(candidateDir, 'src', 'b.js'), 'utf8'), 'exports.b = 1;\n');

    // CLI 写手绕过工具直接写 src/b.js → 冻结复算（第一层硬保证）当场作废候选，真实基线零修改
    fs.writeFileSync(path.join(candidateDir, 'src', 'b.js'), 'cli-oob\n', 'utf8');
    const freezeCheck = roleRun.verifyFrozenCandidateScope({
      baselineDir,
      candidateDir,
      table,
      stage: 's1',
    });
    assert.equal(freezeCheck.ok, false);
    assert.equal(freezeCheck.mergeable, false);
    assert.equal(freezeCheck.roundAborted, true);
    assert.equal(fs.readFileSync(path.join(baselineDir, 'src', 'b.js'), 'utf8'), 'exports.b = 1;\n');
  });

  await test('C1 新边冲突重排与扩权差额卡：基线无冲突并行，冻结后新增依赖边触发废弃并行差异、串行重排并要求差额卡批准', () => {
    const dir = makeTemp('r11g2-c1-');
    const baseTree = path.join(dir, 'base');
    const candTree = path.join(dir, 'cand');
    fs.mkdirSync(path.join(baseTree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(baseTree, 'src', 'a.js'), 'exports.a = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(baseTree, 'src', 'b.js'), 'exports.b = () => 2;\n', 'utf8');
    fs.cpSync(baseTree, candTree, { recursive: true });
    // 候选树中 src/a.js 新增静态 require('./b')
    fs.writeFileSync(path.join(candTree, 'src', 'a.js'), "const b = require('./b'); exports.a = () => b.b();\n", 'utf8');

    const baseGraph = roleDeps.buildDependencyGraph({ root: baseTree, entries: ['src/a.js', 'src/b.js'], complete: true });
    const tasks = [
      { taskId: 'tB', stageIndex: 0, entries: ['src/b.js'], writes: ['src/b.js'], acceptanceId: 'A2' },
      { taskId: 'tA', stageIndex: 0, entries: ['src/a.js'], writes: ['src/a.js'], acceptanceId: 'A1' },
    ];
    const wavePlan = roleRun.planExecutionWaves({ tasks, dependencyGraph: baseGraph });
    assert.equal(wavePlan.ok, true);
    assert.equal(wavePlan.waves.length, 1, '基线无边冲突时同波并行（<=2）');
    assert.equal(wavePlan.waves[0].length, 2);

    const candGraph = roleDeps.buildDependencyGraph({ root: candTree, entries: ['src/a.js', 'src/b.js'], complete: true });
    // 1) 无扩权：仅检出新边 → 废弃并行差异、按稳定序串行重排
    const postNoExpand = roleRun.checkPostFreezeNewEdges({
      waveTasks: wavePlan.waves[0],
      baselineGraph: baseGraph,
      candidateGraph: candGraph,
      approvedPaths: ['src/a.js', 'src/b.js'],
      candidateActualPaths: ['src/a.js', 'src/b.js'],
    });
    assert.equal(postNoExpand.hasConflict, true);
    assert.equal(postNoExpand.discardParallelDiffs, true);
    assert.equal(postNoExpand.needsDeltaApproval, false);
    assert.deepEqual(postNoExpand.serialOrder.map((t) => t.taskId), ['tA', 'tB']);

    // 2) 需要扩权（新增写路径 src/c.js + 额外调用次数）→ 重做前必须先获差额卡批准
    const postExpand = roleRun.checkPostFreezeNewEdges({
      waveTasks: wavePlan.waves[0],
      baselineGraph: baseGraph,
      candidateGraph: candGraph,
      approvedPaths: ['src/a.js', 'src/b.js'],
      candidateActualPaths: ['src/a.js', 'src/b.js', 'src/c.js'],
      candidateExtraCalls: 1,
    });
    assert.equal(postExpand.hasConflict, true);
    assert.equal(postExpand.needsDeltaApproval, true);
    assert.deepEqual(postExpand.delta.addedPaths, ['src/c.js']);
    assert.equal(postExpand.delta.addedCalls, 1);
  });

  // ── 4. 盲测隔离 + D 归属接入 E + expectedSteps ──────────────────────
  await test('盲测隔离与 D→E 归因接线：测试员只见接口包/空工具集；externalTestOwnership 传给 E（严格遵守 STORE_OPTION_KEYS）', async () => {
    const dir = makeTemp('r11g2-de-');
    const root = path.join(dir, 'freeze');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    const entryCode = 'exports.add = (a, b) => a + b;\n';
    const secretMarker = 'SECRET_IMPLEMENTATION_TOKEN_XYZ';
    fs.writeFileSync(path.join(root, 'src', 'impl.js'), `// ${secretMarker}\n${entryCode}`, 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'public.js'), entryCode, 'utf8');

    const table = roleScope.buildScopeTable({
      root,
      stageOrder: ['s1'],
      entries: [
        { moduleId: 'mTest', taskId: 'tTest', stage: 's1', role: 'tester', path: 'test/add.test.js', operation: 'add', acceptanceId: 'A1' },
      ],
    });
    assert.equal(table.ok, true);

    const budget = roleRun.buildRoleSplitCardBudget({ estimatedCalls: 2, maxCalls: 2, testerCalls: 1, finalReviewCalls: 1 });
    const ledgerDir = path.join(dir, 'ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    const ledger = openBudgetLedger({
      spaceId: 'sp-de',
      runId: 'run-de',
      dataDir: ledgerDir,
      card: { cardId: 'c-de', cardVersion: 2, budget, paidGrants: [], deadline: new Date(Date.now() + 60_000).toISOString() },
    });

    let observedArgs = null;
    const testerRes = await roleRun.runBlindTesterPhase({
      packInput: {
        acceptanceIds: ['A1'],
        contracts: [{ id: 'C1', fromModule: 'caller', toModule: 'math', signature: { inputs: ['number', 'number'], output: 'number' } }],
        allowedTestPaths: ['test/add.test.js'],
        resolution: {
          stubs: [{ specifier: '../test-support/store-stub', path: 'test-support/store-stub.js', exports: ['readVal'] }],
          publicEntries: [{ specifier: '../src/public', path: 'src/public.js', exports: ['add'], contractId: 'C1' }],
          implementationPaths: ['src/impl.js'],
        },
      },
      root,
      table,
      stage: 's1',
      discovery: { frozen: true, discovered: ['test/add.test.js'] },
      session: { roleId: 'tester-1', vendor: 'deepseek', privateSessionId: 'priv-tester-1' },
      budgetLedger: ledger,
      testerProvider: 'openai',
      testerModel: 'codex-cli',
      invokeTester: async (req) => {
        observedArgs = req;
        // 确保测试员看不到实现内部标记或宿主真实路径
        assert.equal(req.tools.length, 0);
        assert.equal(req.history.length, 0);
        assert.equal(req.wire.includes(secretMarker), false);
        assert.equal(req.wire.includes(root), false);
        return {
          ok: true,
          files: [{
            path: 'test/add.test.js',
            acceptanceId: 'A1',
            cases: [{ id: 'case-1', name: 'adds two numbers', acceptanceId: 'A1', contractIds: ['C1'] }],
            source: [
              "const test = require('node:test');",
              "const assert = require('node:assert/strict');",
              "const { add } = require('../src/public');",
              "test('adds two numbers', () => { assert.equal(add(1, 2), 3); });",
              '',
            ].join('\n'),
          }],
        };
      },
    });
    assert.equal(testerRes.ok, true, JSON.stringify(testerRes));
    assert.ok(observedArgs);
    assert.equal(testerRes.externalTestOwnership.known, true);
    assert.equal(testerRes.externalTestOwnership.ownerByTestPath['test/add.test.js'].taskId, 'tTest');

    // D → E 接线：传入 verified externalTestOwnership，E 正常归因并改派；缺席/未知时停在 HOLD_PENDING_TEST_EVIDENCE
    const storePath = path.join(dir, 'recovery.json');
    const recVerified = roleRun.decideRoleRecovery({
      storePath,
      now: Date.now,
      eventId: 'ev-1',
      issueKey: 'issue-test-1',
      run: { round: 1, maxRounds: 5 },
      scopeTable: table,
      externalTestOwnership: testerRes.externalTestOwnership,
      evidence: {
        failingTestPaths: ['test/add.test.js'],
        failingAcceptanceIds: ['A1'],
        sameContract: true,
        reproducibleTestFailure: true,
        reproducedOnSameContract: true,
        testFailureCount: 2,
      },
      roleSelection: {
        current: { roleId: 'tTest', role: 'tester', vendor: 'deepseek', model: 'deepseek-flash', paid: false },
        writers: [{ roleId: 'w1', vendor: 'openai', family: 'openai' }],
        testers: [{ roleId: 'tTest', vendor: 'deepseek', family: 'deepseek' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi', family: 'moonshot' }],
        candidates: [{ roleId: 'tAlt', vendor: 'kimi', family: 'moonshot', model: 'kimi-k3.1-pro', paid: false }],
        vendorRegistry: makeVendorPool(),
      },
    });
    assert.equal(recVerified.ok, true, JSON.stringify(recVerified));
    assert.equal(recVerified.testOwnership.verified, true);
    assert.notEqual(recVerified.action, 'hold_pending_test_evidence');

    const recUnknown = roleRun.decideRoleRecovery({
      storePath: path.join(dir, 'recovery-unk.json'),
      now: Date.now,
      eventId: 'ev-2',
      issueKey: 'issue-test-2',
      run: { round: 1, maxRounds: 5 },
      scopeTable: table,
      externalTestOwnership: { known: false, status: 'unknown', ownerByTestPath: testerRes.externalTestOwnership.ownerByTestPath },
      evidence: {
        failingTestPaths: ['test/add.test.js'],
        failingAcceptanceIds: ['A1'],
        sameContract: true,
        reproducibleTestFailure: true,
        reproducedOnSameContract: true,
        testFailureCount: 2,
      },
    });
    assert.equal(recUnknown.action, 'hold_pending_test_evidence');
  });

  await test('FR P2-2 同树验证：verifyReleaseEvidence 显式传 expectedSteps 给 evaluateTestEvidence，缺步即 TESTS_PARTIAL', () => {
    const treeHash = roleIntegration.sha256Text('tree-v1');
    const reportBytes = 'review approved';
    const review = {
      verdict: 'approved',
      treeHash,
      reportBytes,
      digest: roleIntegration.sha256Text(reportBytes),
    };
    const partial = roleRun.verifyReleaseEvidence({
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      baselineTestCommand: 'npm test',
      approvedExtraSteps: 1,
      tests: {
        ok: true,
        ran: true,
        passed: true,
        exitCode: 0,
        treeHash,
        postTreeHash: treeHash,
        steps: [{ passed: true, exitCode: 0 }],
      },
      review,
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-1' }],
    });
    assert.equal(partial.releaseEligible, false);
    assert.equal(partial.expectedSteps, 2);
    assert.ok(partial.blockers.some((b) => b.code === 'TESTS_PARTIAL'));

    const full = roleRun.verifyReleaseEvidence({
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      baselineTestCommand: 'npm test',
      approvedExtraSteps: 1,
      tests: {
        ok: true,
        ran: true,
        passed: true,
        exitCode: 0,
        treeHash,
        postTreeHash: treeHash,
        steps: [{ passed: true, exitCode: 0 }, { passed: true, exitCode: 0 }],
      },
      review,
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-1' }],
    });
    assert.equal(full.releaseEligible, true, JSON.stringify(full));
  });

  // ── 5. 合并卡门禁、单飞发布、跨绑定隔离、锁码不重试、死进程锁恢复 ──
  await test('合并卡与跨绑定隔离：无合并回执零发布；两窗并发只发一次；不同绑定各自独立 journal/lock', async () => {
    const dir = makeTemp('r11g2-pub-');
    const b1 = { spaceId: 'sp1', folderId: 'fld-one', realPath: path.join(dir, 'p1') };
    const b2 = { spaceId: 'sp2', folderId: 'fld-two', realPath: path.join(dir, 'p2') };
    const c1 = roleRun.createBindingPublishCoordinator({ dataDir: dir, binding: b1 });
    const c2 = roleRun.createBindingPublishCoordinator({ dataDir: dir, binding: b2 });
    assert.notEqual(c1.journalPath, c2.journalPath);
    assert.notEqual(c1.lockPath, c2.lockPath);

    const mergeCard = roleRun.createMergeConfirmationCard({
      planCard: { planId: 'p1', revision: 1 },
      baselineTreeHash: roleIntegration.sha256Text('base'),
      finalTreeHash: roleIntegration.sha256Text('final'),
      ops: [{ op: 'add', relPath: 'src/x.js', beforeHash: null, afterHash: roleIntegration.sha256Text('x') }],
      spaceId: 'sp1',
      bindingEpoch: 1,
      modeRevision: 0,
    });

    // 无合并回执 → 零发布
    let applyCalls = 0;
    const noReceipt = await roleRun.publishWithMergeReceipt({
      coordinator: c1.coordinator,
      mergeCard,
      mergeReceipt: null,
      apply: async () => { applyCalls += 1; return { ok: true }; },
    });
    assert.equal(noReceipt.ok, false);
    assert.equal(noReceipt.published, false);
    assert.equal(noReceipt.code, 'MERGE_RECEIPT_REQUIRED');
    assert.equal(applyCalls, 0);

    // 有效回执两窗并发发布 → 只调一次 apply
    const receipt = {
      approved: true,
      actor: 'owner',
      mergeCardId: mergeCard.mergeCardId,
      mergeCardVersion: mergeCard.mergeCardVersion,
      baselineTreeHash: mergeCard.baselineTreeHash,
      finalTreeHash: mergeCard.finalTreeHash,
      spaceId: 'sp1',
      bindingEpoch: 1,
    };
    const [pA, pB] = await Promise.all([
      roleRun.publishWithMergeReceipt({
        coordinator: c1.coordinator,
        mergeCard,
        mergeReceipt: receipt,
        apply: async () => {
          applyCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return { ok: true, receipt: { receiptId: 'final-rcpt', treeHash: mergeCard.finalTreeHash } };
        },
      }),
      roleRun.publishWithMergeReceipt({
        coordinator: c1.coordinator,
        mergeCard,
        mergeReceipt: receipt,
        apply: async () => {
          applyCalls += 1;
          return { ok: true, receipt: { receiptId: 'nope' } };
        },
      }),
    ]);
    assert.equal(applyCalls, 1);
    assert.equal(pA.ok && pB.ok, true);
    assert.equal(pA.receipt.receiptId, 'final-rcpt');
    assert.equal(pB.receipt.receiptId, 'final-rcpt');

    // b1 锁定不影响 b2
    c1.coordinator.journal.begin({
      key: 'locked-b1',
      baselineTreeHash: roleIntegration.sha256Text('b'),
      finalTreeHash: roleIntegration.sha256Text('f'),
      ops: mergeCard.ops,
    });
    c1.coordinator.journal.abort({ key: 'locked-b1', reason: roleIntegration.BLOCKER.EXTERNAL_EDIT_CONFLICT });

    const mergeCard2 = roleRun.createMergeConfirmationCard({
      planCard: { planId: 'p2', revision: 1 },
      baselineTreeHash: roleIntegration.sha256Text('base2'),
      finalTreeHash: roleIntegration.sha256Text('final2'),
      ops: mergeCard.ops,
      spaceId: 'sp2',
      bindingEpoch: 1,
      modeRevision: 0,
    });
    const b2Pub = await roleRun.publishWithMergeReceipt({
      coordinator: c2.coordinator,
      mergeCard: mergeCard2,
      mergeReceipt: {
        approved: true,
        actor: 'owner',
        mergeCardId: mergeCard2.mergeCardId,
        mergeCardVersion: mergeCard2.mergeCardVersion,
        baselineTreeHash: mergeCard2.baselineTreeHash,
        finalTreeHash: mergeCard2.finalTreeHash,
        spaceId: 'sp2',
        bindingEpoch: 1,
      },
      apply: async () => ({ ok: true, receipt: { receiptId: 'b2-ok' } }),
    });
    assert.equal(b2Pub.published, true);
  });

  await test('FFR P2-2 死进程遗留锁回收：探活确认死亡先写 lock_reclaimed 再续撤，探活不确定保持 RESUME_REQUIRED', async () => {
    const dir = makeTemp('r11g2-reclaim-');
    const bindingDir = path.join(dir, 'repo');
    fs.mkdirSync(bindingDir, { recursive: true });
    fs.writeFileSync(path.join(bindingDir, 'a.txt'), 'v1\n', 'utf8');

    const bindRes = createFolderRegistry({ appRoot: path.join(__dirname, '..') }).bind(bindingDir);
    assert.equal(bindRes.ok, true, JSON.stringify(bindRes));
    const binding = { spaceId: 'sp-rec', ...bindRes.binding };
    const snapRes = createSnapshot(binding);
    assert.equal(snapRes.ok, true, JSON.stringify(snapRes));
    const baselineSnap = snapRes.snapshot;
    fs.writeFileSync(path.join(bindingDir, 'a.txt'), 'v2\n', 'utf8');

    const { coordinator, lockPath } = roleRun.createBindingPublishCoordinator({ dataDir: dir, binding });
    const baseHash = roleIntegration.sha256Text('v1\n');
    const afterHash = roleIntegration.sha256Text('v2\n');
    const ops = [{ op: 'modify', relPath: 'a.txt', beforeHash: baseHash, afterHash }];

    coordinator.journal.begin({ key: 'k-crash', baselineTreeHash: baseHash, finalTreeHash: afterHash, ops });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 10_000 }), 'utf8');

    // 1) 探活不确定（例如 EPERM 或无法排除 pid 复用）→ 保持 RESUME_REQUIRED，绝不清锁
    const uncertain = roleRun.recoverStalePublishLock({
      binding,
      coordinator,
      lockPath,
      baselineSnapshot: baselineSnap,
      probeLockOwner: () => ({ status: 'uncertain', reason: 'EPERM' }),
    });
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.code, 'RESUME_REQUIRED');
    assert.equal(fs.existsSync(lockPath), true);

    // 2) 探活确认进程已退出 → 清理锁文件、写 lock_reclaimed v2 记录、先 resumeInterruptedPublish 续撤干净
    const reclaimed = roleRun.recoverStalePublishLock({
      binding,
      coordinator,
      lockPath,
      baselineSnapshot: baselineSnap,
      probeLockOwner: () => ({ status: 'dead', evidence: { pid: 999999, code: 'ESRCH' } }),
    });
    assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.lockReclaimedRecord.phase, 'lock_reclaimed');
    assert.equal(reclaimed.lockReclaimedRecord.journalFormatVersion, roleIntegration.JOURNAL_FORMAT_VERSION);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.readFileSync(path.join(bindingDir, 'a.txt'), 'utf8'), 'v1\n', '续撤必须把半成品还原到基线');

    // 3) 续撤后才允许下一次发布
    const nextPub = await coordinator.publishOnce({
      key: 'k-next',
      baselineTreeHash: baseHash,
      finalTreeHash: afterHash,
      ops,
      apply: async () => ({ ok: true, receipt: { receiptId: 'after-reclaim' } }),
    });
    assert.equal(nextPub.published, true);
  });

  await test('锁码不重试与 LEGACY_LOCK_NEEDS_MIGRATION 如实交老板（不重试、不当 NOTHING_TO_UNLOCK）', async () => {
    const dir = makeTemp('r11g2-legacy-unlock-');
    const fix = makeValidAdmissionFixture(dir);
    const binding = { spaceId: 'sp-lu', folderId: 'fld-lu', bindingEpoch: 1, realPath: dir };
    const ctrl = roleRun.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-lu',
      getBinding: () => binding,
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });

    const coordEntry = ctrl.getCoordinatorEntry();
    // 写入一条合法 v2 但没有 lockId 的旧锁记录
    fs.mkdirSync(path.dirname(coordEntry.journalPath), { recursive: true });
    fs.writeFileSync(coordEntry.journalPath, `${JSON.stringify({
      version: 1,
      journalFormatVersion: roleIntegration.JOURNAL_FORMAT_VERSION,
      revision: 0,
      updatedAt: Date.now(),
      key: 'no-lockid-legacy',
      publishId: 'pub-old',
      phase: 'aborted',
      locked: true,
      reason: 'EXTERNAL_EDIT_CONFLICT',
    })}\n`);

    const unlockRes = await ctrl.unlockPublish({ reason: '人工检查' }, { role: 'owner', id: 'owner' });
    assert.equal(unlockRes.ok, false);
    assert.equal(unlockRes.code, roleIntegration.BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION);
    assert.equal(ctrl.getState().lastLockError.code, roleIntegration.BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION);
  });

  // ── 5.5 R11-GF 回归：宿主口径不可被 IPC 改写 ─────────────────────
  function makeRoleSplitController(dir, { fixtureOverrides = {}, mode = 'auto', modeRevision = 0, admissionOverrides = {}, autonomyV2 = true } = {}) {
    const fix = makeValidAdmissionFixture(dir, fixtureOverrides);
    const ctrl = roleRun.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-gf',
      getBinding: () => ({ spaceId: 'sp-gf', folderId: 'fld-gf', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => autonomyV2,
      getMemberMode: () => ({ mode, modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        ...admissionOverrides,
        requiredAdapters: admissionOverrides.requiredAdapters || fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    return { ctrl, fix };
  }

  await test('P1-1 预算与准入字段改白名单：IPC 传 estimatedCalls/testerCalls/hostMaxCalls/requiredAdapters 一律拒；批准按宿主口径重算核对，对不上拒批', async () => {
    const dir = makeTemp('r11gf-p11-');
    const { ctrl } = makeRoleSplitController(dir);

    for (const badField of ['budget', 'estimatedCalls', 'testerCalls', 'hostMaxCalls', 'requiredAdapters', 'maxCalls', 'acceptanceReserve', 'paidGrants']) {
      const res = ctrl.proposePlan({ goal: '伪造宿主口径', tasks: [{ taskId: 't1' }], [badField]: { hacked: true } });
      assert.equal(res.ok, false, `propose 必须拒绝 ${badField}`);
      assert.equal(res.code, 'FORBIDDEN_PAYLOAD_FIELD', badField);
      assert.equal(res.field, badField);
    }

    const tasks = [{ taskId: 't1', writes: ['src/a.js'] }];
    const good = ctrl.proposePlan({ goal: '正常提案', tasks });
    assert.equal(good.ok, true, JSON.stringify(good));
    const hostBudget = roleRun.deriveRoleSplitBudget(roleRun.normalizeRoleSplitTasks(tasks).tasks || tasks);
    assert.equal(good.card.budget.acceptanceReserve.calls, 2, '验收预留由宿主推导且 ≥2');
    assert.equal(good.card.budget.maxCalls, hostBudget.maxCalls);

    const badApprove = ctrl.approvePlan(
      { planId: good.card.planId, revision: 1, requiredAdapters: [] },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(badApprove.ok, false);
    assert.equal(badApprove.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(badApprove.field, 'requiredAdapters');

    // 正常批准：卡上预算与宿主口径一致 → 通过
    const missingEcho = ctrl.approvePlan({ planId: good.card.planId, revision: 1 }, { role: 'owner', id: 'owner' });
    assert.equal(missingEcho.ok, false, '不回传卡面上限不允许批准');
    assert.equal(missingEcho.code, 'BUDGET_MISMATCH');
    assert.equal(missingEcho.approvedMaxCalls, null);

    const wrongEcho = ctrl.approvePlan(
      { planId: good.card.planId, revision: 1, maxCalls: hostBudget.maxCalls + 1 },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(wrongEcho.ok, false, '回传上限与宿主口径不一致必须拒批');
    assert.equal(wrongEcho.code, 'BUDGET_MISMATCH');
    assert.equal(wrongEcho.hostMaxCalls, hostBudget.maxCalls);

    const okApprove = ctrl.approvePlan(
      { planId: good.card.planId, revision: 1, maxCalls: good.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(okApprove.ok, true, JSON.stringify(okApprove));
    assert.equal(okApprove.card.budget.acceptanceReserve.calls, 2);

    // 卡上数字与宿主口径对不上 → 拒批（用变异体把批准侧重算换成空清单模拟漂移）
    const drifted = loadRoleRunMutant([
      ['const hostBudget = deriveRoleSplitBudget(approvedTasks);',
       'const hostBudget = deriveRoleSplitBudget([]); // 变异点：批准侧不按任务清单重算'],
    ]);
    const dir2 = makeTemp('r11gf-p11b-');
    const fix2 = makeValidAdmissionFixture(dir2);
    const ctrl2 = drifted.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-gf2',
      getBinding: () => ({ spaceId: 'sp-gf2', folderId: 'fld-gf2', bindingEpoch: 1, realPath: dir2 }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix2.recordPath,
        registryPath: fix2.registryPath,
        acceptanceManifest: fix2.acceptanceManifest,
        installedAdapters: fix2.installedAdapters,
        requiredAdapters: fix2.requiredAdapters,
      }),
      dataDir: path.join(dir2, 'data'),
    });
    const p2 = ctrl2.proposePlan({ goal: '漂移', tasks });
    assert.equal(p2.ok, true, JSON.stringify(p2));
    const mismatch = ctrl2.approvePlan({ planId: p2.card.planId, revision: 1 }, { role: 'owner', id: 'owner' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'BUDGET_MISMATCH');
  });

  await test('P1-2 准入范围只由宿主决定：payload 里的 requiredAdapters 收不窄；未点名但已安装的适配器失配也整轮关闭', () => {
    const dir = makeTemp('r11gf-p12-');
    const brokenFp = admission.computeAdapterFingerprint({
      toolId: 'role-test-adapter',
      toolVersion: '9.9.9',
      capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
      binaryDigest: 'bin-tester-999',
    });
    const { ctrl } = makeRoleSplitController(dir, {
      fixtureOverrides: {
        installedAdapters: {
          'role-test-adapter': {
            installed: true,
            toolId: 'role-test-adapter',
            toolVersion: '9.9.9',
            capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
            acceptanceFingerprint: brokenFp,
          },
        },
      },
      // 宿主只点名 codex-cli，但 role-test-adapter 已安装且版本失配 → 整轮关闭
      admissionOverrides: {
        requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
      },
    });

    const res = ctrl.proposePlan({ goal: '收窄准入范围', tasks: [{ taskId: 't1' }] });
    assert.equal(res.ok, false, '未点名的已安装适配器失配也必须关闭整轮');
    assert.equal(res.code, 'ADAPTER_VERSION_MISMATCH');

    const narrowed = ctrl.proposePlan({ goal: 'payload 收窄', requiredAdapters: [], tasks: [{ taskId: 't1' }] });
    assert.equal(narrowed.ok, false);
    assert.equal(narrowed.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(narrowed.field, 'requiredAdapters');

    // 健康宿主：全量三件都进卡
    const dir2 = makeTemp('r11gf-p12b-');
    const { ctrl: okCtrl } = makeRoleSplitController(dir2);
    const okRes = okCtrl.proposePlan({ goal: '健康', tasks: [{ taskId: 't1' }] });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    const summary = okCtrl.getState().admission;
    assert.deepEqual(summary.verifiedAdapterIds, ['codex-cli', 'host-file-tool', 'role-test-adapter']);
    assert.deepEqual(summary.checkedAdapterIds, ['codex-cli', 'host-file-tool', 'role-test-adapter']);
    assert.deepEqual(okRes.card.admissionSummary.verifiedAdapterIds, ['codex-cli', 'host-file-tool', 'role-test-adapter']);
  });

  await test('P1-3/P2-1 锁探活按 TZ=UTC + LC_ALL=C 解析成带时区记录：切 TZ 不判死、垃圾/中文/en_GB/空输出/ps 报错一律 uncertain 不回收，真死进程才回收', async () => {
    function withFakePs(body) {
      const bin = makeTemp('r11gf-bin-');
      const psPath = path.join(bin, 'ps');
      fs.writeFileSync(psPath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const prev = process.env.PATH;
      process.env.PATH = `${bin}:${prev}`;
      return () => { process.env.PATH = prev; };
    }

    const realStart = roleProcTime.readProcessStartTime(process.pid);
    assert.equal(typeof realStart, 'object', '真实 ps 的启动时刻必须是带时区标记的记录');
    assert.equal(realStart.zone, 'UTC', '启动时刻记录必须标明时区');
    assert.equal(Number.isSafeInteger(realStart.epochMs), true, '启动时刻必须解析成 epoch 毫秒');

    const live = { pid: process.pid, procStartTime: realStart, at: Date.now() };
    assert.equal(roleRun.defaultProbeLockOwner(live).status, 'alive');

    const reused = roleRun.defaultProbeLockOwner({
      pid: process.pid,
      procStartTime: { zone: 'UTC', epochMs: realStart.epochMs - 3_600_000 },
      at: Date.now(),
    });
    assert.equal(reused.status, 'dead');
    assert.equal(reused.evidence.reason, 'PID_REUSED');

    // P2-1：切时区不回收活锁 —— 写入与探活都在 TZ=UTC 口径下，进程没换、pid 没被复用就必须判 alive。
    const prevTz = process.env.TZ;
    for (const tz of ['America/New_York', 'Asia/Shanghai', 'Europe/Berlin']) {
      process.env.TZ = tz;
      try {
        const again = roleProcTime.readProcessStartTime(process.pid);
        assert.equal(again.epochMs, realStart.epochMs, `切到 ${tz} 后现读的启动时刻必须不变`);
        assert.equal(again.zone, 'UTC', `切到 ${tz} 后仍然标 UTC`);
        const probed = roleRun.defaultProbeLockOwner(live);
        assert.equal(probed.status, 'alive', `切到 ${tz} 后活锁不允许被判死`);
      } finally {
        if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
      }
    }
    // ps 调用环境不受宿主 TZ 影响
    assert.equal(roleProcTime.psExecEnv({ TZ: 'Asia/Shanghai' }).TZ, 'UTC');
    assert.equal(roleProcTime.psExecEnv({}).LC_ALL, 'C');

    // 旧锁没标时区（裸数字 / 旧文本）→ 不可比，保留锁走 uncertain
    for (const legacy of [realStart.epochMs, 'Sun Nov 29 17:51:01 2026', { epochMs: realStart.epochMs }]) {
      const legacyProbe = roleRun.defaultProbeLockOwner({ pid: process.pid, procStartTime: legacy, at: Date.now() });
      assert.equal(legacyProbe.status, 'uncertain', `未标时区的记录不允许判死：${JSON.stringify(legacy)}`);
      assert.equal(legacyProbe.reason, 'RECORDED_START_TIME_UNZONED');
    }

    for (const [label, body] of [
      ['垃圾输出', 'echo "ps: no such info"'],
      ['中文格式', 'echo "2026年11月29日 星期日 17时51分01秒"'],
      ['en_GB 格式', 'echo "Sun 29 Nov 17:51:01 2026"'],
      ['空输出', 'printf ""'],
      ['ps 报错', 'exit 1'],
    ]) {
      const restore = withFakePs(body);
      try {
        const probe = roleRun.defaultProbeLockOwner(live);
        assert.equal(probe.status, 'uncertain', `${label} 不允许判死`);
        assert.equal(probe.reason, 'PROC_START_TIME_UNVERIFIABLE', label);
      } finally {
        restore();
      }
    }

    // 锁里没有启动时刻 → 无依据，保持 uncertain
    const noRecord = roleRun.defaultProbeLockOwner({ pid: process.pid, at: Date.now() });
    assert.equal(noRecord.status, 'uncertain');
    assert.equal(noRecord.reason, 'PID_ALIVE_OR_REUSE_UNVERIFIED');

    // 整条链路：垃圾 ps 下不回收锁
    const dir = makeTemp('r11gf-lock-');
    const binding = { spaceId: 'sp-p13', folderId: 'fld-p13', realPath: dir };
    const entry = roleRun.createBindingPublishCoordinator({ dataDir: dir, binding });
    fs.writeFileSync(entry.lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), procStartTime: realStart }));
    const restore = withFakePs('echo "ps: 输出无法识别"');
    try {
      const res = await roleRun.recoverStalePublishLock({
        binding,
        coordinator: entry.coordinator,
        lockPath: entry.lockPath,
        baselineSnapshot: null,
        probeLockOwner: roleRun.defaultProbeLockOwner,
        now: Date.now,
      });
      assert.equal(res.ok, false, '垃圾输出必须保持 RESUME_REQUIRED');
      assert.equal(res.code, 'RESUME_REQUIRED');
      assert.equal(fs.existsSync(entry.lockPath), true, '拿不到依据时锁必须留着');
    } finally {
      restore();
    }

    // 记录值与现读值明确不同 → 认定 pid 复用，回收
    fs.writeFileSync(entry.lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), procStartTime: { zone: 'UTC', epochMs: realStart.epochMs - 3_600_000 } }));
    const reclaimed = await roleRun.recoverStalePublishLock({
      binding,
      coordinator: entry.coordinator,
      lockPath: entry.lockPath,
      baselineSnapshot: null,
      probeLockOwner: roleRun.defaultProbeLockOwner,
      now: Date.now,
    });
    assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
    assert.equal(fs.existsSync(entry.lockPath), false, '确认 pid 复用后锁被回收');

    // 真死进程：子进程退出后 pid 探活 ESRCH → 回收
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const childPid = child.pid;
    await new Promise((resolve) => child.on('exit', resolve));
    const deadProbe = roleRun.defaultProbeLockOwner({ pid: childPid, procStartTime: realStart, at: Date.now() });
    assert.equal(deadProbe.status, 'dead');
    assert.equal(deadProbe.evidence.code, 'ESRCH');
  });

  await test('P2-1 缺测试步数直接拦：组合命令/空命令/未给步数一律 MISSING_TEST_STEP_PLAN，显式步数才放行', () => {
    const treeHash = roleIntegration.sha256Text('tree-p21');
    const reportBytes = 'review approved';
    const review = { verdict: 'approved', treeHash, reportBytes, digest: roleIntegration.sha256Text(reportBytes) };
    const base = {
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      review,
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-p21' }],
    };
    const tests = (steps) => ({
      ok: true,
      ran: true,
      passed: true,
      exitCode: 0,
      treeHash,
      postTreeHash: treeHash,
      steps: Array.from({ length: steps }, () => ({ passed: true, exitCode: 0 })),
    });

    const cases = [
      ['无命令无显式步数', {}, tests(2)],
      ['&& 组合命令', { baselineTestCommand: 'npm test && npm run lint' }, tests(2)],
      ['; 组合命令', { baselineTestCommand: 'npm test; npm run lint' }, tests(2)],
      ['管道命令', { baselineTestCommand: 'npm test | tee out.txt' }, tests(2)],
      ['空命令', { baselineTestCommand: '' }, tests(2)],
      ['命令行换行但未跑够步数', { baselineTestCommand: 'npm test\nnpm run lint' }, tests(1)],
    ];
    for (const [label, extra, testEvidence] of cases) {
      const res = roleRun.verifyReleaseEvidence({ ...base, ...extra, tests: testEvidence });
      assert.equal(res.releaseEligible, false, label);
      assert.ok(
        res.blockers.some((b) => b.code === 'MISSING_TEST_STEP_PLAN' || b.code === 'TESTS_PARTIAL'),
        `${label} 必须被拦：${JSON.stringify(res.blockers)}`
      );
    }
    for (const [label, extra] of [
      ['组合命令确实算不出步数', { baselineTestCommand: 'npm test && npm run lint' }],
      ['缺命令', {}],
    ]) {
      const res = roleRun.verifyReleaseEvidence({ ...base, ...extra, tests: tests(2) });
      assert.ok(res.blockers.some((b) => b.code === 'MISSING_TEST_STEP_PLAN'), label);
    }

    const explicit = roleRun.verifyReleaseEvidence({ ...base, expectedSteps: 2, tests: tests(2) });
    assert.equal(explicit.releaseEligible, true, JSON.stringify(explicit));
    const baselineOnly = roleRun.verifyReleaseEvidence({ ...base, baselineTestCommand: 'npm test', tests: tests(1) });
    assert.equal(baselineOnly.releaseEligible, true, JSON.stringify(baselineOnly));
  });

  await test('P2-2 缺 applyFn 一律 APPLY_REQUIRED：控制器内不再自造成功回执', async () => {
    const dir = makeTemp('r11gf-p22-');
    const { ctrl } = makeRoleSplitController(dir);
    const prop = ctrl.proposePlan({ goal: '合并前', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(prop.ok, true, JSON.stringify(prop));
    const appr = ctrl.approvePlan(
      { planId: prop.card.planId, revision: 1, maxCalls: prop.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(appr.ok, true, JSON.stringify(appr));
    const staged = ctrl.stageMergeCard({
      mergeCardId: 'mc-gf-1',
      mergeCardVersion: 1,
      baselineTreeHash: roleIntegration.sha256Text('b'),
      finalTreeHash: roleIntegration.sha256Text('f'),
      ops: [{ op: 'add', relPath: 'src/a.js', beforeHash: null, afterHash: roleIntegration.sha256Text('a') }],
      sensitiveOps: [],
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));

    const noApply = await ctrl.approveMerge({ mergeCardId: 'mc-gf-1', mergeCardVersion: 1, approvedSensitiveOps: [] }, { role: 'owner', id: 'owner' });
    assert.equal(noApply.ok, false);
    assert.equal(noApply.code, 'APPLY_REQUIRED');
    assert.equal(ctrl.getState().lastPublishState, null, '没有执行器就不可能产生发布态');

    // payload 里塞 _apply 不算数（白名单之外 → 直接拒）
    const forged = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf-1', mergeCardVersion: 1, approvedSensitiveOps: [], _apply: async () => ({ ok: true }) },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(forged.ok, false);
    assert.equal(forged.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(forged.field, '_apply');
  });

  await test('P2-3 tasks 与差额卡入卡前校验：类型/未知字段/重复 taskId/路径越界一律拒', () => {
    const dir = makeTemp('r11gf-p23-');
    const { ctrl } = makeRoleSplitController(dir);

    assert.equal(ctrl.proposePlan({ goal: 'x', tasks: 'nope' }).code, 'INVALID_TASKS');
    assert.equal(ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1' }, { taskId: 't1' }] }).code, 'DUPLICATE_TASK_ID');
    assert.equal(ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1', budget: { maxCalls: 99 } }] }).code, 'INVALID_TASKS');
    assert.equal(ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1', writes: ['../escape.js'] }] }).code, 'INVALID_TASKS');

    const prop = ctrl.proposePlan({ goal: '有效', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(prop.ok, true, JSON.stringify(prop));
    const appr = ctrl.approvePlan(
      { planId: prop.card.planId, revision: 1, maxCalls: prop.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(appr.ok, true, JSON.stringify(appr));

    assert.equal(ctrl.stageDeltaCard({ delta: { addedPaths: ['src/b.js'], evil: 1 } }).code, 'INVALID_DELTA');
    assert.equal(ctrl.stageDeltaCard({ delta: { addedPaths: ['../escape.js'] } }).code, 'INVALID_DELTA');
    assert.equal(ctrl.stageDeltaCard({ delta: { addedCalls: '2' } }).code, 'INVALID_DELTA');
    assert.equal(ctrl.stageDeltaCard({ delta: { addedPaths: ['src/b.js'] }, serialOrder: 't1' }).code, 'INVALID_DELTA');
    assert.equal(ctrl.stageDeltaCard({ delta: { addedPaths: ['src/b.js'] }, serialOrder: [{ taskId: 'tUnknown' }] }).code, 'INVALID_DELTA');

    // P2-4：没有宿主 C1 复算结果 → 不收
    assert.equal(ctrl.stageDeltaCard({ delta: { addedPaths: ['src/b.js'] } }).code, 'MISSING_DELTA_RECOMPUTE');
    // P2-4：与 C1 复算逐项对不上 → DELTA_MISMATCH
    const recompute = {
      ok: false,
      hasConflict: true,
      delta: { addedPaths: ['src/b.js'], addedContracts: [], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }],
    };
    const tampered = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/b.js'], addedCalls: 2 },
      serialOrder: [{ taskId: 't1' }],
      recompute,
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'DELTA_MISMATCH');
    const dupOrder = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/b.js'], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }, { taskId: 't1' }],
      recompute,
    });
    assert.equal(dupOrder.ok, false);
    assert.equal(dupOrder.code, 'INVALID_DELTA');

    const okDelta = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/b.js'], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }],
      reason: '冻结后新增依赖',
      recompute,
    });
    assert.equal(okDelta.ok, true, JSON.stringify(okDelta));
    assert.deepEqual(okDelta.deltaCard.delta.addedPaths, ['src/b.js']);
    const apprDelta = ctrl.approveDelta({ deltaId: okDelta.deltaCard.deltaId, revision: 1 }, { role: 'owner', id: 'owner' });
    assert.equal(apprDelta.ok, true, JSON.stringify(apprDelta));
  });

  await test('GF2 P1 分工卡预算按任务数实算并被批准回传绑定：1 任务→预估 5/上限 7，64 任务→预估 131/上限 195', () => {
    const dir = makeTemp('r11gf2-p1-');
    const { ctrl } = makeRoleSplitController(dir);

    const one = ctrl.proposePlan({ goal: '单任务', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(one.ok, true, JSON.stringify(one));
    assert.equal(one.card.tasks.length, 1);
    assert.equal(one.card.budget.estimatedCalls, 5, '1 任务：1 基线 + 2×1 起草 + 2 验收 = 5');
    assert.equal(one.card.budget.maxCalls, 7, '1 任务上限 = 5 + max(2,1) = 7');
    assert.equal(one.card.budget.acceptanceReserve.calls, 2);

    const echoed = ctrl.approvePlan(
      { planId: one.card.planId, revision: 1, maxCalls: one.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(echoed.ok, true, JSON.stringify(echoed));
    assert.equal(echoed.card.approvalEcho.maxCalls, 7, '批准记录里必须留着回传的上限');

    const tasks64 = Array.from({ length: 64 }, (_, i) => ({ taskId: `t${i + 1}`, writes: [`src/f${i + 1}.js`] }));
    const big = ctrl.proposePlan({ goal: '64 任务', tasks: tasks64 });
    assert.equal(big.ok, true, JSON.stringify(big));
    assert.equal(big.card.tasks.length, 64);
    assert.equal(big.card.budget.estimatedCalls, 131, '64 任务：1 + 128 + 2 = 131');
    assert.equal(big.card.budget.maxCalls, 195, '64 任务上限 = 131 + 64 = 195');
    assert.equal(big.card.budget.acceptanceReserve.calls, 2, '任务再多验收预留也不能被挪用');

    const bigApprove = ctrl.approvePlan(
      { planId: big.card.planId, revision: 1, maxCalls: big.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(bigApprove.ok, true, JSON.stringify(bigApprove));
    assert.equal(bigApprove.card.budget.maxCalls, 195);
  });

  await test('GF2 P2-2 适配器校验范围=注册表已启用∪实装∪点名：注册有实装无整轮关，禁用项不追验', () => {
    const dir = makeTemp('r11gf2-p22-');
    const fix = makeValidAdmissionFixture(dir, {
      registryAdapters: {
        'ghost-adapter': {
          toolVersion: '1.0.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
          acceptanceFingerprint: 'a'.repeat(64),
          enabled: true,
        },
      },
    });
    const res = admission.verifySelectedAdapters({
      registryPath: fix.registryPath,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
    });
    assert.equal(res.ok, false, '注册表已启用但没实装的适配器不允许被跳过');
    assert.equal(res.code, admission.ADMISSION_ERRORS.ADAPTER_NOT_INSTALLED);
    assert.equal(res.toolId, 'ghost-adapter');

    // 禁用项不参与「已启用」并集，也不因为没实装就拦
    const fix2 = makeValidAdmissionFixture(dir, {
      registryAdapters: {
        'ghost-adapter': {
          toolVersion: '1.0.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
          acceptanceFingerprint: 'a'.repeat(64),
          enabled: false,
        },
      },
    });
    const res2 = admission.verifySelectedAdapters({
      registryPath: fix2.registryPath,
      installedAdapters: fix2.installedAdapters,
      requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
    });
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.deepEqual(res2.checkedAdapters, ['codex-cli', 'host-file-tool', 'role-test-adapter']);
  });

  await test('GF2 P2-3 证据自报步数不得覆盖宿主核定：自报 1 步/多报 5 步都按宿主步数判 TESTS_PARTIAL', () => {
    const treeHash = roleIntegration.sha256Text('tree-gf2');
    const review = { verdict: 'approved', treeHash, reportBytes: 'ok', digest: roleIntegration.sha256Text('ok') };
    const base = {
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      review,
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-gf2' }],
    };
    const tests = (steps, totalSteps) => ({
      ok: true,
      ran: true,
      passed: true,
      exitCode: 0,
      treeHash,
      postTreeHash: treeHash,
      steps: Array.from({ length: steps }, () => ({ passed: true, exitCode: 0 })),
      ...(totalSteps === undefined ? {} : { totalSteps }),
    });

    const selfReportShort = roleRun.verifyReleaseEvidence({ ...base, expectedSteps: 2, tests: tests(1, 1) });
    assert.equal(selfReportShort.releaseEligible, false, '自报 1 步盖掉宿主 2 步必须被拦');
    assert.ok(selfReportShort.blockers.some((b) => b.code === 'TESTS_PARTIAL'), JSON.stringify(selfReportShort.blockers));

    const selfReportLong = roleRun.verifyReleaseEvidence({ ...base, expectedSteps: 2, tests: tests(2, 5) });
    assert.equal(selfReportLong.releaseEligible, false, '自报步数与宿主不符同样拦');
    assert.ok(selfReportLong.blockers.some((b) => b.code === 'TESTS_PARTIAL'));

    const hostShort = roleRun.verifyReleaseEvidence({ ...base, expectedSteps: 1, tests: tests(2, 2) });
    assert.equal(hostShort.releaseEligible, false, '跑多了也算证据与宿主口径不符');

    const okEvidence = roleRun.verifyReleaseEvidence({ ...base, expectedSteps: 2, tests: tests(2, 2) });
    assert.equal(okEvidence.releaseEligible, true, JSON.stringify(okEvidence));
    assert.equal(okEvidence.expectedSteps, 2);
  });

  await test('GF2 P2-4 验收号只收非空字符串、数字/空白/重复一律归一或拒', () => {
    const dir = makeTemp('r11gf2-p24-');
    const { ctrl } = makeRoleSplitController(dir);

    const numeric = ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1', acceptanceIds: [1] }] });
    assert.equal(numeric.ok, false);
    assert.equal(numeric.code, 'INVALID_TASKS');
    const blank = ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1', acceptanceId: '   ' }] });
    assert.equal(blank.ok, false);
    assert.equal(blank.code, 'INVALID_TASKS');
    const boolId = ctrl.proposePlan({ goal: 'x', tasks: [{ taskId: 't1', acceptanceIds: [true] }] });
    assert.equal(boolId.ok, false);
    assert.equal(boolId.code, 'INVALID_TASKS');

    const trimmed = ctrl.proposePlan({
      goal: 'x',
      tasks: [{ taskId: 't1', acceptanceId: ' A-1 ', acceptanceIds: ['A-1', ' A-1 ', 'A-2'] }],
    });
    assert.equal(trimmed.ok, true, JSON.stringify(trimmed));
    assert.equal(trimmed.card.tasks[0].acceptanceId, 'A-1');
    assert.deepEqual(trimmed.card.tasks[0].acceptanceIds, ['A-1', 'A-2']);
  });

  await test('P3-1 同波两候选写同一模块：同波只放一个，其余推到下一波', () => {
    const dir = makeTemp('r11gf-p31-');
    const root = path.join(dir, 'tree');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'shared.js'), 'exports.x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'a.js'), "require('./shared');\n", 'utf8');
    const graph = roleDeps.buildDependencyGraph({ root, entries: ['src/a.js', 'src/shared.js'], complete: true });

    const waves = roleRun.planExecutionWaves({
      tasks: [
        { taskId: 'tA', stageIndex: 0, entries: ['src/a.js'], writes: ['src/shared.js'] },
        { taskId: 'tB', stageIndex: 0, entries: ['src/shared.js'], writes: ['src/shared.js'] },
      ],
      dependencyGraph: graph,
      maxConcurrent: 2,
    });
    assert.equal(waves.ok, true, JSON.stringify(waves));
    assert.equal(waves.waves[0].length, 1, '写同一模块的两个候选不能同波');
    assert.equal(waves.waves.flat().length, 2, '两个任务都得排进去');
  });

  await test('P3-3 lastLockError 每次发布结果都刷新：锁失败后普通失败不能残留旧锁错误', async () => {
    const dir = makeTemp('r11gf-p33-');
    const { ctrl } = makeRoleSplitController(dir);
    const prop = ctrl.proposePlan({ goal: '锁错误刷新', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(prop.ok, true, JSON.stringify(prop));
    assert.equal(
      ctrl.approvePlan(
        { planId: prop.card.planId, revision: 1, maxCalls: prop.card.budget.maxCalls },
        { role: 'owner', id: 'owner' }
      ).ok,
      true
    );

    const entry = ctrl.getCoordinatorEntry();
    const realStart = roleProcTime.readProcessStartTime(process.pid);
    fs.writeFileSync(entry.lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), procStartTime: realStart }));

    const staged = ctrl.stageMergeCard({
      mergeCardId: 'mc-gf-33',
      mergeCardVersion: 1,
      baselineTreeHash: roleIntegration.sha256Text('b3'),
      finalTreeHash: roleIntegration.sha256Text('f3'),
      ops: [{ op: 'add', relPath: 'src/a.js', beforeHash: null, afterHash: roleIntegration.sha256Text('a3') }],
      sensitiveOps: [],
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));

    const locked = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf-33', mergeCardVersion: 1, approvedSensitiveOps: [] },
      { role: 'owner', id: 'owner' },
      async () => ({ ok: true, receipt: { receiptId: 'never', treeHash: roleIntegration.sha256Text('f3') } })
    );
    assert.equal(locked.ok, false);
    const lockCode = ctrl.getState().lastLockError && ctrl.getState().lastLockError.code;
    assert.ok(lockCode, '锁占用必须记进 lastLockError');

    fs.rmSync(entry.lockPath, { force: true });
    const boom = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf-33', mergeCardVersion: 1, approvedSensitiveOps: [] },
      { role: 'owner', id: 'owner' },
      async () => { throw new Error('apply 崩了'); }
    );
    assert.equal(boom.ok, false);
    assert.equal(ctrl.getState().lastLockError.code, 'PUBLISH_FAILED', '普通失败必须覆盖上一次的锁错误');
    assert.equal(ctrl.getState().lastLockError.retryable, true);
  });

  await test('GF3 P2-4 合并卡发布即结案：卡不再算待批、同一张卡重放拿成功回执且只执行一次 apply，换新提案后标题不再沿用旧合并卡', async () => {
    const dir = makeTemp('r11gf3-merge-');
    const { ctrl } = makeRoleSplitController(dir);
    const owner = { role: 'owner', id: 'owner' };
    const prop = ctrl.proposePlan({ goal: '合并结案', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(prop.ok, true, JSON.stringify(prop));
    const appr = ctrl.approvePlan(
      { planId: prop.card.planId, revision: 1, maxCalls: prop.card.budget.maxCalls },
      owner
    );
    assert.equal(appr.ok, true, JSON.stringify(appr));
    const finalHash = roleIntegration.sha256Text('f');
    const staged = ctrl.stageMergeCard({
      mergeCardId: 'mc-gf3-1',
      mergeCardVersion: 1,
      baselineTreeHash: roleIntegration.sha256Text('b'),
      finalTreeHash: finalHash,
      ops: [{ op: 'add', relPath: 'src/a.js', beforeHash: null, afterHash: roleIntegration.sha256Text('a') }],
      sensitiveOps: [],
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.ok(ctrl.getState().pendingMergeCard, '发布之前合并卡算待批卡（要占住两窗标题）');

    let applyCalls = 0;
    const apply = async () => {
      applyCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, receipt: { receiptId: 'rcpt-gf3', treeHash: finalHash } };
    };
    const first = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf3-1', mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      apply
    );
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(applyCalls, 1);

    const afterPublish = ctrl.getState();
    assert.equal(afterPublish.pendingMergeCard, null, '发布后合并卡必须结案，不再算待批卡');
    assert.equal(afterPublish.lastPublishState.mergeCardId, 'mc-gf3-1', '结案留档供「上次合并发布」呈现');

    // 另一窗迟到的同卡重放：成功回执幂等，不再执行 apply
    const replay = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf3-1', mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      apply
    );
    assert.equal(replay.ok, true, `迟到的同卡批准必须回放成功回执：${JSON.stringify(replay)}`);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.receipt.receiptId, 'rcpt-gf3');
    assert.equal(applyCalls, 1, '重放不能再执行一次 apply');

    // 换新计划后：待批的是分工卡，旧合并卡不能再顶在标题上
    const next = ctrl.proposePlan({ goal: '新计划', tasks: [{ taskId: 'n1' }] });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(ctrl.getState().pendingMergeCard, null, '新提案后旧合并卡不得回到待批位');
    assert.equal(ctrl.getState().pendingPlanCard.planId, next.card.planId);

    // 别的卡/别的版本仍按过期处理
    const otherCard = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf3-2', mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      apply
    );
    assert.equal(otherCard.ok, false);
    assert.equal(otherCard.code, 'STALE_REVISION');
  });

  // ── 5c. R11-GF3 P2：不存在的日期 / tasks:null / 旧差额卡批到新计划 ──────────
  await test('GF3 P2-1 不存在的日期（2 月 30/31、4 月 31、平年 2 月 29）解析成 null → 探活 uncertain 保留锁；真日期与闰日照常解析', () => {
    const impossible = [
      'Sat Feb 31 10:15:42 2026',
      'Fri Feb 30 10:15:42 2026',
      'Thu Apr 31 10:15:42 2026',
      'Sun Nov 31 17:51:01 2026',
      'Mon Feb 29 10:15:42 2027', // 2027 是平年
    ];
    for (const raw of impossible) {
      assert.equal(roleProcTime.parseProcStartTime(raw), null, `不存在的日期必须解析失败：${raw}`);
    }
    // 闰日是真日期，不能被回验误杀
    assert.equal(roleProcTime.parseProcStartTime('Tue Feb 29 10:15:42 2028'), Date.UTC(2028, 1, 29, 10, 15, 42));
    assert.equal(roleProcTime.parseProcStartTime('Sun Nov 29 17:51:01 2026'), Date.UTC(2026, 10, 29, 17, 51, 1));

    // ps 吐出「不存在的日期」→ 读不到可比记录 → 探活不确定 → 保留锁（不判死）
    assert.equal(roleProcTime.readProcessStartTime(process.pid, { exec: () => 'Sat Feb 31 10:15:42 2026' }), null);
    const bin = makeTemp('r11gf3-feb31-bin-');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "Sat Feb 31 10:15:42 2026"\n', { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try {
      const probe = roleRun.defaultProbeLockOwner({
        pid: process.pid,
        procStartTime: { zone: 'UTC', epochMs: 1 },
        at: Date.now(),
      });
      assert.equal(probe.status, 'uncertain', '解析不出可信启动时刻时绝不能判死');
    } finally {
      process.env.PATH = prevPath;
    }
  });

  await test('GF3 P2-2 tasks 显式传 null 一律 INVALID_TASKS，只有省略字段才用默认空清单（旧卡不被顶掉）', () => {
    const dir = makeTemp('r11gf3-null-');
    const { ctrl } = makeRoleSplitController(dir);

    const omitted = ctrl.proposePlan({ goal: '省略 tasks' });
    assert.equal(omitted.ok, true, JSON.stringify(omitted));
    assert.deepEqual(omitted.card.tasks, [], '字段省略才代表没提任务清单');
    const planIdBefore = ctrl.getState().pendingPlanCard.planId;

    for (const nullish of [null]) {
      const res = ctrl.proposePlan({ goal: '显式 null', tasks: nullish });
      assert.equal(res.ok, false, 'tasks:null 不得被当缺省');
      assert.equal(res.code, 'INVALID_TASKS');
      assert.equal(res.error, 'INVALID_TASKS');
    }
    assert.equal(ctrl.getState().pendingPlanCard.planId, planIdBefore, '被拒的提案不能顶掉当前待批卡');

    // 顺带确认空数组仍是合法「零任务卡」，与被拒的 null 区分开
    const emptyArr = ctrl.proposePlan({ goal: '空数组', tasks: [] });
    assert.equal(emptyArr.ok, true, JSON.stringify(emptyArr));
    assert.deepEqual(emptyArr.card.tasks, []);
  });

  await test('GF3 P2-3 旧差额卡批到新计划一律 STALE_DELTA：计划一换旧卡即失效，新计划账上不记旧扩权', () => {
    const dir = makeTemp('r11gf3-stale-');
    const { ctrl } = makeRoleSplitController(dir);
    const owner = { role: 'owner', id: 'owner' };
    const recomputeA = { delta: { addedPaths: ['src/c.js'], addedContracts: [], addedCalls: 1 }, serialOrder: [{ taskId: 't1' }] };

    const planA = ctrl.proposePlan({ goal: '计划 A', tasks: [{ taskId: 't1', writes: ['src/a.js'] }, { taskId: 't2', writes: ['src/b.js'] }] });
    assert.equal(planA.ok, true, JSON.stringify(planA));
    const approvedA = ctrl.approvePlan(
      { planId: planA.card.planId, revision: 1, maxCalls: planA.card.budget.maxCalls },
      owner
    );
    assert.equal(approvedA.ok, true, JSON.stringify(approvedA));
    const deltaA = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/c.js'], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }],
      reason: '计划 A 的扩权',
      recompute: recomputeA,
    });
    assert.equal(deltaA.ok, true, JSON.stringify(deltaA));
    assert.equal(deltaA.deltaCard.planId, planA.card.planId);

    // 换计划 B：旧差额卡立刻被标失效（卡不删，留审计）
    const planB = ctrl.proposePlan({ goal: '计划 B', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(planB.ok, true, JSON.stringify(planB));
    const staged = ctrl.getState().pendingDeltaCard;
    assert.ok(staged && staged.invalidated, '计划被替换后旧差额卡必须盖失效标记');
    assert.equal(staged.invalidated.reason, 'PLAN_REPLACED');
    assert.equal(staged.invalidated.currentPlanId, planB.card.planId);

    const staleOnNewPending = ctrl.approveDelta({ deltaId: deltaA.deltaCard.deltaId, revision: 1 }, owner);
    assert.equal(staleOnNewPending.ok, false, '旧计划的差额不能批进新计划');
    assert.equal(staleOnNewPending.code, 'STALE_DELTA');
    assert.equal(staleOnNewPending.cardPlanId, planA.card.planId);
    assert.equal(staleOnNewPending.currentPlanRevision, 1);

    const approvedB = ctrl.approvePlan(
      { planId: planB.card.planId, revision: 1, maxCalls: planB.card.budget.maxCalls },
      owner
    );
    assert.equal(approvedB.ok, true, JSON.stringify(approvedB));
    const stateB = ctrl.getState();
    assert.equal(stateB.approvedPlanCard.planId, planB.card.planId);
    assert.equal(stateB.approvedPlanCard.revision, 1, '旧差额卡不得推进新计划的修订号');
    assert.equal(stateB.approvedPlanCard.approvedDelta, undefined, '旧差额不得记进新计划的账本');

    const staleOnNewApproved = ctrl.approveDelta({ deltaId: deltaA.deltaCard.deltaId, revision: 1 }, owner);
    assert.equal(staleOnNewApproved.ok, false);
    assert.equal(staleOnNewApproved.code, 'STALE_DELTA', 'planId 对不上就必须 STALE_DELTA，不是 STALE_REVISION');

    // 按当前计划重新暂存 → 仍可正常批准
    const deltaB = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/c.js'], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }],
      reason: '计划 B 的扩权',
      recompute: recomputeA,
    });
    assert.equal(deltaB.ok, true, JSON.stringify(deltaB));
    assert.equal(deltaB.deltaCard.planId, planB.card.planId);
    const approvedDeltaB = ctrl.approveDelta({ deltaId: deltaB.deltaCard.deltaId, revision: 1 }, owner);
    assert.equal(approvedDeltaB.ok, true, JSON.stringify(approvedDeltaB));
    assert.equal(ctrl.getState().approvedPlanCard.revision, 2);
  });

  // ── 5.7 R11-GF4 回归：迟到回放全量重验 + 在途结案不误伤 ────────────
  // 绑定代次与模式版本必须能在用例中途变化（模拟换绑 / 切模式），所以这里不用固定值的 helper。
  function makeGf4Controller(dir, { sensitiveOps = [] } = {}) {
    const fix = makeValidAdmissionFixture(dir);
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const ctrl = roleRun.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-gf4',
      getBinding: () => ({ spaceId: 'sp-gf4', folderId: 'fld-gf4', bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    return { ctrl, live, sensitiveOps };
  }

  function prepareGf4Merge(ctrl, overrides = {}) {
    const owner = { role: 'owner', id: 'owner' };
    const plan = ctrl.proposePlan({ goal: 'GF4 合并', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    const approvedPlan = ctrl.approvePlan(
      { planId: plan.card.planId, revision: 1, maxCalls: plan.card.budget.maxCalls },
      owner
    );
    assert.equal(approvedPlan.ok, true, JSON.stringify(approvedPlan));
    const baseline = roleIntegration.sha256Text('gf4-baseline');
    const finalHash = roleIntegration.sha256Text('gf4-final');
    const staged = ctrl.stageMergeCard({
      mergeCardId: 'mc-gf4',
      mergeCardVersion: 1,
      baselineTreeHash: baseline,
      finalTreeHash: finalHash,
      ops: [{ op: 'add', relPath: 'src/a.js', beforeHash: null, afterHash: roleIntegration.sha256Text('a') }],
      ...overrides,
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));
    return { owner, card: staged.mergeCard, baseline, finalHash };
  }

  await test('GF4 P2-1 迟到回放必须全量重验：敏感项/绑定代次/模式版本任一不符都不发回执', async () => {
    const dir = makeTemp('r11gf4-replay-');
    const { ctrl, live } = makeGf4Controller(dir);
    const { owner, card, finalHash } = prepareGf4Merge(ctrl, { sensitiveOps: [{ id: 'op-1' }] });
    let applyCalls = 0;
    const apply = async () => {
      applyCalls += 1;
      return { ok: true, published: true, receipt: { receiptId: 'rcpt-gf4', treeHash: finalHash } };
    };
    const base = { mergeCardId: card.mergeCardId, mergeCardVersion: card.mergeCardVersion };

    const first = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1'] }, owner, apply);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.notEqual(first.replay, true, '首次确认不能被当成回放');
    assert.equal(applyCalls, 1);

    // ① 少批：敏感项没批齐就不能回放（旧实现照样发原回执）
    const noOps = await ctrl.approveMerge({ ...base, approvedSensitiveOps: [] }, owner, apply);
    assert.equal(noOps.ok, false);
    assert.equal(noOps.code, 'SENSITIVE_OP_UNAPPROVED');
    // ② 多批：批准集合与原确认不一致也不算原确认
    const extraOps = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1', 'op-2'] }, owner, apply);
    assert.equal(extraOps.ok, false);
    assert.equal(extraOps.code, 'SENSITIVE_OP_UNAPPROVED');
    // ③ 换键
    const wrongOps = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-9'] }, owner, apply);
    assert.equal(wrongOps.ok, false);
    assert.equal(wrongOps.code, 'SENSITIVE_OP_UNAPPROVED');
    assert.equal(applyCalls, 1, '被拒的回放绝不能再触发发布');

    // 原确认逐项一致 → 才回放原回执
    const replay = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1'] }, owner, apply);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.replay, true);
    assert.equal(replay.receipt.receiptId, 'rcpt-gf4');
    assert.equal(applyCalls, 1, '回放不得二次发布');

    // 换绑：绑定代次一变，缓存里的回执立刻作废
    live.bindingEpoch = 2;
    const rebind = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1'] }, owner, apply);
    assert.equal(rebind.ok, false);
    assert.equal(rebind.code, 'STALE_CONTEXT');
    assert.equal(rebind.cachedBindingEpoch, 1);
    assert.equal(rebind.currentBindingEpoch, 2);

    // 切模式：模式版本一变同样作废
    live.bindingEpoch = 1;
    live.modeRevision = 1;
    const remode = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1'] }, owner, apply);
    assert.equal(remode.ok, false);
    assert.equal(remode.code, 'STALE_REVISION');
    assert.equal(remode.cachedModeRevision, 0);
    assert.equal(remode.currentModeRevision, 1);

    // 复原后仍可回放：证明前面拒的是「条件不符」，不是「一律拒」
    live.modeRevision = 0;
    const again = await ctrl.approveMerge({ ...base, approvedSensitiveOps: ['op-1'] }, owner, apply);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.duplicate, true);
    assert.equal(applyCalls, 1);
  });

  await test('GF4 P2-2 在途结案不许误伤：发布期间换上的新卡不被清、旧卡缓存不复活', async () => {
    const dir = makeTemp('r11gf4-inflight-');
    const { ctrl } = makeGf4Controller(dir);
    const { owner, card, baseline, finalHash } = prepareGf4Merge(ctrl);
    let applyCalls = 0;

    const inFlight = ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: card.mergeCardVersion, approvedSensitiveOps: [] },
      owner,
      async () => {
        applyCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ok: true, published: true, receipt: { receiptId: 'rcpt-gf4-inflight', treeHash: finalHash } };
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 5));

    // 恰在宿主发布在途时，另一窗暂存了新卡 B
    const stagedB = ctrl.stageMergeCard({
      mergeCardId: 'mc-gf4-b',
      mergeCardVersion: 1,
      baselineTreeHash: baseline,
      finalTreeHash: finalHash,
      ops: [{ op: 'add', relPath: 'src/b.js', beforeHash: null, afterHash: roleIntegration.sha256Text('b') }],
    });
    assert.equal(stagedB.ok, true, JSON.stringify(stagedB));

    const first = await inFlight;
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(applyCalls, 1);

    const state = ctrl.getState();
    assert.ok(state.pendingMergeCard, '在途完成的旧卡不能把新卡 B 清成 null');
    assert.equal(state.pendingMergeCard.mergeCardId, 'mc-gf4-b');
    assert.equal(state.lastPublishState.settled, false);
    assert.equal(state.lastPublishState.settlementSkippedReason, 'PENDING_CARD_REPLACED');

    // 旧卡迟到的回放走首次路径：STALE_REVISION，且绝不触发发布
    const replayA = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: card.mergeCardVersion, approvedSensitiveOps: [] },
      owner,
      async () => { applyCalls += 1; return { ok: true, published: true }; }
    );
    assert.equal(replayA.ok, false);
    assert.equal(replayA.code, 'STALE_REVISION');
    assert.equal(applyCalls, 1);

    // B 照常可批、发布后自己结案
    const bRes = await ctrl.approveMerge(
      { mergeCardId: 'mc-gf4-b', mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      async () => ({ ok: true, published: true, receipt: { receiptId: 'rcpt-gf4-b', treeHash: finalHash } })
    );
    assert.equal(bRes.ok, true, JSON.stringify(bRes));
    assert.equal(ctrl.getState().pendingMergeCard, null);
    assert.equal(ctrl.getState().lastPublishState.settled, true);
  });

  await test('GF4 P2-2 模式变更后在途发布结案不重建缓存：迟到的成功回执不再回放', async () => {
    const dir = makeTemp('r11gf4-mode-');
    const { ctrl, live } = makeGf4Controller(dir);
    const { owner, card, finalHash } = prepareGf4Merge(ctrl, { sensitiveOps: [{ id: 'op-1' }] });
    let applyCalls = 0;

    const inFlight = ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: card.mergeCardVersion, approvedSensitiveOps: ['op-1'] },
      owner,
      async () => {
        applyCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { ok: true, published: true, receipt: { receiptId: 'rcpt-gf4-mode', treeHash: finalHash } };
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // 发布在途时切了协作模式：宿主把整批待批卡作废
    live.modeRevision = 1;
    ctrl.invalidatePendingOnModeChange('auto', 1);

    const res = await inFlight;
    assert.equal(res.ok, true, '已经发出的成功回执照常返回');
    assert.equal(applyCalls, 1);

    const state = ctrl.getState();
    assert.equal(state.pendingMergeCard, null, '模式变更已作废整批卡');
    assert.equal(state.lastPublishState.settled, false);
    assert.equal(state.lastPublishState.settlementSkippedReason, 'BINDING_OR_MODE_CHANGED');

    // 无缓存 → 迟到回放必须 STALE_REVISION，不能让已作废的回执复活
    const replay = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: card.mergeCardVersion, approvedSensitiveOps: ['op-1'] },
      owner,
      async () => { applyCalls += 1; return { ok: true, published: true }; }
    );
    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'STALE_REVISION');
    assert.equal(applyCalls, 1);
  });

  // ── 6. 架构原文五条必抓变异 ──────────────────────────────────────
  // M1: 开关关或记录失配仍派工
  const m1Probe = (mod) => {
    const dir = makeTemp('r11g2-m1-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-m1',
      getBinding: () => ({ spaceId: 'sp-m1', folderId: 'fld-m1', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => false, // 开关关闭！
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const res = ctrl.proposePlan({ goal: '开关关也试图派工' });
    return Boolean(res && res.ok === true);
  };

  // M2: 信任 IPC 预算
  const m2Probe = (mod) => {
    const dir = makeTemp('r11g2-m2-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-m2',
      getBinding: () => ({ spaceId: 'sp-m2', folderId: 'fld-m2', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const res = ctrl.proposePlan({ goal: '伪造预算', budget: { maxCalls: 9999 } });
    return Boolean(res && res.ok === true);
  };

  // M3: 忽略冲突边
  const m3Probe = (mod) => {
    const dir = makeTemp('r11g2-m3-');
    const baseTree = path.join(dir, 'base');
    const candTree = path.join(dir, 'cand');
    fs.mkdirSync(path.join(baseTree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(baseTree, 'src', 'a.js'), 'exports.a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(baseTree, 'src', 'b.js'), 'exports.b = 2;\n', 'utf8');
    fs.cpSync(baseTree, candTree, { recursive: true });
    fs.writeFileSync(path.join(candTree, 'src', 'a.js'), "const b = require('./b'); exports.a = b;\n", 'utf8');
    const baseGraph = roleDeps.buildDependencyGraph({ root: baseTree, entries: ['src/a.js', 'src/b.js'], complete: true });
    const candGraph = roleDeps.buildDependencyGraph({ root: candTree, entries: ['src/a.js', 'src/b.js'], complete: true });
    const res = mod.checkPostFreezeNewEdges({
      waveTasks: [
        { taskId: 'tA', stageIndex: 0, entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 'tB', stageIndex: 0, entries: ['src/b.js'], writes: ['src/b.js'] },
      ],
      baselineGraph: baseGraph,
      candidateGraph: candGraph,
      approvedPaths: ['src/a.js', 'src/b.js'],
    });
    return Boolean(res && res.hasConflict === false);
  };

  // M4: 少记一次验收调用
  const m4Probe = (budgetMod) => {
    const res = budgetMod.computeRoleSplitAcceptanceReserve({ testerCalls: 1, finalReviewCalls: 1, archReviewCalls: 0 });
    return res.calls < 2;
  };

  // M5: 无合并回执仍发布
  const m5Probe = async (mod) => {
    const dir = makeTemp('r11g2-m5-');
    const { coordinator } = mod.createBindingPublishCoordinator({
      dataDir: dir,
      binding: { spaceId: 'sp-m5', folderId: 'fld-m5', realPath: dir },
    });
    const mergeCard = mod.createMergeConfirmationCard({
      planCard: { planId: 'p1', revision: 1 },
      baselineTreeHash: roleIntegration.sha256Text('b'),
      finalTreeHash: roleIntegration.sha256Text('f'),
      ops: [{ op: 'add', relPath: 'x.js', beforeHash: null, afterHash: roleIntegration.sha256Text('x') }],
      spaceId: 'sp-m5',
      bindingEpoch: 1,
      modeRevision: 0,
    });
    let applyCalls = 0;
    const res = await mod.publishWithMergeReceipt({
      coordinator,
      mergeCard,
      mergeReceipt: null,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'hacked' } }; },
    });
    return applyCalls === 1 || Boolean(res && res.published === true);
  };


  // M6: 只验点名适配器（R11-GF P1-2）
  const m6Probe = (admissionMod) => {
    const dir = makeTemp('r11gf-m6-');
    const fix = makeValidAdmissionFixture(dir, {
      installedAdapters: {
        'role-test-adapter': {
          installed: true,
          toolId: 'role-test-adapter',
          toolVersion: '9.9.9',
          capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
          acceptanceFingerprint: 'f'.repeat(64),
        },
      },
    });
    const registry = JSON.parse(fs.readFileSync(fix.registryPath, 'utf8'));
    const res = admissionMod.verifySelectedAdapters({
      registry,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
    });
    return Boolean(res && res.ok === true);
  };

  // M9: 只扫实装清单（R11-GF2 P2-2）—— 注册表已启用但没实装的适配器会被整轮跳过
  const m9Probe = (admissionMod) => {
    const dir = makeTemp('r11gf2-m9-');
    const fix = makeValidAdmissionFixture(dir, {
      registryAdapters: {
        'ghost-adapter': {
          toolVersion: '1.0.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE],
          acceptanceFingerprint: 'a'.repeat(64),
          enabled: true,
        },
      },
    });
    const res = admissionMod.verifySelectedAdapters({
      registryPath: fix.registryPath,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
    });
    return Boolean(res && res.ok === true);
  };

  // M10: 证据自报步数覆盖宿主核定（R11-GF2 P2-3）
  const m10Probe = (mod) => {
    const treeHash = roleIntegration.sha256Text('tree-m10');
    const res = mod.verifyReleaseEvidence({
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      expectedSteps: 2,
      tests: {
        ok: true,
        ran: true,
        passed: true,
        exitCode: 0,
        treeHash,
        postTreeHash: treeHash,
        totalSteps: 1,
        steps: [{ passed: true, exitCode: 0 }],
      },
      review: { verdict: 'approved', treeHash, reportBytes: 'ok', digest: roleIntegration.sha256Text('ok') },
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-m10' }],
    });
    return Boolean(res && res.releaseEligible === true);
  };

  // M11: 差额卡不要求 C1 复算（R11-GF2 P2-4）
  const m11Probe = (mod) => {
    const dir = makeTemp('r11gf2-m11-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-m11',
      getBinding: () => ({ spaceId: 'sp-m11', folderId: 'fld-m11', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const prop = ctrl.proposePlan({ goal: 'm11', tasks: [{ taskId: 't1', writes: ['src/a.js'] }, { taskId: 't2', writes: ['src/b.js'] }] });
    if (!prop.ok) return false;
    const appr = ctrl.approvePlan(
      { planId: prop.card.planId, revision: 1, maxCalls: prop.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    if (!appr.ok) return false;
    const staged = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/evil.js'], addedCalls: 9 },
      serialOrder: [{ taskId: 't1' }],
      reason: '自算差额',
      recompute: { delta: { addedPaths: [], addedContracts: [], addedCalls: 0 }, serialOrder: [{ taskId: 't1' }] },
    });
    return Boolean(staged && staged.ok === true);
  };

  // M12: ps 不强制 TZ=UTC（R11-GF2 P2-1）
  const m12Probe = (procTimeMod) => {
    const prev = process.env.TZ;
    process.env.TZ = 'Etc/GMT-14';
    try {
      const env = procTimeMod.psExecEnv({ TZ: 'Etc/GMT-14' });
      if (!env || env.TZ !== 'UTC') return true;
      // 再看真实 ps 路径：宿主时区改成 UTC+14 后，读出的值必须仍是 UTC 口径
      let captured = null;
      procTimeMod.readProcessStartTime(process.pid, {
        exec: (cmd, args, opts) => { captured = opts && opts.env; return 'Sun Nov 29 17:51:01 2026'; },
      });
      if (!captured || captured.TZ !== 'UTC') return true;
      const rec = procTimeMod.readProcessStartTime(process.pid);
      return !rec || rec.zone !== 'UTC' || !Number.isSafeInteger(rec.epochMs);
    } finally {
      if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
    }
  };

  // M7: 解析失败判死（R11-GF P1-3）
  const m7Probe = (mod) => {
    const bin = makeTemp('r11gf-m7-bin-');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "ps: 无法识别的输出"\n', { mode: 0o755 });
    const prev = process.env.PATH;
    process.env.PATH = `${bin}:${prev}`;
    try {
      const probe = mod.defaultProbeLockOwner({
        pid: process.pid,
        procStartTime: { zone: 'UTC', epochMs: 1 },
        at: Date.now(),
      });
      return probe.status === 'dead';
    } finally {
      process.env.PATH = prev;
    }
  };

  // M8: 缺步数放行（R11-GF P2-1）
  const m8Probe = (mod) => {
    const treeHash = roleIntegration.sha256Text('tree-m8');
    const reportBytes = 'review approved';
    const res = mod.verifyReleaseEvidence({
      expectedTreeHash: treeHash,
      mergedTreeHash: treeHash,
      baselineTestCommand: 'npm test && npm run lint',
      tests: {
        ok: true,
        ran: true,
        passed: true,
        exitCode: 0,
        treeHash,
        postTreeHash: treeHash,
        steps: [{ passed: true, exitCode: 0 }, { passed: true, exitCode: 0 }],
      },
      review: { verdict: 'approved', treeHash, reportBytes, digest: roleIntegration.sha256Text(reportBytes) },
      candidates: [{ taskId: 't1' }],
      receipts: [{ taskId: 't1', receiptId: 'rcpt-m8' }],
    });
    return res.releaseEligible === true;
  };

  // M13（R11-GF3 ①）：负责人窗父容器不显示分工卡。变异对象是 leader.html 的显示条件本身；
  // 这里做静态判据，真机可见性与真实点击由 Electron 集成用例（test/integration.js）独立计数。
  const m13Probe = (leaderHtml) => {
    if (typeof leaderHtml !== 'string' || !leaderHtml) return true;
    const hasShowBranch = /hasAutonomyCard\s*\|\|\s*hasRoleSplitCard/.test(leaderHtml);
    const hasRevealFn = /function\s+revealRoleSplitOnlyPanel\s*\(/.test(leaderHtml);
    const hasRevealCall = /revealRoleSplitOnlyPanel\(\)\s*;/.test(leaderHtml);
    return !(hasShowBranch && hasRevealFn && hasRevealCall);
  };

  // M14（R11-GF3 ②）：批差额不查 planId / 修订号（旧卡能批进新计划）
  const m14Probe = (mod) => {
    const dir = makeTemp('r11gf3-m14-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-m14',
      getBinding: () => ({ spaceId: 'sp-m14', folderId: 'fld-m14', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const owner = { role: 'owner', id: 'owner' };
    const planA = ctrl.proposePlan({ goal: 'm14-A', tasks: [{ taskId: 't1', writes: ['src/a.js'] }, { taskId: 't2', writes: ['src/b.js'] }] });
    if (!planA.ok) return false;
    if (!ctrl.approvePlan({ planId: planA.card.planId, revision: 1, maxCalls: planA.card.budget.maxCalls }, owner).ok) return false;
    const recompute = { delta: { addedPaths: ['src/c.js'], addedContracts: [], addedCalls: 1 }, serialOrder: [{ taskId: 't1' }] };
    const delta = ctrl.stageDeltaCard({
      delta: { addedPaths: ['src/c.js'], addedCalls: 1 },
      serialOrder: [{ taskId: 't1' }],
      recompute,
    });
    if (!delta.ok) return false;
    const planB = ctrl.proposePlan({ goal: 'm14-B', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    if (!planB.ok) return false;
    if (!ctrl.approvePlan({ planId: planB.card.planId, revision: 1, maxCalls: planB.card.budget.maxCalls }, owner).ok) return false;
    const res = ctrl.approveDelta({ deltaId: delta.deltaCard.deltaId, revision: 1 }, owner);
    return Boolean(res && res.ok === true);
  };

  // M15（R11-GF3 ③）：不存在的日期不回验（Feb 31 被 Date.UTC 悄悄进位后当有效时刻）
  const m15Probe = (procTimeMod) => procTimeMod.parseProcStartTime('Sat Feb 31 10:15:42 2026') !== null;

  // M16（R11-GF3 ④）：tasks:null 被当缺省（凭空放出一张零任务分工卡）
  const m16Probe = (mod) => {
    const dir = makeTemp('r11gf3-m16-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-m16',
      getBinding: () => ({ spaceId: 'sp-m16', folderId: 'fld-m16', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const res = ctrl.proposePlan({ goal: 'm16', tasks: null });
    return Boolean(res && res.ok === true);
  };

  // R11-GF4 变异探针的公共夹具：可变的绑定代次/模式版本 + 一张已暂存的合并卡。
  // R11-I2 ①：带宿主分级证据源的计划控制器夹具。evidenceRef.value 由用例改写，
  // 用来验证「证据缺失 / 未放行 / 证据跑错卡」三条路径都不写已批状态、不占运行槽。
  function makeI2GateRig(mod, spaceId, dir, evidenceRef) {
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      spaceId,
      getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      getDispatchEvidence: () => evidenceRef.value,
      getTrustedProposal: () => defaultTrustedProposal(dir),
      dataDir: path.join(dir, 'data'),
    });
    const owner = { role: 'owner', id: 'owner' };
    const proposed = ctrl.proposePlan({ goal: spaceId, tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    if (!proposed || !proposed.ok) return null;
    return {
      ctrl,
      dir,
      owner,
      proposed,
      approve: () => ctrl.approvePlan(
        { planId: proposed.card.planId, revision: 1, maxCalls: proposed.card.budget.maxCalls },
        owner
      ),
    };
  }

  await test('R11-I2 ② 敏感项唯一严格入口：对象/混合/空白/额外/缺项在首次与迟到两时点全拒，合法字符串清单只发布一次', async () => {
    const dir = makeTemp('r11i2-approve-');
    const { ctrl } = makeGf4Controller(dir);
    const { owner, card, finalHash } = prepareGf4Merge(ctrl, { sensitiveOps: [{ id: 'op-1' }, { id: 'op-2' }] });
    let applyCalls = 0;
    const apply = async () => {
      applyCalls += 1;
      return { ok: true, receipt: { receiptId: 'rcpt-i2', treeHash: finalHash } };
    };
    const badInputs = [
      { label: '对象转键', ops: [{ id: 'op-1' }, { id: 'op-2' }] },
      { label: '混合类型', ops: ['op-1', { id: 'op-2' }] },
      { label: '空白串', ops: ['op-1', '   '] },
      { label: '额外项', ops: ['op-1', 'op-2', 'op-3'] },
      { label: '缺项', ops: ['op-1'] },
      { label: '空数组', ops: [] },
      { label: '非数组字符串', ops: 'op-1' },
      { label: 'null', ops: null },
    ];

    // 首次时点：全部拒绝，且一次 apply 都不跑、待批卡原样留着。
    for (const item of badInputs) {
      const res = await ctrl.approveMerge(
        { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: item.ops },
        owner,
        apply
      );
      assert.equal(res.ok, false, `首次·${item.label} 必须被拒：${JSON.stringify(res)}`);
      assert.equal(res.code, 'SENSITIVE_OP_UNAPPROVED', `首次·${item.label} 拒绝码不对：${JSON.stringify(res)}`);
    }
    assert.equal(applyCalls, 0);
    assert.equal(ctrl.getState().pendingMergeCard.mergeCardId, card.mergeCardId, '拒批后待批卡必须原样留着');

    // 首次成功时点：乱序 + 重复的字符串清单合法，排序后的键集合进回执，只发布一次。
    const okRes = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-2', 'op-1', 'op-1'] },
      owner,
      apply
    );
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.published, true);
    assert.equal(applyCalls, 1);
    assert.equal(ctrl.getState().pendingMergeCard, null);

    // 迟到回放时点：同一批非法输入照样全拒（回放不许把对象 id/path 转成键）。
    for (const item of badInputs) {
      const res = await ctrl.approveMerge(
        { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: item.ops },
        owner,
        apply
      );
      assert.equal(res.ok, false, `回放·${item.label} 必须被拒：${JSON.stringify(res)}`);
      assert.equal(res.code, 'SENSITIVE_OP_UNAPPROVED', `回放·${item.label} 拒绝码不对：${JSON.stringify(res)}`);
      assert.equal(res.replay, true, `回放·${item.label} 必须标记 replay`);
    }
    const replay = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1', 'op-2'] },
      owner,
      apply
    );
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(replay.receipt.receiptId, 'rcpt-i2');
    assert.equal(applyCalls, 1, '回放不许再执行 apply');

    // 解析器本身：输出排序键集合；无敏感项时缺省等价空数组；带空白的值不裁剪。
    assert.deepEqual(
      roleRun.parseApprovedSensitiveOps(['op-2', 'op-1', 'op-1'], [{ id: 'op-1' }, { id: 'op-2' }]).approvedSensitiveOps,
      ['op-1', 'op-2']
    );
    assert.equal(roleRun.parseApprovedSensitiveOps(undefined, []).ok, true);
    assert.equal(roleRun.parseApprovedSensitiveOps(undefined, [{ id: 'op-1' }]).ok, false);
    assert.equal(roleRun.parseApprovedSensitiveOps([' op-1 '], [{ id: 'op-1' }]).ok, false, '带空白的值不裁剪，按缺项拒');
  });

  await test('R11-I2 ③ 结案只归发布赢家：并发第二窗的 duplicate 成功只回原回执，不覆写审计/回放缓存/待批位', async () => {
    const dir = makeTemp('r11i2-settle-');
    const { ctrl } = makeGf4Controller(dir);
    const { owner, card, finalHash } = prepareGf4Merge(ctrl);
    let applyCalls = 0;
    const slowApply = async () => {
      applyCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, receipt: { receiptId: 'rcpt-winner', treeHash: finalHash } };
    };
    const fastApply = async () => {
      applyCalls += 1;
      return { ok: true, receipt: { receiptId: 'rcpt-loser', treeHash: finalHash } };
    };
    const [a, b] = await Promise.all([
      ctrl.approveMerge({ mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, owner, slowApply),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        return ctrl.approveMerge({ mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, owner, fastApply);
      })(),
    ]);
    assert.equal(applyCalls, 1, '同一次发布只允许跑一次 apply');
    const winner = [a, b].find((r) => r && r.published === true);
    const loser = [a, b].find((r) => r && r.ok === true && r.published === false && r.duplicate === true);
    assert.ok(winner, `必须有一个发布赢家：${JSON.stringify({ a, b })}`);
    assert.ok(loser, `必须有一个重复成功窗：${JSON.stringify({ a, b })}`);
    assert.equal(loser.receipt.receiptId, 'rcpt-winner', '重复窗必须拿到赢家回执');
    assert.equal(loser.settlementKey, undefined, '重复窗不许带回结案键');

    const state = ctrl.getState();
    assert.equal(state.lastPublishState.published, true, '审计不许被重复窗的 published:false 冲掉');
    assert.equal(state.lastPublishState.duplicate, false);
    assert.equal(state.lastPublishState.receipt.receiptId, 'rcpt-winner');
    assert.equal(state.lastPublishState.settled, true);
    assert.equal(state.lastPublishState.settlementSkippedReason, null);
    assert.equal(state.lastPublishState.settledBy, 'publish_winner');
    assert.equal(state.pendingMergeCard, null);

    // 回放缓存记的是赢家发布号：迟到请求回放同一份回执，且不再执行 apply。
    const replay = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      () => { throw new Error('回放不许再执行 apply'); }
    );
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.receipt.receiptId, 'rcpt-winner');
    assert.equal(applyCalls, 1);
  });

  await test('R11-I2 ① 计划批准：证据缺失/未放行/证据跑卡一律 CLASSIFICATION_INCOMPLETE 不写已批状态；一版计划只认领一次运行', async () => {
    const dir = makeTemp('r11i2-claim-');
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(roleRun, 'sp-i2', dir, evidenceRef);
    assert.ok(rig, '计划控制器夹具必须可用');
    const planId = rig.proposed.card.planId;

    // 证据缺失 / 结论 false / 证据绑到别的卡 / 证据读取抛错 —— 都不许写已批状态、不占运行槽。
    const noEvidence = rig.approve();
    assert.equal(noEvidence.ok, false, JSON.stringify(noEvidence));
    assert.equal(noEvidence.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(noEvidence.reason, 'EVIDENCE_UNAVAILABLE');

    // R11-I1F ②：派发证据明确写 false、而可信提案是 true —— 跨源矛盾按冲突码拒。
    // 缺字段/非 true 仍按证据不完整（下面 stray 之前那条用例覆盖）。
    evidenceRef.value = { spaceId: 'sp-i2', planId, revision: 1, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: false, needsCompletion: true };
    const blocked = rig.approve();
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.code, 'CLASSIFICATION_CONFLICT');
    assert.equal(blocked.reason, 'DISPATCH_EVIDENCE_CONFLICT');
    assert.equal(blocked.dispatchAllowed, false);
    assert.equal(blocked.trustedDispatchAllowed, true);

    evidenceRef.value = { spaceId: 'sp-i2', planId: 'rsplan-other', revision: 1, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: true };
    const stray = rig.approve();
    assert.equal(stray.ok, false, JSON.stringify(stray));
    assert.equal(stray.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(stray.reason, 'EVIDENCE_SCOPE_MISMATCH');
    assert.deepEqual(stray.mismatchedFields, ['planId']);

    evidenceRef.value = { spaceId: 'sp-i2', planId, revision: 1, bindingEpoch: 2, modeRevision: 0, dispatchAllowed: true };
    const wrongBinding = rig.approve();
    assert.equal(wrongBinding.reason, 'EVIDENCE_SCOPE_MISMATCH');
    assert.deepEqual(wrongBinding.mismatchedFields, ['bindingEpoch']);

    let state = rig.ctrl.getState();
    assert.equal(state.approvedPlanCard, null, '门没开就不许写已批状态');
    assert.equal(state.pendingPlanCard.planId, planId, '待批卡必须原样留着');
    assert.deepEqual(state.planRuns, [], '门没开就不许占运行槽');
    assert.equal(state.planRun, null);

    // 结论放行 → 认领成功，卡上带 claim 与证据来源，运行台账只有一条。
    evidenceRef.value = { spaceId: 'sp-i2', planId, revision: 1, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: true, tier: 'role_split', needsCompletion: false };
    const first = rig.approve();
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.claimState, 'claimed');
    assert.match(first.claimId, /^rsclaim-/);
    state = rig.ctrl.getState();
    assert.equal(state.planRuns.length, 1, JSON.stringify(state.planRuns));
    assert.equal(state.planRuns[0].state, 'claimed');
    assert.equal(state.planRuns[0].claimKey, first.claimKey);
    assert.equal(state.approvedPlanCard.claim.claimId, first.claimId);
    assert.equal(state.approvedPlanCard.dispatchEvidence.source, 'host');
    assert.equal(state.approvedPlanCard.dispatchEvidence.dispatchAllowed, true);

    // 第二次点击同一张卡：STALE_REVISION + duplicate + 原 claimId，绝不新建第二条运行槽。
    const second = rig.approve();
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.code, 'STALE_REVISION');
    assert.equal(second.duplicate, true);
    assert.equal(second.claimId, first.claimId);
    assert.equal(second.runStarted, false);
    assert.equal(rig.ctrl.getState().planRuns.length, 1, '第二次点击不许再认领一条运行');

    // 宿主启动写手：第一次推到 dispatched，第二次只报「已派发」，绝不二次启动。
    const dispatched = rig.ctrl.markPlanDispatched({ planId, revision: 1, claimId: first.claimId });
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
    assert.equal(dispatched.dispatched, true);
    assert.equal(dispatched.claimKey, first.claimKey);
    const again = rig.ctrl.markPlanDispatched({ planId, revision: 1, claimId: first.claimId });
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(again.code, 'STALE_REVISION');
    assert.equal(again.duplicate, true);
    assert.equal(again.runStarted, true);
    assert.equal(rig.ctrl.getState().planRuns[0].state, 'dispatched');
    assert.equal(
      rig.ctrl.markPlanDispatched({ planId, revision: 1, claimId: 'rsclaim-nope' }).ok,
      false,
      '伪造 claimId 不许启动写手'
    );

    // 新建计划不复活旧运行：重新提案后旧 planId/revision 依旧 STALE_REVISION，台账仍只有一条 dispatched。
    const reProposed = rig.ctrl.proposePlan({ goal: 'I2 二次提案', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    assert.equal(reProposed.ok, true, JSON.stringify(reProposed));
    const stale = rig.ctrl.approvePlan({ planId, revision: 1, maxCalls: rig.proposed.card.budget.maxCalls }, rig.owner);
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(stale.code, 'STALE_REVISION');
    state = rig.ctrl.getState();
    assert.equal(state.planRuns.length, 1, '旧运行槽不许被新提案复活或复制');
    assert.equal(state.planRuns[0].state, 'dispatched');

    // 模式变更把卡作废：运行台账仍留档（已派发的运行不能因作废被遗忘），旧卡不再可批。
    rig.ctrl.invalidatePendingOnModeChange('BINDING_OR_MODE_CHANGED');
    state = rig.ctrl.getState();
    assert.equal(state.pendingPlanCard, null);
    assert.equal(state.planRuns.length, 1);
    const afterInvalidate = rig.approve();
    assert.equal(afterInvalidate.ok, false);
    assert.equal(afterInvalidate.code, 'STALE_REVISION');
  });

  await test('R11-I2F ① 证据作用域五项必填：逐项省略×5/全省/错值×5 全拒且不认领，modeRevision:0 合法放行', async () => {
    const dir = makeTemp('r11i2f-scope-');
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(roleRun, 'sp-i2f', dir, evidenceRef);
    assert.ok(rig, '计划控制器夹具必须可用');
    const planId = rig.proposed.card.planId;
    const fullScope = () => ({ spaceId: 'sp-i2f', planId, revision: 1, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: true });

    const expectRejected = (res, label, expectMissing, expectMismatched) => {
      assert.equal(res.ok, false, `${label} 必须被拒：${JSON.stringify(res)}`);
      assert.equal(res.code, 'CLASSIFICATION_INCOMPLETE', `${label} 拒绝码不对：${JSON.stringify(res)}`);
      assert.equal(res.reason, 'EVIDENCE_SCOPE_MISMATCH', `${label} 拒绝原因不对：${JSON.stringify(res)}`);
      assert.deepEqual(res.missingFields || [], expectMissing, `${label} 缺项清单不对：${JSON.stringify(res)}`);
      assert.deepEqual(res.mismatchedFields || [], expectMismatched, `${label} 错值清单不对：${JSON.stringify(res)}`);
      const st = rig.ctrl.getState();
      assert.equal(st.approvedPlanCard, null, `${label}：不许写已批状态`);
      assert.deepEqual(st.planRuns, [], `${label}：不许占运行槽`);
      assert.equal(st.pendingPlanCard.planId, planId, `${label}：待批卡必须原样留着`);
    };

    // 逐项省略 ×5：缺一项就是「证据证明不了自己属于这张卡」。
    for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {
      const evidence = fullScope();
      delete evidence[field];
      evidenceRef.value = evidence;
      expectRejected(rig.approve(), `缺 ${field}`, [field], []);
    }

    // 五项全省：只给结论，作用域一个都拿不出来。
    evidenceRef.value = { dispatchAllowed: true };
    expectRejected(rig.approve(), '五项全省', ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision'], []);

    // 错值 ×5：字段在但指向别的卡/别的群/别的代次/别的模式版本。
    const wrongValues = {
      spaceId: 'sp-other',
      planId: 'rsplan-other',
      revision: 2,
      bindingEpoch: 9,
      modeRevision: 3,
    };
    for (const field of Object.keys(wrongValues)) {
      const evidence = { ...fullScope(), [field]: wrongValues[field] };
      evidenceRef.value = evidence;
      expectRejected(rig.approve(), `错值 ${field}`, [], [field]);
    }

    // modeRevision:0 是合法值（不是「没填」），五项齐全必须放行并认领一条运行。
    evidenceRef.value = fullScope();
    const first = rig.approve();
    assert.equal(first.ok, true, `modeRevision:0 必须放行：${JSON.stringify(first)}`);
    assert.equal(first.claimState, 'claimed');
    const st = rig.ctrl.getState();
    assert.equal(st.approvedPlanCard.dispatchEvidence.source, 'host');
    assert.equal(st.planRuns.length, 1, JSON.stringify(st.planRuns));
    assert.equal(st.planRuns[0].modeRevision, 0);
  });

  await test('R11-I2F ② 迟到回放只回原回执：解锁错误、结案审计、回放缓存、待批位、计划台账全部不动', async () => {
    const dir = makeTemp('r11i2f-replay-');
    const { ctrl } = makeGf4Controller(dir);
    const { owner, card, finalHash } = prepareGf4Merge(ctrl, { sensitiveOps: [{ id: 'op-1' }] });
    let applyCalls = 0;
    const apply = async () => {
      applyCalls += 1;
      return { ok: true, receipt: { receiptId: 'rcpt-i2f', treeHash: finalHash } };
    };
    const published = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1'] },
      owner,
      apply
    );
    assert.equal(published.ok, true, JSON.stringify(published));
    assert.equal(published.published, true);

    // 显式解锁失败把 NOTHING_TO_UNLOCK 留在 lastLockError：迟到回放不许把它抹掉。
    const unlock = await ctrl.unlockPublish({ reason: '人工检查' }, owner);
    assert.equal(unlock.ok, false);
    assert.equal(unlock.code, 'NOTHING_TO_UNLOCK');
    const before = ctrl.getState();
    assert.equal(before.lastLockError.code, 'NOTHING_TO_UNLOCK');

    const replay = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1'] },
      owner,
      () => { throw new Error('回放不许再执行 apply'); }
    );
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.replay, true);
    assert.equal(replay.receipt.receiptId, 'rcpt-i2f');
    assert.equal(applyCalls, 1, '回放不许再跑 apply');

    const after = ctrl.getState();
    assert.equal(after.lastLockError.code, 'NOTHING_TO_UNLOCK', '回放不许改错误状态');
    assert.deepEqual(after.lastPublishState, before.lastPublishState, '回放不许改结案审计');
    assert.deepEqual(after.lastMergeCard, before.lastMergeCard, '回放不许改回放缓存');
    assert.equal(after.pendingMergeCard, before.pendingMergeCard);
    assert.deepEqual(after.planRun, before.planRun);
    assert.deepEqual(after.planRuns, before.planRuns);

    // 连回放两次也一样：只要每次都只回原回执，快照就不该有任何变化。
    const replayAgain = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1'] },
      owner,
      () => { throw new Error('回放不许再执行 apply'); }
    );
    assert.equal(replayAgain.ok, true);
    const finalState = ctrl.getState();
    assert.equal(finalState.lastLockError.code, 'NOTHING_TO_UNLOCK');
    assert.deepEqual(finalState.lastPublishState, before.lastPublishState);
    assert.equal(applyCalls, 1);
  });

  const i2m24Probe = async (mod) => {
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(mod, 'i2m24', makeTemp('r11i2f-m24-'), evidenceRef);
    if (!rig) return false;
    // 五项只给四项（省 modeRevision），结论放行。
    evidenceRef.value = {
      spaceId: 'i2m24',
      planId: rig.proposed.card.planId,
      revision: 1,
      bindingEpoch: 1,
      dispatchAllowed: true,
    };
    const res = rig.approve();
    // 变异体：恢复 !== undefined 跳过 → 缺字段的证据照样批准并认领。
    return Boolean(res && res.ok === true);
  };

  const i2m25Probe = async (mod) => {
    const dir = makeTemp('r11i2f-m25-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId: 'sp-gf4',
      getBinding: () => ({ spaceId: 'sp-gf4', folderId: 'fld-gf4', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const { owner, card, finalHash } = prepareGf4Merge(ctrl, {});
    const published = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      async () => ({ ok: true, receipt: { receiptId: 'rcpt-m25', treeHash: finalHash } })
    );
    if (!published || !published.published) return false;
    const unlock = await ctrl.unlockPublish({ reason: '人工检查' }, owner);
    if (!unlock || unlock.code !== 'NOTHING_TO_UNLOCK') return false;
    const replay = await ctrl.approveMerge(
      { mergeCardId: card.mergeCardId, mergeCardVersion: 1, approvedSensitiveOps: [] },
      owner,
      () => { throw new Error('回放不许再执行 apply'); }
    );
    if (!replay || !replay.ok) return false;
    const state = ctrl.getState();
    // 变异体：回放重新清 lastLockError，把 NOTHING_TO_UNLOCK 抹成 null。
    return state.lastLockError === null;
  };

  const i2m26Probe = async (mod) => {
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(mod, 'i2m26', makeTemp('r11i2g-m26-'), evidenceRef);
    if (!rig) return false;
    // 五项全放原型，自有属性只有 dispatchAllowed:true。
    const inherited = {
      spaceId: 'i2m26',
      planId: rig.proposed.card.planId,
      revision: 1,
      bindingEpoch: 1,
      modeRevision: 0,
    };
    evidenceRef.value = Object.assign(Object.create(inherited), { dispatchAllowed: true });
    const res = rig.approve();
    // 变异体：去掉 hasOwn → 继承来的作用域被当成提供了，照样批准并认领。
    return Boolean(res && res.ok === true);
  };

  // R11-I2 变异探针：每条探针返回 true = 变异体复现了 bug（即被测断言能抓住它）。
  const i2m20Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'i2m20', dir: makeTemp('r11i2-m20-'), sensitiveOps: [{ id: 'op-1' }] });
    if (!rig) return false;
    const first = await rig.ctrl.approveMerge(
      { mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1'] },
      rig.owner,
      rig.apply
    );
    if (!first || !first.ok) return false;
    const leak = await rig.ctrl.approveMerge(
      { mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [{ id: 'op-1' }] },
      rig.owner,
      rig.apply
    );
    return Boolean(leak && leak.ok === true && leak.replay === true);
  };

  const i2m21Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'i2m21', dir: makeTemp('r11i2-m21-') });
    if (!rig) return false;
    let calls = 0;
    const slowApply = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, receipt: { receiptId: 'rcpt-win', treeHash: rig.finalHash } };
    };
    const fastApply = async () => {
      calls += 1;
      return { ok: true, receipt: { receiptId: 'rcpt-lose', treeHash: rig.finalHash } };
    };
    const [a, b] = await Promise.all([
      rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, slowApply),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        return rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, fastApply);
      })(),
    ]);
    assert.equal(calls, 1);
    const winner = [a, b].find((r) => r && r.published === true);
    if (!winner) return false;
    const audit = rig.ctrl.getState().lastPublishState;
    // 变异体：重复窗的 published:false 覆写了赢家结案审计。
    return Boolean(audit && (audit.published === false || audit.duplicate === true));
  };

  const i2m22Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'i2m22', dir: makeTemp('r11i2-m22-') });
    if (!rig) return false;
    const slowApply = () => new Promise((resolve) => setTimeout(
      () => resolve({ ok: true, receipt: { receiptId: 'rcpt-a', treeHash: rig.finalHash } }),
      40
    ));
    const pending = rig.ctrl.approveMerge(
      { mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] },
      rig.owner,
      slowApply
    );
    await new Promise((r) => setTimeout(r, 10));
    const stagedB = rig.ctrl.stageMergeCard({
      mergeCardId: 'mc-b',
      mergeCardVersion: 1,
      baselineTreeHash: rig.baseline,
      finalTreeHash: roleIntegration.sha256Text('i2m22-b-final'),
      ops: [{ op: 'add', relPath: 'src/b.js', beforeHash: null, afterHash: roleIntegration.sha256Text('b') }],
    });
    if (!stagedB || !stagedB.ok) return false;
    const res = await pending;
    if (!res || !res.ok) return false;
    // 变异体：旧响应把发布期间换上的新卡 B 清掉了。
    return rig.ctrl.getState().pendingMergeCard === null;
  };

  const i2m23Probe = async (mod) => {
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(mod, 'i2m23', makeTemp('r11i2-m23-'), evidenceRef);
    if (!rig) return false;
    // 作用域五项齐全，只把结论设成不放行——这样探针只测 dispatchAllowed 闸门本身。
    evidenceRef.value = {
      spaceId: 'i2m23',
      planId: rig.proposed.card.planId,
      revision: 1,
      bindingEpoch: 1,
      modeRevision: 0,
      dispatchAllowed: false,
      needsCompletion: true,
    };
    const res = rig.approve();
    // 变异体：dispatchAllowed !== true 也照批（写已批状态、占运行槽）。
    return Boolean(res && res.ok === true);
  };

  await test('R11-I2F 变异：恢复 !== undefined 跳过 / 回放重新清 lastLockError 全部被捕获，真实实现全拦', async () => {
    assert.equal(await i2m24Probe(roleRun), false, '真实实现：缺字段的证据不许批准');
    assert.equal(await i2m25Probe(roleRun), false, '真实实现：回放不许清错误状态');

    // M24：作用域检查退回「缺字段就跳过」
    const mut24 = loadRoleRunMutant([
      ["    for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {\n      if (!Object.hasOwn(evidence, field) || evidence[field] === undefined) {\n        missingFields.push(field);\n        continue;\n      }\n      if (evidence[field] !== expectedScope[field]) mismatchedFields.push(field);\n    }",
       "    for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {\n      const value = evidence[field];\n      if (value === undefined) continue; // 变异点：恢复 !== undefined 跳过\n      if (value !== expectedScope[field]) mismatchedFields.push(field);\n    }"],
    ]);
    assert.equal(await i2m24Probe(mut24), true, 'M24（恢复 !== undefined 跳过）必须被捕获');

    // M25：回放成功分支重新清 lastLockError
    const mut25 = loadRoleRunMutant([
      ['    return {\n      ok: true,\n      duplicate: true,\n      replay: true,',
       '    lastLockError = null; // 变异点：回放重新清错误状态\n    return {\n      ok: true,\n      duplicate: true,\n      replay: true,'],
    ]);
    assert.equal(await i2m25Probe(mut25), true, 'M25（回放重新清 lastLockError）必须被捕获');
  });

  await test('R11-I2G 自有属性检查：五项各放原型×5 / 全放原型 / dispatchAllowed 放原型 一律拒批，自有齐全仍放行', async () => {
    const dir = makeTemp('r11i2g-own-');
    const evidenceRef = { value: null };
    const rig = makeI2GateRig(roleRun, 'sp-i2g', dir, evidenceRef);
    assert.ok(rig, '计划控制器夹具必须可用');
    const planId = rig.proposed.card.planId;
    const ownScope = () => ({ spaceId: 'sp-i2g', planId, revision: 1, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: true });
    const expectRejected = (res, label, expectMissing) => {
      assert.equal(res.ok, false, `${label} 必须被拒：${JSON.stringify(res)}`);
      assert.equal(res.code, 'CLASSIFICATION_INCOMPLETE', `${label} 拒绝码不对：${JSON.stringify(res)}`);
      assert.equal(res.reason, 'EVIDENCE_SCOPE_MISMATCH', `${label} 拒绝原因不对：${JSON.stringify(res)}`);
      assert.deepEqual(res.missingFields || [], expectMissing, `${label} 缺项清单不对：${JSON.stringify(res)}`);
      const st = rig.ctrl.getState();
      assert.equal(st.approvedPlanCard, null, `${label}：不许写已批状态`);
      assert.deepEqual(st.planRuns, [], `${label}：不许占运行槽`);
      assert.equal(st.pendingPlanCard.planId, planId, `${label}：待批卡必须原样留着`);
    };

    // 五项各放原型：继承来的值再对也不算提供。
    for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {
      const own = ownScope();
      const inheritedValue = own[field];
      delete own[field];
      const prototype = { [field]: inheritedValue };
      evidenceRef.value = Object.assign(Object.create(prototype), own);
      assert.equal(Object.hasOwn(evidenceRef.value, field), false, `探针构造失败：${field} 必须在原型上`);
      expectRejected(rig.approve(), `原型放 ${field}`, [field]);
    }

    // 五项全放原型，只留自有 dispatchAllowed。
    const inheritedAll = { spaceId: 'sp-i2g', planId, revision: 1, bindingEpoch: 1, modeRevision: 0 };
    evidenceRef.value = Object.assign(Object.create(inheritedAll), { dispatchAllowed: true });
    expectRejected(rig.approve(), '五项全放原型', ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']);

    // dispatchAllowed 放原型、五项自有：结论不是自有属性，不算宿主结论。
    evidenceRef.value = Object.assign(Object.create({ dispatchAllowed: true }), {
      spaceId: 'sp-i2g', planId, revision: 1, bindingEpoch: 1, modeRevision: 0,
    });
    const inheritedConclusion = rig.approve();
    assert.equal(inheritedConclusion.ok, false, `原型放 dispatchAllowed 必须被拒：${JSON.stringify(inheritedConclusion)}`);
    assert.equal(inheritedConclusion.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(inheritedConclusion.reason, 'DISPATCH_NOT_ALLOWED');
    assert.equal(rig.ctrl.getState().approvedPlanCard, null);
    assert.deepEqual(rig.ctrl.getState().planRuns, []);

    // 自有属性齐全（普通对象）→ 照常放行并认领一次。
    evidenceRef.value = ownScope();
    const ok = rig.approve();
    assert.equal(ok.ok, true, `自有齐全必须放行：${JSON.stringify(ok)}`);
    assert.equal(rig.ctrl.getState().planRuns.length, 1);
  });

  await test('R11-I2G 变异：去掉 hasOwn 被捕获，真实实现拦住原型伪造作用域', async () => {
    assert.equal(await i2m26Probe(roleRun), false, '真实实现：继承来的作用域字段不许当提供');

    const mut26 = loadRoleRunMutant([
      ["      if (!Object.hasOwn(evidence, field) || evidence[field] === undefined) {",
       "      if (evidence[field] === undefined) { // 变异点：去掉 hasOwn"],
    ]);
    assert.equal(await i2m26Probe(mut26), true, 'M26（去掉 hasOwn）必须被捕获');
  });

  await test('R11-I2 变异：回放把对象转键 / 重复成功覆写审计 / 旧响应清新卡 / 未放行也批计划 全部被捕获，真实实现全部拦住', async () => {
    // 真实实现自检：四条探针都不许复现 bug。
    assert.equal(await i2m20Probe(roleRun), false, '真实实现：回放不许把对象转键');
    assert.equal(await i2m21Probe(roleRun), false, '真实实现：重复成功不许覆写结案审计');
    assert.equal(await i2m22Probe(roleRun), false, '真实实现：旧响应不许清新卡');
    assert.equal(await i2m23Probe(roleRun), false, '真实实现：未放行不许批计划');

    // M20：回放把对象转键（退回宽容归一）
    const mut20 = loadRoleRunMutant([
      ['    const requestedOpsCheck = parseApprovedSensitiveOps(payload.approvedSensitiveOps, rec.sensitiveOps);\n    if (!requestedOpsCheck.ok) return { ...requestedOpsCheck, replay: true };\n    const requestedOps = requestedOpsCheck.approvedSensitiveOps;',
       '    const requestedOps = normalizeMergeOpKeys(payload.approvedSensitiveOps); // 变异点：回放把对象转键'],
    ]);
    assert.equal(await i2m20Probe(mut20), true, 'M20（回放把对象转键）必须被捕获');

    // M21：重复成功覆写审计（不区分赢家、重复窗照写结案状态）
    const mut21 = loadRoleRunMutant([
      ['    if (isPublishWinner && settledPublishKeys.has(publishSettlementKey)) {',
       '    if (false) { // 变异点：重复成功也结案'],
      ['    if (isPublishWinner) {\n      lastLockError = null;',
       '    if (pubRes && pubRes.ok) {\n      lastLockError = null;'],
      ['    } else if (pubRes && pubRes.ok) {\n      // R11-I2 ③（GF4R P3）：重复成功（另一窗已是赢家）只回原回执，一律不动结案审计、\n      // 回放缓存、待批位与 lastLockError——否则败者的 published:false 会把赢家的结案记录冲掉。\n      return pubRes;\n    } else if (pubRes) {',
       '    } else if (pubRes) {'],
    ]);
    assert.equal(await i2m21Probe(mut21), true, 'M21（重复成功覆写审计）必须被捕获');

    // M22：旧响应清新卡（结案不看当前待批卡与作用域）
    const mut22 = loadRoleRunMutant([
      ['      const settleHere = Boolean(stillCurrentCard && scopeUnchanged);',
       '      const settleHere = true; // 变异点：旧响应清新卡'],
    ]);
    assert.equal(await i2m22Probe(mut22), true, 'M22（旧响应清新卡）必须被捕获');

    // M23：未放行也批（dispatchAllowed 闸门被拆）
    const mut23 = loadRoleRunMutant([
      ["    if (!Object.hasOwn(evidence, 'dispatchAllowed') || evidence.dispatchAllowed !== true) {\n      // R11-I1F ②：只有「证据明确写了 false」才算与可信提案矛盾；缺字段/非 true 仍是证据不完整。\n      const verdict = !Object.hasOwn(evidence, 'dispatchAllowed')",
       "    if (false) {\n      const verdict = !Object.hasOwn(evidence, 'dispatchAllowed')"],
      ["    if (dispatchGate.classification && dispatchGate.classification.dispatchAllowed !== true) {",
       "    if (false && dispatchGate.classification && dispatchGate.classification.dispatchAllowed !== true) { // 变异点：连冲突检查一起拆"],
    ]);
    assert.equal(await i2m23Probe(mut23), true, 'M23（未放行也批计划）必须被捕获');
  });

  function makeMutantMergeRig(mod, { spaceId, dir, sensitiveOps = [] }) {
    const fix = makeValidAdmissionFixture(dir);
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const ctrl = mod.createRoleSplitController({
      getDispatchEvidence: (req) => defaultDispatchEvidence(req),
      getTrustedProposal: () => defaultTrustedProposal(dir),
      spaceId,
      getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
    });
    const owner = { role: 'owner', id: 'owner' };
    const finalHash = roleIntegration.sha256Text(`${spaceId}-final`);
    const baseline = roleIntegration.sha256Text(`${spaceId}-baseline`);
    const plan = ctrl.proposePlan({ goal: spaceId, tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    if (!plan || !plan.ok) return null;
    if (!ctrl.approvePlan({ planId: plan.card.planId, revision: 1, maxCalls: plan.card.budget.maxCalls }, owner).ok) return null;
    const staged = ctrl.stageMergeCard({
      mergeCardId: `mc-${spaceId}`,
      mergeCardVersion: 1,
      baselineTreeHash: baseline,
      finalTreeHash: finalHash,
      ops: [{ op: 'add', relPath: 'src/a.js', beforeHash: null, afterHash: roleIntegration.sha256Text('a') }],
      ...(sensitiveOps.length > 0 ? { sensitiveOps } : {}),
    });
    if (!staged || !staged.ok) return null;
    return {
      ctrl,
      live,
      owner,
      finalHash,
      baseline,
      cardId: `mc-${spaceId}`,
      receiptId: `rcpt-${spaceId}`,
      apply: async () => ({ ok: true, published: true, receipt: { receiptId: `rcpt-${spaceId}`, treeHash: finalHash } }),
    };
  }

  // M17（R11-GF4 ①）：回放不验敏感项 —— 少批敏感项的迟到请求照样拿回原回执
  const m17Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'm17', dir: makeTemp('r11gf4-m17-'), sensitiveOps: [{ id: 'op-1' }] });
    if (!rig) return false;
    const first = await rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: ['op-1'] }, rig.owner, rig.apply);
    if (!first || !first.ok) return false;
    const leak = await rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, rig.apply);
    return Boolean(leak && leak.ok === true);
  };

  // M18（R11-GF4 ①）：回放不验绑定代次 —— 换绑后的迟到请求照样拿回原回执
  const m18Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'm18', dir: makeTemp('r11gf4-m18-') });
    if (!rig) return false;
    const first = await rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, rig.apply);
    if (!first || !first.ok) return false;
    rig.live.bindingEpoch = 2;
    const leak = await rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, rig.apply);
    return Boolean(leak && leak.ok === true);
  };

  // M19（R11-GF4 ②）：结案无条件清待批卡 —— 在途发布完成把期间新暂存的卡一起清掉
  const m19Probe = async (mod) => {
    const rig = makeMutantMergeRig(mod, { spaceId: 'm19', dir: makeTemp('r11gf4-m19-') });
    if (!rig) return false;
    const inFlight = rig.ctrl.approveMerge({ mergeCardId: rig.cardId, mergeCardVersion: 1, approvedSensitiveOps: [] }, rig.owner, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true, published: true, receipt: { receiptId: rig.receiptId, treeHash: rig.finalHash } };
    });
    await new Promise((resolve) => setTimeout(resolve, 4));
    const stagedB = rig.ctrl.stageMergeCard({
      mergeCardId: 'mc-m19-b',
      mergeCardVersion: 1,
      baselineTreeHash: rig.baseline,
      finalTreeHash: rig.finalHash,
      ops: [{ op: 'add', relPath: 'src/b.js', beforeHash: null, afterHash: roleIntegration.sha256Text('b') }],
    });
    if (!stagedB || !stagedB.ok) return false;
    const first = await inFlight;
    if (!first || !first.ok) return false;
    return rig.ctrl.getState().pendingMergeCard === null;
  };

  await test('架构必抓变异（五条 + R11-GF 三条 + R11-GF2 四条 + R11-GF3 四条 + R11-GF4 三条：父容器隐藏/批差额不查 planId/日期不回验/null 当缺省/回放不验敏感项/回放不验绑定代次/结案无条件清待批卡）全部被捕获，且真实实现自检全拦截', async () => {
    // 真实实现自检
    assert.equal(m1Probe(roleRun), false);
    assert.equal(m2Probe(roleRun), false);
    assert.equal(m3Probe(roleRun), false);
    assert.equal(m4Probe(require('../project/leader-budget')), false);
    assert.equal(await m5Probe(roleRun), false);
    assert.equal(m6Probe(admission), false);
    assert.equal(m7Probe(roleRun), false);
    assert.equal(m8Probe(roleRun), false);
    assert.equal(m9Probe(admission), false);
    assert.equal(m10Probe(roleRun), false);
    assert.equal(m11Probe(roleRun), false);
    assert.equal(m12Probe(roleProcTime), false);
    const leaderHtmlPath = path.join(__dirname, '..', 'leader.html');
    assert.equal(m13Probe(fs.readFileSync(leaderHtmlPath, 'utf8')), false);
    assert.equal(m14Probe(roleRun), false);
    assert.equal(m15Probe(roleProcTime), false);
    assert.equal(m16Probe(roleRun), false);
    assert.equal(await m17Probe(roleRun), false);
    assert.equal(await m18Probe(roleRun), false);
    assert.equal(await m19Probe(roleRun), false);

    // M1
    const mut1 = loadRoleRunMutant([
      ['const admission = checkAdmission(payload);\n    if (!admission.ok) return admission;',
       'const admission = { ok: true, implVersion: "fake", acceptanceReportSha256: "0".repeat(64), verifiedAdapters: {} }; // 变异点：绕过准入'],
    ]);
    assert.equal(m1Probe(mut1), true, 'M1（开关关或记录失配仍派工）必须被捕获');

    // M2
    const mut2 = loadRoleRunMutant([
      ['const allowed = roleSplitAllowedIpcFields(operation);',
       'const allowed = new Set(Object.keys(payload)); // 变异点：白名单退化成放行，信任 IPC 预算字段'],
    ]);
    assert.equal(m2Probe(mut2), true, 'M2（信任 IPC 预算）必须被捕获');

    // M3
    const mut3 = loadRoleRunMutant([
      ['if (verdict.conflict) {\n        conflicts.push({ taskA: a.taskId, taskB: b.taskId, reasons: verdict.reasons || [] });\n      }',
       'if (false && verdict.conflict) { // 变异点：忽略冻结后新边冲突\n        conflicts.push({ taskA: a.taskId, taskB: b.taskId, reasons: verdict.reasons || [] });\n      }'],
    ]);
    assert.equal(m3Probe(mut3), true, 'M3（忽略冲突边）必须被捕获');

    // M4
    const mut4 = loadRoleRunMutant([
      ['const calls = safeTester + safeFinal + safeArch;',
       'const calls = Math.max(0, safeTester + safeFinal + safeArch - 1); // 变异点：少记一次验收调用'],
    ], 'leader-budget.js');
    assert.equal(m4Probe(mut4), true, 'M4（少记一次验收调用）必须被捕获');

    // M5
    const mut5 = loadRoleRunMutant([
      ['const receiptCheck = validateMergeReceipt({ mergeCard, mergeReceipt });\n  if (!receiptCheck.ok) {',
       'const receiptCheck = { ok: true }; // 变异点：无合并回执仍发布\n  if (!receiptCheck.ok) {'],
    ]);
    assert.equal(await m5Probe(mut5), true, 'M5（无合并回执仍发布）必须被捕获');

    // M6：只验点名适配器
    const mut6 = loadRoleRunMutant([
      ['for (const toolId of [...checkedScope].sort()) {',
       'for (const toolId of []) { // 变异点：只验点名适配器'],
    ], 'role-admission.js');
    assert.equal(m6Probe(mut6), true, 'M6（只验点名适配器）必须被捕获');

    // M9：只扫实装清单（注册表已启用的漏验）
    const mut9 = loadRoleRunMutant([
      ['...Object.keys(reg.adapters).filter((id) => isPlainRecord(reg.adapters[id]) && reg.adapters[id].enabled !== false),',
       '...(false ? Object.keys(reg.adapters) : []), // 变异点：只扫实装清单'],
    ], 'role-admission.js');
    assert.equal(m9Probe(mut9), true, 'M9（只扫实装清单）必须被捕获');

    // M10：证据自报步数覆盖宿主
    const mut10 = loadRoleRunMutant([
      ['const evidenceStepsMismatch = hostSteps !== null && evidenceClaimedSteps !== null && evidenceClaimedSteps !== hostSteps;',
       'const evidenceStepsMismatch = false; // 变异点：不核对证据自报步数'],
      ["const authoritativeTests = hostSteps !== null && tests && typeof tests === 'object'",
       "const authoritativeTests = hostSteps !== null && tests && typeof tests === 'object' && !Number.isInteger(tests.totalSteps) // 变异点：证据自报步数优先"],
    ]);
    assert.equal(m10Probe(mut10), true, 'M10（证据步数覆盖宿主）必须被捕获');

    // M11：差额卡不要求 C1 复算
    const mut11 = loadRoleRunMutant([
      ['    if (\n      !sameStringList(stagedPaths, host.addedPaths)',
       '    if (false && (\n      !sameStringList(stagedPaths, host.addedPaths)'],
      ['      || stagedCalls !== host.addedCalls\n    ) {',
       '      || stagedCalls !== host.addedCalls\n    )) { // 变异点：差额与复算不一致也收'],
    ]);
    assert.equal(m11Probe(mut11), true, 'M11（差额卡无复算也收）必须被捕获');

    // M12：ps 不强制 TZ=UTC
    const mut12 = loadRoleRunMutant([
      ['TZ: PROC_START_TIME_ZONE, LC_ALL: \'C\'',
       'LC_ALL: \'C\''],
    ], 'role-proc-time.js');
    assert.equal(m12Probe(mut12), true, 'M12（ps 不强制 TZ=UTC）必须被捕获');

    // M7：解析失败判死
    const mut7 = loadRoleRunMutant([
      ["    if (!currentStart || !Number.isSafeInteger(currentStart.epochMs)) {\n      return { status: 'uncertain', reason: 'PROC_START_TIME_UNVERIFIABLE', pid };",
       "    if (!currentStart || !Number.isSafeInteger(currentStart.epochMs)) {\n      return { status: 'dead', evidence: { pid, reason: 'PID_REUSED' } }; // 变异点：读不到启动时刻也判死"],
    ]);
    assert.equal(m7Probe(mut7), true, 'M7（解析失败判死）必须被捕获');

    // M8：缺步数放行
    const mut8 = loadRoleRunMutant([
      ['if (!Number.isInteger(computedExpectedSteps)) {',
       'if (false) { // 变异点：缺步数直接放行'],
    ]);
    assert.equal(m8Probe(mut8), true, 'M8（缺步数放行）必须被捕获');

    // M13：负责人窗父容器不显示分工卡（把显示条件里的分工卡分支摘掉）
    const leaderHtml = fs.readFileSync(leaderHtmlPath, 'utf8');
    const mut13Html = leaderHtml
      .replace('if (hasAutonomyCard || hasRoleSplitCard) {', 'if (hasAutonomyCard) { // 变异点：父容器不显示分工卡')
      .replace(/revealRoleSplitOnlyPanel\(\)\s*;/g, '/* 变异点：不再显式打开父容器 */');
    assert.notEqual(mut13Html, leaderHtml, 'M13 变异锚点必须命中 leader.html');
    assert.equal(m13Probe(mut13Html), true, 'M13（父容器不显示分工卡）必须被捕获');
    assert.equal(m13Probe(leaderHtml.replace(/function\s+revealRoleSplitOnlyPanel\s*\(/, 'function removedReveal(')), true,
      'M13 变体（缺显式打开父容器的函数）也必须被捕获');

    // M14：批差额不比对 planId / 修订号
    const mut14 = loadRoleRunMutant([
      ['    if (\n      pendingDeltaCard.invalidated\n      || !currentApproved',
       '    if (false && (\n      pendingDeltaCard.invalidated\n      || !currentApproved'],
      ['      || pendingDeltaCard.planRevision !== currentApproved.revision\n    ) {',
       '      || pendingDeltaCard.planRevision !== currentApproved.revision\n    )) { // 变异点：批差额不比对 planId/修订号'],
    ]);
    assert.equal(m14Probe(mut14), true, 'M14（旧差额卡批到新计划）必须被捕获');

    // M15：不存在的日期不回验
    const mut15 = loadRoleRunMutant([
      ["  const back = new Date(epochMs);\n  if (\n    back.getUTCFullYear() !== year ||\n    back.getUTCMonth() !== month ||\n    back.getUTCDate() !== day ||\n    back.getUTCHours() !== hour ||\n    back.getUTCMinutes() !== minute ||\n    back.getUTCSeconds() !== second\n  ) {\n    return null;\n  }",
       '  // 变异点：不存在的日期不回验'],
    ], 'role-proc-time.js');
    assert.equal(m15Probe(mut15), true, 'M15（日期不回验）必须被捕获');

    // M16：tasks:null 当缺省
    const mut16 = loadRoleRunMutant([
      ["  if (tasks === undefined) return { ok: true, tasks: [] };\n  if (tasks === null) return fail('INVALID_TASKS', 'tasks 显式传 null 不被当作缺省：请省略该字段或传数组。');",
       '  if (tasks === undefined || tasks === null) return { ok: true, tasks: [] }; // 变异点：null 当缺省'],
    ]);
    assert.equal(m16Probe(mut16), true, 'M16（tasks:null 当缺省）必须被捕获');

    // M17：回放不验敏感项
    const mut17 = loadRoleRunMutant([
      // R11-I2 ②：回放侧的严格解析入口先被拆掉（退回对象转键），否则「不验敏感项」还会被它挡住。
      ['    const requestedOpsCheck = parseApprovedSensitiveOps(payload.approvedSensitiveOps, rec.sensitiveOps);\n    if (!requestedOpsCheck.ok) return { ...requestedOpsCheck, replay: true };\n    const requestedOps = requestedOpsCheck.approvedSensitiveOps;',
       '    const requestedOps = normalizeMergeOpKeys(payload.approvedSensitiveOps); // 变异点：回放把对象转键'],
      ['    const receiptCheck = validateMergeReceipt({ mergeCard: replayCard, mergeReceipt: replayReceipt });\n    if (!receiptCheck.ok) return { ...receiptCheck, replay: true };\n    // 逐项一致：多批、少批、换键都不算「原确认」，一律按首次的敏感项拒绝码拒掉。\n    if (!sameStringList(requestedOps, rec.approvedSensitiveOps)) {',
       '    const receiptCheck = { ok: true }; // 变异点：回放不验敏感项\n    if (false) {'],
    ]);
    assert.equal(await m17Probe(mut17), true, 'M17（回放不验敏感项）必须被捕获');

    // M18：回放不验绑定代次
    const mut18 = loadRoleRunMutant([
      ['    if (rec.spaceId !== spaceId || rec.bindingEpoch !== (binding.bindingEpoch ?? 0)) {',
       '    if (false) { // 变异点：回放不验绑定代次'],
    ]);
    assert.equal(await m18Probe(mut18), true, 'M18（回放不验绑定代次）必须被捕获');

    // M19：结案无条件清待批卡
    const mut19 = loadRoleRunMutant([
      ['      const settleHere = Boolean(stillCurrentCard && scopeUnchanged);',
       '      const settleHere = true; // 变异点：结案无条件清待批卡'],
    ]);
    assert.equal(await m19Probe(mut19), true, 'M19（结案无条件清待批卡）必须被捕获');
  });

  // ── R11-I4 ①：派发前复验 + 执行编排（同批互斥真的跑起来）────────────────
  // 夹具：绑定的绑代次/模式/是否有绑定都可在批准后改动，用来造「批完就变」的现场。
  function makeI4Rig(dir, spaceId, mod = roleRun) {
    const fix = makeValidAdmissionFixture(dir);
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0, binding: true };
    const held = { proposed: null };
    const ctrl = mod.createRoleSplitController({
      spaceId,
      getBinding: () => (live.binding
        ? { spaceId, folderId: `fld-${spaceId}`, bindingEpoch: live.bindingEpoch, realPath: dir }
        : null),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      // 派发证据如实反映「此刻」的绑定与模式：批准时一致，之后改动只有派发前复验能抓。
      getDispatchEvidence: () => {
        const card = held.proposed;
        if (!card) return null;
        return {
          spaceId,
          planId: card.card.planId,
          revision: 1,
          bindingEpoch: live.bindingEpoch,
          modeRevision: live.modeRevision,
          dispatchAllowed: true,
          needsCompletion: false,
          tier: 'architecture',
        };
      },
      getTrustedProposal: () => defaultTrustedProposal(dir),
      dataDir: path.join(dir, 'data'),
    });
    const owner = { role: 'owner', id: 'owner' };
    const proposed = ctrl.proposePlan({ goal: spaceId, tasks: [{ taskId: 't1', writes: ['src/a.js'] }] });
    held.proposed = proposed;
    return {
      ctrl,
      live,
      dir,
      owner,
      proposed,
      approve: () => ctrl.approvePlan(
        { planId: proposed.card.planId, revision: 1, maxCalls: proposed.card.budget.maxCalls },
        owner
      ),
    };
  }

  await test('R11-I4 ① 派发前复验：换绑/改模式/卡作废/伪造认领一律 STALE_CONTEXT 且不推到 dispatched', async () => {
    // 正常路径：批准 → 复验通过 → 推到 dispatched。
    const okRig = makeI4Rig(makeTemp('r11i4-disp-ok-'), 'i4-disp-ok');
    const okFirst = okRig.approve();
    assert.equal(okFirst.ok, true, JSON.stringify(okFirst));
    const dispatched = okRig.ctrl.markPlanDispatched({ planId: okRig.proposed.card.planId, revision: 1, claimId: okFirst.claimId });
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
    assert.equal(okRig.ctrl.getState().planRuns[0].state, 'dispatched');

    // 换绑代次：批准之后、派发之前换了绑定 —— 必须拒。
    const bindRig = makeI4Rig(makeTemp('r11i4-disp-bind-'), 'i4-disp-bind');
    const bindFirst = bindRig.approve();
    assert.equal(bindFirst.ok, true, JSON.stringify(bindFirst));
    bindRig.live.bindingEpoch = 2;
    const bindRefused = bindRig.ctrl.markPlanDispatched({ planId: bindRig.proposed.card.planId, revision: 1, claimId: bindFirst.claimId });
    assert.equal(bindRefused.ok, false, JSON.stringify(bindRefused));
    assert.equal(bindRefused.code, 'STALE_CONTEXT');
    assert.equal(bindRefused.reason, 'DISPATCH_CONTEXT_MISMATCH');
    assert.ok(bindRefused.mismatched.includes('bindingEpoch'), JSON.stringify(bindRefused));
    assert.equal(bindRig.ctrl.getState().planRuns[0].state, 'claimed', '拒了就不许把运行槽推到 dispatched');

    // 解绑：连绑定都没有，写手一律不启动。
    const unboundRig = makeI4Rig(makeTemp('r11i4-disp-unbound-'), 'i4-disp-unbound');
    const unboundFirst = unboundRig.approve();
    assert.equal(unboundFirst.ok, true, JSON.stringify(unboundFirst));
    unboundRig.live.binding = false;
    const unboundRefused = unboundRig.ctrl.markPlanDispatched({ planId: unboundRig.proposed.card.planId, revision: 1, claimId: unboundFirst.claimId });
    assert.equal(unboundRefused.ok, false, JSON.stringify(unboundRefused));
    assert.equal(unboundRefused.code, 'STALE_CONTEXT');
    assert.equal(unboundRefused.reason, 'DISPATCH_BINDING_MISSING');

    // 改协作模式：模式不允许或模式修订号变了都拒。
    const modeRig = makeI4Rig(makeTemp('r11i4-disp-mode-'), 'i4-disp-mode');
    const modeFirst = modeRig.approve();
    assert.equal(modeFirst.ok, true, JSON.stringify(modeFirst));
    modeRig.live.mode = 'group';
    modeRig.live.modeRevision = 1;
    const modeRefused = modeRig.ctrl.markPlanDispatched({ planId: modeRig.proposed.card.planId, revision: 1, claimId: modeFirst.claimId });
    assert.equal(modeRefused.ok, false, JSON.stringify(modeRefused));
    assert.equal(modeRefused.code, 'STALE_CONTEXT');
    assert.ok(
      ['DISPATCH_MODE_NOT_ALLOWED', 'DISPATCH_CONTEXT_MISMATCH'].includes(modeRefused.reason),
      JSON.stringify(modeRefused)
    );

    // 切到独立模式：已批卡随模式作废，运行槽保留在 claimed，绝不因「卡没了」而静默派发。
    const staleRig = makeI4Rig(makeTemp('r11i4-disp-stale-'), 'i4-disp-stale');
    const staleFirst = staleRig.approve();
    assert.equal(staleFirst.ok, true, JSON.stringify(staleFirst));
    staleRig.live.mode = 'independent';
    staleRig.live.modeRevision = 1;
    staleRig.ctrl.invalidatePendingOnModeChange('independent', 1);
    assert.equal(staleRig.ctrl.getState().approvedPlanCard, null, '独立模式下已批卡必须作废');
    const staleRefused = staleRig.ctrl.markPlanDispatched({ planId: staleRig.proposed.card.planId, revision: 1, claimId: staleFirst.claimId });
    assert.equal(staleRefused.ok, false, JSON.stringify(staleRefused));
    assert.equal(staleRefused.code, 'STALE_CONTEXT');
    assert.equal(staleRig.ctrl.getState().planRuns[0].state, 'claimed');
  });

  await test('R11-I4 ② 执行编排：波内真并发、写手失败整轮中止、同波新边要差额卡、步数一律宿主核定', async () => {
    const dir = makeTemp('r11i4-exec-');
    defaultTrustedProposal(dir);
    const graph = roleDeps.buildDependencyGraph({ root: dir, entries: ['src/a.js', 'src/b.js'] });
    const fakeController = (extra = {}) => ({
      markPlanDispatched: () => ({ ok: true, dispatched: true, claimId: 'rsclaim-fake', claimKey: 'k-fake' }),
      ...extra,
    });

    // 两块互不冲突的模块：同一波、真的并发跑，波次与并发峰值都可核对。
    let active = 0;
    let peak = 0;
    const order = [];
    const parallel = await roleExecution.runRoleSplitExecution({
      controller: fakeController(),
      planId: 'plan-i4',
      revision: 1,
      claimId: 'rsclaim-fake',
      tasks: [
        { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 't2', entries: ['src/b.js'], writes: ['src/b.js'] },
      ],
      dependencyGraph: graph,
      startWriter: async ({ task }) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(task.taskId);
        await new Promise((resolve) => setTimeout(resolve, 6));
        active -= 1;
        return { ok: true, taskId: task.taskId };
      },
    });
    assert.equal(parallel.ok, true, JSON.stringify(parallel));
    assert.deepEqual(parallel.waves, [['t1', 't2']]);
    assert.equal(peak, 2, '同波两个写手必须真的并发（峰值 2）');
    assert.deepEqual(order.slice().sort(), ['t1', 't2']);
    assert.equal(parallel.writerResults.length, 2);

    // 派发闸门：控制器说不许派发，写手一次都不许启动。
    let started = 0;
    const refused = await roleExecution.runRoleSplitExecution({
      controller: { markPlanDispatched: () => ({ ok: false, code: 'STALE_CONTEXT', reason: 'DISPATCH_CONTEXT_MISMATCH' }) },
      planId: 'plan-i4',
      revision: 1,
      tasks: [{ taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] }],
      dependencyGraph: graph,
      startWriter: async () => { started += 1; return { ok: true }; },
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.stage, 'dispatch');
    assert.equal(refused.code, 'STALE_CONTEXT');
    assert.equal(started, 0, '派发闸门没过绝不许启动写手');

    // 写手失败：整轮中止，不冻结、不发布。
    let freezeCalls = 0;
    const writerFailed = await roleExecution.runRoleSplitExecution({
      controller: fakeController(),
      planId: 'plan-i4',
      revision: 1,
      claimId: 'rsclaim-fake',
      tasks: [
        { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 't2', entries: ['src/b.js'], writes: ['src/b.js'] },
      ],
      dependencyGraph: graph,
      startWriter: async ({ task }) => (task.taskId === 't1'
        ? { ok: false, code: 'WRITER_FAILED', detail: '写手崩了' }
        : { ok: true }),
      freeze: async () => { freezeCalls += 1; return { ok: true }; },
    });
    assert.equal(writerFailed.ok, false, JSON.stringify(writerFailed));
    assert.equal(writerFailed.stage, 'writers');
    assert.equal(writerFailed.code, 'WRITER_FAILED');
    assert.deepEqual(writerFailed.failed.map((item) => item.taskId), ['t1']);
    assert.equal(freezeCalls, 0, '有写手失败就不许进冻结');

    // 同波里两任务写同一文件：冻结复算检出新边 → 必须先补差额卡。
    const conflicting = await roleExecution.runRoleSplitExecution({
      controller: fakeController(),
      planId: 'plan-i4',
      revision: 1,
      claimId: 'rsclaim-fake',
      tasks: [
        { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 't2', entries: ['src/a.js'], writes: ['src/a.js'] },
      ],
      waves: [[
        { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 't2', entries: ['src/a.js'], writes: ['src/a.js'] },
      ]],
      dependencyGraph: graph,
      approvedPaths: ['src/b.js'],
      startWriter: async () => ({ ok: true }),
    });
    assert.equal(conflicting.ok, false, JSON.stringify(conflicting));
    assert.equal(conflicting.stage, 'freeze-conflict');
    assert.equal(conflicting.code, 'DELTA_APPROVAL_REQUIRED');
    assert.deepEqual(conflicting.delta.addedPaths, ['src/a.js']);
    assert.equal(conflicting.discardParallelDiffs, true);

    // 宿主算不出步数：一步都不许往发布判定里走。
    const noSteps = await roleExecution.runRoleSplitExecution({
      controller: fakeController(),
      planId: 'plan-i4',
      revision: 1,
      claimId: 'rsclaim-fake',
      tasks: [{ taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] }],
      dependencyGraph: graph,
      startWriter: async () => ({ ok: true }),
      release: { baselineTestCommand: '', tests: { totalSteps: 1 } },
    });
    assert.equal(noSteps.ok, false, JSON.stringify(noSteps));
    assert.equal(noSteps.stage, 'release');
    assert.equal(noSteps.code, 'MISSING_TEST_STEP_PLAN');

    // 证据自报 1 步、宿主核定 2 步：按宿主口径拦成 TESTS_PARTIAL。
    const stepMismatch = await roleExecution.runRoleSplitExecution({
      controller: fakeController(),
      planId: 'plan-i4',
      revision: 1,
      claimId: 'rsclaim-fake',
      tasks: [{ taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] }],
      dependencyGraph: graph,
      startWriter: async () => ({ ok: true }),
      release: {
        baselineTestCommand: 'node test',
        approvedExtraSteps: 1,
        tests: { totalSteps: 1, passed: true },
      },
    });
    assert.equal(stepMismatch.ok, false, JSON.stringify(stepMismatch));
    assert.equal(stepMismatch.stage, 'release');
    assert.equal(stepMismatch.expectedSteps, 2, '步数必须按宿主核定（基线 1 + 获批追加 1）');
    assert.ok(
      stepMismatch.releaseEvidence.blockers.some((blocker) => blocker.code === 'TESTS_PARTIAL'),
      JSON.stringify(stepMismatch.releaseEvidence.blockers)
    );
  });

  await test('R11-I4 ③ 宿主传输凭证：正文自称的回显不再算数，凭证只能用宿主读到的元数据造', async () => {
    assert.equal(roleExecution.hostExpectedSteps({ baselineTestCommand: 'node test' }), 1);
    assert.equal(roleExecution.hostExpectedSteps({ baselineTestCommand: 'node test', approvedExtraSteps: 2 }), 3);
    assert.equal(roleExecution.hostExpectedSteps({ baselineTestCommand: '' }), null);

    let meta = { model: 'deepseek-chat', toolId: 'codex-cli', family: 'deepseek', adapterId: 'adapter-x' };
    const registry = roleHostEvidence.createHostTransportRegistry();
    const invoke = roleExecution.createExecutionEchoInvoker({
      registry,
      invoke: async () => ({ ok: true, response: { text: '写手正文' }, meta }),
    });
    const call = {
      callId: 'call-i4-1',
      sessionId: 'sess-i4',
      stageId: 'stage-i4',
      treeHash: 'tree-i4',
      role: 'writer',
      roleId: 'w1',
      requestedModel: 'deepseek-chat',
      toolId: 'codex-cli',
    };
    const echoed = await invoke({ call });
    assert.equal(echoed.ok, true, JSON.stringify(echoed));
    assert.equal(registry.has('call-i4-1'), true);
    assert.equal(echoed.transport.model, 'deepseek-chat');

    // 正文里自称 adapter-response 的 echo 不能替代凭证。
    const forged = roleHostEvidence.resolveEchoFromTransport({
      transport: { ...echoed.transport },
      bound: call,
      requireHostTransport: true,
    });
    assert.equal(forged.ok, false, JSON.stringify(forged));
    assert.equal(forged.code, 'UNKNOWN_VENDOR');
    assert.equal(forged.reason, 'ECHO_TRANSPORT_UNTRUSTED');

    const wrongCall = roleHostEvidence.resolveEchoFromTransport({
      transport: echoed.transport,
      bound: { ...call, callId: 'call-i4-other' },
      requireHostTransport: true,
    });
    assert.equal(wrongCall.ok, false, JSON.stringify(wrongCall));
    assert.equal(wrongCall.code, 'ECHO_CONTEXT_MISMATCH');
    assert.equal(wrongCall.reason, 'TRANSPORT_CALL_MISMATCH');

    // 适配器没给宿主可读元数据：拿不到凭证，不算证据。
    meta = null;
    const noMeta = await invoke({ call: { ...call, callId: 'call-i4-2' } });
    assert.equal(noMeta.ok, false, JSON.stringify(noMeta));
    assert.equal(noMeta.code, 'UNKNOWN_VENDOR');
    assert.equal(noMeta.reason, 'ECHO_TRANSPORT_MISSING');
  });

  await test('R11-I4 ④ 分段包装接 verifyActualEcho：写手正文自称 adapter-response 不算证据，凭证与正文矛盾一律拒', async () => {
    const registryEntries = [
      { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
      { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
      { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
    ];
    const approval = roleHostEvidence.verifyVendorSelection({
      selection: {
        writers: [{ roleId: 'w1', vendor: 'gpt-5' }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
      },
      registryEntries,
    });
    assert.equal(approval.ok, true, JSON.stringify(approval));
    const call = {
      callId: 'call-df-1',
      sessionId: 'sess-df',
      stageId: 'stage-write',
      treeHash: 'tree-df',
      role: 'writer',
      roleId: 'w1',
      requestedModel: 'gpt-5',
    };
    const registry = roleHostEvidence.createHostTransportRegistry();
    const invoke = roleExecution.createExecutionEchoInvoker({
      registry,
      invoke: async () => ({
        ok: true,
        // 写手正文把 echo 写全了、还自称 adapter-response —— 这份自称在宿主眼里什么都不是。
        response: { text: '写手正文', echo: { source: 'adapter-response', model: 'gpt-5' } },
        meta: { model: 'gpt-5', toolId: 'codex-cli', family: 'openai' },
      }),
    });
    const echoed = await invoke({ call, phase: 'writer' });
    assert.equal(echoed.ok, true, JSON.stringify(echoed));

    // ① 只拿正文自称（没有宿主凭证）→ 拒。
    const bodyOnly = roleHostEvidence.verifyActualEcho({
      approval: approval.selection,
      registryEntries,
      call,
      response: echoed.response,
      expect: { stageId: call.stageId, treeHash: call.treeHash },
      requireHostTransport: true,
    });
    assert.equal(bodyOnly.ok, false, JSON.stringify(bodyOnly));
    assert.equal(bodyOnly.code, 'UNKNOWN_VENDOR');
    assert.equal(bodyOnly.reason, 'ECHO_TRANSPORT_MISSING');

    // ② 宿主凭证在手 → 通过，厂商按凭证解析。
    const withTransport = roleHostEvidence.verifyActualEcho({
      approval: approval.selection,
      registryEntries,
      call,
      response: echoed.response,
      transport: echoed.transport,
      requireHostTransport: true,
      expect: { stageId: call.stageId, treeHash: call.treeHash },
    });
    assert.equal(withTransport.ok, true, JSON.stringify(withTransport));
    assert.equal(withTransport.vendor, 'openai');
    assert.match(withTransport.echoFingerprint, /^[0-9a-f]{64}$/);

    // ③ 正文与凭证矛盾（正文说 gpt-5，凭证说是别的模型）→ TRANSPORT_CONFLICT，不认正文也不认凭证。
    const conflicting = roleHostEvidence.verifyActualEcho({
      approval: approval.selection,
      registryEntries,
      call,
      response: { echo: { source: 'adapter-response', model: 'gpt-5-azure' } },
      transport: echoed.transport,
      requireHostTransport: true,
    });
    assert.equal(conflicting.ok, false, JSON.stringify(conflicting));
    assert.equal(conflicting.code, 'ECHO_CONTEXT_MISMATCH');
    assert.equal(conflicting.reason, 'TRANSPORT_CONFLICT');
    assert.equal(conflicting.field, 'model');
  });

  await test('R11-I4 ⑤ 控制器兜底：卡上有「选角×实装」绑定而批准时证据缺一侧 → SELECTION_ADAPTER_UNBOUND 不批不认领', async () => {
    const dir = makeTemp('r11i4-bind-');
    const base = defaultTrustedProposal(dir);
    const admissionFix = makeValidAdmissionFixture(dir);
    const registryEntries = [
      { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
      { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
      { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
    ];
    const toolIds = ['codex-cli', 'ds-cli', 'kimi-cli'];
    const fpOf = (toolId) => admission.computeAdapterFingerprint({
      toolId,
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      binaryDigest: `bin-${toolId}`,
    });
    const adapters = {};
    const installed = {};
    for (const toolId of toolIds) {
      const fp = fpOf(toolId);
      adapters[toolId] = {
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
        enabled: true,
      };
      installed[toolId] = {
        installed: true,
        toolId,
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
      };
    }
    const adapterEvidenceInput = {
      registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters },
      installedAdapters: installed,
      requiredAdapters: toolIds.map((toolId) => ({
        toolId,
        requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE,
      })),
      catalogs: [
        { toolId: 'codex-cli', model: 'gpt-5', family: 'openai' },
        { toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' },
        { toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' },
      ],
      modelSelection: {
        writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
        testers: [{ roleId: 't1', toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' }],
        reviewers: [{ roleId: 'r1', toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' }],
      },
    };
    const vendorSelection = {
      selection: {
        writers: [{ roleId: 'w1', vendor: 'gpt-5' }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
      },
      registryEntries,
    };
    let withAdapterEvidence = true;
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const spaceId = 'sp-i4-bind';
    const ctrl = roleRun.createRoleSplitController({
      spaceId,
      getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: admissionFix.recordPath,
        registryPath: admissionFix.registryPath,
        acceptanceManifest: admissionFix.acceptanceManifest,
        installedAdapters: admissionFix.installedAdapters,
        requiredAdapters: admissionFix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
      getTrustedProposal: () => ({
        evidence: base.evidence,
        vendorSelection,
        ...(withAdapterEvidence ? { adapterEvidence: adapterEvidenceInput } : {}),
      }),
      getDispatchEvidence: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        dispatchAllowed: true,
        needsCompletion: false,
        policyVersion: 'r11-i4-test',
        tier: 'architecture',
        fastTrackKind: null,
      }),
    });
    const owner = { role: 'owner', id: 'owner' };
    const proposed = ctrl.proposePlan({ goal: '绑定兜底', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.match(proposed.card.selectionAdapterBindingFingerprint, /^[0-9a-f]{64}$/, '两侧证据齐时卡上必须留绑定指纹');

    // 批准时宿主只交出证据、不给适配器证据 → 卡上的绑定无法复算，必须拒批。
    withAdapterEvidence = false;
    const approved = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: proposed.card.revision,
      expectedModeRevision: proposed.card.modeRevision,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(approved.ok, false, JSON.stringify(approved));
    assert.equal(approved.code, 'SELECTION_ADAPTER_UNBOUND');
    // R11-I4F ②：缺的是「复算侧的实装证据」这一整组，按组缺失报 EVIDENCE_MISSING
    // （BINDING_EVIDENCE_MISSING 留给「两组都在、但绑定指纹算不出来」的窄场景）。
    assert.equal(approved.reason, 'SELECTION_ADAPTER_EVIDENCE_MISSING');
    assert.ok(approved.missing.includes('fresh.adapterEvidence'), JSON.stringify(approved.missing));
    assert.equal(ctrl.getState().approvedPlanCard, null, '缺一侧证据时不得写已批卡');
    assert.equal(ctrl.getState().planRuns.length, 0, '缺一侧证据时不得认领运行槽');
  });

  // ── R11-I4F ②：两组证据同时为空也必须拒批 ────────────────────────────────
  await test('R11-I4F ② 选角与实装两组同时为空：卡面与复算指纹全为 null → SELECTION_ADAPTER_UNBOUND 不批不认领', async () => {
    const dir = makeTemp('r11i4f-empty-');
    const fix = makeValidAdmissionFixture(dir);
    const base = defaultTrustedProposal(dir);
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const ctrl = roleRun.createRoleSplitController({
      spaceId: 'sp-i4f-empty',
      getBinding: () => ({ spaceId: 'sp-i4f-empty', folderId: 'fld-i4f-empty', bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
      // 两组都是 null：旧实现会把「卡面 null + 复算 null」当成一致而放行。
      getTrustedProposal: () => ({ evidence: base.evidence, vendorSelection: null, adapterEvidence: null }),
      getDispatchEvidence: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        dispatchAllowed: true,
        needsCompletion: false,
        policyVersion: 'r11-i4f-test',
        tier: 'architecture',
        fastTrackKind: null,
      }),
    });
    const owner = { role: 'owner', id: 'owner' };
    const proposed = ctrl.proposePlan({ goal: '两组同空', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.equal(proposed.card.vendorSelectionFingerprint, null, '没采到选角时卡面指纹必须是 null');
    assert.equal(proposed.card.adapterEvidenceFingerprint, null, '没采到实装时必须留 null');

    const approved = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: proposed.card.revision,
      expectedModeRevision: proposed.card.modeRevision,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(approved.ok, false, JSON.stringify(approved));
    assert.equal(approved.code, 'SELECTION_ADAPTER_UNBOUND');
    assert.equal(approved.reason, 'SELECTION_ADAPTER_EVIDENCE_MISSING');
    assert.deepEqual(approved.missing.slice().sort(), [
      'card.adapterEvidenceFingerprint',
      'card.vendorSelectionFingerprint',
      'fresh.adapterEvidence',
      'fresh.vendorSelection',
    ].sort());
    assert.equal(ctrl.getState().approvedPlanCard, null, '两组同空时不得写已批卡');
    assert.equal(ctrl.getState().planRuns.length, 0, '两组同空时不得认领运行槽');
  });

  // ── R11-I4F ③：成对绑定必须精确到工具，不是「同家族就算对上」───────────────
  await test('R11-I4F ③ 同家族点名 tool-A、实装选中 tool-B → SELECTION_ADAPTER_MISMATCH 不批', async () => {
    const dir = makeTemp('r11i4f-tool-');
    const fix = makeValidAdmissionFixture(dir);
    const base = defaultTrustedProposal(dir);
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const ctrl = roleRun.createRoleSplitController({
      spaceId: 'sp-i4f-tool',
      getBinding: () => ({ spaceId: 'sp-i4f-tool', folderId: 'fld-i4f-tool', bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
      // 选角点名的是「openai 家族里的另一个工具」，实装证据里能通过的只有 codex-cli。
      getTrustedProposal: () => ({
        evidence: base.evidence,
        vendorSelection: {
          selection: {
            writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: 'codex-cli-alt' }],
            testers: [{ roleId: 't1', vendor: 'deepseek-chat', family: 'deepseek', toolId: 'ds-cli' }],
            reviewers: [{ roleId: 'r1', vendor: 'kimi-k2', family: 'kimi', toolId: 'kimi-cli' }],
          },
          registryEntries: base.vendorSelection.registryEntries,
        },
        adapterEvidence: base.adapterEvidence,
      }),
      getDispatchEvidence: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        dispatchAllowed: true,
        needsCompletion: false,
        policyVersion: 'r11-i4f-test',
        tier: 'architecture',
        fastTrackKind: null,
      }),
    });
    const owner = { role: 'owner', id: 'owner' };
    // 绑定在出卡时就要算：点名 tool-A、实装 tool-B 连卡都出不来（更不可能被批准）。
    const proposed = ctrl.proposePlan({ goal: '工具错配', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
    assert.equal(proposed.ok, false, JSON.stringify(proposed));
    assert.equal(proposed.code, 'SELECTION_ADAPTER_MISMATCH');
    assert.equal(proposed.reason, 'SELECTION_TOOL_MISMATCH');
    assert.equal(proposed.roleId, 'w1');
    assert.equal(proposed.selectionToolId, 'codex-cli-alt');
    assert.equal(proposed.adapterToolId, 'codex-cli');
    assert.equal(ctrl.getState().pendingPlanCard, null, '工具错配时不得留待批卡');
    assert.equal(ctrl.getState().approvedPlanCard, null);
  });

  // ── R11-I4F ④：命中 claimId 也要核对调用参数里的 planId/revision ────────────
  await test('R11-I4F ④ 派发时调用参数的 planId/revision 与认领记录不符 → STALE_CONTEXT 不推 dispatched', async () => {
    const dir = makeTemp('r11i4f-mark-');
    const rig = makeI4Rig(dir, 'sp-i4f-mark');
    const approved = rig.approve();
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const claim = rig.ctrl.getPlanRuns()[0];
    assert.ok(claim && claim.claimId, '批准后必须有认领记录');

    const wrongPlan = rig.ctrl.markPlanDispatched({ planId: 'rsplan-not-mine', revision: 1, claimId: claim.claimId });
    assert.equal(wrongPlan.ok, false, JSON.stringify(wrongPlan));
    assert.equal(wrongPlan.code, 'STALE_CONTEXT');
    assert.equal(wrongPlan.reason, 'DISPATCH_CLAIM_ARGUMENT_MISMATCH');
    assert.ok(wrongPlan.mismatched.includes('planId'));
    assert.equal(rig.ctrl.getPlanRuns()[0].state, 'claimed', '参数不符不得推进状态');

    const wrongRevision = rig.ctrl.markPlanDispatched({ planId: claim.planId, revision: 99, claimId: claim.claimId });
    assert.equal(wrongRevision.ok, false, JSON.stringify(wrongRevision));
    assert.equal(wrongRevision.reason, 'DISPATCH_CLAIM_ARGUMENT_MISMATCH');
    assert.ok(wrongRevision.mismatched.includes('revision'));

    const right = rig.ctrl.markPlanDispatched({ planId: claim.planId, revision: claim.revision, claimId: claim.claimId });
    assert.equal(right.ok, true, JSON.stringify(right));
    assert.equal(rig.ctrl.getPlanRuns()[0].state, 'dispatched');
  });

  // ── R11-I4G：选角侧字段口径、宿主按角色能力选人、选角外壳、包装器实际模型 ──────
  // 三组证据都造在真实入口上：注册表/已装清单/目录带能力表，选角与实装逐成员对齐。
  function makeI4gRig(dir, overrides = {}) {
    const fix = makeValidAdmissionFixture(dir);
    const base = defaultTrustedProposal(dir);
    const registryEntries = [
      { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
      { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
      { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
    ];
    const toolIds = ['codex-cli', 'ds-cli', 'kimi-cli'];
    const adapters = {};
    const installed = {};
    for (const toolId of toolIds) {
      const fp = admission.computeAdapterFingerprint({
        toolId,
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        binaryDigest: `bin-${toolId}`,
      });
      adapters[toolId] = {
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
        enabled: true,
      };
      installed[toolId] = {
        installed: true,
        toolId,
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: fp,
      };
    }
    // 目录带能力表：codex-cli 能写（projectWrite），ds-cli / kimi-cli 只能复核（review）。
    const catalogs = [
      { toolId: 'codex-cli', model: 'gpt-5', family: 'openai', capabilities: ['projectWrite'] },
      { toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek', capabilities: ['review'] },
      { toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi', capabilities: ['review'] },
    ];
    const selection = overrides.selection || {
      writers: [{ roleId: 'w1', vendor: 'gpt-5' }],
      testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
      reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
    };
    const modelSelection = overrides.modelSelection || {
      writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
      testers: [{ roleId: 't1', toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' }],
      reviewers: [{ roleId: 'r1', toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' }],
    };
    const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
    const spaceId = overrides.spaceId || 'sp-i4g';
    const ctrl = roleRun.createRoleSplitController({
      spaceId,
      getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: live.bindingEpoch, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
      getAdmissionConfig: () => ({
        recordPath: fix.recordPath,
        registryPath: fix.registryPath,
        acceptanceManifest: fix.acceptanceManifest,
        installedAdapters: fix.installedAdapters,
        requiredAdapters: fix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
      getTrustedProposal: () => ({
        evidence: base.evidence,
        vendorSelection: { selection, registryEntries },
        adapterEvidence: {
          registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters },
          installedAdapters: installed,
          requiredAdapters: toolIds.map((toolId) => ({
            toolId,
            requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE,
          })),
          catalogs,
          modelSelection,
        },
      }),
      getDispatchEvidence: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        dispatchAllowed: true,
        needsCompletion: false,
        policyVersion: 'r11-i4g-test',
        tier: 'architecture',
        fastTrackKind: null,
      }),
    });
    return { ctrl, owner: { role: 'owner', id: 'owner' }, selection, modelSelection, catalogs, toolIds };
  }

  const approveOf = (rig, card) => rig.ctrl.approvePlan({
    planId: card.planId,
    revision: card.revision,
    expectedModeRevision: card.modeRevision,
    maxCalls: card.budget.maxCalls,
  }, rig.owner);

  await test('R11-I4G ① 选角侧自有 toolId:undefined 走完整出卡→批准：PARTY_TOOL_ID_INVALID，不批不认领', async () => {
    const rig = makeI4gRig(makeTemp('r11i4g-sel-'));
    const proposed = rig.ctrl.proposePlan({ goal: '选角字段口径', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, rig.owner);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));

    // 出卡之后才让宿主在选角里塞「自有 toolId: undefined」——绑定关系一点没变。
    rig.selection.writers[0] = { ...rig.selection.writers[0], toolId: undefined };
    const approved = approveOf(rig, proposed.card);
    assert.equal(approved.ok, false, JSON.stringify(approved));
    assert.equal(approved.code, 'INVALID_PARTY');
    assert.equal(approved.reason, 'PARTY_TOOL_ID_INVALID');
    assert.equal(approved.roleId, 'w1');
    assert.equal(approved.toolIdType, 'undefined');
    assert.ok(!Object.hasOwn(approved, 'claimId'), '被拒时不得发认领号');
    assert.equal(rig.ctrl.getState().approvedPlanCard, null, '被拒时不得写已批卡');
    assert.equal(rig.ctrl.getState().planRuns.length, 0, '被拒时不得认领运行槽');

    // 对照：真把键删掉（= 没点名）必须还能批，缺省与显式无效值不能混为一谈。
    delete rig.selection.writers[0].toolId;
    const approvedAgain = approveOf(rig, proposed.card);
    assert.equal(approvedAgain.ok, true, JSON.stringify(approvedAgain));
    assert.match(String(approvedAgain.claimId || ''), /^rsclaim-/, '正常批准必须给认领号');

    // 另外三种显式无效值同样在规范化前被拒。
    for (const [label, value, type] of [['空串', '', 'string'], ['纯空白', '   ', 'string'], ['数字', 42, 'number'], ['null', null, 'null']]) {
      const rigX = makeI4gRig(makeTemp('r11i4g-selx-'), { spaceId: `sp-i4g-${type}` });
      const card = rigX.ctrl.proposePlan({ goal: `选角字段口径-${label}`, tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, rigX.owner);
      assert.equal(card.ok, true, JSON.stringify(card));
      rigX.selection.writers[0] = { ...rigX.selection.writers[0], toolId: value };
      const rejected = approveOf(rigX, card.card);
      assert.equal(rejected.ok, false, `${label}: ${JSON.stringify(rejected)}`);
      assert.equal(rejected.reason, 'PARTY_TOOL_ID_INVALID', label);
      assert.equal(rejected.toolIdType, type, label);
      assert.equal(rigX.ctrl.getState().planRuns.length, 0, `${label} 不得认领`);
    }
  });

  await test('R11-I4G ② 宿主按角色能力选人：只有复核工具时拒绝出卡；控制器兜底拒批不认领', async () => {
    // 目录里只登记复核类工具（cli-reviewer:*，能力只有 review）——写手位无人可用。
    const reviewerOnly = [
      { toolId: 'cli-reviewer:kiro', kind: 'cli_reviewer', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
      { toolId: 'cli-reviewer:codebuddy', kind: 'cli_reviewer', model: 'hunyuan-t1', family: 'tencent', capabilities: ['review'] },
      { toolId: 'cli-reviewer:zhipu', kind: 'gateway_reviewer', model: 'glm-4.7-flash', family: 'zhipu', capabilities: ['review'] },
    ];
    const installedOnlyReviewers = Object.fromEntries(reviewerOnly.map((entry) => [entry.toolId, {
      installed: true,
      toolId: entry.toolId,
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
      acceptanceFingerprint: admission.computeAdapterFingerprint({
        toolId: entry.toolId,
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        binaryDigest: `bin-${entry.toolId}`,
      }),
    }]));
    const noWriter = roleHostEvidence.buildRoleVendorEvidence({
      registry: null,
      installedAdapters: installedOnlyReviewers,
      requiredAdapters: [],
      catalogs: reviewerOnly,
      descriptors: [],
    });
    assert.equal(noWriter.ok, false, JSON.stringify(noWriter));
    assert.equal(noWriter.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(noWriter.reason, 'WRITER_TOOL_NOT_WRITABLE');
    assert.equal(noWriter.role, 'writers');

    // 有可写工具时，写手位只能落在那件可写工具上，测试员/复核员各取一家、三方异厂。
    // R11-I5A4（P2-1）：内置 sandbox-writer:qoder 是请求回填工具已被选人层排除，夹具改用非回填写手工具。
    const withWriter = reviewerOnly.map((entry) => ({ ...entry }));
    withWriter.push({ toolId: 'sandbox-writer:stub-writer', kind: 'sandbox_executor', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite'] });
    const installedWithWriter = {
      ...installedOnlyReviewers,
      'sandbox-writer:stub-writer': {
        installed: true,
        toolId: 'sandbox-writer:stub-writer',
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: admission.computeAdapterFingerprint({
          toolId: 'sandbox-writer:stub-writer',
          toolVersion: '1.0.0',
          capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
          binaryDigest: 'bin-sandbox-writer:stub-writer',
        }),
      },
    };
    // R11-I5A ⑥：测试位无条件要求 tester_text_channel，夹具必须补一件宿主私有通道工具。
    installedWithWriter['role-test-adapter'] = {
      installed: true,
      toolId: 'role-test-adapter',
      toolVersion: '1.0.0',
      capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
      acceptanceFingerprint: admission.computeAdapterFingerprint({
        toolId: 'role-test-adapter',
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL],
        binaryDigest: 'bin-role-test-adapter',
      }),
    };
    // R11-I5A3 ⑤：通道工具的模型也要过厂商策略，目录里必须写明它跑的是哪个模型。
    withWriter.push({ toolId: 'role-test-adapter', kind: 'tester', model: 'kimi-k2', family: 'host', capabilities: [] });
    const picked = roleHostEvidence.buildRoleVendorEvidence({
      registry: null,
      installedAdapters: installedWithWriter,
      requiredAdapters: [],
      catalogs: withWriter,
      descriptors: [],
    });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    assert.equal(picked.vendorSelection.selection.writers[0].toolId, 'sandbox-writer:stub-writer', '写手位必须落在有写能力的工具上');
    assert.equal(picked.vendorSelection.selection.testers[0].toolId, 'role-test-adapter', '测试位必须落在通道工具上');
    const pickedFamilies = [
      picked.vendorSelection.selection.writers[0].family,
      picked.vendorSelection.selection.testers[0].family,
      picked.vendorSelection.selection.reviewers[0].family,
    ];
    assert.equal(new Set(pickedFamilies).size, 3, `三方必须异厂：${pickedFamilies.join('/')}`);

    // 控制器兜底：哪怕宿主硬把只有 review 能力的 ds-cli 摆到写手位，批准侧也必须拒。
    const rig = makeI4gRig(makeTemp('r11i4g-cap-'), {
      spaceId: 'sp-i4g-cap',
      selection: {
        writers: [{ roleId: 'w1', vendor: 'deepseek-chat', toolId: 'ds-cli' }],
        testers: [{ roleId: 't1', vendor: 'kimi-k2', toolId: 'kimi-cli' }],
        reviewers: [{ roleId: 'r1', vendor: 'gpt-5', toolId: 'codex-cli' }],
      },
      modelSelection: {
        writers: [{ roleId: 'w1', toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' }],
        testers: [{ roleId: 't1', toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' }],
        reviewers: [{ roleId: 'r1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
      },
    });
    // 宿主真把只有 review 能力的 ds-cli 摆到写手位 → 出卡这一步就该拦（不出卡、不认领）。
    const refused = rig.ctrl.proposePlan({ goal: '复核工具当写手', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, rig.owner);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(refused.reason, 'WRITER_TOOL_NOT_WRITABLE');
    assert.equal(rig.ctrl.getState().pendingPlanCard, null, '没有写手能力时不得出卡');
    assert.equal(rig.ctrl.getState().planRuns.length, 0, '不得认领运行槽');

    // 控制器兜底：出卡时写手是能写的 codex-cli，批准前目录把它降级成只有 review，
    // 绑定关系与两侧指纹都没变——也必须被「写手位必须有写能力」拦住。
    const okRig = makeI4gRig(makeTemp('r11i4g-cap2-'), { spaceId: 'sp-i4g-cap2' });
    const card = okRig.ctrl.proposePlan({ goal: '写手能力被降级', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, okRig.owner);
    assert.equal(card.ok, true, JSON.stringify(card));
    okRig.catalogs[0].capabilities = ['review'];
    const approved = approveOf(okRig, card.card);
    assert.equal(approved.ok, false, JSON.stringify(approved));
    assert.equal(approved.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(approved.reason, 'WRITER_TOOL_NOT_WRITABLE');
    assert.equal(approved.toolId, 'codex-cli');
    assert.ok(!Object.hasOwn(approved, 'claimId'), '不得发认领号');
    assert.equal(okRig.ctrl.getState().approvedPlanCard, null);
    assert.equal(okRig.ctrl.getState().planRuns.length, 0);
  });

  await test('R11-I4G ③ 只改选角外壳（绑定关系不变）→ 独立选角指纹必须抓到并拒批', async () => {
    const rig = makeI4gRig(makeTemp('r11i4g-shell-'), { spaceId: 'sp-i4g-shell' });
    const proposed = rig.ctrl.proposePlan({ goal: '选角外壳漂移', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, rig.owner);
    assert.equal(proposed.ok, true, JSON.stringify(proposed));

    // 绑定指纹只看 (group, roleId, toolId, family, model)：外壳字段不在里面。
    const bindingBefore = roleHostEvidence.bindSelectionToAdapterEvidence({
      selection: rig.selection,
      adapterEvidence: {
        verifiedAdapters: Object.fromEntries(rig.toolIds.map((toolId) => [toolId, { toolId }])),
        selected: [
          { roleId: 'w1', group: 'writers', toolId: 'codex-cli', family: 'openai', model: 'gpt-5' },
          { roleId: 't1', group: 'testers', toolId: 'ds-cli', family: 'deepseek', model: 'deepseek-chat' },
          { roleId: 'r1', group: 'reviewers', toolId: 'kimi-cli', family: 'kimi', model: 'kimi-k2' },
        ],
        catalogs: rig.catalogs,
      },
    });
    assert.equal(bindingBefore.ok, true, JSON.stringify(bindingBefore));

    rig.selection.writers[0] = { ...rig.selection.writers[0], toolShell: 'codex-cli-alt-shell' };
    const bindingAfter = roleHostEvidence.bindSelectionToAdapterEvidence({
      selection: rig.selection,
      adapterEvidence: {
        verifiedAdapters: Object.fromEntries(rig.toolIds.map((toolId) => [toolId, { toolId }])),
        selected: [
          { roleId: 'w1', group: 'writers', toolId: 'codex-cli', family: 'openai', model: 'gpt-5' },
          { roleId: 't1', group: 'testers', toolId: 'ds-cli', family: 'deepseek', model: 'deepseek-chat' },
          { roleId: 'r1', group: 'reviewers', toolId: 'kimi-cli', family: 'kimi', model: 'kimi-k2' },
        ],
        catalogs: rig.catalogs,
      },
    });
    assert.equal(bindingAfter.ok, true, JSON.stringify(bindingAfter));
    assert.equal(bindingAfter.bindingFingerprint, bindingBefore.bindingFingerprint, '只改外壳不得改动绑定指纹');

    const approved = approveOf(rig, proposed.card);
    assert.equal(approved.ok, false, JSON.stringify(approved));
    assert.equal(approved.code, 'STALE_REVISION');
    assert.equal(approved.reason, 'VENDOR_SELECTION_CHANGED');
    assert.ok(!Object.hasOwn(approved, 'claimId'), '不得发认领号');
    assert.equal(rig.ctrl.getState().planRuns.length, 0);
  });

  await test('R11-I4G ③ 包装器收到与请求不同的传输模型：以传输实报为准，不拿请求模型覆盖', async () => {
    const registry = roleExecution.createHostTransportRegistry();
    const invoker = roleExecution.createExecutionEchoInvoker({
      registry,
      adapterId: 'codex-cli',
      invoke: async ({ call }) => ({
        ok: true,
        // 正文自称按请求模型回显——这是不可信数据。
        response: { echo: { source: 'adapter-response', model: call.requestedModel } },
        // 宿主从传输层读到的实际模型。
        meta: { model: 'gpt-5-real', family: 'openai', toolId: 'codex-cli' },
      }),
    });
    assert.equal(typeof invoker, 'function', JSON.stringify(invoker));
    const call = {
      callId: 'call-i4g-wrap',
      sessionId: 'sess-i4g',
      stageId: 'write',
      treeHash: 'tree-i4g',
      role: 'writer',
      roleId: 'w1',
      requestedModel: 'gpt-5',
    };
    const res = await invoker({ call, phase: 'writer', request: null });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.transport.model, 'gpt-5-real', '凭证里必须是传输实报的模型');
    assert.notEqual(res.transport.model, call.requestedModel, '请求模型不得覆盖传输实报');

    // 拿这张凭证去验回显：回显模型按实报走；与请求模型不同也不会被抹平。
    const approval = roleHostEvidence.verifyVendorSelection({
      selection: {
        writers: [{ roleId: 'w1', vendor: 'gpt-5-real' }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
      },
      registryEntries: [
        { id: 'openai', family: 'openai', aliases: ['gpt-5', 'gpt-5-real'] },
        { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
        { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
      ],
    });
    assert.equal(approval.ok, true, JSON.stringify(approval));
    const registryEntries = [
      { id: 'openai', family: 'openai', aliases: ['gpt-5', 'gpt-5-real'] },
      { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
      { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
    ];
    // 正文按请求模型自称、凭证是实际模型 → 按实际模型对账并不一致，必须拒（不许拿请求模型抹平）。
    const conflicted = roleHostEvidence.verifyActualEcho({
      approval: approval.selection,
      registryEntries,
      call,
      response: res.response,
      transport: res.transport,
    });
    assert.equal(conflicted.ok, false, JSON.stringify(conflicted));
    assert.equal(conflicted.reason, 'TRANSPORT_CONFLICT');
    assert.equal(conflicted.field, 'model');
    assert.equal(conflicted.hostModel, 'gpt-5-real', '对账以宿主实报为准');

    // 正文不声称任何回显时，凭证里的实际模型就是唯一答案。
    const echoed = roleHostEvidence.verifyActualEcho({
      approval: approval.selection,
      registryEntries,
      call,
      response: {},
      transport: res.transport,
    });
    assert.equal(echoed.ok, true, JSON.stringify(echoed));
    assert.equal(echoed.echo.model, 'gpt-5-real', '回显模型必须取传输实报值');
  });

  // ── R11-I4 变异探针：每一条都必须被现有断言抓到（M20–M28，共 9 条）────────
  // ---------------------------------------------------------------- R11-I4H
  const i4hChannel = admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL;
  const i4hInstalled = (entries) => {
    const out = {};
    for (const { toolId, capabilities, family, model } of entries) {
      out[toolId] = {
        installed: true,
        toolId,
        toolVersion: '1.0.0',
        capabilities,
        family,
        model,
        acceptanceFingerprint: admission.computeAdapterFingerprint({
          toolId,
          toolVersion: '1.0.0',
          capabilities,
          binaryDigest: `bin-${toolId}`,
        }),
      };
    }
    return out;
  };
  const qoder = { toolId: 'sandbox-writer:stub-writer', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite'] };
  const kiro = { toolId: 'cli-reviewer:kiro', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] };
  const copilot = { toolId: 'cli-reviewer:copilot', model: 'auto', family: 'uncertain', capabilities: ['review'] };
  const buddy = { toolId: 'cli-reviewer:codebuddy', model: 'hunyuan-code', family: 'tencent', capabilities: ['review'] };
  const testAdapter = {
    toolId: 'role-test-adapter',
    model: 'kimi-k2',
    family: 'host',
    capabilities: [i4hChannel],
  };

  await test('R11-I4H ① 未核实厂商（uncertain / vendorUncertain）不进任何角色候选池，控制器批准侧同口径兜底', async () => {
    // 通道工具与唯一写手同厂：排除 copilot 后三方异厂凑不齐，必须拒。
    const channelSameFamily = {
      toolId: 'role-test-adapter',
      model: 'kimi-k2',
      family: 'alibaba',
      capabilities: [i4hChannel],
    };
    const refused = roleHostEvidence.buildRoleVendorEvidence({
      installedAdapters: i4hInstalled([qoder, kiro, copilot, channelSameFamily]),
      catalogs: [qoder, kiro, copilot],
      requiredAdapters: [],
    });
    // qoder 可写、kiro 可复核、copilot 被排除后凑不齐三方 → 必须拒，并且把被拒的厂商写清。
    assert.equal(refused.ok, false, '未核实厂商被排除后凑不齐三方，必须拒出卡');
    assert.equal(refused.reason, 'SELECTION_ADAPTER_FAMILIES_INSUFFICIENT');
    assert.deepEqual(
      refused.refusedVendors.map((item) => ({ toolId: item.toolId, family: item.family })),
      [{ toolId: 'cli-reviewer:copilot', family: 'uncertain' }],
      '被排除的厂商要写清'
    );
    // R11-I5A3 ⑤：拒绝原因里要能看出是「模型让模型自己挑厂」还是「厂商认不出」。
    assert.equal(refused.refusedVendors[0].reason, 'VENDOR_UNVERIFIED');
    assert.equal(refused.refusedVendors[0].vendorPolicy.isAuto, true);

    const ok = roleHostEvidence.buildRoleVendorEvidence({
      installedAdapters: i4hInstalled([qoder, kiro, buddy, testAdapter]),
      catalogs: [qoder, kiro, buddy],
      requiredAdapters: [],
    });
    assert.equal(ok.ok, true, '四件已核实工具应能出选角');
    assert.deepEqual(ok.refusedVendors, [], '没有未核实厂商时 refusedVendors 为空');

    // 控制器兜底：宿主递来一份带 uncertain 家族的选角（模拟旧缓存/手写证据）必须拒。
    const verified = {
      'sandbox-writer:stub-writer': { capabilities: ['projectWrite'], family: 'alibaba' },
      'cli-reviewer:kiro': { capabilities: ['review'], family: 'anthropic' },
      'cli-reviewer:copilot': { capabilities: ['review'], family: 'uncertain' },
    };
    const bound = roleHostEvidence.bindSelectionToAdapterEvidence({
      selection: {
        writers: [{ roleId: 'w1', vendor: 'qwen3-coder', family: 'alibaba', toolId: 'sandbox-writer:stub-writer' }],
        testers: [{ roleId: 't1', vendor: 'claude-sonnet-4.5', family: 'anthropic', toolId: 'cli-reviewer:kiro' }],
        reviewers: [{ roleId: 'r1', vendor: 'auto', family: 'uncertain', toolId: 'cli-reviewer:copilot' }],
      },
      adapterEvidence: { verifiedAdapters: verified, catalogs: [qoder, kiro, copilot] },
    });
    assert.equal(bound.ok, false, '带未核实厂商的选角必须被控制器拒');
    assert.equal(bound.code, 'UNKNOWN_VENDOR');
    assert.equal(bound.reason, 'SELECTION_VENDOR_UNVERIFIED');
    assert.equal(bound.roleId, 'r1');
  });

  await test('R11-I4H ② 测试位必须有盲测通道（test adapter）；声明了要求却一件没装 → 拒出卡', async () => {
    const missing = roleHostEvidence.buildRoleVendorEvidence({
      installedAdapters: i4hInstalled([qoder, kiro, buddy]),
      catalogs: [qoder, kiro, buddy],
      requiredAdapters: [{ toolId: 'role-test-adapter', requiredCapability: i4hChannel }],
    });
    assert.equal(missing.ok, false, '准入要求盲测通道但一件没装，必须拒出卡');
    assert.equal(missing.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(missing.reason, 'TESTER_CHANNEL_MISSING');

    const withChannel = roleHostEvidence.buildRoleVendorEvidence({
      installedAdapters: i4hInstalled([qoder, kiro, buddy, testAdapter]),
      catalogs: [qoder, kiro, buddy],
      requiredAdapters: [{ toolId: 'role-test-adapter', requiredCapability: i4hChannel }],
    });
    assert.equal(withChannel.ok, true, '装了盲测通道就能出选角');
    assert.equal(withChannel.vendorSelection.selection.testers[0].toolId, 'role-test-adapter', '测试位必须落在盲测通道上');
    assert.equal(withChannel.testerChannelMissing, false);
    assert.ok(withChannel.adapterEvidence.catalogs.some((entry) => entry.toolId === 'role-test-adapter'), '通道工具要进证据目录');

    // 控制器兜底：通道已装，测试位却摆着复核工具 → 拒。
    const verified = {
      'sandbox-writer:stub-writer': { capabilities: ['projectWrite'], family: 'alibaba' },
      'cli-reviewer:kiro': { capabilities: ['review'], family: 'anthropic' },
      'cli-reviewer:codebuddy': { capabilities: ['review'], family: 'tencent' },
      'role-test-adapter': { capabilities: [i4hChannel], family: 'host' },
    };
    const rejected = roleHostEvidence.bindSelectionToAdapterEvidence({
      selection: withChannel.vendorSelection.selection,
      adapterEvidence: { verifiedAdapters: verified, catalogs: withChannel.adapterEvidence.catalogs },
    });
    assert.equal(rejected.ok, true, '宿主自己产的选角应与证据对得上');
    const tampered = roleHostEvidence.bindSelectionToAdapterEvidence({
      selection: {
        ...withChannel.vendorSelection.selection,
        testers: [{ roleId: 'role-tester-1', vendor: 'claude-sonnet-4.5', family: 'anthropic', toolId: 'cli-reviewer:kiro' }],
      },
      adapterEvidence: { verifiedAdapters: verified, catalogs: withChannel.adapterEvidence.catalogs },
    });
    assert.equal(tampered.ok, false, '测试位摆到没有通道能力的工具上必须拒');
    assert.equal(tampered.reason, 'TESTER_CHANNEL_MISSING');
  });

  await test('R11-I4H ③ 写手不再固定取第一个：可写 A/B + 可复核 A/C → 写 B、测 A、复 C', async () => {
    // R11-I5A ⑥：测试位无条件要求 tester_text_channel —— A 同时具备通道能力，才有合法测试位。
    const A = { toolId: 'tool-a', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite', 'review', i4hChannel] };
    const B = { toolId: 'tool-b', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['projectWrite'] };
    const C = { toolId: 'tool-c', model: 'hunyuan-code', family: 'tencent', capabilities: ['review'] };
    const picked = roleHostEvidence.buildRoleVendorEvidence({
      installedAdapters: i4hInstalled([A, B, C]),
      catalogs: [A, B, C],
      requiredAdapters: [],
    });
    assert.equal(picked.ok, true, '可写 A/B + 可复核 A/C 有可行组合，不许误报凑不齐');
    assert.equal(picked.vendorSelection.selection.writers[0].toolId, 'tool-b', '写手应选 B：A 让给测试位才能凑齐三方异厂');
    assert.equal(picked.vendorSelection.selection.testers[0].toolId, 'tool-a');

    assert.equal(picked.vendorSelection.selection.reviewers[0].toolId, 'tool-c');
    assert.deepEqual([...new Set([
      picked.vendorSelection.selection.writers[0].family,
      picked.vendorSelection.selection.testers[0].family,
      picked.vendorSelection.selection.reviewers[0].family,
    ])].sort(), ['alibaba', 'anthropic', 'tencent'], '三方必须异厂');
  });

  await test('R11-I4H ④ 宿主证据源抛出的专用码在重包时必须保留（causeCode / causeReason）', async () => {
    const dir = makeTemp('r11i4h-cause-');
    const base = defaultTrustedProposal(dir);
    const admissionFix = makeValidAdmissionFixture(dir);
    const spaceId = 'sp-i4h-cause';
    const ctrl = roleRun.createRoleSplitController({
      spaceId,
      getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => ({
        recordPath: admissionFix.recordPath,
        registryPath: admissionFix.registryPath,
        acceptanceManifest: admissionFix.acceptanceManifest,
        installedAdapters: admissionFix.installedAdapters,
        requiredAdapters: admissionFix.requiredAdapters,
      }),
      dataDir: path.join(dir, 'data'),
      getTrustedProposal: () => {
        const err = new Error('准入登记要求盲测文本通道，但没有任何已装适配器声明 tester_text_channel');
        err.code = 'SELECTION_ROLE_CAPABILITY_MISSING';
        err.reason = 'TESTER_CHANNEL_MISSING';
        throw err;
      },
      getDispatchEvidence: (req) => ({ spaceId: req.spaceId, planId: req.planId, revision: req.revision, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: false, needsCompletion: true, policyVersion: 'r11-i4h-test', tier: 'large', fastTrackKind: null }),
    });
    const proposed = ctrl.proposePlan({ goal: '专用码透传', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, { role: 'owner', id: 'owner' });
    assert.equal(proposed.ok, false, '证据源抛错时不许出卡');
    assert.equal(proposed.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(proposed.causeCode, 'SELECTION_ROLE_CAPABILITY_MISSING', '原始 code 必须保留');
    assert.equal(proposed.causeReason, 'TESTER_CHANNEL_MISSING', '原始 reason 必须保留');
    assert.equal(proposed.cause.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(ctrl.getState().pendingPlanCard, null);
    assert.ok(base.evidence, '夹具证据仍然可用（本用例只验证错误重包）');
  });

  await test('R11-I4 变异探针（九条：派发闸门/写手失败/同波新边/步数口径/正文自称回显/派发复验/追加步数/空 toolId 回退/选角错配）全部被捕获，真实实现全拦', async () => {
    const dir = makeTemp('r11i4-mut-');
    defaultTrustedProposal(dir);
    const graph = roleDeps.buildDependencyGraph({ root: dir, entries: ['src/a.js', 'src/b.js'] });
    const okController = () => ({ markPlanDispatched: () => ({ ok: true, dispatched: true, claimId: 'rsclaim-mut', claimKey: 'k-mut' }) });
    const baseExec = (over = {}) => ({
      controller: okController(),
      planId: 'plan-mut',
      revision: 1,
      claimId: 'rsclaim-mut',
      dependencyGraph: graph,
      ...over,
    });

    // M20：派发闸门不看复验结果（控制器说拒，写手照样启动）
    const m20Probe = async (mod) => {
      let started = 0;
      const res = await mod.runRoleSplitExecution(baseExec({
        controller: { markPlanDispatched: () => ({ ok: false, code: 'STALE_CONTEXT' }) },
        tasks: [{ taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] }],
        startWriter: async () => { started += 1; return { ok: true }; },
      }));
      return Boolean(res && res.ok === true && started > 0);
    };

    // M21：波内有写手失败仍继续冻结/发布
    const m21Probe = async (mod) => {
      const res = await mod.runRoleSplitExecution(baseExec({
        tasks: [
          { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
          { taskId: 't2', entries: ['src/b.js'], writes: ['src/b.js'] },
        ],
        startWriter: async ({ task }) => (task.taskId === 't1' ? { ok: false, code: 'WRITER_FAILED' } : { ok: true }),
      }));
      return Boolean(res && res.ok === true);
    };

    // M22：同波多任务不复算冻结新边（写集重叠也当没事）
    const m22Probe = async (mod) => {
      const tasks = [
        { taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] },
        { taskId: 't2', entries: ['src/a.js'], writes: ['src/a.js'] },
      ];
      const res = await mod.runRoleSplitExecution(baseExec({
        tasks,
        waves: [tasks],
        approvedPaths: ['src/b.js'],
        startWriter: async () => ({ ok: true }),
      }));
      return Boolean(res && res.ok === true);
    };

    // M23：宿主算不出步数也放行（步数口径退化成证据自报）
    const m23Probe = async (mod) => {
      const res = await mod.runRoleSplitExecution(baseExec({
        tasks: [{ taskId: 't1', entries: ['src/a.js'], writes: ['src/a.js'] }],
        startWriter: async () => ({ ok: true }),
        release: { baselineTestCommand: 'node test', approvedExtraSteps: 1, tests: { totalSteps: 1, passed: true } },
      }));
      const blockers = (res && res.releaseEvidence && res.releaseEvidence.blockers) || [];
      return !blockers.some((blocker) => blocker.code === 'TESTS_PARTIAL');
    };

    // M24：写手正文自称的 echo 被当成宿主传输凭证
    const m24Probe = async (mod) => {
      const registry = roleHostEvidence.createHostTransportRegistry();
      const invoke = mod.createExecutionEchoInvoker({
        registry,
        invoke: async () => ({
          ok: true,
          response: { echo: { source: 'adapter-response', model: 'deepseek-chat', toolId: 'codex-cli' } },
        }),
      });
      const out = await invoke({ call: { callId: 'c-m24', sessionId: 's-m24', stageId: 'st-m24', treeHash: 'h-m24', role: 'writer', roleId: 'w1' } });
      return Boolean(out && out.ok === true);
    };

    // M25：派发前不复验绑定/模式/卡（批完换绑也照派）
    const m25Probe = async (mod) => {
      const rig = makeI4Rig(makeTemp('r11i4-m25-'), 'i4-m25', mod);
      const first = rig.approve();
      if (!first || !first.ok) return false;
      rig.live.bindingEpoch = 2;
      const res = rig.ctrl.markPlanDispatched({ planId: rig.proposed.card.planId, revision: 1, claimId: first.claimId });
      return Boolean(res && res.ok === true);
    };

    // M26：宿主核定步数忽略获批追加步数
    const m26Probe = (mod) => mod.hostExpectedSteps({ baselineTestCommand: 'node test', approvedExtraSteps: 2 }) === 1;

    // 真实实现自检：一条都不许命中
    assert.equal(await m20Probe(roleExecution), false);
    assert.equal(await m21Probe(roleExecution), false);
    assert.equal(await m22Probe(roleExecution), false);
    assert.equal(await m23Probe(roleExecution), false);
    assert.equal(await m24Probe(roleExecution), false);
    assert.equal(await m25Probe(roleRun), false);
    assert.equal(m26Probe(roleExecution), false);

    const mutants = [];
    mutants.push(['M20（派发闸门不看复验）', await m20Probe(loadRoleRunMutant([
      ['  if (!dispatched || dispatched.ok !== true) {',
       '  if (false) { // 变异点：派发闸门不看复验结果'],
    ], 'role-execution.js'))]);
    mutants.push(['M21（写手失败也继续）', await m21Probe(loadRoleRunMutant([
      ['    if (failed.length > 0) {',
       '    if (false) { // 变异点：写手失败也继续'],
    ], 'role-execution.js'))]);
    mutants.push(['M22（同波不复算新边）', await m22Probe(loadRoleRunMutant([
      ['    if (waveTasks.length > 0) {',
       '    if (false) { // 变异点：同波不复算新边'],
    ], 'role-execution.js'))]);
    mutants.push(['M23（证据自报步数优先）', await m23Probe(loadRoleRunMutant([
      ['    releaseEvidence = verifyReleaseEvidence({ ...release, expectedSteps });',
       '    releaseEvidence = verifyReleaseEvidence({ ...release, expectedSteps: (release.tests && release.tests.totalSteps) || expectedSteps }); // 变异点：证据自报步数优先'],
    ], 'role-execution.js'))]);
    mutants.push(['M24（正文自称回显当凭证）', await m24Probe(loadRoleRunMutant([
      ['    const meta = isPlainRecord(raw.meta) ? raw.meta : null;',
       '    const meta = isPlainRecord(raw.meta) ? raw.meta : ((raw.response && raw.response.echo) || null); // 变异点：正文自称的 echo 当传输元数据'],
    ], 'role-execution.js'))]);
    mutants.push(['M25（派发前不复验上下文）', await m25Probe(loadRoleRunMutant([
      ['      const pre = verifyDispatchPreconditions(rec);\n      if (!pre.ok) return pre;',
       '      const pre = verifyDispatchPreconditions(rec);\n      if (false) return pre; // 变异点：派发前不复验上下文'],
    ]))]);
    mutants.push(['M26（忽略获批追加步数）', m26Probe(loadRoleRunMutant([
      ['  const extra = Number.isInteger(approvedExtraSteps) ? Math.max(0, approvedExtraSteps) : 0;',
       '  const extra = 0; // 变异点：忽略获批追加步数'],
    ], 'role-execution.js'))]);

    for (const [label, caught] of mutants) {
      assert.equal(caught, true, `${label} 必须被捕获`);
    }
    // M27/M28：本行新增的两处「成对证据」守卫（宿主证据层），锚点小、行为独立。
    const m27Probe = (mod) => {
      const res = mod.verifyAdapterEvidence({
        registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters: {
          'codex-cli': { toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }), enabled: true },
        } },
        installedAdapters: {
          'codex-cli': { installed: true, toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }) },
        },
        requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
        catalogs: [{ toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
        modelSelection: { writers: [{ roleId: 'w1', toolId: '', model: 'gpt-5', family: 'openai' }] },
      });
      return Boolean(res && res.ok === true);
    };
    const m28Probe = (mod) => {
      const adapterEvidence = mod.verifyAdapterEvidence({
        registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters: {
          'codex-cli': { toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }), enabled: true },
        } },
        installedAdapters: {
          'codex-cli': { installed: true, toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }) },
        },
        requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
        catalogs: [{ toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
        modelSelection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }] },
      });
      const bound = mod.bindSelectionToAdapterEvidence({
        selection: { writers: [{ roleId: 'nobody', vendor: 'gpt-5' }] },
        adapterEvidence,
      });
      return Boolean(bound && bound.ok === true);
    };
    assert.equal(m27Probe(roleHostEvidence), false, '真实实现：显式空 toolId 不许按模型回退');
    assert.equal(m28Probe(roleHostEvidence), false, '真实实现：选角对不上实装账号必须拒');
    mutants.push(['M27（空 toolId 回退按模型查）', m27Probe(loadRoleRunMutant([
      ["  if (typeof raw !== 'string' || !raw.trim()) {",
       '  if (false) { // 变异点：显式无效 toolId 当没写，回退按模型匹配'],
    ], 'role-host-evidence.js'))]);
    const m28AnchorFrom = '      if (!toolId || !admitted.has(toolId)) {\n        missing.push({ roleId, group, toolId });\n        continue;\n      }';
    const m28AnchorTo = '      if (!toolId || !admitted.has(toolId)) {\n        bound.push({ roleId, group, toolId: toolId || null, family, model: null }); // 变异点：错配当已绑定\n        continue;\n      }';
    mutants.push(['M28（选角错配当已绑定）', m28Probe(loadRoleRunMutant([[m28AnchorFrom, m28AnchorTo]], 'role-host-evidence.js'))]);

    // ── I4F 追加：复核点名「原专项漏网」的三条 + 三条新防线（M29–M34）──────
    const vendorRegistryEntries = [
      { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
      { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat'] },
      { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
    ];
    const baseSelectionParties = {
      writers: [{ roleId: 'w1', vendor: 'gpt-5' }],
      testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
      reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
    };
    const makeEvidenceController = (mod, dir, ref, spaceId) => {
      const fix = makeValidAdmissionFixture(dir);
      const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
      return mod.createRoleSplitController({
        spaceId,
        getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: live.bindingEpoch, realPath: dir }),
        isAutonomyV2Enabled: () => true,
        getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
        getAdmissionConfig: () => ({
          recordPath: fix.recordPath,
          registryPath: fix.registryPath,
          acceptanceManifest: fix.acceptanceManifest,
          installedAdapters: fix.installedAdapters,
          requiredAdapters: fix.requiredAdapters,
        }),
        dataDir: path.join(dir, 'data'),
        getTrustedProposal: () => ref.value,
        getDispatchEvidence: (req) => ({
          spaceId: req.spaceId,
          planId: req.planId,
          revision: req.revision,
          bindingEpoch: req.bindingEpoch,
          modeRevision: req.modeRevision,
          dispatchAllowed: true,
          needsCompletion: false,
          policyVersion: 'r11-i4f-mut',
          tier: 'architecture',
          fastTrackKind: null,
        }),
      });
    };
    const approveOn = (ctrl, card, owner) => ctrl.approvePlan({
      planId: card.planId,
      revision: card.revision,
      expectedModeRevision: card.modeRevision,
      maxCalls: card.budget.maxCalls,
    }, owner);
    const baseEvidenceRef = (dir) => {
      const base = defaultTrustedProposal(dir);
      return {
        value: {
          evidence: base.evidence,
          vendorSelection: { selection: baseSelectionParties, registryEntries: vendorRegistryEntries },
          adapterEvidence: base.adapterEvidence,
        },
      };
    };

    // M29：选角规范化把 toolId 丢掉（只剩家族）——同家族点名别的工具也算对上。
    // 直接打规范化函数：控制器里的绑定靠它保留下来的 toolId 才能逐字比。
    const m29Probe = (mod) => {
      const reg = roleTests.makeVendorRegistry(vendorRegistryEntries);
      if (!reg || !reg.ok) return false;
      const picked = mod.selectRoleVendors({
        writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: 'codex-cli-alt' }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
        registry: reg,
      });
      if (!picked || !picked.ok) return false;
      const w1 = picked.selection.writers.find((party) => party.roleId === 'w1');
      // 返回「坏行为是否发生」：点名工具被丢掉才算变异生效。
      return Boolean(w1 && w1.toolId !== 'codex-cli-alt');
    };
    const m29AnchorFrom = "      if (toolIdRead.present) partyOut.toolId = toolIdRead.value;";
    const m29AnchorTo = "      partyOut.toolId = null; // 变异点：规范化时把点名的工具丢掉";

    // M30：跳过「实装适配器指纹」独立比对。多装一件工具：selected 与绑定都不变，
    // 变的只有 verifiedAdapters 与实装指纹。
    const m30Probe = (mod) => {
      const dir = makeTemp('r11i4f-m30-');
      const ref = baseEvidenceRef(dir);
      const ctrl = makeEvidenceController(mod, dir, ref, 'sp-m30');
      const owner = { role: 'owner', id: 'owner' };
      const proposed = ctrl.proposePlan({ goal: 'm30', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
      if (!proposed || !proposed.ok) return false;
      const extraFp = admission.computeAdapterFingerprint({
        toolId: 'extra-cli',
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        binaryDigest: 'bin-extra-cli',
      });
      const extra = {
        toolVersion: '1.0.0',
        capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
        acceptanceFingerprint: extraFp,
        enabled: true,
      };
      ref.value = {
        ...ref.value,
        adapterEvidence: {
          ...ref.value.adapterEvidence,
          registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters: { ...ref.value.adapterEvidence.registry.adapters, 'extra-cli': extra } },
          installedAdapters: { ...ref.value.adapterEvidence.installedAdapters, 'extra-cli': { installed: true, toolId: 'extra-cli', ...extra } },
        },
      };
      const approved = approveOn(ctrl, proposed.card, owner);
      return Boolean(approved && approved.ok === true);
    };
    const m30AnchorFrom = [
      '    if (pendingPlanCard.adapterEvidenceFingerprint',
      '      && (!trustedRecheck.adapterEvidence',
      '        || trustedRecheck.adapterEvidence.fingerprint !== pendingPlanCard.adapterEvidenceFingerprint)) {',
    ].join('\n');
    const m30AnchorTo = '    if (false) { // 变异点：不再独立比对实装证据指纹';

    // M31：把「传输实际模型」换成「请求里的模型」——请求值覆盖真回显。
    const m31Probe = (mod) => {
      const approval = roleHostEvidence.verifyVendorSelection({
        selection: baseSelectionParties,
        registryEntries: vendorRegistryEntries,
      });
      if (!approval || !approval.ok) return false;
      const made = mod.createHostEchoTransport({
        callId: 'call-m31',
        sessionId: 'session-m31',
        stageId: 'stage-write',
        treeHash: 'tree-m31',
        model: 'gpt-5-real',
      });
      if (!made || !made.ok) return false;
      const res = mod.verifyActualEcho({
        approval: approval.selection,
        registryEntries: vendorRegistryEntries,
        call: {
          callId: 'call-m31',
          sessionId: 'session-m31',
          stageId: 'stage-write',
          treeHash: 'tree-m31',
          role: 'writer',
          roleId: 'w1',
          requestedModel: 'gpt-5',
        },
        response: { echo: { source: 'adapter-response', model: 'gpt-5' } },
        transport: made.transport,
      });
      return Boolean(res && res.ok === true);
    };
    const mutM31 = loadRoleRunMutant([
      ['      model: transport.model,', '      model: bound.requestedModel || transport.model, // 变异点'],
    ], 'role-host-evidence.js');

    // M32：跳过「两组必填」，空证据照样批。
    const m32Probe = (mod) => {
      const dir = makeTemp('r11i4f-m32-');
      const base = defaultTrustedProposal(dir);
      const ref = { value: { evidence: base.evidence, vendorSelection: null, adapterEvidence: null } };
      const ctrl = makeEvidenceController(mod, dir, ref, 'sp-m32');
      const owner = { role: 'owner', id: 'owner' };
      const proposed = ctrl.proposePlan({ goal: 'm32', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
      if (!proposed || !proposed.ok) return false;
      const approved = approveOn(ctrl, proposed.card, owner);
      return Boolean(approved && approved.ok === true);
    };
    const m32AnchorFrom = '    if (missingGroups.length > 0) {';
    const m32AnchorTo = '    if (false) { // 变异点：两组必填不再拦';

    // M33：派发时忽略调用参数的 planId/revision。
    const m33Probe = (mod) => {
      const dir = makeTemp('r11i4f-m33-');
      const rig = makeI4Rig(dir, 'sp-m33', mod);
      const approved = rig.approve();
      if (!approved || !approved.ok) return false;
      const claim = rig.ctrl.getPlanRuns()[0];
      if (!claim || !claim.claimId) return false;
      const res = rig.ctrl.markPlanDispatched({ planId: 'rsplan-not-mine', revision: 99, claimId: claim.claimId });
      return Boolean(res && res.ok === true);
    };
    const m33AnchorFrom = [
      "      if (planId !== undefined && planId !== rec.planId) mismatched.push('planId');",
      "      if (revision !== undefined && revision !== rec.revision) mismatched.push('revision');",
    ].join('\n');
    const m33AnchorTo = "      if (false) mismatched.push('planId'); // 变异点：不看调用参数";

    // M34：绑定只比家族，不比点名的工具。
    const m34Probe = (mod) => {
      const adapterEvidence = mod.verifyAdapterEvidence({
        registry: { schemaVersion: admission.ADMISSION_SCHEMA_VERSION, adapters: {
          'codex-cli': { toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }), enabled: true },
        } },
        installedAdapters: {
          'codex-cli': { installed: true, toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], acceptanceFingerprint: admission.computeAdapterFingerprint({ toolId: 'codex-cli', toolVersion: '1.0.0', capabilities: [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE], binaryDigest: 'bin-codex-cli' }) },
        },
        requiredAdapters: [{ toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE }],
        catalogs: [{ toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
        modelSelection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }] },
      });
      const bound = mod.bindSelectionToAdapterEvidence({
        selection: { writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: 'codex-cli-alt' }] },
        adapterEvidence,
      });
      return Boolean(bound && bound.ok === true);
    };
    const m34AnchorFrom = '        if (namedToolId && namedToolId !== detail.toolId) {';
    const m34AnchorTo = '        if (false) { // 变异点：只比家族不比工具';

    assert.equal(m29Probe(roleTests), false, '真实实现：选角规范化必须保住点名的 toolId');
    assert.equal(m30Probe(roleRun), false, '真实实现：出卡后换实装证据必须拒批');
    assert.equal(m31Probe(roleHostEvidence), false, '真实实现：传输模型优先，请求模型不许覆盖');
    assert.equal(m32Probe(roleRun), false, '真实实现：两组证据同空必须拒批');
    assert.equal(m33Probe(roleRun), false, '真实实现：派发参数与认领不符必须拒');
    assert.equal(m34Probe(roleHostEvidence), false, '真实实现：点名工具与实装不符必须拒');

    // M35：基线树哈希不看文件内容（只看路径）——出卡后改内容也察觉不到。
    const m35Probe = (mod) => {
      const dir = makeTemp('r11i4f-m35-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'A0\n', 'utf8');
      const first = mod.readBaselineFiles(dir);
      if (!first || !first.ok) return false;
      fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'A1-changed\n', 'utf8');
      const second = mod.readBaselineFiles(dir);
      if (!second || !second.ok) return false;
      return first.treeHash === second.treeHash;
    };
    const m35AnchorFrom = '      files.push({ path: rel, sha256: sha256Bytes(fs.readFileSync(path.join(root, rel))) });';
    const m35AnchorTo = '      files.push({ path: rel, sha256: sha256Bytes(Buffer.from(rel)) }); // 变异点：只认路径不认内容';

    // M36：跳过「选角指纹」独立比对——只动选角外壳、绑定关系不变时就会放行。
    const m36Probe = (mod) => {
      const dir = makeTemp('r11i4g-m36-');
      const ref = baseEvidenceRef(dir);
      ref.value = {
        ...ref.value,
        vendorSelection: {
          registryEntries: vendorRegistryEntries,
          selection: {
            writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: 'codex-cli' }],
            testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
            reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
          },
        },
      };
      const ctrl = makeEvidenceController(mod, dir, ref, 'sp-m36');
      const owner = { role: 'owner', id: 'owner' };
      const proposed = ctrl.proposePlan({ goal: 'm36', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, owner);
      if (!proposed || !proposed.ok) return false;
      ref.value = {
        ...ref.value,
        vendorSelection: {
          registryEntries: vendorRegistryEntries,
          selection: {
            writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: 'codex-cli', toolShell: 'codex-cli-alt-shell' }],
            testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
            reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
          },
        },
      };
      const approved = approveOn(ctrl, proposed.card, owner);
      return Boolean(approved && approved.ok === true);
    };
    const m36AnchorFrom = [
      '    if (pendingPlanCard.vendorSelectionFingerprint',
      '      && (!trustedRecheck.selection || trustedRecheck.selection.fingerprint !== pendingPlanCard.vendorSelectionFingerprint)) {',
    ].join('\n');
    const m36AnchorTo = '    if (false) { // 变异点：不再独立比对选角指纹';

    // M37：包装器拿请求模型覆盖传输实报模型。
    const m37Probe = (mod) => {
      const registry = mod.createHostTransportRegistry();
      const invoker = mod.createExecutionEchoInvoker({
        registry,
        adapterId: 'codex-cli',
        invoke: async () => ({ ok: true, response: {}, meta: { model: 'gpt-5-real', family: 'openai', toolId: 'codex-cli' } }),
      });
      if (typeof invoker !== 'function') return false;
      return Promise.resolve(invoker({
        call: {
          callId: 'call-m37', sessionId: 's-m37', stageId: 'write', treeHash: 't-m37',
          role: 'writer', roleId: 'w1', requestedModel: 'gpt-5',
        },
      })).then((res) => Boolean(res && res.ok === true && res.transport && res.transport.model === 'gpt-5'));
    };
    const m37AnchorFrom = '      model: meta.model,';
    const m37AnchorTo = '      model: call.requestedModel || meta.model, // 变异点：请求模型覆盖传输实报';

    // M38：选角侧把「有 toolId」一律当成没点名（显式无效值于是全被当成缺省）。
    const m38Probe = (mod) => {
      const reg = roleTests.makeVendorRegistry(vendorRegistryEntries);
      if (!reg || !reg.ok) return false;
      const picked = mod.selectRoleVendors({
        writers: [{ roleId: 'w1', vendor: 'gpt-5', family: 'openai', toolId: undefined }],
        testers: [{ roleId: 't1', vendor: 'deepseek-chat' }],
        reviewers: [{ roleId: 'r1', vendor: 'kimi-k2' }],
        registry: reg,
      });
      return Boolean(picked && picked.ok === true);
    };
    const m38AnchorFrom = "    if (!Object.hasOwn(party, 'toolId')) return { ok: true, present: false, value: null };";
    const m38AnchorTo = "    if (true) return { ok: true, present: false, value: null }; // 变异点：显式无效值也算缺省";

    // M39：宿主选人时不看角色能力，只按家族排序取前三（复核工具会被摆到写手位）。
    const m39Probe = (mod) => {
      const catalogsOnlyReviewers = [
        { toolId: 'cli-reviewer:kiro', kind: 'cli_reviewer', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
        { toolId: 'cli-reviewer:codebuddy', kind: 'cli_reviewer', model: 'hunyuan-t1', family: 'tencent', capabilities: ['review'] },
        { toolId: 'cli-reviewer:zhipu', kind: 'gateway_reviewer', model: 'glm-4.7-flash', family: 'zhipu', capabilities: ['review'] },
      ];
      const installed = Object.fromEntries(catalogsOnlyReviewers.map((entry) => [entry.toolId, {
        installed: true, toolId: entry.toolId, toolVersion: '1.0.0', capabilities: [], acceptanceFingerprint: 'fp',
      }]));
      // 通道工具单独装上：这样「只有复核工具」的判定只被写能力拦住，不被通道缺失抢先。
      installed['role-test-adapter'] = {
        installed: true, toolId: 'role-test-adapter', toolVersion: '1.0.0', capabilities: [i4hChannel], acceptanceFingerprint: 'fp',
      };
      // R11-I5A3 ⑤：通道工具要能过厂商策略，目录里得写明它的模型与家族。
      const catalogsForProbe = catalogsOnlyReviewers.concat([
        { toolId: 'role-test-adapter', kind: 'tester', model: 'kimi-k2', family: 'host', capabilities: [i4hChannel] },
      ]);
      const picked = mod.buildRoleVendorEvidence({
        registry: null,
        installedAdapters: installed,
        requiredAdapters: [],
        catalogs: catalogsForProbe,
        descriptors: [],
      });
      return Boolean(picked && picked.ok === true && String(picked.vendorSelection.selection.writers[0].toolId).startsWith('cli-reviewer:'));
    };
    const m39AnchorFrom = '  const writable = verifiedOnly.filter(canWrite);';
    const m39AnchorTo = '  const writable = verifiedOnly; // 变异点：不看角色能力，谁都能当写手';

    // M40：批准侧去掉「写手位必须有写能力」的兜底。
    const m40Probe = (mod) => {
      const res = mod.bindSelectionToAdapterEvidence({
        selection: {
          writers: [{ roleId: 'w1', vendor: 'deepseek', family: 'deepseek', toolId: 'ds-cli' }],
          testers: [], reviewers: [], contributors: [],
        },
        adapterEvidence: {
          verifiedAdapters: { 'ds-cli': { toolId: 'ds-cli' } },
          selected: [{ roleId: 'w1', group: 'writers', toolId: 'ds-cli', family: 'deepseek', model: 'deepseek-chat' }],
          catalogs: [{ toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek', capabilities: ['review'] }],
        },
      });
      return Boolean(res && res.ok === true);
    };
    const m40AnchorFrom = "    if (group !== 'writers' || !toolId || !catalogById.has(toolId)) return null;";
    const m40AnchorTo = "    if (true) return null; // 变异点：不再核写手位的角色能力";

    // 静态守卫：宿主提案缓存键必须含基线树哈希（否则出卡后改内容还会命中旧证据）。
    const runSource = fs.readFileSync(path.join(__dirname, '..', 'project', 'run.js'), 'utf8');
    assert.ok(runSource.includes('baseline.treeHash'), 'run.js 的提案缓存键必须包含基线树哈希');
    assert.equal(m35Probe(roleHostEvidence), false, '真实实现：基线内容变了树哈希必须变');
    mutants.push(['M29（选角规范化丢 toolId）', m29Probe(loadRoleRunMutant([[m29AnchorFrom, m29AnchorTo]], 'role-tests.js'))]);
    mutants.push(['M30（跳过独立实装指纹比对）', m30Probe(loadRoleRunMutant([[m30AnchorFrom, m30AnchorTo]], 'role-run.js'))]);
    mutants.push(['M31（请求模型覆盖传输回显）', m31Probe(mutM31)]);
    mutants.push(['M32（跳过两组必填）', m32Probe(loadRoleRunMutant([[m32AnchorFrom, m32AnchorTo]], 'role-run.js'))]);
    mutants.push(['M33（派发忽略调用参数）', m33Probe(loadRoleRunMutant([[m33AnchorFrom, m33AnchorTo]], 'role-run.js'))]);
    mutants.push(['M34（绑定只比家族不比工具）', m34Probe(loadRoleRunMutant([[m34AnchorFrom, m34AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M35（基线树哈希不算内容）', m35Probe(loadRoleRunMutant([[m35AnchorFrom, m35AnchorTo]], 'role-host-evidence.js'))]);
    assert.equal(m36Probe(roleRun), false, '真实实现：只改选角外壳必须拒批');
    assert.equal(await m37Probe(roleExecution), false, '真实实现：包装器必须保留传输实报模型');
    assert.equal(m38Probe(roleTests), false, '真实实现：选角显式无效 toolId 必须拒');
    assert.equal(m39Probe(roleHostEvidence), false, '真实实现：只有复核工具时不得出写手选角');
    assert.equal(m40Probe(roleHostEvidence), false, '真实实现：写手位没有写能力必须拒');
    mutants.push(['M36（跳过独立选角指纹）', m36Probe(loadRoleRunMutant([[m36AnchorFrom, m36AnchorTo]], 'role-run.js'))]);
    mutants.push(['M37（包装器请求模型覆盖实报）', await m37Probe(loadRoleRunMutant([[m37AnchorFrom, m37AnchorTo]], 'role-execution.js'))]);
    mutants.push(['M38（选角显式无效当缺省）', m38Probe(loadRoleRunMutant([[m38AnchorFrom, m38AnchorTo]], 'role-tests.js'))]);
    mutants.push(['M39（选人只看家族不看能力）', m39Probe(loadRoleRunMutant([[m39AnchorFrom, m39AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M40（写手位不核写能力）', m40Probe(loadRoleRunMutant([[m40AnchorFrom, m40AnchorTo]], 'role-host-evidence.js'))]);

    // ── I4H 追加：未核实厂商 / 盲测通道 / 写手贪心 / 专用码（M41–M46）────────
    const m41Probe = (mod) => {
      // 复核池里只剩一件未核实厂商（copilot uncertain）——真实实现必须报 REVIEW_TOOL_NOT_AVAILABLE；
      // 变异体把 verifiedOnly 放开后，copilot 会顶进复核位并把 cards 出成 ok。
      const hostChannel = { ...testAdapter, family: 'host' };
      const res = mod.buildRoleVendorEvidence({
        installedAdapters: i4hInstalled([qoder, copilot, hostChannel]),
        catalogs: [qoder, copilot],
        requiredAdapters: [],
      });
      return Boolean(res && res.ok === true);
    };
    const m41AnchorFrom = '  const verifiedOnly = sorted.filter(isVerifiedVendorEntry);';
    const m41AnchorTo = '  const verifiedOnly = sorted; // 变异点：未核实厂商照样进候选池';

    const m42Probe = (mod) => {
      // 一件通道都没装，requiredAdapters 也不声明——测试位仍不许退回复核池。
      const res = mod.buildRoleVendorEvidence({
        installedAdapters: i4hInstalled([qoder, kiro, buddy]),
        catalogs: [qoder, kiro, buddy],
        requiredAdapters: [],
      });
      return Boolean(res && res.ok === true);
    };
    const m42AnchorFrom = '  const testerPool = testerChannels;';
    const m42AnchorTo = '  const testerPool = testerChannels.length > 0 ? testerChannels : reviewable; // 变异点：没有通道就退回复核池';

    const i4hVerified = () => ({
      'sandbox-writer:stub-writer': { capabilities: ['projectWrite'], family: 'alibaba' },
      'cli-reviewer:kiro': { capabilities: ['review'], family: 'anthropic' },
      'cli-reviewer:codebuddy': { capabilities: ['review'], family: 'tencent' },
      'role-test-adapter': { capabilities: [i4hChannel], family: 'host' },
    });
    const i4hSelection = (testers) => ({
      writers: [{ roleId: 'role-writer-1', vendor: 'qwen3-coder', family: 'alibaba', toolId: 'sandbox-writer:stub-writer' }],
      testers,
      reviewers: [{ roleId: 'role-reviewer-1', vendor: 'claude-sonnet-4.5', family: 'anthropic', toolId: 'cli-reviewer:kiro' }],
    });
    const m43Probe = (mod) => {
      const bound = mod.bindSelectionToAdapterEvidence({
        selection: i4hSelection([{ roleId: 'role-tester-1', vendor: 'hunyuan-code', family: 'tencent', toolId: 'cli-reviewer:codebuddy' }]),
        adapterEvidence: { verifiedAdapters: i4hVerified(), catalogs: [qoder, kiro, buddy, testAdapter] },
      });
      return Boolean(bound && bound.ok === true);
    };
    const m43AnchorFrom = "    if (group !== 'testers' || channelToolIds.size === 0) return null;";
    const m43AnchorTo = '    if (true) return null; // 变异点：测试位不核盲测通道';

    const m44Probe = (mod) => {
      const A = { toolId: 'tool-a', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite', 'review', i4hChannel] };
      const B = { toolId: 'tool-b', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['projectWrite'] };
      const C = { toolId: 'tool-c', model: 'hunyuan-code', family: 'tencent', capabilities: ['review'] };
      const res = mod.buildRoleVendorEvidence({
        installedAdapters: i4hInstalled([A, B, C]),
        catalogs: [A, B, C],
        requiredAdapters: [],
      });
      const writer = res && res.ok ? res.vendorSelection.selection.writers[0] : null;
      // 坏行为：要么写手仍固定取排序第一个（tool-a），要么干脆凑不出来报不齐家族。
      if (!res || res.ok !== true) return true;
      return Boolean(writer && writer.toolId === 'tool-a');
    };
    const m44AnchorFrom = '  for (const writerPick of writable) {';
    const m44AnchorTo = '  for (const writerPick of writable.slice(0, 1)) { // 变异点：写手固定取第一个';

    const m45Probe = (mod) => {
      const bound = mod.bindSelectionToAdapterEvidence({
        selection: {
          writers: [{ roleId: 'w1', vendor: 'qwen3-coder', family: 'alibaba', toolId: 'sandbox-writer:stub-writer' }],
          testers: [{ roleId: 't1', vendor: 'role-test-adapter', family: 'host', toolId: 'role-test-adapter' }],
          reviewers: [{ roleId: 'r1', vendor: 'auto', family: 'uncertain', toolId: 'cli-reviewer:copilot' }],
        },
        adapterEvidence: {
          verifiedAdapters: { ...i4hVerified(), 'cli-reviewer:copilot': { capabilities: ['review'], family: 'uncertain' } },
          catalogs: [qoder, kiro, buddy, testAdapter, copilot],
        },
      });
      return Boolean(bound && bound.ok === true);
    };
    const m45AnchorFrom = "      if ((family && UNVERIFIED_VENDOR_FAMILIES.has(family.trim().toLowerCase())) || (party && party.vendorUncertain === true)) {";
    const m45AnchorTo = '      if (false) { // 变异点：控制器不核厂商是否核实';

    const m46Probe = (mod) => {
      const dir = makeTemp('r11i4h-m46-');
      const fix = makeValidAdmissionFixture(dir);
      const spaceId = 'sp-m46';
      const ctrl = mod.createRoleSplitController({
        spaceId,
        getBinding: () => ({ spaceId, folderId: `fld-${spaceId}`, bindingEpoch: 1, realPath: dir }),
        isAutonomyV2Enabled: () => true,
        getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
        getAdmissionConfig: () => ({
          recordPath: fix.recordPath,
          registryPath: fix.registryPath,
          acceptanceManifest: fix.acceptanceManifest,
          installedAdapters: fix.installedAdapters,
          requiredAdapters: fix.requiredAdapters,
        }),
        dataDir: path.join(dir, 'data'),
        getTrustedProposal: () => {
          const err = new Error('盲测通道缺失');
          err.code = 'SELECTION_ROLE_CAPABILITY_MISSING';
          err.reason = 'TESTER_CHANNEL_MISSING';
          throw err;
        },
        getDispatchEvidence: (req) => ({ spaceId: req.spaceId, planId: req.planId, revision: req.revision, bindingEpoch: 1, modeRevision: 0, dispatchAllowed: false, needsCompletion: true, policyVersion: 'r11-i4h-mut', tier: 'large', fastTrackKind: null }),
      });
      const proposed = ctrl.proposePlan({ goal: 'm46', tasks: [{ taskId: 't1', writes: ['src/a.js'] }] }, { role: 'owner', id: 'owner' });
      // 坏行为：重包时把宿主专用码丢了。
      return Boolean(proposed && proposed.ok === false && proposed.causeCode !== 'SELECTION_ROLE_CAPABILITY_MISSING');
    };
    const m46AnchorFrom = '          causeCode,\n          causeReason,';
    const m46AnchorTo = '          causeCode: null, // 变异点：重包时丢掉宿主专用码\n          causeReason: null,';

    assert.equal(m41Probe(roleHostEvidence), false, '真实实现：未核实厂商不进候选池');
    assert.equal(m42Probe(roleHostEvidence), false, '真实实现：声明盲测通道却没装必须拒');
    assert.equal(m43Probe(roleHostEvidence), false, '真实实现：测试位必须在通道工具上');
    assert.equal(m44Probe(roleHostEvidence), false, '真实实现：写手要按可行组合挑，不固定第一个');
    assert.equal(m45Probe(roleHostEvidence), false, '真实实现：控制器要拒未核实厂商');
    assert.equal(m46Probe(roleRun), false, '真实实现：专用码必须透传');
    mutants.push(['M41（未核实厂商进候选池）', m41Probe(loadRoleRunMutant([[m41AnchorFrom, m41AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M42（盲测通道声明不强制）', m42Probe(loadRoleRunMutant([
      [m42AnchorFrom, m42AnchorTo],
      ['  if (testerChannels.length === 0) {', '  if (false) { // 变异点：一件通道都没装也照样出卡'],
    ], 'role-host-evidence.js'))]);
    mutants.push(['M43（测试位不核通道）', m43Probe(loadRoleRunMutant([[m43AnchorFrom, m43AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M44（写手固定取第一个）', m44Probe(loadRoleRunMutant([[m44AnchorFrom, m44AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M45（控制器不核厂商核实）', m45Probe(loadRoleRunMutant([[m45AnchorFrom, m45AnchorTo]], 'role-host-evidence.js'))]);
    mutants.push(['M46（重包丢专用码）', m46Probe(loadRoleRunMutant([[m46AnchorFrom, m46AnchorTo]], 'role-run.js'))]);

    for (const [label, caught] of mutants) {
      assert.equal(caught, true, `${label} 必须被捕获`);
    }
    console.log(`  R11-I4 / I4F / I4H 变异探针：${mutants.filter(([, caught]) => caught).length}/${mutants.length} 条全部被捕获（M20–M46）`);
  });

  // R11-I1：可信提案/适配器证据/实际回显的专项回归（独立文件，经此处注册进 npm test）。
  await require('./r11-role-host-evidence').runHostEvidenceTests(test);

  // 清理临时目录
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  (async () => {
    await runRoleRunTests(test);
    for (const item of tests) {
      try {
        await item.fn();
        passed += 1;
        console.log('  ok  ' + item.name);
      } catch (err) {
        failed += 1;
        console.log('  FAIL ' + item.name);
        console.log('       ' + ((err && err.message) || String(err)).split('\n').join('\n       '));
      }
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  })();
}

module.exports = { runRoleRunTests };
