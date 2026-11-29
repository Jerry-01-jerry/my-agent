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
- R10-CF 到 R11-C1R（R10 全链 + R11-A/AR/AF/C1/C1R）以及所有规划行（沙盒 Glob/Grep、负责人补充能力、项目群绑定负责人、连接器、国内外壳写手接入、界面办公室总览 + 圆桌会议室、负责人听懂人话、R9 规划、搁置的 R9-P6WF3b）：`tasks/BOARD-archive-r10.md`（11-28 23:50 整表原文快照）。Muse 开新行时会把需要的要求直接写进行里。
- 现行基线（11-28 23:40 R11-C1F）：单测 614/614、集成 44 passed + 7 skipped。R11 架构定稿 `docs/round11-role-split-arch.md`；依赖图 `project/role-dependencies.js`（C1）。

## 第十一轮：按项目分工（当前）
| 行 | 谁 | 模型 | 任务 | 只改这些文件 | 依赖 | 状态 | 交付文件 |
|---|---|---|---|---|---|---|---|
| R11-C1F | OpenAI（GPT） | Codex · GPT-6.2 Sol · 中（回 R11-C1 原对话） | 依赖图小修（acorn 锁 8.18.0、.node 叶子、reverse opaque 统一、undefined 剔除、显式不执行用例），已交付、Muse 初验通过，并入 R11-BR 复核。任务原文见 tasks/BOARD-archive-r10.md。 | project/role-dependencies.js、test/r11-role-dependencies.js、package.json、package-lock.json、docs/handoff-r11-c1f.md | R11-C1R 完成 | 完成 | docs/handoff-r11-c1f.md |
| R11-B | Google（Gemini） | Antigravity · Gemini 4 Neon + Executor Hydrogen High（新对话） | **IPC 清洗与分级**，按 docs/round11-role-split-arch.md 第 2 节 + 第 8 节 R11-B 行做。① 先修 R10-H P3-1：`leader:propose` 与 `leader:message` 共用一个清洗函数，保留空对象回退、合法字段和 sender/scope 校验，统一剥离 draftingAuth、paidGrants、approvedDraftingCard、draftingLedger、draftingReceipt、actor、ownerWho、discussionMaxCalls；测双端正常/伪造/非对象输入及原对象不变。② 新 project/role-plan.js 分级：只消费 C1 的 project/role-dependencies.js 图结果（不自己解析依赖），大项目阈值按第 2 节，小任务直通须恰 1 任务/1 验收 ID/1 模块/1 写手且验收文本非空，无法核实按大项目；测阈值上下界、移动两端、大小写/别名、无前端 CLI、多任务/多验收 ID/多模块/多写手、空白验收文本、契约散列变动。③ 变异至少 3 条须全被抓：放回 actor；跳过 C1 契约变化；允许未知图/多验收 ID/空文本直通。④ 新测试须先加载 test/_isolate-env.js、有 require.main 入口、打印 passed/failed；**不注册进 test/unit.js（归 G）**。完成后串行跑 npm test + 集成（基线 614/0、44+7）。与 R11-C2 并行：两行写集合不重叠，对方的新文件不要读也不要改；全量测试若见对方文件引起的红，写进交付不要去修。不许加拦 git 的预加载、不许屏蔽任何测试、自己不跑任何 git 命令、不读 .env；只改下列 4 个文件。做完把本行状态改成待验收。 | main.js、project/role-plan.js（新）、test/r11-role-plan.js（新）、docs/handoff-r11-b.md | R11-C1F 初验通过（待验收即可） | 完成 | docs/handoff-r11-b.md |
| R11-BR | 智谱 | Kiro 桌面版 IDE · GLM 5（0.5x，不用 Auto）· Supervised | **只读复核 R11-B + R11-C1F**：B 按其行与架构第 2 节逐条核对（清洗八字段双端都剥、分级只消费 C1 图、无法核实按大项目）；C1F 核对 docs/handoff-r11-c1f.md 五条（acorn 8.18.0 精确锁且无 process.binding/new Function、.node 叶子、reverse opaque 统一 + allOpaque、undefined 剔除、显式不执行用例）。带 test/_isolate-env.js 亲跑 test/r11-role-plan.js 与 test/r11-role-dependencies.js，至少亲做各 1 条变异（/tmp 副本，仓库不动）。报告分 P0–P3。不跑 git、不读 .env、不改 project/ test/ main.js；只写报告和改本行状态。 | docs/review-r11-b.md | R11-B 初验通过（待验收即可复核） | 完成 | docs/review-r11-b.md |
| R11-C2 | DeepSeek | DSH · DeepSeek V4.1 Flash · High（标准模式；原架构建议 Gemini，Gemini 额度不足改派） | **文件归属、租约与代理**，按架构第 3 节 + 第 8 节 R11-C2 行做。① 新 project/role-scope.js：对所有写手提供冻结后按实际 diff 复算路径、越界候选不可合并（事后拦截，硬保证）；测空表、大小写、链接、文件模式、移动两端、测试保护、阶段交接与旧代次、重复消费、崩溃续核。② workers/file-server.js 写前代理（只管走我方文件工具的写手）：加租约/代次/阶段/精确路径校验，allowedPaths 空/缺失/非数组一律拒绝，写前拒绝非精确路径、租约过期、哈希不符。③ test/project.js 现有写模式夹具补显式授权，保留哈希匹配及敏感申请零副作用断言，不得删或削弱任何旧断言。④ 依赖图只用 C1 的 project/role-dependencies.js，不另写。⑤ 变异至少 4 条须全被抓：空表改为全根；略过移动来源；允许旧代次写；重复消费再次应用。⑥ 新测试须先加载 test/_isolate-env.js、有 require.main 入口、打印 passed/failed；不注册进 test/unit.js（归 G）。完成后串行跑 npm test + 集成（基线 614/0、44+7）。与 R11-B 并行：两行写集合不重叠，对方的新文件不要读也不要改；全量测试若见对方文件引起的红，写进交付不要去修。不许加拦 git 的预加载、不许屏蔽测试、自己不跑任何 git 命令、不读 .env；只改下列 5 个文件。做完把本行状态改成待验收。 | project/role-scope.js（新）、workers/file-server.js、test/project.js、test/r11-role-scope.js（新）、docs/handoff-r11-c2.md | R11-C1F 初验通过（待验收即可） | 完成 | docs/handoff-r11-c2.md |
| R11-C2R | 智谱 | Kiro 桌面版 IDE · GLM 5（0.5x，不用 Auto）· Supervised（写手是 DeepSeek，不能用 DSH 复核） | **只读复核 R11-C2**：按其行与架构第 3 节逐条核对两层防线（事后 diff 复算覆盖所有写手、file-server 写前拒绝且空 allowedPaths 拒绝）、test/project.js 旧断言有没有被削弱、是否只动 5 个文件。带 test/_isolate-env.js 亲跑 test/r11-role-scope.js，至少亲做 2 条变异（/tmp 副本）。报告分 P0–P3。不跑 git、不读 .env、不改 project/ test/ workers/；只写报告和改本行状态。 | docs/review-r11-c2.md | R11-C2 初验通过（待验收即可复核） | 完成 | docs/review-r11-c2.md |
