# R11-FF 交接：publishOnce 对「已中止 / 中断」的 key 直接重发

## 起因

docs/review-r11-f.md（R11-FR，智谱/Kiro 复核）给了 1 个 P1、2 个 P2、2 个 P3。P1 的探针实测：同一个幂等 key 在日志里已经是 `aborted`（而且是 `EXTERNAL_EDIT_CONFLICT` 这种应该锁定发布的状态）或 `applying`（进程中途崩了）时，再调一次 `createPublishCoordinator().publishOnce()` 仍然会调 `apply`、返回 `published: true`。

这违反 docs/round11-role-split-arch.md 第 6 节的两条：崩溃后必须「先对账、撤旧租约、核对冻结树」才能继续；一旦无法把现场和外部改动区分开，就要「锁定该绑定的后续发布」，等老板处理，不许自己往前冲。

根因在 `project/role-integration.js` 的 `publishOnce`：它抢锁前和抢到锁后只做了一件事——`phase === completed` 就返回同一张回执（幂等重放），对 `aborted` / `applying` 没有任何分支，于是落到 `let record = again; if (!record) record = journal.begin(...)`，接着照常 `await apply(...)`。`journal.begin()` 本身是合法动作（`rolled_back` 之后确实该重开一轮），问题在于它被用在了不该重开的状态上。

## 改了什么

只动两个文件：`project/role-integration.js`（实现）和 `test/r11-role-integration.js`（用例 + 变异）。四个旧文件（candidate-gate / test-runner / snapshot / qoder-writer）一行没碰，C1/C2/D 只读。

### 1. 新增状态分类器（project/role-integration.js:1113、:1153）

`journalBlock(record)` 把「这条既有日志能不能直接再发」收敛成一个纯函数，`publishOnce` 抢锁前、抢到锁后各问一次：

| 既有记录 phase | 结论 | 返回码 | 是否调 apply |
| --- | --- | --- | --- |
| 无记录 | 可发 | — | 是 |
| `completed` | 幂等重放 | 走 duplicate 分支（原行为不变） | 否 |
| `rolled_back` | 现场已撤干净，允许同 key 重开一轮（会 `journal.begin` 新记录） | — | 是 |
| `applying` | 崩溃遗留，必须先对账续撤 | `RESUME_REQUIRED` | 否 |
| `aborted` + 锁定（`reason === EXTERNAL_EDIT_CONFLICT` 或记录上 `locked === true`） | 绑定锁死 | `PUBLISH_LOCKED`（带 `locked: true`） | 否 |
| `aborted` + 其它原因 | 现场不明，先收拾 | `PUBLISH_ABORTED` | 否 |
| 其它未知 phase | 不认识就别动 | `UNKNOWN_PUBLISH_STATE` | 否 |

`isLockedRecord(record)` 单独判「锁定」：`record.locked === true`，或 `reason` 归一化后等于 `EXTERNAL_EDIT_CONFLICT` / `EXTERNAL_EDIT_CONFLICT`（`BLOCKER` 常量值）/ `LOCKED`。`resumeInterruptedPublish` 在发现外部编辑冲突时走的正是 `journal.abort({ reason: BLOCKER.EXTERNAL_EDIT_CONFLICT })`，所以「冲突锁定 → 后续不许重发」这条链路现在闭合了。

### 2. `publishOnce` 的双重检查（project/role-integration.js:1188）

- 抢锁前（:1212）：`journalBlock(existing)` 非空 → 直接返回该错误码，`record` 一并带回，**不碰锁文件、不写日志**。
- 抢到锁后（:1238）：`journal.latest(key)` 再问一次 `journalBlock`。这一步是必须的——两个窗同时进来时，慢的那个拿锁前日志还是空的，拿锁后另一个可能已经写了 `aborted`。检查不过就释放锁返回。
- `record` 的重开条件从 `if (!record)` 收紧成 `if (!record || record.phase === ROLLED_BACK)`，只有这两种情况才 `journal.begin`。

