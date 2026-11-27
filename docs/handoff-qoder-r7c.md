# R7C-B 交付说明：Qoder 复核 R7C-A（三个 CLI 复核适配器 + 复核池 + O-A）

> 任务行：`R7C-B`（Qoder，Qwen4-Max，高；依据 `tasks/BOARD.md` 与 `tasks/15-round7c.md`）
> 安全边界确认：未读写 `.env` 及任何登录凭据目录（`~/.codebuddy`、`~/.copilot`、`~/.qoder-cn`、`~/.codex` 等）；未执行登录/登出；未改三个 CLI 的全局配置；`workers/codex.js` 零改动（写手 argv 仍为 permissions profile `project_only`，已 grep 核实）。

---

## 一、实际改动文件（均在 R7C-A 改过的文件清单内）

- `workers/copilot.js`：B1、B2 修复
- `workers/qoder.js`：B3 修复
- `project/run.js`：B4 修复（复核池调用前跳过 + 确认卡复核状态同步）
- `test/round7c.js`：新增 R7C-T6 回归；R7C-T2 用例 3/4/5 按新语义更新
- `test/integration.js`：真实 CLI 用例改为非 GPT 写手路径真实验证 Copilot + 新增 GPT 写手调用前跳过断言
- `docs/handoff-qoder-r7c.md`：本交付文件
- `tasks/BOARD.md`：R7C-B 状态改 `待验收`

## 二、9 项复核结论

| # | 检查项 | 结论 |
|---|---|---|
| ① | 三适配器零工具零 MCP | **发现 3 bug（B1/B2/B3），先复现后修**。Qoder/CodeBuddy 的 `--tools "" --mcp-config '{"mcpServers":{}}' --strict-mcp-config` 与 Copilot 的 `--available-tools __none__ --disable-builtin-mcps + 逐个 --disable-mcp-server + --deny-tool` 参数本身正确（R7C-T1 断言 argv）；但输出侧拒收有漏洞，见下 |
| ② | env 白名单 / 空临时目录 / 超时杀组 | 通过。`buildCliReviewerEnv` 从空环境构造，`FORBIDDEN_ENV_KEY_RE` 拦 key/token/secret/pass/auth/proxy/node_options/ssh_auth_sock/dyld_ 等；R7C-T1 用 8 个合成密钥变量实测子进程 env 零泄露；每次复核全新空临时目录、`finally`（finalize）清理、`detached:true` 进程组 `killProcAndWait`，hang 进程 250ms 超时快速回收 |
| ③ | 写手≠复核厂商 | **发现 1 bug（B4），先复现后修**。CodeBuddy 请求模型厂商预过滤 + 实际回显模型厂商后核验双校验正确；space-bunny 在 argv 构造、reviewChat、下拉、setCodeBuddyModel 四处全禁；Copilot Auto 输出 OpenAI/uncertain/unknown 硬拒收正确。**但 GPT 写手时会先真实白调一次 Copilot 再拒收（实测 1 次浪费调用），已改为调用前跳过** |
| ④ | 复核池顺序与冷却 | 通过。DeepSeek Pro → Kimi → Qoder → CodeBuddy → Copilot 固定顺序；CLI 复核不受群成员表限制；`tryAcquireProbe`/`recordInferenceOutcome` 沿用 quota.js 冷却状态机，三者 `source:'estimated'` 本地今日计数；R7C-T3 实测冷却中的 qoder 被跳过直达 codebuddy |
| ⑤ | 可用性检测无副作用 | 通过。Qoder `status -o json`、CodeBuddy/Copilot ACP `initialize→session/new`（Copilot 另发 `session/close`），零模型推理、`--no-session-persistence` 不写会话；**`codebuddy doctor` 未被调用**（全 workers/ grep 无 doctor）；未装/未登录/未知三态面板显示并自动跳过 |
| ⑥ | 写手资格未开 | 通过。三者仍在 `UNINTEGRATED_WORKERS`，`getExecutor` 返回 null，`validateRoundPlan` 报 `UNINTEGRATED_WORKER`（R7C-T2 用例 6）；`CLI_REVIEWER_CATALOG` 仅 `capabilities:['review']`；workers/codex.js 零改动 |
| ⑦ | O-A 提示与找文件夹 | 通过。仅闲聊空间 + 已有未派发草案 + `isProjectWorkIntent` 命中才出提示；普通闲聊草案无提示（R7C-T5 用例 1）；修订路径不自动扫描；`findFolder` 走 `forceFolderSearch` 直达建议卡，确认前零写入（PROJECT.md 不存在断言）零工人调用；leader.html 按钮真实点击集成通过 |
| ⑧ | 真实调用默认跳过 | 通过。`RUN_REAL_CLI=1` 才跑真实 CLI 用例、`RUN_REAL_CODEX=1` 才跑真实 Codex 用例，默认均 skip |
| ⑨ | 下拉只写 config.json + IPC 校验 | 通过。`setCodeBuddyModel` 仅写 config.json 的 `reviewers.codebuddyModel`（测试模式默认仅内存），不碰 CLI 全局配置；`reviewer:getStatus`（isKnownWindowSender）、`reviewer:setCodeBuddyModel`（isMainWindowSender）、`leader:findFolder`（isLeaderWindowSender + validateScope spaceId/selectionRevision/sessionId）均沿用既有 sender+scope 防重放机制 |

## 三、Bug 清单（先复现后修，每条配回归）

### B1（P1，①）：Copilot MCP 状态缺失/空串被放行
- **复现**：`parseCopilotOutput` 输入 `servers:[{name:'computer-use'}]`（无 status）→ 返回 `ok:true` 采纳。原代码 `s.status && s.status !== 'disabled'` 把「未确认关闭」当成「已关闭」。
- **修复**：`workers/copilot.js` 改为 `!s || s.status !== 'disabled'` 一律视为未关闭 → `TOOLS_UNSUPPORTED` 拒收。
- **回归**：R7C-T6 B1（无 status 与空串两种）。

