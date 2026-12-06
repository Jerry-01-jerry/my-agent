cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --set hard --provider deepseek --model deepseek-flash

cd ~/Desktop/my-agent && set -a; . ./.env; set +a; env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash

# W1 交付：写手验收点清单 + 每轮预算播报 + 结果剪短不回头改 + 打转停 + 可续跑 + 缓存记账

（上面两条就是重跑命令：第一条难题集 10 题，第二条原 18 题。都只花钱、不碰 git；成绩单写到 `evals/writer-exam/results/`，每题带 `cacheHitRate` 与 `resumable`。）

## 起因

看板 W1 行给的摸底是难题集 6/10（¥4.96）。挂的 4 题分两类：一类是**撞上限没做完**（h06 累计 token 超 30 万、h08 工具超 30 次、h09 过线但撞了 token），一类是**做完了没对照要求**（h02 漏「无 actor 建文档应抛 FORBIDDEN」、h10 间距 14px 不是 4 的倍数，违反已加载的 UI 说明书）。老板的判断是：写手不是不会写，是「不知道自己还剩多少、也没把要求当验收表逐条过」。所以这一行要三件事：让写手动手前把要求拆成验收清单、每轮把真实余量告诉它、少花重复读文件的冤枉钱；后来 Muse 又补了 ②b（打转检测）、④（撞上限可续跑）、⑤（缓存友好顺序与命中率记账）、⓪（先对照三家工具循环源码列表）。

## 改了什么（按文件）

- `workers/api-writer.js`
  - `buildWriterSystemPrompt`：硬预算行加 token 额度（`约 340k token`）；新增工作纪律第 0 条「把任务单变成验收点清单」，第 5 条改「剩 30% 转交付」，第 6 条「清单当验收表」，第 8 条「交付前逐条过清单、要有证据、只写『已核对』不算过」，第 9 条接每轮预算行与剪短落盘路径，说明书那条要求把硬规则抄进清单。**（这一条我试过两次加强——「清单写成可执行断言」「抛错必须 throw」「最后一步必须验证」——实测更差（3/10、4/10），已逐字回退。）**
  - `runApiWriterLoop`：新增 `resumeState`/`resumeFromDisk`/`spinGuard` 参数；每轮工具批次后算真实余量（轮/工具/token + 按当前每轮均速的 ETA），把 `剩 X 轮 / Y 次工具 / 约 Z token（已用 N%）｜约还能跑 M 轮` 追加到**最后一条 `role:'tool'` 消息的 JSON** 里（`_budget`，不新增消息、不碰 system、不改旧消息）；首达 70% 一次性推【转交付】+ `onEvent budget_notice level:deliverable`；打转检测（同一调用 3/5/8 分级、连续两轮调用集合相同且无文件改动 3 次提醒、8 次停 `WRITER_SPIN_DETECTED`）与可续跑（`buildResumeState`/`buildResumeBrief`/`attachResumeState`，落盘 `.my-agent-resume.json`，成功即删，失败返回 `resumable:true` + `resume`）；`usage` 累计 `cacheHitTokens`/`cacheReportedTurns`，每轮发 `usage` 事件带 `cacheHitRate`。
  - 工具结果进上下文时按字段剪短（阈值 8192，头≤4096＋尾≤1024），全文另存 `.my-agent-scratch/tool-output/<工具>-N.txt` 并把路径写进说明（⓪ 对照三家后补的）；命令输出内存上限提到 256KB 才够整份落盘。
  - `read_file` 整份重读去重（签名 = 大小 + 内容 sha1 + 行数；压缩后 `resetReadCache()` 清空；同一文件最多挡两次）+ `getReadStats()`。
  - 剪短放在**入库那一刻**，历史只追加不回头改（原「回头折叠旧消息」的实现按 ⑤ 全部删掉）。
- `providers/chat-completions.js`：usage 读 `prompt_cache_hit_tokens` / `cache_read_input_tokens` / `prompt_tokens_details.cached_tokens` / `cached_tokens` 与 `prompt_cache_miss_tokens` / `cache_creation_input_tokens`，产出 `cacheHitTokens`/`cacheMissTokens`/`cacheReported`（没报就是 0，不猜）。
- `evals/writer-exam/run.cjs`：成绩单每题加 `inputTokens`/`cacheHitTokens`/`cacheHitRate`/`resumable`，汇总打印命中率（按 inputTokens 加权；一题都没上报就写「未上报」）。
- `test/w1-writer-acceptance.js`（新增，12 条）+ `test/unit.js` 里加一行 require。

