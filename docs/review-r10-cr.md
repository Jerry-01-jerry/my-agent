# R10-CR · R10-C 只读复核

所用模型为 **OpenAI GPT-6（Codex）**。看板指定 GPT-6.2 Sol · 高，当前会话无法独立核验子型号与推理档位。

## 起因

R10-C 交付了预算账本、付费起草门禁和参考表。按看板七点，对照 [R10 架构②④⑤⑥⑦](round10-leader-autonomy-arch.md)、[R10-C 交付](handoff-r10-c.md) 和 [R10-BR 的 P2-1、P3-2](review-r10-br.md)，复核 R10-C 的边界与开关打开后的行为。

## 改了什么

- `docs/review-r10-cr.md` 记录七项复核、严重度和离线证据。
- `tasks/BOARD.md` 仅将 R10-CR 状态格改成「待验收」。

**结论**　两条专项均通过。现有产品入口维持默认关闭。启用前仍需解决付费起草授权、硬上限与事件格式隔离问题。看板「待验收」表示本次复核已交付。

## P0

无。

## P1

### P1-1　付费起草缺少宿主认可的授权，费用上界也未约束实际请求（②、⑥）

- 项目路径无授权时会在 DeepSeek 请求前返回 `PAID_DRAFTING_UNAUTHORIZED`。授权成功用例直接向 `proposeProject` 传 `paidGrants`，没有经历批准卡的创建或审批。生产 `leader:propose` 校验 sender、群作用域和绑定状态后把完整 payload 转给负责人，项目分支原样交给 `proposeProject`，后者把其中的 `draftingAuth` 当作 grant 和预算。沿途没有查已批准快照、绑定代次、有效期或可消耗的授权回执。将来接通开关后，起草请求可自行提供满足字段检查的 grant。见 [main.js:1921](../main.js#L1921)、[leader.js:1534](../leader.js#L1534)、[run.js:3345](../project/run.js#L3345)、[run.js:3545](../project/run.js#L3545)、[r10-budget.js:524](../test/r10-budget.js#L524)。
- 估价按默认 8,000 输入 token、4,096 输出 token。实际 DeepSeek 调用把 Skill、项目摘要和提示拼起来，未重验输入上界，也未传适配器用于生成 `max_tokens` 的 `maxTokens`。调用未先持久预留，只有成功结果生成 `draftingUsed`，调用失败、取消或重试没有在此路径持久扣减。下一轮项目规划复用此门禁，却不传起草授权。Codex CLI 优先路径在默认计价中按订阅、零增量金额处理，但直接启动且没有预留次数。见 [leader-budget.js:419](../project/leader-budget.js#L419)、[run.js:3304](../project/run.js#L3304)、[run.js:3364](../project/run.js#L3364)、[deepseek.js:73](../providers/deepseek.js#L73)、[run.js:4394](../project/run.js#L4394)。
- 普通负责人起草另走 `leader.js` 的显式按量模型选择和自动回退，均未接此门禁。现有 `createLeader` 也未传 `autonomyEventsV2` 给项目管理器，因此这里记录的是开关接线前必须补齐的边界，以及仍按旧规则运行的入口。见 [leader.js:1012](../leader.js#L1012)、[leader.js:1417](../leader.js#L1417)、[leader.js:1445](../leader.js#L1445)、[leader.js:1492](../leader.js#L1492)、[leader.js:1834](../leader.js#L1834)。

## P2

### P2-1　格式守卫仍然单向，v2 先写后会让双版本整群读取失败（⑤）

`openRunBudgetLedger` 连接 v2 存储，但项目现有 `run.started` 等事实经 `appendMemberEvent` 写 v1。宿主没有用已导入的 `selectRunEventVersion` 为整次运行固定写入格式。现有运行循环没有调用这个账本入口，宿主当前的 `readView` 也仍读 v1。混写风险发生在接通这些路径之后。见 [run.js:42](../project/run.js#L42)、[run.js:1686](../project/run.js#L1686)、[run.js:1815](../project/run.js#L1815)、[run.js:1879](../project/run.js#L1879)、[run.js:4280](../project/run.js#L4280)。

仓库外临时探针用打开开关的项目管理器账本入口与实际 v1 存储，两个顺序分别使用同一未绑定测试群里的两个合成运行。先写 v1 时，v2 `reserve` 抛 `RUN_FORMAT_CONFLICT`，账本占用仍为 0，双版本读取正常。先写 v2 时，`usage.reserved`、`effect.intended`、`effect.resolved`、`usage.settled` 均已落盘，随后 v1 接受同运行的 `run.started`。v1 读取器仍返回事实，使用 `supportedVersions: [1, 2]` 的 `readMemberViews` 在构建任务和聊天视图前抛 `RUN_FORMAT_CONFLICT`。R10-BR P2-1 仍开放。见 [autonomy-events.js:236](../project/autonomy-events.js#L236)、[autonomy-events.js:565](../project/autonomy-events.js#L565)、[member-views.js:410](../project/member-views.js#L410)。

### P2-2　正常预留串行，残留锁和其他写入口破坏恢复与并发保证（①）

- 两次正常 `reserve` 由进程内队列和同账本路径的 `wx` 锁串行，拿锁后重读最新账本再核对次数和分单位金额。专项的「两窗」用例是在同一个 Node 进程内打开两个账本并并发调用，证明了该场景只有一笔成功。跨进程串行来自锁实现的静态核对。见 [leader-budget.js:184](../project/leader-budget.js#L184)、[leader-budget.js:674](../project/leader-budget.js#L674)、[r10-budget.js:267](../test/r10-budget.js#L267)。
- 进程在释放锁前崩溃会留下空 `.lock`。后续写只重试约 5 秒后抛 `EEXIST`，没有过期判定、所有者校验或安全回收。现有重启步骤只给已落盘的 `intended` 设 `doNotResend`。此外 `recordLocalTest` 和 `reconcileOnRestart` 绕过同一锁读改写整份 JSON。跨进程运行时，旧快照可覆盖另一个窗口刚持久化的预留，下一笔就按漏记的用量继续。原子替换保证文件完整，仍允许旧快照覆盖。见 [leader-budget.js:157](../project/leader-budget.js#L157)、[leader-budget.js:193](../project/leader-budget.js#L193)、[leader-budget.js:947](../project/leader-budget.js#L947)、[leader-budget.js:960](../project/leader-budget.js#L960)。
- v2 事实先追加，账本随后落盘。崩溃或 I/O 失败可能留下一份已有记录、另一份尚无记录的状态。重启只读账本，无法根据已提交的事实修复缺口。若重试同笔操作，可能生成重复用量或效果事实。见 [leader-budget.js:722](../project/leader-budget.js#L722)、[leader-budget.js:764](../project/leader-budget.js#L764)、[leader-budget.js:785](../project/leader-budget.js#L785)、[leader-budget.js:878](../project/leader-budget.js#L878)。

### P2-3　结算与预留的关联不足以守住金额硬上限（①）

账本层找不到预留会返回 `RESERVATION_NOT_FOUND`，结算未知也会保持预留占用。已存在的预留可在 `reserved` 状态直接结算，未要求已记发出意图；已结算后异文重试直接返回原结果。结算还接受与预留不同的 `unit`，把该单位写入 v2 和历史，账本汇总却按原 `rec.unit` 计入数额；有效金额也可高于 `upperBoundAmount`，只把释放额限制为非负。预留入口本身依赖调用者提供 `paid`、`unit`、`upperBoundAmount`，没有按实际渠道重新推导。另一个层面，v2 直接追加的 `usage.settled` 仍只约束字段、通用因果作用域和部分未知条件，不能证明存在同一笔预留。R10-BR P3-2 在账本入口部分落实，尚缺完整的接线约束与证据。见 [leader-budget.js:646](../project/leader-budget.js#L646)、[leader-budget.js:832](../project/leader-budget.js#L832)、[leader-budget.js:894](../project/leader-budget.js#L894)、[leader-budget.js:538](../project/leader-budget.js#L538)、[autonomy-events.js:269](../project/autonomy-events.js#L269)、[autonomy-events.js:382](../project/autonomy-events.js#L382)。

### P2-4　v2 写入白名单接受通用 ID，且绑定缺失时放过代次检查（⑥）

`getAutonomyStore` 检查群 ID，绑定存在时再检查代次。它用统一数组比较 `who.id || who.role`，接受 `owner`、`leader` 等通用 ID，也没有将可信 ID 和角色逐一绑定。事件存储本身会检查动作所需角色，并把内部角色隔离到 `appendInternal`，所以仅改事件正文不能取得宿主身份。问题在于动作、当前运行/轮次、绑定实际存在以及可信身份的约束仍须由宿主收紧。账本入口也把 `...options` 放在宿主确定的 `dataDir`、`spaceId`、`autonomyStore` 之后。当前未发现这些写入口直接暴露到 IPC。见 [run.js:1650](../project/run.js#L1650)、[run.js:1686](../project/run.js#L1686)、[autonomy-events.js:217](../project/autonomy-events.js#L217)、[autonomy-events.js:598](../project/autonomy-events.js#L598)、[autonomy-events.js:635](../project/autonomy-events.js#L635)。

### P2-5　余额解析能把缺数值变成零（③）

参考视图保留正常的 `unknown` 和 `estimated` 为 `null`，但会信任上游 `status: 'ok'` 的有限数字。DeepSeek 与 Kimi 的解析直接对金额使用 `Number(...)`，可把 `null`、空串转为 0。DeepSeek 的 `is_available: false` 配合缺有效余额时也会主动构造 0。这样参考表可显示 `¥0.00` 或 `0`，即使服务没有给出金额。专项覆盖的是请求报错与合法正数，没有覆盖这些响应形状。该条由静态核对得出。见 [quota.js:195](../providers/quota.js#L195)、[quota.js:219](../providers/quota.js#L219)、[quota.js:239](../providers/quota.js#L239)、[quota.js:455](../providers/quota.js#L455)、[r10-budget.js:563](../test/r10-budget.js#L563)。

## P3

### P3-1　关时的默认业务路径保持，部分新逻辑和入口仍无开关守卫（④）

开关仅在显式布尔 `true` 且非闲聊群时开启。预算、历史、履历存储及默认 v2 事件目录按需创建，相关存储入口先查开关。关闭的专项走原 DeepSeek 起草路径，并断言无 `autonomy-events/`。源码确认关闭时返回的草稿省略 `draftingUsed`，也没有创建新预算、历史、履历目录或文件的路径。模块导入、关闭句柄、内部 `draftingUsed` 赋值和新方法导出仍在开关外。显式调用 `getAutonomyReferenceTable` 在关闭时仍会读内存额度快照并生成表，历史/履历存储保持关闭。默认路径兼容的证据来自代码与上述专项，未作整套基线比对。见 [run.js:1622](../project/run.js#L1622)、[run.js:1669](../project/run.js#L1669)、[run.js:1765](../project/run.js#L1765)、[run.js:3031](../project/run.js#L3031)、[run.js:3328](../project/run.js#L3328)、[run.js:3699](../project/run.js#L3699)、[run.js:6297](../project/run.js#L6297)。

### P3-2　履历采样以到达轮末的结果为主（③）

沙盒与常规路径在轮末记录写手和能识别的复核员，提前暂停或退出的尝试没有保证进入履历。常规写手的超时采样还取自本地测试超时。常规复核限频并提前暂停时，轮末统计也不能补齐这一笔。参考表目前不能作为逐次派工的完整历史。见 [run.js:4898](../project/run.js#L4898)、[run.js:4931](../project/run.js#L4931)、[run.js:5834](../project/run.js#L5834)、[run.js:5867](../project/run.js#L5867)。

## 其余核对结果

- **① 次数、单位、未知结算。** 在规范预留输入下，`reserve` 将预计值与硬上限分开，次数单独校验，按请求所属且卡上声明的单位检查金额；无跨币种或积分折算。必需验收预留余额在对应维度扣减。未知分支在金额缺失、调用 ID 为 `null` 或质量为 `unknown` 时保存 `amount: null`、`quality: 'unknown'`、`released: 0`，汇总继续占原上界。已发出的失败、取消和超时结算仍计一次。锁、关联和金额约束的例外见 P2-2、P2-3。见 [leader-budget.js:504](../project/leader-budget.js#L504)、[leader-budget.js:686](../project/leader-budget.js#L686)、[leader-budget.js:863](../project/leader-budget.js#L863)。
- **③ 缺历史、模型归属和数据来源。** 无历史时 `reported`、`estimated`、最近及典型调用值是 `null`，`samples: 0` 只表示样本数。参考表按模型目录或具体模型名识别厂商，同工具下 Kimi 和 GLM 分属 Kimi 和智谱，`auto`、`fusion`、`space-bunny` 标「可写不可复核」，默认推荐复核会排除它们。沿额度快照、账本与履历读取路径核对，未引用或读取 `tasks/cost-ledger.md`。余额解析例外见 P2-5。见 [leader-budget.js:1034](../project/leader-budget.js#L1034)、[leader-budget.js:1082](../project/leader-budget.js#L1082)、[leader-budget.js:1153](../project/leader-budget.js#L1153)、[leader-budget.js:1323](../project/leader-budget.js#L1323)、[workers/index.js:181](../workers/index.js#L181)。
- **⑦ 变异恢复。** 现有 `settle` 未知分支保留全额预留；`authorizeDraftingCall` 的 `!auth.ok` 拦截以及宿主在 DeepSeek 调用前的返回均在。预算专项的未知结算、v2 结算和无授权零调用用例均通过。两份冻结的事件契约 SHA-256 与 handoff 完全一致。handoff 未给两处被变异的生产文件提供变异前哈希，本次确认这两个分支的当前行为。见 [leader-budget.js:477](../project/leader-budget.js#L477)、[leader-budget.js:863](../project/leader-budget.js#L863)、[run.js:3355](../project/run.js#L3355)、[R10-C 交付](handoff-r10-c.md)。

## 离线证据

| 行内命令 | 最终计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | **7 passed, 0 failed** | 0 |
| `node test/r10-contract.js` | **8 passed, 0 failed** | 0 |

两条测试均在仓库外预加载隔离模块后运行。按 `test/unit.js` 开头的方式复制 `providers/env.js` 到临时目录，将生产 `get/hasKey` 的文件兜底重定向至空合成 `.env`，用净化的进程环境启动并清除同名单变量。额外阻断非夹具 `.env` 读取、网络与无关子进程。预算测试首次及定位重跑均打印 7 passed、0 failed，隔离因拦住固定的 `sandbox-exec → /bin/echo ok` 本机检查而将退出码置为 1。确认调用参数后仅放行该固定检查，复跑退出 0，隔离拦截计数 0。契约测试及其 Node 回放子进程沿用预加载，退出 0。格式探针也在同一隔离下运行，退出 0。复核期间未读真实 `.env` 或凭证，未发真实模型调用、未调真实余额接口、未运行 git。
