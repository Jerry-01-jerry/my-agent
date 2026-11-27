# R7C-E 交付：Qoder 复核 R7C-D + AutoClaw 移出复核池（Muse 裁定 11-24 21:20）

- 谁：Qoder（Qwen4-Max，推理 高）
- 行：R7C-E（依赖 R7C-D，已 完成）
- 日期：2026-11-24
- 范围：复核 R7C-D 全部改动（docs/handoff-r7c-d.md 列出的文件），先复现再修、每个 bug 配回归；必做修正：按 tasks/15-round7c.md「Muse 裁定（11-24 21:20）」把 AutoClaw 移出复核池。

## 一、实际改动文件

| 文件 | 改动 |
|---|---|
| workers/kiro.js | B1：buildKiroReviewArgv 强制固定模型（非 claude-sonnet-4.5 一律抛错，argv 恒用 DEFAULT_MODEL）；parseKiroOutput 去掉厂商 anthropic 硬兜底（有回显模型时按回显推厂商，未知即 uncertain）。B2：工具事件检测先做 `replace(/[^a-z0-9]/g,'')` 归一化，camelCase/带分隔符的 toolUse/toolCall/toolRequest/toolExecution/toolResult/permissionRequest/permissionDenial 等一律拒收 |
| workers/autoclaw.js | 必做修正：新增导出 `REVIEW_ENABLED=false`、`DISABLED_ERROR='REVIEWER_DISABLED'`、`DISABLED_STATUS_TEXT='未启用（网关无法关工具）'`；getAutoClawAvailability 与 reviewChat 入口第一行硬停用守卫——在解析任何配置/发任何请求之前返回，填了 token 也零 HTTP 调用。其余适配器代码按裁定保留（白名单/拒重定向/token 只在主进程等防线不动） |
| project/run.js | rawOrder 移除 autoclaw（池 = DeepSeek Pro → Kimi → Qoder → CodeBuddy → Kiro → Copilot 六家）；computeReviewerStatus 不再探活 AutoClaw，恒 `{available:false, error:'DISABLED', statusText:'未启用（网关无法关工具）'}`；status/sanitizeDraft 的 autoclaw 恒 `ready:false, disabled:true`；确认卡复核链不列 AutoClaw；「CLI/网关复核均未就绪」改「CLI 复核均未就绪」；runIndependentReview 删除 autoclawModel 入参 |
| main.js | buildDefaultCliReviewerList 与测试模式 projectAvailabilityOf 的 autoclaw 条目改为 DISABLED + 未启用文案（复用 workers/autoclaw 导出常量） |
| workers/dsh.js | recommendedReviewerPoolWhenWriter 草案池移除 autoclaw（其余复核结论：不改链接、探活隔离，见 §三） |
| leader.html | 复核链兜底文案改「独立复核：DeepSeek Pro → Kimi → Qoder → CodeBuddy → Kiro → Copilot」，不再出现 AutoClaw |
| index.html | autoclaw tooltip 注明「暂不接入：网关无法关工具，token 等同管理员凭据」；状态兜底链新增 DISABLED → 「未启用（网关无法关工具）」 |
| .env.example | AUTOCLAW_GATEWAY_TOKEN 块注明「暂不使用，请勿填写（Muse 裁定 11-24 21:20）」+ 原因 + 重开条件指引，值保持空 |
| test/round7d.js | D2 重写为「入口硬停用零调用」：fetch 间谍断言填/不填 token、hostConfig/process.env、网关真活着（假 fetch 恒 200）各路径全部 0 请求；保留白名单/厂商纯函数与 token 零泄露断言。D4 改六家池 + autoclaw 永不被调用；删除旧「AutoClaw 厂商拒收」节；O-1 节断言 observed/notice/status 的 DISABLED 口径 |
| test/round7e.js | 新增，5 条回归（见 §四） |
| test/unit.js | 挂载 runRound7eTests |
| test/integration.js | R7C-D 集成用例：mock autoclaw 改 DISABLED；等待面板「未启用（网关无法关工具）」；测试钩子 `__TEST_PROJECT_AVAIL_OVERRIDE__` 故意仍报 autoclaw available:true，验证硬停用不被覆盖；复核链 pill 断言不含 AutoClaw |

未改（复核通过，无需动）：workers/index.js（autoclaw 留在 CATALOG 供面板显示「未启用」）、providers/index.js（getCliReviewerStatus 走适配器入口即得 DISABLED，零 fetch）、providers/quota.js（零调用 → 零计数）、leader.js（仅透传）、workers/codex.js（禁改，零改动）。

## 二、必做修正：AutoClaw 移出复核池（B3）

**先复现**（/tmp 合成 token 脚本，已删）：R7C-D 版本下，填入合成 token 后 getAutoClawAvailability 发出 1 次 HTTP 探活（available:true）、reviewChat 1 次调用 ok:true、runIndependentReview 把 autoclaw 排第 6 并可能采纳其结论——违反 21:20 裁定（网关 /v1/chat/completions 走完整 agent 运行，共享 token 等同网关管理员凭据，tool_choice:none + 拒收 tool_calls 拦不住服务端已发生的工具执行）。

