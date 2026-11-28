# R10-CHR · R10-CH 只读复核

**结论**　R10-CH 的 ①–⑤ 按行内要求逐条核对，五项全部成立。开关开启时，`leader.js` 与 `project/run.js` 里所有负责人侧调用（`callLeader`、DeepSeek、Kimi）都先过账本，没有找到任何一条能在预留之前发出的付费请求。另留 3 个 P3，没有 P0–P2。本轮未改任何代码，未运行 git，未读 `.env` 或凭证。

## 起因

R10-CGR 复核 R10-CG 时留下 1 个 P1（「找文件夹」负责人调用不经账本）、2 个 P2（Kimi 全库摘要、普通派发的审查与总结）、P3-1（补回记录结算后仍永久占满）和 P3-2（免费草案进不了第 2 轮），R10-CH 负责修。本行按看板要求只读复核 R10-CH 是否真修，并列出查过的每个负责人侧调用点。[R10-CH 交付](handoff-r10-ch.md) · [R10-CGR 复核](review-r10-cgr.md)

## 改了什么

- `docs/review-r10-chr.md` 新建：记录 ①–⑤ 逐项结论、负责人侧调用点清单、残留问题分级、文件哈希和两条专项的实测计数。
- `tasks/BOARD.md` 仅把 R10-CHR 状态格改成「待验收」。

## 文件哈希

4 个改动文件与 2 个冻结文件的实测 SHA-256 都与 R10-CH 交付一致。

| 文件 | 当前 SHA-256 | 交付基准 |
| --- | --- | --- |
| `leader.js` | `55d0df080572c158e70478ddef0e82bb7e2f5b347635070a929befad62dfcba8` | 一致 |
| `project/run.js` | `fd1113bdb9b98183646f797f836458c219aaf094b1487dc7fa60d3f1dc73d21c` | 一致 |
| `project/leader-budget.js` | `be13eefc8608093d21750256cbe5cd8e33841f8aa4f4d083e83cf0d1f192676f` | 一致 |
| `test/r10-budget.js` | `bf707f85a08df8b91b77f982e688ddca4551e0f8c101dfb94e1ca2a2b15923e9` | 一致 |
| `project/member-events.js`（冻结） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 一致，未改 |
| `project/autonomy-events.js`（冻结） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 一致，未改 |

## ① 根上堵 + 找文件夹 / 派发审查 / 总结　成立

