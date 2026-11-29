# R11-I3 交付文档：生产发布、快照与逐绑定续撤

## 起因

R11-H 全链验收（`docs/review-r11-implementation.md` 第 2 节 P2-1/P2-3 与第 5 节）与 `docs/round11-orchestration.md`（第 4 节第 1–2 条、第 5 节、第 6 节 I3 行）暴露出三处生产接线缺口：

1. **生产合并执行器未落位**：此前仅在测试模式注入 `applyFn`，缺少完整的生产发布执行器（`项目运行锁 → 绑定发布锁` 锁序、锁内复验与真实基线快照、写前意图落盘、写后内容/模式校验、独立整树重扫与空差异无变更结案）。
2. **启动续撤缺少真实基线快照与多绑定覆盖**：旧恢复路径固定传入 `baselineSnapshot: null`，导致发布中断后无法凭真实快照精确恢复原字节；同时缺少覆盖非当前群与已归档群、按物理身份去重、隔离坏绑定、并保护孤立存量 journal 的启动扫描宿主与 `RECOVERY_PENDING` 写闸门。
3. **两套散列口径与边界保护未对齐**：快照 `computeTreeHash`（含 `mode`）与 F 口径 `computeCandidateTreeHashFromEntries`（不含 `mode`）需要显式区分保存；纯 `chmod` 差异需明确拒为 `PUBLISH_DIFF_MISMATCH`；部分写入中途失败不得盲目 `abort` 掩盖 `applying` 现场；未登记写前意图的路径出现外部变动需直接锁定绑定。

本行严格限定在 R11-I3 允许文件清单内实现，**未触碰 `project/role-run.js`**（R11-I2 已收口）。

## 改了什么

### 1. 新增 `project/role-publish-host.js`
- **生产发布执行器**（`executeProductionPublish`、`buildOwnerApprovalFromMergeReceipt`）：
  - 严格保持 `项目运行锁（lockManager.acquire）→ 绑定发布锁（coordinator.publishOnce）` 顺序。
  - 空差异直接无变更结案，返回 `noOp: true` 回执，不构造空日志。
  - 锁内 `prepare` 复验绑定（`revalidateBinding`）、准入（`admissionCheck`）、同树证据、冻结暂存（`verifyFrozenStaging`），现场生成真实基线快照（`createSnapshot`）并逐项校验原字节完整性（`verifySnapshotIntegrity`），分别存储快照口径 `snapshotTreeHash` 与 F 口径 `baselineCandidateTreeHash`，重算操作清单并与合并确认卡逐项比对。
  - 写入阶段每步写前先实时复核当下旧哈希并持久化写前意图（`recordIntent`，fsync），再调用 `publishFrozenToBinding`（`disableAutoRollback: true`）安全原子落盘与写后回执记账（`recordReceipt`）；全部完成后独立重扫真实目录（`candidateGate.walkTree` + `computeCandidateTreeHash`），绝不以冻结暂存散列冒充后置扫描。
- **逐绑定启动续撤与快照验真**（`resolveSnapshotForJournalRecord`、`recoverBindingPublish`、`createBindingRecoveryHost`、`bindingPhysicalKey`）：
  - `resolveSnapshotForJournalRecord` 按发布日志的 `snapshotRef` 调用 `loadVerifiedSnapshot` 加载并验真原快照及两套基线散列；缺引用、损坏清单或篡改字节一律返回 `SNAPSHOT_MISSING` / `SNAPSHOT_CORRUPT`，保持 `applying` 与 `RESUME_REQUIRED`，绝不凭当前树补拍原始快照。
  - `recoverBindingPublish` 探活遗留锁（`alive` / `uncertain` 保持 `RESUME_REQUIRED` 且不清锁；确认 `dead` 后写 v2 `lock_reclaimed` 审计记录、删死锁并**重新取得同一绑定发布锁**后再重扫执行续撤），恢复旧事务不受新运行准入开关阻挡。
  - `createBindingRecoveryHost` 在启动扫描完成前对各绑定施加 `RECOVERY_PENDING` 写闸门；枚举所有已知绑定（覆盖非当前群与已归档群）并按 `dev:ino` 物理身份去重；坏绑定（`BINDING_MISSING` / `BINDING_CHANGED`）隔离失败但不阻塞健康绑定恢复；未能对应任何已知绑定的存量 journal 上报 `UNMATCHED_BINDING_JOURNAL` 留待老板核对，绝不自动删除或迁移。

