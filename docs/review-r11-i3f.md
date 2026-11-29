# R11-I3F 复核报告（R11-I3FR）

## 起因

R11-I3F（Gemini）按我上一轮 `docs/review-r11-i3.md` 第 4–5 节修了三组问题：① P2——真实 `createProjectLockManager` 下两窗并发，第二窗撞 `PROJECT_LOCKED` 直接失败、拿不到同一张回执；② 三条缺网回归（M09 写后整树实算、M11 快照清单 treeHash 自证、M12 落盘 `expectedSha256`/`mustNotExist`）；③ P3——`recordOpIntent`/`recordOpReceipt` 的 `key` 被调用方覆盖。本行复核这三组修得对不对、新回归是不是真能抓变异，并**自己在 /tmp 副本里重做变异**。

结论：**三组都修到位**。67 条专项全绿（62+5），全量 806/0、集成 46+7；我自己的 8 条变异抓 6 条；真实锁探针 `sameReceipt:true`，且只真发布一次。另有 2 条新变异存活：都在 P2 新分支的**负路径**上（相位不是 COMPLETED 的记录、日志版本不受支持的记录被当成「已完成回执」读回）——实现本身是对的，但新用例只覆盖了「无记录」这一种负面情形，**这两条负路径没有回归网**，建议补。整体判：可以进待验收，缺网建议由 I3F 补或 I4 接线时顺带。

## 改了什么

只新增本文件 `docs/review-r11-i3f.md`，并把 `tasks/BOARD.md` 里 R11-I3FR 行的状态由「等待」改成「待验收」。**没有改动任何代码、测试、界面文件**；所有变异都在 `/tmp/r11i3fr-copy` 副本里做，真实仓库一个字节没动。全程未跑任何 git 命令，未读 `.env`。

---

## 1. 实跑证据（真实仓库，串行）

| 命令 | 结果 | 与 I3F 交接是否一致 |
|---|---|---|
| `node test/r11-role-integration.js` | **67 passed, 0 failed**（2.842s） | 一致（62→67，新增 5 条） |
| `npm test` | **806 passed, 0 failed** | 一致（801→806，专项已注册进 `test/unit.js:1067`） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **46 passed, 0 failed, 7 skipped** | 一致 |

## 2. 逐条核对 I3F 的三组修改

### ① P2：第二窗等待并回读同一张回执

实现位置 `project/role-publish-host.js:226-261`：`lockManager.acquire` 失败且 `error === 'PROJECT_LOCKED'` 时，先用 `journal.inspectFormatVersion().valid` 复核日志版本（`journalValid`），再看 `journal.latest(publishKey)`；不是 `COMPLETED` 就 `await coordinator.waitForCompletion(publishKey)`（`role-integration.js:1808`，轮询 `journal.latest` 到 `waitMs` 上限），再回头读一次 `latest`；只有 `done.phase === COMPLETED` 且版本仍有效才返回 `{ ok: true, published: false, duplicate: true, receipt: done.receipt, publishId: done.publishId }`；否则照旧返回 `PROJECT_LOCKED`。

判定：**修法正确**，且不是「先等一会儿再看有没有记录」的糊法——它复用协调器自己的 `waitForCompletion`，只认 `COMPLETED`，不重发、不写日志。

真实锁实测（我上一轮的探针 `/tmp/r11i3r-probe-lock.js`，现在跑在新代码上）：

```json
{"a":{"ok":true,"code":null,"published":true,"receiptId":"rcpt-pub-de8412952ba69d62-286223d9"},
 "b":{"ok":true,"code":null,"published":false,"receiptId":"rcpt-pub-de8412952ba69d62-286223d9"},
 "sameReceipt":true}
```

只有一窗 `published:true`，第二窗 `published:false` 且回执 id 完全相同 ⇒ 上一轮的 P2 消失。

新用例 `R11-I3F P2：真实 createProjectLockManager 下两窗并发…`（`test/r11-role-integration.js:2155`）我确认没有作弊：用的是 `filesApi.createProjectLockManager`（不是恒 ok 的假锁），外面只包一层计数 spy（`acquireCalls`/`lockedHits`），断言 `acquireCalls===2`、`lockedHits===1`、`applyCalls===1`、`sameReceipt===true`、`[published].sort()===[false,true]`、`[duplicate].sort()===[false,true]`、`realLockManager.isLocked(binding)===false`，并额外覆盖「无关任务占同一把真实项目锁（同 binding、不同 owner）」→ 仍 `PROJECT_LOCKED`。

