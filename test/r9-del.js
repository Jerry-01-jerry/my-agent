// R9-DEL 回归测试：Qoder 候选含删除/移动普通文件须老板确认（project/candidate-gate.js）。
// 覆盖：① diff.deleted 非空（含直接删除与重命名/移动）→ status needs-owner，reasons 含 CANDIDATE_DELETES_FILES 并列出被删相对路径；
// ② 确认前真实项目目录（baselineDir）零写入、零删除；③ 只增改不删仍为 pass（不误伤）；
// ④ 沙盒测试通过与失败分支 + 硬拦截（凭证泄露）优先于 needs-owner + .my-agent/ 宿主元数据不误判删除。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
  RESIDUAL_RISK_TEXT,
  evaluateCandidate,
} = require('../project/candidate-gate');

function mkRoot(prefix = 'r9del-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeTree(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

function pkgJson(extra = {}) {
  return JSON.stringify({
    name: 'r9del-fixture',
    version: '1.0.0',
    scripts: { test: 'node test.js' },
    ...extra,
  }, null, 2);
}

// 满足 gen-profile.validateTrustedCopyHierarchy 的最小 0700 层级。
function makeSandboxHierarchy(root) {
  const appDataRoot = path.join(root, 'appdata');
  const copiesRoot = path.join(appDataRoot, 'copies');
  const sandboxTmp = path.join(root, 'sbx-tmp');
  for (const d of [appDataRoot, copiesRoot, sandboxTmp]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(appDataRoot, 0o700);
  fs.chmodSync(copiesRoot, 0o700);
  fs.chmodSync(sandboxTmp, 0o700);
  return { appDataRoot, copiesRoot, sandboxTmp };
}

function fakeChild() {
  const { EventEmitter } = require('events');
  const c = new EventEmitter();
  c.pid = 0;
  c.exitCode = null;
  c.signalCode = null;
  c.stdout = new EventEmitter();
  c.stdout.setEncoding = () => {};
  c.stderr = new EventEmitter();
  c.stderr.setEncoding = () => {};
  c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
}

function fakeSpawn(behavior) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const c = fakeChild();
    calls.push({ cmd, args, opts });
    if (behavior) setImmediate(() => behavior(c, calls.length - 1));
    return (fn.child = c);
  };
  fn.calls = calls;
  return fn;
}

function snapshotDir(dir) {
  const out = [];
  function walk(relDir) {
    const absDir = relDir ? path.join(dir, relDir) : dir;
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(rel);
      } else if (ent.isFile()) {
        const buf = fs.readFileSync(abs);
        out.push({
          rel,
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        });
      }
    }
  }
  walk('');
  return out;
}

