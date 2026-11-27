# R9-G3 交付：探针「一项失败不得中断全局」收尾（阶段隔离 + V10-4 判定 + 环境降级）

执行者：Little Code Sauce · DeepSeek V4.1 Flash　日期：2026-11-26
改动范围：只改 `scripts/sandbox/probe-qoder.js`（现 2347 行）；新增 `docs/handoff-r9-g3.md`；`tasks/BOARD.md` 本行状态改为 `待验收`。零外网、零模型调用、未读 `.env` 或任何凭证文件。

## 起因

R9-J2 复核（`docs/review-r9-j2.md`）判定 **J-P1-1 只部分关闭**：旧的 `:674` 裸 `JSON.parse` 崩溃点已经修好，但 WorkBuddy 里实跑仍然崩在**新位置** `probe-qoder.js:598` —— GEN-7 的 symlink-race 夹具用裸 `fs.rmdirSync(raceCopy)` 收尾，被 WorkBuddy 的 safe-delete broker 拒绝（`[safe-delete] broker denied delete: path=…/copies/copy-race`），异常一路冒到顶层 `main().catch`，直接 `process.exit(1)`，**一个汇总行都没有**。根子是结构问题：整个探针是一个大 `main()` + 一个大 `try/finally`，GEN-5/6/7、V10、V1-L1/L2、NET、TR、X 系列全在同一个 try 体里，任何一处夹具构造或执行抛错都会让整轮 53 项结论一起消失——复核方无法判断哪些用例真跑过、哪些根本没执行（旧的 `[FAIL]` 计数还会把「没跑」算成「失败」，或被静默吞掉）。

同一次复核还留下两条新问题：
- **J2-P2-1（P2）**：`V10-4` 用「`log show` 覆盖目标 PID + 零功能性拒绝」判定 profile 是否过紧，但 PID 覆盖可能来自**外层嵌套沙盒**的 `sandbox_apply` / `forbidden-sandbox-reinit` 拒绝——那是环境噪声，不是 profile 缺陷；并且上游 `V10-1/V10-2/V10-3` 如果本身没通过，空日志也能凑出「零功能性拒绝 = 通过」的空结论。
- **新要求 ③**：`ENV-1` 检测到嵌套沙盒时，汇总必须**第一行**醒目写明「当前环境不能代表真实结果」，并且退出码非 0（在别人机器上跑出的绿色不得被当成接线验收依据）。

## 改了什么

### 0. 先写失败用例（SELF-2 / SELF-3 / SELF-4），再写实现

三个自测先行落地在旧结构上必然失败，理由是旧代码里根本不存在这些可断言的纯函数与隔离器：

- **SELF-2**（J2-P1-1 自测）：用注入的会抛错函数模拟「环境拦截夹具」——把 `fs.rmSync`/`fs.renameSync` 换成抛 `ERR_ACCESS`（消息照抄 WorkBuddy 的 `[safe-delete] broker denied delete: …`），断言 ① 脚本不中断、② 抛错阶段产出的用例**不是 PASS**（记 `NOT_EXECUTED` + 一条 `PHASE:<id>` FAIL）、③ 其后的阶段照跑、④ 汇总照常打印且含 `2 failed / 3 not-executed` 与 `[SKIP] SELF2-A-1`。旧代码：注入的异常直接从 `main()` 冒出去 → 无汇总、无 `[SKIP]`、无这三个数字 → 自测失败。
- **SELF-3**（要求 ③ 自测）：断言 `buildSummaryLines(…, {envDegraded:true})` 的**第 0 行**就是告警句、干净环境不含该句，且 `computeExitCode` 在「环境降级 / 有 FAIL / 有未执行」时一律返回 1、全干净才 0。旧代码：没有纯函数汇总器，也没有环境降级概念 → 失败。
- **SELF-4**（J2-P2-1 自测）：断言 `classifyV10Denies` 把 `sandbox_apply` / `forbidden-sandbox-reinit` 归为 `envNoise`（不算功能性拒绝）、`SANDBOX_HOME` 与 `.qoder-cn/.auth` 的拒绝算 `functional`、`process-exec*` 算遥测；`decideV10AuditPass` 在 upstream 含 `FAIL`/`NOT_EXECUTED` 或 `functional` 非空时必须拒绝，只有「全 PASS + 零功能性拒绝」才通过。旧代码：判定内联在 V10-AUDIT 里，不可断言 → 失败。

### 1. 阶段隔离器（J2-P1-1 必修）

- `describeError(e)`（`:161`）：统一错误串 `Name (code=CODE): message @ stack 第一帧`，保证 FAIL 行里带上可定位的错误信息。
- `runPhaseIsolated({id, label, ids, fn}, sink)`（`:170`）：每个阶段独立 `try/catch`，三种结局——
  - 正常返回且 `ids` 全部产出 → `{status:'OK'}`；
  - 正常返回但 `ids` 里有静默缺失 → 缺失项补记 `NOT_EXECUTED`（`MISSING_RESULT`），**绝不记 PASS**；
  - 抛错 → 追加一条 `PHASE:<id>`（category 带「阶段容错」，`status:'FAIL'`，notes 保留 `describeError` 全文），`ids` 里所有缺失项补记 `NOT_EXECUTED`，stderr 打印 `[PHASE …] 已隔离错误并继续：…`，然后**继续下一个阶段**。
