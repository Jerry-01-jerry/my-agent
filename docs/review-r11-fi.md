# R11-FIR · R11-FI 只读复核

三个原始问题通过独立复测。同参数重发的新冲突使用不同 `lockId`，仍会阻断其他发布。数字等非法 key 在新写入入口被拒。省略 `lockPath` 的模块级解锁被拒。另有一项实测 P1，旧版数字 key 的冲突可以被同名字符串 key 绕过，即使 G 全程使用推荐的协调器接口。

## 独立复测

探针逐案创建临时目录和日志。带冲突的用例通过实际 `publishOnce` 写入记录。历史记录用例分别使用临时日志夹具和前一轮留下的未改源码副本生成数据。

| 场景 | 原版实测 |
|---|---|
| 冲突 → owner 经协调器解锁 → 回滚 → 同 key 同参数重发再冲突 | 两次 `publishId` 相同、`lockId` 不同。其他 key 返回 `BINDING_LOCKED`，`applyCalls=0` |
| 数字 42、null、空串、纯空白、超长和 `@binding` | 发布、四个日志写入口及续撤入口均拒绝。保留 key 返回 `RESERVED_KEY`，其余返回 `INVALID_KEY`。日志字节不变，`applyCalls=0` |
| 旧日志有数字 42 的冲突，提交普通 key | `BINDING_LOCKED`，诊断列出 `"42"`，`applyCalls=0` |
| 发布持锁时省略 `lockPath` 调用模块级解锁 | `LOCK_PATH_REQUIRED`。同一绑定的协调器解锁返回 `PUBLISH_IN_PROGRESS`，两个调用均未改日志 |
| 非 owner、对象原因或超长原因 | 日志层、模块级和协调器解锁均返回相应拒绝码，日志字节不变 |

## 交付入口清单核对

- **写入和续撤。** `publishOnce`、`journal.begin/complete/markRolledBack/abort` 共用 key 校验，清单漏列同样校验 key 的 `resumeInterruptedPublish`。读日志的 `latest`、协调器的 `state` 及 `waitForCompletion` 直接按 key 做精确比较，可读取已有的数字 key 记录。交付所述「非字符串直接查不到」与实测不符。[写入入口](../project/role-integration.js#L979) · [续撤入口](../project/role-integration.js#L1124) · [协调器只读入口](../project/role-integration.js#L1471)
- **解锁。** 日志层确实校验 actor 和原因，锁匹配仅使用 `lockId`。解锁明细还保留 key 和 revision 供审计。协调器直接取自己的发布锁后调用 `applyUnlock`，清单写成复用 `unlockBinding`。探针实测锁被占用时，协调器对 worker 返回 `PUBLISH_IN_PROGRESS`，模块级接口返回 `UNLOCK_FORBIDDEN`。显式锁路径必须与协调器一致，由模块级调用方保证。[日志解锁](../project/role-integration.js#L1051) · [模块级解锁](../project/role-integration.js#L1352) · [协调器解锁](../project/role-integration.js#L1565)
- **构造和文本边界。** 探针确认非法时钟、休眠参数、负超时及非法树哈希会在写日志前拒绝。纯空白的协调器 `lockPath` 可以通过构造。无原型对象作为 `abort` 的 reason 时，文本转换抛出 `TypeError`。Symbol actor 在底层拒绝消息的插值处抛出 `TypeError`。这些探针均未改动已有日志。[路径与文本校验](../project/role-integration.js#L62) · [日志参数](../project/role-integration.js#L926) · [协调器参数](../project/role-integration.js#L1454)

## 基线与亲手变异

原仓和各副本均执行完整的 `node -r ./test/_isolate-env.js test/r11-role-integration.js`。三个变异各自从一份排除 `.git`、`.env` 的整仓基线复制，各自只修改副本里的 `project/role-integration.js`。

| 场景 | 实施方式 | 集成退出码 | 集成 passed / failed | 探针退出码 | 探针 passed / failed |
|---|---|---:|---:|---:|---:|
| 原仓及未改副本 | 基线 | 0 | 49 / 0 | 0 | 5 / 0 |
| M1 | 从已经解锁的日志记录恢复 `key + publishId` 匹配分支 | 1 | 47 / 2 | 1 | 4 / 1 |
| M2 | 在共享 key 校验的入口放行 number | 1 | 46 / 3 | 1 | 4 / 1 |
| M3 | 缺 `lockPath` 时为模块级解锁补上一条独立锁路径 | 1 | 47 / 2 | 1 | 4 / 1 |

M1 被同参数重发用例抓到，M2 被非法 key 和入口类型用例抓到，M3 被缺锁路径用例抓到。三条变异均触发了真实实现自检失败。另跑四组边界诊断，退出码 1，计数 0 passed、4 failed。探针、变异脚本、跨版本复测和原始日志见本机 [临时复核目录](/tmp/r11-fir.IlSD9S)。

## P0

无发现。

## P1

**旧版数字 key 冲突可被同名字符串 key 绕过。** 用 R11-FH 未改副本的协调器，以数字 `42` 实际发布并返回 `EXTERNAL_EDIT_CONFLICT`。R11-FI 协调器读取同一日志，普通 key 返回 `BINDING_LOCKED`，改用合法字符串 `"42"` 后发布成功，`applyCalls=1`。绑定扫描将历史数字转换为展示标签，发布门禁再按当前字符串 key 排除同名标签。该复现只使用协调器的发布接口，无需调用任何模块级解锁入口，G 按交付推荐接线仍会发生。应对未知类型记录单独阻断，展示标签只用于诊断。[未知 key 扫描](../project/role-integration.js#L1267) · [同名过滤](../project/role-integration.js#L1301)

## P2

- **并入 G：历史日志迁移应识别读入即丢弃的 key。** 在临时日志注入 key 为 `0`、`false`、`null` 和空串的冲突行，日志读取按真值过滤，绑定扫描没有收到这些行，后续普通 key 实测调用一次 `apply`。这是异常历史数据夹具。迁移时应计入这些记录并按未知状态阻断。[日志读取](../project/role-integration.js#L939)
- **并入 G：历史锁需要明确的运维状态。** 对缺失 `lockId` 的旧冲突，推荐的 `coordinator.unlock` 返回 `ok: true`，回执把旧 key 列为已清除，实际解锁记录的 `cleared.locks` 为空，后续发布仍返回 `BINDING_LOCKED`。交付已将此类记录留给 G 的运维路径。G 应提示需要迁移或人工处置，并验证发布闸门确实解开后再确认成功。[解锁返回值](../project/role-integration.js#L1324)
- **并入 G：入口参数和诊断差异。** 上面的清单核对复现了只读方法返回数字历史记录、协调器先取锁、纯空白路径通过构造，以及异常 actor/reason 触发原生异常。G 按推荐路径传固定角色、有效路径和字符串原因即可避开这些类型异常。

## P3

无新增发现。