### 2. 更新 `project/snapshot.js`
- 补齐 `fsyncDirOf` 与 `writeFileDurable`，升级 `writeJsonAtomic` 为 `O_EXCL | O_NOFOLLOW` + `fs.fsyncSync` + 目录 fsync，`createSnapshot` 复制分支持久化落盘。
- 加强 `verifySnapshotIntegrity`，补充校验 `snapshot.projectId === binding.projectId` 与清单 `computeTreeHash(snapshot.entries) === snapshot.treeHash`。
- 新增并导出 `loadVerifiedSnapshot(binding, snapshotRef, { backupBaseDir })`：校验安全路径段、备份根 `realpathSync` 边界防逃逸、`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`、`fstatSync`（常规文件 / `nlink === 1` / `(mode & 0o022) === 0` / 大小 ≤ 16MB / 属主匹配）、身份绑定、`snapshotTreeHash` 与逐文件字节 SHA-256。

### 3. 更新 `workers/qoder-writer.js`
- 在 `publishFrozenToBinding` 与 `describePublishOperations` 中新增 `findModeOnlyDiffPaths`，显式将仅改文件权限位（纯 `chmod`）的差异拒为 `PUBLISH_DIFF_MISMATCH`。
- 扩展 `verifySensitivePublishApproval`，增加对 `ownerApproval.baselineCandidateTreeHash`（F 口径基线散列）的校验。
- 强化 `publishFrozenToBinding`：写前向 `writeSafeFileAtomic` 传 `mustNotExist: true`（新增）或 `expectedSha256: beforeHash`（修改）；写后核对目标内容 SHA-256 与权限模式、删后核对 `NOT_FOUND`；扩展 `onBeforeApply` 参数并新增 `onAfterApply` 与 `disableAutoRollback`；失败时精确返回 `keepApplying`、`zeroWritesConfirmed`、`rollbackVerified`、`appliedOps`、`opReceipts`。

### 4. 更新 `project/role-integration.js`
- 扩展 `journal.begin` 支持持久化 `snapshotRef`、`bindingIdentity`、`intentTracking`（保持 v2 格式与既有单测完全兼容）；新增 `journal.recordOpIntent`、`journal.recordOpReceipt`（append-only + fsync + 目录 fsync）。
- 增强 `reconcileJournalOps`：启用 `intentTracking: true` 时，未登记写前意图的路径若偏离原基线状态，直接判 `conflict`（`UNINTENDED_PATH_MODIFIED`），防止把外部改动误当成我方写入静默覆盖。
- 增强 `resumeInterruptedPublish`：存在已写操作或 `requireSnapshot: true` 时，必须提供并通过 `verifySnapshotIntegrity` 校验的真实 `baselineSnapshot`，缺/坏快照保持 `applying` 并返回 `RESUME_REQUIRED`。
- 扩展 `createPublishCoordinator.publishOnce`：支持锁内 `prepare` 回调（含 `noOp: true` 无变更结案）；向 `apply` 提供冻结只读 `journal` 视图以及 `recordIntent` / `recordReceipt`；部分写入后中断或抛错时保持 `applying` 并返回 `RESUME_REQUIRED`，不提前 `abort` 掩盖现场。
- 导出 `claimLock`、`releaseLock` 供 `role-publish-host.js` 恢复阶段复用同一把绑定锁。

