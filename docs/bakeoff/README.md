# 员工实测输出目录（Bakeoff）

本目录存放 `RUN_BAKEOFF=1 node scripts/bakeoff.js` 生成的实测结果：

- `results-<YYYY-MM-DD>.json`：结构化全量结果（含每人每题 verdict、是否点中问题、误报、耗时、Token、费用估算、错误码/限流，以及复核/文案/负责人全部脱敏原文）
- `results-<YYYY-MM-DD>.md`：汇总表格、逐题明细、中文文案盲评原文、负责人对比原文与复核原文附录

说明：
- 默认运行 `npm test` 或 `node scripts/bakeoff.js`（未设 `RUN_BAKEOFF=1`）不会触发任何外部调用。
- 输出文件经过全量密钥脱敏，严禁包含任何 API key / token。

## R8-A3 起新增

- **增量落盘**：每跑完一家立即写快照（JSON 带 `partial: true`，MD 带「【部分结果】」标注），中途断掉也不白花已测结果；全部跑完后以 `partial: false` 覆盖为最终报告。
- **只跑指定参测者**：`RUN_BAKEOFF=1 BAKEOFF_ONLY=qoder,codebuddy node scripts/bakeoff.js`。
  - 逗号分隔参测者 id（复核者 id / 文案参测者 id / 负责人 `openai`、`deepseek`），可跳过已测成员重跑剩余家。
  - 结果写单独文件 `results-<YYYY-MM-DD>-<id列表>.json/.md`，不覆盖全量结果。
  - 含未知 id 时打印可选名单并非 0 退出。
- **防静默退出**：脚本运行期间用 ref'd keepalive 保持事件循环存活（CLI 适配器子进程清理的 unref 定时器恢复生效）；实测未完成而事件循环将清空时 beforeExit 守卫打印原因并非 0 退出；可用性探测与每次适配器调用另有看门狗超时（默认 30s / 150s / 负责人 210s），挂起按失败记录，绝不无限等待。根因分析见 docs/handoff-qoder-r8-a3.md。

## R8-A2 起新增

- **GitHub Copilot CLI 候选复核者**：从排除名单移入候选复核者（正式复核池不变），复用现有 `workers/copilot.js` 适配器（`--model auto`、`--available-tools __none__`、MCP 全 disabled，空临时目录，零 key env）跑同样 6 题。
  - 每题在 JSON 与 Markdown 明细/原文附录中记录 Auto 实际回显的模型与厂商（拿不到则记 `unknown`），汇总表附实际模型分布。
  - 不就绪时零调用跳过并记录原因；任一题返回额度不足（`QUOTA`）或限流（`RATE_LIMIT`）立即停测该家。
  - 可单独运行：`RUN_BAKEOFF=1 BAKEOFF_ONLY=copilot node scripts/bakeoff.js`，结果输出到 `results-<YYYY-MM-DD>-copilot.json/.md`。
