# R3-C 交付说明：复核 R3-B 群聊实现（阶段①）

- 执行方：Qoder（Qwen4-Max，高）
- 依据：`tasks/BOARD.md` R3-C、`docs/group-chat.md` §①、`docs/handoff-r3-b.md`
- 方法：先重读 R3-B 改过的全部文件，跑基线（单测 42/42、集成 16/16 均通过），再针对六个重点逐项写探针脚本复现边界场景；只修确认的 bug，每个 bug 补一条回归测试。未读写 `.env` 或任何登录凭证（探针与测试一律用假 provider / 本地假服务 / 测试 key）。

---

## 一、六个重点的复核结论

| # | 重点 | 结论 | 证据 |
|---|---|---|---|
| ① | 停止后迟到的 chunk/结果是否还被算成有效发言 | **通过，未发现 bug** | 代码审查四个检查点（group-chat.js 预检后 / 成员调用前 / onDelta / 最终响应）均校验 `isRunActive`（activeRun 同一性 + cancelled + signal.aborted）。探针复现：停止后迟到【错误】返回不结算为 failed、不追加 notice（原有测试只覆盖迟到成功）；下一位成员发言期间上一位迟到 chunk 被丢弃；停止→退栈→新轮运行中旧轮迟到 chunk 不污染新轮；成员间可用性预检期间停止零后续调用。退栈前保持占用（BUSY）已由原有测试覆盖 |
| ② | Kimi 私有 reasoning 回灌是否泄露到快照/事件/其他模型历史 | **通过，未发现 bug** | `privateReplayMap` 仅在主进程闭包内，`toPublicMessage` 白名单字段输出；`buildGroupMessages` 仅 targetId==='kimi' 且回灌有效时注入 reasoning_content，其他目标一律 `[Kimi] 正文` 署名材料；缺 reasoning_content 的旧段落降级正确。原有单测 + 集成（DeepSeek 请求不含「这是思考过程」）均验证 |
| ③ | @ 解析（邮箱、未知名字、未勾选成员） | **通过，未发现 bug** | 探针补充验证：连续 `@GPT@Kimi`（lastMentionEnd 旁路邮箱判定）正确解析两个；中文标点分隔 `@Kimi，@GPT。` 正确；多邮箱混排不触发提及。未知 @ 拒绝（INVALID_MENTION）、已知未勾选/不可用拒绝或跳过并提示、英文别名后接 ASCII 字母数字下划线判未知、中文紧跟动词匹配、固定顺序去重均由原有测试覆盖且通过 |
| ④ | 48000 字符预算裁剪是否截坏 Kimi 回灌 | **Kimi 回灌整段保留/丢弃本身正确；但发现 2 个确认 bug（见下），已修复** | 回灌按 content+reasoning_content 计成本、超预算整段丢弃不截坏，原有测试通过。探针发现分隔符未计预算、署名被截坏两个问题 |
| ⑤ | providers/kimi.js 滑窗改动是否改变旧单聊行为 | **通过，未发现 bug** | 本地限额仅在 `options.enforceRateLimit` 时生效，旧单聊不传该选项、照原规则发起并处理服务端 429；启动即计入窗口（含失败），探针验证中途 abort（HTTP 已发出）也计入；入口即 aborted / NO_KEY 未发起请求不计数，符合「启动时计入」语义。`replayAssistant` 未改。原有单测（单聊计入配额、第 4 次本地限流、过窗恢复、失败计数）与集成（Kimi 连续两轮回灌）全部通过 |
| ⑥ | index.html 群聊/单聊切换与状态行修复是否互相干扰 | **通过，未发现 bug** | `routingEl`/`clearRoutingStep()` 只由单聊 `agent-status` 事件驱动（且校验 requestId + pendingEl），群聊走独立 `groupLog` 与 `group:event`；群聊事件无论当前视图都应用，切回时历史完整；先订阅再拉快照 + eventSeq 去重 + 缓冲重放逻辑正确（快照落后于已应用事件时跳过重渲染）。集成覆盖状态行收尾、模式切换各自恢复历史、重查+继续+限流错误行、停止按钮，全部通过 |

