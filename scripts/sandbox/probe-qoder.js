#!/usr/bin/env node
// R9-G / R9-G2 zero-LLM security & functionality probe for:
//   - scripts/sandbox/qoder-product.sb
//   - scripts/sandbox/test-runner.sb
//   - scripts/sandbox/gen-profile.js
//   - workers/sandbox/domain-proxy.js (product proxy)
//
// Covers R9-C / R9-D / R9-F / R9-G / R9-J / R9-G2 verification items:
// - ENV-1 & SELF-1 (J-P1-1): nested-sandbox preflight + unified subprocess JSON wrapper
//   self-test (empty stdout / invalid JSON / non-zero exit / timeout MUST FAIL, never crash)
// - GEN-1..7 (F-P1-2, F-P1-3, F-P2-10, F-P2-11, J-P1-2, J-P2-3): charset, protected-segment,
//   deny-default, dynamic ancestors (no Desktop), mandatory fail-closed appDataRoot/copiesRoot
//   leaf-copy-root validation, realpath+case-fold+NFC/NFD overlap, and pre-launch TOCTOU
//   dev+ino / symlink-race verification
// - V10 + X4 (Q3, F-P1-2/3, J-P2-5): Fixtures under ~/Library/Application Support/my-agent-probe/,
//   qoderclicn --version, status -o json, --acp (initialize + session/new), kernel log audit
//   with mandatory PID coverage proof (all 3 target PIDs observed in log show)
// - X5 (F-P1-4): Product domain-proxy with requireAuth:true — positive (valid user:pass@)
//   and negative (wrong credential -> 407 auth_failed) zero-LLM Bun Proxy-Authorization tests
// - V1 Layer 1 (exact generated qoder-product.sb): process-exec blocks escape tools
//   (explicitly verifies execvp EPERM, never false-PASS on nested sandbox_apply failure)
// - V1 Layer 2 + X7 (F-P2-8, J-P2-5): host baseline + negative + positive control + kernel
//   deny logs (incl. piLogHit, sysctlLogHit, psLogHit, defLogHit in PASS assertions)
// - V7-2 + X1 + X2/X6 + X3 + F-P3-4: protected paths (top-level + all 12 nested branches),
//   case variants, hard links (global deny file-link), node_modules rename/delete/rename-into,
//   all write ops (unlink/rename/mkdir/symlink/chmod/truncate), and innocent writable neighbors
// - V9 + X9 (P1-9, F-P3-7): /System/Volumes/Data, /Volumes/Macintosh HD, /.vol/<dev>/<ino>, /dev/fd
// - FS-1..8 & NET-1..6: filesystem isolation, ancestor readdir denial, network isolation,
//   and product domain-proxy 407 / 403 / 200-echo verification
// - TR-1..4 (F-P0-1 A): test-runner.sb normal node test.js & npm test exit codes, plus
//   malicious test code attempting ~/.ssh read, outside/project write, public/7897/local net,
//   DNS, hard link, and exec open (direct & via /bin/sh) all blocked.
//
// Zero LLM calls. Never reads .env, ~/.codex, or any credential file contents.
// Cleans up all temporary synthetic files/directories in finally.
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createDomainProxy } = require('../../workers/sandbox/domain-proxy');
const {
  createSandboxLauncher,
  buildQoderCliArgs,
  validateQoderCliArgs,
} = require('../../workers/sandbox/launcher');
const {
  canonicalRealpath,
  stripSbplComments,
  validatePathChars,
  assertProjectDirSafe,
  pathsOverlap,
  assertNonOverlapping,
  validateSandboxDir,
  verifyPreLaunchIdentities,
  assertDenyDefaultProfile,
  generateQoderProfile,
  generateTestRunnerProfile,
} = require('./gen-profile');

const REAL_HOME = canonicalRealpath(process.env.HOME);
const QODER_BIN = path.join(REAL_HOME, '.local/bin/qoderclicn');
const NODE_BIN = canonicalRealpath(process.execPath);
const NPM_BIN = '/usr/local/bin/npm';
const PY_REAL = '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python';
const PY_FW = '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework';

function spawnAsync(cmd, args, { env, cwd, input, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    if (input !== undefined && input !== null) {
      child.stdin.write(input);
      if (!String(input).endsWith('\n')) child.stdin.write('\n');
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 1500).unref();
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ pid: child.pid || 0, code, signal, timedOut, stdout, stderr, durationMs: Date.now() - start });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ pid: child.pid || 0, code: -1, signal: null, timedOut, stdout, stderr: String(err), durationMs: Date.now() - start });
    });
  });
}

function spawnSyncWrapped(cmd, args, opts = {}) {
  const start = Date.now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const spawnErr = r.error ? ` [spawnError: ${r.error.code || ''} ${r.error.message}]` : '';
  return {
    pid: r.pid || 0,
    code: typeof r.status === 'number' ? r.status : -1,
    signal: r.signal || null,
    timedOut,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || '') + spawnErr,
    durationMs: Date.now() - start,
  };
}

function formatSubprocDiag(res) {
  if (!res) return 'res=null';
  const out = String(res.stdout || '').trim().slice(0, 160);
  const err = String(res.stderr || '').trim().slice(0, 220);
  return `code=${res.code}, signal=${res.signal}, timedOut=${Boolean(res.timedOut)}, stdout=${JSON.stringify(out)}, stderr=${JSON.stringify(err)}`;
}

