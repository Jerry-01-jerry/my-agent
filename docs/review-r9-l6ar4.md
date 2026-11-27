# R9-L6aR4 小复核：R9-P6WF3c 是否关闭 R3-P2-1 / R3-P3-1

- 执行者：WorkBuddy · GLM-5.4（只读复核；与写手 Claude 异厂）
- 日期：2026-11-27
- 结论：**通过**（两条全部关闭；无新 P0 / P1 / P2）
- 分级汇总：**新 P0 × 0；新 P1 × 0；新 P2 × 0；新 P3 × 3**

## 起因

R9-P6WF3c（Claude）按 R9-L6aR3 的复核修了两条：R3-P2-1 `defaultIsProcessAlive` 在 `ps` 没跑起来 / 超时（`status === null`）时判死，方向与注释「保守判活」相反，且函数未导出、零测试；R3-P3-1 `ps -o lstart=` 的输出随 locale 变化，spawn 时没固定 `LC_ALL`。本行由异厂确认两条是否真关闭，并重点查三件事：`ps` 正常但 `lstart` 解析不出时是否仍保守判活、`R9P6WF3-1` 是否真测到生产实现且有没有永远通过的断言、修复有没有引入新的 P0 / P1。

## 改了什么

- 未改任何代码、测试、`.sb`、脚本。
- 只新增本报告，并把 `tasks/BOARD.md` 的 R9-L6aR4 状态改为「待验收」。

## 查了什么

- 代码：`workers/qoder-writer.js` 的 `defaultIsProcessAlive`（:1205-1231）、工厂接线（:1244-1247）、两个调用点（:1676 派工入口自愈、:1613 孤儿 pid 复核）、`cliProcess` 的记录方式（:1884-1890）、`module.exports`（:2503）。
- 测试：`test/r9-session-qoder.js` 的 `R9P6WF3-1`（:1936-1957）与文件头、测试运行器（:1962-1979）。
- 文档：`docs/review-r9-l6ar3.md`、`docs/handoff-r9-p6wf3c.md`、`tasks/BOARD.md`；`tasks/BOARD-archive-r9.md` 只用 grep 取了 R9-P6WF3c 一行的原文。

## 一、两条是否关闭

| 复核项 | 判定 | 证据 |
|---|---|---|
| **R3-P2-1** ps 启动失败 / 超时判死、函数未导出、零测试 | **已关闭** | `qoder-writer.js:1221`：`!r \|\| r.error \|\| r.status === null \|\| r.status === undefined` 一律回 `true`，排在判死分支（:1223）之前；判死只剩两处——`kill(pid, 0)` 报 `ESRCH`（:1210）和「status 非 0 且输出为空」（:1223）。`spawn` 可注入（:1205 的第三个解构位，默认 `spawnSync`），生产调用只传 `{ pid, startedAt }`（:1676、:1613），走默认实现。函数已导出（:2503）。回归 `R9P6WF3-1` 第 3)、4) 组直接调用导出的生产函数。 |
| **R3-P3-1** `lstart` 输出依赖 locale | **已关闭（代码层面；真实输出形态待 L9 真机留证）** | `qoder-writer.js:1218`：`env: { ...process.env, LC_ALL: 'C' }`。回归 `R9P6WF3-1` 断言注入的 spawn 收到 `opts.env.LC_ALL === 'C'`（:1947）。 |

交付文件「改了什么」逐条对得上：四点修法、五个测试场景、导出位置都与代码一致。

## 二、重点三问

**① `ps` 正常但 `lstart` 解析不出时是否仍保守判活：是。**
- `:1224` 拿 `Date.parse(raw)`，结果不是有限数（NaN）时 `:1225` 的比较不成立，直接落到 `:1230` 回 `true`。status 为 0 且输出为空、status 非 0 但有输出，同样落到底部回 `true`。
- `startedAt` 不是有限正数时整个 `ps` 段跳过（:1213），回 `true`；spawn 抛异常也被 `:1228` 吞掉回 `true`。
- 剩下的唯一判活→判死风险是「解析出了错误但有限的时间」：只有当解析结果比记录的 `startedAt` 晚 5 秒以上才判死。`startedAt` 在 `await launcher.launch()` 返回**之后**才取（:1885），所以活进程的 `lstart` 永远不晚于它，启动慢不会造成误判；会误判的只有系统时钟在进程启动后回拨（R3 已记，理论情形）。
- 这条分支**没有测试**（见 R4-P3-1）。