### ② 三条缺网回归

| 我上一轮的存活变异 | 新用例 | 复跑判定 |
|---|---|---|
| M09 写后整树实算造假（`computeCandidateTreeHash(postWalk)` → `mergeCard.finalTreeHash`） | `R11-I3F 缺网回归（M09）`（:2257）：`onAfterOp` 改真实目录后断言 `RESUME_REQUIRED` + `phase===applying` + 日志 `latest().phase===applying` | **CAUGHT** |
| M11 清单 treeHash 自证（`computeTreeHash(entries)` → `snapshot.treeHash`） | `R11-I3F 缺网回归（M11）`（:2278）：篡改 `files/a.js` 字节**并**同步改 `manifest.entries['a.js'].size/sha256`，故意留旧 `treeHash`，断言 `verifySnapshotIntegrity` 与 `loadVerifiedSnapshot` 都 `SNAPSHOT_CORRUPT` | **CAUGHT** |
| M12 落盘去掉 `expectedSha256`/`mustNotExist` | `R11-I3F 缺网回归（M12）`（:2315）：`onBeforeApply` 里把 `a.js` 改成 `EXTERNAL-EDIT`（modify 闸）、把 `new.js` 改成 `EXTERNAL-ADD`（add 闸），断言 `CONCURRENT_WORKSPACE_EDIT` 且外部内容一字不丢 | **CAUGHT** |

判定：三条用例都打在真实防线所在的那一层（M12 直调 `publishFrozenToBinding` + `disableAutoRollback`，正是上一轮探针的复现路径），不是空断言。

### ③ P3：`recordIntent`/`recordReceipt` 的 key 展开顺序

`project/role-integration.js:1943` `return journal.recordOpIntent({ ...opInfo, key });`、:1945 `recordOpReceipt({ ...receiptInfo, key })` —— 顺序已钉死。回归用例 `R11-I3F P3`（:2363）从 `apply` 里传 `key:'spoofed-key'` 调两个回调，断言真实 key 上 `intendedOps.length===1`、`appliedReceipts.length===1`、`latest('spoofed-key')===null`。把顺序改回去（我的 MP3）该用例立刻红 ⇒ 网是真的。

## 3. 我自己做的变异（/tmp 副本）

环境：`rsync -a --exclude node_modules --exclude .git --exclude .env --exclude logs ./ /tmp/r11i3fr-copy/` ＋ `node_modules` 软链；原件备份 `/tmp/r11i3fr-pristine/`（四份源码 + 测试文件）。副本基线 **67 passed, 0 failed**；脚本 `/tmp/r11i3fr-mutate.js`，逐条改 → 跑整套专项 → 记录 FAIL → 从 pristine 恢复；末次恢复后再跑基线仍 67/0。

**计数：TOTAL=8，CAUGHT=6，SURVIVED=2，ANCHOR_MISSING=0。**

| # | 文件 | 变异 | 结果 |
|---|---|---|---|
| M09 | role-publish-host.js | 写后整树实算 → `mergeCard.finalTreeHash` | CAUGHT（`缺网回归（M09）`，66/1） |
| M11 | snapshot.js | `computeTreeHash(entries)` → `snapshot.treeHash` | CAUGHT（`缺网回归（M11）`，66/1） |
| M12 | qoder-writer.js | 落盘去掉 `expectedSha256`/`mustNotExist` | CAUGHT（`缺网回归（M12）`，66/1） |
| MP2 | role-publish-host.js | `if (lockErr === 'PROJECT_LOCKED')` → `if (false)`（第二窗不等不读） | CAUGHT（`R11-I3F P2`，66/1） |
| MP3 | role-integration.js | `{ ...opInfo, key }` → `{ key, ...opInfo }` | CAUGHT（`R11-I3F P3`，66/1） |
| MPUB | role-publish-host.js | 回读分支 `published: false` → `published: true`（假称已发布） | CAUGHT（`R11-I3F P2`，66/1） |
| MDUP | role-publish-host.js | 回读只判「有记录」不判 `phase === COMPLETED`（`done && journalValid()`） | **SURVIVED**（67/0） |
| MJV | role-publish-host.js | `journalValid()` 恒 `true`（不查日志格式版本） | **SURVIVED**（67/0） |

### 两条存活的探针证据（脚本 `/tmp/r11i3fr-probe-negative.js`）

