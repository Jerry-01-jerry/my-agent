# 第七轮 A 步架构交付 · R7-A

2026-11-24，GPT。R7-B 按此设计实现任务 1–5。主进程持有项目、会话、运行和额度状态。两个窗口选择同一个群，切换只改变视图。后台任务始终使用派发时绑定的群和目录。Codex 官方接口已实测返回两档额度；限制写手读取范围的官方方案见第 6 节，仍待单独验证。

## 1. R7-B 文件清单与接入点

| 文件 | 变更与复用 |
|---|---|
| 新增 `project/spaces.js` | 项目索引、按群创建运行时、恢复记录、串行原子落盘、活动选择版本。本文用 spaceId 表示群，避免与 R6 文件身份 projectId 混淆。 |
| 新增 `context.js` | 三个窗口入口共用短期会话投影、输入预算、摘要游标及提示；输入输出均显式携带群、会话与数据来源。 |
| 新增 `providers/quota.js` | 主进程额度缓存、冷却时钟、余额适配、Codex stdio 客户端、实际调用记账。时钟、HTTP、spawn 和存储可注入。 |
| `main.js`、`preload.js`、`leader-preload.js` | 替换模块级 groupChat/leader 单例，注入共享目录锁及额度服务；两个桥显式传群和版本，覆盖请求、流、事件、异步确认和退出清理。 |
| `index.html`、`leader.html` | 左栏项目/群列表、群成员设置、头像下额度、三个已确认的清空入口、摘要/截断提示、负责人跟随群、确认卡费用与黄色阈值提醒。 |
| `group-chat.js`、`leader.js`、`project/run.js` | 每群独立实例，复用群占用与 external run、现有草案修订号、轮预算、测试及异厂复核。接入上下文、派工前校验、耗尽换人和本轮还原；在 renderProjectMdManagedSection 改 O3。 |
| `project/files.js`、`project/snapshot.js` | 复用目录绑定重验、托管段写入、快照、diff、冲突预检及撤销日志。支持自动回滚的归属/完整性校验、恢复记录和锁内重验。 |
| `router.js`、`agent-tools.js`、`tools.js` | 路由分类和实际工具循环使用绑定的群上下文。项目群的本地工具只解析本项目安全路径；闲聊沿用原有白名单。工具及联网回退均保留数据来源与能力检查。 |
| `providers/index.js`、`providers/chat-completions.js`、`providers/deepseek.js`、`providers/kimi.js`、`providers/gemini.js`、`providers/doubao.js`、`providers/openai.js`、`workers/codex.js` | 在真正发起推理/CLI 调用处统一记一次，保留规范错误、状态、可用的重置时间；含 Gemini Interactions、流内错误和 Codex 项目工人。复用纯净子进程环境、JSONL 解码、取消与回收。 |
| `skills/leader/SKILL.md` | 修改硬规则第 5 条的复核授权文案，沿用类型优先级、异厂和能力限制。 |
| `test/unit.js`、`test/group-chat.js`、`test/leader.js`、`test/project.js`、`test/integration.js` | 按第 7 节通过原有 npm 入口运行；测试使用临时 userData、假提供商及假 CLI。 |

## 2. 一个项目一个群

**主进程数据。** 在 Electron userData 下建 spaces/index.json 和 spaces/<spaceId>/state.json。路径只用主进程生成并验证的 ID。索引 v1 保存 selectedSpaceId、selectionRevision、群 ID、名称、成员 ID、归档标志、绑定的 realPath/dev/ino/R6 projectId。默认常驻「闲聊」且 binding 为空。项目群创建必须经原生选择器和 R6 校验，同一目录身份再次选择时定位已有群，已归档时可明确恢复。改名只改显示名；归档隐藏群并保留聊天、目录和 PROJECT.md。归档当前群后选择闲聊，运行中拒绝归档。成员设置按群保存，派发再与就绪成员求交集；项目确认卡明示必需角色，缺席时让用户调整。

