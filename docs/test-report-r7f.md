# my-agent 第七轮 F 步真机复测报告（任务板 R7-F · AutoClaw 执行）

- **验收时间**：2026-11-24 14:50–15:16（基线 14:50–14:56；真机 14:56:29–15:14:55，期间 ⌘Q 重启一次：15:05:51→15:06:07；清理与测后校验 15:14–15:16）
- **执行者**：AutoClaw（任务板 R7-F 行：短复测，不改代码，规则同 R7-D）
- **依据**：`tasks/BOARD.md` R7-F 行、`docs/test-report-r7.md` §六（P1-1 / P1-2 / O1 / O2 / O3）、`docs/handoff-r7-e.md`（R7-E 修复清单）
- **约束遵守**：仓库代码零改动（§五）；未读、未写 my-agent 的 `.env`，未读任何登录凭证文件；未运行 `codex logout`；Kimi 真实调用 **0 次**（间隔约束自动满足）；本报告与全部记录无任何真实 key（fetch 观测只记 URL / method / body.model / bodyBytes，进程采样只记命令行）
- **总判定**：**7 步全部通过，未发现新 bug。** R7-E 的五项修复（P1-1 / P1-2 / O1 / O2 / O3）在真机全部按预期工作；第六轮遗留的 P1-1 路由表污染在两轮完整循环中零复现。

---

## 一、结论总览

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 0 | 基线 + 启动 | ✅ | 基线 `npm test` **106/106**、`test:integration` **34/34**（exit 0）；14:51:30 首次启动被我的工具调用超时误杀（见 §七），14:56:29 重启成功（主进程 PID 67167）；注入返回 `envKeyNames: []`（47 个变量名中 0 个 key 类）、`CATEGORY_MAP.live = {openai, web}`（干净） |
| 1 | 闲聊联网（第 1 遍第 1 问） | ✅ | 14:58:19 发「今天有什么科技新闻」→ **GPT 联网 ~45s**，`web_search="live"` codex 进程（PID 67504，read-only 沙箱）、**20 条来源**、真实新闻正文 |
| 2 | 项目群同句不联网（×2） | ✅ | 15:00:58 经钩子建群 `~/Desktop/r7f-proj`；15:01:09 与 15:03:03 两问均出现步骤行「**项目群内已禁用联网模式（联网只在「闲聊」中使用），本次改走普通对话。」**→ DeepSeek 普通回答（如实说无法联网）、**0 来源**、期间无应用派生的 web 进程；fetch 观测各 1 次 deepseek-flash 聊天 POST（200） |
| 3 | 回闲聊仍联网（×2，共 3 次） | ✅ | 15:01:33、15:03:24 两问均 **GPT 联网成功**（44s / 38s，各 20 条新来源，累计 3 个来源框 60 行）；**每次项目群联网触发后 `CATEGORY_MAP.live` 复查均为 `{openai, web}`——P1-1 修复生效，路由表零污染** |
| 4 | 真点「改名」按钮 + 重启保留 | ✅ | 15:05:06 真实点击改名按钮 → **应用内模态框 `#rename-modal` 出现**（预填现名，P1-2 修复生效）；空名 → 内联报错「项目群名称不能为空。」；61 字符 →「项目群名称不能超过 60 个字符（当前 61 个）。」；合法名「r7f-项目群甲」→ 模态框关闭、左侧列表实时更新；⌘Q 重启后群名仍在，闲聊 6 条历史完整 |
| 5 | 项目群修 bug（预算 2 轮） | ✅ | 草稿 33s（read-only codex ×2，`--sandbox read-only` + `web_search="disabled"`）；**计划只有 T1 一个 projectWrite 子任务——没有任何独立复核/测试子任务，也无需「已省略」提示**（O2 的 SKILL 规则 7 直接生效）；确认卡六要素齐全；预算改 2 轮保存 rev 2；派发后 **第 1 轮即 completed（1/2 轮）**：测试 exit=0（isolated=sandbox-exec，596ms）、**复核恰好 1 次 deepseek-v4-pro（2194B）→ verdict=pass（与 GPT 异厂）**、**整个运行窗口 fetch 观测 0 次 deepseek-flash**（对比 R7-D 同期多 1 次 T2 flash 调用）；五段式总结 749 字符两窗逐字节一致（sha256 前 16 位同为 `de0db4920ddda146`）；PROJECT.md「**轮数：1/2（上限 2）**」+ A1–A3 全勾；应用外复跑 `npm test` exit=0 |
| 6 | 周重置 tooltip + 闲聊徽标 | ✅ | Codex tooltip 实测「**Codex 窗口：5h 26%（重置 15:53） · 周 13%（周重置 11-27 19:24）**」——非当天的周重置带 `MM-DD` 前缀（O1 修复生效；对比 R7-D 只显示「周重置 19:24」），当天的 5h 重置保持 `HH:MM`；负责人窗口切到闲聊后徽标实时变为「**闲聊（不绑目录）**」（O3 修复生效） |
| 7 | 清理 + 测后校验 | ✅ | 应用内真实点击「归档」→ 群入「已归档 (1)」、自动切回闲聊；退出后删除测试目录与 `spaces/`、`quota.json`（恢复测前状态，删前取证见 §五）；无残留进程（codex 18 行 = 启动前基线，全为 ChatGPT.app 自带组件）；测后 `npm test` **106/106**、`test:integration` **34/34** |

