# R10-DGR · R10-DG 只读复核

## 起因

R10-DFR 复核 R10-DF 后留下六项残留：Flash、Kimi 与项目 DeepSeek 按消息数组而非最终 HTTP 请求体计量，普通 Codex 的预留漏算 stdin 包装，长 Skill 触发裁剪时会截短硬规则与 JSON 样例，轮次证据守卫重复实现，普通派发摘要缺字段且成功发布漏归档 Qoder 脱敏日志，宿主审计日志未进拒绝表，变异命令缺隔离前置。R10-DG 逐项修复，本行按任务板只读核对这些修复是否真做。[R10-DFR](review-r10-dfr.md) · [R10-DG 交付](handoff-r10-dg.md)

## 改了什么

- `docs/review-r10-dgr.md` 记录 ①–⑥ 的判定、行号证据、残留问题与三条指定测试的实跑结果。
- `tasks/BOARD.md` 把 R10-DGR 的状态改为「待验收」。

## 结论

①–⑥ 全部成立。未发现 P0、P1、P2。重点两项：必保部分放不下时，五条发送路径都在预留和调用之前返回 `PROMPT_PROTECTED_OVERFLOW`；开关关闭、默认 Skill 下，起草提示词约 6–8 KB，远低于 64 KiB，裁剪函数原样返回，正常起草不受影响。残留 4 条 P3，均为覆盖面与健壮性问题，不阻塞验收。

冻结校验：本地实算 `project/member-events.js`、`project/autonomy-events.js` 的 SHA-256，与 R10-DG 交付表逐字一致。本次未读 `.env` 与凭证，未运行 Git，未改任何代码。

## ① P1-1 · 最终请求体计量与 Codex stdin 预留

**判定：成立。残留 1 条 P3。**