## 1. 三家工具循环对照表（看板 ⓪ 要求的表，放最前面）

读的是三家当前源码（commit 都核过），列的是「机制 → 三家怎么做 → 我们有没有 → 差在哪」。

| 机制 | OpenAI Codex CLI (`codex-rs` e6944d0) | Gemini CLI (`@google/gemini-cli` 0.73.0-nightly, 8ba1fdb) | OpenCode (v2.4.5, 3809c86) | 我们（`workers/api-writer.js`） | 差在哪 |
| --- | --- | --- | --- | --- | --- |
| 工具输出截断 | `utils/string/src/truncate.rs:plan_token_truncation`：按 token×4 估字节，预算头尾各半，插 `…{n} tokens truncated…`，外层 `Warning: truncated output (original token count: N)`；exec 默认 `DEFAULT_MAX_OUTPUT_TOKENS=10_000`（`core/src/unified_exec/mod.rs:75`），写历史再乘 1.2 | `packages/core/src/utils/fileUtils.ts:formatTruncatedToolOutput`：阈值 `DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD=40_000`，头 20%/尾 80%，`"Output too large. Showing first X and last Y characters."`，全文落 `tool-outputs/*.txt`，`MAX_STORED_TOOL_OUTPUT_BYTES=64KB` 兜底 | `packages/core/src/tool-output.ts:21-22,83-130`：`MAX_LINES=2000`/`MAX_BYTES=50KiB` 只留头，标记 `[showing lines 1-N of M; full output saved to <file>]`，全文落 `tool-output/` 保留 7 天；shell 例外头尾各半 | 阈值 8192 字符，按**字段**裁（头≤4096＋尾≤1024），说明里带「中间 N 字已省略」；命令输出先在内存留到 256KB，超阈值**全文落** `.my-agent-scratch/tool-output/<工具>-N.txt` 并把路径写进说明（本轮加的）；进上下文仍只有头尾 | 我们按字段裁、三家按行/按 token 裁；Gemini 的「按剩余窗口比例动态定阈值」我们没做（固定 8192）；三家的「读全文的专用工具/命令」我们没有（靠 `read_file` 读落盘文件） |
| 打转 / 无进展检测 | 没有（只有 `work_budget().is_exhausted()`、terminal error 退出） | `services/loopDetectionService.ts:checkToolCallLoop`：`TOOL_CALL_LOOP_THRESHOLD=5`，key=`sha256(name+JSON.stringify(args))`，连续 5 次即命中；首次注入 `"System: Potential loop detected…take a step back"`，再命中发 `LoopDetected` 停下问人；另有文本重复检测（`CONTENT_LOOP_THRESHOLD=10`，50 字块）与 30 轮后 LLM 复核 | 没有（只留了权限键 `doom_loop` 没人用） | 同一工具＋同样参数连续第 3 次提醒、第 5 次警告、第 8 次**停**并给出可续跑状态；另有「连续两轮调用集合完全相同且文件无变化」3 次提醒；`onEvent` 发 `spin_warning` 供界面显示 | 我们没做「同一段文本反复输出」的内容级检测，也没做 Gemini 那种 LLM 复核；我们是分级 3/5/8（数字取自 DSH 默认配置，Gemini 是单阈值 5——**别在交付里写成照抄 Gemini**） |
| 缓存友好顺序 | `core/src/client.rs:ModelClient::prompt_cache_key`（key=session id），`previous_response_id` + 只发增量 items，命中记 `TokenUsage.cached_input_tokens`；溢出时 `remove_first_item()` 保前缀（注释 "preserve cache"） | `core/geminiChat.ts:1157` 重试 nudge 追加到末尾保前缀，但 `tryMaskToolOutputs` 会改写旧工具结果、压缩会重建 chat —— 前缀照样被打断 | system 只按工具列表渲染（`session/system-prompt.ts:6`），工具 schema 去掉 safe-int 上下限「so tool schemas don't change and bust prompt caches」（`tool/runtime.ts:254`），会话头带 `x-session-affinity` | 严格 append-only：旧消息一字不改；工具结果**入库即剪**（本轮把「回头折叠旧消息」的做法撤了）；每轮预算只追加在末尾一条 tool 消息的 JSON 里，不碰 system | 我们没做会话亲和/`prompt_cache_key`，也没有「按窗口占比决定何时压缩」；命中量已记账（`cacheHitTokens`/`cacheHitRate`）但还没拿它做决策 |
| 压缩时机与内容 | 90% 窗口（或 95% 硬顶）触发，保留 `retain_across_windows` 常驻项 + 从最新往回装用户消息至 20_000 token，**工具输出全丢**，摘要是「给另一个要接手的 LLM 的交接摘要」（`prompts/templates/compact/prompt.md`） | `context/chatCompressionService.ts:compress`：0.5×窗口触发，保留尾部 30%，摘要产 `<state_snapshot>`（overall_goal/active_constraints/key_knowledge/artifact_trail）+ 一次 verification 追问；失败态降级成「只裁剪」 | `session/compaction.ts:127-171`：窗口 − max(15%窗口,16k) 触发，保留 15_000 token 原文，七段模板（Objective/Requirements/Decisions/Work State/Next Move/Relevant Files/Important Context），预摘要提前 60k | 任务级 `compactThresholdTokens`（默认 24000）+ 保留尾部 4 条 + 冷却轮防连压 | 我们的阈值是固定 token 数、不看窗口占比；保留策略是「尾部 N 条」而不是「常驻项 + 最近用户消息」，旧工具输出可能整段进摘要 |
| 编辑失败重试 | `apply_patch` 校验失败回 `apply_patch verification failed: {err}` / `Failed to find context '{ctx}' in {path}` + 旧行全文，提示 "Do not waste tokens by re-reading files after calling `apply_patch`" | `tools/edit.ts:getErrorReplaceResult` + `attemptSelfCorrection`：exact→flexible→regex→fuzzy 降级，提示 "use ReadFile to inspect the target lines before retrying"，再走 `utils/editCorrector.ts:FixLLMEditWithInstruction` 自纠一次 | `tool/plugin/edit.ts:195-215`：回 `Could not find oldString in <path>. It must match exactly, including whitespace and indentation.` + "The closest lines in the file:"（12 行编号） | `hashline_edit` 用行号+哈希锚点，失配就报哪几行对不上、让重新 `read_file` 拿新锚点；提示词写明「别整文件重写」 | 我们没做模糊匹配降级、也没有二次模型自纠 |
| 工具报错回传 | `tools/src/function_call_error.rs` 四类（RespondToModel/FailedBeforeExecution/Blocked/Fatal）→ 纯文本 `function_call_output` + `success:false`，无结构化 | `ToolResult{llmContent, returnDisplay, error}`，`scheduler/tool-executor.ts:createErrorResponse` 组 `functionResponse.response={error: message}` | `packages/schema/src/tool.ts:111` `Tool.Error{message,error,metadata}`；入参校验最多列 5 条 issue + 原始参数 + "Update the arguments and call the tool again." | 统一 `{ok:false, code, detail}` JSON，错误码稳定（`READ_ONLY_MODE` / `WRITE_NOT_APPROVED` / `SYMLINK_ESCAPE` / `INVALID_ARGS` / `FILE_TOO_LARGE`…），考卷就靠 `code` 判 | 入参校验没做「最多 N 条 issue 批量列」这种批量提示 |
| 并行工具调用 | `core/src/session/turn.rs:run_turn`：`FuturesOrdered` 并发、按 tool_call 顺序回填，写工具加锁串行 | `scheduler/scheduler.ts:_processNextItem`：连续 `isParallelizable` 成批 `Promise.all`，整批结束按原调用序 `flatMap` 回填 | `session/runner/step.ts:159-176`：每个 tool-call 到达即 `forkScoped`，失败 `stopTools` + 5s 协作停止窗口 | 一轮内并发执行、结果按调用序入 `messages`；工具次数按「每个调用都算一次」计 | 一致（我们没做「失败即停其他工具」） |
| 中断与续跑 | rollout jsonl + `codex resume`（`th_read_manager.rs:resume_thread_with_history`），预算耗尽报 `SessionBudgetExceeded` | 逐轮落 `chats/session-*.json` + `--resume latest` + checkpoint 影子 git（`/restore`） | SQLite `session_message`/`session_part`，重启注入 "The server restarted while you were working. Continue from where you left off..."（`execution/restart.ts:44-49`），git tree 快照 revert | `.my-agent-resume.json`（`stopCode`/`spent`/`done`/`remaining`/`filesChanged`/`nextStep`/`attempts`），`resumeState` 或 `resumeFromDisk` 自动注入【续跑】简报，成功即删；`resumable:true` + `resume` 一并回给上层（线 C 拿去做「继续再花 ¥X」卡） | 我们没做文件级 checkpoint/回滚；`attempts` 只记次数、没有次数上限策略 |
| 重复读取抑制 | 没有 | 没有（只有「内容被截断，用 start_line/end_line」提示） | 没有 | 有：同一文件未改动又整份重读 → 只回一条提示（不算白读）；压缩后清空登记簿；同一文件最多挡两次。签名用「大小 + 内容 sha1 + 行数」，不用 mtime（mtime 同毫秒不变会误判） | 我们是唯一做这件事的；代价是多一次哈希 |
| 每轮预算播报 | 没有（只有 `token_budget.rs` 阈值 6144 且默认关闭、`get_context_remaining` 工具） | 没有（只有 `ContextWindowWillOverflow` 与 footer 百分比） | 没有 | 每条工具结果末尾附「剩 X 轮 / Y 次工具 / 约 Z token｜按当前每轮约 A token 计，约还能跑 M 轮」；40%/15% 阈值提醒；70% 一次性发【转交付】 | 三家都没有，这块我们是加法；要注意播报只追加在末尾，否则打自己缓存 |
| 轮数/工具/花费上限 | 无轮数上限（预算耗尽即停） | `MAX_TURNS=100` | 按 agent 的 `steps` 配 | `maxTurns`/`maxToolCalls`/`maxTotalTokens` 三个硬上限（考卷按它判分） | 一致，考卷靠它算「撞不撞线」 |

