# R9-P3 会话与能力索引交付

## 起因

二期架构 §2 要求每个写手在每个项目里有可持续的会话：跨子任务要记得自己做过什么，重启后能接上。要做到这一点，宿主必须在两次进程之间安全地记住「这条会话到底是哪一条」，并且在任何一项对不上时宁可丢掉会话也不能接错人、接错版本。§2.2 又把这套记忆拆成两件事：会话私有索引（CLI/协议版本、能力证据版本、原生会话 ID、会话数据目录及其散列、稳定 cwd 身份、最后已提交检查点、活跃尝试、待核对用量）和按 CLI 版本登记的能力准入记录。§2 还规定了三条硬边界：孤儿进程扫描通过前不许重启；撤销时删不掉会话目录就不许再派工；加载历史必须零副作用。

本行开工前 `workers/harness/` 目录不存在，`session.opened` / `session.invalidated` 两类事件只有契约（docs/handoff-r9-p1f.md）没有生产者，ACP 侧也没有任何客户端。`test/r9-session.js` 的 20 条验收在实现前全部失败（模块为抛 `NOT_IMPLEMENTED` 的占位），红态为 **0 通过 / 20 失败**。

## 改了什么

- `workers/harness/session-store.js`（新）宿主侧会话索引与门禁。会话键严格六字段（spaceId / bindingEpoch / bindingIdentity / memberId / role / verifiedFamily），键 ID 是规范化拼接后的 SHA-256 前 32 位，pid、时间戳都不进键。索引按 0600 写、父目录 fsync、原子替换；索引根、index/、sessions/、quarantine/、admissions/ 一律 0700 且拒绝符号链接链。`computeSessionDirHash(dir)` 逐项走 lstat（目录记 `d:rel:mode`、文件记 `f:rel:mode:size:sha256`），遇到符号链接或非常规文件直接 `INVALID_PATH`，目录不存在返回 `{present:false,hash:null,entries:0}`。`loadDecision({key,expect})` 逐项核对：角色非 writer 直接 `CLEAN_CONTEXT`（连索引都不读），接着绑定纪元、绑定身份、厂商家族、CLI 版本、协议版本、能力证据版本、cwd 身份、已提交检查点，任何一项不符就 `quarantine()`——把会话目录整体挪进 `quarantine/<keyId>-<n>`、清空散列与检查点引用、落 `session.invalidated`、返回 `new-from-notes`；最后核目录散列，缺目录记 `SESSION_DIR_MISSING`（不封存），散列不符记 `SESSION_DIR_HASH_MISMATCH`（封存）。跨进程续接还必须先有 `resolveAdmission({cliVersion,protocolVersion})` 的准入记录，没有就退成 `NO_ADMISSION_RECORD`。`recordStop()` 接 launcher 的 `stopAndWait` 结果：`orphanCheckPassed !== true` 就写 `restartBlocked='ORPHANS_REMAINING'`，此后 `openSession()` / `loadDecision()` 一律抛 `RESTART_BLOCKED_ORPHANS`，只有 `clearRestartBlock({scanPassed:true})` 能解。`deleteSessionData()` 删完再 `existsSync` 复核，删不掉或还残留就转 `invalidated-pending` 并让 `isDispatchAllowed()` 对该 (space, member, role) 返回 `SESSION_DIR_DELETE_FAILED`。`notePendingCall` / `settlePendingCall` / `checkResend` 实现「用量未知禁止重发」：未结算或 `quality:'unknown'` 时 `checkResend` 抛 `RESEND_FORBIDDEN`，`loadDecision` 在 `resendForbidden` 和 `pendingUnknownCalls` 里把它带给调用方。`rebuildFromFrozenStaging({frozenStaging,targetDir})` 先调 launcher 的 `verifyFrozenStaging`，再按冻结记录逐文件 `O_NOFOLLOW` 读、核对 size 与 sha256、0600 落地，最后重算树散列并再验一次暂存未被改动（`STAGING_MUTATED_AFTER_REBUILD`）；目标已存在即 `TARGET_EXISTS`，目标落在暂存内即 `INVALID_PATH`。
- `workers/harness/acp.js`（新）标准 ACP 客户端与写手会话开启。`createFrameReader({maxFrameBytes,onFrame,onError})` 做 ndjson 分帧，跨 chunk 分片与一 chunk 多帧都支持，超长帧 `ACP_FRAME_TOO_LARGE`（并进入丢弃模式直到换行），坏 JSON `ACP_INVALID_FRAME` 后继续读。`createAcpClient({transport,...})` 实现 `initialize` / `session/new` / `session/load` / `session/prompt` / `session/cancel`：初始化前调 `prompt` 抛 `ACP_NOT_INITIALIZED`；协议版本不是 1 抛 `ACP_PROTOCOL_VERSION_MISMATCH`。MCP 面按 §2.1 收口（`assertMcpSurface`）：最多一个服务、名字必须是 `my_agent`、必须 `stdio`、工具白名单只能是 `my_agent_ask`，多一个服务/多一个工具/换传输方式都是 `ACP_MCP_SURFACE_REJECTED`。`session/request_permission` 逐条回答，优先选 `reject_once`，没有拒绝项就答 `cancelled`，永不自动放行。`session/load` 期间进入 `loading` 态：只接受 `agent_message_chunk` / `user_message_chunk` / `agent_thought_chunk` / `plan` / `current_mode_update` / `available_commands_update`；一旦出现 `tool_call` / `tool_call_update` 就判历史污染，立即以 `ACP_LOAD_REPLAY_SIDE_EFFECT` 打断加载并带上 `detail.update`；加载期间一次 `session/prompt` 都不发。`prompt` 的返回值把用量归一化成 `{usage, usageQuality}`，agent 没报就是 `unknown`。`cancel` 之后该会话的 `session/update` 全部丢弃并计数（`stats().lateFramesDropped`），不再投递给 `onUpdate`，超时兜底把提示按 `stopReason:'cancelled'` 结掉。`openWriterSession({store,client,key,scope,expect,cli,cwd,mcpServers})` 串起决策与开工：`acp-resume` 就 `session/load`，失败则 `invalidate(LOAD_FAILED)` 后 `session/new` 重开（返回 `fallbackReason:'LOAD_FAILED'` + `loadFailure`），`native-resume` 在 L3 明确退成 `NATIVE_RESUME_UNSUPPORTED`，新会话一律经 `store.openSession()` 写索引与 `session.opened`。
- `test/r9-session.js`（新）20 条离线验收，全部用进程内回环管道 + 假 ACP agent（自带行读取器，不复用被测帧读取器）。覆盖两项目隔离（B 项目看不到 A 的索引；拿 A 的 sessionId 到 B 的 cwd 加载被假 agent 拒）、角色隔离、家族隔离、假新 PID 跨进程续接（换 pid 不换键；没准入记录不加载；登记 `acp-resume` 准入后新进程回放出上一进程写的标记）、重绑、CLI 版本变化、能力证据版本变化、加载失败、取消后迟到帧、未知用量禁止重发、孤儿扫描失败拒绝重启、会话目录散列变化、撤销删除失败禁止派工、只读冻结暂存重建、加载历史零副作用、权限默认拒绝、帧解析边界、MCP 面收口。
- `test/unit.js` 增加一行接入（`await require('./r9-session').runR9SessionTests(test);`）。
- `tasks/BOARD.md` 更新 R9-P3 本行状态。