**② `R9P6WF3-1` 是否真测到生产实现、有无永远通过的断言：真测到了；没有严格意义上永远通过的断言，但有一条偏弱。**
- 真测到的依据：`:1937` 取的是 `qoderWriterMod.defaultIsProcessAlive`，就是 `:2503` 导出的那个函数，也正是 `:1247` 工厂在没有注入 `isProcessAlive` 时用的默认实现（同一个函数对象）。假的只是 `spawn`。
- 逐组核对：

| 组 | 用例 | 旧实现上的结果（按代码推演） | 判定 |
|---|---|---|---|
| 1) | pid 1、status 0、带启动时刻 → `true` | `true`（旧实现回 `false` 的只有 status null 一支） | 偏弱，见下 |
| 1) | `calls.length === 1`、`env.LC_ALL === 'C'` | 旧实现不收 spawn 参数 → `calls.length` 为 0，**红** | R3-P3-1 的回归，有效 |
| 2) | pid 2147483646 → `false` | `false` | 走的是 `kill` 报 `ESRCH`，不经过 `ps`；防把判死改没，有效 |
| 2b) | status 1、空输出 → `false` | `false` | 防修过头（把「`ps` 正常查不到」也判活），有效 |
| 3) | `status: null` + `error` → `true` | **红**（旧 :1220 判死） | R3-P2-1 回归，有效 |
| 4) | `status: null`、无 error → `true` | **红** | R3-P2-1 核心，有效 |
- 偏弱的一条：1) 的「活进程判活」。无论 `lstart` 解析成功（差值 0 → 活）还是解析失败（NaN → 活），结果都是 `true`，这条断言分不出两者，等于只证明了「不判死」。
- 环境依赖：1)、2b)、3)、4) 都用 pid 1，靠 `kill(1, 0)` 在非 root 下给 `EPERM`、root 下成功，两种情况都走到 `ps` 分支（:1207-1212，交付的备注属实）。如果别的环境给出其他错误码，函数在 :1211 提前回 `true`，`calls.length === 1` 会红，不会静默通过。
- 「先红」只观察到第一条断言（未导出），交付和 Muse 验收时都已写明。按上表推演，1) 的 `calls.length`、3)、4) 在旧实现上也会红，但本行只读、不能回滚代码去实际看，这一条是推出来的。

**③ 新 P0 / P1：无。** 改动只在 `defaultIsProcessAlive` 函数体和一个导出，没有碰 `allow_once` 唯一放行点、版本准入、`.sb`、`launcher.js`、会话结算逻辑。新分支的方向全部是「更保守」：原本会被误判死的情形现在判活，后果是残留 `open` 记录继续回 `SESSION_STILL_OPEN`、不发 prompt，属于 fail-closed。

## 三、新问题

### P3（以后修）

- **R4-P3-1 `lstart` 相关的两条分支没有用例。** 缺 ① `ps` 正常（status 0）但输出不是可解析的启动时刻 → 应判活（就是本行重点 ①，现在只有代码保证）；② `lstart` 比记录晚 5 秒以上 → 应判死（pid 复用检测，是 `lstart` 比较存在的唯一理由，零覆盖）。补两条假 spawn 用例即可，各一行。
- **R4-P3-2 活进程用例的时间串不是 `ps` 的真实格式。** `:1943` 用 `toUTCString()`（`Fri, 27 Nov 2026 03:58:31 GMT`），`ps lstart` 在 `LC_ALL=C` 下是 `Fri Nov 27 11:58:31 2026`。真实格式能否被 `Date.parse` 解析本行**未实测**（只允许跑那一条测试命令）。按经验 V8 能解析这种形态，但如果不能，后果是永远判活、R2-P2-2 ( a ) 的自愈等于没修且没有测试会红。建议 L9 真机留证时把一条真实 `lstart` 输出原样抓进测试当夹具。
- **R4-P3-3 注入的 spawn 只断言了 `env.LC_ALL`。** 没断言命令是 `/bin/ps`、参数是 `-o lstart= -p <pid>`。

