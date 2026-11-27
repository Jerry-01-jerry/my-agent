# R9-L6aR2 小复核：R9-P6WF 是否关闭 R9-L6aR 的 P1-1 / P1-2 / P2-2 / P3-1

- 执行者：WorkBuddy · GLM-5.4（只读复核；看板 11-27 00:40 由 Kimi 改派，与写手 Gemini/DSH 异厂）
- 日期：2026-11-27
- 结论：**通过**（四条中三条已关闭、一条部分关闭；无新 P0 / P1）
- 分级汇总：**新 P0 × 0；新 P1 × 0；新 P2 × 2；新 P3 × 6**

## 起因

R9-P6WF（Gemini）按 R9-L6aR（Kimi）的复核修了五项：P1-1 异常退出留下永久 `open` 会话记录、P1-2 准入绑的是调用方声明而不是实测 CLI 版本、P2-2 无路径 Grep/Glob 一律被拒、P3-1 会话目录同步辅助函数可被传 `.auth`、P2-1 TOCTOU 残余未声明。本行由异厂复核这些修复是否真的关闭，并重点查「无路径 Grep/Glob 放行」有没有留出界口子。另需判定 Kimi 留下的线索：显式空 `locations` 也被当成未提供路径而缺省到项目根。

## 查了什么

- 代码：`workers/harness/acp.js`、`workers/harness/session-store.js`、`workers/qoder-writer.js` 全文；为核对依赖事实另读了 `workers/sandbox/launcher.js` 的 probe 段（:1028-1072、:1300-1340）、`scripts/sandbox/gen-profile.js` 的 `canonicalRealpath` / `assertNoSymlinkChain` / `pathsOverlap`、`project/candidate-gate.js` 的 `matchProtectedPath` 与受保护清单、`project/files.js` 的 `classifySensitiveName` / `enumerateProjectFiles`。
- 文档：`docs/review-r9-l6ar.md`、`docs/handoff-r9-p6wf.md`、`docs/test-r9-p6b.md`（真实帧实录）、`docs/round9-phase2-arch.md:58`。
- 测试：`test/r9-session-qoder.js` 全文，核对新增 5 条是否真能失败。

**未改任何代码、测试、`.sb`、脚本。**

## 一、逐项判定

| 复核项 | 判定 | 证据 |
|---|---|---|
| **P1-1** 已 open 未 seal 的退出路径统一收尾 | **已关闭**（进程内全部路径）；宿主崩溃路径另见 R2-P2-2 | `qoder-writer.js:1477-1538` `finalizeAbnormalExit`：关客户端 → `stopAndRecordOnce`（:1458-1475，幂等）→ 未结算调用标 `unknown`（:1489-1500）→ 孤儿未清则保留 `restartBlocked` 不隔离（:1501-1516）→ 否则记录仍为 `open` 就 `invalidate`（:1517-1522）→ `cleanup`。调用点共 10 处：:1809、:1832（握手）、:1842、:1853（prompt 前门禁）、:1869（prompt 失败/取消）、:1900（停机后孤儿）、:1908（取消）、:1921（封存）、:1932（冻结复验）、:1992（外层 catch）。重发拦截在 :1575-1590（任何 prompt 之前先 `checkResend`）。`session-store.js:311` 隔离时清 `activeAttempt`；:530-537 在 `state !== 'sealed'` 早退前先汇总未决调用；:464-467 `clearRestartBlock` 对 `open` 记录自动隔离。 |
| **P1-2** 以探针实测版本为准 | **已关闭** | 默认值 `'1.1.96'` 已删（`qoder-writer.js:1349`，确认卡 :1276/:1285-1286 未探测即不准入）。实测版本取自 `probeRes.checks.cliVersion`（:1651-1665，缺失即 `PROBE_CLI_VERSION_MISSING`）；用它构造 `expect` 调 `loadDecision`（:1667-1679）；声明值 ≠ 实测 → `CLI_VERSION_MISMATCH`、零 spawn（:1681-1693）；起进程前 `resolveAdmission`（:1695-1710）；`initialize` 的 `agentInfo.version` 交叉核对（:1767-1773）；prompt 前再核对一次（:1840-1858）；`acp.js:891-909` `openWriterSession` 入口同样三查。真实探针确实产出该字段：`launcher.js:1037-1058`（沙盒内 `cliBin --version`）。版本类错误不回退 `-p`（:1808-1814）。 |
| **P2-2** 无路径 Grep/Glob 缺省项目根 | **部分关闭**：主体已做、未发现出界口子；键名未封闭见 R2-P2-1 | 仅 Grep/Glob、未提供任何显式路径字段、有非空 `pattern` 时才缺省到 `PROJECT_DIR` 的 realpath（`acp.js:462-473`）；Read/Edit/Write 零路径仍拒。`Glob.pattern` 与 `Grep.glob` 都过 `validateSafeGlobPattern`（:379-423，在 :516-525 强制）：拒 `..`、绝对、`~`、`\`、`:`、`//`、extglob、未闭合/空分支/序列 brace（上限 3 层 64 条），字符组禁取反、POSIX 类，且任何字面或范围都盖不到 `.` `/` `~`。目标仍逐条过 `resolveTargetInsideProject`、`.auth` 段、`forbiddenRoots`。 |
| **P3-1** 会话目录同步收紧 | **已关闭** | `qoder-writer.js:1031` 固定 `['projects','tasks']`；:1142-1155 传入 `subdirs` 必须恰好是这两项，`['.auth']`、`['projects','.auth']`、`['../etc']`、`['projects']` 全抛 `INVALID_SESSION_SUBDIRS`，内部只遍历固定两项。目标祖先逐段 `lstat`、符号链接即拒、0700（:1033-1084、:1159）；目标子目录是符号链接/非目录即拒（:1170-1180）；源树里符号链接、硬链接、特殊文件即拒，目标文件 `O_EXCL | O_NOFOLLOW`、0600、无 `O_TRUNC`（:1086-1140，:1125）。 |
| P2-1 TOCTOU 声明（顺带核对） | 已做 | `docs/round9-phase2-arch.md:58` 末句在；负例 `test/r9-session-qoder.js:1642-1682`。 |

