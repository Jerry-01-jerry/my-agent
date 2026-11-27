# R9-L7R 异厂复核：R9-L7 二期统一调度

- 执行者：WorkBuddy · GLM-5.4（行里写的是 Kimi-K3.1-Pro，按行内「撞限改 GLM-5.4」条款执行；只读复核；与写手 GPT 异厂）
- 日期：2026-11-27
- 结论：**不通过（待裁定）**。安全面没有问题（P0 为 0），但有 1 条 P1：「负责人计划走同一张卡」在生产里没有成立。Muse 二选一后再定（见第三节 P1）。
- 分级汇总：**P0 × 0；P1 × 1；P2 × 2；P3 × 7**

## 起因

R9-L7（GPT）交了二期统一调度：负责人计划与老板 @ 直派走同一张确认卡、同一棵冻结树。Muse 11-27 13:12 初验（红 0/5 → 绿 8/8、npm test 427、集成 42+7，亲查了 `workers/index.js:166-174` 的准入分支和禁改文件时间）。初验没覆盖的是：「两种来源同一卡」在真实执行链里是否成立、8 条用例的断言是否够、L4R 复核点名的 `reserveLeaderCall` 宿主去重、成员笔记会不会被写手当指令。本行不改代码、不联网。

## 改了什么

- 只新增本报告 `docs/review-r9-l7r.md`，并把 `tasks/BOARD.md` 里 R9-L7R 本行状态格改为「待验收」。
- 未改任何代码、测试、文档。未读 `.env`、`.auth` 或任何凭证文件。未调用模型。

## 一、复核对象的版本（先看这一节）

| 文件 | 修改时间 | 说明 |
|---|---|---|
| `project/member-dispatch.js` | 13:00:44 | L7 新文件，复核期间未变 |
| `project/run.js` | 13:07:25 | 复核期间未变 |
| `workers/index.js` | 13:08:20 | 复核期间未变 |
| `leader.js` | 13:04:36 | 复核期间未变 |
| `skills/leader/SKILL.md` | 13:03:19 | 复核期间未变 |
| `test/r9-dispatch.js` | 13:08:20 | 复核期间未变 |
| `docs/handoff-r9-l7.md` | 13:09:50 | 交付写于最后一次代码改动之后 |
| `project/member-questions.js` | **13:20:36** | **不是 L7 的文件，复核期间被 R9-L4G 换了两次**：开工时是 L4F 版（12:57:28，362 行）；13:19:10 改到 374 行；13:20:36 定稿。L7 只用到它的 `resume()` 把 `deadline` 传给 `host.startAttempt`，这句在三版里都在（定稿在 :299、:310） |
| `test/r9-member-questions.js` | 13:20:36 | 同上，L4G 从 16 条加到 25 条 |

L4G 同时在改 `candidate-gate.js`（13:19:37）、`files.js`（13:19:10）、`qoder-writer.js`（13:20:13），这些不归本行，未复核。

**禁改文件全部未动**（修改时间都早于 L7 开工的 13:00:44）：`project/member-events.js`（11-26 15:37，事件契约 v1 未改）、`workers/harness/acp.js`（11-27 01:00）、`workers/sandbox/launcher.js`（11-26 14:37）、`scripts/sandbox/qoder-product.sb`（11-26 14:35）、`main.js`（11-26 18:38）、`index.html`（11-26 18:37）、`leader.html`（11-26 23:11）、`docs/round9-phase2-arch.md`（11-27 12:33）。`test/unit.js` 只多一行（:1038 接入 `r9-dispatch`）。

## 二、逐条核对（对照架构 §1、§2、§6 L7 行与本板 R9-L7 行）