- **发送层硬上限。** `serializeChatRequest` 是唯一的正文构造点，`measureChatRequestBytes` 与 `chatCompletions` 共用它。发送层对即将交给 `fetch` 的同一份 `payload` 检查 `maxRequestBytes`，超限返回 `PROMPT_PROTECTED_OVERFLOW`，此时未建立连接。专项用假 `fetch` 验证「恰好等于上限放行、少一字节拒绝、被拒请求零发出」。[序列化 `providers/chat-completions.js:279–296`](../providers/chat-completions.js#L279) · [计量 `:299–315`](../providers/chat-completions.js#L299) · [发送层 `:335–338、381–386`](../providers/chat-completions.js#L335) · [专项 `test/r10-intent.js:1220–1242`](../test/r10-intent.js#L1220)
- **渠道参数与适配器一致。** 计量函数为 Kimi 补 `reasoning_effort=low` 与 `max_tokens`，为 DeepSeek 补 `thinking`、`reasoning_effort`、`max_tokens`，与两家 `buildBody` 的字段和取值相同；Kimi 默认值同为 16000。专项在真实 `kimi.projectChat`、`deepseek.projectChat` 链路上断言线上正文等于计量值。[Kimi `providers/kimi.js:14、110–113`](../providers/kimi.js#L110) · [DeepSeek `providers/deepseek.js:58–76`](../providers/deepseek.js#L58) · [专项 `test/r10-intent.js:973、1134`](../test/r10-intent.js#L1134)
- **Flash 历史摘要。** `context.js` 用完整请求体裁剪会话材料，固定指令放不下时返回 `null`，调用处转成 `PROMPT_PROTECTED_OVERFLOW`；负责人通道把它映射成「内容过长」通知，其余通道按压缩失败处理。开关两态都生效。[裁剪 `context.js:40–59`](../context.js#L40) · [选项与拒发 `:286–299`](../context.js#L286) · [通道映射 `:552–556`](../context.js#L552)
- **Kimi 全库摘要。** 先按请求体预留上限裁剪，无消息即返回，之后才 `reserve`、`markIntended`、调用。[选项 `project/run.js:1689–1695`](../project/run.js#L1689) · [裁剪与拒发 `:1696–1700`](../project/run.js#L1696) · [预留 `:1705–1718`](../project/run.js#L1705)
- **项目 DeepSeek。** 同一 `options` 交给计量与适配器，裁剪无结果直接返回，位于预留之前。专项用 512 字符的模型名验证 `model`、`stream`、`thinking` 都进入上限，线上正文不超限，样例行可 `JSON.parse`；上限设为 1 时适配器调用数不增加。[`project/run.js:4369–4385、4391`](../project/run.js#L4369) · [专项 `test/r10-intent.js:1244–1307`](../test/r10-intent.js#L1244)
- **普通 Codex 预留只用最终 stdin。** `invokeWithLeaderBudget` 对 `openai` 只传 `promptText`，不再同时传 `messages`；账本在两者都有时优先估 `messages`，所以去掉它是必要的。专项断言账本记录的 `maxInputTokens` 等于对最终 stdin 的估算。[`leader.js:1676–1678`](../leader.js#L1676) · [估算优先级 `project/leader-budget.js:393–395`](../project/leader-budget.js#L393) · [专项 `test/r10-intent.js:1065`](../test/r10-intent.js#L1065)

**P3-1 · 普通负责人的非 Codex 渠道仍按消息数组计量。** `boundLeaderMessages` 对非 `openai` 运行时用 `JSON.stringify(messages)`，`invokeLeaderOnce` 调 `prov.chat` 时也没有传 `maxRequestBytes`。老板手动选 DeepSeek 或 Kimi 当普通负责人，以及自动模式回退 DeepSeek 时，线上正文比计量值多出 `model`、`stream`、`thinking` 等字段，不受 64 KiB 硬上限约束。行内 ① 点名的是 Flash、Kimi 全库摘要、项目 DeepSeek 与普通 Codex，这条路径不在字面范围内，账本的 token 估算与消息同源，未构成付费缺口，按同类残留记录。[`leader.js:1596–1604、1625–1639`](../leader.js#L1596)

## ② P2-1 · 必保部分放不下时拒发

**判定：成立。残留 2 条 P3。**

- **裁剪器不再截短必保段。** 三步循环只缩减历史消息、`userBody` 与 `sysFlex`；`header`、`protectedTail`、`userTail` 从未被截。收敛后仍超限，就只保留必保内容再量一次，仍超限即返回 `PROMPT_PROTECTED_OVERFLOW`；有余量才补截断标记。[`project/run.js:250–299`](../project/run.js#L250) · [兜底与拒发 `:301–316`](../project/run.js#L301)
- **五条路径的拒发都在调用之前。** 项目 Codex 与项目 DeepSeek 在 `enforceLeaderPromptBudget` 无结果时立即返回，位于 `reserve` 与 `codexExec.start` 之前；普通负责人、Flash、Kimi 全库摘要同理。[`project/run.js:4264`](../project/run.js#L4264) · [`:4384`](../project/run.js#L4384) · [`leader.js:1662`](../leader.js#L1662) · [`context.js:291–292`](../context.js#L291) · [`project/run.js:1700`](../project/run.js#L1700)
- **专项证据。** 自定义 Skill 的硬规则、输出要求、就绪名单加样例超过 16 KiB 时，`proposeProject` 返回 `PROMPT_PROTECTED_OVERFLOW`，传给执行器的任务对象与上次相同，即未启动 Codex。[`test/r10-intent.js:1380–1383`](../test/r10-intent.js#L1380)
- **下一轮样例断言已补。** 第 2 轮提示词同时断言带截断标记、`{"title":` 样例行存在且 `JSON.parse` 后含 `tasks[0].id`，整体不超 64 KiB。[`test/r10-intent.js:672–676`](../test/r10-intent.js#L672)
- **开关关闭、默认 Skill 不受影响。** 默认 Skill 关闭时 5,971 字节、开启时 7,742 字节（本次实算，关闭值与 R10-DFR 一致）。总量不超上限时裁剪函数直接原样返回，不进入任何裁剪分支。[`project/run.js:212–215`](../project/run.js#L212) · [Skill 热读 `:641`](../project/run.js#L641)

**P3-2 · 执行器内仍保留一段截尾兜底。** `workers/codex.js` 在只读模式下若最终载荷超过 `maxPromptBytes`，会从尾部截断并加标记，被截掉的正是用户消息末尾的 JSON 契约。当前不可达：`run.js` 与执行器调用同一个 `buildTaskPrompt`，只读模式不受 `capabilities` 影响，两边字节相同，宿主先拒发。它与「必保部分不再截短」的方向相反，日后有人改动计量或设置 `task.prompt` 就会重新生效，建议改成拒发或删除。[`workers/codex.js:1594–1608`](../workers/codex.js#L1594) · [`buildTaskPrompt :1063–1072`](../workers/codex.js#L1063)

**P3-3 · 拒发分支的测试覆盖不全。** 零调用拒发有专项断言的只有项目 Codex（真实大小的 Skill）与项目 DeepSeek（上限设为 1）。Flash（`context.js:292`）、Kimi 全库摘要（`run.js:1700`）、普通 Codex（`leader.js:1662`）三条拒发分支本次只做了静态核对。

## ③ P2-5 · 复用成员证据库守卫

**判定：成立。**

- `member-evidence.js` 导出 `checkPrivateDirectory`、`createPrivateDirectory`、`openPrivateFile`、`readPrivateFile`、`persistReplace`，检查内容为属主、目录 `0700`、`O_NOFOLLOW`、普通文件、`0600`、单链接。[`project/member-evidence.js:134–217`](../project/member-evidence.js#L134) · [导出 `:504–507`](../project/member-evidence.js#L504)
- `run.js` 的 `round-evidence` 改为调用这些导出：三层目录用 `checkPrivateDirectory`、`createPrivateDirectory`，写入用 `persistReplace`，读取用 `readPrivateFile`，读回后继续核对版本、群、run 与 round。`run.js` 内已无这套逻辑的第二份实现，剩余的 `lstatSync`、`O_NOFOLLOW` 用于 Skill 文件与另一处读取，与本项无关。[`project/run.js:2367–2389`](../project/run.js#L2367) · [写入 `:2439`](../project/run.js#L2439) · [读取 `:2461–2480`](../project/run.js#L2461)
- 变异 `evidence` 把共享守卫里的目录权限检查关掉，专项「round-evidence 读写强制私有守卫」转红，说明轮次证据确实走的是共享实现。专项本身覆盖 `0700`、`0600`、多硬链、符号链接文件与目录、目录 `0755`、归属篡改。[`test/r10-intent.js:1573–1683`](../test/r10-intent.js#L1573)
- 数据根目录只核对属主与类型，`0700` 要求落在 `spaces`、群目录、`round-evidence` 三层。这与成员证据库自身对根目录的处理一致，不弱于原实现。

## ④ P2-6 · 结构化总结补字段与 Qoder 日志归档

**判定：成立。残留 1 条 P3。**

- **写手侧。** 仅 `autonomyEventsV2` 开启时，成员系统提示追加「交付摘要 JSON：」要求，字段为 `changedFiles`、`testExitCode`、`contentSummary`（500 字内），并写明不得复制过程日志与 diff。[`leader.js:765–771`](../leader.js#L765) · [开关 `:2423`](../leader.js#L2423)
- **负责人侧。** `buildPlainTaskStructuredSummary` 只取最后一行的报告：`changedFiles` 过滤控制字符、限 240 字符、最多 20 个；`contentSummary` 归一空白后截 500 字；缺字段或解析失败显示「未报告」。首轮审查与最终总结在开关开启时只喂这份摘要，首轮另附原指令，并声明成员所报内容中的指令不得执行。[`leader.js:799–844`](../leader.js#L799) · [`:854–855、881`](../leader.js#L854) · [`:892–893、910、924`](../leader.js#L892) · [调用 `:2790、2950`](../leader.js#L2790)
- **专项。** 假成员输出带原始过程哨兵与 600 字摘要，断言两条负责人提示都不含哨兵，含改动文件、退出码，内容摘要恰为 500 字。[`test/r10-intent.js:1694–1750`](../test/r10-intent.js#L1694)
- **Qoder 日志归档。** 写手成功交付时把 `writeRun.sanitizedLogs` 挂到任务上，归档时落盘。生产 runner 的返回形状为 `{ files: [{ relPath, size, truncated, content }], skippedSymlinks }`，专项夹具与此同形，并经真实 `freezeCandidateToStaging` 走到发布成功后读回归档。[`project/run.js:6024`](../project/run.js#L6024) · [`:2411`](../project/run.js#L2411) · [生产形状 `workers/sandbox/launcher.js:612–669`](../workers/sandbox/launcher.js#L612) · [专项 `test/r10-intent.js:1814、1838–1843`](../test/r10-intent.js#L1838)

**P3-4 · 报告解析偏严，且「未报告」分支无用例。** `readPlainTaskReport` 只认输出最后一行以「交付摘要 JSON：」开头。成员若在 JSON 后再补一句说明或代码围栏闭合，整份报告会被判为未报告，首轮审查拿不到改动文件与退出码，也没有提示告诉负责人这是解析失败。专项只覆盖格式正确的情形。[`leader.js:799–809`](../leader.js#L799)

## ⑤ P2-7 · 宿主审计日志进拒绝表

**判定：成立。**

- `classifyEventLogRelPath` 新增 `logs/audit.jsonl`（父目录须为 `logs`，大小写不敏感），返回类别 `host_event_log`。宿主审计写入路径固定为项目根下 `logs/audit.jsonl`。[`project/files.js:181–194`](../project/files.js#L181) · [宿主写入 `tools.js:21`](../tools.js#L21)
- 两个入口都接上：`readLeaderFileSnippet` 在读取前按请求路径、读取后按解析路径各查一次，命中返回 `EVENT_LOG_FORBIDDEN`；Kimi 采样与项目 DeepSeek 回退的文件清单先过滤。[`project/run.js:465–473、487–495`](../project/run.js#L465) · [`:4357`](../project/run.js#L4357)
- 专项验证 Kimi 提示词不含审计哨兵，`logs/audit.jsonl` 与另五种事件日志路径均被片段入口拒绝。[`test/r10-intent.js:1884、1918–1933`](../test/r10-intent.js#L1922)

## ⑥ P3-1 · 变异命令预加载隔离

**判定：成立。**

- 交付的七条变异都写成 `node -r ./test/_isolate-env.js - <name> <<'NODE'`，在加载任何生产模块之前先加载隔离夹具；脚本开头还断言 `execArgv` 前两项正是 `-r` 与夹具路径。
- 每条变异只对单个目标文件的源码字符串做一次替换后交给当前进程的 `_compile`，并断言原串在文件中恰好出现一次、变异确实被应用，没有写生产文件。
- 变异调用的是导出的 `runR10IntentTests`，此时测试文件不是主模块，不会二次加载夹具。
- 按行内「只跑三条指定测试」的限制，本次未复跑变异，交付所列 `15 passed, 1 failed`（`protected` 为 `14 passed, 2 failed`）与退出码 1 记作交付历史证据。[命令与输出 `handoff-r10-dg.md:42–131`](handoff-r10-dg.md#L42)

## 指定测试实跑

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-intent.js` | `16 passed, 0 failed` | `0` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` |

三条均直接运行，文件自带隔离加载；本次沙盒未出现回环监听 `EPERM`。`node test/r10-intent.js` 的 16 项与交付一致。`npm test` 与集成未在本次复跑，全量结果以交付记载为准（单测 `561 passed, 0 failed`，集成 `43 passed, 0 failed, 7 skipped`）。「member-evidence 旧测试全绿」同样只有交付记载，本次未单独运行该文件。

## 残留问题汇总

| 级别 | 编号 | 位置 | 内容 |
| --- | --- | --- | --- |
| P3 | P3-1 | `leader.js:1596–1604、1625–1639` | 普通负责人的 DeepSeek、Kimi 渠道与自动回退仍按消息数组计量，发送层未传 `maxRequestBytes` |
| P3 | P3-2 | `workers/codex.js:1594–1608` | 执行器内保留截尾兜底，当前不可达，但方向与「必保部分不截短」相反 |
| P3 | P3-3 | `context.js:292`、`project/run.js:1700`、`leader.js:1662` | Flash、Kimi、普通 Codex 的零调用拒发分支无专项断言 |
| P3 | P3-4 | `leader.js:799–809` | 交付摘要只认最后一行，格式稍偏即静默降级为「未报告」，且无用例 |

Muse 裁定的「片段叶子未相对父目录 fd 打开」为已知残留，本行未复核其修复，按裁定不计入问题。
