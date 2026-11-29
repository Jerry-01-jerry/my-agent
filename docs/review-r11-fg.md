# R11-FGR · R11-FG 只读复核

常规发布路径通过复测。绑定内换 key 会被拦截，抢锁后二次检查生效，`unlockBinding` 拒绝非 owner，owner 解锁后两个并发请求只执行一次 `apply`。另有两项 P1，涉及底层接口绕过校验和解锁并发时误清新冲突。

## 独立复测

探针为每个场景创建独立临时日志和锁文件。二次检查用例在抢到锁后由自定义 `now` 回调触发另一协调器写入状态，确认注入前锁文件已存在且日志文件尚未创建。

| 场景 | 实测 |
|---|---|
| key A 因外部编辑冲突锁定，再提交 key B | `BINDING_LOCKED`，`lockedKeys` 指向 A，`applyCalls=0` |
| key A 停在 `applying`，再提交 key B | `RESUME_REQUIRED`，`applyingKeys` 指向 A，`applyCalls=0` |
| key B 抢到锁后注入 key A 的冲突锁定 | `BINDING_LOCKED`，`applyCalls=0`，本次锁释放 |
| key B 抢到锁后注入 key A 的 `applying` | `RESUME_REQUIRED`，`applyCalls=0`，本次锁释放 |
| 调 `unlockBinding` 传 `worker`、`OWNER` 或省略 actor，另试 owner 仅传空白原因 | 前三项返回 `UNLOCK_FORBIDDEN`，空白原因返回 `UNLOCK_REASON_REQUIRED`，日志字节保持一致，key B 仍被拦截 |
| owner 提供原因后，两个协调器并发提交 key B，再用新协调器重试 | 日志写入含 actor 和原因的 `unlocked` 记录，旧 key 保留 `aborted`，三个请求共调用一次 `apply`，复用同一张回执 |

## 基线与亲手变异

在原仓和各副本运行 `node -r ./test/_isolate-env.js test/r11-role-integration.js`。三个变异各自使用一份从同一基线复制的 `/tmp` 整仓副本，拷贝排除了 `.git` 和 `.env`，各自只改副本的 `project/role-integration.js`。每次均执行完整集成文件。

| 场景 | 实施方式 | 集成退出码 | 集成 passed / failed | 独立探针退出码 | 探针 passed / failed |
|---|---|---:|---:|---:|---:|
| 原仓及未改副本 | 基线 | 0 | 39 / 0 | 0 | 6 / 0 |
| M1 | 保留对当前 key 的检查，再把传给绑定扫描的记录过滤为当前 key | 1 | 34 / 5 | 1 | 1 / 5 |
| M2 | 在 `unlockBinding` 入口把 actor 统一设为 `owner` | 1 | 37 / 2 | 1 | 5 / 1 |
| M3 | 给返回 `postBlock` 的分支加 `!claim.ok` 条件，令成功取锁后的阻断失效 | 1 | 36 / 3 | 1 | 4 / 2 |

- M1 触发跨 key 锁定、跨 key 未对账、两条抢锁后注入用例及真实实现自检。第一次改动触及了套件内置变异的文本锚点，已从未改副本恢复该文件，换成保留锚点的改动后重跑，表中为重跑计数。
- M2 触发非 owner 解锁用例和真实实现自检。
- M3 触发两条抢锁后注入用例和真实实现自检。独立探针测到注入锁定或 `applying` 后均误调一次 `apply`。

原始日志、基线副本、变异脚本和独立探针保存在本机 [临时复核目录](/tmp/r11-fgr.HZfiaW)。原版另跑下文三条边界诊断，退出码 **1**，**0 passed, 3 failed**。

## P0

无发现。

## P1

- **底层日志接口可绕过 owner 和原因校验。** `createPublishCoordinator` 返回的 `journal` 同样会交给 `apply`。`journal.unlock` 只要求 actor 为真值。探针通过该方法传入 `worker` 且省略原因，实测写入 `actor: "worker"`、`reason: null` 的解锁记录，随后另一个 key 成功发布，`applyCalls=1`。应把 owner 和原因校验落实在写入解锁记录的入口，并限制调用方接触该写入能力。[日志写入](../project/role-integration.js#L979) · [解锁入口](../project/role-integration.js#L1197) · [协调器返回值](../project/role-integration.js#L1390)
- **一次解锁可能误清检查之后新写入的冲突。** Owner 解锁先扫描锁定 key，随后追加解锁记录。绑定扫描以最后一条解锁记录的位置为界，忽略它前面的全部锁定，未核对记录中的 `cleared.lockedKeys`。探针在扫描与追加之间用另一协调器写入新冲突。实测解锁回执只列出旧 key，但随后新请求仍成功发布，`applyCalls=1`。应将解锁与冲突记账串行化，或只清除逐条确认过的冲突记录。[扫描逻辑](../project/role-integration.js#L1136) · [扫描后追加解锁](../project/role-integration.js#L1208)

## P2

- **保留 key `@binding` 可作为普通发布 key。** 入口接受该值，绑定扫描却跳过它。探针以该 key 发布并让 `apply` 返回 `EXTERNAL_EDIT_CONFLICT`，随后普通 key 仍成功调用 `apply`。应在普通发布入口和日志创建发布记录的入口保留这个命名空间。[发布入口](../project/role-integration.js#L1317) · [绑定扫描](../project/role-integration.js#L1149)

## P3

- **同 key 返回码与 R11-FG 的字面契约有出入。** 产生锁定的原 key 仍返回 FFR 约定的 `PUBLISH_LOCKED`，跨 key 返回 `BINDING_LOCKED`。现有测试覆盖了两种诊断，G 接线应按这两个返回码处理。[状态判断顺序](../project/role-integration.js#L1165)

死进程遗留锁沿用 R11-FG 的范围划分，交由 G 接线处理。