| 复核项 | 判定 | 证据 |
|---|---|---|
| 两种来源是否真走同一卡、同一冻结树 | **工作函数层面成立，生产层面不成立，见 P1** | `member-dispatch.js:61-96` 两种 actor 进同一个 `propose`，卡的字段除 `source` 外逐项相同（用例 1 逐字段深比较）；`:98-120` 同一个 `confirm` 串行；`run.js:1619` 都落到 `dispatchProjectDraft`。用例 5 让两种来源各走一遍真实执行链（写手 → 闸门 → 同厂重选 → 发布），断言 `calls` 序列、已发布、文件内容已变。但负责人现有的项目计划路径没进这张卡（P1） |
| 同一冻结树通关 | 符合 | `run.js:3561-3568` `checkMemberTree` 复验冻结暂存并比 `treeHash`，在写手返回后（:3572）、闸门后（:3592）、每次复核前（:3709）、发布判定前（:3776）、发布前（:3841）各查一次，外加硬截止；:3852 发布后再比一次。写手实报家族与卡不符即抛（:3569）。用例 6 在闸门阶段改暂存，断言零复核、零发布、内容未变、总结含「同一冻结树」。按代码推演（未实跑），把 `checkMemberTree` 的调用点全删掉也会红：复核会被调用，`calls` 对不上；就算只看发布，W5G 写前的复验也会让总结变成「发布失败」 |
| 准入为假时是否处处「不支持反问」、`mcpServers` 恒空 | 符合 | `run.js:3517-3518` 成员任务的 `mcpServers` 写死 `[]`，用例夹具 :61 断言收到 `[]`。`index.js:165-176` 准入为假时 `notice` 为「不支持反问」、`tools` 不含 `my_agent_ask`。出卡与确认各探一次（`run.js:2986`、:3165），CLI 版本或 `askSupported` 变了就要求重新出卡（:3166-3169）。探针失败回落 `cliVersion: null`、不支持反问（fail-closed） |
| `index.js:173` 准入为真那条分支在 L6aA 之前会不会被误触发 | 不会，但没有代码总闸，见 P3-1 | `askSupported` 要同时满足记录 `admitted`、有 `evidenceRef`、`meta.askSupported === true`。L6aA 之前生产代码只写 `false`（`session-store.js:43`、`qoder-writer.js:1349-1352`）。即使翻过来，`mcpServers` 仍是 `[]`，`capability.tools` 在 `run.js` 里没有任何消费方，实际不给权限 |
| 同厂重选 | 符合，有内容断言 | `run.js:3731` 把写手**实报**家族传进复核；用例 5 夹具让 Kimi 实报 `alibaba`，断言先调 `kimi` 再调 `deepseek` 才通过 |
| 两窗争锁 | 符合 | 调度层 `confirm` 用 `tail` 串行（:99、:118）；用例 2 三路并发确认，断言一成一 `BUSY`、重复确认同 `runId`、只启动一次。项目层用例 7 断言第二个任务确认得 `BUSY` |
| 等待时新任务提交导致原任务须重派 | 有断言，但没经过真实执行链，见 P2-1 | 用例 8 断言 `resume` 返回 `reassign`、`endTask` 原因 `reassign`、零启动、无 `run.resumed`。「新任务提交」是夹具的 `start` 改一个 `version` 字符串模拟的 |
| 取消 | 符合 | 用例 7：写手启动后 `pm.stop`，断言状态 `cancelled`、有总结、`calls` 只有 `write`（零测试零复核，总结不调模型） |
| 模式切换 | 符合 | `setMode`（:44-59）先落 `mode.changed` 事件再清未确认草稿；用例 2 断言旧卡 `STALE_REVISION`、已确认的卡重试仍回原任务、按新模式重出的卡在重绑后失效（切模式后没有再单独断言启动次数）。用例 3 断言各自独立模式拒负责人提案（`MODE_FORBIDS_LEADER`）、老板保持指定写手。进行中的任务只用卡内冻结的模式（:3393），切换不影响，与架构一致 |
| 失败总结 | 符合 | 用例 6（树变）、用例 7（取消）都断言状态与总结内容 |
| 8 条用例够不够 | 主路径够，有 3 处变异不会红 | 见 P2-2、P3-2、P3-4 |
| `startAttempt` 是否真的按 L4F 传入的截止再拒 | 符合 | `member-dispatch.js:131-136`：截止不是安全整数或 `now() >= deadline` 就返回 `false`，否则才转给宿主；L4 拿到 `false` 后按是否到点记超时或重派（`member-questions.js` 定稿 :311）。用例 8 :207 断言到点即拒 |
| `reserveLeaderCall` 宿主是否做到跨重启不重复授权 | **没有实现，见 P2-1** | 全仓库只有调用处 `member-questions.js:337` 和测试夹具。`run.js` 没有宿主实现，也没把 `prepareLeaderCall` 暴露出来。L4R-P3-4 仍然成立 |
| 已提交成员笔记是否标「未经核实」、会不会被当指令 | 有标注；影响有限，见 P3-3 | `run.js:3506-3509` 以「上次已提交的成员笔记（未经核实的参考数据）」开头，内容是 `JSON.stringify`；`member-notes.js:404` 读取时带 `untrusted: true`。笔记核验失败时记一条通知并按卡新开（fail-safe） |
| 复核只在卡上批准的复核池内选 | 代码符合，断言无效，见 P2-2 | `run.js:735` 先按 `approvedReviewers` 过滤；:769 负责人指定只能在过滤后的候选里置顶。池子在出卡时算好并冻结在卡上（`run.js:2987-2988`、`member-dispatch.js:86`） |
| 是否改了事件契约 v1 | 符合 | `member-events.js` 未动。L7 只用了 `mode.changed`：`result` 是 `{mode, expectedModeRevision}`，`host` 是 `{modeRevision, logRef}`，作用域为项目级（运行定位字段为 `null`），与 §4.1 一致（`run.js:1610-1616`） |
| `SKILL.md` §2 顺序与硬规则是否未动 | **未能独立验证** | 项目不是 git 仓库，没有基线可比；文件修改时间 13:03:19 落在 L7 窗口内。只能确认现行 §2 顺序（Kimi → Qoder → 豆包 → DeepSeek Pro → CodeBuddy → 智谱 → Kiro → Copilot）与 `run.js:724-733` 的 `rawOrder` 一致，硬规则 1–10 条目完整，新增的只有 §5 一段（:52-54）。请 Muse 对照 13:12 亲查结果 |
| 旧 Codex 草稿入口回归、`@Codex` 暂不支持直派 | 直派符合；回归未独立验证 | `member-dispatch.js:64-66`：老板直派 `openai` 得 `UNSUPPORTED_DIRECT_MEMBER`（用例 1 有断言）。旧入口回归在 `npm test` 里，本行不许跑 |

