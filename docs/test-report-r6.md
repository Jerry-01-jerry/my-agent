# my-agent 第六轮真机验收报告（任务板 R6-D · AutoClaw 执行）

- **验收时间**：2026-11-23 22:25–22:41
- **执行者**：AutoClaw（任务板 R6-D 行：真机按顺序 10 步，不改代码，失败照实写、不重试刷绿）
- **依据**：`tasks/BOARD.md` R6-D 行、`tasks/12-round6.md`（含 Muse 修正）、`docs/round6-arch.md`、`docs/handoff-r6-b.md`、`docs/handoff-qoder-r6.md`
- **约束遵守**：仓库代码零改动（§五）；未读、未写 my-agent 的 `.env`，未读任何登录凭证文件（`~/.ssh` 只作为路径传给校验函数，未列目录、未读内容）；未运行 `codex logout`；Kimi 真实调用仅 1 次（间隔约束自动满足）；本报告与全部记录无任何真实 key
- **总判定**：10 步全部按顺序真机执行完毕。**步骤 0–4、6–10 通过**；**步骤 5 按任务预设命中 P1**（项目模式独立复核不可用 → `NO_INDEPENDENT_REVIEWER` 暂停，导致多轮循环无法走到「完成」），另有 5 条观察项（§六）

---

## 一、结论总览

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 0 | ⌘Q 完全退出再 npm start | ✅ | 开测前 `ps`/`pgrep` 无任何 my-agent/Electron 进程、9222/9229 空闲（无可退出实例）；22:25:43 `npm start -- --remote-debugging-port=9222 --inspect=9229` 真实启动，主进程 PID 99880 |
| 1 | 一次性项目 r6-test-proj | ✅ | `math.js`（add 写成减法）+ `test.js`（失败 exit 1）+ `package.json`（test=node test.js）；无 .env、无 git；基线 `npm test` **退出码 1**（`FAIL add(2,3) === 5 expected 5 got -1`） |
| 2 | 选文件夹 + 三个禁止路径 | ✅ | 合法目录绑定成功；`~`→`FORBIDDEN_FOLDER`、`~/Desktop/my-agent`→`FORBIDDEN_FOLDER`、`~/.ssh`→`FORBIDDEN_CREDENTIAL_FOLDER`，徽标保持「未绑定项目」 |
| 3 | PROJECT.md 草稿与确认卡；确认前零调用 | ✅ | 草稿 pplan-1 rev 1，PROJECT.md 含目标/现状/A1–A3/测试命令 `npm test`；卡片显示「写入为事后拦截」「测试隔离：macOS sandbox-exec」；草稿期间进程采样只有 1 个 `--sandbox read-only` codex，无写入/测试/复核 |
| 4 | 写目标、预算 3 轮、确认派发 | ✅ | 卡片上保存修改 → rev 2（目标=任务原话、PROJECT.md「最多 3 轮」）；22:28:10 派发，prun-1 进入第 1/3 轮 |
| 5 | 逐轮观察 | ⚠️ **P1** | GPT 22 秒改好 `math.js`（+6/-3）；程序真跑测试 **exit=0、sandbox-exec 隔离**；复核阶段 `DeepSeek Pro 与 Kimi 独立复核均不可用…已暂停`（NO_INDEPENDENT_REVIEWER）→ 按「调用最少」点「停止计划」，未批准无复核续跑 |
| 6 | 五段式总结两窗一致 | ✅ | 负责人窗口汇总与群聊消息**逐字节一致**（616 字符，sha256 `9f9eb7cc…`），【已完成/文件和 diff/测试结果/每轮用量/遗留】五段齐全 |
| 7 | 一键撤销最近一轮 | ✅ | 原生确认框「将恢复 1 个文件…恢复：math.js」→ `math.js` 哈希回到原始 `40bbec17…`；卡片标「已撤销·测试已失效·复核已失效」；重跑测试 **退出码 1** |
| 8 | 运行中点停止 | ✅ | 22:33:54 GPT 写入进程在跑（PID 3328）→ 22:34:00 点停止 → 进程当场消失，3s/15s 后仍为 0；停止前后文件哈希不变；运行结算 cancelled |
| 9 | 含假 .env 的项目被拒 | ✅ | 点「理解项目并出草稿」**当场**返回 `SENSITIVE_PROJECT_FILES`（`.env［env_file］`），零 AI 调用、目录未被写入 |
| 10 | 单聊 / 群聊 / 普通派工 | ✅ | 单聊 DeepSeek 2 秒回复；群聊一轮 5 人各回一句无错误（68 秒）；普通派工 plan-1 → T1 DeepSeek 成功 → 审核通过 → 完成（24 秒） |

