// R9-W2 测试与发布闸门（一期接线②）。
//
// 输入：冻结暂存目录（候选）+ 已验收基线目录。输出：发布判定 + 确认卡。
//
// 六条闸门：
//   ① 测试只在与 scripts/sandbox/test-runner.sb 同源的 Seatbelt profile 里跑；测试命令从**已验收基线**
//      的 package.json 取，不读候选 scripts；宿主自己算 diff，绝不在候选副本里跑 git（F-P0-1 A）。
//   ② 候选 diff 含可执行配置类文件（package.json / *.config.* / Makefile / workflows / devcontainer …）
//      → 一律标「需老板点头」并附文件清单（F-P0-1 B）。
//   ③ 发布前对候选做凭证字面量与令牌特征扫描，命中即拒绝发布（F-P1-5）。
//   ④ 受保护路径做大小写折叠 + NFC/NFD 归一化，符号链接/硬链接 fail-closed（F-P1-1）。
//   ⑤ 候选改依赖 → 标「需确认 + 宿主按清单重建」，沙盒内不装包（J-P2-4）。
//   ⑥ 确认卡固定输出残余风险文案（RESIDUAL_RISK_TEXT）。
//
// 本模块是纯 Node 服务端代码：不碰界面、不接 run.js、不调用模型、不读凭证文件（只读进程环境里的
// 密钥值用于「是否被写进候选」的比对，且任何输出都不回显明文）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { generateTestRunnerProfile } = require('../scripts/sandbox/gen-profile');
const { parseTestCommand } = require('./test-runner');
const { isHostMetadataPath } = require('./files');

// 确认卡/界面必须原样展示的一句话（老板验收口径，别改写）。
const RESIDUAL_RISK_TEXT = '发布后你自己运行项目代码，这一步不在沙盒里。';

const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024; // 单文件超过就 fail-closed
const DEFAULT_MAX_FILES = 20000;
const DEFAULT_SCAN_BYTES = DEFAULT_MAX_FILE_BYTES;
const CREDENTIAL_SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_CAPTURE_CHARS = 20000;
const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const DEFAULT_TIMEOUT_MS = 90 * 1000;

// 这些目录不进 diff 内容比对：.git 由受保护路径规则记录；node_modules 由宿主预装（J-P2-4）。
const DEFAULT_IGNORE_DIRS = ['.git', 'node_modules'];

const DEPENDENCY_POLICY =
  '依赖由宿主在冻结前按已验收清单预装；候选改了依赖时先让老板确认，再由宿主按清单重建，沙盒内不装包。';

// 受保护路径：命中即 blocked。匹配用 normalizeComparablePath 归一化后的 key。
const PROTECTED_DIR_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.my-agent',
  '.husky',
  '.idea',
  '.vscode',
]);

const PROTECTED_EXACT_FILES = new Set([
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pnpmfile.cjs',
  '.mcp.json',
  '.envrc',
  '.yarnrc',
  '.yarnrc.yml',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

// .env 家族允许提交的模板文件（不含真实值）。
const ENV_TEMPLATE_ALLOW = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);

const CREDENTIAL_SIGNATURES = [
  { kind: 'openai_sk', re: /sk-[A-Za-z0-9_-]{16,}/ },
  { kind: 'github_token', re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { kind: 'aws_access_key', re: /AKIA[0-9A-Z]{16}/ },
  { kind: 'private_key', re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { kind: 'google_api', re: /AIza[0-9A-Za-z_-]{30,}/ },
  { kind: 'slack_token', re: /xox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: 'jwt', re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: 'npm_token', re: /npm_[A-Za-z0-9]{30,}/ },
  { kind: 'gitlab_token', re: /glpat-[A-Za-z0-9_-]{20,}/ },
];

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
]);

// ---------------------------------------------------------------- 路径归一化

// 受保护路径比对专用：反斜杠转正斜杠 → NFC 归一化 → 消解 . / .. → 小写。
// 小写是为了大小写折叠（macOS 默认大小写不敏感，.SSH 就是 .ssh）；NFC 是为了抹平
// macOS 下 NFD 文件名与 NFC 清单之间的差异。
function normalizeComparablePath(raw) {
  const input = String(raw == null ? '' : raw);
  const slashed = input.replace(/\\/g, '/').normalize('NFC');
  const absolute = slashed.startsWith('/');
  const segments = [];
  let traversal = false;
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      traversal = true;
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(seg);
  }
  const key = segments.map((s) => s.toLowerCase()).join('/');
  return { key, segments, absolute, traversal };
}

// ---------------------------------------------------------------- 可执行配置分类

// 候选 diff 里出现这些文件 → 等于候选能改「测试怎么跑」「打包怎么跑」「CI 怎么跑」，
// 一律上确认卡（F-P0-1 B）。返回类别字符串，普通文件返回 null。
function classifyExecutableConfigPath(relRaw) {
  const { key, segments } = normalizeComparablePath(relRaw);
  if (!key) return null;
  const base = segments[segments.length - 1].toLowerCase();

  if (LOCKFILE_BASENAMES.has(base) || base === 'package.json') return 'package-management';

  if (key.startsWith('.github/') || key === '.gitlab-ci.yml' || key.startsWith('.circleci/')) {
    return 'ci-config';
  }
  if (key.startsWith('.devcontainer/')) return 'dev-environment';
  if (key === '.gitmodules' || key === '.gitattributes') return 'repo-config';

  if (
    base === 'makefile' ||
    base === 'gnumakefile' ||
    base === 'dockerfile' ||
    base === 'justfile' ||
    base === 'rakefile' ||
    base === 'build.rs' ||
    base === 'docker-compose.yml' ||
    base === 'docker-compose.yaml' ||
    base === 'compose.yml' ||
    base === 'compose.yaml'
  ) {
    return 'build-config';
  }

  // jest.config.js / vite.config.mjs / webpack.config.ts / babel.config.json …
  if (/\.config\.(js|cjs|mjs|ts|cts|mts|json|ya?ml)$/.test(base)) return 'tool-config';

  if (base.startsWith('.mocharc')) return 'test-config';
  if (
    base === 'pytest.ini' ||
    base === 'tox.ini' ||
    base === 'noxfile.py' ||
    base === 'conftest.py' ||
    base === 'setup.py' ||
    base === 'setup.cfg' ||
    base === 'pyproject.toml'
  ) {
    return 'test-config';
  }
  if (base.startsWith('tsconfig') && base.endsWith('.json')) return 'build-config';
  if (key === '.cargo/config.toml' || key === '.cargo/config') return 'build-config';

  return null;
}

