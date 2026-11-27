# R9-UI2 交付：群聊「先一起说、再互相回应」

执行者：DSH（DeepSeek Harness 桌面版）· DeepSeek V4.1 Flash · 标准模式 + High
交付时间：2026-11-26 18:18

## 起因

老板 11-26 17:49：群里几个 AI 现在是一个接一个说话（`group-chat.js` 的 `executeQueue` 是 `while (queue.shift())` 串行调度，后一位能看到前一位同轮的回答），看起来像排队交作业，不像「几个 AI 一起聊」。要改成：第一轮所有人**同时**说、各自独立（互相看不到），全部说完后由老板点「让大家互相回应」，才进第二轮互相补充——既像群聊，又不自动烧钱（每多一轮就是每家一次调用）。

串行还带来两个体验问题：总耗时是各家耗时相加（3 家各 20 秒 = 一分钟才说完）；某一家卡住/超时会把整轮拖长，后面的人一直空等。

## 改了什么

### 1. group-chat.js（调度核心）

根因：`executeQueue` 只有一个 `while` 循环，逐个 `await prov.chat(...)`；取消也只有一个 `currentMessageId` 可标。

改法：

- **拆成两段调度**：`executeQueue(run)` 按 `run.parallel` 分发到 `executeParallelRound`（第一轮）或 `executeSerialRound`（第二轮及以后）。`send()` 建 run 时 `parallel: true`，`continueRound()` 建 run 时 `parallel: false`，所以「第二轮可保持串行」按行要求保留：后一位能看到前一位本轮刚说的话。
- **抽出共用件**（避免两套调度各写一遍逻辑）：
  - `precheckMember(run, providerId)`：额度门禁（`quotaService.tryAcquireProbe` / `probeRecovery`）+ 可用性 `checkMemberReady` + provider 实例；跳过项返回 notice 数据，由调用方按成员顺序补气泡。
  - `compressOnce(run, flags)`：旧轮压缩整轮只做一次、最多通知一次（沿用原逻辑）。
  - `openMemberMessage(run, providerId, flags)`：建 streaming 气泡 → emit `message-add` → `buildGroupMessagesWithMeta` 重建历史（含截断提示）。
  - `callMember(run, turn)`：`prov.chat` + 结算（失败/工具调用/成功/Kimi 私有回灌），返回 `'ok' | 'failed' | 'cancelled'`。
- **并行轮顺序**：先并发跑完全员预检 → 再**同步**把所有人的气泡都建出来（所以 UI 上气泡同时出现，不是一个个冒）→ 再并发发起 `prov.chat`。历史在发起请求前重建，此时同轮其他人只是 `streaming`，被 `status === 'complete'` 过滤掉，天然「互相看不到」。
- **失败/超时只影响自己**：`callMember` 里每个成员的失败只把自己那条置 `failed` 并加自己的说明行，`Promise.all` 里 `.catch()` 兜底，一家抛错不打断别家；总耗时≈最慢一家。
- **取消一次停全部**：`stop()` 原来只处理 `run.currentMessageId` 一条，改为把 `messages` 里本 run 所有 `streaming` 的回复都置 `cancelled` 并逐条 emit；在途 `prov.chat` 用同一个 `run.controller` signal，一次 `abort()` 全部中止。迟到 chunk / 迟到结算仍被 `isRunActive(run) || msg.status !== 'streaming'` 拦掉（并行下不再依赖单个 `currentMessageId`）。
- **Codex 单进程**：新增模块级 `codexChain` + `withCodexGate(providerId, fn)`，`providerId === 'openai'` 的调用串成一条链，前一个进程结算后才进下一个；并行轮里其他家不受影响。
- **提示词**：`buildSystemPrompt(targetLabel, { ..., parallel })` 新增并行分支——「本轮所有成员同时独立作答，你看不到其他成员本轮的回复」，不再说「你是本轮第一位发言的成员」、也不要求「结合前面的讨论」。`buildGroupMessagesWithMeta` 新增 `parallel` 参数透传。串行/继续讨论的旧分支一字未动。
- **状态**：`getState().activeRun` 增 `parallel` 字段（UI 与测试可判断本轮形态）。`continueRound` 的 NO_TOPIC 文案里的按钮名改成「让大家互相回应」。

保持不变：历史投影与签名格式（`[用户]` / `[成员名]` / `[本次轮流到]`）、预算裁剪与截断标记、失败文案 `formatMemberFailure`（「X 这轮没说上：…」）、`TOOLS_UNSUPPORTED`、Kimi 60s 滑窗、Kimi 私有回灌、外部计划占槽。

### 2. index.html（只改群聊气泡渲染与按钮）

- 按钮 `#group-continue` 文案 `让他们接着讨论` → **「让大家互相回应」**，加 title 说明「第一轮已结束；点一下让每位成员看到所有人的回答后再补充」。显示/禁用逻辑不变（`groupCanContinue && !running`）。
- `getSpeakingProviderId()`（单值）→ `getSpeakingProviderIds()`（返回 Set）：第一轮并行时可能多位同时在流式，成员栏现在会同时给多人挂「正在说」徽标（`isSpeaking = speakingIds.has(id)`）。
- 群聊模式按钮 tooltip「按顺序依次回复」→「第一轮同时作答，之后可让大家互相回应」。

### 3. 新建 test/r9-ui2.js（8 条，先红后绿）