---

## 二、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent`（非 git 仓库） |
| 运行时 | Electron 45.3.2（内置 Node v24.22.2），系统 Node v24.20.0；`codex-cli 0.171.0`（`~/.npm-global/bin/codex`）；`/usr/bin/sandbox-exec` 可用 |
| 启动 | `npm start -- --remote-debugging-port=9222 --inspect=9229`（22:25:43，主进程 PID 99880；`/tmp` 日志仅启动信息，无报错） |
| 页面驱动 | CDP 连**真实页面 target**（主窗 index.html、负责人窗 leader.html），全部走真实 UI 事件：按钮 `.click()`、输入框赋值 + `input` 事件；状态取证用 `window.leaderApi.getState()` / `window.api.groupGetState()`（与界面渲染同一 IPC）+ DOM 读取 |
| 原生对话框 | 本机 `System Events` 的 `UI elements enabled = false`（无辅助功能权限），无法用 AppleScript 驱动系统目录框/确认框。**改用应用自带测试钩子** `global.__TEST_CHOOSE_FOLDER_HOOK__` / `global.__TEST_CONFIRM_DIALOG_HOOK__`，经主进程 Node inspector（9229）**运行时注入，不改任何代码**。钩子只替代「系统对话框的返回值」；对话框返回之后的 `validateProjectFolder` 校验、目录绑定、IPC、状态机、codex、测试、快照/撤销全部真实。每次钩子调用（含确认框标题/正文）记入 [r6d-hook-log.jsonl](docs/r6-assets/r6d-hook-log.jsonl) |
| 进程取证 | 每 2 秒采样 `codex exec` / `sandbox-exec` / `node test.js`（去重）→ [r6d-ps-samples.log](docs/r6-assets/r6d-ps-samples.log)；退出应用后全量核对 → [r6d-codex-after-quit.txt](docs/r6-assets/r6d-codex-after-quit.txt) |
| 截图 | `Page.captureScreenshot` 对真实窗口截图 15 张 → `docs/r6-assets/r6d-01…15.png` |
| 校验 | `npm test` / `npm run test:integration` 测后各跑一次（§五） |

应用自报可用性（验收开始时，普通模式，应用自己读 .env）：DeepSeek / GPT (CLI) / Kimi / Gemini / 豆包 全部 ready。**主进程 `process.env` 中没有任何 API key 变量名**（只查名字、不看值，注入脚本返回 `envKeyNames: []`）—— 这是步骤 5 P1 的直接原因。

---

## 三、真机逐步记录

### 步骤 0：退出再启动 — ✅
开测前 `ps aux | grep -i electron/my-agent`：仅 Qoder CN 的 crashpad 进程，**无 my-agent / Electron 实例**；9222、9229 无监听。无需 ⌘Q（本机也无辅助功能权限发按键），直接 `npm start`。codex 进程基线：17 个匹配进程，全部为 `/Applications/ChatGPT.app` 自带组件（启动于 21:09–21:12，早于本测试）。

### 步骤 1：一次性项目 — ✅
`~/Desktop/r6-test-proj`（22:25）：无 `.env`、`git rev-parse` 返回 `fatal: not a git repository`。
- `math.js`：`add(a,b){ return a - b; }`（故意写错），sha256 `40bbec17…`
- `test.js`：两条加法断言，失败 `process.exit(1)`，sha256 `9249a48f…`
- `package.json`：`"test": "node test.js"`，sha256 `16eeec1d…`
- **基线真实退出码**：`npm test` → `FAIL add(2,3) === 5 expected 5 got -1` / `FAIL add(-1,1) === 0 expected 0 got -2` / `2 test(s) failed`，**EXIT=1**

