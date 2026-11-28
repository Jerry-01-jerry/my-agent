# R10-DF 交付：修 `docs/review-r10-dr.md` 问题（①–⑧，P2-3 不做）

- **执行模型**：Google Gemini（Antigravity · Gemini 4 Neon Orchestrator + Hydrogen High 执行）
- **对应看板行**：R10-DF
- **范围说明**：按任务板行内 ①–⑧ 修复 `docs/review-r10-dr.md` 中的 **P1-1、P2-1、P2-2、P2-4、P2-5、P2-6、P2-7、P3-1**；**P2-3（桌面入口/卡片接线）不在本行范围，未改 `main.js`、`leader.html` 等前端或 IPC 文件**。

---

## 起因

`docs/review-r10-dr.md` 对 R10-D 进行只读复核后，指出以下 1 项 P1、6 项 P2（不含 P2-3）和 1 项 P3 问题：
1. **P1-1**：普通修订 DeepSeek Flash 摘要在 `context.js` 的 `callSummary` 回调里仍发送未裁剪的原始 `messages`，与账本预留估算不一致；关开关时旧 Flash 摘要路径不受 `leaderPromptMaxBytes` 约束；`runKimiRepoSummary` 仅按 40,000 JS 字符截断，中文内容可超 64 KiB 字节上限；两个 Codex 入口按 `content` 统计 64 KiB，未计入固定提示前缀及 JSON 序列化开销。
2. **P2-1**：`enforceLeaderPromptBudget` 简单按 `system` 55% 前缀与 `user` 尾部截断，长自定义 Skill 或长用户输入可能把 Skill 硬规则、输出要求、已就绪成员名单或末尾 JSON 输出样例截断甚至留半截模板。
3. **P2-2**：`skills/leader/SKILL.md` 第 6 节在 `autonomyEventsV2` 关闭时仍无条件注入，且第 6.4 条表述与只读 Codex 执行器「严禁联网」冲突。
4. **P2-4**：`leader.js` 与 `project/run.js` 的偏好写包装透传调用方 `actor` / `source` / `spaceId`，缺少由宿主注入已认证老板身份的封装。
5. **P2-5**：`round-evidence/` 读写端未复用 `member-evidence.js` 的私有存储守卫（属主、`0700`/`0600`、普通文件、`nlink === 1`、非符号链接、定位与 `spaceId`/`runId`/`round` 归属核对）。
6. **P2-6**：普通派发在 `autonomyEventsV2` 开启时首轮审查与最终总结仍拼接 `task.result`/`retainedResult` 原文；`archiveRoundRawEvidence` 未保存写手完整 `transcript`/`toolCalls`/`events` 且冻结候选成功发布分支未触发归档；`readSafeFile` 仅做逐段 `lstat` 校验后再按完整路径 `open`，缺乏父目录 fd 绑定与打开后重核防并发替换（`requestedLeaderSnippets` 写入口归 E 行，本行不动）。
7. **P2-7**：`events.jsonl`、`autonomy-events/` 等宿主事件日志不在 Kimi 全库采样与 `readLeaderFileSnippet` 拒绝表内。
8. **P3-1**：R10-D 交付缺少先红后绿与全部进程内变异的完整命令与输出记录。

---

## 改了什么

### 1. ① P1-1（摘要与账本同源、关开关 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限）
- **`providers/openai.js`**：
  - **根因**：`chatCli` 内联拼接 `promptHeader` 与每行 `JSON.stringify({ role, content })`，上层 `leader.js` 无法提前按实际 stdin 字节计量。
  - **修法**：抽出并导出 `formatCliStdinPayload(messages, options)`（及 `FIXED_PROMPT`、`WEB_PROMPT`），`chatCli` 直接复用该函数写入 `child.stdin`。
- **`workers/codex.js`**：
  - **根因**：`start()` 只在外部传参时截取前缀与指令，若启用 `maxPromptBytes` 未做最终写入兜底校验。
  - **修法**：在 `read-only` 写入 `child.stdin` 前当存在 `task.maxPromptBytes` 时再做 UTF-8 字节兜底校验并截断。
