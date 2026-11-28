# R10-FR · R10-F 只读复核报告

> **依赖状态说明**：R10-F 已初验通过，当前在 `tasks/BOARD.md` 中为 `待验收`。Muse 于 2026-11-28 16:20 确认「F 处于待验收即可复核」，因此本行满足复核前置条件。本报告基于复核时点文件，SHA-256 见第八节；未修改 R10-F 状态。

## 起因

R10-F（Gemini 编写）交付「各自独立候选 + 敏感操作确认」，并顺带修复 R10-EFR 的 P3-1–P3-4。本行按 `tasks/BOARD.md` R10-FR 要求，对照 R10-F 行①–③、`docs/round10-leader-autonomy-arch.md` 与 `docs/handoff-r10-f.md` 做只读复核：逐项判断实现是否成立，重点检查落选副本隔离、普通写手与 Qoder 未批零写入、两窗异选、过期批准、篡改树和二次发布，并只实跑行内指定的四条测试。

## 改了什么

- 新增 `docs/review-r10-fr.md`（本报告）：逐项判定、P0–P3 问题、四条指定测试实跑计数、交付与冻结文件 SHA-256 核对。
- 修改 `tasks/BOARD.md`：仅将 `R10-FR` 行状态格由 `可做` 改为 `待验收`。
- 未修改任何生产代码或测试文件；未运行 git；未读取 `.env` 或凭证；未发起真实模型、余额或网络调用。

## 总结论

- **P0：无；P1：1 条；P2：2 条；P3：无新增。**
- 独立候选的核心闭环成立：同基线独立副本、单写手排队、分别冻结、唯一选定、落选销毁、仅选中树测试/复核/发布、证据绑树、防双窗异选/篡改/基线变动/二次发布均有代码与运行时证据。
- 普通写手与 Qoder 的删除/移动确认前零真实写入成立；R10-EFR 的 P3-1–P3-4 全部成立。
- 但发现 **P1-1 独立候选未执行卡内 `allowedPaths` 写范围**，以及 **P2-1 普通写手确认卡有效期未进入发布回执、P2-2 独立候选新增依赖证据被硬编码清空**。因此不建议 Muse 直接验收通过，至少先修 P1-1。
- 四条指定测试全绿：`r10-alternatives 9/0`、`r10-select 24/0`、`r10-budget 17/0`、`r9-isolation 1/0`。这些测试未覆盖下述三条静态缺口。

---

## 一、R10-F 行①：各自独立模式

**判定：核心机制成立；另有 P1-1 写范围缺口。**

| 要求 | 判定 | 行号与证据 |
| --- | --- | --- |
| 老板点 N；卡面列 N、单份基准、各份估算、合计与「同规格约 N 倍额度」 | **成立** | `project/leader-budget.js:2301-2418` 校验 1–16 名唯一成员并计算逐份/合计；`:2424-2514` 生成冻结 v2 卡。`project/run.js:5496-5505` 拒绝负责人，`:5509-5512` 要求独立模式。用例 `test/r10-alternatives.js:81-157` 断言 3 人、单份 2 次、比较与复核 2 次、合计 8 次及 N 倍提示。 |
| 同一基线各自副本、只看本份输入；单写手排队生成并分别冻结 | **成立** | `project/run.js:5901-6021` 在串行循环中逐份复制基线、执行、冻结并清理可写副本；`:5925-5932` 每份使用独立 `isoBinding`。用例 `test/r10-alternatives.js:159-329` 断言最大并发 1、第二份看不到第一份标记、选前真实目录不变。 |
| 老板按候选 ID 选唯一一份；只有选中树进最终测试/异厂复核/发布 | **成立** | 选择入口 `project/run.js:5759-5850`；选中后测试 `:6080-6118`、复核 `:6122-6167`、发布 `:6233-6281` 均使用 `selected` 与同一 `selectedTreeRef`。`:6233-6238` 在发布前再次检查只发布一次及测试/复核树一致。 |
| 证据绑定选中树散列 | **成立** | `alternative.selected` 记录选中树 `:5817-5825`；测试事件 `:6082-6117`、复核事件 `:6151-6166`、发布事件 `:6240-6280` 均引用 `selected.treeHash`。用例 `test/r10-alternatives.js:308-324` 逐类事件核对树散列。 |
| 落选副本作废、互不摘取、落选标记绝不入项目 | **成立** | `project/run.js:5826-5833` 将未选候选标为 `discarded` 并清理其暂存；`:6310-6313` 最终清理全部布局。发布仅消费 `selected.frozen`（`:6250-6256`）。用例 `test/r10-alternatives.js:296-306` 断言落选暂存消失、落选文件和标记未进项目、复核材料不含落选标记。 |
| 两窗各选一份只准一次发布；同键同文幂等、异文冲突 | **成立** | `project/run.js:5774-5790` 在同步状态检查中处理重复请求、异文冲突和已选拒绝，候选冻结复验在 `:5792-5799`；发布前 `:6233-6238` 再卡 `published`。用例 `test/r10-alternatives.js:331-424` 并发双选仅 1 成功、同键重试幂等、异文 `REQUEST_CONFLICT`、发布计数 1。 |
| 过期批准、篡改树、基线变动停下重验；不借其它候选绿灯 | **成立（独立候选主路径）** | `project/run.js:5771-5799` 选择前查期限和冻结树；`:6058-6070` 统一复核期限、冻结树和真实基线，并在测试、复核、发布前后调用（`:6072`、`:6120`、`:6169`、`:6233`）。发布器另在 `workers/qoder-writer.js:899-945` 校验批准树、基线、期限和敏感项。用例 `test/r10-alternatives.js:426-727` 覆盖两类过期、篡改、基线变动、候选树不匹配及中断回滚。 |
| 卡内相对写范围必须约束实际候选 diff | **不成立，见 P1-1** | `project/run.js:5571` 把 `allowedPaths` 写入卡，但独立执行与冻结闸门没有消费它；普通写手路径则有明确越界检查（`:8213-8222`）。 |

