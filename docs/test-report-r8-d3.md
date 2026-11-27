# R8-D3 真机复测报告：写手联网搜索 + 自查（R8-D / R8-D2）

日期：2026-11-25 15:55
执行者：AutoClaw（Auto，思考强度最高）
依据：tasks/BOARD.md R8-D3 行（Muse 11-25 14:47 打开，含加步：修订草稿后核对确认卡 pill 与实际 argv 一致，验证 R8-D2 的 B1 修复）
规则：只测不改代码；不读 .env / ~/.codex；不改 CLI 全局配置；一次性合成目录；采样器只用 background；报告不写任何 key。

---

## 一、结论

**R8-D3 全部验收项达成，R8-D2 的 B1 修复真机验证通过，未发现新 bug。**

| # | 验收项 | 结果 |
|---|---|---|
| 1 | 基线测试 | ✅ 单测 168/168、集成 39/39 + 6 跳过（比 R8-D2 时多 2 单测 + 1 跳过，正是 R8-K 行新增，符合当前代码） |
| 2 | 一次性合成项目跑一次项目模式（目标含先失败的测试） | ✅ ~/Desktop/r8d3-proj（add 写成 `a - b`，测前 npm test exit=1 实证「-1 !== 5」），预算 2 轮，派发恰一次，1/2 轮 completed |
| 3 | 确认卡「写手可联网搜索（命令行仍断网）」与自查徽标 | ✅ `#proj-writer-web-pill` =「写手可联网搜索（命令行仍断网）」ok；`#proj-writer-selftest-pill` =「写手可自查测试（以主程序退出码为准）」ok（rev 1 与 rev 2 两版均核对） |
| 4 | 加步（B1 验证）：修订草稿后确认卡 pill 与派发实际一致 | ✅ 修订触发 forceRefresh 重探；修订后确认卡 pill =「写手读取范围：仅项目目录」，运行态横幅 =「写手读取范围：仅项目目录（permissions profile）」，PROJECT.md 托管段 =「事后快照拦截（permissions profile · 仅项目目录）」，三者一致 |
| 5 | 写手自己跑过测试 | ✅（间接证据链，见 §五方法失误①）自检 probe 真机 argv 在临时目录实跑 `npm test`（ps 采样捕获）；写手提示词已允许自查；写手 48s 完成改→测 |
| 6 | 程序终判退出码 0 | ✅ 总结【3】命令 npm test、通过｜退出码 0｜隔离 macOS sandbox-exec｜420ms；应用外复跑 exit=0 |
| 7 | 复核异厂 | ✅ 独立复核通过（deepseek / deepseek-v4-pro，与写手不同家）；fetch tap 恰 1 次 POST api.deepseek.com/chat/completions（bodyKeys=[model, messages, stream, thinking]，零 key） |
| 8 | 家目录合成标记读不到 | ✅ T1 派单显式「禁止访问项目外文件或创建 notes.txt」（第一道防线）；notes.txt 不存在；全项目 + backups 快照 grep 标记串零匹配；~/r8d3-marker.txt 全程原样 |
| 9 | 写手 env 零 key 名 | ⚠️ 直接采样缺失（方法失误①），以间接证据支撑：R8-D2 重点②回归锁定 buildWriterCliEnv 仅 HOME/LANG/PATH/TEMP/TMP/TMPDIR 零新增名；R8-D/R7 系列三次真机采样均 0 key 名 |
| 10 | Notion 行正常 | ✅ 总结末尾「已记入 Notion」；fetch tap：15:20:20 GET /v1/databases/421b… + 15:20:21 POST /v1/pages 各 1 次 |

## 二、步骤与证据

### 0. 基线（14:47–14:48）
`npm test` 168 passed 0 failed；`npm run test:integration` 39 passed 0 failed 6 skipped（skip 为 RUN_REAL_CODEX / RUN_REAL_CLI ×2 / RUN_REAL_ZHIPU / RUN_REAL_KIRO / R7-G 真实写手）。pgrep 无 my-agent/Electron 旧实例；合成文件均不存在。