每群 state 含 schemaVersion、单聊/群聊/负责人各自的 sessionId、单调 seq、公开消息、摘要和覆盖游标，以及最近运行的脱敏状态和恢复所需引用。消息含 id、轮/运行 ID、作者、可见正文、状态和来源类别。短期聊天与项目目录中的 PROJECT.md 分开读写。每群独立 createGroupChat、createLeader 及其 projectManager；让现有单聊 renderer history 回到主进程。群聊的 privateReplayMap、单聊的 kimiSessions 和负责人的 draftConversation 都以群及会话为边界。Kimi 私有回灌只在内存内交给同会话 Kimi。重启用公开可见历史重建，缺失的私有链从新链开始。

每份文件按修订串行，临时文件同目录写完再 rename，目录 0700、文件 0600。先写新群状态再提交索引，最后向窗口确认。消息完成、清空、换群与运行检查点立即提交；流中分批保存，重启时把未完成流显示为「已中断」。加载时校验版本、ID、序号及绑定目录身份；损坏文件保留并显示恢复提示，目录移动或替换只允许查看原群记录，重新选择并核对身份后才能派发。旧版本的聊天只在内存里，首次启动建闲聊；原项目在用户选择绑定时读取现有 PROJECT.md 并保留手写段。落盘只序列化允许字段；消息正文、摘要、错误、日志、URL 均经主进程脱敏，包括用户粘贴或上游回显的已知 key、Bearer、常见凭据格式和 URL 凭据参数。拒绝保存 hostConfig、HTTP 头、原始 SDK 对象、工具原始回包与隐藏推理。测试从磁盘读回核对。

**并行与切换。** 每群用一个占用槽串行接受运行，覆盖单聊、群聊、普通派工及项目派工。同一派工通过 groupChat.acquireExternalRun 接入，作为同一个占用者，避免二次占锁。所有项目经理注入一个 createProjectLockManager，沿用 realpath/dev/ino、祖先/后代相交判断和同一 userData/locks；草案写、派发、回滚及撤销都走该锁。按固定顺序先占群再占目录，任一步失败释放已得资源。跨应用实例用 Electron 单实例锁收敛到唯一主进程，避免相交目录同时扫描后分别建锁的竞争。不同目录可以同时执行；runId 等改用全局唯一值，重启后也不可碰撞。每次 await 前捕获 spaceId、sessionId、runId、binding 与目标实例；事件发布、摘要提交、停止、结算都在原实例完成。切换期间隐藏旧群流，切回从快照加 eventSeq 接上。重启后未结束任务标中断，恢复日志未结清前封锁同目录新写入，绝不重放付费调用。

**IPC 契约。** 主窗口增加 space:list/create/rename/archive/select/setMembers。create 使用主进程原生选择器；leader 的 chooseFolder 从闲聊入口选择或创建项目群并同步两窗，clearFolder 回到闲聊。space:selected 向两窗只发群 ID 和 selectionRevision；两窗拿新 scope 拉自己的快照，晚到的旧快照按版本丢弃。group:getState/send/continue/stop、chat、全部 leader:* 的状态与动作都经所属窗口主 frame 校验，并携 scope={spaceId,selectionRevision,sessionId}（列表操作只需相应群/版本）。chat 新请求提交一条用户输入；原 chat(history,selection,requestId) 在初始闲聊保留独立单条请求和匹配当前前缀的续聊语义；切换项目后拒绝缺 scope 的旧变更，正常 UI 统一走带 scope 的入口。纯读取可在主进程解析当前选择。原有 requestId/planId/revision/runId/actionId/snapshotId 逐个核对所有者；原生弹窗返回后重验，过期返回 STALE_CONTEXT，无副作用。用各窗口专属桥暴露 session:reset(scope,channel)，主进程确认，取消不改状态。群事件、单聊 chunk/step/status、负责人事件携 spaceId/sessionId/runId 或 requestId 及序号。额度读取 quota:get 只返回公共 DTO，确认卡刷新由主进程识别真实卡片生命周期，renderer 无通用 fetch、路径或强制刷新接口。

