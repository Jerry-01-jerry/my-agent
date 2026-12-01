'use strict';
// R11-I3 生产发布执行器、发布前快照验真与逐绑定启动续撤宿主。
//
// 职责：
// ① 生产发布执行器（executeProductionPublish / createProductionPublishExecutor）：
//    - 保持「项目运行锁 → 绑定发布锁」顺序；
//    - 锁内复验绑定、准入、冻结暂存、同树证据与操作清单；
//    - 发布前生成真实基线快照并逐项验原字节，分别存储快照口径 treeHash 与 F 口径基线散列；
//    - 写前先登记意图（fsync），写前核对当下旧哈希并交给 writeSafeFileAtomic / deleteSafeFile；
//    - 写后核对目标内容与模式并持久化回执，全部完成后独立重扫真实目录校验最终树散列，再由协调器结案；
//    - 空差异无变更结案，不构造空日志；纯 chmod 差异由 describePublishOperations / publishFrozenToBinding 拒为 PUBLISH_DIFF_MISMATCH。
// ② 逐绑定启动扫描与按发布键续撤（recoverBindingPublish / createBindingRecoveryHost）：
//    - 枚举所有已知绑定（含非当前群与已归档群），按物理身份去重，孤立日志留待老板核对；
//    - 扫描完成前各绑定处于 RECOVERY_PENDING，阻挡写入口；
//    - 坏绑定（BINDING_MISSING / BINDING_CHANGED）不阻塞其他健康绑定；
//    - 回收死进程锁后必须重新取得同一绑定锁并重扫，按发布键加载并校验真实基线快照后再续撤；
//    - 缺/坏快照保持 applying + RESUME_REQUIRED，绝不凭当前树补拍原始快照；
//    - 恢复旧事务不受「允许发起新 R11」开关阻挡，也不赋予新运行准入。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const candidateGate = require('./candidate-gate');
const filesApi = require('./files');
const snapshotMod = require('./snapshot');
const {
  INTEGRATION_VERSION,
  JOURNAL_FORMAT_VERSION,
  BINDING_KEY,
  BLOCKER,
  PUBLISH_PHASES,
  createPublishJournal,
  resumeInterruptedPublish,
  scanBindingState,
  claimLock,
  releaseLock,
} = require('./role-integration');
const {
  bindingPublishPaths,
  defaultProbeLockOwner,
  validateMergeReceipt,
} = require('./role-run');
const { verifyFrozenStaging } = require('../workers/sandbox/launcher');
const {
  publishFrozenToBinding,
  describePublishOperations,
} = require('../workers/qoder-writer');

function fail(code, detail, extra = {}) {
  return { ok: false, code, error: code, detail, ...extra };
}

function bindingPhysicalKey(binding) {
  if (!binding || typeof binding !== 'object') return null;
  if (Number.isSafeInteger(binding.dev) && Number.isSafeInteger(binding.ino)) {
    return `${binding.dev}:${binding.ino}`;
  }
  if (typeof binding.projectId === 'string' && binding.projectId.trim()) {
    return `proj:${binding.projectId.trim()}`;
  }
  if (typeof binding.realPath === 'string' && binding.realPath.trim()) {
    return `path:${binding.realPath.trim()}`;
  }
  return null;
}

function opsMatchMergeCard(describedOps, cardOps) {
  if (!Array.isArray(describedOps) || !Array.isArray(cardOps)) return false;
  if (describedOps.length !== cardOps.length) return false;
  for (let i = 0; i < describedOps.length; i += 1) {
    const a = describedOps[i];
    const b = cardOps[i];
    if (!a || !b) return false;
    if (a.op !== b.op || a.relPath !== b.relPath) return false;
    if ((a.beforeHash ?? null) !== (b.beforeHash ?? null)) return false;
    if ((a.afterHash ?? null) !== (b.afterHash ?? null)) return false;
  }
  return true;
}

/**
 * 将已验证的 R11 合并确认卡与老板合并回执适配为 publishFrozenToBinding 所需的 ownerApproval 结构。
 */