## 二、新问题

### P0 / P1

**无。** 重点查的三处都没有找到出界口子：

1. **缺省放行的目标就是项目根**（`acp.js:472` 返回 `defaultDir = rpProjectDir`，即已校验非符号链接的 realpath），后面照常过 `forbiddenRoots` 与受保护路径检查，不存在「缺省到项目外」。
2. **Glob 模式本身出不了界**：段级拒 `..`，字符组造不出 `.` `/` `~`，brace 展开后逐条再查，绝对路径与 `~` 在展开前后都拒。`Grep.glob` 在 ripgrep 语义里只是文件名过滤，不改变搜索根。
3. **`allow_always` / 转老板**：仍然只有显式 `allow_once` 才放行（`acp.js:555-568`），拒绝路径只构造 `reject_once` / `cancelled`（:182-199），`escalatedToOwner` 恒 `false`，修复没有碰这段。

### P2（接线默认开启前修）

**R2-P2-1：缺省放行分支对未知参数键不 fail-closed，真实 schema 没留证。**
`extractPermissionTargets` 只认 `PATH_INPUT_KEYS` 八个别名加 `paths`、`locations`（`acp.js:37-39`、:434-461）。修复前「零目标」一律拒；修复后变成「没认出路径 + 有 `pattern`」就 `allow_once`（:462-473）。若 Qoder 的 Grep/Glob 真实 schema 里存在一个不在别名表里的路径键，宿主会对目录外的搜索放行——而 `.auth` 在 sb 层是可读的，宿主裁决是最后一道（见 R9-D2 / P6B 结论）。`docs/test-r9-p6b.md` 的帧实录只写了工具和目标，没记 `rawInput` 的键名，所以现在既不能证实也不能证伪。
修法：缺省分支加封闭键集——`rawInput` 里出现任何非已知无路径含义的键（路径键之外的 `glob`、`type`、`output_mode` 等）就拒；补一条「未知键 + 无路径 Grep」负例；并用一次零模型或 P6B 式真机帧把 Grep/Glob 的 `rawInput` 键名记进文档。若实测只有 `path`，本条可降为 P3 加固。

**R2-P2-2：两类「无活跃进程的 open 记录」仍不会自愈，且孤儿解锁没有生产调用方。**
( a ) 宿主进程被强杀 / 崩溃时记录停在 `open`、`restartBlocked` 为空；下次派工在 `qoder-writer.js:1564-1574` 直接回 `SESSION_STILL_OPEN`，`session-store.js:528` 同样，永久不可用。( b ) 孤儿未清时 `restartBlocked = 'ORPHANS_REMAINING'`，但全仓库 `clearRestartBlock` 只有测试在调（`run.js` / `main.js` / `leader.html` / `qoder-writer.js` 命中 0 处），孤儿以后清掉了也没人解锁。`session-store.js:464-467` 新加的自动隔离因此只对测试生效。
修法：派工入口遇到 `open` 记录时，读记录里的 CLI pid 与启动时刻，进程已不存在就跑一次 `processScanner`，通过则隔离旧记录后继续；孤儿未清的记录在每次派工前重扫，通过即调 `clearRestartBlock`。补两条测试：模拟残留 `open` 记录 + 扫描通过 → 下次派工从笔记新开；孤儿清空后再次派工能解锁。

### P3（以后修）

