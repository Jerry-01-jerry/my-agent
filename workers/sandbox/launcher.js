'use strict';
// R9-W1 一期接线①：写手启动器 + 冻结暂存（安全核心）。
// 严格遵循 R9-B 契约（docs/round9-arch.md §2）：
//   prepare → probe → launch → stopAndWait → freeze → dispose
//
// 安全不变量：
// ① 启动前校验 PROJECT_DIR（复用 scripts/sandbox/gen-profile.js 的 validateTrustedCopyHierarchy
//    与 verifyPreLaunchIdentities，不另写一套；prepare + launch 双次防 TOCTOU）。
// ② 每次启动重建 SANDBOX_HOME/.qoder-cn 符号链接并经 lstat/readlink 严格校验（F-P2-6）；
//    宿主读 SANDBOX_HOME 日志绝不跟随符号链接（O_NOFOLLOW）且先脱敏代理凭证（F-P2-6 / F-P3-5）。
// ③ 通过 /bin/sh -c 'ulimit -H -S -u/-f/-t && shift 3 && exec "$@"' 在进入 sandbox-exec 前
//    施加重载不可抬升的资源上限，并辅以宿主墙钟限时（F-P2-5）。
// ④ 显式锁定 --permission-mode、--tools 白名单、--disallowed-tools（含 Bash/Web*/mcp_*）、
//    --setting-sources user、--strict-mcp-config 与 -w <PROJECT_DIR>；任一放宽均拒启（F-P3-6、R9-D2）。
// ⑤ 每运行独占一个 domain-proxy 租约，强制 requireAuth:true，maxConnections ≥ 排队 + 在途（R9-H 遗留）。
// ⑥ 停止且孤儿扫描通过后方可冻结候选到宿主私有暂存（0700→0500/0400 只读锁定），
//    拒符号链接、拒硬链接（nlink>1）、拒特殊文件与跨设备、逐文件 SHA-256 + treeHash（F-P1-6）。
// ⑦ 撤销租约后代理端口保持监听并拒绝连接，直到孤儿进程扫描通过才 close 释放端口（F-P2-7）。

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const {
  DEFAULTS: PROXY_DEFAULTS,
  createDomainProxy,
} = require('./domain-proxy');
const {
  canonicalRealpath,
  validatePathChars,
  assertNoSymlinkChain,
  assertNonOverlapping,
  validateSandboxDir,
  validateTrustedCopyHierarchy,
  verifyPreLaunchIdentities,
  generateQoderProfile,
} = require('../../scripts/sandbox/gen-profile');
const { killCliProcGroup } = require('../cli-review-common');

const QODER_READONLY_LINKS = Object.freeze([
  '.auth',
  'bin',
  'external-commands',
  'settings.json',
  'installation_id',
]);

const QODER_WRITABLE_SUBDIRS = Object.freeze([
  'tasks',
  'projects',
  'logs',
  'tmp',
  'cache',
]);

const ALLOWED_PERMISSION_MODES = Object.freeze([
  'accept_edits',
  'default',
  'plan',
]);

const ALLOWED_WRITER_TOOLS = Object.freeze([
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
]);

const REQUIRED_DISALLOWED_TOOLS = Object.freeze([
  'Bash',
  'WebFetch',
  'WebSearch',
  'mcp_call',
  'mcp_get',
  'mcp_list',
]);

const FORBIDDEN_LOOSENING_FLAGS = new Set([
  '--yolo',
  '--dangerously-skip-permissions',
  '--allow-all',
  '--no-sandbox',
  '--skip-permissions',
  '--add-dir',
  '--allowed-tools',
  '--allowed-mcp-server-names',
  '--settings',
  '--remote',
  '--remote-session',
  '--remote-control',
]);

const DEFAULT_QODER_DOMAINS = Object.freeze([
  'openapi.qoder.com.cn',
  'gateway.qoder.com.cn',
]);

const DEFAULT_PROXY_LIMITS = Object.freeze({
  maxConnections: Math.max(PROXY_DEFAULTS.maxConnections, PROXY_DEFAULTS.maxQueuedLookups + PROXY_DEFAULTS.maxInflightLookups),
  maxQueuedLookups: PROXY_DEFAULTS.maxQueuedLookups,
  maxInflightLookups: PROXY_DEFAULTS.maxInflightLookups,
});

const DEFAULT_LIMITS = Object.freeze({
  maxExtraUserProcesses: 64,
  maxUserProcesses: null, // 若为 null 则按「当前 UID 进程数 + maxExtraUserProcesses」且不超过 hard nproc 计算
  maxFileSizeBytes: 32 * 1024 * 1024, // 32 MiB
  maxCpuSeconds: 120,
  wallTimeoutMs: 5 * 60 * 1000,
  maxFreezeTotalBytes: 128 * 1024 * 1024,
  maxFreezeFileCount: 10000,
});

const DEFAULT_HANDLE_TTL_MS = 2 * 60 * 1000;
const ULIMIT_WRAPPER_SCRIPT =
  'ulimit -H -S -u "$1" && ulimit -H -S -f "$2" && ulimit -H -S -t "$3" && shift 3 && exec "$@"';

function makeError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

// ---------------------------------------------------------------------------
// ② SANDBOX_HOME 符号链接重建与严格校验（F-P2-6）
// ---------------------------------------------------------------------------

function removeEntryNoFollow(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fs.unlinkSync(targetPath);
  } else {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

function ensureRealPrivateDir(dirPath, label) {
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    removeEntryNoFollow(dirPath);
    st = null;
  }
  if (!st) {
    fs.mkdirSync(dirPath, { mode: 0o700 });
  }
  fs.chmodSync(dirPath, 0o700);
  const check = fs.lstatSync(dirPath);
  if (check.isSymbolicLink() || !check.isDirectory()) {
    throw makeError(`${label}: failed to establish real directory (${dirPath})`, 'SANDBOX_HOME_TAMPERED');
  }
  if (typeof process.getuid === 'function' && check.uid !== process.getuid()) {
    throw makeError(`${label}: owner mismatch (${dirPath})`, 'BAD_OWNER');
  }
  if ((check.mode & 0o777) !== 0o700) {
    throw makeError(`${label}: mode mismatch (${dirPath})`, 'BAD_MODE');
  }
  return check;
}

function rebuildSandboxHomeSymlinks({ sandboxHome, realHome }) {
  const rpHome = assertNoSymlinkChain(realHome, 'REAL_HOME');
  const shRes = validateSandboxDir(sandboxHome, 'SANDBOX_HOME', { realHome: rpHome });
  const rpSandboxHome = shRes.path;

  const sq = path.join(rpSandboxHome, '.qoder-cn');
  ensureRealPrivateDir(sq, 'SANDBOX_HOME/.qoder-cn');

  for (const sub of QODER_WRITABLE_SUBDIRS) {
    ensureRealPrivateDir(path.join(sq, sub), `SANDBOX_HOME/.qoder-cn/${sub}`);
  }

  const rebuilt = {};
  for (const name of QODER_READONLY_LINKS) {
    const expectedTarget = path.join(rpHome, '.qoder-cn', name);
    validatePathChars(expectedTarget, `QODER_LINK_TARGET:${name}`);
    const linkPath = path.join(sq, name);
    removeEntryNoFollow(linkPath);
    fs.symlinkSync(expectedTarget, linkPath);
    rebuilt[name] = expectedTarget;
  }

  verifySandboxHomeSymlinks({ sandboxHome: rpSandboxHome, realHome: rpHome });
  return { sandboxQoderDir: sq, links: rebuilt };
}

