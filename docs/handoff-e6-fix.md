# E6 回归修复：t01/t02 轮数、t12/t14 预算、说明书瘦身

## 现象

12-04 三遍真跑 15/15/14，低于 B8 的 17.33/18：

- t01/t02 连续失败：4 轮上限，最后一轮仍是工具调用，循环直接返回 `MAX_TURNS_EXCEEDED`，模型看不到该次结果；B8 三次也是 4 轮被截停，只是碰巧写完。
- t12 两遍 18 次工具打满（`MAX_TOOL_CALLS_EXCEEDED`），仍留内联 `slug`。
- t14 三遍 12 次工具打满；两遍内容结构不合契约（`cards`/`left-right` 页没有 `bullets` 数组），一遍 `deck.json` 尾逗号坏掉。

## 改了什么

1. **轮数下限 8**：t01–t09、t15–t18 的 `maxTurns` 提到 8；工具与 token 上限不动。8 轮是兜底，不是配额。
2. **长任务按步数重算**：
   - t12：11 步 → 22 次工具 / 23 轮 / 345k；
   - t14：8 步 → 16 次工具 / 17 轮 / 255k。
3. **t14 契约写死**：`deck.json` 每页必须有 `bullets` 数组；`cards`/`two-column`/`closing` 只是 `create_pptx` 的 layout，不写进 deck。自动核对命令新增缺 `bullets` 检查；写文件后的 hint 也会提示。
4. **说明书瘦身**：
   - `skills/library/ppt/SKILL.md` 9488 B → 5682 B；
   - `skills/library/ui-design/SKILL.md` 8381 B → 5791 B；
   - 保留 E6 的全部验收关键词、自动核对命令与许可出处。
5. **提示词小改**：小任务预算文案写明“目标 4–5 轮完成，多出的轮次只是兜底”。

## 验证

- `node test/writer-exam.js` 6/6；`node test/e6-skill-library.js` 6/6；`node test/k-aw-api-writer.js` 7/7。
- `node evals/writer-exam/run.cjs --stub` 18/18（351k tokens，仅桩）。
- 真跑抽验 3 题全过：t01 7 轮/8 工具/50.5k；t02 4 轮/3 工具/25.2k；t14 12 轮/15 工具/159.4k。

## 口径说明

预算与 B8 不同（尤其 t01/t02 由 4 轮变 8 轮、t12/t14 工具上限上调），新一轮分数**不可直接与 B8 的 17.33 比较**；应看“18 题是否稳定全过”和“单遍 token 是否回落”。
