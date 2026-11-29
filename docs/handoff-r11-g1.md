# R11-G1 交接：R11 模块收尾 + 六个测试文件注册

## 起因

R11 的六个模块（C1 依赖图 / B 分级 / C2 归属与租约 / D 盲测 / E 归因恢复 / F 集成与发布）代码都已完成，但 `test/r11-*.js` 六个文件**一个都没注册进 `test/unit.js`**：现行基线 614 条单测里没有一条 R11 用例，等于整轮新模块没有回归网。同时两份复核留了尾巴：

- `docs/review-r11-fi.md`（FIR）P1：绑定扫描遇到「key 不是合法字符串」的历史记录（数字、0、false、null、空串）时，把展示标签（`String(42)` → `"42"`）当成了 key，随后 `publishStateBlock` 又按「同名就不算别的 key」把它过滤掉。结果：旧版写过数字 `42` 的绑定，用字符串 `"42"` 请求发布时闸门放行、`applyCalls=1`。P2-2：没有 `lockId` 的旧锁定，`coordinator.unlock` 返回 `ok:true`，但日志里写不出可用的清除凭据，后面仍然 `BINDING_LOCKED`——报成功却没解开。P2-3：纯空白 `lockPath` 能过构造，`Symbol` / 无原型对象当 `actor` / `reason` 会抛原生 `TypeError`。
- `docs/review-r11-e.md`（ER）P2-1：`project/role-recovery.js` 约 `:367` 的 D 载荷降级分支（`known===false` 或 `status==='unknown'` → `pending_verification`）没有断言，变异体能活。P3-2：`MAX_PLAN_REVISIONS_PER_ISSUE` 只被导出、没参与判定。P3-5：`createRecoveryStore` 遇到未知选项静默忽略，换人重启时可能以为在持久化、其实只是内存态。
- 集成 R10-G 用例（`test/integration.js` 约 `:4059`）偶发 `'auto' !== 'deepseek'`（FF / FI 两次，各一次，重跑即过）。

## 改了什么

只动板上列出的 8 个文件，没碰 `main.js` / `run.js` / 界面 / `workers/`。

### 1. `project/role-integration.js`（P1 + P2-2 + P2-3）

**根因 1（P1 的一半）：日志读取按真值丢记录。** `createPublishJournal.records()` 原条件 `if (rec && typeof rec === 'object' && rec.key)`——`0` / `''` / `false` / `null` 的历史 key 直接被丢掉，扫描根本看不到冲突行。
修法（`:980`）：改成 `Object.prototype.hasOwnProperty.call(rec, 'key')`，只要有 `key` 字段就交给扫描判定。
回归测试：`旧版 0 / false / null / 空串 key 冲突：都按未知锁定阻断所有 key`、变异体 `恢复按真值丢弃 key（0/false/null/空串冲突行读不到）`。

**根因 2（P1 的另一半）：展示标签参与同名过滤。** `scanBindingState` 对未知 key 用 `String(rawKey)` 当 label 塞进 `locked`，`publishStateBlock` 再 `state.locked.filter(other => other !== key)`——字符串 key `"42"` 与数字记录的 label `"42"` 相等，被判成「不是别的 key」。
修法（`:1272` `diagnosticLabel`、`:1302`~`:1350` `scanBindingState`、`:1355` `publishStateBlock`）：
- 未知 key 的记录改成 `{key: null, label, unknown: true, keyType, lockId, revision, publishId}` 进 `locks`，同时把 `label` 放进 `locked` / `unknownKeys`（`unknownKeys` 只为诊断与排序）；
- 新增返回值 `unknownLocks`（谁、什么类型、哪条 lockId）；
- `publishStateBlock` 改成 `otherLocked = [...state.unknownKeys, ...state.locked.filter(other => other !== key && !unknownLabels.has(other))]` 再去重——**所有未知 key 一律阻断所有 key，label 只出现在 `lockedKeys` 里给人看**。
回归测试：`旧版数字 key 冲突：字符串 "42" 也发不出去，标签只做诊断（R11-FI P1）`（断言 `"42"` 与 `normal-key` 都 `BINDING_LOCKED`、`applyCalls===0`、`unknownLocks[0].key===null` 且 `keyType==='number'`）、`旧版 0 / false / null / 空串 key 冲突…`、变异体 `恢复同名过滤（数字 42 的标签放行字符串 "42"）`。