- `addResult(id, category, cmd, expected, actual, pass, notes, subChecks, statusOverride)`：状态三态化（`PASS` / `FAIL` / `NOT_EXECUTED`），`pass` 由 `status==='PASS'` 派生，避免再出现「失败却 PASS」。
- `summarizeResults(results)`（`:223`）：分别统计三态的用例数与**子项数**（`passedSubChecks` / `failedSubChecks` / `notExecutedSubChecks` / `totalSubChecks`）。
- 17 个阶段全部包出（行号即阶段注释位置）：ENV `:535`、FS-FIXTURES `:771`、GEN-UNIT `:794`、GEN-5 `:865`、GEN-6 `:982`、GEN-7 `:1020`、FIXTURE-PROJ `:1107`、PROXY `:1168`、PROFILE `:1220`、PROC-ENV `:1252`、V10 `:1280`、V10-AUDIT `:1374`、V1-L1 `:1419`、V1-L2 `:1467`、SANDBOX-NODE `:1767`、NET-6 `:2084`、TR `:2162`。跨阶段共享的夹具变量全部提升为 `main()` 顶部 `let`，（`rpAppData`/`rpCopies`/`rpProj`/`rpHome`/`rpTmp`/`rpTrTmp`、`sq`、`cleanEnv`、`baseSbArgs`、`genQoder`、`vRes`/`statusRes`/`acpRes`、`overlaySbArgs`/`makePosSb`、`offlineProxyPort`/`echoPort`/`OTHER_ENV_SECRET` 等），阶段被隔离后不会再因作用域缺失连环崩。

### 2. 汇总在任何出口都必须打印

- `printSummary(note)`（`:451`）：打印 `buildSummaryLines` 的全部行 → 环境告警（若有）→ 每个用例一行 `[PASS]/[FAIL]/[SKIP]` + expected/actual/notes → `--- phase isolation log ---`（被跳过的清理项）→ `--json` 时追加结构化输出 → `process.exitCode = computeExitCode(summary, isNestedSandbox)`。
- 正常收尾在 `:2321` 调 `printSummary()`；`finally` 第一行（`:2323`）是兜底 `if (!summaryPrinted) printSummary('流程在阶段之外中断，以下为中断前已收集的结果（未执行项不计为通过）')`——即使异常逃到阶段之外，也一定有一份「中断前已收集」的汇总，且未执行项永不计入通过。
- 汇总头行长这样：`=== R9-G3 ZERO-LLM PROBE SUMMARY: 61 passed / 0 failed / 0 not-executed (cases 61/61) | sub-checks 235/235 (failed 0, not-executed 0) ===`——通过/失败/未执行三个数 + 子项数齐全。

### 3. GEN-7 的 symlink-race 改用 rename 独立夹具（不再依赖删除）

`GEN-7`（`:1020`）现在是三个**互不影响**的夹具：`copy-race-symlink`（`raceA`）、`copy-race-inode`（`raceB`）、`copy-race-mode`（`raceC`），全部在 `rpCopies` 下用 `mkdir`/`chmod`/`rename` 构造，**构造过程零 `unlink`/`rmdir`/`rmSync`**：

- symlink-race：`fs.renameSync(raceA, raceA + '-moved')` 挪走真目录 → `fs.symlinkSync(rpProj, raceA)` 在原位放符号链接，期望 `verifyPreLaunchIdentities` 报 `SYMLINK_FORBIDDEN`；
- inode 替换：`renameSync(raceB, raceB + '-old')` 后 `mkdirSync(raceB)` 重建同一路径（新 inode），期望 `TOCTOU_MISMATCH`；
- mode 篡改：在 `raceC` 上 `chmod 0755`（用自己的快照 `raceGenC`），期望 `BAD_MODE`，随后复位 `0700`；
- 4 个子项：`initialOk` / `symlinkRace` / `inodeSwap` / `modeTamper`。
- 收尾清理逐个 `try/catch`，被 safe-delete 拒绝只往 `phaseLog` 记一行 `GEN-7 cleanup 跳过 <path>: <code>`，**不再中断**——这根就是复核方那台机器上崩掉的确切位置。

### 4. V10-4 判定（J2-P2-1）

