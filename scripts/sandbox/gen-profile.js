#!/usr/bin/env node
'use strict';
// Sandbox profile generator & strict fail-closed parameter validator
// (R9-G: F-P1-2, F-P1-3, F-P2-10, F-P2-11; R9-G2: J-P1-2, J-P2-3).
//
// Responsibilities:
// 1. Fail-closed trusted root hierarchy enforcement (J-P1-2):
//    - Mandatory `appDataRoot` & `copiesRoot` (no boolean bypass switches).
//    - Every path component from `/` to leaf MUST be a real directory (zero symlinks
//      anywhere in the ancestor chain) and match `fs.realpathSync.native` canonically
//      (rejects case variants, NFC/NFD variants, symlinks, `..`, trailing slashes).
//    - `appDataRoot`, `copiesRoot`, every intermediate directory between them,
//      `SANDBOX_HOME`, and `SANDBOX_TMP` MUST be owned by current UID with mode 0700.
//    - `PROJECT_DIR` MUST be a direct leaf child of `copiesRoot` (never `copiesRoot`
//      itself, never nested deeper, never a sibling with similar prefix, never Desktop,
//      never host repo or its parent), owned by current UID with mode 0700 (Qoder) or
//      0500|0700 (frozen read-only test-runner copy).
// 2. Overlap checks use canonical realpath + case folding + NFC/NFD normalization (J-P2-3),
//    including `REAL_HOME/.qoder-cn` when present.
// 3. Reject any path containing protected segments (F-P1-2) with case-folded + NFC/NFD checks.
// 4. Snapshot directory identities (`dev`, `ino`, `uid`, `mode`) across the full chain and
//    expose `verifyPreLaunchIdentities()` to detect TOCTOU / symlink-race swaps before launch.
// 5. Assert base profile enforces `(deny default)` and never `(allow default)` (F-P2-11).
// 6. Generate exact `(allow file-read-metadata (literal "<ancestor>"))` rules dynamically.

const fs = require('fs');
const path = require('path');

const DEFAULT_QODER_PROFILE = path.resolve(__dirname, 'qoder-product.sb');
const DEFAULT_TEST_RUNNER_PROFILE = path.resolve(__dirname, 'test-runner.sb');

// Strict safe ASCII path charset for SBPL `(literal "...")`:
// Allows spaces (e.g. "/Users/.../Library/Application Support/..."), alphanumeric,
// and safe path punctuation; forbids quotes, backslashes, parens, semicolons,
// regex/glob metacharacters, non-ASCII (incl. NFC/NFD Unicode), and control chars.
const SAFE_PATH_RE = /^\/[A-Za-z0-9._/@ +\-~]+$/;
const SBPL_META_RE = /["\\();*?[\]{}$`|<>&]/;

const PROTECTED_EXACT_SEGMENTS = new Set([
  '.git',
  '.my-agent',
  '.npmrc',
  '.pnpmfile.cjs',
  '.envrc',
  '.vscode',
  '.idea',
  '.husky',
  '.mcp.json',
  'node_modules',
]);

function makeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function canonicalRealpath(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function resolveExistingRealpath(p) {
  if (typeof p !== 'string' || p.length === 0) return '';
  const clean = path.posix.normalize(p);
  try {
    return canonicalRealpath(clean);
  } catch (_) {
    // Path does not exist yet: resolve longest existing ancestor via native realpath
    // and re-attach remaining segments so symlinked ancestors still canonicalize.
    const tail = [];
    let cur = clean;
    while (cur && cur !== '/' && cur !== '.') {
      tail.unshift(path.posix.basename(cur));
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      try {
        const rpParent = canonicalRealpath(cur);
        return path.posix.join(rpParent, ...tail);
      } catch (_) {}
    }
    return clean;
  }
}

function normalizeOverlapKey(p, form) {
  const resolved = resolveExistingRealpath(p);
  const stripped = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
  return stripped.normalize(form).toLowerCase();
}

function assertBasicAbsPath(p, label = 'path') {
  if (typeof p !== 'string' || p.length === 0) {
    throw makeError(`${label}: empty path`, 'INVALID_PATH');
  }
  if (!p.startsWith('/')) {
    throw makeError(`${label}: must be absolute (${p})`, 'INVALID_PATH');
  }
  if (p.includes('\0') || p.includes('\n') || p.includes('\r')) {
    throw makeError(`${label}: contains control characters`, 'INVALID_CHARSET');
  }
  if (p.length > 1 && p.endsWith('/')) {
    throw makeError(`${label}: trailing slash not allowed (${p})`, 'INVALID_PATH');
  }
  if (p.includes('//')) {
    throw makeError(`${label}: contains empty path segment (${p})`, 'INVALID_PATH');
  }
  const segs = p.split('/');
  if (segs.includes('..') || segs.includes('.')) {
    throw makeError(`${label}: contains relative segment (${p})`, 'INVALID_PATH');
  }
  if (SBPL_META_RE.test(p)) {
    throw makeError(`${label}: contains disallowed SBPL/path characters (${p})`, 'INVALID_CHARSET');
  }
  return p;
}

function validatePathChars(p, label = 'path') {
  assertBasicAbsPath(p, label);
  if (!SAFE_PATH_RE.test(p)) {
    throw makeError(`${label}: contains disallowed SBPL/path characters (${p})`, 'INVALID_CHARSET');
  }
  return p;
}

function assertNoSymlinkChain(rawPath, label = 'path') {
  assertBasicAbsPath(rawPath, label);
  if (rawPath === '/') {
    throw makeError(`${label}: cannot be /`, 'INVALID_PATH');
  }
  const parts = rawPath.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += '/' + part;
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      throw makeError(
        `${label}: path component missing (${cur}): ${e.code || e.message}`,
        e.code || 'ENOENT'
      );
    }
    if (st.isSymbolicLink()) {
      throw makeError(`${label}: symlink forbidden in path chain at ${cur} (${rawPath})`, 'SYMLINK_FORBIDDEN');
    }
    if (!st.isDirectory()) {
      throw makeError(`${label}: path component is not a directory at ${cur} (${rawPath})`, 'NOT_DIRECTORY');
    }
  }
  const rp = canonicalRealpath(rawPath);
  if (rp !== rawPath) {
    throw makeError(
      `${label}: non-canonical path (case, NFC/NFD, or symlink mismatch): input="${rawPath}", canonical="${rp}"`,
      'NON_CANONICAL_PATH'
    );
  }
  validatePathChars(rp, label);
  return rp;
}

