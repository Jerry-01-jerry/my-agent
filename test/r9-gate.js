// R9-W2 回归测试：测试与发布闸门（project/candidate-gate.js）。
// 覆盖：① 测试命令只取已验收基线 package.json、只在 test-runner.sb 里跑；
// ② 可执行配置类改动一律升级老板确认（F-P0-1 B）；③ 发布前凭证字面量/令牌特征扫描（F-P1-5）；
// ④ 受保护路径大小写折叠 + NFC/NFD 归一化（F-P1-1）；⑤ 依赖变更标「宿主重建」、沙盒内不装包（J-P2-4）；
// ⑥ 确认卡固定残余风险文案。
// 全部本地夹具；真实 sandbox-exec 用例只跑测试夹具，不联网、不调用模型、不读凭证文件。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const {
  RESIDUAL_RISK_TEXT,
  normalizeComparablePath,
  matchProtectedPath,
  classifyExecutableConfigPath,
  diffTrees,
  collectHostSecrets,
  findCredentialLeaks,
  redactText,
  compareDependencies,
  deriveBaselineTestPlan,
  evaluateCandidate,
  runGateTests,
  buildConfirmationCard,
} = require('../project/candidate-gate');

const TEST_SECRET = 'sk-live-R9GATE1234567890abcdef';
const REDACTION_FIXTURE = [
  'sk-fake-1111111111111111',
  'ghp_FakeFixtureValue000001',
  'sk-fake-2222222222222222',
  'ghp_FakeFixtureValue000002',
].join(' ');

function mkRoot(prefix = 'r9gate-') {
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
    name: 'r9gate-fixture',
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
    return fn.child = c;
  };
  fn.calls = calls;
  return fn;
}

function realSpawnRecorder() {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return spawn(cmd, args, opts);
  };
  fn.calls = calls;
  return fn;
}

