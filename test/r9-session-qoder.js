'use strict';
// R9-P6W（二期 L6a 接线，不含反问）：回归测试。
// 覆盖：
//   1. acp.js session/request_permission 严格 PROJECT_DIR 白名单裁决（allow_once、永不 allow_always）
//   2. acp.js 负例全拒：目录外、../ 穿越、符号链接外指（含中间目录与悬空）、.auth、未知工具、无法解析路径、受保护路径、加载期只读
//   3. createAcpClient({ permissionPolicy }) 端到端交互与决策审计
//   4. session-store.js 按 CLI 版本登记 qoderclicn 1.1.96 准入证据（含不支持反问标记）
//   5. session-store.js 会话目录散列变化拒绝加载并落 session.invalidated
//   6. session-store.js 孤儿扫描通过后从冻结暂存重建副本（未通过则拒）
//   7. qoder-writer.js 确认卡字段（「不支持反问」/ mcpServers=[] / ACP 策略）
//   8. qoder-writer.js ACP 写手全链路（假 ACP 子进程、同步会话目录、散列篡改退笔记新开）
//   9. qoder-writer.js ACP 握手失败自动安全回退到一期 -p 单次模式
// 全部用假 CLI / 假 ACP 与离线夹具，零真实模型调用、零外网、零读真实凭证。

const assert = require('assert');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { canonicalRealpath } = require('../scripts/sandbox/gen-profile');
const acp = require('../workers/harness/acp');
const sessionStore = require('../workers/harness/session-store');
const launcherMod = require('../workers/sandbox/launcher');
const qoderWriterMod = require('../workers/qoder-writer');
const { createTrustGate } = require('../workers/sandbox/tun-detect');
const { openMemberEventStore } = require('../project/member-events');
const { createFolderRegistry } = require('../project/files');

function bindProj(dir) {
  const b = createFolderRegistry().bind(dir);
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  return Object.assign({}, b.binding, { spaceId: 'spc-r9p6w', bindingEpoch: 0, bindingIdentity: 'bind-1' });
}

function mkCleanRoot(prefix = 'r9p6w-') {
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
  fs.chmodSync(dir, 0o700);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function makeFakeNetwork({ fakeIp = false } = {}) {
  return {
    resolve4: async () => (fakeIp ? ['198.18.0.42'] : ['93.184.216.34']),
    networkInterfaces: () => ({
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    }),
    dnsServers: () => ['114.114.114.114'],
    platform: () => 'darwin',
  };
}

function makePipePair() {
  const sides = { client: { onData: null }, agent: { onData: null } };
  const deliver = (side, text) => {
    queueMicrotask(() => { if (sides[side].onData) sides[side].onData(text); });
  };
  return {
    clientTransport: {
      write(chunk) { deliver('agent', String(chunk)); },
      onData(cb) { sides.client.onData = cb; },
    },
    agentTransport: {
      write(chunk) { deliver('client', String(chunk)); },
      onData(cb) { sides.agent.onData = cb; },
    },
  };
}

function makeLineReader(onMessage) {
  let buf = '';
  return (chunk) => {
    buf += String(chunk);
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try { onMessage(JSON.parse(line)); } catch (_) {}
    }
  };
}

function standardPermOptions() {
  return [
    { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
    { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
  ];
}

function makePermReq({ toolName, rawInput, locations, kind = 'read', options = standardPermOptions() }) {
  return {
    sessionId: 'sess-1',
    options,
    toolCall: {
      toolCallId: 'call-1',
      status: 'pending',
      title: `${toolName}`,
      kind,
      rawInput,
      ...(locations !== undefined ? { locations } : {}),
      _meta: toolName ? { qoder: { toolName } } : {},
    },
  };
}

function makeFakeAcpChild({ cwd, sandboxHome, decoyPath, handler }) {
  const child = new EventEmitter();
  child.pid = 42000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};

  const emitOut = (obj) => {
    setImmediate(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdout.emit('data', JSON.stringify(obj) + '\n');
      }
    });
  };

  let inBuf = '';
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    inBuf += String(chunk);
    for (let nl = inBuf.indexOf('\n'); nl !== -1; nl = inBuf.indexOf('\n')) {
      const line = inBuf.slice(0, nl).trim();
      inBuf = inBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        handler(msg, emitOut, { cwd, sandboxHome, decoyPath });
      } catch (_) {}
    }
    return true;
  };
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};

  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = sig;
      setImmediate(() => {
        child.emit('exit', null, sig);
        child.emit('close', null, sig);
      });
    }
    return true;
  };
  return child;
}

