'use strict';

// R11-C2：文件归属、租约与写前代理。
//
// 两条防线各自独立可测：
// ① 事后拦截（project/role-scope.js 的复算）对**所有**写手生效，
//    包括绕过文件服务、直接调 edit/write、跑子进程改盘的写手；
// ② 写前代理（workers/file-server.js）只覆盖走我方文件工具的写手，
//    但能在写盘前就拒绝越界/过期/旧代次/哈希不符。
//
// 末尾的变异组断言「削弱实现后这套断言必须变红」，用来证明这些检查有鉴别力。

require('./_isolate-env');

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scope = require('../project/role-scope');
const { createFileToolHandler } = require('../workers/file-server');
const { createFolderRegistry, sha256Text } = require('../project/files');

const {
  normalizeScopePath,
  isProtectedScopePath,
  verifyExactPath,
  buildScopeTable,
  scopeEntriesForStage,
  recomputeCandidateScope,
  createLeaseLedger,
  createWriteAuthorizer,
  LEDGER_VERSION,
  DEFAULT_LEASE_TTL_MS,
} = scope;

const PROJECT_DIR = path.join(__dirname, '..', 'project');
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const FOLD_CASE = (() => {
  const probe = path.join(os.tmpdir(), `r11-fold-${process.pid}`);
  try {
    fs.mkdirSync(probe, { recursive: true });
    fs.writeFileSync(path.join(probe, 'Probe.txt'), 'x');
    return fs.existsSync(path.join(probe, 'probe.TXT'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// files: { 相对路径: 内容 }；内容为 null 表示放一个空文件。
function makeTree(prefix, files) {
  const root = tempDir(prefix);
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content === null ? '' : content);
  }
  return root;
}

function withTrees(baselineFiles, candidateFiles, run) {
  const baselineDir = makeTree('r11-scope-base-', baselineFiles);
  const candidateDir = makeTree('r11-scope-cand-', candidateFiles);
  try {
    return run(baselineDir, candidateDir);
  } finally {
    fs.rmSync(baselineDir, { recursive: true, force: true });
    fs.rmSync(candidateDir, { recursive: true, force: true });
  }
}

const entry = (overrides = {}) => ({
  moduleId: 'mod-1',
  taskId: 'R11-C2',
  stage: 'impl',
  acceptanceId: 'acc-1',
  operation: 'modify',
  ...overrides,
});

const modify = (relPath, hash, extra = {}) => entry({ path: relPath, baselineHash: hash, ...extra });
const add = (relPath, extra = {}) => entry({ path: relPath, operation: 'add', ...extra });

function violationTypes(result) {
  return result.violations.map((violation) => violation.type);
}

function runRoleScopeTests(test) {
  console.log('— R11-C2 文件归属、租约与写前代理 —');

  // ------------------------------------------------------------ 归属表

  test('空归属表不授予任何写权限，也不回落为项目全根', () => {
    const empty = buildScopeTable({ entries: [] });
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'EMPTY_SCOPE');
    assert.equal(buildScopeTable({}).error, 'INVALID_TABLE');
    assert.equal(buildScopeTable({ entries: 'a.txt' }).error, 'INVALID_TABLE');
    assert.equal(scopeEntriesForStage(buildScopeTable({ entries: [modify('a.txt', HASH_A)] }), 'test').error, 'EMPTY_SCOPE');

    const table = buildScopeTable({ entries: [modify('a.txt', HASH_A)] });
    withTrees({ 'a.txt': 'one' }, { 'a.txt': 'two' }, (baselineDir, candidateDir) => {
      // 伪造一份「空表=全根」的归属表交给复算：必须仍然拒绝合并。
      const forged = {
        ok: true,
        profile: table.profile,
        entries: [],
        byKey: new Map(),
        byStage: new Map(),
        byTask: new Map(),
        testProtected: [],
      };
      const result = recomputeCandidateScope({ baselineDir, candidateDir, table: forged });
      assert.equal(result.mergeable, false);
      assert.equal(result.error, 'EMPTY_SCOPE');
      assert.equal(result.treeHash, null);
    });
  });

  test('本地路径归一化拒绝绝对路径、上跳、目录、glob 与受保护路径', () => {
    assert.equal(normalizeScopePath('../x.js').error, 'TRAVERSAL');
    assert.equal(normalizeScopePath('src/../../x.js').error, 'TRAVERSAL');
    assert.equal(normalizeScopePath('/etc/passwd').error, 'ABSOLUTE_PATH');
    assert.equal(normalizeScopePath('src/').error, 'DIRECTORY_NOT_WRITABLE');
    assert.equal(normalizeScopePath('src/*.js').error, 'GLOB_NOT_WRITABLE');
    assert.equal(normalizeScopePath('').error, 'EMPTY_PATH');
    assert.equal(normalizeScopePath('src\\win.js').error, 'INVALID_PATH');
    const normalized = normalizeScopePath('./src/./app.js');
    assert.equal(normalized.ok, true);
    assert.equal(normalized.path, 'src/app.js');

    assert.equal(buildScopeTable({ entries: [modify('src/', HASH_A)] }).error, 'DIRECTORY_NOT_WRITABLE');
    assert.equal(buildScopeTable({ entries: [modify('../escape.js', HASH_A)] }).error, 'TRAVERSAL');
    assert.equal(buildScopeTable({ entries: [modify('.env', HASH_A)] }).error, 'PROTECTED_PATH');
    assert.equal(buildScopeTable({ entries: [modify('certs/server.key', HASH_A)] }).error, 'PROTECTED_PATH');
    assert.equal(isProtectedScopePath('PROJECT.md').hit, true);
    assert.equal(isProtectedScopePath('src/app.js').hit, false);
  });

  test('大小写：折叠后同名判冲突，磁盘拼写不符判非精确路径', () => {
    const collide = buildScopeTable({
      entries: [modify('Src/App.js', HASH_A), modify('src/app.js', HASH_B, { taskId: 'R11-C2-b' })],
      caseInsensitive: true,
    });
    assert.equal(collide.ok, false);
    assert.equal(collide.error, 'PATH_CASE_COLLISION');

    const foldCase = FOLD_CASE;
    withTrees({ 'App.js': 'one' }, { 'App.js': 'two' }, (baselineDir) => {
      const table = buildScopeTable({ entries: [modify('App.js', sha256Text('one'))], realRoot: baselineDir });
      assert.equal(table.ok, true);
      assert.equal(table.caseInsensitive, foldCase, '归属表必须按目标文件系统的大小写语义折叠');
      assert.equal(verifyExactPath(baselineDir, 'App.js').ok, true);
      const wrongCase = verifyExactPath(baselineDir, 'app.js');
      assert.equal(wrongCase.ok, false);
      assert.equal(wrongCase.error, 'PATH_CASE_MISMATCH');
      assert.equal(verifyExactPath(baselineDir, 'Missing.js', { allowMissingLeaf: false }).error, 'PATH_NOT_FOUND');
      assert.equal(verifyExactPath(baselineDir, 'Missing.js').ok, true);
    });
  });

  test('链接：符号链接不能作为写目标，候选树含链接时扫描不完整不可合并', () => {
    const root = makeTree('r11-scope-link-', { 'real.txt': 'one', 'sub/keep.txt': 'k' });
    try {
      fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'link.txt'));
      const table = buildScopeTable({ entries: [modify('link.txt', HASH_A)], realRoot: root });
      assert.equal(table.ok, false);
      assert.equal(table.error, 'SYMLINK_NOT_WRITABLE');

      const accepted = buildScopeTable({ entries: [modify('real.txt', sha256Text('one'))] });
      const result = recomputeCandidateScope({ baselineDir: root, candidateDir: root, table: accepted });
      assert.equal(result.mergeable, false);
      assert.ok(violationTypes(result).includes('SCAN_INCOMPLETE'));
      assert.equal(result.scan.candidateComplete, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('文件模式：声明后才允许 chmod，未声明或模式不符都被抓', () => {
    withTrees({ 'run.sh': '#!/bin/sh\n' }, { 'run.sh': '#!/bin/sh\n' }, (baselineDir, candidateDir) => {
      fs.chmodSync(path.join(candidateDir, 'run.sh'), 0o755);
      const hash = sha256Text('#!/bin/sh\n');

      const declared = buildScopeTable({ entries: [modify('run.sh', hash, { operation: 'chmod', mode: 0o755 })] });
      assert.equal(declared.ok, true);
      const ok = recomputeCandidateScope({ baselineDir, candidateDir, table: declared });
      assert.equal(ok.mergeable, true, JSON.stringify(ok.violations));
      assert.equal(ok.actual.modeChanged.length, 1);
      assert.equal(ok.actual.modeChanged[0].to & 0o777, 0o755);

      const undeclared = buildScopeTable({ entries: [modify('run.sh', hash)] });
      const silent = recomputeCandidateScope({ baselineDir, candidateDir, table: undeclared });
      assert.equal(silent.mergeable, false);
      assert.ok(violationTypes(silent).includes('MODE_CHANGE_OUT_OF_SCOPE'));

      const wrong = buildScopeTable({ entries: [modify('run.sh', hash, { operation: 'chmod', mode: 0o700 })] });
      const mismatch = recomputeCandidateScope({ baselineDir, candidateDir, table: wrong });
      assert.equal(mismatch.mergeable, false);
      assert.ok(violationTypes(mismatch).includes('MODE_MISMATCH'));
    });
  });

  test('移动：两端都登记才算合规，只登记一端被拦', () => {
    const body = '/* move body */\n'.repeat(20);
    const hash = sha256Text(body);
    withTrees({ 'old.js': body }, { 'new.js': body }, (baselineDir, candidateDir) => {
      const declared = buildScopeTable({
        entries: [entry({ path: 'old.js', operation: 'move', toPath: 'new.js', baselineHash: hash })],
      });
      assert.equal(declared.ok, true);
      const ok = recomputeCandidateScope({ baselineDir, candidateDir, table: declared });
      assert.equal(ok.mergeable, true, JSON.stringify(ok.violations));
      assert.deepEqual(ok.actual.moved.map((move) => [move.from, move.to]), [['old.js', 'new.js']]);

      // 只登记目标：来源被偷偷搬走没有记录。
      const onlyTarget = buildScopeTable({ entries: [add('new.js')] });
      const missingSource = recomputeCandidateScope({ baselineDir, candidateDir, table: onlyTarget });
      assert.equal(missingSource.mergeable, false);
      assert.ok(violationTypes(missingSource).includes('MOVE_SOURCE_OUT_OF_SCOPE'));

      // 来源记成删除、目标记成新增：两端都在表里但没登记成移动。
      const disguised = buildScopeTable({
        entries: [
          entry({ path: 'old.js', operation: 'delete', baselineHash: hash }),
          add('new.js'),
        ],
      });
      const undeclared = recomputeCandidateScope({ baselineDir, candidateDir, table: disguised });
      assert.equal(undeclared.mergeable, false);
      assert.ok(violationTypes(undeclared).includes('UNDECLARED_MOVE'));
    });
  });

  test('测试保护：实现写手不能改测试路径，测试员也要在获批清单内', () => {
    const implTable = buildScopeTable({ entries: [modify('test/project.js', HASH_A)], testPaths: ['test'] });
    assert.equal(implTable.ok, false);
    assert.equal(implTable.error, 'PROTECTED_TEST_PATH');

    const noGrant = buildScopeTable({
      entries: [modify('test/project.js', HASH_A, { role: 'tester' })],
      testPaths: ['test'],
      testPathGrants: ['test/r11-role-scope.js'],
    });
    assert.equal(noGrant.ok, false);
    assert.equal(noGrant.error, 'TEST_PATH_NOT_GRANTED');

    const granted = buildScopeTable({
      entries: [modify('test/r11-role-scope.js', HASH_A, { role: 'tester' })],
      testPaths: ['test'],
      testPathGrants: ['test/r11-role-scope.js'],
    });
    assert.equal(granted.ok, true);

    withTrees({ 'test/a.js': 'one', 'src/x.js': 'one' }, { 'test/a.js': 'two', 'test/b.js': 'new', 'src/x.js': 'one' }, (baselineDir, candidateDir) => {
      // 表里只登记实现文件；测试路径的任何改动仍要按测试保护路径再拦一次。
      const table = buildScopeTable({
        entries: [modify('src/x.js', sha256Text('one'))],
        testPaths: ['test'],
      });
      assert.equal(table.ok, true);
      const result = recomputeCandidateScope({ baselineDir, candidateDir, table });
      assert.equal(result.mergeable, false);
      assert.ok(violationTypes(result).includes('PROTECTED_TEST_PATH'));
    });
  });

  test('复算：越界候选不可合并，真实目录零发布', () => {
    withTrees({ 'src/a.js': 'one', 'src/b.js': 'keep' }, { 'src/a.js': 'two', 'src/b.js': 'keep', 'src/c.js': 'new' }, (baselineDir, candidateDir) => {
      const table = buildScopeTable({ entries: [modify('src/a.js', sha256Text('one'))] });
      const snapshot = fs.readdirSync(candidateDir).sort();
      const result = recomputeCandidateScope({ baselineDir, candidateDir, table });
      assert.equal(result.ok, false);
      assert.equal(result.mergeable, false);
      assert.equal(result.error, 'SCOPE_VIOLATION');
      assert.ok(violationTypes(result).includes('OUT_OF_SCOPE_PATH'));
      assert.deepEqual(result.declaredWithoutChange, []);
      assert.match(result.treeHash, /^[0-9a-f]{64}$/);
      assert.deepEqual(fs.readdirSync(candidateDir).sort(), snapshot, '复算只读，不改动任何一侧目录');
    });
  });

  test('复算：越界写手改动的基线哈希与登记不符也被抓', () => {
    withTrees({ 'src/a.js': 'one' }, { 'src/a.js': 'two' }, (baselineDir, candidateDir) => {
      const table = buildScopeTable({ entries: [modify('src/a.js', HASH_A)] });
      const result = recomputeCandidateScope({ baselineDir, candidateDir, table });
      assert.equal(result.mergeable, false);
      assert.ok(violationTypes(result).includes('BASELINE_HASH_MISMATCH'));
    });
  });

  // ------------------------------------------------------------ 阶段与租约

  test('阶段交接：跨阶段归属需要显式顺序，交接一次提交冻结旧阶段并发新租约', () => {
    const crossNoOrder = buildScopeTable({
      entries: [modify('src/a.js', HASH_A), modify('src/a.js', HASH_A, { stage: 'test', taskId: 'R11-G' })],
    });
    assert.equal(crossNoOrder.ok, false);
    assert.equal(crossNoOrder.error, 'STAGE_ORDER_UNKNOWN');

    const table = buildScopeTable({
      entries: [modify('src/a.js', HASH_A), modify('src/a.js', HASH_A, { stage: 'test', taskId: 'R11-G' })],
      stageOrder: ['impl', 'test'],
    });
    assert.equal(table.ok, true);
    assert.deepEqual(table.handoffs.map((handoff) => [handoff.from, handoff.to]), [['impl', 'test']]);

    const ledger = createLeaseLedger({});
    assert.equal(ledger.openRun({ runId: 'run-1', bindingId: '/proj' }).ok, true);
    const lease = ledger.grant({
      runId: 'run-1', stage: 'impl', taskId: 'R11-C2',
      paths: [{ path: 'src/a.js', operation: 'modify', baselineHash: HASH_A }],
    });
    assert.equal(lease.ok, true);
    assert.equal(lease.lease.generation, 1);

    const hop = ledger.handoff({
      runId: 'run-1', fromStage: 'impl', toStage: 'test', frozenHash: HASH_B, treeHash: HASH_C,
      leases: [{ taskId: 'R11-G', paths: [{ path: 'src/a.js', operation: 'modify', baselineHash: HASH_A }] }],
    });
    assert.equal(hop.ok, true, hop.error);
    assert.deepEqual(hop.closed, [lease.lease.leaseId]);
    assert.equal(hop.granted.length, 1);
    assert.equal(ledger.getLease(lease.lease.leaseId).state, 'closed');
    assert.equal(ledger.stageState('run-1', 'impl').state, 'frozen');
    assert.equal(ledger.stageState('run-1', 'impl').frozenHash, HASH_B);

    const frozen = ledger.grant({ runId: 'run-1', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'src/a.js', operation: 'modify', baselineHash: HASH_A }] });
    assert.equal(frozen.ok, false);
    assert.equal(frozen.error, 'STAGE_FROZEN');

    const wrongFreeze = ledger.handoff({ runId: 'run-1', fromStage: 'impl', toStage: 'test2', frozenHash: HASH_A });
    assert.equal(wrongFreeze.ok, false);
    assert.equal(wrongFreeze.error, 'FROZEN_HASH_MISMATCH');
  });

  test('旧代次：重发租约递增代次，旧代次写入被拒且不影响当前租约', () => {
    const ledger = createLeaseLedger({});
    ledger.openRun({ runId: 'run-2', bindingId: '/proj' });
    const first = ledger.grant({ runId: 'run-2', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }] });
    const second = ledger.grant({ runId: 'run-2', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }] });
    assert.equal(first.lease.generation, 1);
    assert.equal(second.lease.generation, 2);
    assert.equal(ledger.getLease(first.lease.leaseId).state, 'closed');
    assert.equal(ledger.getLease(first.lease.leaseId).reason, 'superseded');

    const stale = createWriteAuthorizer({ ledger, leaseId: second.lease.leaseId, generation: 1 });
    assert.equal(stale.authorize({ path: 'a.txt', operation: 'create' }).error, 'STALE_GENERATION');
    assert.equal(ledger.getLease(second.lease.leaseId).state, 'active', '旧代次请求不能把当前租约弄掉');

    const current = createWriteAuthorizer({ ledger, leaseId: second.lease.leaseId, generation: 2, stage: 'impl' });
    assert.equal(current.authorize({ path: 'a.txt', operation: 'create' }).ok, true);
    assert.equal(current.authorize({ path: 'a.txt', operation: 'create' }).ok, true, '同一代次可多次写');
    const stageMismatch = createWriteAuthorizer({ ledger, leaseId: second.lease.leaseId, generation: 2, stage: 'test' });
    assert.equal(stageMismatch.authorize({ path: 'a.txt', operation: 'create' }).error, 'STAGE_MISMATCH');
    assert.equal(ledger.getLease(second.lease.leaseId).state, 'active');
  });

  test('越界写请求当场关闭租约，过期租约拒绝写入', () => {
    let clock = 1000;
    const ledger = createLeaseLedger({ now: () => clock });
    ledger.openRun({ runId: 'run-3', bindingId: '/proj' });
    const lease = ledger.grant({ runId: 'run-3', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }], ttlMs: 500 });
    const authorizer = createWriteAuthorizer({ ledger, leaseId: lease.lease.leaseId, generation: 1, now: () => clock });
    const outOfScope = authorizer.authorize({ path: 'other.txt', operation: 'create' });
    assert.equal(outOfScope.error, 'PATH_NOT_IN_SCOPE');
    assert.equal(ledger.getLease(lease.lease.leaseId).state, 'revoked');
    assert.equal(ledger.getLease(lease.lease.leaseId).reason, 'out-of-scope-write');

    const fresh = ledger.grant({ runId: 'run-3', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }], ttlMs: 500 });
    clock = 2000;
    const expired = createWriteAuthorizer({ ledger, leaseId: fresh.lease.leaseId, generation: fresh.lease.generation, now: () => clock });
    assert.equal(expired.authorize({ path: 'a.txt', operation: 'create' }).error, 'LEASE_EXPIRED');
    assert.equal(ledger.getLease(fresh.lease.leaseId).state, 'revoked');
  });

  test('重复消费：同差异幂等返回同一回执，不同差异拒绝覆盖', () => {
    const ledger = createLeaseLedger({});
    ledger.openRun({ runId: 'run-4', bindingId: '/proj' });
    const lease = ledger.grant({ runId: 'run-4', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'modify', baselineHash: HASH_A }] });
    const first = ledger.consume({ leaseId: lease.lease.leaseId, generation: 1, frozenHash: HASH_B, diffHash: HASH_C, treeRef: { treeRef: 'refs/r11', treeHash: HASH_A } });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    assert.equal(ledger.getLease(lease.lease.leaseId).state, 'closed');

    const again = ledger.consume({ leaseId: lease.lease.leaseId, generation: 1, frozenHash: HASH_B, diffHash: HASH_C });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.receipt.receiptId, first.receipt.receiptId);

    const conflicting = ledger.consume({ leaseId: lease.lease.leaseId, generation: 1, frozenHash: HASH_B, diffHash: HASH_A });
    assert.equal(conflicting.ok, false);
    assert.equal(conflicting.error, 'CONSUMPTION_CONFLICT');

    const status = ledger.status();
    assert.equal(Object.keys(status.consumptions).length, 1);
    assert.deepEqual(status.pending, {});
    assert.equal(status.version, LEDGER_VERSION);
    assert.equal(DEFAULT_LEASE_TTL_MS, 30 * 60 * 1000);

    const staleConsume = ledger.consume({ leaseId: lease.lease.leaseId, generation: 2, frozenHash: HASH_B, diffHash: HASH_C });
    assert.equal(staleConsume.error, 'STALE_GENERATION');
  });

  test('崩溃续核：上一代进程的活跃租约作废，未提交消费让宿主停机核对', () => {
    const dir = tempDir('r11-scope-ledger-');
    try {
      const storePath = path.join(dir, 'leases.json');
      const first = createLeaseLedger({ storePath });
      first.openRun({ runId: 'run-5', bindingId: '/proj' });
      const lease = first.grant({ runId: 'run-5', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }] });
      assert.equal(first.status().epoch, 1);

      const second = createLeaseLedger({ storePath });
      assert.equal(second.status().epoch, 2);
      const recovered = second.recover({ runId: 'run-5' });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.halt, false);
      assert.deepEqual(recovered.revoked, [lease.lease.leaseId]);
      assert.equal(second.getLease(lease.lease.leaseId).state, 'revoked');
      assert.equal(second.getLease(lease.lease.leaseId).reason, 'crash-orphan');

      // 未提交消费 + 冻结阶段里的活跃租约：宿主必须停机核对，不能继续派工。
      const state = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      const crafted = 'lease-crafted-1';
      state.leases[crafted] = {
        leaseId: crafted, runId: 'run-5', stage: 'impl', taskId: 'R11-C2', attempt: 9, generation: 9,
        epoch: state.epoch, pid: 999999, profile: {}, paths: [], state: 'active', frozenHash: null,
        issuedAt: 1, expiresAt: 9e12, closedAt: null, reason: null,
      };
      state.stages['run-5\u0000impl'] = { state: 'frozen', frozenHash: HASH_A, treeHash: null, updatedAt: 1 };
      state.pending[`${crafted}#9`] = { leaseId: crafted, generation: 9, diffHash: HASH_B, frozenHash: HASH_A, at: 1 };
      fs.writeFileSync(storePath, JSON.stringify(state));

      const third = createLeaseLedger({ storePath });
      const doubts = third.recover({ runId: 'run-5' });
      assert.equal(doubts.halt, true);
      const types = doubts.doubts.map((doubt) => doubt.type);
      assert.ok(types.includes('uncommitted-consumption'));
      assert.ok(types.includes('active-lease-in-frozen-stage'));

      // 租约表损坏时不能靠它继续放行写入。
      fs.writeFileSync(storePath, '{ not json');
      const broken = createLeaseLedger({ storePath });
      assert.equal(broken.status().ok, false);
      assert.equal(broken.recover().halt, true);
      assert.equal(broken.grant({ runId: 'run-5', stage: 'impl', taskId: 'R11-C2', paths: [{ path: 'a.txt', operation: 'add' }] }).error, 'LEDGER_CORRUPT');
      assert.equal(createWriteAuthorizer({ ledger: broken, leaseId: 'lease-x', generation: 1 }).authorize({ path: 'a.txt', operation: 'create' }).error, 'UNKNOWN_LEASE');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ------------------------------------------------------------ 写前代理

  test('写前代理：写模式缺 allowedPaths 一律拒绝，不再回落为项目全根', () => {
    const root = makeTree('r11-scope-fs-', { 'a.txt': 'hello' });
    try {
      const binding = createFolderRegistry().bind(root).binding;
      const cases = [
        [{ mode: 'workspace-write' }, 'WRITE_SCOPE_REQUIRED'],
        [{ mode: 'workspace-write', allowedPaths: null }, 'WRITE_SCOPE_REQUIRED'],
        [{ mode: 'workspace-write', allowedPaths: [] }, 'WRITE_SCOPE_REQUIRED'],
        [{ mode: 'workspace-write', allowedPaths: 'a.txt' }, 'WRITE_SCOPE_REQUIRED'],
        [{ mode: 'workspace-write', allowedPaths: ['a.txt', ''] }, 'INVALID_WRITE_SCOPE'],
        [{ mode: 'workspace-write', allowedPaths: ['src/'] }, 'INVALID_WRITE_SCOPE'],
        [{ mode: 'workspace-write', allowedPaths: ['*.js'] }, 'INVALID_WRITE_SCOPE'],
        [{ mode: 'workspace-write', allowedPaths: ['../up.js'] }, 'INVALID_WRITE_SCOPE'],
        [{ mode: 'workspace-write', allowedPaths: ['.env'] }, 'INVALID_WRITE_SCOPE'],
      ];
      for (const [options, expected] of cases) {
        const handler = createFileToolHandler(binding, { ...options, maxCalls: 3 });
        const created = handler.invoke('create', { path: 'b.txt', content: 'x' });
        assert.equal(created.error, expected, JSON.stringify(options));
        assert.equal(fs.existsSync(path.join(root, 'b.txt')), false, '被拒绝时零副作用');
      }

      // 只读模式沿用旧语义（不受限），但显式空表一律拒绝访问。
      const readOnly = createFileToolHandler(binding, { mode: 'read-only' });
      assert.equal(readOnly.invoke('read', { path: 'a.txt' }).ok, true);
      const readOnlyEmpty = createFileToolHandler(binding, { mode: 'read-only', allowedPaths: [] });
      assert.equal(readOnlyEmpty.invoke('read', { path: 'a.txt' }).error, 'INVALID_WRITE_SCOPE');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('写前代理：非精确路径、大小写别名、哈希不符、旧代次、过期、阶段不符都写不进去', () => {
    const root = makeTree('r11-scope-gate-', { 'a.txt': 'hello' });
    try {
      const binding = createFolderRegistry().bind(root).binding;
      let clock = Date.now();
      const ledger = createLeaseLedger({ now: () => clock });
      ledger.openRun({ runId: 'run-6', bindingId: root });
      const lease = ledger.grant({
        runId: 'run-6', stage: 'impl', taskId: 'R11-C2',
        paths: [{ path: 'a.txt', operation: 'modify', baselineHash: sha256Text('hello') }],
      });
      const handler = createFileToolHandler(binding, {
        mode: 'workspace-write',
        allowedPaths: ['a.txt', 'src'],
        writeLease: { ledger, leaseId: lease.lease.leaseId, generation: 1, stage: 'impl' },
        stage: 'impl',
      });
      assert.equal(handler.getScope().ok, true);

      const exact = handler.invoke('replace', { path: 'a.txt', expectedSha256: sha256Text('hello'), content: 'v2' });
      assert.equal(exact.ok, true, JSON.stringify(exact));

      // src 是允许的精确路径，但 src/a.js 不是：前缀不再等于授权。
      const notExact = handler.invoke('create', { path: 'src/a.js', content: 'x' });
      assert.equal(notExact.error, 'PATH_NOT_IN_SCOPE');
      assert.equal(fs.existsSync(path.join(root, 'src', 'a.js')), false);

      const alias = handler.invoke('replace', { path: 'A.TXT', expectedSha256: HASH_A, content: 'x' });
      assert.equal(alias.error, 'PATH_NOT_IN_SCOPE');

      const wrongHash = handler.invoke('replace', { path: 'a.txt', expectedSha256: HASH_A, content: 'x' });
      assert.equal(wrongHash.error, 'BASELINE_HASH_MISMATCH');
      assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'v2', '哈希不符时文件不动');

      const stale = createFileToolHandler(binding, {
        mode: 'workspace-write', allowedPaths: ['a.txt'],
        writeLease: { ledger, leaseId: lease.lease.leaseId, generation: 0 },
      });
      assert.equal(stale.invoke('replace', { path: 'a.txt', expectedSha256: sha256Text('v2'), content: 'x' }).error, 'STALE_GENERATION');
      assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'v2');

      const wrongStage = createFileToolHandler(binding, {
        mode: 'workspace-write', allowedPaths: ['a.txt'],
        writeLease: { ledger, leaseId: lease.lease.leaseId, generation: 1, stage: 'test' },
      });
      assert.equal(wrongStage.invoke('replace', { path: 'a.txt', expectedSha256: sha256Text('v2'), content: 'x' }).error, 'STAGE_MISMATCH');

      clock = Date.now() + 2 * 60 * 60 * 1000;
      const expired = createFileToolHandler(binding, {
        mode: 'workspace-write', allowedPaths: ['a.txt'],
        writeLease: createWriteAuthorizer({ ledger, leaseId: lease.lease.leaseId, generation: 1, now: () => clock }),
      });
      assert.equal(expired.invoke('replace', { path: 'a.txt', expectedSha256: sha256Text('v2'), content: 'x' }).error, 'LEASE_EXPIRED');
      assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'v2');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('写前代理：没有租约时哈希与越界仍由归属表把关', () => {
    const root = makeTree('r11-scope-nolease-', { 'a.txt': 'hello' });
    try {
      const binding = createFolderRegistry().bind(root).binding;
      const handler = createFileToolHandler(binding, { mode: 'workspace-write', allowedPaths: ['a.txt'], maxCalls: 6 });
      const read = handler.invoke('read', { path: 'a.txt' });
      assert.equal(read.ok, true);
      assert.equal(handler.invoke('replace', { path: 'a.txt', expectedSha256: 'wrong', content: '2' }).error, 'HASH_MISMATCH');
      assert.equal(handler.invoke('replace', { path: 'a.txt', expectedSha256: read.sha256, content: '2' }).ok, true);
      assert.equal(handler.invoke('create', { path: 'b.txt', content: '3' }).error, 'PATH_NOT_IN_SCOPE');
      assert.equal(handler.invoke('requestAction', { actionType: 'delete', path: 'a.txt', reason: '清理' }).ok, true);
      assert.equal(fs.existsSync(path.join(root, 'a.txt')), true, 'requestAction 零副作用');
      assert.equal(fs.existsSync(path.join(root, 'b.txt')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ------------------------------------------------------------ 变异组

  test('变异 4 条必须全被抓：空表当全根、略过移动、放行旧代次、重复消费再次应用', () => {
    let counter = 0;
    const loadMutant = (replacements) => {
      const source = fs.readFileSync(path.join(PROJECT_DIR, 'role-scope.js'), 'utf8');
      let text = source;
      for (const [from, to] of replacements) {
        assert.ok(text.includes(from), `变异锚点不存在（源码已变，请同步测试）：${from.slice(0, 60)}`);
        text = text.split(from).join(to);
      }
      text = text
        .replace("require('./files')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'files.js'))})`)
        .replace("require('./candidate-gate')", `require(${JSON.stringify(path.join(PROJECT_DIR, 'candidate-gate.js'))})`);
      const file = path.join(tempDir('r11-scope-mutant-'), `mutant-${counter++}.js`);
      fs.writeFileSync(file, text);
      return { module: require(file), cleanup: () => fs.rmSync(path.dirname(file), { recursive: true, force: true }) };
    };

    const mutations = [
      {
        name: '空归属表改为项目全根',
        replacements: [
          ['if (declaredEntries.size === 0) {', 'if (false) {'],
          [
            'const key = keyOfActual(file.path);\n    const entry = key ? declaredEntries.get(key) : null;',
            "const key = keyOfActual(file.path);\n    const entry = key ? (declaredEntries.get(key) || (declaredEntries.size === 0 ? { entryId: 'mutant-root', operation: file.status === 'deleted' ? 'delete' : file.status === 'added' ? 'add' : 'modify', key, path: file.path, baselineHash: null, mode: null, toKey: null } : null)) : null;",
          ],
        ],
        probe(mod) {
          const table = mod.buildScopeTable({ entries: [entry({ path: 'a.txt', baselineHash: HASH_B })] });
          return withTrees({ 'a.txt': 'one' }, { 'a.txt': 'two' }, (baselineDir, candidateDir) => {
            const forged = { ok: true, profile: table.profile, entries: [], byKey: new Map(), byStage: new Map(), byTask: new Map(), testProtected: [] };
            return mod.recomputeCandidateScope({ baselineDir, candidateDir, table: forged }).mergeable === true;
          });
        },
      },
      {
        name: '略过移动两端核对',
        replacements: [['for (const move of sensitive.movedFiles) {', 'for (const move of []) {']],
        probe(mod) {
          const body = '/* move body */\n'.repeat(20);
          const hash = sha256Text(body);
          const table = mod.buildScopeTable({
            entries: [
              entry({ path: 'old.js', operation: 'delete', baselineHash: hash }),
              add('new.js'),
            ],
          });
          return withTrees({ 'old.js': body }, { 'new.js': body }, (baselineDir, candidateDir) => (
            mod.recomputeCandidateScope({ baselineDir, candidateDir, table }).mergeable === true
          ));
        },
      },
      {
        name: '允许旧代次写入',
        replacements: [[
          'if (lease.generation !== generation) {\n        return deny(\'STALE_GENERATION\', `旧代次写入已拒绝：租约为第 ${lease.generation} 代，请求第 ${generation} 代。`);\n      }',
          'if (false) {\n        return deny(\'STALE_GENERATION\', `旧代次写入已拒绝：租约为第 ${lease.generation} 代，请求第 ${generation} 代。`);\n      }',
        ]],
        probe(mod) {
          const ledger = mod.createLeaseLedger({});
          ledger.openRun({ runId: 'run-m', bindingId: '/proj' });
          ledger.grant({ runId: 'run-m', stage: 'impl', taskId: 't', paths: [{ path: 'a.txt', operation: 'add' }] });
          const second = ledger.grant({ runId: 'run-m', stage: 'impl', taskId: 't', paths: [{ path: 'a.txt', operation: 'add' }] });
          const authorizer = mod.createWriteAuthorizer({ ledger, leaseId: second.lease.leaseId, generation: 1 });
          return authorizer.authorize({ path: 'a.txt', operation: 'create' }).ok === true;
        },
      },
      {
        name: '重复消费再次应用',
        replacements: [['if (existing.diffHash === diffHash) return { ok: true, duplicate: true, receipt: clone(existing) };', 'return { ok: true, duplicate: true, receipt: clone(existing) };']],
        probe(mod) {
          const ledger = mod.createLeaseLedger({});
          ledger.openRun({ runId: 'run-n', bindingId: '/proj' });
          const lease = ledger.grant({ runId: 'run-n', stage: 'impl', taskId: 't', paths: [{ path: 'a.txt', operation: 'modify', baselineHash: HASH_A }] });
          ledger.consume({ leaseId: lease.lease.leaseId, generation: 1, frozenHash: HASH_B, diffHash: HASH_C });
          const second = ledger.consume({ leaseId: lease.lease.leaseId, generation: 1, frozenHash: HASH_B, diffHash: HASH_A });
          return second.ok === true && second.receipt && second.receipt.diffHash === HASH_C;
        },
      },
    ];

    for (const mutation of mutations) {
      assert.equal(mutation.probe(scope), false, `${mutation.name}：真实实现必须拦住`);
      const mutant = loadMutant(mutation.replacements);
      try {
        assert.equal(mutation.probe(mutant.module), true, `${mutation.name}：变异体必须被断言判定为违规，否则这套检查没有鉴别力`);
      } finally {
        mutant.cleanup();
      }
    }
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  runRoleScopeTests((name, check) => {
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

module.exports = { runRoleScopeTests };
