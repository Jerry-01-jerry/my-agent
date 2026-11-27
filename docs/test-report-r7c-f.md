# R7C-F 真机测试报告：第七轮 C 步第二批（Kiro/AutoClaw 面板与确认卡口径 + 零调用证明）

- 执行：AutoClaw（R7C-F 行，依赖 R7C-E=完成）
- 时间：2026-11-24 21:58–22:20（本机）
- 结论：**6 步全跑，面板/确认卡口径与实际一致，AutoClaw/Kiro/Copilot（含 Kiro）全程 0 调用，零新 bug**；两处方法失误如实记录（均不影响零调用证明的有效性）。
- 代码改动：**零**（22:00 之后仅新增 docs/r7cf-assets/ 两张截图；logs/audit.jsonl 为测试夹具追加，R7C-C 已知行为）。

## 步骤 0–1：基线
- 旧实例核对：无 my-agent 实例在跑（唯一 Electron 匹配为 Qoder CN 自带 crashpad，无关）。
- `npm test`：**132 passed, 0 failed**（符合任务板预期 132/132）。
- `npm run test:integration`：**37 passed, 0 failed, 3 skipped**（符合预期 37/37+3 跳过）。

## 步骤 2：左栏「复核 CLI」与「备用写手」面板
截图：docs/r7cf-assets/r7cf-01-panel.png（刷新前口径）。

| 项 | 面板显示 | 判定 |
|---|---|---|
| Kiro CLI | **未安装**（模型 claude-sonnet-4.5（Anthropic），估·今0次） | ✓ 符合（本机未装 kiro-cli，按任务要求不安装） |
| AutoClaw 网关 | **未启用（网关无法关工具）**（tooltip：本机网关 127.0.0.1（智谱；暂不接入：网关无法关工具，token 等同管理员凭据）） | ✓ 符合 R7C-E 修正 |
| Qoder CLI | 已就绪（Qwen4-Max，估·今0次） | ✓ 照旧 |
| CodeBuddy CLI | 已就绪（hy4std，估·今0次） | ✓ 照旧 |
| Copilot CLI | 冷启动「状态未知」+「点刷新重新检测」按钮 | 见下 |
| 备用写手 DSH | **「DSH (未启用)」+「链接失效，已用应用内路径」**（data-dangling-symlink=true，tooltip v0.2.2-rc.5） | ✓ 符合 |

「状态未知 → 点刷新」验证：启动态 Copilot 显示「状态未知」；**第 1 次点击刷新后 6s、再等 15s 仍为「状态未知」；第 2 次点击后 12s 内刷成「已就绪」**，提示按钮消失。最终口径正确（刷新机制有效），但首次刷新响应偏慢，记观察 O-A。

## 步骤 3：合成项目 + 确认卡复核链
- 建 ~/Desktop/r7c2-proj（R6-F 同款：math.js 的 add 故意写成 `a - b`、test.js 2 条断言、package.json test=node test.js），无 .env、无 git；改前基线 `node test.js` exit=1（断言抓住减法）。文件 SHA-256：math.js b641cc07…、test.js 44e00f5c…、package.json c5b1ec26…。
- 负责人窗口经 `__TEST_CHOOSE_FOLDER_HOOK__`（应用自带测试钩子，读 /tmp 选择文件）绑定：徽标「项目目录：/Users/a7c2-proj [非 Git]」（原样为 /Users/a1/Desktop/r7c2-proj），钩子日志留痕。
- #box 输入目标「修好 add 并加 multiply 及测试」→「理解项目并出草稿」48s 出草稿（1 次 GPT read-only 理解调用）。
- **确认卡（步骤 3 核心证据，逐字记录）**：
  - `#proj-reviewer-pill`：**「独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi → Qoder (Qwen4-Max) → CodeBuddy (hy4std)（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）；Copilot CLI 已就绪但不纳入（写手为 GPT，Auto 无法在调用前确认异厂）」**
  - **AutoClaw 不在复核链** ✓（R7C-E 必做修正生效）；**Kiro 不在复核链**（未安装→不在已就绪链，其「未安装」状态由左栏面板明示）✓；**Copilot 明确标注「写手为 GPT 时不纳入」** ✓
  - 其余口径：写入为事后拦截（warn）、「写手读取范围：仅项目目录」（ok，无旧风险行）、「测试隔离：macOS sandbox-exec」（ok）、测试命令 npm test、预算默认 8、计划仅 T1 一个 projectWrite 子任务（无独立复核/测试子任务）、无绑定警告。
  - 与代码口径一致性核对：project/run.js computeReviewerStatus() 中 `autoclawAvail` 为常量 DISABLED（零探测零调用），kiro 不可就绪即不进 guaranteedOrder，copilotReady 也不计入 available——与真机显示一致。

## 步骤 4：项目运行 + 零调用证明
- 预算改 2 轮后点「确认并派发」。
- 运行结果（runId **prun-mwurv14c-b3adcced**，planId pplan-1-mwursj1f-6def00 rev 1）：
  - **1/2 轮 completed**；PROJECT.md「**轮数：1/2（上限 2）**」+「事后快照拦截（permissions profile · 仅项目目录）」。
  - 计划仅 T1（projectWrite，GPT codex-cli，succeeded），无独立复核/测试子任务。
  - 改动：math.js (+6/-2)、test.js (+5/-1)，共 +11/-3；应用外复核代码：add 修复为 a+b、multiply 新增并导出、test.js 6 条断言（负数加法+正/零/负乘法）；`npm test` exit=0。
  - 程序测试：exit=0，隔离 macOS sandbox-exec，428ms。
  - **复核：DeepSeek Pro deepseek-v4-pro，verdict=pass（与写手不同家），恰 1 次**；writerSandbox={mode:permissions_profile, profileName:project_only, restrictedRead:true}。
  - 用量：输入 55571 / 输出 489 / 调用数 2（写手+复核）/ 耗时 53.2s；五段式总结 759 字符。