构造三个负例，都是「项目锁被别人占着」+ 同发布键上已有记录：A=记录 `applying`（上次崩溃遗留）、B=记录已 `aborted`（锁定）、C=同 key 上有一条 `journalFormatVersion:1` 的伪造 `completed`（带假回执 `forged-v1`）。

真实代码（pristine 副本）三例全部正确挡住：

```json
{"applying":{"ok":false,"code":"PROJECT_LOCKED","duplicate":false},
 "aborted":{"ok":false,"code":"PROJECT_LOCKED","duplicate":false},
 "badVersion":{"ok":false,"code":"PROJECT_LOCKED","duplicate":false}}
```

- **MDUP**（不判相位）→ A/B 变 `{"ok":true,"code":null,"duplicate":true,"hasReceipt":false}`：没发布、也没回执，却回了一个「重复成功」，调用方若只判 `ok` 就会当结案。
- **MJV**（不判版本）→ C 变 `{"ok":true,"duplicate":true,"hasReceipt":true,"receiptId":"forged-v1"}`：从版本不受支持的日志里读回一张伪造回执。

两条都不被现有 67 条抓住 ⇒ 实现是对的，但 P2 新分支只回归了「无记录 → PROJECT_LOCKED」这一种负例，「有记录但不是 COMPLETED」与「日志版本不受支持」两种没有网。

## 4. 发现

### P3：P2 分支两条负路径缺回归网（MDUP / MJV）

建议在 `test/r11-role-integration.js` 的 P2 用例后面加两段（用真实 `createProjectLockManager`，先 `acquire` 一把别人的锁）：
1. 同发布键先 `journal.begin(...)`（或 `abort`）→ 调 `executeProductionPublish`，断言 `ok===false`、`code==='PROJECT_LOCKED'`、**`receipt` 为空**；
2. 同发布键追加一条 `journalFormatVersion:1` 的 `completed` 记录（带假回执）→ 断言 `ok===false`、`code==='PROJECT_LOCKED'`，且**绝不返回那张假回执**。

影响面：回归一旦被改坏，表现是「没发布却提示已完成」或「读回伪造回执」，比报错更难查，所以值得补网。

### P4：版本不受支持时返回码不统一（语义小差异）

同一条「日志版本不受支持」的事实，在正常发布路径返回 `JOURNAL_VERSION_UNSUPPORTED`（`publishOnce` 首段 `blockResponse`），在 P2 的锁失败分支只返回 `PROJECT_LOCKED`（`role-publish-host.js:227` 起 `journalValid()` 为 false 时不进回读、落到 `fail(lockErr)`）。行为上都拒绝，不错；但界面上会把「日志坏了要老板核对」显示成「目录被占用」，建议 I4 接线时把这种情况映射成 `JOURNAL_VERSION_UNSUPPORTED`。

### 备注：等待上限

第二窗最多等 `coordinator.waitMs`（`createBindingPublishCoordinator` 默认 5000ms，测试夹具 2000ms），轮询 25ms；真实项目锁被无关长任务占着时要等满上限才报 `PROJECT_LOCKED`。可接受，但 I4 接线时该值要与 UI「正在发布，请稍候」的时长对齐。

### 其他核查

- 未触碰 `project/role-run.js`（grep 无 I3F 相关改动痕迹），符合行内约束；
- `role-publish-host.js` 无 `console.log`/`debugger` 残留；
- 上一轮四条探针在新代码上复跑：`drift → RESUME_REQUIRED/applying`、`integrity → SNAPSHOT_CORRUPT`、`toctou → CONCURRENT_WORKSPACE_EDIT` 且外部内容保留（三条旧防线没被这轮改动削弱）；
- M10（写后 mode 比对）依旧是不可触达的纵深防线（`writeSafeFileAtomic` 自己 chmod，`umask 0o777` 压不掉），与本轮无关。

## 5. 判定

- I3F 三组修改：P2 真修（真实锁探针 `sameReceipt:true`、只发一次）、三条缺网真补（我的 M09/M11/M12 全被抓）、P3 展开顺序钉死（MP3 被抓）。
- 回归：67/0、806/0、46/0+7，与交接一致，专项已进全量。
- 变异：8 条、抓 6、存活 2（P2 分支的两条负路径），实现无误、缺网属实。
- 处置：**R11-I3F 进待验收**；两条缺网建议补在 `test/r11-role-integration.js`（用例名可用 `R11-I3F P2 负例：非 COMPLETED 记录不得当回执`、`…：版本不受支持的日志不得回读回执`），P4 一处返回码映射可并入 I4。