### 表里「差在哪」但**本轮不做**的（对不上考卷挂的题，只列不做）

1. 模糊匹配降级 + 二次模型自纠（Gemini）：我们的 `hashline_edit` 锚点失配本来就会给「哪几行变了」，考卷没挂这类题，上模型自纠要额外花钱。
2. 内容级文本重复检测（Gemini 的 50 字块 ×10）：考卷没有「模型反复输出同一段」的题，暂不做。
3. 按窗口占比动态定压缩阈值（三家都有）：我们手里没有可靠窗口大小，固定 token 阈值更可控。
4. 文件级 checkpoint/回滚（Gemini 影子 git、OpenCode git tree）：要动 git，看板明确禁。
5. 会话亲和 / `prompt_cache_key`：属于 provider 层路由，交线 B 的 provider 行。

## 2. 改了什么（对着看板 ①–⑤）

（下面每条都写了「原来怎么坏的 / 现在怎么做 / 哪个测试盯它」。）

### ① 动手前先列验收点清单，收尾逐条自查（`workers/api-writer.js` `buildWriterSystemPrompt`）

- 硬预算那行现在把 token 也写进去：`硬预算：最多 24 轮 / 28 次工具调用 / 约 340k token`。
- 工作纪律新增第 0 条：把任务单逐句拆成「可判对错」的条目，字段名/错误码/状态码/数值/文件名/路径基准/页数条数字数/输出格式/验证命令照抄；`load_skill` 加载的说明书硬规则逐条搬进清单（点名「4 的倍数」「缺参数/缺操作者/越权/空数据/重复提交/失败重试/超时」「旧行为不能回退」这些），并写清「落在哪个文件/函数/选择器」。
- 第 6 条把清单变成验收表（每写一块勾掉对应条目）；第 8 条改成「交付前逐条过清单（最多 2 轮），每条要有证据：grep/read 回读、验证命令退出码、截图；只写『已核对』不算过」。
- 对应 h02（漏「无 actor 建文档应抛 FORBIDDEN」）与 h10（14px 不是 4 的倍数）。
- 测试：`test/w1-writer-acceptance.js` ①。

