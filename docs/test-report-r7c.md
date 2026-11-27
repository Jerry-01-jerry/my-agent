# R7C-C 真机测试报告：三家 CLI 复核者接入 + O-A 提示（第七轮 C 步）

- 任务行：`R7C-C`（AutoClaw，Auto 最高思考强度；依据 tasks/BOARD.md，规则同 R7B-C；不改代码）
- 执行时间：2026-11-24 19:38–19:54（本机 macOS，my-agent 真机 `npm start -- --remote-debugging-port=9222 --inspect=9229`）
- **结论：7 步全跑、全部通过、未发现新 bug（无 P 级问题）**；3 条观察（O-1～O-3）与 1 条方法失误如实记录，交 Muse 定夺。
- 截图：[r7c-01 闲聊草案](r7c-assets/r7c-01-chat-draft.png)、[r7c-02 O-A 提示条](r7c-assets/r7c-02-oa-hint.png)、[r7c-03 建议卡](r7c-assets/r7c-03-suggestion.png)、[r7c-04 确认卡](r7c-assets/r7c-04-confirm-card.png)、[r7c-05 运行结果](r7c-assets/r7c-05-run-result.png)、[r7c-06 额度面板](r7c-assets/r7c-06-panel.png)、[r7c-07 刷新后面板](r7c-assets/r7c-07-panel-after-recheck.png)

## 一、方法与取证手段

- CDP 连 `index.html`（主窗）+ `leader.html`（负责人窗）两个 page target，全部真实 UI 事件驱动（填 `#box`、点 `#propose-btn` / `#revision-find-folder-btn` / 备选「用这个」/ `#dispatch-btn` / 下拉 change）。
- 主进程 Node inspector（9229）注入两层东西，不改代码：
  1. **fetch tap**：包 `globalThis.fetch` 记 URL+method+body 里的 model 字段（不记 headers，不落 key）；
  2. 应用自带测试钩子 `__TEST_CHOOSE_FOLDER_HOOK__` / `__TEST_CONFIRM_DIALOG_HOOK__`（本次全程未触发原生目录框/确认框——绑定走建议卡路径，钩子仅注入备用）。
- 进程采样：`ps -axww -o pid,ppid,etime,command` 每 0.4s 过滤 codex/sandbox-exec/qoderclicn/codebuddy/copilot（排除 ChatGPT.app 自带组件、Qoder CN/WorkBuddy/DeepSeek Harness 桌面应用）。**失误**：第一段采样器 19:43 用前台调用里 `nohup … &` 启动，随会话回收被杀，只留下 19:43:xx 几条；19:50:24 用 background:true 重启后覆盖到收尾。**运行窗口（约 19:46:49–19:47:05）没有进程采样覆盖**，用以下补偿证据支撑复核归属结论（见 O-3）。
- 逐字节对比与 token 数字：输出通道会把 `token=<数字>` 显示为 `[redacted]`（伪影），本轮一律在页面内用 `crypto.subtle` 算 SHA-256、或对数字逐位插空格后取回。

## 二、步骤逐条结果

### 步骤 1：旧实例检查 + 基线 ✅
- 无旧实例（pgrep 只有无关的 Qoder CN / WorkBuddy / DeepSeek Harness 桌面应用，无需 ⌘Q）。
- 基线：`npm test` **123 passed, 0 failed**；`npm run test:integration` **36 passed, 0 failed, 2 skipped**（RUN_REAL_CLI / RUN_REAL_CODEX 默认跳过）——与任务板 R7C-B 交付数字一致。
- `spaces/`、`quota.json` 测前不存在（R7B-C 清理后的状态），无需备份。

### 步骤 2：合成项目 ✅
- 建 `~/Desktop/r7c-proj`：`math.js` 的 add 写成 `a - b`、`test.js` 两条加法断言、`package.json` test 脚本 `node test.js`；无 .env、无 git。测前文件哈希已记录（e09086e6…/421738f1…/a39bec2d…），应用外 `node test.js` 基线 **exit=1**（add(1,2)=-1 断言失败）。

