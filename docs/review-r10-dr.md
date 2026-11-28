# R10-DR · R10-D 只读复核

## 起因

R10-D 交付称已实现负责人需求澄清、本机偏好、输入限量和成员结构化汇报，并修复 R10-CHR 的 P3-1、P3-3。本次对照任务板、架构、交付和生产调用链，重点复核这些约束是否在用户入口及模型适配器处生效。

## 改了什么

- `docs/review-r10-dr.md` 记录 ①–⑥ 的判定、分级问题、静态字节测量和三条指定测试结果。
- `tasks/BOARD.md` 将 R10-DR 状态置为「待验收」。

## 结论

R10-D **未完全满足验收要求**。P1 一项、P2 七项、P3 一项，无 P0。离线判分、项目宿主内的澄清流程、结构化轮间总结和两项账本修复有实证。负责人提示词在部分路径仍可超限，桌面端缺少讨论、偏好纠正、澄清及证据查看接线。现行 `main.js` 和 `project/spaces.js` 未注入 `autonomyEventsV2`，开关默认关闭，始终生效的提示词裁剪和 Skill 内容仍影响现行路径。[主进程运行时依赖](../main.js#L1217) · [每群负责人实例](../project/spaces.js#L816) · [项目开关](../project/run.js#L1946)

`handoff-r10-d.md:89–100` 的 12 个 SHA-256 本地实算全部一致。两份冻结文件还分别与 R10-C 已记录的基线一致。开关兼容结论基于当前调用链与前序交付，未对历史版本做运行对照。[R10-D 哈希](handoff-r10-d.md#L85) · [R10-C 冻结基线](handoff-r10-c.md#L52)

## ① 64 KiB 提示词、规则保留、JSON 与预留估算

**判定：不成立。** 项目 Codex、DeepSeek 和普通负责人主调用有裁剪，完整发送链与规则保留仍有缺口。

- **当前 system 实测。** 默认 Skill 文件 7,555 字节，热读去尾换行后为 7,554 字节。静态按现行模板拼接，项目 system 的固定部分为 7,798 字节，无就绪成员且无参考表时 7,809 字节。实际值随就绪名单变化，v2 参考表正文最多再加 4,096 字节及分隔符。普通起草用默认标签及偏好、仅 GPT 就绪时为 9,639 字节，默认五成员均就绪时为 10,275 字节。这些配置的 system 均低于总输入超限时的 36,044 字节 system 上限。[项目 system 模板](../project/run.js#L3939) · [普通起草模板](../leader.js#L710) · [Skill 热读](../project/run.js#L440)
- **P2-1 · 长输入能裁掉规则和输出契约。** `enforceLeaderPromptBudget` 只保留 system 前缀，热读 Skill 允许至 65,536 字节，且项目就绪名单位于 Skill 之后。长自定义 Skill 遇总量裁剪时，末尾规则、格式或就绪名单均无保留保证。默认 Skill 的硬规则和输出章节位于项目 system 的约 2.6 KB、4.5 KB 处，正常名单下会保留。项目首轮与下一轮的**具体** JSON 格式和样例位于 user 末尾。长目标、验收或前置材料能挤掉它们，甚至留下半截模板。解析器仍独立解析并拒绝坏 JSON，合法的 JSON 仍可通过语法检查和后续计划校验；裁剪后模型能否产出合格计划未获证明。专项用约 900 KiB 手写段、10 条履历、60 条花费和 32 KiB 测试上限，断言假适配器输入大小及笔记截断。该假适配器固定返回合法 JSON，用例也未断言总量裁剪标记或裁剪后的格式仍完整。[裁剪实现](../project/run.js#L106) · [首轮 JSON 模板](../project/run.js#L4362) · [下一轮 JSON 模板和校验](../project/run.js#L5395) · [严格解析](../project/run.js#L418) · [专项夹具](../test/r10-intent.js#L428)
- **P1-1 · 部分调用绕过总量，历史摘要的估算输入与实际发送不一致。** 项目 Codex 和 DeepSeek 先裁剪，再分别以裁剪后的 `promptText`、`dsMessages` 预留并传适配器。普通调用正常分支也用 `boundedMessages` 预留和调用。普通修订的已批 DeepSeek Flash 摘要通过 `budgetOpts.invoke` 回调发送，账本收到裁剪后的消息，但 `context.js` 的回调闭包使用原始 `messages`；裁剪发生时，实际输入会多于用于估算的输入，未证明发生实付超额。关开关时旧 Flash 摘要直接发送原消息，也未加此上限。Kimi 全库摘要两种开关下均只限制为 40,000 个 JS 字符，该字符上限允许中文内容超过 65,536 字节；其预留与发送用同一份未按 64 KiB 裁剪的 `messages`。另外，现有 64 KiB 计算仅统计消息 `content`，两个 Codex 入口会再加固定前缀及分隔或 JSON 序列化，无法保证最终 stdin 字节数也低于上限。主路径裁剪顺序正确，摘要路径和最终发送总量仍需补齐。[项目 Codex](../project/run.js#L3974) · [项目 DeepSeek](../project/run.js#L4071) · [普通调用预留和回调](../leader.js#L1579) · [修订摘要回调](../leader.js#L1970) · [Flash 实际发送](../context.js#L226) · [Kimi 摘要](../project/run.js#L1474) · [Codex 项目包装](../workers/codex.js#L1063) · [Codex 普通包装](../providers/openai.js#L633)

## ② 开关关闭时的兼容性与笔记卡提示

**判定：不成立。** 项目参考表汇总、偏好注入、澄清和轮间总结受 v2 开关控制，普通派发免费账本也只在 v2 启用。16 KiB 限制在两种开关下生效，按 UTF-8 裁剪手写段并保留「已截断」标记，16 KiB 计算含标记，外层不可信提示与标签另计。[笔记裁剪](../project/files.js#L914) · [参考表汇总](../project/run.js#L177) · [项目参考表开关](../project/run.js#L3945) · [旧轮间分支](../project/run.js#L5384)

- **P2-2 · 关开关仍发送新版 Skill 行为指令。** 普通起草与项目调用都直接拼入整份 Skill。第 6 节新增默认讨论、提问、联网查重和仅收结构化汇报等指令，无条件送入。普通起草模板要求严格计划 JSON，新增段落同时要求默认讨论；Codex 项目执行器写明严禁联网，新增段落同时要求默认检索。对模型行为的影响无法由假模型固定返回计划的用例排除。[普通热读](../leader.js#L1937) · [项目热读](../project/run.js#L3949) · [Skill 新段](../skills/leader/SKILL.md#L58) · [只读 Codex 前缀](../workers/codex.js#L1068)
- **P2-3 · 用户入口和卡片未接完整。** 普通项目草案对象有 `projectNotesNotice`，DTO 也保留该字段，现有桌面项目卡未渲染它。`memberProposal` 提前返回，成员卡也未收到这段提示和折叠假设。桌面 Enter 与按钮共用 `submitPropose`，经 `leader:propose` 直接起草。未见常用入口路由到 `handleOwnerMessage`、展示方向题及跳过选项、或消费 `collapsibleDetails`。后者与架构 G 行的两窗 UI 有交集，宿主已提供字段。网络查现成版本在 D 内只生成提示与规范化候选，未看到实际查询或许可证核验的宿主通路。[草案字段](../project/run.js#L4640) · [成员卡提前返回](../project/run.js#L4526) · [DTO](../project/run.js#L3670) · [卡片渲染](../leader.html#L1112) · [提交入口](../leader.html#L2031) · [Enter 绑定](../leader.html#L2217) · [主进程起草 IPC](../main.js#L1921) · [开工查重提示](../project/run.js#L4352) · [架构 G 行](round10-leader-autonomy-arch.md#L139)

## ③ Skill 正文与旧测试

**判定：成立，未发现绕过旧断言。** 静态提取并逐一比对 `test/project.js:1970–1971`、`test/round7a.js:866,1420` 的五个必含文本，全部存在，分别落在旧 Skill 正文第 33–35 行，语义也与旧规则一致。测试读取实际 Skill，含对宿主过滤及不暂停行为的断言，隔离复跑中沿用原入口。交付没有指明「触发旧测试关键词判定」说的是哪个额外断言，因而该措辞无法独立归因。[旧 Skill 规则](../skills/leader/SKILL.md#L27) · [R6-E 测试](../test/project.js#L1968) · [R7-A 静态断言](../test/round7a.js#L863) · [R7-E 行为用例](../test/round7a.js#L1418)

## ④ 本机偏好、老板身份与澄清

**判定：本机存储、离线题库及项目宿主内的澄清成立，生产老板写入链不成立。** 偏好落在宿主数据目录，按群覆盖全局、与模型厂商无关，默认最多 2 KiB 和 8 条。存储校验 `actor.role/id` 及来源，拒绝标为模型、外部或项目文件的来源。离线题库三题、有同义改写、正反例及六条坏输出，另有真实评测开关。澄清由宿主校验 1–3 道题和每题恰一个推荐，保存题目和选项，跳过用推荐；专项用同一需求 ID 重启，确认不重调模型及拒绝二次提问。高代价才可问、小歧义可逆默认由提示词要求，项目普通草案会携带折叠数据。[偏好写入校验](../project/owner-preferences.js#L149) · [偏好上限](../project/owner-preferences.js#L245) · [离线坏输出](../test/r10-intent.js#L190) · [真实评测门禁](../scripts/bakeoff.js#L1355) · [题目与答案校验](../project/run.js#L2044) · [重启专项](../test/r10-intent.js#L377)

- **P2-4 · 偏好写接口目前只比对调用方携带的身份，老板纠正入口缺失。** 项目宿主固定 `memberOwner`，澄清答案明确传它。偏好包装器 `leader.js:3374–3389` 和 `project/run.js:1976–1994` 则透传 `input.actor/source`，没有为偏好写入注入经宿主认证的老板身份。当前找不到 IPC、模型输出或项目文件解析器调用写接口，专项由自己传入 `OWNER_ACTOR`。因此未见现行外部输入能写入，也未找到真实老板能保存纠正的路径。后续接线应在验过 sender/scope 的主进程内指定 actor 和来源。[固定老板身份](../project/run.js#L1932) · [澄清答案注入身份](../project/run.js#L4330) · [项目偏好包装](../project/run.js#L1976) · [普通偏好包装](../leader.js#L3374) · [直接调用夹具](../test/r10-intent.js#L360) · [桌面桥接](../leader-preload.js#L29)

## ⑤ P3-1、P3-3

**判定：两项成立。** P3-1 的普通未批准派发在 v2 下建立两次调用的免费账本，适用于首轮审查与总结。卡的 `paidGrants` 为空且金额为零，`reserve` 由宿主按渠道推导 `paid` 并在无授权时拒绝，普通审查/总结会把此拒绝映射为 `RUN_BUDGET_REQUIRED`。专项走通订阅负责人的两次调用，并断言付费负责人零调用。P3-3 的普通门禁与 Kimi 在调用前已持久化 `intended`，`finally` 捕获结算抛错；锁竞争回归分别验证两处模型结果仍返回，账本记录仍为 `intended`，汇总会继续占用调用次数及金额上界。[普通派发账本](../leader.js#L3122) · [免费卡合同](../project/leader-budget.js#L687) · [计价与付费拒绝](../project/leader-budget.js#L1255) · [无授权拒绝](../project/leader-budget.js#L1336) · [普通结算](../leader.js#L1607) · [Kimi 结算](../project/run.js#L1509) · [在途计数](../project/leader-budget.js#L892) · [回归证据](../test/r10-intent.js#L753) · [锁竞争回归](../test/r10-intent.js#L822)

## ⑥ 成员汇报、原始证据与片段读路径

**判定：项目下一轮结构化汇报成立，跨入口与原证据边界不成立。** `planNextRound` 在 v2 下只传限长总结和按需片段，总结包含文件、测试退出码及计数、复核问题。带哨兵的大 diff 和长日志用例确认二轮提示未含哨兵，宿主方法能取回归档数据。片段经 `readSafeFile` 重验绑定、拒绝绝对路径、`..`、敏感名、软硬链接及跨卷，末端 `O_NOFOLLOW` 和 `fstat` 再验文件类型、硬链数及卷。轮内片段正文累计预算 8 KiB，标题计入最后的消息总预算。[轮间组装](../project/run.js#L5356) · [结构化取数](../project/run.js#L208) · [片段读取](../project/run.js#L313) · [文件路径校验](../project/files.js#L465) · [安全打开](../project/files.js#L577) · [专项证据](../test/r10-intent.js#L659)

- **P2-5 · 原证据私有性和老板读取入口不完整。** 新建 `round-evidence` 请求 `0700`，原子写临时文件请求 `0600`。已有目录的属主、权限和链接未复检，读端直接按路径 `readFileSync`，未查普通文件、软硬链接和 `0600`，也未核 run/round 所有权。仓库已有的 `member-evidence.js` 提供更严格的校验可复用。新读方法仅在宿主对象及测试出现，现有 evidence IPC 通往旧证据服务。专项目标也未覆盖目录/文件权限、链接、跨群或成功发布分支。[新库读写](../project/run.js#L2131) · [现有私有证据守卫](../project/member-evidence.js#L134) · [旧证据 IPC 接口](../leader-preload.js#L47) · [新方法导出](../leader.js#L3392)
- **P2-6 · 原始输出隔离与按需取片段仅实现了一部分。** 普通派发的首轮审查和最终总结在开关开启时仍直接拼入任务 `result/retainedResult`，外层字节上限只裁剪这些原文。项目归档取的是 `task.resultText`、已有 `diffText`、测试流及复核字段，未单独归档写手全部对话与工具记录。冻结候选成功发布分支在见到原证据归档前即结束。`requestedLeaderSnippets` 在仓库中只有读取处，未找到写入入口；专项直接调读函数，未覆盖选片段后送入模型。静态路径校验能拦固定链接；对并发变化的父目录，逐段 `lstat` 后再按完整路径 `open`，没有目录 fd 绑定，末端 `O_NOFOLLOW` 也不给父目录这一保证。[普通原文提示](../leader.js#L790) · [普通审查调用](../leader.js#L2711) · [普通总结调用](../leader.js#L2871) · [归档取数](../project/run.js#L2144) · [冻结候选发布分支](../project/run.js#L6096) · [片段请求读取](../project/run.js#L5370) · [父目录检查](../project/files.js#L515)
- **P2-7 · 事件日志「绝不整份进提示词」未获保证。** 显式事件读取链用于状态、审计、视图或预算对账，未发现它直接把宿主事件链整份注入。按文件采样是另一条路径：`events.jsonl` 和 `autonomy-events` 不在敏感名拒绝表，Kimi 对绑定项目按枚举顺序读取普通文件，单文件取前 4,000 字符，范围内的短事件日志可以被完整收录。按文件片段也没有事件日志类型拦截。这说明通用路径缺少针对日志的防护；未观察到实际宿主日志被发送。[事件读取目录](../project/autonomy-events.js#L466) · [双视图](../project/member-views.js#L411) · [敏感名分类](../project/files.js#L134) · [枚举](../project/files.js#L815) · [Kimi 采样](../project/run.js#L1474) · [片段读取](../project/run.js#L328)

## 测试与交付证据

| 指定命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-intent.js` | `7 passed, 0 failed` | `0` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node test/r9-isolation.js`，默认沙盒 | `0 passed, 1 failed` | `1` |
| `node test/r9-isolation.js`，放行本地回环监听后原样复跑 | `1 passed, 0 failed` | `0` |

隔离首跑的 `project`、`leader`、`round8a4` 旧夹具报 `listen EPERM 127.0.0.1`，`round7d` 子进程超时。允许本地假服务监听后复跑通过。只运行指定的三类测试命令，未发真实模型或余额请求，也未读取真实 `.env` 或凭证。隔离套件的旧 `project` 子用例在系统临时目录自行运行 Git 夹具；本次没有对工作仓库执行 Git 命令。[隔离子进程设置](../test/r9-isolation.js#L41) · [临时 Git 夹具](../test/project.js#L259)

**P3-1 · 先红后绿与变异的历史记录待补证。** 交付记载先红 `0 passed, 7 failed`，再绿 `7 passed, 0 failed`，四个生产源码变异各为 `6 passed, 1 failed`，方式为测试子进程内存替换。四项只有说明和计数，未附完整命令或变异脚本。本轮按指定命令实跑后绿，源码变异的先红和进程边界仍仅有交付自述。离线判分的六条输出变异随 `r10-intent` 实跑通过。`r10-intent` 有第 3 行隔离、直跑计数、单测与隔离白名单登记。[交付变异记录](handoff-r10-d.md#L71) · [直跑隔离](../test/r10-intent.js#L3) · [离线输出变异](../test/r10-intent.js#L218) · [单测登记](../test/unit.js#L1055) · [隔离白名单](../test/r9-isolation.js#L9)