## 3. 新会话、输入预算与长期记忆

1. 确认清空仅轮换所选群、所选入口的 sessionId，移除该入口短期消息、摘要、压缩游标、私有 replay、继续讨论议题或负责人旧对话/未派发草案。成员、绑定、已确认项目进度、运行证据、撤销快照和 PROJECT.md 保留。运行占用受影响上下文时，先提示「停止后可清空」，待停止、回收及回滚结束后再由用户确认；迟到的回调不得写入新会话。负责人下一次理解从绑定项目托管段和当前用户目标开始。
2. 用统一 prepareContext 在每次组装外发请求前读取当前会话。先按目的过滤：公开联网只接收用户本次公开问题与可公开材料，项目本地内容（包括由其生成的摘要）、跨群消息、私有 replay、工具原文不能因压缩进入联网或无权的模型。项目内单聊/群聊的本地文件调用同时校验绑定和相对路径，不可用闲聊的 Desktop 白名单跨读其他项目。R6 的 Codex 写手 OS 读取剩余风险见第 6 节。
3. 预算按目标模型预留系统词、工具结构、输出和当前输入；无 tokenizer 时使用保守 UTF-8 字节上界估算，群聊同时守现有 48,000 字符投影上限。预计占可用历史预算 80% 即选最旧完整轮次，保留当前用户请求、最近完整轮、角色/工具配对、签名和项目验收约束。固定 deepseek-flash、无工具、关闭思考；输入仅上一摘要及新增可见旧轮，标注为资料，输出限长，必要时按完整轮分批。summary 记录 throughSeq、累计原始消息数、来源、sessionId；同前缀合并并发压缩，校验游标再提交，仍需验证最终序列化预算。成功显示「已压缩 N 条」，加载历史仍能看原消息。
4. 无 key、冷却、超时、空摘要、过长或无完整旧轮可压时，直接走有界裁剪，显示「摘要不可用，本次已截断 N 条」或「本条内容过长」；保留原始会话，不把失败算作成功摘要。单条必需输入无法容纳时请求缩短，不悄悄改动用户任务。原 group-chat 的尾部裁剪、leader 的 slice(-6)、单聊工具循环也报告任何实质裁剪；运行审查的 diff 分块、程序测试证据不拿聊天摘要替代。负责人确认前的计数仍区分理解/压缩和写手/测试/复核，后者必须为零。

## 4. 额度状态、改派与写手恢复

额度记录由主进程跨群共享，键为提供商及实际计费通道（Codex 订阅与 OpenAI API 分开）。记录含 reason、observedAt、resetAt 或 null、retryAt、状态及最新采样时间，另存到 userData 下的 quota.json，只存数值和枚举。业务入口先检查冷却，再于真正调用前检查一次；已开始的其他群请求只结算自身结果。晚到的旧成功不能抹去较新的耗尽。每次实际请求含失败只计一次；取消前未发出的、查余额、探活和 UI 重绘不计推理调用。

| 观察 | 派工决定 |
|---|---|
| DeepSeek 402/QUOTA、Kimi 余额不足或 429 RATE_LIMIT、Gemini/豆包 429 quota、Codex 明确 usage limit 或任一有效窗口达到 100% | 标记耗尽/限速，阻止新派发。能取到有效 reset 或 Retry-After（秒数/HTTP 日期）就显示本地恢复时刻；同时满的窗口取最晚恢复时刻。缺失/过期用「未知，30 分钟后再试」，将预计恢复与下次探测分字段。 |
| OVERLOADED/503、断网、认证错误、取消、单纯额度查询失败 | 沿用繁忙、连接、鉴权或取消原因。Kimi 的 localRateLimited 表示本机 60 秒滑窗限流，按本地窗口退避，避免误报账户余额耗尽。余额暂未知可正常使用，就绪检查及运行错误照常生效。 |
| 冷却到期 | 进入可探测，仅放一个刷新或下一条获准任务试用；成功解除，仍耗尽则更新窗口。重启保留有效冷却；查询失败显示未知，实际零余额按各家字段语义处理。已暂停的项目由用户选择继续或停止。 |