范围外、不需要改：`launcher.js:451`、:948 的 `ps` 调用也没固定 `LC_ALL`，但它们取的是 `pid / ppid / pgid / command` 列，不依赖 locale。

**L9 真机留证项**：① 非 root 下 `LC_ALL=C /bin/ps -o lstart= -p <pid>` 的原始输出，以及 `Date.parse` 对它的结果；② `ps` 对不存在的 pid 的退出码（2b) 用的是 1）。

## 四、测试本身

- `R9P6WF3-1` 与交付描述的五个场景一致，没有多余的断言，也没有发现写成永远通过的断言。
- 测试没有经过 `createQoderSandboxWriter`，所以「工厂默认用 `defaultIsProcessAlive`」这行接线（:1244-1247）没有用例；`R9P6WF2-2` 注入的是假实现。接线只有一行三元表达式，不单独分级。

## 五、测试结果

| 命令 | 实际结果 |
|---|---|
| `node test/r9-session-qoder.js` | **17 passed, 0 failed**，退出码 0（16 旧 + `R9P6WF3-1`） |

与交付写的「后绿 17 passed, 0 failed」一致。未出现 exit 71 / 嵌套沙盒拒绝。
交付写的 `npm test` 395、集成 42 passed + 7 skipped 本行**没有重跑**（行内限定只跑一条命令），数字与 BOARD 上现行基线一致，但属于未独立验证。
按本行限定未跑 `npm test`、`npm run test:integration`、`test/r9-session.js`、探针，未联网、装包、调用模型。

## 六、文件改动范围核对

用 `stat` 核对 mtime（只读），与交付「用时约 2 分钟（01:49 – 01:52）」对照：

| 文件 | mtime | 判定 |
|---|---|---|
| `test/r9-session-qoder.js` | 11-27 01:50:24 | 在窗口内，已改 |
| `workers/qoder-writer.js` | 11-27 01:50:35 | 在窗口内，已改 |
| `workers/harness/acp.js` | 11-27 01:00:16 | 早于窗口，未改 |
| `workers/harness/session-store.js` | 11-27 01:00:21 | 早于窗口，未改 |
| `workers/sandbox/launcher.js` | 11-26 14:37:32 | 早于窗口，未改 |
| `scripts/sandbox/qoder-product.sb` | 11-26 14:35:19 | 早于窗口，未改 |
| `main.js` | 11-26 18:38:50 | 早于窗口，未改 |
| `test/unit.js` | 11-26 23:42:38 | 早于窗口，未改 |
| `run.js` | 根目录下不存在 | 未定位，未核对 |

与交付写的「只改 `qoder-writer.js`、`test/r9-session-qoder.js`」一致。

## 七、实际读取与执行范围

实际读取：

- `tasks/BOARD.md`、`docs/review-r9-l6ar3.md`、`docs/handoff-r9-p6wf3c.md`
- `workers/qoder-writer.js`（:1170-1252、:1576-1624、:1640-1715、:1868-1938、:2470-2505，以及三次 `grep` 命中的行）
- `test/r9-session-qoder.js`（:1-80、:1900-1979，以及 `grep` 命中的行）
- `workers/sandbox/launcher.js`（只 `grep` 了 `spawnSync` / `LC_ALL` / `lstart`）
- `tasks/BOARD-archive-r9.md`（只 `grep` 了 R9-P6WF3c 一行）

实际执行命令：

- `node test/r9-session-qoder.js`，一次。
- 清单外的只读命令：`ls`、`stat`、`wc`、`grep`（列目录、核对 mtime 与行数、取归档行原文）。没有写、删、移动任何文件。

未读 `.env`、`.auth`、任何凭证文件，未读 `tasks/BOARD-archive.md`。

本次只新增本报告，并把 `tasks/BOARD.md` 的 R9-L6aR4 状态改为「待验收」。
