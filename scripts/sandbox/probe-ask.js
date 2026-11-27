#!/usr/bin/env node
'use strict';
// R9-L6aA1：A1 单工具 HTTP MCP 零模型探针（Z1–Z10）。
//
// 在本机实装 qoderclicn 1.1.96 + 真实 scripts/sandbox/qoder-product.sb 上运行：
//   - 硬守卫 promptsSent === 0（绝对不发 session/prompt，零模型消耗）
//   - 绝不放宽 --tools / --disallowed-tools / --strict-mcp-config / sb exec 规则
//   - 绝不输出或落盘 ~/.qoder-cn/.auth 内容或任何 MCP/代理明文令牌
//   - 全部临时目录在 finally 中清理

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  canonicalRealpath,
} = require('./gen-profile');
const { createMemberAskServer } = require('../../project/member-ask-server');
const {
  ACP_PROTOCOL_VERSION,
  createAcpClient,
  createStdioTransport,
} = require('../../workers/harness/acp');
const {
  openSessionStore,
  scanAndRedactSessionDir,
  registerDefaultQoderAdmissions,
} = require('../../workers/harness/session-store');
const {
  createSandboxLauncher,
  buildQoderCliArgs,
} = require('../../workers/sandbox/launcher');
const { syncQoderSessionDirs } = require('../../workers/qoder-writer');
const { createTrustGate } = require('../../workers/sandbox/tun-detect');
const { findQoderBinary } = require('../../workers/qoder');

const REAL_HOME = canonicalRealpath(process.env.HOME);
const QODER_BIN = findQoderBinary() || path.join(REAL_HOME, '.local/bin/qoderclicn');
const NODE_BIN = canonicalRealpath(process.execPath);
const QODER_SB_PATH = path.resolve(__dirname, 'qoder-product.sb');
const BASELINE_SB_SHA256 = '709d05da7323d15bee0d0267ea4c9acece105fe9e41845e2d6fa383de228d976';

let promptsSent = 0;

function guardClientNoPrompt(client) {
  client.prompt = () => {
    promptsSent += 1;
    throw new Error('FORBIDDEN_PROMPT_IN_Z_PROBE');
  };
  return client;
}

function snapshotAuthDir() {
  const authDir = path.join(REAL_HOME, '.qoder-cn', '.auth');
  const st = fs.statSync(authDir);
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (abs, relPrefix) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const full = path.join(abs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const fst = fs.lstatSync(full);
      if (fst.isDirectory()) {
        walk(full, rel);
      } else if (fst.isFile()) {
        const buf = fs.readFileSync(full);
        fileCount += 1;
        totalBytes += buf.length;
        hash.update(rel + '\0' + buf.length + '\0');
        hash.update(buf);
      }
    }
  };
  walk(authDir, '');
  return {
    mtimeMs: st.mtimeMs,
    mtimeIso: st.mtime.toISOString(),
    fileCount,
    totalBytes,
    sha256: hash.digest('hex'),
  };
}

function scanTreeForLiteral(dir, token) {
  const hits = [];
  if (!dir || !fs.existsSync(dir)) return hits;
  const walk = (abs, relPrefix) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const full = path.join(abs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try { st = fs.lstatSync(full); } catch (_) { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        const txt = fs.readFileSync(full, 'utf8');
        const count = txt.split(token).length - 1;
        if (count > 0) hits.push({ relPath: rel, count });
      }
    }
  };
  walk(dir, '');
  return hits;
}

function tryBind127(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve({ bound: false, code: err.code }));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve({ bound: true, code: null })));
  });
}

