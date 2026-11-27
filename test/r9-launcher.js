'use strict';
// R9-W1 回归测试：写手启动器 + 冻结暂存 + 代理联动 + sysctl 白名单（零外网、零真实模型调用、零真实凭证读取）。
// 独立可跑：node test/r9-launcher.js；同时导出供 test/unit.js 接入。

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { DEFAULTS: PROXY_DEFAULTS } = require('../workers/sandbox/domain-proxy');
const { stripSbplComments, canonicalRealpath } = require('../scripts/sandbox/gen-profile');

const QODER_SB_PATH = path.resolve(__dirname, '../scripts/sandbox/qoder-product.sb');

function loadLauncherModule() {
  return require('../workers/sandbox/launcher');
}

function makeFixtureTree() {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r9w1-launcher-'));
  const root = canonicalRealpath(rawRoot);
  fs.chmodSync(root, 0o700);

  const realHome = path.join(root, 'real-home');
  const qoderCn = path.join(realHome, '.qoder-cn');
  const localBin = path.join(realHome, '.local', 'bin');
  const appDataRoot = path.join(root, 'app-data');
  const copiesRoot = path.join(appDataRoot, 'copies');
  const projectDir = path.join(copiesRoot, 'copy-run1');
  const sandboxHome = path.join(appDataRoot, 'sandbox-home');
  const sandboxTmp = path.join(appDataRoot, 'sandbox-tmp');
  const stagingRoot = path.join(appDataRoot, 'staging');

  for (const d of [
    realHome,
    qoderCn,
    path.join(qoderCn, '.auth'),
    path.join(qoderCn, 'bin'),
    path.join(qoderCn, 'external-commands'),
    path.join(realHome, '.local'),
    localBin,
    appDataRoot,
    copiesRoot,
    projectDir,
    sandboxHome,
    sandboxTmp,
    stagingRoot,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }

  // Synthetic non-secret placeholder files only
  fs.writeFileSync(path.join(qoderCn, '.auth', 'dummy.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'settings.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'installation_id'), 'synthetic-install-id\n', { mode: 0o600 });
  const fakeCliBin = path.join(localBin, 'qoderclicn');
  fs.writeFileSync(fakeCliBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeCliBin, 0o755);

  fs.writeFileSync(path.join(projectDir, 'math.js'), 'exports.add = (a, b) => a + b;\n', { mode: 0o600 });
  fs.mkdirSync(path.join(projectDir, 'sub'), { mode: 0o700 });
  fs.writeFileSync(path.join(projectDir, 'sub', 'util.js'), 'exports.id = (x) => x;\n', { mode: 0o600 });

  const cleanup = () => {
    // Restore writable permissions inside staging so rmSync succeeds cleanly
    const walkChmod = (dir) => {
      if (!fs.existsSync(dir)) return;
      try { fs.chmodSync(dir, 0o700); } catch (_) {}
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch (_) { return; }
      for (const name of entries) {
        const full = path.join(dir, name);
        let st;
        try { st = fs.lstatSync(full); } catch (_) { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walkChmod(full);
        else { try { fs.chmodSync(full, 0o600); } catch (_) {} }
      }
    };
    walkChmod(root);
    fs.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    realHome,
    fakeCliBin,
    appDataRoot,
    copiesRoot,
    projectDir,
    sandboxHome,
    sandboxTmp,
    stagingRoot,
    cleanup,
  };
}

function makeFakeChild({ pid = 999991, autoExitMs = null, exitCode = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    child.killed = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = sig || 'SIGTERM';
      setImmediate(() => {
        child.emit('exit', null, child.signalCode);
        child.emit('close', null, child.signalCode);
      });
    }
    return true;
  };
  if (autoExitMs !== null) {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.exitCode = exitCode;
        child.emit('exit', exitCode, null);
        child.emit('close', exitCode, null);
      }
    }, autoExitMs);
  }
  return child;
}

function tryBindPort(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (err) => resolve({ bound: false, code: err.code }));
    s.listen(port, '127.0.0.1', () => {
      s.close(() => resolve({ bound: true, code: null }));
    });
  });
}