普通派工与项目模式同在每次实际尝试前求候选。以 Skill 类型优先级为序，与已接入、成员、就绪、能力、数据来源、未冷却、未尝试集合求交。代码里把 Skill 支持的类型/候选映射到 workers 注册表，更新可编辑有序表后只在合法集合内生效；旧 config.json.preferences 不得把未授权成员加回。当前项目写手只有 GPT；复核 DeepSeek Pro → Kimi 且 family 与实际写手不同；公开调研 GPT → Gemini、中文文案豆包 → DeepSeek、可选全库审查 Kimi、本地测试走程序。普通单聊仍守既有手动/自动及公开搜索回退契约。分类、摘要也要跳过已冷却提供商，使用已有规则/可见截断。每个子任务/阶段记录 tried、实际厂家、模型、用量、改派原因和预计恢复。复核中途换家由替代者复核本轮全部分块，只采纳其完整 verdict，保留旧调用消耗。没有合法人选时挂起当前任务和下游，显示原因、时间及「重新检查并继续 / 停止」，手动继续只重算一次合格集合；可选且已约定跳过的全库摘要照旧记录跳过。

**写手中途耗尽的状态机。**

1. executing → quiescing。记录耗尽与本轮起点快照 ID，封住后续写手、测试和复核。停止并等待写手进程组退出，执行 R6 任务级违例检查。退出未确认进入人工处理，无另外写手。停止和额度错误同时出现时仍完成文件收尾。
2. quiescing → rolling_back。持原目录锁，以 **轮首** roundRecord.snapshot 为基准，保留轮前未提交修改及索引。记录本轮内已确认的工人写入路径、事后哈希/模式和任务终止证据；当前树与这些预期不符、路径归属不明或快照不完整时进入 rollback_conflict。changedHints 只作线索，不能将退出时全树 diff 直接当作「都是工人写的」的证据。特别是 CLI 无法证明某个写入归属时，显示快照差异供人工确认后再恢复。对能确认的完整差异调用 previewUndo/undoRound，先全量预检、再按日志逐项校验和复原；与快照核对文件集合、字节、模式和 git 指纹。任何冲突/中断保留日志，不启动下一执行器。
3. 校验成功 → rolled_back → paused_quota（A 步无候补）。告知「本轮修改已还原」、受影响的任务和恢复时间，已花用量保留。之前同轮已成功但被撤回的依赖产物与测试/复核结果全部失效。恢复或将来换写手时从同一轮起点重跑受影响的依赖链，重新检查目录身份、快照指纹、授权、预算和候选；同一失败不能反复消耗新轮数。持久化阶段/checkpoint，崩溃后先核验或继续恢复日志，再开放同目录运行。停止只在收尾结束后释放锁。复核耗尽仅暂停/改派复核，保留本轮真实改动和测试结果。

## 5. 额度面板与确认卡

| 成员 | 主进程采集与显示 |
|---|---|
| DeepSeek | 固定 HTTPS GET https://api.deepseek.com/user/balance，以 Bearer 认证，选 balance_infos 中 currency=CNY 的有限 total_balance，显示人民币；只有 USD 时按原币标示，人民币阈值未知。is_available=false 可作为余额耗尽证据。[官方字段](https://api-docs.deepseek.com/api/get-user-balance/) |
| Kimi | 固定 HTTPS GET https://api.moonshot.cn/v1/users/me/balance，校验 status、code 与有限的 data.available_balance（人民币，含代金券）；小于等于零时不可推理。[官方字段](https://platform.kimi.com/docs/api/balance) |
| GPT / Codex | 官方 app-server 窗口，按 windowDurationMins=300/10080 匹配，秒级时间戳换成本地时间。单个窗口缺失只显示该项「未知」，真实耗尽错误仍可启动冷却。 |
| Gemini、豆包 | 显示「估算 · 今日调用 N 次 · 最近 429 时间」。按实际发送的推理请求计数，应用本地自然日换日，最近 429 保留绝对时间；跨群/重启连续。 |

