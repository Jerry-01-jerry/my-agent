'use strict';
// R11-F 集成与发布：单测（纯 Node，不开 Electron、不发模型调用、不碰真实项目目录）。
//   node test/r11-role-integration.js
// 覆盖：拓扑合并顺序、写集重叠/成环拒绝、旧哈希与真实目录外部改动、C2 租约回执、
// 私有合成树、发布闸门（测试只认退出码 / 同树绿灯 / 复核摘要 / 回执 / 必需用例）、
// 最小回退组、发布日志续撤与外部编辑锁定、两窗单飞发布、以及 5 条变异必须被抓。

require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PROJECT_DIR = path.join(ROOT, 'project');
const WORKERS_DIR = path.join(ROOT, 'workers');

const integration = require('../project/role-integration');
const candidateGate = require('../project/candidate-gate');
const snapshotMod = require('../project/snapshot');
const { buildDependencyGraph, reachable } = require('../project/role-dependencies');
const { createLeaseLedger } = require('../project/role-scope');
const qoderWriter = require('../workers/qoder-writer');
const rolePublishHost = require('../project/role-publish-host');
const roleRun = require('../project/role-run');
const filesApi = require('../project/files');

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function writeFiles(root, files, modes = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, { mode: modes[rel] || 0o644 });
  }
}

function existsRel(root, rel) {
  return fs.existsSync(path.join(root, rel));
}

function readRel(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function hashRel(root, rel) {
  return sha256(fs.readFileSync(path.join(root, rel)));
}

function forceRemove(dir) {
  try {
    fs.chmodSync(dir, 0o700);
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) forceRemove(full);
      else fs.chmodSync(full, 0o600);
    }
    fs.chmodSync(dir, 0o700);
  } catch (_) { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

// 冻结暂存：文件 0400、目录自底向上 0500，与 launcher.freezeCandidateToStaging 同口径。
function makeFrozen(stagingDir, files) {
  forceRemove(stagingDir);
  writeFiles(stagingDir, files);
  const dirs = [];
  const lock = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.lstatSync(full).isDirectory()) lock(full);
      else fs.chmodSync(full, 0o400);
    }
    dirs.push(dir);
  };
  lock(stagingDir);
  for (const dir of dirs) fs.chmodSync(dir, 0o500);
  const tree = candidateGate.walkTree(stagingDir);
  return {
    runId: 'r11f-frozen',
    stagingDir: fs.realpathSync(stagingDir),
    treeHash: candidateGate.computeCandidateTreeHash(tree),
    files: [...tree.files].map(([relPath, meta]) => ({
      relPath,
      size: meta.size,
      sha256: meta.hash,
      sourceMode: meta.mode,
    })),
  };
}

function treeHashOf(dir) {
  return candidateGate.computeCandidateTreeHash(candidateGate.walkTree(dir));
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true });
}

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch.slice();
  if (!patch || typeof patch !== 'object') return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// 造候选差异：以真实基线目录与候选目录逐文件对比，旧哈希/新哈希都从字节算。
function buildCandidate({
  taskId,
  moduleId = `module-${taskId}`,
  acceptanceId = `acc-${taskId}`,
  stage = 'F',
  baselineDir,
  candidateDir,
  paths = [],
  entries = [],
  writes = null,
  lease = null,
  inputTreeHash = null,
  dependsOn = [],
}) {
  const files = [];
  for (const rel of paths) {
    const hasBaseline = existsRel(baselineDir, rel);
    const hasCandidate = existsRel(candidateDir, rel);
    const baselineHash = hasBaseline ? hashRel(baselineDir, rel) : null;
    const candidateHash = hasCandidate ? hashRel(candidateDir, rel) : null;
    let status = 'unchanged';
    if (!hasBaseline && hasCandidate) status = 'added';
    else if (hasBaseline && !hasCandidate) status = 'deleted';
    else if (baselineHash !== candidateHash) status = 'modified';
    if (status === 'unchanged') continue;
    files.push({ path: rel, status, baselineHash, candidateHash });
  }
  return {
    taskId,
    moduleId,
    acceptanceId,
    stage,
    diff: { files },
    entries,
    writes: Array.isArray(writes) ? writes : paths.slice(),
    sourceTree: candidateDir,
    lease,
    inputTreeHash,
    dependsOn,
  };
}

function baselineEntriesOf(dir) {
  return candidateGate.walkTree(dir).files;
}

function makeBinding(dir, extra = {}) {
  const real = fs.realpathSync(dir);
  const stat = fs.lstatSync(real);
  return {
    realPath: real,
    dev: stat.dev,
    ino: stat.ino,
    projectId: 'r11f-fixture',
    isGitRepo: false,
    gitDir: null,
    ...extra,
  };
}

function makeLedger(dir, runId = 'run-f') {
  const ledger = createLeaseLedger({ storePath: path.join(dir, 'ledger.json') });
  const opened = ledger.openRun({ runId, bindingId: 'binding-fixture' });
  assert.equal(opened.ok, true, `开运行失败：${opened.error}`);
  return ledger;
}

function grantLease(ledger, { runId = 'run-f', stage = 'F', taskId, paths = ['x.js'] }) {
  const granted = ledger.grant({ runId, stage, taskId, paths, ttlMs: 10 * 60 * 1000 });
  assert.equal(granted.ok, true, `发租约失败：${granted.error}`);
  return granted.lease;
}

function attachLease(candidate, lease, { frozenHash, diffHash, treeHash }) {
  return {
    ...candidate,
    lease: {
      leaseId: lease.leaseId,
      generation: lease.generation,
      frozenHash,
      diffHash,
      treeHash,
    },
  };
}

function candidateDiffHash(candidate) {
  return sha256Text(JSON.stringify(candidate.diff.files));
}

// ---------------------------------------------------------------- 依赖图夹具

function buildGraphFixture() {
  const dir = tempDir('r11f-graph-');
  writeFiles(dir, {
    'config.js': "module.exports = { port: 1 };\n",
    'core.js': "const config = require('./config');\nmodule.exports = () => config.port;\n",
    'feature.js': "const core = require('./core');\nmodule.exports = () => core() + 1;\n",
    'docs.md': '# docs\n',
  });
  const graph = buildDependencyGraph({
    root: dir,
    entries: ['config.js', 'core.js', 'feature.js'],
  });
  return { dir, graph };
}

// 三条链：z-config → a-core → m-feature（任务 ID 排序与依赖顺序故意相反）。
function chainFixture() {
  const base = tempDir('r11f-chain-base-');
  const cand = tempDir('r11f-chain-cand-');
  const files = {
    'z-config.js': "module.exports = { port: 8080 };\n",
    'a-core.js': "const config = require('./z-config');\nmodule.exports = () => config.port;\n",
    'm-feature.js': "const core = require('./a-core');\nmodule.exports = () => core() + 1;\n",
    'readme.md': '# base\n',
  };
  writeFiles(base, files);
  writeFiles(cand, {
    ...files,
    'z-config.js': "module.exports = { port: 9090 };\n",
    'a-core.js': "const config = require('./z-config');\nmodule.exports = () => config.port * 2;\n",
    'm-feature.js': "const core = require('./a-core');\nmodule.exports = () => core() + 2;\n",
    'readme.md': '# base\n\nwriter edited this line\n',
    'new-note.md': 'added by feature\n',
  });
  const graph = buildDependencyGraph({ root: base, entries: ['z-config.js', 'a-core.js', 'm-feature.js'] });
  return { base, cand, graph, files };
}