### ② 每轮告诉写手还剩多少，剩 30% 转交付

- 工具循环每条工具结果末尾附一行：`剩 X 轮 / Y 次工具 / 约 Z token（已用 N%）｜按当前每轮约 A token 计，约还能跑 M 轮`，M≤4 时追加「必须现在就把交付物写完整并跑通」。
- 用量到 70% 一次性推送【转交付】：停止探索、按清单补齐、验证到退出码 0、2–3 句中文交付。
- **⑤ 约束**：这行只追加在末尾那条 `role:'tool'` 消息的 JSON 里（`_budget` 字段），不新增 user 消息、绝不写进 system、绝不改前面的消息——保住前缀字节稳定。
- 对应 h06/h09 撞 token 上限、h04 撞工具上限。
- 测试：②（70% 只发一次 + `_budget` 在倒数第二条 tool 消息里）、③（未到 70% 只播报不转交付）。

### ②b 原地打转就提醒，再犯就停

- 同一工具＋同样参数连续第 3 / 5 / 8 次：提醒 → 警告 → 停（`WRITER_SPIN_DETECTED`，带可续跑状态）。
- 「连续两轮调用集合完全相同且没有任何文件变化」第 3 次提醒（`WRITER_STALLED` 已去掉——它抢在打转停机前触发，测试 ⑨ 抓到过）。
- 数字取自 **DSH 默认配置**（看板原话），不是抄 Gemini CLI（Gemini 只有单阈值 5）。
- 测试：⑨。

