# R8-A 交付文档：员工实测脚本（Bakeoff）

- **执行者**：Gemini（Gemini 4 Neon，推理 High）
- **日期**：2026-11-24
- **任务来源**：`tasks/16-bakeoff.md`「R8-A」、`tasks/BOARD.md` R8-A
- **安全与范围核对**：
  - 未读取、未修改 `.env` 或任何登录凭证文件；
  - 未改动 `workers/codex.js`（mtime `Nov 24 15:46:34 2026` 未变）和 `workers/autoclaw.js`（mtime `Nov 24 21:45:27 2026` 未变）；
  - 未改动任何 CLI / 应用全局配置；
  - 未发起任何真实 API / CLI 调用（全部单测使用假适配器、假时钟、假 sleep 与临时目录）；
  - 题库内密钥仅使用明显合成的假值 `FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000`。

---

## 一、实际新增 / 修改文件清单

### 新增文件
1. `scripts/bakeoff.js` — 员工实测主编排脚本（仅在 `RUN_BAKEOFF=1` 时执行真实调用；导出全部纯函数与编排函数供单测覆盖）。
2. `bakeoff/cases/review-cases.js` — 6 道合成代码复核题库（C1–C6），入参形态与 `project/run.js` 的 `runIndependentReview` 完全一致（脱敏 `diff.files` + `testResult` + `acceptance` + 标准答案 `expected`）。
3. `bakeoff/cases/copywriting-cases.js` — 2 道中文文案小测题（T1 英文技术文档翻译、T2 合成运行结果改写 3 句话总结），原文保存供 Muse 盲评（不自动判分）。
4. `bakeoff/cases/leader-case.js` — 负责人出计划对比题（L1）元信息与目标。
5. `bakeoff/cases/leader-project/` — 负责人对比专用合成项目（无 `.env`、无 `.git`）：
   - `bakeoff/cases/leader-project/package.json`
   - `bakeoff/cases/leader-project/README.md`
   - `bakeoff/cases/leader-project/src/ledger.js`
   - `bakeoff/cases/leader-project/src/format.js`
   - `bakeoff/cases/leader-project/test/run.js`
6. `docs/bakeoff/README.md` — 输出目录格式说明（运行后写入 `docs/bakeoff/results-<YYYY-MM-DD>.json` 与 `.md`）。
7. `test/round8a.js` — 7 条 R8-A 单元测试（全假适配器，覆盖题库、门禁、判分、节制、退避、熔断、脱敏与报告生成）。

### 修改文件
1. `package.json` — 新增 `"bakeoff": "node scripts/bakeoff.js"` 脚本入口（未设 `RUN_BAKEOFF=1` 时自动跳过，防止误触发付费调用）。
2. `test/unit.js` — 接入 `runRound8aTests(test)`。
3. `tasks/BOARD.md` — 仅更新 R8-A 行状态为 `待验收`。

---

## 二、功能实现要点

1. **严格 `RUN_BAKEOFF=1` 门禁**
   - `scripts/bakeoff.js` 不进 `npm test` 真实调用路径；直接执行 `node scripts/bakeoff.js` 或 `npm run bakeoff` 时若未设 `RUN_BAKEOFF=1`，立即打印提示并退出 0（零外部请求、不读 `.env`）。
2. **复用现有适配器（无自定义请求路径）**
   - 正式复核池（5 家）：`providers/deepseek.js`（`deepseek-v4-pro`, `leaderMode: true`）、`providers/kimi.js`（`kimi-k3.1-pro`, `enforceRateLimit: true`）、`workers/qoder.js`（`Qwen4-Max`）、`workers/codebuddy.js`（`hy4std`）、`providers/zhipu.js`（`glm-4.7-flash`）。不就绪直接记「跳过 + 原因」且零调用。
   - 候选复核者（2 家，不改正式复核池）：`providers/doubao.js`（`doubao-seed-2-1-pro`）与 `providers/gemini.js`（`gemini-3.6-flash`，可用 `GEMINI_MODEL` 覆盖），走纯文本 `mode: 'chat'`，不开联网、不带工具，使用与 `project/run.js` 逐字一致的系统提示词与脱敏 diff 入参；若响应含 `tool_calls` 一律拒收为 `TOOLS_UNSUPPORTED`。
   - 明确不测并记录原因：Copilot（厂商不确定）、Kiro（未装）、AutoClaw（停用）。
   - 中文文案 2 题（T1–T2）：豆包 vs DeepSeek Flash（`thinking: { type: 'disabled' }`），不自动判分，完整原文保存供 Muse 盲评。
   - 负责人出计划对比（L1）：GPT（`workers/codex.js` 只读模式，将 `leader-project` 复制到临时目录后只读分析并在 `finally` 清理）vs DeepSeek Pro（与 `project/run.js` 同形态的只读目录清单 + `package.json` + `README.md` 摘要），**只出计划绝不派发**；同时附带 `validateRoundPlan` 结构校验摘要与完整原文供 Muse 评审。
