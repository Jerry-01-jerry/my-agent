# S3F2 交付：开思考负责人「计时 + 档位」两处收口

**老板重跑（第一行就是命令）**

```
cd ~/Desktop/my-agent && node project/verify-s3.cjs
```

跑之前建议先看一眼 `docs/real-run-s3.log` 的旧记录；这次两处都会在日志里留痕：调用不再 60 秒超时，档位写错会被纠正成该模型默认档并在通知区留一条「推理档位已纠正」。

## 一、真跑现场（prompt 里为什么失败）

12-05 00:28 那次：负责人 deepseek-v4-pro 开思考，`max_tokens=32768`，这次正文出来了（`outputTokens` 12541，`finishReason` 正常），紧接着整单失败：

```
deepseek:deepseek-v4-pro 不支持推理强度 default。
```

- 输出上限已经够了，S3F 那一刀是对的；坏在**档位**。
- `workers/index.js` 的 descriptor 里 `deepseek-v4-pro` 是 `supportedStrengths: ['low','medium','high']`、`defaultStrength: 'high'` —— **它没有 `default` 这一档**。
- 负责人为什么写 `default`：提示词的 JSON 示例里 `strength: 'default'`（`project/run.js:6206`）就是给 `providerId: 'openai' / model: 'codex-cli'` 写的，而「就绪成员」清单只列了 id / 模型 / 额度 / 能力，**一个字都没提每个模型支持哪些档位**；`【参考表汇总】`也只列余额与履历，没有档位。负责人只能照抄示例。
- 校验侧 `validateSelectionDeviation`（`project/leader-budget.js:2300`）读到 `default` 不在 `supportedStrengths` 里就 `UNSUPPORTED_STRENGTH` 整单拒绝——负责人已经花掉的 12541 个输出 token 白花。

结论：**提示词给的档位信息和校验用的档位来源不是同一份（提示词根本没有），校验又只认死理**。

## 二、改法

### 1) 提示词与校验共用同一份 descriptor

- 就绪成员清单改成按「成员:模型」取 descriptor 并带出档位（`project/run.js`，`strengthHint`）：同一成员有多个模型时（`deepseek-v4-pro` 默认 high、`deepseek-flash` 默认 low）不会串档：

```
- deepseek（DeepSeek，模型 deepseek-v4-pro，额度：DeepSeek API 按量，能力：[projectRead, projectWrite, text, review]，档位：[low/medium/high]（默认 high））
```

- `【参考表汇总】`每行补 `档位:low/medium/high(默认high)`，与上面同源。
- 契约文案写明规则：

> `strength` 只能从该成员括号里的「档位」中选（如 deepseek-v4-pro 只有 low/medium/high，没有 default，默认 high）；写错程序会按该模型默认档纠正并记一笔，但尽量一次写对。

### 2) 校验只纠正不拒绝

`project/leader-budget.js` 的 `validateSelectionDeviation`：

```js
const requestedStrength = selected.strength || entry.defaultStrength;
let chosenStrength = requestedStrength;
let strengthAdjusted = null;
if (!entry.supportedStrengths.includes(chosenStrength)) {
  const fallback = entry.defaultStrength || entry.supportedStrengths[0] || null;
  ...
  strengthAdjusted = { from: chosenStrength, to: fallback, supported: entry.supportedStrengths.slice() };
  chosenStrength = fallback;
}
```

- 返回值多一个 `strengthAdjusted`；`ok` 仍是 `true`，草稿不因档位整单失败。
- 调用处 `checkAutonomySelections`（`project/run.js`）在纠正时写一条通知：
  `推理档位已纠正：deepseek/deepseek-v4-pro 不支持 default，按该模型默认档位 high 执行（可选：low/medium/high）。`
- 只有「连默认档都没有」这种病态 descriptor 才保留 `UNSUPPORTED_STRENGTH`。

### 3) 计时：复查 Muse 的放宽 + 补空闲断流

Muse 12-05 00:20 的改动（`providers/chat-completions.js`）：调用方没给 `timeoutMs` 且 `maxTokens > 4096` 时，整体时限 = `max(60s, ceil(maxTokens/50) 秒)`。**方向对，32768 → 656 秒够一次长思考**，但只有整体时限会把「流卡死」也一起等满 11 分钟。

复查后收口成两个纯函数（可测）：

```js
function chatRequestTimeoutMs(options)  // 显式 timeoutMs 优先；route 仍 5s；否则 max(60s, maxTokens/50 秒)
function chatIdleTimeoutMs(options)     // 默认 120s，可 options.idleTimeoutMs 覆盖，0 = 关
```

- 流循环里每收到一块就 `refreshIdle()`；连续 120 秒没有任何字节 → abort，返回 `TIMEOUT` + `detail: 流式响应 120 秒没有新数据，已中止并释放等待。`
- 开思考模型会持续吐 `reasoning_content` delta，正常不会被这条误杀；真卡住时不必等到整体时限。
- `finally` 里两个 timer 都清掉。

## 三、测试

新增 `test/s3f2.js`（已接进 `test/unit.js`），5 项：

1. **S3F2-1** 时限策略：`4096→60s`、`32768→656s`、`65536→1311s`、`route→5s`、显式 `timeoutMs` 优先、空闲默认 120s。
2. **S3F2-2** 假 SSE 流吐一帧后卡住：`idleTimeoutMs: 60` → `TIMEOUT`、detail 含「秒没有新数据」、**真的 abort 掉请求**、耗时 < 5s（不会等满 656s）。
3. **S3F2-3** 桩复现真跑现场：`deepseek-v4-pro` + `strength:'default'` → `ok:true`、`strength:'high'`、`strengthAdjusted={from:'default',to:'high',supported:[low,medium,high]}`（并且断言这份 snapshot 里 deepseek 确实没有 `default` 档）。
4. **S3F2-4** 写了列表外的档位（openai 写 `high`）→ 回落 `default`；写合法档位（deepseek `low`）→ 原样保留、无 `strengthAdjusted`。
5. **S3F2-5** 端到端桩：负责人返回 `strength:'default'` 的计划 → `proposeProject` **成功出草稿**、`task.strength==='high'`、通知区留下「推理档位已纠正」、提示词里就绪清单含 `档位：[low/medium/high]（默认 high）`、契约含「没有 default」。

结果：

- `node test/s3f2.js` → **5 passed, 0 failed**
- `npm test` → **962 passed, 0 failed**（12-05 00:52）
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **47 passed, 0 failed, 7 skipped**（本机必须去掉 agent 环境注入的 `ELECTRON_RUN_AS_NODE`，否则 electron 按纯 Node 跑会在 `app.setPath` 处报错）

## 四、遗留与提醒

- 档位纠正只发生在**校验入口**（draft / 修订 / 复核选择都走同一处），不会改负责人的原话；日志与通知里能查到 `from → to`，便于事后核对是不是提示词又漏了什么。
- `timeoutMs` 与 `idleTimeoutMs` 都可以由调用方覆盖；目前只有开思考负责人会拿到 >4096 的上限，普通对话仍是 60 秒。
- 真跑若再次出现空正文，`finishReason` 已随结果带出（S3F 改动），错误会区分「截断」与「json_object 空格」。
- 这一行没有跑任何 git 命令（`tasks/BOARD.md` 规则 8）。
