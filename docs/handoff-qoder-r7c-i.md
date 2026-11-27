# R7C-I 交付：智谱 429 重试时序修复（O-C）+ 已完成项目提示（O-A）

- 执行：Qoder（Qwen4-Max，推理高），R7C-I 行，依赖 R7C-H=完成
- 时间：2026-11-24（本机）
- 结论：**O-C 先复现后修，共 3 个 bug 各配回归；O-A 提示已做并配回归。单测 144/144（基线 137 + 新增 7），集成 38/38 + 4 跳过（与基线一致）。零真实智谱调用、零真实 CLI/Codex 调用。**

## 一、实际改动文件

| 文件 | 改动 |
|---|---|
| providers/zhipu.js | classifyZhipuError：429+1305 不再归 OVERLOADED，落到 429 分支归 RATE_LIMIT（503+1305 仍 OVERLOADED）；头注释同步 |
| project/run.js | runIndependentReview：① 智谱单次复核（含重试与所有分块）最多 2 发；② 瞬时错误重试前若服务器给了 Retry-After 或该家仍在 quota 冷却期内，绝不立即重发；③ proposeProjectDraft：已完成项目 + 负责人 0 子任务 → PROJECT_GOAL_ALREADY_COMPLETED 专门提示（O-A） |
| providers/quota.js | ① recordInferenceOutcome 显式把 TIMEOUT 列入「不标耗尽」；② 短退避判定：显式 Retry-After 超过 120s 上限时不再被压短，直接走长冷却分支（Retry-After 有就按它） |
| test/round7i.js | 新增 7 条回归（R7C-I1～I7） |
| test/unit.js | 注册 runRound7iTests |
| test/round7g.js | G3 中 429+1305 断言由 OVERLOADED 更新为 RATE_LIMIT，并补 503+1305 仍 OVERLOADED 断言 |

未改：workers/codex.js、workers/autoclaw.js、leader.js、leader.html（O-A 文案经 run.js 返回 detail，leader.html 既有 `res.propose.detail` 渲染直接显示，无需改渲染层）、任何 CLI/应用全局配置、dsh 链接。

## 二、先复现（假 fetch，零真实调用）

复现脚本：/tmp/r7ci-repro.js（假 fetch + 真实 runIndependentReview/zhipu 适配器/quota 服务；场景与 R7C-H 真机一致：首发 429、第二发被挂起至超时、第三发 429）。

**修复前输出：**
```
发送时间戳(ms，相对首发): [{"n":1,"at":1},{"n":2,"at":24},{"n":3,"at":326}]
第2发距上一发间隔: 23ms（≈0 等待，即真机的约 5ms 立即重试）
第3发距上一发间隔: 302ms（= 超时时长，超时 abort 后零等待立即第三发）
冷却状态: {"blocked":false,"status":"ok","retryAt":null}
复核结果: {"ok":false,"error":"NO_INDEPENDENT_REVIEWER","pauseType":"no_independent_reviewer","quotaExhausted":false,"totalSpentCalls":3}
```
与真机「首发→约 5ms 立即重试→60s 超时→立即第三发」完全同构，且全程零冷却、走通用暂停而非额度暂停。

**修复后同一脚本输出：**
```
发送时间戳(ms，相对首发): [{"n":1,"at":2}]
冷却状态: {"blocked":true,"status":"rate_limited","retryAt":<now+30s>}
复核结果: {"ok":false,"error":"NO_INDEPENDENT_REVIEWER","pauseType":"paused_quota","quotaExhausted":true,"totalSpentCalls":1}
```

## 三、根因（三层叠加，逐层查清）

1. **zhipu.js 分类**：真机免费模型限流返回 HTTP 429 + 业务码 1305。classifyZhipuError 的 OVERLOADED 分支（1305 或 503）排在 429 分支之前 → 429+1305 被归 OVERLOADED。
2. **run.js 复核重试循环**：OVERLOADED/NETWORK/TIMEOUT 属「瞬时错误」，重试之间**零等待**（P1-8 只限次数不限时序）→ 429(1305) 后约 5ms 立即重发；第二发挂起 60s 超时（TIMEOUT 也是瞬时）→ 又零等待第三发。真机的「60s 后第三发」其实是超时 abort 后的立即重试，不是退避。
3. **quota.js 记账**：OVERLOADED/503 明确不记冷却（R5 防误判口径）→ 整条链零冷却、零退避，30s→60s→120s 短退避阶梯根本没被触发；池空后走通用暂停而非 paused_quota。

