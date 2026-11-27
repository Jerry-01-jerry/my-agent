'use strict';
// R9-W6F 回归测试：修 R9-W6 真机暴露的三个小问题
// ① O-2 运行完成后 TUN 撤销按钮没反应 → 撤销不依赖草稿、撤完删信任文件并刷新面板（Codex 授信仍走原生确认）
// ② O-3 发布后 roundRecord.diff 投影 files 为空 → 发布确认卡与轮次记录必须显示真实改动文件
// ③ O-5 实验路径下 PROJECT.md 托管段「写手能力 / 写入拦截模式」改用 Qoder 沙盒摘要（Codex 路径文案不变）
// 零真实模型调用、零外网、零读真实凭证文件。
// 独立可跑：node test/r9-w6f.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const { canonicalRealpath } = require('../scripts/sandbox/gen-profile');
const { createGroupChat } = require('../group-chat');
const { createWorkerRegistry, UNINTEGRATED_WORKERS } = require('../workers');
const snapshotModule = require('../project/snapshot');
const originalComputeDiff = snapshotModule.computeDiff;
// 真机症状注入点：发布成功后重扫项目目录得到 files=[] 的空投影。默认关闭，仅在 O-3 用例内 armed。
let armEmptyRescanDiff = null;
snapshotModule.computeDiff = function patchedComputeDiff(binding, snapshot) {
  if (typeof armEmptyRescanDiff === 'function' && armEmptyRescanDiff(binding, snapshot)) {
    return {
      ok: true,
      snapshotId: snapshot ? snapshot.snapshotId : null,
      treeHash: snapshot ? snapshot.treeHash : null,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      sensitiveHits: [],
      summary: '本轮无文件改动。',
    };
  }
  return originalComputeDiff(binding, snapshot);
};
const { createProjectManager } = require('../project/run');
const { RESIDUAL_RISK_TEXT, diffTrees, evaluateCandidate } = require('../project/candidate-gate');
const { createTrustGate, REASONS } = require('../workers/sandbox/tun-detect');
const { createSandboxLauncher } = require('../workers/sandbox/launcher');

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


// ── R9-W6F 用例 ────────────────────────────────────────────────────────────