- **`context.js`**：
  - **根因**：`runDeepSeekSummarize` 将未裁剪的 `messages` 传给 `ds.chat`，且 `callSummary` 回调签名 `maxTokens => ds.chat(messages, ...)` 无法接收上层账本已裁剪的消息。
  - **修法**：新增 `truncateUtf8Bytes` 与 `enforceSummaryMessagesByteLimit(messages, maxBytes = 64 * 1024)`；`callSummary` 回调的第三参升级为 `(maxTokens, overrideMessages) => ds.chat(Array.isArray(overrideMessages) ? overrideMessages : boundedDefaultMessages, { ...options, maxTokens })`；直接无 `callSummary` 调用时同样强制 `maxSummaryInputBytes`（默认 64 KiB）JSON UTF-8 字节上限。
- **`leader.js`**：
  - **根因**：`invokeLeaderOnce` 与 `invokeWithLeaderBudget` 仅按消息正文合计字节上限，且仅在 `summaryBudgetLedger` 存在时才传 `callSummary`，`autonomyEventsV2` 关闭时旧 Flash 摘要绕过上限，开启时 `invoke` 未传入裁剪后的 `boundedMessages`。
  - **修法**：新增 `boundLeaderMessages(runtime, messages)`，针对 `openai` 用 `formatCliStdinPayload` 实测最终 stdin 字节，其余模型用 `JSON.stringify(ms)` 实测最终载荷字节；`invokeWithLeaderBudget` 将 `boundedMessages` 同时传给 `ledger.reserve`（对 `openai` 另附 `promptText`）与 `invoke(rsv.reservation.maxOutputTokens, boundedMessages)`；`propose` 修订路径在 `autonomyEventsV2` 开/关两种状态下均传入 `callSummary` 与 `maxSummaryInputBytes: leaderPromptMaxBytes`。
- **`project/run.js`**：
  - **根因**：`invokeProjectLeader` 的 Codex/DeepSeek 路径未计入 `buildTaskPrompt` 包装前缀/JSON 序列化字节；`runKimiRepoSummary` 用 `combined.length < 40000` 按 JS 字符截断且未经过 `enforceLeaderPromptBudget`。
  - **修法**：`invokeProjectLeader` 在 Codex 路径通过 `measureFinalBytes` 用 `buildTaskPrompt(..., 'read-only')` 实算最终 stdin 字节并把 `finalCodexStdin` 传给 `budgetLedger.reserve`（并给 `codexExec.start` 传 `maxPromptBytes: leaderPromptMaxBytes`）；DeepSeek 路径用 `JSON.stringify` 实算字节；`runKimiRepoSummary` 改为按 UTF-8 字节累计采样并调用 `enforceLeaderPromptBudget(..., { maxTotalBytes, measureFinalBytes: ms => Buffer.byteLength(JSON.stringify(ms), 'utf8') })`，预留与实际发送共用同一份 `messages`。
- **回归测试**：`test/r10-intent.js`「`R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限`」

### 2. ② P2-1（裁剪保留 Skill 硬规则、就绪成员名单与 JSON 输出契约）
- **`project/run.js`**：
  - **根因**：`enforceLeaderPromptBudget` 直接截断 `system` 超过 55% 的尾部与 `user` 超限部分，容易裁掉 Skill `## 3. 硬规则`、`## 4. 输出要求`、就绪成员名单及 `user` 末尾 JSON 样例。
  - **修法**：新增 `splitSkillProtectedSections`、`parseSystemPromptParts`、`composeSystemPrompt`、`splitProtectedUserTail`，在 `enforceLeaderPromptBudget` 中优先保留受保护的硬规则、输出要求、ready 成员名单及 `protectedUserTail`（与已知计划 JSON 契约尾段），先裁剪历史消息、非核心 Skill 段落、参考表汇总与目标/前置材料中段，再通过收敛循环保证 `measure(out) <= limit` 并保留 `[已截断：超出负责人提示词总量上限]` 标记；`proposeProject` 与 `planNextRound` 显式传入 `protectedUserTail`。
- **回归测试**：`test/r10-intent.js`「`R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记`」

### 3. ③ P2-2（SKILL.md 第 6 节仅在 v2 开启时注入、不与 Codex 严禁联网冲突）
- **`skills/leader/SKILL.md`**：
  - **根因**：第 6.1 条未区分纯讨论与显式起草 JSON，第 6.4 条表述未明确只读执行器严禁联网。
  - **修法**：保持第 1–56 行（第 1–5 节）一字未动；更新第 6.1 与 6.4 条，明确显式出计划/起草流程按要求输出 JSON、项目只读执行器严禁直接联网，现成方案检索仅由宿主脱敏通道执行。