function buildOwnerApprovalFromMergeReceipt({
  mergeCard,
  mergeReceipt,
  baselineSnapshot,
  frozen,
  gateResult,
  now = Date.now,
} = {}) {
  const approvedKeys = new Set(
    Array.isArray(mergeReceipt && mergeReceipt.approvedSensitiveOps)
      ? mergeReceipt.approvedSensitiveOps
      : []
  );
  const frozenByRel = new Map(
    (Array.isArray(frozen && frozen.files) ? frozen.files : []).map((f) => [f.relPath, f])
  );
  const movedFiles = Array.isArray(gateResult && gateResult.movedFiles) ? gateResult.movedFiles : [];
  const deletedFiles = Array.isArray(gateResult && gateResult.deletedFiles)
    ? gateResult.deletedFiles
    : (Array.isArray(gateResult && gateResult.diff && gateResult.diff.deleted) ? gateResult.diff.deleted : []);
  const sensitiveOps = Array.isArray(mergeCard && mergeCard.sensitiveOps) ? mergeCard.sensitiveOps : [];

  const isKeyApproved = (opObj, fallbackPath) => {
    if (opObj && typeof opObj.id === 'string' && approvedKeys.has(opObj.id)) return true;
    if (opObj && typeof opObj.path === 'string' && approvedKeys.has(opObj.path)) return true;
    if (fallbackPath && approvedKeys.has(fallbackPath)) return true;
    return false;
  };

  const approvedMoves = [];
  const moveFromSet = new Set();
  for (const m of movedFiles) {
    if (!m || typeof m.from !== 'string' || typeof m.to !== 'string') continue;
    const matchCardOp = sensitiveOps.find(
      (s) => s && typeof s === 'object' && (s.from === m.from || s.path === m.from || s.id === `move:${m.from}->${m.to}`)
    );
    const moveApproved = sensitiveOps.length === 0
      ? true
      : (isKeyApproved(matchCardOp, m.from) || approvedKeys.has(`move:${m.from}->${m.to}`));
    if (!moveApproved) continue;
    const snapEntry = baselineSnapshot && baselineSnapshot.entries ? baselineSnapshot.entries[m.from] : null;
    const frozenEntry = frozenByRel.get(m.to);
    approvedMoves.push({
      from: m.from,
      to: m.to,
      beforeHash: m.beforeHash || (snapEntry ? snapEntry.sha256 : null),
      afterHash: m.afterHash || (frozenEntry ? frozenEntry.sha256 : null),
    });
    moveFromSet.add(m.from);
  }

  const approvedDeletes = [];
  for (const relPath of deletedFiles) {
    if (moveFromSet.has(relPath)) continue;
    const matchCardOp = sensitiveOps.find(
      (s) => s && typeof s === 'object' && (s.path === relPath || s.id === `delete:${relPath}`)
    );
    const delApproved = sensitiveOps.length === 0
      ? true
      : (isKeyApproved(matchCardOp, relPath) || approvedKeys.has(`delete:${relPath}`));
    if (!delApproved) continue;
    const snapEntry = baselineSnapshot && baselineSnapshot.entries ? baselineSnapshot.entries[relPath] : null;
    approvedDeletes.push({
      path: relPath,
      beforeHash: snapEntry ? snapEntry.sha256 : null,
    });
  }

  return {
    approved: Boolean(mergeReceipt && mergeReceipt.approved === true && mergeReceipt.actor === 'owner'),
    candidateTreeHash: mergeCard ? mergeCard.finalTreeHash : null,
    baselineTreeHash: baselineSnapshot ? baselineSnapshot.treeHash : null,
    baselineCandidateTreeHash: mergeCard ? mergeCard.baselineTreeHash : null,
    approvedDeletes,
    approvedMoves,
    ...(Number.isFinite(mergeReceipt && mergeReceipt.expiresAt) ? { expiresAt: mergeReceipt.expiresAt } : {}),
    approvedAt: (mergeReceipt && mergeReceipt.approvedAt) || now(),
  };
}

/**
 * 生产合并发布执行器：
 * 保持「项目运行锁 → 绑定发布锁」顺序，锁内拍照验真、落意图、安全写盘、写后核对、独立整树实算并产出唯一回执。
 */
