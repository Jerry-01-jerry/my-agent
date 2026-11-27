# 第六轮规划：让负责人派的活真正“跑起来”（负责人 Muse，2026-11-22 23:50，草案，第五轮验收后再派）

## 产品目的（用户原话）
“我给他任务，负责人拆解，然后让下面跑”。现状：下面的 AI 只能出文字或只读文件，不能改代码、跑测试。第六轮补上“执行型”工人。

## 工人分两类
| 类型 | 谁 | 接法 | 花费 | 用途 |
|---|---|---|---|---|
| 执行型 | GPT | Codex CLI（已装已登录），`codex exec --sandbox workspace-write -C <项目目录>` | ChatGPT Plus 订阅 | 写代码、难题、跑测试 |
| 执行型 | Qoder | Qoder CLI CN（未装），`qodercn -p -w <项目目录> -o stream-json --max-turns N --permission-mode accept_edits` | Qoder CN Pro 积分 | 写代码、修 bug、复核 |
| 文字型 | DeepSeek / Kimi / Gemini / 豆包 | 现有 API（不变） | API / 免费 | 方案、文档、资料、中文写作 |
| 联网 | GPT | Codex CLI web_search=live（第五轮） | 订阅 | 查资料 |

## 修订 11-23 14:19–21:10（负责人多轮 + 本轮范围）
- 用户：负责人一轮一轮分配、可调整、理解项目、最后输出；循环由程序实现。
- 负责人脑子：GPT（Codex，只读进项目文件夹）；Kimi 可选读全库写摘要；DeepSeek Pro 备用。
- 本轮只接 GPT 一个执行型工人；Qoder CLI/DSH/Copilot/WorkBuddy 未在 Mac 核实，下轮加适配器。
- Muse 接入、主动通知、runs/latest.md：用户未定，不做。
- 正式要求见 tasks/12-round6.md。

## 修订 00:17（负责人 Skill + 主动通知）
- 负责人 Skill：草稿 tasks/leader-skill-draft.md（Muse 写）。R6 实现：做成 skills/leader/SKILL.md，启动时读入负责人 system prompt，用户可直接改。
- 【暂缓 00:18，用户还没想好，明天讨论；不要派工】主动通知：Muse 没有公开 API，my-agent 不能「调用」Muse。反过来做：计划跑完后 my-agent 把摘要写进 runs/latest.md（不含密钥）+ 发 Mac 系统通知；Muse 本来就能读 Mac 项目文件夹，可读结果、验收、发消息给用户（需 Mac 开着）。Manus 有 webhook 但需公网地址，my-agent 本地改用轮询。

## 修订 00:14（Kimi 解限）
- 用户：Kimi 累计充 ¥50 解除限制。核对（第三方转述开放平台「充值与限速」页）：Tier1=累计 ¥50，并发 15、RPM 100、TPD 不限；代金券不计入。用户已充 ¥10，再充 ¥40 即可。
- Muse 决定：充。Kimi 长处 = 100 万 token 上下文，定位「整个项目一次读完的全局复核 + 长文档」（跨文件问题、架构是否跑偏），兼做前端写手。走现有 API key，不需要 Kimi 会员。
- 成本提醒：K3 系输入约 ¥20/百万、输出 ¥100/百万（第三方 10 月价），整库一次读取可能几元到十几元；在开放平台设「项目日消费预算」。

## 修订 00:12（Kimi、Manus）
- Manus：用户免费版每天 300 积分（第三方转述帮助中心：登录领取、UTC 0 点清零、每月上限 1500、仅 Lite）。官方有 API v2（open.manus.ai，x-manus-api-key，task.create → 轮询/webhook）。API 调用是否扣每日免费积分未核实。它在自己的云电脑上跑，碰不到本地项目文件 → 定位：联网调研、打开已上线网站做真浏览器验收（Netlify 站点），不做本地写代码。
- Kimi：Kimi Code CLI `kimi -p/--prompt` 可无界面调用（dsh-agent-conductor 称已对照 CLI help 确认）。走哪份额度取决于登录方式：会员登录=会员额度；API=RPM 3 不可用。待用户确认 Kimi 是否有会员/每日积分。

## 修订 00:10（WorkBuddy）
- 用户电脑有 WorkBuddy。官方文档 workbuddy.cn/docs/cli/headless：命令行 CodeBuddy Code（`codebuddy` / `cbc`，npm `@tencent-ai/codebuddy-code`），`codebuddy -p` 无界面模式，`--output-format stream-json` 会报每轮积分消耗，支持 `--allowedTools`、`--permission-mode acceptEdits`。腾讯云社区文章称与 App 共用积分（待核实）。
- 风险：文档说非交互写文件必须 `-y`（跳过权限）。先试 `--permission-mode acceptEdits` + `--allowedTools` 白名单；如必须 `-y`，只在独立 worktree 里跑，禁止 CODEBUDDY_IS_SANDBOX=1。
- 定位：免费积分工人，用于复核/测试或第二写手。

