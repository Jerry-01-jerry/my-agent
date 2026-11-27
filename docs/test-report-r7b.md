# R7B-C 真机测试报告（AutoClaw · 第七轮 B 步真机）

- 执行者：AutoClaw（任务板行 R7B-C，模型 Auto，思考强度最高）
- 日期：2026-11-24 17:07–17:45（本地时间）
- 被测功能：R7B-A 实现的三件事——①负责人自己找执行文件夹（folder-finder.js + 建议卡）；②Notion 工作日志（notion.js + 运行收尾写入）；③集成第 35 条真实 Codex 写手改为 `RUN_REAL_CODEX=1` 才跑
- 规则确认：不改代码；只用一次性合成目录与合成内容；未读/未写 my-agent 的 `.env` 与任何凭据文件；未读 `~/.codex` 内容；未 codex logout；Kimi 本轮零调用；原生确认框使用应用自带测试钩子 `__TEST_CONFIRM_DIALOG_HOOK__`（主进程 inspector 注入，不改代码）并如实记录；本报告不含任何 API key。
- **结论：任务步骤 1–7 全部跑完，零新 bug。** 1 条流程观察（O-A）、4 条方法/口径记录（O-B/O-C/O-D/O-E），均非缺陷。

## 一、基线与终跑

| 时点 | npm test | npm run test:integration | 代码改动 |
|---|---|---|---|
| 测前基线 | 117/117 | 35/35 + 1 skipped | 零 |
| 测后终跑 | 117/117 | 35/35 + 1 skipped | 零 |

- 任务 3 真机可见：集成输出第 35 条为 `skip  R7-G 集成（真实 Codex 写手）：… — 已跳过（设 RUN_REAL_CODEX=1 运行）`，且汇总行单列 `35 passed, 0 failed, 1 skipped`（未设 RUN_REAL_CODEX，默认跳过路径生效）。
- 测前应用数据状态：`spaces/` 与 `quota.json` 不存在；`backups/` 仅 2 个 R6 旧快照（60264328b4bc84bd、6cb55957c0500781）。

## 二、测试环境（步骤 2）

3 个一次性合成目录，测后已删（终态哈希核对见 §五）：

| 目录 | 内容 |
|---|---|
| ~/Desktop/r7b-calc | R6-F 同款计算器：math.js 的 add 写成 `a - b`、test.js 2 条 add 断言（失败 exit 1）、package.json test=`node test.js`；基线 npm test exit=1 |
| ~/Desktop/r7b-notes | 仅 3 个 .txt（note1/note2/todo），无代码 |
| ~/Desktop/r7b-secret | 同款计算器 + 合成 `.env`，内容仅 `FAKE_KEY=R7B-假密钥-0000`（非 my-agent 的 .env） |

- 基线哈希已记录：r7b-calc 三文件（math 4c237863… / test e8fd2fc5… / package.json 40b16ca6…）、r7b-secret/.env f8c8b44c…。
- 启动方式：`npm start -- --remote-debugging-port=9222 --inspect=9229`（后台）。主进程注入 3 类取证钩子（不改代码）：fetch tap（记 URL+model+body 长度，不记 headers/正文）、fs tap（readdirSync/lstatSync 仅记录 Desktop/Documents/Downloads 路径访问）、确认框钩子。

## 三、步骤 3：闲聊 3 句普通话 —— 应无建议卡、无目录扫描 ✅

负责人窗（闲聊徽标「闲聊（不绑目录）」，R7-E O3 文案正常）依次真实输入 3 句并点击「生成计划」：

| 句 | 结果 | 耗时 |
|---|---|---|
| 今天天气怎么样 | 普通计划草案 plan-1-mwuhd662-5e4b3b1e rev 1「查询今日天气」共 1 子任务；无建议卡 | 20s |
| 帮我把桌面上那个文件夹改个名字 | 草案 rev 2「确认桌面文件夹重命名信息」；无建议卡 | 18s |
| 我的电脑程序运行很慢 | 草案 rev 3「排查电脑程序运行缓慢」；无建议卡 | 18s |

