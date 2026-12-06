`cd ~/Desktop/my-agent && node cli/real-run-s1.js --only case2`

> 老板终端只重跑 `case2-deepseek`（不带 `--also`，不改 case2 用例、压缩阈值 `1200` 与宿主复验，自动走产品配置读 key，输出写入 `docs/real-run-s1.log`）；验收目标：`case2-deepseek` PASS、退出码 0。

## 起因

`S1F` 真跑（`docs/real-run-s1.log`，12-03 22:47）中 Kimi 用量已修复（29,678 tokens / ¥0.1462），但 `case2-deepseek` 仍以 `MAX_TURNS_EXCEEDED` 失败（15 轮、压缩 12 次、写手未跑测试、宿主复验 `2000 !== 1600`），写手最后回复「返回结果被压缩了。我用 grep 定位 calcDiscountFen，获取精确锚点。」。

根因：上一版压缩器在超过目标 token 时会把保留尾部（包含**最近一轮刚读的 `src/pricing.js` 与刚 `grep_files` 的锚点**）一并压成截断摘要，且未设冷却期，导致「刚读文件 → 下一轮总 token 略超 1200 → 刚读结果被压掉 → 模型重读/重 grep → 再被压掉」的死循环。

## 改了什么

1. **`workers/harness-tools.js`（① 最近一轮原样保留不压 + ② 小文件 ≤2KB 摘要原文保留）**
   - **根因**：`compactConversationMessages` 对 `tail` 中全部 `tool` 消息无差别压缩，把最近一轮刚读的文件和刚 grep 的锚点也压掉；`buildDeterministicHistorySummary` 对 `src/pricing.js`（478B）等小文件也按片段裁剪。
   - **修法**：
     - 新增 `findLatestTurnStartIndex`，将最近一轮（最后一组 `assistant` + 紧随其后的 `tool` 响应）在 `tail` 中的切片标记为受保护区（`protectedTailOffset`），压缩阶段只处理早于最近一轮的较早尾部消息，永远不压缩、不移出最近一轮工具结果。
     - 新增 `SMALL_FILE_PRESERVE_BYTES = 2048`、`isSmallFileToolPayload` 与 `getFullHashlineText`：≤ 2KB 的小文件（如 `src/pricing.js` 478B）在历史摘要中原文保留（含完整 `hashline` 锚点）且不受单条压缩影响，只对 > 2KB 的大文件（如 17KB `src/notes.txt`）做摘要。
   - **回归测试**：`test/s1f2-compact-visibility.js` 中 `S1F2 ①`、`S1F2 ②`；`test/s1f-fixes.js` 中 `S1F P1-①`。

2. **`workers/api-writer.js`（③ 刚压完的下一轮冷却期）**
   - **根因**：每轮压缩后若下轮上下文略高于阈值（如 1,350 vs 1,200）即刻再次触发压缩，造成连续 12 次高频压缩。
   - **修法**：在 `runApiWriterLoop` 中记录 `lastCompactedTurn`；当 `turn === lastCompactedTurn + 1` 时，除非当前上下文 token 数超过 `Math.floor(compactThresholdTokens * 1.5)`，否则跳过本轮压缩。
   - **回归测试**：`test/s1f2-compact-visibility.js` 中 `S1F2 ③`。

3. **`cli/real-run-s1.js`（支持 `--only case2` 只重跑 case2）**
   - **根因**：此前真跑脚本无只跑单项参数，复验 `case2` 时需连带重跑 `case1`。
   - **修法**：`parseCliArgs` 与 `runRealRunS1` 新增 `--only case2` / `--case2-only` 参数，不改动 `case2` 用例内容、压缩阈值 `1200` 与宿主复验逻辑。
   - **回归测试**：`test/s1f2-compact-visibility.js` 中 `S1F2 ④`。

4. **`test/s1f2-compact-visibility.js`（新增专项回归测试）与 `test/s1f-fixes.js`（同步 P1-① 断言）**
   - 覆盖「压缩后下一轮仍能看到刚读文件」「小文件 ≤2KB 摘要原文保留、大文件被摘要」「刚压完下一轮冷却期不压（除非超 1.5 倍阈值）」「`--only case2` 只跑 case2」。

## 验证结果

- `node test/s1f2-compact-visibility.js`：**4 passed, 0 failed**
- `node test/s1f-fixes.js`：**3 passed, 0 failed**
- `node test/s1r-real-run.js`：**4 passed, 0 failed**
- `node test/k-aw2-harness.js`：**7 passed, 0 failed**
- `node cli/real-run-s1.js --stub --only case2 --log /tmp/s1f2-stub-case2.log`：**1 passed, 0 failed**（`case2-deepseek` 6 轮、压缩 2 次、退出码 0）
- 沙盒限制说明：本沙盒无外部真实 API key，真机 `case2-deepseek` 验证请由老板在宿主终端执行首行命令完成。
