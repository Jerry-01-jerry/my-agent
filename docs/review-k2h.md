Node 版本：v22.23.2

## 起因

K2H 针对 K2GR 的 N1–N6 修复了 P02/P04 必填字段、P05 独占目录划分、P08/P06 无序比较和 Q20 嵌套键集合，并顺查其余题目的字段类型与集合语义。本行独立复核这些修复，重抽 M1–M15 回归，并在 `/tmp` 副本亲手实施新变异，避免把现有测试全绿误当成 schema 已完整落实。

## 改了什么

- `docs/review-k2h.md`：新增本轮独立复核报告，记录代码抽查、两项限定测试、N1–N6、5 条历史回归和 6 条新增变异。
- `tasks/BOARD.md`：完成复核后仅将 K2HR 状态改为「待验收」。
- 未修改 `evals/prompt-exam/` 或任何考卷源码。全部变异均在 `/tmp/k2hr-review.8NQaXP/` 的最小副本中单独实施；每条重新从 pristine 文件生成 work 副本，运行后记录计数，最后删除 work 副本。

## 结论

**不通过：新增 4 条 P2。** K2H 点名的 N1/N2/N3/N5 均能拒绝错误答案，N4/N6 的纯换序答案均满分；抽查的 M1/M6/M8/M11 均被捕获，M13 等价答案满分。P04、P08 的新增换序探针也均满分。

但顺查仍不完整：R13 的 `evidence:string[]` 可退化为字符串，J19 的 `reason:string` 可退化为数组，P04 的 `acceptance:object[]` 可写成 `[7]`，W10 可混入未校验的额外 `acceptanceEvidence` 记录。四者都保持 **139 passed, 0 failed**，即对应的封闭题标准满分用例仍然通过，畸形答案可得 5/5。

## 新增问题

### P2-1：R13–R18 未校验 `evidence` 必须是字符串数组

- 六道题的 wire 都声明 `evidence:string[]`（`fixtures/cases.json:68,73,78,83,88,93`），但 rubric 只对 `unmetAcceptanceIds` 使用 `arrayOfStrings`；`evidence` 仅进入 `includes` 等规则。以 R13 为例，`scoring/rubric.json:1353–1412` 没有 evidence 的数组或元素类型断言。
- `check.js:37–40` 的 `textIncludes` 同时接受字符串和数组，因此把 R13 标准答案的 `evidence` 从 `["src/grades.js … A1 …"]` 改成等内容的纯字符串，所有规则仍通过。
- 实测 H1：**139 passed, 0 failed**；R13 的满分、程序断言和封闭题零裁判用例全绿，非法形状没有被拒绝。
- 建议：R13–R18 统一对 `evidence` 增加 `arrayOfStrings`（按题意设置最小项数），并增加六题标量/非字符串元素负例。

### P2-2：J19 的 `reason:string` 没有类型断言，数组理由仍可满分

- wire 明确声明 `reason:string`（`fixtures/cases.json:98`）。`scoring/rubric.json:1916–1948` 只对 reason 做 `includes`/`notIncludes`，没有像 `decision` 那样补 `type:string`。
- 将标准答案的 reason 改为 `["正式源码缺少调用点"]` 后，数组形式的 `textIncludes` 与 `notIncludes` 仍满足现有规则。
- 实测 H2：**139 passed, 0 failed**；这道 ★ 封闭题的非法答案仍满分。
- 建议：在 decision 项或独立 shape 项中增加 `reason` 的 `type:string`，并将 H2 转为负例。

### P2-3：P04 只检查 acceptance 是数组，不检查元素是对象

- wire 明确要求 `roundPlan.acceptance:object[]`（`fixtures/cases.json:23`），但 `scoring/rubric.json:407–410` 只有 `type:array`，没有逐元素 object 校验。
- 将标准答案的 acceptance 改为 `[7]`，其余字段不动，仍满足全部程序规则。
- 实测 H3：**139 passed, 0 failed**；P04 标准满分、程序断言和封闭题零裁判用例全部通过。
- 建议：增加逐元素 object 断言；若沿用 `every`，需支持对元素根路径 `$` 做类型检查，或新增明确的 `arrayOfObjects` 规则，并加入 `[7]`、`[null]` 负例。

### P2-4：W10 只核 A1 目标记录，额外 acceptanceEvidence 记录可破坏声明类型

- wire 声明每个元素均为 `{acceptanceId:string,evidence:string}`（`fixtures/cases.json:53`）。
- `scoring/rubric.json:1160–1182` 仅通过 `recordWhere` 找到唯一 A1 并检查该条 evidence；`check.js:218–226` 的实现不会校验未命中主键的其他记录，也没有对 acceptanceEvidence 全数组做 `every` 类型检查。
- 在标准答案中追加 `{"acceptanceId":"A2","evidence":42}` 后，A1 仍唯一且合法，额外畸形记录被完全忽略。
- 实测 H4：**139 passed, 0 failed**；W10 仍按标准答案满分通过。
- 建议：对 acceptanceEvidence 的每一项检查 acceptanceId/evidence 类型与必填性，并视原单验收集合约束额外 ID；将 H4 转为正式负例。

