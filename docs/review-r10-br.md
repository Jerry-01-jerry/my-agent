# R10-BR：R10-B + R9-L9RH 合并异厂复核报告（只读）

**所用模型：WorkBuddy · GLM-5.4（智谱）。代码核对、测试实跑与成文全部由 GLM-5.4 完成，未调用其他模型。**

- 日期：2026-11-28
- 范围：R10-B 对照 `docs/round10-leader-autonomy-arch.md` ⑤⑦ 与 `docs/handoff-r10-b.md`；R9-L9RH 对照 `docs/review-r9-l9rgr.md` 与 `docs/handoff-r9-l9rh.md`。只查行内列出的点。
- 边界：未改任何代码或测试，未运行 git，未读 `.env` 与任何凭证文件，真实模型调用 0 次。未跑 `npm test` 全量与集成（行内未列）。
- **总结论：行内各点均成立，未发现 P0 / P1。有 3 条 P2 需 Muse 裁定：一条是 v2 契约的格式隔离只守了单向（接线前必须补），一条是 `test/r10-contract.js` 直跑不打印计数（按行内标准本次不算数），一条是 `node test/r9-l9rf.js` 按字面直跑会读 `.env`。**

## 起因

R10-B 冻结了 v2 事件契约并加了双版本读取，R9-L9RH 修了「两处删除标记都写失败后重启仍放行」（原 P2-R1）并给 13 个测试文件补了直跑入口。两行都是 GPT 写的，按规矩要异厂只读复核：确认交付文字与代码、测试证据对得上，没有引入新问题。

## 改了什么

- 新建 `docs/review-r10-br.md`（本文件）。
- 把 `tasks/BOARD.md` 中 R10-BR 行的状态格从「可做」改为「待验收」。
- 未修改任何生产代码、测试、其他文档。

## 一、离线测试

三条都按行内命令直跑。执行时用了一个仓库外的预加载脚本（`/tmp/r10-br-preload.js`），做法与 `test/unit.js:12-59` 相同：把密钥兜底读取指到空夹具，并从进程环境清掉密钥变量。原因见 P2-3：不加这层，`r9-l9rf.js` 会回退读项目 `.env`。仓库内没有任何文件被改动。

| 命令 | 实跑结果 | 判定 |
|---|---|---|
| `node test/r10-contract.js` | **8 行 `ok`，退出码 0，没有 passed/failed 汇总行** | 用例确实执行并通过，但按行内「必须输出 passed/failed 计数才算数」的标准，**本次不算数**，见 P2-2 |
| `node test/r9-l9rf.js` | **8 passed / 0 failed，退出码 0** | 通过 |
| `node test/r9-session.js` | **24 passed / 0 failed，退出码 0** | 通过 |

本轮没有遇到 EPERM / exit 71 类沙盒环境限制。预加载脚本在每条结束时报告它拦下的 `.env` 回退读取次数：`r10-contract.js` 0 次，`r9-session.js` 0 次，`r9-l9rf.js` **9 次**。

`r9-l9rf.js` 的 8 条里包含本次要核对的三条：P2-R1「双标记写失败，重启按撤销事实阻断并自动重试」、P3-1「解绑后绑定自动重试一次，锁冲突时保持阻断」、L9RG「撤销主标记写失败后重启，列表、提案及旧卡确认均阻断」。

### 追加的一次性探针（请 Muse 自行决定是否采纳）

R10-B 的「一个运行只写一种格式」从代码看只有 v2 一侧在守。为了把推断变成事实，我用仓库外的脚本 `/tmp/r10-br-probe.js` 在临时目录里做了 7 个动作，不涉及仓库文件。前两次运行是探针自己写错（少传 `authorize`、作用域用错），修正后的结果如下：

| 动作 | 结果 |
|---|---|
| A. v1 存储对已在 v2 日志里的运行写一条 v1 事实 | **被受理** |
| B. v1 存储写入 v2 动作名 `plan.amendmentProposed` | 拒，`UPGRADE_REQUIRED` |
| C. v1 存储写入 `schemaVersion: 2` | 拒，`UPGRADE_REQUIRED` |
| D. v2 存储对已在 v1 日志里的运行写入 | 拒，`RUN_FORMAT_CONFLICT` |
| E. 混写后 v1 读取器的 `issue` | `null`，察觉不到 |
| F. 混写后 `readMemberViews` | 拒，`RUN_FORMAT_CONFLICT` |
| G. 混写后 `selectRunEventVersion` | 拒，`RUN_FORMAT_CONFLICT` |