async function executeProductionPublish({
  binding,
  coordinator,
  mergeCard,
  mergeReceipt,
  frozen,
  gateResult,
  releaseEvidence = null,
  backupBaseDir,
  runId = 'role-pub',
  round = 1,
  lockManager = null,
  holdProjectLock = true,
  admissionCheck = null,
  now = Date.now,
  onBeforeOp = null,
  onAfterOp = null,
} = {}) {
  const receiptCheck = validateMergeReceipt({ mergeCard, mergeReceipt });
  if (!receiptCheck.ok) {
    return { ...receiptCheck, published: false };
  }
  if (!binding || typeof binding.realPath !== 'string') {
    return fail('INVALID_BINDING', '缺少有效项目绑定，拒绝发布。', { published: false });
  }
  if (!coordinator || typeof coordinator.publishOnce !== 'function') {
    return fail('COORDINATOR_REQUIRED', '缺少绑定发布协调器，拒绝发布。', { published: false });
  }
  if (!frozen || !gateResult) {
    return fail('APPLY_REQUIRED', '缺少私有冻结暂存或闸门材料，拒绝发布。', { published: false });
  }
  if (typeof backupBaseDir !== 'string' || !backupBaseDir.trim()) {
    return fail('BACKUP_DIR_REQUIRED', '缺少宿主快照备份根目录，拒绝发布。', { published: false });
  }

  // 空差异：直接在宿主无变更结案，禁止构造空日志发布
  if (Array.isArray(mergeCard.ops) && mergeCard.ops.length === 0) {
    return {
      ok: true,
      published: false,
      duplicate: false,
      noOp: true,
      receipt: {
        receiptId: `rcpt-noop-${mergeCard.mergeCardId}-v${mergeCard.mergeCardVersion}`,
        key: mergeCard.publishKey,
        baselineTreeHash: mergeCard.baselineTreeHash,
        finalTreeHash: mergeCard.finalTreeHash,
        noOp: true,
        writtenCount: 0,
        deletedCount: 0,
        completedAt: now(),
      },
    };
  }

  let projectLock = null;
  if (lockManager && holdProjectLock) {
    projectLock = lockManager.acquire(binding, { owner: mergeCard.publishKey, kind: 'run' });
    if (!projectLock.ok) {
      const lockErr = projectLock.error || 'PROJECT_LOCKED';
      if (lockErr === 'PROJECT_LOCKED') {
        // R11-I4（I3FR ②）：日志格式不受支持时，本窗既不等待也不回执。
        // 原来的 journalValid() 把「格式不认」当成「日志不可信 → 跳过 duplicate 判定」，
        // 结果是返回裸 PROJECT_LOCKED；界面据此只能显示「项目被占用」，看不出真实原因是
        // 日志版本不认、更不知道不能等。这里必须先于任何等待判定，原样交老板处理。
        const format = coordinator.journal && typeof coordinator.journal.inspectFormatVersion === 'function'
          ? coordinator.journal.inspectFormatVersion()
          : null;
        if (format && format.valid === false) {
          return fail(
            BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
            '绑定发布日志含不受支持的格式版本，本窗不再等待另一窗回执，请老板核对日志后手工处理（不自动迁移或删除）。',
            {
              published: false,
              waited: false,
              unsupportedRecords: Array.isArray(format.unsupported) ? format.unsupported.slice(0, 8) : [],
            }
          );
        }
        const journalValid = () => (
          !coordinator.journal
          || typeof coordinator.journal.inspectFormatVersion !== 'function'
          || coordinator.journal.inspectFormatVersion().valid
        );
        if (journalValid()) {
          let done = coordinator.journal && typeof coordinator.journal.latest === 'function'
            ? coordinator.journal.latest(mergeCard.publishKey)
            : null;
          if ((!done || done.phase !== PUBLISH_PHASES.COMPLETED) && typeof coordinator.waitForCompletion === 'function') {
            done = await coordinator.waitForCompletion(mergeCard.publishKey);
          }
          if ((!done || done.phase !== PUBLISH_PHASES.COMPLETED)
            && coordinator.journal && typeof coordinator.journal.latest === 'function') {
            done = coordinator.journal.latest(mergeCard.publishKey);
          }
          if (done && done.phase === PUBLISH_PHASES.COMPLETED && journalValid()) {
            return {
              ok: true,
              published: false,
              duplicate: true,
              receipt: done.receipt,
              publishId: done.publishId,
            };
          }
        }
      }
      return fail(lockErr, projectLock.detail || '无法取得项目运行锁。', {
        published: false,
      });
    }
  }

  try {
    return await coordinator.publishOnce({
      key: mergeCard.publishKey,
      baselineTreeHash: mergeCard.baselineTreeHash,
      finalTreeHash: mergeCard.finalTreeHash,
      ops: mergeCard.ops,
      intentTracking: true,
      prepare: async () => {
        // 1) 锁内复验绑定与准入
        const reval = filesApi.revalidateBinding(binding);
        if (!reval.ok) return { ...reval, code: reval.error };
        if (typeof admissionCheck === 'function') {
          const adm = await admissionCheck();
          if (!adm || adm.ok !== true) {
            return fail((adm && (adm.code || adm.error)) || 'ADMISSION_FAILED', (adm && adm.detail) || '发布前准入复验失败。');
          }
        }
        // 2) 锁内复验同树证据与冻结暂存
        if (releaseEvidence && releaseEvidence.releaseEligible !== true) {
          return fail('RELEASE_NOT_ALLOWED', '同树发布证据未通过，拒绝发布。');
        }
        if (gateResult.releaseAllowed !== true) {
          return fail('RELEASE_NOT_ALLOWED', '发布闸门未放行，拒绝发布。');
        }
        const frozenCheck = verifyFrozenStaging(frozen);
        if (!frozenCheck.ok) {
          return fail('FROZEN_STAGING_TAMPERED', `冻结暂存复验失败：${frozenCheck.reason}`);
        }
        if (frozenCheck.treeHash !== mergeCard.finalTreeHash) {
          return fail('MERGE_RECEIPT_TREE_MISMATCH', '冻结暂存树散列与合并确认卡不一致，拒绝发布。');
        }

        // 3) 锁内生成发布前真实快照并逐项验原字节
        const snapRes = snapshotMod.createSnapshot(binding, {
          backupBaseDir,
          runId,
          round,
          tag: 'role-publish',
        });
        if (!snapRes.ok) {
          return fail(snapRes.error || 'BACKUP_IO_ERROR', snapRes.detail || '创建发布前基线快照失败。');
        }
        const baselineSnapshot = snapRes.snapshot;
        const integrity = snapshotMod.verifySnapshotIntegrity(binding, baselineSnapshot);
        if (!integrity.ok) {
          return fail(integrity.error || 'SNAPSHOT_CORRUPT', integrity.detail || '发布前基线快照完整性校验失败。');
        }

        // 4) 分别校验快照自身 treeHash 与 F 口径基线散列
        const baselineCandidateTreeHash = candidateGate.computeCandidateTreeHashFromEntries(baselineSnapshot.entries);
        if (mergeCard.baselineTreeHash && baselineCandidateTreeHash !== mergeCard.baselineTreeHash) {
          return fail(
            'CONCURRENT_WORKSPACE_EDIT',
            '锁内复验发现真实项目目录已偏离合并卡基线，真实目录零写入，已中止发布。',
            { expectedBaselineTreeHash: mergeCard.baselineTreeHash, actualBaselineTreeHash: baselineCandidateTreeHash }
          );
        }

        // 5) 锁内重算发布操作清单（含纯 chmod 拒绝）并与合并卡逐项比对
        const described = describePublishOperations({ frozen, baselineSnapshot, gateResult });
        if (!described.ok) {
          return fail(described.error || 'PUBLISH_DIFF_MISMATCH', described.detail || '重算发布操作清单失败。');
        }
        if (described.ops.length === 0) {
          return {
            ok: true,
            noOp: true,
            receipt: {
              receiptId: `rcpt-noop-${mergeCard.mergeCardId}-v${mergeCard.mergeCardVersion}`,
              key: mergeCard.publishKey,
              baselineTreeHash: baselineCandidateTreeHash,
              finalTreeHash: mergeCard.finalTreeHash,
              noOp: true,
              writtenCount: 0,
              deletedCount: 0,
              completedAt: now(),
            },
          };
        }
        if (!opsMatchMergeCard(described.ops, mergeCard.ops)) {
          return fail('PUBLISH_DIFF_MISMATCH', '锁内重算的操作清单与合并确认卡不一致，拒绝发布。');
        }

        const bindingIdentity = {
          spaceId: mergeCard.spaceId ?? binding.spaceId ?? null,
          projectId: binding.projectId || null,
          realPath: binding.realPath,
          dev: binding.dev ?? null,
          ino: binding.ino ?? null,
          bindingEpoch: mergeCard.bindingEpoch ?? binding.bindingEpoch ?? null,
        };
        const snapshotRef = {
          snapshotId: baselineSnapshot.snapshotId,
          runId: baselineSnapshot.runId,
          round: baselineSnapshot.round,
          projectId: baselineSnapshot.projectId,
          realPath: baselineSnapshot.realPath,
          dev: binding.dev ?? null,
          ino: binding.ino ?? null,
          bindingEpoch: bindingIdentity.bindingEpoch,
          publishKey: mergeCard.publishKey,
          snapshotTreeHash: baselineSnapshot.treeHash,
          baselineCandidateTreeHash,
        };

        return {
          ok: true,
          baselineTreeHash: baselineCandidateTreeHash,
          finalTreeHash: mergeCard.finalTreeHash,
          ops: described.ops,
          snapshotRef,
          bindingIdentity,
          intentTracking: true,
          snapshot: baselineSnapshot,
          described,
        };
      },
      apply: async ({ key, record, prepared, recordIntent, recordReceipt }) => {
        const baselineSnapshot = prepared.snapshot;
        const ownerApproval = buildOwnerApprovalFromMergeReceipt({
          mergeCard,
          mergeReceipt: { ...mergeReceipt, approvedSensitiveOps: receiptCheck.approvedSensitiveOps },
          baselineSnapshot,
          frozen,
          gateResult,
          now,
        });

        const pubRes = publishFrozenToBinding({
          binding,
          baselineSnapshot,
          frozen,
          gateResult,
          ownerApproval,
          requireSensitiveApproval: true,
          disableAutoRollback: true,
          now,
          onBeforeApply: (step) => {
            // 写前实时复核当下旧哈希（防锁内并发外部编辑）
            const cur = filesApi.readSafeFile(binding, step.relPath, {
              maxBytes: 50 * 1024 * 1024,
              allowProjectMd: false,
              encoding: null,
            });
            if (step.op === 'add') {
              if (cur.ok || cur.error !== 'NOT_FOUND') {
                const err = new Error(`写前核对发现目标已存在：${step.relPath}`);
                err.code = 'CONCURRENT_WORKSPACE_EDIT';
                throw err;
              }
            } else if (!cur.ok || cur.sha256 !== step.beforeHash) {
              const err = new Error(`写前核对发现旧哈希已变化：${step.relPath}`);
              err.code = 'CONCURRENT_WORKSPACE_EDIT';
              throw err;
            }
            // 先持久化写前意图（fsync），再允许写盘
            recordIntent(step);
            if (typeof onBeforeOp === 'function') {
              onBeforeOp(step);
            }
          },
          onAfterApply: (receiptItem) => {
            recordReceipt(receiptItem);
            if (typeof onAfterOp === 'function') {
              onAfterOp(receiptItem);
            }
          },
        });

        if (!pubRes.ok) {
          return {
            ok: false,
            code: pubRes.error || 'PUBLISH_FAILED',
            error: pubRes.error || 'PUBLISH_FAILED',
            detail: pubRes.detail || '发布写入未完成。',
            keepApplying: Boolean(pubRes.keepApplying),
            zeroWritesConfirmed: Boolean(pubRes.zeroWritesConfirmed),
            rollbackVerified: Boolean(pubRes.rollbackVerified),
            appliedOps: pubRes.appliedOps || [],
            opReceipts: pubRes.opReceipts || [],
          };
        }

        // 写后独立重扫真实目录，绝不把冻结暂存散列当作真实目录后置扫描
        const postWalk = candidateGate.walkTree(binding.realPath);
        if (postWalk.truncated || postWalk.symlinks.length > 0 || postWalk.hardlinks.length > 0) {
          return {
            ok: false,
            code: 'RESUME_REQUIRED',
            keepApplying: true,
            detail: '发布后真实目录整树扫描不完整，保持 applying 等待对账。',
          };
        }
        // R11-HV2F2 ⑤：PROJECT.md 由负责人/宿主自己维护，发布既不写它也不该把它算进最终树；
        // 合并卡、闸门、快照三处都已经排除它，这里同样排除，否则每次都会误报整树不符。
        const postFiles = new Map(postWalk.files);
        postFiles.delete('PROJECT.md');
        const actualFinalTreeHash = candidateGate.computeCandidateTreeHash({ ...postWalk, files: postFiles });
        if (actualFinalTreeHash !== mergeCard.finalTreeHash) {
          return {
            ok: false,
            code: 'RESUME_REQUIRED',
            keepApplying: true,
            detail: `发布后真实目录整树散列与最终树不符（期望 ${mergeCard.finalTreeHash}，实际 ${actualFinalTreeHash}），保持 applying 等待对账。`,
            expectedFinalTreeHash: mergeCard.finalTreeHash,
            actualFinalTreeHash,
          };
        }

        const receipt = {
          receiptId: `rcpt-${record.publishId}-${crypto.randomBytes(4).toString('hex')}`,
          key,
          publishId: record.publishId,
          baselineTreeHash: prepared.baselineTreeHash,
          finalTreeHash: actualFinalTreeHash,
          snapshotId: baselineSnapshot.snapshotId,
          snapshotTreeHash: baselineSnapshot.treeHash,
          writtenCount: pubRes.writtenCount,
          deletedCount: pubRes.deletedCount,
          opReceipts: pubRes.opReceipts || [],
          completedAt: now(),
        };
        return { ok: true, receipt };
      },
    });
  } finally {
    if (projectLock && typeof projectLock.release === 'function') {
      projectLock.release();
    }
  }
}