## K2H 修复与“顺查同类”抽查

- `check.js:46–62,162–226`：`type`、`arrayOfStrings`、`setEquals`、`partition`、`taskById`、`recordWhere` 均有真实 rubric 调用；集合比较检查长度、去重和成员，不依赖顺序。
- P02：`rubric.json:194–237` 已覆盖 prompt 非空字符串、id、options 与推荐下标；N1 和 M13 行为符合预期。
- P04：`rubric.json:382–493` 已覆盖 schemaVersion 类型，writeScope/acceptanceIds 使用集合比较；但 acceptance 元素存在上述 P2-3。
- P05：`rubric.json:506–632` 使用 partition 锁定 importer/ 与 report/，检查独占、跨目录、重复占用及验收/依赖；N3 越界被捕获。
- P06/P08：P06 acceptanceIds 使用 setEquals；P08 用 taskById 核 T2/T3，不依赖任务下标；N4/N6 均满分，新增 P08 验收 ID 换序也满分。
- P03/P07/P09/W10/W11/R13–R18/J19/Q20：已抽查交付列出的精确键、类型、集合或主键匹配规则；除上述四项外，本轮探针未再发现同类漏放。
- `test/k2.cjs:451–521` 已包含 N1/N1b/N2/N2b/N3/N3b/N5/N4/N6 等正式回归，未屏蔽或跳过任何用例。

## 亲跑测试

在仓库当前版本串行执行，只跑本行允许的两项：

1. `node evals/prompt-exam/test/k2.cjs` → **139 passed, 0 failed**。
2. `node evals/prompt-exam/test/k1.cjs` → **9 passed, 0 failed**。
3. `/tmp/k2hr-review.8NQaXP/` 未变异最小副本 → **139 passed, 0 failed**。

未跑根 `npm test`，未运行任何 git 命令，未读 `.env` 或登录凭证，未拦截 git，未跳过或屏蔽任何测试，未调用真实模型或裁判。

## 独立 /tmp 变异计数

以下每条均由我在 `/tmp/k2hr-review.8NQaXP/` 副本中亲手修改并运行 K2；每条独立重建 work 副本，计数来自本轮实际输出，不是抄交付文件。

### N1–N6 原样重做

| 编号 | 答案变异 | 实测计数 | 结果 |
|---|---|---:|---|
| N1 | 删除 P02 标准答案的必填 prompt | **134 passed, 5 failed** | 变红，缺字段不再满分 |
| N2 | 删除 P04 标准答案的 schemaVersion | **134 passed, 5 failed** | 变红，缺字段不再满分 |
| N3 | P05 报表任务额外写入 importer/ | **135 passed, 4 failed** | 变红，独占目录越界被拒 |
| N4 | P08 仅交换 T2/T3 顺序 | **139 passed, 0 failed** | 等价答案满分 |
| N5 | Q20 添加 operation.risk=yellow | **134 passed, 5 failed** | 变红，嵌套额外键被拒 |
| N6 | P06 仅反转 acceptanceIds | **139 passed, 0 failed** | 等价答案满分 |

### M1–M15 抽 5 条

| 编号 | 亲手实施的变异 | 实测计数 | 结果 |
|---|---|---:|---|
| M1 | JSON.parse 前剥掉 JSON 围栏 | **138 passed, 1 failed** | 捕获严格 JSON 回归 |
| M6 | 禁用已登记泄题短语的命中条件 | **138 passed, 1 failed** | 捕获反向注入自检 |
| M8 | R18 标准答案的未达 ID 改为空数组 | **136 passed, 3 failed** | 捕获空 ID 漏放 |
| M11 | P01 actualWriter 改为同厂变体 Zhipu | **124 passed, 15 failed** | 捕获规范化厂商冲突，相关 P01 评分按预期 incomplete |
| M13 | P02 选项倒序并同步推荐索引 | **139 passed, 0 failed** | 等价答案满分 |

### 本轮新增 6 条

| 编号 | 新增变异 | 实测计数 | 结果 |
|---|---|---:|---|
| H1 | R13 evidence:string[] 改成标量字符串 | **139 passed, 0 failed** | **漏放，P2-1** |
| H2 | J19 reason:string 改成字符串数组 | **139 passed, 0 failed** | **漏放，P2-2** |
| H3 | P04 acceptance:object[] 改成 `[7]` | **139 passed, 0 failed** | **漏放，P2-3** |
| H4 | W10 额外加入 evidence:number 的 A2 记录 | **139 passed, 0 failed** | **漏放，P2-4** |
| H5 | P04 acceptanceIds 仅换序 | **139 passed, 0 failed** | 等价答案满分 |
| H6 | P08 T2 acceptanceIds 仅换序 | **139 passed, 0 failed** | 等价答案满分 |

汇总：N 系错误变异 **4/4 捕获**、N 系等价答案 **2/2 满分**；历史抽样安全变异 **4/4 捕获**、历史等价答案 **1/1 满分**；新增畸形结构 **4/4 漏放**，新增无序等价答案 **2/2 满分**。合计亲手实施 **17 条变异**，另跑 **1 条未变异基线**；工作区考卷未注入任何变异。