### ③ 少做重复整文件读取

- 同一文件未改动又整份重读 → 只回一条提示（不返回全文），最多挡两次；压缩把上文清掉后自动清空登记簿（`resetReadCache()`），允许重新整份读。
- 签名用「大小 + 内容 sha1 + 行数」。**踩过的坑**：一开始用 mtime，同一毫秒内改文件（字节数不变）会误判成没变，`npm test` 偶发挂 ④，改内容摘要后稳定。
- 测试：④（去重 1 次、局部读不受影响、改文件后放行）、⑤（压缩后清空、最多挡两次）。

### ④ 撞上限不算白跑，可续跑

- 任何非成功结束（含 `BUDGET_EXCEEDED` / `MAX_TOOL_CALLS_EXCEEDED` / `MAX_TURNS_EXCEEDED` / `WRITER_SPIN_DETECTED`）都返回 `resumable:true` + `resume` 状态，并落盘 `.my-agent-resume.json`：做完什么（完成待办 + 已改文件）、还差什么（未完成待办 + 没跑到退出码 0 的验证）、花了多少（token/¥/轮次/工具次数，续跑时累加）、下一次从哪步接。
- `resumeState` 传入或 `resumeFromDisk` 自动读：先注入一条【续跑】简报再开工，不重头来；成功后删掉状态文件。
- 考卷里仍按上限判分（这条是给界面「继续再花 ¥X」卡用的）。
- 测试：⑦（落盘字段）、⑧（简报 + 清文件）。

### ⑤ 缓存友好顺序 + 缓存记账

- 撤掉「回头改旧消息」的折叠（原 `pruneStaleReadResults` / `pruneStaleWriteArgs` 全删）：只保留**入库即剪**。
- 剪短时把全文落 `.my-agent-scratch/tool-output/` 并在说明里给路径（三家都这么做），模型要看全就 `read_file` 那一段，不必重跑命令。
- 命中量记账：`providers/chat-completions.js` 读 `prompt_cache_hit_tokens` / `cache_read_input_tokens` / `prompt_tokens_details.cached_tokens` / `cached_tokens`，`workers/api-writer.js` 累计成 `usage.cacheHitTokens` / `cacheHitRate`，`evals/writer-exam/run.cjs` 每题写进成绩单、汇总打印命中率（没上报就写「未上报」，不猜）。
- 测试：⑥（旧消息前缀字节完全不变 + 读取结果入库即剪 + 锚点还能用）、⑪（两轮命中量累加、命中率=命中/输入）、⑫（全文落盘、路径写进说明、能 `read_file` 读回）。

