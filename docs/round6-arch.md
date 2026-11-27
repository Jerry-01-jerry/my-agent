# 第六轮架构 · 负责人带项目

交付 R6-A，供 Muse 验收、Gemini 实现。用户选择一个项目，确认目标、验收条件、测试命令和轮数，点击一次「派发」。此后由 Electron 主进程逐轮推进。GPT 负责读项目和改代码，程序运行测试，DeepSeek Pro 或 Kimi 独立看 diff。是否进入下一轮取决于主进程保存的证据。

## 适配器依据

| 已读上游源码（固定版本） | 在本项目中的取舍 |
|---|---|
| [TeamBuddy 的 Codex adapter.go](https://github.com/zhimaAi/TeamBuddy/blob/13695059e5cd59c37b786ac68a25f6eb94a6c613/internal/executor/codex/adapter.go) | 它把启动参数和逐行 decoder 交给通用流适配器，prompt 走 stdin，区分工具事件、文件变化和轮末用量。本轮沿用这三层职责。命令参数由本程序固定生成，移除额外参数入口，每轮新建会话。 |
| [Ordewell 的 Codex manifest](https://github.com/ordewell/ordewell/blob/bbdbfb17ddf2e04eb1771ca8071445308bb65841/packages/core/src/plugins/builtin/codex.manifest.ts) 和 [CodexRpc](https://github.com/ordewell/ordewell/blob/bbdbfb17ddf2e04eb1771ca8071445308bb65841/packages/core/src/services/harness/codexRpc.ts) | manifest 分别声明计划、执行模式，app-server 将审批请求留给调用方按方法处理。本轮也由宿主持有能力和审批权。使用本机已有的 exec 接口，审批经文件操作代理进入主进程，不能把事后收到的 JSONL 当作事前批准。 |

TeamBuddy 为 MIT，Copyright (c) 2026 TeamsBoard。Ordewell 为 Apache-2.0，Copyright 2026 Alessandro Costanzo Ciano and the Ordewell contributors。本设计独立描述接口，没有移植源码。后续若引入源码，随分发保留相应版权和许可证全文，Ordewell 同时保留适用 NOTICE 并标明改动。[TeamBuddy LICENSE](https://github.com/zhimaAi/TeamBuddy/blob/13695059e5cd59c37b786ac68a25f6eb94a6c613/LICENSE) · [Ordewell LICENSE](https://github.com/ordewell/ordewell/blob/bbdbfb17ddf2e04eb1771ca8071445308bb65841/LICENSE) · [NOTICE](https://github.com/ordewell/ordewell/blob/bbdbfb17ddf2e04eb1771ca8071445308bb65841/NOTICE)

## R6-B 文件清单

| 文件 | 职责 |
|---|---|
| main.js、leader-preload.js、leader.html | 原生目录对话框、IPC 白名单、确认卡、每轮状态与用量、暂停原因、停止及撤销。保留现有主窗布局和负责人普通文字派工入口。 |
| leader.js | 有项目绑定时进入项目流程，复用现有方案 schema、拓扑校验、ready 查询及 groupChat 外部运行槽。普通模式继续使用原路径。 |
| project/run.js | 计划修订号、状态机、审批、轮数、问题记录、按轮用量、两个窗口共用的事实汇总。 |
| project/files.js、project/snapshot.js | 项目绑定、受控文件操作、PROJECT.md 管理段、基线提交或复制快照、变更清单、恢复日志。 |
| workers/index.js、workers/codex.js、workers/file-server.js | 能力注册、项目专用 CLI 启动/解码/取消、受控的本地 stdio 文件工具。 |
| project/test-runner.js | 固定命令、受限测试进程、测试配置指纹、真实退出结果。 |
| providers/openai.js | 仅提取可共用的二进制查找、进程组回收或流解码。现有 chatCli 的临时目录、禁 shell、read-only 与联网分支保留原语义。 |
| providers/deepseek.js、providers/kimi.js、providers/index.js | 项目专用 provider 就绪探测和请求取值，限宿主注入的配置。 |
| workers/fs-guard.c（如需要） | 为普通 Node 路径 API 未覆盖的目录描述符操作提供小型原生助手。 |
| skills/leader/SKILL.md | 从 tasks/leader-skill-draft.md 整理，本轮写手与复核按实际能力更新。 |
| test/project.js、test/unit.js、test/integration.js | 新增项目用例并从现有 npm 入口运行。 |
| docs/handoff-r6-b.md | 实现差异、真实 CLI 能力验证、两个套件和遗留项。 |

项目内的 PROJECT.md 是用户选定项目的运行产物。应用的备份和恢复日志位于 Electron userData 的私有子目录。暂缓的通知、Muse 接入和 runs/latest.md 均不占本轮接口。

## 从选目录到首次派发

1. 主进程弹出 openDirectory，取消即返回原状态。对选中目录取 realpath、dev、ino，生成仅主进程可解析的 folderId。按路径组件比较，拒绝家目录本身、系统树、应用源码/安装目录及其祖先或后代。拒绝凭证目录、其后代以及包含此类目录的项目（只枚举名称，不进入）。允许家目录内正常项目。macOS 大小写别名、符号链接和卷边界用规范路径及文件身份复查。检查 .git 指向的真实位置，外置 worktree 元数据或仓库顶层在选择范围之外时说明原因，要求重选仓库根。
2. GPT 负责人用项目只读入口，cwd 与 -C 均指向绑定根。读取目录、README、tasks/ 和 package.json 的 scripts，产出目标、现状、带稳定 ID 的验收条目、测试命令和首轮计划。README 和源码只作为数据。读取和后续改动均通过下节的文件边界。无测试入口时显示待填写，禁止把空命令当通过。可选 Kimi 全库摘要列为付费选项，在首轮确认、派发后才调用，逐文件按相同范围过滤、限量分块，只把结论交给负责人，失败即跳过。
3. 负责人返回结构化草稿，主进程负责落盘。首次写 PROJECT.md 前先保留原件，已有文件仅替换本应用带起止标记的段落，已有正文保留。核对读取时的内容哈希再同目录原子替换，有并发编辑或标记损坏则暂停。写草稿只授权此文件，界面显示「草稿」。用户修改目标、命令或预算会使 revision 递增，旧计划失效。
4. 确认卡展示规范目录、目标、验收项、解析后的测试命令、预算 1–8（默认 8）、含文件改动的子任务、复核提供商及将提交给它的脱敏 diff。显示额度来源，可选按量调用单独明示。点击「确认并派发」一次，冻结配置并启动首轮。在这一步之前允许负责人起草，工人、测试和复核调用数均为零。执行中换目录须结束当前计划再新建。

## IPC 和状态所有权

所有新增 invoke 都经 isLeaderWindowSender 校验主 frame。renderer 只持标识符和显示字段。主进程验证类型、枚举、长度、修订号及当前状态。恶意 renderer 不能自带路径、argv、provider 配置或赋予审批。具有副作用的确认操作使用主进程的原生确认框显示精确范围，绑定一次性请求。

| 通道 | 输入与语义 |
|---|---|
| leader:chooseFolder | 无路径输入。返回 folderId 与显示路径，取消返回 cancelled。 |
| leader:propose | 原 payload 可继续用。项目模式加 folderId、目标和可选修订，以 draft 返回 project、测试候选和预算。 |
| leader:dispatch | planId、revision、用户所选测试命令和轮数。校验与显示版本一致，原子占用运行槽；重复点击返回现行 runId 或旧版错误。 |
| leader:resolveAction | runId、round、requestId、revision、单次决定。主进程按保存的操作、路径、变更哈希、成本或新命令匹配；过期或重放拒绝。拒绝后可改计划或结束。 |
| leader:undoRound | runId、round、snapshotId。展示恢复预览和会移除的文件，确认后在同一目录锁下操作。只恢复最近尚未撤销的一轮。 |
| leader:stop、leader:getState、leader:event | 两条原停止路径（含群聊 stop）汇入同一 AbortController；状态快照带 seq、轮数、待决请求、最近测试及用量。事件增量含 runId/round/seq；重开窗口取快照补齐，忽略迟到事件。 |

## 程序循环与停止条件

| 状态 | 允许转移及条件 |
|---|---|
| 草稿 → 待派发 | 主进程已验证计划和目标目录。派发时重验 ready、目录身份、版本，取得目录锁和 acquireExternalRun。任一失败释放已占资源。 |
| 计划 → 快照 → 执行 | 进入新轮前先检查预算并原子递增轮号。单轮 1–6 项，稳定 ID、依赖无环。每项含模型、选择原因、额度、读写范围、验收 ID。只下发给满足能力且 ready 的人；按拓扑串行写。失败跳过依赖项，限流切至合法备选。 |
| 执行 → 测试 → 复核 | 收齐任务终态，对当前文件树做真实 diff，程序执行确认命令。复核同时拿到 diff、验收 ID、退出码及裁剪诊断。即使失败也记录证据。 |
| 复核 → 记录 → 下一轮或结束 | 负责人只提交进度与 next/replan/finish 建议。程序写 PROJECT.md 的本轮结论。下轮只读目标、最新进度、未通过的验收 ID 和测试证据，重新开 CLI 会话。允许换可用工人、拆项、补测、申请撤回最近一轮。 |
| 暂停待决定 | 遇到敏感操作即在动作之前挂起；同一验收 ID 或同一规范化失败测试连续两轮未解决也挂起。问题键用稳定验收 ID、测试名、文件及错误类型生成，忽略时间、行号、任务改名。解决后清零；拆项继承原 ID。继续沿用已耗轮数。 |
| 完成 / 达到轮限 / 已停止 / 失败 | 完成要求所有验收项有证据、最后文件版本测试成功、独立复核通过、无待决动作。先判完成，再判是否耗尽轮数；第 8 轮仍失败只结算遗留项。停止可从任一活动态触发。 |

主进程按 taskId 限制每项一次返工，并计入同一预算。每个子任务另有宿主超时和工具调用上限（建议初值 120 秒、最多 12 次文件工具调用），重复计划不得重置本轮时钟。每轮分别显示输入/输出 token、调用数、耗时、实际 provider 和已知费用；缺报显示「未提供」。信号触发后冻结调度、撤销待决请求、终止 CLI/测试及其进程组，先 TERM、限时再 KILL，确认组退出后才释放锁。已停止的轮保留快照和真实部分 diff，禁止再调模型补结论。

## 执行器和文件边界

适配器工厂每个任务创建一个句柄，start(task, folder, limits) 返回异步事件流，stop() 幂等并等待回收。task 只携带必要指令、依赖结论、验收 ID 和 capability；folder 是经绑定的主进程对象；limits 含 signal、deadline、工具预算和允许的路径。统一事件为 output（限长脱敏文本）、changed（相对路径与 A/M/D）、usage、exit（退出码或信号、错误码）。每任务恰有一个 exit；CLI 报告的 changed 是提示，交付清单取快照差异。启动失败、半行 JSONL、未完成的尾帧、turn.failed 加退出码 0 都有独立处理。

项目负责人 argv 固定包含 codex exec --sandbox read-only -C <项目目录>；唯一写手固定为 codex exec --sandbox workspace-write -C <项目目录>。共同使用绝对二进制、shell:false、stdin prompt、JSONL、临时会话，禁用户和项目自定义插件、MCP、hooks、搜索、提权和续聊；唯一允许的 MCP 是应用显式注册的本地 stdio 文件服务。为子进程从空环境构造 PATH（可信二进制目录）、HOME（供官方 CLI 自行登录）、必要 locale 和私有临时目录，禁止透传 API key、代理、SSH agent、NODE_OPTIONS、项目自定义 PATH。模型服务连接由官方 CLI 持有；文件工具与测试进程独立禁外网，联网工人不得接收项目内容或依赖它的结论。

**写入如何先审批。** 普通 workspace-write 允许模型直接调用多个写入工具，单靠提示或退出时检查 diff 无法在删除前暂停。项目入口采用封闭工具集：负责人只可 list/read，写手增加 create/replace，以及只生成请求的 requestAction。禁原生 shell、统一命令、内置补丁、其他文件工具、子代理及任意 MCP 配置。文件服务使用每任务独立管道和能力表，替换须带原哈希；每次操作重新验证绑定身份。安装版本必须验证实际协商出的工具清单和强制权限；若本机 exec 不能封闭所有旁路，该写手返回「项目写入隔离不可用」，R6-B 须解决并提供真实冒烟证据方可验收。不可把仅能预览 diff 当作真写成功。

文件服务只放行绑定根内普通文件，按名称在 open 前排除 .env 及变体、凭证目录、私钥、.git、应用元数据；禁止跟随符号链接、接受多硬链接普通文件、特殊文件或跨卷遍历。用根目录描述符逐层无跟随打开并以父目录描述符操作，或提供具备同等保证的原生助手（若需此助手，文件定为 workers/fs-guard.c）。无法保证时拒绝写入。PROJECT.md 管理段只由宿主维护。快照、diff、复核、摘要及测试统一使用这份范围定义，命中敏感内容只回报路径类别。文本 API 凭证由宿主提供，仅取运行环境或已注入的 provider 配置；R6 项目调用不得触发 providers/env.js 的 .env 兜底。为此在 providers/deepseek.js、providers/kimi.js、providers/index.js 提供项目专用环境取值/ready 路径，普通对话仍沿用原入口。

| 需要询问 | 执行前的约束 |
|---|---|
| 删除、移动导致原路径消失、撤销新增文件 | 工具只能提交精确路径和版本；批准后宿主按原哈希执行一次。 |
| 合并或推送 | 工人不能运行 git 或写 .git。暂停并显示分支、目标和差异；本轮交由用户处理，之后复检目录状态并重建基线。 |
| 新增付费调用、额度超出确认范围 | 选择收费方前校验授权；显示服务与费用上界。无法给出可控上界时等待用户处理。 |
| 要访问目录外的用户文件 | 拒绝文件操作并展示需求；可重选另一个项目开启新计划，单次确认不能扩展当前根。 |
| 改测试命令或其定义 | 固定可执行文件、argv、cwd 和脚本定义哈希。package.json 的 pre/test/post、引用的测试入口或 runner 配置变化即暂停，展示定义差异，新 revision 获确认后才执行。新增测试用例列入 diff 供复核。 |

## 快照、测试及交付证据

- 锁以项目 dev/ino 为键，覆盖草稿写入、执行、测试、撤销。跨进程用应用私有目录的排他锁及所有者记录，相交目录互斥。崩溃恢复先核对进程与工作树；不自动重派或覆盖。创建草稿短锁，开始执行时长锁，暂停期间保留所有权。锁不能代替对外部编辑的版本检查。
- 每轮第一次改动前，枚举可改文件并保存路径、类型、模式和内容哈希。Git 仓库使用私有临时 index 从允许文件的实际字节构树，commit-tree 建快照并以应用私有 ref 保存；不要 git add -A、执行 hooks/filters、移动 HEAD 或改用户 index。包括原本脏文件、未跟踪和可能被改动的 ignored 文件，秘密路径从未入树。非 Git 复制同一清单至 userData/backups/<projectId>/<runId>/<round>，原子完成 manifest 后才可执行。空间不足、权限错误或并发变化即中止。大文件显示大小并按预算预检，不能静默漏备仍允许覆盖。
- 比较前后清单产生路径、增删行、二进制及模式变化。保存每次写前/后哈希和操作日志；撤销仅恢复本轮改过的文件，保留轮前未提交内容和原 index。后哈希不匹配视为用户编辑，显示冲突并暂停。多文件恢复先全量预检，再逐项写日志和原子替换；中断可从日志核对、幂等续做。禁全库 reset/clean。撤销后旧测试及复核结果失效。
- 测试命令由主进程解析为 executable + argv；不解析 shell 拼接、管道、重定向。需要多步时确认有序 argv 列表，每步必须成功。npm script 内仍可运行任意程序，故在**过滤后的本轮项目副本**执行，依赖须来自同版已安装依赖，校验锁文件，缺失时提示，不自动联网安装。使用独立 HOME、临时目录和 OS 沙箱；只读系统运行时，允许写临时副本，拒绝读取真实家目录/凭证、外部写入和网络。隔离无法建立就报告未运行。副本和项目清单哈希绑定，在复核/完成前再比对；真实项目变更后必须重测。每步记录退出码、信号、耗时、截断脱敏输出；超时、被杀、spawn 错误一律不能通过。
- GPT 写完先走 DeepSeek，显式传 options.model 为 deepseek-v4-pro，沿用 chat-completions 的请求级模型覆盖。不可用只换 Kimi；两者均不可用则暂停。校验 reviewer.family 与 writer.family 不同，拒绝工具调用。只发送过滤后的实际 diff、验收项及测试事实；超限按文件分块，每块有覆盖记录，漏审不能通过。复核结果含 verdict、未满足的验收 ID 和对应文件证据；负责人综合结论，无法推翻退出码。
- 收尾由主进程一次性生成「已完成 / 文件和 diff / 测试结果 / 每轮用量 / 遗留」五部分，记录失败、取消和未验证项。负责人窗口和群聊 publishExternalMessage 使用同一摘要；释放外部运行槽。无须为摘要额外调用模型。
- 启动每次负责人请求时从固定的应用路径重新读取 skills/leader/SKILL.md，拼入 system prompt，供下一次请求立即采用。Skill 排序经程序注册表与实时 ready 过滤，派发时重新校验；默认 DeepSeek Pro → Kimi 独立复核。缺失/无效文件报可修复错误，修改 Skill 无法提升权限、添加执行器或改变预算。

## 验收用例

| 层级 | 需要观察的结果 |
|---|---|
| 文件与快照单测 | 正常家目录子项目可选；根、系统、程序祖先/自身/子树、凭证子树、路径别名、软硬链接、目录替换均被拒绝。用合成标记验证读/备份/diff 零敏感内容。Git 脏暂存、脏未暂存、未跟踪及非 Git 各走一轮并撤销，逐字节和模式一致，HEAD/index 不变；备份失败零写入，冲突及中断恢复保留用户编辑。 |
| 调度单测 | 确认前 worker 调用为 0；同目录双派只启动一次；旧 revision、7 项、未知能力、循环依赖被拒。预算 1/8、非法 0/9、连续两轮同一验收失败（含改名）、中间解决再复发、复核返回 finish 但测试失败逐一断言轮数、状态和证据。 |
| 权限单测 | 表中五类动作分别验证「待批准时零副作用」、拒绝、过期及重放。批准删除 A 不得删除 B；修改原 npm script 不能借原批准执行。测试脚本试图写外部标记、访问网络或读取禁区应失败；不能安全运行时状态为未验证。 |
| 适配与复核单测 | 假 CLI 检查 cwd/-C、两种 sandbox、禁搜索、环境白名单；半包、失败帧配退出 0、超时、孙进程、退出后迟到帧各只结算一次。程序测试返回 1 时工人自报绿仍失败；Pro 实际请求模型正确，限流转 Kimi，两家均不可用不回 GPT。修改 Skill 后下一请求即变化，未接入人员始终不可分配。 |
| Electron 集成 | 用临时项目、假 CLI 和回环 API 从真实按钮完成两轮：选择→确认→写→测试失败→复核→调整→通过。核对 PROJECT.md、文件、两窗摘要逐字一致及群聊停止。覆盖拒绝换目录、审批窗口重开、双击、停止后无写入、撤销后重测和普通派工兼容。 |
| R6-B/R6-D 真机 | 在一次性目录验证本机 CLI 实际能读项目、改文件，受控工具集不能旁路，凭证和外部标记没被碰；真实测试失败后修正、重测、撤销，停止后无残留进程。记录 CLI 版本、实际测试退出码、文件哈希及独立复核家族。 |

## R6-A 基线实测 · 2026-11-23

在当前应用源码的临时副本运行，复用已安装依赖，测试使用临时家目录、假 CLI 和回环服务，避免测试日志和桌面夹具落入工作区。单测在默认沙箱首次启动回环服务时收到 EPERM，获准监听后从头重跑。

| 命令 | 套件报告 | 退出码 |
|---|---|---|
| npm test | 68 passed, 0 failed | 0 |
| npm run test:integration | 28 passed, 0 failed | 0 |

为遵守任务板的凭证规则，测试副本用文件访问保护模拟 .env 已存在，阻止实际打开或写入。单测按套件原逻辑跳过无 key 的一处断言及两项依赖 .env 的夹具，68 是套件报告计数。以上为现有功能基线；上表的第六轮新增行为由 R6-B 实现后验收。