## 二、确认并修复的 bug（均在 group-chat.js 预算裁剪）

### Bug 1：连续 assistant 之间的 `[继续讨论]` 分隔符未计入预算，正文可超配置预算

- **复现**：Kimi 连续 6 轮单独发言（6 段私有回灌，各 20 字正文 + 10 字 reasoning），`historyBudget: 220`。裁剪后实际正文 242 字符 > 220。
- **根因**：旧成本核算只按「每条目 +1」预留合并换行；阶段 3 为避免连续 assistant 插入的 `[继续讨论]`（6 字符/处）完全未计入。多轮单家讨论时超出量随轮数线性增长。
- **修复**：新增 `bodyCostOf(entries)` 精确核算正文成本 = 条目内容 + 同角色相邻的合并换行（1）/`[继续讨论]` 分隔（6）+ 发言提示并入尾部 user 段的换行；阶段 1 旧轮裁剪、阶段 2 回灌丢弃与水位裁剪全部改用该精确成本。另加兜底收缩循环：丢弃条目可能新产生相邻同角色段使开销略增，仍超预算时继续收缩最长非回灌条目（署名感知），只剩回灌时整段丢弃最旧回灌，保证输出正文恒 ≤ 预算。

### Bug 2：水位裁剪截坏程序生成的署名，且小预算下议题内容完全丢失

- **复现**：本轮议题「核心议题ABC」+ 4 条长回复，`historyBudget: 60`。旧输出 `[用户]…[已截断]\n[De…[已截断]\n[GP…[已截断]…`——议题正文丢失，`[DeepSeek]` 等署名被拦腰截断，模型无法分辨发言人。
- **根因**：水位均分对每条文本从头截断，不保护 `[发言人] ` 前缀；议题与普通条目同权，极小预算下议题只分到不够放署名的额度。违反 §①「优先保留本轮议题和新发言」「发言人标签由程序生成」。
- **修复**：新增 `truncateSignedText(text, limit)`——保留完整 `[发言人] ` 前缀、只裁正文并加完整 `…[已截断]` 标记；额度放不下「署名+标记」时整段丢弃（返回 null），绝不输出半截署名或半截标记。水位分配前议题优先预留最多一半弹性预算，其余条目水位均分后议题再吸收剩余额度。修复后同场景输出 `[用户] 核心议题ABC\n[本次轮到] 豆包`（22 ≤ 60），议题完整保留。

### 回归测试（test/group-chat.js 新增 2 条）

1. `群聊：连续 assistant 回灌的 [继续讨论] 分隔计入预算，正文不超配置预算（R3-C 回归）`——6 段回灌 × 预算 220/150/100 三档，断言正文（含 reasoning_content）≤ 预算，且保留的每个回灌段与原始映射逐字一致。
2. `群聊：小预算裁剪优先保留议题、署名前缀不被截坏、截断标记完整（R3-C 回归）`——预算 60 断言议题完整保留、无半截标记（`…` 后必跟完整 `[已截断]`）、无被截署名；预算 100 断言被裁回复保留完整 `[DeepSeek] ` 前缀 + 完整截断标记且正文在预算内。

## 三、改动文件清单

| 文件 | 改动 |
|---|---|
| `group-chat.js` | 修复上述 2 个 bug：新增 `CONTINUE_SEPARATOR`/`SIGNATURE_RE` 常量、`truncateSignedText`、`bodyCostOf`；重写阶段 1/2 成本核算与水位裁剪（议题优先 + 署名感知截断 + 兜底收缩）；阶段 3 分隔符改用常量。其余逻辑（@ 解析、调度、取消、事件、私有回灌映射）未动 |
| `test/group-chat.js` | 新增 2 条回归测试（12 → 14 组群聊单测） |

未触碰 main.js、preload.js、index.html、providers/kimi.js、test/unit.js、test/integration.js（复核确认无需改动）。未触碰阶段②文件与他人任务行。

## 四、测试验证结果