## 3. 测试

- 新增 `test/w1-writer-acceptance.js`（12 条，覆盖 ①–⑤ 与 ⓪ 的落盘做法），已挂进 `test/unit.js`。
- `node test/w1-writer-acceptance.js` → `12 passed, 0 failed`
- `npm test` → **986 passed, 0 failed**（最后一次；早前一次 985 passed, 1 failed 是 `R6 适配与文件服务…超时` 那条用例在跑全套时的负载偶发——单独跑 `node test/project.js` 23/23 全过，重跑全套也全过）
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **47 passed, 0 failed, 7 skipped**，全量日志在 `docs/real-run-w1.log`（跑之前必须 `env -u ELECTRON_RUN_AS_NODE`，否则 electron 以 node 身份启动，`test/integration.js:15` 直接 `Cannot read properties of undefined (reading 'setPath')`）

## 4. 真跑成绩（钱花了，分数没上去，写清楚）

### 缓存命中率：改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 难题集 | **未上报**（provider 层没读 `prompt_cache_hit_tokens`，成绩单里也没有这个字段，无法回溯计算） | 90.9%（命中 2,047,616 / 输入 2,253,101，04-06 那次）；后续几次 91.9% / 93.7% / 95.1% |
| 原 18 题 | 未上报 | 81.0%（命中 906,368 / 输入 1,119,009，04-26 那次） |

「改前」只能写未上报：老版本 `providers/chat-completions.js` 根本没解析缓存字段，历史成绩单里也没有任何命中数据，补算是不可能的（不猜数）。从这次起每题都有 `cacheHitRate`，后面再改就能直接对比。

### 4.1 难题集 10 题（每次都真跑，模型都是 deepseek-flash）

| 第几次 | 配置 | 总分 | tokens | 花费 | 缓存命中 | 挂的题 |
| --- | --- | --- | --- | --- | --- | --- |
| 基线（看板原记录 03-17-32） | 改动前 | 6/10 | 2,311,322 | ¥4.9557 | 未上报 | h02 h06 h08 h10 |
| 1（03-30-08） | 只加了读结果折叠（后来按 ⑤ 撤了） | 6/10 | 2,510,697 | ¥5.4553 | 未上报 | h02 h04 h06 h09 |
| 2（04-06-56） | ①②③④⑤ 全上（提示词 ① 是这一版的样子） | 6/10 | 2,317,338 | ¥5.0201 | **90.9%** | h02 h04 h08 h09 |
| 3（04-11-55） | 再加「清单要能跑成断言」 | 3/10 | 2,794,668 | ¥6.0321 | 91.9% | h02 h03 h06 h07 h08 h09 h10 |
| 4（04-16-31） | 改瘦版：只留「抛错必须 throw」+「最后一步必须验证」 | 4/10 | 2,398,394 | ¥5.15 | 93.7% | h02 h03 h04 h08 h09 h10 |
| 5（04-21-28） | 再把压缩目标收紧到阈值 45% | 4/10 | 2,548,858 | ¥5.99 | 95.1% | h02 h03 h04 h06 h08 h09 |
| 最终（回退后） | 回到第 2 次那版 | — | — | — | — | 未再花一次钱，改动逐字回退 |

**结论：难度集没有达到 ≥7/10。** 第 3–5 次是我在追分，三次都更差，已把这三次加的东西全部回退（`buildWriterSystemPrompt` 第 8 条恢复成第 2 次那一版的措辞、去掉「最后一步必须验证」和「必须 throw」两句、压缩目标恢复 `0.75×阈值`）。现在代码 = 第 2 次真跑那一版（6/10，缓存命中 90.9%，`npm test` 986/0 全绿，18 题 18/18）。

### 4.2 原 18 题（最终这一版，04-26-50）

**18/18 全过**，122 轮 / 139 次工具 / 1,151,018 tokens / ¥2.4941 / 12 次压缩 / **缓存命中 81.0%（命中 906,368 / 输入 1,119,009）**。逐题轮数：t01 6、t02 5、t03 7、t04 6、t05 5、t06 4、t07 4、t08 6、t09 3、t10 9、t11 16、t12 12、t13 9、t14 13、t15 4、t16 5、t17 4、t18 4。

