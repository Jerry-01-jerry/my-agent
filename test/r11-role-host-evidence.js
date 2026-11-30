'use strict';

// R11-I1：可信提案、适配器证据与主进程入口的回归。
// 覆盖：证据指纹 / 宿主分级 / 异厂选角 / 适配器版本能力 / 实际回显二次复验（含 qoder 请求回填负例）
//      / 控制器批准前证据复验 / 准入开启而证据源未接 / main.js 原样转发 / 四条变异；
// R11-I1F：可信提案强制、跨源冲突、嵌套厂商、内容哈希指纹、compact 原型回归。

require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const roleRun = require('../project/role-run');
const hostEvidence = require('../project/role-host-evidence');
const roleDependencies = require('../project/role-dependencies');
const rolePlan = require('../project/role-plan');
const admission = require('../project/role-admission');
const { resolveModelVendorPolicy, collectAdapterCatalogEntries } = require('../workers');

const PROJECT_DIR = path.join(__dirname, '..', 'project');
const MAIN_PATH = path.join(__dirname, '..', 'main.js');

// ── 基础夹具 ────────────────────────────────────────────────────────────

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function makeEvidenceFixture(dir, overrides = {}) {
  const entrySource = 'module.exports = 1;\n';
  writeFile(dir, 'src/a/index.js', entrySource);
  writeFile(dir, 'test/a.test.js', '// baseline test\n');
  const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const baselineFiles = [
    { path: 'src/a/index.js', sha256: sha(entrySource) },
    { path: 'test/a.test.js', sha256: sha('// baseline test\n') },
  ];
  const dependencyGraph = roleDependencies.buildDependencyGraph({
    root: dir,
    entries: ['src/a/index.js'],
  });
  const adapter = rolePlan.createDefaultNodeAdapter({
    modules: [{ id: 'mod-a', dir: 'src/a', entries: ['src/a/index.js'], kind: 'lib' }],
  });
  const testFingerprint = {
    supportedCommand: true,
    command: 'npm test',
    fingerprint: 'sha256-baseline-tests',
  };
  return {
    baselineFiles,
    dependencyGraph,
    adapter,
    testFingerprint,
    ...overrides,
  };
}

const REGISTRY_ENTRIES = [
  { id: 'openai', family: 'openai', aliases: ['gpt-5'] },
  { id: 'openai-azure', family: 'openai', aliases: ['gpt-5-azure'] },
  { id: 'deepseek', family: 'deepseek', aliases: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'kimi', family: 'kimi', aliases: ['kimi-k2'] },
  { id: 'claude', family: 'claude', aliases: ['claude-opus'] },
  { id: 'qwen', family: 'qwen', aliases: ['qwen-max'] },
];

const RAW_SELECTION = {
  writers: [
    { roleId: 'w1', vendor: 'gpt-5' },
    { roleId: 'w2', vendor: 'deepseek-chat' },
  ],
  testers: [{ roleId: 't1', vendor: 'kimi-k2' }],
  reviewers: [{ roleId: 'r1', vendor: 'claude-opus' }],
};

function frozenSelection() {
  const res = hostEvidence.verifyVendorSelection({
    selection: RAW_SELECTION,
    registryEntries: REGISTRY_ENTRIES,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.selection;
}

function echoCall(overrides = {}) {
  return {
    callId: 'call-1',
    sessionId: 'session-1',
    stageId: 'stage-write',
    treeHash: 'tree-a',
    role: 'writer',
    roleId: 'w1',
    requestedModel: 'gpt-5',
    ...overrides,
  };
}

function echoResponse(overrides = {}) {
  return { echo: { source: 'adapter-response', model: 'gpt-5', ...overrides } };
}

// ── 准入夹具（与 r11-role-run 同构，但独立一份，避免测试文件互相牵连）──────

function makeAdmissionFixture(dir) {
  const reportPath = path.join(dir, 'acceptance-report.md');
  const reportContent = '# R11-I1 验收报告\n全量通过。\n';
  fs.writeFileSync(reportPath, reportContent, 'utf8');
  const reportSha = admission.computeSha256(reportContent);

  const recordPath = path.join(dir, 'role-split-enabled.json');
  fs.writeFileSync(recordPath, JSON.stringify({
    schemaVersion: admission.ADMISSION_SCHEMA_VERSION,
    enabled: true,
    implVersion: admission.ROLE_SPLIT_IMPL_VERSION,
    acceptanceReportSha256: reportSha,
    acceptanceReportPath: reportPath,
  }, null, 2), 'utf8');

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
  fs.writeFileSync(registryPath, JSON.stringify({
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
    },
  }, null, 2), 'utf8');

  return {
    recordPath,
    registryPath,
    acceptanceManifest: {
      [admission.ROLE_SPLIT_IMPL_VERSION]: { approvedReportSha256: reportSha },
    },
    installedAdapters: {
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
    },
    requiredAdapters: [
      { toolId: 'codex-cli', requiredCapability: admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE },
      { toolId: 'host-file-tool', requiredCapability: admission.ADAPTER_CAPABILITIES.FILE_TOOL_PREWRITE_GATE },
      { toolId: 'role-test-adapter', requiredCapability: admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL },
    ],
  };
}

// R11-I4F ②：批准侧要求「选角 + 逐成员实装证据」两组齐全，控制台夹具各交一份真证据。
// 三件工具、三种家族，验收指纹由准入模块现算，和 verifySelectedAdapters 同源。
function adapterEvidenceFixture(dir) {
  const toolIds = ['codex-cli', 'ds-cli', 'kimi-cli', 'claude-cli'];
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
      { toolId: 'claude-cli', model: 'claude-opus', family: 'claude' },
    ],
    // 与 RAW_SELECTION 逐成员对齐：w1 codex / w2 ds / t1 kimi / r1 claude。
    modelSelection: {
      writers: [
        { roleId: 'w1', toolId: 'codex-cli', model: 'gpt-5', family: 'openai' },
        { roleId: 'w2', toolId: 'ds-cli', model: 'deepseek-chat', family: 'deepseek' },
      ],
      testers: [{ roleId: 't1', toolId: 'kimi-cli', model: 'kimi-k2', family: 'kimi' }],
      reviewers: [{ roleId: 'r1', toolId: 'claude-cli', model: 'claude-opus', family: 'claude' }],
    },
  };
}

function admissionOptions(dir) {
  const fix = makeAdmissionFixture(dir);
  return {
    recordPath: fix.recordPath,
    registryPath: fix.registryPath,
    acceptanceManifest: fix.acceptanceManifest,
    installedAdapters: fix.installedAdapters,
    requiredAdapters: fix.requiredAdapters,
  };
}

function makeController(dir, {
  spaceId = 'sp-r11i1',
  evidenceRef,
  withTrustedProposal = true,
  withDispatchEvidence = true,
  selection = RAW_SELECTION,
  dispatchEvidenceFactory = null,
  trustedProposalFactory = null,
} = {}) {
  const live = { bindingEpoch: 1, mode: 'auto', modeRevision: 0 };
  const ctrl = roleRun.createRoleSplitController({
    spaceId,
    getBinding: () => ({
      spaceId,
      folderId: `fld-${spaceId}`,
      bindingEpoch: live.bindingEpoch,
      realPath: dir,
    }),
    isAutonomyV2Enabled: () => true,
    getMemberMode: () => ({ mode: live.mode, modeRevision: live.modeRevision }),
    getAdmissionConfig: () => admissionOptions(dir),
    dataDir: path.join(dir, 'data'),
    ...(withTrustedProposal ? {
      getTrustedProposal: trustedProposalFactory || (() => ({
        evidence: evidenceRef.value,
        vendorSelection: { selection, registryEntries: REGISTRY_ENTRIES },
        adapterEvidence: adapterEvidenceFixture(dir),
      })),
    } : {}),
    ...(dispatchEvidenceFactory ? { getDispatchEvidence: dispatchEvidenceFactory } : (withDispatchEvidence ? {
      getDispatchEvidence: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        dispatchAllowed: true,
        needsCompletion: false,
        policyVersion: 'r11-i1-test',
        tier: 'architecture',
        fastTrackKind: null,
      }),
    } : {})),
  });
  return { ctrl, live, owner: { role: 'owner', id: 'owner' } };
}

function loadMutant(relPath, replacements, tag) {
  const sourcePath = path.join(PROJECT_DIR, relPath);
  const original = fs.readFileSync(sourcePath, 'utf8');
  let mutated = original;
  for (const [from, to] of replacements) {
    assert.ok(mutated.includes(from), `变异锚点缺失（${relPath}）：${from.slice(0, 70)}`);
    mutated = mutated.split(from).join(to);
  }
  const mod = new Module(`mutant:${relPath}:${tag}:${Date.now()}:${Math.random()}`);
  mod.filename = sourcePath;
  mod.paths = Module._nodeModulePaths(PROJECT_DIR);
  mod._compile(mutated, sourcePath);
  return mod.exports;
}

function mainHandlerSlice(channel, nextChannel) {
  const source = fs.readFileSync(MAIN_PATH, 'utf8');
  const opener = [`ipcMain.handle('${channel}'`, `ipc.handle('${channel}'`].find((needle) => source.includes(needle));
  assert.ok(opener, `main.js 里找不到 ${channel} 的处理器`);
  const start = source.indexOf(opener);
  const end = nextChannel
    ? [`ipcMain.handle('${nextChannel}'`, `ipc.handle('${nextChannel}'`]
      .map((needle) => source.indexOf(needle, start)).filter((idx) => idx > start)
      .sort((a, b) => a - b)[0] ?? source.length
    : source.length;
  assert.ok(end > start, `找不到 ${channel} 的下一个处理器边界`);
  return source.slice(start, end);
}

// ── 测试 ───────────────────────────────────────────────────────────────

