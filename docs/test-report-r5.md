# my-agent 第五轮真机验收报告（任务板 R5-C · AutoClaw 执行）

- **验收日期**：2026-11-22 23:39–23:58
- **执行者**：AutoClaw（Auto 0.40x，按任务板规则：真机测试，不改代码）
- **依据**：`tasks/BOARD.md` R5-C 行、`tasks/10-round5.md`、`docs/handoff-r5-a.md`（R5-A 交付）、`docs/handoff-qoder-r5.md`（R5-B 复核，§五「给 R5-C 的备注」）
- **范围**：①自动模式联网题派 GPT 联网并显示来源；②手动 Gemini 联网显示「额度不足」真实原因；③负责人派 1 条 research 任务给 GPT；④消息队列编程问题不联网；⑤测试后无残留 codex 进程
- **约束遵守**：仓库代码零改动；未读、未写 `.env`；未读 `~/.codex/` 下任何凭证文件（进程清单里的路径仅为 `ps` 输出，非文件读取）；未运行 `codex logout`；真实调用共 10 次（§四），Kimi 0 次（间隔约束自动满足）；本报告与全部记录**无任何真实 key**

---

## 一、结论总览

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 1 | 自动模式「今天有什么科技新闻」→ GPT 联网 + 来源 | ✅ | 32 秒真实返回 2026-11-22 当天 3 条新闻；气泡下「来源：…」行恰好 20 条（extractSources 上限生效）；元信息「GPT 回复 · 总调度分给 GPT」，无回退（§三①） |
| 2 | 手动 Gemini 联网 → 「额度不足」真实原因 | ✅ | 步骤行「Gemini 额度不足（本次未联网），已回退 DeepSeek」+ 灰色小字 `HTTP 429：You exceeded your current quota…`（真实原因透出、截断 ≤200 字、无 key）+「本次未联网，改由 DeepSeek 普通回答。」+ DeepSeek 如实声明无联网工具（§三②） |
| 3 | 负责人派 research 任务给 GPT，只派 1 条子任务 | ✅ | 计划草案 plan-1 (rev 1) 恰好 1 个子任务（T1·GPT·联网查资料/公开联网检索）；确认派发后 status=succeeded（尝试 1/2）、首轮审核通过、负责人总结生成，工人结果与 20 条来源均落盘（§三③） |
| 4 | 「帮我把今天写的消息队列代码改一下」→ 不联网 | ✅ | 自动路由 code 类别 → openai **mode:'chat'**（普通 Codex CLI，web_search=disabled 为设计内行为）；界面无来源行、无「本次未联网」提示、无回退，回复为正常编程追问（§三④） |
| 5 | 测试后无残留 codex 进程 | ✅ | 退出应用后 `ps` 全量核对：codex 匹配进程全部为用户桌面 ChatGPT.app 自带组件（启动于测试前约 2 小时，含 `/Users/a1/.codex/computer-use/…` 亦为其子组件）；无任何被测应用派生、测试窗口期启动的 codex 进程存活（§三⑤） |

**5 项全部通过，未发现新 bug。**

---

## 二、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent` |
| 运行时 | Node 24，Electron 45.3.2（`npx electron . --remote-debugging-port=9222` 真实启动） |
| 驱动方式 | CDP 连**真实页面上下文**（主窗口 index.html + 负责人窗口 leader.html 两个 page target），全部操作走真实 UI 事件：成员头像 click、输入框 input 事件 + 发送/生成/派发按钮 click；状态取证用 `window.api.getProviderStatus` / `window.leaderApi.getState`（与 UI 渲染同一条 IPC）+ DOM 读取 |
| 截图 | `Page.captureScreenshot` 对真实窗口截图，共 3 张 → `docs/r5-assets/r5c-0*.png` |
| 校验 | `npm test` / `npm run test:integration` 验收前后各跑一次（§五） |
| 限流保护 | Kimi/豆包本轮 0 次调用；Gemini 仅 1 次（预期失败样本）；无重试 |

应用自报可用性快照（验收开始时）：DeepSeek / GPT (CLI) / Kimi / Gemini / 豆包 全部 **ready**，与第四轮一致。

---

## 三、真机测试逐项（附证据）

