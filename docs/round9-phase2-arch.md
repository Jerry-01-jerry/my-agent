# R9 二期架构：项目成员怎样续接、反问和交付

## 起因

一期先交付 Qoder 单次流式写手。R9-A 验证了单次写作和程序测试，跨进程续接仍待取证。R9-C 的 D3 将跨任务记忆、反问和群内直派列入二期，并规定撤销即丢弃成员会话。R9-L 的 AWS Quick 复核指出，初稿的反问缺少合规载体，ACP 权限与会话存储需要重新取证，事件日志与一期执行状态也需要划清权威边界。R9-L2 按 Muse 对 D-1–D-4 的裁定修订这一设计。[一期架构 §4、§5.1（⑨）](round9-arch.md) · [R9-C 复核 D3、Q7](review-r9-c.md) · [R9-L AWS Quick 复核](review-r9-l.md)

## 改了什么

- 修订 `docs/round9-phase2-arch.md`。§1–3 定义派工、聊天、Qoder ACP 准入以及反问后的停机与恢复。§4 明确事件日志的权威范围和落盘契约，§5 定义发布后的独立笔记提交，§6 调整依赖、复核关口与验收条件，文末逐条对应复核意见。
- 一期接线已拆为 R9-W1–W6。二期的成员 harness 接入只覆盖 Qoder，协议与投影先用假适配器开发。其余三家的调研与实施前置条件见附录。[R9-L2、R9-W1–W6 及 R9 规划](../tasks/BOARD.md)

## 1. 从两个入口到同一份交付

| 时点 | 负责人派子任务 | 老板在当前项目群选中 @成员 |
|---|---|---|
| 形成草稿 | 已授权的负责人计划提交目标、验收项、指定写手和选择理由 | 显式选择「派任务」，将当前群的成员 ID、目标及验收项送入同一草稿接口。选中的聊天片段可随草稿供老板确认 |
| 主进程出卡 | 显示负责人所选成员及选择理由，校验写手和复核池 | 锁定老板点选的成员；该成员不可用时在卡上说明原因，等老板决定 |
| 批准和执行 | 老板确认卡，记录来源为负责人 | 老板确认同一张卡，记录来源为直接指派 |

两种来源共用一种确认卡，显示来源、项目及绑定代次、模式、目标和验收项、写手和异厂复核池的模型家族、恢复方式、测试指纹、一期风险项、调用/费用/轮数上限及反问能力。支持反问时显示答复人及截止时间。启用 ACP 时，卡还显示生效的工具和权限白名单。运行时仍核实两侧实报家族。

只有当前窗口认证的老板操作能触发直接指派。引用、转发、模型输出里的 @ 和历史回放只供阅读。两个入口进入同一个宿主调度函数。确认时 renderer 只递交选中项 ID 和草稿版本。主进程重验绑定、模式版本和成员资格，串行处理确认、项目写锁与预算预留。相同确认返回原任务，两窗确认不同草稿时，后者看到项目占用；等待后须重新校验。批准和预留完成前，与该任务相关的成员、测试、复核调用数均为零。

**统一执行顺序。** 固定写手及可用复核池 → 轮前快照 → 一期启动器和当次自检 → 载入成员笔记和新建/续接会话 → 写手自行分步工作（反问须符合 §2.1 的准入条件） → 停止并冻结候选 → 以一期规定的已验收测试命令在测试沙盒获取退出码 → 异厂复核同一冻结版本 → 在一期发布闸门内提交并核对项目版本 → 总结、结算、释放锁。可执行配置变更等需老板点头的事项进入一期确认卡。只有正常退出码 0、复核通过且所发版本与两份证据一致，任务才能成功。发布前后身份或内容不符时作废相关证据；按一期恢复流程处理后重新验收。日志区分候选检查点与已提交检查点。

每个项目同时一个写手。复核匹配写手和复核员**实报的模型家族**，并沿用一期已经验收的复核方式。未知、同厂或临时换模使该次结论失效；已授权池中无可用异厂则暂停。提案来源、持续会话和协作模式均不改变这些条件。启动、代理、候选冻结、测试、发布、撤销和孤儿进程处理以任务板一期接线项为准。[一期接线验收范围](../tasks/BOARD.md)

**项目群普通对话。** 聊天使用独立的 `role=chat` 会话键，按项目、绑定代次及成员隔离。聊天只接收该群授权的文本上下文，项目副本、项目读写和工具均禁用，聊天历史与写手会话独立。宿主按项目执行聊天的每日调用和费用上限，用量计入现有账本并投影为 `usage.*`。老板显式点「派任务」时，才将选中的片段作为草稿材料。宿主已登记的开放问题才有「回答此问题」入口；有开放问题时，直接发群消息会提示使用该入口。方案 C 下，真实 Qoder 输出里的提问文字按普通交付文本显示。

### 三种协作模式

模式归项目绑定所有，由老板设置，主进程维护 `modeRevision`。新项目建议默认「自动」；旧项目缺字段时沿用现有负责人流程，读作「自动」。切换只影响后续派工，已批准任务使用卡内冻结的模式、答复路由与预算。

| 模式 | 谁提案，谁答疑 | 群里的呈现 |
|---|---|---|
| 自动 | 负责人可在计划内提案，老板也可显式 @ 派活。计划内业务问题先问负责人；老板直派默认问老板 | 默认显示待确认、须老板答复和最终结果；其余过程可在任务视图展开 |
| 群聊协作 | 两个入口都可用。问题发到群内，按确认卡点名已获批的负责人或老板答复 | 显示全部派活、提问、回答、交付和复核气泡；以确定性模板呈现，点击可定位到事实 |
| 各自独立 | 老板直接给成员派活，禁止负责人自动向其他成员分派或转派。问题由老板答；确认卡仍指定独立复核员 | 群里显示老板与受派成员的线程及验收结果，其他成员不会因看到消息自行开工 |

切换先落模式事件。未确认的旧卡失效并可按新模式重建，进行中的任务可由老板显式取消再重派；切换本身不触发调用。模式、选中群、审批版本分别校验，切群后的迟到结果仍投影到原项目。

