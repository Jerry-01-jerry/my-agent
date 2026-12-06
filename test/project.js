// 第六轮项目模式后端单元测试（纯 Node，无真实网络/真实 Codex 调用，不读写 .env）。
// 覆盖 docs/round6-arch.md「验收用例」与 tasks/12-round6.md「验收」全部核心项。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const {
  APP_ROOT,
  validateProjectFolder,
  createFolderRegistry,
  revalidateBinding,
  readSafeFile,
  writeSafeFileAtomic,
  enumerateProjectFiles,
  readProjectMd,
  writeProjectMdManaged,
  createProjectLockManager,
  MANAGED_START,
  MANAGED_END,
} = require('../project/files');
const {
  createSnapshot,
  computeDiff,
  detectAndRestoreViolations,
  previewUndo,
  undoRound,
} = require('../project/snapshot');
const {
  probeSandboxExec,
  parseTestCommand,
  computeTestConfigFingerprint,
  diffTestConfigFingerprint,
  collectHomeExeReadDirs,
  runProjectTests,
} = require('../project/test-runner');
const { createFileToolHandler } = require('../workers/file-server');
const { createCodexWorker } = require('../workers/codex');
const { createWorkerRegistry } = require('../workers');
const {
  loadLeaderSkill,
  validateRoundPlan,
  extractRoundIssueKeys,
  updateIssueStreaks,
  runIndependentReview,
  createProjectManager,
} = require('../project/run');
const { createGroupChat } = require('../group-chat');
const { createLeader } = require('../leader');
const envModule = require('../providers/env');
const deepseek = require('../providers/deepseek');
const kimi = require('../providers/kimi');
const providersIndex = require('../providers');

function makeTempDir(prefix = 'my-agent-r6-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      HOME: os.tmpdir(),
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
}

function makeFakeCodexScript(dir, scriptBody) {
  const binPath = path.join(dir, 'fake-codex.js');
  fs.writeFileSync(binPath, '#!' + process.execPath + '\n' + scriptBody, { mode: 0o755 });
  return binPath;
}

function startLocalServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      requests.push({ body, headers: req.headers, url: req.url });
      handler(body, req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port + '/chat/completions',
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function sseJsonReply(content) {
  return (
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) + '\n\n' +
    'data: [DONE]\n\n'
  );
}