## 二、R10-F 行②：敏感操作确认

**判定：删除/移动识别、绑树和未批零写入成立；有效期与依赖证据存在 P2 缺口。**

| 要求 | 判定 | 行号与证据 |
| --- | --- | --- |
| 按实际差异给删除及移动双方出卡，绑定前置哈希与候选树 | **成立** | `project/candidate-gate.js:426-475` 识别纯删除与同哈希移动双方；`:974-1065` 卡片展示双方路径、前置哈希和候选树；`:1201-1223` 生成删除/移动原因，`:1293-1330` 输出结构化字段。发布复验 `workers/qoder-writer.js:899-945` 逐项核对删除/移动前置哈希、移动后置哈希和候选树。 |
| 普通写手确认前对真实目录零副作用 | **成立** | `project/run.js:7915-7942` 在隔离副本执行；`:8151-8164` 越界即停；`:8584-8685` 冻结并评估候选；`:8856-8921` 先等确认再调用发布器。用例 `test/r10-alternatives.js:802-897` 对拒绝和批准两种决定均断言暂停时真实目录（含 `PROJECT.md`）与基线一致。 |
| Qoder 路径未批删除/移动零写入 | **成立** | Qoder 主路径在 `project/run.js:7696-7753` 先等待确认，`:7768-7785` 才构造批准回执并发布。`workers/qoder-writer.js:958-1009` 在任何写入前完成冻结、绑定、基线、diff 和批准复验。用例 `test/r10-alternatives.js:898-975` 断言缺批准、错误前置哈希、过期批准均零写入。 |
| 目录外访问停止等老板另选绑定；推送不可执行 | **成立** | 普通隔离路径 `project/run.js:8151-8164`、冻结异常 `:8594-8605` 均停止；`resolveAction` 在 `:9394-9399` 对目录外批准返回 `CANNOT_EXPAND_ROOT`。用例 `test/r10-alternatives.js:977-1085` 覆盖符号链接逃逸、`.git` 受保护路径与 `gitPush` 能力拒绝。 |
| 敏感操作批准在卡面期限后才可拒绝/不可发布 | **不成立（普通写手主路径），见 P2-1** | 卡面虽有 `expiresAt`（`project/run.js:8873`），通用审批入口 `:9370-9429` 不检查它，普通路径构造的 `ownerApproval`（`:8902-8908`）也没有带入期限。 |
| 选中候选的新增依赖进入复核与发布证据 | **不成立，见 P2-2** | 独立复核和发布记录分别硬编码 `addedDependencies: []`（`project/run.js:6129`、`:6288`），覆盖了闸门已计算的信息。 |

## 三、R10-F 行③：R10-EFR P3-1–P3-4

**判定：四项全部成立。**

