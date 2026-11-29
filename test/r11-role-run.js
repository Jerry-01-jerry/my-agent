'use strict';

require('./_isolate-env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const admission = require('../project/role-admission');
const roleRun = require('../project/role-run');
const roleDeps = require('../project/role-dependencies');
const roleScope = require('../project/role-scope');
const roleTests = require('../project/role-tests');
const roleIntegration = require('../project/role-integration');
const roleProcTime = require('../project/role-proc-time');
const { createFolderRegistry } = require('../project/files');
const { createSnapshot } = require('../project/snapshot');
const { openBudgetLedger } = require('../project/leader-budget');

async function runRoleRunTests(test) {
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

    const one = ctrl.proposePlan({ goal: '单任务', tasks: [{ taskId: 't1' }] });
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

    const tasks64 = Array.from({ length: 64 }, (_, i) => ({ taskId: `t${i + 1}` }));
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

  // ── 6. 架构原文五条必抓变异 ──────────────────────────────────────
  // M1: 开关关或记录失配仍派工
  const m1Probe = (mod) => {
    const dir = makeTemp('r11g2-m1-');
    const fix = makeValidAdmissionFixture(dir);
    const ctrl = mod.createRoleSplitController({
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
    const prop = ctrl.proposePlan({ goal: 'm11', tasks: [{ taskId: 't1' }, { taskId: 't2' }] });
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

  await test('架构必抓变异（五条 + R11-GF 三条 + R11-GF2 四条：卡面不显示上限/切 TZ 判死/只验实装/证据步数覆盖/差额无复算）全部被捕获，且真实实现自检全拦截', async () => {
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
  });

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