// ---------------------------------------------------------------- 受保护路径

function isEnvFamily(relSegments) {
  const base = relSegments[relSegments.length - 1].toLowerCase();
  if (ENV_TEMPLATE_ALLOW.has(base)) return false;
  if (base === '.env') return true;
  return base.startsWith('.env.');
}

function matchProtectedPath(relRaw, options = {}) {
  const { key, segments } = normalizeComparablePath(relRaw);
  if (!key || segments.length === 0) return { hit: false, path: String(relRaw || ''), segment: null, rule: null };

  // 调用方自定义清单（相对路径，同样归一化后按前缀比）。
  const custom = Array.isArray(options.protectedPaths) ? options.protectedPaths : [];
  for (const entry of custom) {
    const ck = normalizeComparablePath(entry).key;
    if (!ck) continue;
    if (key === ck || key.startsWith(ck + '/')) {
      return { hit: true, path: String(relRaw), segment: ck.split('/').pop(), rule: 'custom' };
    }
  }

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i].toLowerCase();
    if (PROTECTED_DIR_SEGMENTS.has(seg)) {
      return { hit: true, path: String(relRaw), segment: seg, rule: 'ProtectedDir' };
    }
    if (seg.startsWith('.qoder')) {
      return { hit: true, path: String(relRaw), segment: seg, rule: 'ToolStateDir' };
    }
    if (seg.startsWith('.yarnrc')) {
      return { hit: true, path: String(relRaw), segment: seg, rule: 'PackageManagerConfig' };
    }
  }

  const base = segments[segments.length - 1].toLowerCase();
  if (PROTECTED_EXACT_FILES.has(base)) {
    return { hit: true, path: String(relRaw), segment: base, rule: 'ProtectedFile' };
  }
  if (isEnvFamily(segments)) {
    return { hit: true, path: String(relRaw), segment: base, rule: 'EnvFile' };
  }

  return { hit: false, path: String(relRaw), segment: null, rule: null };
}

// ---------------------------------------------------------------- 树遍历 / diff

function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 逐条 lstat：符号链接只记录不跟随；受保护路径只记录不读内容；硬链接记录；
// 超过大小上限的记录，交给上层 fail-closed。
function walkTree(root, options = {}) {
  const maxFileBytes = Number.isFinite(options.maxFileBytes) ? options.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : DEFAULT_MAX_FILES;
  const ignoreDirs = new Set((options.ignoreDirs || DEFAULT_IGNORE_DIRS).map((d) => normalizeComparablePath(d).key));
  const protectedPaths = options.protectedPaths || [];

  const files = new Map();
  const symlinks = [];
  const hardlinks = [];
  const tooLarge = [];
  const skippedDirs = [];
  const protectedHits = [];
  const hostMetadataPaths = [];
  let fileCount = 0;

  const stack = [{ relDir: '', excluded: false }];
  while (stack.length > 0) {
    const { relDir, excluded } = stack.pop();
    const absDir = relDir ? path.join(root, relDir) : root;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      skippedDirs.push({ path: relDir || '.', reason: err && err.code ? err.code : 'READ_ERROR' });
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      if (isHostMetadataPath(rel)) {
        skippedDirs.push({ path: rel, reason: 'IGNORED' });
        hostMetadataPaths.push(rel);
        continue;
      }
      // On the candidate side, inspect names inside excluded directories
      // without reading their files or including them in the code diff.
      if (excluded) {
        if (ent.isDirectory()) stack.push({ relDir: rel, excluded: true });
        continue;
      }
      const abs = path.join(absDir, ent.name);
      const prot = matchProtectedPath(rel, { protectedPaths });

      if (ent.isSymbolicLink()) {
        symlinks.push({ path: rel, reason: 'SYMLINK_IN_STAGING' });
        continue;
      }
      if (ent.isDirectory()) {
        if (prot.hit) {
          // 受保护目录整棵跳过，只留一条命中记录，不读里面任何内容。
          protectedHits.push({ path: rel + '/', rule: prot.rule, kind: 'directory' });
          files.set(rel + '/', { path: rel + '/', size: 0, hash: null, protected: true, isDir: true });
          if (options.checkHostMeta) stack.push({ relDir: rel, excluded: true });
          continue;
        }
        const dirKey = normalizeComparablePath(rel).key;
        if (ignoreDirs.has(dirKey) || ignoreDirs.has(ent.name.toLowerCase())) {
          skippedDirs.push({ path: rel, reason: 'IGNORED' });
          if (options.checkHostMeta) stack.push({ relDir: rel, excluded: true });
          continue;
        }
        stack.push({ relDir: rel, excluded: false });
        continue;
      }
      if (!ent.isFile()) {
        skippedDirs.push({ path: rel, reason: 'NOT_REGULAR_FILE' });
        continue;
      }

      let st;
      try {
        st = fs.lstatSync(abs);
      } catch (err) {
        skippedDirs.push({ path: rel, reason: err && err.code ? err.code : 'STAT_ERROR' });
        continue;
      }
      if (!st.isFile()) {
        skippedDirs.push({ path: rel, reason: 'NOT_REGULAR_FILE' });
        continue;
      }

      if (prot.hit) {
        protectedHits.push({ path: rel, rule: prot.rule, kind: 'file' });
        files.set(rel, { path: rel, size: st.size, hash: null, protected: true });
        fileCount += 1;
        continue;
      }
      if (st.nlink > 1) {
        hardlinks.push({ path: rel, nlink: st.nlink, reason: 'HARDLINK_IN_STAGING' });
        files.set(rel, { path: rel, size: st.size, hash: null, hardlink: true });
        fileCount += 1;
        continue;
      }
      if (st.size > maxFileBytes) {
        tooLarge.push({ path: rel, size: st.size, reason: 'FILE_TOO_LARGE' });
        files.set(rel, { path: rel, size: st.size, hash: null, tooLarge: true });
        fileCount += 1;
        continue;
      }

      let buf;
      try {
        buf = fs.readFileSync(abs);
      } catch (err) {
        skippedDirs.push({ path: rel, reason: err && err.code ? err.code : 'READ_ERROR' });
        continue;
      }
      files.set(rel, { path: rel, size: st.size, hash: hashBuffer(buf) });
      fileCount += 1;
      if (fileCount > maxFiles) {
        tooLarge.push({ path: rel, size: null, reason: 'TOO_MANY_FILES' });
        return { root, files, rels: [...files.keys()], symlinks, hardlinks, tooLarge, skippedDirs, protectedHits, hostMetadataPaths, truncated: true };
      }
    }
  }

  return {
    root,
    files,
    rels: [...files.keys()],
    symlinks,
    hardlinks,
    tooLarge,
    skippedDirs,
    protectedHits,
    hostMetadataPaths,
    truncated: false,
  };
}