/**
 * 按发布日志记录加载并验真对应的发布前基线快照。
 * 缺引用、坏清单、坏字节或散列失配一律拒绝，绝不凭当前树补拍原始快照。
 */
function resolveSnapshotForJournalRecord({ binding, record, backupBaseDir } = {}) {
  if (!record || typeof record !== 'object' || !record.snapshotRef) {
    return fail(
      'SNAPSHOT_MISSING',
      '发布日志缺少可信基线快照引用，保持 RESUME_REQUIRED 待核实，禁止凭当前树补拍原始快照。'
    );
  }
  const loaded = snapshotMod.loadVerifiedSnapshot(binding, record.snapshotRef, { backupBaseDir });
  if (!loaded.ok) {
    return fail(loaded.error || 'SNAPSHOT_CORRUPT', loaded.detail || '加载或校验基线快照失败。');
  }
  const baselineCandidateTreeHash = candidateGate.computeCandidateTreeHashFromEntries(loaded.snapshot.entries);
  if (record.baselineTreeHash && baselineCandidateTreeHash !== record.baselineTreeHash) {
    return fail(
      'SNAPSHOT_CORRUPT',
      `快照基线散列与发布日志不符（日志 ${record.baselineTreeHash}，快照 ${baselineCandidateTreeHash}），拒绝续撤。`
    );
  }
  if (record.snapshotRef.baselineCandidateTreeHash && baselineCandidateTreeHash !== record.snapshotRef.baselineCandidateTreeHash) {
    return fail(
      'SNAPSHOT_CORRUPT',
      '快照 F 口径基线散列与引用摘要不一致，拒绝续撤。'
    );
  }
  return { ok: true, snapshot: loaded.snapshot, baselineCandidateTreeHash };
}

