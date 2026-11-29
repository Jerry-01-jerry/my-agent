# R11-FI 交接：解锁只认自己那一次锁定、key 只认非空字符串、解锁必须握同一把锁

## 起因

docs/review-r11-fh.md（R11-FHR 复核）确认 R11-FH 的三条修法都到位：底层 `journal.unlock` 拒绝非 owner / 缺原因且日志字节不变；解锁扫描与追加之间注入的新冲突仍然锁住（后续 `applyCalls=0`）；`@binding` 在 `publishOnce` 与 `journal.begin` 两个入口都返回 `RESERVED_KEY`。它留下两条 P1、一条 P2，全部在**「什么算被解掉的锁」和「什么算一个 key」这两件事的判定上**：

- **P1-1 解锁按 `publishId` 放行，而 `publishId` 会撞。** `publishId` 由 `key + 基线树 + 终态树 + op 数量` 算出（`createPublishJournal.begin`）。同一条发布被解锁后走 `markRolledBack`，再用**完全相同的参数**重发并再次冲突，新记录的 `publishId` 与旧记录一模一样；`scanBindingState` 在 `revision` 对不上时退到 `key + publishId` 匹配，于是旧解锁把这条**新冲突**也顺手放行了。复核探针实测：解锁 → rolled_back → 同参数重发冲突 → 换 `other` key 发布，`applyCalls=1`。
- **P1-2 绑定扫描只认字符串 key，数字 key 的冲突被静默跳过。** `scanBindingState` 用 `rec.key` 做 Map 键，判定时又要求 `typeof key === 'string'`；复核用数字 `42` 发布并让 `apply` 返回 `EXTERNAL_EDIT_CONFLICT`，`coordinator.state(42)` 确认记录是 `aborted`，但绑定扫描里它既不算锁定也不算未知，随后普通字符串 key 发布成功，`applyCalls=1`。等于同一个绑定有两套命名空间。
- **P2 导出的 `unlockBinding` 缺省自带一把锁。** R11-FH 让它不传 `lockPath` 时退到 `${journal.path}.unlock.lock`。复核探针在实际发布回调持锁期间追加一条冲突，然后调用**省略 `lockPath`** 的 `unlockBinding`：协调器的 `unlock` 正确返回 `PUBLISH_IN_PROGRESS`，但模块级 `unlockBinding` 另起一把锁把绑定解开了——正是 R11-FG 那条「扫描与追加之间被插队」的老问题换了个入口。

## 改了什么

只动 `project/role-integration.js` 与 `test/r11-role-integration.js`，新建本文。四个旧文件（candidate-gate / test-runner / snapshot / qoder-writer）一行没碰，C1/C2/D 仍然只读。

### 1. 每条锁定记录有自己的 `lockId`，解锁只认它（project/role-integration.js:89 `createLockId`、:1046 `journal.abort`、:1228 `lockIdentity`、:1237 `scanBindingState`）

```js
// journal.abort 落盘时
next.lockId = isLockedRecord(next) ? createLockId(key, previous.revision, next.abortedAt) : null;
```

`createLockId(key, revision, at)` 把 `key#revision#abortedAt` 与 8 字节随机数一起哈希，取 `lock-` 前缀的 24 位十六进制；`revision` 单调递增、随机数兜底，同参数重发也不会重号。

`scanBindingState` 里彻底删掉了 `clearedByRevision` / `clearedByPublish` 两个集合，只剩一个：

```js
const isCleared = (rec) => typeof rec.lockId === 'string' && rec.lockId !== '' && clearedLockIds.has(rec.lockId);
```

没有 `lockId` 的历史锁定放不出去（fail-closed）——这正是要的：宁可让 owner 重新确认一次，也不让旧解锁放过新冲突。`lockIdentity(rec)` 现在把 `lockId` 一并带进 `state.locks`，`journal.unlock` 归一化 `cleared.locks` 时也只保留 `{key, revision, publishId, lockId}`，回执能逐条对上是哪一次锁定被放行。

### 2. key 只认非空字符串，类型闸门放在写日志之前（:51 `validatePublishKey`）

```js
function validatePublishKey(key) {
  if (typeof key !== 'string') return { code: BLOCKER.INVALID_KEY, detail: `key 必须是字符串，收到 ${...}` };
  if (!key.trim()) return { code: BLOCKER.INVALID_KEY, detail: 'key 不能是空串或纯空白' };
  if (key.length > MAX_KEY_LENGTH) return { code: BLOCKER.INVALID_KEY, detail: `key 太长（...）` };
  if (isReservedKey(key)) return { code: BLOCKER.RESERVED_KEY, detail: `@ 前缀是保留命名空间...` };
  return null;
}
```

调用点（全部在 append 之前）：`journal.begin`（:984）、`journal.complete`（:1016）、`journal.markRolledBack`（:1024）、`journal.abort`（:1039）、`resumeInterruptedPublish`（:1125）、协调器 `publishOnce`（:1490）。前五个抛 `codedError`，后两个转成 `{ok:false, code}` 返回——都不调 `apply`、日志一个字节不动。

