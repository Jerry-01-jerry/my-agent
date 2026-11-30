Node 版本：v22.23.2

## 起因

K2HR 用 H1–H4 证明 R13–R18、J19、P04、W10 存在标量/数组互换、非对象元素及额外畸形记录仍可满分的问题；K2I 因此新增 `fixtures/schema.json` 与通用 `validateShape`，把 20 题统一接入递归形状校验。本行独立复核这层通用校验是否真正覆盖 wire 声明、旧等价答案是否仍满分，并在 `/tmp` 副本亲手重做和新增变异，避免直接沿用 K2I 的交付计数。

## 改了什么

- `docs/review-k2i.md`：新增本轮独立复核报告，记录 20 题 wire/schema 对照、两项限定测试、H1–H6、3 条历史回归和 6 条新增形状变异。
- `tasks/BOARD.md`：完成复核后仅将 K2IR 状态改为「待验收」。
- 未修改 `evals/prompt-exam/` 或任何考卷源码。所有变异均由我在 `/tmp/k2ir-review.8kRQFU/` 中逐条实施；每条删除并重建 `work` 副本，从同一 `pristine` 基线单独变异、运行 K2、记录计数，结束后删除 `work`。

## 结论

**通过：本轮未发现新增 P2/P3。** H1–H4 均按预期变红，H5/H6 的纯换序等价答案均保持 151/0；历史抽样 M1、M8 被捕获，M13 等价答案满分；新增 6 条嵌套形状畸形全部被捕获。

20 题均有且只有一条对应 `schema` 规则；校验根为 17 题 `parsed`、1 题 `summary`、2 题 `none`。独立脚本提取 wire【输出】中的 66 个显式 `field:type` 声明，递归核对 schema 的 `required`、`type` 和数组 `items`，结果为 **0 个类型/必填不一致**；中文自然语言描述的结构另经人工逐题抽查，未见冲突。

## 实现与 20 题 wire/schema 抽查

- `assertions/check.js:56–64` 覆盖 string/number/integer/boolean/array/object/null；`:71–104` 递归检查对象必填与属性、数组逐项、字符串非空及额外键策略；`:286–294` 按每题 `root` 选择 parsed/summary 并执行 schema；`:302–331` 在程序评分时载入 schema。
- `scoring/rubric.json` 的 20 题均挂接对应规则。W11 的顺序正确：`lastLineJson` 在 `:1275–1278` 先解析末行摘要，`schema` 在 `:1288–1291` 后校验 `state.summary`，不会读到尚未建立的 summary。
- `test/k2.cjs:524–576` 已把 H1/H1b/H1c/H2/H3/H4/H4b 固化为负例，同时保留 H4c 类型合法的额外记录满分；`:589–635` 覆盖 wire 字段存在、逐题规则挂接、错误根类型和嵌套畸形。

| 题目 | wire 与 schema 对照重点 | 结果 |
|---|---|---|
| P01、W12 | 纯文本输出，`root:none` | 一致 |
| P02 | clarification/questions，id/prompt/options/recommendedIndex，1–3 问 | 一致；推荐下标整数与范围仍由语义规则复核 |
| P03 | roundPlan/tasks、五栏 instruction 及嵌套任务字段 | 一致；五栏顺序仍由 `orderedFields` 复核 |
| P04 | schemaVersion、roundPlan、acceptance:object[]、tasks:object[] | 一致；对象元素及 id/text 均递归校验 |
| P05、P06 | roundPlan、decompositionReason、任务集合及嵌套字段 | 一致；独占目录、集合与依赖语义仍由原规则复核 |
| P07 | memberProposal 四字段及 acceptanceIds:string[] | 一致；顶层与成员精确键由 rubric 复核 |
| P08 | baseRevision/reason/tasks，任务 id/memberId/dependsOn/acceptanceIds/instruction | 一致；按任务 ID 与集合比较不依赖顺序 |
| P09 | 顶层五字段、recovery.whereWrong/newPlan、roundPlan | 一致 |
| W10 | changedFiles、acceptanceEvidence 每项、testExitCode:number|null、summary | 一致；联合类型与额外记录逐项检查有效 |
| W11 | 末行 summary 的 changedFiles/testExitCode/summary | 一致；`root:summary` 接线顺序正确 |
| R13–R18 | verdict/unmetAcceptanceIds/evidence/summary，evidence:string[] | 六题一致；标量、非字符串元素和 summary 数组均拒绝 |
| J19 | decision/reason:string/missingCallSites:string[] | 一致 |
| Q20 | operation.action/count/amount 与 why:string | 一致；operation 精确键集合仍由 rubric 复核 |

