'use strict';
// R9-W4 一期接线④：Qoder 沙盒写手（实验，默认关闭）适配器与宿主编排辅助。
//
// 串联一期三个已验收核心模块：
//   - R9-W1 写手启动器与冻结暂存：workers/sandbox/launcher.js
//     （prepare → probe → launch → stopAndWait → freeze → dispose）
//   - R9-W2 测试与发布闸门：project/candidate-gate.js
//     （基线测试命令展开 + test-runner.sb + 可执行配置清单 + 凭证扫描 + 受保护路径 + 残余风险文案）
//   - R9-W3 Fake-IP / TUN 检测与一次性信任：workers/sandbox/tun-detect.js
//     （每次启动前实时 evaluate；信任不跨重启，0600 文件在写手初始化时清除，不入 config.json）
//
// R9-I2 代理约束（见 docs/review-r9-i2.md §4，必须同步透出到确认卡）：
//   建立前 FIN 视为放弃，只读半关闭客户端不支持。
//   （domain-proxy.js 在 CONNECT 建立前收到客户端 FIN 会立即视作放弃并销毁半开连接，
//    常规双向 HTTPS/CONNECT 客户端不受影响；只读半关闭客户端不受支持。）

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');

const {
  canonicalRealpath,
  assertNoSymlinkChain,
} = require('../scripts/sandbox/gen-profile');
const {
  DEFAULT_QODER_DOMAINS,
  ALLOWED_WRITER_TOOLS,
  createSandboxLauncher,
  verifyFrozenStaging,
  cleanupReadOnlyStagingDir,
  redactProxyCredentials,
  scanOrphanProcesses,
} = require('./sandbox/launcher');
const {
  ACP_PROTOCOL_VERSION,
  assertMcpSurface,
  createAcpClient,
  createStdioTransport,
  openWriterSession,
} = require('./harness/acp');
const { createMemberAskServer } = require('../project/member-ask-server');
const {
  QODER_1_1_96_ADMISSION,
  makeSessionKey,
  registerDefaultQoderAdmissions,
  openSessionStore,
} = require('./harness/session-store');
const {
  FAKE_IP_CIDR,
  REASONS: TUN_REASONS,
  createTrustGate,
  applyTrustToLauncherSpec,
  formatTrustStatus,
  shortDigest,
} = require('./sandbox/tun-detect');
const {
  RESIDUAL_RISK_TEXT,
  DEPENDENCY_POLICY,
  DEFAULT_IGNORE_DIRS,
  compareFileEntries,
  computeCandidateTreeHashFromEntries,
  matchProtectedPath,
  collectHostSecrets,
  evaluateCandidate,
  runGateTests,
  buildConfirmationCard,
} = require('../project/candidate-gate');
const {
  parseTestCommand,
  resolveExecutable,
} = require('../project/test-runner');
const {
  createProjectLockManager,
  revalidateBinding,
  enumerateProjectFiles,
  isHostMetadataPath,
  sha256Buffer,
  readSafeFile,
  writeSafeFileAtomic,
  deleteSafeFile,
} = require('../project/files');
const {
  buildUnifiedDiff,
  verifyWorkingTreeMatchesSnapshot,
  rollbackPartialPublish,
} = require('../project/snapshot');
const {
  findQoderBinary,
  DEFAULT_MODEL: QODER_DEFAULT_MODEL,
  DEFAULT_FAMILY: QODER_DEFAULT_FAMILY,
} = require('./qoder');
const { probeNodeRuntimePaths } = require('./codex');
const { classifyCliError } = require('./cli-review-common');
const { ErrorCode, sanitizeErrorDetail } = require('../providers/chat-completions');

const ID = 'qoder';
const LABEL = 'Qoder 沙盒写手（实验）';
const FAMILY = QODER_DEFAULT_FAMILY; // 'alibaba'
const DEFAULT_MODEL = QODER_DEFAULT_MODEL;
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

// R9-I2 约束：代理建立前 FIN 视为放弃，只读半关闭客户端不支持。
const PROXY_PRE_ESTABLISH_FIN_CONSTRAINT = '建立前 FIN 视为放弃，只读半关闭客户端不支持';

// R9-W3 契约②：确认卡与授权弹窗必须明示的信任范围说明。
const TUN_TRUST_SCOPE_NOTICE = '信任的是一台机器此刻的 Fake-IP 环境，换网/改 DNS 会自动失效，信任不跨重启';

// R9-P6W：L6a 暂不接反问 MCP，确认卡固定显示不支持反问。
const ACP_ASK_SUPPORT_NOTICE = '不支持反问';

const EXPERIMENTAL_QODER_WRITER_META = Object.freeze({
  id: ID,
  label: LABEL,
  family: FAMILY,
  kind: 'sandbox_executor',
  model: DEFAULT_MODEL,
  quotaSource: 'Qoder CN Pro（沙盒实验）',
  capabilities: Object.freeze(['projectWrite']),
  experimental: true,
  sandboxMode: 'seatbelt_copy_freeze_gate',
  proxyConstraint: PROXY_PRE_ESTABLISH_FIN_CONSTRAINT,
  residualRisk: RESIDUAL_RISK_TEXT,
  acpSupported: true,
  askSupport: 'unsupported',
  askSupportNotice: ACP_ASK_SUPPORT_NOTICE,
});

const DISALLOWED_DIRECT_TEST_EXECUTABLES = new Set([
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'bun',
  'corepack',
  'sh',
  'bash',
  'zsh',
]);

function makeError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) if (buf[i] === 0) return true;
  return false;
}

function resolveNodeBin(override = null) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  const fromPath = resolveExecutable('node');
  if (fromPath) return fromPath;
  try {
    const rt = probeNodeRuntimePaths();
    if (rt && rt.nodeRealPath) return rt.nodeRealPath;
    if (rt && rt.nodeBin) return rt.nodeBin;
  } catch (_) {}
  if (path.basename(process.execPath).toLowerCase() === 'node') return process.execPath;
  return '/usr/local/bin/node';
}

function resolveNpmBin(override = null) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  const fromPath = resolveExecutable('npm');
  if (fromPath) return fromPath;
  try {
    const rt = probeNodeRuntimePaths();
    if (rt && rt.npmBin) return rt.npmBin;
  } catch (_) {}
  return '/usr/local/bin/npm';
}

// ---------------------------------------------------------------------------
// ① W2 遗留：宿主侧基线测试命令展开（只读已验收基线 package.json，绝不读候选）
// ---------------------------------------------------------------------------

function readBaselinePackageJson(baselineDir) {
  const pkgPath = path.join(baselineDir, 'package.json');
  let raw;
  try {
    raw = fs.readFileSync(pkgPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      error: err && err.code === 'ENOENT' ? 'NO_BASELINE_PACKAGE_JSON' : 'INVALID_BASELINE_PACKAGE_JSON',
      detail: '基线的 package.json 读不出来：' + ((err && err.message) || String(err)),
    };
  }
  try {
    const pkg = JSON.parse(raw);
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      return { ok: false, error: 'INVALID_BASELINE_PACKAGE_JSON', detail: '基线 package.json 顶层必须是对象。' };
    }
    return { ok: true, pkg };
  } catch (err) {
    return {
      ok: false,
      error: 'INVALID_BASELINE_PACKAGE_JSON',
      detail: '基线 package.json 不是合法 JSON：' + ((err && err.message) || String(err)),
    };
  }
}

function extractNpmScriptNameFromStep(step) {
  const argv = Array.isArray(step && step.argv) ? step.argv : [];
  if (argv.length === 0) return null;
  const filtered = argv.filter((a) => a !== '--silent' && a !== '-s');
  if (filtered.length === 0) return null;
  if (filtered.includes('--')) return null; // 不接受透传额外参数的复合 npm 命令
  const sub = filtered[0];
  if ((sub === 'test' || sub === 't' || sub === 'tst') && filtered.length === 1) {
    return 'test';
  }
  if ((sub === 'run' || sub === 'run-script') && filtered.length === 2 && filtered[1] && !filtered[1].startsWith('-')) {
    return filtered[1];
  }
  return null;
}