function verifySandboxHomeSymlinks({ sandboxHome, realHome }) {
  const rpHome = assertNoSymlinkChain(realHome, 'REAL_HOME');
  const shRes = validateSandboxDir(sandboxHome, 'SANDBOX_HOME', { realHome: rpHome });
  const rpSandboxHome = shRes.path;

  const sq = path.join(rpSandboxHome, '.qoder-cn');
  let sqStat;
  try {
    sqStat = fs.lstatSync(sq);
  } catch (e) {
    throw makeError(`SANDBOX_HOME/.qoder-cn missing: ${e.code || e.message}`, 'SANDBOX_HOME_TAMPERED');
  }
  if (sqStat.isSymbolicLink() || !sqStat.isDirectory()) {
    throw makeError('SANDBOX_HOME/.qoder-cn must be a real directory, not a symlink', 'SANDBOX_HOME_TAMPERED');
  }
  if ((sqStat.mode & 0o777) !== 0o700) {
    throw makeError('SANDBOX_HOME/.qoder-cn mode must be 0700', 'SANDBOX_HOME_TAMPERED');
  }

  for (const sub of QODER_WRITABLE_SUBDIRS) {
    const subPath = path.join(sq, sub);
    let st;
    try {
      st = fs.lstatSync(subPath);
    } catch (e) {
      throw makeError(`SANDBOX_HOME/.qoder-cn/${sub} missing`, 'SANDBOX_HOME_TAMPERED');
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw makeError(`SANDBOX_HOME/.qoder-cn/${sub} must be a real directory`, 'SANDBOX_HOME_TAMPERED');
    }
  }

  for (const name of QODER_READONLY_LINKS) {
    const expectedTarget = path.join(rpHome, '.qoder-cn', name);
    const linkPath = path.join(sq, name);
    let st;
    try {
      st = fs.lstatSync(linkPath);
    } catch (e) {
      throw makeError(`SANDBOX_HOME/.qoder-cn/${name} missing`, 'SANDBOX_HOME_TAMPERED');
    }
    if (!st.isSymbolicLink()) {
      throw makeError(`SANDBOX_HOME/.qoder-cn/${name} must be a symlink (tampered)`, 'SANDBOX_HOME_TAMPERED');
    }
    const actualTarget = fs.readlinkSync(linkPath);
    if (actualTarget !== expectedTarget) {
      throw makeError(
        `SANDBOX_HOME/.qoder-cn/${name} symlink target mismatch: expected "${expectedTarget}", got "${actualTarget}"`,
        'SANDBOX_HOME_TAMPERED'
      );
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// ④ Qoder 权限参数构造与防放宽校验（F-P3-6 / R9-D2）
// ---------------------------------------------------------------------------

function buildQoderCliArgs({
  projectDir,
  mode = 'print',
  permissionMode = 'accept_edits',
  tools = [...ALLOWED_WRITER_TOOLS],
  disallowedTools = [...REQUIRED_DISALLOWED_TOOLS],
  model = null,
  extraArgs = [],
} = {}) {
  if (typeof projectDir !== 'string' || !projectDir) {
    throw makeError('projectDir is required for CLI args', 'UNSAFE_CLI_ARGS');
  }
  if (!Array.isArray(tools) || tools.length === 0) {
    throw makeError('tools allowlist must be a non-empty array', 'UNSAFE_CLI_ARGS');
  }
  if (!Array.isArray(disallowedTools)) {
    throw makeError('disallowedTools must be an array', 'UNSAFE_CLI_ARGS');
  }

  const args = [];
  if (mode === 'acp') {
    args.push('--acp');
  } else {
    args.push('-p', '-o', 'stream-json', '--no-session-persistence');
  }
  args.push('--permission-mode', String(permissionMode));
  args.push('--tools', ...tools.map(String));
  for (const dt of disallowedTools) {
    args.push('--disallowed-tools', String(dt));
  }
  args.push('--setting-sources', 'user');
  args.push('--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config');
  args.push('-w', projectDir);
  if (model) {
    args.push('-m', String(model));
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map(String));
  }

  validateQoderCliArgs(args, { projectDir });
  return args;
}

function validateQoderCliArgs(argv, { projectDir } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw makeError('CLI argv must be a non-empty array', 'UNSAFE_CLI_ARGS');
  }

  let permissionMode = null;
  let permissionModeCount = 0;
  let toolsSeen = 0;
  const allowedTools = [];
  const disallowedTools = new Set();
  let settingSources = null;
  let settingSourcesCount = 0;
  let mcpConfig = null;
  let mcpConfigCount = 0;
  let hasStrictMcp = false;
  let workspaceDir = null;
  let workspaceCount = 0;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (typeof tok !== 'string') {
      throw makeError('CLI argv contains non-string token', 'UNSAFE_CLI_ARGS');
    }
    if (tok === '--') break;

    const flagName = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
    if (FORBIDDEN_LOOSENING_FLAGS.has(flagName)) {
      throw makeError(`Forbidden permission-loosening flag: ${flagName}`, 'UNSAFE_CLI_ARGS');
    }

    if (flagName === '--permission-mode') {
      permissionModeCount += 1;
      permissionMode = tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : argv[++i];
    } else if (flagName === '--tools') {
      toolsSeen += 1;
      if (tok.includes('=')) {
        const val = tok.slice(tok.indexOf('=') + 1);
        for (const piece of val.split(/[,\s]+/).filter(Boolean)) allowedTools.push(piece);
      } else {
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          allowedTools.push(argv[++i]);
        }
      }
    } else if (flagName === '--disallowed-tools') {
      if (tok.includes('=')) {
        const val = tok.slice(tok.indexOf('=') + 1);
        for (const piece of val.split(/[,\s]+/).filter(Boolean)) disallowedTools.add(piece);
      } else {
        let consumed = 0;
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          disallowedTools.add(argv[++i]);
          consumed += 1;
        }
        if (consumed === 0) {
          throw makeError('--disallowed-tools requires at least one tool name', 'UNSAFE_CLI_ARGS');
        }
      }
    } else if (flagName === '--setting-sources') {
      settingSourcesCount += 1;
      settingSources = tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : argv[++i];
    } else if (flagName === '--mcp-config') {
      mcpConfigCount += 1;
      mcpConfig = tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : argv[++i];
    } else if (tok === '--strict-mcp-config') {
      hasStrictMcp = true;
    } else if (flagName === '-w' || flagName === '--workspace') {
      workspaceCount += 1;
      workspaceDir = tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : argv[++i];
    }
  }

  if (permissionModeCount !== 1 || !ALLOWED_PERMISSION_MODES.includes(permissionMode)) {
    throw makeError(
      `Invalid or loosened --permission-mode: count=${permissionModeCount}, value=${JSON.stringify(permissionMode)}`,
      'UNSAFE_CLI_ARGS'
    );
  }
  if (toolsSeen !== 1 || allowedTools.length === 0) {
    throw makeError('Explicit single --tools allowlist is required', 'UNSAFE_CLI_ARGS');
  }
  for (const t of allowedTools) {
    if (!ALLOWED_WRITER_TOOLS.includes(t)) {
      throw makeError(`Disallowed tool in --tools allowlist: ${t}`, 'UNSAFE_CLI_ARGS');
    }
    if (disallowedTools.has(t)) {
      throw makeError(`Conflicting tool in both --tools and --disallowed-tools: ${t}`, 'UNSAFE_CLI_ARGS');
    }
  }
  for (const reqDenied of REQUIRED_DISALLOWED_TOOLS) {
    if (!disallowedTools.has(reqDenied)) {
      throw makeError(`Missing required --disallowed-tools entry: ${reqDenied}`, 'UNSAFE_CLI_ARGS');
    }
  }
  if (settingSourcesCount !== 1 || settingSources !== 'user') {
    throw makeError(
      `--setting-sources must be strictly "user", got ${JSON.stringify(settingSources)} (count=${settingSourcesCount})`,
      'UNSAFE_CLI_ARGS'
    );
  }
  if (!hasStrictMcp || mcpConfigCount !== 1) {
    throw makeError('--strict-mcp-config and single empty --mcp-config are required', 'UNSAFE_CLI_ARGS');
  }
  let parsedMcp = null;
  try {
    parsedMcp = JSON.parse(String(mcpConfig));
  } catch (_) {
    throw makeError('Malformed --mcp-config JSON', 'UNSAFE_CLI_ARGS');
  }
  if (
    !parsedMcp ||
    typeof parsedMcp !== 'object' ||
    Object.keys(parsedMcp).length !== 1 ||
    !parsedMcp.mcpServers ||
    typeof parsedMcp.mcpServers !== 'object' ||
    Array.isArray(parsedMcp.mcpServers) ||
    Object.keys(parsedMcp.mcpServers).length !== 0
  ) {
    throw makeError('--mcp-config must specify empty {"mcpServers":{}}', 'UNSAFE_CLI_ARGS');
  }
  if (projectDir) {
    if (workspaceCount !== 1 || workspaceDir !== projectDir) {
      throw makeError(
        `-w workspace must strictly equal validated PROJECT_DIR (${projectDir}), got ${JSON.stringify(workspaceDir)}`,
        'UNSAFE_CLI_ARGS'
      );
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// ③ ulimit 进程数 / 文件大小 / CPU + 墙钟限时（F-P2-5）
// ---------------------------------------------------------------------------

function defaultGetCurrentUidProcs() {
  try {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    if (!uid) return 256;
    const r = spawnSync('/bin/ps', ['-o', 'pid=', '-u', uid], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0 && r.stdout) {
      const count = r.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      if (count > 0) return count;
    }
  } catch (_) {}
  return 256;
}

function defaultGetHardNprocLimit() {
  try {
    const r = spawnSync('/bin/sh', ['-c', 'ulimit -H -u'], { encoding: 'utf8', timeout: 2000 });
    const n = Number(String(r.stdout || '').trim());
    if (Number.isInteger(n) && n > 0) return n;
  } catch (_) {}
  return 1333;
}

function resolveEffectiveLimits(limits = {}, {
  getCurrentUidProcs = defaultGetCurrentUidProcs,
  getHardNprocLimit = defaultGetHardNprocLimit,
} = {}) {
  const merged = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const hardNproc = getHardNprocLimit();
  let maxUserProcesses;
  if (merged.maxUserProcesses !== null && merged.maxUserProcesses !== undefined) {
    maxUserProcesses = Number(merged.maxUserProcesses);
    if (!Number.isInteger(maxUserProcesses) || maxUserProcesses < 16) {
      throw makeError(`Invalid maxUserProcesses: ${merged.maxUserProcesses}`, 'INVALID_LIMITS');
    }
    maxUserProcesses = Math.min(maxUserProcesses, hardNproc);
  } else {
    const extra = Number(merged.maxExtraUserProcesses);
    if (!Number.isInteger(extra) || extra < 8) {
      throw makeError(`Invalid maxExtraUserProcesses: ${merged.maxExtraUserProcesses}`, 'INVALID_LIMITS');
    }
    const current = getCurrentUidProcs();
    maxUserProcesses = Math.min(hardNproc, Math.max(32, current + extra));
  }

  const maxFileSizeBytes = Number(merged.maxFileSizeBytes);
  if (!Number.isFinite(maxFileSizeBytes) || maxFileSizeBytes < 512) {
    throw makeError(`Invalid maxFileSizeBytes: ${merged.maxFileSizeBytes}`, 'INVALID_LIMITS');
  }
  const maxFileSizeBlocks = Math.max(1, Math.ceil(maxFileSizeBytes / 512));

  const maxCpuSeconds = Number(merged.maxCpuSeconds);
  if (!Number.isInteger(maxCpuSeconds) || maxCpuSeconds < 1) {
    throw makeError(`Invalid maxCpuSeconds: ${merged.maxCpuSeconds}`, 'INVALID_LIMITS');
  }

  const wallTimeoutMs = Number(merged.wallTimeoutMs);
  if (!Number.isFinite(wallTimeoutMs) || wallTimeoutMs < 10) {
    throw makeError(`Invalid wallTimeoutMs: ${merged.wallTimeoutMs}`, 'INVALID_LIMITS');
  }

  const maxFreezeTotalBytes = Number(merged.maxFreezeTotalBytes);
  if (!Number.isFinite(maxFreezeTotalBytes) || maxFreezeTotalBytes < 1) {
    throw makeError(`Invalid maxFreezeTotalBytes: ${merged.maxFreezeTotalBytes}`, 'INVALID_LIMITS');
  }

  const maxFreezeFileCount = Number(merged.maxFreezeFileCount);
  if (!Number.isInteger(maxFreezeFileCount) || maxFreezeFileCount < 1) {
    throw makeError(`Invalid maxFreezeFileCount: ${merged.maxFreezeFileCount}`, 'INVALID_LIMITS');
  }

  return Object.freeze({
    maxUserProcesses,
    maxFileSizeBytes,
    maxFileSizeBlocks,
    maxCpuSeconds,
    wallTimeoutMs,
    maxFreezeTotalBytes,
    maxFreezeFileCount,
  });
}

function buildUlimitSpawnSpec({ limits, command, args = [] }) {
  if (typeof command !== 'string' || !command) {
    throw makeError('buildUlimitSpawnSpec: command is required', 'INVALID_PATH');
  }
  const resolved = resolveEffectiveLimits(limits);
  return {
    command: '/bin/sh',
    args: [
      '-c',
      ULIMIT_WRAPPER_SCRIPT,
      'my-agent-rlimit',
      String(resolved.maxUserProcesses),
      String(resolved.maxFileSizeBlocks),
      String(resolved.maxCpuSeconds),
      command,
      ...args,
    ],
    limits: resolved,
  };
}

// ---------------------------------------------------------------------------
// ⑤ SANDBOX_HOME 日志脱敏读取（禁跟随符号链接 + 脱敏代理凭证，F-P2-6 / F-P3-5）
// ---------------------------------------------------------------------------

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactProxyCredentials(text, credentials = [], { mcpTokens = [] } = {}) {
  let out = String(text || '');
  const mcpList = Array.isArray(mcpTokens) ? mcpTokens : [mcpTokens];
  for (const tok of mcpList) {
    if (typeof tok !== 'string' || tok.length === 0) continue;
    out = out.replace(new RegExp(escapeRegExp(tok), 'g'), '[REDACTED_MCP_TOKEN]');
    const urlEnc = encodeURIComponent(tok);
    if (urlEnc !== tok) {
      out = out.replace(new RegExp(escapeRegExp(urlEnc), 'g'), '[REDACTED_MCP_TOKEN]');
    }
    const b64 = Buffer.from(tok, 'utf8').toString('base64');
    out = out.replace(new RegExp(escapeRegExp(b64), 'g'), '[REDACTED_MCP_TOKEN]');
  }
  const list = Array.isArray(credentials) ? credentials : [credentials];
  for (const cred of list) {
    if (typeof cred !== 'string' || cred.length === 0) continue;
    out = out.replace(new RegExp(escapeRegExp(cred), 'g'), '[REDACTED_PROXY_CRED]');
    const basicB64 = Buffer.from('my-agent:' + cred).toString('base64');
    out = out.replace(new RegExp(escapeRegExp(basicB64), 'g'), '[REDACTED_PROXY_AUTH]');
    const urlEnc = encodeURIComponent(cred);
    if (urlEnc !== cred) {
      out = out.replace(new RegExp(escapeRegExp(urlEnc), 'g'), '[REDACTED_PROXY_CRED]');
    }
  }
  // 通用兜底：URL 内嵌 user:pass@host 与 Proxy-Authorization / Authorization Basic/Bearer 头
  out = out.replace(/(https?:\/\/[^/\s:@]+):([^@\s/]+)@/gi, '$1:[REDACTED_PROXY_CRED]@');
  out = out.replace(/(Proxy-Authorization|Authorization)\s*:\s*(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1: $2 [REDACTED_PROXY_AUTH]');
  out = out.replace(/(\bBearer\s+)[0-9a-f]{32,}\b/gi, '$1[REDACTED_MCP_TOKEN]');
  return out;
}

function readFileNoFollow(filePath, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const toRead = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      text: buf.subarray(0, offset).toString('utf8'),
      truncated: st.size > maxBytes,
      size: st.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readSandboxLogsSanitized(sandboxHome, {
  credentials = [],
  mcpTokens = [],
  maxBytesPerFile = 256 * 1024,
  maxTotalFiles = 64,
} = {}) {
  const rpSandboxHome = assertNoSymlinkChain(sandboxHome, 'SANDBOX_HOME');
  const sq = path.join(rpSandboxHome, '.qoder-cn');
  const logsRoot = path.join(sq, 'logs');
  const files = [];
  const skippedSymlinks = [];

  let sqSt;
  try { sqSt = fs.lstatSync(sq); } catch (_) { return { files, skippedSymlinks }; }
  if (sqSt.isSymbolicLink() || !sqSt.isDirectory()) {
    skippedSymlinks.push('.qoder-cn');
    return { files, skippedSymlinks };
  }

  let rootSt;
  try { rootSt = fs.lstatSync(logsRoot); } catch (_) { return { files, skippedSymlinks }; }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    skippedSymlinks.push('.qoder-cn/logs');
    return { files, skippedSymlinks };
  }

  const walk = (absDir, relPrefix) => {
    if (files.length >= maxTotalFiles) return;
    let names;
    try { names = fs.readdirSync(absDir).sort(); } catch (_) { return; }
    for (const name of names) {
      if (files.length >= maxTotalFiles) break;
      const full = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try { st = fs.lstatSync(full); } catch (_) { continue; }
      if (st.isSymbolicLink()) {
        skippedSymlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        try {
          const read = readFileNoFollow(full, maxBytesPerFile);
          if (read) {
            files.push({
              relPath: rel,
              size: read.size,
              truncated: read.truncated,
              content: redactProxyCredentials(read.text, credentials, { mcpTokens }),
            });
          }
        } catch (e) {
          if (e && e.code === 'ELOOP') skippedSymlinks.push(rel);
        }
      }
    }
  };

  walk(logsRoot, '');
  return { files, skippedSymlinks };
}

// ---------------------------------------------------------------------------
// ⑥ 停止后冻结候选到宿主私有暂存（F-P1-6）
// ---------------------------------------------------------------------------

function cleanupReadOnlyStagingDir(dirPath) {
  if (!dirPath) return;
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
  try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch (_) {}
}

function freezeCandidateToStaging({
  runId,
  sourceDir,
  stagingRoot,
  realHome,
  appDataRoot,
  copiesRoot,
  maxTotalBytes = DEFAULT_LIMITS.maxFreezeTotalBytes,
  maxFileCount = DEFAULT_LIMITS.maxFreezeFileCount,
}) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(runId)) {
    throw makeError(`Invalid runId for staging: ${runId}`, 'INVALID_PATH');
  }

  // ① 复用 gen-profile.js 校验源副本根
  const hierarchy = validateTrustedCopyHierarchy({
    realHome,
    appDataRoot,
    copiesRoot,
    projectDir: sourceDir,
    projectAllowedModes: [0o700],
  });
  const { rpRealHome, rpAppDataRoot, rpCopiesRoot, rpProjectDir } = hierarchy;

  // 校验宿主私有暂存根：必须在 appDataRoot 内、0700、属主一致、无符号链接、与副本/沙盒互不重叠
  const stRootRes = validateSandboxDir(stagingRoot, 'STAGING_ROOT', { realHome: rpRealHome });
  const rpStagingRoot = stRootRes.path;
  if (!rpStagingRoot.startsWith(rpAppDataRoot + '/')) {
    throw makeError(
      `STAGING_ROOT (${rpStagingRoot}) must be strictly inside APP_DATA_ROOT (${rpAppDataRoot})`,
      'OUTSIDE_APP_DATA_ROOT'
    );
  }
  assertNonOverlapping([
    { label: 'COPIES_ROOT', path: rpCopiesRoot },
    { label: 'STAGING_ROOT', path: rpStagingRoot },
  ]);

  const stagingDir = path.join(rpStagingRoot, `${runId}-frozen`);
  if (fs.existsSync(stagingDir)) {
    throw makeError(`Staging dir already exists: ${stagingDir}`, 'STAGING_EXISTS');
  }

  const rootStat = fs.lstatSync(rpProjectDir);
  const rootDev = rootStat.dev;
  const createdDirs = [];
  const manifestFiles = [];
  let totalBytes = 0;

  fs.mkdirSync(stagingDir, { mode: 0o700 });
  fs.chmodSync(stagingDir, 0o700);
  createdDirs.push(stagingDir);

  const openReadFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const openWriteFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const copyBuf = Buffer.alloc(64 * 1024);

  try {
    const walk = (srcAbs, dstAbs, relPrefix) => {
      const names = fs.readdirSync(srcAbs).sort();
      for (const name of names) {
        const sPath = path.join(srcAbs, name);
        const dPath = path.join(dstAbs, name);
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        const st = fs.lstatSync(sPath);

        if (st.isSymbolicLink()) {
          throw makeError(`Symlink forbidden in candidate: ${relPath}`, 'SYMLINK_IN_CANDIDATE', { relPath });
        }
        if (st.dev !== rootDev) {
          throw makeError(`Cross-device entry forbidden in candidate: ${relPath}`, 'CROSS_DEVICE_IN_CANDIDATE', { relPath });
        }
        if (st.isDirectory()) {
          fs.mkdirSync(dPath, { mode: 0o700 });
          fs.chmodSync(dPath, 0o700);
          createdDirs.push(dPath);
          walk(sPath, dPath, relPath);
        } else if (st.isFile()) {
          if (st.nlink > 1) {
            throw makeError(
              `Hard link (nlink=${st.nlink}) forbidden in candidate: ${relPath}`,
              'HARDLINK_IN_CANDIDATE',
              { relPath, nlink: st.nlink }
            );
          }
          if (manifestFiles.length + 1 > maxFileCount) {
            throw makeError(`Candidate file count exceeds limit (${maxFileCount})`, 'CANDIDATE_SIZE_LIMIT');
          }
          const rfd = fs.openSync(sPath, openReadFlags);
          let wfd = null;
          try {
            const fst = fs.fstatSync(rfd);
            if (!fst.isFile()) {
              throw makeError(`Non-regular file after open: ${relPath}`, 'SPECIAL_FILE_IN_CANDIDATE', { relPath });
            }
            if (fst.nlink > 1) {
              throw makeError(
                `Hard link (nlink=${fst.nlink}) detected on open: ${relPath}`,
                'HARDLINK_IN_CANDIDATE',
                { relPath, nlink: fst.nlink }
              );
            }
            if (fst.dev !== rootDev) {
              throw makeError(`Cross-device file on open: ${relPath}`, 'CROSS_DEVICE_IN_CANDIDATE', { relPath });
            }
            if (totalBytes + fst.size > maxTotalBytes) {
              throw makeError(
                `Candidate total bytes (${totalBytes + fst.size}) exceeds limit (${maxTotalBytes})`,
                'CANDIDATE_SIZE_LIMIT'
              );
            }

            wfd = fs.openSync(dPath, openWriteFlags, 0o600);
            const hash = crypto.createHash('sha256');
            let fileBytes = 0;
            for (;;) {
              const n = fs.readSync(rfd, copyBuf, 0, copyBuf.length, null);
              if (n <= 0) break;
              fileBytes += n;
              totalBytes += n;
              if (totalBytes > maxTotalBytes) {
                throw makeError(
                  `Candidate total bytes exceeds limit (${maxTotalBytes}) during copy`,
                  'CANDIDATE_SIZE_LIMIT'
                );
              }
              const slice = copyBuf.subarray(0, n);
              hash.update(slice);
              let written = 0;
              while (written < n) {
                written += fs.writeSync(wfd, slice, written, n - written);
              }
            }
            fs.closeSync(wfd);
            wfd = null;
            fs.chmodSync(dPath, 0o400);
            manifestFiles.push(Object.freeze({
              relPath,
              size: fileBytes,
              sha256: hash.digest('hex'),
              sourceMode: fst.mode & 0o777,
            }));
          } finally {
            try { fs.closeSync(rfd); } catch (_) {}
            if (wfd !== null) { try { fs.closeSync(wfd); } catch (_) {} }
          }
        } else {
          throw makeError(`Special file forbidden in candidate: ${relPath}`, 'SPECIAL_FILE_IN_CANDIDATE', { relPath });
        }
      }
    };

    walk(rpProjectDir, stagingDir, '');

    // 自底向上将所有暂存目录锁定为 0500 只读（与 test-runner.sb 的 [0o500, 0o700] 兼容）
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      fs.chmodSync(createdDirs[i], 0o500);
    }

    manifestFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const treeInput = manifestFiles.map((f) => `${f.relPath}\0${f.size}\0${f.sha256}\n`).join('');
    const treeHash = sha256Hex(treeInput);

    return Object.freeze({
      runId,
      stagingDir: canonicalRealpath(stagingDir),
      sourceDir: rpProjectDir,
      totalBytes,
      fileCount: manifestFiles.length,
      treeHash,
      frozenAt: Date.now(),
      files: Object.freeze(manifestFiles),
    });
  } catch (err) {
    cleanupReadOnlyStagingDir(stagingDir);
    throw err;
  }
}

function verifyFrozenStaging(stagingRecord) {
  if (!stagingRecord || typeof stagingRecord.stagingDir !== 'string' || !Array.isArray(stagingRecord.files)) {
    return { ok: false, reason: 'INVALID_STAGING_RECORD' };
  }
  const { stagingDir, files, treeHash } = stagingRecord;
  let rootSt;
  try {
    rootSt = fs.lstatSync(stagingDir);
  } catch (_) {
    return { ok: false, reason: 'STAGING_MISSING' };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || (rootSt.mode & 0o777) !== 0o500) {
    return { ok: false, reason: 'STAGING_ROOT_TAMPERED' };
  }

  const found = [];
  const openReadFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const walk = (absDir, relPrefix) => {
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      const full = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) return `SYMLINK:${rel}`;
      if (st.isDirectory()) {
        if ((st.mode & 0o777) !== 0o500) return `DIR_MODE:${rel}`;
        const subErr = walk(full, rel);
        if (subErr) return subErr;
      } else if (st.isFile()) {
        if (st.nlink > 1) return `HARDLINK:${rel}`;
        if ((st.mode & 0o777) !== 0o400) return `FILE_MODE:${rel}`;
        const fd = fs.openSync(full, openReadFlags);
        try {
          const buf = fs.readFileSync(fd);
          found.push({ relPath: rel, size: buf.length, sha256: sha256Hex(buf) });
        } finally {
          fs.closeSync(fd);
        }
      } else {
        return `SPECIAL:${rel}`;
      }
    }
    return null;
  };

  const err = walk(stagingDir, '');
  if (err) return { ok: false, reason: err };
  found.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  if (found.length !== files.length) {
    return { ok: false, reason: `FILE_COUNT_MISMATCH:${found.length}!=${files.length}` };
  }
  for (let i = 0; i < files.length; i += 1) {
    if (
      found[i].relPath !== files[i].relPath ||
      found[i].size !== files[i].size ||
      found[i].sha256 !== files[i].sha256
    ) {
      return { ok: false, reason: `HASH_MISMATCH:${files[i].relPath}` };
    }
  }
  const actualTree = sha256Hex(found.map((f) => `${f.relPath}\0${f.size}\0${f.sha256}\n`).join(''));
  if (actualTree !== treeHash) {
    return { ok: false, reason: 'TREE_HASH_MISMATCH' };
  }
  return { ok: true, reason: null, treeHash: actualTree };
}

