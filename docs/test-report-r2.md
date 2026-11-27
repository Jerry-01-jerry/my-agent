# my-agent 第二轮真实调用验收报告（任务板 E 行 · AutoClaw 执行）

- **验收日期**：2026-11-22
- **执行者**：AutoClaw（Auto 0.40x，按任务板规则：只测不改代码）
- **依据**：`tasks/BOARD.md` 第二轮 E 行。范围限定三家真实调用：**DeepSeek（deepseek-flash）、Kimi（国内站 key，kimi-k3.1-pro）、GPT（Codex CLI）**；Gemini、豆包无 key，标「未配置」，按板规不算失败
- **约束遵守**：未改动任何仓库代码；未读、未写 `.env`；未读任何登录凭证文件（未触碰 `~/.codex/` 下任何内容，仅运行官方命令 `codex login status`）；本报告与全部测试记录中**无任何真实 key**；测试夹具（`~/Desktop/test-note.txt`、/tmp harness）测完已删，仓库无残留

---

## 一、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent` |
| 运行时 | Node 24，Electron ^45.3.2（`node_modules/.bin/electron`）；codex-cli 0.171.0（`~/.npm-global/bin/codex`，在 `providers/openai.js` findCodexBinary 候选路径内，shell PATH 未含它也能被应用找到） |
| 方法 | 真 Electron + 真 `main.js`/`preload.js`/`index.html` 全链路：harness 只 `require` 项目 main.js 并通过 `window.api.chat(history, selection)` 驱动（与界面发送走同一 IPC 入口），逐条采集 `agent-status` / `agent-step` 事件与最终返回值 |
| 限流保护 | Kimi 每次调用间隔 ≥27 秒（官方 3 次/分钟）；遇错误只记录、不重试 |
| 旁证 | 工具调用按应用自身设计写入 `logs/audit.jsonl`；本次验收的 3 次 `read_file`（09:59:16、09:59:18、10:00:58）全部落账 |

## 二、provider 可用性快照（应用自报，验收开始时）

`getProviderStatus()` 实测：

| provider | authKind | availability | 说明 |
| --- | --- | --- | --- |
| deepseek | apiKey | **ready** | DEEPSEEK_API_KEY 已配置 |
| openai (GPT) | **cli** | **ready** | Codex CLI 已登录 |
| kimi | apiKey | **ready** | MOONSHOT_API_KEY 已配置 |
| gemini | apiKey | unavailable | GEMINI_API_KEY 未配置 → **未配置，未测** |
| 豆包 | apiKey | unavailable | DOUBAO_API_KEY 未配置 → **未配置，未测** |

与板面口径一致：本轮只测 DeepSeek / Kimi / GPT 三家。

## 三、结果总览：10 项全过，未发现新问题

| # | 项 | 结果 | 耗时 |
| --- | --- | --- | --- |
| ①-1 | DeepSeek 手动普通消息 | ✅ ok | 0.65s |
| ①-2 | Kimi 手动普通消息 | ✅ ok | 5.6s |
| ①-3 | GPT(CLI) 手动普通消息 | ✅ ok | 9.4s |
| ②-1 | DeepSeek 读文件消息 | ✅ 工具读取成功，答案正确 | 1.3s |
| ②-2 | Kimi 读文件消息 | ✅ 工具读取成功，答案正确 | 4.7s |
| ③ | Kimi 同会话连发两轮 | ✅ 第二轮无 400 | 5.7s |
| ④-1 | 自动模式·写代码 | ✅ 分派 GPT（CLI） | 9.5s |
| ④-2 | 自动模式·闲聊 | ✅ 分派 DeepSeek | 1.2s |
| ⑤ | 手动选 GPT 发「读桌面文件」 | ✅ 回退 DeepSeek 后完成 | 1.2s |
| ⑥ | `codex login status` 真实输出 + GPT 请求后无残留进程 | ✅ | — |

## 四、逐项明细（含证据）

### ① 三家普通消息（手动选择）

| 家 | 路由事件 | 返回 |
| --- | --- | --- |
| DeepSeek | `routing/selected: deepseek，手动选择。` | `ok:true`，「我是运行在你 Mac 上的私人助手…」 |
| Kimi | `routing/selected: kimi，手动选择。` | `ok:true`，「我是 Kimi，由月之暗面开发…」 |
| GPT | `routing/selected: openai，手动选择。` | `ok:true`，正确解释 HTTP 418（“我是个茶壶”）——**真实走 Codex CLI**，正文取自 `agent_message` |

### ② DeepSeek / Kimi 读文件（夹具 `~/Desktop/test-note.txt`，内容含「测试编号 R2-1130」「基准线单测 30/30」）

