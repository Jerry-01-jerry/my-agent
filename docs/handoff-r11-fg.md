# R11-FG 交接：把发布锁从「单 key」抬到「整个绑定」

## 起因

docs/review-r11-ff.md（R11-FFR 复核）确认 R11-FF 的同 key 修复有效：崩溃遗留的 `applying` 返回 `RESUME_REQUIRED`、锁定的 `aborted` 返回 `PUBLISH_LOCKED`，两者都不调 `apply`。但它抓到一个 P1：**换 key 就能绕过锁定**。

复核探针在同一个 journal、同一把锁下保留 key A 的 `EXTERNAL_EDIT_CONFLICT` 记录，再用 key B 请求，`publishOnce` 照样执行了一次 `apply` 并写入完成记录。原因是 R11-FF 的 `journalBlock(journal.latest(key))` 只看当前 key —— 而架构第 6 节要求的是「锁定该绑定的后续发布」，绑定不是 key。幂等 key 是调用方自己起的名字，换一个名字就能绕过的锁，等于没有锁。

同一条复核里还有一个 P2-1：现有套件里「已锁定且锁文件存在」的用例在调用前就把记录写好了，命中的是抢锁前检查，抢锁后的二次检查即使失效也没人发现（复核用 `const postBlock = null` 变异复现，集成 31/31 全绿）。

## 改了什么

只动 `project/role-integration.js` 与 `test/r11-role-integration.js`，新建本文。四个旧文件（candidate-gate / test-runner / snapshot / qoder-writer）一行没碰，C1/C2/D 仍然只读。

### 1. 绑定级状态扫描（project/role-integration.js:1136 `scanBindingState`）

按日志文件**出现顺序**遍历所有记录，取每个 key 的最新一条：

- `applying` → 未对账的中途发布（`applying` 列表）
- `aborted` + 锁定（`isLockedRecord`，即 `locked === true` 或 `reason ∈ {EXTERNAL_EDIT_CONFLICT, LOCKED}`）→ 锁定（`locked` 列表），且只统计**最后一次解锁记录之后**写下的锁定
- `completed` → 完成（`completed` 列表，仅用于观测）

解锁记录是 `scope: 'binding'` + `phase: 'unlocked'`，写在保留 key `@binding`（`BINDING_KEY`）下，靠它在日志里的位置（`unlockPos`）判断「哪些锁已经被 owner 放行」。用位置而不是 revision，是因为 `revision` 是按 key 各自递增的，跨 key 不可比。

### 2. 组合判定（:1167 `publishStateBlock`）

一次发布要过两道门，顺序是先精确、后绑定：

1. `journalBlock(journal.latest(key))` —— 本 key 自己的状态（R11-FF 的 `PUBLISH_LOCKED` / `PUBLISH_ABORTED` / `RESUME_REQUIRED` / `UNKNOWN_PUBLISH_STATE`）；
2. 绑定级：**别的 key** 里有锁定的 → `BINDING_LOCKED`（带 `lockedKeys`）；有未对账的 `applying` → `RESUME_REQUIRED`（带 `applyingKeys`）。

绑定级检查刻意把当前 key 排除在外（`state.locked.filter(other => other !== key)`）：本 key 的原因上面已经判得更准，让绑定级结论盖掉它反而丢信息。副作用是每层各管一段，两层都有独立变异盯着（见下表 M8–M10）。

拦截返回统一走 `blockResponse(block, record)`（:1226），`code / detail / phase / publishId / locked / lockedKeys / applyingKeys / record` 一个不漏地带回给调用方——复核 P1 的探针就是靠这些字段判定「有没有真的挡住」。

### 3. `publishOnce` 的接线（:1347 抢锁前、:1362 抢锁后）

- 抢锁前：先处理「本 key `applying` 且锁被占着」（R11-FF 的等待语义不变），再对绑定里**别的** `applying` key 做有界等待（最多 8 个，避免病态日志把这里拖死），然后 `publishStateBlock` 判定。
- 抢到锁后：`journal.latest(key)` 重读 + `publishStateBlock` 再判一次。这一层是 P2-1 指出的缺口，现在由 `now` 回调注入的用例覆盖。
- 拦下时一律走 `finally` 释放锁，不留残锁。

### 4. 显式解锁（:1197 `unlockBinding`）

```js
unlockBinding({ journal, actor, reason })
// → { ok: true, record, clearedKeys, unlockRevision }
// → { ok: false, code: 'UNLOCK_FORBIDDEN' | 'UNLOCK_REASON_REQUIRED' | 'NOTHING_TO_UNLOCK' }
```