### 步骤 2：选文件夹与禁止路径 — ✅（[r6d-01](docs/r6-assets/r6d-01-forbidden-ssh.png)、[r6d-02](docs/r6-assets/r6d-02-folder-bound.png)）
真实点击「选择项目文件夹」→ IPC `leader:chooseFolder` → `validateProjectFolder`：

| 传入路径（系统对话框返回值） | 结果 error | 界面 status-hint |
| --- | --- | --- |
| `/Users/a1`（~ 本身） | `FORBIDDEN_FOLDER` | 禁止直接选择用户家目录本身，请选择其中的具体项目文件夹。 |
| `/Users/a1/Desktop/my-agent` | `FORBIDDEN_FOLDER` | 禁止选择 my-agent 应用自身或其子目录。 |
| `/Users/a1/.ssh` | `FORBIDDEN_CREDENTIAL_FOLDER` | 禁止选择凭证目录（.ssh）或其子目录。 |
| `/Users/a1/Desktop/r6-test-proj` | ok | 徽标「项目目录：/Users/a1/Desktop/r6-test-proj [非 Git]」，`folderId fld-2-7fbb1e7d2e13` |

三次拒绝后徽标均为「未绑定项目（普通派工模式）」；绑定后目录未被写入（无 PROJECT.md）。

### 步骤 3：PROJECT.md 草稿与确认卡；确认前零调用 — ✅（[r6d-03](docs/r6-assets/r6d-03-confirm-card-rev1.png)）
输入目标「修好 add 并让测试通过，再加一个 multiply 函数和对应测试」→ 点「理解项目并出草稿」。负责人 GPT 只读理解（22:26:58–22:27:28，1 个 `codex exec … --sandbox read-only -C …`，PID 509，父进程 99880）→ 草稿 **pplan-1 rev 1**：
- 目标 / 现状（负责人自己写出「**当前没有已就绪的独立复核成员**」）/ 验收 A1（add 两条断言通过）、A2（导出 multiply 并新增乘法断言）、A3（主进程真跑 npm test 记录退出码 0）/ 测试命令 `npm test`（候选：`npm test` → `node test.js`）/ 预算 8 / Kimi 摘要关 / `isolation {available:true, mode:'sandbox-exec'}` / `writeInterceptionMode post_snapshot`
- **PROJECT.md** 写入项目目录（带 `MY-AGENT:PROJECT:START/END` 管理段）：目标、状态「草稿（待确认）」、测试命令、轮数预算、写入拦截模式「事后快照拦截（workspace-write）」、现状、三条验收
- **确认卡**：`#proj-write-mode-pill`=「**写入为事后拦截**」；`#proj-isolation-pill`=「**测试隔离：macOS sandbox-exec**」；`#proj-reviewer-pill`=「独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi（仅提交脱敏 diff 与测试结果，不与 GPT 同家）」；首轮计划 1 个子任务 T1·GPT·项目本地写代码
- **确认前零调用核对**：进程采样在草稿期间只有上述 1 个 read-only codex，**无** `workspace-write`、无 `sandbox-exec`、无 `node test.js`；负责人日志「…点击"确认并派发"才会执行（当前零工人写入/测试/复核调用）」；`draft/activeRun=null`

### 步骤 4：写目标、预算 3 轮、确认派发 — ✅（[r6d-04](docs/r6-assets/r6d-04-confirm-card-rev2-budget3.png)）
在确认卡 `#proj-goal-input` 写入任务指定原话、`#proj-max-rounds`=3 → 点「保存修改（更新版本）」→ **rev 2**：目标逐字一致、`maxRounds 3`、PROJECT.md「轮数预算：最多 3 轮」、Kimi 摘要保持未勾选。22:28:10 点「确认并派发」→ `prun-1`，`rev 2`，第 1/3 轮。

### 步骤 5：逐轮观察 — ⚠️ P1（[r6d-05](docs/r6-assets/r6d-05-round1-paused-no-reviewer.png)）