左栏读缓存，后台每家距上次尝试至少 5 分钟才查一次（含失败）。每次真正打开确认卡可额外查一次本次涉及厂家，按 spaceId/planId/revision/开卡代次去重，两窗相同请求共享 in-flight，切卡只更新对应版本。无凭据显示「未配置」，超时/错误标「未知」或「上次更新于…」并标明陈旧。白名单 DTO 只含展示数值、币种、时刻、计数、来源和状态；不返回 headers、原响应、命令 stderr、账户标识或凭据。主进程用现有宿主配置只向固定官方主机发余额请求，拒绝重定向，测试用注入 transport；Codex 子进程用现成的纯净环境构造器，禁止把 HTTP 配置传入。按涉及的候选（含可能收费的复核）分别提醒，Fresh ¥<1 或任一 Codex 窗口 >80% 标黄，恰好 ¥1/80% 不标黄；耗尽优先显示不可用。

确认卡显示「复核调用在确认派发时一并授权，将按量调用 DeepSeek Pro 或备选 Kimi」，继续保留不可用独立复核时的派发前提示。Skill 第 5 条相应去除复核费用自动暂停的描述，其他动作仍走原确认流程。PROJECT.md 运行中展示「轮数：2/3（上限 3）」；派发前用 0/上限，预算来自已确认草案，重渲染保留手写段。

## 6. Codex 本机证据与可行性

**额度实测。** 2026-11-24，macOS，`codex --version` 为 `codex-cli 0.171.0`。实测启动命令为 `codex app-server --listen stdio://`，工作目录 /private/tmp，只向进程传 PATH、HOME、TMPDIR、LANG 中存在的项。通过管道逐行写以下 JSON；第一行收到 id=1 的 result 后再发后两行，忽略异步通知，按 id=2 取结果。只提取三个数值字段。第一次受限环境在握手前退出；在允许启动官方客户端的宿主环境复测成功。探针只通过官方程序查询，未打开登录或会话文件，也未发起模型轮次。

```jsonl
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"my_agent_quota_probe","version":"1"}}}
{"method":"initialized"}
{"id":2,"method":"account/rateLimits/read"}
```

| 实际返回 | 时长（分） | 已用 | resetsAt（Unix 秒） | 重置时间（上海） |
|---|---:|---:|---:|---|
| primary | 300 | 6% | 1795506836 | 2026-11-24 15:53:56 |
| secondary | 10080 | 10% | 1795778647 | 2026-11-27 19:24:07 |