- `actor !== 'owner'` 一律 `UNLOCK_FORBIDDEN`，**不写日志**（`worker` / `qoder` / 缺省 / `'OWNER'` 大写都不行，严格全等）。
- `reason` 为空或纯空白 → `UNLOCK_REASON_REQUIRED`。
- 没有锁定记录 → `NOTHING_TO_UNLOCK`（只有 `applying` 不算锁定，必须走 `resumeInterruptedPublish`，两条路不混）。
- 成功时由 `journal.unlock()`（新增方法）append 一条 `{ key: '@binding', scope: 'binding', phase: 'unlocked', actor, reason, cleared: { lockedKeys } }`，可审计、不可否认；绑定级扫描靠它的位置放行。
- 解锁只放行**绑定**，不解锁 key 自己的失败记录：key A 仍是 `aborted + locked`，想重发 A 得换新 key。这条是故意的——解锁是「允许这个绑定继续干活」，不是「把那次失败的发布改写成没发生」。

### 5. 新常量

`PUBLISH_PHASES.UNLOCKED = 'unlocked'`；`BINDING_KEY = '@binding'`；`BLOCKER` 增 `BINDING_LOCKED` / `UNLOCK_FORBIDDEN` / `UNLOCK_REASON_REQUIRED` / `NOTHING_TO_UNLOCK`；导出增 `scanBindingState` / `publishStateBlock` / `unlockBinding` / `BINDING_KEY`。

## 回归测试（test/r11-role-integration.js，31 → 39 条）

| 行号 | 用例名 | 断言要点 |
| --- | --- | --- |
| :970 | `BINDING 级：key A 锁定后换 key B 也不能发（BINDING_LOCKED、applyCalls 0）` | key A `abort(EXTERNAL_EDIT_CONFLICT)`；key B 发布 → `code === 'BINDING_LOCKED'`、`locked === true`、`lockedKeys === ['key-a']`、`applyCalls === 0`、日志里没有 key B 的记录、key A 记录仍是 `aborted` |
| :989 | `BINDING 级：别的 key 停在 applying 时也 RESUME_REQUIRED、applyCalls 0` | `crash-key` 只 `begin`；新 key 发布 → `RESUME_REQUIRED`、`applyingKeys === ['crash-key']`、`applyCalls === 0`、不留新记录 |
| :1007 | `抢锁后二次检查：拿锁瞬间注入 applying → RESUME_REQUIRED、applyCalls 0、锁已释放` | 用协调器的 `now` 回调在 `claimLock` 写锁（抢锁前检查之后、抢锁后重读之前）注入 `begin`；断言 `injected === true`、`RESUME_REQUIRED`、`applyCalls === 0`、`publish.lock` 已删除 |
| :1034 | `抢锁后二次检查：拿锁瞬间注入别的 key 锁定 → BINDING_LOCKED、applyCalls 0、锁已释放` | 同上注入 `begin + abort(EXTERNAL_EDIT_CONFLICT)`；`BINDING_LOCKED`、`lockedKeys === ['ghost']`、锁已释放 |
| :1061 | `unlockBinding：非 owner 一律被拒，日志不新增记录` | `worker` / `qoder` / `assistant` / `undefined` / `null` / `'OWNER'` 六个 actor 全部 `UNLOCK_FORBIDDEN`；`journal.records().length` 不变；`scanBindingState().locked.length === 1` |
| :1075 | `unlockBinding：owner 不写原因也解不开（UNLOCK_REASON_REQUIRED）` | `undefined` / `null` / `''` / `'   '` 四种原因全拒，锁仍在 |
| :1086 | `unlockBinding：owner 解锁后 key B 可发一次，key A 自己仍需新 key` | 解锁记录 `phase === 'unlocked'`、`actor === 'owner'`、原因留存；`locked.length === 0`；key B 首发 `published === true`、`applyCalls === 1`；B 重放 `duplicate === true`、`applyCalls` 仍 1；key A 重发 `PUBLISH_LOCKED`、`applyCalls` 仍 1 |
| :1121 | `unlockBinding：没有锁定时 NOTHING_TO_UNLOCK` | 只有一个 `completed` 记录时 → `NOTHING_TO_UNLOCK` |

原有 31 条（含 R11-FF 的 5 条重发拦截、单飞、续撤、最小回退组、拓扑合并、闸门）一条未删、断言未削弱。

## 变异（共 10 条，均须被抓）

| 编号 | 变异内容 | 篡改点 | 真实实现 | 变异体 |
| --- | --- | --- | --- | --- |
| M1 | 忽略旧哈希 | `if (!isHash(file.baselineHash) \|\| file.baselineHash !== actual) {` → `if (false) {` | 拦住 | 放行 |
| M2 | 丢掉拓扑边 | `if (toUses.has(relPath) && !writes.get(to).has(relPath)) {` → `if (false) {` | 拦住 | 放行 |
| M3 | 跨树使用绿灯 | `expectedTreeHash: isHash(expectedTreeHash) ? expectedTreeHash : null,` → `expectedTreeHash: null,` | 拦住 | 放行 |
| M4 | 跳过敏感回执 | `if (!hit \|\| !hit.receiptId) {` → `if (!hit) {` | 拦住 | 放行 |
| M5 | 恢复时覆盖外部编辑 | `reconcileJournalOps` modify 分支 `state: 'conflict'` → `state: 'applied'` | 拦住 | 放行 |
| M6 | 去掉 applying 拦截 | `journalBlock` 的 `case PUBLISH_PHASES.APPLYING:` 分支 `return null;` | 拦住（applyCalls 0） | 放行（applyCalls 1） |
| M7 | 去掉 locked 拦截 | `journalBlock` 的 `isLockedRecord(record)` 分支 `return null;` | 拦住（applyCalls 0） | 放行（applyCalls 1） |
| **M8** | **只查当前 key（恢复 FF 旧行为）** | `const state = scanBindingState(journal);` → `const state = { locked: [], applying: [] };` | 拦住（key B 发布被挡，applyCalls 0） | 放行（applyCalls 1） |
| **M9** | **允许非 owner 解锁** | `if (actor !== 'owner') {` → `if (false) {` | 拦住（`UNLOCK_FORBIDDEN`） | 放行（`ok: true`） |
| **M10** | **postBlock 改成 null** | `const postBlock = publishStateBlock(journal, key);` → `const postBlock = null;` | 拦住（注入的锁定/中途发布在抢锁后被挡） | 放行（applyCalls 1） |