### 步骤 3：确认卡三家 CLI 复核状态 ✅（核心验收项）
路径：闲聊负责人窗 → O-A 提示条（见步骤 6）→「找文件夹」→ 建议卡 → 备选第一条「用这个」→ 自动建群 spc-mwumnupu-af4abc3e + 出项目草稿。确认卡四徽标（[r7c-04](r7c-assets/r7c-04-confirm-card.png)）：

| 徽标 | 实测文案 |
|---|---|
| 写入方式 | `写入为事后拦截` |
| 写手范围 | `写手读取范围：仅项目目录`（permissions profile 生效，无旧风险行） |
| 隔离 | `测试隔离：macOS sandbox-exec` |
| **独立复核** | `独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi → Qoder (Qwen4-Max) → CodeBuddy (hy4std)（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）；Copilot CLI 已就绪但不纳入（写手为 GPT，Auto 无法在调用前确认异厂）` |

- 三家真实可用性：Qoder/CodeBuddy 以「就绪」进入复核链、Copilot 明确标注「已就绪但不纳入」——文案与 project/run.js `computeReviewerStatus` 设计逐字一致。
- 计划：仅 T1 一个写手子任务（GPT · 项目本地写代码），**无独立复核/测试子任务**（O2 口径生效）；测试命令自动识别 `npm test`；验收 A1/A2/A3 三条。
- 绑定后 PROJECT.md 草稿落盘（状态：草稿；写入拦截模式：事后快照拦截 permissions profile · 仅项目目录）。

### 步骤 4：项目运行 ✅
- `#proj-max-rounds` 设 2（页面默认 8，派发前重设），点「确认并派发」→ **1/2 轮已完成**（[r7c-05](r7c-assets/r7c-05-run-result.png)）。
- 结果：math.js 改回 `a + b` 并新增 multiply、test.js 保留 2 条加法断言 + 新增 3 条乘法断言（+11/-3）；应用外 `npm test` **exit=0**。
- 复核归属：**DeepSeek Pro（deepseek-v4-pro）接单，verdict=pass，异厂校验通过**（轮次面板：`测试通过 (exit=0)｜独立复核(deepseek)：通过`）。Kimi/Qoder/CodeBuddy/Copilot **均未被调用**——池序 DeepSeek Pro 首位接单即止（R7C-T2 设计），Copilot 即使到达也会因 GPT 写手调用前跳过（R7C-B B4）。
- 证据链：① fetch tap 全程唯一复核 HTTP = `POST api.deepseek.com/chat/completions model=deepseek-v4-pro` 恰 1 次，零 Kimi；② 应用侧 `quota.json` dailyCalls：deepseek=1、openai=5（负责人理解 4 + 写手 1）、**kimi/gemini/doubao/qoder/codebuddy/copilot 全部 0**；③ 进程采样全程 0 条 qoderclicn/codebuddy/copilot 业务进程（运行窗口无覆盖，见 O-3）。
- 用量（第 1 轮）：输入 token 70699 ｜ 输出 539 ｜ 调用数 2（写手+复核）｜ 耗时 49029ms ｜ 提供商 openai、deepseek；零 deepseek-flash（计划无复核/测试子任务，R7-F O2 口径保持）。
- PROJECT.md 终态：状态 completed、`轮数：1/2（上限 2）`、A1–A3 勾选、`复核：通过 (deepseek)`。
- 五段式总结：负责人窗 `#leader-log` 与主窗群聊 `#group-log` 同段 **754 字符，SHA-256 均为 e71decf221f493d083c93fa87ad04e2c35163d4b1cc8cad99fc4728084e7d9f8（逐字节一致）**。
- Notion：总结末行「已记入 Notion」；fetch tap 取证 `GET /v1/databases/421b7cb90d8c813e8551e09f6840d98c` + `POST /v1/pages` 各 1 次；**运行 ID prun-mwumplfj-f796b6ec** 留 Muse 核对（按任务要求未动 Notion 那行）。

