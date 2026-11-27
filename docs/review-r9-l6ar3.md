# R9-L6aR3 小复核：R9-P6WF2 是否关闭 R2-P2-1 / R2-P2-2 / R2-P3-1

- 执行者：WorkBuddy · GLM-5.4（只读复核；与写手 Gemini 异厂）
- 日期：2026-11-27
- 结论：**通过**（三条全部关闭；无新 P0 / P1）
- 分级汇总：**新 P0 × 0；新 P1 × 0；新 P2 × 2；新 P3 × 5**

## 起因

R9-P6WF2（Gemini）按 R9-L6aR2 的复核修了三条：R2-P2-1 无路径 Grep/Glob 的缺省放行分支不认未知参数键、R2-P2-2 宿主崩溃残留的 `open` 记录永不自愈且孤儿封锁没有生产调用方、R2-P3-1 显式空 `locations` 与空 `paths` / `path` 口径不一。本行由异厂确认三条是否真关闭，并重点查四件事：Grep 白名单键能否当路径用、`defaultIsProcessAlive` 会不会把活进程判死而造成双写手、自愈路径会不会重发旧 prompt、修复有没有引入新的 P0 / P1。

## 查了什么

- 代码全文：`workers/harness/acp.js`、`workers/harness/session-store.js`、`workers/qoder-writer.js`（:1180-2500）。
- 为核对被依赖的事实只读了两段：`workers/sandbox/launcher.js` 的 `scanOrphanProcesses`（:946-978）、启动包装与生产孤儿扫描参数（:1365-1476）。
- 测试：`test/r9-session-qoder.js` 的 R9P6WF-3、R9P6WF2-1、R9P6WF2-2 及夹具 `makePermReq`。
- 文档：`docs/review-r9-l6ar2.md`、`docs/handoff-r9-p6wf2.md`。

**未改任何代码、测试、`.sb`、脚本。**

## 一、三条是否关闭

| 复核项 | 判定 | 证据 |
|---|---|---|
| **R2-P2-1** 缺省放行分支对未知键 fail-closed | **已关闭**（代码层面；真实 schema 仍待 L9 真机留证） | `acp.js:39-42` 封闭键集；:483-488 缺省分支里 `rawInput` 出现任何白名单外的键即回 `UNKNOWN_INPUT_KEY`，走 `reject_once`、不转老板。Glob 只认 `pattern`，Grep 认 `pattern / glob / type / output_mode / -i / -n`。回归 `R9P6WF2-1`、`R9P6WF-3` 负例（`root` / `search_dir` / `baseDir` / `targetDir` / `cwd_alt`、Glob 带 Grep 键）。对称缺口见 R3-P2-2。 |
| **R2-P2-2** 残留 open 自愈 + 孤儿封锁自动解锁 | **已关闭**（机制与生产调用方都在；默认判活实现的问题另列 R3-P2-1） | ( a ) `qoder-writer.js:1664-1710`：记录里 `cliProcess` 完整、原进程已死、孤儿扫描通过 → 未决调用标 `unknown`（:1695-1705）→ `invalidate('STALE_OPEN_RECOVERED')`（:1706）→ 从笔记新开；进程仍活或缺 `cliProcess` → 仍回 `SESSION_STILL_OPEN`、零 spawn（:1712-1720）。( b ) :1622-1646 派工入口先对 `restartBlocked === 'ORPHANS_REMAINING'` 的记录重扫，通过即调 `store.clearRestartBlock`（:1634，现已有生产调用方），仍为 `open` 的记录在 `session-store.js:475-478` 自动隔离。`cliProcess` 的写入：`qoder-writer.js:1883-1887` 记 pid / pgid / 启动时刻，:1934 传入，`session-store.js:373-391` 归一化落盘，:312 与 :443 在隔离 / 封存时清空。回归 `R9P6WF2-2` 四场景。 |
| **R2-P3-1** 显式空值与 null 统一口径 | **已关闭** | `acp.js:440-472`：`paths: []` / `paths: null` / `path: ''` / `path: null` / `locations: []` / `locations: null` 一律 `UNRESOLVABLE_PATH`，不回落缺省；注释在 :440-441。`test/r9-session-qoder.js:1548-1552` 原 :1528 的正向用例已改为负向，`R9P6WF2-1`（:1734-1749）逐一断言拒绝原因。 |

## 二、重点四问

**① Grep 白名单里的 `glob` / `type` / `output_mode` / `-i` / `-n` 能不能当路径用：不能。**
- 只有 `glob` 带路径形态，它在 `acp.js:538-542` 被单独过 `validateSafeGlobPattern`（拒 `..` 段、绝对路径、`~`、`\`、`:`、`//`、extglob、出界 brace 与字符组），非字符串同样拒。它只是文件名过滤，搜索根仍是 `PROJECT_DIR` 的 realpath（:489）。
- `type` 是文件类型过滤，`output_mode` 是输出形态，`-i` / `-n` 是开关，都不进路径解析。值本身没做类型校验（R3-P3-2），但无论传什么值都不产生路径语义。
- 放行目标仍是项目根，后面照常过 `forbiddenRoots`；`allow_always` 与转老板路径未动（:571-585）。