## 修订 00:08（GitHub 同类项目调研）
同类：TeamBuddy（github.com/zhimaAi/TeamBuddy，MIT，Electron+Go，支持 Codex/Qoder/Kimi/Copilot/OpenClaw/Qwen 等 13 种 CLI，专家团团长+@）、Ordewell（Apache 2.0，计划→批准→每任务独立 git worktree→看 diff 再合并，新接入用 ACP 协议）、Bernstein（调度不用 AI，跑测试通过才合并）、dsh-agent-conductor（DSH 插件，派给 11 个 CLI 含 WorkBuddy）。
共同做法：只接官方 CLI，子进程无界面模式运行；每个工人独立 worktree；测试通过才合并；用户批准计划。
AutoClaw：基于 OpenClaw，OpenClaw 官方网关 127.0.0.1:18789 有 /hooks/agent、可选 OpenAI 兼容 /v1/chat/completions（默认关，令牌=完整操作权限）。AutoClaw 是否开放同一接口未核实。
R6-A 要求：GPT 先读 TeamBuddy / Ordewell 的 CLI 接入代码再出架构，重用其做法（许可证允许，需保留版权声明）。

## 修订 00:01（用户：为什么不直接调有免费积分的）
- 纠正：Copilot 不再列为“不接”。GitHub 官方文档：Copilot CLI 所有套餐都含，`copilot -p` 程序化模式，可改文件跑命令（需批准参数），按 AI credits 扣费。用户 Student 每月 200 credits。用途：第三家独立复核/测试，不当主力。
- 免费文字模型候选：智谱 GLM-4.7-Flash（第三方文章称官方 0 元不限期，并发低，待官网核实）。
- 原则：免费额度花在“查”和“测”上（少量、价值高），主力写代码用订阅（GPT Plus）和便宜 API（DeepSeek）；会员积分只能通过官方命令行调用，不碍官方说不允许的（agy）。

## 修订 23:58（用户指出软件内缺检查/测试工人）
- 新增执行型：DeepSeek 走 DSH 无界面模式（第三方文档称 `dsh --profile headless <prompt>` + DSH_PERMISSION_MODE=workspace-write，待在用户 Mac 上 `dsh --help` 核实），用现有 DeepSeek key。
- 备选：OpenCode（开源，`opencode run`，可用 DeepSeek/Gemini key）。注意 `--auto` 会读出 .env，禁止用。
- 规则：写的和查的不能是同一家；复核看 diff，测试由程序真跑（npm test 等），结果以退出码为准，不信工人自述。
- 分工草案：写=GPT(Codex)/DeepSeek(DSH)；复核=Qoder CLI（主）/GPT 只读；测试=程序跑测试 + 浏览器截图验收（Playwright，后续）。

## 不接（原因）
- Antigravity `agy`：Google 说消费版 AI Pro 不能被第三方应用调用，有封号风险。
- Claude Code：账号已无。
- Kimi Code CLI：Kimi API 限流 RPM 3，执行型一次任务就要几十次调用，跑不动。
- Copilot：每月 200 credits、只能自动选模型，不值得。
- DSH：未核实有无脚本调用方式，暂不考虑。

## 安全线（交给 GPT 架构细化）
1. 每个计划只能改用户在负责人窗口里选定的一个项目文件夹；禁止家目录、系统目录、my-agent 自身。
2. 仍然要用户点“派发”才动；计划里标明哪些子任务会改文件。
3. 执行前自动备份（git 仓库则先 commit / 非 git 则复制快照），完成后列出改动文件 + diff，可一键撤销。
4. 不读 .env、~/.codex、~/.qoder-cn 凭证；不开 --yolo / bypass；禁止联网工具和改文件同时开。
5. 两个执行型工人不同时改同一个文件夹（串行）；每个任务有最大轮数和超时；停止按钮能杀掉整个进程组。
6. 负责人复核时要看 diff 和测试结果，不只看工人自述。

## 顺序
0. 用户安装并登录 Qoder CLI CN（Muse 给官方命令）。
1. R6-A GPT（GPT-6.2 Astra）架构：执行型工人接口 + 上面安全线。
2. R6-B Gemini（Gemini 4 Neon High）实现。
3. R6-C Qoder（Qwen4-Max，高）复核。
4. R6-D AutoClaw（Auto 0.40x）真机：用一个测试文件夹，让负责人拆一个小功能，GPT 写、Qoder 测，确认只改了那个文件夹。
