# 第七轮 C 步：接入 CodeBuddy / Copilot / Qoder 三个 CLI（Muse 2026-11-24 18:10）

## 背景
- 老板已在 Mac 装好并登录：`codebuddy` 2.186.0（腾讯，默认模型 hy4-preview）、`copilot` 1.0.114（GitHub Copilot Student，只能 Auto 选模型）、`qoderclicn` 1.1.96（Qoder CN Pro，Qwen）。命令名是 qoderclicn，不是 qodercn。
- 现状：Copilot 自带一个 computer-use MCP（能操作整台电脑）；Qoder 加载了 4 个 MCP + 26 个 skills。
- 老板要求（11-24 18:08）：这些工具以后可能要「顶上」（GPT 写手额度用完时接替）。

## Muse 决定
1. 本步只接入为**复核者**，并把「顶上当写手」所需的东西提前设计好，但写手资格要等单独一步真机证明读取范围被限制在项目目录后才打开（同 R7-G/R7-H 的做法）。
2. **只在 my-agent 调用时**关掉它们的 MCP 服务器（尤其 computer-use）：复核和写代码都不需要操作整台电脑，MCP 会绕过「只改确认的那一个文件夹」这条底线。老板自己在终端手动用这些工具时一切不变，程序不得改它们的全局配置文件。skills 是文字说明，不需要强制关，能关则关、关不了不阻塞。
3. 厂商口径：Qoder = 阿里（Qwen）；CodeBuddy = 腾讯（混元），若其输出显示用了别家模型则按实际厂商算；Copilot Auto 可能选到 OpenAI 模型 → 记为「厂商不确定」，写手是 GPT 时不得用 Copilot 复核，除非本次输出里能确认实际模型不是 OpenAI。

## 任务
0. **先查参数，再写代码**：对三个 CLI 各跑 `--help`（及子命令 help），把这些写进交付文件：非交互模式怎么调（如 `-p`）、输出格式（JSON/流）、指定工作目录、权限/只读模式、关闭 MCP/工具的方法、选模型、超时/退出码、检查登录状态的无副作用命令。不登录/登出，不读它们的配置与凭据目录（~/.codebuddy、~/.copilot、~/.qoder-cn 等）内容。
1. **适配器**（workers/ 下各一个，沿用现有复核者接口）：输入只给现有复核者拿到的同样内容（脱敏 diff + 程序测试结果 + 验收条目），走 stdin；在空的临时目录里运行（不是项目目录、不是家目录）；MCP 关、写文件/执行命令类工具关或只读；子进程 env 白名单（无任何 API key）；超时；输出解析成现有的 pass/fail + 理由格式。某个 CLI 关不掉工具或 MCP → 不接入、在交付文件里写明原因。
2. **复核者池**：在现有 DeepSeek Pro → Kimi 之后按 Qoder → CodeBuddy → Copilot 顺序加入，遵守写手≠复核者厂商；耗尽/限速沿用 providers/quota.js 的冷却逻辑；额度面板对三者显示本地次数「估算」。
3. **可用性检测**：启动时检查命令存在 + 无副作用登录检查；未装/未登录 → 面板显示「未安装」「未登录」，自动跳过，不报错。
4. **写手预留（不启用）**：为三者写好「项目目录读写、其余只读或禁止」的调用参数草案，写进交付文件，标明哪些能做到、哪些做不到；不接进写手流程。
5. **R7B-C O-A**：闲聊负责人窗口已有未派发草案时，若新输入被判为项目任务，在修订结果旁提示「这像是一个项目任务；要换到项目文件夹执行，请先重置负责人或点『找文件夹』」，并加一个「找文件夹」按钮直接走建议卡流程。

## Muse 补充（11-24 18:14，老板截图 CodeBuddy /model 列表）
- CodeBuddy 用 WorkBuddy 积分，**能手动指定模型**（带倍率）：hy4std 0.29x、hy4flash-free 0.00x（当前全局默认）、hy4flash 0.03x、deepseek-v4.1-flash 0.11x、glm-5.3 0.69x、glm-5.3-flash 0.08x、glm-5.2 0.79x、space-bunny 0.08x、minimax-m3.1-flash 0.08x、minimax-m2.7 0.19x、kimi-k3.1-pro 0.97x、kimi-k3-1 1.62x、kimi-k2.8-preview 0.77x、deepseek-v4-pro 0.51x、step-5-preview 0.33x、mimo-v2.6-pro 0.13x。
- 因此 CodeBuddy 不算「厂商不确定」：适配器**每次调用必须显式传模型**（用 --help 查到的会话级模型参数，不改全局设置），厂商按模型名算（hy4*=腾讯、deepseek*=DeepSeek、glm*=智谱、kimi*=月之暗面、minimax*=MiniMax、step*=阶跃、mimo*=小米、space-bunny=未知不用）。查不到会话级模型参数 → 不接入并写明。
- 复核默认模型：**hy4std**（腾讯，0.29x）；配置项可改。设置里列出可选模型时展示倍率。
- 写手预留（任务 4）候选：glm-5.3（Max）、kimi-k3.1-pro、deepseek-v4-pro——仍不启用。