**② `defaultIsProcessAlive` 会不会把活进程判死：会，但造成双写手的路被孤儿扫描堵住。**
- 能判死的三个来源：(1) **ps 没跑起来或超时**——`qoder-writer.js:1220` 的 `r.status !== 0 && !raw`，spawn 失败 / 超时时 `status` 是 `null`、stdout 为空，直接回 `false`（见 R3-P2-1）；(2) 系统时钟在进程启动后回拨超过 5 秒，`lstart` 晚于记录的 `startedAt`（:1221-1224），理论情形；(3) `lstart` 是不带时区的本地时间，夏令时回拨的歧义时刻 `Date.parse` 可能取错一小时，中国无夏令时。
- pid 复用方向是对的：新进程的启动时刻晚于原记录 5 秒以上才判死，解析不出时间（NaN）、EPERM 一律保守判活（:1211、:1223）。
- **为什么没升级为 P1**：判死之后还要过 `runRecoveryOrphanScan`（:1584-1619）。记录的 pid 就是 CLI 本体的 pid（`launcher.js:1367-1371` 经 `/bin/sh` 包装后 `exec` 成 `sandbox-exec`，:1393-1395），CLI 只要活着，`scanOrphanProcesses` 就按同进程组或 pid 命中（`launcher.js:967-971`，:974-976 再查一次进程组存活）；ps 系统性失败时扫描器直接抛错（:953-955），自愈按未通过处理（:1595-1599）。两条路都停在 `RESTART_BLOCKED_ORPHANS`，不发 prompt。
- 时区 / locale：`ps -o lstart=` 的输出格式随 `LC_*` 变化这一点本机无法实测（见 R3-P3-1）。

**③ 自愈路径会不会重发旧 prompt：不会。**
- prompt 文本只来自本次调用的 `instruction`（:2016），任何地方都不存旧 prompt。
- 同一 `callId` 再来：隔离后的记录保留 `pendingCalls`，旧的未决调用已标 `unknown`（:1695-1705），派工入口 `checkResend` 抛 `RESEND_FORBIDDEN` 并返回（:1722-1737），零 spawn。新会话记录也继承这份清单（`session-store.js:402`），`notePendingCall` 对已登记的 callId 直接报错。
- ( b ) 解锁路径隔离 `open` 记录时不把未决调用标 `unknown`，只留 `null`，但 `checkResend` 与 `loadDecision` 对 `null` 与 `unknown` 同样拦截（`session-store.js:541-545`、:680-686），只是记账不一致（R3-P3-3）。
- 自愈扫描只扫不杀：`runRecoveryOrphanScan` 不调用任何 kill，不会误杀复用了旧 pid 的无关进程。

**④ 新 P0 / P1：无。** 修复没有碰 `allow_once` 唯一放行点、版本准入、`.sb`、`launcher.js`。

## 三、新问题

### P2（接线默认开启前修）

**R3-P2-1：`defaultIsProcessAlive` 在 ps 启动失败 / 超时时判死，且该函数零测试。**
`qoder-writer.js:1220` 没区分「ps 跑了但查不到进程」（`status` 为非 0 整数）和「ps 根本没跑起来」（`status === null`）。后者发生在 `/bin/ps` 被拒、不存在、或 2 秒超时——系统高负载或安全软件拖慢进程启动时可能出现。注释写的是「保守判活」，这一支却是判死，方向反了。另外函数没有导出（`module.exports` :2476-2500 里没有），`R9P6WF2-2` 注入的是假 `isProcessAlive`，生产默认实现没有任何用例覆盖。
修法：`if (r.error || r.status === null) return true;` 放在 :1220 之前，只有 `status` 为非 0 整数且输出为空才判死；把函数导出并允许注入 `spawn`，补四条：活进程判活、不存在的 pid 判死、spawn 报错判活、超时判活。附带影响：判死后扫描器发现 CLI 还活着，会给正在跑的会话记上 `ORPHANS_REMAINING`，要等它自然结束才清。

**R3-P2-2：带路径的分支不做封闭键集（R2-P2-1 的对称缺口）。**
`acp.js:493`：只要认出一个路径键就直接返回，其余键不查。`{ pattern, path: <项目内>, root: '/etc' }` 会放行。只有当真实 schema 里存在第二个、不在 `PATH_INPUT_KEYS` 里的路径别名时才成为出界口子，概率低，但 `.auth` 在 sb 层可读、宿主是最后一道（R9-L6aR2 对 R2-P2-1 的定性同样适用）。
修法：等 L9 真机把 Read / Edit / Write / Grep / Glob 的 `rawInput` 键名记全后，带路径分支也要求键 ⊆ 该工具已知键集。在那之前不要硬编码猜键名，否则会把写手的 Edit / Write 全拒掉。

