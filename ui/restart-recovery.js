'use strict';
// X5 ①：App 启动时扫描各项目未完成任务（role-recovery.reconcileOnRestart + 副本里的 .my-agent-resume.json），
// 输出统一的结构化重启恢复条目，供项目主群弹「上次没做完：…，已花 ¥A。接着做 / 先不管」卡。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const RESUME_FILE_NAME = '.my-agent-resume.json';
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release']);
const MAX_SCAN_DEPTH = 3;
const MAX_RESUME_FILES_PER_SPACE = 8;

function isPlainRecord(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return path.resolve(p);
  }
}

function readJsonFileSafe(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 2 * 1024 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isPlainRecord(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isValidResumePayload(obj) {
  if (!isPlainRecord(obj)) return false;
  return Boolean(
    obj.version ||
    typeof obj.taskTitle === 'string' ||
    typeof obj.taskGoal === 'string' ||
    Array.isArray(obj.done) ||
    Array.isArray(obj.remaining) ||
    isPlainRecord(obj.spent)
  );
}

/**
 * 在指定目录内有限深度扫描 .my-agent-resume.json（跳过 node_modules / .git / 符号链接，绝不读 .env）。
 */
function scanResumeFilesInDir(rootDir, maxDepth = MAX_SCAN_DEPTH, seenRealPaths = new Set()) {
  const found = [];
  if (typeof rootDir !== 'string' || !rootDir.trim()) return found;
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (_) {
    return found;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return found;

  const walk = (dir, depth) => {
    if (found.length >= MAX_RESUME_FILES_PER_SPACE) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (found.length >= MAX_RESUME_FILES_PER_SPACE) return;
      if (!ent || !ent.name) continue;
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === RESUME_FILE_NAME) {
        const real = safeRealpath(fullPath);
        if (seenRealPaths.has(real)) continue;
        const parsed = readJsonFileSafe(fullPath);
        if (isValidResumePayload(parsed)) {
          seenRealPaths.add(real);
          found.push({
            resumeFilePath: real,
            sandboxDir: path.dirname(real),
            resume: parsed,
          });
        }
        continue;
      }
      if (ent.isDirectory() && depth < maxDepth) {
        if (IGNORED_SCAN_DIRS.has(ent.name)) continue;
        walk(fullPath, depth + 1);
      }
    }
  };

  walk(rootDir, 0);
  return found;
}

/**
 * 对候选 role-recovery 持久化文件运行 role-recovery.createRecoveryStore({ storePath }).reconcileOnRestart()。
 */
function reconcileProjectRecoveryStores(storePaths = [], createRecoveryStoreFn = null) {
  const fn = typeof createRecoveryStoreFn === 'function' ? createRecoveryStoreFn : null;
  if (!fn) return [];
  const results = [];
  const seen = new Set();
  for (const rawPath of Array.isArray(storePaths) ? storePaths : []) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    let st;
    try {
      st = fs.lstatSync(rawPath);
    } catch (_) {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const real = safeRealpath(rawPath);
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      const store = fn({ storePath: real });
      if (!store || typeof store.reconcileOnRestart !== 'function') continue;
      const rec = store.reconcileOnRestart();
      if (!rec) continue;
      const inFlightCalls = Array.isArray(rec.inFlightCalls) ? rec.inFlightCalls : [];
      const issueCount = Number(rec.issueCount) || 0;
      const hasUnfinished = Boolean(rec.halt || inFlightCalls.length > 0 || issueCount > 0);
      if (hasUnfinished) {
        results.push({
          storePath: real,
          ok: Boolean(rec.ok),
          halt: Boolean(rec.halt),
          error: rec.error || null,
          inFlightCalls,
          issueCount,
          revisedIssues: Array.isArray(rec.revisedIssues) ? rec.revisedIssues.slice() : [],
        });
      }
    } catch (_) { /* 单个存储读取异常不阻断其他项目扫描 */ }
  }
  return results;
}

function stableRecoveryId(spaceId, seed) {
  const hash = crypto.createHash('sha1').update(`${spaceId}:${seed}`).digest('hex').slice(0, 12);
  return `restart-rec-${spaceId}-${hash}`;
}

/**
 * 扫描所有活跃项目空间的未完成任务（role-recovery.reconcileOnRestart + 副本里的 .my-agent-resume.json）。
 */