// 宿主自己算 diff（不调用 git）：按归一化后的相对路径比对 sha256。
function diffTrees(baselineDir, candidateDir, options = {}) {
  return compareTrees(walkTree(baselineDir, options), walkTree(candidateDir, { ...options, checkHostMeta: true }));
}

function compareTrees(baseline, candidate) {
  return {
    ...compareFileEntries(baseline.files, candidate.files),
    symlinks: candidate.symlinks,
    hardlinks: candidate.hardlinks,
    tooLarge: candidate.tooLarge,
    skippedDirs: candidate.skippedDirs,
    protectedHits: candidate.protectedHits,
    truncated: candidate.truncated,
    scanIntegrity: {
      baseline: summarizeTreeScan(baseline),
      candidate: summarizeTreeScan(candidate),
    },
  };
}

function summarizeTreeScan(tree) {
  const ignored = tree.skippedDirs.filter((entry) => entry.reason === 'IGNORED');
  const issues = [
    ...tree.skippedDirs.filter((entry) => entry.reason !== 'IGNORED'),
    ...tree.symlinks,
    ...tree.hardlinks,
    ...tree.tooLarge,
    ...tree.protectedHits.map(({ path, rule }) => ({ path, reason: rule })),
  ];
  return { complete: issues.length === 0 && !tree.truncated, issues, ignored };
}

function compareFileEntries(baseline, candidate) {
  const all = new Set([...baseline.keys(), ...candidate.keys()]);
  const files = [];

  for (const rel of [...all].sort()) {
    const b = baseline.get(rel) || null;
    const c = candidate.get(rel) || null;
    let status;
    if (b && !c) status = 'deleted';
    else if (!b && c) status = 'added';
    else if (!b || !c) status = 'modified';
    else if (b.hash === null || c.hash === null) status = b.hash === c.hash ? 'unchanged' : 'modified';
    else status = b.hash === c.hash ? 'unchanged' : 'modified';

    files.push({
      path: rel,
      status,
      kind: classifyExecutableConfigPath(rel),
      baselineHash: b ? b.hash : null,
      candidateHash: c ? c.hash : null,
      baselineSize: b ? b.size : null,
      candidateSize: c ? c.size : null,
    });
  }

  const pick = (s) => files.filter((f) => f.status === s).map((f) => f.path);
  return {
    files,
    added: pick('added'),
    modified: pick('modified'),
    deleted: pick('deleted'),
    unchangedCount: files.filter((f) => f.status === 'unchanged').length,
  };
}

// 从 diff 文件清单识别移动/重命名双方与纯删除项，并绑定前置/后置散列。
function detectSensitiveDiffOperations(diff) {
  const files = Array.isArray(diff && diff.files) ? diff.files : [];
  const deletedEntries = files
    .filter((f) => f && (f.status === 'deleted' || f.status === 'D'))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const addedEntries = files
    .filter((f) => f && (f.status === 'added' || f.status === 'A'))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const usedAdded = new Set();
  const movedFiles = [];
  const pureDeletedFiles = [];

  for (const del of deletedEntries) {
    const beforeHash = del.baselineHash || del.beforeHash || null;
    const match = beforeHash
      ? addedEntries.find((add) => !usedAdded.has(add.path) && (add.candidateHash || add.afterHash) === beforeHash)
      : null;
    if (match) {
      usedAdded.add(match.path);
      movedFiles.push({
        from: del.path,
        to: match.path,
        beforeHash,
        afterHash: match.candidateHash || match.afterHash || beforeHash,
      });
    } else {
      pureDeletedFiles.push({ path: del.path, beforeHash });
    }
  }

  const deletedFiles = deletedEntries.map((d) => d.path);
  const sensitiveOperations = [
    ...movedFiles.map((m) => ({
      type: 'move',
      from: m.from,
      to: m.to,
      path: m.from,
      targetPath: m.to,
      beforeHash: m.beforeHash,
      afterHash: m.afterHash,
    })),
    ...pureDeletedFiles.map((d) => ({
      type: 'delete',
      path: d.path,
      beforeHash: d.beforeHash,
    })),
  ];

  return { deletedFiles, movedFiles, pureDeletedFiles, sensitiveOperations };
}

// 与 freezeCandidateToStaging 一致的候选树哈希（按排序后的常规文件 relPath/size/sha256）。
function computeCandidateTreeHash(tree) {
  if (!tree || !(tree.files instanceof Map)) return null;
  const rows = [];
  for (const rel of [...tree.files.keys()].sort()) {
    const meta = tree.files.get(rel);
    if (!meta || meta.protected || meta.isDir || !meta.hash) continue;
    if (isHostMetadataPath(rel)) continue;
    const parts = rel.split('/');
    if (parts.slice(0, -1).some((dir) => DEFAULT_IGNORE_DIRS.includes(dir.toLowerCase()))) continue;
    rows.push(`${rel}\0${meta.size}\0${meta.hash}\n`);
  }
  return crypto.createHash('sha256').update(rows.join('')).digest('hex');
}

// 候选树散列（launcher 冻结口径：rel\0size\0sha256\n，不含 mode）。
// 集成阶段拿到的是快照 entries（snapshot 口径，含 mode），哈希空间不同，不能直接互比；
// 用本函数在同一口径下重算，才能和 launcher 冻结的候选树散列对齐。
function computeCandidateTreeHashFromEntries(entries) {
  const list = entries instanceof Map ? [...entries.entries()] : Object.entries(entries || {});
  const rows = [];
  for (const [relPath, meta] of list) {
    if (typeof relPath !== 'string' || !relPath || !meta) continue;
    const hash = meta.sha256 || meta.hash;
    if (typeof hash !== 'string') continue;
    if (isHostMetadataPath(relPath)) continue;
    const parts = relPath.split('/');
    if (parts.slice(0, -1).some((dir) => DEFAULT_IGNORE_DIRS.includes(dir.toLowerCase()))) continue;
    rows.push(`${relPath}\0${Number(meta.size) || 0}\0${hash}\n`);
  }
  rows.sort();
  return crypto.createHash('sha256').update(rows.join('')).digest('hex');
}

