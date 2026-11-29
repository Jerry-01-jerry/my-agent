// 快照备份（Git 私有 index/ref 与非 Git 复制）、真实 Diff 计算、事后越权检测与自动还原、以及冲突安全撤销。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
  revalidateBinding,
  enumerateProjectFiles,
  isHostMetadataPath,
  readSafeFile,
  writeSafeFileAtomic,
  deleteSafeFile,
  classifySensitiveName,
  sha256Buffer,
  sha256Text,
} = require('./files');

const DEFAULT_MAX_BACKUP_BYTES = 50 * 1024 * 1024; // 50MB
const DEFAULT_MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_DIFF_LINES_PER_FILE = 400;

function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// 运行隔离环境的 git 底层对象命令（禁 hooks、禁 filters、禁外部配置干扰）
function runGit(cwd, args, { input = undefined, env = {}, maxBuffer = 20 * 1024 * 1024 } = {}) {
  const cleanEnv = {
    PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    HOME: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'my-agent-snapshot',
    GIT_AUTHOR_EMAIL: 'snapshot@my-agent.local',
    GIT_COMMITTER_NAME: 'my-agent-snapshot',
    GIT_COMMITTER_EMAIL: 'snapshot@my-agent.local',
    ...env,
  };
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args],
    {
      cwd,
      env: cleanEnv,
      input,
      maxBuffer,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
}

// 采集 .git 元数据指纹（仅用于事后检测工人是否擅自碰了 .git，不修改任何内容）
function captureGitFingerprint(binding) {
  if (!binding || !binding.isGitRepo || !binding.gitDir) return null;
  const gitDir = binding.gitDir;
  const fp = {};
  const checkFiles = ['HEAD', 'index', 'packed-refs', 'config'];
  for (const name of checkFiles) {
    const p = path.join(gitDir, name);
    try {
      const st = fs.lstatSync(p);
      if (st.isFile()) {
        fp[name] = {
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          sha256: sha256Buffer(fs.readFileSync(p)),
        };
      }
    } catch (_) {
      fp[name] = null;
    }
  }
  // 扫描 refs/heads 与 refs/tags（排除 my-agent 自身快照 ref）
  const refs = {};
  const scanRefs = (dir, prefix) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      if (prefix === '' && ent.name === 'my-agent') continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scanRefs(abs, rel);
      } else if (ent.isFile()) {
        try {
          refs[rel] = fs.readFileSync(abs, 'utf8').trim();
        } catch (_) {}
      }
    }
  };
  scanRefs(path.join(gitDir, 'refs'), '');
  fp.refs = refs;
  // hooks / info/exclude / logs/HEAD：工人新增钩子或改排除规则同样属于碰 .git。
  // 自身快照只写 objects/、私有 index 与 refs/my-agent（均不在指纹内），不会误报。
  const hooks = {};
  try {
    for (const ent of fs.readdirSync(path.join(gitDir, 'hooks'), { withFileTypes: true })) {
      if (!ent.isFile() || ent.name.endsWith('.sample')) continue;
      try {
        const st = fs.lstatSync(path.join(gitDir, 'hooks', ent.name));
        hooks[ent.name] = { mode: st.mode & 0o777, sha256: sha256Buffer(fs.readFileSync(path.join(gitDir, 'hooks', ent.name))) };
      } catch (_) {}
    }
  } catch (_) {}
  fp.hooks = hooks;
  for (const name of ['info/exclude', 'logs/HEAD']) {
    const p = path.join(gitDir, name);
    try {
      const st = fs.lstatSync(p);
      fp[name] = st.isFile() ? { size: st.size, sha256: sha256Buffer(fs.readFileSync(p)) } : null;
    } catch (_) {
      fp[name] = null;
    }
  }
  return fp;
}

// 仅记录敏感文件的路径和 stat（绝不读取敏感文件内容），用于事后检测工人是否篡改或新建敏感文件。
// 全深度遍历（与枚举一致跳过 .git/node_modules），防止深层新建敏感文件漏检。
function captureSensitiveStatMap(binding) {
  const out = {};
  const walk = (absDir, relPrefix) => {
    let ents;
    try { ents = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      const name = ent.name;
      if (name === '.git' || name === 'node_modules') continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const abs = path.join(absDir, name);
      const sens = classifySensitiveName(name);
      if (sens && sens !== 'git_metadata') {
        try {
          const st = fs.lstatSync(abs);
          out[rel] = {
            category: sens,
            isFile: st.isFile(),
            isDir: st.isDirectory(),
            size: st.size,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
          };
        } catch (_) {}
        continue;
      }
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(abs, rel);
    }
  };
  walk(binding.realPath, '');
  return out;
}

// 计算项目树稳定哈希（用于绑定测试副本与项目状态）
function computeTreeHash(entriesMap) {
  const keys = Object.keys(entriesMap).sort();
  const h = crypto.createHash('sha256');
  for (const k of keys) {
    const e = entriesMap[k];
    h.update(`${k}\0${e.mode}\0${e.sha256}\n`);
  }
  return h.digest('hex');
}

function fsyncDirOf(filePath) {
  try {
    const fd = fs.openSync(path.dirname(filePath), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) { /* 目录 fsync 尽力而为 */ }
}

const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
const O_NONBLOCK = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
const SAFE_SNAPSHOT_SEG_RE = /^[a-zA-Z0-9._-]+$/;

function writeFileDurable(filePath, buf, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, mode);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  fsyncDirOf(filePath);
}

