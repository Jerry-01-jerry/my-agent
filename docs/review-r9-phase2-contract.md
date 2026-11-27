# R9-P1R 二期 L1-R：事件契约复核

## 起因

R9-P1（写手 GPT/Codex）按二期架构 §4–§4.2 与 §6 L1 的完成条件交付了事件契约与存储模块 `project/member-events.js`。Muse 11-26 15:06 验收并开出本行（L1-R）：在放行 L2–L5 之前，由与写手异厂的复核员逐条判定 result/host 拆分与幂等比较集、封闭动作表与角色权限、回执、半行修复顺序、中段损坏冻结、权威边界六项是否与文档一致，并对交付「供 L1-R 复核的接口」末条自定的字段表示给出「冻结 / 需改」裁定，结论分 P0/P1/P2（§6 L1-R 行：「确认 result/host、动作及角色、回执、日志恢复和权威边界，冻结 schema 及动作表后放行 L2–L5」）。

**执行者说明**：本行名义执行者为 AWS Quick；按老板 2026-11-26 的明确指令改由 AutoClaw（AutoClaw 应用内验收执行者）执行。AutoClaw 与写手 GPT 异厂，满足行内异厂要求；本行其余要求（只读、不跑命令、不改代码与看板）全程遵守。

## 查了什么

- 通读 `tasks/BOARD.md`（R9-P1R 行、规则 1–7）、`docs/round9-phase2-arch.md`（重点 §4、§4.1、§4.2、§6 L1/L1-R 行）、`docs/handoff-r9-p1.md`、`project/member-events.js`（全文逐行）、`test/r9-member-events.js`（全文 17 条回归）；另用检索核对 `test/unit.js:1033`（一行接入）与 `project/candidate-gate.js` 的 `CREDENTIAL_SIGNATURES`（:72–74，含 `sk-` 形态）与 `collectHostSecrets`（:383、导出 :1052/:1058）——`member-events.js:7` 的依赖属实。
- **未运行任何命令**（本行要求只读、不跑命令）：未复跑 `node test/r9-member-events.js`、未跑 `npm test`。R9-P1 交付声称的 17/17、npm test 275、集成 41+7 跳过均**未复跑、采信其自报**；本文所有结论基于对实现与测试代码的通读比对。下文行号以本轮读到的文件为准。

## 一、逐条判定（六项）

### 1. result/host 拆分与幂等比较集 —— 已一致

- 信封七字段 `REQUEST_FIELDS`（member-events.js:13）= 架构 §4 信封去掉宿主补齐的 `who/host`；`validateRequest` 以 `exactFields(event, REQUEST_FIELDS)`（:275）拒绝客户端多带 `host/who`——§4.2「客户端提交 host 即拒绝」，测试 :65 坐实（`request({host:{}})`、`request({who})` → `INVALID_EVENT`）。
- 比较集严格等于 §4.2 清单：`comparable()`（:324-327）返回 `{schemaVersion, scope, who, to, action, causationId, result}`，`host` 完全不参与摘要（`digest()` :333-335 只吃 comparable）；测试 :141 断言落盘事件 host 上无 `digest` 字段。
- `who` 只取认证通道参数：`append(raw, authenticatedWho, deriveHost)`（:589）内 `structuredClone(authenticatedWho)`，原始 JSON 无法注入 who——§4「who 由宿主从认证通道填入」。
- 回执键（:329-331）= `canonicalize([scope, who, requestId])`：scope 六字段（:12）+ who（id+role）+ requestId，与 §4.2 查键 `(spaceId,bindingEpoch,runId,taskId,round,attempt,认证发送者ID及角色,requestId)` 一致；测试 :131 钉住「认证主体参与幂等」（同 requestId 不同 who.id → 新事件）且重试时 authorize 仍复核。
- JCS 规范化（:164-182）：对象键 `Object.keys(value).sort()`（:178，UTF-16 码元序）、数组保序（:168-176）、数字走 `JSON.stringify` 的 ECMAScript 最短往返；测试 :92 钉住 `1.0→1`、`-0→0`、组合字符码点保留、`"10"<"2"` 字符串序；测试 :110 钉住换键序/`1.0` 重试返回原 eventId，换收件人/数组换序/改 result → `REQUEST_CONFLICT`（:603）——§4.2「对象换键序或合法的 1.0 与 1 得到相同内容；换收件人、数组次序或答案得到冲突」全部对上。
- I-JSON（:95-162 手写分词器）：重复键在转义解码后比对（:143，`"\u0078"` 与 `"x"` 判重）、非有限数、超安全整数、非法 Unicode（:82-89 拒孤立代理项与非字符）、非法 UTF-8（fatal TextDecoder）；测试 :100 全覆盖，另钉住 `__proto__` 自有属性不污染原型。
- 凭证扫描先于摘要：`append` 流程 authorize（:596 附近）→ `checkSensitive`（:337-349，字面量≥8 过滤 + `candidate-gate` 令牌特征）→ 计算 digest → 查回执——§4.2「先按 R9-W2 的凭证字面量扫描拒收敏感输入，再于脱敏之前计算 SHA-256(JCS)」；测试 :278 坐实 `sk-` 形态与字面量均拒、日志保持零字节。

