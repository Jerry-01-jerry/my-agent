# R11-I3 复核报告（R11-I3R）

## 起因

R11-I3（Gemini）交付了「生产发布、快照与逐绑定续撤」：新模块 `project/role-publish-host.js`，改 `project/role-integration.js`、`project/snapshot.js`、`workers/qoder-writer.js`，测试 `test/r11-role-integration.js`。本行按 `docs/round11-orchestration.md` 第 4 节第 1、2 条、第 5 节与第 6 节 I3 行逐条复核，并**自己在 /tmp 副本里做变异**，确认这些防线是不是真有回归网兜着。

结论先说：**设计与代码逐条对得上，测试与全量回归全绿，14 条变异抓住 10 条，存活 4 条**——其中 3 条是真防线没有回归网（M09/M11/M12），1 条不可触达（M10）。另查出 1 条 P2：**用真实项目锁管理器接线下，两窗单飞拿不到「同一张回执」**（第二窗直接被 `PROJECT_LOCKED` 拒掉），建议交给 I4 接线时定夺。整体判：**可以进待验收**，上述三条缺网建议由 I3F（或 I4 接线行）补回归。

## 改了什么

只新增本文件 `docs/review-r11-i3.md`，并把 `tasks/BOARD.md` 里 R11-I3R 行的状态由「可做」改成「待验收」。**没有改动任何代码、测试、界面文件**；`project/role-integration.js` 等四份源码在 `/tmp` 副本里被变异过，真实仓库里一个字节没动（每条变异后都从 `/tmp/r11i3r-pristine/` 恢复并复跑基线 62/0）。全程未跑任何 git 命令，未读 `.env`。

---

## 1. 实跑证据（真实仓库，串行）