执行环境：Node v24.22.1，Electron 45.3.2（darwin arm64）。全部用假服务/内存注入/测试 key，未读写 `.env`。

| 命令 | 结果 | 详情 |
|---|---|---|
| `npm test` | **通过（退出码 0）** | **44 passed, 0 failed**：原有 42 项全部通过（含 3 处 `.env` 夹具按规则自动 skip），新增 2 项 R3-C 回归通过 |
| `npm run test:integration` | **通过（退出码 0）** | **16 passed, 0 failed**：原有 11 项单聊 + 5 项群聊 Electron 集成全部通过，无回归 |

修复前基线亦为 42/42 + 16/16（两个 bug 均在原有测试未覆盖的边界，探针先行复现后再修）。

## 五、交接备注（给 R3-E / R3-F / R3-D）

- `bodyCostOf` 的精确成本模型含「同角色相邻分隔」开销，阶段②负责人计划消息（assignment/summary）接入历史投影时，若新增角色或分隔规则需同步维护该函数与阶段 3 的合并逻辑一致。
- 议题优先预留上限为弹性预算的一半（`Math.floor(flexBudget / 2)`），其余水位均分、议题吸收剩余；这是「优先保留议题和新发言」的可测试实现，R3-F 复核时可按此口径验收。
- 停止取消路径在「迟到错误」「跨成员/跨轮迟到 chunk」「成员间预检停止」三个原有测试未覆盖的边界上均验证正确，R3-D 真机测试可重点走流中停止 + 立即重发。
- Kimi 滑窗对旧单聊无行为变化；真机测试时注意单聊与群聊共享 60 秒窗口配额（设计如此）。

---

# R3-F 交付说明：复核 R3-E 负责人窗口实现（阶段②）

- 执行方：Qoder（Qwen4-Max，高）
- 依据：`tasks/BOARD.md` R3-F、`docs/group-chat.md` §②、`docs/handoff-r3-e.md`
- 方法：先重读 R3-E 改过的全部文件（leader.js / leader.html / leader-preload.js / agent-tools.js / main.js / preload.js / index.html / group-chat.js / config.json / providers/openai.js / providers/deepseek.js / test/leader.js / test/unit.js / test/integration.js），跑基线（单测 57/57、集成 20/20 均通过，与 R3-E 交付一致），再针对八个重点逐项写探针脚本复现边界场景；只修确认的 bug，每个 bug 补一条回归测试。未读写 `.env` 或任何登录凭证（探针与测试一律用假 provider / 内存注入 / 测试 key，CODEX_BIN 隔离用不存在路径）。

## 一、八个重点的复核结论