### 2. 封闭动作表与角色权限 —— 已一致

- 41 个动作与 §4.1 表逐行一致（本轮逐行比对 roles/result/host 三列均相符）；更强的是测试 :53 直接解析架构文档 §4.1 表格与导出的 `actionRoles`（:69-71）做 `deepEqual` 并断言恰 41 行——**文档与代码互相钉死**，冻结后改表必红。
- 角色闭集（:10）= `owner/leader/writer/reviewer/host/tester`；:277 每动作按表校验角色；内部角色（host/tester，:11）result 强制空对象、外部角色按动作必填字段（:291-293）；`chat.posted` 双通道（owner 带 `threadId/threadRevision/memberId/text`，host 记模型回复 `threadId/memberId/text`）在 `validateHost` :298-299 特判，与表一致。
- `*Ref` 统一 `{kind, sha256}`（isRef :208-210；非 FIELD_TYPES 字段且以 Ref 结尾默认 isRef，:255）；`host.logRef` 仅内部角色可为 null（:315）——§4「宿主内部事件及宿主测试器事件的 logRef 可为 null」；测试 :184 钉住空 logRef、空 result、内部请求标识恰为 `host-<eventId>`；测试 :65 钉住外部事件 `logRef:null` → `INVALID_EVENT`。
- 引用链：问答动作 causationId 必须指向同 scope 的 `member.blocked` 且 questionId 跨 result/host 核对（:352-380）；`bubble.rendered` 必须 `factEventId === causationId` 且父事件不是气泡（§4.2「一次事实，两种显示」）；`run.resumed` 允许 attempt 严格递增、其余 scope 字段不变（§3 第 4 步「原 task/round 下新 attempt」）。测试 :259 覆盖。
- 宿主字段封闭：仅六个动作允许 `treeRef/checkpointRef/baseCheckpointRef` 缺失或 null（:302-309），对应 §4.1「失败或早停可缺候选与检查点引用」「测试被终止时退出码可为 null」（exitCode :228）；此外 host 多一字段即拒（:310-311）。

### 3. 回执 —— 已一致

- 顺序与崩溃窗口：`commit` 先预写回执（tmp+fsync+rename+父目录 fsync，:490 注释「Prewrite the receipt. Only a matching complete event commits it.」）再追加事件行并 fsync。两个 crash 窗口各有测试：预写后事件未落盘 → 孤儿回执**不消费请求**、重试取新 eventId（测试 :175）；事件落盘后进程死 → 重启恢复原回执、同键重试返回原事件（测试 :160，子进程 exit 23 模拟崩溃）。选「先回执后事件」的方向正确——反过来会制造「事件在而回执失」的冻结态。
- 摘要只进私有索引：回执在 `spaces/<spaceId>/event-receipts/`，目录 0700、文件 0600（测试 :141 逐个 stat）；重启时 `validatePersisted` 读回执与事件互验 key/digest，重复回执键 → 冻结。
- 同键同内容返回原 eventId（repeated:true）、同键异文 `REQUEST_CONFLICT`（:603；测试 :110/:160）。

### 4. 半行修复顺序 —— 已一致

`recoverTail`（openMemberEventStore 内闭包函数，主体 :537-549）顺序 = 残行字节移存 `events.jsonl.torn-<seq>`（persistNewFile 持久化，:537；同号已有归档且字节不同则换名另存不覆盖，:540）→ `ftruncate` 到最后一个 `\n` 之后（无完整行截 0，:542）→ fsync → 追加 `log.repaired`（:549）——与 §4.2 逐字一致。加固点：

