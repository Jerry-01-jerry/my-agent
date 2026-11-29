# 任务板（负责人 Muse 维护，所有 AI 只看这张表）

## 规则（每个 AI 必须遵守）
1. 按你**所在的软件**找自己的行（ChatGPT/Codex → GPT；DeepSeek App/DSH → DeepSeek；Qoder → Qoder；Kimi/Kimi Code → Kimi；AutoClaw → AutoClaw；Antigravity/Gemini → Gemini；Kiro → 智谱）。
2. 动手前先回复一句：“我是 X，我的任务是 ……，依赖状态 ……”。
3. 状态不是 `可做`，或依赖的行不是 `完成` → 只回复“等待：依赖 X 未完成”，**不改任何文件**。（依赖栏写了「初验通过（待验收即可）」的，依赖行处于 `待验收` 就算满足。）
4. 只改自己行列出的文件，不碰别人的行。开工前重新读一遍要改的文件，别人可能刚改过。
5. 做完：跑 `npm test` 和 `npm run test:integration`（串行，不要并行），结果写进自己行的交付文件，再把本表自己行的状态改成 `待验收`。只有 Muse 能改成 `完成`。**没有交付文件 = 没做完。**
6. 不读、不写 `.env`，不读任何登录凭证文件。
7. （老板 11-25 20:59 定，比赛留存用）交付文件开头必须有「起因 / 改了什么」两段：起因写这行为什么要做（哪个问题、哪次测试暴露的）；改了什么按文件逐条写，修 bug 的写根因 → 修法 → 回归测试名。Muse 验收时把摘要追加进 `docs/dev-log.md`。
8. （11-27 起项目已是 git 仓库）**不许运行任何 git 命令，连只读的 git status 也不行**（commit / reset / checkout / stash / clean / push 等都不行），也不许改 `.git/` 和 `.gitignore`。提交由老板在 Muse 验收后统一做。（Muse 11-27 20:00 澄清：本条只管对 my-agent 仓库本身的 git。npm test 里旧用例在系统临时目录自建的临时 git 仓库不算违规，**不要跳过或拦截这些用例，不许加任何拦 git 的预加载**，照常跑全量。）
9. （Muse 11-28 00:45 定）单独直跑某个测试文件（`node test/xxx.js`）时，文件开头必须先加载 `test/_isolate-env.js`，否则会读到真实 `.env`；新建测试文件必须有 `require.main` 直跑入口、开头加载隔离、结尾打印 `N passed, M failed`。只认打印了计数的测试证据。

## 已完成的行和规划行在哪（接活不用读）

- 第二轮到 R9-E：`tasks/BOARD-archive.md`。
- R9-F 到 R10-CR：`tasks/BOARD-archive-r9.md`。
- R11-C1F、B、BR、C2、C2R（11-29 完成）：`tasks/BOARD-archive-r11.md`（11-29 整表原文快照）。
- R11-D、DR、E、ER、F、FR、FF、FFR、FG、FGR、FH、FHR、FI、FIR（11-29 完成）：`tasks/BOARD-archive-r11b.md`（11-29 13:46 整表原文快照；快照里 F 链几行状态还是「待验收」，以本行为准，均已完成）。
- R11-G1、G1R、G2、G2R、GF、GFR、GF2、GF2R、GF3、GF3R、GF4、GF4R、H（11-29 完成）：`tasks/BOARD-archive-r11c.md`（11-29 19:40 整表原文快照；快照里 H 状态是「待验收」，以本行为准，已完成）。
- R10-CF 到 R11-C1R（R10 全链 + R11-A/AR/AF/C1/C1R）以及所有规划行（沙盒 Glob/Grep、负责人补充能力、项目群绑定负责人、连接器、国内外壳写手接入、界面办公室总览 + 圆桌会议室、负责人听懂人话、R9 规划、搁置的 R9-P6WF3b）：`tasks/BOARD-archive-r10.md`（11-28 23:50 整表原文快照）。Muse 开新行时会把需要的要求直接写进行里。
- 现行基线（11-29 R11-GF4 后）：单测 785/0、集成 46 passed + 7 skipped；七个 r11 专项（dependencies 15 / plan 12 / scope 18 / tests 26 / recovery 14 / integration 55 / role-run 31）全部已注册进 `test/unit.js`。R11 架构定稿 `docs/round11-role-split-arch.md`。R11-H 全链验收 `docs/review-r11-implementation.md`：**模块与控制面离线通过，但生产执行流水线未接线**（分工卡批准后没有真正启动写手→冻结复算→盲测→合并→发布；合并执行器只在测试模式注入；重启续撤无自动入口与基线快照），分工功能生产仍默认关。

