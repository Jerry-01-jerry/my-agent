# R8-B2 真机实测报告：bakeoff 全量重跑（AutoClaw）

- 谁：AutoClaw（Auto，思考强度最高）
- 任务：tasks/BOARD.md R8-B2 —— R8-B 的 run2 没写结果文件（DeepSeek/Kimi 数据未保存），全量重跑：基线测试 → 只用 background 方式启动一次 `RUN_BAKEOFF=1 node scripts/bakeoff.js`（不加 BAKEOFF_ONLY）→ 等它自己结束 → 报告每家实际调用次数/花费/限流/异常、结果文件是否 partial:false → 终跑测试。
- 日期：2026-11-25 13:17–13:36。
- 依赖：R8-A2 完成（Muse 11-25 13:14 验收后打开本行）。
- 一句话结论：一次启动、自然跑完（15 分 13 秒），结果文件 **partial:false**；45 次真实调用估算总花费 ≈ **¥0.058**；7 家复核完成且 **0 误报 0 漏报**，智谱连续 2 题 60s 超时按规则自动停测、Copilot 探测不可用 0 调用，DeepSeek 与 CodeBuddy 各有 C6 长题超时；基线=终跑 161/161 + 38/38+4 跳过，代码零改动。

## 一、运行方式与合规

| 项 | 实况 |
|---|---|
| 启动方式 | 13:18:06 **仅一次** background 启动 `RUN_BAKEOFF=1 node scripts/bakeoff.js`（pid 79043，**未加 BAKEOFF_ONLY**） |
| 结束方式 | 13:33:19 自然结束（15 分 13 秒），输出「[bakeoff] 完成！」与两个结果路径，无错误行；进程退出后无残留 CLI 子进程（pgrep 复核） |
| 重启/补跑 | **零**（行规禁止；全程未重试、未分段补跑） |
| 代码改动 | 零（非 git 仓库，以文件状态佐证：仅 docs/bakeoff/ 新增 2 个结果文件） |
| .env | 我未读写（脚本自身按 R8-A 设计读取）；报告与结果文件无任何 key |
| 状态文件 | 脚本未写 quota.json/spaces（providers/quota.js 的 storePath 仅应用侧注入，独立脚本不落盘） |
| Kimi 间隔≥25 秒 | 适配器 enforceRateLimit 强制：总等待 124994ms ≈ 5×25s（6 发 5 间隔），限流命中 **0** |
| 结果文件 | `docs/bakeoff/results-2026-11-25.json`（**partial: false**，startedAt 05:18:06Z / generatedAt 05:33:19Z）+ 同名 `.md`；今天此前无结果文件，无覆盖损失 |

## 二、基线与终跑测试

| 时点 | npm test | npm run test:integration |
|---|---|---|
| 基线（13:17） | **161 passed, 0 failed** | **38 passed, 0 failed, 4 skipped** |
| 终跑（13:36） | **161 passed, 0 failed** | **38 passed, 0 failed, 4 skipped** |

与 R8-A2 交付时的 161/161、38/38+4 跳过一致。

## 三、复核八家总览（参测 8 家，含 Copilot）

判分口径：判分正确=verdict 与标准答案一致（分母=完成判分的题数）；点中=bug 题点到问题关键词（分母=可判 bug 题数）；误报=干净改动判 fail；漏报=bug 题判 pass。八家 **误报全部 0、漏报全部 0、坏 JSON 全部 0**。

| 家 | 角色 | 状态 | 调用 | 判分正确 | 点中 bug | 总耗时 | 429 | 费用估算 | 回显模型 |
|---|---|---|---|---|---|---|---|---|---|
| DeepSeek Pro | 池内 | 完成 | 6 | 5/5 | 4/5 | 106.6s | 0 | ¥0.0104（API 按量） | deepseek-v4-pro ×6 |
| Kimi | 池内 | 完成 | 6 | **6/6** | **5/5** | 44.4s（+125s 强制间隔） | 0 | ¥0.0331（API 按量） | kimi-k3.1-pro ×6 |
| Qoder CLI | 池内 | 完成 | 6 | **6/6** | **5/5** | 49.2s | 0 | ¥0（订阅/积分） | **qmodel_latest ×6**（请求 Qwen4-Max） |
| CodeBuddy CLI | 池内 | 完成 | 6 | 5/5 | 4/5 | 246.7s | 0 | ¥0（订阅/积分） | **hy4 ×5 + hy4std ×1**（请求 hy4std） |
| 智谱 GLM | 池内 | **停测** | 3 | — | — | 120.2s（+30s 退避） | 1 | ¥0（免费） | glm-4.7-flash ×2 |
| 豆包（候选） | 候选 | 完成 | 6 | **6/6** | **5/5** | 25.8s | 0 | ¥0.0055（方舟估算） | doubao-seed-2-1-pro-260915 ×6 |
| Gemini（候选） | 候选 | 完成 | 6 | **6/6** | **5/5** | 63.0s | 0 | ¥0（免费档） | gemini-3.6-flash ×6 |
| Copilot CLI（候选） | 候选 | **跳过** | **0** | — | — | 0 | 0 | ¥0 | —（探测 UNAVAILABLE） |