- `log.repaired` 的 `host.lastGoodSeq` 强制 `=== seq-1`（:321），修复事件只可能出现在尾部；
- 修复事件作用域为项目级、无历史事件时 `bindingEpoch=0`（:546；handoff 自定项，合理）；
- 「重开不重复修复」由 seq 后缀自失效保证（修复事件入账后 `events.length` 增长，旧 torn 文件不再被读取；测试 :200 断言重开读取与首次修复结果 deepEqual）；
- 三个 crash 窗口都测到：半写即修（:200）、截断后修复标记未写（:215）、首行即半写（:215，`lastGoodSeq 0`）。

### 5. 中段损坏冻结 —— 已一致

- 打开时逐行全量校验（信封、角色、scope、序号连续性 `host.seq === events.length+1`、身份、回执、引用链），任一行坏 → `issue=LOG_CORRUPT`，`read()` 返回可信前缀+issue，后续 append/appendInternal 全拒，原盘字节不动——测试 :225 覆盖四种形态（中段坏行+后续好行、完整坏末行、序号缺口、重复 eventId）且逐一断言原盘保留。
- 未知版本/动作：运行时请求直接拒（`UPGRADE_REQUIRED`，:264-271，存储不冻结）；盘上出现未来版本/动作 → `issue=UPGRADE_REQUIRED` 停投影提示升级、原记录保留（测试 :243）——§4「遇未知版本或动作即停止该项目投影并提示升级，保留原记录」。
- 运行中写失败 → `RECOVERY_REQUIRED` 冻结（:495），重启走尾部修复——fail-closed，与「停在最后可信状态，冻结相关操作」一致。

### 6. 权威边界（只有草稿、模式、问答以事件为准）—— 已一致（机制层面正确留白）

- 模块对一期执行状态、写锁、发布、预算**无任何权威主张**：`appendInternal`（:614）限定宿主/测试器内部角色、禁 `log.repaired`，交付文档明说「调用者在一期权威记录提交后追加审计事件」「状态转换与副作用对账由对应业务模块接入」——§4「一期执行状态、写锁、发布和撤销以一期各自的状态及恢复记录为准，预算以现有账本为准」。
- 草稿/模式/问答的「校验转换并持久追加后才确认和广播」机制已备：`append` 流程为 validateRequest → authorize（宿主业务授权回调）→ 凭证扫描 → 摘要 → 查回执 → validateCausation → `deriveHost`（业务状态转换校验，仅新请求执行，:609）→ commit；返回后由调用者广播。幂等重试不重走 deriveHost（测试 :141 断言重试时不得重新推导期限、原 deadline/recordedAt 保持）。
- `effect.intended/effect.resolved` 已入表（:40-41）供外调对账；「只有意图时保留待核对并禁止自动重发」的执行归业务模块（L4/L7），本层不越权。
- 说明：权威边界属设计声明，无（也不宜有）专门单测，靠 L2–L7 的使用方式落实；本轮判其机制留白正确。

## 二、自定字段表示裁定（交付「供 L1-R 复核的接口」末条）

| 自定表示 | 实现位置 | 判定 |
|---|---|---|
| `to` = 收件者 ID 或 `null` | 信封校验 :279 | **冻结**（§4 信封字段；测试 :141 中 `member.blocked` 的 `to=owner.id` 符合 §3 路由） |
| 模式枚举 `auto/group/independent` | :218 | **冻结**（§1 三模式一一对应；`mode.changed.result.mode` 与 `task.assigned.host.mode` 同枚举） |
| 来源 `owner/leader` | :222 | **冻结**（§1：负责人=leader、直接指派=owner） |
| 用量质量 `reported/estimated/unknown` | :219 | **冻结**（§4.1 实报/估算/未知） |
| 金额/释放量带单位非负安全整数；未知实耗金额可空 | :229-231 + :320 护栏 | **冻结**（§4.2 整数最小货币单位；实现比文档多一条 `amount===null ⇒ quality==='unknown'`，方向正确） |
| 新日志首行即半写 → 修复事件 `bindingEpoch 0` | :546 | **冻结**（无事件即无绑定，语义合理且已写入交付） |
| （未点名但属自定）时间戳格式 `YYYY-MM-DDTHH:MM:SS(.sss)?Z` | isDate :201-206 严格校验+Date 往返验证 | **冻结**，建议随冻结说明一并记录（`deadline/expiresAt/recordedAt` 全走它） |

## 三、新发现问题

### P1-1 scope 形态未按动作封闭（冻结前应补）

