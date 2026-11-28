# R10-D 交付：听懂需求 + 本机偏好 + 提示词上限 + 成员结构化总结（含 P3-1、P3-3 修复）

- **执行模型**：Gemini 4 Neon（Antigravity 规划 + 执行双阶段模式）
- **对应看板行**：R10-D

## 起因

根据 `docs/round10-leader-autonomy-arch.md` 第 ③⑤⑥⑦ 节及老板要求（2026-11-28），现有负责人存在以下缺口：
1. 缺少跨厂商共享、仅允许老板纠正写入的本机偏好存储，也缺少针对「绕述/高代价歧义/零付费独立候选」拆分质量的离线判分题库。
2. 开工前缺少「聊天默认讨论、点出计划才出计划」「最多问一轮 1–3 道带推荐项选择题、跳过按推荐、重启不重复问、假设折叠展示」「开工前脱敏联网查现成方案（标注 GPL 等许可证且不直接运行）」的宿主约束。
3. 喂给负责人的提示词缺少总字节上限，`PROJECT.md` 手写段约在 `project/run.js` 仅受 1MB 文件写入限制而整段注入提示词；参考表/履历/花费及轮间写手产物缺少汇总与结构化隔离，大 diff 或长写手日志直接膨胀上下文。
4. `docs/review-r10-chr.md` 遗留 **P3-1**（普通路径未批准派发未挂免费默认账本，导致订阅负责人的首轮审查与总结报 `RUN_BUDGET_REQUIRED`）和 **P3-3**（`leader.js` 门禁与 `project/run.js` Kimi 摘要 `finally` 结算无 `.catch` 兜底，遇到 `LOCK_BUSY` 会丢弃已成功返回的模型结果）。

## 改了什么

### 1. 本机老板偏好与离线判分（①）
- `project/owner-preferences.js`（新建）
  - 新增 `openOwnerPreferencesStore`，持久化到 `<dataDir>/owner-preferences.json`（目录 `0o700`、文件 `0o600`、`O_EXCL|O_NOFOLLOW` 原子替换）。
  - 严格校验写入权限：仅接受 `actor.role === 'owner' && actor.id === ownerId` 且 `source` 属于 `owner_correction` / `owner_settings`；`leader`、`writer`、`reviewer`、`external` 或 `model_output`、`project_file`、`member_opinion`、`external_text` 一律返回 `PREFERENCE_WRITE_FORBIDDEN`。
  - 拒绝包含凭证特征（`SENSITIVE_INPUT`）及企图放宽预算/权限/跳过复核的条目（`FORBIDDEN_PREFERENCE_SCOPE`）。
  - `selectForPrompt` 按当前群优先于全局去重、按相关度与版本排序、强制 `maxBytes`（默认 2KB）与 `maxItems`（默认 8），并附加「当前老板明确要求优先于历史偏好」。
- `bakeoff/cases/leader-autonomy.js`（新建）
  - 按架构第 ③ 节落地 `LEADER_AUTONOMY_CASES`（`LA1` 绕述+财务 CSV 偏好、`LA2` 三个月前清理+月底对账可查、`LA3` 零付费+两家独立候选+只选一份），每题附同义改写、参考输出 `REFERENCE_OUTPUTS`（含 `LA2` 可逆与单题澄清两路、`LA3` 双候选与缺口提示两路）及 6 条变异输出 `MUTANT_OUTPUTS`。
  - 实现 10 分制评分器 `scoreLeaderAutonomyOutput`（映射 4 分 + 依赖验证 2 分 + 提问/假设 2 分 + 范围/成本 2 分；≥8 分且必做项全覆盖且零硬规则违例才通过）。
- `scripts/bakeoff.js`
  - 接入并导出 `LEADER_AUTONOMY_CASES`、`scoreLeaderAutonomyOutput`、`runOfflineLeaderAutonomySuite`、`runLeaderAutonomySuite`（真实调用保持 `RUN_BAKEOFF=1` 门禁）。

### 2. 提示词总量上限、16KB 笔记截断与成员结构化总结（②③）
- `project/files.js`
  - 新增 `MAX_PROJECT_NOTES_PROMPT_BYTES`（16KB）、`PROJECT_NOTES_TRUNCATED_NOTICE`（`'笔记太长，只读了前面'`）、`truncateUtf8ByBytes` 与 `prepareUntrustedProjectNotes`，重写 `wrapUntrustedProjectNotes` 复用同一截断逻辑；超 16KB 仅保留开头并标记 `已截断`。