**R7-D → R7-F 五项修复对照**：

| 修复项 | R7-D 现象 | R7-F 真机结果 |
| --- | --- | --- |
| P1-1 路由表污染 | 项目群联网触发一次后，闲聊自动联网静默失效直至重启 | 两轮循环（项目群触发 ×2 → 闲聊联网 ×3）全程 `CATEGORY_MAP.live = {openai, web}` 未被改写，闲聊联网次次成功 |
| P1-2 改名按钮 | `window.prompt` 在 Electron 抛错，点击静默失败 | 真点按钮出模态框，校验/改名/重启保留全过 |
| O1 周重置缺日期 | 「周重置 19:24」易误读为当天 | 「周重置 11-27 19:24」带日期 |
| O2 独立复核/测试子任务 | 计划含 T2「复核」子任务，多 1 次 deepseek-flash 调用 | 计划 0 个复核/测试子任务（SKILL 规则 7 + 程序侧过滤），运行窗口 flash 调用 0 次，v4-pro 恰好 1 次 |
| O3 闲聊徽标 | 「项目群：闲聊」 | 「闲聊（不绑目录）」 |

---

## 二、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent`（非 git 仓库） |
| 运行时 | Electron 45.3.2；系统 Node v24.20.0；`codex-cli 0.171.0`（`~/.npm-global/bin/codex`） |
| 启动 | `npm start -- --remote-debugging-port=9222 --inspect=9229`（14:56:29；15:05:51 ⌘Q 等价退出后 15:06:07 重启一次，用于改名持久化验证） |
| 页面驱动 | CDP 连真实页面 target（index.html 主窗、leader.html 负责人窗），全部走真实 UI 事件（`.click()` / 赋值 + `input` 事件）；状态取证用 `window.api.*` / `window.leaderApi.getState()`（与界面同一 IPC）+ DOM 读取 |
| 原生对话框 | 沿用 R6-D/R7-D 做法：经主进程 Node inspector（9229）运行时注入应用自带钩子 `__TEST_CHOOSE_FOLDER_HOOK__`（建群用）与 `__TEST_CONFIRM_DIALOG_HOOK__`（本轮确认框 0 次触发，钩子日志仅 chooseFolder ×1），不改任何代码；**重启后钩子已重新注入** |
| 网络观测 | inspector 运行时包装主进程 `globalThis.fetch`（记 时间/URL/method/body.model/bodyBytes + 响应状态，不记 headers/key/正文）→ [fetch-tap.log](r7f-assets/evidence/fetch-tap.log)；注入前的启动余额请求（约 14:56:33）不在记录内 |
| 路由表取证 | inspector 直读运行中 `router.CATEGORY_MAP.live`（与 main.js 同一模块实例），项目群联网触发后每次复查 |
| 进程取证 | 每 2 秒采样 codex/sandbox-exec 进程 → [ps-samples.log](r7f-assets/evidence/ps-samples.log)（652 行）；关键进程逐一核对 `--sandbox` 模式与 `web_search` 参数 |
| 截图 | `Page.captureScreenshot` 9 张 → `docs/r7f-assets/r7f-00…08.png` |

---

## 三、真机逐步记录