// ---------------------------------------------------------------- 凭证扫描

// 只收「名字像密钥」且值够长的环境变量；不读文件、不读 keychain。
function collectHostSecrets(input = {}) {
  const env = input && input.env ? input.env : process.env;
  const NAME_RE = /(API_KEY|APIKEY|ACCESS_KEY|ACCESS_TOKEN|AUTH_TOKEN|_TOKEN|_SECRET|SECRET_KEY|PASSWORD|PASSWD|_KEY)$/i;
  const out = [];
  const seen = new Set();
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value !== 'string') continue;
    if (value.length < 12) continue;
    if (!NAME_RE.test(name)) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= 50) break;
  }
  return out;
}

function countLines(text, from, to, line) {
  const span = text.slice(from, to);
  for (let i = span.indexOf('\n'); i !== -1; i = span.indexOf('\n', i + 1)) line += 1;
  return line;
}

// JWT 的前两段没有长度上限。只记跨块段状态，不保留整段令牌。
function createJwtScanner(report) {
  let line = 1;
  let length = 0;
  let tail = '';
  let prefixEnd = -1;
  let previousIsFirst = false;
  let previousIsSecond = false;

  return (text) => {
    for (const [part] of text.matchAll(/[A-Za-z0-9_-]+|\.|[^A-Za-z0-9_.-]+/g)) {
      if (/^[A-Za-z0-9_-]/.test(part)) {
        if (prefixEnd === -1) {
          const index = (tail + part).indexOf('eyJ');
          if (index !== -1) prefixEnd = length - tail.length + index + 3;
        }
        if (previousIsSecond && length < 10 && length + part.length >= 10) report(line);
        length += part.length;
        tail = (tail + part).slice(-2);
        continue;
      }
      const dot = part === '.';
      previousIsSecond = dot && previousIsFirst && length >= 10;
      previousIsFirst = dot && prefixEnd !== -1 && length - prefixEnd >= 10;
      length = 0;
      tail = '';
      prefixEnd = -1;
      line = countLines(part, 0, part.length, line);
    }
  };
}

function scanCandidateCredentials(candidateDir, options = {}) {
  const tree = options.tree || walkTree(candidateDir, options);
  const fileLimit = Number.isFinite(options.maxFileBytes) ? options.maxFileBytes : DEFAULT_SCAN_BYTES;
  const maxBytes = Number.isFinite(options.maxBytes) ? Math.min(options.maxBytes, fileLimit) : fileLimit;
  const literals = (options.secrets || [])
    .filter((s) => typeof s === 'string' && s.length >= 8)
    .map((s) => Buffer.from(s, 'utf8').toString('latin1'))
    .filter((s) => s.length <= maxBytes);
  // JWT 单独维护段状态。其余特征的最短可判定前缀均小于 64 字节。
  const signatures = CREDENTIAL_SIGNATURES.filter((sig) => sig.kind !== 'jwt')
    .map((sig) => ({ kind: sig.kind, re: new RegExp(sig.re.source, 'g') }));
  const overlap = literals.reduce((max, s) => Math.max(max, s.length - 1), 64);
  const findings = [];
  const incomplete = new Set([
    ...(tree.skippedDirs || []).filter((entry) => entry.reason !== 'IGNORED'),
    ...(tree.symlinks || []),
    ...(tree.hardlinks || []),
    ...(tree.tooLarge || []),
    ...(tree.protectedHits || []),
  ].map((entry) => entry.path));
  const chunk = Buffer.allocUnsafe(CREDENTIAL_SCAN_CHUNK_BYTES);

  for (const rel of tree.rels) {
    const meta = tree.files.get(rel);
    if (!meta || meta.protected || meta.isDir || meta.tooLarge || meta.hardlink) continue;
    if (meta.size > maxBytes) {
      incomplete.add(rel);
      continue;
    }

    const seen = new Set();
    const report = (kind, line) => {
      const id = kind + ':' + line;
      if (seen.has(id)) return;
      seen.add(id);
      findings.push({ path: rel, kind, line, secretPreview: '[REDACTED]' });
    };
    const pendingLiterals = new Set(literals);
    const scanJwt = createJwtScanner((line) => report('jwt', line));
    const abs = path.join(candidateDir, rel);
    try {
      if (!fs.constants.O_NOFOLLOW || fs.realpathSync(abs) !== abs) throw new Error('Unsafe scan path');
      const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== meta.size || stat.size > maxBytes) {
          throw new Error('Unsafe or changed scan file');
        }
        const hash = crypto.createHash('sha256');
        let bytesRead = 0;
        let carry = '';
        let startLine = 1;
        for (;;) {
          const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - bytesRead + 1), null);
          if (n === 0) break;
          bytesRead += n;
          if (bytesRead > stat.size) throw new Error('Scan file grew');
          hash.update(chunk.subarray(0, n));
          // Latin-1 映射保留每个原始字节，包含 NUL 和非法 UTF-8。
          const next = chunk.toString('latin1', 0, n);
          const text = carry + next;
          for (const literal of pendingLiterals) {
            const index = text.indexOf(literal);
            if (index === -1) continue;
            report('literal', countLines(text, 0, index, startLine));
            pendingLiterals.delete(literal);
          }
          for (const { kind, re } of signatures) {
            let offset = 0;
            let line = startLine;
            for (const match of text.matchAll(re)) {
              line = countLines(text, offset, match.index, line);
              report(kind, line);
              offset = match.index;
            }
          }
          scanJwt(next);
          const carryStart = Math.max(0, text.length - overlap);
          startLine = countLines(text, 0, carryStart, startLine);
          carry = text.slice(carryStart);
        }
        if (bytesRead !== stat.size || hash.digest('hex') !== meta.hash) throw new Error('Scan file changed');
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {
      incomplete.add(rel);
    }
  }

  return { findings, incompleteCount: incomplete.size };
}

// 保持调用方的 findings 数组契约；发布闸门同时检查扫描完整性。
function findCredentialLeaks(candidateDir, options = {}) {
  return scanCandidateCredentials(realpathOrSelf(candidateDir), options).findings;
}

function redactText(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets || []) {
    if (typeof secret !== 'string' || secret.length < 8) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  for (const sig of CREDENTIAL_SIGNATURES) {
    out = out.replace(new RegExp(sig.re.source, 'g'), '[REDACTED:' + sig.kind + ']');
  }
  return out;
}