- R9UI2-1 第一轮并行：三家延迟 60/80/120ms，总耗时 < 240ms（串行至少 260ms）、≥110ms；且「最后一家的开始时间 ≤ 第一家的结束时间」。
- R9UI2-2 各自独立：DeepSeek/Kimi 的历史里都没有对方的同轮回答；system 含「同时独立作答」，不含「第一位发言」「结合前面的讨论」。
- R9UI2-3 一家失败只影响自己：Gemini 返回 500，另两家 `complete`、Gemini `failed` + 一条「这轮没说上」说明，`completedRounds = 1`。
- R9UI2-4 取消全停：三家都在途时 `stop()`，三个 signal 全部 `aborted`、三个气泡全部 `cancelled`、`completedRounds = 0`、`canContinue = false`。
- R9UI2-5 不自动进第二轮 + 第二轮看到第一轮全部回答：第一轮结束后调用数仍是 2；`continueRound` 后，两位的第二轮请求都能看到第一轮的双方回答。
- R9UI2-6 @ 只并行被点名的两人（4 人勾选，只调 DeepSeek + Kimi）。
- R9UI2-7 气泡同时出现 + Codex 单进程：三条 `message-add(reply)` 全部早于任何一次 `message-update`；`maxInflightOpenai === 1`。
- R9UI2-8 UI 静态断言：按钮文案、旧文案已移除、`getSpeakingProviderIds()` 与 `speakingIds` 已接线。

### 4. test/unit.js（只加一行）

`test/unit.js:1039`：`await require('./r9-ui2').runR9Ui2Tests(test);`

### 5. 范围外必要改动（如实报备）

行里只列了 group-chat.js / index.html / 新 test/r9-ui2.js / test/unit.js，但下面两处旧断言**直接写死了串行语义**，不改就是「测试在替已被否决的旧行为作证」，只能最小改动：

- `test/group-chat.js`：
  - 「历史投影」用例：第 2 位 GPT 原先断言能看到 `[DeepSeek] DS第一轮` → 改为断言**看不到**（并行），并把「看到第一轮全部回答」的断言留给第二轮（继续讨论那段仍断 GPT 第二轮能看到 `[DeepSeek] DS第一轮` 与自己第一轮 assistant）。
  - 「首位发言者 system」用例：并行轮不再有「首位」，改为断言「同时独立作答」且不含「第一位发言 / 前面 / 别人 / 其他 AI 成员」；「继续讨论」仍有「结合前面的讨论」。
  - 「出错/工具调用/失效成员」用例：可用性预检从「轮到它时」提前到「发起前」，Gemini 改为一开始就掉线（`availabilityOf`），断言仍是不调用它、其余照常、说明行齐全。
  - 「停止发生在流中」用例：并行下 GPT 也会进场，改为断言两家都被 `abort`、两条都 `cancelled`、迟到 chunk 与迟到结算都不进历史。
- `test/integration.js`：
  - 群聊 UI 首次发送用例：两位同时发请求，到达顺序不再固定 → 改成按集合断言；Kimi 的第一轮 prompt **不得**包含 DeepSeek 同轮回答；把「能看到第一轮回答」的断言挪到第二轮（`dsContinuePrompt.includes('[Kimi]')`）。
  - 停止按钮用例：豆包在停止前已并行进场（且可能已经答完），`停止后不得再调用豆包` 改成「豆包已进场 + 停止后本 run 不得留下任何 `streaming`，仍在途的 DeepSeek 必须 `cancelled`」——已答完的保留回答，符合「取消 = 停掉在途」的语义。
  - 两处用例标题里的旧按钮名同步改成「让大家互相回应」。

## 测试结果

| 项目 | 结果 |
|---|---|
| 新用例（test/r9-ui2.js） | 先红 **3 passed / 5 failed**（把 `parallel` 拨回 false 且还原旧按钮与 `speakingId` 的副本上跑）→ 绿 **8 passed / 0 failed** |
| `node test/group-chat.js` | 16 passed / 0 failed |
| `npm test` | **357 passed / 0 failed**（基线 349 + 新增 8） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **42 passed / 0 failed / 7 skipped**（与基线一致） |

红测证据：`/tmp/r9ui2-red`（仓库副本，`group-chat.js` 的 `parallel: true` → `false`，`index.html` 还原旧按钮文案与单值 `speakingId`）运行 `node test/r9-ui2.js` → R9UI2-1/2/4/7/8 失败，3 条通过（失败隔离、不自动进第二轮、@ 过滤在串行下也成立，所以它们不构成并行证据，真正的并行证据是 1/2/7）。

## 边界与已知取舍

- 第二轮（「让大家互相回应」）仍按固定顺序逐个发言：后一位能看到前一位本轮刚说的话，行里允许「第二轮可保持串行」，这样成本与可读性都更好；`continueRound` 不沿用上一轮 @。
- 并行轮里 `run.currentMessageId` 保持 `null`（没有「当前唯一发言者」），取消改按 runId 批量处理；串行轮行为未变。
- Codex 排队：并行轮里若 GPT 与别家同时开始，GPT 的 CLI 进程仍只起一个；跨轮本就串行。
- 已答完的成员不会被「停止」擦掉（停止只取消仍在途的），这是有意的——用户看到的内容不该因为点了停止就消失。
- 未做真机 Electron 截图：并行轮的 UI 行为由集成测试覆盖（两位成员气泡作者顺序、停止后 DOM 里 `[data-status="cancelled"]` 节点、`#group-continue` 可点后进入第二轮的实际请求内容）。

## 验收建议

1. `npm test` 看 357；`env -u ELECTRON_RUN_AS_NODE npm run test:integration` 看 42 + 7 跳过。
2. 真机：勾 2–3 位成员发一句 → 气泡应同时出现、同时流出、侧栏多人同时「正在说」；点「停止」应全部停下；等全部说完点「让大家互相回应」→ 第二轮第一位就能看到第一轮所有人。
3. 只改了一家时（如 Codex 未登录）点发送：其他人照常答完，只有 Codex 那格是失败说明行。