| 项 | 判定 | 行号与证据 |
| --- | --- | --- |
| **P3-1** 次轮传入未达成验收项作覆盖基准 | **成立** | `project/run.js:7093-7099` 生成并传入 `requiredAcceptanceIds`；`project/member-dispatch.js:72-76` 以其检查覆盖。运行时测试 `test/r10-select.js:551-579` 断言遗漏 A2 时返回 `ACCEPTANCE_COVERAGE_LOST` 且次轮写任务零执行。 |
| **P3-2** 轮内修订驳回写审计事件并在折叠区可见 | **成立** | `project/run.js:6832-6875` 写 `rejectedPlanChanges`、日志和 v2 `effect.resolved`；各程序驳回分支在 `:6897-6931` 调用；`:4143-4149` 透出至折叠区。测试 `test/r10-select.js:580-612` 同时核对日志、折叠区和 v2 事件。 |
| **P3-3** 补次轮/轮内偏离无理由与卡外免费模型差额卡用例 | **成立** | `test/r10-select.js:613-648` 覆盖次轮与轮内 `DEVIATION_REASON_REQUIRED` 且零调用；`:649-668` 覆盖卡外免费模型出 `plan_delta`、零调用。 |
| **P3-4** 合并次轮冗余 `INELIGIBLE_SELECTION` 判断 | **成立** | `project/run.js:7077-7086` 使用单一 `canPromptReviewerDelta` 判断，随后统一处理其余选人拒绝，无旧双重分支。 |

---

## 四、三项重点核查结论

1. **落选副本任何文件/标记能否进项目：未发现路径。** 选择后仅 `selected.frozen` 进入测试、复核和发布；落选暂存被销毁，专项测试同时检查文件内容、复核输入和事件树引用。
2. **未批删除/移动是否对真实目录零副作用：普通写手与 Qoder 均成立。** 两条路径都先隔离冻结、测试和复核，再在真实目录发布前等待批准；缺批准、错误哈希和越界均在写入前停止。
3. **两窗异选/过期批准/篡改树能否发布第二次或借用其它候选绿灯：独立候选主路径未发现绕过。** 双选同步单选、发布前 `published` 复查、期限/基线/冻结树反复核验均有效。普通写手的卡面期限问题另记 P2-1，不涉及二次发布或借用其它候选绿灯。

## 五、P0–P3 分级问题清单

### P0

无。

### P1

#### P1-1 · 独立候选没有执行确认卡的 `allowedPaths`，卡外文件可被选中并发布

- **位置**：`project/run.js:5571`、`:5925-5952`、`:5977-5982`；对照普通路径 `:8213-8222`。
- **证据**：提案把 `payload.allowedPaths` 写入 `scopePolicy.paths`，但独立执行给写手的任务只有目标、验收、测试命令、模型和强度，没有 `writeScope`；冻结后的 `evaluateCandidate` 也未接收批准路径。全文件对 `allowedPaths` 的读取没有进入独立候选 diff 校验。
- **影响**：例如老板只批准 `src/`，候选仍可修改 `docs/`、根目录脚本或其它卡外文件；只要通用安全闸门、测试和复核通过，这些改动会随选中树发布。项目根目录和删除/移动硬门禁仍在，但「只写老板批准的相对路径」被绕过。
- **测试缺口**：`test/r10-alternatives.js` 没有独立模式 `allowedPaths` 越界用例。
- **建议**：从已批准卡快照读取 `scopePolicy.paths`，在执行和冻结后按实际 diff 逐文件调用 `isWithinWriteScope`；越界即停止且真实目录零写入。补「只批 `src/`，候选改根目录文件，拒绝发布」的运行时用例。

### P2

#### P2-1 · 普通写手敏感操作卡的 `expiresAt` 未进入审批与发布回执

- **位置**：`project/run.js:8873`、`:8902-8908`、`:9370-9429`；`workers/qoder-writer.js:905-907`。
- **证据**：普通路径卡面设置 30 分钟 `expiresAt`，但 `resolveAction` 只核对 run/round/request/revision，不核对期限；批准后构造的 `ownerApproval` 不含 `expiresAt`。发布器只在期限是有限数值时检查，因此该路径不会过期。`isRunAlive`（`project/run.js:6648-6655`）也不承担时间检查。Qoder 无 `memberDeadline` 的分支在 `:7720`、`:7772` 分别重新计算时间，而非沿用同一卡面期限。
- **影响**：普通写手删除/移动确认在卡面期限之后仍可被接受并发布，和展示的期限契约不一致。独立候选主路径另有 `run.deadlineMs` 检查，不受此问题影响。
- **建议**：审批时拒绝 `now >= act.expiresAt` 的批准，并把该动作的原始期限逐字传入 `ownerApproval`，不要重新签发 30 分钟。补普通写手与 Qoder 主路径的假时钟用例，断言过期批准零写入。

#### P2-2 · 独立候选把新增依赖清单硬编码为空，复核与发布证据缺信息