// ---------------------------------------------------------------- 依赖比对

const DEPENDENCY_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function normalizeDepSpec(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// 候选改了依赖 → 需要老板确认，并由宿主按清单重建（沙盒内不装包，J-P2-4）。
function compareDependencies(baselinePkg, candidatePkg) {
  const b = baselinePkg && typeof baselinePkg === 'object' ? baselinePkg : {};
  const c = candidatePkg && typeof candidatePkg === 'object' ? candidatePkg : {};
  const packages = [];

  for (const group of DEPENDENCY_GROUPS) {
    const bg = b[group] && typeof b[group] === 'object' ? b[group] : {};
    const cg = c[group] && typeof c[group] === 'object' ? c[group] : {};
    const names = new Set([...Object.keys(bg), ...Object.keys(cg)]);
    for (const name of [...names].sort()) {
      const from = normalizeDepSpec(bg[name]);
      const to = normalizeDepSpec(cg[name]);
      if (from === to) continue;
      packages.push({ name, group, from, to });
    }
  }

  let installConfigChanged = false;
  const metaKeys = ['overrides', 'resolutions', 'packageManager', 'workspaces', 'engines'];
  for (const k of metaKeys) {
    if (normalizeDepSpec(b[k]) !== normalizeDepSpec(c[k])) installConfigChanged = true;
  }

  return { changed: packages.length > 0, packages, installConfigChanged };
}

// ---------------------------------------------------------------- 基线测试命令

const DISALLOWED_TEST_EXECUTABLES = new Set(['npm', 'npx', 'yarn', 'pnpm', 'bun', 'corepack', 'sh', 'bash', 'zsh']);

// 测试命令唯一来源：已验收基线的 package.json scripts.test。
// 候选的 scripts 一律不读——候选能改测试命令就等于能自证清白。
function deriveBaselineTestPlan(input = {}) {
  const baselineDir = input.baselineDir;
  if (!baselineDir) {
    return { ok: false, error: 'NO_BASELINE_DIR', detail: '缺少已验收基线目录。', source: 'baseline' };
  }
  const pkgPath = path.join(baselineDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      error: 'INVALID_BASELINE_PACKAGE_JSON',
      detail: '基线的 package.json 读不出来：' + (err && err.message ? err.message : String(err)),
      source: 'baseline',
    };
  }

  const script = pkg && pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test.trim() : '';
  if (!script) {
    return {
      ok: false,
      error: 'NO_BASELINE_TEST_SCRIPT',
      detail: '已验收基线的 package.json 没有 scripts.test，不能把「没测试」当作通过。',
      source: 'baseline',
    };
  }

  const parsed = parseTestCommand(script);
  if (!parsed.ok) {
    return {
      ok: false,
      error: 'INVALID_BASELINE_TEST_COMMAND',
      detail: parsed.detail || parsed.error || '基线测试命令不合法。',
      source: 'baseline',
      baselineScript: script,
      parseError: parsed.error || null,
    };
  }
  if (parsed.steps.length !== 1) {
    return {
      ok: false,
      error: 'INVALID_BASELINE_TEST_COMMAND',
      detail: '基线测试命令必须是一条步骤（当前 ' + parsed.steps.length + ' 条），多步请在脚本内部编排。',
      source: 'baseline',
      baselineScript: script,
    };
  }

  const step = parsed.steps[0];
  const exeBase = path.basename(step.executable).toLowerCase();
  if (DISALLOWED_TEST_EXECUTABLES.has(exeBase)) {
    return {
      ok: false,
      error: 'UNSUPPORTED_TEST_EXECUTABLE',
      detail:
        '基线测试命令用了 ' + exeBase + '，它会再读候选的 package.json，等于把测试命令交给候选决定；' +
        '请把基线 scripts.test 改成直接调用运行时（例如 node <script>）。',
      source: 'baseline',
      baselineScript: script,
    };
  }

  return {
    ok: true,
    source: 'baseline',
    baselineScript: script,
    raw: step.raw,
    executable: step.executable,
    argv: step.argv.slice(),
  };
}

// ---------------------------------------------------------------- 沙盒内跑测试

function buildSandboxEnv(sandboxTmp) {
  // 清洗环境：只留不会泄密、也不会让测试连网/借代理的变量。
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: sandboxTmp,
    TMPDIR: sandboxTmp,
    TMP: sandboxTmp,
    TEMP: sandboxTmp,
    npm_config_cache: path.join(sandboxTmp, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    NO_COLOR: '1',
    CI: '1',
  };
}

function killProcessTree(child) {
  if (!child) return;
  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (_) {}
  }
  try {
    child.kill('SIGKILL');
  } catch (_) {}
}

function realpathOrSelf(p) {
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return p;
  }
}

