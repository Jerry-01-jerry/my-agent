'use strict';
// R11-F 集成与发布（角色分工后的合成层）。
//
// 职责：把若干已验收的模块候选按 C1 依赖图的拓扑顺序合进宿主私有合成树，再决定能不能发布。
// 这里的每一条拦截都对应一次真实事故：
//   ① 拓扑顺序：被依赖的模块先合，同层按任务 ID 稳定排序；C1 出现不透明边时退化为串行，
//      宁可慢也不猜顺序。
//   ② 旧哈希：候选差异自带「基线里这个文件应该长什么样」。旧哈希不符、或真实目录被外部改过，
//      立刻停下——这一层不覆盖任何人的改动。
//   ③ 消费回执：每个候选必须用 C2 租约换一张回执（同租约同代次同 diffHash 幂等），
//      没有回执的候选不许进合成树。
//   ④ 发布闸门：测试只认退出码（部分/缺失/非零/信号/超时/测试后树变化一律挡），复核报告绑
//      摘要与树散列（被篡改或跨树即作废），消费回执必须覆盖全部候选。
//   ⑤ 回退：从证据路径出发，沿 C1 反向依赖边取最小依赖组；没有起点就退最近检查点。
//   ⑥ 中断：发布日志按哈希对账——当前内容等于「写入后哈希」才算我改的，能逆序撤；内容既不是
//      基线也不是我写的，就是老板的外部编辑，锁发布，绝不覆盖。
//   ⑦ 并发：两个窗同时点发布时用独占锁 + 幂等回执，只真正写一次。
//
// 只读依赖：C1 role-dependencies、C2 role-scope（由调用方注入 ledger）、D role-tests（由调用方
// 注入归属结果）。本模块不自己判归属、不发模型调用、不碰界面。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const candidateGate = require('./candidate-gate');
const { reachable } = require('./role-dependencies');
const { evaluateTestEvidence } = require('./test-runner');
const snapshot = require('./snapshot');
const { readProcessStartTime } = require('./role-proc-time');
const filesApi = require('./files');

const INTEGRATION_VERSION = 1;
const JOURNAL_FORMAT_VERSION = 2;
// R11-I4（I3FR ④）：两窗并发发布的「等它出结果」窗口是**一个**数，不是两处各写一个。
// 协调器按它等，失败回执按它报「已等多久」——界面文案与真实等待时长同源，改一处就一起改。
const PUBLISH_WAIT_MS = 5000;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_COMPOSITE_FILES = 20000;

// 绑定级记录的保留 key（解锁事件用它落日志，避免污染任何真实发布 key 的 latest）。
// 整个 '@' 前缀都是保留命名空间：普通发布不许占用，否则能伪造/掩盖绑定级记录。
const BINDING_KEY = '@binding';
const RESERVED_KEY_PATTERN = /^@/;

function isReservedKey(key) {
  return typeof key === 'string' && RESERVED_KEY_PATTERN.test(key);
}

const MAX_KEY_LENGTH = 200;
const MAX_REASON_LENGTH = 2000;

// key 是幂等键。只认非空字符串：数字 42、null、空串、纯空白、超长都拒。
// 不统一类型会出岔子——journal 按 === 比较、JSON 落盘保留 42 这个数字、扫描又按 typeof 判字符串，
// 同一个逻辑 key 在三处走成三个样子（R11-FHR P1-2 就是这么漏掉一条锁定的）。
function validatePublishKey(key) {
  if (typeof key !== 'string') {
    return { code: BLOCKER.INVALID_KEY, detail: `key 必须是字符串，收到 ${key === null ? 'null' : typeof key}` };
  }
  if (!key.trim()) return { code: BLOCKER.INVALID_KEY, detail: 'key 不能是空串或纯空白' };
  if (key.length > MAX_KEY_LENGTH) return { code: BLOCKER.INVALID_KEY, detail: `key 太长（${key.length} > ${MAX_KEY_LENGTH}）` };
  if (isReservedKey(key)) return { code: BLOCKER.RESERVED_KEY, detail: `@ 前缀是保留命名空间，不能用来发布：${key}` };
  return null;
}

// lockPath 不退默认值：默认值等于「另起一把锁」，在别人持锁时也能写进去（R11-FHR P2）。
function validateLockPath(lockPath) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) {
    return {
      code: BLOCKER.LOCK_PATH_REQUIRED,
      detail: 'unlockBinding 必须显式传入与协调器同一把 lockPath；正常路径请直接用 coordinator.unlock。',
    };
  }
  return null;
}

function validateReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) {
    return { code: BLOCKER.UNLOCK_REASON_REQUIRED, detail: '解锁必须写清原因（非空字符串）' };
  }
  if (reason.length > MAX_REASON_LENGTH) {
    return { code: BLOCKER.UNLOCK_REASON_REQUIRED, detail: `原因太长（${reason.length} > ${MAX_REASON_LENGTH}）` };
  }
  return null;
}

// 任何类型都能安全转成一行文本：Symbol 的 String() 会抛 TypeError，
// 无原型对象（Object.create(null)）没有 toString/valueOf，String() 同样抛原始错误。
// 这些只出现在诊断消息与日志自由文本里，绝不能因此让入口抛出原生异常。
function safeText(value) {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch (_) {
    try {
      return Object.prototype.toString.call(value);
    } catch (_err) {
      return '[unprintable]';
    }
  }
}

// 日志里的自由文本只做归一与截断：不因为调用方塞了奇怪类型就让整条发布写不进去。
function clipText(value) {
  if (value == null) return null;
  const text = safeText(value);
  return text.length > MAX_REASON_LENGTH ? text.slice(0, MAX_REASON_LENGTH) : text;
}

