# my-agent 第四轮真机验收报告（任务板 R4-C · AutoClaw 执行）

- **验收日期**：2026-11-22
- **执行者**：AutoClaw（Auto 0.40x，按任务板规则：真机测试，不改代码）
- **依据**：`tasks/BOARD.md` R4-C 行、`tasks/09-round4.md`、`docs/handoff-r4-a.md`（R4-A 交付）、`docs/handoff-qoder-r4.md`（R4-B 复核）
- **范围**：①真机验收第四轮新界面（5 头像真实状态 / 点头像增减成员 /「正在说」标记 / 900px 窄窗）；②真实调用：Gemini、豆包各一条单聊，五家群聊一轮，Gemini 联网题（P1-3 记录）
- **约束遵守**：仓库代码零改动；未读、未写 `.env`；未读任何登录凭证文件；未设置 `DEEPSEEK_MODEL`；本报告与全部记录**无任何真实 key**；真实调用控制在 10 次（见 §五）

---

## 一、结论总览

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 1 | 5 个头像的真实状态 | ✅ | **5 家全部 ready**（Gemini/豆包首次就绪），无灰显、无原因文案，缩写 DS/G/K/Ge/豆 正确 |
| 2 | 点头像增减成员 | ✅ | 点 Gemini 头像 `selected: true→false→true`，`aria-pressed` 同步翻转，其他成员不受影响 |
| 3 |「正在说」标记 | ✅ | 群聊轮转依次出现/消失，实测顺序 DeepSeek→GPT→Kimi→Gemini→豆包（时序 §四③） |
| 4 | 900px 窄窗 | ✅ | `scrollWidth=900=innerWidth` 零水平溢出；侧栏 96px、输入框 573px，不挤坏 |
| 5 | 豆包单聊 | ✅ | 真实回复成功，气泡带「豆」头像与「豆包 回复 · 手动选择」元信息 |
| 6 | 五家群聊一轮 | ✅（带 1 项环境问题） | 顺序/署名/头像全对；**首位发言（DeepSeek）直接作答，不再提「前面的人」**（R3 遗留表述歧义已消除）；Gemini 一家失败（§六，非界面问题） |
| 7 | Gemini 联网题（P1-3） | ➖ 按规则记录 | Gemini 调用失败自动回退 DeepSeek，回复无来源链接；P1-3 维持「无法验证」，不算失败 |
| 8 | 豆包报错记录 | ✅ 无错 | 豆包两次真实调用（群聊+单聊）全部成功，未报「模型不存在」或任何错误 |

**唯一待修问题（R4-P1）**：Gemini 三次真实调用全部失败（错误码 `HTTP` / `WEB_UNAVAILABLE`），原始 status/detail 被 main.js 回退路径丢弃、界面无法取证 —— 详见 §六。

---

## 二、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent` |
| 运行时 | Node 24，Electron 45.3.2（`npx electron . --remote-debugging-port=9222` 真实启动，即 `npm start` 本体 + 调试口） |
| 驱动方式 | CDP 连进**真实主窗口页面上下文**，全部操作走真实 UI 事件（模式按钮 click、成员头像 click、输入框 input + 发送按钮 click、`window.resizeTo` 真实窗口 resize）；状态取证用 `window.api.groupGetState`（与 UI 渲染同一条 IPC）+ DOM 读取 |
| 截图 | `Page.captureScreenshot` 对真实窗口视口截图，共 5 张 → `docs/r4-assets/r4c-0*.png` |
| 校验 | `npm test` / `npm run test:integration` 验收前后各跑一次（§七） |
| 限流保护 | Kimi 本轮仅 1 次调用（群聊 seq4），与上次调用间隔远大于 25 秒；遇错误只记录、不重试 |

## 三、provider 可用性快照（应用自报，验收开始时）

| provider | availability | 说明 |
| --- | --- | --- |
| DeepSeek | **ready** | key 已配置 |
| GPT (CLI) | **ready** | Codex CLI 已登录 |
| Kimi | **ready** | key 已配置 |
| Gemini | **ready** | key 已配置（本轮首次就绪；但真实调用失败，见 §六） |
| 豆包 | **ready** | key 已配置（本轮首次就绪，调用成功） |

对比 R3：Gemini/豆包从「unavailable · 未配置 key」变为 ready —— 侧栏头像状态真实反映了 `.env` 的新配置，**预检显示与真实 key 存在性一致**。

## 四、真机界面验收（逐项 + 截图）

