'use strict';

// R11-C2：文件归属、租约与代理。
//
// 两层写入防线（docs/round11-role-split-arch.md 第 3 节）：
//   ① 事后拦截（覆盖**所有**写手）：候选冻结后从只读阶段基线完整复算实际差异，
//      逐个核对添加、修改、模式变化、删除和移动两端；空归属表不回落为全根；
//      扫描不完整或任一实际变更越界 → mergeable=false，真实目录零发布。
//   ② 写前代理（只覆盖走我方文件工具 workers/file-server.js 的写手）：
//      写前核对活跃租约、尝试代次、阶段、精确路径、操作与基线哈希。
//
// 依赖图只消费 C1 的 project/role-dependencies.js（本模块不解析依赖）；
// 完整扫描、差异与移动识别复用 R9 的 project/candidate-gate.js，不另写一套。
// 本模块纯 Node：不读 .env、不跑 git、不调用模型、不写真实项目目录。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { classifySensitiveName, isHostMetadataPath } = require('./files');

const SCOPE_OPERATIONS = new Set(['add', 'modify', 'delete', 'move', 'chmod']);
const SCOPE_ROLES = new Set(['implementation', 'tester']);
const MAX_SCOPE_ENTRIES = 5000;
const LEDGER_VERSION = 1;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;
const HASH_RE = /^[0-9a-f]{64}$/;
const GLOB_RE = /[*?[\]{}]/;
const NODE_PREFIX = 'node:';

// candidate-gate 顶层会拉起测试运行器与沙盒 profile 生成器；file-server 也要引本模块，
// 因此只在真正做全树复算时惰性加载。
let gateCache = null;
function gate() {
  if (!gateCache) gateCache = require('./candidate-gate');
  return gateCache;
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// ---------------------------------------------------------------- 路径归一化

/**
 * 精确、项目相对、不可歧义的写路径。拒绝绝对路径、`..`、反斜杠、目录、glob、
 * 受保护路径与宿主元数据。`key` 是宿主唯一键（NFC + 按目标文件系统折叠大小写）。
 */
function normalizeScopePath(raw, { caseInsensitive = false, unicodeNormalization = 'NFC' } = {}) {
  const fail = (error, detail) => ({ ok: false, error, detail });
  if (typeof raw !== 'string') return fail('INVALID_PATH', '路径必须是字符串。');
  if (raw.includes('\0')) return fail('INVALID_PATH', '路径包含空字符。');
  if (!raw) return fail('EMPTY_PATH', '路径不能为空。');
  if (raw.trim() !== raw) return fail('INVALID_PATH', '路径首尾不允许空白。');
  if (raw.includes('\\')) return fail('INVALID_PATH', '路径不允许反斜杠，请用 / 分隔。');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return fail('ABSOLUTE_PATH', `禁止绝对路径：${raw}`);
  }
  if (GLOB_RE.test(raw)) return fail('GLOB_NOT_WRITABLE', `glob 或目录模式不能作为写授权：${raw}`);
  if (raw.endsWith('/')) return fail('DIRECTORY_NOT_WRITABLE', `目录不能作为写授权：${raw}`);

  const segments = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') return fail('TRAVERSAL', `路径不允许 .. 上跳：${raw}`);
    segments.push(segment);
  }
  if (segments.length === 0) return fail('EMPTY_PATH', `路径归一化后为空：${raw}`);

  const joined = segments.join('/');
  const normalized = unicodeNormalization ? joined.normalize(unicodeNormalization) : joined;
  const key = caseInsensitive ? normalized.toLowerCase() : normalized;
  const blocked = protectedPathReason(normalized);
  return { ok: true, path: normalized, key, segments, protected: blocked };
}

function protectedPathReason(rel, extraProtectedPaths = []) {
  if (isHostMetadataPath(rel)) return { rule: 'HostMetadata', segment: '.my-agent' };
  for (const segment of rel.split('/')) {
    const category = classifySensitiveName(segment);
    if (category) return { rule: 'SensitiveName', category, segment };
  }
  const hit = gate().matchProtectedPath(rel, { protectedPaths: extraProtectedPaths });
  if (hit.hit) return { rule: hit.rule, segment: hit.segment };
  if (rel.toLowerCase() === 'project.md') return { rule: 'ProjectMd', segment: 'PROJECT.md' };
  return null;
}

function isProtectedScopePath(rel, extraProtectedPaths = []) {
  const reason = protectedPathReason(rel, extraProtectedPaths);
  return reason ? { hit: true, ...reason } : { hit: false };
}

/**
 * 目标文件系统是否折叠大小写（macOS/APFS 默认如此）。归属表必须按真实文件系统
 * 折叠，否则 `A.js` 与 `a.js` 会被当成两个路径，落到同一个 inode 上。
 */
function detectCaseInsensitiveFs(root) {
  if (typeof root !== 'string' || !root) return false;
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return false;
  }
  const probe = names.find((name) => /[A-Za-z]/.test(name));
  if (!probe) return false;
  const flipped = probe === probe.toUpperCase() ? probe.toLowerCase() : probe.toUpperCase();
  if (flipped === probe) return false;
  try {
    return fs.existsSync(path.join(root, flipped));
  } catch {
    return false;
  }
}

/**
 * 校验磁盘上的真实拼写：大小写不一致也算非精确路径（macOS/APFS 默认大小写不敏感，
 * 只比字符串会放过把 A.js 写成 a.js 的写请求）。
 */
function verifyExactPath(realRoot, rel, { allowMissingLeaf = true } = {}) {
  const normalized = normalizeScopePath(rel);
  if (!normalized.ok) return normalized;
  let current = realRoot;
  const segments = normalized.path.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const last = index === segments.length - 1;
    let names;
    try {
      names = fs.readdirSync(current);
    } catch (error) {
      return { ok: false, error: 'PATH_NOT_READABLE', detail: `目录不可读：${current}（${error.code || error.message}）` };
    }
    if (names.includes(segment)) {
      current = path.join(current, segment);
      continue;
    }
    const folded = names.filter((name) => name.toLowerCase() === segment.toLowerCase());
    if (folded.length > 0) {
      return {
        ok: false,
        error: 'PATH_CASE_MISMATCH',
        detail: `磁盘上的实际名称是 ${folded[0]}，与申请路径 ${segment} 大小写不一致。`,
        actual: folded[0],
      };
    }
    if (last && allowMissingLeaf) return { ok: true, path: normalized.path, exists: false };
    return { ok: false, error: 'PATH_NOT_FOUND', detail: `路径不存在：${segments.slice(0, index + 1).join('/')}` };
  }
  return { ok: true, path: normalized.path, exists: true };
}