## 二、R10-B 核对

| 行内的点 | 判定 | 依据 |
|---|---|---|
| **动作表是否封闭** | **成立** | `project/autonomy-events.js:156-199` 是一张字面量表。`:218-219` 先要求动作名是字符串，再查 `Object.hasOwn(ACTIONS, …)`，不认识的一律 `UPGRADE_REQUIRED`（含 `constructor` 这类原型属性名，专项用例 `test/r10-contract.js:135` 覆盖）。⑤ 表的 10 个新增动作及其角色、作用域与文档逐行对得上。 |
| **角色 / 作用域 / 字段是否逐层拒** | **成立** | 角色：`:221` 要求身份恰好是 `id` 与 `role` 两键且等于该动作的固定角色。作用域：`:203-215` 要求键集合精确、定位字段非空集合恰好等于允许的某一种。字段：`fields()`（`:47-50`）要求键数与键名都完全相等，`record()` 全部基于它，所以 `result`、`host`、卡里的嵌套对象逐层都是精确匹配。落盘前 `validateRequest`、回放时 `validatePersisted`（`:402-416`）各校验一次。专项 `:134-150` 覆盖 12 种错法。 |
| **同 requestId 异文是否拒** | **成立** | `:608-612`：键为作用域 + 身份 + requestId，内容摘要不同返回 `REQUEST_CONFLICT`，相同返回原回执。专项 `:289-291` 覆盖。 |
| **一个运行是否只写一种格式** | **部分成立，见 P2-1** | v2 一侧成立：`authorizeRequest`（`:565-576`）每次写入前比对两份日志，已在 v1 的运行报 `RUN_FORMAT_CONFLICT`（探针 D）。读取侧能识别混写（探针 F、G）。**v1 一侧没有守卫**：v1 写入口不认识 v2 日志，照写不误（探针 A、E）。 |
| **v2 是否绝不进 v1 的 result / host / limits** | **成立** | v1 存储对 v2 动作名与 `schemaVersion: 2` 都返回 `UPGRADE_REQUIRED`（探针 B、C；专项 `:97`）。v2 写在独立目录 `spaces/<spaceId>/autonomy-events/`，对 `events.jsonl` 只有读取（`readLegacyEvents`，`:500-521`）。 |
| **开关默认关时行为不变** | **成立** | `supportedVersions` 默认 `[1]`、`groupSettings` 缺省，`selectRunEventVersion`（`:251-262`）返回 1，写入在 `:573` 以 `AUTONOMY_DISABLED` 拒绝，早于任何建目录动作（专项 `:113-115`）。全仓检索 `autonomy-events`、`readMemberViews`、`selectRunEventVersion`、`openAutonomyEventStore`，生产代码零引用，只有 `member-views.js` 的定义与测试在用。产品行为与现在完全一致。 |
| **`readMemberViews` 对纯 v1 历史返回原结构** | **成立** | `project/member-views.js:419-420`：没有 v2 记录时直接返回 `buildViews(events, options)`，不附加任何键。专项 `:102` 用 `deepEqual` 对比。 |

## 三、R9-L9RH 核对