## 2. 一个成员在一个项目里记住什么

写手的宿主会话键取 `spaceId / bindingEpoch / bindingIdentity / memberId / role=writer / verifiedFamily`。绑定身份沿用一期封存值。复核每次使用干净上下文。私有索引保存协议和 CLI 版本、能力证据版本、原生会话 ID、私有数据目录及其散列、稳定 cwd 身份、最后已提交检查点、活跃尝试及待核对状态。原生会话 ID、transcript 和登录材料限宿主私有存储。

**恢复顺序。** 启动新进程前须通过 R9-W1 ⑦ 的孤儿扫描，端口在扫描通过前保持拒绝。接续候选时，一律从 R9-W1 ⑥ 的宿主冻结暂存重建工作副本，旧副本丢弃。进程回收后，宿主计算该写手会话数据目录的散列并写入私有索引；加载前核对版本、绑定、隔离后的 cwd 身份、检查点及散列。散列不一致就落 `session.invalidated` 并封存该目录，从笔记和新的私有会话目录开始。停止或崩溃后先核对副作用和未决调用，用量未知的提示禁止重发。已完成子任务才推进已提交检查点；等待答复时另存原尝试绑定的冻结候选引用。加载回放只更新历史显示。

| 成员 | ACP 入口和续接证据 | 反问载体 + 证据 |
|---|---|---|
| Qoder | `qodercli --acp`，国内版核对实装的 `qoderclicn`。适配 `initialize / session/new / session/prompt / session/load / session/cancel`。跨进程加载以 §2.2 的按 CLI 版本准入记录为依据。一期 `-p -o stream-json --no-session-persistence` 提供单次回退 | A1 采用宿主进程内 `127.0.0.1` 临时端口的 Streamable HTTP MCP 单工具 `my_agent_ask({reason, question, to})`。每个写手进程使用独立 Bearer 令牌，`to` 仅作参考，按确认卡路由。L6a-A 须以零模型探针、一次受控真机调用和独立异厂复核证明 ACP 下恰好只有这一个可见 MCP 工具。门控通过前按 C，L4 只验假成员，真实 Qoder 的确认卡显示「不支持反问」 |

写手能力分为「跨进程 ACP / 跨进程原生 / 从笔记新开」。跨进程加载要求该版本的准入记录证明新 PID 能续接，且当前索引核验通过。原生恢复只有逐版本证明按指定 ID 加载后才可登记，同时记录参数模板、存储类别及实测证据。缺少已证续接能力时默认从已提交笔记新开，确认卡显示实际能力。旧 Codex ephemeral 草稿沿用既有入口，二期 @ 直派的可选写手为 Qoder。

### 2.1 ACP 模式的安全增量

- **权限和探针。** ACP 启动继承 R9-W1 ④ 的显式 `--permission-mode` 和工具白名单，禁止 Bash 和除获准的 `my_agent` 之外的外部 MCP。`--disallowed-tools mcp_call mcp_get mcp_list` 与 `--tools` 白名单保持不变，不得为了启用反问而放宽。零模型探针在实装 CLI 和实际 profile 中核对 ACP 可用工具及权限，验证许可范围内的操作能执行，并复验 R9-D2 的 Read、Grep、Glob 对 `.auth` 和家目录合成标记全部拒绝。ACP 基线探针失败时仅开放一期单次模式。
- **单工具例外（A1）。** 宿主进程内的 Streamable HTTP MCP 服务只监听 `127.0.0.1` 上由系统分配且不等于 `PROXY_PORT` 的临时端口。每个写手进程使用全新随机 256 位 Bearer 令牌，绑定 `(spaceId, bindingEpoch, runId, taskId, attempt, memberId)`，通过 `session/new` 或 `session/load` 的 stdin JSON-RPC 下发 `mcpServers: [{type:"http", name:"my_agent", url, headers}]`。令牌和端口仅用于宿主与 CLI 间的反问链路，禁止进入事件、IPC、preload 和 renderer。令牌加入 `redactProxyCredentials` 脱敏列表，封存前扫描日志和会话目录（含 `qodercli.log`、`projects/**`）中的令牌残留，命中即脱敏，无法扫描则拒绝封存。新进程加载会话时使用宿主下发的新令牌，禁止复用会话中残留的旧配置，旧令牌随原进程回收而失效。
  - 服务只实现 `initialize / notifications/initialized / tools/list / tools/call / ping`，只公布并接受 `my_agent_ask`，不声明 resources 或 prompts。`Host` 必须精确匹配 `127.0.0.1:<MCP_PORT>`，有 `Origin` 即拒，只接受 POST 与 `application/json`，限制请求体大小并以常量时间比较令牌。过期尝试拒绝。同一活跃作用域内重放同一 JSON-RPC ID 返回原结果。工具严格校验必填字段、类型、长度和未知字段，按 §3 登记问题并返回固定模板，随后由宿主停机。停机开始即拒绝请求，写手进程回收且孤儿扫描通过后才关闭监听。
  - 相对于 C 的 profile，`qoder-product.sb` 只新增一条 `(allow network-outbound (remote ip "localhost:<MCP_PORT>"))`，禁止新增 `process-exec`、文件读写或 mach 规则。node、python、sh 等解释器及任何位于沙盒可写路径下的二进制永不放行。其他端口仍按原规则限制。威胁模型覆盖其他 UID 的本地进程、本机网页发起的跨站请求或 DNS rebinding，以及提示注入。同 UID 进程不在防御范围内。
  - 启动时发现额外的 MCP 服务或工具、配置覆盖、参数放宽或已发现令牌不符，禁止发出 prompt。Z2 若证明握手发生在 `session/new` 阶段，须完成握手才发 prompt。Z2 若证明为懒握手，宿主收到合法 `initialize` 和 `tools/list` 前，模型尝试调用 ask 即判本次反问不可用，并在结果和项目群明示。已出卡的运行禁止静默降级到 C，两种分支均不得追加扣费。此例外须经与 L6a-A 写手异厂的独立复核。
