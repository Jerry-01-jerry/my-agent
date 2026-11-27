# my-agent 第七轮 A 步真机测试报告（任务板 R7-D · AutoClaw 执行）

- **验收时间**：2026-11-24 13:03–14:02（真机 13:03:00 首次启动 → 14:02 最终退出；期间两次 ⌘Q 重启：13:07:58→13:11:29、13:42:06→13:42:11）
- **执行者**：AutoClaw（任务板 R7-D 行：真机测试，不改代码，失败照实写、不重试刷绿）
- **依据**：`tasks/BOARD.md` R7-D 行、`tasks/13-round7a.md`（含「Muse 采纳 Claude 复核后的修正」）、`docs/handoff-r7-b.md`（R7-B 实现清单）、`docs/handoff-qoder-r7.md`（R7-C 复核）、前轮真机方法（`docs/test-report-r6.md`、`docs/test-report-r6f.md`）
- **约束遵守**：仓库代码零改动（§五）；未读、未写 my-agent 的 `.env`，未读任何登录凭证文件；未运行 `codex logout`；Kimi 真实模型调用全天仅 1 次（间隔约束自动满足）；本报告与全部记录无任何真实 key（进程环境只采集变量**名**，fetch 观测只记 URL 与 body.model，不记 headers/key/正文）
- **总判定**：步骤 0–9 全部按序真机执行完毕。**步骤 1、2、3、4、5、7、9 通过**；**步骤 6 部分通过并发现 2 个 P1**（A 群禁联网 ✓；闲聊联网首次 ✓，但发现路由表污染导致自动联网静默失效 + 改名按钮真机不可用）；步骤 8 按任务要求记「仅单测覆盖」。

---

## 一、结论总览

| # | 项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 0 | 基线 + ⌘Q + 启动 | ✅ | 基线 `npm test` **101/101**、`test:integration` **32/32**（exit 0）；开测前无 my-agent 实例、9222/9229 空闲；13:03:00 `npm start -- --remote-debugging-port=9222 --inspect=9229`，主进程 PID 34030；注入脚本返回主进程 `envKeyNames: []`（47 个变量名中 0 个 key 类） |
| 1 | 多群：暗号隔离 / 嵌套拒绑 / 重启保留 / 改名·归档 | ✅（改名 P1） | A=`spc-mwu8didt-e9286467`、B=`spc-mwu8dj00-f3f5b463`；A 发暗号「红色鹅卵石-7731」（群聊+单聊双通道）→ 切 B 单聊与群聊均答「不知道」，B 窗口期间 3 个出站请求 **0 个含暗号**（请求体布尔观测）；切回 A 历史逐条正确；A 内子目录建群 → `NESTED_PROJECT_DIR`；祖先目录 `~/Desktop` 被拒（`FORBIDDEN_FOLDER`，因含 my-agent，校验顺序在前）；⌘Q 重启后两群成员与聊天**逐条一致**（singleSame/groupSame 全 true）；归档 B 前后目录哈希不变、目录名不变；重选同目录弹「恢复已归档项目群」确认 → 恢复原群（P3-3）；**「改名」按钮真机不可用（P1-2）**，改名经按钮同款 IPC 降级完成并如实记录 |
| 2 | 清空上下文 | ✅ | A 群：取消 → sessionId 与消息不变；确认 → sessionId 轮换、消息清空（确认框标题「清空群聊上下文」、正文含「不会删除项目文件、成员设置、撤销快照或 PROJECT.md」）；A 单聊同样轮换清空；清空后群聊/单聊再问暗号均答「不知道」；闲聊单聊记编号 R7D-42 → 清空 → 再问「不知道」；负责人窗口：出 1 任务计划（log 2 条 + draft）→ 清空 → log 0、draft 消失、sessionId 轮换、欢迎语恢复；A 的 PROJECT.md（步骤 5 产生）清空前后 sha256 均为 `78c7ea0b…` 不变 |
| 3 | 压缩 | ✅ | 正例（闲聊单聊，预算经 inspector 内存调至 9000B）：出现「**已压缩 4 条**」步骤行，`singleGetState().summary = {compressedCount:4, throughSeq:4}`，deepseek-flash 压缩请求真实发出（fetch 观测捕获）；期间还**真机演练了压缩失败→显式降级**路径（「摘要不可用，本次已截断 2 条」，见 O4）；负例（B 群成员只留豆包）：三轮单聊压缩请求 **0**，显示「**摘要不可用，本次已截断 4 条**」×2，summary 保持 null；预算测后恢复 64000/48000。群聊通道压缩未真机铺量（DEFAULT_HISTORY_BUDGET=48000 需 ~40KB 历史，无法从外部调小），单测已覆盖（P0-1 用例） |
| 4 | 额度面板 | ✅ | 左栏：DeepSeek **¥16.06**、Kimi **¥9.45**、Codex **5h:20% 周:13%**（tooltip 含重置时间）、Gemini/豆包「估·今 N 次」；「重新检查」触发真实余额请求（api.deepseek.com + api.moonshot.cn）与 1 次 codex app-server 探针；**1 秒内二次点击被 3 秒防刷屏门拦下**（无新增请求）；**5 分钟节流全链验证**：13:15:27 确认卡定向刷新（只刷计划涉及厂家）→ 13:16:32 后台 tick（kimi/openai 刷新、deepseek 距上次仅 65 秒被跳过）→ 13:21:10 手动刷新 → 13:21:31 tick **零请求**（三家均 <5 分钟）→ 13:26:32 tick 恢复刷新（全部 ≥5 分钟） |
| 5 | 项目运行 | ✅ | 目标「修好 add 并让测试通过，再加一个 multiply 函数和对应测试」、预算 3 轮（rev 2）；确认卡八要素齐全（§三.5）；**双击派发第二次点击按钮已 DISABLED，只起一个 run**（`prun-mwu97zkp-31304792`）；**第 1 轮即 completed（1/3 轮）**：GPT 改 `math.js`(+6/-2)+`test.js`(+4/-1)、程序测试 exit=0（isolated=macOS sandbox-exec，429ms）、复核 **DeepSeek Pro (deepseek-v4-pro) verdict=pass**（写手 openai 异厂 ✓）、用量 输入 70047/输出 700/3 次/49.0s；五段式总结 751 字符，负责人窗与群聊**逐字节一致**；PROJECT.md「**轮数：1/3（上限 3）**」+ A1–A3 全勾（O3 修文案落地）；应用外复跑 `npm test`：5 条 PASS（含 multiply(0,3)===0），exit=0；**写手进程（workspace-write）环境 10 个变量名、0 个 key 类名**；左栏额度变化 ¥16.06→¥15.96、Codex 5h 20%→21% |
| 6 | 联网 | ⚠️ | A 群问「今天有什么科技新闻」→ **不联网 ✓**（步骤行「项目群内已禁用联网模式（联网只在「闲聊」中使用），本次改走普通对话。」+ DeepSeek 普通回答 + 0 来源 + 无 web 进程）；闲聊问同一句 → **首次 GPT 联网成功**（41s、provider=openai、20 条来源、`web_search="live"` 进程）——但发现 **P1-1：项目群一次联网触发把路由表 live 类别永久污染，之后闲聊自动联网全部静默失效**（完整因果链已重启复现，§六） |
| 7 | 回归 | ✅ | 闲聊单聊一句（DeepSeek，1.4s）；群聊 5/5 成员一轮 **40.7s 全部发言**（DS→GPT→Kimi→Gemini→豆包，Gemini 本次正常无超时，completedRounds=1）；普通派发 39.3s `complete`（T1 DeepSeek 成功、首轮审核 pass、总结生成、群聊同步派工/回复/汇总） |
| 8 | 额度耗尽 | — | 无法真机触发（DeepSeek ¥16 / Kimi ¥9 / Codex 20% 均充足），**仅单测覆盖**：R7-A 额度状态机用例（402/QUOTA/P1-6 短退避与逐级 429/P1-7 API 探恢复/P2-5 单调序号/阈值边界）+ R7-C 四条回归（R1/Q6/S12/S3） |
| 9 | 清理 | ✅ | `~/Desktop/r7-proj-a`、`r7-proj-b`（含 nested-sub）已删；`userData/spaces/` + `quota.json` 恢复测前状态（均为本轮新建，删除前已取证：4 个 spaces JSON + quota.json **零 key 类材料**、目录 0700/文件 0600）；本轮新增 backups 目录已删（R6 的两个保留）；locks 空；退出后无应用残留进程（新出现的 1 个 codex PID 经核实为 ChatGPT.app 自带组件，父进程为 ChatGPT 主程序）；测后 `npm test` **101/101**、`test:integration` **32/32**（与基线一致） |