`validateRequest` 现有约束只有三个方向：项目级动作（`mode.changed/chat.posted/log.repaired`）强制 `runId/taskId=null`（:287-288）；草稿动作强制 `runId=null` 且 `taskId` 非 null（:289）；`round/attempt` 依赖 `runId` 非 null 的一致性（:286）。**反向未封**：run/round/task 级动作（`run.started`、`round.started`、`task.assigned`、`member.blocked`、`review.*` 等）不要求 `runId/taskId/round/attempt` 非 null——`run.started` 可带全 null 的运行定位字段通过信封校验，`round.started` 可缺 `round`，`member.blocked` 可缺 `taskId`。§4「项目级的运行定位字段为 null」只写了项目级为 null，未写运行级非 null，实现也未正向强制；冻结后 L2 投影/L3/L4 信任信封校验，运行级事件落进项目层会造成投影归组歧义，各模块要么各自补校验、要么各自猜测。

修法（小改）：动作表加一列 scope 形态（project/draft/run/round/task/attempt）或一张 action→scope 形态映射，`validateRequest` 按表正向校验（run 级 `runId` 必填，round 级另要求 `round` 必填，task 级 `taskId` 必填，attempt 级 `attempt` 必填），补 4–6 条测试（如 `run.started` 带 null runId 必须拒）。若 Muse 决定把 scope 形态交由 authorize/deriveHost 兜底，也须在冻结说明里显式写明归属，不留空白。

### P2-1 `callId` 可空未与「未用预留」语义联动

§4.1「未用预留释放时 callId 可为 null」隐含 `callId=null ⇔ 该次结算无真实调用`；实现只约束 `amount===null ⇒ quality==='unknown'`（:320），`quality=reported` 且 `released>0` 时 `callId` 也可为 null（callId 类型仅 null-or-isId，:229）。修法：`callId===null` 时要求 `quality==='unknown'`（与 amount 联动）；或在冻结说明里把 released 的部分释放语义写明后再放行。

### P2-2 文本字段无长度上限

`text/answer/goal/question/reason/summary` 任意长度入日志。§6.1 把限长放在 IPC 入口层（「提案、回答及聊天入口可携带对应的限长表单文本」），事件层契约未写——建议冻结说明显式记录「限长由入口层负责」，或给事件层一个宽松上限（如每字段 64 KiB）防日志膨胀与 L2 回放内存放大。

### P2-3 孤儿回执文件不清理

预写回执后事件未落盘的 crash 窗口留下永久无主回执文件（测试 :175 只验证「不消费请求」，未验证清理）。私有目录内垃圾、量级极小，保留亦符合「保留原记录」的保守取向——可不改；若要改，open 时对 receipts 目录做一次「eventId 不在日志中则跳过（或归档）」的清扫并在修复事件 reason 里注明。

### P3-1 `isId` 不拒控制字符

isId（:189-191）只查非空+首尾无空白，`requestId/taskId/runId/memberId` 等可含 `\n`、`\t`、引号。日志行安全（canonicalize 全转义，单行不被破坏），但下游终端/日志展示可能被换行注入。修法：isId 追加对控制字符与 `\u2028/\u2029` 的拒绝（复用 matches :193-195 的风格）。

### P3-2 `unit` 取值域未定

`usage.settled` 的 `unit` 走 isId 任意字符串（FIELD_TYPES 无 unit，:255 默认 isId）。建议冻结说明写明取值（ISO 4217 货币码 / `calls` 等封闭集合），L4 结算按集合校验。

## 四、结论

**改后冻结。** 六项判定全部「已一致」，自定字段表示七项全部「冻结」；唯一阻塞项为 P1-1（scope 形态封闭，改动小）。修掉 P1-1 后即可冻结 schema 与动作表、放行 L2–L5；P2-1/P2-2 建议随冻结说明一并记录（或顺手修掉，均为小改）；P2-3 与两条 P3 不阻塞放行。无 P0。

复核方式声明：本轮只读、未运行任何命令；文中「测试 X 钉住了 Y」均基于对 `test/r9-member-events.js` 的通读而非复跑；R9-P1 交付自报的 17/17、npm test 275、集成 41+7 跳过未复跑、如实采信。实际读了：`tasks/BOARD.md`、`docs/round9-phase2-arch.md`、`docs/handoff-r9-p1.md`、`project/member-events.js`（全文）、`test/r9-member-events.js`（全文）、`test/unit.js`（:1033 附近核对单行接入）、`project/candidate-gate.js`（检索核对两处导出）。跑了哪些命令：无。本行未改 `tasks/BOARD.md`（行内要求不改看板），状态待 Muse 更新。
