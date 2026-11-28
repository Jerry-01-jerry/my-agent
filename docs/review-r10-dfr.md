# R10-DFR · R10-DF 只读复核

## 起因

R10-DR 发现负责人摘要的实际输入与账本估算可能不同，长提示词会丢失输出约定，关闭 v2 后仍会发送新 Skill 指令，偏好写入、过程归档及事件日志隔离也存在缺口。本次按任务板复核 R10-DF 的八项修复，以当前生产调用链和指定的离线测试为证据。[R10-DR](review-r10-dr.md#L18) · [R10-DF 交付](handoff-r10-df.md#L23)

## 改了什么

- `docs/review-r10-dfr.md` 记录八项判定、代码证据及测试结果。
- `tasks/BOARD.md` 将 R10-DFR 的状态更新为「待验收」。

## 结论

④ 成立。③ 的默认 Skill 开关隔离成立，历史版本逐字节一致性依据前序交付。①、②、⑤、⑥、⑦、⑧ 未完全满足行内要求。Flash 与 Kimi 的原始消息和预留消息已统一。残留问题涉及最终载荷上限、硬规则及 JSON 约定保留、守卫复用、真实写手过程归档、片段读取和宿主审计日志拒绝表。未发现 P0，未证实先发送后预留或已发生超额付费。以下以原复核编号对应修复项，按本次残留问题的影响重新分级。

本地实算交付表中的 8 个改动文件和 2 个冻结文件，10 项 SHA-256 均吻合。两份冻结文件也与 R10-C 基线吻合。桌面入口与卡片接线归任务板 G 行。[R10-DF 校验表](handoff-r10-df.md#L233) · [R10-C 冻结基线](handoff-r10-c.md#L52) · [任务板](../tasks/BOARD.md#L31)

## ① P1-1 · 摘要预留、实际发送与 Codex 包装

**判定：不成立。** 摘要消息同源已修复，最终载荷和普通 Codex 的估算仍有缺口。

- **Flash 历史摘要。** v2 启用时，修订须有宿主批准的摘要账本。`invokeWithLeaderBudget` 用裁剪后的消息预留，记录发出意图后，把同一消息和预留的 `maxOutputTokens` 传给 `context.js`，再由 `ds.chat` 发送。v2 关闭时，旧修订回调也先按消息 JSON 字节裁剪。无回调的共享聊天摘要走 `boundedDefaultMessages`，默认 64 KiB。专项在开关两态用假适配器量消息 JSON，并在开启时核对真实账本的估算值。[修订入口 `leader.js:2013–2036`](../leader.js#L2013) · [预留到调用 `leader.js:1633–1657`](../leader.js#L1633) · [Flash `context.js:278–296`](../context.js#L278) · [专项 `test/r10-intent.js:1020–1026`](../test/r10-intent.js#L1020)
- **Kimi 全库摘要与普通最终总结。** Kimi 按 UTF-8 字节采样，在开关两态都对消息数组做 JSON 字节计量。v2 的 `reserve` 与 `projectChat` 接同一份裁剪后消息，输出上限来自预留。普通派发最终总结与 GPT 自动回退走同一预留门禁，CLI 接收格式化 stdin，DeepSeek、Kimi、Gemini 及豆包的普通聊天适配器转给共享 HTTP 发送器。项目五段式收尾在宿主渲染，无独立模型请求。[Kimi `project/run.js:1668–1731`](../project/run.js#L1668) · [适配器选择 `project/run.js:1026–1030`](../project/run.js#L1026) · [普通最终总结 `leader.js:2921–2928`](../leader.js#L2921) · [自动回退 `leader.js:1696–1725`](../leader.js#L1696) · [Gemini `providers/gemini.js:40–48`](../providers/gemini.js#L40) · [豆包 `providers/doubao.js:65–77`](../providers/doubao.js#L65) · [项目宿主收尾 `project/run.js:1917`](../project/run.js#L1917) · [Kimi 专项 `test/r10-intent.js:1079–1096`](../test/r10-intent.js#L1079)
- **P2 · HTTP 实际发出体超限仍有可能。** Flash、Kimi 及项目 DeepSeek 的裁剪计算 `JSON.stringify(messages)`，适配器实际发送 `JSON.stringify(body)`，还会加入 `model`、`stream` 和渠道参数。消息数组贴近 65,536 字节时，整个请求体会多出这些字段。账本的 `maxInputTokens` 是 token 估算，无法与 HTTP 字节直接比较。两条付费摘要的模型消息与估算输入一致，现有实现和专项均未把最终 HTTP 请求体纳入字节硬上限。裁剪器也允许极小的正数配置，固定消息结构放不下时仍会返回消息，发送方未检查 `totalBytes`。[Flash 直发裁剪 `context.js:40–55`](../context.js#L40) · [项目 DeepSeek `project/run.js:4467–4488`](../project/run.js#L4467) · [HTTP 正文 `providers/chat-completions.js:300–313、344–349`](../providers/chat-completions.js#L300) · [裁剪器返回 `project/run.js:325–335`](../project/run.js#L325) · [估算口径 `project/leader-budget.js:122–141`](../project/leader-budget.js#L122)
- **P2 · 普通 Codex 的预留未使用最终 stdin。** 项目 Codex 用同一个 `buildTaskPrompt` 测量、预留及写入带只读前缀的 stdin。普通 Codex 也用同一个 `formatCliStdinPayload` 测量和发送，但预留同时传 `messages` 与 `promptText`，账本在两者都存在时优先估算 `messages`，因此固定前缀、行分隔和 JSON 转义未按实际 stdin 纳入估算。当前 Codex 订阅路径没有观察到实付超额。[项目 Codex `project/run.js:4343–4406`](../project/run.js#L4343) · [普通 Codex `leader.js:1560–1588、1635–1645`](../leader.js#L1560) · [估算优先级 `project/leader-budget.js:383–400`](../project/leader-budget.js#L383) · [实际 stdin `providers/openai.js:633–639、709–718`](../providers/openai.js#L633) · [执行器写入 `workers/codex.js:1586–1609`](../workers/codex.js#L1586)

## ② P2-1 · 裁剪后的硬规则、就绪名单和 JSON 格式

**判定：不成立（P2）。** 项目首轮和下一轮把完整 JSON 格式说明及样例作为显式尾段传入，两条传输分支都传给裁剪器。普通起草的 JSON 格式与名单在 system 开头。裁剪先处理历史、目标等可缩减内容，专项验证项目首轮的样例经 `JSON.parse` 可读、普通起草仍有格式字段和名单，两者均有截断标记。下一轮的完整尾段有静态调用链，专项没有对下一轮裁剪后样例做同样的解析断言。[项目首轮 `project/run.js:4795–4836`](../project/run.js#L4795) · [下一轮 `project/run.js:5800–5833`](../project/run.js#L5800) · [普通 system `leader.js:725–747`](../leader.js#L725) · [专项 `test/r10-intent.js:1228–1241、1267–1274`](../test/r10-intent.js#L1228)

可缩减内容耗尽后，裁剪器仍会直接截短 `protectedTail`、system 的 `header` 和用户格式尾段，再把结果交给模型。接近 64 KiB 的自定义 Skill 可以在合法的文件上限内把大量文本放在硬规则或输出章节，受保护内容加名单与 Codex 包装即可超过总上限。名单排在项目 system 的保护尾段末尾，最先受该兜底影响。配置更小的总预算还可能留下半截 JSON 样例。这里没有在必保部分放不下时拒绝发送的分支。宿主继续严格解析和校验模型输出，专项假模型则固定返回合法 JSON。[保护段顺序 `project/run.js:108–150`](../project/run.js#L108) · [兜底裁剪 `project/run.js:287–335`](../project/run.js#L287) · [Skill 文件上限 `project/run.js:646–647`](../project/run.js#L646) · [解析 `project/run.js:601–618`](../project/run.js#L601)

## ③ P2-2 · 关开关时的 Skill 与只读联网规则

**判定：成立（默认 Skill 开关隔离）。** 关闭或缺省时，热读去掉第 6 节并返回前五节，当前默认文件实算剩 5,971 个 UTF-8 字节。普通起草与项目起草、轮间规划均使用该热读结果。R10-D 交付记录当时只追加第 6 节，R10-DF 交付记录前五节逐字保留，据此关闭时恢复 R10-D 前的默认正文。专项覆盖关闭、缺省、开启以及项目模型收到的提示。本次以交付记载及当前源码核对前五节的来源，历史正文缺少独立快照可供逐字节比较。总量触发裁剪时实际发送仍受②所述约束。[R10-D 的 Skill 变更](handoff-r10-d.md#L38) · [前五节保留记录](handoff-r10-df.md#L49) · [热读 `project/run.js:623–659、4300`](../project/run.js#L623) · [普通起草 `leader.js:1980–1986`](../leader.js#L1980) · [专项 `test/r10-intent.js:1283–1343`](../test/r10-intent.js#L1283)

开启时第 6.4 条明确只读执行器严禁直接联网，开工提示也只允许使用由宿主脱敏通道提供的材料，与 Codex 包装的「严禁联网」一致。第 6.1 条为宿主显式起草保留 JSON 输出要求。[Skill `skills/leader/SKILL.md:58–64`](../skills/leader/SKILL.md#L58) · [项目开工提示 `project/run.js:4797–4804`](../project/run.js#L4797) · [Codex 前缀 `workers/codex.js:1063–1072`](../workers/codex.js#L1063)

## ④ P2-4 · 宿主注入偏好写入身份

**判定：成立（宿主包装）。** 两处包装只取偏好字段，使用宿主固定的 `project-owner`、受控的 `source` 及当前群作用域。删除使用同一规则，调用方传入的 `actor`、`source`、`spaceId` 不会覆盖宿主字段。源码里这两个写方法的调用限于宿主代理与测试，专项验证伪造字段无法改变实际记录的身份或群。身份信任边界在宿主方法，生产用户入口的认证仍属桌面接线范围。[项目包装 `project/run.js:2189–2230`](../project/run.js#L2189) · [普通包装 `leader.js:3424–3455`](../leader.js#L3424) · [专项 `test/r10-intent.js:1391–1424`](../test/r10-intent.js#L1391)

## ⑤ P2-5 · 轮次证据库的私有守卫

**判定：不成立（P3，未复用）。** 新读写路径确实核对私有目录的属主和 `0700`，用 `O_NOFOLLOW` 打开、检查普通文件、属主、`0600` 与单链接。读回校验版本、群、run 与 round。写入用独占临时文件、同步及原子替换。专项覆盖目录与文件权限、链接及归属错误。行内明确要求复用 `member-evidence.js` 的守卫，实际在 `run.js` 重新实现同类逻辑。原模块未导出这些守卫，`openEvidenceStore` 在其他入口的用法也未接到 `round-evidence`。两处实现需分别维护。[新目录及文件守卫 `project/run.js:2367–2447`](../project/run.js#L2367) · [定位和归属 `project/run.js:2450–2482、2537–2564`](../project/run.js#L2450) · [原守卫及导出 `project/member-evidence.js:134–177、485–487`](../project/member-evidence.js#L134) · [专项 `test/r10-intent.js:1430`](../test/r10-intent.js#L1430)

## ⑥ P2-6 · 结构化汇报、过程归档和片段父目录

**判定：不成立（P2）。** 普通派发开 v2 的首轮审查和最终总结都使用结构化分支，不直接拼接 `result` 或 `retainedResult`。分支给出状态、字节数、散列、可提取的测试计数和审查字段，仍缺改动文件及测试退出码，也缺供首轮审核判断交付是否符合指令的内容摘要。冻结候选的成功发布分支已接入归档。[结构化字段 `leader.js:790–823`](../leader.js#L790) · [首轮审查 `leader.js:2761`](../leader.js#L2761) · [最终总结 `leader.js:856–864、2921`](../leader.js#L856) · [发布归档 `project/run.js:6525–6532`](../project/run.js#L6525)

- **生产写手过程未完整进入证据库。** 发布分支只提取 `transcript`、`toolCalls`、`events`，真实 Qoder runner 的成功结果提供 `sanitizedLogs`，其 `writerOutput` 仅含最终文本、用量和模型信息。归档漏接现成的日志字段。专项的假 Qoder 直接返回生产 runner 缺少的 `transcript` 与 `toolCalls`，因此通过只能证明注入字段时会落盘。Codex 支持部分过程记录，但最多各取 200 条，命令记录只存部分字段，未返回完整事件序列。[真实 Qoder 解析 `workers/qoder-writer.js:1005–1034、1064–1075`](../workers/qoder-writer.js#L1005) · [生产返回字段 `workers/qoder-writer.js:2646–2657`](../workers/qoder-writer.js#L2646) · [归档取数 `project/run.js:6105–6125、2497–2504`](../project/run.js#L6105) · [Codex 记录 `workers/codex.js:1548–1580`](../workers/codex.js#L1548) · [假写手与断言 `test/r10-intent.js:1642–1689`](../test/r10-intent.js#L1642)
- **片段叶子打开未绑定到父目录 fd。** 新实现钉住各层目录 fd 并在打开后复核父目录、叶子和解析路径，能拒绝专项里的一次持续替换。各级打开、复核和 `realpath` 仍分别解析绝对路径，叶子也未相对已打开的父目录 fd 打开。这些分时检查没有共同绑定到一条目录链，尚不足以证明对并发变化具备等效保证。本次只作静态判断，未复现漏读边界。[目录及叶子打开 `project/files.js:613–656`](../project/files.js#L613) · [打开后检查 `project/files.js:668–715`](../project/files.js#L668) · [专项替换 `test/r10-intent.js:1694`](../test/r10-intent.js#L1694)

## ⑦ P2-7 · 事件日志拒绝表

**判定：不成立（P2，覆盖缺项）。** `events.jsonl`、`autonomy-events/`、撕裂日志和多种宿主记录均在共享拒绝表内。Kimi 先过滤再采样，片段读取入口在读取前后均检查路径。专项验证四种哨兵内容被排除。宿主工具实际使用的 `logs/audit.jsonl` 未匹配拒绝表，目录枚举只另行排除 `.my-agent` 宿主元数据。应用自身及包含它的目录不能绑定，当前应用内的日志因此另有保护。该审计日志若出现在可绑定项目的副本中，这两个入口仍会把它当作普通文件。本次只核对文件名和代码，未读取审计文件。[宿主审计写入 `tools.js:19–21、97–100`](../tools.js#L19) · [目录绑定限制 `project/files.js:364–369`](../project/files.js#L364) · [拒绝表 `project/files.js:164–194`](../project/files.js#L164) · [枚举 `project/files.js:894–932`](../project/files.js#L894) · [Kimi 过滤 `project/run.js:1675–1680`](../project/run.js#L1675) · [片段过滤 `project/run.js:474–512`](../project/run.js#L474) · [专项 `test/r10-intent.js:1722–1776`](../test/r10-intent.js#L1722)

## ⑧ P3-1 · 先红后绿与变异证据

**判定：不成立（P3，可复现记录缺隔离前置条件）。** 交付列出先红 `7 passed, 7 failed`、后绿 `14 passed, 0 failed`，并附五条完整的 `node -e` 和各自 `13 passed, 1 failed` 的输出。逐条审读，五条都仅替换传给 `_compile` 的模块源码字符串，没有生产文件写入。五条命令均直接 `require('./test/r10-intent')`，测试文件第 3 行只在自己是主模块时加载 `_isolate-env`，交付命令也没有预加载隔离。交付的失败计数可以查阅，所列命令本身无法证明执行时使用了隔离夹具。本次按行内限制仅复跑三条指定直跑命令，先红与变异计数记作交付历史证据。[先红后绿及 M1–M3](handoff-r10-df.md#L90) · [M4–M5](handoff-r10-df.md#L175) · [隔离入口 `test/r10-intent.js:3`](../test/r10-intent.js#L3) · [导出 `test/r10-intent.js:1791–1813`](../test/r10-intent.js#L1791)

## 指定测试实跑

| 命令与环境 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-intent.js` | `14 passed, 0 failed` | `0` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node test/r9-isolation.js`，默认沙盒 | `0 passed, 1 failed` | `1` |
| `node test/r9-isolation.js`，允许本机回环监听后原样复跑 | `1 passed, 0 failed` | `0` |

首跑在 `project`、`leader`、`round8a4` 子用例报 `listen EPERM 127.0.0.1`，`round7d` 子进程超时。原样复跑通过。隔离测试将子进程放在合成环境中，旧项目用例的 Git 夹具仅操作它自己创建的临时仓库。本次无真实模型调用、无真实 `.env` 或凭证读取，未在工作仓库运行 Git。[隔离子进程设置 `test/r9-isolation.js:41–78`](../test/r9-isolation.js#L41) · [临时 Git 夹具 `test/project.js:259`](../test/project.js#L259)