## 第十一轮：按项目分工（当前）
| 行 | 谁 | 模型 | 任务 | 只改这些文件 | 依赖 | 状态 | 交付文件 |
|---|---|---|---|---|---|---|---|
| R11-I0 | GPT | Codex · GPT-6.2 Sol · **高**（新对话） | **R11 生产编排接线设计（只写文档）**。起因：R11-H（docs/review-r11-implementation.md 第 2 节 P2-1/P2-2/P2-3 + 第 5 节已知残留）证明各模块与卡/双窗控制面已通过，但架构第 8 节没有「批准后真正把模块串起来跑」的那一行。请出一份接线设计 `docs/round11-orchestration.md`，要求：① 画出生产调用链：分工卡批准 → 按 C2 建私有副本并在沙盒启动写手（CLI 写手走冻结复算、我方文件工具写手走写前拦截）→ 冻结后 C1 重排/新边触发差额卡 → D 盲测 → E 归因与恢复 → F 同树证据 → 合并卡 → 生产合并执行器 publishOnce；每一步写清调用哪个现成函数（给文件:行号）、谁持有状态、失败走哪条码，**只复用现成模块，不重写**。② P2-2：分级证据与厂商选择必须由宿主从可信基线和实装适配器资料生成，渲染端传来的 tier/分类/厂商一律不信；`dispatchAllowed:false` 必须挡批准；写清实际回显后二次复验落在哪一步。③ P2-3：应用启动时自动扫各绑定 journal 并续撤；发布前先拍快照，把真实 baselineSnapshot 交给续撤（不能再固定传 null）。④ 把 GF4R P2（首次审批与迟到回放批准项类型判定不一致）与 P3（并发重复响应覆盖结案审计）一并写进合并执行器接线的修法。⑤ 拆实现行：给出 2–4 行建议（每行独占文件、依赖、验收与变异点、真机测试点），注明哪些行可并行；执行者池＝DSH Flash（写）、Codex（复核或写，不写安全类）、Gemini 12-03 前不可用、Kiro 12-01 前不可用，写手≠复核厂商。⑥ 写清上线条件：全部接线行验收后再跑一次 H 式全链验收，通过才登记生产准入清单。只读代码、只写这一份文档和改本行状态。不跑 git、不读 .env、不改任何代码/测试/界面文件。 | docs/round11-orchestration.md | R11-H 完成 | 完成 | docs/round11-orchestration.md |
| R11-I2 | DeepSeek | DSH · DeepSeek V4.1 Flash · High（新会话） | **卡控制器：统一审批 + 只结案一次**。按 `docs/round11-orchestration.md` 第 4 节第 3、4 条和第 6 节 I2 行做：① 计划批准按 spaceId+bindingEpoch+modeRevision+planId+revision 原子认领一次运行，`dispatchAllowed !== true` 返回 `CLASSIFICATION_INCOMPLETE` 且不写已批状态（第 2 节第 3 条）；② GF4R P2：首次/并发/迟到回放共用一个严格解析批准项的入口（只收非空白字符串数组，对象/混合/空白/多项/缺项一律 SENSITIVE_OP_UNAPPROVED）；③ GF4R P3：只有实际发布赢家（published:true 且非 duplicate）写结案审计，重复成功只回原回执、不改任何状态；保留 GF4 的新卡/作用域守卫。宿主依赖（I1 证据、I3 发布执行）先用受控假依赖。变异至少 3 条（回放把对象转键、重复成功覆写审计、旧响应清新卡）。**开工不要跑任何 git 命令，包括 git status；不许拦 git、不许屏蔽任何测试；做完记得把本行状态改成待验收。** | project/role-run.js、test/r11-role-run.js、docs/handoff-r11-i2.md | R11-I0 完成 | 待验收 | docs/handoff-r11-i2.md |
| R11-I2R | GPT | Codex · GPT-6.2 Sol · 中（新对话） | 复核 R11-I2：逐条核对第 4 节第 3、4 条与认领/挡批准；亲跑 npm test + 集成 + r11-role-run；**变异必须你自己在 /tmp 副本里亲手做并贴出计数，不许抄交付文件**。Muse 初验点名两处必查：(a) role-run.js 约 1577–1581 行证据作用域只在字段 `!== undefined` 时才比对，宿主证据省略 spaceId/planId/revision/bindingEpoch/modeRevision 是否就放行——判断是否须改成五项必填；(b) 约 1546–1553 行未注入 getDispatchEvidence 且卡上无结论时走 legacy 放行，确认生产路径不可达或必须由 I1 堵死。只读代码，只写报告和改本行状态；不跑 git、不读 .env。 | docs/review-r11-i2.md | R11-I2 初验通过（待验收即可） | 完成 | docs/review-r11-i2.md |
| R11-I2F | DeepSeek | DSH · DeepSeek V4.1 Flash · High（**回 I2 原会话**） | **修 I2R 两条**（见 docs/review-r11-i2.md「必查 (a)」与「迟到回放仍改错误状态」）：① `resolvePlanDispatchGate` 宿主证据的 spaceId/planId/revision/bindingEpoch/modeRevision 五项**必须全部存在且与当前作用域精确相等**（缺任一项→ CLASSIFICATION_INCOMPLETE / EVIDENCE_SCOPE_MISMATCH，不写已批、不认领；合法 modeRevision:0 须放行）；② 迟到回放成功分支不得改 lastLockError 或任何状态，只回原回执。回归：逐项省略×5 + 全省 + 错值×5 + modeRevision:0 合法；解锁后迟到回放的状态快照断言。变异至少 2 条（恢复 `!== undefined` 跳过、回放重新清 lastLockError）。legacy 无证据放行、IPC 原样转发、旧 claimId 派发三条**不在本行**，归 I1/I4。**开工不要跑任何 git 命令，包括 git status；不许拦 git、不许屏蔽任何测试；做完记得把本行状态改成待验收。** | project/role-run.js、test/r11-role-run.js、docs/handoff-r11-i2f.md | R11-I2R 完成 | 可做 | docs/handoff-r11-i2f.md |
| R11-I2FR | GPT | Codex · GPT-6.2 Sol · 中（回 I2R 原对话） | 复核 R11-I2F 两条；重跑你的 i2r-scope-check 补测（应只剩归 I1/I4 的 2 项失败）；亲跑 npm test + 集成 + r11-role-run；**变异必须你自己在 /tmp 副本里亲手做并贴出计数，不许抄交付文件**。只读代码，只写报告和改本行状态；不跑 git、不读 .env。 | docs/review-r11-i2f.md | R11-I2F 初验通过（待验收即可） | 等待 | docs/review-r11-i2f.md |
| R11-I3 | DeepSeek | DSH · DeepSeek V4.1 Flash · High（新会话） | **生产发布、快照与逐绑定续撤**。按设计第 4 节第 1、2 条、第 5 节和第 6 节 I3 行做。I2 验收后开。 | project/role-integration.js、project/snapshot.js、workers/qoder-writer.js、新 project/role-publish-host.js、test/r11-role-integration.js、docs/handoff-r11-i3.md | R11-I2 完成 | 等待 | docs/handoff-r11-i3.md |
| R11-I1 | DeepSeek | DSH · DeepSeek V4.1 Flash · High（新会话） | **可信提案、适配器证据与主进程入口**。按设计第 2 节和第 6 节 I1 行做（含实际回显二次复验；qoder-writer.js:1250 用请求模型回填的不算回显）。**I2R 移交：① 准入开启时 getDispatchEvidence 必须注入，证据源缺失/不可用/结论缺失一律拒批（堵 role-run.js legacy 分支，补「准入已开而证据源未接」负例）；② main.js:1520 批准项原样转发，保留 undefined 与显式非数组的区别，补双窗 IPC 回归。**I3 验收后开。 | main.js、workers/index.js、新 project/role-host-evidence.js、新 test/r11-role-host-evidence.js、docs/handoff-r11-i1.md | R11-I3 完成 | 等待 | docs/handoff-r11-i1.md |
| R11-I4 | DeepSeek | DSH · DeepSeek V4.1 Flash · High（新会话） | **批准到同树证据的编排 + Electron 串接**。按设计第 1、3 节和第 6 节 I4 行做。**I2R 移交：真实写手启动前必须复验当前已批卡、绑定、模式与认领完整对应（卡失效后旧 claimId 仍能 markPlanDispatched，须堵住并加回归）。**I1–I3 验收后开。 | project/run.js、project/test-runner.js、新 project/role-execution.js、test/integration.js、test/unit.js、test/r9-isolation.js、docs/handoff-r11-i4.md | R11-I1、I2、I3 完成 | 等待 | docs/handoff-r11-i4.md |
| R11-HV2 | GPT | Codex · GPT-6.2 Sol · 中（新对话） | 接线后全链复验（H 式），按设计第 7 节。 | docs/review-r11-production.md | R11-I4 完成 | 等待 | docs/review-r11-production.md |