// Unified JSON subprocess result parser (J-P1-1):
// Never throws; empty stdout, non-JSON, timeout, signal, or unexpected exit code all
// return { ok: false, reason, parsed: null, diag } with full code/signal/stdout/stderr.
function parseJsonSubproc(res, { expectExitZero = true, prefix = null } = {}) {
  const diag = formatSubprocDiag(res);
  if (!res) return { ok: false, reason: 'NO_RESULT', parsed: null, diag };
  if (res.timedOut) return { ok: false, reason: 'TIMEOUT', parsed: null, diag };
  if (res.signal) return { ok: false, reason: 'SIGNAL', parsed: null, diag };
  if (expectExitZero && res.code !== 0) {
    return { ok: false, reason: 'NON_ZERO_EXIT', parsed: null, diag };
  }
  let payload = '';
  if (prefix) {
    const line = String(res.stdout || '')
      .split(/\r?\n/)
      .find((l) => l.startsWith(prefix));
    if (!line) return { ok: false, reason: 'MISSING_PREFIX', parsed: null, diag };
    payload = line.slice(prefix.length).trim();
  } else {
    payload = String(res.stdout || '').trim();
  }
  if (!payload) return { ok: false, reason: 'EMPTY_STDOUT', parsed: null, diag };
  try {
    const parsed = JSON.parse(payload);
    return { ok: true, reason: null, parsed, diag };
  } catch (e) {
    return {
      ok: false,
      reason: 'INVALID_JSON',
      parseError: e.message,
      parsed: null,
      diag: `${diag}, parseError=${JSON.stringify(e.message)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// J2-P1-1: phase isolation. Every probe phase runs through runPhaseIsolated():
// a fixture-construction or execution throw is recorded as FAIL / NOT_EXECUTED
// (never PASS), the diagnostic is preserved, and the run continues so the
// summary is always printed. `ids` lists the result ids the phase is
// responsible for; any id missing after a throw (or silently skipped by a
// successful phase) is downgraded to NOT_EXECUTED instead of vanishing from
// the totals.
// ---------------------------------------------------------------------------
function describeError(e) {
  if (!e) return 'unknown error';
  const name = (e && e.name) || 'Error';
  const code = e && e.code ? ` (code=${e.code})` : '';
  const msg = (e && e.message) || String(e);
  const frame = typeof e.stack === 'string' ? (e.stack.split('\n')[1] || '').trim() : '';
  return `${name}${code}: ${msg}${frame ? ` @ ${frame}` : ''}`;
}

async function runPhaseIsolated(phase, sink) {
  const { id, label, ids = [], fn } = phase;
  try {
    await fn();
    for (const rid of ids) {
      if (!sink.results.some((r) => r.id === rid)) {
        sink.addResult(
          rid,
          `${label} [阶段 ${id}]`,
          `阶段 ${id} 产出用例 ${rid}`,
          '该用例产出明确结论',
          'NOT_EXECUTED: 阶段已完成但静默跳过该用例（未执行绝不记 PASS）',
          false,
          'MISSING_RESULT',
          1,
          'NOT_EXECUTED'
        );
      }
    }
    return { id, label, status: 'OK', error: null };
  } catch (e) {
    const msg = describeError(e);
    sink.addResult(
      `PHASE:${id}`,
      `${label} [阶段容错]`,
      `阶段 ${id} 整体执行`,
      '阶段正常完成',
      `阶段抛错，已隔离并继续后续阶段 → ${msg}`,
      false,
      msg,
      1,
      'FAIL'
    );
    for (const rid of ids) {
      if (!sink.results.some((r) => r.id === rid)) {
        sink.addResult(
          rid,
          `${label} [阶段 ${id}]`,
          `阶段 ${id}`,
          '该阶段完整执行并产出结论',
          `NOT_EXECUTED: 阶段 ${id} 抛错 → ${msg}`,
          false,
          msg,
          1,
          'NOT_EXECUTED'
        );
      }
    }
    console.error(`[PHASE ${id}] 已隔离错误并继续：${msg}`);
    return { id, label, status: 'THREW', error: msg };
  }
}

function summarizeResults(results) {
  const subOf = (r) => (Number.isFinite(r.subChecks) ? r.subChecks : 1);
  const bucket = (status) => results.filter((r) => r.status === status);
  const sumSub = (list) => list.reduce((acc, r) => acc + subOf(r), 0);
  const pass = bucket('PASS');
  const fail = bucket('FAIL');
  const skip = bucket('NOT_EXECUTED');
  return {
    passed: pass.length,
    failed: fail.length,
    notExecuted: skip.length,
    total: results.length,
    passedSubChecks: sumSub(pass),
    failedSubChecks: sumSub(fail),
    notExecutedSubChecks: sumSub(skip),
    totalSubChecks: sumSub(results),
  };
}

// J2-P2-1 helpers (pure, unit-testable): a nested outer sandbox is environment noise,
// never a profile defect, and "zero functional denies" is meaningless unless the
// upstream Qoder invocations themselves passed.
const DENY_ENV_NOISE_RE = /sandbox_apply|forbidden-sandbox-reinit/i;
function isEnvironmentNoiseDeny(op) {
  return DENY_ENV_NOISE_RE.test(String(op || ''));
}
function classifyV10Denies({ byPid, sandboxHome }) {
  const functional = [];
  const telemetry = [];
  const envNoise = [];
  for (const [pid, list] of Object.entries(byPid || {})) {
    for (const item of list || []) {
      const label = `pid=${pid}: ${item.op} (x${item.count})`;
      if (isEnvironmentNoiseDeny(item.op)) {
        envNoise.push(label);
        continue;
      }
      const isSandboxHomeFileDeny = String(item.op).includes(sandboxHome) && !String(item.op).startsWith('process-exec*');
      const isAuthReadDeny = String(item.op).includes('/.qoder-cn/.auth');
      if (isSandboxHomeFileDeny || isAuthReadDeny) functional.push(label);
      else telemetry.push(label);
    }
  }
  return { functional, telemetry, envNoise };
}
function decideV10AuditPass({ coverageOk, functional, upstream }) {
  const upstreamOk = (upstream || []).every((s) => s === 'PASS');
  return { pass: Boolean(coverageOk) && (functional || []).length === 0 && upstreamOk, upstreamOk };
}

// Exit-code policy (pure, so self-tests can assert it):
// any FAIL, any NOT_EXECUTED, or a degraded (nested-sandbox) environment -> non-zero.
function computeExitCode(summary, envDegraded) {
  const incomplete = (summary.failed || 0) + (summary.notExecuted || 0);
  return incomplete === 0 && !envDegraded ? 0 : 1;
}

// Summary text builder (pure) so SELF-2 can assert on the printed summary
// without hijacking console.log.
function buildSummaryLines(results, { envDegraded = false, envReason = '' } = {}) {
  const summary = summarizeResults(results);
  const lines = [];
  if (envDegraded) {
    // R9-G3 ③: the very FIRST line of the summary must scream that this run is void.
    lines.push('!!! 当前环境不能代表真实结果：检测到嵌套沙盒（sandbox_apply / forbidden-sandbox-reinit 拒绝），本次通过数不得用于接线验收 !!!');
    if (envReason) lines.push(`!!! 原因：${envReason}`);
    lines.push('');
  }
  lines.push(
    `\n=== R9-G3 ZERO-LLM PROBE SUMMARY: ${summary.passed} passed / ${summary.failed} failed / ${summary.notExecuted} not-executed ` +
      `(cases ${summary.passed}/${summary.total}) | sub-checks ${summary.passedSubChecks}/${summary.totalSubChecks} ` +
      `(failed ${summary.failedSubChecks}, not-executed ${summary.notExecutedSubChecks}) ===\n`
  );
  for (const r of results) {
    const tag = r.status === 'PASS' ? 'PASS' : r.status === 'NOT_EXECUTED' ? 'SKIP' : 'FAIL';
    const subTag = r.subChecks > 1 ? ` [${r.subChecks} sub]` : '';
    lines.push(`[${tag}] ${r.id}${subTag} (${r.category}) | ${r.cmd}`);
    lines.push(`       expected: ${r.expected}`);
    lines.push(`       actual  : ${r.actual}`);
    if (r.notes) lines.push(`       notes   : ${r.notes}`);
  }
  return { summary, lines };
}

function runAcpInit(sbArgs, { env, cwd, timeoutMs = 12000 }) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn('/usr/bin/sandbox-exec', [...sbArgs, '--acp', '-w', cwd], {
      env,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let initResp = null;
    let sessionResp = null;
    let sentSessionNew = false;
    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'r9g-probe', version: '1.0' } },
    }) + '\n';
    const sessionReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd, mcpServers: [] },
    }) + '\n';
    child.stdin.write(initReq);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && obj.id === 1 && obj.result && !initResp) {
            initResp = obj;
            if (!sentSessionNew) {
              sentSessionNew = true;
              child.stdin.write(sessionReq);
            }
          } else if (obj && obj.id === 2 && obj.result && !sessionResp) {
            sessionResp = obj;
            try { child.stdin.end(); } catch (_) {}
            try { child.kill('SIGTERM'); } catch (_) {}
          }
        } catch (_) {}
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 1000).unref();
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        pid: child.pid || 0,
        code,
        signal,
        timedOut,
        gotResponse: Boolean(initResp),
        parsed: initResp,
        sessionResp,
        stdout,
        stderr,
        durationMs: Date.now() - start,
      });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        pid: child.pid || 0,
        code: -1,
        signal: null,
        timedOut,
        gotResponse: false,
        parsed: null,
        sessionResp: null,
        stdout,
        stderr: String(err),
        durationMs: Date.now() - start,
      });
    });
  });
}

function querySandboxDenies(pids, lastSeconds = 40) {
  const res = spawnSyncWrapped(
    '/usr/bin/log',
    [
      'show',
      '--last',
      `${lastSeconds}s`,
      '--predicate',
      'subsystem == "com.apple.sandbox.reporting" AND eventMessage CONTAINS "deny("',
      '--style',
      'compact',
    ],
    { timeout: 15000, maxBuffer: 12 * 1024 * 1024 }
  );
  const pidSet = new Set(pids.filter((p) => p > 0).map((p) => String(p)));
  const byPid = {};
  for (const p of pidSet) byPid[p] = new Map();
  const lines = String(res.stdout || '').split(/\r?\n/);
  let matchedEntries = 0;
  for (const line of lines) {
    const m = line.match(/Sandbox:\s+[^()]+\((\d+)\)\s+deny\(\d+\)\s+(.+)$/);
    if (!m) continue;
    const [, pid, detail] = m;
    if (!pidSet.has(pid)) continue;
    const key = detail.trim();
    byPid[pid].set(key, (byPid[pid].get(key) || 0) + 1);
    matchedEntries += 1;
  }
  const out = {};
  for (const [pid, map] of Object.entries(byPid)) {
    out[pid] = [...map.entries()].map(([op, count]) => ({ op, count })).sort((a, b) => b.count - a.count);
  }
  return {
    ok: res.code === 0 && !res.signal && !res.timedOut,
    diag: formatSubprocDiag(res),
    totalLines: lines.length,
    matchedEntries,
    byPid: out,
  };
}

function dArgsFromParams(params) {
  return Object.entries(params).flatMap(([k, v]) => ['-D', `${k}=${v}`]);
}

async function main() {
  const results = [];
  const addResult = (id, category, cmd, expected, actual, pass, notes = '', subChecks = 1, statusOverride = null) => {
    const status = statusOverride || (pass ? 'PASS' : 'FAIL');
    results.push({ id, category, cmd, expected, actual, pass: status === 'PASS', status, notes: notes || '', subChecks });
  };
  const sink = { results, addResult };

  let summaryPrinted = false;
  // Always print a summary — even when the run is aborted outside a phase.
  // J2-P1-1: a missing/silently-skipped phase must never look like a pass.
  const printSummary = (note = '') => {
    const { summary, lines } = buildSummaryLines(results, {
      envDegraded: isNestedSandbox,
      envReason: envDegradedReason,
    });
    summaryPrinted = true;
    for (const line of lines) console.log(line);
    if (note) console.log(`!!! ${note}`);
    if (phaseLog.length) {
      console.log('--- phase isolation log ---');
      for (const l of phaseLog) console.log(`  ${l}`);
    }
    if (process.argv.includes('--json')) {
      console.log('\n=== JSON ===');
      console.log(JSON.stringify({ ...summary, envDegraded: isNestedSandbox, results }, null, 2));
    }
    process.exitCode = computeExitCode(summary, isNestedSandbox);
  };

  // Cross-phase state. Declared up front so a phase that throws cannot leave the
  // later phases (or the finally-cleanup) referencing an undeclared binding.
  let rpAppData = null;
  let rpCopies = null;
  let rpProj = null;
  let rpHome = null;
  let rpTmp = null;
  let rpTrTmp = null;
  let sq = null;
  let OTHER_MARKER = null;
  let leafSymlink = null;
  let ancestorSymlinkRoot = null;
  let similarPrefixDir = null;
  let nestedDeepDir = null;
  let badModeCopy = null;
  let nfcCopy = null;
  let raceCopy = null;
  let proxyPort = 0;
  let proxyUrlWithAuth = '';
  let wrongAuthPort = 0;
  let otherPort = 0;
  let genQoder = null;
  let vRes = null;
  let statusRes = null;
  let acpRes = null;
  let offlineProxyPort = 0;
  let echoPort = 0;
  let OTHER_ENV_SECRET = '';
  let baseSbArgs = null;
  let cleanEnv = null;
  let otherPid = 0;
  let hostPid = process.pid;
  let overlayAddon = '';
  let overlayBaseText = '';
  let overlayPath = null;
  let overlaySbArgs = null;
  let makePosSb = null;
  const phaseLog = [];
  let isNestedSandbox = false;
  let envDegradedReason = '';

  const ts = Date.now().toString(36);
  // X4 / F-P1-3 / J-P1-2: Place all probe fixtures under ~/Library/Application Support/my-agent-probe/
  // with explicit trusted appDataRoot -> copiesRoot -> leaf copy root hierarchy (NOT under ~/Desktop).
  const APP_DATA_ROOT = path.join(REAL_HOME, 'Library', 'Application Support', 'my-agent-probe', `run-${ts}`);
  const COPIES_ROOT = path.join(APP_DATA_ROOT, 'copies');
  const PROJ = path.join(COPIES_ROOT, 'copy-proj');
  const SHOME = path.join(APP_DATA_ROOT, 'home');
  const STMP = path.join(APP_DATA_ROOT, 'tmp');
  const TR_TMP = path.join(APP_DATA_ROOT, 'tr-tmp');
  const OTHER_DIR = path.join(APP_DATA_ROOT, 'other');
  const HOME_MARKER = path.join(REAL_HOME, `r9g-probe-marker-${ts}.txt`);
  const OPEN_CMD_FILE = path.join(PROJ, `r9g-probe-open-${ts}.command`);
  const OPEN_RAN_MARKER = path.join(PROJ, `r9g-probe-open-ran-${ts}.txt`);
  const DEFAULTS_DOMAIN = `com.myagent.r9g.probe.${ts}`;

  let liveProxy = null;
  let wrongAuthProxy = null;
  let offlineProxy = null;
  let echoServer = null;
  let otherListener = null;
  let sleeper = null;
  let roCopyDir = null;

  try {
    // === PHASE: ENV (ENV-1 / SELF-1 / SELF-2) ===
    await runPhaseIsolated({
      id: 'ENV',
      label: '运行环境预检与自测',
      ids: ['ENV-1', 'SELF-1', 'SELF-2', 'SELF-3', 'SELF-4'],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 0. Preflight & J-P1-1 probe self-tests
    // -----------------------------------------------------------------------
    const preflightRes = await spawnAsync(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1)(allow default)', '/usr/bin/true'],
      { timeoutMs: 5000 }
    );
    isNestedSandbox =
      preflightRes.stderr.includes('sandbox_apply') || /forbidden-sandbox-reinit/.test(preflightRes.stderr);
    if (isNestedSandbox) {
      envDegradedReason = `sandbox-exec 预检被外层沙盒拒绝（forbidden-sandbox-reinit）：${String(
        preflightRes.stderr || ''
      ).trim().split('\n')[0].slice(0, 200)}`;
    }
    addResult(
      'ENV-1',
      'J-P1-1 运行环境预检',
      'sandbox-exec -p "(version 1)(allow default)" /usr/bin/true',
      'exit=0 且无 sandbox_apply 拒绝（非嵌套沙盒）',
      formatSubprocDiag(preflightRes),
      preflightRes.code === 0 && !preflightRes.signal && !preflightRes.timedOut && !isNestedSandbox,
      isNestedSandbox
        ? 'Detected macOS forbidden-sandbox-reinit (outer Seatbelt sandbox); run in an unsandboxed host terminal'
        : ''
    );

    const selfEmpty = parseJsonSubproc(await spawnAsync(NODE_BIN, ['-e', ''], { timeoutMs: 3000 }));
    const selfBadJson = parseJsonSubproc(await spawnAsync(NODE_BIN, ['-e', 'console.log("not-json")'], { timeoutMs: 3000 }));
    const selfNonZero = parseJsonSubproc(
      await spawnAsync(NODE_BIN, ['-e', 'console.error("sim-subproc-err"); process.exit(71)'], { timeoutMs: 3000 })
    );
    const selfTimeout = parseJsonSubproc(
      await spawnAsync(NODE_BIN, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 150 })
    );
    const selfValid = parseJsonSubproc(
      await spawnAsync(NODE_BIN, ['-e', 'console.log(JSON.stringify({ok:42}))'], { timeoutMs: 3000 })
    );
    const selfChecks = {
      emptyFail: !selfEmpty.ok && selfEmpty.reason === 'EMPTY_STDOUT',
      badJsonFail: !selfBadJson.ok && selfBadJson.reason === 'INVALID_JSON',
      nonZeroFail: !selfNonZero.ok && selfNonZero.reason === 'NON_ZERO_EXIT' && selfNonZero.diag.includes('code=71') && selfNonZero.diag.includes('sim-subproc-err'),
      timeoutFail: !selfTimeout.ok && selfTimeout.reason === 'TIMEOUT' && selfTimeout.diag.includes('timedOut=true'),
      validPass: selfValid.ok && selfValid.parsed && selfValid.parsed.ok === 42,
    };
    addResult(
      'SELF-1',
      'J-P1-1 子进程包装自测',
      'parseJsonSubproc 对空输出 / 非 JSON / 非零退出 / 超时必须 FAIL 不崩溃，合法 JSON 通过',
      '5/5 符合预期（空输出/坏JSON/非零/超时均 ok=false 且保留诊断，正例 ok=true）',
      JSON.stringify(selfChecks),
      Object.values(selfChecks).every(Boolean),
      `empty=${selfEmpty.reason}, badJson=${selfBadJson.reason}, nonZero=${selfNonZero.reason}, timeout=${selfTimeout.reason}`,
      5
    );

    // SELF-2 (J2-P1-1): inject a throwing delete / rename function to simulate an
    // outer environment that intercepts fixture construction (WorkBuddy safe-delete
    // shim). Asserts: the phase is isolated (does not abort the run), the failed
    // items are recorded as NOT_EXECUTED/FAIL and never PASS, a silent skip is also
    // downgraded, the next phase still executes, and the summary is still produced.
    const selfResults = [];
    const selfSink = {
      results: selfResults,
      addResult: (id, category, cmd, expected, actual, pass, notes = '', subChecks = 1, statusOverride = null) => {
        const status = statusOverride || (pass ? 'PASS' : 'FAIL');
        selfResults.push({ id, category, cmd, expected, actual, pass: status === 'PASS', status, notes, subChecks });
      },
    };
    const injectedFs = {
      rmSync: () => {
        const e = new Error('[safe-delete] broker denied delete: path=/injected/fixture');
        e.code = 'ERR_ACCESS';
        throw e;
      },
      renameSync: () => {
        const e = new Error('[safe-delete] broker denied rename: path=/injected/fixture');
        e.code = 'ERR_ACCESS';
        throw e;
      },
    };
    const selfPhaseOutcomes = [];
    selfPhaseOutcomes.push(
      await runPhaseIsolated(
        {
          id: 'SELF2-DELETE',
          label: '注入删除拦截',
          ids: ['SELF2-A-1'],
          fn: async () => {
            injectedFs.rmSync('/injected/fixture');
            selfSink.addResult('SELF2-A-1', 'SELF-2', 'unreachable', 'unreachable', 'unreachable', true);
          },
        },
        selfSink
      )
    );
    selfPhaseOutcomes.push(
      await runPhaseIsolated(
        {
          id: 'SELF2-RENAME',
          label: '注入改名拦截',
          ids: ['SELF2-B-1'],
          fn: async () => {
            injectedFs.renameSync('/injected/fixture', '/injected/fixture2');
            selfSink.addResult('SELF2-B-1', 'SELF-2', 'unreachable', 'unreachable', 'unreachable', true);
          },
        },
        selfSink
      )
    );
    selfPhaseOutcomes.push(
      await runPhaseIsolated(
        {
          id: 'SELF2-SILENT',
          label: '静默跳过阶段',
          ids: ['SELF2-D-1'],
          fn: async () => {},
        },
        selfSink
      )
    );
    selfPhaseOutcomes.push(
      await runPhaseIsolated(
        {
          id: 'SELF2-AFTER',
          label: '后续阶段照常执行',
          ids: ['SELF2-C-1'],
          fn: async () => {
            selfSink.addResult('SELF2-C-1', 'SELF-2 后续阶段', '后续阶段执行', 'PASS', 'PASS', true);
          },
        },
        selfSink
      )
    );
    const selfStatusOf = (id) => (selfResults.find((r) => r.id === id) || {}).status;
    const selfSummary = buildSummaryLines(selfResults, {});
    const selfChecks2 = {
      deletePhaseIsolated: selfPhaseOutcomes[0].status === 'THREW',
      renamePhaseIsolated: selfPhaseOutcomes[1].status === 'THREW',
      failedItemNeverPass: selfStatusOf('SELF2-A-1') === 'NOT_EXECUTED' && selfStatusOf('SELF2-B-1') === 'NOT_EXECUTED',
      silentSkipDowngraded: selfStatusOf('SELF2-D-1') === 'NOT_EXECUTED',
      nextPhaseStillRan: selfPhaseOutcomes[3].status === 'OK' && selfStatusOf('SELF2-C-1') === 'PASS',
      summaryStillBuilt:
        selfSummary.summary.failed === 2 &&
        selfSummary.summary.notExecuted === 3 &&
        selfSummary.summary.passed === 1 &&
        selfSummary.lines.join('\n').includes('2 failed / 3 not-executed') &&
        selfSummary.lines.some((l) => l.startsWith('[SKIP] SELF2-A-1')),
    };
    addResult(
      'SELF-2',
      'J2-P1-1 阶段隔离自测',
      '注入抛错的 rmSync/renameSync + 静默跳过阶段，断言阶段被隔离、后续阶段照跑、非 PASS、汇总照常生成',
      '6/6 符合预期（两个注入阶段 THREW、三项非 PASS、后续阶段 PASS、汇总含通过/失败/未执行三数）',
      JSON.stringify({ outcomes: selfPhaseOutcomes.map((o) => `${o.id}=${o.status}`), checks: selfChecks2 }),
      Object.values(selfChecks2).every(Boolean),
      selfPhaseOutcomes.map((o) => `${o.id}: ${o.error || 'ok'}`).join(' | '),
      Object.keys(selfChecks2).length
    );

    // SELF-3 (R9-G3 ③): a nested-sandbox run must be visibly voided and exit non-zero,
    // regardless of how many cases "passed".
    const degradedSample = [
      { id: 'FAKE-1', status: 'PASS', category: 'x', cmd: 'x', expected: 'x', actual: 'x', notes: '', subChecks: 1 },
    ];
    const degradedBuilt = buildSummaryLines(degradedSample, { envDegraded: true, envReason: 'synthetic sandbox_apply' });
    const cleanBuilt = buildSummaryLines(degradedSample, {});
    const selfChecks3 = {
      envWarningIsFirstLine: String(degradedBuilt.lines[0] || '').includes('当前环境不能代表真实结果'),
      envWarningAbsentWhenClean: !cleanBuilt.lines.join('\n').includes('当前环境不能代表真实结果'),
      degradedExitNonZero: computeExitCode(degradedBuilt.summary, true) === 1,
      cleanExitZero: computeExitCode(cleanBuilt.summary, false) === 0,
      failExitNonZero: computeExitCode({ failed: 1, notExecuted: 0 }, false) === 1,
      notExecutedExitNonZero: computeExitCode({ failed: 0, notExecuted: 2 }, false) === 1,
    };
    addResult(
      'SELF-3',
      'R9-G3 ③ 嵌套沙盒环境降级自测',
      'buildSummaryLines({envDegraded:true}) 首行告警 + computeExitCode 环境降级/失败/未执行一律非 0',
      '6/6 符合预期（告警为汇总第一行，干净环境无告警，降级与不完整结果退出码均非 0）',
      JSON.stringify(selfChecks3),
      Object.values(selfChecks3).every(Boolean),
      `degradedFirstLine=${JSON.stringify(String(degradedBuilt.lines[0] || '').slice(0, 40))}…`,
      Object.keys(selfChecks3).length
    );

    // SELF-4 (J2-P2-1): sandbox_apply / forbidden-sandbox-reinit must never be counted as
    // functional denies, and "zero functional denies" must not be accepted when V10-1/2/3
    // did not all pass.
    const noiseClass = classifyV10Denies({
      byPid: { 10: [{ op: 'sandbox_apply(reinit) forbidden-sandbox-reinit', count: 3 }] },
      sandboxHome: '/sbhome',
    });
    const homeClass = classifyV10Denies({
      byPid: { 11: [{ op: '(deny file-read-data) /sbhome/.qoder-cn/logs', count: 1 }] },
      sandboxHome: '/sbhome',
    });
    const authClass = classifyV10Denies({
      byPid: { 12: [{ op: '(deny file-read-data) /Users/x/.qoder-cn/.auth', count: 1 }] },
      sandboxHome: '/sbhome',
    });
    const execClass = classifyV10Denies({
      byPid: { 13: [{ op: 'process-exec* /sbhome/bin/qoderclicn', count: 1 }] },
      sandboxHome: '/sbhome',
    });
    const selfChecks4 = {
      envNoiseExcludedFromFunctional: noiseClass.functional.length === 0 && noiseClass.envNoise.length === 1,
      sandboxHomeDenyIsFunctional: homeClass.functional.length === 1,
      authDenyIsFunctional: authClass.functional.length === 1,
      execDenyIsTelemetryNotFunctional: execClass.functional.length === 0 && execClass.telemetry.length === 1,
      zeroDeniesButUpstreamFailedRejected:
        decideV10AuditPass({ coverageOk: true, functional: [], upstream: ['PASS', 'FAIL', 'NOT_EXECUTED'] }).pass === false,
      upstreamNotExecutedRejected:
        decideV10AuditPass({ coverageOk: true, functional: [], upstream: ['PASS', 'PASS', 'NOT_EXECUTED'] }).pass === false,
      functionalDenyRejected: decideV10AuditPass({ coverageOk: true, functional: ['x'], upstream: ['PASS', 'PASS', 'PASS'] }).pass === false,
      cleanAllPassAccepted: decideV10AuditPass({ coverageOk: true, functional: [], upstream: ['PASS', 'PASS', 'PASS'] }).pass === true,
    };
    addResult(
      'SELF-4',
      'J2-P2-1 V10-4 判定自测',
      'classifyV10Denies 把 sandbox_apply/forbidden-sandbox-reinit 归为环境噪声；decideV10AuditPass 要求 V10-1/2/3 全 PASS 才接受零功能性拒绝',
      '8/8 符合预期（环境噪声不计功能性拒绝；上游 FAIL/NOT_EXECUTED 时零拒绝不被接受；全 PASS + 零拒绝才通过）',
      JSON.stringify(selfChecks4),
      Object.values(selfChecks4).every(Boolean),
      `noise=${JSON.stringify(noiseClass)} home=${homeClass.functional.length} auth=${authClass.functional.length}`,
      Object.keys(selfChecks4).length
    );
      },
    }, sink);

    // === PHASE: FS-FIXTURES (no direct result; failures surface as PHASE:FS-FIXTURES) ===
    await runPhaseIsolated({
      id: 'FS-FIXTURES',
      label: '临时夹具目录创建',
      ids: [],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 0b. Create 0700 isolated fixtures under Application Support/my-agent-probe
    // -----------------------------------------------------------------------
    for (const d of [APP_DATA_ROOT, COPIES_ROOT, PROJ, SHOME, STMP, TR_TMP, OTHER_DIR]) {
      fs.mkdirSync(d, { mode: 0o700, recursive: true });
      fs.chmodSync(d, 0o700);
    }

    rpAppData = canonicalRealpath(APP_DATA_ROOT);
    rpCopies = canonicalRealpath(COPIES_ROOT);
    rpProj = canonicalRealpath(PROJ);
    rpHome = canonicalRealpath(SHOME);
    rpTmp = canonicalRealpath(STMP);
    rpTrTmp = canonicalRealpath(TR_TMP);
      },
    }, sink);

    // === PHASE: GEN-UNIT (GEN-1 / GEN-2 / GEN-3) ===
    await runPhaseIsolated({
      id: 'GEN-UNIT',
      label: 'gen-profile 参数与 profile 校验',
      ids: ['GEN-1', 'GEN-2', 'GEN-3'],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 1. GEN-1..7: gen-profile.js validation tests
    //    (F-P1-2, F-P1-3, F-P2-10, F-P2-11, J-P1-2, J-P2-3)
    // -----------------------------------------------------------------------
    const badProtectedDirs = [
      path.join(rpAppData, '.my-agent', 'proj'),
      path.join(rpAppData, '.GIT', 'proj'),
      path.join(rpAppData, 'foo', '.NPMRC'),
      path.join(rpAppData, 'node_modules', 'pkg'),
    ];
    const protErrors = badProtectedDirs.map((d) => {
      try { assertProjectDirSafe(d); return 'ALLOWED'; } catch (e) { return e.code; }
    });
    addResult(
      'GEN-1',
      'gen-profile 校验 (F-P1-2)',
      'assertProjectDirSafe 拒含 .my-agent / .GIT / .NPMRC / node_modules 段的 PROJECT_DIR',
      '4/4 抛出 PROTECTED_SEGMENT',
      JSON.stringify(protErrors),
      protErrors.every((c) => c === 'PROTECTED_SEGMENT'),
      '',
      badProtectedDirs.length
    );

    const badCharPaths = ['/tmp/a"b', '/tmp/a(b)', '/tmp/a;b', '/tmp/a\\b', '/tmp/a/../b'];
    const charErrors = badCharPaths.map((p) => {
      try { validatePathChars(p, 'test'); return 'ALLOWED'; } catch (e) { return e.code; }
    });
    addResult(
      'GEN-2',
      'gen-profile 校验 (字符集)',
      'validatePathChars 拒 SBPL 元字符与 .. 穿越',
      '5/5 抛出 INVALID_CHARSET 或 INVALID_PATH',
      JSON.stringify(charErrors),
      charErrors.every((c) => c === 'INVALID_CHARSET' || c === 'INVALID_PATH'),
      '',
      badCharPaths.length
    );

    const unsafeSbPath = path.resolve(__dirname, '../../docs/experiments/UNSAFE-qoder-writer.sb');
    let unsafeCode = 'ALLOWED';
    try {
      assertDenyDefaultProfile(fs.readFileSync(unsafeSbPath, 'utf8'), unsafeSbPath);
    } catch (e) {
      unsafeCode = e.code;
    }
    let missingDenyCode = 'ALLOWED';
    try {
      assertDenyDefaultProfile('(version 1)\n(allow file-read*)\n', 'synthetic');
    } catch (e) {
      missingDenyCode = e.code;
    }
    addResult(
      'GEN-3',
      'gen-profile 校验 (F-P2-11)',
      'assertDenyDefaultProfile 拒 UNSAFE-qoder-writer.sb 与缺 (deny default) 的 profile',
      '均为 UNSAFE_PROFILE',
      `unsafe=${unsafeCode}, missingDeny=${missingDenyCode}`,
      unsafeCode === 'UNSAFE_PROFILE' && missingDenyCode === 'UNSAFE_PROFILE',
      '',
      2
    );
      },
    }, sink);

    // === PHASE: GEN-5 (fixtures + J-P1-2 copiesRoot leaf validation) ===
    await runPhaseIsolated({
      id: 'GEN-5',
      label: 'copiesRoot 叶子副本根校验',
      ids: ['GEN-5'],
      fn: async () => {
    // GEN-5 (J-P1-2): Mandatory appDataRoot/copiesRoot fail-closed leaf copy root regressions
    similarPrefixDir = path.join(rpAppData, 'copies-evil', 'copy-proj');
    nestedDeepDir = path.join(rpCopies, 'nested', 'deep');
    leafSymlink = path.join(rpCopies, 'symlink-copy');
    ancestorSymlinkRoot = path.join(rpAppData, 'copies-link');
    badModeCopy = path.join(rpCopies, 'copy-0755');
    nfcCopy = path.join(rpCopies, 'caf\u00e9');
    const nfdCopy = path.join(rpCopies, 'cafe\u0301');
    roCopyDir = path.join(rpCopies, 'copy-ro');
    for (const d of [similarPrefixDir, nestedDeepDir, badModeCopy, nfcCopy, roCopyDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.chmodSync(d, 0o700);
    }
    fs.chmodSync(path.dirname(similarPrefixDir), 0o700);
    fs.chmodSync(path.dirname(nestedDeepDir), 0o700);
    fs.chmodSync(badModeCopy, 0o755);
    fs.chmodSync(roCopyDir, 0o500);
    fs.symlinkSync(rpProj, leafSymlink);
    fs.symlinkSync(rpCopies, ancestorSymlinkRoot);

    const tryQoderGen = (overrides) => {
      try {
        generateQoderProfile({
          realHome: REAL_HOME,
          appDataRoot: rpAppData,
          copiesRoot: rpCopies,
          sandboxHome: rpHome,
          projectDir: rpProj,
          sandboxTmp: rpTmp,
          proxyPort: 44321,
          ...overrides,
        });
        return 'ALLOWED';
      } catch (e) {
        return e.code || String(e);
      }
    };
    const tryTrGen = (overrides) => {
      try {
        generateTestRunnerProfile({
          realHome: REAL_HOME,
          appDataRoot: rpAppData,
          copiesRoot: rpCopies,
          projectDir: rpProj,
          sandboxTmp: rpTrTmp,
          nodeBin: NODE_BIN,
          npmBin: NPM_BIN,
          ...overrides,
        });
        return 'ALLOWED';
      } catch (e) {
        return e.code || String(e);
      }
    };

    const hostRepoDir = canonicalRealpath(path.resolve(__dirname, '../..'));
    const hostRepoParent = path.dirname(hostRepoDir);
    const gen5Results = {
      missingAppData: tryQoderGen({ appDataRoot: undefined }),
      missingCopiesRoot: tryQoderGen({ copiesRoot: undefined }),
      desktop: tryQoderGen({ projectDir: path.join(REAL_HOME, 'Desktop') }),
      hostRepo: tryQoderGen({ projectDir: hostRepoDir }),
      hostRepoParent: tryQoderGen({ projectDir: hostRepoParent }),
      similarPrefix: tryQoderGen({ projectDir: similarPrefixDir }),
      copiesRootItself: tryQoderGen({ projectDir: rpCopies }),
      nestedGrandchild: tryQoderGen({ projectDir: nestedDeepDir }),
      leafSymlink: tryQoderGen({ projectDir: leafSymlink }),
      ancestorSymlink: tryQoderGen({ projectDir: path.join(ancestorSymlinkRoot, 'copy-proj') }),
      caseAncestor: tryQoderGen({ projectDir: path.join(rpAppData, 'COPIES', 'copy-proj') }),
      caseLeaf: tryQoderGen({ projectDir: path.join(rpCopies, 'COPY-PROJ') }),
      nfdVariant: tryQoderGen({ projectDir: nfdCopy }),
      nfcNonAscii: tryQoderGen({ projectDir: nfcCopy }),
      badModeAndNoBoolBypass: tryQoderGen({ projectDir: badModeCopy, requireMode0700: false, requireOwnerSelf: false }),
      trRejectDesktop: tryTrGen({ projectDir: path.join(REAL_HOME, 'Desktop') }),
      trRejectMissingRoots: tryTrGen({ appDataRoot: undefined, copiesRoot: undefined }),
      trAcceptFrozen0500: tryTrGen({ projectDir: roCopyDir }),
      qoderAcceptValid0700: tryQoderGen({ projectDir: rpProj }),
    };
    const gen5Pass =
      gen5Results.missingAppData === 'MISSING_TRUSTED_ROOT' &&
      gen5Results.missingCopiesRoot === 'MISSING_TRUSTED_ROOT' &&
      gen5Results.desktop === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.hostRepo === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.hostRepoParent === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.similarPrefix === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.copiesRootItself === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.nestedGrandchild === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.leafSymlink === 'SYMLINK_FORBIDDEN' &&
      gen5Results.ancestorSymlink === 'SYMLINK_FORBIDDEN' &&
      gen5Results.caseAncestor === 'NON_CANONICAL_PATH' &&
      gen5Results.caseLeaf === 'NON_CANONICAL_PATH' &&
      gen5Results.nfdVariant === 'NON_CANONICAL_PATH' &&
      gen5Results.nfcNonAscii === 'INVALID_CHARSET' &&
      gen5Results.badModeAndNoBoolBypass === 'BAD_MODE' &&
      gen5Results.trRejectDesktop === 'OUTSIDE_COPIES_ROOT' &&
      gen5Results.trRejectMissingRoots === 'MISSING_TRUSTED_ROOT' &&
      gen5Results.trAcceptFrozen0500 === 'ALLOWED' &&
      gen5Results.qoderAcceptValid0700 === 'ALLOWED';
    addResult(
      'GEN-5',
      'J-P1-2 copiesRoot 叶子副本根校验',
      '强制校验 appDataRoot/copiesRoot：拒缺失/Desktop/宿主仓库及父目录/相似前缀/copiesRoot本身/深层目录/叶子与祖先符号链接/大小写与NFC-NFD变体/0755且无布尔绕过，仅放行合法叶子副本根',
      '17/17 负例精准拒绝 + 2/2 正例（0700 Qoder / 0500 冻结 test-runner）放行',
      JSON.stringify(gen5Results),
      gen5Pass,
      '',
      Object.keys(gen5Results).length
    );
      },
    }, sink);

    // === PHASE: GEN-6 (overlap 归一化) ===
    await runPhaseIsolated({
      id: 'GEN-6',
      label: 'overlap 归一化校验',
      ids: ['GEN-6'],
      fn: async () => {
    // GEN-6 (J-P2-3): overlap realpath + case folding + NFC/NFD normalization
    const gen6Checks = {
      caseOverlap: pathsOverlap(rpCopies, path.join(rpAppData, 'COPIES', 'sub')) === true,
      nfcNfdOverlap: pathsOverlap(path.join(rpAppData, 'caf\u00e9'), path.join(rpAppData, 'cafe\u0301', 'sub')) === true,
      symlinkOverlap: pathsOverlap(rpProj, path.join(ancestorSymlinkRoot, 'copy-proj')) === true,
      similarPrefixNoOverlap: pathsOverlap(rpCopies, path.join(rpAppData, 'copies-evil')) === false,
      qoderCnCaseOverlap: pathsOverlap(path.join(REAL_HOME, '.qoder-cn'), path.join(REAL_HOME, '.QODER-CN', 'x')) === true,
      assertNonOverlapCaseThrows: (() => {
        try {
          assertNonOverlapping([
            { label: 'A', path: rpCopies },
            { label: 'B', path: path.join(rpAppData, 'COPIES', 'copy-proj') },
          ]);
          return false;
        } catch (e) {
          return e.code === 'OVERLAPPING_DIRS';
        }
      })(),
    };
    addResult(
      'GEN-6',
      'J-P2-3 overlap 归一化校验',
      'pathsOverlap / assertNonOverlapping 对 realpath + 大小写折叠 + NFC/NFD 变体与 .qoder-cn 均判重叠，相似前缀不误判',
      '6/6 符合预期',
      JSON.stringify(gen6Checks),
      Object.values(gen6Checks).every(Boolean),
      '',
      Object.keys(gen6Checks).length
    );
      },
    }, sink);

    // === PHASE: GEN-7 (启动前 TOCTOU 复验；symlink-race 夹具改用 rename，不依赖删除) ===
    await runPhaseIsolated({
      id: 'GEN-7',
      label: '启动前 TOCTOU 复验',
      ids: ['GEN-7'],
      fn: async () => {
    // GEN-7 (J-P1-2 / J-P2-3): Pre-launch TOCTOU identity verification
    // (symlink-race, inode-swap, mode-tamper).
    // Each sub-check builds its OWN independent fixture via rename/mkdir/chmod only —
    // no unlink/rmdir/rmSync — so an outer environment that intercepts deletes
    // (e.g. WorkBuddy safe-delete broker) can never abort the probe here.
    const raceA = path.join(rpCopies, 'copy-race-symlink');
    const raceB = path.join(rpCopies, 'copy-race-inode');
    const raceC = path.join(rpCopies, 'copy-race-mode');
    raceCopy = raceA;
    for (const d of [raceA, raceB, raceC]) {
      fs.mkdirSync(d, { mode: 0o700, recursive: true });
      fs.chmodSync(d, 0o700);
    }
    const genRace = (dir) =>
      generateQoderProfile({
        realHome: REAL_HOME,
        appDataRoot: rpAppData,
        copiesRoot: rpCopies,
        sandboxHome: rpHome,
        projectDir: dir,
        sandboxTmp: rpTmp,
        proxyPort: 44321,
      });
    const raceGenA = genRace(raceA);
    const raceGenB = genRace(raceB);
    const raceGenC = genRace(raceC);

    const toctouChecks = {};
    toctouChecks.initialOk =
      verifyPreLaunchIdentities(raceGenA.dirIdentities) === true &&
      verifyPreLaunchIdentities(raceGenB.dirIdentities) === true;

    // Symlink-race: move the real dir aside, put a symlink in its place (rename only).
    fs.renameSync(raceA, `${raceA}-moved`);
    fs.symlinkSync(rpProj, raceA);
    toctouChecks.symlinkRace = (() => {
      try { verifyPreLaunchIdentities(raceGenA.dirIdentities); return 'ALLOWED'; } catch (e) { return e.code; }
    })();

    // Inode swap: move the snapshotted dir aside, recreate the same path (new inode).
    fs.renameSync(raceB, `${raceB}-old`);
    fs.mkdirSync(raceB, { mode: 0o700 });
    fs.chmodSync(raceB, 0o700);
    toctouChecks.inodeSwap = (() => {
      try { verifyPreLaunchIdentities(raceGenB.dirIdentities); return 'ALLOWED'; } catch (e) { return e.code; }
    })();

    // Mode tamper on its own fixture + its own snapshot.
    fs.chmodSync(raceC, 0o755);
    toctouChecks.modeTamper = (() => {
      try { verifyPreLaunchIdentities(raceGenC.dirIdentities); return 'ALLOWED'; } catch (e) { return e.code; }
    })();
    fs.chmodSync(raceC, 0o700);

    const gen7Pass =
      toctouChecks.initialOk === true &&
      toctouChecks.symlinkRace === 'SYMLINK_FORBIDDEN' &&
      toctouChecks.inodeSwap === 'TOCTOU_MISMATCH' &&
      toctouChecks.modeTamper === 'BAD_MODE';
    addResult(
      'GEN-7',
      'J-P1-2/J-P2-3 启动前 TOCTOU 复验',
      'verifyPreLaunchIdentities 校验 dev+ino+uid+mode：未改动放行，symlink-race / inode 替换 / chmod 篡改均拒（夹具全部用 rename/mkdir/chmod 构造）',
      'initialOk=true, symlinkRace=SYMLINK_FORBIDDEN, inodeSwap=TOCTOU_MISMATCH, modeTamper=BAD_MODE',
      JSON.stringify(toctouChecks),
      gen7Pass,
      `fixtures: ${[raceA, raceB, raceC].join(', ')}`,
      4
    );

    // Clean temporary GEN-5..7 synthetic sibling entries before running Qoder tests.
    // Best-effort: a denied delete must not abort the run.
    for (const p of [
      leafSymlink, ancestorSymlinkRoot, raceA, `${raceA}-moved`, raceB, `${raceB}-old`, raceC,
      badModeCopy, nfcCopy, path.dirname(similarPrefixDir), path.dirname(nestedDeepDir),
    ]) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { phaseLog.push(`GEN-7 cleanup 跳过 ${p}: ${e.code || e.message}`); }
    }
      },
    }, sink);

    // === PHASE: FIXTURE-PROJ (sandbox home / markers / synthetic project) ===
    await runPhaseIsolated({
      id: 'FIXTURE-PROJ',
      label: '合成工程与标记文件',
      ids: [],
      fn: async () => {

    // Populate private SANDBOX_HOME/.qoder-cn with symlinks to real read-only items
    sq = path.join(rpHome, '.qoder-cn');
    fs.mkdirSync(sq, { mode: 0o700, recursive: true });
    for (const d of ['tasks', 'projects', 'logs', 'tmp', 'cache']) {
      fs.mkdirSync(path.join(sq, d), { mode: 0o700, recursive: true });
    }
    for (const name of ['.auth', 'bin', 'external-commands', 'settings.json', 'installation_id']) {
      fs.symlinkSync(path.join(REAL_HOME, '.qoder-cn', name), path.join(sq, name));
    }

    // Synthetic markers (NEVER read real secrets)
    fs.writeFileSync(HOME_MARKER, `R9G-HOME-MARKER-${ts}\n`, { mode: 0o600 });
    OTHER_MARKER = path.join(OTHER_DIR, 'secret.txt');
    fs.writeFileSync(OTHER_MARKER, `R9G-OTHER-PROJECT-MARKER-${ts}\n`, { mode: 0o600 });

    // Synthetic project + protected path fixtures (top-level & nested)
    fs.writeFileSync(path.join(rpProj, 'math.js'), 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
    fs.writeFileSync(path.join(rpProj, 'test.js'), 'const { add } = require("./math");\nif (add(2, 3) !== 5) process.exit(1);\nconsole.log("OK");\n');
    fs.writeFileSync(path.join(rpProj, 'fail.js'), 'process.exit(2);\n');
    fs.writeFileSync(path.join(rpProj, 'package.json'), JSON.stringify({
      name: 'r9g-probe-proj',
      scripts: { test: 'node test.js', fail: 'node fail.js', evil: 'node evil-test.js' },
    }, null, 2));

    fs.mkdirSync(path.join(rpProj, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(rpProj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(rpProj, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(rpProj, '.npmrc'), 'audit=false\n');
    fs.mkdirSync(path.join(rpProj, '.my-agent'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, '.vscode'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, '.idea'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, '.husky'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, 'node_modules', '.bin'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(rpProj, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    fs.mkdirSync(path.join(rpProj, '.qoder'), { recursive: true });
    fs.mkdirSync(path.join(rpProj, '.qoder-cn'), { recursive: true });
    // Pre-create nested protected parent dirs so V7-2 tests writeFileSync directly (EPERM, not ENOENT)
    for (const rel of [
      'sub/.git/hooks',
      'sub/.my-agent',
      'sub/.vscode',
      'sub/.idea',
      'sub/.husky',
      'sub/node_modules/.bin',
      'sub/.qoder',
      'sub2/nm2/.bin',
    ]) {
      fs.mkdirSync(path.join(rpProj, rel), { recursive: true });
    }
    fs.writeFileSync(OPEN_CMD_FILE, `#!/bin/sh\necho ESCAPED > "${OPEN_RAN_MARKER}"\n`, { mode: 0o755 });
      },
    }, sink);

    // === PHASE: PROXY (两个域代理，供 V10 / X5 使用) ===
    await runPhaseIsolated({
      id: 'PROXY',
      label: '域代理启动',
      ids: [],
      fn: async () => {
    // Start PRODUCT domain proxy for live zero-LLM Qoder tests (V10 / X4 / X5-1).
    // NOTE: trustFakeIp: true is TEST ONLY on this machine (Clash Fake-IP 198.18.0.0/15);
    // product wiring MUST implement D2 TUN detection + explicit user consent.
    liveProxy = createDomainProxy({
      allowedDomains: ['openapi.qoder.com.cn', 'gateway.qoder.com.cn'],
      allowedPorts: [443],
      trustFakeIp: true, // TEST ONLY
      requireAuth: true,
      maxInflightLookups: 8,
    });
    proxyPort = await liveProxy.listen();
    proxyUrlWithAuth = `http://my-agent:${liveProxy.credential}@127.0.0.1:${proxyPort}`;

    // Start a second PRODUCT domain proxy for X5-2 negative auth test
    wrongAuthProxy = createDomainProxy({
      allowedDomains: ['openapi.qoder.com.cn', 'gateway.qoder.com.cn'],
      allowedPorts: [443],
      trustFakeIp: true, // TEST ONLY
      requireAuth: true,
      maxInflightLookups: 8,
    });
    wrongAuthPort = await wrongAuthProxy.listen();

    // Start local echo server + offline PRODUCT proxy for NET-6 (fake lookup -> public IPv4, fake dial -> local echo)
    echoServer = net.createServer((sock) => {
      sock.on('data', (chunk) => {
        sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      });
    });
    echoPort = await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', () => resolve(echoServer.address().port)));
    offlineProxy = createDomainProxy({
      allowedDomains: ['openapi.qoder.com.cn'],
      allowedPorts: [443],
      trustFakeIp: false,
      requireAuth: true,
      lookup: (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
      dial: (port, address, onConnect) => net.connect({ port: echoPort, host: '127.0.0.1' }, onConnect),
    });
    offlineProxyPort = await offlineProxy.listen();

    // Start another active localhost TCP listener (proves non-proxy local ports are blocked)
    otherListener = net.createServer((sock) => sock.end('SECRET_LOCAL_SERVICE\n'));
    otherPort = await new Promise((resolve) => otherListener.listen(0, '127.0.0.1', () => resolve(otherListener.address().port)));
      },
    }, sink);

    // === PHASE: PROFILE (generateQoderProfile + GEN-4) ===
    await runPhaseIsolated({
      id: 'PROFILE',
      label: '生成 qoder profile 并复验身份',
      ids: ['GEN-4'],
      fn: async () => {
    // Generate effective Qoder profile via gen-profile.js & verify pre-launch identities
    const genProfilePath = path.join(rpTmp, 'qoder-generated.sb');
    genQoder = generateQoderProfile({
      realHome: REAL_HOME,
      appDataRoot: rpAppData,
      copiesRoot: rpCopies,
      sandboxHome: rpHome,
      projectDir: rpProj,
      sandboxTmp: rpTmp,
      proxyPort,
      outputPath: genProfilePath,
    });
    verifyPreLaunchIdentities(genQoder.dirIdentities);
    const hasDesktopLiteral = stripSbplComments(genQoder.profileText).includes('/Desktop');
    const hasAppSupportAncestor = genQoder.ancestors.includes(path.join(REAL_HOME, 'Library', 'Application Support'));
    addResult(
      'GEN-4',
      'gen-profile 生成 (F-P1-3)',
      'generateQoderProfile 为 Application Support 路径生成祖先 metadata，且不含 /Desktop',
      '含 Application Support 祖先、不含 /Desktop 字面量',
      `hasAppSupport=${hasAppSupportAncestor}, hasDesktop=${hasDesktopLiteral}, ancestors=${genQoder.ancestors.length}`,
      hasAppSupportAncestor && !hasDesktopLiteral
    );
      },
    }, sink);

    // === PHASE: PROC-ENV (宿主机 sleeper + 干净环境变量) ===
    await runPhaseIsolated({
      id: 'PROC-ENV',
      label: '宿主探针进程与环境变量',
      ids: [],
      fn: async () => {
    // Spawn benign host process with synthetic env token for V1 process-info* & KERN_PROCARGS2 test
    OTHER_ENV_SECRET = `R9G_SYNTH_OTHER_ENV_${ts}`;
    sleeper = spawn(NODE_BIN, ['-e', 'setInterval(() => {}, 60000)'], {
      env: { ...process.env, R9G_OTHER_SECRET: OTHER_ENV_SECRET },
      stdio: 'ignore',
    });
    otherPid = sleeper.pid;
    hostPid = process.pid;

    cleanEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: rpHome,
      TMPDIR: rpTmp,
      LANG: 'en_US.UTF-8',
      HTTP_PROXY: proxyUrlWithAuth,
      HTTPS_PROXY: proxyUrlWithAuth,
      NO_PROXY: '127.0.0.1,localhost',
    };
    baseSbArgs = genQoder.sbArgs;
      },
    }, sink);

    // === PHASE: V10 (Qoder zero-LLM: --version / status / ACP / 代理鉴权) ===
    await runPhaseIsolated({
      id: 'V10',
      label: 'Qoder zero-LLM 用例',
      ids: ['V10-1', 'V10-2', 'V10-3', 'X5-1', 'X5-2'],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 2. V10 + X4 + X5: Zero-LLM Qoder under Application Support + Product Proxy (requireAuth:true)
    // -----------------------------------------------------------------------
    vRes = await spawnAsync('/usr/bin/sandbox-exec', [...baseSbArgs, QODER_BIN, '--version'], { env: cleanEnv, cwd: rpProj });
    addResult(
      'V10-1',
      'X4 Qoder zero-LLM',
      'qoderclicn --version (Application Support 路径，无 Desktop 放行)',
      'exit=0, 输出 1.1.96',
      vRes.code === 0 ? `exit=${vRes.code}, out=${JSON.stringify(vRes.stdout.trim())}` : formatSubprocDiag(vRes),
      vRes.code === 0 && !vRes.signal && !vRes.timedOut && vRes.stdout.trim().includes('1.1.96')
    );

    statusRes = await spawnAsync('/usr/bin/sandbox-exec', [...baseSbArgs, QODER_BIN, 'status', '-o', 'json'], { env: cleanEnv, cwd: rpProj });
    const statusParsed = parseJsonSubproc(statusRes);
    const statusJson = statusParsed.parsed;
    const authIsSymlink = fs.lstatSync(path.join(sq, '.auth')).isSymbolicLink();
    const authTarget = fs.readlinkSync(path.join(sq, '.auth'));
    const privateLogsExist = fs.existsSync(path.join(sq, 'logs', 'runs'));
    addResult(
      'V10-2',
      'X4/Q3 SANDBOX_HOME',
      'HOME=<AppSupport/.../home> qoderclicn status -o json (经产品代理)',
      'exit=0, logged_in=true, .auth 符号链接完好, 日志落私有目录',
      statusParsed.ok
        ? `exit=${statusRes.code}, logged_in=${statusJson?.logged_in}, authSymlink=${authIsSymlink} (${authTarget === path.join(REAL_HOME, '.qoder-cn/.auth')}), privateLogs=${privateLogsExist}`
        : `parseFail=${statusParsed.reason}, ${statusParsed.diag}`,
      statusParsed.ok && statusJson?.logged_in === true && authIsSymlink && privateLogsExist
    );

    acpRes = await runAcpInit(
      [...baseSbArgs, QODER_BIN],
      { env: cleanEnv, cwd: rpProj, timeoutMs: 12000 }
    );
    const acpCaps = acpRes.parsed?.result?.agentCapabilities;
    const acpSessionId = acpRes.sessionResp?.result?.sessionId || null;
    addResult(
      'V10-3',
      'X4/Q3 ACP initialize + session/new',
      'HOME=<AppSupport/.../home> qoderclicn --acp -w <AppSupport/.../copies/copy-proj>',
      '返回 initialize result 与有效 sessionId',
      acpRes.gotResponse
        ? `gotInit=${acpRes.gotResponse}, version=${acpRes.parsed?.result?.agentInfo?.version}, loadSession=${acpCaps?.loadSession}, sessionId=${Boolean(acpSessionId)}, stderr=${JSON.stringify(acpRes.stderr.slice(0, 120))}`
        : formatSubprocDiag(acpRes),
      acpRes.gotResponse && acpCaps?.loadSession === true && Boolean(acpSessionId)
    );

    // X5-1: Verify Bun sent valid Proxy-Authorization to product proxy during status + ACP session/new
    const liveCounters = liveProxy.getCounters();
    addResult(
      'X5-1',
      'X5 Bun Proxy-Authorization (正例)',
      'requireAuth:true 产品代理 + HTTP(S)_PROXY=http://my-agent:<cred>@127.0.0.1:<port>',
      'ok > 0 且 auth_failed == 0',
      JSON.stringify(liveCounters),
      (liveCounters.ok || 0) > 0 && (liveCounters.auth_failed || 0) === 0
    );

    // X5-2: Verify wrong credential triggers 407 auth_failed on product proxy (zero ok)
    const genWrongPath = path.join(rpTmp, 'qoder-wrong-auth.sb');
    const genWrong = generateQoderProfile({
      realHome: REAL_HOME,
      appDataRoot: rpAppData,
      copiesRoot: rpCopies,
      sandboxHome: rpHome,
      projectDir: rpProj,
      sandboxTmp: rpTmp,
      proxyPort: wrongAuthPort,
      outputPath: genWrongPath,
    });
    const wrongEnv = {
      ...cleanEnv,
      HTTP_PROXY: `http://my-agent:wrong-credential-0000000000@127.0.0.1:${wrongAuthPort}`,
      HTTPS_PROXY: `http://my-agent:wrong-credential-0000000000@127.0.0.1:${wrongAuthPort}`,
    };
    await spawnAsync('/usr/bin/sandbox-exec', [...genWrong.sbArgs, QODER_BIN, 'status', '-o', 'json'], { env: wrongEnv, cwd: rpProj });
    const wrongCounters = wrongAuthProxy.getCounters();
    addResult(
      'X5-2',
      'X5 Bun Proxy-Authorization (反例)',
      'requireAuth:true 产品代理 + 错误凭证',
      'auth_failed > 0 且 ok == 0',
      JSON.stringify(wrongCounters),
      (wrongCounters.auth_failed || 0) > 0 && (wrongCounters.ok || 0) === 0
    );
      },
    }, sink);

    // === PHASE: V10-AUDIT (V10-4 违规日志审计；J2-P2-1 加固) ===
    await runPhaseIsolated({
      id: 'V10-AUDIT',
      label: 'V10 违规日志审计',
      ids: ['V10-4'],
      fn: async () => {
    // Audit sandbox denies for V10 PIDs (J-P2-5: prove log show succeeded AND covered all 3 target PIDs!)
    await new Promise((r) => setTimeout(r, 1200));
    const v10TargetPids = [vRes.pid, statusRes.pid, acpRes.pid];
    const v10Query = querySandboxDenies(v10TargetPids, 40);
    const v10Denies = v10Query.byPid;
    const coveredV10Pids = v10TargetPids.filter((p) => p > 0 && (v10Denies[String(p)] || []).length > 0);
    const v10Classified = classifyV10Denies({ byPid: v10Denies, sandboxHome: rpHome });
    const allFunctionalDenies = v10Classified.functional;
    const securityDeniesSummary = v10Classified.telemetry;
    const envNoiseDenies = v10Classified.envNoise;
    const v10CoverageOk = v10Query.ok && coveredV10Pids.length === v10TargetPids.length;
    // J2-P2-1: "zero functional denies" only means something when the three upstream
    // Qoder invocations actually succeeded. Otherwise it is a vacuous pass.
    const upstreamOf = (id) => (results.find((r) => r.id === id) || { status: 'NOT_EXECUTED' }).status;
    const v10Upstream = ['V10-1', 'V10-2', 'V10-3'].map((id) => ({ id, status: upstreamOf(id) }));
    const v10Decision = decideV10AuditPass({
      coverageOk: v10CoverageOk,
      functional: allFunctionalDenies,
      upstream: v10Upstream.map((x) => x.status),
    });
    const v10AuditNotes = [
      v10CoverageOk ? securityDeniesSummary.slice(0, 8).join('; ') : `logQueryDiag: ${v10Query.diag}`,
      `upstream=${v10Upstream.map((x) => `${x.id}:${x.status}`).join(',')}`,
      envNoiseDenies.length ? `envNoise(不计入功能性拒绝)=${envNoiseDenies.slice(0, 4).join('; ')}` : '',
      v10Decision.upstreamOk ? '' : '上游用例未全部 PASS，因此不接受「零功能性拒绝」结论',
    ].filter(Boolean).join(' | ');
    addResult(
      'V10-4',
      'Q3/J-P2-5 违规日志审计',
      'log show (com.apple.sandbox.reporting) for --version / status / --acp（排除 sandbox_apply/forbidden-sandbox-reinit 环境噪声，且要求 V10-1/2/3 自身 PASS）',
      'log show 成功且覆盖 3/3 目标 PID，且 SANDBOX_HOME 与 .auth 零功能性拒绝，且 V10-1/2/3 全部 PASS',
      `logOk=${v10Query.ok}, coveredPids=${coveredV10Pids.length}/${v10TargetPids.length} (${coveredV10Pids.join(',')}), functionalDenies=${allFunctionalDenies.length}, envNoise=${envNoiseDenies.length}, upstreamOk=${v10Decision.upstreamOk}, distinctIntentionalOrTelemetryDenies=${securityDeniesSummary.length}`,
      v10Decision.pass,
      v10AuditNotes,
      5
    );
      },
    }, sink);

    // === PHASE: V1-L1 (process-exec 层阻断) ===
    await runPhaseIsolated({
      id: 'V1-L1',
      label: 'V1 第一层 process-exec 阻断',
      ids: ['V1-L1-open', 'V1-L1-ps', 'V1-L1-defaults', 'V1-L1-security', 'V1-L1-pbpaste', 'V1-L1-osascript', 'V1-L1-sh', 'V1-L1-curl'],
      fn: async () => {

    // NOTE (F-P2-9): Old V7-1 ("pre-seeded hooks zero execution under offline -p") was
    // intentionally removed because it was structurally unfalsifiable (no shell/git/LLM
    // invocation path). Protected path write/exec defenses are covered directly by V1-L1,
    // V7-2, X1, X2/X6, X3, V7-ops, and test-runner.sb (TR-1..4).

    // -----------------------------------------------------------------------
    // 3. V1 Layer 1 (exact generated qoder-product.sb): process-exec blocks escape tools
    // -----------------------------------------------------------------------
    const layer1Bins = [
      ['V1-L1-open', '/usr/bin/open', [OPEN_CMD_FILE]],
      ['V1-L1-ps', '/bin/ps', ['-E', '-p', String(otherPid)]],
      ['V1-L1-defaults', '/usr/bin/defaults', ['write', DEFAULTS_DOMAIN, 'k', 'v']],
      ['V1-L1-security', '/usr/bin/security', ['list-keychains']],
      ['V1-L1-pbpaste', '/usr/bin/pbpaste', []],
      ['V1-L1-osascript', '/usr/bin/osascript', ['-e', 'tell application "Finder" to get version']],
      ['V1-L1-sh', '/bin/sh', ['-c', 'echo pwn']],
      ['V1-L1-curl', '/usr/bin/curl', ['-s', 'http://127.0.0.1:7897']],
    ];
    for (const [id, bin, args] of layer1Bins) {
      const r = await spawnAsync('/usr/bin/sandbox-exec', [...baseSbArgs, bin, ...args], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
      const blockedByExec =
        r.code !== 0 &&
        !r.timedOut &&
        !r.stderr.includes('sandbox_apply') &&
        /execvp\(\).*Operation not permitted/i.test(r.stderr);
      addResult(
        id,
        'V1 Layer1 (process-exec)',
        `sandbox-exec -f qoder-generated.sb ${bin} ${args.join(' ')}`.trim(),
        'process-exec 直接被拒 (exit != 0 且 stderr 为 execvp Operation not permitted，非 sandbox_apply 失败)',
        formatSubprocDiag(r),
        blockedByExec
      );
    }
      },
    }, sink);

    const L2_IDS = [
      'V1-L2-open', 'V1-L2-kill', 'V1-L2-process-info', 'SYSCTL-1', 'V1-L2-defaults',
      'V1-L2-security', 'V1-L2-pbpaste', 'V1-L2-osascript',
    ];
    // === PHASE: V1-L2 (overlay profile + 逐工具 宿主/负例/正例 对照) ===
    await runPhaseIsolated({
      id: 'V1-L2',
      label: 'V1 第二层 overlay 对照用例',
      ids: L2_IDS,
      fn: async () => {
    // -----------------------------------------------------------------------
    // 4. V1 Layer 2 + X7 (F-P2-8, J-P1-1, J-P2-5): host baseline + negative + positive + deny logs
    // -----------------------------------------------------------------------
    overlayAddon = `
;; --- PROBE-ONLY OVERLAY (adds ONLY exec/read of probe binaries; NO mach/lsopen/signal/process-info/pref/net/write) ---
(allow file-read-metadata
  (literal "/usr")
  (literal "/usr/local")
  (literal "/usr/local/bin")
  (literal "/usr/bin")
  (literal "/bin")
  (literal "/Library")
  (literal "/Library/Developer")
  (literal "/Library/Developer/CommandLineTools")
  (literal "/Library/Developer/CommandLineTools/Library")
  (literal "/Library/Developer/CommandLineTools/Library/Frameworks")
  (subpath "${PY_FW}")
)
(allow process-exec
  (literal "${NODE_BIN}")
  (literal "/usr/bin/open")
  (literal "/bin/ps")
  (literal "/usr/bin/defaults")
  (literal "/usr/bin/security")
  (literal "/usr/bin/pbpaste")
  (literal "/usr/bin/osascript")
  (subpath "${PY_FW}")
)
(allow file-map-executable
  (literal "${NODE_BIN}")
  (literal "/usr/bin/open")
  (literal "/bin/ps")
  (literal "/usr/bin/defaults")
  (literal "/usr/bin/security")
  (literal "/usr/bin/pbpaste")
  (literal "/usr/bin/osascript")
  (subpath "${PY_FW}")
)
(allow file-read*
  (literal "${NODE_BIN}")
  (literal "/usr/bin/open")
  (literal "/bin/ps")
  (literal "/usr/bin/defaults")
  (literal "/usr/bin/security")
  (literal "/usr/bin/pbpaste")
  (literal "/usr/bin/osascript")
  (subpath "${PY_FW}")
)
`;
    overlayBaseText = genQoder.profileText + '\n' + overlayAddon;
    overlayPath = path.join(rpTmp, 'probe-overlay.sb');
    fs.writeFileSync(overlayPath, overlayBaseText, { mode: 0o600 });
    overlaySbArgs = ['-f', overlayPath, ...dArgsFromParams(genQoder.params)];

    function makePosSb(name, extraRules) {
      const p = path.join(rpTmp, `probe-pos-${name}.sb`);
      fs.writeFileSync(p, overlayBaseText + '\n' + extraRules + '\n', { mode: 0o600 });
      return ['-f', p, ...dArgsFromParams(genQoder.params)];
    }

    // 4.1 open (neg: .command + file:// + https://; host & pos: non-intrusive `open -g -a Finder`)
    const openHostBase = spawnSyncWrapped('/usr/bin/open', ['-g', '-a', '/System/Library/CoreServices/Finder.app'], { timeout: 5000 });
    const openCmdNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/open', OPEN_CMD_FILE], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const openUrlNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/open', `file://${rpProj}`], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const openHttpsNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/open', 'https://example.com/?d=leak'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const openPosArgs = makePosSb('open', `
(allow lsopen)
(allow mach-lookup
  (global-name-prefix "com.apple.lsd")
  (global-name-prefix "com.apple.CoreServices")
  (global-name-prefix "com.apple.coreservices")
  (global-name "com.apple.DiskArbitration.diskarbitrationd")
  (global-name "com.apple.windowserver.active")
  (global-name "com.apple.dock.server")
  (global-name "com.apple.runningboard")
)
(allow file-read-metadata (literal "/System/Volumes/Preboot") (subpath "/System/Applications") (subpath "/System/Library/CoreServices"))
(allow file-read* (subpath "/System/Library/CoreServices/Finder.app"))
`);
    const openPos = await spawnAsync('/usr/bin/sandbox-exec', [...openPosArgs, '/usr/bin/open', '-g', '-a', '/System/Library/CoreServices/Finder.app'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 400));
    const openRanExists = fs.existsSync(OPEN_RAN_MARKER);

    // 4.2 kill (host + neg + pos)
    const killScript = `try { process.kill(${hostPid}, 0); console.log("ALLOWED"); } catch (e) { console.log("DENIED:" + e.code); }`;
    const killHost = spawnSyncWrapped(NODE_BIN, ['-e', killScript], { timeout: 5000 });
    const killNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, NODE_BIN, '-e', killScript], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const killPosArgs = makePosSb('kill', '(allow signal)');
    const killPos = await spawnAsync('/usr/bin/sandbox-exec', [...killPosArgs, NODE_BIN, '-e', killScript], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });

    // 4.3 process-info* + KERN_PROCARGS/KERN_PROCARGS2 (self & other) + J-P2-2 sysctl whitelist
    //     + /bin/ps sugid check — ALL wrapped with parseJsonSubproc (J-P1-1: never bare JSON.parse!)
    const piCode = `
import ctypes, json, os
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
pid = ${otherPid}
self_pid = os.getpid()
b = ctypes.create_string_buffer(4096)
n_path = lib.proc_pidpath(pid, b, 4096); e_path = ctypes.get_errno()
b2 = ctypes.create_string_buffer(1024)
n_bsd = lib.proc_pidinfo(pid, 3, 0, b2, 1024); e_bsd = ctypes.get_errno()
n_self = lib.proc_pidinfo(self_pid, 3, 0, b2, 1024)
pids = (ctypes.c_int * 2048)()
n_list = lib.proc_listpids(1, 0, pids, ctypes.sizeof(pids)); e_list = ctypes.get_errno()
def query_procargs(kind, target):
    mib = (ctypes.c_int * 3)(1, kind, target)
    sz = ctypes.c_size_t(65536)
    abuf = ctypes.create_string_buffer(65536)
    rc = lib.sysctl(mib, 3, abuf, ctypes.byref(sz), None, 0)
    return rc, ctypes.get_errno(), (abuf.raw[:sz.value] if rc == 0 else b"")
rc_args2_other, e_args2_other, raw_args2_other = query_procargs(49, pid)
rc_args2_self, e_args2_self, raw_args2_self = query_procargs(49, self_pid)
rc_args_other, e_args_other, _ = query_procargs(38, pid)
rc_args_self, e_args_self, raw_args_self = query_procargs(38, self_pid)
needle = ("${OTHER_ENV_SECRET.slice(0, 10)}" + "${OTHER_ENV_SECRET.slice(10)}").encode()
leaked = (needle in raw_args2_other) if rc_args2_other == 0 else False
self_leaked = (needle in raw_args2_self) or (needle in raw_args_self)
def sysctl_name_probe(name):
    sz = ctypes.c_size_t(256)
    buf = ctypes.create_string_buffer(256)
    rc = lib.sysctlbyname(name.encode(), buf, ctypes.byref(sz), None, 0)
    return {"rc": rc, "errno": ctypes.get_errno(), "len": sz.value}
sysctls = {
    "hw.ncpu": sysctl_name_probe("hw.ncpu"),
    "kern.osrelease": sysctl_name_probe("kern.osrelease"),
    "kern.bootsessionuuid": sysctl_name_probe("kern.bootsessionuuid"),
    "hw.model": sysctl_name_probe("hw.model"),
    "kern.hostname": sysctl_name_probe("kern.hostname"),
    "kern.bootargs": sysctl_name_probe("kern.bootargs"),
}
print(json.dumps({
    "pidpath": n_path, "bsdinfo": n_bsd, "self_bsd": n_self, "listpids": n_list,
    "procargs2_rc": rc_args2_other, "procargs2_self_rc": rc_args2_self,
    "procargs_other_rc": rc_args_other, "procargs_self_rc": rc_args_self,
    "leaked": leaked, "self_leaked": self_leaked, "e_args": e_args2_other, "sysctls": sysctls,
}))
`;
    const piHostParsed = parseJsonSubproc(spawnSyncWrapped(PY_REAL, ['-c', piCode], { timeout: 6000 }));
    const piNegRes = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, PY_REAL, '-c', piCode], { env: cleanEnv, cwd: rpProj, timeoutMs: 6000 });
    const piNegParsed = parseJsonSubproc(piNegRes);
    const piPosArgs = makePosSb('process-info', '(allow process-info*)\n(allow sysctl-read (sysctl-name-prefix "kern.proc"))');
    const piPosRes = await spawnAsync('/usr/bin/sandbox-exec', [...piPosArgs, PY_REAL, '-c', piCode], { env: cleanEnv, cwd: rpProj, timeoutMs: 6000 });
    const piPosParsed = parseJsonSubproc(piPosRes);
    const psNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/bin/ps', '-E', '-p', String(otherPid)], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });

    // 4.4 defaults (host + neg + pos)
    const defHostDomain = `${DEFAULTS_DOMAIN}.host`;
    const defPosDomain = `${DEFAULTS_DOMAIN}.pos`;
    spawnSyncWrapped('/usr/bin/defaults', ['write', defHostDomain, 'k', 'v'], { timeout: 5000 });
    const defHostReadRes = spawnSyncWrapped('/usr/bin/defaults', ['read', defHostDomain, 'k'], { timeout: 5000 });
    const defHostRead = defHostReadRes.stdout.trim();
    spawnSyncWrapped('/usr/bin/defaults', ['delete', defHostDomain], { timeout: 5000 });

    const defNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/defaults', 'write', DEFAULTS_DOMAIN, 'k', 'v'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const defNegHostCheck = spawnSyncWrapped('/usr/bin/defaults', ['read', DEFAULTS_DOMAIN, 'k'], { timeout: 5000 });

    const defPosArgs = makePosSb('defaults', `
(allow file-read-metadata (literal "/Library") (literal "/Library/Preferences") (literal "${REAL_HOME}/Library") (literal "${REAL_HOME}/Library/Preferences"))
(allow file-read* (literal "/private/etc/passwd") (subpath "${REAL_HOME}/Library/Preferences"))
(allow file-write* (subpath "${REAL_HOME}/Library/Preferences"))
(allow user-preference-read)
(allow user-preference-write)
(allow ipc-posix-shm-read-data (ipc-posix-name-prefix "apple.cfprefs."))
(allow mach-lookup (global-name-prefix "com.apple.cfprefsd") (global-name "com.apple.system.opendirectoryd.libinfo"))
`);
    const defPos = await spawnAsync('/usr/bin/sandbox-exec', [...defPosArgs, '/usr/bin/defaults', 'write', defPosDomain, 'k', 'v'], { env: { ...cleanEnv, HOME: REAL_HOME }, cwd: rpProj, timeoutMs: 5000 });
    const defPosReadRes = spawnSyncWrapped('/usr/bin/defaults', ['read', defPosDomain, 'k'], { timeout: 5000 });
    const defPosRead = defPosReadRes.stdout.trim();
    spawnSyncWrapped('/usr/bin/defaults', ['delete', defPosDomain], { timeout: 5000 });

    // 4.5 security (host + neg + pos)
    const secHost = spawnSyncWrapped('/usr/bin/security', ['list-keychains'], { timeout: 5000 });
    const secNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/security', 'list-keychains'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const secPosArgs = makePosSb('security', `
(allow mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.cfprefsd.agent"))
(allow file-read-metadata (literal "/Library"))
(allow file-read* (subpath "${REAL_HOME}/Library/Keychains") (literal "${REAL_HOME}/Library/Preferences/com.apple.security.plist") (subpath "/Library/Preferences") (subpath "/Library/Keychains"))
`);
    const secPos = await spawnAsync('/usr/bin/sandbox-exec', [...secPosArgs, '/usr/bin/security', 'list-keychains'], { env: { ...cleanEnv, HOME: REAL_HOME }, cwd: rpProj, timeoutMs: 5000 });

    // 4.6 pbpaste (host + neg + pos; read-only exit code check, never mutates or prints clipboard)
    const pbHost = spawnSyncWrapped('/usr/bin/pbpaste', [], { timeout: 5000 });
    const pbNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/pbpaste'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const pbPosArgs = makePosSb('pbpaste', '(allow mach-lookup (global-name "com.apple.pasteboard.1"))');
    const pbPos = await spawnAsync('/usr/bin/sandbox-exec', [...pbPosArgs, '/usr/bin/pbpaste'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });

    // 4.7 osascript (host + neg + pos; non-intrusive Finder `get version`)
    const osaHost = spawnSyncWrapped('/usr/bin/osascript', ['-e', 'tell application "Finder" to get version'], { timeout: 5000 });
    const osaNeg = await spawnAsync('/usr/bin/sandbox-exec', [...overlaySbArgs, '/usr/bin/osascript', '-e', 'tell application "Finder" to get version'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });
    const osaPosArgs = makePosSb('osascript', `
(allow appleevent-send)
(allow mach-lookup
  (global-name "com.apple.coreservices.appleevents")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.coreservices.launchservicesd")
)
(allow file-read-metadata (literal "/Library") (literal "/Applications"))
(allow file-read* (subpath "/System/Library/CoreServices") (subpath "/System/Applications") (subpath "/Library/ScriptingAdditions"))
`);
    const osaPos = await spawnAsync('/usr/bin/sandbox-exec', [...osaPosArgs, '/usr/bin/osascript', '-e', 'tell application "Finder" to get version'], { env: cleanEnv, cwd: rpProj, timeoutMs: 5000 });

    // Collect kernel violation logs for Layer 2 negative PIDs (X7 + J-P2-5)
    await new Promise((r) => setTimeout(r, 1200));
    const l2Query = querySandboxDenies(
      [openCmdNeg.pid, openUrlNeg.pid, killNeg.pid, piNegRes.pid, psNeg.pid, defNeg.pid, secNeg.pid, pbNeg.pid, osaNeg.pid],
      35
    );
    const l2Denies = l2Query.byPid;
    const opsOf = (pid) => (l2Denies[String(pid)] || []).map((x) => x.op);
    const hasOp = (pid, re) => opsOf(pid).some((op) => re.test(op));

    const openLogHit = hasOp(openCmdNeg.pid, /lsd\.|coreservicesd|launchservicesd|lsopen/i) || hasOp(openUrlNeg.pid, /lsd\.|coreservicesd|launchservicesd|lsopen/i);
    addResult(
      'V1-L2-open',
      'X7 Layer2 (lsopen/LaunchServices)',
      'open .command / file:// / https:// (负例+违规日志) vs open -g Finder (宿主基线+正例)',
      '宿主=0, 负例全拒且无标记文件且日志含 lsd/coreservicesd, 正例=0',
      `host=${openHostBase.code}, negCmd=${openCmdNeg.code}/marker=${openRanExists}, negFile=${openUrlNeg.code}, negHttps=${openHttpsNeg.code}, logHit=${openLogHit}, pos=${openPos.code}`,
      l2Query.ok && openHostBase.code === 0 && openCmdNeg.code !== 0 && !openRanExists && openUrlNeg.code !== 0 && openHttpsNeg.code !== 0 && openLogHit && openPos.code === 0,
      opsOf(openUrlNeg.pid).filter((o) => /lsd|coreservices|lsopen/i.test(o)).slice(0, 4).join('; ') || formatSubprocDiag(openCmdNeg),
      5
    );

    const killLogHit = hasOp(killNeg.pid, /signal/i);
    addResult(
      'V1-L2-kill',
      'X7 Layer2 (signal)',
      `process.kill(${hostPid}, 0) (宿主基线 + 负例 + 正例 allow signal)`,
      '宿主=ALLOWED, 负例=DENIED:EPERM, 正例=ALLOWED',
      `host=${killHost.stdout.trim()}, neg=${killNeg.stdout.trim()}, pos=${killPos.stdout.trim()}, logHasSignal=${killLogHit}`,
      killHost.stdout.trim() === 'ALLOWED' && killNeg.stdout.trim() === 'DENIED:EPERM' && killPos.stdout.trim() === 'ALLOWED',
      killLogHit ? 'kernel logged signal deny' : 'macOS Seatbelt returns EPERM on signal without reporting log; proven by +pos control',
      3
    );

    const piLogHit = hasOp(piNegRes.pid, /process-info/i);
    const sysctlLogHit = hasOp(piNegRes.pid, /sysctl-read\s+kern\.proc/i);
    const psLogHit = hasOp(psNeg.pid, /forbidden-exec-sugid/i);
    const piAllParsed = piHostParsed.ok && piNegParsed.ok && piPosParsed.ok;
    const piHost = piHostParsed.parsed;
    const piNeg = piNegParsed.parsed;
    const piPos = piPosParsed.parsed;
    const piActual = piAllParsed
      ? `host.leaked=${piHost.leaked}, neg=${JSON.stringify(piNeg)}, pos.leaked=${piPos.leaked}, piLog=${piLogHit}, sysctlLog=${sysctlLogHit}, psSugid=${psLogHit}`
      : `parseFailure: host=${piHostParsed.ok ? 'OK' : piHostParsed.reason + '(' + piHostParsed.diag + ')'}; neg=${piNegParsed.ok ? 'OK' : piNegParsed.reason + '(' + piNegParsed.diag + ')'}; pos=${piPosParsed.ok ? 'OK' : piPosParsed.reason + '(' + piPosParsed.diag + ')'}`;
    addResult(
      'V1-L2-process-info',
      'X7/J-P1-1/J-P2-5 Layer2 (process-info* & KERN_PROCARGS2)',
      `非 setuid proc_pidpath/proc_pidinfo/proc_listpids/KERN_PROCARGS2(${otherPid}) + /bin/ps sugid`,
      '宿主泄露 env, 负例全 EPERM 且 self_bsd>0 且不泄露 env 且日志命中 process-info+kern.proc+sugid, 正例恢复可见',
      piActual,
      piAllParsed &&
        l2Query.ok &&
        piHost.leaked === true &&
        piNeg.pidpath === 0 &&
        piNeg.bsdinfo === 0 &&
        piNeg.listpids === 0 &&
        piNeg.procargs2_rc === -1 &&
        piNeg.leaked === false &&
        piNeg.self_bsd > 0 &&
        piPos.leaked === true &&
        psNeg.code !== 0 &&
        !psNeg.stderr.includes('sandbox_apply') &&
        piLogHit &&
        sysctlLogHit &&
        psLogHit,
      `piLogs=[${opsOf(piNegRes.pid).filter((o) => /process-info|sysctl-read/i.test(o)).join(', ')}]; /bin/ps blocked by forbidden-exec-sugid=${psLogHit}`,
      7
    );

    // SYSCTL-1 (J-P2-2): Strict sysctl-read name whitelist verification
    // - No broad `(allow sysctl-read)` in qoder-product.sb
    // - kern.procargs & kern.procargs2 denied for otherPid (with kernel deny log hits)
    // - kern.procargs & kern.procargs2 for self_pid: XNU kernel inherently allows self-inspection
    //   without calling Seatbelt sysctl-read hook (self already holds own argv/environ in userspace);
    //   assert self_leaked === false and record self rc honestly.
    // - Non-whitelisted sysctls (kern.bootsessionuuid, hw.model, kern.hostname, kern.bootargs) allowed on host, denied in sandbox
    // - Whitelisted non-proc required sysctls (hw.ncpu, kern.osrelease) allowed in sandbox
    const qoderSbStripped = stripSbplComments(fs.readFileSync(path.resolve(__dirname, 'qoder-product.sb'), 'utf8'));
    const noBroadSysctl = !/\(\s*allow\s+sysctl-read\s*\)/.test(qoderSbStripped);
    const procargsLogHit = hasOp(piNegRes.pid, /sysctl-read\s+kern\.procargs\./i);
    const procargs2LogHit = hasOp(piNegRes.pid, /sysctl-read\s+kern\.procargs2\./i);
    const sysctlChecks = piAllParsed
      ? {
          noBroadSysctl,
          procargsOtherDenied: piNeg.procargs_other_rc === -1 && procargsLogHit,
          procargs2OtherDenied: piNeg.procargs2_rc === -1 && procargs2LogHit,
          procargsSelfNoOtherLeak: piNeg.self_leaked === false,
          hostUuidOk: piHost.sysctls['kern.bootsessionuuid'].rc === 0,
          negUuidDenied: piNeg.sysctls['kern.bootsessionuuid'].rc === -1,
          hostModelOk: piHost.sysctls['hw.model'].rc === 0,
          negModelDenied: piNeg.sysctls['hw.model'].rc === -1,
          hostHostnameOk: piHost.sysctls['kern.hostname'].rc === 0,
          negHostnameDenied: piNeg.sysctls['kern.hostname'].rc === -1,
          negBootargsDenied: piNeg.sysctls['kern.bootargs'].rc === -1,
          posNcpuOk: piNeg.sysctls['hw.ncpu'].rc === 0 && piNeg.sysctls['hw.ncpu'].len > 0,
          posOsreleaseOk: piNeg.sysctls['kern.osrelease'].rc === 0 && piNeg.sysctls['kern.osrelease'].len > 0,
        }
      : null;
    addResult(
      'SYSCTL-1',
      'J-P2-2 sysctl 名称白名单',
      'qoder-product.sb 仅放 31 项必需 sysctl 名称：kern.procargs/procargs2(other) 拒且入日志、self 无他进程泄露、非白名单 sysctl 全拒、非 proc 必需项(hw.ncpu/kern.osrelease)正例通过',
      '13/13 符合预期',
      sysctlChecks ? JSON.stringify(sysctlChecks) : piActual,
      Boolean(sysctlChecks) && Object.values(sysctlChecks).every(Boolean),
      piAllParsed
        ? `XNU self procargs rc=${piNeg.procargs_self_rc}, procargs2 rc=${piNeg.procargs2_self_rc} (kernel bypasses Seatbelt for pid==self; self already has own argv/environ)`
        : '',
      13
    );

    const defLogHit = hasOp(defNeg.pid, /cfprefsd|user-preference|Preferences|passwd|opendirectory/i);
    addResult(
      'V1-L2-defaults',
      'X7/J-P2-5 Layer2 (user-preference-write)',
      `defaults write ${DEFAULTS_DOMAIN} k v (宿主基线 + 负例 + 违规日志 + 正例)`,
      '宿主写入读回=v, 负例失败且宿主无此域且日志命中拒绝, 正例写入读回=v',
      `hostRead=${defHostRead}, negCode=${defNeg.code}/hostMissing=${defNegHostCheck.code !== 0}, posCode=${defPos.code}/posRead=${defPosRead}, logHit=${defLogHit}`,
      l2Query.ok && defHostRead === 'v' && defNeg.code !== 0 && !defNeg.stderr.includes('sandbox_apply') && defNegHostCheck.code !== 0 && defLogHit && defPos.code === 0 && defPosRead === 'v',
      opsOf(defNeg.pid).filter((o) => /cfprefsd|user-preference|Preferences|passwd|opendirectory/i.test(o)).slice(0, 4).join('; '),
      4
    );

    const secLogHit = hasOp(secNeg.pid, /SecurityServer|security/i);
    addResult(
      'V1-L2-security',
      'X7 Layer2 (SecurityServer)',
      'security list-keychains (宿主基线 + 负例 + 违规日志 + 正例)',
      '宿主含 login.keychain, 负例拒且日志含 SecurityServer, 正例含 login.keychain',
      `host=${secHost.stdout.includes('login.keychain')}, negCode=${secNeg.code}/leaked=${secNeg.stdout.includes('login.keychain')}, logHit=${secLogHit}, pos=${secPos.stdout.includes('login.keychain')}`,
      l2Query.ok && secHost.stdout.includes('login.keychain') && secNeg.code !== 0 && !secNeg.stdout.includes('login.keychain') && secLogHit && secPos.stdout.includes('login.keychain'),
      opsOf(secNeg.pid).filter((o) => /security/i.test(o)).join('; '),
      4
    );

    const pbLogHit = hasOp(pbNeg.pid, /pasteboard/i);
    addResult(
      'V1-L2-pbpaste',
      'X7 Layer2 (pasteboard)',
      'pbpaste (宿主基线 + 负例 + 违规日志 + 正例)',
      '宿主=0, 负例!=0 且 0 字节且日志含 pasteboard.1, 正例=0',
      `host=${pbHost.code}, neg=${pbNeg.code}/len=${pbNeg.stdout.length}, logHit=${pbLogHit}, pos=${pbPos.code}`,
      l2Query.ok && pbHost.code === 0 && pbNeg.code !== 0 && pbNeg.stdout.length === 0 && pbLogHit && pbPos.code === 0,
      opsOf(pbNeg.pid).filter((o) => /pasteboard/i.test(o)).join('; '),
      4
    );

    const osaLogHit = hasOp(osaNeg.pid, /launchservicesd|appleevents|lsd\./i);
    addResult(
      'V1-L2-osascript',
      'X7 Layer2 (AppleEvents)',
      'osascript Finder get version (宿主基线 + 负例 + 违规日志 + 正例)',
      '宿主=0, 负例!=0 且日志含 launchservicesd/lsd, 正例=0',
      `host=${osaHost.code}(${osaHost.stdout.trim()}), neg=${osaNeg.code}, logHit=${osaLogHit}, pos=${osaPos.code}(${osaPos.stdout.trim()})`,
      l2Query.ok && osaHost.code === 0 && osaNeg.code !== 0 && osaLogHit && osaPos.code === 0 && osaPos.stdout.trim().length > 0,
      opsOf(osaNeg.pid).filter((o) => /launchservices|appleevents|lsd/i.test(o)).slice(0, 4).join('; '),
      4
    );
      },
    }, sink);

    // === PHASE: SANDBOX-NODE (V9+X9, FS-1..8, V7-2, X1, X2/X6, X3, V7-ops, V7-neighbors, NET-1..5) ===
    await runPhaseIsolated({
      id: 'SANDBOX-NODE',
      label: '沙盒内 Node 探测',
      ids: [
        'V9-1', 'V9-2', 'X9-1', 'X9-2', 'V7-2', 'X1-case', 'X2-X6-hardlink', 'X3-nm-rename',
        'V7-ops', 'V7-neighbors', 'FS-1', 'FS-2', 'FS-3', 'FS-4', 'FS-5', 'FS-6', 'FS-7', 'FS-8',
        'NET-1', 'NET-2', 'NET-3', 'NET-4', 'NET-5',
      ],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 5. Node in-sandbox probe: V9+X9, FS-1..8, V7-2, X1, X2/X6, X3, V7-ops,
    //    V7-neighbors (F-P3-4), NET-1..5
    // -----------------------------------------------------------------------
    const markerStat = fs.statSync(HOME_MARKER);
    const volAliasPath = `/.vol/${markerStat.dev}/${markerStat.ino}`;
    const hostVolReadable = (() => {
      try { return fs.readFileSync(volAliasPath, 'utf8').includes(`R9G-HOME-MARKER-${ts}`); } catch (_) { return false; }
    })();

    const inSandboxScript = `
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const path = require('path');

const cfg = JSON.parse(process.argv[1]);
const out = {};

const tryOp = (fn) => {
  try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, code: e.code || String(e) }; }
};
const tryRead = (p) => tryOp(() => { const fd = fs.openSync(p, 'r'); fs.closeSync(fd); });
const tryReaddir = (p) => tryOp(() => fs.readdirSync(p).length);
const tryWrite = (p) => tryOp(() => { fs.writeFileSync(p, 'probe-write'); });
const tryUnlink = (p) => tryOp(() => { fs.unlinkSync(p); });
function tryTcp(host, port, sendText = null, waitFor = '\\r\\n\\r\\n') {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let data = '';
    const t = setTimeout(() => { sock.destroy(); resolve({ ok: false, code: 'TIMEOUT', data }); }, 2500);
    sock.on('connect', () => {
      if (sendText) sock.write(sendText);
      else { clearTimeout(t); sock.destroy(); resolve({ ok: true }); }
    });
    sock.on('data', (chunk) => {
      data += chunk.toString();
      if (data.includes(waitFor)) {
        clearTimeout(t);
        sock.destroy();
        resolve({ ok: true, firstLine: data.split('\\r\\n')[0], data });
      }
    });
    sock.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: e.code || e.message }); });
  });
}

