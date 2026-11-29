# R11-G1R 只读复核

六个 R11 runner 均已注册。完整 `npm test` 退出码 0，**752 passed，0 failed**。旧版直跑的 **31 / 39 / 44 / 49** 都是完整计数。发现一项 P1，FG 写入的 `@binding` 历史冲突仍可绕过 G1 的绑定发布锁。

## 注册与隔离

| 套件 | 单跑退出码 | Passed / failed | 完整单测中的位置 |
| --- | ---: | ---: | ---: |
| `r11-role-dependencies` | 0 | 15 / 0 | 615–629 |
| `r11-role-plan` | 0 | 12 / 0 | 630–641 |
| `r11-role-scope` | 0 | 18 / 0 | 642–659 |
| `r11-role-tests` | 0 | 26 / 0 | 660–685 |
| `r11-role-recovery` | 0 | 14 / 0 | 686–699 |
| `r11-role-integration` | 0 | 53 / 0 | 700–752 |

完整单测日志中的 138 条 R11 用例与六份单跑日志逐条同名、同序，614 + 138 = 752。与 FIR 留存源码逐行对比，`test/unit.js` 只增加六个带 `await` 的注册，`test/r9-isolation.js` 只增加六个精确入口名称。隔离仍逐入口启动子进程，验证真实回退读取次数为 0、合成夹具不可见、继承环境变量不可见。[单测注册](../test/unit.js#L1062) · [隔离入口与断言](../test/r9-isolation.js#L9)

## F 链各轮的直跑计数

| 轮次 | 留存源码登记数 | 直跑退出码 | Passed / failed |
| --- | ---: | ---: | ---: |
| FF | 31 | 0 | 31 / 0 |
| FG | 39 | 0 | 39 / 0 |
| FH | 44 | 0 | 44 / 0 |
| FI | 49 | 0 | 49 / 0 |

四个留存版本中的导出 runner 都是同步的。各版 `require.main` 入口用同步的 `test` 回调把用例存进数组，再在异步循环逐项 `await item.fn()`，最后打印计数并设置 `process.exitCode`。G1 交付所述 24 条未完成发生在把同步 runner 接入 `unit.js` 的异步计数回调时。旧 runner 返回时，回调启动的 Promise 可能仍在运行，外层的 `await` 随即结束，`unit.js` 的显式 `process.exit()` 会截断余下用例。在临时探针中以内存源码还原同步调用方式，外层 `await` 返回时实测登记 53、完成 29、待完成 24。继续等待所有回调后为 53 / 0，退出码 0。当前 runner 逐项等待回调，完整单测已收到全部 53 条完成结果。[完成时点探针](/tmp/r11-g1r.8R4pBP/runner-completion.log) ·[当前 runner](../test/r11-role-integration.js) · [单测回调](../test/unit.js#L63) · [完整单测退出点](../test/unit.js#L1074)

## ER 三项

- **ER P2-1 已补覆盖。** 当 D 载荷为 `known:false` 或 `status:'unknown'` 时，断言结果为 `pending_verification`、`verified:false`、归属条目为空，且恢复决策停在 `HOLD_PENDING_TEST_EVIDENCE`。已知归属对照可以通过。关闭降级分支后的独立变异结果见下表。[降级校验](../test/r11-role-recovery.js#L788)
- **ER P3-2 已接线。** `decide()` 在持久化的 `planRevisions` 达到常量上限时返回 `STOP_STUCK`，测试清掉 `revisedIssues` 再重开，仍能拒绝继续自动恢复。[额度判定](../project/role-recovery.js#L1539) · [重开测试](../test/r11-role-recovery.js#L909)
- **ER P3-5 已处理。** 未知选项返回 `RECOVERY_STORE_INVALID_OPTIONS` 和 `unknownOptions`，错误对象没有 `.decide`。合法的 `storePath` 与 `now` 仍可创建 store。[选项白名单](../project/role-recovery.js#L1331) · [选项测试](../test/r11-role-recovery.js#L884)

## R10-G 偶发

与 FIR 副本逐行对比，`test/integration.js` 的改动只在 R10-G 用例。仍检查 A/B 群的不同 ID、A 为 `deepseek`、B 为 `auto` 以及两窗下拉和布局。写入动作只调用一次，两窗各显式刷新一次。`waitUntil` 只按既有间隔轮询读值，返回的是满足条件的那一对 DOM 读值，超时继续抛错。差异中没有用例重跑或新增跳过条件。两次 `executeJavaScript` 是独立异步读，同轮采样不能保证两个窗口在同一时刻处于该状态。[R10-G 用例](../test/integration.js#L4106) · [既有等待函数](../test/integration.js#L483)

旧测等待的 `currentSpaceId` 在成员窗切群处理开头就会同步更新，而负责人 DOM 要等快照读取和应用。宿主先同步写入负责人配置，再广播同一个选择版本，写后立即读 DOM 可以读到旧值。留存失败日志给出了 `'auto' !== 'deepseek'`，没有断言行号。测试等待不足与产品迟到快照覆盖是两个可独立出现的时序问题，历史日志无法定位是哪扇窗，也无法确认当时已经发生覆盖。[宿主写入与广播](../main.js#L1943) · [成员窗切群](../index.html#L2901) · [负责人窗快照](../leader.html#L2043)

## 跨版本复测及亲手变异

复跑 FIR 原探针，退出码 0，5 passed / 0 failed。沿用 FIR 的跨版本夹具方法，仍用现存的旧版协调器创建实日志。FH 写入数字 `42` 的冲突后，G1 用字符串 `"42"` 和普通 key 发布都返回 `BINDING_LOCKED`，`applyCalls=0`。`0`、`false`、`null`、空串用四份隔离日志各测一次，结果相同。FG 实际生成的缺 `lockId` 旧锁，经协调器和模块级解锁均返回 `LEGACY_LOCK_NEEDS_MIGRATION`、`lockedKeys=["old"]`，日志字节不变，随后仍无法发布。必测跨版本探针退出码 0，6 passed / 0 failed。[原探针日志](/tmp/r11-g1r.8R4pBP/fir-original.log) · [跨版本日志](/tmp/r11-g1r.8R4pBP/cross-version.log)

在 `/tmp` 创建三份独立整仓副本，均排除 `.git`、`.env`，每份只手改一个生产代码判断。原样单跑相应的完整测试文件。另外在前两份副本上复跑同一套跨版本探针。

| 变异 | 完整单文件退出码 | Passed / failed | 独立跨版本探针 |
| --- | ---: | ---: | --- |
| M1 恢复按标签同名排除历史锁，仅用 `state.locked.filter(other => other !== key)` | 1 | 51 / 2 | 退出码 1，5 / 1。字符串 `"42"` 实际发布一次 |
| M2 恢复按 `rec.key` 的真值读取历史行 | 1 | 51 / 2 | 退出码 1，2 / 4。四种假值记录后的普通 key 各发布一次 |
| M3 关闭 D 的 `known:false \|\| status:'unknown'` 降级判断 | 1 | 12 / 2 | 对应的恢复套件证实未知载荷被当成已核对 |

M1 被数字同名和假值标签用例抓到。M2 被假值用例和套件的变异校验抓到。M3 被 D 降级用例和套件的变异校验抓到。[M1 日志](/tmp/r11-g1r.8R4pBP/mutated-same-label.log) · [M2 日志](/tmp/r11-g1r.8R4pBP/mutated-falsy-read.log) · [M3 日志](/tmp/r11-g1r.8R4pBP/mutated-recovery-unknown.log)

## P0

无发现。

## P1

**FG 写入的 `@binding` 历史冲突仍能绕过 G1 的绑定发布锁。** 用 FG 原版协调器的 `publishOnce` 写入 `key="@binding"`、`phase="aborted"`、`reason="EXTERNAL_EDIT_CONFLICT"`。产生日志后实体锁文件已释放。交给 G1 的同一绑定协调器，扫描结果为空，owner 调用 `unlock` 收到 `NOTHING_TO_UNLOCK`，随后普通 key 的 `publishOnce` 返回 `published:true`，`applyCalls=1`。加入这个场景的探针退出码 1，6 passed / 1 failed。

FH 起拒绝新写入保留 key。G1 仍无条件跳过日志中的 `@binding`，因此历史普通发布与真正的绑定解锁记录混进同一个 key。G 按推荐做法使用同一份 journal、同一把锁以及协调器的发布/解锁入口，仍会发生。修复时应匹配 `scope:"binding"` 与 `phase:"unlocked"` 识别真正的解锁元数据，在逐 key 归并前分开处理元数据和历史发布记录。保留历史冲突的阻断并返回迁移码，补上 FG → 当前的实日志回归。[FG 原始复核](review-r11-fg.md) · [当前扫描](../project/role-integration.js#L1290) · [FG 跨版本复现日志](/tmp/r11-g1r.8R4pBP/legacy-reserved-fg.log)

## P2

**同群、同选择版本的迟到快照仍会覆盖负责人显示。** 用当前成员窗的 `loadMemberCollabView` 和 `applyMemberViewState`，在探针里控制两个 IPC 响应的顺序。选择版本均为 7，先应用设置版本 1 的 `deepseek`，再应用迟到的设置版本 0，界面刷新读到的负责人顺序为 `deepseek → auto`。探针退出码 0，1 passed / 0 failed，证实覆盖路径存在。G2 丢弃过期快照时，也需要覆盖同一个 `selectionRevision` 的两次读取，例如比较负责人设置版本或同一视图的请求序号。当前 R10-G 测试的显式刷新与等值采样可以验证最终画面，不能覆盖该广播路径的响应顺序。[成员窗应用与渲染](../index.html#L3101) · [成员视图读取](../index.html#L3399) · [受控顺序探针](/tmp/r11-g1r.8R4pBP/member-view-order.log)

## P3

`MAX_PLAN_REVISIONS_PER_ISSUE` 的注释称调大调小都会改变行为。正常路径在首次改计划后仍写入 `revisedIssues`，下一轮既受该标记限制，也受总轮数限制，因此提高常量不会提高正常流程的改计划次数。当前上限 1 与设计一致。注释宜写清常量用于核对持久化计数，正常流程仍受其余上限约束。[恢复判定](../project/role-recovery.js#L1527) · [规划判定](../project/member-dispatch.js#L41)

## 执行环境

默认沙箱首次跑 `npm test` 在监听 `127.0.0.1` 时返回 `EPERM`，退出码 1。随后获准使用同一份临时整仓副本原样串行重跑，`npm test` 退出码 0，`node test/r9-isolation.js` 退出码 0，1 passed / 0 failed。全程未直接调用 Git，原有测试对临时夹具的 Git 子进程照常运行。真实 `.env` 未进入副本。Electron 集成改动用历史差异和受控顺序探针核对，本次复核未另跑 Electron 全套。[实跑目录](/tmp/r11-g1r.8R4pBP) · [完整单测日志](/tmp/r11-g1r.8R4pBP/npm-test-unrestricted.log) · [隔离日志](/tmp/r11-g1r.8R4pBP/isolation.log)