// 在 Seatbelt（test-runner.sb + 生成参数）里跑基线测试命令，cwd = 冻结暂存目录。
// 任何前置条件不满足都 fail-closed：不降级到无沙盒执行。
async function runGateTests(input = {}) {
  const candidateDir = input.candidateDir ? realpathOrSelf(input.candidateDir) : null;
  const baselineDir = input.baselineDir ? realpathOrSelf(input.baselineDir) : null;
  const sandboxExecPath = input.sandboxExecPath || SANDBOX_EXEC_BIN;
  const nodeBin = input.nodeBin || process.execPath;
  const npmBin = input.npmBin || '/usr/local/bin/npm';
  const spawnFn = typeof input.spawnFn === 'function' ? input.spawnFn : spawn;
  const timeoutMs = Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS;
  const secrets = (input.secrets || []).filter((s) => typeof s === 'string' && s.length >= 8);

  const fail = (error, detail) => ({
    ok: false,
    ran: false,
    passed: false,
    isolated: false,
    error,
    detail: detail || null,
    exitCode: null,
    signal: null,
    timedOut: false,
    command: null,
    profilePath: null,
    stdout: '',
    stderr: '',
    durationMs: 0,
  });

  if (!baselineDir || !candidateDir) return fail('MISSING_DIRECTORY', '缺少基线目录或候选目录。');
  if (!fs.existsSync(sandboxExecPath) || !fs.statSync(sandboxExecPath).isFile()) {
    return fail('ISOLATION_UNAVAILABLE', '找不到 ' + sandboxExecPath + '，无法在沙盒里跑测试，拒绝退化为直接执行。');
  }

  const profilePath = input.profilePath || path.join(input.sandboxTmp || candidateDir, 'test-runner.generated.sb');
  let profile;
  try {
    profile = generateTestRunnerProfile({
      appDataRoot: input.appDataRoot,
      copiesRoot: input.copiesRoot,
      projectDir: candidateDir,
      sandboxTmp: input.sandboxTmp,
      nodeBin,
      npmBin,
      baseProfilePath: input.baseProfilePath,
      outputPath: profilePath,
    });
  } catch (err) {
    const code = err && err.code ? err.code : 'PROFILE_GENERATION_FAILED';
    return fail(code, err && err.message ? err.message : String(err));
  }

  const plan = deriveBaselineTestPlan({ baselineDir });
  if (!plan.ok) return fail(plan.error, plan.detail);

  const env = buildSandboxEnv(profile.params.SANDBOX_TMP);
  const args = [...profile.sbArgs, profile.params.NODE_BIN, ...plan.argv];
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(sandboxExecPath, args, {
        cwd: profile.params.PROJECT_DIR,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve(fail('SPAWN_FAILED', err && err.message ? err.message : String(err)));
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const passed = !timedOut && code === 0;
      resolve({
        ok: passed,
        ran: true,
        passed,
        isolated: true,
        error: timedOut ? 'TEST_TIMEOUT' : null,
        detail: timedOut
          ? '测试超过 ' + timeoutMs + 'ms 未结束，已 SIGKILL 整个进程组。'
          : passed
            ? null
            : '测试退出码 ' + String(code) + (signal ? '（signal ' + signal + '）' : ''),
        exitCode: code == null ? null : code,
        signal: signal || null,
        timedOut,
        command: { executable: profile.params.NODE_BIN, argv: plan.argv.slice(), raw: plan.raw },
        profilePath: profile.profilePath,
        stdout: redactText(stdout, secrets).slice(-MAX_CAPTURE_CHARS),
        stderr: redactText(stderr, secrets).slice(-MAX_CAPTURE_CHARS),
        durationMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      setImmediate(() => finish(null, 'SIGKILL'));
    }, timeoutMs);

    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (child.stderr && typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
    if (child.stdout) child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > MAX_CAPTURE_CHARS * 2) stdout = stdout.slice(-MAX_CAPTURE_CHARS);
    });
    if (child.stderr) child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > MAX_CAPTURE_CHARS * 2) stderr = stderr.slice(-MAX_CAPTURE_CHARS);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(fail('SPAWN_FAILED', err && err.message ? err.message : String(err)));
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

// ---------------------------------------------------------------- 发布判定

function readPackageJsonSafe(dir) {
  const p = path.join(dir, 'package.json');
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, ok: false, pkg: null, error: null };
    return { exists: true, ok: false, pkg: null, error: '无法读取 package.json' };
  }
  try {
    return { exists: true, ok: true, pkg: JSON.parse(raw), error: null };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      pkg: null,
      error: 'package.json 不是合法 JSON',
    };
  }
}

function buildConfirmationCard(result) {
  const r = result || {};
  const diff = r.diff || { added: [], modified: [], deleted: [] };
  const changed = (diff.added || []).length + (diff.modified || []).length + (diff.deleted || []).length;
  const lines = [];

  lines.push(
    '改动：' + changed + ' 个文件（新增 ' + (diff.added || []).length +
      ' / 修改 ' + (diff.modified || []).length +
      ' / 删除 ' + (diff.deleted || []).length + '）',
  );

  const deleted = Array.isArray(r.deletedFiles)
    ? r.deletedFiles
    : Array.isArray(diff.deleted)
      ? diff.deleted
      : [];
  if (deleted.length > 0) {
    lines.push('删除/移动文件：' + deleted.length + ' 个需要老板点头 —— ' + deleted.join('、'));
  }

  const moved = Array.isArray(r.movedFiles) ? r.movedFiles : [];
  if (moved.length > 0) {
    lines.push(
      '移动文件（双方路径与前置哈希）：' +
        moved.map((m) => `${m.from} -> ${m.to}（前置哈希 ${String(m.beforeHash || '').slice(0, 12)}）`).join('；'),
    );
  }
  const pureDeletes = Array.isArray(r.sensitiveOperations)
    ? r.sensitiveOperations.filter((op) => op && op.type === 'delete')
    : [];
  if (pureDeletes.length > 0) {
    lines.push(
      '删除前置哈希绑定：' +
        pureDeletes.map((d) => `${d.path}（前置哈希 ${String(d.beforeHash || '').slice(0, 12)}）`).join('；'),
    );
  }
  if (r.candidateTreeHash && (r.requiresOwnerApproval || deleted.length > 0 || moved.length > 0)) {
    lines.push('候选树散列：' + r.candidateTreeHash);
  }

  const execs = r.executableConfigFiles || [];
  if (execs.length === 0) {
    lines.push('可执行配置：没有改动。');
  } else {
    lines.push('可执行配置：' + execs.length + ' 个需要老板点头 —— ' + execs.map((f) => f.path).join('、'));
  }

  const deps = r.dependencyChanges || {};
  if (deps.requiresHostRebuild) {
    const names = (deps.packages || []).map((p) => p.name + (p.to === null ? '（删除）' : ' → ' + String(p.to)));
    lines.push(
      '依赖：' + (names.length > 0 ? names.join('、') : '锁文件/安装配置变了') +
        '；需要确认，并由宿主按清单重建（沙盒内不装包）。',
    );
  } else {
    lines.push('依赖：没有变化。');
  }

  const leaks = r.credentialFindings || [];
  const scan = diff.scanIntegrity;
  if (scan && (!scan.baseline.complete || !scan.candidate.complete)) {
    const status = (side) => side.complete ? '完整' : '未完成';
    lines.push('树扫描未完成，已拦下（基线：' + status(scan.baseline) + '，候选：' + status(scan.candidate) + '）。');
  }
  if ((r.reasons || []).some((reason) => reason.code === 'CREDENTIAL_SCAN_INCOMPLETE')) {
    lines.push('凭证扫描未完成，已拦下，不发布。');
  } else if (leaks.length > 0) {
    lines.push('凭证扫描：命中 ' + leaks.length + ' 处，已拦下，不发布。');
  } else {
    lines.push('凭证扫描：候选里没有发现宿主凭证字面量或已知令牌特征。');
  }

  const prot = r.protectedFindings || [];
  lines.push(prot.length === 0 ? '受保护路径：没有命中。' : '受保护路径：命中 ' + prot.length + ' 处，已拦下。');

  if (r.test) {
    if (r.test.ran) {
      lines.push(
        r.test.passed
          ? '测试：在沙盒里跑通（' + (r.test.command ? r.test.command.raw : '') + '）。'
          : '测试：在沙盒里失败（' + String(r.test.detail || r.test.error || '未知原因') + '）。',
      );
    } else {
      lines.push('测试：没有跑起来（' + String(r.test.error || '未知原因') + '）。');
    }
  } else {
    lines.push('测试：本次没有跑（只做了静态检查）。');
  }

  lines.push(RESIDUAL_RISK_TEXT);
  return { residualRisk: RESIDUAL_RISK_TEXT, lines };
}