function validateDirModeAndOwner(dirPath, label, allowedModes = [0o700]) {
  const st = fs.lstatSync(dirPath);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw makeError(`${label}: must be a real directory (${dirPath})`, 'NOT_DIRECTORY');
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw makeError(`${label}: owner uid ${st.uid} !== current uid ${process.getuid()} (${dirPath})`, 'BAD_OWNER');
  }
  const mode = st.mode & 0o777;
  if (!allowedModes.includes(mode)) {
    const modeOct = mode.toString(8).padStart(4, '0');
    const expOct = allowedModes.map((m) => m.toString(8).padStart(4, '0')).join('|');
    throw makeError(`${label}: expected mode ${expOct}, got ${modeOct} (${dirPath})`, 'BAD_MODE');
  }
  return { label, path: dirPath, dev: st.dev, ino: st.ino, uid: st.uid, mode };
}

function isProtectedSegment(seg) {
  for (const form of ['NFC', 'NFD']) {
    const norm = seg.normalize(form).toLowerCase();
    if (PROTECTED_EXACT_SEGMENTS.has(norm)) return true;
    if (norm.startsWith('.yarnrc')) return true;
    if (norm.startsWith('.qoder')) return true;
  }
  return false;
}

function assertProjectDirSafe(projectDir) {
  validatePathChars(projectDir, 'PROJECT_DIR');
  const segs = projectDir.split('/').filter(Boolean);
  for (const seg of segs) {
    if (isProtectedSegment(seg)) {
      throw makeError(
        `PROJECT_DIR contains protected path segment "${seg}" (${projectDir})`,
        'PROTECTED_SEGMENT'
      );
    }
  }
  return projectDir;
}

function pathsOverlap(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  for (const form of ['NFC', 'NFD']) {
    const na = normalizeOverlapKey(a, form);
    const nb = normalizeOverlapKey(b, form);
    if (na === nb) return true;
    if (na === '/' || nb === '/') return true;
    if (na.startsWith(nb + '/') || nb.startsWith(na + '/')) return true;
  }
  return false;
}

function isEqualOrAncestorPath(candidate, target) {
  for (const form of ['NFC', 'NFD']) {
    const nc = normalizeOverlapKey(candidate, form);
    const nt = normalizeOverlapKey(target, form);
    if (nc === nt || nt.startsWith(nc + '/')) return true;
  }
  return false;
}

