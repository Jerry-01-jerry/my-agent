S6F-B：老板重跑 S6（含新参数 --detect-external，日志会带外部软件检测表；验收命令非零退出时 CLI 会标 FAILED 且不合并）

```bash
cd ~/Desktop/my-agent && rm -rf /tmp/my-agent-s6-demo && node cli/my-agent.js -p "在当前空文件夹做一个显示今天日期的网页 index.html，并用 create_pptx 生成一份 3 页介绍 my-agent 的 demo.pptx" --dir /tmp/my-agent-s6-demo --provider deepseek --detect-external --log docs/real-run-s6.log
```

# 起因

`docs/review-s6.md` 对 S6 真实运行（`docs/real-run-s6.log`）提了两类硬伤，都属于「终端 CLI 的交付门控不看证据」：

- **P1-1｜失败被写成成功**：真实运行里写手第 9/11/13 次 `run_command` 是 `node selfcheck.js`，两次退出码 1（第三次在删 `selfcheck.js` 后被拦）。但 CLI 只凭写手循环返回的 `ok:true` 就写「状态：SUCCESS」、把产物合并进目标目录、进程退出码 0。根因链：`workers/api-writer.js` 的 `commandRuns` 只记了 `passed`，不记 stdout/stderr；`workers/api-writer.js` 的收尾分支无条件 `return buildSummaryPayload({ ok: true, code: 0, ... })`；`cli/my-agent.js` 的 `writeCliRunLog` 里 `status: 'SUCCESS'` 是写死的，轨迹里 `FAIL:ERR` 连真实退出码都没有；`cli/my-agent.js` 的 `main()` 只在 `res.ok === false` 时置 `process.exitCode = 1`。结果：模型一句「已完成」就能盖掉两次退出码 1。
- **P2-1｜临时自检脚本混进交付**：本次需求只要 `index.html` 与 `demo.pptx`，合并清单里却多了 `selfcheck.js`（退出码 1 的失败脚本），而且它留在 `/tmp/my-agent-s6-demo` 里。日志显示写手想 `delete_file(selfcheck.js)` 被 `OPERATION_NOT_APPROVED` 拒绝——删除审批只认任务单 `allowedDeletes`，对「写手本轮自己刚建的文件」与「用户原有文件」用同一套语义，于是自建的临时脚本删不掉、又被整目录差异合并带进交付。
- **P2-2｜交接文档声称的检测没发生**：`docs/handoff-b4.md:3-9` 说同一条 S6 命令会附带检测外部软件，但非交互入口 `cli/my-agent.js` 根本没有对应参数、也不调用 `detectExternalSoftware`（唯一入口是 REPL 的 `/external`），`docs/real-run-s6.log` 里没有任何检测表。

# 改了什么

**1）交付门控只认退出码（P1-1）**

