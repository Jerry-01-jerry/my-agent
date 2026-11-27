# 交付文件：R8-A3 修 bakeoff 脚本静默退出（Qoder）

- 谁：Qoder（Qwen4-Max，高）
- 任务：tasks/BOARD.md R8-A3 —— 修 `RUN_BAKEOFF=1` 时 DeepSeek Pro + Kimi 各 6 题后进程 exit=0、未跑后续参测者、未写结果文件的静默退出；先复现再修；增量写结果；异常非 0 退出；加 `BAKEOFF_ONLY` 开关；每个根因配回归单测（假适配器，零真实调用）。
- 依赖：R8-A 完成（Muse 11-24 23:59 验收）。
- 日期：2026-11-25。

## 一、实际改动文件（开工前核对，只改本行允许的文件）

| 文件 | 改动 |
|---|---|
| scripts/bakeoff.js | keepalive + beforeExit 守卫 + 看门狗 + 增量落盘 + BAKEOFF_ONLY + main 异常非 0 退出 |
| test/round8a.js | 新增 R8A3-1～R8A3-7 共 7 条回归（全假适配器/假 CLI，零真实调用） |
| docs/bakeoff/README.md | 补增量落盘、BAKEOFF_ONLY、防静默退出说明 |
| docs/handoff-qoder-r8-a3.md | 本文件 |
| tasks/BOARD.md | 仅本行状态改为 待验收 |

