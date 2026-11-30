'use strict';

// R11-D：盲测（测试员只见接口）与厂商选择。
//
// 三条线各自独立可测：
// ① 接口包与请求：测试员拿到的只有契约、样例、验收 ID 与逻辑 specifier，
//    工具集为空、历史为空，包与请求都不许出现源码/差异/原始日志/项目路径/外链；
// ② 静态导入白名单 + 归属 + 冻结重验：测试只能导入测试框架、接口桩与已登记的
//    公开入口；冻结时解析目标变了、桩内容变了、契约重签了，旧测试一律失效；
// ③ 厂商选择按实际模型家族判定，外壳名、厂商名、自报家族都改不了结论。
//
// 末尾变异组断言「削弱实现后这些断言必须变红」，用来说明检查有鉴别力。
// 本行不发任何真实模型调用：接口包的装配、提交验收、落盘与重验都在本地完成。

require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tests = require('../project/role-tests');
const { buildScopeTable } = require('../project/role-scope');
const adapter = require('../workers/role-test-adapter');

const {
  ROLE_TESTS_VERSION,
  leaksIn,
  buildInterfacePack,
  createTestRequest,
  analyzeTestSource,
  createSubmission,
  checkTestDiscovery,
  attributeTestArtifact,
  invalidateTestsOnContractChange,
  reverifyAtFreeze,
  sanitizeDiagnostic,
  makeVendorRegistry,
  resolveVendor,
  selectRoleVendors,
} = tests;

const PROJECT_DIR = path.join(__dirname, '..', 'project');
const API_SOURCE = 'module.exports = { total: (xs) => xs.reduce((a, b) => a + b, 0), count: (xs) => xs.length };\n';
const STUB_PATH = 'test-support/abcd1234/order-store-1.js';
const TEST_PATH = 'test/order.test.js';
const TEST_SOURCE = [
  "'use strict';",
  "const assert = require('node:assert');",
  "const { total } = require('order-api');",
  "const { load } = require('order-store');",
  '',
  "test('total adds lines', () => {",
  '  assert.equal(total([1, 2]), 3);',
  "  assert.equal(typeof load, 'function');",
  '});',
  '',
].join('\n');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function put(root, rel, text) {
  const target = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function freshRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r11d-test-'));
  put(root, 'project/order-api.js', API_SOURCE);
  put(root, 'project/internal/secret.js', 'module.exports = { secret: true };\n');
  put(root, 'test/fixtures/order.json', '{"lines":[]}\n');
  return root;
}

function resolutionFor(root, overrides = {}) {
  return {
    stubs: [{ specifier: 'order-store', path: STUB_PATH, exports: ['load', 'save'] }],
    publicEntries: [{
      specifier: 'order-api',
      path: 'project/order-api.js',
      exports: ['total', 'count'],
      digest: sha256(fs.readFileSync(path.join(root, 'project/order-api.js'))),
    }],
    fixtures: [{ path: 'test/fixtures/order.json' }],
    aliases: { 'order-store': STUB_PATH, 'order-api': 'project/order-api.js' },
    ...overrides,
  };
}

function packInput(root, overrides = {}) {
  return {
    acceptanceIds: ['A-1'],
    contracts: [{ id: 'C1', fromModule: 'order-api', toModule: 'order-store', signature: { total: ['number[]', 'number'] } }],
    examples: [{ acceptanceId: 'A-1', input: [1, 2], output: 3 }],
    framework: { name: 'node:test', runner: 'node --test', packages: ['node:test', 'node:assert'] },
    allowedTestPaths: [TEST_PATH],
    resolution: resolutionFor(root),
    ...overrides,
  };
}

function buildPack(root, overrides = {}) {
  const built = buildInterfacePack(packInput(root, overrides));
  assert.equal(built.ok, true, built.code || '接口包应该构建成功');
  return built.pack;
}

function buildSubmission({ root, pack, resolution, source = TEST_SOURCE, cases, discovery } = {}) {
  const prepared = {
    pack,
    resolution,
    files: [{
      path: TEST_PATH,
      source,
      acceptanceId: 'A-1',
      cases: cases || [{ id: 'c1', name: 'total adds lines', acceptanceId: 'A-1', contractIds: ['C1'] }],
    }],
    discovery: discovery === undefined ? { frozen: true, discovered: [TEST_PATH] } : discovery,
  };
  return createSubmission(prepared);
}

function acceptanceIdsOf(result) {
  return (result.rejections || []).map((item) => item.code);
}