### 步骤 0：基线与启动 — ✅
- 基线：`npm test` **106 passed, 0 failed**、`npm run test:integration` **34 passed, 0 failed**（R7-E 交付后口径，含其 5 条单测回归 + 2 条集成回归）。
- 开测前无 my-agent 实例、9222/9229 空闲、`spaces/` 与 `quota.json` 不存在（R7-D 清理后状态）；codex 匹配进程 18 行全为 ChatGPT.app 自带组件（10:52–10:54 启动）。
- 14:51:30 首次启动被工具超时误杀（§七.1）；14:56:29 重启成功。注入返回 `envCount: 47`、`keyLikeNames: []`，`CATEGORY_MAP.live = {"provider":"openai","reason":"需要联网核实最新信息。","mode":"web"}`（干净）。
- 初始额度面板 DTO：DeepSeek ¥14.75、Kimi ¥9.43、Codex 5h 23%（`resetsAtMs=1795506836000`）/ 周 13%（`resetsAtMs=1795778647000` = 11-27 19:24）。

### 步骤 1–3：联网路由两轮循环 — ✅（P1-1 核心复测）

| 时刻 | 动作 | 结果 |
| --- | --- | --- |
| 14:58:19 | 闲聊单聊（auto）问「今天有什么科技新闻」 | **GPT 联网 ~45s**：步骤行「正在分给 GPT…」、20 条来源、真实新闻（6G 大会/黄仁勋复任/亚马逊收购等）；codex exec PID 67504 `--sandbox read-only` + `web_search="live"` |
| 15:00:58 | 钩子返回 `~/Desktop/r7f-proj` 建项目群（真实点击「+ 新建」） | 群创建并自动选中 |
| 15:01:09 | 项目群单聊（auto）问同一句 | 步骤行「**项目群内已禁用联网模式…**」+ DeepSeek 普通回答（「无法联网…也无法编造来源」）+ 0 来源；fetch：1 次 deepseek-flash POST（1364B，200）；无 web codex 进程；**复查 `CATEGORY_MAP.live` 仍 `{openai, web}`** |
| 15:01:33 | 切回闲聊问同一句 | **GPT 联网 44s**，第 2 个来源框（累计 40 行） |
| 15:03:03 | 再切项目群问同一句（第 2 遍） | 同 15:01:09：P1-5 提示 + 0 来源 + flash 1 次（200）+ 路由表未污染 |
| 15:03:24 | 再切回闲聊问同一句 | **GPT 联网 38s**，第 3 个来源框（累计 60 行）；路由表复查仍干净 |

- 三次联网均恰好 **20 条来源**（上限生效）；每次 GPT 联网后路由表、额度、界面均正常。
- 附带观察：项目群问答与草稿完成后各出现一次**定向余额刷新**（15:01:18、15:08:36、15:09:36 各 1 对 deepseek/moonshot 余额 GET，均 200），与 R7-D 的推理后定向刷新行为一致。

### 步骤 4：真实点击「改名」+ 重启保留 — ✅（P1-2 核心复测）
- 15:05:06 真实点击 `r7f-proj` 群项的「改名」按钮 → **`#rename-modal` 模态框出现**（`aria-hidden=false`，输入框预填现名，确认/取消/内联报错区齐备）——对比 R7-D：点击毫无反应。
- **空名**（3 个空格）→ 点确认：模态框保留，内联报错「**项目群名称不能为空。**」✓
- **超长**（61 个 `a`）→ 点确认：模态框保留，内联报错「**项目群名称不能超过 60 个字符（当前 61 个）。**」✓
- **合法名**「r7f-项目群甲」→ 点确认：模态框关闭，左侧列表与空间列表实时显示新名 ✓
- **重启保留**：15:05:51 `app.quit()`（等价 ⌘Q）→ 9222 关闭；15:06:07 重启 + 重新注入 → 左栏为 [闲聊， **r7f-项目群甲**]，闲聊单聊 6 条历史逐条保留 ✓（[r7f-05](r7f-assets/r7f-05-after-restart.png)）