function assertNonOverlapping(dirs) {
  for (let i = 0; i < dirs.length; i += 1) {
    for (let j = i + 1; j < dirs.length; j += 1) {
      const a = dirs[i].path;
      const b = dirs[j].path;
      if (pathsOverlap(a, b)) {
        throw makeError(
          `Overlapping sandbox dirs: ${dirs[i].label} (${a}) and ${dirs[j].label} (${b})`,
          'OVERLAPPING_DIRS'
        );
      }
    }
  }
}

function assertNotForbiddenHomePaths(rpDir, label, rpRealHome) {
  if (!rpRealHome) return;
  if (isEqualOrAncestorPath(rpDir, rpRealHome)) {
    throw makeError(`${label}: cannot be REAL_HOME or its ancestor (${rpDir})`, 'FORBIDDEN_DIR');
  }
  const qoderCn = path.join(rpRealHome, '.qoder-cn');
  if (pathsOverlap(rpDir, qoderCn)) {
    throw makeError(`${label}: overlaps with ${qoderCn} (${rpDir})`, 'FORBIDDEN_DIR');
  }
}

function validateSandboxDir(p, label, { realHome } = {}) {
  const rp = assertNoSymlinkChain(p, label);
  const identity = validateDirModeAndOwner(rp, label, [0o700]);
  if (realHome) {
    const rpHome = assertNoSymlinkChain(realHome, 'REAL_HOME');
    assertNotForbiddenHomePaths(rp, label, rpHome);
  }
  return { path: rp, identity };
}

function validateTrustedCopyHierarchy({
  realHome,
  appDataRoot,
  copiesRoot,
  projectDir,
  projectAllowedModes = [0o700],
}) {
  if (typeof realHome !== 'string' || !realHome) {
    throw makeError('REAL_HOME is required', 'INVALID_PATH');
  }
  if (typeof appDataRoot !== 'string' || !appDataRoot) {
    throw makeError('appDataRoot is required (fail-closed)', 'MISSING_TRUSTED_ROOT');
  }
  if (typeof copiesRoot !== 'string' || !copiesRoot) {
    throw makeError('copiesRoot is required (fail-closed)', 'MISSING_TRUSTED_ROOT');
  }
  if (typeof projectDir !== 'string' || !projectDir) {
    throw makeError('projectDir is required', 'INVALID_PATH');
  }

  const rpRealHome = assertNoSymlinkChain(realHome, 'REAL_HOME');
  const desktopDir = path.join(rpRealHome, 'Desktop');

  const rpAppDataRoot = assertNoSymlinkChain(appDataRoot, 'APP_DATA_ROOT');
  assertNotForbiddenHomePaths(rpAppDataRoot, 'APP_DATA_ROOT', rpRealHome);
  if (pathsOverlap(rpAppDataRoot, desktopDir)) {
    throw makeError(`APP_DATA_ROOT: cannot overlap Desktop (${rpAppDataRoot})`, 'FORBIDDEN_DIR');
  }
  assertProjectDirSafe(rpAppDataRoot);

  const rpCopiesRoot = assertNoSymlinkChain(copiesRoot, 'COPIES_ROOT');
  assertNotForbiddenHomePaths(rpCopiesRoot, 'COPIES_ROOT', rpRealHome);
  if (pathsOverlap(rpCopiesRoot, desktopDir)) {
    throw makeError(`COPIES_ROOT: cannot overlap Desktop (${rpCopiesRoot})`, 'FORBIDDEN_DIR');
  }
  if (!rpCopiesRoot.startsWith(rpAppDataRoot + '/')) {
    throw makeError(
      `COPIES_ROOT (${rpCopiesRoot}) must be strictly inside APP_DATA_ROOT (${rpAppDataRoot})`,
      'OUTSIDE_APP_DATA_ROOT'
    );
  }
  assertProjectDirSafe(rpCopiesRoot);

  // Verify every app-managed directory from APP_DATA_ROOT down to COPIES_ROOT inclusive
  // is a real 0700 directory owned by current UID, and snapshot dev+ino+uid+mode.
  const identities = [];
  identities.push(validateDirModeAndOwner(rpAppDataRoot, 'APP_DATA_ROOT', [0o700]));
  const copiesRelSegs = path.relative(rpAppDataRoot, rpCopiesRoot).split('/').filter(Boolean);
  let cur = rpAppDataRoot;
  for (let i = 0; i < copiesRelSegs.length; i += 1) {
    cur = path.join(cur, copiesRelSegs[i]);
    const stepLabel = i === copiesRelSegs.length - 1 ? 'COPIES_ROOT' : `COPIES_ANCESTOR_${i}`;
    identities.push(validateDirModeAndOwner(cur, stepLabel, [0o700]));
  }

  const rpProjectDir = assertNoSymlinkChain(projectDir, 'PROJECT_DIR');
  assertNotForbiddenHomePaths(rpProjectDir, 'PROJECT_DIR', rpRealHome);
  if (pathsOverlap(rpProjectDir, desktopDir)) {
    throw makeError(`PROJECT_DIR: cannot overlap Desktop (${rpProjectDir})`, 'OUTSIDE_COPIES_ROOT');
  }
  if (rpProjectDir === rpCopiesRoot) {
    throw makeError(`PROJECT_DIR cannot be COPIES_ROOT itself (${rpProjectDir})`, 'OUTSIDE_COPIES_ROOT');
  }
  if (path.dirname(rpProjectDir) !== rpCopiesRoot) {
    throw makeError(
      `PROJECT_DIR (${rpProjectDir}) must be a direct leaf copy root under COPIES_ROOT (${rpCopiesRoot})`,
      'OUTSIDE_COPIES_ROOT'
    );
  }
  const relCopy = path.relative(rpCopiesRoot, rpProjectDir);
  if (!relCopy || relCopy === '.' || relCopy === '..' || relCopy.includes('/')) {
    throw makeError(`PROJECT_DIR (${rpProjectDir}) is not a direct leaf child of COPIES_ROOT`, 'OUTSIDE_COPIES_ROOT');
  }
  assertProjectDirSafe(rpProjectDir);
  const projectIdentity = validateDirModeAndOwner(rpProjectDir, 'PROJECT_DIR', projectAllowedModes);
  identities.push(projectIdentity);

  return {
    rpRealHome,
    rpAppDataRoot,
    rpCopiesRoot,
    rpProjectDir,
    identities,
  };
}