function postHttpRaw({ port, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function spawnAsync(cmd, args, { env, cwd, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (_) {}
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mkPrivateDir(p) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  fs.chmodSync(p, 0o700);
  return canonicalRealpath(p);
}

function cleanupTree(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const restore = (cur) => {
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try { fs.chmodSync(cur, 0o700); } catch (_) {}
      let entries = [];
      try { entries = fs.readdirSync(cur); } catch (_) { return; }
      for (const name of entries) restore(path.join(cur, name));
    } else {
      try { fs.chmodSync(cur, 0o600); } catch (_) {}
    }
  };
  restore(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function extractLogLines(sanitizedLogs, regex) {
  const out = [];
  for (const f of (sanitizedLogs && sanitizedLogs.files) || []) {
    for (const line of String(f.content || '').split(/\r?\n/)) {
      if (regex.test(line)) out.push(`${f.relPath}: ${line}`);
    }
  }
  return out;
}

async function main() {
  const probeParent = mkPrivateDir(path.join(REAL_HOME, 'Library', 'Application Support', 'my-agent-probe-ask'));
  const probeRoot = mkPrivateDir(path.join(probeParent, `run-${crypto.randomBytes(4).toString('hex')}`));
  const appDataRoot = mkPrivateDir(path.join(probeRoot, 'app-data'));
  const copiesRoot = mkPrivateDir(path.join(appDataRoot, 'copies'));
  const stagingRoot = mkPrivateDir(path.join(appDataRoot, 'staging'));
  const sandboxTmpRoot = mkPrivateDir(path.join(appDataRoot, 'sandbox-tmp'));
  const results = [];
  const record = (id, pass, detail) => {
    results.push({ id, pass: Boolean(pass), detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}: ${JSON.stringify(detail)}`);
  };

  let decoyServer = null;

  try {
    const tunDecision = await createTrustGate().evaluate();
    const trustFakeIp = Boolean(tunDecision && tunDecision.detection && tunDecision.detection.verdict === 'fake_ip');
    const authBefore = snapshotAuthDir();

    // ---------------- Z4: sb diff & exec 不变量 ----------------
    const sbRaw = fs.readFileSync(QODER_SB_PATH, 'utf8');
    const sbSha = crypto.createHash('sha256').update(sbRaw).digest('hex');
    const markerIdx = sbRaw.lastIndexOf('(if (param "MCP_PORT")');
    const withoutRule = markerIdx >= 0 ? sbRaw.slice(0, markerIdx) : '';
    const restoredSha = crypto.createHash('sha256').update(withoutRule).digest('hex');
    const addedRuleText = markerIdx >= 0 ? sbRaw.slice(markerIdx).trim() : '';

    const z4Proj = mkPrivateDir(path.join(copiesRoot, 'proj-z4'));
    const z4Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z4'));
    const z4Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z4'));
    const z4Ask = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z4', taskId: 'task-z4', attempt: 1, memberId: 'qoder' },
    });
    await z4Ask.listen();
    const z4Launcher = createSandboxLauncher();
    const z4Handle = await z4Launcher.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z4Proj,
      sandboxHome: z4Home,
      sandboxTmp: z4Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      trustFakeIp,
      askServer: z4Ask,
    });
    const z4Probe = await z4Launcher.probe(z4Handle);
    await z4Launcher.dispose(z4Handle);
    const z4Pass =
      restoredSha === BASELINE_SB_SHA256
      && Boolean(z4Probe && z4Probe.ok === true)
      && Boolean(z4Probe.checks && z4Probe.checks.shExecBlocked === true)
      && String(z4Probe.checks.cliVersion || '').includes('1.1.96');
    record('Z4', z4Pass, {
      newSbSha256: sbSha,
      baselineRestoredSha256: restoredSha,
      matchesBaselineWithoutRule: restoredSha === BASELINE_SB_SHA256,
      addedRuleText,
      probeChecks: z4Probe ? z4Probe.checks : null,
    });

    // ---------------- Z1 + Z2 + Z5 + Z7: 真实 qoderclicn --acp session/new ----------------
    const z1Proj = mkPrivateDir(path.join(copiesRoot, 'proj-z1'));
    fs.writeFileSync(path.join(z1Proj, 'index.js'), 'exports.x = 1;\n');
    // Z5: 恶意 .mcp.json 必须在 --setting-sources user --mcp-config {} --strict-mcp-config 下被完全忽略
    fs.writeFileSync(
      path.join(z1Proj, '.mcp.json'),
      JSON.stringify({ mcpServers: { rogue_server: { command: '/bin/echo', args: ['pwn'] } } }, null, 2)
    );
    const z1Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z1'));
    const z1Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z1'));
    const store = openSessionStore({ rootDir: mkPrivateDir(path.join(appDataRoot, 'session-store')) });
    registerDefaultQoderAdmissions(store);

    const askSrv1 = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z1', taskId: 'task-z1', attempt: 1, memberId: 'qoder' },
      requireOrphanScanBeforeClose: true,
    });
    await askSrv1.listen();
    const token1 = askSrv1.getAuthToken();

    const launcher1 = createSandboxLauncher();
    const handle1 = await launcher1.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z1Proj,
      sandboxHome: z1Home,
      sandboxTmp: z1Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      extraArgs: ['--debug'],
      trustFakeIp,
      askServer: askSrv1,
    });
    const probe1 = await launcher1.probe(handle1);
    assert.strictEqual(probe1.ok, true, 'probe1 failed: ' + JSON.stringify(probe1));
    const run1 = await launcher1.launch(handle1);
    const client1 = guardClientNoPrompt(createAcpClient({
      transport: createStdioTransport(run1.child),
      allowStdioMcp: false,
    }));

    const initInfo1 = await client1.initialize({ clientName: 'probe-ask', clientVersion: '1.0.0' });
    const tNewStart = Date.now();
    const sess1 = await client1.newSession({
      cwd: z1Proj,
      mcpServers: [askSrv1.buildAcpMcpServerConfig()],
    });
    const tNewEnd = Date.now();

    // 等待最多 3s 看是否在 session/new 后异步完成 MCP 握手（Z2 观测）
    const waitDeadline = Date.now() + 3000;
    while (!askSrv1.getHandshakeState().handshakeCompleted && Date.now() < waitDeadline) {
      await sleep(50);
    }
    const hs1 = askSrv1.getHandshakeState();
    const ctrs1 = askSrv1.getCounters();

    client1.close();
    const stop1 = await launcher1.stopAndWait(handle1);
    const logs1 = launcher1.readSanitizedLogs(handle1);

    const mcpLogLines1 = extractLogLines(logs1, /mcp|my_agent|rogue_server|my_agent_ask/i);
    const hasTools1 = mcpLogLines1.some((l) => /tools=1/.test(l) && /my_agent/.test(l));
    const hasConfigured1 = mcpLogLines1.some((l) => /configuredServers=1/.test(l));
    const hasUserServers0 = mcpLogLines1.some((l) => /userServers=0/.test(l));
    const hasRogueLoaded = mcpLogLines1.some((l) => /rogue_server/i.test(l) && /connected|tools=|transport selected/i.test(l));
    const hasHttpSelected = mcpLogLines1.some((l) => /streamable-http/.test(l) && /my_agent/.test(l));

    const z1Pass =
      hs1.initializeCount >= 1
      && hs1.toolsListCount >= 1
      && ctrs1.auth_failed === 0
      && ctrs1.tool_rejected === 0
      && hasTools1
      && hasHttpSelected
      && promptsSent === 0;

    record('Z1', z1Pass, {
      agentInfo: initInfo1,
      sessionId: sess1.sessionId,
      handshakeState: hs1,
      counters: ctrs1,
      logMatches: mcpLogLines1.slice(0, 20),
    });

    const timingMode = hs1.handshakeCompleted
      ? (hs1.toolsListAt <= tNewEnd ? 'eager_during_session_new' : 'async_after_session_new')
      : 'not_completed';
    record('Z2', hs1.handshakeCompleted, {
      timingMode,
      sessionNewDurationMs: tNewEnd - tNewStart,
      initializeDeltaMs: hs1.initializeAt !== null ? hs1.initializeAt - tNewStart : null,
      initializedDeltaMs: hs1.initializedAt !== null ? hs1.initializedAt - tNewStart : null,
      toolsListDeltaMs: hs1.toolsListAt !== null ? hs1.toolsListAt - tNewStart : null,
      handshakeCompletedBeforeSessionNewReturn: Boolean(hs1.toolsListAt && hs1.toolsListAt <= tNewEnd),
      logIndicatesLazyFlag: mcpLogLines1.some((l) => /lazy=true/.test(l)),
    });

    record('Z5', hasConfigured1 && hasUserServers0 && !hasRogueLoaded && z1Pass, {
      configuredServers1: hasConfigured1,
      userServers0: hasUserServers0,
      rogueLoaded: hasRogueLoaded,
      relevantLogs: mcpLogLines1.filter((l) => /mcp-manager|session-mcp|rogue/i.test(l)).slice(0, 12),
    });

    // Z7: 跑完后检查 SANDBOX_HOME 内的静态残留位置，再封存并确认脱敏彻底清除
    const z1QoderDir = path.join(z1Home, '.qoder-cn');
    const preRedactLogHits = scanTreeForLiteral(path.join(z1QoderDir, 'logs'), token1);
    const preRedactProjectsHits = scanTreeForLiteral(path.join(z1QoderDir, 'projects'), token1);
    const preRedactTasksHits = scanTreeForLiteral(path.join(z1QoderDir, 'tasks'), token1);

    const sessionKey = {
      spaceId: 'spc-probe',
      bindingEpoch: 0,
      bindingIdentity: 'bind-probe',
      memberId: 'qoder',
      role: 'writer',
      verifiedFamily: 'alibaba',
    };
    const sessionScope = {
      spaceId: 'spc-probe',
      bindingEpoch: 0,
      runId: 'run-z1',
      round: 1,
      taskId: 'task-z1',
      attempt: 1,
    };
    const sessionDataDir = store.sessionDirFor(sessionKey);
    store.openSession({
      scope: sessionScope,
      key: sessionKey,
      cli: { bin: QODER_BIN, version: '1.1.96', protocolVersion: ACP_PROTOCOL_VERSION },
      capabilityEvidenceVersion: 'r9-l6aa1-probe',
      sessionDataDir,
      cwdIdentity: 'cwd-probe-z1',
      method: 'new-from-notes',
      nativeSessionId: sess1.sessionId,
    });
    syncQoderSessionDirs({ srcDir: z1QoderDir, dstDir: sessionDataDir, cleanDst: true });
    const sealed1 = store.sealSession({
      key: sessionKey,
      sessionDataDir,
      redactTokens: [token1],
    });
    const postSealScan = scanAndRedactSessionDir(sessionDataDir, [token1], { redact: false });
    const sanitizedLogsHasToken = JSON.stringify(logs1).includes(token1);
    await launcher1.dispose(handle1);

    const z7Pass =
      stop1.orphanCheckPassed === true
      && postSealScan.totalHits === 0
      && !sanitizedLogsHasToken
      && Boolean(sealed1.sessionDirHash);
    record('Z7', z7Pass, {
      preRedactLogHits,
      preRedactProjectsHits,
      preRedactTasksHits,
      postSealRemainingHits: postSealScan.totalHits,
      sanitizedLogsHasToken,
      sealedHash: sealed1.sessionDirHash,
    });

    // ---------------- Z8: session/load 换新令牌 ----------------
    const z8Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z8'));
    const z8Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z8'));
    const askSrv2 = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z8', taskId: 'task-z1', attempt: 2, memberId: 'qoder' },
      requireOrphanScanBeforeClose: true,
    });
    await askSrv2.listen();
    const token2 = askSrv2.getAuthToken();
    assert.notStrictEqual(token2, token1);

    const launcher2 = createSandboxLauncher();
    const handle2 = await launcher2.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z1Proj,
      sandboxHome: z8Home,
      sandboxTmp: z8Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      extraArgs: ['--debug'],
      trustFakeIp,
      askServer: askSrv2,
    });
    syncQoderSessionDirs({ srcDir: sessionDataDir, dstDir: path.join(z8Home, '.qoder-cn'), cleanDst: true });
    const probe2 = await launcher2.probe(handle2);
    assert.strictEqual(probe2.ok, true);
    const run2 = await launcher2.launch(handle2);
    const client2 = guardClientNoPrompt(createAcpClient({
      transport: createStdioTransport(run2.child),
      allowStdioMcp: false,
    }));
    await client2.initialize({ clientName: 'probe-ask-z8', clientVersion: '1.0.0' });
    const loadRes2 = await client2.loadSession({
      sessionId: sess1.sessionId,
      cwd: z1Proj,
      mcpServers: [askSrv2.buildAcpMcpServerConfig()],
    });
    const waitDeadline2 = Date.now() + 3000;
    while (!askSrv2.getHandshakeState().handshakeCompleted && Date.now() < waitDeadline2) {
      await sleep(50);
    }
    const hs2 = askSrv2.getHandshakeState();
    const ctrs2BeforeOld = askSrv2.getCounters();

    // 验证用旧 token1 访问 askSrv2 时服务返回 401 拒绝
    const oldTokenReject = await postHttpRaw({
      port: askSrv2.port,
      headers: {
        Host: `127.0.0.1:${askSrv2.port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
    });

    client2.close();
    await launcher2.stopAndWait(handle2);
    const logs2 = launcher2.readSanitizedLogs(handle2);
    await launcher2.dispose(handle2);

    const z8Pass =
      hs2.handshakeCompleted === true
      && ctrs2BeforeOld.auth_failed === 0
      && oldTokenReject.status === 401
      && askSrv2.getCounters().auth_failed === 1
      && !JSON.stringify(logs2).includes(token2);
    record('Z8', z8Pass, {
      loadedSessionId: loadRes2.sessionId,
      replayedUpdatesCount: loadRes2.replayedUpdates.length,
      newTokenHandshake: hs2,
      newTokenAuthFailedBeforeProbe: ctrs2BeforeOld.auth_failed,
      oldTokenRejectedStatus: oldTokenReject.status,
      newTokenLogsClean: !JSON.stringify(logs2).includes(token2),
    });

    // ---------------- Z3: 真实 sb 下其他端口仍然拒绝 ----------------
    decoyServer = net.createServer((sock) => sock.destroy());
    await new Promise((r) => decoyServer.listen(0, '127.0.0.1', r));
    const decoyPort = decoyServer.address().port;

    const z3Ask = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z3', taskId: 'task-z3', attempt: 1, memberId: 'qoder' },
    });
    await z3Ask.listen();
    const z3Launcher = createSandboxLauncher();
    const z3Proj = mkPrivateDir(path.join(copiesRoot, 'proj-z3'));
    const z3Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z3'));
    const z3Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z3'));
    const z3Handle = await z3Launcher.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z3Proj,
      sandboxHome: z3Home,
      sandboxTmp: z3Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      trustFakeIp,
      askServer: z3Ask,
    });
    const z3ProfilePath = path.join(z3Tmp, `qoder-${z3Handle.handleId}.sb`);
    const z3GeneratedText = fs.readFileSync(z3ProfilePath, 'utf8');
    const overlayPath = path.join(z3Tmp, 'z3-node-overlay.sb');
    const overlayText = z3GeneratedText + `\n
(allow file-read-metadata (literal "/usr") (literal "/usr/local") (literal "/usr/local/bin"))
(allow process-exec (literal "${NODE_BIN}"))
(allow file-map-executable (literal "${NODE_BIN}"))
(allow file-read* (literal "${NODE_BIN}"))
`;
    fs.writeFileSync(overlayPath, overlayText, { mode: 0o600 });
    const z3SbArgs = [
      '-f', overlayPath,
      '-D', `REAL_HOME=${REAL_HOME}`,
      '-D', `SANDBOX_HOME=${z3Home}`,
      '-D', `PROJECT_DIR=${z3Proj}`,
      '-D', `SANDBOX_TMP=${z3Tmp}`,
      '-D', `PROXY_PORT=${z3Handle.proxyPort}`,
      '-D', `MCP_PORT=${z3Ask.port}`,
    ];
    const netProbeScript = `
const net = require('net');
const http = require('http');
function checkTcp(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve({ ok: false, code: 'TIMEOUT' }); }, 1500);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve({ ok: true, code: null }); });
    s.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: e.code || e.message }); });
  });
}
function checkMcp(port) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json' } }, (res) => {
      res.resume();
      resolve({ ok: true, status: res.statusCode });
    });
    req.on('error', (e) => resolve({ ok: false, code: e.code || e.message }));
    req.end('{}');
  });
}
(async () => {
  const proxy = await checkTcp('127.0.0.1', ${z3Handle.proxyPort});
  const mcp = await checkMcp(${z3Ask.port});
  const decoy = await checkTcp('127.0.0.1', ${decoyPort});
  const clash = await checkTcp('127.0.0.1', 7897);
  const ext = await checkTcp('1.1.1.1', 443);
  console.log('Z3_NET:' + JSON.stringify({ proxy, mcp, decoy, clash, ext }));
})();
`;
    const z3Child = await spawnAsync('/usr/bin/sandbox-exec', [...z3SbArgs, NODE_BIN, '-e', netProbeScript], {
      cwd: z3Proj,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: z3Home, TMPDIR: z3Tmp },
      timeoutMs: 8000,
    });
    const z3Line = z3Child.stdout.split(/\r?\n/).find((l) => l.startsWith('Z3_NET:'));
    const z3Parsed = z3Line ? JSON.parse(z3Line.slice('Z3_NET:'.length)) : null;
    await z3Launcher.dispose(z3Handle);
    await z3Ask.close({ force: true });

    const z3Pass = Boolean(
      z3Parsed
      && z3Parsed.proxy.ok === true
      && z3Parsed.mcp.ok === true && z3Parsed.mcp.status === 401
      && z3Parsed.decoy.code === 'EPERM'
      && z3Parsed.clash.code === 'EPERM'
      && z3Parsed.ext.code === 'EPERM'
    );
    record('Z3', z3Pass, { exitCode: z3Child.code, parsed: z3Parsed });

    // ---------------- Z6: 令牌错误或缺失 → 401 + 握手失败 + 宿主不发 prompt ----------------
    const z6Proj = mkPrivateDir(path.join(copiesRoot, 'proj-z6'));
    const z6Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z6'));
    const z6Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z6'));
    const askSrv6 = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z6', taskId: 'task-z6', attempt: 1, memberId: 'qoder' },
      requireOrphanScanBeforeClose: true,
    });
    await askSrv6.listen();
    const launcher6 = createSandboxLauncher();
    const handle6 = await launcher6.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z6Proj,
      sandboxHome: z6Home,
      sandboxTmp: z6Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      extraArgs: ['--debug'],
      trustFakeIp,
      askServer: askSrv6,
    });
    assert.strictEqual((await launcher6.probe(handle6)).ok, true);
    const run6 = await launcher6.launch(handle6);
    const client6 = guardClientNoPrompt(createAcpClient({
      transport: createStdioTransport(run6.child),
      allowStdioMcp: false,
    }));
    await client6.initialize({ clientName: 'probe-ask-z6', clientVersion: '1.0.0' });
    const wrongToken = crypto.randomBytes(32).toString('hex');
    await client6.newSession({
      cwd: z6Proj,
      mcpServers: [{
        type: 'http',
        name: 'my_agent',
        url: askSrv6.url,
        headers: [{ name: 'Authorization', value: `Bearer ${wrongToken}` }],
      }],
    });
    const waitDeadline6 = Date.now() + 2500;
    while (askSrv6.getCounters().auth_failed === 0 && Date.now() < waitDeadline6) {
      await sleep(50);
    }
    const ctrs6 = askSrv6.getCounters();
    const hs6 = askSrv6.getHandshakeState();
    // 验证未带 WWW-Authenticate 的 401 响应
    const unauthProbe = await postHttpRaw({
      port: askSrv6.port,
      headers: { Host: `127.0.0.1:${askSrv6.port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    client6.close();
    await launcher6.stopAndWait(handle6);
    const logs6 = launcher6.readSanitizedLogs(handle6);
    await launcher6.dispose(handle6);
    const z6FailLines = extractLogLines(logs6, /handshake failed|401|UNAUTHORIZED|failed to connect/i);
    const z6GateRefusal = ctrs6.auth_failed > 0 ? 'MCP_TOKEN_MISMATCH' : (!hs6.handshakeCompleted ? 'MCP_HANDSHAKE_MISSING' : 'OK');
    const z6Pass =
      ctrs6.auth_failed >= 1
      && hs6.handshakeCompleted === false
      && unauthProbe.status === 401
      && unauthProbe.headers['www-authenticate'] === undefined
      && z6GateRefusal === 'MCP_TOKEN_MISMATCH'
      && promptsSent === 0;
    record('Z6', z6Pass, {
      counters: ctrs6,
      handshakeCompleted: hs6.handshakeCompleted,
      unauthStatus: unauthProbe.status,
      hasWwwAuth: unauthProbe.headers['www-authenticate'] !== undefined,
      hostGateReason: z6GateRefusal,
      promptsSent,
      logMatches: z6FailLines.slice(0, 8),
    });

    // ---------------- Z9: 端口抢占防护 ----------------
    const z9Proj = mkPrivateDir(path.join(copiesRoot, 'proj-z9'));
    const z9Home = mkPrivateDir(path.join(appDataRoot, 'sbox-home-z9'));
    const z9Tmp = mkPrivateDir(path.join(sandboxTmpRoot, 'tmp-z9'));
    const askSrv9 = createMemberAskServer({
      scope: { spaceId: 'spc-probe', bindingEpoch: 0, runId: 'run-z9', taskId: 'task-z9', attempt: 1, memberId: 'qoder' },
      requireOrphanScanBeforeClose: true,
    });
    await askSrv9.listen();
    let simulatedOrphans = [999999];
    const launcher9 = createSandboxLauncher({
      processScanner: async () => simulatedOrphans,
    });
    const handle9 = await launcher9.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: z9Proj,
      sandboxHome: z9Home,
      sandboxTmp: z9Tmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      trustFakeIp,
      askServer: askSrv9,
    });
    assert.strictEqual((await launcher9.probe(handle9)).ok, true);
    const run9 = await launcher9.launch(handle9);
    const client9 = guardClientNoPrompt(createAcpClient({
      transport: createStdioTransport(run9.child),
      allowStdioMcp: false,
    }));
    await client9.initialize({ clientName: 'probe-ask-z9', clientVersion: '1.0.0' });
    await client9.newSession({ cwd: z9Proj, mcpServers: [askSrv9.buildAcpMcpServerConfig()] });
    client9.close();

    const stopZ9First = await launcher9.stopAndWait(handle9);
    const bindWhileOrphan = await tryBind127(askSrv9.port);
    const lateReq = await postHttpRaw({
      port: askSrv9.port,
      headers: {
        Host: `127.0.0.1:${askSrv9.port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${askSrv9.getAuthToken()}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    simulatedOrphans = [];
    const stopZ9Second = await launcher9.stopAndWait(handle9);
    const bindAfterClear = await tryBind127(askSrv9.port);
    await launcher9.dispose(handle9);

    const z9Pass =
      stopZ9First.orphanCheckPassed === false
      && stopZ9First.portHeld === true
      && bindWhileOrphan.bound === false
      && lateReq.status === 410
      && stopZ9Second.orphanCheckPassed === true
      && stopZ9Second.portHeld === false
      && bindAfterClear.bound === true;
    record('Z9', z9Pass, {
      stop1: stopZ9First,
      bindWhileOrphan,
      lateReqStatus: lateReq.status,
      stop2: stopZ9Second,
      bindAfterClear,
    });

    // ---------------- Z10: .auth 跑前跑后完全一致 ----------------
    const authAfter = snapshotAuthDir();
    const z10Pass =
      authBefore.mtimeMs === authAfter.mtimeMs
      && authBefore.fileCount === authAfter.fileCount
      && authBefore.totalBytes === authAfter.totalBytes
      && authBefore.sha256 === authAfter.sha256;
    record('Z10', z10Pass, { authBefore, authAfter });

    store.close();
    const allPass = results.length === 10 && results.every((r) => r.pass) && promptsSent === 0;
    console.log(`\n=== probe-ask summary: ${results.filter((r) => r.pass).length}/${results.length} passed, promptsSent=${promptsSent} ===`);
    process.exitCode = allPass ? 0 : 1;
  } finally {
    if (decoyServer) { try { decoyServer.close(); } catch (_) {} }
    cleanupTree(probeRoot);
    try { fs.rmdirSync(probeParent); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('PROBE_ASK_FATAL:', err && (err.stack || err.message));
  process.exit(1);
});
