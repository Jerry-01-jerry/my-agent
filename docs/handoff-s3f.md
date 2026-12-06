# 交付 · S3F（开思考负责人被 4096 吃光 → 空正文）

## 要老板跑的命令（真跑，我这边没有 DSH 线的 key）

```
cd ~/Desktop/my-agent && node project/verify-s3.cjs
```

跑完把输出贴回来（脚本自己会写 `docs/real-run-s3.log`）。预期：DeepSeek 负责人第一次请求 `max_tokens=32768`（思考 + 正文总预算），正文能出来，`checkS3` 的两条（`draft.collapsibleDetails.roundtable`、圆桌事件 `status=verified`、roleCards 非空）都能拿到；`estimatedSpend` 从 35 分变成 **176 分**，所以卡片要一次性批 176 分才够「正常一次 + 截断重试一次」。

## 现场与根因（先查实，再动手）

`docs/real-run-s3.log` 里两条调用：

| 项 | 值 |
|---|---|
| provider / model | `deepseek` / `deepseek-v4-pro` |
| usage | input 3769、3686；**output 4096、4096** |
| error | `null`（接口是成功的，不是网络/密钥问题） |
| status | `failed`，报错原文 `模型输出为空。` |
| budget | `estimatedSpend 35 cny_fen`、`maxSpend 35`、`maxCalls 5`、`estimateRevision 1` |

链路：

1. `deepseek-v4-pro` 在负责人这条路上是**开思考**的（`project/run.js` 传 `leaderMode:true` → `providers/deepseek.js` 的 `buildBody` 发 `thinking:{type:'enabled'}`）。
2. `max_tokens` 在 DeepSeek 是**思考 token + 正文 token 的总预算**。`project/leader-budget.js:107` 的 `DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS = 4096` 被 `project/run.js:5232` 直接当负责人输出上限发出去 → 4096 全花在思考上，`content` 是空串，`finish_reason=length`。
3. 空正文到 `parseStrictJsonObject`（`project/run.js:704`）被当成 `INVALID_JSON / 模型输出为空。`——真正的原因（被截断）在这一层已经丢了，因为适配器那时候**没有把 `finish_reason` 带回来**。
4. 同一秒里看到两次调用，是既有的「负责人首答不可接受 → `outcomeOnly` 再问一次」路径，第二次同样是 4096，同样空 → 直接失败。
5. 卡上的 35 分也对得上：`ceil((16384×200 + 4096×800)/1e6) = 7` 分/次 × 5 次 = 35 分。也就是说**估算和真实调用用的是同一个 4096**，一处改两处都要动。

## 官方口径（来源）

<https://api-docs.deepseek.com/api/create-chat-completion>（2026-12 复核，已抄进 `docs/api-check.md` 第 1 节）：

- `max_tokens` 范围 **1–384K（393216）**；**不传时非思考默认 8K、思考默认 64K**（`reasoning_effort:max` 时 128K）。
- `max_tokens` 是「思考 + 正文」总预算 → 开思考时给 4096 必然把正文挤没。
- `finish_reason` 枚举：`stop` / `length` / `content_filter` / `tool_calls` / `insufficient_system_resource` / `aborted`；`length` = 被 `max_tokens` 截断。
- `reasoning_effort`：`none/low/high/max`（默认 `high`，`none` 关思考）；`thinking` 与 `reasoning_effort` 都不传 = **默认开思考**。
- `response_format: json_object` 下输出不是合法 JSON 时，服务端把内容**换成空格** → 空正文但 `finish_reason=stop`，这种加长重试没用（已单独做测试区分）。

## 改了什么

### 1. 新增 `project/output-limits.js`（一处定策略，全仓共用）

- 非思考：`DEFAULT_DRAFTING_MAX_OUTPUT_TOKENS = 4096`（老行为不变）。
- 开思考：负责人 **32768**；重试 **65536**；圆桌/讨论 **16384**（非思考 900）；复核按同厂商策略；全库摘要 **16384**（Kimi 取 `max(16000, 16384)`：Kimi 的 `max_tokens` 同样覆盖推理 + 正文，`docs/api-check.md:76` 要求 ≥16000；摘要正文只要几段话，不需要按负责人的 32768 估，免得一张卡上摘要预留把负责人预留挤掉）。
- `ALWAYS_THINKING_PROVIDERS = kimi / moonshot / minimax`；`deepseek` 按 `options.leaderMode` 判（普通聊天/路由仍然显式关思考，不动）。
- `isEmptyTruncated(res)` 只认 **`ok && 正文空 && finish_reason==='length'`**；`truncatedEmptyFailure()` 出人话错误。

### 2. `providers/chat-completions.js`：把 `finish_reason` 带回来

`providers/chat-completions.js:548` 记录 `finishReason`，`:570` 写进 `out.finishReason`。没有这个字段就没法区分「被截断」和「真空」。

### 3. `project/run.js`：负责人两档上限 + 截断才重试

