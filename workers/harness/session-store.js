'use strict';
// R9-P3（二期 L3）：写手会话私有索引 + 能力准入记录。
//
// 契约来源：docs/round9-phase2-arch.md §2、§2.1、§2.2；冻结事件契约见
// docs/handoff-r9-p1f.md（session.opened 只允许 attempt 作用域，
// session.invalidated 允许 project / run 作用域）。
//
// 这个模块只做宿主侧记账与门禁，不启动任何 CLI、不联网、不碰凭证：
//   · 会话键 = spaceId / bindingEpoch / bindingIdentity / memberId / role / verifiedFamily
//   · 私有索引保存 CLI 与协议版本、能力证据版本、原生会话 ID、私有数据目录及其散列、
//     稳定 cwd 身份、最后已提交检查点、活跃尝试与待核对用量
//   · 加载前逐项核对；任一不符 → 落 session.invalidated 并把目录封存走，从笔记新开
//   · 孤儿扫描没通过 → 拒绝重启（端口保持拒绝由 launcher 负责，这里只挡门禁）
//   · 撤销时删不掉私有会话目录 → 该 (space, member, writer) 禁止派工
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { canonicalRealpath, assertNoSymlinkChain, pathsOverlap } = require('../../scripts/sandbox/gen-profile');

const SCHEMA_VERSION = 1;

const SESSION_ROLES = Object.freeze(['writer', 'reviewer', 'chat']);
const LOAD_MODES = Object.freeze(['acp-resume', 'native-resume', 'new-from-notes']);
const CAPABILITIES = LOAD_MODES;
const KEY_FIELDS = Object.freeze([
  'spaceId', 'bindingEpoch', 'bindingIdentity', 'memberId', 'role', 'verifiedFamily',
]);

const SPACE_ID_RE = /^(?:casual|spc-[a-z0-9_-]{4,48})$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const METHOD_RE = /^[a-z][a-z0-9-]{0,31}$/;
const REASON_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

// R9-P6W：qoderclicn 1.1.96 实测准入基线（依据 R9-P6 零模型探针与 R9-P6B 受控 1 次真机验收）。
const QODER_1_1_96_ADMISSION = Object.freeze({
  cliVersion: '1.1.96',
  protocolVersion: 1,
  capability: 'new-from-notes',
  evidenceRef: 'docs/test-r9-p6b.md#qoderclicn-1.1.96',
  meta: Object.freeze({
    cliBin: 'qoderclicn',
    askSupported: false,
    mcpServersAllowed: Object.freeze([]),
    verifiedTools: Object.freeze(['Read', 'Edit', 'Write', 'Glob', 'Grep']),
    probeReport: 'docs/handoff-r9-p6.md',
    liveTestReport: 'docs/test-r9-p6b.md',
  }),
});

function makeError(message, code, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function fail(code, message, extra) {
  throw makeError(message, code, extra);
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// ---------------------------------------------------------------- 会话键

function makeSessionKey(parts) {
  if (!parts || typeof parts !== 'object' || Array.isArray(parts)) fail('INVALID_KEY', '会话键必须是对象');
  const keys = Object.keys(parts).sort();
  const expected = KEY_FIELDS.slice().sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) {
    fail('INVALID_KEY', `会话键字段必须恰好是 ${KEY_FIELDS.join('/')}，实际 ${keys.join('/')}`);
  }
  const { spaceId, bindingEpoch, bindingIdentity, memberId, role, verifiedFamily } = parts;
  if (typeof spaceId !== 'string' || !SPACE_ID_RE.test(spaceId)) fail('INVALID_KEY', `spaceId 非法: ${spaceId}`);
  if (!Number.isSafeInteger(bindingEpoch) || bindingEpoch < 0) fail('INVALID_KEY', `bindingEpoch 非法: ${bindingEpoch}`);
  for (const [name, value] of [['bindingIdentity', bindingIdentity], ['memberId', memberId], ['verifiedFamily', verifiedFamily]]) {
    if (typeof value !== 'string' || !ID_RE.test(value)) fail('INVALID_KEY', `${name} 非法: ${value}`);
  }
  if (!SESSION_ROLES.includes(role)) fail('INVALID_KEY', `role 非法: ${role}`);
  const normalized = { spaceId, bindingEpoch, bindingIdentity, memberId, role, verifiedFamily };
  const canonical = KEY_FIELDS.map((f) => String(normalized[f])).join('\u0000');
  return { keyId: 's-' + sha256Hex(canonical).slice(0, 32), canonical, parts: normalized };
}

// ---------------------------------------------------------------- 目录散列

const MAX_HASH_ENTRIES = 20000;

function computeSessionDirHash(dir, options = {}) {
  if (typeof dir !== 'string' || !dir) fail('INVALID_ARGUMENT', 'dir 必填');
  const maxEntries = options.maxEntries || MAX_HASH_ENTRIES;
  let rootStat;
  try {
    rootStat = fs.lstatSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return { present: false, hash: null, entries: 0 };
    throw err;
  }
  if (rootStat.isSymbolicLink()) fail('INVALID_PATH', `会话目录不能是符号链接: ${dir}`);
  if (!rootStat.isDirectory()) fail('INVALID_PATH', `会话目录必须是真实目录: ${dir}`);

  const lines = [];
  const walk = (abs, rel) => {
    const names = fs.readdirSync(abs).sort();
    for (const name of names) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) fail('INVALID_PATH', `会话目录内出现符号链接: ${childRel}`);
      if (st.isDirectory()) {
        lines.push('d:' + childRel + ':' + (st.mode & 0o777).toString(8));
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        const buf = fs.readFileSync(childAbs);
        lines.push('f:' + childRel + ':' + (st.mode & 0o777).toString(8) + ':' + buf.length + ':' + sha256Hex(buf));
      } else {
        fail('INVALID_PATH', `会话目录内出现非常规文件: ${childRel}`);
      }
      if (lines.length > maxEntries) fail('TOO_MANY_ENTRIES', `会话目录条目超过 ${maxEntries}`);
    }
  };
  walk(dir, '');
  return { present: true, hash: sha256Hex(lines.join('\n')), entries: lines.length };
}