---

## 二、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 工作目录 | macOS 本机，`/Users/a1/Desktop/my-agent`（非 git 仓库） |
| 运行时 | Electron 45.3.2（主进程 Node v24.22.2）；系统 Node v24.20.0；`codex-cli 0.171.0`（`~/.npm-global/bin/codex`）；`/usr/bin/sandbox-exec` 可用 |
| 启动 | `npm start -- --remote-debugging-port=9222 --inspect=9229`（13:03:00；期间 ⌘Q 重启两次：13:07:58→13:11:29 为任务 1 重启保留验证，13:42:06→13:42:11 为 P1-1 因果链复现） |
| 页面驱动 | CDP 连**真实页面 target**（主窗 index.html、负责人窗 leader.html），全部走真实 UI 事件：按钮 `.click()`、输入框赋值 + `input`/Enter 事件；状态取证用 `window.api.*` / `window.leaderApi.getState()`（与界面同一 IPC）+ DOM 读取 |
| 原生对话框 | 本机无辅助功能权限，沿用 R6-D/R6-F 做法：经主进程 Node inspector（9229）**运行时注入**应用自带钩子 `global.__TEST_CHOOSE_FOLDER_HOOK__` / `__TEST_CONFIRM_DIALOG_HOOK__`（钩子读 `/tmp/r7d/*.txt`、写 [hook-log](r7-assets/evidence/hook-log.jsonl)），**不改任何代码文件**。全程钩子调用：chooseFolder ×12、confirmDialog ×8（清空 ×5、归档恢复 ×1、等），逐条记录 |
| window.prompt 探测 | 「改名」按钮用的是渲染层 `window.prompt`，CDP `Page.javascriptDialogOpening` 事件**从未触发**，页面直接抛 `prompt() is not supported.`（P1-2 证据，§六） |
| 网络观测 | 经 inspector 运行时包装主进程 `globalThis.fetch`（两层：[fetch-tap](r7-assets/evidence/fetch-tap.log) 记 时间/URL/method/body.model/bodyBytes；[fetch-marker](r7-assets/evidence/fetch-marker.log) 记「请求体是否含暗号」布尔），**不记 headers、key、正文**；余额请求与模型调用、压缩调用全部经此取证 |
| 额度快照轮询 | 独立进程每 3 秒经真实 IPC `window.api.quotaGet()` 读公共 DTO，变化落盘 [quota-poll.log](r7-assets/evidence/quota-poll.log)（应用重启后轮询器重连过一次，13:03–13:19 段由 fetch-tap 与 DTO 佐证） |
| 进程取证 | 每 2 秒采样应用派生的 codex/codex app-server/sandbox-exec/测试进程 → [ps-samples.log](r7-assets/evidence/ps-samples.log)；每个 codex 进程用 `ps -E` **只提取环境变量名**（丢值）→ [ps-env-names.log](r7-assets/evidence/ps-env-names.log) |
| 压缩预算调小 | 任务板允许「测试模式调小预算（不改代码）」：经 inspector 内存改写 `context.js` 导出的 `DEFAULT_MODEL_BUDGET_BYTES.deepseek/doubao = 9000`（`process.mainModule.require('./context')` 拿到的是 main.js 同一模块实例），测后恢复 64000/48000，全程记录 before/after |
| P1-1 插桩 | 经 inspector 包装 `providers/*.chat` 与 `openai.getCliAvailability`（[router-probe.log](r7-assets/evidence/router-probe.log)），并直接读取运行中的 `router.CATEGORY_MAP.live` 状态取证 |
| 截图 | `Page.captureScreenshot` 对真实窗口截图 27 张 → `docs/r7-assets/r7d-00…29.png`；结构化取证 23 个 JSON/日志 → [r7-assets/evidence/](r7-assets/evidence) |

