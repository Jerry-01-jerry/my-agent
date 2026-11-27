# R8-A4 交付（Qoder）

- 身份：Qoder（Qwen4-Max，高）。任务行：tasks/BOARD.md R8-A4，按 docs/worker-scorecard.md 第四节五个子任务。
- 日期：2026-11-25。
- **本行零真实调用**（无 RUN_BAKEOFF / RUN_REAL_*，全部假适配器 / 假 CLI / 本地 HTTP 假服务）；**零 .env 读取**；**workers/codex.js 零改动**。

## 测试结果

- `npm test`：**181 passed, 0 failed**（基线 168 → 新增 R8A4-1…13 共 13 条）。
- `npm run test:integration`：**39 passed, 0 failed, 6 skipped**（跳过项均为 RUN_REAL_* 门禁，本行未设）。

## 改动文件

| 文件 | 改动 |
| --- | --- |
| project/run.js | ① 复核池新顺序 + 豆包入池（rawOrder / computeReviewerStatus / sanitizeDraft / 各处文案）；② `computeReviewTimeoutMs` 按输入长度放宽超时 + 硬上限，复核调用传 `timeoutMs`；⑤ `REVIEWER_POOL_IDS`、validateRoundPlan 规范化 `reviewer` 字段、runIndependentReview 接受 `reviewerPreference` 置顶候选、computeReviewerStatus 校验就绪/异厂/额度并出 `preference` + 确认卡留痕、proposeProject/refreshDraftReviewerStatus/planNextRound/执行环全链路接线 |
| workers/cli-review-common.js | ③ 新增 `killCliProcGroup`（语义同 openai.killProcAndWait，但定时器全部 ref'd），probe finish 与 review finalize 改用它；不再 import killProcAndWait |
| workers/qoder.js | ③ getQoderAvailability finish 改用 `killCliProcGroup` |
| workers/copilot.js | ④ 探测默认上限 6s → 20s（`COPILOT_PROBE_TIMEOUT_MS`），仅 `available === null` 时补探一次 |
| workers/codebuddy.js | **零改动**（mtime 早于本行）：复核已走 runCliReviewProcess 且透传 options.timeoutMs（codebuddy.js:218/244），② 的新上限由 run.js 传入即生效 |
| providers/doubao.js | ① 按 deepseek.js 模式**仅新增** getProjectConfig / getProjectAvailability / projectChat（hostConfig || process.env，**绝不 .env 兜底**；buildBody thinking disabled、纯文本无工具）；chat() 零改动。Muse 11-25 15:41 批准（BOARD 行内已列） |
| providers/index.js | ① loadHostReviewerConfig 新增 doubao 注入块（DOUBAO_API_KEY/BASE_URL/MODEL，仅 envMod.get，不污染 process.env）。Muse 会话内批准「允许最小 additions」 |
| skills/leader/SKILL.md | ① §2 复核链更新为全八家；⑤ §4 计划 JSON 顶层可选 `reviewer:{providerId,selectionReason}` 及程序把关说明 |
| leader.html | ① 确认卡三处顺序文案改为 Kimi → Qoder → 豆包 → DeepSeek Pro → CodeBuddy → 智谱 → Kiro → Copilot；⑤ 指定/回退说明经 reviewerNotice 自动上卡 |
| test/round8a4.js（新增）、test/unit.js | 13 条回归 + 注册 |
| test/project.js、test/round7a.js、test/round7c.js、test/round7d.js、test/round7e.js、test/round7g.js | ① 池序变化后的旧顺序断言更新（均为「相关测试」允许范围） |

providers/openai.js 的 killProcAndWait 原样保留（Electron 主进程有常驻事件循环，不受 ③ 影响；且不在允许清单）。

## ① 正式复核池新顺序 + 豆包转正

- 新顺序：**Kimi → Qoder → 豆包 → DeepSeek Pro → CodeBuddy → 智谱 → Kiro → Copilot**。异厂/耗尽切换逻辑不变；Copilot 在 GPT 写手下仍调用前跳过（R7C-B 规则不变）。
- 豆包复用 providers/doubao.js，项目路径新增三函数与 deepseek 模式一致：key 只走 hostConfig 注入或 process.env，**零 .env 兜底**；key 只进 HTTP Bearer 头，不进子进程 env / 日志 / 渲染进程 / 磁盘。
- 回归：R8A4-10（无注入绝不可用、NO_KEY、loadHostReviewerConfig 不污染 process.env、本地假 SSE 服务断言 Bearer/model/thinking disabled/无 tools、仅豆包就绪时可被选中）；R7C-G4 / R7C-T2 / R7D-D4 / R6 / R6-E / R7A P1-5 / R7E-E2 顺序断言全部更新并通过。

## ② C6 长 diff 超时根因 + 按输入放宽

- **根因**：固定上限太短，不是模型慢。bakeoff C6 diffText 7807 字符，DeepSeek Pro 客户端 60031ms / CodeBuddy 90118ms 被宿主固定上限（API 60s / CLI 90s）掐断。
- **先复现**（.zwork/r8a4/repro-timeout.js，假复核器延迟随输入线性增长）：8300 字符 → 延迟 66400/99600ms > 固定上限 → NO_INDEPENDENT_REVIEWER。
- **修复**：`computeReviewTimeoutMs(inputChars, {isCli})` = 基础值（API 60s / CLI 90s）+ 超过 2000 字符部分 × 6ms/字符，硬上限 API 180s / CLI 240s；runIndependentReview 按 sysPrompt+userPrompt 实际长度计算并传 options.timeoutMs（chatCompletions 与 runCliReviewProcess 均已支持该选项）。
- **修后**：同输入上限 97800/127800ms → 复核通过。
- 回归：R8A4-5（数值/单调/封顶）、R8A4-6（根因端到端：修长前撞上限、修后通过；短 diff 上限保持 60s 不放宽）。