## Muse 补充（11-24 18:17，老板指出少接）：第二批
- 原定 C 步顺序是 CodeBuddy → Copilot → Qoder → **DSH → AutoClaw 网关**，第一版说明漏了后两个。
- 本行（R7C-A）任务 0 顺带对 `dsh --help` 做同样的参数记录，不写适配器。
- 第二批另开一行（R7C-D，等第一批真机测过）：① DSH（DeepSeek Harness，~/.local/node-global/bin/dsh）——定位备用写手，先按任务 4 写参数草案，复核角色不需要（DeepSeek 已经走 API 复核）；② AutoClaw 网关（OpenClaw，本机端口 18789 待核）——只走官方文档的网关接口，不做 GUI 自动化、不读不要网关 token，由老板自己填；定位复核者（GLM/Auto，智谱算一家）。
- **Kiro（Muse 11-24 18:20 查完，归第二批）**：AWS 出品。免费版 50 积分/月，可用 Auto、Claude Sonnet 4.5/4.0、DeepSeek 3.2、MiniMax、GLM-5、Qwen3 Coder（第三方 11-02 核官方页）。定位：复核者，固定 Claude Sonnet 4.5 = 团队里唯一程序可调的 Anthropic 厂商。要求：用 kiro-cli（不是 IDE 的 kiro 启动器）；`kiro-cli chat --no-interactive --model <显式> --output-format stream-json`；只给 `--trust-tools=read` 或更少，**禁止 --trust-all-tools / --trust-workspace**，若无 API key 的免费登录不用 trust-all 就跑不了无交互模式 → 不接入；老板先关掉内容用于训练与 telemetry；官方无头模式的 KIRO_API_KEY 要付费版，不买。学生免费一年走 SheerID 学校名单，湖科大不在列表里，不尝试。
- 暂不接：Kimi Code CLI（已有 Kimi API，CLI 订阅路线要会员）；Kiro（待老板说要不要、条款未核）；Ollama 本地 1.5B（太弱）；Antigravity（谷歌明确不支持第三方编排）；Manus（只做云端网页调研，另议）；Cursor（登录未解决，等客服）。

## Muse 补充（11-24 20:12，第一批 R7C-C 真机已通过）：第二批 R7C-D 开工
三件事，按顺序；每件先查参数/官方文档再写代码，查不到就不接入、写明原因，不阻塞其余两件。

**D1. DSH 备用写手（只写草案 + 可用性检测，不启用写手资格）**
- `~/.local/node-global/bin/dsh` 是悬空符号链接（指向已失效的 AppTranslocation 路径），真实可执行文件在 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。**不要修改或删除老板的符号链接**；程序的可用性检测按「可信 PATH → 应用包内真实路径」顺序找，并识别悬空链接（面板显示「链接失效，已用应用内路径」）。
- 先跑 `dsh --help`、`dsh --profile headless --help`（及相关子命令 help），记录：无交互调用、JSON 输出、工作目录、权限预设、审批策略、能否关 MCP/工具、能否选模型、无副作用登录检查。不读 $DSH_HOME/profiles 等配置内容、不读凭据。
- 写手参数草案（同任务 4 口径）：项目目录读写、其余禁止能否做到；做不到的如实写。厂商 = DeepSeek。注意：写手是 DSH 时复核不能用 DeepSeek Pro（同家），草案里写清此时复核池应跳到 Kimi/Qoder/CodeBuddy（CodeBuddy 不得选 deepseek* 模型）。
- DSH 仍留在 UNINTEGRATED_WORKERS，validateRoundPlan 不能把它派成写手。

