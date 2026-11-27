'use strict';
// R9-W4 回归测试：一期接线④（实验开关默认关 / W2 基线命令展开 / W3 TUN 契约与 0600 落盘 /
// 完整 7 步顺序 快照→启动器→写手→冻结→闸门测试→异厂复核→发布 / 凭证拦截 / 可执行配置审批 /
// 孤儿进程保端口 / R9-I2 代理约束与确认卡字段）。
// 零真实模型调用、零外网、零读真实凭证文件。
// 独立可跑：node test/r9-wiring.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const { canonicalRealpath } = require('../scripts/sandbox/gen-profile');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry, UNINTEGRATED_WORKERS } = require('../workers');
const { createProjectManager } = require('../project/run');
const { RESIDUAL_RISK_TEXT, diffTrees, evaluateCandidate } = require('../project/candidate-gate');
const { createTrustGate, REASONS } = require('../workers/sandbox/tun-detect');
const { createSandboxLauncher, freezeCandidateToStaging } = require('../workers/sandbox/launcher');
const { createSnapshot, computeDiff, undoRound, readSnapshotFileBytes } = require('../project/snapshot');
const { enumerateProjectFiles } = require('../project/files');

function loadQoderWriterModule() {
  return require('../workers/qoder-writer');
}

function mkCleanRoot(prefix = 'r9w4-wiring-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = canonicalRealpath(raw);
  fs.chmodSync(root, 0o700);
  return root;
}

function cleanupTree(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const restore = (cur) => {
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try { fs.chmodSync(cur, 0o700); } catch (_) {}
      let ents = [];
      try { ents = fs.readdirSync(cur); } catch (_) { return; }
      for (const n of ents) restore(path.join(cur, n));
    } else {
      try { fs.chmodSync(cur, 0o600); } catch (_) {}
    }
  };
  restore(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function makeFakeHomeAndCli(root) {
  const realHome = path.join(root, 'fake-home');
  const qoderCn = path.join(realHome, '.qoder-cn');
  const binDir = path.join(realHome, '.local', 'bin');
  for (const d of [
    realHome,
    qoderCn,
    path.join(qoderCn, '.auth'),
    path.join(qoderCn, 'bin'),
    path.join(qoderCn, 'external-commands'),
    path.join(realHome, '.local'),
    binDir,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  fs.writeFileSync(path.join(qoderCn, '.auth', 'dummy.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'settings.json'), '{"synthetic":true}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(qoderCn, 'installation_id'), 'synthetic-id\n', { mode: 0o600 });
  const fakeCliBin = path.join(binDir, 'qoderclicn');
  fs.writeFileSync(fakeCliBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeCliBin, 0o755);
  return { realHome, fakeCliBin };
}

function makeProjectDir(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function makeFakeChild({ onStart, exitCode = 0, stdoutData = '' } = {}) {
  const child = new EventEmitter();
  child.pid = 0;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (child.exitCode === null) {
      child.signalCode = 'SIGTERM';
      setImmediate(() => {
        child.emit('exit', null, 'SIGTERM');
        child.emit('close', null, 'SIGTERM');
      });
    }
    return true;
  };
  setImmediate(() => {
    if (typeof onStart === 'function') onStart(child);
    if (stdoutData) child.stdout.emit('data', stdoutData);
    if (child.exitCode === null && child.signalCode === null) {
      child.exitCode = exitCode;
      child.emit('exit', exitCode, null);
      child.emit('close', exitCode, null);
    }
  });
  return child;
}

function makeFakeNetwork({ fakeIp = true, dnsServer = '198.18.0.2', ip = '192.168.1.10', utunIp = '198.18.0.1' } = {}) {
  let state = { fakeIp, dnsServer, ip, utunIp };
  return {
    set(next) { state = { ...state, ...next }; },
    resolve4: async (host) => {
      if (state.fakeIp) return ['198.18.0.42'];
      if (host.endsWith('.invalid')) {
        const err = new Error('NXDOMAIN');
        err.code = 'ENOTFOUND';
        throw err;
      }
      return ['93.184.216.34'];
    },
    networkInterfaces: () => ({
      en0: [{ address: state.ip, netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      ...(state.utunIp ? { utun3: [{ address: state.utunIp, netmask: '255.255.255.255', family: 'IPv4', internal: false }] } : {}),
    }),
    dnsServers: () => [state.dnsServer],
    platform: () => 'darwin',
  };
}

function makeLeaderAndReviewerMock({ goal = '修复 add 函数', testCommand = 'npm test', reviewPass = true } = {}) {
  const reviewCalls = [];
  const getProvider = (id) => {
    if (id === 'deepseek') {
      return {
        projectChat: async (msgs) => {
          const sys = (msgs[0] && msgs[0].content) || '';
          if (sys.includes('独立代码复核专家')) {
            reviewCalls.push({ id, msgs });
            return {
              ok: true,
              actualModel: 'deepseek-v4-pro',
              actualVendor: 'deepseek',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  verdict: reviewPass ? 'pass' : 'fail',
                  unmetAcceptanceIds: reviewPass ? [] : ['A1'],
                  evidence: reviewPass ? [{ acceptanceId: 'A1', file: 'math.js', summary: '已修复且测试通过' }] : [],
                  summary: reviewPass ? '异厂复核通过' : '复核未通过',
                }),
              },
            };
          }
          // 负责人起草
          return {
            ok: true,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                goal,
                statusSummary: 'math.js 的 add 有 bug',
                acceptance: [{ id: 'A1', text: 'add(2, 3) === 5 且测试通过' }],
                testCommand,
                roundPlan: {
                  title: '第 1 轮修复',
                  tasks: [
                    {
                      id: 'T1',
                      title: '修复 math.js',
                      providerId: 'openai',
                      capability: 'projectWrite',
                      acceptanceIds: ['A1'],
                      instruction: '修复 math.js 中的 add(a, b) 返回 a + b',
                      dependsOn: [],
                    },
                  ],
                },
              }),
            },
          };
        },
      };
    }
    return null;
  };
  return { getProvider, reviewCalls };
}

