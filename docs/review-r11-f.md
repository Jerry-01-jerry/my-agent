# R11-FR · 只读复核 R11-F

复核人：Antigravity · Claude Sonnet 5.5 · Medium（新对话，与写手 DeepSeek 异厂）。未跑任何 git、未读 `.env`、未改 project/ test/ workers/，变异全在 `/tmp/fr-m1..m3` 副本。

## 起因

R11-F 把依赖图、写域租约、测试归属接成「合并 → 全量判定 → 发布 → 中断续撤」，是 R11 里最后一道放行关，须异厂复核。

## 改了什么

只新增本报告并把 R11-FR 行状态改成待验收；仓库源码零改动。

## 结论

**可验收，但有 1 个 P1（发布协调器对「已锁定/中断」的 key 不拦重发）须 Muse 决定：现在补，或写进 R11-G 接线硬条件。** 无 P0。

## 亲跑与亲手变异（结果均为我本人实测）

| 项 | 命令 / 改动 | 退出码 | 计数 |
|---|---|---|---|
| 基线 | `node test/r11-role-integration.js`（文件内已 `require('./_isolate-env')`） | 0 | **26 passed, 0 failed** |
| 变异 M1 忽略旧哈希 | `/tmp/fr-m1`：`role-integration.js:357` 条件改 `if (false) {` | **1** | **23 passed, 3 failed**（旧哈希不符 / 变异必须全部被抓到 / 真实实现自检） |
| 变异 M2 恢复时无视外部编辑冲突 | `/tmp/fr-m2`：`:1028` `if (conflicts.length > 0) {` → `if (false) {` | **1** | **25 passed, 1 failed**（「遇到外部编辑锁定发布」） |
| 变异 M3 跨树用绿灯 | `/tmp/fr-m3`：`:725` `expectedTreeHash: …` → 恒 `null` | **1** | **23 passed, 3 failed**（「绿灯只对同一棵树有效」等） |
| 回到仓库 | 变异后重跑原仓库 | 0 | 26 passed, 0 failed（仓库未被动） |

（副本最初漏拷 providers/ 导致 ENOENT，已补全后重跑；上表是补全后的数。）
`npm test`（串行，亲跑）：退出码 0，**614 passed, 0 failed**，与基线一致。集成测试本次未重跑（本行不改 UI/主进程，且交付自述 44+7 未被我证伪，列为未复核）。

## 逐项核对

| 要求 | 结果 |
|---|---|
| 旧哈希冲突停下 | ✅ `checkBaselineHashes`，M1 被抓 |
| 测试只认退出码、跨树绿灯无效 | ✅ `evaluateTestEvidence` 逐项读过；M3 被抓 |
| 复核篡改作废 | ✅ 用例通过（digest 对字节重算）；未做独立变异 |
| 最小依赖组回退 | ✅ 用例通过；未做独立变异 |
| 重启续撤不覆盖外部编辑 | ✅ `resumeInterruptedPublish` + `rollbackPartialPublish(verifyApplied)`；M2 被抓 |
| 两窗只发布一次 | ✅ 同 key 单飞（锁 + 完成记录）；但见 P1 |
| 旧文件无删改旧拦截 | ⚠️ 受限：**没有 git 就拿不到旧版做逐行 diff**。能确认的：四文件各只多一个新函数（`candidate-gate.js:496`、`test-runner.js:772`、`snapshot.js` `classifyAppliedOp`/`readWorkingFileState`、`qoder-writer.js:1097`）且已入 exports；「凭证扫描」分节标题在 `candidate-gate.js:512` 存在，其下 `:1059-1063`、`:1094`、`:1253` 凭证扫描逻辑在。**逐行无其它改动的结论请 Muse 在提交前用 git diff 最终确认。** |
| rollbackPartialPublish 不传开关与旧版一致 | ✅ 读源码：默认 `verifyApplied=false` 时 `appliedNow=appliedOps`，走原撤销循环；末尾默认分支返回原字段，仅多 `externalEdits: []`。 |
| 只动 7 个文件 | ✅（以修改时间判断）：R11-D 之后改动的代码文件只有这 7 个中的 6 个代码/测试文件 + handoff；其余是 board/ledger/audit/E/D 复核文档。 |

## 发现

### P1 · `publishOnce` 不拦已锁定/已中断的 key，可被盲目重放
`project/role-integration.js:1141-1162`：只有 `COMPLETED` 会短路；若 journal 里同 key 是 `aborted`（含 `EXTERNAL_EDIT_CONFLICT` 锁定）或 `applying`（崩溃遗留），代码取 `record = again` 后**照常调用 `apply`**。我亲手探针（`/tmp/fr-probe.js`，临时目录，不碰仓库）：

- 状态 `aborted-locked`（reason=EXTERNAL_EDIT_CONFLICT）→ `applyCalls=1`，返回 `published:true`。
- 状态 `applying-crash` → `applyCalls=1`，同样直接重发。

即「锁定发布」「重启先续撤」只在调用方自觉先调 `resumeInterruptedPublish` 时成立，协调器自己不强制。架构第 6 节第 5 条要求「锁定该绑定的后续发布」。建议：`publishOnce` 遇到非 COMPLETED 的既有记录直接返回 `RESUME_REQUIRED` / `PUBLISH_LOCKED`，并加一条用例与变异。至少须把「G 接线必须先调 resume，且 locked 时不得再调 publishOnce」写成 R11-G 硬条件。

### P2 · 交付自述的测试与变异未覆盖上述缺口
5 条变异都在判定函数内部，没有一条走 `publishOnce` + 既有非完成记录。这是 P1 漏网的原因。

### P2 · 部分测试判定依赖调用方传步数
`evaluateTestEvidence` 的 `TESTS_PARTIAL` 仅在 `totalSteps/plannedSteps/expectedSteps` 有值时触发；真实 `runProjectTests` 不返回 `totalSteps`。目前靠 `passed` 在首步失败即为 false 兜底，不至于漏放，但 R11-G 接线应显式传 `expectedSteps`。

### P3 · 交付文档行号不准
handoff 写 `computeCandidateTreeHashFromEntries` 在 `:1362`，实际在 `candidate-gate.js:496`（插在「凭证扫描」标题之前，不在文件末尾）。不影响功能。

### P3 · 副本变异需拷全目录
测试直跑依赖 `providers/env.js` 等；复核副本须整仓拷贝（排除 `.git`、`.env`、node_modules 软链）。

## 给 Muse 的决定点
1. P1：打回 R11-F 补 `publishOnce` 拦截 + 变异，还是记入 R11-G 接线硬条件。
2. 提交前用 git diff 对四个旧文件做逐行确认（我无法做）。