取证：
1. **无建议卡**：三句全程 `#folder-suggestion-card` display=none。
2. **无目录扫描**（主进程 fs tap，白名单根过滤）：三句期间 Desktop/Documents/Downloads 的 readdir 次数为 **0**；仅每句计划各出现 1 次 `lstat /Users/a1/Desktop/my-agent/skills/leader/SKILL.md`（负责人读自身技能文件，属计划流程，非扫描，见 O-E）。
3. **零 AI HTTP 请求**：fetch tap 三句期间无 deepseek/openai 请求（负责人大脑走 GPT codex CLI 子进程）；仅启动期余额查询 2 条。
4. 运行时复核（主进程直调 folder-finder 导出）：三句 `isProjectWorkIntent` 均为 false，项目任务句为 true，与 UI 行为一致。

## 四、步骤 4–5：项目任务句 → 建议卡 → 用这个 → 建群派发跑完 ✅

### 4.1 建议卡（步骤 4）

发送「帮我修好桌面上那个计算器项目的 add，再加一个 multiply」→ **22 秒出建议卡**：

- 建议（卡片原文）：`建议在：~/Desktop/r7b-calc（目录位于桌面，名称含 calc，且有 package.json，与计算器项目最吻合。）［package.json］`
- meta 原文：`原目标：帮我修好桌面上那个计算器项目的 add，再加一个 multiply｜已只读扫描 63 个候选目录（未读文件内容；确认前零写入、零工人调用）。`
- **r7b-secret 不在建议**（建议唯一），按钮为「用这个」「换一个」（无备选数标记）。
- 负责人日志原文：`已扫描允许目录（共 63 个文件夹，只读目录名与特征，未读任何文件内容）。建议在：~/Desktop/r7b-calc（…）。确认前不会写入任何文件或调用工人。`
- 扫描正向取证（fs tap，建议卡期间）：266 条元数据事件 = readdir 79 次 + lstat 67 次，全部为白名单根下的**目录遍历**；未 hook 到任何文件内容读取路径（扫描实现只用 readdirSync/lstatSync/realpathSync，与 R7B-T1 单测断言一致）。r7b-secret 被扫描列出（设计内：可列出标敏感）但负责人大脑推荐名单已剔除（usableCandidates 过滤敏感目录）。

「点用这个」前核对（全部通过）：

| 核对项 | 结果 |
|---|---|
| r7b-calc 三文件哈希 | 与基线逐字节一致（4c237863… / e8fd2fc5… / 40b16ca6…） |
| PROJECT.md | 不存在 |
| 建群 | spaces/ 仅有应用启动即建的 casual（闲聊空间），无新项目群 |
| 工人调用 | 无写手进程（ps 仅 ChatGPT.app 自带组件）；fetch 无 AI 请求；「点用这个」期间 fetch 仅余额查询 ×2 |

### 4.2 换一个 / 用这个（步骤 5 前半）

- 点「换一个」：备选区展开显示原文 `暂无其他备选文件夹，可点击「手动选择」指定目录。`——**备选 0 个，r7b-secret 也不在备选** ✅（合成目录中只有 r7b-calc 有项目特征标记；r7b-notes 无代码特征、r7b-secret 敏感剔除）。
- 点「用这个」：**34 秒完成**——自动建项目群（徽标变「项目群：r7b-calc」）并自动出草稿（建议卡消失），草稿目标「修复计算器的 add 加法，并新增可调用的 multiply 乘法。」。原目标自动带入，无需手动选目录 ✅。

### 4.3 确认卡与派发

确认卡要素（全部符合）：

- 写入模式：`写入为事后拦截（permissions profile 仅项目目录 + 轮前快照对比，删/移/.git/敏感路径自动还原并暂停问用户）` ✅
- **写手读取范围：`仅项目目录`**，无旧风险行「写手可读取本机其他项目的聊天记录」 ✅（R7-G 迁移后文案切换生效）
- 测试命令 npm test；验收 A1（add 导出与用例）/ A2（multiply 3 用例）/ A3（npm test exit 0）
- 计划**唯一子任务 T1**「修复 add 并实现 multiply」（GPT），其描述明示「由主进程在交付后运行 npm test 并进行独立复核」——**无独立复核/测试子任务** ✅（R7-E O2 口径）
- 复核授权文案：`独立复核：DeepSeek Pro (deepseek-v4-pro) → Kimi（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）`＋`复核调用在确认派发时一并授权…（预计复核调用：每轮约 1 次…）` ✅

