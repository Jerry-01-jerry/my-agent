# R11 生产编排接线设计

## 起因

R11-H 第 2 节 P2-1、P2-2、P2-3 确认各模块和双窗控制面已有离线证据。生产中批准分工卡只保存状态，提案可携带自报分级和厂商，合并 IPC 仅在测试模式下注入执行器，显式续撤固定传 `baselineSnapshot: null`。R11-H 第 5 节及 GF4R 还记录了首次审批与迟到回放接受不同类型的批准项，以及重复响应覆写结案审计。[R11-H](review-r11-implementation.md#2-承诺逐项核对) · [GF4R](review-r11-gf4.md#发现) · [R11 架构](round11-role-split-arch.md#8-建议实现行)

## 改了什么

- `docs/round11-orchestration.md` 给出现有 B/C1/C2/D/E/F 模块到生产入口的调用顺序、状态归属、阻断和恢复分支，并列出实现与真机验收行。
- `tasks/BOARD.md` 将 R11-I0 改为「待验收」。下文文件和行号均指本次只读核对的现有实现。拟议入口和错误码均明确标记。

## 1. 调用链与运行归属

```mermaid
flowchart TD
    P[宿主以可信基线出分工卡] --> A[老板批准分工卡]
    A --> W[占群运行槽与目录锁，C2 按任务建私有副本与发租约]
    W --> CLI[CLI 沙盒写入]
    W --> FT[文件工具写前拦截]
    CLI --> C[校验实际厂商，收进程，冻结并复算 C2]
    FT --> C
    C --> G[C1 用实际冻结文件复算]
    G -->|有冲突且需扩权| X[废弃并行差异，等待差额卡批准]
    X --> W
    G -->|有冲突且卡内可串行重做| W
    G -->|无冲突，提交阶段树| D[D 私有盲测，校验实际厂商后接收测试]
    D --> F[F 合成冻结树，全量隔离执行与异厂复核]
    W -->|失败| E[E 归因并决定恢复]
    C -->|失败| E
    D -->|失败| E
    F -->|失败| E
    E -->|卡内动作，从已验证检查点续做| W
    E -->|仅测试模块重做| D
    E -->|扩权| X
    E -->|硬阻断、证据不足或预算耗尽| H[停发停合，等待老板]
    F -->|同树证据齐全| M[老板批准合并卡]
    M --> J[锁内复验，留存真实基线快照，publishOnce]
    J -->|完成| R[整树核验后结案，只产生一份发布回执]
    S[Electron 启动] --> T[逐绑定扫描 journal，加载快照并按哈希续撤]
    T -->|对账完成| A
    T -->|冲突、坏快照或锁归属不明| H
```

主进程沿用 `validateRoleSplitIpc` 和 `checkedMemberResult`（`main.js:846,1440–1453,1483–1517`）核对 sender、窗口会话、群、请求和选择版本。卡控制器持有待批、已批、差额、合并和结案状态（`project/role-run.js:1389–1421`）。项目管理器在 `project/run.js:3125–3143,10378–10387` 的现有边界接入运行调度。按 `spaceId + bindingEpoch + modeRevision + planId + revision` 原子认领一次运行。批准只有在可信前置条件通过、认领成功后才可触发调度。并发第二次点击沿用 `STALE_REVISION` 或返回原运行状态，真实写手只启动一次。`independent` 沿用 `isRoleSplitAllowedInMode` 的 `MODE_FORBIDS_ROLE_SPLIT`（`project/member-dispatch.js:20–26`）。

项目管理器按 `groupChat.acquireExternalRun` → `lockManager.acquire(binding, { kind: 'run' })` 顺序认领，释放走现有取消和清理路径（`group-chat.js:1643`、`project/run.js:7047–7064,10037–10067`、`project/files.js:1144`）。运行持有可信基线、阶段树、子进程与调用账本引用。C2 账本持久化任务租约和消费回执，E 保存稳定故障键，F 发布日志按绑定持久化。只向窗口回传卡和脱敏状态。每个外调、冻结接收、差额恢复及合并前重查绑定、模式、卡修订、准入、截止和预算。变化时按 `STALE_CONTEXT` / `STALE_REVISION` 停止推进，撤租并回收进程，迟到输出只可对账。长等待先停进程、关写入口并持久化检查点。若释放运行资源，续做必须重新认领并核对父树和已批卡。

所有角色调用复用 R10 `openBudgetLedger`（`project/leader-budget.js:1044,1291,1595`），按调用键持久预留次数和金额后记发出意图，最后结算。保留必需验收额度。已发失败、已发取消和未知金额按账本结算或占位。退出、恢复及卡重放只回收已证实未发出的预留，自动回放发起模型调用数为零。

## 2. 可信提案、批准与实际回显（H P2-2）

1. **提案入口。** `main.js:1462–1476` 只接受现有群作用域和任务意图。`project/role-run.js:145–170,1515–1568` 收紧提案字段，渲染端传入的 `tier`、`classificationInput`、`vendorSelectionInput` 及嵌套自报厂商等越权字段走 `FORBIDDEN_PAYLOAD_FIELD`，业务任务形状错误走 `INVALID_TASKS`。宿主先以 `currentMemberBinding`（`project/run.js:2753`）和 `revalidateBinding`（`project/files.js:480`）核身份，再从可信阶段基线枚举实际路径及哈希。结合 `buildDependencyGraph` / `compareContracts`（`project/role-dependencies.js:394,565`）、`buildScopeTable`（`project/role-scope.js:180`）、基线命令和配置指纹（`project/candidate-gate.js:724`、`project/test-runner.js:124,240`）、宿主管理的验收 ID、契约和既有测试发现结果，调用 `classifyProjectPlan`（`project/role-plan.js:776,1139–1227`）。未知入口、风险和不完整图保持未知，按 B 的结论要求补证或串行。宿主保留原始结构证据，卡保存摘要和绑定的版本及散列。
2. **选厂。** 从 `workerRegistry` 的 `getSandboxWriterMeta` / `getCliReviewerMeta` / `getWorkerMeta`（`workers/index.js:553,573,587`）及实际安装的文件工具、无工具文本适配器收集工具 ID、版本、能力、验收指纹、可用性和规范模型家族。用 `evaluateRoleSplitAdmission` / `verifySelectedAdapters`（`project/role-admission.js:424,250`）对照准入登记，按 `resolveModelVendorPolicy`（`workers/index.js:181`）与 `makeVendorRegistry` / `selectRoleVendors`（`project/role-tests.js:1110,1165`）生成并校验选角和全部贡献者。实现、盲测、复核三侧两两异厂，按模型家族判断。准入失配保留 `ADAPTER_NOT_INSTALLED` / `ADAPTER_VERSION_MISMATCH` / `ADAPTER_CAPABILITY_MISMATCH` / `ADAPTER_FINGERPRINT_MISMATCH`。未知、冒充、同厂、三家不足分别沿用 `UNKNOWN_VENDOR`、`VENDOR_FAMILY_MISMATCH`、`SAME_VENDOR`、`INSUFFICIENT_VENDORS`。工具名、代理商名和请求配置仅可定位登记项。
3. **批准前再次校验。** `approvePlan`（`project/role-run.js:1575–1659`）先复验当前准入、基线/图/范围/测试指纹和所选适配器，再核卡绑定、模式、版本、宿主重算预算及现有 `maxCalls` 回传。`dispatchAllowed !== true` 禁止写入已批状态和占运行槽，建议沿用结构化失败形状并增加明确码 `CLASSIFICATION_INCOMPLETE`。基线或卡内证据有变化则 `STALE_REVISION` 并重新提案，预算回传缺失或偏差保留 `BUDGET_MISMATCH`。`architecture` / `large` 依架构先完成设计卡及必要异厂证据。`small_fast_track` 仅在 B 的原门槛成立时路由到已有受控直通分支，仍需其原批准、沙盒、测试与发布约束，禁止从 tier 直接取得分工权限。大项目缺独立备选证据时停在设计阶段。
4. **调用实际回显后二次复验。** 写手适配器返回后，在冻结候选交给 C1/F 之前核实实际模型和家族。D 在 `invokeTester` 返回的宿主适配层完成复验，再把结构化测试交给 `createSubmission`（`project/role-run.js:780–821`）。复核在 `runIndependentReview` 的 `invokeReview` 包装层逐分片做同样复验，合格后才允许聚合和交给 `verifyReleaseEvidence`（`project/run.js:1277–1281,1580–1601`）。每次用适配器可信响应元数据和宿主调用记录绑定角色、会话、调用 ID、阶段与树，再用 `selectRoleVendors` 重算，比较批准的人选并包含已接收的所有贡献者。回显缺失走 `UNKNOWN_VENDOR`，回显偏离批准家族或冒名走 `VENDOR_FAMILY_MISMATCH`，串厂走 `SAME_VENDOR`。只结算调用并作废相应候选或证据，换人须经 E 和卡权限再校验。现有 Qoder CLI `parseQoderWriterOutput` 在 `workers/qoder-writer.js:1250–1251` 用请求模型和固定家族填写字段，这类回填不能作为回显；只有验收过且能提供可信回显的实装渠道才可参与。复核也不得用 `requestedModel`、模型正文自报或路由默认值补回显。

## 3. 私有候选、重排、测试和集成

| 阶段与现有调用点 | 状态持有者 | 失败去向 |
|---|---|---|
| **C1/C2 派工。** `planExecutionWaves`（`project/role-run.js:521`）最多同时两个互不冲突的模块。`buildScopeTable`、`createLeaseLedger`（`project/role-scope.js:180,684,841`）以绑定/阶段/任务/代次授予精确路径、操作和旧哈希。按 `createCompositeTree`（`project/role-integration.js:529`）或已验收写手的 `copyAcceptedBaselineToSandbox`（`workers/qoder-writer.js:759`）从同一个已验证父树分别复制，串行后手从已冻结前序树复制。每个副本、会话、租约和进程隔离。CLI 通过已登记适配器，如 `runSandboxedAcpWriteAndFreeze` / `runSandboxedWriteAndFreeze`（`workers/qoder-writer.js:1625,2544`），沿用已有 `prepare` / `probe` / `launch`（`workers/sandbox/launcher.js:1109,1351,1390`），具体适配器限其已验收能力。文件工具走 `createAdmittedFileToolWriter`（`project/role-run.js:418`）→ `createWriteAuthorizer`（`project/role-scope.js:1016`）→ `workers/file-server.js:110–159,197–205`，对 create/replace 在写前绑定私有副本，核租约、代次、阶段、精确路径、操作及哈希，关闭 shell、可写 MCP 和直接写盘旁路。删除、移动由工具提交申请。 | 项目管理器登记父树和可运行波次，C2 持久化租约，适配器持进程句柄。 | `EMPTY_SCOPE`、`PROTECTED_TEST_PATH`、`UNKNOWN_DEPENDENCY`、`DEPENDENCY_CYCLE` 停在草案或当前检查点。沙盒探针失败原样回传，E 按 `sandbox_isolation` / `stop_hard_block` 停轮。`PATH_NOT_IN_SCOPE`、`STALE_GENERATION`、`LEASE_EXPIRED` 等拒当次写入。越界、旁路企图或无法确认隔离时撤租并按硬阻断停轮。 |
| **C2 冻结复算。** 停止接受写入，回收并确认无孤儿后用 `stopAndWait`、`freeze` / `freezeCandidateToStaging`、`verifyFrozenStaging`（`workers/sandbox/launcher.js:1522,1581,699,878`）。CLI 和文件工具均调用 `verifyFrozenCandidateScope` → `recomputeCandidateScope`（`project/role-run.js:463`、`project/role-scope.js:462,581–614`），以阶段父树复算添加、修改、删除、模式和移动两端、测试及宿主保护路径。因暂存会把文件改为只读，C2 在进程退出、写入口关闭的原私有副本上复算实际模式，再与冻结清单 `sourceMode` 和内容散列交叉校验（`workers/sandbox/launcher.js:834–840`）。F 从该已核清单带入模式。保持消费所需的账本状态，实际写通道已关闭，租约由 F 消费或 C2 撤销。 | 宿主保存只读暂存、实际差异和散列，C2 记录撤销/消费及代次。 | `FROZEN_STAGING_TAMPERED`、`SCAN_INCOMPLETE`、`SCOPE_VIOLATION` 优先于重排和恢复。作废本轮待合并候选，撤租并终止本轮，真实目录零发布。 |
| **C1 冻结后重排。** 先在私有临时树验看本批实际差异，用同一 `buildDependencyGraph` / `detectConflict`（`project/role-dependencies.js:394,603`），再用 `checkPostFreezeNewEdges`（`project/role-run.js:621`）。冲突标志是 `hasConflict` / `discardParallelDiffs`，该函数不返回通用错误码。回收涉事进程、废弃并行差异。按经重算 DAG 与阶段约束复核 `serialOrder`，有环或方向不明退回草案。卡内重做用新私有副本和代次。新增依赖若变更已批契约、增加范围或耗费则调用 `stageDeltaCard` / `approveDelta`（`project/role-run.js:1662,1739`），将宿主复算所得路径、契约、调用数、顺序绑定原计划版本。即使契约 ID 未变，也要用签名及散列查出变化并要求差额审批。单项波次在 `checkPostFreezeNewEdges`（`:635`）会提前返回，宿主仍须复算实际图与契约变化，按同一授权比较处理；串行也不豁免扩权审批。 | C1 图、冲突和复算结果在宿主运行记录。卡控制器持差额卡，批准后宿主才以新修订重建授权及排波。 | `INVALID_DELTA` / `DELTA_MISMATCH` 拒暂存，`STALE_DELTA` / `STALE_REVISION` 拒批准。先捕获 C2 越界，真实越界差异禁止借差额卡转正。 |
| **D 盲测。** `runBlindTesterPhase`（`project/role-run.js:731`）组合 `buildInterfacePack`、`createTestRequest`、`createSubmission`、`reverifyAtFreeze`（`project/role-tests.js:209,325,699,928`）及 `verifyHostResolution`、`planScratch`、`materializeScratch`（`workers/role-test-adapter.js:73,227,393`）。宿主提供冻结契约、公开入口/桩、允许测试路径、用例/验收 ID。传输工具和历史均为空，私有会话只收接口包。测试落独立宿主暂存，源码只允许登记的公开入口、框架和桩。D 回传 `externalTestOwnership` 与测试发现、契约散列和用例记录给 E/F。 | D 的私有请求、提交和归属由宿主绑定阶段与契约，测试员仅收脱敏诊断（`sanitizeDiagnostic`，`project/role-tests.js:1090`）。 | `TESTER_CHANNEL_MISSING` / `TESTER_INVOCATION_FAILED` / `TESTER_FAILED` 或 D 源码、发现、冻结复验原码。契约重签用 `invalidateTestsOnContractChange`（`project/role-tests.js:892`）使旧测试失效。运行测试的沙盒可以读冻结实现，异厂复核查动态读取和依赖，拒绝使用实现内容作为预期值或空断言。 |
| **E 归因与回退。** `decideRoleRecovery`（`project/role-run.js:898`）→ `createRecoveryStore` / `attributeFailure` / `decideActionForCategory`（`project/role-recovery.js:1331,613,1056`）。使用宿主隔离/进程/调用证据、稳定验收 ID、C2 归属、C1 图和 D 测试归属。F 用 `computeRollbackGroup`（`project/role-integration.js:888`）按实证最小依赖组及下游回退。仅测试问题时从 D 盲测重做。证据冲突或图不能定界时退到最近完整通过的检查点，停派逐项核对。 | E 持久化稳定问题键、动作和轮次，项目管理器持检查点、候选来源、父树与消费回执。 | 硬阻断走 `stop_hard_block`，归属缺失走 `hold_pending_test_evidence`，无法证实走 `stop_incomplete_evidence`。限频走 `wait_cooldown` / `skip_channel`，先确认恢复时间或卡内替代渠道。环境先 `repair_temp_env`，合格后才可 `fallback_same_tool_model`。过大按验收 ID 和归属拆待办 `split_pending_tasks`，扩权 `require_delta_card`。弱能力需复现或可信异厂证据，才可 `reassign_member` 至卡内同价位非付费异厂渠道。超轮或预算停在 `stop_stuck` / `pause_for_owner`。 |
| **F 阶段合成与同树证据。** 每个无冲突波次以及 D 测试候选按 `mergeCandidates`（`project/role-integration.js:624`）核拓扑、旧哈希、候选内容、租约消费并写私有树。用 `commitStage` 回调（同文件 `:758`）持久提交阶段树与消费回执引用，只有完成的阶段才交给下一波。冻结最终树，复用 `evaluateCandidate`（`project/candidate-gate.js:1088,1263–1310`）查整树、凭证及测试配置。用可信基线命令及批准的附加发现步骤，`runProjectTests`（`project/test-runner.js:645`）以 `requireIsolation:true` 在冻结树副本中执行。R11 需在运行器清理副本前实算实际执行副本的前后树，沿用 `walkTree` / `computeCandidateTreeHash`（`project/candidate-gate.js:226,479`）对齐冻结口径并检查文件模式清单。现有测试树散列沿用快照口径且后置扫描的是来源目录（`project/test-runner.js:398–461,731–741`），两份素材均需清点，读漏文件或后置扫描失败即无有效证据。运行器回传宿主进程退出、实际执行清单和散列。执行器必须能证明必需用例实际执行，仅发现或列出用例不足。复用 `runIndependentReview`（`project/run.js:1256`）取得同树、同 diff、按验收 ID 核定的异厂证据。宿主把覆盖完整的 `pass` 复核结果与原件摘要绑定树和 diff，转成 F 所需 `approved` 证据（`project/run.js:1676–1694`、`project/role-integration.js:832–857`）。`verifyReleaseEvidence`（`project/role-run.js:916`）用宿主核定步数及 `evaluateReleaseGate`（`project/role-integration.js:801`）核验。失败回 E，凡重建树均重跑闸门、全量测试和异厂复核。 | F 的私有阶段索引持父树、路径来源/归属、冻结树、差异散列及消费回执，宿主保存进程证据和复核原件/摘要。 | `LEASE_CONSUME_FAILED`、`STAGE_COMMIT_REJECTED`、`MISSING_CONSUMPTION_RECEIPT` 禁止推进阶段。`MISSING_TEST_STEP_PLAN`、`TESTS_PARTIAL`、`TESTS_FAILED`、`REQUIRED_CASES_MISSING`、`TEST_TREE_MISMATCH`、`POST_TEST_TREE_MISMATCH`、`REVIEW_TREE_MISMATCH`、`REVIEW_DIFF_MISMATCH` 或 `REVIEW_REJECTED` 均无合并卡。 |

`mergeCandidates` 目前先消费单项租约，再写私有合成树（`project/role-integration.js:690–725`）。宿主只能从已提交的阶段树与回执集合恢复。部分消费、私有树写失败或提交失败时停在检查点，按 C2 `recover`（`project/role-scope.js:974`）核对 `pending`、已消费回执与阶段提交记录。相同代次和差异只复用已有回执。已作废候选和半成品树不能成为下轮父树。阶段交接用 C2 `handoff`（`project/role-scope.js:876`）完成旧租约终止与下一阶段授权。

## 4. 合并批准、发布及 GF4R 修法

1. **暂存与批准。** 仅在 F 的测试、异厂复核、消费回执和验收证据都对齐最终树后，调用 `stageMergeCard` / `createMergeConfirmationCard`（`project/role-run.js:1807,1007`）。差异和敏感操作由宿主按真实基线及冻结清单导出，`describePublishOperations`（`workers/qoder-writer.js:1097`）生成逐文件旧/新哈希和操作。合并卡绑定计划、绑定代次、模式、两棵树、差异和敏感项。空差异在宿主无变更结案，禁止构造空日志发布。移位两端均须审批。现有发布清单和续撤只按内容哈希描述操作，纯 `chmod` 等不能完整往返的差异首版返回 `PUBLISH_DIFF_MISMATCH`，保留 C2 的识别与否决能力。后续扩展须同时覆盖模式感知的发布、对账和回滚。
2. **生产执行器。** 双窗共用 `main.js:1520–1539` → `approveRoleSplitMerge`（`project/run.js:10384`）→ `approveMerge`（`project/role-run.js:1902`）。由项目管理器从当前卡绑定的私有发布材料构造宿主 `apply`；缺材料/执行器仍返回 `APPLY_REQUIRED`。`validateMergeReceipt` / `publishWithMergeReceipt`（`project/role-run.js:1049,1132`）校验老板及卡、范围、基线/最终树和敏感项后进入协调器 `publishOnce`（`project/role-integration.js:1707`）。维持「项目运行锁 → 绑定发布锁」顺序。在绑定发布锁内复验卡和绑定、准入、真实基线、冻结暂存、同树证据与操作清单，并按第 5 节把真实基线快照和操作意图持久化。`publishFrozenToBinding`（`workers/qoder-writer.js:948`）复用安全写入/删除、暂存复验和逐项敏感审批。传 `requireSensitiveApproval:true`，用同一张合并回执适配其路径、操作和散列的批准输入。每次写前用其 `onBeforeApply` 核对意图及当下旧哈希，把批准的旧哈希或预期不存在一并交给 `writeSafeFileAtomic` / `deleteSafeFile`（`project/files.js:775,863`），写后核对目标内容和模式并保存宿主操作回执，整树重新实算为最终散列后才由协调器 `complete` 生成唯一发布回执。不能拿发布器返回的冻结树散列当作真实目录的后置扫描。`CONCURRENT_WORKSPACE_EDIT`、`FROZEN_STAGING_TAMPERED`、`PUBLISH_DIFF_MISMATCH` 均挡写。并发返回同一已完成回执或 `PUBLISH_IN_PROGRESS`，中断需对账时返回 `RESUME_REQUIRED`。
3. **GF4R P2。** 当前首次校验直接用字符串键匹配、迟到路径把请求对象的 `id` / `path` 转键（`project/role-run.js:1049–1088,1860–1889,1950–1962`）。在 `main.js:1531` 原样转发批准项输入，由首次、并发和迟到回放共用一个严格解析入口。缺省只在无敏感项时等价于空数组，显式提交必须为非空白字符串的数组（无敏感项可交空数组），值保持卡上原始键。对象、混合类型、空白、额外项和缺项统一 `SENSITIVE_OP_UNAPPROVED`，输出是校验过并排序的键集合。宿主生成的敏感操作对象仍用其可信键作比较。回放额外保持原审批指纹、群、绑定代次、模式版本、计划/卡版本和批准键一致。错误路径不返回回执。回归覆盖对象首次、发布中及发布后三种时点，合法字符串以及缺项/多项，`applyCalls` 只增加一次。
4. **GF4R P3。** `approveMerge` 的所有成功请求当前都写 `lastPublishState`（`project/role-run.js:1970–2023`）。将审计结案限定为该发布键的实际发布赢家 `published:true && !duplicate`，按捕获的卡标识/版本和 `publishId` 只结一次。重复成功只回原回执，不能改结案状态、回放缓存、待批位或错误状态。赢家成功但 A 已被 B 替换时保留 B，审计 A 的 `PENDING_CARD_REPLACED`；绑/模式变更时记 `BINDING_OR_MODE_CHANGED`，不复活 A 的回放资格。维持 GF4 的待批位和作用域守卫。故障注入验证重复请求最后返回时，赢家的 `published:true`、`settled:true`、相同回执与无跳过原因均保持。

## 5. 快照与启动自动续撤（H P2-3）

- **快照先于真实写入。** 在发布锁内复验阶段基线未变后用 `createSnapshot`（`project/snapshot.js:178`）生成 *发布前* 真实快照并用 `verifySnapshotIntegrity`（`:1010`）逐项验原字节。用项目快照本身的 `treeHash` 校验快照完整性，再用 `computeCandidateTreeHashFromEntries`（`project/candidate-gate.js:496`）按 F 的过滤口径重算发布基线散列并与卡比较。两个散列覆盖口径可能不同，分别存储。归档位于宿主备份根，日志 `begin` 关联受限的快照引用、摘要与绑定身份（项目 ID、真实路径、设备号/inode、绑定代次、运行/发布键），快照清单与原字节或快照存储引用须确保持久落盘。再持久写入 `applying`、操作和旧/新哈希，随后才开放首次写入。使用 `project/run.js:3199–3235` 的宿主读取校验方式加载清单，以安全标识符解析到备份根并核对路径、身份和摘要。快照保存或引用失败保留 `BACKUP_*` / `SNAPSHOT_*` 原因，真实目录零写入。快照至少保留至日志不再需要续撤，正常撤销仍沿原保留期。
- **让中断保持可恢复。** `publishOnce` 当前先 `journal.begin` 再给 `apply` 只读日志，失败和异常直接 `abort`（`project/role-integration.js:1770–1787`）。实现时在该协调器扩展宿主的锁内预备和逐项意图/回执记录能力，沿用 `createPublishJournal` 的 fsync 和同一绑定锁（同文件 `:960,1021–1088,1281`）。写前登记对应操作，写后记核验回执。进程若死在两者之间，仍按真实旧/新哈希恢复。已确认零写入或已核验全部撤回才结普通失败；部分提交、核验未完成、回滚失败和写后未记账继续保持 `applying`，交同一协调器对账；若改动归属不明，走既有 `EXTERNAL_EDIT_CONFLICT` 锁定。若需增加日志字段，v2 既有记录保留兼容读法和原拒绝策略。无可信快照引用的遗留 `applying` 应保持 `RESUME_REQUIRED` 待核实，不凭当前树补拍原始快照。
- **启动扫描。** `project/spaces.js:536,629–643,1472` 加载宿主绑定后，由 `app.whenReady`（`main.js:3413`）扫描与真实 `dataDir` 一致的已知绑定日志。用 `listSpaces` / `getSpaceMeta`（`project/spaces.js:777,796`）或同源宿主绑定索引枚举，覆盖非当前群、归档但仍可验证的绑定及其遗留 journal。路径沿用 `bindingPublishPaths`（`project/role-run.js:182`）及项目管理器的 `dataDir` 选择（`project/run.js:3140`），按可信物理身份去重，校验宿主索引与存量日志的关联。未能对应真实绑定的日志留待老板核对。各绑定先进入恢复态，所有写入口在清点完成前返回 `RECOVERY_PENDING`。坏绑定保留 `BINDING_MISSING` / `BINDING_CHANGED`，不让它阻塞其他健康绑定。启动扫描和显式 `roleSplit:recover` 共用宿主恢复入口，恢复旧事务不受「允许发起新 R11」开关阻挡，也不给新运行准入。
- **按发布键加载与续撤。** `recoverStalePublishLock`（`project/role-run.js:315–414`）用 `defaultProbeLockOwner`（`:225`）核 PID 和 UTC 启动时间，只在确认死进程后回收其锁。实现时给 `recoverStalePublishLock` 接入逐键快照解析，在当前绑定的项目锁及协调器互斥内对每条 `applying` 调用 `resumeInterruptedPublish`（`project/role-integration.js:1189`），传入校验通过的真实 `baselineSnapshot`。恢复与发布沿用同一绑定锁，回收旧锁后须重新取得锁并重扫，避免两个进程交错。`reconcileJournalOps`（`:1146`）用写前意图和实际旧/新哈希识别未写、已写和外部编辑。新记录中没有写前意图的路径仍应等于原状态，差异按外部编辑处理。随后用 `rollbackPartialPublish`（`project/snapshot.js:1290`）逆序只恢复实际触及项，整轮对账后 `markRolledBack`。`completed` 只读回执，`JOURNAL_VERSION_UNSUPPORTED`、`LEGACY_LOCK_NEEDS_MIGRATION`、`BINDING_LOCKED`、锁归属不确定或缺/坏快照保留原日志并停止该绑定的新写。外部编辑不覆盖，老板通过既有 `unlockPublish`（`project/role-run.js:2041`）带理由处理锁。启动时同步回收可证明的孤儿进程并用 C2 `recover` 关闭旧代租约；无证据的在途模型调用保持账本占位。恢复成功只对账，下一次发布仍需有效审批。

## 6. 实现行建议

下列编号和文件归属为建议。开工前先固定宿主内部接口，包括可信计划及实际回显证据、运行/卡认领、发布预备和逐键快照加载的入参与失败协议。I1、I2、I3 的文件可并行实施；I4 可并行写编排和夹具，最后依赖前三行通过后做真实接通验收。每行写手为 DSH Flash，复核可由 Codex（OpenAI）承担，或在可用后换另一家。Codex 不承担安全类编写。Kiro 12-01 前不可用，Gemini 12-03 前不可用；缺异厂复核则等待。这里的执行者池用于实施行，生产三角色仍按第 2 节验证实装适配器。

| 行与独占文件 | 依赖 | 验收与变异点 | 真机测试点 |
|---|---|---|---|
| **R11-I1 可信提案、适配器证据及主进程入口**。`main.js`、`workers/index.js`、新 `project/role-host-evidence.js`、新 `test/r11-role-host-evidence.js`。DSH Flash → Codex。 | H 已完成；依 I2/I3/I4 的内部调用协议，可独立验收证据及 IPC。 | 省略/伪造输入、`dispatchAllowed:false`、组/卡重放、适配器版本/能力/回显缺失及同厂实际回显均拒绝。变异：接受 renderer tier、用请求模型补回显、只比较第一位实现写手。 | Electron 双窗伪造字段及切群，使用实装适配器验证版本/能力与可信回显；合法卡仍可出，未完成分类不能批准。 |
| **R11-I2 卡控制器、统一审批和只结案一次**。`project/role-run.js`、`test/r11-role-run.js`。DSH Flash → Codex。 | H 已完成；使用 I1 证据/I3 执行恢复协议，专项可先用受控宿主依赖验收。 | 计划只认领一次，校验重算差额，敏感项在首次、并发、迟到使用同一规则，保留 GF4 的作用域/新卡守卫。变异：回放把对象转键、重复成功覆写审计、新卡被旧响应清空。 | 两窗并发同卡、在途换模式/换卡、迟到和伪对象审批，检查发布次数、结案审计、原回执和当前待批位。 |
| **R11-I3 生产发布、快照及逐绑定续撤**。`project/role-integration.js`、`project/snapshot.js`、`workers/qoder-writer.js`、新 `project/role-publish-host.js`、`test/r11-role-integration.js`。DSH Flash → Codex。 | H 已完成；与 I2 固定快照解析和绑定锁接口，I1 启动连接按协议调用。 | 快照验真、意图先于写、逐项核旧/新哈希、整树后置核验、持久回执、外部编辑锁定。变异：快照传 null、写前省略对账、失败提前 `abort`、恢复强占未知进程锁。 | 临时真实项目依次修改、删除、新增；写一部分后终止宿主并重启，核原字节和外部编辑。再验坏快照、旧日志、不同绑定和双窗只发布一次。 |
| **R11-I4 计划批准到同树证据的编排及电子端串接**。`project/run.js`、`project/test-runner.js`、新 `project/role-execution.js`、`test/integration.js`、`test/unit.js`、`test/r9-isolation.js`。DSH Flash → Codex。 | I1/I2/I3 接口固定即可并行开发，三行验收后完成生产入口全链验收。 | 分工卡才启动写手，两种 C2 防线、C1 差额串行、盲测隔离、四类 E 恢复、F 证据和完整用例见证。变异：越界继续、C1 新边继续并行、无差额批准重跑、复用旧树绿灯、缺复核或实例实报失败仍出合并卡。完整注册专项并保留既有测试。 | Electron 两窗正常批准驱动真实沙盒中的测试写手、真实测试进程和受控复核，走生产合并执行器。验证批准前零外调、合并批准前真实树不变，切群和重复响应只结案一次。 |

## 7. 上线条件与本行验证

四条接线行全部验收后，按 R11-H 再跑一次全链验收。记录全量单测、集成与专项计数及任何原生 skip，保留分级、权限、隔离、异厂回显、差额、预算、同树、敏感批准、双窗并发和自动续撤的正反证据与变异结果。真机使用 Electron、实际沙盒和临时项目，按合成卡控制付费调用；要核真实厂商回显时只在另行获批的合成项目、卡内额度执行。必须经生产入口从分工批准跑到真实目录最终散列和单次发布回执，并证明重启能按绑定恢复修改和删除的原字节。测试替身可以替换模型传输，生产编排和发布执行器必须走实装路径。

验收报告须登记实现版本、归档报告 SHA-256 与工具 ID、版本、能力及实装验收指纹。H 式验收通过、Muse 审核后，受信宿主才更新 `PRODUCTION_ACCEPTANCE_MANIFEST`（`project/role-admission.js:48`）、对应持久记录及按群的 `autonomyEventsV2`。缺失、失配、变更或证据不足时继续关闭新派工，恢复层可清理已持久化的旧事务。

本行核对了调用点、失败码、四条实现行的文件归属与验收条件。原样运行 `npm run test:integration`，在独立副本和临时 HOME 中重跑退出 0，**46 passed、0 failed、7 skipped**，7 条来自套件既有默认条件。首次 Electron 启动收到 `SIGABRT`，重跑使用同一隔离副本。`npm test` 的既有夹具会调用 Git（`test/project.js:63,164`），本行遵照禁令未启动全量单测。集成结果用于确认现有控制面，本行的生产接线仍待实现和验收。

## 8. 协调差额交负责人（R11-I5A12 换思路）

老板不再为 AI 之间的接口或依赖协调反复点确认卡，首版将**红线确认**与**内部协调**明确分离：

1. **老板只在红线收卡（一条不松）**：
   - **删除**：纯删除任务在出卡/分类阶段程序拒派（`DELETE_ONLY_UNSUPPORTED_V1`）；有写有删任务合并发布前仍须老板逐项确认删除敏感项（`R9-DEL`）。
   - **花钱与超预算**：波前剩余工作额度不足、写手耗尽预算、D 前总额度闸门或付费模型升级一律停下弹卡，写手/测试员零调用。
   - **文件夹外与越界写**：批准写集之外的文件改动或符号链接（`WRITE_NOT_APPROVED` / `addedPaths`）立即中止或弹卡。
   - **外部依赖变更**：新增未解析外部包引用或修改 `package.json` 依赖声明（`addedUnresolvedPackages` / `manifestDependencyChanges`）继续弹差额卡。
   - **合并发布**：冻结树写入真实目录前必须经老板签发合并确认回执。
2. **接口是否变化改为沙箱运行时实测**：
   - 在与盲测同口径的沙箱子进程内（私有副本只读、Node `--permission --allow-fs-read=<sandboxRoot>` 禁止写副本外与衍生子进程、覆写 `net/http/https/tls/dgram/dns/fetch/WebSocket` 彻底断网、`detached: true` 超时按进程组 `SIGKILL` 强杀），分别加载基线与候选文件（自动适配 CJS `require` / ESM `import`）。
   - 提取运行时导出形状：属性名全集（含不可枚举属性与 Symbol 键）、类型、函数参数个数（`length`）、类与普通函数区分、数组长度与元素形状，嵌套限深 3 层。
   - 两边形状不同、候选加载失败而基线成功、或加载超时均判定为接口变化；两边都加载失败或新增文件时，只要存在导出写法或语法解析失败即按接口变化处理。函数返回值变化属行为而非接口，交由后续测试验证。AST 骨架与静态导出面仅保留作卡面与日志说明，不再作放行/拦截闸门。
3. **协调类差额（接口变化、新增内部依赖边）程序自动处理**：
   - 写后 C1 仅检出协调类差额（无任何红线命中）时，宿主用现有 C1 依赖图（基线图 ∪ 候选合并图）与契约端点查找本计划里引用了变动文件的其他任务：
     - **无其他任务引用**：直接放行，由后续合成树全量测试与异厂复核兜底，不打扰老板。
     - **有其他任务引用**：把受影响的任务按确定顺序排到后面串行重做，并在其新私有副本中叠加已产出的新版本文件；每次重做启动前仍必须通过波前预算闸门。
   - **自动重做上限与停卡兜底**：同一任务每个计划最多自动重做 **1 次**；若再次对不齐（需要第 2 次自动重做）或重做前预算不足，则立即停下弹一张差额卡（原因标明「AI 之间对不齐」或预算不足），D 零调用，交老板裁决。

