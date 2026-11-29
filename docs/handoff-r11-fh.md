# R11-FH 交接：把解锁的写能力收口到 journal、按身份清除锁定、保留 key 命名空间

## 起因

docs/review-r11-fg.md（R11-FGR 复核）确认 R11-FG 的绑定级锁定有效：key A 锁定后换 key B 返回 `BINDING_LOCKED`、`applyCalls=0`；抢锁后二次检查生效；非 owner 调 `unlockBinding` 被拒；owner 解锁后两个并发请求只真正发一次。但它留下两条 P1 和一条 P2，全部落在**解锁这条边上**：

- **P1-1 底层日志接口可绕过校验。** `createPublishCoordinator` 返回的 `journal` 会原样交给 `apply`，而 `journal.unlock` 只要求 `actor` 为真值。复核探针绕过 `unlockBinding` 直接调 `journal.unlock({actor:'worker'})`，实测写进了 `actor:"worker"`、`reason:null` 的解锁记录，随后另一个 key 成功发布，`applyCalls=1`。根因是校验放在上层（`unlockBinding`）而不是真正写日志的那一层，同时把写能力交给了不该拿到的调用方。
- **P1-2 一次解锁会误清扫描之后新写的冲突。** 解锁是「先扫描锁定 key → 再追加解锁记录」，而 `scanBindingState` 以**最后一条解锁记录的位置**为界，忽略它之前的全部锁定，从不核对自己到底点名清除了哪几条。复核在扫描与追加之间用另一个协调器写入新冲突，解锁回执只列旧 key，新冲突却被整体放行，后续 `applyCalls=1`。
- **P2 保留 key `@binding` 能当普通发布 key。** 发布入口接受该值，而绑定扫描跳过 `@binding`，等于给了一条「写进去也扫不到」的通道。复核用它发布并让 `apply` 返回 `EXTERNAL_EDIT_CONFLICT`，随后普通 key 仍成功发布。

## 改了什么

只动 `project/role-integration.js` 与 `test/r11-role-integration.js`，新建本文。四个旧文件（candidate-gate / test-runner / snapshot / qoder-writer）一行没碰，C1/C2/D 仍然只读。

### 1. 校验下沉到写日志的那一层（project/role-integration.js:988 `journal.unlock`）

`journal.unlock` 自己校验，不再依赖调用方是谁：

- `actor !== 'owner'` → 抛 `codedError(BLOCKER.UNLOCK_FORBIDDEN)`；
- 原因为空或纯空白 → 抛 `codedError(BLOCKER.UNLOCK_REASON_REQUIRED)`；
- 抛错发生在 `append` 之前，日志一个字节都不动。

`codedError(code, message)`（:1128）只是把 `code` 挂到 `Error` 上，让上层能原样转成返回值而不吞掉原因。

### 2. 交给 `apply` 的是只读视图（:1306 `createReadOnlyJournalView`、:1467）

```js
Object.freeze({ path, records: () => journal.records(), latest: (key) => journal.latest(key) })
```

`publishOnce` 里改成 `apply({ key, journal: view, record })`。`apply` 仍然读得到 `latest(key).publishId`（R11-FF 的回执用例靠这个），但 `begin / complete / abort / unlock / markRolledBack / handoff` 全部拿不到。真正的 `journal` 只在协调器内部。

### 3. 解锁按身份清除，且在同一把发布锁内完成（:1166 `scanBindingState`、:1249 `applyUnlock`、:1277 `unlockBinding`、:1491 协调器 `unlock`）

- `scanBindingState` 不再用「最后一条解锁记录的位置」当分界。它收集解锁记录里 `cleared.locks` 逐条列出的身份，维护 `clearedByRevision`（`key#revision`）与 `clearedByPublish`（`key#publishId`）两个集合；锁定判定变成 `aborted && isLockedRecord(rec) && !isCleared(...)`——没被点名的锁定一律仍算锁定，跟记录写在解锁记录之前还是之后无关。
- `journal.unlock` 把 `cleared.locks` 归一化成 `[{key, revision, publishId}]` 再落盘，回执里能逐条对上是哪一次锁定被放行。
- `applyUnlock` 负责「扫描 → 追加」这一段：扫描结果原样进 `cleared.locks`，`journal.unlock` 抛出的带 code 错误转成 `{ok:false, code, detail}`（不吞原因）。
- `unlockBinding` 与协调器新增的 `unlock({actor, reason})` 都会先 `claimLock` 再 `applyUnlock`，`finally` 释放。模块级 `unlockBinding` 不传 `lockPath` 时退到 `${journal.path}.unlock.lock`（独立部署也能串行）；G 接线请用 **`coordinator.unlock`**，它和 `publishOnce` 抢的是同一个 `lockPath`，才是真正的互斥。