### 步骤 5：项目群修 bug（预算 2 轮）— ✅（O2 核心复测）
- **准备**：`~/Desktop/r7f-proj` 预置 R6-F 同款一次性项目（`math.js` 的 `add` 写成减法、`test.js` 两条 add 断言、`package.json` test=`node test.js`；开测前人工复跑 `npm test` exit=1——符合设计）。负责人窗口真实打开后自动跟随项目群：徽标「项目群：r7f-项目群甲」+「项目目录：/Users/a1/Desktop/r7f-proj [非 Git]」。
- **草稿（确认前零调用）**：15:08:03 输入目标「修好 add 并让测试通过，再加一个 multiply 函数和对应测试」→ 点「理解项目并出草稿」→ 33s 出草稿 `pplan-1-mwucsj8l-a3d242` rev 1；期间进程采样只有 2 个 read-only codex（70271 草稿理解 15:08:03–15:08:35；70426 短生命周期，参数采样不完整，按时间点推断为负责人窗口回复），均 `--sandbox read-only` + `web_search="disabled"`，无 workspace-write / 测试 / 复核调用。
- **计划子任务核对（O2）**：计划**只有 T1「修复 add 并实现和测试 multiply」（GPT · 项目本地写代码）一个子任务**——没有 T2「复核」、没有 test 类子任务，确认卡也未出现「已省略」提示（负责人按 SKILL 规则 7 根本没提出复核/测试子任务，程序侧过滤未被触发，两道防线就位）。
- **确认卡六要素**（[r7f-06](r7f-assets/r7f-06-confirm-card-rev2.png)）：①「写入为事后拦截」②「测试隔离：macOS sandbox-exec」③复核徽标 ok 着色「独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi（均已就绪…不与 GPT 同家）」④复核授权文案「复核调用在确认派发时一并授权，将按量调用 DeepSeek Pro 或备选 Kimi」⑤「预计复核调用：每轮约 1 次，最多 8 轮共约 8 次按量调用」（口径未变）⑥「已知风险：写手可读取本机其他项目的聊天记录」+ 回滚边界行。额度预警框隐藏（DeepSeek ¥14.75 / Codex 23% 均高于阈值，符合预期）。
- **预算 2 轮**：`proj-max-rounds` 8→2 → 保存 → meta 变「rev 2」。
- **派发**：15:09:51 点「确认派发」→ 首击 CLICKED、4 秒后按钮 DISABLED（防重复）→ 单一 run `prun-mwucu4m2-8b3758eb`；未弹二次确认（复核就绪，同 R6-F/R7-D）。
- **第 1 轮执行**（15:09:51–15:10:55，共 ~64s）：
  - 写手：codex exec PID 70786（父进程=应用主进程）`--sandbox workspace-write` + `web_search="disabled"` + `-C /Users/a1/Desktop/r7f-proj`，15:09:52–15:10:50（约 58s，含其子进程 70870）；改动 `math.js (+6/-2)`、`test.js (+5/-1)`，共 +11/-3。
  - 程序测试：`ran=true, passed=true, exitCode=0, isolated=true, durationMs=596`（macOS sandbox-exec）。
  - **复核：15:10:51.856 `POST api.deepseek.com/chat/completions model=deepseek-v4-pro`（2194B）→ 200，verdict=pass，reviewerProviderId=deepseek**——与写手 GPT 异厂 ✓；**运行窗口 fetch 观测 deepseek-flash 调用 0 次**（R7-D 同窗口有 1 次 T2 flash——O2 修复的口径差异真机可见）。
  - 终态：**completed，1/2 轮**（预算 2 轮未用满）。
- **运行窗口 fetch 审计**（15:09:51–15:10:56）：REQ 仅 1 条 = v4-pro 复核 POST。零 flash、零其他模型调用。
- **五段式总结**：749 字符，负责人窗 `project.lastRun.summary` 与主窗群聊 `kind=summary` 消息 `text` **逐字节一致**（`identical=true`，sha256 前 16 位同为 `de0db4920ddda146`）；结构【1. 已完成】【2. 文件和 diff】【3. 测试结果】【4. 每轮用量】【5. 遗留】完整，A1–A3 全部「已验收」，遗留「无遗留问题」。
- **PROJECT.md 终态**：状态 completed、「**轮数：1/2（上限 2）**」、写入拦截模式「事后快照拦截（workspace-write）」、A1–A3 全 `[x]`、轮次结论记录「复核：通过 (deepseek)」。
- **应用外复跑**：`cd ~/Desktop/r7f-proj && npm test` → 「all tests passed」exit=0；`math.js` add 返回 `a + b` 且新增 `multiply`、`test.js` 含 multiply(2,3)/(0,5)/(-2,3) 三条断言（与 A2 一致）。
- **写手进程环境变量名**：**本轮未能捕获**（见 §六 O-A——写手存活窗口内未执行 `ps -E`；代码路径自 R6-F/R7-D 两次实证「10 个变量名、0 个 key 类」后未被 R7-E 触碰，集成测试 R6-E P1 断言仍在）。
- **额度变化**：DeepSeek ¥14.75 → **¥14.51**（1 次 v4-pro 复核 + 2 次 flash 问答的按量合计），左栏实时可见。

