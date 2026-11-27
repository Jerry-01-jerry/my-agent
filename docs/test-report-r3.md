# my-agent 第三轮真机验收报告（任务板 R3-D · AutoClaw 执行）

- **验收日期**：2026-11-22
- **执行者**：AutoClaw（Auto 0.40x，按任务板规则：真机测试，不改代码）
- **依据**：`tasks/BOARD.md` R3-D 行、`tasks/08-round3.md`、`docs/group-chat.md`、三份交接（R3-B/R3-C、R3-E/R3-F）
- **范围**：真机测 **群聊 + 负责人窗口** 全部 8 项。真实调用三家：**DeepSeek、GPT（Codex CLI）、Kimi**；Gemini、豆包无 key（应用自报 unavailable）→ 按「未配置」标注，不算失败
- **约束遵守**：仓库代码零改动；未读、未写 `.env`；未读任何登录凭证文件（未触碰 `~/.codex/`，未执行 `codex logout`）；未设置 `DEEPSEEK_MODEL`；本报告与全部测试记录**无任何真实 key**

---

## 一、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent` |
| 运行时 | Node 24，Electron 45.3.2（`npm start` 真实启动）；codex-cli 0.171.0（`~/.npm-global/bin/codex`） |
| 驱动方式 | 真 Electron 两窗全链路：主窗 `index.html`、负责人窗 `leader.html` 均真实创建。测试驱动通过 Chromium 远程调试口连进**真实窗口页面上下文**，全部操作走真实 UI 事件（provider 切换按钮、成员勾选、输入框 + 发送/继续/停止按钮、负责人窗生成计划/确认派发按钮），状态取证用窗口自带的 `window.api.groupGetState` / `window.leaderApi.getState`（与 UI 渲染同一条 IPC）；负责人窗「关掉再重开」走真实窗口 close 事件 |
| 校验 | `npm test` / `npm run test:integration` 验收前后各跑一次 |
| 限流保护 | Kimi 每分钟 3 次：四次真实调用之间每次都间隔了至少一次 GPT CLI 调用（9~17s）加其他步骤，推算相邻两次 Kimi 发起间隔 ≥25 秒；遇错误只记录、不重试（本轮未出现任何限流） |
| 调用统计 | 真实模型调用共 **20 次**：DeepSeek 6 + DeepSeek Pro 1（⑧）、GPT CLI 9（其中 1 次为④流中停止杀掉的半次）、Kimi 4（①③④⑥-T3 各 1） |

## 二、provider 可用性快照（应用自报，验收开始时）

| provider | availability | 说明 |
| --- | --- | --- |
| deepseek | **ready** | DEEPSEEK_API_KEY 已配置 |
| openai (GPT) | **ready** | Codex CLI 已登录 |
| kimi | **ready** | MOONSHOT_API_KEY 已配置 |
| gemini | unavailable | GEMINI_API_KEY 未配置 → **未配置，未测** |
| 豆包 | unavailable | DOUBAO_API_KEY 未配置 → **未配置，未测** |

## 三、结果总览：8 项全过，未发现新问题

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| ① | 群聊三家一轮：顺序 / 署名 / 引用前人 | ✅ | seq 2/3/4 = DeepSeek→GPT→Kimi；气泡署名正确；GPT 引用 DeepSeek 片名、Kimi 引用前两家且不重复 |
| ② | `@GPT` 只有 GPT 回 | ✅ | 新增回复仅 openai 一条（9.2s），DeepSeek/Kimi 零消息 |
| ③ | 「让他们接着讨论」只跑一轮 | ✅ | 0 条伪用户消息；一轮 = DS→GPT→Kimi；停稳后消息数不变、无第二轮 |
| ④ | 流中点停止→立即重发 | ✅ | GPT 标 cancelled、Kimi 跳过；`pgrep -f codex` 无残留；重发一轮完整；旧轮无迟到结算 |
| ⑤ | 单聊正常 + 状态行消失 | ✅ | 「正在分给 DeepSeek…」发送期间出现、回复完成后消失 |
| ⑥ | 负责人计划全链路 | ✅ | 派发前零工人调用；派发后群里 3 条 @指派；按依赖顺序执行；首轮审核 3×pass；两窗汇总逐字一致（789 字符） |
| ⑦ | 计划运行中关/重开负责人窗 | ✅ | 关窗期间计划继续（T1/T2 在关窗期间完成）；重开后 prun-6 状态完整恢复 |
| ⑧ | CODEX_BIN 无效 → 回退 DeepSeek Pro | ✅ | 徽标「已从 GPT 回退」+ 下拉禁用 GPT + 界面日志写明原因；DeepSeek Pro 真实起草成功 |