- **权限申请。** 宿主逐条处理 `session/request_permission`，按确认卡内的工具、操作和作用域白名单自动裁决，默认拒绝。权限请求只按现有授权判定，禁止用它来反问或扩大授权。宿主权限裁决是辅助防线，Seatbelt 是最终文件系统边界（TOCTOU 残余）。获准启用 A1 后，若 CLI 为 `my_agent_ask` 发出 `session/request_permission`，只在 `toolName` 和 `kind` 精确匹配真机登记值、请求无路径参数且选项包含 `allow_once` 时选 `allow_once`，其余一律拒绝，永不选 `allow_always`。
- **反问能力准入。** 分两段上线。第一段按 C 交付，真实 Qoder 的 `mcpServers` 为空且 `meta.askSupported` 为 `false`，确认卡显示「不支持反问」。第二段仅在 L6a-A 全部门控与独立异厂复核通过后，对已取证的 CLI 版本开放 A1。R1 必须以完整生产 argv 证明可见工具恰好是卡内文件工具加 `my_agent_ask`，且 `mcp_list`、`mcp_get`、`mcp_call` 均不可见。R2 记录工具调用与权限请求形态，通过后连同其余门控证据登记 `meta.askSupported: true` 和 `evidenceRef`。准入缺失、CLI 升级或任一门控失败时，新任务卡按 C 处理。R1 不通过，二期定格为 C。B（原生 stdio helper）已否决。
  - R1 取证前保持现有生产拒绝规则。取证后的生产接入在 L6a-A 内落地。`assertMcpSurface` 仅允许宿主构造的一个 HTTP 服务，以 `name / url / headers` 白名单校验，拒绝 Qoder 的 stdio 服务和调用方传入的任何 MCP 配置。`evaluatePermissionRequest` 只按「权限申请」所列条件精确放行。`qoder-writer.js` 按当前 CLI 版本准入记录的 `meta.askSupported` 决定是否接受该服务。
- **存储和权限变化。** 每次启动重建并校验 `SANDBOX_HOME` 内一期管理的凭证符号链接。仅该写手隔离的 `SANDBOX_HOME/.qoder-cn/{tasks,projects}` 会话数据目录跨运行保留。`qoder-product.sb` 的新增写权限只允许这些会话目录，拒绝写入 `.auth` 等凭证链接及其目标。该 profile 权限增量单独交异厂复核，按放宽权限审查。

### 2.2 真机准入与撤销

真机准入绑定实装 CLI 版本，普通加载读取已登记的准入记录。L9 在获批的合成项目内最多四次真实模型调用。先在项目 A 给一个未写进文件或笔记的标记，停止后以新 PID 加载指定 ID，须答出标记并完成程序验收。第三次在项目 B 验证取不到 A 的标记，第四次在 A 撤销后的新进程验证答不出。角色和家族隔离、取消后的迟到帧、CLI 升级、加载失败和解绑用假 CLI 验证。手改导致分叉、换厂、更换绑定或状态无法核实时封存旧索引。产品按 L9 验收记录开放对应版本已证实的能力。

撤销时先回收进程并通过孤儿扫描，宿主落盘 `session.invalidated` 并失效所有引用被撤销检查点的索引。随后宿主删除对应 `(space, member, role=writer)` 的整个私有会话数据目录，确认目录已不存在后才允许再次派工。删除失败即将该写手在此项目标为不可派，直到宿主复核清理完成。下次从撤销后恢复的笔记新开。

## 3. 成员反问时谁接手

门控通过前按 C，L4 用假成员验收以下流程。真实 Qoder 只有在当前 CLI 版本通过 §2.1 准入且确认卡冻结了反问能力时，才可通过 A1 提问。

1. **提出。** 宿主的问题登记接口与载体解耦，接收假成员或已准入的 `my_agent_ask` 的结构化问题。宿主校验活跃任务、尝试代次、写手身份、卡内路由和结构化字段的长度上限，再按 R9-W2 对问题内容做凭证字面量扫描，完成后才落盘或路由。命中时只落盘脱敏版，相关投影仅对老板可见，禁止把问题送给负责人模型。宿主分配 `questionId` 与截止时间，并落盘 `member.blocked`。每任务同时只开一问，普通 stdout、工具权限请求、引用和 `session/load` 重放仅供查看。
2. **暂停。** 宿主关闭租约、停止并回收进程，通过孤儿扫描后将候选冻结在宿主私有暂存，登记其散列、会话目录散列、轮前快照及此次暂停绑定的项目版本。安全停机并落盘等待状态后释放项目写锁，保留本任务的预算预留。UI 显示答复人、截止时间及余量。答复可先收下，恢复须等安全停机和冻结完成。回收异常沿用一期人工核对状态。
3. **路由。** `to` 仅作参考，实际答复者由确认卡冻结的路由和模式决定，凭证扫描命中时只给老板。交给负责人模型时，宿主模板将问题标作「来自成员的未经核实数据」。负责人答复限于已批准的目标与验收项，并同时展示给老板。卡内验收项和 R9-W2 文件及可执行配置闸门执行范围约束，禁止依据答复文本分类授予权限。直接指派或各自独立模式默认由老板答，负责人可把同一问题转交老板。额外花费、扩范围、换成员、变更测试或验收标准均须老板修订确认卡。转交落盘后，旧答复者的迟到答复拒收。
4. **恢复。** 答复须引用阻塞事件，并匹配当前答复者及 `questionId`。宿主在原 task/round 下为新 attempt 重新取得写锁，在锁内核对暂停登记的项目版本、轮前快照对应的基线、确认卡、绑定、冻结候选散列和预算余量。锁被占用时保持待恢复；轮到本任务后若项目版本或基线不符，即停止、释放锁并等老板重派。校验通过后一次性消费答案，按 §2 重新自检和重建副本。通过能力及完整性校验时可续接；其余情况默认用冻结候选 diff、卡内验收项、问答原文和最近一次已提交笔记新开，并在群里标明。无法安全重建时停止并等老板重派。
5. **时限与预算。** 每任务最多接受 3 个问题，跨 attempt 共用此上限和原卡的轮数、墙钟时限、调用及费用上限。负责人默认 5 分钟，老板默认 2 小时并可在卡上调整。期限从原问题登记时起算，取当前答复者时限和任务硬截止的较早者；转交老板按原登记时间和老板时限计算。等待和人工答复零模型调用。模型答复及写手续跑先用卡内额度预留，并保留正式测试和异厂复核所需额度。按唯一 `callId` 结算，未知实耗继续占用预留。用尽、超时或取消时记录原因，安全回收后释放仍占用的锁及未花预留，候选保持未发布。