// ---------------------------------------------------------------- 私有工具

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) fail('INVALID_PATH', `必须真实目录: ${dir}`);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

function readJsonPrivate(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    return JSON.parse(raw);
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonPrivate(file, value) {
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  const body = JSON.stringify(value, null, 2) + '\n';
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  try {
    const dfd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (_) { /* 目录 fsync 在部分平台不支持，忽略 */ }
}

function moveDir(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
  fs.rmSync(src, { recursive: true, force: true });
}

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 封存会话目录前扫描并脱敏 MCP Bearer 令牌残留（P6M §4.4 / P1-4）；无法扫描时拒绝封存。
function scanAndRedactSessionDir(dir, tokens = [], { redact = true } = {}) {
  if (typeof dir !== 'string' || !dir) fail('SESSION_TOKEN_SCAN_FAILED', 'sessionDataDir 必填');
  const tokenList = [...new Set((Array.isArray(tokens) ? tokens : [tokens])
    .filter((t) => typeof t === 'string' && t.length >= 16))];
  const findings = [];
  let scannedFiles = 0;
  let redactedFiles = 0;
  let totalHits = 0;

  let rootSt;
  try {
    rootSt = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { scannedFiles: 0, redactedFiles: 0, totalHits: 0, findings };
    fail('SESSION_TOKEN_SCAN_FAILED', `无法读取会话目录 ${dir}: ${err.code || err.message}`);
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    fail('SESSION_TOKEN_SCAN_FAILED', `会话目录非真实目录: ${dir}`);
  }

  const patterns = [];
  for (const tok of tokenList) {
    patterns.push(new RegExp(escapeRegExp(tok), 'g'));
    const enc = encodeURIComponent(tok);
    if (enc !== tok) patterns.push(new RegExp(escapeRegExp(enc), 'g'));
    const b64 = Buffer.from(tok, 'utf8').toString('base64');
    patterns.push(new RegExp(escapeRegExp(b64), 'g'));
  }

  const walk = (absDir, relPrefix) => {
    let names;
    try {
      names = fs.readdirSync(absDir).sort();
    } catch (err) {
      fail('SESSION_TOKEN_SCAN_FAILED', `无法列出目录 ${relPrefix || '.'}: ${err.code || err.message}`);
    }
    for (const name of names) {
      const full = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (err) {
        fail('SESSION_TOKEN_SCAN_FAILED', `无法 stat ${rel}: ${err.code || err.message}`);
      }
      if (st.isSymbolicLink()) {
        fail('SESSION_TOKEN_SCAN_FAILED', `会话目录内禁止符号链接: ${rel}`);
      }
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          fail('SESSION_TOKEN_SCAN_FAILED', `会话目录内禁止硬链接: ${rel}`);
        }
        let text;
        let fd;
        try {
          fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW);
          const fst = fs.fstatSync(fd);
          if (!fst.isFile() || fst.nlink > 1) {
            fail('SESSION_TOKEN_SCAN_FAILED', `会话条目非常规文件: ${rel}`);
          }
          text = fs.readFileSync(fd, 'utf8');
        } catch (err) {
          if (err && err.code === 'SESSION_TOKEN_SCAN_FAILED') throw err;
          fail('SESSION_TOKEN_SCAN_FAILED', `无法扫描文件 ${rel}: ${err.code || err.message}`);
        } finally {
          if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
        }
        scannedFiles += 1;

        let fileHits = 0;
        let nextText = text;
        for (const re of patterns) {
          const matches = nextText.match(re);
          if (matches && matches.length > 0) {
            fileHits += matches.length;
            nextText = nextText.replace(re, '[REDACTED_MCP_TOKEN]');
          }
        }
        if (fileHits > 0) {
          totalHits += fileHits;
          findings.push({ relPath: rel, count: fileHits });
          if (redact) {
            const tmp = `${full}.redact-${crypto.randomBytes(6).toString('hex')}`;
            let outFd;
            try {
              outFd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
              fs.writeFileSync(outFd, nextText, 'utf8');
              fs.fsyncSync(outFd);
            } finally {
              if (outFd !== undefined) { try { fs.closeSync(outFd); } catch (_) {} }
            }
            fs.renameSync(tmp, full);
            fs.chmodSync(full, 0o600);
            for (const re of patterns) {
              if (re.test(nextText)) fail('SESSION_TOKEN_SCAN_FAILED', `脱敏后仍检测到令牌残留: ${rel}`);
            }
            redactedFiles += 1;
          }
        }
      } else {
        fail('SESSION_TOKEN_SCAN_FAILED', `会话目录内出现非常规文件: ${rel}`);
      }
    }
  };

  walk(dir, '');
  return { scannedFiles, redactedFiles, totalHits, findings };
}

// ---------------------------------------------------------------- 索引存储