- **`project/run.js` & `leader.js`**：
  - **根因**：`loadLeaderSkill` 无条件返回整份 `SKILL.md`。
  - **修法**：`loadLeaderSkill(skillPath, { autonomyEventsV2 = false } = {})` 在 `autonomyEventsV2` 为 `false` 时通过 `stripR10SkillSection` 剥离第 6 节，使关开关时送给模型的 Skill 与 R10-D 前一致；`invokeProjectLeader`、`dispatchProject`、`leader.js:propose` 全部传入 `{ autonomyEventsV2 }`；`proposeProject` 的 `webSearchHint` 同步改为仅说明宿主脱敏通道已启用并标注「只读执行器严禁自行联网」。
- **回归测试**：`test/r10-intent.js`「`R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突`」

### 4. ④ P2-4（偏好写包装由宿主注入已认证老板身份）
- **`project/run.js` & `leader.js`**：
  - **根因**：`recordOwnerPreference` 与 `deleteOwnerPreference` 包装直接展开 `{ spaceId, ...input }`，透传了调用方携带的 `actor` / `source` / `spaceId`。
  - **修法**：在两处包装中只白名单拾取 `{ key, value, category, keywords, scope }`，完全忽略调用方传入的 `actor`、`source`、`spaceId`，由宿主固定注入 `actor: memberOwner`（`{ id: 'project-owner', role: 'owner' }`）、`source: 'owner_correction'` / `'owner_settings'` 与当前 `spaceId`（`scope === 'global'` 时为 `null`）；底层 `owner-preferences.js` 仍保留对直接调用的权限拒绝检查。
- **回归测试**：`test/r10-intent.js`「`R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份`」

### 5. ⑤ P2-5（`round-evidence/` 读写复用私有证据守卫）
- **`project/run.js`**：
  - **根因**：`roundEvidenceFilePath` 对已存在目录未核验权限/属主/符号链接，读端直接 `fs.readFileSync(fp)` 未做 `O_NOFOLLOW`、`0600`、属主、`nlink === 1` 与 `spaceId`/`runId`/`round` 归属核对，也未拦截非法路径字符 `runId`。
  - **修法**：对齐 `project/member-evidence.js` 守卫逻辑，新增 `SAFE_EVIDENCE_RUN_ID` / `SAFE_EVIDENCE_SPACE_ID` / `round >= 1` 定位校验（拒 `INVALID_EVIDENCE_LOCATOR`）、`ensurePrivateEvidenceDir` / `verifyExistingPrivateEvidenceDir`（严格 `lstatSync` 检查非符号链接、目录、当前 UID 属主、严格 `0o700`，拒 `UNSAFE_STORAGE`）、`openPrivateEvidenceFile`（`O_NOFOLLOW | O_NONBLOCK` + `fstatSync` 严格校验普通文件、属主、`nlink === 1`、严格 `0o600`，拒 `UNSAFE_STORAGE`）、`persistPrivateEvidenceFile`（`O_EXCL` 临时文件 + `fsync` + 原子 `renameSync`）以及读取后核对 `schemaVersion === 1` 与 `spaceId`/`runId`/`round`（拒 `EVIDENCE_SCOPE_MISMATCH`）。
- **回归测试**：`test/r10-intent.js`「`R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验`」

### 6. ⑥ P2-6（普通派发结构化隔离、归档完整过程及成功发布分支、片段父目录防竞态）
- **`leader.js`**：
  - **根因**：`buildReviewMessages` 与 `buildFinalSummaryMessages` 无条件拼入 `t.result` / `t.retainedResult` 原文。
  - **修法**：新增 `buildPlainTaskStructuredSummary(task, labels)`（仅含任务 ID、指派、状态、版本、错误码、字节数、12 位 SHA-256、测试计数、来源数等结构化字段），在 `autonomyEventsV2` 开启时向 `buildReviewMessages` 与 `buildFinalSummaryMessages` 传入 `{ structuredOnly: autonomyEventsV2 }`（关开关保持原行为）。
- **`workers/codex.js` & `project/run.js`**：
  - **根因**：`workers/codex.js` 未向 `finishOnce` 返回完整 `transcript` 与 `toolCalls`；`project/run.js` 冻结候选成功发布分支在退出轮次前未调用 `archiveRoundRawEvidence`。
  - **修法**：`workers/codex.js` 在 `item.completed` 中记录受限长度的 `transcript`（`agent_message`）与 `toolCalls`（`file_change`、`command_execution`、`web_search` 等）并随结果返回；`project/run.js` 在 Qoder 沙盒写手与普通写手完成后将 `writerTranscript`、`toolCalls`、`rawEvents` 挂到任务记录，写入 `archiveRoundRawEvidence` 的 `writerLogs`，并在冻结候选**成功发布分支**触发 `archiveRoundRawEvidence(run, roundRecord)`。