未改：workers/*、providers/*（根因在适配器层，按规则只记录不修，见下）、bakeoff/cases/（无需改）。
mtime 佐证：workers/codex.js（Nov 24 15:46）、workers/autoclaw.js（Nov 24 21:45）、workers/qoder.js（Nov 24 19:01）、providers/openai.js（Nov 24 11:13）均早于本次开工，零改动。

## 二、根因（先复现，证据链完整）

**现象**（.zwork/r8b-run2.log）：Kimi C6 之后进程 exit=0，无 `[review] Qoder CLI` 行、无完成行、无错误行、无结果文件。下一步恰是 Qoder CLI 的可用性探测。

**根因**：CLI 适配器的子进程清理等待只靠 unref 定时器，独立脚本事件循环清空 → Node 静默 exit 0。

1. `workers/qoder.js:171-180`（`getQoderAvailability` 的 `finish`）与 `workers/cli-review-common.js:194-204`（`probeAcpLoginStatus`）、`394-417`（`runCliReviewProcess` 的 `finalize`）：在子进程 `close` 事件后 `await killProcAndWait(child, ...)`。
2. `providers/openai.js:246-327`（`killProcAndWait`）：若子进程已退出但**进程组仍存活**（detached CLI 留下后台孙进程，或 `kill(-pid,0)` 返回 EPERM），进入 promise 等待分支；该分支的 killTimer/pollTimer/hardTimer **全部 `unref()`**（openai.js:314/319/325），而 `close`/`exit` 事件已经触发过、不会再触发。
3. 探测自身的超时定时器也 `unref`（qoder.js:185、cli-review-common.js:209/431）。
4. 在 Electron 主进程里事件循环永远繁忙，unref 定时器照常触发，问题不暴露；bakeoff 是严格串行的独立脚本，子进程退出、管道关闭后**没有任何 ref'd 句柄**，事件循环清空 → Node 对未解决的 promise 不告警、直接 exit 0。这就是 run2 的形态。

**复现**（假 CLI 脚本：留一个同进程组、stdio 重定向到 /dev/null 的后台孙进程后立即退出；驱动调用真实 `getQoderAvailability`，零网络零真实 CLI）：

```
── 无 keepalive（现状）──
DRIVER_START
exit=0                      ← PROBE_RESOLVED 永不出现，与 run2 完全一致
── 有 keepalive（对照，ref'd setInterval）──
DRIVER_START
PROBE_RESOLVED {"authKind":"cli","available":true}
exit=0
```

该复现已固化为回归测试 R8A3-1（纯假适配器演示 Node 语义）与 R8A3-2/3（真实探测 + 假 CLI）。

## 三、修复设计（全部在 scripts/bakeoff.js 脚本层兜底，不改适配器）

1. **keepalive**（`createKeepAlive`）：`runBakeoff` 期间跑一个 ref'd `setInterval`，保持事件循环存活 → 适配器所有 unref 定时器恢复生效，`killProcAndWait` 最多 maxWaitMs 内必然解决。finally 里停止。
2. **beforeExit 守卫**：模块加载时安装一次；`activeRunCount > 0`（实测未完成）而事件循环将清空 → 打印原因并 `process.exit(1)`。第二道防线，keepalive 被破坏时也绝不静默 exit 0（R8A3-7 验证）。
3. **看门狗**（`withWatchdog`）：可用性探测 30s、复核/文案/负责人 DeepSeek 调用 150s、GPT 负责人 210s（均可注入）。适配器挂起时按失败记录（探测→该家跳过；调用→TIMEOUT 计入连续失败停测），绝不无限等待。看门狗定时器本身 ref'd，是第三重防静默退出。
4. **增量落盘**：开跑即写骨架快照，此后每跑完一家复核、文案、负责人各写一次；JSON 带 `partial`/`startedAt`/`only` 字段，MD 带「【部分结果】」标注；最终 `partial:false` 覆盖。中途断掉已测结果不白花（R8A3-4 验证：第 2 家崩溃后第 1 家结果完整保留）。
5. **异常非 0 退出**：`main` 内 try/catch，打印脱敏原因并 `process.exitCode = 1`；意外异常从适配器向上抛不被吞（R8A3-4/7 验证）。
6. **BAKEOFF_ONLY**：`RUN_BAKEOFF=1 BAKEOFF_ONLY=qoder,codebuddy node scripts/bakeoff.js`。逗号分隔、去重、未知 id 报错并列出可选名单（非 0 退出）；按 id 过滤复核/文案/负责人（未选中的负责人记 skipped/BAKEOFF_ONLY，零调用）；结果写单独文件 `results-<日期>-<id列表>.json/.md`，不覆盖全量结果——此即 R8-A2 要求的开关与单独文件接口（Copilot 从排除名单移入候选仍是 R8-A2 自己的改动，本行未动 EXCLUDED_REVIEWERS）。

## 四、测试结果

- `npm test`：**158 passed, 0 failed**（基线 151 + 新增 R8A3-1～7）。
- `npm run test:integration`：**38 passed, 0 failed, 4 skipped**（与基线一致；未设 RUN_REAL_CODEX/RUN_REAL_CLI/RUN_REAL_ZHIPU，零真实调用）。
- 新增回归清单：
  - R8A3-1 根因机制：仅靠 unref 定时器解决的 promise → 独立脚本静默 exit 0（子进程观察）。
  - R8A3-2 真实 Qoder 探测 + 假 CLI（后台孙进程）在 keepalive 下正常解决、判可用。
  - R8A3-3 端到端：runBakeoff（DeepSeek/Kimi 假适配器 + Qoder 真实探测假 CLI）跑完全部参测者、写出 partial:false 结果文件——run2 场景不再复现。
  - R8A3-4 增量落盘：第 2 家开始前已有第 1 家快照；中途异常向上抛、快照保留 partial:true 与已测结果、MD 有部分结果标注。
  - R8A3-5 BAKEOFF_ONLY：过滤正确、未选中零调用、单独文件名、未知 id 报错、负责人未选中记 BAKEOFF_ONLY。
  - R8A3-6 看门狗：探测挂起→该家跳过其余照常；调用挂起→TIMEOUT 连续 2 败停测。
  - R8A3-7 main 失败路径 exit 1 且打印原因；keepalive 失效时守卫把静默退出转成 exit 1。
- 合规：本行零真实 API/CLI 调用（docs/bakeoff/ 仍只有 README，无结果文件）；零 .env 读取；测后无残留进程（pgrep 核验）；workers/providers 零改动。

## 五、剩余风险与建议（交 Muse）

1. **适配器层根因未修**（本行规则禁止改 workers/providers）：`workers/qoder.js`、`workers/cli-review-common.js` 的 finish/finalize 在 close 后 await 全 unref 的 killProcAndWait，任何**独立脚本**直接复用这些适配器仍有静默退出风险（Electron 主进程不受影响）。建议后续单开一行修适配器：close 后不再 await 进程组清理（或把 killProcAndWait 的定时器改 ref'd / 提供 ref 选项），并配回归。
2. **BAKEOFF_ONLY 粒度**：复核 `deepseek` 与负责人 `deepseek` 共用 id，无法只补跑负责人对比而不重跑 DeepSeek 复核 6 题。R8-B 重跑建议 `BAKEOFF_ONLY=qoder,codebuddy,zhipu,doubao,gemini,openai,deepseek`（DeepSeek 复核会重跑，成本约 6 次调用）；若 Muse 接受重跑则无其他限制。
3. 看门狗超时后底层适配器 promise 仍在后台走（结果被丢弃）；其副作用（quota 记账）可能晚到，对脚本判分无影响，仅记录在案。
4. 同一天多次全量运行仍覆盖同名 results-<日期> 文件（原有语义，未改）；only 运行有独立后缀不受影响。