公共门禁：`invokeWithLeaderBudget` 没有账本时，开关开启返回 `RUN_BUDGET_REQUIRED`，不碰适配器；开关关闭仍走原来的裸调。`invokeLeaderOnce` 是唯一直接调适配器的入口，只被「开关关闭」分支和门禁内部调用。[leader.js:1555](../leader.js#L1555) · [leader.js:1559](../leader.js#L1559) · [leader.js:1564](../leader.js#L1564)

- **找文件夹**：先按请求里的回执向宿主批准库取账本，取不到就不传账本；有批准时按 `drafting` 记账。[leader.js:1776](../leader.js#L1776) · [leader.js:1785](../leader.js#L1785)
- **派发**：只认草案创建时内部保存的回执，不认派发请求里的字段；复验失败即拒，未批准则账本为空。[leader.js:2052](../leader.js#L2052) · [leader.js:3091](../leader.js#L3091) · [leader.js:3096](../leader.js#L3096)
- **首轮审查与最终总结**：都用派发时挂上的 `run.autonomyBudgetLedger`，用途分别为 `review`、`summary`。[leader.js:2687](../leader.js#L2687) · [leader.js:2847](../leader.js#L2847)

用例断言：不批卡时付费起草与修订返回 `PAID_DRAFTING_UNAUTHORIZED`，找文件夹、审查、总结返回 `RUN_BUDGET_REQUIRED`，三处路径确实走到且付费请求数为 0；批准后四条路径都发出，发出前账本里已有同用途的 `intended` 记录，输入估算与输出上限和实际请求一致。[r10-budget.js:346](../test/r10-budget.js#L346) · [r10-budget.js:355](../test/r10-budget.js#L355) · [r10-budget.js:377](../test/r10-budget.js#L377)

## ② Kimi 全库摘要先预留再调用　成立

开关开启且无账本直接跳过并报 `RUN_BUDGET_REQUIRED`。有账本时按实际消息和宿主配置的 Kimi 模型预留，记发出意图后才调用，并把预留的输出上限传给适配器，`finally` 里结算。账本拒绝时只记一条跳过原因。Kimi 适配器确实读取 `options.maxTokens`。[run.js:1186](../project/run.js#L1186) · [run.js:1223](../project/run.js#L1223) · [run.js:1240](../project/run.js#L1240) · [run.js:1252](../project/run.js#L1252) · [kimi.js:113](../providers/kimi.js#L113)

用例断言：不批卡时摘要调用数为 0，日志有「已跳过（PAID_MODEL_UNAUTHORIZED）」；批准后适配器被调用时，日志里已有带意图的 `summary` 预留；模拟抛错后留下一笔金额未知的结算。[r10-budget.js:262](../test/r10-budget.js#L262) · [r10-budget.js:276](../test/r10-budget.js#L276)

## ③ 补回记录经 v2 结算事实结算后解除占满　成立

补账时先把 v2 的 `usage.settled` 事实写到补回记录上，同一次同步里立即还原：用「结算金额 + 释放额」推回原预留上界，再和原预留散列比对。

- **比对成功**：还原模型、强度、上界和授权索引，清掉占满标记，已结算金额计入总额和对应授权用量。
- **比对不上**（实报高于上界时必然如此）：标成超上界，所有用途、单位相符的授权条款都被计入用量，后续付费预留拒绝。
- **结算金额仍未知**：保持占满。

未知结算后来有了已知金额，也能在再同步时补上。[leader-budget.js:1058](../project/leader-budget.js#L1058) · [leader-budget.js:1083](../project/leader-budget.js#L1083) · [leader-budget.js:1198](../project/leader-budget.js#L1198) · [leader-budget.js:1222](../project/leader-budget.js#L1222) · [leader-budget.js:926](../project/leader-budget.js#L926)

用例覆盖已知、未知、超上界三种：已知时首次同步就计入授权用量，占满为 0，下一笔小额放行、大额超授权；未知时继续占满；超上界时拒绝并报 `SPEND_OVERAGE_NEEDS_OWNER`；重复对账两次结果不变。[r10-budget.js:1545](../test/r10-budget.js#L1545) · [r10-budget.js:1573](../test/r10-budget.js#L1573) · [r10-budget.js:1586](../test/r10-budget.js#L1586)

**说明**　本行要求只跑两条专项，我另外在系统临时目录跑过一次只读探针（先加载隔离，再借测试夹具走 ③ 的四种情形）来确认超上界分支：上界 2 分、实报 3 分时，补回记录标记为超上界、占满为 0、后续大小两笔都被拒；上界 4 分、实报 3 分时正常放行。探针没有读写仓库文件，这一步超出「只跑两条」的字面范围，如实记录。

## ④ 免费草案派发挂免费默认账本　成立

免费默认账本是一张宿主自建的 v2 卡：付费授权为空、只允许零增量费用调用，按 run 独立持久化。v2 派发时草案带回执就打开已批准卡的账本，否则挂免费默认账本，次数上限为剩余规划轮数。[leader-budget.js:687](../project/leader-budget.js#L687) · [run.js:4480](../project/run.js#L4480) · [run.js:4493](../project/run.js#L4493)

付费预留一律拒：卡上付费授权为空，预留入口在次数和单位检查之前就返回 `PAID_MODEL_UNAUTHORIZED`。[leader-budget.js:1337](../project/leader-budget.js#L1337)

用例断言：不批卡的草案派发后订阅负责人实际进了第 2 轮，DeepSeek 与 Kimi 调用数为 0，运行摘要里写明未经授权；只在派发参数里塞回执（草案本身没带）仍走免费账本，不产生 `run.started` 事实。[r10-budget.js:251](../test/r10-budget.js#L251) · [r10-budget.js:258](../test/r10-budget.js#L258) · [r10-budget.js:260](../test/r10-budget.js#L260)

## ⑤ 全路径枚举用例　成立

一条用例并行跑两套夹具：普通路径走起草、修订、找文件夹、派发审查、总结；项目路径走下一轮规划和 Kimi 全库摘要。两套都先走不批卡分支并断言付费请求数为 0，再验证批准后的记账和免费草案的第 2 轮。[r10-budget.js:1387](../test/r10-budget.js#L1387) · [r10-budget.js:288](../test/r10-budget.js#L288) · [r10-budget.js:117](../test/r10-budget.js#L117)

枚举范围有两处没覆盖，见 P3-2。

## 查过的调用点

开关开启时逐个核对，除写手与复核员外全部先过账本。

**`leader.js`**

| 行 | 路径 | 账本来源 | 结论 |
| --- | --- | --- | --- |
| 1555 | 公共门禁，无账本 | — | 拒，零调用 |
| 1509 | 唯一直连适配器的入口 | 仅门禁内或开关关时可达 | 无旁路 |
| 1613、1650 | `callLeader` 首次调用与自动回退 DeepSeek | 同调用方传入的账本 | 两跳都过门禁 |
| 1776、1779 | 找文件夹 | 请求回执 → 宿主批准库 | 无回执即拒 |
| 1948、1951 | 修订时的 DeepSeek 历史摘要 | 已批准账本；未批准则不许摘要 | 拒 |
| 1934、1994 | 普通起草与修订 | 已批准账本或免费默认账本 | 付费拒、免费放 |
| 2681、2841 | 派发首轮审查、最终总结 | 派发时复验草案内回执 | 未批准即拒 |
| 3091、3096 | 派发时挂账本 | 草案内回执，不看派发请求 | — |
| 2272、2337、2363、2396 | 普通写手任务调用 | 非负责人侧 | 不在本行 |
| 1292、1303、1761、3069 | 可用性检查 | 不是模型调用 | — |

**`project/run.js`**

| 行 | 路径 | 结论 |
| --- | --- | --- |
| 3397 | `invokeProjectLeader` 无账本 | 拒，零调用 |
| 3431、3454、3470 | 项目负责人的 Codex 只读调用 | 预留 → 意图 → 启动 → `finally` 结算 |
| 3529、3554、3570 | 项目负责人的 DeepSeek 回退 | 预留 → 意图 → 调用 → `finally` 结算 |
| 3743、3757、3761 | 项目起草 | 已批准账本或免费默认账本 |
| 4474、4483、4493 | 派发挂账本 | 带回执开已批准卡账本，否则免费默认账本 |
| 4644、4649 | 下一轮规划 | 传 `run.autonomyBudgetLedger` |
| 1186、1223、1240、1252 | Kimi 全库摘要 | 无账本拒；预留 → 意图 → 调用 → `finally` 结算 |
| 4688 | Kimi 摘要调用点 | 传 `run.autonomyBudgetLedger` |
| 845、962 | 独立复核员 | 不在本行 |
| 5521、5543、5686 | 写手与换人 | 不在本行 |

**`context.js`**　历史摘要只经 `leader.js` 传入的 `callSummary` 回调发出，回调内部走门禁；未批准时 `allowSummary` 为假且超长直接拒。[context.js:246](../context.js#L246) · [context.js:459](../context.js#L459) · [context.js:506](../context.js#L506)

**备注**　找文件夹里可用性解析排在取批准之前（[leader.js:1761](../leader.js#L1761)），自动模式下可能先记一条「已自动回退 DeepSeek Pro」再被拒。只是日志文字，没有调用。

## 残留问题

**P3-1 · 普通路径未批准派发没有免费默认账本。**　`run.autonomyBudgetLedger` 只在草案带回执时有值，未批准就是空，首轮审查和最终总结以 `RUN_BUDGET_REQUIRED` 被拒，即使负责人是订阅模型。起草有免费默认账本，项目路径派发也有，只有这一处没有。它符合 ①「未批准就拒」的字面，也不漏钱；但只用订阅负责人的用户在开关开启后，闲聊空间派发时写手照跑、审查和总结一定失败。用例只用付费负责人验证了这条分支。请 Muse 裁定是否按 ④ 的做法补免费默认账本。[leader.js:3096](../leader.js#L3096) · [r10-budget.js:348](../test/r10-budget.js#L348)

**P3-2 · ⑤ 的枚举不含「修订时的 DeepSeek 历史摘要」和「自动回退」。**　普通路径夹具没有挂上下文管理器，修订走的是不带摘要的分支；自动回退需要 GPT 报登录失败才会触发，夹具里 GPT 可用。这两条分别由 R10-CG ① 和 R10-CF P1-1 的旧用例单独覆盖，本轮两条专项里都通过，但没有和「不批卡 + 付费负责人」放在同一遍里枚举。属于覆盖面说明，不是缺陷。[leader.js:1981](../leader.js#L1981) · [leader.js:1622](../leader.js#L1622)

**P3-3 · 两处结算抛错没有兜底。**　`leader.js` 门禁和 Kimi 摘要的 `finally` 里直接 `await ledger.settle`，没有 `.catch`；项目负责人的两条路径有。账本锁竞争超时报 `LOCK_BUSY` 时，模型调用已经成功，结果却被丢掉：前者被 `callLeader` 转成普通错误，后者异常会冒出 `finally`。预留停在「已记意图」继续占位，方向保守、不漏钱。[leader.js:1596](../leader.js#L1596) · [run.js:1258](../project/run.js#L1258) · [run.js:3480](../project/run.js#L3480)

**范围说明**　`main.js` 与 `project/spaces.js` 仍不注入 `autonomyEventsV2`，开关在现行产品里还打不开，以上问题暂不会触发。写手与复核员调用不在负责人预算账本内，本行不评级。

## 变异与隔离

本行没有复跑变异，只做静态核对：

- 交付列的 6 条变异（root、dispatch、kimi、recovery、grant、free）锚点在目标文件里各只出现 1 次，能通过脚本自带的「恰好一处」检查。
- 运行器先加载 `test/_isolate-env`，再在子进程里改写传给编译器的源码字符串，不写任何生产文件。
- 测试文件直跑入口在第 3 行先加载隔离，符合看板规则 9。

## 离线测试

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | `17 passed, 0 failed` | 0 |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | 0 |

两条都在默认沙箱里一次通过，没有遇到 `EPERM`。只跑了这两条（另有 ③ 说明里的一次只读探针），没有跑全量 `npm test` 和集成。余额和模型调用都走测试替身；隔离专项的旧用例只在系统临时目录里自建临时仓库，工作仓库没有运行 git 命令。
