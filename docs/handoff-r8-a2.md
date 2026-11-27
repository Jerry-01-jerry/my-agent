# R8-A2 交付报告：Bakeoff 加测 GitHub Copilot CLI 候选复核者

- **执行者**：Gemini（Antigravity）
- **日期**：2026-11-25
- **对应任务**：`tasks/BOARD.md` `R8-A2` / `tasks/16-bakeoff.md`「Muse 补充（11-25 00:05）：加测 Copilot」及 Muse 13:06 更新

## 一、实际改动文件清单

严格限定在任务板允许范围内（未改 `workers/*`、未改正式复核池、未读 `.env`、零真实调用）：

1. `scripts/bakeoff.js`
   - 引入现有 `workers/copilot.js` 适配器（`copilotMod.defaultInstance`），不另写调用路径；
   - 将 `copilot` 从 `EXCLUDED_REVIEWERS` 移出（排除名单保留 `kiro`、`autoclaw`）；
   - 新增纯函数 `buildReviewParticipants()`，把 Copilot CLI（`id: 'copilot'`、`role: 'candidate_reviewer'`、`model: 'auto'`）加入复核参测名单（正式池 5 家顺序不变 + 候选 3 家豆包/Gemini/Copilot CLI），并在 `PRICING_PER_M_CNY` / `lookupPricing` 补充 `copilot:auto`（0 现金计，标注 GitHub Copilot 积分）；
   - 在 `buildRealRuntimeAdapters()` 接入 `copilotInst.getProjectAvailability()` 与 `copilotInst.projectChat(messages, { model: p.model })`（复用 `--model auto`、`--available-tools __none__`、MCP 全 disabled、空临时目录、零 key env）；
   - 在 `runReviewSuiteForParticipant()` 中每题记录 `actualModel` 与 `actualVendor`：对 `copilot` / `auto` 模型优先取 `observedModel` / 非 `auto` 的 `actualModel` 与非 `uncertain` 的 `actualVendor`，拿不到一律记 `'unknown'`；
   - 遵循 16-bakeoff.md 补充要求第 3 条：Copilot 任一题返回 `QUOTA` 或 `RATE_LIMIT` 立即停测该家（`haltedOnQuotaOrRateLimit: true`，`skipReason: 'HALTED_ON_QUOTA_OR_RATE_LIMIT'`）；不就绪则零调用跳过并记录原因；
   - 在 `summarizeReviewParticipant()` 汇总 `observedModels` / `observedVendors` 分布，并在 `renderMarkdownReport()` 的复核汇总表、逐题明细表（新增「实际模型/厂商」列）及逐题原文附录中呈现每题实际模型与厂商。
2. `test/round8a.js`
   - 新增 3 条纯假适配器单测（零真实调用、零 `.env` 读取）：
     - `R8A2-1`：验证 `copilot` 已移出 `EXCLUDED_REVIEWERS`、纳入 `buildReviewParticipants()` 候选复核者、正式复核池 5 家顺序不变、费用项配置正确；
     - `R8A2-2`：验证 Copilot 跑 6 题时每题正确记录 Auto 实际回显的模型与厂商（含 `auto`/`uncertain` 或缺省字段记为 `unknown`）、汇总分布统计准确、`BAKEOFF_ONLY=copilot` 仅调用 Copilot 并输出单独的 `results-<日期>-copilot.json/.md`、Markdown 报告含模型/厂商明细；
     - `R8A2-3`：验证 Copilot 不就绪时零调用跳过并写原因，以及任一题返回 `RATE_LIMIT` 或 `QUOTA` 时立即停测（不继续调用剩余题目）。
3. `docs/bakeoff/README.md`
   - 补充 R8-A2 Copilot CLI 候选复核者说明（复用现有适配器、记录实际模型与厂商、额度/限流即停测、`BAKEOFF_ONLY=copilot` 单独运行方式）。

## 二、合规与边界核对

- `workers/*`（含 `workers/copilot.js`、`workers/codex.js`、`workers/autoclaw.js`）：**零改动**。
- 正式复核池（`project/run.js` 等）：**零改动**。
- `.env` 与登录凭据：**未读未写**。
- 真实外部调用：**零调用**（`docs/bakeoff/` 下仅保留 `README.md`，无任何 `results-*` 文件）。

## 三、测试结果

1. **单元测试**（`npm test`）：**161 passed, 0 failed**（含新增 `R8A2-1`～`R8A2-3`）。
2. **集成测试**（`npm run test:integration`）：**38 passed, 0 failed, 4 skipped**（真实 Codex/CLI/智谱用例按默认跳过）。
