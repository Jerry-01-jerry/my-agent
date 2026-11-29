# R11-AR · 只读复核 `docs/round11-role-split-arch.md`

## 起因

R11-A 行要求对 `docs/round11-role-split-arch.md` 做只读复核：① 每条设计能否由程序强制；② 有没有放松 R10 硬底线；③ 并行/合并/冲突/回退有没有漏洞；④ 拆行是否可执行；⑤ 文档引用的函数/行号是否真实存在。本行不改任何实现代码，只在 `docs/review-r11-a.md` 记录问题并把 R11-AR 行状态改为「待验收」。

## 改了什么

- 新建 `docs/review-r11-a.md`（本文件），按 P0–P3 分级列出复核结论，每条带 `docs/round11-role-split-arch.md` 行号与代码证据。
- `tasks/BOARD.md`：R11-AR 行状态 `可做` → `待验收`。
- 未改任何源码、测试、看板其他行；未运行任何 git 命令；未读 `.env` 或凭证。

复核方法：通读架构文档 123 行；对照代码逐条核对文档 §1 表格与正文引用的 25 处函数/行号；实际跑基线 `npm test` 与 `env -u ELECTRON_RUN_AS_NODE npm run test:integration`（结果见第 6 节）；对 §3/§4/§6 声称复用的机制到实现处确认存在。

---

## 1. 结论摘要

| 项 | 结论 |
|---|---|
| ① 程序可强制 | **部分成立**。分级、归属交集、冻结复算、退出码终判、发布闸门都能落到程序；但**逐写文件代理没有实现、也没有行归属**（P1-1），**分级所需的依赖图/契约边被排在后面的 C 行**（P1-2） |
| ② 放松 R10 硬底线 | **未发现放松**。八条硬底线逐条对上（第 3 节），且额外收紧（单一实现写手也要求三家可核实厂商） |
| ③ 并行/合并/冲突/回退 | **主体成立**，漏洞集中在两处派生问题：越界"立即拒绝"退化为"事后作废"（P1-1）、盲测只在输入端（P2-2） |
| ④ 拆行可执行 | **基本可执行**。文件归属不重叠、唯一重叠（`main.js`）已靠依赖串行；但 B 与 C 的依赖顺序错（P1-2）、E 漏依赖 C（P2-3） |
| ⑤ 引用核对 | **25/25 全部存在且语义相符**，无行号漂移（第 5 节） |
| 总评 | **有条件通过**：R10 硬线没有松动，架构骨架可落地；但 P1-1、P1-2 必须在 B/C 行开工前修掉（改文档 + 调归属/依赖），否则这两行的验收项按其写集合交付不出来 |

---

## 2. ① 只写了规矩、没写机制的地方

### P1-1（阻断级）「逐写文件代理」全仓不存在，且没有任何实现行拥有它

**文档出处**：`docs/round11-role-split-arch.md:47` 写「代理每次写前校验活跃租约、尝试代次、路径、操作和当前哈希。越界请求立即拒绝、撤销所有该运行的写租约、停机回收并作废本轮待合并候选」；`:106` 把「代理拦越界并撤租约」列为 **R11-C 的验收项**；`:101` 又声明各行只改自己独占列出的文件。

**代码现状（三处证据）**：

1. 全仓没有按文件/租约的写代理。`grep -rn "写租约|writeLease|leaseId|租约"` 只命中 `workers/sandbox/domain-proxy.js:5`、`workers/sandbox/launcher.js:15` 等——那是**网络域代理**的租约，不是文件写租约。
2. 现有写手隔离是**目录级**：`scripts/sandbox/qoder-product.sb` 是 deny-default 白名单，但放行的是整个副本目录；越界判定发生在任务结束后的 diff，`project/run.js:8904`：
   `postTaskDiff.files.filter(file => !task.writeScope.some(allowed => isWithinWriteScope(file.path, allowed)))`
   命中后 `snapshotUndoRound` 回滚并 `run.cancelled = true`。也就是说实际能力是「**事后发现 + 回滚 + 零发布**」，不是文档承诺的「写前拒绝、立即撤租约」。
3. 最接近的组件确实存在但没接线：`workers/file-server.js:96` `createFileToolHandler(binding, { mode, maxCalls, allowedPaths, onActionRequest })` 已有 `checkAllowedPath`（:110）与 `create`/`replace` 的 `mustNotExist` / `expectedSha256` 原子写（:150-190），语义几乎就是文档说的代理；但全仓只有 `test/project.js:41` 引用它，**没有任何写手通道用它**。