zhipu.js 适配器本身无重试（单发），排除。

## 四、修复与回归对照（每条 bug 一条回归）

| # | bug | 修复 | 回归 |
|---|---|---|---|
| B1 | 429+1305 归 OVERLOADED → 立即重试且零冷却 | zhipu.js：OVERLOADED 分支排除 status 429，429+1305 归 RATE_LIMIT（带 rate_limit 提示 → quota 短退避 30s）；503+1305 仍 OVERLOADED 不标耗尽 | R7C-I1（分类）+ R7C-I2（1305/1302 各：仅 1 发、30s 冷却、paused_quota、totalSpentCalls=1） |
| B2 | run.js 瞬时重试零等待、绕过 quota 退避；智谱无发数上限 | run.js：重试前若 res.retryAfterMs>0 或 quota 冷却 blocked → 不重发；智谱单次复核（含重试与多分块）最多 2 发，达上限换下一家 | R7C-I3（Retry-After 存在不立即重发）+ R7C-I4（持续 503 恰 2 发；多分块合计 2 发后换 Kiro 从第 0 块重审）+ R7C-I5（请求期间记入冷却后 TIMEOUT 也不重发，仅 1  call） |
| B3 | quota.js 短退避把显式 Retry-After=300s 压到 120s 上限（违反「Retry-After 有就按它」）；TIMEOUT 未显式排除耗尽记账 | quota.js：显式长 Retry-After 跳过短退避直接长冷却；TIMEOUT 显式列入不标耗尽 | R7C-I3（45s 原样、300s 原样）+ R7C-I6（TIMEOUT 零冷却、不算成功、纯超时池空走通用暂停不标 quotaExhausted） |
| O-A | 已完成项目再发同目标、负责人返回 0 子任务只报通用校验错误 | run.js proposeProjectDraft：PROJECT.md 托管段状态 completed 且 0 子任务 → 返回「该项目目标已完成，如需继续请写新目标或新建会话。」（leader.html 既有 detail 渲染直接显示） | R7C-I7（已完成+0 子任务→专门提示且零写手调用；running+0 子任务→仍通用错误不误报；已完成+正常计划→正常出草稿不误报） |

回归实现说明：R7C-I3 的 300s 例用真实时钟——适配器解析 Retry-After 的 resetAtMs 基于真实 Date.now()，假时钟（2023 年）会与之错位，属测试构造问题而非应用 bug（生产两侧同一时钟）。

## 五、测试结果

- `npm test`：**144 passed, 0 failed**（基线 137 + R7C-I1～I7 共 7 条）
- `npm run test:integration`：**38 passed, 0 failed, 4 skipped**（与基线一致；RUN_REAL_CLI/RUN_REAL_CODEX/RUN_REAL_ZHIPU 默认跳过，未运行任何真实调用用例）
- 修复前后各跑一次 /tmp/r7ci-repro.js（假 fetch），输出见上。

## 六、禁止项自查

- 未读、未写 .env 与任何登录凭证文件；未做任何真实智谱/CLI/Codex 调用（全部假 fetch/假执行器）。✓
- 未改 workers/codex.js、workers/autoclaw.js；未改任何 CLI/应用全局配置与 dsh 链接；未装 kiro-cli；未 codex logout。✓
- 只改任务行列出的文件与相关测试（test/round7i.js 新增、test/unit.js 注册、test/round7g.js 旧断言更新）。✓

## 七、剩余风险与观察（交 Muse）

- **O-1（口径说明）**：非智谱复核者（DeepSeek/Kimi/Qoder/CodeBuddy 等）的瞬时错误（503/断网/超时且无 Retry-After、无冷却）重试仍是 P1-8 的零等待最多 2 次，本轮未改（任务范围只要求 429/1302/1305 不立即重发与智谱 2 发上限）。这些渠道的 429/RATE_LIMIT 本就不在瞬时重试集合内，会记冷却换家。
- **O-2**：O-A 判定只认托管段「状态：completed」；round_limit（达轮限）不算已完成，仍走通用提示——与任务文案「已完成的项目群」一致。判定基于 PROJECT.md 托管段文本，若用户手改托管段状态可能影响判定（托管段本就由主进程维护，风险低）。
- **O-3**：智谱 2 发上限按「单次 runIndependentReview 调用」计；多分块场景第 1 块成功耗 1 发后，第 2 块只剩 1 发容错，失败即换家——符合「最多 2 发，仍失败换下一家」口径。