async function runRoleIntegrationTests(test) {
  // unit.js 是一条一条 await 着跑的：这里的 test() 必须逐个 await，
  // 否则 53 条用例会被并发拉起，主流程打完计数就 process.exit，尾巴上的用例静默不跑。
  // ================================================================ ① 合并顺序
  await test('拓扑顺序：被依赖模块先合并，同层按任务 ID 稳定排序', () => {
    const { base, cand, graph } = chainFixture();
    const config = buildCandidate({
      taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'],
    });
    const core = buildCandidate({
      taskId: 'a-core', baselineDir: base, candidateDir: cand, paths: ['a-core.js'], entries: ['a-core.js'],
    });
    const feature = buildCandidate({
      taskId: 'm-feature', baselineDir: base, candidateDir: cand, paths: ['m-feature.js', 'new-note.md'], entries: ['m-feature.js'],
    });
    const plan = integration.planMerge({ graph, candidates: [feature, config, core] });
    assert.equal(plan.ok, true, `合并计划应成立：${JSON.stringify(plan.blockers)}`);
    assert.deepEqual(plan.order, ['z-config', 'a-core', 'm-feature']);
    assert.deepEqual(plan.layers, [['z-config'], ['a-core'], ['m-feature']]);
    assert.ok(plan.edges.some((edge) => edge.from === 'z-config' && edge.to === 'a-core' && edge.kind === 'write-dependency'));

    // 同层稳定：两个互不依赖、写不同文件的候选按任务 ID 排序。
    const docsB = buildCandidate({ taskId: 'task-b', baselineDir: base, candidateDir: cand, paths: ['readme.md'], entries: ['readme.md'] });
    const docsA = buildCandidate({ taskId: 'task-a', baselineDir: base, candidateDir: cand, paths: ['new-note.md'], entries: [] });
    const plan2 = integration.planMerge({ graph, candidates: [docsB, docsA] });
    assert.equal(plan2.ok, true, JSON.stringify(plan2.blockers));
    assert.deepEqual(plan2.layers, [['task-a', 'task-b']]);
    assert.deepEqual(plan2.order, ['task-a', 'task-b']);
  });

  await test('写集重叠：两人改同一文件必须拒绝合并', () => {
    const { base, cand, graph } = chainFixture();
    const one = buildCandidate({ taskId: 'task-1', baselineDir: base, candidateDir: cand, paths: ['readme.md'], entries: ['readme.md'] });
    const two = buildCandidate({ taskId: 'task-2', baselineDir: base, candidateDir: cand, paths: ['readme.md'], entries: ['readme.md'] });
    const plan = integration.planMerge({ graph, candidates: [one, two] });
    assert.equal(plan.ok, false);
    assert.equal(plan.blockers[0].code, integration.BLOCKER.OVERLAPPING_WRITE);
    assert.equal(plan.blockers[0].path, 'readme.md');
  });

  await test('依赖成环：互相依赖的候选拒绝合并', () => {
    const dir = tempDir('r11f-cycle-');
    writeFiles(dir, {
      'x.js': "const y = require('./y');\nmodule.exports = () => y();\n",
      'y.js': "const x = require('./x');\nmodule.exports = () => x();\n",
    });
    const graph = buildDependencyGraph({ root: dir, entries: ['x.js', 'y.js'] });
    const candDir = tempDir('r11f-cycle-cand-');
    writeFiles(candDir, {
      'x.js': "const y = require('./y');\nmodule.exports = () => y() + 1;\n",
      'y.js': "const x = require('./x');\nmodule.exports = () => x() + 1;\n",
    });
    const x = buildCandidate({ taskId: 'task-x', baselineDir: dir, candidateDir: candDir, paths: ['x.js'], entries: ['x.js'] });
    const y = buildCandidate({ taskId: 'task-y', baselineDir: dir, candidateDir: candDir, paths: ['y.js'], entries: ['y.js'] });
    const plan = integration.planMerge({ graph, candidates: [x, y] });
    assert.equal(plan.ok, false);
    assert.equal(plan.blockers[0].code, integration.BLOCKER.MERGE_CYCLE);
  });

  await test('不透明依赖：无法解析时标记保守，不静默猜顺序', () => {
    const dir = tempDir('r11f-opaque-');
    writeFiles(dir, {
      'app.js': "const missing = require('./not-there');\nmodule.exports = missing;\n",
      'other.js': 'module.exports = 1;\n',
    });
    const graph = buildDependencyGraph({ root: dir, entries: ['app.js', 'other.js'] });
    const candDir = tempDir('r11f-opaque-cand-');
    writeFiles(candDir, {
      'app.js': "const missing = require('./not-there');\nmodule.exports = missing || 1;\n",
      'other.js': 'module.exports = 2;\n',
    });
    const app = buildCandidate({ taskId: 'task-app', baselineDir: dir, candidateDir: candDir, paths: ['app.js'], entries: ['app.js'] });
    const other = buildCandidate({ taskId: 'task-other', baselineDir: dir, candidateDir: candDir, paths: ['other.js'], entries: ['other.js'] });
    const plan = integration.planMerge({ graph, candidates: [other, app] });
    assert.equal(plan.ok, true);
    assert.equal(plan.conservative, true);
    assert.ok(plan.opaque.length > 0);
  });

  // ================================================================ ② 旧哈希
  await test('旧哈希不符：候选期望的基线已被改过，立即停止合并', () => {
    const base = tempDir('r11f-old-base-');
    const cand = tempDir('r11f-old-cand-');
    writeFiles(base, { 'app.js': 'v1\n' });
    writeFiles(cand, { 'app.js': 'v2\n' });
    const entries = baselineEntriesOf(base);
    const good = buildCandidate({ taskId: 'task-a', baselineDir: base, candidateDir: cand, paths: ['app.js'], entries: ['app.js'] });
    const stale = {
      ...good,
      diff: { files: [{ ...good.diff.files[0], baselineHash: sha256Text('something-else') }] },
    };
    const check = integration.checkBaselineHashes({ candidate: stale, baselineEntries: entries });
    assert.equal(check.ok, false);
    assert.equal(check.conflicts[0].code, integration.BLOCKER.OLD_HASH_MISMATCH);
    assert.equal(check.conflicts[0].path, 'app.js');

    const okCheck = integration.checkBaselineHashes({ candidate: good, baselineEntries: entries });
    assert.equal(okCheck.ok, true, JSON.stringify(okCheck.conflicts));

    const wrongTree = integration.checkBaselineHashes({
      candidate: good,
      baselineEntries: entries,
      baselineTreeHash: sha256Text('not-the-tree'),
    });
    assert.equal(wrongTree.ok, false);
    assert.equal(wrongTree.conflicts[0].code, integration.BLOCKER.INPUT_TREE_MISMATCH);
  });

  await test('真实目录被外部改动：合并前核对基线快照，冲突即停下', () => {
    const projectDir = tempDir('r11f-external-');
    writeFiles(projectDir, { 'app.js': 'v1\n', 'other.js': 'x\n' });
    const binding = makeBinding(projectDir);
    const snap = snapshotMod.createSnapshot(binding, {
      backupBaseDir: path.join(projectDir, '..', `r11f-snap-${crypto.randomBytes(4).toString('hex')}`),
      runId: 'r11f-run',
      round: 1,
      tag: 'merge',
    });
    assert.equal(snap.ok, true, `快照失败：${snap.error}`);
    // 老板在合并前手改了真实目录。
    writeFiles(projectDir, { 'other.js': 'boss edit\n' });

    const cand = tempDir('r11f-external-cand-');
    writeFiles(cand, { 'app.js': 'v2\n' });
    const candidate = buildCandidate({ taskId: 'task-a', baselineDir: projectDir, candidateDir: cand, paths: ['app.js'], entries: ['app.js'] });
    // 候选旧哈希是按被改后的目录算的，所以这里故意用快照 entries 作为基线清单。
    const result = integration.mergeCandidates({
      graph: buildGraphFixture().graph,
      candidates: [candidate],
      baselineEntries: snap.snapshot.entries,
      baselineBinding: binding,
      baselineSnapshot: snap.snapshot,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, integration.BLOCKER.CONCURRENT_WORKSPACE_EDIT);
  });

  // ================================================================ ③ 租约回执
  await test('合并按顺序消费 C2 租约，重复消费返回同一张回执', () => {
    const { base, cand, graph } = chainFixture();
    const ledger = makeLedger(tempDir('r11f-ledger-'));
    const config = buildCandidate({ taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'] });
    const core = buildCandidate({ taskId: 'a-core', baselineDir: base, candidateDir: cand, paths: ['a-core.js'], entries: ['a-core.js'] });

    const frozenHash = sha256Text('frozen-1');
    const leasedConfig = attachLease(config, grantLease(ledger, { taskId: 'z-config', paths: ['z-config.js'] }), {
      frozenHash, diffHash: candidateDiffHash(config), treeHash: sha256Text('tree-config'),
    });
    const leasedCore = attachLease(core, grantLease(ledger, { taskId: 'a-core', paths: ['a-core.js'] }), {
      frozenHash, diffHash: candidateDiffHash(core), treeHash: sha256Text('tree-core'),
    });

    const result = integration.mergeCandidates({
      graph,
      candidates: [leasedCore, leasedConfig],
      baselineEntries: baselineEntriesOf(base),
      ledger,
      runId: 'run-f',
      stage: 'F',
    });
    assert.equal(result.ok, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.order, ['z-config', 'a-core']);
    assert.equal(result.receipts.length, 2);
    for (const receipt of result.receipts) {
      assert.ok(/^receipt-/.test(receipt.receiptId), `回执格式不对：${receipt.receiptId}`);
      assert.equal(receipt.frozenHash, frozenHash);
    }

    // 幂等：同一租约同代次同 diffHash 再消费，拿回同一张回执。
    const again = ledger.consume({
      leaseId: leasedConfig.lease.leaseId,
      generation: leasedConfig.lease.generation,
      frozenHash,
      diffHash: candidateDiffHash(config),
      treeRef: { treeRef: 'stage:F', treeHash: leasedConfig.lease.treeHash },
    });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(again.receipt.receiptId, result.receipts.find((r) => r.taskId === 'z-config').receiptId);

    // 同租约不同差异 → 拒绝覆盖。
    const conflict = ledger.consume({
      leaseId: leasedConfig.lease.leaseId,
      generation: leasedConfig.lease.generation,
      frozenHash,
      diffHash: sha256Text('different-diff'),
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error, 'CONSUMPTION_CONFLICT');
  });

  await test('缺少租约或账本：拒绝合并，绝不放行无回执候选', () => {
    const { base, cand, graph } = chainFixture();
    const candidate = buildCandidate({ taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'] });
    const noLease = integration.mergeCandidates({
      graph,
      candidates: [candidate],
      baselineEntries: baselineEntriesOf(base),
      ledger: makeLedger(tempDir('r11f-ledger-')),
      runId: 'run-f',
    });
    assert.equal(noLease.ok, false);
    assert.equal(noLease.blockers[0].code, integration.BLOCKER.LEASE_MISSING);

    const ledger = makeLedger(tempDir('r11f-ledger-'));
    const leased = attachLease(candidate, grantLease(ledger, { taskId: 'z-config', paths: ['z-config.js'] }), {
      frozenHash: sha256Text('f'), diffHash: candidateDiffHash(candidate), treeHash: sha256Text('t'),
    });
    const noLedger = integration.mergeCandidates({
      graph,
      candidates: [leased],
      baselineEntries: baselineEntriesOf(base),
      ledger: null,
      runId: 'run-f',
    });
    assert.equal(noLedger.ok, false);
    assert.equal(noLedger.blockers[0].code, integration.BLOCKER.LEASE_CONSUME_FAILED);
  });

  await test('合成树：按拓扑顺序落盘，最终树散列等于全量重算', () => {
    const { base, cand, graph } = chainFixture();
    const ledger = makeLedger(tempDir('r11f-ledger-'));
    const composite = tempDir('r11f-composite-');
    fs.rmSync(composite, { recursive: true, force: true });
    const compositeInit = integration.createCompositeTree({ baselineDir: base, workDir: composite });
    assert.equal(compositeInit.ok, true, JSON.stringify(compositeInit));

    const frozenHash = sha256Text('frozen-composite');
    const make = (taskId, paths, entries) => {
      const candidate = buildCandidate({ taskId, baselineDir: base, candidateDir: cand, paths, entries });
      return attachLease(candidate, grantLease(ledger, { taskId, paths }), {
        frozenHash, diffHash: candidateDiffHash(candidate), treeHash: sha256Text(`tree-${taskId}`),
      });
    };
    const config = make('z-config', ['z-config.js'], ['z-config.js']);
    const core = make('a-core', ['a-core.js'], ['a-core.js']);
    const feature = make('m-feature', ['m-feature.js', 'new-note.md'], ['m-feature.js']);

    const merged = integration.mergeCandidates({
      graph,
      candidates: [feature, config, core],
      baselineEntries: baselineEntriesOf(base),
      ledger,
      runId: 'run-f',
      stage: 'F',
      compositeDir: composite,
      candidateDirs: new Map([['z-config', cand], ['a-core', cand], ['m-feature', cand]]),
    });
    assert.equal(merged.ok, true, JSON.stringify(merged.blockers));
    assert.equal(readRel(composite, 'z-config.js'), readRel(cand, 'z-config.js'));
    assert.equal(readRel(composite, 'new-note.md'), 'added by feature\n');
    assert.equal(merged.treeHash, treeHashOf(composite));
    assert.notEqual(merged.treeHash, compositeInit.treeHash, '合成树应已变化');
  });

  // ================================================================ ④ 发布闸门
  const TREE = sha256Text('tree-freeze');
  const DIFF = sha256Text('diff-freeze');
  const REVIEW_TEXT = '独立复核：通过。\n';
  function gateFixture(overrides = {}) {
    const base = {
      expectedTreeHash: TREE,
      mergedTreeHash: TREE,
      diffHash: DIFF,
      frozenHash: TREE,
      tests: {
        ok: true,
        ran: true,
        passed: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        treeHash: TREE,
        postTreeHash: TREE,
        treeChangedDuringTest: false,
        totalSteps: 1,
        steps: [{ passed: true, exitCode: 0, signal: null, timedOut: false }],
        executedCases: ['case-alpha'],
      },
      review: {
        reportBytes: Buffer.from(REVIEW_TEXT, 'utf8'),
        digest: sha256Text(REVIEW_TEXT),
        treeHash: TREE,
        diffHash: DIFF,
        verdict: 'approved',
      },
      candidates: [{ taskId: 'task-1' }, { taskId: 'task-2' }],
      receipts: [
        { taskId: 'task-1', receiptId: 'receipt-1', frozenHash: TREE },
        { taskId: 'task-2', receiptId: 'receipt-2', frozenHash: TREE },
      ],
      requiredCases: ['case-alpha'],
    };
    return deepMerge(base, overrides);
  }

  await test('发布闸门：全部证据指向同一棵树才放行', () => {
    const result = integration.evaluateReleaseGate(gateFixture());
    assert.equal(result.releaseAllowed, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.blockers, []);
  });

  await test('发布闸门：合成树与冻结树不同 → 挡', () => {
    const result = integration.evaluateReleaseGate(gateFixture({ mergedTreeHash: sha256Text('another-tree') }));
    assert.equal(result.releaseAllowed, false);
    assert.ok(result.blockers.some((b) => b.code === integration.BLOCKER.TREE_MISMATCH));
  });

  await test('发布闸门：绿灯只对同一棵树有效（旧树测试结果不算）', () => {
    const result = integration.evaluateReleaseGate(gateFixture({
      tests: { treeHash: sha256Text('old-tree'), postTreeHash: sha256Text('old-tree') },
    }));
    assert.equal(result.releaseAllowed, false);
    assert.ok(result.blockers.some((b) => b.code === 'TEST_TREE_MISMATCH'));
  });

  await test('发布闸门：部分测试、非零退出、信号、超时一一挡住', () => {
    const partial = integration.evaluateReleaseGate(gateFixture({
      tests: { totalSteps: 3, steps: [{ passed: true, exitCode: 0 }] },
    }));
    assert.equal(partial.releaseAllowed, false);
    assert.ok(partial.blockers.some((b) => b.code === 'TESTS_PARTIAL'));

    const failed = integration.evaluateReleaseGate(gateFixture({
      tests: { passed: false, exitCode: 1, steps: [{ passed: false, exitCode: 1 }] },
    }));
    assert.equal(failed.releaseAllowed, false);
    assert.ok(failed.blockers.some((b) => b.code === 'TESTS_FAILED'));
    assert.ok(failed.blockers.some((b) => b.code === 'TEST_STEP_NONZERO_EXIT'));

    const signaled = integration.evaluateReleaseGate(gateFixture({
      tests: { passed: false, signal: 'SIGKILL', steps: [{ passed: false, exitCode: null, signal: 'SIGKILL' }] },
    }));
    assert.equal(signaled.releaseAllowed, false);
    assert.ok(signaled.blockers.some((b) => b.code === 'TEST_STEP_SIGNAL'));

    const timedOut = integration.evaluateReleaseGate(gateFixture({
      tests: { passed: false, timedOut: true, steps: [{ passed: false, exitCode: null, timedOut: true }] },
    }));
    assert.equal(timedOut.releaseAllowed, false);
    assert.ok(timedOut.blockers.some((b) => b.code === 'TEST_STEP_TIMEOUT'));

    const empty = integration.evaluateReleaseGate(gateFixture({ tests: { steps: [] } }));
    assert.equal(empty.releaseAllowed, false);
    assert.ok(empty.blockers.some((b) => b.code === 'TEST_STEPS_MISSING'));
  });

  await test('发布闸门：测试后树变化 / 未跑测试 → 挡', () => {
    const changed = integration.evaluateReleaseGate(gateFixture({
      tests: { treeChangedDuringTest: true, postTreeHash: sha256Text('post-tree') },
    }));
    assert.equal(changed.releaseAllowed, false);
    assert.ok(changed.blockers.some((b) => b.code === 'TREE_CHANGED_DURING_TEST'));

    const notRun = integration.evaluateReleaseGate(gateFixture({ tests: null }));
    assert.equal(notRun.releaseAllowed, false);
    assert.ok(notRun.blockers.some((b) => b.code === integration.BLOCKER.MISSING_TEST_EVIDENCE));
  });

  await test('发布闸门：复核报告被篡改即作废', () => {
    const tampered = integration.evaluateReleaseGate(gateFixture({
      review: { reportBytes: Buffer.from('独立复核：通过。但被人改了一个字。\n', 'utf8') },
    }));
    assert.equal(tampered.releaseAllowed, false);
    assert.ok(tampered.blockers.some((b) => b.code === integration.BLOCKER.REVIEW_TAMPERED));

    const noDigest = integration.evaluateReleaseGate(gateFixture({ review: { digest: null } }));
    assert.equal(noDigest.releaseAllowed, false);
    assert.ok(noDigest.blockers.some((b) => b.code === integration.BLOCKER.REVIEW_DIGEST_MISSING));
  });

  await test('发布闸门：复核报告绑旧树 → 挡', () => {
    const result = integration.evaluateReleaseGate(gateFixture({
      review: { treeHash: sha256Text('reviewed-old-tree') },
    }));
    assert.equal(result.releaseAllowed, false);
    assert.ok(result.blockers.some((b) => b.code === integration.BLOCKER.REVIEW_TREE_MISMATCH));
  });

  await test('发布闸门：缺消费回执 → 挡；必需用例缺失 → 挡', () => {
    const noReceipt = integration.evaluateReleaseGate(gateFixture({
      receipts: [{ taskId: 'task-1', receiptId: 'receipt-1', frozenHash: TREE }],
    }));
    assert.equal(noReceipt.releaseAllowed, false);
    assert.ok(noReceipt.blockers.some((b) => b.code === integration.BLOCKER.MISSING_CONSUMPTION_RECEIPT));

    const missingCase = integration.evaluateReleaseGate(gateFixture({ requiredCases: ['case-alpha', 'case-beta'] }));
    assert.equal(missingCase.releaseAllowed, false);
    assert.ok(missingCase.blockers.some((b) => b.code === 'REQUIRED_CASES_MISSING'));
  });

  // ================================================================ ⑤ 回退组
  await test('最小回退组：证据落点沿反向依赖边带走全部下游', () => {
    const { base, cand, graph } = chainFixture();
    const config = buildCandidate({ taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'] });
    const core = buildCandidate({ taskId: 'a-core', baselineDir: base, candidateDir: cand, paths: ['a-core.js'], entries: ['a-core.js'] });
    const feature = buildCandidate({ taskId: 'm-feature', baselineDir: base, candidateDir: cand, paths: ['m-feature.js'], entries: ['m-feature.js'] });

    // 证据落在最上游 config.js：下游 core / feature 都必须一起回退。
    const group = integration.computeRollbackGroup({
      graph,
      evidence: { paths: ['z-config.js'], acceptanceIds: ['acc-z-config'] },
      candidates: [feature, core, config],
    });
    assert.equal(group.ok, true, JSON.stringify(group));
    assert.deepEqual(group.hit, ['z-config']);
    assert.deepEqual(group.group, ['a-core', 'm-feature', 'z-config']);
    assert.ok(group.paths.includes('m-feature.js'));
  });

  await test('最小回退组：没有证据起点就退最近通过检查点', () => {
    const { base, cand, graph } = chainFixture();
    const config = buildCandidate({ taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'] });
    const group = integration.computeRollbackGroup({
      graph,
      evidence: { paths: [], acceptanceIds: [] },
      candidates: [config],
    });
    assert.equal(group.ok, false);
    assert.equal(group.error, integration.BLOCKER.NO_EVIDENCE);
    assert.equal(group.fallback, 'NEAREST_GREEN_CHECKPOINT');
  });

  // ================================================================ ⑥ 发布日志与续撤
  function publishFixture() {
    const projectDir = tempDir('r11f-publish-');
    writeFiles(projectDir, { 'a.js': 'A0\n', 'b.js': 'B0\n', 'c.js': 'C0\n' });
    const binding = makeBinding(projectDir);
    const snap = snapshotMod.createSnapshot(binding, {
      backupBaseDir: path.join(projectDir, '..', `r11f-pub-snap-${crypto.randomBytes(4).toString('hex')}`),
      runId: 'r11f-pub',
      round: 1,
      tag: 'publish',
    });
    assert.equal(snap.ok, true, `快照失败：${snap.error}`);
    return { projectDir, binding, snapshot: snap.snapshot };
  }

  function interruptedOps({ projectDir }) {
    const beforeA = hashRel(projectDir, 'a.js');
    const beforeB = hashRel(projectDir, 'b.js');
    const beforeC = hashRel(projectDir, 'c.js');
    // 模拟「已经写了一部分就崩溃」：a 改成 A1，新增 d.js，删掉 b.js。
    writeFiles(projectDir, { 'a.js': 'A1\n', 'd.js': 'D1\n' });
    fs.rmSync(path.join(projectDir, 'b.js'));
    return [
      { op: 'modify', relPath: 'a.js', beforeHash: beforeA, afterHash: hashRel(projectDir, 'a.js') },
      { op: 'add', relPath: 'd.js', beforeHash: null, afterHash: hashRel(projectDir, 'd.js') },
      { op: 'delete', relPath: 'b.js', beforeHash: beforeB, afterHash: null },
      { op: 'modify', relPath: 'c.js', beforeHash: beforeC, afterHash: sha256Text('never-applied') },
    ];
  }

  await test('发布中断续撤：只撤我确实写过的那几步，未写的原样保留', () => {
    const { projectDir, binding, snapshot } = publishFixture();
    const journal = integration.createPublishJournal({ journalPath: path.join(tempDir('r11f-journal-'), 'publish.jsonl') });
    const ops = interruptedOps({ projectDir });
    const key = 'publish-key-1';
    journal.begin({ key, baselineTreeHash: sha256Text('baseline'), finalTreeHash: sha256Text('final'), ops });

    const result = integration.resumeInterruptedPublish({ binding, journal, key, baselineSnapshot: snapshot });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.resumed, true);
    assert.deepEqual(result.reverted.sort(), ['a.js', 'b.js', 'd.js']);
    assert.deepEqual(result.pending, ['c.js']);
    assert.equal(readRel(projectDir, 'a.js'), 'A0\n');
    assert.equal(readRel(projectDir, 'b.js'), 'B0\n');
    assert.equal(existsRel(projectDir, 'd.js'), false);
    assert.equal(readRel(projectDir, 'c.js'), 'C0\n', '没写过的文件不该被碰');
    assert.equal(journal.latest(key).phase, integration.PUBLISH_PHASES.ROLLED_BACK);
  });

  await test('发布中断续撤：遇到外部编辑锁定发布，一个字节都不覆盖', () => {
    const { projectDir, binding, snapshot } = publishFixture();
    const journal = integration.createPublishJournal({ journalPath: path.join(tempDir('r11f-journal-'), 'publish.jsonl') });
    const ops = interruptedOps({ projectDir });
    const key = 'publish-key-2';
    journal.begin({ key, baselineTreeHash: sha256Text('baseline'), finalTreeHash: sha256Text('final'), ops });
    // 老板在中断期间手改了被写过的那份文件。
    writeFiles(projectDir, { 'a.js': 'BOSS EDIT\n' });

    const result = integration.resumeInterruptedPublish({ binding, journal, key, baselineSnapshot: snapshot });
    assert.equal(result.ok, false);
    assert.equal(result.error, integration.BLOCKER.EXTERNAL_EDIT_CONFLICT);
    assert.equal(result.locked, true);
    assert.equal(readRel(projectDir, 'a.js'), 'BOSS EDIT\n', '外部编辑必须原样保留');
    assert.equal(readRel(projectDir, 'd.js'), 'D1\n', '锁定时不得做部分撤销');
    assert.equal(existsRel(projectDir, 'b.js'), false);
    assert.equal(journal.latest(key).phase, integration.PUBLISH_PHASES.ABORTED);
  });

  await test('发布中断续撤：已完成的发布重放不重复撤销', () => {
    const { projectDir, binding, snapshot } = publishFixture();
    const journal = integration.createPublishJournal({ journalPath: path.join(tempDir('r11f-journal-'), 'publish.jsonl') });
    const key = 'publish-key-3';
    journal.begin({
      key,
      baselineTreeHash: sha256Text('baseline'),
      finalTreeHash: sha256Text('final'),
      ops: [{ op: 'modify', relPath: 'a.js', beforeHash: hashRel(projectDir, 'a.js'), afterHash: sha256Text('x') }],
    });
    const receipt = { receiptId: 'receipt-ok', treeHash: sha256Text('final') };
    journal.complete({ key, receipt });

    const result = integration.resumeInterruptedPublish({ binding, journal, key, baselineSnapshot: snapshot });
    assert.equal(result.ok, true);
    assert.equal(result.duplicate, true);
    assert.equal(result.receipt.receiptId, 'receipt-ok');
    assert.equal(readRel(projectDir, 'a.js'), 'A0\n');
  });

  // ================================================================ ⑦ 单飞发布
  await test('单飞发布：两窗同时触发只真正发布一次，另一窗拿同一张回执', async () => {
    const dir = tempDir('r11f-single-flight-');
    const coordinatorA = integration.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 2000,
      waitIntervalMs: 5,
    });
    const coordinatorB = integration.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 2000,
      waitIntervalMs: 5,
    });
    let applyCalls = 0;
    const key = 'same-publish-key';
    const ops = [{ op: 'add', relPath: 'out.txt', beforeHash: null, afterHash: sha256Text('out') }];
    const apply = async ({ journal }) => {
      applyCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: true, receipt: { receiptId: 'receipt-single', publishId: journal.latest(key).publishId, treeHash: sha256Text('final-tree') } };
    };

    const [a, b] = await Promise.all([
      coordinatorA.publishOnce({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('final-tree'), ops, apply }),
      coordinatorB.publishOnce({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('final-tree'), ops, apply }),
    ]);
    assert.equal(applyCalls, 1, '只能有一个窗口真正发布');
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(a.receipt.receiptId, 'receipt-single');
    assert.equal(b.receipt.receiptId, 'receipt-single');
    assert.deepEqual([a.published, b.published].sort(), [false, true]);
    assert.equal(coordinatorA.state(key).phase, integration.PUBLISH_PHASES.COMPLETED);

    // 第三次点：直接重放回执，不再执行 apply。
    const c = await coordinatorA.publishOnce({ key, ops, apply });
    assert.equal(c.duplicate, true);
    assert.equal(applyCalls, 1);
  });

  // ================================================================ ⑧ 发布操作清单（与 qoder-writer 对齐）
  await test('发布操作清单：added+modified 在前、deleted 在后，前后哈希齐全', () => {
    const projectDir = tempDir('r11f-ops-');
    writeFiles(projectDir, { 'keep.js': 'k\n', 'gone.js': 'g\n', 'edit.js': 'e1\n' });
    const binding = makeBinding(projectDir);
    const snap = snapshotMod.createSnapshot(binding, {
      backupBaseDir: path.join(projectDir, '..', `r11f-ops-snap-${crypto.randomBytes(4).toString('hex')}`),
      runId: 'r11f-ops',
      round: 1,
      tag: 'ops',
    });
    assert.equal(snap.ok, true);
    const staging = path.join(tempDir('r11f-staging-'), 'frozen');
    const frozen = makeFrozen(staging, { 'keep.js': 'k\n', 'edit.js': 'e2\n', 'new.js': 'n\n' });
    const described = qoderWriter.describePublishOperations({ frozen, baselineSnapshot: snap.snapshot });
    assert.equal(described.ok, true, JSON.stringify(described));
    assert.deepEqual(described.ops.map((op) => `${op.op}:${op.relPath}`), [
      'add:new.js',
      'modify:edit.js',
      'delete:gone.js',
    ]);
    assert.equal(described.ops[0].beforeHash, null);
    assert.equal(described.ops[0].afterHash, sha256(fs.readFileSync(path.join(staging, 'new.js'))));
    assert.equal(described.ops[1].beforeHash, hashRel(projectDir, 'edit.js'));
    assert.equal(described.ops[1].afterHash, sha256(fs.readFileSync(path.join(staging, 'edit.js'))));
    assert.equal(described.ops[2].beforeHash, hashRel(projectDir, 'gone.js'));
    assert.equal(described.ops[2].afterHash, null);
  });

  // ================================================================ ⑧b 既有日志记录的重发拦截
  function coordinatorAt(dir, extra = {}) {
    return integration.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 300,
      waitIntervalMs: 5,
      ...extra,
    });
  }

  const lockOps = [{ op: 'add', relPath: 'x.txt', beforeHash: null, afterHash: sha256Text('x') }];

  function seedRecord(coordinator, key, ops = lockOps) {
    return coordinator.journal.begin({
      key,
      baselineTreeHash: sha256Text('baseline'),
      finalTreeHash: sha256Text('final'),
      ops,
    });
  }

  await test('publishOnce：applying（崩溃遗留）返回 RESUME_REQUIRED，applyCalls 必须为 0', async () => {
    const dir = tempDir('r11f-block-applying-');
    const coordinator = coordinatorAt(dir);
    const key = 'crash-key';
    seedRecord(coordinator, key); // 停在中途，没有 complete / abort

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key,
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'should-not-happen' } }; },
    });
    assert.equal(applyCalls, 0, '崩溃遗留的 applying 绝不能被盲目重发');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RESUME_REQUIRED');
    assert.equal(result.published, false);
    assert.equal(coordinator.journal.latest(key).phase, integration.PUBLISH_PHASES.APPLYING, '日志不该被改动');
  });

  await test('publishOnce：aborted + EXTERNAL_EDIT_CONFLICT 锁定后返回 PUBLISH_LOCKED，applyCalls 必须为 0', async () => {
    const dir = tempDir('r11f-block-locked-');
    const coordinator = coordinatorAt(dir);
    const key = 'locked-key';
    seedRecord(coordinator, key);
    coordinator.journal.abort({ key, reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT, detail: '老板手改过文件' });

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key,
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'should-not-happen' } }; },
    });
    assert.equal(applyCalls, 0, '锁定发布后绝不能再调 apply');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PUBLISH_LOCKED');
    assert.equal(result.locked, true, '锁定标志必须带回给调用方');
    assert.equal(coordinator.journal.latest(key).phase, integration.PUBLISH_PHASES.ABORTED);
  });

  await test('publishOnce：普通 aborted 也不盲目重发（PUBLISH_ABORTED）', async () => {
    const dir = tempDir('r11f-block-aborted-');
    const coordinator = coordinatorAt(dir);
    const key = 'aborted-key';
    seedRecord(coordinator, key);
    coordinator.journal.abort({ key, reason: 'APPLY_FAILED', detail: '写盘失败' });

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key,
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PUBLISH_ABORTED');
  });

  await test('publishOnce：rolled_back 之后同 key 可以正常再发一次', async () => {
    const dir = tempDir('r11f-block-rolledback-');
    const coordinator = coordinatorAt(dir);
    const key = 'rolledback-key';
    seedRecord(coordinator, key);
    coordinator.journal.markRolledBack({ key, reverted: ['x.txt'], pending: [], externalEdits: [] });
    assert.equal(coordinator.journal.latest(key).phase, integration.PUBLISH_PHASES.ROLLED_BACK);

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key,
      ops: lockOps,
      apply: async () => {
        applyCalls += 1;
        return { ok: true, receipt: { receiptId: 'receipt-after-rollback', treeHash: sha256Text('final') } };
      },
    });
    assert.equal(applyCalls, 1, '撤销干净后允许重新发布一次');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.published, true);
    assert.equal(result.receipt.receiptId, 'receipt-after-rollback');
    assert.equal(coordinator.journal.latest(key).phase, integration.PUBLISH_PHASES.COMPLETED);

    // 再点一次：completed 短路，仍然不调 apply。
    const again = await coordinator.publishOnce({ key, ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true }; } });
    assert.equal(applyCalls, 1);
    assert.equal(again.duplicate, true);
  });

  await test('publishOnce：锁被另一个窗口占着时，遇到 locked 记录也不会重发', async () => {
    const dir = tempDir('r11f-block-lockfile-');
    const coordinator = coordinatorAt(dir);
    const key = 'locked-with-lockfile';
    seedRecord(coordinator, key);
    coordinator.journal.abort({ key, reason: 'EXTERNAL_EDIT_CONFLICT' });
    // 伪造另一个窗口正持锁。
    fs.writeFileSync(path.join(dir, 'publish.lock'), JSON.stringify({ pid: 99999 }));

    let applyCalls = 0;
    const result = await coordinator.publishOnce({ key, ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true }; } });
    assert.equal(applyCalls, 0);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PUBLISH_LOCKED');
  });

  // ================================================================ ⑧c 绑定级锁定与显式解锁
  function lockedJournal(dir, lockKey = 'key-a') {
    const coordinator = coordinatorAt(dir);
    seedRecord(coordinator, lockKey);
    coordinator.journal.abort({ key: lockKey, reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT, detail: '老板手改过文件' });
    return coordinator;
  }

  await test('BINDING 级：key A 锁定后换 key B 也不能发（BINDING_LOCKED、applyCalls 0）', async () => {
    const dir = tempDir('r11fg-binding-locked-');
    const coordinator = lockedJournal(dir, 'key-a');

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'key-b',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'should-not-happen' } }; },
    });
    assert.equal(applyCalls, 0, '绑定已锁，换 key 也不许调 apply');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BINDING_LOCKED');
    assert.equal(result.locked, true);
    assert.deepEqual(result.lockedKeys, ['key-a']);
    assert.equal(coordinator.journal.latest('key-b'), null, '被挡下的发布不能在日志里留记录');
    assert.equal(coordinator.journal.latest('key-a').phase, integration.PUBLISH_PHASES.ABORTED, '锁定记录本身不该被动');
  });

  await test('BINDING 级：别的 key 停在 applying 时也 RESUME_REQUIRED、applyCalls 0', async () => {
    const dir = tempDir('r11fg-binding-applying-');
    const coordinator = coordinatorAt(dir);
    seedRecord(coordinator, 'crash-key'); // 只 begin，不 complete / abort

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'fresh-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0, '绑定里还有没对账的中途发布，不许另起一单');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RESUME_REQUIRED');
    assert.deepEqual(result.applyingKeys, ['crash-key']);
    assert.equal(coordinator.journal.latest('fresh-key'), null);
  });

  await test('抢锁后二次检查：拿锁瞬间注入 applying → RESUME_REQUIRED、applyCalls 0、锁已释放', async () => {
    const dir = tempDir('r11fg-post-applying-');
    let coordinator = null;
    let injected = false;
    const now = () => {
      if (!injected) {
        injected = true;
        seedRecord(coordinator, 'crash-injected');
      }
      return Date.now();
    };
    coordinator = coordinatorAt(dir, { now });

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'mine',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(injected, true, '夹具必须在拿锁时才注入，才能证明是抢锁后的二次检查挡住的');
    assert.equal(applyCalls, 0, '抢锁后重读发现 applying，必须停手');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RESUME_REQUIRED');
    assert.equal(fs.existsSync(path.join(dir, 'publish.lock')), false, '被挡下也要释放锁');
    assert.equal(coordinator.journal.latest('mine'), null);
  });

  await test('抢锁后二次检查：拿锁瞬间注入别的 key 锁定 → BINDING_LOCKED、applyCalls 0、锁已释放', async () => {
    const dir = tempDir('r11fg-post-locked-');
    let coordinator = null;
    let injected = false;
    const now = () => {
      if (!injected) {
        injected = true;
        seedRecord(coordinator, 'ghost');
        coordinator.journal.abort({ key: 'ghost', reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT });
      }
      return Date.now();
    };
    coordinator = coordinatorAt(dir, { now });

    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'mine',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(injected, true);
    assert.equal(applyCalls, 0);
    assert.equal(result.code, 'BINDING_LOCKED');
    assert.deepEqual(result.lockedKeys, ['ghost']);
    assert.equal(fs.existsSync(path.join(dir, 'publish.lock')), false);
  });

  await test('unlockBinding：非 owner 一律被拒，日志不新增记录', async () => {
    const dir = tempDir('r11fg-unlock-forbidden-');
    const coordinator = lockedJournal(dir);
    const before = coordinator.journal.records().length;

    for (const actor of ['worker', 'qoder', 'assistant', undefined, null, 'OWNER']) {
      const denied = integration.unlockBinding({ journal: coordinator.journal, actor, reason: '我想发' });
      assert.equal(denied.ok, false, `actor=${actor} 不该能解锁`);
      assert.equal(denied.code, integration.BLOCKER.UNLOCK_FORBIDDEN);
    }
    assert.equal(coordinator.journal.records().length, before, '被拒的解锁不能写日志');
    assert.equal(integration.scanBindingState(coordinator.journal).locked.length, 1, '锁还在');
  });

  await test('unlockBinding：owner 不写原因也解不开（UNLOCK_REASON_REQUIRED）', async () => {
    const dir = tempDir('r11fg-unlock-reason-');
    const coordinator = lockedJournal(dir);
    for (const reason of [undefined, null, '', '   ']) {
      const denied = integration.unlockBinding({ journal: coordinator.journal, actor: 'owner', reason });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, integration.BLOCKER.UNLOCK_REASON_REQUIRED);
    }
    assert.equal(integration.scanBindingState(coordinator.journal).locked.length, 1);
  });

  await test('unlockBinding：owner 解锁后 key B 可发一次，key A 自己仍需新 key', async () => {
    const dir = tempDir('r11fg-unlock-owner-');
    const coordinator = lockedJournal(dir, 'key-a');

    const unlocked = integration.unlockBinding({
      journal: coordinator.journal,
      actor: 'owner',
      reason: '老板确认 A 的冲突已手工处理',
      lockPath: path.join(dir, 'publish.lock'),
    });
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    assert.deepEqual(unlocked.clearedKeys, ['key-a']);
    const unlockRecord = coordinator.journal.records().pop();
    assert.equal(unlockRecord.phase, integration.PUBLISH_PHASES.UNLOCKED);
    assert.equal(unlockRecord.actor, 'owner');
    assert.equal(unlockRecord.reason, '老板确认 A 的冲突已手工处理');
    assert.equal(integration.scanBindingState(coordinator.journal).locked.length, 0, '解锁后绑定不再算锁定');

    let applyCalls = 0;
    const published = await coordinator.publishOnce({
      key: 'key-b',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'receipt-b', treeHash: sha256Text('final') } }; },
    });
    assert.equal(published.ok, true, JSON.stringify(published));
    assert.equal(published.published, true);
    assert.equal(applyCalls, 1);

    // 再点一次 key B：幂等重放，不调 apply。
    const again = await coordinator.publishOnce({ key: 'key-b', ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true }; } });
    assert.equal(again.duplicate, true);
    assert.equal(applyCalls, 1);

    // key A 自己的记录仍然是被锁定的那次失败发布，必须换新 key 才能重来。
    const retryA = await coordinator.publishOnce({ key: 'key-a', ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true }; } });
    assert.equal(retryA.ok, false);
    assert.equal(retryA.code, 'PUBLISH_LOCKED');
    assert.equal(applyCalls, 1);
  });

  await test('unlockBinding：没有锁定时 NOTHING_TO_UNLOCK', async () => {
    const dir = tempDir('r11fg-unlock-nothing-');
    const coordinator = coordinatorAt(dir);
    seedRecord(coordinator, 'fine-key');
    coordinator.journal.complete({ key: 'fine-key', receipt: { receiptId: 'r' } });
    const result = integration.unlockBinding({
      journal: coordinator.journal,
      actor: 'owner',
      reason: '顺手解一下',
      lockPath: path.join(dir, 'publish.lock'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, integration.BLOCKER.NOTHING_TO_UNLOCK);
  });

  // ================================================================ ⑧d 写入能力收口、解锁串行、保留 key（R11-FH）
  await test('journal 层：经 journal 直接传 worker / 缺原因解锁一律被拒，日志字节不变', () => {
    const dir = tempDir('r11fh-journal-unlock-');
    const coordinator = lockedJournal(dir, 'key-a');
    const journalPath = path.join(dir, 'journal.jsonl');
    const before = fs.readFileSync(journalPath);

    assert.throws(
      () => coordinator.journal.unlock({ actor: 'worker', reason: '我想发' }),
      (err) => err && err.code === integration.BLOCKER.UNLOCK_FORBIDDEN,
      'unlock 自己必须校验 owner，不能靠 unlockBinding',
    );
    assert.throws(
      () => coordinator.journal.unlock({ actor: 'owner' }),
      (err) => err && err.code === integration.BLOCKER.UNLOCK_REASON_REQUIRED,
    );
    assert.throws(
      () => coordinator.journal.unlock({ actor: 'owner', reason: '   ' }),
      (err) => err && err.code === integration.BLOCKER.UNLOCK_REASON_REQUIRED,
    );
    assert.deepEqual(fs.readFileSync(journalPath), before, '被拒的解锁不能改动日志一个字节');
    assert.deepEqual(integration.scanBindingState(coordinator.journal).locked, ['key-a']);
  });

  await test('apply 只拿到只读视图：读得到状态，摸不到 begin/complete/abort/unlock', async () => {
    const dir = tempDir('r11fh-readonly-');
    const coordinator = coordinatorAt(dir);
    const key = 'key-ro';

    let seen = null;
    let recordPublishId = null;
    const result = await coordinator.publishOnce({
      key,
      ops: lockOps,
      apply: async ({ journal }) => {
        seen = journal;
        recordPublishId = journal.latest(key).publishId;
        return { ok: true, receipt: { receiptId: 'receipt-ro', publishId: journal.latest(key).publishId } };
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(typeof seen.latest, 'function', '只读视图仍要能读状态');
    assert.equal(typeof seen.records, 'function');
    assert.equal(typeof recordPublishId, 'string');
    for (const fn of ['begin', 'complete', 'abort', 'unlock', 'markRolledBack', 'handoff']) {
      assert.equal(seen[fn], undefined, `交给 apply 的 journal 不许带 ${fn}`);
    }
    assert.equal(Object.isFrozen(seen), true);
    assert.equal(typeof coordinator.journal.begin, 'function', '真正的 journal 仍然完整');
  });

  await test('解锁与追加之间插入的新冲突：没被点名的锁定仍锁，后续发布 applyCalls 0', async () => {
    const dir = tempDir('r11fh-unlock-race-');
    const journalPath = path.join(dir, 'journal.jsonl');
    const lockPath = path.join(dir, 'publish.lock');
    let coordinator = null;
    let injected = false;
    let lockNowCalls = 0;

    // 只在「锁已经在我手里」的 now() 调用里注入：第 1 次是 claimLock 写锁文件，第 2 次是 journal.unlock 追加记录。
    const now = () => {
      if (fs.existsSync(lockPath)) {
        lockNowCalls += 1;
        if (lockNowCalls === 2 && !injected) {
          injected = true;
          const rival = integration.createPublishJournal({ journalPath, now: Date.now });
          rival.begin({ key: 'late-key', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
          rival.abort({ key: 'late-key', reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT });
        }
      }
      return Date.now();
    };
    coordinator = coordinatorAt(dir, { now });
    seedRecord(coordinator, 'key-a');
    coordinator.journal.abort({ key: 'key-a', reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT });

    const unlocked = await coordinator.unlock({ actor: 'owner', reason: '老板确认 key-a 的冲突已手工处理' });
    assert.equal(injected, true, '夹具必须在扫完之后、追加之前注入，才能证明是按身份核对而不是按位置');
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    assert.deepEqual(unlocked.clearedKeys, ['key-a'], '回执只许点名扫描时看见的那条锁定');

    const state = integration.scanBindingState(coordinator.journal);
    assert.deepEqual(state.locked, ['late-key'], '扫描之后新写的冲突没被点名，必须仍然锁着');
    assert.equal(fs.existsSync(lockPath), false, '解锁结束要释放锁');

    let applyCalls = 0;
    const blocked = await coordinator.publishOnce({
      key: 'key-c',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0, '误清掉的新冲突会让这里发出去');
    assert.equal(blocked.code, 'BINDING_LOCKED');
    assert.deepEqual(blocked.lockedKeys, ['late-key']);
  });

  await test('保留 key：@binding 及任何 @ 前缀都不能当发布 key 用', async () => {
    const dir = tempDir('r11fh-reserved-');
    const coordinator = coordinatorAt(dir);
    let applyCalls = 0;
    for (const key of ['@binding', '@own', '@binding.unlock']) {
      const denied = await coordinator.publishOnce({
        key,
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, integration.BLOCKER.RESERVED_KEY);
      assert.throws(
        () => coordinator.journal.begin({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps }),
        (err) => err && err.code === integration.BLOCKER.RESERVED_KEY,
        'journal.begin 自己也要挡，不能只靠协调器',
      );
    }
    assert.equal(applyCalls, 0);
    assert.equal(coordinator.journal.latest('@binding'), null, '保留命名空间里不许出现普通发布记录');
  });

  await test('协调器解锁：与发布同一把锁内完成，owner 解锁后 key B 可发一次', async () => {
    const dir = tempDir('r11fh-unlock-inlock-');
    const coordinator = lockedJournal(dir, 'key-a');

    const denied = await coordinator.unlock({ actor: 'worker', reason: '我想发' });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, integration.BLOCKER.UNLOCK_FORBIDDEN);
    assert.equal(fs.existsSync(path.join(dir, 'publish.lock')), false, '被拒也要放锁');

    const unlocked = await coordinator.unlock({ actor: 'owner', reason: '老板确认 A 的冲突已处理' });
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    assert.deepEqual(unlocked.clearedKeys, ['key-a']);
    assert.deepEqual(integration.scanBindingState(coordinator.journal).locked, []);

    let applyCalls = 0;
    const published = await coordinator.publishOnce({
      key: 'key-b',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'receipt-b' } }; },
    });
    assert.equal(published.published, true, JSON.stringify(published));
    assert.equal(applyCalls, 1);
  });

  // ================================================================ ⑧e key 类型、lockId 唯一、锁路径显式（R11-FI）
  await test('同 key 同参数重发的新冲突：旧解锁只放行旧锁定（lockId 精确匹配）', async () => {
    const dir = tempDir('r11fi-lockid-');
    const coordinator = coordinatorAt(dir);
    const key = 'retry-key';
    const conflict = async () => ({ ok: false, code: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    await coordinator.publishOnce({ key, ops: lockOps, apply: conflict });
    const before = coordinator.journal.latest(key);
    assert.equal(before.phase, integration.PUBLISH_PHASES.ABORTED);
    const firstLockId = before.lockId;
    assert.equal(typeof firstLockId, 'string', '锁定记录必须带自己的 lockId');

    const unlocked = await coordinator.unlock({ actor: 'owner', reason: '老板确认这次冲突已手工处理' });
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    assert.deepEqual(unlocked.clearedLocks.map((item) => item.lockId), [firstLockId]);

    // 同参数重发：publishId 会撞（按 key+基线+终态+op 数算），lockId 必须不撞。
    coordinator.journal.markRolledBack({ key });
    await coordinator.publishOnce({ key, ops: lockOps, apply: conflict });
    const second = coordinator.journal.latest(key);
    assert.equal(second.publishId, before.publishId, '夹具前提：同参数重发的 publishId 本来就相同');
    assert.notEqual(second.lockId, firstLockId, '新冲突必须拿到新的 lockId');

    let otherApply = 0;
    const blocked = await coordinator.publishOnce({
      key: 'other-key',
      ops: lockOps,
      apply: async () => { otherApply += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(otherApply, 0, '旧解锁不能顺手放行同 publishId 的新冲突');
    assert.equal(blocked.code, 'BINDING_LOCKED');
    assert.deepEqual(blocked.lockedKeys, [key]);
  });

  await test('key 只认非空字符串：数字 / null / 空串 / 纯空白全被拒，日志字节不变', async () => {
    const dir = tempDir('r11fi-keytype-');
    const coordinator = coordinatorAt(dir);
    const journalPath = path.join(dir, 'journal.jsonl');
    const readBytes = () => (fs.existsSync(journalPath) ? fs.readFileSync(journalPath) : null);
    const before = readBytes();

    let applyCalls = 0;
    for (const key of [42, null, undefined, '', '   ', 0]) {
      const denied = await coordinator.publishOnce({
        key,
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(denied.ok, false, `key=${String(key)} 不该能发布`);
      assert.equal(denied.code, integration.BLOCKER.INVALID_KEY);
      assert.throws(
        () => coordinator.journal.begin({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps }),
        (err) => err && err.code === integration.BLOCKER.INVALID_KEY,
        'journal.begin 自己也要挡',
      );
    }
    assert.equal(applyCalls, 0);
    assert.deepEqual(readBytes(), before, '被拒的 key 不许往日志里留任何字节');
  });

  await test('历史里的数字 key 记录 fail-closed：不认识也当锁定，后续发布 applyCalls 0', async () => {
    const dir = tempDir('r11fi-legacy-numeric-');
    const coordinator = coordinatorAt(dir);
    const journalPath = path.join(dir, 'journal.jsonl');
    fs.appendFileSync(journalPath, `${JSON.stringify({
      version: 1,
      journalFormatVersion: integration.JOURNAL_FORMAT_VERSION,
      revision: 0,
      updatedAt: Date.now(),
      key: 42,
      publishId: 'pub-legacy',
      phase: integration.PUBLISH_PHASES.ABORTED,
      locked: true,
      reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT,
    })}\n`);

    const state = integration.scanBindingState(coordinator.journal);
    assert.deepEqual(state.locked, ['42'], '数字 key 的锁定不许被扫描跳过');
    assert.deepEqual(state.unknownKeys, ['42']);

    let applyCalls = 0;
    const blocked = await coordinator.publishOnce({
      key: 'normal-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0);
    assert.equal(blocked.code, 'BINDING_LOCKED');
    assert.deepEqual(blocked.lockedKeys, ['42']);
  });

  await test('旧版数字 key 冲突：字符串 "42" 也发不出去，标签只做诊断（R11-FI P1）', async () => {
    const dir = tempDir('r11fi-numeric-alias-');
    const coordinator = coordinatorAt(dir);
    const journalPath = path.join(dir, 'journal.jsonl');
    fs.appendFileSync(journalPath, `${JSON.stringify({
      version: 1,
      journalFormatVersion: integration.JOURNAL_FORMAT_VERSION,
      revision: 0,
      updatedAt: Date.now(),
      key: 42,
      publishId: 'pub-legacy',
      phase: integration.PUBLISH_PHASES.ABORTED,
      locked: true,
      reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT,
    })}\n`);

    const state = integration.scanBindingState(coordinator.journal);
    assert.deepEqual(state.unknownKeys, ['42']);
    assert.deepEqual(state.locked, ['42']);
    assert.equal(state.unknownLocks.length, 1);
    assert.equal(state.unknownLocks[0].key, null, '未知 key 的锁定不许把诊断标签当 key 用');
    assert.equal(state.unknownLocks[0].keyType, 'number');
    assert.equal(state.unknownLocks[0].lockId, null);

    // 洞就开在「标签 === 当前 key」：字符串 "42" 与数字 42 的标签同名，一个都不能发。
    for (const key of ['42', 'normal-key']) {
      let applyCalls = 0;
      const blocked = await coordinator.publishOnce({
        key,
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(applyCalls, 0, `key=${key} 不许发出去`);
      assert.equal(blocked.published, false, `key=${key} 不许报成功`);
      assert.equal(blocked.code, 'BINDING_LOCKED', JSON.stringify(blocked));
      assert.deepEqual(blocked.lockedKeys, ['42']);
    }

    // 未知 key 的锁定解不开：解锁只能要求人工迁移，不许报 ok、不许写日志。
    const before = fs.readFileSync(journalPath);
    const denied = await coordinator.unlock({ actor: 'owner', reason: '老板确认 42 的冲突已处理' });
    assert.equal(denied.ok, false, JSON.stringify(denied));
    assert.equal(denied.code, integration.BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION);
    assert.deepEqual(denied.lockedKeys, ['42']);
    assert.deepEqual(fs.readFileSync(journalPath), before, '解不开的解锁不许留记录');
  });

  await test('旧版 0 / false / null / 空串 key 冲突：都按未知锁定阻断所有 key', async () => {
    const cases = [
      { legacyKey: 0, label: '0' },
      { legacyKey: false, label: 'false' },
      { legacyKey: null, label: 'null' },
      { legacyKey: '', label: '""' },
    ];
    for (const { legacyKey, label } of cases) {
      const dir = tempDir('r11fi-legacy-falsy-');
      const coordinator = coordinatorAt(dir);
      fs.appendFileSync(path.join(dir, 'journal.jsonl'), `${JSON.stringify({
        version: 1,
        journalFormatVersion: integration.JOURNAL_FORMAT_VERSION,
        revision: 0,
        updatedAt: Date.now(),
        key: legacyKey,
        publishId: `pub-legacy-${label}`,
        phase: integration.PUBLISH_PHASES.ABORTED,
        locked: true,
        reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT,
      })}\n`);

      const state = integration.scanBindingState(coordinator.journal);
      assert.deepEqual(state.unknownKeys, [label], `key=${label} 必须被扫描看见（读取层不许按真值丢）`);
      assert.deepEqual(state.locked, [label]);
      assert.equal(state.locks.length, 1, `key=${label} 必须算一条锁定`);

      let applyCalls = 0;
      const blocked = await coordinator.publishOnce({
        key: label,
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(applyCalls, 0, `key=${label} 不许发出去`);
      assert.equal(blocked.code, 'BINDING_LOCKED', `${label}: ${JSON.stringify(blocked)}`);
    }
  });

  await test('无 lockId 的旧锁定：unlock 返回 LEGACY_LOCK_NEEDS_MIGRATION，不写日志也不报成功', async () => {
    const dir = tempDir('r11fi-legacy-lockid-');
    const coordinator = coordinatorAt(dir);
    const journalPath = path.join(dir, 'journal.jsonl');
    fs.appendFileSync(journalPath, `${JSON.stringify({
      version: 1,
      journalFormatVersion: integration.JOURNAL_FORMAT_VERSION,
      revision: 0,
      updatedAt: Date.now(),
      key: 'old-key',
      publishId: 'pub-old',
      phase: integration.PUBLISH_PHASES.ABORTED,
      locked: true,
      reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT,
    })}\n`);
    const before = fs.readFileSync(journalPath);

    const state = integration.scanBindingState(coordinator.journal);
    assert.deepEqual(state.locks.map((item) => item.lockId), [null], '夹具前提：这条旧锁定没有 lockId');

    for (const call of [
      () => coordinator.unlock({ actor: 'owner', reason: '老板确认 old-key 的冲突已处理' }),
      () => integration.unlockBinding({
        journal: coordinator.journal,
        actor: 'owner',
        reason: '老板确认 old-key 的冲突已处理',
        lockPath: path.join(dir, 'publish.lock'),
      }),
    ]) {
      const denied = await call();
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.code, integration.BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION);
      assert.deepEqual(denied.lockedKeys, ['old-key']);
      assert.equal(typeof denied.detail, 'string');
      assert.deepEqual(fs.readFileSync(journalPath), before, '解不开就别写日志');
    }

    // 闸门仍然锁着：正是「ok:true 但没解开」要消失的证据。
    assert.deepEqual(integration.scanBindingState(coordinator.journal).locked, ['old-key']);
    let applyCalls = 0;
    const blocked = await coordinator.publishOnce({
      key: 'other-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0);
    assert.equal(blocked.code, 'BINDING_LOCKED');
  });

  await test('入口类型边界：纯空白路径、Symbol / 无原型对象都不再抛原生异常', async () => {
    const dir = tempDir('r11fi-entry-safe-');
    const journalPath = path.join(dir, 'journal.jsonl');
    const lockPath = path.join(dir, 'publish.lock');

    // 纯空白 lockPath / journalPath 看起来像路径，其实不是：构造期就带 code 拒掉。
    for (const blank of ['   ', '\t\n ']) {
      assert.throws(
        () => integration.createPublishCoordinator({ journalPath, lockPath: blank }),
        (err) => err && err.code === integration.BLOCKER.LOCK_PATH_REQUIRED,
        `lockPath=${JSON.stringify(blank)} 必须在构造期拒绝`,
      );
      assert.throws(
        () => integration.createPublishCoordinator({ journalPath: blank, lockPath }),
        (err) => err && err.code === integration.BLOCKER.LOCK_PATH_REQUIRED,
      );
    }
    assert.equal(fs.existsSync(journalPath), false, '被拒的构造不许顺手建日志');

    const coordinator = lockedJournal(dir, 'key-a');
    const before = fs.readFileSync(journalPath);
    const nullProto = Object.create(null);

    // actor 不是 owner：一律拒绝码，消息里的 actor 用安全文本，Symbol 不许把入口打成 TypeError。
    for (const actor of [Symbol('owner'), nullProto, 0, ['owner']]) {
      const actorLabel = typeof actor === 'symbol' ? actor.toString() : typeof actor === 'object' ? JSON.stringify(Object.keys(actor)) : String(actor);
      const denied = await coordinator.unlock({ actor, reason: '老板确认' });
      assert.equal(denied.ok, false, `actor=${actorLabel} 不该能解锁`);
      assert.equal(denied.code, integration.BLOCKER.UNLOCK_FORBIDDEN);
      assert.equal(typeof denied.detail, 'string');
    }
    for (const reason of [Symbol('reason'), nullProto, 42]) {
      const denied = await coordinator.unlock({ actor: 'owner', reason });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, integration.BLOCKER.UNLOCK_REASON_REQUIRED);
    }
    // 底层 journal 自己也不能抛原生 TypeError。
    assert.throws(
      () => coordinator.journal.unlock({ actor: Symbol('owner'), reason: '老板确认' }),
      (err) => err && err.code === integration.BLOCKER.UNLOCK_FORBIDDEN,
    );
    const symbolActor = integration.unlockBinding({
      journal: coordinator.journal, actor: Symbol('owner'), reason: '老板确认', lockPath,
    });
    assert.equal(symbolActor.ok, false);
    assert.equal(symbolActor.code, integration.BLOCKER.UNLOCK_FORBIDDEN);
    assert.deepEqual(fs.readFileSync(journalPath), before, '全程不许留下半条记录');

    // 自由文本字段：无原型对象 / Symbol 也要能落盘，不许整条发布写坏。
    const freeText = coordinatorAt(tempDir('r11fi-entry-text-'));
    seedRecord(freeText, 'free-text-key');
    const aborted = freeText.journal.abort({ key: 'free-text-key', reason: nullProto, detail: Symbol('detail') });
    assert.equal(aborted.phase, integration.PUBLISH_PHASES.ABORTED);
    assert.equal(aborted.reason, '[object Object]');
    assert.equal(aborted.detail, 'Symbol(detail)');
  });

  await test('unlockBinding 缺 lockPath 直接拒（LOCK_PATH_REQUIRED），日志不动', async () => {
    const dir = tempDir('r11fi-lockpath-');
    const coordinator = lockedJournal(dir, 'key-a');
    const journalPath = path.join(dir, 'journal.jsonl');
    const before = fs.readFileSync(journalPath);

    for (const lockPath of [undefined, null, '', '   ', 42]) {
      const denied = integration.unlockBinding({ journal: coordinator.journal, actor: 'owner', reason: '想解开', lockPath });
      assert.equal(denied.ok, false, `lockPath=${String(lockPath)} 不该能解锁`);
      assert.equal(denied.code, integration.BLOCKER.LOCK_PATH_REQUIRED);
    }
    assert.deepEqual(fs.readFileSync(journalPath), before);
    assert.deepEqual(integration.scanBindingState(coordinator.journal).locked, ['key-a']);

    // 给了同一把锁才允许。
    const ok = integration.unlockBinding({
      journal: coordinator.journal,
      actor: 'owner',
      reason: '老板确认',
      lockPath: path.join(dir, 'publish.lock'),
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });

  await test('入口类型边界：key / lockPath / 协调器参数都在写日志之前挡住', async () => {
    const dir = tempDir('r11fi-entry-types-');
    const coordinator = coordinatorAt(dir);
    seedRecord(coordinator, 'fine');

    assert.throws(() => integration.createPublishCoordinator({ journalPath: 1, lockPath: path.join(dir, 'l.lock') }), TypeError);
    assert.throws(() => integration.createPublishCoordinator({ journalPath: path.join(dir, 'j.jsonl'), lockPath: null }), TypeError);
    assert.throws(() => integration.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: -1,
    }), TypeError);
    assert.throws(() => coordinator.journal.complete({ key: 42 }), (err) => err && err.code === integration.BLOCKER.INVALID_KEY);
    assert.equal(
      integration.resumeInterruptedPublish({ journal: coordinator.journal, key: 42 }).code,
      integration.BLOCKER.INVALID_KEY,
    );
    assert.equal(
      integration.unlockBinding({ journal: coordinator.journal, actor: 'owner', reason: 'x', lockPath: 42 }).code,
      integration.BLOCKER.LOCK_PATH_REQUIRED,
    );
    // 真 key 仍然照常：执行到这里说明上面全是早退，没有半条记录被写坏。
    assert.equal(coordinator.journal.latest('fine').phase, integration.PUBLISH_PHASES.APPLYING);
  });

  // ================================================================ ⑧f 日志格式版本号（R11-G1R P1）
  await test('FG → 当前 @binding 实日志场景：缺格式版本号整绑定拒发布（JOURNAL_VERSION_UNSUPPORTED、applyCalls 0、不自动迁移）', async () => {
    const dir = tempDir('r11g2-fg-binding-version-');
    const coordinator = coordinatorAt(dir);
    const journalPath = path.join(dir, 'journal.jsonl');
    const lockPath = path.join(dir, 'publish.lock');
    // 复现 R11-G1R P1：FG 原版写入的 @binding 记录，只有 version:1、无 journalFormatVersion
    const fgRecords = [
      {
        version: 1,
        revision: 0,
        updatedAt: Date.now() - 1000,
        key: '@binding',
        publishId: 'pub-fg-binding',
        phase: 'applying',
        baselineTreeHash: sha256Text('b'),
        finalTreeHash: sha256Text('f'),
        ops: lockOps,
        startedAt: Date.now() - 1000,
        completedAt: null,
        receipt: null,
        reason: null,
      },
      {
        version: 1,
        revision: 1,
        updatedAt: Date.now() - 500,
        key: '@binding',
        publishId: 'pub-fg-binding',
        phase: 'aborted',
        baselineTreeHash: sha256Text('b'),
        finalTreeHash: sha256Text('f'),
        ops: lockOps,
        startedAt: Date.now() - 1000,
        completedAt: null,
        receipt: null,
        abortedAt: Date.now() - 500,
        reason: integration.BLOCKER.EXTERNAL_EDIT_CONFLICT,
      },
    ];
    fs.writeFileSync(journalPath, fgRecords.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const rawBefore = fs.readFileSync(journalPath);

    const state = integration.scanBindingState(coordinator.journal);
    assert.equal(state.unsupportedVersion, true);

    let applyCalls = 0;
    const blocked = await coordinator.publishOnce({
      key: 'normal-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
    });
    assert.equal(applyCalls, 0);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.published, false);
    assert.equal(blocked.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);

    // 不自动迁移、不自动删除，unlock 与 resume 也必须返回 JOURNAL_VERSION_UNSUPPORTED 且不动日志字节。
    const unlocked = await coordinator.unlock({ actor: 'owner', reason: '尝试解锁 FG 旧日志' });
    assert.equal(unlocked.ok, false);
    assert.equal(unlocked.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);

    const unlockedDirect = integration.unlockBinding({
      journal: coordinator.journal,
      actor: 'owner',
      reason: '尝试解锁 FG 旧日志',
      lockPath,
    });
    assert.equal(unlockedDirect.ok, false);
    assert.equal(unlockedDirect.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);

    const resumed = integration.resumeInterruptedPublish({
      binding: { realPath: dir },
      journal: coordinator.journal,
      key: 'normal-key',
    });
    assert.equal(resumed.ok, false);
    assert.equal(resumed.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);
    assert.deepEqual(fs.readFileSync(journalPath), rawBefore, '遇到缺格式版本号日志不得自动迁移、删除或追加任何字节');
  });

  await test('格式版本号缺失或未知变体（undefined/1/99/"2"/null）混入正常日志：整绑定拒发布且日志字节不变', async () => {
    for (const badVersion of [undefined, 1, 99, '2', null]) {
      const dir = tempDir('r11g2-bad-ver-');
      const coordinator = coordinatorAt(dir);
      const journalPath = path.join(dir, 'journal.jsonl');

      let initCalls = 0;
      const first = await coordinator.publishOnce({
        key: 'v2-completed',
        ops: lockOps,
        apply: async () => { initCalls += 1; return { ok: true, receipt: { receiptId: 'r-v2' } }; },
      });
      assert.equal(first.published, true);
      assert.equal(initCalls, 1);
      assert.equal(coordinator.journal.latest('v2-completed').journalFormatVersion, integration.JOURNAL_FORMAT_VERSION);

      const badRec = {
        version: 1,
        revision: 0,
        updatedAt: Date.now(),
        key: 'other-entry',
        phase: integration.PUBLISH_PHASES.COMPLETED,
      };
      if (badVersion !== undefined) badRec.journalFormatVersion = badVersion;
      fs.appendFileSync(journalPath, `${JSON.stringify(badRec)}\n`);
      const before = fs.readFileSync(journalPath);

      let applyCalls = 0;
      const blocked = await coordinator.publishOnce({
        key: 'new-key',
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(applyCalls, 0);
      assert.equal(blocked.published, false);
      assert.equal(blocked.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);

      // 即使重放已完成 key 也不允许返回 duplicate:true
      const replay = await coordinator.publishOnce({
        key: 'v2-completed',
        ops: lockOps,
        apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'nope' } }; },
      });
      assert.equal(applyCalls, 0);
      assert.equal(replay.published, false);
      assert.equal(replay.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);
      assert.deepEqual(fs.readFileSync(journalPath), before);
    }
  });

  // ================================================================ ⑧g R11-I3 生产发布、快照与逐绑定续撤
  function makeProductionPublishFixture(initialFiles, targetFiles, extra = {}) {
    const projectDir = tempDir('r11i3-proj-');
    const stagingParent = tempDir('r11i3-staging-');
    const dataDir = tempDir('r11i3-data-');
    const backupBaseDir = tempDir('r11i3-backup-');
    writeFiles(projectDir, initialFiles, extra.initialModes || {});
    const binding = makeBinding(projectDir, {
      projectId: extra.projectId || `proj-${crypto.randomBytes(4).toString('hex')}`,
      spaceId: extra.spaceId || 'space-i3',
      bindingEpoch: extra.bindingEpoch ?? 1,
    });
    const stagingDir = path.join(stagingParent, 'frozen');
    const frozen = makeFrozen(stagingDir, targetFiles);
    const baselineTreeHash = treeHashOf(projectDir);
    const finalTreeHash = frozen.treeHash;

    const previewSnapDir = tempDir('r11i3-preview-snap-');
    const previewSnap = snapshotMod.createSnapshot(binding, {
      backupBaseDir: previewSnapDir,
      runId: 'preview',
      round: 0,
      tag: 'preview',
    });
    assert.equal(previewSnap.ok, true, `预览快照失败：${previewSnap.error}`);
    const described = qoderWriter.describePublishOperations({ frozen, baselineSnapshot: previewSnap.snapshot });
    assert.equal(described.ok, true, `描述发布操作失败：${described.error}`);

    const deletedFiles = described.ops.filter((o) => o.op === 'delete').map((o) => o.relPath);
    const sensitiveOps = deletedFiles.map((rel) => ({ id: `delete:${rel}`, type: 'delete', path: rel }));
    const gateResult = {
      releaseAllowed: true,
      candidateTreeHash: finalTreeHash,
      diff: described.diff,
      deletedFiles,
      movedFiles: [],
    };
    const mergeCard = roleRun.createMergeConfirmationCard({
      mergeCardId: extra.mergeCardId || `mcard-${crypto.randomBytes(4).toString('hex')}`,
      mergeCardVersion: 1,
      planCard: { planId: 'plan-i3', revision: 1 },
      finalTreeHash,
      baselineTreeHash,
      ops: described.ops,
      sensitiveOps,
      testEvidence: { releaseEligible: true, expectedSteps: 1 },
      reviewEvidence: { verdict: 'approved', digest: sha256Text('ok'), treeHash: finalTreeHash },
      spaceId: binding.spaceId,
      bindingEpoch: binding.bindingEpoch,
      modeRevision: 0,
    });
    const mergeReceipt = {
      approved: true,
      actor: 'owner',
      mergeCardId: mergeCard.mergeCardId,
      mergeCardVersion: mergeCard.mergeCardVersion,
      baselineTreeHash,
      finalTreeHash,
      spaceId: binding.spaceId,
      bindingEpoch: binding.bindingEpoch,
      approvedSensitiveOps: sensitiveOps.map((s) => s.id),
      approvedAt: Date.now(),
    };
    const coordEntry = roleRun.createBindingPublishCoordinator({ dataDir, binding, waitMs: 2000, waitIntervalMs: 5 });
    return {
      projectDir,
      dataDir,
      backupBaseDir,
      binding,
      frozen,
      gateResult,
      mergeCard,
      mergeReceipt,
      coordinator: coordEntry.coordinator,
      paths: coordEntry,
    };
  }

  await test('R11-I3 生产发布：add+modify+delete 落盘、真实基线快照验真、写前意图与写后回执、独立整树实算与单飞并发', async () => {
    const fx = makeProductionPublishFixture(
      { 'keep.js': 'keep\n', 'edit.js': 'v1\n', 'gone.js': 'old\n' },
      { 'keep.js': 'keep\n', 'edit.js': 'v2\n', 'new.js': 'hello\n' }
    );
    const events = [];
    const lockOrder = [];
    const lockManager = {
      acquire: (_binding, opts) => {
        lockOrder.push(`project-lock:${opts.kind}`);
        return { ok: true, release: () => lockOrder.push('project-unlock') };
      },
    };

    const [resA, resB] = await Promise.all([
      rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: fx.coordinator,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        releaseEvidence: { releaseEligible: true },
        backupBaseDir: fx.backupBaseDir,
        lockManager,
        onBeforeOp: (step) => {
          events.push(`before:${step.op}:${step.relPath}`);
          const latest = fx.coordinator.journal.latest(fx.mergeCard.publishKey);
          assert.ok(latest && Array.isArray(latest.intendedOps), '写前意图必须已落盘');
          assert.ok(latest.intendedOps.some((i) => i.relPath === step.relPath), '当前路径意图必须先于写入落盘');
        },
        onAfterOp: (r) => events.push(`after:${r.op}:${r.relPath}`),
      }),
      rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: fx.coordinator,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        releaseEvidence: { releaseEligible: true },
        backupBaseDir: fx.backupBaseDir,
      }),
    ]);

    assert.equal(resA.ok, true, JSON.stringify(resA));
    assert.equal(resB.ok, true, JSON.stringify(resB));
    assert.deepEqual([resA.published, resB.published].sort(), [false, true], '两窗同时点只能真正发布一次');
    assert.equal(resA.receipt.receiptId, resB.receipt.receiptId, '两窗必须拿到同一张回执');
    assert.equal(readRel(fx.projectDir, 'edit.js'), 'v2\n');
    assert.equal(readRel(fx.projectDir, 'new.js'), 'hello\n');
    assert.equal(existsRel(fx.projectDir, 'gone.js'), false);
    assert.equal(treeHashOf(fx.projectDir), fx.mergeCard.finalTreeHash, '真实目录独立重算必须等于最终树');
    assert.equal(lockOrder[0], 'project-lock:run', '必须先持项目运行锁再进绑定发布锁');
    assert.equal(lockOrder[lockOrder.length - 1], 'project-unlock');

    const latest = fx.coordinator.journal.latest(fx.mergeCard.publishKey);
    assert.equal(latest.phase, integration.PUBLISH_PHASES.COMPLETED);
    assert.equal(latest.journalFormatVersion, integration.JOURNAL_FORMAT_VERSION);
    assert.ok(latest.snapshotRef && latest.snapshotRef.snapshotId, '日志必须保存可信快照引用');
    assert.equal(latest.snapshotRef.baselineCandidateTreeHash, fx.mergeCard.baselineTreeHash);
    assert.ok(Array.isArray(latest.appliedReceipts) && latest.appliedReceipts.length === 3);
    assert.ok(events.includes('before:add:new.js') && events.includes('after:delete:gone.js'));
  });

  await test('R11-I3 生产发布：空差异无变更结案不构造空日志；纯 chmod 差异拒为 PUBLISH_DIFF_MISMATCH', async () => {
    const fxEmpty = makeProductionPublishFixture({ 'same.js': 'same\n' }, { 'same.js': 'same\n' });
    const emptyRes = await rolePublishHost.executeProductionPublish({
      binding: fxEmpty.binding,
      coordinator: fxEmpty.coordinator,
      mergeCard: fxEmpty.mergeCard,
      mergeReceipt: fxEmpty.mergeReceipt,
      frozen: fxEmpty.frozen,
      gateResult: fxEmpty.gateResult,
      backupBaseDir: fxEmpty.backupBaseDir,
    });
    assert.equal(emptyRes.ok, true, JSON.stringify(emptyRes));
    assert.equal(emptyRes.noOp, true);
    assert.equal(emptyRes.published, false);
    assert.equal(fxEmpty.coordinator.journal.records().length, 0, '空差异不得构造空日志');

    const projDir = tempDir('r11i3-chmod-');
    writeFiles(projDir, { 'run.sh': '#!/bin/sh\necho hi\n' }, { 'run.sh': 0o644 });
    const binding = makeBinding(projDir);
    const snap = snapshotMod.createSnapshot(binding, {
      backupBaseDir: tempDir('r11i3-chmod-snap-'),
      runId: 'chmod-test',
      round: 1,
      tag: 'chmod',
    });
    assert.equal(snap.ok, true);
    const stagingDir = path.join(tempDir('r11i3-chmod-stg-'), 'frozen');
    const frozenBase = makeFrozen(stagingDir, { 'run.sh': '#!/bin/sh\necho hi\n' });
    const frozen = {
      ...frozenBase,
      files: frozenBase.files.map((f) => ({ ...f, sourceMode: 0o755 })),
    };
    const described = qoderWriter.describePublishOperations({ frozen, baselineSnapshot: snap.snapshot });
    assert.equal(described.ok, false);
    assert.equal(described.error, 'PUBLISH_DIFF_MISMATCH');
  });

  await test('R11-I3 中途失败保活与启动续撤：部分写入崩溃保持 applying + RESUME_REQUIRED，启动回收死锁重新抢锁并按发布键恢复真实快照', async () => {
    const fx = makeProductionPublishFixture(
      { 'a.js': 'A0\n', 'b.js': 'B0\n', 'c.js': 'C0\n' },
      { 'a.js': 'A1\n', 'b.js': 'B1\n', 'c.js': 'C0\n', 'd.js': 'D1\n' }
    );
    let steps = 0;
    const failed = await rolePublishHost.executeProductionPublish({
      binding: fx.binding,
      coordinator: fx.coordinator,
      mergeCard: fx.mergeCard,
      mergeReceipt: fx.mergeReceipt,
      frozen: fx.frozen,
      gateResult: fx.gateResult,
      backupBaseDir: fx.backupBaseDir,
      onBeforeOp: () => {
        steps += 1;
        if (steps === 3) throw new Error('SIMULATED_CRASH_MID_PUBLISH');
      },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'RESUME_REQUIRED', '部分写入后中断必须保持 applying + RESUME_REQUIRED，不得 abort');
    const midRec = fx.coordinator.journal.latest(fx.mergeCard.publishKey);
    assert.equal(midRec.phase, integration.PUBLISH_PHASES.APPLYING);
    assert.ok(midRec.snapshotRef && midRec.snapshotRef.snapshotId);
    assert.equal(existsRel(fx.projectDir, 'd.js'), true, '第 1 步新增文件已落盘');
    assert.equal(readRel(fx.projectDir, 'a.js'), 'A1\n', '第 2 步修改文件已落盘');
    assert.equal(readRel(fx.projectDir, 'b.js'), 'B0\n', '第 3 步尚未写入');

    fs.writeFileSync(fx.paths.lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 5000, procStartTime: null }));

    let probeCalls = 0;
    const recovered = await rolePublishHost.recoverBindingPublish({
      binding: fx.binding,
      dataDir: fx.dataDir,
      backupBaseDir: fx.backupBaseDir,
      probeLockOwner: (info) => {
        probeCalls += 1;
        assert.equal(info.pid, 999999);
        return { status: 'dead', evidence: { pid: info.pid, code: 'ESRCH' } };
      },
    });
    assert.equal(probeCalls, 1);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.reclaimed, true);
    assert.ok(recovered.lockReclaimedRecord && recovered.lockReclaimedRecord.journalFormatVersion === integration.JOURNAL_FORMAT_VERSION);
    assert.equal(fs.existsSync(fx.paths.lockPath), false, '恢复后必须释放重新取得的绑定锁');
    assert.equal(readRel(fx.projectDir, 'a.js'), 'A0\n', '已写文件必须从真实基线快照精确恢复');
    assert.equal(readRel(fx.projectDir, 'b.js'), 'B0\n');
    assert.equal(readRel(fx.projectDir, 'c.js'), 'C0\n');
    assert.equal(existsRel(fx.projectDir, 'd.js'), false, '新增文件若已写也必须撤除');
    assert.equal(fx.coordinator.journal.latest(fx.mergeCard.publishKey).phase, integration.PUBLISH_PHASES.ROLLED_BACK);
  });

  await test('R11-I3 写前意图防线：未落意图路径被外部改动（UNINTENDED_PATH_MODIFIED）直接锁定绑定零覆盖', async () => {
    const fx3 = makeProductionPublishFixture(
      { 'a.js': 'A0\n', 'b.js': 'B0\n', 'c.js': 'C0\n' },
      { 'a.js': 'A1\n', 'b.js': 'B1\n', 'c.js': 'C1\n' }
    );
    let steps3 = 0;
    const fail3 = await rolePublishHost.executeProductionPublish({
      binding: fx3.binding,
      coordinator: fx3.coordinator,
      mergeCard: fx3.mergeCard,
      mergeReceipt: fx3.mergeReceipt,
      frozen: fx3.frozen,
      gateResult: fx3.gateResult,
      backupBaseDir: fx3.backupBaseDir,
      onBeforeOp: () => {
        steps3 += 1;
        if (steps3 === 2) throw new Error('CRASH_BEFORE_C');
      },
    });
    assert.equal(fail3.code, 'RESUME_REQUIRED');
    writeFiles(fx3.projectDir, { 'c.js': 'C1\n' });
    const rec3 = await rolePublishHost.recoverBindingPublish({
      binding: fx3.binding,
      dataDir: fx3.dataDir,
      backupBaseDir: fx3.backupBaseDir,
    });
    assert.equal(rec3.ok, false);
    assert.equal(rec3.code, integration.BLOCKER.BINDING_LOCKED);
    assert.equal(rec3.locked, true);
    assert.equal(readRel(fx3.projectDir, 'c.js'), 'C1\n', '未落意图路径被外部改动，必须一个字节都不覆盖');
  });

  await test('R11-I3 快照验真：缺 snapshotRef 或备份字节被篡改时保持 applying + RESUME_REQUIRED，绝不凭当前树补拍', async () => {
    const fxMissing = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    const beforeA = hashRel(fxMissing.projectDir, 'a.js');
    writeFiles(fxMissing.projectDir, { 'a.js': 'A1\n' });
    fxMissing.coordinator.journal.begin({
      key: 'no-snap-key',
      baselineTreeHash: sha256Text('b'),
      finalTreeHash: sha256Text('f'),
      ops: [{ op: 'modify', relPath: 'a.js', beforeHash: beforeA, afterHash: hashRel(fxMissing.projectDir, 'a.js') }],
    });
    const rMissing = await rolePublishHost.recoverBindingPublish({
      binding: fxMissing.binding,
      dataDir: fxMissing.dataDir,
      backupBaseDir: fxMissing.backupBaseDir,
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.code, 'RESUME_REQUIRED');
    assert.equal(rMissing.resumed[0].error, 'SNAPSHOT_MISSING');
    assert.equal(fxMissing.coordinator.journal.latest('no-snap-key').phase, integration.PUBLISH_PHASES.APPLYING);

    const fxCorrupt = makeProductionPublishFixture(
      { 'a.js': 'A0\n', 'b.js': 'B0\n' },
      { 'a.js': 'A1\n', 'b.js': 'B1\n' }
    );
    let s = 0;
    await rolePublishHost.executeProductionPublish({
      binding: fxCorrupt.binding,
      coordinator: fxCorrupt.coordinator,
      mergeCard: fxCorrupt.mergeCard,
      mergeReceipt: fxCorrupt.mergeReceipt,
      frozen: fxCorrupt.frozen,
      gateResult: fxCorrupt.gateResult,
      backupBaseDir: fxCorrupt.backupBaseDir,
      onBeforeOp: () => { s += 1; if (s === 2) throw new Error('CRASH'); },
    });
    const rec = fxCorrupt.coordinator.journal.latest(fxCorrupt.mergeCard.publishKey);
    const snapFile = path.join(
      fxCorrupt.backupBaseDir,
      rec.snapshotRef.projectId,
      rec.snapshotRef.runId,
      `r${rec.snapshotRef.round}-${rec.snapshotRef.snapshotId}`,
      'files',
      'a.js'
    );
    fs.writeFileSync(snapFile, 'TAMPERED\n');
    const rCorrupt = await rolePublishHost.recoverBindingPublish({
      binding: fxCorrupt.binding,
      dataDir: fxCorrupt.dataDir,
      backupBaseDir: fxCorrupt.backupBaseDir,
    });
    assert.equal(rCorrupt.ok, false);
    assert.equal(rCorrupt.code, 'RESUME_REQUIRED');
    assert.equal(rCorrupt.resumed[0].error, 'SNAPSHOT_CORRUPT');
    assert.equal(fxCorrupt.coordinator.journal.latest(fxCorrupt.mergeCard.publishKey).phase, integration.PUBLISH_PHASES.APPLYING);
    assert.equal(readRel(fxCorrupt.projectDir, 'a.js'), 'A1\n', '坏快照不得覆写真实目录');
  });

  await test('R11-I3 锁属主存活或存疑：不清锁、保持 RESUME_REQUIRED', async () => {
    const fx = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    fs.writeFileSync(fx.paths.lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), procStartTime: null }));
    for (const status of ['alive', 'uncertain']) {
      const res = await rolePublishHost.recoverBindingPublish({
        binding: fx.binding,
        dataDir: fx.dataDir,
        backupBaseDir: fx.backupBaseDir,
        probeLockOwner: () => ({ status }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'RESUME_REQUIRED');
      assert.equal(fs.existsSync(fx.paths.lockPath), true, `status=${status} 时绝不能删锁`);
    }
  });

  await test('R11-I4 日志版本不认时绝不进等待：项目锁被占仍直接 JOURNAL_VERSION_UNSUPPORTED（waited:false、零等待调用）', async () => {
    const fx = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    // 日志里混进一条不受支持的格式版本记录：不迁移、不删除，只交老板。
    fs.appendFileSync(
      fx.paths.journalPath,
      `${JSON.stringify({ version: 1, revision: 0, updatedAt: Date.now(), key: 'other-entry', phase: 'completed' })}\n`
    );
    let waitCalls = 0;
    const coordinator = Object.create(fx.coordinator);
    coordinator.waitForCompletion = async () => {
      waitCalls += 1;
      return null;
    };
    const lockManager = { acquire: () => ({ ok: false, error: 'PROJECT_LOCKED', detail: '项目正在运行' }) };

    const res = await rolePublishHost.executeProductionPublish({
      binding: fx.binding,
      coordinator,
      mergeCard: fx.mergeCard,
      mergeReceipt: fx.mergeReceipt,
      frozen: fx.frozen,
      gateResult: fx.gateResult,
      backupBaseDir: fx.backupBaseDir,
      lockManager,
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);
    assert.equal(res.waited, false, '日志版本不认时本窗一格都不许等');
    assert.equal(res.published, false);
    assert.equal(waitCalls, 0, '日志版本不认时绝不许调 waitForCompletion');
    assert.ok(Array.isArray(res.unsupportedRecords) && res.unsupportedRecords.length >= 1, JSON.stringify(res.unsupportedRecords));

    // 反例：日志健康时同样「项目锁被占」必须还能走等待/回执，守卫不许误伤。
    const healthy = makeProductionPublishFixture({ 'b.js': 'B0\n' }, { 'b.js': 'B1\n' });
    const first = await rolePublishHost.executeProductionPublish({
      binding: healthy.binding,
      coordinator: healthy.coordinator,
      mergeCard: healthy.mergeCard,
      mergeReceipt: healthy.mergeReceipt,
      frozen: healthy.frozen,
      gateResult: healthy.gateResult,
      backupBaseDir: healthy.backupBaseDir,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const dup = await rolePublishHost.executeProductionPublish({
      binding: healthy.binding,
      coordinator: healthy.coordinator,
      mergeCard: healthy.mergeCard,
      mergeReceipt: healthy.mergeReceipt,
      frozen: healthy.frozen,
      gateResult: healthy.gateResult,
      backupBaseDir: healthy.backupBaseDir,
      lockManager: { acquire: () => ({ ok: false, error: 'PROJECT_LOCKED', detail: '项目正在运行' }) },
    });
    assert.equal(dup.ok, true, JSON.stringify(dup));
    assert.equal(dup.duplicate, true, '日志健康时锁被占仍要能拿回已完成的回执');
  });

  // R11-I4（I3FR ①）：第二窗回读分支的两条负例——真实 lockManager 被别人占着时，
  // 同键记录**没做成**（还停在 applying）就只能是 PROJECT_LOCKED；同键「看上去做完了」
  // 但记录格式不受支持，就更不能把它当回执交出去。
  await test('R11-I4 第二窗回读负例①：同键停在 applying → PROJECT_LOCKED 且不返回任何回执', async () => {
    const fx = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    const realLockManager = filesApi.createProjectLockManager({ lockDir: tempDir('r11i4-lock-a-') });
    const coord = roleRun.createBindingPublishCoordinator({
      dataDir: fx.dataDir, binding: fx.binding, waitMs: 60, waitIntervalMs: 10,
    }).coordinator;
    coord.journal.begin({
      key: fx.mergeCard.publishKey,
      baselineTreeHash: fx.mergeCard.baselineTreeHash,
      finalTreeHash: fx.mergeCard.finalTreeHash,
      ops: fx.mergeCard.ops,
    });
    const hold = realLockManager.acquire(fx.binding, { owner: 'other-run', kind: 'run' });
    assert.equal(hold.ok, true, JSON.stringify(hold));
    try {
      const res = await rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: coord,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        backupBaseDir: fx.backupBaseDir,
        lockManager: realLockManager,
      });
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.code, 'PROJECT_LOCKED');
      assert.equal(res.published, false);
      assert.equal(res.receipt, undefined, '同键还在 applying 时绝不能把半成品当回执交给第二窗');
    } finally {
      hold.release();
    }
    assert.equal(readRel(fx.binding.realPath, 'a.js'), 'A0\n', '被拒的第二窗不得写任何字节');
  });

  await test('R11-I4 第二窗回读负例②：同键伪造 completed 但记录格式是 1 → JOURNAL_VERSION_UNSUPPORTED 且不给那张回执', async () => {
    const fx = makeProductionPublishFixture({ 'b.js': 'B0\n' }, { 'b.js': 'B1\n' });
    const realLockManager = filesApi.createProjectLockManager({ lockDir: tempDir('r11i4-lock-b-') });
    const made = roleRun.createBindingPublishCoordinator({
      dataDir: fx.dataDir, binding: fx.binding, waitMs: 60, waitIntervalMs: 10,
    });
    const coord = made.coordinator;
    fs.appendFileSync(made.journalPath, `${JSON.stringify({
      version: 1,
      journalFormatVersion: 1,
      revision: 0,
      updatedAt: Date.now(),
      key: fx.mergeCard.publishKey,
      phase: 'completed',
      receipt: { receiptId: 'forged-rcpt-i4' },
    })}\n`);
    const hold = realLockManager.acquire(fx.binding, { owner: 'other-run', kind: 'run' });
    assert.equal(hold.ok, true, JSON.stringify(hold));
    try {
      const res = await rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: coord,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        backupBaseDir: fx.backupBaseDir,
        lockManager: realLockManager,
      });
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.code, integration.BLOCKER.JOURNAL_VERSION_UNSUPPORTED);
      assert.equal(res.receipt, undefined, '格式不认的 completed 记录绝不是回执');
      assert.equal(res.published, false);
    } finally {
      hold.release();
    }
    assert.equal(readRel(fx.binding.realPath, 'b.js'), 'B0\n', '被拒的第二窗不得写任何字节');
  });

  await test('R11-I4F 第二窗回读负例③：同键已 aborted → 不给回执、不写盘，且要求先把现场收拾干净', async () => {
    const fx = makeProductionPublishFixture({ 'c.js': 'C0\n' }, { 'c.js': 'C1\n' });
    const realLockManager = filesApi.createProjectLockManager({ lockDir: tempDir('r11i4-lock-c-') });
    const made = roleRun.createBindingPublishCoordinator({
      dataDir: fx.dataDir, binding: fx.binding, waitMs: 60, waitIntervalMs: 10,
    });
    const coord = made.coordinator;
    coord.journal.begin({
      key: fx.mergeCard.publishKey,
      baselineTreeHash: fx.mergeCard.baselineTreeHash,
      finalTreeHash: fx.mergeCard.finalTreeHash,
      ops: fx.mergeCard.ops,
    });
    coord.journal.abort({ key: fx.mergeCard.publishKey, reason: 'EXTERNAL_EDIT_CONFLICT', detail: '外部编辑' });
    const hold = realLockManager.acquire(fx.binding, { owner: 'other-run', kind: 'run' });
    assert.equal(hold.ok, true, JSON.stringify(hold));
    let res = null;
    try {
      res = await rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: coord,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        backupBaseDir: fx.backupBaseDir,
        lockManager: realLockManager,
      });
    } finally {
      hold.release();
    }
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.published, false);
    assert.equal(res.receipt, undefined, 'aborted 的记录绝不能当成回执交给第二窗');
    assert.notEqual(res.code, 'PUBLISH_IN_PROGRESS', '已经 aborted 不是「还在跑」，不能报成等进行中');
    assert.equal(res.code, 'PROJECT_LOCKED', '锁还被占着就是 PROJECT_LOCKED，不给一半的结论');
    assert.equal(readRel(fx.binding.realPath, 'c.js'), 'C0\n', 'aborted 之后第二窗不得写任何字节');
  });

  await test('R11-I3 多绑定启动宿主：RECOVERY_PENDING 写闸门、覆盖非当前与已归档群、物理去重、坏绑定不阻塞健康绑定、孤立 journal 上报', async () => {
    const dataDir = tempDir('r11i3-host-data-');
    const backupBaseDir = tempDir('r11i3-host-backup-');

    const dir1 = tempDir('r11i3-b1-');
    writeFiles(dir1, { 'ok.js': '1\n' });
    const b1 = makeBinding(dir1, { projectId: 'proj-b1', spaceId: 'sp-active' });

    const dir2 = tempDir('r11i3-b2-');
    writeFiles(dir2, { 'x.js': 'X0\n', 'y.js': 'Y0\n' });
    const b2 = makeBinding(dir2, { projectId: 'proj-b2', spaceId: 'sp-archived' });
    const b2Dup = makeBinding(dir2, { projectId: 'proj-b2', spaceId: 'sp-dup' });
    const snap2 = snapshotMod.createSnapshot(b2, { backupBaseDir, runId: 'r2', round: 1, tag: 'role-publish' });
    assert.equal(snap2.ok, true);
    const beforeX = hashRel(dir2, 'x.js');
    writeFiles(dir2, { 'x.js': 'X1\n' });
    const c2 = roleRun.createBindingPublishCoordinator({ dataDir, binding: b2 });
    c2.coordinator.journal.begin({
      key: 'archived-mid-key',
      baselineTreeHash: candidateGate.computeCandidateTreeHashFromEntries(snap2.snapshot.entries),
      finalTreeHash: sha256Text('final-2'),
      ops: [{ op: 'modify', relPath: 'x.js', beforeHash: beforeX, afterHash: hashRel(dir2, 'x.js') }],
      snapshotRef: {
        snapshotId: snap2.snapshot.snapshotId,
        runId: snap2.snapshot.runId,
        round: snap2.snapshot.round,
        projectId: snap2.snapshot.projectId,
        realPath: snap2.snapshot.realPath,
        snapshotTreeHash: snap2.snapshot.treeHash,
        baselineCandidateTreeHash: candidateGate.computeCandidateTreeHashFromEntries(snap2.snapshot.entries),
      },
    });

    const dir3 = tempDir('r11i3-b3-');
    const b3 = makeBinding(dir3, { projectId: 'proj-b3', spaceId: 'sp-missing' });
    fs.rmSync(dir3, { recursive: true, force: true });

    const orphanDir = path.join(dataDir, 'role-split-publish', 'b-orphan0000000001');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'journal.jsonl'), `${JSON.stringify({ version: 1, journalFormatVersion: 2, key: 'k', phase: 'applying' })}\n`);

    const host = rolePublishHost.createBindingRecoveryHost({ dataDir, backupBaseDir });
    const preGate = host.assertBindingReadyForWrite(b1);
    assert.equal(preGate.ok, false);
    assert.equal(preGate.code, 'RECOVERY_PENDING');

    const report = await host.scanAndRecoverAllBindings({
      spaces: [
        { spaceId: 'sp-active', archived: false, binding: b1 },
        { spaceId: 'sp-archived', archived: true, binding: b2 },
        { spaceId: 'sp-dup', archived: false, binding: b2Dup },
        { spaceId: 'sp-missing', archived: false, binding: b3 },
      ],
    });
    assert.equal(report.summary.total, 3, '物理身份相同的两个群必须去重为 1 个绑定');
    assert.equal(report.summary.recovered, 2, '坏绑定不得阻塞 b1 和 b2 的恢复');
    assert.equal(report.summary.failed, 1);
    assert.equal(report.summary.unmatched, 1);
    assert.equal(report.unmatchedJournals[0].code, 'UNMATCHED_BINDING_JOURNAL');
    assert.equal(readRel(dir2, 'x.js'), 'X0\n', '已归档群的中断发布必须照常续撤回基线');
    assert.equal(host.assertBindingReadyForWrite(b1).ok, true);
    assert.equal(host.assertBindingReadyForWrite(b2).ok, true);
    assert.equal(host.assertBindingReadyForWrite(b3).ok, false);
    assert.equal(fs.existsSync(path.join(orphanDir, 'journal.jsonl')), true, '孤立 journal 绝不自动删除');
  });

  // ================================================================ ⑧h R11-I3F 补网回归与 P2/P3 修复
  await test('R11-I3F P2：真实 createProjectLockManager 下两窗并发，第二窗等待并回读同一张回执且 applyCalls=1', async () => {
    const fx = makeProductionPublishFixture(
      { 'a.js': 'A0\n', 'b.js': 'B0\n' },
      { 'a.js': 'A1\n', 'b.js': 'B0\n', 'new.js': 'N1\n' }
    );
    const realLockManager = filesApi.createProjectLockManager({ lockDir: tempDir('r11i3f-reallock-') });

    let applyCalls = 0;
    const origPublishOnce = fx.coordinator.publishOnce;
    const wrappedCoordinator = {
      ...fx.coordinator,
      publishOnce: (opts) => origPublishOnce({
        ...opts,
        apply: async (...args) => {
          applyCalls += 1;
          return opts.apply(...args);
        },
      }),
    };

    let acquireCalls = 0;
    let lockedHits = 0;
    const spyLockManager = {
      acquire: (binding, opts) => {
        acquireCalls += 1;
        const res = realLockManager.acquire(binding, opts);
        if (!res.ok && res.error === 'PROJECT_LOCKED') lockedHits += 1;
        return res;
      },
      release: (lockId) => realLockManager.release(lockId),
      isLocked: (binding) => realLockManager.isLocked(binding),
    };

    const [resA, resB] = await Promise.all([
      rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: wrappedCoordinator,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        releaseEvidence: { releaseEligible: true },
        backupBaseDir: fx.backupBaseDir,
        lockManager: spyLockManager,
        admissionCheck: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { ok: true };
        },
      }),
      rolePublishHost.executeProductionPublish({
        binding: fx.binding,
        coordinator: wrappedCoordinator,
        mergeCard: fx.mergeCard,
        mergeReceipt: fx.mergeReceipt,
        frozen: fx.frozen,
        gateResult: fx.gateResult,
        releaseEvidence: { releaseEligible: true },
        backupBaseDir: fx.backupBaseDir,
        lockManager: spyLockManager,
      }),
    ]);

    assert.equal(acquireCalls, 2, '两窗必须都走真实 lockManager.acquire');
    assert.equal(lockedHits, 1, '第二窗必须真实命中 PROJECT_LOCKED 后再等待回读');
    assert.equal(applyCalls, 1, '两窗并发只能真正执行一次 apply');
    assert.equal(resA.ok, true, JSON.stringify(resA));
    assert.equal(resB.ok, true, JSON.stringify(resB));
    const sameReceipt = Boolean(resA.receipt && resB.receipt && resA.receipt.receiptId === resB.receipt.receiptId);
    assert.equal(sameReceipt, true, '两窗必须拿到同一张回执');
    assert.deepEqual([resA.published, resB.published].sort(), [false, true]);
    assert.deepEqual([resA.duplicate, resB.duplicate].sort(), [false, true]);
    assert.equal(realLockManager.isLocked(fx.binding), false, '发布结束后真实项目锁必须已释放');

    // 无关任务占着真实项目锁（不同发布键，不会写本 publishKey 完成回执）→ 仍应返回 PROJECT_LOCKED
    const fxBusy = makeProductionPublishFixture({ 'k.js': 'K0\n' }, { 'k.js': 'K1\n' });
    const shortCoord = roleRun.createBindingPublishCoordinator({
      dataDir: fxBusy.dataDir,
      binding: fxBusy.binding,
      waitMs: 50,
      waitIntervalMs: 10,
    }).coordinator;
    const unrelatedHold = realLockManager.acquire(fxBusy.binding, { owner: 'other-run', kind: 'run' });
    assert.equal(unrelatedHold.ok, true);
    try {
      const busyRes = await rolePublishHost.executeProductionPublish({
        binding: fxBusy.binding,
        coordinator: shortCoord,
        mergeCard: fxBusy.mergeCard,
        mergeReceipt: fxBusy.mergeReceipt,
        frozen: fxBusy.frozen,
        gateResult: fxBusy.gateResult,
        backupBaseDir: fxBusy.backupBaseDir,
        lockManager: realLockManager,
      });
      assert.equal(busyRes.ok, false);
      assert.equal(busyRes.code, 'PROJECT_LOCKED');
      assert.equal(busyRes.published, false);
    } finally {
      unrelatedHold.release();
    }
  });

  await test('R11-I3F 缺网回归（M09）：写后真实目录被外部改 → RESUME_REQUIRED 且保持 applying', async () => {
    const fx = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    const res = await rolePublishHost.executeProductionPublish({
      binding: fx.binding,
      coordinator: fx.coordinator,
      mergeCard: fx.mergeCard,
      mergeReceipt: fx.mergeReceipt,
      frozen: fx.frozen,
      gateResult: fx.gateResult,
      releaseEvidence: { releaseEligible: true },
      backupBaseDir: fx.backupBaseDir,
      onAfterOp: () => {
        writeFiles(fx.projectDir, { 'a.js': 'EXTERNAL_DRIFT\n' });
      },
    });
    assert.equal(res.ok, false, '写后真实目录偏离最终树绝不能当成功结案');
    assert.equal(res.code, 'RESUME_REQUIRED');
    assert.equal(res.phase, integration.PUBLISH_PHASES.APPLYING);
    assert.equal(fx.coordinator.journal.latest(fx.mergeCard.publishKey).phase, integration.PUBLISH_PHASES.APPLYING);
  });

  await test('R11-I3F 缺网回归（M11）：篡改备份字节并同步改清单 size/sha256（仅留 treeHash 兜底）→ SNAPSHOT_CORRUPT', () => {
    const projectDir = tempDir('r11i3f-m11-proj-');
    const backupBaseDir = tempDir('r11i3f-m11-bak-');
    writeFiles(projectDir, { 'a.js': 'A0\n' });
    const binding = makeBinding(projectDir, { projectId: 'proj-m11' });
    const snapRes = snapshotMod.createSnapshot(binding, {
      backupBaseDir,
      runId: 'run-m11',
      round: 1,
      tag: 'role-publish',
    });
    assert.equal(snapRes.ok, true, JSON.stringify(snapRes));
    const snap = snapRes.snapshot;
    const tamperedBuf = Buffer.from('TAMPERED_M11_BYTES\n', 'utf8');
    fs.writeFileSync(path.join(snap.snapDir, 'files', 'a.js'), tamperedBuf);
    const manifestPath = path.join(snap.snapDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.entries['a.js'].size = tamperedBuf.length;
    manifest.entries['a.js'].sha256 = sha256(tamperedBuf);
    // 故意保持 manifest.treeHash 不变：单文件 size/sha256 全对得上，只靠 computeTreeHash(entries) 兜底
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const directCheck = snapshotMod.verifySnapshotIntegrity(binding, { ...manifest, snapDir: snap.snapDir });
    assert.equal(directCheck.ok, false, '清单 treeHash 必须抓出同步篡改');
    assert.equal(directCheck.error, 'SNAPSHOT_CORRUPT');

    const loaded = snapshotMod.loadVerifiedSnapshot(binding, {
      snapshotId: snap.snapshotId,
      runId: snap.runId,
      round: snap.round,
      projectId: snap.projectId,
      snapshotTreeHash: snap.treeHash,
    }, { backupBaseDir });
    assert.equal(loaded.ok, false);
    assert.equal(loaded.error, 'SNAPSHOT_CORRUPT');
  });

  await test('R11-I3F 缺网回归（M12）：onBeforeApply 后目标被外部改 → CONCURRENT_WORKSPACE_EDIT 且外部内容一字不丢', () => {
    // 1) modify 场景：expectedSha256 兜底
    const fxMod = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    const snapMod = snapshotMod.createSnapshot(fxMod.binding, {
      backupBaseDir: fxMod.backupBaseDir,
      runId: 'm12-mod',
      round: 1,
      tag: 'role-publish',
    });
    assert.equal(snapMod.ok, true);
    const modRes = qoderWriter.publishFrozenToBinding({
      binding: fxMod.binding,
      baselineSnapshot: snapMod.snapshot,
      frozen: fxMod.frozen,
      gateResult: fxMod.gateResult,
      disableAutoRollback: true,
      onBeforeApply: (step) => {
        if (step.relPath === 'a.js') writeFiles(fxMod.projectDir, { 'a.js': 'EXTERNAL-EDIT\n' });
      },
    });
    assert.equal(modRes.ok, false, 'onBeforeApply 后外部编辑必须被 expectedSha256 挡住');
    assert.equal(modRes.error, 'CONCURRENT_WORKSPACE_EDIT');
    assert.equal(readRel(fxMod.projectDir, 'a.js'), 'EXTERNAL-EDIT\n', '外部编辑内容必须一字不丢');

    // 2) add 场景：mustNotExist 兜底
    const fxAdd = makeProductionPublishFixture({ 'keep.js': 'K0\n' }, { 'keep.js': 'K0\n', 'new.js': 'N1\n' });
    const snapAdd = snapshotMod.createSnapshot(fxAdd.binding, {
      backupBaseDir: fxAdd.backupBaseDir,
      runId: 'm12-add',
      round: 1,
      tag: 'role-publish',
    });
    assert.equal(snapAdd.ok, true);
    const addRes = qoderWriter.publishFrozenToBinding({
      binding: fxAdd.binding,
      baselineSnapshot: snapAdd.snapshot,
      frozen: fxAdd.frozen,
      gateResult: fxAdd.gateResult,
      disableAutoRollback: true,
      onBeforeApply: (step) => {
        if (step.relPath === 'new.js') writeFiles(fxAdd.projectDir, { 'new.js': 'EXTERNAL-ADD\n' });
      },
    });
    assert.equal(addRes.ok, false, 'onBeforeApply 后外部新建同名文件必须被 mustNotExist 挡住');
    assert.equal(addRes.error, 'CONCURRENT_WORKSPACE_EDIT');
    assert.equal(readRel(fxAdd.projectDir, 'new.js'), 'EXTERNAL-ADD\n', '外部新建内容必须一字不丢');
  });

  await test('R11-I3F P3：recordIntent/recordReceipt 回调传入伪造 key 不得覆盖协调器真 key', async () => {
    const dir = tempDir('r11i3f-p3-key-');
    const coordinator = coordinatorAt(dir);
    const realKey = 'real-publish-key';
    const res = await coordinator.publishOnce({
      key: realKey,
      ops: lockOps,
      intentTracking: true,
      apply: async ({ recordIntent, recordReceipt }) => {
        recordIntent({ key: 'spoofed-key', index: 0, op: 'add', relPath: 'x.txt', beforeHash: null, afterHash: sha256Text('x') });
        recordReceipt({ key: 'spoofed-key', index: 0, op: 'add', relPath: 'x.txt', writtenSha256: sha256Text('x'), verified: true });
        return { ok: true, receipt: { receiptId: 'r-p3' } };
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const rec = coordinator.journal.latest(realKey);
    assert.equal(rec.intendedOps.length, 1);
    assert.equal(rec.appliedReceipts.length, 1);
    assert.equal(coordinator.journal.latest('spoofed-key'), null, '伪造 key 绝不能写入别的记录');
  });

  // ================================================================ ⑨ 变异：每条都必须被断言抓到
  const counter = { value: 0 };
  const loadMutant = (replacements) => {
    const source = fs.readFileSync(path.join(PROJECT_DIR, 'role-integration.js'), 'utf8');
    let text = source;
    for (const [from, to] of replacements) {
      assert.ok(text.includes(from), `变异锚点不存在（源码已变，请同步测试）：${from.slice(0, 70)}`);
      text = text.split(from).join(to);
    }
    for (const [name, abs] of Object.entries({
      './candidate-gate': path.join(PROJECT_DIR, 'candidate-gate.js'),
      './role-dependencies': path.join(PROJECT_DIR, 'role-dependencies.js'),
      './test-runner': path.join(PROJECT_DIR, 'test-runner.js'),
      './snapshot': path.join(PROJECT_DIR, 'snapshot.js'),
      './role-proc-time': path.join(PROJECT_DIR, 'role-proc-time.js'),
      './files': path.join(PROJECT_DIR, 'files.js'),
    })) {
      text = text.split(`require('${name}')`).join(`require(${JSON.stringify(abs)})`);
    }
    const file = path.join(tempDir('r11f-mutant-'), `mutant-${counter.value++}.js`);
    fs.writeFileSync(file, text);
    return { module: require(file), cleanup: () => fs.rmSync(path.dirname(file), { recursive: true, force: true }) };
  };

  const staleHashProbe = (mod) => {
    const base = tempDir('r11f-mut-base-');
    const cand = tempDir('r11f-mut-cand-');
    writeFiles(base, { 'app.js': 'v1\n' });
    writeFiles(cand, { 'app.js': 'v2\n' });
    const candidate = buildCandidate({ taskId: 'task-a', baselineDir: base, candidateDir: cand, paths: ['app.js'], entries: ['app.js'] });
    candidate.diff.files[0].baselineHash = sha256Text('stale');
    const check = mod.checkBaselineHashes({ candidate, baselineEntries: baselineEntriesOf(base) });
    return check.ok === true;
  };

  const orderProbe = (mod) => {
    const { base, cand, graph } = chainFixture();
    const config = buildCandidate({ taskId: 'z-config', baselineDir: base, candidateDir: cand, paths: ['z-config.js'], entries: ['z-config.js'] });
    const core = buildCandidate({ taskId: 'a-core', baselineDir: base, candidateDir: cand, paths: ['a-core.js'], entries: ['a-core.js'] });
    const feature = buildCandidate({ taskId: 'm-feature', baselineDir: base, candidateDir: cand, paths: ['m-feature.js'], entries: ['m-feature.js'] });
    const plan = mod.planMerge({ graph, candidates: [feature, config, core] });
    return plan.ok === true && plan.order.join(',') === 'a-core,m-feature,z-config';
  };

  const crossTreeProbe = (mod) => {
    const result = mod.evaluateReleaseGate(gateFixture({ tests: { treeHash: sha256Text('old-tree'), postTreeHash: sha256Text('old-tree') } }));
    return result.releaseAllowed === true;
  };

  const receiptProbe = (mod) => {
    const result = mod.evaluateReleaseGate(gateFixture({
      receipts: [
        { taskId: 'task-1', receiptId: 'receipt-1', frozenHash: TREE },
        { taskId: 'task-2', receiptId: null, frozenHash: TREE },
      ],
    }));
    return result.releaseAllowed === true;
  };

  const externalEditProbe = (mod) => {
    const { projectDir, binding, snapshot } = publishFixture();
    const journal = mod.createPublishJournal({ journalPath: path.join(tempDir('r11f-mut-journal-'), 'p.jsonl') });
    const ops = interruptedOps({ projectDir });
    const key = 'mut-key';
    journal.begin({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops });
    writeFiles(projectDir, { 'a.js': 'BOSS EDIT\n' });
    const result = mod.resumeInterruptedPublish({ binding, journal, key, baselineSnapshot: snapshot });
    // 违规表现：报告成功并把人家的编辑覆盖回基线。
    return result.ok === true && readRel(projectDir, 'a.js') === 'A0\n';
  };

  const applyingRetryProbe = async (mod) => {
    const dir = tempDir('r11f-mut-applying-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    const key = 'mut-applying';
    coordinator.journal.begin({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
    let applyCalls = 0;
    await coordinator.publishOnce({ key, ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; } });
    return applyCalls === 1;
  };

  const lockedRetryProbe = async (mod) => {
    const dir = tempDir('r11f-mut-locked-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    const key = 'mut-locked';
    coordinator.journal.begin({ key, baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
    coordinator.journal.abort({ key, reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    let applyCalls = 0;
    await coordinator.publishOnce({ key, ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; } });
    return applyCalls === 1;
  };

  const bindingLockProbe = async (mod) => {
    const dir = tempDir('r11fg-mut-binding-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    coordinator.journal.begin({ key: 'a', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
    coordinator.journal.abort({ key: 'a', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    let applyCalls = 0;
    await coordinator.publishOnce({ key: 'b', ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; } });
    // 违规表现：绑定已锁还换 key 发出去。
    return applyCalls === 1;
  };

  const nonOwnerUnlockProbe = (mod) => {
    const dir = tempDir('r11fg-mut-unlock-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    coordinator.journal.begin({ key: 'a', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
    coordinator.journal.abort({ key: 'a', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    // 显式给同一把 lockPath：这样「解开」只可能来自 actor 校验缺失，不是别的门挡住的。
    const result = mod.unlockBinding({
      journal: coordinator.journal,
      actor: 'worker',
      reason: '我自己想解开',
      lockPath: path.join(dir, 'publish.lock'),
    });
    // 违规表现：非 owner 也解开了。
    return result.ok === true;
  };

  const postCheckProbe = async (mod) => {
    const dir = tempDir('r11fg-mut-post-');
    let coordinator = null;
    let injected = false;
    const now = () => {
      if (!injected) {
        injected = true;
        coordinator.journal.begin({ key: 'ghost', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
        coordinator.journal.abort({ key: 'ghost', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
      }
      return Date.now();
    };
    coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
      now,
    });
    let applyCalls = 0;
    await coordinator.publishOnce({ key: 'mine', ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; } });
    // 违规表现：抢到锁后重读没挡住，照样发出去。
    return applyCalls === 1;
  };

  const journalUnlockProbe = (mod) => {
    const dir = tempDir('r11fh-mut-journal-unlock-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    seedRecord(coordinator, 'a');
    coordinator.journal.abort({ key: 'a', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    let wrote = false;
    try {
      // 绕开 unlockBinding，直接摸底层日志接口（apply 拿到的就是这类对象）。
      coordinator.journal.unlock({ actor: 'worker', reason: '我自己想解开' });
      wrote = true;
    } catch (_) {
      wrote = false;
    }
    // 违规表现：非 owner 直接把解锁记录写进日志。
    return wrote && coordinator.journal.records().some((rec) => rec.phase === mod.PUBLISH_PHASES.UNLOCKED);
  };

  const positionScopeProbe = async (mod) => {
    const dir = tempDir('r11fh-mut-position-');
    const journalPath = path.join(dir, 'journal.jsonl');
    const lockPath = path.join(dir, 'publish.lock');
    let coordinator = null;
    let injected = false;
    let lockNowCalls = 0;
    const now = () => {
      if (fs.existsSync(lockPath)) {
        lockNowCalls += 1;
        if (lockNowCalls === 2 && !injected) {
          injected = true;
          const rival = mod.createPublishJournal({ journalPath, now: Date.now });
          rival.begin({ key: 'late-key', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
          rival.abort({ key: 'late-key', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
        }
      }
      return Date.now();
    };
    coordinator = mod.createPublishCoordinator({
      journalPath,
      lockPath,
      waitMs: 100,
      waitIntervalMs: 5,
      now,
    });
    seedRecord(coordinator, 'a');
    coordinator.journal.abort({ key: 'a', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    await coordinator.unlock({ actor: 'owner', reason: '老板确认' });
    let applyCalls = 0;
    await coordinator.publishOnce({ key: 'c', ops: lockOps, apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; } });
    // 违规表现：扫描之后才写下的冲突被按位置整体放行，后续发布照发。
    return injected === true && applyCalls === 1;
  };

  const reservedKeyProbe = async (mod) => {
    const dir = tempDir('r11fh-mut-reserved-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    let applyCalls = 0;
    await coordinator.publishOnce({
      key: '@binding',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：保留 key 被当成普通发布 key 用了。
    return applyCalls === 1;
  };

  const readonlyViewProbe = async (mod) => {
    const dir = tempDir('r11fh-mut-readonly-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    let leaked = false;
    await coordinator.publishOnce({
      key: 'ro',
      ops: lockOps,
      apply: async ({ journal }) => {
        leaked = typeof journal.begin === 'function' && typeof journal.unlock === 'function';
        return { ok: true, receipt: { receiptId: 'r' } };
      },
    });
    // 违规表现：apply 拿到了能写日志的完整 journal。
    return leaked === true;
  };

  const publishIdProbe = async (mod) => {
    const dir = tempDir('r11fi-mut-pubid-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    const key = 'retry';
    const conflict = async () => ({ ok: false, code: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
    await coordinator.publishOnce({ key, ops: lockOps, apply: conflict });
    await coordinator.unlock({ actor: 'owner', reason: '处理一下' });
    coordinator.journal.markRolledBack({ key });
    await coordinator.publishOnce({ key, ops: lockOps, apply: conflict });
    let otherApply = 0;
    await coordinator.publishOnce({
      key: 'other',
      ops: lockOps,
      apply: async () => { otherApply += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：旧解锁按 publishId 顺手放行了新冲突。
    return otherApply === 1;
  };

  const numericKeyAliasProbe = async (mod) => {
    const dir = tempDir('r11fi-mut-numeric-alias-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    fs.appendFileSync(path.join(dir, 'journal.jsonl'), `${JSON.stringify({
      version: 1,
      journalFormatVersion: mod.JOURNAL_FORMAT_VERSION,
      revision: 0,
      updatedAt: Date.now(),
      key: 42,
      publishId: 'pub-legacy',
      phase: mod.PUBLISH_PHASES.ABORTED,
      locked: true,
      reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT,
    })}\n`);
    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: '42',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：字符串 "42" 借用数字 42 的诊断标签，把一条真实锁定当成自己名下放行了。
    return applyCalls === 1 || (result && result.published === true);
  };

  const falsyKeyDropProbe = async (mod) => {
    const dir = tempDir('r11fi-mut-falsy-key-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    const journalPath = path.join(dir, 'journal.jsonl');
    for (const legacyKey of [0, false, null, '']) {
      fs.appendFileSync(journalPath, `${JSON.stringify({
        version: 1,
        journalFormatVersion: mod.JOURNAL_FORMAT_VERSION,
        revision: 0,
        updatedAt: Date.now(),
        key: legacyKey,
        publishId: `pub-legacy-${String(legacyKey)}`,
        phase: mod.PUBLISH_PHASES.ABORTED,
        locked: true,
        reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT,
      })}\n`);
    }
    const seen = mod.scanBindingState(coordinator.journal);
    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'ordinary-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：读取层按真值把冲突行丢了，绑定看起来干净，随便一个 key 都能发。
    return applyCalls === 1 || (result && result.published === true) || seen.locks.length === 0;
  };

  const keyTypeProbe = async (mod) => {
    const dir = tempDir('r11fi-mut-keytype-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 42,
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：数字 key 被当成正常幂等键用了。
    return applyCalls === 1 || (result && result.published === true);
  };

  const defaultLockPathProbe = async (mod) => {
    const dir = tempDir('r11fi-mut-lockpath-');
    const journalPath = path.join(dir, 'journal.jsonl');
    const coordinator = mod.createPublishCoordinator({
      journalPath,
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    let injected = false;
    let unlockedOk = false;
    await coordinator.publishOnce({
      key: 'holder',
      ops: lockOps,
      apply: async () => {
        // 我正握着发布锁：此刻另写一条冲突，再用「缺 lockPath」的 unlockBinding 去解，本该被拒。
        const rival = mod.createPublishJournal({ journalPath, now: Date.now });
        rival.begin({ key: 'rival', baselineTreeHash: sha256Text('b'), finalTreeHash: sha256Text('f'), ops: lockOps });
        rival.abort({ key: 'rival', reason: mod.BLOCKER.EXTERNAL_EDIT_CONFLICT });
        injected = true;
        const res = mod.unlockBinding({ journal: coordinator.journal, actor: 'owner', reason: '绕过锁' });
        unlockedOk = Boolean(res && res.ok === true);
        return { ok: true, receipt: { receiptId: 'r-holder' } };
      },
    });
    // 违规表现：别人持锁期间，缺 lockPath 的 unlockBinding 另起一把锁把绑定解开了。
    return injected === true && unlockedOk === true;
  };

  const journalVersionProbe = async (mod) => {
    const dir = tempDir('r11g2-mut-journal-ver-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'journal.jsonl'),
      lockPath: path.join(dir, 'publish.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    fs.appendFileSync(path.join(dir, 'journal.jsonl'), `${JSON.stringify({
      version: 1,
      revision: 0,
      updatedAt: Date.now(),
      key: 'legacy-no-format-ver',
      phase: mod.PUBLISH_PHASES.COMPLETED,
    })}\n`);
    let applyCalls = 0;
    const result = await coordinator.publishOnce({
      key: 'normal-key',
      ops: lockOps,
      apply: async () => { applyCalls += 1; return { ok: true, receipt: { receiptId: 'r' } }; },
    });
    // 违规表现：读到缺少 journalFormatVersion 的记录仍放行发布。
    return applyCalls === 1 || (result && result.published === true);
  };

  const mutations = [
    {
      name: '忽略旧哈希（旧哈希不符也照样合并）',
      replacements: [[
        'if (!isHash(file.baselineHash) || file.baselineHash !== actual) {',
        'if (false) {',
      ]],
      probe: staleHashProbe,
    },
    {
      name: '丢掉拓扑边（按任务 ID 直接排）',
      replacements: [[
        'if (toUses.has(relPath) && !writes.get(to).has(relPath)) {',
        'if (false) {',
      ]],
      probe: orderProbe,
    },
    {
      name: '跨树使用绿灯（测试树散列不校验）',
      replacements: [[
        'expectedTreeHash: isHash(expectedTreeHash) ? expectedTreeHash : null,',
        'expectedTreeHash: null,',
      ]],
      probe: crossTreeProbe,
    },
    {
      name: '跳过敏感回执（空回执也放行）',
      replacements: [[
        'if (!hit || !hit.receiptId) {',
        'if (!hit) {',
      ]],
      probe: receiptProbe,
    },
    {
      name: '恢复时覆盖外部编辑',
      replacements: [[
        "else if (current.sha256 === op.beforeHash) states.push({ op, state: 'pending' });\n      else states.push({ op, state: 'conflict', expected: op.afterHash, actual: current.sha256 });",
        "else if (current.sha256 === op.beforeHash) states.push({ op, state: 'pending' });\n      else states.push({ op, state: 'applied' });",
      ]],
      probe: externalEditProbe,
    },
    {
      name: '去掉 applying 拦截（崩溃遗留也照发）',
      replacements: [[
        "      return {\n        code: 'RESUME_REQUIRED',",
        "      return null; // 变异点：applying 直接放行，下面的拦截不可达\n      return {\n        code: 'RESUME_REQUIRED',",
      ]],
      probe: applyingRetryProbe,
    },
    {
      name: '去掉 locked 拦截（外部编辑锁定后仍重发）',
      replacements: [[
        "      if (isLockedRecord(record)) {\n        return {\n          code: 'PUBLISH_LOCKED',",
        "      if (isLockedRecord(record)) {\n        return null; // 变异点：锁定记录直接放行\n        return {\n          code: 'PUBLISH_LOCKED',",
      ]],
      probe: lockedRetryProbe,
    },
    {
      name: '只查当前 key（恢复 FF 的旧行为，绑定级锁定失效）',
      replacements: [[
        '  const unknownLabels = new Set(state.unknownKeys);',
        '  const unknownLabels = new Set(); state.locked = []; // 变异点：不再扫整个绑定',
      ]],
      probe: bindingLockProbe,
    },
    {
      name: '恢复同名过滤（数字 42 的标签放行字符串 "42"）',
      replacements: [[
        '  const unknownLabels = new Set(state.unknownKeys);',
        "  const unknownLabels = new Set(); state.locked = state.locked.filter((other) => other === key); state.unknownKeys = []; // 变异点：标签参与同名过滤",
      ]],
      probe: numericKeyAliasProbe,
    },
    {
      name: '恢复按真值丢弃 key（0/false/null/空串冲突行读不到）',
      replacements: [[
        "        if (rec && typeof rec === 'object' && Object.prototype.hasOwnProperty.call(rec, 'key')) out.push(rec);",
        "        if (rec && typeof rec === 'object' && rec.key) out.push(rec); // 变异点：恢复按真值丢弃",
      ]],
      probe: falsyKeyDropProbe,
    },
    {
      name: '允许非 owner 解锁（谁都能把发布锁打开）',
      replacements: [[
        "  if (actor !== 'owner') {",
        '  if (false) { // 变异点：不校验 actor',
      ]],
      probe: nonOwnerUnlockProbe,
    },
    {
      name: 'postBlock 改成 null（抢锁后二次检查失效）',
      replacements: [[
        '      const postBlock = publishStateBlock(journal, key);',
        '      const postBlock = null; // 变异点：抢锁后不再重读日志',
      ]],
      probe: postCheckProbe,
    },
    {
      name: 'journal.unlock 去掉 owner 校验（底层接口可绕过）',
      replacements: [[
        "      // 校验落在真正写日志的这一层：调用方绕开 unlockBinding 直接摸到 journal 也解不开。\n      if (actor !== 'owner') {",
        "      // 校验落在真正写日志的这一层：调用方绕开 unlockBinding 直接摸到 journal 也解不开。\n      if (false) { // 变异点：不再校验 actor",
      ]],
      probe: journalUnlockProbe,
    },
    {
      name: '扫描改回按位置整体放行（解锁后新冲突被误清）',
      replacements: [[
        '} else if (rec.phase === PUBLISH_PHASES.ABORTED && isLockedRecord(rec) && !isCleared(rec)) {',
        '} else if (rec.phase === PUBLISH_PHASES.ABORTED && isLockedRecord(rec) && !(item.pos <= unlockPos)) { // 变异点：按位置整体放行',
      ]],
      probe: positionScopeProbe,
    },
    {
      name: '去掉保留 key 拦截（@binding 能当发布 key）',
      replacements: [[
        '  return typeof key === \'string\' && RESERVED_KEY_PATTERN.test(key);',
        '  return false; // 变异点：不再拦保留命名空间',
      ]],
      probe: reservedKeyProbe,
    },
    {
      name: 'apply 拿回完整 journal（写能力外泄）',
      replacements: [[
        '          journal: createReadOnlyJournalView(journal),',
        '          journal, // 变异点：写入口直接交给 apply',
      ]],
      probe: readonlyViewProbe,
    },
    {
      name: '恢复按 publishId 放行（旧解锁清掉同参数重发的新冲突）',
      replacements: [[
        '      next.lockId = isLockedRecord(next) ? createLockId(key, previous.revision, next.abortedAt) : null;',
        '      next.lockId = isLockedRecord(next) ? next.publishId : null; // 变异点：回到按 publishId 放行',
      ]],
      probe: publishIdProbe,
    },
    {
      name: '去掉 key 类型校验（数字 key 也照发）',
      replacements: [[
        "  if (typeof key !== 'string') {",
        "  if (typeof key !== 'string') { key = String(key); } // 变异点：类型不校验，一律转字符串放行\n  if (false) {",
      ]],
      probe: keyTypeProbe,
    },
    {
      name: 'unlockBinding 恢复默认锁路径（绕过发布锁解锁）',
      replacements: [[
        '  const lockPathError = validateLockPath(lockPath);\n  if (lockPathError) return { ok: false, code: lockPathError.code, detail: lockPathError.detail };\n\n  const claim = claimLock(lockPath, Date.now);',
        '  const effectiveLockPath = typeof lockPath === \'string\' && lockPath ? lockPath : `${journal.path}.unlock.lock`; // 变异点：退回默认锁路径\n  const claim = claimLock(effectiveLockPath, Date.now);',
      ]],
      probe: defaultLockPathProbe,
    },
    {
      name: '忽略日志格式版本号（缺 journalFormatVersion 仍放行发布）',
      replacements: [[
        '  const unsupportedVersion = !versionReport.valid;',
        '  const unsupportedVersion = false; // 变异点：忽略日志格式版本号校验',
      ]],
      probe: journalVersionProbe,
    },
  ];

  // R11-I3 新增变异（4 条：覆盖 role-publish-host.js 与 role-integration.js）
  const loadHostMutant = (replacements) => {
    const source = fs.readFileSync(path.join(PROJECT_DIR, 'role-publish-host.js'), 'utf8');
    let text = source;
    for (const [from, to] of replacements) {
      assert.ok(text.includes(from), `宿主变异锚点不存在（源码已变，请同步测试）：${from.slice(0, 70)}`);
      text = text.split(from).join(to);
    }
    for (const [name, abs] of Object.entries({
      './candidate-gate': path.join(PROJECT_DIR, 'candidate-gate.js'),
      './files': path.join(PROJECT_DIR, 'files.js'),
      './snapshot': path.join(PROJECT_DIR, 'snapshot.js'),
      './role-integration': path.join(PROJECT_DIR, 'role-integration.js'),
      './role-run': path.join(PROJECT_DIR, 'role-run.js'),
      '../workers/sandbox/launcher': path.join(WORKERS_DIR, 'sandbox', 'launcher.js'),
      '../workers/qoder-writer': path.join(WORKERS_DIR, 'qoder-writer.js'),
    })) {
      text = text.split(`require('${name}')`).join(`require(${JSON.stringify(abs)})`);
    }
    const file = path.join(tempDir('r11i3-mutant-'), `host-mutant-${counter.value++}.js`);
    fs.writeFileSync(file, text);
    return { module: require(file), cleanup: () => fs.rmSync(path.dirname(file), { recursive: true, force: true }) };
  };

  const unintendedIntentProbe = (mod) => {
    const { projectDir, binding, snapshot } = publishFixture();
    const journal = mod.createPublishJournal({ journalPath: path.join(tempDir('r11i3-mut-intent-'), 'j.jsonl') });
    const beforeA = hashRel(projectDir, 'a.js');
    const beforeB = hashRel(projectDir, 'b.js');
    writeFiles(projectDir, { 'a.js': 'A1\n', 'b.js': 'B1\n' });
    const key = 'intent-key';
    journal.begin({
      key,
      baselineTreeHash: sha256Text('b'),
      finalTreeHash: sha256Text('f'),
      intentTracking: true,
      ops: [
        { op: 'modify', relPath: 'a.js', beforeHash: beforeA, afterHash: hashRel(projectDir, 'a.js') },
        { op: 'modify', relPath: 'b.js', beforeHash: beforeB, afterHash: hashRel(projectDir, 'b.js') },
      ],
    });
    journal.recordOpIntent({ key, index: 0, op: 'modify', relPath: 'a.js', beforeHash: beforeA, afterHash: hashRel(projectDir, 'a.js') });
    const res = mod.resumeInterruptedPublish({ binding, journal, key, baselineSnapshot: snapshot });
    return res.ok === true && readRel(projectDir, 'b.js') === 'B0\n';
  };

  const keepApplyingProbe = async (mod) => {
    const dir = tempDir('r11i3-mut-keep-');
    const coordinator = mod.createPublishCoordinator({
      journalPath: path.join(dir, 'j.jsonl'),
      lockPath: path.join(dir, 'l.lock'),
      waitMs: 100,
      waitIntervalMs: 5,
    });
    const key = 'mid-fail-key';
    await coordinator.publishOnce({
      key,
      ops: lockOps,
      intentTracking: true,
      apply: async ({ recordIntent }) => {
        recordIntent({ index: 0, op: 'add', relPath: 'x.txt', beforeHash: null, afterHash: sha256Text('x') });
        return { ok: false, code: 'WRITE_FAILED', keepApplying: true, zeroWritesConfirmed: false };
      },
    });
    return coordinator.journal.latest(key).phase === mod.PUBLISH_PHASES.ABORTED;
  };

  const recoverySnapshotNullProbe = async (hostMod) => {
    const fx = makeProductionPublishFixture(
      { 'a.js': 'A0\n', 'b.js': 'B0\n' },
      { 'a.js': 'A1\n', 'b.js': 'B1\n' }
    );
    let s = 0;
    await rolePublishHost.executeProductionPublish({
      binding: fx.binding,
      coordinator: fx.coordinator,
      mergeCard: fx.mergeCard,
      mergeReceipt: fx.mergeReceipt,
      frozen: fx.frozen,
      gateResult: fx.gateResult,
      backupBaseDir: fx.backupBaseDir,
      onBeforeOp: () => { s += 1; if (s === 2) throw new Error('CRASH'); },
    });
    const rec = await hostMod.recoverBindingPublish({
      binding: fx.binding,
      dataDir: fx.dataDir,
      backupBaseDir: fx.backupBaseDir,
    });
    return rec.ok === false && Array.isArray(rec.resumed) && rec.resumed[0] && rec.resumed[0].error === 'SNAPSHOT_MISSING';
  };

  const uncertainLockReclaimProbe = async (hostMod) => {
    const fx = makeProductionPublishFixture({ 'a.js': 'A0\n' }, { 'a.js': 'A1\n' });
    fs.writeFileSync(fx.paths.lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), procStartTime: null }));
    const res = await hostMod.recoverBindingPublish({
      binding: fx.binding,
      dataDir: fx.dataDir,
      backupBaseDir: fx.backupBaseDir,
      probeLockOwner: () => ({ status: 'uncertain', reason: 'TEST_UNCERTAIN' }),
    });
    return res.reclaimed === true || fs.existsSync(fx.paths.lockPath) === false;
  };

  mutations.push(
    {
      name: 'R11-I3 去掉写前意图防线（未登记意图路径被误当成我方写入覆盖）',
      replacements: [[
        '    if (trackIntents && !intendedPaths.has(op.relPath)) {',
        '    if (false) { // 变异点：关闭未落意图路径防线',
      ]],
      probe: unintendedIntentProbe,
    },
    {
      name: 'R11-I3 去掉中途失败保活（部分写入失败直接 abort 丢弃 applying）',
      replacements: [[
        '          if (keepApplying) {',
        '          if (false) { // 变异点：中途失败不保持 applying',
      ]],
      probe: keepApplyingProbe,
    }
  );

  const hostMutations = [
    {
      name: 'R11-I3 恢复入口退回传 baselineSnapshot: null（断掉真实基线快照接入）',
      replacements: [[
        '        baselineSnapshot: snapRes.snapshot,',
        '        baselineSnapshot: null, // 变异点：恢复时退回传 null 快照',
      ]],
      probe: recoverySnapshotNullProbe,
    },
    {
      name: 'R11-I3 恢复入口放行 uncertain 锁属主（误删存活或复用锁）',
      replacements: [[
        "      if (!probe || probe.status !== 'dead') {",
        '      if (false) { // 变异点：uncertain/alive 也强行清锁',
      ]],
      probe: uncertainLockReclaimProbe,
    },
  ];

  await test('变异必须全部被抓到', async () => {
    for (const mutation of mutations) {
      const mutant = loadMutant(mutation.replacements);
      try {
        assert.equal(await mutation.probe(mutant.module), true, `${mutation.name}：变异体必须被断言判定为违规`);
      } finally {
        mutant.cleanup();
      }
    }
    for (const mutation of hostMutations) {
      const mutant = loadHostMutant(mutation.replacements);
      try {
        assert.equal(await mutation.probe(mutant.module), true, `${mutation.name}：宿主变异体必须被断言判定为违规`);
      } finally {
        mutant.cleanup();
      }
    }
  });

  // 真实实现的自检：每条探针在未变异源码上都应返回 false（拦住）。
  await test('真实实现自检：同款探针在未变异源码上全部拦住', async () => {
    assert.equal(staleHashProbe(integration), false);
    assert.equal(orderProbe(integration), false);
    assert.equal(crossTreeProbe(integration), false);
    assert.equal(receiptProbe(integration), false);
    assert.equal(externalEditProbe(integration), false);
    assert.equal(await applyingRetryProbe(integration), false);
    assert.equal(await lockedRetryProbe(integration), false);
    assert.equal(await bindingLockProbe(integration), false);
    assert.equal(await nonOwnerUnlockProbe(integration), false);
    assert.equal(await postCheckProbe(integration), false);
    assert.equal(journalUnlockProbe(integration), false);
    assert.equal(await positionScopeProbe(integration), false);
    assert.equal(await reservedKeyProbe(integration), false);
    assert.equal(await readonlyViewProbe(integration), false);
    assert.equal(await publishIdProbe(integration), false);
    assert.equal(await keyTypeProbe(integration), false);
    assert.equal(await defaultLockPathProbe(integration), false);
    assert.equal(await journalVersionProbe(integration), false);
    assert.equal(unintendedIntentProbe(integration), false);
    assert.equal(await keepApplyingProbe(integration), false);
    assert.equal(await recoverySnapshotNullProbe(rolePublishHost), false);
    assert.equal(await uncertainLockReclaimProbe(rolePublishHost), false);
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  (async () => {
    await runRoleIntegrationTests(test);
    for (const item of tests) {
      try {
        await item.fn();
        passed += 1;
        console.log('  ok  ' + item.name);
      } catch (err) {
        failed += 1;
        console.log('  FAIL ' + item.name);
        console.log('       ' + ((err && err.message) || String(err)).split('\n').join('\n       '));
        if (process.env.R11F_DEBUG) console.log(err && err.stack);
      }
    }
    for (const dir of tempDirs) {
      try { forceRemove(dir); } catch (_) { /* ignore */ }
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  })();
}

module.exports = { runRoleIntegrationTests };