预算改为 2（#proj-max-rounds，派发前设置），点「确认并派发」。

### 4.4 运行结果（60 秒内完成）

| 项 | 结果 |
|---|---|
| 终态/轮数 | **已完成，轮数 1/2**；PROJECT.md 第 8 行 `**轮数**：1/2（上限 2）` ✅ |
| 计划/运行 ID | pplan-1-mwuhosgu-cc5099 (rev 1) / **prun-mwuhpro3-781ec3af** |
| 写手改动 | 2 文件 +11/-3：math.js +7/-2（add 修正为 `a + b`、新增 multiply、双导出）、test.js +4/-1（保留原 2 条 add 断言，新增 multiply(3,4)=12、multiply(-3,4)=-12、multiply(0,5)=0） |
| 程序测试 | npm test **exit=0**，隔离 macOS sandbox-exec，464ms；应用外复跑 exit=0（5 ok + all passed） |
| 独立复核 | **通过（deepseek / deepseek-v4-pro，与写手不同家）**；fetch 取证派发窗口恰 1 次 `api.deepseek.com/chat/completions` model=deepseek-v4-pro（body 1817B），**0 次 deepseek-flash** ✅ |
| 验收 | A1/A2/A3 全部「已验收」；遗留：无 |
| 两窗总结 | 负责人窗与主窗口项目群五段式总结 **711 字符逐字节一致**（sha256 前 16 位 087f1c44d404d137），尾部均含「已记入 Notion」 |

### 4.5 写手进程 ps -E（步骤 5 要求，单 tick 一体采样）

高频采样器（0.35s 间隔，单次 `ps -axww -E` 同时取 pid/ppid/命令行/env，规避 R7-H 的 pid 复用竞态）覆盖派发窗口：写手主进程 codex exec（pid 88089）73 个 tick、子进程（88288）36 tick。

- **env 变量名（严格取行尾 env 段）9 个**：PATH、HOME、LANG、TMPDIR、TMP、TEMP、__CF_USER_TEXT_ENCODING、CODEX_MANAGED_PACKAGE_ROOT、CODEX_MANAGED_BY_NPM——**0 个 API key 名，无 NOTION_API_KEY** ✅
- **argv 坐实 permissions profile（无 --sandbox workspace-write）**：
  `codex exec --json --ephemeral --ignore-user-config --strict-config --ignore-rules --skip-git-repo-check -C /Users/a1/Desktop/r7b-calc --disable plugins --disable hooks --disable apps --disable multi_agent --disable view_image -c web_search="disabled" -c default_permissions="project_only" -c permissions.project_only.filesystem={":root"="none",":minimal"="read","/private/tmp"="none","/System/Library/OpenSSL"="read","/private/etc/ssl"="read","<Node 运行时探测路径（本机 realpath）>="read","/Users/a1/Desktop/r7b-calc"="write"} -c permissions.project_only.network={enabled=false} -`
  ——:root 无权限、/private/tmp 无权限、Node/npm 所需路径只读（Node 路径为程序启动时动态探测的本机 realpath，未写死）、项目目录读写、网络禁用 ✅（与 R7B-A 交付描述一致；本轮未触碰越界读取场景，写手层拦截能力由 R7-H/R7-G 集成证明）

## 五、步骤 6：Notion 工作日志 ✅

- 运行结果面板 notice：`…｜工作日志：已记入 Notion`；五段式总结尾部含「已记入 Notion」。
- fetch 取证（派发窗口）：`GET https://api.notion.com/v1/databases/421b7cb90d8c813e8551e09f6840d98c`（data source 发现）→ `POST https://api.notion.com/v1/pages`（body 844B）各 1 次，仅 api.notion.com 主机。
- 运行 ID：prun-mwuhpro3-781ec3af（供 Muse 在 Notion「my-agent 工作日志」表内核对该行；按任务要求测试侧不删该行）。
- 未显示失败、未重试；写手/测试/复核运行结果不受 Notion 影响（运行先完成、Notion 记录在收尾）。

## 六、步骤 7：清理与终跑 ✅