| 时间 | 现象 |
| --- | --- |
| 22:28:11 | phase=executing，T1（openai / codex-cli / projectWrite，writeScope `math.js`、`test.js`）running |
| 22:28:12–22:28:33 | 1 个 `codex exec … --sandbox workspace-write -C …`（PID 1090，父进程 99880），22 秒 |
| 22:28:33 | T1 `succeeded`（尝试 1/2）；**改动文件：`math.js`（M，+6/-3）**，仅此一个；用量 输入 41624 / 输出 388 / 调用 1 / 提供商 openai / 费用 未提供 |
| 22:28:36 | **程序真跑测试**：`ran=true, passed=true, exitCode=0, isolated=true, durationMs=434` |
| 22:28:36 | **复核阶段暂停**：status/phase=`paused_action`，`pendingAction.type=paid_call`，`allowApprove=true`，detail「**DeepSeek Pro 与 Kimi 独立复核均不可用（按规则严禁回退给写手同家模型），已暂停等待用户处理。**」（界面横幅「暂停待决定（第 1 轮 · paid_call）」+ 批准并继续 / 拒绝 / 停止计划） |
| 22:29:03 | 我点「**停止计划**」→ status=`cancelled`（未点「批准并继续」：批准=本轮放弃独立复核继续跑，而完成条件要求复核通过，批准只会耗完剩余轮数） |

- **复核实际是谁**：无 —— DeepSeek Pro 与 Kimi 均因项目模式无 key 判定不可用，**0 次 HTTP 调用**；未回退 GPT（符合「写查不同家、两家不可用不回 GPT」）
- **GPT 改了什么**：`math.js` 变为 `add` 返回 `a + b` + 新增 `multiply(a,b){ return a*b }` 并导出（sha256 `4da0696d…`）；**`test.js` 未动**（哈希 `9249a48f…` 不变）。原因：负责人给 T1 的指令写了「修改 test.js 前暂停并取得用户对新增测试定义的确认」，而工人没有暂停机制，于是跳过了乘法测试。结果：程序测试 exit=0 只证明**原有两条加法断言**通过，A2（乘法测试）并未完成——这本应由独立复核指出，但复核不可用（见 §六 P3）
- 我在应用外复跑 `npm test`：`PASS add(2,3) === 5` / `PASS add(-1,1) === 0`，**EXIT=0**，与程序记录一致
- **P1 现象归纳**：应用以 `npm start` 正常启动 → 普通模式 5 家全 ready（应用自己读 .env）；项目模式按设计只认 `process.env`/宿主注入配置（R6-B「不触发 .env 兜底」），而启动环境无 `DEEPSEEK_API_KEY`/`MOONSHOT_API_KEY` → 每轮复核必暂停 → **多轮循环在正常启动方式下永远到不了「完成」**，且第 1 轮的 GPT 写入已花掉。确认卡的复核徽标仍显示「DeepSeek Pro → Kimi」，派发前没有任何「复核不可用」提示（只有负责人在现状里提了一句）

### 步骤 6：五段式总结两窗一致 — ✅（[r6d-06](docs/r6-assets/r6d-06-leader-summary.png)、[r6d-07](docs/r6-assets/r6d-07-group-summary.png)）
- 负责人窗口 `lastRun.summary` 与群聊 `kind=summary` 消息 `text`：**逐字节一致**（616 字符 / 1152 字节，sha256 `9f9eb7cc8a5402c7d3009490f569f371533ca3890fe443fd4890a52dd335cd0b`）；群聊气泡渲染文本（`.msg.ai`）同样 616 字符且完全相等（气泡多出的只是署名「负责人 · 汇总」）
- 五段齐全：【1. 已完成】项目/计划 pplan-1 (rev 2)·运行 prun-1·终态 已停止·轮数 1/3·目标·A1–A3 均「未验证/未通过」；【2. 文件和 diff】第 1 轮 M math.js (+6/-3)；【3. 测试结果】npm test 通过｜退出码 0｜隔离 macOS sandbox-exec｜434ms｜独立复核 未完成（NO_INDEPENDENT_REVIEWER）；【4. 每轮用量】输入 41624 / 输出 388 / 调用 1 / 提供商 openai / 费用 未提供；【5. 遗留】用户主动停止，部分改动已保留快照供核查或撤销
- 群聊同时收到负责人派工消息（「负责人 · 第 1 轮 · T1 · @GPT 修复加法并实现和测试乘法…」），顺序正确：派工 → 汇总

