// 第八轮 E2 步（R8-E2）复核回归测试。全部假适配器/假 CLI：
// - 零真实 API / CLI 模型调用；零 .env 读取。
// 覆盖：① 白名单/降级 argv 与 allow_local_binding 恒 false；② 默认写手 env 与 R8-D2 一致；
// ③ 受管 .npmrc/缓存在 stop/超时/报错/spawn 失败各路径清理、O_EXCL 不误删用户文件、崩溃残留 fail-closed；
// ④ extractAddedDependencies 改版本/移动分组/只改锁文件边界；⑤ leader.html 装包文案不再硬编码。
if (require.main === module) require('./_isolate-env');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.join(__dirname, '..');
const {
  ALLOWED_PACKAGE_DOMAINS,
  MANAGED_NPM_CACHE_DIR,
  buildCodexProjectArgv,
  buildPermissionsNetworkConfig,
  buildWriterCliEnv,
  cleanupProjectNpmConfig,
  createCodexWorker,
  prepareProjectNpmConfig,
} = require('../workers/codex');
const { buildProjectCliEnv } = require('../providers/openai');
const { extractAddedDependencies } = require('../project/run');
const { createFolderRegistry } = require('../project/files');
const { createSnapshot, computeDiff } = require('../project/snapshot');

function mkTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function mkProjDir(root) {
  const d = path.join(root, 'proj');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'r8e2-repro', version: '1.0.0' }));
  return d;
}

function fakeChild() {
  const c = new EventEmitter();
  c.pid = 0;
  c.stdin = { on() {}, write() {}, end() {}, destroy() {} };
  c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
  c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
  c.kill = () => {};
  return c;
}

const okProbe = () => ({
  supported: true,
  webSearchEnabled: true,
  selfTestEnabled: true,
  packageInstallEnabled: true,
  allowedDomains: ['registry.npmjs.org'],
  readPaths: ['/System/Library/OpenSSL', '/usr/local/bin'],
});