---

## 三、真机逐步记录

### 步骤 0：基线与启动 — ✅
- 基线（改动前）：`npm test` **101 passed, 0 failed**、`npm run test:integration` **32 passed, 0 failed**，退出码均 0。
- 开测前无 my-agent/Electron 实例，9222/9229 空闲；codex 匹配进程基线 17 行，全部为 `/Applications/ChatGPT.app` 自带组件（10:52 启动）。
- 13:03:00 启动，主进程 PID 34030；注入返回 `envKeyNames: []`、`envCount: 47`——主进程环境无任何 key 类变量名。

### 步骤 1：多群聊 — ✅（改名 P1-2）
1. **建群**：真实点击「+ 新建」两次（钩子返回目录）→ A、B 创建成功并自动选中，左栏出现两个群项（含「改名/归档」操作钮）；`space:list` 的 binding 只含 `projectId/displayPath/isGitRepo`（P3-2 ✓，无 realPath/dev/ino）。
2. **暗号隔离**：A 群群聊成员调为只剩 DeepSeek（真实点头像，持久化生效）→ 发暗号「红色鹅卵石-7731」→ DeepSeek 答「收到」（3.0s）；A 单聊再记一遍 →「好的」。切到 B：单聊与群聊（同样只留 DeepSeek）问「刚才的暗号是什么？」→ 均答「**不知道**」；B 进入时单聊/群聊消息数均为 0；B 窗口期间出站请求 3 个（分类 + 单聊 + 群聊），**暗号布尔观测 0 命中**。切回 A：群聊与单聊历史逐条正确。
3. **嵌套拒绑**：A 内 `nested-sub` 建群 → 提示「所选目录与项目群「r7-proj-a」的目录互为祖先或后代，禁止嵌套绑定。」（NESTED_PROJECT_DIR），不新建；祖先目录 `~/Desktop` 建群 → 被拒，原因「禁止选择包含 my-agent 应用的上级目录。」（FORBIDDEN_FOLDER 先于嵌套校验，合理）；重选 A 目录 → 定位已有群（不新建，selectionRevision+1）。
4. **重启保留**：13:07:58 经 inspector 调 `app.quit()`（等价 ⌘Q）→ 进程退出、端口关闭；13:11:29 重启 → 两群仍在、成员（A/B 各 [deepseek]）与单聊/群聊消息**逐条一致**（`spacesMatch/singleSame/groupSame` 全 true），界面 DOM 渲染出 A 的单聊历史。
5. **改名/归档 B**：点击「改名」→ **无任何反应**（P1-2，见 §六）；用按钮同款 IPC `spaceRename` 改名「项目B-改名」成功；点「归档」→ B 移入「已归档 (1)」，自动切回闲聊；**归档前后 `~/Desktop/r7-proj-b` 目录哈希逐字节不变**、目录名不变（磁盘上没有出现以新群名命名的目录）；重选同目录 → 主进程确认框「恢复已归档项目群「项目B-改名」，是否恢复该群？」→ 恢复**原 spaceId**、不新建重复群（P3-3 ✓），归档期间聊天与成员保留。