- **R2-P3-1（Kimi 线索）显式空 `locations` 被当成未提供路径：属实，但不是出界口子。** `acp.js:453-461` 对 `locations` 只做类型与逐项校验，空数组不置 `sawExplicitPathField`，于是落到 :462 的缺省分支，目标为项目根。写手是有意为之：`test/r9-session-qoder.js:1528` 把「空 locations 数组 Glob」列为正向用例。ACP 里 `locations` 是 ToolCall 上的提示性数组，空数组与缺省等价，结果与「不带路径」完全相同，都在项目内。问题只在一致性：显式 `paths: []`（:444-446）与 `path: ''` 都被拒，显式 `locations: []` 却放行。建议统一成同一口径（三种显式空值都拒，或都按缺省处理）并在 `acp.js` 注释写明。
- **R2-P3-2 缺省 / 项目根 Grep 不做受保护路径检查。** `rel === ''` 时跳过 `matchProtectedPath`（`acp.js:547`），无路径 Grep 会搜整棵副本，包括 `.husky/`、`.vscode/`、`.idea/` 这类被 Read 拒绝的路径。副本不含 `.env*`、`.git`、`.npmrc`、密钥类文件（`files.js:133-155`、:807-813），所以没有秘密可读；但 `matchProtectedPath` 的清单更宽，是否都被复制排除未逐项核对。此问题在 P6WF 之前对 `Grep path=项目根` 就存在，不是新引入。
- **R2-P3-3 `agentInfo.version` 缺失时交叉核对静默跳过**（`acp.js:901`、`qoder-writer.js:1768`、:1841）。符合「有则核对」的写法，但 P6B 没记真实 CLI 是否返回该字段；另外探针把 `--version` 的 stdout 整体当版本（`launcher.js:1058`），多行 banner 会一律不准入——是 fail-closed，只影响可用性。
- **R2-P3-4 `R9P6WF-5` 有两条结构上不可能失败的断言**（`test/r9-session-qoder.js:1664-1665`，断言决策对象上不存在 `toctouEliminated` / `boundFd` 字段）。任务书只要求「不声称已消除」，可接受，但这两行不提供保护。
- **R2-P3-5 确认卡的准入状态依赖调用方传入 `cliVersion`**（`qoder-writer.js:1271-1294`），无 store 时的展示分支仍写死 1.1.96。只影响确认卡显示，不影响运行门禁。
- **R2-P3-6 `stopAndWait` 抛错时会在没有孤儿扫描结果的情况下隔离会话**（`finalizeAbnormalExit` :1486-1488 吞错后 `stopResult` 为空，:1501 的孤儿分支不触发）。边缘情形，未见 `stopAndWait` 会抛的证据，记为约束即可。

## 三、测试本身

- 新增 5 条与交付描述一致，核心断言是实的：`R9P6WF-1` 断言状态为 `quarantined`、落 `session.invalidated` 事件、`RESEND_FORBIDDEN`、同 callId 重发时 prompt 计数不变、恢复后能封存；`R9P6WF-2` 的 D 段断言零 `session/new|load|prompt`、零 `-p` 回退，E 段用计数到第 3 次 `resolveAdmission` 才撤销的方式确实打在 prompt 前门禁上（:1695、`acp.js:905`、:1848）。
- 交付「先红 9 通过 5 失败」与代码对得上：旧实现对无路径 Grep 回 `UNRESOLVABLE_PATH`、旧 `syncQoderSessionDirs` 接受 `['.auth']`、旧默认准入 1.1.96。
- 弱点：`R9P6WF-2` E 段只断言状态 `!== 'open'`，没断言是 `quarantined`；`R9P6WF-5` 两条死断言见 R2-P3-4。没有发现写成永远通过的实质性用例（R2-P3-4 那两条除外）。

## 四、测试结果

| 命令 | 实际结果 |
|---|---|
| `node test/r9-session.js` | **20 passed, 0 failed**，退出码 0 |
| `node test/r9-session-qoder.js` | **14 passed, 0 failed**，退出码 0 |

两次运行结果一致。本环境未出现 exit 71 / 嵌套沙盒拒绝。按本行限制未跑 `npm test`、集成测试、探针，也未联网、装包、调用模型。

## 五、实际读取与执行范围

实际读取：

- `tasks/BOARD.md`
- `docs/review-r9-l6ar.md`、`docs/handoff-r9-p6wf.md`、`docs/test-r9-p6b.md`、`docs/round9-phase2-arch.md`（仅 :58）
- `workers/harness/acp.js`、`workers/harness/session-store.js`、`workers/qoder-writer.js`、`workers/sandbox/launcher.js`（仅 probe 相关两段）
- `scripts/sandbox/gen-profile.js`、`project/candidate-gate.js`、`project/files.js`（仅被引用的函数）
- `test/r9-session-qoder.js`

实际执行命令仅上述两条 Node 测试（各跑两次，第二次为取真实退出码），外加只读的 `grep` / `ls` / `stat`。未读 `.env`、`.auth`、任何凭证文件，未读 `tasks/BOARD-archive.md`。

本次只新增本报告，并把 `tasks/BOARD.md` 的 R9-L6aR2 状态改为「待验收」。