## 四、逐项明细（含证据）

### ⑤ 单聊（先测，1 次 DeepSeek 调用）

- 输入「晚上吃什么好？简单给两个建议。」→ 自动分派 DeepSeek，1.7s 返回正常回答。
- 发送期间捕捉到状态行 **「正在分给 DeepSeek…」**；回复完成后单聊日志里 `.step` 元素为空（**状态行已消失**），底部元信息为「DeepSeek 回复 · 总调度分给 DeepSeek」。顺带修的状态行 bug 真机行为正确。

### ① 群聊一轮（3 次调用，24.6s）

- 点「群聊」后：副标题「五模型 · 群聊模式」，成员栏只显示 3 个 ready 成员（DeepSeek/GPT/Kimi）且**首次进入默认全选**；Gemini/豆包未配置不出现。
- 议题：三人各推荐一部深夜科幻片，后说者不得重复并要提到前面的推荐。
- 实测发言顺序与署名（`groupGetState` + 气泡 `group-author` 双重确认）：seq 2 **DeepSeek** → seq 3 **GPT** → seq 4 **Kimi**，全部 `complete`。
- 引用链：GPT「**DeepSeek 推荐了《月球》**……我推荐《彗星来的那一夜》」；Kimi「DeepSeek 推荐了《月球》，GPT 推荐了《彗星来的那一夜》。我推荐《皮囊之下》」——后说者真实看到了前说者内容且无重复。
- 备注（非 bug）：DeepSeek 是本轮第一位发言，其正文说「前面两位……我看不到具体片名」是对「看不到他人发言」的如实陈述（首发言者本就看不到），行为正确、表述略有歧义，不构成缺陷。

### ② `@GPT` 指定发言（1 次 GPT CLI 调用，9.2s）

- 发送「@GPT 用一句话解释 HTTP 418 是什么意思。」→ 本轮新增消息只有 user 一条 + **reply 一条（authorId=openai）**；DeepSeek、Kimi 零调用零消息。回复为真实 Codex CLI 产出（418 茶壶释义）。

### ③ 「让他们接着讨论」只跑一轮（3 次调用，22.1s）

- 点按钮后：**没有插入伪造用户消息**（新增 user 消息数 = 0），主题延续上一议题（HTTP 418）——上一轮的 `@GPT` 没有影响本轮成员，三家按 DS→GPT→Kimi 各说一次（completedRounds 2→3）。
- 运行结束后再等 2 秒复查：消息数不变、activeRun 为 null —— **没有自动进入第二轮**。

### ④ 流中停止 → 立即重发（5 次调用：DS 完整、GPT 半次、重发 DS/GPT/Kimi）

- 发送长回答问题（TCP/UDP 对比），在 GPT 回复进入 `streaming` 状态的瞬间（轮询间隔 60ms 内）点真实「停止」按钮：
  - DeepSeek 回复正常 `complete`；**GPT 回复结算为 `cancelled`（errorCode=CANCELLED）**，未在之后翻成 complete；**Kimi 未被调用**；系统提示行「已停止本轮讨论。」；运行槽立即释放（activeRun=null）。
  - `pgrep -f codex`：**无任何 codex 进程残留**（SIGTERM 进程组回收生效）。
- 立即重发同一问题：完整一轮 DS→GPT→Kimi 全部 `complete`（28.5s）；旧轮 grun-4 消息数保持 4 条不变，被取消的 GPT（seq 12）始终保持 `cancelled`——**无迟到发言、无迟到流污染**。结束后 `pgrep -f codex` 再查一次，仍无残留。

### ⑥ 负责人计划全链路（6 次调用：起草 GPT + 任务 DS/GPT/Kimi + 审核 GPT + 汇总 GPT）

