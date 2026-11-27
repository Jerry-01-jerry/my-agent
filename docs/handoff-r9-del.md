# R9-DEL 交付说明（Qoder 候选含删除/移动须老板确认）

## 起因

[round10-leader-autonomy-arch.md](file:///Users/a1/Desktop/my-agent/docs/round10-leader-autonomy-arch.md#L90) 在 ④ 节查出安全缺口（并经 Muse 11-27 19:20 亲查 [candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js#L1167-L1170) 确认）：Qoder 沙盒候选副本在 [candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js) 中虽然会计算 `diff.deleted`（含删除与移动/重命名导致的旧路径消失），但 `evaluateCandidate` 在判定 `status` 时只检查 `executableConfigFiles.length > 0` 与 `dependencyChanges.requiresHostRebuild`，`diff.deleted` 非空不影响 `status`，可直接判定为 `pass` 并允许静默发布。

本行严格按「先红后绿」补齐 `project/candidate-gate.js` 闸门判据，未运行任何 `git` 命令，未读取或修改 `.env` / 凭证文件，真实模型调用 0 次，未触碰任何禁改文件（含 `workers/qoder-writer.js`、`project/run.js`、`main.js`、`index.html`、`leader.html` 等）。

---

## 改了什么

### 变更文件清单（仅以下 4 处 + 任务板状态格）

1. [project/candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js)
   - **根因**：`evaluateCandidate` 未将 `diff.deleted` 纳入 `needs-owner` 判定，也未生成 `CANDIDATE_DELETES_FILES` reason 与确认卡删除清单行。
   - **修法**：
     - 在 `evaluateCandidate` 中新增 `deletedFiles = Array.isArray(diff.deleted) ? diff.deleted.slice() : []`（`MISSING_DIRECTORY` 早退分支同步补 `deletedFiles: []`）。
     - 当 `deletedFiles.length > 0` 时，向 `reasons` 追加 `{ code: 'CANDIDATE_DELETES_FILES', paths: deletedFiles.slice(), detail: '候选将删除或移动/重命名以下文件（' + deletedFiles.join('、') + '），必须经老板确认后才能发布。' }`。
     - 将 `needs-owner` 状态判定（现 [candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js#L1192)）扩展为 `executableConfigFiles.length > 0 || dependencyChanges.requiresHostRebuild || deletedFiles.length > 0`，硬拦截（`blocked`）与沙盒测试失败（`test-failed`）优先级仍保持在 `needs-owner` 之前。
     - 返回对象新增 `deletedFiles` 字段；`buildConfirmationCard`（[candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js#L918-L926)）新增 `删除/移动文件：N 个需要老板点头 —— ...` 清单行。
   - **回归测试名**：`R9DEL-1`、`R9DEL-2`、`R9DEL-3`、`R9DEL-4`、`R9DEL-5`、`R9DEL-6`。

2. [test/r9-del.js](file:///Users/a1/Desktop/my-agent/test/r9-del.js)（新建）
   - `R9DEL-1`：候选删除普通文件 → `status === 'needs-owner'`、`requiresOwnerApproval === true`、`reasons` 含 `CANDIDATE_DELETES_FILES` 与全部被删相对路径、`confirmationCard.lines` 列出清单，并逐文件散列校验 `baselineDir`（真实项目目录）确认前零写入、零删除。
   - `R9DEL-2`：候选移动/重命名普通文件 → 旧路径进入 `diff.deleted` / `deletedFiles` / `CANDIDATE_DELETES_FILES`、`status === 'needs-owner'`，确认前 `baselineDir` 零写入。
   - `R9DEL-3`：开启 `runTests: true` 跑真沙盒测试通过时，含删除仍判 `needs-owner` 且 `baselineDir` 零写入；沙盒测试失败时判 `test-failed`（`releaseAllowed === false`）。
   - `R9DEL-4`：只新增与修改普通文件、无删除 → 仍为 `pass`（`requiresOwnerApproval === false`），不误伤、不触发 `CANDIDATE_DELETES_FILES`。
   - `R9DEL-5`：含删除同时命中硬拦截（`CREDENTIAL_LEAK`）→ `blocked` 优先于 `needs-owner`（`releaseAllowed === false`），`baselineDir` 零写入。
   - `R9DEL-6`：基线含 `.my-agent/` 宿主元数据而候选不含该目录 → 仍为 `pass`，不误判删除。

3. [test/unit.js](file:///Users/a1/Desktop/my-agent/test/unit.js#L1052)
   - 在末尾追加一行：`await require('./r9-del').runR9DelTests(test);`。

4. [docs/handoff-r9-del.md](file:///Users/a1/Desktop/my-agent/docs/handoff-r9-del.md)（本交付文件）及 [tasks/BOARD.md](file:///Users/a1/Desktop/my-agent/tasks/BOARD.md)（仅改 `R9-DEL` 行状态格为 `待验收`）。

---

## 停下问 Muse：需改其他文件才能打通的生产端确认卡缺口

按任务要求，发现需改 `project/candidate-gate.js` 之外的文件时**先停下写进交付问 Muse，未擅自修改**：

1. **`workers/qoder-writer.js:541-557`（高优先级，生产端 `runTests: true` 链路会覆盖 `needs-owner`）**
   - 在 `evaluateFrozenCandidateWithBaseline` 中，第 420 行先以 `runTests: false` 调用 `evaluateCandidate` 得到 `staticRes`（此时含删除的候选会正确得到 `staticRes.status === 'needs-owner'` 与 `CANDIDATE_DELETES_FILES`），但当 `runTests: true`（生产路径 [project/run.js:4444](file:///Users/a1/Desktop/my-agent/project/run.js#L4444) 调 `writeRun.evaluateGate(...)` 的默认路径）时，[workers/qoder-writer.js:541-550](file:///Users/a1/Desktop/my-agent/workers/qoder-writer.js#L541-L550) 重新计算 `status` 时只检查了：
     - `staticRes.executableConfigFiles && staticRes.executableConfigFiles.length > 0`
     - `staticRes.dependencyChanges && staticRes.dependencyChanges.requiresHostRebuild`
   - **未检查 `staticRes.requiresOwnerApproval` 或 `staticRes.deletedFiles?.length > 0`**，导致仅删除/移动普通文件（未改可执行配置或依赖）在生产侧测试通过后会被第 549 行覆写回 `status = 'pass'`、`requiresOwnerApproval = false`，从而跳过 [project/run.js:4682](file:///Users/a1/Desktop/my-agent/project/run.js#L4682) 的确认卡暂停。
   - 因 `workers/qoder-writer.js` 正由 `R9-L9F` 并行修改且属本行禁改文件，本行已停手未动。建议 Muse 在 `R9-L9F` 验收后另开小行补齐 `qoder-writer.js:543-546` 判定并补充 `evaluateFrozenCandidateWithBaseline` 带删除回归用例。

2. **`project/run.js:4681-4716`、`main.js:2306`、`leader.html:1042`（确认卡文案与结构化字段）**
   - [project/run.js:4690-4691](file:///Users/a1/Desktop/my-agent/project/run.js#L4690-L4691) 已将 `describeDiffFileList(roundRecord.diff)` 与 `gateRes.confirmationCard.lines`（含本次新增的「删除/移动文件：N 个需要老板点头 —— …」）拼入 `approvalDetail`，因此只要修通上述 `qoder-writer.js:543`，确认卡正文即可显示被删文件路径清单。
   - 不过 `run.js:4688,4716`、`main.js:2306`、`leader.html:1042` 的标题与弹窗文案目前仍只写「可执行配置或依赖改动」，且 `gateResult` / `pendingAction` 尚未单独透传 `deletedFiles` 数组；如需界面标题同步写明「删除/移动文件」，请 Muse 裁定是否与上述 `qoder-writer.js` 接线一并安排。

---

## 验证记录

1. **先红后绿**
   - **红测**（改 `project/candidate-gate.js` 前运行 `node test/r9-del.js`）：**0 passed, 6 failed**（`R9DEL-1` / `R9DEL-2` / `R9DEL-3` 均返回 `'pass'` 而非 `'needs-owner'`；`R9DEL-5` 缺少 `CANDIDATE_DELETES_FILES`；`R9DEL-4` / `R9DEL-6` 缺少 `deletedFiles` 字段）。
   - **绿测**（改完 `project/candidate-gate.js` 后运行 `node test/r9-del.js && node test/r9-gate.js`）：
     - `node test/r9-del.js`：**6 passed, 0 failed**
     - `node test/r9-gate.js`：**35 passed, 0 failed**

2. **变异自验（要求 ④，已还原）**
   - 临时将 [project/candidate-gate.js](file:///Users/a1/Desktop/my-agent/project/candidate-gate.js#L1192) 中的 `|| deletedFiles.length > 0` 删掉（保留其余代码），运行 `node test/r9-del.js`：
     - **3 passed, 3 failed**：`FAIL R9DEL-1`、`FAIL R9DEL-2`、`FAIL R9DEL-3`（均为 `Expected values to be strictly equal: + 'pass' - 'needs-owner'`）。
   - 立即还原 `|| deletedFiles.length > 0`，再次运行 `node test/r9-del.js`：**6 passed, 0 failed**。

3. **全量单测与集成测试（最终还原并接好 `test/unit.js` 后实跑）**
   - `npm test`（`node test/unit.js`）：**504 passed, 3 failed**
     - 本行相关与全部既有模块均通过（含 `R9-DEL` **6/6**、`R9-W2` **35/35**、`R9-W4`/`R9-W5G`/`R9-W6F` 全过）。
     - 3 项失败均为同时间并行开工中的 `R9-L9F` 新增红测（`FAIL R9-L9F 撤销只删除当前会话的固定副本`、`FAIL R9-L9F 撤销拒绝指向 copiesRoot 外的符号链接，修复后可重试`、`FAIL R9-L9F：同会话派工在启动前互斥，拒绝者不能清理占用中的副本`），属 `R9-L9F` 尚未落完 `workers/qoder-writer.js` 实现所致，与本行无涉。
   - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**43 passed, 0 failed, 7 skipped**（7 项 skipped 均为需 `RUN_REAL_CODEX=1` / `RUN_REAL_CLI=1` / `RUN_REAL_ZHIPU=1` / `RUN_REAL_KIRO=1` 才启用的外部真实调用项）。