function appendLockReclaimedV2(journal, { lockInfo, evidence, now = Date.now }) {
  const all = journal.records();
  const prevBinding = all.filter((r) => r && r.key === BINDING_KEY);
  const lastRev = prevBinding.length > 0 ? Number(prevBinding[prevBinding.length - 1].revision || 0) : -1;
  const full = {
    version: INTEGRATION_VERSION,
    journalFormatVersion: JOURNAL_FORMAT_VERSION,
    revision: lastRev + 1,
    updatedAt: now(),
    key: BINDING_KEY,
    scope: 'binding',
    phase: 'lock_reclaimed',
    reclaimedPid: lockInfo.pid,
    lockAt: lockInfo.at ?? null,
    reclaimedAt: now(),
    evidence: evidence || null,
  };
  fs.mkdirSync(path.dirname(journal.path), { recursive: true });
  const fd = fs.openSync(journal.path, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(full)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  snapshotMod.fsyncDirOf(journal.path);
  return full;
}

/**
 * 单个绑定的启动/显式续撤入口：
 * - 恢复旧事务不受「允许发起新 R11」开关阻挡，也不给新运行准入；
 * - 回收死进程遗留锁后必须重新取得同一绑定发布锁并重扫，避免多进程交错；
 * - 每条 applying 按发布键解析并验真真实基线快照，再调 resumeInterruptedPublish；
 * - 缺/坏快照或版本不支持均保留原日志并阻止该绑定的后续写入。
 */
async function recoverBindingPublish({
  binding,
  dataDir,
  backupBaseDir,
  lockManager = null,
  probeLockOwner = defaultProbeLockOwner,
  now = Date.now,
  onOrphanCleanup = null,
} = {}) {
  const reval = filesApi.revalidateBinding(binding);
  if (!reval.ok) {
    return fail(reval.error || 'BINDING_MISSING', reval.detail || '项目绑定缺失或已变更。', {
      bindingHealthy: false,
    });
  }
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    return fail('INVALID_ARGUMENT', 'recoverBindingPublish 需要 dataDir。');
  }

  const paths = bindingPublishPaths({ dataDir, binding });
  const journalExists = fs.existsSync(paths.journalPath);
  const lockExists = fs.existsSync(paths.lockPath);
  if (!journalExists && !lockExists) {
    if (typeof onOrphanCleanup === 'function') {
      await onOrphanCleanup({ binding, reclaimed: false, resumed: [] });
    }
    return {
      ok: true,
      reclaimed: false,
      resumed: [],
      completedKeys: [],
      clean: true,
    };
  }

  let projectLock = null;
  if (lockManager) {
    projectLock = lockManager.acquire(binding, { owner: 'role-split-recover', kind: 'recover' });
    if (!projectLock.ok) {
      return fail(projectLock.error || 'PROJECT_LOCKED', projectLock.detail || '项目目录被占用，暂无法续撤。');
    }
  }

  let lockClaim = null;
  try {
    const journal = createPublishJournal({ journalPath: paths.journalPath, now });
    const preScan = scanBindingState(journal);
    if (preScan.unsupportedVersion) {
      return fail(
        BLOCKER.JOURNAL_VERSION_UNSUPPORTED,
        '发布日志格式版本缺失或不受支持，保留原日志并停止新写，交老板处理。',
        { journalPath: paths.journalPath }
      );
    }

    let reclaimed = false;
    let lockReclaimedRecord = null;
    if (fs.existsSync(paths.lockPath)) {
      let lockInfo = null;
      try {
        lockInfo = JSON.parse(fs.readFileSync(paths.lockPath, 'utf8'));
      } catch (_) {
        return fail('RESUME_REQUIRED', '发布锁文件损坏或不可解析，保持 RESUME_REQUIRED 交老板处理。');
      }
      const probe = probeLockOwner(lockInfo);
      if (!probe || probe.status !== 'dead') {
        return fail(
          'RESUME_REQUIRED',
          '无法确认遗留锁属主已退出（存活或 PID 复用不可排除），保持 RESUME_REQUIRED 不清锁。',
          { probe: probe || { status: 'uncertain' } }
        );
      }
      try {
        fs.rmSync(paths.lockPath, { force: true });
      } catch (err) {
        return fail('RESUME_REQUIRED', `清理死进程遗留锁失败：${(err && err.message) || String(err)}`);
      }
      lockReclaimedRecord = appendLockReclaimedV2(journal, { lockInfo, evidence: probe.evidence, now });
      reclaimed = true;
    }

    // 回收旧锁后（或原本无锁时）必须重新取得同一绑定发布锁，再重扫执行续撤，避免多进程交错
    fs.mkdirSync(paths.dir, { recursive: true });
    lockClaim = claimLock(paths.lockPath, now);
    if (!lockClaim.ok) {
      return fail('PUBLISH_IN_PROGRESS', '另一个进程正在持有该绑定的发布锁，请稍后重试。', {
        reclaimed,
        lockReclaimedRecord,
      });
    }

    const inLockScan = scanBindingState(journal);
    if (inLockScan.unsupportedVersion) {
      return fail(BLOCKER.JOURNAL_VERSION_UNSUPPORTED, '发布日志格式版本不受支持。', {
        reclaimed,
        lockReclaimedRecord,
      });
    }

    const resumed = [];
    for (const key of inLockScan.applying) {
      const rec = journal.latest(key);
      const snapRes = resolveSnapshotForJournalRecord({ binding, record: rec, backupBaseDir });
      if (!snapRes.ok) {
        resumed.push({
          key,
          ok: false,
          code: 'RESUME_REQUIRED',
          error: snapRes.error,
          detail: snapRes.detail,
        });
        continue;
      }
      const res = resumeInterruptedPublish({
        binding,
        journal,
        key,
        baselineSnapshot: snapRes.snapshot,
        requireSnapshot: true,
      });
      resumed.push({ key, ...res });
      if (!res.ok && res.code === BLOCKER.JOURNAL_VERSION_UNSUPPORTED) {
        return fail(BLOCKER.JOURNAL_VERSION_UNSUPPORTED, res.detail, { reclaimed, lockReclaimedRecord, resumed });
      }
    }

    if (typeof onOrphanCleanup === 'function') {
      await onOrphanCleanup({ binding, reclaimed, resumed });
    }

    const after = scanBindingState(journal);
    if (after.unsupportedVersion) {
      return fail(BLOCKER.JOURNAL_VERSION_UNSUPPORTED, '发布日志格式版本不受支持。', {
        reclaimed,
        lockReclaimedRecord,
        resumed,
      });
    }
    if (after.locked.length > 0) {
      const legacyUnmigratable = after.locks.some((item) => item.unknown === true || !item.lockId);
      return {
        ok: false,
        code: legacyUnmigratable ? BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION : BLOCKER.BINDING_LOCKED,
        error: legacyUnmigratable ? BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION : BLOCKER.BINDING_LOCKED,
        locked: true,
        lockedKeys: after.locked.slice(),
        requiresOwnerUnlock: true,
        reclaimed,
        lockReclaimedRecord,
        resumed,
        completedKeys: after.completed.slice(),
        detail: `绑定发布锁仍未解除（${after.locked.join('、')}），需老板人工处理后解锁。`,
      };
    }
    if (after.applying.length > 0) {
      return fail('RESUME_REQUIRED', `仍有未完成对账的 applying 发布：${after.applying.join('、')}`, {
        reclaimed,
        lockReclaimedRecord,
        resumed,
        applyingKeys: after.applying.slice(),
        completedKeys: after.completed.slice(),
      });
    }

    return {
      ok: true,
      reclaimed,
      lockReclaimedRecord,
      resumed,
      completedKeys: after.completed.slice(),
    };
  } finally {
    if (lockClaim) releaseLock(lockClaim);
    if (projectLock && typeof projectLock.release === 'function') projectLock.release();
  }
}