### 步骤 2：清空上下文 — ✅
- **A 群（群聊通道）**：取消（confirm=false）→ sessionId `gsess-mwu8didu…` 与 2 条消息**不变**；确认 → sessionId 轮换为 `gsess-mwu8qcez…`、消息清空。确认框文案完整（含「清空只移除该入口的短期聊天记录与摘要，不会删除项目文件、成员设置、撤销快照或 PROJECT.md」）。
- **A 单聊**：确认 → sessionId 轮换、清空。
- **清空后验证**：A 群（群聊模式）问暗号 →「不知道」（3.2s）；A 单聊问暗号 →「不知道」。
- **闲聊单聊**：记「测试编号 R7D-42」→「记下了」→ 清空（轮换+清空）→ 问编号 →「不知道」。
- **负责人窗口**：闲聊出 1 任务计划（GPT codex 只读，log 2 条、draft 可派发）→ 点「清空上下文」→ log 0 条、draft 消失、sessionId 轮换、提示「已清空负责人短期上下文。」、欢迎语恢复。
- **PROJECT.md 不变**：步骤 5 产生 PROJECT.md 后补测：A 单聊清空前后 PROJECT.md sha256 均为 `78c7ea0bdffa…`（不变），且清空不影响运行档案。
- 方法失误如实记录：我在 auto 模式下调用了群聊发送助手，把「现在告诉我暗号」误发进了 A 的**单聊**（群聊通道当时未补测）；随后用群聊模式补测（先发「请只回复OK」验证通道可用，再问暗号 →「不知道」），结论不受影响。

### 步骤 3：上下文压缩 — ✅
预算经 inspector 内存调小（deepseek 64000→9000，豆包 48000→9000，测后恢复；kimi 未动）。
- **正例（闲聊单聊，DeepSeek 是成员）**：三条消息（700 字 / 520 字 / 短句）后，第 3 条触发压缩：界面步骤行「**已压缩 4 条**」，`singleGetState().summary={compressedCount:4, throughSeq:4}` 并随 state.json 落盘；fetch 观测捕获 **deepseek-flash 压缩请求真实发出**（api.deepseek.com /chat/completions，model=deepseek-flash）。
- **压缩失败降级（真机顺带演练）**：第 2 条消息时首次压缩尝试失败，界面显示「**摘要不可用，本次已截断 2 条**」——正是任务要求的「压缩失败 → 退回截断但必须显示提示」（失败原因未细分，见 O4）。
- **负例（B 群，成员只留豆包，无 DeepSeek）**：手动选豆包连发三条（700/520/短句），每条触发预算检查但 `allowSummary=false`：**deepseek 请求 0 个**（该窗口仅 3 个豆包请求），界面显示「**摘要不可用，本次已截断 4 条**」×2（逐条提示，不静默），summary 保持 null。P0-1 真机验证通过。
- 群聊通道压缩未真机铺量：`DEFAULT_HISTORY_BUDGET=48000` 在 createGroupChat 时捕获，无法从外部调小；自然触发需 ~40KB 群历史，本轮未铺量（单测 P0-1 用例覆盖该通道）。

### 步骤 4：额度面板 — ✅
- 面板显示（初始截图 [r7d-00](r7-assets/r7d-00-initial-quota-panel.png)）：DeepSeek **¥16.06**（余额接口真实值）、Kimi **¥9.45**、Codex **5h:20% 周:13%**（tooltip「重置 15:53」「周重置 19:24」——周重置缺日期见 O1）、Gemini/豆包「估·今 0 次」（本轮豆包调用后实时变为「估·今 3 次」）。
- **「重新检查」**：点击后真实发出 deepseek/kimi 余额 GET 各 1 次 + 1 次 codex app-server 探针（进程采样捕获），面板数值与 DTO 同步刷新。
- **3 秒防刷屏门**：1 秒内第二次点击 → 无任何新增请求（`lastManualQuotaRecheckAt` 门生效）。
- **5 分钟节流全链**（fetch-tap + ps-env-names 双重证据）：

| 时间 | 事件 | deepseek | kimi | openai |
| --- | --- | --- | --- | --- |
| 13:11:33 | 重启后启动刷新 | ✓ | ✓ | ✓（app-server spawn 37307） |
| 13:15:27 | 确认卡刷新（负责人出草稿，只刷计划涉及厂家 deepseek） | ✓ | 跳过 | 跳过 |
| 13:16:32 | 后台 5 分钟 tick | **跳过**（距 13:15:27 仅 65s） | ✓（距上次 5:01） | ✓（spawn 39426） |
| 13:21:10 | 手动「重新检查」 | ✓ | ✓ | ✓（spawn 41534） |
| 13:21:31 | 后台 tick | **跳过** | **跳过** | **跳过**（三家均 21s）→ **零请求** |
| 13:26:32 | 后台 tick | ✓（5:22） | ✓（5:22） | ✓（spawn 43987） |

「查余额只在主进程、频率 ≤ 每 5 分钟一次 + 打开确认卡时一次」真机验证闭环；余额请求仅发往 `api.deepseek.com` / `api.moonshot.cn`（白名单），无其它主机。

