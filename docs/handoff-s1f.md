`cd ~/Desktop/my-agent && node cli/real-run-s1.js --also kimi,doubao`

> 老板终端重跑上方命令（自动走产品配置读 key，无需再输 key，输出写入 `docs/real-run-s1.log`）；验收目标：四条用例（`case1-deepseek`、`case2-deepseek`、`case1-kimi`、`case1-doubao`）全部 PASS，且 `case1-kimi` 有真实或保守估算的 token 数与花费。

## 起因

`docs/review-s1.md` S1 补审报出 1 条 P1 与 1 条 P2：
1. **P1-1（`case2-deepseek` 压缩不收敛）**：`compactConversationMessages` 固定保留末尾 `compactKeepTail` 条消息且不处理尾部超大单条工具结果（如 17KB `src/notes.txt`），导致压缩后仍约 5,501–6,056 tokens（远高于 1,200 阈值），且确定性摘要丢弃了关键代码与 `hashline` 锚点，模型在 15 轮内触发 13 次压缩仍以 `MAX_TURNS_EXCEEDED` 失败。
2. **P2-1（Kimi 流式用量记成 0）**：公共流式请求未附带 `stream_options.include_usage`；当 Kimi SSE 未返回 `usage` 帧时，累计器与日志均按 `0` 记账，导致日志显示 `0 Token / ¥0.0000` 且花费硬上限失去约束。

## 改了什么

1. **`workers/harness-tools.js`（P1 压缩收敛与锚点摘要）**
   - **根因**：`compactConversationMessages` 只裁剪 `middle`、完全不碰 `tail` 中的超大工具结果，也未设置目标 token 终止条件；`buildDeterministicHistorySummary` 只列路径和命令，不保留已读代码关键片段与 `hashline` 锚点。
   - **修法**：
     - `compactConversationMessages` 新增 `targetTokens`（默认 `Math.max(200, Math.floor(thresholdTokens * 0.75))`）作为收敛目标，返回 `converged` 与 `tailCompactedCount`。
     - 新增 `compactSingleToolMessage` 与 `extractKeyHashlineSnippet`：当保留尾部含超大 `tool` 结果时优先摘要尾部大结果并保留 `hashline_excerpt`；若仍超目标则将较早尾部轮次并入 `middle` 重摘要，保证 `assistant(tool_calls)` 与 `tool` 成对完整。
     - `buildDeterministicHistorySummary` 保留已读代码路径、关键函数/导出片段、`grep_files` 命中及 `行号:哈希` 锚点，并对非代码大文件（>50 行）只留前 2 行摘要。
   - **回归测试**：`test/s1f-fixes.js` 中 `S1F P1-①`、`S1F P1-②`。

2. **`workers/api-writer.js`（P1 压缩防抖 + P2 未上报用量保守估算）**
   - **根因**：主循环每轮固定用 `compactThresholdTokens` 触发压缩，遇到系统提示词较大或压缩后仍高于阈值时连续每轮空转压缩；`res.usage` 缺失时未做估算，导致累计 token/花费恒为 0。
   - **修法**：
     - 在 `runApiWriterLoop` 中维护 `nextCompactThreshold`：若完整历史摘要后 `afterTokens` 仍高于 `compactThresholdTokens`，上调下次触发水位（`afterTokens + max(300, 0.35 * threshold)`），避免连续多轮空转压缩。
     - 当 `res.usage` 缺失或 `res.usageReported === false` 时，用 `estimateMessagesTokens(messages)` + 工具定义保守字节估算输入 token，用 `estimateMessageTokens(assistantMsg)` + `reasoning` 长度保守估算输出 token，照常累计并触发 `maxTotalTokens` / `maxSpendFen` 硬上限；在 `usage` 中标记 `reported`、`estimated`、`usageStatus`。
   - **回归测试**：`test/s1f-fixes.js` 中 `S1F P1-②`、`S1F P2-③`。

3. **`providers/chat-completions.js`（P2 请求流式用量）**
   - **根因**：`serializeChatRequest` 只传 `stream: true`，未主动请求 `stream_options.include_usage`。
   - **修法**：在 `serializeChatRequest` 中默认附加 `stream_options: { include_usage: true }`（允许通过 `cfg.supportsStreamUsage === false` 或 `options.includeUsage === false` 关闭），并在 `chatCompletions` 返回对象中附带 `usageReported: Boolean(usage)`。
   - **回归测试**：`test/s1f-fixes.js` 中 `S1F P2-③`。

4. **`cli/real-run-s1.js`（P2 日志区分未上报估算）**
   - **根因**：`formatLogReport` 直接输出数字，未区分厂商上报与本地估算。
   - **修法**：当 `r.usage.estimated` 或 `r.usage.reported === false` 且 `totalTokens > 0` 时，总览表显示 `${tok}（未上报·本地估算）` 与 `约¥...`，详情行标明 `厂商未上报（本地保守估算）`。
   - **回归测试**：`test/s1f-fixes.js` 中 `S1F P2-③`。

5. **`test/s1f-fixes.js`（新增专项回归测试）**
   - 覆盖「大文件在保留尾部」「连续多轮压缩后仍高于阈值」「SSE 成功但无 usage 帧」三条回归。

## 验证结果

- `node test/s1f-fixes.js`：**3 passed, 0 failed**
- `node test/s1r-real-run.js`：**4 passed, 0 failed**
- `node test/k-aw2-harness.js`：**7 passed, 0 failed**
- `node cli/real-run-s1.js --stub --also kimi,doubao --log /tmp/s1f-stub-check.log`：**4 passed, 0 failed**（`case2-deepseek` 压缩次数由旧版 5 次降至 2 次且退出码 0）
- 沙盒限制说明：本沙盒禁止绑定 `127.0.0.1` 端口（`EPERM`）且无真实外部 API key，真实四用例联网验证需由老板在宿主终端执行首行命令完成。