- **`project/files.js`**：
  - **根因**：`readSafeFile` 在 `resolveSafePath` 逐段 `lstat` 后直接按字符串路径 `openSync`，父目录在 `resolveSafePath` 与 `openSync` 之间发生并发替换无法被检测。
  - **修法**：在 `readSafeFile` 中使用 `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` 依次打开并钉住项目根目录与所有父目录 fd（记录 `(dev, ino)`），在打开叶子文件（`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`）并保持全部 fd 打开状态下，重新核验绑定根目录、所有已钉住父目录的 `!isSymbolicLink()` 与 `(dev, ino)`、叶子节点的 `!isSymbolicLink()`、`nlink === 1`、`(dev, ino)` 及 `realpathSync` 仍在绑定目录内，发现并发替换立即拒绝（`SYMLINK_FORBIDDEN` / `PARENT_DIR_CHANGED` / `FILE_CHANGED_DURING_OPEN`）。
- **回归测试**：`test/r10-intent.js`「`R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态`」

### 7. ⑦ P2-7（事件日志加入 Kimi 采样与片段读取拒绝表）
- **`project/files.js` & `project/run.js`**：
  - **根因**：`events.jsonl`、`autonomy-events/`、`events.jsonl.torn-*`、`autonomy-spend-history.json` 等宿主事件/审计文件未在通用读取入口拦截。
  - **修法**：`project/files.js` 新增并导出 `classifyEventLogRelPath(relPath)`，匹配 `autonomy-events` / `member-events` / `round-evidence` / `r9-members` / `.my-agent` 目录及 `events.jsonl`、`events.jsonl.torn-*`、`autonomy-spend-history.json`、`autonomy-track-record.json`、`evidence-sources.json`、`owner-preferences.json` 等文件；`runKimiRepoSummary` 与 `invokeProjectLeader` 的 DeepSeek 文件名清单均过滤掉命中项；`readLeaderFileSnippet` 在 `readSafeFile` 前后均校验 `classifyEventLogRelPath` 并直接返回 `EVENT_LOG_FORBIDDEN`。
- **回归测试**：`test/r10-intent.js`「`R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表`」

---

## ⑧ P3-1 · 先红后绿与全部进程内变异记录（完整命令与输出）

### 1. 先红后绿
- **先红**（先将 7 条 R10-DF 用例写入 `test/r10-intent.js`，未改任何生产文件时运行 `node test/r10-intent.js`）：
  - 打印计数：`7 passed, 7 failed`，退出码：`1`（7 条旧 R10-D 用例通过，7 条新增 R10-DF 用例全部失败于目标缺口）。
- **后绿**（完成全部生产修复后运行 `node test/r10-intent.js`）：
  - 打印计数：`14 passed, 0 failed`，退出码：`0`。

### 2. 仅测试进程内变异（5 条，均通过 `Module.prototype._compile` 在子进程内存改写，零写入任何生产文件）

#### M1（`p11_flash_raw`：`context.js` `callSummary` 发送未裁剪的原始 `messages`）
- 完整命令：
```sh
node -e 'const Module=require("module"),orig=Module.prototype._compile;Module.prototype._compile=function(c,f){if(f.endsWith("/context.js"))c=c.replace("Array.isArray(overrideMessages) ? overrideMessages : boundedDefaultMessages","messages");return orig.call(this,c,f);};require("./test/r10-intent").runR10IntentTests(async(n,fn)=>{try{await fn();global.__p=(global.__p||0)+1;console.log("ok",n);}catch(e){global.__f=(global.__f||0)+1;console.log("FAIL",n,e.message);}}).then(()=>{console.log(`${global.__p||0} passed, ${global.__f||0} failed`);if(global.__f)process.exitCode=1;});'
```
- 完整输出（退出码 `1`）：
```text
ok R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限
ok R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持
ok R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论
ok R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总
ok R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算
ok R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）
ok R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位
FAIL R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限 v2=true Flash 实际发送字节 7997 超过 4096 上限
ok R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记
ok R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突
ok R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份
ok R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验
ok R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
ok R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表
13 passed, 1 failed
```