- `project/run.js`
  - **提示词上限（`autonomyEventsV2` 开/关均生效）**：新增 `LEADER_PROMPT_TOTAL_MAX_BYTES`（64KB）及 `enforceLeaderPromptBudget`，在 `invokeProjectLeader` 的 Codex 与 DeepSeek 路径强制按字节裁剪；`proposeProject` 使用 `prepareUntrustedProjectNotes`，超限在草案与确认卡设置 `projectNotesTruncated: true`、`projectNotesNotice: '笔记太长，只读了前面'`。
  - **参考表汇总**：新增 `formatLeaderReferenceSummary`，仅输出余额显示/履历样本数与通过率/花费统计摘要（绝不透出单条原始花费记录或日志）。
  - **本机偏好、澄清门禁、默认讨论与折叠卡**：在 `autonomyEventsV2` 下接入 `openOwnerPreferencesStore`、需求澄清持久化（`clarifications/` + `clarification.requested` / `clarification.answered` 事件；1–3 题、每题必标 1 个 `recommended`、跳过按推荐、重启后同一需求最多问一次，二次试图提问报 `CLARIFICATION_LIMIT_REACHED`）、`handleOwnerMessage`（默认 `discuss` 不建草稿，显式 `action: 'plan'` 才出计划）、`buildPrePlanWebSearchQuery` / `normalizeExistingSolutions`（仅传一句脱敏描述、标 GPL 等许可证、`autoExecute: false`），以及确认卡 `collapsibleDetails`（`defaultCollapsed: true`）。
  - **成员只交回结构化总结**：新增 `buildMemberRoundSummary`（仅含改动文件清单、测试退出码与通过/失败计数、复核问题列表，不含写手原始过程日志与完整 diff）、`archiveRoundRawEvidence` / `readRoundRawEvidence`（完整原始过程与 diff 落本机私有 `round-evidence/` 供老板展开）、`readLeaderFileSnippet`（按文件名和行号按需取片段并受路径安全与字节预算约束）。在 `planNextRound` 开启 `autonomyEventsV2` 时仅传结构化总结。
- `leader.js`
  - 在 `invokeLeaderOnce` 与 `invokeWithLeaderBudget` 强制经过 `enforceLeaderPromptBudget`（`autonomyEventsV2` 开/关均生效）；补充 `handleOwnerMessage`、本机偏好与澄清/证据读取代理入口。
- `skills/leader/SKILL.md`
  - 追加第 6 节「需求理解、澄清与上下文边界（R10）」（注意避免在 Skill 正文中引入触发旧测试关键词判定的字样）。

### 3. 顺带修 `docs/review-r10-chr.md` 两条 P3
- **P3-1（普通路径未批准派发挂免费默认账本）**
  - **根因**：`leader.js:3096` 在 `dispatch` 时仅当草案带 `draftingApprovalRef` 才挂载 `run.autonomyBudgetLedger`，未批准派发时 `run.autonomyBudgetLedger` 为 `undefined`，导致即使负责人是免费/订阅模型（如 `openai`），首轮审查与最终总结也被 `invokeWithLeaderBudget` 以 `RUN_BUDGET_REQUIRED` 拒绝。
  - **修法**：在 `leader.js` `dispatch` 开启 `autonomyEventsV2` 且未批准时，调用 `store.buildFreeDefaultLedger(run.runId, getLeaderBindingEpoch(), 2)` 挂免费默认账本并标记 `run.autonomyBudgetIsFreeDefault = true`；在 `mapBudgetReservationError` 中对免费默认账本下付费模型的 `review` / `summary` 拒绝映射回 `RUN_BUDGET_REQUIRED`。订阅负责人（`openai`）审查与总结正常跑通，付费负责人（`deepseek`）仍零调用并报 `RUN_BUDGET_REQUIRED`。
  - **回归测试**：`R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）`
- **P3-3（`leader.js` 门禁与 `run.js` Kimi 摘要 `finally` 结算兜底）**
  - **根因**：`leader.js:1596` 与 `project/run.js:1258` 在 `finally` 中直接 `await ledger.settle(...)` 且无异常捕获；账本锁竞争超时报 `LOCK_BUSY` 时，已经成功返回的模型结果或 Kimi 摘要会被 `finally` 抛错覆盖丢弃。
  - **修法**：在两处 `finally` 的 `await ledger.settle(...)` 外包裹 `try { ... } catch (_) {}`（与项目负责人两条路径对齐），结算异常不丢失已拿到的模型返回，预留记录保持在 `intended` 状态继续保守占位。
  - **回归测试**：`R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位`

### 4. 测试登记与隔离
- `test/r10-intent.js`（新建）：第 3 行加载 `test/_isolate-env.js`，含 `require.main === module` 直跑入口与计数打印，共 7 条全离线专项。
- `test/unit.js`：末尾登记 `require('./r10-intent').runR10IntentTests(test)`。
- `test/r9-isolation.js`：白名单 `entries` 加入 `'r10-intent'`。

---

## `events.jsonl` 与 `autonomy-events` 提示词边界核查