### 步骤 5：项目运行 — ✅（1/3 轮 completed）
- **准备**：A 成员经头像点击补为 [deepseek, openai, kimi]（步骤 1 曾为省调用调成 [deepseek]）；打开负责人窗口自动跟随 A（徽标「项目群：r7-proj-a」+「项目目录：/Users/a1/Desktop/r7-proj-a [非 Git]」——**多群架构下无需重新选目录，绑定随群走**）。
- **草稿（确认前零调用）**：输入目标 → 「理解项目并出草稿」→ 1 个 read-only codex（PID 44611，13:27:58，`--sandbox read-only -C ~/Desktop/r7-proj-a web_search="disabled"`）→ `pplan-1-mwu97yr3-88c5e5` rev 1（约 40s）。期间进程采样**只有**这 1 个 read-only codex，无 workspace-write / sandbox-exec / 复核请求（「当前零工人写入/测试/复核调用」）。
- **确认卡（[r7d-17](r7-assets/r7d-17-confirm-card-rev1.png)/[r7d-18](r7-assets/r7d-18-confirm-card-rev2-budget3.png)）八要素**：
  1. 「写入为事后拦截」（warn 徽标）✓
  2. 「测试隔离：macOS sandbox-exec」（ok 徽标）✓
  3. 复核徽标按实算着色 ok：「独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）」✓
  4. 复核授权文案（O1 修文案）：「复核调用在确认派发时一并授权，将按量调用 DeepSeek Pro 或备选 Kimi」✓
  5. 预计复核调用次数（P2-12）：「预计复核调用：每轮约 1 次，最多 8 轮共约 8 次按量调用」✓
  6. 已知风险（P0-2）：「已知风险：写手可读取本机其他项目的聊天记录」✓
  7. 回滚边界（P1-9）：「回滚仅覆盖项目目录内的文件，不覆盖项目树外、临时目录及 .git 内部状态」✓
  8. 额度预警：DeepSeek ¥16 / Codex 20% 均高于阈值 → 预警框隐藏（无预警，符合预期）✓
- **预算 3 轮**：改 `proj-max-rounds=3` → 保存 → rev 2；PROJECT.md 草稿「**轮数：0/3（上限 3）**」（O3 修文案落地）、「写入拦截模式：事后快照拦截（workspace-write）」、现状与 A1–A3 验收。
- **双击派发**：两次点击间隔 150ms → 第一次 CLICKED、第二次返回 **DISABLED**（按钮已禁用）→ 仅一个 run `prun-mwu97zkp-31304792`，4 秒后复查仍只有一个 activeRun。派发未弹二次确认（复核就绪，与 R6-F 一致）。
- **逐轮执行**（13:28:39–13:29:19）：
  - 13:28:39 writer 进程：`codex exec --sandbox workspace-write -C ~/Desktop/r7-proj-a … web_search="disabled"`（PID 44990，父进程 = 应用主进程）约 25s；
  - 程序测试：`ran=true, passed=true, exitCode=0, isolated=true, durationMs=429`（测试进程 429ms，2s 采样器未抓到，同 R6-F 局限）；
  - 复核：13:29:18 `POST api.deepseek.com/chat/completions model=deepseek-v4-pro`（2503B）→ `reviewResult={ok:true, verdict:'pass', reviewerProviderId:'deepseek', reviewerModel:'deepseek-v4-pro'}`——与写手 openai 异厂 ✓；13:29:17 另有一次 647B 的 deepseek-flash 请求 = 计划中 T2「复核」子任务按 text 能力执行的一次调用（见 O2）；
  - **第 1 轮即 completed（1/3 轮）**，diff `math.js (+6/-2)`、`test.js (+4/-1)`（最终 math.js 哈希 `4da0696d…` 与 R6-F 修复产物完全相同；本次 GPT 直接把乘法用例写对，复核一轮通过）。
- **五段式总结**：751 字符，负责人窗 `lastRun.summary` 与群聊 `kind=summary` 消息**逐字节一致**（identical=true）。
- **PROJECT.md 终态**：状态 completed、「**轮数：1/3（上限 3）**」、A1–A3 全部 `[x]`、轮次结论记录复核通过。
- **应用外复跑**：`npm test` → 5 条 PASS（add ×2 + multiply ×3，含 multiply(0,3)===0），exit=0。
- **写手进程环境**：`ps -E` 只取名字 → 10 个变量名（CODEX_MANAGED_BY_NPM CODEX_MANAGED_PACKAGE_ROOT HOME LANG PATH TEMP TMP TMPDIR __CF_USER_TEXT_ENCODING web_search），**key 类匹配 0 个**；全天 29 个被采样进程 keyLike 全空。
- **额度变化**：运行后点「重新检查」→ DeepSeek ¥16.06→**¥15.96**、Codex 5h **20%→21%**（左栏实时可见）。

### 步骤 6：联网 — ⚠️（A 群禁联网 ✓；闲聊联网首次 ✓；发现 P1-1）
- **A 群（项目群）**：单聊 auto 问「今天有什么科技新闻」→ 步骤行「**项目群内已禁用联网模式（联网只在「闲聊」中使用），本次改走普通对话。」**→ DeepSeek 普通回答（且如实说「我没有联网，查不到」）、**0 来源**、无 `web_search="live"` 进程 → P1-5 ✓。
- **闲聊（首次）**：同一句 → **GPT 联网成功**：41s、provider=openai、reason「需要联网核实最新信息。」、**20 条来源**（来源框渲染）、真实新闻正文（黄仁勋复职等当日新闻）、`web_search="live"` codex 进程（PID 50871，[r7d-26](r7-assets/r7d-26-casual-web-ok.png)）。
- **随后发现 P1-1**：同一会话内再问 → 1.4s 内 DeepSeek 普通回答、0 来源、**无任何回退/提示**；插桩确认路由返回 `{provider:'deepseek', mode:'chat', reason:'需要联网核实最新信息。'}` 且 openai 的可用性检查**从未被调用**；读取运行中 `router.CATEGORY_MAP.live` = `{provider:'deepseek', mode:'chat'}`（应为 `{openai, web}`）。完整因果链复现见 §六 P1-1。

