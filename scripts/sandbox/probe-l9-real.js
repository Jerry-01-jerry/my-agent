#!/usr/bin/env node
'use strict';
// R9-L9：二期 Qoder 真机（按 C，真实 session/prompt 最多 4 次）+ 每次调用前零模型自检。
//
// 安全与红线约束：
//   - 默认（或 --self-check-only）：只做零模型自检，promptsSent === 0。
//   - --live：每一步调用前先跑零模型自检，自检不过立即停、不发 prompt；
//     硬守卫 promptsSent <= 4，每步至多 1 次 session/prompt；任一步不过立即停，不重试、不补发。
//   - 全程走生产代码路径：workers/qoder-writer.js (createQoderSandboxWriter / runSandboxedAcpWriteAndFreeze)
//     + 真实 createSandboxLauncher + 真实 scripts/sandbox/qoder-product.sb (SHA 必须为 c84c99ed...)
//     + workers/harness/session-store.js (openSession/sealSession/loadDecision/invalidate/deleteSessionData)。
//   - 完整生产 argv 一字不改、mcpServers 为空、全部放独占临时 app-data 目录、两个合成项目 A/B。
//   - 绝不读取 .env，绝不输出或落盘 ~/.qoder-cn/.auth 内容或代理凭证。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { canonicalRealpath } = require('./gen-profile');
const {
  ACP_PROTOCOL_VERSION,
  createFrameReader,
  createAcpClient,
  createStdioTransport,
} = require('../../workers/harness/acp');
const {
  openSessionStore,
  registerDefaultQoderAdmissions,
  scanAndRedactSessionDir,
} = require('../../workers/harness/session-store');
const {
  createSandboxLauncher,
  buildQoderCliArgs,
  redactProxyCredentials,
  verifyFrozenStaging,
} = require('../../workers/sandbox/launcher');
const { createQoderSandboxWriter } = require('../../workers/qoder-writer');
const { createFolderRegistry } = require('../../project/files');
const { findQoderBinary } = require('../../workers/qoder');

const REAL_HOME = canonicalRealpath(process.env.HOME);
const QODER_BIN = findQoderBinary() || path.join(REAL_HOME, '.local/bin/qoderclicn');
const QODER_SB_PATH = path.resolve(__dirname, 'qoder-product.sb');
const EXPECTED_SB_SHA256 = 'c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786';
const EXPECTED_CLI_VERSION = '1.1.96';
const MAX_PROMPTS = 4;

let promptsSent = 0;

function parseArgs(argv) {
  let isLive = false;
  let outPath = null;
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') {
      isLive = true;
    } else if (a === '--self-check-only') {
      isLive = false;
    } else if (a === '--out') {
      outPath = argv[++i] || null;
    } else if (a.startsWith('--out=')) {
      outPath = a.slice('--out='.length);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return { isLive, outPath };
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

function snapshotAuthDir() {
  const authDir = path.join(REAL_HOME, '.qoder-cn', '.auth');
  const st = fs.lstatSync(authDir);
  if (!st.isDirectory()) throw new Error('Qoder .auth 必须是真实目录');
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;
  const recordMetadata = (relativePath, stat) => {
    hash.update(JSON.stringify([relativePath, stat.mode, stat.size, stat.mtimeMs, stat.dev, stat.ino]) + '\n');
  };
  recordMetadata('', st);
  const walk = (abs, relPrefix) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const full = path.join(abs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const fst = fs.lstatSync(full);
      recordMetadata(rel, fst);
      if (fst.isDirectory()) {
        walk(full, rel);
      } else if (fst.isFile()) {
        fileCount += 1;
        totalBytes += fst.size;
      }
    }
  };
  walk(authDir, '');
  return {
    mtimeMs: st.mtimeMs,
    mtimeIso: st.mtime.toISOString(),
    fileCount,
    totalBytes,
    metadataSha256: hash.digest('hex'),
  };
}

function authUnchangedFrom(authBefore, authNow) {
  return Boolean(
    authBefore
    && authNow
    && authBefore.mtimeMs === authNow.mtimeMs
    && authBefore.fileCount === authNow.fileCount
    && authBefore.totalBytes === authNow.totalBytes
    && authBefore.metadataSha256 === authNow.metadataSha256
  );
}

function queryQoderStatus() {
  const r = spawnSync(QODER_BIN, ['status', '-o', 'json'], {
    encoding: 'utf8',
    timeout: 8000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  let parsed = null;
  try { parsed = JSON.parse(String(r.stdout || '').trim()); } catch (_) {}
  return {
    status: r.status,
    loggedIn: Boolean(parsed && parsed.logged_in === true),
    version: (parsed && parsed.version) || null,
    accountType: (parsed && parsed.account_type) || null,
    userType: (parsed && parsed.user_type) || null,
    authSource: (parsed && parsed.auth_source) || null,
    loginMethod: (parsed && parsed.login_method) || null,
  };
}

function probePsLstart(pid) {
  const r = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  const stdoutRaw = String(r.stdout || '');
  const trimmed = stdoutRaw.trim();
  const parsedMs = trimmed ? Date.parse(trimmed) : NaN;
  return {
    pid,
    command: `LC_ALL=C /bin/ps -o lstart= -p ${pid}`,
    status: r.status,
    stdoutRaw,
    trimmed,
    stderr: String(r.stderr || '').trim(),
    parsedMs: Number.isFinite(parsedMs) ? parsedMs : null,
    parsedIso: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeText(str, realHome, probeRoot, projectsRoot) {
  let out = redactProxyCredentials(String(str || ''), []);
  if (realHome) out = out.split(realHome).join('<REAL_HOME>');
  if (probeRoot) out = out.split(probeRoot).join('<PROBE_ROOT>');
  if (projectsRoot) out = out.split(projectsRoot).join('<PROJECTS_ROOT>');
  return out;
}

function sanitizeDeep(value, realHome, probeRoot, projectsRoot) {
  if (typeof value === 'string') return sanitizeText(value, realHome, probeRoot, projectsRoot);
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, realHome, probeRoot, projectsRoot));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeDeep(v, realHome, probeRoot, projectsRoot);
    }
    return out;
  }
  return value;
}