### ① 5 个头像的真实状态 — ✅（[r4c-01-avatars.png](docs/r4-assets/r4c-01-avatars.png)）

初始窗口 900×700 真实打开，侧栏自上而下：模式入口「自动」（`aria-pressed=true`）/「群聊」；5 个成员圆形头像（DeepSeek `DS` / GPT `G` / Kimi `K` / Gemini `Ge` / 豆包 `豆`）；底部「负责人」（`#open-leader`）与「重新检查」（`#recheck`）。

DOM 取证 5 项均为：`availability="ready"`、灰色滤镜 `none`、`member-sub` 原因文案为空、横幅 `#banner` 隐藏 —— **真实状态与 key 配置一致，无一处灰显误报**。

### ② 点头像增减成员 — ✅（[r4c-02-members-toggle.png](docs/r4-assets/r4c-02-members-toggle.png)）

切「群聊」模式：副标题变「五模型 · 群聊模式」，5 家 **首次进入默认全选**（`selected=true`）。真实点击 Gemini 头像：`selected: true→false`、`aria-pressed: true→false`（截图记录该状态，Gemini 头像呈未选样式）；再点一次恢复 `true/true`；其余 4 家 selected 全程不变。

### ③「正在说」标记 — ✅（[r4c-03-speaking-1st.png](docs/r4-assets/r4c-03-speaking-1st.png)、[r4c-04-speaking-2nd.png](docs/r4-assets/r4c-04-speaking-2nd.png)）

群聊发送议题后以 120ms 轮询捕捉 `data-speaking`，实测标记出现顺序（相对发送时刻）：

```
deepseek @ 5.4s → openai @ 6.2s → kimi @ 17.3s → gemini @ 25.2s → doubao @ 28.0s
```

截图 r4c-03 为第一位（DeepSeek）头像外圈高亮 + 流式气泡「发言中…」；r4c-04 为第二位（GPT）接管时同一标记已移到 GPT 头像。发言结束后标记全部消失（监视脚本以「停止按钮隐藏 + 无 speaking 元素」连续 3 次确认后退出）。

### ④ 900px 窄窗 — ✅（[r4c-05-narrow-900.png](docs/r4-assets/r4c-05-narrow-900.png)）

`window.resizeTo(900, 700)` 真实窗口尺寸调整（`innerWidth` 实测 900）。取证：`scrollWidth=900`（**无水平溢出**）、侧栏 96px、composer 772px、输入框 573px —— 输入框与「让他们接着讨论/发送」按钮排布完好，与 R4-A 集成测试断言的真机行为一致。

## 五、真实调用测试（共 10 次：DeepSeek 3、GPT 1、Kimi 1、Gemini 3（全败）、豆包 2）

### ① 单聊

- **豆包 — 成功 ✅**：切「单聊 · 豆包」，发「用一句话介绍你自己。」→ 真实回复「我是运行在你 Mac 上的私人助手，能帮你查看和整理本地文件，并直接回答问题。」气泡带 `豆` 头像，元信息「豆包 回复 · 手动选择」。
- **Gemini — 失败（环境问题，已记录）**：切「单聊 · Gemini」同题 → 状态行「**Gemini 接口错误，已回退 DeepSeek**」→ DeepSeek 正常回答。**回退链路行为正确**（预检 ready 但真实调用失败时自动降级，不阻塞用户）。

### ② 五家群聊一轮 — ✅

议题：「每人用一两句话推荐一种适合午后提神的饮品，说出理由。不要重复别人提过的。」

| seq | 作者 | 状态 | 要点 |
| --- | --- | --- | --- |
| 2 | DeepSeek | complete | **首位发言直接作答**（推荐冷泡绿茶），全文无「前面 / 别人 / 其他成员」字样 —— **R3 遗留的「首发言者提『前面的人』」表述歧义已由 R4-A 提示词修正真机消除** |
| 3 | GPT | complete | 推荐冰美式；署名「GPT」+ `G` 头像正确 |
| 4 | Kimi | complete | 推荐冰镇柠檬气泡水；署名正确；本轮唯一一次 Kimi 调用，无 429 |
| 5 | Gemini | failed | errorCode=HTTP，红条「**Gemini 这轮没说上：接口错误**」（§六） |
| 6 | （系统说明） | complete | 「Gemini 这轮没说上：接口错误」——应用为失败成员插入的说明消息，authorId=gemini，文案友好、位置正确 |
| 7 | 豆包 | complete | 推荐无糖薄荷红茶；**豆包群聊真实成功**，署名「豆包」+ `豆` 头像正确 |

