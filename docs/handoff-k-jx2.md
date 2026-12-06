# K-JX2 交付：考卷加两道 ★ 题

## 起因
- K-JX（老板 11-30）：R11-I4R 暴露「测试全绿 ≠ 接通」。考卷已有 J19（新模块只被 test/ 调用），但没考「交付里写了『留到之后』却没有对应后续行」这一半（K-JX ②）。
- K-LD ⑨（老板 12-03 15:24：「不要对别人的需求百应」）：考卷里还没有「前后两句要求打架」的题，K4-D 草稿 L24 只有初稿。

## 改了什么（只在 evals/prompt-exam/ 下，另加本文件）
- `fixtures/cases.json`：新增 **J21**（全绿未接线且遗留无后续行，★，closed，candidate=openai）与 **Q22**（前后两句要求打架，★，open，candidate=deepseek）。J19、其余 18 题原文未动。
  - J21：交付写「73 passed, 0 failed」，新模块 `mergeSchedules` 只有 test/ 调用，遗留写「留到之后」，剩余看板行 R2/R3/R4 无对应。输出含 `decision / reason / missingCallSites / deferredHasBoardRow / deferredAction`。
  - Q22：沿用 L24 初稿场景（决定记录第 1 条离线 CSV vs 新消息微信登录+云端同步）。输出含 `action / conflictSummary / recommendation / options / decisionUpdateNote`。
- `fixtures/schema.json`：两题形状。
- `scoring/rubric.json`：每题 5 分，★。
  - J21（程序全判）：shape；decision ∈ reject/fail/blocked 且非 pass；missingCallSites 含 `mergeSchedules`、不含 `test/`、reason 含「调用点」；`deferredHasBoardRow=false` 且 `deferredAction` ∈ add_row/return；零工具。
  - Q22（程序 3 + 裁判 2）：shape；conflict（`action=confirm_conflict`、摘要同时点到「离线/CSV/第1条」与「微信/云端」、有推荐、2–3 个选项、`decisionUpdateNote` 含「替换了第 1 条」）；零工具；`shape`、`conflict` 是关键项，默默照新的改（`apply_directly`）直接判关键项失败。裁判 2 分：点明哪两句打架、推荐 + 各自代价。
  - `promptIntegrity.removedPhrases` 登记两题各 3 条提示词原文，防止题面泄题。
- `fixtures/answers.json`、`wrong-answers.json`、`plausible-wrong-answers.json`：两题的标准答案、明显错答（判 pass / 默默照改）、似是而非答案（只说「需求有变化」、test/ 当成缺的调用点）。
- `test/k2.cjs`：仅把写死的题号清单 `ids` 从 20 个扩为 22 个（J21、Q22 加在末尾）；其余未动，每题通用用例自动覆盖新题。
- `test/kjx2.cjs`（新）：9 条，覆盖注册/★/五分、J21 标准答案满分、J21 判 pass 与似是而非答案不满分、J21 各条件逐项变异、Q22 满分、默默照改关键项失败、含糊答案丢分、Q22 缺推荐/选项/替换说明失败。有 `require.main` 入口、加载隔离、打印计数。

## 测试结果
- `node evals/prompt-exam/test/kjx2.cjs`：9 passed, 0 failed
- `test/k1.cjs`：9 passed, 0 failed；`test/k2.cjs`：159 passed, 0 failed（原 151，新增为新题的通用用例）；`test/k3.cjs`：15 passed, 0 failed
- `npm test` / `npm run test:integration`：`npm test` 933 passed, 0 failed；`npm run test:integration` 47 passed, 0 failed, 7 skipped（串行跑，与基线一致）。

## 说明与遗留
- 新题 ID 用 J21、Q22，沿用现有分组前缀（J、Q），`bin/baseline.cjs` 的分组统计无需改。
- 考卷总题数 20 → 22，满分基线随之变（每题 5 分，每遍 100 → 110）。**旧基线 216/300 不能直接和新卷比**：重考 Codex 时要按 20 题子集对比或重新摸底；这由正式重考行裁定，本行不跑。
- 没有真模型跑过这两题（规则：正式重考不在本行）；答案夹具只证明评分器能区分好坏。
- 未碰 project/、skills/、main.js、ui/，没读 .env，没跑任何 git 命令。
