# R11-GF3R 只读复核

原样串行复跑通过。完整单测 **782 / 0**，Electron **46 / 0**，发布集成单文件 **55 / 0**。GF2R 的旧差额和无效日期反例已被阻断。合并回放仍有校验和并发边界，见 P2。

## 原样套件

| 命令 | 退出码 | Passed / failed |
| --- | ---: | ---: |
| `env -u ELECTRON_RUN_AS_NODE npm test` | 0 | 782 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | 46 / 0，另有 7 条既有默认 skip |
| `node test/r11-role-integration.js` | 0 | 55 / 0 |
| `node test/r11-role-run.js` | 0 | 28 / 0 |

R11-G2 双窗用例与 R10-G 用例均通过。Electron 使用临时 `HOME`，保留全套原有用例与默认运行条件。[单测](/tmp/r11-gf3r.LR8HZE/npm-test.log) · [Electron](/tmp/r11-gf3r.LR8HZE/electron.log) · [发布集成单跑](/tmp/r11-gf3r.LR8HZE/role-integration.log) · [各命令退出码](/tmp/r11-gf3r.LR8HZE/exits)

## GF2R 反例复跑

- **差额与当前计划绑定。** 用真实 C1 图得到扩权差额，计划 A 批准后暂存差额，再替换为 B。在 B 待批和已批两个时点，旧差额都返回 `STALE_DELTA`。B 已批修订仍为 1，未写入 `approvedDelta`。[宿主守卫](../project/role-run.js#L1713) · [独立探针](/tmp/r11-gf3r.LR8HZE/core.log)
- **无效日期保留活锁。** 让真实协调器持锁并停在 `applying`，替身 `ps` 分别输出 2 月 31 日、4 月 31 日、平年 2 月 29 日。全部解析为 `null`，恢复返回 `RESUME_REQUIRED / uncertain`，锁字节不变，journal 仍只有 `applying`。2028 年闰日能正常解析。[日期回验](../project/role-proc-time.js#L57) · [独立探针](/tmp/r11-gf3r.LR8HZE/core.log)

- **仅分工卡也能在负责人窗实际点击。** 真实 Electron 中，负责人窗 `#plan-content` 为 `flex`，高度 308.5，批准按钮 108×30，中心命中审批按钮；成员窗按钮 86×24，中心同样命中。两窗此次都由 Electron `sendInputEvent` 完成审批，没有走回退。发布后后续卡的两窗标题均为「R11 按项目分工确认卡」，已完成合并以「上次合并发布」单独展示。[显示条件](../leader.html#L1313) · [坐标、布局和标题实录](/tmp/r11-gf3r.LR8HZE/electron-probe.log)
- **失效差额与 `tasks:null`。** 实际双窗差额批准按钮的 `display` 均为 `none`，meta 均出现「已失效」，宿主回 `STALE_DELTA`。两窗各自通过 IPC 传 `tasks:null`，都回 `INVALID_TASKS`，原待批卡保留。[成员窗失效提示](../index.html#L3424) · [负责人窗失效提示](../leader.html#L2989) · [实际 IPC 与 DOM](/tmp/r11-gf3r.LR8HZE/electron-probe.log)

## Muse · 合并回放

初次批准缺少敏感项时，宿主拒绝 `SENSITIVE_OP_UNAPPROVED`，未进入 `apply`。有效回执发起发布之后，两个并发批准只执行一次 `apply`，迟到的同卡同版本返回原回执、`duplicate:true`。普通串行时，换 ID、换版本、暂存另一张待批合并卡，或正常结案后再改模式，旧请求均被 `STALE_REVISION` 拒绝。实际双窗 IPC 亦得到 `published:[true,false]`、`duplicate:[false,true]`，共用同一个成功回执，`applyCalls=1`。下列额外反例发生在回放捷径和在途结案。[回执门禁](../project/role-run.js#L1049) · [实际双窗发布和回放](/tmp/r11-gf3r.LR8HZE/electron-probe.log) · [独立探针](/tmp/r11-gf3r.LR8HZE/core.log)

## P0

无发现。

## P1

当前接线未复现未经原始审批的新发布。下列回放反例只返回已有回执，各夹具的 `applyCalls` 仍为 1。生产 `main.js` 的执行器接线目前仍为测试注入，宿主新发布路径依然先验敏感项。[执行器接线](../main.js#L1523)

## P2

- **迟到回放跳过当前请求的敏感项及绑定检查。** 同卡同版本、但删掉必须批准的敏感项，仍可收到 `ok:true, duplicate:true` 和原成功回执。直接让绑定代次加 1 再请求，宿主控制器也回放，缓存只记卡 ID、版本、回执及 publishId。未观察到重复写入。首次的发布回执检查有效。应把回放匹配绑到原确认内容及绑定、模式版本，再决定是否返回回执。绑定代次反例在宿主控制器探针中复现，窗口旧 scope 自身另受主进程校验。[回放捷径](../project/role-run.js#L1797) · [缓存字段](../project/role-run.js#L1867) · [独立反例](/tmp/r11-gf3r.LR8HZE/findings.log)
- **旧请求完成后可清掉新待批合并卡，或重新建立已失效的回放缓存。** 暂停 A 的 `apply`，同一绑定先暂存 B。A 完成后 `pendingMergeCard` 变为 `null`，B 消失。另一例在 A 持锁时从 auto 改到 group，先走真实失效函数，再让 A 完成，旧卡随后又可取到 `duplicate:true`。完成处持有原卡引用，却仍无条件写缓存、清当前待批卡。结案应核对当前待批卡及进入时的绑定、模式版本，已经发出的成功回执可继续留审计。[模式失效](../project/role-run.js#L1459) · [无条件结案](../project/role-run.js#L1852) · [受控并发反例](/tmp/r11-gf3r.LR8HZE/findings.log)

## P3

**集成回退点击未重新核对目标身份。** 正常点击前的布局与命中断言挡住初始隐藏或遮挡。为了独立核对回退，在临时 Electron 探针中，仅让输入接口不产生效果，并在初次测量之后分别隐藏目标按钮、在目标上方放置测试元素。原回退函数两次都进入 `hit-test-dispatch`，向该测试元素派发了 click，原审批没有发生。回退分支仅要求坐标下有命中元素，未确认其为指定审批按钮。这是测试辅助函数的缺口。应在回退当下再次核对命中按钮身份和几何尺寸，变化时终止点击。[回退实现](../test/integration.js#L4700) · [正常和强制回退实测](/tmp/r11-gf3r.LR8HZE/electron-probe.log)

## 亲手变异

从排除 `.git` 和 `.env` 的同一整仓基线复制四份，只在临时副本改动相应生产判断，按原样串行运行各完整套件。Electron 行另有 7 条既有默认 skip。

| 变异 | 套件 | 退出码 | Passed / failed |
| --- | --- | ---: | ---: |
| 移除负责人窗两处仅分工卡时打开父容器的路径 | Electron 集成 | 1 | 45 / 1 |
| 审批差额时忽略失效及计划 ID、修订号 | `test/r11-role-run.js` | 1 | 26 / 2 |
| 去掉启动时刻的日历回验 | `test/r11-role-run.js` | 1 | 26 / 2 |
| 将显式 `tasks:null` 恢复为默认空清单 | `test/r11-role-run.js` | 1 | 26 / 2 |

卡面变异触发 R11-G2 父容器断言。后三条均命中对应 GF3 用例和变异自检。附加 Electron 探针退出码 0，为 46 / 0，7 条既有默认 skip。独立核心探针退出码 0，为 3 / 0；额外反例探针退出码 1，为 3 / 4，对应敏感项、绑定代次、在途替换和在途改模式四个回放/结案边界。[卡面变异](/tmp/r11-gf3r.LR8HZE/mutation-hide-pane.log) · [差额变异](/tmp/r11-gf3r.LR8HZE/mutation-stale-delta.log) · [日期变异](/tmp/r11-gf3r.LR8HZE/mutation-invalid-date.log) · [null 变异](/tmp/r11-gf3r.LR8HZE/mutation-allow-null.log)

未直接调用 Git，测试原有的临时夹具 Git 子进程照常运行。真实 `.env` 未读取。仓内只写本报告和 R11-GF3R 状态。