function verifyPreLaunchIdentities(identities) {
  if (!Array.isArray(identities) || identities.length === 0) {
    throw makeError('verifyPreLaunchIdentities: missing directory identity snapshot', 'INVALID_IDENTITIES');
  }
  for (const entry of identities) {
    if (!entry || typeof entry.path !== 'string' || !entry.label) {
      throw makeError('verifyPreLaunchIdentities: malformed identity entry', 'INVALID_IDENTITIES');
    }
    const rp = assertNoSymlinkChain(entry.path, entry.label);
    const st = fs.lstatSync(rp);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw makeError(`${entry.label}: no longer a real directory (${rp})`, 'NOT_DIRECTORY');
    }
    if (st.dev !== entry.dev || st.ino !== entry.ino) {
      throw makeError(
        `${entry.label}: TOCTOU identity mismatch on ${rp} (dev/ino changed ${entry.dev}:${entry.ino} -> ${st.dev}:${st.ino})`,
        'TOCTOU_MISMATCH'
      );
    }
    if (st.uid !== entry.uid) {
      throw makeError(`${entry.label}: owner uid changed ${entry.uid} -> ${st.uid} (${rp})`, 'BAD_OWNER');
    }
    const mode = st.mode & 0o777;
    if (mode !== entry.mode) {
      throw makeError(
        `${entry.label}: mode changed ${entry.mode.toString(8).padStart(4, '0')} -> ${mode.toString(8).padStart(4, '0')} (${rp})`,
        'BAD_MODE'
      );
    }
  }
  return true;
}

function validateExecutablePath(p, label) {
  if (typeof p !== 'string' || p.length === 0) {
    throw makeError(`${label}: empty path`, 'INVALID_PATH');
  }
  // Keep symlink path when explicitly needed (e.g. /usr/local/bin/npm), but validate charset & existence
  const abs = path.resolve(p);
  validatePathChars(abs, label);
  fs.accessSync(abs, fs.constants.R_OK);
  return abs;
}

function stripSbplComments(sbText) {
  return String(sbText)
    .split(/\r?\n/)
    .map((line) => line.replace(/;.*$/, ''))
    .join('\n');
}