**根因 3（P2-2）：解锁没验闸门。** `applyUnlock` 只写日志就回 `ok:true`。
修法（`:1392`~`:1455`）：
- 扫描后先把「注定解不开」的锁定挑出来（`item.unknown === true || !item.lockId`），命中就**不写日志**、返回 `LEGACY_LOCK_NEEDS_MIGRATION` + `lockedKeys`（label 列表）；
- 写成功后**再扫一遍**，只核对自己点名的那几条 `lockId` 是否还在 `after.locks` 里，仍在就返回 `LEGACY_LOCK_NEEDS_MIGRATION`（带已写入的 `record.revision`），不报成功；
- 扫描之后才写进来的新冲突（别的锁，不是这次解锁没生效）不算失败，仍 `ok:true`——否则 `test/r11-role-integration.js` 的「解锁与追加之间插入新冲突」用例语义会被改坏。
回归测试：`无 lockId 的旧锁定：unlock 返回 LEGACY_LOCK_NEEDS_MIGRATION，不写日志也不报成功`（同时覆盖 `coordinator.unlock` 与 `unlockBinding` 两条入口、断言日志字节不变、后续 key 仍 `BINDING_LOCKED`）。

**根因 4（P2-3）：原生类型异常。** `clipText` / 报错拼串 / `validate*` 直接用 `String(value)` 或 `value.trim()`。
修法：`:85` `safeText(value)`（string 直返；`null`/`undefined`/`symbol` 显式处理；其余 `try String()`，抛就退到 `Object.prototype.toString.call`，再抛给 `'[unprintable]'`）、`:104` `clipText` 走 `safeText`、`:108` `dedupeStrings`、`:1087`/`:1462` `UNLOCK_FORBIDDEN` 消息走 `safeText(actor)`、`:1573` `createPublishCoordinator` 对 `journalPath` / `lockPath` 补「空串或纯空白 → `LOCK_PATH_REQUIRED`」。
回归测试：`入口类型边界：纯空白路径、Symbol / 无原型对象都不再抛原生异常`（空白 `lockPath`/`journalPath` → `err.code==='LOCK_PATH_REQUIRED'` 且不建日志；`Symbol` / 无原型对象 / `0` / `['owner']` 作 actor → `UNLOCK_FORBIDDEN`；作 reason → `UNLOCK_REASON_REQUIRED`；`journal.abort({reason: nullProto, detail: Symbol()})` 落盘成 `'[object Object]'` / `'Symbol(detail)'`）。

### 2. `project/role-recovery.js`（ER P2-1 / P3-2 / P3-5）

- **P3-2 选「真正接线」**：`MAX_PLAN_REVISIONS_PER_ISSUE`（`:24`）保留注释说明它在 `decide()` 里的位置，并在判定链 `:1539` 加 `} else if (prev.planRevisions >= MAX_PLAN_REVISIONS_PER_ISSUE) { roundCapExceeded = true; }`（插在 `revisedSet.has(issueKey)` 之前）——把常量调成 0 就立刻改成「一次改计划都不许」，行为随常量动，不再只是导出。
  回归测试：`改计划额度接线：revisedIssues 被手改清空，planRevisions 仍然封顶`（落盘后手改 `planRevisions=1` / `streak=0` / `totalRounds=0` / `revisedIssues=[]`，重开 store 仍必须 `STOP_STUCK` + `needsOwner`）。
- **P3-5**：`createRecoveryStore`（`:1331`）改白名单校验：非对象 / 未知选项（`unknownOptions` 点名）/ `storePath` 非 `null` 且非非空字符串 / `now` 既非函数又非有限数 → 返回 `{ok:false, error:'RECOVERY_STORE_INVALID_OPTIONS', code, detail, unknownOptions}`，**不返回 store**（调用方摸不到 `.decide`，不会以为在持久化其实是内存态）。
  回归测试：`createRecoveryStore 只认 storePath/now：未知选项返回错误，不静默退化成内存态`（含 `{storepath: ...}` 小写拼错 → `unknownOptions:['storepath']`，合法调用照常可用）。