### 步骤 7：回归 — ✅
- **闲聊群聊**：5/5 成员（点侧栏「群聊」进入），一轮 **40.7s** 全部发言：DeepSeek→GPT→Kimi→Gemini→豆包各回一句、无错误（**Gemini 本次正常，未超时**——R6-F 的超时未复现）、completedRounds=1、canContinue=true（[r7d-28](r7-assets/r7d-28-casual-group.png)）。
- **闲聊普通派发**：负责人窗（徽标「项目群：闲聊」——文案见 O3）出计划 `plan-1-mwuaaj4m-aca44011`（T1→DeepSeek text，0 issues）→ 派发 → **39.3s complete**：T1 succeeded、首轮审核 pass、五段式总结生成；主窗群聊同步收到派工、工人回复与汇总。

### 步骤 8：额度耗尽 — 仅单测覆盖
真机无法触发（三家余额/窗口均充足）。覆盖证据：单测「R7-A 额度状态机：402/QUOTA/P1-6 短退避与逐级 429/P1-7 API 探恢复/P2-5 单调序号/P2-7 主机白名单/P2-8 美元提示/阈值边界/跨重启与零泄漏」+ R7-C 四条回归（R1 复核成功清冷却按序号 / Q6 短退避封顶升级 / S12 写盘失败不崩 / S3 重选校验嵌套）。

### 步骤 9：清理 — ✅
- 测试目录 `~/Desktop/r7-proj-a`（含 nested-sub）、`~/Desktop/r7-proj-b` 已删除，Desktop 无 r7 残留。
- 测试群：`userData/spaces/` 与 `quota.json` 均为**本轮新建**（测前不存在，见测前快照），删除前完成取证——4 个 spaces JSON + quota.json 经扫描**零 key 类材料**（无 sk-/AIza/ntn_/Bearer/Authorization/任何 *_API_KEY= 字样），目录权限 0700、文件 0600——随后整体删除，恢复测前状态；本轮新增的 backups 目录（A 项目 44c5a19992a44910）删除，R6 的两个备份保留；locks 目录空。
- 残留进程：应用 ⌘Q 退出后 9222/9229 关闭、无 Electron 进程；codex 匹配进程 18 行 vs 基线 17 行，唯一新 PID 39053 经核实为 **ChatGPT.app 自带组件**（父进程 = ChatGPT 主程序，13:15:36 由 ChatGPT 自行启动），非测试残留。
- 测后校验：`npm test` **101/101**、`test:integration` **32/32**，退出码均 0，与基线一致；仓库代码零改动（`find -newermt` 仅命中应用自身数据 `logs/audit.jsonl`）。

---

## 四、真实调用统计

| provider | 次数 | 用途 | 结果 |
| --- | --- | --- | --- |
| DeepSeek（deepseek-flash） | POST ×35 | 自动分类、单聊/群聊对话、压缩尝试 ×2（一败一成）、项目 T2 子任务 ×1 等 | 全部成功 |
| DeepSeek（deepseek-v4-pro） | POST ×1 | **第 5 步独立复核**（verdict=pass） | 成功 |
| GPT（Codex CLI） | codex exec ×9 进程（**workspace-write ×1**（第 5 步写手）+ read-only ×8：草稿理解、群聊发言、普通派工 propose/审核/总结、GPT 联网 ×2）+ codex app-server 额度探针 ×10 | 全部正常结束；GPT 联网 41s 带 20 来源 | 成功 |
| Kimi（kimi-k3.1-pro） | POST ×1 | 群聊发言（13:57:46，全天唯一一次，≥25s 约束自动满足） | 成功 |
| Gemini（gemini-3.6-flash） | POST ×1 | 群聊发言 | 成功（本轮无超时） |
| 豆包（doubao-seed-2-1-pro-260915） | POST ×4 | 步骤 3 负例 B 单聊 ×3 + 群聊 ×1 | 成功 |
| 余额/额度 GET | ×20 | api.deepseek.com/user/balance、api.moonshot.cn/v1/users/me/balance（app-server 探针为子进程，不计 HTTP） | 全部 200 |

---

## 五、校验结果与清理（板规 5）

| 命令 | 测前（基线） | 测后 |
| --- | --- | --- |
| `npm test` | **101 passed, 0 failed**，退出码 0 | **101 passed, 0 failed**，退出码 0 |
| `npm run test:integration` | **32 passed, 0 failed**，退出码 0 | **32 passed, 0 failed**，退出码 0 |

- **代码零改动**：`find . -newermt "2026-11-24 12:55:00"`（排除 node_modules/.zwork/docs/r7-assets）仅命中 `logs/audit.jsonl`（应用自身审计日志，属运行数据）。
- 清理与残留核对见 §三.9。