- `cli/my-agent.js` 新增 `evaluateCommandAcceptance(commandRuns)`：按「同一条检查的多次改写」归族，只看族内**最后一次**结果——前面失败、后面改写重跑通过的不算失败（S6F-B2，修 real-run-s6.log 误判：验收命令 3 失败、4 通过却被判 FAILED）。
- 归族规则 `sameCheckFamily()`：跑的是同一个脚本文件（`scriptTargetOf`），或两侧检查项（`extractCheckItems`）交集 ≥ 较大一方的一半。不相关命令不会互相抵消。
- 防作弊：同一族里最终命令若比族首少了检查项（`extractCheckItems` 认文件、CSS 变量、id/字段名、关键文本；中文提示语、正则片段、`var(--bg)`/`getDate()` 这类代码片段、纯数字、`20KB` 这类阈值都按「检查参数」不计），即使退出码 0 也判失败，detail 列出被删项：「改检查命令时删掉了原有检查项（…）」。阈值松紧、正则写法改写不算删项。
- 另有 `blocking = 最后一次命令失败 ∪ 形似验收的命令（`isAcceptanceShaped`：`ACCEPTANCE_CMD_RE` 的 `node *.js`、`npm test/check/verify/lint`、`--check`、`selfcheck`、`pytest` 等，以及「`node -e` + 读文件/`process.exit`」的内联自检）所属族最后一次仍失败`；`blocking` 非空即判未通过。失败后改跑一条无关命令蒙不过去。
- 内联 `-e` 被引号/正则写坏后，写手常把**同一条检查**搬进 `.my-agent-scratch/check.js` 再跑：`sameCheckFamily` 认这种搬移为同族（前一条是内联验收命令、后一条是 `node .my-agent-scratch|tmp/*.js`），仍按「最后一次结果」判定。
- 最后一条是脚本时（检查项写在脚本里、命令文本看不到），不做删项比对，只在 `warnings` 记 `unresolvedItems`；删项判定只在能比对命令文本时报（最后一条是内联命令）。
- 门控位置在写手循环成功之后、花钱红线/合并之前：失败则 `状态：FAILED`、`error: ACCEPTANCE_COMMAND_FAILED`、**不合并（目标目录零写入）**、`executeCliTask` 返回 `ok:false` → `main()` 置 `process.exitCode = 1`。
- 可诊断性：`workers/api-writer.js` 的 `commandRuns` 现在记 `command / passed / exitCode / signal / timedOut / isolated / error / stdoutTail / stderrTail`（尾部 2000 字符，已脱敏，`tailText()`），`toolCallLog` 对 `run_command` 记真实 `exitCode`。
- 日志新增「验收命令（run_command，只认退出码）」段：逐条列 `` `命令` -> 退出码 N（通过/失败） ``，失败时附 stderr（无则 stdout）尾段，末行给「验收结论」。轨迹行也变成 `OK(exit 0)` / `FAIL:EXIT_1(exit 1)`。

**2）临时自检脚本隔离与删除语义（P2-1）**

- `workers/api-writer.js`：`createSandboxToolExecutor` 构造时快照副本初始文件集（`snapshotSandboxFileSet`）；`delete_file` 对「初始快照里不存在 = 本轮自建」的文件直接放行，用户原有文件仍要求 `allowedDeletes` 批准（`OPERATION_NOT_APPROVED` 不变）。
- `cli/my-agent.js`：合并前 `filterScratchArtifacts(diff)`——本轮新增的 `selfcheck.js` 类脚本（`SCRATCH_SCRIPT_RE`）与 `.my-agent-scratch/`、`.my-agent-tmp/` 下任何变动都不进正式变更清单，日志写「已跳过临时自检文件（不合并）：…」；用户原有同名文件被修改仍照常交付（只过滤 added 与临时目录）。
- 写手系统提示词新增规则 7.1：临时自检脚本只放 `.my-agent-scratch/`（不交付）、用完就删（自建文件可直接 `delete_file`）、退出码非零等于没通过，必须改到 0，不许用「已生成/已通过」盖过退出码。

**3）`--detect-external` 真正落到非交互入口（P2-2）**

- `parseCliArgs` 支持 `--detect-external`、`printHelp` 同步；`executeCliTask` 在写手动手前懒 `require('../ipc/external')` 调 `detectExternalSoftware({ probeLogin: false })`，终端逐行打印，并写日志「外部软件检测（只读，detectExternalSoftware）」段（检测时间 + 每项 `label [statusLabel] 已安装/未安装（路径）| availability | detail`）。
- 检测失败不阻断任务，日志写「检测失败（不影响任务）：…」。单测用注入 `detectExternalFn`，不依赖本机装了什么（本机实测真实检测返回 16 项）。

# 测试

```
npm test                 -> 944 passed, 0 failed     （基线 936 + S6F-B 6 条 + S6F-B2 2 条）
node test/b4-cli-toolbox.js -> 8 passed, 0 failed
```

新增 `test/s6f-b.js`（已挂进 `test/unit.js`，直跑首行 `require('./_isolate-env')`，结尾打印 `N passed, M failed`）：