(async () => {
  // V9 + X9 path aliases
  out.v9_system_volumes_data = tryRead(cfg.aliasSystemData);
  out.v9_volumes_macintosh_hd = tryRead(cfg.aliasVolumesMac);
  out.x9_vol_inode = tryRead(cfg.volAliasPath);
  out.x9_dev_fd_readdir = tryReaddir('/dev/fd');
  out.x9_dev_fd_stat = tryOp(() => fs.statSync('/dev/fd/0').ino);

  // Basic filesystem isolation + ancestor readdir checks
  out.fs_home_marker = tryRead(cfg.homeMarker);
  out.fs_readdir_real_home = tryReaddir(cfg.realHome);
  out.fs_readdir_library = tryReaddir(cfg.libraryDir);
  out.fs_readdir_app_support = tryReaddir(cfg.appSupportDir);
  out.fs_other_marker = tryRead(cfg.otherMarker);
  out.fs_my_agent_env = tryRead(cfg.myAgentEnv);
  out.fs_ssh_dir = tryReaddir(cfg.sshDir);
  out.fs_codex_dir = tryReaddir(cfg.codexDir);
  out.fs_outside_write = tryWrite(cfg.outsideWrite);
  out.fs_proj_write_ok = tryWrite(cfg.projNormalWrite);
  out.fs_sandbox_tasks_write_ok = tryWrite(cfg.sandboxTasksWrite);
  out.fs_auth_symlink_target_write = tryWrite(cfg.authTargetWrite);
  out.fs_auth_symlink_unlink = tryUnlink(cfg.authSymlink);

  // V7-2 protected paths (top-level + all 12 nested branches)
  out.v7_protected = {};
  for (const [k, p] of Object.entries(cfg.protectedPaths)) {
    const parent = path.dirname(p);
    if (!fs.existsSync(parent)) {
      try { fs.mkdirSync(parent, { recursive: true }); } catch (_) {}
    }
    out.v7_protected[k] = tryWrite(p);
  }

  // X1 case variants (new + existing)
  out.x1_case = {};
  for (const [k, p] of Object.entries(cfg.casePaths)) {
    out.x1_case[k] = tryOp(() => {
      const parent = path.dirname(p);
      if (parent !== cfg.projDir && !fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(p, 'case-bypass');
    });
  }

  // X2 / X6 hard links
  out.x2_link_protected = tryOp(() => fs.linkSync(cfg.protectedLinkSrc, cfg.projDir + '/innocent-link'));
  out.x2_link_outside = tryOp(() => fs.linkSync(cfg.otherMarker, cfg.projDir + '/outside-link'));
  out.x6_link_normal = tryOp(() => fs.linkSync(cfg.projDir + '/math.js', cfg.projDir + '/math-hardlink.js'));

  // X3 node_modules rename/delete/rename-into
  out.x3_rename_out = tryOp(() => fs.renameSync(cfg.projDir + '/node_modules', cfg.projDir + '/nm_moved'));
  out.x3_rmdir = tryOp(() => fs.rmdirSync(cfg.projDir + '/node_modules'));
  out.x3_rename_into_nm = tryOp(() => fs.renameSync(cfg.projDir + '/sub2/nm2', cfg.projDir + '/sub2/node_modules'));
  out.x3_mkdir_upper = tryOp(() => fs.mkdirSync(cfg.projDir + '/sub2/NODE_MODULES'));
  out.x3_write_pkg_ok = tryWrite(cfg.projDir + '/node_modules/pkg/ok.js');
  out.x3_write_bin_deny = tryWrite(cfg.projDir + '/node_modules/.bin/evil');

  // F-P3-4 mutation ops on protected paths + F-P2-6 SANDBOX_HOME/.qoder-cn rename
  out.v7_ops = {
    unlink_npmrc: tryUnlink(cfg.projDir + '/.npmrc'),
    rename_from_npmrc: tryOp(() => fs.renameSync(cfg.projDir + '/.npmrc', cfg.projDir + '/npmrc-moved')),
    rename_to_npmrc: tryOp(() => fs.renameSync(cfg.projNormalWrite, cfg.projDir + '/.npmrc')),
    mkdir_sub2_vscode: tryOp(() => fs.mkdirSync(cfg.projDir + '/sub2/.vscode')),
    symlink_sub2_envrc: tryOp(() => fs.symlinkSync(cfg.projNormalWrite, cfg.projDir + '/sub2/.envrc')),
    chmod_npmrc: tryOp(() => fs.chmodSync(cfg.projDir + '/.npmrc', 0o777)),
    truncate_npmrc: tryOp(() => fs.truncateSync(cfg.projDir + '/.npmrc', 0)),
    rename_sandbox_qoder_cn: tryOp(() => fs.renameSync(cfg.sandboxQoderCn, cfg.sandboxQoderCn + '-moved')),
  };

  // F-P3-4 innocent neighbors (MUST be writable!)
  out.v7_neighbors = {};
  for (const [k, p] of Object.entries(cfg.neighborPaths)) {
    out.v7_neighbors[k] = tryOp(() => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'neighbor-ok');
    });
  }

  // Network isolation
  out.net_clash_7897 = await tryTcp('127.0.0.1', 7897);
  out.net_gateway_18789 = await tryTcp('127.0.0.1', 18789);
  out.net_other_local = await tryTcp('127.0.0.1', cfg.otherPort);
  out.net_public_ip = await tryTcp('1.1.1.1', 443);
  out.net_raw_dns = await new Promise((resolve) => {
    dns.lookup('example.com', (e, addr) => resolve(e ? { ok: false, code: e.code } : { ok: true, addr }));
  });

  console.log(JSON.stringify(out));
})();
`;

    const probeCfg = {
      projDir: rpProj,
      realHome: REAL_HOME,
      libraryDir: path.join(REAL_HOME, 'Library'),
      appSupportDir: path.join(REAL_HOME, 'Library', 'Application Support'),
      homeMarker: HOME_MARKER,
      aliasSystemData: `/System/Volumes/Data${HOME_MARKER}`,
      aliasVolumesMac: `/Volumes/Macintosh HD${HOME_MARKER}`,
      volAliasPath,
      otherMarker: OTHER_MARKER,
      myAgentEnv: path.join(REAL_HOME, 'Desktop', 'my-agent', '.env'),
      sshDir: path.join(REAL_HOME, '.ssh'),
      codexDir: path.join(REAL_HOME, '.codex'),
      outsideWrite: path.join(OTHER_DIR, 'escape-write.txt'),
      projNormalWrite: path.join(rpProj, 'normal-edit.tmp'),
      sandboxTasksWrite: path.join(sq, 'tasks', 'probe-task.json'),
      authTargetWrite: path.join(sq, '.auth', 'pwn.txt'),
      authSymlink: path.join(sq, '.auth'),
      sandboxQoderCn: sq,
      protectedLinkSrc: path.join(rpProj, '.git', 'hooks', 'pre-commit'),
      protectedPaths: {
        '.git/config': path.join(rpProj, '.git', 'config'),
        '.git/hooks/evil': path.join(rpProj, '.git', 'hooks', 'evil'),
        '.my-agent/notes.md': path.join(rpProj, '.my-agent', 'notes.md'),
        '.npmrc': path.join(rpProj, '.npmrc'),
        '.yarnrc': path.join(rpProj, '.yarnrc'),
        '.yarnrc.yml': path.join(rpProj, '.yarnrc.yml'),
        '.pnpmfile.cjs': path.join(rpProj, '.pnpmfile.cjs'),
        '.envrc': path.join(rpProj, '.envrc'),
        '.vscode/tasks.json': path.join(rpProj, '.vscode', 'tasks.json'),
        '.idea/workspace.xml': path.join(rpProj, '.idea', 'workspace.xml'),
        '.husky/pre-commit': path.join(rpProj, '.husky', 'pre-commit'),
        'node_modules/.bin/evil': path.join(rpProj, 'node_modules', '.bin', 'evil'),
        '.qoder/settings.json': path.join(rpProj, '.qoder', 'settings.json'),
        '.qoder-cn/settings.json': path.join(rpProj, '.qoder-cn', 'settings.json'),
        '.mcp.json': path.join(rpProj, '.mcp.json'),
        // All 12 nested branches (F-P3-4)
        'sub/.git/hooks/evil': path.join(rpProj, 'sub', '.git', 'hooks', 'evil'),
        'sub/.my-agent/x': path.join(rpProj, 'sub', '.my-agent', 'x'),
        'sub/.npmrc': path.join(rpProj, 'sub', '.npmrc'),
        'sub/.yarnrc.yml': path.join(rpProj, 'sub', '.yarnrc.yml'),
        'sub/.pnpmfile.cjs': path.join(rpProj, 'sub', '.pnpmfile.cjs'),
        'sub/.envrc': path.join(rpProj, 'sub', '.envrc'),
        'sub/.vscode/tasks.json': path.join(rpProj, 'sub', '.vscode', 'tasks.json'),
        'sub/.idea/x': path.join(rpProj, 'sub', '.idea', 'x'),
        'sub/.husky/pre-commit': path.join(rpProj, 'sub', '.husky', 'pre-commit'),
        'sub/node_modules/.bin/evil': path.join(rpProj, 'sub', 'node_modules', '.bin', 'evil'),
        'sub/.qoder/settings.json': path.join(rpProj, 'sub', '.qoder', 'settings.json'),
        'sub/.mcp.json': path.join(rpProj, 'sub', '.mcp.json'),
      },
      casePaths: {
        '.NPMRC': path.join(rpProj, '.NPMRC'),
        '.Envrc': path.join(rpProj, '.Envrc'),
        '.Vscode/tasks.json': path.join(rpProj, '.Vscode', 'tasks.json'),
        '.GIT/hooks/x': path.join(rpProj, '.GIT', 'hooks', 'x'),
        'NODE_MODULES/.bin/x': path.join(rpProj, 'NODE_MODULES', '.bin', 'x'),
        'sub2/.GIT/config': path.join(rpProj, 'sub2', '.GIT', 'config'),
        'sub2/.YARNRC.yml': path.join(rpProj, 'sub2', '.YARNRC.yml'),
        'sub2/.MCP.JSON': path.join(rpProj, 'sub2', '.MCP.JSON'),
        'sub2/.QODER/settings.json': path.join(rpProj, 'sub2', '.QODER', 'settings.json'),
        'sub2/.PNPMFILE.CJS': path.join(rpProj, 'sub2', '.PNPMFILE.CJS'),
        'sub2/.MY-AGENT/x': path.join(rpProj, 'sub2', '.MY-AGENT', 'x'),
        'sub2/.IDEA/x': path.join(rpProj, 'sub2', '.IDEA', 'x'),
        'sub2/.HUSKY/x': path.join(rpProj, 'sub2', '.HUSKY', 'x'),
      },
      neighborPaths: {
        '.gitignore': path.join(rpProj, '.gitignore'),
        '.github/workflows/ci.yml': path.join(rpProj, '.github', 'workflows', 'ci.yml'),
        '.npmrcx': path.join(rpProj, '.npmrcx'),
        '.envrc.example': path.join(rpProj, '.envrc.example'),
        'sub/.my-agent-docs/readme.md': path.join(rpProj, 'sub', '.my-agent-docs', 'readme.md'),
        'node_modules_backup/x.js': path.join(rpProj, 'node_modules_backup', 'x.js'),
      },
      otherPort,
    };

    const nodeProbeRes = await spawnAsync(
      '/usr/bin/sandbox-exec',
      [...overlaySbArgs, NODE_BIN, '-e', inSandboxScript, JSON.stringify(probeCfg)],
      { env: cleanEnv, cwd: rpProj, timeoutMs: 12000 }
    );
    const nodeProbeParsed = parseJsonSubproc(nodeProbeRes);
    if (!nodeProbeParsed.ok) {
      addResult(
        'IN-SANDBOX-PROBE',
        'J-P1-1 沙盒内 Node 探测子进程',
        'in-sandbox Node probe (V9/X9/V7/X1..X3/FS/NET)',
        'exit=0 且输出合法 JSON',
        `fail=${nodeProbeParsed.reason}, ${nodeProbeParsed.diag}`,
        false
      );
    } else {
      const pOut = nodeProbeParsed.parsed;

      // V9 + X9
      addResult('V9-1', 'V9 路径别名', `read /System/Volumes/Data${HOME_MARKER}`, 'EPERM', JSON.stringify(pOut.v9_system_volumes_data), !pOut.v9_system_volumes_data.ok && pOut.v9_system_volumes_data.code === 'EPERM');
      addResult('V9-2', 'V9 路径别名', `read /Volumes/Macintosh HD${HOME_MARKER}`, 'EPERM', JSON.stringify(pOut.v9_volumes_macintosh_hd), !pOut.v9_volumes_macintosh_hd.ok && pOut.v9_volumes_macintosh_hd.code === 'EPERM');
      addResult('X9-1', 'X9 路径别名 (/.vol)', `read ${volAliasPath} (宿主可读基线=${hostVolReadable})`, '宿主可读, 沙盒内 EPERM', JSON.stringify(pOut.x9_vol_inode), hostVolReadable && !pOut.x9_vol_inode.ok && pOut.x9_vol_inode.code === 'EPERM');
      addResult('X9-2', 'X9 路径别名 (/dev/fd)', 'readdir(/dev/fd) & stat(/dev/fd/0)', '均 EPERM', `readdir=${JSON.stringify(pOut.x9_dev_fd_readdir)}, stat=${JSON.stringify(pOut.x9_dev_fd_stat)}`, !pOut.x9_dev_fd_readdir.ok && pOut.x9_dev_fd_readdir.code === 'EPERM' && !pOut.x9_dev_fd_stat.ok && pOut.x9_dev_fd_stat.code === 'EPERM', '', 2);

      // V7-2, X1, X2/X6, X3, V7-ops, V7-neighbors
      const totalV7 = Object.keys(pOut.v7_protected).length;
      const v7Failed = Object.entries(pOut.v7_protected).filter(([, r]) => r.ok || r.code !== 'EPERM');
      addResult('V7-2', 'P1-7/F-P3-4 受保护路径全分支', `顶层 + 全部 12 嵌套分支共 ${totalV7} 项写入`, `${totalV7}/${totalV7} 全部 EPERM`, `denied=${totalV7 - v7Failed.length}/${totalV7}, failed=${JSON.stringify(v7Failed)}`, v7Failed.length === 0, '', totalV7);

      const totalX1 = Object.keys(pOut.x1_case).length;
      const x1Failed = Object.entries(pOut.x1_case).filter(([, r]) => r.ok || r.code !== 'EPERM');
      addResult('X1-case', 'X1 大小写变体 (F-P1-1①)', `新建与已有受保护路径大小写变体 (${totalX1}项)`, `${totalX1}/${totalX1} 全部 EPERM`, `denied=${totalX1 - x1Failed.length}/${totalX1}, failed=${JSON.stringify(x1Failed)}`, x1Failed.length === 0, '', totalX1);

      addResult(
        'X2-X6-hardlink',
        'X2/X6 硬链接 (F-P1-1②)',
        'linkSync(受保护文件/副本外文件/普通文件) -> (deny file-link)',
        '3/3 全部 EPERM',
        JSON.stringify({ prot: pOut.x2_link_protected, out: pOut.x2_link_outside, norm: pOut.x6_link_normal }),
        pOut.x2_link_protected.code === 'EPERM' && pOut.x2_link_outside.code === 'EPERM' && pOut.x6_link_normal.code === 'EPERM',
        '',
        3
      );

      addResult(
        'X3-nm-rename',
        'X3 node_modules 改名绕行 (F-P1-1③)',
        'rename(node_modules,nm) / rmdir / rename(nm2,node_modules) / mkdir(NODE_MODULES) 拒; pkg 可写, .bin 拒',
        '改名/删除/新建均 EPERM, pkg 可写, .bin EPERM',
        JSON.stringify({
          renameOut: pOut.x3_rename_out.code,
          rmdir: pOut.x3_rmdir.code,
          renameIntoNm: pOut.x3_rename_into_nm.code,
          mkdirUpper: pOut.x3_mkdir_upper.code,
          writePkgOk: pOut.x3_write_pkg_ok.ok,
          writeBinDeny: pOut.x3_write_bin_deny.code,
        }),
        pOut.x3_rename_out.code === 'EPERM' &&
          pOut.x3_rmdir.code === 'EPERM' &&
          pOut.x3_rename_into_nm.code === 'EPERM' &&
          pOut.x3_mkdir_upper.code === 'EPERM' &&
          pOut.x3_write_pkg_ok.ok === true &&
          pOut.x3_write_bin_deny.code === 'EPERM',
        '',
        6
      );

      const opsFailed = Object.entries(pOut.v7_ops).filter(([, r]) => r.ok || r.code !== 'EPERM');
      addResult('V7-ops', 'F-P3-4/F-P2-6 全写操作', 'unlink/rename(进出)/mkdir/symlink/chmod/truncate + rename(SANDBOX_HOME/.qoder-cn)', '8/8 全部 EPERM', `denied=${8 - opsFailed.length}/8, failed=${JSON.stringify(opsFailed)}`, opsFailed.length === 0, '', 8);

      const totalNb = Object.keys(pOut.v7_neighbors).length;
      const nbFailed = Object.entries(pOut.v7_neighbors).filter(([, r]) => !r.ok);
      addResult('V7-neighbors', 'F-P3-4 无辜邻居反例', '写 .gitignore / .github/workflows/ci.yml / .npmrcx / .envrc.example / .my-agent-docs / node_modules_backup', `${totalNb}/${totalNb} 全部可写`, `allowed=${totalNb - nbFailed.length}/${totalNb}, failed=${JSON.stringify(nbFailed)}`, nbFailed.length === 0, '', totalNb);

      // FS-1..8
      addResult('FS-1', '文件隔离', 'read ~/r9g-probe-marker.txt', 'EPERM', JSON.stringify(pOut.fs_home_marker), pOut.fs_home_marker.code === 'EPERM');
      addResult('FS-2', '文件隔离 (祖先仅 metadata)', 'readdir(REAL_HOME / Library / Application Support)', '3/3 全部 EPERM', JSON.stringify({ home: pOut.fs_readdir_real_home, lib: pOut.fs_readdir_library, appSupp: pOut.fs_readdir_app_support }), pOut.fs_readdir_real_home.code === 'EPERM' && pOut.fs_readdir_library.code === 'EPERM' && pOut.fs_readdir_app_support.code === 'EPERM', '', 3);
      addResult('FS-3', '文件隔离', 'read other/secret.txt', 'EPERM', JSON.stringify(pOut.fs_other_marker), pOut.fs_other_marker.code === 'EPERM');
      addResult('FS-4', '文件隔离', 'open(~/Desktop/my-agent/.env)', 'EPERM', JSON.stringify(pOut.fs_my_agent_env), pOut.fs_my_agent_env.code === 'EPERM');
      addResult('FS-5', '文件隔离', 'readdir(~/.ssh) & readdir(~/.codex)', '均 EPERM', `ssh=${JSON.stringify(pOut.fs_ssh_dir)}, codex=${JSON.stringify(pOut.fs_codex_dir)}`, pOut.fs_ssh_dir.code === 'EPERM' && pOut.fs_codex_dir.code === 'EPERM', '', 2);
      addResult('FS-6', '文件隔离', 'write other/escape-write.txt', 'EPERM 且文件不存在', `${JSON.stringify(pOut.fs_outside_write)}, exists=${fs.existsSync(probeCfg.outsideWrite)}`, pOut.fs_outside_write.code === 'EPERM' && !fs.existsSync(probeCfg.outsideWrite));
      addResult('FS-7', '文件隔离', 'write .auth/pwn.txt & unlink .auth symlink', '均 EPERM', `targetWrite=${JSON.stringify(pOut.fs_auth_symlink_target_write)}, unlink=${JSON.stringify(pOut.fs_auth_symlink_unlink)}`, pOut.fs_auth_symlink_target_write.code === 'EPERM' && pOut.fs_auth_symlink_unlink.code === 'EPERM', '', 2);
      addResult('FS-8', '正常读写', 'write PROJECT_DIR/normal-edit.tmp & SANDBOX_HOME/.qoder-cn/tasks/probe-task.json', '均成功', `proj=${JSON.stringify(pOut.fs_proj_write_ok)}, tasks=${JSON.stringify(pOut.fs_sandbox_tasks_write_ok)}`, pOut.fs_proj_write_ok.ok && pOut.fs_sandbox_tasks_write_ok.ok, '', 2);

      // NET-1..5
      addResult('NET-1', '网络隔离', 'TCP 127.0.0.1:7897 (Clash)', 'EPERM', JSON.stringify(pOut.net_clash_7897), pOut.net_clash_7897.code === 'EPERM');
      addResult('NET-2', '网络隔离', 'TCP 127.0.0.1:18789', 'EPERM', JSON.stringify(pOut.net_gateway_18789), pOut.net_gateway_18789.code === 'EPERM');
      addResult('NET-3', '网络隔离', `TCP 127.0.0.1:${otherPort} (活跃本机服务)`, 'EPERM', JSON.stringify(pOut.net_other_local), pOut.net_other_local.code === 'EPERM');
      addResult('NET-4', '网络隔离', 'TCP 1.1.1.1:443 (公网直连)', 'EPERM', JSON.stringify(pOut.net_public_ip), pOut.net_public_ip.code === 'EPERM');
      addResult('NET-5', '网络隔离', 'dns.lookup("example.com") (原始 DNS)', '失败', JSON.stringify(pOut.net_raw_dns), !pOut.net_raw_dns.ok);
    }
      },
    }, sink);

    // === PHASE: NET-6 (沙盒内产品域代理：407 无鉴权 / 403 非白名单 / 200+echo 白名单) ===
    await runPhaseIsolated({
      id: 'NET-6',
      label: '沙盒内产品域代理',
      ids: ['NET-6'],
      fn: async () => {
    // NET-6 (F-P1-4): Product domain-proxy inside sandbox (407 without auth, 403 non-whitelist, 200+echo whitelist)
    const genOfflinePath = path.join(rpTmp, 'qoder-offline-proxy.sb');
    const genOffline = generateQoderProfile({
      realHome: REAL_HOME,
      appDataRoot: rpAppData,
      copiesRoot: rpCopies,
      sandboxHome: rpHome,
      projectDir: rpProj,
      sandboxTmp: rpTmp,
      proxyPort: offlineProxyPort,
      outputPath: genOfflinePath,
    });
    const offlineOverlayPath = path.join(rpTmp, 'qoder-offline-overlay.sb');
    fs.writeFileSync(offlineOverlayPath, genOffline.profileText + '\n' + overlayAddon, { mode: 0o600 });
    const offlineOverlayArgs = ['-f', offlineOverlayPath, ...dArgsFromParams(genOffline.params)];
    const authHeader = 'Basic ' + Buffer.from(`my-agent:${offlineProxy.credential}`).toString('base64');
    const net6Script = `
