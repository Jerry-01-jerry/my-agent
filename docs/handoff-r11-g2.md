# R11-G2 交接：宿主、卡与双窗接线（含 G1 / G1R / FR / FFR 问题收尾）

## 起因

完成 R11 架构（`docs/round11-role-split-arch.md` §7–8）最后一步接线：把独立开发的准入校验、角色分工调度、双预算台账、C1/C2 冻结与新边复查、D 盲测、E 归因恢复、F 合并卡与绑定发布接入 `project/run.js`、`project/member-dispatch.js`、`project/leader-budget.js`、`main.js`、`preload.js`、`leader-preload.js`、`index.html`、`leader.html`，并在 `test/r11-role-run.js` 与 `test/integration.js` 完成单测（含架构五条必抓变异）和真实 Electron 双窗端到端验证。同时并入四项前置遗留修复：

1. **G1R P1（`docs/review-r11-g1.md`）**：FG 阶段实跑 `@binding` 日志（无 `journalFormatVersion`）会被当前 `project/role-integration.js` 当作普通历史记录吞下并放行发布（`applyCalls === 1`）。
2. **G1 + G1R P2（`docs/handoff-r11-g1.md`、`docs/review-r11-g1.md`）**：`index.html` 的 `onSwitchSpace` 与 `loadMemberCollabView` / `applyMemberViewState`（以及 `leader.html` 快照加载）在并发或 `spaceSetLeader` 广播重叠时，同 `selectionRevision` 下迟到的低 `settingsRevision` 快照或切群过期响应会把负责人展示覆盖回旧值。
3. **FR P2-2**：`verifyReleaseEvidence` 须显式向 `evaluateTestEvidence` 传入 `expectedSteps`，防止漏步数时误放行。
4. **FFR P2-2（`docs/handoff-r11-fg.md`）**：重启恢复遇到崩溃遗留锁文件时，按协议探活进程；确认死亡先写 `lock_reclaimed` 再调用 `resumeInterruptedPublish`；探活不确定必须保持 `RESUME_REQUIRED`。`LEGACY_LOCK_NEEDS_MIGRATION` 等不可重试锁码必须原样交给 owner，`createRecoveryStore` 仅传白名单 `STORE_OPTION_KEYS`（`{ storePath, now }`）。

## 改了什么

严格只修改看板 `R11-G2` 行允许改动的文件，未触碰 `leader.js`、`project/spaces.js`、`project/role-recovery.js`、`project/test-runner.js`、`workers/file-server.js`、`test/r9-isolation.js`。

### 1. `project/role-integration.js` 与 `test/r11-role-integration.js`（G1R P1）

- **根因**：`journal.jsonl` 记录缺少格式版本校验，FG 遗留的无 `journalFormatVersion` `@binding` 记录被正常解析而非 fail-closed 拒发。
- **修法**：
  - 在 `project/role-integration.js` 导出 `JOURNAL_FORMAT_VERSION = 2` 与 `BLOCKER.JOURNAL_VERSION_UNSUPPORTED`；
  - `createPublishJournal.append()` 为每条落盘记录写入 `journalFormatVersion: 2`；
  - 新增格式版本检查（`inspectFormatVersion`）并在 `scanBindingState`、`publishStateBlock`、`publishOnce`、`applyUnlock`、`resumeInterruptedPublish` 中实行整绑定 fail-closed：缺少或未知版本号（如 `undefined`、`1`、`99`、`"2"`、`null`）一律返回 `JOURNAL_VERSION_UNSUPPORTED`，`applyCalls = 0`，不自动迁移也不删除原日志（保留既有 19 个变异锚点）。
- **回归测试（`test/r11-role-integration.js`）**：
  - 为既有的 6 条合成旧 key / 缺 `lockId` 测试记录补齐 `journalFormatVersion: 2`；
  - 新增 `FG → 当前 @binding 实日志场景：缺格式版本号整绑定拒发布（JOURNAL_VERSION_UNSUPPORTED、applyCalls 0、不自动迁移）`；
  - 新增 `格式版本号缺失或未知变体（undefined/1/99/"2"/null）混入正常日志：整绑定拒发布且日志字节不变`；
  - 新增第 20 条变异体 `忽略日志格式版本号` 并在 `真实实现自检` 中验证拦截。
- **验证结果**：`node test/r11-role-integration.js` → **55 passed, 0 failed**（全部 20 条变异体均被捕获）。

### 2. `project/role-admission.js`（新增）