async function runR9DelTests(test) {
  console.log('— R9-DEL 回归：Qoder 候选含删除/移动普通文件须老板确认 —');

  await test('R9DEL-1 候选删除普通文件 → status needs-owner，reasons 含 CANDIDATE_DELETES_FILES 与相对路径，确认卡列出清单，确认前真实项目目录零写入', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/keep.js': 'v1',
        'src/remove.js': 'gone',
        'docs/old.md': 'legacy',
      });
      const candidateDir = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/keep.js': 'v2',
      });
      const before = snapshotDir(baselineDir);
      const res = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });

      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.releaseAllowed, true);
      assert.strictEqual(res.requiresOwnerApproval, true);
      assert.deepStrictEqual(res.diff.deleted, ['docs/old.md', 'src/remove.js']);
      assert.deepStrictEqual(res.deletedFiles, ['docs/old.md', 'src/remove.js']);

      const delReason = res.reasons.find((r) => r.code === 'CANDIDATE_DELETES_FILES');
      assert.ok(delReason, 'reasons 必须包含 CANDIDATE_DELETES_FILES');
      assert.deepStrictEqual(delReason.paths, ['docs/old.md', 'src/remove.js']);
      assert.ok(
        delReason.detail.includes('docs/old.md') && delReason.detail.includes('src/remove.js'),
        'reason detail 必须列出被删相对路径',
      );
      assert.ok(
        res.confirmationCard.lines.some((l) => l.includes('docs/old.md') && l.includes('src/remove.js')),
        '确认卡必须列出被删文件路径清单',
      );
      assert.strictEqual(res.confirmationCard.residualRisk, RESIDUAL_RISK_TEXT);
      assert.deepStrictEqual(snapshotDir(baselineDir), before, '确认前真实项目目录必须零写入/零删除');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9DEL-2 候选移动/重命名普通文件 → 旧路径进 diff.deleted 与 CANDIDATE_DELETES_FILES，status needs-owner，确认前真实项目目录零写入', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/legacy/util.js': 'export const x = 1;\n',
      });
      const candidateDir = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/core/helper.js': 'export const x = 1;\n',
      });
      const before = snapshotDir(baselineDir);
      const res = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });

      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(res.requiresOwnerApproval, true);
      assert.strictEqual(res.releaseAllowed, true);
      assert.deepStrictEqual(res.diff.deleted, ['src/legacy/util.js']);
      assert.deepStrictEqual(res.diff.added, ['src/core/helper.js']);
      assert.deepStrictEqual(res.deletedFiles, ['src/legacy/util.js']);

      const delReason = res.reasons.find((r) => r.code === 'CANDIDATE_DELETES_FILES');
      assert.ok(delReason);
      assert.deepStrictEqual(delReason.paths, ['src/legacy/util.js']);
      assert.ok(delReason.detail.includes('src/legacy/util.js'));
      assert.ok(res.confirmationCard.lines.some((l) => l.includes('src/legacy/util.js')));
      assert.deepStrictEqual(snapshotDir(baselineDir), before);
      assert.strictEqual(fs.existsSync(path.join(baselineDir, 'src/core/helper.js')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9DEL-3 开启沙盒测试且测试通过时，含删除仍判 needs-owner 且确认前真实项目目录零写入；测试失败时判 test-failed', async () => {
    const root = mkRoot();
    try {
      const h = makeSandboxHierarchy(root);
      const baselineDir = makeTree(h.copiesRoot, 'baseline', {
        'package.json': pkgJson(),
        'test.js': 'console.log("ok");\n',
        'src/drop.js': 'bye\n',
      });
      const candidateDir = makeTree(h.copiesRoot, 'candidate', {
        'package.json': pkgJson(),
        'test.js': 'console.log("ok");\n',
      });
      const before = snapshotDir(baselineDir);

      const hasRealSandbox = fs.existsSync('/usr/bin/sandbox-exec');
      const passSpawn = hasRealSandbox
        ? spawn
        : fakeSpawn((c) => {
            c.stdout.emit('data', 'ok\n');
            c.exitCode = 0;
            c.emit('close', 0, null);
          });

      const resPass = await evaluateCandidate({
        baselineDir,
        candidateDir,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: passSpawn,
        timeoutMs: 20000,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
        runTests: true,
      });
      assert.strictEqual(resPass.test.ran, true, JSON.stringify(resPass.test));
      assert.strictEqual(resPass.test.passed, true, JSON.stringify(resPass.test));
      assert.strictEqual(resPass.status, 'needs-owner');
      assert.strictEqual(resPass.requiresOwnerApproval, true);
      assert.ok(resPass.reasons.some((r) => r.code === 'CANDIDATE_DELETES_FILES'));
      assert.deepStrictEqual(snapshotDir(baselineDir), before);

      const failSpawn = fakeSpawn((c) => {
        c.stderr.emit('data', 'test failed\n');
        c.exitCode = 1;
        c.emit('close', 1, null);
      });
      const resFail = await evaluateCandidate({
        baselineDir,
        candidateDir,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: failSpawn,
        timeoutMs: 20000,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
        runTests: true,
      });
      assert.strictEqual(resFail.status, 'test-failed');
      assert.strictEqual(resFail.releaseAllowed, false);
      assert.strictEqual(resFail.requiresOwnerApproval, false);
      assert.ok(resFail.reasons.some((r) => r.code === 'TESTS_FAILED'));
      assert.ok(resFail.reasons.some((r) => r.code === 'CANDIDATE_DELETES_FILES'));
      assert.deepStrictEqual(snapshotDir(baselineDir), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9DEL-4 只新增与修改普通文件、无删除 → 仍为 pass（不误伤），不触发 CANDIDATE_DELETES_FILES', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/a.js': 'old',
      });
      const candidateDir = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/a.js': 'new',
        'src/b.js': 'added',
      });
      const res = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });

      assert.strictEqual(res.status, 'pass');
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.releaseAllowed, true);
      assert.strictEqual(res.requiresOwnerApproval, false);
      assert.deepStrictEqual(res.diff.deleted, []);
      assert.deepStrictEqual(res.deletedFiles, []);
      assert.strictEqual(res.reasons.some((r) => r.code === 'CANDIDATE_DELETES_FILES'), false);
      assert.strictEqual(res.confirmationCard.lines.some((l) => l.includes('删除/移动文件')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9DEL-5 含删除同时命中硬拦截（凭证泄露）→ blocked 优先于 needs-owner，releaseAllowed 为 false，真实项目目录零写入', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/old.js': 'keep',
      });
      const candidateDir = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/leak.js': "const t = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';\n",
      });
      const before = snapshotDir(baselineDir);
      const res = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });

      assert.strictEqual(res.status, 'blocked');
      assert.strictEqual(res.releaseAllowed, false);
      assert.strictEqual(res.requiresOwnerApproval, false);
      assert.ok(res.reasons.some((r) => r.code === 'CREDENTIAL_LEAK'));
      assert.ok(res.reasons.some((r) => r.code === 'CANDIDATE_DELETES_FILES'));
      assert.deepStrictEqual(snapshotDir(baselineDir), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9DEL-6 基线含 .my-agent/ 宿主元数据而候选无该目录 → 不误判删除，仍为 pass', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {
        'src/a.js': 'v1',
        '.my-agent/members/x.md': 'note',
      });
      const candidateDir = makeTree(root, 'candidate', {
        'src/a.js': 'v2',
      });
      const res = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });

      assert.strictEqual(res.status, 'pass');
      assert.strictEqual(res.requiresOwnerApproval, false);
      assert.deepStrictEqual(res.diff.deleted, []);
      assert.deepStrictEqual(res.deletedFiles, []);
      assert.strictEqual(res.reasons.some((r) => r.code === 'CANDIDATE_DELETES_FILES'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log('  ok  ' + name);
    } catch (err) {
      failed++;
      console.log('FAIL  ' + name + '\n      ' + ((err && err.stack) || err));
    }
  };
  runR9DelTests(test)
    .then(() => {
      console.log('\n' + passed + ' passed, ' + failed + ' failed');
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runR9DelTests };