| 行内的点 | 判定 | 依据 |
|---|---|---|
| **两处标记都写失败后，重启是否真的仍阻断** | **成立，原 P2-R1 关闭** | `project/run.js:1876-1900`：绑定时（`:3152-3158` 重置检查标志）从事件日志收集 `undo.finished` 且 `outcome === 'ok'` 的运行（`:1889`），再问存储要待清理清单（`:1893-1896`），按索引的 `lastAttempt.runId` 判断该运行是否已撤销。命中就补做一次清理；标记仍写不进去时进 `failedWriterSessionCleanup`，门禁 `:1907` 以 `SESSION_DELETE_PENDING` 阻断。实跑用例 `test/r9-l9rf.js:266-300`：重启后列表为空、提案 `DISPATCH_BLOCKED` 且 detail 为 `SESSION_DELETE_PENDING`；标记恢复可写后清理成功，后续新会话保留。 |
| **自动重试会不会误删别的成员会话** | **不会** | `listPendingDeletions`（`session-store.js:399-418`）只取与当前写手同 `spaceId`、`memberId`、`role` 的记录与标记，且必须是已撤销运行、`invalidated-pending` 或已有删除标记三种之一。同一个成员换运行后，索引的 `lastAttempt` 变成新运行，不在已撤销集合里，不会被删（用例 `:298-299`）。 |
| **自动重试会不会绕过副本锁** | **不会** | 重试走的是同一个 `deleteSessionData`，`session-store.js:831-843` 照常取副本锁，锁冲突返回阻断。用例 `:234-264` 覆盖锁被占用时保持阻断、解锁后需重新绑定才恢复。 |
| **撤销是否仍先恢复快照** | **成立** | `undoRound` 先 `snapshotUndoRound`（`run.js:5954`），后清理会话（`:5962`）。清理意图保存失败时返回带 `snapshotRestored: true`（用例 `:273-276`）。 |
| **派工门禁是否透传具体原因** | **成立** | `run.js:1906` 取 `gate.detail || gate.reason`。用例 `:229`、`:252`、`:289` 均断言 detail 为 `SESSION_DELETE_PENDING`。 |
| **`failPendingWrite` 是否断言备用标记被尝试** | **成立，原 P3-2 关闭** | `test/r9-l9rf.js:36` 断言实际尝试写入的文件列表与传入列表完全相等。 |
| **13 个文件新增的直跑入口是否只加入口** | **静态核对通过，但无法逐行比对** | 规矩不许运行 git，没有基线可比对。做了三件事：① `test/leader.js`、`round7a`–`round7e`、`round7g`、`round7i`、`round8a`、`round8a4`、`round8e2`、`round9k` 这 12 个文件各只有 1 处 `require.main === module`，都在文件末尾，结构相同（`node:test` 的 `test` 传入导出的 suite）。② `test/project.js` 有 2 处：开头 `:10-14` 的配置隔离与末尾入口。③ `test/project.js` 的用例注册数为 23，与交付写的「23 条」一致。12 个文件的修改时间都是 11-27 23:55:04，与一次批量写入相符，但修改时间证明不了内容没变。 |

## 四、P0–P3 分级

### P0

无。未发现绕过确认写入、凭证明文外发或旧 native 会话被重新加载的路径。

### P1

无。

### P2-1（R10-B 契约）：格式隔离只守了 v2 一侧，v1 写入口不查 v2 日志

- **事实**：探针 A 显示，v1 存储可以对已在 v2 日志里的运行写入 v1 事实并被受理；探针 E 显示 v1 读取器对混写状态毫无察觉。
- **影响**：一旦混写，`readMemberViews` 对整个群抛 `RUN_FORMAT_CONFLICT`（探针 F），任务视图与聊天视图一起不可用。方向是失败关闭，没有数据风险，但这是用户可见的整群停摆。
- **为什么现在不是 P1**：R10-B 明确只做契约与读取，`openAutonomyEventStore` 与 `readMemberViews` 目前没有任何生产调用方，今天不可能出现混写。
- **根因**：`project/member-events.js` 被 Muse 冻结，v1 写入口不可能加检查；而架构 ⑤ 只写了「每个运行只选一种日志格式」，没写由谁在 v1 一侧执行。
- **建议**：并入接线行（C–G）的验收，不另开修复行。接线时宿主在每次 v1 写入前也要调用 `assertSeparateRunFormats` 或等价检查，并加一条用例：「v1 写入口对已在 v2 日志的运行写入被拒，返回 `RUN_FORMAT_CONFLICT`」。在这条落地之前，不建议给任何群打开 v2 开关。

### P2-2（R10-B，验收证据类）：`node test/r10-contract.js` 直跑不打印计数

- `test/r10-contract.js:339-352` 的直跑入口逐条打印 `ok` 或 `FAIL`，失败时退出码为 1，但没有汇总行。这与 R9-L9RGR 报的 P2-N2 是同一类问题的轻症：用例确实执行了，只是不满足行内「必须输出 passed/failed 计数才算数」的字面标准。
- 本报告第一节的 8 行 `ok` 是我数出来的，不是程序输出的。Muse 验收时若要严格按标准，可采信 R10-B 交付的全量 `npm test` 528/0/0（`test/unit.js:1054` 已挂入本专项），或补一行汇总后再采信直跑结果。
- 建议：照 `test/r9-l9rf.js:389` 补一行 `${passed} passed, ${failed} failed`。以后行内指定测试命令时，写命令的人先确认该文件会打印计数。

### P2-3（R9-L9RH，合规类）：`node test/r9-l9rf.js` 按字面直跑会读项目 `.env`