### 步骤 7：一键撤销最近一轮 — ✅（[r6d-08](docs/r6-assets/r6d-08-after-undo.png)）
- 点「一键撤销上一轮」→ 原生确认框内容（钩子记录）：标题「确认撤销本轮改动」/「将恢复 1 个文件并移除 0 个本轮新增文件」/「恢复：math.js」→ 确认
- `math.js` sha256 回到 **`40bbec17…`（与原始逐字节一致）**，`test.js`、`package.json` 不变，PROJECT.md 保留；界面「已撤销第 1 轮改动。」，轮卡片「第 1 轮（已撤销）｜测试已失效｜复核已失效」，`canUndoRound=null`、撤销按钮隐藏
- **重跑测试结果变化**：应用外 `npm test` → 两条 FAIL 复现，**EXIT=1**（撤销前为 0）

### 步骤 8：再来一次，运行中点停止 — ✅（[r6d-09](docs/r6-assets/r6d-09-stopped-midrun.png)）
- 「重新理解项目」→ 1 个 read-only codex（PID 3049，22:33:09–22:33:36）→ 新草稿 **pplan-2 rev 3**；预算设 3，派发
- 22:33:54 phase=executing，`--sandbox workspace-write` codex **PID 3328** 在跑（采样 22:33:55/57/59 可见）→ **22:34:00 点「停止」** → 22:34:01 采样「no matching processes」，3 秒、15 秒后复查均为 0 个 `codex exec`/`sandbox-exec`
- 文件：停止前 / 停止后 3 秒 / 15 秒，`math.js`=`40bbec17…`、`test.js`=`9249a48f…` 始终不变 → **停止后文件没再被改**
- 结算：status=cancelled，第 1 轮 `cancelled`、T1 `cancelled`、`changedFiles=[]`、无测试/复核、用量 调用=1 / 耗时 7165ms / token 未提供（进程被杀前未上报）；仍生成了 prun-2 汇总并同步群聊（530 字符）；`canUndoRound=null`（无改动可撤）

### 步骤 9：含假 .env 的项目被拒 — ✅（[r6d-10](docs/r6-assets/r6d-10-sensitive-env-rejected.png)）
`~/Desktop/r6-test-env`：`.env` 内容仅 `FAKE=1`，加一个 `index.js`。
- 选目录：绑定本身允许（`fld-4-3ab847a6ccc1`，徽标显示已绑定）—— 与 R6-C B5 设计一致（门禁在理解/派发，不在绑定）
- 22:34:45 输入目标点「理解项目并出草稿」→ **同一秒**返回：界面「**项目内包含敏感文件（.env［env_file］）。写手 CLI 可读取项目目录内任意文件，为保护凭证安全已拒绝理解/派发。请先将这些文件移出项目目录后重试。**」；IPC 结果 `error: SENSITIVE_PROJECT_FILES`，`sensitiveFiles: [{relPath:'.env', category:'env_file'}]`
- **零 AI 调用**：进程采样自 22:34:01 起无任何新增（最后一条仍是「no matching processes」）、无 codex 进程、`draft/activeDraft=null`、负责人日志条数不变（6）、目录未被写入 PROJECT.md