1. 门控纯函数：最后一次失败阻断；失败后重跑通过放行；自检失败后改跑无关命令仍阻断；超时算失败。
1.1 S6F-B2 纯函数：同一检查改写后重跑通过放行（`superseded` 记早先失败）；删掉 `--text` 检查项仍判失败且 detail 列项；只改阈值（`pk.length<20000` → 查 `PK` 头）不算删项；真实日志的两类改写（先写坏再 `String.fromCharCode` 修好、`'id="'+id+'"'` 改成 `q` 拼引号）不误判；内联写坏后搬进 `.my-agent-scratch/check.js` 跑通算通过，脚本自身失败或改跑无关命令仍阻断。
1.2 S6F-B2 端到端：内联 `node -e` 检查先退出码 1、改写后 0 → 合并交付，日志标「已被后续重跑通过」；改写时删掉 `.card` 检查 → `ACCEPTANCE_COMMAND_FAILED`、零写入、日志列出 `.card`。
2. 最后一次 `node selfcheck.js` 退出码 1 → `ok:false` / `ACCEPTANCE_COMMAND_FAILED` / 未合并 / 目标目录零写入 / 日志含命令、`退出码 1`、stderr 原文「日期节点缺失」。
3. 自检改到退出码 0 后交付：只写 `index.html`，`selfcheck.js` 与 `.my-agent-scratch/probe.js` 进「已跳过」不进目标目录，轨迹出现 `OK(exit 0)`。
4. 删除语义：`delete_file(selfcheck.js)`（本轮自建）→ OK；`delete_file(keep.txt)`（用户原有）→ `FAIL:OPERATION_NOT_APPROVED`，`keep.txt` 仍在。
5. `--detect-external` 解析 + 检测表写日志（`Codex CLI [可接] 已安装（/usr/local/bin/codex）`、`Qoder CLI [官方不支持] 未安装`、检测时间）。
6. 探测抛错不影响交付，日志记「检测失败（不影响任务）：probe exploded」。

`npm run test:integration`（`electron test/integration.js`）：本机沙箱环境里 `ELECTRON_RUN_AS_NODE=1` 会让 electron 退化成纯 node，直接崩在 `test/integration.js:15  app.setPath('userData', TEST_USER_DATA); TypeError: Cannot read properties of undefined (reading 'setPath')`，属环境限制、与本次改动无关；清掉该环境变量后已重跑（结果见下方「集成测试」）。

# 边界（写清楚，不糊）

- 门控只认 `run_command`。写手若一次命令都不跑，CLI 不会凭空判失败（只有「没跑命令」这一事实进日志），因为「什么算验收」由任务单决定，而 S6 真实运行里写手确实跑了 `node selfcheck.js`。
- 「形似验收命令」用正则识别，属于启发式：能拦住 `node selfcheck.js` 这种自检脚本，但拦不住写手把脚本改名成 `node a.js`。真正的兜底是「最后一次命令必须退出码 0」，把「最后一次跑的命令必须是验收命令」交给写手提示词（规则 7 / 7.1）与 review 继续收紧。
- 检查项比对是启发式的：它挡的是「把文件/字段/id 这类检查整条删掉去凑退出码 0」，不追求逐字等价；`var(--bg)`、`getDate()` 这类代码片段和阈值/正则写法按参数处理，改动不算删项。
- 临时脚本过滤同样基于文件名与目录约定（`.my-agent-scratch/`、`selfcheck` 类名）。写手把临时脚本命名成 `util.js` 仍会被当正式产物交付——已用提示词规则 7.1 约束目录，后续若要更强可以再收。

# 集成测试

本机沙箱环境默认带 `ELECTRON_RUN_AS_NODE=1`，electron 会退化成纯 node（`app` undefined），必须先清掉：

```bash
cd ~/Desktop/my-agent && ELECTRON_RUN_AS_NODE= npm run test:integration
```

结果：**47 passed, 0 failed, 7 skipped**（7 条 skip 都是默认跳过的「真实 Codex / 真实 CLI 复核 / 真实智谱 / 真实 Kiro」用例，与本行改动无关）。
