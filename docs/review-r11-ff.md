# R11-FFR · R11-FF 只读复核

R11-FF 的同 key 修复通过复核。崩溃遗留的 `applying` 返回 `RESUME_REQUIRED`，锁定的 `aborted` 返回 `PUBLISH_LOCKED`，两种情况均未调用 `apply`。锁文件已释放时，`rolled_back` 允许同 key 发布一次，后续请求复用回执。架构第 6 节要求的绑定级锁定仍有缺口，见 P1。

## 独立探针

探针直接在临时目录写入 JSONL，再调用真实的 `publishOnce`。对阻断场景同时断言返回码、`applyCalls` 和日志字节。抢锁后二次检查用协调器的 `now` 回调注入日志，此时锁文件已创建，随后协调器才重读日志。

| 场景 | 实测结果 | applyCalls |
|---|---|---:|
| 崩溃遗留 `applying` | `RESUME_REQUIRED` | 0 |
| `aborted` + `EXTERNAL_EDIT_CONFLICT` | `PUBLISH_LOCKED`、`locked: true` | 0 |
| `aborted` + 显式 `locked: true` | `PUBLISH_LOCKED`、`locked: true` | 0 |
| 已回滚、无锁文件 | 首次发布成功，再次请求返回相同回执，日志新增 `applying → completed` | 共 1 |
| 未知状态 | `UNKNOWN_PUBLISH_STATE` | 0 |
| 抢到锁后首次读到 `applying` | `RESUME_REQUIRED`，本次锁被释放 | 0 |
| 抢到锁后首次读到锁定记录 | `PUBLISH_LOCKED`，本次锁被释放 | 0 |
| 同一日志和锁路径，冲突记录存在时换 key | 新 key 发布成功，旧冲突记录仍在 | 1 |

最后一行用于记录当前行为，按实测结果断言。另用一个临时目录模拟 `rolled_back` 与死进程留下的锁文件并存，实测返回 `PUBLISH_IN_PROGRESS`、`applyCalls=0`，锁文件仍在。

## 基线与亲手变异

在原仓和各副本根目录分别运行 `node -r ./test/_isolate-env.js test/r11-role-integration.js`。三个变异分别从同一份整仓副本复制，拷贝时排除 `.git` 和 `.env`，各自只改副本里的 `project/role-integration.js`。每次运行完整集成文件。变异运行设置 `R11F_DEBUG=1` 输出断言栈。

| 版本 | 独立改动 | 集成退出码 | 集成 passed / failed | 探针退出码 | 探针 passed / failed |
|---|---|---:|---:|---:|---:|
| 原仓及未改副本 | 基线 | 0 | 31 / 0 | 0 | 8 / 0 |
| M1 | 在 `journalBlock` 的 switch 前对 `APPLYING` 直接返回 `null` | 1 | 29 / 2 | 1 | 6 / 2 |
| M2 | 在同一位置对 `ABORTED && isLockedRecord(record)` 直接返回 `null` | 1 | 28 / 3 | 1 | 5 / 3 |
| M3 | 将 `const postBlock = journalBlock(again)` 改为 `const postBlock = null` | 0 | 31 / 0 | 1 | 6 / 2 |

- M1 的集成失败来自崩溃遗留用例和真实实现自检。独立探针在抢锁前、抢锁后两种场景均测到 `applyCalls=1`。
- M2 的集成失败来自已锁定用例、已锁定且锁文件存在用例和真实实现自检。独立探针在冲突原因锁定、显式锁定、抢锁后发现冲突三种场景均测到 `applyCalls=1`。
- M3 使抢锁后发现 `applying` 或锁定记录的两个独立场景均误调一次 `apply`。

探针、变异脚本及原始日志位于本机 [临时复核目录](/tmp/r11-ffr.yI9Ipm)。本次执行了任务行指定的集成文件及上述探针。

## P0

无发现。

## P1

**换 key 可绕过绑定级锁定。** 架构要求外部编辑冲突后锁定该绑定的后续发布。协调器抢锁前后都只查 `journal.latest(key)`。独立探针在相同的日志和锁路径下保留 key A 的 `EXTERNAL_EDIT_CONFLICT`，用 key B 请求后仍执行一次 `apply` 并写入完成记录。宿主接线需要在同一项目锁内检查并执行绑定级锁定，覆盖新旧 key。[架构第 6 节](round11-role-split-arch.md#L97)，[协调器二次检查](../project/role-integration.js#L1236)

## P2

- **现有套件漏掉抢锁后二次检查失效。** 已锁定且锁文件存在的用例在调用前就写好了记录，因此命中抢锁前检查。M3 复现了覆盖缺口，可补一个在两次读取之间写入日志的用例。[现有用例](../test/r11-role-integration.js#L946)
- **回滚后的重发依赖旧锁已清理。** `resumeInterruptedPublish` 记录 `rolled_back`，而 `claimLock` 将现有锁文件视为占用。死进程的遗留锁仍在时，回滚成功后同 key 仍返回 `PUBLISH_IN_PROGRESS`。重启接线需要验证锁所有者已退出并清理遗留锁。[回滚落日志](../project/role-integration.js#L1063)，[抢锁逻辑](../project/role-integration.js#L1088)

## P3

无发现。