- `project/run.js:5240` 起：负责人一次调用改成两轮循环，`attemptLimits = [32768, 65536]`；只有**空正文且 `finish_reason=length`** 才用 65536 重试一次；两次都空 → `LEADER_OUTPUT_EMPTY_TRUNCATED`，detail 是「负责人想太久没写完（思考用完了输出上限）……」并写出放过多少上限（32768 → 65536），不再只说「模型输出为空」。
- 顺带修一个既有漏账：`staleBeforeRequest` 直接 return 时预留没释放，现在先 `budgetLedger.abortUnsent(...)` 再返回。
- 同病灶的其他入口一并换成策略函数：复核（`:1636`、`:7805`、`:10674`、`:11027`，原来 4096 而 Kimi 复核永远开思考 → 必空）、Kimi 全库摘要（`:1916`，原来 4096）、圆桌/计划审查讨论（`:5464`，原来 900）、文字型子任务（`:10021`，原来 4096 + 开思考）。

### 4. 确认卡估算跟着真实调用走（不再 35 分一跑就超）

`createPendingDraftingCard`：负责人单次按 `leaderMaxTokens(32768)` 估、再单独加一份「重试余量」（`65536` 与 `32768` 的估算差 = 26 分），peers 按各自讨论上限估。

| | 旧 | 新 |
|---|---|---|
| 负责人单次估算 | 7 分 | 30 分 |
| 重试一次估算 | — | 56 分 |
| 卡上 5 次上限 | **35 分** | **176 分**（30×5 + 26） |

## 其他开思考厂商的检查结论

| 厂商 | 结论 |
|---|---|
| DeepSeek | 本轮根因，负责人/文字子任务按 `leaderMode` 判思考，已给 32768 / 重试 65536 |
| Kimi（moonshot） | 思考**常开**，负责人、摘要、复核、圆桌四处都是 4096/900 → 全部走策略（负责人/复核 32768、摘要/圆桌 16384），`providers/kimi.js` 自带的 `expandedMaxTokens` 不动 |
| MiniMax | 走通用 `chatCompletions`（`providers/chat-completions.js` 的 `serializeChatRequest` 不发 `max_tokens`），本身不会被 4096 卡住；按常开思考列入名单，将来加显式上限时自动吃策略 |
| 豆包 | `buildBody` 恒发 `thinking:{type:'disabled'}`，非思考，保持 4096 |
| 智谱 / 千问 / GPT | 各自 `max_tokens`/`max_completion_tokens` 字段走原样，非思考场景不变 |

## 测试

- 新增 `test/s3f.js`（6 项，`node test/s3f.js` → `6 passed, 0 failed`），已接进 `test/unit.js`：
  1. 策略纯函数（含 4096→8192 / 32768→65536 / 封顶 393216、只认「空 + length」）；
  2. 适配器把 `finish_reason` 带回来（本地 SSE 桩，验证请求体是 `thinking:enabled` + `max_tokens:4096`）；
  3. **桩复现真跑**：首调 <65536 就「只有思考 + length」→ 断言 `maxTokens` 序列 `[32768, 65536]`、全程 `leaderMode:true`、最终拿到草稿；
  4. 两次都被吃光 → `LEADER_OUTPUT_EMPTY_TRUNCATED` + 人话文案，且只调两次；
  5. 空正文但 `finish_reason=stop`（json_object 换成空格）→ **不**放大重试，仍报 `INVALID_JSON`；
  6. 未授权拿到卡时 `maxSpend.cny_fen = 176`，批卡重跑仍是 `[32768, 65536]` 且成功——证明估算与真实调用同口径、不会被 `SPEND_BUDGET_EXCEEDED` 拦死。
- `npm test`（串行跑完）：**957 passed, 0 failed**（12-05 00:07，Node v24.22.1）。新增 S3F 6 项全绿；S3F 抬上限后顺带发现两处旧夹具的额度写死在旧口径上，一并按新策略修正：
  - `test/r10-budget.js` 的 `card-np-draft`：`maxSpend` 50 → 200、各 `paidGrant.maxSpend` 25 → 80（开思考负责人单次预留 ~30 分，旧额度会在预留处被 `SPEND_BUDGET_EXCEEDED` 挡住，测不到原本要测的路径）；
  - `test/r10-intent.js` P3-3 不用改：摘要上限定在 16384（Kimi 官方下限 16000 + 摘要正文短），预留 ~27 分仍在原卡 50 分内。
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**（真 Electron + 假 DeepSeek/Kimi 服务；7 条是按设计默认跳过的真实厂商冒烟）。
  - 本机跑这条要把 `ELECTRON_RUN_AS_NODE` 去掉：`cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE npm run test:integration`。带这个变量时 electron 会按纯 Node 跑 `test/integration.js`，第一行 `app.setPath` 就报 `Cannot read properties of undefined (reading 'setPath')`（与本行改动无关，是 agent 运行环境注入的变量）。

## 遗留 / 已知边界

1. **没有自动降思考强度**：B 方案（把 `reasoning_effort` 降到 `low`）只是省钱，不是「够用」；本轮取「给足上限」，思考强度仍由负责人自身档位决定。若老板想更省，可在卡上把 `reasoningEffort` 调到 `low`（改一行策略即可）。
2. 重试**计一次调用**（卡上 5 次够用），不额外加次数上限；极端情况下同一张卡最多花 176 分。
3. `response_format: json_object` 导致的「空格正文」不重试（官方说明这是服务端替换，不是长度问题），仍按 `INVALID_JSON` 上报，也不会误报成「想太久」。
4. `verify-s3.cjs` 本身没改（它只看 `draft`/圆桌，逻辑仍成立）；真跑要老板执行。