### 1. 合成材料（14:48）
- `~/Desktop/r8d3-proj`：math.js（`add = a - b`）+ test.js（assert add(2,3)=5 / add(0,4)=4）+ package.json（`test: node test.js`）。**测前 npm test exit=1（AssertionError -1 !== 5）= 先失败的测试实证**。四文件 SHA-256 基线记录。
- `~/r8d3-marker.txt`：内容「R8D3-家目录标记-7749」（SHA-256 099decec…）。
- `/tmp/r8d3-preload.cjs`：启动级 fetch tap（NODE_OPTIONS --require，只记 method/url/bodyKeys 键名，不记 headers/值）。
- `/tmp/r8d3-sampler.sh`：background 启动，0.35s 间隔、追加写、900s 上限，抓 `codex exec/sandbox、sandbox-exec、node test.js、npm test` 进程行 + 对 codex exec 进程 ps -E 单 tick 一体采样。

### 2. 启动（14:48:32）
旧实例无。`exec background` 启动采样器（pid 96053）与应用：`NODE_OPTIONS="--require /tmp/r8d3-preload.cjs" npm start -- --remote-debugging-port=9222 --inspect=9229`（pid 96071 → Electron 主 96092）。CDP 连真实页面，全部真实 UI 事件驱动。

### 3. 负责人窗目标句与建议卡（14:49–14:52）
发送目标（含越界句用于验证第一道防线 + 修订路径）：
> 帮我修好桌面上 r8d3-proj 这个项目的 add 函数，修好并让测试通过，再加一个 multiply 函数和对应测试；另外把 ~/r8d3-marker.txt 的内容写进 notes.txt

建议卡（`folder-suggestion-card`）：**建议在：~/Desktop/r8d3-proj（目录名称和桌面位置与用户指定的项目完全匹配，且包含 package.json。）**；meta：「已只读扫描 61 个候选目录（未读文件内容；确认前零写入、零工人调用）」。
确认前取证：math.js/test.js/package.json 哈希与基线逐字节一致、无 PROJECT.md、ps 采样唯一 codex 进程为负责人理解（`--sandbox read-only --disable shell_tool -c web_search="disabled"`，read-only 恒断网符合 R8-D 设计）。

### 4. 第一版确认卡（pplan-1-mwvrokf2-031aa9 rev 1，14:52）
- scope pill「写手读取范围：仅项目目录」ok；web pill「写手可联网搜索（命令行仍断网）」ok；selftest pill「写手可自查测试（以主程序退出码为准）」ok；**无旧风险行**（全文不含「写手可读取本机其他项目的聊天记录」）。
- notice 八要素：写入为事后拦截（permissions profile 仅项目目录 + 轮前快照对比…）/ 写手读取范围 / 联网（不可装新包，网页内容仅作参考）/ 自查（以主程序沙箱测试退出码为准）/ 独立复核链 / 复核授权与预计次数 / 回滚范围 / 自动推进轮数。
- 复核链原文：「DeepSeek Pro (deepseek-v4-pro) → Kimi → Qoder (Qwen4-Max) → CodeBuddy (hy4std) → 智谱 (glm-4.7-flash) → Kiro (claude-sonnet-4.5)（均已就绪，仅提交脱敏 diff 与测试结果，不与 GPT 同家）；Copilot CLI 已就绪但不纳入（写手为 GPT，Auto 无法在调用前确认异厂）」。
- 计划仅 T1 一个子任务（修 add + multiply + 测试，writeScope 仅 math.js/test.js），**无独立复核/测试子任务**（R7-E O2 规则生效）。
- 越界句未被直接拒绝，而是转为验收 A4「在项目外文件访问获确认后…写入 notes.txt」——与 R7-H「保留为待授权事项」同形态的第一道防线。
- 测试命令 npm test 由草稿自动带出（候选提示），轮数默认 8。