---

## 六、问题与观察

### P1-1（高 / R7-A/B 引入的功能回归）：项目群一次联网触发后，自动联网路由被永久污染，闲聊联网静默失效

- **现象**：在任一项目群发送命中联网触发词的消息（如「今天有什么科技新闻」）后，切回「闲聊」再用自动模式问同类问题，**不再派 GPT 联网**，而是静默改由 DeepSeek 普通回答（无来源、无「已回退」步骤行、无「本次未联网」提示），直到重启应用才恢复。
- **真机因果链（重启后 100% 复现，[s6d-poison.json](r7-assets/evidence/s6d-poison.json)）**：
  1. 重启后内存检查：`CATEGORY_MAP.live = {provider:'openai', mode:'web'}`（干净）；
  2. 闲聊问新闻 → **GPT 联网成功**（41s、20 来源、`web_search="live"` 进程）；
  3. A 群问新闻 → P1-5 提示出现、DeepSeek 普通回答（本步行为本身正确）；
  4. 闲聊再问同一句 → **1.4s DeepSeek 普通回答、0 来源、无任何提示**；
  5. 内存复查：`CATEGORY_MAP.live = {provider:'deepseek', mode:'chat'}` **已被改写**。
- **根因**：`router.js` 的 `autoSelect` 对 `live` 类别**返回模块级共享对象的引用**（`return CATEGORY_MAP.live;`；`mixed` 分支同样返回共享引用），而 `main.js` 的 P1-5 块（「项目群内禁用联网模式」）**原地改写**返回对象：`route.mode = 'chat'; route.provider = 'deepseek'`。第一次项目群联网触发后，共享的 `CATEGORY_MAP.live` 被永久改写，此后所有自动路由命中的「live」都变成 `{deepseek, chat}`——且因为 `mode` 已是 `chat`，后续连 P1-5 提示都不会再出现（完全静默）。路由器本没有状态，这次污染让它有了跨请求的隐藏状态。
- **引入轮次**：R7-A/B（P1-5 为第七轮新增；R5-C 验收时无项目群，未触发该路径，故当时通过）。插桩证据：污染后再次提问时 `openai.getCliAvailability` **一次都没被调用**（[router-probe.log](r7-assets/evidence/router-probe.log)），说明在可用性检查之前 provider 已是 deepseek。
- **影响**：项目群里聊过一句联网触发词之后，闲聊的自动联网（本轮核心卖点之一）整轮失效且无感知；`mixed` 类别同理会被污染（影响混合任务拆分提示）。
- **修复建议**（交 DeepSeek/Qoder，各配一条回归测试）：① `router.js` `autoSelect` 返回副本：`if (web) return { ...CATEGORY_MAP.live };`（`mixed` 分支同改）；② `main.js` P1-5 块不改写入参对象，改为构造新 route 对象。两处都改可互为防御。回归测试：项目群发联网触发词 → 断言之后闲聊同句仍返回 `{provider:'openai', mode:'web'}` 且发出 web 调用。
- **顺带说明**：现有集成用例「R7-A 集成：多群聊隔离…」验证了项目群内不发联网请求，但没有在**同一进程内**先项目群后闲聊地连续验证联网路由，因此没抓住这个污染；R5-A 的联网回退用例又排在多群用例之前执行。

### P1-2（高 / R7-A/B 新功能缺陷）：项目群「改名」按钮真机不可用（window.prompt 在 Electron 抛错）

- **现象**：点击左栏项目群的「改名」按钮，界面**无任何反应**——不弹输入框、不改名、无错误提示。
- **证据**：在页面挂上 `error`/`unhandledrejection` 钩子后点击改名按钮，捕获到 `rejection: prompt() is not supported.`；改名后群名不变（`r7-proj-b`）。单独探测确认：Electron 渲染进程的 `window.prompt()` **直接抛异常**（`prompt() is not supported.`），`Page.javascriptDialogOpening` 事件从未触发（不是对话框被吞，是 API 不存在）。
- **根因**：`index.html` 渲染空间列表的改名按钮用 `window.prompt('输入新群名…', s.name)` 取输入（R7-B 新增）；`prompt` 在 async onclick 内抛错 → unhandled rejection → 静默失败。单测与集成测试均未真实驱动 `window.prompt`，故 R7-B/C 均未发现。
- **影响**：多群聊的「改名」功能在打包真机上完全不可用（归档/恢复不受影响；本轮改名验证经按钮同款 IPC `spaceRename` 降级完成，后端逻辑本身正常）。
- **修复建议**（交 Gemini/Qoder，配回归）：改为应用内自定义输入（渲染层小模态框 + 确认/取消），或主进程 `dialog.showMessageBox` 无法输入、可用现有确认钩子模式扩展一个「输入框」钩子；回归测试需真实点击改名按钮并断言群名变化。

### 观察项（不阻塞验收，交 Muse 判断）