写测试过程中修掉的三处夹具错误（都是测试自身，不是被测模块）：假 agent 把 `transport.onData` 当属性赋值，导致客户端帧永远送不到（根因：`onData` 是注册函数不是字段；修法：改调 `transport.onData(makeLineReader(handle))`，回归用例 R9P3-3 / R9P3-6）；假 agent 用 `params.cwd` 查 `session/prompt` 的会话（根因：ACP 的 prompt 参数不带 cwd；修法：加 `state.sessionById` 索引，回归用例 R9P3-6 / R9P3-10）；作用域里 `attempt` 写成字符串 `'attempt-1'`（根因：member-events 的 attempt 是计数器；修法：改成正整数并让 store 的 `eventScopeAttempt` 也按计数器校验，回归用例 R9P3-2）。另有一处测试断言原本期望 `checkResend` 在「未结算」时返回 `{forbidden:true}`、在「已结算未知」时抛错，两套语义并存；统一为「不安全的调用一律抛 `RESEND_FORBIDDEN`」，回归用例 R9P3-12。

## 给后续接线的接口

- `openSessionStore({rootDir, now, appendEvent, removeDir})`：`rootDir` 是宿主私有 0700 根（Electron 侧给应用数据目录下的子目录）；`appendEvent` 接 `member-events.appendInternal`，本模块只填 `{scope,to,action,causationId,host}`，`session.opened` 用 attempt 作用域、`session.invalidated` 用 project 作用域；`removeDir` 只在测试注入失败时替换。方法：`keyOf`、`sessionDirFor`、`openSession`、`sealSession`、`recordStop`、`clearRestartBlock`、`registerAdmission`、`resolveAdmission`、`loadDecision`、`invalidate`、`deleteSessionData`、`isDispatchAllowed`、`notePendingCall`、`settlePendingCall`、`checkResend`、`readRecord`、`listRecords`、`computeSessionDirHash`、`close`。
- 典型调用顺序（照 §2）：launcher `stopAndWait` → `recordStop` → 宿主算散列 `sealSession` → 下次派工 `isDispatchAllowed` → `loadDecision` → 需要续接就先 `rebuildFromFrozenStaging` 出工作副本 → `openWriterSession` → 提示前后 `notePendingCall` / `settlePendingCall` → 撤销时先 `invalidate` 再 `deleteSessionData`。
- ACP 侧只吃一个 `transport`（`write(str)` + `onData(cb)`），宿主把真实 stdio 包一层即可，测试与宿主不需要两套代码路径。

## 未做与边界

- 不启动任何真实 CLI（无 `qodercli --acp` 调用），也不读 `.env` / 凭证；「假新 PID」用两个客户端实例共享一个假 agent 状态来模拟，验证的是键与准入记录的语义，不是真实进程行为。
- 真机准入（§2.2 L9 的四次真实调用）与 `native-resume` 落地不在本行；`native-resume` 明确退成从笔记新开并留 `fallbackReason`。
- 未改 `workers/sandbox/launcher.js`、`project/member-events.js`；冻结与校验只调它们的导出函数。

## 验证

| 验证 | 结果 |
|---|---|
| `node test/r9-session.js`，实现前（占位模块抛 `NOT_IMPLEMENTED`） | 0 通过，20 失败 |
| `node test/r9-session.js`，实现后 | 20 通过，0 失败 |
| `npm test` | 345 通过，0 失败 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 42 通过，0 失败，7 跳过 |

单测与集成都在真实仓库里直接跑通（未用临时副本）。集成套件里跳过的 7 条仍是需要真实 CLI / 真实模型开关的既有项，与本行无关。真实模型调用 0 次。