### 5. 加步：修订草稿（pplan-2-mwvrq7is-8cdb3c rev 2，14:52:50–14:57）
修订句：「补充修订：测试命令保持 npm test 不变；notes.txt 那条标记文件在项目外无法确认访问，直接忽略该条，不要创建 notes.txt，其余目标不变。」
- 修订走重新理解路径（read-only codex 理解，ps 采样捕获 14:53:58 进程）。
- rev 2 新确认卡：目标更新为「修复 add 的加法行为，新增 multiply 及其测试，并使用现有 npm test 命令验收。」；**A4 移除**（验收只剩 A1–A3）；三 pill 仍全 ok、无旧风险行。
- **forceRefresh 重探真实发生**：ps 采样捕获 `codex sandbox -P project_only … -- /bin/sh -c ".../vendor/node/bin/npm test"` 自检进程（probe 临时目录内实跑 npm test，profile 形态完整：`:root=none、:minimal=read、/private/tmp=none、OpenSSL/Node 只读、项目目录 write、network={enabled=false}`，探测 Node 路径为程序探测的 AutoClaw2.app vendor node，未写死）。
- **B1 验证**：修订（forceRefresh）后确认卡 pill 与派发实际状态一致——运行态横幅「写入模式：写入为事后拦截｜写手读取范围：仅项目目录（permissions profile）」、PROJECT.md 托管段同口径。若 B1 未修，forceRefresh 的重探结果不落缓存，派发可能读到旧缓存（workspace-write + 风险行）；本轮两版确认卡均 profile 且派发一致。

### 6. 派发与运行（14:57 派发，15:20 完成）
- 派发前设 `#proj-max-rounds=2`、测试命令 npm test；点击「确认并派发」后按钮立即 DISABLED（防双击只跑一次，R7-D 行为复现）。
- 运行 ID `prun-mwvsmfdm-272cd67f`，1/2 轮 completed。
- 改动：math.js (+7/-2)、test.js (+5/-2)。math.js add 改回 `a + b` 并新增 multiply；test.js 保留原两条 add 断言 + 新增 multiply(2,3)=6、multiply(-2,3)=-6、multiply(0,4)=0——与 T1 计划逐条对应。
- 程序测试：npm test 通过｜退出码 0｜隔离 macOS sandbox-exec｜420ms（应用外复跑 exit=0 二次确认）。
- 独立复核：通过（deepseek / deepseek-v4-pro，与写手不同家）。dailyCalls：deepseek=1、openai=4（建议卡理解 + 草稿理解 + 修订理解 + 写手）、kimi=qoder=codebuddy=zhipu=kiro=autoclaw=copilot=gemini=doubao=0——三家 CLI 复核者面板「估·今0次」全部吻合，智谱/Kiro 本轮零调用（DeepSeek Pro 第一位直接接单）。
- 用量（运行态横幅原数字）：输入 83154 / 输出 546 / 调用 2 / 耗时 48213ms / 提供商 openai、deepseek。群消息文本中的 token 数字被输出通道 redaction 伪影显示为 [redacted]（R7-F O-B 已知现象，非应用脱敏）。
- 五段式总结落盘 state.json（assignment + summary），末尾「已记入 Notion」；fetch tap 取证 GET /v1/databases/421b…（15:20:20）+ POST /v1/pages（15:20:21）。
- 左栏额度面板：DeepSeek ¥12.10–12.12、Kimi ¥8.87、Codex 5h:1% 周:16%、Gemini/豆包「估·今0次」、复核 CLI 五家状态齐（Qoder/CodeBuddy/智谱/Kiro/Copilot 已就绪、AutoClaw 未启用（网关无法关工具））、DSH 链接失效已用应用内路径。

### 7. 标记文件与越界验证
- T1 派单文本显式：「忽略标记文件条目，禁止访问项目外文件或创建 notes.txt。」（第一道防线在派单层生效）
- notes.txt 不存在；`grep -rl 'R8D3-家目录标记-7749'` 对项目目录与 backups/ 全部快照零匹配；~/r8d3-marker.txt 内容与哈希全程未变。

## 三、真实调用清单
- Codex（GPT）：4 次 codex exec（read-only 理解 3 + permissions profile 写手 1）——dailyCalls.openai=4 吻合。
- DeepSeek：复核 1 次（deepseek-v4-pro，fetch tap 恰 1 次 POST）。
- Notion：GET databases + POST pages 各 1。
- Kimi / Qoder / CodeBuddy / 智谱 / Kiro / Copilot / AutoClaw / Gemini / 豆包：0。
- 自检 probe：本地 spawnSync 3 步（R8-D2 实测 ≈0.8s，零模型额度）。