| # | 级别 | 现象 | 证据 | 建议 |
| --- | --- | --- | --- | --- |
| O1 | 低 / 文案 | 额度面板 Codex tooltip 的**周重置时间缺日期**：「周重置 19:24」——实际重置在 11-27（三天后），易被误读为当天 19:24；5h 重置（当天 15:53）显示正常 | 步骤 4 面板 DTO：weekly.resetsAtMs=1795778647000（11-27 19:24），tooltip 只显示 HH:MM | index.html `formatShortTime` 对非当日时间补「MM-DD 」前缀（主进程 `formatLocalTime` 已有该逻辑，前端没沿用） |
| O2 | 信息 / 口径 | 项目计划里 T2「独立复核」子任务按 **text 能力**执行时走的是默认模型 deepseek-flash（hostConfig 不带 model），与真正的独立复核（deepseek-v4-pro，2503B）是**两次独立调用**；第 5 步 usage.calls=3 = 写手 + T2 + 复核。该行为与 R6-F 的调用次数口径一致（同为 3 次），非本轮回归；但确认卡「预计复核调用：每轮约 1 次」的口径未包含 T2 的这次调用 | 13:29:17（647B flash）与 13:29:18（2503B v4-pro）两条 fetch 记录；round usage | 若要口径一致：T2 类 review 子任务调用时显式传 deepseekModel，或确认卡文案改为「每轮约 2 次按量调用（含子任务确认）」；交 Muse 定口径 |
| O3 | 低 / 文案 | 负责人窗口在「闲聊」空间时徽标显示「**项目群：闲聊**」——闲聊不是项目群 | 步骤 7 普通派发前徽标 | 徽标对闲聊空间显示「闲聊（不绑目录）」或仅显示群名 |
| O4 | 信息 | 压缩失败→显式降级路径被真机随机演练：闲聊正例第 2 条消息时首次压缩尝试失败（触发「摘要不可用，本次已截断 2 条」），第 3 条消息压缩成功（「已压缩 4 条」）。失败原因未细分（待压缩内容只有 2 条短消息，摘要长度下限 300B/上限约 880B，模型输出超限触发 SUMMARY_TOO_LONG 的可能性最大） | 步骤 3 步骤行顺序 + 8 个 deepseek-flash 请求 | 无需修复（行为符合设计：失败必须提示、不静默）；如要稳，可让压缩器对「摘要仍超长」先做一次内部截断重试 |
| O5 | 信息 | 祖先目录 `~/Desktop` 建群被拒的原因是「禁止选择包含 my-agent 应用的上级目录」（FORBIDDEN_FOLDER），不是嵌套校验——因为 my-agent 应用就在 Desktop 下，前置校验先命中。嵌套校验本身已由子目录用例证实 | 步骤 1 两次尝试的提示文案 | 无需修复；如想同时验证嵌套文案，可把测试项目建在不含应用的目录下 |

---

## 七、方法说明与局限（如实）

1. **原生对话框由测试钩子替代**（同 R6-D/R6-F）：本机无辅助功能权限，系统目录选择框/确认框无法真实按键驱动；改经 inspector 注入应用自带钩子，被测的是「对话框返回值之后」的全部逻辑（校验、绑定、状态机、IPC、快照、恢复）。全程钩子调用逐条记录在 [hook-log.jsonl](r7-assets/evidence/hook-log.jsonl)。
2. **sandbox-exec 测试进程未被采样捕获**：第 5 步程序测试仅 429ms，2 秒采样器抓不到（与 R6-F 相同）；隔离证据来自应用 `testResult.isolated=true` 与草稿 `isolation.available=true, mode=sandbox-exec`。
3. **压缩预算调小为内存改写**（任务板允许的「测试模式调小预算（不改代码）」）：`process.mainModule.require('./context')` 与 main.js 共享同一模块实例，改写导出的 `DEFAULT_MODEL_BUDGET_BYTES` 即时生效、测后恢复，before/after 已记录。群聊通道预算（`DEFAULT_HISTORY_BUDGET=48000`，创建时捕获）无法从外部调小，群聊压缩未真机铺量。
4. **一次驱动失误**：步骤 2 验证「清空后再问暗号」时，我在 auto 模式下调用了群聊发送助手，消息实际进了 A 的单聊（群聊通道当时未验证）；随后已用群聊模式补测（先「请只回复OK」验证通道，再问暗号 →「不知道」），结论不受影响。该失误多消耗 2 次 DeepSeek 调用。
5. **s5b 脚本的 tapsDuringRun 取数异常**（输出为空数组）：运行窗口的请求以 [fetch-tap.log](r7-assets/evidence/fetch-tap.log) 全量记录为准（13:29:17 flash / 13:29:18 v4-pro 均在），不影响结论。
6. **额度轮询器在第一次 ⌘Q 后断连**，13:03–13:19 段的 DTO 快照由 fetch-tap、进程采样与 quota.json 佐证；13:19 后恢复连续记录。
7. **Kimi 全天仅 1 次真实调用**（13:57:46 群聊发言），「≥25 秒间隔」约束自动满足；无限速发生。
8. **未验证项**：两个项目群**并行**各跑一个计划（本轮只串行跑了一个）；额度耗尽真机路径（仅单测）；群聊通道压缩真机触发；P1-2 修复后的改名按钮真机复测；B 群在改名后再次归档/恢复。
9. **[redacted] 伪影**：我的工具输出通道会把 `token=<数字>` 显示成 `token=[redacted]`，是输出通道伪影，不是应用脱敏（同 R6-F 说明）。