### 步骤 5：额度面板 + CodeBuddy 模型下拉 ✅（含 1 条观察）
- 左栏「复核 CLI」区（[r7c-06](r7c-assets/r7c-06-panel.png)）：`Qoder 已就绪 估·今0次`、`CodeBuddy 已就绪 估·今0次`、`Copilot 状态未知 估·今0次`；主区余额/用量 DeepSeek ¥13.44（运行后）、Kimi ¥9.433、Codex 5h 5%/周 14%（quota.json 同值）。
- **强制刷新后三家全部「已就绪」**（[r7c-07](r7c-assets/r7c-07-panel-after-recheck.png)），且刷新过程的可用性检测进程被采样器抓到：`qoderclicn status -o json`、`codebuddy --acp --no-session-persistence --strict-mcp-config --mcp-config {"mcpServers":{}}`、`copilot --acp --stdio … --disable-mcp-server computer-use …`，父进程均为应用主进程——无副作用检测真实在跑、参数与 R7C-A 设计一致。下拉内 15 个 CodeBuddy 模型（含倍率）。
- CodeBuddy 下拉改 `glm-5.3`：my-agent `config.json` 仅 `reviewers.codebuddyModel` 变为 glm-5.3；`~/.codebuddy` 14 个文件逐一 stat（mtime+size）**改前/改后/恢复后三份完全一致**。改回 `hy4std` 恢复原值。全程未读任何 CLI 配置/凭据内容（只取路径+mtime+size）。

### 步骤 6：R7B-C O-A ✅
1. 负责人窗（casual）发「今天天气怎么样」→ 普通草案 plan-1-mwumk565-d3736817 rev 1（查询今日天气，1 子任务，未派发零工人调用），**`#revision-project-hint` 隐藏**（[r7c-01](r7c-assets/r7c-01-chat-draft.png)）——普通闲聊草案不出提示 ✓。
2. 草稿未派发时再发「帮我修好桌面上那个计算器项目的 add，再加一个 multiply 及测试」→ 走修订路径 rev 2，**提示条出现且文案逐字等于设计值**：`这像是一个项目任务；要换到项目文件夹执行，请先重置负责人或点『找文件夹』`（[r7c-02](r7c-assets/r7c-02-oa-hint.png)）✓。
3. 点「找文件夹」→ 直达建议卡：`已只读扫描 61 个候选目录（未读文件内容；确认前零写入、零工人调用）`（[r7c-03](r7c-assets/r7c-03-suggestion.png)）；确认前核查：r7c-proj 三文件哈希不变、无 PROJECT.md、无复核/Notion HTTP（fetch 日志该窗口零条目）、无工人写入——零写入零工人 ✓。
4. 建议卡观察（见 O-2）：首推 `~/Desktop/math-lab`，r7c-proj 在备选第一条；点备选「用这个」正常建群出草稿。

### 步骤 7：清理 + 终跑 ✅
- 应用 TERM 优雅退出，无残留 codex/qoderclicn/codebuddy/copilot/sandbox-exec 进程（ChatGPT.app 自带组件除外）；采样器停止。
- 删 `~/Desktop/r7c-proj`；应用数据恢复测前：`spaces/` 与 `quota.json` 测前不存在→已删除（删前 grep 密钥模式零匹配行、quota.json 权限 0600）；backups 移除本轮 `531c9c83b08f3493`，保留 R6 两个旧快照。Notion 未动。
- 终跑：`npm test` **123/123**；`npm run test:integration` **36/36 + 2 skipped**——与基线一致。
- 代码零改动核对：以测前参照文件 `-newer` 扫描，排除 node_modules/.zwork/docs/tasks/.env* 后仅 `config.json`（应用经下拉写 codebuddyModel，已恢复 hy4std 原值；仅 JSON 格式由紧凑变展开）与 `logs/audit.jsonl`（应用与测试夹具的追加式审计日志，属应用数据，保留）。

## 三、三家 CLI 复核结论与口径一致性

| 项 | 结论 |
|---|---|
| Qoder（qoderclicn 1.1.96） | 面板「已就绪」+ 确认卡进入复核链；真实可用（检测进程 `status -o json` 被抓到）；本轮 0 次复核调用（池序未到达） |
| CodeBuddy（2.186.0） | 同上（检测走 ACP 握手）；下拉只写 config.json、`~/.codebuddy` 零改动已实测 |
| Copilot（1.0.114） | 确认卡「已就绪但不纳入（写手为 GPT…）」；全程 **0 调用**（dailyCalls=0 + 无进程 + fetch 无）；面板冷启动曾显示「状态未知」，强制刷新后「已就绪」（O-1） |
| 实际接单 | DeepSeek Pro deepseek-v4-pro（1 次，pass，异厂） |
| 确认卡口径 vs 实际 | **一致**：卡上「DeepSeek Pro → Kimi → Qoder → CodeBuddy 均已就绪」与实际「首位 DeepSeek Pro 接单、其余按池序未到达」相符；Copilot 不纳入与 0 调用相符。唯一瑕疵是面板与确认卡对 Copilot 的瞬时状态不同步（O-1，刷新后一致） |