// ---------------------------------------------------------------------------
// ⑦ 孤儿进程扫描（F-P2-7）
// ---------------------------------------------------------------------------

function isProcGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

async function scanOrphanProcesses({ pgid = 0, pid = 0, matchTokens = [] } = {}) {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
  const r = spawnSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=,command=', ...(uid ? ['-u', uid] : ['-ax'])], {
    encoding: 'utf8',
    timeout: 4000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.status !== 0 || r.error) {
    throw makeError(`Orphan process scan failed: ${r.error ? r.error.message : r.stderr}`, 'ORPHAN_SCAN_FAILED');
  }
  const selfPid = process.pid;
  const tokens = matchTokens.filter((t) => typeof t === 'string' && t.length >= 6);
  const found = [];
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const rowPid = Number(m[1]);
    const rowPpid = Number(m[2]);
    const rowPgid = Number(m[3]);
    const cmd = m[4] || '';
    if (rowPid === selfPid || rowPid === r.pid) continue;
    const sameGroup = pgid > 0 && rowPgid === pgid;
    const directChild = pid > 0 && (rowPid === pid || rowPpid === pid);
    const tokenHit = tokens.length > 0 && tokens.some((tok) => cmd.includes(tok));
    if (sameGroup || directChild || tokenHit) {
      found.push(rowPid);
    }
  }
  if (pgid > 0 && isProcGroupAlive(pgid) && !found.includes(pgid)) {
    found.push(pgid);
  }
  return found;
}