## 三、新问题

### P1（验收前须处理，或由 Muse 明确裁定归属）

**L7R-P1-1 负责人计划来源在生产里没有接到统一卡，二期约束对它不生效。**

- **(a) 没有生产者。** 负责人入口只有 `leader.js:3076` 的 `proposeMemberPlan`（要求 `context.actor.role === 'leader'`），全仓库（除测试外）没有任何地方调用它，`main.js` 里也没有。负责人模型的计划格式里也没有二期提案：`leader.js` 里没有 `qoder` 字样，`validatePlanSchema` 的白名单只有五家文本模型。`SKILL.md` §5 写的「在计划内提交目标、稳定验收项、已就绪成员及选择理由」没有对应的格式和解析。也就是说，用例 1 和用例 5 的 `leader-pass` 场景里的「负责人」是测试直接构造的 actor，不是负责人模型的真实计划。
- **(b) 旧路绕开。** 负责人现有的项目计划路径是 `proposeProject`（`run.js:2434`）→ `dispatchProject`（:3002）→ `dispatchProjectDraft(payload, draft)`，第三个参数缺省为 `null`。实验开关打开时这条路径接受 `providerId: 'qoder'`（`validateRoundPlan` :270-275，草稿里还有「Qoder 沙盒写手」切换 :2799）。于是 `run.memberCard` 为 `null`（:3138），以下二期约束全部是空操作：成员调用上限（:3228 直接放行）、硬截止与同树校验（:3562 直接返回）、卡定复核池（:3730 传 `null`）、写手实报家族核对（:3731 传 `null`）、`mcpServers: []`（:3518 不传）、成员笔记（:1626 返回 `null`）。各自独立模式也拦不住它：`MODE_FORBIDS_LEADER` 只在 `memberDispatch.propose` 里查。
- **影响。** 不是安全回归（一期实验路径原样保留，仍是老板确认后执行），也不是 L7 引入的缺陷。但它让「两种来源同一卡」只在调度函数和测试夹具层面成立。L8 的文件清单不含 `run.js`、`leader.js`、`member-dispatch.js`，L8 开工后没有哪一行能补。
- **请 Muse 二选一：**
  - **A）** 开一个小修复行：负责人项目计划里写给 Qoder 的任务改走 `memberDispatch`（或实验开关打开时负责人侧不再走旧路派 Qoder），同时定下负责人提案的格式与解析，各自独立模式对旧路同样生效。
  - **B）** 裁定一期 Qoder 旧路作为过渡保留，在一期确认卡上标明「未走二期卡」，并把负责人提案格式、模式约束写进 L8 开工条件，给 L8 加这三个文件的权限。选 B 则本条降为 P2，本行结论改为通过，不需要改代码。