### 4. 保留 key 命名空间（:41 `isReservedKey`、:933 `journal.begin`、:1408 `publishOnce`）

`RESERVED_KEY_PATTERN = /^@/`，`isReservedKey` 一个判定点被两处共用：

- `publishOnce` 在参数校验后立刻返回 `{ok:false, code:'RESERVED_KEY'}`，不抢锁、不建记录、不调 `apply`；
- `journal.begin` 抛 `codedError(BLOCKER.RESERVED_KEY)`，绕过协调器直接写日志同样被挡。

### 5. P3：两个码并存，G 都要处理

`PUBLISH_LOCKED` 用于「本 key 自己就是那张锁定记录」，`BINDING_LOCKED` 用于「别的 key 把绑定弄脏了」（带 `lockedKeys`）。两者语义不同、都表示「不许发」，接线时两个码都要走同一套「停下来找 owner」的分支，不要只认其中一个。死进程遗留锁仍按 R11-FG 的划分留给 G：`applying` + 锁文件存在 + 等不到完成 → `RESUME_REQUIRED`，锁文件内容已有 `{pid, at}` 可供探活。

## 回归测试名（test/r11-role-integration.js）

| 用例 | 盯的是什么 |
|---|---|
| `journal 层：经 journal 直接传 worker / 缺原因解锁一律被拒，日志字节不变` | P1-1：绕开 `unlockBinding` 直接调 `journal.unlock` 被拒，且日志字节逐字节不变 |
| `apply 只拿到只读视图：读得到状态，摸不到 begin/complete/abort/unlock` | P1-1：写能力不外泄 |
| `解锁与追加之间插入的新冲突：没被点名的锁定仍锁，后续发布 applyCalls 0` | P1-2：`now` 回调在「扫完、追加前」注入 `late-key` 锁定，解锁回执只点名 `key-a`，`late-key` 仍锁、`BINDING_LOCKED`、`applyCalls=0` |
| `保留 key：@binding 及任何 @ 前缀都不能当发布 key 用` | P2：`publishOnce` 与 `journal.begin` 双入口都返回/抛出 `RESERVED_KEY` |
| `协调器解锁：与发布同一把锁内完成，owner 解锁后 key B 可发一次` | 新增的 `coordinator.unlock` 路径不误伤正常解锁 |

## 变异（10 → 14 条，全部被抓）

| 编号 | 变异内容 | 篡改点 | 真实判定 | 变异体判定 |
|---|---|---|---|---|
| M11 | `journal.unlock` 去掉 owner 校验 | :989 `if (actor !== 'owner')` → `if (false)` | 抛 `UNLOCK_FORBIDDEN`，日志不变 | 写入 `unlocked` 记录 → 探针判违规 |
| M12 | 扫描改回按位置整体放行 | :1204 `!isCleared(key, rec, item.pos)` → `!(item.pos <= unlockPos)` | `late-key` 仍锁、`applyCalls=0` | 被整体放行、`applyCalls=1` |
| M13 | 去掉保留 key 拦截 | :41 `isReservedKey` 恒 `false` | `RESERVED_KEY`、`applyCalls=0` | `applyCalls=1` |
| M14 | `apply` 拿回完整 journal | :1467 `journal: createReadOnlyJournalView(journal)` → `journal` | `typeof journal.begin === 'undefined'` | 拿到写入口 → 探针判违规 |

「真实实现自检：同款探针在未变异源码上全部拦住」对新加的 4 个探针同样跑了一遍（真实实现下全部返回 `false`），防止探针本身写歪。

## 实跑

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node test/r11-role-integration.js` | 0 | 44 passed, 0 failed |
| `npm test` | 0 | 614 passed, 0 failed |
| `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/integration.js` | 0 | 44 passed, 0 failed, 7 skipped |

全程串行执行；未运行任何 git 命令，未加 git 拦截，未屏蔽任何测试，未读 `.env`。