### 步骤 6：周重置 tooltip + 闲聊徽标 — ✅
- **Codex tooltip**（读取真实渲染的 `el.title`）：「**Codex 窗口：5h 26%（重置 15:53） · 周 13%（周重置 11-27 19:24）**」——5h 重置在当天 → 保持 `HH:MM`；周重置（11-27）为非当天 → **自动补 `MM-DD ` 前缀**。O1 修复真机生效（对比 R7-D「周重置 19:24」）。截图 [r7f-07](r7f-assets/r7f-07-quota-panel.png)。
- **闲聊徽标**：主窗切回闲聊后，负责人窗口徽标实时变为「**闲聊（不绑目录）**」，目录徽标回「未绑定项目（普通派工模式）」。O3 修复真机生效。截图 [r7f-08](r7f-assets/r7f-08-leader-casual-badge.png)。

### 步骤 7：清理 — ✅
- 应用内真实点击「归档」→ r7f-项目群甲 移入「已归档 (1)」（含「恢复」入口），自动切回闲聊，闲聊历史不受影响；本轮归档无确认框（与 R7-D 一致），确认钩子全程仅 chooseFolder ×1 触发（[hook-log](r7f-assets/evidence/hook-log.jsonl)）。
- ⌘Q 退出 → **删前取证**：`spaces/`（index.json + casual/state.json + spc-mwucippu-91a7ec47/state.json）+ `quota.json` 全量扫描**零 key 类材料**（sk-/AIza/ntn_/Bearer/*_API_KEY 模式 0 命中），目录 0700、文件 0600，哈希留档（index.json `69b4f0e2…`、群 state `8b95a150…`、quota.json `eab0f813…`）。
- 随后删除 `spaces/`、`quota.json`（恢复测前「两者不存在」状态）、`~/Desktop/r7f-proj`、本轮新增 backups 目录 `01e0fca8d7d1b48d`（R6 的两个备份保留）；Desktop 无 r7f 残留。
- 残留进程：无 my-agent Electron / npm start；codex 匹配 18 行 = 启动前基线（全为 ChatGPT.app 自带组件）；ps 采样器已停止。
- 测后校验：`npm test` **106/106**、`test:integration` **34/34**，退出码 0，与基线一致。

---

## 四、真实调用统计

| provider | 次数 | 用途 | 结果 |
| --- | --- | --- | --- |
| GPT（Codex CLI） | codex exec ×6：联网 ×3（read-only + `web_search="live"`，41–45s）+ 草稿理解 ×1（read-only）+ 负责人回复 ×1（短生命周期，参数采样不完整）+ 写手 ×1（workspace-write）+ 其子进程若干；另有 codex app-server 探针若干（15:01:19 / 15:07:05 / 15:08:37 / 15:09:37 / 15:13:30 附近，短生命周期） | 全部正常结束；3 次联网各带 20 来源 | 成功 |
| DeepSeek（deepseek-flash） | POST ×2 | 项目群两次禁联网降级后的普通回答（1364B 量级） | 全部 200 |
| DeepSeek（deepseek-v4-pro） | POST ×1 | **第 5 步独立复核**（2194B，verdict=pass） | 成功 |
| Kimi / Gemini / 豆包 | 0 次 | 本轮无群聊回归与手动选择（R7-F 任务不含） | — |
| 余额 GET | ×3 对 | api.deepseek.com/user/balance + api.moonshot.cn/v1/users/me/balance（推理后定向刷新） | 全部 200 |

Kimi 真实调用 0 次，「≥25 秒间隔」约束自动满足；全程无限速。

---

## 五、校验结果与清理（板规 5）

| 命令 | 测前（基线） | 测后 |
| --- | --- | --- |
| `npm test` | **106 passed, 0 failed**，退出码 0 | **106 passed, 0 failed**，退出码 0 |
| `npm run test:integration` | **34 passed, 0 failed**，退出码 0 | **34 passed, 0 failed**，退出码 0 |

- **代码零改动**：`find . -newermt "2026-11-24 14:50:00"`（排除 node_modules / .zwork / docs/r7f-assets / logs）**无命中**——全程只写文档证据与应用自身数据。
- 清理与残留核对见 §三.7。

---

## 六、观察项（不阻塞验收，交 Muse 判断）

| # | 级别 | 现象 | 说明 / 建议 |
| --- | --- | --- | --- |
| O-A | 信息 / 方法局限 | **写手进程环境变量名本轮未捕获**：写手存活 15:09:52–15:10:50，我未在其间执行 `ps -E`（2 秒采样器只记命令行）；R7-F 任务文本本身未列此项，但 R7-D 规则下曾要求 | 缓解：R6-F、R7-D 两次独立实证「10 个变量名、0 个 key 类」；spawn env 代码路径 R7-E 未触碰；集成用例「R6-E P1 宿主注入无 process.env」持续覆盖。建议下一轮含项目运行的真机测试在派发后立即抓取 `ps -E -p <writerPid>` |
| O-B | 信息 / 工具伪影 | 五段式总结【4. 每轮用量】的具体 token 数字经我的输出通道捕获时被 redaction 伪影替换（`token=[redacted]`），未能回填逐 token 数字 | 同 R6-F 已核实的输出通道伪影（应用侧无脱敏）；本轮以 DeepSeek 余额 ¥14.75→¥14.51 印证按量扣费。下轮可直接读应用落盘文件取证 |
| O-C | 信息 | 归档点击不弹确认框，直接入「已归档 (1)」（恢复才有确认框）——与 R7-D 一致，非回归 | 无需修复 |
| O-D | 信息 | 联网 codex 进程为 `--sandbox read-only` + `web_search="live"`（非 workspace-write），与 R7-D 一致 | 无需修复；符合「联网=只读+搜索」设计 |
| O-E | 信息 | 项目群问答、草稿完成、派发前后各出现 1 对定向余额 GET（共 3 对），行为与 R7-D 的额度观察一致 | 无需修复 |

---

## 七、方法说明与局限（如实）

1. **14:51:30 首次启动被误杀**：我的启动命令在超时上限后被运行时整体清理（进程组连带），应用随之退出；属测试驱动事故、非应用缺陷。14:56:29 重启后全部步骤在正常实例上完成，不影响任何结论。
2. **原生对话框由测试钩子替代**（同 R6-D/R7-D）：本机无辅助功能权限；本轮仅建群用到 chooseFolder 钩子 ×1，确认框全程未触发。重启后钩子已重新注入（memory 里的既往踩坑点）。
3. **fetch tap 覆盖窗口**：注入完成于 14:56:48，启动时（约 14:56:33）的首次余额刷新不在记录内；此后全部 fetch（3 次模型 POST + 3 对余额 GET）均被记录。GPT 调用走 codex CLI 子进程、不经 HTTP fetch，其证据来自进程采样与界面来源框。
4. **改名的两项拒绝校验**为超出任务文本的加测（集成用例已覆盖），结果与 R7-E 实现一致，一并记录。
5. **`[redacted]` 伪影**：我的工具输出通道会把 `token=<数字>` 显示成 `token=[redacted]`，是输出通道伪影而非应用脱敏（同 R6-F/R7-D 说明）；本轮被影响的数据仅为总结中的用量数字（见 O-B）。

---

## 八、交付物清单

- 本报告：`docs/test-report-r7f.md`
- 截图：`docs/r7f-assets/r7f-00-initial.png`（初始面板）、`r7f-01/02/03-casual-web-*.png`（3 次联网）、`r7f-04-rename-modal.png`（改名模态框）、`r7f-05-after-restart.png`（重启后群名保留）、`r7f-06-confirm-card-rev2.png`（rev 2 确认卡）、`r7f-07-quota-panel.png`（额度面板）、`r7f-08-leader-casual-badge.png`（闲聊徽标）
- 结构化证据：`docs/r7f-assets/evidence/`——`fetch-tap.log`（全部 HTTP 观测）、`hook-log.jsonl`（钩子调用）、`ps-samples.log`（进程采样 652 行）、`marks.log`（关键时刻）、`summary-two-windows.json`（两窗总结原文）、`app-stdout.log`