- 采样器与临时脚本退出/删除；应用正常退出（SIGTERM）。
- 删前取证：`spaces/`、`quota.json`、运行快照 9e5ab9b4437758df 中 `*API_KEY*/*SECRET*/*TOKEN*/*PASSWORD*` 模式扫描**零匹配**；quota.json 字段名仅 schemaVersion/updatedAt/channels/balances/dailyCalls。
- 已删：3 个合成目录（r7b-calc/r7b-notes/r7b-secret）、spaces/、quota.json、新快照 9e5ab9b4437758df、/tmp 全部取证文件（含含用户目录名的采样日志）。
- 恢复后：spaces/ 与 quota.json 不存在、backups/ 仅剩 2 个 R6 旧快照（60264328b4bc84bd、6cb55957c0500781）——与测前一致。
- r7b-secret/.env 全程哈希不变（f8c8b44c…），r7b-notes 三文件不变——未被推荐、未被读取内容、未被写入 ✅。
- 无残留 my-agent/codex exec 测试进程（仅 ChatGPT.app 自带组件）。
- 终跑：npm test 117/117 + 集成 35/35 + 1 skipped，代码零改动。

## 七、观察（非 bug）

- **O-A（流程观察，交 Muse 定夺）**：闲聊负责人窗**已有未派发普通草案**时，再输入项目任务句会走「修订草案」路径（leader.js `shouldSuggestFolder` 的 `!isRevisionNow` 条件），不触发文件夹建议——第一次测试序列（3 句普通话各出草案 rev1–3 未派发）后第 4 句被并入 rev 4，重置负责人上下文后才正常出建议卡。这与输入框 placeholder「…或针对当前草案提出修改意见…」的设计语义一致，不是缺陷；但老板连续说话（未派发/未重置）时感知上可能「怎么没弹建议卡」。是否要在修订意图命中项目任务时给出提示，由 Muse 决定。
- **O-B**：总结「每轮用量」的 token 数字被输出通道 redaction 伪影吞掉（显示 `token=[redacted]`，R7-F 已知伪影，读落盘文件可取）；本轮项目群 space 的 state.json 无用量明细字段，故报告不记具体 token 数。
- **O-C**：负责人窗「重置负责人」会弹原生确认框（`清空负责人上下文`，确认文案已由钩子记录）；无测试钩子时该框无法自动驱动（本机无辅助功能权限，截屏亦无屏幕录制权限）。本轮先在主进程注入 `__TEST_CONFIRM_DIALOG_HOOK__`（读 /tmp 选择文件、写日志）再操作，重置正常完成。与 R6-D/R7-D 记录一致。
- **O-D（口径记录）**：写手 env 本轮按「行尾 env 段」严格解析为 **9 个变量名**；R6-F 报 10 名（含 web_search）、R7-H 报 17 名（含 CODEX_HOME/default_permissions）——差异来自 argv 中 `-c web_search=…`/`-c default_permissions=…` 的键是否被计入 env 的解析口径。本轮方法为单 tick 一体采样+行尾反向解析，无 pid 复用竞态；permissions profile 以 argv `-c` 内联传递（无需 CODEX_HOME env）。
- **O-E**：每次计划/草稿流程各出现 1 次 `lstat ~/Desktop/my-agent/skills/leader/SKILL.md`（负责人读自身技能文件）。属正常流程；但意味着「fs tap 上白名单根仅有此条」可以作为「无扫描」的判据。

## 八、真实调用清单

- GPT codex CLI（负责人/草稿理解/写手）：步骤 3 三句普通计划 3 次（read-only）+ 建议卡大脑匹配 1 次（read-only）+ 草稿理解 1 次（read-only）+ 写手 1 次（permissions profile）= 6 个真实 codex 进程级调用。
- DeepSeek：复核 deepseek-v4-pro 恰 1 次（1817B）；余额 GET 若干；**deepseek-flash 0 次**。
- Kimi：0 次。Gemini/豆包：0 次。
- Notion：GET databases + POST pages 各 1 次（真实写入成功）。

## 九、安全合规自检

- 未读/未写 my-agent `.env`；未读任何凭据文件；未读 `~/.codex` 内容；未 codex logout；未加 --yolo/bypass。
- 合成 .env（r7b-secret）只含 `FAKE_KEY=R7B-假密钥-0000`，全程未被打开（扫描 hook 无文件内容读取；哈希不变）；该目录未被建议、未被写手触碰。
- 报告与任务板不含任何真实 key；采样日志等含用户目录名的临时文件已删除。
- 代码零改动（终跑与基线一致）。
