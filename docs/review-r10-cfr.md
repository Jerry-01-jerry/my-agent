# R10-CFR · R10-CF 只读复核

**① SHA-256**　[R10-CF 交付记录列出的 8 个哈希](handoff-r10-cf.md#L81)全部匹配，逐项结果见下表。交付清单里的 `test/r10-budget.js` 和 `docs/handoff-r10-cf.md` 本身没有交付基准，本次实测值也列在下表。

## 起因

R10-CR 发现付费起草授权、账本并发恢复、金额约束、身份绑定和余额解析五项问题。按 R10-CFR 看板要求，复核 R10-CF 的生产路径和离线证据。[前次复核](review-r10-cr.md) · [本次交付依据](handoff-r10-cf.md)

## 改了什么

- `docs/review-r10-cfr.md` 记录五项核对、问题等级、文件哈希和离线测试结果。
- `tasks/BOARD.md` 仅更新 R10-CFR 状态格为「待验收」。

## ② 逐项结论

**分级**　P0 无。P1 仍有起草路径绕过预算门禁。P2 涉及锁与恢复、结算上界和失效目录绑定。P3 为交付证据的可追溯性缺口。P2-1 按看板留归接线行。本轮检查的是开启 v2 后的代码路径，当前产品工厂仍未注入开启参数。[main.js:1248](../main.js#L1248) · [spaces.js:816](../project/spaces.js#L816) · [leader.js:1018](../leader.js#L1018)

### P1-1　不成立

- **成立的修复。** `leader:propose` 会剥离调用者传入的授权、卡和账本对象。普通和项目起草只用 `draftingApprovalRef` / `draftingCardId` 查宿主已批准的快照。项目路径复核群、绑定代次、期限、卡散列和 v2 批准事实，并由该卡的持久账本消耗授权。沿主进程 IPC 注册和预加载桥接核查，`approveDraftingCard` 只在宿主接口上可见。项目 Codex 优先分支、项目 DeepSeek 主调用、普通起草主调用及其自动回退，在各自预算路径上先预留再记发出意图，并在 `finally` 结算。DeepSeek 以拼好的 `messages` 估价，并将 `maxTokens` 映射为请求的 `max_tokens`。[main.js:1921](../main.js#L1921) · [leader.js:1652](../leader.js#L1652) · [leader.js:1952](../leader.js#L1952) · [run.js:3689](../project/run.js#L3689) · [leader-budget.js:747](../project/leader-budget.js#L747) · [leader-budget.js:779](../project/leader-budget.js#L779) · [leader.js:1053](../leader.js#L1053) · [run.js:1707](../project/run.js#L1707) · [run.js:3387](../project/run.js#L3387) · [run.js:3473](../project/run.js#L3473) · [leader.js:1554](../leader.js#L1554) · [leader.js:1637](../leader.js#L1637) · [deepseek.js:73](../providers/deepseek.js#L73)
- **P1 · 普通起草修订的历史摘要可先产生费用。** 主进程给负责人注入了 `contextManager`。修订时 `prepareContext` 先于批准查询和预留；群策略允许摘要且历史超阈值时，它直接调用按量计费的 DeepSeek Flash。该摘要分支只检查群策略、服务可用性等条件，缺少本次起草批准与预算预留。后续主起草即使拒绝，摘要请求也已发出。专项覆盖普通起草与回退的主请求，证据不足以覆盖这条摘要路径。[main.js:461](../main.js#L461) · [main.js:1268](../main.js#L1268) · [spaces.js:650](../project/spaces.js#L650) · [leader.js:1904](../leader.js#L1904) · [leader.js:1952](../leader.js#L1952) · [context.js:457](../context.js#L457) · [context.js:238](../context.js#L238) · [leader-budget.js:24](../project/leader-budget.js#L24)
- **P2 · 下一轮接上了拒绝门禁，缺少正常获准的运行路径。** `planNextRound` 会传入 `run.autonomyBudgetLedger`，但生产派发构造 `run` 时没有设置该字段，仓库内也没有赋值处。开关开启时，后续轮规划因此以 `RUN_BUDGET_REQUIRED` 失败。测试明确断言第二轮零调用并失败。[run.js:4334](../project/run.js#L4334) · [run.js:4557](../project/run.js#L4557) · [run.js:3349](../project/run.js#L3349) · [r10-budget.js:1125](../test/r10-budget.js#L1125)

### P2-2　不成立

- **成立的修复。** 锁会记录 PID、时间和令牌。`reserve`、`recordLocalTest` 和 `reconcileOnRestart` 使用同一账本路径的锁。回放按群、代次和运行筛选已提交事实，并按预留、效果标识和因果关系关联记录。专项从 `usage.reserved` 和 `effect.intended` 补回一笔，并断言重试后事件数不增。结算追加前也会查已有事实。[leader-budget.js:280](../project/leader-budget.js#L280) · [leader-budget.js:943](../project/leader-budget.js#L943) · [leader-budget.js:973](../project/leader-budget.js#L973) · [leader-budget.js:1143](../project/leader-budget.js#L1143) · [leader-budget.js:1448](../project/leader-budget.js#L1448) · [leader-budget.js:1537](../project/leader-budget.js#L1537) · [r10-budget.js:1198](../test/r10-budget.js#L1198)
- **P2 · 回收不能保证只移走已退出持有者的锁。** 空白及半写锁仅按 `mtime` 到期回收，无法确认 PID 已退出。对完整锁，检查旧锁与按原路径重命名之间没有重新确认锁身份，并发回收时可能移走已替换的新锁。专项覆盖带有效 PID 的静态死锁和活锁，以及单进程队列。[leader-budget.js:221](../project/leader-budget.js#L221) · [leader-budget.js:250](../project/leader-budget.js#L250) · [leader-budget.js:280](../project/leader-budget.js#L280) · [r10-budget.js:1157](../test/r10-budget.js#L1157)
- **P2 · 从 v2 补回调用记录时可能漏计金额和授权用量。** `usage.reserved` 只含引用散列，没有可重建的金额字段。账本缺记录时补为 `upperBoundAmount: 0`、`grantIndex: -1`，并猜计费单位。汇总时在途或未知结算按这个零值计，授权用量也漏记。同键 `reserve` 重试虽可补上金额与单位，仍未补回 `grantIndex`。在重试前处理另一笔调用时，预算可能低估已占金额。专项核对了恢复条数及幂等，没有断言恢复后的金额和授权用量。[autonomy-events.js:183](../project/autonomy-events.js#L183) · [leader-budget.js:1006](../project/leader-budget.js#L1006) · [leader-budget.js:848](../project/leader-budget.js#L848) · [leader-budget.js:1145](../project/leader-budget.js#L1145) · [r10-budget.js:1224](../test/r10-budget.js#L1224)

### P2-3　不成立

- **成立的修复。** `settle` 根据预留 ID 查找记录，拒绝显式异单位、未记发出意图和新记录的异文重结，合法实报全额入账。`reserve` 忽略请求里的 `paid`、`unit` 和 `upperBoundAmount` 原值。专项覆盖实报 85 分、预算 100 分、下一笔估价超过剩余额度而拒绝。[leader-budget.js:1095](../project/leader-budget.js#L1095) · [leader-budget.js:1386](../project/leader-budget.js#L1386) · [leader-budget.js:1494](../project/leader-budget.js#L1494) · [r10-budget.js:1263](../test/r10-budget.js#L1263) · [r10-budget.js:1289](../test/r10-budget.js#L1289)
- **P2 · 超出单笔预留后的阻断和渠道上界仍有缺口。** 结算记录 `overageAmount`，后续预留只检查卡的总额、次数和授权余额。因此实报超单笔上界后，只要下一笔仍放得进余额，就可预留。另有 `channelHardLimit` 直接取自预留请求，估价函数可用该值压低计算上界，缺少宿主对渠道是否真有此硬限额的校验。当前复核未见项目起草调用传这个参数。[leader-budget.js:348](../project/leader-budget.js#L348) · [leader-budget.js:365](../project/leader-budget.js#L365) · [leader-budget.js:401](../project/leader-budget.js#L401) · [leader-budget.js:1105](../project/leader-budget.js#L1105) · [leader-budget.js:1185](../project/leader-budget.js#L1185) · [leader-budget.js:1443](../project/leader-budget.js#L1443)

### P2-4　不成立

- **成立的修复。** `authorizeAutonomyEvent` 先按动作检查角色，再匹配可信 ID。拒绝通用 `owner` / `leader`、跨群、错代次、无登记或显式解绑。`openRunBudgetLedger` 不接受调用参数覆盖 `dataDir`、`spaceId`、`bindingEpoch` 或 `autonomyStore`。专项验证了角色错配、显式解绑和字段覆盖。[run.js:1653](../project/run.js#L1653) · [run.js:1732](../project/run.js#L1732) · [r10-budget.js:1332](../test/r10-budget.js#L1332) · [r10-budget.js:1394](../test/r10-budget.js#L1394)
- **P2 · 目录已失效但内存还保留登记时，宿主入口仍可继续。** 两个入口使用 `currentMemberBinding()`，它从内存登记取出旧目录身份计算代次。读取登记不会检查文件系统，目录在绑定后消失或被替换时，旧登记及旧代次仍可通过这两个入口的绑定判断。复核的是宿主入口，`leader:propose` 另有主进程绑定校验。[run.js:1653](../project/run.js#L1653) · [run.js:1732](../project/run.js#L1732) · [run.js:1765](../project/run.js#L1765) · [files.js:428](../project/files.js#L428) · [files.js:442](../project/files.js#L442) · [main.js:1928](../main.js#L1928)

### P2-5　成立

DeepSeek 和 Kimi 的成功响应缺金额、为空或含非数字时，均返回 `status: 'unknown', amount: null`。DeepSeek 的 `is_available: false` 加空列表仍设置冷却，参考表显示「未知」。显式余额 `0.00` 正常显示为 0。专项通过假响应覆盖解析、刷新和参考表。[quota.js:177](../providers/quota.js#L177) · [quota.js:205](../providers/quota.js#L205) · [quota.js:249](../providers/quota.js#L249) · [quota.js:1222](../providers/quota.js#L1222) · [quota.js:1275](../providers/quota.js#L1275) · [r10-budget.js:1414](../test/r10-budget.js#L1414)

## ③ 四条变异

按交付描述独立复跑。四条分别在 `node -e` 子进程通过 `Module.prototype._compile` 修改传给编译器的源码字符串，运行现有隔离专项。每条实测 `12 passed, 1 failed`、退出码 `1`，唯一失败均为对应回归。复跑前后十个文件的 SHA-256 一致。[交付变异说明](handoff-r10-cf.md#L69)

| 变异 | 对应失败证据 |
| --- | --- |
| M1 · 移除缺账本拦截 | P1-1 第二轮零调用断言失败。[r10-budget.js:1136](../test/r10-budget.js#L1136) |
| M2 · 关闭 v2 补账 | P2-2 无法补回已记意图的预留。[r10-budget.js:1227](../test/r10-budget.js#L1227) |
| M3 · 移除结算单位检查 | P2-3 错单位未被拒绝。[r10-budget.js:1282](../test/r10-budget.js#L1282) |
| M4 · 余额退回 `Number(raw)` | P2-5 DeepSeek 空值走成余额 0。[r10-budget.js:1416](../test/r10-budget.js#L1416) |

**P3 · 历史证据限制。** 交付给出了变异机制、失败计数与哈希，原始命令及日志未随仓库留存。上表记录的是本次独立核验结果。测试脚本与交付文档只有本次实测哈希。[handoff-r10-cf.md:69](handoff-r10-cf.md#L69)

## ④ 冻结文件与哈希明细

两份冻结文件均与 R10-C 和 R10-CF 的交付基准一致，四条变异复跑前后也一致。[handoff-r10-c.md:54](handoff-r10-c.md#L54) · [handoff-r10-cf.md:81](handoff-r10-cf.md#L81)

| 文件 | 当前 SHA-256 | 交付基准 |
| --- | --- | --- |
| `project/leader-budget.js` | `c8f806e53c4f985caa38b4b5fa5742f79cda737cc42ca29defb3c1e1a63059e1` | 一致 |
| `providers/quota.js` | `ae5433bf79ac06dec7b6efde693807c24893071ac2ea08455972586cfd61290a` | 一致 |
| `providers/deepseek.js` | `28e342f535b2cb690f17689407f3b58660595e9257b2ad47184df706657f16e6` | 一致 |
| `project/run.js` | `4a8a9dbac2b4d30018d5a78836e0148753a4688733f383e1cdc3afc943d314f5` | 一致 |
| `leader.js` | `bd92f29095af0f3df2f2e32b39ceaa0ea2713818a4501a44854195c2247650ae` | 一致 |
| `main.js` | `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d` | 一致 |
| `project/member-events.js`（冻结） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 一致 |
| `project/autonomy-events.js`（冻结） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 一致 |
| `test/r10-budget.js` | `4b5deca4400ae07aac53941abc0efb3ef57ae07e41cfe3144dc3c57f584e25c1` | 未提供 |
| `docs/handoff-r10-cf.md` | `bb01740aece663b3d8aa808a8c358dc7185835f246bd5935ce7316776f77a9b3` | 未提供 |

## ⑤ 离线测试

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | `13 passed, 0 failed` | 0 |
| `node test/r9-isolation.js`，沙箱首跑 | `0 passed, 1 failed` | 1 |
| `node test/r9-isolation.js`，允许本机回环监听后复跑 | `1 passed, 0 failed` | 0 |

首跑中旧用例监听 `127.0.0.1` 时遇到 `EPERM`，另有一个子进程超时。复跑沿用原命令和内建隔离，通过全部检查。只运行两条指定专项。余额和模型调用使用测试替身，未读取真实 `.env` 或凭证。按看板规则，隔离专项的旧项目用例只在系统临时目录内使用 Git，工作仓库没有运行 Git 命令。[r10-budget.js:3](../test/r10-budget.js#L3) · [r9-isolation.js:43](../test/r9-isolation.js#L43) · [project.js:59](../test/project.js#L59) · [BOARD.md:11](../tasks/BOARD.md#L11)