`groupGetState`：`completedRounds=1`、运行结束后 `activeRun=null`，一轮即止，无自动二轮。

### ③ Gemini 联网题（P1-3 记录）

经 `window.api.chat(..., "gemini")` 直发（与单聊同一条 IPC）：返回 `fallback={from:"gemini", to:"deepseek", error:"WEB_UNAVAILABLE"}`，由 DeepSeek 如实回答（「我没有联网工具，搜不了新闻」），`sources` 为空。**P1-3 维持「无法验证」**：不是 Gemini 回答不带来源，而是 Gemini 根本没回答成功；来源为空按任务定义记录结果、不算失败。

### ④ 豆包报错记录

豆包两次真实调用（群聊 seq7 + 单聊）均成功，未出现「模型不存在」或任何错误码，无需记录错误。

## 六、R4-P1：Gemini 三次真实调用全部失败（新问题，建议修复）

| 次序 | 路径 | 错误码 | 结果 |
| --- | --- | --- | --- |
| 1 | 群聊发言（chatCompletions，OpenAI 兼容端点） | `HTTP` | failed → 应用插入说明消息 |
| 2 | 单聊手动选 Gemini（chatCompletions） | `HTTP` | 自动回退 DeepSeek |
| 3 | 联网题（interactions SSE 端点，mode:'web'） | `WEB_UNAVAILABLE` | 自动回退 DeepSeek |

**已排除的可能**：

1. **模型名**：默认模型 `gemini-3.8-flash` 官方存在（[Gemini 3.8 Flash 模型卡，2026-09](https://deepmind.google/models/model-cards/gemini-3-8-flash)），非 P1-1 同类问题。
2. **本机网络**：同机同网络豆包（同 chat-completions 路径）两次成功。
3. **key 未配置**：应用预检 ready（key 存在）。
4. **429 限流 / 401-403 鉴权 / 402·5xx·配额关键词**：`chat-completions.js` 的 `normalizeHttpError` 会把这些分别归为 `RATE_LIMIT` / `AUTH` / `QUOTA`，而实测归入的是**兜底的 `HTTP` 分支** —— 即 status 大概率是**未列举的 4xx（典型如 404）**，或 400 但 body 不含 INVALID_ARGUMENT/invalid 字样。

**取证受阻点（建议一并修复）**：`normalizeHttpError` 返回的 `detail`（原始错误体文本 `safeErrorText(data)`）在 `main.js` 回退组装（`fallback={from,to,error}`）和 `emit` 时被丢弃；`group-chat.js` 消息投影也不含 detail —— 因此**界面与 IPC 均拿不到原始 status/message**。本报告按板规不改代码，无法进一步定位。这与 R2 已记录的 P1-2（Gemini 错误 detail 丢失）同类，建议修复时统一让 provider 层错误透出 `{status, detail}`。

**给 Muse / DeepSeek 的复现建议**：用真实 GEMINI_API_KEY 对 `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` 与 `/v1beta/interactions` 各发一次最小请求，先看原始 status（大概率 404 或 400 带 quota/flag 类 message），再决定改模型名、端点还是请求体。

## 七、校验结果（板规 5）

- `npm test`（单元）：验收前 **59 passed, 0 failed**；验收后 **59 passed, 0 failed**（一致）。
- `npm run test:integration`（集成）：验收前 **25 passed, 0 failed**；验收后 **25 passed, 0 failed**（一致）。
- 验收期间代码零改动，两套校验前后完全一致。

## 八、限流与异常记录

- Kimi：本轮仅 1 次真实调用（群聊 seq4），无 429、无重试。
- Gemini：3 次调用 3 次失败（§六），均被应用按设计自动回退/说明，未重试。
- 全程无 TIMEOUT / AUTH / QUOTA / 崩溃；应用退出后检查 `pgrep -f codex`：匹配到的进程全部属于用户桌面 ChatGPT.app 自带组件（启动于测试之前 21:52），**被测应用未留下任何 codex 进程**。

## 九、清理确认

- `/tmp/r4c-cdp.js`（CDP 驱动脚本）、`/tmp/r4c-app-main.log`（应用日志）、`/tmp/r4c-targets.json` 已删除。
- 被测应用进程已退出（无 9222 监听残留）。
- 仓库改动仅：本报告（新增）+ `docs/r4-assets/r4c-0*.png` 共 5 张截图（新增）+ 任务板 R4-C 行状态（`可做` → `待验收`）。代码零改动。