## ③ killProcAndWait 永不 resolve（R8-A3 遗留）

- **根因**：子进程 close 后 `await killProcAndWait`，若进程组仍存活（后台孙进程 / EPERM）进入等待分支，其 killTimer/pollTimer/hardTimer **全部 unref**；独立脚本无其他 ref'd 句柄 → 事件循环排空 → 静默 exit 0，promise 永不 resolve。
- **先复现**（.zwork/r8a4/repro-probe.js + fake-qoder-cli.js，无 keepalive 子脚本）：DRIVER_START 后静默 exit=0，无 PROBE_RESOLVED。
- **修复**：workers/cli-review-common.js 新增 `killCliProcGroup(child,{graceMs,maxWaitMs})`——语义与 killProcAndWait 相同（SIGTERM 组 → 宽限 SIGKILL → 50ms 轮询组存活 → hardTimer 兜底 SIGKILL+resolve；早resolve 仅当子进程已退且组已死；组 kill 失败回退 child.kill），但**定时器全部 ref'd**，hardTimer 保证必定 resolve。qoder.js finish、probeAcpLoginStatus、runCliReviewProcess finalize 三处改用。
- **修后**：PROBE_RESOLVED available:true，孙进程被组杀回收。
- 回归：R8A4-1/2/3（三条路径无 keepalive + 后台孙进程均 resolve）、R8A4-4（组永远杀不死也在 maxWaitMs 内 resolve；用桩 process.kill + 假 pid，避免 `kill(-1)` 广播真实进程）。

## ④ Copilot 探测 UNAVAILABLE

- **根因**：默认探测上限 6s < Copilot CLI 冷启动（R7C-F 实测约 12s）→ 超时得 `available:null`，bakeoff 把 null 混同为 UNAVAILABLE。
- **先复现**（.zwork/r8a4/repro-copilot.js，假 CLI 两段响应各 3.2s）：6012ms 返回 null、只 spawn 1 次。
- **修复**：默认上限 20s；仅 `available === null`（不确定）补探一次，明确 true/false 不重试。
- **修后**：同假 CLI available:true（约 13.3s、1 次 spawn）。
- 回归：R8A4-7（6.4s 冷启动判可用）、R8A4-8（首探挂起 null → 补探成功，2 次 spawn）、R8A4-9（AUTH / CLI_NOT_FOUND 只探一次）。

## ⑤ 负责人挑、程序把关（老板 11-25 15:04）

- 计划 JSON 顶层可选 `reviewer:{providerId,selectionReason}`（SKILL.md §4、proposeProject 示例、planNextRound schema 均已写明）。
- validateRoundPlan：trim/小写规范化、缺省理由「负责人指定」；池外（openai 写手 / autoclaw 停用 / gemini 等未接入 / 空）→ `reviewerPreferenceRejected` 留痕，**不炸整份计划**。
- computeReviewerStatus(preference)：校验就绪 / 异厂（Copilot Auto 无法预确认异厂一律拒；CodeBuddy 当前模型 openai 厂拒）/ 额度冷却（quota.getCooldownState.blocked）。通过 → 置顶 guaranteedOrder、activeReviewer=指定者；不通过 → 默认顺序。两种结果都写进 notice 上确认卡（含 selectionReason / 拒绝原因）；池外拒绝另经 sanitizeDraft 追加「无效…回退默认顺序」。
- runIndependentReview(reviewerPreference)：合法指定仅把候选提前，就绪/异厂/额度门禁照常逐个执行；指定者被静态过滤 → `REVIEWER_PREFERENCE_REJECTED` attempt（calls:0）；运行时失败 → 按默认顺序换下一家（attempts 留痕）。未指定 → 行为与原先完全一致。
- 回归：R8A4-11（规范化 + 池外拒绝）、R8A4-12（置顶零前置白调 / 被过滤回退 / 运行时失败回退）、R8A4-13（确认卡：接受置顶+理由上卡；未就绪 / 额度冷却 / 池外 → 回退+卡上说明；未指定默认顺序）。

## 合规与剩余风险

- 零真实调用、零 .env 读取、workers/codex.js 未动；providers/doubao.js 仅新增三函数（chat() 未改）、providers/index.js 仅 doubao 注入块，均经 Muse 批准。
- **剩余风险（不在本行允许文件，未动，建议 Muse 另排）**：
  1. 仍 await 全 unref 的 killProcAndWait：workers/kiro.js:417、workers/dsh.js:266、workers/codex.js:999/1157/1262、project/test-runner.js:581/595/631、providers/quota.js:339。Electron 主进程不受影响；独立脚本复用这些路径仍有静默退出风险（同 ③）。
  2. main.js:1139 无复核可用提示文案未含豆包（「DeepSeek Pro、Kimi 及 CLI/网关复核均未就绪」），main.js 不在允许清单。
- 复现脚本与日志：.zwork/r8a4/（repro-probe.js、repro-timeout.js、repro-copilot.js、fake-qoder-cli.js、unit-run*.log）。