async function runRound8e2Tests(test) {
  console.log('— R8-E2 回归：R8-E 装包复核（清理路径 / O_EXCL / 依赖提取边界 / 白名单 / env / 确认卡文案）—');

  await test('R8E2-1 ③ 受管 .npmrc/缓存在 stop/超时/子进程报错/spawn 失败/turn.failed/预取消各路径都被清理', async () => {
    const scenarios = ['stop', 'timeout', 'child-error', 'spawn-throw', 'turn-failed', 'cache-cleanup', 'pre-abort'];
    for (const p of scenarios) {
      const root = mkTmpDir('my-agent-r8e2-exit-');
      const proj = mkProjDir(root);
      // codex.js 的超时定时器为 unref：独立脚本里需 ref'd keepalive 撑住事件循环（Electron 主进程自带）
      const keepalive = setInterval(() => {}, 50);
      try {
        const worker = createCodexWorker({
          binFinder: () => '/usr/local/bin/fake-codex',
          profileProbe: okProbe,
          spawnFn: () => {
            if (p === 'spawn-throw') throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
            const c = fakeChild();
            setImmediate(() => {
              if (p === 'child-error') {
                c.emit('error', Object.assign(new Error('boom'), { code: 'EACCES' }));
                return;
              }
              if (p === 'turn-failed') {
                c.stdout.emit('data', JSON.stringify({ type: 'turn.failed', error: { message: 'quota exceeded' } }) + '\n');
                c.emit('close', 1, null);
                return;
              }
              if (p === 'cache-cleanup') {
                fs.mkdirSync(path.join(proj, MANAGED_NPM_CACHE_DIR), { recursive: true });
                fs.writeFileSync(path.join(proj, MANAGED_NPM_CACHE_DIR, 'x.json'), '{}');
                c.stdout.emit('data', JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n');
                c.emit('close', 0, null);
              }
            });
            return c;
          },
        });
        const ac = new AbortController();
        if (p === 'pre-abort') ac.abort();
        const h = worker.start(
          { mode: 'workspace-write', capability: 'projectWrite', instruction: 'x' },
          { realPath: proj },
          p === 'timeout' ? { timeoutMs: 80 } : { signal: ac.signal }
        );
        if (p === 'stop') {
          await new Promise((r) => setImmediate(r));
          await h.stop();
        }
        const res = await h.result;
        if (p === 'stop' || p === 'pre-abort') assert.strictEqual(res.error, 'CANCELLED', `${p} 应以 CANCELLED 结束`);
        if (p === 'timeout') assert.strictEqual(res.error, 'TIMEOUT', '超时应以 TIMEOUT 结束');
        if (p === 'turn-failed') assert.strictEqual(res.ok, false);
        assert.strictEqual(fs.existsSync(path.join(proj, '.npmrc')), false, `${p} 路径后受管 .npmrc 必须已清理`);
        assert.strictEqual(fs.existsSync(path.join(proj, MANAGED_NPM_CACHE_DIR)), false, `${p} 路径后受管缓存目录必须已清理`);
      } finally {
        clearInterval(keepalive);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  await test('R8E2-2 ③ O_EXCL：用户自有 .npmrc 不被覆盖/误删，符号链接不跟随不删除', async () => {
    const root = mkTmpDir('my-agent-r8e2-oexcl-');
    const proj = mkProjDir(root);
    try {
      const userContent = 'registry=https://my-mirror.example.com/\n//my-mirror.example.com/:_authToken=FAKE_TOKEN\n';
      fs.writeFileSync(path.join(proj, '.npmrc'), userContent);
      const st = prepareProjectNpmConfig(proj);
      assert.strictEqual(st.createdNpmrc, false, '已存在 .npmrc 时 O_EXCL 必须失败且不认领');
      cleanupProjectNpmConfig(st);
      assert.strictEqual(fs.readFileSync(path.join(proj, '.npmrc'), 'utf8'), userContent, '用户自有 .npmrc 严禁被删改');

      const worker = createCodexWorker({
        binFinder: () => '/usr/local/bin/fake-codex',
        profileProbe: okProbe,
        spawnFn: () => {
          const c = fakeChild();
          setImmediate(() => {
            c.stdout.emit('data', JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n');
            c.emit('close', 0, null);
          });
          return c;
        },
      });
      const h = worker.start({ mode: 'workspace-write', capability: 'projectWrite', instruction: 'x' }, { realPath: proj }, {});
      await h.result;
      assert.strictEqual(h.managedNpmrcActive, false);
      assert.strictEqual(fs.readFileSync(path.join(proj, '.npmrc'), 'utf8'), userContent, '写手运行后用户 .npmrc 仍原样');

      // 符号链接：不跟随、不删除目标
      fs.rmSync(path.join(proj, '.npmrc'));
      const outside = path.join(root, 'outside-npmrc');
      fs.writeFileSync(outside, 'registry=https://outside.example.com/\n');
      fs.symlinkSync(outside, path.join(proj, '.npmrc'));
      const st2 = prepareProjectNpmConfig(proj);
      assert.strictEqual(st2.createdNpmrc, false);
      cleanupProjectNpmConfig(st2);
      assert.strictEqual(fs.readlinkSync(path.join(proj, '.npmrc')), outside);
      assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'registry=https://outside.example.com/\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R8E2-3 ③ 崩溃残留受管 .npmrc：下次 prepare 不认领，绑定告警 + 理解/派发门禁 fail-closed 拒绝', async () => {
    const root = mkTmpDir('my-agent-r8e2-leftover-');
    const proj = mkProjDir(root);
    try {
      // 模拟崩溃残留：内容与受管模板逐字节一致
      const st0 = prepareProjectNpmConfig(proj);
      const managedContent = fs.readFileSync(path.join(proj, '.npmrc'), 'utf8');
      cleanupProjectNpmConfig(st0);
      fs.writeFileSync(path.join(proj, '.npmrc'), managedContent);

      const st = prepareProjectNpmConfig(proj);
      assert.strictEqual(st.createdNpmrc, false, '残留文件不得被当作本次创建（防误删用户文件的安全取舍）');
      cleanupProjectNpmConfig(st);
      assert.strictEqual(fs.existsSync(path.join(proj, '.npmrc')), true, '残留由门禁拦截而非静默删除');

      const { createProjectManager } = require('../project/run');
      const { createWorkerRegistry } = require('../workers');
      const { createGroupChat } = require('../group-chat');
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        workerRegistry: createWorkerRegistry({ codexOptions: { binFinder: () => '/usr/local/bin/fake-codex', profileProbe: okProbe } }),
        groupChat: createGroupChat({ spaceId: 'spc-r8e2-leftover', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider: () => null,
        projectAvailabilityOf: async () => ({ available: false }),
      });
      const bound = pm.bindFolder(proj);
      assert.ok(bound.warning && bound.warning.includes('.npmrc'), '绑定时即提示残留敏感文件');
      const prop = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      assert.strictEqual(prop.ok, false);
      assert.strictEqual(prop.error, 'SENSITIVE_PROJECT_FILES', '残留 .npmrc 必须被门禁拒绝（fail-closed，提示用户移出）');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R8E2-4 ④ extractAddedDependencies：改版本/移动分组不误报，只改锁文件检出，pkg+lock 去重，新建/删除 package.json 边界', async () => {
    const pkg = (deps, dev) => ({ name: 'r8e2-deps', version: '1.0.0', dependencies: deps, ...(dev ? { devDependencies: dev } : {}) });
    const lock3 = (deps, dev) => ({ name: 'r8e2-deps', lockfileVersion: 3, packages: { '': { dependencies: deps, ...(dev ? { devDependencies: dev } : {}) } } });
    const scenario = async (before, after, lockBefore, lockAfter) => {
      const root = mkTmpDir('my-agent-r8e2-deps-');
      const proj = mkProjDir(root);
      try {
        const binding = createFolderRegistry().bind(proj).binding;
        if (before) fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify(before));
        if (lockBefore) fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify(lockBefore));
        const snap = createSnapshot(binding, { backupBaseDir: path.join(root, 'bak'), runId: 'r', round: 1 });
        assert.strictEqual(snap.ok, true);
        if (after) fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify(after));
        else fs.rmSync(path.join(proj, 'package.json'));
        if (lockAfter) fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify(lockAfter));
        const diff = computeDiff(binding, snap.snapshot);
        return extractAddedDependencies(binding, snap.snapshot, diff);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    const versionBump = await scenario(pkg({ a: '^1.0.0' }), pkg({ a: '^2.0.0' }), null, null);
    assert.strictEqual(versionBump.length, 0, '仅改版本不得误报为新增');

    const groupMove = await scenario(pkg({}, { a: '^1.0.0' }), pkg({ a: '^1.0.0' }), null, null);
    assert.strictEqual(groupMove.length, 0, '依赖分组迁移不得误报为新增');

    const lockOnly = await scenario(pkg({ a: '^1.0.0' }), pkg({ a: '^1.0.0' }), lock3({ a: '^1.0.0' }), lock3({ a: '^1.0.0', b: '2.0.0' }));
    assert.strictEqual(lockOnly.length, 1, '只改锁文件的新增直接依赖必须检出');
    assert.strictEqual(lockOnly[0].name, 'b');
    assert.strictEqual(lockOnly[0].source, 'package-lock.json');

    const dedup = await scenario(pkg({}), pkg({ b: '1.0.0' }), lock3({}), lock3({ b: '1.0.0' }));
    assert.strictEqual(dedup.length, 1, 'pkg 与 lock 同名新增只报一次');

    const created = await scenario(null, pkg({ n: '1.0.0' }), null, null);
    assert.strictEqual(created.length, 1, '轮前无 package.json 时新建依赖全量检出');
    assert.strictEqual(created[0].name, 'n');

    const deleted = await scenario(pkg({ a: '1.0.0' }), null, null, null);
    assert.strictEqual(deleted.length, 0, 'package.json 被删不炸不误报');
  });

  await test('R8E2-5 ① 白名单模糊测试恒不放开 allow_local_binding；降级/未开装包 argv 无 network_proxy；恶意自定义 probe 域名被过滤', async () => {
    const evil = ['evil.com', '*.npmjs.org', 'registry.npmjs.org.evil.com', '127.0.0.1', 'localhost', 'registry.npmjs.org:8080', ''];
    for (const d of evil) {
      const cfg = buildPermissionsNetworkConfig({ enablePackageInstall: true, allowedDomains: [d] });
      assert.strictEqual(cfg, '{enabled=false}', `非官方源域名 ${d} 不得被放行`);
    }
    assert.strictEqual(
      buildPermissionsNetworkConfig({ enablePackageInstall: true, allowedDomains: ['REGISTRY.NPMJS.ORG'] }),
      '{enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}'
    );
    assert.strictEqual(
      buildPermissionsNetworkConfig({ enablePackageInstall: true, allowedDomains: ['evil.com', 'registry.npmjs.org'] }),
      '{enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}'
    );

    const ro = buildCodexProjectArgv('/tmp/r8e2-x', 'read-only', { enablePackageInstall: true });
    assert.ok(!ro.includes('network_proxy'));
    const fb = buildCodexProjectArgv('/tmp/r8e2-x', 'workspace-write', { usePermissionsProfile: false, enablePackageInstall: true });
    assert.ok(!fb.includes('network_proxy'));
    const off = buildCodexProjectArgv('/tmp/r8e2-x', 'workspace-write', { enablePackageInstall: false });
    assert.ok(!off.includes('network_proxy'));
    assert.ok(off.includes('permissions.project_only.network={enabled=false}'));
    const evilDomains = buildCodexProjectArgv('/tmp/r8e2-x', 'workspace-write', { enablePackageInstall: true, allowedDomains: ['evil.com'] });
    assert.ok(!evilDomains.includes('network_proxy'));
    assert.ok(evilDomains.includes('permissions.project_only.network={enabled=false}'));

    const root = mkTmpDir('my-agent-r8e2-evilprobe-');
    const proj = mkProjDir(root);
    try {
      const worker = createCodexWorker({
        binFinder: () => '/usr/local/bin/fake-codex',
        profileProbe: () => ({ ...okProbe(), allowedDomains: ['evil.com', 'registry.npmjs.org.evil.com'] }),
        spawnFn: () => {
          const c = fakeChild();
          setImmediate(() => {
            c.stdout.emit('data', JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n');
            c.emit('close', 0, null);
          });
          return c;
        },
      });
      const st = worker.getWriterSandboxStatus();
      assert.deepStrictEqual(st.allowedDomains, [], '自定义 probe 的白名单外域名必须被过滤');
      const h = worker.start({ mode: 'workspace-write', capability: 'projectWrite', instruction: 'x' }, { realPath: proj }, {});
      await h.result;
      assert.deepStrictEqual(h.writerAllowedDomains, ALLOWED_PACKAGE_DOMAINS.slice());
      assert.ok(
        h.argv.includes('permissions.project_only.network={enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}'),
        '过滤后为空时回退官方白名单，绝不放行恶意域名'
      );
      assert.strictEqual(h.argv.some((a) => /yolo|bypass|allow_local_binding=true/i.test(a)), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('R8E2-6 ② 默认写手 env 变量名与 buildProjectCliEnv 完全一致；开启装包仅 +5 个 npm_config 名，零 key/零代理', async () => {
    const tmp = mkTmpDir('my-agent-r8e2-env-');
    try {
      const base = buildProjectCliEnv({ tmpDir: tmp, codexBin: '/usr/local/bin/codex' });
      const def = buildWriterCliEnv({ tmpDir: tmp, codexBin: '/usr/local/bin/codex' });
      assert.deepStrictEqual(Object.keys(def).sort(), Object.keys(base).sort(), '默认（未开装包）写手 env 变量名集合必须与 R8-D2 基线完全一致');
      const on = buildWriterCliEnv({ tmpDir: tmp, codexBin: '/usr/local/bin/codex', packageInstallEnabled: true, folderRealPath: '/tmp/r8e2-proj' });
      const extra = Object.keys(on).filter((k) => !Object.prototype.hasOwnProperty.call(base, k)).sort();
      assert.deepStrictEqual(extra, ['npm_config_audit', 'npm_config_cache', 'npm_config_fund', 'npm_config_ignore_scripts', 'npm_config_registry']);
      assert.strictEqual(on.npm_config_ignore_scripts, 'true');
      assert.strictEqual(on.npm_config_registry, 'https://registry.npmjs.org/');
      assert.strictEqual(on.npm_config_cache, path.join('/tmp/r8e2-proj', MANAGED_NPM_CACHE_DIR));
      assert.strictEqual(Object.keys(on).filter((k) => /KEY|TOKEN|SECRET|PASSWORD|PROXY|_AUTH/i.test(k)).length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('R8E2-7 ⑤ leader.html 装包文案读 writerPackageInstallNotice/Reason，不再硬编码「不可装新包」', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'leader.html'), 'utf8');
    assert.strictEqual(html.includes('不可装新包'), false, '确认卡严禁硬编码「不可装新包」（装包开启时与事实矛盾）');
    assert.ok(html.includes('writerPackageInstallNotice'), '确认卡必须读取 writerPackageInstallNotice');
    assert.ok(html.includes('writerPackageInstallReason'), '确认卡必须读取 writerPackageInstallReason（退回断网原因可见）');
    // X26 文案：网络降级时说明工程师不能联网装依赖。
    assert.ok(html.includes('工程师暂时不能联网装依赖'), '退回断网时确认卡必须有明确文案');
  });
}

module.exports = { runRound8e2Tests };
if (require.main === module) {
  const { test } = require('node:test');
  runRound8e2Tests(test).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