### 3. 「另一个窗口正在发」不能被误判成崩溃遗留

`applying` + 锁文件存在，可能是别人正在写，也可能是崩溃留下的锁。这里不能一律 `RESUME_REQUIRED`（会把正常的并发第二个窗口打死，R11-F 的「两窗只发一次」用例就靠它俩拿同一张回执），也不能一律等（崩溃遗留就永远等下去）。处理方式：

- 抢锁前若 `existing.phase === applying` 且 `lockPath` 存在 → 走原来的 `waitForCompletion(key)`：对方完成就拿同一张回执返回 `duplicate`；
- 等不到（`waitMs` 用完仍没有 `completed`）→ 返回 `RESUME_REQUIRED`，detail 里写明「可能是崩溃遗留的锁」。宁可不发，也不猜。

于是「applying 一定不调 apply」这条不变量在两条路径上都成立，区别只是调用方看到的等待时长。

## 回归测试（test/r11-role-integration.js）

用例总数 26 → 31，`test/unit.js` 照旧不注册（按 BOARD 约定，新测试自带 `require.main` 入口独立跑）。

| 行号 | 用例名 | 断言要点 |
| --- | --- | --- |
| :860 | `publishOnce：applying（崩溃遗留）返回 RESUME_REQUIRED，applyCalls 必须为 0` | 先 `journal.begin` 造 `applying`、不留锁文件；`result.code === 'RESUME_REQUIRED'`、`applyCalls === 0`、`result.published === false`，日志里仍只有 1 条 applying 记录 |
| :879 | `publishOnce：aborted + EXTERNAL_EDIT_CONFLICT 锁定后返回 PUBLISH_LOCKED，applyCalls 必须为 0` | `begin` + `abort({reason: BLOCKER.EXTERNAL_EDIT_CONFLICT})`；`code === 'PUBLISH_LOCKED'`、`locked === true`、`applyCalls === 0` |
| :899 | `publishOnce：普通 aborted 也不盲目重发（PUBLISH_ABORTED）` | `abort({reason:'APPLY_FAILED'})` → `PUBLISH_ABORTED`、`applyCalls === 0` |
| :917 | `publishOnce：rolled_back 之后同 key 可以正常再发一次` | `begin` → `markRolledBack`；`publishOnce` 返回 `published === true`、`applyCalls === 1`，日志最新记录 `phase === 'completed'` |
| :946 | `publishOnce：锁被另一个窗口占着时，遇到 locked 记录也不会重发` | 先手工占住锁文件（模拟别的窗在写），再对 locked 记录发布：仍然 `PUBLISH_LOCKED`、`applyCalls === 0`（不能因为锁被占就退化成等待或重发） |

原有 26 条（拓扑顺序、写集重叠、环、不透明依赖、旧哈希、合成树散列、闸门全绿/跨树/部分测试/复核篡改、最小回退组、续撤、外部编辑锁定、单飞、describePublishOperations）全部保留，未削弱断言。

## 变异（test/r11-role-integration.js:1122「变异必须全部被抓到」）

原来 5 条，新增 2 条，共 7 条；每条都是「把源码里某个 guard 改成放行 → 探针必须能判出违规」，同时 :1134 用同一批探针在未变异实现上自检必须全部拦住（防探针写空）。