- 实现 fail-closed 的 `roleSplitEnabled` 与适配器注册表准入模块：
  - 导出 `ADMISSION_SCHEMA_VERSION`、`ROLE_SPLIT_IMPL_VERSION`、`ADAPTER_CAPABILITIES`、`ADMISSION_ERRORS`、`PRODUCTION_ACCEPTANCE_MANIFEST`（生产默认置空 `{}`，未登记批准验收报告散列时必关）；
  - `verifyRoleSplitFlag`：校验持久化标志文件存在性、`schemaVersion`、`enabled === true`、`implVersion === ROLE_SPLIT_IMPL_VERSION`、`acceptanceManifest` 登记散列与归档验收报告 SHA-256 严格一致；
  - `verifySelectedAdapters`：校验工具是否已登记、本机已安装、版本未变化、具备所需能力（含沙盒文件写能力校验）、二进制/签名指纹未变化，且每次派工与重启恢复都重新验证；
  - `evaluateRoleSplitAdmission`、`createAdmissionGate`、`rejectUntrustedAdmissionWrite`：拒绝任何非宿主路径/IPC 对准入开关或清单的写入。

### 3. `project/leader-budget.js` 与 `project/member-dispatch.js`

- `project/leader-budget.js`：在不改现有预算函数的前提下新增并导出 `computeRoleSplitAcceptanceReserve({ testerCalls, finalReviewCalls, archReviewCalls })` 与 `buildRoleSplitCardBudget(...)`，把必需的测试员/终审/架构复核次数按刚性预留计算并绑定到版本化确认卡（写手并发共享卡账本且不得借用必需验收次数）。
- `project/member-dispatch.js`：新增并导出 `isRoleSplitAllowedInMode(mode)`（`auto` / `group` 允许；`independent` 返回 `MODE_FORBIDS_ROLE_SPLIT` 拒派）。

### 4. `project/role-run.js`（新增）

- 实现 R11 按项目分工宿主运行控制器 `createRoleSplitController` 及核心安全边界函数：
  - `validateRoleSplitIpcPayload`：拦截并拒绝伪造预算/准入/模式字段（`FORBIDDEN_ROLE_SPLIT_IPC_FIELDS`）。
  - `bindingPublishPaths` / `createBindingPublishCoordinator`：按 `(spaceId, folderId, realPath)` 哈希隔离每个绑定的 `journal.jsonl` 与 `publish.lock`。
  - `defaultProbeLockOwner` / `recoverStalePublishLock`（**FFR P2-2**）：对锁文件 `pid` + `startedAt` 执行探活（含 PID 复用比对）；确认死亡时先记录 `lock_reclaimed` 再调用 `resumeInterruptedPublish`；探活不确定保持 `RESUME_REQUIRED`；遇到 `NON_RETRYABLE_LOCK_CODES`（含 `LEGACY_LOCK_NEEDS_MIGRATION`、`BINDING_LOCKED`、`PUBLISH_LOCKED`）原样透传给 `owner`，不静默重试，也不混淆为 `NOTHING_TO_UNLOCK`。
  - `createAdmittedFileToolWriter` 与 `verifyFrozenCandidateScope`：C2 双层写防线——文件工具写手按准入能力与 `createLeaseLedger` 租约（写前校验 + `expectedSha256`）拦截；CLI 写手由冻结候选复算与越权丢弃拦截。
  - `planExecutionWaves` / `checkPostFreezeNewEdges`：基线按分层/写集互斥规划波次；冻结后重新建图做 `detectConflict` 校验，发现新依赖边立刻废弃并行差异、降为串行顺序重排，并在需要扩权时要求新建扩权差额卡批准。
  - `runBlindTesterPhase` / `decideRoleRecovery`：测试员仅见接口包且工具集强制清空（盲测隔离）；D 结果显式传入 E，且 `createRecoveryStore({ storePath, now })` 严格使用白名单参数。
  - `verifyReleaseEvidence`（**FR P2-2**）：显式将 `expectedSteps` 传入 `evaluateTestEvidence`，缺步数时阻断为 `TESTS_PARTIAL`。
  - `createMergeConfirmationCard` / `validateMergeReceipt` / `publishWithMergeReceipt`：必须持有 owner 对当前 `mergeCardId`、`mergeCardVersion`、`finalTreeHash`、`baselineTreeHash` 签发的合并回执才允许调 `coordinator.publishOnce` 落盘，且跨双窗同 key 单飞。

### 5. `project/run.js`、`main.js`、`preload.js`、`leader-preload.js`

- `project/run.js`：接入 `createRoleSplitController`（支持 `deps.getRoleSplitAdmissionConfig` 及不改 `leader.js` 下的测试注入读取 `global.__TEST_ROLE_SPLIT_ADMISSION__`）；`getState()` 暴露 `roleSplit` 状态；`setMemberMode()` 触发 `invalidatePendingOnModeChange` 使未签卡/在途草稿失效；暴露宿主方法（`getRoleSplitState`、`proposeRoleSplit`、`approveRoleSplitPlan`、`stageRoleSplitDeltaCard`、`approveRoleSplitDelta`、`stageRoleSplitMergeCard`、`approveRoleSplitMerge`、`unlockRoleSplitPublish`、`recoverRoleSplitOnRestart`、`getRoleSplitCoordinator`）。
- `main.js`：`buildPushPayload` 与 `projectMember:readView` 携带 `roleSplit`；新增 7 个对称 `roleSplit:*` IPC handler（与群聊作用域、`spaceId`/`selectionRevision`、actor 校验绑定）以及拒绝伪造准入写入的 `roleSplit:writeAdmission`。
- `preload.js` 与 `leader-preload.js`：对称暴露 `roleSplitGetState`、`roleSplitPropose`、`roleSplitApprovePlan`、`roleSplitApproveDelta`、`roleSplitApproveMerge`、`roleSplitUnlockPublish`、`roleSplitRecover`。