**为什么是 P1**：R11-C 的独占写集合是 `project/role-scope.js`、`project/role-dependencies.js`、`test/r11-role-scope.js`、`docs/handoff-r11-c.md`（`:106`），既不含 `workers/file-server.js`，也不含任何 `workers/*` 写手接线文件（`workers/qoder-writer.js` 归 R11-F，`:109`）。按现文档，C 行「代理拦越界并撤租约」这条验收**无处落地**；强行落地只能退化成 B 行主进程侧的事后复算，与文档措辞不符。

**建议修法（二选一，写进 R11-A 再进 B/C）**：
- 方案 A（推荐）：把 `workers/file-server.js` 加入 R11-C 独占写集合，在 handler 内加「活跃租约 + 尝试代次 + phase + 精确路径」校验，并在 `docs/round11-role-split-arch.md:47` 写明「首版代理 = file-server 的 workspace-write 模式，仍由 `project/files.js` 做敏感路径与符号链接拒绝」；
- 方案 B：把 C 行验收降级为「冻结后按实际差异复算 + 作废候选 + 零发布」，并删掉「写前拒绝/立即撤租约」的措辞，避免下一行按不存在的机制写测试。

### P1-2（阻断级）分级（R11-B）要用 C 行的依赖图与契约边，但 B 排在 C 前面

**文档出处**：`:27`「宿主用可信基线的路径清单、**代码依赖图**、测试指纹…验证草案…接口数按调用方、被调用方和契约 ID 去重，**每条边以基线与拟议的规范化契约比较**确定是否改变」；`:31` 直通条件要求「无新跨模块接口、依赖或锁文件变更」「相关依赖图无动态或未解析边」；`:32` 大项目阈值含「≥ 2 个新增/修改的跨模块接口」；`:105` 把「分级单测…契约散列变动」和变异「允许未知图直通」放在 **R11-B**，而 B 只依赖 A；`:106` 图的实现（`project/role-dependencies.js`）是 **R11-C**，C 依赖 B。

**后果**：B 行拿不到基线 vs 拟议的边比较，只能二选一——(a) 采信负责人草案里自述的「接口数/是否新增依赖」，直接违反本行要审的「不靠 AI 自觉」；(b) 在 `project/role-plan.js` 里先写一份最小图，等 C 行再写第二份，两份判定会漂移（同一草案 B 判「直通」、C 判「有冲突」）。

**建议修法**：把 `:27` 的边比较拆成两级写清楚——B 行内置**最小静态扫描**（只认字面量 `require('…')`、`package.json` 入口、适配器登记的源依赖）产出 `moduleId → paths → edges`；C 行在此之上做传递闭包、别名/大小写归一与动态依赖降级。或者把 C 拆成 C1（图，只依赖 A）/C2（归属与租约），B 依赖 C1。两种改法都要同步改 `:105`/`:106` 的验收与变异点。

### P2-1 直通条件「需求只有一个交付目标」没有程序定义

`:31` 的首个共同条件是「需求只有一个交付目标，单写手」。单写手可判定（任务数=1），但「一个交付目标」是语义判断，只能来自模型/负责人自述。这与同段「精确写集合、适配器和测试指纹可核实」的程序化口径不一致。建议改成可核对形式：结构化清单恰 1 个任务、恰 1 个验收 ID、1 个模块、1 个写手，且验收 ID 的文本非空。

### P2-2 盲测只在输入端，运行期测试代码与实现在同一副本

`:59` 保证测试员收到的输入包「无项目目录、源码、实现 diff、写手历史」，这条成立；但测试最终要在含实现的副本里执行——`project/test-runner.js:672` `createFilteredProjectCopy(binding)` 复制的是项目本身，`project/test-runner.js:361` 只 deny `network*`、`:366` 只 deny `file-write*`，**没有 deny 读实现**。于是测试源码可以 `require` 实现内部模块或 `fs.readFileSync` 实现文件，用实现细节写断言甚至写恒真断言；文档 §4 只有「复核员检查断言是否确实验证接口」这一层 AI 检查，没有程序机制。

建议：宿主在收测试源码时做静态导入白名单（只允许测试框架 + 接口桩路径，出现实现路径即拒收），或在 `:59` 明写「运行期可读实现属已知残留，靠复核员查断言」——二者选一，别留默认。

### P2-3 R11-E 的依赖漏了 C（和 D 的一部分）

`:108` 写 E「依赖 B，可与 C/D/F 处理无冲突部分」，但 §5 表要求「按稳定验收 ID 和接口拆小」（`:74`）、「重查归属、依赖和预算」（`:75`）——验收 ID→模块/文件的归属来自 C，测试归属来自 D。E 只依赖 B 时，`role-recovery.js` 的「拆小」与「重查归属」只能靠现成 `planRecovery`/`handleAutonomyIssues` 的旧字段（已核对 `project/member-dispatch.js:41`、`project/run.js:7610` 存在），拿不到 R11 新归属数据，单测会写成空壳。