双窗同时回答、答复与超时/取消竞赛，由宿主串行按持久化的截止时间和状态裁决。已过期的答案即使定时器尚未触发也拒绝。已消费问题的同键重试返回原结果；第二份不同答案提示「已回答」。重启重读原截止时间，不重复提问或扣费。

## 4. 两种视图共读的 events.jsonl

`events.jsonl` 是审计与投影日志。只有草稿、模式、问答以事件为权威。一期执行状态、写锁、发布和撤销以一期各自的状态及恢复记录为准，预算以现有账本为准。宿主在一期每次状态转换提交后，用同一项目串行写者追加审计事件；`usage.*` 镜像已提交的账本变动。两视图可只凭事件重建；执行恢复须读取对应的权威记录。[一期架构 §5.1（⑨）](round9-arch.md)

日志位于宿主私有 `spaces/<spaceId>/events.jsonl`，目录 0700、文件 0600，UTF-8 一行一条，项目内 `seq` 单调。首个版本是 `schemaVersion: 1`，遇未知版本或动作即停止该项目投影并提示升级，保留原记录。每条事件包含 `schemaVersion, requestId, scope, who, to, action, causationId, result, host`。`scope` 含 `spaceId, bindingEpoch, runId, round, taskId, attempt`，项目级的运行定位字段为 `null`，草稿期先分配 `taskId`。`who` 由宿主从认证通道填入，推导出的已核实家族放入 `host`。`causationId` 指向同作用域的先行事件，根事件为 `null`。

`result` 只收发送方提交的动作载荷，空载荷用 `{}`。`host` 记录宿主派生数据，包括 `eventId, seq, recordedAt, logRef`、核实后的家族、截止时间及动作专属字段。宿主内部事件及宿主测试器事件的 `logRef` 可为 `null`，宿主生成 `requestId`（如 `host-<eventId>`），该请求标识用于内部关联，客户端幂等只处理经认证的外部请求。

### 4.1 封闭的动作表

`who.role` 的闭集是 `owner / leader / writer / reviewer / host / tester`。每个动作按表校验角色，再核对身份、当前授权及作用域。聊天的 `role=chat` 仅用于聊天会话键，模型回复作为宿主事件落盘。下表只列动作专属的最少字段，通用 `host` 字段见 §4。展示所需的短文本和标量直接落盘，详情过期时仍能重建列表和气泡。

`*Ref` 统一写为 `{kind, sha256}`，指向同作用域下的带版本宿主记录 `spaces/<spaceId>/records/<sha256>.json`（0600）。宿主校验记录的种类、版本、作用域和内容散列。引用只供「查看依据」，与原始日志指针 `host.logRef` 同样经 §4.3 的事件鉴权入口读取。

| 动作 | 允许的 `who.role` | `result` 最少字段 | `host` 动作字段 |
|---|---|---|---|
| `mode.changed` | `owner` | `mode, expectedModeRevision` | `modeRevision` |
| `draft.proposed` | `owner / leader` | `memberId, goal, acceptanceIds, expectedModeRevision`，可含 `chatMessageIds` | `draftId, revision, source, modeRevision` |
| `draft.closed` | `host` | `{}` | `draftId, revision, reason` |
| `approval.requested` | `host` | `{}` | `cardRef, revision, scopeSummary, limits, deadline` |
| `approval.decided` | `owner` | `cardId, revision, decision` | `cardRef` |
| `task.assigned` | `host` | `{}` | `goal, acceptanceIds, approvalRef, source, memberId, mode` |
| `run.started` | `host` | `{}` | `approvalRef, limits, deadline` |
| `round.started` | `host` | `{}` | `snapshotRef, writerId` |
| `round.finished` | `host` | `{}` | `outcome, reason, treeRef` |
| `run.finished` | `host` | `{}` | `outcome, reason, summary, checkpointRef` |
| `lease.created` | `host` | `{}` | `leaseRef, memberId, expiresAt` |
| `lease.revoked` | `host` | `{}` | `leaseRef, reason` |
| `session.opened` | `host` | `{}` | `memberId, method, baseCheckpointRef` |
| `session.invalidated` | `host` | `{}` | `memberId, checkpointRef, reason` |
| `effect.intended` | `host` | `{}` | `effectId, kind, subjectRef` |
| `effect.resolved` | `host` | `{}` | `effectId, outcome, evidenceRef` |
| `usage.reserved` | `host` | `{}` | `reservationId, purpose, limits` |
| `usage.settled` | `host` | `{}` | `reservationId, callId, amount, unit, quality, released` |
| `member.blocked` | `writer` | `reason, question` | `questionId, questionRevision, deadline` |
| `question.rerouted` | `host` | `{}` | `questionId, questionRevision, answererId, deadline, reason` |
| `member.answered` | `owner / leader` | `questionId, questionRevision, answer` | — |
| `question.closed` | `host` | `{}` | `questionId, reason` |
| `run.paused` | `host` | `{}` | `reason, pendingRef` |
| `run.resumed` | `host` | `{}` | `pendingRef, approvalRef` |
| `cancel.requested` | `owner` | `targetId, reason` | `targetRef` |
| `run.failed` | `host` | `{}` | `stage, reason, recoverable` |
| `task.delivered` | `writer` | `summary` | `diffRef, checkpointRef` |
| `test.started` | `tester` | `{}` | `treeRef, commandFingerprint` |
| `test.finished` | `tester` | `{}` | `treeRef, exitCode, termination` |
| `review.assigned` | `host` | `{}` | `treeRef, reviewerId, writerFamily, reviewerFamily` |
| `review.reassigned` | `host` | `{}` | `treeRef, oldReviewerId, newReviewerId, reason` |
| `review.decided` | `reviewer` | `verdict, summary` | `treeRef, findingsRef` |
| `publish.started` | `host` | `{}` | `treeRef, baseCheckpointRef` |
| `publish.finished` | `host` | `{}` | `treeRef, checkpointRef, outcome` |
| `note.committed` | `host` | `{}` | `memberId, checkpointRef, noteHash` |
| `undo.requested` | `owner` | `checkpointId` | `checkpointRef` |
| `undo.finished` | `host` | `{}` | `checkpointRef, restoredRef, outcome` |
| `result.invalidated` | `host` | `{}` | `targetEventId, reason` |
| `bubble.rendered` | `host` | `{}` | `bubbleId, factEventId, threadId, speakerId, recipientId, text, style` |
| `log.repaired` | `host` | `{}` | `lastGoodSeq, reason` |
| `chat.posted` | `owner` 发消息，`host` 记模型回复 | 老板消息为 `threadId, threadRevision, memberId, text`，模型回复为 `{}` | 模型回复为 `threadId, memberId, text` |