**D2. AutoClaw 网关复核者（OpenClaw）**
- 只用官方文档公开的网关接口。先查 AutoClaw/OpenClaw 官方文档：本机网关是否存在、端口（传说 18789，待核）、认证方式、接口形式（如 OpenAI 兼容 /v1/chat/completions）、能否关工具/技能只做纯文本对话。把文档链接和原文要点写进交付文件。**找不到官方文档 → 不接入**；不做 GUI 自动化，不逆向未公开协议。
- 网关 token：由老板自己填进 .env（变量名在 .env.example 里加一行空值，如 AUTOCLAW_GATEWAY_TOKEN=）。你不读 .env、不读 AutoClaw/OpenClaw 配置目录里的 token；token 只在主进程 HTTP 请求里用，不进任何子进程 env、日志、renderer、报告（加单测断言）。未填 token → 面板显示「未配置」并跳过。
- 请求只发 127.0.0.1（白名单主机）、拒重定向、超时；输入同现有复核者（脱敏 diff + 测试结果 + 验收条目）。厂商 = 智谱；模型为 Auto 且回显看不到实际模型时按「智谱」计（AutoClaw Auto 只在智谱模型间选）——若文档或回显显示会路由到别家，改为「厂商不确定」，按 Copilot 规则处理。
- 复核池顺序：DeepSeek Pro → Kimi → Qoder → CodeBuddy → AutoClaw → Copilot。

**D3. Kiro 复核者（条件接入）**
- Muse 20:11 核对：Mac 上目前**没有 kiro-cli**（只有 Kiro.app 和 IDE 启动器）。你不要安装它。
- 本行只做：可用性检测（未安装 → 面板「未安装」、自动跳过）+ 按上面 18:20 的条件写好适配器骨架和单测（用假输出测解析、拒收 trust-all、拒收工具调用），实际参数标「待 kiro-cli 安装后核实」。安装和关 telemetry 由老板另行来做。厂商 = Anthropic（固定 Claude Sonnet 4.5）。
- 顺序放在 CodeBuddy 之后、AutoClaw 之前。

**共同要求**：三家都不动 workers/codex.js 写手权限；不改它们的全局配置；可用性检测无副作用；确认卡复核链文案同步更新；面板「复核 CLI」区加新成员。顺手修 R7C-C 的 O-1：面板状态为「状态未知」时旁边显示「点刷新重新检测」，且生成项目草稿时实算的可用性要同步刷新面板。O-2、O-3 不做。

**Muse 裁定（11-24 21:20，R7C-D 进行中，验收时执行）：AutoClaw 网关暂不接入**
- Muse 亲读 OpenClaw 官方文档 docs.openclaw.ai/gateway/openai-http-api：/v1/chat/completions 走完整 agent 运行；token/password 鉴权按 owner/operator 全权限（含 operator.admin），忽略更窄的 x-openclaw-scopes；目标 agent 允许敏感工具就会用。工具在网关内部执行，tool_choice:none + 拒收 tool_calls 拦不住服务端已发生的调用。
- 按本步规则「关不掉工具或 MCP → 不接入」；且该 token 等同网关管理员凭据，不交给 my-agent。
- 处理：autoclaw 适配器代码可保留，但默认不进复核池（零调用，面板显示「未启用（网关无法关工具）」）；.env.example 的 AUTOCLAW_GATEWAY_TOKEN 行注明「暂不使用，请勿填写」。以后只有官方支持无工具 agent + 比共享 token 更窄的鉴权 + 真机证明零工具执行后才重开。R7C-D 交付若未做到，由下一行复核修正。

**Muse 方案（11-24 21:30，老板要求「不能怕，想办法解决」）：智谱复核者两条路**
- AutoClaw 复核的真正价值是「智谱 GLM」这一家厂商。
- **路 A（主线）：直连智谱官方 API**，和 DeepSeek/Kimi 适配器同款纯文本调用：服务端不跑 agent、不执行工具；key 只管模型调用，不是管理员钥匙。官方文档 docs.bigmodel.cn：GLM Coding Plan 的 OpenAI 兼容地址 https://open.bigmodel.cn/api/coding/paas/v4（按量付费为 /api/paas/v4，套餐 key 发到按量地址会 429/1113）；模型如 glm-5.4、glm-5.3-flash。变量名 ZHIPU_API_KEY（老板自己填 .env）。主机白名单 open.bigmodel.cn、拒重定向、超时、主进程注入、请求体不带 tools。待老板确认他的 Coding Plan 是否就是智谱开放平台的 GLM Coding Plan、能否在 open.bigmodel.cn 看到 API Key。
- **路 B（备选，若一定要用 AutoClaw 积分）：网关 + 锁死的专用复核 agent**。OpenClaw 文档（tools 页）支持按 agent 设工具策略：agents.list[].tools.profile="minimal" + deny ["group:openclaw","group:runtime","group:fs"] 等（deny 优先），请求用 model="openclaw/<该agentId>"。前提：①老板自己改 AutoClaw 配置（程序不改）；②真机证明零工具：让该 agent 读合成标记文件/跑命令必须失败；③共享 token 仍是管理员凭据，只存主进程内存、只发 127.0.0.1，确认卡显示风险行。AutoClaw 桌面版是否暴露这套配置未核，核不到就只走路 A。
- 两条路都算「智谱」一家，复核池位置不变（CodeBuddy 之后）。开工放在 R7C-D 验收之后的单独一行。
- **更正（11-24 21:27）**：老板截图显示他没有智谱 Coding Plan（AutoClaw「模型与 API」页：BigModel 已绑定，但「暂无可用的 Coding Plan 套餐」；1.5X 只是订阅入口）。路 A 改为：智谱标准 API Key + 按量地址 https://open.bigmodel.cn/api/paas/v4，先用免费文本模型（如 glm-4.7-flash，实施前以官方定价页为准）；开工者须处理低并发限流（返回限流按 quota.js 通用退避）。
- **路 B 关闭（11-24 21:36）**：老板截图核实 AutoClaw 桌面版「新建/编辑智能体」只有头像、名称、场景、描述、模型、默认项目、可见性/可调用开关，没有任何工具/技能开关；运行权限只有默认/自动审核/完全访问。不手改 ~/.openclaw 配置（桌面版是否读它未核，风险大）。智谱复核只走路 A；AutoClaw 积分继续用于真机测试。