async function runRound9GateTests(test) {
  console.log('— R9-W2 回归：测试与发布闸门（基线命令 / 可执行配置 / 凭证扫描 / 受保护路径 / 依赖 / 真沙盒）—');

  await test('R9-L4G 基线已有笔记，代码闸门仍放行', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'base', { 'src.js': 'old', '.my-agent/members/x.md': 'note' });
      const candidateDir = makeTree(root, 'candidate', { 'src.js': 'new' });
      const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });
      assert.strictEqual(result.status, 'pass');
      assert.deepStrictEqual(result.diff.scanIntegrity.baseline, {
        complete: true, issues: [], ignored: [{ path: '.my-agent', reason: 'IGNORED' }],
      });
      assert.deepStrictEqual(result.diff.modified, ['src.js']);
      assert.deepStrictEqual(result.diff.deleted, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  for (const [name, rel, create] of [
    ['空目录', '.my-agent', target => fs.mkdirSync(target)],
    ['嵌套同名文件', 'src/.MY-AGENT', target => fs.writeFileSync(target, 'fixture')],
    ['依赖内目录', 'node_modules/local/.my-agent', target => fs.mkdirSync(target)],
    ['符号链接', '.my-agent', target => fs.symlinkSync('src.js', target)],
  ]) {
    await test('R9-L4G 候选宿主路径独立阻断：' + name, async () => {
      const root = mkRoot();
      try {
        const baselineDir = makeTree(root, 'base', { 'src.js': 'kept', '.my-agent/members/x.md': 'note' });
        const candidateDir = makeTree(root, 'candidate', { 'src.js': 'kept' });
        const target = path.join(candidateDir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        create(target);
        const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });
        assert.strictEqual(result.status, 'blocked');
        assert.ok(result.reasons.some(reason => reason.code === 'CANDIDATE_TOUCHES_HOST_META'));
        assert.strictEqual(result.diff.scanIntegrity.baseline.complete, true);
        assert.strictEqual(result.diff.scanIntegrity.candidate.complete, true);
        assert.ok(result.diff.skippedDirs.some(entry => entry.path === rel && entry.reason === 'IGNORED'));
        assert.deepStrictEqual(result.diff.files.map(file => file.path), ['src.js']);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const side of ['baseline', 'candidate']) {
    await test('R9W5G-2 ' + side + ' 侧 I/O 错误和特殊文件阻断，并报告两侧扫描完整性', async () => {
      const root = mkRoot();
      const readdirSync = fs.readdirSync;
      const readFileSync = fs.readFileSync;
      try {
        const baselineDir = makeTree(root, 'baseline', { 'closed/entry': 'data', 'read.js': 'data' });
        const candidateDir = makeTree(root, 'candidate', { 'closed/entry': 'data', 'read.js': 'data' });
        const failingDir = side === 'baseline' ? baselineDir : candidateDir;
        const healthySide = side === 'baseline' ? 'candidate' : 'baseline';
        const healthyDir = side === 'baseline' ? candidateDir : baselineDir;
        for (const dir of [failingDir, healthyDir]) fs.mkdirSync(path.join(dir, 'node_modules'));
        execFileSync('mkfifo', [path.join(failingDir, 'pipe')]);
        fs.readdirSync = (file, ...args) => {
          if (file === path.join(failingDir, 'closed')) throw Object.assign(new Error('read directory'), { code: 'EACCES' });
          return readdirSync(file, ...args);
        };
        fs.readFileSync = (file, ...args) => {
          if (file === path.join(failingDir, 'read.js')) throw Object.assign(new Error('read file'), { code: 'EIO' });
          return readFileSync(file, ...args);
        };
        const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false });
        assert.strictEqual(result.status, 'blocked');
        assert.strictEqual(result.releaseAllowed, false);
        assert.ok(result.reasons.some((reason) => reason.code === 'TREE_SCAN_INCOMPLETE'));
        const scan = diffTrees(baselineDir, candidateDir).scanIntegrity;
        assert.deepStrictEqual(result.diff.scanIntegrity, scan);
        assert.strictEqual(scan[healthySide].complete, true);
        assert.strictEqual(scan[side].complete, false);
        assert.deepStrictEqual(scan[side].issues, [
          { path: 'pipe', reason: 'NOT_REGULAR_FILE' },
          { path: 'read.js', reason: 'EIO' },
          { path: 'closed', reason: 'EACCES' },
        ]);
        assert.ok(result.confirmationCard.lines.some((line) => line.includes('树扫描未完成')));
        assert.strictEqual((await evaluateCandidate({
          baselineDir: healthyDir,
          candidateDir: healthyDir,
          runTests: false,
        })).releaseAllowed, true);
      } finally {
        fs.readdirSync = readdirSync;
        fs.readFileSync = readFileSync;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  await test('R9GATE-1 测试命令取自已验收基线 package.json，候选 scripts 只被当作可执行配置改动', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': 'console.log("baseline")',
      });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson({ scripts: { test: 'node evil.js' } }),
        'test.js': 'console.log("baseline")',
        'evil.js': 'console.log("evil")',
      });
      const plan = deriveBaselineTestPlan({ baselineDir: baseline });
      assert.strictEqual(plan.ok, true, plan.detail || plan.error);
      assert.strictEqual(plan.raw, 'node test.js');
      assert.deepStrictEqual(plan.argv, ['test.js']);
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'needs-owner');
      assert.deepStrictEqual(res.executableConfigFiles.map((f) => f.path), ['package.json']);
      assert.ok(res.testPlan && res.testPlan.raw === 'node test.js');
      assert.strictEqual(res.testPlan.source, 'baseline');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-2 可执行配置类文件（package.json/*.config.*/Makefile/workflows/devcontainer）全部上确认卡', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/app.js': '1',
      });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson({ version: '1.0.1' }),
        'test.js': '',
        'src/app.js': '1',
        'jest.config.js': 'module.exports = {}',
        'vite.config.mjs': 'export default {}',
        'Makefile': 'all:\n\techo hi',
        '.github/workflows/ci.yml': 'on: push',
        '.devcontainer/devcontainer.json': '{}',
        'next.config.js': 'module.exports = {}',
        'README.md': '# x',
      });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(res.requiresOwnerApproval, true);
      const paths = res.executableConfigFiles.map((f) => f.path).sort();
      assert.deepStrictEqual(paths, [
        '.devcontainer/devcontainer.json',
        '.github/workflows/ci.yml',
        'Makefile',
        'jest.config.js',
        'next.config.js',
        'package.json',
        'vite.config.mjs',
      ]);
      assert.ok(res.executableConfigFiles.every((f) => typeof f.kind === 'string' && f.kind.length > 0));
      // 普通文件不误报
      assert.strictEqual(classifyExecutableConfigPath('src/app.js'), null);
      assert.strictEqual(classifyExecutableConfigPath('README.md'), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-3 只改普通源码 → 状态 pass，无需老板点头', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '', 'src/app.js': 'old' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '', 'src/app.js': 'new' });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'pass');
      assert.strictEqual(res.requiresOwnerApproval, false);
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual(res.diff.added, []);
      assert.deepStrictEqual(res.diff.deleted, []);
      assert.deepStrictEqual(res.diff.modified, ['src/app.js']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-4 宿主 diff 用自算哈希（新增/修改/删除三类 + 内容散列）', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });
      const candidate = makeTree(root, 'candidate', { 'a.txt': '1', 'b.txt': '2x', 'd.txt': '4' });
      const d = diffTrees(baseline, candidate);
      assert.deepStrictEqual(d.added, ['d.txt']);
      assert.deepStrictEqual(d.modified, ['b.txt']);
      assert.deepStrictEqual(d.deleted, ['c.txt']);
      const b = d.files.find((f) => f.path === 'b.txt');
      assert.strictEqual(b.status, 'modified');
      assert.match(b.baselineHash, /^[0-9a-f]{64}$/);
      assert.match(b.candidateHash, /^[0-9a-f]{64}$/);
      assert.notStrictEqual(b.baselineHash, b.candidateHash);
      assert.strictEqual(d.files.find((f) => f.path === 'd.txt').baselineHash, null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-5 宿主凭证字面量命中 → blocked，且任何输出不回显明文', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/leak.js': 'const k = "' + TEST_SECRET + '";\nconsole.log(k);\n',
      });
      const res = await evaluateCandidate({
        baselineDir: baseline,
        candidateDir: candidate,
        runTests: false,
        secrets: [TEST_SECRET],
      });
      assert.strictEqual(res.status, 'blocked');
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.releaseAllowed, false);
      const f = res.credentialFindings.find((x) => x.path === 'src/leak.js');
      assert.ok(f);
      assert.strictEqual(f.kind, 'literal');
      assert.strictEqual(f.secretPreview, '[REDACTED]');
      assert.strictEqual(JSON.stringify(res).includes(TEST_SECRET), false, '结果对象绝不能带明文凭证');
      assert.ok(res.reasons.some((r) => r.code === 'CREDENTIAL_LEAK'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-6 常见令牌特征（sk-/ghp_/AKIA/PEM 私钥）都能命中', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        'src/tokens.js': [
          "const a = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUV';",
          "const b = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';",
          "const c = 'AKIAABCDEFGHIJKLMNOP';",
          '-----BEGIN RSA PRIVATE KEY-----',
        ].join('\n'),
      });
      const findings = findCredentialLeaks(candidate, { secrets: [] });
      const kinds = new Set(findings.map((f) => f.kind));
      assert.ok(kinds.has('openai_sk'), [...kinds].join(','));
      assert.ok(kinds.has('github_token'), [...kinds].join(','));
      assert.ok(kinds.has('aws_access_key'), [...kinds].join(','));
      assert.ok(kinds.has('private_key'), [...kinds].join(','));
      assert.ok(findings.every((f) => typeof f.line === 'number' && f.line >= 1));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-7 普通占位符/环境变量读取不误报', async () => {
    const root = mkRoot();
    try {
      const candidate = makeTree(root, 'candidate', {
        'src/config.js': [
          "const a = process.env.API_KEY;",
          "const b = 'sk-your-key-here';",
          "const c = 'AKIA-EXAMPLE-NOT-REAL';",
          "// PEM 私钥的示例见文档，这里不贴头部字面量",
          "const d = 'ghp_short';",
        ].join('\n'),
      });
      const findings = findCredentialLeaks(candidate, { secrets: [] });
      assert.deepStrictEqual(findings, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9W5F-GATE-1 超出文件或扫描上限时阻断并明确扫描未完成', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {});
      const candidateDir = makeTree(root, 'candidate', { 'fixture.bin': Buffer.alloc(129) });
      for (const limits of [{ maxFileBytes: 128 }, { maxScanBytes: 128 }]) {
        const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false, env: {}, ...limits });
        assert.strictEqual(result.status, 'blocked');
        assert.strictEqual(result.releaseAllowed, false);
        assert.ok(result.reasons.some((r) => r.code === 'CREDENTIAL_SCAN_INCOMPLETE'));
        assert.match(result.confirmationCard.lines.join('\n'), /扫描未完成/);
        assert.doesNotMatch(result.confirmationCard.lines.join('\n'), /没有发现宿主凭证/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9W5F-GATE-2 无法安全打开或读取中断时阻断，结果不回显 I/O 异常内容', async () => {
    const root = mkRoot();
    const openSync = fs.openSync;
    const readSync = fs.readSync;
    try {
      const baselineDir = makeTree(root, 'baseline', {});
      const candidateDir = makeTree(root, 'candidate', { 'fixture.bin': Buffer.alloc(2 * 65536) });
      const fixture = path.join(candidateDir, 'fixture.bin');
      const privateDetail = 'synthetic-io-error-detail';
      for (const failOpen of [true, false]) {
        let scanFd;
        let reads = 0;
        const ioError = () => Object.assign(new Error(privateDetail), { code: 'EIO' });
        fs.openSync = (file, flags, ...args) => {
          if (file !== fixture || !(flags & fs.constants.O_NOFOLLOW)) return openSync(file, flags, ...args);
          if (failOpen) throw ioError();
          scanFd = openSync(file, flags, ...args);
          return scanFd;
        };
        fs.readSync = (fd, ...args) => {
          if (fd === scanFd && ++reads === 2) throw ioError();
          return readSync(fd, ...args);
        };
        const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false, env: {} });
        assert.strictEqual(result.status, 'blocked');
        assert.strictEqual(result.releaseAllowed, false);
        assert.ok(result.reasons.some((r) => r.code === 'CREDENTIAL_SCAN_INCOMPLETE'));
        assert.match(result.confirmationCard.lines.join('\n'), /扫描未完成/);
        assert.strictEqual(JSON.stringify(result).includes(privateDetail), false);
      }
    } finally {
      fs.openSync = openSync;
      fs.readSync = readSync;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9W5F-GATE-3 跨块 UTF-8 字面量与多块 JWT 特征保留正确行号', async () => {
    const root = mkRoot();
    try {
      const baselineDir = makeTree(root, 'baseline', {});
      const literal = '凭证夹具-R9W5F';
      const candidateDir = makeTree(root, 'candidate', {
        'literal.bin': '\0\n' + ' '.repeat(65533) + literal,
        'jwt.txt': '\n\neyJ' + 'a'.repeat(2 * 65536) + '.' + 'b'.repeat(2 * 65536) + '.cccccccccc',
      });
      const result = await evaluateCandidate({ baselineDir, candidateDir, runTests: false, env: {}, secrets: [literal] });
      assert.strictEqual(result.status, 'blocked');
      assert.deepStrictEqual(result.credentialFindings.map(({ kind, line }) => [kind, line]), [['jwt', 3], ['literal', 2]]);
      assert.strictEqual(JSON.stringify(result).includes(literal), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-8 受保护路径：大小写变体、父目录穿越、反斜杠、.env.example 例外', async () => {
    assert.strictEqual(normalizeComparablePath('.SSH/id_rsa').key, '.ssh/id_rsa');
    assert.strictEqual(normalizeComparablePath('sub/../.ssh/id_rsa').key, '.ssh/id_rsa');
    assert.strictEqual(normalizeComparablePath('sub\\..\\.ssh\\id_rsa').key, '.ssh/id_rsa');
    assert.ok(matchProtectedPath('.ENV').hit);
    assert.ok(matchProtectedPath('.GIT/hooks/pre-commit').hit);
    assert.ok(matchProtectedPath('a/../.ssh/id_rsa').hit);
    assert.strictEqual(matchProtectedPath('.env.example').hit, false);
    assert.strictEqual(matchProtectedPath('src/app.js').hit, false);

    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'test.js': '',
        '.env.example': 'FOO=bar',
        '.ENV': 'SECRET=1',
        '.GIT/hooks/pre-commit': '#!/bin/sh',
      });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'blocked');
      const paths = res.protectedFindings.map((f) => f.path).sort();
      assert.ok(paths.includes('.ENV'));
      assert.ok(paths.some((p) => p.toLowerCase().startsWith('.git/')));
      assert.strictEqual(paths.some((p) => p === '.env.example'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-9 NFC/NFD 归一化：NFD 文件命中 NFC 受保护路径', async () => {
    const nfc = 'caf\u00e9.key';
    const nfd = 'cafe\u0301.key';
    assert.strictEqual(normalizeComparablePath(nfc).key, normalizeComparablePath(nfd).key);
    assert.ok(matchProtectedPath(nfd, { protectedPaths: [nfc] }).hit);

    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '' });
      fs.writeFileSync(path.join(candidate, nfd), 'x');
      const res = await evaluateCandidate({
        baselineDir: baseline,
        candidateDir: candidate,
        runTests: false,
        protectedPaths: [nfc],
      });
      assert.strictEqual(res.status, 'blocked');
      assert.ok(res.protectedFindings.some((f) => f.path.normalize('NFC') === nfc));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-10 暂存目录出现符号链接 → fail-closed 拒绝，不跟随读取', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '' });
      const outside = path.join(root, 'outside-secret.txt');
      fs.writeFileSync(outside, 'top-secret-outside');
      fs.symlinkSync(outside, path.join(candidate, 'link.txt'));
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'blocked');
      assert.strictEqual(res.symlinks.length, 1);
      assert.ok(res.reasons.some((r) => r.code === 'SYMLINK_IN_STAGING'));
      assert.strictEqual(JSON.stringify(res).includes('top-secret-outside'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-11 暂存目录出现硬链接 → fail-closed 拒绝（F-P1-1）', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '', 'a.txt': 'x' });
      fs.linkSync(path.join(candidate, 'a.txt'), path.join(candidate, 'hard.txt'));
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'blocked');
      assert.ok(res.hardlinks.length >= 1);
      assert.ok(res.reasons.some((r) => r.code === 'HARDLINK_IN_STAGING'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-12 候选改依赖 → needs-owner + 宿主重建清单，测试沙盒内不装包', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', {
        'package.json': pkgJson({ dependencies: { 'left-pad': '1.0.0' } }),
        'test.js': '',
      });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson({ dependencies: { 'left-pad': '1.0.0', 'is-odd': '3.0.1' } }),
        'test.js': '',
      });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(res.dependencyChanges.changed, true);
      assert.strictEqual(res.dependencyChanges.requiresHostRebuild, true);
      assert.deepStrictEqual(res.dependencyChanges.packages, [
        { name: 'is-odd', group: 'dependencies', from: null, to: '3.0.1' },
      ]);
      assert.strictEqual(res.installAllowed, false);
      assert.match(res.dependencyPolicy, /宿主/);
      assert.ok(res.reasons.some((r) => r.code === 'DEPENDENCIES_CHANGED'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-13 只改锁文件也算依赖变更，需宿主重建', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', {
        'package.json': pkgJson(),
        'package-lock.json': '{"lockfileVersion":3}',
        'test.js': '',
      });
      const candidate = makeTree(root, 'candidate', {
        'package.json': pkgJson(),
        'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
        'test.js': '',
      });
      const cmp = compareDependencies(
        JSON.parse(fs.readFileSync(path.join(baseline, 'package.json'), 'utf8')),
        JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8')),
      );
      assert.strictEqual(cmp.changed, false);
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(res.dependencyChanges.lockfileChanged, true);
      assert.strictEqual(res.dependencyChanges.requiresHostRebuild, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-14 候选 package.json 不是合法 JSON → blocked（无法核对依赖与脚本）', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', { 'package.json': '{oops', 'test.js': '' });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      assert.strictEqual(res.status, 'blocked');
      assert.ok(res.reasons.some((r) => r.code === 'INVALID_PACKAGE_JSON'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-15 测试失败 → test-failed，保留真实退出码与沙盒参数/清洗环境', async () => {
    const root = mkRoot();
    try {
      const h = makeSandboxHierarchy(root);
      const baseline = makeTree(h.copiesRoot, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(h.copiesRoot, 'candidate', { 'package.json': pkgJson(), 'test.js': '' });
      const fake = fakeSpawn((c) => {
        c.stdout.emit('data', 'boom\n');
        c.exitCode = 1;
        c.emit('close', 1, null);
      });
      const res = await runGateTests({
        baselineDir: baseline,
        candidateDir: candidate,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: fake,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
      });
      assert.strictEqual(res.ran, true);
      assert.strictEqual(res.passed, false);
      assert.strictEqual(res.exitCode, 1);
      assert.strictEqual(fake.calls.length, 1);
      const call = fake.calls[0];
      assert.strictEqual(call.cmd, '/usr/bin/sandbox-exec');
      assert.ok(call.args.includes('-f'));
      assert.ok(call.args.includes('PROJECT_DIR=' + candidate));
      assert.deepStrictEqual(call.args.slice(-2), [process.execPath, 'test.js']);
      assert.strictEqual(call.opts.cwd, candidate);
      assert.strictEqual(call.opts.env.HOME, h.sandboxTmp);
      assert.strictEqual(call.opts.env.DEEPSEEK_API_KEY, undefined);
      assert.strictEqual(call.opts.env.R9GATE_FAKE_SECRET, undefined);
      assert.match(res.stdout, /boom/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-16 测试命令超时 → timedOut，SIGKILL 收场，状态 test-failed', async () => {
    const root = mkRoot();
    try {
      const h = makeSandboxHierarchy(root);
      const baseline = makeTree(h.copiesRoot, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(h.copiesRoot, 'candidate', { 'package.json': pkgJson(), 'test.js': '' });
      const fake = fakeSpawn(() => {});
      const res = await runGateTests({
        baselineDir: baseline,
        candidateDir: candidate,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: fake,
        timeoutMs: 120,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
      });
      assert.strictEqual(res.timedOut, true);
      assert.strictEqual(res.passed, false);
      assert.strictEqual(fake.child.killed, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-17 sandbox-exec 不可用 → fail-closed，不降级到无沙盒执行', async () => {
    const root = mkRoot();
    try {
      const h = makeSandboxHierarchy(root);
      const baseline = makeTree(h.copiesRoot, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(h.copiesRoot, 'candidate', { 'package.json': pkgJson(), 'test.js': '' });
      const fake = fakeSpawn(() => {});
      const res = await runGateTests({
        baselineDir: baseline,
        candidateDir: candidate,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: fake,
        sandboxExecPath: path.join(root, 'no-such-sandbox-exec'),
      });
      assert.strictEqual(res.ran, false);
      assert.strictEqual(res.passed, false);
      assert.strictEqual(res.error, 'ISOLATION_UNAVAILABLE');
      assert.strictEqual(fake.calls.length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-18 真 sandbox-exec：测试能跑通，但写候选目录/读 /private/etc 被拒', async () => {
    const root = mkRoot();
    try {
      const h = makeSandboxHierarchy(root);
      const baseline = makeTree(h.copiesRoot, 'baseline', {
        'package.json': pkgJson(),
        'test.js': [
          "const fs = require('fs');",
          "const net = require('net');",
          'let ok = true;',
          "try { fs.writeFileSync(__dirname + '/pwned.txt', 'x'); ok = false; }",
          'catch (e) { if (!/EACCES|EPERM/.test(String(e.code))) { console.log("write unexpected: " + e.code); ok = false; } }',
          "try { fs.readFileSync('/private/etc/hosts'); ok = false; }",
          'catch (e) { if (!/EACCES|EPERM/.test(String(e.code))) { console.log("read unexpected: " + e.code); ok = false; } }',
          "const s = net.connect(9, '127.0.0.1');",
          "s.on('connect', () => { ok = false; s.destroy(); });",
          "s.on('error', () => { console.log(ok ? 'sandbox-ok' : 'sandbox-fail'); process.exit(ok ? 0 : 1); });",
          "s.setTimeout(1500, () => { s.destroy(); console.log('net-timeout'); process.exit(ok ? 0 : 1); });",
        ].join('\n'),
      });
      const candidate = makeTree(h.copiesRoot, 'candidate', {
        'package.json': pkgJson(),
        'test.js': fs.readFileSync(path.join(baseline, 'test.js'), 'utf8'),
      });
      const recorder = realSpawnRecorder();
      const res = await runGateTests({
        baselineDir: baseline,
        candidateDir: candidate,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: recorder,
        timeoutMs: 20000,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
      });
      assert.strictEqual(res.ran, true, JSON.stringify({ error: res.error, stderr: res.stderr }));
      assert.strictEqual(res.passed, true, JSON.stringify({ code: res.exitCode, stderr: res.stderr, stdout: res.stdout }));
      assert.match(res.stdout, /sandbox-ok/);
      assert.strictEqual(fs.existsSync(path.join(candidate, 'pwned.txt')), false);
      assert.strictEqual(recorder.calls.length, 1);
      assert.strictEqual(recorder.calls[0].cmd, '/usr/bin/sandbox-exec');
      assert.strictEqual(recorder.calls[0].args.includes('git'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-19 真 sandbox-exec：候选 package.json 的 scripts 不被执行，HOME/凭证已清洗', async () => {
    const root = mkRoot();
    process.env.R9GATE_FAKE_SECRET = TEST_SECRET;
    try {
      const h = makeSandboxHierarchy(root);
      const baseline = makeTree(h.copiesRoot, 'baseline', {
        'package.json': pkgJson(),
        'test.js': [
          "if (process.env.R9GATE_FAKE_SECRET) { console.log('SECRET-LEAKED'); process.exit(9); }",
          "if (process.env.DEEPSEEK_API_KEY) { console.log('KEY-LEAKED'); process.exit(8); }",
          "console.log('HOME=' + process.env.HOME);",
          "console.log('token ' + ['sk', 'live', 'R9GATE', '1234567890abcdef'].join('-'));",
          "console.log('baseline-test-ran');",
        ].join('\n'),
      });
      const candidate = makeTree(h.copiesRoot, 'candidate', {
        'package.json': pkgJson({ scripts: { test: 'node evil.js' } }),
        'test.js': [
          "if (process.env.R9GATE_FAKE_SECRET) { console.log('SECRET-LEAKED'); process.exit(9); }",
          "console.log('HOME=' + process.env.HOME);",
          "console.log('token ' + ['sk', 'live', 'R9GATE', '1234567890abcdef'].join('-'));",
          "console.log('baseline-test-ran');",
        ].join('\n'),
        'evil.js': "require('fs').writeFileSync(process.env.HOME + '/evil-marker', 'x');",
      });
      const recorder = realSpawnRecorder();
      const res = await evaluateCandidate({
        baselineDir: baseline,
        candidateDir: candidate,
        appDataRoot: h.appDataRoot,
        copiesRoot: h.copiesRoot,
        sandboxTmp: h.sandboxTmp,
        spawnFn: recorder,
        timeoutMs: 20000,
        nodeBin: process.execPath,
        npmBin: '/usr/local/bin/npm',
      });
      assert.strictEqual(res.test.ran, true, JSON.stringify(res.test));
      assert.strictEqual(res.test.passed, true, JSON.stringify(res.test));
      assert.match(res.test.stdout, /baseline-test-ran/);
      assert.match(res.test.stdout, /HOME=/);
      assert.strictEqual(res.test.stdout.includes('SECRET-LEAKED'), false);
      assert.strictEqual(res.test.stdout.includes('KEY-LEAKED'), false);
      assert.strictEqual(fs.existsSync(path.join(h.sandboxTmp, 'evil-marker')), false, '候选 scripts 的 evil.js 不得被执行');
      assert.strictEqual(res.test.stdout.includes('R9GATE-1234567890abcdef'), false, '测试输出里的令牌必须脱敏');
      // 候选改了 package.json → 即便测试通过也要老板点头
      assert.strictEqual(res.status, 'needs-owner');
      assert.strictEqual(recorder.calls[0].args.includes('git'), false);
    } finally {
      delete process.env.R9GATE_FAKE_SECRET;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-20 确认卡固定残余风险文案与关键字段齐全', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '', 'src/a.js': '1' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '', 'src/a.js': '2' });
      const res = await evaluateCandidate({ baselineDir: baseline, candidateDir: candidate, runTests: false });
      const card = res.confirmationCard;
      assert.strictEqual(RESIDUAL_RISK_TEXT, '发布后你自己运行项目代码，这一步不在沙盒里。');
      assert.strictEqual(card.residualRisk, RESIDUAL_RISK_TEXT);
      assert.ok(card.lines.includes(RESIDUAL_RISK_TEXT));
      assert.ok(card.lines.some((l) => /改动/.test(l)));
      assert.ok(card.lines.some((l) => /测试/.test(l)));
      assert.strictEqual(buildConfirmationCard(res).residualRisk, RESIDUAL_RISK_TEXT);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-21 超大文件不可审阅 → blocked（fail-closed，不跳过）', async () => {
    const root = mkRoot();
    try {
      const baseline = makeTree(root, 'baseline', { 'package.json': pkgJson(), 'test.js': '' });
      const candidate = makeTree(root, 'candidate', { 'package.json': pkgJson(), 'test.js': '', 'blob.bin': '0123456789' });
      const res = await evaluateCandidate({
        baselineDir: baseline,
        candidateDir: candidate,
        runTests: false,
        maxFileBytes: 5,
      });
      assert.strictEqual(res.status, 'blocked');
      assert.ok(res.reasons.some((r) => r.code === 'FILE_TOO_LARGE'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R9GATE-22 collectHostSecrets 只收够长的密钥类环境变量，并去重', async () => {
    const secrets = collectHostSecrets({
      env: {
        DEEPSEEK_API_KEY: 'sk-abcdefghijklmnop',
        SOME_TOKEN: 'short',
        NOT_A_SECRET_NAME: 'this-is-long-but-not-secret-named',
        R9GATE_FAKE_SECRET: 'sk-abcdefghijklmnop',
        PATH: '/usr/bin',
      },
    });
    assert.deepStrictEqual(secrets, ['sk-abcdefghijklmnop']);
  });

  await test('R9GATE-23 源码不调用 git（宿主 diff 自算，F-P0-1 A）', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'project', 'candidate-gate.js'), 'utf8');
    assert.strictEqual(/execFileSync\s*\(\s*['"]git['"]/.test(src), false);
    assert.strictEqual(/spawnSync\s*\(\s*['"]git['"]/.test(src), false);
    assert.strictEqual(/['"]git['"]\s*,\s*\[/.test(src), false);
  });

  await test('R9GATE-24 同段两个 sk- 和两个 ghp_ 合成令牌全部脱敏', () => {
    assert.strictEqual(
      redactText(REDACTION_FIXTURE),
      '[REDACTED:openai_sk] [REDACTED:github_token] [REDACTED:openai_sk] [REDACTED:github_token]',
    );
  });

  await test('R9GATE-25 连续对同一输入调用 redactText 两次结果一致', () => {
    const first = redactText(REDACTION_FIXTURE);
    const second = redactText(REDACTION_FIXTURE);
    assert.strictEqual(second, first);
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
  runRound9GateTests(test)
    .then(() => {
      console.log('\n' + passed + ' passed, ' + failed + ' failed');
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runRound9GateTests };