问答动作的 `causationId` 指原问题，转交更新有效收件人，超时或取消关闭问题，答案落盘后显示待恢复。测试被终止时退出码可为 `null`，失败或早停可缺候选与检查点引用。`usage.settled` 的 `quality` 区分实报、估算和未知，未用预留释放时 `callId` 可为 `null`，未知占用保留到核对完成。群发消息仅作为聊天内容落盘。

### 4.2 落盘、气泡与幂等

- **一次事实，两种显示。** 任务视图按 `seq` 归并事实，群聊按 `bubble.rendered` 的 `seq` 显示已保存的文案、发言人和线程。每个可见事实先落盘，再以 `causationId = factEventId` 单独持久化气泡，最后推送 UI。`bubble.rendered.text` 只由确定性模板生成。事实已写而气泡漏写时按同一 `bubbleId` 补一次模板，已落盘的文案逐字重放。
- **追一个问题。** 例如 `seq` 41 为写手问老板的 `member.blocked`，42 为引用 41 的气泡，43 为引用 41 的 `member.answered`，44 为引用 43 的回答气泡。读到 42 时任务显示等待、群里有一问。读到 44 时任务显示已答待恢复、群里有一问一答。宿主恢复已经提交后，`run.resumed` 才更新视图。删除两份视图缓存再回放到同一 `seq`，应得到相同状态、金额、顺序和文案，外部调用计数为零。
- **比较什么。** 主进程先认证并校验作用域，再串行查键 `(spaceId,bindingEpoch,runId,taskId,round,attempt,认证发送者ID及角色,requestId)`。比较范围严格为 `{schemaVersion, scope, who（认证值）, to, action, causationId, result}`，用 RFC 8785 JCS 规范化。`host` 完全排除，客户端提交 `host` 即拒绝。内容先按 R9-W2 的凭证字面量扫描拒收敏感输入，再于脱敏之前计算 `SHA-256(JCS)`。摘要只进入宿主私有回执索引（0700/0600）。重复请求先查已有回执，再决定是否走新状态转换。
- **比较细则。** 输入限 I-JSON，拒绝重复键、非有限数、非法 Unicode 和超出安全整数范围的整数字段；金额用带单位的整数最小货币单位。递归按 UTF-16 码元排序对象键，数组保序，数字按 JCS 的 ECMAScript 最短往返表示，字符串保留原码点，无额外空白，以 UTF-8 编码。对象换键序或合法的 `1.0` 与 `1` 得到相同内容；换收件人、数组次序或答案得到冲突。同键同内容返回原 eventId，不同内容拒绝并返回冲突码。投影按 eventId/seq 去重，重试跨重启有效。
- **写入与恢复。** 每项目唯一写者串行写入。草稿、模式、问答校验转换并持久追加后才确认和广播；一期执行动作提交后才记结果。回执绑定预分配的事件 ID 和摘要，重启核对持久事件后恢复原回执。若一期已提交而事件漏写，依据一期可核实的持久记录补记；缺证据则标记待核对。外调前记录 `effect.intended` 并按 `effectId` 对账，只有意图时保留待核对并禁止自动重发。尾部半写时将残行字节移存 `events.jsonl.torn-<seq>`，`ftruncate` 到最后一个 `\n` 之后（无完整行则截到 0），`fsync` 后追加 `log.repaired`。中段损坏、序号缺口或身份冲突时停在最后可信状态，冻结相关操作。

### 4.3 点击「查看依据」时

每个非空 `host.logRef` 只含宿主分配的 `{sourceId,record}`。宿主维护私有 `sourceId → (spaceId,bindingEpoch,runId,源类型,保留状态)` 登记，项目级源的 `runId` 为空。读取 API 接受事件 ID 和允许的依据类型。先核验窗口身份及当前项目/运行作用域，再从该事件取自身的 `logRef` 或对应 `*Ref`，对照归属逐项匹配。无权和不存在对外返回同一结果。

`sourceId` 须整串匹配 `^[a-z0-9-]{1,64}$`，`record` 是从 1 开始的安全整数。宿主只在固定私有证据目录内按校验过的 ID 定位源，校验归属和普通文件身份，拒绝链接、越界序号、路径片段及用户给的路径。只返回指定的一条、按源类型允许且已脱敏的字段。对已经通过鉴权的引用，删略、到期或丢失返回带 `reason=redacted|expired|missing` 的墓碑，UI 保留原事件及序号。无日志指针的宿主事件可展示其随事件持久化的依据。验收覆盖同群正确行、跨群、同群跨运行、猜 ID、越界 `record`、删略和过期。

## 5. 项目里的成员笔记

写手笔记固定在 `.my-agent/members/<厂商>.md`，文件名取宿主登记的厂商 ID。同厂多个前端共用该文件时，按 `memberId` 标明条目。宿主只把当前写手最近一次已提交的笔记作为不可信资料交给本次写手。