async function runHostEvidenceTests(test) {
  const tempDirs = [];
  function temp(prefix) {
    const dir = makeTemp(prefix);
    tempDirs.push(dir);
    return dir;
  }

  await test('R11-I1 提案证据指纹：自报 tier/classification/vendorSelection/dispatchAllowed 一律 FORBIDDEN，证据缺项 INVALID_HOST_EVIDENCE', async () => {
    const dir = temp('r11i1-fp-');
    const evidence = makeEvidenceFixture(dir);
    for (const field of hostEvidence.FORBIDDEN_PROPOSAL_FIELDS) {
      const res = hostEvidence.fingerprintProposalEvidence({ ...evidence, [field]: 'forged' });
      assert.equal(res.ok, false, `${field} 必须拒`);
      assert.equal(res.code, 'FORBIDDEN_PAYLOAD_FIELD', `${field} 应报 FORBIDDEN_PAYLOAD_FIELD`);
    }
    const missingGraph = hostEvidence.fingerprintProposalEvidence({ ...evidence, dependencyGraph: null });
    assert.equal(missingGraph.ok, false);
    assert.equal(missingGraph.code, 'INVALID_HOST_EVIDENCE');
    assert.ok(missingGraph.missing.includes('dependencyGraph'), JSON.stringify(missingGraph));

    const noAdapter = hostEvidence.fingerprintProposalEvidence({ ...evidence, adapter: null });
    assert.equal(noAdapter.ok, false);
    assert.ok(noAdapter.missing.includes('adapter'));

    const a = hostEvidence.fingerprintProposalEvidence(evidence);
    const b = hostEvidence.fingerprintProposalEvidence({ ...evidence, baselineFiles: [...evidence.baselineFiles].reverse() });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.evidenceFingerprint, b.evidenceFingerprint, '基线文件顺序不改变指纹');
    const changed = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      testFingerprint: { ...evidence.testFingerprint, fingerprint: 'sha256-other' },
    });
    assert.notEqual(changed.evidenceFingerprint, a.evidenceFingerprint, '测试指纹变了必须变指纹');
  });

  await test('R11-I1 宿主分级：证据齐全才放行；适配器不可验证/图缺失/测试指纹缺失一律不完整', async () => {
    const dir = temp('r11i1-classify-');
    const evidence = makeEvidenceFixture(dir);
    const ok = hostEvidence.buildTrustedProposal({
      evidence,
      tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }],
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.classification.dispatchAllowed, true);
    assert.equal(ok.classification.policyVersion, rolePlan.DISPATCH_POLICY_VERSION);
    assert.equal(typeof ok.evidenceFingerprint, 'string');

    const unsupported = hostEvidence.buildTrustedProposal({
      evidence: { ...evidence, adapter: { ...evidence.adapter, supportsFileListing: false } },
      tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }],
    });
    assert.equal(unsupported.ok, true);
    assert.equal(unsupported.classification.dispatchAllowed, false);
    assert.equal(unsupported.classification.needsCompletion, true);

    const noTests = hostEvidence.buildTrustedProposal({
      evidence: { ...evidence, testFingerprint: null },
      tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }],
    });
    assert.equal(noTests.ok, false, '缺测试指纹属于证据源缺失，不得出结论');
    assert.equal(noTests.code, 'INVALID_HOST_EVIDENCE');
    assert.ok((noTests.detail || '').includes('testFingerprint'), noTests.detail);

    const badTasks = hostEvidence.buildTrustedProposal({ evidence, tasks: [] });
    assert.equal(badTasks.ok, false);
    assert.equal(badTasks.code, 'INVALID_TASKS');
  });

  await test('R11-I1 异厂选角：按家族两两不相交；同厂/未登记/家族自称不符/角色重复/贡献者越界全拒', async () => {
    const ok = hostEvidence.verifyVendorSelection({
      selection: RAW_SELECTION,
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(ok.selection.writers.map((p) => p.vendor), ['openai', 'deepseek']);
    assert.match(ok.vendorSelectionFingerprint, /^[0-9a-f]{64}$/);

    const sameFamily = hostEvidence.verifyVendorSelection({
      selection: {
        ...RAW_SELECTION,
        testers: [{ roleId: 't1', vendor: 'gpt-5-azure' }],
      },
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(sameFamily.ok, false);
    assert.equal(sameFamily.code, 'SAME_VENDOR', JSON.stringify(sameFamily));

    const unknown = hostEvidence.verifyVendorSelection({
      selection: { ...RAW_SELECTION, reviewers: [{ roleId: 'r1', vendor: 'mystery-model' }] },
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'UNKNOWN_VENDOR');

    const claimed = hostEvidence.verifyVendorSelection({
      selection: {
        ...RAW_SELECTION,
        reviewers: [{ roleId: 'r1', vendor: 'claude-opus', family: 'openai' }],
      },
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(claimed.ok, false);
    assert.equal(claimed.code, 'VENDOR_FAMILY_MISMATCH');

    const dup = hostEvidence.verifyVendorSelection({
      selection: {
        ...RAW_SELECTION,
        testers: [{ roleId: 'w1', vendor: 'kimi-k2' }],
      },
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'DUPLICATE_ROLE', JSON.stringify(dup));

    const badContributor = hostEvidence.verifyVendorSelection({
      selection: { ...RAW_SELECTION, contributors: [{ roleId: 'c1', vendor: 'kimi-k2', contributesTo: 'ops' }] },
      registryEntries: REGISTRY_ENTRIES,
    });
    assert.equal(badContributor.ok, false);
    assert.equal(badContributor.code, 'CONTRIBUTOR_SCOPE_UNKNOWN');
  });

  await test('R11-I1 适配器证据：未安装/版本/能力/指纹/家族不符分别报码，全绿给出指纹', async () => {
    const dir = temp('r11-i1-adapter-');
    const fix = makeAdmissionFixture(dir);
    const selection = frozenSelection();
    // R11-I1F ⑤：选中的角色必须落在 resolveSelected 真核过的实装条目上。
    // 这里用验收夹具里三个 requiredAdapters（codex-cli / host-file-tool / role-test-adapter）
    // 作为可绑定条目；额外放一条未准入的目录条目，专门验证「目录有条目但没实装/没准入」。
    const modelSelection = {
      writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'codex-cli', family: 'openai' }],
      testers: [{ roleId: 't1', toolId: 'role-test-adapter', model: 'kimi-k2', family: 'kimi' }],
      reviewers: [{ roleId: 'r1', toolId: 'host-file-tool', model: 'host-file-tool', family: 'claude' }],
    };
    const catalogs = [
      { toolId: 'codex-cli', model: 'codex-cli', family: 'openai' },
      { toolId: 'role-test-adapter', model: 'kimi-k2', family: 'kimi' },
      { toolId: 'host-file-tool', model: 'host-file-tool', family: 'claude' },
      { toolId: 'sandbox-writer:qoder', model: 'qoder', family: 'qoder' },
    ];
    const base = {
      registry: JSON.parse(fs.readFileSync(fix.registryPath, 'utf8')),
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
      catalogs,
      modelSelection,
    };
    const ok = hostEvidence.verifyAdapterEvidence(base);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.match(ok.adapterEvidenceFingerprint, /^[0-9a-f]{64}$/);

    const notInstalled = hostEvidence.verifyAdapterEvidence({
      ...base,
      installedAdapters: { ...fix.installedAdapters, 'codex-cli': { ...fix.installedAdapters['codex-cli'], installed: false } },
    });
    assert.equal(notInstalled.ok, false);
    assert.equal(notInstalled.code, 'ADAPTER_NOT_INSTALLED');

    const version = hostEvidence.verifyAdapterEvidence({
      ...base,
      installedAdapters: { ...fix.installedAdapters, 'codex-cli': { ...fix.installedAdapters['codex-cli'], toolVersion: '2.0.0' } },
    });
    assert.equal(version.ok, false);
    assert.equal(version.code, 'ADAPTER_VERSION_MISMATCH');

    const capability = hostEvidence.verifyAdapterEvidence({
      ...base,
      installedAdapters: { ...fix.installedAdapters, 'host-file-tool': { ...fix.installedAdapters['host-file-tool'], capabilities: [] } },
    });
    assert.equal(capability.ok, false);
    assert.equal(capability.code, 'ADAPTER_CAPABILITY_MISMATCH');

    const fingerprint = hostEvidence.verifyAdapterEvidence({
      ...base,
      installedAdapters: { ...fix.installedAdapters, 'role-test-adapter': { ...fix.installedAdapters['role-test-adapter'], acceptanceFingerprint: 'sha256-forged' } },
    });
    assert.equal(fingerprint.ok, false);
    assert.equal(fingerprint.code, 'ADAPTER_FINGERPRINT_MISMATCH');

    const familyMismatch = hostEvidence.verifyAdapterEvidence({
      ...base,
      catalogs: catalogs.map((entry) => (entry.toolId === 'codex-cli' ? { ...entry, family: 'deepseek' } : entry)),
    });
    assert.equal(familyMismatch.ok, false);
    assert.equal(familyMismatch.code, 'VENDOR_FAMILY_MISMATCH', JSON.stringify(familyMismatch));

    const missingEntry = hostEvidence.verifyAdapterEvidence({
      ...base,
      catalogs: catalogs.filter((entry) => entry.toolId !== 'host-file-tool'),
    });
    assert.equal(missingEntry.ok, false);
    assert.equal(missingEntry.code, 'ADAPTER_NOT_INSTALLED');

    // 目录里有条目、注册表和实装里都没有它 —— 旧实现会 ok:true，现在必须拒。
    const unadmitted = hostEvidence.verifyAdapterEvidence({
      ...base,
      modelSelection: {
        ...modelSelection,
        writers: [{ roleId: 'w1', toolId: 'sandbox-writer:qoder', model: 'qoder', family: 'qoder' }],
      },
    });
    assert.equal(unadmitted.ok, false, JSON.stringify(unadmitted));
    assert.equal(unadmitted.code, 'ADAPTER_NOT_INSTALLED');
    assert.equal(unadmitted.reason, 'ADAPTER_NOT_ADMITTED');
  });

  await test('R11-I1 实际回显：适配器元数据可复验；缺回显/请求模型回填/旧 actualModel/来源不可信/家族自称不符全拒', async () => {
    const approval = frozenSelection();
    const ok = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: echoResponse(),
      expect: { stageId: 'stage-write', treeHash: 'tree-a' },
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.vendor, 'openai');
    assert.match(ok.echoFingerprint, /^[0-9a-f]{64}$/);

    const missing = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: {},
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'ECHO_MISSING');

    const backfilled = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: { actualModel: 'gpt-5' },
    });
    assert.equal(backfilled.ok, false);
    assert.equal(backfilled.reason, 'ECHO_BACKFILLED');

    const qoderShape = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: { actualModel: 'gpt-5', echo: { model: 'gpt-5', source: 'request-backfill' } },
    });
    assert.equal(qoderShape.ok, false);
    assert.equal(qoderShape.reason, 'ECHO_BACKFILLED');

    const untrusted = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: echoResponse({ source: 'router-default' }),
    });
    assert.equal(untrusted.ok, false);
    assert.equal(untrusted.reason, 'ECHO_UNTRUSTED_SOURCE');

    const claimed = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: echoResponse({ family: 'deepseek' }),
    });
    assert.equal(claimed.ok, false);
    assert.equal(claimed.code, 'VENDOR_FAMILY_MISMATCH');

    const noModel = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: { echo: { source: 'adapter-response' } },
    });
    assert.equal(noModel.ok, false);
    assert.equal(noModel.reason, 'ECHO_MODEL_MISSING');
  });

  await test('R11-I1 回显偏离：换厂/换家族/未登记模型/工具不符/调用登记不全/阶段或树不符/角色未批准全拒', async () => {
    const approval = frozenSelection();
    const base = {
      requireHostTransport: false, // R11-I4F ⑤：本用例验旧「正文回显」分支的偏离判定，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      expect: { stageId: 'stage-write', treeHash: 'tree-a' },
    };

    const vendorChanged = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall(),
      response: echoResponse({ model: 'deepseek-chat' }),
    });
    assert.equal(vendorChanged.ok, false);
    assert.equal(vendorChanged.reason, 'FAMILY_CHANGED');

    const familyChanged = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall({ roleId: 'w2' }),
      response: echoResponse({ model: 'gpt-5-azure' }),
    });
    assert.equal(familyChanged.ok, false);
    assert.equal(familyChanged.reason, 'FAMILY_CHANGED');

    const unknownModel = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall(),
      response: echoResponse({ model: 'mystery-model' }),
    });
    assert.equal(unknownModel.ok, false);
    assert.equal(unknownModel.code, 'UNKNOWN_VENDOR');

    const wrongTool = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall({ toolId: 'sandbox-writer:qoder' }),
      response: echoResponse({ toolId: 'cli-reviewer:kimi' }),
    });
    assert.equal(wrongTool.ok, false);
    assert.equal(wrongTool.reason, 'TOOL_MISMATCH');

    const badCall = hostEvidence.verifyActualEcho({
      ...base,
      call: { callId: 'call-1' },
      response: echoResponse(),
    });
    assert.equal(badCall.ok, false);
    assert.equal(badCall.code, 'ECHO_CALL_INVALID');

    const wrongStage = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall({ stageId: 'stage-review' }),
      response: echoResponse(),
      expect: { stageId: 'stage-write' },
    });
    assert.equal(wrongStage.ok, false);
    assert.equal(wrongStage.reason, 'STAGE_MISMATCH');

    const notApproved = hostEvidence.verifyActualEcho({
      ...base,
      call: echoCall({ roleId: 'w9' }),
      response: echoResponse(),
    });
    assert.equal(notApproved.ok, false);
    assert.equal(notApproved.code, 'ROLE_NOT_APPROVED');
  });

  await test('R11-I1 回显批：空批拒、首批坏即整批拒、贡献者收到后参与重算且越界拒', async () => {
    const approval = frozenSelection();

    const empty = hostEvidence.verifyActualEchoBatch({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls: [],
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'ECHO_CALL_INVALID');

    const batch = hostEvidence.verifyActualEchoBatch({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls: [
        { call: echoCall(), response: echoResponse() },
        { call: echoCall({ callId: 'call-2', roleId: 'w2', requestedModel: 'deepseek-chat' }), response: echoResponse({ model: 'deepseek-chat' }) },
      ],
    });
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.equal(batch.verified.length, 2);

    const badSecond = hostEvidence.verifyActualEchoBatch({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls: [
        { call: echoCall(), response: echoResponse() },
        { call: echoCall({ callId: 'call-2' }), response: {} },
      ],
    });
    assert.equal(badSecond.ok, false);
    assert.equal(badSecond.index, 1);

    const contribApproval = {
      ...approval,
      contributors: [
        ...(approval.contributors || []),
      ],
    };
    const contrib = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval: contribApproval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall({
        callId: 'call-c1',
        role: 'contributor',
        roleId: 'c1',
        contributesTo: 'tests',
        requestedModel: 'kimi-k2',
      }),
      response: echoResponse({ model: 'kimi-k2' }),
      receivedContributors: [{ roleId: 'c1', vendor: 'kimi-k2', contributesTo: 'tests' }],
    });
    // gpt-5-codex 属 openai，与测试侧 kimi 不冲突 → 应当放行。
    assert.equal(contrib.ok, true, JSON.stringify(contrib));

    const wrongScope = hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval: contribApproval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall({
        callId: 'call-c1',
        role: 'contributor',
        roleId: 'c1',
        contributesTo: 'tests',
        requestedModel: 'qwen-max',
      }),
      response: echoResponse({ model: 'qwen-max' }),
      receivedContributors: [{ roleId: 'c1', vendor: 'qwen-max', contributesTo: 'implementation' }],
    });
    assert.equal(wrongScope.ok, false, JSON.stringify(wrongScope));
    assert.equal(wrongScope.reason, 'CONTRIBUTOR_SCOPE_MISMATCH');
  });

  await test('R11-I1 控制器：提案存证据指纹+冻结选角，renderer 的 tier/classificationInput/vendorSelectionInput 一律拒，批准前按指纹复验', async () => {
    const dir = temp('r11-i1-controller-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl, owner } = makeController(dir, { evidenceRef });
    const tasks = [{ taskId: 't1', writes: ['src/a/feature.js'] }];

    for (const [field, value] of [
      ['tier', 'fast'],
      ['classificationInput', { tier: 'fast', dispatchAllowed: true }],
      ['vendorSelectionInput', { writers: [] }],
    ]) {
      const rejected = ctrl.proposePlan({ goal: '伪造字段', tasks, [field]: value });
      assert.equal(rejected.ok, false, `${field} 必须拒`);
      assert.equal(rejected.code, 'FORBIDDEN_PAYLOAD_FIELD', `${field} 应报 FORBIDDEN_PAYLOAD_FIELD`);
    }

    const proposed = ctrl.proposePlan({ goal: 'R11-I1 提案', tasks });
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    const expectedFingerprint = hostEvidence.fingerprintProposalEvidence(evidenceRef.value).evidenceFingerprint;
    assert.equal(proposed.card.proposalEvidenceFingerprint, expectedFingerprint);
    assert.match(proposed.card.vendorSelectionFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(proposed.card.classification.dispatchAllowed, true);
    assert.equal(proposed.card.tier, 'architecture');

    // 证据变了：批准必须作废，且不写已批状态。
    evidenceRef.value = {
      ...evidenceRef.value,
      testFingerprint: { ...evidenceRef.value.testFingerprint, fingerprint: 'sha256-drifted' },
    };
    const stale = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: 1,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(stale.code, 'STALE_REVISION');
    assert.equal(stale.reason, 'PROPOSAL_EVIDENCE_CHANGED');
    assert.equal(ctrl.getState().approvedPlanCard, null);

    // 证据恢复后同一张卡可以批。
    evidenceRef.value = makeEvidenceFixture(dir);
    const approved = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: 1,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(approved.card.dispatchEvidence.source, 'host');
    assert.equal(approved.card.dispatchEvidence.policyVersion, 'r11-i1-test');
  });

  await test('R11-I1 控制器：准入已开而证据源未接一律拒批（EVIDENCE_PROVIDER_MISSING），待批卡保留、已批位不写', async () => {
    const dir = temp('r11-i1-nogate-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl, owner } = makeController(dir, { evidenceRef, withDispatchEvidence: false });
    const proposed = ctrl.proposePlan({ goal: '无证据源', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    const res = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: 1,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(res.reason, 'EVIDENCE_PROVIDER_MISSING');
    assert.equal(res.dispatchAllowed, false);
    assert.equal(ctrl.getState().approvedPlanCard, null);
    assert.equal(ctrl.getState().pendingPlanCard.planId, proposed.card.planId);

    // 同一控制器连提案都不该有：宿主可信提案缺失时卡上没有分类结论。
    const noTrusted = makeController(dir, { evidenceRef, withTrustedProposal: false });
    const bare = noTrusted.ctrl.proposePlan({ goal: '无提案证据', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    assert.equal(bare.ok, true);
    assert.equal(bare.card.classification, null);
    assert.equal(bare.card.proposalEvidenceFingerprint, null);
    // 证据源在但结论缺失：dispatchAllowed 不是自有 true 一律拒批。
    const missingVerdict = makeController(dir, {
      spaceId: 'm9c',
      evidenceRef,
      dispatchEvidenceFactory: (req) => ({
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        needsCompletion: false,
      }),
    });
    const mvPlan = missingVerdict.ctrl.proposePlan({ goal: 'm9c', tasks: [{ taskId: 't1', writes: ['src/a/c.js'] }] });
    const mvApproved = missingVerdict.ctrl.approvePlan({
      planId: mvPlan.card.planId,
      revision: 1,
      maxCalls: mvPlan.card.budget.maxCalls,
    }, missingVerdict.owner);
    assert.equal(mvApproved.ok, false, JSON.stringify(mvApproved));
    // R11-I1F ②：可信提案 true、派发证据连 dispatchAllowed 都没写 —— 证据不完整（不是冲突）。
    assert.equal(mvApproved.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(mvApproved.reason, 'DISPATCH_NOT_ALLOWED');
    assert.equal(mvApproved.dispatchVerdict, 'missing');
    assert.equal(mvApproved.dispatchAllowed, false);
    assert.equal(missingVerdict.ctrl.getState().approvedPlanCard, null);
  });

  // ── R11-I1F ①②：批准必须有可信提案；跨源结论矛盾要报冲突码 ─────────────────
  await test('R11-I1F ① 批准必须有可信提案：卡上无指纹/无分级时，即便派发证据给 true 也拒批', async () => {
    const dir = temp('r11-i1f-require-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl, owner } = makeController(dir, { evidenceRef, withTrustedProposal: false });
    const proposed = ctrl.proposePlan({ goal: '没有可信提案', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.equal(proposed.card.classification, null);
    assert.equal(proposed.card.proposalEvidenceFingerprint, null);

    const res = ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: 1,
      maxCalls: proposed.card.budget.maxCalls,
    }, owner);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(res.reason, 'PROPOSAL_EVIDENCE_MISSING');
    assert.equal(ctrl.getState().approvedPlanCard, null, '没有可信提案就不许写已批位');
    assert.equal(ctrl.getState().pendingPlanCard.planId, proposed.card.planId, '待批卡原样保留');
  });

  await test('R11-I1F ② 重算分级与派发证据矛盾：explicit false 报冲突码，缺字段仍按证据不完整', async () => {
    const dir = temp('r11-i1f-conflict-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const base = (planId, extra) => ({
      spaceId: 'sp-r11i1',
      planId,
      revision: 1,
      bindingEpoch: 1,
      modeRevision: 0,
      ...extra,
    });
    const rig = makeController(dir, {
      evidenceRef,
      dispatchEvidenceFactory: (req) => base(req.planId, { dispatchAllowed: false, needsCompletion: true }),
    });
    const proposed = rig.ctrl.proposePlan({ goal: '冲突', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    const conflict = rig.ctrl.approvePlan({
      planId: proposed.card.planId,
      revision: 1,
      maxCalls: proposed.card.budget.maxCalls,
    }, rig.owner);
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, 'CLASSIFICATION_CONFLICT');
    assert.equal(conflict.reason, 'DISPATCH_EVIDENCE_CONFLICT');
    assert.equal(conflict.trustedDispatchAllowed, true);
    assert.equal(conflict.dispatchAllowed, false);
    assert.equal(rig.ctrl.getState().approvedPlanCard, null);

    // 缺 dispatchAllowed 不算冲突，仍是证据不完整（variance：字段缺失不是 false）。
    const missingDir = temp('r11-i1f-missing-field-');
    const missingRef = { value: makeEvidenceFixture(missingDir) };
    const missing = makeController(missingDir, {
      evidenceRef: missingRef,
      dispatchEvidenceFactory: (req) => base(req.planId, { needsCompletion: false }),
    });
    const p2 = missing.ctrl.proposePlan({ goal: '缺字段', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    const incomplete = missing.ctrl.approvePlan({
      planId: p2.card.planId,
      revision: 1,
      maxCalls: p2.card.budget.maxCalls,
    }, missing.owner);
    assert.equal(incomplete.code, 'CLASSIFICATION_INCOMPLETE');
    assert.equal(incomplete.reason, 'DISPATCH_NOT_ALLOWED');
    assert.equal(incomplete.dispatchVerdict, 'missing');
  });

  // ── R11-I1F ③：任务里嵌套的自报厂商/分级字段 ───────────────────────────────
  await test('R11-I1F ③ 嵌套自报厂商：tasks[0].vendor 及任意深度同名自有字段一律 FORBIDDEN_PAYLOAD_FIELD', async () => {
    const dir = temp('r11-i1f-nested-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl } = makeController(dir, { evidenceRef });

    const direct = ctrl.proposePlan({ goal: '嵌套厂商', tasks: [{ taskId: 't1', vendor: 'gpt-5', writes: ['src/a/x.js'] }] });
    assert.equal(direct.ok, false, JSON.stringify(direct));
    assert.equal(direct.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(direct.path, 'tasks[0].vendor');
    assert.equal(direct.field, 'vendor');

    const deep = ctrl.proposePlan({
      goal: '深层嵌套',
      tasks: [{ taskId: 't1', meta: { selection: { vendor: 'deepseek-chat' } }, writes: ['src/a/y.js'] }],
    });
    assert.equal(deep.ok, false, JSON.stringify(deep));
    assert.equal(deep.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(deep.path, 'tasks[0].meta.selection.vendor');

    const tierish = ctrl.proposePlan({ goal: '嵌套分级', tasks: [{ taskId: 't1', dispatchAllowed: true, writes: ['src/a/z.js'] }] });
    assert.equal(tierish.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(tierish.path, 'tasks[0].dispatchAllowed');

    // 原型上的 vendor 不算自有字段：不命中（归一化只看自有键），但也会被未知字段拦。
    const protoTask = Object.create({ vendor: 'gpt-5' });
    Object.assign(protoTask, { taskId: 't1', writes: ['src/a/w.js'] });
    const protoRes = ctrl.proposePlan({ goal: '原型不夹带', tasks: [protoTask] });
    assert.equal(protoRes.ok, true, JSON.stringify(protoRes));
    assert.equal(ctrl.getState().pendingPlanCard.planId, protoRes.card.planId, '放行的提案才成为待批卡');
  });

  // ── R11-I1F ④：指纹覆盖文件内容哈希与分类输入 ─────────────────────────────
  await test('R11-I1F ④ 提案指纹覆盖基线内容哈希、acceptanceItems、aliases；缺内容哈希直接拒', async () => {
    const dir = temp('r11-i1f-fingerprint-');
    const evidence = makeEvidenceFixture(dir);
    const baseFp = hostEvidence.fingerprintProposalEvidence(evidence);
    assert.equal(baseFp.ok, true, JSON.stringify(baseFp));

    const changedBytes = {
      ...evidence,
      baselineFiles: evidence.baselineFiles.map((f) => (f.path === 'src/a/index.js'
        ? { ...f, sha256: crypto.createHash('sha256').update('module.exports = 2;\n', 'utf8').digest('hex') }
        : f)),
    };
    const bytesFp = hostEvidence.fingerprintProposalEvidence(changedBytes);
    assert.equal(bytesFp.ok, true, JSON.stringify(bytesFp));
    assert.notEqual(bytesFp.evidenceFingerprint, baseFp.evidenceFingerprint, '只改一个文件内容指纹必须变');

    const acceptance = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      acceptanceItems: [{ id: 'acc-1', title: '新增验收项' }],
    });
    assert.equal(acceptance.ok, true, JSON.stringify(acceptance));
    assert.notEqual(acceptance.evidenceFingerprint, baseFp.evidenceFingerprint);

    const aliases = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      aliases: { '@': 'src/a' },
    });
    assert.equal(aliases.ok, true, JSON.stringify(aliases));
    assert.notEqual(aliases.evidenceFingerprint, baseFp.evidenceFingerprint);

    const noHash = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      baselineFiles: ['src/a/index.js', 'test/a.test.js'],
    });
    assert.equal(noHash.ok, false, JSON.stringify(noHash));
    assert.equal(noHash.code, 'INVALID_HOST_EVIDENCE');
    assert.deepEqual(noHash.missing, ['baselineContentHash']);

    const treeHashOnly = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      baselineFiles: ['src/a/index.js', 'test/a.test.js'],
      baselineTreeHash: 'sha256:' + crypto.createHash('sha256').update('tree-1', 'utf8').digest('hex'),
    });
    assert.equal(treeHashOnly.ok, true, JSON.stringify(treeHashOnly));
    const treeHashTwo = hostEvidence.fingerprintProposalEvidence({
      ...evidence,
      baselineFiles: ['src/a/index.js', 'test/a.test.js'],
      baselineTreeHash: crypto.createHash('sha256').update('tree-2', 'utf8').digest('hex'),
    });
    assert.notEqual(treeHashTwo.evidenceFingerprint, treeHashOnly.evidenceFingerprint, '整树哈希变化必须改变指纹');
  });

  // ── R11-I1F：compact 其余三字段 + 拒绝路径的原型回归 ─────────────────────
  await test('R11-I1F compact 只认自有字段：tier/fastTrackKind/needsCompletion 原型不泄入批准摘要与拒绝回执', async () => {
    const dir = temp('r11-i1f-compact-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const proto = {
      policyVersion: 'r11-plan-proto',
      tier: 'architecture',
      fastTrackKind: 'fast',
      needsCompletion: true,
    };
    const protoEvidence = (req, extra) => {
      const ev = Object.create(proto);
      Object.assign(ev, {
        spaceId: req.spaceId,
        planId: req.planId,
        revision: req.revision,
        bindingEpoch: req.bindingEpoch,
        modeRevision: req.modeRevision,
        ...extra,
      });
      return ev;
    };

    const approveRig = makeController(dir, {
      evidenceRef,
      dispatchEvidenceFactory: (req) => protoEvidence(req, { dispatchAllowed: true }),
    });
    const p1 = approveRig.ctrl.proposePlan({ goal: '原型摘要', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    const approved = approveRig.ctrl.approvePlan({
      planId: p1.card.planId,
      revision: 1,
      maxCalls: p1.card.budget.maxCalls,
    }, approveRig.owner);
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const card = approveRig.ctrl.getState().approvedPlanCard;
    assert.equal(card.dispatchEvidence.policyVersion, null);
    assert.equal(card.dispatchEvidence.tier, null);
    assert.equal(card.dispatchEvidence.fastTrackKind, null);
    assert.equal(card.dispatchEvidence.needsCompletion, false);
    assert.equal(card.dispatchEvidence.dispatchAllowed, true);

    const rejectRig = makeController(dir, {
      spaceId: 'sp-r11i1',
      evidenceRef,
      dispatchEvidenceFactory: (req) => protoEvidence(req, { dispatchAllowed: false }),
    });
    const p2 = rejectRig.ctrl.proposePlan({ goal: '拒绝路径', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    const rejected = rejectRig.ctrl.approvePlan({
      planId: p2.card.planId,
      revision: 1,
      maxCalls: p2.card.budget.maxCalls,
    }, rejectRig.owner);
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'CLASSIFICATION_CONFLICT');
    const summary = rejected.dispatchClassification;
    assert.equal(summary.policyVersion, null);
    assert.equal(summary.tier, null);
    assert.equal(summary.fastTrackKind, null);
    assert.equal(summary.needsCompletion, false, '原型上的 needsCompletion=true 不许泄入拒绝回执');
  });

  await test('R11-I1 main.js 转发：propose 只传 goal/tasks；approveMerge 的 approvedSensitiveOps 原样转发（undefined ≠ 非数组）', async () => {
    const proposeBody = mainHandlerSlice('roleSplit:propose', 'roleSplit:approvePlan');
    assert.doesNotMatch(proposeBody, /classificationInput\s*[:=]/, '分类输入属于宿主托管字段，不能转发');
    assert.doesNotMatch(proposeBody, /vendorSelectionInput\s*[:=]/, '选角输入属于宿主托管字段，不能转发');
    assert.doesNotMatch(proposeBody, /\btier\s*:/, 'tier 不能由渲染端提交');
    assert.match(proposeBody, /tasks:\s*payload\.tasks/, 'tasks 必须原样转发');

    const mergeBody = mainHandlerSlice('roleSplit:approveMerge', 'roleSplit:stageMerge');
    assert.match(mergeBody, /approvedSensitiveOps:\s*payload\.approvedSensitiveOps/, '敏感项必须原样转发');
    assert.doesNotMatch(mergeBody, /Array\.isArray\(\s*payload\.approvedSensitiveOps\s*\)/, '不得在 IPC 口把非数组洗成 []');
  });

  await test('R11-I1 两窗语义：undefined → [] 首次发布；显式对象被 NON_ARRAY 拒；原样 [] 只回放不二次发布', async () => {
    const dir = temp('r11-i1-merge-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl, owner } = makeController(dir, { evidenceRef });
    const plan = ctrl.proposePlan({ goal: '合并', tasks: [{ taskId: 't1', writes: ['src/a/feature.js'] }] });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    const approved = ctrl.approvePlan({
      planId: plan.card.planId,
      revision: 1,
      maxCalls: plan.card.budget.maxCalls,
    }, owner);
    assert.equal(approved.ok, true, JSON.stringify(approved));

    const baseline = require('../project/role-integration').sha256Text('i1-baseline');
    const finalHash = require('../project/role-integration').sha256Text('i1-final');
    const staged = ctrl.stageMergeCard({
      mergeCardId: 'mc-i1',
      mergeCardVersion: 1,
      baselineTreeHash: baseline,
      finalTreeHash: finalHash,
      ops: [{ op: 'add', relPath: 'src/a/feature.js', beforeHash: null, afterHash: require('../project/role-integration').sha256Text('f') }],
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));

    let applyCalls = 0;
    const apply = async () => {
      applyCalls += 1;
      return { ok: true, published: true, receipt: { receiptId: 'rcpt-i1', treeHash: finalHash } };
    };

    // 伪造：对象不是数组（main.js 原样转发后控制器必须拒）。
    const forged = await ctrl.approveMerge({
      mergeCardId: 'mc-i1',
      mergeCardVersion: 1,
      approvedSensitiveOps: { 0: 'op-1' },
    }, owner, apply);
    assert.equal(forged.ok, false);
    assert.equal(forged.code, 'SENSITIVE_OP_UNAPPROVED');
    assert.equal(forged.reason, 'NON_ARRAY');
    assert.equal(applyCalls, 0);

    // 未带字段 = 没有敏感项 → 首次发布。
    const publish = await ctrl.approveMerge({
      mergeCardId: 'mc-i1',
      mergeCardVersion: 1,
    }, owner, apply);
    assert.equal(publish.ok, true, JSON.stringify(publish));
    assert.equal(applyCalls, 1);

    // 另一窗显式 [] 与已确认集合一致 → 只回放原回执。
    const replay = await ctrl.approveMerge({
      mergeCardId: 'mc-i1',
      mergeCardVersion: 1,
      approvedSensitiveOps: [],
    }, owner, apply);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replay, true);
    assert.equal(applyCalls, 1);
  });

  await test('R11-I1 适配器目录证据：workers 目录条目带 toolId/model/family/capabilities，模型→厂商策略可复核', async () => {
    const entries = collectAdapterCatalogEntries();
    assert.ok(Array.isArray(entries) && entries.length > 0, '目录不能为空');
    const toolIds = new Set();
    for (const entry of entries) {
      assert.match(entry.toolId, /^(sandbox-writer|cli-reviewer):/, JSON.stringify(entry));
      assert.ok(toolIds.add(entry.toolId));
      assert.equal(typeof entry.model, 'string');
      assert.equal(typeof entry.family, 'string');
      assert.ok(Array.isArray(entry.capabilities));
    }
    const qoder = resolveModelVendorPolicy('deepseek-chat');
    assert.equal(typeof qoder.vendor, 'string');
    assert.equal(resolveModelVendorPolicy('deepseek-chat').vendorKnown, true);
    assert.equal(qoder.isAuto, false);
    const autoPolicy = resolveModelVendorPolicy('auto');
    assert.equal(autoPolicy.isAuto, true);
  });

  // ── R11-I1G：摘要不许盖过复算 / 深层夹带 / toolId 精确匹配 / 反向矛盾 ──────
  await test('R11-I1G ① 宿主摘要不得盖过复算：摘要说允许、证据复算说不行，一律 CLASSIFICATION_CONFLICT 不出卡', async () => {
    const dir = temp('r11-i1g-summary-');
    const base = makeEvidenceFixture(dir);
    // 适配器不可列出文件 → 复算 dispatchAllowed=false；摘要却写 true，模拟宿主自报放宽。
    const relaxedAdapter = Object.assign({}, base.adapter, { supportsFileListing: false });
    const evidenceRef = {
      value: {
        ...base,
        adapter: relaxedAdapter,
        baselineFiles: base.baselineFiles,
        toJSON: base.toJSON,
      },
    };
    const summary = {
      policyVersion: 'r11-plan-v1',
      tier: 'architecture',
      fastTrackKind: null,
      dispatchAllowed: true,
      needsCompletion: false,
      requiresSerialByOpaqueDependency: false,
    };
    const { ctrl } = makeController(dir, {
      evidenceRef,
      trustedProposalFactory: () => ({ evidence: evidenceRef.value, classification: summary }),
    });
    const proposed = ctrl.proposePlan({
      goal: '摘要放宽',
      tasks: [{ taskId: 't1', writes: ['src/a/index.js'] }],
    });
    assert.equal(proposed.ok, false, JSON.stringify(proposed));
    assert.equal(proposed.code, 'CLASSIFICATION_CONFLICT');
    assert.equal(proposed.reason, 'TRUSTED_SUMMARY_CONFLICT');
    assert.ok(proposed.mismatchedFields.includes('dispatchAllowed'), JSON.stringify(proposed.mismatchedFields));
    assert.equal(proposed.recomputed.dispatchAllowed, false, '复算结论必须是 false');
    assert.equal(ctrl.getState().pendingPlanCard, null, '矛盾摘要不许留下待批卡');
  });

  await test('R11-I1G ② 深层夹带失败即拒：第 7 层对象/数组与文本字段类型都被拦，浅层仍报 FORBIDDEN', async () => {
    const dir = temp('r11-i1g-depth-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    const { ctrl } = makeController(dir, { evidenceRef });
    const deepObject = { leaf: true };
    for (let i = 0; i < 7; i += 1) deepObject.leaf = { leaf: deepObject.leaf };
    // 目标字段放在第 7 层容器里，超过 6 层遍历上限。
    const nested = { a: { b: { c: { d: { e: { f: { vendor: 'openai' } } } } } } };
    const deep = ctrl.proposePlan({ goal: '深层夹带', tasks: [{ taskId: 't1', title: nested }] });
    assert.equal(deep.ok, false, JSON.stringify(deep));
    assert.equal(deep.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(deep.reason, 'TASK_NESTING_LIMIT_EXCEEDED', JSON.stringify(deep));
    assert.ok(deep.path.startsWith('tasks[0].title'), deep.path);

    const deepArray = ctrl.proposePlan({
      goal: '深层数组夹带',
      tasks: [{ taskId: 't1', title: [[[[[[[{ vendor: 'openai' }]]]]]]] }],
    });
    assert.equal(deepArray.ok, false, JSON.stringify(deepArray));
    assert.equal(deepArray.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(deepArray.reason, 'TASK_NESTING_LIMIT_EXCEEDED', JSON.stringify(deepArray));

    const shallow = ctrl.proposePlan({ goal: '浅层夹带', tasks: [{ taskId: 't1', title: { vendor: 'openai' } }] });
    assert.equal(shallow.ok, false, JSON.stringify(shallow));
    assert.equal(shallow.code, 'FORBIDDEN_PAYLOAD_FIELD');
    assert.equal(shallow.field, 'vendor');

    for (const bad of [{ n: 1 }, ['x'], 7, true]) {
      const res = ctrl.proposePlan({ goal: '文本字段类型', tasks: [{ taskId: 't1', title: bad }] });
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.code, 'INVALID_TASKS', JSON.stringify(res));
      assert.equal(res.field, 'title');
    }
    assert.equal(ctrl.getState().pendingPlanCard, null);
  });

  await test('R11-I1G ③ 选中工具按 toolId 精确匹配：不存在的 toolId 不许用已装工具的模型回退', () => {
    const dir = temp('r11-i1g-toolid-');
    const opts = admissionOptions(dir);
    const fixture = {
      registryPath: opts.registryPath,
      registry: JSON.parse(fs.readFileSync(opts.registryPath, 'utf8')),
      installedAdapters: opts.installedAdapters,
      requiredAdapters: opts.requiredAdapters,
    };
    const catalogs = [
      { toolId: 'codex-cli', model: 'codex-mini', family: 'openai' },
      { toolId: 'role-test-adapter', model: 'kimi-k2', family: 'kimi' },
      { toolId: 'host-file-tool', model: 'claude-opus', family: 'claude' },
    ];
    const ok = hostEvidence.verifyAdapterEvidence({
      registry: fixture.registry,
      installedAdapters: fixture.installedAdapters,
      requiredAdapters: fixture.requiredAdapters,
      catalogs,
      modelSelection: {
        writers: [{ roleId: 'w1', toolId: 'codex-cli', family: 'openai' }],
        testers: [{ roleId: 'd1', toolId: 'role-test-adapter', family: 'kimi' }],
        reviewers: [{ roleId: 'f1', toolId: 'host-file-tool', family: 'claude' }],
      },
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));

    const fallback = hostEvidence.verifyAdapterEvidence({
      registry: fixture.registry,
      installedAdapters: fixture.installedAdapters,
      requiredAdapters: fixture.requiredAdapters,
      catalogs,
      modelSelection: {
        writers: [{ roleId: 'w1', toolId: 'absent-cli', model: 'codex-mini', family: 'openai' }],
        testers: [{ roleId: 'd1', toolId: 'role-test-adapter', family: 'kimi' }],
        reviewers: [{ roleId: 'f1', toolId: 'host-file-tool', family: 'claude' }],
      },
    });
    assert.equal(fallback.ok, false, JSON.stringify(fallback));
    assert.equal(fallback.code, 'ADAPTER_NOT_INSTALLED');
    assert.equal(fallback.reason, 'ADAPTER_TOOL_NOT_FOUND');
    assert.equal(fallback.toolId, 'absent-cli');
  });

  await test('R11-I1G ④ 反向矛盾也报冲突码：复算拒绝派发、派发证据明确允许 → CLASSIFICATION_CONFLICT 且不认领', async () => {
    const dir = temp('r11-i1g-reverse-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };
    // 复算会失败：任务写的是模块归属之外的路径。
    const { ctrl } = makeController(dir, { evidenceRef });
    const proposed = ctrl.proposePlan({
      goal: 'unowned 路径',
      tasks: [{ taskId: 't1', writes: ['vendor/elsewhere.js'] }],
    });
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.equal(proposed.card.classification.dispatchAllowed, false, '复算必须拒绝派发');
    const res = ctrl.approvePlan(
      { planId: proposed.card.planId, revision: 1, maxCalls: proposed.card.budget.maxCalls },
      { role: 'owner', id: 'owner' }
    );
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'CLASSIFICATION_CONFLICT', JSON.stringify(res));
    assert.equal(res.reason, 'DISPATCH_EVIDENCE_CONFLICT');
    assert.equal(res.trustedDispatchAllowed, false);
    assert.equal(res.dispatchAllowed, true);
    assert.ok(res.dispatchClassification, '冲突回执要带派发证据的分级摘要');
    assert.equal(ctrl.getState().approvedPlanCard, null, '冲突时不许写已批状态');
    assert.equal(ctrl.getState().planRun, null, '冲突时不许占运行槽');
  });

  // ── R11-I4F ③/⑤：自有 toolId:undefined 与严格批量的专项回归 ─────────────────
  await test('R11-I4F ③ 自有 toolId:undefined 按显式无效拒（ADAPTER_TOOL_INVALID），只有键不存在才允许按模型匹配', () => {
    const fix = adapterEvidenceFixture(temp('r11-i4f-toolid-'));
    const build = (party) => hostEvidence.verifyAdapterEvidence({
      registry: fix.registry,
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
      catalogs: [{ toolId: 'codex-cli', model: 'gpt-5', family: 'openai' }],
      modelSelection: { writers: [party] },
    });

    const absent = build({ roleId: 'w1', model: 'gpt-5', family: 'openai' });
    assert.equal(absent.ok, true, JSON.stringify(absent));

    const withUndefined = build({ roleId: 'w1', model: 'gpt-5', family: 'openai', toolId: undefined });
    assert.equal(Object.hasOwn({ toolId: undefined }, 'toolId'), true);
    assert.equal(withUndefined.ok, false, JSON.stringify(withUndefined));
    assert.equal(withUndefined.code, 'ADAPTER_NOT_INSTALLED');
    assert.equal(withUndefined.reason, 'ADAPTER_TOOL_INVALID');
    assert.equal(withUndefined.toolIdType, 'undefined');
  });

  await test('R11-I4F ⑤ 批量回显严格默认：正文回显不再顶用，两张单验可过的真凭证放进批量必须过', () => {
    const approval = frozenSelection();
    const calls = [
      { call: echoCall({ callId: 'call-b1' }), response: echoResponse({ model: 'gpt-5' }) },
      { call: echoCall({ callId: 'call-b2' }), response: echoResponse({ model: 'gpt-5' }) },
    ];
    const transports = calls.map((item) => {
      const made = hostEvidence.createHostEchoTransport({
        callId: item.call.callId,
        sessionId: item.call.sessionId,
        stageId: item.call.stageId,
        treeHash: item.call.treeHash,
        model: 'gpt-5',
      });
      assert.equal(made.ok, true, JSON.stringify(made));
      return made.transport;
    });

    // 严格默认：只给正文自称的回显，批量必须整体拒。
    const loose = hostEvidence.verifyActualEchoBatch({
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls,
    });
    assert.equal(loose.ok, false, JSON.stringify(loose));
    assert.equal(loose.reason, 'ECHO_TRANSPORT_MISSING');

    // 每项各带自己的宿主凭证 → 必须过，且逐项指纹不同（不是拿第一张糊弄全批）。
    const strict = hostEvidence.verifyActualEchoBatch({
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls: calls.map((item, index) => ({ ...item, transport: transports[index] })),
    });
    assert.equal(strict.ok, true, JSON.stringify(strict));
    assert.equal(strict.verified.length, 2);
    for (const item of strict.verified) {
      assert.match(item.echoFingerprint, /^[0-9a-f]{64}$/);
    }
    assert.notEqual(strict.verified[0].echoFingerprint, strict.verified[1].echoFingerprint, '两张凭证不能算出同一个指纹');

    // 把两把凭证对调（第二项借第一项的凭证）必须被逐项校验挡住。
    const swapped = hostEvidence.verifyActualEchoBatch({
      approval,
      registryEntries: REGISTRY_ENTRIES,
      calls: [
        { ...calls[0], transport: transports[0] },
        { ...calls[1], transport: transports[0] },
      ],
    });
    assert.equal(swapped.ok, false, JSON.stringify(swapped));
    assert.equal(swapped.reason, 'TRANSPORT_CALL_MISMATCH');

    // 旧兼容分支必须显式写出来，不能靠默认值。
    const legacy = hostEvidence.verifyActualEchoBatch({
      approval,
      registryEntries: REGISTRY_ENTRIES,
      requireHostTransport: false,
      calls,
    });
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
  });

  await test('R11-I1 变异：接受渲染端 tier / 请求模型补回显 / compact 读原型 / 只比第一位写手 全部被捕获', async () => {
    const dir = temp('r11-i1-mut-');
    const evidenceRef = { value: makeEvidenceFixture(dir) };

    // M1：渲染端 tier 进白名单并被采用。
    const mutTier = loadMutant('role-run.js', [
      ["Object.freeze(['goal', 'tasks'])", "Object.freeze(['goal', 'tasks', 'tier'])"],
      ["tier: classification ? classification.tier : 'role_split',", "tier: classification ? classification.tier : (payload.tier || 'role_split'), // 变异点"],
    ], 'tier');
    const tierRig = makeController(dir, { evidenceRef, withDispatchEvidence: false });
    const tierCtrl = mutTier.createRoleSplitController({
      spaceId: 'm1', getBinding: () => ({ spaceId: 'm1', folderId: 'fld-m1', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => admissionOptions(dir),
      dataDir: path.join(dir, 'data-m1'),
    });
    const mutTierRes = tierCtrl.proposePlan({ goal: 'm1', tasks: [{ taskId: 't1', writes: ['src/a/f.js'] }], tier: 'fast' });
    assert.equal(mutTierRes.ok, true, '变异体应当接受渲染端 tier');
    assert.equal(mutTierRes.card.tier, 'fast');
    assert.equal(tierRig.ctrl.proposePlan({ goal: 'm1', tasks: [{ taskId: 't1', writes: ['src/a/f.js'] }], tier: 'fast' }).ok, false, '真实实现必须拒绝');

    // M2：响应没有 echo 时拿 actualModel 补成回显。
    const mutEcho = loadMutant('role-host-evidence.js', [
      ["  const echo = transportCheck.echo || claimedEcho;",
        "  const echo = transportCheck.echo || claimedEcho || { source: ECHO_SOURCE_ADAPTER, model: response && response.actualModel }; // 变异点"],
    ], 'echo');
    const backfillApproval = frozenSelection();
    const mutEchoRes = mutEcho.verifyActualEcho({
      requireHostTransport: false,
      approval: backfillApproval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: { actualModel: 'gpt-5' },
    });
    assert.equal(mutEchoRes.ok, true, '变异体应当把请求模型当回显');
    assert.equal(hostEvidence.verifyActualEcho({
      requireHostTransport: false, // R11-I4F ⑤：这些用例专门验旧「正文回显」分支，显式写兼容
      approval: backfillApproval,
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall(),
      response: { actualModel: 'gpt-5' },
    }).ok, false, '真实实现必须拒绝请求回填');

    // M3：compact 读原型。
    const mutCompact = loadMutant('role-run.js', [
      ["policyVersion: own('policyVersion') && typeof source.policyVersion === 'string' && source.policyVersion\n          ? source.policyVersion\n          : null,",
        "policyVersion: source.policyVersion, // 变异点：读原型"],
    ], 'compact');
    const protoFactory = (req) => Object.assign(Object.create({ policyVersion: 'proto-policy', tier: 'proto-tier' }), {
      spaceId: req.spaceId,
      planId: req.planId,
      revision: req.revision,
      bindingEpoch: req.bindingEpoch,
      modeRevision: req.modeRevision,
      dispatchAllowed: true,
      needsCompletion: false,
    });
    const mutRig = mutCompact.createRoleSplitController({
      spaceId: 'm3', getBinding: () => ({ spaceId: 'm3', folderId: 'fld-m3', bindingEpoch: 1, realPath: dir }),
      isAutonomyV2Enabled: () => true,
      getMemberMode: () => ({ mode: 'auto', modeRevision: 0 }),
      getAdmissionConfig: () => admissionOptions(dir),
      dataDir: path.join(dir, 'data-m3'),
      getTrustedProposal: () => ({
        evidence: evidenceRef.value,
        vendorSelection: { selection: RAW_SELECTION, registryEntries: REGISTRY_ENTRIES },
        adapterEvidence: adapterEvidenceFixture(dir),
      }),
      getDispatchEvidence: protoFactory,
    });
    const mutPlan2 = mutRig.proposePlan({ goal: 'm3', tasks: [{ taskId: 't1', writes: ['src/a/f.js'] }] });
    const mutApproved = mutRig.approvePlan({ planId: mutPlan2.card.planId, revision: 1, maxCalls: mutPlan2.card.budget.maxCalls }, { role: 'owner', id: 'owner' });
    assert.equal(mutApproved.ok, true, JSON.stringify(mutApproved));
    assert.equal(mutApproved.card.dispatchEvidence.policyVersion, 'proto-policy', '变异体应读到原型字段');

    // 同一输入的薄实现：原型字段不认，回执里 policyVersion 为 null。
    const realRig = makeController(dir, { spaceId: 'm3b', evidenceRef, dispatchEvidenceFactory: protoFactory });
    const realPlan = realRig.ctrl.proposePlan({ goal: 'm3b', tasks: [{ taskId: 't1', writes: ['src/a/f.js'] }] });
    const realApproved = realRig.ctrl.approvePlan({ planId: realPlan.card.planId, revision: 1, maxCalls: realPlan.card.budget.maxCalls }, realRig.owner);
    assert.equal(realApproved.ok, true, JSON.stringify(realApproved));
    assert.equal(realApproved.card.dispatchEvidence.policyVersion, null, '真实实现只认自有属性');

    // M4：只比较第一位写手。
    const mutParty = loadMutant('role-host-evidence.js', [
      ['const party = pool.find((entry) => entry.roleId === bound.roleId) || null;',
        'const party = pool[0] || null; // 变异点：只比第一位'],
    ], 'party');
    const deviated = {
      requireHostTransport: false,
      approval: frozenSelection(),
      registryEntries: REGISTRY_ENTRIES,
      call: echoCall({ callId: 'call-w2', roleId: 'w2', requestedModel: 'deepseek-chat' }),
      response: echoResponse({ model: 'gpt-5' }),
    };
    assert.equal(mutParty.verifyActualEcho(deviated).ok, true, '变异体只比第一位写手，应放过冒名');
    assert.equal(hostEvidence.verifyActualEcho(deviated).ok, false, '真实实现必须发现 w2 被换厂');
  });


  await test('R11-I4 toolId 显式无效值：空串/纯空白/数字/null 一律 ADAPTER_NOT_INSTALLED，只有字段真的不存在才按模型匹配', async () => {
    const dir = temp('r11i4-toolid-');
    const fix = makeAdmissionFixture(dir);
    const catalogs = [
      { toolId: 'codex-cli', model: 'codex-cli', family: 'openai' },
      { toolId: 'role-test-adapter', model: 'kimi-k2', family: 'kimi' },
    ];
    const base = {
      registry: JSON.parse(fs.readFileSync(fix.registryPath, 'utf8')),
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
      catalogs,
    };
    // 控制组：字段真的不存在 → 按模型匹配到 codex-cli，正常通过。
    const control = hostEvidence.verifyAdapterEvidence({
      ...base,
      modelSelection: { writers: [{ roleId: 'w1', model: 'codex-cli', family: 'openai' }] },
    });
    assert.equal(control.ok, true, JSON.stringify(control));
    assert.deepEqual(control.selected.map((item) => [item.roleId, item.toolId]), [['w1', 'codex-cli']]);

    const invalidValues = [
      ['空串', ''],
      ['纯空白', '   '],
      ['数字', 42],
      ['null', null],
    ];
    for (const [label, value] of invalidValues) {
      const res = hostEvidence.verifyAdapterEvidence({
        ...base,
        modelSelection: { writers: [{ roleId: 'w1', toolId: value, model: 'codex-cli', family: 'openai' }] },
      });
      assert.equal(res.ok, false, `${label} 必须拒`);
      assert.equal(res.code, 'ADAPTER_NOT_INSTALLED', `${label} 应报 ADAPTER_NOT_INSTALLED（实际 ${res.code}）`);
      assert.equal(res.reason, 'ADAPTER_TOOL_INVALID', `${label} 应带 ADAPTER_TOOL_INVALID（实际 ${res.reason}）`);
    }
    // 反向：写了合法 toolId 但目录里没有 → 仍然不许按模型回退（I1G ③ 保持）。
    const absent = hostEvidence.verifyAdapterEvidence({
      ...base,
      modelSelection: { writers: [{ roleId: 'w1', toolId: 'absent-cli', model: 'codex-cli', family: 'openai' }] },
    });
    assert.equal(absent.ok, false);
    assert.equal(absent.code, 'ADAPTER_NOT_INSTALLED');
    assert.equal(absent.reason, 'ADAPTER_TOOL_NOT_FOUND');
  });

  await test('R11-I4 选角与实装成对绑定：任一侧缺失即 SELECTION_ADAPTER_UNBOUND，家族不符即 SELECTION_ADAPTER_MISMATCH', async () => {
    const dir = temp('r11i4-bind-');
    const fix = makeAdmissionFixture(dir);
    const catalogs = [
      { toolId: 'codex-cli', model: 'codex-cli', family: 'openai' },
      { toolId: 'role-test-adapter', model: 'kimi-k2', family: 'kimi' },
    ];
    const adapterEvidence = hostEvidence.verifyAdapterEvidence({
      registry: JSON.parse(fs.readFileSync(fix.registryPath, 'utf8')),
      installedAdapters: fix.installedAdapters,
      requiredAdapters: fix.requiredAdapters,
      catalogs,
      modelSelection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', model: 'codex-cli', family: 'openai' }] },
    });
    assert.equal(adapterEvidence.ok, true, JSON.stringify(adapterEvidence));

    // 选角写的是 OpenAI 写手、实装只核了别的工具（这里用没出现在明细里的 roleId 模拟）→ 拒。
    const unbound = hostEvidence.bindSelectionToAdapterEvidence({
      selection: { writers: [{ roleId: 'w2', vendor: 'deepseek-chat' }] },
      adapterEvidence,
    });
    assert.equal(unbound.ok, false, JSON.stringify(unbound));
    assert.equal(unbound.code, 'SELECTION_ADAPTER_UNBOUND');
    assert.equal(unbound.reason, 'SELECTION_ADAPTER_UNBOUND');
    assert.ok(unbound.missing.some((item) => item.roleId === 'w2'), JSON.stringify(unbound.missing));

    // 两侧同一批工具 → 绑定成功，指纹稳定。
    const bound = hostEvidence.bindSelectionToAdapterEvidence({
      selection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', family: 'openai' }] },
      adapterEvidence,
    });
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.match(bound.bindingFingerprint, /^[0-9a-f]{64}$/);
    const again = hostEvidence.bindSelectionToAdapterEvidence({
      selection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', family: 'openai' }] },
      adapterEvidence,
    });
    assert.equal(again.bindingFingerprint, bound.bindingFingerprint, '同一对证据的绑定指纹必须稳定');

    // 家族自称与实装证据不符 → SELECTION_ADAPTER_MISMATCH / SELECTION_FAMILY_MISMATCH。
    const familyMismatch = hostEvidence.bindSelectionToAdapterEvidence({
      selection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', family: 'deepseek' }] },
      adapterEvidence,
    });
    assert.equal(familyMismatch.ok, false);
    assert.equal(familyMismatch.code, 'SELECTION_ADAPTER_MISMATCH');
    assert.equal(familyMismatch.reason, 'SELECTION_FAMILY_MISMATCH');

    // 缺已实装清单 → 无法绑定，绝不默认放行。
    const noInventory = hostEvidence.bindSelectionToAdapterEvidence({
      selection: { writers: [{ roleId: 'w1', toolId: 'codex-cli', family: 'openai' }] },
      adapterEvidence: { fingerprint: 'x' },
    });
    assert.equal(noInventory.ok, false);
    assert.equal(noInventory.reason, 'ADAPTER_EVIDENCE_INCOMPLETE');
  });

  // ── R11-I5A4（P2-1）：echoBackfill 选人层三角色全检 + 目录真实模型名保留 ────────
  await test('R11-I5A4 P2-1 选人层排除 echoBackfill（含内置 Qoder）并保留目录真实模型名 Qwen4-Max', async () => {
    const channelCap = admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL;
    const mkInstalled = (items) => {
      const out = {};
      for (const item of items) {
        out[item.toolId] = {
          installed: true,
          toolId: item.toolId,
          toolVersion: '1.0.0',
          capabilities: item.installedCaps || [admission.ADAPTER_CAPABILITIES.CLI_FREEZE_RECOMPUTE],
          ...(item.meta || {}),
        };
      }
      return out;
    };

    // 1) 内置 sandbox-writer:qoder 即使具备 projectWrite 与合法 alibaba 家族，也必须在选人层被排除（ECHO_BACKFILL_ONLY）
    const qoderOnly = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: mkInstalled([
        { toolId: 'sandbox-writer:qoder' },
        { toolId: 'cli-reviewer:kiro' },
        { toolId: 'cli-reviewer:codebuddy' },
        { toolId: 'role-test-adapter', installedCaps: [channelCap], meta: { model: 'kimi-k2', family: 'kimi' } },
      ]),
      catalogs: [
        { toolId: 'sandbox-writer:qoder', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite'] },
        { toolId: 'cli-reviewer:kiro', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
        { toolId: 'cli-reviewer:codebuddy', model: 'hy4std', family: 'tencent', capabilities: ['review'] },
      ],
      requiredAdapters: [],
    });
    assert.equal(qoderOnly.ok, false, JSON.stringify(qoderOnly));
    assert.equal(qoderOnly.code, 'SELECTION_ROLE_CAPABILITY_MISSING');
    assert.equal(qoderOnly.reason, 'WRITER_TOOL_NOT_WRITABLE');
    assert.ok(qoderOnly.refusedVendors.some((v) => v.toolId === 'sandbox-writer:qoder' && v.reason === 'ECHO_BACKFILL_ONLY'));

    // 2) 复核位与测试位同样检查 echoBackfill:true
    const backfillReviewer = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: mkInstalled([
        { toolId: 'sandbox-writer:real-writer' },
        { toolId: 'cli-reviewer:backfill-rev' },
        { toolId: 'role-test-adapter', installedCaps: [channelCap], meta: { model: 'kimi-k2', family: 'kimi' } },
      ]),
      catalogs: [
        { toolId: 'sandbox-writer:real-writer', model: 'Qwen4-Max', family: 'alibaba', capabilities: ['projectWrite'] },
        { toolId: 'cli-reviewer:backfill-rev', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'], echoBackfill: true },
      ],
      requiredAdapters: [],
    });
    assert.equal(backfillReviewer.ok, false, JSON.stringify(backfillReviewer));
    assert.equal(backfillReviewer.reason, 'REVIEW_TOOL_NOT_AVAILABLE');
    assert.ok(backfillReviewer.refusedVendors.some((v) => v.toolId === 'cli-reviewer:backfill-rev' && v.reason === 'ECHO_BACKFILL_ONLY'));

    const backfillTester = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: mkInstalled([
        { toolId: 'sandbox-writer:real-writer' },
        { toolId: 'cli-reviewer:kiro' },
        { toolId: 'role-test-backfill', installedCaps: [channelCap], meta: { model: 'kimi-k2', family: 'kimi', echoBackfill: true } },
      ]),
      catalogs: [
        { toolId: 'sandbox-writer:real-writer', model: 'Qwen4-Max', family: 'alibaba', capabilities: ['projectWrite'] },
        { toolId: 'cli-reviewer:kiro', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
      ],
      requiredAdapters: [],
    });
    assert.equal(backfillTester.ok, false, JSON.stringify(backfillTester));
    assert.equal(backfillTester.reason, 'TESTER_CHANNEL_MISSING');
    assert.ok(backfillTester.refusedChannels.some((c) => c.toolId === 'role-test-backfill' && c.reason === 'ECHO_BACKFILL_ONLY'));

    // 3) 批准卡选角保留真实目录模型名 Qwen4-Max，回显该模型可正常通过 verifyActualEcho
    const picked = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: mkInstalled([
        { toolId: 'sandbox-writer:real-writer' },
        { toolId: 'cli-reviewer:kiro' },
        { toolId: 'role-test-adapter', installedCaps: [channelCap], meta: { model: 'kimi-k2', family: 'kimi' } },
      ]),
      catalogs: [
        { toolId: 'sandbox-writer:real-writer', model: 'Qwen4-Max', family: 'alibaba', capabilities: ['projectWrite'] },
        { toolId: 'cli-reviewer:kiro', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
      ],
      requiredAdapters: [],
    });
    assert.equal(picked.ok, true, JSON.stringify(picked));
    const verifiedSel = hostEvidence.verifyVendorSelection(picked.vendorSelection);
    assert.equal(verifiedSel.ok, true, JSON.stringify(verifiedSel));
    assert.equal(verifiedSel.selection.writers[0].model, 'Qwen4-Max', '冻结选角必须保留真实模型名 Qwen4-Max');
    const madeTransport = hostEvidence.createHostEchoTransport({
      callId: 'call-qwen4',
      sessionId: 'sess-qwen4',
      stageId: 'wave-0:0',
      treeHash: 'a'.repeat(64),
      model: 'Qwen4-Max',
      toolId: 'sandbox-writer:real-writer',
      family: 'alibaba',
    });
    assert.equal(madeTransport.ok, true);
    const echoOk = hostEvidence.verifyActualEcho({
      approval: verifiedSel.selection,
      registryEntries: picked.vendorSelection.registryEntries,
      call: {
        callId: 'call-qwen4',
        sessionId: 'sess-qwen4',
        stageId: 'wave-0:0',
        treeHash: 'a'.repeat(64),
        role: 'writer',
        roleId: verifiedSel.selection.writers[0].roleId,
        toolId: 'sandbox-writer:real-writer',
      },
      response: {},
      transport: madeTransport.transport,
    });
    assert.equal(echoOk.ok, true, `回显目录模型 Qwen4-Max 必须过验：${JSON.stringify(echoOk)}`);
  });

  // ── R11-I5A4（P2-5）：测试通道无模型不得用 toolId 绕过，且读取运行时适配器模型元数据 ──
  await test('R11-I5A4 P2-5 测试通道缺模型拒入池，运行时适配器声明的 space-bunny/auto 拒、kimi-k2 过', async () => {
    const workers = require('../workers');
    const channelCap = admission.ADAPTER_CAPABILITIES.TESTER_TEXT_CHANNEL;
    const baseCatalogs = [
      { toolId: 'sandbox-writer:real-writer', model: 'qwen3-coder', family: 'alibaba', capabilities: ['projectWrite'] },
      { toolId: 'cli-reviewer:kiro', model: 'claude-sonnet-4.5', family: 'anthropic', capabilities: ['review'] },
    ];
    const baseInstalled = {
      'sandbox-writer:real-writer': { installed: true, toolId: 'sandbox-writer:real-writer', toolVersion: '1.0.0', capabilities: ['cli_freeze_recompute'] },
      'cli-reviewer:kiro': { installed: true, toolId: 'cli-reviewer:kiro', toolVersion: '1.0.0', capabilities: ['cli_freeze_recompute'] },
    };

    // 1) 无 model 且未注册运行时适配器 → 不得回退 toolId 绕过 vendorKnown:false，必须拒入池
    const noModel = hostEvidence.buildRoleVendorEvidence({
      installedAdapters: {
        ...baseInstalled,
        'role-test-unmodeled': { installed: true, toolId: 'role-test-unmodeled', toolVersion: '1.0.0', capabilities: [channelCap] },
      },
      catalogs: baseCatalogs,
      requiredAdapters: [],
    });
    assert.equal(noModel.ok, false, JSON.stringify(noModel));
    assert.equal(noModel.reason, 'TESTER_CHANNEL_MISSING');
    assert.ok(noModel.refusedChannels.some((c) => c.toolId === 'role-test-unmodeled' && c.reason === 'TESTER_MODEL_MISSING'));

    // 2) 运行时适配器声明 model:'space-bunny'（vendorKnown:false）→ 必须拒入池
    const regBad = workers.registerRoleSplitAdapter({
      toolId: 'role-test-runtime-bad',
      kind: 'tester',
      model: 'space-bunny',
      family: 'tencent',
      capabilities: [channelCap],
      invoke: async () => ({ ok: true }),
    });
    assert.equal(regBad.ok, true);
    try {
      const badRuntime = hostEvidence.buildRoleVendorEvidence({
        installedAdapters: {
          ...baseInstalled,
          'role-test-runtime-bad': { installed: true, toolId: 'role-test-runtime-bad', toolVersion: '1.0.0', capabilities: [channelCap] },
        },
        catalogs: baseCatalogs,
        requiredAdapters: [],
      });
      assert.equal(badRuntime.ok, false, JSON.stringify(badRuntime));
      assert.equal(badRuntime.reason, 'TESTER_CHANNEL_MISSING');
      assert.ok(badRuntime.refusedChannels.some((c) => c.toolId === 'role-test-runtime-bad' && c.reason === 'VENDOR_UNVERIFIED'));
    } finally {
      workers.unregisterRoleSplitAdapter('role-test-runtime-bad');
    }

    // 3) 运行时适配器声明已核实模型 kimi-k2 → 即使 installedAdapters 没重复写 model，也能从运行时适配器解析并通过
    const regGood = workers.registerRoleSplitAdapter({
      toolId: 'role-test-runtime-good',
      kind: 'tester',
      model: 'kimi-k2',
      family: 'kimi',
      capabilities: [channelCap],
      invoke: async () => ({ ok: true }),
    });
    assert.equal(regGood.ok, true);
    try {
      const goodRuntime = hostEvidence.buildRoleVendorEvidence({
        installedAdapters: {
          ...baseInstalled,
          'role-test-runtime-good': { installed: true, toolId: 'role-test-runtime-good', toolVersion: '1.0.0', capabilities: [channelCap] },
        },
        catalogs: baseCatalogs,
        requiredAdapters: [],
      });
      assert.equal(goodRuntime.ok, true, JSON.stringify(goodRuntime));
      assert.equal(goodRuntime.vendorSelection.selection.testers[0].toolId, 'role-test-runtime-good');
      assert.equal(goodRuntime.vendorSelection.selection.testers[0].model, 'kimi-k2');
    } finally {
      workers.unregisterRoleSplitAdapter('role-test-runtime-good');
    }
  });

  // ── R11-I5A5 缺口 ①：运行时注册适配器声明 echoBackfill:true 必须保留并在选人层被排除 ──
  await test('R11-I5A5 缺口①：运行时写手/测试适配器声明 echoBackfill:true 保留标记并在选人层被排除', () => {
    const workers = require('../workers');
    const channelCap = 'tester_text_channel';
    const regWriterBackfill = workers.registerRoleSplitAdapter({
      toolId: 'sandbox-writer:i5a5-backfill-w',
      kind: 'writer',
      model: 'Qwen4-Max',
      family: 'alibaba',
      capabilities: ['projectWrite'],
      echoBackfill: true,
      invoke: async () => ({ ok: true }),
    });
    const regTesterBackfill = workers.registerRoleSplitAdapter({
      toolId: 'role-test-i5a5-backfill-t',
      kind: 'tester',
      model: 'kimi-k2',
      family: 'kimi',
      capabilities: [channelCap],
      echoBackfill: true,
      invoke: async () => ({ ok: true }),
    });
    const regWriterClean = workers.registerRoleSplitAdapter({
      toolId: 'sandbox-writer:i5a5-clean-w',
      kind: 'writer',
      model: 'Qwen4-Max',
      family: 'alibaba',
      capabilities: ['projectWrite'],
      invoke: async () => ({ ok: true }),
    });
    assert.equal(regWriterBackfill.ok, true);
    assert.equal(regTesterBackfill.ok, true);
    assert.equal(regWriterClean.ok, true);
    try {
      // 1) workers 注册表归一化必须保留 echoBackfill（true 与 false）
      const gotWriterBackfill = workers.getRoleSplitAdapter('sandbox-writer:i5a5-backfill-w');
      const gotTesterBackfill = workers.getRoleSplitAdapter('role-test-i5a5-backfill-t');
      const gotWriterClean = workers.getRoleSplitAdapter('sandbox-writer:i5a5-clean-w');
      assert.equal(gotWriterBackfill && gotWriterBackfill.echoBackfill, true, '运行时写手 echoBackfill:true 必须保留');
      assert.equal(gotTesterBackfill && gotTesterBackfill.echoBackfill, true, '运行时测试员 echoBackfill:true 必须保留');
      assert.equal(gotWriterClean && gotWriterClean.echoBackfill, false, '未声明 echoBackfill 的运行时写手应为 false');

      const listed = workers.listRoleSplitAdapters();
      assert.equal(listed.find((a) => a.toolId === 'sandbox-writer:i5a5-backfill-w')?.echoBackfill, true);
      assert.equal(listed.find((a) => a.toolId === 'role-test-i5a5-backfill-t')?.echoBackfill, true);

      // 2) 只有 echoBackfill:true 的运行时写手时，选人层拒绝出卡
      const onlyBackfillWriter = hostEvidence.buildRoleVendorEvidence({
        installedAdapters: {
          'sandbox-writer:i5a5-backfill-w': { installed: true, toolId: 'sandbox-writer:i5a5-backfill-w', toolVersion: '1.0.0', capabilities: ['projectWrite'] },
          'cli-reviewer:deepseek': { installed: true, toolId: 'cli-reviewer:deepseek', toolVersion: '1.0.0', capabilities: ['review'] },
          'role-test-good': { installed: true, toolId: 'role-test-good', toolVersion: '1.0.0', model: 'kimi-k2', family: 'kimi', capabilities: [channelCap] },
        },
        catalogs: [
          { toolId: 'sandbox-writer:i5a5-backfill-w', kind: 'writer', model: 'Qwen4-Max', family: 'alibaba', capabilities: ['projectWrite'], echoBackfill: gotWriterBackfill.echoBackfill },
          { toolId: 'cli-reviewer:deepseek', kind: 'cli_reviewer', model: 'deepseek-v3', family: 'deepseek', capabilities: ['review'] },
        ],
        requiredAdapters: [],
      });
      assert.equal(onlyBackfillWriter.ok, false, '只有 echoBackfill:true 运行时写手时必须拒出卡');
      assert.equal(onlyBackfillWriter.reason, 'WRITER_TOOL_NOT_WRITABLE');

      // 3) 只有 echoBackfill:true 的运行时测试员时，选人层拒绝出卡
      const onlyBackfillTester = hostEvidence.buildRoleVendorEvidence({
        installedAdapters: {
          'sandbox-writer:i5a5-clean-w': { installed: true, toolId: 'sandbox-writer:i5a5-clean-w', toolVersion: '1.0.0', capabilities: ['projectWrite'] },
          'cli-reviewer:deepseek': { installed: true, toolId: 'cli-reviewer:deepseek', toolVersion: '1.0.0', capabilities: ['review'] },
          'role-test-i5a5-backfill-t': { installed: true, toolId: 'role-test-i5a5-backfill-t', toolVersion: '1.0.0', capabilities: [channelCap] },
        },
        catalogs: [
          { toolId: 'sandbox-writer:i5a5-clean-w', kind: 'writer', model: 'Qwen4-Max', family: 'alibaba', capabilities: ['projectWrite'], echoBackfill: gotWriterClean.echoBackfill },
          { toolId: 'cli-reviewer:deepseek', kind: 'cli_reviewer', model: 'deepseek-v3', family: 'deepseek', capabilities: ['review'] },
        ],
        requiredAdapters: [],
      });
      assert.equal(onlyBackfillTester.ok, false, '只有 echoBackfill:true 运行时测试员时必须拒出卡');
      assert.equal(onlyBackfillTester.reason, 'TESTER_CHANNEL_MISSING');
    } finally {
      workers.unregisterRoleSplitAdapter('sandbox-writer:i5a5-backfill-w');
      workers.unregisterRoleSplitAdapter('role-test-i5a5-backfill-t');
      workers.unregisterRoleSplitAdapter('sandbox-writer:i5a5-clean-w');
    }
  });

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
    await runHostEvidenceTests(test);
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

module.exports = { runHostEvidenceTests };