| 编号 | 变异内容 | 篡改点 | 真实实现 | 变异体 |
| --- | --- | --- | --- | --- |
| M1 | 忽略旧哈希 | `if (!isHash(file.baselineHash) || file.baselineHash !== actual) {` → `if (false) {` | 拦住 | 放行 |
| M2 | 丢掉拓扑边 | `if (toUses.has(relPath) && !writes.get(to).has(relPath)) {` → `if (false) {` | 拦住 | 放行 |
| M3 | 跨树使用绿灯 | `expectedTreeHash: isHash(expectedTreeHash) ? expectedTreeHash : null,` → `expectedTreeHash: null,` | 拦住 | 放行 |
| M4 | 跳过敏感回执 | `if (!hit || !hit.receiptId) {` → `if (!hit) {` | 拦住 | 放行 |
| M5 | 恢复时覆盖外部编辑 | `reconcileJournalOps` modify 分支 `state: 'conflict'` → `state: 'applied'` | 拦住 | 放行 |
| **M6** | **去掉 applying 拦截** | `journalBlock` 的 `case PUBLISH_PHASES.APPLYING:` 分支改为 `return null;`（后接原逻辑，不可达） | 拦住（applyCalls 0） | 放行（applyCalls 1） |
| **M7** | **去掉 locked 拦截** | `journalBlock` 的 `isLockedRecord(record)` 分支改为 `return null;` | 拦住（applyCalls 0） | 放行（applyCalls 1） |

M6/M7 的探针直接压在 `publishOnce` 上（`applyingRetryProbe` / `lockedRetryProbe`），不再只在判定函数内部转——这正是复核 P2-1 提的问题：变异如果只被「内部函数」抓住，就证明不了端到端拦截真的接上了。本轮 M1–M7 里至少有 M6/M7 走的是协同器入口。

## 实跑验证（串行，均为本项目根目录）

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `node test/r11-role-integration.js` | 0 | `31 passed, 0 failed` |
| `npm test` | 0 | `614 passed, 0 failed` |
| `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/integration.js` | 0 | `44 passed, 0 failed, 7 skipped` |

集成跑法提醒：本机 shell 默认带 `ELECTRON_RUN_AS_NODE=1`，直接 `npm run test:integration` 会让 Electron 以纯 Node 模式启动并在 `test/integration.js:14 app.setPath(...)` 处报 `TypeError: Cannot read properties of undefined (reading 'setPath')`，必须 `env -u ELECTRON_RUN_AS_NODE` 再跑。

集成里的 `R10-G 集成：…`（test/integration.js:4059）偶发 `'auto' !== 'deepseek'`（43 passed, 1 failed 一次，随后连跑 4 次 3 次全绿）。全仓 `grep role-integration` 除本行测试文件外没有任何 require，本次改动不可能进入该用例；判为既有偶发，未改其断言、未加任何重试或跳过。

## 边界与取舍

- **没有**放宽任何旧拦截：`evaluateReleaseGate`、`mergeCandidates`、`resumeInterruptedPublish`、`snapshot.rollbackPartialPublish` 的判定一行未动，`publishOnce` 只是在校验链最前面多挡了几种状态。
- 锁定是**按 key** 生效，不是全局锁：`journalBlock` 只看 `journal.latest(key)`。不同 key 的发布互不影响，符合「锁定该绑定（binding）的后续发布」的口径——同一棵树的重放用同一 key，换 key 等于换一次发布意图，需要调用方显式决定。
- `applying` 且锁文件存在的慢发布等不到结果时返回 `RESUME_REQUIRED` 而不是 `PUBLISH_IN_PROGRESS`：宁可让调用方去对账，也不给它「重试就能过」的错觉。这一条是相对 R11-F 的行为收紧，R11-F 的单飞用例（`Promise.all` 两窗）在对方能完成的情况下仍然拿到同一张回执，未受影响。
- 复核 P2-2（`TESTS_PARTIAL` 依赖调用方传步数、`runProjectTests` 不返回 `totalSteps`）与 P3 未在本行处理，仍留给后续行；本文件顺带更正行号：`computeCandidateTreeHashFromEntries` 在 `project/candidate-gate.js:496`（不是 R11-F 交接里写的 :1362），`journalBlock` 在 `project/role-integration.js:1113`，`publishOnce` 在 `:1188`。
- 本行全程未执行任何 git 命令，未加任何拦截 git 的预加载/钩子，未屏蔽、未跳过任何测试；变异全部在 `/tmp` 临时副本上做，不触碰真实仓库。