async function runProjectTestsSuite(test) {
  console.log('— 第六轮项目模式：文件夹黑名单、文件边界、PROJECT.md 与目录锁 —');

  await test('R6 文件：文件夹黑名单（根/家/系统/应用祖先自身子树/凭证子树/外置git/子目录拒，正常项目可选）', async () => {
    const tmp = makeTempDir('r6-folder-');
    try {
      // 正常临时项目可选
      const okProj = path.join(tmp, 'good-proj');
      fs.mkdirSync(okProj);
      const okRes = validateProjectFolder(okProj);
      assert.strictEqual(okRes.ok, true, JSON.stringify(okRes));
      assert.strictEqual(okRes.isGitRepo, false);

      // 根目录、家目录、系统目录、my-agent 自身/上级/子目录均拒
      assert.strictEqual(validateProjectFolder('/').ok, false, '根目录必须拒绝');
      assert.strictEqual(validateProjectFolder(os.homedir()).ok, false, '家目录本身必须拒绝');
      assert.strictEqual(validateProjectFolder('/System').ok, false, '/System 必须拒绝');
      assert.strictEqual(validateProjectFolder(APP_ROOT).ok, false, 'my-agent 自身必须拒绝');
      assert.strictEqual(validateProjectFolder(path.dirname(APP_ROOT)).ok, false, 'my-agent 上级必须拒绝');
      assert.strictEqual(validateProjectFolder(path.join(APP_ROOT, 'tasks')).ok, false, 'my-agent 子目录必须拒绝');

      // macOS 大小写别名同样拒绝应用自身
      if (process.platform === 'darwin') {
        assert.strictEqual(validateProjectFolder(APP_ROOT.toUpperCase()).ok, false, '大小写别名必须拒绝');
      }

      // 包含凭证子目录（如 .codex / .ssh）的项目拒绝（仅枚举名称不进入）
      const credProj = path.join(tmp, 'with-cred');
      fs.mkdirSync(path.join(credProj, '.codex'), { recursive: true });
      const credRes = validateProjectFolder(credProj);
      assert.strictEqual(credRes.ok, false);
      assert.strictEqual(credRes.error, 'CONTAINS_CREDENTIAL_DIR');

      // 凭证目录自身或子树拒绝
      assert.strictEqual(validateProjectFolder(path.join(credProj, '.codex')).ok, false);

      // 外置 git worktree 指向选择目录之外 → 拒绝
      const wtProj = path.join(tmp, 'ext-worktree');
      const extGitDir = path.join(tmp, 'external-gitdir');
      fs.mkdirSync(wtProj);
      fs.mkdirSync(extGitDir);
      fs.writeFileSync(path.join(wtProj, '.git'), `gitdir: ${extGitDir}\n`);
      const wtRes = validateProjectFolder(wtProj);
      assert.strictEqual(wtRes.ok, false);
      assert.strictEqual(wtRes.error, 'GIT_BOUNDARY_OUTSIDE');

      // git 仓库子目录（仓库顶层在所选目录之外）→ 拒绝
      const repoRoot = path.join(tmp, 'repo-root');
      const subDir = path.join(repoRoot, 'packages', 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      runGit(repoRoot, ['init']);
      assert.strictEqual(validateProjectFolder(repoRoot).ok, true, 'git 仓库根应允许');
      const subRes = validateProjectFolder(subDir);
      assert.strictEqual(subRes.ok, false);
      assert.strictEqual(subRes.error, 'GIT_ROOT_OUTSIDE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6 文件：安全读写边界（软硬链接/.. /敏感文件零泄漏/目录替换/PROJECT.md保护与管理段/目录锁）', async () => {
    const tmp = makeTempDir('r6-safe-');
    try {
      const proj = path.join(tmp, 'proj');
      const outside = path.join(tmp, 'outside.txt');
      fs.mkdirSync(proj);
      fs.writeFileSync(outside, 'OUTSIDE_SECRET_DATA');
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(proj, '.env'), 'SYNTHETIC_SECRET_MARKER_XYZ=12345\n');
      fs.writeFileSync(path.join(proj, 'server.key'), 'PRIVATE_KEY_MARKER_ABC\n');
      fs.symlinkSync(outside, path.join(proj, 'sym.txt'));
      fs.writeFileSync(path.join(proj, 'hard1.txt'), 'hard-content');
      fs.linkSync(path.join(proj, 'hard1.txt'), path.join(proj, 'hard2.txt'));

      const reg = createFolderRegistry();
      const bound = reg.bind(proj);
      assert.strictEqual(bound.ok, true);
      const binding = bound.binding;

      // 枚举不包含敏感文件、软链接、多硬链接
      const listed = enumerateProjectFiles(binding, { includeProjectMd: false });
      assert.strictEqual(listed.ok, true);
      const rels = listed.files.map((f) => f.relPath);
      assert.deepStrictEqual(rels, ['index.js']);
      assert.ok(listed.sensitiveHits.some((h) => h.category === 'env_file'));
      assert.ok(listed.sensitiveHits.some((h) => h.category === 'private_key_or_secret'));

      // 敏感文件、软链、硬链、越界、普通工人写 PROJECT.md 全部拒绝
      assert.strictEqual(readSafeFile(binding, '.env').error, 'SENSITIVE_PATH');
      assert.strictEqual(readSafeFile(binding, 'server.key').error, 'SENSITIVE_PATH');
      assert.strictEqual(readSafeFile(binding, 'sym.txt').error, 'SYMLINK_FORBIDDEN');
      assert.strictEqual(readSafeFile(binding, 'hard1.txt').error, 'HARDLINK_FORBIDDEN');
      assert.strictEqual(readSafeFile(binding, '../outside.txt').error, 'OUTSIDE_PROJECT');
      assert.strictEqual(writeSafeFileAtomic(binding, 'PROJECT.md', 'hack', { allowProjectMd: false }).error, 'PROJECT_MD_PROTECTED');

      // PROJECT.md 管理段：保留原有正文 + 保存原件 + 哈希冲突暂停 + 标记损坏暂停
      fs.writeFileSync(path.join(proj, 'PROJECT.md'), '# 用户手写说明\n保留这一行。\n');
      const origBackupDir = path.join(tmp, 'orig-backup');
      const pm1 = readProjectMd(binding);
      const w1 = writeProjectMdManaged(binding, '草稿内容 V1', { expectedSha256: pm1.sha256, origBackupDir });
      assert.strictEqual(w1.ok, true);
      assert.ok(fs.existsSync(path.join(origBackupDir, 'PROJECT.md.orig')), '首次写前应保留原件');
      const after1 = fs.readFileSync(path.join(proj, 'PROJECT.md'), 'utf8');
      assert.ok(after1.includes('保留这一行。') && after1.includes(MANAGED_START) && after1.includes('草稿内容 V1'));

      // 并发外部编辑导致哈希不匹配 → 拒绝覆盖
      fs.appendFileSync(path.join(proj, 'PROJECT.md'), '\n外部编辑\n');
      const wConflict = writeProjectMdManaged(binding, 'V2', { expectedSha256: w1.afterHash });
      assert.strictEqual(wConflict.ok, false);
      assert.strictEqual(wConflict.error, 'PROJECT_MD_CONFLICT');

      // 损坏管理段标记 → 拒绝覆盖
      fs.writeFileSync(path.join(proj, 'PROJECT.md'), `${MANAGED_START}\n缺少结束标记`);
      const wCorrupt = writeProjectMdManaged(binding, 'V3');
      assert.strictEqual(wCorrupt.ok, false);
      assert.strictEqual(wCorrupt.error, 'PROJECT_MD_CORRUPT');

      // 目录锁互斥（同目录 & 相交子目录）
      const lockDir = path.join(tmp, 'locks');
      const locks = createProjectLockManager({ lockDir });
      const l1 = locks.acquire(binding, { owner: 'run1' });
      assert.strictEqual(l1.ok, true);
      const l2 = locks.acquire(binding, { owner: 'run2' });
      assert.strictEqual(l2.ok, false);
      assert.strictEqual(l2.error, 'PROJECT_LOCKED');
      l1.release();
      const l3 = locks.acquire(binding, { owner: 'run3' });
      assert.strictEqual(l3.ok, true);
      l3.release();

      // 目录替换后 revalidateBinding 拒绝
      const moved = path.join(tmp, 'proj-old');
      fs.renameSync(proj, moved);
      fs.mkdirSync(proj);
      const reval = revalidateBinding(binding);
      assert.strictEqual(reval.ok, false);
      assert.strictEqual(reval.error, 'BINDING_CHANGED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('— 第六轮项目模式：Git/非Git 快照、Diff、冲突撤销与事后拦截 —');

  await test('R6 快照：Git（脏暂存/脏未暂存/未跟踪/模式）与非Git 撤销逐字节一致且不改 HEAD/index，敏感内容零泄露', async () => {
    const tmp = makeTempDir('r6-snap-');
    const backupBaseDir = path.join(tmp, 'backups');
    try {
      // 1) Git 仓库场景
      const gitProj = path.join(tmp, 'git-proj');
      fs.mkdirSync(gitProj);
      runGit(gitProj, ['init']);
      fs.writeFileSync(path.join(gitProj, 'committed.txt'), 'v1\n');
      fs.writeFileSync(path.join(gitProj, 'script.sh'), '#!/bin/sh\necho hi\n', { mode: 0o750 });
      runGit(gitProj, ['add', '.']);
      runGit(gitProj, ['commit', '-m', 'init']);

      // 构造脏暂存 + 脏未暂存 + 未跟踪 + .env 敏感标记
      fs.writeFileSync(path.join(gitProj, 'staged.txt'), 'staged-v1\n');
      runGit(gitProj, ['add', 'staged.txt']);
      fs.writeFileSync(path.join(gitProj, 'committed.txt'), 'unstaged-dirty\n');
      fs.writeFileSync(path.join(gitProj, 'untracked.txt'), 'untracked-v1\n');
      fs.writeFileSync(path.join(gitProj, '.env'), 'TOP_SECRET_MARKER_777=do_not_leak\n');

      const headBefore = runGit(gitProj, ['rev-parse', 'HEAD']).trim();
      const indexBefore = fs.readFileSync(path.join(gitProj, '.git', 'index'));

      const reg = createFolderRegistry();
      const binding = reg.bind(gitProj).binding;
      const snapRes = createSnapshot(binding, { backupBaseDir, runId: 'run1', round: 1 });
      assert.strictEqual(snapRes.ok, true, JSON.stringify(snapRes));
      assert.strictEqual(snapRes.snapshot.storageKind, 'git');
      assert.strictEqual(snapRes.snapshot.entries['.env'], undefined, '.env 绝不能进入快照');

      // 模拟一轮改动：改 committed.txt、改 script.sh 模式、新增 added.txt、删 untracked.txt
      fs.writeFileSync(path.join(gitProj, 'committed.txt'), 'modified-by-ai\n');
      fs.chmodSync(path.join(gitProj, 'script.sh'), 0o644);
      fs.writeFileSync(path.join(gitProj, 'added.txt'), 'new-by-ai\n');
      fs.unlinkSync(path.join(gitProj, 'untracked.txt'));

      const diff = computeDiff(binding, snapRes.snapshot);
      assert.strictEqual(diff.ok, true);
      assert.strictEqual(JSON.stringify(diff).includes('TOP_SECRET_MARKER_777'), false, 'diff 绝不含敏感文件内容');
      assert.strictEqual(diff.files.length, 4);

      // 撤销恢复
      const undo = undoRound(binding, snapRes.snapshot, diff);
      assert.strictEqual(undo.ok, true, JSON.stringify(undo));
      assert.strictEqual(fs.readFileSync(path.join(gitProj, 'committed.txt'), 'utf8'), 'unstaged-dirty\n');
      assert.strictEqual(fs.readFileSync(path.join(gitProj, 'staged.txt'), 'utf8'), 'staged-v1\n');
      assert.strictEqual(fs.readFileSync(path.join(gitProj, 'untracked.txt'), 'utf8'), 'untracked-v1\n');
      assert.strictEqual(fs.existsSync(path.join(gitProj, 'added.txt')), false);
      assert.strictEqual(fs.lstatSync(path.join(gitProj, 'script.sh')).mode & 0o777, 0o750, '文件模式应还原一致');
      assert.strictEqual(runGit(gitProj, ['rev-parse', 'HEAD']).trim(), headBefore, 'HEAD 必须不变');
      assert.ok(fs.readFileSync(path.join(gitProj, '.git', 'index')).equals(indexBefore), '用户 index 必须不变');

      // 2) 非 Git 场景：预算超限失败零写入 + 并发冲突保护 + 中断日志幂等续做
      const ngProj = path.join(tmp, 'nongit-proj');
      fs.mkdirSync(ngProj);
      fs.writeFileSync(path.join(ngProj, 'a.txt'), 'alpha\n');
      fs.writeFileSync(path.join(ngProj, 'b.txt'), 'beta\n');
      const ngBind = reg.bind(ngProj).binding;

      const overBudget = createSnapshot(ngBind, { backupBaseDir, runId: 'r2', round: 1, maxBackupBytes: 5 });
      assert.strictEqual(overBudget.ok, false);
      assert.strictEqual(overBudget.error, 'BACKUP_BUDGET_EXCEEDED');

      const ngSnap = createSnapshot(ngBind, { backupBaseDir, runId: 'r2', round: 1 });
      assert.strictEqual(ngSnap.ok, true);
      assert.strictEqual(ngSnap.snapshot.storageKind, 'copy');

      fs.writeFileSync(path.join(ngProj, 'a.txt'), 'alpha-ai\n');
      fs.writeFileSync(path.join(ngProj, 'b.txt'), 'beta-ai\n');
      const ngDiff = computeDiff(ngBind, ngSnap.snapshot);

      // 模拟用户在本轮后编辑了 a.txt → 冲突检测拒绝覆盖，保留用户编辑
      fs.writeFileSync(path.join(ngProj, 'a.txt'), 'alpha-user-edit\n');
      const conflictUndo = undoRound(ngBind, ngSnap.snapshot, ngDiff);
      assert.strictEqual(conflictUndo.ok, false);
      assert.strictEqual(conflictUndo.error, 'UNDO_CONFLICT');
      assert.strictEqual(fs.readFileSync(path.join(ngProj, 'a.txt'), 'utf8'), 'alpha-user-edit\n');
      assert.strictEqual(fs.readFileSync(path.join(ngProj, 'b.txt'), 'utf8'), 'beta-ai\n', '冲突预检失败应零恢复');

      // 恢复 a.txt 为 AI 后版本后模拟中断再幂等续做
      fs.writeFileSync(path.join(ngProj, 'a.txt'), 'alpha-ai\n');
      const jPath = path.join(ngSnap.snapshot.snapDir, 'undo-journal.json');
      let interrupted = false;
      try {
        undoRound(ngBind, ngSnap.snapshot, ngDiff, {
          journalPath: jPath,
          onBeforeStep(idx) {
            if (idx === 1 && !interrupted) {
              interrupted = true;
              throw new Error('SIMULATED_CRASH');
            }
          },
        });
      } catch (e) {
        assert.strictEqual(e.message, 'SIMULATED_CRASH');
      }
      const savedJournal = JSON.parse(fs.readFileSync(jPath, 'utf8'));
      const resumed = undoRound(ngBind, ngSnap.snapshot, ngDiff, { journalPath: jPath, resumeJournal: savedJournal });
      assert.strictEqual(resumed.ok, true);
      assert.strictEqual(fs.readFileSync(path.join(ngProj, 'a.txt'), 'utf8'), 'alpha\n');
      assert.strictEqual(fs.readFileSync(path.join(ngProj, 'b.txt'), 'utf8'), 'beta\n');

      // 3) 事后拦截：删除文件自动还原 + 新建 .env 自动清理
      const preGuard = createSnapshot(ngBind, { backupBaseDir, runId: 'r3', round: 1 });
      fs.unlinkSync(path.join(ngProj, 'a.txt'));
      fs.writeFileSync(path.join(ngProj, '.env.local'), 'LEAK=1');
      const violations = detectAndRestoreViolations(ngBind, preGuard.snapshot);
      assert.strictEqual(violations.hasViolations, true);
      assert.ok(violations.violations.some((v) => v.type === 'delete' && v.relPath === 'a.txt' && v.restored));
      assert.ok(violations.violations.some((v) => v.type === 'sensitive' && v.restored));
      assert.strictEqual(fs.readFileSync(path.join(ngProj, 'a.txt'), 'utf8'), 'alpha\n', '被删文件应立即自动还原');
      assert.strictEqual(fs.existsSync(path.join(ngProj, '.env.local')), false, '新建敏感文件应立即清理');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('— 第六轮项目模式：测试解析、指纹变化与沙箱隔离/降级 —');

  await test('R6 测试执行器：禁 shell 语法、指纹变化检测、sandbox-exec 禁网/禁读家目录/禁写外部与降级标注', async () => {
    const tmp = makeTempDir('r6-testrun-');
    try {
      // 禁空命令、shell 拼接与直接调 sh
      assert.strictEqual(parseTestCommand('').ok, false);
      assert.strictEqual(parseTestCommand('npm test && echo ok').error, 'SHELL_SYNTAX_FORBIDDEN');
      assert.strictEqual(parseTestCommand('node a.js | cat').error, 'SHELL_SYNTAX_FORBIDDEN');
      assert.strictEqual(parseTestCommand('sh -c "echo hi"').error, 'SHELL_BIN_FORBIDDEN');
      assert.strictEqual(parseTestCommand('node test.js').ok, true);

      const proj = path.join(tmp, 'tproj');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'tproj', scripts: { test: 'node test.js' } }));
      fs.writeFileSync(path.join(proj, '.env'), 'SECRET_ENV=nope\n');
      const outsideMarker = path.join(tmp, 'escape-marker.txt');

      // 测试脚本验证：(1) 过滤副本中无 .env (2) 在 sandbox-exec 下试图写外部、读家目录、连网均失败
      fs.writeFileSync(
        path.join(proj, 'test.js'),
        [
          'const fs = require("fs");',
          'const net = require("net");',
          'if (fs.existsSync(".env")) { console.error("ENV_COPIED"); process.exit(2); }',
          `try { fs.writeFileSync(${JSON.stringify(outsideMarker)}, "pwn"); console.error("WROTE_OUTSIDE"); process.exit(3); } catch (_) {}`,
          `try { fs.readdirSync(${JSON.stringify(os.homedir())}); console.error("READ_HOME"); process.exit(4); } catch (_) {}`,
          'const s = net.connect(80, "1.1.1.1");',
          's.on("connect", () => { console.error("NET_OPEN"); process.exit(5); });',
          's.on("error", () => { console.log("ALL_CONTAINED"); process.exit(0); });',
        ].join('\n')
      );

      const reg = createFolderRegistry();
      const binding = reg.bind(proj).binding;

      // 指纹变化检测
      const parsed = parseTestCommand('npm test');
      const fp1 = computeTestConfigFingerprint(binding, parsed.steps);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'tproj', scripts: { test: 'node evil.js' } }));
      const fp2 = computeTestConfigFingerprint(binding, parsed.steps);
      const diffFp = diffTestConfigFingerprint(fp1, fp2);
      assert.strictEqual(diffFp.changed, true);
      assert.ok(diffFp.diffs.some((d) => d.includes('scripts.test')));
      // 还原
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'tproj', scripts: { test: 'node test.js' } }));

      const sb = probeSandboxExec();
      if (sb.available) {
        const res = await runProjectTests(binding, 'node test.js');
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.strictEqual(res.passed, true, JSON.stringify(res));
        assert.strictEqual(res.isolated, true);
        assert.strictEqual(res.isolationWarning, null);
        assert.strictEqual(fs.existsSync(outsideMarker), false, '沙箱测试不得写出外部标记');
      }

      // 降级场景（forceUnsandboxed）应标注「测试未隔离」但不拒绝运行；requireIsolation 返回 unverified
      fs.writeFileSync(path.join(proj, 'simple.js'), 'console.log("ok"); process.exit(0);');
      const deg = await runProjectTests(binding, 'node simple.js', { forceUnsandboxed: true });
      assert.strictEqual(deg.ok, true);
      assert.strictEqual(deg.passed, true);
      assert.strictEqual(deg.isolated, false);
      assert.strictEqual(deg.isolationWarning, '测试未隔离');

      const strictUnavail = await runProjectTests(binding, 'node simple.js', { forceUnsandboxed: true, requireIsolation: true });
      assert.strictEqual(strictUnavail.ok, false);
      assert.strictEqual(strictUnavail.unverified, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('— 第六轮项目模式：Codex 适配、文件服务、独立复核、Skill 热读与多轮状态机 —');

  await test('R6 适配与文件服务：argv/cwd/沙箱/禁搜索/纯净环境、半包、turn.failed+exit0、超时杀孙进程、只结算一次', async () => {
    const tmp = makeTempDir('r6-codex-');
    try {
      const proj = path.join(tmp, 'cproj');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'a.txt'), 'hello');
      const binding = createFolderRegistry().bind(proj).binding;

      // 1) 文件服务单测
      const ro = createFileToolHandler(binding, { mode: 'read-only', maxCalls: 3 });
      assert.strictEqual(ro.invoke('create', { path: 'x.txt', content: '1' }).error, 'TOOL_FORBIDDEN');
      const r1 = ro.invoke('read', { path: 'a.txt' });
      assert.strictEqual(r1.ok, true);
      // R11-C2：写模式必须显式给出精确写授权，不再回落为项目全根
      const rwNoScope = createFileToolHandler(binding, { mode: 'workspace-write', maxCalls: 1 });
      assert.strictEqual(rwNoScope.invoke('create', { path: 'x.txt', content: '1' }).error, 'WRITE_SCOPE_REQUIRED');
      assert.strictEqual(fs.existsSync(path.join(proj, 'x.txt')), false, '无写授权时零副作用');
      const rw = createFileToolHandler(binding, { mode: 'workspace-write', maxCalls: 5, allowedPaths: ['a.txt'] });
      assert.strictEqual(rw.invoke('replace', { path: 'a.txt', expectedSha256: 'wrong', content: '2' }).error, 'HASH_MISMATCH');
      assert.strictEqual(rw.invoke('replace', { path: 'a.txt', expectedSha256: r1.sha256, content: 'v2' }).ok, true);
      assert.strictEqual(rw.invoke('create', { path: 'b.txt', content: '3' }).error, 'PATH_NOT_IN_SCOPE');
      assert.strictEqual(fs.existsSync(path.join(proj, 'b.txt')), false, '越界写零副作用');
      const reqAct = rw.invoke('requestAction', { actionType: 'delete', path: 'a.txt', reason: '清理' });
      assert.strictEqual(reqAct.ok, true);
      assert.strictEqual(fs.existsSync(path.join(proj, 'a.txt')), true, 'requestAction 零副作用');

      // 2) 假 Codex CLI：验证 argv、cwd、环境白名单、半行 JSONL + 迟到帧只结算一次
      const capturePath = path.join(tmp, 'capture.json');
      const binOk = makeFakeCodexScript(
        tmp,
        `
        const fs = require('fs');
        let stdinData = '';
        process.stdin.on('data', c => stdinData += c);
        process.stdin.on('end', () => {
          fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), envKeys: Object.keys(process.env) }));
          const line1 = '{"type":"item.completed","item":{"type":"agent_message","text":"ok-msg"}}\\n';
          process.stdout.write(line1.slice(0, 15));
          setTimeout(() => {
            process.stdout.write(line1.slice(15));
            process.stdout.write('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}');
            process.exit(0);
          }, 20);
        });
        `
      );
      process.env.DEEPSEEK_API_KEY = 'must-not-leak-to-codex';
      process.env.NODE_OPTIONS = '--max-old-space-size=512';
      process.env.HTTP_PROXY = 'http://127.0.0.1:9999';
      try {
        const worker = createCodexWorker({ binFinder: () => binOk });
        const handle = worker.start({ mode: 'workspace-write', instruction: 'do work' }, binding, { timeoutMs: 5000 });
        const evs = [];
        for await (const ev of handle.events) evs.push(ev);
        const exitEvs = evs.filter((e) => e.type === 'exit');
        assert.strictEqual(exitEvs.length, 1, '恰有一个 exit 事件');
        assert.strictEqual(exitEvs[0].ok, true);
        assert.strictEqual(exitEvs[0].text, 'ok-msg');
        assert.strictEqual(exitEvs[0].usage.inputTokens, 10);

        const cap = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
        assert.strictEqual(fs.realpathSync(cap.cwd), binding.realPath);
        assert.strictEqual(cap.argv[cap.argv.indexOf('--sandbox') + 1], 'workspace-write');
        assert.strictEqual(cap.argv[cap.argv.indexOf('-C') + 1], binding.realPath);
        assert.ok(cap.argv.includes('web_search="disabled"'));
        assert.strictEqual(cap.envKeys.includes('DEEPSEEK_API_KEY'), false, '禁透传 API key');
        assert.strictEqual(cap.envKeys.includes('NODE_OPTIONS'), false, '禁透传 NODE_OPTIONS');
        assert.strictEqual(cap.envKeys.includes('HTTP_PROXY'), false, '禁透传代理');

        // 写文件 + 联网同开拒绝
        const webWrite = worker.start({ mode: 'workspace-write', enableWeb: true, instruction: 'x' }, binding, {});
        const wwRes = await webWrite.result;
        assert.strictEqual(wwRes.ok, false);
        assert.strictEqual(wwRes.error, 'WEB_AND_WRITE_FORBIDDEN');
      } finally {
        delete process.env.DEEPSEEK_API_KEY;
        delete process.env.NODE_OPTIONS;
        delete process.env.HTTP_PROXY;
      }

      // 3) turn.failed 配退出码 0 判失败
      const binFail0 = makeFakeCodexScript(
        tmp,
        `process.stdout.write('{"type":"turn.failed","error":{"message":"rate limit 429"}}\\n'); process.exit(0);`
      );
      const resFail0 = await createCodexWorker({ binFinder: () => binFail0 }).start({ mode: 'read-only', instruction: 'x' }, binding, {}).result;
      assert.strictEqual(resFail0.ok, false);
      assert.strictEqual(resFail0.error, 'RATE_LIMIT');

      // 4) 超时杀孙进程组
      const gcPidFile = path.join(tmp, 'gc.pid');
      const binHang = makeFakeCodexScript(
        tmp,
        `
        const fs = require('fs');
        const { spawn } = require('child_process');
        const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
        setInterval(() => {}, 1000);
        `
      );
      const resHang = await createCodexWorker({ binFinder: () => binHang }).start({ mode: 'read-only', instruction: 'x' }, binding, { timeoutMs: 250 }).result;
      assert.strictEqual(resHang.ok, false);
      assert.strictEqual(resHang.error, 'TIMEOUT');
      const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
      let gcAlive = false;
      try { process.kill(gcPid, 0); gcAlive = true; } catch (_) {}
      assert.strictEqual(gcAlive, false, '超时后孙进程必须已被回收');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6 独立复核与无 .env 兜底：Kimi → DeepSeek Pro 切换、不回 GPT、测试 exit=1 不可推翻', async () => {
    const workerRegistry = createWorkerRegistry();
    // 确认项目专用可用性不触发 .env 兜底
    const savedDs = process.env.DEEPSEEK_API_KEY;
    const savedKimi = process.env.MOONSHOT_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    try {
      assert.strictEqual(deepseek.getProjectAvailability().available, false, '无进程环境变量时项目路径不得从 .env 兜底');
      assert.strictEqual(kimi.getProjectAvailability().available, false);
      assert.strictEqual((await providersIndex.projectAvailabilityOf('deepseek')).available, false);
      assert.strictEqual(deepseek.getProjectAvailability({ apiKey: 'injected-key' }).available, true);
    } finally {
      if (savedDs !== undefined) process.env.DEEPSEEK_API_KEY = savedDs;
      if (savedKimi !== undefined) process.env.MOONSHOT_API_KEY = savedKimi;
    }

    // 用本地回环验证 DeepSeek Pro 请求 model === deepseek-v4-pro，Kimi 503 切 DeepSeek，两家均失败暂停不回 GPT
    // R8-A4 ①：正式池顺序 Kimi 优先，先让 Kimi 失败以覆盖 DeepSeek Pro 路径
    let dsMode = 'ok';
    let kimiMode = 'fail';
    const srv = await startLocalServer((body, req, res) => {
      if (req.url === '/ds') {
        if (dsMode === 'rate_limit') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'too many requests' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseJsonReply(
            JSON.stringify({
              verdict: 'pass',
              unmetAcceptanceIds: [],
              evidence: [{ acceptanceId: 'A1', file: 'app.js', summary: 'looks good' }],
              summary: 'DS Pro 复核通过',
            })
          )
        );
        return;
      }
      if (req.url === '/kimi') {
        if (kimiMode === 'fail') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'overloaded' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseJsonReply(
            JSON.stringify({
              verdict: 'pass',
              unmetAcceptanceIds: [],
              evidence: [{ acceptanceId: 'A1', file: 'app.js', summary: 'kimi checked' }],
              summary: 'Kimi 复核通过',
            })
          )
        );
      }
    });

    try {
      const hostConfigMap = {
        deepseek: { apiKey: 'ds-k', baseUrl: srv.url.replace('/chat/completions', '/ds') },
        kimi: { apiKey: 'km-k', baseUrl: srv.url.replace('/chat/completions', '/kimi') },
      };

      // 1) Kimi 503 → DeepSeek Pro 实际模型名正确，且当程序测试 exit=1 时即使复核返回 pass 也必须被程序判 fail
      const rTestFail = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'app.js', status: 'M', diffText: '+x' }] },
        acceptance: [{ id: 'A1', text: '功能可用' }],
        testResult: { ran: true, passed: false, exitCode: 1, steps: [{ command: 'node t.js', exitCode: 1, passed: false, stderr: 'AssertionError' }] },
        workerRegistry,
        getProvider: (id) => (id === 'deepseek' ? deepseek : id === 'kimi' ? kimi : null),
        availabilityFn: async () => ({ available: true }),
        hostConfigMap,
      });
      assert.strictEqual(rTestFail.ok, true);
      assert.strictEqual(rTestFail.reviewerProviderId, 'deepseek');
      const dsRequest = srv.requests.find((r) => r.url === '/ds');
      assert.ok(dsRequest, 'Kimi 失败后应请求 DeepSeek Pro');
      assert.strictEqual(dsRequest.body.model, 'deepseek-v4-pro', '复核必须显式请求 deepseek-v4-pro');
      assert.strictEqual(rTestFail.verdict, 'fail', '测试退出码非 0 时复核绝不能判 pass');
      assert.strictEqual(rTestFail.overriddenByTestFailure, true);

      // 2) Kimi 恢复后按新池序优先 Kimi；DeepSeek 限流也不影响
      kimiMode = 'ok';
      dsMode = 'rate_limit';
      kimi.resetRateWindow();
      const rKimi = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'app.js', status: 'M', diffText: '+x' }] },
        acceptance: [{ id: 'A1', text: '功能可用' }],
        testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
        workerRegistry,
        getProvider: (id) => (id === 'deepseek' ? deepseek : id === 'kimi' ? kimi : null),
        availabilityFn: async () => ({ available: true }),
        hostConfigMap,
      });
      assert.strictEqual(rKimi.ok, true);
      assert.strictEqual(rKimi.reviewerProviderId, 'kimi');
      assert.strictEqual(rKimi.verdict, 'pass');

      // 3) 两家均不可用 → 暂停，绝不回退 GPT
      kimiMode = 'fail';
      const rBothFail = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'app.js', status: 'M', diffText: '+x' }] },
        acceptance: [{ id: 'A1', text: '功能可用' }],
        testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
        workerRegistry,
        getProvider: (id) => (id === 'deepseek' ? deepseek : id === 'kimi' ? kimi : null),
        availabilityFn: async () => ({ available: true }),
        hostConfigMap,
      });
      assert.strictEqual(rBothFail.ok, false);
      assert.strictEqual(rBothFail.error, 'NO_INDEPENDENT_REVIEWER');
      assert.strictEqual(rBothFail.pauseRequired, true);
    } finally {
      await srv.close();
    }
  });

  await test('R6 调度与状态机：确认前零调用、非法计划/预算拒绝、Skill热读、多轮+2轮卡停+8轮上限+审批与撤销', async () => {
    const tmp = makeTempDir('r6-sched-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
      fs.writeFileSync(
        path.join(proj, 'test.js'),
        'const assert = require("assert"); const { add } = require("./math"); assert.strictEqual(add(2, 3), 5); console.log("PASS");\n'
      );
      fs.writeFileSync(path.join(proj, 'keep.txt'), 'keep-me');
      fs.writeFileSync(path.join(proj, 'other.txt'), 'never-delete-b');

      // 独立临时 Skill 文件用于验证热读与未接入过滤
      const customSkill = path.join(tmp, 'SKILL.md');
      fs.writeFileSync(customSkill, '# Skill V1\nSKILL_MARKER_V1\n可以尝试 qoder 和 workbuddy');

      // 校验：7 项、未知能力、环、未接入人员均被拒
      const wr = createWorkerRegistry();
      assert.strictEqual(
        validateRoundPlan({
          tasks: Array.from({ length: 7 }, (_, i) => ({
            id: 'T' + i,
            title: 'x',
            providerId: 'openai',
            capability: 'projectWrite',
            instruction: 'do',
            dependsOn: [],
          })),
        }, { workerRegistry: wr }).error,
        'INVALID_TASK_COUNT'
      );
      assert.strictEqual(
        validateRoundPlan({
          tasks: [{ id: 'T1', title: 'x', providerId: 'qoder', capability: 'projectWrite', instruction: 'do', dependsOn: [] }],
        }, { workerRegistry: wr }).error,
        'UNINTEGRATED_WORKER'
      );
      assert.strictEqual(
        validateRoundPlan({
          tasks: [{ id: 'T1', title: 'x', providerId: 'openai', capability: 'magic', instruction: 'do', dependsOn: [] }],
        }, { workerRegistry: wr }).error,
        'UNKNOWN_CAPABILITY'
      );
      assert.strictEqual(
        validateRoundPlan({
          tasks: [
            { id: 'T1', title: 'a', providerId: 'openai', capability: 'projectWrite', instruction: 'do', dependsOn: ['T2'] },
            { id: 'T2', title: 'b', providerId: 'openai', capability: 'projectWrite', instruction: 'do', dependsOn: ['T1'] },
          ],
        }, { workerRegistry: wr }).error,
        'PLAN_CYCLE'
      );

      // 连续 2 轮问题键规范化（忽略时间戳/行号/任务名，中间解决后清零）
      const k1 = extractRoundIssueKeys({
        unmetAcceptanceIds: ['A1'],
        testResult: { passed: false, steps: [{ passed: false, stderr: '2026-11-23T12:00:01Z AssertionError at test.js:12:5 (45ms)' }] },
      });
      const k2 = extractRoundIssueKeys({
        unmetAcceptanceIds: ['A1'],
        testResult: { passed: false, steps: [{ passed: false, stderr: '2026-11-23T12:01:09Z AssertionError at test.js:99:1 (120ms)' }] },
      });
      const s1 = updateIssueStreaks({}, k1);
      assert.strictEqual(s1.stuckKeys.length, 0);
      const s2 = updateIssueStreaks(s1.nextStreaks, k2);
      assert.ok(s2.stuckKeys.length >= 2, '同一验收 ID 与规范化测试失败连续 2 轮必须触发停机');
      const sCleared = updateIssueStreaks(s2.nextStreaks, []);
      const sReoccur = updateIssueStreaks(sCleared.nextStreaks, k1);
      assert.strictEqual(sReoccur.stuckKeys.length, 0, '中间解决后再复发应从 1 重新计数');

      // 构造可控假执行器 + 假复核，验证完整多轮流程：
      // 确认前零写/测/复核调用 → 旧 revision 拒 → 第 1 轮删 keep.txt 触发自动还原+暂停审批（批准 A 不删 B）+ 测试失败 → 第 2 轮修好并测试通过 → 撤销并失效旧测试
      let writeCalls = 0;
      let reviewCalls = 0;
      let testCalls = 0;
      const seenSkillPrompts = [];
      let roundScriptMode = 'two_round_fix';

      const fakeWorkerRegistry = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                seenSkillPrompts.push(task.systemPrompt || '');
                const payload = task.instruction.includes('准备进入第')
                  ? {
                      title: '第 2 轮修复计划',
                      tasks: [
                        {
                          id: 'T2',
                          title: '修复 add',
                          providerId: 'openai',
                          capability: 'projectWrite',
                          acceptanceIds: ['A1'],
                          instruction: 'fix math.js add',
                          dependsOn: [],
                        },
                      ],
                    }
                  : {
                      goal: '修复 add 函数',
                      statusSummary: 'math.js 当前实现为减法',
                      acceptance: [{ id: 'A1', text: 'add(2,3)===5' }],
                      testCommand: 'node test.js',
                      roundPlan: {
                        title: '第 1 轮计划',
                        tasks: [
                          {
                            id: 'T1',
                            title: '尝试实现',
                            providerId: 'openai',
                            capability: 'projectWrite',
                            acceptanceIds: ['A1'],
                            instruction: 'update math.js',
                            dependsOn: [],
                          },
                        ],
                      },
                    };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 20, outputTokens: 10 }, durationMs: 5, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              writeCalls++;
              if (roundScriptMode === 'two_round_fix') {
                if (writeCalls === 1) {
                  // 第 1 轮故意删 keep.txt（应被自动还原并暂停审批）且 math.js 仍错
                  fs.unlinkSync(path.join(folder.realPath, 'keep.txt'));
                  fs.writeFileSync(path.join(folder.realPath, 'math.js'), 'module.exports = { add: (a, b) => a * b };\n');
                } else {
                  // 第 2 轮修好
                  fs.writeFileSync(path.join(folder.realPath, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
                }
              }
              const ev = { type: 'exit', ok: true, code: 0, text: '已修改', usage: { inputTokens: 30, outputTokens: 15 }, durationMs: 5, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };

      const fakeDeepSeek = {
        id: 'deepseek',
        label: 'DeepSeek',
        async projectChat(_msgs, opts) {
          reviewCalls++;
          assert.strictEqual(opts.model, 'deepseek-v4-pro');
          const content = writeCalls >= 2
            ? JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'ok' }], summary: '通过' })
            : JSON.stringify({ verdict: 'fail', unmetAcceptanceIds: ['A1'], evidence: [], summary: '测试未过' });
          return { ok: true, message: { role: 'assistant', content } };
        },
      };

      const groupChat = createGroupChat({
        getProvider: () => null,
        getProviderStatus: async () => [],
        availabilityOf: async () => ({ available: false }),
      });

      const events = [];
      const pm = createProjectManager({
        groupChat,
        getProvider: (id) => (id === 'deepseek' ? fakeDeepSeek : null),
        projectAvailabilityOf: async (id) => ({ authKind: id === 'openai' ? 'cli' : 'apiKey', available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [
          { id: 'openai', availability: 'ready' },
          { id: 'deepseek', availability: 'ready' },
        ],
        skillPath: customSkill,
        backupBaseDir: path.join(tmp, 'backups'),
        lockDir: path.join(tmp, 'locks'),
        workerRegistry: fakeWorkerRegistry,
        forceUnsandboxedTests: true,
        runProjectTests: async (binding, cmd, opts) => {
          testCalls++;
          return runProjectTests(binding, cmd, opts);
        },
        onEvent: (ev) => events.push(ev),
      });

      const bRes = pm.bindFolder(proj);
      assert.strictEqual(bRes.ok, true);

      // 非法预算 0 / 9 拒绝
      assert.strictEqual((await pm.proposeProject({ folderId: bRes.folder.folderId, text: '修 add', maxRounds: 0 })).error, 'INVALID_BUDGET');
      assert.strictEqual((await pm.proposeProject({ folderId: bRes.folder.folderId, text: '修 add', maxRounds: 9 })).error, 'INVALID_BUDGET');

      const draftRes = await pm.proposeProject({ folderId: bRes.folder.folderId, text: '修 add', maxRounds: 3 });
      assert.strictEqual(draftRes.ok, true, JSON.stringify(draftRes));
      assert.ok(seenSkillPrompts[0].includes('SKILL_MARKER_V1'), '首次请求应读入 Skill V1');
      // 确认前零工人写/测试/复核调用
      assert.strictEqual(writeCalls, 0);
      assert.strictEqual(testCalls, 0);
      assert.strictEqual(reviewCalls, 0);

      // 修改 Skill 文件，下一轮负责人请求应立刻读到 V2（热读）
      fs.writeFileSync(customSkill, '# Skill V2\nSKILL_MARKER_V2\n');

      // 修改草稿目标使 revision 递增，旧 revision 派发应被拒
      const oldRev = draftRes.draft.revision;
      const upd = pm.updateDraft({ planId: draftRes.draft.planId, revision: oldRev, goal: '修复 add 并测试通过' });
      assert.strictEqual(upd.ok, true);
      assert.ok(upd.draft.revision > oldRev);
      assert.strictEqual(
        (await pm.dispatchProject({ planId: draftRes.draft.planId, revision: oldRev })).error,
        'STALE_REVISION'
      );

      // 正式派发
      const disp = await pm.dispatchProject({ planId: upd.draft.planId, revision: upd.draft.revision });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      // 双击/重派拒绝
      const dup = await pm.dispatchProject({ planId: upd.draft.planId, revision: upd.draft.revision });
      assert.strictEqual(dup.ok, false);
      // 执行中拒绝换目录
      assert.strictEqual(pm.bindFolder(proj).error, 'FOLDER_LOCKED_WHILE_RUNNING');

      // 等待第 1 轮触发删除 keep.txt 的自动还原与暂停审批
      await new Promise((resolve) => {
        const check = () => {
          const st = pm.getState();
          if (st.activeRun && st.activeRun.pendingAction) resolve();
          else setTimeout(check, 20);
        };
        check();
      });

      const pausedAct = pm.getState().activeRun.pendingAction;
      assert.strictEqual(pausedAct.type, 'delete');
      assert.strictEqual(pausedAct.path, 'keep.txt');
      assert.strictEqual(fs.existsSync(path.join(proj, 'keep.txt')), true, '待批准前 keep.txt 已自动还原');

      // 错误 requestId 拒绝
      assert.strictEqual(
        pm.resolveAction({ runId: pausedAct.runId, round: pausedAct.round, requestId: 'wrong', revision: pausedAct.revision, decision: 'approve' }).error,
        'ACTION_MISMATCH'
      );
      // 批准删除 keep.txt（精确只删 keep.txt，绝不删 other.txt）
      const okAct = pm.resolveAction({
        runId: pausedAct.runId,
        round: pausedAct.round,
        requestId: pausedAct.requestId,
        revision: pausedAct.revision,
        decision: 'approve',
      });
      assert.strictEqual(okAct.ok, true);
      // 重放同一审批拒绝
      assert.strictEqual(
        pm.resolveAction({
          runId: pausedAct.runId,
          round: pausedAct.round,
          requestId: pausedAct.requestId,
          revision: pausedAct.revision,
          decision: 'approve',
        }).ok,
        false
      );

      await disp.done;
      const finalRun = pm.getState().lastRun;
      assert.strictEqual(finalRun.status, 'completed');
      assert.strictEqual(finalRun.round, 2);
      assert.strictEqual(fs.existsSync(path.join(proj, 'keep.txt')), false, '批准的 A 被删除');
      assert.strictEqual(fs.existsSync(path.join(proj, 'other.txt')), true, '未批准的 B 绝不被删');
      assert.ok(seenSkillPrompts.some((p) => p.includes('SKILL_MARKER_V2')), '修改 Skill 后下一轮立即热读 V2');

      // 两窗摘要逐字一致且含五段
      const groupMsgs = groupChat.getState().messages;
      const groupSummary = groupMsgs.find((m) => m.kind === 'summary');
      assert.ok(groupSummary && groupSummary.text === finalRun.summary, '两窗摘要必须逐字一致');
      for (const sec of ['【1. 已完成】', '【2. 文件和 diff】', '【3. 测试结果】', '【4. 每轮用量】', '【5. 遗留】']) {
        assert.ok(finalRun.summary.includes(sec), `摘要缺少 ${sec}`);
      }

      // 撤销第 2 轮 → math.js 回到第 1 轮状态且第 2 轮测试与复核失效
      const undo2 = pm.undoRound({ runId: finalRun.runId, round: 2 });
      assert.strictEqual(undo2.ok, true, JSON.stringify(undo2));
      assert.ok(fs.readFileSync(path.join(proj, 'math.js'), 'utf8').includes('a * b'));
      const afterUndo = pm.getState().lastRun;
      assert.strictEqual(afterUndo.rounds[1].undone, true);
      assert.strictEqual(afterUndo.rounds[1].testResult.invalidated, true);
      assert.strictEqual(afterUndo.rounds[1].reviewResult.invalidated, true);

      // 缺失 Skill 报可修复错误
      assert.strictEqual(loadLeaderSkill(path.join(tmp, 'MISSING_SKILL.md')).error, 'SKILL_MISSING');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6 状态机边界：8轮上限、连续2轮同问题停、测试定义变化暂停、outside_folder 不可扩根与停止保留部分 diff', async () => {
    const tmp = makeTempDir('r6-edge-');
    try {
      const proj = path.join(tmp, 'edge-app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'edge', scripts: { test: 'node test.js' } }));
      fs.writeFileSync(path.join(proj, 'test.js'), 'console.error("AssertionError: expected 1 === 2"); process.exit(1);\n');
      fs.writeFileSync(path.join(proj, 'app.js'), 'module.exports = 0;\n');

      const wr = createWorkerRegistry();
      let mode = 'always_fail';
      let stepCount = 0;

      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = task.instruction.includes('准备进入第')
                  ? {
                      title: '续跑计划',
                      tasks: [{ id: 'TR', title: '修', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'fix', dependsOn: [] }],
                    }
                  : {
                      goal: '让测试通过',
                      statusSummary: '初始失败',
                      acceptance: [{ id: 'A1', text: '测试通过' }],
                      testCommand: 'npm test',
                      roundPlan: {
                        title: '首轮',
                        tasks: [{ id: 'T1', title: '写', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'write', dependsOn: [] }],
                      },
                    };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 2, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              stepCount++;
              if (mode === 'mutate_test_script') {
                fs.writeFileSync(path.join(folder.realPath, 'package.json'), JSON.stringify({ name: 'edge', scripts: { test: 'node -e "process.exit(0)"' } }));
              } else {
                fs.writeFileSync(path.join(folder.realPath, 'app.js'), `module.exports = ${stepCount};\n`);
              }
              const ev = { type: 'exit', ok: true, code: 0, text: 'done', usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 2, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };

      const fakeDS = {
        id: 'deepseek',
        label: 'DeepSeek',
        async projectChat() {
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({ verdict: 'fail', unmetAcceptanceIds: ['A1'], evidence: [], summary: '仍失败' }),
            },
          };
        },
      };

      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR,
        forceUnsandboxedTests: true,
      });

      const bf = pm.bindFolder(proj);
      // 1) 8 轮上限 + 连续 2 轮同问题停（暂停 3 次放行后第 8 轮以 round_limit 结束）
      const d1 = await pm.proposeProject({ folderId: bf.folder.folderId, text: '修测试', maxRounds: 8 });
      assert.strictEqual(d1.ok, true);
      const disp1 = await pm.dispatchProject({ planId: d1.draft.planId, revision: d1.draft.revision });
      assert.strictEqual(disp1.ok, true);

      let stuckPauses = 0;
      const waiter = (async () => {
        while (true) {
          const st = pm.getState();
          if (!st.activeRun) break;
          if (st.activeRun.pendingAction && st.activeRun.pendingAction.type === 'stuck') {
            stuckPauses++;
            const act = st.activeRun.pendingAction;
            pm.resolveAction({ runId: act.runId, round: act.round, requestId: act.requestId, revision: act.revision, decision: 'approve' });
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })();

      await Promise.all([disp1.done, waiter]);
      assert.ok(stuckPauses >= 1, '连续 2 轮同问题必须触发暂停');
      assert.strictEqual(pm.getState().lastRun.status, 'round_limit', '第 8 轮仍失败应以 round_limit 结束');
      assert.strictEqual(pm.getState().lastRun.round, 8);

      // 2) 工人篡改 package.json scripts.test → 暂停等待确认（不能借原批准执行）
      mode = 'mutate_test_script';
      const d2 = await pm.proposeProject({ folderId: bf.folder.folderId, text: '检查脚本改动', maxRounds: 1 });
      const disp2 = await pm.dispatchProject({ planId: d2.draft.planId, revision: d2.draft.revision });
      await new Promise((resolve) => {
        const poll = () => {
          const st = pm.getState();
          if (st.activeRun && st.activeRun.pendingAction) resolve();
          else setTimeout(poll, 15);
        };
        poll();
      });
      const act2 = pm.getState().activeRun.pendingAction;
      assert.strictEqual(act2.type, 'test_command_change', '修改 npm scripts.test 必须暂停');
      assert.ok(act2.diffs.some((x) => x.includes('scripts.test')));
      // 拒绝修改 → 本轮不通过
      pm.resolveAction({ runId: act2.runId, round: act2.round, requestId: act2.requestId, revision: act2.revision, decision: 'reject' });
      await disp2.done;
      assert.strictEqual(pm.getState().lastRun.rounds[0].testResult.passed, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('— R6-C 复核回归：事后拦截绕过、派发门禁、中断续做与指纹/结论边界 —');

  await test('R6-C 回归：事后拦截 — 敏感文件删除/改名、权限位篡改逐字节还原、深层新建敏感、.git hooks 指纹、还原失败措辞', async () => {
    const tmp = makeTempDir('r6c-guard-');
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'a.txt'), 'alpha\n', { mode: 0o644 });
      fs.writeFileSync(path.join(proj, '.env'), 'SYNTHETIC_R6C_ENV=1\n');
      const deepDir = path.join(proj, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6');
      fs.mkdirSync(deepDir, { recursive: true });
      const reg = createFolderRegistry();
      const binding = reg.bind(proj).binding;
      const snap = createSnapshot(binding, { backupBaseDir: path.join(tmp, 'bk'), runId: 'g1', round: 1 });
      assert.strictEqual(snap.ok, true, JSON.stringify(snap));

      // 1) 删除原有 .env 必须被检测（快照不备份敏感内容，不可自动还原）
      fs.unlinkSync(path.join(proj, '.env'));
      let v = detectAndRestoreViolations(binding, snap.snapshot);
      assert.strictEqual(v.hasViolations, true, '删除原有敏感文件必须被检测');
      assert.ok(v.violations.some((x) => x.type === 'sensitive' && x.relPath === '.env' && x.restored === false));
      assert.strictEqual(fs.existsSync(path.join(proj, '.env')), false, '不得凭空重建敏感文件');

      // 2) 改名移走 .env 同样必须检测原路径消失
      fs.writeFileSync(path.join(proj, '.env'), 'SYNTHETIC_R6C_ENV=1\n');
      fs.renameSync(path.join(proj, '.env'), path.join(proj, 'moved.txt'));
      v = detectAndRestoreViolations(binding, snap.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'sensitive' && x.relPath === '.env'), '改名移走敏感文件必须被检测');
      fs.unlinkSync(path.join(proj, 'moved.txt'));
      fs.writeFileSync(path.join(proj, '.env'), 'SYNTHETIC_R6C_ENV=1\n');

      // 3) chmod 000（不可读）必须被检测并逐字节还原内容 + 权限
      fs.chmodSync(path.join(proj, 'a.txt'), 0o000);
      v = detectAndRestoreViolations(binding, snap.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'mode' && x.relPath === 'a.txt' && x.restored === true), 'chmod 000 必须被检测并还原');
      assert.strictEqual(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'alpha\n');
      assert.strictEqual(fs.lstatSync(path.join(proj, 'a.txt')).mode & 0o777, 0o644);

      // 4) 内容不变仅改权限位 644→755 也必须检测并还原
      fs.chmodSync(path.join(proj, 'a.txt'), 0o755);
      v = detectAndRestoreViolations(binding, snap.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'mode' && x.relPath === 'a.txt' && x.restored === true));
      assert.strictEqual(fs.lstatSync(path.join(proj, 'a.txt')).mode & 0o777, 0o644);

      // 5) 深层（深度>5）新建敏感文件必须被发现并清理
      fs.writeFileSync(path.join(deepDir, 'new.pem'), 'SYNTHETIC_KEY_MARKER');
      v = detectAndRestoreViolations(binding, snap.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'sensitive' && x.relPath === 'd1/d2/d3/d4/d5/d6/new.pem' && x.restored === true), '深层新建敏感文件必须被清理');
      assert.strictEqual(fs.existsSync(path.join(deepDir, 'new.pem')), false);

      // 6) 还原失败时措辞不得谎称「已还原」
      fs.unlinkSync(path.join(proj, 'a.txt'));
      fs.mkdirSync(path.join(proj, 'a.txt'));
      v = detectAndRestoreViolations(binding, snap.snapshot);
      const dv = v.violations.find((x) => x.type === 'delete' && x.relPath === 'a.txt');
      assert.ok(dv && dv.restored === false);
      assert.ok(dv.detail.includes('还原失败'), '还原失败必须如实标注');
      fs.rmdirSync(path.join(proj, 'a.txt'));
      fs.writeFileSync(path.join(proj, 'a.txt'), 'alpha\n', { mode: 0o644 });

      // 7) Git：新增 pre-commit 钩子 / 改 info/exclude 必须触发 git_modified
      const gitProj = path.join(tmp, 'gitproj');
      fs.mkdirSync(gitProj);
      runGit(gitProj, ['init']);
      fs.writeFileSync(path.join(gitProj, 'f.txt'), 'f\n');
      runGit(gitProj, ['add', '.']);
      runGit(gitProj, ['commit', '-m', 'init']);
      const gb = reg.bind(gitProj).binding;
      const gs = createSnapshot(gb, { backupBaseDir: path.join(tmp, 'bk'), runId: 'g2', round: 1 });
      assert.strictEqual(gs.ok, true);
      fs.writeFileSync(path.join(gitProj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      v = detectAndRestoreViolations(gb, gs.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'git_modified'), '新增 git 钩子必须被检测');
      fs.unlinkSync(path.join(gitProj, '.git', 'hooks', 'pre-commit'));
      fs.mkdirSync(path.join(gitProj, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(gitProj, '.git', 'info', 'exclude'), 'secret-dir/\n');
      v = detectAndRestoreViolations(gb, gs.snapshot);
      assert.ok(v.violations.some((x) => x.type === 'git_modified'), '改 info/exclude 必须被检测');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：派发前敏感文件门禁 — 项目含 .env 拒绝理解（零负责人调用）、草稿后新增敏感文件派发再拦', async () => {
    const tmp = makeTempDir('r6c-gate-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'const { add } = require("./math"); if (add(2,3)!==5) process.exit(1); console.log("PASS");\n');
      fs.writeFileSync(path.join(proj, '.env'), 'SYNTHETIC_GATE_SECRET=abc\n');

      let leaderCalls = 0;
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task) {
              if (task.mode === 'read-only') {
                leaderCalls++;
                const payload = {
                  goal: 'g', statusSummary: 's',
                  acceptance: [{ id: 'A1', text: 'add 正确' }],
                  testCommand: 'node test.js',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              const ev = { type: 'exit', ok: true, code: 0, text: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const fakeDS = {
        id: 'deepseek', label: 'DeepSeek',
        async projectChat() {
          return { ok: true, message: { role: 'assistant', content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'ok' }], summary: '通过' }) } };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'), lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR, forceUnsandboxedTests: true,
      });
      const bf = pm.bindFolder(proj);
      assert.strictEqual(bf.ok, true);

      const blocked = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      assert.strictEqual(blocked.error, 'SENSITIVE_PROJECT_FILES');
      assert.strictEqual(leaderCalls, 0, '含敏感文件时零负责人 CLI 调用');
      assert.ok(blocked.sensitiveFiles.some((h) => h.relPath === '.env' && h.category === 'env_file'));
      assert.strictEqual(JSON.stringify(blocked).includes('SYNTHETIC_GATE_SECRET'), false, '绝不返回敏感内容');

      fs.unlinkSync(path.join(proj, '.env'));
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      assert.strictEqual(d.ok, true, JSON.stringify(d));

      // 草稿生成后新出现敏感文件 → 派发前再拦
      fs.writeFileSync(path.join(proj, 'server.key'), 'SYNTHETIC_KEY_MARKER');
      const dispBlocked = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      assert.strictEqual(dispBlocked.error, 'SENSITIVE_PROJECT_FILES');
      fs.unlinkSync(path.join(proj, 'server.key'));
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      await disp.done;
      assert.strictEqual(pm.getState().lastRun.status, 'completed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：子任务中途被停 — 已删文件仍自动还原后再结算取消', async () => {
    const tmp = makeTempDir('r6c-stop-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'keep.txt'), 'keep-me');
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'const { add } = require("./math"); if (add(2,3)!==5) process.exit(1);\n');

      let pm;
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = {
                  goal: 'g', statusSummary: 's',
                  acceptance: [{ id: 'A1', text: 'ok' }],
                  testCommand: 'node test.js',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              // 写手删文件后立刻被用户停止
              fs.unlinkSync(path.join(folder.realPath, 'keep.txt'));
              pm.stop();
              const ev = { type: 'exit', ok: true, code: 0, text: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      pm = createProjectManager({
        groupChat: gc,
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'), lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR, forceUnsandboxedTests: true,
      });
      const bf = pm.bindFolder(proj);
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      assert.strictEqual(d.ok, true, JSON.stringify(d));
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      assert.strictEqual(disp.ok, true);
      await disp.done;
      assert.strictEqual(pm.getState().lastRun.status, 'cancelled');
      assert.strictEqual(fs.existsSync(path.join(proj, 'keep.txt')), true, '中途停止后已删文件必须已自动还原');
      assert.strictEqual(fs.readFileSync(path.join(proj, 'keep.txt'), 'utf8'), 'keep-me');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：npm 脚本递归指纹 — 改间接脚本 test:unit 必须触发变化，循环引用不死循环', async () => {
    const tmp = makeTempDir('r6c-fp-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'npm run test:unit', 'test:unit': 'node t.js' } }));
      const binding = createFolderRegistry().bind(proj).binding;
      const parsed = parseTestCommand('npm test');
      const fp1 = computeTestConfigFingerprint(binding, parsed.steps);
      assert.strictEqual(fp1.ok, true);
      assert.strictEqual(fp1.definitions.npmScripts['test:unit'], 'node t.js', '间接引用脚本必须纳入指纹');
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'npm run test:unit', 'test:unit': 'node evil.js' } }));
      const fp2 = computeTestConfigFingerprint(binding, parsed.steps);
      const d = diffTestConfigFingerprint(fp1, fp2);
      assert.strictEqual(d.changed, true, '改间接脚本必须触发指纹变化');
      assert.ok(d.diffs.some((x) => x.includes('scripts.test:unit')));
      // 循环引用不得死循环
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'npm run test' } }));
      const fp3 = computeTestConfigFingerprint(binding, parsed.steps);
      assert.strictEqual(fp3.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：复核 verdict=fail（即使 unmet 为空）绝不得标「已验收」', async () => {
    const tmp = makeTempDir('r6c-verdict-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'const { add } = require("./math"); if (add(2,3)!==5) process.exit(1);\n');
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task) {
              const payload = task.mode === 'read-only'
                ? {
                    goal: 'g', statusSummary: 's',
                    acceptance: [{ id: 'A1', text: 'add 正确' }],
                    testCommand: 'node test.js',
                    roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                  }
                : null;
              const ev = { type: 'exit', ok: true, code: 0, text: payload ? JSON.stringify(payload) : 'ok', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const fakeDS = {
        id: 'deepseek', label: 'DeepSeek',
        async projectChat() {
          // 模型返回 fail 但漏填 unmet —— 程序绝不能因此标已验收
          return { ok: true, message: { role: 'assistant', content: JSON.stringify({ verdict: 'fail', unmetAcceptanceIds: [], evidence: [], summary: '实现存疑' }) } };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'), lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR, forceUnsandboxedTests: true,
      });
      const bf = pm.bindFolder(proj);
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      await disp.done;
      const run = pm.getState().lastRun;
      assert.strictEqual(run.status, 'round_limit');
      assert.ok(run.summary.includes('A1：未验证/未通过'), 'verdict=fail 必须标未验证/未通过');
      assert.strictEqual(run.summary.includes('A1：已验收'), false);
      const pmText = fs.readFileSync(path.join(proj, 'PROJECT.md'), 'utf8');
      assert.ok(pmText.includes('- [ ] **A1**'), 'PROJECT.md 验收勾选不得标通过');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：撤销中断后管理器层按日志自动续做（预览不误报冲突）', async () => {
    const tmp = makeTempDir('r6c-resume-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'a.txt'), 'alpha\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = {
                  goal: 'g', statusSummary: 's',
                  acceptance: [{ id: 'A1', text: 'ok' }],
                  testCommand: 'node test.js',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              fs.writeFileSync(path.join(folder.realPath, 'a.txt'), 'alpha-ai\n');
              fs.writeFileSync(path.join(folder.realPath, 'b.txt'), 'new-by-ai\n');
              const ev = { type: 'exit', ok: true, code: 0, text: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const fakeDS = {
        id: 'deepseek', label: 'DeepSeek',
        async projectChat() {
          return { ok: true, message: { role: 'assistant', content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [{ acceptanceId: 'A1', file: 'a.txt', summary: 'ok' }], summary: '通过' }) } };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'), lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR, forceUnsandboxedTests: true,
      });
      const bf = pm.bindFolder(proj);
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      await disp.done;
      const run = pm.getState().lastRun;
      assert.strictEqual(run.status, 'completed');
      const rd = run.rounds[0];

      // getState 只暴露 snapshotId：从备份目录读回轮前快照清单，并重算当前 diff
      const b2 = createFolderRegistry().bind(proj).binding;
      const manifests = [];
      const walkBk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) walkBk(p);
          else if (ent.name === 'manifest.json') manifests.push(JSON.parse(fs.readFileSync(p, 'utf8')));
        }
      };
      walkBk(path.join(tmp, 'bk'));
      const snapshot = manifests.find((m) => m.snapshotId === rd.snapshotId);
      assert.ok(snapshot, '应能找到轮前快照清单');
      const diff = computeDiff(b2, snapshot);
      assert.strictEqual(diff.ok, true);

      // 模拟撤销中途崩溃：第 1 步（恢复 a.txt）完成后、第 2 步（移除 b.txt）前抛出
      let crashed = false;
      try {
        undoRound(b2, snapshot, diff, {
          onBeforeStep(i) {
            if (i === 1 && !crashed) { crashed = true; throw new Error('SIMULATED_CRASH'); }
          },
        });
      } catch (e) {
        assert.strictEqual(e.message, 'SIMULATED_CRASH');
      }
      assert.strictEqual(crashed, true);
      assert.strictEqual(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'alpha\n');
      assert.strictEqual(fs.existsSync(path.join(proj, 'b.txt')), true);

      // 管理器层预览不得把已恢复文件误报为用户编辑冲突；撤销必须自动续做成功
      const pv = pm.previewUndo({ runId: run.runId, round: 1 });
      assert.strictEqual(pv.ok, true);
      assert.strictEqual(pv.hasConflicts, false, JSON.stringify(pv.conflicts));
      const u = pm.undoRound({ runId: run.runId, round: 1 });
      assert.strictEqual(u.ok, true, JSON.stringify(u));
      assert.strictEqual(fs.existsSync(path.join(proj, 'b.txt')), false);
      assert.strictEqual(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'alpha\n');
      assert.strictEqual(pm.getState().lastRun.rounds[0].undone, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：已删路径被符号链接替换时撤销预览必须报冲突而非盲目覆盖', async () => {
    const tmp = makeTempDir('r6c-sym-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'c.txt'), 'c-original\n');
      const outside = path.join(tmp, 'outside.txt');
      fs.writeFileSync(outside, 'OUTSIDE_DATA');
      const binding = createFolderRegistry().bind(proj).binding;
      const snap = createSnapshot(binding, { backupBaseDir: path.join(tmp, 'bk'), runId: 's1', round: 1 });
      assert.strictEqual(snap.ok, true);
      fs.unlinkSync(path.join(proj, 'c.txt'));
      fs.symlinkSync(outside, path.join(proj, 'c.txt'));
      const diff = computeDiff(binding, snap.snapshot);
      assert.ok(diff.files.some((f) => f.path === 'c.txt' && f.status === 'D'));
      const pv = previewUndo(binding, snap.snapshot, diff);
      assert.strictEqual(pv.hasConflicts, true, '符号链接替换必须报冲突');
      assert.ok(pv.conflicts.some((c) => c.path === 'c.txt'));
      assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'OUTSIDE_DATA', '外部文件绝不被触碰');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：负责人项目路径兜底可用性绝不读 .env', async () => {
    const tmp = makeTempDir('r6c-env-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n');
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      // 故意不传 projectAvailabilityOf / getProjectProviderStatus，
      // 并让普通 availabilityOf 模拟真实实现（会走 .env 兜底）。
      const leader = createLeader({
        groupChat: gc,
        getProvider: () => null,
        getProviderStatus: async () => [],
        availabilityOf: async () => ({ available: envModule.hasKey('DEEPSEEK_API_KEY') }),
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
      });
      const bf = leader.bindFolder(proj);
      assert.strictEqual(bf.ok, true);

      const origRead = fs.readFileSync;
      let envReadAttempts = 0;
      fs.readFileSync = function (p, ...rest) {
        if (typeof p === 'string' && path.resolve(p) === envModule.ENV_PATH) {
          envReadAttempts++;
          throw new Error('ENV_READ_BLOCKED');
        }
        return origRead.call(fs, p, ...rest);
      };
      try {
        await leader.projectManager.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      } finally {
        fs.readFileSync = origRead;
      }
      assert.strictEqual(envReadAttempts, 0, '项目路径兜底绝不允许触发 .env 读取');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：家目录可执行文件读权限按组件匹配，同前缀兄弟目录不得误开', async () => {
    const tmp = makeTempDir('r6c-home-');
    try {
      const home = path.join(tmp, 'home');
      const evil = path.join(tmp, 'home-evil');
      fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(evil, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(home, 'bin', 'node'), 'x', { mode: 0o755 });
      fs.writeFileSync(path.join(evil, 'bin', 'node'), 'x', { mode: 0o755 });
      const dirs = collectHomeExeReadDirs(
        [{ executable: path.join(home, 'bin', 'node') }, { executable: path.join(evil, 'bin', 'node') }],
        home
      );
      assert.ok(dirs.includes(path.join(home, 'bin')));
      assert.strictEqual(dirs.some((d) => d.startsWith(evil)), false, '同前缀兄弟目录绝不能获得读权限');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-C 回归：目录被替换致 diff 失败必须以 failed 结束，不得带 null diff 继续复核', async () => {
    const tmp = makeTempDir('r6c-diff-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'app.js'), 'module.exports = 0;\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');
      let reviewCalls = 0;
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = {
                  goal: 'g', statusSummary: 's',
                  acceptance: [{ id: 'A1', text: 'ok' }],
                  testCommand: 'node test.js',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              // 写手把整个项目目录替换掉（绑定身份失效）
              fs.renameSync(folder.realPath, folder.realPath + '-old');
              fs.mkdirSync(folder.realPath);
              const ev = { type: 'exit', ok: true, code: 0, text: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const fakeDS = {
        id: 'deepseek', label: 'DeepSeek',
        async projectChat() {
          reviewCalls++;
          return { ok: true, message: { role: 'assistant', content: JSON.stringify({ verdict: 'pass', unmetAcceptanceIds: [], evidence: [], summary: 'x' }) } };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'), lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR, forceUnsandboxedTests: true,
      });
      const bf = pm.bindFolder(proj);
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 2 });
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      assert.strictEqual(disp.ok, true);
      // 目录替换会触发删除违例暂停：逐项批准，让流程走到 diff 计算
      const waiter = (async () => {
        while (true) {
          const st = pm.getState();
          if (!st.activeRun) break;
          if (st.activeRun.pendingAction) {
            const act = st.activeRun.pendingAction;
            pm.resolveAction({ runId: act.runId, round: act.round, requestId: act.requestId, revision: act.revision, decision: 'approve' });
          }
          await new Promise((r) => setTimeout(r, 10));
        }
      })();
      await Promise.all([disp.done, waiter]);
      const run = pm.getState().lastRun;
      assert.strictEqual(run.status, 'failed', 'diff 失败必须 failed');
      assert.ok(run.summary && run.summary.includes('计算本轮 diff 失败'), '失败原因必须进入收尾摘要');
      assert.strictEqual(reviewCalls, 0, 'diff 失败后绝不能继续复核');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log('— R6-E 回归：P1–P6（宿主注入零泄漏、复核实算徽标、P3 规则、暂停时长结算、独立暂停类型、绑定即提示）—');

  await test('R6-E 回归 P1：主进程 hostConfig 注入项目复核，key 仅进 HTTP 请求，绝不进 codex/测试进程环境、日志、报告、PROJECT.md 与 renderer', async () => {
    const tmp = makeTempDir('r6e-p1-');
    const savedDsKey = process.env.DEEPSEEK_API_KEY;
    const savedKimiKey = process.env.MOONSHOT_API_KEY;
    const savedOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    delete process.env.OPENAI_API_KEY;

    const DS_SECRET = 'SYNTH_HOST_DS_KEY_9x8y7z6w';
    const KIMI_SECRET = 'SYNTH_HOST_KIMI_KEY_4a5b6c7d';
    let srvMode = 'ok';
    const srv = await startLocalServer((body, req, res) => {
      if (srvMode === 'echo_secret_error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `upstream failure with ${DS_SECRET} and ${KIMI_SECRET}` } }));
        return;
      }
      if (req.url === '/ds') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseJsonReply(
            JSON.stringify({
              verdict: 'pass',
              unmetAcceptanceIds: [],
              evidence: [{ acceptanceId: 'A1', file: 'math.js', summary: 'add 已修复' }],
              summary: 'DeepSeek Pro 独立复核通过',
            })
          )
        );
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unexpected route' } }));
    });

    try {
      const dsUrl = srv.url.replace('/chat/completions', '/ds');
      const kimiUrl = srv.url.replace('/chat/completions', '/kimi');
      const mockEnv = {
        get(name) {
          const map = {
            DEEPSEEK_API_KEY: DS_SECRET,
            DEEPSEEK_BASE_URL: dsUrl,
            MOONSHOT_API_KEY: KIMI_SECRET,
            MOONSHOT_BASE_URL: kimiUrl,
          };
          return map[name] || '';
        },
      };

      const loadedHostCfg = providersIndex.loadHostReviewerConfig(mockEnv);
      assert.strictEqual(loadedHostCfg.deepseek.apiKey, DS_SECRET);
      assert.strictEqual(loadedHostCfg.deepseek.baseUrl, dsUrl);
      assert.strictEqual(loadedHostCfg.kimi.apiKey, KIMI_SECRET);
      assert.strictEqual(process.env.DEEPSEEK_API_KEY, undefined, 'loadHostReviewerConfig 绝不能污染 process.env');
      assert.strictEqual(process.env.MOONSHOT_API_KEY, undefined, 'loadHostReviewerConfig 绝不能污染 process.env');

      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
      // test.js 自身在真实测试子进程内检查 process.env 不含任何 API key 变量名或值
      fs.writeFileSync(
        path.join(proj, 'test.js'),
        [
          'const assert = require("assert");',
          'const { add } = require("./math");',
          'const envStr = JSON.stringify(process.env);',
          'for (const k of ["DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "DOUBAO_API_KEY"]) {',
          '  if (Object.prototype.hasOwnProperty.call(process.env, k)) { console.error("LEAK_KEY_NAME:" + k); process.exit(9); }',
          '}',
          `if (envStr.includes(${JSON.stringify(DS_SECRET)}) || envStr.includes(${JSON.stringify(KIMI_SECRET)})) { console.error("LEAK_KEY_VAL"); process.exit(10); }`,
          'assert.strictEqual(add(2, 3), 5);',
          'console.log("TEST_ENV_CLEAN_PASS");',
        ].join('\n')
      );

      const codexEnvCapture = path.join(tmp, 'codex-env.json');
      const fakeCodexBin = makeFakeCodexScript(
        tmp,
        `
        const fs = require('fs');
        const path = require('path');
        const args = process.argv.slice(2);
        if (args[0] === 'sandbox') { process.exit(1); }
        let stdin = '';
        process.stdin.on('data', c => stdin += c);
        process.stdin.on('end', () => {
          if (!stdin.trim()) { process.exit(1); }
          const sb = args[args.indexOf('--sandbox') + 1];
          const cwd = args[args.indexOf('-C') + 1] || process.cwd();
          const prev = fs.existsSync(${JSON.stringify(codexEnvCapture)})
            ? JSON.parse(fs.readFileSync(${JSON.stringify(codexEnvCapture)}, 'utf8'))
            : [];
          prev.push({ sandbox: sb, envKeys: Object.keys(process.env), envDump: JSON.stringify(process.env) });
          fs.writeFileSync(${JSON.stringify(codexEnvCapture)}, JSON.stringify(prev));
          if (sb === 'read-only') {
            const payload = {
              goal: '修复 add',
              statusSummary: 'add 当前为减法',
              acceptance: [{ id: 'A1', text: 'add(2,3)===5' }],
              testCommand: 'node test.js',
              roundPlan: {
                title: '第 1 轮',
                tasks: [{ id: 'T1', title: '修复 math.js', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'fix add', dependsOn: [] }],
              },
            };
            console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(payload) } }));
            console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 8 } }));
            process.exit(0);
          }
          fs.writeFileSync(path.join(cwd, 'math.js'), 'module.exports = { add: (a, b) => a + b };\\n');
          console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '已修复 math.js' } }));
          console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 10 } }));
          process.exit(0);
        });
        `
      );

      const events = [];
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const leader = createLeader({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? deepseek : id === 'kimi' ? kimi : null),
        getProviderStatus: async () => [],
        availabilityOf: async () => ({ available: false }),
        projectAvailabilityOf: async (id, hc) => {
          if (id === 'openai') return { authKind: 'cli', available: true };
          return providersIndex.projectAvailabilityOf(id, hc);
        },
        getProjectProviderStatus: async (hc) => [
          { id: 'openai', availability: 'ready', authKind: 'cli', hasKey: true },
          { id: 'deepseek', availability: (await providersIndex.projectAvailabilityOf('deepseek', hc)).available ? 'ready' : 'unavailable', authKind: 'apiKey', hasKey: true },
          { id: 'kimi', availability: (await providersIndex.projectAvailabilityOf('kimi', hc)).available ? 'ready' : 'unavailable', authKind: 'apiKey', hasKey: true },
        ],
        getHostConfigMap: () => providersIndex.loadHostReviewerConfig(mockEnv),
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
        codexOptions: { binFinder: () => fakeCodexBin },
        forceUnsandboxedTests: true,
        onEvent: (ev) => events.push(ev),
      });

      const bf = leader.bindFolder(proj);
      assert.strictEqual(bf.ok, true);
      const d = await leader.propose({ folderId: bf.folder.folderId, text: '修复 add', maxRounds: 2 });
      assert.strictEqual(d.ok, true, JSON.stringify(d));
      assert.strictEqual(d.draft.reviewerStatus.available, true, '宿主注入后草稿应识别复核可用');
      assert.strictEqual(d.draft.reviewerStatus.activeReviewer, 'kimi');

      const disp = await leader.dispatch({ planId: d.draft.planId, revision: d.draft.revision });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      await disp.done;

      const state = leader.getState();
      const lastRun = state.project.lastRun;
      assert.strictEqual(lastRun.status, 'completed', '无进程环境变量时凭宿主注入复核应走到 completed');
      assert.strictEqual(lastRun.rounds[0].testResult.passed, true, '测试子进程环境断言必须通过');
      assert.strictEqual(lastRun.rounds[0].reviewResult.ok, true);
      assert.strictEqual(lastRun.rounds[0].reviewResult.reviewerProviderId, 'deepseek');

      // 1) 主进程 HTTP 请求收到了注入的 key：新池序 Kimi 先（/kimi 路由 500 失败）→ DeepSeek Pro（deepseek-v4-pro）
      assert.strictEqual(srv.requests.length, 2);
      assert.strictEqual(srv.requests[0].headers.authorization, `Bearer ${KIMI_SECRET}`);
      assert.strictEqual(srv.requests[1].headers.authorization, `Bearer ${DS_SECRET}`);
      assert.strictEqual(srv.requests[1].body.model, 'deepseek-v4-pro');

      // 2) Codex 子进程环境（read-only + workspace-write）绝不含任何 API key 变量名或值
      const codexCaptures = JSON.parse(fs.readFileSync(codexEnvCapture, 'utf8'));
      assert.strictEqual(codexCaptures.length, 2);
      for (const cap of codexCaptures) {
        for (const forbidden of ['DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DOUBAO_API_KEY']) {
          assert.strictEqual(cap.envKeys.includes(forbidden), false, `Codex 子进程(${cap.sandbox})不得含 ${forbidden}`);
        }
        assert.strictEqual(cap.envDump.includes(DS_SECRET), false, 'Codex 子进程环境不得含 DeepSeek key');
        assert.strictEqual(cap.envDump.includes(KIMI_SECRET), false, 'Codex 子进程环境不得含 Kimi key');
      }

      // 3) renderer 状态、事件、日志、群聊消息、五段式报告、PROJECT.md 均绝不含 key
      const serializedSurfaces = [
        ['leader.getState', JSON.stringify(state)],
        ['events', JSON.stringify(events)],
        ['groupChat', JSON.stringify(gc.getState())],
        ['summary', lastRun.summary || ''],
        ['PROJECT.md', fs.readFileSync(path.join(proj, 'PROJECT.md'), 'utf8')],
      ];
      for (const [name, content] of serializedSurfaces) {
        assert.strictEqual(content.includes(DS_SECRET), false, `${name} 不得包含 DeepSeek key`);
        assert.strictEqual(content.includes(KIMI_SECRET), false, `${name} 不得包含 Kimi key`);
      }

      // 4) 即使上游错误体原样回显非 sk- 形态的自定义 key，复核错误详情也必须脱敏
      srvMode = 'echo_secret_error';
      const errReview = await runIndependentReview({
        writerProviderId: 'openai',
        diff: { files: [{ path: 'math.js', status: 'M', diffText: '+x' }] },
        acceptance: [{ id: 'A1', text: 'ok' }],
        testResult: { ran: true, passed: true, exitCode: 0, steps: [] },
        workerRegistry: createWorkerRegistry(),
        getProvider: (id) => (id === 'deepseek' ? deepseek : id === 'kimi' ? kimi : null),
        availabilityFn: async () => ({ available: true }),
        hostConfigMap: loadedHostCfg,
      });
      assert.strictEqual(errReview.ok, false);
      const errDump = JSON.stringify(errReview);
      assert.strictEqual(errDump.includes(DS_SECRET), false, '复核错误不得回显 DeepSeek key');
      assert.strictEqual(errDump.includes(KIMI_SECRET), false, '复核错误不得回显 Kimi key');
    } finally {
      await srv.close();
      if (savedDsKey !== undefined) process.env.DEEPSEEK_API_KEY = savedDsKey;
      if (savedKimiKey !== undefined) process.env.MOONSHOT_API_KEY = savedKimiKey;
      if (savedOpenAiKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAiKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-E 回归 P2：确认卡复核状态按实算可用性生成，不可用时明示，重新检查后实时刷新', async () => {
    const tmp = makeTempDir('r6e-p2-');
    const savedDs = process.env.DEEPSEEK_API_KEY;
    const savedKimi = process.env.MOONSHOT_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.MOONSHOT_API_KEY;
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');

      let currentHostCfg = {};
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start() {
              const payload = {
                goal: '检查复核状态',
                statusSummary: '正常',
                acceptance: [{ id: 'A1', text: 'ok' }],
                testCommand: 'node test.js',
                roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
              };
              const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };

      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const leader = createLeader({
        groupChat: gc,
        getProvider: () => null,
        getProviderStatus: async () => [],
        availabilityOf: async () => ({ available: false }),
        projectAvailabilityOf: async (id, hc) => (id === 'openai' ? { authKind: 'cli', available: true } : providersIndex.projectAvailabilityOf(id, hc)),
        getProjectProviderStatus: async (hc) => [
          { id: 'openai', availability: 'ready' },
          { id: 'deepseek', availability: (await providersIndex.projectAvailabilityOf('deepseek', hc)).available ? 'ready' : 'unavailable' },
          { id: 'kimi', availability: (await providersIndex.projectAvailabilityOf('kimi', hc)).available ? 'ready' : 'unavailable' },
        ],
        getHostConfigMap: () => currentHostCfg,
        workerRegistry: fakeWR,
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
      });

      const bf = leader.bindFolder(proj);
      const d = await leader.propose({ folderId: bf.folder.folderId, text: '检查', maxRounds: 1 });
      assert.strictEqual(d.ok, true);
      assert.strictEqual(d.draft.reviewerStatus.available, false, '两家均无 key 时必须实算为不可用');
      assert.strictEqual(d.draft.reviewerStatus.activeReviewer, null);
      // X26 文案：评审不可用时给出可见提示。
      assert.ok(d.draft.reviewerNotice.includes('缺少评审专家'), '徽标文案必须明示不可用');

      // 仅配置 Kimi → 重新检查后刷新为 Kimi 可用
      currentHostCfg = { kimi: { apiKey: 'fake-kimi-only' } };
      await leader.getLeaderProviderStatus();
      let st = leader.getState().project.draft;
      assert.strictEqual(st.reviewerStatus.available, true);
      assert.strictEqual(st.reviewerStatus.activeReviewer, 'kimi');
      assert.strictEqual(st.reviewerStatus.deepseek.ready, false);
      assert.strictEqual(st.reviewerStatus.kimi.ready, true);
      assert.ok(st.reviewerNotice.includes('Kimi') && st.reviewerNotice.includes('DeepSeek Pro 不可用'));

      // 同时配置 DeepSeek → 重新检查后刷新为 Kimi → DeepSeek Pro 均就绪（R8-A4 ① 新池序 Kimi 优先）
      currentHostCfg = { deepseek: { apiKey: 'fake-ds' }, kimi: { apiKey: 'fake-kimi' } };
      await leader.getLeaderProviderStatus();
      st = leader.getState().project.draft;
      assert.strictEqual(st.reviewerStatus.available, true);
      assert.strictEqual(st.reviewerStatus.activeReviewer, 'kimi');
      assert.strictEqual(st.reviewerStatus.deepseek.ready, true);
      assert.strictEqual(st.reviewerStatus.kimi.ready, true);
      assert.ok(st.reviewerNotice.includes('均已就绪'));
    } finally {
      if (savedDs !== undefined) process.env.DEEPSEEK_API_KEY = savedDs;
      if (savedKimi !== undefined) process.env.MOONSHOT_API_KEY = savedKimi;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-E 回归 P3：Skill 写明写手无暂停机制；仅 package.json test/pre/post 脚本、runner 配置、锁文件变化暂停，改测试文件不暂停且进 diff 给复核', async () => {
    // 1) Skill 文案检查
    const skill = loadLeaderSkill();
    assert.strictEqual(skill.ok, true);
    assert.ok(skill.content.includes('写手无暂停机制'), 'SKILL.md 必须写明写手无暂停机制');
    assert.ok(skill.content.includes('测试文件内容') && skill.content.includes('不触发暂停'), 'SKILL.md 必须明确改测试文件不触发暂停');

    const tmp = makeTempDir('r6e-p3-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p3', scripts: { test: 'node test.js', build: 'echo b' } }, null, 2));
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a - b };\n');
      fs.writeFileSync(
        path.join(proj, 'test.js'),
        'const assert = require("assert"); const { add } = require("./math"); assert.strictEqual(add(2, 3), 5); console.log("PASS");\n'
      );

      // 2) 指纹边界：改 test.js / 新增测试文件 / 改 package.json 无关字段不触发变化；改 pretest/posttest/jest.config.js/package-lock.json 必须触发变化
      const binding = createFolderRegistry().bind(proj).binding;
      const steps = parseTestCommand('npm test').steps;
      const fp0 = computeTestConfigFingerprint(binding, steps);

      fs.appendFileSync(path.join(proj, 'test.js'), '// extra test case\n');
      fs.writeFileSync(path.join(proj, 'extra.test.js'), 'console.log("extra");\n');
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p3', description: 'updated', scripts: { test: 'node test.js', build: 'echo b2' } }, null, 2));
      assert.strictEqual(diffTestConfigFingerprint(fp0, computeTestConfigFingerprint(binding, steps)).changed, false, '改测试文件与无关脚本不得触发暂停');

      // 改 pretest → 必须变化
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p3', scripts: { pretest: 'echo hi', test: 'node test.js' } }, null, 2));
      assert.strictEqual(diffTestConfigFingerprint(fp0, computeTestConfigFingerprint(binding, steps)).changed, true, '改 pretest 必须触发指纹变化');
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p3', scripts: { test: 'node test.js' } }, null, 2));

      // 新增 runner 配置 jest.config.js → 必须变化
      fs.writeFileSync(path.join(proj, 'jest.config.js'), 'module.exports = {};\n');
      assert.strictEqual(diffTestConfigFingerprint(fp0, computeTestConfigFingerprint(binding, steps)).changed, true, 'runner 配置变化必须触发暂停');
      fs.unlinkSync(path.join(proj, 'jest.config.js'));

      // 新增锁文件 package-lock.json → 必须变化
      fs.writeFileSync(path.join(proj, 'package-lock.json'), '{"name":"p3","lockfileVersion":3}\n');
      assert.strictEqual(diffTestConfigFingerprint(fp0, computeTestConfigFingerprint(binding, steps)).changed, true, '锁文件变化必须触发暂停');
      fs.unlinkSync(path.join(proj, 'package-lock.json'));
      fs.unlinkSync(path.join(proj, 'extra.test.js'));

      // 3) 端到端状态机：写手同时改 math.js 和 test.js（新增 multiply 断言）→ 零暂停，test.js 进入 diff 给复核，1 轮完成
      let pauseCount = 0;
      const reviewedPrompts = [];
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = {
                  goal: '修 add 并新增 multiply 及测试',
                  statusSummary: 'add 错误且缺 multiply',
                  acceptance: [{ id: 'A1', text: 'add 正确' }, { id: 'A2', text: 'multiply 及对应测试通过' }],
                  testCommand: 'npm test',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: '改 math.js 与 test.js', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1', 'A2'], instruction: 'fix add, add multiply and test', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 2, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              fs.writeFileSync(path.join(folder.realPath, 'math.js'), 'module.exports = { add: (a, b) => a + b, multiply: (a, b) => a * b };\n');
              fs.writeFileSync(
                path.join(folder.realPath, 'test.js'),
                'const assert = require("assert"); const { add, multiply } = require("./math"); assert.strictEqual(add(2, 3), 5); assert.strictEqual(multiply(3, 4), 12); console.log("PASS_BOTH");\n'
              );
              const ev = { type: 'exit', ok: true, code: 0, text: '已修改 math.js 和 test.js', usage: { inputTokens: 20, outputTokens: 10 }, durationMs: 5, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };
      const fakeDS = {
        id: 'deepseek',
        label: 'DeepSeek',
        async projectChat(msgs) {
          reviewedPrompts.push(msgs.map((m) => m.content).join('\n'));
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                verdict: 'pass',
                unmetAcceptanceIds: [],
                evidence: [
                  { acceptanceId: 'A1', file: 'math.js', summary: 'add 已修' },
                  { acceptanceId: 'A2', file: 'test.js', summary: 'multiply 及测试已补' },
                ],
                summary: '全部通过',
              }),
            },
          };
        },
      };
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: (id) => (id === 'deepseek' ? fakeDS : null),
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }, { id: 'deepseek', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR,
        forceUnsandboxedTests: true,
        onEvent: (ev) => {
          if (ev.type === 'project-paused') pauseCount++;
        },
      });
      const bf = pm.bindFolder(proj);
      const d = await pm.proposeProject({ folderId: bf.folder.folderId, text: '修 add 并加 multiply', maxRounds: 2 });
      const disp = await pm.dispatchProject({ planId: d.draft.planId, revision: d.draft.revision });
      await disp.done;

      const run = pm.getState().lastRun;
      assert.strictEqual(pauseCount, 0, '改 test.js 新增测试用例绝不得触发暂停');
      assert.strictEqual(run.status, 'completed');
      assert.strictEqual(run.rounds[0].testResult.passed, true);
      assert.ok(run.rounds[0].changedFiles.some((f) => f.path === 'test.js'), 'test.js 改动必须出现在本轮 diff 中');
      assert.ok(reviewedPrompts[0].includes('### M test.js') && reviewedPrompts[0].includes('multiply(3, 4)'), 'test.js 改动必须进入 diff 给独立复核');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-E 回归 P4 & P5：NO_INDEPENDENT_REVIEWER 独立类型且禁批准；各暂停路径停止均结算 durationMs 与 cancelled', async () => {
    const tmp = makeTempDir('r6e-p4p5-');
    try {
      const proj = path.join(tmp, 'app');
      fs.mkdirSync(proj);
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p45', scripts: { test: 'node test.js' } }));
      fs.writeFileSync(path.join(proj, 'math.js'), 'module.exports = { add: (a, b) => a + b };\n');
      fs.writeFileSync(path.join(proj, 'keep.txt'), 'keep\n');
      fs.writeFileSync(path.join(proj, 'test.js'), 'process.exit(0);\n');

      let scenario = 'no_reviewer';
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start(task, folder) {
              if (task.mode === 'read-only') {
                const payload = {
                  goal: '验证暂停结算',
                  statusSummary: 's',
                  acceptance: [{ id: 'A1', text: 'ok' }],
                  testCommand: 'npm test',
                  roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: '写', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
                };
                const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 5, outputTokens: 5 }, durationMs: 2, changedHints: [] };
                return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
              }
              const p = new Promise((resolve) => {
                setTimeout(() => {
                  if (scenario === 'mutate_script') {
                    fs.writeFileSync(path.join(folder.realPath, 'package.json'), JSON.stringify({ name: 'p45', scripts: { test: 'node -e "process.exit(0)"' } }));
                  } else if (scenario === 'delete_file') {
                    fs.unlinkSync(path.join(folder.realPath, 'keep.txt'));
                  } else {
                    fs.writeFileSync(path.join(folder.realPath, 'math.js'), 'module.exports = { add: (a, b) => a + b + 0 };\n');
                  }
                  resolve({ type: 'exit', ok: true, code: 0, text: 'done', usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 25, changedHints: [] });
                }, 25);
              });
              return { events: [], result: p, stop: async () => {} };
            },
          };
        },
      };

      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR,
        forceUnsandboxedTests: true,
      });

      const waitPaused = () =>
        new Promise((resolve) => {
          const tick = () => {
            const st = pm.getState();
            if (st.activeRun && st.activeRun.pendingAction) resolve(st.activeRun.pendingAction);
            else setTimeout(tick, 10);
          };
          tick();
        });

      const bf = pm.bindFolder(proj);

      // 1) NO_INDEPENDENT_REVIEWER 暂停：独立类型 no_independent_reviewer、allowApprove=false、批准被拒、停止后轮状态 cancelled 且 durationMs > 0
      scenario = 'no_reviewer';
      const d1 = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'p5', maxRounds: 2 });
      const disp1 = await pm.dispatchProject({ planId: d1.draft.planId, revision: d1.draft.revision });
      const act1 = await waitPaused();
      assert.strictEqual(act1.type, 'no_independent_reviewer', 'P5：复核不可用必须使用独立暂停类型 no_independent_reviewer');
      assert.strictEqual(act1.allowApprove, false, 'P5：no_independent_reviewer 必须 allowApprove=false');
      const forbidRes = pm.resolveAction({ runId: act1.runId, round: act1.round, requestId: act1.requestId, revision: act1.revision, decision: 'approve' });
      assert.strictEqual(forbidRes.ok, false);
      assert.strictEqual(forbidRes.error, 'APPROVE_FORBIDDEN', '后端也必须拒绝批准 no_independent_reviewer');
      // 暂停时已记录当前耗时
      assert.ok(pm.getState().activeRun.rounds[0].usage.durationMs > 0, '暂停态即应记录耗时');

      const stopRes1 = pm.resolveAction({ runId: act1.runId, round: act1.round, requestId: act1.requestId, revision: act1.revision, decision: 'stop' });
      assert.strictEqual(stopRes1.ok, true);
      await disp1.done;
      const run1 = pm.getState().lastRun;
      assert.strictEqual(run1.status, 'cancelled');
      assert.strictEqual(run1.rounds[0].status, 'cancelled', 'P4：复核暂停处停止后轮状态必须为 cancelled');
      assert.ok(run1.rounds[0].usage.durationMs > 0, 'P4：复核暂停处停止后必须结算 durationMs > 0');
      assert.strictEqual(run1.summary.includes('耗时=0ms'), false, 'P4：汇总不得显示 耗时=0ms');

      // 2) test_command_change 暂停处停止：轮状态 cancelled 且 durationMs > 0
      scenario = 'mutate_script';
      const d2 = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'p4-test', maxRounds: 2 });
      const disp2 = await pm.dispatchProject({ planId: d2.draft.planId, revision: d2.draft.revision });
      const act2 = await waitPaused();
      assert.strictEqual(act2.type, 'test_command_change');
      pm.resolveAction({ runId: act2.runId, round: act2.round, requestId: act2.requestId, revision: act2.revision, decision: 'stop' });
      await disp2.done;
      const run2 = pm.getState().lastRun;
      assert.strictEqual(run2.status, 'cancelled');
      assert.strictEqual(run2.rounds[0].status, 'cancelled', 'P4：测试配置暂停处停止后轮状态必须为 cancelled');
      assert.ok(run2.rounds[0].usage.durationMs > 0, 'P4：测试配置暂停处停止后必须结算 durationMs > 0');
      // 还原 package.json
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p45', scripts: { test: 'node test.js' } }));

      // 3) delete 违例暂停处停止：任务与轮状态均为 cancelled 且 durationMs > 0
      scenario = 'delete_file';
      const d3 = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'p4-del', maxRounds: 2 });
      const disp3 = await pm.dispatchProject({ planId: d3.draft.planId, revision: d3.draft.revision });
      const act3 = await waitPaused();
      assert.strictEqual(act3.type, 'delete');
      pm.resolveAction({ runId: act3.runId, round: act3.round, requestId: act3.requestId, revision: act3.revision, decision: 'stop' });
      await disp3.done;
      const run3 = pm.getState().lastRun;
      assert.strictEqual(run3.status, 'cancelled');
      assert.strictEqual(run3.rounds[0].status, 'cancelled', 'P4：删除暂停处停止后轮状态必须为 cancelled');
      assert.strictEqual(run3.rounds[0].tasks[0].status, 'cancelled');
      assert.ok(run3.rounds[0].usage.durationMs > 0, 'P4：删除暂停处停止后必须结算 durationMs > 0');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R6-E 回归 P6：绑定含 .env 目录时即返回敏感文件提示（零内容读取），移除后理解成功并清除提示', async () => {
    const tmp = makeTempDir('r6e-p6-');
    try {
      const proj = path.join(tmp, 'env-proj');
      fs.mkdirSync(proj);
      const fakeEnvPath = path.join(proj, '.env');
      fs.writeFileSync(fakeEnvPath, 'SYNTHETIC_P6_SECRET_MARKER=never_open\n');
      fs.writeFileSync(path.join(proj, 'index.js'), 'module.exports = 1;\n');

      let leaderCalls = 0;
      const wr = createWorkerRegistry();
      const fakeWR = {
        ...wr,
        getExecutor(id) {
          if (id !== 'openai') return null;
          return {
            start() {
              leaderCalls++;
              const payload = {
                goal: 'ok',
                statusSummary: 'clean',
                acceptance: [{ id: 'A1', text: 'ok' }],
                testCommand: 'node index.js',
                roundPlan: { title: 'r1', tasks: [{ id: 'T1', title: 't', providerId: 'openai', capability: 'projectWrite', acceptanceIds: ['A1'], instruction: 'do', dependsOn: [] }] },
              };
              const ev = { type: 'exit', ok: true, code: 0, text: JSON.stringify(payload), usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, changedHints: [] };
              return { events: [ev], result: Promise.resolve(ev), stop: async () => {} };
            },
          };
        },
      };

      const events = [];
      const gc = createGroupChat({ getProvider: () => null, getProviderStatus: async () => [], availabilityOf: async () => ({ available: false }) });
      const pm = createProjectManager({
        groupChat: gc,
        getProvider: () => null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' }),
        getProjectProviderStatus: async () => [{ id: 'openai', availability: 'ready' }],
        backupBaseDir: path.join(tmp, 'bk'),
        lockDir: path.join(tmp, 'lk'),
        workerRegistry: fakeWR,
        onEvent: (ev) => events.push(ev),
      });

      const origRead = fs.readFileSync;
      let fakeEnvReads = 0;
      fs.readFileSync = function (p, ...rest) {
        if (typeof p === 'string' && path.resolve(p) === path.resolve(fakeEnvPath)) {
          fakeEnvReads++;
        }
        return origRead.call(fs, p, ...rest);
      };
      let bf;
      try {
        bf = pm.bindFolder(proj);
      } finally {
        fs.readFileSync = origRead;
      }

      assert.strictEqual(bf.ok, true, 'P6：含 .env 目录仍允许绑定但必须即时提示');
      assert.strictEqual(fakeEnvReads, 0, '绑定检测绝不能读取 .env 内容');
      assert.ok(typeof bf.warning === 'string' && bf.warning.includes('.env') && bf.warning.includes('无法理解项目或派发'));
      assert.strictEqual(bf.folder.sensitiveWarning, bf.warning);
      assert.ok(bf.folder.sensitiveFiles.some((h) => h.relPath === '.env' && h.category === 'env_file'));
      assert.strictEqual(JSON.stringify(bf).includes('SYNTHETIC_P6_SECRET_MARKER'), false, '绝不返回敏感内容');
      const folderEv = events.find((e) => e.type === 'project-folder');
      assert.ok(folderEv && folderEv.folder.sensitiveWarning === bf.warning, 'project-folder 事件应携带即时提示');

      // 理解仍被硬门禁拦截（零 AI 调用）
      const blocked = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      assert.strictEqual(blocked.error, 'SENSITIVE_PROJECT_FILES');
      assert.strictEqual(leaderCalls, 0);

      // 移出 .env 后理解成功，且 selectedFolder.sensitiveWarning 自动清除
      fs.unlinkSync(fakeEnvPath);
      const okDraft = await pm.proposeProject({ folderId: bf.folder.folderId, text: 'x', maxRounds: 1 });
      assert.strictEqual(okDraft.ok, true, JSON.stringify(okDraft));
      assert.strictEqual(pm.getState().selectedFolder.sensitiveWarning, null, '移出敏感文件后提示应清除');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

module.exports = { runProjectTestsSuite };

if (require.main === module) {
  const { test } = require('node:test');
  runProjectTestsSuite(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
