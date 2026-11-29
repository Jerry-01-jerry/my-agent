# R11-I3F 交付报告

## 起因

R11-I3R 复核（`docs/review-r11-i3.md` 第 4–5 节）在真实项目锁探针与 `/tmp` 副本变异中暴露三类问题：
1. **P2（真实项目锁下两窗单飞拿不到同一张回执）**：`executeProductionPublish` 持有真实 `createProjectLockManager` 时，两窗并发下第二窗在 `lockManager.acquire` 直接命中 `PROJECT_LOCKED` 失败返回，走不到 `coordinator.publishOnce` 的等待回读分支；原有测试使用了恒 `{ ok: true }` 的假锁管理器，掩盖了该行为。
2. **P3（三条防线缺少回归网：M09 / M11 / M12）**：I3R 变异测试中，写后整树实算造假（M09）、快照清单 `treeHash` 自证（M11）、落盘去掉 `expectedSha256`/`mustNotExist`（M12）三条变异在原 62 条用例下存活。
3. **P3（`recordOpIntent` / `recordOpReceipt` 展开顺序）**：`project/role-integration.js` 中 `journal.recordOpIntent({ key, ...opInfo })` 与 `journal.recordOpReceipt({ key, ...receiptInfo })` 将 `key` 放在展开之前，回调参数若携带 `key` 会覆盖协调器真实发布键。

## 改了什么

未触碰 `project/role-run.js`；全程未运行任何 git 命令，未读取 `.env`，未屏蔽任何测试。

### 1. `project/role-publish-host.js`
- **根因**：`executeProductionPublish` 获取项目运行锁遇 `PROJECT_LOCKED` 时直接 `fail('PROJECT_LOCKED')` 返回，未给同发布键的并发第二窗等待并回读协调器已完成回执的机会。
- **修法**：在 `!projectLock.ok` 且错误码为 `PROJECT_LOCKED` 时，先核对 `coordinator.journal` 格式版本有效，再检查当前记录或通过 `await coordinator.waitForCompletion(mergeCard.publishKey)` 等待并回读同发布键的 `COMPLETED` 记录；若该发布键已完成且日志格式版本仍有效，直接返回 `{ ok: true, published: false, duplicate: true, receipt: done.receipt, publishId: done.publishId }`（仍只真发布一次）；若超时仍未完成（例如真实锁被无关任务持有或主窗失败），照常返回 `PROJECT_LOCKED`。
- **回归测试名**：`R11-I3F P2：真实 createProjectLockManager 下两窗并发，第二窗等待并回读同一张回执且 applyCalls=1`。

### 2. `project/role-integration.js`
- **根因**：`createPublishCoordinator` 内部封装的 `recordIntent` 与 `recordReceipt` 使用 `{ key, ...opInfo }` / `{ key, ...receiptInfo }`，存在被调用方传入的 `key` 字段覆写的风险。
- **修法**：改为 `{ ...opInfo, key }` 与 `{ ...receiptInfo, key }`，钉死由协调器持有的真实发布键。
- **回归测试名**：`R11-I3F P3：recordIntent/recordReceipt 回调传入伪造 key 不得覆盖协调器真 key`。

### 3. `test/r11-role-integration.js`
新增 5 条回归用例（62 → 67）：
- `R11-I3F P2：真实 createProjectLockManager 下两窗并发，第二窗等待并回读同一张回执且 applyCalls=1`（使用真实 `filesApi.createProjectLockManager`，验证两窗均调用真实 `acquire`、第二窗真实命中一次 `PROJECT_LOCKED` 后等待回读同一张回执、`sameReceipt === true`、`applyCalls === 1`，同时覆盖无关任务占锁仍返回 `PROJECT_LOCKED`）。
- `R11-I3F 缺网回归（M09）：写后真实目录被外部改 → RESUME_REQUIRED 且保持 applying`（在 `onAfterOp` 改动真实目录文件，断言返回 `RESUME_REQUIRED` 且日志保持 `applying`）。
- `R11-I3F 缺网回归（M11）：篡改备份字节并同步改清单 size/sha256（仅留 treeHash 兜底）→ SNAPSHOT_CORRUPT`（同步篡改备份字节与清单单文件 `size`/`sha256`，验证 `verifySnapshotIntegrity` 与 `loadVerifiedSnapshot` 均返回 `SNAPSHOT_CORRUPT`）。
- `R11-I3F 缺网回归（M12）：onBeforeApply 后目标被外部改 → CONCURRENT_WORKSPACE_EDIT 且外部内容一字不丢`（分别覆盖 `modify` 的 `expectedSha256` 闸与 `add` 的 `mustNotExist` 闸，断言返回 `CONCURRENT_WORKSPACE_EDIT` 且外部内容原样保留）。
- `R11-I3F P3：recordIntent/recordReceipt 回调传入伪造 key 不得覆盖协调器真 key`（回调传入伪造 `key: 'spoofed-key'`，断言记录仍落于真实 key 且 `spoofed-key` 无记录）。

### 4. `tasks/BOARD.md`
- 仅将 `R11-I3F` 行状态由 `可做` 改为 `待验收`。

## 专项测试实跑证据

环境：Node `v24.22.1`（按看板说明，本沙盒仅记专项计数，全量 `npm test` 与 `npm run test:integration` 由老板本机复跑）。

| 命令 | 结果 |
|---|---|
| `node test/r11-role-integration.js` | **67 passed, 0 failed**（exit 0） |

## 变异测试实跑证据（`/tmp` 副本）

在 `/tmp/r11i3f-copy` 独立副本中执行（排除 `.git` / `.env` / `node_modules` / `logs`，软链 `node_modules`），逐条注入变异后运行完整 `node test/r11-role-integration.js`，每条结束后从 `/tmp/r11i3f-pristine` 恢复并复跑基线（测试完毕已清理 `/tmp` 副本）。

- 基线：`67 passed, 0 failed`（exit 0）
- 恢复后基线：`67 passed, 0 failed`（exit 0）
- **计数：`TOTAL=5, CAUGHT=5, SURVIVED=0, ANCHOR_MISSING=0`**

| # | 文件 | 变异 | 测试计数 | 结果 |
|---|---|---|---|---|
| M09 | `project/role-publish-host.js` | 写后整树实算造假（`computeCandidateTreeHash(postWalk)` → `mergeCard.finalTreeHash`） | 66 passed, 1 failed | **CAUGHT**（`R11-I3F 缺网回归（M09）`） |
| M11 | `project/snapshot.js` | 清单树散列自证（`computeTreeHash(snapshot.entries)` → `snapshot.treeHash`） | 66 passed, 1 failed | **CAUGHT**（`R11-I3F 缺网回归（M11）`） |
| M12 | `workers/qoder-writer.js` | 落盘去掉 `expectedSha256`/`mustNotExist`（最后一道 TOCTOU 闸） | 66 passed, 1 failed | **CAUGHT**（`R11-I3F 缺网回归（M12）`） |
| M15 | `project/role-publish-host.js` | P2 第二窗遇 `PROJECT_LOCKED` 不等待/不回读 coordinator 回执（`if (lockErr === 'PROJECT_LOCKED')` → `if (false)`） | 66 passed, 1 failed | **CAUGHT**（`R11-I3F P2`） |
| M16 | `project/role-integration.js` | P3 `recordOpIntent` 恢复 `{ key, ...opInfo }` 允许回调覆盖 key | 66 passed, 1 failed | **CAUGHT**（`R11-I3F P3`） |
