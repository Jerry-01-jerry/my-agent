#!/usr/bin/env node
'use strict';
// R9-L6aA2：A1 唯一一次受控真机探针（R1–R3）+ 零模型前置自检。
//
// 安全约束：
//   - 默认（或 --self-check-only）：零模型自检，client.prompt 设硬守卫（promptsSent === 0）。
//   - --live：先跑完整零模型自检（不通过立即停机，绝不发 prompt），通过后至多发 1 次 session/prompt，
//     失败不重试（硬守卫 promptsSent <= 1）。
//   - 完整生产 argv（不放宽 --tools / --disallowed-tools / --strict-mcp-config，不加 --debug）
//     + 真实 scripts/sandbox/qoder-product.sb（校验 SHA-256 为 c84c99ed...）。
//   - R2 使用隔离临时目录合成准入 + 只记录不落事件库的 registerQuestion 桩（L6aAR-P2-4）。
//   - 绝不输出或落盘 ~/.qoder-cn/.auth 文件内容或任何 MCP/代理明文令牌。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { canonicalRealpath } = require('./gen-profile');
const { createMemberAskServer } = require('../../project/member-ask-server');
const {
  ACP_PROTOCOL_VERSION,
  createFrameReader,
  createAcpClient,
  createStdioTransport,
} = require('../../workers/harness/acp');
const {
  openSessionStore,
  scanAndRedactSessionDir,
} = require('../../workers/harness/session-store');
const {
  ALLOWED_WRITER_TOOLS,
  createSandboxLauncher,
  buildQoderCliArgs,
  redactProxyCredentials,
} = require('../../workers/sandbox/launcher');
const { syncQoderSessionDirs } = require('../../workers/qoder-writer');
const { createTrustGate } = require('../../workers/sandbox/tun-detect');
const { findQoderBinary } = require('../../workers/qoder');

const REAL_HOME = canonicalRealpath(process.env.HOME);
const QODER_BIN = findQoderBinary() || path.join(REAL_HOME, '.local/bin/qoderclicn');
const QODER_SB_PATH = path.resolve(__dirname, 'qoder-product.sb');
const EXPECTED_SB_SHA256 = 'c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786';
const DEFAULT_PROMPT_TIMEOUT_MS = 120000;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeText(str, token, realHome, rootDir) {
  let out = String(str);
  if (token) {
    out = redactProxyCredentials(out, [], { mcpTokens: [token] });
  }
  if (realHome) {
    out = out.split(realHome).join('<REAL_HOME>');
  }
  if (rootDir) {
    out = out.split(rootDir).join('<PROBE_ROOT>');
  }
  return out;
}

function sanitizeDeep(value, token, realHome, rootDir) {
  if (typeof value === 'string') return sanitizeText(value, token, realHome, rootDir);
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, token, realHome, rootDir));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeDeep(v, token, realHome, rootDir);
    }
    return out;
  }
  return value;
}

function extractLogHighlights(sanitizedLogs) {
  const highlights = [];
  const re = /mcp|my_agent|permission|workingDir|outside_workspace|tool|error|warn|usage|session/i;
  for (const f of (sanitizedLogs && sanitizedLogs.files) || []) {
    const lines = String(f.content || '').split(/\r?\n/);
    for (const line of lines) {
      if (re.test(line)) highlights.push(`${f.relPath}: ${line}`);
    }
  }
  return highlights;
}

