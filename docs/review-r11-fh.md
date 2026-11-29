# R11-FHR · R11-FH 只读复核

FGR 的三个原始场景均通过独立复测。底层日志拒绝非 owner 或无原因解锁。解锁期间写入另一个 key 的冲突会继续阻断发布。`@binding` 和其他 `@` 前缀字符串均被拒绝。另有两项实测 P1，分别涉及同 key 新冲突复用旧发布 ID，以及数字 key 的冲突被绑定扫描跳过。

## 独立复测

探针逐案创建临时日志和锁文件，调用实际协调器和日志接口，核对返回值、日志字节及 `apply` 调用次数。注入用例通过第二个协调器，在持有发布锁且已完成解锁扫描后、解锁记录追加前写入一条新冲突。

| 场景 | 原版实测 |
|---|---|
| 直接调用底层 `journal.unlock`，传 worker，或由 owner 省略原因、只传空白原因 | 分别返回 `UNLOCK_FORBIDDEN`、`UNLOCK_REASON_REQUIRED`、`UNLOCK_REASON_REQUIRED`，日志字节不变，后续发布返回 `BINDING_LOCKED`，`applyCalls=0` |
| 检查 `apply` 收到的日志视图 | 可读 `latest`、`records`，五个日志写方法均不可用 |
| 解锁扫描与追加间写入另一 key 的新冲突 | 解锁回执仅列出已查看的 key，后续发布返回 `BINDING_LOCKED`、`lockedKeys=["new-conflict"]`、`applyCalls=0` |
| 将 `@binding` 或 `@internal-entry` 当作普通 key | `publishOnce` 与 `journal.begin` 均给出 `RESERVED_KEY`，日志字节不变，`applyCalls=0` |
| 发布持锁期间调用另一协调器的 `unlock` | 返回 `PUBLISH_IN_PROGRESS` |

## 基线与亲手变异

原仓和各副本均执行 `node -r ./test/_isolate-env.js test/r11-role-integration.js`。三个变异各自从同一份整仓副本复制，排除 `.git` 和 `.env`，各自只改副本内的 `project/role-integration.js`。运行全部用例后，再单独运行自写探针。

| 场景 | 实施方式 | 集成退出码 | 集成 passed / failed | 独立探针退出码 | 探针 passed / failed |
|---|---|---:|---:|---:|---:|
| 原仓及未改副本 | 基线 | 0 | 44 / 0 | 0 | 5 / 0 |
| M1 | 底层 `journal.unlock` 将传入 actor 统一改为 `owner` | 1 | 41 / 3 | 1 | 4 / 1 |
| M2 | 在 `isCleared` 中优先按日志位置放行最后一次解锁之前的冲突 | 1 | 42 / 2 | 1 | 4 / 1 |
| M3 | 将保留前缀正则改为永不匹配的 `/^(?!)/`，使两处入口同时失去拦截 | 1 | 42 / 2 | 1 | 4 / 1 |

- M1 触发底层角色校验、协调器解锁及真实实现自检失败。
- M2 触发扫描后插入冲突的用例和真实实现自检失败。自写探针测到后续发布实际调用一次 `apply`。
- M3 触发保留 key 用例和真实实现自检失败。自写探针测到 `@binding` 实际调用一次 `apply`。

下文三条边界诊断在原版另行运行，退出码 **1**，计数 **0 passed, 3 failed**。自写探针、变异脚本和原始日志保存在本机 [临时复核目录](/tmp/r11-fhr.GpwwQm)。

## P0

无发现。

## P1

- **旧解锁会放行同 key、同发布 ID 的新冲突。** 探针先用 `publishOnce` 记录一次冲突，由 owner 解锁，再将原记录标记为 `rolled_back`，用相同发布参数重发并产生第二次冲突。实测旧冲突 revision 为 0，新冲突 revision 为 1，二者的 `publishId` 相同。绑定扫描在 revision 未匹配时仍按 `key + publishId` 放行，新 key 随后发布成功，`applyCalls=1`。有 revision 的解锁记录应精确匹配 revision，或使用每次冲突唯一的标识。[发布 ID 生成](../project/role-integration.js#L947) · [解锁匹配](../project/role-integration.js#L1189)
- **数字 key 的冲突未纳入绑定锁定。** 探针用数字 `42` 调用 `publishOnce`，回调返回 `EXTERNAL_EDIT_CONFLICT`，之后 `state(42)` 确认为 `aborted`。绑定扫描只接受字符串 key，另一个普通字符串 key 随后成功发布，`applyCalls=1`。发布入口和 `journal.begin` 应拒绝非字符串 key，或统一规范化键类型。[日志入口](../project/role-integration.js#L927) · [绑定扫描](../project/role-integration.js#L1174) · [发布入口](../project/role-integration.js#L1406)

## P2

- **导出的 `unlockBinding` 省略 `lockPath` 时使用另一把锁。** 探针在实际发布回调持锁期间追加一条冲突。另一协调器的 `unlock` 返回 `PUBLISH_IN_PROGRESS`，但对同一日志调用省略 `lockPath` 的 `unlockBinding` 成功写入解锁。应统一经绑定的协调器解锁，或要求调用方显式提供同一把锁。[默认锁路径](../project/role-integration.js#L1288) · [协调器解锁](../project/role-integration.js#L1485)

## P3

无新增发现。R11-FH 沿用 `PUBLISH_LOCKED` 和 `BINDING_LOCKED` 两个返回码。
