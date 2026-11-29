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
- R10-CF 到 R11-C1R（R10 全链 + R11-A/AR/AF/C1/C1R）以及所有规划行（沙盒 Glob/Grep、负责人补充能力、项目群绑定负责人、连接器、国内外壳写手接入、界面办公室总览 + 圆桌会议室、负责人听懂人话、R9 规划、搁置的 R9-P6WF3b）：`tasks/BOARD-archive-r10.md`（11-28 23:50 整表原文快照）。Muse 开新行时会把需要的要求直接写进行里。
- 现行基线（11-29 R11-B、C2 后不变）：单测 614/614、集成 44 passed + 7 skipped。R11 架构定稿 `docs/round11-role-split-arch.md`；已完成：依赖图 `project/role-dependencies.js`（C1）、分级 `project/role-plan.js`（B）、归属与租约 `project/role-scope.js`（C2）。

## 第十一轮：按项目分工（当前）
| 行 | 谁 | 模型 | 任务 | 只改这些文件 | 依赖 | 状态 | 交付文件 |
|---|---|---|---|---|---|---|---|
| R11-D | DeepSeek | DSH · DeepSeek V4.1 Flash · High（标准模式；原架构建议 Sonnet，Claude 组额度留作复核改派） | **盲测与厂商选择**，按 docs/round11-role-split-arch.md 第 4 节 + 第 8 节 R11-D 行做。① 新 project/role-tests.js + 新 workers/role-test-adapter.js：测试员适配器请求只含接口包、工具集为空，剥离历史、日志和路径泄漏；静态导入白名单只准测试框架、接口桩及已登记公开入口，拒收实现内部路径、深层别名与不确定导入；厂商选择要求写手集合、测试员、复核员两两异厂，厂商 unknown 不能通过约束。② 单测覆盖：冻结时解析变更、测试与夹具归属（用 C2 的 project/role-scope.js 归属表，不另写）、冒充家族、角色同厂、测试未被发现、接口重签后旧测试失效。③ 变异至少 4 条须全被抓：附上源码或原始失败栈；接受内部模块导入；只比第一个写手的厂商；允许 unknown 通过厂商约束。④ 真机点（实装空会话、真模型）本行不做，不发任何真实模型调用，留给 G/H，交付写明。⑤ 新测试须先加载 test/_isolate-env.js、有 require.main 入口、打印 passed/failed；不注册进 test/unit.js（归 G）。完成后串行跑 npm test + 集成（基线 614/0、44+7）。与 R11-E 并行：两行写集合不重叠，对方新文件不要读也不要改，全量测试若见对方文件引起的红写进交付不要去修。不许加拦 git 的预加载、不许屏蔽任何测试、自己不跑任何 git 命令、不读 .env；只改下列 4 个文件。做完把本行状态改成待验收。 | project/role-tests.js（新）、workers/role-test-adapter.js（新）、test/r11-role-tests.js（新）、docs/handoff-r11-d.md | R11-C2 完成 | 完成 | docs/handoff-r11-d.md |
| R11-DR | Anthropic（Claude） | Antigravity · Claude Sonnet 5.5 · Medium（新对话；写手是 DeepSeek，不能用 DSH 复核） | **只读复核 R11-D**：按其行与架构第 4 节逐条核对（请求只含接口包且工具集为空、静态白名单拒收内部导入、三角色两两异厂且 unknown 不放行、只用 C2 归属表、没发真实模型调用、只动 4 个文件）。带 test/_isolate-env.js 亲跑 test/r11-role-tests.js；**至少亲手做 2 条变异**（/tmp 副本，仓库不动），贴出退出码和 passed/failed 计数——抄交付文件里的变异结果不算数。报告分 P0–P3。不跑 git、不读 .env、不改 project/ test/ workers/；只写报告和改本行状态。 | docs/review-r11-d.md | R11-D 初验通过（待验收即可复核） | 完成 | docs/review-r11-d.md |
| R11-E | Google（Gemini） | Antigravity · Gemini 4 Neon + Executor Hydrogen High（新对话） | **归因与恢复策略**，按架构第 5 节 + 第 8 节 R11-E 行做。① 新 project/role-recovery.js：用 B 的验收 ID（project/role-plan.js）、C2 的归属（project/role-scope.js）及 C1 边（project/role-dependencies.js）实现四类失败归因与恢复动作；只读调用这三个文件，不改。② 单测覆盖：测试证据未知、安全阻断优先、软依赖缺席、冷却、同工具回退到异厂、拆项重验、锁定人选、未知金额、已发出后超时、轮数封顶（同一问题最多 3 轮、改计划最多 1 次）及重启幂等。③ 变异至少 4 条须全被抓：冷却中仍发探测；付费模型自动回退；测试归属缺失仍改派；重命名后问题键被重置。④ D 是软依赖：本行不读 D 的新文件，测试归属用 C2 归属表加桩，交付写明 D 到位后 G 怎么接。真 Electron + 假 CLI + 假时钟的真机点归 G，本行只做单测，不发任何真实付费请求。⑤ 新测试须先加载 test/_isolate-env.js、有 require.main 入口、打印 passed/failed；不注册进 test/unit.js（归 G）。完成后串行跑 npm test + 集成（基线 614/0、44+7）。与 R11-D 并行：两行写集合不重叠，对方新文件不要读也不要改。不许加拦 git 的预加载、不许屏蔽任何测试、自己不跑任何 git 命令、不读 .env；只改下列 3 个文件。做完把本行状态改成待验收。 | project/role-recovery.js（新）、test/r11-role-recovery.js（新）、docs/handoff-r11-e.md | R11-B 完成、R11-C2 完成（D 为软依赖，不等） | 待验收 | docs/handoff-r11-e.md |
| R11-ER | DeepSeek | DSH · DeepSeek V4.1 Flash · High（标准模式，新会话） | **只读复核 R11-E**：按其行与架构第 5 节逐条核对（四类归因、安全阻断优先、付费永不自动回退、冷却不探测、轮数封顶、重启幂等、只读调用 B/C1/C2 不改、只动 3 个文件）。带 test/_isolate-env.js 亲跑 test/r11-role-recovery.js；**至少亲手做 2 条变异**（/tmp 副本，仓库不动），贴出退出码和 passed/failed 计数——抄交付文件里的变异结果不算数。报告分 P0–P3。不跑 git、不读 .env、不改 project/ test/；只写报告和改本行状态。 | docs/review-r11-e.md | R11-E 初验通过（待验收即可复核） | 可做 | docs/review-r11-e.md |