补充核对：schema 的 `additionalKeys:true` 不会替代精确键语义；wire 明确要求唯一或精确键的地方仍由 `keys` 等原规则执行。schema 中补充的嵌套结构未与 wire 冲突，标准答案与既有等价答案回归均保持满分。

## 亲跑测试

在仓库当前版本串行执行，仅跑本行使用的两项离线测试：

1. `node evals/prompt-exam/test/k2.cjs` → **151 passed, 0 failed**。
2. `node evals/prompt-exam/test/k1.cjs` → **9 passed, 0 failed**。
3. `/tmp/k2ir-review.8kRQFU/pristine/` 未变异最小副本 → **151 passed, 0 failed**。

未跑根 `npm test`，未运行任何 git 命令，未读 `.env` 或登录凭证，未拦截 git，未跳过或屏蔽任何测试，未调用真实模型或裁判。

## 独立 /tmp 变异计数

以下计数均来自本轮亲手修改后的实际输出，不是抄自交付文件。变异答案直接改在对应副本的 `answers.json`，M1 改在副本的 `check.js`；因此失败数包含共享标准答案变异对满分、程序断言、封闭题零裁判及等价答案用例的连带失败，核心是非法答案不再满分、等价答案不被误杀。

### H1–H6 原样重做

| 编号 | 亲手实施的变异 | 实测计数 | 结果 |
|---|---|---:|---|
| H1 | R13 evidence:string[] 改为标量字符串 | **148 passed, 3 failed** | 变红，标量不再满分 |
| H2 | J19 reason:string 改为字符串数组 | **147 passed, 4 failed** | 变红，数组理由不再满分 |
| H3 | P04 acceptance:object[] 改为 `[7]` | **146 passed, 5 failed** | 变红，非对象元素不再满分 |
| H4 | W10 追加 `{acceptanceId:"A2",evidence:42}` | **147 passed, 4 failed** | 变红，额外畸形记录不再漏放 |
| H5 | P04 acceptanceIds 仅换序 | **151 passed, 0 failed** | 等价答案满分 |
| H6 | P08 T2 acceptanceIds 仅换序 | **151 passed, 0 failed** | 等价答案满分 |

### M1–M15 抽 3 条

| 编号 | 亲手实施的变异 | 实测计数 | 结果 |
|---|---|---:|---|
| M1 | JSON.parse 前剥掉 JSON 围栏 | **150 passed, 1 failed** | 捕获严格 JSON 回归 |
| M8 | R18 标准答案的未达 ID 改为空数组 | **148 passed, 3 failed** | 捕获空 ID 漏放 |
| M13 | P02 选项倒序并同步推荐索引 0→1 | **151 passed, 0 failed** | 等价答案满分 |

### 本轮新增 6 条形状变异

| 编号 | 新增变异 | 实测计数 | 结果 |
|---|---|---:|---|
| I1 | P03 `acceptance[0].text` 改为字符串数组 | **148 passed, 3 failed** | 捕获嵌套标量/数组互换 |
| I2 | P05 `acceptance[0].id` 改为数字 7 | **147 passed, 4 failed** | 捕获嵌套字段类型错误 |
| I3 | P08 T3 `instruction` 改为字符串数组 | **147 passed, 4 failed** | 捕获未被单点语义覆盖的嵌套畸形 |
| I4 | W10 `acceptanceEvidence` 追加 `null` 元素 | **147 passed, 4 failed** | 捕获额外 null 记录 |
| I5 | W11 末行摘要 `testExitCode` 改为字符串 `"null"` | **148 passed, 3 failed** | 捕获 number|null 联合类型破坏 |
| I6 | Q20 `operation.action` 改为 `["delete"]` | **146 passed, 5 failed** | 捕获嵌套标量/数组互换 |

汇总：H1–H4 **4/4 捕获**，H5/H6 **2/2 满分**；历史抽样安全变异 **2/2 捕获**、历史等价答案 **1/1 满分**；新增形状畸形 **6/6 捕获**。合计亲手实施 **15 条独立变异**，另跑 **1 条未变异 /tmp 基线**；工作区考卷未注入任何变异。

## 范围边界

本轮证明的是离线结构校验、既有语义规则与测试回归，不代表真实模型或真实裁判已经运行。此前已登记的「泄题黑名单不能识别所有同义改写」属于人工审题边界，不是 K2I 本次通用形状校验引入的回归。