// ---------------------------------------------------------------- 文件归属表

function prefixKey(raw, profile) {
  const value = String(raw == null ? '' : raw).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!value) return null;
  const normalized = normalizeScopePath(value, profile);
  return normalized.ok ? normalized.key : null;
}

function withinAnyKey(key, prefixes) {
  for (const prefix of prefixes) {
    if (key === prefix || key.startsWith(prefix + '/')) return true;
  }
  return false;
}

function readField(entry, name) {
  const value = entry && entry[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * 归属表：`{ moduleId, taskId, stage, path, operation, baselineHash|expectAbsent,
 * toPath, mode, acceptanceId, prerequisites, role }`。
 *
 * 同一阶段同一路径只能有一个主人；跨阶段同一路径必须给出显式阶段顺序，形成交接记录。
 * 空表直接拒绝——目录、glob、前缀都不能成为写授权。
 */
function buildScopeTable(options = {}) {
  const {
    entries,
    caseInsensitive,
    unicodeNormalization = 'NFC',
    protectedPaths = [],
    testPaths = [],
    testPathGrants = [],
    realRoot = null,
    stageOrder = null,
  } = options;
  // 未显式指定时按目标文件系统探测：APFS 默认折叠大小写，只比字符串会放过
  // 把 A.js 写成 a.js 的写请求。
  const foldCase = typeof caseInsensitive === 'boolean' ? caseInsensitive : detectCaseInsensitiveFs(realRoot);
  const profile = { caseInsensitive: foldCase, unicodeNormalization };
  const fail = (error, detail, extra = {}) => ({ ok: false, error, detail, ...extra });

  if (!Array.isArray(entries)) return fail('INVALID_TABLE', '文件归属表必须是数组。');
  if (entries.length === 0) return fail('EMPTY_SCOPE', '文件归属表为空：空表不授予任何写权限，也不回落为项目全根。');
  if (entries.length > MAX_SCOPE_ENTRIES) {
    return fail('TABLE_TOO_LARGE', `文件归属条目过多（${entries.length} > ${MAX_SCOPE_ENTRIES}）。`);
  }
  if (stageOrder !== null && !Array.isArray(stageOrder)) return fail('INVALID_TABLE', 'stageOrder 必须是阶段名数组。');

  const testKeys = testPaths.map((item) => prefixKey(item, profile)).filter(Boolean);
  const grantKeys = testPathGrants.map((item) => prefixKey(item, profile)).filter(Boolean);
  const byKey = new Map();
  const byStage = new Map();
  const byTask = new Map();
  const crossStage = new Map();
  const normalizedEntries = [];
  const explicitOrder = Array.isArray(stageOrder) ? stageOrder.slice() : null;

  const stageIndex = (stage) => {
    if (explicitOrder) {
      const index = explicitOrder.indexOf(stage);
      return index === -1 ? null : index;
    }
    return null;
  };

  for (const raw of entries) {
    const moduleId = readField(raw, 'moduleId');
    const taskId = readField(raw, 'taskId');
    const stage = readField(raw, 'stage');
    const acceptanceId = readField(raw, 'acceptanceId');
    if (!moduleId || !taskId || !stage || !acceptanceId) {
      return fail('MISSING_FIELD', '归属条目必须写明 moduleId、taskId、stage 与 acceptanceId。', { entry: clone(raw) });
    }
    const operation = readField(raw, 'operation') || 'modify';
    if (!SCOPE_OPERATIONS.has(operation)) return fail('INVALID_OPERATION', `未知写操作：${operation}`, { entry: clone(raw) });
    const role = readField(raw, 'role') || 'implementation';
    if (!SCOPE_ROLES.has(role)) return fail('INVALID_ROLE', `未知写入角色：${role}`, { entry: clone(raw) });

    const normalized = normalizeScopePath(raw.path, profile);
    if (!normalized.ok) return fail(normalized.error, normalized.detail, { entry: clone(raw) });

    const blocked = isProtectedScopePath(normalized.path, protectedPaths);
    if (blocked.hit) {
      return fail('PROTECTED_PATH', `受保护路径不能纳入写授权：${normalized.path}（${blocked.rule}）`, {
        path: normalized.path,
        rule: blocked.rule,
      });
    }

    const inTestScope = withinAnyKey(normalized.key, testKeys);
    if (inTestScope && role !== 'tester') {
      return fail('PROTECTED_TEST_PATH', `测试保护路径只能由测试员改：${normalized.path}`, { path: normalized.path });
    }
    if (inTestScope && role === 'tester' && grantKeys.length > 0 && !withinAnyKey(normalized.key, grantKeys)) {
      return fail('TEST_PATH_NOT_GRANTED', `测试路径未在该测试员的获批清单内：${normalized.path}`, { path: normalized.path });
    }

    let toPath = null;
    let toKey = null;
    if (operation === 'move') {
      if (typeof raw.toPath !== 'string' || !raw.toPath) {
        return fail('MISSING_FIELD', `移动条目必须写明 toPath：${normalized.path}`, { path: normalized.path });
      }
      const target = normalizeScopePath(raw.toPath, profile);
      if (!target.ok) return fail(target.error, target.detail, { path: raw.toPath });
      const targetBlocked = isProtectedScopePath(target.path, protectedPaths);
      if (targetBlocked.hit) {
        return fail('PROTECTED_PATH', `受保护路径不能作为移动目标：${target.path}（${targetBlocked.rule}）`, {
          path: target.path,
        });
      }
      const targetInTests = withinAnyKey(target.key, testKeys);
      if (targetInTests && role !== 'tester') {
        return fail('PROTECTED_TEST_PATH', `移动目标落在测试保护路径：${target.path}`, { path: target.path });
      }
      if (targetInTests && role === 'tester' && grantKeys.length > 0 && !withinAnyKey(target.key, grantKeys)) {
        return fail('TEST_PATH_NOT_GRANTED', `移动目标未在该测试员获批清单内：${target.path}`, { path: target.path });
      }
      toPath = target.path;
      toKey = target.key;
    }

    let baselineHash = raw.baselineHash == null ? null : String(raw.baselineHash);
    if (baselineHash !== null && !HASH_RE.test(baselineHash)) {
      return fail('INVALID_BASELINE', `baselineHash 必须是 64 位小写十六进制：${normalized.path}`, { path: normalized.path });
    }
    let expectAbsent = Boolean(raw.expectAbsent);
    if (operation === 'add') {
      if (baselineHash !== null) return fail('INVALID_BASELINE', `add 条目不应给出 baselineHash：${normalized.path}`, { path: normalized.path });
      expectAbsent = true;
    } else if (!baselineHash) {
      return fail('MISSING_BASELINE', `${operation} 条目必须给出基线哈希：${normalized.path}`, { path: normalized.path });
    }
    if (operation === 'move' && raw.expectAbsent === false) {
      return fail('INVALID_BASELINE', `移动目标默认必须不存在：${toPath}`, { path: toPath });
    }
    if (operation === 'move') expectAbsent = true;

    let mode = null;
    if (raw.mode !== undefined && raw.mode !== null) {
      if (!Number.isInteger(raw.mode) || raw.mode < 0 || raw.mode > 0o777) {
        return fail('INVALID_MODE', `mode 必须是 0..0o777 的整数：${normalized.path}`, { path: normalized.path });
      }
      mode = raw.mode;
    }

    if (realRoot) {
      const existing = fs.existsSync(path.join(realRoot, normalized.path))
        ? fs.lstatSync(path.join(realRoot, normalized.path))
        : null;
      if (existing && existing.isSymbolicLink()) {
        return fail('SYMLINK_NOT_WRITABLE', `符号链接不能作为写目标：${normalized.path}`, { path: normalized.path });
      }
      if (existing && existing.isDirectory()) {
        return fail('DIRECTORY_NOT_WRITABLE', `目录不能作为写目标：${normalized.path}`, { path: normalized.path });
      }
      if (operation === 'add' && existing) {
        return fail('PATH_EXISTS', `add 目标已存在：${normalized.path}`, { path: normalized.path });
      }
      if (operation !== 'add' && !existing) {
        return fail('PATH_MISSING', `${operation} 目标不存在：${normalized.path}`, { path: normalized.path });
      }
      const exact = verifyExactPath(realRoot, normalized.path, { allowMissingLeaf: operation === 'add' });
      if (!exact.ok) return fail(exact.error, exact.detail, { path: normalized.path });
    }

    const stagePosition = stageIndex(stage);
    const entry = {
      entryId: `${stage}::${taskId}::${normalized.path}`,
      moduleId,
      taskId,
      stage,
      stageIndex: stagePosition,
      role,
      operation,
      path: normalized.path,
      key: normalized.key,
      toPath,
      toKey,
      baselineHash,
      mode,
      expectAbsent,
      acceptanceId,
      prerequisites: Array.isArray(raw.prerequisites) ? raw.prerequisites.map(String) : [],
    };

    const stageMap = byStage.get(stage) || new Map();
    byStage.set(stage, stageMap);
    const incumbent = stageMap.get(entry.key);
    if (incumbent) {
      if (incumbent.path !== entry.path) {
        return fail('PATH_CASE_COLLISION', `同一路径在大小写/归一化后重复：${incumbent.path} vs ${entry.path}`, {
          path: entry.path,
        });
      }
      if (incumbent.taskId === entry.taskId) return fail('DUPLICATE_PATH', `同一任务重复登记路径：${entry.path}`, { path: entry.path });
      return fail('STAGE_OWNERSHIP_CONFLICT', `同阶段路径归属冲突（${incumbent.taskId} 与 ${entry.taskId}）：${entry.path}`, {
        path: entry.path,
      });
    }
    stageMap.set(entry.key, entry);

    if (entry.toKey) {
      const targetIncumbent = stageMap.get(entry.toKey);
      if (targetIncumbent) {
        return fail('STAGE_OWNERSHIP_CONFLICT', `移动目标与本阶段已有归属冲突：${entry.toPath}`, { path: entry.toPath });
      }
    }

    const taskKey = `${stage}\u0000${taskId}`;
    const taskList = byTask.get(taskKey) || [];
    taskList.push(entry);
    byTask.set(taskKey, taskList);
    byKey.set(entry.key, entry);
    if (entry.toKey) byKey.set(entry.toKey, entry);
    normalizedEntries.push(entry);
    const slots = crossStage.get(entry.key) || [];
    slots.push(entry);
    crossStage.set(entry.key, slots);
  }

  // 跨阶段交接：同一路径可以在两个阶段分别归属，但必须有显式阶段顺序，否则停在草稿。
  const handoffs = [];
  for (const [key, slots] of crossStage) {
    if (slots.length < 2) continue;
    const stages = [...new Set(slots.map((entry) => entry.stage))];
    if (stages.length < 2) continue;
    if (!explicitOrder) {
      return fail('STAGE_ORDER_UNKNOWN', `路径 ${slots[0].path} 跨阶段 ${stages.join(' → ')} 归属，但未给出显式阶段顺序。`, {
        path: slots[0].path,
      });
    }
    const ordered = slots
      .map((entry) => ({ entry, index: entry.stageIndex }))
      .sort((left, right) => (left.index ?? -1) - (right.index ?? -1));
    for (const slot of ordered) {
      if (slot.index === null) {
        return fail('STAGE_ORDER_UNKNOWN', `阶段 ${slot.entry.stage} 不在显式阶段顺序内（路径 ${slot.entry.path}）。`, {
          path: slot.entry.path,
        });
      }
    }
    handoffs.push({
      key,
      path: ordered[0].entry.path,
      from: ordered[0].entry.stage,
      to: ordered[ordered.length - 1].entry.stage,
      stages: ordered.map((slot) => slot.entry.stage),
      tasks: ordered.map((slot) => slot.entry.taskId),
    });
  }

  return {
    ok: true,
    profile,
    caseInsensitive: foldCase,
    unicodeNormalization,
    entries: normalizedEntries,
    byKey,
    byStage,
    byTask,
    handoffs,
    stageOrder: explicitOrder,
    testProtected: testKeys,
    testPathGrants: grantKeys,
    protectedPaths: protectedPaths.slice(),
  };
}

function scopeEntriesForStage(table, stage) {
  if (!table || table.ok !== true || !(table.byStage instanceof Map)) {
    return { ok: false, error: 'INVALID_TABLE', detail: '文件归属表不可用。' };
  }
  const entries = table.byStage.get(stage) || new Map();
  if (entries.size === 0) {
    return { ok: false, error: 'EMPTY_SCOPE', detail: `阶段 ${stage} 没有任何文件归属，空表不授予写权限。` };
  }
  return { ok: true, entries };
}

// ---------------------------------------------------------------- 冻结后复算

function summarizeScan(tree) {
  const issues = [
    ...tree.skippedDirs.filter((entry) => entry.reason !== 'IGNORED'),
    ...tree.symlinks,
    ...tree.hardlinks,
    ...tree.tooLarge,
    ...tree.protectedHits.map((hit) => ({ path: hit.path, reason: hit.rule || 'protected' })),
  ];
  return { complete: issues.length === 0 && !tree.truncated, issues, truncated: tree.truncated };
}

function modeOf(absolute) {
  try {
    const stat = fs.lstatSync(absolute);
    return stat.isFile() ? stat.mode & 0o777 : null;
  } catch {
    return null;
  }
}

/**
 * 事后硬保证：用同一份完整扫描对**实际**差异复算。
 * 结果 mergeable=false 时调用方必须作废该候选并终止本轮合并（真实目录零发布）。
 */
function recomputeCandidateScope(options = {}) {
  const {
    baselineDir,
    candidateDir,
    table,
    stage = null,
    protectedPaths = [],
    ignoreDirs = null,
    maxFiles = undefined,
    maxFileBytes = undefined,
    scanModes = true,
  } = options;
  const violations = [];
  const push = (violation) => violations.push(violation);
  const emptyActual = { added: [], modified: [], deleted: [], moved: [], modeChanged: [], unchangedCount: 0 };
  const finish = (payload) => {
    const unique = [...new Map(violations.map((violation) => [JSON.stringify(violation), violation])).values()];
    return { violations: unique, ...payload };
  };

  if (typeof baselineDir !== 'string' || typeof candidateDir !== 'string') {
    throw new TypeError('recomputeCandidateScope 需要 baselineDir 与 candidateDir 字符串。');
  }
  if (!table || table.ok !== true || !(table.byKey instanceof Map)) {
    return finish({
      ok: false,
      mergeable: false,
      error: 'INVALID_TABLE',
      detail: '文件归属表未通过校验，候选不可合并。',
      stage,
      actual: emptyActual,
      declaredWithoutChange: [],
      scan: { baselineComplete: false, candidateComplete: false, issues: [] },
      treeHash: null,
    });
  }
  const profile = table.profile || {};
  const declaredEntries = stage ? table.byStage.get(stage) || new Map() : table.byKey;
  if (declaredEntries.size === 0) {
    push({ type: 'EMPTY_SCOPE', stage, detail: '空归属表不回落为项目全根。' });
    return finish({
      ok: false,
      mergeable: false,
      error: 'EMPTY_SCOPE',
      detail: stage ? `阶段 ${stage} 没有任何文件归属。` : '文件归属表为空。',
      stage,
      actual: emptyActual,
      declaredWithoutChange: [],
      scan: { baselineComplete: false, candidateComplete: false, issues: [] },
      treeHash: null,
    });
  }

  const gateModule = gate();
  const walkOptions = { protectedPaths, ignoreDirs, maxFiles, maxFileBytes };
  const baseline = gateModule.walkTree(baselineDir, walkOptions);
  const candidate = gateModule.walkTree(candidateDir, { ...walkOptions, checkHostMeta: true });
  const diff = gateModule.compareFileEntries(baseline.files, candidate.files);
  const sensitive = gateModule.detectSensitiveDiffOperations(diff);
  const treeHash = gateModule.computeCandidateTreeHash(candidate);
  const baselineScan = summarizeScan(baseline);
  const candidateScan = summarizeScan(candidate);

  for (const issue of baselineScan.issues) {
    push({ type: 'SCAN_INCOMPLETE', side: 'baseline', path: issue.path || null, detail: String(issue.reason || '') });
  }
  for (const issue of candidateScan.issues) {
    push({ type: 'SCAN_INCOMPLETE', side: 'candidate', path: issue.path || null, detail: String(issue.reason || '') });
  }

  const actual = { added: [], modified: [], deleted: [], moved: [], modeChanged: [], unchangedCount: diff.unchangedCount };
  const touched = new Set();
  const keyOfActual = (rel) => {
    const normalized = normalizeScopePath(rel, profile);
    return normalized.ok ? normalized.key : null;
  };
  const testProtected = Array.isArray(table.testProtected) ? table.testProtected : [];
  const changed = diff.files.filter((file) => file.status !== 'unchanged');

  for (const file of changed) {
    if (file.status === 'added') actual.added.push(file.path);
    else if (file.status === 'deleted') actual.deleted.push(file.path);
    else actual.modified.push(file.path);

    const key = keyOfActual(file.path);
    const entry = key ? declaredEntries.get(key) : null;
    if (withinAnyKey(key || '', testProtected)) {
      if (!entry) {
        push({ type: 'PROTECTED_TEST_PATH', path: file.path, detail: '测试保护路径被改动，且未在任何归属条目内。' });
      } else if (entry.role !== 'tester') {
        push({ type: 'PROTECTED_TEST_PATH', path: file.path, entryId: entry.entryId, detail: '实现写手不得改测试保护路径。' });
      }
    }
    if (!entry) {
      push({ type: 'OUT_OF_SCOPE_PATH', path: file.path, status: file.status, detail: '实际差异路径未在文件归属表中列出。' });
      continue;
    }
    touched.add(entry.entryId);

    const isMoveSource = entry.operation === 'move' && entry.key === key;
    const isMoveTarget = entry.operation === 'move' && entry.toKey === key;
    if (file.status === 'deleted') {
      if (!(entry.operation === 'delete' || isMoveSource)) {
        push({ type: 'OPERATION_MISMATCH', path: file.path, operation: entry.operation, status: 'deleted', entryId: entry.entryId });
      }
      if (entry.baselineHash && file.baselineHash && entry.baselineHash !== file.baselineHash) {
        push({ type: 'BASELINE_HASH_MISMATCH', path: file.path, expected: entry.baselineHash, actual: file.baselineHash, entryId: entry.entryId });
      }
    } else if (file.status === 'added') {
      if (!(entry.operation === 'add' || isMoveTarget)) {
        push({ type: 'OPERATION_MISMATCH', path: file.path, operation: entry.operation, status: 'added', entryId: entry.entryId });
      }
    } else {
      if (!(entry.operation === 'modify' || entry.operation === 'chmod')) {
        push({ type: 'OPERATION_MISMATCH', path: file.path, operation: entry.operation, status: 'modified', entryId: entry.entryId });
      }
      if (entry.baselineHash && file.baselineHash && entry.baselineHash !== file.baselineHash) {
        push({ type: 'BASELINE_HASH_MISMATCH', path: file.path, expected: entry.baselineHash, actual: file.baselineHash, entryId: entry.entryId });
      }
      const before = modeOf(path.join(baselineDir, file.path));
      const after = modeOf(path.join(candidateDir, file.path));
      if (before !== null && after !== null && before !== after) {
        actual.modeChanged.push({ path: file.path, from: before, to: after });
        if (entry.mode == null) {
          push({ type: 'MODE_CHANGE_OUT_OF_SCOPE', path: file.path, from: before, to: after, entryId: entry.entryId, detail: '归属表未声明该文件的模式变化。' });
        } else if (entry.mode !== after) {
          push({ type: 'MODE_MISMATCH', path: file.path, expected: entry.mode, actual: after, entryId: entry.entryId });
        }
      }
    }
  }

  // 内容没变、只改了模式的文件不会出现在内容 diff 里，必须单独扫一遍，否则 chmod 可绕过归属。
  if (scanModes) {
    for (const [rel, meta] of candidate.files) {
      const base = baseline.files.get(rel);
      if (!base || meta.hash === null || base.hash !== meta.hash) continue;
      const before = modeOf(path.join(baselineDir, rel));
      const after = modeOf(path.join(candidateDir, rel));
      if (before === null || after === null || before === after) continue;
      actual.modeChanged.push({ path: rel, from: before, to: after });
      const key = keyOfActual(rel);
      const entry = key ? declaredEntries.get(key) : null;
      if (!entry) {
        push({ type: 'MODE_CHANGE_OUT_OF_SCOPE', path: rel, from: before, to: after, detail: '纯模式变化未在归属表中登记。' });
        continue;
      }
      touched.add(entry.entryId);
      if (entry.mode == null) {
        push({ type: 'MODE_CHANGE_OUT_OF_SCOPE', path: rel, from: before, to: after, entryId: entry.entryId, detail: '归属表未声明该文件的模式变化。' });
      } else if (entry.mode !== after) {
        push({ type: 'MODE_MISMATCH', path: rel, expected: entry.mode, actual: after, entryId: entry.entryId });
      }
    }
  }

  // 移动必须两端都在归属表里，并登记成一条 move；只登记目标等于偷偷搬走来源。
  for (const move of sensitive.movedFiles) {
    actual.moved.push({ from: move.from, to: move.to });
    const fromKey = keyOfActual(move.from);
    const toKey = keyOfActual(move.to);
    const sourceEntry = fromKey ? declaredEntries.get(fromKey) : null;
    const targetEntry = toKey ? declaredEntries.get(toKey) : null;
    if (!sourceEntry) {
      push({ type: 'MOVE_SOURCE_OUT_OF_SCOPE', path: move.from, toPath: move.to, detail: '移动来源未在归属表中列出。' });
    } else if (sourceEntry.operation !== 'move' || sourceEntry.toKey !== toKey) {
      push({ type: 'UNDECLARED_MOVE', path: move.from, toPath: move.to, entryId: sourceEntry.entryId, detail: '实际发生了移动，但归属表没有登记成移动（来源与目标两端）。' });
    }
    if (!targetEntry) {
      push({ type: 'MOVE_TARGET_OUT_OF_SCOPE', path: move.to, fromPath: move.from, detail: '移动目标未在归属表中列出。' });
    } else if (targetEntry.operation !== 'move' || targetEntry.key !== fromKey) {
      push({ type: 'UNDECLARED_MOVE', path: move.to, fromPath: move.from, entryId: targetEntry.entryId, detail: '实际发生了移动，但目标条目没有绑定来源。' });
    }
    if (sourceEntry?.baselineHash && move.beforeHash && sourceEntry.baselineHash !== move.beforeHash) {
      push({ type: 'BASELINE_HASH_MISMATCH', path: move.from, expected: sourceEntry.baselineHash, actual: move.beforeHash, entryId: sourceEntry.entryId });
    }
  }

  const declaredWithoutChange = [...new Set(table.entries
    .filter((entry) => (!stage || entry.stage === stage) && !touched.has(entry.entryId))
    .map((entry) => entry.entryId))];

  const ok = baselineScan.complete && candidateScan.complete && violations.length === 0;
  return finish({
    ok,
    mergeable: ok,
    error: ok ? null : baselineScan.complete && candidateScan.complete ? 'SCOPE_VIOLATION' : 'SCAN_INCOMPLETE',
    stage,
    actual,
    declaredWithoutChange,
    scan: { baselineComplete: baselineScan.complete, candidateComplete: candidateScan.complete, issues: [...baselineScan.issues, ...candidateScan.issues] },
    treeHash,
  });
}

// ---------------------------------------------------------------- 租约与消费

const blankState = () => ({
  version: LEDGER_VERSION,
  epoch: 0,
  runs: {},
  leases: {},
  stages: {},
  consumptions: {},
  pending: {},
});

const runStageKey = (runId, stage) => `${runId}\u0000${stage}`;

function normalizeState(parsed) {
  const state = blankState();
  state.epoch = Number.isInteger(parsed.epoch) ? parsed.epoch : 0;
  for (const field of ['runs', 'leases', 'stages', 'consumptions', 'pending']) {
    if (parsed[field] && typeof parsed[field] === 'object' && !Array.isArray(parsed[field])) state[field] = parsed[field];
  }
  return state;
}

/**
 * 宿主持久租约表。所有变更按调用顺序串行提交（宿主在项目运行锁内调用），
 * 每次提交整体原子落盘；进程中断后只从已提交记录恢复。
 */
function createLeaseLedger({ storePath = null, now = () => Date.now() } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  let state = null;
  let corrupt = false;

  if (storePath) {
    try {
      const raw = fs.readFileSync(storePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== LEDGER_VERSION) corrupt = true;
      else state = normalizeState(parsed);
    } catch (error) {
      if (error && error.code === 'ENOENT') state = blankState();
      else corrupt = true;
    }
  } else {
    state = blankState();
  }

  function persist() {
    if (corrupt || !state) return { ok: false, error: 'LEDGER_CORRUPT', detail: '租约表已损坏，拒绝写入。' };
    if (!storePath) return { ok: true };
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
      const temporary = `${storePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(temporary, storePath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: 'LEDGER_WRITE_FAILED', detail: error && error.message ? error.message : String(error) };
    }
  }

  // 新一代宿主进程接管：epoch 递增，上一代留下的活跃租约在 recover 中显式作废。
  if (!corrupt) {
    state.epoch += 1;
    persist();
  }

  function commit(mutator) {
    if (corrupt) return { ok: false, error: 'LEDGER_CORRUPT', detail: '租约表已损坏，拒绝任何变更。' };
    const result = mutator(state);
    if (!result.ok) return result;
    const wrote = persist();
    if (!wrote.ok) return wrote;
    return result;
  }

  function grantInto(current, params) {
    const {
      runId, stage, taskId, paths, ttlMs = DEFAULT_LEASE_TTL_MS, bindingId = null, note = null,
    } = params;
    const run = current.runs[runId];
    if (!run) return { ok: false, error: 'UNKNOWN_RUN', detail: `未登记的运行：${runId}` };
    const stageSlot = current.stages[runStageKey(runId, stage)];
    if (stageSlot && stageSlot.state === 'frozen') {
      return { ok: false, error: 'STAGE_FROZEN', detail: `阶段 ${stage} 已冻结，不能再发新租约。` };
    }
    if (!Array.isArray(paths) || paths.length === 0) {
      return { ok: false, error: 'EMPTY_SCOPE', detail: '租约路径表为空：空表不授予写权限。' };
    }
    const profile = run.profile || {};
    const compiled = [];
    const seen = new Set();
    for (const item of paths) {
      const raw = typeof item === 'string' ? { path: item, operation: 'add' } : item || {};
      const normalized = normalizeScopePath(raw.path, profile);
      if (!normalized.ok) return { ok: false, error: normalized.error, detail: normalized.detail };
      if (seen.has(normalized.key)) return { ok: false, error: 'DUPLICATE_PATH', detail: `租约路径重复：${normalized.path}` };
      seen.add(normalized.key);
      const blocked = isProtectedScopePath(normalized.path, run.protectedPaths || []);
      if (blocked.hit) return { ok: false, error: 'PROTECTED_PATH', detail: `受保护路径不能发租约：${normalized.path}` };
      const operation = raw.operation || 'add';
      if (!SCOPE_OPERATIONS.has(operation)) return { ok: false, error: 'INVALID_OPERATION', detail: `未知写操作：${operation}` };
      let toPath = null;
      let toKey = null;
      if (operation === 'move') {
        const target = normalizeScopePath(raw.toPath, profile);
        if (!target.ok) return { ok: false, error: target.error, detail: target.detail };
        if (seen.has(target.key)) return { ok: false, error: 'DUPLICATE_PATH', detail: `租约路径重复：${target.path}` };
        seen.add(target.key);
        toPath = target.path;
        toKey = target.key;
      }
      compiled.push({
        path: normalized.path,
        key: normalized.key,
        operation,
        toPath,
        toKey,
        baselineHash: raw.baselineHash ? String(raw.baselineHash) : null,
      });
    }

    let generation = 1;
    for (const lease of Object.values(current.leases)) {
      if (lease.runId !== runId || lease.stage !== stage || lease.taskId !== taskId) continue;
      generation = Math.max(generation, lease.generation + 1);
      if (lease.state === 'active') {
        lease.state = 'closed';
        lease.reason = 'superseded';
        lease.closedAt = clock();
      }
    }

    const leaseId = 'lease-' + crypto.randomBytes(8).toString('hex');
    const issuedAt = clock();
    const lease = {
      leaseId,
      runId,
      bindingId: bindingId || run.bindingId,
      stage,
      taskId,
      attempt: generation,
      generation,
      epoch: current.epoch,
      pid: process.pid,
      profile,
      paths: compiled,
      state: 'active',
      frozenHash: null,
      issuedAt,
      expiresAt: issuedAt + Math.max(0, Number(ttlMs) || 0),
      closedAt: null,
      reason: note,
    };
    current.leases[leaseId] = lease;
    if (!current.stages[runStageKey(runId, stage)]) {
      current.stages[runStageKey(runId, stage)] = { state: 'open', frozenHash: null, treeHash: null, updatedAt: issuedAt };
    }
    return { ok: true, lease: clone(lease) };
  }

  return {
    storePath,

    openRun({ runId, bindingId, caseInsensitive = false, unicodeNormalization = 'NFC', protectedPaths = [] } = {}) {
      if (typeof runId !== 'string' || !runId) return { ok: false, error: 'INVALID_RUN', detail: 'runId 必须是非空字符串。' };
      return commit((current) => {
        const existing = current.runs[runId];
        if (existing) {
          if (existing.bindingId !== bindingId) {
            return { ok: false, error: 'RUN_BINDING_MISMATCH', detail: `运行 ${runId} 已绑定到另一个目录。` };
          }
          return { ok: true, run: clone(existing) };
        }
        current.runs[runId] = {
          runId,
          bindingId,
          profile: { caseInsensitive: Boolean(caseInsensitive), unicodeNormalization },
          protectedPaths: protectedPaths.slice(),
          createdAt: clock(),
        };
        return { ok: true, run: clone(current.runs[runId]) };
      });
    },

    grant(params = {}) {
      return commit((current) => grantInto(current, params));
    },

    close({ leaseId, generation, frozenHash = null } = {}) {
      return commit((current) => {
        const lease = current.leases[leaseId];
        if (!lease) return { ok: false, error: 'UNKNOWN_LEASE', detail: `未知租约：${leaseId}` };
        if (lease.generation !== generation) {
          return { ok: false, error: 'STALE_GENERATION', detail: `旧代次：磁盘上为第 ${lease.generation} 代，请求第 ${generation} 代。` };
        }
        if (lease.state !== 'active') return { ok: false, error: 'LEASE_CLOSED', detail: `租约已 ${lease.state}。` };
        lease.state = 'closed';
        lease.frozenHash = frozenHash;
        lease.closedAt = clock();
        lease.reason = 'closed';
        return { ok: true, lease: clone(lease) };
      });
    },

    revoke({ leaseId, reason = 'revoked', generation = null } = {}) {
      return commit((current) => {
        const lease = current.leases[leaseId];
        if (!lease) return { ok: false, error: 'UNKNOWN_LEASE', detail: `未知租约：${leaseId}` };
        if (generation !== null && lease.generation !== generation) {
          return { ok: false, error: 'STALE_GENERATION', detail: '旧代次不能操作当前租约。' };
        }
        if (lease.state === 'revoked') return { ok: true, lease: clone(lease), alreadyRevoked: true };
        lease.state = 'revoked';
        lease.reason = reason;
        lease.closedAt = clock();
        return { ok: true, lease: clone(lease) };
      });
    },

    handoff({ runId, fromStage, toStage, frozenHash, treeHash = null, leases = [] } = {}) {
      if (!HASH_RE.test(String(frozenHash || ''))) {
        return { ok: false, error: 'INVALID_FROZEN_HASH', detail: '冻结散列必须是 64 位小写十六进制。' };
      }
      return commit((current) => {
        if (!current.runs[runId]) return { ok: false, error: 'UNKNOWN_RUN', detail: `未登记的运行：${runId}` };
        if (fromStage === toStage) return { ok: false, error: 'INVALID_STAGE', detail: '交接的前后阶段不能相同。' };
        const previous = current.stages[runStageKey(runId, fromStage)];
        if (previous && previous.state === 'frozen') {
          // 冻结不可重做：换散列重冻会静默改写该阶段的基线。
          if (previous.frozenHash !== frozenHash) {
            return { ok: false, error: 'FROZEN_HASH_MISMATCH', detail: `阶段 ${fromStage} 已按另一个冻结散列冻结，拒绝重冻。` };
          }
          return { ok: false, error: 'STAGE_ALREADY_FROZEN', detail: `阶段 ${fromStage} 已冻结，不能重复交接。` };
        }
        const closed = [];
        for (const lease of Object.values(current.leases)) {
          if (lease.runId !== runId || lease.stage !== fromStage || lease.state !== 'active') continue;
          if (lease.frozenHash && lease.frozenHash !== frozenHash) {
            return { ok: false, error: 'FROZEN_HASH_MISMATCH', detail: `租约 ${lease.leaseId} 绑定的冻结散列与交接散列不一致。` };
          }
          lease.state = 'closed';
          lease.reason = 'stage-handoff';
          lease.closedAt = clock();
          closed.push(lease.leaseId);
        }
        current.stages[runStageKey(runId, fromStage)] = { state: 'frozen', frozenHash, treeHash, updatedAt: clock() };
        current.stages[runStageKey(runId, toStage)] = { state: 'open', frozenHash: null, treeHash: null, updatedAt: clock() };
        const granted = [];
        for (const request of leases) {
          const result = grantInto(current, { ...request, runId, stage: toStage });
          if (!result.ok) return result;
          granted.push(result.lease);
        }
        return { ok: true, closed, granted, epoch: current.epoch };
      });
    },

    consume({ leaseId, generation, frozenHash, diffHash, treeRef = null } = {}) {
      if (corrupt) return { ok: false, error: 'LEDGER_CORRUPT', detail: '租约表已损坏，拒绝消费。' };
      const lease = state.leases[leaseId];
      if (!lease) return { ok: false, error: 'UNKNOWN_LEASE', detail: `未知租约：${leaseId}` };
      if (lease.generation !== generation) {
        return { ok: false, error: 'STALE_GENERATION', detail: `旧代次消费：磁盘上为第 ${lease.generation} 代。` };
      }
      if (!HASH_RE.test(String(diffHash || ''))) return { ok: false, error: 'INVALID_DIFF_HASH', detail: '差异散列必须是 64 位小写十六进制。' };
      if (!HASH_RE.test(String(frozenHash || ''))) return { ok: false, error: 'INVALID_FROZEN_HASH', detail: '冻结散列必须是 64 位小写十六进制。' };
      const key = `${leaseId}#${generation}`;
      const existing = state.consumptions[key];
      if (existing) {
        if (existing.diffHash === diffHash) return { ok: true, duplicate: true, receipt: clone(existing) };
        return { ok: false, error: 'CONSUMPTION_CONFLICT', detail: '同一租约代次重复提交了不同差异，拒绝覆盖。' };
      }
      if (lease.state !== 'active') return { ok: false, error: 'LEASE_CLOSED', detail: `租约已 ${lease.state}。` };

      state.pending[key] = { leaseId, generation, diffHash, frozenHash, at: clock() };
      const marked = persist();
      if (!marked.ok) {
        delete state.pending[key];
        return marked;
      }
      const receipt = {
        receiptId: 'receipt-' + crypto.randomBytes(8).toString('hex'),
        leaseId,
        generation,
        frozenHash,
        diffHash,
        treeRef: treeRef && treeRef.treeRef ? String(treeRef.treeRef) : null,
        treeHash: treeRef && treeRef.treeHash ? String(treeRef.treeHash) : null,
        consumedAt: clock(),
      };
      state.consumptions[key] = receipt;
      lease.state = 'closed';
      lease.frozenHash = frozenHash;
      lease.reason = 'consumed';
      lease.closedAt = clock();
      delete state.pending[key];
      const committed = persist();
      if (!committed.ok) return committed;
      return { ok: true, duplicate: false, receipt: clone(receipt) };
    },

    getLease(leaseId) {
      if (corrupt || !state) return null;
      const lease = state.leases[leaseId];
      return lease ? clone(lease) : null;
    },

    stageState(runId, stage) {
      if (corrupt || !state) return null;
      const slot = state.stages[runStageKey(runId, stage)];
      return slot ? clone(slot) : null;
    },

    /**
     * 崩溃续核：只信已提交记录。上一代进程留下的活跃租约显式作废；
     * 有未提交消费或有活跃租约落在已冻结阶段 → halt，停止派工并核对私有暂存。
     */
    recover({ runId = null } = {}) {
      if (corrupt) {
        return { ok: false, halt: true, error: 'LEDGER_CORRUPT', epoch: null, revoked: [], doubts: [{ type: 'ledger-corrupt' }] };
      }
      const doubts = [];
      const revoked = [];
      for (const [key, marker] of Object.entries(state.pending)) {
        doubts.push({ type: 'uncommitted-consumption', key, marker: clone(marker) });
      }
      for (const lease of Object.values(state.leases)) {
        if (runId && lease.runId !== runId) continue;
        if (lease.state !== 'active') continue;
        const slot = state.stages[runStageKey(lease.runId, lease.stage)];
        if (slot && slot.state === 'frozen') {
          doubts.push({ type: 'active-lease-in-frozen-stage', leaseId: lease.leaseId, stage: lease.stage });
          continue;
        }
        if (lease.epoch < state.epoch) {
          lease.state = 'revoked';
          lease.reason = 'crash-orphan';
          lease.closedAt = clock();
          revoked.push(lease.leaseId);
        }
      }
      for (const [key, slot] of Object.entries(state.stages)) {
        if (slot.state === 'frozen' && !slot.frozenHash) doubts.push({ type: 'frozen-stage-without-hash', stage: key });
      }
      const halt = doubts.length > 0;
      if (revoked.length || halt) persist();
      return { ok: true, halt, epoch: state.epoch, revoked, doubts };
    },

    status() {
      if (corrupt) return { ok: false, error: 'LEDGER_CORRUPT', epoch: null };
      return { ok: true, ...clone(state) };
    },
  };
}

/**
 * 写前代理：绑定一条具体租约与代次。越界/过期/旧代次请求当场拒绝，并关闭该任务的写租约。
 */
function createWriteAuthorizer({ ledger, leaseId, generation, stage = null, now = () => Date.now() } = {}) {
  if (!ledger || typeof ledger.getLease !== 'function') {
    throw new TypeError('createWriteAuthorizer 需要 createLeaseLedger 生成的租约表。');
  }
  const clock = typeof now === 'function' ? now : () => now;
  const deny = (error, detail, extra = {}) => ({ ok: false, error, detail, ...extra });

  return {
    leaseId,
    generation,
    stage,

    authorize(request = {}) {
      const lease = ledger.getLease(leaseId);
      if (!lease) return deny('UNKNOWN_LEASE', `未知租约：${leaseId}`);
      // 调用方看到的是旧代次：拒绝这一次写入，但不动当前活跃租约——
      // 过期的是调用方的视图，不是租约本身。旧代次重试永远拿不到写权限。
      if (lease.generation !== generation) {
        return deny('STALE_GENERATION', `旧代次写入已拒绝：租约为第 ${lease.generation} 代，请求第 ${generation} 代。`);
      }
      if (stage !== null && lease.stage !== stage) {
        return deny('STAGE_MISMATCH', `阶段不符：租约属于阶段 ${lease.stage}，请求来自阶段 ${stage}。`);
      }
      if (lease.state === 'revoked') return deny('LEASE_REVOKED', `租约已作废（${lease.reason || 'revoked'}）。`);
      if (lease.state !== 'active') return deny('LEASE_CLOSED', `租约已 ${lease.state}。`);
      const moment = clock();
      if (Number.isFinite(lease.expiresAt) && moment > lease.expiresAt) {
        ledger.revoke({ leaseId, reason: 'expired' });
        return deny('LEASE_EXPIRED', `租约已于 ${lease.expiresAt} 过期。`);
      }
      const normalized = normalizeScopePath(request.path, { caseInsensitive: false });
      if (!normalized.ok) return deny(normalized.error, normalized.detail);
      const blocked = isProtectedScopePath(normalized.path);
      if (blocked.hit) {
        ledger.revoke({ leaseId, reason: 'protected-path-write' });
        return deny('PROTECTED_PATH', `受保护路径写入已拒绝：${normalized.path}（${blocked.rule}）`);
      }
      const entry = (lease.paths || []).find((item) => item.path === normalized.path || item.toPath === normalized.path);
      if (!entry) {
        // 大小写/归一化别名不是精确路径：拒绝，但这是笔误而非越界，不动租约。
        const folded = normalized.path.toLowerCase();
        const aliased = (lease.paths || []).find((item) => item.path.toLowerCase() === folded || String(item.toPath || '').toLowerCase() === folded);
        if (aliased) {
          return deny('PATH_CASE_MISMATCH', `写路径与租约登记的大小写不一致：请求 ${normalized.path}，租约为 ${aliased.path === normalized.path ? aliased.toPath : aliased.path}`);
        }
        ledger.revoke({ leaseId, reason: 'out-of-scope-write' });
        return deny('PATH_NOT_IN_SCOPE', `精确路径不在租约内，已关闭该任务写租约：${normalized.path}`);
      }
      const operation = request.operation === 'create' ? 'add' : request.operation === 'replace' ? 'modify' : request.operation;
      const allowed = (entry.operation === 'add' && operation === 'add' && entry.path === normalized.path)
        || (entry.operation === 'modify' && operation === 'modify' && entry.path === normalized.path)
        || (entry.operation === 'delete' && operation === 'delete' && entry.path === normalized.path)
        || (entry.operation === 'chmod' && operation === 'modify' && entry.path === normalized.path)
        || (entry.operation === 'move' && operation === 'add' && entry.toPath === normalized.path);
      if (!allowed) {
        ledger.revoke({ leaseId, reason: 'operation-mismatch' });
        return deny('OPERATION_MISMATCH', `租约为 ${entry.operation}，请求为 ${operation}：${normalized.path}`);
      }
      if (operation === 'modify' && entry.baselineHash && typeof request.expectedSha256 === 'string'
        && request.expectedSha256 && request.expectedSha256 !== entry.baselineHash) {
        return deny('BASELINE_HASH_MISMATCH', `写入的期望哈希与冻结基线不一致：${normalized.path}`);
      }
      return { ok: true, path: entry.path, operation, leaseId, generation };
    },
  };
}

module.exports = {
  SCOPE_OPERATIONS,
  LEDGER_VERSION,
  DEFAULT_LEASE_TTL_MS,
  normalizeScopePath,
  isProtectedScopePath,
  verifyExactPath,
  buildScopeTable,
  scopeEntriesForStage,
  recomputeCandidateScope,
  createLeaseLedger,
  createWriteAuthorizer,
};