扫描侧的对应改动在 `scanBindingState`（:1264 起）：

```js
if (typeof rawKey !== 'string' || !rawKey.trim()) {
  unknownKeys.push(label); locked.push(label);
  locks.push({ key: label, lockId: null, revision: ..., publishId: ... });
  continue;
}
```

历史里已经写进去的数字 key（R11-FI 之前产生的日志）不认识也按锁定处理，并进 `unknownKeys` 让回执说得清；这类记录没有 `lockId`，所以只能靠 owner 再确认一次才能继续发——fail-closed，不是跳过。

### 3. `unlockBinding` 必须显式传锁路径（:62 `validateLockPath`、:1352 `unlockBinding`）

```js
function validateLockPath(lockPath) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) {
    return { code: BLOCKER.LOCK_PATH_REQUIRED, detail: 'unlockBinding 必须显式传入与协调器同一把 lockPath；正常路径请直接用 coordinator.unlock。' };
  }
  return null;
}
```

没有默认值了。`unlockBinding` 的顺序是：校验 `journal` → 校验 `actor` / `reason`（快失败，不碰盘）→ 校验 `lockPath` → `claimLock` → `applyUnlock` → `finally releaseLock`。拿不到锁返回 `PUBLISH_IN_PROGRESS` 并带上 `lockPath`。

**G 的接线建议**：一律走 `coordinator.unlock({ actor: 'owner', reason })`（:1565），它和 `publishOnce` 抢的是同一个 `lockPath`，才是真互斥；模块级 `unlockBinding` 只留给「日志在手、协调器不在手」的运维脚本，并且必须显式把协调器的 `lockPath` 一起传进去。

### 4. ⑤ 入口通查清单（所有接受 key / actor / reason / lockPath 的入口）

| 入口 | 位置 | 现在的处理 |
| --- | --- | --- |
| `publishOnce({key})` | :1490 | 非字符串 / 空串 / 纯空白 / 超长 / `@` 前缀 → `INVALID_KEY` / `RESERVED_KEY`，不调 apply |
| `journal.begin({key})` | :984 | 同上，抛 `codedError`；另校验 `baselineTreeHash` / `finalTreeHash` 为 `null` 或 64 位小写 hex，否则 `INVALID_TREE_HASH` |
| `journal.complete({key})` | :1016 | 同上 |
| `journal.markRolledBack({key})` | :1024 | 同上 |
| `journal.abort({key, reason, detail})` | :1039 | key 同上；`reason` / `detail` 经 `clipText` 归一（`null` 保留，其它转字符串并截断到 `MAX_REASON_LENGTH`），避免奇怪类型把整条发布写不进去 |
| `journal.latest(key)` / `coordinator.state(key)` | :933 / :1471 | 只读，非字符串 key 直接查不到（返回 `null`），不抛错 |
| `journal.unlock({actor, reason, cleared})` | :1051 | `actor !== 'owner'` → `UNLOCK_FORBIDDEN`；原因空/纯空白/超长 → `UNLOCK_REASON_REQUIRED`；`cleared.locks` 只保留带合法 `lockId` 的条目 |
| `unlockBinding({journal, actor, reason, lockPath})` | :1352 | journal 类型 → `INVALID_ARGUMENT`；actor / reason / lockPath 顺序校验，`LOCK_PATH_REQUIRED` 不再退默认值 |
| `coordinator.unlock({actor, reason})` | :1565 | 直接复用 `unlockBinding`，锁路径固定为协调器自己的 `lockPath` |
| `createPublishCoordinator({journalPath, lockPath, now, sleep, waitMs, waitIntervalMs})` | :1454 | 路径非空字符串、`now`/`sleep` 是函数、`waitMs`/`waitIntervalMs` 是非负有限数，否则 `TypeError` |
| `createPublishJournal({journalPath, now})` | :926 | `journalPath` 非空字符串；`now` 必须是函数（原先漏了） |
| `scanBindingState` 的 key 读取 | :1237 | 非字符串 / 空白 key 记入 `unknownKeys` 并按锁定处理 |
| `isReservedKey` / `validateReason` | :41 / :72 | 纯函数，`@` 前缀与原因长度的唯一判定点 |

## 回归测试（test/r11-role-integration.js，39 → 49 条）

| 用例 | 行 | 抓的是 |
| --- | --- | --- |
| 同 key 同参数重发的新冲突：旧解锁只放行旧锁定（lockId 精确匹配） | :1284 | P1-1 |
| key 只认非空字符串：数字 / null / 空串 / 纯空白全被拒，日志字节不变 | :1317 | P1-2 写入侧 |
| 历史里的数字 key 记录 fail-closed：不认识也当锁定，后续发布 applyCalls 0 | :1343 | P1-2 扫描侧 |
| unlockBinding 缺 lockPath 直接拒（LOCK_PATH_REQUIRED），日志不动 | :1373 | P2 |
| 入口类型边界：key / lockPath / 协调器参数都在写日志之前挡住 | :1397 | ⑤ 通查 |