// ---------------------------------------------------------------------------
// 默认零模型自检探针（供真实调用链路使用；单测可注入 probeRunner）
// ---------------------------------------------------------------------------

function checkProxyRejectsUnauth(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let buf = '';
    const t = setTimeout(() => { s.destroy(); resolve({ ok: false, firstLine: 'TIMEOUT' }); }, 2500);
    s.on('connect', () => {
      s.write('CONNECT openapi.qoder.com.cn:443 HTTP/1.1\r\nHost: openapi.qoder.com.cn:443\r\n\r\n');
    });
    s.on('data', (c) => {
      buf += c.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        clearTimeout(t);
        s.destroy();
        const firstLine = buf.split('\r\n')[0];
        resolve({ ok: firstLine.includes('407'), firstLine });
      }
    });
    s.on('error', (e) => { clearTimeout(t); resolve({ ok: false, firstLine: e.code || e.message }); });
  });
}

async function defaultProbeRunner(prepared) {
  verifyPreLaunchIdentities(prepared.dirIdentities);
  verifySandboxHomeSymlinks({ sandboxHome: prepared.rpSandboxHome, realHome: prepared.rpRealHome });

  const preflight = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const nested = /sandbox_apply|forbidden-sandbox-reinit/i.test(String(preflight.stderr || ''));
  if (preflight.status !== 0 || nested) {
    return { ok: false, reason: nested ? 'NESTED_SANDBOX' : 'SANDBOX_BACKEND_UNAVAILABLE', stderr: String(preflight.stderr || '').slice(0, 200) };
  }

  const shBlocked = spawnSync('/usr/bin/sandbox-exec', [...prepared.sbArgs, '/bin/sh', '-c', 'echo nope'], {
    env: prepared.env,
    cwd: prepared.rpProjectDir,
    encoding: 'utf8',
    timeout: 5000,
  });
  const shDenied =
    shBlocked.status !== 0 &&
    !/sandbox_apply/i.test(String(shBlocked.stderr || '')) &&
    /execvp\(\).*Operation not permitted/i.test(String(shBlocked.stderr || ''));
  if (!shDenied) {
    return { ok: false, reason: 'PROBE_SH_EXEC_NOT_BLOCKED', stderr: String(shBlocked.stderr || '').slice(0, 200) };
  }

  const proxy407 = await checkProxyRejectsUnauth(prepared.proxy.port);
  if (!proxy407.ok) {
    return { ok: false, reason: 'PROBE_PROXY_AUTH_FAILED', detail: proxy407.firstLine };
  }

  const verSpec = buildUlimitSpawnSpec({
    limits: prepared.limits,
    command: '/usr/bin/sandbox-exec',
    args: [...prepared.sbArgs, prepared.cliBin, '--version'],
  });
  const ver = spawnSync(verSpec.command, verSpec.args, {
    env: prepared.env,
    cwd: prepared.rpProjectDir,
    encoding: 'utf8',
    timeout: 8000,
  });
  if (ver.status !== 0) {
    return { ok: false, reason: 'PROBE_CLI_VERSION_FAILED', stderr: String(ver.stderr || '').slice(0, 200) };
  }

  return {
    ok: true,
    checks: {
      sandboxBackend: true,
      shExecBlocked: true,
      proxyAuth407: true,
      cliVersion: String(ver.stdout || '').trim(),
    },
  };
}