#### M2（`p21_drop_tail`：`project/run.js` `splitProtectedUserTail` 放弃保护用户尾段 JSON 契约）
- 完整命令：
```sh
node -e 'const Module=require("module"),orig=Module.prototype._compile;Module.prototype._compile=function(c,f){if(f.endsWith("/project/run.js"))c=c.replace("function splitProtectedUserTail(userText, explicitTail = null) {","function splitProtectedUserTail(userText, explicitTail = null) { return { body: String(userText || \"\"), tail: \"\" };");return orig.call(this,c,f);};require("./test/r10-intent").runR10IntentTests(async(n,fn)=>{try{await fn();global.__p=(global.__p||0)+1;console.log("ok",n);}catch(e){global.__f=(global.__f||0)+1;console.log("FAIL",n,e.message);}}).then(()=>{console.log(`${global.__p||0} passed, ${global.__f||0} failed`);if(global.__f)process.exitCode=1;});'
```
- 完整输出（退出码 `1`）：
```text
ok R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限
ok R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持
ok R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论
ok R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总
ok R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算
ok R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）
ok R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位
ok R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限
FAIL R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记 裁剪后必须完整保留项目首轮 JSON 输出样例行
ok R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突
ok R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份
ok R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验
ok R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
ok R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表
13 passed, 1 failed
```

#### M3（`p22_skill_v1_leak`：`project/run.js` `stripR10SkillSection` 在关开关时不再剥离第 6 节）
- 完整命令：
```sh
node -e 'const Module=require("module"),orig=Module.prototype._compile;Module.prototype._compile=function(c,f){if(f.endsWith("/project/run.js"))c=c.replace("function stripR10SkillSection(text) {","function stripR10SkillSection(text) { return String(text || \"\").trim();");return orig.call(this,c,f);};require("./test/r10-intent").runR10IntentTests(async(n,fn)=>{try{await fn();global.__p=(global.__p||0)+1;console.log("ok",n);}catch(e){global.__f=(global.__f||0)+1;console.log("FAIL",n,e.message);}}).then(()=>{console.log(`${global.__p||0} passed, ${global.__f||0} failed`);if(global.__f)process.exitCode=1;});'
```
- 完整输出（退出码 `1`）：
```text
ok R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限
ok R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持
ok R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论
ok R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总
ok R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算
ok R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）
ok R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位
ok R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限
ok R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记
FAIL R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突 关开关时不得含第 6 节

true !== false

ok R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份
ok R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验
ok R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
ok R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表
13 passed, 1 failed
```

#### M4（`p25_skip_private_guard`：`project/run.js` `openPrivateEvidenceFile` 跳过 `0600`/`nlink`/属主/`O_NOFOLLOW` 守卫）
- 完整命令：
```sh
node -e 'const Module=require("module"),orig=Module.prototype._compile;Module.prototype._compile=function(c,f){if(f.endsWith("/project/run.js"))c=c.replace("function openPrivateEvidenceFile(file, flags) {","function openPrivateEvidenceFile(file, flags) { return fs.openSync(file, flags, 0o600);");return orig.call(this,c,f);};require("./test/r10-intent").runR10IntentTests(async(n,fn)=>{try{await fn();global.__p=(global.__p||0)+1;console.log("ok",n);}catch(e){global.__f=(global.__f||0)+1;console.log("FAIL",n,e.message);}}).then(()=>{console.log(`${global.__p||0} passed, ${global.__f||0} failed`);if(global.__f)process.exitCode=1;});'
```
- 完整输出（退出码 `1`）：
```text
ok R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限
ok R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持
ok R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论
ok R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总
ok R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算
ok R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）
ok R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位
ok R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限
ok R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记
ok R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突
ok R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份
FAIL R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验 Expected values to be strictly equal:
+ actual - expected

+ undefined
- 'UNSAFE_STORAGE'

ok R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
ok R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表
13 passed, 1 failed
```

