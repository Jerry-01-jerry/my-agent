# R11-GF4R 只读复核

## 起因

GF3R 发现合并回放未重验敏感项和绑定代次，在途发布结束可能清掉新待批卡或恢复失效缓存，Electron 回退点击也可能把事件派发给实际遮住目标的元素。本次复用 GF3R 的受控探针，并用当前双窗 IPC 复测发布与回放。

## 改了什么

- `docs/review-r11-gf4.md` 记录本次复测、发现和独立变异结果。
- `tasks/BOARD.md` 将 R11-GF4R 改为 `待验收`。

## 原样串行套件

在 `/tmp/r11-gf4r.6JUM11/base` 串行执行。Electron 使用带 `Desktop` 目录的临时 `HOME`。副本保留测试依赖的 `.env.example` 样例，排除真实 `.env` 和 `.git`。全套测试保留默认运行条件，Electron 的 7 条 skip 来自现有条件。测试在临时夹具内调用 Git 的行为保持原样，本次复核没有直接运行 Git 命令。

| 命令 | 退出码 | Passed / failed / skipped |
| --- | ---: | ---: |
| `env -u ELECTRON_RUN_AS_NODE npm test` | 0 | 785 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | 46 / 0 / 7 |
| `node test/r11-role-integration.js` | 0 | 55 / 0 |
| `node test/r11-role-run.js` | 0 | 31 / 0 |

[单测日志](/tmp/r11-gf4r.6JUM11/npm-test.log) · [Electron 日志](/tmp/r11-gf4r.6JUM11/electron.log) · [发布集成日志](/tmp/r11-gf4r.6JUM11/role-integration.log) · [宿主单跑日志](/tmp/r11-gf4r.6JUM11/role-run.log) · [退出码](/tmp/r11-gf4r.6JUM11/exits-final)

初次运行受沙箱的本地监听和 Electron 启动限制。获准在沙箱外跑后，首次复制遗漏 `.env.example`，临时 `HOME` 也缺 `Desktop`，分别导致单测 3 条夹具读取失败和 Electron 加载中止。补齐样例和目录后从头串行执行了上表的完整套件。[夹具缺失时的单测日志](/tmp/r11-gf4r.6JUM11/preliminary-npm-test.log) · [Electron 加载日志](/tmp/r11-gf4r.6JUM11/preliminary-electron.log)

## GF3R findings 复测

| 场景 | 观察结果 |
| --- | --- |
| 删除批准敏感项后迟到回放 | 宿主和成员窗 IPC 均拒绝 `SENSITIVE_OP_UNAPPROVED`，无回执。`applyCalls=1`。 |
| 绑定代次加 1 | 宿主拒绝 `STALE_CONTEXT`，无回执。`applyCalls=1`。 |
| A 进入 `apply` 后暂存 B | A 成功返回后 B 仍在待批位，审计保留 A，原因 `PENDING_CARD_REPLACED`。`applyCalls=1`。 |
| A 进入 `apply` 后从 auto 改 group | 真实失效函数清空待批位。A 成功回执保留在审计，原因 `BINDING_OR_MODE_CHANGED`。A 的迟到请求进入无待批卡分支，返回 `STALE_REVISION`。`applyCalls=1`。 |
| 目标在初次命中后隐藏 | 强制回退重新命中 `plan-content`，目标尺寸 0×0，回退终止。派发事件 0，原待批计划保留。 |
| 目标在初次命中后被遮挡 | 强制回退重新命中 `gf4r-cover`，目标尺寸 108×30，回退终止。派发事件 0，原待批计划保留。 |
| 两窗并发及合法迟到回放 | 两窗各收到成功响应，共用同一回执，一次 `published:true`、一次 `duplicate:true`。负责人窗合法迟到取得同一回执并返回 `duplicate:true, replay:true`。`applyCalls=1`。 |

GF3R 宿主探针中的五条复测通过，附加审计断言失败，合计退出码 `1`，**5 / 1**。附加 Electron 探针保留完整集成用例，在临时副本中增加断言与记录，退出码 `0`，**46 / 0 / 7**。[宿主探针](/tmp/r11-gf4r.6JUM11/core.cjs) · [宿主探针日志](/tmp/r11-gf4r.6JUM11/core.log) · [双窗及回退日志](/tmp/r11-gf4r.6JUM11/electron-probe.log)

## 发现

**P0、P1 无发现。** 当前主进程仅在测试模式下注入合并执行器。双窗和宿主探针中，原确认通过后才进入一次 `apply`。[合并 IPC 接线](../main.js#L1520)

**P2 · 首次审批与迟到回放对批准项的类型判定不一致。** 成员窗通过同一 IPC 提交对象形态的批准项时，首次审批返回 `SENSITIVE_OP_UNAPPROVED`，`applyCalls=0`。按界面正常的字符串形态批准后，同样的对象形态请求取得 `duplicate:true` 和已有回执。首次校验按字符串键匹配，回放先将请求中的对象转成字符串键，因此两条路径接受的输入不同。该探针全过程只调用一次 `apply`。建议首次与回放统一批准项的类型校验。[首次回执组装](../project/role-run.js#L1950) · [回放归一化](../project/role-run.js#L1861) · [形态对照日志](/tmp/r11-gf4r.6JUM11/electron-probe.log)

**P3 · 两窗并发的重复响应覆盖真正结案的审计。** 首个响应清掉 A 并建立回放缓存。第二个响应发现待批位已经为空，仍把 `lastPublishState` 写为 `settled:false`、`settlementSkippedReason:'PENDING_CARD_REPLACED'`。当时没有 B，A 的合法回放仍成功。建议同一发布的并发重复响应保留已完成的结案审计，并对双窗完成后的快照加断言。[结案审计写入](../project/role-run.js#L1975) · [受控并发记录](/tmp/r11-gf4r.6JUM11/core.log) · [双窗记录](/tmp/r11-gf4r.6JUM11/electron-probe.log)

## 亲手变异

从同一整仓基线复制三份，每份只手改一处生产判断，保留 `test/r11-role-run.js` 原样并串行实跑。原样宿主套件为 **31 / 0**。

| 独立变异 | 退出码 | Passed / failed | 对应回归 |
| --- | ---: | ---: | --- |
| 回放使用缓存中的批准集合，忽略迟到请求带来的集合 | 1 | 29 / 2 | 敏感项全量重验 |
| 回放保留群 ID 比较，移除绑定代次比较 | 1 | 29 / 2 | 绑定代次重验 |
| 同作用域内即清待批位，回放缓存仍受原结案条件约束 | 1 | 29 / 2 | 在途 A 保留新卡 B |

[批准集合差异](/tmp/r11-gf4r.6JUM11/request-uses-cached-ops.diff) · [运行日志](/tmp/r11-gf4r.6JUM11/mutation-request-uses-cached-ops.log)

[绑定代次差异](/tmp/r11-gf4r.6JUM11/binding-check-space-only.diff) · [运行日志](/tmp/r11-gf4r.6JUM11/mutation-binding-check-space-only.log)

[待批位差异](/tmp/r11-gf4r.6JUM11/clear-replaced-card.diff) · [运行日志](/tmp/r11-gf4r.6JUM11/mutation-clear-replaced-card.log)