建议：E 依赖改为 B、C；D 相关的「测试归属」可标注为软依赖（用到时再合并），避免 E 阻塞在 D。

### P2-4 §7 的上线三条件里，「宿主验收通过」「适配器准入」没有可判定标志

`:95`「R11 调度需 `autonomyEventsV2` 已开、宿主验收通过、适配器准入三者同时成立」。第一条有现成开关（`project/spaces.js:321` 读宿主注入；`main.js:1456–1457` 生产恒 false，已核对），后两条只是文字。建议落成持久化标志：`roleSplitEnabled`（带验收报告散列与版本）+ 适配器注册表条目（工具×版本×能力×验收指纹），并写进 R11-G 的验收清单，否则「验收通过」靠人记。

### P3 级

- **P3-1** 测试员的专用文本适配器（`:59`「无 shell、浏览器、搜索、读文件路径」）没有实现文件归属：R11-D 只有 `project/role-tests.js`（`:107`）。建议明写复用 `workers/file-server.js` 的 read-only 模式，或新增 `workers/role-test-adapter.js` 并归 D。
- **P3-2** R11-C 验收含「实际新增边触发重排」（`:106`），但重排/差额卡在 R11-G 接线（`:110`），C 单行无法自测。建议 C 只验「边变化被检出并标冲突」，重排验收移到 G。
- **P3-3** `:45`「原子转移租约」、`:81`「同一租约重复消费…拒绝覆盖」没写落点。建议明确用宿主锁文件 + 租约表串行（可照 `project/leader-budget.js:1730` `reconcileOnRestart` 的 `withLedgerLock` 模式，或现成 `lockManager`），否则"原子"只是形容词。
- **P3-4** `:122` 自述「开工读取任务行前误执行了一次只读 `git status`」。看板规则 8 是「不许运行任何 git 命令（含只读）」，虽未改仓库，仍属违规；建议 Muse 记录，后续行开工前重读规则。
- **P3-5** 本行只复跑了基线，未跑 R11 专项（尚不存在）。`:119–120` 的 614 / 44+7 与我实测一致（第 6 节）。

---

## 3. ② R10 硬底线逐条核对（未发现放松）

| 硬底线 | 文档落点 | 判定 |
|---|---|---|
| 只写确认文件夹 | `:45`「算法核对卡范围、角色、测试保护和阶段归属的**交集**，只有交集内的具体路径可写」；`:47` 冻结后按实际差异复核 | 成立（执行强度受 P1-1 影响：写前拦不住，但发布前必拦） |
| 写手≠复核厂商 | `:63` W=获采纳实现的写手厂商，T=获采纳测试厂商，T∩W=∅，复核员异于 W 和 T；「合并冲突中新增实质内容的角色也计入 W」；`:63` 末「单一实现写手也至少需三家可核实厂商」 | 成立，且比 R10 更严 |
| 测试只认退出码 | `:62`「通过仍以每个进程正常退出且退出码为 0 为准」；`:82` 缺章/超时/信号/模型「已通过」/旧树绿灯均不放行 | 成立 |
| 删除/移动必问老板 | `:84` 合并卡「删除、移动等逐项敏感操作」；`:31` 直通条件排除删除/移动；`:47` 冻结差异含删除与移动两端 | 成立 |
| 花钱必问老板 | `:39` 架构审查走 R10 只读起草准入，付费先批起草卡；`:92` 预留→意图→结算、未知实付占位、超上界拦下一笔 | 成立（机制真实存在：`project/leader-budget.js:1345` `SPEND_OVERAGE_NEEDS_OWNER`、`:1360` `CALL_BUDGET_EXCEEDED` 含 `acceptanceReserve`） |
| 总花费上限 | `:92` 双预算预留，必要验收保留额不可借；`:55` 并行写手须保留验收调用与费用 | 成立 |
| 文件夹外必问 | `:45` 禁止绝对路径/`..`/符号链接；`:84` 范围外须老板选择并重新绑定 | 成立 |
| 推送无执行入口 | `:84`「推送继续没有执行入口」 | 成立 |
| autonomyEventsV2 生产不开 | `:95` 仅测试注入；与 `main.js:1456–1457` 实际一致 | 成立 |

另核对了复用声明是否真实：`project/candidate-gate.js:226/358/1069`、`project/snapshot.js:178/1028/1247`、`workers/qoder-writer.js:948`、`project/test-runner.js:645`、`project/run.js:683/1255`、`project/leader-budget.js:997/1244/1462/1548/1730` 全部存在且语义相符（见第 5 节）。