前四个都是「先造出复核报告里那条路径，再断言 `applyCalls===0` / 日志字节数组相等 / 错误码精确匹配」。第一个用例的日志字节比对用的是 `readBytes()`（文件不存在时返回 `null`），因为这一轮所有写入都被拒时日志文件根本不会被创建。

## 变异（17 条，全部被抓）

| # | 变异内容 | 篡改点 | 真实判定 | 变异体判定 |
| --- | --- | --- | --- | --- |
| M1 | 忽略旧哈希 | `checkBaselineHashes` 的哈希比对加 `if (false)` | 拦截 | 放过（合成树写坏） |
| M2 | 丢掉拓扑边 | `planMerge` 的 `write-dependency` 判据短路 | 拦截 | 放过（顺序错） |
| M3 | 跨树使用绿灯 | `evaluateReleaseGate` 传 `expectedTreeHash: null` | 拦截 | 放过（旧树绿灯） |
| M4 | 跳过敏感回执 | `if (!hit \|\| !hit.receiptId)` → `if (false)` | 拦截 | 放过 |
| M5 | 恢复时覆盖外部编辑 | `reconcileJournalOps` modify 的 conflict 分支改判 `applied` | 拦截 | 放过（覆盖老板改动） |
| M6 | 去掉 applying 拦截 | `publishOnce` 的 applying 分支短路 | 拦截 | 放过（崩溃遗留照发） |
| M7 | 去掉 locked 拦截 | `isLockedRecord` 恒 `false` | 拦截 | 放过（锁定后重发） |
| M8 | 只查当前 key | `publishStateBlock` 去掉绑定级扫描 | 拦截 | 放过（绑定锁失效） |
| M9 | 允许非 owner 解锁 | `unlockBinding` 去掉 actor 校验 | 拦截 | 放过 |
| M10 | postBlock 改成 `null` | 抢锁后二次检查失效 | 拦截 | 放过（抢锁瞬间插入的冲突漏掉） |
| M11 | journal.unlock 去掉 owner 校验 | 底层接口可绕过 | 拦截 | 放过 |
| M12 | 扫描改回按位置整体放行 | 解锁后新冲突被误清 | 拦截 | 放过 |
| M13 | 去掉保留 key 拦截 | `@binding` 能当发布 key | 拦截 | 放过 |
| M14 | apply 拿回完整 journal | 写能力外泄 | 拦截 | 放过 |
| M15 | **恢复按 publishId 放行** | `lockIdentity` 只留 `key + publishId`，`scanBindingState` 按它匹配 | 拦截 | 放过（同参数重发的新冲突被旧解锁清掉） |
| M16 | **去掉 key 类型校验** | `validatePublishKey` 非字符串一律 `String()` 放行 | 拦截 | 放过（数字 key 照发） |
| M17 | **unlockBinding 恢复默认锁路径** | `validateLockPath` 的拒绝分支短路，退回 `${journal.path}.unlock.lock` | 拦截 | 放过（别人持锁时另起一把锁解开） |

三个新变异（M15–M17）的探针都是「先复现复核报告里的攻击路径，再看违规现象是否出现」：M15 探针在解锁 → rolled_back 后用**完全相同的参数**重发冲突，再发 `other` key；M16 探针直接 `publishOnce({key: 42})`；M17 探针在实际 `apply` 回调里追加冲突并调缺 `lockPath` 的 `unlockBinding`。三者都用 `assert.equal(await probe(integration), false)` 做真实现自检，确保探针本身不会假阳。

## 实跑验证（串行）

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `node test/r11-role-integration.js` | 0 | `49 passed, 0 failed`（含 17 条变异与真实现自检） |
| `npm test` | 0 | `614 passed, 0 failed` |
| `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/integration.js` | 0 | `44 passed, 0 failed, 7 skipped` |

集成第一次跑出现 `43 passed, 1 failed, 7 skipped`，失败点是 R10-G 的 `'auto' !== 'deepseek'`——与本行改动无关的既有偶发（全仓除 `test/r11-role-integration.js` 外没有任何文件 require `project/role-integration.js`），重跑即 `44/0/7`。本机 shell 默认带 `ELECTRON_RUN_AS_NODE=1`，跑集成必须 `env -u ELECTRON_RUN_AS_NODE`，否则 `test/integration.js:14` 的 `app.setPath` 会报 `TypeError: Cannot read properties of undefined (reading 'setPath')`。

## 留给 G 的

- `PUBLISH_LOCKED`（本 key 自己就是锁定记录，带 `record.lockId`）与 `BINDING_LOCKED`（别的 key 弄脏绑定，带 `lockedKeys`）两个码继续并存，G 两个都要处理。
- 解锁统一走 `coordinator.unlock`；日志里 `lockId: null` 的历史锁定（含数字 key 记录）解不掉，需要 owner 走「清锁 + 记审计 + 重新发布」的运维路径，`unknownKeys` 会把这些 key 列出来。
- `journal` 交给 `apply` 的仍然是只读视图（`createReadOnlyJournalView`），写入口只在协调器内部。