M8/M9/M10 的探针分别是 `bindingLockProbe` / `nonOwnerUnlockProbe` / `postCheckProbe`，全部压在对外入口（`publishOnce` / `unlockBinding`）上，并同时被「真实实现自检」反向校验（同款探针在未变异源码上必须返回 `false`），防止探针写空。M10 正是复核用来戳穿 P2-1 的那条变异。

## 实跑验证（串行）

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `node test/r11-role-integration.js` | 0 | `39 passed, 0 failed` |
| `npm test` | 0 | `614 passed, 0 failed` |
| `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/integration.js` | 0 | `44 passed, 0 failed, 7 skipped` |

集成跑法：本机 shell 默认 `ELECTRON_RUN_AS_NODE=1`，直接 `npm run test:integration` 会让 Electron 以 Node 模式启动并在 `test/integration.js:14 app.setPath(...)` 处报 `TypeError: Cannot read properties of undefined (reading 'setPath')`，必须 `env -u ELECTRON_RUN_AS_NODE`。

## P2-2（死进程遗留锁）本行不修，G 这样接

复核指出：`resumeInterruptedPublish` 成功后日志是 `rolled_back`，但死进程留下的锁文件还在，`claimLock` 把任何已存在的锁都当「有人占用」，于是同 key 再发会卡在等待/`RESUME_REQUIRED`（R11-FF 版本里表现为 `PUBLISH_IN_PROGRESS`）。清理遗留锁需要「判断进程是否还活着」，那属于宿主接线，不是协调器能单独决定的。

R11-FG 已经把判定做到可以被 G 直接用：

1. `publishOnce` 遇到「`applying` + 锁文件存在 + 等不到完成」时返回 `RESUME_REQUIRED`（不再是 `PUBLISH_IN_PROGRESS`），G 拿到这个码就知道该进入「核对锁所有者 → 决定是否回收」的流程，而不是简单重试。
2. 锁文件里已经写了 `{ pid, at }`（`claimLock`，:1088）。
3. G 的接线建议（全部在宿主项目锁 / C2 绑定锁内执行，避免 TOCTOU）：
   - 读锁文件，`process.kill(pid, 0)` 探活；再用进程启动时间或 boot id 校验 `pid` 没有被复用；
   - 确认进程已退出 → 调用导出的 `releaseLock`（或等价的 `fs.rm`）清理，并在 journal 里 append 一条可审计记录（例如 `phase: 'lock_reclaimed'`）说明是谁、何时、凭据是什么；
   - 清理后**必须**先 `resumeInterruptedPublish` 对账续撤，再允许新发布；不允许「清锁即重发」；
   - 若探活失败（权限不足、pid 复用无法排除），保持 `RESUME_REQUIRED` 不自动清理，交给 owner。
4. 绑定级锁定仍然优先：只要 journal 里有未解锁的锁定记录，G 清理完锁文件后也只会拿到 `BINDING_LOCKED`，必须走 `unlockBinding({ actor: 'owner', reason })`。

## 边界与取舍

- 绑定粒度 = 一个 journal（一个 `journalPath`）。G 接线时必须保证「一个绑定一份 journal、一把锁」；如果同一个 journal 被两个绑定共用，锁定会互相影响——这是接线契约，不是本模块能替调用方保证的。
- 解锁只解「绑定」，不解「key 自己的失败记录」：key A 解锁后仍要换新 key 才能重发 A。宁可让调用方显式换名，也不让一次冲突失败被悄悄抹平。
- 绑定里别的 key `applying` 时的等待是有界的（最多 8 个 key、沿用 `waitMs`），超时后返回 `RESUME_REQUIRED`，不会无限等。
- `unlockBinding` 不做「解锁后自动清理 `applying`」：中途发布必须对账，两条处理路径刻意分开，避免解锁变成万能后门。
- 本行未执行任何 git 命令，未加任何拦截 git 的预加载/钩子，未屏蔽、未跳过任何测试；变异全部在 `/tmp` 临时副本上做，不触碰真实仓库，未读取 `.env`。