---

## 4. ③ 并行 / 合并 / 冲突 / 回退

**成立的部分**：

- 同路径重叠 → 串行，且要求「前一版本验收冻结后原子转移租约」（`:45`）；空表/glob/目录不能当写授权（`:45`）。
- 并行判定不只比文件名：静态 `require` 图 + 反向索引 + 双向可达（`:49-53`），动态 require/别名/目录扫描不完整 → 保守串行；「仅靠 `require` 文本匹配或模型说无依赖都不能证明可并行」（`:55`）。
- 合并不整树覆盖：逐差异校验输入树、清单散列、每文件旧哈希、操作、新哈希、贡献厂商，旧哈希不符/重复消费/冲突即拒（`:81`）；手写解冲突必须另设任务重走验收（`:81`）。
- 失败回退按证据：验收 ID + 测试归属 + 宿主解析路径 + 已批准依赖图交叉确认，否则撤最小依赖组，再不行退最近通过检查点（`:83`）；重建时丢弃失败模块**及其下游**（`:83`）。
- 发布幂等与中断恢复：重复提交同一回执、发布前记意图与旧/新哈希、逆序恢复、外部改动无法区分时锁绑定不自作主张（`:85`）。

**漏洞/待补**：

1. **越界"立即拒绝"实现不了**（P1-1）——并行写手在各自副本里可以写到副本任意位置，只有任务收尾的 diff 才回滚。对真实目录无风险，但对"并行差异作废时机"有影响：文档说「越界…作废本轮待合并候选」（`:47`），实际要等任务结束才知道，期间其它并行写手可能已基于被污染的阶段树继续。建议把「阶段树」固定为冻结后的合成树、写手副本只从已验收阶段树取（文档 `:55` 已有此意），并把「作废」措辞改成「任务收尾复算后作废」。
2. **并行前置检查依赖 C 的图**（P1-2），B 行无法独立成立。
3. **盲测运行期可见实现**（P2-2），这会削弱「测试员只按接口写」的证明力——测试虽由异厂写，但可以通过读实现把断言写死。
4. 回退粒度：`:83`「撤回可疑的最小依赖组」是对的，但没有定义「依赖组」的边界来源（应明确用 C 行的图，且回退后必须重跑冻结闸门，`:83` 已写）。属 P3，可随 C 行一起定。

---

## 5. ⑤ 引用核对（逐条，25/25 存在）

| 文档引用 | 实际代码 | 判定 |
|---|---|---|
| `project/member-dispatch.js:85` `createMemberDispatch` | 同名函数；`:142` `MODE_FORBIDS_LEADER` 与文档「独立模式挡负责人派活」一致 | ✅ |
| `project/member-dispatch.js:41` `planRecovery` | 存在，两轮/改计划封顶逻辑 | ✅ |
| `project/run.js:5141` `proposeProject` | 存在 | ✅ |
| `project/run.js:7039` 运行目录锁 | `lockManager.acquire(binding, { owner: draft.planId, kind: 'run' })` | ✅ |
| `project/run.js:8605` v2 普通隔离流程 | 注释与 `useNormalIsolatedSandbox` 一致 | ✅ |
| `project/run.js:6406` `executeIndependentCandidatesLoop` | 存在 | ✅ |
| `project/run.js:683` `findOutOfScopePaths` | 存在，依赖 `isWithinWriteScope`（`:674`） | ✅ |
| `project/run.js:1255` `runIndependentReview` | 存在 | ✅ |
| `project/run.js:7610` `handleAutonomyIssues` | 存在 | ✅ |
| `project/leader-budget.js:997` `openBudgetLedger` | 存在 | ✅ |
| `:1244` `reserve` / `:1462` `markIntended` / `:1548` `settle` / `:1730` `reconcileOnRestart` | 全部存在 | ✅ |
| `project/candidate-gate.js:226` `walkTree` / `:358` `diffTrees` / `:1069` `evaluateCandidate` | 全部存在 | ✅ |
| `project/snapshot.js:178` `createSnapshot` / `:1028` `verifyWorkingTreeMatchesSnapshot` / `:1247` `rollbackPartialPublish` | 全部存在 | ✅ |
| `workers/qoder-writer.js:948` `publishFrozenToBinding` | 存在 | ✅ |
| `project/test-runner.js:645` `runProjectTests` | 存在 | ✅ |
| `project/spaces.js:321` 按群开关 | `isSpaceAutonomyV2Enabled` 注入读取 | ✅ |
| `main.js:1456–1457` 生产固定关 | `IS_TEST_MODE` 才为真 | ✅ |
| `tasks/BOARD-archive.md#L104` | 第 104–105 行确为「负责人自主度」「按项目分工」原文 | ✅ |