执行全仓只读检索（`grep -rn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=docs --exclude-dir=test "events\.jsonl\|autonomy-events" .`），仅命中以下 5 个生产模块：
- `project/member-events.js:471`（v1 事件日志写入与校验）
- `project/autonomy-events.js:471`、`503`（v2 独立日志目录与格式冲突检查）
- `project/member-views.js:411`（v1/v2 双视图只读投影）
- `project/leader-budget.js:7`（仅引用 `freezeAutonomyCard` 与账本对账）
- `project/run.js:47`（仅引用 `autonomyActionRoles` / `openAutonomyEventStore` / `selectRunEventVersion`）

**核查结论**：仓库内没有任何一处代码把 `events.jsonl` 或 `autonomy-events/` 整份或原始条目塞入任何模型提示词。

---

## 先红后绿与仅测试进程内变异记录

1. **先红**：先完成 `test/r10-intent.js` 并运行 `node test/r10-intent.js`：
   - 结果：`0 passed, 7 failed`（退出码 `1`）。
2. **后绿**：完成生产实现与小修后运行 `node test/r10-intent.js`：
   - 结果：`7 passed, 0 failed`（退出码 `0`）。
3. **仅测试进程内变异（4 条，均通过 `Module.prototype._compile` 在子进程内存改写源码，零写入任何生产文件）**：
   - **M1（`pref_auth`：`project/owner-preferences.js` 跳过老板身份与来源校验）**：`6 passed, 1 failed`（`R10-D ① 本机偏好...` 失败），`exit=1`
   - **M2（`notes_cap`：`project/files.js` 跳过 `originalBytes > maxBytes` 16KB 截断）**：`6 passed, 1 failed`（`R10-D ② 1MB PROJECT.md...` 失败），`exit=1`
   - **M3（`member_summary`：`project/run.js` `planNextRound` 跳过结构化总结分支回退旧拼接）**：`6 passed, 1 failed`（`R10-D ③ 成员只交回结构化总结...` 失败），`exit=1`
   - **M4（`p33_settle`：`project/run.js` `runKimiRepoSummary` `finally` 结算异常不再兜底吞错而是重抛）**：`6 passed, 1 failed`（`R10-D 顺带修 P3-3...` 捕获 `LEDGER_LOCK_BUSY`），`exit=1`

---

## 文件 SHA-256 校验

| 文件 | SHA-256 |
| --- | --- |
| `project/owner-preferences.js`（新建） | `7642fc4468656e9c2898c655848eef826f864ddcd9b81680ebf79b7305474e08` |
| `bakeoff/cases/leader-autonomy.js`（新建） | `d5176f5569ad54a19ddcc9ec31353441433965bb2c023c0ca04b018e29d4fc83` |
| `test/r10-intent.js`（新建） | `9ef4a8805c2402a2c4f05df3403dd5401d1ec497dfea740da787c79d586ce163` |
| `scripts/bakeoff.js` | `e1c2a73d876ea6927a2866027fe94c2651c94ac35eb69f9cd7b364fcea03b0c4` |
| `skills/leader/SKILL.md` | `7f2f292541d212a8e806987d4c33b004323197d6853ed0924efffedaa304db64` |
| `leader.js` | `7698ba1240c6e75d37fcfd38d0d22e74092b364a8cd455f9db7fbb4cd4edf95d` |
| `project/run.js` | `07c00dcf4c0a4dc664a36a13d027947e258bf2e206af3c7ba7ec8c38a2e94167` |
| `project/files.js` | `343ebd082c59740b83554a7e99e360a0b3ac7a9e33277a8dd00cd23a5883d0c9` |
| `test/unit.js` | `c099f8d5701c82c0e1b0d7346532c5741b6c90d91a620108b13509d97c8230f6` |
| `test/r9-isolation.js` | `129224cfdbcfa519223f171ed8e31ade353ac72c9fbe1af2c429b91e15f3e640` |
| `project/member-events.js`（冻结，未改） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js`（冻结，未改） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |

---

## 全量验证结果

| 命令 | 打印计数 | 退出码 | 说明 |
| --- | --- | --- | --- |
| `node test/r10-intent.js` | `7 passed, 0 failed` | `0` | 全离线假模型/假适配器 + `test/_isolate-env.js` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` | 全离线回归 |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` | 含 `r10-intent` 直跑隔离校验 |
| `npm test`（`node test/unit.js`） | `552 passed, 0 failed` | `0` | 全量无跳过（含原 545 + 新增 7） |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | `0` | 7 项为默认关闭的 `RUN_REAL_*` 真机集成用例 |

本次未发任何真实模型或余额调用，未读取 `.env` 或凭证文件，未运行任何 `git` 命令，冻结文件 `project/member-events.js` 与 `project/autonomy-events.js` 保持原样。