| # | 重点 | 结论 | 证据 |
|---|---|---|---|
| ① | 点「派发」前是否真的零工人调用（含改版、双击、旧版本派发） | **通过** | `propose` 只调负责人模型（`callLeader`），草案生成独立于运行槽；`dispatch` 同步校验 NO_DRAFT/DRAFT_BUSY/BUSY/STALE_REVISION/ALREADY_DISPATCHED 并在任何 await 前 `acquireExternalRun` 占槽、冻结 `dispatched=true`。双击、旧版本拒绝由原有测试覆盖。探针复现：派发异步预检挂起时停止 → 零工人调用、运行槽释放、`dispatched` 复位、草案可重新派发 |
| ② | 负责人回退只在 AUTH/CLI_NOT_FOUND 切 DeepSeek Pro 一次；超时/坏 JSON/限流/手动失败不切；`OPENAI_TRANSPORT=api` 不改负责人走 CLI | **通过** | `callLeader` 回退条件精确为 `mode==='auto' && providerId==='openai' && allowFallback && !usedFallback && (AUTH||CLI_NOT_FOUND)`，回退即改写 runtime（allowFallback=false、usedFallback=true），整轮锁定。探针复现：审查阶段 AUTH → 仅回退一次，汇总直接走 DeepSeek，GPT CLI 全轮只被调 2 次（起草+审查）；手动选 GPT 审查 AUTH → 零自动切换、零返工、事实清单降级。负责人始终走 `prov.chatCli`/`getCliAvailability`（与 transport 无关），`OPENAI_TRANSPORT=api` 不影响。超时/坏 JSON/限流不在回退条件内 |
| ③ | 返工计数：每任务最多 1 次、每计划最多 12 次执行，审查 JSON 无效零返工 | **通过** | `MAX_ATTEMPTS_PER_TASK=2`、`MAX_TOTAL_EXECUTIONS=12`。探针复现：6 任务全部 revise → 恰好 12 次执行、每任务 attempts=2、无第 3 次。无效审核输出零返工由原有测试覆盖 |
| ④ | 能力隔离：localFiles 只给 DeepSeek/Kimi、publicWeb 只给 Gemini、本地数据不经依赖链外发 Gemini；工具原始输出与 Kimi reasoning 不进两窗 | **通过** | `CAPABILITY_ALLOWED_PROVIDERS`（localFiles=[deepseek,kimi]、publicWeb=[gemini]）+ `findTransitiveLocalDeps`→LOCAL_TO_WEB_FORBIDDEN，在 propose 与 dispatch 预检双重拦截。探针复现：publicWeb 返工拿到上游 v2（单条 user 消息含完整材料、`第 2 版`）。工具原始输出仅存内部 toolMessages，`onToolStep` 只发布 `summarize()` 一句话；Kimi reasoning 仅在 meta，`sanitizePlanRun`/`toPublicMessage` 白名单输出 |
| ⑤ | 共用运行槽：群聊跑着不能派发、计划跑着不能群聊，两窗停止都有效，关负责人窗只取消起草 | **通过** | `send`/`continue` 在 activeRun（含 external plan）时返回 BUSY；`acquireExternalRun` 在群聊占用时返回 BUSY。探针复现：主窗 `group:stop({runId})` 取消在途计划、剩余任务标 cancelled、槽释放后群聊立即恢复。关负责人窗只 `stopDraft`（原有集成覆盖「计划继续+重开恢复」）；两窗停止均经 `groupChat.stop` 同一 runId |
| ⑥ | agent-tools.js 抽取后单聊读文件、审计日志、6 轮上限与之前一致 | **通过** | main.js 单聊循环保留 6 轮（回退重发 +1）、`runTool` 审计写 logs/audit.jsonl、`toolResultJson` 20000 预算、kimiSessions 前缀匹配未变。集成「一直调工具→6 轮封顶」「Kimi 连续两轮回灌」通过 |
| ⑦ | providers/openai.js 的 CODEX_BIN 不存在 → CLI_NOT_FOUND 修复是否正确 | **通过** | `loginStatus`/`getCliAvailability`/`chatCli` 三处 ENOENT 均归一为 CLI_NOT_FOUND；原有单测以 `CODEX_BIN='/nonexistent/codex-bin'` 隔离验证 |
| ⑧ | leader.html 全用文本节点渲染、IPC 校验 sender | **通过** | leader.html 全部 `textContent`/`createElement`，无 innerHTML/insertAdjacentHTML；index.html 同样无 innerHTML。所有 `leader:*`/`group:*` handler 经 `isLeaderWindowSender`/`isMainWindowSender`（sender===对应 webContents）+ mainFrame 校验 |

## 二、确认并修复的 bug（IPC 边界输入校验，leader.js）

### Bug：非法 providerId 永久污染 selectedLeaderProvider，锁死后续缺省起草/派发