// 输入冻结暂存目录 + 已验收基线，输出发布判定。
async function evaluateCandidate(input = {}) {
  const baselineDir = input.baselineDir ? realpathOrSelf(input.baselineDir) : null;
  const candidateDir = input.candidateDir ? realpathOrSelf(input.candidateDir) : null;
  if (!baselineDir || !candidateDir) {
    const reasons = [
      { code: 'MISSING_DIRECTORY', detail: '缺少基线目录或候选目录。' },
      { code: 'CREDENTIAL_SCAN_INCOMPLETE', detail: '无法开始凭证扫描，拒绝复核及发布。' },
    ];
    return {
      status: 'blocked',
      ok: false,
      releaseAllowed: false,
      requiresOwnerApproval: false,
      reasons,
      diff: { files: [], added: [], modified: [], deleted: [] },
      executableConfigFiles: [],
      deletedFiles: [],
      movedFiles: [],
      sensitiveOperations: [],
      baselineTreeHash: null,
      candidateTreeHash: null,
      dependencyChanges: { changed: false, packages: [], installConfigChanged: false, lockfileChanged: false, requiresHostRebuild: false },
      credentialFindings: [],
      protectedFindings: [],
      symlinks: [],
      hardlinks: [],
      installAllowed: false,
      dependencyPolicy: DEPENDENCY_POLICY,
      test: null,
      testPlan: null,
      confirmationCard: buildConfirmationCard({ reasons }),
    };
  }

  const secrets = [
    ...(Array.isArray(input.secrets) ? input.secrets : []),
    ...collectHostSecrets({ env: input.env || process.env }),
  ].filter((s, i, arr) => typeof s === 'string' && s.length >= 8 && arr.indexOf(s) === i);

  const walkOptions = {
    maxFileBytes: input.maxFileBytes,
    maxFiles: input.maxFiles,
    protectedPaths: input.protectedPaths || [],
  };
  const candidateTree = walkTree(candidateDir, { ...walkOptions, checkHostMeta: true });
  const baselineTree = walkTree(baselineDir, walkOptions);
  const diff = compareTrees(baselineTree, candidateTree);

  const reasons = [];
  if (candidateTree.hostMetadataPaths.length > 0) {
    reasons.push({
      code: 'CANDIDATE_TOUCHES_HOST_META',
      detail: '候选包含宿主元数据路径：' + candidateTree.hostMetadataPaths.join('、'),
    });
  }
  if (!diff.scanIntegrity.baseline.complete || !diff.scanIntegrity.candidate.complete) {
    reasons.push({
      code: 'TREE_SCAN_INCOMPLETE',
      detail: '树扫描未完成（基线 ' + diff.scanIntegrity.baseline.issues.length +
        ' 项，候选 ' + diff.scanIntegrity.candidate.issues.length + ' 项），拒绝复核及发布。',
    });
  }

  const protectedFindings = (diff.protectedHits || []).map((h) => ({ path: h.path, rule: h.rule, kind: h.kind }));
  if (protectedFindings.length > 0) {
    reasons.push({
      code: 'PROTECTED_PATH',
      detail: '候选里出现受保护路径：' + protectedFindings.map((f) => f.path).join('、'),
    });
  }

  if ((diff.symlinks || []).length > 0) {
    reasons.push({
      code: 'SYMLINK_IN_STAGING',
      detail: '冻结暂存目录里出现符号链接（' + diff.symlinks.map((s) => s.path).join('、') + '），拒绝跟随、拒绝发布。',
    });
  }
  if ((diff.hardlinks || []).length > 0) {
    reasons.push({
      code: 'HARDLINK_IN_STAGING',
      detail: '冻结暂存目录里出现硬链接（' + diff.hardlinks.map((s) => s.path).join('、') + '），拒绝发布。',
    });
  }
  if ((diff.tooLarge || []).length > 0) {
    reasons.push({
      code: 'FILE_TOO_LARGE',
      detail: '有文件超出可审阅上限（' + diff.tooLarge.map((s) => s.path + ':' + String(s.reason)).join('、') + '），不敢放行。',
    });
  }

  // 依赖：候选 package.json 读不出来 → 拦；能读 → 逐组比对。
  const baselinePkg = baselineTree.files.get('package.json')?.hash
    ? readPackageJsonSafe(baselineDir)
    : { exists: false, pkg: null };
  const candidatePkg = candidateTree.files.get('package.json')?.hash
    ? readPackageJsonSafe(candidateDir)
    : { exists: false, pkg: null };
  if (candidatePkg.exists && !candidatePkg.ok) {
    reasons.push({ code: 'INVALID_PACKAGE_JSON', detail: '候选的 package.json 解析失败：' + String(candidatePkg.error) });
  }

  const depCmp = compareDependencies(baselinePkg.pkg, candidatePkg.pkg);
  const lockfileChanged = (diff.files || []).some(
    (f) => LOCKFILE_BASENAMES.has(path.basename(f.path).toLowerCase()) && f.status !== 'unchanged',
  );
  const dependencyChanges = {
    changed: depCmp.changed,
    packages: depCmp.packages,
    installConfigChanged: depCmp.installConfigChanged,
    lockfileChanged,
    requiresHostRebuild: depCmp.changed || depCmp.installConfigChanged || lockfileChanged,
  };
  if (dependencyChanges.requiresHostRebuild) {
    reasons.push({
      code: 'DEPENDENCIES_CHANGED',
      detail: '候选改了依赖或安装配置，需要老板确认，并由宿主按清单重建（沙盒内不装包）。',
    });
  }

  // 可执行配置：只要 diff 里出现就上确认卡（新增/修改/删除都算）。
  const executableConfigFiles = (diff.files || [])
    .filter((f) => f.kind && f.status !== 'unchanged')
    .map((f) => ({ path: f.path, kind: f.kind, status: f.status }));
  if (executableConfigFiles.length > 0) {
    reasons.push({
      code: 'EXECUTABLE_CONFIG_CHANGED',
      detail:
        '候选改了可执行配置类文件（' + executableConfigFiles.map((f) => f.path).join('、') +
        '），等于能改测试/打包/CI 的行为，必须老板点头。',
    });
  }

  // 删除或移动/重命名导致的旧路径删除：只要 diff.deleted 非空就上确认卡，须老板确认（R9-DEL）；
  // 若同哈希配对到新增路径，额外按双方路径输出移动项与前置哈希绑定。
  const { deletedFiles, movedFiles, sensitiveOperations } = detectSensitiveDiffOperations(diff);
  const baselineTreeHash = computeCandidateTreeHash(baselineTree);
  const candidateTreeHash = computeCandidateTreeHash(candidateTree);
  if (deletedFiles.length > 0) {
    reasons.push({
      code: 'CANDIDATE_DELETES_FILES',
      paths: deletedFiles.slice(),
      detail:
        '候选将删除或移动/重命名以下文件（' + deletedFiles.join('、') +
        '），必须经老板确认后才能发布。',
    });
  }
  if (movedFiles.length > 0) {
    reasons.push({
      code: 'CANDIDATE_MOVES_FILES',
      moves: movedFiles.map((m) => ({ ...m })),
      detail:
        '候选将移动/重命名以下文件（' + movedFiles.map((m) => `${m.from} -> ${m.to}`).join('、') +
        '），必须经老板确认后才能发布。',
    });
  }

  const { findings: credentialFindings, incompleteCount } = scanCandidateCredentials(candidateDir, {
    secrets,
    maxBytes: input.maxScanBytes,
    maxFileBytes: input.maxFileBytes,
    tree: candidateTree,
  });
  if (incompleteCount > 0) {
    reasons.push({
      code: 'CREDENTIAL_SCAN_INCOMPLETE',
      detail: '凭证扫描未完成，有 ' + incompleteCount + ' 项无法完整扫描，拒绝复核及发布。',
    });
  }
  if (credentialFindings.length > 0) {
    reasons.push({
      code: 'CREDENTIAL_LEAK',
      detail: '候选里发现 ' + credentialFindings.length + ' 处凭证字面量/令牌特征（内容已脱敏），拒绝发布。',
    });
  }

  const blockedCodes = new Set(['MISSING_DIRECTORY', 'CANDIDATE_TOUCHES_HOST_META', 'TREE_SCAN_INCOMPLETE', 'PROTECTED_PATH', 'SYMLINK_IN_STAGING', 'HARDLINK_IN_STAGING', 'FILE_TOO_LARGE', 'INVALID_PACKAGE_JSON', 'CREDENTIAL_LEAK', 'CREDENTIAL_SCAN_INCOMPLETE']);
  const blocked = reasons.some((r) => blockedCodes.has(r.code));

  let test = null;
  let testPlan = null;
  if (!blocked && input.runTests !== false) {
    // 只有没被拦下才跑测试；命令取基线，环境清洗，全程在 test-runner.sb 里。
    const result = await runGateTests({
      baselineDir,
      candidateDir,
      appDataRoot: input.appDataRoot,
      copiesRoot: input.copiesRoot,
      sandboxTmp: input.sandboxTmp,
      nodeBin: input.nodeBin,
      npmBin: input.npmBin,
      baseProfilePath: input.baseProfilePath,
      timeoutMs: input.timeoutMs,
      spawnFn: input.spawnFn,
      sandboxExecPath: input.sandboxExecPath,
      secrets,
    });
    test = {
      ran: result.ran,
      passed: result.passed,
      isolated: result.isolated,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      error: result.error,
      detail: result.detail,
      command: result.command,
      profilePath: result.profilePath,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
    };
    testPlan = deriveBaselineTestPlan({ baselineDir });
    if (!test.passed) {
      reasons.push({
        code: result.ran ? 'TESTS_FAILED' : 'TESTS_NOT_RUN',
        detail: result.ran
          ? '沙盒内测试没通过：' + String(result.detail || result.error || '未知原因')
          : '测试没跑起来：' + String(result.detail || result.error || '未知原因'),
      });
    }
  } else if (!blocked) {
    testPlan = deriveBaselineTestPlan({ baselineDir });
  }

  let status;
  if (blocked) status = 'blocked';
  else if (test && !test.passed) status = 'test-failed';
  else if (executableConfigFiles.length > 0 || dependencyChanges.requiresHostRebuild || deletedFiles.length > 0) status = 'needs-owner';
  else status = 'pass';

  const result = {
    status,
    ok: status !== 'blocked' && status !== 'test-failed',
    releaseAllowed: status === 'pass' || status === 'needs-owner',
    requiresOwnerApproval: status === 'needs-owner',
    reasons,
    diff: {
      files: diff.files,
      added: diff.added,
      modified: diff.modified,
      deleted: diff.deleted,
      unchangedCount: diff.unchangedCount,
      skippedDirs: diff.skippedDirs,
      scanIntegrity: diff.scanIntegrity,
    },
    executableConfigFiles,
    deletedFiles,
    movedFiles,
    sensitiveOperations,
    baselineTreeHash,
    candidateTreeHash,
    dependencyChanges,
    credentialFindings,
    protectedFindings,
    symlinks: diff.symlinks || [],
    hardlinks: diff.hardlinks || [],
    installAllowed: false,
    dependencyPolicy: DEPENDENCY_POLICY,
    test,
    testPlan: testPlan && testPlan.ok ? { raw: testPlan.raw, executable: testPlan.executable, argv: testPlan.argv, source: testPlan.source, baselineScript: testPlan.baselineScript } : testPlan,
  };
  result.confirmationCard = buildConfirmationCard(result);
  return result;
}

module.exports = {
  RESIDUAL_RISK_TEXT,
  DEPENDENCY_POLICY,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_SCAN_BYTES,
  DEFAULT_IGNORE_DIRS,
  CREDENTIAL_SIGNATURES,
  normalizeComparablePath,
  matchProtectedPath,
  classifyExecutableConfigPath,
  walkTree,
  diffTrees,
  compareFileEntries,
  detectSensitiveDiffOperations,
  computeCandidateTreeHash,
  computeCandidateTreeHashFromEntries,
  collectHostSecrets,
  findCredentialLeaks,
  redactText,
  compareDependencies,
  deriveBaselineTestPlan,
  buildSandboxEnv,
  runGateTests,
  evaluateCandidate,
  buildConfirmationCard,
};