function dedupeStrings(items) {
  const out = [];
  for (const item of items) {
    const text = safeText(item);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function createLockId(key, revision, at) {
  // 每次锁定唯一：同 key 同参数重发时 publishId 会撞（它按 key+基线+终态+op 数算），lockId 不会。
  return `lk-${sha256Text(`${key}#${Number(revision || 0)}#${at}#${crypto.randomBytes(8).toString('hex')}`).slice(0, 24)}`;
}

const PUBLISH_PHASES = Object.freeze({
  APPLYING: 'applying',
  COMPLETED: 'completed',
  ROLLED_BACK: 'rolled_back',
  ABORTED: 'aborted',
  UNLOCKED: 'unlocked',
});

const BLOCKER = Object.freeze({
  INVALID_GRAPH: 'INVALID_GRAPH',
  EMPTY_BATCH: 'EMPTY_BATCH',
  INVALID_CANDIDATE: 'INVALID_CANDIDATE',
  DUPLICATE_TASK: 'DUPLICATE_TASK',
  OVERLAPPING_WRITE: 'OVERLAPPING_WRITE',
  MERGE_CYCLE: 'MERGE_CYCLE',
  OLD_HASH_MISMATCH: 'OLD_HASH_MISMATCH',
  INPUT_TREE_MISMATCH: 'INPUT_TREE_MISMATCH',
  CONCURRENT_WORKSPACE_EDIT: 'CONCURRENT_WORKSPACE_EDIT',
  CANDIDATE_FILE_MISSING: 'CANDIDATE_FILE_MISSING',
  CANDIDATE_HASH_MISMATCH: 'CANDIDATE_HASH_MISMATCH',
  LEASE_MISSING: 'LEASE_MISSING',
  LEASE_CONSUME_FAILED: 'LEASE_CONSUME_FAILED',
  COMPOSITE_CONFLICT: 'COMPOSITE_CONFLICT',
  STAGE_COMMIT_REJECTED: 'STAGE_COMMIT_REJECTED',
  MISSING_TEST_EVIDENCE: 'MISSING_TEST_EVIDENCE',
  MISSING_REVIEW: 'MISSING_REVIEW',
  REVIEW_DIGEST_MISSING: 'REVIEW_DIGEST_MISSING',
  REVIEW_TAMPERED: 'REVIEW_TAMPERED',
  REVIEW_REJECTED: 'REVIEW_REJECTED',
  REVIEW_TREE_MISMATCH: 'REVIEW_TREE_MISMATCH',
  REVIEW_DIFF_MISMATCH: 'REVIEW_DIFF_MISMATCH',
  TREE_MISMATCH: 'TREE_MISMATCH',
  INVALID_TREE_HASH: 'INVALID_TREE_HASH',
  MISSING_CONSUMPTION_RECEIPT: 'MISSING_CONSUMPTION_RECEIPT',
  TESTS_NOT_RUN: 'TESTS_NOT_RUN',
  TESTS_FAILED: 'TESTS_FAILED',
  TESTS_PARTIAL: 'TESTS_PARTIAL',
  REQUIRED_CASES_MISSING: 'REQUIRED_CASES_MISSING',
  TEST_TREE_MISMATCH: 'TEST_TREE_MISMATCH',
  TREE_CHANGED_DURING_TEST: 'TREE_CHANGED_DURING_TEST',
  NO_EVIDENCE: 'NO_EVIDENCE',
  NO_JOURNAL: 'NO_JOURNAL',
  NOT_RESUMABLE: 'NOT_RESUMABLE',
  EXTERNAL_EDIT_CONFLICT: 'EXTERNAL_EDIT_CONFLICT',
  BINDING_LOCKED: 'BINDING_LOCKED',
  UNLOCK_FORBIDDEN: 'UNLOCK_FORBIDDEN',
  UNLOCK_REASON_REQUIRED: 'UNLOCK_REASON_REQUIRED',
  NOTHING_TO_UNLOCK: 'NOTHING_TO_UNLOCK',
  RESERVED_KEY: 'RESERVED_KEY',
  INVALID_KEY: 'INVALID_KEY',
  LOCK_PATH_REQUIRED: 'LOCK_PATH_REQUIRED',
  // 旧日志里的锁定解不开（没有 lockId，或 key 不是合法字符串）：只能人工迁移，不能报成功。
  LEGACY_LOCK_NEEDS_MIGRATION: 'LEGACY_LOCK_NEEDS_MIGRATION',
  // 发布日志缺少 format 版本号或版本号不被当前宿主识别：整个绑定一律拒发布，交老板处理，不自动迁移或删除。
  JOURNAL_VERSION_UNSUPPORTED: 'JOURNAL_VERSION_UNSUPPORTED',
});

// ---------------------------------------------------------------- 小工具

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function isHash(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

function normalizeRel(rel) {
  if (typeof rel !== 'string') return null;
  let out = rel;
  if (path.sep === '\\') out = out.split('\\').join('/');
  out = out.replace(/^\.\//, '');
  if (!out || out.startsWith('/') || out.startsWith('../')) return null;
  if (out.split('/').some((part) => part === '..' || part === '.' || part === '')) return null;
  return out;
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const rel = normalizeRel(item);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function pathIntersects(listA, listB) {
  for (const a of listA) {
    for (const b of listB) {
      if (a === b) return a;
      if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return a;
    }
  }
  return null;
}

function blocker(code, detail, extra = {}) {
  return { code, detail, ...extra };
}

// 候选真正会改的路径：以 diff 为准，另把显式 writes 并进来（防止差异漏报）。
function candidateWritePaths(candidate) {
  const files = candidate && candidate.diff && Array.isArray(candidate.diff.files) ? candidate.diff.files : [];
  const fromDiff = files.map((file) => file && file.path);
  const declared = Array.isArray(candidate && candidate.writes) ? candidate.writes : [];
  return uniqueStrings([...fromDiff, ...declared]);
}

function candidateRootPaths(candidate) {
  return uniqueStrings([
    ...(Array.isArray(candidate && candidate.entries) ? candidate.entries : []),
    ...(Array.isArray(candidate && candidate.inputs) ? candidate.inputs : []),
    ...candidateWritePaths(candidate),
  ]);
}

function readDiffFiles(candidate) {
  const files = candidate && candidate.diff && Array.isArray(candidate.diff.files) ? candidate.diff.files : [];
  return files.filter((file) => file && typeof file.path === 'string');
}

// ---------------------------------------------------------------- ① 合并计划

// 拓扑顺序：A 写的文件落在 B 的依赖闭包里 → A 必须先进合成树。
// 同层按 taskId 稳定排序；有写集重叠（两人改同一文件）直接拒绝——那是归属重做，不是排序能解决的。
function planMerge({ graph, candidates } = {}) {
  if (!graph || typeof graph.keyOf !== 'function') {
    return { ok: false, error: BLOCKER.INVALID_GRAPH, blockers: [blocker(BLOCKER.INVALID_GRAPH, '缺少 C1 依赖图，拒绝猜合并顺序。')] };
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, error: BLOCKER.EMPTY_BATCH, blockers: [blocker(BLOCKER.EMPTY_BATCH, '没有可合并的候选。')] };
  }

  const blockers = [];
  const byTask = new Map();
  for (const candidate of candidates) {
    const taskId = candidate && candidate.taskId;
    const moduleId = candidate && candidate.moduleId;
    const acceptanceId = candidate && candidate.acceptanceId;
    if (!taskId || !moduleId || !acceptanceId) {
      blockers.push(blocker(BLOCKER.INVALID_CANDIDATE, '候选必须写明 taskId、moduleId 与 acceptanceId。', { taskId: taskId || null }));
      continue;
    }
    if (byTask.has(taskId)) {
      blockers.push(blocker(BLOCKER.DUPLICATE_TASK, `同一任务重复提交候选：${taskId}`, { taskId }));
      continue;
    }
    byTask.set(taskId, candidate);
    if (readDiffFiles(candidate).length === 0) {
      blockers.push(blocker(BLOCKER.INVALID_CANDIDATE, `候选差异为空：${taskId}`, { taskId }));
    }
    for (const file of readDiffFiles(candidate)) {
      if (!normalizeRel(file.path)) {
        blockers.push(blocker(BLOCKER.INVALID_CANDIDATE, `候选差异含非法路径：${file.path}`, { taskId }));
      }
      if (!['added', 'modified', 'deleted'].includes(file.status)) {
        blockers.push(blocker(BLOCKER.INVALID_CANDIDATE, `候选差异状态未知：${file.path} (${file.status})`, { taskId }));
      }
    }
  }
  if (blockers.length > 0) return { ok: false, error: blockers[0].code, blockers };

  const taskIds = [...byTask.keys()].sort();
  const writes = new Map();
  const uses = new Map();
  const opaquePaths = [];

  for (const taskId of taskIds) {
    const candidate = byTask.get(taskId);
    writes.set(taskId, new Set(candidateWritePaths(candidate)));
    const closure = reachable(graph, candidateRootPaths(candidate));
    for (const p of closure.paths) uses.set(taskId, (uses.get(taskId) || new Set()).add(p));
    if (!uses.has(taskId)) uses.set(taskId, new Set());
    for (const item of closure.opaque || []) opaquePaths.push({ taskId, ...item });
  }

  // 写集重叠：同层两人都写同一文件 → 不合并，回归属重做。
  for (let i = 0; i < taskIds.length; i += 1) {
    for (let j = i + 1; j < taskIds.length; j += 1) {
      const hit = pathIntersects([...writes.get(taskIds[i])], [...writes.get(taskIds[j])]);
      if (hit) {
        blockers.push(blocker(BLOCKER.OVERLAPPING_WRITE, `候选写集重叠（${taskIds[i]} / ${taskIds[j]}）：${hit}`, {
          taskIds: [taskIds[i], taskIds[j]],
          path: hit,
        }));
      }
    }
  }
  if (blockers.length > 0) return { ok: false, error: blockers[0].code, blockers };

  const edges = [];
  const edgeKey = new Set();
  const addEdge = (from, to, via, kind) => {
    if (from === to) return;
    const key = `${from}\u0000${to}`;
    if (edgeKey.has(key)) return;
    edgeKey.add(key);
    edges.push({ from, to, via, kind });
  };

  for (const from of taskIds) {
    const fromWrites = writes.get(from);
    for (const to of taskIds) {
      if (from === to) continue;
      const toUses = uses.get(to) || new Set();
      for (const relPath of fromWrites) {
        // 只对「下游依赖、但不是它自己写的路径」建边；同写已在上面的重叠检查里拒绝。
        if (toUses.has(relPath) && !writes.get(to).has(relPath)) {
          addEdge(from, to, relPath, 'write-dependency');
          break;
        }
      }
    }
  }
  for (const taskId of taskIds) {
    const declared = Array.isArray(byTask.get(taskId).dependsOn) ? byTask.get(taskId).dependsOn : [];
    for (const dep of declared) {
      if (!byTask.has(dep)) {
        blockers.push(blocker(BLOCKER.INVALID_CANDIDATE, `候选声明的依赖不在本批：${taskId} → ${dep}`, { taskId }));
        continue;
      }
      addEdge(dep, taskId, null, 'declared-order');
    }
  }
  if (blockers.length > 0) return { ok: false, error: blockers[0].code, blockers };

  // Kahn 分层。剩下来的就是环。
  const indegree = new Map(taskIds.map((taskId) => [taskId, 0]));
  const outgoing = new Map(taskIds.map((taskId) => [taskId, []]));
  for (const edge of edges) {
    indegree.set(edge.to, (indegree.get(edge.to) || 0) + 1);
    outgoing.get(edge.from).push(edge.to);
  }
  const layers = [];
  const placed = new Set();
  let frontier = taskIds.filter((taskId) => indegree.get(taskId) === 0);
  while (frontier.length > 0) {
    const layer = frontier.slice().sort();
    layers.push(layer);
    for (const taskId of layer) placed.add(taskId);
    const next = [];
    for (const taskId of layer) {
      for (const to of outgoing.get(taskId)) {
        indegree.set(to, indegree.get(to) - 1);
        if (indegree.get(to) === 0) next.push(to);
      }
    }
    frontier = next;
  }
  if (placed.size !== taskIds.length) {
    const remaining = taskIds.filter((taskId) => !placed.has(taskId));
    return {
      ok: false,
      error: BLOCKER.MERGE_CYCLE,
      blockers: [blocker(BLOCKER.MERGE_CYCLE, `合并顺序成环，拒绝合并：${remaining.join(' → ')}`, { taskIds: remaining })],
    };
  }

  const order = layers.flat();
  return {
    ok: true,
    version: INTEGRATION_VERSION,
    order,
    layers,
    edges,
    conservative: opaquePaths.length > 0,
    opaque: opaquePaths,
    writes: Object.fromEntries([...writes].map(([taskId, set]) => [taskId, [...set].sort()])),
  };
}

// ---------------------------------------------------------------- ② 旧哈希与候选字节

// 候选自带的「旧哈希」必须和可信基线一一对上；基线里多出来的、少掉的都算冲突。
function checkBaselineHashes({ candidate, baselineEntries = null, baselineTreeHash = null } = {}) {
  const conflicts = [];
  const entries = baselineEntries instanceof Map ? baselineEntries : new Map(Object.entries(baselineEntries || {}));
  const files = readDiffFiles(candidate);
  const expectedInputHash = isHash(baselineTreeHash) ? baselineTreeHash : null;
  const actualInputHash = entries.size > 0 ? candidateGate.computeCandidateTreeHashFromEntries(entries) : null;

  if (expectedInputHash && actualInputHash && expectedInputHash !== actualInputHash) {
    conflicts.push({
      code: BLOCKER.INPUT_TREE_MISMATCH,
      detail: `候选输入树与当前基线树不一致：${expectedInputHash} ≠ ${actualInputHash}`,
      expected: expectedInputHash,
      actual: actualInputHash,
    });
  }
  if (isHash(candidate && candidate.inputTreeHash) && actualInputHash && candidate.inputTreeHash !== actualInputHash) {
    conflicts.push({
      code: BLOCKER.INPUT_TREE_MISMATCH,
      detail: `候选声明的输入树已过期：${candidate.inputTreeHash} ≠ ${actualInputHash}`,
      expected: candidate.inputTreeHash,
      actual: actualInputHash,
    });
  }

  for (const file of files) {
    const relPath = normalizeRel(file.path);
    if (!relPath) continue;
    const entry = entries.get(relPath) || null;
    const actual = entry ? entry.sha256 || entry.hash || null : null;
    if (file.status === 'added') {
      if (entry) {
        conflicts.push({
          code: BLOCKER.OLD_HASH_MISMATCH,
          detail: `候选要新增的文件在基线里已存在：${relPath}`,
          path: relPath,
          expected: null,
          actual,
        });
      }
      continue;
    }
    if (!entry) {
      conflicts.push({
        code: BLOCKER.OLD_HASH_MISMATCH,
        detail: `候选要${file.status === 'deleted' ? '删除' : '修改'}的文件在基线里不存在：${relPath}`,
        path: relPath,
        expected: file.baselineHash || null,
        actual: null,
      });
      continue;
    }
    if (!isHash(file.baselineHash) || file.baselineHash !== actual) {
      conflicts.push({
        code: BLOCKER.OLD_HASH_MISMATCH,
        detail: `旧哈希不符：${relPath}（基线 ${actual}，候选期望 ${file.baselineHash || 'null'}）`,
        path: relPath,
        expected: file.baselineHash || null,
        actual,
      });
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}

// 候选字节核验：要写进去的每个字节都得对得上候选清单里的新哈希。
function verifyCandidateContent({ candidate, sourceTree = null } = {}) {
  const files = readDiffFiles(candidate);
  const planned = [];
  const conflicts = [];
  for (const file of files) {
    const relPath = normalizeRel(file.path);
    if (!relPath) continue;
    if (file.status === 'deleted') {
      planned.push({ op: 'delete', relPath, buffer: null, mode: null, sha256: null });
      continue;
    }
    if (!isHash(file.candidateHash)) {
      conflicts.push({ code: BLOCKER.CANDIDATE_HASH_MISMATCH, detail: `候选未给出新哈希：${relPath}`, path: relPath });
      continue;
    }
    if (!sourceTree) {
      conflicts.push({ code: BLOCKER.CANDIDATE_FILE_MISSING, detail: `缺少候选来源目录，无法核验字节：${relPath}`, path: relPath });
      continue;
    }
    const abs = path.join(sourceTree, relPath);
    let stat = null;
    try {
      stat = fs.lstatSync(abs);
    } catch (_) {
      conflicts.push({ code: BLOCKER.CANDIDATE_FILE_MISSING, detail: `候选目录缺少文件：${relPath}`, path: relPath });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      conflicts.push({ code: BLOCKER.CANDIDATE_FILE_MISSING, detail: `候选文件不是普通文件：${relPath}`, path: relPath });
      continue;
    }
    const buffer = fs.readFileSync(abs);
    const digest = sha256Buffer(buffer);
    if (digest !== file.candidateHash) {
      conflicts.push({
        code: BLOCKER.CANDIDATE_HASH_MISMATCH,
        detail: `候选字节与清单不符：${relPath}（${digest} ≠ ${file.candidateHash}）`,
        path: relPath,
        expected: file.candidateHash,
        actual: digest,
      });
      continue;
    }
    planned.push({
      op: file.status === 'added' ? 'add' : 'modify',
      relPath,
      buffer,
      mode: Number.isInteger(file.mode) ? file.mode : ((stat.mode & 0o111) ? 0o755 : 0o644),
      sha256: digest,
      beforeHash: file.baselineHash || null,
    });
  }
  return { ok: conflicts.length === 0, planned, conflicts };
}

// ---------------------------------------------------------------- ③ 私有合成树

function createCompositeTree({ baselineDir, workDir, ignoreDirs = candidateGate.DEFAULT_IGNORE_DIRS } = {}) {
  if (!baselineDir || !workDir) {
    return { ok: false, error: 'INVALID_ARGUMENT', detail: 'createCompositeTree 需要 baselineDir 与 workDir。' };
  }
  const tree = candidateGate.walkTree(baselineDir, { ignoreDirs });
  if (tree.truncated) return { ok: false, error: 'COMPOSITE_TOO_LARGE', detail: '基线文件过多，拒绝建合成树。' };
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const entries = {};
  for (const [relPath, meta] of tree.files) {
    if (meta.protected || meta.hash == null) continue;
    const target = path.join(workDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const buffer = fs.readFileSync(path.join(baselineDir, relPath));
    if (sha256Buffer(buffer) !== meta.hash) {
      return { ok: false, error: 'COMPOSITE_SOURCE_CHANGED', detail: `基线文件在建树期间被改动：${relPath}` };
    }
    fs.writeFileSync(target, buffer, { mode: meta.mode || 0o644 });
    entries[relPath] = { size: buffer.length, sha256: meta.hash };
  }
  return { ok: true, treeHash: candidateGate.computeCandidateTreeHashFromEntries(entries), entries };
}

function applyCandidateToComposite({ compositeDir, planned = [], verifyBaseline = null } = {}) {
  if (!compositeDir) return { ok: false, error: 'INVALID_ARGUMENT', detail: '缺少 compositeDir。' };
  const applied = [];
  for (const item of planned) {
    const relPath = normalizeRel(item.relPath);
    if (!relPath) return { ok: false, error: BLOCKER.COMPOSITE_CONFLICT, detail: `非法路径：${item.relPath}`, applied };
    const target = path.join(compositeDir, relPath);
    // 落盘前再核一次旧哈希：核验与写入之间别人改了合成树也不能盖。
    if (verifyBaseline && typeof verifyBaseline === 'function') {
      const current = verifyBaseline(relPath);
      const expected = item.op === 'add' ? null : item.beforeHash;
      if (current !== expected) {
        return {
          ok: false,
          error: BLOCKER.COMPOSITE_CONFLICT,
          detail: `合成树在核验后被改动：${relPath}（期望 ${expected || 'absent'}，实际 ${current || 'absent'}）`,
          path: relPath,
          applied,
        };
      }
    }
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && stat.isSymbolicLink()) {
        return { ok: false, error: BLOCKER.COMPOSITE_CONFLICT, detail: `合成树目标是符号链接：${relPath}`, applied };
      }
      if (item.op === 'delete') {
        if (stat) fs.rmSync(target);
        applied.push({ op: 'delete', relPath, writtenSha256: null, beforeHash: item.beforeHash || null });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}-${applied.length}`;
      fs.writeFileSync(tmp, item.buffer, { mode: item.mode || 0o644 });
      fs.renameSync(tmp, target);
      applied.push({ op: item.op, relPath, writtenSha256: item.sha256, beforeHash: item.beforeHash || null });
    } catch (err) {
      return { ok: false, error: BLOCKER.COMPOSITE_CONFLICT, detail: `写合成树失败（${relPath}）：${(err && err.message) || String(err)}`, path: relPath, applied };
    }
  }
  const tree = candidateGate.walkTree(compositeDir);
  return { ok: true, applied, treeHash: candidateGate.computeCandidateTreeHash(tree), files: tree.files.size };
}

// ---------------------------------------------------------------- ④ 合并主流程

function consumeCandidateLease({ ledger, runId, candidate, treeRef = null } = {}) {
  const lease = candidate && candidate.lease;
  if (!lease || !lease.leaseId || !Number.isInteger(lease.generation)) {
    return { ok: false, error: BLOCKER.LEASE_MISSING, detail: `候选没有可消费的租约：${candidate && candidate.taskId}` };
  }
  if (!isHash(lease.frozenHash) || !isHash(lease.diffHash) || !isHash(lease.treeHash)) {
    return { ok: false, error: BLOCKER.LEASE_CONSUME_FAILED, detail: `租约缺少冻结/差异/树散列：${lease.leaseId}` };
  }
  if (!ledger || typeof ledger.consume !== 'function') {
    return { ok: false, error: BLOCKER.LEASE_CONSUME_FAILED, detail: '没有可用的 C2 租约账本，无法取得消费回执。' };
  }
  const result = ledger.consume({
    leaseId: lease.leaseId,
    generation: lease.generation,
    frozenHash: lease.frozenHash,
    diffHash: lease.diffHash,
    treeRef: { treeRef: treeRef || `stage:${candidate.stage || 'unknown'}:${candidate.taskId}`, treeHash: lease.treeHash },
  });
  if (!result || result.ok !== true || !result.receipt) {
    return { ok: false, error: BLOCKER.LEASE_CONSUME_FAILED, detail: (result && result.error) || '租约消费被拒绝', cause: result };
  }
  return { ok: true, receipt: result.receipt, duplicate: Boolean(result.duplicate) };
}

// 串行合并：一个候选完整核验 → 消费租约 → 写私有合成树 → 下一个。
// 任何一个候选失败就停在那里（前面的保留为检查点），绝不半信半疑地继续。
function mergeCandidates({
  graph,
  candidates = [],
  baselineEntries = null,
  baselineTreeHash = null,
  baselineBinding = null,
  baselineSnapshot = null,
  ledger = null,
  runId = null,
  stage = null,
  stageTreeRef = null,
  compositeDir = null,
  candidateDirs = new Map(),
  commitStage = null,
} = {}) {
  const plan = planMerge({ graph, candidates });
  if (!plan.ok) {
    return { ok: false, mergeable: false, error: plan.error, blockers: plan.blockers, order: [], receipts: [], applied: [] };
  }

  const blockers = [];
  const entries = baselineEntries instanceof Map
    ? baselineEntries
    : new Map(Object.entries(baselineEntries || (baselineSnapshot && baselineSnapshot.entries) || {}));
  const computedTreeHash = isHash(baselineTreeHash)
    ? baselineTreeHash
    : candidateGate.computeCandidateTreeHashFromEntries(entries);

  if (baselineBinding && baselineSnapshot) {
    const treeCheck = snapshot.verifyWorkingTreeMatchesSnapshot(baselineBinding, baselineSnapshot, { includeHostMeta: false });
    if (!treeCheck.ok) {
      return {
        ok: false,
        mergeable: false,
        error: BLOCKER.CONCURRENT_WORKSPACE_EDIT,
        blockers: [blocker(BLOCKER.CONCURRENT_WORKSPACE_EDIT, '真实项目目录在合并前被外部改动，停止合并。', { cause: treeCheck.error || null })],
        order: plan.order,
        receipts: [],
        applied: [],
      };
    }
  }

  const byTask = new Map(candidates.map((c) => [c.taskId, c]));
  const receipts = [];
  const appliedAll = [];
  let stoppedAt = null;
  let currentTreeHash = computedTreeHash;
  let composite = compositeDir
    ? { ok: true, treeHash: computedTreeHash }
    : null;

  for (const taskId of plan.order) {
    const candidate = byTask.get(taskId);
    const stop = (code, detail, extra = {}) => {
      blockers.push(blocker(code, detail, { taskId, ...extra }));
      stoppedAt = taskId;
      return { ok: false };
    };

    const hashCheck = checkBaselineHashes({ candidate, baselineEntries: entries, baselineTreeHash: computedTreeHash });
    if (!hashCheck.ok) {
      stop(hashCheck.conflicts[0].code, hashCheck.conflicts[0].detail, { conflicts: hashCheck.conflicts });
      break;
    }

    const content = verifyCandidateContent({ candidate, sourceTree: candidateDirs.get(taskId) || candidate.sourceTree || null });
    if (!content.ok) {
      stop(content.conflicts[0].code, content.conflicts[0].detail, { conflicts: content.conflicts });
      break;
    }

    const leaseResult = consumeCandidateLease({ ledger, runId, candidate, treeRef: stageTreeRef });
    if (!leaseResult.ok) {
      stop(leaseResult.error, leaseResult.detail, { cause: leaseResult.cause || null });
      break;
    }
    receipts.push({ taskId, moduleId: candidate.moduleId, ...leaseResult.receipt });

    if (compositeDir) {
      const applyResult = applyCandidateToComposite({
        compositeDir,
        planned: content.planned,
        verifyBaseline: (relPath) => {
          const abs = path.join(compositeDir, relPath);
          try {
            const stat = fs.lstatSync(abs);
            if (!stat.isFile()) return null;
            return sha256Buffer(fs.readFileSync(abs));
          } catch (err) {
            if (err && err.code === 'ENOENT') return null;
            throw err;
          }
        },
      });
      if (!applyResult.ok) {
        stop(applyResult.error, applyResult.detail, { path: applyResult.path || null });
        break;
      }
      currentTreeHash = applyResult.treeHash;
      appliedAll.push({ taskId, applied: applyResult.applied });
    } else {
      appliedAll.push({ taskId, applied: content.planned.map((p) => ({ op: p.op, relPath: p.relPath, writtenSha256: p.sha256 })) });
      currentTreeHash = null;
    }
  }

  if (blockers.length > 0) {
    return {
      ok: false,
      mergeable: false,
      error: blockers[0].code,
      blockers,
      stoppedAt,
      order: plan.order,
      receipts,
      applied: appliedAll,
      treeHash: currentTreeHash,
      plan,
    };
  }

  const result = {
    ok: true,
    mergeable: true,
    order: plan.order,
    layers: plan.layers,
    conservative: plan.conservative,
    receipts,
    applied: appliedAll,
    treeHash: currentTreeHash,
    plan,
  };

  if (typeof commitStage === 'function') {
    const commit = commitStage({
      stage,
      treeRef: { treeRef: stageTreeRef, treeHash: currentTreeHash },
      receipts: receipts.map((r) => r.receiptId),
      runId,
    });
    if (!commit || commit.ok !== true) {
      return {
        ...result,
        ok: false,
        mergeable: false,
        error: BLOCKER.STAGE_COMMIT_REJECTED,
        blockers: [blocker(BLOCKER.STAGE_COMMIT_REJECTED, (commit && commit.detail) || '阶段树引用提交被拒绝。', { cause: commit || null })],
        stageCommit: commit || null,
      };
    }
    result.stageCommit = commit;
  }
  return result;
}

// ---------------------------------------------------------------- ⑤ 发布闸门

function normalizeReceipts(receipts) {
  return (Array.isArray(receipts) ? receipts : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      taskId: item.taskId || null,
      receiptId: item.receiptId || null,
      leaseId: item.leaseId || null,
      generation: Number.isInteger(item.generation) ? item.generation : null,
      frozenHash: item.frozenHash || null,
      diffHash: item.diffHash || null,
      treeHash: item.treeHash || null,
      consumedAt: item.consumedAt || null,
    }));
}

// 发布判定：所有证据必须指向同一棵树。
//   - 测试：只认退出码；部分/缺失/非零/信号/超时/测试后树变化 → 挡。
//   - 复核：报告字节的摘要必须等于登记摘要（篡改即作废），且复核树散列必须等于冻结树。
//   - 回执：每个候选都要有消费回执，且回执的冻结散列要对得上。
function evaluateReleaseGate({
  expectedTreeHash = null,
  mergedTreeHash = null,
  tests = null,
  review = null,
  candidates = [],
  receipts = [],
  requiredCases = [],
  executedCases = null,
  frozenHash = null,
  diffHash = null,
} = {}) {
  const blockers = [];
  const add = (code, detail, extra = {}) => blockers.push(blocker(code, detail, extra));

  if (!isHash(expectedTreeHash)) add(BLOCKER.INVALID_TREE_HASH, '发布闸门缺少合法的冻结树散列。');
  if (isHash(expectedTreeHash) && mergedTreeHash !== expectedTreeHash) {
    add(BLOCKER.TREE_MISMATCH, `合成树与冻结树不一致：${mergedTreeHash || 'null'} ≠ ${expectedTreeHash}`);
  }

  if (!tests) {
    add(BLOCKER.MISSING_TEST_EVIDENCE, '没有测试执行结果，不能发布。');
  } else {
    const evidence = evaluateTestEvidence(tests, {
      expectedTreeHash: isHash(expectedTreeHash) ? expectedTreeHash : null,
      requiredCases,
      executedCases,
    });
    for (const item of evidence.blockers) add(item.code, item.detail, item);
  }

  if (!review || typeof review !== 'object') {
    add(BLOCKER.MISSING_REVIEW, '没有复核报告，不能发布。');
  } else {
    if (!isHash(review.digest)) {
      add(BLOCKER.REVIEW_DIGEST_MISSING, '复核报告没有登记摘要，无法判断是否被篡改。');
    } else {
      const bytes = review.reportBytes !== undefined ? review.reportBytes : review.report;
      if (bytes === undefined || bytes === null) {
        add(BLOCKER.REVIEW_TAMPERED, '复核报告正文缺失，摘要无法复验。');
      } else {
        const actual = Buffer.isBuffer(bytes) ? sha256Buffer(bytes) : sha256Text(bytes);
        if (actual !== review.digest) {
          add(BLOCKER.REVIEW_TAMPERED, `复核报告与登记摘要不符：${actual} ≠ ${review.digest}`, { expected: review.digest, actual });
        }
      }
    }
    if (review.verdict !== 'approved') add(BLOCKER.REVIEW_REJECTED, `复核结论不是通过：${review.verdict || 'missing'}`);
    if (isHash(expectedTreeHash) && review.treeHash !== expectedTreeHash) {
      add(BLOCKER.REVIEW_TREE_MISMATCH, `复核报告绑的是另一棵树：${review.treeHash || 'null'} ≠ ${expectedTreeHash}`, {
        expected: expectedTreeHash,
        actual: review.treeHash || null,
      });
    }
    if (isHash(diffHash) && isHash(review.diffHash) && review.diffHash !== diffHash) {
      add(BLOCKER.REVIEW_DIFF_MISMATCH, '复核报告绑的差异与发布差异不一致。');
    }
  }

  const normalized = normalizeReceipts(receipts);
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (!candidate || !candidate.taskId) continue;
    const hit = normalized.find((item) => item.taskId === candidate.taskId);
    if (!hit || !hit.receiptId) {
      add(BLOCKER.MISSING_CONSUMPTION_RECEIPT, `候选缺少 C2 消费回执：${candidate.taskId}`, { taskId: candidate.taskId });
      continue;
    }
    if (isHash(frozenHash) && hit.frozenHash && hit.frozenHash !== frozenHash) {
      add(BLOCKER.MISSING_CONSUMPTION_RECEIPT, `消费回执绑的冻结散列不符：${candidate.taskId}`, {
        taskId: candidate.taskId,
        expected: frozenHash,
        actual: hit.frozenHash,
      });
    }
  }

  return {
    ok: blockers.length === 0,
    releaseAllowed: blockers.length === 0,
    treeHash: expectedTreeHash,
    blockers,
  };
}

// ---------------------------------------------------------------- ⑥ 最小回退组

// 证据落到哪些模块，就沿 C1 反向依赖边把所有下游模块一起回退——只回一个模块会留下半截调用方。
function computeRollbackGroup({ graph, evidence = null, candidates = [] } = {}) {
  if (!graph || typeof graph.keyOf !== 'function') {
    return { ok: false, error: BLOCKER.INVALID_GRAPH, detail: '缺少 C1 依赖图，无法定位回退组。' };
  }
  const evidencePaths = uniqueStrings([
    ...(Array.isArray(evidence && evidence.paths) ? evidence.paths : []),
    ...(Array.isArray(evidence && evidence.contractPaths) ? evidence.contractPaths : []),
  ]);
  const acceptanceIds = new Set([
    ...(Array.isArray(evidence && evidence.acceptanceIds) ? evidence.acceptanceIds : []),
    ...(Array.isArray(evidence && evidence.tests) ? evidence.tests.map((t) => t && t.acceptanceId).filter(Boolean) : []),
  ]);

  const hitCandidates = [];
  for (const candidate of candidates) {
    if (!candidate || !candidate.taskId) continue;
    const owned = [...candidateRootPaths(candidate), ...(Array.isArray(candidate.writes) ? uniqueStrings(candidate.writes) : [])];
    if (acceptanceIds.has(candidate.acceptanceId) || pathIntersects(owned, evidencePaths)) hitCandidates.push(candidate);
  }
  if (hitCandidates.length === 0) {
    return {
      ok: false,
      error: BLOCKER.NO_EVIDENCE,
      fallback: 'NEAREST_GREEN_CHECKPOINT',
      detail: '证据没有落到任何候选模块，退最近一次全绿检查点，不做局部回退。',
    };
  }

  const roots = [];
  for (const candidate of hitCandidates) roots.push(...candidateRootPaths(candidate));
  roots.push(...evidencePaths);
  const reverse = reachable(graph, roots, { direction: 'reverse' });
  const downstreamPaths = reverse.paths;

  const group = [];
  for (const candidate of candidates) {
    if (!candidate || !candidate.taskId) continue;
    const owned = candidateRootPaths(candidate);
    if (hitCandidates.includes(candidate) || Boolean(pathIntersects(owned, [...downstreamPaths])) || owned.some((p) => downstreamPaths.has(p))) {
      group.push(candidate);
    }
  }
  if (reverse.allOpaque) {
    // 反向闭包不全：保守起见整批回退，别留半截。
    return {
      ok: true,
      conservative: true,
      reason: 'REVERSE_CLOSURE_OPAQUE',
      group: candidates.filter(Boolean).map((c) => c.taskId).sort(),
      hit: hitCandidates.map((c) => c.taskId).sort(),
      paths: [...downstreamPaths].sort(),
    };
  }
  return {
    ok: true,
    conservative: false,
    group: group.map((c) => c.taskId).sort(),
    hit: hitCandidates.map((c) => c.taskId).sort(),
    paths: [...downstreamPaths].sort(),
    opaque: reverse.opaque || [],
  };
}

// ---------------------------------------------------------------- ⑦ 发布日志

function fsyncDirOf(filePath) {
  try {
    const fd = fs.openSync(path.dirname(filePath), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (_) { /* 目录 fsync 尽力而为 */ }
}

function createPublishJournal({ journalPath, now = Date.now } = {}) {
  if (typeof journalPath !== 'string' || !journalPath) throw new TypeError('createPublishJournal 需要 journalPath');
  if (typeof now !== 'function') throw new TypeError('createPublishJournal 的 now 必须是函数');

  function readRaw() {
    try {
      return fs.readFileSync(journalPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw err;
    }
  }

  function records() {
    const raw = readRaw();
    const out = [];
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const rec = JSON.parse(text);
        // 读取层不许按 key 的真值筛记录：旧版写过 key=0 / false / null / 空串的冲突行，
        // 一旦在这里被丢掉，绑定扫描就完全看不见它们，等于"解锁"一条本来就锁着的绑定。
        // 只要求记录自己带着 key 这个字段，值好不好由扫描层按 fail-closed 判定。
        if (rec && typeof rec === 'object' && Object.prototype.hasOwnProperty.call(rec, 'key')) out.push(rec);
      } catch (_) { /* 崩溃留下的半行忽略，日志是 append-only */ }
    }
    return out;
  }

  function inspectFormatVersion() {
    const raw = readRaw();
    const unsupported = [];
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const rec = JSON.parse(text);
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
          unsupported.push({ reason: 'NON_OBJECT_RECORD', journalFormatVersion: null });
          continue;
        }
        if (rec.journalFormatVersion !== JOURNAL_FORMAT_VERSION) {
          unsupported.push({
            key: Object.prototype.hasOwnProperty.call(rec, 'key') ? rec.key : null,
            phase: rec.phase || null,
            journalFormatVersion: Object.prototype.hasOwnProperty.call(rec, 'journalFormatVersion')
              ? rec.journalFormatVersion
              : undefined,
          });
        }
      } catch (_) { /* 崩溃留下的半行忽略，日志是 append-only */ }
    }
    return { valid: unsupported.length === 0, unsupported };
  }

  function latest(key) {
    const all = records().filter((rec) => rec.key === key);
    return all.length > 0 ? all[all.length - 1] : null;
  }

  function append(record) {
    const previous = latest(record.key);
    const revision = previous ? Number(previous.revision || 0) + 1 : 0;
    const full = {
      version: INTEGRATION_VERSION,
      journalFormatVersion: JOURNAL_FORMAT_VERSION,
      revision,
      updatedAt: now(),
      ...record,
    };
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    const fd = fs.openSync(journalPath, 'a', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(full)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDirOf(journalPath);
    return full;
  }

  return {
    path: journalPath,
    records,
    inspectFormatVersion,
    latest,
    begin({
      key,
      baselineTreeHash,
      finalTreeHash,
      ops = [],
      publishId = null,
      snapshotRef = null,
      bindingIdentity = null,
      intentTracking = false,
    } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      if (!Array.isArray(ops) || ops.length === 0) throw new TypeError('journal.begin 需要非空 ops');
      for (const [name, value] of [['baselineTreeHash', baselineTreeHash], ['finalTreeHash', finalTreeHash]]) {
        if (value != null && !isHash(value)) throw codedError(BLOCKER.INVALID_TREE_HASH, `${name} 必须是 64 位小写 hex 或 null`);
      }
      const normalizedOps = ops.map((op, index) => {
        const relPath = normalizeRel(op && op.relPath);
        if (!relPath) throw new TypeError(`发布操作含非法路径：${op && op.relPath}`);
        if (!['add', 'modify', 'delete'].includes(op.op)) throw new TypeError(`未知发布操作：${op && op.op}`);
        return {
          index,
          op: op.op,
          relPath,
          beforeHash: op.beforeHash == null ? null : String(op.beforeHash),
          afterHash: op.afterHash == null ? null : String(op.afterHash),
          ...(op.mode !== undefined ? { mode: op.mode } : {}),
        };
      });
      const extra = {};
      if (snapshotRef && typeof snapshotRef === 'object' && !Array.isArray(snapshotRef)) {
        extra.snapshotRef = { ...snapshotRef };
      }
      if (bindingIdentity && typeof bindingIdentity === 'object' && !Array.isArray(bindingIdentity)) {
        extra.bindingIdentity = { ...bindingIdentity };
      }
      if (intentTracking === true) {
        extra.intentTracking = true;
        extra.intendedOps = [];
        extra.appliedReceipts = [];
      }
      return append({
        key,
        publishId: publishId || `pub-${sha256Text(`${key}:${baselineTreeHash}:${finalTreeHash}:${normalizedOps.length}`).slice(0, 16)}`,
        phase: PUBLISH_PHASES.APPLYING,
        baselineTreeHash: baselineTreeHash || null,
        finalTreeHash: finalTreeHash || null,
        ops: normalizedOps,
        ...extra,
        startedAt: now(),
        completedAt: null,
        receipt: null,
        reason: null,
      });
    },
    recordOpIntent({ key, index = 0, op, relPath, beforeHash = null, afterHash = null, mode = null } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      const previous = latest(key);
      if (!previous || previous.phase !== PUBLISH_PHASES.APPLYING) {
        throw new Error(`journal.recordOpIntent 只能在 applying 状态调用：${key}`);
      }
      const cleanRel = normalizeRel(relPath);
      if (!cleanRel) throw new TypeError(`recordOpIntent 含非法路径：${relPath}`);
      if (!['add', 'modify', 'delete'].includes(op)) throw new TypeError(`recordOpIntent 未知操作：${op}`);
      const prevIntents = Array.isArray(previous.intendedOps) ? previous.intendedOps.slice() : [];
      const entry = { index, op, relPath: cleanRel, beforeHash, afterHash, mode, intendedAt: now() };
      const dupIdx = prevIntents.findIndex((item) => item && item.relPath === cleanRel && item.op === op);
      if (dupIdx >= 0) prevIntents[dupIdx] = entry;
      else prevIntents.push(entry);
      return append({
        ...previous,
        phase: PUBLISH_PHASES.APPLYING,
        intentTracking: true,
        intendedOps: prevIntents,
      });
    },
    recordOpReceipt({ key, index = 0, op, relPath, writtenSha256 = null, mode = null, verified = false } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      const previous = latest(key);
      if (!previous || previous.phase !== PUBLISH_PHASES.APPLYING) {
        throw new Error(`journal.recordOpReceipt 只能在 applying 状态调用：${key}`);
      }
      const cleanRel = normalizeRel(relPath);
      if (!cleanRel) throw new TypeError(`recordOpReceipt 含非法路径：${relPath}`);
      if (!['add', 'modify', 'delete'].includes(op)) throw new TypeError(`recordOpReceipt 未知操作：${op}`);
      const prevReceipts = Array.isArray(previous.appliedReceipts) ? previous.appliedReceipts.slice() : [];
      const entry = { index, op, relPath: cleanRel, writtenSha256, mode, verified: Boolean(verified), appliedAt: now() };
      const dupIdx = prevReceipts.findIndex((item) => item && item.relPath === cleanRel && item.op === op);
      if (dupIdx >= 0) prevReceipts[dupIdx] = entry;
      else prevReceipts.push(entry);
      return append({
        ...previous,
        phase: PUBLISH_PHASES.APPLYING,
        appliedReceipts: prevReceipts,
      });
    },
    complete({ key, receipt = null } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      const previous = latest(key);
      if (!previous) throw new Error(`journal.complete 找不到记录：${key}`);
      if (previous.phase === PUBLISH_PHASES.COMPLETED) return previous;
      return append({ ...previous, phase: PUBLISH_PHASES.COMPLETED, completedAt: now(), receipt });
    },
    markRolledBack({ key, reverted = [], pending = [], externalEdits = [], reason = null } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      const previous = latest(key);
      if (!previous) throw new Error(`journal.markRolledBack 找不到记录：${key}`);
      return append({
        ...previous,
        phase: PUBLISH_PHASES.ROLLED_BACK,
        rolledBackAt: now(),
        reverted,
        pending,
        externalEdits,
        reason,
      });
    },
    abort({ key, reason = null, detail = null } = {}) {
      const keyError = validatePublishKey(key);
      if (keyError) throw codedError(keyError.code, keyError.detail);
      const previous = latest(key);
      if (!previous) throw new Error(`journal.abort 找不到记录：${key}`);
      if (previous.phase === PUBLISH_PHASES.COMPLETED) return previous;
      const next = { ...previous, phase: PUBLISH_PHASES.ABORTED, abortedAt: now(), reason: clipText(reason), detail: clipText(detail) };
      // 锁定记录带一个只属于这一次的 lockId：解锁只认它，不认会撞的 publishId。
      next.lockId = isLockedRecord(next) ? createLockId(key, previous.revision, next.abortedAt) : null;
      return append(next);
    },
    // 绑定级解锁：写一条 scope=binding 的 unlocked 记录，只有它之后的锁定才算数。
    // 走 @binding 这个保留 key，避免污染任何真实发布 key 的 latest()。
    unlock({ actor, reason, cleared = null } = {}) {
      // 校验落在真正写日志的这一层：调用方绕开 unlockBinding 直接摸到 journal 也解不开。
      if (actor !== 'owner') {
        throw codedError(BLOCKER.UNLOCK_FORBIDDEN, `只有 owner 能解锁绑定发布锁，当前 actor=${safeText(actor)}`);
      }
      const reasonError = validateReason(reason);
      if (reasonError) throw codedError(reasonError.code, reasonError.detail);
      const locks = cleared && Array.isArray(cleared.locks) ? cleared.locks : [];
      return append({
        key: BINDING_KEY,
        scope: 'binding',
        phase: PUBLISH_PHASES.UNLOCKED,
        actor,
        reason,
        // 只认 lockId：key/revision/publishId 只留作审计线索，放行判定不依赖它们。
        cleared: {
          locks: locks
            .filter((item) => item && typeof item.lockId === 'string' && item.lockId)
            .map((item) => ({ lockId: item.lockId, key: item.key, revision: Number(item.revision || 0) })),
        },
        publishId: null,
        startedAt: null,
        completedAt: null,
        receipt: null,
      });
    },
  };
}

// 发布日志的哈希对账：只有「当前内容 === 我写入后的哈希」才认作我改的。
// 启用写前意图跟踪（intentTracking:true）的新记录中，没有写前意图的路径仍应等于原状态，差异按外部编辑处理。
function reconcileJournalOps({ record, readCurrent } = {}) {
  const ops = Array.isArray(record && record.ops) ? record.ops : [];
  const trackIntents = Boolean(record && record.intentTracking === true);
  const intendedPaths = new Set(
    trackIntents && Array.isArray(record.intendedOps)
      ? record.intendedOps.map((item) => item && item.relPath).filter(Boolean)
      : []
  );
  const states = [];
  for (const op of ops) {
    const current = readCurrent(op.relPath);
    if (!current || current.error) {
      states.push({ op, state: 'conflict', reason: (current && current.error) || 'READ_FAILED' });
      continue;
    }
    if (trackIntents && !intendedPaths.has(op.relPath)) {
      if (op.op === 'add') {
        if (!current.exists) states.push({ op, state: 'pending' });
        else states.push({ op, state: 'conflict', reason: 'UNINTENDED_PATH_MODIFIED', expected: null, actual: current.sha256 });
        continue;
      }
      if (op.op === 'modify' || op.op === 'delete') {
        if (current.exists && current.sha256 === op.beforeHash) states.push({ op, state: 'pending' });
        else states.push({ op, state: 'conflict', reason: 'UNINTENDED_PATH_MODIFIED', expected: op.beforeHash, actual: current.exists ? current.sha256 : null });
        continue;
      }
      states.push({ op, state: 'conflict', reason: 'UNKNOWN_OP' });
      continue;
    }
    if (op.op === 'add') {
      if (!current.exists) states.push({ op, state: 'pending' });
      else if (current.sha256 === op.afterHash) states.push({ op, state: 'applied' });
      else states.push({ op, state: 'conflict', expected: op.afterHash, actual: current.sha256 });
      continue;
    }
    if (op.op === 'modify') {
      if (!current.exists) states.push({ op, state: 'conflict', reason: 'MISSING', expected: op.afterHash });
      else if (current.sha256 === op.afterHash) states.push({ op, state: 'applied' });
      else if (current.sha256 === op.beforeHash) states.push({ op, state: 'pending' });
      else states.push({ op, state: 'conflict', expected: op.afterHash, actual: current.sha256 });
      continue;
    }
    if (op.op === 'delete') {
      if (!current.exists) states.push({ op, state: 'applied' });
      else if (current.sha256 === op.beforeHash) states.push({ op, state: 'pending' });
      else states.push({ op, state: 'conflict', expected: op.beforeHash, actual: current.sha256 });
      continue;
    }
    states.push({ op, state: 'conflict', reason: 'UNKNOWN_OP' });
  }
  return states;
}

function readBindingFileState(binding, relPath) {
  const r = filesApi.readSafeFile(binding, relPath, { maxBytes: 10 * 1024 * 1024, allowProjectMd: false, encoding: null });
  if (r && r.ok) return { exists: true, sha256: r.sha256, mode: r.mode };
  const code = r && (r.error || r.code);
  if (code === 'NOT_FOUND' || code === 'ENOENT') return { exists: false, sha256: null };
  return { exists: false, sha256: null, error: code || 'READ_FAILED' };
}

// 中断恢复：先对账，再逆序撤掉「确实是我写的」操作。
// 任何一处内容既不是基线也不是我写的 → 判定为外部编辑，锁发布，一个字节都不写。
function resumeInterruptedPublish({ binding, journal, key, baselineSnapshot, requireSnapshot = false } = {}) {
  const keyError = validatePublishKey(key);
  if (keyError) return { ok: false, code: keyError.code, detail: keyError.detail };
  const bindingState = scanBindingState(journal);
  if (bindingState.unsupportedVersion) {
    return {
      ok: false,
      error: BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
      code: BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
      detail: '发布日志缺少格式版本号或版本号不受支持，禁止续撤或迁移，请交老板核对后处理。',
    };
  }
  const record = journal && typeof journal.latest === 'function' ? journal.latest(key) : null;
  if (!record) return { ok: false, error: BLOCKER.NO_JOURNAL, detail: `找不到发布日志：${key}` };
  if (record.phase === PUBLISH_PHASES.COMPLETED) {
    return { ok: true, resumed: false, duplicate: true, receipt: record.receipt, record };
  }
  if (record.phase !== PUBLISH_PHASES.APPLYING) {
    return { ok: false, error: BLOCKER.NOT_RESUMABLE, detail: `发布日志处于 ${record.phase}，不需要续撤。`, record };
  }

  const states = reconcileJournalOps({ record, readCurrent: (relPath) => readBindingFileState(binding, relPath) });
  const conflicts = states.filter((item) => item.state === 'conflict');
  if (conflicts.length > 0) {
    journal.abort({
      key,
      reason: BLOCKER.EXTERNAL_EDIT_CONFLICT,
      detail: '发布中断期间检测到外部编辑，锁定发布，拒绝覆盖。',
    });
    return {
      ok: false,
      locked: true,
      error: BLOCKER.EXTERNAL_EDIT_CONFLICT,
      detail: '发布中断期间真实目录出现外部编辑，无法区分归属，已锁定发布。',
      conflicts: conflicts.map((item) => ({ relPath: item.op.relPath, op: item.op.op, expected: item.expected || null, actual: item.actual || null, reason: item.reason || null })),
      record,
    };
  }

  const appliedOps = states
    .filter((item) => item.state === 'applied')
    .map((item) => ({ op: item.op.op, relPath: item.op.relPath, writtenSha256: item.op.afterHash }));
  const pending = states.filter((item) => item.state === 'pending').map((item) => item.op.relPath);

  const needsSnapshot = appliedOps.length > 0 || requireSnapshot === true;
  if (needsSnapshot) {
    if (!baselineSnapshot || typeof baselineSnapshot !== 'object' || !baselineSnapshot.entries) {
      return {
        ok: false,
        code: 'RESUME_REQUIRED',
        error: 'SNAPSHOT_MISSING',
        detail: '缺少可信基线快照，保持 applying 待核实，禁止凭当前树补拍原始快照。',
        record,
      };
    }
    const integrity = snapshot.verifySnapshotIntegrity(binding, baselineSnapshot);
    if (!integrity.ok) {
      return {
        ok: false,
        code: 'RESUME_REQUIRED',
        error: integrity.error || 'SNAPSHOT_CORRUPT',
        detail: integrity.detail || '基线快照完整性校验失败，保持 applying 待核实。',
        record,
      };
    }
  }

  let rollback = { ok: true, restoredCount: 0, removedCount: 0, verified: true, externalEdits: [] };
  if (appliedOps.length > 0) {
    rollback = snapshot.rollbackPartialPublish(binding, baselineSnapshot, appliedOps, { tolerateUnrelatedChanges: true });
    if (!rollback || rollback.ok !== true) {
      return {
        ok: false,
        code: 'RESUME_REQUIRED',
        error: (rollback && rollback.error) || 'ROLLBACK_FAILED',
        detail: (rollback && rollback.detail) || '逆序撤销失败，保持 applying 待核实。',
        rollback,
        record,
      };
    }
  }

  // R11-I5B2 ④：回执说「已恢复」之前，逐条核对磁盘字节确实回到发布前；
  // 核对不过就如实报失败，绝不把 tolerateUnrelatedChanges 的 ok 当成「字节已复原」。
  const unverifiedOps = [];
  for (const item of appliedOps) {
    if (!item || !item.relPath) continue;
    const before = baselineSnapshot.entries[item.relPath];
    const state = readBindingFileState(binding, item.relPath);
    if (item.op === 'add') {
      if (!(state && state.exists === false)) {
        unverifiedOps.push({ relPath: item.relPath, op: item.op, expected: 'missing', actual: state ? (state.exists ? 'present' : (state.error || 'unknown')) : 'unknown' });
      }
      continue;
    }
    const expectSha = before ? before.sha256 : null;
    if (!expectSha || !state || state.exists !== true || state.sha256 !== expectSha) {
      unverifiedOps.push({ relPath: item.relPath, op: item.op, expected: expectSha, actual: state ? (state.sha256 || state.error || 'unknown') : 'unknown' });
    }
  }
  if (unverifiedOps.length > 0) {
    return {
      ok: false,
      code: 'ROLLBACK_UNVERIFIED',
      error: 'ROLLBACK_UNVERIFIED',
      detail: `撤销回执未核实：${unverifiedOps.length} 处磁盘字节未回到发布前，保持 applying 待核实。`,
      unverifiedOps,
      reverted: appliedOps.map((item) => item.relPath),
      pending,
      rollback,
      record,
    };
  }

  journal.markRolledBack({
    key,
    reverted: appliedOps.map((item) => item.relPath),
    pending,
    externalEdits: (rollback.externalEdits || []).map((item) => (typeof item === 'string' ? item : item && item.relPath)).filter(Boolean),
  });

  return {
    ok: true,
    resumed: true,
    record,
    reverted: appliedOps.map((item) => item.relPath),
    pending,
    untouchedOps: pending,
    externalEdits: rollback.externalEdits || [],
    rollback,
  };
}

// ---------------------------------------------------------------- ⑧ 单飞发布

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// R11-GF P1-3：锁里必须记不可本地化的量——写入侧补 procStartTime，
// 否则读取侧的 pid 复用校验永远拿不到可比对象，只能靠「不用 ps」的 ESRCH 分支，
// 真遇到 pid 复用就完全没有防线。形状不认识时写 null，读取侧据此走 uncertain。
function claimLock(lockPath, now) {
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      const procStartTime = readProcessStartTime(process.pid);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now(), procStartTime }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, lockPath };
  } catch (err) {
    if (err && err.code === 'EEXIST') return { ok: false, code: 'LOCKED' };
    throw err;
  }
}

function releaseLock(claim) {
  if (!claim || !claim.ok) return;
  try { fs.rmSync(claim.lockPath, { force: true }); } catch (_) { /* ignore */ }
}

// 绑定级状态：架构第 6 节要求「锁定该绑定的后续发布」，不是只锁一个 key。
// 解锁只放行它逐条点名过的那几条锁定（key + revision，或 key + publishId）；
// 没被点名的锁定——包括解锁扫描之后、记录落盘之前才写进来的新冲突——一律仍然算锁定。
function lockIdentity(rec) {
  return {
    key: typeof rec.key === 'string' ? rec.key : null,
    revision: Number(rec.revision || 0),
    publishId: rec.publishId || null,
    lockId: typeof rec.lockId === 'string' && rec.lockId ? rec.lockId : null,
  };
}

// 诊断标签：只给人看，绝不参与任何放行判断。
// 数字 42 和字符串 "42" 归一后长得一模一样，拿它当「同一个 key」就等于把两套命名空间合并了（R11-FI P1）。
function diagnosticLabel(rawKey) {
  if (typeof rawKey === 'string') return JSON.stringify(rawKey);
  return safeText(rawKey);
}

function scanBindingState(journal) {
  const records = journal && typeof journal.records === 'function' ? journal.records() : [];
  const versionReport = journal && typeof journal.inspectFormatVersion === 'function'
    ? journal.inspectFormatVersion()
    : {
        valid: records.every((rec) => rec && typeof rec === 'object' && rec.journalFormatVersion === JOURNAL_FORMAT_VERSION),
        unsupported: records
          .filter((rec) => !rec || typeof rec !== 'object' || rec.journalFormatVersion !== JOURNAL_FORMAT_VERSION)
          .map((rec) => ({
            key: rec && Object.prototype.hasOwnProperty.call(rec, 'key') ? rec.key : null,
            phase: (rec && rec.phase) || null,
            journalFormatVersion: rec && Object.prototype.hasOwnProperty.call(rec, 'journalFormatVersion') ? rec.journalFormatVersion : undefined,
          })),
      };
  const unsupportedVersion = !versionReport.valid;
  const unsupportedRecords = Array.isArray(versionReport.unsupported) ? versionReport.unsupported : [];
  const latestByKey = new Map();
  const clearedLockIds = new Set();
  let unlockPos = -1;
  let unlockCount = 0;

  records.forEach((rec, pos) => {
    if (!rec || typeof rec !== 'object' || rec.key === undefined) return;
    latestByKey.set(rec.key, { rec, pos });
    if (rec.scope === 'binding' && rec.phase === PUBLISH_PHASES.UNLOCKED) {
      unlockPos = pos;
      unlockCount += 1;
      const locks = rec.cleared && Array.isArray(rec.cleared.locks) ? rec.cleared.locks : [];
      for (const item of locks) {
        if (item && typeof item.lockId === 'string' && item.lockId) clearedLockIds.add(item.lockId);
      }
    }
  });

  // 只按 lockId 放行。没有 lockId 的历史锁定放不出去（fail-closed），免得旧解锁顺手放过同参数重发的新冲突。
  const isCleared = (rec) => typeof rec.lockId === 'string' && rec.lockId !== '' && clearedLockIds.has(rec.lockId);

  const locked = [];
  const locks = [];
  const unknownLocks = [];
  const applying = [];
  const completed = [];
  const unknownKeys = [];
  for (const [rawKey, item] of latestByKey) {
    // 历史里非字符串 / 空白 key：不认识就当锁定处理（fail-closed），绝不因为「类型不对」把它跳过。
    // 这些记录没有可比的 key：key 一栏留 null，只在 label 里留诊断标签，
    // 免得标签恰好等于某个真 key（数字 42 vs "42"）时被同名过滤顺手放行。
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
      const label = diagnosticLabel(rawKey);
      unknownKeys.push(label);
      locked.push(label);
      const unknownLock = {
        key: null,
        label,
        unknown: true,
        keyType: typeof rawKey === 'string' ? 'blank_string' : rawKey === null ? 'null' : typeof rawKey,
        lockId: typeof item.rec.lockId === 'string' && item.rec.lockId ? item.rec.lockId : null,
        revision: Number(item.rec.revision || 0),
        publishId: item.rec.publishId || null,
      };
      unknownLocks.push(unknownLock);
      locks.push(unknownLock);
      continue;
    }
    const key = rawKey;
    const rec = item.rec;
    if (key === BINDING_KEY) {
      if (rec.scope === 'binding' && (rec.phase === PUBLISH_PHASES.UNLOCKED || rec.phase === 'lock_reclaimed')) {
        continue;
      }
      const label = diagnosticLabel(rawKey);
      unknownKeys.push(label);
      locked.push(label);
      const reservedLock = {
        key: null,
        label,
        unknown: true,
        keyType: 'reserved_binding_key',
        lockId: typeof rec.lockId === 'string' && rec.lockId ? rec.lockId : null,
        revision: Number(rec.revision || 0),
        publishId: rec.publishId || null,
      };
      unknownLocks.push(reservedLock);
      locks.push(reservedLock);
      continue;
    }
    if (rec.phase === PUBLISH_PHASES.APPLYING) {
      applying.push(key);
    } else if (rec.phase === PUBLISH_PHASES.ABORTED && isLockedRecord(rec) && !isCleared(rec)) {
      locked.push(key);
      locks.push(lockIdentity(rec));
    } else if (rec.phase === PUBLISH_PHASES.COMPLETED) {
      completed.push(key);
    }
  }
  locked.sort();
  const lockSortKey = (item) => (item.key == null ? `~${item.label || ''}` : item.key);
  locks.sort((a, b) => {
    const ak = lockSortKey(a);
    const bk = lockSortKey(b);
    if (ak < bk) return -1;
    if (ak > bk) return 1;
    return a.revision - b.revision;
  });
  applying.sort();
  unknownKeys.sort();
  return {
    locked,
    locks,
    unknownLocks,
    applying,
    completed,
    unlockPos,
    unlockCount,
    unlocked: unlockCount > 0,
    unknownKeys,
    unsupportedVersion,
    unsupportedRecords,
  };
}

// 一次发布前要过的两道门：本 key 自己的状态 + 整个绑定的状态。
// 顺序讲究：先查日志格式版本（缺版本或未知版本整绑定拒发布），再报本 key 的精确原因，再报绑定级。
function publishStateBlock(journal, key) {
  const state = scanBindingState(journal);
  if (state.unsupportedVersion) {
    return {
      code: BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
      locked: true,
      phase: null,
      detail: '发布日志缺少格式版本号或版本号不受支持，整个绑定禁止发布，请交老板核对后处理（不自动迁移或删除）。',
    };
  }
  const block = journalBlock(journal.latest(key));
  if (block) return block;

  // 本 key 自己的状态上面已经精确判过（PUBLISH_LOCKED / PUBLISH_ABORTED / RESUME_REQUIRED），
  // 这里只补「别的 key 把绑定弄脏了」的情况，免得绑定级结论盖掉更精确的原因。
  // 未知 key 的历史锁定统一进 otherLocked，且不参与「同名放行」：
  // 它们的展示标签只用于诊断，不是 key —— 拿标签跟当前 key 比一下就放行，正是 R11-FI P1 的洞。
  const unknownLabels = new Set(state.unknownKeys);
  const otherLocked = [
    ...state.unknownKeys,
    ...state.locked.filter((other) => other !== key && !unknownLabels.has(other)),
  ].filter((item, index, arr) => arr.indexOf(item) === index);
  if (otherLocked.length > 0) {
    return {
      code: BLOCKER.BINDING_LOCKED,
      locked: true,
      lockedKeys: otherLocked,
      phase: PUBLISH_PHASES.ABORTED,
      detail: `绑定发布锁未解（${otherLocked.join('、')}），先由 owner 走 unlockBinding，再重新发布。`,
    };
  }
  const otherApplying = state.applying.filter((other) => other !== key);
  if (otherApplying.length > 0) {
    return {
      code: 'RESUME_REQUIRED',
      applyingKeys: otherApplying,
      phase: PUBLISH_PHASES.APPLYING,
      detail: `绑定里还有未对账的中途发布（${otherApplying.join('、')}），先 resumeInterruptedPublish。`,
    };
  }
  return null;
}

// 真正做「扫描 + 追加」的那一步：调用方必须已经握着发布锁，否则扫描和追加之间的新冲突会被漏掉。
// 解锁 = 一次实测：写不出可用的清除凭据、或写完再扫仍然锁着，就绝不报成功。
function applyUnlock({ journal, actor, reason } = {}) {
  const state = scanBindingState(journal);
  if (state.unsupportedVersion) {
    return {
      ok: false,
      code: BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
      detail: '发布日志缺少格式版本号或版本号不受支持，解锁入口拒绝自动迁移或改写日志，请交老板核对后处理。',
    };
  }
  if (state.locks.length === 0) {
    return {
      ok: false,
      code: BLOCKER.NOTHING_TO_UNLOCK,
      detail: '绑定当前没有锁定记录，不需要解锁。',
      applyingKeys: state.applying,
    };
  }

  // 扫描就注定解不开的锁定：未知 key（数字/0/false/null/空串）与没有 lockId 的旧锁定。
  // 解锁只认 lockId，这两类写进去也放不出去，所以既不写日志也不报成功——要求人工迁移。
  const unmigratable = state.locks.filter((item) => item.unknown === true || !item.lockId);
  if (unmigratable.length > 0) {
    const lockedKeys = dedupeStrings(unmigratable.map((item) => (item.label != null ? item.label : item.key)));
    return {
      ok: false,
      code: BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION,
      lockedKeys,
      detail: `绑定里有 ${lockedKeys.length} 条旧锁定解不开（${lockedKeys.join('、')}）：`
        + '它们要么 key 不是合法字符串（数字/布尔/null/空串），要么没有 lockId。'
        + '解锁只认 lockId，写进去也放行不了，需要先人工迁移这些历史记录。',
    };
  }

  let record = null;
  try {
    record = journal.unlock({ actor, reason, cleared: { locks: state.locks } });
  } catch (err) {
    if (err && err.code) return { ok: false, code: err.code, detail: err.message };
    throw err;
  }

  // 写完再实测一次闸门：只核对「我这次点名要清的那几条 lockId」是不是真的解开了。
  // 扫描之后才写进来的新冲突本来就不该被这条解锁放行（那是别的锁，不是这次解锁没生效）。
  const after = scanBindingState(journal);
  const namedLockIds = new Set(state.locks.map((item) => item.lockId).filter(Boolean));
  const stillLocked = dedupeStrings(
    after.locks
      .filter((item) => item.lockId && namedLockIds.has(item.lockId))
      .map((item) => (item.label != null ? item.label : item.key))
  );
  if (stillLocked.length > 0) {
    return {
      ok: false,
      code: BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION,
      lockedKeys: stillLocked,
      record,
      detail: `解锁记录已写入（revision=${record.revision}），但实测点名的那几条锁定仍然锁着（${stillLocked.join('、')}），`
        + '不报成功；请按 lockId 逐条核对后人工迁移。',
    };
  }

  return {
    ok: true,
    record,
    clearedKeys: state.locks.map((item) => (item.key != null ? item.key : item.label)),
    clearedLocks: state.locks,
    unlockRevision: record.revision,
  };
}

// 显式解锁：只有 owner 能解，必须写原因，并在日志里留一条 unlocked 记录（可审计，不可否认）。
// 整个「扫描 → 追加」在发布锁内完成，和 publishOnce 抢的是同一把锁时才真正互斥。
function unlockBinding({ journal, actor = null, reason = null, lockPath = null } = {}) {
  if (!journal || typeof journal.latest !== 'function' || typeof journal.unlock !== 'function') {
    return { ok: false, code: 'INVALID_ARGUMENT', detail: 'unlockBinding 需要 createPublishJournal 造出来的 journal。' };
  }
  if (actor !== 'owner') {
    return { ok: false, code: BLOCKER.UNLOCK_FORBIDDEN, detail: `只有 owner 能解锁绑定发布锁，当前 actor=${safeText(actor)}。` };
  }
  const reasonError = validateReason(reason);
  if (reasonError) return { ok: false, code: reasonError.code, detail: reasonError.detail };
  const lockPathError = validateLockPath(lockPath);
  if (lockPathError) return { ok: false, code: lockPathError.code, detail: lockPathError.detail };

  const claim = claimLock(lockPath, Date.now);
  if (!claim.ok) {
    return { ok: false, code: 'PUBLISH_IN_PROGRESS', detail: '发布锁正被占用，解锁要等这单发布收尾（扫描+追加必须串行）。' };
  }
  try {
    return applyUnlock({ journal, actor, reason });
  } finally {
    releaseLock(claim);
  }
}

// 既有发布记录能不能直接再发一次？只有「没有记录 / 已完成 / 已撤销干净」三种可以。
//   applying（崩溃遗留）→ 必须先 resume 对账续撤，绝不盲目重发；
//   aborted + locked（外部编辑冲突等）→ 该绑定后续发布一律锁死，等老板处理；
//   aborted 其它原因 → 同样要求先把现场收拾干净（换 key 或先 resume），协同器不替调用方猜。
// 把拦截结论原样带回给调用方：code / detail / phase / publishId / locked / lockedKeys / applyingKeys 一个都不能丢。
// 交给 apply 的日志只能是只读视图：能看，不能写。写入口一律留在协调器手里。
function createReadOnlyJournalView(journal) {
  const view = {
    path: journal.path,
    records: () => journal.records(),
    latest: (key) => journal.latest(key),
    ...(typeof journal.inspectFormatVersion === 'function'
      ? { inspectFormatVersion: () => journal.inspectFormatVersion() }
      : {}),
  };
  return Object.freeze(view);
}

function blockResponse(block, record) {
  const out = {
    ok: false,
    published: false,
    code: block.code,
    detail: block.detail || null,
    phase: block.phase || null,
    publishId: block.publishId || null,
  };
  if (block.locked === true) out.locked = true;
  if (block.lockedKeys) out.lockedKeys = block.lockedKeys.slice();
  if (block.applyingKeys) out.applyingKeys = block.applyingKeys.slice();
  if (record !== undefined) out.record = record;
  return out;
}

function journalBlock(record) {
  if (!record) return null;
  switch (record.phase) {
    case PUBLISH_PHASES.COMPLETED:
      return null;
    case PUBLISH_PHASES.ROLLED_BACK:
      return null;
    case PUBLISH_PHASES.APPLYING:
      return {
        code: 'RESUME_REQUIRED',
        detail: '这个 key 上一次发布停在中途（applying），先调 resumeInterruptedPublish 对账续撤，不要重发。',
        phase: record.phase,
        publishId: record.publishId || null,
      };
    case PUBLISH_PHASES.ABORTED:
      if (isLockedRecord(record)) {
        return {
          code: 'PUBLISH_LOCKED',
          detail: '这个 key 已被锁定发布（外部编辑冲突或人工锁），不得重发，等老板处理。',
          phase: record.phase,
          publishId: record.publishId || null,
          locked: true,
        };
      }
      return {
        code: 'PUBLISH_ABORTED',
        detail: `这个 key 上一次发布已中止（${record.reason || '未知原因'}），先 resume 对账或换 key，不要盲目重发。`,
        phase: record.phase,
        publishId: record.publishId || null,
      };
    default:
      return {
        code: 'UNKNOWN_PUBLISH_STATE',
        detail: `发布日志出现未知状态：${record.phase}，拒绝重发。`,
        phase: record.phase || null,
        publishId: record.publishId || null,
      };
  }
}

function isLockedRecord(record) {
  if (!record) return false;
  if (record.locked === true) return true;
  const reason = record.reason == null ? '' : String(record.reason);
  return reason === BLOCKER.EXTERNAL_EDIT_CONFLICT || reason === 'EXTERNAL_EDIT_CONFLICT' || reason === 'LOCKED';
}

// 两个窗同时点发布：独占锁只让一个真正写，另一个等它完成后拿同一张回执。
function createPublishCoordinator({
  journalPath,
  lockPath,
  now = Date.now,
  sleep = defaultSleep,
  waitMs = PUBLISH_WAIT_MS,
  waitIntervalMs = 25,
} = {}) {
  if (!journalPath || !lockPath) throw new TypeError('createPublishCoordinator 需要 journalPath 与 lockPath');
  if (typeof journalPath !== 'string' || typeof lockPath !== 'string') throw new TypeError('createPublishCoordinator 的 journalPath / lockPath 必须是字符串');
  // 纯空白路径不是「路径」：老代码只判真值就放过去，等于给这一单另起一把锁（或一个叫 "   " 的日志文件）。
  // 校验放在构造期，抛的是带 code 的拒绝，不是裸 TypeError。
  for (const [name, value] of [['journalPath', journalPath], ['lockPath', lockPath]]) {
    if (!value.trim()) {
      throw codedError(BLOCKER.LOCK_PATH_REQUIRED, `createPublishCoordinator 的 ${name} 不能是空串或纯空白`);
    }
  }
  if (typeof now !== 'function') throw new TypeError('createPublishCoordinator 的 now 必须是函数');
  if (typeof sleep !== 'function') throw new TypeError('createPublishCoordinator 的 sleep 必须是函数');
  for (const [name, value] of [['waitMs', waitMs], ['waitIntervalMs', waitIntervalMs]]) {
    if (!Number.isFinite(value) || value < 0) throw new TypeError(`createPublishCoordinator 的 ${name} 必须是非负有限数`);
  }
  const journal = createPublishJournal({ journalPath, now });

  function state(key) {
    const rec = journal.latest(key);
    if (!rec) return null;
    return { key, phase: rec.phase, revision: rec.revision, publishId: rec.publishId, treeHash: rec.finalTreeHash, receipt: rec.receipt || null };
  }

  async function waitForCompletion(key) {
    const deadline = now() + waitMs;
    while (now() < deadline) {
      const rec = journal.latest(key);
      if (rec && rec.phase === PUBLISH_PHASES.COMPLETED) return rec;
      await sleep(waitIntervalMs);
    }
    return null;
  }

  async function publishOnce({
    key,
    baselineTreeHash = null,
    finalTreeHash = null,
    ops = [],
    snapshotRef = null,
    bindingIdentity = null,
    intentTracking = false,
    prepare = null,
    apply,
  } = {}) {
    // '@' 前缀是绑定级记录的保留命名空间：拿它当发布 key 能绕开 scanBindingState（扫描跳过 @binding）。
    // 类型同理：数字 key 在扫描里被 typeof 判定跳过，等于同一个绑定有两套命名空间。
    const keyError = validatePublishKey(key);
    if (keyError) return { ok: false, published: false, code: keyError.code, detail: keyError.detail };
    if (typeof apply !== 'function') return { ok: false, code: 'INVALID_ARGUMENT', detail: 'publishOnce 需要 apply 回调。' };

    const lockHeld = () => {
      try { fs.lstatSync(lockPath); return true; } catch (_) { return false; }
    };

    const existing = journal.latest(key);
    const initialState = scanBindingState(journal);
    if (initialState.unsupportedVersion) {
      return blockResponse({
        code: BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
        locked: true,
        phase: null,
        detail: '发布日志缺少格式版本号或版本号不受支持，整个绑定禁止发布，请交老板核对后处理（不自动迁移或删除）。',
      }, existing);
    }

    // 别人正握着锁在发：这是「另一个窗口进行中」，不是崩溃遗留，等它出结果。
    if (existing && existing.phase === PUBLISH_PHASES.APPLYING && lockHeld()) {
      const done = await waitForCompletion(key);
      if (done) return { ok: true, published: false, duplicate: true, receipt: done.receipt, publishId: done.publishId };
      // 等不到结果：可能是别人还在写，也可能是崩溃留下的锁——两种都不许我重发，一律要求先对账。
      return blockResponse({
        code: 'RESUME_REQUIRED',
        detail: '这个 key 上一次发布停在 applying 且没有等到完成结果（可能是崩溃遗留的锁），先调 resumeInterruptedPublish 对账续撤。',
        phase: existing.phase,
        publishId: existing.publishId || null,
      }, existing);
    }
    if (lockHeld()) {
      // 别人握着锁：绑定里若有别的 key 正停在 applying，那很可能是它正在写，等它出结果再判定。
      const state = scanBindingState(journal);
      for (const other of state.applying.slice(0, 8)) {
        if (other === key) continue;
        await waitForCompletion(other);
      }
    }

    const preBlock = publishStateBlock(journal, key);
    if (preBlock) return blockResponse(preBlock, existing);
    if (existing && existing.phase === PUBLISH_PHASES.COMPLETED) {
      return { ok: true, published: false, duplicate: true, receipt: existing.receipt, publishId: existing.publishId };
    }

    const claim = claimLock(lockPath, now);
    if (!claim.ok) {
      const done = await waitForCompletion(key);
      if (done) return { ok: true, published: false, duplicate: true, receipt: done.receipt, publishId: done.publishId };
      return { ok: false, code: 'PUBLISH_IN_PROGRESS', detail: `另一个窗口正在发布，已等 ${waitMs / 1000} 秒未出结果，请稍后重试。`, waitedMs: waitMs };
    }

    try {
      const again = journal.latest(key);
      const postBlock = publishStateBlock(journal, key);
      if (postBlock) return blockResponse(postBlock, again);
      if (again && again.phase === PUBLISH_PHASES.COMPLETED) {
        return { ok: true, published: false, duplicate: true, receipt: again.receipt, publishId: again.publishId };
      }

      let effectiveBaseline = baselineTreeHash;
      let effectiveFinal = finalTreeHash;
      let effectiveOps = ops;
      let effectiveSnapshotRef = snapshotRef;
      let effectiveBindingIdentity = bindingIdentity;
      let effectiveIntentTracking = intentTracking;
      let prepared = null;
      if (typeof prepare === 'function') {
        prepared = await prepare({ key, journal: createReadOnlyJournalView(journal) });
        if (!prepared || prepared.ok !== true) {
          return {
            ok: false,
            published: false,
            code: (prepared && (prepared.code || prepared.error)) || 'PREPARE_FAILED',
            detail: (prepared && prepared.detail) || '发布锁内预备校验失败，真实目录零写入。',
            result: prepared || null,
          };
        }
        if (prepared.noOp === true) {
          return {
            ok: true,
            published: false,
            duplicate: false,
            noOp: true,
            receipt: prepared.receipt || null,
          };
        }
        if (prepared.baselineTreeHash !== undefined) effectiveBaseline = prepared.baselineTreeHash;
        if (prepared.finalTreeHash !== undefined) effectiveFinal = prepared.finalTreeHash;
        if (Array.isArray(prepared.ops)) effectiveOps = prepared.ops;
        if (prepared.snapshotRef !== undefined) effectiveSnapshotRef = prepared.snapshotRef;
        if (prepared.bindingIdentity !== undefined) effectiveBindingIdentity = prepared.bindingIdentity;
        if (prepared.intentTracking !== undefined) effectiveIntentTracking = Boolean(prepared.intentTracking);
      }

      let record = again;
      if (!record || record.phase === PUBLISH_PHASES.ROLLED_BACK) {
        record = journal.begin({
          key,
          baselineTreeHash: effectiveBaseline,
          finalTreeHash: effectiveFinal,
          ops: effectiveOps,
          snapshotRef: effectiveSnapshotRef,
          bindingIdentity: effectiveBindingIdentity,
          intentTracking: effectiveIntentTracking,
        });
      }

      let intentsRecorded = 0;
      const recordIntent = (opInfo) => {
        intentsRecorded += 1;
        return journal.recordOpIntent({ ...opInfo, key });
      };
      const recordReceipt = (receiptInfo) => journal.recordOpReceipt({ ...receiptInfo, key });

      try {
        // 交给 apply 的是只读视图：能读状态、做对账，但摸不到 begin/complete/abort/unlock 这些写入口。
        const result = await apply({
          key,
          journal: createReadOnlyJournalView(journal),
          record,
          prepared,
          recordIntent,
          recordReceipt,
        });
        if (!result || result.ok !== true) {
          const failCode = (result && (result.code || result.error)) || 'PUBLISH_FAILED';
          const isExternalConflict = Boolean(
            result && (failCode === BLOCKER.EXTERNAL_EDIT_CONFLICT || result.locked === true)
          );
          if (isExternalConflict) {
            journal.abort({ key, reason: BLOCKER.EXTERNAL_EDIT_CONFLICT, detail: (result && result.detail) || null });
            return {
              ok: false,
              published: false,
              locked: true,
              code: BLOCKER.EXTERNAL_EDIT_CONFLICT,
              detail: (result && result.detail) || null,
              result,
            };
          }
          const keepApplying = Boolean(
            result && (
              result.keepApplying === true
              || failCode === 'RESUME_REQUIRED'
              || (intentsRecorded > 0 && result.zeroWritesConfirmed !== true && result.rollbackVerified !== true)
            )
          );
          if (keepApplying) {
            return {
              ok: false,
              published: false,
              code: 'RESUME_REQUIRED',
              phase: PUBLISH_PHASES.APPLYING,
              publishId: record.publishId,
              detail: (result && result.detail) || '发布中断且尚未确认全部撤回，保持 applying 等待对账续撤。',
              result,
            };
          }
          journal.abort({ key, reason: (result && (result.error || result.code)) || 'APPLY_FAILED', detail: (result && result.detail) || null });
          return { ok: false, code: failCode, detail: (result && result.detail) || null, result };
        }
        const receipt = result.receipt || { key, publishId: record.publishId, treeHash: effectiveFinal, completedAt: now() };
        const completed = journal.complete({ key, receipt });
        return { ok: true, published: true, duplicate: false, receipt, publishId: completed.publishId };
      } catch (err) {
        if (intentsRecorded > 0) {
          return {
            ok: false,
            published: false,
            code: 'RESUME_REQUIRED',
            phase: PUBLISH_PHASES.APPLYING,
            publishId: record.publishId,
            detail: (err && err.message) || String(err),
          };
        }
        journal.abort({ key, reason: 'APPLY_THREW', detail: (err && err.message) || String(err) });
        return { ok: false, code: 'PUBLISH_FAILED', detail: (err && err.message) || String(err) };
      }
    } finally {
      releaseLock(claim);
    }
  }

  // 解锁必须在同一把发布锁里做：扫描与追加之间不许插进新冲突（R11-FGR P1-2）。
  async function unlock({ actor = null, reason = null } = {}) {
    const claim = claimLock(lockPath, now);
    if (!claim.ok) {
      return { ok: false, code: 'PUBLISH_IN_PROGRESS', detail: '发布锁被占用，解锁需等当前发布结束。' };
    }
    try {
      return applyUnlock({ journal, actor, reason });
    } finally {
      releaseLock(claim);
    }
  }

  return { journal, state, publishOnce, waitForCompletion, unlock };
}

module.exports = {
  INTEGRATION_VERSION,
  JOURNAL_FORMAT_VERSION,
  PUBLISH_WAIT_MS,
  PUBLISH_PHASES,
  BLOCKER,
  planMerge,
  checkBaselineHashes,
  verifyCandidateContent,
  createCompositeTree,
  applyCandidateToComposite,
  consumeCandidateLease,
  mergeCandidates,
  evaluateReleaseGate,
  computeRollbackGroup,
  createPublishJournal,
  reconcileJournalOps,
  resumeInterruptedPublish,
  createPublishCoordinator,
  journalBlock,
  isLockedRecord,
  scanBindingState,
  publishStateBlock,
  unlockBinding,
  applyUnlock,
  isReservedKey,
  createReadOnlyJournalView,
  claimLock,
  releaseLock,
  validatePublishKey,
  validateLockPath,
  validateReason,
  BINDING_KEY,
  sha256Buffer,
  sha256Text,
  isHash,
  normalizeRel,
};