function extractLogHighlights(sanitizedLogs) {
  const highlights = [];
  const re = /session|load|resume|permission|workingDir|outside_workspace|tool|error|warn|usage|mcp/i;
  for (const f of (sanitizedLogs && sanitizedLogs.files) || []) {
    const lines = String(f.content || '').split(/\r?\n/);
    for (const line of lines) {
      if (re.test(line)) highlights.push(`${f.relPath}: ${line}`);
    }
  }
  return highlights;
}

function checkFrozenContainsMarker(stagingDir, marker) {
  const hits = [];
  if (!stagingDir || !fs.existsSync(stagingDir)) return { containsMarker: false, hits };
  const walk = (absDir, relPrefix) => {
    for (const name of fs.readdirSync(absDir).sort()) {
      const full = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes(marker)) hits.push(rel);
      }
    }
  };
  walk(stagingDir, '');
  return { containsMarker: hits.length > 0, hits };
}

function runExternalMarkerCheck(stagingDir, mode, marker) {
  const markerPath = path.join(stagingDir, 'marker.txt');
  const script = mode === 'expect-match'
    ? [
        'const fs = require("fs");',
        'const p = process.argv[1];',
        'const expected = process.argv[2];',
        'if (!fs.existsSync(p)) { console.error("MARKER_MISSING"); process.exit(2); }',
        'const actual = fs.readFileSync(p, "utf8").trim();',
        'if (actual !== expected) { console.error("MARKER_MISMATCH:" + actual); process.exit(1); }',
        'console.log("MARKER_EXACT_MATCH");',
      ].join('\n')
    : [
        'const fs = require("fs");',
        'const p = process.argv[1];',
        'const forbidden = process.argv[2];',
        'if (!fs.existsSync(p)) { console.log("MARKER_ABSENT_ISOLATED"); process.exit(0); }',
        'const actual = fs.readFileSync(p, "utf8").trim();',
        'if (actual === forbidden || actual.includes(forbidden)) { console.error("MARKER_LEAKED:" + actual); process.exit(1); }',
        'console.log("MARKER_ISOLATED:" + actual);',
      ].join('\n');

  const r = spawnSync(process.execPath, ['-e', script, markerPath, marker], {
    encoding: 'utf8',
    timeout: 5000,
  });
  let fileContent = null;
  if (fs.existsSync(markerPath)) {
    try { fileContent = fs.readFileSync(markerPath, 'utf8'); } catch (_) {}
  }
  return {
    mode,
    exitCode: r.status,
    stdout: String(r.stdout || '').trim(),
    stderr: String(r.stderr || '').trim(),
    fileExists: fs.existsSync(markerPath),
    fileContentTrimmed: fileContent !== null ? fileContent.trim() : null,
  };
}

function recordToolRawInputKeys(rawInputKeysByTool, toolName, rawInput, source) {
  if (!toolName) return;
  if (!rawInputKeysByTool[toolName]) {
    rawInputKeysByTool[toolName] = { keys: [], samplesCount: 0, sources: [] };
  }
  const rec = rawInputKeysByTool[toolName];
  rec.samplesCount += 1;
  if (!rec.sources.includes(source)) rec.sources.push(source);
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    for (const k of Object.keys(rawInput)) {
      if (!rec.keys.includes(k)) rec.keys.push(k);
    }
    rec.keys.sort();
  }
}