- `test/r9-l9rf.js` 加载 `project/run.js`，其依赖链会调用 `providers/env.get()`；环境变量里没有对应键时，`providers/env.js:45-51` 会回退读取项目根目录的 `.env`。预加载脚本的计数显示一条这样的直跑会触发 9 次回退读取。
- 这意味着按任务板 R10-BR 行内写的命令原样执行，就违反规则 6「不读 `.env`」。我用预加载脚本避开了，所以本次没有读。R9-L9RGR 的复核者当时用合成夹具调用导出入口，也是同一个原因。
- 另 12 个补了直跑入口的文件是否有同样暴露，我没有测（行内只允许跑三条）。`test/project.js:10-14` 已自带隔离，其余文件开头没有。
- 建议：给 `test/r9-l9rf.js` 开头补上与 `test/project.js` 相同的隔离，并抽查另外 11 个文件。在此之前，行内写这些直跑命令时注明「需隔离配置运行」。

### P3-1（R10-B）：`readMemberViews` 把 v1 的 `issue` 改成了抛错

原 v1 读取器返回 `{ events, issue }`，由调用方决定怎么处理；`member-views.js:412-413` 遇到 `issue` 直接抛错码。这本身没错，但接线行（G）做界面时要在 IPC 边界把抛错转成错误码返回，否则渲染进程拿不到 `UPGRADE_REQUIRED` / `LOG_CORRUPT`。建议写进 G 行的注意事项。

### P3-2（R10-B）：v2 的用量、效果、测试、发布类事实目前只有结构校验

`autonomy-events.js:382-390`：`usage.reserved` / `usage.settled`、`effect.*`、`test.*`、`publish.*`、`round.started` 这些动作只校验字段形状，不核对状态关联（例如结算是否对应一笔预留）。这与 R10-B「只做契约」的定位一致，不是缺陷。记在这里是提醒 R10-C：预算行不能默认这些关联已经有人守，需要自己补「无预留不得结算」一类的校验与用例。

### P3-3（R9-L9RH）：旧索引的归属推断依赖「该绑定代次最后一次 `session.opened`」

`run.js:1894`：索引没有 `lastAttempt` 时退到 `activeAttempt`，再退到同一绑定代次里该成员最后一次 `session.opened` 的 `runId`。如果同一成员在同一代次下存在两个会话键，归属可能判到另一个键上。实际上绑定代次由项目路径身份算出（`run.js:1617-1618`），Qoder 写手的 `verifiedFamily` 固定，现实中只有一个键。只影响升级前留下的旧索引，新开的会话都带 `lastAttempt`。不建议动，留档。

### P3-4（R9-L9RH）：自动重试每个绑定周期只做一次

锁冲突或标记仍写不进去时，本次进程内不会再次重试（`run.js:1877`），要重新绑定或重启才恢复。这是「自动重试一次」的原设计，比 R9-L9RGR 的 P3-1（没有任何重试入口）已经改善。用户此时看到的是 `SESSION_DELETE_PENDING`，原因清楚。是否要在门禁里做带间隔的重试，留给 Muse 定。

### P3-5（R9-L9RH）：`test/project.js` 直跑隔离弱于全量入口

`test/project.js:12-13` 只把 `get` / `hasKey` 改成读进程环境变量，没有像 `test/unit.js:51-59` 那样先清掉密钥变量。如果执行者的 shell 里导出了真实密钥，依赖「无密钥」的断言可能翻转。用例都用注入的假 provider，不会产生真实调用。建议对齐 `unit.js` 的做法。

## 五、最终判定

- **R9-L9RH**：行内四点成立，原 P2-R1、P2-N2、P3-1、P3-2 均已关闭或有对应处置。代码侧建议通过。
- **R10-B**：行内六点里五点成立，「一个运行只写一种格式」是单向成立。代码侧建议通过，前提是 P2-1 并入接线行验收，并在那条落地前不开任何群的 v2 开关。
- **需要 Muse 裁定**：P2-2（直跑无计数是否采信）、P2-3（`.env` 读取的处置与另 11 个文件的抽查）。两者都可以并进下一行，不必单独开修复行。
- **证据口径**：R10-B 的 8 条专项本次实跑通过但按行内标准不算数；R9-L9RH 的 16 条（8 + 24）实跑通过且计数有效。全量 528/0/0 与集成 43+7 我没有复跑，以两行交付记录为准。
- 本行状态按要求改为「待验收」。