function assertDenyDefaultProfile(sbText, sourceLabel = 'profile') {
  const stripped = stripSbplComments(sbText);
  if (/\(\s*allow\s+default\s*\)/.test(stripped)) {
    throw makeError(`${sourceLabel}: unsafe (allow default) is forbidden`, 'UNSAFE_PROFILE');
  }
  if (!/\(\s*deny\s+default\s*\)/.test(stripped)) {
    throw makeError(`${sourceLabel}: missing required (deny default)`, 'UNSAFE_PROFILE');
  }
  return true;
}

function collectAncestorDirs(paths) {
  const seen = new Set();
  const ordered = [];
  for (const raw of paths) {
    if (!raw) continue;
    validatePathChars(raw, 'ancestor-input');
    const parts = raw.split('/').filter(Boolean);
    // Strict ancestors only (do not include the leaf path itself or "/")
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc += '/' + parts[i];
      if (!seen.has(acc)) {
        seen.add(acc);
        ordered.push(acc);
      }
    }
  }
  return ordered;
}

function renderAncestorMetadataBlock(ancestors) {
  if (!ancestors.length) return '';
  const lines = [
    ';; --- GENERATED BY scripts/sandbox/gen-profile.js (exact ancestor file-read-metadata literals) ---',
    '(allow file-read-metadata',
    ...ancestors.map((a) => {
      validatePathChars(a, 'ancestor');
      return `  (literal "${a}")`;
    }),
    ')',
    '',
  ];
  return lines.join('\n');
}

function validatePort(port, label = 'PROXY_PORT', { min = 1, max = 65535 } = {}) {
  if (typeof port === 'boolean' || port === null || port === undefined) {
    throw makeError(`${label}: invalid TCP port (${port})`, 'INVALID_PORT');
  }
  if (typeof port === 'string' && !/^\d+$/.test(port)) {
    throw makeError(`${label}: invalid TCP port (${port})`, 'INVALID_PORT');
  }
  const n = Number(port);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw makeError(`${label}: invalid TCP port (${port})`, 'INVALID_PORT');
  }
  return n;
}

function validateMcpPort(mcpPort, proxyPort) {
  const validProxy = validatePort(proxyPort, 'PROXY_PORT', { min: 1, max: 65535 });
  const validMcp = validatePort(mcpPort, 'MCP_PORT', { min: 1024, max: 65535 });
  if (validMcp === validProxy) {
    throw makeError(`MCP_PORT (${validMcp}) must not equal PROXY_PORT (${validProxy})`, 'INVALID_PORT');
  }
  return validMcp;
}

function generateQoderProfile({
  realHome,
  appDataRoot,
  copiesRoot,
  sandboxHome,
  projectDir,
  sandboxTmp,
  proxyPort,
  mcpPort = undefined,
  baseProfilePath = DEFAULT_QODER_PROFILE,
  outputPath = null,
} = {}) {
  const hierarchy = validateTrustedCopyHierarchy({
    realHome,
    appDataRoot,
    copiesRoot,
    projectDir,
    projectAllowedModes: [0o700],
  });
  const { rpRealHome, rpCopiesRoot, rpProjectDir } = hierarchy;

  const shRes = validateSandboxDir(sandboxHome, 'SANDBOX_HOME', { realHome: rpRealHome });
  const stRes = validateSandboxDir(sandboxTmp, 'SANDBOX_TMP', { realHome: rpRealHome });

  assertNonOverlapping([
    { label: 'SANDBOX_HOME', path: shRes.path },
    { label: 'COPIES_ROOT', path: rpCopiesRoot },
    { label: 'SANDBOX_TMP', path: stRes.path },
  ]);
  assertNonOverlapping([
    { label: 'SANDBOX_HOME', path: shRes.path },
    { label: 'PROJECT_DIR', path: rpProjectDir },
    { label: 'SANDBOX_TMP', path: stRes.path },
  ]);

  const validPort = validatePort(proxyPort, 'PROXY_PORT');
  const validMcpPort = (mcpPort !== undefined && mcpPort !== null)
    ? validateMcpPort(mcpPort, validPort)
    : null;
  const baseText = fs.readFileSync(baseProfilePath, 'utf8');
  assertDenyDefaultProfile(baseText, baseProfilePath);

  const ancestors = collectAncestorDirs([shRes.path, rpProjectDir, stRes.path]);
  const generatedBlock = renderAncestorMetadataBlock(ancestors);
  const profileText = `${baseText.trimEnd()}\n\n${generatedBlock}`;

  if (outputPath) {
    fs.writeFileSync(outputPath, profileText, { mode: 0o600 });
  }

  const params = {
    REAL_HOME: rpRealHome,
    SANDBOX_HOME: shRes.path,
    PROJECT_DIR: rpProjectDir,
    SANDBOX_TMP: stRes.path,
    PROXY_PORT: String(validPort),
  };
  if (validMcpPort !== null) {
    params.MCP_PORT = String(validMcpPort);
  }
  const sbArgs = [];
  if (outputPath) sbArgs.push('-f', outputPath);
  for (const [k, v] of Object.entries(params)) {
    sbArgs.push('-D', `${k}=${v}`);
  }

  const dirIdentities = [...hierarchy.identities, shRes.identity, stRes.identity];
  return { profileText, profilePath: outputPath, params, sbArgs, ancestors, dirIdentities };
}