| 命令 | 结果 |
|---|---|
| `time node test/r11-role-integration.js` | **62 passed, 0 failed**（real 0m3.559s） |
| `npm test`（= `node test/unit.js`，含 `test/unit.js:1067` 注册的 r11 专项） | **801 passed, 0 failed**，exit 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration`（= `electron test/integration.js`） | **46 passed, 0 failed, 7 skipped** |

与 BOARD 记的「单测 801/0、集成 46+7」一致；`test/unit.js:1067` 确实 `await require('./r11-role-integration').runRoleIntegrationTests(test)`，62 条已进全量。

## 2. 逐条核对设计（第 4 节第 1、2 条、第 5 节）

| 设计要求 | 代码位置 | 判定 |
|---|---|---|
| ① 批准 → 拍真实快照 → 冻结复算 → 同一绑定发布锁内单飞 → 写后独立复算 → 同一张回执 | `project/role-publish-host.js:169` `executeProductionPublish`；`prepare` 内 `snapshotMod.createSnapshot(..., tag:'role-publish')` + `verifySnapshotIntegrity` + 两套口径比对（`baselineCandidateTreeHash` vs `mergeCard.baselineTreeHash`）+ `opsMatchMergeCard`；`apply` 内写后 `candidateGate.walkTree(binding.realPath)` → `computeCandidateTreeHash(postWalk)` 与 `mergeCard.finalTreeHash` 比对（:427）；发布锁由 `project/role-integration.js:1897` `claimLock` 持有 | 符合 |
| ① 两窗只真发布一次、拿同一张回执 | `publishOnce` 的 `existing.phase===APPLYING && lockHeld()` 走 `waitForCompletion` 回原回执；`COMPLETED` 直接回 `duplicate:true` | 代码符合；**接真实项目锁时有 P2，见第 5 节** |
| ① 锁序：项目运行锁 → 绑定发布锁 | `role-publish-host.js:226` `lockManager.acquire(binding,{owner:mergeCard.publishKey,kind:'run'})` 在 `coordinator.publishOnce` 之前，`finally` 释放；恢复侧同为 `kind:'recover'` → 绑定锁，同序无死锁 | 符合（测试 ① 断言 `lockOrder[0]==='project-lock:run'`） |
| ① 空差异不构造空日志 | `role-publish-host.js:200` 起 `mergeCard.ops.length===0` 直接返回 `noOp` 回执，不碰 journal | 符合（测试 ②） |
| ① 纯 chmod 差异拒 `PUBLISH_DIFF_MISMATCH` | `workers/qoder-writer.js` `findModeOnlyDiffPaths` + `publishFrozenToBinding` / `describePublishOperations` 双入口拒 | 符合（测试 ②） |
| ② `applying` + 写前意图（旧/新哈希）先落盘 | `qoder-writer.js:1115` `onBeforeApply({index, op, relPath, beforeHash, afterHash, mode})` 在 `writeSafeFileAtomic(...)`（:1118-1124）之前；host 侧顺序＝`readSafeFile` 复核旧哈希 → `recordIntent(step)`（`journal.recordOpIntent` → append+fsync+目录 fsync）→ `onBeforeOp` | 符合 |
| ② 写后回执 | `onAfterApply` → `recordReceipt` → `journal.recordOpReceipt`；回执 `opReceipts` 逐项 | 符合（测试 ①） |
| ② 部分写入失败保持 `applying`、不盲目 abort | `role-integration.js:1973-1979` `keepApplying = result.keepApplying===true || failCode==='RESUME_REQUIRED' || (intentsRecorded>0 && zeroWritesConfirmed!==true && rollbackVerified!==true)` → 返回 `{code:'RESUME_REQUIRED', phase:'applying'}` 不 abort | 符合（测试 ③） |
| ② 未登记意图路径被外部改动即锁绑定 | `reconcileJournalOps`（:1213）`trackIntents` 分支：`UNINTENDED_PATH_MODIFIED` → `resumeInterruptedPublish` `journal.abort({reason:EXTERNAL_EDIT_CONFLICT})` 返回 locked，零字节写 | 符合（测试 ④） |
| ⑤ 缺/坏快照不补拍 | `role-publish-host.js:632-638` `if (!snapRes.ok) { resumed.push({code:'RESUME_REQUIRED', error: snapRes.error}); continue; }`——恢复路径没有任何 `createSnapshot` 兜底；`resolveSnapshotForJournalRecord`（:466）依次校验 snapshotRef 存在、`loadVerifiedSnapshot`、`baselineTreeHash === snapshotRef.baselineCandidateTreeHash` | 符合（测试 ⑤） |
| ⑤ 死锁回收 / 存活或不确定不清 | :594 `if (!probe || probe.status !== 'dead')` → `RESUME_REQUIRED` 且锁文件保留；dead 才 `fs.rmSync`（:603）+ `appendLockReclaimedV2`（:606，手写 v2 记录 + fsync）+ `claimLock` 重抢（:612，失败回 `PUBLISH_IN_PROGRESS`） | 符合（测试 ③⑥） |
| ⑤ 逐绑定扫描 / 坏绑定不阻塞 / 孤立 journal 上报 | `createBindingRecoveryHost`：逐绑定 `try/catch`，失败设 blocked 继续；summary `{total,recovered,locked,failed,unmatched}`；`UNMATCHED_BINDING_JOURNAL` 不删不迁；`assertBindingReadyForWrite` pending/blocked 拒绝写 | 符合（测试 ⑦） |
| `snapshot.js` 加固不误伤旧清单 | `computeTreeHash` 公式**没动**（`docs/handoff-r11-f.md:46` 明确「含 mode 的口径没动」）；新增 `snapshot.projectId === binding.projectId` 与清单 treeHash 复核都用清单自身字段；`writeJsonAtomic` 用 `O_CREAT|O_EXCL|O_NOFOLLOW`，`snapDir` 含时间戳+随机不撞车 | 符合 |
| `qoder-writer.js` 旧调用方行为不变 | `verifySensitivePublishApproval` 新增的 `baselineCandidateTreeHash` 校验是条件式（`if (ownerApproval.baselineCandidateTreeHash)`），`project/run.js` 三处旧 `ownerApproval` 不带该字段→跳过；返回字段 `writtenCount/deletedCount/treeHash/appliedOps/opReceipts` 全保留；`onBeforeApply` 签名向后兼容 | 符合（`npm test` 801/0、集成 46/0 覆盖 r9-wiring/r10-alternatives 旧链路） |

## 3. 八个重点项

| 重点 | 结论 |
|---|---|
| 锁序 | 项目运行锁先于绑定发布锁，恢复路径同序；无反向持锁路径 |
| 写前意图先于写入 | `qoder-writer.js:1115` 在 `writeSafeFileAtomic`（:1118）之前，且 host 用 `recordIntent` 同步 fsync 后才继续 |
| 部分写入失败保持 applying | `role-integration.js:1973-1979` 三条件任一即保活；`abortWithRollback` 在 `disableAutoRollback` 下返回 `keepApplying/zeroWritesConfirmed/rollbackVerified` |
| 缺/坏快照不补拍 | `role-publish-host.js:632-638` 只 `continue`，无兜底拍快照 |
| uncertain 锁不清 | :594 只认 `status==='dead'`，`alive`/`uncertain` 都 `RESUME_REQUIRED` 且保留锁文件（测试 ⑥） |
| 坏绑定不阻塞健康绑定 | 逐绑定 catch → blocked，扫描继续（测试 ⑦ total=3/recovered=2/failed=1/unmatched=1） |
| snapshot.js 旧调用方 | 口径未变，`loadVerifiedSnapshot` 只加严格校验；`createSnapshot` 语义不变 |
| qoder-writer.js 旧调用方 | 新参数全默认关闭；旧 `ownerApproval` 不触发新校验；旧返回字段保留 |

## 4. 变异（我自己在 /tmp 副本里做的）

环境：`rsync -a --exclude node_modules --exclude .git --exclude .env --exclude logs ./ /tmp/r11i3r-copy/` ＋ `node_modules` 软链；四份原件备份到 `/tmp/r11i3r-pristine/`。副本基线先跑一遍：**62 passed, 0 failed**。逐条改源码 → 跑整套 `test/r11-role-integration.js` → 记录 FAIL → 恢复原件 → 下一条。脚本 `/tmp/r11i3r-mutate.js`，结果 `/tmp/r11i3r-mutation-results.json`。

**计数：TOTAL=14，CAUGHT=10，SURVIVED=4，ANCHOR_MISSING=0。**

| # | 文件 | 变异 | 结果 |
|---|---|---|---|
| M01 | role-publish-host.js | 跳过项目运行锁（`if (lockManager && holdProjectLock)` → `if (false)`） | CAUGHT ① |
| M02 | role-publish-host.js | 删掉 `recordIntent(step)`（意图不落盘就写） | CAUGHT ①③⑤ |
| M03 | qoder-writer.js | `onBeforeApply` 挪到写后（`if (typeof onBeforeApply === 'function')` → `if (false)`） | CAUGHT ①②③④⑤ |
| M04 | role-integration.js | `keepApplying` 强制 false（失败就 abort） | CAUGHT ③④⑤ |
| M05 | role-publish-host.js | 缺/坏快照时用当前树补拍 | CAUGHT ⑤ |
| M06 | role-publish-host.js | `probe.status !== 'dead'` → `=== 'alive'`（uncertain 也清锁） | CAUGHT ⑥ |
| M07 | role-publish-host.js | 坏绑定 `throw`（阻塞整轮扫描） | CAUGHT ⑦ |
| M08 | qoder-writer.js | `findModeOnlyDiffPaths` 恒 `[]`（放过纯 chmod） | CAUGHT ② |
| M09 | role-publish-host.js | `computeCandidateTreeHash(postWalk)` → `mergeCard.finalTreeHash`（写后整树实算造假） | **SURVIVED** |
| M10 | qoder-writer.js | 写后校验去掉 `postRead.mode !== mode` | **SURVIVED**（不可触达） |
| M11 | snapshot.js | `computeTreeHash(snapshot.entries)` → `snapshot.treeHash`（清单树散列自证） | **SURVIVED** |
| M12 | qoder-writer.js | 落盘去掉 `expectedSha256`/`mustNotExist`（最后一道 TOCTOU 闸） | **SURVIVED** |
| M13 | role-publish-host.js | 删掉 `recordReceipt(receiptItem)`（不回执） | CAUGHT ① |
| M14 | role-publish-host.js | 不回收死锁（`if (fs.existsSync(paths.lockPath))` → `&& false`） | CAUGHT ③⑥ |

### 存活变异的行为确认（探针 `/tmp/r11i3r-probes2.js`，pristine 基线对照）

pristine 基线：

```json
{"drift":{"ok":false,"code":"RESUME_REQUIRED","phase":"applying"},
 "integrity":{"ok":false,"error":"SNAPSHOT_CORRUPT"},
 "mode":{"ok":true,"error":null,"finalMode":"644"},
 "toctou":{"ok":false,"error":"CONCURRENT_WORKSPACE_EDIT","content":"EXTERNAL-EDIT\n"}}