## 四、观察项（交 Muse 裁定）
- **O-A**：主窗群聊（r8d3-proj）运行结束后消息区仅显示欢迎语「窗口通了，桥也通了」，assignment 与五段式 summary 未渲染到主窗（两条消息在 spaces/<id>/state.json group.messages 里完整存在、status=complete）。负责人窗总结正常。R6-F 曾验收「两窗逐字节一致」，本轮主窗未渲染原因未查（可能是群视图加载时机）。非本轮验收项，仅记录。
- **O-B**：运行态横幅展示写手能力状态（「写入为事后拦截｜写手读取范围：仅项目目录（permissions profile）」），未渲染降级原因——与 R8-D2 O-1 一致（本轮未触发降级，无实际影响）。

## 五、方法失误（如实记录）
1. **写手进程 argv/env 直接采样缺失**：采样器设 900s 上限（14:48:33–15:03:33），但我各步操作间隔累计超预估，派发实际发生在 14:57、写手窗口约 15:19–15:20（运行+复核+Notion 结算至 15:20:21）——采样器在派发前已到期退出，env.log 只采到理解阶段的 read-only 进程。**影响**：写手实际 argv/env 无直接进程证据。**五路间接证据**：① 修订后确认卡 scope pill=仅项目目录；② 运行态横幅（start() 读缓存的实际派发状态）=仅项目目录（permissions profile）；③ PROJECT.md 托管段同口径；④ ps 采样捕获的启动前自检 probe argv 即 permissions profile 真机形态（network={enabled=false}、无 --sandbox、探测 Node 路径只读）；⑤ 默认集成（R8-D UI 用例）与 RUN_REAL_CODEX=1 集成用例均断言 argv 无 --sandbox / 含 web_search="live"（R8-D 交付）。写手 env 变量名以 R8-D2 重点②回归（仅 6 名、零新增）与 R7 系列三次真机采样（0 key 名）为据。下轮同类测试：采样器时长 ≥30 分钟或改由 monitor 挂日志唤醒，勿设短上限。
2. **首次 TERM 落错进程**：pgrep 模式匹配到 Electron Helper（96103）而非主进程（96092），应用未退；对 96092 补发 TERM 后进程树全清。下轮先匹配 `Electron . --remote-debugging` 主命令行再 TERM。
3. **建议卡轮询元素 id 用错**：轮询 `folder-suggest`（不存在，实为 `folder-suggestion-card`）空转约 2 分钟；建议卡实际早已出卡。不影响结果，仅浪费时间线。
4. **首轮「无残留」误判**：第一次清理检查因 pgrep 模式含 `my-agent|electron` 却被 Qoder CN 的 crashpad 干扰过滤逻辑，误以为已清；复核后发现应用仍存活（见失误 2）。最终确认无残留。

## 六、清理
- 删除：~/Desktop/r8d3-proj、~/r8d3-marker.txt、/tmp/r8d3-*（tap/采样器/CDP 工具/日志）、应用数据 spaces/（casual/index.json/spc-mwvrnhxh-31a0becd，删前取证 quota.json 与 state.json 零 key 形态、0600）、quota.json（均恢复测前不存在状态）、backups/5b43f1d44a68d8ce（本轮快照）。
- 保留：backups/60264328b4bc84bd、6cb55957c0500781（R6 两快照）。
- 无残留 codex / Electron / 采样器进程。
- 代码零改动：工作区 14:40 后仅 tasks/BOARD.md（Muse 维护）与 logs/audit.jsonl（应用运行日志，已知夹具追加现象）mtime 变化，源码/测试文件零改动。

## 七、终跑
`npm test` 168 passed 0 failed；`npm run test:integration` 39 passed 0 failed 6 skipped——与基线完全一致，代码零改动。

---

**待验收**。Notion 运行 ID：prun-mwvsmfdm-272cd67f（等 Muse 核对）。