复核小计：39 发真实调用，费用估算 ¥0.049。

## 四、异常明细（如实记录，未做任何修复或重跑）

1. **智谱停测（HALTED_AFTER_CONSECUTIVE_FAILURES）**：C1 首发 60s 超时（「智谱复核超时（60s）」，无 429）；C2 首发命中 **1 次 429** → 按 R7C-I 退避等待 29999ms → 第二发仍 60s 超时 → 连续 2 题失败自动停测，C3–C6 记 skipped、**零调用**。单题最多 2 发、TIMEOUT 未误标耗尽——与 R7C-I 修好的口径一致。对照：11-24 晚 R7C-H 智谱真机接单成功（5.5 万 in / 59s），今天 60s×2 超时，疑似服务端当日变慢/免费档排队（超时无 HTTP 状态码，JSON 未记录更多细节）。
2. **Copilot 探测 UNAVAILABLE（0 调用）**：可用性探测判不可用 → 6 题全 skipped（skipReason=UNAVAILABLE），JSON 中 errorDetail 为空，未记录更细原因。对照 R7C-F 已知现象「Copilot 冷启动首刷偏慢（21s 内状态未知）」；本次探测发生在 13:31 前后（全轮次末尾），仍判不可用。原因需单独核实，本行按行规不补跑。
3. **C6（14 文件长 diff 题）两家超时**：DeepSeek C6 1 发 60s「调用失败」（其余 5 题 21s 内完成）；CodeBuddy C6 CLI 90s 超时。长上下文题对两家适配器的超时上限构成压力，如实记录，是否放宽交 Muse 裁定（需改代码）。

## 五、中文文案小测（4 发全部完成，原文待 Muse 盲评，不自动判分）

| 参测者 | T1 英译中 | T2 三句话总结 | 费用估算 |
|---|---|---|---|
| 豆包 | 4.9s（in 247/out 150） | 3.5s（in 262/out 110） | ¥0.0012 |
| DeepSeek Flash | 1.6s（in 247/out 153） | 1.5s（in 262/out 102） | ¥0.0007 |

## 六、负责人出计划对比（L1，2 发，未派发，原文待 Muse 评）

| 出计划者 | 状态 | 耗时 | token | 费用 |
|---|---|---|---|---|
| GPT（Codex 只读） | completed | 39.2s | in 45290 / out 1016（**usage 上报 true**） | ¥0（ChatGPT Plus 订阅） |
| DeepSeek Pro | completed | 41.7s | in 1565 / out 531（脚本估算） | ¥0.0074 |

## 七、口径说明与观察

- **usageReported=false**：复核与文案的 token 数均为脚本估算（适配器未上报 usage）；仅负责人 GPT 条目的 usage 是 Codex 真实上报值。
- **回显模型口径**：Qoder 6 题全部回显 `qmodel_latest`（请求 Qwen4-Max）；CodeBuddy 6 题中 5 题回显 `hy4`、1 题回显 `hy4std`（请求 hy4std）。bakeoff 只记录不校验；正式复核的「请求模型+回显模型双核验」由 R7C-B 回归覆盖。回显漂移是否要收紧，交 Muse 参考。
- 费用合计：复核 ¥0.049 + 文案 ¥0.0019 + 负责人 ¥0.0074 ≈ **¥0.058**（CLI 家走各自订阅/积分计 0，智谱/Gemini 免费档计 0）。
- Kimi 实测无一次限流（429=0）；唯一一次 429 出现在智谱 C2（停测链路内）。

## 八、待 Muse 裁定

1. 智谱今日超时是否择时单独重测（`RUN_BAKEOFF=1 BAKEOFF_ONLY=zhipu node scripts/bakeoff.js` 可单独跑，结果写独立文件、不覆盖全量结果——但需你开新行，本行禁止再跑）。
2. Copilot UNAVAILABLE 的根因核实方式（单独探测或看 CLI 日志）。
3. C6 长题两家超时是否需要放宽对应适配器超时上限（需改代码，单开行）。
4. 复核/文案 token 为脚本估算口径，成绩单（worker-scorecard）使用时请注意。

## 附：产物与日志

- 结果 JSON：`docs/bakeoff/results-2026-11-25.json`（partial: false，122KB）
- 结果 MD：`docs/bakeoff/results-2026-11-25.md`（汇总表+逐题明细+文案/负责人/复核原文附录，48KB）
- 运行日志：`.zwork/background/2026-11-25T05-18-06-262Z-fsbkfm.log`（48 行，13:18:06–13:33:19）
- 监控方式：workspace.file_tail 监控日志「完成！」触发，非轮询。