无捏造行号、无语义错配。

---

## 6. ④ 拆行可执行性

- **文件归属**：B（`main.js`、`project/role-plan.js`…）、C（`project/role-scope.js`、`project/role-dependencies.js`…）、D（`project/role-tests.js`…）、E（`project/role-recovery.js`…）、F（`project/candidate-gate.js`、`project/test-runner.js`、`workers/qoder-writer.js`、`project/snapshot.js`…）、G（`project/role-run.js`、`project/run.js`、`project/member-dispatch.js`、`project/leader-budget.js`、`main.js`、两个 preload、`index.html`、`leader.html`、三个测试注册文件）互不重叠；唯一重叠 `main.js` 由「B 先改、G 后接线」串行化（`:113`），且 G 依赖 B–F（`:110`），顺序成立。
- **依赖**：A→B→C→D→(F)，E 依赖 B（**漏 C，见 P2-3**），F 依赖 C、D，G 依赖 B–F，H 依赖 G；B 需要 C 的图（**顺序倒置，见 P1-2**）。
- **每行验收**：均有「验收与单测清单 / 进程内变异点 / 真机测试点」三列，变异点 3–4 条，符合「先红后绿、变异只在测试进程内」的表述（`:113`）。
- **看板约束**：B–H 建议执行者中没有 GPT（符合「GPT 不派安全行」）；每行都有异厂复核人且与执行者不同品牌（Google↔智谱、Anthropic↔DeepSeek、Kimi↔智谱、Google↔Anthropic、智谱↔DeepSeek、DeepSeek↔Google）。
- **注册集中**：测试注册与双窗集成集中在 G（`:110`），符合「新增测试文件登记 unit.js / r9-isolation.js」的看板规则。
- **缺口**：P1-1（代理无行）、P1-2（B/C 顺序）、P2-3（E 漏 C）、P3-2（C 验收跨到 G）。

---

## 7. 实跑基线（复核证据）

| 命令 | 结果 |
|---|---|
| `npm test` | `614 passed, 0 failed`（exit 0） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | `44 passed, 0 failed, 7 skipped`（exit 0） |

与 `docs/round11-role-split-arch.md:119–120` 自述的 614 / 44+7 完全一致，文档的基线数字可复现。R11 专项测试尚不存在，无法复跑。

---

## 8. 问题清单（按严重度）

| 编号 | 级别 | 问题 | 出处 |
|---|---|---|---|
| P1-1 | P1 | 逐写文件代理无实现、无行归属，C 行验收无法交付；现有能力是目录级沙盒 + 任务后 diff 回滚 | arch:47、:106、:109；`project/run.js:8904`；`workers/file-server.js:96`（未接线） |
| P1-2 | P1 | 分级（B）依赖依赖图与契约边（C），B 先于 C，阈值与直通判定只能靠模型自述或重复实现 | arch:27、:31、:32、:105、:106 |
| P2-1 | P2 | 「需求只有一个交付目标」无语义→程序映射 | arch:31 |
| P2-2 | P2 | 盲测只保证输入端，运行期测试代码可读实现，无静态/运行期限制 | arch:59、:62；`project/test-runner.js:361`、`:366`、`:672` |
| P2-3 | P2 | R11-E 依赖漏 C（及 D 的测试归属），归因表所需数据取不到 | arch:74、:75、:108 |
| P2-4 | P2 | §7 上线三条件中「宿主验收通过 / 适配器准入」无可判定持久标志 | arch:95 |
| P3-1 | P3 | 测试员文本适配器无实现文件归属 | arch:59、:107 |
| P3-2 | P3 | C 行验收含「新增边触发重排」，实现跨到 G，单行不可自测 | arch:106、:110 |
| P3-3 | P3 | 「原子转移租约」「同一租约重复消费」无锁/租约表落点 | arch:45、:81 |
| P3-4 | P3 | 交付自述执行过只读 `git status`，违反看板规则 8 | arch:122 |
| P3-5 | P3 | 只复跑基线，R11 专项不存在 | 本报告第 7 节 |

**能否进入实现**：可以，但先把 P1-1、P1-2 写回 `docs/round11-role-split-arch.md`（改代理归属/验收措辞、改 B–C 依赖或让 B 自带最小图），并把 P2-3 的 E 行依赖补齐。这两条不修，R11-B/R11-C 会按现验收项写出无法落地的测试，返工成本高于改文档。