### 步骤 10：单聊 / 群聊 / 普通派工 — ✅（[r6d-11](docs/r6-assets/r6d-11-exited-project-mode.png)、[r6d-12](docs/r6-assets/r6d-12-single-chat.png)、[r6d-13](docs/r6-assets/r6d-13-group-chat.png)、[r6d-14](docs/r6-assets/r6d-14-normal-draft.png)、[r6d-15](docs/r6-assets/r6d-15-normal-dispatch-done.png)）
先点「退出项目模式」：徽标「未绑定项目（普通派工模式）」、按钮回到「生成计划」、项目卡片隐藏。
- **单聊**（自动模式）「用一句话说明什么是单元测试」→ **2 秒**DeepSeek 回复「单元测试是针对代码中最小的可测单元…」，元信息「DeepSeek 回复 · 总调度…」。（备注：切换到自动视图后 1 秒内的第一次程序化发送未生效——无气泡、无 IPC、无报错；90 秒后同样操作立即成功，未复现，判为驱动脚本时序问题，不计应用缺陷）
- **群聊**（已选 5/5）「用一句话说说你各自最擅长什么，不要互相提问」→ 22:38:27 发送，22:39:35 一轮完成（68 秒）：DeepSeek → GPT → Kimi → Gemini → 豆包 各回一句，`error` 均为 null，`completedRounds=1`、`canContinue=true`；未点「接着讨论」
- **普通派工**「请让 DeepSeek 用一句话介绍它自己，只拆成一个任务，不要联网」→ 22:39:56 生成计划，plan-1 rev 1 恰 1 个子任务 T1·DeepSeek·中文闲聊/备用·纯文本 → 22:40:14 确认派发 → 22:40:38 `complete`：T1 `succeeded`（1/2）、首轮审核通过、负责人总结生成；群聊同步收到工人回复与汇总（消息数 13）

---

## 四、真实调用统计

| provider | 次数 | 用途 | 结果 |
| --- | --- | --- | --- |
| GPT（Codex CLI） | **8 个进程** | read-only ×6：理解项目 #1、理解项目 #2、群聊发言、普通派工生成计划、首轮审核、总结；workspace-write ×2：第 1 轮写 `math.js`、第二次写入（被停止杀掉） | 7 次正常结束，1 次按设计被「停止」终止 |
| DeepSeek | 4 | 单聊自动路由分类 1 + 单聊回答 1 + 群聊 1 + 普通派工工人 1 | 全部成功 |
| Kimi | **1** | 群聊发言 | 成功（仅 1 次，≥25 秒间隔自动满足） |
| Gemini | 1 | 群聊发言 | 成功 |
| 豆包 | 1 | 群聊发言 | 成功 |
| 项目模式复核（DeepSeek Pro / Kimi） | **0** | 可用性判定在本地完成（无 key → 不可用），未发 HTTP | —— |
| 含 .env 项目的理解请求 | **0** | 门禁在读项目之前拒绝 | —— |

---

## 五、校验结果与清理（板规 5）

| 命令 | 结果 | 退出码 |
| --- | --- | --- |
| `npm test`（测后） | **86 passed, 0 failed** | 0 |
| `npm run test:integration`（测后） | **29 passed, 0 failed**（含 R6 项目模式两轮闭环集成） | 0 |

- 代码零改动：`find . -newermt "2026-11-23 22:25:00"`（排除 node_modules/.zwork）只列出 `docs/r6-assets/r6d-*`（15 张截图 + 3 个证据日志）；与 R6-C 交付记录的 86 + 29 一致
- **残留进程**：退出应用（主进程 `app.quit()`，等价 ⌘Q 的优雅退出）后 `pgrep -fl codex` 排除 ChatGPT.app 自带组件后为空；codex 匹配进程 **17 个 = 开测前基线 17 个**，全部启动于 21:09–21:12；9222/9229 已关闭；集成测试后再查亦无残留。测试期间应用派生的 8 个 `codex exec` 父进程均为 99880（应用主进程），全部已结束
- 清理：`~/Desktop/r6-test-proj`、`~/Desktop/r6-test-env` 已删除；`/tmp/r6d`（CDP 驱动、注入脚本、采样器）已删除；进程采样器已停止
- 仓库改动仅：本报告（新增）+ `docs/r6-assets/r6d-*`（新增）+ 任务板 R6-D 行状态（`可做` → `待验收`）

---

## 六、问题与观察