### P3（以后修）

- **R3-P3-1 `lstart` 输出依赖 locale。** `spawnSync('/bin/ps')`（:1215-1218）没固定 `LC_ALL`。按 BSD 系 `ps` 的实现，`lstart` 走 `%c` 格式（凭源码印象，未实测），非英文 locale 下输出不是 `Fri Nov 27 01:08:31 2026` 这种形态，`Date.parse` 可能得 NaN → 一律判活 → 自愈永不触发（fail-closed，只是 R2-P2-2 ( a ) 在那种环境里等于没修）。本机 `/bin/ps` 被外层沙盒拒绝，**未能实测**。修法一行：spawn 时带 `env: { ...process.env, LC_ALL: 'C' }`，可并入 R3-P2-1。
- **R3-P3-2 白名单键的值未做类型校验。** `type` / `output_mode` / `-i` / `-n` 传数组或对象也放行（:483-488 只查键名）。没有路径语义，只是不整洁。
- **R3-P3-3 解锁路径不结算未决调用。** 见上文 ③，拦截不受影响。
- **R3-P3-4 pid 复用时自愈扫描会把无关进程当孤儿。** 判死正确，但扫描器按 `rowPid === pid || rowPpid === pid` 命中（`launcher.js:968`），无关进程及其子进程只要活着就一直是 `RESTART_BLOCKED_ORPHANS`。不杀、fail-closed，只是可能长时间卡住。
- **R3-P3-5 同步阻塞。** :1606-1617 对每个已记录孤儿 pid 同步跑一次 `ps`（各 2 秒上限，最多 64 个），期间宿主线程停住。

## 四、测试本身

- `R9P6WF2-1`、`R9P6WF2-2` 与交付描述一致。按代码推演，旧实现对 `{ pattern, targetDir }` 放行、对 `locations: []` 放行、对残留 `open` 直接回 `SESSION_STILL_OPEN`，交付写的「先红 13 通过 3 失败」对得上。
- `R9P6WF2-2` 四场景在同一个 test 块里，旧实现只在 A 处红；B（进程存活保持阻塞）在旧实现上本来就过，不是回归用例。
- 缺口一：生产默认 `defaultIsProcessAlive` 没有任何用例（R3-P2-1）。
- 缺口二：没有在写手入口用旧 `callId` 再派工、断言返回 `RESEND_FORBIDDEN` 的用例；现在只在 store 层用 `checkResend` 断言（`test/r9-session-qoder.js:1860`）。
- 没有发现写成永远通过的断言。

## 五、测试结果

| 命令 | 实际结果 |
|---|---|
| `node test/r9-session.js` | **20 passed, 0 failed**，退出码 0 |
| `node test/r9-session-qoder.js` | **16 passed, 0 failed**，退出码 0 |

未出现 exit 71 / 嵌套沙盒拒绝。按本行限制未跑 `npm test`、集成测试、探针，未联网、装包、调用模型。

## 六、实际读取与执行范围

实际读取：

- `tasks/BOARD.md`、`docs/review-r9-l6ar2.md`、`docs/handoff-r9-p6wf2.md`
- `workers/harness/acp.js`、`workers/harness/session-store.js` 全文；`workers/qoder-writer.js` :1180-2500 与 `module.exports`
- `workers/sandbox/launcher.js`（仅 `scanOrphanProcesses`、启动包装、生产孤儿扫描参数三段）
- `test/r9-session-qoder.js`（R9P6WF-3、R9P6WF2-1、R9P6WF2-2 与 `makePermReq`）

实际执行命令：

- 上述两条 Node 测试，各一次。
- 只读的 `stat` / `wc` / `date`（核对被禁改文件的 mtime：`.sb`、`launcher.js`、`run.js`、`main.js`、`test/unit.js` 与交付文件记录一致；四个允许修改的文件 mtime 晚于交付）。
- 一次超出清单的只读探测：`/bin/ps -o lstart= -p <本 shell>`（换 `LC_ALL`）配 `node -e` 看 `Date.parse`。**被 WorkBuddy 外层沙盒拒绝（operation not permitted），没有拿到输出**，R3-P3-1 因此只是静态判断。如实记录，此后未再跑清单外的命令。

未读 `.env`、`.auth`、任何凭证文件，未读 `tasks/BOARD-archive.md`。

本次只新增本报告，并把 `tasks/BOARD.md` 的 R9-L6aR3 状态改为「待验收」。