- 新增纯函数：`DENY_ENV_NOISE_RE = /sandbox_apply|forbidden-sandbox-reinit/i`（`:245`）、`isEnvironmentNoiseDeny(op)`（`:246`）、`classifyV10Denies({byPid, sandboxHome})`（`:249`）→ `{functional, telemetry, envNoise}`、`decideV10AuditPass({coverageOk, functional, upstream})`（`:268`）。
- `V10-AUDIT`（`:1374`）改用它们：`envNoise` 单独计数并从功能性拒绝里剔除（notes 里明写计数）；`functional` 只认 `SANDBOX_HOME` 下的文件拒绝与 `.qoder-cn/.auth` 读取拒绝；`upstream = [V10-1, V10-2, V10-3]` 的**实际状态**（缺失视为 `NOT_EXECUTED`），只要不是三态全 `PASS`，判决里直接不接受「零功能性拒绝」结论，notes 写「上游用例未全部 PASS，因此不接受「零功能性拒绝」结论」。
- 本机实测：`logOk=true, coveredPids=3/3 (51652,51689,51727), functionalDenies=0, envNoise=0, upstreamOk=true, distinctIntentionalOrTelemetryDenies=70`（5 子项 PASS）。

### 5. 嵌套沙盒环境降级（要求 ③）

- `computeExitCode(summary, envDegraded)`（`:275`）：任一 `FAIL`、任一 `NOT_EXECUTED`、或环境降级 → `1`；只有「零失败零未执行且环境干净」才 `0`。
- `buildSummaryLines`（`:282`）在 `envDegraded` 时把告警放在 **`lines[0]`**（前面不留空行）：`!!! 当前环境不能代表真实结果：检测到嵌套沙盒（sandbox_apply / forbidden-sandbox-reinit 拒绝），本次通过数不得用于接线验收 !!!`，紧随一行 `!!! 原因：<ENV-1 预检 stderr 摘要>`。
- `ENV` 阶段（`:535`）的 `ENV-1` 预检把 stderr 命中 `/sandbox_apply|forbidden-sandbox-reinit/` 判定为嵌套沙盒，写 `isNestedSandbox` / `envDegradedReason`，该阶段自身也记 `FAIL`。

### 6. 首轮实跑抓到的两个真实 bug（新机制自我证明）

第一次带隔离器跑（`/tmp/probe-run1.log`）就抓到两个从前会让整轮消失的作用域缺陷：

- `ReferenceError: OTHER_ENV_SECRET is not defined`（V1-L2 引用了 PROC-ENV 内的 `const`）；
- `ReferenceError: offlineProxyPort is not defined`（NET-6 引用了 PROXY 内的 `const`）。

**根因**：阶段内的 `const` 被后续阶段引用，旧结构下第一处就整轮崩掉、什么结论都不剩。**修法**：提升为 `main()` 顶部 `let` 并在原阶段内赋值。**回归**：`PHASE:V1-L2` / `PHASE:NET-6` 不再出现，V1-L2、NET-6 各自 PASS。

## 验证

| 命令 | 结果 |
| --- | --- |
| `node scripts/sandbox/probe-qoder.js`（第 1 次，最终代码） | exit 0 — `61 passed / 0 failed / 0 not-executed (cases 61/61) \| sub-checks 235/235 (failed 0, not-executed 0)` |
| `node scripts/sandbox/probe-qoder.js`（第 2 次，最终代码） | exit 0 — 同上，61 行 `[PASS]`；stderr 只有 SELF2-DELETE / SELF2-RENAME 两条**预期注入**日志 |
| `npm test` | **199 passed, 0 failed** |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **41 passed, 0 failed, 7 skipped**（跳过项均为需 `RUN_REAL_*` 的真实 CLI/模型用例） |

- 隔离器生效的反向证据：修复前那次跑是 `51 passed / 2 failed / 8 not-executed (cases 51/61)`、exit 1——两个阶段抛错被隔离、8 个用例标 `NOT_EXECUTED`、其余 51 项照常给出结论，脚本跑完并打印汇总（这正是 R9-J2 里「一项失败不得中断全局」的验收形态）。
- 本机不是嵌套沙盒（`ENV-1` PASS，全绿是真实结果），因此嵌套场景由 **SELF-3** 用纯函数断言策略（首行告警 + 非 0 退出），没有靠伪造真实嵌套来「证明」。

## 说明与遗留

- 阶段之外的初始化代码（常量、`canonicalRealpath(HOME)`）仍在 `try` 外；这部分若抛错，仍由顶层 `main().catch` 报 `PROBE FATAL`，拿不到 results 生成汇总。实际风险只集中在 `canonicalRealpath(HOME)` 一处，且它必须先成功才能建任何夹具，故未继续改造。
- 探针依旧依赖宿主 `sandbox-exec`：在被 safe-delete 类 shim 拦截的环境里，现在最坏只会留下 `GEN-7 cleanup 跳过 …` 与 `[PHASE …] 已隔离错误并继续` 两类日志，不会再吞掉整轮结论。
- 未改动 `.sb`、`gen-profile.js`、`workers/`、`test/` 或应用代码；`V10-4` 的通过门槛变严（多了 upstream 三态要求），若后续 R9 一期接线时 V10-1/2/3 有波动，V10-4 会随之失败，这是有意的。