// 创建轮前/任务前快照：Git 仓库用私有临时 index + commit-tree + 私有 ref；非 Git 复制到应用备份目录。
function createSnapshot(
  binding,
  {
    backupBaseDir,
    runId = 'run-0',
    round = 1,
    tag = 'round',
    maxBackupBytes = DEFAULT_MAX_BACKUP_BYTES,
    maxSingleFileBytes = DEFAULT_MAX_SINGLE_FILE_BYTES,
  } = {}
) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const baseDir = backupBaseDir || path.join(os.tmpdir(), 'my-agent-backups');
  const snapshotId = `snap-${runId}-r${round}-${tag}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const snapDir = path.join(baseDir, binding.projectId, runId, `r${round}-${snapshotId}`);

  const listed = enumerateProjectFiles(binding, { includeProjectMd: false, includeHostMeta: true });
  if (!listed.ok) return listed;

  // 预算与大文件预检（禁止静默漏备仍允许覆盖）
  let totalBytes = 0;
  const oversized = [];
  for (const f of listed.files) {
    totalBytes += f.size;
    if (f.size > maxSingleFileBytes) {
      oversized.push({ relPath: f.relPath, size: f.size });
    }
  }
  if (oversized.length > 0) {
    return {
      ok: false,
      error: 'BACKUP_FILE_TOO_LARGE',
      detail: `存在超过单文件备份上限（${Math.round(maxSingleFileBytes / (1024 * 1024))}MB）的文件：${oversized
        .map((o) => `${o.relPath} (${Math.round(o.size / 1024)}KB)`)
        .join('、')}，已中止执行。`,
      oversized,
    };
  }
  if (totalBytes > maxBackupBytes) {
    return {
      ok: false,
      error: 'BACKUP_BUDGET_EXCEEDED',
      detail: `项目可备份文件总大小 ${Math.round(totalBytes / 1024)}KB 超过备份预算 ${Math.round(maxBackupBytes / 1024)}KB，已中止执行。`,
      totalBytes,
      maxBackupBytes,
    };
  }

  try {
    fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    return { ok: false, error: 'BACKUP_IO_ERROR', detail: '创建快照目录失败：' + (err.message || String(err)) };
  }

  const entries = {};
  const fileBuffers = new Map();

  // 先全量安全读取，同时捕获任何并发变更或权限错误
  for (const f of listed.files) {
    const r = readSafeFile(binding, f.relPath, {
      maxBytes: maxSingleFileBytes,
      allowProjectMd: false,
      encoding: null,
    });
    if (!r.ok) {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch (_) {}
      return {
        ok: false,
        error: 'BACKUP_READ_FAILED',
        detail: `快照读取失败（${f.relPath}）：${r.detail || r.error}`,
      };
    }
    entries[f.relPath] = {
      relPath: f.relPath,
      size: r.size,
      mode: r.mode,
      sha256: r.sha256,
      binary: isBinaryBuffer(r.buffer),
      blobOid: null,
    };
    fileBuffers.set(f.relPath, r.buffer);
  }

  let storageKind = 'copy';
  let gitRef = null;
  let gitCommit = null;

  if (binding.isGitRepo) {
    try {
      const tmpIndex = path.join(snapDir, 'git.index');
      const indexLines = [];
      for (const relPath of Object.keys(entries).sort()) {
        const entry = entries[relPath];
        const buf = fileBuffers.get(relPath);
        const oid = runGit(binding.realPath, ['hash-object', '-w', '--stdin'], { input: buf })
          .toString('utf8')
          .trim();
        entry.blobOid = oid;
        const gitMode = (entry.mode & 0o111) !== 0 ? '100755' : '100644';
        indexLines.push(`${gitMode} ${oid}\t${relPath}`);
      }
      const envWithIdx = { GIT_INDEX_FILE: tmpIndex };
      if (indexLines.length > 0) {
        runGit(binding.realPath, ['update-index', '--index-info'], {
          input: Buffer.from(indexLines.join('\n') + '\n', 'utf8'),
          env: envWithIdx,
        });
      }
      const treeOid = runGit(binding.realPath, ['write-tree'], { env: envWithIdx })
        .toString('utf8')
        .trim();
      const commitOid = runGit(
        binding.realPath,
        ['commit-tree', treeOid, '-m', `my-agent snapshot ${snapshotId}`],
        { env: envWithIdx }
      )
        .toString('utf8')
        .trim();
      const safeRun = String(runId).replace(/[^A-Za-z0-9._-]/g, '_');
      const safeSnap = snapshotId.replace(/[^A-Za-z0-9._-]/g, '_');
      gitRef = `refs/my-agent/snapshots/${safeRun}/${safeSnap}`;
      runGit(binding.realPath, ['update-ref', gitRef, commitOid]);
      gitCommit = commitOid;
      storageKind = 'git';
      try { fs.unlinkSync(tmpIndex); } catch (_) {}
    } catch (err) {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch (_) {}
      return {
        ok: false,
        error: 'BACKUP_GIT_FAILED',
        detail: 'Git 私有快照创建失败：' + (err.message || String(err)),
      };
    }
  } else {
    try {
      const filesDir = path.join(snapDir, 'files');
      fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      for (const relPath of Object.keys(entries)) {
        const dest = path.join(filesDir, relPath);
        writeFileDurable(dest, fileBuffers.get(relPath), entries[relPath].mode);
        fsyncDirOf(dest);
      }
      fsyncDirOf(path.join(filesDir, '.'));
      storageKind = 'copy';
    } catch (err) {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch (_) {}
      return {
        ok: false,
        error: 'BACKUP_COPY_FAILED',
        detail: '复制快照失败：' + (err.message || String(err)),
      };
    }
  }

  const treeHash = computeTreeHash(entries);
  const manifest = {
    snapshotId,
    runId,
    round,
    tag,
    projectId: binding.projectId,
    realPath: binding.realPath,
    storageKind,
    gitRef,
    gitCommit,
    snapDir,
    createdAt: Date.now(),
    totalBytes,
    fileCount: Object.keys(entries).length,
    treeHash,
    entries,
    sensitiveHits: listed.sensitiveHits,
    sensitiveStats: captureSensitiveStatMap(binding),
    gitFingerprint: captureGitFingerprint(binding),
  };

  try {
    writeJsonAtomic(path.join(snapDir, 'manifest.json'), manifest);
  } catch (err) {
    try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch (_) {}
    return { ok: false, error: 'BACKUP_MANIFEST_FAILED', detail: '写入快照清单失败：' + (err.message || String(err)) };
  }

  return { ok: true, snapshot: manifest };
}

// 从快照读回指定文件的原始字节
function readSnapshotFileBytes(binding, snapshot, relPath) {
  const entry = snapshot && snapshot.entries ? snapshot.entries[relPath] : null;
  if (!entry) return { ok: false, error: 'NOT_IN_SNAPSHOT', detail: `快照中无文件：${relPath}` };
  try {
    if (snapshot.storageKind === 'git' && entry.blobOid) {
      const buf = runGit(binding.realPath, ['cat-file', 'blob', entry.blobOid]);
      return { ok: true, buffer: buf, mode: entry.mode, sha256: entry.sha256 };
    }
    const src = path.join(snapshot.snapDir, 'files', relPath);
    const buf = fs.readFileSync(src);
    return { ok: true, buffer: buf, mode: entry.mode, sha256: entry.sha256 };
  } catch (err) {
    return { ok: false, error: 'SNAPSHOT_READ_FAILED', detail: '读取快照备份内容失败：' + (err.message || String(err)) };
  }
}

// 简洁的统一行级 diff 生成器（有界，防超大 diff）
function buildUnifiedDiff(relPath, oldText, newText, maxLines = MAX_DIFF_LINES_PER_FILE) {
  const a = oldText === null ? [] : String(oldText).split(/\r?\n/);
  const b = newText === null ? [] : String(newText).split(/\r?\n/);
  const header = [`--- a/${relPath}`, `+++ b/${relPath}`];

  // 小文件使用精确 LCS，大文件退回首尾公共前后缀比对以控制复杂度
  const out = [];
  let added = 0;
  let removed = 0;

  if (a.length * b.length <= 400000) {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    const ops = [];
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: ' ', line: a[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: '-', line: a[i] });
        removed++;
        i++;
      } else {
        ops.push({ type: '+', line: b[j] });
        added++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: '-', line: a[i++] });
      removed++;
    }
    while (j < n) {
      ops.push({ type: '+', line: b[j++] });
      added++;
    }

    // 只输出变更行及前后 2 行上下文
    const keep = new Uint8Array(ops.length);
    for (let idx = 0; idx < ops.length; idx++) {
      if (ops[idx].type !== ' ') {
        for (let k = Math.max(0, idx - 2); k <= Math.min(ops.length - 1, idx + 2); k++) {
          keep[k] = 1;
        }
      }
    }
    let prevKept = true;
    for (let idx = 0; idx < ops.length; idx++) {
      if (!keep[idx]) {
        prevKept = false;
        continue;
      }
      if (!prevKept && out.length > 0) out.push('@@ ... @@');
      prevKept = true;
      out.push(`${ops[idx].type}${ops[idx].line}`);
      if (out.length >= maxLines) {
        out.push('... (diff 已截断)');
        break;
      }
    }
  } else {
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix++;
    }
    for (let i = prefix; i < a.length - suffix; i++) {
      removed++;
      if (out.length < maxLines) out.push(`-${a[i]}`);
    }
    for (let j = prefix; j < b.length - suffix; j++) {
      added++;
      if (out.length < maxLines) out.push(`+${b[j]}`);
    }
    if (out.length >= maxLines) out.push('... (diff 已截断)');
  }

  return {
    addedLines: added,
    removedLines: removed,
    diffText: out.length > 0 ? header.concat(out).join('\n') : '',
  };
}

// 计算当前工作树相对于快照的真实 diff（只含允许文件，敏感路径仅记录类别）
function computeDiff(binding, snapshot, { includeHostMeta = true } = {}) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const listed = enumerateProjectFiles(binding, { includeProjectMd: false, includeHostMeta });
  if (!listed.ok) return listed;

  const currentEntries = {};
  const currentBuffers = new Map();

  for (const f of listed.files) {
    const r = readSafeFile(binding, f.relPath, {
      maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES,
      allowProjectMd: false,
      encoding: null,
    });
    if (!r.ok) continue;
    currentEntries[f.relPath] = {
      relPath: f.relPath,
      size: r.size,
      mode: r.mode,
      sha256: r.sha256,
      binary: isBinaryBuffer(r.buffer),
    };
    currentBuffers.set(f.relPath, r.buffer);
  }

  const beforeMap = snapshot.entries || {};
  const allPaths = new Set([...Object.keys(beforeMap), ...Object.keys(currentEntries)]);
  const files = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const relPath of [...allPaths].sort()) {
    if (!includeHostMeta && isHostMetadataPath(relPath)) continue;
    const before = beforeMap[relPath] || null;
    const after = currentEntries[relPath] || null;

    if (!before && after) {
      const afterBuf = currentBuffers.get(relPath);
      const bin = after.binary;
      const diff = bin
        ? { addedLines: 0, removedLines: 0, diffText: `Binary file ${relPath} added (${after.size} bytes)` }
        : buildUnifiedDiff(relPath, null, afterBuf.toString('utf8'));
      totalAdded += diff.addedLines;
      files.push({
        path: relPath,
        status: 'A',
        binary: bin,
        modeChanged: false,
        oldMode: null,
        newMode: after.mode,
        addedLines: diff.addedLines,
        removedLines: 0,
        beforeHash: null,
        afterHash: after.sha256,
        diffText: diff.diffText,
      });
    } else if (before && !after) {
      const prevRead = readSnapshotFileBytes(binding, snapshot, relPath);
      const bin = before.binary;
      const diff =
        bin || !prevRead.ok
          ? { addedLines: 0, removedLines: 0, diffText: `File ${relPath} deleted` }
          : buildUnifiedDiff(relPath, prevRead.buffer.toString('utf8'), null);
      totalRemoved += diff.removedLines;
      files.push({
        path: relPath,
        status: 'D',
        binary: bin,
        modeChanged: false,
        oldMode: before.mode,
        newMode: null,
        addedLines: 0,
        removedLines: diff.removedLines,
        beforeHash: before.sha256,
        afterHash: null,
        diffText: diff.diffText,
      });
    } else if (before && after) {
      const contentChanged = before.sha256 !== after.sha256;
      const modeChanged = before.mode !== after.mode;
      if (!contentChanged && !modeChanged) continue;

      const bin = before.binary || after.binary;
      let diff = { addedLines: 0, removedLines: 0, diffText: '' };
      if (contentChanged) {
        if (bin) {
          diff = {
            addedLines: 0,
            removedLines: 0,
            diffText: `Binary file ${relPath} changed (${before.size} -> ${after.size} bytes)`,
          };
        } else {
          const prevRead = readSnapshotFileBytes(binding, snapshot, relPath);
          const oldStr = prevRead.ok ? prevRead.buffer.toString('utf8') : '';
          const newStr = currentBuffers.get(relPath).toString('utf8');
          diff = buildUnifiedDiff(relPath, oldStr, newStr);
        }
      } else if (modeChanged) {
        diff = {
          addedLines: 0,
          removedLines: 0,
          diffText: `Mode changed for ${relPath}: ${before.mode.toString(8)} -> ${after.mode.toString(8)}`,
        };
      }
      totalAdded += diff.addedLines;
      totalRemoved += diff.removedLines;
      files.push({
        path: relPath,
        status: 'M',
        binary: bin,
        modeChanged,
        oldMode: before.mode,
        newMode: after.mode,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        beforeHash: before.sha256,
        afterHash: after.sha256,
        diffText: diff.diffText,
      });
    }
  }

  const treeHash = computeTreeHash(currentEntries);
  const summaryLines = files.map(
    (f) => `${f.status} ${f.path}${f.binary ? ' (binary)' : ` (+${f.addedLines}/-${f.removedLines})`}${f.modeChanged ? ` [mode ${f.oldMode.toString(8)}->${f.newMode.toString(8)}]` : ''}`
  );

  return {
    ok: true,
    snapshotId: snapshot.snapshotId,
    treeHash,
    files,
    totalAdded,
    totalRemoved,
    sensitiveHits: listed.sensitiveHits,
    summary:
      files.length === 0
        ? '本轮无文件改动。'
        : `共改动 ${files.length} 个文件（+${totalAdded} / -${totalRemoved}）：\n` + summaryLines.join('\n'),
  };
}

// 事后拦截（Muse 修正 1 降级方案）：对比子任务前快照，发现删除/移动、碰 .git 或敏感路径立即自动还原并返回违例列表。
function detectAndRestoreViolations(binding, preTaskSnapshot) {
  const violations = [];
  const beforeEntries = preTaskSnapshot.entries || {};

  // 1. 检测删除/移动导致的原路径消失，以及权限位篡改（含 chmod 000 致不可读）
  for (const relPath of Object.keys(beforeEntries).sort()) {
    const abs = path.join(binding.realPath, relPath);
    let st = null;
    try { st = fs.lstatSync(abs); } catch (_) {}
    const exists = Boolean(st && st.isFile());
    if (!exists) {
      let restored = false;
      const snapRead = readSnapshotFileBytes(binding, preTaskSnapshot, relPath);
      if (snapRead.ok) {
        const wr = writeSafeFileAtomic(binding, relPath, snapRead.buffer, {
          mode: snapRead.mode,
          allowProjectMd: false,
        });
        restored = Boolean(wr.ok);
      }
      violations.push({
        type: 'delete',
        relPath,
        beforeHash: beforeEntries[relPath].sha256,
        restored,
        detail: restored
          ? `检测到删除/移动文件 ${relPath}，已自动从快照还原并暂停等待确认。`
          : `检测到删除/移动文件 ${relPath}，自动还原失败，已暂停等待用户处理。`,
      });
    } else {
      const before = beforeEntries[relPath];
      const curMode = st.mode & 0o777;
      let readable = true;
      try { fs.accessSync(abs, fs.constants.R_OK); } catch (_) { readable = false; }
      if (curMode !== before.mode || !readable) {
        let restored = false;
        const snapRead = readSnapshotFileBytes(binding, preTaskSnapshot, relPath);
        if (snapRead.ok) {
          const wr = writeSafeFileAtomic(binding, relPath, snapRead.buffer, {
            mode: snapRead.mode,
            allowProjectMd: false,
            forceReplace: true,
          });
          restored = Boolean(wr.ok);
        }
        violations.push({
          type: 'mode',
          relPath,
          beforeHash: before.sha256,
          restored,
          detail: restored
            ? `检测到文件 ${relPath} 权限位被篡改，已自动从快照还原内容与权限并暂停等待确认。`
            : `检测到文件 ${relPath} 权限位被篡改，自动还原失败，已暂停等待用户处理。`,
        });
      }
    }
  }

  // 2. 检测敏感路径新增或被修改（不读取敏感内容，只对比 stat）
  const beforeSens = preTaskSnapshot.sensitiveStats || {};
  const afterSens = captureSensitiveStatMap(binding);
  for (const relPath of Object.keys(afterSens).sort()) {
    const a = afterSens[relPath];
    const b = beforeSens[relPath];
    if (!b) {
      // 子任务期间新建的敏感文件：立即移除
      let restored = false;
      try {
        const abs = path.join(binding.realPath, relPath);
        if (a.isFile) {
          fs.unlinkSync(abs);
          restored = true;
        }
      } catch (_) {}
      violations.push({
        type: 'sensitive',
        relPath,
        category: a.category,
        restored,
        detail: `检测到子任务新建敏感路径（类别：${a.category}），已拦截清理并暂停等待确认。`,
      });
    } else if (a.size !== b.size || a.mtimeMs !== b.mtimeMs || a.ino !== b.ino) {
      violations.push({
        type: 'sensitive',
        relPath,
        category: a.category,
        restored: false,
        detail: `检测到敏感路径（类别：${a.category}）元数据在执行期间发生变化，已暂停等待用户核查。`,
      });
    }
  }

  // 2b. 检测原有敏感路径被删除或改名移走（快照从不备份敏感内容，无法自动还原，必须暂停问用户）
  for (const relPath of Object.keys(beforeSens).sort()) {
    if (afterSens[relPath]) continue;
    const b = beforeSens[relPath];
    violations.push({
      type: 'sensitive',
      relPath,
      category: b.category,
      restored: false,
      detail: `检测到敏感路径 ${relPath}（类别：${b.category}）在子任务期间被删除或移动。快照不备份敏感内容，无法自动还原，已暂停等待用户核查。`,
    });
  }

  // 3. 检测 .git 元数据变化
  if (binding.isGitRepo && preTaskSnapshot.gitFingerprint) {
    const afterGit = captureGitFingerprint(binding);
    const beforeStr = JSON.stringify(preTaskSnapshot.gitFingerprint);
    const afterStr = JSON.stringify(afterGit);
    if (beforeStr !== afterStr) {
      violations.push({
        type: 'git_modified',
        relPath: '.git',
        restored: false,
        detail: '检测到 .git 仓库元数据在执行期间发生变化（可能涉及 git 提交/分支/暂存区变更），已暂停交由用户核查。',
      });
    }
  }

  return {
    hasViolations: violations.length > 0,
    violations,
  };
}

// 读取未完成的撤销日志（中断续做用）；snapshotId 必须匹配且未完成才算数
function readPendingUndoJournal(snapshot) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(snapshot.snapDir, 'undo-journal.json'), 'utf8'));
    if (j && j.snapshotId === snapshot.snapshotId && !j.completedAt && Array.isArray(j.ops)) return j;
  } catch (_) {}
  return null;
}

// 预览撤销：列出将恢复的修改/删除文件、将移除的新增文件，以及当前文件与记录后哈希不匹配的并发冲突。
// 若存在中断未完成的撤销日志，则按日志剩余步骤预览（已恢复文件不再误报为用户编辑冲突）。
function previewUndo(binding, snapshot, postDiff) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const toRestore = [];
  const toRemove = [];
  const conflicts = [];

  const pendingJournal = readPendingUndoJournal(snapshot);
  if (pendingJournal) {
    for (const item of pendingJournal.ops) {
      if (item.status === 'done') continue;
      const cur = readSafeFile(binding, item.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (item.op === 'restore') {
        const snapBytes = readSnapshotFileBytes(binding, snapshot, item.path);
        if (cur.ok && snapBytes.ok && cur.sha256 === snapBytes.sha256 && cur.mode === snapBytes.mode) {
          continue; // 已等于快照，续做时幂等跳过
        }
        if (!cur.ok && cur.error !== 'NOT_FOUND') {
          conflicts.push({ path: item.path, reason: cur.detail || cur.error });
          continue;
        }
        if (cur.ok && item.expectedSha256 && cur.sha256 !== item.expectedSha256) {
          conflicts.push({ path: item.path, reason: '文件在撤销中断后已被用户修改，拒绝覆盖' });
          continue;
        }
        if (cur.ok && !item.expectedSha256) {
          conflicts.push({ path: item.path, reason: '原已删除路径目前存在用户新建文件，拒绝覆盖' });
          continue;
        }
        toRestore.push({ path: item.path, status: item.expectedSha256 ? 'M' : 'D', expectedSha256: cur.ok ? cur.sha256 : null, oldMode: item.oldMode });
      } else {
        if (!cur.ok && cur.error === 'NOT_FOUND') continue;
        if (!cur.ok) {
          conflicts.push({ path: item.path, reason: cur.detail || cur.error });
          continue;
        }
        if (item.expectedSha256 && cur.sha256 !== item.expectedSha256) {
          conflicts.push({ path: item.path, reason: '文件在撤销中断后已被用户修改，拒绝移除' });
          continue;
        }
        toRemove.push({ path: item.path, expectedSha256: cur.sha256 });
      }
    }
    return {
      ok: true,
      snapshotId: snapshot.snapshotId,
      toRestore,
      toRemove,
      conflicts,
      hasConflicts: conflicts.length > 0,
      resuming: true,
    };
  }

  const files = Array.isArray(postDiff && postDiff.files) ? postDiff.files : [];

  for (const f of files) {
    if (f.status === 'A') {
      const cur = readSafeFile(binding, f.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (!cur.ok && cur.error === 'NOT_FOUND') {
        continue; // 已被外部删除，无需再删
      }
      if (!cur.ok) {
        conflicts.push({ path: f.path, reason: cur.detail || cur.error });
        continue;
      }
      if (f.afterHash && cur.sha256 !== f.afterHash) {
        conflicts.push({ path: f.path, reason: '文件在本轮结束后已被用户修改，拒绝覆盖/移除' });
        continue;
      }
      toRemove.push({ path: f.path, expectedSha256: cur.sha256 });
    } else if (f.status === 'M') {
      const cur = readSafeFile(binding, f.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (!cur.ok) {
        conflicts.push({ path: f.path, reason: cur.detail || cur.error });
        continue;
      }
      if (f.afterHash && cur.sha256 !== f.afterHash) {
        conflicts.push({ path: f.path, reason: '文件在本轮结束后已被用户修改，拒绝覆盖' });
        continue;
      }
      toRestore.push({ path: f.path, status: 'M', expectedSha256: cur.sha256, oldMode: f.oldMode });
    } else if (f.status === 'D') {
      const cur = readSafeFile(binding, f.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (cur.ok) {
        conflicts.push({ path: f.path, reason: '原已删除路径目前存在用户新建文件，拒绝覆盖' });
        continue;
      }
      if (cur.error !== 'NOT_FOUND') {
        // 符号链接/目录替换/IO 错误等一律视为冲突，绝不盲目覆盖
        conflicts.push({ path: f.path, reason: cur.detail || cur.error });
        continue;
      }
      toRestore.push({ path: f.path, status: 'D', expectedSha256: null, oldMode: f.oldMode });
    }
  }

  return {
    ok: true,
    snapshotId: snapshot.snapshotId,
    toRestore,
    toRemove,
    conflicts,
    hasConflicts: conflicts.length > 0,
  };
}

// 清理因撤销新增文件而变空的子目录（绝不越过项目根目录）
function pruneEmptyParentDirs(binding, relPath) {
  let cur = path.dirname(path.join(binding.realPath, relPath));
  while (cur.startsWith(binding.realPath) && cur !== binding.realPath) {
    try {
      const ents = fs.readdirSync(cur);
      if (ents.length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch (_) {
      break;
    }
  }
}

// 执行撤销：先全量预检冲突，再写恢复日志并逐项原子恢复/移除（支持中断后按日志幂等续做）。
// 禁止 git reset / git clean，严格保留 HEAD 与用户原 index。
function undoRound(binding, snapshot, postDiff, { journalPath = null, resumeJournal = null, onBeforeStep = null } = {}) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const jPath = journalPath || path.join(snapshot.snapDir, 'undo-journal.json');
  let journal;

  if (resumeJournal) {
    journal = resumeJournal;
  } else {
    // 中断续做：存在本快照未完成的撤销日志时直接按日志幂等续做，
    // 避免已恢复文件被误判为用户编辑而永久 UNDO_CONFLICT。
    journal = readPendingUndoJournal(snapshot);
  }

  if (!journal) {
    const preview = previewUndo(binding, snapshot, postDiff);
    if (!preview.ok) return preview;
    if (preview.hasConflicts) {
      return {
        ok: false,
        error: 'UNDO_CONFLICT',
        detail: `撤销预检发现 ${preview.conflicts.length} 处用户并发编辑冲突，已暂停撤销以保留用户修改。`,
        conflicts: preview.conflicts,
      };
    }

    const ops = [];
    for (const r of preview.toRestore) {
      ops.push({
        op: 'restore',
        path: r.path,
        expectedSha256: r.expectedSha256,
        oldMode: r.oldMode,
        status: 'pending',
      });
    }
    for (const d of preview.toRemove) {
      ops.push({
        op: 'remove',
        path: d.path,
        expectedSha256: d.expectedSha256,
        status: 'pending',
      });
    }
    journal = {
      snapshotId: snapshot.snapshotId,
      startedAt: Date.now(),
      completedAt: null,
      ops,
    };
    writeJsonAtomic(jPath, journal);
  }

  for (let i = 0; i < journal.ops.length; i++) {
    const item = journal.ops[i];
    if (item.status === 'done') continue;

    if (typeof onBeforeStep === 'function') {
      onBeforeStep(i, item, journal);
    }

    if (item.op === 'restore') {
      const snapBytes = readSnapshotFileBytes(binding, snapshot, item.path);
      if (!snapBytes.ok) {
        return { ok: false, error: 'UNDO_FAILED', detail: snapBytes.detail, journalPath: jPath };
      }
      // 幂等续做：若当前内容和模式已等于快照，视为已完成
      const cur = readSafeFile(binding, item.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (cur.ok && cur.sha256 === snapBytes.sha256 && cur.mode === snapBytes.mode) {
        item.status = 'done';
        writeJsonAtomic(jPath, journal);
        continue;
      }
      const wr = writeSafeFileAtomic(binding, item.path, snapBytes.buffer, {
        expectedSha256: item.expectedSha256 !== null ? item.expectedSha256 : undefined,
        mode: snapBytes.mode,
        allowProjectMd: false,
      });
      if (!wr.ok) {
        return { ok: false, error: 'UNDO_FAILED', detail: `恢复 ${item.path} 失败：${wr.detail || wr.error}`, journalPath: jPath };
      }
      item.status = 'done';
      writeJsonAtomic(jPath, journal);
    } else if (item.op === 'remove') {
      const cur = readSafeFile(binding, item.path, { maxBytes: DEFAULT_MAX_SINGLE_FILE_BYTES, allowProjectMd: false, encoding: null });
      if (!cur.ok && cur.error === 'NOT_FOUND') {
        item.status = 'done';
        writeJsonAtomic(jPath, journal);
        continue;
      }
      const del = deleteSafeFile(binding, item.path, {
        expectedSha256: item.expectedSha256,
        allowProjectMd: false,
      });
      if (!del.ok) {
        return { ok: false, error: 'UNDO_FAILED', detail: `移除新增文件 ${item.path} 失败：${del.detail || del.error}`, journalPath: jPath };
      }
      pruneEmptyParentDirs(binding, item.path);
      item.status = 'done';
      writeJsonAtomic(jPath, journal);
    }
  }

  journal.completedAt = Date.now();
  writeJsonAtomic(jPath, journal);

  return {
    ok: true,
    snapshotId: snapshot.snapshotId,
    restoredCount: journal.ops.filter((o) => o.op === 'restore').length,
    removedCount: journal.ops.filter((o) => o.op === 'remove').length,
    journalPath: jPath,
  };
}

// 校验快照自身完整性（清单 treeHash 与每条记录原字节均能读出且 sha256 匹配，防损坏快照覆盖工作树）
function verifySnapshotIntegrity(binding, snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.entries || typeof snapshot.entries !== 'object') {
    return { ok: false, error: 'SNAPSHOT_INCOMPLETE', detail: '快照清单缺失或不完整。' };
  }
  if (binding && binding.projectId && snapshot.projectId && snapshot.projectId !== binding.projectId) {
    return { ok: false, error: 'SNAPSHOT_SCOPE_MISMATCH', detail: '快照归属项目与当前绑定不一致。' };
  }
  if (typeof snapshot.treeHash === 'string' && snapshot.treeHash.length > 0) {
    const recomputed = computeTreeHash(snapshot.entries);
    if (recomputed !== snapshot.treeHash) {
      return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: '快照清单 treeHash 校验失败。' };
    }
  }
  for (const relPath of Object.keys(snapshot.entries).sort()) {
    const entry = snapshot.entries[relPath];
    const r = readSnapshotFileBytes(binding, snapshot, relPath);
    if (!r.ok) {
      return { ok: false, error: 'SNAPSHOT_INCOMPLETE', detail: `快照缺少文件备份：${relPath}` };
    }
    if (sha256Buffer(r.buffer) !== entry.sha256) {
      return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: `快照备份校验失败（哈希不匹配）：${relPath}` };
    }
  }
  return { ok: true };
}

// 安全读取宿主快照清单（O_NOFOLLOW + 属主/权限/路径边界校验 + treeHash 与逐项字节复验）
function readSafeSnapshotJson(dir, name) {
  const full = path.join(dir, name);
  const fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (
      !info.isFile()
      || info.nlink !== 1
      || (info.mode & 0o022) !== 0
      || info.size > 16 * 1024 * 1024
      || (typeof process.getuid === 'function' && info.uid !== process.getuid())
    ) {
      const err = new Error('UNSAFE_STORAGE');
      err.code = 'UNSAFE_STORAGE';
      throw err;
    }
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function loadVerifiedSnapshot(binding, snapshotRef, { backupBaseDir } = {}) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;
  if (!snapshotRef || typeof snapshotRef !== 'object') {
    return { ok: false, error: 'SNAPSHOT_MISSING', detail: '缺少可信基线快照引用。' };
  }
  const { snapshotId, runId, round, projectId, snapshotTreeHash } = snapshotRef;
  if (
    typeof snapshotId !== 'string' || !SAFE_SNAPSHOT_SEG_RE.test(snapshotId)
    || typeof runId !== 'string' || !SAFE_SNAPSHOT_SEG_RE.test(runId)
    || !Number.isSafeInteger(round) || round < 1
    || typeof projectId !== 'string' || !SAFE_SNAPSHOT_SEG_RE.test(projectId)
  ) {
    return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: '快照引用标识不合法。' };
  }
  if (binding.projectId && projectId !== binding.projectId) {
    return { ok: false, error: 'SNAPSHOT_SCOPE_MISMATCH', detail: '快照引用归属与当前绑定不一致。' };
  }
  if (typeof backupBaseDir !== 'string' || !backupBaseDir.trim()) {
    return { ok: false, error: 'SNAPSHOT_MISSING', detail: '缺少宿主快照备份根目录。' };
  }
  let baseReal;
  try {
    baseReal = fs.realpathSync(backupBaseDir);
  } catch (_) {
    return { ok: false, error: 'SNAPSHOT_MISSING', detail: '宿主快照备份根目录不存在。' };
  }
  const expectedDir = path.join(baseReal, projectId, runId, `r${round}-${snapshotId}`);
  let realDir;
  try {
    realDir = fs.realpathSync(expectedDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: 'SNAPSHOT_MISSING', detail: `找不到快照目录：${snapshotId}` };
    }
    return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: '快照目录无法解析。' };
  }
  if (realDir !== expectedDir || !realDir.startsWith(baseReal + path.sep)) {
    return { ok: false, error: 'UNSAFE_STORAGE', detail: '快照目录超出备份根或含符号链接。' };
  }
  let manifest;
  try {
    manifest = readSafeSnapshotJson(realDir, 'manifest.json');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, error: 'SNAPSHOT_MISSING', detail: `快照清单不存在：${snapshotId}` };
    }
    if (err && err.code === 'UNSAFE_STORAGE') {
      return { ok: false, error: 'UNSAFE_STORAGE', detail: '快照清单权限、属主或链接状态不安全。' };
    }
    return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: '快照清单损坏或无法解析。' };
  }
  if (
    !manifest || typeof manifest !== 'object'
    || manifest.snapshotId !== snapshotId
    || manifest.runId !== runId
    || manifest.round !== round
    || manifest.projectId !== binding.projectId
    || manifest.realPath !== binding.realPath
    || typeof manifest.treeHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.treeHash)
  ) {
    return { ok: false, error: 'SNAPSHOT_SCOPE_MISMATCH', detail: '快照清单身份与绑定或引用不一致。' };
  }
  if (snapshotTreeHash && manifest.treeHash !== snapshotTreeHash) {
    return { ok: false, error: 'SNAPSHOT_CORRUPT', detail: '快照清单 treeHash 与日志记录的摘要不一致。' };
  }
  // 使用已校验的 realDir 作为 snapDir，防清单内篡改路径
  const verifiedManifest = { ...manifest, snapDir: realDir };
  const integrity = verifySnapshotIntegrity(binding, verifiedManifest);
  if (!integrity.ok) return integrity;
  return { ok: true, snapshot: verifiedManifest };
}

// 核对当前工作树与快照的文件集合、逐字节哈希、权限位及 git 指纹完全一致
function verifyWorkingTreeMatchesSnapshot(binding, snapshot, options) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;

  const diff = computeDiff(binding, snapshot, options);
  if (!diff.ok) return diff;

  const mismatches = [];
  if (diff.files.length > 0) {
    for (const f of diff.files) {
      mismatches.push({ path: f.path, reason: `文件与快照不一致（${f.status}）` });
    }
  }
  if (binding.isGitRepo && snapshot.gitFingerprint) {
    const curGit = captureGitFingerprint(binding);
    if (JSON.stringify(curGit) !== JSON.stringify(snapshot.gitFingerprint)) {
      mismatches.push({ path: '.git', reason: 'git 仓库指纹与轮首快照不一致' });
    }
  }
  if (mismatches.length > 0) {
    return {
      ok: false,
      error: 'ROLLBACK_VERIFY_FAILED',
      detail: `回滚后核验发现 ${mismatches.length} 处差异。`,
      mismatches,
    };
  }
  return { ok: true, treeHash: diff.treeHash };
}

// 写手中途耗尽时的轮首快照自动回滚：
// - 校验绑定与快照完整性
// - 核对所有工作树改动均归属于本轮已确认的工人写入且无并发人工修改（changedHints 仅作线索，归属不明一律进入 rollback_conflict）
// - 复用 previewUndo + undoRound 日志原子复原
// - 复原后逐项核验文件集合、字节、模式与 git 指纹
function rollbackRoundToSnapshot(
  binding,
  snapshot,
  {
    confirmedWritesMap = null,
    journalPath = null,
    onBeforeStep = null,
  } = {}
) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) {
    return { ok: false, error: 'ROLLBACK_CONFLICT', detail: reval.detail || reval.error, conflicts: [] };
  }

  const integrity = verifySnapshotIntegrity(binding, snapshot);
  if (!integrity.ok) {
    return { ok: false, error: 'ROLLBACK_CONFLICT', detail: integrity.detail, conflicts: [] };
  }

  const pendingJournal = readPendingUndoJournal(snapshot);
  const diff = computeDiff(binding, snapshot);
  if (!diff.ok) {
    return { ok: false, error: 'ROLLBACK_CONFLICT', detail: diff.detail || diff.error, conflicts: [] };
  }

  // 若 .git 在本轮期间被修改，进入冲突交由人工确认
  if (binding.isGitRepo && snapshot.gitFingerprint) {
    const curGit = captureGitFingerprint(binding);
    if (JSON.stringify(curGit) !== JSON.stringify(snapshot.gitFingerprint)) {
      return {
        ok: false,
        error: 'ROLLBACK_CONFLICT',
        detail: '检测到 .git 元数据发生变化，拒绝自动覆盖，请人工核查后决定是否恢复。',
        diff,
        conflicts: [{ path: '.git', reason: '.git 指纹变化' }],
      };
    }
  }

  // 无未完成撤销日志时，校验所有变更路径的归属与预期哈希/模式
  if (!pendingJournal && diff.files.length > 0) {
    const conflicts = [];
    if (!confirmedWritesMap || !(confirmedWritesMap instanceof Map)) {
      for (const f of diff.files) {
        conflicts.push({ path: f.path, reason: '无法确认该路径修改是否由工人产生，请人工核对快照差异后再恢复' });
      }
    } else {
      for (const f of diff.files) {
        const rec = confirmedWritesMap.get(f.path);
        if (!rec) {
          conflicts.push({ path: f.path, reason: '路径归属不明（未在已确认的工人写入记录中），拒绝覆盖' });
          continue;
        }
        if (f.status === 'D' && rec.status !== 'D') {
          conflicts.push({ path: f.path, reason: '文件被外部删除，与记录的工人写入不符，拒绝覆盖' });
          continue;
        }
        if (rec.afterHash !== undefined && rec.afterHash !== f.afterHash) {
          conflicts.push({ path: f.path, reason: '文件存在并发修改（哈希与工人退出后记录不符），拒绝覆盖' });
          continue;
        }
        if (rec.afterMode !== undefined && rec.afterMode !== null && f.newMode !== null && rec.afterMode !== f.newMode) {
          conflicts.push({ path: f.path, reason: '文件权限位与工人退出后记录不符，拒绝覆盖' });
          continue;
        }
      }
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        error: 'ROLLBACK_CONFLICT',
        detail: `回滚预检发现 ${conflicts.length} 处归属不明或并发修改，已停止自动还原以保护用户改动。`,
        diff,
        conflicts,
      };
    }
  }

  // 工作树本身已与快照完全一致（工人尚未写入任何文件）
  if (!pendingJournal && diff.files.length === 0) {
    const verify = verifyWorkingTreeMatchesSnapshot(binding, snapshot);
    if (!verify.ok) {
      return { ok: false, error: 'ROLLBACK_CONFLICT', detail: verify.detail, diff, conflicts: verify.mismatches || [] };
    }
    return {
      ok: true,
      snapshotId: snapshot.snapshotId,
      restoredCount: 0,
      removedCount: 0,
      verified: true,
      diff,
    };
  }

  const undoRes = undoRound(binding, snapshot, diff, { journalPath, onBeforeStep });
  if (!undoRes.ok) {
    return {
      ok: false,
      error: undoRes.error === 'UNDO_CONFLICT' ? 'ROLLBACK_CONFLICT' : undoRes.error,
      detail: undoRes.detail,
      diff,
      conflicts: undoRes.conflicts || [],
      journalPath: undoRes.journalPath || journalPath,
    };
  }

  const verify = verifyWorkingTreeMatchesSnapshot(binding, snapshot);
  if (!verify.ok) {
    return {
      ok: false,
      error: 'ROLLBACK_CONFLICT',
      detail: verify.detail,
      diff,
      conflicts: verify.mismatches || [],
      journalPath: undoRes.journalPath,
    };
  }

  return {
    ...undoRes,
    verified: true,
    diff,
  };
}

// P1-1: 用户在 rollback_conflict 下明确选择「按快照还原」时的强制复原（排除 PROJECT.md 托管段，清理未完成撤销日志）
function forceRestoreSnapshot(binding, snapshot, { journalPath = null } = {}) {
  const reval = revalidateBinding(binding);
  if (!reval.ok) return reval;
  const integrity = verifySnapshotIntegrity(binding, snapshot);
  if (!integrity.ok) return integrity;

  const diff = computeDiff(binding, snapshot);
  if (!diff.ok) return diff;

  let restoredCount = 0;
  let removedCount = 0;

  for (const f of diff.files) {
    if (f.path === 'PROJECT.md') continue; // P1-2: PROJECT.md 托管段由主进程重渲染
    if (f.status === 'A') {
      const target = resolveSafePath(binding, f.path, { allowMissingLeaf: true, allowProjectMd: false });
      if (target.ok && target.exists) {
        try {
          fs.unlinkSync(target.absPath);
          removedCount += 1;
        } catch (err) {
          return { ok: false, error: 'FORCE_RESTORE_FAILED', detail: `移除新增文件失败（${f.path}）：${err.message}` };
        }
      }
    } else if (f.status === 'M' || f.status === 'D') {
      const entry = snapshot.entries && snapshot.entries[f.path];
      if (!entry) continue;
      const prevBytes = readSnapshotFileBytes(binding, snapshot, f.path);
      if (!prevBytes.ok) {
        return { ok: false, error: 'FORCE_RESTORE_FAILED', detail: `读取快照备份失败：${f.path}` };
      }
      const w = writeSafeFileAtomic(binding, f.path, prevBytes.buffer, {
        allowProjectMd: false,
        mode: entry.mode,
      });
      if (!w.ok) {
        return { ok: false, error: 'FORCE_RESTORE_FAILED', detail: w.detail || `恢复文件失败：${f.path}` };
      }
      restoredCount += 1;
    }
  }

  // 清理未完成的撤销日志（如有）
  const jPath = journalPath || (snapshot && snapshot.backupDir ? path.join(snapshot.backupDir, 'undo-journal.json') : null);
  if (jPath) {
    try { fs.unlinkSync(jPath); } catch (_) {}
  }

  return {
    ok: true,
    snapshotId: snapshot.snapshotId,
    restoredCount,
    removedCount,
    diff,
  };
}

// 按发布中断前已应用的逆序操作自动回滚工作树至基线快照，并核验完全一致。
// 读取工作树里某个路径的当前状态（用于「中断发布续撤」按哈希对账）。
function readWorkingFileState(binding, relPath) {
  const r = readSafeFile(binding, relPath, { maxBytes: 10 * 1024 * 1024, allowProjectMd: false, encoding: null });
  if (r && r.ok) return { exists: true, sha256: r.sha256, mode: r.mode };
  const code = r && (r.error || r.code);
  if (code === 'NOT_FOUND' || code === 'ENOENT') return { exists: false, sha256: null };
  return { exists: false, sha256: null, error: code || 'READ_FAILED' };
}

// 判断「日志里记的这一步」在当前工作树里到底处于什么状态：
//   applied   = 当前内容就是我写进去的（或 delete 后确实不存在）→ 可以撤；
//   untouched = 当前内容还是基线（add 时不存在）→ 本来就没写，跳过；
//   conflict  = 既不是基线也不是我写的 → 外部编辑，禁止覆盖。
function classifyAppliedOp(binding, baselineSnapshot, op) {
  const relPath = op && op.relPath;
  if (!relPath) return { ok: true, state: 'untouched' };
  const cur = readWorkingFileState(binding, relPath);
  if (cur.error) {
    return { ok: false, state: 'conflict', relPath, detail: `无法读取 ${relPath}：${cur.error}` };
  }
  const written = op.writtenSha256 || null;
  const baseline = baselineSnapshot && baselineSnapshot.entries && baselineSnapshot.entries[relPath]
    ? baselineSnapshot.entries[relPath].sha256
    : null;
  if (op.op === 'add') {
    if (!cur.exists) return { ok: true, state: 'untouched', relPath };
    if (written && cur.sha256 === written) return { ok: true, state: 'applied', relPath };
    return { ok: false, state: 'conflict', relPath, expected: written, actual: cur.sha256 };
  }
  if (op.op === 'modify') {
    if (!cur.exists) return { ok: false, state: 'conflict', relPath, expected: written, actual: null, reason: 'MISSING' };
    if (written && cur.sha256 === written) return { ok: true, state: 'applied', relPath };
    if (baseline && cur.sha256 === baseline) return { ok: true, state: 'untouched', relPath };
    return { ok: false, state: 'conflict', relPath, expected: written, actual: cur.sha256 };
  }
  if (op.op === 'delete') {
    if (!cur.exists) return { ok: true, state: 'applied', relPath };
    if (baseline && cur.sha256 === baseline) return { ok: true, state: 'untouched', relPath };
    return { ok: false, state: 'conflict', relPath, expected: baseline, actual: cur.sha256 };
  }
  return { ok: false, state: 'conflict', relPath, reason: 'UNKNOWN_OP' };
}

function rollbackPartialPublish(binding, baselineSnapshot, appliedOps = [], options = {}) {
  const { verifyApplied = false, tolerateUnrelatedChanges = false } = options || {};
  const reval = revalidateBinding(binding);
  if (!reval.ok) return { ...reval, restoredCount: 0, removedCount: 0, verified: false };

  // 续撤前置对账：先证明每一步「确实是我写的」，再动一个字节。
  // 有外部编辑就整体拒绝（locked:true），交给老板决定，不做「差不多」的覆盖。
  let appliedNow = appliedOps;
  if (verifyApplied) {
    const conflicts = [];
    appliedNow = [];
    for (const item of appliedOps) {
      if (!item || !item.relPath) continue;
      const cls = classifyAppliedOp(binding, baselineSnapshot, item);
      if (!cls.ok) {
        conflicts.push({ relPath: cls.relPath, reason: cls.reason || 'EXTERNAL_EDIT', expected: cls.expected || null, actual: cls.actual || null, detail: cls.detail || null });
        continue;
      }
      if (cls.state === 'applied') appliedNow.push(item);
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        error: 'EXTERNAL_EDIT_CONFLICT',
        detail: `中断发布期间检测到外部编辑（${conflicts.length} 处），已锁定，拒绝覆盖。`,
        locked: true,
        conflicts,
        restoredCount: 0,
        removedCount: 0,
        verified: false,
        skipped: appliedOps.length - appliedNow.length - conflicts.length,
        externalEdits: [],
      };
    }
  }

  let restoredCount = 0;
  let removedCount = 0;
  for (let i = appliedNow.length - 1; i >= 0; i -= 1) {
    const item = appliedNow[i];
    if (!item || !item.relPath) continue;
    if (item.op === 'add') {
      const del = deleteSafeFile(binding, item.relPath, {
        ...(item.writtenSha256 ? { expectedSha256: item.writtenSha256 } : {}),
        allowProjectMd: false,
      });
      if (del.ok) {
        pruneEmptyParentDirs(binding, item.relPath);
        removedCount += 1;
      } else if (del.error !== 'NOT_FOUND') {
        return { ok: false, error: del.error || 'ROLLBACK_FAILED', detail: del.detail, restoredCount, removedCount, verified: false };
      }
    } else if (item.op === 'modify' || item.op === 'delete') {
      const snapRead = readSnapshotFileBytes(binding, baselineSnapshot, item.relPath);
      if (!snapRead.ok) {
        return { ok: false, error: snapRead.error || 'ROLLBACK_FAILED', detail: snapRead.detail, restoredCount, removedCount, verified: false };
      }
      const wr = writeSafeFileAtomic(binding, item.relPath, snapRead.buffer, {
        mode: snapRead.mode,
        allowProjectMd: false,
        forceReplace: true,
      });
      if (!wr.ok) {
        return { ok: false, error: wr.error || 'ROLLBACK_FAILED', detail: wr.detail, restoredCount, removedCount, verified: false };
      }
      restoredCount += 1;
    }
  }

  const verify = verifyWorkingTreeMatchesSnapshot(binding, baselineSnapshot, { includeHostMeta: false });
  if (!verify.ok && tolerateUnrelatedChanges) {
    // 续撤场景：老板的外部编辑本来就该保留，只要求「本次撤掉的那些路径」回到基线。
    const opPaths = new Set(appliedNow.map((item) => item && item.relPath).filter(Boolean));
    const mismatches = verify.mismatches || [];
    const related = mismatches.filter((item) => opPaths.has(item && item.path));
    const unrelated = mismatches.filter((item) => !opPaths.has(item && item.path));
    if (related.length === 0) {
      return {
        ok: true,
        restoredCount,
        removedCount,
        verified: false,
        error: null,
        detail: null,
        mismatches: unrelated,
        externalEdits: unrelated,
        preservedExternalEdits: unrelated.length,
      };
    }
    return {
      ok: false,
      restoredCount,
      removedCount,
      verified: false,
      error: verify.error,
      detail: `撤销后仍有 ${related.length} 处本应复原的路径不一致。`,
      mismatches: related,
      externalEdits: unrelated,
    };
  }
  return {
    ok: verify.ok,
    restoredCount,
    removedCount,
    verified: Boolean(verify.ok),
    error: verify.ok ? null : verify.error,
    detail: verify.ok ? null : verify.detail,
    mismatches: verify.mismatches || [],
    externalEdits: [],
  };
}

module.exports = {
  DEFAULT_MAX_BACKUP_BYTES,
  DEFAULT_MAX_SINGLE_FILE_BYTES,
  isBinaryBuffer,
  captureGitFingerprint,
  captureSensitiveStatMap,
  computeTreeHash,
  createSnapshot,
  readSnapshotFileBytes,
  buildUnifiedDiff,
  computeDiff,
  detectAndRestoreViolations,
  readPendingUndoJournal,
  fsyncDirOf,
  verifySnapshotIntegrity,
  loadVerifiedSnapshot,
  verifyWorkingTreeMatchesSnapshot,
  previewUndo,
  undoRound,
  rollbackRoundToSnapshot,
  forceRestoreSnapshot,
  rollbackPartialPublish,
};