- **DeepSeek**：`steps` 含 `read_file {path:"~/Desktop/test-note.txt"} ok:true`（「读了 /Users/a1/Desktop/test-note.txt，0.1KB」），最终回答「测试编号是 R2-1130。文件还提到基准线单测 30/30…」——内容与夹具一致。
- **Kimi**：同样发起 `read_file` 且 `ok:true`，回答「测试编号是 **R2-1130**。」——内容一致。
- `logs/audit.jsonl` 三次读取均落账（见第一节旁证）。

### ③ Kimi 同会话连发两轮（重点：思考模型 reasoning 回灌）

- 第一轮：`你好，请用一句话介绍你自己。` → `ok:true`（5.6s）。
- 第二轮：历史 = 第一轮用户消息 + **第一轮原文回答** + 新追问（前缀与 `kimiSessions` 快照完全一致，触发 reasoning_content 回灌）→ `ok:true`（5.7s），**无 400**，回答正确衔接上下文。
- 两次调用间隔 27s，未触发限流。

### ④ 自动模式分派（真实分类器）

| 消息 | 分派结果 | 理由（route.reason） |
| --- | --- | --- |
| 「写一个 JavaScript 函数 isPalindrome，判断一个字符串是不是回文。」 | **openai（GPT CLI）** | 「这条请求需要编程或调试。」（code） |
| 「晚上吃什么好？简单给两个建议。」 | **deepseek** | 「这是一条日常请求。」（daily） |

- 写代码请求返回了真正的 JS 实现（GPT CLI 产出），闲聊请求由 DeepSeek 正常作答；两条均 `ok:true`。
- 分类器走的 DeepSeek `deepseek-flash`（route 模式，5s 超时内返回）真实可用。

### ⑤ 手动选 GPT 发「读桌面文件」→ 回退 DeepSeek

- 事件序列实测：`routing: openai（手动选择。）` → `selected: openai` → **`fallback {from:'openai', to:'deepseek', error:'TOOLS_UNSUPPORTED'}`** → `stream-start: deepseek` → `read_file ok` → 最终 `ok:true, provider:'deepseek'`。
- 回退步骤摘要原文：「GPT 的 CLI 模式无法调用文件工具，交由 DeepSeek 读取。」；返回体含 `fallback:{from:'openai',to:'deepseek',error:'TOOLS_UNSUPPORTED'}`。
- 最终回答正确（基准线「单测 30/30」）——C2 修的「GPT 本地意图回退」链路真机验证通过，且未发生「静默放行让 GPT 编内容」。

### ⑥ Codex CLI 登录态与进程回收

- `codex login status` 真实输出（verbatim）：`Logged in using ChatGPT`，退出码 0（codex-cli 0.171.0）。该输出能被 `loginStatus()` 的正向正则命中 → `available:true`，与可用性快照一致。
- run1（含 2 次 GPT CLI 请求）结束后 `pgrep -f codex`：**无任何 codex 进程残留**；全部验收结束再查一次，仍无残留。C2 的进程组回收（SIGTERM→SIGKILL）真机验证通过。

## 五、既有问题复核情况

| 问题 | 本轮情况 |
| --- | --- |
| P1-1（DeepSeek 默认模型名，上轮提出、07-round2.md 已驳回） | **实证驳回正确**：`deepseek-flash` 本轮真实调用 4 次成功（普通、读文件、分类器×2），未加 `DEEPSEEK_MODEL` 覆盖（按板面要求） |
| P1-2（Gemini 假 key 归类） | Gemini 无 key，**未配置未测**；单测已覆盖归一化逻辑（Qoder C1），留待真 key 场景验证 |
| P1-3（Gemini 联网 sources 疑似恒空） | Gemini 无 key，**未配置未测**；是 Gemini key 到手后的第一优先补测项 |

## 六、校验结果（规则 5）

- `npm test`（单元）：**30 passed, 0 failed**（验收开始时与结束后各跑一次，结果一致）
- `npm run test:integration`（集成）：**11 passed, 0 failed**（同上）
- 验收期间代码零改动，两套校验前后一致。

## 七、限流与异常记录

- Kimi：3 次调用间隔均 27s，**未触发限流**（无 429），无重试。
- 全程无 TIMEOUT / NETWORK / AUTH / 400 / 崩溃；`pgrep -f codex` 两次检查均无残留。

## 八、清理确认

- `~/Desktop/test-note.txt` 已删除（最后访问记录为审计日志 10:00:58 那次读取）。
- /tmp 下 harness 与结果 JSON 已删除。
- 仓库：代码零改动；除本报告与任务板 E 行状态更新外无任何新增/修改文件。