### 4.3 为什么难题集上不去（实测数据，不是感觉）

- 每轮请求的输入随历史线性涨：h02 单跑探针 turn1 输入 6580 → turn17 24032，`/tmp/probe-comp.cjs` 拆过构成：`{system 2575, user 1137, 'assistant/tool_calls' 24336, tool 11506}` 字符——**大头是历史里 assistant 的 tool_calls.arguments（写文件的整份代码）与 tool 结果**，不是 system 也不是工具定义（系统提示词 2362 字符、工具定义 2354 字符）。
- 考卷的 `maxTotalTokens` 按**累计输入 token** 记（缓存命中也算），所以「15 轮 × 每轮 20k」= 300k 就撞线。撞线 4 次里有 3 次是撞 token、1 次撞工具次数（h04/h08 的 30 次）。
- ④ 的可续跑状态已经能看到「停在哪」：h09「已完成 1 项、还差 4 项」、h10「已完成 1 项、还差 5 项」——都是**收尾前被砍**，不是思路错。
- ⑤ 之后历史只能追加不能回头改，所以「把旧消息里的冗余压掉」这条路被堵死；能做的只有「入库时就更短」和「更早压缩」，而这两条都被我试过头（第 5 次把压缩目标压到 45%，结果 h05 反而涨到 348k——压得狠，写手要多读几遍补上下文，等于没省）。

### 4.4 下一步该往哪打（给下一棒，不是我这次能收的）

1. **按窗口占比触发压缩**（三家都这么干），别用固定 token 数：我们不知道模型真实窗口，先让 provider 层把 `contextWindow` 报上来。
2. **压缩摘要换成结构化交接单**（Codex「给另一个 LLM 的交接摘要」/ OpenCode 七段模板）：我们现在的摘要是自由文本，压完写手经常重新读文件，反而更贵。
3. **把「改文件」的 arguments 从历史里彻底移出**：这是最大头。⑤ 不许回头改，那就只能在**请求组装时**（发出去那一刻）把 ≥3 轮前的写入类 `tool_calls.arguments` 换成指针——消息本身不动，缓存前缀也不动，等价于「发出去的视图」比「存的历史」短。这是唯一既守 ⑤ 又能砍掉 24k 字符/轮的做法，但属于「请求层」改造，建议单独一行做。
4. **h02 这类是纯粹的字面理解**（任务单写「抛 FORBIDDEN」，写手返回 `{status:403}` 而不是 throw），提示词只能提醒，真正要靠「可执行断言」——我试过强制写断言，写手会多花 3–5 轮/几万 token，反而更容易撞线。这条要么给足预算，要么把断言模板直接塞进提示词（少让它自己想怎么写）。
5. 难题集的预算本身偏紧：h06/h09/h10 都是「差一步就写完」被砍（已花 300k/311k/304k）。要么抬预算（看板说 ③ 不许改上限，那这条得老板拍），要么按上面 3 把每轮成本降下来。

## 5. 交接注意

- 所有改动只在 `workers/api-writer.js`、`providers/chat-completions.js`、`evals/writer-exam/run.cjs`、`test/w1-writer-acceptance.js`、`test/unit.js`（加一行 require）、`docs/handoff-w1.md`、`docs/real-run-w1.log`。没碰看板题面、grader、上限。
- 没有跑任何 git 命令。
- 想整体回退：① 提示词第 0/5/6/8/9 条、② 预算行与转交付、②b 打转、③ 重读去重、④ 可续跑、⑤ 缓存记账 全部集中在 `workers/api-writer.js` 的 `buildWriterSystemPrompt` 与 `runApiWriterLoop` 两个函数里，加 `providers/chat-completions.js` 的 usage 三行；`test/w1-writer-acceptance.js` 整文件删、`test/unit.js` 里对应 require 删一行即可。
- 状态：难题集 6/10（未达 ≥7），原 18 题 18/18（达标 ≥16），`npm test` 986/0 全绿，集成 47/0/7 跳过。按看板口径 **分数没达标**，但 ②③④⑤ 是看板后来单独加的（④ 线 C 要接「继续再花 ¥X」卡），我先保留、把分数事实写清楚；要整体回退说一句就行。