1. **起草**：主窗点「负责人」打开负责人窗，徽标「当前负责人：GPT (codex-cli)」。提交小需求（入职第一天指南，明确不读文件不联网），16.9s 生成草案 `plan-1 (rev 1)`，共 3 个子任务：T1 DeepSeek（中文闲聊/备用 · 纯文本）、T2 GPT（难题/审查 · 纯文本 · 依赖 T1）、T3 Kimi（长文档 · 纯文本 · 依赖 T1、T2）——指派与能力符合 config 偏好，无本地文件/联网能力。
2. **派发前零工人调用**（三重证据）：草案面板标注「未派发，零工人调用」；群聊消息数停在 **17 条无任何新增**（最后一条仍是④的 Kimi 回复）；`pgrep -f codex` 无进程（负责人起草自身的 codex 调用已结束）。
3. **派发与群内执行**：点「确认派发」→ `prun-6` 启动（同步提交 6ms）。群聊按序出现：
   - 3 条指派：`负责人 · T1 · 第 1 次 · @DeepSeek 撰写中文欢迎词：…`、`@GPT 审核欢迎词语气`、`@Kimi 整理一页入职备忘`（气泡署名「负责人」+ 任务标签「T1 · 第 1 次」）；
   - 3 条任务回复均带任务标签：T1(seq19) → T2(seq21) → T3(seq23)，**依赖顺序正确**（T2 拿到 T1 结果、T3 拿到 T1+T2 结果，`usedDepVersions` 实测 {T1:1}、{T1:1,T2:1}）；
   - 全部成功 v1，**首轮审核 3×pass、零返工**（每任务 attempts=1/2）。
4. **两窗汇总一致**：计划 `complete`。群聊出现汇总气泡（署名「负责人 · 汇总」，事实清单 + 负责人总结，789 字符）；负责人窗 log 的 summary 条目与 `lastPlanRun.summary` 与群聊汇总消息**逐字一致**（三方比对 True）。
5. 运行中主窗头部的「停止计划」按钮正常出现，计划结束后消失。

### ⑦ 计划运行中关掉再重开负责人窗

- 派发后立即关闭负责人窗（真实窗口 close 事件，触发 `stopDraft`——无在途草案，不影响计划），等 8 秒重开：
  - 重开窗口自动恢复：`activePlanRun = prun-6`，面板显示「执行中…」、运行 ID 与任务卡片齐全；
  - **计划在关窗期间继续执行**：关窗时 T1 尚未完成，重开时 T1/T2 已 `succeeded`、T3（Kimi）正在执行；
  - 草案与配置状态完整保留；计划最终正常走完（complete + 汇总，见⑥）。

### ⑧ 回退链路：`CODEX_BIN=/nonexistent/codex npm start`

- 该启动下应用自报：GPT（CLI）availability=unavailable，DeepSeek ready。
- 负责人窗**开窗即显示**徽标「当前负责人：DeepSeek (deepseek-v4-pro) · 已从 GPT 回退」（fallback 样式生效）；负责人模型下拉中 GPT 显示「GPT (Codex CLI) [不可用]」并禁用。
- 提交需求起草（唯一一次真实调用，9.3s）：真实走 **DeepSeek Pro（deepseek-v4-pro）** 成功产出 1 子任务草案。运行时、草案、窗口日志三处一致写明原因：
  > `GPT Codex CLI 不可用（找不到 Codex CLI），已自动回退 DeepSeek Pro（deepseek-v4-pro）。`
- 未点派发（按任务最小调用原则）。`pgrep -f codex` 唯一匹配项是本次验收启动命令自身的 shell 命令行（含 `CODEX_BIN=` 字样），**无任何真实 codex 进程**；未执行 `codex logout`，登录态未动。

## 五、校验结果（板规 5）

- `npm test`（单元）：验收前 **58 passed, 0 failed**；验收后 **58 passed, 0 failed**（一致）。
- `npm run test:integration`（集成）：验收前 **20 passed, 0 failed**；验收后 **20 passed, 0 failed**（一致）。
- 验收期间代码零改动，两套校验前后完全一致。

## 六、限流与异常记录

- Kimi：4 次真实调用（①、③、④重发、⑥-T3），相邻两次发起之间均间隔了至少一次 GPT CLI 调用（9~17 秒）加其他步骤（推算 ≥25 秒），**未触发本地滑窗拦截，无 429**，无重试。
- 全程无 TIMEOUT / NETWORK / AUTH / 400 / 崩溃；两轮 `pgrep -f codex` 检查（④停止后、全部结束后）均无残留。
- ④ 的停止发生在 GPT 流刚开始（streaming 状态确立瞬间、正文 0 字符）：codex 进程已真实启动并被终止（无残留即证），GPT 回复正确结算为 `cancelled`，「流中停止」语义成立。

## 七、清理确认

- /tmp 下测试驱动脚本、状态快照 JSON 与两份应用日志已删除；仓库无残留。
- 两个应用实例进程均已退出（终查无 remote-debugging 监听、无 codex 进程）。
- 仓库改动仅：本报告（新增）+ 任务板 R3-D 行状态（`可做` → `待验收`）。代码零改动。