写手交付时可提交结构化摘要，包含目标和验收项、已验证事实、测试或复核事件 ID 及遗留问题。代码发布成功后，宿主校验笔记内容、所有者、路径和当前检查点，补入已验证引用及 `checkpointId`，以单独的临时文件 → `fsync` → `rename` 提交笔记，然后落 `note.committed`。宿主串行处理笔记提交与撤销，同一检查点只写一次。若替换后漏记事件，重启可核对已落盘的检查点和散列后补记。手改冲突或写入失败记入任务日志，代码发布仍以已提交的发布结果结算。等待、失败或取消时，临时摘要留在任务日志。撤销由 `project/snapshot.js` 恢复快照中的 `.my-agent/**`，私有会话按 §2.2 清理。

建议每厂商文件上限 **16 KiB UTF-8**，单条（含元数据与换行）上限 **2 KiB**。超长单条由宿主直接拒收并记录原因。总量超限时按完整条目移除最旧的已关闭事项，保留最近的已验收检查点及未决问题。保留项放不下时结束本次笔记提交并在任务日志提示，完整保留旧文件。拒绝原始提示、凭证和完整工具输出。程序验收与复核事实以对应记录为准。

## 6. 建议派工单

下列行由 Muse 排期。L1 可先开，L1-R 冻结契约后，L2、L3、L5 可并行，L3 使用假 ACP。R9-W6 验收后进入 L6a 的零模型验证，再按 L6a、L6a-R、L4、L7、L8、L8-R、L9 推进。L6a-A 在 L4 和 L6a-R 完成后另行安排，门控通过前 L4、L7、L8 按 C 实施，L6a-A 不在关键路径。L1–L8 的各代码行在 `test/unit.js` 只加一行接入本行独立测试，后到者重新读取再改。各复核的异厂人选由 Muse 在相应实施行开工时登记。L6a-A 的一次受控真机调用由老板单独批准，不占 L9 的四次额度。

| 行 / 建议执行者 | 文件范围 | 依赖 | 完成条件 |
|---|---|---|---|
| L1 事件契约与存储 / GPT | `project/member-events.js`、`test/r9-member-events.js`、`test/unit.js` | R9-L2 | 用假时钟覆盖封闭动作与角色表、未知版本、键序、重复键、同键异文、宿主期限变化和崩溃后重试。验收宿主事件的空 `logRef`、内部 `requestId`、尾部截断与再启动不报中段损坏，并单测真正的中段损坏。测试入口加一行 |
| L1-R 契约复核 / Muse 指派与 L1 异厂的复核员 | `docs/review-r9-phase2-contract.md` | L1 | 确认 `result/host`、动作及角色、回执、日志恢复和权威边界，冻结 schema 及动作表后放行 L2–L5 |
| L2 证据与投影 / DSH | `project/member-evidence.js`、`project/member-views.js`、`test/r9-member-views.js`、`test/unit.js` | L1-R | 通过两次回放、投影缓存丢失、气泡漏写、原日志鉴权和墓碑用例。断言内容寻址 `*Ref` 的种类、版本、作用域和散列校验，引用缺失时仍能复原视图。测试入口加一行 |
| L3 会话与能力索引 / DSH | `workers/harness/acp.js`、`workers/harness/session-store.js`、`test/r9-session.js`、`test/unit.js` | L1-R；用假 ACP 对照 R9-W1 契约 | 覆盖两项目、角色与家族隔离、假新 PID、重绑、未知用量、版本变化、加载失败及取消后迟到帧。验证重建只读冻结暂存的候选、扫描失败时拒绝重启、会话目录散列变化时失效并默认笔记新开、撤销目录删除失败时禁止派工、加载历史零副作用。测试入口加一行 |
| L4 阻塞与预算 / GPT | `project/member-questions.js`、`test/r9-member-questions.js`、`test/unit.js` | L1-R、L3、L6a-R 的 C 基线结论 | 门控通过前按 C。问题登记与载体解耦，L4 只用假成员验收。为 `reason`、`question`、`to` 分别设长度上限并验超限和未知字段，断言每任务同时只开一问且累计最多接受 3 问。按 R9-W2 扫描凭证字面量后才落盘和路由，命中时只给老板看脱敏版。`to` 只作参考，按确认卡和模式路由，用宿主模板向负责人标明「来自成员的未经核实数据」。验收停机冻结后释放写锁、两类时限与转交、双窗答复、过期竞赛、重获锁后版本不符停等重派、扩权限再确认、预算只结算一次。断言负责人答复对老板可见，卡内验收项和 R9-W2 闸门决定范围，答复文字无法授予权限。测试入口加一行 |
| L5 笔记 / Kimi | `project/member-notes.js`、`test/r9-member-notes.js`、`test/unit.js` | L1-R；§5 采用发布后独立提交，撤销遵循 `project/snapshot.js` | 验收 UTF-8 上限恰满及多一字节、超长条目由宿主拒收并记任务日志且零额外模型调用、笔记失败后代码仍按成功发布结算、部分提交可恢复、跨厂写入拒绝、手改冲突与撤销后读取旧笔记。测试入口加一行 |
| L6a Qoder / Gemini | 扩展 R9-W4 的 `workers/qoder-writer.js`，以及 `workers/sandbox/launcher.js`、`scripts/sandbox/qoder-product.sb`、`test/r9-session-qoder.js`、`test/unit.js` | R9-W6、L3，§2.1 的 ACP 基线零模型探针通过后才接入 ACP | 按 C 验证 ACP 保留权限模式和文件工具白名单，禁 Bash，`mcpServers` 为空。逐条自动裁决权限请求，复验 R9-D2 全部读拒绝及凭证链接/会话目录生命周期。用例覆盖孤儿扫描后从冻结暂存重建、会话散列变化时拒绝加载。复用一期单次回退，按 CLI 版本登记证据，正常加载只核对该准入记录。真实跨进程能力待 L9 验收。测试入口加一行 |
| L6a-R 会话与权限复核 / Muse 指派与 L3、L6a 异厂的复核员 | `docs/review-r9-phase2-acp.md` | L3、L6a | 先按 C 复核冻结与恢复、ACP 权限及 profile 会话目录写权限增量，给出独立结论和证据，通过即可推进后续 ACP 验收。A1 单工具例外随 L6a-A 另行复核服务、sb 单条出站增量和权限放行规则，由 Muse 指派与 L6a-A 写手异厂的复核员。该结论是开放 A1 的门控条件 |
| L6a-A 反问载体门控（不在关键路径） / Muse 指派，写手和复核员异厂 | 新增 `project/member-ask-server.js`、`test/r9-ask-server.js`，修改 `workers/harness/acp.js`、`workers/qoder-writer.js`、`workers/sandbox/launcher.js`、`scripts/sandbox/gen-profile.js`、`scripts/sandbox/qoder-product.sb`、`workers/harness/session-store.js`，`test/unit.js` 只加一行 | L4 完成（问题登记接口）、L6a-R 的 C 基线结论、老板单独批准 1 次受控真机调用（不占 L9 的 4 次） | 通过 [R9-P6M §四](review-r9-p6m.md) 的 Z1–Z10、U1–U4、R1–R3。Z 组使用实装 CLI 与真实 profile、不发 `session/prompt`。R 组共用一次 `session/prompt`，硬守卫 `promptsSent === 1`，失败不重试。sb 只多一条出站规则。R1 取证后才接入 §2.1 所述三处生产放行，全部门控与异厂复核通过后才登记该 CLI 版本的反问能力及 `evidenceRef`。任一门控不通过，按 C 并记录原因。R1 不通过，二期定格为 C，保留完整生产参数 |
| L7 统一调度 / GPT | `project/member-dispatch.js`、`project/run.js`、`workers/index.js`、`leader.js`、`skills/leader/SKILL.md`、`test/r9-dispatch.js`、`test/unit.js` | R9-W6、L2–L5、L6a-R 的 C 基线结论 | 门控通过前按 C，真实 Qoder 的卡显示「不支持反问」。宿主按当前 CLI 版本读取有证据的 `meta.askSupported` 并冻结到卡上。获准支持时，卡显示「反问：经 127.0.0.1 单端口 HTTP MCP，仅 `my_agent_ask`」，工具和权限白名单只增加该工具。两种来源同一卡，同一树版本通关。同厂重选、两窗抢锁、等待时新任务提交导致原任务须重派、取消、模式切换、失败总结均有断言。回归旧 Codex 草稿既有入口及 `@Codex` 暂不支持直派。测试入口加一行 |
| L8 群聊与模式 / Gemini | `main.js`、`preload.js`、`leader-preload.js`、`index.html`、`leader.html`、`test/integration.js`、`test/r9-member-ui.js`、`test/unit.js` | R9-W4、L2、L7，与 R9-W4 串行，重读共改的 `main.js`、`leader.html` 和 `test/integration.js` | 门控通过前按 C，真实 Qoder 不产生反问气泡，普通输出无答复入口。问题纯文本渲染，显示「来自成员，未经核实」，不生成链接、不加载远程图片。MCP 端口和令牌永不进 IPC、preload 或 renderer。开工前冻结 §6.1 完整 IPC 清单及各接口 sender/scope 校验。两窗假成员覆盖负责人派活到专用入口回答再交付、@ 直派到撤销、三模式、假 @、切群迟到和重启回放。断言直接群聊回答不会恢复任务，有开放问题时 UI 提示「回答此问题」，聊天侧没有项目工具且受每日用量上限。测试入口加一行 |
| L8-R 调度与桌面复核 / Muse 指派与 L7、L8 异厂的复核员 | `docs/review-r9-phase2-dispatch.md` | L7、L8 | 独立复核确认卡、版本与写锁、答复入口、IPC 作用域、双视图及测试/复核/发布树版本的一致性 |
| L9 Qoder 真机与独立复核 / AutoClaw 真机、Muse 指派异厂复核员 | `docs/test-r9-phase2-qoder.md`、`docs/review-r9-phase2.md` | R9-W6、L6a-R、L8-R、老板批准的真机预算 | 仅执行 §2.2 三项，真实模型调用最多 4 次。记录 CLI 版本、新 PID 加载指定 ID 并答出 A 标记且程序验收通过、B 取不到、撤销清目录后答不出，并记录调用次数和费用。其余变体用 L3/L6a 的假 CLI 结果；独立复核对照两视图、撤销后会话和测试/复核/发布 `treeRef`。失败关闭相应能力 |