function scanUnfinishedTasksOnRestart({
  spaces = [],
  userDataDir = '',
  sandboxAppDataRoot = '',
  createRecoveryStore = null,
  extraSandboxRootsBySpace = null,
} = {}) {
  const bySpace = new Map();
  const list = Array.isArray(spaces) ? spaces : [];

  for (const sp of list) {
    if (!sp || sp.isCasual || sp.archived || sp.isArchived) continue;
    const spaceId = String(sp.spaceId || '').trim();
    if (!spaceId) continue;
    const spaceName = String(sp.name || '未命名项目').trim();
    const projectRealPath = sp.binding && typeof sp.binding.realPath === 'string' && sp.binding.realPath.trim()
      ? sp.binding.realPath.trim()
      : '';

    const recoveryStoreCandidates = [];
    if (projectRealPath) {
      recoveryStoreCandidates.push(
        path.join(projectRealPath, '.my-agent', 'role-recovery.json'),
        path.join(projectRealPath, '.my-agent', 'recovery.json')
      );
    }
    if (userDataDir) {
      recoveryStoreCandidates.push(
        path.join(userDataDir, 'spaces', spaceId, 'role-recovery.json'),
        path.join(userDataDir, 'role-recovery', `${spaceId}.json`)
      );
    }

    const reconcileFindings = reconcileProjectRecoveryStores(recoveryStoreCandidates, createRecoveryStore);
    const totalInFlight = reconcileFindings.reduce((acc, r) => acc + (r.inFlightCalls ? r.inFlightCalls.length : 0), 0);
    const totalIssues = reconcileFindings.reduce((acc, r) => acc + (Number(r.issueCount) || 0), 0);
    const anyHalt = reconcileFindings.some((r) => r.halt);
    const reconcileSummary = reconcileFindings.length > 0
      ? {
          findingsCount: reconcileFindings.length,
          inFlightCount: totalInFlight,
          issueCount: totalIssues,
          halt: anyHalt,
          findings: reconcileFindings,
        }
      : null;

    const sandboxCandidates = [];
    if (projectRealPath) {
      sandboxCandidates.push(
        path.join(projectRealPath, '.my-agent', 'sandboxes'),
        path.join(projectRealPath, '.my-agent-sandboxes'),
        path.join(projectRealPath, '.my-agent'),
        projectRealPath
      );
    }
    if (userDataDir) {
      sandboxCandidates.push(
        path.join(userDataDir, 'sandboxes', spaceId),
        path.join(userDataDir, 'spaces', spaceId)
      );
    }
    if (sandboxAppDataRoot) {
      sandboxCandidates.push(path.join(sandboxAppDataRoot, spaceId));
    }
    const extraRoots = extraSandboxRootsBySpace && extraSandboxRootsBySpace[spaceId];
    if (Array.isArray(extraRoots)) {
      for (const r of extraRoots) {
        if (typeof r === 'string' && r.trim()) sandboxCandidates.push(r.trim());
      }
    }

    const seenResumePaths = new Set();
    const resumeEntries = [];
    for (const dir of sandboxCandidates) {
      const hits = scanResumeFilesInDir(dir, MAX_SCAN_DEPTH, seenResumePaths);
      for (const h of hits) resumeEntries.push(h);
    }

    const items = [];
    for (const entry of resumeEntries) {
      const r = entry.resume;
      const spentYuan = Number(r && r.spent && r.spent.yuan) || 0;
      const rawBudget = Number(r && (r.budgetYuan || r.taskBudgetYuan));
      const budgetYuan = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : spentYuan;
      const taskTitle = String((r && (r.taskTitle || r.taskGoal)) || '未完成的项目任务').trim();
      items.push({
        id: stableRecoveryId(spaceId, entry.resumeFilePath),
        type: 'restart_recovery',
        spaceId,
        spaceName,
        actorId: 'leader',
        role: '项目经理',
        taskId: (r && typeof r.taskId === 'string' && r.taskId) || null,
        runId: (r && typeof r.runId === 'string' && r.runId) || null,
        taskTitle,
        spentYuan,
        budgetYuan,
        done: Array.isArray(r && r.done) ? r.done.slice() : [],
        remaining: Array.isArray(r && r.remaining) ? r.remaining.slice() : [],
        filesChanged: Array.isArray(r && r.filesChanged) ? r.filesChanged.slice() : [],
        stopCode: (r && r.stopCode) || null,
        stopDetail: (r && r.stopDetail) || '',
        stoppedAt: (r && r.stoppedAt) || null,
        resume: r,
        resumeFilePath: entry.resumeFilePath,
        sandboxDir: entry.sandboxDir,
        reconcile: reconcileSummary,
        resumable: true,
      });
    }

    // 即使副本里没有 .my-agent-resume.json，只要 role-recovery.reconcileOnRestart 扫出未结算调用/未完成问题，也弹重启恢复卡
    if (items.length === 0 && reconcileSummary) {
      const descParts = [];
      if (totalInFlight > 0) descParts.push(`有 ${totalInFlight} 次 AI 调用的费用还没算完`);
      if (totalIssues > 0) descParts.push(`${totalIssues} 个待恢复问题`);
      if (anyHalt) descParts.push('费用还需要核对');
      items.push({
        id: stableRecoveryId(spaceId, `reconcile:${totalInFlight}:${totalIssues}:${anyHalt ? 1 : 0}`),
        type: 'restart_recovery',
        spaceId,
        spaceName,
        actorId: 'leader',
        role: '项目经理',
        taskId: null,
        runId: null,
        taskTitle: descParts.join('、') || '上次运行中断',
        spentYuan: 0,
        budgetYuan: 0,
        done: [],
        remaining: descParts,
        filesChanged: [],
        stopCode: anyHalt ? 'RECOVERY_STORE_CORRUPT' : 'RESTART_INTERRUPTED',
        stopDetail: '',
        stoppedAt: null,
        resume: null,
        resumeFilePath: null,
        sandboxDir: null,
        reconcile: reconcileSummary,
        resumable: false,
      });
    }

    if (items.length > 0) {
      bySpace.set(spaceId, items);
    }
  }

  return bySpace;
}

module.exports = {
  RESUME_FILE_NAME,
  scanResumeFilesInDir,
  reconcileProjectRecoveryStores,
  scanUnfinishedTasksOnRestart,
};