**修复**：三层齐改——
1. 适配器入口硬停用（无 opt-in 旁路）：即使 hostConfig/process.env 里有 token、即使网关正在运行，availability 与 reviewChat 在任何配置解析和 fetch 之前直接返回 DISABLED；
2. 复核池彻底移除 autoclaw（rawOrder、DSH 草案池、确认卡复核链、leader.html 兜底文案）；
3. 展示口径统一「未启用（网关无法关工具）」（main.js 默认列表、run.js status/sanitizeDraft、index.html/leader.html、.env.example「暂不使用，请勿填写」）。

回归：E1（三种配置来源填合成 token 均 0 fetch）、E2（池/确认卡/面板/.env.example/DSH 草案静态与运行断言）、重写的 D2/D4 与集成用例（含「测试钩子谎报 available 也仍停用」）。

## 三、R7C-D 其余复核结论（通过项）

- **dsh.js 不改链接**：lstat/stat 区分悬空符号链接，全程只读，无任何 write/unlink/rename 指向 ~/.local/node-global/bin/dsh；可信 PATH 未命中时回退应用包内路径。✓
- **探活无副作用**：`--version` 探活在空临时目录执行，DSH_HOME 指向临时目录（隔离，不读真实 $DSH_HOME/profiles），env 走零密钥白名单，finally 清理；不调模型、不写会话。✓
- **kiro.js 禁 trust-all**：argv 校验拒 --trust-all-tools/--trust-workspace/--yolo 等，仅放行 `--trust-tools=` 白名单或 read；拒 IDE `kiro` 启动器只认 kiro-cli。✓（模型固定与工具事件两处漏洞见 B1/B2）
- **O-1 面板刷新**：computeReviewerStatus → onReviewerAvailabilityObserved → main.js syncCliReviewerStatusFromObserved → 两窗 'reviewer:update' 广播，链路完整；集成用例真实断言面板从「状态未知」刷新为实算状态。✓
- **复核池异厂规则**：写手≠复核厂商硬校验（请求模型 + 回显模型双核验）、Copilot Auto 在 GPT 写手下调用前跳过（SAME_VENDOR_REVIEWER，0 浪费调用）、厂商 uncertain 拒收，均验证通过。✓

## 四、bug 先复现 → 修 → 回归

| bug | 复现（修前实测） | 修复 | 回归 |
|---|---|---|---|
| B1 Kiro 模型/厂商洗白 | `buildKiroReviewArgv({model:'auto'})` 不抛错；parseKiroOutput 回显 'auto'/'mystery-x' 时 actualVendor 被硬兜底成 'anthropic'，可骗过异厂校验 | argv 层非 claude-sonnet-4.5（大小写不敏感）一律抛错且恒用 DEFAULT_MODEL；有回显模型时按回显推厂商，未知保持 uncertain → 池层 SAME_VENDOR/uncertain 拒收 | E3（拒 auto/gpt-5.6/deepseek-3.2/glm-5.4/claude-opus-4.6，大小写变体归一）、E4（auto/mystery-x → uncertain 池拒收；无回显 → anthropic；deepseek-3.2 → deepseek 拒收） |
| B2 Kiro camelCase 工具事件放行 | `{type:'toolUse'/'toolCall'/'toolRequest'/'permissionRequest'/'toolResult'}` 事件全部 ok=true（原检测只认 snake_case） | 事件类型归一化 `replace(/[^a-z0-9]/g,'')` 后匹配 tooluse/toolcall/toolrequest/toolexecution/toolresult/permissionrequest/permissiondenial 及包含匹配 | E5（camelCase、tool_use_delta、tool-call 等 9 种变体一律拒收） |
| B3 AutoClaw 违反裁定 | 见 §二 | 见 §二 | E1/E2 + 重写 D2/D4 + 集成 |

## 五、观察（不在本行修，交 Muse 定夺）

- O-a：main.js syncCliReviewerStatusFromObserved 的 if/else 两分支广播代码完全相同，冗余可合并（无功能影响）。
- O-b：autoclaw parseValidPort 对非法端口静默回落 DEFAULT_PORT（buildGatewayUrl）；硬停用期间无实际影响，若日后按裁定条件重开需先修。
- O-c：kiro buildKiroReviewArgv 的 extraArgs 理论上可追加第二个 --model 覆盖固定模型；当前 extraArgs 仅内部代码传入（run.js 只传 model），无外部入口，风险受控。

## 六、测试结果（2026-11-24）

- `npm test`：**132 passed, 0 failed**（基线 127 + 新增 E1–E5 共 5 条）。
- `npm run test:integration`：**37 passed, 0 failed, 3 skipped**（真实 CLI/真实 Codex 用例默认跳过，RUN_REAL_CLI=1 / RUN_REAL_CODEX=1 才跑；本行未设，未做真实调用）。

## 七、禁止项自查

- 未读、未写 `.env`；未读任何登录凭证文件；未读 ~/.codex、~/.openclaw、$DSH_HOME/profiles 内容（.env.example 为模板，允许改动）。✓
- workers/codex.js 零改动。✓
- 未修改/删除 dsh 符号链接；未改任何 CLI/应用全局配置。✓
- 未安装 kiro-cli。✓
- 未 codex logout、未加 --yolo/bypass。✓
- 只改 R7C-D 交付文件列出的文件 + 新增 test/round7e.js；复现脚本只用合成 token，已清理。✓