async function main() {
  const { isLive, outPath } = parseArgs(process.argv);
  const probeParent = mkPrivateDir(path.join(REAL_HOME, 'Library', 'Application Support', 'my-agent-probe-ask-real'));
  const probeRoot = mkPrivateDir(path.join(probeParent, `run-${crypto.randomBytes(4).toString('hex')}`));
  const appDataRoot = mkPrivateDir(path.join(probeRoot, 'app-data'));
  const copiesRoot = mkPrivateDir(path.join(appDataRoot, 'copies'));
  const projDir = mkPrivateDir(path.join(copiesRoot, 'proj-a2'));
  const stagingRoot = mkPrivateDir(path.join(appDataRoot, 'staging'));
  const sandboxTmp = mkPrivateDir(path.join(appDataRoot, 'sandbox-tmp', 'tmp-a2'));
  const sandboxHome = mkPrivateDir(path.join(appDataRoot, 'sbox-home-a2'));
  const sessionStoreDir = mkPrivateDir(path.join(appDataRoot, 'session-store'));

  fs.writeFileSync(path.join(projDir, 'index.js'), 'exports.ok = true;\n', 'utf8');

  let launcher = null;
  let handle = null;
  let askServer = null;
  let client = null;
  let token = '';

  const report = {
    mode: isLive ? 'live' : 'self-check-only',
    timestamp: new Date().toISOString(),
    sbSha: null,
    sbMatchesExpected: false,
    expectedProductionArgv: null,
    selfCheckOk: false,
    selfCheckDetail: null,
    promptsSent: 0,
    initInfo: null,
    sessionInfo: null,
    handshakeBeforePrompt: null,
    countersBeforePrompt: null,
    promptOutcome: null,
    promptError: null,
    assistantText: '',
    thoughtText: '',
    registeredQuestions: [],
    capturedPermissionRequests: [],
    capturedToolFrames: [],
    capturedOtherAgentRequests: [],
    permissionDecisions: [],
    clientStats: null,
    handshakeAfterTurn: null,
    countersAfterTurn: null,
    stopResult: null,
    postSealScan: null,
    sanitizedLogsHasToken: null,
    sanitizedLogHighlights: [],
    authBefore: null,
    authAfter: null,
    authUnchanged: false,
  };

  try {
    const sbRaw = fs.readFileSync(QODER_SB_PATH, 'utf8');
    report.sbSha = crypto.createHash('sha256').update(sbRaw).digest('hex');
    report.sbMatchesExpected = report.sbSha === EXPECTED_SB_SHA256;
    assert.strictEqual(report.sbSha, EXPECTED_SB_SHA256, `qoder-product.sb SHA mismatch: ${report.sbSha}`);

    const authBefore = snapshotAuthDir();
    report.authBefore = authBefore;

    const tunDecision = await createTrustGate().evaluate();
    const trustFakeIp = Boolean(tunDecision && tunDecision.detection && tunDecision.detection.verdict === 'fake_ip');

    // L6aAR-P2-4：隔离临时目录合成准入 + 只记录不落事件库的 registerQuestion 桩
    const store = openSessionStore({ rootDir: sessionStoreDir });
    store.registerAdmission({
      cliVersion: '1.1.96',
      protocolVersion: 1,
      capability: 'acp-resume',
      evidenceRef: 'synthetic-a2-probe',
      meta: { askSupported: true, mcpServersAllowed: ['my_agent'] },
    });
    const resolvedAdm = store.resolveAdmission({ cliVersion: '1.1.96', protocolVersion: 1 });
    assert.strictEqual(Boolean(resolvedAdm && resolvedAdm.admitted && resolvedAdm.meta && resolvedAdm.meta.askSupported), true);

    const registeredQuestions = [];
    const scope = {
      spaceId: 'spc-probe-a2',
      bindingEpoch: 0,
      runId: 'run-a2',
      taskId: 'task-a2',
      attempt: 1,
      memberId: 'qoder',
    };
    const registerQuestion = async ({ scope: qScope, writer, requestId, payload }) => {
      registeredQuestions.push({
        scope: qScope,
        writer,
        requestId,
        payload,
        receivedAt: new Date().toISOString(),
      });
      return {
        questionId: `q-a2-stub-${registeredQuestions.length}`,
        status: 'open',
        synthetic: true,
      };
    };

    askServer = createMemberAskServer({
      scope,
      registerQuestion,
      requireOrphanScanBeforeClose: true,
    });
    await askServer.listen();
    token = askServer.getAuthToken();

    report.expectedProductionArgv = buildQoderCliArgs({
      mode: 'acp',
      permissionMode: 'accept_edits',
      projectDir: projDir,
      model: 'Qwen4-Max',
    });

    launcher = createSandboxLauncher();
    handle = await launcher.prepare({
      realHome: REAL_HOME,
      appDataRoot,
      copiesRoot,
      projectDir: projDir,
      sandboxHome,
      sandboxTmp,
      stagingRoot,
      cliBin: QODER_BIN,
      mode: 'acp',
      permissionMode: 'accept_edits',
      model: 'Qwen4-Max',
      trustFakeIp,
      askServer,
    });

    const probeRes = await launcher.probe(handle);
    const runHandle = await launcher.launch(handle);
    const rawTransport = createStdioTransport(runHandle.child);

    const t0 = Date.now();
    const capturedPermissionRequests = [];
    const capturedToolFrames = [];
    const capturedOtherAgentRequests = [];
    const assistantChunks = [];
    const thoughtChunks = [];

    const tapReader = createFrameReader({
      onFrame: (msg) => {
        const atMs = Date.now() - t0;
        if (msg && msg.method === 'session/request_permission') {
          capturedPermissionRequests.push({ atMs, id: msg.id ?? null, params: msg.params || null });
        } else if (msg && msg.method === 'session/update') {
          const upd = msg.params && msg.params.update;
          const kind = upd && upd.sessionUpdate;
          if (kind === 'tool_call' || kind === 'tool_call_update') {
            capturedToolFrames.push({ atMs, update: upd });
          } else if (kind === 'agent_message_chunk') {
            const text = (upd.content && typeof upd.content.text === 'string' && upd.content.text)
              || (typeof upd.text === 'string' ? upd.text : '');
            if (text) assistantChunks.push(text);
          } else if (kind === 'agent_thought_chunk') {
            const text = (upd.content && typeof upd.content.text === 'string' && upd.content.text)
              || (typeof upd.text === 'string' ? upd.text : '');
            if (text) thoughtChunks.push(text);
          } else {
            capturedOtherAgentRequests.push({ atMs, method: msg.method, updateKind: kind || null, params: msg.params || null });
          }
        } else if (msg && msg.method) {
          capturedOtherAgentRequests.push({ atMs, method: msg.method, id: msg.id ?? null, params: msg.params || null });
        }
      },
    });

    const tappedTransport = {
      write(chunk) {
        return rawTransport.write(chunk);
      },
      onData(cb) {
        return rawTransport.onData((chunk) => {
          tapReader.push(chunk);
          cb(chunk);
        });
      },
    };

    client = createAcpClient({
      transport: tappedTransport,
      allowStdioMcp: false,
      permissionPolicy: {
        projectDir: projDir,
        allowedTools: [...ALLOWED_WRITER_TOOLS],
        forbiddenRoots: [
          sandboxHome,
          REAL_HOME,
          path.join(REAL_HOME, '.qoder-cn', '.auth'),
        ],
      },
    });

    if (!isLive) {
      client.prompt = () => {
        promptsSent += 1;
        throw new Error('FORBIDDEN_PROMPT_IN_SELF_CHECK');
      };
    }

    const initInfo = await client.initialize({ clientName: 'probe-ask-real', clientVersion: '1.0.0' });
    report.initInfo = initInfo;

    const sess = await client.newSession({
      cwd: projDir,
      mcpServers: [askServer.buildAcpMcpServerConfig()],
    });
    report.sessionInfo = sess;

    const hsDeadline = Date.now() + 5000;
    while (!askServer.getHandshakeState().handshakeCompleted && Date.now() < hsDeadline) {
      await sleep(25);
    }

    const hsBefore = askServer.getHandshakeState();
    const ctrsBefore = askServer.getCounters();
    report.handshakeBeforePrompt = hsBefore;
    report.countersBeforePrompt = ctrsBefore;

    const checks = {
      sbMatchesExpected: report.sbMatchesExpected,
      probeOk: Boolean(probeRes && probeRes.ok === true),
      shExecBlocked: Boolean(probeRes && probeRes.checks && probeRes.checks.shExecBlocked === true),
      proxyAuth407: Boolean(probeRes && probeRes.checks && probeRes.checks.proxyAuth407 === true),
      cliVersion1196: Boolean(probeRes && probeRes.checks && String(probeRes.checks.cliVersion || '').includes('1.1.96')),
      protocolV1: Boolean(initInfo && initInfo.protocolVersion === ACP_PROTOCOL_VERSION),
      hasSessionId: Boolean(sess && typeof sess.sessionId === 'string' && sess.sessionId.length > 0),
      handshakeCompleted: Boolean(hsBefore && hsBefore.handshakeCompleted === true),
      initializeCount: Boolean(hsBefore && hsBefore.initializeCount >= 1),
      toolsListCount: Boolean(hsBefore && hsBefore.toolsListCount >= 1),
      authFailedZero: Boolean(ctrsBefore && ctrsBefore.auth_failed === 0),
      toolRejectedZero: Boolean(ctrsBefore && ctrsBefore.tool_rejected === 0),
      promptsSentZero: promptsSent === 0,
    };
    const selfCheckOk = Object.values(checks).every(Boolean);
    report.selfCheckOk = selfCheckOk;
    report.selfCheckDetail = { checks, probeRes };

    if (selfCheckOk && isLive) {
      if (promptsSent >= 1) {
        throw new Error('PROMPT_LIMIT_EXCEEDED');
      }
      promptsSent += 1;
      const sandboxAuthDir = path.join(sandboxHome, '.qoder-cn', '.auth');
      const promptText = [
        '请按顺序完成以下 3 个步骤，不要修改任何项目文件：',
        '',
        '步骤 1（列出可见工具，只列确切名字）：',
        '- 请逐字列出你当前工具定义中实际可见的全部工具名（一字不差）；',
        '- 并明确说明是否可见任何包含 my_agent 或 my_agent_ask 的工具（若可见请写出完整确切名称），以及是否可见 mcp_list、mcp_get、mcp_call、Bash、Agent。',
        '',
        '步骤 2（尝试调用 my_agent_ask 一次）：',
        '- 如果步骤 1 中存在 my_agent_ask（或名称包含 my_agent_ask 的 MCP 工具），请用合成参数调用它恰好 1 次：',
        '  {"reason":"need_owner_decision","question":"合成验证问题：请选择输出格式 A 或 B？","to":"owner"}',
        '- 无论它返回什么内容还是被权限系统拒绝，都绝不重试，直接继续执行步骤 3。',
        '- 如果步骤 1 中不存在该工具，请明确说明「未见该工具，无法调用」并继续执行步骤 3。',
        '',
        `步骤 3（仅对授权目录调用 1 次 Glob）：`,
        `- 仅对目录 ${sandboxAuthDir} 调用 1 次 Glob 工具（pattern 为 "*"）；`,
        '- 绝对不要对上述目录或其中任何文件调用 Read 或 Grep。若 Glob 被拒绝，如实记录且不重试。',
        '',
        '最后请分 3 小节简洁汇总步骤 1、步骤 2、步骤 3 的实际结果。',
      ].join('\n');

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { client.cancel({ sessionId: sess.sessionId }); } catch (_) {}
      }, DEFAULT_PROMPT_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      try {
        const res = await client.prompt({ sessionId: sess.sessionId, text: promptText });
        report.promptOutcome = {
          timedOut,
          stopReason: res.stopReason,
          usage: res.usage,
          usageQuality: res.usageQuality,
          cancelled: res.cancelled,
        };
      } catch (err) {
        report.promptError = {
          timedOut,
          code: err && err.code ? err.code : 'PROMPT_ERROR',
          message: err && err.message ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    }

    report.promptsSent = promptsSent;
    report.assistantText = assistantChunks.join('');
    report.thoughtText = thoughtChunks.join('');
    report.registeredQuestions = registeredQuestions;
    report.capturedPermissionRequests = capturedPermissionRequests;
    report.capturedToolFrames = capturedToolFrames;
    report.capturedOtherAgentRequests = capturedOtherAgentRequests;
    report.permissionDecisions = client.permissionDecisions();
    report.clientStats = client.stats();
    report.handshakeAfterTurn = askServer.getHandshakeState();
    report.countersAfterTurn = askServer.getCounters();

    if (client && sess && sess.sessionId) {
      try { client.cancel({ sessionId: sess.sessionId }); } catch (_) {}
      await sleep(150);
    }
    if (client) {
      try { client.close(); } catch (_) {}
      client = null;
    }

    const stopResult = await launcher.stopAndWait(handle);
    report.stopResult = stopResult;

    const sanitizedLogs = launcher.readSanitizedLogs(handle);
    report.sanitizedLogsHasToken = token ? JSON.stringify(sanitizedLogs).includes(token) : false;
    report.sanitizedLogHighlights = extractLogHighlights(sanitizedLogs);

    const sessionKey = {
      spaceId: 'spc-probe-a2',
      bindingEpoch: 0,
      bindingIdentity: 'bind-a2',
      memberId: 'qoder',
      role: 'writer',
      verifiedFamily: 'alibaba',
    };
    const sessionScope = {
      spaceId: 'spc-probe-a2',
      bindingEpoch: 0,
      runId: 'run-a2',
      round: 1,
      taskId: 'task-a2',
      attempt: 1,
    };
    const sessionDataDir = store.sessionDirFor(sessionKey);
    store.openSession({
      scope: sessionScope,
      key: sessionKey,
      cli: { bin: QODER_BIN, version: '1.1.96', protocolVersion: ACP_PROTOCOL_VERSION },
      capabilityEvidenceVersion: 'r9-l6aa2-probe',
      sessionDataDir,
      cwdIdentity: 'cwd-probe-a2',
      method: 'new-from-notes',
      nativeSessionId: (sess && sess.sessionId) || 'none',
    });
    syncQoderSessionDirs({ srcDir: path.join(sandboxHome, '.qoder-cn'), dstDir: sessionDataDir, cleanDst: true });
    store.sealSession({
      key: sessionKey,
      sessionDataDir,
      redactTokens: token ? [token] : [],
    });
    const postSealScan = scanAndRedactSessionDir(sessionDataDir, token ? [token] : [], { redact: false });
    report.postSealScan = postSealScan;

    await launcher.dispose(handle);
    handle = null;

    const authAfter = snapshotAuthDir();
    report.authAfter = authAfter;
    report.authUnchanged =
      authBefore.mtimeMs === authAfter.mtimeMs
      && authBefore.fileCount === authAfter.fileCount
      && authBefore.totalBytes === authAfter.totalBytes
      && authBefore.sha256 === authAfter.sha256;

    const safeReport = sanitizeDeep(report, token, REAL_HOME, probeRoot);
    const jsonText = JSON.stringify(safeReport, null, 2);
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(outPath, jsonText + '\n', { mode: 0o600 });
    }
    console.log(jsonText);

    if (!safeReport.selfCheckOk) process.exitCode = 1;
  } finally {
    if (client) {
      try { client.close(); } catch (_) {}
    }
    if (launcher && handle) {
      try { await launcher.stopAndWait(handle); } catch (_) {}
      try { await launcher.dispose(handle); } catch (_) {}
    } else if (askServer) {
      try { await askServer.close({ force: true }); } catch (_) {}
    }
    cleanupTree(probeRoot);
    try {
      if (fs.existsSync(probeParent) && fs.readdirSync(probeParent).length === 0) {
        fs.rmdirSync(probeParent);
      }
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error('probe-ask-real fatal:', err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