- **零调用证明（AutoClaw、Kiro、Copilot，另加 Kiro）**：
  1. **fetch tap 全程覆盖**（tap 于 22:05:30 注入主进程，早于派发 22:09:50）：全程仅 5 条——2 条余额 GET（api.deepseek.com/user/balance、api.moonshot.cn/v1/users/me/balance，均派发前面板刷新触发）、**1 条复核 POST api.deepseek.com/chat/completions model=deepseek-v4-pro（22:11:03）**、2 条 Notion（GET databases + POST pages）。**127.0.0.1:18789 请求 0 条**；moonshot 仅余额 GET（Kimi 聊天/复核 0）；qoder/codebuddy/copilot/kiro/autoclaw/openclaw 相关主机 0 条。
  2. **quota.json dailyCalls（根目录 quota.json）**：deepseek=1、openai=2（草稿理解+写手）、**kimi=0、qoder=0、codebuddy=0、kiro=0、autoclaw=0、copilot=0**（另 gemini=0、doubao=0）。删前取证无真实 key 形态（ntn_/sk- 命中 0）。
  3. **应用日志**：0 行包含 kiro/copilot/qoder/codebuddy/autoclaw/openclaw——运行期无任何 CLI 复核者进程被尝试拉起。
  4. **进程采样窗口**（22:11:33–22:14:14，0.35s 间隔，覆盖复核与 Notion 阶段）：仅 ChatGPT.app 自带 codex-code-mode-host（测前基线已登记），**无 qoderclicn/codebuddy/copilot/kiro 进程**；采到的 env 名单无任何 API key 形态变量名。
  5. 测前 18789 端口无监听（lsof）。

## 步骤 5：Notion
- 运行结果面板显示**「已记入 Notion」**（notionLog.status=logged）；fetch 取证 GET /v1/databases/421b7cb9…（1 次）+ POST /v1/pages（1 次）。
- **运行 ID：prun-mwurv14c-b3adcced**，留 Muse 在「my-agent 工作日志」核对（该行不删）。

## 步骤 6：清理 + 终跑
- 清理：删除 ~/Desktop/r7c2-proj、应用数据 spaces/（含本轮测试群 spc-mwurr2f1-f276478a 与 casual）、根目录 quota.json、本轮备份快照 backups/4b8c3c5690b8726d；backups 只留 R6 两个旧快照（60264328b4bc84bd、6cb55957c0500781）= 测前状态。删前零 key 取证见上。
- 应用退出复核：osascript quit 无效（见失误②），kill -TERM 主进程正常退出；退出后 spaces/ 与 quota.json **未被回写**，二次确认不存在。
- 残留进程：无采样器、无 qoderclicn/codebuddy/copilot/kiro、无 my-agent/Electron 进程。
- 终跑：`npm test` **132/132**、`npm run test:integration` **37/37+3 跳过**，与基线一致，**代码零改动**。

## 方法失误（如实记录）
- ① 采样器第一次用前台 exec 内 `&` 启动：exec 调用 60s 超时回收时采样器被连带杀掉（R7C-C O-3 同款坑）；重启后用 background:true 正确，但 v2 脚本以 `: >` 截断初始化日志，把 v1 可能采到的写手窗口（约 22:09:50–22:10:45）样本清掉。**本轮写手进程 env 名证据缺失**：零 key 结论由同代码路径的 R7B-C（9 名 0 key）/R7-H 实证 + 本轮 writerSandbox=permissions_profile 运行状态佐证；**AutoClaw/Kiro/Copilot 零调用的证明不受影响**（fetch tap 全程覆盖 + dailyCalls + 日志零关键词三路独立证据）。下轮方法：采样器只准 background:true；重启续采时用追加模式不截断。
- ② `osascript quit app "my-agent"` 对 `npm start`（electron .）启动的实例无效（进程名是 Electron，非 my-agent），导致删数据目录时应用仍在运行；kill -TERM 主进程退出后复查未回写、二次清理确认干净。下轮直接对 Electron 主 pid TERM。

## 观察
- **O-A（暂不修，交 Muse）**：Copilot 冷启动「状态未知」后，第 1 次点「点刷新重新检测」21s 内未就绪，需第 2 次点击才在 12s 内刷成「已就绪」。最终口径正确、恢复机制有效，但首刷探测（ACP 握手）耗时偏长，与 R7C-C O-1 修复后「草稿阶段实算同步刷新面板」并存时，冷启动首刷仍可能慢。
- 确认卡复核链只列「已就绪」者：Kiro 以「不在链中」表达跳过，其未安装状态在左栏面板明示——与 computeReviewerStatus 设计一致，口径与实际一致。

## 真实调用清单
- GPT codex：2 个进程（草稿理解 read-only 1 + 项目写手 1）。
- DeepSeek：余额 GET 1（面板刷新）+ 复核 POST 1（deepseek-v4-pro）。
- Kimi：余额 GET 1（面板刷新），聊天/复核 **0**。
- Qoder/CodeBuddy/Copilot/Kiro CLI 复核：**0**（含可用性探测外的任何调用；探测类 status/ACP 进程在派发前草稿阶段发生，属设计内）。
- AutoClaw 网关（127.0.0.1:18789）：**0 请求**。
- Notion：2 请求（GET databases + POST pages）。
- 余额参考：DeepSeek ¥12.6、Kimi ¥9.43、Codex 5h 0%/周 15%（运行后 quota.json 快照，已随清理删除）。