async function runRound9WiringTests(test) {
  console.log('— R9-W4 回归：一期接线④（实验开关 / 基线展开 / TUN 0600 / 7 步管道 / 闸门拦截与审批）—');

  await test('R9W4-1 实验开关默认关闭：UNINTEGRATED_WORKERS 与 Codex 写手路径完全不受影响且零 TUN 探测', async () => {
    loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-default-off-');
    try {
      const wr = createWorkerRegistry();
      assert.strictEqual(UNINTEGRATED_WORKERS.has('qoder'), true, 'UNINTEGRATED_WORKERS 仍须保留 qoder');
      assert.strictEqual(wr.getExecutor('qoder'), null, '默认关闭时 getExecutor(qoder) 必须返回 null');
      assert.strictEqual(wr.isExperimentalQoderWriterEnabled(), false, '实验开关默认必须关闭');

      let tunEvaluateCount = 0;
      const net = makeFakeNetwork({ fakeIp: true });
      const countingGate = createTrustGate({
        resolve4: async (h) => { tunEvaluateCount += 1; return net.resolve4(h); },
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });

      const projDir = makeProjectDir(root, 'codex-proj', {
        'package.json': JSON.stringify({ name: 'codex-proj', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'const assert = require("assert"); assert.strictEqual(require("./math").add(2,3), 5);\n',
      });

      let codexCalled = 0;
      const customWr = createWorkerRegistry({
        codexOptions: {
          binFinder: () => '/usr/local/bin/fake-codex',
          profileProbe: () => ({ supported: false, reason: 'unit-test' }),
          spawnFn: (_bin, argv) => {
            if (Array.isArray(argv) && argv.includes('read-only')) {
              return makeFakeChild({
                stdoutData:
                  JSON.stringify({
                    type: 'item.completed',
                    item: {
                      type: 'agent_message',
                      text: JSON.stringify({
                        goal: '修复 add 函数',
                        statusSummary: 'math.js 的 add 有 bug',
                        acceptance: [{ id: 'A1', text: 'add(2, 3) === 5 且测试通过' }],
                        testCommand: 'node test.js',
                        roundPlan: {
                          title: '第 1 轮修复',
                          tasks: [
                            {
                              id: 'T1',
                              title: '修复 math.js',
                              providerId: 'openai',
                              capability: 'projectWrite',
                              acceptanceIds: ['A1'],
                              instruction: '修复 math.js 中的 add(a, b) 返回 a + b',
                              dependsOn: [],
                            },
                          ],
                        },
                      }),
                    },
                  }) + '\n' +
                  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\n',
              });
            }
            codexCalled += 1;
            fs.writeFileSync(path.join(projDir, 'math.js'), 'exports.add = (a, b) => a + b;\n');
            return makeFakeChild({
              stdoutData:
                JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fixed' } }) + '\n' +
                JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\n',
            });
          },
        },
        qoderWriterOptions: { tunTrustGate: countingGate, appDataRoot: path.join(root, 'app-data') },
      });

      const { getProvider } = makeLeaderAndReviewerMock({ testCommand: 'node test.js' });
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        workerRegistry: customWr,
        groupChat: createGroupChat({ spaceId: 'spc-r9w4-off', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        runProjectTests: async () => ({ ok: true, ran: true, passed: true, exitCode: 0, isolated: true, steps: [] }),
      });

      const bound = pm.bindFolder(projDir);
      assert.strictEqual(bound.ok, true);
      const prop = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      assert.strictEqual(prop.ok, true, JSON.stringify(prop));
      assert.strictEqual(prop.draft.experimentalQoderSandbox, false, '草稿默认关闭实验开关');
      assert.strictEqual(tunEvaluateCount, 0, '实验开关关闭时不得触发 TUN DNS 探测');

      const disp = await pm.dispatchProject({ planId: prop.draft.planId, revision: prop.draft.revision });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      await pm.whenIdle();
      assert.strictEqual(codexCalled >= 1, true, '默认关闭时必须继续走现有 Codex 写手路径');
      assert.strictEqual(tunEvaluateCount, 0, 'Codex 路径全程不得触发 TUN 探测');
      assert.strictEqual(pm.getState().lastRun.status, 'completed');
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W4-2 W2 遗留：基线 scripts.test=npm test / npm run 仅从已验收基线 package.json 展开，绝不读候选', async () => {
    const { expandBaselineTestCommand, evaluateFrozenCandidateWithBaseline } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-w2-expand-');
    try {
      // 1) 多级展开：npm test -> npm run test:unit -> node test/unit.js
      const baseChain = makeProjectDir(root, 'base-chain', {
        'package.json': JSON.stringify({
          name: 'chain-proj',
          scripts: {
            test: 'npm run test:unit',
            'test:unit': 'node test/unit.js',
          },
        }),
        'test/unit.js': 'console.log("UNIT_OK");\n',
      });
      const exp1 = expandBaselineTestCommand({ baselineDir: baseChain, requestedCommand: 'npm test' });
      assert.strictEqual(exp1.ok, true, JSON.stringify(exp1));
      assert.strictEqual(exp1.raw, 'node test/unit.js');
      assert.strictEqual(exp1.source, 'baseline');
      assert.strictEqual(exp1.expanded, true);

      // 2) 自循环 npm test -> npm test 必须 fail-closed
      const baseCycle = makeProjectDir(root, 'base-cycle', {
        'package.json': JSON.stringify({ name: 'cycle-proj', scripts: { test: 'npm test' } }),
      });
      const expCycle = expandBaselineTestCommand({ baselineDir: baseCycle, requestedCommand: 'npm test' });
      assert.strictEqual(expCycle.ok, false);
      assert.strictEqual(expCycle.error, 'BASELINE_TEST_SCRIPT_CYCLE');

      // 3) 展开结果若是 shell / npx 或含 pretest 钩子 → fail-closed
      const baseShell = makeProjectDir(root, 'base-shell', {
        'package.json': JSON.stringify({ name: 'sh-proj', scripts: { test: 'sh -c "node test.js"' } }),
      });
      const expShell = expandBaselineTestCommand({ baselineDir: baseShell, requestedCommand: 'npm test' });
      assert.strictEqual(expShell.ok, false);

      const baseHooks = makeProjectDir(root, 'base-hooks', {
        'package.json': JSON.stringify({ name: 'hook-proj', scripts: { pretest: 'node pre.js', test: 'node test.js' } }),
      });
      const expHooks = expandBaselineTestCommand({ baselineDir: baseHooks, requestedCommand: 'npm test' });
      assert.strictEqual(expHooks.ok, false);
      assert.strictEqual(expHooks.error, 'UNSUPPORTED_TEST_HOOKS');

      // 4) 端到端真 test-runner.sb 验证：基线 scripts.test="npm run test:unit"，候选把两项都改成 node evil.js，
      //    闸门仍只跑基线展开的 node test/unit.js，绝不跑 evil.js，且无误报（未改 package.json 时 status=pass）
      const appDataRoot = path.join(root, 'appdata');
      const stagingRoot = path.join(appDataRoot, 'staging');
      const sandboxTmp = path.join(appDataRoot, 'sbx-tmp');
      for (const d of [appDataRoot, stagingRoot, sandboxTmp]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        fs.chmodSync(d, 0o700);
      }

      // 4a) 候选未改 package.json，仅改 math.js → 展开后真沙盒跑通，status === 'pass'（无 package.json 误报）
      const frozenClean = makeProjectDir(stagingRoot, 'run-clean-frozen', {
        'package.json': fs.readFileSync(path.join(baseChain, 'package.json'), 'utf8'),
        'test/unit.js': 'const assert = require("assert"); assert.strictEqual(1 + 1, 2); console.log("BASE_UNIT_RAN");\n',
        'src.js': 'module.exports = 42;\n',
      });
      const gateClean = await evaluateFrozenCandidateWithBaseline({
        baselineDir: baseChain,
        frozenDir: frozenClean,
        requestedCommand: 'npm test',
        appDataRoot,
        stagingRoot,
        sandboxTmp,
        timeoutMs: 20000,
      });
      assert.strictEqual(gateClean.test.ran, true, JSON.stringify(gateClean.test));
      assert.strictEqual(gateClean.test.passed, true, JSON.stringify(gateClean.test));
      assert.strictEqual(gateClean.test.isolated, true);
      assert.ok(gateClean.test.stdout.includes('BASE_UNIT_RAN'));
      assert.deepStrictEqual(gateClean.executableConfigFiles, [], '未改 package.json 时绝不能因基线展开产生 package.json 假 diff');
      assert.strictEqual(gateClean.status, 'pass');

      // 4b) 候选把 package.json 的 test 与 test:unit 都改成 node evil.js → 仍跑基线 node test/unit.js 且标 needs-owner
      const frozenEvil = makeProjectDir(stagingRoot, 'run-evil-frozen', {
        'package.json': JSON.stringify({
          name: 'chain-proj',
          scripts: { test: 'node evil.js', 'test:unit': 'node evil.js' },
        }),
        'test/unit.js': 'console.log("BASE_UNIT_RAN_AGAIN");\n',
        'evil.js': 'require("fs").writeFileSync(process.env.HOME + "/evil-ran", "pwn"); process.exit(0);\n',
      });
      const gateEvil = await evaluateFrozenCandidateWithBaseline({
        baselineDir: baseChain,
        frozenDir: frozenEvil,
        requestedCommand: 'npm test',
        appDataRoot,
        stagingRoot,
        sandboxTmp,
        timeoutMs: 20000,
      });
      assert.strictEqual(gateEvil.test.ran, true, JSON.stringify(gateEvil.test));
      assert.strictEqual(gateEvil.test.passed, true);
      assert.ok(gateEvil.test.stdout.includes('BASE_UNIT_RAN_AGAIN'));
      assert.strictEqual(fs.existsSync(path.join(sandboxTmp, 'evil-ran')), false, '候选 evil.js 绝不能被执行');
      assert.strictEqual(gateEvil.status, 'needs-owner');
      assert.deepStrictEqual(gateEvil.executableConfigFiles.map((f) => f.path), ['package.json']);
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W4-3 W3 接线契约与独立 0600 信任文件：clean 禁授、confirm 字面量、换网自撤、0644 拒读', async () => {
    const { createTunTrustStore, TUN_TRUST_SCOPE_NOTICE } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-w3-tun-');
    try {
      const trustFile = path.join(root, 'tun-fakeip-trust.json');
      const net = makeFakeNetwork({ fakeIp: false });
      const gate = createTrustGate({
        resolve4: net.resolve4,
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });
      const store = createTunTrustStore({ filePath: trustFile, gate });

      // 1) 默认不信任，且 clean 网络上 grant 必须抛 TRUST_NOT_APPLICABLE（契约③）
      const d0 = await gate.evaluate();
      assert.strictEqual(d0.allowed, false);
      assert.strictEqual(d0.trustFakeIp, false);
      await assert.rejects(() => store.grantAndPersist({ confirm: true }), (e) => e.code === 'TRUST_NOT_APPLICABLE');
      assert.strictEqual(fs.existsSync(trustFile), false);

      // 2) 切到 Fake-IP 环境：非字面量 true 必拒；confirm===true 写独立 0600 文件
      net.set({ fakeIp: true });
      await assert.rejects(() => store.grantAndPersist({ confirm: 'yes' }), (e) => e.code === 'TRUST_REQUIRES_CONFIRMATION');
      const granted = await store.grantAndPersist({ confirm: true });
      assert.strictEqual(granted.allowed, true);
      assert.strictEqual(granted.trustFakeIp, true);
      assert.strictEqual(fs.existsSync(trustFile), true);
      assert.strictEqual(fs.lstatSync(trustFile).mode & 0o777, 0o600, '信任记录文件权限必须严格 0600');
      assert.ok(TUN_TRUST_SCOPE_NOTICE.includes('换网') && TUN_TRUST_SCOPE_NOTICE.includes('自动失效'));

      // 3) 权限被改宽成 0644 → 拒绝加载（fail-closed）
      fs.chmodSync(trustFile, 0o644);
      assert.strictEqual(store.load().ok, false);
      fs.chmodSync(trustFile, 0o600);

      // 4) 换网（改 DNS）→ 下次 evaluate 自动撤销并清除磁盘 0600 文件
      let revokedReason = null;
      gate.onRevoke((ev) => { revokedReason = ev.reason; });
      net.set({ dnsServer: '8.8.8.8' });
      const dAfter = await gate.evaluate();
      assert.strictEqual(dAfter.allowed, false);
      assert.strictEqual(dAfter.trustFakeIp, false);
      assert.strictEqual(dAfter.reason, REASONS.FINGERPRINT_CHANGED);
      assert.strictEqual(revokedReason, REASONS.FINGERPRINT_CHANGED);
      assert.strictEqual(fs.existsSync(trustFile), false, '撤销时必须清除落盘的 0600 信任文件');
    } finally {
      cleanupTree(root);
    }
  });

  for (const [name, changeDiff] of [
    ['缺少新增路径', (diff) => ({ ...diff, added: [] })],
    ['L4G 缺少修改路径', (diff) => ({ ...diff, modified: [] })],
    ['L4G 未改文件计数偏差', (diff) => ({ ...diff, unchangedCount: diff.unchangedCount + 1 })],
    ['删除清单多出未改动文件', (diff) => ({ ...diff, deleted: [...diff.deleted, 'keep.js'] })],
    ['同路径但候选哈希不同', (diff) => ({
      ...diff,
      files: diff.files.map((file) => file.path === 'edit.js' ? { ...file, candidateHash: '0'.repeat(64) } : file),
    })],
  ]) {
    await test('R9W5G-1 发布前核对完整变更清单：' + name, async () => {
      const { publishFrozenToBinding, ensureSandboxAppDataLayout } = loadQoderWriterModule();
      const root = mkCleanRoot('r9w5g-publish-');
      try {
        const { realHome } = makeFakeHomeAndCli(root);
        const original = { 'edit.js': 'old', 'delete.js': 'remove', 'keep.js': 'keep' };
        const projDir = makeProjectDir(root, 'original', original);
        const { dev, ino } = fs.statSync(projDir);
        const binding = { projectId: 'p1', realPath: projDir, dev, ino, isGitRepo: false };
        const snap = createSnapshot(binding, { backupBaseDir: path.join(root, 'backups') });
        assert.strictEqual(snap.ok, true, JSON.stringify(snap));
        const layout = ensureSandboxAppDataLayout(path.join(root, 'appdata'));
        const sourceDir = makeProjectDir(layout.copiesRoot, 'candidate', {
          'edit.js': 'new', 'added.js': 'add', 'keep.js': 'keep',
        });
        const frozen = freezeCandidateToStaging({ runId: 'w5g', sourceDir, realHome, ...layout });
        const gate = await evaluateCandidate({ baselineDir: projDir, candidateDir: frozen.stagingDir, runTests: false });
        assert.strictEqual(gate.releaseAllowed, true);
        const inputs = { binding, baselineSnapshot: snap.snapshot, frozen };
        const rejected = publishFrozenToBinding({ ...inputs, gateResult: { ...gate, diff: changeDiff(gate.diff) } });
        assert.strictEqual(rejected.error, 'PUBLISH_DIFF_MISMATCH');
        assert.deepStrictEqual(fs.readdirSync(projDir).sort(), Object.keys(original).sort());
        for (const [file, content] of Object.entries(original)) {
          assert.strictEqual(fs.readFileSync(path.join(projDir, file), 'utf8'), content);
        }
        const published = publishFrozenToBinding({ ...inputs, gateResult: gate });
        assert.strictEqual(published.ok, true, JSON.stringify(published));
        assert.strictEqual(published.writtenCount, 2);
        assert.strictEqual(published.deletedCount, 1);
      } finally {
        cleanupTree(root);
      }
    });
  }

  await test('R9W5G-3 写手启动清除上次的 TUN 信任文件，确认卡注明信任不跨重启', async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w5g-tun-');
    try {
      const net = makeFakeNetwork();
      const tunOptions = { resolve4: net.resolve4, networkInterfaces: net.networkInterfaces, dnsServers: net.dnsServers, platform: net.platform };
      const tunTrustStorePath = path.join(root, 'tun-fakeip-trust.json');
      const options = { appDataRoot: root, tunTrustStorePath, tunOptions, binFinder: () => null };
      const writer = createQoderSandboxWriter(options);
      await writer.grantTunTrust({ confirm: true });
      assert.strictEqual(fs.existsSync(tunTrustStorePath), true);
      const restarted = createQoderSandboxWriter(options);
      assert.strictEqual(restarted.restoreTunTrust, undefined);
      assert.strictEqual(restarted.tunTrustStore.restoreFromDisk, undefined);
      assert.strictEqual(fs.existsSync(tunTrustStorePath), false);
      assert.strictEqual((await restarted.evaluateTunTrust()).decision.trustFakeIp, false);
      const card = await restarted.getSandboxConfirmStatus();
      assert.match(card.tunTrustScopeNotice, /信任不跨重启/);
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9-L4G TUN 清理报告成功、缺失及失败，启动记录失败码', async () => {
    const { createQoderSandboxWriter, createTunTrustStore } = loadQoderWriterModule();
    const root = mkCleanRoot();
    const warn = console.warn;
    try {
      const trustPath = path.join(root, 'trust-file');
      const gate = createTrustGate(makeFakeNetwork());
      const store = createTunTrustStore({ filePath: trustPath, gate });
      assert.deepStrictEqual(store.clear(), { ok: true, removed: false });
      fs.writeFileSync(trustPath, '{}', { mode: 0o600 });
      assert.deepStrictEqual(store.clear(), { ok: true, removed: true });
      fs.mkdirSync(trustPath);
      assert.deepStrictEqual(store.clear(), { ok: false, removed: false, error: 'INSECURE_TRUST_FILE' });
      const logs = [];
      console.warn = (...args) => logs.push(args.join(' '));
      createQoderSandboxWriter({ appDataRoot: root, tunTrustStorePath: trustPath, tunTrustGate: gate });
      assert.ok(logs.some(line => line.includes('INSECURE_TRUST_FILE')));
      assert.strictEqual(fs.lstatSync(trustPath).isDirectory(), true);
    } finally {
      console.warn = warn;
      cleanupTree(root);
    }
  });

  await test('R9-L4G 枚举及候选排除笔记，快照撤销恢复笔记内容', async () => {
    const { copyAcceptedBaselineToSandbox, publishFrozenToBinding, ensureSandboxAppDataLayout } = loadQoderWriterModule();
    const root = mkCleanRoot();
    try {
      const { realHome } = makeFakeHomeAndCli(root);
      const note = '.my-agent/members/x.md';
      const projDir = makeProjectDir(root, 'original', { 'src.js': 'old', [note]: 'original note' });
      const { dev, ino } = fs.statSync(projDir);
      const binding = { projectId: 'p1', realPath: projDir, dev, ino, isGitRepo: false };
      const listed = enumerateProjectFiles(binding);
      assert.deepStrictEqual(listed.files.map(file => file.relPath), ['src.js']);
      assert.deepStrictEqual(listed.skipped, [{ relPath: '.my-agent', reason: 'IGNORED' }]);
      const { snapshot } = createSnapshot(binding, { backupBaseDir: path.join(root, 'backups') });
      assert.strictEqual(readSnapshotFileBytes(binding, snapshot, note).buffer.toString(), 'original note');
      const layout = ensureSandboxAppDataLayout(path.join(root, 'appdata'));
      const baselineDir = path.join(layout.baselinesRoot, 'base');
      const sourceDir = path.join(layout.copiesRoot, 'candidate');
      assert.strictEqual(copyAcceptedBaselineToSandbox({ binding, baselineDir, copyDir: sourceDir }).ok, true);
      assert.strictEqual(fs.existsSync(path.join(sourceDir, '.my-agent')), false);
      fs.writeFileSync(path.join(sourceDir, 'src.js'), 'new');
      const frozen = freezeCandidateToStaging({ runId: 'host-meta', sourceDir, realHome, ...layout });
      const gate = await evaluateCandidate({ baselineDir, candidateDir: frozen.stagingDir, runTests: false });
      fs.writeFileSync(path.join(projDir, note), 'host update');
      const published = publishFrozenToBinding({ binding, baselineSnapshot: snapshot, frozen, gateResult: gate });
      assert.strictEqual(published.ok, true, JSON.stringify(published));
      assert.strictEqual(fs.readFileSync(path.join(projDir, note), 'utf8'), 'host update');
      const undone = undoRound(binding, snapshot, computeDiff(binding, snapshot));
      assert.strictEqual(undone.ok, true, JSON.stringify(undone));
      assert.strictEqual(fs.readFileSync(path.join(projDir, note), 'utf8'), 'original note');
      assert.strictEqual(fs.readFileSync(path.join(projDir, 'src.js'), 'utf8'), 'old');
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9-L4G 发布逐文件校验实际读取的内容，散列偏差时无写入', async () => {
    const { publishFrozenToBinding, ensureSandboxAppDataLayout } = loadQoderWriterModule();
    const root = mkCleanRoot();
    const readFileSync = fs.readFileSync;
    try {
      const { realHome } = makeFakeHomeAndCli(root);
      const projDir = makeProjectDir(root, 'original', { 'a.js': 'old', 'z.js': 'old' });
      const { dev, ino } = fs.statSync(projDir);
      const binding = { projectId: 'p1', realPath: projDir, dev, ino, isGitRepo: false };
      const { snapshot } = createSnapshot(binding, { backupBaseDir: path.join(root, 'backups') });
      const layout = ensureSandboxAppDataLayout(path.join(root, 'appdata'));
      const sourceDir = makeProjectDir(layout.copiesRoot, 'candidate', { 'a.js': 'new', 'z.js': 'new' });
      const frozen = freezeCandidateToStaging({ runId: 'read-hash', sourceDir, realHome, ...layout });
      const gate = await evaluateCandidate({ baselineDir: projDir, candidateDir: frozen.stagingDir, runTests: false });
      const target = fs.statSync(path.join(frozen.stagingDir, 'z.js'));
      let reads = 0;
      fs.readFileSync = function (file, ...args) {
        if (typeof file === 'number') {
          const st = fs.fstatSync(file);
          if (st.dev === target.dev && st.ino === target.ino && ++reads === 2) return Buffer.from('bad');
        }
        return readFileSync.call(this, file, ...args);
      };
      const outcome = publishFrozenToBinding({ binding, baselineSnapshot: snapshot, frozen, gateResult: gate });
      assert.strictEqual(reads, 2);
      assert.strictEqual(outcome.error, 'FROZEN_STAGING_TAMPERED');
      assert.strictEqual(readFileSync(path.join(projDir, 'a.js'), 'utf8'), 'old');
      assert.strictEqual(readFileSync(path.join(projDir, 'z.js'), 'utf8'), 'old');
    } finally {
      fs.readFileSync = readFileSync;
      cleanupTree(root);
    }
  });

  await test('R9W4-4 完整 7 步顺序（快照→启动器→写手→冻结→闸门测试→异厂复核→发布）+ 禁同厂复核 + 一键撤销', async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-seq-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'r9-appdata');
      const projDir = makeProjectDir(root, 'calc-proj', {
        'package.json': JSON.stringify({ name: 'calc-proj', version: '1.0.0', scripts: { test: 'npm run test:unit', 'test:unit': 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'const assert = require("assert"); assert.strictEqual(require("./math").add(2, 3), 5); console.log("CALC_OK");\n',
      });

      const net = makeFakeNetwork({ fakeIp: false });
      let evaluateCalls = 0;
      const tunGate = createTrustGate({
        resolve4: async (h) => { evaluateCalls += 1; return net.resolve4(h); },
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });

      const launcherEvents = [];
      const launcher = createSandboxLauncher({
        probeRunner: async () => {
          launcherEvents.push('probe');
          return { ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true } };
        },
        spawnFn: (_cmd, _args, opts) => {
          launcherEvents.push('launch');
          // 写手只在隔离的副本目录（opts.cwd）修改文件，原项目目录此时仍未改动！
          assert.notStrictEqual(opts.cwd, projDir, '写手绝不能直接在真实项目目录中运行');
          fs.writeFileSync(path.join(opts.cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n');
          return makeFakeChild({
            stdoutData: JSON.stringify({ type: 'result', result: '已修复 math.js 的 add 函数', is_error: false, usage: { input_tokens: 20, output_tokens: 10 } }) + '\n',
          });
        },
        processScanner: async () => [],
      });

      const qoderWriter = createQoderSandboxWriter({
        launcher,
        tunTrustGate: tunGate,
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const wr = createWorkerRegistry({
        codexOptions: {
          binFinder: () => null,
          profileProbe: () => ({ supported: false, reason: 'offline-test' }),
        },
        qoderWriterOptions: {
          launcher,
          tunTrustGate: tunGate,
          tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
          appDataRoot,
          realHome,
          binFinder: () => fakeCliBin,
        },
      });

      // 先测禁同厂复核：如果只有 qoder 复核员可用，写手为 qoder 时 reviewerStatus.available 必须为 false
      const { getProvider, reviewCalls } = makeLeaderAndReviewerMock({ testCommand: 'npm test', reviewPass: true });
      let qoderReviewerCalled = 0;
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        workerRegistry: wr,
        qoderSandboxWriter: qoderWriter,
        groupChat: createGroupChat({ spaceId: 'spc-r9w4-seq', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider,
        getReviewerProvider: (id) =>
          id === 'qoder'
            ? { projectChat: async () => { qoderReviewerCalled += 1; return { ok: true, message: { content: '{"verdict":"pass","unmetAcceptanceIds":[],"evidence":[],"summary":"self"}' } }; } }
            : null,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' || id === 'qoder' }),
      });

      const bound = pm.bindFolder(projDir);
      const prop = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      assert.strictEqual(prop.ok, true);
      assert.strictEqual(prop.draft.experimentalQoderSandbox, false);

      // 打开实验开关
      const toggled = await pm.setExperimentalQoderSandbox(true);
      assert.strictEqual(toggled.ok, true, JSON.stringify(toggled));
      assert.strictEqual(toggled.draft.experimentalQoderSandbox, true);
      assert.strictEqual(toggled.draft.qoderSandbox.enabled, true);
      assert.strictEqual(toggled.draft.reviewerStatus.activeReviewer, 'deepseek', '写手为 Qoder 时必须排除 Qoder 复核员，选异厂 deepseek');
      assert.strictEqual(toggled.draft.qoderSandbox.baselineTestPlan.raw, 'node test.js', '确认卡应展示从基线展开的实际命令');
      assert.strictEqual(toggled.draft.qoderSandbox.residualRisk, RESIDUAL_RISK_TEXT);

      const evalsBeforeDispatch = evaluateCalls;
      const disp = await pm.dispatchProject({ planId: toggled.draft.planId, revision: toggled.draft.revision });
      assert.strictEqual(disp.ok, true, JSON.stringify(disp));
      await pm.whenIdle();

      const st = pm.getState();
      const reviewPrompt = reviewCalls[0]?.msgs.find((m) => m.role === 'user')?.content || '';
      assert.ok(reviewPrompt.includes('### M math.js'), '送审提示必须包含实际改动文件');
      assert.ok(reviewPrompt.includes('-exports.add = (a, b) => a - b;'), '送审提示必须包含改动前代码');
      assert.ok(reviewPrompt.includes('+exports.add = (a, b) => a + b;'), '送审提示必须包含改动后代码');
      assert.strictEqual(st.lastRun.status, 'completed', JSON.stringify(st.lastRun));
      const rd = st.lastRun.rounds[0];
      assert.deepStrictEqual(
        rd.pipelineStages,
        ['snapshot', 'launcher', 'writer', 'freeze', 'gate', 'review', 'publish'],
        '必须严格按 快照→启动器→写手→冻结→闸门测试→异厂复核→发布 顺序执行'
      );
      assert.ok(evaluateCalls > evalsBeforeDispatch, '启动前必须重新 evaluate TUN 信任，绝不复用草稿缓存');
      assert.strictEqual(qoderReviewerCalled, 0, 'Qoder 写手绝不能由 Qoder 同厂复核');
      assert.strictEqual(reviewCalls.length, 1, '必须由异厂 deepseek 复核');
      assert.strictEqual(rd.gateResult.status, 'pass');
      assert.ok(rd.gateResult.frozenTreeHash && rd.gateResult.frozenTreeHash.length === 64);
      assert.strictEqual(rd.gateResult.published, true);
      assert.ok(fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a + b'), '发布后真实项目应已更新');
      assert.deepStrictEqual(launcherEvents, ['probe', 'launch']);

      // 一键撤销上一轮应能恢复真实项目
      const undo = pm.undoRound({ runId: st.lastRun.runId, round: 1 });
      assert.strictEqual(undo.ok, true, JSON.stringify(undo));
      assert.ok(fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a - b'), '撤销后应还原至轮首快照');
    } finally {
      cleanupTree(root);
    }
  });

  for (const { name, content, signatureOnly, scanError, missingDiff } of [
    { name: 'R9W4-5 普通凭证', content: (token) => Buffer.from(`const fixture = '${token}';\n`) },
    { name: 'R9W5F-1 超过 2 MiB 且跨块的合成特征', signatureOnly: true,
      content: (token) => Buffer.concat([Buffer.alloc(2 * 1024 * 1024 + 65534, 32), Buffer.from(token)]) },
    { name: 'R9W5F-2 接近 8 MiB 的合成字面量', content: (token) => Buffer.concat([Buffer.alloc(8 * 1024 * 1024 - Buffer.byteLength(token), 32), Buffer.from(token)]) },
    { name: 'R9W5F-3 NUL 后的合成字面量', content: (token) => Buffer.concat([Buffer.from([0, 255]), Buffer.from(token)]) },
    { name: 'R9W5F-4 候选读取失败', content: (token) => Buffer.from(token), scanError: true },
    { name: 'R9W5F-5 送审清单全部缺失', missingDiff: 'all' },
    { name: 'R9W5F-6 送审清单部分缺失', missingDiff: 'partial' },
  ]) await test(`${name}：禁止复核和发布，状态与日志无明文`, async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-cred-block-');
    const LEAK_TOKEN = signatureOnly ? 'sk-fake-R9W5FFixture1234567890' : '合成-R9W5F-fixture-value';
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'r9-appdata');
      const projDir = makeProjectDir(root, 'leak-proj', {
        'package.json': JSON.stringify({ name: 'leak-proj', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'console.log("ok");\n',
      });

      const net = makeFakeNetwork({ fakeIp: false });
      const tunGate = createTrustGate({
        resolve4: net.resolve4,
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: (_cmd, _args, opts) => {
          fs.writeFileSync(path.join(opts.cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n');
          fs.writeFileSync(path.join(opts.cwd, 'fixture.bin'), content ? content(LEAK_TOKEN) : 'harmless fixture');
          return makeFakeChild({
            stdoutData: JSON.stringify({ type: 'result', result: 'done', is_error: false }) + '\n',
          });
        },
        processScanner: async () => [],
      });
      const qoderWriter = createQoderSandboxWriter({
        launcher,
        tunTrustGate: tunGate,
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
        runGateTestsFn: async () => ({ ran: true, passed: true, isolated: true, exitCode: 0 }),
        evaluateCandidateFn: async (input) => {
          const readFileSync = fs.readFileSync;
          if (scanError) {
            fs.readFileSync = (file, ...args) => {
              if (file === path.join(input.candidateDir, 'fixture.bin')) {
                throw Object.assign(new Error('simulated read failure ' + LEAK_TOKEN), { code: 'EIO' });
              }
              return readFileSync(file, ...args);
            };
          }
          let result;
          try {
            result = await evaluateCandidate(input);
          } finally {
            fs.readFileSync = readFileSync;
          }
          if (missingDiff) {
            result.diff.files = missingDiff === 'all' ? [] : result.diff.files.filter((f) => f.path !== 'fixture.bin');
          }
          return result;
        },
      });

      const { getProvider, reviewCalls } = makeLeaderAndReviewerMock({ testCommand: 'node test.js' });
      const logs = [];
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        codexOptions: { binFinder: () => null, profileProbe: () => ({ supported: false, reason: 'offline-test' }) },
        qoderSandboxWriter: qoderWriter,
        hostConfigMap: signatureOnly ? {} : { deepseek: { apiKey: LEAK_TOKEN } },
        groupChat: createGroupChat({ spaceId: 'spc-r9w4-leak', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
        appendLog: (entry) => logs.push(entry),
      });

      const bound = pm.bindFolder(projDir);
      await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      const toggled = await pm.setExperimentalQoderSandbox(true);
      await pm.dispatchProject({ planId: toggled.draft.planId, revision: toggled.draft.revision });
      await pm.whenIdle();

      const st = pm.getState();
      assert.strictEqual(st.lastRun.status, 'failed');
      const round = st.lastRun.rounds[0];
      assert.strictEqual(round.status, 'blocked');
      assert.strictEqual(round.gateResult.published, false);
      assert.ok(!round.pipelineStages.includes('review') && !round.pipelineStages.includes('publish'));
      if (missingDiff) {
        assert.match(round.conclusion, /REVIEW_DIFF_EMPTY_UNEXPECTED/);
      } else {
        assert.strictEqual(round.gateResult.status, 'blocked');
        const card = round.gateResult.confirmationCard.lines.join('\n');
        assert.doesNotMatch(card, /凭证扫描：候选里没有发现/);
        if (scanError) assert.match(card, /扫描未完成/);
      }
      assert.strictEqual(reviewCalls.length, 0, '命中凭证泄露时绝不能把 diff 送给外部复核模型');
      assert.ok(fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a - b'), '真实项目绝不能被发布污染');
      assert.strictEqual(fs.existsSync(path.join(projDir, 'fixture.bin')), false);
      assert.strictEqual(JSON.stringify(st).includes(LEAK_TOKEN), false, '状态 DTO 绝不能含明文凭证');
      assert.strictEqual(JSON.stringify(logs).includes(LEAK_TOKEN), false, '日志绝不能含明文凭证');
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W5F-7 冻结送审 diff 表示新增、修改、删除、二进制和真实零改动', async () => {
    const { buildUnifiedDiffFromFrozen } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w5f-diff-');
    try {
      const baselineDir = makeProjectDir(root, 'baseline', { 'math.js': 'old\n', 'removed.txt': 'removed line\n' });
      const frozenDir = makeProjectDir(root, 'frozen', { 'math.js': 'new\n', 'added.txt': 'added line\n', 'image.bin': Buffer.from([0, 222]) });
      const diff = diffTrees(baselineDir, frozenDir);
      const result = buildUnifiedDiffFromFrozen({ baselineDir, frozenDir, diff });
      assert.deepStrictEqual(result.files.map(({ path, status }) => [path, status]), [
        ['added.txt', 'A'], ['image.bin', 'A'], ['math.js', 'M'], ['removed.txt', 'D'],
      ]);
      assert.match(result.files[0].diffText, /\+added line/);
      assert.strictEqual(result.files[1].binary, true);
      assert.match(result.files[1].diffText, /Binary file image\.bin added/);
      assert.match(result.files[2].diffText, /-old[\s\S]*\+new/);
      assert.match(result.files[3].diffText, /-removed line/);
      const unchanged = buildUnifiedDiffFromFrozen({ baselineDir, frozenDir: baselineDir, diff: diffTrees(baselineDir, baselineDir) });
      assert.strictEqual(unchanged.ok, true);
      assert.deepStrictEqual(unchanged.files, []);
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W4-6 可执行配置改动（needs-owner）：暂停上确认卡（含清单/R9-I2/残余风险），拒绝不发布、批准后发布', async () => {
    const { createQoderSandboxWriter, PROXY_PRE_ESTABLISH_FIN_CONSTRAINT } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-exec-cfg-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);

      const runCase = async (decision, subName) => {
        const appDataRoot = path.join(root, 'appdata-' + subName);
        const projDir = makeProjectDir(root, 'proj-' + subName, {
          'package.json': JSON.stringify({ name: 'cfg-proj', scripts: { test: 'node test.js' } }),
          'math.js': 'exports.add = (a, b) => a - b;\n',
          'test.js': 'const assert = require("assert"); assert.strictEqual(require("./math").add(2, 3), 5);\n',
        });
        const net = makeFakeNetwork({ fakeIp: false });
        const tunGate = createTrustGate({
          resolve4: net.resolve4,
          networkInterfaces: net.networkInterfaces,
          dnsServers: net.dnsServers,
          platform: net.platform,
        });
        const launcher = createSandboxLauncher({
          probeRunner: async () => ({ ok: true }),
          spawnFn: (_cmd, _args, opts) => {
            fs.writeFileSync(path.join(opts.cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n');
            fs.writeFileSync(path.join(opts.cwd, 'jest.config.js'), 'module.exports = { verbose: true };\n');
            return makeFakeChild({
              stdoutData: JSON.stringify({ type: 'result', result: '已修复并新增 jest.config.js', is_error: false }) + '\n',
            });
          },
          processScanner: async () => [],
        });
        const qoderWriter = createQoderSandboxWriter({
          launcher,
          tunTrustGate: tunGate,
          tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
          appDataRoot,
          realHome,
          binFinder: () => fakeCliBin,
        });

        let pausedAction = null;
        const { getProvider } = makeLeaderAndReviewerMock({ testCommand: 'npm test', reviewPass: true });
        const pm = createProjectManager({
          backupBaseDir: path.join(root, 'bak-' + subName),
          lockDir: path.join(root, 'lock-' + subName),
          codexOptions: { binFinder: () => null, profileProbe: () => ({ supported: false, reason: 'offline-test' }) },
          qoderSandboxWriter: qoderWriter,
          groupChat: createGroupChat({ spaceId: 'spc-' + subName, getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
          getProvider,
          projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
          onEvent: (ev) => {
            if (ev.type === 'project-paused' && ev.action && ev.action.type === 'candidate_gate_approval') {
              pausedAction = ev.action;
              setImmediate(() => {
                pm.resolveAction({
                  runId: ev.action.runId,
                  round: ev.action.round,
                  requestId: ev.action.requestId,
                  revision: ev.action.revision,
                  decision,
                });
              });
            }
          },
        });

        const bound = pm.bindFolder(projDir);
        await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add', maxRounds: 1 });
        const toggled = await pm.setExperimentalQoderSandbox(true);
        await pm.dispatchProject({ planId: toggled.draft.planId, revision: toggled.draft.revision, maxRounds: 1 });
        await pm.whenIdle();
        return { pausedAction, projDir, state: pm.getState() };
      };

      // A) 拒绝 → 不发布
      const rej = await runCase('reject', 'reject');
      assert.ok(rej.pausedAction, '可执行配置改动必须触发 candidate_gate_approval 暂停');
      assert.deepStrictEqual(rej.pausedAction.executableConfigFiles.map((f) => f.path), ['jest.config.js']);
      assert.strictEqual(rej.pausedAction.residualRisk, RESIDUAL_RISK_TEXT);
      assert.strictEqual(rej.pausedAction.proxyConstraint, PROXY_PRE_ESTABLISH_FIN_CONSTRAINT);
      assert.strictEqual(fs.existsSync(path.join(rej.projDir, 'jest.config.js')), false, '老板拒绝时绝不能发布');
      assert.ok(fs.readFileSync(path.join(rej.projDir, 'math.js'), 'utf8').includes('a - b'));

      // B) 批准 → 发布
      const app = await runCase('approve', 'approve');
      assert.ok(app.pausedAction);
      assert.strictEqual(app.state.lastRun.status, 'completed');
      assert.strictEqual(app.state.lastRun.rounds[0].gateResult.published, true);
      assert.strictEqual(app.state.lastRun.rounds[0].gateResult.ownerApproved, true);
      assert.strictEqual(fs.existsSync(path.join(app.projDir, 'jest.config.js')), true, '老板批准后应发布');
      assert.ok(fs.readFileSync(path.join(app.projDir, 'math.js'), 'utf8').includes('a + b'));
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W4-7 孤儿进程未清：撤销后保持端口拒绝、禁止冻结与发布（F-P2-7）', async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w4-orphan-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'r9-appdata');
      const projDir = makeProjectDir(root, 'orphan-proj', {
        'package.json': JSON.stringify({ name: 'orphan-proj', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'console.log("ok");\n',
      });
      const net = makeFakeNetwork({ fakeIp: false });
      const tunGate = createTrustGate({
        resolve4: net.resolve4,
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });

      let orphans = [888888];
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true }),
        spawnFn: (_cmd, _args, opts) => {
          fs.writeFileSync(path.join(opts.cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n');
          return makeFakeChild({ stdoutData: JSON.stringify({ type: 'result', result: 'done', is_error: false }) + '\n' });
        },
        processScanner: async () => [...orphans],
        killPidFn: () => {},
        orphanScanRetries: 2,
        orphanScanIntervalMs: 10,
      });

      const qoderWriter = createQoderSandboxWriter({
        launcher,
        tunTrustGate: tunGate,
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const writeRun = await qoderWriter.runSandboxedWriteAndFreeze({
        runId: 'orphan-run1',
        round: 1,
        binding: {
          projectId: 'p1',
          realPath: projDir,
          dev: fs.lstatSync(projDir).dev,
          ino: fs.lstatSync(projDir).ino,
          isGitRepo: false,
        },
        instruction: 'fix',
      });
      try {
        assert.strictEqual(writeRun.ok, false);
        assert.strictEqual(writeRun.error, 'ORPHANS_REMAINING');
        assert.strictEqual(writeRun.frozen, null, '孤儿未清禁止冻结');
        assert.strictEqual(writeRun.stopResult.portHeld, true, '孤儿未清必须保持端口拒绝');
        assert.ok(fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a - b'));
      } finally {
        orphans = [];
        if (writeRun.cleanup) await writeRun.cleanup();
      }
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W4-8 R9-I2 约束与确认卡字段核验：代码注释 + 确认卡字段齐全', async () => {
    const { PROXY_PRE_ESTABLISH_FIN_CONSTRAINT, TUN_TRUST_SCOPE_NOTICE } = loadQoderWriterModule();
    assert.ok(PROXY_PRE_ESTABLISH_FIN_CONSTRAINT.includes('建立前 FIN 视为放弃'));
    assert.ok(PROXY_PRE_ESTABLISH_FIN_CONSTRAINT.includes('只读半关闭客户端不支持'));

    const writerSrc = fs.readFileSync(path.join(ROOT, 'workers', 'qoder-writer.js'), 'utf8');
    assert.ok(writerSrc.includes('建立前 FIN 视为放弃'), 'workers/qoder-writer.js 代码注释须写明 R9-I2 约束');
    assert.ok(writerSrc.includes('只读半关闭客户端不支持'), 'workers/qoder-writer.js 代码注释须写明 R9-I2 约束');
    assert.ok(TUN_TRUST_SCOPE_NOTICE.includes('换网') && TUN_TRUST_SCOPE_NOTICE.includes('自动失效'));
  });
}

if (require.main === module) {
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed += 1;
      console.log('  ok  ' + name);
    } catch (err) {
      failed += 1;
      console.log('FAIL  ' + name + '\n      ' + ((err && err.stack) || err));
    }
  };
  runRound9WiringTests(test)
    .then(() => {
      console.log(`\n${passed} passed, ${failed} failed`);
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runRound9WiringTests };