## 四、观察（不修，交 Muse 定夺）

- **O-1 面板 Copilot 冷启动「状态未知」与确认卡「已就绪」瞬时不同步**：19:42 启动时 Copilot ACP 握手超时被记 unknown（R7C-A 设计：超时标 unknown 不报错），19:45 出草稿时 `checkAvail` 实测已就绪，19:50 手动刷新后面板才变「已就绪」。展示层暂态不一致，不影响正确性（Copilot 恒被排除、0 调用）；可考虑面板状态旁标注「检测中/可刷新」，或草稿阶段实算后同步推送面板。
- **O-2 建议卡首推 `~/Desktop/math-lab` 而非 r7c-proj**：扫描只读目录名与特征（不读内容），math-lab 目录名与「算术」关键词强匹配（含 *.py）而 r7c-proj 无关键词；r7c-proj 以「近期有修改且包含 package.json，可能是待修复的 JavaScript 项目」排备选第一。老板说「桌面上那个计算器项目」时，首推可能落到名字更贴关键词的无关目录——建议卡展示理由+备选可纠正，是否调高「近期修改+package.json」权重由 Muse 决定。
- **O-3 进程采样覆盖缺口（方法失误，如实记录）**：第一段采样器 19:43 以 `cd … && nohup … &` 在前台 exec 里启动，会话回收连子进程一起杀掉，仅覆盖 19:43:xx；**运行窗口（19:46:49–19:47:05）无 ps 覆盖**。复核归属结论由三路补偿证据支撑：fetch tap 全程唯一复核 POST=deepseek-v4-pro 恰 1 次；应用侧 dailyCalls deepseek=1 / kimi=qoder=codebuddy=copilot=0；复核池设计+R7C-T2/T6 单测。19:50 重启（background:true）后采样正常，抓到三家可用性检测进程。教训：长驻采样必须 exec background:true。
- 另记：`~/.copilot/config.json` mtime 在 19:51:42（强制刷新检测窗口）变化，大小 452 字节不变——copilot CLI 自身在任何调用（含我 19:37 的 `--version` 探测，同样模式）都会自触碰该文件；应用代码不写它（R7C-B ⑨ 断言只写 my-agent config.json）。未读内容（凭据文件），按 size 不变+代码断言判定非应用写入，仅报备。

## 五、真实调用清单

- GPT codex CLI 5 次（openai dailyCalls=5：闲聊草案、修订、建议卡、项目草稿理解 + 写手 1）；写手为 permissions profile（argv 事后快照拦截口径，未单抓 env——本轮任务不含该项）。
- DeepSeek API：复核 chat/completions 1 次（deepseek-v4-pro）+ 余额 GET 2 次；零 flash。
- Kimi API：0 调用（余额 GET 2 次）；Gemini/豆包：0。
- Notion：GET databases + POST pages 各 1 次，写入成功。
- 三家 CLI 复核：0 次复核调用；可用性检测（status/ACP）各若干次，无模型推理。
- Kimi 全程零真实调用（≥25s 间隔约束未触发）。

## 六、方法踩坑（供下轮）

1. exec 前台调用里 `cd dir && nohup … &` 会把整条链（含 cd）放进后台子 shell，主 shell 仍在原目录；长驻采样器必须用 exec `background:true`。
2. ps.log 时间戳用 `toISOString()`（UTC），按本地窗口过滤要 +8h 换算。
3. 输出通道 token 伪影的两种绕法：页面内 `crypto.subtle.digest` 算哈希取回（逐字节对比）、数字逐位插空格取回（读数）。
4. 终跑测试的夹具会往 `logs/audit.jsonl` 追加（临时目录 my-agent-r7a-spaces-*），看到「应用退出后仍有写入」先对照测试时间线，别误判为并发实例。