### ① 自动模式联网题 → GPT 联网 + 来源行 — ✅（[r5c-01-gpt-web-sources.png](docs/r5-assets/r5c-01-gpt-web-sources.png)）

自动模式（`五模型 · 自动分派`）发送「今天有什么科技新闻」→ **32 秒**返回真实联网结果：

- 回复正文为 **2026-11-22（当天）** 科技简报 3 条：图灵量子长沙封测中心启用（上海证券报）、蓝思科技人形机器人上产线（中国基金报）、AI 网络攻击风险（Axios），每条带 markdown 来源链接；
- 气泡下方「来源：标题 (URL)」行**恰好 20 条**（`extractSources` 20 条上限在真机打满生效），无 `images.openai.com` 等静态资源混入；
- 元信息：「GPT 回复 · 总调度分给 GPT」，无回退、无「本次未联网」提示；
- 路由依据：命中 `WEB_PATTERN`（今天…新闻）→ `CATEGORY_MAP.live` = `{provider:'openai', mode:'web'}`，与 R5-A 交付的单测断言一致。

### ② 手动 Gemini 联网 → 「额度不足」真实原因透出 — ✅（[r5c-02-gemini-quota-fallback.png](docs/r5-assets/r5c-02-gemini-quota-fallback.png)）

点左侧 Gemini 头像切手动单聊（`单聊 · Gemini`、`aria-pressed=true`），发同一联网问题 → **2 秒**返回，界面依次出现：

1. 步骤行：「**Gemini 额度不足（本次未联网），已回退 DeepSeek**」；
2. 同行下方灰色小字（`.error-detail`，textContent 纯文本）：`HTTP 429：You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. …` —— **真实错误原因首次在界面可见**（R4-P1 的「detail 丢失」已修复），内容截断 ≤200 字、不含任何 key；
3. 步骤行：「本次未联网，改由 DeepSeek 普通回答。」；
4. DeepSeek 回退回复，如实声明「我这边没有联网工具，查不到实时新闻」；元信息：「**DeepSeek 回复 · Gemini 额度不足，已回退**」。

归类核对：429 + quota 关键词 → `QUOTA`（不是 RATE_LIMIT），与 R5-B 修复后的 `normalizeHttpError` 行为一致；手动 Gemini web 失败直接跳 DeepSeek（不绕回 GPT），回退链行为正确。

### ③ 负责人派 research 任务给 GPT，只派 1 条子任务 — ✅（[r5c-03-leader-research-done.png](docs/r5-assets/r5c-03-leader-research-done.png)）

点「负责人」真实按钮打开负责人窗口（徽标「当前负责人：GPT (codex-cli)」，为 codex 可用时的默认负责人模型），输入「调研一下今天科技行业有什么值得关注的动态…只需要调研这一件事，不要拆成多个任务。」：

- **草案阶段**：plan-1 (rev 1)「今日科技行业动态速览」——**恰好 1 个子任务** T1，徽标 `GPT` + `联网查资料` + `公开联网检索`（capability=publicWeb，provider=openai，与 config.json `leader.preferences.research` 首选 openai 一致）；草案待确认，**确认派发前零工人调用**（负责人日志明示「确认无误后点击"确认派发"才会调用团队成员」）；
- **执行阶段**：点「确认派发」→ T1 `succeeded`（尝试 1/2、版本 v1）→ 首轮审核「通过（提交了 3 条中文科技动态…末尾附上来源链接）」→ 负责人总结生成；`getState().lastPlanRun`：`status=complete`、tasks 数组长度 1；
- **工人结果**：T1 `result` 为 2026-11-22 当天科技简报（美国 AI 关键基础设施风险评估 / BepiColombo 入轨水星等），`sources` 数组 **20 条** `{title,url}`，与单聊来源格式一致。

### ④ 「帮我把今天写的消息队列代码改一下」→ 不联网 — ✅

自动模式发送 → 15 秒返回，回复为 GPT 的正常编程追问（「把今天写的消息队列代码贴过来，再说下你想改哪里…」）：