function openSessionStore(options = {}) {
  const {
    rootDir,
    now = Date.now,
    appendEvent = null,
    auditSpaceId = null,
    onAuditError = null,
    removeDir = null,
  } = options;

  if (typeof rootDir !== 'string' || !rootDir) fail('INVALID_ARGUMENT', 'rootDir 必填');
  ensurePrivateDir(rootDir);
  const root = assertNoSymlinkChain(rootDir, 'SESSION_STORE_ROOT');
  const st = fs.statSync(root);
  if ((st.mode & 0o777) !== 0o700) fail('INVALID_PATH', `会话索引根必须 0700: ${root}`);
  const indexDir = ensurePrivateDir(path.join(root, 'index'));
  const sessionsDir = ensurePrivateDir(path.join(root, 'sessions'));
  const quarantineRoot = ensurePrivateDir(path.join(root, 'quarantine'));
  const admissionsDir = ensurePrivateDir(path.join(root, 'admissions'));
  const deletionsDir = ensurePrivateDir(path.join(root, 'deletions'));
  const fallbackDeletionsDir = ensurePrivateDir(path.join(root, 'deletions-fallback'));
  if (auditSpaceId !== null && (!SPACE_ID_RE.test(auditSpaceId) || typeof appendEvent !== 'function')) {
    fail('INVALID_ARGUMENT', '会话审计需要合法的 spaceId 和 appendEvent');
  }
  const auditFile = auditSpaceId === null ? null
    : path.join(ensurePrivateDir(path.join(root, 'audit')), auditSpaceId + '.json');

  const doRemoveDir = removeDir || ((dir) => fs.rmSync(dir, { recursive: true, force: true }));

  const recordPath = (keyId) => path.join(indexDir, keyId + '.json');

  function readRecordById(keyId) {
    const file = recordPath(keyId);
    let raw;
    try {
      raw = readJsonPrivate(file);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    if (!raw || raw.schemaVersion !== SCHEMA_VERSION) fail('UPGRADE_REQUIRED', `索引版本不支持: ${keyId}`);
    return raw;
  }

  function writeRecord(record) {
    writeJsonPrivate(recordPath(record.keyId), record);
    return record;
  }

  function listRecords(dir = indexDir) {
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      try {
        out.push(readJsonPrivate(file));
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
    }
    return out;
  }

  function mustRecord(key) {
    const { keyId, parts } = makeSessionKey(key);
    const record = readRecordById(keyId);
    if (!record || record.state === 'deleted') fail('NO_SESSION_RECORD', `没有会话索引: ${keyId}`);
    return { record, parts, keyId };
  }

  function sameDispatchScope(record, { spaceId, memberId, role }) {
    return record.spaceId === spaceId && record.memberId === memberId && record.role === role;
  }

  const deletionDirs = [deletionsDir, fallbackDeletionsDir];

  // 同一 (space, member, role) 的门禁：删目录失败 / 孤儿未清都不许开工。
  function isDispatchAllowed({ spaceId, memberId, role } = {}) {
    if (typeof spaceId !== 'string' || typeof memberId !== 'string' || !SESSION_ROLES.includes(role)) {
      fail('INVALID_ARGUMENT', 'isDispatchAllowed 需要 spaceId/memberId/role');
    }
    let restartBlocked = null;
    let deleteBlocked = null;
    const matches = record => sameDispatchScope(record, { spaceId, memberId, role });
    for (const record of listRecords()) {
      if (!matches(record)) continue;
      if (record.restartBlocked) restartBlocked = record.restartBlocked;
      if (record.state === 'invalidated-pending') deleteBlocked = record.deleteError || 'SESSION_DIR_DELETE_FAILED';
    }
    if (restartBlocked) return { allowed: false, reason: restartBlocked };
    if (!deleteBlocked && deletionDirs.some(dir => listRecords(dir).some(matches))) {
      deleteBlocked = 'SESSION_DELETE_PENDING';
    }
    if (deleteBlocked) return { allowed: false, reason: 'SESSION_DIR_DELETE_FAILED', detail: deleteBlocked };
    return { allowed: true, reason: 'OK' };
  }

  function listPendingDeletions(scope, wasUndone) {
    const pending = new Map();
    function add(record, reason) {
      const key = Object.fromEntries(KEY_FIELDS.map(field => [field, record[field]]));
      const { keyId } = makeSessionKey(key);
      if (!pending.has(keyId)) pending.set(keyId, { key, reason });
    }

    for (const record of listRecords()) {
      if (!sameDispatchScope(record, scope)) continue;
      if (wasUndone(record)) add(record, 'OWNER_UNDO');
      else if (record.state === 'invalidated-pending') add(record, 'SESSION_DELETE_PENDING');
    }
    for (const dir of deletionDirs) {
      for (const marker of listRecords(dir)) {
        if (sameDispatchScope(marker, scope)) add(marker, marker.reason || 'SESSION_DELETE_PENDING');
      }
    }
    return [...pending.values()];
  }

  function readPendingEvents() {
    try { return readJsonPrivate(auditFile); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  function flushPendingEvents() {
    if (!auditFile) return;
    try {
      const pending = readPendingEvents();
      while (pending.length) {
        const entry = pending[0];
        appendEvent(entry.input, entry.afterSeq, afterSeq => {
          entry.afterSeq = afterSeq;
          writeJsonPrivate(auditFile, pending);
        });
        pending.shift();
        writeJsonPrivate(auditFile, pending);
      }
    } catch (_) {
      onAuditError?.();
    }
  }

  function appendSafe(input) {
    if (!auditFile) return appendEvent?.(input) ?? null;
    try {
      if (input.scope.spaceId !== auditSpaceId) fail('OUT_OF_SCOPE', '会话审计不能跨群');
      const pending = readPendingEvents();
      pending.push({ input, afterSeq: null });
      writeJsonPrivate(auditFile, pending);
    } catch (_) {
      onAuditError?.();
      return null;
    }
    flushPendingEvents();
    return null;
  }

  const eventScopeProject = (parts) => ({
    spaceId: parts.spaceId, bindingEpoch: parts.bindingEpoch,
    runId: null, round: null, taskId: null, attempt: null,
  });

  function eventScopeAttempt(parts, scope) {
    if (!scope || typeof scope !== 'object') fail('INVALID_ARGUMENT', 'session.opened 需要 attempt 作用域');
    if (scope.spaceId !== parts.spaceId || scope.bindingEpoch !== parts.bindingEpoch) {
      fail('INVALID_ARGUMENT', '作用域的 spaceId/bindingEpoch 必须与会话键一致');
    }
    for (const field of ['runId', 'taskId']) {
      if (typeof scope[field] !== 'string' || !scope[field]) {
        fail('INVALID_ARGUMENT', `session.opened 的 attempt 作用域缺少 ${field}`);
      }
    }
    for (const field of ['round', 'attempt']) {
      if (!Number.isSafeInteger(scope[field]) || scope[field] < 1) {
        fail('INVALID_ARGUMENT', `session.opened 的 ${field} 必须是正整数`);
      }
    }
    return {
      spaceId: scope.spaceId, bindingEpoch: scope.bindingEpoch,
      runId: scope.runId, round: scope.round, taskId: scope.taskId, attempt: scope.attempt,
    };
  }

  // 封存：把目录整体挪到隔离区，索引上留下不可复用的痕迹。
  function quarantine(record, reason, checkpointRef) {
    const prevCheckpointId = record.lastCheckpointId ?? null;
    const from = record.sessionDataDir;
    let quarantinedDir = null;
    const source = from && existingSessionDir(from, 'SESSION_DATA');
    if (source) {
      const seq = (record.quarantineCount || 0) + 1;
      const dest = path.join(assertNoSymlinkChain(quarantineRoot, 'SESSION_QUARANTINE'), `${record.keyId}-${seq}`);
      moveDir(source, dest);
      quarantinedDir = dest;
      record.quarantineCount = seq;
    }
    record.state = 'quarantined';
    record.quarantinedDir = quarantinedDir;
    record.quarantinedAt = now();
    record.sessionDataDir = null;
    record.sessionDirHash = null;
    record.lastCheckpointId = null;
    record.activeAttempt = null;
    record.cliProcess = null;
    record.restartBlocked = null;
    writeRecord(record);
    appendSafe({
      scope: eventScopeProject(record),
      to: null,
      action: 'session.invalidated',
      causationId: null,
      host: {
        memberId: record.memberId,
        reason,
        checkpointRef: checkpointRef === undefined ? prevCheckpointId : checkpointRef,
      },
    });
    return { mode: 'new-from-notes', reason, record: clone(record) };
  }

  function existingSessionDir(dir, label) {
    try { return assertNoSymlinkChain(dir, label); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  const api = {
    rootDir: root,
    keyOf: (parts) => makeSessionKey(parts),

    sessionDirFor(key) {
      const { keyId } = makeSessionKey(key);
      return path.join(sessionsDir, keyId);
    },

    computeSessionDirHash,

    openSession(input) {
      const {
        scope, key, cli, cliProcess = null, capabilityEvidenceVersion, sessionDataDir,
        cwdIdentity, lastCheckpointId = null, method = 'new-from-notes', nativeSessionId = null,
      } = input || {};
      const { keyId, parts } = makeSessionKey(key);
      const existing = readRecordById(keyId);
      if (existing && existing.restartBlocked) {
        fail('RESTART_BLOCKED_ORPHANS', `孤儿进程未清（${(existing.orphanPids || []).join(',')}），拒绝重启`, {
          orphanPids: existing.orphanPids || [],
        });
      }
      if (existing && existing.state === 'invalidated-pending') {
        fail('DISPATCH_BLOCKED', `上次撤销没删掉会话目录（${existing.deleteError || 'unknown'}），禁止派工`);
      }
      if (existing && existing.state === 'open') fail('SESSION_ALREADY_OPEN', `会话已打开: ${keyId}`, { keyId });
      const gate = isDispatchAllowed({ spaceId: parts.spaceId, memberId: parts.memberId, role: parts.role });
      if (!gate.allowed) fail('DISPATCH_BLOCKED', `该成员当前禁止派工: ${gate.reason}`, { reason: gate.reason });

      if (!cli || typeof cli.version !== 'string' || !cli.version) fail('INVALID_ARGUMENT', 'cli.version 必填');
      if (!Number.isSafeInteger(cli.protocolVersion) || cli.protocolVersion < 1) {
        fail('INVALID_ARGUMENT', 'cli.protocolVersion 必填');
      }
      if (typeof cwdIdentity !== 'string' || !cwdIdentity) fail('INVALID_ARGUMENT', 'cwdIdentity 必填');
      if (typeof capabilityEvidenceVersion !== 'string' || !capabilityEvidenceVersion) {
        fail('INVALID_ARGUMENT', 'capabilityEvidenceVersion 必填');
      }
      if (!METHOD_RE.test(String(method))) fail('INVALID_ARGUMENT', `method 非法: ${method}`);
      const eventScope = eventScopeAttempt(parts, scope);

      const dir = sessionDataDir || path.join(sessionsDir, keyId);
      ensurePrivateDir(dir);

      const rawProc = cliProcess && typeof cliProcess === 'object' ? cliProcess : null;
      const procPid = rawProc && Number.isSafeInteger(rawProc.pid) && rawProc.pid > 0 ? rawProc.pid : null;
      const procPgid = rawProc && Number.isSafeInteger(rawProc.pgid) && rawProc.pgid > 0 ? rawProc.pgid : procPid;
      const procStartedAt = rawProc && Number.isFinite(rawProc.startedAt) && rawProc.startedAt > 0 ? rawProc.startedAt : null;
      const normalizedCliProcess = (procPid !== null || procStartedAt !== null)
        ? { pid: procPid, pgid: procPgid, startedAt: procStartedAt }
        : null;
      const attempt = {
        runId: eventScope.runId, round: eventScope.round, taskId: eventScope.taskId, attempt: eventScope.attempt,
      };

      const record = {
        schemaVersion: SCHEMA_VERSION,
        keyId,
        spaceId: parts.spaceId,
        bindingEpoch: parts.bindingEpoch,
        bindingIdentity: parts.bindingIdentity,
        memberId: parts.memberId,
        role: parts.role,
        verifiedFamily: parts.verifiedFamily,
        cli: { bin: cli.bin || null, version: cli.version, protocolVersion: cli.protocolVersion },
        cliProcess: normalizedCliProcess,
        capabilityEvidenceVersion,
        nativeSessionId: nativeSessionId || 'ns-' + crypto.randomBytes(8).toString('hex'),
        sessionDataDir: dir,
        sessionDirHash: null,
        cwdIdentity,
        lastCheckpointId,
        activeAttempt: attempt,
        lastAttempt: attempt,
        pendingCalls: existing && Array.isArray(existing.pendingCalls) ? existing.pendingCalls : [],
        state: 'open',
        openedAt: now(),
        sealedAt: null,
        quarantinedDir: null,
        quarantineCount: existing ? existing.quarantineCount || 0 : 0,
        orphanCheckPassed: true,
        orphanPids: [],
        portHeld: false,
        restartBlocked: null,
        deleteError: null,
      };
      writeRecord(record);
      appendSafe({
        scope: eventScope,
        to: null,
        action: 'session.opened',
        causationId: null,
        host: {
          memberId: parts.memberId,
          method,
          baseCheckpointRef: lastCheckpointId ?? null,
        },
      });
      return clone(record);
    },

    sealSession({ key, sessionDataDir, redactTokens = [] } = {}) {
      const { record, keyId } = mustRecord(key);
      const dir = sessionDataDir || record.sessionDataDir;
      if (!dir) fail('INVALID_ARGUMENT', 'sessionDataDir 必填');
      if (record.state === 'quarantined' || record.state === 'invalidated-pending') {
        fail('SESSION_INVALIDATED', `会话已失效: ${keyId}`);
      }
      if (Array.isArray(redactTokens) && redactTokens.some((t) => typeof t === 'string' && t.length > 0)) {
        scanAndRedactSessionDir(dir, redactTokens, { redact: true });
      }
      const hash = computeSessionDirHash(dir);
      record.sessionDataDir = dir;
      record.sessionDirHash = hash.hash;
      record.sessionDirPresent = hash.present;
      record.state = 'sealed';
      record.sealedAt = now();
      record.activeAttempt = null;
      record.cliProcess = null;
      writeRecord(record);
      return clone(record);
    },

    recordStop({ key, stop } = {}) {
      const { record } = mustRecord(key);
      if (!stop || typeof stop !== 'object') fail('INVALID_ARGUMENT', 'stop 结果必填');
      const passed = stop.orphanCheckPassed === true;
      record.orphanCheckPassed = passed;
      record.orphanPids = Array.isArray(stop.orphanPids) ? stop.orphanPids.slice(0, 64) : [];
      record.portHeld = stop.portHeld === true;
      record.lastStop = {
        stopped: stop.stopped === true,
        orphanCheckPassed: passed,
        orphanPids: record.orphanPids,
        portHeld: record.portHeld,
        at: now(),
      };
      record.restartBlocked = passed ? null : 'ORPHANS_REMAINING';
      writeRecord(record);
      return { restartBlocked: record.restartBlocked, portHeld: record.portHeld, orphanPids: record.orphanPids };
    },

    clearRestartBlock({ key, scanPassed } = {}) {
      const { record } = mustRecord(key);
      if (scanPassed !== true) fail('ORPHANS_REMAINING', '孤儿扫描未通过，不能解除重启封锁');
      record.restartBlocked = null;
      record.orphanPids = [];
      record.portHeld = false;
      record.orphanCheckPassed = true;
      writeRecord(record);
      if (record.state === 'open') {
        const res = quarantine(record, 'ORPHAN_CLEANUP_INVALIDATED');
        return res.record;
      }
      return clone(record);
    },

    registerAdmission({ cliVersion, protocolVersion, capability, evidenceRef, meta = null } = {}) {
      if (typeof cliVersion !== 'string' || !cliVersion) fail('INVALID_ARGUMENT', 'cliVersion 必填');
      if (!Number.isSafeInteger(protocolVersion) || protocolVersion < 1) fail('INVALID_ARGUMENT', 'protocolVersion 必填');
      if (!CAPABILITIES.includes(capability)) fail('INVALID_ARGUMENT', `capability 非法: ${capability}`);
      if (typeof evidenceRef !== 'string' || !evidenceRef) fail('INVALID_ARGUMENT', 'evidenceRef 必填');
      const file = path.join(admissionsDir, sha256Hex(cliVersion + '\u0000' + protocolVersion).slice(0, 32) + '.json');
      const record = {
        schemaVersion: SCHEMA_VERSION,
        cliVersion,
        protocolVersion,
        capability,
        evidenceRef,
        meta: meta ? clone(meta) : null,
        verifiedAt: now(),
      };
      writeJsonPrivate(file, record);
      return clone(record);
    },

    resolveAdmission({ cliVersion, protocolVersion } = {}) {
      const file = path.join(admissionsDir, sha256Hex(cliVersion + '\u0000' + protocolVersion).slice(0, 32) + '.json');
      let record;
      try {
        record = readJsonPrivate(file);
      } catch (err) {
        if (err.code === 'ENOENT') return { admitted: false, capability: null, evidenceRef: null, meta: null };
        throw err;
      }
      if (!record || record.cliVersion !== cliVersion || record.protocolVersion !== protocolVersion) {
        return { admitted: false, capability: null, evidenceRef: null, meta: null };
      }
      return {
        admitted: true,
        capability: record.capability,
        evidenceRef: record.evidenceRef,
        meta: record.meta ? clone(record.meta) : null,
      };
    },

    loadDecision({ key, expect } = {}) {
      const { keyId, parts } = makeSessionKey(key);
      const pendingUnknownCalls = [];
      const base = { record: null, resendForbidden: false, pendingUnknownCalls };

      // 复核 / 聊天永远干净上下文，连索引都不读。
      if (parts.role !== 'writer') {
        return Object.assign(base, { mode: 'new-from-notes', reason: 'CLEAN_CONTEXT', cleanContext: true });
      }
      const record = readRecordById(keyId);
      if (!record || record.state === 'deleted') {
        return Object.assign(base, { mode: 'new-from-notes', reason: 'NO_INDEX' });
      }
      if (record.restartBlocked) {
        fail('RESTART_BLOCKED_ORPHANS', `孤儿进程未清（${(record.orphanPids || []).join(',')}），拒绝重启`, {
          orphanPids: record.orphanPids || [],
        });
      }
      if (record.state === 'open') fail('SESSION_STILL_OPEN', `会话仍处于打开状态: ${keyId}`, { keyId });
      const exp = expect || {};
      const forbidden = (record.pendingCalls || [])
        .filter((call) => call.quality !== 'reported' && call.quality !== 'estimated')
        .map((call) => call.callId);
      pendingUnknownCalls.push(...forbidden);
      base.resendForbidden = forbidden.length > 0;
      if (record.state !== 'sealed') {
        return Object.assign(base, { mode: 'new-from-notes', reason: 'RECORD_' + String(record.state).toUpperCase(), record: clone(record) });
      }

      if (exp.bindingEpoch !== record.bindingEpoch) {
        return Object.assign(quarantine(record, 'BINDING_CHANGED'), base, { record: clone(record) });
      }
      if (exp.bindingIdentity !== record.bindingIdentity) {
        return Object.assign(quarantine(record, 'BINDING_IDENTITY_CHANGED'), base, { record: clone(record) });
      }
      if (exp.verifiedFamily !== record.verifiedFamily) {
        return Object.assign(quarantine(record, 'FAMILY_CHANGED'), base, { record: clone(record) });
      }
      if (exp.cliVersion !== record.cli.version) {
        return Object.assign(quarantine(record, 'CLI_VERSION_CHANGED'), base, { record: clone(record) });
      }
      if (exp.protocolVersion !== record.cli.protocolVersion) {
        return Object.assign(quarantine(record, 'PROTOCOL_VERSION_CHANGED'), base, { record: clone(record) });
      }
      if (exp.capabilityEvidenceVersion !== record.capabilityEvidenceVersion) {
        return Object.assign(quarantine(record, 'CAPABILITY_EVIDENCE_CHANGED'), base, { record: clone(record) });
      }
      if (exp.cwdIdentity !== record.cwdIdentity) {
        return Object.assign(quarantine(record, 'CWD_CHANGED'), base, { record: clone(record) });
      }
      const expCheckpoint = exp.lastCheckpointId === undefined ? null : exp.lastCheckpointId;
      if (expCheckpoint !== record.lastCheckpointId) {
        return Object.assign(quarantine(record, 'CHECKPOINT_MISMATCH'), base, { record: clone(record) });
      }

      const admission = api.resolveAdmission({
        cliVersion: record.cli.version, protocolVersion: record.cli.protocolVersion,
      });
      if (!admission.admitted) {
        return Object.assign(base, {
          mode: 'new-from-notes', reason: 'NO_ADMISSION_RECORD', record: clone(record), admission,
        });
      }

      const dir = record.sessionDataDir;
      const hash = dir ? computeSessionDirHash(dir) : { present: false, hash: null, entries: 0 };
      if (!hash.present) {
        return Object.assign(base, { mode: 'new-from-notes', reason: 'SESSION_DIR_MISSING', record: clone(record) });
      }
      if (hash.hash !== record.sessionDirHash) {
        return Object.assign(quarantine(record, 'SESSION_DIR_HASH_MISMATCH'), base, { record: clone(record) });
      }

      return Object.assign(base, {
        // L9b 实测会重放历史工具帧。旧准入文件也不能开启此版本的续接。
        mode: record.cli.version === QODER_1_1_96_ADMISSION.cliVersion
          ? QODER_1_1_96_ADMISSION.capability
          : admission.capability,
        reason: 'OK',
        record: clone(record),
        admission,
      });
    },

    invalidate({ key, reason, checkpointRef = null } = {}) {
      const { record } = mustRecord(key);
      if (typeof reason !== 'string' || !REASON_RE.test(reason)) fail('INVALID_ARGUMENT', `reason 非法: ${reason}`);
      return quarantine(record, reason, checkpointRef);
    },

    deleteSessionData({ key, reason = null } = {}) {
      const { keyId, parts } = makeSessionKey(key);
      const appDataRoot = path.dirname(root);
      // Independent of the index so a busy writer cannot overwrite a pending deletion.
      const pendingFile = path.join(deletionsDir, keyId + '.json');
      const fallbackFile = path.join(fallbackDeletionsDir, keyId + '.json');
      let deferred = false;
      if (reason) {
        try {
          writeJsonPrivate(pendingFile, { ...parts, reason });
        } catch (_) {
          writeJsonPrivate(fallbackFile, { ...parts, reason });
          deferred = true;
        }
      }
      let copyLock;
      if (parts.role === 'writer') {
        const { dev, ino } = fs.statSync(appDataRoot);
        const { createProjectLockManager } = require('../../project/files');
        copyLock = createProjectLockManager({ lockDir: path.join(appDataRoot, 'writer-locks', keyId) }).acquire(
          { realPath: appDataRoot, dev, ino, projectId: keyId },
          { owner: keyId, kind: 'session-delete' }
        );
        if (!copyLock.ok) {
          const error = copyLock.error === 'PROJECT_LOCKED' ? 'SESSION_STILL_OPEN' : copyLock.error;
          return { deleted: false, blocked: true, error };
        }
      }
      try {
        // Keep the durable intent pending after an uncertain primary write. A retry
        // with a writable primary marker can perform the cleanup under this lock.
        if (deferred) return { deleted: false, blocked: true, error: 'SESSION_DELETE_PENDING' };
        if (!reason) writeJsonPrivate(pendingFile, parts);
        let record = readRecordById(keyId);
        if (record?.state === 'open' || record?.restartBlocked || record?.orphanCheckPassed === false) {
          return { deleted: false, blocked: true, error: record.restartBlocked || 'SESSION_STILL_OPEN' };
        }
        const dirs = [];
        try {
          if (record && reason && !['quarantined', 'deleted', 'invalidated-pending'].includes(record.state)) {
            record = api.invalidate({ key, reason }).record;
          }
          if (copyLock) {
            // 写手副本与索引同属一个 app-data，只清理完整会话键对应的直属目录。
            const copiesRoot = path.join(appDataRoot, 'copies');
            const copyDir = path.join(copiesRoot, keyId);
            try {
              const realCopyRoot = assertNoSymlinkChain(copiesRoot, 'COPIES_ROOT');
              const realCopy = assertNoSymlinkChain(copyDir, 'SESSION_COPY');
              if (path.dirname(realCopy) !== realCopyRoot) fail('INVALID_PATH', '固定副本超出 copiesRoot');
              dirs.push(realCopy);
            } catch (err) {
              if (err.code !== 'ENOENT') throw err;
            }
          }
          for (const dir of [record?.sessionDataDir, path.join(sessionsDir, keyId)]) {
            const sessionDir = dir && existingSessionDir(dir, 'SESSION_DATA');
            if (sessionDir) dirs.push(sessionDir);
          }
          const realQuarantine = assertNoSymlinkChain(quarantineRoot, 'SESSION_QUARANTINE');
          const sameKey = new RegExp(`^${keyId}-[1-9][0-9]*$`);
          for (const name of fs.readdirSync(realQuarantine)) {
            if (!sameKey.test(name)) continue;
            const dir = existingSessionDir(path.join(realQuarantine, name), 'QUARANTINED_SESSION');
            if (!dir) continue;
            if (path.dirname(dir) !== realQuarantine) fail('INVALID_PATH', '隔离目录必须是直属子目录');
            dirs.push(dir);
          }
          for (const dir of new Set(dirs)) {
            doRemoveDir(dir);
            if (fs.lstatSync(dir, { throwIfNoEntry: false })) fail('DIR_STILL_PRESENT', '会话目录仍存在');
          }
        } catch (err) {
          const error = err.code || 'EUNKNOWN';
          if (record) {
            // invalidate may already have committed before its audit callback failed.
            record = readRecordById(keyId);
            record.state = 'invalidated-pending';
            record.deleteError = error;
            writeRecord(record);
          }
          return { deleted: false, blocked: true, error };
        }
        fs.rmSync(recordPath(keyId), { force: true });
        fs.rmSync(pendingFile, { force: true });
        fs.rmSync(fallbackFile, { force: true });
        if (record) appendSafe({
          scope: eventScopeProject(parts),
          to: null,
          action: 'session.invalidated',
          causationId: null,
          host: { memberId: record.memberId, reason: 'SESSION_DIR_DELETED', checkpointRef: null },
        });
        return { deleted: true, blocked: false };
      } finally {
        copyLock?.release();
      }
    },

    notePendingCall({ key, callId, purpose } = {}) {
      const { record } = mustRecord(key);
      if (typeof callId !== 'string' || !ID_RE.test(callId)) fail('INVALID_ARGUMENT', `callId 非法: ${callId}`);
      const calls = Array.isArray(record.pendingCalls) ? record.pendingCalls : [];
      if (calls.some((c) => c.callId === callId)) fail('CALL_UNKNOWN', `调用已登记过: ${callId}`);
      calls.push({ callId, purpose: purpose || 'prompt', quality: null, amount: null, unit: null, notedAt: now() });
      record.pendingCalls = calls;
      writeRecord(record);
      return clone(calls[calls.length - 1]);
    },

    settlePendingCall({ key, callId, quality, amount = null, unit = null } = {}) {
      const { record } = mustRecord(key);
      const calls = Array.isArray(record.pendingCalls) ? record.pendingCalls : [];
      const call = calls.find((c) => c.callId === callId);
      if (!call) fail('CALL_UNKNOWN', `没有待结算调用: ${callId}`);
      if (!['reported', 'estimated', 'unknown'].includes(quality)) fail('INVALID_ARGUMENT', `quality 非法: ${quality}`);
      if (quality === 'unknown' && (amount !== null || unit !== null)) {
        fail('INVALID_ARGUMENT', '用量未知时不能带 amount/unit');
      }
      if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) fail('INVALID_ARGUMENT', 'amount 必须非负安全整数');
      call.quality = quality;
      call.amount = quality === 'unknown' ? null : amount;
      call.unit = quality === 'unknown' ? null : unit;
      call.settledAt = now();
      writeRecord(record);
      return clone(call);
    },

    checkResend({ key, callId } = {}) {
      const { record } = mustRecord(key);
      const calls = Array.isArray(record.pendingCalls) ? record.pendingCalls : [];
      const call = calls.find((c) => c.callId === callId);
      if (!call) fail('CALL_UNKNOWN', `没有该调用记录: ${callId}`);
      if (call.quality === null || call.quality === undefined) {
        fail('RESEND_FORBIDDEN', `调用 ${callId} 尚未结算用量，禁止重发`);
      }
      if (call.quality === 'unknown') {
        fail('RESEND_FORBIDDEN', `调用 ${callId} 用量未知，禁止重发`);
      }
      return { forbidden: false, callId, quality: call.quality };
    },

    readRecord({ key } = {}) {
      const { keyId } = makeSessionKey(key);
      const record = readRecordById(keyId);
      if (!record || record.state === 'deleted') return null;
      return clone(record);
    },

    listRecords() {
      return listRecords().filter((r) => r.state !== 'deleted').map(clone);
    },

    isDispatchAllowed,
    flushPendingEvents,
    listPendingDeletions,

    // R9-P6W：孤儿扫描通过后方可从宿主冻结暂存重建副本，旧副本一律丢弃。
    rebuildCopyAfterOrphanCheck({ key, frozenStaging, targetDir, discardExisting = false, verifier } = {}) {
      const { keyId, parts } = makeSessionKey(key);
      const existing = readRecordById(keyId);
      if (existing && existing.restartBlocked) {
        fail('RESTART_BLOCKED_ORPHANS', `孤儿进程未清（${(existing.orphanPids || []).join(',')}），拒绝重建副本`, {
          orphanPids: existing.orphanPids || [],
        });
      }
      const gate = isDispatchAllowed({ spaceId: parts.spaceId, memberId: parts.memberId, role: parts.role });
      if (!gate.allowed) {
        if (gate.reason === 'ORPHANS_REMAINING') {
          fail('RESTART_BLOCKED_ORPHANS', `孤儿进程未清（${gate.reason}），拒绝重建副本`);
        }
        fail('DISPATCH_BLOCKED', `禁止派工/重建副本: ${gate.reason}`, { reason: gate.reason });
      }
      if (!frozenStaging || typeof frozenStaging !== 'object') fail('INVALID_ARGUMENT', 'frozenStaging 必填');
      if (typeof targetDir !== 'string' || !targetDir) fail('INVALID_ARGUMENT', 'targetDir 必填');

      const verify = verifier || require('../sandbox/launcher').verifyFrozenStaging;
      const before = verify(frozenStaging);
      if (!before.ok) fail('STAGING_INVALID', `冻结暂存校验失败: ${before.reason}`, { reason: before.reason });

      const stagingDir = canonicalRealpath(frozenStaging.stagingDir);
      const resolvedTarget = path.resolve(targetDir);
      if (pathsOverlap(resolvedTarget, stagingDir)) {
        fail('INVALID_PATH', '重建目标不能与只读暂存重叠');
      }
      if (discardExisting && fs.existsSync(resolvedTarget)) {
        doRemoveDir(resolvedTarget);
        if (fs.existsSync(resolvedTarget)) {
          fail('TARGET_EXISTS', `无法丢弃旧副本: ${resolvedTarget}`);
        }
      }
      return rebuildFromFrozenStaging({ frozenStaging, targetDir: resolvedTarget, verifier: verify });
    },

    // 供测试/自检
    quarantineDir: quarantineRoot,
    close() { /* 无长驻句柄；保留接口一致性 */ },
  };

  return api;
}

// ---------------------------------------------------------------- 冻结暂存重建

function rebuildFromFrozenStaging({ frozenStaging, targetDir, verifier } = {}) {
  if (!frozenStaging || typeof frozenStaging !== 'object') fail('INVALID_ARGUMENT', 'frozenStaging 必填');
  if (typeof targetDir !== 'string' || !targetDir) fail('INVALID_ARGUMENT', 'targetDir 必填');
  const verify = verifier || require('../sandbox/launcher').verifyFrozenStaging;

  const before = verify(frozenStaging);
  if (!before.ok) fail('STAGING_INVALID', `冻结暂存校验失败: ${before.reason}`, { reason: before.reason });

  const stagingDir = canonicalRealpath(frozenStaging.stagingDir);
  const target = path.resolve(targetDir);
  if (target === stagingDir || target.startsWith(stagingDir + path.sep)) {
    fail('INVALID_PATH', '重建目标不能落在只读暂存里');
  }
  if (fs.existsSync(target)) fail('TARGET_EXISTS', `重建目标已存在: ${target}`);

  ensurePrivateDir(target);
  let count = 0;
  for (const entry of frozenStaging.files.slice().sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
    const rel = String(entry.relPath);
    if (rel.startsWith('/') || rel.split('/').some((seg) => seg === '..' || seg === '')) {
      fail('STAGING_INVALID', `冻结记录里有越界路径: ${rel}`);
    }
    const dest = path.join(target, rel);
    const destDir = path.dirname(dest);
    if (!fs.existsSync(destDir)) ensurePrivateDir(destDir);
    const src = path.join(stagingDir, rel);
    const fd = fs.openSync(src, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let buf;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) fail('STAGING_INVALID', `冻结条目不是常规文件: ${rel}`);
      buf = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
      fail('STAGING_INVALID', `重建时内容与冻结记录不符: ${rel}`);
    }
    const out = fs.openSync(
      dest,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600);
    try {
      fs.writeFileSync(out, buf);
      fs.fsyncSync(out);
    } finally {
      fs.closeSync(out);
    }
    count += 1;
  }

  const after = verify(frozenStaging);
  if (!after.ok || after.treeHash !== before.treeHash) {
    fail('STAGING_MUTATED_AFTER_REBUILD', `重建过程动了只读暂存: ${after.reason || after.treeHash}`);
  }
  return { ok: true, targetDir: target, treeHash: before.treeHash, files: count };
}

function registerDefaultQoderAdmissions(store, overrides = null) {
  if (!store || typeof store.registerAdmission !== 'function') {
    fail('INVALID_ARGUMENT', 'store.registerAdmission 必填');
  }
  const spec = overrides && typeof overrides === 'object'
    ? Object.assign({}, QODER_1_1_96_ADMISSION, overrides)
    : QODER_1_1_96_ADMISSION;
  return store.registerAdmission(spec);
}

module.exports = {
  SCHEMA_VERSION,
  SESSION_ROLES,
  LOAD_MODES,
  CAPABILITIES,
  KEY_FIELDS,
  QODER_1_1_96_ADMISSION,
  makeSessionKey,
  computeSessionDirHash,
  scanAndRedactSessionDir,
  rebuildFromFrozenStaging,
  registerDefaultQoderAdmissions,
  openSessionStore,
};