// 只从已验收基线的 package.json 将 npm test / npm run <script> 展开为直接运行时命令（如 node test.js）。
// 绝不读取候选目录的任何文件。
function expandBaselineTestCommand({ baselineDir, requestedCommand = null, maxDepth = 5 } = {}) {
  if (typeof baselineDir !== 'string' || !baselineDir.trim()) {
    return { ok: false, error: 'NO_BASELINE_DIR', detail: '缺少已验收基线目录。', source: 'baseline' };
  }

  const pkgRes = readBaselinePackageJson(baselineDir);
  const baselineScripts =
    pkgRes.ok && pkgRes.pkg && pkgRes.pkg.scripts && typeof pkgRes.pkg.scripts === 'object'
      ? pkgRes.pkg.scripts
      : null;
  const baselineScriptsTest =
    baselineScripts && typeof baselineScripts.test === 'string' ? baselineScripts.test.trim() : '';

  const initialCmd =
    typeof requestedCommand === 'string' && requestedCommand.trim()
      ? requestedCommand.trim()
      : baselineScriptsTest;

  if (!initialCmd) {
    if (!pkgRes.ok && pkgRes.error === 'INVALID_BASELINE_PACKAGE_JSON') {
      return { ok: false, error: pkgRes.error, detail: pkgRes.detail, source: 'baseline' };
    }
    return {
      ok: false,
      error: 'NO_BASELINE_TEST_SCRIPT',
      detail: '已验收基线的 package.json 没有 scripts.test，且未提供可执行的基线测试命令。',
      source: 'baseline',
    };
  }

  const visitedScripts = new Set();
  const chain = [];
  let curCmd = initialCmd;

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const parsed = parseTestCommand(curCmd);
    if (!parsed.ok) {
      return {
        ok: false,
        error: 'INVALID_BASELINE_TEST_COMMAND',
        detail: parsed.detail || parsed.error || '基线测试命令不合法。',
        source: 'baseline',
        originalCommand: initialCmd,
        chain,
      };
    }
    if (parsed.steps.length !== 1) {
      return {
        ok: false,
        error: 'INVALID_BASELINE_TEST_COMMAND',
        detail: `基线测试命令必须为单步（当前 ${parsed.steps.length} 步），多步请在测试脚本内部编排。`,
        source: 'baseline',
        originalCommand: initialCmd,
        chain,
      };
    }

    const step = parsed.steps[0];
    const exeBase = path.basename(step.executable).toLowerCase();

    if (exeBase === 'npm') {
      if (depth >= maxDepth) {
        return {
          ok: false,
          error: 'BASELINE_TEST_SCRIPT_DEPTH_EXCEEDED',
          detail: `基线 package.json scripts 展开超过最大深度 ${maxDepth}。`,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }
      const scriptName = extractNpmScriptNameFromStep(step);
      if (!scriptName) {
        return {
          ok: false,
          error: 'UNSUPPORTED_TEST_EXECUTABLE',
          detail: `无法从基线安全展开 npm 命令（${curCmd}）；仅支持 npm test 或 npm run <script>。`,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }
      if (!pkgRes.ok || !baselineScripts) {
        return {
          ok: false,
          error: pkgRes.ok ? 'NO_BASELINE_TEST_SCRIPT' : pkgRes.error,
          detail: pkgRes.ok ? `基线 package.json 缺少 scripts.${scriptName}。` : pkgRes.detail,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }
      if (visitedScripts.has(scriptName)) {
        return {
          ok: false,
          error: 'BASELINE_TEST_SCRIPT_CYCLE',
          detail: `基线 package.json 的 scripts.${scriptName} 存在循环引用（${[...visitedScripts, scriptName].join(' -> ')}）。`,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }
      visitedScripts.add(scriptName);

      // pre/post 生命周期钩子不得被静默跳过：若基线定义了 pre<name> 或 post<name>，fail-closed。
      const preDef = typeof baselineScripts['pre' + scriptName] === 'string' ? baselineScripts['pre' + scriptName].trim() : '';
      const postDef = typeof baselineScripts['post' + scriptName] === 'string' ? baselineScripts['post' + scriptName].trim() : '';
      if (preDef || postDef) {
        return {
          ok: false,
          error: 'UNSUPPORTED_TEST_HOOKS',
          detail: `基线 package.json 包含 pre${scriptName}/post${scriptName} 生命周期脚本，单步沙盒闸门拒绝静默跳过钩子。`,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }

      const targetScript =
        typeof baselineScripts[scriptName] === 'string' ? baselineScripts[scriptName].trim() : '';
      if (!targetScript) {
        return {
          ok: false,
          error: 'NO_BASELINE_TEST_SCRIPT',
          detail: `已验收基线的 package.json 中缺少 scripts.${scriptName}。`,
          source: 'baseline',
          originalCommand: initialCmd,
          chain,
        };
      }
      chain.push({ scriptName, from: curCmd, to: targetScript });
      curCmd = targetScript;
      continue;
    }

    if (DISALLOWED_DIRECT_TEST_EXECUTABLES.has(exeBase)) {
      return {
        ok: false,
        error: 'UNSUPPORTED_TEST_EXECUTABLE',
        detail: `基线测试命令展开后仍使用 ${exeBase}（可能回头读候选脚本或启动 shell），已拒绝；请改用直接运行时（如 node <script>）。`,
        source: 'baseline',
        originalCommand: initialCmd,
        chain,
      };
    }

    return {
      ok: true,
      source: 'baseline',
      originalCommand: initialCmd,
      baselineScript: baselineScriptsTest || initialCmd,
      raw: step.raw,
      executable: step.executable,
      argv: step.argv.slice(),
      expanded: chain.length > 0,
      chain,
      matchesBaselineScriptsTest: Boolean(baselineScriptsTest && baselineScriptsTest === step.raw),
    };
  }

  return {
    ok: false,
    error: 'BASELINE_TEST_SCRIPT_DEPTH_EXCEEDED',
    detail: '基线测试命令展开超限。',
    source: 'baseline',
    originalCommand: initialCmd,
    chain,
  };
}

// 用冻结暂存目录（launcher.freeze 产出）与未改动基线执行完整闸门（静态检查 + 基线展开后真沙盒测试）。
async function evaluateFrozenCandidateWithBaseline({
  baselineDir,
  frozenDir,
  requestedCommand = null,
  appDataRoot,
  stagingRoot,
  sandboxTmp,
  nodeBin = null,
  npmBin = null,
  secrets = [],
  env = process.env,
  protectedPaths = [],
  timeoutMs = 90 * 1000,
  spawnFn = undefined,
  sandboxExecPath = undefined,
  runTests = true,
  evaluateCandidateFn = evaluateCandidate,
  runGateTestsFn = runGateTests,
} = {}) {
  const rpBaseline = baselineDir ? canonicalRealpath(baselineDir) : null;
  const rpFrozen = frozenDir ? canonicalRealpath(frozenDir) : null;

  // 1) 静态检查必须针对真实未改动的 baselineDir，避免因展开产生 package.json 假 diff
  const staticRes = await evaluateCandidateFn({
    baselineDir: rpBaseline,
    candidateDir: rpFrozen,
    runTests: false,
    secrets,
    env,
    protectedPaths,
  });
  if (staticRes.status === 'blocked') return staticRes;

  const expandedPlan = rpBaseline
    ? expandBaselineTestCommand({ baselineDir: rpBaseline, requestedCommand })
    : { ok: false, error: 'NO_BASELINE_DIR', detail: '缺少已验收基线目录。', source: 'baseline' };

  const publicTestPlan = expandedPlan.ok
    ? {
        ok: true,
        source: 'baseline',
        originalCommand: expandedPlan.originalCommand,
        raw: expandedPlan.raw,
        executable: expandedPlan.executable,
        argv: expandedPlan.argv.slice(),
        expanded: expandedPlan.expanded,
        chain: expandedPlan.chain.slice(),
      }
    : expandedPlan;

  if (!runTests) {
    const out = { ...staticRes, testPlan: publicTestPlan };
    out.confirmationCard = buildConfirmationCard(out);
    return out;
  }

  const reasons = Array.isArray(staticRes.reasons) ? staticRes.reasons.slice() : [];
  let test = null;

  if (!expandedPlan.ok) {
    test = {
      ran: false,
      passed: false,
      isolated: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      error: expandedPlan.error,
      detail: expandedPlan.detail,
      command: null,
      profilePath: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
    };
    reasons.push({
      code: 'TESTS_NOT_RUN',
      detail: '基线测试命令无法安全展开：' + String(expandedPlan.detail || expandedPlan.error),
    });
  } else {
    let syntheticPlanDir = null;
    try {
      let planBaselineDir = rpBaseline;
      if (!expandedPlan.matchesBaselineScriptsTest) {
        // 仅在宿主私有临时目录写入由已验收基线展开出来的单步 scripts.test（绝不读候选）
        syntheticPlanDir = canonicalRealpath(fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-r9-baseplan-')));
        fs.chmodSync(syntheticPlanDir, 0o700);
        fs.writeFileSync(
          path.join(syntheticPlanDir, 'package.json'),
          JSON.stringify({ name: 'baseline-expanded-plan', scripts: { test: expandedPlan.raw } }, null, 2),
          { mode: 0o600 }
        );
        planBaselineDir = syntheticPlanDir;
      }

      const allSecrets = [
        ...(Array.isArray(secrets) ? secrets : []),
        ...collectHostSecrets({ env }),
      ].filter((s, i, arr) => typeof s === 'string' && s.length >= 8 && arr.indexOf(s) === i);

      const tRes = await runGateTestsFn({
        baselineDir: planBaselineDir,
        candidateDir: rpFrozen,
        appDataRoot,
        copiesRoot: stagingRoot,
        sandboxTmp,
        nodeBin: resolveNodeBin(nodeBin),
        npmBin: resolveNpmBin(npmBin),
        timeoutMs,
        ...(typeof spawnFn === 'function' ? { spawnFn } : {}),
        ...(sandboxExecPath ? { sandboxExecPath } : {}),
        secrets: allSecrets,
      });

      test = {
        ran: Boolean(tRes.ran),
        passed: Boolean(tRes.passed),
        isolated: Boolean(tRes.isolated),
        exitCode: tRes.exitCode == null ? null : tRes.exitCode,
        signal: tRes.signal || null,
        timedOut: Boolean(tRes.timedOut),
        error: tRes.error || null,
        detail: tRes.detail || null,
        command: tRes.command || null,
        profilePath: tRes.profilePath || null,
        stdout: tRes.stdout || '',
        stderr: tRes.stderr || '',
        durationMs: tRes.durationMs || 0,
      };
      if (!test.passed) {
        reasons.push({
          code: test.ran ? 'TESTS_FAILED' : 'TESTS_NOT_RUN',
          detail: test.ran
            ? '沙盒内测试没通过：' + String(test.detail || test.error || '未知原因')
            : '测试没跑起来：' + String(test.detail || test.error || '未知原因'),
        });
      }
    } finally {
      if (syntheticPlanDir) {
        try { fs.rmSync(syntheticPlanDir, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }

  let status;
  if (test && !test.passed) status = 'test-failed';
  else if (
    staticRes.requiresOwnerApproval ||
    (staticRes.deletedFiles && staticRes.deletedFiles.length > 0) ||
    (staticRes.movedFiles && staticRes.movedFiles.length > 0) ||
    (staticRes.executableConfigFiles && staticRes.executableConfigFiles.length > 0) ||
    (staticRes.dependencyChanges && staticRes.dependencyChanges.requiresHostRebuild)
  ) {
    status = 'needs-owner';
  } else {
    status = 'pass';
  }

  const merged = {
    ...staticRes,
    status,
    ok: status !== 'test-failed',
    releaseAllowed: status === 'pass' || status === 'needs-owner',
    requiresOwnerApproval: status === 'needs-owner',
    reasons,
    test,
    testPlan: publicTestPlan,
  };
  merged.confirmationCard = buildConfirmationCard(merged);
  return merged;
}

// ---------------------------------------------------------------------------
// ② W3 独立 0600 TUN 信任落盘（严禁写进 config.json）
// ---------------------------------------------------------------------------

function createTunTrustStore({ filePath, gate } = {}) {
  if (!gate || typeof gate.evaluate !== 'function') {
    throw new TypeError('createTunTrustStore requires a trust gate');
  }
  const resolvedPath = typeof filePath === 'string' && filePath.trim() ? path.resolve(filePath.trim()) : null;

  function clear() {
    if (!resolvedPath) return { ok: true, removed: false };
    try {
      const st = fs.lstatSync(resolvedPath);
      if (!st.isFile() && !st.isSymbolicLink()) {
        return { ok: false, removed: false, error: 'INSECURE_TRUST_FILE' };
      }
      fs.unlinkSync(resolvedPath);
      return { ok: true, removed: true };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: true, removed: false };
      return { ok: false, removed: false, error: err.code || 'TRUST_CLEAR_FAILED' };
    }
  }

  function save(record) {
    if (!resolvedPath) return { ok: true, persisted: false };
    if (!record) {
      return { ...clear(), persisted: false };
    }
    const dir = path.dirname(resolvedPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
    const tmp = `${resolvedPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
    const fd = fs.openSync(tmp, flags, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n', 'utf8');
      try { fs.fsyncSync(fd); } catch (_) {}
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, resolvedPath);
    fs.chmodSync(resolvedPath, 0o600);
    return { ok: true, persisted: true, filePath: resolvedPath };
  }

  function load() {
    if (!resolvedPath) return { ok: false, error: 'NO_TRUST_FILE', record: null };
    let st;
    try {
      st = fs.lstatSync(resolvedPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return { ok: false, error: 'NOT_FOUND', record: null };
      return { ok: false, error: 'READ_ERROR', detail: err.message, record: null };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, error: 'INSECURE_TRUST_FILE', detail: '信任记录文件不能是符号链接或非常规文件。', record: null };
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { ok: false, error: 'INSECURE_TRUST_FILE', detail: '信任记录文件属主不匹配。', record: null };
    }
    if ((st.mode & 0o777) !== 0o600) {
      return { ok: false, error: 'INSECURE_TRUST_FILE', detail: '信任记录文件权限必须严格为 0600。', record: null };
    }
    let fd;
    try {
      fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | O_NOFOLLOW);
      const raw = fs.readFileSync(fd, 'utf8');
      const parsed = JSON.parse(raw);
      return { ok: true, record: parsed };
    } catch (err) {
      return { ok: false, error: 'INVALID_TRUST_FILE', detail: err && err.message ? err.message : String(err), record: null };
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }

  // 撤销时自动清理磁盘 0600 文件，避免残留过期/失效记录
  gate.onRevoke(() => {
    clear();
  });

  async function grantAndPersist({ confirm } = {}) {
    const decision = await gate.grant({ confirm });
    save(gate.exportTrust());
    return decision;
  }

  function revokeAndClear(reason = TUN_REASONS.REVOKED) {
    const res = gate.revoke(reason);
    clear();
    return res;
  }

  return {
    filePath: resolvedPath,
    save,
    load,
    clear,
    grantAndPersist,
    revokeAndClear,
  };
}

// ---------------------------------------------------------------------------
// ③ 沙盒工作目录布局、基线拷贝、纯 Node 冻结 diff、安全发布
// ---------------------------------------------------------------------------

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
  return canonicalRealpath(dirPath);
}

function ensureSandboxAppDataLayout(rawAppDataRoot) {
  const base = rawAppDataRoot || path.join(os.tmpdir(), 'my-agent-r9-sandbox');
  const appDataRoot = ensurePrivateDir(base);
  const copiesRoot = path.join(appDataRoot, 'copies');
  fs.mkdirSync(copiesRoot, { mode: 0o700, recursive: true });
  assertNoSymlinkChain(copiesRoot, 'COPIES_ROOT');
  fs.chmodSync(copiesRoot, 0o700);
  const stagingRoot = ensurePrivateDir(path.join(appDataRoot, 'staging'));
  const baselinesRoot = ensurePrivateDir(path.join(appDataRoot, 'baselines'));
  const sandboxHome = ensurePrivateDir(path.join(appDataRoot, 'sandbox-home'));
  const sandboxTmpRoot = ensurePrivateDir(path.join(appDataRoot, 'sandbox-tmp'));
  return {
    appDataRoot,
    copiesRoot,
    stagingRoot,
    baselinesRoot,
    sandboxHome,
    sandboxTmpRoot,
  };
}

function resolveWriterSessionKey(binding, externalKey) {
  if (externalKey) return externalKey;
  return {
    spaceId: binding?.spaceId || 'spc-r9p6w',
    bindingEpoch: Number.isSafeInteger(binding?.bindingEpoch) ? binding.bindingEpoch : 0,
    bindingIdentity: binding?.bindingIdentity || binding?.projectId || binding?.folderId || 'bind-default',
    memberId: ID,
    role: 'writer',
    verifiedFamily: FAMILY,
  };
}

function acquireWriterCopy(layout, keyId, copyDir, processScanner) {
  const { appDataRoot } = layout;
  const { dev, ino } = fs.statSync(appDataRoot);
  const lockDir = path.join(appDataRoot, 'writer-locks', keyId);
  // 每个会话键独占一个锁目录。锁定宿主根的身份，副本才能在持锁期间删除重建。
  const lock = createProjectLockManager({ lockDir }).acquire(
    { realPath: appDataRoot, dev, ino, projectId: keyId },
    { owner: keyId, kind: 'qoder-writer' }
  );
  if (!lock.ok) throw makeError(lock.detail, lock.error === 'PROJECT_LOCKED' ? 'SESSION_STILL_OPEN' : lock.error);
  let prepared = false;
  let released = false;
  return {
    async reset() {
      if (fs.existsSync(copyDir)) {
        const found = await processScanner({ matchTokens: [copyDir], orphanPids: [] });
        if (!Array.isArray(found) || found.length > 0) {
          throw makeError('固定副本仍可能被旧写手占用，拒绝重建。', 'RESTART_BLOCKED_ORPHANS');
        }
      }
      fs.rmSync(copyDir, { recursive: true, force: true });
      prepared = true;
    },
    release({ keepCopy = false } = {}) {
      if (released) return;
      released = true;
      try {
        if (prepared && !keepCopy) fs.rmSync(copyDir, { recursive: true, force: true });
      } catch (_) {
        // 保留未能清除的副本，下一次重建或撤销时按相同键重试。
      } finally {
        lock.release();
      }
    },
  };
}

function copyAcceptedBaselineToSandbox({ binding, baselineDir, copyDir, maxFileBytes = 10 * 1024 * 1024 } = {}) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;
  const listed = enumerateProjectFiles(binding, { includeProjectMd: false });
  if (!listed.ok) return listed;

  ensurePrivateDir(baselineDir);
  ensurePrivateDir(copyDir);

  let totalBytes = 0;
  let fileCount = 0;
  for (const f of listed.files) {
    const r = readSafeFile(binding, f.relPath, {
      maxBytes: maxFileBytes,
      allowProjectMd: false,
      encoding: null,
    });
    if (!r.ok) {
      return { ok: false, error: r.error || 'COPY_READ_FAILED', detail: r.detail || `读取基线文件失败：${f.relPath}` };
    }
    const mode = (r.mode & 0o111) ? 0o700 : 0o600;
    for (const rootDir of [baselineDir, copyDir]) {
      const dst = path.join(rootDir, f.relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dst, r.buffer, { mode });
    }
    totalBytes += r.size;
    fileCount += 1;
  }
  return { ok: true, fileCount, totalBytes };
}

function readRegularFileNoFollow(absPath) {
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) {
      throw makeError(`Unsafe file in staging: ${absPath}`, 'UNSAFE_STAGING_FILE');
    }
    return { buffer: fs.readFileSync(fd), mode: st.mode & 0o777, size: st.size };
  } finally {
    fs.closeSync(fd);
  }
}

// 纯 Node 生成供异厂复核用的统一 diff（只读 baselineDir 与 frozenDir，绝不调用 git）。
function buildUnifiedDiffFromFrozen({ baselineDir, frozenDir, diff, snapshotId = 'frozen' } = {}) {
  const diffFiles = (diff && Array.isArray(diff.files) ? diff.files : []).filter(
    (f) => f && f.status !== 'unchanged'
  );
  const files = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const item of diffFiles) {
    const relPath = item.path;
    if (matchProtectedPath(relPath).hit) continue;

    if (item.status === 'added') {
      const cur = readRegularFileNoFollow(path.join(frozenDir, relPath));
      const bin = isBinaryBuffer(cur.buffer);
      const u = bin
        ? { addedLines: 0, removedLines: 0, diffText: `Binary file ${relPath} added (${cur.size} bytes)` }
        : buildUnifiedDiff(relPath, null, cur.buffer.toString('utf8'));
      totalAdded += u.addedLines;
      files.push({
        path: relPath,
        status: 'A',
        binary: bin,
        modeChanged: false,
        oldMode: null,
        newMode: cur.mode,
        addedLines: u.addedLines,
        removedLines: 0,
        beforeHash: null,
        afterHash: item.candidateHash,
        diffText: u.diffText,
      });
    } else if (item.status === 'deleted') {
      const prev = readRegularFileNoFollow(path.join(baselineDir, relPath));
      const bin = isBinaryBuffer(prev.buffer);
      const u = bin
        ? { addedLines: 0, removedLines: 0, diffText: `File ${relPath} deleted` }
        : buildUnifiedDiff(relPath, prev.buffer.toString('utf8'), null);
      totalRemoved += u.removedLines;
      files.push({
        path: relPath,
        status: 'D',
        binary: bin,
        modeChanged: false,
        oldMode: prev.mode,
        newMode: null,
        addedLines: 0,
        removedLines: u.removedLines,
        beforeHash: item.baselineHash,
        afterHash: null,
        diffText: u.diffText,
      });
    } else if (item.status === 'modified') {
      const prev = readRegularFileNoFollow(path.join(baselineDir, relPath));
      const cur = readRegularFileNoFollow(path.join(frozenDir, relPath));
      const bin = isBinaryBuffer(prev.buffer) || isBinaryBuffer(cur.buffer);
      const u = bin
        ? { addedLines: 0, removedLines: 0, diffText: `Binary file ${relPath} changed (${prev.size} -> ${cur.size} bytes)` }
        : buildUnifiedDiff(relPath, prev.buffer.toString('utf8'), cur.buffer.toString('utf8'));
      totalAdded += u.addedLines;
      totalRemoved += u.removedLines;
      files.push({
        path: relPath,
        status: 'M',
        binary: bin,
        modeChanged: false,
        oldMode: prev.mode,
        newMode: cur.mode,
        addedLines: u.addedLines,
        removedLines: u.removedLines,
        beforeHash: item.baselineHash,
        afterHash: item.candidateHash,
        diffText: u.diffText,
      });
    }
  }

  const summaryLines = files.map(
    (f) => `${f.status} ${f.path}${f.binary ? ' (binary)' : ` (+${f.addedLines}/-${f.removedLines})`}`
  );
  return {
    ok: true,
    snapshotId,
    files,
    totalAdded,
    totalRemoved,
    summary:
      files.length === 0
        ? '本轮无文件改动。'
        : `共改动 ${files.length} 个文件（+${totalAdded} / -${totalRemoved}）：\n` + summaryLines.join('\n'),
  };
}

// 仅在冻结复验通过、闸门允许发布且工作树与轮前快照一致时，将冻结暂存中的改动安全原子发布到真实项目目录。
function findModeOnlyDiffPaths(baselineSnapshot, frozenFilesByRel, diff) {
  const modeOnly = [];
  const files = Array.isArray(diff && diff.files) ? diff.files : [];
  for (const item of files) {
    if (!item || item.status !== 'unchanged') continue;
    const relPath = item.path;
    const baseEntry = baselineSnapshot && baselineSnapshot.entries ? baselineSnapshot.entries[relPath] : null;
    const frozenMeta = frozenFilesByRel.get(relPath);
    if (!baseEntry || !frozenMeta) continue;
    if (typeof baseEntry.mode !== 'number' || typeof frozenMeta.sourceMode !== 'number') continue;
    const baseExec = (baseEntry.mode & 0o111) !== 0;
    const frozenExec = (frozenMeta.sourceMode & 0o111) !== 0;
    if (baseExec !== frozenExec) modeOnly.push(relPath);
  }
  return modeOnly.sort();
}

function verifySensitivePublishApproval({ ownerApproval, requireSensitiveApproval, diff, gateResult, baselineSnapshot, frozenFilesByRel, treeHash, now }) {
  const needsCheck = Boolean(ownerApproval) || (requireSensitiveApproval === true && (diff.deleted.length > 0 || gateResult.requiresOwnerApproval === true));
  if (!needsCheck) return { ok: true };
  if (!ownerApproval || ownerApproval.approved !== true) {
    return { ok: false, error: 'SENSITIVE_APPROVAL_REQUIRED', detail: '含删除、移动或需确认的改动必须持有老板批准回执，拒绝发布。' };
  }
  if (Number.isFinite(ownerApproval.expiresAt) && now() >= ownerApproval.expiresAt) {
    return { ok: false, error: 'APPROVAL_EXPIRED', detail: '批准回执已过期，拒绝发布。' };
  }
  if (ownerApproval.candidateTreeHash !== treeHash) {
    return { ok: false, error: 'APPROVAL_TREE_MISMATCH', detail: '批准回执绑定的候选树散列与当前冻结树不符，拒绝发布。' };
  }
  if (ownerApproval.baselineTreeHash && ownerApproval.baselineTreeHash !== baselineSnapshot.treeHash) {
    return { ok: false, error: 'BASELINE_CHANGED', detail: '批准回执绑定的基线散列与当前基线不符，拒绝发布。' };
  }
  if (ownerApproval.baselineCandidateTreeHash) {
    const currentBaselineCandHash = computeCandidateTreeHashFromEntries(baselineSnapshot.entries);
    if (ownerApproval.baselineCandidateTreeHash !== currentBaselineCandHash) {
      return { ok: false, error: 'BASELINE_CHANGED', detail: '批准回执绑定的候选口径基线散列与当前基线不符，拒绝发布。' };
    }
  }
  if (diff.deleted.length > 0) {
    const deleteMap = new Map();
    if (Array.isArray(ownerApproval.approvedDeletes)) {
      for (const item of ownerApproval.approvedDeletes) {
        if (item && typeof item.path === 'string') deleteMap.set(item.path, item.beforeHash || null);
      }
    } else if (ownerApproval.approvedDeletes && typeof ownerApproval.approvedDeletes === 'object') {
      for (const [k, v] of Object.entries(ownerApproval.approvedDeletes)) deleteMap.set(k, v || null);
    }
    const moves = Array.isArray(ownerApproval.approvedMoves) ? ownerApproval.approvedMoves : [];
    const addedSet = new Set(diff.added);
    for (const relPath of diff.deleted) {
      const snapEntry = baselineSnapshot.entries[relPath];
      const expectedBefore = snapEntry ? snapEntry.sha256 : null;
      const matchDelete = deleteMap.has(relPath) && deleteMap.get(relPath) === expectedBefore;
      const matchMove = moves.find((m) =>
        m && m.from === relPath && m.beforeHash === expectedBefore
        && addedSet.has(m.to) && frozenFilesByRel.get(m.to)?.sha256 === m.afterHash);
      if (!matchDelete && !matchMove) {
        return { ok: false, error: 'SENSITIVE_APPROVAL_MISMATCH', detail: `删除或移动项 ${relPath} 与批准回执前置哈希不匹配，拒绝发布。` };
      }
    }
    const deletedSet = new Set(diff.deleted);
    for (const m of moves) {
      if (!m || !deletedSet.has(m.from) || !addedSet.has(m.to)
        || baselineSnapshot.entries[m.from]?.sha256 !== m.beforeHash
        || frozenFilesByRel.get(m.to)?.sha256 !== m.afterHash) {
        return { ok: false, error: 'SENSITIVE_APPROVAL_MISMATCH', detail: '移动操作批准回执与实际候选差异不匹配，拒绝发布。' };
      }
    }
  }
  return { ok: true };
}

function publishFrozenToBinding({
  binding,
  baselineSnapshot,
  frozen,
  gateResult,
  ownerApproval = null,
  requireSensitiveApproval = false,
  now = Date.now,
  onBeforeApply = null,
  onAfterApply = null,
  disableAutoRollback = false,
} = {}) {
  if (!gateResult || gateResult.releaseAllowed !== true) {
    return { ok: false, error: 'RELEASE_NOT_ALLOWED', detail: '候选未通过发布闸门，拒绝发布。' };
  }
  const verify = verifyFrozenStaging(frozen);
  if (!verify.ok) {
    return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: `冻结暂存完整性复验失败：${verify.reason}` };
  }
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;
  if (!baselineSnapshot?.entries) {
    return { ok: false, error: 'PUBLISH_DIFF_MISMATCH', detail: '缺少可信基线文件清单，拒绝发布。' };
  }
  const treeCheck = verifyWorkingTreeMatchesSnapshot(binding, baselineSnapshot, { includeHostMeta: false });
  if (!treeCheck.ok) {
    return {
      ok: false,
      error: 'CONCURRENT_WORKSPACE_EDIT',
      detail: '发布前检测到真实项目目录在执行期间被外部修改，为保护你的改动已取消发布。',
    };
  }

  // 从工作树已核对的轮首快照和刚复验的冻结清单重算闸门 diff。
  if (frozen.files.some(({ relPath }) => isHostMetadataPath(relPath))) {
    return { ok: false, error: 'CANDIDATE_TOUCHES_HOST_META', detail: '候选包含宿主元数据路径，拒绝发布。' };
  }
  const frozenFilesByRel = new Map(frozen.files.map((f) => [f.relPath, f]));
  const toDiffEntries = (entries) => new Map(entries
    .filter(([relPath]) => !isHostMetadataPath(relPath)
      && !relPath.split('/').slice(0, -1).some((dir) => DEFAULT_IGNORE_DIRS.includes(dir.toLowerCase())))
    .map(([relPath, entry]) => [relPath, { size: entry.size, hash: entry.sha256 }]));
  const diff = compareFileEntries(
    toDiffEntries(Object.entries(baselineSnapshot.entries)),
    toDiffEntries([...frozenFilesByRel]),
  );
  const modeOnlyPaths = findModeOnlyDiffPaths(baselineSnapshot, frozenFilesByRel, diff);
  if (modeOnlyPaths.length > 0) {
    return {
      ok: false,
      error: 'PUBLISH_DIFF_MISMATCH',
      detail: `检测到仅修改文件权限（chmod）的差异，首版发布暂不支持纯权限往返：${modeOnlyPaths.join('、')}`,
      modeOnlyPaths,
    };
  }
  const reviewedDiff = gateResult.diff;
  const matches = reviewedDiff && ['files', 'added', 'modified', 'deleted', 'unchangedCount'].every(
    (key) => isDeepStrictEqual(reviewedDiff[key], diff[key])
  );
  if (!matches) {
    return { ok: false, error: 'PUBLISH_DIFF_MISMATCH', detail: '发布闸门的文件清单与可信基线和冻结暂存不一致，拒绝发布。' };
  }
  const approvalCheck = verifySensitivePublishApproval({
    ownerApproval,
    requireSensitiveApproval,
    diff,
    gateResult,
    baselineSnapshot,
    frozenFilesByRel,
    treeHash: verify.treeHash,
    now,
  });
  if (!approvalCheck.ok) return approvalCheck;

  // 校验实际交给写入函数的字节。先备齐所有写入，避免在清单校验失败时部分发布。
  const addedSet = new Set(diff.added);
  const writes = [];
  for (const relPath of [...diff.added, ...diff.modified]) {
    if (matchProtectedPath(relPath).hit) {
      return { ok: false, error: 'PROTECTED_PATH', detail: `拒绝发布受保护路径：${relPath}` };
    }
    const srcAbs = path.join(frozen.stagingDir, relPath);
    const meta = frozenFilesByRel.get(relPath);
    let buffer;
    try {
      ({ buffer } = readRegularFileNoFollow(srcAbs));
    } catch (_) {
      return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: `无法安全读取冻结文件：${relPath}` };
    }
    if (sha256Buffer(buffer) !== meta.sha256) {
      return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: `冻结文件与清单散列不符：${relPath}` };
    }
    const op = addedSet.has(relPath) ? 'add' : 'modify';
    const baselineEntry = baselineSnapshot.entries[relPath];
    writes.push({
      relPath,
      buffer,
      mode: (meta.sourceMode & 0o111) ? 0o755 : 0o644,
      op,
      beforeHash: op === 'add' ? null : (baselineEntry ? baselineEntry.sha256 : null),
      sha256: meta.sha256,
    });
  }

  let writtenCount = 0;
  let deletedCount = 0;
  const appliedOps = [];
  const opReceipts = [];
  const abortWithRollback = (relPath, detail, errorCode = 'PUBLISH_INTERRUPTED') => {
    if (disableAutoRollback) {
      return {
        ok: false,
        error: errorCode,
        detail,
        interruptedAt: relPath,
        rolledBack: false,
        rollbackVerified: false,
        keepApplying: appliedOps.length > 0,
        zeroWritesConfirmed: appliedOps.length === 0,
        appliedOps,
        opReceipts,
      };
    }
    const rb = rollbackPartialPublish(binding, baselineSnapshot, appliedOps);
    return {
      ok: false,
      error: errorCode,
      detail,
      interruptedAt: relPath,
      rolledBack: Boolean(rb.ok),
      rollbackVerified: Boolean(rb.ok && rb.verified),
      keepApplying: appliedOps.length > 0 && !(rb.ok && rb.verified),
      zeroWritesConfirmed: appliedOps.length === 0,
      rollback: rb,
      appliedOps,
      opReceipts,
    };
  };

  for (let idx = 0; idx < writes.length; idx += 1) {
    const { relPath, buffer, mode, op, beforeHash, sha256 } = writes[idx];
    if (typeof onBeforeApply === 'function') {
      try {
        onBeforeApply({ index: idx, op, relPath, beforeHash, afterHash: sha256, mode });
      } catch (err) {
        return abortWithRollback(relPath, `发布中断（${relPath}）：${(err && err.message) || String(err)}`);
      }
    }
    const wr = writeSafeFileAtomic(binding, relPath, buffer, {
      allowProjectMd: false,
      mode,
      ...(op === 'add' ? { mustNotExist: true } : { expectedSha256: beforeHash }),
    });
    if (!wr.ok) {
      const failCode = wr.error === 'HASH_MISMATCH' || wr.error === 'ALREADY_EXISTS'
        ? 'CONCURRENT_WORKSPACE_EDIT'
        : (appliedOps.length > 0 ? 'PUBLISH_INTERRUPTED' : (wr.error || 'PUBLISH_WRITE_FAILED'));
      return abortWithRollback(relPath, wr.detail || `发布写入失败：${relPath}`, failCode);
    }
    // 写后核对目标内容与权限模式
    const postRead = readSafeFile(binding, relPath, { maxBytes: 50 * 1024 * 1024, allowProjectMd: false, encoding: null });
    if (!postRead.ok || postRead.sha256 !== sha256 || postRead.mode !== mode) {
      appliedOps.push({ op, relPath, writtenSha256: sha256 });
      return abortWithRollback(
        relPath,
        `写后核对失败（${relPath}）：目标内容或权限位与冻结清单不符。`,
        'PUBLISH_POST_WRITE_VERIFY_FAILED'
      );
    }
    appliedOps.push({ op, relPath, writtenSha256: sha256 });
    const receiptItem = { index: idx, op, relPath, beforeHash, writtenSha256: sha256, mode: postRead.mode, verified: true };
    opReceipts.push(receiptItem);
    writtenCount += 1;
    if (typeof onAfterApply === 'function') {
      try {
        onAfterApply(receiptItem);
      } catch (err) {
        return abortWithRollback(relPath, `写后记账中断（${relPath}）：${(err && err.message) || String(err)}`);
      }
    }
  }

  for (let idx = 0; idx < diff.deleted.length; idx += 1) {
    const relPath = diff.deleted[idx];
    const snapEntry = baselineSnapshot.entries[relPath];
    const beforeHash = snapEntry ? snapEntry.sha256 : null;
    if (matchProtectedPath(relPath).hit) {
      return abortWithRollback(relPath, `拒绝删除受保护路径：${relPath}`, 'PROTECTED_PATH');
    }
    if (typeof onBeforeApply === 'function') {
      try {
        onBeforeApply({ index: writes.length + idx, op: 'delete', relPath, beforeHash, afterHash: null, mode: null });
      } catch (err) {
        return abortWithRollback(relPath, `发布中断（${relPath}）：${(err && err.message) || String(err)}`);
      }
    }
    const del = deleteSafeFile(binding, relPath, {
      expectedSha256: beforeHash !== null ? beforeHash : undefined,
      allowProjectMd: false,
    });
    if (!del.ok && del.error !== 'NOT_FOUND') {
      const failCode = del.error === 'HASH_MISMATCH'
        ? 'CONCURRENT_WORKSPACE_EDIT'
        : (appliedOps.length > 0 ? 'PUBLISH_INTERRUPTED' : (del.error || 'PUBLISH_DELETE_FAILED'));
      return abortWithRollback(relPath, del.detail || `发布删除失败：${relPath}`, failCode);
    }
    const postDel = readSafeFile(binding, relPath, { maxBytes: 1024, allowProjectMd: false, encoding: null });
    if (postDel.ok || postDel.error !== 'NOT_FOUND') {
      appliedOps.push({ op: 'delete', relPath, writtenSha256: null });
      return abortWithRollback(relPath, `删后核对失败（${relPath}）：目标路径仍存在。`, 'PUBLISH_POST_WRITE_VERIFY_FAILED');
    }
    appliedOps.push({ op: 'delete', relPath, writtenSha256: null });
    const receiptItem = { index: writes.length + idx, op: 'delete', relPath, beforeHash, writtenSha256: null, mode: null, verified: true };
    opReceipts.push(receiptItem);
    deletedCount += 1;
    if (typeof onAfterApply === 'function') {
      try {
        onAfterApply(receiptItem);
      } catch (err) {
        return abortWithRollback(relPath, `删后记账中断（${relPath}）：${(err && err.message) || String(err)}`);
      }
    }
  }

  return { ok: true, writtenCount, deletedCount, treeHash: verify.treeHash, appliedOps, opReceipts };
}

// ---------------------------------------------------------------------------
// ③b 发布操作清单（R11-F 集成层用：写发布日志、中断后按哈希对账）
//
// 与 publishFrozenToBinding 使用同一份基线快照与冻结清单重算差异，输出将要施加的操作序列
// （先 added+modified，后 deleted）、每步的旧哈希与新哈希。只读，不写任何文件。
// ---------------------------------------------------------------------------
function describePublishOperations({ frozen, baselineSnapshot, gateResult = null } = {}) {
  const verify = verifyFrozenStaging(frozen);
  if (!verify.ok) {
    return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: `冻结暂存完整性复验失败：${verify.reason}` };
  }
  if (!baselineSnapshot || !baselineSnapshot.entries) {
    return { ok: false, error: 'PUBLISH_DIFF_MISMATCH', detail: '缺少可信基线文件清单，无法描述发布操作。' };
  }
  if (!Array.isArray(frozen.files)) {
    return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: '冻结清单缺少 files。' };
  }
  if (frozen.files.some(({ relPath }) => isHostMetadataPath(relPath))) {
    return { ok: false, error: 'CANDIDATE_TOUCHES_HOST_META', detail: '候选包含宿主元数据路径，拒绝发布。' };
  }
  const frozenFilesByRel = new Map(frozen.files.map((f) => [f.relPath, f]));
  const toDiffEntries = (entries) => new Map(entries
    .filter(([relPath]) => !isHostMetadataPath(relPath)
      && !relPath.split('/').slice(0, -1).some((dir) => DEFAULT_IGNORE_DIRS.includes(dir.toLowerCase())))
    .map(([relPath, entry]) => [relPath, { size: entry.size, hash: entry.sha256 }]));
  const diff = compareFileEntries(
    toDiffEntries(Object.entries(baselineSnapshot.entries)),
    toDiffEntries([...frozenFilesByRel]),
  );
  const modeOnlyPaths = findModeOnlyDiffPaths(baselineSnapshot, frozenFilesByRel, diff);
  if (modeOnlyPaths.length > 0) {
    return {
      ok: false,
      error: 'PUBLISH_DIFF_MISMATCH',
      detail: `检测到仅修改文件权限（chmod）的差异，首版发布暂不支持纯权限往返：${modeOnlyPaths.join('、')}`,
      modeOnlyPaths,
    };
  }
  if (gateResult && gateResult.diff) {
    const matches = ['files', 'added', 'modified', 'deleted', 'unchangedCount'].every(
      (key) => isDeepStrictEqual(gateResult.diff[key], diff[key])
    );
    if (!matches) {
      return { ok: false, error: 'PUBLISH_DIFF_MISMATCH', detail: '发布操作清单与闸门差异不一致，拒绝发布。' };
    }
  }

  const ops = [];
  const addedSet = new Set(diff.added);
  for (const relPath of [...diff.added, ...diff.modified]) {
    if (matchProtectedPath(relPath).hit) {
      return { ok: false, error: 'PROTECTED_PATH', detail: `拒绝发布受保护路径：${relPath}` };
    }
    const meta = frozenFilesByRel.get(relPath);
    if (!meta || typeof meta.sha256 !== 'string') {
      return { ok: false, error: 'FROZEN_STAGING_TAMPERED', detail: `冻结清单缺少文件：${relPath}` };
    }
    const baselineEntry = baselineSnapshot.entries[relPath];
    ops.push({
      op: addedSet.has(relPath) ? 'add' : 'modify',
      relPath,
      beforeHash: addedSet.has(relPath) ? null : (baselineEntry ? baselineEntry.sha256 : null),
      afterHash: meta.sha256,
      mode: (meta.sourceMode & 0o111) ? 0o755 : 0o644,
    });
  }
  for (const relPath of diff.deleted) {
    if (matchProtectedPath(relPath).hit) {
      return { ok: false, error: 'PROTECTED_PATH', detail: `拒绝删除受保护路径：${relPath}` };
    }
    const baselineEntry = baselineSnapshot.entries[relPath];
    ops.push({
      op: 'delete',
      relPath,
      beforeHash: baselineEntry ? baselineEntry.sha256 : null,
      afterHash: null,
      mode: null,
    });
  }
  return { ok: true, treeHash: verify.treeHash, diff, ops };
}

// ---------------------------------------------------------------------------
// ④ Qoder 写手输出解析（支持 -o stream-json JSONL 与单对象 JSON）
// ---------------------------------------------------------------------------

function parseQoderWriterOutput({ stdout = '', stderr = '', exitCode = 0, signal = null, timedOut = false, requestedModel = DEFAULT_MODEL } = {}) {
  const cleanStdout = redactProxyCredentials(String(stdout || ''), []);
  const cleanStderr = redactProxyCredentials(String(stderr || ''), []);

  if (timedOut) {
    return {
      ok: false,
      error: ErrorCode.TIMEOUT,
      detail: 'Qoder 沙盒写手执行超过墙钟限时，已撤销代理并终止进程组。',
      text: '',
      usage: null,
    };
  }

  let finalResultObj = null;
  const assistantTexts = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;

  const lines = cleanStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.usage && typeof obj.usage === 'object') {
      if (typeof obj.usage.input_tokens === 'number') { inputTokens += obj.usage.input_tokens; hasUsage = true; }
      if (typeof obj.usage.output_tokens === 'number') { outputTokens += obj.usage.output_tokens; hasUsage = true; }
    }
    if (obj.type === 'result' || typeof obj.result === 'string' || typeof obj.is_error === 'boolean') {
      finalResultObj = obj;
    }
    if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
      for (const blk of obj.message.content) {
        if (blk && blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          assistantTexts.push(blk.text.trim());
        }
      }
    }
  }

  const usage = hasUsage ? { inputTokens, outputTokens } : null;

  if (finalResultObj && finalResultObj.is_error === true) {
    const errText = `${finalResultObj.result || finalResultObj.error || ''}\n${cleanStderr}`;
    const cls = classifyCliError(errText, exitCode);
    return {
      ok: false,
      error: cls.error,
      status: cls.status,
      detail: sanitizeErrorDetail(redactProxyCredentials(finalResultObj.result || cleanStderr || `Qoder 写手退出码 ${exitCode}`, [])),
      text: '',
      usage,
    };
  }

  if (exitCode !== 0 || signal) {
    const combined = `${cleanStderr}\n${cleanStdout}`;
    const cls = classifyCliError(combined, exitCode);
    return {
      ok: false,
      error: cls.error,
      status: cls.status,
      detail: sanitizeErrorDetail(redactProxyCredentials(cleanStderr || cleanStdout || `Qoder 写手退出码 ${exitCode}${signal ? ` (${signal})` : ''}`, [])),
      text: '',
      usage,
    };
  }

  const text =
    (finalResultObj && typeof finalResultObj.result === 'string' && finalResultObj.result.trim()) ||
    assistantTexts[assistantTexts.length - 1] ||
    cleanStdout.trim();

  return {
    ok: true,
    text,
    usage,
    actualModel: requestedModel,
    actualVendor: FAMILY,
  };
}

function buildWriterPrompt({ instruction, acceptanceIds = [], depConclusions = [] } = {}) {
  const parts = [
    '你正在 my-agent 的受控沙盒副本中执行项目修改任务。',
    '规则：仅在当前工作目录内使用允许的文件工具完成改动，不要读取工作目录以外的文件或凭证，不要修改 .git 或受保护配置文件。',
    `【任务指令】\n${String(instruction || '').trim()}`,
  ];
  if (Array.isArray(acceptanceIds) && acceptanceIds.length > 0) {
    parts.push(`【对应验收项】${acceptanceIds.join('、')}`);
  }
  if (Array.isArray(depConclusions) && depConclusions.length > 0) {
    parts.push(
      '【前置任务结论】\n' +
      depConclusions.map((d) => `- ${d.taskId}: ${d.summary}`).join('\n')
    );
  }
  return parts.join('\n\n') + '\n';
}

function extractAcpUpdatesText(updates) {
  if (!Array.isArray(updates)) return '';
  let text = '';
  for (const upd of updates) {
    if (!upd || upd.sessionUpdate !== 'agent_message_chunk') continue;
    if (upd.content && typeof upd.content.text === 'string') text += upd.content.text;
    else if (typeof upd.text === 'string') text += upd.text;
  }
  return text.trim();
}

const ALLOWED_QODER_SESSION_SUBDIRS = Object.freeze(['projects', 'tasks']);

function ensureNoSymlinkPrivateDir(rawDir, label = 'SESSION_DIR') {
  if (typeof rawDir !== 'string' || !rawDir || !path.isAbsolute(rawDir)) {
    throw makeError(`${label}: 必须是合法绝对路径 (${rawDir})`, 'INVALID_PATH');
  }
  if (rawDir.includes('\0') || /[\r\n]/.test(rawDir)) {
    throw makeError(`${label}: 包含控制字符`, 'INVALID_PATH');
  }
  if (rawDir.length > 1 && rawDir.endsWith('/')) {
    throw makeError(`${label}: 不允许尾部斜杠 (${rawDir})`, 'INVALID_PATH');
  }
  const segs = rawDir.split('/').filter(Boolean);
  if (segs.length === 0 || segs.includes('..') || segs.includes('.')) {
    throw makeError(`${label}: 非法路径段 (${rawDir})`, 'INVALID_PATH');
  }

  let cur = '';
  let lastExisting = null;
  let verifiedPrefix = false;
  for (const seg of segs) {
    cur += '/' + seg;
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw makeError(`${label}: 祖先或目标路径禁止符号链接 (${cur})`, 'SYMLINK_FORBIDDEN');
      }
      if (!st.isDirectory()) {
        throw makeError(`${label}: 路径组件不是真实目录 (${cur})`, 'NOT_DIRECTORY');
      }
      lastExisting = cur;
    } else {
      if (!verifiedPrefix && lastExisting) {
        assertNoSymlinkChain(lastExisting, label);
        verifiedPrefix = true;
      }
      fs.mkdirSync(cur, { mode: 0o700 });
      const createdSt = fs.lstatSync(cur);
      if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
        throw makeError(`${label}: 创建后校验非真实目录 (${cur})`, 'INVALID_PATH');
      }
      if ((createdSt.mode & 0o777) !== 0o700) fs.chmodSync(cur, 0o700);
    }
  }
  const canonical = assertNoSymlinkChain(rawDir, label);
  const finalSt = fs.lstatSync(canonical);
  if ((finalSt.mode & 0o777) !== 0o700) fs.chmodSync(canonical, 0o700);
  return canonical;
}

function copySafeTreeNoFollow(srcRoot, dstRoot) {
  let stRoot;
  try {
    stRoot = fs.lstatSync(srcRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
  if (stRoot.isSymbolicLink() || !stRoot.isDirectory()) {
    throw makeError(`Unsafe session dir (not a real directory): ${srcRoot}`, 'INVALID_SESSION_DIR');
  }
  ensureNoSymlinkPrivateDir(dstRoot, 'SESSION_DST_ROOT');
  let count = 0;
  const walk = (srcAbs, dstAbs) => {
    for (const name of fs.readdirSync(srcAbs).sort()) {
      const s = path.join(srcAbs, name);
      const d = path.join(dstAbs, name);
      const st = fs.lstatSync(s);
      if (st.isSymbolicLink()) {
        throw makeError(`Symlink forbidden in session dir: ${name}`, 'SYMLINK_IN_SESSION_DIR');
      }
      if (st.isDirectory()) {
        ensureNoSymlinkPrivateDir(d, 'SESSION_DST_SUBDIR');
        walk(s, d);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          throw makeError(`Hardlink forbidden in session dir: ${name}`, 'HARDLINK_IN_SESSION_DIR');
        }
        const fd = fs.openSync(s, fs.constants.O_RDONLY | O_NOFOLLOW);
        let buf;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile() || fst.nlink > 1) {
            throw makeError(`Unsafe session file: ${name}`, 'INVALID_SESSION_DIR');
          }
          buf = fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        const out = fs.openSync(d, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
        try {
          fs.writeFileSync(out, buf);
          fs.fchmodSync(out, 0o600);
        } finally {
          fs.closeSync(out);
        }
        count += 1;
      } else {
        throw makeError(`Special file forbidden in session dir: ${name}`, 'INVALID_SESSION_DIR');
      }
    }
  };
  walk(srcRoot, dstRoot);
  return count;
}

function syncQoderSessionDirs({ srcDir, dstDir, subdirs, cleanDst = true } = {}) {
  if (subdirs !== undefined) {
    const valid =
      Array.isArray(subdirs)
      && subdirs.length === ALLOWED_QODER_SESSION_SUBDIRS.length
      && new Set(subdirs).size === ALLOWED_QODER_SESSION_SUBDIRS.length
      && subdirs.every((s) => ALLOWED_QODER_SESSION_SUBDIRS.includes(s));
    if (!valid) {
      throw makeError(
        `syncQoderSessionDirs 仅允许固定子目录 [${ALLOWED_QODER_SESSION_SUBDIRS.join(', ')}]`,
        'INVALID_SESSION_SUBDIRS'
      );
    }
  }
  if (typeof srcDir !== 'string' || !srcDir) {
    throw makeError('syncQoderSessionDirs 缺少 srcDir', 'INVALID_PATH');
  }
  const verifiedDstDir = ensureNoSymlinkPrivateDir(dstDir, 'SESSION_DST_DIR');
  let filesCopied = 0;
  for (const sub of ALLOWED_QODER_SESSION_SUBDIRS) {
    const srcSub = path.join(srcDir, sub);
    const dstSub = path.join(verifiedDstDir, sub);
    let dstSubSt = null;
    try {
      dstSubSt = fs.lstatSync(dstSub);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (dstSubSt) {
      if (dstSubSt.isSymbolicLink()) {
        throw makeError(`目标会话子目录禁止符号链接: ${dstSub}`, 'SYMLINK_FORBIDDEN');
      }
      if (!dstSubSt.isDirectory()) {
        throw makeError(`目标会话子目录不是真实目录: ${dstSub}`, 'NOT_DIRECTORY');
      }
      if (cleanDst) {
        cleanupReadOnlyStagingDir(dstSub);
      }
    }
    let srcSubSt = null;
    try {
      srcSubSt = fs.lstatSync(srcSub);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (srcSubSt) {
      if (srcSubSt.isSymbolicLink()) {
        throw makeError(`源会话子目录禁止符号链接: ${sub}`, 'SYMLINK_IN_SESSION_DIR');
      }
      filesCopied += copySafeTreeNoFollow(srcSub, dstSub);
    } else if (cleanDst) {
      ensureNoSymlinkPrivateDir(dstSub, 'SESSION_DST_SUBDIR');
    }
  }
  return filesCopied;
}

// ---------------------------------------------------------------------------
// ⑤ Qoder 沙盒写手工厂
// ---------------------------------------------------------------------------

function defaultIsProcessAlive({ pid, startedAt, spawn = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    if (!err || err.code !== 'EPERM') return true;
  }
  if (Number.isFinite(startedAt) && startedAt > 0) {
    try {
      const r = spawn('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, LC_ALL: 'C' },
      });
      // ps 没跑起来（被拒 / 不存在 / 超时）→ 保守判活；只有 ps 正常跑完且查不到才判死。
      if (!r || r.error || r.status === null || r.status === undefined) return true;
      const raw = String(r.stdout || '').trim();
      if (r.status !== 0 && !raw) return false;
      const osStartMs = Date.parse(raw);
      if (Number.isFinite(osStartMs) && osStartMs - startedAt > 5000) {
        return false;
      }
    } catch (_) {}
  }
  return true;
}

function createQoderSandboxWriter(options = {}) {
  const binFinder = typeof options.binFinder === 'function' ? options.binFinder : findQoderBinary;
  const appDataRootRaw = options.appDataRoot || path.join(os.tmpdir(), 'my-agent-r9-sandbox');
  function openWriterSessionStore(options = {}) {
    const appDataRoot = ensurePrivateDir(appDataRootRaw);
    const store = openSessionStore({ ...options, rootDir: path.join(appDataRoot, 'harness-sessions') });
    if (!store.resolveAdmission(QODER_1_1_96_ADMISSION).admitted) registerDefaultQoderAdmissions(store);
    return store;
  }
  const resolveRealHome = () => canonicalRealpath(options.realHome || os.homedir());
  const launcher = options.launcher || createSandboxLauncher(options.launcherOptions || {});
  const recoveryProcessScanner =
    typeof options.processScanner === 'function'
      ? options.processScanner
      : (options.launcherOptions && typeof options.launcherOptions.processScanner === 'function'
          ? options.launcherOptions.processScanner
          : scanOrphanProcesses);
  const isProcessAliveFn =
    typeof options.isProcessAlive === 'function'
      ? options.isProcessAlive
      : defaultIsProcessAlive;
  const tunTrustGate = options.tunTrustGate || createTrustGate(options.tunOptions || {});
  const trustFilePath =
    options.tunTrustStorePath || path.join(path.resolve(appDataRootRaw), 'tun-fakeip-trust.json');
  const tunTrustStore = createTunTrustStore({ filePath: trustFilePath, gate: tunTrustGate });
  // 信任不跨重启。启动时直接清理旧文件，不读回授权。
  const trustCleanup = tunTrustStore.clear();
  if (!trustCleanup.ok) console.warn('启动时清理 TUN 信任文件失败', trustCleanup.error);
  const nodeBinOverride = options.nodeBin || null;
  const npmBinOverride = options.npmBin || null;
  const evaluateCandidateFn = options.evaluateCandidateFn || evaluateCandidate;
  const runGateTestsFn = options.runGateTestsFn || runGateTests;
  const gateSpawnFn = options.gateSpawnFn || undefined;
  const gateSandboxExecPath = options.gateSandboxExecPath || undefined;

  function sanitizeTunDecisionForUi(decision) {
    const d = decision || {};
    const det = d.detection || null;
    const verdict = det ? det.verdict : 'unknown';
    return {
      allowed: Boolean(d.allowed === true && d.trustFakeIp === true),
      trustFakeIp: Boolean(d.allowed === true && d.trustFakeIp === true),
      reason: d.reason || TUN_REASONS.NOT_GRANTED,
      revoked: Boolean(d.revoked),
      revokedReason: d.revokedReason || null,
      verdict,
      fakeIpDetected: verdict === 'fake_ip',
      cidr: FAKE_IP_CIDR,
      tunHint: Boolean(det && det.tunHint),
      partial: Boolean(det && det.partial),
      canGrant: verdict === 'fake_ip' && !(d.allowed === true && d.trustFakeIp === true),
      shortFingerprint: d.fingerprintDigest ? shortDigest(d.fingerprintDigest) : null,
      expiresAt: d.record && Number.isFinite(d.record.expiresAt) ? new Date(d.record.expiresAt).toISOString() : null,
      statusText: formatTrustStatus(d),
      scopeNotice: TUN_TRUST_SCOPE_NOTICE,
      checkedAt: (det && det.checkedAt) || new Date().toISOString(),
    };
  }

  async function evaluateTunTrust() {
    // W3 契约①：每次重新 evaluate，绝不把上次 decision 当作长期授权缓存
    const decision = await tunTrustGate.evaluate();
    return {
      decision,
      publicStatus: sanitizeTunDecisionForUi(decision),
    };
  }

  async function grantTunTrust({ confirm } = {}) {
    const decision = await tunTrustStore.grantAndPersist({ confirm });
    return {
      decision,
      publicStatus: sanitizeTunDecisionForUi(decision),
    };
  }

  function revokeTunTrust(reason = TUN_REASONS.REVOKED) {
    tunTrustStore.revokeAndClear(reason);
    return { revoked: true, reason };
  }

  async function getSandboxConfirmStatus({
    baselineDir = null,
    requestedTestCommand = null,
    acpEnabled = false,
    sessionStore = null,
    cliVersion = null,
    protocolVersion = ACP_PROTOCOL_VERSION,
  } = {}) {
    const cliBin = typeof binFinder === 'function' ? binFinder() : null;
    const { publicStatus: tun } = await evaluateTunTrust();
    const baselineTestPlan = baselineDir
      ? expandBaselineTestCommand({ baselineDir, requestedCommand: requestedTestCommand })
      : null;
    const probedVer = typeof cliVersion === 'string' && cliVersion.trim() ? cliVersion.trim() : null;
    const admission = !probedVer
      ? { admitted: false, capability: null, evidenceRef: null, meta: null, reason: 'CLI_VERSION_UNPROBED' }
      : (sessionStore && typeof sessionStore.resolveAdmission === 'function'
          ? sessionStore.resolveAdmission({ cliVersion: probedVer, protocolVersion })
          : {
              admitted: probedVer === QODER_1_1_96_ADMISSION.cliVersion && protocolVersion === QODER_1_1_96_ADMISSION.protocolVersion,
              capability: probedVer === QODER_1_1_96_ADMISSION.cliVersion ? QODER_1_1_96_ADMISSION.capability : null,
              evidenceRef: probedVer === QODER_1_1_96_ADMISSION.cliVersion ? QODER_1_1_96_ADMISSION.evidenceRef : null,
              meta: probedVer === QODER_1_1_96_ADMISSION.cliVersion ? QODER_1_1_96_ADMISSION.meta : null,
            });

    return {
      cliAvailable: Boolean(cliBin),
      sandboxSummary:
        'Seatbelt (deny default) · qoder-product.sb · 仅读写 app 私有 0700 副本根 · ulimit + 墙钟限时 · 停止后冻结 0500/0400 只读暂存 · 权限参数锁死（禁 Bash/Web/MCP）',
      networkSummary: `域代理白名单仅放行 ${DEFAULT_QODER_DOMAINS.join(' / ')} (443) · requireAuth 强制开启（日志脱敏）· 孤儿进程清空前端口保持拒绝`,
      proxyConstraint: PROXY_PRE_ESTABLISH_FIN_CONSTRAINT,
      tun,
      tunTrustScopeNotice: TUN_TRUST_SCOPE_NOTICE,
      baselineTestPlan: baselineTestPlan
        ? {
            ok: Boolean(baselineTestPlan.ok),
            raw: baselineTestPlan.raw || null,
            originalCommand: baselineTestPlan.originalCommand || null,
            expanded: Boolean(baselineTestPlan.expanded),
            error: baselineTestPlan.error || null,
            detail: baselineTestPlan.detail || null,
          }
        : null,
      dependencyPolicy: DEPENDENCY_POLICY,
      residualRisk: RESIDUAL_RISK_TEXT,
      askSupport: 'unsupported',
      askSupportNotice: ACP_ASK_SUPPORT_NOTICE,
      acp: {
        enabled: Boolean(acpEnabled),
        mcpServers: [],
        askSupport: 'unsupported',
        askSupportNotice: ACP_ASK_SUPPORT_NOTICE,
        permissionMode: 'accept_edits',
        allowedTools: [...ALLOWED_WRITER_TOOLS],
        permissionPolicy: 'PROJECT_DIR_ONLY_ALLOW_ONCE',
        admission,
      },
    };
  }

  async function runSandboxedAcpWriteAndFreeze(opts = {}) {
    const {
      runId,
      round = 1,
      taskId = 'task-1',
      attempt = 1,
      binding,
      instruction,
      acceptanceIds = [],
      depConclusions = [],
      model = DEFAULT_MODEL,
      allowedDomains = [...DEFAULT_QODER_DOMAINS],
      limits = {},
      signal = null,
      sessionStore: externalStore = null,
      sessionKey: externalKey = null,
      sessionScope: externalScope = null,
      cwdIdentity = null,
      cliVersion: declaredCliVersion = null,
      callId: requestedCallId = null,
      capabilityEvidenceVersion = 'r9-p6b-v1',
      lastCheckpointId = null,
      previousFrozenStaging = null,
      fallbackToSingleShot = false,
      mcpServers = [],
      enableAskA1 = false,
      askOptions = null,
    } = opts;

    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      return {
        ok: false,
        error: 'ACP_MCP_NOT_ALLOWED_IN_L6A',
        detail: 'L6a 暂不接入反问 MCP，mcpServers 必须为空数组。',
        stages: [],
        frozen: null,
      };
    }

    const cliBin = typeof binFinder === 'function' ? binFinder() : null;
    if (!cliBin) {
      return {
        ok: false,
        error: ErrorCode.CLI_NOT_FOUND,
        detail: '找不到 Qoder CLI（qoderclicn），无法启动 Qoder ACP 写手。',
        stages: [],
        frozen: null,
      };
    }

    const layout = ensureSandboxAppDataLayout(appDataRootRaw);
    const safeRunTag = `${String(runId || 'run').replace(/[^A-Za-z0-9._-]/g, '_')}-r${round}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 48);
    const baselineDir = path.join(layout.baselinesRoot, safeRunTag);
    const sandboxTmp = path.join(layout.sandboxTmpRoot, safeRunTag);

    const ownStore = !externalStore;
    const store = externalStore || openSessionStore({ rootDir: ensurePrivateDir(path.join(layout.appDataRoot, 'harness-sessions')) });
    if (ownStore) registerDefaultQoderAdmissions(store);

    const sessionKey = resolveWriterSessionKey(binding, externalKey);
    const { keyId } = makeSessionKey(sessionKey);
    const copyDir = path.join(layout.copiesRoot, keyId);
    const scope = externalScope || {
      spaceId: sessionKey.spaceId,
      bindingEpoch: sessionKey.bindingEpoch,
      runId: String(runId || safeRunTag),
      round: Number.isSafeInteger(round) && round >= 1 ? round : 1,
      taskId: String(taskId || 'task-1'),
      attempt: Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1,
    };
    const effectiveCwdIdentity = cwdIdentity || (binding && (binding.projectId || binding.realPath)) || copyDir;

    const stages = [];
    let handle = null;
    let askServer = null;
    let client = null;
    let frozen = null;
    let stopResult = null;
    let sanitizedLogs = null;
    let tunPublic = null;
    let observedCliVersion = null;
    let cleaned = false;
    let promptDispatched = false;
    let launchStarted = false;
    let stopPromise = null;
    let activeCallId = null;
    let pendingCallSettled = false;
    let currentSessionId = null;
    let aborted = false;
    let onAbort = null;
    let abortDetached = false;
    let writerCopy = null;

    const activeMcpTokens = () => (askServer ? [askServer.getAuthToken()] : []);

    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      if (signal && onAbort && !abortDetached) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
        abortDetached = true;
      }
      if (client) {
        try { client.close(); } catch (_) {}
        client = null;
      }
      if (handle) {
        try {
          const disposed = await launcher.dispose(handle, { cleanupStaging: true });
          if (disposed?.disposed === false) {
            cleaned = false;
            return;
          }
        } catch (_) {
          if (launchStarted && !stopResult?.orphanCheckPassed) {
            cleaned = false;
            return;
          }
        }
      } else {
        if (askServer) {
          try { await askServer.close({ force: true }); } catch (_) {}
          askServer = null;
        }
        if (frozen && frozen.stagingDir) {
          cleanupReadOnlyStagingDir(frozen.stagingDir);
        }
      }
      writerCopy?.release();
      for (const dir of [baselineDir, sandboxTmp]) {
        try { cleanupReadOnlyStagingDir(dir); } catch (_) {}
      }
      if (ownStore) {
        try { store.close(); } catch (_) {}
      }
    };

    const stopAndRecordOnce = async () => {
      if (!handle || !launchStarted) return stopResult;
      if (!stopPromise) {
        stopPromise = (async () => {
          stopResult = await launcher.stopAndWait(handle);
          if (store.readRecord({ key: sessionKey })) {
            try { store.recordStop({ key: sessionKey, stop: stopResult }); } catch (_) {}
          }
          try {
            sanitizedLogs = launcher.readSanitizedLogs(handle);
          } catch (_) {
            sanitizedLogs = { files: [], skippedSymlinks: [] };
          }
          return stopResult;
        })();
      }
      return stopPromise;
    };

    const finalizeAbnormalExit = async ({ reason = 'ABNORMAL_EXIT', errorCode = ErrorCode.CLI_FAILED, errorDetail = '' } = {}) => {
      if (signal && onAbort && !abortDetached) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
        abortDetached = true;
      }
      if (client) {
        try { client.close(); } catch (_) {}
        client = null;
      }
      if (handle && launchStarted) {
        try { await stopAndRecordOnce(); } catch (_) {}
      }
      if (activeCallId && !pendingCallSettled) {
        try {
          store.settlePendingCall({
            key: sessionKey,
            callId: activeCallId,
            quality: 'unknown',
            amount: null,
            unit: null,
          });
          pendingCallSettled = true;
        } catch (_) {}
      }
      if (stopResult && stopResult.orphanCheckPassed === false) {
        // 已持久化的孤儿标记接管门禁，让后续派工能复核。迟到 cleanup 不再动固定副本。
        if (store.readRecord({ key: sessionKey })?.restartBlocked === 'ORPHANS_REMAINING') {
          writerCopy?.release({ keepCopy: true });
        }
        return {
          ok: false,
          error: 'ORPHANS_REMAINING',
          detail: `ACP 写手退出后仍有未清理孤儿进程（PID: ${(stopResult.orphanPids || []).join(', ')}），禁止冻结或清除端口保护。`,
          callId: activeCallId,
          observedCliVersion,
          sessionInvalidated: false,
          stages,
          tunDecision: tunPublic,
          stopResult,
          sanitizedLogs,
          frozen: null,
          cleanup,
        };
      }
      let sessionInvalidated = false;
      const recNow = store.readRecord({ key: sessionKey });
      if (recNow && recNow.state === 'open') {
        store.invalidate({ key: sessionKey, reason });
        sessionInvalidated = true;
      }
      await cleanup();
      return {
        ok: false,
        error: errorCode,
        detail: errorDetail,
        callId: activeCallId,
        observedCliVersion,
        sessionInvalidated,
        invalidationReason: sessionInvalidated ? reason : null,
        stages,
        tunDecision: tunPublic,
        stopResult,
        sanitizedLogs,
        frozen: null,
      };
    };

    const VERSION_GATE_ERRORS = new Set([
      'PROBE_CLI_VERSION_MISSING',
      'CLI_VERSION_MISMATCH',
      'CLI_VERSION_NOT_ADMITTED',
      'ACP_VERSION_MISMATCH',
    ]);

    const runRecoveryOrphanScan = async (rec) => {
      const proc = rec && rec.cliProcess && typeof rec.cliProcess === 'object' ? rec.cliProcess : {};
      const recOrphans = rec && Array.isArray(rec.orphanPids) ? rec.orphanPids.slice() : [];
      const scanArgs = {
        pgid: Number.isSafeInteger(proc.pgid) && proc.pgid > 0 ? proc.pgid : 0,
        pid: Number.isSafeInteger(proc.pid) && proc.pid > 0 ? proc.pid : 0,
        orphanPids: recOrphans,
        sandboxHome: layout.sandboxHome,
        matchTokens: [layout.sandboxHome],
      };
      let found;
      try {
        found = await recoveryProcessScanner(scanArgs);
      } catch (_) {
        return { passed: false, orphanPids: recOrphans.length ? recOrphans : [-1] };
      }
      if (!Array.isArray(found) || found.length > 0) {
        return {
          passed: false,
          orphanPids: Array.isArray(found) && found.length ? found : (recOrphans.length ? recOrphans : [-1]),
        };
      }
      if (recoveryProcessScanner === scanOrphanProcesses && recOrphans.length > 0) {
        const refStart = rec && rec.lastStop && Number.isFinite(rec.lastStop.at) ? rec.lastStop.at : proc.startedAt;
        const stillAlive = [];
        for (const opid of recOrphans) {
          if (Number.isSafeInteger(opid) && opid > 0 && await isProcessAliveFn({ pid: opid, startedAt: refStart })) {
            stillAlive.push(opid);
          }
        }
        if (stillAlive.length > 0) {
          return { passed: false, orphanPids: stillAlive };
        }
      }
      return { passed: true, orphanPids: [] };
    };

    try {
      try {
        writerCopy = acquireWriterCopy(layout, keyId, copyDir, recoveryProcessScanner);
      } catch (err) {
        await cleanup();
        return { ok: false, error: err.code, detail: sanitizeErrorDetail(err.message), stages, frozen: null };
      }
      // R2-P2-2 (b)：派工入口遇到孤儿未清封锁的记录，先重新执行一次孤儿扫描，已清空即调 clearRestartBlock 解锁。
      for (const rec of store.listRecords()) {
        if (
          rec.spaceId !== sessionKey.spaceId
          || rec.memberId !== sessionKey.memberId
          || rec.role !== sessionKey.role
          || rec.restartBlocked !== 'ORPHANS_REMAINING'
        ) {
          continue;
        }
        const rescan = await runRecoveryOrphanScan(rec);
        if (rescan.passed) {
          store.clearRestartBlock({
            key: {
              spaceId: rec.spaceId,
              bindingEpoch: rec.bindingEpoch,
              bindingIdentity: rec.bindingIdentity,
              memberId: rec.memberId,
              role: rec.role,
              verifiedFamily: rec.verifiedFamily,
            },
            scanPassed: true,
          });
        }
      }

      const dispatchGate = store.isDispatchAllowed({
        spaceId: sessionKey.spaceId,
        memberId: sessionKey.memberId,
        role: sessionKey.role,
      });
      if (!dispatchGate.allowed) {
        await cleanup();
        return {
          ok: false,
          error: dispatchGate.reason === 'ORPHANS_REMAINING' ? 'RESTART_BLOCKED_ORPHANS' : 'DISPATCH_BLOCKED',
          detail: `当前会话门禁拒绝启动：${dispatchGate.reason}`,
          stages,
          frozen: null,
        };
      }

      // R2-P2-2 (a)：派工入口遇到残留 open 记录（如宿主被强杀/崩溃），核验原 CLI 进程已死且通过孤儿扫描后自动结算并隔离旧记录。
      let existingRec = store.readRecord({ key: sessionKey });
      if (existingRec && existingRec.state === 'open') {
        const proc = existingRec.cliProcess;
        if (
          proc
          && Number.isSafeInteger(proc.pid) && proc.pid > 0
          && Number.isFinite(proc.startedAt) && proc.startedAt > 0
        ) {
          const alive = await isProcessAliveFn({ pid: proc.pid, startedAt: proc.startedAt });
          if (!alive) {
            const staleScan = await runRecoveryOrphanScan(existingRec);
            if (!staleScan.passed) {
              store.recordStop({
                key: sessionKey,
                stop: {
                  stopped: false,
                  orphanCheckPassed: false,
                  orphanPids: staleScan.orphanPids,
                  portHeld: false,
                },
              });
              await cleanup();
              return {
                ok: false,
                error: 'RESTART_BLOCKED_ORPHANS',
                detail: `检测到残留 open 会话且仍有孤儿进程（PID: ${(staleScan.orphanPids || []).join(', ')}），拒绝启动。`,
                stages,
                frozen: null,
              };
            }
            for (const call of existingRec.pendingCalls || []) {
              if (call.quality === null || call.quality === undefined) {
                store.settlePendingCall({
                  key: sessionKey,
                  callId: call.callId,
                  quality: 'unknown',
                  amount: null,
                  unit: null,
                });
              }
            }
            store.invalidate({ key: sessionKey, reason: 'STALE_OPEN_RECOVERED' });
            existingRec = store.readRecord({ key: sessionKey });
          }
        }
      }

      if (existingRec && existingRec.state === 'open') {
        await cleanup();
        return {
          ok: false,
          error: 'SESSION_STILL_OPEN',
          detail: `会话仍处于打开状态 (${existingRec.keyId})，拒绝并发启动。`,
          stages,
          frozen: null,
        };
      }
      if (requestedCallId && existingRec && Array.isArray(existingRec.pendingCalls)
        && existingRec.pendingCalls.some((c) => c.callId === requestedCallId)) {
        try {
          store.checkResend({ key: sessionKey, callId: requestedCallId });
        } catch (resendErr) {
          await cleanup();
          return {
            ok: false,
            error: (resendErr && resendErr.code) || 'RESEND_FORBIDDEN',
            detail: (resendErr && resendErr.message) || '用量未知或未结算调用禁止重发旧 prompt。',
            callId: requestedCallId,
            stages,
            frozen: null,
          };
        }
      }

      // 基线始终从已验收真实目录拷贝；若传入上一轮冻结暂存且孤儿已清，则从只读冻结暂存重建副本
      await writerCopy.reset();
      ensurePrivateDir(sandboxTmp);
      const copied = copyAcceptedBaselineToSandbox({ binding, baselineDir, copyDir });
      if (!copied.ok) {
        await cleanup();
        return {
          ok: false,
          error: copied.error || 'BASELINE_COPY_FAILED',
          detail: copied.detail || '创建沙盒项目副本失败。',
          stages,
          frozen: null,
        };
      }
      let rebuiltFromFrozen = false;
      if (previousFrozenStaging) {
        store.rebuildCopyAfterOrphanCheck({
          key: sessionKey,
          frozenStaging: previousFrozenStaging,
          targetDir: copyDir,
          discardExisting: true,
        });
        rebuiltFromFrozen = true;
      }

      const tunDecision = await tunTrustGate.evaluate();
      tunPublic = sanitizeTunDecisionForUi(tunDecision);
      const realHome = resolveRealHome();

      let hostMcpServers = [];
      if (enableAskA1) {
        const earlyAdmission = store.resolveAdmission({
          cliVersion: declaredCliVersion || QODER_1_1_96_ADMISSION.cliVersion,
          protocolVersion: ACP_PROTOCOL_VERSION,
        });
        if (!earlyAdmission || !earlyAdmission.admitted || !earlyAdmission.meta || earlyAdmission.meta.askSupported !== true) {
          await cleanup();
          return {
            ok: false,
            error: 'ASK_A1_NOT_ADMITTED',
            detail: '当前 CLI 版本准入记录未批准 A1 反问能力（meta.askSupported !== true），保持方案 C 且绝不放行。',
            stages,
            tunDecision: tunPublic,
            frozen: null,
          };
        }
        const askOpts = askOptions && typeof askOptions === 'object' ? askOptions : {};
        askServer = createMemberAskServer({
          scope: { ...scope, memberId: sessionKey.memberId },
          memberQuestions: askOpts.memberQuestions || null,
          registerQuestion: askOpts.registerQuestion || null,
          onQuestionRegistered: askOpts.onQuestionRegistered || null,
          isScopeActive: askOpts.isScopeActive || null,
          requireOrphanScanBeforeClose: true,
        });
        await askServer.listen();
        hostMcpServers = [askServer.buildAcpMcpServerConfig()];
      }

      const baseSpec = {
        realHome,
        appDataRoot: layout.appDataRoot,
        copiesRoot: layout.copiesRoot,
        projectDir: copyDir,
        sandboxHome: layout.sandboxHome,
        sandboxTmp,
        stagingRoot: layout.stagingRoot,
        cliBin,
        mode: 'acp',
        permissionMode: 'accept_edits',
        model,
        allowedDomains,
        limits,
        ...(askServer ? { askServer } : {}),
      };
      const spec = applyTrustToLauncherSpec(baseSpec, tunDecision);

      stages.push('launcher');
      handle = await launcher.prepare(spec);
      const probeRes = await launcher.probe(handle);
      if (!probeRes || probeRes.ok !== true) {
        await cleanup();
        return {
          ok: false,
          error: (probeRes && probeRes.reason) || 'PROBE_FAILED',
          detail: `Qoder ACP 沙盒启动前自检未通过（${(probeRes && probeRes.reason) || 'PROBE_FAILED'}），已拒绝启动。`,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      observedCliVersion =
        probeRes.checks && typeof probeRes.checks.cliVersion === 'string' && probeRes.checks.cliVersion.trim()
          ? probeRes.checks.cliVersion.trim()
          : '';
      if (!observedCliVersion) {
        await cleanup();
        return {
          ok: false,
          error: 'PROBE_CLI_VERSION_MISSING',
          detail: 'launcher.probe 未返回实测 CLI 版本，已拒绝启动 ACP。',
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      const expect = {
        bindingEpoch: sessionKey.bindingEpoch,
        bindingIdentity: sessionKey.bindingIdentity,
        verifiedFamily: sessionKey.verifiedFamily,
        cliVersion: observedCliVersion,
        protocolVersion: ACP_PROTOCOL_VERSION,
        capabilityEvidenceVersion,
        cwdIdentity: effectiveCwdIdentity,
        lastCheckpointId,
      };

      // 先以探针实测版本做会话加载核对（若 CLI 版本较已封存记录发生变化，立即隔离旧索引并落 session.invalidated）
      const decision = store.loadDecision({ key: sessionKey, expect });

      if (declaredCliVersion !== null && declaredCliVersion !== undefined && String(declaredCliVersion).trim() !== observedCliVersion) {
        await cleanup();
        return {
          ok: false,
          error: 'CLI_VERSION_MISMATCH',
          detail: `调用方声明版本 (${declaredCliVersion}) 与探针实测版本 (${observedCliVersion}) 不一致，已拒绝启动。`,
          observedCliVersion,
          declaredCliVersion,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      const preLaunchAdmission = store.resolveAdmission({
        cliVersion: observedCliVersion,
        protocolVersion: ACP_PROTOCOL_VERSION,
      });
      if (!preLaunchAdmission || !preLaunchAdmission.admitted) {
        await cleanup();
        return {
          ok: false,
          error: 'CLI_VERSION_NOT_ADMITTED',
          detail: `探针实测版本 ${observedCliVersion} (protocol=${ACP_PROTOCOL_VERSION}) 未命中已登记准入记录，已拒绝启动。`,
          observedCliVersion,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }
      if (enableAskA1 && (!preLaunchAdmission.meta || preLaunchAdmission.meta.askSupported !== true)) {
        await cleanup();
        return {
          ok: false,
          error: 'ASK_A1_NOT_ADMITTED',
          detail: `探针实测版本 ${observedCliVersion} 未取得 A1 反问准入（meta.askSupported !== true），已拒绝启动。`,
          observedCliVersion,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      // 准备 SANDBOX_HOME 会话子目录（仅 projects / tasks）：续接时恢复，新开时清空防串项目
      const sandboxQoderDir = path.join(layout.sandboxHome, '.qoder-cn');
      if (decision.mode === 'acp-resume' && decision.record && decision.record.sessionDataDir) {
        syncQoderSessionDirs({ srcDir: decision.record.sessionDataDir, dstDir: sandboxQoderDir, cleanDst: true });
      } else {
        syncQoderSessionDirs({ srcDir: path.join(layout.appDataRoot, '__empty__'), dstDir: sandboxQoderDir, cleanDst: true });
      }

      if (signal && signal.aborted) {
        await cleanup();
        return {
          ok: false,
          error: ErrorCode.CANCELLED,
          detail: '启动前已取消。',
          observedCliVersion,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      stages.push('writer');
      const runHandle = await launcher.launch(handle);
      const cliStartedAt = Date.now();
      const cliProcess = {
        pid: Number.isSafeInteger(runHandle && runHandle.pid) && runHandle.pid > 0 ? runHandle.pid : null,
        pgid: Number.isSafeInteger(runHandle && runHandle.pid) && runHandle.pid > 0 ? runHandle.pid : null,
        startedAt: cliStartedAt,
      };
      launchStarted = true;
      onAbort = () => {
        aborted = true;
        if (client && currentSessionId) {
          try { client.cancel({ sessionId: currentSessionId }); } catch (_) {}
        }
        if (client) {
          try { client.close(); } catch (_) {}
        }
        stopAndRecordOnce().catch(() => {});
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      client = createAcpClient({
        transport: createStdioTransport(runHandle.child),
        allowStdioMcp: false,
        permissionPolicy: {
          projectDir: copyDir,
          allowedTools: [...ALLOWED_WRITER_TOOLS],
          forbiddenRoots: [
            layout.sandboxHome,
            realHome,
            path.join(realHome, '.qoder-cn', '.auth'),
          ],
        },
      });

      const sessionDataDir = (decision.record && decision.record.sessionDataDir) || store.sessionDirFor(sessionKey);
      let sessionRes;
      try {
        const initInfo = await client.initialize({ clientName: 'my-agent-qoder-acp', clientVersion: '1.0.0' });
        if (initInfo && typeof initInfo.version === 'string' && initInfo.version.trim() && initInfo.version.trim() !== observedCliVersion) {
          throw makeError(
            `ACP initialize 返回版本 (${initInfo.version}) 与探针实测版本 (${observedCliVersion}) 不一致`,
            'ACP_VERSION_MISMATCH'
          );
        }
        sessionRes = await openWriterSession({
          store,
          client,
          key: sessionKey,
          scope,
          expect,
          cli: { bin: cliBin, version: observedCliVersion, protocolVersion: ACP_PROTOCOL_VERSION },
          cliProcess,
          cwd: copyDir,
          mcpServers: hostMcpServers,
          sessionDataDir,
        });
        currentSessionId = sessionRes.sessionId;
      } catch (handshakeErr) {
        if (signal && onAbort && !abortDetached) {
          signal.removeEventListener('abort', onAbort);
          abortDetached = true;
        }
        if (client) {
          try { client.close(); } catch (_) {}
          client = null;
        }
        await stopAndRecordOnce();
        if (stopResult && !stopResult.orphanCheckPassed) {
          return await finalizeAbnormalExit({ reason: 'ORPHANS_REMAINING' });
        }
        if (VERSION_GATE_ERRORS.has(handshakeErr && handshakeErr.code)) {
          return await finalizeAbnormalExit({
            reason: handshakeErr.code,
            errorCode: handshakeErr.code,
            errorDetail: sanitizeErrorDetail(redactProxyCredentials(handshakeErr.message || String(handshakeErr), [], { mcpTokens: activeMcpTokens() })),
          });
        }
        if (fallbackToSingleShot && !promptDispatched && !aborted) {
          const recMid = store.readRecord({ key: sessionKey });
          if (recMid && recMid.state === 'open') {
            store.invalidate({ key: sessionKey, reason: 'ACP_HANDSHAKE_FAILED' });
          }
          await cleanup();
          const fbRes = await runSandboxedWriteAndFreeze({
            ...opts,
            transportMode: 'print',
            fallbackToSingleShot: false,
          });
          return {
            ...fbRes,
            fallbackUsed: true,
            fallbackReason: handshakeErr.code || handshakeErr.message || 'ACP_HANDSHAKE_FAILED',
          };
        }
        return await finalizeAbnormalExit({
          reason: aborted ? 'RUN_CANCELLED' : 'ACP_HANDSHAKE_FAILED',
          errorCode: aborted ? ErrorCode.CANCELLED : ((handshakeErr && handshakeErr.code) || ErrorCode.CLI_FAILED),
          errorDetail: sanitizeErrorDetail(redactProxyCredentials((handshakeErr && handshakeErr.message) || String(handshakeErr), [], { mcpTokens: activeMcpTokens() })),
        });
      }

      // prompt 前二次门禁：再次交叉核对 ACP agentInfo.version 与已登记准入记录，失配 fail-closed 绝不发 prompt
      const agentNow = client.agent;
      if (agentNow && typeof agentNow.version === 'string' && agentNow.version.trim() && agentNow.version.trim() !== observedCliVersion) {
        return await finalizeAbnormalExit({
          reason: 'ACP_VERSION_MISMATCH',
          errorCode: 'ACP_VERSION_MISMATCH',
          errorDetail: `prompt 前核对 ACP agentInfo.version (${agentNow.version}) 与探针版本 (${observedCliVersion}) 不一致`,
        });
      }
      const promptAdmission = store.resolveAdmission({
        cliVersion: observedCliVersion,
        protocolVersion: ACP_PROTOCOL_VERSION,
      });
      if (!promptAdmission || !promptAdmission.admitted) {
        return await finalizeAbnormalExit({
          reason: 'CLI_VERSION_NOT_ADMITTED',
          errorCode: 'CLI_VERSION_NOT_ADMITTED',
          errorDetail: `prompt 前核对 CLI 版本 ${observedCliVersion} 未命中已登记准入记录，已拒绝发送 prompt`,
        });
      }
      if (askServer) {
        if (!promptAdmission.meta || promptAdmission.meta.askSupported !== true) {
          return await finalizeAbnormalExit({
            reason: 'ASK_A1_NOT_ADMITTED',
            errorCode: 'ASK_A1_NOT_ADMITTED',
            errorDetail: 'prompt 前核对准入记录未批准 A1 反问能力，已拒绝发送 prompt',
          });
        }
        try {
          const checked = assertMcpSurface(hostMcpServers, { allowStdio: false });
          if (checked.length !== 1 || checked[0].headers[0].value !== `Bearer ${askServer.getAuthToken()}`) {
            throw makeError('MCP 配置或令牌不符', 'MCP_TOKEN_MISMATCH');
          }
        } catch (surfErr) {
          return await finalizeAbnormalExit({
            reason: (surfErr && surfErr.code) || 'MCP_SURFACE_VIOLATION',
            errorCode: (surfErr && surfErr.code) || 'MCP_SURFACE_VIOLATION',
            errorDetail: sanitizeErrorDetail(redactProxyCredentials((surfErr && surfErr.message) || 'MCP 配置校验失败', [], { mcpTokens: activeMcpTokens() })),
          });
        }
        const ctrs = askServer.getCounters();
        if (ctrs.auth_failed > 0) {
          return await finalizeAbnormalExit({
            reason: 'MCP_TOKEN_MISMATCH',
            errorCode: 'MCP_TOKEN_MISMATCH',
            errorDetail: 'MCP 握手期间发生令牌认证失败，已拒绝发送 prompt',
          });
        }
        if (ctrs.tool_rejected > 0) {
          return await finalizeAbnormalExit({
            reason: 'MCP_SURFACE_VIOLATION',
            errorCode: 'MCP_SURFACE_VIOLATION',
            errorDetail: '检测到非白名单 MCP 工具调用，已拒绝发送 prompt',
          });
        }
        const handshakeMode = (askOptions && askOptions.handshakeMode) || 'eager';
        if (handshakeMode !== 'eager') {
          return await finalizeAbnormalExit({
            reason: 'UNSUPPORTED_HANDSHAKE_MODE',
            errorCode: 'UNSUPPORTED_HANDSHAKE_MODE',
            errorDetail: `不支持的 MCP 握手模式: ${String(handshakeMode)}`,
          });
        }
        const handshakeWaitMs = (askOptions && Number.isFinite(askOptions.handshakeWaitMs))
          ? askOptions.handshakeWaitMs
          : 2000;
        const deadlineMs = Date.now() + handshakeWaitMs;
        while (!askServer.getHandshakeState().handshakeCompleted && Date.now() < deadlineMs) {
          if (askServer.getCounters().auth_failed > 0) {
            return await finalizeAbnormalExit({
              reason: 'MCP_TOKEN_MISMATCH',
              errorCode: 'MCP_TOKEN_MISMATCH',
              errorDetail: 'MCP 握手期间发生令牌认证失败，已拒绝发送 prompt',
            });
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        if (!askServer.getHandshakeState().handshakeCompleted) {
          return await finalizeAbnormalExit({
            reason: 'MCP_HANDSHAKE_MISSING',
            errorCode: 'MCP_HANDSHAKE_MISSING',
            errorDetail: '在发送 prompt 前未收到合法的 my_agent MCP 握手（initialize + tools/list）',
          });
        }
      }

      activeCallId = requestedCallId || `acp-${safeRunTag}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 64);
      store.notePendingCall({ key: sessionKey, callId: activeCallId, purpose: 'prompt' });
      const promptInput = buildWriterPrompt({ instruction, acceptanceIds, depConclusions });
      let promptRes;
      try {
        promptDispatched = true;
        promptRes = await client.prompt({ sessionId: sessionRes.sessionId, text: promptInput });
      } catch (promptErr) {
        const cancelledDuringPrompt = Boolean(aborted || (signal && signal.aborted));
        return await finalizeAbnormalExit({
          reason: cancelledDuringPrompt ? 'RUN_CANCELLED' : 'PROMPT_FAILED',
          errorCode: cancelledDuringPrompt ? ErrorCode.CANCELLED : ((promptErr && promptErr.code) || ErrorCode.CLI_FAILED),
          errorDetail: cancelledDuringPrompt
            ? 'Qoder ACP 写手已取消。'
            : sanitizeErrorDetail(redactProxyCredentials((promptErr && promptErr.message) || String(promptErr), [], { mcpTokens: activeMcpTokens() })),
        });
      } finally {
        if (signal && onAbort && !abortDetached) {
          try { signal.removeEventListener('abort', onAbort); } catch (_) {}
          abortDetached = true;
        }
      }

      store.settlePendingCall({
        key: sessionKey,
        callId: activeCallId,
        quality: promptRes.usageQuality,
        amount: null,
        unit: null,
      });
      pendingCallSettled = true;

      const clientStats = client.stats();
      const permissionDecisions = client.permissionDecisions();
      client.close();
      client = null;

      await stopAndRecordOnce();

      if (!stopResult.orphanCheckPassed) {
        return await finalizeAbnormalExit({
          reason: 'ORPHANS_REMAINING',
          errorCode: 'ORPHANS_REMAINING',
          errorDetail: `ACP 写手退出后仍有未清理孤儿进程（PID: ${(stopResult.orphanPids || []).join(', ')}），禁止冻结/发布。`,
        });
      }

      if (aborted || (signal && signal.aborted) || promptRes.cancelled) {
        return await finalizeAbnormalExit({
          reason: 'RUN_CANCELLED',
          errorCode: ErrorCode.CANCELLED,
          errorDetail: 'Qoder ACP 写手已取消。',
        });
      }

      // 将 SANDBOX_HOME/.qoder-cn/{projects,tasks} 回写到受保护会话目录并先扫令牌脱敏后再算散列封存
      let sealedRecord;
      try {
        syncQoderSessionDirs({ srcDir: sandboxQoderDir, dstDir: sessionDataDir, cleanDst: true });
        sealedRecord = store.sealSession({
          key: sessionKey,
          sessionDataDir,
          redactTokens: askServer ? [askServer.getAuthToken()] : [],
        });
      } catch (sealErr) {
        return await finalizeAbnormalExit({
          reason: 'SEAL_FAILED',
          errorCode: (sealErr && sealErr.code) || ErrorCode.CLI_FAILED,
          errorDetail: sanitizeErrorDetail(redactProxyCredentials((sealErr && sealErr.message) || String(sealErr), [], { mcpTokens: activeMcpTokens() })),
        });
      }

      stages.push('freeze');
      frozen = await launcher.freeze(handle);
      const verify = verifyFrozenStaging(frozen);
      if (!verify.ok) {
        return await finalizeAbnormalExit({
          reason: 'SEAL_FAILED',
          errorCode: 'FROZEN_STAGING_INVALID',
          errorDetail: `冻结暂存复验失败：${verify.reason}`,
        });
      }

      writerCopy.release();
      const text = extractAcpUpdatesText(promptRes.updates);
      return {
        ok: true,
        transportMode: 'acp',
        fallbackUsed: false,
        callId: activeCallId,
        observedCliVersion,
        askSupport: 'unsupported',
        askSupportNotice: ACP_ASK_SUPPORT_NOTICE,
        sessionId: sessionRes.sessionId,
        sessionMode: sessionRes.mode,
        sessionDecisionReason: decision.reason,
        sessionFallbackReason: sessionRes.fallbackReason,
        sessionLoadFailure: sessionRes.loadFailure ? {
          code: /^[A-Z][A-Z0-9_]{0,63}$/.test(sessionRes.loadFailure.code) ? sessionRes.loadFailure.code : 'LOAD_FAILED',
        } : null,
        rebuiltFromFrozen,
        sealedSessionRecord: sealedRecord,
        permissionSummary: {
          requests: clientStats.permissionRequests,
          granted: clientStats.permissionGranted,
          denied: clientStats.permissionDenied,
          decisions: permissionDecisions,
        },
        stages,
        handle,
        baselineDir,
        copyDir,
        appDataRoot: layout.appDataRoot,
        stagingRoot: layout.stagingRoot,
        sandboxTmp,
        frozen,
        tunDecision: tunPublic,
        stopResult,
        sanitizedLogs,
        usage: promptRes.usage,
        usageQuality: promptRes.usageQuality,
        text,
        evaluateGate: (gateOpts = {}) =>
          evaluateFrozenCandidateWithBaseline({
            baselineDir,
            frozenDir: frozen.stagingDir,
            appDataRoot: layout.appDataRoot,
            stagingRoot: layout.stagingRoot,
            sandboxTmp,
            nodeBin: nodeBinOverride,
            npmBin: npmBinOverride,
            evaluateCandidateFn,
            runGateTestsFn,
            spawnFn: gateSpawnFn,
            sandboxExecPath: gateSandboxExecPath,
            ...gateOpts,
          }),
        cleanup,
      };
    } catch (err) {
      const code = (err && err.code) || ErrorCode.CLI_FAILED;
      return await finalizeAbnormalExit({
        reason: aborted ? 'RUN_CANCELLED' : 'ABNORMAL_EXIT',
        errorCode: code,
        errorDetail: sanitizeErrorDetail(redactProxyCredentials((err && err.message) || String(err), [], { mcpTokens: activeMcpTokens() })),
      });
    }
  }

  // 执行步骤 1b–4：拷贝已验收基线到隔离副本 → 实时 TUN 评估 → launcher prepare/probe/launch →
  // 写手执行 → stopAndWait（撤销代理+孤儿扫描）→ freeze（只读暂存）+ 完整性复验。
  async function runSandboxedWriteAndFreeze({
    runId,
    round = 1,
    binding,
    instruction,
    acceptanceIds = [],
    depConclusions = [],
    model = DEFAULT_MODEL,
    allowedDomains = [...DEFAULT_QODER_DOMAINS],
    limits = {},
    signal = null,
    transportMode = 'print',
    ...acpRest
  } = {}) {
    if (transportMode === 'acp') {
      return runSandboxedAcpWriteAndFreeze({
        runId,
        round,
        binding,
        instruction,
        acceptanceIds,
        depConclusions,
        model,
        allowedDomains,
        limits,
        signal,
        ...acpRest,
      });
    }
    const cliBin = typeof binFinder === 'function' ? binFinder() : null;
    if (!cliBin) {
      return {
        ok: false,
        error: ErrorCode.CLI_NOT_FOUND,
        detail: '找不到 Qoder CLI（qoderclicn），无法启动 Qoder 沙盒写手。',
        stages: [],
        frozen: null,
      };
    }

    const layout = ensureSandboxAppDataLayout(appDataRootRaw);
    const safeRunTag = `${String(runId || 'run').replace(/[^A-Za-z0-9._-]/g, '_')}-r${round}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 48);
    const baselineDir = path.join(layout.baselinesRoot, safeRunTag);
    const sessionKey = resolveWriterSessionKey(binding, acpRest.sessionKey);
    const { keyId } = makeSessionKey(sessionKey);
    const copyDir = path.join(layout.copiesRoot, keyId);
    const sandboxTmp = path.join(layout.sandboxTmpRoot, safeRunTag);

    const stages = [];
    let handle = null;
    let frozen = null;
    let stopResult = null;
    let sanitizedLogs = null;
    let cleaned = false;
    let writerCopy = null;

    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      if (handle) {
        try {
          const disposed = await launcher.dispose(handle, { cleanupStaging: true });
          if (disposed?.disposed === false) {
            cleaned = false;
            return;
          }
        } catch (_) {
          if (!stopResult?.orphanCheckPassed) {
            cleaned = false;
            return;
          }
        }
      } else if (frozen && frozen.stagingDir) {
        cleanupReadOnlyStagingDir(frozen.stagingDir);
      }
      writerCopy?.release();
      for (const dir of [baselineDir, sandboxTmp]) {
        try { cleanupReadOnlyStagingDir(dir); } catch (_) {}
      }
    };

    try {
      writerCopy = acquireWriterCopy(layout, keyId, copyDir, recoveryProcessScanner);
      const store = acpRest.sessionStore || openSessionStore({ rootDir: path.join(layout.appDataRoot, 'harness-sessions') });
      try {
        const gate = store.isDispatchAllowed(sessionKey);
        if (!gate.allowed) {
          const code = gate.reason === 'ORPHANS_REMAINING' ? 'RESTART_BLOCKED_ORPHANS' : 'DISPATCH_BLOCKED';
          throw makeError(`当前会话门禁拒绝启动：${gate.reason}`, code);
        }
        if (store.readRecord({ key: sessionKey })?.state === 'open') {
          throw makeError(`会话仍处于打开状态 (${keyId})，拒绝并发启动。`, 'SESSION_STILL_OPEN');
        }
      } finally {
        if (!acpRest.sessionStore) store.close();
      }
      await writerCopy.reset();
      ensurePrivateDir(sandboxTmp);
      // 拷贝已验收基线到隔离副本（绝不在真实项目目录里跑写手）
      const copied = copyAcceptedBaselineToSandbox({ binding, baselineDir, copyDir });
      if (!copied.ok) {
        await cleanup();
        return {
          ok: false,
          error: copied.error || 'BASELINE_COPY_FAILED',
          detail: copied.detail || '创建沙盒项目副本失败。',
          stages,
          frozen: null,
        };
      }

      // W3 契约①：每次启动写手前重新 evaluate TUN 信任（绝不缓存上一次的 decision）
      const tunDecision = await tunTrustGate.evaluate();
      const tunPublic = sanitizeTunDecisionForUi(tunDecision);

      // 构造启动器 spec：通过 applyTrustToLauncherSpec 将 trustFakeIp 严格落为 boolean
      const baseSpec = {
        realHome: resolveRealHome(),
        appDataRoot: layout.appDataRoot,
        copiesRoot: layout.copiesRoot,
        projectDir: copyDir,
        sandboxHome: layout.sandboxHome,
        sandboxTmp,
        stagingRoot: layout.stagingRoot,
        cliBin,
        mode: 'print',
        permissionMode: 'accept_edits',
        model,
        allowedDomains,
        limits,
      };
      const spec = applyTrustToLauncherSpec(baseSpec, tunDecision);

      // Step 2: 启动器 prepare → probe → launch
      stages.push('launcher');
      handle = await launcher.prepare(spec);
      const probeRes = await launcher.probe(handle);
      if (!probeRes || probeRes.ok !== true) {
        await cleanup();
        return {
          ok: false,
          error: (probeRes && probeRes.reason) || 'PROBE_FAILED',
          detail: `Qoder 沙盒启动前自检未通过（${(probeRes && probeRes.reason) || 'PROBE_FAILED'}），已拒绝启动。`,
          stages,
          tunDecision: tunPublic,
          frozen: null,
        };
      }

      if (signal && signal.aborted) {
        await cleanup();
        return { ok: false, error: ErrorCode.CANCELLED, detail: '启动前已取消。', stages, tunDecision: tunPublic, frozen: null };
      }

      // Step 3: 启动写手并收集脱敏输出
      stages.push('writer');
      const promptInput = buildWriterPrompt({ instruction, acceptanceIds, depConclusions });
      const runHandle = await launcher.launch(handle, { promptInput });

      let stdout = '';
      let stderr = '';
      const MAX_IO = 256 * 1024;
      if (runHandle.child && runHandle.child.stdout) {
        if (typeof runHandle.child.stdout.setEncoding === 'function') runHandle.child.stdout.setEncoding('utf8');
        runHandle.child.stdout.on('data', (chunk) => {
          if (stdout.length < MAX_IO) stdout += String(chunk);
        });
      }
      if (runHandle.child && runHandle.child.stderr) {
        if (typeof runHandle.child.stderr.setEncoding === 'function') runHandle.child.stderr.setEncoding('utf8');
        runHandle.child.stderr.on('data', (chunk) => {
          if (stderr.length < MAX_IO) stderr += String(chunk);
        });
      }

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        launcher.stopAndWait(handle).catch(() => {});
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      let doneRes;
      try {
        doneRes = await runHandle.done;
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
      }

      // 撤销代理 → 回收进程组 → 孤儿扫描（孤儿未清前端口保持拒绝，F-P2-7）
      stopResult = await launcher.stopAndWait(handle);
      try {
        sanitizedLogs = launcher.readSanitizedLogs(handle);
      } catch (_) {
        sanitizedLogs = { files: [], skippedSymlinks: [] };
      }

      if (!stopResult.orphanCheckPassed) {
        return {
          ok: false,
          error: 'ORPHANS_REMAINING',
          detail: `写手退出后仍有未清理孤儿进程（PID: ${(stopResult.orphanPids || []).join(', ')}），代理端口保持拒绝并禁止冻结/发布。`,
          stages,
          tunDecision: tunPublic,
          stopResult,
          sanitizedLogs,
          frozen: null,
          cleanup,
        };
      }

      if (aborted || (signal && signal.aborted)) {
        await cleanup();
        return {
          ok: false,
          error: ErrorCode.CANCELLED,
          detail: 'Qoder 沙盒写手已取消。',
          stages,
          tunDecision: tunPublic,
          stopResult,
          sanitizedLogs,
          frozen: null,
        };
      }

      const writerOutput = parseQoderWriterOutput({
        stdout,
        stderr,
        exitCode: doneRes ? doneRes.exitCode : stopResult.exitCode,
        signal: doneRes ? doneRes.signal : stopResult.signal,
        timedOut: Boolean((doneRes && doneRes.timedOut) || stopResult.timedOut),
        requestedModel: model,
      });

      if (!writerOutput.ok) {
        await cleanup();
        return {
          ok: false,
          error: writerOutput.error,
          status: writerOutput.status,
          detail: writerOutput.detail,
          stages,
          tunDecision: tunPublic,
          stopResult,
          sanitizedLogs,
          writerOutput,
          frozen: null,
        };
      }

      // Step 4: 冻结候选副本到宿主私有只读暂存（0500/0400），之后绝不再读原副本
      stages.push('freeze');
      frozen = await launcher.freeze(handle);
      const verify = verifyFrozenStaging(frozen);
      if (!verify.ok) {
        await cleanup();
        return {
          ok: false,
          error: 'FROZEN_STAGING_INVALID',
          detail: `冻结暂存复验失败：${verify.reason}`,
          stages,
          tunDecision: tunPublic,
          stopResult,
          sanitizedLogs,
          writerOutput,
          frozen: null,
        };
      }

      writerCopy.release();
      return {
        ok: true,
        transportMode: 'print',
        fallbackUsed: false,
        stages,
        handle,
        baselineDir,
        copyDir,
        appDataRoot: layout.appDataRoot,
        stagingRoot: layout.stagingRoot,
        sandboxTmp,
        frozen,
        tunDecision: tunPublic,
        stopResult,
        sanitizedLogs,
        writerOutput,
        usage: writerOutput.usage,
        text: writerOutput.text,
        evaluateGate: (gateOpts = {}) =>
          evaluateFrozenCandidateWithBaseline({
            baselineDir,
            frozenDir: frozen.stagingDir,
            appDataRoot: layout.appDataRoot,
            stagingRoot: layout.stagingRoot,
            sandboxTmp,
            nodeBin: nodeBinOverride,
            npmBin: npmBinOverride,
            evaluateCandidateFn,
            runGateTestsFn,
            spawnFn: gateSpawnFn,
            sandboxExecPath: gateSandboxExecPath,
            ...gateOpts,
          }),
        cleanup,
      };
    } catch (err) {
      const code = (err && err.code) || ErrorCode.CLI_FAILED;
      // 若孤儿未清，不能强制释放端口
      if (code !== 'ORPHANS_REMAINING') {
        await cleanup();
      }
      return {
        ok: false,
        error: code,
        detail: sanitizeErrorDetail(redactProxyCredentials((err && err.message) || String(err), [])),
        stages,
        stopResult,
        sanitizedLogs,
        frozen: null,
        cleanup,
      };
    }
  }

  return {
    id: ID,
    label: LABEL,
    family: FAMILY,
    defaultModel: DEFAULT_MODEL,
    meta: EXPERIMENTAL_QODER_WRITER_META,
    proxyConstraint: PROXY_PRE_ESTABLISH_FIN_CONSTRAINT,
    residualRiskText: RESIDUAL_RISK_TEXT,
    tunTrustScopeNotice: TUN_TRUST_SCOPE_NOTICE,
    tunTrustGate,
    tunTrustStore,
    launcher,
    openWriterSessionStore,
    evaluateTunTrust,
    grantTunTrust,
    revokeTunTrust,
    onTunRevoke: (listener) => tunTrustGate.onRevoke(listener),
    getSandboxConfirmStatus,
    runSandboxedAcpWriteAndFreeze,
    runSandboxedWriteAndFreeze,
  };
}

module.exports = {
  ID,
  LABEL,
  FAMILY,
  DEFAULT_MODEL,
  PROXY_PRE_ESTABLISH_FIN_CONSTRAINT,
  TUN_TRUST_SCOPE_NOTICE,
  ACP_ASK_SUPPORT_NOTICE,
  RESIDUAL_RISK_TEXT,
  EXPERIMENTAL_QODER_WRITER_META,
  QODER_1_1_96_ADMISSION,
  resolveNodeBin,
  resolveNpmBin,
  expandBaselineTestCommand,
  evaluateFrozenCandidateWithBaseline,
  createTunTrustStore,
  ensureSandboxAppDataLayout,
  copyAcceptedBaselineToSandbox,
  syncQoderSessionDirs,
  buildUnifiedDiffFromFrozen,
  publishFrozenToBinding,
  describePublishOperations,
  parseQoderWriterOutput,
  buildWriterPrompt,
  createQoderSandboxWriter,
  resolveWriterSessionKey,
  defaultIsProcessAlive,
};