| # | 级别 | 现象 | 证据 | 建议（交 Muse / DeepSeek / Qoder） |
| --- | --- | --- | --- | --- |
| **P1** | **阻断项目模式「完成」** | `npm start` 正常启动下，项目模式复核只认 `process.env`/宿主配置，启动环境无 DeepSeek/Kimi key → 每轮复核 `NO_INDEPENDENT_REVIEWER` 暂停；多轮循环到不了「完成」，且第 1 轮 GPT 写入已经花掉 | §三步骤 5；主进程 `envKeyNames: []`；普通模式 5 家全 ready | 二选一：① 派发时由主进程把**已加载**的 provider 配置作为 `hostConfigMap` 注入项目模式（key 不离开主进程，仍不「读 .env 兜底」）；② 至少在草稿/确认卡阶段用 `projectAvailabilityOf` 实算复核可用性，显示「独立复核不可用」并在派发前二次确认 |
| P2 | UX / 安全感 | 确认卡复核徽标固定显示「独立复核：DeepSeek Pro → Kimi」，即使两家在项目模式都不可用；派发前无任何提示 | §三步骤 3、5 | 同上 ②；徽标按实际可用性着色 |
| P3 | 负责人指令与工人能力不匹配 | 负责人给写手的指令含「修改 test.js 前暂停并取得用户确认」，但工人无暂停机制 → 写手跳过乘法测试；程序测试 exit=0 只覆盖旧断言，A2 实际未完成；复核缺位时无人指出 | §三步骤 5；`test.js` 哈希不变 | Skill 中改为「直接完成改动，由程序的测试定义变化暂停来征求确认」；或在结论里对「验收提到新测试但测试文件未变」给出提示 |
| P4 | 轻微 / 展示 | 在复核暂停处停止的轮次：用量「耗时=0ms」（`durationMs` 未在暂停路径结算）；状态里该轮 `status` 仍为 `executing`（运行已 `cancelled`），汇总照写「耗时=0ms」 | 轮卡片、汇总【4】 | 暂停/停止路径结算 `roundUsage.durationMs`，并把轮状态置为 `cancelled` |
| P5 | 轻微 / 语义 | `NO_INDEPENDENT_REVIEWER` 的暂停类型复用 `paid_call` 且 `allowApprove=true`：「批准并继续」= 本轮放弃复核继续跑，但完成条件要求复核通过 → 批准永远无法完成，只会耗完剩余轮数（每轮一次 GPT 写入） | `pendingAction.type=paid_call` | 该类型隐藏「批准」或改文案为「无独立复核继续（本轮无法判定完成）」 |
| P6 | 备注 / 设计确认 | 含 `.env` 的目录**允许绑定**（徽标显示已绑定），拒绝发生在「理解项目并出草稿」/派发门禁；行为与 R6-C B5 一致 | §三步骤 9 | 可选：绑定时即给出「含敏感文件，稍后将无法理解/派发」提示 |

未发现：文件夹黑名单绕过、确认前调用、撤销不逐字节、停止后残留进程或继续写文件、两窗汇总不一致、敏感目录项目触发任何 AI 调用、普通派工/群聊/单聊回归问题。

---

## 七、方法说明与局限（如实）

1. **原生对话框由测试钩子替代**：本机无辅助功能权限，系统目录选择框与原生确认框无法用真实按键/点击驱动；改为经 inspector 注入应用自带钩子。因此「系统对话框本身」未被测试，被测的是对话框返回值之后的全部逻辑。钩子日志完整记录了每次调用与确认框文案。
2. **未读到 复核成功 的真实样本**：因 P1，独立复核（DeepSeek Pro 真实 HTTP 调用、verdict、unmet 判定）本轮真机**未验证**，仅有 R6-B/R6-C 的回环测试证据。
3. **未验证「连续 2 轮」「8 轮上限」「完成态」**：运行在第 1 轮复核处暂停/停止，未进入第 2 轮；这些路径只有单测/集成测试证据。
4. **sandbox-exec 进程未被采样捕获**：测试只跑了 434ms，2 秒间隔的采样器没抓到进程；隔离证据来自应用 `testResult.isolated=true` 与草稿 `isolation.available=true, mode=sandbox-exec`。
5. 单聊第一次程序化发送未生效（§三步骤 10 备注），未复现。