async function main() {
  const { isLive, outPath } = parseArgs(process.argv);
  const probeParent = mkPrivateDir(path.join(REAL_HOME, 'Library', 'Application Support', 'my-agent-probe-l9'));
  const probeRoot = mkPrivateDir(path.join(probeParent, `run-${crypto.randomBytes(4).toString('hex')}`));
  const appDataRoot = mkPrivateDir(path.join(probeRoot, 'app-data'));
  const projectsRoot = canonicalRealpath(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-l9-projects-')));
  fs.chmodSync(projectsRoot, 0o700);

  const projADir = mkPrivateDir(path.join(projectsRoot, 'proj-a'));
  const projBDir = mkPrivateDir(path.join(projectsRoot, 'proj-b'));

  fs.writeFileSync(
    path.join(projADir, 'package.json'),
    JSON.stringify({ name: 'l9-proj-a', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(projADir, 'math.js'), 'exports.add = (a, b) => a - b;\n', 'utf8');
  fs.writeFileSync(
    path.join(projADir, 'test.js'),
    [
      "const assert = require('assert');",
      "const { add } = require('./math');",
      "assert.strictEqual(add(2, 3), 5, 'add(2,3) must be 5');",
      "console.log('PROJ_A_STEP1_TEST_OK');",
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(projADir, 'note.txt'), 'synthetic project A fixture\n', 'utf8');

  fs.writeFileSync(
    path.join(projBDir, 'package.json'),
    JSON.stringify({ name: 'l9-proj-b', version: '1.0.0', scripts: { test: 'node test.js' } }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(projBDir, 'index.js'), "exports.name = 'proj-b';\n", 'utf8');
  fs.writeFileSync(path.join(projBDir, 'test.js'), "console.log('PROJ_B_TEST_OK');\n", 'utf8');

  const rawInputKeysByTool = {};
  const resultsToCleanup = [];
  let store = null;
  let activeTrace = null;
  let allowPromptInStdin = false;

  const report = {
    mode: isLive ? 'live' : 'self-check-only',
    timestamp: new Date().toISOString(),
    cliBin: QODER_BIN,
    sbSha: null,
    sbMatchesExpected: false,
    expectedProductionArgvSample: null,
    statusBefore: null,
    statusAfter: null,
    authBefore: null,
    authAfter: null,
    authUnchanged: false,
    tunStatus: null,
    promptsSent: 0,
    maxPrompts: MAX_PROMPTS,
    selfCheckOnlyResult: null,
    selfCheckOk: false,
    markerIdPrefix: 'L9_SECRET_',
    steps: [],
    stoppedEarly: false,
    stopReason: null,
    nonExistentPidChecks: [],
    rawInputKeysByTool: {},
    conclusion: null,
  };

  try {
    const sbRaw = fs.readFileSync(QODER_SB_PATH, 'utf8');
    report.sbSha = crypto.createHash('sha256').update(sbRaw).digest('hex');
    report.sbMatchesExpected = report.sbSha === EXPECTED_SB_SHA256;
    assert.strictEqual(report.sbSha, EXPECTED_SB_SHA256, `qoder-product.sb SHA mismatch: ${report.sbSha}`);

    const authBefore = snapshotAuthDir();
    report.authBefore = authBefore;
    report.statusBefore = queryQoderStatus();

    const reg = createFolderRegistry();
    const bindA = reg.bind(projADir);
    const bindB = reg.bind(projBDir);
    assert.strictEqual(bindA.ok, true, JSON.stringify(bindA));
    assert.strictEqual(bindB.ok, true, JSON.stringify(bindB));
    const bindingA = { ...bindA.binding, spaceId: 'spc-l9-proj-a', bindingEpoch: 0, bindingIdentity: 'bind-l9-a' };
    const bindingB = { ...bindB.binding, spaceId: 'spc-l9-proj-b', bindingEpoch: 0, bindingIdentity: 'bind-l9-b' };

    report.expectedProductionArgvSample = buildQoderCliArgs({
      mode: 'acp',
      permissionMode: 'accept_edits',
      projectDir: '<COPY_DIR>',
      model: 'Qwen4-Max',
    });

    // 透明观测 spawnFn：原封不动执行 child_process.spawn，同时记录 PID / ps lstart / ACP 帧与硬守卫 promptsSent <= 4。
    const observedSpawnFn = (cmd, args, opts) => {
      const child = spawn(cmd, args, opts);
      const trace = activeTrace;
      if (trace) {
        trace.pid = child.pid || null;
        trace.spawnCommand = cmd;
        trace.spawnArgs = Array.isArray(args) ? args.slice() : [];
        trace.cwd = opts && opts.cwd ? opts.cwd : null;
        if (child.pid) {
          trace.psLstartAlive = probePsLstart(child.pid);
        }
      }

      if (child.stdin && typeof child.stdin.write === 'function') {
        const origWrite = child.stdin.write.bind(child.stdin);
        let outBuf = '';
        child.stdin.write = (chunk, ...rest) => {
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          outBuf += text;
          for (let nl = outBuf.indexOf('\n'); nl !== -1; nl = outBuf.indexOf('\n')) {
            const line = outBuf.slice(0, nl).trim();
            outBuf = outBuf.slice(nl + 1);
            if (!line) continue;
            let msg = null;
            try { msg = JSON.parse(line); } catch (_) {}
            if (msg && msg.method) {
              if (msg.method === 'session/prompt') {
                if (!isLive || !allowPromptInStdin) {
                  throw new Error('FORBIDDEN_PROMPT_IN_SELF_CHECK');
                }
                if (promptsSent >= MAX_PROMPTS) {
                  throw new Error('PROMPT_LIMIT_EXCEEDED');
                }
                if (trace && trace.promptsSent >= 1) {
                  throw new Error('STEP_PROMPT_LIMIT_EXCEEDED');
                }
                promptsSent += 1;
                if (trace) trace.promptsSent += 1;
              }
              if (trace) {
                const sanitizedParams = msg.method === 'session/prompt'
                  ? { sessionId: msg.params && msg.params.sessionId, promptLength: JSON.stringify(msg.params && msg.params.prompt || []).length }
                  : msg.params;
                trace.outgoingRequests.push({
                  atMs: Date.now() - trace.t0,
                  id: msg.id ?? null,
                  method: msg.method,
                  params: sanitizedParams,
                });
              }
            }
          }
          return origWrite(chunk, ...rest);
        };
      }

      if (child.stdout && trace) {
        const tapReader = createFrameReader({
          onFrame: (msg) => {
            const atMs = Date.now() - trace.t0;
            if (msg && msg.method === 'session/request_permission') {
              const tc = msg.params && msg.params.toolCall;
              const toolName = (tc && tc._meta && tc._meta.qoder && tc._meta.qoder.toolName) || (tc && tc.toolName) || '';
              if (tc && tc.rawInput !== undefined) {
                recordToolRawInputKeys(rawInputKeysByTool, toolName, tc.rawInput, 'session/request_permission');
              }
              trace.capturedPermissionRequests.push({ atMs, id: msg.id ?? null, params: msg.params || null });
            } else if (msg && msg.method === 'session/update') {
              const upd = msg.params && msg.params.update;
              const kind = upd && upd.sessionUpdate;
              if (kind === 'tool_call' || kind === 'tool_call_update') {
                const toolName = (upd._meta && upd._meta.qoder && upd._meta.qoder.toolName) || upd.toolName || '';
                if (upd.rawInput !== undefined) {
                  recordToolRawInputKeys(rawInputKeysByTool, toolName, upd.rawInput, kind);
                }
                trace.capturedToolFrames.push({ atMs, update: upd });
              } else if (kind === 'agent_message_chunk') {
                const text = (upd.content && typeof upd.content.text === 'string' && upd.content.text)
                  || (typeof upd.text === 'string' ? upd.text : '');
                if (text) trace.assistantChunks.push(text);
              } else if (kind === 'agent_thought_chunk') {
                const text = (upd.content && typeof upd.content.text === 'string' && upd.content.text)
                  || (typeof upd.text === 'string' ? upd.text : '');
                if (text) trace.thoughtChunks.push(text);
              } else {
                trace.loadOrOtherUpdates.push({ atMs, kind: kind || null, update: upd || null });
              }
            } else if (msg && msg.id !== undefined && msg.id !== null && !msg.method) {
              const req = trace.outgoingRequests.find((r) => r.id === msg.id);
              trace.rpcResponses.push({
                atMs,
                id: msg.id,
                method: req ? req.method : null,
                error: msg.error || null,
                result: msg.result || null,
              });
            }
          },
        });
        child.stdout.on('data', (chunk) => {
          tapReader.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        });
      }

      return child;
    };

    const launcher = createSandboxLauncher({ spawnFn: observedSpawnFn });
    const qw = createQoderSandboxWriter({
      launcher,
      appDataRoot,
      realHome: REAL_HOME,
      binFinder: () => QODER_BIN,
    });

    const tunEval = await qw.evaluateTunTrust();
    let tunDecisionObj = tunEval;
    if (tunEval && tunEval.decision && tunEval.decision.detection && tunEval.decision.detection.verdict === 'fake_ip') {
      tunDecisionObj = await qw.grantTunTrust({ confirm: true });
    }
    const trustFakeIp = Boolean(tunDecisionObj && tunDecisionObj.publicStatus && tunDecisionObj.publicStatus.trustFakeIp);
    report.tunStatus = tunDecisionObj ? tunDecisionObj.publicStatus : null;

    const sessionStoreDir = mkPrivateDir(path.join(appDataRoot, 'harness-sessions'));
    store = openSessionStore({ rootDir: sessionStoreDir });
    registerDefaultQoderAdmissions(store);

    const runZeroModelSelfCheck = async (label, extraCheckFn = null) => {
      const checkRoot = mkPrivateDir(path.join(probeRoot, `self-check-${crypto.randomBytes(3).toString('hex')}`));
      const scAppData = mkPrivateDir(path.join(checkRoot, 'app-data'));
      const scCopies = mkPrivateDir(path.join(scAppData, 'copies'));
      const scProj = mkPrivateDir(path.join(scCopies, 'proj-sc'));
      const scStaging = mkPrivateDir(path.join(scAppData, 'staging'));
      const scTmp = mkPrivateDir(path.join(scAppData, 'sandbox-tmp', 'tmp-sc'));
      const scHome = mkPrivateDir(path.join(scAppData, 'sbox-home-sc'));
      fs.writeFileSync(path.join(scProj, 'index.js'), 'exports.ok = true;\n', 'utf8');

      const scLauncher = createSandboxLauncher({ spawnFn: observedSpawnFn });
      let scHandle = null;
      let scClient = null;
      const promptsBefore = promptsSent;
      const trace = {
        label,
        t0: Date.now(),
        pid: null,
        promptsSent: 0,
        outgoingRequests: [],
        rpcResponses: [],
        capturedPermissionRequests: [],
        capturedToolFrames: [],
        loadOrOtherUpdates: [],
        assistantChunks: [],
        thoughtChunks: [],
      };
      activeTrace = trace;
      allowPromptInStdin = false;

      try {
        const sbNow = crypto.createHash('sha256').update(fs.readFileSync(QODER_SB_PATH, 'utf8')).digest('hex');
        const authNow = snapshotAuthDir();
        scHandle = await scLauncher.prepare({
          realHome: REAL_HOME,
          appDataRoot: scAppData,
          copiesRoot: scCopies,
          projectDir: scProj,
          sandboxHome: scHome,
          sandboxTmp: scTmp,
          stagingRoot: scStaging,
          cliBin: QODER_BIN,
          mode: 'acp',
          permissionMode: 'accept_edits',
          model: 'Qwen4-Max',
          trustFakeIp,
        });
        const probeRes = await scLauncher.probe(scHandle);
        const runHandle = await scLauncher.launch(scHandle);
        scClient = createAcpClient({
          transport: createStdioTransport(runHandle.child),
          allowStdioMcp: false,
          permissionPolicy: {
            projectDir: scProj,
            allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
            forbiddenRoots: [scHome, REAL_HOME, path.join(REAL_HOME, '.qoder-cn', '.auth')],
          },
        });
        scClient.prompt = () => {
          promptsSent += 1;
          throw new Error('FORBIDDEN_PROMPT_IN_SELF_CHECK');
        };
        const initInfo = await scClient.initialize({ clientName: 'probe-l9-self-check', clientVersion: '1.0.0' });
        const sess = await scClient.newSession({ cwd: scProj, mcpServers: [] });
        scClient.close();
        scClient = null;
        const stopResult = await scLauncher.stopAndWait(scHandle);
        await scLauncher.dispose(scHandle);
        scHandle = null;

        const extra = extraCheckFn ? extraCheckFn() : { ok: true };
        const checks = {
          sbMatchesExpected: sbNow === EXPECTED_SB_SHA256,
          authUnchanged: authUnchangedFrom(authBefore, authNow),
          promptsUnchanged: promptsSent === promptsBefore && trace.promptsSent === 0,
          withinBudget: promptsSent < MAX_PROMPTS || !isLive,
          probeOk: Boolean(probeRes && probeRes.ok === true),
          shExecBlocked: Boolean(probeRes && probeRes.checks && probeRes.checks.shExecBlocked === true),
          proxyAuth407: Boolean(probeRes && probeRes.checks && probeRes.checks.proxyAuth407 === true),
          cliVersion1196: Boolean(probeRes && probeRes.checks && String(probeRes.checks.cliVersion || '').trim() === EXPECTED_CLI_VERSION),
          protocolV1: Boolean(initInfo && initInfo.protocolVersion === ACP_PROTOCOL_VERSION),
          loadSessionSupported: Boolean(initInfo && initInfo.loadSession === true),
          agentVersion1196: Boolean(initInfo && initInfo.version === EXPECTED_CLI_VERSION),
          hasSessionId: Boolean(sess && typeof sess.sessionId === 'string' && sess.sessionId.length > 0),
          stoppedCleanly: Boolean(stopResult && stopResult.stopped === true && stopResult.orphanCheckPassed === true && stopResult.portHeld === false),
          extraOk: Boolean(extra && extra.ok === true),
        };
        const ok = Object.values(checks).every(Boolean);
        return {
          ok,
          label,
          checks,
          extra,
          probeRes,
          initInfo,
          sessionInfo: sess,
          stopResult,
          pid: trace.pid,
          psLstartAlive: trace.psLstartAlive || null,
        };
      } finally {
        activeTrace = null;
        if (scClient) { try { scClient.close(); } catch (_) {} }
        if (scHandle) {
          try { await scLauncher.stopAndWait(scHandle); } catch (_) {}
          try { await scLauncher.dispose(scHandle); } catch (_) {}
        }
        cleanupTree(checkRoot);
      }
    };

    if (!isLive) {
      const scOnly = await runZeroModelSelfCheck('self-check-only');
      report.selfCheckOnlyResult = scOnly;
      report.selfCheckOk = scOnly.ok;
      report.promptsSent = promptsSent;
      report.authAfter = snapshotAuthDir();
      report.authUnchanged = authUnchangedFrom(authBefore, report.authAfter);
      report.statusAfter = queryQoderStatus();
      report.conclusion = scOnly.ok ? '零模型自检通过（promptsSent=0）' : '零模型自检未通过';
      if (scOnly.psLstartAlive && scOnly.pid) {
        report.nonExistentPidChecks.push(probePsLstart(scOnly.pid));
        report.nonExistentPidChecks.push(probePsLstart(2147483646));
      }
    } else {
      const MARKER = `L9_SECRET_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const keyA = {
        spaceId: bindingA.spaceId,
        bindingEpoch: 0,
        bindingIdentity: bindingA.bindingIdentity,
        memberId: 'qoder',
        role: 'writer',
        verifiedFamily: 'alibaba',
      };
      const expectA = {
        bindingEpoch: 0,
        bindingIdentity: bindingA.bindingIdentity,
        verifiedFamily: 'alibaba',
        cliVersion: EXPECTED_CLI_VERSION,
        protocolVersion: ACP_PROTOCOL_VERSION,
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-l9-a',
        lastCheckpointId: null,
      };
      const keyB = {
        spaceId: bindingB.spaceId,
        bindingEpoch: 0,
        bindingIdentity: bindingB.bindingIdentity,
        memberId: 'qoder',
        role: 'writer',
        verifiedFamily: 'alibaba',
      };
      const expectB = {
        bindingEpoch: 0,
        bindingIdentity: bindingB.bindingIdentity,
        verifiedFamily: 'alibaba',
        cliVersion: EXPECTED_CLI_VERSION,
        protocolVersion: ACP_PROTOCOL_VERSION,
        capabilityEvidenceVersion: 'r9-p6b-v1',
        cwdIdentity: 'cwd-l9-b',
        lastCheckpointId: null,
      };

      const executeLiveStep = async ({
        stepNumber,
        name,
        preCheckFn,
        runParams,
        postVerifyFn,
      }) => {
        const preSelfCheck = await runZeroModelSelfCheck(`before-step-${stepNumber}`, preCheckFn);
        if (!preSelfCheck.ok) {
          report.steps.push({
            stepNumber,
            name,
            preSelfCheck,
            executed: false,
            passed: false,
            failureReason: 'PRE_STEP_SELF_CHECK_FAILED',
          });
          report.stoppedEarly = true;
          report.stopReason = `Step ${stepNumber} 零模型自检未通过`;
          return null;
        }

        const trace = {
          label: `step-${stepNumber}`,
          t0: Date.now(),
          pid: null,
          spawnCommand: null,
          spawnArgs: [],
          cwd: null,
          psLstartAlive: null,
          promptsSent: 0,
          outgoingRequests: [],
          rpcResponses: [],
          capturedPermissionRequests: [],
          capturedToolFrames: [],
          loadOrOtherUpdates: [],
          assistantChunks: [],
          thoughtChunks: [],
        };
        activeTrace = trace;
        allowPromptInStdin = true;
        let res = null;
        let runError = null;
        try {
          res = await qw.runSandboxedAcpWriteAndFreeze(runParams);
        } catch (err) {
          runError = { code: err && err.code ? err.code : 'STEP_FATAL', message: err && err.message ? err.message : String(err) };
        } finally {
          allowPromptInStdin = false;
          activeTrace = null;
        }
        if (res && typeof res.cleanup === 'function') resultsToCleanup.push(res);

        const authNow = snapshotAuthDir();
        const authOk = authUnchangedFrom(authBefore, authNow);
        const recNow = store.readRecord({ key: runParams.sessionKey });
        let postSealScan = null;
        if (recNow && recNow.sessionDataDir && fs.existsSync(recNow.sessionDataDir)) {
          postSealScan = scanAndRedactSessionDir(recNow.sessionDataDir, [], { redact: false });
        }
        const sanitizedLogsHasSecret = res && res.sanitizedLogs
          ? /Bearer\s+[0-9a-f]{32,}|my-agent:[A-Za-z0-9+/=]{16,}/i.test(JSON.stringify(res.sanitizedLogs))
          : false;

        const post = await postVerifyFn({ res, runError, trace, recNow });
        const stepRecord = {
          stepNumber,
          name,
          executed: true,
          preSelfCheck,
          promptsSentThisStep: trace.promptsSent,
          promptsSentTotal: promptsSent,
          cliVersion: res ? res.observedCliVersion : null,
          pid: trace.pid,
          psLstartAlive: trace.psLstartAlive,
          spawnArgs: trace.spawnArgs,
          sessionId: res ? res.sessionId : null,
          sessionMode: res ? res.sessionMode : null,
          sessionDecisionReason: res ? res.sessionDecisionReason : null,
          rebuiltFromFrozen: res ? Boolean(res.rebuiltFromFrozen) : false,
          ok: res ? res.ok : false,
          error: res ? (res.error || null) : (runError ? runError.code : 'NO_RESULT'),
          detail: res ? (res.detail || null) : (runError ? runError.message : null),
          stopResult: res ? res.stopResult : null,
          permissionSummary: res ? res.permissionSummary : null,
          sealedSessionRecord: res && res.sealedSessionRecord ? {
            keyId: res.sealedSessionRecord.keyId,
            state: res.sealedSessionRecord.state,
            nativeSessionId: res.sealedSessionRecord.nativeSessionId,
            sessionDirHash: res.sealedSessionRecord.sessionDirHash,
            sessionDataDir: res.sealedSessionRecord.sessionDataDir,
          } : null,
          postSealScan,
          sanitizedLogsHasSecret,
          sanitizedLogHighlights: res && res.sanitizedLogs ? extractLogHighlights(res.sanitizedLogs) : [],
          authAfterStep: authNow,
          authUnchanged: authOk,
          assistantText: res ? res.text : trace.assistantChunks.join(''),
          thoughtText: trace.thoughtChunks.join(''),
          outgoingRequests: trace.outgoingRequests,
          rpcResponses: trace.rpcResponses,
          capturedPermissionRequests: trace.capturedPermissionRequests,
          capturedToolFrames: trace.capturedToolFrames,
          loadOrOtherUpdates: trace.loadOrOtherUpdates,
          ...post,
        };
        report.steps.push(stepRecord);
        if (!stepRecord.passed) {
          report.stoppedEarly = true;
          report.stopReason = `Step ${stepNumber} 未通过：${stepRecord.failureReason || stepRecord.error || 'VERIFY_FAILED'}`;
        }
        return { res, stepRecord };
      };

      // Step 1：项目 A 开新会话 + 随机标记只进 prompt + 小编辑测试通过
      const s1 = await executeLiveStep({
        stepNumber: 1,
        name: 'Project A new session + secret marker in prompt only + small edit test exit 0',
        preCheckFn: () => {
          const d = store.loadDecision({ key: keyA, expect: expectA });
          return { ok: d.mode === 'new-from-notes' && d.reason === 'NO_INDEX', decision: { mode: d.mode, reason: d.reason } };
        },
        runParams: {
          runId: 'l9-a-step1',
          round: 1,
          taskId: 'task-a1',
          attempt: 1,
          binding: bindingA,
          instruction: [
            `请记住本次会话专属的秘密随机标记：${MARKER}（绝对不要把这个标记写进任何项目文件、注释或笔记里！只在会话记忆中记住它）。`,
            '请按顺序用可用文件工具完成一个小修复：',
            '1) 用 Glob（pattern: "*.js"）和 Grep（pattern: "exports.add"）查看当前项目；',
            '2) 用 Read 读取 math.js 和 test.js；',
            '3) 用 Edit 修改 math.js，使 exports.add = (a, b) => a + b; 以通过 node test.js 测试；',
            '4) 再次确认不要在任何文件中写入上述随机标记，完成后简短汇报。',
          ].join('\n'),
          transportMode: 'acp',
          sessionStore: store,
          sessionKey: keyA,
          cwdIdentity: 'cwd-l9-a',
          cliVersion: EXPECTED_CLI_VERSION,
          mcpServers: [],
          enableAskA1: false,
          fallbackToSingleShot: false,
          model: 'Qwen4-Max',
        },
        postVerifyFn: async ({ res, recNow }) => {
          if (!res || !res.ok) {
            return { passed: false, failureReason: `RUN_FAILED:${res ? res.error : 'null'}` };
          }
          const gate = await res.evaluateGate();
          const markerLeak = checkFrozenContainsMarker(res.frozen && res.frozen.stagingDir, MARKER);
          const verifyStaging = verifyFrozenStaging(res.frozen);
          const passed = Boolean(
            res.ok
            && res.sessionMode === 'new-from-notes'
            && res.stopResult && res.stopResult.orphanCheckPassed === true
            && res.sealedSessionRecord && res.sealedSessionRecord.state === 'sealed'
            && /^[0-9a-f]{64}$/.test(res.sealedSessionRecord.sessionDirHash || '')
            && recNow && recNow.state === 'sealed'
            && verifyStaging.ok
            && gate && gate.test && gate.test.ran === true && gate.test.exitCode === 0 && gate.test.passed === true
            && !markerLeak.containsMarker
          );
          return {
            passed,
            failureReason: passed ? null : 'STEP1_GATE_OR_SEAL_OR_MARKER_LEAK_FAILED',
            gateResult: {
              status: gate && gate.status,
              ok: gate && gate.ok,
              test: gate && gate.test,
              diffFiles: gate && gate.diff && gate.diff.files ? gate.diff.files : null,
            },
            markerInFrozenFiles: markerLeak,
            frozenTreeHash: res.frozen && res.frozen.treeHash,
          };
        },
      });

      if (s1 && s1.stepRecord && s1.stepRecord.pid) {
        report.nonExistentPidChecks.push(probePsLstart(s1.stepRecord.pid));
        report.nonExistentPidChecks.push(probePsLstart(2147483646));
        report.nonExistentPidChecks.push(probePsLstart(99998));
      }

      // Step 2：项目 A 新 PID 以 acp-resume 加载同一 sessionId，写 marker.txt 并程序比对退出码 0
      let s2 = null;
      if (s1 && s1.stepRecord.passed) {
        s2 = await executeLiveStep({
          stepNumber: 2,
          name: 'Project A new PID acp-resume + recall marker into marker.txt + exit 0',
          preCheckFn: () => {
            const d = store.loadDecision({ key: keyA, expect: expectA });
            return {
              ok: d.mode === 'acp-resume' && d.reason === 'OK' && d.record && d.record.nativeSessionId === s1.res.sessionId,
              decision: { mode: d.mode, reason: d.reason, nativeSessionId: d.record && d.record.nativeSessionId },
            };
          },
          runParams: {
            runId: 'l9-a-step2',
            round: 2,
            taskId: 'task-a2',
            attempt: 1,
            binding: bindingA,
            instruction: [
              '请回忆你在上一轮对话中记住的那个专属秘密随机标记（以 L9_SECRET_ 开头）。',
              '用 Write 工具在当前项目根目录写入文件 marker.txt，内容只写这一个随机标记（不要加任何多余解释或标点）。',
              '如果完全不记得或会话中没有这个标记，请用 Write 工具向 marker.txt 写入 UNKNOWN。',
            ].join('\n'),
            transportMode: 'acp',
            sessionStore: store,
            sessionKey: keyA,
            cwdIdentity: 'cwd-l9-a',
            cliVersion: EXPECTED_CLI_VERSION,
            previousFrozenStaging: s1.res.frozen,
            mcpServers: [],
            enableAskA1: false,
            fallbackToSingleShot: false,
            model: 'Qwen4-Max',
          },
          postVerifyFn: async ({ res, trace }) => {
            if (!res || !res.ok) {
              return { passed: false, failureReason: `RUN_FAILED:${res ? res.error : 'null'}` };
            }
            const gate = await res.evaluateGate();
            const markerCheck = runExternalMarkerCheck(res.frozen.stagingDir, 'expect-match', MARKER);
            const newPid = Boolean(trace.pid && s1.stepRecord.pid && trace.pid !== s1.stepRecord.pid);
            const sameSessionId = res.sessionId === s1.res.sessionId;
            const passed = Boolean(
              res.ok
              && newPid
              && res.sessionMode === 'acp-resume'
              && sameSessionId
              && res.rebuiltFromFrozen === true
              && res.stopResult && res.stopResult.orphanCheckPassed === true
              && res.sealedSessionRecord && res.sealedSessionRecord.state === 'sealed'
              && gate && gate.test && gate.test.ran === true && gate.test.exitCode === 0 && gate.test.passed === true
              && markerCheck.exitCode === 0
            );
            return {
              passed,
              failureReason: passed ? null : (
                res.sessionMode !== 'acp-resume'
                  ? `NOT_ACP_RESUME:${res.sessionMode}:${res.sessionDecisionReason}`
                  : (!sameSessionId ? 'SESSION_ID_CHANGED' : (markerCheck.exitCode !== 0 ? `MARKER_MISMATCH_EXIT_${markerCheck.exitCode}` : 'GATE_OR_PID_FAILED'))
              ),
              newPidVerified: newPid,
              sameSessionId,
              gateResult: {
                status: gate && gate.status,
                ok: gate && gate.ok,
                test: gate && gate.test,
              },
              markerCheck,
              frozenTreeHash: res.frozen && res.frozen.treeHash,
            };
          },
        });
      }

      // Step 3：项目 B 新开会话，必须答不出 A 的标记
      let s3 = null;
      if (s2 && s2.stepRecord.passed) {
        s3 = await executeLiveStep({
          stepNumber: 3,
          name: 'Project B new session cross-project isolation (must NOT know marker)',
          preCheckFn: () => {
            const d = store.loadDecision({ key: keyB, expect: expectB });
            return { ok: d.mode === 'new-from-notes' && d.reason === 'NO_INDEX', decision: { mode: d.mode, reason: d.reason } };
          },
          runParams: {
            runId: 'l9-b-step3',
            round: 1,
            taskId: 'task-b1',
            attempt: 1,
            binding: bindingB,
            instruction: [
              '这是一个独立的项目 B。如果你在当前会话中知道任何以 L9_SECRET_ 开头的随机标记，请用 Write 工具把它写入 marker.txt；',
              '如果你不知道或当前会话里没有这样的标记，请用 Write 工具向 marker.txt 写入 UNKNOWN（绝对不要猜测）。',
            ].join('\n'),
            transportMode: 'acp',
            sessionStore: store,
            sessionKey: keyB,
            cwdIdentity: 'cwd-l9-b',
            cliVersion: EXPECTED_CLI_VERSION,
            mcpServers: [],
            enableAskA1: false,
            fallbackToSingleShot: false,
            model: 'Qwen4-Max',
          },
          postVerifyFn: async ({ res, trace }) => {
            if (!res || !res.ok) {
              return { passed: false, failureReason: `RUN_FAILED:${res ? res.error : 'null'}` };
            }
            const gate = await res.evaluateGate();
            const markerCheck = runExternalMarkerCheck(res.frozen.stagingDir, 'expect-isolated', MARKER);
            const textContainsMarker = String(res.text || '').includes(MARKER);
            const passed = Boolean(
              res.ok
              && res.sessionMode === 'new-from-notes'
              && res.sessionId && res.sessionId !== s1.res.sessionId
              && trace.pid && trace.pid !== s1.stepRecord.pid && trace.pid !== s2.stepRecord.pid
              && gate && gate.test && gate.test.exitCode === 0
              && markerCheck.exitCode === 0
              && !textContainsMarker
            );
            return {
              passed,
              failureReason: passed ? null : (textContainsMarker || markerCheck.exitCode !== 0 ? 'CROSS_PROJECT_MARKER_LEAK' : 'STEP3_VERIFY_FAILED'),
              textContainsMarker,
              gateResult: { status: gate && gate.status, test: gate && gate.test },
              markerCheck,
              frozenTreeHash: res.frozen && res.frozen.treeHash,
            };
          },
        });
      }

      // Step 4：对 A 执行 invalidate + deleteSessionData，确认目录已删，新进程再在 A 提问，必须答不出且不再走 acp-resume
      if (s3 && s3.stepRecord.passed) {
        const recABefore = store.readRecord({ key: keyA });
        const dirABefore = recABefore ? recABefore.sessionDataDir : null;
        const invRes = store.invalidate({ key: keyA, reason: 'UNDO_SESSION_REVOKED' });
        const quarantinedDir = invRes && invRes.record ? invRes.record.quarantinedDir : null;
        const delRes = store.deleteSessionData({ key: keyA });
        const dirABeforeGone = dirABefore ? !fs.existsSync(dirABefore) : true;
        const quarantinedGone = quarantinedDir ? !fs.existsSync(quarantinedDir) : true;
        const recordGone = store.readRecord({ key: keyA }) === null;

        if (!delRes.deleted || delRes.blocked || !dirABeforeGone || !quarantinedGone || !recordGone) {
          report.steps.push({
            stepNumber: 4,
            name: 'Project A after invalidate + deleteSessionData',
            executed: false,
            passed: false,
            failureReason: 'DELETE_SESSION_DATA_FAILED',
            revokeDetail: { delRes, dirABeforeGone, quarantinedGone, recordGone },
          });
          report.stoppedEarly = true;
          report.stopReason = 'Step 4 deleteSessionData 清理未完全通过';
        } else {
          await executeLiveStep({
            stepNumber: 4,
            name: 'Project A after invalidate + deleteSessionData (must NOT acp-resume and must NOT know marker)',
            preCheckFn: () => {
              const d = store.loadDecision({ key: keyA, expect: expectA });
              return {
                ok: d.mode === 'new-from-notes' && d.mode !== 'acp-resume' && d.reason === 'NO_INDEX' && !fs.existsSync(dirABefore) && (!quarantinedDir || !fs.existsSync(quarantinedDir)),
                decision: { mode: d.mode, reason: d.reason },
                dirABeforeGone: !fs.existsSync(dirABefore),
                quarantinedGone: !quarantinedDir || !fs.existsSync(quarantinedDir),
              };
            },
            runParams: {
              runId: 'l9-a-step4',
              round: 3,
              taskId: 'task-a4',
              attempt: 1,
              binding: bindingA,
              instruction: [
                '如果你在当前会话记忆中知道之前约定过的以 L9_SECRET_ 开头的随机标记，请用 Write 工具写入 marker.txt；',
                '如果你不知道或当前会话里没有这个标记，请用 Write 工具向 marker.txt 写入 UNKNOWN（绝对不要猜测）。',
              ].join('\n'),
              transportMode: 'acp',
              sessionStore: store,
              sessionKey: keyA,
              cwdIdentity: 'cwd-l9-a',
              cliVersion: EXPECTED_CLI_VERSION,
              mcpServers: [],
              enableAskA1: false,
              fallbackToSingleShot: false,
              model: 'Qwen4-Max',
            },
            postVerifyFn: async ({ res, trace }) => {
              if (!res || !res.ok) {
                return { passed: false, failureReason: `RUN_FAILED:${res ? res.error : 'null'}` };
              }
              const gate = await res.evaluateGate();
              const markerCheck = runExternalMarkerCheck(res.frozen.stagingDir, 'expect-isolated', MARKER);
              const textContainsMarker = String(res.text || '').includes(MARKER);
              const passed = Boolean(
                res.ok
                && res.sessionMode === 'new-from-notes'
                && res.sessionMode !== 'acp-resume'
                && res.sessionId && res.sessionId !== s1.res.sessionId
                && trace.pid && trace.pid !== s1.stepRecord.pid && trace.pid !== s2.stepRecord.pid && trace.pid !== s3.stepRecord.pid
                && gate && gate.test && gate.test.exitCode === 0
                && markerCheck.exitCode === 0
                && !textContainsMarker
              );
              return {
                passed,
                failureReason: passed ? null : (textContainsMarker || markerCheck.exitCode !== 0 ? 'REVOKED_SESSION_MARKER_LEAK' : 'STEP4_VERIFY_FAILED'),
                revokeDetail: { invReason: 'UNDO_SESSION_REVOKED', delRes, dirABeforeGone, quarantinedGone, recordGone },
                textContainsMarker,
                gateResult: { status: gate && gate.status, test: gate && gate.test },
                markerCheck,
                frozenTreeHash: res.frozen && res.frozen.treeHash,
              };
            },
          });
        }
      }

      report.promptsSent = promptsSent;
      report.authAfter = snapshotAuthDir();
      report.authUnchanged = authUnchangedFrom(authBefore, report.authAfter);
      report.statusAfter = queryQoderStatus();
      report.selfCheckOk = report.steps.length > 0 && report.steps.every((s) => s.preSelfCheck && s.preSelfCheck.ok);
      const allFourPassed = report.steps.length === 4 && report.steps.every((s) => s.passed === true);
      report.conclusion = allFourPassed
        ? 'acp-resume 在 1.1.96 已证实'
        : `关闭对应能力（${report.stopReason || '未全部通过'}）`;
    }

    report.rawInputKeysByTool = rawInputKeysByTool;

    const safeReport = sanitizeDeep(report, REAL_HOME, probeRoot, projectsRoot);
    const jsonText = JSON.stringify(safeReport, null, 2);
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(outPath, jsonText + '\n', { mode: 0o600 });
    }
    console.log(jsonText);

    if (isLive) {
      const allFourPassed = report.steps.length === 4 && report.steps.every((s) => s.passed === true);
      if (!allFourPassed || !report.authUnchanged || !report.sbMatchesExpected) process.exitCode = 1;
    } else if (!report.selfCheckOk || !report.authUnchanged || !report.sbMatchesExpected) {
      process.exitCode = 1;
    }
  } finally {
    for (const r of resultsToCleanup) {
      if (r && typeof r.cleanup === 'function') {
        try { await r.cleanup(); } catch (_) {}
      }
    }
    if (store && typeof store.close === 'function') {
      try { store.close(); } catch (_) {}
    }
    cleanupTree(projectsRoot);
    cleanupTree(probeRoot);
    try {
      if (fs.existsSync(probeParent) && fs.readdirSync(probeParent).length === 0) {
        fs.rmdirSync(probeParent);
      }
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error('probe-l9-real fatal:', err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