- **位置**：`project/run.js:5885`、`:6125-6130`、`:6283-6289`；`project/candidate-gate.js:1174-1185`。
- **证据**：闸门已计算 `dependencyChanges`，但独立复核显式传 `addedDependencies: []`。`runIndependentReview` 在 `project/run.js:1302-1306` 会优先采用这个显式空数组，不再从 diff 回退；发布后的 `resolvePublishedDiff` 又收到空数组，`roundRecord.addedDependencies` 也始终为空。
- **影响**：依赖变更仍会触发 `needs-owner`，且 package/lock diff 仍可见，所以不是直接发布绕过；但最终异厂复核缺少结构化新增依赖清单，运行记录及由记录生成的摘要也会漏报新增依赖，证据不完整。
- **建议**：复用普通路径 `project/run.js:8661-8670` 的映射，将闸门新增依赖传给复核、`roundRecord` 和 `resolvePublishedDiff`，并补独立候选新增依赖的复核输入与归档断言。

### P3

无新增。

## 六、四条指定测试实跑结果

仅运行 R10-FR 行指定的四条，所有直跑均显式预加载隔离；未运行 `npm test`、集成套件或变异脚本。

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node -r ./test/_isolate-env.js test/r10-alternatives.js` | `9 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-select.js` | `24 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r9-isolation.js` | `1 passed, 0 failed` | `0` |

补充核对：`test/r10-alternatives.js:3` 有直跑隔离、`:1090-1099` 有 `require.main` 和计数；已登记 `test/unit.js:1058` 与 `test/r9-isolation.js:10`。`r9-isolation` 的实际输出确认其内部登记条目全部通过且真实 `.env` 零读取。

## 七、交付其余自述核对

- **变异测试**：交付列 6 条，命令均带 `-r ./test/_isolate-env.js`，方式是在测试进程内替换 `Module.prototype._compile` 的源码字符串，不写生产文件；本行按要求未重跑变异。
- **全量结果**：交付自述 `npm test 594 passed, 0 failed`、集成 `43 passed, 0 failed, 7 skipped`，因行内明确「只跑四条」，本次未独立复跑，不能据此增加新的全绿结论。
- **开关**：独立候选三个入口分别在 `project/run.js:5497-5499`、`:5629-5631`、`:5760-5762` 拒绝开关关闭；普通写手隔离条件在 `:7915`。专项 `test/r10-alternatives.js:1064-1085` 覆盖独立入口关闭行为。

## 八、SHA-256 与冻结文件核对

以下均为本地实算，**全部与 `docs/handoff-r10-f.md` 一致**。

| 文件 | SHA-256 | 结论 |
| --- | --- | --- |
| `project/run.js` | `1878d6253e8a180ab47b28265589d61595cf97b9565a906390daa0ed99de16a7` | 一致 |
| `project/candidate-gate.js` | `8a5510ee8ed2f57ca3876c81ad84de86b95d136b3354e2e6c176210a0d356e73` | 一致 |
| `workers/qoder-writer.js` | `73e3bb5fe8514bdc12b07602983e484471a01273bdea5d3ed2211086a025f2f4` | 一致 |
| `project/snapshot.js` | `e6db15a6c862c7ee53597e3ca8beb275e940f3e9b1516ff3a05b93cf644a27a0` | 一致 |
| `project/member-dispatch.js` | `75b6a68955e435e086def452a8201211ffad2cf2f65e085ff462340913a31c6b` | 一致 |
| `project/leader-budget.js` | `10db05118b08572575bbf7cf1875475e28f6b8c6e39a2d169f285de0b71965bb` | 一致 |
| `test/r10-alternatives.js` | `e6a8cb665d36cc1ed058bd589151a0195416020357abd5916959447525b893be` | 一致 |
| `test/r10-select.js` | `98340385129489fe5a91830f9bf39a54543c40ff34f44ad266db5b85074e0d96` | 一致 |
| `test/unit.js` | `a944fee2e16c5ac1d337ff89a212b17719a8eb4ee217eb41a7397a7789ef7828` | 一致 |
| `test/r9-isolation.js` | `a551eea99c0dfc3781337b3b2d473a1026a855382d0e6ac39967704af0ee4e3b` | 一致 |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 冻结未改 |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 冻结未改 |
| `leader.html` | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` | 禁动未改 |
| `main.js` | `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d` | 禁动未改 |
| `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 冻结未改 |

## 验收建议

- 核心安全链路与四项 P3 修复成立，四条指定测试全绿，交付散列及冻结文件一致。
- **建议暂缓通过 R10-F**：先修 P1-1 的独立候选写范围绕过，并补越界运行时回归；P2-1、P2-2 建议同轮收口。修复后再复跑 `r10-alternatives`、`r10-select`、`r10-budget`、`r9-isolation`。