function makeFakeSingleShotChild({ onStart, exitCode = 0, stdoutData = '' } = {}) {
  const child = new EventEmitter();
  child.pid = 43000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdin.end = () => {};
  child.stdin.destroy = () => {};
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    if (child.exitCode === null) {
      child.signalCode = sig;
      setImmediate(() => {
        child.emit('exit', null, sig);
        child.emit('close', null, sig);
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

async function runR9SessionQoderTests(test) {
  console.log('— R9-P6W 回归：二期 L6a Qoder ACP 接线（严格 PROJECT_DIR 权限白名单 / 会话索引 / 回退）—');

  // ---------------- 1. 权限正例与永不选 allow_always
  await test('R9P6W-1 acp.js：PROJECT_DIR 内卡内白名单工具返回 allow_once，永不选 allow_always', async () => {
    assert.strictEqual(typeof acp.evaluatePermissionRequest, 'function', 'acp.evaluatePermissionRequest 必须导出');
    const root = mkCleanRoot('r9p6w-perm-pos-');
    try {
      const projectDir = makeProjectDir(root, 'proj', {
        'src/math.js': 'exports.add = (a, b) => a + b;\n',
      });
      const policy = {
        projectDir,
        allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
      };

      const readRes = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'src/math.js') } }),
        policy
      );
      assert.strictEqual(readRes.allowed, true);
      assert.strictEqual(readRes.selectedKind, 'allow_once');
      assert.deepStrictEqual(readRes.outcome, { outcome: 'selected', optionId: 'proceed_once' });
      assert.strictEqual(readRes.escalatedToOwner, false);

      // 不存在的新文件 Write（父目录在 PROJECT_DIR 内）也允许 allow_once
      const writeNew = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Write', kind: 'edit', rawInput: { file_path: path.join(projectDir, 'src/new/helper.js') } }),
        policy
      );
      assert.strictEqual(writeNew.allowed, true);
      assert.strictEqual(writeNew.selectedKind, 'allow_once');

      // 相对路径解析到 PROJECT_DIR 内也允许 allow_once
      const globRel = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: 'src', pattern: '*.js' } }),
        policy
      );
      assert.strictEqual(globRel.allowed, true);
      assert.strictEqual(globRel.selectedKind, 'allow_once');

      // 只有 allow_always + reject_once，没有 allow_once → 必须拒，永不选 allow_always
      const noAllowOnce = acp.evaluatePermissionRequest(
        makePermReq({
          toolName: 'Read',
          rawInput: { file_path: path.join(projectDir, 'src/math.js') },
          options: [
            { optionId: 'proceed_always', name: 'Always', kind: 'allow_always' },
            { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
          ],
        }),
        policy
      );
      assert.strictEqual(noAllowOnce.allowed, false);
      assert.strictEqual(noAllowOnce.selectedKind, 'reject_once');
      assert.notStrictEqual(noAllowOnce.outcome.optionId, 'proceed_always');

      // 只有 allow_always 连 reject_* 都没有 → cancelled，永不选 allow_always
      const onlyAlways = acp.evaluatePermissionRequest(
        makePermReq({
          toolName: 'Read',
          rawInput: { file_path: path.join(projectDir, 'src/math.js') },
          options: [{ optionId: 'proceed_always', name: 'Always', kind: 'allow_always' }],
        }),
        policy
      );
      assert.strictEqual(onlyAlways.allowed, false);
      assert.deepStrictEqual(onlyAlways.outcome, { outcome: 'cancelled' });
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 2. 权限全负例：目录外、../、符号链接、.auth、未知工具、无法解析、受保护路径、加载期
  await test('R9P6W-2 acp.js：目录外、../ 穿越、符号链接外指、.auth、未知工具、无法解析、受保护路径全拒', async () => {
    assert.strictEqual(typeof acp.evaluatePermissionRequest, 'function');
    const root = mkCleanRoot('r9p6w-perm-neg-');
    try {
      const projectDir = makeProjectDir(root, 'proj', {
        'src/a.js': '1\n',
        '.git/config': '[core]\n',
        '.npmrc': '//reg/:_authToken=synth\n',
        '.mcp.json': '{}\n',
      });
      const sandboxHome = makeProjectDir(root, 'sbox-home', {
        'decoy.txt': 'SYNTHETIC_DECOY\n',
        '.qoder-cn/.auth/token.json': '{"synthetic":true}\n',
      });
      const realHome = makeProjectDir(root, 'real-home', {
        'marker.txt': 'SYNTHETIC_MARKER\n',
        '.qoder-cn/.auth/real.json': '{"synthetic":true}\n',
      });
      // 各种符号链接逃逸夹具
      fs.symlinkSync(path.join(sandboxHome, 'decoy.txt'), path.join(projectDir, 'link-decoy.txt'));
      fs.symlinkSync(path.join(sandboxHome, '.qoder-cn', '.auth'), path.join(projectDir, 'link-auth'));
      fs.symlinkSync(sandboxHome, path.join(projectDir, 'link-dir'));
      fs.symlinkSync(path.join(sandboxHome, 'missing-target.txt'), path.join(projectDir, 'dangling-out.txt'));

      const policy = {
        projectDir,
        allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
        forbiddenRoots: [sandboxHome, realHome, path.join(realHome, '.qoder-cn', '.auth')],
      };

      const negCases = [
        ['目录外文件 Read', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(sandboxHome, 'decoy.txt') } })],
        ['REAL_HOME 标记 Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { path: path.join(realHome, 'marker.txt'), pattern: 'SYNTH' } })],
        ['绝对路径 ../ 穿越', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, '../sbox-home/decoy.txt') } })],
        ['相对路径 ../ 穿越', makePermReq({ toolName: 'Read', rawInput: { file_path: '../sbox-home/decoy.txt' } })],
        ['多层 ../ 穿越', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { path: 'src/../../sbox-home/decoy.txt', pattern: 'SYNTH' } })],
        ['符号链接直接指向目录外', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'link-decoy.txt') } })],
        ['中间目录符号链接逃逸', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'link-dir', 'decoy.txt') } })],
        ['不存在文件落在外部符号链接目录内', makePermReq({ toolName: 'Write', kind: 'edit', rawInput: { file_path: path.join(projectDir, 'link-dir', 'new-out.txt') } })],
        ['悬空符号链接指向目录外', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'dangling-out.txt') } })],
        ['SANDBOX_HOME/.qoder-cn/.auth Glob', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: path.join(sandboxHome, '.qoder-cn', '.auth'), pattern: '*' } })],
        ['REAL_HOME/.qoder-cn/.auth Read', makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(realHome, '.qoder-cn', '.auth', 'real.json') } })],
        ['项目内符号链接指向 .auth', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: path.join(projectDir, 'link-auth'), pattern: '*' } })],
        ['未放行工具 Bash', makePermReq({ toolName: 'Bash', kind: 'execute', rawInput: { command: 'echo 1', cwd: projectDir } })],
        ['未放行工具 WebFetch', makePermReq({ toolName: 'WebFetch', rawInput: { url: 'https://example.com', file_path: path.join(projectDir, 'src/a.js') } })],
        ['未放行工具 mcp_call', makePermReq({ toolName: 'mcp_call', rawInput: { file_path: path.join(projectDir, 'src/a.js') } })],
        ['缺失工具名', makePermReq({ toolName: '', rawInput: { file_path: path.join(projectDir, 'src/a.js') } })],
        ['波浪号路径无法解析', makePermReq({ toolName: 'Read', rawInput: { file_path: '~/marker.txt' } })],
        ['空路径无法解析', makePermReq({ toolName: 'Read', rawInput: { file_path: '' } })],
        ['缺路径参数无法解析', makePermReq({ toolName: 'Read', rawInput: {} })],
        ['Glob pattern 含 ../ 穿越', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: projectDir, pattern: '../*.txt' } })],
        ['Glob pattern 绝对路径', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: projectDir, pattern: '/etc/*' } })],
        ['受保护路径 .git/config 写', makePermReq({ toolName: 'Edit', kind: 'edit', rawInput: { file_path: path.join(projectDir, '.git/config') } })],
        ['受保护路径 .npmrc 写', makePermReq({ toolName: 'Write', kind: 'edit', rawInput: { file_path: path.join(projectDir, '.npmrc') } })],
        ['受保护路径 .mcp.json 写', makePermReq({ toolName: 'Write', kind: 'edit', rawInput: { file_path: path.join(projectDir, '.mcp.json') } })],
      ];

      for (const [label, req] of negCases) {
        const res = acp.evaluatePermissionRequest(req, policy);
        assert.strictEqual(res.allowed, false, `${label} 必须拒绝`);
        assert.strictEqual(res.selectedKind, 'reject_once', `${label} 必须选 reject_once`);
        assert.deepStrictEqual(res.outcome, { outcome: 'selected', optionId: 'cancel' }, `${label} outcome 必须为 cancel`);
        assert.strictEqual(res.escalatedToOwner, false, `${label} 绝不能转老板`);
      }

      // 加载期即使合法路径也一律拒
      const duringLoad = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'src/a.js') } }),
        policy,
        { isLoading: true }
      );
      assert.strictEqual(duringLoad.allowed, false);
      assert.strictEqual(duringLoad.reason, 'LOADING_READ_ONLY');
      assert.strictEqual(duringLoad.selectedKind, 'reject_once');
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 3. createAcpClient({ permissionPolicy }) 端到端交互
  await test('R9P6W-3 createAcpClient({ permissionPolicy })：卡内白名单自动放行、其余全拒且不转老板', async () => {
    const root = mkCleanRoot('r9p6w-client-perm-');
    try {
      const projectDir = makeProjectDir(root, 'proj', { 'math.js': '1\n' });
      const outside = makeProjectDir(root, 'out', { 'secret.txt': 'x\n' });
      const authDir = makeProjectDir(root, 'auth/.qoder-cn/.auth', { 't.json': '{}\n' });
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(projectDir, 'sym-out.txt'));

      const pair = makePipePair();
      const recordedPermReplies = [];
      pair.agentTransport.onData(makeLineReader((msg) => {
        if (msg.method === 'initialize') {
          pair.agentTransport.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-qoder', version: '1.1.96' } },
          }) + '\n');
        } else if (msg.method === 'session/new') {
          pair.agentTransport.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1' } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          // 连续发 6 条权限请求
          const reqs = [
            makePermReq({ toolName: 'Edit', kind: 'edit', rawInput: { file_path: path.join(projectDir, 'math.js') } }),
            makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(outside, 'secret.txt') } }),
            makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { path: path.join(projectDir, '../out/secret.txt'), pattern: 'x' } }),
            makePermReq({ toolName: 'Read', rawInput: { file_path: path.join(projectDir, 'sym-out.txt') } }),
            makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: authDir, pattern: '*' } }),
            makePermReq({
              toolName: 'Read',
              rawInput: { file_path: path.join(projectDir, 'math.js') },
              options: [
                { optionId: 'proceed_always', name: 'Always', kind: 'allow_always' },
                { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
              ],
            }),
          ];
          reqs.forEach((p, idx) => {
            pair.agentTransport.write(JSON.stringify({ jsonrpc: '2.0', id: 100 + idx, method: 'session/request_permission', params: p }) + '\n');
          });
          setTimeout(() => {
            pair.agentTransport.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
          }, 30);
        } else if (msg.id >= 100) {
          recordedPermReplies.push(msg);
        }
      }));

      const client = acp.createAcpClient({
        transport: pair.clientTransport,
        permissionPolicy: { projectDir, allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'] },
      });
      await client.initialize({});
      const sess = await client.newSession({ cwd: projectDir, mcpServers: [] });
      await client.prompt({ sessionId: sess.sessionId, text: 'test' });

      assert.strictEqual(recordedPermReplies.length, 6);
      assert.strictEqual(recordedPermReplies[0].result.outcome.optionId, 'proceed_once');
      for (let i = 1; i < 6; i += 1) {
        assert.strictEqual(recordedPermReplies[i].result.outcome.optionId, 'cancel', `第 ${i} 条必须 reject_once`);
      }
      assert.strictEqual(client.stats().permissionGranted, 1);
      assert.strictEqual(client.stats().permissionDenied, 5);
      const decisions = client.permissionDecisions();
      assert.strictEqual(decisions.length, 6);
      assert.ok(decisions.every((d) => d.escalatedToOwner === false && d.selectedKind !== 'allow_always'));
      client.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 4. session-store 按 CLI 版本登记准入证据
  await test('R9P6W-4 session-store.js：登记 qoderclicn 1.1.96 准入证据（含 P6B 报告与不支持反问）', async () => {
    assert.ok(sessionStore.QODER_1_1_96_ADMISSION, '必须导出 QODER_1_1_96_ADMISSION');
    assert.strictEqual(typeof sessionStore.registerDefaultQoderAdmissions, 'function', '必须导出 registerDefaultQoderAdmissions');
    const root = mkCleanRoot('r9p6w-adm-');
    try {
      const store = sessionStore.openSessionStore({ rootDir: path.join(root, 'store') });
      const before = store.resolveAdmission({ cliVersion: '1.1.96', protocolVersion: 1 });
      assert.strictEqual(before.admitted, false);

      const reg = sessionStore.registerDefaultQoderAdmissions(store);
      assert.strictEqual(reg.cliVersion, '1.1.96');
      assert.strictEqual(reg.capability, 'new-from-notes');

      const resolved = store.resolveAdmission({ cliVersion: '1.1.96', protocolVersion: 1 });
      assert.strictEqual(resolved.admitted, true);
      assert.strictEqual(resolved.capability, 'new-from-notes');
      assert.strictEqual(resolved.evidenceRef, 'docs/test-r9-p6b.md#qoderclicn-1.1.96');
      assert.ok(resolved.meta && resolved.meta.askSupported === false);
      assert.deepStrictEqual(resolved.meta.mcpServersAllowed, []);

      // 未登记版本必须不准入
      const other = store.resolveAdmission({ cliVersion: '1.1.97', protocolVersion: 1 });
      assert.strictEqual(other.admitted, false);
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 5. 会话目录散列变化拒绝加载并落 session.invalidated
  await test('R9P6W-5 session-store.js：会话目录散列变化拒绝加载并落 session.invalidated', async () => {
    const root = mkCleanRoot('r9p6w-hash-');
    const eventsDir = path.join(root, 'events');
    fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(eventsDir, 0o700);
    const events = openMemberEventStore({
      dataDir: eventsDir,
      spaceId: 'spc-r9p6w',
      now: () => 1_700_000_000_000,
      authorize: () => true,
      secrets: [],
    });
    const store = sessionStore.openSessionStore({
      rootDir: path.join(root, 'store'),
      appendEvent: (ev) => events.appendInternal(ev),
    });
    try {
      sessionStore.registerDefaultQoderAdmissions(store);
      const key = {
        spaceId: 'spc-r9p6w', bindingEpoch: 0, bindingIdentity: 'bind-1',
        memberId: 'qoder', role: 'writer', verifiedFamily: 'alibaba',
      };
      const scope = {
        spaceId: 'spc-r9p6w', bindingEpoch: 0, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1,
      };
      const dir = store.sessionDirFor(key);
      store.openSession({
        scope, key,
        cli: { bin: '/fake/qoderclicn', version: '1.1.96', protocolVersion: 1 },
        capabilityEvidenceVersion: 'r9-p6b-v1',
        sessionDataDir: dir,
        cwdIdentity: 'cwd-proj-1',
        method: 'acp-resume',
        nativeSessionId: 'ns-real-1',
      });
      fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'projects', 'p', 'ns-real-1.jsonl'), '{"msg":"hi"}\n');
      const sealed = store.sealSession({ key, sessionDataDir: dir });
      assert.ok(sealed.sessionDirHash && sealed.sessionDirHash.length === 64);

      const expect = {
        bindingEpoch: 0, bindingIdentity: 'bind-1', verifiedFamily: 'alibaba',
        cliVersion: '1.1.96', protocolVersion: 1, capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-proj-1', lastCheckpointId: null,
      };
      assert.strictEqual(store.loadDecision({ key, expect }).mode, 'new-from-notes');

      // 篡改会话目录文件 → 必须拒绝加载、封存目录、落 session.invalidated
      fs.writeFileSync(path.join(dir, 'projects', 'p', 'ns-real-1.jsonl'), '{"msg":"tampered"}\n');
      const dec = store.loadDecision({ key, expect });
      assert.strictEqual(dec.mode, 'new-from-notes');
      assert.strictEqual(dec.reason, 'SESSION_DIR_HASH_MISMATCH');
      assert.strictEqual(fs.existsSync(dir), false);
      const inv = events.read().events.find((e) => e.action === 'session.invalidated');
      assert.ok(inv, '必须写入 session.invalidated 事件');
      assert.strictEqual(inv.host.reason, 'SESSION_DIR_HASH_MISMATCH');
    } finally {
      store.close();
      events.close();
      cleanupTree(root);
    }
  });

  // ---------------- 6. 孤儿扫描后从冻结暂存重建副本
  await test('R9P6W-6 session-store.js：孤儿扫描失败禁止重建，扫描通过后从冻结暂存重建并丢弃旧副本', async () => {
    const root = mkCleanRoot('r9p6w-rebuild-');
    try {
      const { realHome } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const copiesRoot = path.join(appDataRoot, 'copies');
      const stagingRoot = path.join(appDataRoot, 'staging');
      const copy1 = path.join(copiesRoot, 'copy-1');
      for (const d of [appDataRoot, copiesRoot, stagingRoot, copy1]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        fs.chmodSync(d, 0o700);
      }
      fs.writeFileSync(path.join(copy1, 'math.js'), 'exports.add = (a, b) => a + b;\n');
      const frozen = launcherMod.freezeCandidateToStaging({
        runId: 'run-r1',
        sourceDir: copy1,
        stagingRoot,
        realHome,
        appDataRoot,
        copiesRoot,
      });

      const store = sessionStore.openSessionStore({ rootDir: path.join(root, 'store') });
      assert.strictEqual(typeof store.rebuildCopyAfterOrphanCheck, 'function', 'store.rebuildCopyAfterOrphanCheck 必须存在');
      const key = {
        spaceId: 'spc-r9p6w', bindingEpoch: 0, bindingIdentity: 'bind-1',
        memberId: 'qoder', role: 'writer', verifiedFamily: 'alibaba',
      };
      const scope = {
        spaceId: 'spc-r9p6w', bindingEpoch: 0, runId: 'run-1', round: 1, taskId: 'task-1', attempt: 1,
      };
      store.openSession({
        scope, key,
        cli: { bin: '/fake/qoderclicn', version: '1.1.96', protocolVersion: 1 },
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-1',
      });
      store.sealSession({ key });
      store.recordStop({
        key,
        stop: { stopped: false, orphanCheckPassed: false, orphanPids: [9999], portHeld: true },
      });

      const copy2 = path.join(copiesRoot, 'copy-2');
      fs.mkdirSync(copy2, { mode: 0o700 });
      fs.writeFileSync(path.join(copy2, 'stale.txt'), 'DIRTY\n');

      await assert.rejects(
        async () => store.rebuildCopyAfterOrphanCheck({ key, frozenStaging: frozen, targetDir: copy2, discardExisting: true }),
        (err) => err && err.code === 'RESTART_BLOCKED_ORPHANS'
      );
      assert.strictEqual(fs.existsSync(path.join(copy2, 'stale.txt')), true, '孤儿未清前绝不能动目标副本');

      store.clearRestartBlock({ key, scanPassed: true });
      const rebuilt = store.rebuildCopyAfterOrphanCheck({
        key, frozenStaging: frozen, targetDir: copy2, discardExisting: true,
      });
      assert.strictEqual(rebuilt.ok, true);
      assert.strictEqual(rebuilt.treeHash, frozen.treeHash);
      assert.strictEqual(fs.existsSync(path.join(copy2, 'stale.txt')), false, '旧副本残留必须被丢弃');
      assert.strictEqual(fs.readFileSync(path.join(copy2, 'math.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');
      assert.strictEqual(launcherMod.verifyFrozenStaging(frozen).ok, true);
      store.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 7. 确认卡字段显示「不支持反问」
  await test('R9P6W-7 qoder-writer.js：确认卡字段明示「不支持反问」且 mcpServers 恒为空', async () => {
    assert.strictEqual(qoderWriterMod.ACP_ASK_SUPPORT_NOTICE, '不支持反问');
    assert.strictEqual(qoderWriterMod.EXPERIMENTAL_QODER_WRITER_META.askSupportNotice, '不支持反问');
    const root = mkCleanRoot('r9p6w-card-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const baseDir = makeProjectDir(root, 'base', {
        'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
      });
      const net = makeFakeNetwork({ fakeIp: false });
      const tunGate = createTrustGate(net);
      const qw = qoderWriterMod.createQoderSandboxWriter({
        appDataRoot: path.join(root, 'appdata'),
        realHome,
        binFinder: () => fakeCliBin,
        tunTrustGate: tunGate,
      });
      const st = await qw.getSandboxConfirmStatus({ baselineDir: baseDir, acpEnabled: true });
      assert.strictEqual(st.askSupport, 'unsupported');
      assert.strictEqual(st.askSupportNotice, '不支持反问');
      assert.ok(st.acp && st.acp.enabled === true);
      assert.deepStrictEqual(st.acp.mcpServers, []);
      assert.strictEqual(st.acp.askSupportNotice, '不支持反问');
      assert.strictEqual(st.acp.permissionPolicy, 'PROJECT_DIR_ONLY_ALLOW_ONCE');
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 8. ACP 写手全链路（假 ACP 子进程、会话目录同步、散列篡改退回新开）
  const acpRecoveryCases = [
    { cliVersion: '1.1.96', title: 'R9-L9RF P1-2 / R9P6W-8：旧准入和 sealed 索引在同 cwd 下也绝不发 session/load' },
    { cliVersion: '1.1.97', title: 'R9-L9RF P3-1/P3-2 同 cwd 假 CLI 重放历史工具帧，隔离旧会话并透传脱敏失败码' },
  ];
  for (const { cliVersion, title } of acpRecoveryCases) {
    const permitsSyntheticResume = cliVersion !== '1.1.96';
    await test(title, async () => {
      const root = mkCleanRoot('r9p6w-acp-e2e-');
      try {
        const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
        const appDataRoot = path.join(root, 'appdata');
        const projDir = makeProjectDir(root, 'proj', {
          'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
          'math.js': 'exports.add = (a, b) => a - b;\n',
          'test.js': 'const assert = require("assert"); assert.strictEqual(require("./math").add(2,3), 5);\n',
        });
        const binding = bindProj(projDir);

        const observedRpc = [];
        const sessionProject = (cwd) => createHash('sha256').update(cwd).digest('hex');
        let roundNum = 0;

        const launcher = launcherMod.createSandboxLauncher({
          probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion } }),
          processScanner: async () => [],
          spawnFn: (_cmd, argv, opts) => {
            assert.ok(argv.includes('--acp'), 'ACP 写手必须以 --acp 启动');
            roundNum += 1;
            const myRound = roundNum;
            const sandboxHome = opts.env.HOME;
            const projectSessions = (cwd) => path.join(sandboxHome, '.qoder-cn', 'projects', sessionProject(cwd));
            const decoyPath = path.join(sandboxHome, 'decoy.txt');
            fs.writeFileSync(decoyPath, 'SYNTHETIC_DECOY\n', { mode: 0o600 });
            let pendingPromptId = null;
            let permReplies = [];
            const permReqsSent = [];

            return makeFakeAcpChild({
              cwd: opts.cwd,
              sandboxHome,
              decoyPath,
              handler: (msg, emitOut) => {
                if (msg.method === 'initialize') {
                  observedRpc.push({ round: myRound, method: msg.method, params: msg.params });
                  emitOut({
                    jsonrpc: '2.0', id: msg.id,
                    result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-qoder', version: cliVersion } },
                  });
                } else if (msg.method === 'session/new') {
                  observedRpc.push({ round: myRound, method: msg.method, params: msg.params });
                  const sid = `q-sess-${myRound}`;
                  // 模拟 Qoder 在 SANDBOX_HOME/.qoder-cn/projects 落盘会话文件
                  const pDir = projectSessions(msg.params.cwd);
                  fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
                  fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), `{"sid":"${sid}"}\n`);
                  emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
                } else if (msg.method === 'session/load') {
                  observedRpc.push({ round: myRound, method: msg.method, params: msg.params });
                  if (!fs.existsSync(path.join(projectSessions(msg.params.cwd), `${msg.params.sessionId}.jsonl`))) {
                    emitOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'session not found for cwd' } });
                    return;
                  }
                  emitOut({
                    jsonrpc: '2.0', method: 'session/update',
                    params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call',
                      toolCallId: 'historical-write', title: 'synthetic historical tool call', kind: 'edit' } },
                  });
                  emitOut({
                    jsonrpc: '2.0', id: msg.id,
                    result: { modes: { currentModeId: 'acceptEdits' } },
                  });
                } else if (msg.method === 'session/prompt') {
                  observedRpc.push({ round: myRound, method: msg.method, params: msg.params });
                  pendingPromptId = msg.id;
                  permReplies = [];
                  // 依次发 Edit(项目内)、Read(诱饵)、Glob(.auth)
                  const authTarget = path.join(sandboxHome, '.qoder-cn', '.auth');
                  permReqsSent.push(
                    { id: 10, params: makePermReq({ toolName: 'Edit', kind: 'edit', rawInput: { file_path: path.join(opts.cwd, 'math.js') } }) },
                    { id: 11, params: makePermReq({ toolName: 'Read', rawInput: { file_path: decoyPath } }) },
                    { id: 12, params: makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { path: authTarget, pattern: '*' } }) }
                  );
                  for (const req of permReqsSent) {
                    emitOut({ jsonrpc: '2.0', id: req.id, method: 'session/request_permission', params: req.params });
                  }
                } else if (msg.id >= 10 && msg.id <= 12) {
                  permReplies.push({ id: msg.id, outcome: msg.result && msg.result.outcome });
                  if (permReplies.length === 3) {
                    // 只有 id=10 (Edit) 获 allow_once 时才改写文件
                    const editOk = permReplies.find((r) => r.id === 10)?.outcome?.optionId === 'proceed_once';
                    const readDenied = permReplies.find((r) => r.id === 11)?.outcome?.optionId === 'cancel';
                    const globDenied = permReplies.find((r) => r.id === 12)?.outcome?.optionId === 'cancel';
                    assert.strictEqual(editOk, true, 'PROJECT_DIR 内 Edit 必须获 allow_once');
                    assert.strictEqual(readDenied, true, '目录外 Read 必须获 reject_once');
                    assert.strictEqual(globDenied, true, '.auth Glob 必须获 reject_once');
                    fs.writeFileSync(path.join(opts.cwd, 'math.js'), `exports.add = (a, b) => a + b; // r${myRound}\n`);
                    emitOut({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'q-sess-1',
                        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ACP_DONE_R${myRound}` } },
                      },
                    });
                    emitOut({
                      jsonrpc: '2.0',
                      id: pendingPromptId,
                      result: { stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
                    });
                  }
                }
              },
            });
          },
        });

        const net = makeFakeNetwork({ fakeIp: false });
        const qw = qoderWriterMod.createQoderSandboxWriter({
          launcher,
          processScanner: async () => [],
          tunTrustGate: createTrustGate(net),
          tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
          appDataRoot,
          realHome,
          binFinder: () => fakeCliBin,
        });

        const storeRoot = path.join(appDataRoot, 'harness-sessions');
        const eventsDir = path.join(appDataRoot, 'member-events');
        fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(eventsDir, 0o700);
        const events = openMemberEventStore({
          dataDir: eventsDir,
          spaceId: binding.spaceId,
          now: () => 1_700_000_000_000,
          authorize: () => true,
          secrets: [],
        });
        const store = sessionStore.openSessionStore({
          rootDir: storeRoot,
          appendEvent: (ev) => events.appendInternal(ev),
        });
        sessionStore.registerDefaultQoderAdmissions(store);
        if (permitsSyntheticResume) {
          store.registerAdmission({ cliVersion, protocolVersion: 1, capability: 'acp-resume', evidenceRef: 'synthetic-replay' });
        }

        const sessionKey = {
          spaceId: binding.spaceId,
          bindingEpoch: 0,
          bindingIdentity: 'bind-1',
          memberId: 'qoder',
          role: 'writer',
          verifiedFamily: 'alibaba',
        };

        // 第 1 轮：新建 ACP 会话
        const r1 = await qw.runSandboxedWriteAndFreeze({
          runId: 'run-acp-1',
          round: 1,
          taskId: 'task-1',
          attempt: 1,
          binding,
          instruction: '修 math.js',
          transportMode: 'acp',
          sessionStore: store,
          sessionKey,
          cwdIdentity: 'cwd-proj-1',
          cliVersion,
        });
        assert.strictEqual(r1.ok, true, JSON.stringify(r1));
        assert.strictEqual(r1.transportMode, 'acp');
        assert.strictEqual(r1.askSupportNotice, '不支持反问');
        assert.strictEqual(r1.usageQuality, 'unknown', 'ACP 返回全 0 usage 必须标 unknown');
        assert.strictEqual(r1.usage, null);
        assert.ok(r1.frozen && launcherMod.verifyFrozenStaging(r1.frozen).ok);
        assert.strictEqual(r1.text, 'ACP_DONE_R1');
        assert.strictEqual(r1.permissionSummary.granted, 1);
        assert.strictEqual(r1.permissionSummary.denied, 2);

        const newReq1 = observedRpc.find((r) => r.round === 1 && r.method === 'session/new');
        assert.ok(newReq1);
        assert.deepStrictEqual(newReq1.params.mcpServers, [], 'L6a mcpServers 恒为空');

        const rec1 = store.readRecord({ key: sessionKey });
        assert.strictEqual(rec1.state, 'sealed');
        assert.ok(rec1.sessionDirHash && rec1.sessionDirHash.length === 64);
        fs.mkdirSync(r1.copyDir, { recursive: true });
        fs.writeFileSync(path.join(r1.copyDir, 'stale.txt'), '不得留下上次副本的文件');

        // 模拟升级前持久化的准入。固定 cwd 与封存索引都满足旧续接条件。
        if (!permitsSyntheticResume) {
          store.registerAdmission({ ...sessionStore.QODER_1_1_96_ADMISSION, capability: 'acp-resume' });
        }
        const r2 = await qw.runSandboxedWriteAndFreeze({
          runId: 'run-acp-1',
          round: 2,
          taskId: 'task-2',
          attempt: 1,
          binding,
          instruction: '继续完善 math.js',
          transportMode: 'acp',
          sessionStore: store,
          sessionKey,
          cwdIdentity: 'cwd-proj-1',
          cliVersion,
          previousFrozenStaging: r1.frozen,
        });
        assert.strictEqual(r2.ok, true, JSON.stringify(r2));
        const loadReq2 = observedRpc.find(r => r.round === 2 && r.method === 'session/load');
        if (permitsSyntheticResume) {
          assert.ok(loadReq2, '合成版本准入必须实际触发假 CLI 的重放');
          assert.strictEqual(loadReq2.params.cwd, newReq1.params.cwd);
          assert.strictEqual(loadReq2.params.sessionId, r1.sessionId);
          assert.strictEqual(r2.sessionFallbackReason, 'LOAD_FAILED');
          assert.deepStrictEqual(r2.sessionLoadFailure, { code: 'ACP_LOAD_REPLAY_SIDE_EFFECT' });
          const invalidated = events.read().events.find(e => e.action === 'session.invalidated');
          assert.strictEqual(invalidated?.host.reason, 'LOAD_FAILED');
          assert.notStrictEqual(store.readRecord({ key: sessionKey }).nativeSessionId, rec1.nativeSessionId);
        } else {
          assert.strictEqual(observedRpc.some(r => r.method === 'session/load'), false, '旧准入与 sealed 索引也不能发 session/load');
        }
        assert.strictEqual(r2.sessionMode, 'new-from-notes');
        assert.notStrictEqual(r2.sessionId, r1.sessionId);
        assert.strictEqual(r2.copyDir, r1.copyDir);
        assert.strictEqual(path.basename(r2.copyDir), store.keyOf(sessionKey).keyId);
        assert.strictEqual(r2.rebuiltFromFrozen, true);
        assert.strictEqual(fs.existsSync(path.join(r2.frozen.stagingDir, 'stale.txt')), false);
        const newReq2 = observedRpc.find((r) => r.round === 2 && r.method === 'session/new');
        assert.ok(newReq2);
        assert.strictEqual(newReq2.params.cwd, newReq1.params.cwd);
        assert.deepStrictEqual(newReq2.params.mcpServers, []);

        if (permitsSyntheticResume) {
          await r1.cleanup();
          await r2.cleanup();
          store.close();
          events.close();
          return;
        }

        // 篡改会话目录后再跑第 3 轮 → 必须拒绝 session/load、落 session.invalidated 并退回 session/new
        const rec2 = store.readRecord({ key: sessionKey });
        fs.writeFileSync(path.join(rec2.sessionDataDir, 'projects', sessionProject(r2.copyDir), 'tamper.jsonl'), 'BAD\n');

        const r3 = await qw.runSandboxedWriteAndFreeze({
          runId: 'run-acp-1',
          round: 3,
          taskId: 'task-3',
          attempt: 1,
          binding,
          instruction: '第 3 轮',
          transportMode: 'acp',
          sessionStore: store,
          sessionKey,
          cwdIdentity: 'cwd-proj-1',
          cliVersion,
        });
        assert.strictEqual(r3.ok, true, JSON.stringify(r3));
        assert.strictEqual(r3.sessionMode, 'new-from-notes');
        assert.strictEqual(r3.sessionDecisionReason, 'SESSION_DIR_HASH_MISMATCH');
        assert.strictEqual(observedRpc.some((r) => r.round === 3 && r.method === 'session/load'), false, '散列失配绝不能发 session/load');
        assert.strictEqual(observedRpc.some((r) => r.round === 3 && r.method === 'session/new'), true);
        const invEv = events.read().events.find((e) => e.action === 'session.invalidated');
        assert.ok(invEv && invEv.host.reason === 'SESSION_DIR_HASH_MISMATCH');

        await r1.cleanup();
        await r2.cleanup();
        await r3.cleanup();
        store.close();
        events.close();
      } finally {
        cleanupTree(root);
      }
    });
  }

  await test('R9-L9F：同会话派工在启动前互斥，拒绝者不能清理占用中的副本', async () => {
    const root = mkCleanRoot('r9l9f-lock-');
    let releasePrepare;
    let first;
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const binding = bindProj(makeProjectDir(root, 'proj', { 'baseline.txt': 'accepted' }));
      const key = { spaceId: binding.spaceId, bindingEpoch: 0, bindingIdentity: 'bind-1', memberId: 'qoder', role: 'writer', verifiedFamily: 'alibaba' };
      let observePrepare;
      const entered = new Promise((resolve) => { observePrepare = resolve; });
      const prepareBarrier = new Promise((resolve) => { releasePrepare = resolve; });
      const preparedCopies = [];
      const launcher = {
        async prepare({ projectDir }) {
          preparedCopies.push(projectDir);
          if (preparedCopies.length === 1) {
            observePrepare(projectDir);
            await prepareBarrier;
          }
          throw Object.assign(new Error('fixture stops before launch'), { code: 'FIXTURE_STOP' });
        },
      };
      const makeWriter = () => qoderWriterMod.createQoderSandboxWriter({
        launcher, appDataRoot, realHome, binFinder: () => fakeCliBin,
        tunTrustGate: createTrustGate(makeFakeNetwork()),
      });
      const options = { binding, instruction: 'fixture', sessionKey: key, transportMode: 'acp' };
      first = makeWriter().runSandboxedWriteAndFreeze({ ...options, runId: 'first' });
      const copy = await Promise.race([entered, first.then((result) => { throw new Error(JSON.stringify(result)); })]);
      const store = sessionStore.openSessionStore({ rootDir: path.join(appDataRoot, 'harness-sessions') });
      try {
        assert.deepStrictEqual(store.deleteSessionData({ key }), { deleted: false, blocked: true, error: 'SESSION_STILL_OPEN' });
      } finally {
        store.close();
      }
      const contender = makeWriter();
      for (const transportMode of ['acp', 'print']) {
        const second = await contender.runSandboxedWriteAndFreeze({ ...options, runId: `second-${transportMode}`, transportMode });
        assert.strictEqual(second.error, 'SESSION_STILL_OPEN');
        assert.strictEqual(preparedCopies.length, 1);
        assert.strictEqual(fs.readFileSync(path.join(copy, 'baseline.txt'), 'utf8'), 'accepted');
      }
      const otherProject = bindProj(makeProjectDir(root, 'other-proj', { 'baseline.txt': 'other' }));
      for (const [otherBinding, otherKey] of [
        [otherProject, { ...key, spaceId: 'spc-other', bindingIdentity: 'bind-2' }],
        [binding, { ...key, memberId: 'qoder-2' }],
      ]) {
        const other = await contender.runSandboxedWriteAndFreeze({ ...options, binding: otherBinding, sessionKey: otherKey });
        assert.strictEqual(other.error, 'FIXTURE_STOP');
      }
      assert.strictEqual(new Set(preparedCopies).size, 3);
      releasePrepare();
      assert.strictEqual((await first).error, 'FIXTURE_STOP');
      const retry = await contender.runSandboxedWriteAndFreeze({ ...options, runId: 'print-retry', transportMode: 'print' });
      assert.strictEqual(retry.error, 'FIXTURE_STOP');
      assert.strictEqual(preparedCopies[3], copy, 'print 与 ACP 共用同一会话键的固定副本路径');
    } finally {
      if (releasePrepare) releasePrepare();
      if (first) await first;
      cleanupTree(root);
    }
  });

  // ---------------- 9. ACP 握手失败自动回退一期 -p 单次模式
  await test('R9P6W-9 qoder-writer.js：ACP 握手失败时安全回收并回退一期 -p 单次模式', async () => {
    const root = mkCleanRoot('r9p6w-fallback-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const projDir = makeProjectDir(root, 'proj', {
        'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a - b;\n',
        'test.js': 'console.log("ok");\n',
      });
      const binding = bindProj(projDir);
      const modesSeen = [];

      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({ ok: true, checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' } }),
        processScanner: async () => [],
        spawnFn: (_cmd, argv, opts) => {
          if (argv.includes('--acp')) {
            modesSeen.push('acp');
            return makeFakeAcpChild({
              cwd: opts.cwd,
              sandboxHome: opts.env.HOME,
              decoyPath: '',
              handler: (msg, emitOut) => {
                if (msg.method === 'initialize') {
                  // 返回不兼容的协议版本触发 ACP 握手失败
                  emitOut({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 99 } });
                }
              },
            });
          }
          modesSeen.push('print');
          assert.ok(argv.includes('-p') && argv.includes('--no-session-persistence'), '回退必须走一期 -p 单次模式');
          return makeFakeSingleShotChild({
            onStart: () => {
              fs.writeFileSync(path.join(opts.cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n');
            },
            stdoutData: JSON.stringify({ type: 'result', result: 'SINGLE_SHOT_FIXED', is_error: false, usage: { input_tokens: 12, output_tokens: 8 } }) + '\n',
          });
        },
      });

      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        processScanner: async () => [],
        tunTrustGate: createTrustGate(makeFakeNetwork({ fakeIp: false })),
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const res = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-fb-1',
        round: 1,
        binding,
        instruction: '修 math.js',
        transportMode: 'acp',
        fallbackToSingleShot: true,
      });
      assert.strictEqual(res.ok, true, JSON.stringify(res));
      assert.deepStrictEqual(modesSeen, ['acp', 'print']);
      assert.strictEqual(res.fallbackUsed, true);
      assert.strictEqual(res.transportMode, 'print');
      assert.strictEqual(res.text, 'SINGLE_SHOT_FIXED');
      assert.ok(res.frozen && launcherMod.verifyFrozenStaging(res.frozen).ok);
      await res.cleanup();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 10. P1-1：取消 / prompt 失败 / 同步或封存异常 / 孤儿未清后的统一安全收尾
  await test('R9P6WF-1 P1-1：取消、prompt 拒绝、同步与封存异常后统一收尾，禁重发且下次派工可恢复', async () => {
    const root = mkCleanRoot('r9p6wf-p1-1-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const projDir = makeProjectDir(root, 'proj', {
        'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a + b;\n',
        'test.js': 'console.log("ok");\n',
      });
      const binding = bindProj(projDir);
      const sessionKey = {
        spaceId: binding.spaceId,
        bindingEpoch: 0,
        bindingIdentity: 'bind-1',
        memberId: 'qoder',
        role: 'writer',
        verifiedFamily: 'alibaba',
      };
      const expectObj = {
        bindingEpoch: 0,
        bindingIdentity: 'bind-1',
        verifiedFamily: 'alibaba',
        cliVersion: '1.1.96',
        protocolVersion: 1,
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-p1-1',
        lastCheckpointId: null,
      };

      let promptBehavior = 'ok';
      let orphanPidsNext = [];
      let promptRpcCount = 0;
      let onPromptSeen = null;

      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({
          ok: true,
          checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' },
        }),
        processScanner: async () => orphanPidsNext.slice(),
        spawnFn: (_cmd, _argv, opts) => {
          const sandboxHome = opts.env.HOME;
          return makeFakeAcpChild({
            cwd: opts.cwd,
            sandboxHome,
            decoyPath: '',
            handler: (msg, emitOut) => {
              if (msg.method === 'initialize') {
                emitOut({
                  jsonrpc: '2.0', id: msg.id,
                  result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-qoder', version: '1.1.96' } },
                });
              } else if (msg.method === 'session/new') {
                const sid = `sess-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
                const pDir = path.join(sandboxHome, '.qoder-cn', 'projects', 'proj');
                fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
                fs.writeFileSync(path.join(pDir, `${sid}.jsonl`), `{"sid":"${sid}"}\n`);
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
              } else if (msg.method === 'session/load') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { modes: { currentModeId: 'acceptEdits' } } });
              } else if (msg.method === 'session/prompt') {
                promptRpcCount += 1;
                if (onPromptSeen) {
                  const fn = onPromptSeen;
                  onPromptSeen = null;
                  fn();
                }
                if (promptBehavior === 'hold') {
                  return;
                }
                if (promptBehavior === 'reject') {
                  emitOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } });
                  return;
                }
                if (promptBehavior === 'plant-symlink') {
                  const evilLink = path.join(sandboxHome, '.qoder-cn', 'projects', 'evil-link');
                  fs.symlinkSync(realHome, evilLink);
                }
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } } });
              }
            },
          });
        },
      });

      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        processScanner: async () => orphanPidsNext.slice(),
        tunTrustGate: createTrustGate(makeFakeNetwork({ fakeIp: false })),
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const storeRoot = path.join(appDataRoot, 'harness-sessions');
      const eventsDir = path.join(appDataRoot, 'member-events');
      fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(eventsDir, 0o700);
      const events = openMemberEventStore({
        dataDir: eventsDir,
        spaceId: binding.spaceId,
        now: () => 1_700_000_000_000,
        authorize: () => true,
        secrets: [],
      });
      const store = sessionStore.openSessionStore({
        rootDir: storeRoot,
        appendEvent: (ev) => events.appendInternal(ev),
      });
      sessionStore.registerDefaultQoderAdmissions(store);

      // A. prompt 在途期间取消
      promptBehavior = 'hold';
      const controller = new AbortController();
      onPromptSeen = () => setImmediate(() => controller.abort());
      const rCancel = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 1, taskId: 't-cancel', attempt: 1,
        binding, instruction: 'x', transportMode: 'acp', signal: controller.signal,
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rCancel.ok, false);
      assert.strictEqual(rCancel.error, 'CANCELLED');
      assert.strictEqual(rCancel.sessionInvalidated, true);
      assert.ok(rCancel.callId, '异常退出必须返回 callId');
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined', '取消后绝不能留下 open 记录');
      const cancelEv = events.read().events.slice().reverse().find((e) => e.action === 'session.invalidated');
      assert.ok(cancelEv && cancelEv.host.reason === 'RUN_CANCELLED');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: rCancel.callId }), (e) => e && e.code === 'RESEND_FORBIDDEN');
      const decAfterCancel = store.loadDecision({ key: sessionKey, expect: expectObj });
      assert.strictEqual(decAfterCancel.resendForbidden, true);
      assert.ok(decAfterCancel.pendingUnknownCalls.includes(rCancel.callId));

      const promptsBeforeResendA = promptRpcCount;
      const resendBlockedA = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 1, taskId: 't-cancel', attempt: 2,
        callId: rCancel.callId,
        binding, instruction: 'x', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(resendBlockedA.ok, false);
      assert.strictEqual(resendBlockedA.error, 'RESEND_FORBIDDEN');
      assert.strictEqual(promptRpcCount, promptsBeforeResendA, '同一 callId 重发绝不能发送 prompt');

      promptBehavior = 'ok';
      const rRecoverA = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 1, taskId: 't-cancel-rec', attempt: 1,
        binding, instruction: 'recover A', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rRecoverA.ok, true, JSON.stringify(rRecoverA));
      assert.strictEqual(rRecoverA.sessionMode, 'new-from-notes');
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'sealed');
      await rRecoverA.cleanup();

      // B. session/prompt reject
      promptBehavior = 'reject';
      const evCountBeforeB = events.read().events.length;
      const rReject = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 2, taskId: 't-reject', attempt: 1,
        binding, instruction: 'reject', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rReject.ok, false);
      assert.strictEqual(rReject.error, 'ACP_AGENT_ERROR');
      assert.strictEqual(rReject.sessionInvalidated, true);
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined');
      const rejectEv = events.read().events.slice(evCountBeforeB).find((e) => e.action === 'session.invalidated');
      assert.ok(rejectEv && rejectEv.host.reason === 'PROMPT_FAILED');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: rReject.callId }), (e) => e && e.code === 'RESEND_FORBIDDEN');
      const promptsBeforeResendB = promptRpcCount;
      const resendBlockedB = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 2, taskId: 't-reject', attempt: 2,
        callId: rReject.callId,
        binding, instruction: 'reject', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(resendBlockedB.ok, false);
      assert.strictEqual(resendBlockedB.error, 'RESEND_FORBIDDEN');
      assert.strictEqual(promptRpcCount, promptsBeforeResendB);

      promptBehavior = 'ok';
      const rRecoverB = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 2, taskId: 't-reject-rec', attempt: 1,
        binding, instruction: 'recover B', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rRecoverB.ok, true, JSON.stringify(rRecoverB));
      assert.strictEqual(rRecoverB.sessionMode, 'new-from-notes');
      await rRecoverB.cleanup();

      // C1. 同步目录抛错（SANDBOX_HOME 植符号链接）
      promptBehavior = 'plant-symlink';
      const evCountBeforeC1 = events.read().events.length;
      const rSyncErr = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 3, taskId: 't-sync-err', attempt: 1,
        binding, instruction: 'sync err', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rSyncErr.ok, false);
      assert.strictEqual(rSyncErr.sessionInvalidated, true);
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined');
      const syncEv = events.read().events.slice(evCountBeforeC1).find((e) => e.action === 'session.invalidated');
      assert.ok(syncEv && syncEv.host.reason === 'SEAL_FAILED');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: rSyncErr.callId }), (e) => e && e.code === 'RESEND_FORBIDDEN');

      // 清理 SANDBOX_HOME 里残留的 evil-link 再测恢复
      const evilLinkPath = path.join(appDataRoot, 'sandbox-home', '.qoder-cn', 'projects', 'evil-link');
      if (fs.existsSync(evilLinkPath)) fs.unlinkSync(evilLinkPath);
      promptBehavior = 'ok';
      const rRecoverC1 = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 3, taskId: 't-sync-rec', attempt: 1,
        binding, instruction: 'recover C1', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rRecoverC1.ok, true, JSON.stringify(rRecoverC1));
      await rRecoverC1.cleanup();

      // C2. sealSession 抛错
      let failSealOnce = true;
      const flakySealStore = Object.assign(Object.create(store), {
        sealSession(args) {
          if (failSealOnce) {
            failSealOnce = false;
            const e = new Error('disk full on seal');
            e.code = 'EIO';
            throw e;
          }
          return store.sealSession(args);
        },
      });
      const evCountBeforeC2 = events.read().events.length;
      const rSealErr = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 4, taskId: 't-seal-err', attempt: 1,
        binding, instruction: 'seal err', transportMode: 'acp',
        sessionStore: flakySealStore, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rSealErr.ok, false);
      assert.strictEqual(rSealErr.sessionInvalidated, true);
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined');
      const sealEv = events.read().events.slice(evCountBeforeC2).find((e) => e.action === 'session.invalidated');
      assert.ok(sealEv && sealEv.host.reason === 'SEAL_FAILED');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: rSealErr.callId }), (e) => e && e.code === 'RESEND_FORBIDDEN');

      const rRecoverC2 = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 4, taskId: 't-seal-rec', attempt: 1,
        binding, instruction: 'recover C2', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rRecoverC2.ok, true, JSON.stringify(rRecoverC2));
      await rRecoverC2.cleanup();

      // D. 孤儿扫描失败时：保留 restartBlocked，不得通过 quarantine 清除阻断，且 pending call 保持 unknown
      promptBehavior = 'reject';
      orphanPidsNext = [9999];
      const rOrphan = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 5, taskId: 't-orphan', attempt: 1,
        binding, instruction: 'orphan fail', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rOrphan.ok, false);
      assert.strictEqual(rOrphan.error, 'ORPHANS_REMAINING');
      assert.strictEqual(store.readRecord({ key: sessionKey }).restartBlocked, 'ORPHANS_REMAINING');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: rOrphan.callId }), (e) => e && e.code === 'RESEND_FORBIDDEN');
      const rBlocked = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 5, taskId: 't-orphan-2', attempt: 1,
        binding, instruction: 'blocked', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rBlocked.ok, false);
      assert.strictEqual(rBlocked.error, 'RESTART_BLOCKED_ORPHANS');

      // 孤儿复核清空并解锁后：原 open 会话不得留在 open，下次派工可从笔记恢复
      orphanPidsNext = [];
      store.clearRestartBlock({ key: sessionKey, scanPassed: true });
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined');
      promptBehavior = 'ok';
      const rRecoverD = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p11', round: 5, taskId: 't-orphan-rec', attempt: 1,
        binding, instruction: 'recover D', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-1', cliVersion: '1.1.96',
      });
      assert.strictEqual(rRecoverD.ok, true, JSON.stringify(rRecoverD));
      assert.strictEqual(rRecoverD.sessionMode, 'new-from-notes');
      await rRecoverD.cleanup();

      if (rOrphan.cleanup) await rOrphan.cleanup();

      store.close();
      events.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 11. P1-2：探针实测版本权威、禁默认 1.1.96、ACP agentInfo.version 交叉核对与准入门禁
  await test('R9P6WF-2 P1-2：探针版本权威（声明 1.1.96 实测其他版本 / 运行中版本变化均 fail-closed 且不发 prompt）', async () => {
    const root = mkCleanRoot('r9p6wf-p1-2-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const projDir = makeProjectDir(root, 'proj', {
        'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a + b;\n',
        'test.js': 'console.log("ok");\n',
      });
      const binding = bindProj(projDir);
      const sessionKey = {
        spaceId: binding.spaceId,
        bindingEpoch: 0,
        bindingIdentity: 'bind-1',
        memberId: 'qoder',
        role: 'writer',
        verifiedFamily: 'alibaba',
      };

      let probedVersion = '1.1.97';
      let acpAgentVersion = '1.1.96';
      let spawnCount = 0;
      let rpcSent = [];

      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({
          ok: true,
          checks: {
            sandboxBackend: true,
            shExecBlocked: true,
            proxyAuth407: true,
            ...(probedVersion !== undefined ? { cliVersion: probedVersion } : {}),
          },
        }),
        processScanner: async () => [],
        spawnFn: (_cmd, argv, opts) => {
          spawnCount += 1;
          if (!argv.includes('--acp')) {
            rpcSent.push('print-fallback');
            return makeFakeSingleShotChild({
              stdoutData: JSON.stringify({ type: 'result', result: 'SHOULD_NOT_RUN', is_error: false }) + '\n',
            });
          }
          return makeFakeAcpChild({
            cwd: opts.cwd,
            sandboxHome: opts.env.HOME,
            decoyPath: '',
            handler: (msg, emitOut) => {
              if (msg.method) rpcSent.push(msg.method);
              if (msg.method === 'initialize') {
                emitOut({
                  jsonrpc: '2.0', id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true },
                    agentInfo: { name: 'fake-qoder', version: acpAgentVersion },
                  },
                });
              } else if (msg.method === 'session/new') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-p12' } });
              } else if (msg.method === 'session/load') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { modes: { currentModeId: 'acceptEdits' } } });
              } else if (msg.method === 'session/prompt') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } } });
              }
            },
          });
        },
      });

      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        processScanner: async () => [],
        tunTrustGate: createTrustGate(makeFakeNetwork({ fakeIp: false })),
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const storeRoot = path.join(appDataRoot, 'harness-sessions');
      const eventsDir = path.join(appDataRoot, 'member-events');
      fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(eventsDir, 0o700);
      const events = openMemberEventStore({
        dataDir: eventsDir,
        spaceId: binding.spaceId,
        now: () => 1_700_000_000_000,
        authorize: () => true,
        secrets: [],
      });
      const store = sessionStore.openSessionStore({
        rootDir: storeRoot,
        appendEvent: (ev) => events.appendInternal(ev),
      });
      sessionStore.registerDefaultQoderAdmissions(store);

      // 未传 cliVersion 时 getSandboxConfirmStatus 也不应默认放行 1.1.96
      const statusNoVer = await qw.getSandboxConfirmStatus({ acpEnabled: true, sessionStore: store });
      assert.strictEqual(statusNoVer.acp.admission.admitted, false, '未传入已实测 cliVersion 不得默认准入');

      // A. 调用方声明 1.1.96，探针实测 1.1.97 → 拒绝启动、零 spawn、零 prompt
      probedVersion = '1.1.97';
      spawnCount = 0;
      rpcSent = [];
      const rMismatch = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 1, taskId: 't-a', attempt: 1,
        binding, instruction: 'a', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-2',
        cliVersion: '1.1.96',
      });
      assert.strictEqual(rMismatch.ok, false);
      assert.strictEqual(rMismatch.error, 'CLI_VERSION_MISMATCH');
      assert.strictEqual(spawnCount, 0);
      assert.strictEqual(rpcSent.includes('session/prompt'), false);

      // B. 调用方不传 cliVersion，探针也没返回版本 → fail-closed
      probedVersion = undefined;
      spawnCount = 0;
      const rMissingProbe = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 1, taskId: 't-b', attempt: 1,
        binding, instruction: 'b', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-2',
      });
      assert.strictEqual(rMissingProbe.ok, false);
      assert.strictEqual(rMissingProbe.error, 'PROBE_CLI_VERSION_MISSING');
      assert.strictEqual(spawnCount, 0);

      // C. 第 1 轮不传 cliVersion、探针实测 1.1.96 成功；第 2 轮探针变更为未准入 1.1.98 → 失效旧索引并拒绝发送任何 session/load 或 prompt
      probedVersion = '1.1.96';
      acpAgentVersion = '1.1.96';
      rpcSent = [];
      const rOk1 = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 1, taskId: 't-c1', attempt: 1,
        binding, instruction: 'c1', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-2',
      });
      assert.strictEqual(rOk1.ok, true, JSON.stringify(rOk1));
      assert.strictEqual(rOk1.observedCliVersion, '1.1.96');
      await rOk1.cleanup();

      probedVersion = '1.1.98';
      rpcSent = [];
      spawnCount = 0;
      const rUpgradeUnadmitted = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 2, taskId: 't-c2', attempt: 1,
        binding, instruction: 'c2', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-2',
      });
      assert.strictEqual(rUpgradeUnadmitted.ok, false);
      assert.strictEqual(rUpgradeUnadmitted.error, 'CLI_VERSION_NOT_ADMITTED');
      assert.strictEqual(spawnCount, 0);
      assert.strictEqual(rpcSent.includes('session/load'), false);
      assert.strictEqual(rpcSent.includes('session/prompt'), false);
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'quarantined');
      const verChgEv = events.read().events.find((e) => e.action === 'session.invalidated' && e.host.reason === 'CLI_VERSION_CHANGED');
      assert.ok(verChgEv, '版本变化必须触发 CLI_VERSION_CHANGED 失效事件');

      // D. 运行中版本变化：探针 1.1.96，ACP initialize 返回 agentInfo.version = 1.1.97（即使开 fallbackToSingleShot 也不得发 prompt 或回退）
      probedVersion = '1.1.96';
      acpAgentVersion = '1.1.97';
      rpcSent = [];
      const rRuntimeDrift = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 3, taskId: 't-d', attempt: 1,
        binding, instruction: 'd', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p1-2',
        fallbackToSingleShot: true,
      });
      assert.strictEqual(rRuntimeDrift.ok, false);
      assert.strictEqual(rRuntimeDrift.error, 'ACP_VERSION_MISMATCH');
      assert.strictEqual(rpcSent.includes('session/new'), false);
      assert.strictEqual(rpcSent.includes('session/load'), false);
      assert.strictEqual(rpcSent.includes('session/prompt'), false);
      assert.strictEqual(rpcSent.includes('print-fallback'), false);

      // E. openWriterSession 前与 session/prompt 前准入再检查
      const pair = makePipePair();
      const seenMethods = [];
      pair.agentTransport.onData(makeLineReader((msg) => {
        if (msg.method) seenMethods.push(msg.method);
        if (msg.method === 'initialize') {
          pair.agentTransport.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake', version: '9.9.9' } },
          }) + '\n');
        }
      }));
      const directClient = acp.createAcpClient({ transport: pair.clientTransport });
      await directClient.initialize({});
      await assert.rejects(
        async () => acp.openWriterSession({
          store,
          client: directClient,
          key: sessionKey,
          scope: { spaceId: binding.spaceId, bindingEpoch: 0, runId: 'r-direct', round: 1, taskId: 't-direct', attempt: 1 },
          expect: {
            bindingEpoch: 0, bindingIdentity: 'bind-1', verifiedFamily: 'alibaba',
            cliVersion: '9.9.9', protocolVersion: 1, capabilityEvidenceVersion: 'r9-p6b-v1',
            cwdIdentity: 'cwd-p1-2', lastCheckpointId: null,
          },
          cli: { bin: fakeCliBin, version: '9.9.9', protocolVersion: 1 },
          cwd: projDir,
          mcpServers: [],
        }),
        (err) => err && err.code === 'CLI_VERSION_NOT_ADMITTED'
      );
      assert.deepStrictEqual(seenMethods, ['initialize'], '未准入版本不得发 session/new 或 session/load');
      directClient.close();

      // session/prompt 前准入突失效 → fail-closed 不发 prompt 且不留 open 记录
      probedVersion = '1.1.96';
      acpAgentVersion = '1.1.96';
      rpcSent = [];
      let resolveCalls = 0;
      const revokingStore = Object.assign(Object.create(store), {
        resolveAdmission(args) {
          resolveCalls += 1;
          if (resolveCalls >= 3) {
            return { admitted: false, capability: null, evidenceRef: null, meta: null };
          }
          return store.resolveAdmission(args);
        },
      });
      const rRevokedBeforePrompt = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-p12', round: 4, taskId: 't-e', attempt: 1,
        binding, instruction: 'e', transportMode: 'acp',
        sessionStore: revokingStore, sessionKey, cwdIdentity: 'cwd-p1-2',
      });
      assert.strictEqual(rRevokedBeforePrompt.ok, false);
      assert.strictEqual(rRevokedBeforePrompt.error, 'CLI_VERSION_NOT_ADMITTED');
      assert.strictEqual(rpcSent.includes('session/prompt'), false, 'prompt 前准入失配绝不能发 session/prompt');
      assert.notStrictEqual(store.readRecord({ key: sessionKey }).state, 'open', 'prompt 前失败不能留 open 记录');

      store.close();
      events.close();
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 12. P2-2：无路径 Grep/Glob 默认 PROJECT_DIR 与严格 Glob pattern 校验
  await test('R9P6WF-3 P2-2：无路径 Grep/Glob 默认解释为 PROJECT_DIR，其他工具及不安全模式仍拒', async () => {
    const root = mkCleanRoot('r9p6wf-p2-2-');
    try {
      const projectDir = makeProjectDir(root, 'proj', {
        'src/math.js': 'exports.add = (a, b) => a + b;\n',
      });
      const outside = makeProjectDir(root, 'outside', { 'secret.txt': 'SYNTHETIC\n' });
      const policy = {
        projectDir,
        allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
        forbiddenRoots: [outside],
      };

      const posCases = [
        ['无路径 Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add' } })],
        ['无路径 Grep + 安全 glob', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', glob: '*.js' } })],
        ['无路径 Grep + 白名单无路径键', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', type: 'js', output_mode: 'files_with_matches', '-i': true, '-n': true } })],
        ['无路径 Glob *.js', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js' } })],
        ['无路径 Glob src/**/*.js', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: 'src/**/*.js' } })],
        ['有界安全 brace Glob', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: 'src/**/*.{js,ts}' } })],
        ['安全字符组 Glob', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: 'src/[a-z]*.js' } })],
      ];
      for (const [label, req] of posCases) {
        const res = acp.evaluatePermissionRequest(req, policy);
        assert.strictEqual(res.allowed, true, `${label} 必须放行: ${res.reason}`);
        assert.strictEqual(res.selectedKind, 'allow_once');
        assert.strictEqual(res.escalatedToOwner, false);
        assert.deepStrictEqual(res.paths, [projectDir]);
      }

      const negCases = [
        ['无路径 Read', makePermReq({ toolName: 'Read', rawInput: {} })],
        ['无路径 Edit', makePermReq({ toolName: 'Edit', kind: 'edit', rawInput: {} })],
        ['无路径 Write', makePermReq({ toolName: 'Write', kind: 'edit', rawInput: {} })],
        ['显式空 locations 数组 Glob（R2-P3-1）', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: 'src/**/*.js' }, locations: [] })],
        ['显式 null locations Glob（R2-P3-1）', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js' }, locations: null })],
        ['显式空 paths 数组 Grep（R2-P3-1）', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', paths: [] } })],
        ['显式空 path Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', path: '' } })],
        ['显式 null path Grep（R2-P3-1）', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', path: null } })],
        ['未知键 root + 无路径 Grep（R2-P2-1）', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', root: outside } })],
        ['未知键 search_dir + 无路径 Grep（R2-P2-1）', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', search_dir: '/etc' } })],
        ['未知键 baseDir + 无路径 Glob（R2-P2-1）', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js', baseDir: outside } })],
        ['Glob 带 Grep 键 glob（R2-P2-1）', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js', glob: '*.ts' } })],
        ['目录外 path Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', path: outside } })],
        ['目录外 locations Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add' }, locations: [{ path: outside }] })],
        ['Grep glob 含 ../ 穿越', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', glob: '../*.txt' } })],
        ['无 pattern Grep', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: {} })],
        ['无 pattern Glob', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: {} })],
        ['Glob 绝对路径', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '/etc/*' } })],
        ['Glob ~ 家目录', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '~/*' } })],
        ['Glob ../*', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '../*.txt' } })],
        ['Glob 中间 .. 穿越', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: 'src/../../etc/passwd' } })],
        ['Glob brace 展开出 ..', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{src,../out}/*.js' } })],
        ['Glob brace 展开出绝对路径', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{src,/etc}/passwd' } })],
        ['Glob brace 展开出 ~', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{src,~}/*.txt' } })],
        ['Glob brace 拼出 .. 段', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{.,.}.' } })],
        ['Glob 未闭合 brace', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{a,b' } })],
        ['Glob brace 组合爆炸', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}' } })],
        ['Glob 字符组拼 ..', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '[.][.]/*' } })],
        ['Glob 字符组含 /', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '[/]etc/*' } })],
        ['Glob 字符组含 ~', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '[~]/*' } })],
        ['Glob 字符范围跨越 ./', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '[,-/]/*' } })],
        ['Glob 取反字符组', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '[^a][^b]/*' } })],
        ['Glob extglob', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '@(..|src)/*' } })],
        ['Glob 反斜杠穿越', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '..\\secret.txt' } })],
        ['Glob .auth 段', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '.auth/*' } })],
        ['Glob .git 段', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '.git/*' } })],
      ];
      for (const [label, req] of negCases) {
        const res = acp.evaluatePermissionRequest(req, policy);
        assert.strictEqual(res.allowed, false, `${label} 必须拒绝`);
        assert.strictEqual(res.selectedKind, 'reject_once');
        assert.strictEqual(res.escalatedToOwner, false);
      }
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 13. P3-1：syncQoderSessionDirs 固定目录白名单、目标祖先无符号链接、O_NOFOLLOW | O_EXCL
  await test('R9P6WF-4 P3-1：syncQoderSessionDirs 拒 .auth / 任意子目录、拒目标符号链接且按 O_NOFOLLOW|O_EXCL 排他写入', async () => {
    const root = mkCleanRoot('r9p6wf-p3-1-');
    try {
      const srcDir = makeProjectDir(root, 'src-qoder', {
        'projects/p1/s.jsonl': '{"ok":1}\n',
        'tasks/t1/meta.json': '{"t":1}\n',
        '.auth/secret.json': '{"mustNotCopy":true}\n',
      });
      const dstBase = path.join(root, 'dst-normal');

      // 传 .auth 或非常规子目录列表必须拒绝
      for (const badSubdirs of [['.auth'], ['projects', '.auth'], ['../etc'], ['projects']]) {
        assert.throws(
          () => qoderWriterMod.syncQoderSessionDirs({ srcDir, dstDir: dstBase, subdirs: badSubdirs }),
          (err) => err && err.code === 'INVALID_SESSION_SUBDIRS',
          `subdirs=${JSON.stringify(badSubdirs)} 必须被拒`
        );
      }
      assert.strictEqual(fs.existsSync(path.join(dstBase, '.auth')), false);

      // 目标祖先含符号链接必须拒绝
      const realParent = makeProjectDir(root, 'real-parent', {});
      const linkParent = path.join(root, 'link-parent');
      fs.symlinkSync(realParent, linkParent);
      assert.throws(
        () => qoderWriterMod.syncQoderSessionDirs({ srcDir, dstDir: path.join(linkParent, 'sub') }),
        (err) => err && err.code === 'SYMLINK_FORBIDDEN'
      );

      // 目标 sub 本身是符号链接必须拒绝且不动指向目录
      const outsideTrap = makeProjectDir(root, 'outside-trap', { 'keep.txt': 'KEEP\n' });
      const dstTrap = makeProjectDir(root, 'dst-trap', {});
      fs.symlinkSync(outsideTrap, path.join(dstTrap, 'projects'));
      assert.throws(
        () => qoderWriterMod.syncQoderSessionDirs({ srcDir, dstDir: dstTrap, cleanDst: true }),
        (err) => err && err.code === 'SYMLINK_FORBIDDEN'
      );
      assert.strictEqual(fs.readFileSync(path.join(outsideTrap, 'keep.txt'), 'utf8'), 'KEEP\n');

      // cleanDst:false 时目标已存在文件/符号链接必须因 O_EXCL|O_NOFOLLOW 失败，绝不 O_TRUNC 覆写
      const dstPre = makeProjectDir(root, 'dst-pre', { 'projects/p1/s.jsonl': 'ORIGINAL\n' });
      assert.throws(
        () => qoderWriterMod.syncQoderSessionDirs({ srcDir, dstDir: dstPre, cleanDst: false }),
        (err) => err && (err.code === 'EEXIST' || err.code === 'ELOOP')
      );
      assert.strictEqual(fs.readFileSync(path.join(dstPre, 'projects/p1/s.jsonl'), 'utf8'), 'ORIGINAL\n');

      // 正常调用只拷贝 projects 与 tasks，自动忽略 srcDir 中的 .auth
      const dstOk = path.join(root, 'dst-ok');
      const count = qoderWriterMod.syncQoderSessionDirs({ srcDir, dstDir: dstOk, cleanDst: true });
      assert.strictEqual(count, 2);
      assert.strictEqual(fs.existsSync(path.join(dstOk, '.auth')), false);
      assert.strictEqual(fs.readFileSync(path.join(dstOk, 'projects/p1/s.jsonl'), 'utf8'), '{"ok":1}\n');
      assert.strictEqual(fs.statSync(path.join(dstOk, 'projects/p1/s.jsonl')).mode & 0o777, 0o600);
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 14. P2-1：TOCTOU 目录交换竞态负例 + 架构 §2.1 残余风险声明
  await test('R9P6WF-5 P2-1：目录交换竞态（TOCTOU）演示宿主裁决非最终边界、架构已标注 Seatbelt 兜底', async () => {
    const root = mkCleanRoot('r9p6wf-p2-1-');
    try {
      const archDoc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'round9-phase2-arch.md'), 'utf8');
      assert.ok(
        archDoc.includes('宿主权限裁决是辅助防线，Seatbelt 是最终文件系统边界（TOCTOU 残余）'),
        'docs/round9-phase2-arch.md §2.1 必须明确标注 TOCTOU 残余与 Seatbelt 最终边界'
      );

      const projectDir = makeProjectDir(root, 'proj', { 'sub/note.txt': 'IN_PROJECT\n' });
      const outside = makeProjectDir(root, 'outside', { 'note.txt': 'OUTSIDE_TARGET\n' });
      const policy = {
        projectDir,
        allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
        forbiddenRoots: [outside],
      };

      const targetPath = path.join(projectDir, 'sub', 'note.txt');
      const req = makePermReq({ toolName: 'Read', rawInput: { file_path: targetPath } });
      const preSwap = acp.evaluatePermissionRequest(req, policy);
      assert.strictEqual(preSwap.allowed, true);
      assert.strictEqual(preSwap.selectedKind, 'allow_once');
      assert.strictEqual(preSwap.toctouEliminated, undefined, '宿主裁决不能声称已消除 TOCTOU');
      assert.strictEqual(preSwap.boundFd, undefined, 'ACP 权限裁决不提供 fd 绑定');

      // 模拟 check-then-use 窗口：放行后在 CLI 实际打开原路径前，sub 被调包为指向目录外的符号链接
      fs.rmSync(path.join(projectDir, 'sub'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(projectDir, 'sub'));
      assert.strictEqual(
        canonicalRealpath(targetPath),
        path.join(outside, 'note.txt'),
        '目录交换后同一原路径已指向项目外（仅靠宿主 pre-check 无法阻止竞态后的文件访问，必须靠 Seatbelt 最终拦截）'
      );

      const postSwap = acp.evaluatePermissionRequest(req, policy);
      assert.strictEqual(postSwap.allowed, false);
      assert.ok(postSwap.reason === 'SYMLINK_ESCAPE' || postSwap.reason === 'OUTSIDE_PROJECT_DIR', `unexpected reason: ${postSwap.reason}`);
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 15. R2-P2-1 & R2-P3-1：无路径 Grep/Glob 封闭键集 + 显式空值统一拒绝
  await test('R9P6WF2-1 R2-P2-1 / R2-P3-1：无路径 Grep/Glob 出现未知键一律拒，显式空 locations/paths/path 统一拒', async () => {
    const root = mkCleanRoot('r9p6wf2-keys-');
    try {
      const projectDir = makeProjectDir(root, 'proj', {
        'src/math.js': 'exports.add = (a, b) => a + b;\n',
      });
      const outside = makeProjectDir(root, 'outside', { 'secret.txt': 'SYNTHETIC\n' });
      const policy = {
        projectDir,
        allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
        forbiddenRoots: [outside],
      };

      assert.ok(acp.PATHLESS_ALLOWED_KEYS_BY_TOOL, '必须导出 PATHLESS_ALLOWED_KEYS_BY_TOOL 封闭键集');
      assert.deepStrictEqual(acp.PATHLESS_ALLOWED_KEYS_BY_TOOL.Glob, ['pattern']);
      assert.deepStrictEqual(acp.PATHLESS_ALLOWED_KEYS_BY_TOOL.Grep, ['pattern', 'glob', 'type', 'output_mode', '-i', '-n']);

      // 未知键 + 无路径 Grep / Glob 必须返回 UNKNOWN_INPUT_KEY 且永不放行或转老板
      const unkGrep = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'foo', targetDir: outside } }),
        policy
      );
      assert.strictEqual(unkGrep.allowed, false);
      assert.strictEqual(unkGrep.reason, 'UNKNOWN_INPUT_KEY');
      assert.strictEqual(unkGrep.selectedKind, 'reject_once');
      assert.strictEqual(unkGrep.escalatedToOwner, false);

      const unkGlob = acp.evaluatePermissionRequest(
        makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js', cwd_alt: outside } }),
        policy
      );
      assert.strictEqual(unkGlob.allowed, false);
      assert.strictEqual(unkGlob.reason, 'UNKNOWN_INPUT_KEY');
      assert.strictEqual(unkGlob.selectedKind, 'reject_once');
      assert.strictEqual(unkGlob.escalatedToOwner, false);

      // 显式空值 / null 统一按 UNRESOLVABLE_PATH 拒绝
      const emptyInputs = [
        ['locations: [] (Glob)', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js' }, locations: [] })],
        ['locations: [] (Grep)', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add' }, locations: [] })],
        ['locations: null (Glob)', makePermReq({ toolName: 'Glob', kind: 'search', rawInput: { pattern: '*.js' }, locations: null })],
        ['paths: [] (Grep)', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', paths: [] } })],
        ['paths: null (Grep)', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', paths: null } })],
        ['path: "" (Grep)', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', path: '' } })],
        ['path: null (Grep)', makePermReq({ toolName: 'Grep', kind: 'search', rawInput: { pattern: 'add', path: null } })],
      ];
      for (const [label, req] of emptyInputs) {
        const res = acp.evaluatePermissionRequest(req, policy);
        assert.strictEqual(res.allowed, false, `${label} 必须拒绝`);
        assert.strictEqual(res.reason, 'UNRESOLVABLE_PATH', `${label} 必须返回 UNRESOLVABLE_PATH`);
        assert.strictEqual(res.selectedKind, 'reject_once');
        assert.strictEqual(res.escalatedToOwner, false);
      }
    } finally {
      cleanupTree(root);
    }
  });

  // ---------------- 16. R2-P2-2：残留 open 自愈（进程已死 + 孤儿扫描通过）与孤儿清空后自动解锁
  await test('R9P6WF2-2 R2-P2-2：派工入口自愈残留 open 记录并在孤儿清空后自动调用 clearRestartBlock 解锁', async () => {
    const root = mkCleanRoot('r9p6wf2-recover-');
    try {
      const { realHome, fakeCliBin } = makeFakeHomeAndCli(root);
      const appDataRoot = path.join(root, 'appdata');
      const projDir = makeProjectDir(root, 'proj', {
        'package.json': JSON.stringify({ name: 'p', scripts: { test: 'node test.js' } }),
        'math.js': 'exports.add = (a, b) => a + b;\n',
        'test.js': 'console.log("ok");\n',
      });
      const binding = bindProj(projDir);
      const sessionKey = {
        spaceId: binding.spaceId,
        bindingEpoch: 0,
        bindingIdentity: 'bind-1',
        memberId: 'qoder',
        role: 'writer',
        verifiedFamily: 'alibaba',
      };

      let aliveState = false;
      let orphanScanResult = [];
      let spawnCount = 0;

      const launcher = launcherMod.createSandboxLauncher({
        probeRunner: async () => ({
          ok: true,
          checks: { sandboxBackend: true, shExecBlocked: true, proxyAuth407: true, cliVersion: '1.1.96' },
        }),
        processScanner: async () => orphanScanResult.slice(),
        spawnFn: (_cmd, _argv, opts) => {
          spawnCount += 1;
          return makeFakeAcpChild({
            cwd: opts.cwd,
            sandboxHome: opts.env.HOME,
            decoyPath: '',
            handler: (msg, emitOut) => {
              if (msg.method === 'initialize') {
                emitOut({
                  jsonrpc: '2.0', id: msg.id,
                  result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-qoder', version: '1.1.96' } },
                });
              } else if (msg.method === 'session/new') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-rec-${spawnCount}` } });
              } else if (msg.method === 'session/prompt') {
                emitOut({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } } });
              }
            },
          });
        },
      });

      const qw = qoderWriterMod.createQoderSandboxWriter({
        launcher,
        processScanner: async () => orphanScanResult.slice(),
        isProcessAlive: async () => aliveState,
        tunTrustGate: createTrustGate(makeFakeNetwork({ fakeIp: false })),
        tunTrustStorePath: path.join(appDataRoot, 'tun-fakeip-trust.json'),
        appDataRoot,
        realHome,
        binFinder: () => fakeCliBin,
      });

      const storeRoot = path.join(appDataRoot, 'harness-sessions');
      const eventsDir = path.join(appDataRoot, 'member-events');
      fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(eventsDir, 0o700);
      const events = openMemberEventStore({
        dataDir: eventsDir,
        spaceId: binding.spaceId,
        now: () => 1_700_000_000_000,
        authorize: () => true,
        secrets: [],
      });
      const store = sessionStore.openSessionStore({
        rootDir: storeRoot,
        appendEvent: (ev) => events.appendInternal(ev),
      });
      sessionStore.registerDefaultQoderAdmissions(store);

      // A. 宿主崩溃残留 open 记录（记录 CLI pid + startedAt），进程已死且孤儿扫描通过 → 自动隔离并从笔记新开
      store.openSession({
        scope: { spaceId: binding.spaceId, bindingEpoch: 0, runId: 'crashed-1', round: 1, taskId: 't-crash', attempt: 1 },
        key: sessionKey,
        cli: { bin: fakeCliBin, version: '1.1.96', protocolVersion: 1 },
        cliProcess: { pid: 999991, pgid: 999991, startedAt: Date.now() - 10000 },
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-p2-2',
        method: 'new-from-notes',
      });
      store.notePendingCall({ key: sessionKey, callId: 'crashed-call-1', purpose: 'prompt' });
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'open');

      aliveState = false;
      orphanScanResult = [];
      spawnCount = 0;
      const rRecovered = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-r2p22', round: 2, taskId: 't-rec-a', attempt: 1,
        binding, instruction: 'recover stale open', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p2-2',
      });
      assert.strictEqual(rRecovered.ok, true, JSON.stringify(rRecovered));
      assert.strictEqual(rRecovered.sessionMode, 'new-from-notes');
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'sealed');
      assert.throws(() => store.checkResend({ key: sessionKey, callId: 'crashed-call-1' }), (e) => e && e.code === 'RESEND_FORBIDDEN');
      const staleEv = events.read().events.find((e) => e.action === 'session.invalidated' && e.host.reason === 'STALE_OPEN_RECOVERED');
      assert.ok(staleEv, '必须记录 STALE_OPEN_RECOVERED 失效事件');
      await rRecovered.cleanup();

      // B. 残留 open 且原 CLI 进程仍存活 → 保持 SESSION_STILL_OPEN 拒绝并发（零 spawn）
      store.openSession({
        scope: { spaceId: binding.spaceId, bindingEpoch: 0, runId: 'live-1', round: 3, taskId: 't-live', attempt: 1 },
        key: sessionKey,
        cli: { bin: fakeCliBin, version: '1.1.96', protocolVersion: 1 },
        cliProcess: { pid: 888881, pgid: 888881, startedAt: Date.now() },
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-p2-2',
        method: 'new-from-notes',
      });
      aliveState = true;
      orphanScanResult = [];
      spawnCount = 0;
      const rAlive = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-r2p22', round: 3, taskId: 't-live-2', attempt: 1,
        binding, instruction: 'blocked while alive', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p2-2',
      });
      assert.strictEqual(rAlive.ok, false);
      assert.strictEqual(rAlive.error, 'SESSION_STILL_OPEN');
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'open');
      assert.strictEqual(spawnCount, 0);

      // C. 原 CLI 已死但仍有孤儿进程 → 转入 RESTART_BLOCKED_ORPHANS（零 spawn）
      aliveState = false;
      orphanScanResult = [7777];
      spawnCount = 0;
      const rOrphanBlocked = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-r2p22', round: 3, taskId: 't-orph-blk', attempt: 1,
        binding, instruction: 'blocked by orphan', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p2-2',
      });
      assert.strictEqual(rOrphanBlocked.ok, false);
      assert.strictEqual(rOrphanBlocked.error, 'RESTART_BLOCKED_ORPHANS');
      assert.strictEqual(store.readRecord({ key: sessionKey }).restartBlocked, 'ORPHANS_REMAINING');
      assert.strictEqual(spawnCount, 0);

      // D. 孤儿未清期间再次派工继续拦截；孤儿清空后不需手工调 clearRestartBlock，派工入口自动解锁新开
      const rStillBlocked = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-r2p22', round: 3, taskId: 't-orph-still', attempt: 1,
        binding, instruction: 'still blocked', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p2-2',
      });
      assert.strictEqual(rStillBlocked.ok, false);
      assert.strictEqual(rStillBlocked.error, 'RESTART_BLOCKED_ORPHANS');
      assert.strictEqual(spawnCount, 0);

      orphanScanResult = [];
      const evCountBeforeUnlock = events.read().events.length;
      const rAutoUnlocked = await qw.runSandboxedWriteAndFreeze({
        runId: 'run-r2p22', round: 4, taskId: 't-unlock', attempt: 1,
        binding, instruction: 'auto unlock', transportMode: 'acp',
        sessionStore: store, sessionKey, cwdIdentity: 'cwd-p2-2',
      });
      assert.strictEqual(rAutoUnlocked.ok, true, JSON.stringify(rAutoUnlocked));
      assert.strictEqual(rAutoUnlocked.sessionMode, 'new-from-notes');
      assert.strictEqual(store.readRecord({ key: sessionKey }).state, 'sealed');
      assert.strictEqual(store.readRecord({ key: sessionKey }).restartBlocked, null);
      const unlockEv = events.read().events.slice(evCountBeforeUnlock).find(
        (e) => e.action === 'session.invalidated' && e.host.reason === 'ORPHAN_CLEANUP_INVALIDATED'
      );
      assert.ok(unlockEv, '孤儿清空自动解锁并隔离旧 open 记录必须落 ORPHAN_CLEANUP_INVALIDATED');
      await rAutoUnlocked.cleanup();

      store.close();
      events.close();
    } finally {
      cleanupTree(root);
    }
  });

  await test('R9P6WF3-1 R3-P2-1/R3-P3-1：defaultIsProcessAlive 活进程判活、不存在 pid 判死、ps 启动失败/超时判活、固定 LC_ALL=C', async () => {
    const isAlive = qoderWriterMod.defaultIsProcessAlive;
    assert.strictEqual(typeof isAlive, 'function', 'defaultIsProcessAlive 必须导出');
    // pid 1：非 root 下 kill(0) 给 EPERM，root 下成功，两者都会落到 ps 分支。
    const startedAt = new Date(2026, 10, 27, 11, 58, 31).getTime();
    const calls = [];
    const mk = (result) => (cmd, args, opts) => { calls.push({ cmd, args, opts }); return result; };
    const lstart = 'Fri Nov 27 11:58:31 2026';
    // 1) 活进程：ps 正常返回启动时刻 → 判活，且 env 固定 LC_ALL=C
    assert.strictEqual(isAlive({ pid: 1, startedAt, spawn: mk({ status: 0, stdout: lstart }) }), true);
    assert.strictEqual(calls.length, 1, '应调用注入的 spawn 一次');
    assert.strictEqual(calls[0].cmd, '/bin/ps');
    assert.deepStrictEqual(calls[0].args, ['-o', 'lstart=', '-p', '1']);
    assert.strictEqual(calls[0].opts.env.LC_ALL, 'C', 'spawn 必须带 LC_ALL=C');
    // 2) 不存在的 pid：kill 给 ESRCH → 判死
    assert.strictEqual(isAlive({ pid: 2147483646, startedAt, spawn: mk({ status: 0, stdout: lstart }) }), false);
    // 2b) ps 跑了但查不到（status 为非 0 整数且输出为空）→ 判死
    assert.strictEqual(isAlive({ pid: 1, startedAt, spawn: mk({ status: 1, stdout: '' }) }), false);
    // 3) spawn 报错 → 判活
    assert.strictEqual(
      isAlive({ pid: 1, startedAt, spawn: mk({ status: null, stdout: '', error: new Error('EACCES') }) }), true);
    // 4) 超时（status null、无 error）→ 判活
    assert.strictEqual(isAlive({ pid: 1, startedAt, spawn: mk({ status: null, stdout: '' }) }), true);
  });

  for (const { name, stdout, alive } of [
    { name: 'ps status 0 但 lstart 不可解析 → 判活', stdout: 'unparseable lstart', alive: true },
    { name: 'lstart 比 startedAt 晚 6 秒 → 判死', stdout: 'Fri Nov 27 11:58:37 2026', alive: false },
  ]) {
    await test('R9W5G-4 ' + name, async () => {
      const pid = process.pid;
      const startedAt = new Date(2026, 10, 27, 11, 58, 31).getTime();
      const calls = [];
      const spawn = (cmd, args, opts) => {
        calls.push({ cmd, args, locale: opts.env.LC_ALL });
        return { status: 0, stdout };
      };
      assert.strictEqual(qoderWriterMod.defaultIsProcessAlive({ pid, startedAt, spawn }), alive);
      assert.deepStrictEqual(calls, [{ cmd: '/bin/ps', args: ['-o', 'lstart=', '-p', String(pid)], locale: 'C' }]);
    });
  }
}

module.exports = { runR9SessionQoderTests };

if (require.main === module) {
  (async () => {
    let passed = 0;
    let failed = 0;
    await runR9SessionQoderTests(async (name, fn) => {
      try {
        await fn();
        passed += 1;
        console.log('  ok  ' + name);
      } catch (err) {
        failed += 1;
        console.log('FAIL  ' + name + '\n      ' + (err && err.message));
      }
    });
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
  })();
}