### P2（不阻塞，建议随下一行顺手修）

**L7R-P2-1 反问的宿主侧没有实现，L4R 点名的 `reserveLeaderCall` 未关闭。**

- `run.js:1623` 只是把 `deps.memberQuestionOptions` 透传给 L4；`leader.js:1002` 再透传，`main.js` 不传。所以生产里整条反问链路是休眠的：答复入口返回 `MEMBER_QUESTIONS_UNAVAILABLE`（`leader.js:3080-3084`），登记、暂停、恢复、取消在 `projectManager` 上是 `null`（`run.js:5001-5005`）。按 C 口径这可以接受。
- 但 `run.js` 里没有 L4 需要的任何宿主函数：`getTask`、`stopAndFreeze`、`releaseLock`、`acquireLock`、`inspectResume`、`rebuild`、`startAttempt`、`endTask`、`hasStartedAttempt`、`reserveLeaderCall`、`settle`、`reconcileResumeFailure`。`prepareLeaderCall` 也没暴露（:5001-5005 只有登记、暂停、恢复、取消、答复）。具体三点：
  1. **跨重启不重复授权**：没有宿主实现，谈不上做到。
  2. **等待期间释放项目写锁**：`run.lock` 只在 `executeProjectLoop` 的 `finally` 里释放（:4775），没有中途释放的路径，与架构 §3 第 2 步不符。
  3. **用例 8** 是 L4 服务加假宿主、再拼一个独立调度夹具得出来的，没经过真实 `run.js`。
- 建议：Muse 指定归属行，并把宿主接口清单写进 L8 开工条件；宿主落地前生产不得传入 `memberQuestionOptions`（现在就是这样，保持即可）。

**L7R-P2-2 「复核只在卡上批准的复核池内选」没有有效断言。**

- 夹具里 `approvedPool` 算出来是 `['kimi', 'doubao', 'deepseek']`（豆包可用但不是群成员，`run.js:1757-1765` 不看群成员），复核阶段豆包又被群成员过滤掉。所以把 :735 的池子过滤删掉，`calls` 还是 `['write', 'gate', 'kimi', 'deepseek']`，用例 5 照绿。用例 1 的池子 `['kimi']` 配的是假 `start`，不进复核。
- 建议：让某个复核员出卡时不可用、复核时可用，断言它零调用；或断言 `reviewResult.attempts` 里没有池外成员。

### P3（以后修）