## Muse 补充（11-24 22:22）：R7C-G 智谱复核者（路 A）

**目标**：新增纯文本「智谱 GLM」复核者 `providers/zhipu.js`（或照现有 DeepSeek/Kimi 复核适配器的位置与写法），厂商 = 智谱（zhipu）。

1. **先查官方文档再写**（docs.bigmodel.cn 的 API 参考、模型页、定价页、速率限制页）：核实 chat completions 地址（预期 `https://open.bigmodel.cn/api/paas/v4/chat/completions`）、鉴权头、请求/响应字段、错误码（限流 1302、余额不足 1113 等）、默认模型 `glm-4.7-flash` 是否仍标「免费」。查到的原文要点写进交付文件；查不到或已不免费 → 停下，在交付文件写明，不硬接。
2. **调用形态**：与 DeepSeek/Kimi 复核完全同款——输入同一份脱敏 diff + 程序测试结果 + 验收条目，输出解析为 pass/fail + 理由；请求体**不带 tools / tool_choice / functions**；响应若含 tool_calls/function_call → `TOOLS_UNSUPPORTED` 拒收；`thinking` 用文档允许的默认值即可。
3. **安全**：key 变量名 `ZHIPU_API_KEY`，**老板自己填 .env，你不读 .env**；只通过主进程 host-config 注入，不进子进程 env、日志、renderer、报告、磁盘；`collectKnownSecrets` 纳入它；主机白名单仅 `open.bigmodel.cn`，`redirect:'error'`、拒 3xx，超时；未配置 key → 面板「未配置」、零请求、自动跳过。
4. **复核池**：位置 CodeBuddy 之后、Kiro 之前 → `DeepSeek Pro → Kimi → Qoder → CodeBuddy → 智谱 → Kiro → Copilot`；异厂规则照旧（写手为智谱时跳过；CodeBuddy 选 glm* 模型时与智谱同家）。模型可在 config.json `reviewers.zhipuModel` 配置，默认 `glm-4.7-flash`，下拉只列文档确认存在的文本模型，并标注哪个免费。
5. **额度**：无余额 API 就按 Gemini/豆包 做「估算」本地今日次数；1302/429 走 quota.js 现有短退避→冷却阶梯；免费模型并发低，同一时刻只发 1 个请求。1113（余额不足）→ 标该渠道耗尽、按规则换下一家。
6. **测试**：单测覆盖白名单/拒重定向/无 key 零请求/tool_calls 拒收/错误码分类/池顺序/异厂规则/key 零泄露；真实调用用例默认跳过，`RUN_REAL_ZHIPU=1` 才跑（老板填 key 后由真机测试那一棒开）。
7. **禁止**：不改 workers/codex.js；不改任何 CLI/应用全局配置和 dsh 链接；不装 kiro-cli；不碰 AutoClaw 停用逻辑；不读 .env/凭据。

备注：免费模型的内容是否被用于训练，按定价/用户协议页核实后写进交付文件；复核输入本来就只有脱敏 diff，不含 key。

每条配回归。真实 CLI 调用的集成用例默认跳过，设 `RUN_REAL_CLI=1` 才跑（同 RUN_REAL_CODEX）。禁止同前：不读/写 .env 与凭据，不 codex logout，不加 --yolo/bypass，不改 workers/codex.js 写手权限部分。
