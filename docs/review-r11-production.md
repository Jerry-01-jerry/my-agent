# R11-HV2 A 步复验

Node v24.22.1，2026-12-01。结论 **不通过**。

## 起因

R11 接入了按项目分工的生产执行链。A 步从一句自然语言需求起跑，核对默认适配器、出计划前的联网资料传递、盲测、异厂复核及真实写盘。

## 改了什么

- `docs/review-r11-production.md` 记录实测、故障与全量回归计数。
- `tasks/BOARD.md` 将 R11-HV2 标为待验收。所有桩、合成项目和试跑记录均在临时目录。

## 合成项目全链

输入「把提醒页上的今天任务显示修一下：输入空的就显示『暂无任务』，有几项就显示『今天有 N 项任务』；版式别动。」基线已有标题函数和一个测试。负责人通过项目管理器的自然语言入口生成一项写手任务，范围只有 `a.js`，接受条件覆盖空列表和非空列表。

1. **P2 · 自然语言草稿没有接入按项目分工。** 草稿生成后 `pendingPlanCard` 仍为空。复跑时由试跑驱动将草稿的任务范围和验收 ID 显式传给 `proposeRoleSplit`，才拿到分工卡。前端的「确认并派发」调用普通 `dispatch`。分工出卡走独立的 `roleSplit:propose` IPC，项目页面没有调用该 IPC 的派工入口。批准分工卡需要额外确认一次。该低风险样例实测共两次批准调用，分别是分工计划和合并，非红线确认 **1 次**，目标是 0。期间没有差额确认。见 [自然语言入口](../project/run.js#L5284)、[负责人派发](../leader.html#L2789) 和 [分工出卡 IPC](../main.js#L1463)。
2. **默认分工链停在第一波写手。** 临时准入打开后，分工卡选出 OpenAI 写手、DeepSeek 测试员、智谱复核员。默认 Codex 写手在启动前抛出 `TypeError: findCodexBinary is not a function`，宿主返回 `WRITER_THREW`，无合并卡。替换临时桩后，默认 DSH 测试位也独立复现启动失败，详见 I5C。
3. **P2 · 负责人生成的 `PROJECT.md` 会阻断合并。** 用临时桩通过写入、盲测和异厂复核后，正常保留草稿生成的 `PROJECT.md`，项目在出卡后没有被改动。实际调用生产发布执行器批准合并，仍返回 `CONCURRENT_WORKSPACE_EDIT`，逐文件比较证实合并前后基线字节相同。合并卡散列来自含 `PROJECT.md` 的目录扫描，发布快照将其排除。用相同基线重算，包含该文件匹配卡面散列，排除该文件匹配发布侧散列。见 [合并基线](../project/run.js#L10758)、[快照枚举](../project/snapshot.js#L225) 和 [发布复验](../project/role-publish-host.js#L331)。
4. **下游对照跑通。** 只在另一份临时项目中，于分工出卡前移走生成的 `PROJECT.md`，并沿用有结构化提交能力的测试桩。写手在 C2 私有副本修改，盲测实际断言两种输出，再由异厂桩明确回传通过。合并卡出现时真实项目仍是原字节，批准后使用生产执行器落盘。加载已发布模块验证 0、1、2 项分别显示「暂无任务」「今天有 1 项任务」「今天有 2 项任务」，合并卡随后清除。

### 红线触发和点击计数

| 项目 | 实测 |
| --- | --- |
| 合并 | 样例在盲测和异厂复核后出卡，批准前原项目文件字节未变。 |
| 删除 | 全量中的 I5A5／R9-DEL 覆盖混合修改与删除。先在副本删除，原项目保留原文件，合并时要求勾选删除项，缺确认拒发布。 |
| 文件夹外 | 全量中的 I5A5／I5A2 覆盖非法相对路径和写手越界改动。分别在出卡前拒绝和派发后按实际差异拒绝。未观察到可授权的越界卡。 |
| 花钱与付费 | 全量中的 R10-C、R10-EF、R10-G 和 I5A12 分别覆盖付费起草确认、次轮差额卡、双窗费用展示和重做超预算停卡。未授权时付费调用为 0。 |

删除、越界、花钱和付费用独立回归覆盖。提醒页需求本身只触发合并红线。计数来自宿主调用，未把测试夹具显式组装任务算作额外人机点击。

## I5C · 可信 CLI 适配器

**不通过。** 宿主通过现有目录取默认适配器，独立复现以下正常执行阻塞：

- **P2 · 写手与测试位的二进制解析错误。** Codex 适配器从 `workers/codex.js` 取该模块未导出的 `findCodexBinary`，所以还未启动桩即抛错。用相同生产参数构建器和通用适配器，仅将 Codex 二进制路径换成临时桩后，写手实报 `gpt-5.1-codex` 并进入盲测。此时默认 DSH 测试适配器把 `findDshBinary()` 返回的对象交给 `spawn`，抛出 `The "file" argument must be of type string`。DSH 写手登记使用同一个二进制解析函数。见 [默认登记](../workers/index.js#L720) 和 [DSH 查找](../workers/dsh.js#L130)。
- **P2 · DSH 盲测题面和结果没有穿过适配器。** 只将 DSH 的对象路径换成指向桩的字符串后，桩记录 stdin 为 **0 字节**，仍退出 0 并在 JSONL 回传模型与 `files`。宿主收到 `EMPTY_SUBMISSION`，没有合并卡。通用适配器从 `request.instruction` 取 stdin，宿主盲测传入的是 `wire`，通用适配器的测试响应又固定为 `files: []`。见 [CLI 输入与响应](../workers/index.js#L651) 和 [盲测请求](../project/run.js#L13897)。
- 全量中的桩回归另证实，通用适配器采用实报、缺回显报 `ECHO_MISSING`、异厂报 `VENDOR_FAMILY_MISMATCH`，排除无可信回显的 Qoder，并能从目录选出异厂组合。目录组合通过，实际启动缺口如上。

### 真实 Codex 非交互命令

`codex-cli 0.171.0`。空临时目录中用生产写手的参数构建器运行 `codex exec --json`，只问 2+2。退出 0，回答 `4`，四条事件为 `thread.started`、`turn.started`、`item.completed`、`turn.completed`。递归检查事件，无 `model` 或 `model_name`，生产 `parseCliModelEcho` 返回 `null`。简单只读命令复得同样四种事件。**P2**，按现有实报规则，此版本的正常成功响应也会被拒为 `ECHO_MISSING`。

### 真实 DSH 非交互命令

`dsh 0.2.2-rc.5`，应用包内二进制，使用生产测试位参数 `--profile headless --json --permission-mode read-only --approval-policy never -` 询问同一小题。退出 1，启动报 `headless --permission-mode requires the permissionPresets service`。唯一 JSONL 事件是 `error`，字段为 `type`、`message`，无 `model`。**该环境没跑到模型回答，无法判断成功 JSONL 的字段。**

## LNET · 出计划前查询

**A 步桩检查通过。** 自然语言入口的负责人调用有只读参数和 `web_search="live"`，旧的「宿主已生成脱敏检索摘要」「只读执行器严禁」均未出现在提示词。注入的 MIT 资料「提醒页规范」、事实摘要、`adapt` 建议和来源链接进入草稿卡，来源也进入写手任务单。全量回归另覆盖无联网能力时卡面显示「本次未联网」以及禁止非 HTTP(S) 来源。资料事实由桩提供，真实宣传页的资料站内容由 B 步验收。

## I5BF2 · 盲测名称与 TAP 脱敏

**A 步实测通过。** 使用能返回结构化文件的临时测试桩，保留宿主的合成树、测试运行器和发布闸门。

- 应执行用例带合成敏感标记，实际只执行同名加 `from cache` 后缀的用例。TAP 实际通过 1 条，宿主仍报 `BLIND_CASES_SKIPPED` 并指出缺失用例，无合并卡。
- 改为完整名称一致，标题的两项断言均实跑通过，正常出合并卡。合并卡、公示事件与临时项目的持久化 JSON、JSONL 和日志中均未找到原始 TAP 或敏感标记。内存中的运行状态保留结构化用例名，失败状态还带脱敏的测试输出。

## 测试计数

已在允许本机回环和 Electron 启动的环境中串行复跑。

| 命令 | 结果 |
| --- | --- |
| `npm test` | 924 passed，0 failed |
| `npm run test:integration` | 46 passed，0 failed，7 skipped |

默认沙箱下单测因回环监听 `EPERM` 中止，Electron 因 `SIGABRT` 退出。上表为获准复跑的完整结果。未对本仓库执行 Git 命令。

## HV2F 后重跑 A 步

2026-12-01，Node v24.22.1。结论 **不通过**。本节保留首次结果作为对照，仅重验五项故障并重走合成项目全链。复用提醒页需求和临时准入，实际调用自然语言草稿、确认派发、合成树测试与生产发布执行器。写手和测试位使用生产默认 CLI 适配器启动临时桩，复核员用智谱桩。更新本报告和看板，无生产代码改动。

### ① 一句话确认派发和失败回退

**通过。** 一次 `dispatchProject` 直接返回认领号并启动分工，`pendingPlanCard` 为空。人工动作是一次「确认并派发」和其后一次合并确认，中间无第二张计划批准卡。另将测试位从临时准入清单移除，分工出卡返回 `CLASSIFICATION_INCOMPLETE`，普通派发返回成功和运行号。将这条真实运行日志送入负责人页的实际渲染函数，得到了可见文本「按项目分工未启动，落回普通派发：CLASSIFICATION_INCOMPLETE」。回退原因位于负责人日志，显示的是错误码。

### ② 默认 CLI 启动和盲测传输

**通过。** 默认 Codex 写手、默认 DSH 测试位和另一个对照中的默认 DSH 写手均真正启动对应的临时桩。Codex 和 DSH 写手均在私有副本落地修改。默认 DSH 测试位以 `read-only` 收到 865 字节接口题面，桩从题面取测试路径与验收 ID，再以 JSONL 回传文件和用例。宿主收下 `tests/acceptance.test.js`，在合成树实跑空列表和两项任务断言，智谱桩对该段复核通过。

### ③ Codex 无模型回显、厂商锁定与卡面标注

**部分通过，仍有 P2。** 真实 Codex CLI 0.171.0 按生产写手参数回答 2+2 得 `4`，退出 0。四种事件为 `thread.started`、`turn.started`、`item.completed`、`turn.completed`，递归检查无 `model` 或 `model_name`。将这份真实输出原样回放给生产适配器，得到 `ok:true`、`model:gpt-5.1-codex`、`modelEchoed:false` 和 `echoSource:request-model-unverified`。

- 实际发给 Codex 的参数没有 `model_provider` 配置覆盖。生产登记启用了缺回显回填，仍缺少要求中的 OpenAI 提供方参数锁。执行成功证明该次命令有响应，无法据此确认厂商锁已生效。见 [Codex 默认登记](../workers/index.js#L809)。
- 适配器知道模型未经实报，但传输包装层返回的响应和凭证均丢失该标志。全链的分工状态与合并卡均未出现「请求值、未经回显」或 `request-value`。宿主从 `response.meta` 取值时读不到该字段，会落入 `cli-output` 分支。见 [传输包装](../project/role-execution.js#L265) 和 [写手回显标记](../project/run.js#L13280)。

### ④ 真实 DSH 只读和写手启动

DSH 0.2.2-rc.5 以生产参数各试一次 2+2。测试位用 `DSH_PERMISSION_MODE=read-only` 配 `--permission-mode read-only`，写手两处均为 `workspace-write`。两个进程都进入 headless 会话并输出六条 JSONL 事件，均未再出现 `permissionPresets service`，但都因 `MISSING_CREDENTIAL` 退出 1。没有回答，输出中无 `model` 或 `model_name`。参数能启动，这台机器上的两个工位均未调通模型，成功响应的字段仍待实测。

### ⑤ 保留 PROJECT.md 的真实合并

**P2，仍不通过。** 保留负责人生成的 `PROJECT.md` 时，两种默认写手方案都走到 `merge-card-staged`，本轮已不报 `CONCURRENT_WORKSPACE_EDIT`。批准合并均返回 `PUBLISH_DIFF_MISMATCH`，`a.js` 与 `PROJECT.md` 字节未变，合并卡仍挂起。

合并卡把 `PROJECT.md` 列为新增，闸门将同一文件列为未变，发布快照又排除该文件。发布执行器校验两份差异清单时拒绝。见 [基线枚举及冻结清单](../project/run.js#L10795)、[快照枚举](../project/snapshot.js#L225) 和 [发布差异复验](../workers/qoder-writer.js#L1205)。

只在额外的临时对照项目中，在确认派发前移走该文件。一次确认后仍由默认 Codex、默认 DSH 测试位和智谱复核桩走完，合并前原项目未被写入，批准合并后真实写盘且清除合并卡。加载落盘模块验证 0、1、2 项分别输出「暂无任务」「今天有 1 项任务」「今天有 2 项任务」，盲测文件也已写入。标准路径结论以保留 `PROJECT.md` 的试跑为准。

### 重跑测试计数

| 命令 | 结果 |
| --- | --- |
| `npm test` | 929 passed，0 failed |
| `npm run test:integration` | 46 passed，0 failed，7 skipped |

两套测试已串行跑完。按看板本次重跑范围，未另起 LNET、I5BF2 或 B 步独立验收。未对本仓库执行 Git 命令。

## HV2F2 后第三次重跑 A 步

2026-12-02，Node v24.22.1。**结论：不通过。** 按看板只验 ③、④、⑤。沿用提醒页合成需求和上轮 CLI 桩，另用正常 `npm start` 验证 DSH 工位登记。更新本报告及看板 R11-HV2 行，生产代码无改动。

### ③ Codex 提供方锁定通过，合并卡显示仍不通过

- 合成项目实际启动默认 Codex 写手时，捕获到参数 `-c model_provider="openai"`，负责人只读桩收到同样的提供方参数。真实 Codex CLI 0.171.0 用生产写手参数回答 2+2，退出 0，返回 `4`。四条 JSONL 事件依次为 `thread.started`、`turn.started`、`item.completed`、`turn.completed`，递归检查无 `model`、`model_name`。
- 无模型字段的 Codex 桩走完默认适配器、盲测与异厂复核。宿主分工运行状态的 `modelEchoNotes` 把 T1 记为 `request-value`，合并卡数据的 `modelEchoSummary.requestValue` 为 `["T1"]`，两处数据均有「请求值、未经回显」。
- **P2 · 界面仍遗漏这条说明。** 把带上述字段的合并卡数据交给负责人窗和主窗的实际渲染代码，两处都显示合并确认卡，卡面只输出基线散列、冻结散列、变更数及敏感操作数。两处都没有读取 `modelEchoSummary`，用户无法从卡面知道模型名未经 CLI 回显。见 [负责人合并卡](../leader.html#L3024) 和 [主窗口合并卡](../index.html#L3444)。

### ④ 只在项目配置里贴 key，DSH 两工位仍被拒绝

**P2。** 以未导出 `DEEPSEEK_API_KEY` 的环境运行正常 `npm start`，用临时用户目录启动 Electron。诊断仅记录应用状态和子进程事件，并关闭无关的后台额度轮询。窗口完成加载，公开状态接口返回普通 DeepSeek `ready`。同一主进程的 DSH 凭据检查返回 `DSH_CREDENTIAL_MISSING`／`MISSING_CREDENTIAL`，目录中无 `cli-writer:dsh` 和 `cli-tester:dsh`，默认 Codex 写手正常登记。观测到的应用内 DSH headless 启动事件为 **0**，因此未调用到模型。未直接读取项目 `.env` 或凭据文件，也未注入真实 key。见 [启动时登记](../workers/index.js#L1193)、[DSH 登记条件](../workers/index.js#L825) 和 [凭据检查](../workers/dsh.js#L387)。

独立用真实 DSH 0.2.2-rc.5 的生产参数各试一次只读和写手模式。两者均退出 1，事件都为 `session`、四条 `status` 和 `final`，错误均为 `MISSING_CREDENTIAL`。失败 JSONL 无 `model` 或 `model_name`，成功响应是否带模型字段仍未实测。⑤ 的临时 DSH 桩用合成登记值，与本节真实启动的结果无关。

### ⑤ 保留 PROJECT.md 的真实合并通过

在合成提醒页项目中保留负责人生成的 `PROJECT.md`。一次确认派发后，默认 Codex 写手桩改私有副本，默认 DSH 测试桩提交 `tests/acceptance.test.js`，实际沙盒测试通过，智谱复核桩回传通过，随后出合并卡。批准前原 `a.js` 字节仍为基线。合并卡只列新增盲测文件和修改 `a.js`，发布闸门基线及冻结清单均排除托管的 `PROJECT.md`。调用生产发布执行器后返回 `ok:true`，合并卡清除，`PROJECT.md` 字节不变，盲测文件真实落盘。加载已发布模块，0、1、2 项分别得到「暂无任务」「今天有 1 项任务」「今天有 2 项任务」。

### 本轮测试计数

| 检查 | 结果 |
| --- | --- |
| ③④⑤ 相关现有专项 | 4 passed，0 failed |
| `npm run test:integration` | 46 passed，0 failed，7 skipped |

现有专项中的 ③ 验证宿主状态和卡数据，没有断言用户可见的卡面文字。默认工具沙盒会阻止应用测试沙盒启动，获准复跑后专项和合成全链通过。全量 `npm test` 含会执行 Git 的临时仓库用例，按本次明确要求未运行该套件。本轮没有运行 Git 命令。