```

- **M09**（写后重扫造假）→ `drift` 变 `{"ok":true,"code":null,"phase":"completed"}`：真实目录被外部改过，变异体照样当成功结案。**整树实算被换掉测试仍全绿 ⇒ 无回归网。**
- **M11**（快照清单树散列自证）→ `integrity` 变 `{"ok":true}`：篡改备份字节并把清单 sha256/size 同步改掉时，只剩 treeHash 一条能发现；去掉即放行。**无回归网。**
- **M12**（去掉 expectedSha256/mustNotExist）→ `toctou` 变 `{"ok":true,"content":"A1\n"}`：`onBeforeApply` 复核后被别的进程改成 `EXTERNAL-EDIT`，真实实现报 `CONCURRENT_WORKSPACE_EDIT` 且保留外部内容；变异体直接覆盖掉别人的编辑。**无回归网。**
- **M10**（去掉写后 mode 比对）→ 四条探针与 pristine 完全一致（`finalMode` 都是 `644`）：`project/files.js` 的 `writeSafeFileAtomic` 自己会强制 chmod，`umask 0o777` 也压不掉模式，所以 `postRead.mode !== mode` 在当前实现下**构造不出可触达场景**，属纯纵深防线；不是缺陷，只是没有（也不需要对它）回归用例。

## 5. 发现

### P2：接真实项目锁管理器时，两窗单飞拿不到「同一张回执」

`project/role-publish-host.js:183` 默认 `holdProjectLock = true`，:226 先抢**进程内**项目运行锁（`project/files.js:1144` `createProjectLockManager`：`active` Map 按 `${dev}:${ino}` + `pathsOverlap` 互斥，跨进程再加锁文件）。两个窗口在同一主进程里，第二窗 `acquire` 直接返回 `PROJECT_LOCKED`，`executeProductionPublish` 在 :232 就 `fail(...)` 返回，**根本走不到 `coordinator.publishOnce` 的 `waitForCompletion` 复用回执分支**。测试 ① 用的是恒 `{ok:true}` 的假 lockManager（还记录了 `lockOrder`），所以这条真实行为没有被看见。

用真实 `filesApi.createProjectLockManager({lockDir: temp})` 跑两次并发 `executeProductionPublish`（脚本 `/tmp/r11i3r-probe-lock.js`，pristine 副本）实测：

```json
{"a":{"ok":true,"code":null,"published":true,"receiptId":"rcpt-pub-de8412952ba69d62-7f4fb6f2"},
 "b":{"ok":false,"code":"PROJECT_LOCKED","published":false},
 "sameReceipt":false}