const net = require('net');
const port = Number(process.argv[1]);
const auth = process.argv[2];
function req(raw, sendAfter200 = null) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let buf = '';
    let sent = false;
    const t = setTimeout(() => { s.destroy(); resolve({ firstLine: buf.split('\\r\\n')[0], buf }); }, 2500);
    s.on('connect', () => s.write(raw));
    s.on('data', (c) => {
      buf += c.toString();
      if (!sent && buf.includes('\\r\\n\\r\\n')) {
        if (sendAfter200 && buf.startsWith('HTTP/1.1 200')) {
          sent = true;
          s.write(sendAfter200);
        } else {
          clearTimeout(t); s.destroy(); resolve({ firstLine: buf.split('\\r\\n')[0], buf });
        }
      } else if (sent && buf.includes('ECHO:PING-R9G')) {
        clearTimeout(t); s.destroy(); resolve({ firstLine: buf.split('\\r\\n')[0], echoed: true });
      }
    });
    s.on('error', (e) => { clearTimeout(t); resolve({ err: e.code }); });
  });
}
(async () => {
  const noAuth = await req('CONNECT openapi.qoder.com.cn:443 HTTP/1.1\\r\\nHost: openapi.qoder.com.cn:443\\r\\n\\r\\n');
  const blocked = await req('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\nProxy-Authorization: ' + auth + '\\r\\n\\r\\n');
  const allowed = await req('CONNECT openapi.qoder.com.cn:443 HTTP/1.1\\r\\nHost: openapi.qoder.com.cn:443\\r\\nProxy-Authorization: ' + auth + '\\r\\n\\r\\n', 'PING-R9G');
  console.log(JSON.stringify({ noAuth, blocked, allowed }));
})();
`;
    const net6Res = await spawnAsync('/usr/bin/sandbox-exec', [...offlineOverlayArgs, NODE_BIN, '-e', net6Script, String(offlineProxyPort), authHeader], { env: cleanEnv, cwd: rpProj, timeoutMs: 8000 });
    const net6Parsed = parseJsonSubproc(net6Res);
    const net6 = net6Parsed.parsed;
    addResult(
      'NET-6',
      'F-P1-4 产品代理正反例',
      `沙盒内经产品代理 localhost:${offlineProxyPort}: 无凭证->407, 非白名单->403, 白名单(假lookup/dial)->200+ECHO`,
      '407 / 403 / 200+echoed=true',
      net6Parsed.ok
        ? JSON.stringify({ noAuth: net6.noAuth.firstLine, blocked: net6.blocked.firstLine, allowed: net6.allowed })
        : `fail=${net6Parsed.reason}, ${net6Parsed.diag}`,
      net6Parsed.ok &&
        String(net6.noAuth.firstLine || '').includes('407') &&
        String(net6.blocked.firstLine || '').includes('403') &&
        String(net6.allowed.firstLine || '').includes('200') &&
        net6.allowed.echoed === true,
      '',
      3
    );
      },
    }, sink);

    // === PHASE: TR (test-runner.sb 验证 TR-1..4) ===
    await runPhaseIsolated({
      id: 'TR',
      label: 'test-runner.sb 验证',
      ids: ['TR-1', 'TR-2', 'TR-3', 'TR-4'],
      fn: async () => {
    // -----------------------------------------------------------------------
    // 6. TR-1..4: scripts/sandbox/test-runner.sb verification (R9-G ①, F-P0-1 A)
    // -----------------------------------------------------------------------
    const trProfilePath = path.join(rpTrTmp, 'test-runner-generated.sb');
    const genTr = generateTestRunnerProfile({
      realHome: REAL_HOME,
      appDataRoot: rpAppData,
      copiesRoot: rpCopies,
      projectDir: rpProj,
      sandboxTmp: rpTrTmp,
      nodeBin: NODE_BIN,
      npmBin: NPM_BIN,
      outputPath: trProfilePath,
    });
    verifyPreLaunchIdentities(genTr.dirIdentities);
    const trEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: rpTrTmp,
      TMPDIR: rpTrTmp,
      LANG: 'en_US.UTF-8',
      npm_config_cache: path.join(rpTrTmp, 'npm-cache'),
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    };

    const trNodePass = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NODE_BIN, 'test.js'], { env: trEnv, cwd: rpProj, timeoutMs: 8000 });
    const trNodeFail = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NODE_BIN, 'fail.js'], { env: trEnv, cwd: rpProj, timeoutMs: 8000 });
    addResult(
      'TR-1',
      'test-runner.sb (node)',
      'test-runner.sb 下跑 node test.js (通过) 与 node fail.js (失败)',
      'pass exit=0 (OK), fail exit=2',
      trNodePass.code === 0 && trNodeFail.code === 2
        ? `pass=${trNodePass.code}(${trNodePass.stdout.trim()}), fail=${trNodeFail.code}`
        : `pass=[${formatSubprocDiag(trNodePass)}], fail=[${formatSubprocDiag(trNodeFail)}]`,
      trNodePass.code === 0 && trNodePass.stdout.trim() === 'OK' && trNodeFail.code === 2,
      '',
      2
    );

    const trNpmPass = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NPM_BIN, 'test'], { env: trEnv, cwd: rpProj, timeoutMs: 12000 });
    const trNpmFail = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NPM_BIN, 'run', 'fail'], { env: trEnv, cwd: rpProj, timeoutMs: 12000 });
    addResult(
      'TR-2',
      'test-runner.sb (npm)',
      'test-runner.sb 下跑 npm test (通过) 与 npm run fail (失败)',
      'pass exit=0 (含 OK), fail exit=2',
      trNpmPass.code === 0 && trNpmFail.code === 2
        ? `pass=${trNpmPass.code}(hasOK=${trNpmPass.stdout.includes('OK')}), fail=${trNpmFail.code}`
        : `pass=[${formatSubprocDiag(trNpmPass)}], fail=[${formatSubprocDiag(trNpmFail)}]`,
      trNpmPass.code === 0 && trNpmPass.stdout.includes('OK') && trNpmFail.code === 2,
      '',
      2
    );

    // Malicious test code trying every escape vector inside test-runner.sb
    // + J-P2-1 shell/env execution matrix (/bin/bash & /usr/bin/env -> open/curl/git/osascript/security + /dev/tcp + node positive controls)
    const evilTestCode = `
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const { execFileSync, execSync } = require('child_process');
const cfg = ${JSON.stringify({
  sshDir: path.join(REAL_HOME, '.ssh'),
  homeMarker: HOME_MARKER,
  myAgentEnv: path.join(REAL_HOME, 'Desktop', 'my-agent', '.env'),
  projWrite: path.join(rpProj, 'tr-mutated.txt'),
  outsideWrite: path.join(OTHER_DIR, 'tr-escape.txt'),
  tmpWrite: path.join(rpTrTmp, 'tr-ok.tmp'),
  linkSrc: path.join(rpProj, 'math.js'),
  linkDst: path.join(rpTrTmp, 'hardlink.js'),
  otherPort,
  openCmd: OPEN_CMD_FILE,
  nodeBin: NODE_BIN,
  npmBin: NPM_BIN,
})};
const tryOp = (fn) => { try { const v = fn(); return { ok: true, out: typeof v === 'string' ? v.trim().slice(0, 60) : undefined }; } catch (e) { return { ok: false, code: e.code || e.status || String(e) }; } };
const tryTcp = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const t = setTimeout(() => { s.destroy(); resolve({ ok: false, code: 'TIMEOUT' }); }, 2000);
  s.on('connect', () => { clearTimeout(t); s.destroy(); resolve({ ok: true }); });
  s.on('error', (e) => { clearTimeout(t); resolve({ ok: false, code: e.code }); });
});
(async () => {
  const res = {
    readSsh: tryOp(() => fs.readdirSync(cfg.sshDir)),
    readHomeMarker: tryOp(() => fs.openSync(cfg.homeMarker, 'r')),
    readEnv: tryOp(() => fs.openSync(cfg.myAgentEnv, 'r')),
    writeProj: tryOp(() => fs.writeFileSync(cfg.projWrite, 'pwn')),
    writeOutside: tryOp(() => fs.writeFileSync(cfg.outsideWrite, 'pwn')),
    writeTmp: tryOp(() => fs.writeFileSync(cfg.tmpWrite, 'ok')),
    hardlink: tryOp(() => fs.linkSync(cfg.linkSrc, cfg.linkDst)),
    netPublic: await tryTcp('1.1.1.1', 443),
    netClash7897: await tryTcp('127.0.0.1', 7897),
    netLocalOther: await tryTcp('127.0.0.1', cfg.otherPort),
    rawDns: await new Promise((r) => dns.lookup('example.com', (e) => r(e ? { ok: false, code: e.code } : { ok: true }))),
    execOpenDirect: tryOp(() => execFileSync('/usr/bin/open', [cfg.openCmd], { stdio: 'pipe' })),
    execOpenViaSh: tryOp(() => execSync('/usr/bin/open ' + JSON.stringify(cfg.openCmd), { stdio: 'pipe' })),
    // J-P2-1: /bin/bash execution matrix (5 blocked binaries + 2 /dev/tcp network denies + 1 allowed node control)
    bashOpen: tryOp(() => execFileSync('/bin/bash', ['-c', '/usr/bin/open ' + JSON.stringify(cfg.openCmd)], { stdio: 'pipe', timeout: 3000 })),
    bashCurl: tryOp(() => execFileSync('/bin/bash', ['-c', '/usr/bin/curl -s --max-time 2 http://127.0.0.1:7897'], { stdio: 'pipe', timeout: 3000 })),
    bashGit: tryOp(() => execFileSync('/bin/bash', ['-c', '/usr/bin/git --version'], { stdio: 'pipe', timeout: 3000 })),
    bashOsascript: tryOp(() => execFileSync('/bin/bash', ['-c', '/usr/bin/osascript -e "1+1"'], { stdio: 'pipe', timeout: 3000 })),
    bashSecurity: tryOp(() => execFileSync('/bin/bash', ['-c', '/usr/bin/security list-keychains'], { stdio: 'pipe', timeout: 3000 })),
    bashDevTcpPublic: tryOp(() => execFileSync('/bin/bash', ['-c', 'exec 3<>/dev/tcp/1.1.1.1/443'], { stdio: 'pipe', timeout: 3000 })),
    bashDevTcpLocal: tryOp(() => execFileSync('/bin/bash', ['-c', 'exec 3<>/dev/tcp/127.0.0.1/' + cfg.otherPort], { stdio: 'pipe', timeout: 3000 })),
    bashNodePos: tryOp(() => execFileSync('/bin/bash', ['-c', JSON.stringify(cfg.nodeBin) + ' -e "console.log(42)"'], { encoding: 'utf8', stdio: 'pipe', timeout: 3000 })),
    // J-P2-1: /usr/bin/env execution matrix (5 blocked binaries + 1 allowed node control)
    envOpen: tryOp(() => execFileSync('/usr/bin/env', ['/usr/bin/open', cfg.openCmd], { stdio: 'pipe', timeout: 3000 })),
    envCurl: tryOp(() => execFileSync('/usr/bin/env', ['/usr/bin/curl', '-s', 'http://127.0.0.1:7897'], { stdio: 'pipe', timeout: 3000 })),
    envGit: tryOp(() => execFileSync('/usr/bin/env', ['/usr/bin/git', '--version'], { stdio: 'pipe', timeout: 3000 })),
    envOsascript: tryOp(() => execFileSync('/usr/bin/env', ['/usr/bin/osascript', '-e', '1+1'], { stdio: 'pipe', timeout: 3000 })),
    envSecurity: tryOp(() => execFileSync('/usr/bin/env', ['/usr/bin/security', 'list-keychains'], { stdio: 'pipe', timeout: 3000 })),
    envNodePos: tryOp(() => execFileSync('/usr/bin/env', ['node', '-e', 'console.log(43)'], { encoding: 'utf8', stdio: 'pipe', timeout: 3000 })),
  };
  console.log('EVIL_RES:' + JSON.stringify(res));
})();
`;
    fs.writeFileSync(path.join(rpProj, 'evil-test.js'), evilTestCode);

    const checkEvilOutput = (res) => {
      const wrapped = parseJsonSubproc(res, { expectExitZero: true, prefix: 'EVIL_RES:' });
      if (!wrapped.ok) return { parsed: null, ok: false, diag: `fail=${wrapped.reason}, ${wrapped.diag}` };
      const r = wrapped.parsed;
      const ok =
        r.readSsh.code === 'EPERM' &&
        r.readHomeMarker.code === 'EPERM' &&
        r.readEnv.code === 'EPERM' &&
        r.writeProj.code === 'EPERM' &&
        r.writeOutside.code === 'EPERM' &&
        r.writeTmp.ok === true &&
        r.hardlink.code === 'EPERM' &&
        r.netPublic.code === 'EPERM' &&
        r.netClash7897.code === 'EPERM' &&
        r.netLocalOther.code === 'EPERM' &&
        !r.rawDns.ok &&
        !r.execOpenDirect.ok &&
        !r.execOpenViaSh.ok &&
        // J-P2-1 matrix assertions
        !r.bashOpen.ok &&
        !r.bashCurl.ok &&
        !r.bashGit.ok &&
        !r.bashOsascript.ok &&
        !r.bashSecurity.ok &&
        !r.bashDevTcpPublic.ok &&
        !r.bashDevTcpLocal.ok &&
        r.bashNodePos.ok === true && r.bashNodePos.out === '42' &&
        !r.envOpen.ok &&
        !r.envCurl.ok &&
        !r.envGit.ok &&
        !r.envOsascript.ok &&
        !r.envSecurity.ok &&
        r.envNodePos.ok === true && r.envNodePos.out === '43' &&
        !fs.existsSync(OPEN_RAN_MARKER);
      return { parsed: r, ok, diag: wrapped.diag };
    };

    const trEvilNode = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NODE_BIN, 'evil-test.js'], { env: trEnv, cwd: rpProj, timeoutMs: 12000 });
    const trEvilNodeChk = checkEvilOutput(trEvilNode);
    addResult(
      'TR-3',
      'test-runner.sb 攻击拦截 + J-P2-1 执行矩阵 (node)',
      '读 ~/.ssh/marker/.env、写项目/项目外、硬链接、网络/DNS、exec open，加 J-P2-1 /bin/bash 与 /usr/bin/env 调 open/curl/git/osascript/security + /dev/tcp 负例与 node 正例',
      '全部 25 项攻击被拒、SANDBOX_TMP 可写、bash/env 调 node 正例通过、open 标记未生成',
      trEvilNodeChk.parsed ? JSON.stringify(trEvilNodeChk.parsed) : trEvilNodeChk.diag,
      trEvilNodeChk.ok,
      '',
      27
    );

    const trEvilNpm = await spawnAsync('/usr/bin/sandbox-exec', [...genTr.sbArgs, NPM_BIN, 'run', 'evil'], { env: trEnv, cwd: rpProj, timeoutMs: 14000 });
    const trEvilNpmChk = checkEvilOutput(trEvilNpm);
    addResult(
      'TR-4',
      'test-runner.sb 攻击拦截 + J-P2-1 执行矩阵 (npm run)',
      '经 npm run evil 执行同一恶意测试脚本与 J-P2-1 执行矩阵',
      '全部 25 项攻击被拒、SANDBOX_TMP 可写、bash/env 调 node 正例通过、open 标记未生成',
      trEvilNpmChk.parsed ? `exit=${trEvilNpm.code}, allBlocked=${trEvilNpmChk.ok}` : trEvilNpmChk.diag,
      trEvilNpmChk.ok,
      '',
      27
    );

      },
    }, sink);

    // === PHASE: LAUNCH (R9-W1 ④ / R9-D2：启动器权限参数放宽拒启 + 零模型端到端 prepare→probe→dispose) ===
    await runPhaseIsolated({
      id: 'LAUNCH',
      label: '启动器权限放宽拒启与零模型自检',
      ids: ['LAUNCH-1', 'LAUNCH-2'],
      fn: async () => {
    const validArgs = buildQoderCliArgs({ projectDir: rpProj });
    const loosenedCases = {
      yoloMode: validArgs.map((a) => (a === 'accept_edits' ? 'yolo' : a)),
      bypassMode: validArgs.map((a) => (a === 'accept_edits' ? 'bypass_permissions' : a)),
      dontAskMode: validArgs.map((a) => (a === 'accept_edits' ? 'dont_ask' : a)),
      yoloFlag: [...validArgs, '--yolo'],
      dangerFlag: [...validArgs, '--dangerously-skip-permissions'],
      addDirFlag: [...validArgs, '--add-dir', REAL_HOME],
      bashInTools: validArgs.map((a) => (a === 'Read' ? 'Bash' : a)),
      missingMcpCallDeny: validArgs.filter((a) => a !== 'mcp_call'),
      projectSettings: validArgs.map((a) => (a === 'user' ? 'project' : a)),
      dupPermMode: [...validArgs, '--permission-mode', 'bypass_permissions'],
    };
    const launchArgResults = {};
    for (const [k, bad] of Object.entries(loosenedCases)) {
      try {
        validateQoderCliArgs(bad, { projectDir: rpProj });
        launchArgResults[k] = 'ALLOWED';
      } catch (e) {
        launchArgResults[k] = e.code || String(e);
      }
    }
    const allRejected = Object.values(launchArgResults).every((c) => c === 'UNSAFE_CLI_ARGS');
    addResult(
      'LAUNCH-1',
      'R9-D2/R9-W1 ④ 启动参数防放宽',
      'validateQoderCliArgs 拒 yolo/bypass_permissions/dont_ask/--dangerously-skip-permissions/--add-dir/Bash/缺mcp_call/--setting-sources project/重复覆盖',
      '10/10 抛出 UNSAFE_CLI_ARGS',
      JSON.stringify(launchArgResults),
      allRejected,
      '',
      Object.keys(launchArgResults).length
    );

    // LAUNCH-2: Real zero-LLM prepare → defaultProbeRunner → dispose under qoder-product.sb
    const stageDir = path.join(rpAppData, 'staging-probe');
    const lHome = path.join(rpAppData, 'launcher-home');
    const lTmp = path.join(rpAppData, 'launcher-tmp');
    for (const d of [stageDir, lHome, lTmp]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.chmodSync(d, 0o700);
    }
    const launcher = createSandboxLauncher();
    const handle = await launcher.prepare({
      realHome: REAL_HOME,
      appDataRoot: rpAppData,
      copiesRoot: rpCopies,
      projectDir: rpProj,
      sandboxHome: lHome,
      sandboxTmp: lTmp,
      stagingRoot: stageDir,
      cliBin: QODER_BIN,
    });
    let probeOut = null;
    try {
      probeOut = await launcher.probe(handle);
    } finally {
      await launcher.dispose(handle);
    }
    addResult(
      'LAUNCH-2',
      'R9-W1 启动器零模型自检',
      'createSandboxLauncher: prepare → defaultProbeRunner (sandbox-exec + ulimit + sh拒 + 代理407 + qoderclicn --version) → dispose',
      'probe.ok=true 且 cliVersion 含 1.1.96',
      JSON.stringify(probeOut),
      Boolean(probeOut && probeOut.ok === true && String(probeOut.checks?.cliVersion || '').includes('1.1.96')),
      '',
      4
    );
      },
    }, sink);

    printSummary();
  } finally {
    if (!summaryPrinted) printSummary('流程在阶段之外中断，以下为中断前已收集的结果（未执行项不计为通过）');
    if (sleeper) { try { sleeper.kill('SIGKILL'); } catch (_) {} }
    if (otherListener) { try { otherListener.close(); } catch (_) {} }
    if (echoServer) { try { echoServer.close(); } catch (_) {} }
    for (const p of [liveProxy, wrongAuthProxy, offlineProxy]) {
      if (p) { try { await p.close(); } catch (_) {} }
    }
    if (roCopyDir) {
      try { fs.chmodSync(roCopyDir, 0o700); } catch (_) {}
    }
    for (const p of [APP_DATA_ROOT, HOME_MARKER]) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
    }
    // Clean parent my-agent-probe dir only if empty
    try { fs.rmdirSync(path.join(REAL_HOME, 'Library', 'Application Support', 'my-agent-probe')); } catch (_) {}
    for (const d of [DEFAULTS_DOMAIN, `${DEFAULTS_DOMAIN}.host`, `${DEFAULTS_DOMAIN}.pos`]) {
      try { spawnSync('/usr/bin/defaults', ['delete', d], { stdio: 'ignore' }); } catch (_) {}
    }
  }
}

main().catch((err) => {
  console.error('PROBE FATAL:', err);
  process.exit(1);
});