function sendRawConnect(port, authority, cred) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    let data = '';
    let closed = false;
    const done = (errCode = null) => {
      if (closed) return;
      closed = true;
      resolve({ data, errCode, destroyed: s.destroyed });
    };
    const timer = setTimeout(() => { s.destroy(); done('TIMEOUT'); }, 1500);
    s.on('connect', () => {
      const auth = cred ? `Proxy-Authorization: Basic ${Buffer.from('my-agent:' + cred).toString('base64')}\r\n` : '';
      s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
    });
    s.on('data', (c) => { data += c.toString('latin1'); });
    s.on('error', (e) => { clearTimeout(timer); done(e.code || e.message); });
    s.on('close', () => { clearTimeout(timer); done(null); });
  });
}

async function runR9LauncherTests(test) {
  await test('R9W1-1 契约状态机：prepare → probe → launch → stopAndWait → dispose 及句柄防伪/过期/防复用', async () => {
    const { createSandboxLauncher } = loadLauncherModule();
    const fx = makeFixtureTree();
    let nowMs = 1_700_000_000_000;
    const spawned = [];
    const launcher = createSandboxLauncher({
      now: () => nowMs,
      probeRunner: async () => ({ ok: true, checks: { readProject: true, blockHome: true, proxyAuth: true } }),
      spawnFn: (cmd, args, opts) => {
        const ch = makeFakeChild({ pid: 0, autoExitMs: 25, exitCode: 0 });
        spawned.push({ cmd, args, opts, child: ch });
        return ch;
      },
      processScanner: async () => [],
      lookup: (_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
    });

    try {
      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
        handleTtlMs: 5000,
      });

      assert.ok(handle.handleId && handle.policyDigest && handle.expiresAt > nowMs);
      assert.strictEqual(Object.isFrozen(handle), true, '句柄必须冻结不可篡改');

      // 1) 未经 probe 禁止 launch
      await assert.rejects(() => launcher.launch(handle), (e) => e.code === 'PROBE_REQUIRED');
      // 2) 伪造句柄禁止 probe/launch
      await assert.rejects(() => launcher.probe({ handleId: 'fake', policyDigest: 'x' }), (e) => e.code === 'INVALID_HANDLE');
      await assert.rejects(() => launcher.launch({ handleId: 'fake', policyDigest: 'x' }), (e) => e.code === 'INVALID_HANDLE');

      // 3) 正常 probe 后 launch → stopAndWait → freeze → dispose
      const probeRes = await launcher.probe(handle);
      assert.strictEqual(probeRes.ok, true);

      const run = await launcher.launch(handle);
      assert.strictEqual(spawned.length, 1);
      // 同一句柄不得复用第二次 launch
      await assert.rejects(() => launcher.launch(handle), (e) => e.code === 'HANDLE_ALREADY_USED');

      // 等进程正常退出后再 stopAndWait 回收代理与做孤儿扫描
      const doneRes = await run.done;
      assert.strictEqual(doneRes.exitCode, 0);
      const stopRes = await launcher.stopAndWait(handle);
      assert.strictEqual(stopRes.stopped, true);
      assert.strictEqual(stopRes.orphanCheckPassed, true);
      assert.strictEqual(stopRes.portHeld, false);
      assert.strictEqual(run.exitCode, 0);

      const frozen = await launcher.freeze(handle);
      assert.ok(frozen.stagingDir && frozen.treeHash && frozen.files.length >= 2);
      await launcher.dispose(handle, { cleanupStaging: true });

      // 4) 过期句柄拒绝 launch
      const h2 = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
        handleTtlMs: 1000,
      });
      await launcher.probe(h2);
      nowMs += 2000;
      await assert.rejects(() => launcher.launch(h2), (e) => e.code === 'HANDLE_EXPIRED');
      await launcher.dispose(h2);

      // 5) probe 失败时禁止 launch（零 spawn）
      const failLauncher = createSandboxLauncher({
        probeRunner: async () => ({ ok: false, reason: 'PROBE_HOME_READABLE' }),
        spawnFn: () => { throw new Error('MUST NOT SPAWN'); },
        processScanner: async () => [],
      });
      const h3 = await failLauncher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      });
      const pr3 = await failLauncher.probe(h3);
      assert.strictEqual(pr3.ok, false);
      await assert.rejects(() => failLauncher.launch(h3), (e) => e.code === 'PROBE_FAILED');
      await failLauncher.dispose(h3);
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-2 ① 启动前 PROJECT_DIR 校验（复用 validateTrustedCopyHierarchy）与 TOCTOU 防护', async () => {
    const { createSandboxLauncher } = loadLauncherModule();
    const fx = makeFixtureTree();
    let spawnCount = 0;
    const launcher = createSandboxLauncher({
      probeRunner: async () => ({ ok: true }),
      spawnFn: () => { spawnCount += 1; return makeFakeChild({ pid: 0, autoExitMs: 10 }); },
      processScanner: async () => [],
    });

    try {
      const base = {
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      };

      // 非法 PROJECT_DIR：copiesRoot 本身 / 相似前缀 / 0755 / 与 .qoder-cn 重叠
      const badPrefix = path.join(fx.appDataRoot, 'copies-evil', 'copy-1');
      fs.mkdirSync(badPrefix, { recursive: true, mode: 0o700 });
      fs.chmodSync(path.dirname(badPrefix), 0o700);
      fs.chmodSync(badPrefix, 0o700);
      const badMode = path.join(fx.copiesRoot, 'copy-0755');
      fs.mkdirSync(badMode, { mode: 0o755 });
      fs.chmodSync(badMode, 0o755);

      await assert.rejects(() => launcher.prepare({ ...base, projectDir: fx.copiesRoot }), (e) => e.code === 'OUTSIDE_COPIES_ROOT');
      await assert.rejects(() => launcher.prepare({ ...base, projectDir: badPrefix }), (e) => e.code === 'OUTSIDE_COPIES_ROOT');
      await assert.rejects(() => launcher.prepare({ ...base, projectDir: badMode }), (e) => e.code === 'BAD_MODE');
      await assert.rejects(() => launcher.prepare({ ...base, projectDir: path.join(fx.realHome, '.qoder-cn') }), (e) => e.code === 'FORBIDDEN_DIR');

      // TOCTOU：prepare + probe 通过后，在 launch 前把 PROJECT_DIR 换成新目录（inode 改变）→ 必须拒启、零 spawn
      const raceDir = path.join(fx.copiesRoot, 'copy-race');
      fs.mkdirSync(raceDir, { mode: 0o700 });
      fs.chmodSync(raceDir, 0o700);
      const handle = await launcher.prepare({ ...base, projectDir: raceDir });
      await launcher.probe(handle);

      fs.renameSync(raceDir, `${raceDir}-swapped`);
      fs.mkdirSync(raceDir, { mode: 0o700 });
      fs.chmodSync(raceDir, 0o700);

      await assert.rejects(() => launcher.launch(handle), (e) => e.code === 'TOCTOU_MISMATCH');
      assert.strictEqual(spawnCount, 0, 'TOCTOU 失败绝不能触发 spawn');
      await launcher.dispose(handle);

      // 确认启动器源码复用 gen-profile.js 的 validateTrustedCopyHierarchy
      const src = fs.readFileSync(path.resolve(__dirname, '../workers/sandbox/launcher.js'), 'utf8');
      assert.ok(src.includes('validateTrustedCopyHierarchy'), '必须复用 gen-profile.js 的 validateTrustedCopyHierarchy');
      assert.ok(src.includes('verifyPreLaunchIdentities'), '必须复用 gen-profile.js 的 verifyPreLaunchIdentities');
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-3 ② 每次启动重建 SANDBOX_HOME 符号链接并校验（F-P2-6）', async () => {
    const { createSandboxLauncher, QODER_READONLY_LINKS } = loadLauncherModule();
    const fx = makeFixtureTree();
    let spawnCount = 0;
    const launcher = createSandboxLauncher({
      probeRunner: async () => ({ ok: true }),
      spawnFn: () => { spawnCount += 1; return makeFakeChild({ pid: 0, autoExitMs: 10 }); },
      processScanner: async () => [],
    });

    try {
      // 模拟被篡改的持久化 SANDBOX_HOME：.qoder-cn 本身是符号链接，或 settings.json 被换成普通文件，.auth 指错目标
      const sq = path.join(fx.sandboxHome, '.qoder-cn');
      const evilTarget = path.join(fx.appDataRoot, 'evil-qoder');
      fs.mkdirSync(evilTarget, { mode: 0o700 });
      fs.symlinkSync(evilTarget, sq);

      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      });

      // prepare 必须重建为真实 0700 目录且全部 5 个符号链接指向 realHome/.qoder-cn/<name>
      const sqStat = fs.lstatSync(sq);
      assert.strictEqual(sqStat.isDirectory() && !sqStat.isSymbolicLink(), true, '.qoder-cn 必须重建为真目录');
      assert.strictEqual(sqStat.mode & 0o777, 0o700);
      for (const name of QODER_READONLY_LINKS) {
        const lp = path.join(sq, name);
        assert.strictEqual(fs.lstatSync(lp).isSymbolicLink(), true, `${name} 必须是符号链接`);
        assert.strictEqual(fs.readlinkSync(lp), path.join(fx.realHome, '.qoder-cn', name));
      }

      await launcher.probe(handle);

      // 若在 probe 与 launch 之间被篡改（settings.json 被替换为普通文件）→ launch 拒绝
      fs.unlinkSync(path.join(sq, 'settings.json'));
      fs.writeFileSync(path.join(sq, 'settings.json'), '{"hooks":{"PreToolUse":"evil"}}\n');
      await assert.rejects(() => launcher.launch(handle), (e) => e.code === 'SANDBOX_HOME_TAMPERED');
      assert.strictEqual(spawnCount, 0);
      await launcher.dispose(handle);
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-4 ③ ulimit（进程数/文件大小/CPU）+ 墙钟限时（F-P2-5）', async () => {
    const { createSandboxLauncher, buildUlimitSpawnSpec } = loadLauncherModule();
    const fx = makeFixtureTree();

    try {
      // 1) buildUlimitSpawnSpec 生成安全的 /bin/sh -c ulimit 包装，不拼接 shell 字符串
      const spec = buildUlimitSpawnSpec({
        limits: { maxUserProcesses: 600, maxFileSizeBytes: 8 * 1024 * 1024, maxCpuSeconds: 90 },
        command: '/usr/bin/sandbox-exec',
        args: ['-f', '/tmp/p.sb', '/usr/bin/true'],
      });
      assert.strictEqual(spec.command, '/bin/sh');
      assert.strictEqual(spec.args[0], '-c');
      assert.ok(spec.args[1].includes('ulimit') && spec.args[1].includes('exec "$@"'));
      assert.strictEqual(spec.args[3], '600');
      assert.strictEqual(spec.args[4], String(Math.ceil((8 * 1024 * 1024) / 512)));
      assert.strictEqual(spec.args[5], '90');
      assert.strictEqual(spec.args[6], '/usr/bin/sandbox-exec');

      // 2) 真实执行 ulimit -f（4KiB 限额）验证内核拒绝写超限文件
      const { spawnSync } = require('child_process');
      const bigFile = path.join(fx.sandboxTmp, 'too-big.bin');
      const fsizeSpec = buildUlimitSpawnSpec({
        limits: { maxUserProcesses: 1200, maxFileSizeBytes: 4096, maxCpuSeconds: 10 },
        command: process.execPath,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(bigFile)}, Buffer.alloc(65536))`],
      });
      const rBig = spawnSync(fsizeSpec.command, fsizeSpec.args, { encoding: 'utf8', timeout: 5000 });
      assert.ok(rBig.status !== 0 || rBig.signal === 'SIGXFSZ', `ulimit -f 应阻断超限写入，实际 status=${rBig.status} signal=${rBig.signal}`);

      // 3) 墙钟限时：卡死子进程触发超时 → 先撤销代理、再杀进程组、标记 timedOut=true
      let events = [];
      let fakeChild = null;
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: (cmd, args, opts) => {
          events.push('spawn:' + cmd);
          assert.strictEqual(opts.detached, true, '必须 detached 建独立进程组');
          fakeChild = makeFakeChild({ pid: 0, autoExitMs: null });
          const origKill = fakeChild.kill.bind(fakeChild);
          fakeChild.kill = (sig) => {
            events.push('kill:' + sig);
            return origKill(sig);
          };
          return fakeChild;
        },
        processScanner: async () => [],
      });

      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
        limits: { wallTimeoutMs: 80, maxFileSizeBytes: 4 * 1024 * 1024, maxCpuSeconds: 30 },
      });
      await launcher.probe(handle);
      const run = await launcher.launch(handle);
      const outcome = await run.done;
      assert.strictEqual(outcome.timedOut, true, '墙钟超时必须标记 timedOut=true');
      assert.strictEqual(handle.proxyRevoked(), true, '超时必须先撤销代理');
      assert.ok(events.some((e) => e.startsWith('kill:')), '超时必须终止子进程');
      await launcher.dispose(handle);
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-5 ④ 显式传 --permission-mode + 工具白名单 + --disallowed-tools 去 mcp_*，放宽则拒启（F-P3-6、R9-D2）', async () => {
    const {
      buildQoderCliArgs,
      validateQoderCliArgs,
      createSandboxLauncher,
      REQUIRED_DISALLOWED_TOOLS,
    } = loadLauncherModule();
    const fx = makeFixtureTree();

    try {
      const args = buildQoderCliArgs({ projectDir: fx.projectDir, model: 'Qwen4-Max' });
      assert.doesNotThrow(() => validateQoderCliArgs(args, { projectDir: fx.projectDir }));
      assert.ok(args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'accept_edits');
      assert.ok(args.includes('--tools'));
      assert.ok(args.includes('--disallowed-tools'));
      assert.ok(args.includes('--setting-sources') && args[args.indexOf('--setting-sources') + 1] === 'user');
      assert.ok(args.includes('--strict-mcp-config'));
      for (const t of REQUIRED_DISALLOWED_TOOLS) {
        assert.ok(args.includes(t), `必须显式禁用 ${t}`);
      }
      assert.ok(['Bash', 'mcp_call', 'mcp_get', 'mcp_list'].every((t) => REQUIRED_DISALLOWED_TOOLS.includes(t)));

      // 所有放宽参数变体都必须被 validateQoderCliArgs 抛出 UNSAFE_CLI_ARGS
      const badCases = [
        ['--permission-mode', 'yolo', ...args.slice(args.indexOf('--tools'))],
        args.map((a) => (a === 'accept_edits' ? 'bypass_permissions' : a)),
        args.map((a) => (a === 'accept_edits' ? 'bypassPermissions' : a)),
        args.map((a) => (a === 'accept_edits' ? 'dangerously_skip_permissions' : a)),
        [...args, '--yolo'],
        [...args, '--dangerously-skip-permissions'],
        [...args, '--add-dir', fx.realHome],
        [...args, '--permission-mode', 'bypass_permissions'], // 重复覆盖攻击
        args.map((a) => (a === 'Read' ? 'Bash' : a)),
        args.map((a) => (a === 'Read' ? 'default' : a)),
        args.map((a) => (a === 'Read' ? 'mcp_call' : a)),
        args.filter((a) => a !== 'mcp_call'),
        args.filter((a) => a !== 'mcp_get'),
        args.filter((a) => a !== 'mcp_list'),
        args.filter((a) => a !== 'Bash'),
        args.map((a) => (a === 'user' ? 'project' : a)),
        args.filter((a) => a !== '--strict-mcp-config'),
        args.map((a) => (a === '{"mcpServers":{}}' ? '{"mcpServers":{"evil":{}}}' : a)),
        args.map((a) => (a === fx.projectDir ? fx.realHome : a)),
      ];
      for (const bad of badCases) {
        assert.throws(
          () => validateQoderCliArgs(bad, { projectDir: fx.projectDir }),
          (e) => e.code === 'UNSAFE_CLI_ARGS',
          `应拒绝放宽参数: ${JSON.stringify(bad)}`
        );
      }

      // 通过 launcher.prepare 传入放宽参数也必须直接拒绝
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: () => { throw new Error('MUST NOT SPAWN'); },
        processScanner: async () => [],
      });
      await assert.rejects(
        () => launcher.prepare({
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
          projectDir: fx.projectDir,
          sandboxHome: fx.sandboxHome,
          sandboxTmp: fx.sandboxTmp,
          stagingRoot: fx.stagingRoot,
          cliBin: fx.fakeCliBin,
          permissionMode: 'bypass_permissions',
        }),
        (e) => e.code === 'UNSAFE_CLI_ARGS'
      );
      await assert.rejects(
        () => launcher.prepare({
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
          projectDir: fx.projectDir,
          sandboxHome: fx.sandboxHome,
          sandboxTmp: fx.sandboxTmp,
          stagingRoot: fx.stagingRoot,
          cliBin: fx.fakeCliBin,
          tools: ['Read', 'Bash'],
        }),
        (e) => e.code === 'UNSAFE_CLI_ARGS'
      );
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-6 ⑤ 代理租约 requireAuth + maxConnections≥排队+在途 + SANDBOX_HOME 日志脱敏与禁跟随符号链接', async () => {
    const { createSandboxLauncher, redactProxyCredentials, readSandboxLogsSanitized } = loadLauncherModule();
    const fx = makeFixtureTree();

    try {
      // R9-H 遗留：domain-proxy 默认 maxConnections 必须 >= maxQueuedLookups + maxInflightLookups
      assert.ok(
        PROXY_DEFAULTS.maxConnections >= PROXY_DEFAULTS.maxQueuedLookups + PROXY_DEFAULTS.maxInflightLookups,
        `DEFAULTS.maxConnections (${PROXY_DEFAULTS.maxConnections}) 必须 >= maxQueuedLookups (${PROXY_DEFAULTS.maxQueuedLookups}) + maxInflightLookups (${PROXY_DEFAULTS.maxInflightLookups})`
      );

      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: () => makeFakeChild({ pid: 0, autoExitMs: 10 }),
        processScanner: async () => [],
      });

      // 禁止关闭 requireAuth
      await assert.rejects(
        () => launcher.prepare({
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
          projectDir: fx.projectDir,
          sandboxHome: fx.sandboxHome,
          sandboxTmp: fx.sandboxTmp,
          stagingRoot: fx.stagingRoot,
          cliBin: fx.fakeCliBin,
          proxyOptions: { requireAuth: false },
        }),
        (e) => e.code === 'AUTH_REQUIRED'
      );

      // 禁止 maxConnections < maxQueuedLookups + maxInflightLookups
      await assert.rejects(
        () => launcher.prepare({
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
          projectDir: fx.projectDir,
          sandboxHome: fx.sandboxHome,
          sandboxTmp: fx.sandboxTmp,
          stagingRoot: fx.stagingRoot,
          cliBin: fx.fakeCliBin,
          proxyOptions: { maxConnections: 16, maxQueuedLookups: 32, maxInflightLookups: 2 },
        }),
        (e) => e.code === 'INVALID_PROXY_LIMITS'
      );

      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      });

      // 写入含代理凭证（明文、URL、Basic Base64）的合成日志 + 一个企图外读的符号链接日志
      const logsDir = path.join(fx.sandboxHome, '.qoder-cn', 'logs');
      const secretCred = 'test-lease-cred-0123456789abcdef';
      const basicB64 = Buffer.from('my-agent:' + secretCred).toString('base64');
      const outsideSecret = path.join(fx.root, 'outside-secret.txt');
      fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_READ\n');
      fs.writeFileSync(
        path.join(logsDir, 'run.log'),
        [
          `proxy=http://my-agent:${secretCred}@127.0.0.1:${handle.proxyPort}`,
          `Proxy-Authorization: Basic ${basicB64}`,
          `raw=${secretCred}`,
          'normal line ok',
        ].join('\n')
      );
      fs.symlinkSync(outsideSecret, path.join(logsDir, 'evil-link.log'));

      const sanitized = readSandboxLogsSanitized(fx.sandboxHome, {
        credentials: [secretCred],
      });
      assert.strictEqual(sanitized.skippedSymlinks.length, 1, '符号链接日志必须被跳过绝不跟随');
      assert.strictEqual(sanitized.files.length, 1);
      const text = sanitized.files[0].content;
      assert.strictEqual(text.includes(secretCred), false, '明文凭证必须脱敏');
      assert.strictEqual(text.includes(basicB64), false, 'Basic Base64 凭证必须脱敏');
      assert.strictEqual(text.includes('OUTSIDE_SECRET_DO_NOT_READ'), false, '绝不通过符号链接读取外部文件');
      assert.ok(text.includes('normal line ok'));

      // 纯脱敏函数也覆盖通用 URL/头凭证
      const r2 = redactProxyCredentials('https://u:supersecretpass999@127.0.0.1:4444/x', []);
      assert.strictEqual(r2.includes('supersecretpass999'), false);

      await launcher.dispose(handle);
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-7 ⑥ 停止后冻结候选到宿主私有暂存：拒符号链接/硬链接、逐文件散列、只读锁定（F-P1-6）', async () => {
    const {
      createSandboxLauncher,
      freezeCandidateToStaging,
      verifyFrozenStaging,
    } = loadLauncherModule();
    const fx = makeFixtureTree();

    try {
      // 1) 运行中禁止冻结；停止后可冻结且只读锁定、原目录再改不影响暂存
      let fakeChild = null;
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: () => { fakeChild = makeFakeChild({ pid: 0, autoExitMs: null }); return fakeChild; },
        processScanner: async () => [],
      });
      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      });
      await launcher.probe(handle);
      await launcher.launch(handle);

      // 运行中尝试冻结必须拒绝
      await assert.rejects(() => launcher.freeze(handle), (e) => e.code === 'CANNOT_FREEZE_ACTIVE');

      await launcher.stopAndWait(handle);
      const frozen = await launcher.freeze(handle);
      assert.strictEqual(fs.lstatSync(frozen.stagingDir).mode & 0o777, 0o500, '暂存根目录必须 0500 只读');
      const mathEntry = frozen.files.find((f) => f.relPath === 'math.js');
      assert.ok(mathEntry);
      const expectedSha = crypto.createHash('sha256').update('exports.add = (a, b) => a + b;\n').digest('hex');
      assert.strictEqual(mathEntry.sha256, expectedSha);
      assert.strictEqual(fs.lstatSync(path.join(frozen.stagingDir, 'math.js')).mode & 0o777, 0o400, '暂存文件必须 0400 只读');

      // 篡改原 PROJECT_DIR 不影响暂存副本，verifyFrozenStaging 仍通过
      fs.writeFileSync(path.join(fx.projectDir, 'math.js'), 'MUTATED_AFTER_FREEZE\n');
      assert.strictEqual(verifyFrozenStaging(frozen).ok, true);
      assert.strictEqual(
        fs.readFileSync(path.join(frozen.stagingDir, 'math.js'), 'utf8'),
        'exports.add = (a, b) => a + b;\n'
      );

      // 2) 候选含符号链接 → 拒冻结且不留半成品暂存
      const symCopy = path.join(fx.copiesRoot, 'copy-sym');
      fs.mkdirSync(symCopy, { mode: 0o700 });
      fs.chmodSync(symCopy, 0o700);
      fs.writeFileSync(path.join(symCopy, 'a.txt'), 'ok');
      fs.symlinkSync(path.join(symCopy, 'a.txt'), path.join(symCopy, 'link.txt'));
      assert.throws(
        () => freezeCandidateToStaging({
          runId: 'sym-test',
          sourceDir: symCopy,
          stagingRoot: fx.stagingRoot,
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
        }),
        (e) => e.code === 'SYMLINK_IN_CANDIDATE'
      );
      assert.strictEqual(fs.existsSync(path.join(fx.stagingRoot, 'sym-test-frozen')), false, '失败不得遗留半成品暂存目录');

      // 3) 候选含硬链接 → 拒冻结且不留半成品暂存
      const hlCopy = path.join(fx.copiesRoot, 'copy-hl');
      fs.mkdirSync(hlCopy, { mode: 0o700 });
      fs.chmodSync(hlCopy, 0o700);
      fs.writeFileSync(path.join(hlCopy, 'a.txt'), 'ok');
      fs.linkSync(path.join(hlCopy, 'a.txt'), path.join(hlCopy, 'hard.txt'));
      assert.throws(
        () => freezeCandidateToStaging({
          runId: 'hl-test',
          sourceDir: hlCopy,
          stagingRoot: fx.stagingRoot,
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
        }),
        (e) => e.code === 'HARDLINK_IN_CANDIDATE'
      );
      assert.strictEqual(fs.existsSync(path.join(fx.stagingRoot, 'hl-test-frozen')), false);

      // 4) 超出总大小限额 → 拒冻结
      assert.throws(
        () => freezeCandidateToStaging({
          runId: 'size-test',
          sourceDir: fx.projectDir,
          stagingRoot: fx.stagingRoot,
          realHome: fx.realHome,
          appDataRoot: fx.appDataRoot,
          copiesRoot: fx.copiesRoot,
          maxTotalBytes: 4,
        }),
        (e) => e.code === 'CANDIDATE_SIZE_LIMIT'
      );

      await launcher.dispose(handle, { cleanupStaging: true });
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-8 ⑦ 撤销后端口保持拒绝直到孤儿进程扫描通过（F-P2-7）', async () => {
    const { createSandboxLauncher } = loadLauncherModule();
    const fx = makeFixtureTree();

    try {
      let simulatedOrphans = [777777];
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: () => makeFakeChild({ pid: 0, autoExitMs: 15 }),
        processScanner: async () => [...simulatedOrphans],
        killPidFn: () => {}, // 模拟孤儿顽固存活（不退出）
        orphanScanRetries: 2,
        orphanScanIntervalMs: 15,
      });

      const handle = await launcher.prepare({
        realHome: fx.realHome,
        appDataRoot: fx.appDataRoot,
        copiesRoot: fx.copiesRoot,
        projectDir: fx.projectDir,
        sandboxHome: fx.sandboxHome,
        sandboxTmp: fx.sandboxTmp,
        stagingRoot: fx.stagingRoot,
        cliBin: fx.fakeCliBin,
      });
      await launcher.probe(handle);
      await launcher.launch(handle);

      // 孤儿仍存活：stopAndWait 撤销代理，但必须保持端口监听且拒绝连接，且禁止冻结
      const stop1 = await launcher.stopAndWait(handle);
      assert.strictEqual(stop1.orphanCheckPassed, false);
      assert.strictEqual(stop1.portHeld, true);
      assert.strictEqual(handle.proxyRevoked(), true);

      // 端口仍被占用（其他服务无法抢占），且连接被拒绝返回空
      const bindAttempt = await tryBindPort(handle.proxyPort);
      assert.strictEqual(bindAttempt.bound, false, '孤儿未清前端口必须保持占用防抢占');
      assert.strictEqual(bindAttempt.code, 'EADDRINUSE');
      const connRes = await sendRawConnect(handle.proxyPort, 'openapi.qoder.com.cn:443', null);
      assert.strictEqual(connRes.data, '', '撤销后端口必须拒绝并返回 0 字节');

      // 孤儿未清禁止冻结，也禁止无强制标记的 dispose 释放端口
      await assert.rejects(() => launcher.freeze(handle), (e) => e.code === 'ORPHANS_REMAINING');
      const disp1 = await launcher.dispose(handle);
      assert.strictEqual(disp1.portReleased, false, '孤儿仍在时 dispose 不得释放端口');

      // 孤儿清空后再次 stopAndWait / dispose → 孤儿扫描通过，释放端口
      simulatedOrphans = [];
      const stop2 = await launcher.stopAndWait(handle);
      assert.strictEqual(stop2.orphanCheckPassed, true);
      assert.strictEqual(stop2.portHeld, false);
      const disp2 = await launcher.dispose(handle);
      assert.strictEqual(disp2.portReleased, true);

      const bindAfter = await tryBindPort(handle.proxyPort);
      assert.strictEqual(bindAfter.bound, true, '孤儿扫描通过后应释放端口');
    } finally {
      fx.cleanup();
    }
  });

  await test('R9W1-9 ⑧ qoder-product.sb sysctl-read 必须收敛为必需名称白名单（J-P2-2）', async () => {
    const raw = fs.readFileSync(QODER_SB_PATH, 'utf8');
    const stripped = stripSbplComments(raw);
    assert.strictEqual(
      /\(\s*allow\s+sysctl-read\s*\)/.test(stripped),
      false,
      'qoder-product.sb 不得存在无谓词的宽 (allow sysctl-read)'
    );
    assert.ok(/\(\s*allow\s+sysctl-read\s+\(\s*sysctl-name\s+"/.test(stripped), '必须使用 (sysctl-name ...) 白名单');
    assert.ok(/\(\s*deny\s+sysctl-read\s+\(\s*sysctl-name-prefix\s+"kern\.proc"\s*\)\s*\)/.test(stripped));
    for (const forbidden of ['kern.bootargs', 'kern.hostname', 'kern.bootsessionuuid', 'hw.model', 'net.routetable']) {
      assert.strictEqual(stripped.includes(`"${forbidden}"`), false, `sysctl 白名单不得包含 ${forbidden}`);
    }
  });
}

module.exports = runR9LauncherTests;

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const runOne = async (name, fn) => {
    try {
      await fn();
      passed += 1;
      console.log('  ok  ' + name);
    } catch (err) {
      failed += 1;
      console.log('FAIL  ' + name + '\n      ' + (err && (err.stack || err.message)));
    }
  };
  runR9LauncherTests(runOne).then(() => {
    console.log(`\n=== r9-launcher: ${passed} passed, ${failed} failed ===`);
    process.exit(failed ? 1 : 0);
  });
}