async function runR9W6fTests(test) {
  console.log('— R9-W6F 回归：O-2 TUN 撤销不依赖草稿 / O-3 发布后改动文件投影 / O-5 PROJECT.md 托管段 Qoder 文案 —');

  await test('R9W6F-1 O-3：发布后重扫得到空投影时，轮次记录与 PROJECT.md 仍显示真实改动文件（math.js）', async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w6f-o3-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'r9-appdata');
      const projDir = makeProjectDir(root, 'calc-proj', {
        'package.json': JSON.stringify({ name: 'calc-proj', version: '1.0.0', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'const assert = require("assert"); assert.strictEqual(require("./math").add(2, 3), 5); console.log("CALC_OK");\n',
      });

      const net = makeFakeNetwork({ fakeIp: false });
      const tunGate = createTrustGate({
        resolve4: net.resolve4,
        networkInterfaces: net.networkInterfaces,
        dnsServers: net.dnsServers,
        platform: net.platform,
      });
      const launcher = createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true } }),
        spawnFn: (_cmd, _args, opts) => {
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
        codexOptions: { binFinder: () => null, profileProbe: () => ({ supported: false, reason: 'offline-test' }) },
        qoderWriterOptions: {
          launcher,
          tunTrustGate: tunGate,
          tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
          appDataRoot,
          realHome,
          binFinder: () => fakeCliBin,
        },
      });

      const { getProvider } = makeLeaderAndReviewerMock({ testCommand: 'node test.js', reviewPass: true });
      const events = [];
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        workerRegistry: wr,
        qoderSandboxWriter: qoderWriter,
        onEvent: (ev) => events.push(ev),
        groupChat: createGroupChat({ spaceId: 'spc-r9w6f-o3', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
      });

      const bound = pm.bindFolder(projDir);
      await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      const toggled = await pm.setExperimentalQoderSandbox(true);
      assert.strictEqual(toggled.ok, true, JSON.stringify(toggled));

      // 真机症状注入：发布写入真实目录后，重扫 computeDiff 返回空投影
      armEmptyRescanDiff = () => {
        try {
          return fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a + b');
        } catch (_) {
          return false;
        }
      };

      await pm.dispatchProject({ planId: toggled.draft.planId, revision: toggled.draft.revision });
      await pm.whenIdle();
      armEmptyRescanDiff = null;

      const st = pm.getState();
      assert.strictEqual(st.lastRun.status, 'completed', JSON.stringify(st.lastRun.status));
      const rd = st.lastRun.rounds[0];
      assert.strictEqual(rd.gateResult.published, true);
      assert.ok(fs.readFileSync(path.join(projDir, 'math.js'), 'utf8').includes('a + b'), '发布必须真实写入项目目录');

      assert.ok(Array.isArray(rd.changedFiles) && rd.changedFiles.length > 0,
        `发布成功后轮次记录绝不能显示空改动文件列表，实际：${JSON.stringify(rd.changedFiles)}`);
      assert.deepStrictEqual(rd.changedFiles.map((f) => f.path).sort(), ['math.js'],
        `轮次记录必须显示真实改动文件，实际：${JSON.stringify(rd.changedFiles)}`);
      assert.strictEqual(rd.changedFiles[0].status, 'M');
      assert.ok(String(rd.diffSummary || '').includes('math.js'),
        `diff 摘要必须包含真实改动文件，实际：${JSON.stringify(rd.diffSummary)}`);

      const projectMd = fs.readFileSync(path.join(projDir, 'PROJECT.md'), 'utf8');
      assert.ok(projectMd.includes('改动文件数：1'), `PROJECT.md 必须记录真实改动文件数，实际片段：${projectMd.slice(0, 400)}`);
      // O-5：真机实验路径写出来的 PROJECT.md 托管段也必须是 Qoder 沙盒摘要，不是 Codex 文案
      assert.ok(projectMd.includes('Qoder 沙盒'), `实验路径 PROJECT.md 托管段必须改用 Qoder 沙盒摘要，实际片段：${projectMd.slice(0, 700)}`);
      assert.ok(!projectMd.includes('permissions profile'), '实验路径 PROJECT.md 不得再出现 Codex 的 permissions profile 文案');
      // 发布后的事件 DTO 也必须带上真实改动文件（确认卡/记录同源）
      const published = events
        .filter((ev) => ev && ev.projectRun && ev.projectRun.rounds && ev.projectRun.rounds[0])
        .map((ev) => ev.projectRun.rounds[0])
        .filter((r) => r.gateResult && r.gateResult.published);
      assert.ok(published.length > 0, '必须有已发布的 project-update 事件');
      assert.deepStrictEqual(published[published.length - 1].changedFiles.map((f) => f.path), ['math.js'],
        '已发布事件的 DTO 必须带真实改动文件（确认卡与记录同源）');
    } finally {
      armEmptyRescanDiff = null;
      cleanupTree(root);
    }
  });

  await test('R9W6F-2 O-5：实验路径 PROJECT.md 托管段两行改用 Qoder 沙盒摘要，Codex 路径文案不变', async () => {
    const { renderProjectMdManagedSection } = require('../project/run');
    const codexDraft = {
      displayPath: '/tmp/codex-proj',
      goal: '修 add',
      statusSummary: '草稿',
      acceptance: [{ id: 'A1', text: 'add(2,3)===5' }],
      testCommand: 'node test.js',
      maxRounds: 8,
      writeInterceptionMode: 'post_snapshot',
      writerSandbox: {
        restrictedRead: true,
        profileName: 'project_only',
        webSearchEnabled: false,
        selfTestEnabled: false,
        packageInstallEnabled: false,
        reason: 'offline',
      },
    };
    const codexText = renderProjectMdManagedSection({ draft: codexDraft, run: null });
    assert.ok(codexText.includes('- **写入拦截模式**：事后快照拦截（permissions profile · 仅项目目录）'),
      `Codex 路径写入拦截模式文案必须保持不变，实际：${codexText}`);
    assert.ok(codexText.includes('- **写手能力**：不联网｜命令行断网（不可装包）｜不自查（仅主程序运行测试）'),
      `Codex 路径写手能力文案必须保持不变，实际：${codexText}`);

    const qoderSandbox = {
      enabled: true,
      cliAvailable: true,
      sandboxSummary: 'Seatbelt (deny default) · qoder-product.sb · 仅读写 app 私有 0700 副本根',
      networkSummary: '域代理白名单仅放行 qoder 模型域 (443) · requireAuth 强制开启',
      tun: { verdict: 'clean', allowed: true, trustFakeIp: false, statusText: '网络干净（无需信任）' },
      proxyConstraint: '建立前 FIN 视为放弃，只读半关闭客户端不支持',
      residualRisk: RESIDUAL_RISK_TEXT,
    };
    const qoderText = renderProjectMdManagedSection({
      draft: { ...codexDraft, experimentalQoderSandbox: true, qoderSandbox },
      run: null,
    });
    assert.ok(qoderText.includes('Qoder 沙盒'), `实验路径托管段必须出现 Qoder 沙盒摘要，实际：${qoderText}`);
    assert.ok(qoderText.includes('qoder-product.sb'), '写手能力行必须使用 Qoder 沙盒摘要（sandboxSummary）');
    assert.ok(qoderText.includes('域代理白名单仅放行 qoder 模型域'), '写手能力行必须使用 Qoder 网络摘要（networkSummary）');
    assert.ok(!qoderText.includes('permissions profile'), '实验路径不得再出现 Codex 的 permissions profile 文案');
    assert.ok(!qoderText.includes('不自查（仅主程序运行测试）'), '实验路径不得再出现 Codex 的写手能力文案');
  });

  await test('R9W6F-3 O-3：发布审批确认卡必须列出待发布文件清单', async () => {
    const { describeDiffFileList } = require('../project/run');
    const listText = describeDiffFileList({
      files: [
        { path: 'math.js', status: 'M', addedLines: 1, removedLines: 1 },
        { path: 'package.json', status: 'M', addedLines: 1, removedLines: 1 },
        { path: 'old.js', status: 'D', addedLines: 0, removedLines: 3 },
      ],
    });
    assert.strictEqual(listText, 'math.js（M，+1/-1）、package.json（M，+1/-1）、old.js（D，+0/-3）');
    assert.strictEqual(describeDiffFileList(null), '（无文件改动）');
    assert.strictEqual(describeDiffFileList({ files: [] }), '（无文件改动）');

    const runSrc = fs.readFileSync(path.join(ROOT, 'project', 'run.js'), 'utf8');
    assert.ok(runSrc.includes('待发布文件清单：${describeDiffFileList(roundRecord.diff)}'),
      '发布审批确认卡 detail 必须包含待发布文件清单');
  });

  await test('R9W6F-4 O-2：运行完成后撤销 TUN 信任不依赖草稿，删信任文件并刷新 qoderSandbox', async () => {
    const { createQoderSandboxWriter } = loadQoderWriterModule();
    const root = mkCleanRoot('r9w6f-o2-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'r9-appdata');
      const trustFile = path.join(appDataRoot, 'tun-fakeip-trust.json');
      const projDir = makeProjectDir(root, 'tun-proj', {
        'package.json': JSON.stringify({ name: 'tun-proj', scripts: { test: 'node test.js' } }),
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
          return makeFakeChild({ stdoutData: JSON.stringify({ type: 'result', result: '已修复 math.js', is_error: false }) + '\n' });
        },
        processScanner: async () => [],
      });
      const qoderWriter = createQoderSandboxWriter({
        launcher,
        tunTrustGate: tunGate,
        tunTrustStorePath: trustFile,
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const { getProvider } = makeLeaderAndReviewerMock({ testCommand: 'node test.js' });
      const pm = createProjectManager({
        backupBaseDir: path.join(root, 'bak'),
        lockDir: path.join(root, 'lock'),
        qoderSandboxWriter: qoderWriter,
        groupChat: createGroupChat({ spaceId: 'spc-r9w6f-o2', getProvider: () => null, availabilityOf: async () => ({ available: false }) }),
        getProvider,
        projectAvailabilityOf: async (id) => ({ available: id === 'openai' || id === 'deepseek' }),
      });

      const bound = pm.bindFolder(projDir);
      const prop = await pm.proposeProject({ folderId: bound.folder.folderId, text: '修 add' });
      const toggled = await pm.setExperimentalQoderSandbox(true);
      assert.strictEqual(toggled.ok, true);
      // 派发后草稿即 dispatched（等价真机“运行完成后草稿已清”）
      const dispatched = await pm.dispatchProject({ planId: toggled.draft.planId, revision: toggled.draft.revision });
      assert.strictEqual(dispatched.ok, true, `派发必须成功：${JSON.stringify(dispatched)}`);
      await pm.whenIdle();
      const stRun = pm.getState();
      assert.ok(!stRun.draft || stRun.draft.dispatched,
        `运行完成后草稿必须已清/已派发，实际 status=${stRun.lastRun && stRun.lastRun.status} failReason=${stRun.lastRun && stRun.lastRun.failReason} draft=${JSON.stringify(stRun.draft && { dispatched: stRun.draft.dispatched })}`);

      // 切到 Fake-IP 环境：非字面量 confirm 必须拒绝且不落盘
      net.set({ fakeIp: true });
      const badGrant = await pm.grantTunTrust({ confirm: 'yes' });
      assert.strictEqual(badGrant.ok, false, '原生确认未通过时绝不能授予信任');
      assert.strictEqual(fs.existsSync(trustFile), false, '未确认时不得落盘信任文件');
      const granted = await pm.grantTunTrust({ confirm: true });
      assert.strictEqual(granted.ok, true, JSON.stringify(granted));
      assert.strictEqual(granted.qoderSandbox.tun.trustFakeIp, true);
      assert.strictEqual(fs.existsSync(trustFile), true);
      assert.strictEqual(fs.lstatSync(trustFile).mode & 0o777, 0o600);

      // 关键：草稿已清时撤销仍必须生效（不依赖 draft）
      const revoked = await pm.revokeTunTrust('manual_revoke');
      assert.strictEqual(revoked.ok, true, JSON.stringify(revoked));
      assert.strictEqual(fs.existsSync(trustFile), false, '撤销后必须删除 0600 信任文件');
      assert.strictEqual(revoked.trustFileRemoved, true, '撤销回执必须确认信任文件已删除');
      assert.strictEqual(revoked.qoderSandbox.tun.trustFakeIp, false, '撤销回执必须带最新 TUN 状态（面板据此刷新）');
      assert.strictEqual(pm.getState().qoderSandbox.tun.trustFakeIp, false, 'getState().qoderSandbox 必须同步刷新');
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9W6F-5 O-2：leader.html 渲染与提交路径不再依赖草稿（面板常驻 + 应用 res.qoderSandbox）', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'leader.html'), 'utf8');

    assert.ok(src.includes('function renderQoderSandboxPanel('), '必须抽出 renderQoderSandboxPanel 供草稿态与运行态共用');
    const runBranchStart = src.indexOf('if (projRun) {');
    assert.ok(runBranchStart > 0);
    const runBranch = src.slice(runBranchStart, runBranchStart + 12000);
    assert.ok(runBranch.includes('renderQoderSandboxPanel('), '运行中/运行结束分支必须渲染 TUN/沙盒面板（否则撤销按钮不可达）');

    const tunStart = src.indexOf('async function submitTunTrustAction(tunTrustAction)');
    assert.ok(tunStart > 0);
    const tunBody = src.slice(tunStart, src.indexOf('async function submitSaveProjectDraft', tunStart));
    assert.ok(!/pDraft/.test(tunBody), 'TUN 操作不得读取草稿对象');
    assert.ok(!/projectState\.draft\s*&&/.test(tunBody), 'TUN 操作不得以草稿存在为前提');
    assert.ok(tunBody.includes('res.qoderSandbox'), 'TUN 操作必须应用后端回执的 qoderSandbox');
    assert.ok(tunBody.includes('projectState.qoderSandbox'), 'TUN 操作必须写回 projectState.qoderSandbox 以便刷新面板');

    const snapStart = src.indexOf('const snap = await window.leaderApi.getState();');
    assert.ok(snapStart > 0);
    const snapBody = src.slice(snapStart, snapStart + 3000);
    assert.ok(snapBody.includes('qoderSandbox:'), 'loadSnapshot 必须保留 qoderSandbox');
    assert.ok(snapBody.includes('experimentalQoderSandbox:'), 'loadSnapshot 必须保留 experimentalQoderSandbox');

    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const grantStart = mainSrc.indexOf("if (action === 'grant') {");
    assert.ok(grantStart > 0);
    const grantBody = mainSrc.slice(grantStart, grantStart + 2500);
    assert.ok(grantBody.includes('showNativeConfirm'), '授信必须仍走宿主原生确认');
    assert.ok(grantBody.indexOf('showNativeConfirm') < grantBody.indexOf('pm.grantTunTrust'), '原生确认必须先于授信');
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
  runR9W6fTests(test)
    .then(() => {
      console.log(`\n${passed} passed, ${failed} failed`);
      process.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runR9W6fTests };