### B2（P1，①）：Copilot 暴露工具（tool_count>0）不拒收
- **复现**：`session.usage_checkpoint` 带 `tool_count:3, tools:['shell','write','read']` 但无 toolRequests → `ok:true` 采纳。原代码只查 `assistant.message.toolRequests`，不查工具暴露。
- **修复**：`workers/copilot.js` usage_checkpoint 分支增加 `tool_count>0 || tools 非空` → `TOOLS_UNSUPPORTED`。
- **回归**：R7C-T6 B2；`RUN_REAL_CLI=1` 真实 Copilot 输出（tool_count=0）仍通过，证明不误伤。

### B3（P1，①）：Qoder 输出含工具调用不拒收
- **复现**：`parseQoderOutput` 输入 `tool_calls:[{name:'Bash'}]` 且 `permission_denials:[]` → `ok:true` 采纳。原代码只查 permission_denials（被拦截的尝试），不查输出里的工具调用痕迹。
- **修复**：`workers/qoder.js` 增加 `parsed.tool_calls` / `parsed.message.tool_calls` / `parsed.content` 中 `tool_use|function_call|tool_call` 块检测 → `TOOLS_UNSUPPORTED`。
- **回归**：R7C-T6 B3（tool_calls 与 content tool_use 两种）。

### B4（P1，③，任务板点名项）：GPT 写手先白调一次 Copilot 再拒收，浪费额度
- **复现**：独立脚本实测 `writerProviderId:'openai'`、仅 Copilot 可用、Auto 回显 `gpt-5.6-luna/openai` → **真实调用 1 次**后才 `SAME_VENDOR_REVIEWER` 拒收。项目写手恒为 GPT，Auto 实测常选 OpenAI（R7C-A 真机即 gpt-5.6-luna），每次走到 Copilot 都是白调。
- **修复**（两处）：
  1. `project/run.js` `runIndependentReview` 循环内：`cand.vendorUncertain && writerFamily === 'openai'` → **调用前跳过**，记录 `attempts` 条目（`error:'SAME_VENDOR_REVIEWER', calls:0`，detail 说明原因），不取探针票、不调 CLI。非 GPT 写手保留「调用后按实际输出模型硬核验」的条件采纳路径（15-round7c.md「除非本次输出里能确认实际模型不是 OpenAI」对非 GPT 写手仍有效；GPT 写手按 R7C-B 任务板「调用前跳过」口径执行）。
  2. `project/run.js` `computeReviewerStatus`：Copilot 不再计入确认卡 `available`/`activeReviewer`/`conditionalOnly`（恒 false），仅 Copilot 就绪时实算「独立复核不可用」并附注「Copilot CLI 已就绪但不纳入（写手为 GPT，Auto 无法在调用前确认异厂）」——否则确认卡显示可用、派发后却必暂停，口径不一致。
- **回归**：R7C-T6 B4a（GPT 写手 0 次调用 + attempts calls:0）、B4b（deepseek 写手 Copilot anthropic 真实采纳，保留条件路径）、B4c（确认卡仅 Copilot 就绪 → available:false / activeReviewer:null / 文案明示）；R7C-T2 用例 3 增加「callOrder 不含 copilot」断言；真实 CLI 集成增加 GPT 写手 0 调用断言。

## 四、测试结果

- `npm test`：**123 passed, 0 failed**（新增 R7C-T6；修复前 R7C-T6 失败复现 B1，独立脚本复现 B2/B3/B4a）。
- `npm run test:integration`：**36 passed, 0 failed, 2 skipped**（RUN_REAL_CODEX / RUN_REAL_CLI 默认跳过）。
- `RUN_REAL_CLI=1 npm run test:integration`：**37 passed, 0 failed, 1 skipped**——真实 Qoder（Qwen4-Max）、CodeBuddy（hy4std）、Copilot Auto（非 GPT 写手路径）复核全过；B1/B2 新拒收逻辑对真实输出零误伤；GPT 写手路径真实 0 调用。
- 测后 `pgrep` 核查：无测试残留进程（仅 ChatGPT 桌面应用自身后台进程，与本应用无关）。

## 五、观察与剩余风险（不修，交 Muse 定夺）

- **O1**：`discoverCopilotMcpNames` 用 `spawnSync`（timeout 2500ms）在主进程同步执行 `copilot mcp list`，每次 Copilot 复核最多阻塞事件循环 2.5 秒。当前 GPT 写手调用前跳过 Copilot，实际不影响；未来开放非 GPT 写手时建议改异步。
- **O2**：Qoder `modelUsage` 键名若无法推断厂商会兜底标 alibaba（请求模型显式 `-m Qwen4-Max`，风险低）；CodeBuddy 同理由请求模型厂商兜底。若 CLI 未来静默路由到未知他厂模型，厂商标签可能失真——后核验只拦「已知同厂/unknown」，不拦「uncertain 兜底」。建议后续要求 CLI 回显可识别模型名否则拒收。
- **O3**：`classifyCliError` 对 `CLI_FAILED` 恒返回 `status:0`（`exitCode === 0 ? 0 : 0` 写法冗余），不影响冷却判定（仅 QUOTA/RATE_LIMIT 进冷却），纯代码整洁问题。
- **语义变更说明**：B4 修复后，Copilot 在 GPT 写手项目运行中永远不会被调用（含确认卡不再计为条件可用）；这是 R7C-B 任务板「调用前跳过」的直接结果。Copilot 复核能力保留给未来非 GPT 写手（R7C-D 第二批 DSH/AutoClaw 接入后可能用到）。