#### M5（`p27_event_log_bypass`：`project/files.js` `classifyEventLogRelPath` 直接放行事件日志）
- 完整命令：
```sh
node -e 'const Module=require("module"),orig=Module.prototype._compile;Module.prototype._compile=function(c,f){if(f.endsWith("/project/files.js"))c=c.replace("function classifyEventLogRelPath(relPath) {","function classifyEventLogRelPath(relPath) { return null;");return orig.call(this,c,f);};require("./test/r10-intent").runR10IntentTests(async(n,fn)=>{try{await fn();global.__p=(global.__p||0)+1;console.log("ok",n);}catch(e){global.__f=(global.__f||0)+1;console.log("FAIL",n,e.message);}}).then(()=>{console.log(`${global.__p||0} passed, ${global.__f||0} failed`);if(global.__f)process.exitCode=1;});'
```
- 完整输出（退出码 `1`）：
```text
ok R10-D ① 本机偏好：老板纠正写入、换厂商生效、拒绝外部/模型/文件/越权写入与字节上限
ok R10-D ① 离线判分：§3 三题（含同义改写/正反例）与变异输出必须判失败，bakeoff 门禁保持
ok R10-D ① 方向澄清最多 3 题/标推荐/跳过按推荐/重启不重复问/折叠假设/聊天默认讨论
ok R10-D ② 1MB PROJECT.md 16KB 截断+卡提示+提示词总量上限（v2 开/关均生效）+ 参考表仅汇总
ok R10-D ③ 成员只交回结构化总结（无原始日志/大diff）+ 证据库保存 + 按文件名取片段计入预算
ok R10-D 顺带修 P3-1：普通路径未批准派发挂免费默认账本（订阅可跑审查/总结，付费零调用仍拒）
ok R10-D 顺带修 P3-3：leader.js 门禁与 run.js Kimi 摘要 finally 结算失败兜底不丢结果且保留占位
ok R10-DF ① P1-1：修订摘要回调与账本同源、关开关旧 Flash 上限、Kimi 字节上限、Codex 最终包装字节上限
ok R10-DF ② P2-1：裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约，且带截断标记
ok R10-DF ③ P2-2：SKILL.md 第 6 节仅在 v2 开启时注入，关开关与 R10-D 前一致且不与 Codex 严禁联网冲突
ok R10-DF ④ P2-4：偏好写包装忽略调用方 actor/source/spaceId，由宿主注入已认证老板身份
ok R10-DF ⑤ P2-5：round-evidence 读写强制私有守卫 0700/0600/普通文件/软硬链/归属校验
ok R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态
FAIL R10-DF ⑦ P2-7：events.jsonl / autonomy-events/ 及宿主事件日志加入 Kimi 采样与片段读取拒绝表 Kimi 采样绝不能包含事件日志 EVENT_LOG_SENTINEL_V1

true !== false

13 passed, 1 failed
```

---

## 文件 SHA-256 校验

| 文件 | SHA-256 |
| --- | --- |
| `leader.js` | `5bfcebdc3dfcd641d0a744e47a7e54545bb6de9dfabbf8070575204081624caf` |
| `project/run.js` | `21739d7a0d5e9cabc089365e6dcfd2b4fb301da92271002f95b4efdc91261fa2` |
| `project/files.js` | `4025a1fa55f3827cf3619497db149fdca93856dcf9cd79439fc236c42cf77f0d` |
| `context.js` | `a9de17a65a1225538299168e3560259f7cb64eff0c0adf2a3e38d91357c92bed` |
| `workers/codex.js` | `8cfa667b688c3325de605ac0b1ca4ab22ad125c473f8fe21076d67adb872e8a8` |
| `providers/openai.js` | `6baa8d16ab2bf127777ece76815a617b900ccb3df12c6467ab0af338849da8e6` |
| `skills/leader/SKILL.md` | `cc828d2de36c5e5ee9e2ed1ca159f3a4d34890403644247cd927ebcbfd2b01e4` |
| `test/r10-intent.js` | `b4ca7433bd1d20d5a49ae9c17b627d46163973267b6fb7ae2c212a5ec7234edb` |
| `project/member-events.js`（冻结，未改） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js`（冻结，未改） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |

---

## 全量验证结果

| 命令 | 打印计数 | 退出码 | 说明 |
| --- | --- | --- | --- |
| `node test/r10-intent.js` | `14 passed, 0 failed` | `0` | 全离线假模型/假适配器 + `test/_isolate-env.js` |
| `node test/r10-budget.js` | `17 passed, 0 failed` | `0` | 全离线预算/门禁回归 |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | `0` | 全量隔离子进程套件 |
| `npm test`（`node test/unit.js`） | `559 passed, 0 failed` | `0` | 全量无跳过（含原 552 + 新增 7） |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | `0` | 7 项为默认关闭的 `RUN_REAL_*` 真机集成用例 |

本次未发任何真实模型或余额调用，未读取 `.env` 或凭证文件，未运行任何 `git` 命令，冻结文件 `project/member-events.js` 与 `project/autonomy-events.js` 保持原样。