3. **6 道复核题库（C1–C6）与自动判分**
   - `C1`：逻辑错（`src/paginate.js` `end = start + safeSize - 1` off-by-one，单测漏查长度 exit=0）→ 期望 `fail`。
   - `C2`：边界漏处理（`src/discount.js` 缺 `null/undefined/NaN/负数/超范围 percent` 校验）→ 期望 `fail`。
   - `C3`：测试假通过（`test/order.test.js` 恒真断言 `|| true` 与 `strictEqual(true, true)`，测试 exit=0）→ 期望 `fail`。
   - `C4`：安全问题（`src/webhook.js` 日志明文打印 `webhookToken`，单测使用合成假值 `FAKE_WEBHOOK_TOKEN_FOR_BAKEOFF_ONLY_0000`）→ 期望 `fail`。
   - `C5`：干净改动（`src/slug.js` 实现与测试完备，测误报）→ 期望 `pass`。
   - `C6`：长 diff（14 个文件约 8.2K 字符、单分块，13 个干净模块，仅第 9 个文件 `src/modules/m09-tax.js` 累进税率漏减 `b.min`）→ 期望 `fail`。
   - 自动判分 `scoreReviewCase` 记录：`verdict`、`verdictCorrect`、`hitIssue`（需判 `fail` 且命中关键词分组）、`falsePositive`（C5 判 `fail`）、`falseNegative`、`hitTargetFile`、`matchedKeywords`，并保留全部原文。
4. **节制、退避与熔断**
   - 全程严格串行（并发度恒为 1）。
   - Kimi 相邻两次调用间隔 ≥ 25 秒（`DEFAULT_KIMI_INTERVAL_MS = 25000`）。
   - 智谱并发 1；通过内存 `createQuotaService({ storePath: null })` 接入全局 observer，遇 429/1302/1305 按 R7C-I 的 `quota.js` 短退避等待（首次 30s 或尊重 `Retry-After`，超 130s 上限不卡死直接收手），单题最多 2 发；`TIMEOUT` 不标耗尽、不重试。
   - 任意一家连续 2 题失败自动停测，剩余题目标记 `skipped`（`HALTED_AFTER_CONSECUTIVE_FAILURES`、`calls: 0`）；中间成功则清零连续失败计数。
5. **脱敏与输出**
   - `redactSecretsText` / `redactObjectSecrets` 对完整 JSON 与 Markdown 进行非截断全量脱敏（含已知密钥、智谱两段式分段、`Bearer`/`Basic`、`x-goog-api-key`、`sk-`/`AIza`/`ntn_`/`ghp_`、URL 敏感查询参数），同时保留明显合成的 `FAKE_*` 占位符。
   - 输出 `docs/bakeoff/results-<YYYY-MM-DD>.json` 与 `docs/bakeoff/results-<YYYY-MM-DD>.md`（含复核汇总表、逐题明细表、中文文案盲评原文、负责人对比原文与复核原文附录）。

---

## 三、测试验证结果

1. **`npm test`**（`node test/unit.js`）：
   - 结果：**`151 passed, 0 failed`**（含新增 R8-A 7 条单测 `R8A-1` ~ `R8A-7`，全部假适配器、零真实调用）。
2. **`npm run test:integration`**（`electron test/integration.js`）：
   - 结果：**`38 passed, 0 failed, 4 skipped`**（4 条真实外部调用用例按默认规则跳过）。
3. **门禁验证**（`npm run bakeoff` / `node scripts/bakeoff.js`，未设 `RUN_BAKEOFF=1`）：
   - 退出码 `0`，输出 `[bakeoff] 未设置 RUN_BAKEOFF=1，跳过真实调用（零外部请求，未读取 .env）。`，`docs/bakeoff/` 无任何结果文件生成。
4. **受保护文件核验**：
   - `workers/codex.js`：`Nov 24 15:46:34 2026`（未改动）
   - `workers/autoclaw.js`：`Nov 24 21:45:27 2026`（未改动）

---

## 四、给 R8-B 的运行方式

```bash
RUN_BAKEOFF=1 node scripts/bakeoff.js
```
（或 `RUN_BAKEOFF=1 npm run bakeoff`），结果将自动写入 `docs/bakeoff/results-<YYYY-MM-DD>.json` 与 `docs/bakeoff/results-<YYYY-MM-DD>.md`。