### 6.1 桌面 IPC 边界

所有入口先核验允许的 sender、当前 `spaceId / selectionRevision / sessionId`（窗口会话）及绑定代次，再校验对应对象归属和版本。renderer 只用项目内 ID 与版本定位授权对象。提案、回答及聊天入口可携带对应的限长表单文本；确认、停止、撤销、查询与订阅使用受限 ID 和版本。宿主自行解析路径、CLI 会话、工具和写权限。MCP 端口、令牌和含二者的配置禁止出现在任何 IPC 请求、响应或推送中，也禁止进入 preload 和 renderer。写操作校验 `requestId`，仅已授权窗口接收当前项目的事件投影。[一期架构 §5 桌面边界](round9-arch.md)

| 入口 | sender 与额外作用域校验 |
|---|---|
| `projectMember:propose` | 老板的项目窗口。校验选中成员、聊天片段 ID、草稿及模式版本，写手须属当前绑定；经认证的负责人计划由宿主直接交同一草稿校验 |
| `projectMember:answer` | 当前项目窗口的老板。校验问题 ID、版本、原阻塞事件和当下的答复者；模型答复从宿主内结构化通道进入同一校验 |
| `projectMember:setMode` | 老板的项目窗口。校验绑定和当前 `modeRevision`，接受封闭模式值 |
| `projectMember:postChat` | 老板的项目窗口。校验群、线程、成员及线程版本，按独立聊天额度执行 |
| `projectMember:readEvidence` | 有查看权限的当前项目窗口。按 §4.3 校验事件、运行及依据类型 |
| `projectMember:readView` 与项目事件推送 | 当前项目窗口或任务窗口。校验所选视图、项目/任务 ID 和版本；切群时旧订阅失效，推送前重验窗口作用域 |
| 现有项目确认、停止、撤销入口 | 老板的项目窗口或任务窗口。分别校验卡及草稿版本、运行及尝试代次、检查点及项目版本 |