// ---------------------------------------------------------------------------
// 启动器工厂（R9-B 契约：prepare → probe → launch → stopAndWait → freeze → dispose）
// ---------------------------------------------------------------------------

function createSandboxLauncher(launcherOpts = {}) {
  const {
    now = Date.now,
    spawnFn = spawn,
    probeRunner = defaultProbeRunner,
    processScanner = scanOrphanProcesses,
    killPidFn = (pid, sig) => { try { process.kill(pid, sig); } catch (_) {} },
    proxyFactory = createDomainProxy,
    lookup = undefined,
    dial = undefined,
    orphanScanRetries = 5,
    orphanScanIntervalMs = 150,
    killGraceMs = 1000,
    killMaxWaitMs = 3000,
  } = launcherOpts;

  const records = new Map();

  function requireRecord(handle) {
    if (!handle || typeof handle !== 'object' || typeof handle.handleId !== 'string') {
      throw makeError('Invalid launcher handle', 'INVALID_HANDLE');
    }
    const rec = records.get(handle.handleId);
    if (!rec || rec.handle !== handle) {
      throw makeError('Unknown or forged launcher handle', 'INVALID_HANDLE');
    }
    return rec;
  }

  async function prepare(spec = {}) {
    const {
      realHome,
      appDataRoot,
      copiesRoot,
      projectDir,
      sandboxHome,
      sandboxTmp,
      stagingRoot,
      cliBin,
      mode = 'print',
      permissionMode = 'accept_edits',
      tools = [...ALLOWED_WRITER_TOOLS],
      disallowedTools = [...REQUIRED_DISALLOWED_TOOLS],
      model = null,
      extraArgs = [],
      allowedDomains = [...DEFAULT_QODER_DOMAINS],
      trustFakeIp = false,
      proxyOptions = {},
      limits = {},
      handleTtlMs = DEFAULT_HANDLE_TTL_MS,
      baseProfilePath = undefined,
      askServer = null,
      mcpPort = null,
      redactTokens = [],
    } = spec;

    // ⑤ 强制 requireAuth 与连接/排队上限联动（R9-H 遗留）
    if (proxyOptions && proxyOptions.requireAuth === false) {
      throw makeError('requireAuth cannot be disabled in sandbox launcher', 'AUTH_REQUIRED');
    }
    const maxInflightLookups = proxyOptions?.maxInflightLookups ?? DEFAULT_PROXY_LIMITS.maxInflightLookups;
    const maxQueuedLookups = proxyOptions?.maxQueuedLookups ?? DEFAULT_PROXY_LIMITS.maxQueuedLookups;
    const maxConnections = proxyOptions?.maxConnections ?? DEFAULT_PROXY_LIMITS.maxConnections;
    if (
      !Number.isInteger(maxConnections) ||
      !Number.isInteger(maxQueuedLookups) ||
      !Number.isInteger(maxInflightLookups) ||
      maxConnections < maxQueuedLookups + maxInflightLookups
    ) {
      throw makeError(
        `maxConnections (${maxConnections}) must be >= maxQueuedLookups (${maxQueuedLookups}) + maxInflightLookups (${maxInflightLookups})`,
        'INVALID_PROXY_LIMITS'
      );
    }

    // ① 复用 gen-profile.js 严格校验 PROJECT_DIR 层次、0700、属主与 .qoder-cn 隔离
    const hierarchy = validateTrustedCopyHierarchy({
      realHome,
      appDataRoot,
      copiesRoot,
      projectDir,
      projectAllowedModes: [0o700],
    });
    const { rpRealHome, rpAppDataRoot, rpCopiesRoot, rpProjectDir } = hierarchy;

    const shRes = validateSandboxDir(sandboxHome, 'SANDBOX_HOME', { realHome: rpRealHome });
    const stRes = validateSandboxDir(sandboxTmp, 'SANDBOX_TMP', { realHome: rpRealHome });
    const stageRes = validateSandboxDir(stagingRoot, 'STAGING_ROOT', { realHome: rpRealHome });
    if (!stageRes.path.startsWith(rpAppDataRoot + '/')) {
      throw makeError('STAGING_ROOT must be inside APP_DATA_ROOT', 'OUTSIDE_APP_DATA_ROOT');
    }
    assertNonOverlapping([
      { label: 'SANDBOX_HOME', path: shRes.path },
      { label: 'COPIES_ROOT', path: rpCopiesRoot },
      { label: 'SANDBOX_TMP', path: stRes.path },
      { label: 'STAGING_ROOT', path: stageRes.path },
    ]);

    if (typeof cliBin !== 'string' || !cliBin) {
      throw makeError('cliBin is required', 'INVALID_PATH');
    }
    const absCliBin = path.resolve(cliBin);
    validatePathChars(absCliBin, 'CLI_BIN');
    fs.accessSync(absCliBin, fs.constants.R_OK);

    // ④ 构造并严格校验 CLI 权限参数（放宽则拒启）
    const cliArgs = buildQoderCliArgs({
      projectDir: rpProjectDir,
      mode,
      permissionMode,
      tools,
      disallowedTools,
      model,
      extraArgs,
    });

    // ③ 解析 ulimit 与墙钟限额
    const effectiveLimits = resolveEffectiveLimits(limits);

    // ② 每次启动重建 SANDBOX_HOME/.qoder-cn 符号链接并校验
    rebuildSandboxHomeSymlinks({ sandboxHome: shRes.path, realHome: rpRealHome });

    // ⑤ 创建并启动本次运行独占的域代理租约（requireAuth: true）
    const proxy = proxyFactory({
      ...proxyOptions,
      allowedDomains,
      allowedPorts: [443],
      trustFakeIp: trustFakeIp === true,
      requireAuth: true,
      maxConnections,
      maxQueuedLookups,
      maxInflightLookups,
      ...(lookup ? { lookup } : {}),
      ...(dial ? { dial } : {}),
    });

    if (spec && spec.mcpPort !== undefined && spec.mcpPort !== null) {
      throw makeError('Bare mcpPort is forbidden; pass askServer instead', 'BARE_MCP_PORT_FORBIDDEN');
    }

    let effectiveMcpPort = null;
    let mcpToken = null;
    if (askServer !== null && askServer !== undefined) {
      if (
        typeof askServer !== 'object'
        || !Number.isInteger(askServer.port)
        || askServer.port < 1024
        || askServer.port > 65535
        || typeof askServer.revoke !== 'function'
        || typeof askServer.close !== 'function'
        || typeof askServer.getAuthToken !== 'function'
      ) {
        throw makeError('Invalid askServer in launcher spec', 'INVALID_ASK_SERVER');
      }
      effectiveMcpPort = askServer.port;
      mcpToken = askServer.getAuthToken();
    }

    const handleId = 'r9-' + crypto.randomBytes(12).toString('hex');
    const profilePath = path.join(stRes.path, `qoder-${handleId}.sb`);
    let proxyPort;
    let generated;
    try {
      proxyPort = await proxy.listen();
      generated = generateQoderProfile({
        realHome: rpRealHome,
        appDataRoot: rpAppDataRoot,
        copiesRoot: rpCopiesRoot,
        sandboxHome: shRes.path,
        projectDir: rpProjectDir,
        sandboxTmp: stRes.path,
        proxyPort,
        ...(effectiveMcpPort !== null ? { mcpPort: effectiveMcpPort } : {}),
        ...(baseProfilePath ? { baseProfilePath } : {}),
        outputPath: profilePath,
      });
    } catch (err) {
      try { await proxy.close(); } catch (_) {}
      try { fs.unlinkSync(profilePath); } catch (_) {}
      throw err;
    }

    const proxyUrl = `http://my-agent:${proxy.credential}@127.0.0.1:${proxyPort}`;
    const env = Object.freeze({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: shRes.path,
      TMPDIR: stRes.path,
      LANG: 'en_US.UTF-8',
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost',
    });

    const createdAt = now();
    const expiresAt = createdAt + handleTtlMs;
    const policyDigest = sha256Hex(JSON.stringify({
      profileHash: sha256Hex(generated.profileText),
      cliBin: absCliBin,
      cliArgs,
      limits: effectiveLimits,
      allowedDomains,
      trustFakeIp: trustFakeIp === true,
      requireAuth: true,
      proxyPort,
      mcpPort: effectiveMcpPort,
      dirIdentities: generated.dirIdentities,
    }));

    const rec = {
      handleId,
      policyDigest,
      createdAt,
      expiresAt,
      rpRealHome,
      rpAppDataRoot,
      rpCopiesRoot,
      rpProjectDir,
      rpSandboxHome: shRes.path,
      rpSandboxTmp: stRes.path,
      rpStagingRoot: stageRes.path,
      cliBin: absCliBin,
      cliArgs: Object.freeze([...cliArgs]),
      limits: effectiveLimits,
      proxy,
      proxyPort,
      askServer: askServer || null,
      mcpPort: effectiveMcpPort,
      mcpToken,
      redactTokens: Array.isArray(redactTokens) ? redactTokens.filter((t) => typeof t === 'string' && t) : [],
      profilePath,
      sbArgs: Object.freeze([...generated.sbArgs]),
      dirIdentities: generated.dirIdentities,
      env,
      probed: false,
      probeOk: false,
      probeResult: null,
      launched: false,
      running: false,
      stopped: false,
      disposed: false,
      timedOut: false,
      child: null,
      pgid: 0,
      exitCode: null,
      signal: null,
      wallTimer: null,
      donePromise: null,
      orphanCheckPassed: false,
      lastOrphanPids: [],
      portReleased: false,
      frozenStaging: null,
      handle: null,
    };

    // 仅向调用方暴露不可篡改的不透明句柄（绝不暴露代理凭证或内部可变字段）
    const handle = Object.freeze({
      handleId,
      policyDigest,
      createdAt,
      expiresAt,
      proxyPort,
      projectDir: rpProjectDir,
      sandboxHome: shRes.path,
      proxyRevoked: () => rec.proxy.revoked,
      proxyCounters: () => rec.proxy.getCounters(),
    });
    rec.handle = handle;
    records.set(handleId, rec);
    return handle;
  }

  async function probe(handle) {
    const rec = requireRecord(handle);
    if (rec.disposed) throw makeError('Handle already disposed', 'HANDLE_DISPOSED');
    if (rec.launched) throw makeError('Handle already launched', 'HANDLE_ALREADY_USED');
    if (now() > rec.expiresAt) throw makeError('Prepared handle expired', 'HANDLE_EXPIRED');

    // 启动前再校验目录身份与 SANDBOX_HOME 符号链接
    validateTrustedCopyHierarchy({
      realHome: rec.rpRealHome,
      appDataRoot: rec.rpAppDataRoot,
      copiesRoot: rec.rpCopiesRoot,
      projectDir: rec.rpProjectDir,
      projectAllowedModes: [0o700],
    });
    verifyPreLaunchIdentities(rec.dirIdentities);
    verifySandboxHomeSymlinks({ sandboxHome: rec.rpSandboxHome, realHome: rec.rpRealHome });
    validateQoderCliArgs(rec.cliArgs, { projectDir: rec.rpProjectDir });

    const res = await probeRunner({
      handleId: rec.handleId,
      policyDigest: rec.policyDigest,
      rpRealHome: rec.rpRealHome,
      rpProjectDir: rec.rpProjectDir,
      rpSandboxHome: rec.rpSandboxHome,
      rpSandboxTmp: rec.rpSandboxTmp,
      cliBin: rec.cliBin,
      cliArgs: rec.cliArgs,
      sbArgs: rec.sbArgs,
      env: rec.env,
      limits: rec.limits,
      dirIdentities: rec.dirIdentities,
      proxy: rec.proxy,
    });
    rec.probed = true;
    rec.probeOk = Boolean(res && res.ok === true);
    rec.probeResult = res || { ok: false, reason: 'EMPTY_PROBE_RESULT' };
    return rec.probeResult;
  }

  async function launch(handle, { promptInput = null } = {}) {
    const rec = requireRecord(handle);
    if (rec.disposed) throw makeError('Handle already disposed', 'HANDLE_DISPOSED');
    if (rec.launched) throw makeError('Handle already launched (single-use)', 'HANDLE_ALREADY_USED');
    if (now() > rec.expiresAt) throw makeError('Prepared handle expired', 'HANDLE_EXPIRED');
    if (!rec.probed) throw makeError('probe(handle) must succeed before launch', 'PROBE_REQUIRED');
    if (!rec.probeOk) throw makeError('probe(handle) failed; refusing to launch', 'PROBE_FAILED');
    if (rec.proxy.revoked) throw makeError('Proxy lease already revoked', 'PROXY_REVOKED');

    // ① + ② + ④ 真正 spawn 前做最后一次全量复验（防 TOCTOU / 篡改）
    validateTrustedCopyHierarchy({
      realHome: rec.rpRealHome,
      appDataRoot: rec.rpAppDataRoot,
      copiesRoot: rec.rpCopiesRoot,
      projectDir: rec.rpProjectDir,
      projectAllowedModes: [0o700],
    });
    verifyPreLaunchIdentities(rec.dirIdentities);
    verifySandboxHomeSymlinks({ sandboxHome: rec.rpSandboxHome, realHome: rec.rpRealHome });
    validateQoderCliArgs(rec.cliArgs, { projectDir: rec.rpProjectDir });

    // ③ 经 /bin/sh ulimit 包装再 exec /usr/bin/sandbox-exec
    const spawnSpec = buildUlimitSpawnSpec({
      limits: rec.limits,
      command: '/usr/bin/sandbox-exec',
      args: [...rec.sbArgs, rec.cliBin, ...rec.cliArgs],
    });

    rec.launched = true;
    rec.running = true;

    const child = spawnFn(spawnSpec.command, spawnSpec.args, {
      cwd: rec.rpProjectDir,
      env: { ...rec.env },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    rec.child = child;
    rec.pgid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : 0;

    if (promptInput !== null && promptInput !== undefined && child.stdin) {
      try {
        child.stdin.write(String(promptInput));
        child.stdin.end();
      } catch (_) {}
    }

    const runHandle = {
      handleId: rec.handleId,
      pid: child.pid || 0,
      child,
      get exitCode() { return rec.exitCode; },
      get signal() { return rec.signal; },
      get timedOut() { return rec.timedOut; },
      done: null,
    };

    rec.donePromise = new Promise((resolve) => {
      let settled = false;
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        if (rec.wallTimer) {
          clearTimeout(rec.wallTimer);
          rec.wallTimer = null;
        }
        rec.running = false;
        rec.exitCode = code;
        rec.signal = signal;
        resolve({
          exitCode: code,
          signal,
          timedOut: rec.timedOut,
        });
      };
      child.once('close', (code, signal) => finish(code, signal));
      child.once('error', () => finish(-1, null));
    });
    runHandle.done = rec.donePromise;

    // ③ 墙钟限时：超时先撤销代理再终止进程组
    rec.wallTimer = setTimeout(() => {
      if (!rec.running) return;
      rec.timedOut = true;
      rec.proxy.revoke();
      killCliProcGroup(child, { graceMs: killGraceMs, maxWaitMs: killMaxWaitMs }).catch(() => {});
    }, rec.limits.wallTimeoutMs);

    return runHandle;
  }

  async function runOrphanScan(rec) {
    const matchTokens = [rec.rpSandboxHome, rec.profilePath];
    let lastPids = [];
    for (let attempt = 0; attempt < orphanScanRetries; attempt += 1) {
      try {
        lastPids = await processScanner({
          pgid: rec.pgid,
          pid: rec.child ? rec.child.pid : 0,
          sandboxHome: rec.rpSandboxHome,
          projectDir: rec.rpProjectDir,
          profilePath: rec.profilePath,
          matchTokens,
        });
      } catch (_) {
        // fail-closed：扫描器失败视为未通过
        rec.orphanCheckPassed = false;
        rec.lastOrphanPids = [-1];
        return { passed: false, orphanPids: [-1] };
      }
      if (Array.isArray(lastPids) && lastPids.length === 0 && !isProcGroupAlive(rec.pgid)) {
        rec.orphanCheckPassed = true;
        rec.lastOrphanPids = [];
        return { passed: true, orphanPids: [] };
      }
      for (const opid of lastPids) {
        if (Number.isInteger(opid) && opid > 0 && opid !== process.pid) {
          killPidFn(opid, 'SIGKILL');
        }
      }
      if (rec.pgid > 0) {
        try { process.kill(-rec.pgid, 'SIGKILL'); } catch (_) {}
      }
      if (attempt + 1 < orphanScanRetries) {
        await sleep(orphanScanIntervalMs);
      }
    }
    rec.orphanCheckPassed = false;
    rec.lastOrphanPids = Array.isArray(lastPids) ? [...lastPids] : [-1];
    return { passed: false, orphanPids: rec.lastOrphanPids };
  }

  async function stopAndWait(handle) {
    const rec = requireRecord(handle);
    if (rec.wallTimer) {
      clearTimeout(rec.wallTimer);
      rec.wallTimer = null;
    }

    // ⑦ 第一步：先撤销代理与反问监听（立刻切断所有活跃连接，但保持监听并拒绝新请求，防止端口被抢占）
    rec.proxy.revoke();
    if (rec.askServer) {
      try { rec.askServer.revoke(); } catch (_) {}
    }

    // 第二步：终止并等待整个进程组退出
    if (rec.child && rec.running) {
      await killCliProcGroup(rec.child, { graceMs: killGraceMs, maxWaitMs: killMaxWaitMs });
    }
    if (rec.donePromise) {
      await Promise.race([rec.donePromise, sleep(killMaxWaitMs + 200)]);
    }
    rec.running = false;

    // ⑦ 第三步：孤儿进程扫描；只有扫描通过后才 close 释放端口
    const scan = rec.launched ? await runOrphanScan(rec) : { passed: true, orphanPids: [] };
    if (scan.passed) {
      rec.stopped = true;
      await rec.proxy.close();
      if (rec.askServer) {
        if (typeof rec.askServer.markOrphanScanPassed === 'function') {
          rec.askServer.markOrphanScanPassed();
        }
        await rec.askServer.close();
      }
      rec.portReleased = true;
      return {
        stopped: true,
        orphanCheckPassed: true,
        orphanPids: [],
        portHeld: false,
        timedOut: rec.timedOut,
        exitCode: rec.exitCode,
        signal: rec.signal,
      };
    }

    // 孤儿仍存：端口保持监听并拒绝连接（F-P2-7）
    rec.stopped = false;
    rec.portReleased = false;
    return {
      stopped: false,
      orphanCheckPassed: false,
      orphanPids: scan.orphanPids,
      portHeld: true,
      timedOut: rec.timedOut,
      exitCode: rec.exitCode,
      signal: rec.signal,
    };
  }

  async function freeze(handle) {
    const rec = requireRecord(handle);
    if (rec.disposed) throw makeError('Handle already disposed', 'HANDLE_DISPOSED');
    if (rec.running) {
      throw makeError('Cannot freeze candidate while writer process is still running', 'CANNOT_FREEZE_ACTIVE');
    }
    if (rec.launched && !rec.orphanCheckPassed) {
      throw makeError('Cannot freeze candidate while orphan processes remain', 'ORPHANS_REMAINING', {
        orphanPids: rec.lastOrphanPids,
      });
    }
    if (rec.frozenStaging) return rec.frozenStaging;

    const frozen = freezeCandidateToStaging({
      runId: rec.handleId,
      sourceDir: rec.rpProjectDir,
      stagingRoot: rec.rpStagingRoot,
      realHome: rec.rpRealHome,
      appDataRoot: rec.rpAppDataRoot,
      copiesRoot: rec.rpCopiesRoot,
      maxTotalBytes: rec.limits.maxFreezeTotalBytes,
      maxFileCount: rec.limits.maxFreezeFileCount,
    });
    rec.frozenStaging = frozen;
    return frozen;
  }

  function readSanitizedLogs(handle, opts = {}) {
    const rec = requireRecord(handle);
    const creds = [
      rec.proxy.credential,
      ...(Array.isArray(opts.credentials) ? opts.credentials : []),
    ].filter(Boolean);
    const mcpTokens = [
      rec.mcpToken,
      ...(rec.redactTokens || []),
      ...(Array.isArray(opts.mcpTokens) ? opts.mcpTokens : []),
    ].filter(Boolean);
    return readSandboxLogsSanitized(rec.rpSandboxHome, { ...opts, credentials: creds, mcpTokens });
  }

  async function dispose(handle, { cleanupStaging = false, forceReleasePort = false } = {}) {
    const rec = requireRecord(handle);
    if (rec.wallTimer) {
      clearTimeout(rec.wallTimer);
      rec.wallTimer = null;
    }

    if (rec.launched && !rec.orphanCheckPassed) {
      await stopAndWait(handle);
    } else if (!rec.portReleased) {
      rec.proxy.revoke();
      await rec.proxy.close();
      if (rec.askServer) {
        rec.askServer.revoke();
        if (typeof rec.askServer.markOrphanScanPassed === 'function') rec.askServer.markOrphanScanPassed();
        await rec.askServer.close({ force: true });
      }
      rec.portReleased = true;
    }

    if (rec.launched && !rec.orphanCheckPassed) {
      if (forceReleasePort) {
        await rec.proxy.close();
        if (rec.askServer) {
          await rec.askServer.close({ force: true });
        }
        rec.portReleased = true;
      } else {
        // F-P2-7：孤儿未清前不释放端口，也不删除句柄记录以便再次 stopAndWait / dispose
        return {
          disposed: false,
          portReleased: false,
          orphanCheckPassed: false,
          orphanPids: rec.lastOrphanPids,
        };
      }
    }

    try { fs.unlinkSync(rec.profilePath); } catch (_) {}
    if (cleanupStaging && rec.frozenStaging) {
      cleanupReadOnlyStagingDir(rec.frozenStaging.stagingDir);
      rec.frozenStaging = null;
    }
    rec.disposed = true;
    return {
      disposed: true,
      portReleased: rec.portReleased,
      orphanCheckPassed: rec.orphanCheckPassed || !rec.launched,
      orphanPids: [],
    };
  }

  return {
    prepare,
    probe,
    launch,
    stopAndWait,
    freeze,
    readSanitizedLogs,
    dispose,
  };
}

module.exports = {
  QODER_READONLY_LINKS,
  QODER_WRITABLE_SUBDIRS,
  ALLOWED_PERMISSION_MODES,
  ALLOWED_WRITER_TOOLS,
  REQUIRED_DISALLOWED_TOOLS,
  DEFAULT_QODER_DOMAINS,
  DEFAULT_PROXY_LIMITS,
  DEFAULT_LIMITS,
  ULIMIT_WRAPPER_SCRIPT,
  rebuildSandboxHomeSymlinks,
  verifySandboxHomeSymlinks,
  buildQoderCliArgs,
  validateQoderCliArgs,
  resolveEffectiveLimits,
  buildUlimitSpawnSpec,
  redactProxyCredentials,
  readSandboxLogsSanitized,
  freezeCandidateToStaging,
  verifyFrozenStaging,
  cleanupReadOnlyStagingDir,
  scanOrphanProcesses,
  defaultProbeRunner,
  createSandboxLauncher,
};