function generateTestRunnerProfile({
  realHome = process.env.HOME || null,
  appDataRoot,
  copiesRoot,
  projectDir,
  sandboxTmp,
  nodeBin = process.execPath,
  npmBin = '/usr/local/bin/npm',
  baseProfilePath = DEFAULT_TEST_RUNNER_PROFILE,
  outputPath = null,
} = {}) {
  const hierarchy = validateTrustedCopyHierarchy({
    realHome,
    appDataRoot,
    copiesRoot,
    projectDir,
    projectAllowedModes: [0o500, 0o700],
  });
  const { rpRealHome, rpCopiesRoot, rpProjectDir } = hierarchy;
  const stRes = validateSandboxDir(sandboxTmp, 'SANDBOX_TMP', { realHome: rpRealHome });

  assertNonOverlapping([
    { label: 'COPIES_ROOT', path: rpCopiesRoot },
    { label: 'SANDBOX_TMP', path: stRes.path },
  ]);
  assertNonOverlapping([
    { label: 'PROJECT_DIR', path: rpProjectDir },
    { label: 'SANDBOX_TMP', path: stRes.path },
  ]);

  const rpNodeBin = validateExecutablePath(canonicalRealpath(nodeBin), 'NODE_BIN');
  const absNpmBin = validateExecutablePath(npmBin, 'NPM_BIN');
  const rpNpmCliJs = validateExecutablePath(canonicalRealpath(absNpmBin), 'NPM_CLI_JS');
  // npm-cli.js lives at <npm_lib_dir>/bin/npm-cli.js
  const rpNpmLibDir = validatePathChars(path.dirname(path.dirname(rpNpmCliJs)), 'NPM_LIB_DIR');

  const baseText = fs.readFileSync(baseProfilePath, 'utf8');
  assertDenyDefaultProfile(baseText, baseProfilePath);

  const ancestors = collectAncestorDirs([
    rpProjectDir,
    stRes.path,
    rpNodeBin,
    absNpmBin,
    rpNpmCliJs,
    rpNpmLibDir,
  ]);
  const generatedBlock = renderAncestorMetadataBlock(ancestors);
  const profileText = `${baseText.trimEnd()}\n\n${generatedBlock}`;

  if (outputPath) {
    fs.writeFileSync(outputPath, profileText, { mode: 0o600 });
  }

  const params = {
    PROJECT_DIR: rpProjectDir,
    SANDBOX_TMP: stRes.path,
    NODE_BIN: rpNodeBin,
    NPM_BIN: absNpmBin,
    NPM_CLI_JS: rpNpmCliJs,
    NPM_LIB_DIR: rpNpmLibDir,
  };
  const sbArgs = [];
  if (outputPath) sbArgs.push('-f', outputPath);
  for (const [k, v] of Object.entries(params)) {
    sbArgs.push('-D', `${k}=${v}`);
  }

  const dirIdentities = [...hierarchy.identities, stRes.identity];
  return { profileText, profilePath: outputPath, params, sbArgs, ancestors, dirIdentities };
}

module.exports = {
  DEFAULT_QODER_PROFILE,
  DEFAULT_TEST_RUNNER_PROFILE,
  SAFE_PATH_RE,
  canonicalRealpath,
  resolveExistingRealpath,
  stripSbplComments,
  validatePathChars,
  assertNoSymlinkChain,
  isProtectedSegment,
  assertProjectDirSafe,
  pathsOverlap,
  assertNonOverlapping,
  validateSandboxDir,
  validateTrustedCopyHierarchy,
  verifyPreLaunchIdentities,
  assertDenyDefaultProfile,
  collectAncestorDirs,
  renderAncestorMetadataBlock,
  validatePort,
  validateMcpPort,
  generateQoderProfile,
  generateTestRunnerProfile,
};