### 6. `index.html` 与 `leader.html`（含 G1 / G1R P2 修复）

- **G1 + G1R P2 根因**：`index.html` 中 `onSwitchSpace`、`loadSpacesList`、`loadMemberCollabView` / `applyMemberViewState`（以及 `leader.html` 的 `loadSnapshot`）只凭 `spaceId` / `selectionRevision` 过滤响应；在同一 `selectionRevision` 下先发出的低 `settingsRevision` 请求若后到，或切群旧响应迟到，就会覆盖当前负责人绑定与模式；此外 `resetMemberCollabOnSwitch()` 原在 `await loadSpacesList()` 之后才清旧群成员协作状态。
- **修法**：
  - `index.html`：使用 `globalThis.__r11SwitchSpaceSeq`、`spacesListReqSeq`/`lastAppliedSpacesListSeq`、`memberViewReqSeq`/`lastAppliedMemberViewSeq`（兼容 `test/round9k.js` VM 切片执行）以及按群跟踪的 `appliedLeaderSettingsRevBySpace` / `appliedModeRevBySpace` 拦截过期响应与同 `selectionRevision` 下的低 `settingsRevision` 倒退快照；`onSwitchSpace` 同步赋值 `currentSpaceId` 后立即调用 `resetMemberCollabOnSwitch()` 再 `await loadSpacesList()`。
  - `leader.html`：抽取 `applyLeaderBindingFromSnap`（保持 `qoderSandbox:` 在 `test/r9-w6f.js` 的 3000 字符切片内）并加入 `leaderSnapshotReqSeq` / `leaderMemberViewReqSeq` / `leaderAppliedSettingsRevBySpace` 单调守卫。
- **UI 接线**：两窗新增 `#member-rolesplit-card` / `#leader-rolesplit-card` 与 `#member-publish-lock-box` / `#leader-publish-lock-box`，全程使用 `textContent` 纯文本渲染，支持提案、计划/差额/合并批准、锁错误原样展示与 owner 解锁入口。

### 7. `test/r11-role-run.js`（新增）、`test/unit.js` 与 `test/integration.js`

- `test/r11-role-run.js`（12 条用例，已在 `test/unit.js` 注册）：覆盖默认准入必关、适配器注册表重验、`independent` 拒派与 IPC 伪造拦截、双预算预留、C2 两层写防线、C1 冻结后新边冲突降串与扩权差额卡、盲测与 `STORE_OPTION_KEYS`、FR P2-2 `expectedSteps`、合并卡与跨绑定隔离、FFR P2-2 死进程锁回收、`LEGACY_LOCK_NEEDS_MIGRATION` 原样透传不重试，以及**架构五条必抓变异 + 真实实现自检**：
  - M1：`开关关或记录失配仍派工`（捕获）
  - M2：`信任 IPC 预算`（捕获）
  - M3：`忽略冲突边`（捕获）
  - M4：`少记一次验收调用`（捕获）
  - M5：`无合并回执仍发布`（捕获）
- `test/integration.js`：新增两条真实 Electron 双窗用例（零真实模型请求）：
  - `R11-G2 / G1R P2：同一 selectionRevision 下迟到低 settingsRevision 快照与切群过期快照均不覆盖负责人展示`
  - `R11-G2：按项目分工双窗端到端接线（默认关闭、IPC防伪造、改模式/切群失效、两窗并发只发布一次、锁定码不重试与指纹变更拒派）`

## 验证结果（串行执行）

| 命令 | 结果 | 说明 |
| --- | --- | --- |
| `node test/r11-role-integration.js` | **55 passed, 0 failed** | 含 G1R P1 2 条新增回归与 20 条变异（全部捕获） |
| `node test/r11-role-run.js` | **12 passed, 0 failed** | 含架构五条必抓变异 M1–M5（全部捕获）及真实实现自检 |
| `npm test` | **766 passed, 0 failed** | 在最终改完后串行跑完，752 基线 + 2（G1R P1）+ 12（R11-G2） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **46 passed, 0 failed, 7 skipped** | 7 条跳过均为既有的真实外部 CLI/API 环境变量门控用例；两条 R11-G2 双窗用例全部通过 |