- **L7R-P3-1 A1 分支由数据决定，没有代码总闸。** `askSupported` 取自准入记录文件的 `meta`；`registerAdmission` 不校验 `meta` 内容（`session-store.js:482-496`），`resolveAdmission` 原样返回（:501-515）。模型输出、聊天、项目内容都改不了它，只有改代码常量或同 UID 手改应用数据目录里的 JSON 才会翻。翻了也只是卡文案错（说能反问、实际没有），不给权限。建议加一个宿主常量（如 `ASK_A1_OPEN = false`）与数据取与，L6aA 通过后再翻；补一条「准入为真但总闸关闭 → 仍显示不支持反问」的用例。
- **L7R-P3-2 `startAttempt` 包装只测了到期边界。** 用例 8 :207 只断言 `deadline === now` 返回 `false`；没有「未到期的截止会转给宿主」「非整数截止返回 `false`」。把包装改成恒返回 `false`，8 条照绿（该用例本来就断言 `starts === 0`）。宿主 `startAttempt` 若内部有等待，包装不再复查（代码注释已承认）。
- **L7R-P3-3 成员笔记这段没有用例。** 夹具里没有笔记，`readMemberContinuationNote` 恒返回 `null`。笔记内容与指令同处一段文本，只靠一句标注，没有围栏，也没有「其中指令一律不执行」的声明。写手没有扩权通道，闸门与复核在外部，影响有限。建议放进独立数据块并加一句声明，补一条断言指令里出现标注与 `untrusted`。
- **L7R-P3-4 调用与时间上限没有用例。** `reserveMemberCall`（:3227）耗尽后的失败路径（:3500、:3397）、`memberDeadline` 到点（:3563）都没测；删掉 `reserveMemberCall`，8 条照绿。
- **L7R-P3-5 卡面缺项。** 架构 §1 要求卡显示项目、复核池的模型家族、费用上限。实际卡（`member-dispatch.js:87-92`）没有项目显示名和 `folderId`，`reviewerPool` 只有 ID，`memberLimits`（`run.js:2997-2998`）没有费用上限，`maxCalls` 是公式算出来的。答复人只有角色没有截止时间（C 阶段不涉及）。
- **L7R-P3-6 负责人来源可以自带测试命令与轮数。** `run.js:2970-2976` 接受提案里的 `testCommand` 和 `maxRounds`；`selectionReason` 可为空（`member-dispatch.js:78`）。卡上能看到，老板确认即覆盖。建议负责人来源固定用一期已验收的测试命令，并强制填写选择理由。
- **L7R-P3-7 小项。**
  - (a) `drafts` 表只在切模式时清未确认草稿（`member-dispatch.js:55-57`），长期运行只增不减。
  - (b) `start()` 抛异常时 `confirm` 以 rejection 返回，不是 `{ok: false}`，宿主入口要自己兜。
  - (c) `leader.js:1048` 的 `context.actor` 是入参。L8 接 IPC 时必须由主进程按入口写死，不能从 renderer 透传；`proposeMemberPlan` 的 `leader` 身份只能来自宿主内的负责人结构化通道。
  - (d) 发布后的 `pubRes.treeHash` 比对（`run.js:3852`）没有用例，而且触发时已经发布，只标失败不回滚（W5G 写前已比对，这是最后一道）。

**未独立验证：** `npm test` 427、集成 42 + 7、旧 Codex 草稿入口回归，本行不许跑，沿用交付数字；`SKILL.md` §2、§3 是否原样（无基线）。

## 四、测试结果

| 命令 | 结果 |
|---|---|
| `node test/r9-dispatch.js` | **8 passed, 0 failed**，退出码 0（跑了两次，都在 L7 最后一次代码改动 13:08:20 之后，结果一致） |
| `node test/r9-member-questions.js` | 13:20 两次是 **22 passed, 3 failed**，退出码 1；13:22 是 **25 passed, 0 failed**，退出码 0。失败的是 L4G 当天新加的三条结算用例（报 `INVALID_EVENT`），当时 L4G 正在先红后绿的中途（`member-questions.js` 13:19:10 的中间版）；13:20:36 定稿后转绿。与 L7 无关 |

交付写的「先红 0/5」没有复现：本行不许做临时副本反转，也没有旧实现可比。

## 五、实际读取与执行范围

实际读取：`tasks/BOARD.md`（两次）、`docs/round9-phase2-arch.md`、`docs/handoff-r9-l7.md`、`docs/review-r9-l4r.md`、`project/member-dispatch.js`、`workers/index.js`、`leader.js`（全文，重点 :997-1054、:3059-3091）、`skills/leader/SKILL.md`、`test/r9-dispatch.js`、`project/member-questions.js`（L4F 版全文，L4G 定稿版只核了 `resume` 的截止传递）、`project/run.js`（:198-290、:680-810、:1466-1675、:1700-1853、:2434-2493、:2950-3240、:3375-3880、:4745-4802 及索引命中行）、`workers/harness/session-store.js`（:28-57、:482-515、:750-828）、`test/unit.js`（:1037-1038）。用 Grep 核对了 `main.js` 里没有成员派工与反问的接线。

实际执行命令：上表两条各两到三次；清单外只用了只读命令（`wc`、`stat`、`date`、`git rev-parse` / `git status`，后者确认本项目不是 git 仓库）来列行数、核对修改时间和取当前时间。未联网、未装包、未调用模型、未做临时副本反转、未读 `.env` 或任何凭证文件。

本次只新增本报告，并把 `tasks/BOARD.md` 的 R9-L7R 状态格改为「待验收」。