/**
 * 启动扫描与逐绑定恢复宿主：
 * - 启动时将各绑定置为 RECOVERY_PENDING，清点完成前写入口一律返回 RECOVERY_PENDING；
 * - 枚举所有已知绑定（覆盖非当前群与已归档群），按物理身份去重；
 * - 未能对应任何已知绑定的存量 journal 留待老板核对，绝不自动删除或迁移；
 * - 坏绑定不阻塞其他健康绑定。
 */
function createBindingRecoveryHost({
  dataDir,
  backupBaseDir,
  lockManager = null,
  probeLockOwner = defaultProbeLockOwner,
  now = Date.now,
} = {}) {
  const stateByPhysicalKey = new Map(); // physicalKey -> { status: 'pending'|'ready'|'blocked', code, detail, result }
  let scanCompleted = false;

  function markPending(binding) {
    const pk = bindingPhysicalKey(binding);
    if (!pk) return;
    stateByPhysicalKey.set(pk, { status: 'pending', code: 'RECOVERY_PENDING', detail: '绑定正在启动对账，清点完成前禁止写入。', result: null });
  }

  function assertBindingReadyForWrite(binding) {
    const pk = bindingPhysicalKey(binding);
    if (!pk) return fail('INVALID_BINDING', '缺少有效绑定身份。');
    const st = stateByPhysicalKey.get(pk);
    if (!st) {
      if (!scanCompleted) {
        return fail('RECOVERY_PENDING', '启动续撤尚未完成，清点完成前禁止写入。');
      }
      return { ok: true };
    }
    if (st.status === 'pending') {
      return fail('RECOVERY_PENDING', st.detail || '该绑定正在启动续撤，清点完成前禁止写入。');
    }
    if (st.status === 'blocked') {
      return fail(st.code || 'RESUME_REQUIRED', st.detail || '该绑定启动续撤未通过，已停止新写。', {
        recoveryResult: st.result,
      });
    }
    return { ok: true };
  }

  function collectBindingsFromSources({ spacesManager = null, spaces = null } = {}) {
    const rawItems = [];
    if (spacesManager && typeof spacesManager.listSpaces === 'function') {
      const listed = spacesManager.listSpaces();
      const spaceList = Array.isArray(listed && listed.spaces) ? listed.spaces : [];
      for (const pub of spaceList) {
        if (!pub || !pub.spaceId) continue;
        const meta = typeof spacesManager.getSpaceMeta === 'function' ? spacesManager.getSpaceMeta(pub.spaceId) : null;
        const binding = (meta && meta.binding) || null;
        if (binding) {
          rawItems.push({ spaceId: pub.spaceId, archived: Boolean(pub.archived), binding });
        }
      }
    }
    if (Array.isArray(spaces)) {
      for (const item of spaces) {
        if (item && item.binding) {
          rawItems.push({
            spaceId: item.spaceId || item.binding.spaceId || null,
            archived: Boolean(item.archived),
            binding: item.binding,
          });
        }
      }
    }
    // 按可信物理身份去重
    const deduped = [];
    const seen = new Set();
    for (const item of rawItems) {
      const pk = bindingPhysicalKey(item.binding) || `space:${item.spaceId || deduped.length}`;
      if (seen.has(pk)) continue;
      seen.add(pk);
      deduped.push({ ...item, physicalKey: pk });
    }
    return deduped;
  }

  async function scanAndRecoverAllBindings({ spacesManager = null, spaces = null, onOrphanCleanup = null } = {}) {
    const targets = collectBindingsFromSources({ spacesManager, spaces });
    for (const t of targets) markPending(t.binding);

    const knownSlugs = new Set();
    const results = [];

    for (const target of targets) {
      const paths = bindingPublishPaths({ dataDir, binding: target.binding });
      knownSlugs.add(path.basename(paths.dir));

      let res;
      try {
        res = await recoverBindingPublish({
          binding: target.binding,
          dataDir,
          backupBaseDir,
          lockManager,
          probeLockOwner,
          now,
          onOrphanCleanup,
        });
      } catch (err) {
        res = fail('RESUME_REQUIRED', (err && err.message) || String(err));
      }

      if (res.ok) {
        stateByPhysicalKey.set(target.physicalKey, { status: 'ready', code: null, detail: null, result: res });
      } else {
        stateByPhysicalKey.set(target.physicalKey, {
          status: 'blocked',
          code: res.code || res.error || 'RESUME_REQUIRED',
          detail: res.detail || null,
          result: res,
        });
      }
      results.push({
        spaceId: target.spaceId,
        archived: target.archived,
        physicalKey: target.physicalKey,
        projectId: target.binding.projectId || null,
        journalPath: paths.journalPath,
        ...res,
      });
    }

    // 扫描存量发布日志目录，识别未能对应任何已知绑定的遗留 journal（留待老板核对，不删不迁）
    const unmatchedJournals = [];
    const publishRoot = path.join(dataDir, 'role-split-publish');
    if (fs.existsSync(publishRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(publishRoot, { withFileTypes: true }); } catch (_) {}
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        if (knownSlugs.has(ent.name)) continue;
        const jPath = path.join(publishRoot, ent.name, 'journal.jsonl');
        const lPath = path.join(publishRoot, ent.name, 'publish.lock');
        if (fs.existsSync(jPath) || fs.existsSync(lPath)) {
          unmatchedJournals.push({
            slug: ent.name,
            journalPath: fs.existsSync(jPath) ? jPath : null,
            lockPath: fs.existsSync(lPath) ? lPath : null,
            code: 'UNMATCHED_BINDING_JOURNAL',
            detail: `发现未能对应任何已知绑定的存量发布日志（${ent.name}），留待老板核对。`,
          });
        }
      }
    }

    scanCompleted = true;
    const summary = {
      total: results.length,
      recovered: results.filter((r) => r.ok).length,
      locked: results.filter((r) => !r.ok && (r.code === BLOCKER.BINDING_LOCKED || r.code === BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION)).length,
      failed: results.filter((r) => !r.ok && r.code !== BLOCKER.BINDING_LOCKED && r.code !== BLOCKER.LEGACY_LOCK_NEEDS_MIGRATION).length,
      unmatched: unmatchedJournals.length,
    };

    return {
      ok: summary.locked === 0 && summary.failed === 0 && summary.unmatched === 0,
      bindings: results,
      unmatchedJournals,
      summary,
    };
  }

  return {
    markPending,
    assertBindingReadyForWrite,
    recoverBinding: (opts) => recoverBindingPublish({ dataDir, backupBaseDir, lockManager, probeLockOwner, now, ...opts }),
    scanAndRecoverAllBindings,
    getBindingState: (binding) => {
      const pk = bindingPhysicalKey(binding);
      return pk ? (stateByPhysicalKey.get(pk) || null) : null;
    },
  };
}

module.exports = {
  buildOwnerApprovalFromMergeReceipt,
  executeProductionPublish,
  resolveSnapshotForJournalRecord,
  recoverBindingPublish,
  createBindingRecoveryHost,
  bindingPhysicalKey,
};