- **P2-1（补断言，不动实现）**：`test/r11-role-recovery.js` 新增 `D 载荷降级分支：known=false / status=unknown 一律 pending_verification，不许用桩猜归属`（`known:false` / `status:'unknown'` / 两者同时三种降级载荷都必须 `pending_verification` 且 `verified===false`；`known:true` 对照照常改派；`evaluateRecovery` 停在 `HOLD_PENDING_TEST_EVIDENCE`）。同时补第 5 条变异体 `D 载荷说不确定却照样改派（降级分支失效）`（锚点 `project/role-recovery.js:373` 的 `if (externalTestOwnership.known === false || externalTestOwnership.status === 'unknown') {` → `if (false) {`），因为 ER 复核的 M6 就是这样活的。**踩坑记录**：探针载荷必须带上 `ownerByTestPath` 里一条完整 tester 归属，否则关掉降级分支后仍会走别的兜底判 `pending_verification`，变异体测不出来。

### 3. `test/r11-role-integration.js`（49 → 53）

新增 4 条（上面点过名字的三条 + `入口类型边界…`）。同时把整个文件从同步 runner 改成 `async function runRoleIntegrationTests(test)` 并把 53 个 `test(...)` 全部改成 `await test(...)`（见下一条，这是注册后差点丢 24 条用例的根因）。变异表把「只查当前 key」的锚点改成单行 `const unknownLabels = new Set(state.unknownKeys);`，并新增两条变异：`恢复同名过滤…`、`恢复按真值丢弃 key…`。

### 4. `test/r11-role-recovery.js`（11 → 14）

新增 `D 载荷降级分支…`、`createRecoveryStore 只认 storePath/now…`、`改计划额度接线…`，变异从 4 条扩到 5 条（用例名同步改成「变异 5 条必须全被抓」）。

### 5. `test/unit.js`（614 → 752）

在 `r10-group` 之后按现有写法登记六个 runner（`:1062`~`:1067`）：

```js
await require('./r11-role-dependencies').runRoleDependencyTests(test);
await require('./r11-role-plan').runRolePlanTests(test);
await require('./r11-role-scope').runRoleScopeTests(test);
await require('./r11-role-tests').runRoleTestsSuite(test);
await require('./r11-role-recovery').runRoleRecoveryTests(test);
await require('./r11-role-integration').runRoleIntegrationTests(test);
```

**这里抓到一个「注册了但其实没跑」的问题（差点把 24 条用例静默丢掉）**：`test/r11-role-integration.js` 原来是同步 `function runRoleIntegrationTests(test)`，内部 53 个 `test(...)` 全是并发启动、没人 `await`。`unit.js` 的 `await require(...)` 等的是一个已经 resolve 的 `undefined`，main 立刻打印计数并 `process.exit`，还在飞的 24 条被进程退出掐死。证据：给 `test()` 加临时埋点后 `REG` 752 条、`DONE` 728 条，缺的 24 条全在 `test/r11-role-integration.js` 768 行之后（单飞发布、6 条 `publishOnce`、绑定级 2 条、抢锁后二次检查、`unlockBinding` 4 条、journal 层、保留 key、协调器解锁、lockId 精确匹配、历史数字 key、入口类型边界、变异、真实实现自检，以及本行新加的 4 条）。
修法：runner 改 `async`、53 个调用点全部 `await`、直跑入口改成 `(async () => { ... })()`。没有删测试、没有加跳过、没有加重试。

### 6. `test/r9-isolation.js`

`entries` 白名单加六项：`'r11-role-dependencies'`、`'r11-role-plan'`、`'r11-role-scope'`、`'r11-role-tests'`、`'r11-role-recovery'`、`'r11-role-integration'`。每个 entry 都按原有规则走子进程 + `R9 isolation probe`（`fallbackReads===0`、`fixtureVisible===false`、`inheritedVisible===false`），没有放宽任何断言、没有加通配。`node test/r9-isolation.js` → **1 passed, 0 failed**。

### 7. `test/integration.js`（只动 R10-G 用例的测试侧）

**根因（⑤ 的偶发）**：这条用例在 leader 窗发完 `spaceSetLeader` 之后**立刻同步读两个窗口的下拉值**再断言 `'deepseek'`。可是两窗的下拉都是异步刷出来的：