### 5. 更新 `test/r11-role-integration.js`
- 同步 `apply 拿回完整 journal（写能力外泄）` 变异锚点以适配多行参数调用。
- 新增 7 条 R11-I3 回归用例：
  - `R11-I3 生产发布：add+modify+delete 落盘、真实基线快照验真、写前意图与写后回执、独立整树实算与单飞并发`
  - `R11-I3 生产发布：空差异无变更结案不构造空日志；纯 chmod 差异拒为 PUBLISH_DIFF_MISMATCH`
  - `R11-I3 中途失败保活与启动续撤：部分写入崩溃保持 applying + RESUME_REQUIRED，启动回收死锁重新抢锁并按发布键恢复真实快照`
  - `R11-I3 写前意图防线：未落意图路径被外部改动（UNINTENDED_PATH_MODIFIED）直接锁定绑定零覆盖`
  - `R11-I3 快照验真：缺 snapshotRef 或备份字节被篡改时保持 applying + RESUME_REQUIRED，绝不凭当前树补拍`
  - `R11-I3 锁属主存活或存疑：不清锁、保持 RESUME_REQUIRED`
  - `R11-I3 多绑定启动宿主：RECOVERY_PENDING 写闸门、覆盖非当前与已归档群、物理去重、坏绑定不阻塞健康绑定、孤立 journal 上报`
- 新增 **4 条 R11-I3 变异测试**（连同既有 20 条共 **24 条变异全部被抓**，且未变异真实实现自检全部拦截）：
  1. `R11-I3 去掉写前意图防线（未登记意图路径被误当成我方写入覆盖）`（`project/role-integration.js`）
  2. `R11-I3 去掉中途失败保活（部分写入失败直接 abort 丢弃 applying）`（`project/role-integration.js`）
  3. `R11-I3 恢复入口退回传 baselineSnapshot: null（断掉真实基线快照接入）`（`project/role-publish-host.js`）
  4. `R11-I3 恢复入口放行 uncertain 锁属主（误删存活或复用锁）`（`project/role-publish-host.js`）

## 测试与变异计数

- **R11-I3 专项单测 + 变异测试**（`node test/r11-role-integration.js`，Node v24.22.1）：
  - **62 passed, 0 failed**（含 7 条新增 R11-I3 用例；**24/24 变异全部被捕获**，其中 R11-I3 新增 **4/4**，真实实现自检 **24/24** 全部拦截）。
- **全量单元测试**（`npm test`，串行执行，Node v24.22.1）：
  - **791 passed, 10 failed**。
  - 经逐条核对，10 条失败均由当前桌面任务外层 macOS Seatbelt 沙盒环境限制引起，与本行改动无关（本行触及的 `r11-role-integration`、`R6` 快照/diff/撤销、`R9W5G`/`R9-L4G` 发布用例全部通过）：
    - 7 条调用嵌套 `sandbox-exec` 报 `sandbox_apply: Operation not permitted`（`R9GATE-18`、`R9GATE-19`、`R9W4-2`、`R9W4-4`、`R9W4-6`、`R9W6F-1`、`R9DEL-3`）；
    - 2 条在 `r11-role-run.js` 中调用 `/bin/ps` 被外层沙盒拦截（`P1-3/P2-1`、`架构必抓变异`）；
    - 1 条读取沙盒外 `$HOME/Desktop` 路径（`白名单内正常读；200KB 截断仍生效`）。
- **全量集成测试**（`npm run test:integration`，在 `npm test` 之后串行执行）：
  - 因外层任务沙盒拦截 Electron（`sandbox_extension_issue_file_to_process ... Operation not permitted` 且任务 `$HOME/Desktop` 不存在导致 `ENOENT`），进程以 `SIGTRAP`（exit 1）退出，未能进入用例计数。请验收方在宿主非嵌套沙盒终端串行复跑 `npm test` 与 `npm run test:integration` 核验全绿。