```

只真发布一次是成立的（A 赢），但 B 拿到的是错误而不是同一张回执，与设计第 4 节①「两窗同时点只能真正发布一次，**拿到同一张回执**」在真实接线（I4）下不符。建议二选一：**(a)** 接线方不传 `lockManager`（项目运行锁由上层统一持有），**(b)** 第二窗在 `PROJECT_LOCKED` 时回读 `coordinator` 的已完成回执再返回。补一条用真实 lockManager 的回归用例即可，别再用假锁管理器盖住。

### P3：`recordIntent`/`recordReceipt` 的 key 会被 `opInfo` 覆盖

`project/role-integration.js:1943`（以及 `recordReceipt` 同款）`journal.recordOpIntent({ key, ...opInfo })`——`key` 放在展开之前，回调若带 `key` 字段就会写到别的记录里。当前唯一调用方（host 的 `onBeforeApply`）传的是 `{index, op, relPath, beforeHash, afterHash, mode}`，不带 `key`，所以现在不出事；建议改成 `{ ...opInfo, key }` 把顺序钉死。

### P3：三条防线无回归网（见第 4 节 M09/M11/M12）

不是实现错，是测试缺口：改坏了测试照样全绿。建议在 `test/r11-role-integration.js` 补三条：
1. 写后真实目录被外部改（模拟：`onAfterOp` 里改一个已发布文件）→ 必须 `RESUME_REQUIRED` 且保持 `applying`（对应 M09）；
2. 篡改备份字节**并**同步改清单 `size/sha256`（只留 treeHash 兜底）→ `SNAPSHOT_CORRUPT`（对应 M11）；
3. `onBeforeApply` 里把目标改成别的内容 → `CONCURRENT_WORKSPACE_EDIT` 且外部内容一字不丢（对应 M12）。

## 6. 判定

- 设计第 4 节第 1、2 条、第 5 节：**逐条落实**，八项重点全部通过。
- 回归：62/0、801/0、46/0+7，与基线一致；旧调用方行为未变。
- 变异：14 条、抓 10、存活 4，其中 3 条为真实缺口（建议补网）、1 条不可触达。
- 遗留：1 条 P2（真实锁管理器下两窗单飞语义，交 I4 接线时定夺或由 I3F 补）、2 条 P3（参数展开顺序、三条回归网）。

处置建议：**R11-I3 进待验收**；P2/P3 由 I3F 或 I4 接线行吸收，其中 P2 必须在 I4 接线前定方案，否则两窗并发会直接报错。