- `leader.html`：`space:selected` 广播 → `loadSnapshot`（`leader.html:2043`）→ `renderLeaderModelSelect`（`leader.html:714`）；
- `index.html`：`loadSpacesList` / `loadMemberCollabView`（`index.html:2888` / `:3399`）→ `applyMemberViewState` → `refreshMemberCollabUi` 里才写 `#space-leader-select`（`index.html:3131`）；
- 而 `index.html:2901 onSwitchSpace` 是**开头就同步改 `currentSpaceId`、后面才 await 一串快照**，`spaceSetLeader` 又会用同一个 `selectionRevision` 再广播一次——两次 `onSwitchSpace` 会重叠，先发的旧响应可能后到，把 `memberViewState.leaderBinding` 盖回旧值。用例原来只等 `currentSpaceId`（同步赋值，等于没等快照），于是读到哪一份全看调度，偶发 `'auto' !== 'deepseek'`。
- 反证：`spacesManager.getSpaceMeta(spA/spB)` 那两条断言是**同步读活对象**，`setSpaceLeader` 在 IPC 返回前就写完 meta，它们不可能过期；所以出错的一定是 DOM 那两条，方向也正好是「实际 auto / 期望 deepseek」。
- 另做过一次取证：在写入返回后**立刻**读两窗下拉，连跑 5 次都是 `["deepseek","deepseek"]`——说明这个缝隙窄、不是每次都能撞上，和「偶发、重跑即过」一致。

修法（**没有加重试、没有跳过、没有放宽断言**）：写入成功后显式驱动两窗刷新（`lwc.loadSnapshot(false)`、`wc.loadSpacesList()+loadMemberCollabView()`），然后把「读 DOM + 判两个下拉都等于 `deepseek`」放进**同一次 `waitUntil` 原子完成**，断言用的就是让条件成立的那份快照，读与断言之间没有缝隙；超时时把两窗当时的值带进错误消息。同时给这段加了两条取证：
- `assert.notStrictEqual(spA.spaceId, spB.spaceId, …)`——防「两个群其实是同一条记录」（`createSpace` 按 `dev+ino/realPath/projectId` 去重，命中就返回老群），那才是真串群；
- `before/after` 的 `listSpaces()` 负责人快照进断言消息——万一真串群，消息里直接看得出是谁被带走了。

回归证据：改完后**连续串行跑集成 6 + 5 次全绿**（见下表），`R10-G` 用例每次都过。

## 计数（串行跑，全部本机实测）

| 项目 | 结果 |
|---|---|
| `npm test` | **752 passed, 0 failed**（基线 614 + 新增 138） |
| 每文件贡献 | r11-role-dependencies 15 / r11-role-plan 12 / r11-role-scope 18 / r11-role-tests 26 / r11-role-recovery 14 / r11-role-integration 53 = **138** |
| 单跑 `node test/r11-role-integration.js` | 53 passed, 0 failed |
| 单跑 `node test/r11-role-recovery.js` | 14 passed, 0 failed |
| 单跑 `node test/r9-isolation.js` | 1 passed, 0 failed |
| 集成第 1 轮（加取证快照、改 waitUntil 之前） | 44 passed, 0 failed, 7 skipped |
| 集成串行 6 次（waitUntil 版） | 44 / 0 / 7 ×6，逐次 exit=0 |
| 集成串行 5 次（最终原子版） | 44 / 0 / 7 ×5，逐次 exit=0 |

## 留给 G2 / 已知限制

1. **⑤ 的根因在测试侧，产品代码没动**，符合本行约束。但 `index.html:2901 onSwitchSpace` 「同步改 `currentSpaceId`、异步拉快照，允许两次重叠且后到的旧响应会覆盖新值」是真实的界面体质问题（用户在切群瞬间切换负责人，界面下拉可能短暂显示旧值）。本行按规矩不改界面，建议 G2 收尾时做一次「切群快照带 revision 校验 / 丢弃过期响应」的加固。
2. 解锁入口 `coordinator.unlock` / `unbind` 的返回值多了 `LEGACY_LOCK_NEEDS_MIGRATION`（含 `lockedKeys`），G2 接线时要把这个码如实交给老板（人工迁移历史 journal），**不要自动重试、不要当成 `NOTHING_TO_UNLOCK`**。
3. `createRecoveryStore` 现在会在未知选项时返回 `{ok:false}` 而不是 store；G2 若新增选项，必须同步加进 `STORE_OPTION_KEYS`（`project/role-recovery.js:30`），否则会拿到错误对象。
4. 本行没有碰 `.git`、没有跑任何 git 命令、没有加拦 git 的预加载、没有跳过或屏蔽任何用例。