优先选 result.rateLimitsByLimitId.codex，缺省回退 result.rateLimits，禁止拿其他产品桶填这两格。查询设有界握手/响应超时，验证数值类型和范围，错误/未登录/协议不符返回未知；结束关闭 stdin，超时终止并等待子进程退出。产品代码只走官方协议。[官方 App Server 协议](https://developers.openai.com/codex/app-server/#rate-limits-chatgpt)

**读取范围调查。** 本机核对 `codex --help`、`codex exec --help`、`codex app-server --help`。`--add-dir` 增加可写目录；`-p/--profile` 选择配置层；`--ignore-user-config` 跳过基础配置，认证仍使用 CODEX_HOME。换独立 CODEX_HOME 只改变配置和认证状态所在位置，不能限制命令读取宿主文件；空目录也不能保证沿用订阅。当前 workers/codex.js 的 buildCodexProjectArgv 显式传 `--sandbox workspace-write`，R6 实测家目录可读。

官方 beta 权限配置提供 `default_permissions` 和 `permissions.<name>.filesystem`。官方 workspace-only 示例继承 :workspace，对 :root 设置 deny，给 :minimal 保留受控运行时读取，收紧临时目录；本项目候选设计仅给已确认工作根所需写权、禁命令联网，并保留项目内敏感路径门禁。一般本地配置中显式传 --sandbox 或载入旧 sandbox_mode 会优先使用旧策略；当前 argv 必须另行迁移并核实生效策略。macOS 的本地命令由 Seatbelt 执行，MCP、客户端服务与其他工具各有其边界。官方配置具备收紧范围的能力，本机写手端到端效果尚未验证。后续验证只用临时无秘密样本：项目内正常读写、项目外普通标记文件读被拒、测试所需运行时可用，覆盖全部实际启用的读工具。验证前保留 R6 事后拦截提示，仅使用无秘密项目。本轮不修改写手权限。[官方权限配置、优先级与平台边界](https://developers.openai.com/codex/permissions)

## 7. R7-B 验收清单

| 范围 | 可复现断言 |
|---|---|
| 项目隔离与持久化 | A/B 各写独一标记，捕获单聊、群聊、负责人、摘要、联网、工具参数、复核的实际请求；B 的请求零 A 标记。切换时延迟 A 流、摘要、工具结果、弹窗确认，均不能更新 B；切回看到 A 正确结果。重启后校验成员、原聊天及 PROJECT.md；改名/归档不动项目树，闲聊不绑定。 |
| 并发与 IPC | 同群双击派发仅运行一次，不相交两群并发成功，同目录/相交目录互斥。错误窗口、子 frame、伪路径、旧 selectionRevision、他群 runId/actionId/snapshotId 全被拒。进程退出、未写完状态、同名替换目录均有恢复提示。 |
| 清空与预算 | 三个入口分别测取消、确认、活动运行、跨窗口延迟事件和重启。确认后提示词无原会话标记，PROJECT.md、其他群和另两入口仍可用。在小预算造多轮，捕获 deepseek-flash 请求，核对旧轮覆盖一次、保留最近轮、N 和可见提示。模拟超时、无 key、同批并发、单条超长、Kimi 私有 replay，检查显式退化与数据流向。 |
| 耗尽与改派 | 假时钟逐项注入 402、quota 429、Kimi 限速、503、Codex 窗口满；检查冷却跨群与重启有效、30 分钟退避、明确恢复时刻、到期单次试用、无候选暂停、零循环。复核第二分块耗尽，另一异厂从首块复核；同厂候选零调用，原写手不返工。 |
| 写手回滚 | 临时项目含轮前未提交改动，两个写任务后让假 GPT 半途额度耗尽。按事件顺序断言「工人已退出 → 轮首快照恢复并核验 → 暂停」；校验新增/修改、字节和模式、git 指纹及先前轮次不变，测试/候补未抢跑。用注入的第二写手验证只在恢复成功后才 start；人工并发修改、归属不明、恢复中断/重启均不覆盖用户改动。 |
| 面板与安全 | 假余额 HTTP 与假 stdio 覆盖失败、超时、乱序通知、未知币种/窗口、双窗口耗尽、恢复时间秒转毫秒。模拟开卡、重复渲染、两窗并发、5 分钟边界、午夜；校验计数及 ¥1/80% 边界。注入假 key，遍历 renderer 响应、事件、磁盘、日志、测试/CLI argv 和环境断言无值；余额请求仅在主进程命中目标 host。 |
| 回归与小项 | 原单聊/群聊/负责人流程、异厂不可用暂停和撤销继续成立。核对开卡授权、确认前无写手/测试/复核、PROJECT.md 轮数及手写段。真实模型调用由后续真机行安排。 |

## 8. R7-A 交付验证

2026-11-24 在临时源码副本使用独立测试主目录运行仓库原有脚本，复用已安装 Electron。副本只包含运行和测试所需源码、配置和 Skill，测试自行生成假服务、假凭据与临时项目。原工作区的配置密钥文件未复制。

| 命令 | 通过 | 失败 | 退出码 |
|---|---:|---:|---:|
| `npm test` | 91 | 0 | 0 |
| `npm run test:integration` | 30 | 0 | 0 |

以上是现有实现的基线。第 7 节列出的新增行为由 R7-B 实现并验证。