- **复现**：`propose({text, providerId:'bogus'})` 或 `dispatch({..., providerId:'bogus'})` 返回 `INVALID_LEADER_PROVIDER`（正确拒绝），但 `selectedLeaderProvider` 被无条件赋值为 `'bogus'` 并持久化。此后所有**不带 providerId** 的缺省 propose/dispatch 都取到 `'bogus'` → 持续 `INVALID_LEADER_PROVIDER`，直到显式选一个合法模型才恢复。探针确认：污染后缺省起草 `ok=false`、缺省重派 `ok=false`。
- **根因**：propose（leader.js:1296）与 dispatch（leader.js:2227）在 `resolveLeaderRuntime` 校验**之前**就 `if (payload.providerId) selectedLeaderProvider = payload.providerId`，未校验取值合法性。IPC handler 透传 payload，providerId 是系统边界输入，非法值不应进入持久状态。
- **影响范围**：运行槽释放与 `draft.dispatched` 复位本身正确（探针确认 dispatch 失败后 `getActiveRun()===null`、`dispatched===false`，**无槽泄漏**）；问题仅在持久选择状态被坏输入 corrupt。正常 UI（leader.html select 只发合法值）不触发，仅 crafted/异常 IPC payload 可达。
- **修复**：新增 `isValidLeaderSelection(id) = id==='auto' || providerOrder.includes(id)`；propose/dispatch 仅当取值合法时才持久化到 `selectedLeaderProvider`。非法值仍由 `resolveLeaderRuntime` 正常拒绝，但不再污染状态。修复后探针：污染尝试后 `selectedLeaderProvider` 保持 `'auto'`，缺省起草/重派均恢复 `ok=true`；合法显式选择（如 deepseek）仍正常持久化。

### 回归测试（test/leader.js 新增 1 条）

`负责人：非法 providerId 不污染 selectedLeaderProvider，缺省起草/派发不被锁死（R3-F 回归）`——断言：非法 propose 拒绝且选择状态保持 auto；随后缺省 propose 成功；非法 dispatch 拒绝且运行槽释放、dispatched 复位、选择状态不变；缺省重派成功并完成；合法显式选择仍持久化。

## 三、改动文件清单

| 文件 | 改动 |
|---|---|
| `leader.js` | 修复上述 bug：新增 `isValidLeaderSelection`；propose/dispatch 持久化 `selectedLeaderProvider` 前加合法性守卫。其余逻辑（草案/派发/执行/审查/返工/汇总/回退/取消/事件）未动 |
| `test/leader.js` | 新增 1 条回归测试（13 → 14 组负责人单测） |

未触碰 leader.html、leader-preload.js、agent-tools.js、main.js、preload.js、index.html、group-chat.js、config.json、providers/openai.js、providers/deepseek.js、test/unit.js、test/integration.js（复核确认无需改动）。未触碰他人任务行。

## 四、测试验证结果

执行环境：Node v24.22.1，Electron 45.3.2（darwin arm64）。全部用假服务/内存注入/测试 key，未读写 `.env`。

| 命令 | 结果 | 详情 |
|---|---|---|
| `npm test` | **通过（退出码 0）** | **58 passed, 0 failed**：原有 57 项全部通过，新增 1 项 R3-F 回归通过 |
| `npm run test:integration` | **通过（退出码 0）** | **20 passed, 0 failed**：11 项单聊 + 5 项群聊 + 4 项负责人两窗 Electron 集成全部通过，无回归 |

修复前基线为 57/57 + 20/20（bug 在原有测试未覆盖的 IPC 边界，探针先行复现后再修）。另跑 8 个边界探针脚本（预检中停止、运行中回退一次、12 次执行上限、晚到草案丢弃、审查中停止、publicWeb 返工版本、主窗停计划、手动模型不切换）全部通过。

## 五、交接备注（给 R3-D 真机测试）

- 八个重点全部通过；唯一修复是 IPC 边界 providerId 校验，正常 UI 流程不触发，真机测试无需特别构造。
- 两处**非 bug 的观察**（未改，供验收参考）：① `executePlanRun` 的 finally 向群聊 run-end 报 `status='complete'`（即使 run.status='failed'），但两窗渲染都消费 `ev.planRun.status`（真实值），`ev.status` 字段不参与显示，无用户可见影响；② `validateFinalReviewJson` 对超长 reason 截断而非拒绝（首轮审核是拒绝），属宽松但有界处理，不泄露、不崩溃。两者均不构成确认 bug，按「只修确认的 bug」原则未动。
- 真机测试建议重点走：流中停止 + 立即重发、计划运行中关/开负责人窗、GPT CLI 未登录时自动回退 DeepSeek Pro 的全链路汇总一致性。