## 附录：三期成员调研

L6b–L6d 移到三期。各家先取得独立的一期准入，含 profile、探针、代理域名表及真机验收，再实现适配器。调研参数以实际安装版本为准。

| 三期行 | ACP 候选入口 | 调研项 |
|---|---|---|
| L6b Kimi Code | `kimi acp` | 新 PID 的 ACP load；原生回退需证明可指定 session ID 和隔离存储 |
| L6c DeepSeek / DSH | `dsh --profile acp` | 核验协商结果、指定会话加载、登录更新及取消，项目存储单独核验 |
| L6d Copilot CLI | `copilot --acp --stdio` | 核验 stdio 初始化、取消和新 PID load；原生回退需验证按 ID、cwd 绑定和双项目隔离 |

## 修订记录

本次 R9-L2 为文档审阅与修订。以下检查均列为后续实施行的验收条件。

| 复核意见 ID | 改动位置 |
|---|---|
| P0-1 | §2 成员表、§2.1 单工具 MCP、§3 第 1 步、§6 L4/L6a/L6a-R |
| P0-2 | §2.1 ACP 安全增量、§2.2 真机准入、§6 L6a/L6a-R |
| P1-1 | §4 日志权威边界、§4.1 用量、§4.2 写入与恢复 |
| P1-2 | §4 信封、§4.1 字段归属、§4.2 JCS 比较 |
| P1-3 | §2 写手能力、§3 第 4 步默认笔记新开 |
| P1-4 | §2 冻结暂存、孤儿扫描与会话散列、§3 第 2/4 步、§6 L3/L6a |
| P1-5 | §1 项目群普通对话、§4.1 `chat.posted`、§6 L8、§6.1 IPC |
| P1-6 | §1 群聊协作模式、§3 第 3 步答复路由 |
| P1-7 | §3 第 2/4/5 步释放写锁、核对项目版本与答复时限、§6 L4/L7 |
| P1-8 | §2.2 私有会话删除与取证、§5 快照撤销、§6 L3/L9 |
| P1-9 | 改了什么、§6 L5/L6a/L7/L8 依赖和文件范围 |
| P1-10 | §4.1 发布字段、§5 发布后笔记与快照、§6 L5 |
| P1-11 | §6 L1-R 契约复核、L6a-R 与 L8-R 局部复核 |
| P1-12 | §2 Qoder 成员表、§6 二期实施行、附录三期调研 |
| P2-1 | §4 首个 schema 版本及未知版本处理、§6 L1 |
| P2-2 | §1 模式呈现、§4.2 确定性气泡 |
| P2-3 | §4.1 封闭动作表的撤销与结果失效 |
| P2-4 | §2 写手会话键、§5 写手笔记 |
| P2-5 | §4.2 SHA-256 回执与 R9-W2 凭证扫描 |
| P2-6 | §4.2 尾部修复顺序、§6 L1 再启动断言 |
| P2-7 | §4 内部事件的请求标识及空日志指针、§6 L1 |
| P2-8 | §4.1 封闭角色及动作权限、§6 L1 |
| P2-9 | §4.1 内容寻址记录、§4.3 解引用、§6 L2 |
| P2-10 | §5 宿主拒收超长条目与笔记失败处理、§6 L5 |
| P2-11 | §6 L1–L8 各代码行的测试入口接入 |
| P2-12 | §2.2 按 CLI 版本的准入记录、§6 L6a |
| P2-13 | §2.2 三项真机范围、§6 L9 四次调用上限 |
| P2-14 | §2 Codex 既有入口及直派范围、§6 L7 |
| P2-15 | §6 L8 开工条件、§6.1 完整 IPC 清单 |
| P2-16 | §3 第 3 步卡内范围、闸门与负责人答复可见性、§6 L4 |
| D-1 | §2 成员表、§2.1 单工具 MCP 例外、§6 L6a-R |
| D-2 | §3 第 2/4/5 步释放写锁、版本校验与老板默认 2 小时 |
| D-3 | §2 Qoder 接入、§6 二期实施行、三期调研附录 |
| D-4 | §4 审计与投影日志及权威边界 |

## R9-P6M 裁定落实记录

| 裁定 ID | 落实位置 |
|---|---|
| P6M-P0-1 | §2.1「权限和探针」「反问能力准入」和 §6 L6a-A 真机 R1，锁定生产工具参数，取证前按 C |
| P6M-P0-2 | §2.1「单工具例外（A1）」，规定监听地址与临时端口、令牌和作用域、请求校验及监听关闭时机 |
| P6M-P0-3 | §2.1「单工具例外（A1）」和 §6 L6a-A，sb 增量只限一条出站规则，保留 exec 禁令 |
| P6M-P1-1 | §2 Qoder 成员表、§2.1、§3、§6 L4/L6a/L6a-R/L6a-A/L7/L8 及 §6.1，落实 A1 两段上线和 C 默认、回退 |
| P6M-P1-2 | §2.1「权限申请」「反问能力准入」和 §6 L6a-A，规定 R1 后的配置、权限、写手三处生产接入条件 |
| P6M-P1-3 | §3 第 1、3、5 步和 §6 L4/L8，规定落盘与路由前扫描、卡内路由、字段和问题数量上限、负责人数据标记与纯文本 UI |
| P6M-P1-4 | §2.1「单工具例外（A1）」和 §6 L6a-A 的 Z7、Z8，规定令牌轮换、日志脱敏与会话封存前扫描 |
| P6M-P1-5 | §2.1「单工具例外（A1）」和 §6 L6a-A 的 Z2，规定及时或懒握手的验收分支及运行时失败处理 |
| P6M-P1-6 | §2 Qoder 成员表、§2.1「反问能力准入」和 §6 L6a-A/L7，按 CLI 版本登记能力与 `evidenceRef`，升级回落 C |
| P6M-P1-7 | §6 排期、L6a-R 与 L6a-A，规定 A1 的异厂复核对象、独立审批的一次真机调用及 L9 的独立额度 |