function runRoleTestsSuite(test) {
  console.log('— R11-D 盲测、静态导入白名单与厂商选择 —');

  // ------------------------------------------------------------ 接口包与请求

  test('接口包只带契约/样例/验收 ID，请求工具集为空、历史为空、不含真实路径', () => {
    const root = freshRoot();
    const resolution = resolutionFor(root);
    const pack = buildPack(root);
    assert.equal(pack.version, ROLE_TESTS_VERSION);
    assert.deepEqual(pack.acceptanceIds, ['A-1']);
    assert.deepEqual(pack.allowedTestPaths, [TEST_PATH]);
    assert.equal(pack.contracts.length, 1);
    assert.equal(pack.contracts[0].fromModule, 'order-api');
    assert.equal(typeof pack.contracts[0].digest, 'string');

    const serialized = JSON.stringify(pack);
    assert.equal(serialized.includes('project/'), false, '接口包不应该出现项目目录');
    assert.equal(serialized.includes('module.exports'), false, '接口包不应该带实现源码');

    const created = createTestRequest({
      pack,
      resolution,
      session: { roleId: 'tester-1', vendor: 'vendor-b', privateSessionId: 'tester-session-1' },
      tools: [],
      history: [],
    });
    assert.equal(created.ok, true);
    assert.deepEqual(created.request.tools, []);
    assert.deepEqual(created.request.history, []);
    assert.equal(created.wire.includes('project/'), false);
    assert.equal(created.wire.includes('/Users/'), false);
    assert.equal(leaksIn(created.wire).length, 0);
  });

  test('带工具、带历史、缺私有会话的请求一律拒收', () => {
    const root = freshRoot();
    const resolution = resolutionFor(root);
    const pack = buildPack(root);
    const session = { roleId: 'tester-1', vendor: 'vendor-b', privateSessionId: 'tester-session-1' };

    assert.equal(createTestRequest({ pack, resolution, session, tools: ['write'], history: [] }).code, 'TOOLS_NOT_EMPTY');
    assert.equal(createTestRequest({ pack, resolution, session, tools: [], history: [{ role: 'assistant', content: '实现好了' }] }).code, 'HISTORY_PRESENT');
    assert.equal(createTestRequest({ pack, resolution, session: { roleId: 'tester-1' }, tools: [], history: [] }).code, 'MISSING_SESSION');
  });

  test('包字段禁止泄漏：源码/差异/日志/项目目录/外链都进不来', () => {
    const root = freshRoot();
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { source: API_SOURCE } })).code, 'PACK_FIELD_FORBIDDEN');
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { diff: '@@ -1 +1 @@' } })).code, 'PACK_FIELD_FORBIDDEN');
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { log: 'stdout: ...' } })).code, 'PACK_FIELD_FORBIDDEN');
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { projectRoot: '/Users/a1/Desktop/my-agent' } })).code, 'PACK_FIELD_FORBIDDEN');
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { note: '/Users/a1/Desktop/my-agent/project/x.js' } })).code, 'PACK_LEAK');
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { docs: 'https://example.com/spec' } })).code, 'PACK_LEAK');
    // 允许的元数据照常放行。
    assert.equal(buildInterfacePack(packInput(root, { extraPack: { ticket: 'R11-D' } })).ok, true);
  });

  test('解析表与接口包不一致时拒发请求', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const drifted = {
      ...resolution,
      stubs: [
        ...resolution.stubs,
        { specifier: 'order-extra', path: 'test-support/abcd1234/order-extra.js', exports: ['peek'] },
      ],
    };
    assert.equal(createTestRequest({
      pack,
      resolution: drifted,
      session: { roleId: 'tester-1', vendor: 'vendor-b', privateSessionId: 's-1' },
      tools: [],
      history: [],
    }).code, 'RESOLUTION_MISMATCH');
  });

  // ------------------------------------------------------------ 静态导入白名单

  test('测试框架 + 接口桩 + 公开入口放行，并给出解析目标', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const analyzed = analyzeTestSource({
      source: TEST_SOURCE,
      path: TEST_PATH,
      resolution: resolutionFor(root),
      pack,
    });
    assert.equal(analyzed.ok, true, JSON.stringify(analyzed.rejections));
    const byKind = new Map(analyzed.imports.map((item) => [item.specifier, item]));
    assert.equal(byKind.get('node:assert').verdict, 'framework');
    assert.equal(byKind.get('order-api').verdict, 'public');
    assert.equal(byKind.get('order-api').target, 'project/order-api.js');
    assert.equal(byKind.get('order-store').verdict, 'stub');
    assert.equal(byKind.get('order-store').target, STUB_PATH);
  });

  test('实现内部路径、未登记包、越界相对路径、绝对路径全部拒收', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const check = (line) => analyzeTestSource({
      source: `const assert = require('node:assert');\n${line}\n`,
      path: TEST_PATH,
      resolution,
      pack,
    });
    assert.deepEqual(acceptanceIdsOf(check("const x = require('../project/internal/secret.js');")), ['INTERNAL_PATH']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('./project/internal/secret.js');")), ['UNLISTED_IMPORT']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('lodash');")), ['UNLISTED_PACKAGE']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('../../outside.js');")), ['PATH_ESCAPE']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('/etc/passwd');")), ['ABSOLUTE_PATH']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('node:fs');")), ['FORBIDDEN_RUNTIME_MODULE']);
    assert.deepEqual(acceptanceIdsOf(check("const x = require('node:child_process');")), ['FORBIDDEN_RUNTIME_MODULE']);
  });

  test('动态装载与不确定导入拒收：require(变量)、eval、模块内部路径', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const dynamic = analyzeTestSource({
      source: "const assert = require('node:assert');\nconst name = './project/internal/secret.js';\nconst x = require(name);\n",
      path: TEST_PATH,
      resolution,
      pack,
    });
    assert.equal(dynamic.ok, false);
    assert.ok(acceptanceIdsOf(dynamic).includes('NON_STATIC_IMPORT'));

    const evaluated = analyzeTestSource({
      source: "const assert = require('node:assert');\nconst x = eval('1 + 1');\n",
      path: TEST_PATH,
      resolution,
      pack,
    });
    assert.ok(acceptanceIdsOf(evaluated).includes('NON_STATIC_IMPORT'));

    const created = analyzeTestSource({
      source: "const assert = require('node:assert');\nconst req = require('node:module').createRequire(__filename);\n",
      path: TEST_PATH,
      resolution,
      pack,
    });
    assert.ok(acceptanceIdsOf(created).includes('FORBIDDEN_RUNTIME_MODULE'));
  });

  test('深层别名指向实现内部、未登记导出都拒收', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const deep = resolutionFor(root, { aliases: { 'order-api/internal': 'project/internal/secret.js' } });
    const deepAnalyzed = analyzeTestSource({
      source: "const assert = require('node:assert');\nconst x = require('order-api/internal');\n",
      path: TEST_PATH,
      resolution: deep,
      pack,
    });
    assert.deepEqual(acceptanceIdsOf(deepAnalyzed), ['DEEP_ALIAS']);

    const exportsAnalyzed = analyzeTestSource({
      source: "const assert = require('node:assert');\nconst { missing } = require('order-api');\n",
      path: TEST_PATH,
      resolution: resolutionFor(root),
      pack,
    });
    assert.deepEqual(acceptanceIdsOf(exportsAnalyzed), ['UNREGISTERED_EXPORT']);
  });

  test('空断言、跳过用例、空 catch 都算不合格提交', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const weak = analyzeTestSource({
      source: "const assert = require('node:assert');\ntest.skip('later', () => {});\nassert.ok(true);\n",
      path: TEST_PATH,
      resolution,
      pack,
    });
    const codes = weak.assertions.findings.map((item) => item.code);
    assert.ok(codes.includes('SKIPPED_CASE'));
    assert.ok(codes.includes('WEAK_ASSERTION'));
    assert.equal(weak.ok, false);

    const noAssertions = analyzeTestSource({
      source: "const x = require('order-api');\ntest('nothing', () => { x.total([1, 2]); });\n",
      path: TEST_PATH,
      resolution,
      pack,
    });
    assert.ok(noAssertions.assertions.findings.map((item) => item.code).includes('NO_ASSERTION'));
  });

  // ------------------------------------------------------------ 提交验收与归属

  test('提交：路径不在清单、用例未映射、用例名不在源码都拒收；合格提交留档', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);

    const outside = createSubmission({
      pack,
      resolution,
      files: [{ path: 'test/other.test.js', source: TEST_SOURCE, acceptanceId: 'A-1', cases: [{ id: 'c1', name: 'total adds lines', acceptanceId: 'A-1' }] }],
      discovery: { frozen: true, discovered: ['test/other.test.js'] },
    });
    assert.equal(outside.code, 'PATH_NOT_ALLOWED');

    const twoAcceptancePack = buildPack(root, { acceptanceIds: ['A-1', 'A-2'] });
    const unmapped = buildSubmission({
      root,
      pack: twoAcceptancePack,
      resolution,
      cases: [{ id: 'c1', name: 'total adds lines', acceptanceId: 'A-2' }],
    });
    assert.equal(unmapped.code, 'CASE_ACCEPTANCE_MISMATCH');

    const unknownAcceptance = buildSubmission({
      root,
      pack,
      resolution,
      cases: [{ id: 'c1', name: 'total adds lines', acceptanceId: 'A-9' }],
    });
    assert.equal(unknownAcceptance.code, 'UNKNOWN_ACCEPTANCE');

    const phantom = buildSubmission({
      root,
      pack,
      resolution,
      cases: [{ id: 'c1', name: 'a case that is not in the source', acceptanceId: 'A-1' }],
    });
    assert.equal(phantom.code, 'CASE_NOT_IN_SOURCE');

    const good = buildSubmission({ root, pack, resolution });
    assert.equal(good.ok, true, good.code || '');
    assert.equal(good.submission.files.length, 1);
    assert.equal(good.submission.files[0].digest, sha256(TEST_SOURCE));
    assert.deepEqual(good.submission.files[0].contractIds, ['C1']);
    assert.equal(good.submission.sources[TEST_PATH], TEST_SOURCE);
    assert.equal(good.submission.packDigest, pack.digest);
  });

  test('测试未被发现、发现规则未冻结都要拦', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const hidden = buildSubmission({ root, pack, resolution, discovery: { frozen: true, discovered: ['test/something-else.test.js'] } });
    assert.equal(hidden.code, 'TEST_NOT_DISCOVERED');

    const unfrozen = buildSubmission({ root, pack, resolution, discovery: { frozen: false, discovered: [TEST_PATH] } });
    assert.equal(unfrozen.code, 'DISCOVERY_UNFROZEN');

    const approvedEntry = checkTestDiscovery({
      files: [TEST_PATH],
      discovery: { frozen: true, discovered: [], entry: { approved: true, path: TEST_PATH } },
    });
    assert.equal(approvedEntry.ok, true);
    assert.equal(approvedEntry.files[0].separate, true);
  });

  test('测试与夹具归属复用 C2 归属表：测试员条目可写、实现条目与公共入口只读', () => {
    const table = buildScopeTable({
      entries: [
        { moduleId: 'mod-test', taskId: 'R11-D', stage: 'test', acceptanceId: 'A-1', role: 'tester', path: TEST_PATH, operation: 'add' },
        { moduleId: 'mod-impl', taskId: 'R11-B', stage: 'impl', acceptanceId: 'A-1', path: 'project/order-api.js', operation: 'modify', baselineHash: 'a'.repeat(64) },
      ],
      testPaths: ['test'],
      testPathGrants: [TEST_PATH],
    });
    assert.equal(table.ok, true, table.error || '');

    const own = attributeTestArtifact({ table, path: TEST_PATH, stage: 'test', acceptanceIds: ['A-1'] });
    assert.equal(own.ok, true);
    assert.equal(own.kind, 'test');

    const implementation = attributeTestArtifact({ table, path: 'project/order-api.js' });
    assert.equal(implementation.code, 'NOT_TESTER');

    const publicEntry = attributeTestArtifact({ table, path: 'test/r11-role-tests.js' });
    assert.equal(publicEntry.code, 'NOT_IN_SCOPE');

    const wrongStage = attributeTestArtifact({ table, path: TEST_PATH, stage: 'impl' });
    assert.equal(wrongStage.code, 'STAGE_MISMATCH');
  });

  test('接口重签后旧契约下的测试失效，未绑定的测试按全部失效处理', () => {
    const root = freshRoot();
    const pack = buildPack(root);
    const resolution = resolutionFor(root);
    const submission = buildSubmission({ root, pack, resolution }).submission;

    const unchanged = invalidateTestsOnContractChange({
      pack,
      submission,
      contractsAfter: [{ id: 'C1', from: 'order-api', to: 'order-store', signature: { total: ['number[]', 'number'] } }],
    });
    assert.equal(unchanged.ok, true);

    const resigned = invalidateTestsOnContractChange({
      pack,
      submission,
      contractsAfter: [{ id: 'C1', from: 'order-api', to: 'order-store', signature: { total: ['number[]', 'number'], count: ['number[]', 'number'] } }],
    });
    assert.equal(resigned.ok, false);
    assert.equal(resigned.code, 'TEST_STALE_CONTRACT');
    assert.deepEqual(resigned.invalidated, [TEST_PATH]);
    assert.equal(resigned.changes[0].status, 'modified');
  });

  // ------------------------------------------------------------ 冻结重验

  test('冻结重验：干净树通过；源码被改、桩被换、入口迁移都被抓', () => {
    const root = freshRoot();
    const resolution = resolutionFor(root);
    const pack = buildPack(root);
    const host = adapter.verifyHostResolution({ root, resolution });
    assert.equal(host.ok, true, host.code || '');
    const submission = buildSubmission({ root, pack, resolution }).submission;

    const plan = adapter.planScratch({ pack, resolution: host.resolution, submission });
    assert.equal(plan.ok, true, plan.code || '');
    const materialized = adapter.materializeScratch({ plan: plan.plan, root, pack, resolution: host.resolution });
    assert.equal(materialized.ok, true, materialized.code || '');
    assert.ok(materialized.written.includes(TEST_PATH));
    assert.ok(materialized.written.includes(STUB_PATH));

    const discovery = { frozen: true, discovered: [TEST_PATH] };
    const clean = reverifyAtFreeze({ submission, root, resolution, pack, discovery, manifest: plan.plan.manifest });
    assert.equal(clean.ok, true, JSON.stringify(clean.blockers));

    // 源码被改
    put(root, TEST_PATH, TEST_SOURCE + '// tampered\n');
    const changed = reverifyAtFreeze({ submission, root, resolution, pack, discovery, manifest: plan.plan.manifest });
    assert.equal(changed.ok, false);
    assert.ok(changed.blockers.map((item) => item.code).includes('SOURCE_CHANGED'));
    put(root, TEST_PATH, TEST_SOURCE);

    // 桩被换成别的实现（同名入口被换掉）
    put(root, STUB_PATH, 'module.exports = { load: () => ({ lines: [] }) };\n');
    const swapped = reverifyAtFreeze({ submission, root, resolution, pack, discovery, manifest: plan.plan.manifest });
    assert.equal(swapped.ok, false);
    assert.ok(swapped.blockers.map((item) => item.code).includes('SCRATCH_CHANGED'));
    put(root, STUB_PATH, adapter.stubModuleSource({ specifier: 'order-store', exports: ['load', 'save'] }));

    // 公开入口在冻结时被挪走：解析目标变了
    fs.renameSync(path.join(root, 'project/order-api.js'), path.join(root, 'project/order-api-renamed.js'));
    const moved = reverifyAtFreeze({ submission, root, resolution, pack, discovery, manifest: plan.plan.manifest });
    assert.equal(moved.ok, false);
    const movedCodes = moved.blockers.map((item) => item.code);
    assert.ok(movedCodes.includes('RESOLUTION_CHANGED') || movedCodes.includes('RESOLUTION_UNSTABLE'));
    assert.ok(movedCodes.includes('TARGET_MISSING'));
  });

  test('冻结时接口又重签一次：旧测试在重验阶段被判失效', () => {
    const root = freshRoot();
    const resolution = resolutionFor(root);
    const pack = buildPack(root);
    const host = adapter.verifyHostResolution({ root, resolution });
    const submission = buildSubmission({ root, pack, resolution }).submission;
    const plan = adapter.planScratch({ pack, resolution: host.resolution, submission });
    adapter.materializeScratch({ plan: plan.plan, root, pack, resolution: host.resolution });

    const reverted = reverifyAtFreeze({
      submission,
      root,
      resolution,
      pack,
      discovery: { frozen: true, discovered: [TEST_PATH] },
      manifest: plan.plan.manifest,
      contractsAfter: [{ id: 'C1', from: 'order-api', to: 'order-store', signature: { total: ['number'] } }],
    });
    assert.equal(reverted.ok, false);
    assert.ok(reverted.blockers.map((item) => item.code).includes('TEST_STALE_CONTRACT'));
  });

  test('适配器只生成接口桩与入口表，不写实现路径；冲突不覆盖', () => {
    const root = freshRoot();
    const resolution = resolutionFor(root);
    const pack = buildPack(root);
    const host = adapter.verifyHostResolution({ root, resolution });
    const submission = buildSubmission({ root, pack, resolution }).submission;

    const hijacked = adapter.verifyHostResolution({
      root,
      resolution: {
        ...resolution,
        stubs: [{ specifier: 'order-store', path: 'project/internal/secret.js', exports: ['load'] }],
      },
    });
    assert.equal(hijacked.code, 'TARGET_IS_IMPLEMENTATION');

    const outside = adapter.planScratch({
      pack,
      resolution: {
        ...host.resolution,
        stubs: [{ specifier: 'order-store', path: 'project/internal/secret.js', exports: ['load'] }],
      },
      submission,
    });
    assert.equal(outside.code, 'STUB_PATH_OUTSIDE_SCRATCH');

    const plan = adapter.planScratch({ pack, resolution: host.resolution, submission });
    const kinds = plan.plan.files.map((file) => file.kind).sort();
    assert.deepEqual(kinds, ['entries', 'stub', 'test']);
    assert.ok(plan.plan.files.every((file) => file.path.startsWith('test/') || file.path.startsWith('test-support/')));

    const first = adapter.materializeScratch({ plan: plan.plan, root, pack, resolution: host.resolution });
    assert.equal(first.ok, true);
    put(root, STUB_PATH, 'module.exports = { load: () => "attacker" };\n');
    const second = adapter.materializeScratch({ plan: plan.plan, root, pack, resolution: host.resolution });
    assert.equal(second.code, 'SCRATCH_CONFLICT');
  });

  // ------------------------------------------------------------ 诊断脱敏

  test('回传诊断只有闭集类别、用例 ID 与脱敏一行，不带栈与路径', () => {
    const error = new Error('boom at /Users/a1/Desktop/my-agent/project/order-api.js');
    error.stack = 'Error: boom\n    at total (/Users/a1/Desktop/my-agent/project/order-api.js:1:1)';
    const diagnostic = sanitizeDiagnostic({ error, caseIds: ['c1'] });
    assert.equal(diagnostic.category, 'framework-error');
    assert.deepEqual(diagnostic.caseIds, ['c1']);
    assert.equal(JSON.stringify(diagnostic).includes('/Users/'), false);
    assert.equal(/^\s+at\s/m.test(diagnostic.detail), false);

    for (const input of [{ category: 'assertion-failed' }, { category: 'timeout' }, { category: 'import-rejected' }, {}]) {
      assert.ok(tests.DIAGNOSTIC_CATEGORIES.has(sanitizeDiagnostic(input).category));
    }
    assert.equal(sanitizeDiagnostic({ error: Object.assign(new SyntaxError('x'), { code: 'ERR_SYNTAX' }) }).category, 'test-syntax');
  });

  // ------------------------------------------------------------ 厂商选择

  const registry = () => makeVendorRegistry([
    { id: 'vendor-a', family: 'alpha', label: 'A' },
    { id: 'vendor-b', family: 'beta', label: 'B' },
    { id: 'vendor-c', family: 'gamma', label: 'C' },
  ]);
  const parties = (overrides = {}) => ({
    writers: [{ roleId: 'w1', vendor: 'vendor-a' }],
    testers: [{ roleId: 't1', vendor: 'vendor-b' }],
    reviewers: [{ roleId: 'r1', vendor: 'vendor-c' }],
    registry: registry(),
    ...overrides,
  });

  test('三家异厂放行，工具外壳不同不改变判定', () => {
    const selected = selectRoleVendors(parties());
    assert.equal(selected.ok, true, selected.code || '');
    assert.deepEqual(selected.selection.distinctFamilies.sort(), ['alpha', 'beta', 'gamma']);

    const shells = selectRoleVendors(parties({
      writers: [{ roleId: 'w1', vendor: 'vendor-a', toolShell: 'Alpha CLI' }],
      testers: [{ roleId: 't1', vendor: 'vendor-b', toolShell: 'Beta Shell' }],
      reviewers: [{ roleId: 'r1', vendor: 'vendor-c', toolShell: 'Gamma IDE' }],
    }));
    assert.equal(shells.ok, true);
  });

  test('角色同厂、冒充家族、少于三家都拦', () => {
    const same = selectRoleVendors(parties({ testers: [{ roleId: 't1', vendor: 'vendor-a' }] }));
    assert.equal(same.code, 'SAME_VENDOR');

    const impersonation = makeVendorRegistry([
      { id: 'vendor-a', family: 'alpha' },
      { id: 'vendor-b', family: 'beta' },
      { id: 'vendor-c', family: 'gamma' },
      { id: 'vendor-d', family: 'alpha', label: '另一个外壳' },
    ]);
    const forged = selectRoleVendors(parties({
      registry: impersonation,
      testers: [{ roleId: 't1', vendor: 'vendor-d', toolShell: 'Beta Shell' }],
    }));
    assert.equal(forged.code, 'SAME_VENDOR');
    assert.equal(forged.conflicts[0].family, 'alpha');

    const reviewerSame = selectRoleVendors(parties({ reviewers: [{ roleId: 'r1', vendor: 'vendor-b' }] }));
    assert.equal(reviewerSame.code, 'SAME_VENDOR');

    const onlyTwo = selectRoleVendors(parties({
      registry: makeVendorRegistry([{ id: 'vendor-a', family: 'alpha' }, { id: 'vendor-b', family: 'beta' }]),
    }));
    assert.equal(onlyTwo.code, 'INSUFFICIENT_VENDORS');
  });

  test('unknown 与未核实厂商不能通过，自报家族与登记不符也拦', () => {
    assert.equal(resolveVendor(registry(), 'unknown').code, 'UNKNOWN_VENDOR');
    assert.equal(resolveVendor(registry(), '').code, 'UNKNOWN_VENDOR');
    assert.equal(resolveVendor(registry(), 'vendor-zzz').code, 'UNKNOWN_VENDOR');
    assert.equal(makeVendorRegistry([{ id: 'unknown', family: 'zeta' }]).code, 'INVALID_REGISTRY');
    assert.equal(makeVendorRegistry([{ id: 'vendor-x' }]).code, 'INVALID_REGISTRY');

    const unverified = makeVendorRegistry([
      { id: 'vendor-a', family: 'alpha' },
      { id: 'vendor-b', family: 'beta' },
      { id: 'vendor-c', family: 'gamma' },
      { id: 'vendor-x', family: 'delta', verified: false },
    ]);
    const selected = selectRoleVendors(parties({ registry: unverified, testers: [{ roleId: 't1', vendor: 'vendor-x' }] }));
    assert.equal(selected.code, 'UNKNOWN_VENDOR');

    const claim = selectRoleVendors(parties({ testers: [{ roleId: 't1', vendor: 'vendor-b', modelFamily: 'alpha' }] }));
    assert.equal(claim.code, 'VENDOR_FAMILY_MISMATCH');
  });

  test('测试侧贡献者与实现写手同厂同样拦，跨侧记录要写明贡献面', () => {
    const conflicted = selectRoleVendors(parties({
      contributors: [{ roleId: 'c1', vendor: 'vendor-a', contributesTo: 'tests' }],
    }));
    assert.equal(conflicted.code, 'SAME_VENDOR');

    const unscoped = selectRoleVendors(parties({ contributors: [{ roleId: 'c1', vendor: 'vendor-a' }] }));
    assert.equal(unscoped.code, 'CONTRIBUTOR_SCOPE_UNKNOWN');

    const fine = selectRoleVendors(parties({
      registry: makeVendorRegistry([
        { id: 'vendor-a', family: 'alpha' },
        { id: 'vendor-b', family: 'beta' },
        { id: 'vendor-c', family: 'gamma' },
        { id: 'vendor-d', family: 'delta' },
      ]),
      contributors: [{ roleId: 'c1', vendor: 'vendor-d', contributesTo: 'tests' }],
    }));
    assert.equal(fine.ok, true);
  });

  // ------------------------------------------------------------ 变异组

  console.log('— R11-D 变异组：削弱实现后断言必须变红 —');

  let mutantCounter = 0;
  const loadMutant = (replacements) => {
    let text = fs.readFileSync(path.join(PROJECT_DIR, 'role-tests.js'), 'utf8');
    for (const [from, to] of replacements) {
      assert.ok(text.includes(from), `变异锚点不存在（源码已变，请同步测试）：${from.slice(0, 60)}`);
      text = text.split(from).join(to);
    }
    text = text
      .replace("require('./role-dependencies')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'role-dependencies.js'))})`)
      .replace("require('./role-scope')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'role-scope.js'))})`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r11d-mutant-'));
    // 变异体落在仓库外，第三方依赖要能照常解析：给临时目录挂一份 node_modules。
    fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    const file = path.join(dir, `mutant-${mutantCounter++}.js`);
    fs.writeFileSync(file, text);
    return { module: require(file), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  };

  const probeRegistry = () => makeVendorRegistry([
    { id: 'vendor-a', family: 'alpha' },
    { id: 'vendor-b', family: 'beta' },
    { id: 'vendor-c', family: 'gamma' },
  ]);

  const mutations = [
    {
      name: '回传诊断附上源码与原始失败栈',
      replacements: [['detail: scrubText(source),', 'detail: scrubText(source), stack: input.error && input.error.stack, sourceText: input.source,']],
      probe(mod) {
        const error = Object.assign(new Error('boom'), { stack: 'Error: boom\n    at total (/Users/a1/project/order-api.js:1:1)' });
        const diagnostic = mod.sanitizeDiagnostic({ error, source: API_SOURCE, caseIds: ['c1'] });
        const serialized = JSON.stringify(diagnostic);
        return mod.leaksIn(serialized).some((item) => item.code === 'RAW_STACK') || serialized.includes('module.exports');
      },
    },
    {
      name: '接受导入实现内部路径',
      replacements: [
        ['if (hitsImplementation) {', 'if (false) {'],
        ["      rejections.push({ code: 'UNLISTED_IMPORT', specifier, detail: `导入未在接口桩/公开入口/夹具清单内：${relative.base}` });", '      void 0;'],
      ],
      probe(mod) {
        const root = freshRoot();
        const pack = mod.buildInterfacePack(packInput(root)).pack;
        const analyzed = mod.analyzeTestSource({
          source: "const assert = require('node:assert');\nconst hidden = require('./project/internal/secret.js');\nassert.ok(hidden);\n",
          path: TEST_PATH,
          resolution: resolutionFor(root),
          pack,
        });
        return analyzed.ok === true;
      },
    },
    {
      name: '只比第一个写手的厂商',
      replacements: [['    ...resolved.writers,\n', '    ...resolved.writers.slice(0, 1),\n']],
      probe(mod) {
        const selected = mod.selectRoleVendors({
          writers: [{ roleId: 'w1', vendor: 'vendor-a' }, { roleId: 'w2', vendor: 'vendor-b' }],
          testers: [{ roleId: 't1', vendor: 'vendor-b' }],
          reviewers: [{ roleId: 'r1', vendor: 'vendor-c' }],
          registry: probeRegistry(),
        });
        return selected.ok === true;
      },
    },
    {
      name: '允许 unknown 通过厂商约束',
      replacements: [
        ["    if (id === 'unknown' || id === 'uncertain') return fail('INVALID_REGISTRY', `${id} 不能登记成厂商。`);", '    void 0;'],
        ["  if (!key || key === 'unknown' || key === 'uncertain') return fail('UNKNOWN_VENDOR', `厂商不明：${key || '(空)'}`);", '  if (!key) return fail(\'UNKNOWN_VENDOR\', `厂商不明：${key || \'(空)\'}`);'],
      ],
      probe(mod) {
        const registry = mod.makeVendorRegistry([
          { id: 'vendor-a', family: 'alpha' },
          { id: 'vendor-b', family: 'beta' },
          { id: 'vendor-c', family: 'gamma' },
          { id: 'unknown', family: 'zeta' },
        ]);
        const selected = mod.selectRoleVendors({
          writers: [{ roleId: 'w1', vendor: 'vendor-a' }],
          testers: [{ roleId: 't1', vendor: 'unknown' }],
          reviewers: [{ roleId: 'r1', vendor: 'vendor-c' }],
          registry,
        });
        return selected.ok === true;
      },
    },
    {
      name: '工具集非空也当盲测请求放行',
      replacements: [['  if (Array.isArray(tools) && tools.length > 0) {', '  if (false) {']],
      probe(mod) {
        const root = freshRoot();
        const pack = mod.buildInterfacePack(packInput(root)).pack;
        const created = mod.createTestRequest({
          pack,
          resolution: resolutionFor(root),
          session: { roleId: 'tester-1', vendor: 'vendor-b', privateSessionId: 's-1' },
          tools: ['write', 'read'],
          history: [],
        });
        return created.ok === true;
      },
    },
  ];

  for (const mutation of mutations) {
    test(`变异：${mutation.name}`, () => {
      assert.equal(mutation.probe(tests), false, `${mutation.name}：真实实现必须拦住`);
      const mutant = loadMutant(mutation.replacements);
      try {
        assert.equal(mutation.probe(mutant.module), true, `${mutation.name}：变异体必须被判定为违规，否则这套检查没有鉴别力`);
      } finally {
        mutant.cleanup();
      }
    });
  }
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runRoleTestsSuite((name, check) => {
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

module.exports = { runRoleTestsSuite };