- **无来源行、无「本次未联网」提示、无回退** —— 联网三要素均未出现，即未走 web 路径；
- 元信息「GPT 回复 · 总调度分给 GPT」；路由为分类器判 `code` → `CATEGORY_MAP.code = {provider:'openai', mode:'chat'}`（普通 Codex CLI，`web_search="disabled"`，read-only 沙箱不变）——**派给 GPT 而非 DeepSeek 是当前路由表的设计内行为**（R5-A 改版后 code 类别首选 openai），本项验收点是「不联网」而非「派给谁」，故判通过；
- R5-B 修复的「消息队列」负向前瞻真机生效：同样的「今天…消息」句式在①触发联网、在本项不触发，区分正确。

### ⑤ 测试后无残留 codex 进程 — ✅

测试期间 `ps` 全量快照（app 运行中）+ 退出应用后复查，两份快照的 codex 匹配集合**完全一致**，全部为 ChatGPT.app 自带组件（etime ≈ 1h54m，启动于本次测试之前；父进程链均在 `/Applications/ChatGPT.app` 内，含 `/Users/a1/.codex/computer-use/…/SkyComputerUseService` 亦为 ChatGPT.app 子组件）。**无任何测试窗口期（23:39–23:57）新起的 codex 进程存活**；`kill -TERM` 后 9222 调试口确认关闭。

---

## 四、真实调用统计（共 10 次，调用最少）

| provider | 次数 | 用途 | 结果 |
| --- | --- | --- | --- |
| DeepSeek | 3 | 测试①④各 1 次自动分类（mode:route）+ 测试②回退回答 | 全部成功 |
| Gemini | 1 | 测试②联网（免费 key 预期失败样本） | 429 quota → `QUOTA`（按设计归因，非缺陷） |
| GPT (Codex CLI) | 6 | 测试④普通对话 1 + 测试①联网 1 + 测试③负责人 propose/审核/总结 3 + 工人 T1 联网 1 | 全部成功 |
| Kimi | 0 | 未涉及 | ——（≥25s 间隔约束自动满足） |
| 豆包 | 0 | 未涉及 | —— |

无 AUTH / TIMEOUT / 崩溃；失败仅 Gemini 1 次且为**本项测试的预期样本**（免费 key 无联网额度，用于验证错误归因与回退链）。

## 五、校验结果（板规 5）

- `npm test`（单元）：验收前 **68 passed, 0 failed**；验收后 **68 passed, 0 failed**（一致）。
- `npm run test:integration`（集成）：验收前 **28 passed, 0 failed**；验收后 **28 passed, 0 failed**（一致）。
- 验收期间代码零改动，两套校验前后完全一致；基线数值与 R5-B 交付记录（68 + 28）相符。

## 六、观察与备注（不阻断验收）

1. **来源质量取决于 Codex web_search 本身**：①中 20 条来源含少量聚合站（如 sflood.com、pepebot.com），应用层的 extractSources 只负责提取/去重/上限/静态资源过滤，均正确执行；来源质量属上游搜索行为，非本轮改动范围。
2. **detail 截断**：②中灰色小字在 200 字处截断加「…」，与 sanitizeErrorDetail 规格一致；完整原始信息（如 quota 具体额度数字）仍只在服务端，界面看到的是截断版——符合「限 200 字」规格，如需更长可另议。
3. **负责人模型默认 GPT (codex-cli)**：徽标与派发锁定文案一致（「负责人模型已锁定为 GPT（codex-cli）」）；codex 不可用时回退 DeepSeek Pro 的行为已由 R3-D 真机验证，本轮未重复测试。
4. **测试③负责人侧真实调用 4 次**（propose + 工人 + 审核 + 总结）：计划运行机制本身（预检、依赖、停止恢复）R3-D 已验收，本轮只加了 research→GPT 联网这一条新路径。

## 七、清理确认

- `/tmp/r5c-cdp.js`（CDP 驱动脚本）、`/tmp/r5c-app-main.log`（应用日志，仅 2 行启动信息、无错误）已删除。
- 被测应用进程已退出（9222 无监听）；无残留 codex 进程（§三⑤）。
- 仓库改动仅：本报告（新增）+ `docs/r5-assets/r5c-0*.png` 共 3 张截图（新增）+ 任务板 R5-C 行状态（`可做` → `待验收`）。代码零改动。
