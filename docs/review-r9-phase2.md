# R9-L9R 二期独立只读复核报告

- **本报告实际使用模型：WorkBuddy · Kimi-K3.1-Pro（Kimi / 月之暗面）。**
- 日期：2026-11-27
- 范围：R9-L9、R9-L9b、R9-L9F、R9-DEL、R9-DEL2；只读复核，不发真实模型调用。
- **总结论：不通过。** P0 × 0，P1 × 2，P2 × 3，P3 × 3。
- 核心判断：L9/L9b 的第 2 步失败根因与现行代码一致，L9F 固定副本和 DEL/DEL2 删除确认的主体实现成立；但“撤销即清理会话”和“二期定格 new-from-notes”尚未在生产接线中完整落实。

## 起因

R9-L9 真机在第 2 步发现随机副本路径导致 `session/load` 失败；R9-L9F 修复固定副本路径，R9-L9b 重验又发现历史 `tool_call` 重放触发 `ACP_LOAD_REPLAY_SIDE_EFFECT`。本行按任务板要求，独立核对两轮真机证据、固定副本与撤销删除逻辑、删除/移动文件确认接线，以及双视图、撤销后会话和 `treeRef` 的一致性。

## 改了什么

- 新建本报告 `docs/review-r9-phase2.md`，记录代码核对、实跑结果、分级问题与修法建议。
- 完成后仅把 `tasks/BOARD.md` 的 R9-L9R 状态格改为「待验收」。
- 未改任何生产代码、测试、探针或架构文档；未运行 git；未读取 `.env`；未发真实模型调用。

## 一、证据边界与实跑结果

### 1.1 真机证据能证明到哪里

本次没有重跑真机，只审阅报告、探针和现行代码。两轮报告均明确在第 2 步停止：

| 项目 | 有报告证据 | 没有真机证据 |
|---|---|---|
| R9-L9 | Step 1 新建、编辑、测试、封存；Step 2 因随机 `cwd` 报 `-32602` 后降级 | Step 3 跨项目遗忘、Step 4 撤销遗忘均未执行 |
| R9-L9b | 固定 `cwd` 命中旧会话；历史 `tool_call` 重放触发宿主拒绝；降级后写入 `UNKNOWN` | Step 3、Step 4 同样未执行 |

因此，报告不能用来宣称跨项目隔离和撤销后遗忘已通过真机验收。它们的真实结论是“`acp-resume` 未通过”，这一点属实。

### 1.2 本行实际运行的离线测试

| 命令 | 结果 | 说明 |
|---|---|---|
| `node test/r9-session.js` | **23 passed / 0 failed，退出码 0** | 含 L9F 聊天隔离、固定副本撤销、符号链接拒绝、加载重放拒绝 |
| `node test/r9-session-qoder.js` | **19 passed / 1 failed，退出码 1** | `R9P6W-8 / R9-L9F` 在启动前因 `/bin/ps EPERM` 返回 `ORPHAN_SCAN_FAILED`，未跑到续接断言；其余含并发互斥用例通过 |
| `node test/r9-del.js` | **8 passed / 1 failed，退出码 1** | `R9DEL-3` 的真沙段子例因 `sandbox_apply: Operation not permitted`、退出码 71 失败；`R9DEL2-1/2/3` 均通过 |
| `node test/r9-gate.js` | **33 passed / 2 failed，退出码 1** | `R9GATE-18/19` 同为 `sandbox_apply EPERM`；其余闸门用例通过 |

上述四项失败都发生在当前 WorkBuddy 执行环境对进程或沙盒的系统调用限制上，不能据此判定对应产品代码回归，也不能把套件写成全绿。本行没有换用特权环境或追加其他测试命令。

## 二、逐项核对结论

### 2.1 R9-L9：第 2 步根因成立，四步并未全部完成

- 报告中的随机路径样例与当时的失败机制一致；现行修复位置已移到 `workers/qoder-writer.js:1492-1503`，`copyDir` 改为 `copies/<keyId>`，而 `baselineDir` / `sandboxTmp` 仍按轮随机。
- 探针确实调用真实的 `runSandboxedAcpWriteAndFreeze`、真实 launcher 和 session store，没有用假 CLI 替代真机结论（`scripts/sandbox/probe-l9-real.js:497-515,724-725`）。
- 探针在 stdin 写入前统计并限制 `session/prompt`，全局上限 4、每步上限 1（`scripts/sandbox/probe-l9-real.js:389-443`）；Step 2 不满足 `acp-resume`、同 sessionId、标记比对等条件即失败（同文件 `:900-935`）。不存在把这次失败判绿的逻辑。

### 2.2 R9-L9F：固定路径与互斥主体成立，撤销接线仍有缺口

- ACP 与 print 两条路径都由六字段会话键生成同一个 `copies/<keyId>`（`workers/qoder-writer.js:1501-1503,2400-2403`）。
- 固定副本由排他锁保护；竞争者在重建前被拒绝，重置前还会扫描可能占用旧副本的进程（同文件 `:720-754,1711-1714,2439-2453`）。本次 `R9-L9F：同会话派工在启动前互斥` 实跑通过。
- 撤销删除固定副本时有 realpath、符号链接和直属子目录检查（`workers/harness/session-store.js:729-793`）。本次两条 L9F 撤销测试均实跑通过。
- 但生产撤销/解绑没有调用这套清理，且历史 quarantine 目录可能残留，详见 P1-1、P2-2。

### 2.3 R9-L9b：重放根因与降级属实，旧索引会作废

代码链与报告时间线一致：

1. `tool_call`、`tool_call_update`、`tool_call_content` 都属于 `WRITE_KINDS`（`workers/harness/acp.js:53`）。
2. 加载期收到首条此类帧即生成 `ACP_LOAD_REPLAY_SIDE_EFFECT`，并提前拒绝待决的 `session/load`（同文件 `:777-793`）。
3. `openWriterSession` 捕获后调用 `store.invalidate({reason:'LOAD_FAILED'})`，改为 `new-from-notes`，随后 `session/new`（同文件 `:1041-1088`）。
4. `quarantine` 会移走旧会话目录、清空 `sessionDataDir`、散列、检查点和活跃尝试，并写 `session.invalidated`（`workers/harness/session-store.js:411-444`）；新会话获得新的 native sessionId。本次 `R9P3-10`、`R9P3-17` 均实跑通过。

所以，“旧索引不再可复用、当次从笔记新开”的结论成立。报告中的固定 cwd、历史帧 toolCallId、提前拒绝和稍后到达的成功 RPC 响应也能与上述实现互相印证。需要保留的边界是：历史帧是否实际造成文件副作用不能仅凭帧名判断；现行策略是保守拒绝，安全方向正确。

### 2.4 R9-DEL / R9-DEL2：删除确认主体接线通过复核

- 静态闸门把 `diff.deleted` 转成 `deletedFiles` 和 `CANDIDATE_DELETES_FILES`，并把状态置为 `needs-owner`（`project/candidate-gate.js:1109-1119,1189-1212`）；确认卡列出删除路径（同文件 `:906-925`）。
- 生产测试后重算保留 `staticRes.requiresOwnerApproval` / `deletedFiles`，且测试失败优先（`workers/qoder-writer.js:543-567`）。本次 `R9DEL2-1/2` 实跑通过。
- `run.js` 在 `requiresOwnerApproval` 时暂停等待老板决定，批准前不会进入发布（`project/run.js:4680-4751`）；三处文案均已同步（`project/run.js:4681-4716`、`main.js:2302-2307`、`leader.html:1042`）。`R9DEL2-3` 实跑通过。
- 发布端还复验冻结树、真实工作树轮首状态和完整 diff，删除时校验基线散列（`workers/qoder-writer.js:897-984`）。只增改不删仍为 `pass`，`.my-agent` 不误判删除，均有实跑覆盖。

### 2.5 双视图与 treeRef：冻结树主线一致，但不是 L9 真机覆盖所得

- `run.js` 从 `writeRun.frozen.treeHash` 生成一次 `memberTreeRef`，测试、复核、发布事件复用同一个引用（`project/run.js:4407-4435,4506-4517,4611-4629,4739-4773`）。
- `checkMemberTree()` 在关键阶段复验冻结树，发布函数又比对完整 diff（同文件 `:4409-4420`；`workers/qoder-writer.js:901-938`）。代码推演支持“测试/复核/发布同一冻结树”。
- 两视图读取同一份事件日志，群聊气泡由确定性模板生成（`project/member-views.js:45-105,108-159`）。但 L9 探针没有经过 `project/run.js`、事件投影或发布/撤销入口，所以不能把真机报告当作双视图或 `treeRef` 的端到端证据；生产会话事件接线还存在 P2-1。

## 三、分级问题

### P0

无。未发现本轮证据直接支持“真实项目被绕过确认写入”或“凭证明文外发”的问题。

### P1-1：老板撤销与解绑没有调用会话失效/删除，撤销契约未落地

- **证据（代码推演）**：`project/run.js:5825-5862` 的 `undoRound` 只恢复快照、标记轮次和追加撤销事件；`project/run.js:3069-3077` 的 `clearFolder` 直接清空绑定。两处都没有 `invalidate` / `deleteSessionData`。全仓生产调用搜索中，固定副本清理只存在于 session store 自身和 L9 探针，未见宿主生产接线。
- **影响**：一旦显式 ACP 会话路径被使用，老板撤销后旧 native 会话及私有目录仍可能保留并参与后续续接，违反 `docs/round9-phase2-arch.md:68-70` 的“撤销即失效、删除后才可再派工”。L9/L9b 的 Step 4 均未执行，不能补上这项证据。
- **修法建议**：由宿主在一期撤销/解绑成功后，按冻结的六字段会话键调用 `invalidate + deleteSessionData`；删除失败必须保持该成员不可派。不要把它放进可失败的审计事件补写逻辑。新增通过 `project/run.js` 真入口的回归：发布→撤销→固定副本/会话目录/索引均删除→下一次只能 `new-from-notes`；另补 `clearFolder` 与删除失败阻断用例。

### P1-2：“二期定格 new-from-notes”仍是展示口径，准入记录仍会选择 acp-resume

- **证据（代码推演 + 实跑旁证）**：`workers/harness/session-store.js:35-49` 仍把 1.1.96 的默认 `capability` 写为 `acp-resume`，`registerDefaultQoderAdmissions` 原样登记（同文件 `:957-964`）；`loadDecision` 最终直接返回该能力（同文件 `:697-720`）。`workers/qoder-writer.js:1497-1499` 会登记这份默认值。相反，确认卡能力却固定写 `recovery:'new-from-notes'`（`workers/index.js:167-177`）。
- **实跑旁证**：`R9P6W-4` 仍明确断言默认能力为 `acp-resume`（`test/r9-session-qoder.js:477-495`），说明这不是报告措辞问题。
- **影响**：显式 ACP 调用仍会对已知会重放历史工具帧的版本尝试 `session/load`，每次依赖安全门事后降级；卡片宣称与实际选择不一致。当前 `run.js` 未传 `transportMode`，而 writer 默认 `print`（`workers/qoder-writer.js:2368`），这降低了现行主链暴露，但不等于关闭 ACP 续接能力。
- **修法建议**：把 1.1.96 的续接准入改为明确的 `new-from-notes`（或等价的无续接表示），同时处理已持久化的旧准入；补一条“已有 sealed 索引也绝不发 `session/load`”回归。若未来重开 `acp-resume`，另走三期裁定与异厂复核。

### P2-1：生产写手的 session.opened / session.invalidated 没有接入项目事件日志

- **证据（代码推演）**：`project/run.js:4353-4362` 调 writer 时没有传 `sessionStore`；writer 因此自建 store，且未传 `appendEvent`（`workers/qoder-writer.js:1497-1499`）。session store 的 `appendSafe` 在没有回调时直接返回 `null`（`workers/harness/session-store.js:380-383`）。
- **影响**：真实写手的会话打开、加载失败失效和撤销清理不会进入二期 `events.jsonl`，双视图无法仅凭事件完整重建这部分事实；这与架构 §4 的审计目标不符，也使 L9 报告中的会话证据停留在探针私有存储。
- **修法建议**：由宿主持有同项目会话 store，并把事件追加适配到现有单写者；保持 `session.opened` 的 attempt 作用域、`session.invalidated` 的合法作用域。新增真 `run.js` + 假 CLI 用例，断言事件顺序、两视图回放和重启后一致。

### P2-2：多次失效后，deleteSessionData 只删最新 quarantine，旧会话数据可残留

- **证据（代码推演）**：每次 `quarantine` 都覆盖 `record.quarantinedDir`（`workers/harness/session-store.js:411-428`）；下一次 `openSession` 又把该字段重置为 `null`，只保留计数（同文件 `:499-531`）。`deleteSessionData` 最终只取当前 `sessionDataDir || quarantinedDir`（同文件 `:762-777`）。
- **可复现序列**：S1 加载失败→S1 移到 `quarantine/<key>-1`；S2 新开→S2 撤销移到 `quarantine/<key>-2`；删除只覆盖 `-2`，`-1` 不再被索引引用。L9b 已经发生第一次“旧会话 quarantine + 新会话”的前半段。
- **影响**：旧会话虽不可再通过当前索引加载，但撤销要求的私有数据删除不完整，存在敏感上下文数据残留。
- **修法建议**：跟踪同 key 的全部 quarantine 目录，或在严格 realpath/符号链接/直属目录校验后清理该 key 的完整隔离集合；补“两次失效后撤销，所有历史目录均删除”的回归。

### P2-3：探针实际读取真实 .auth 文件内容，报告的“零读取文件内容”不准确

- **证据（代码直读）**：`snapshotAuthDir()` 对真实 `~/.qoder-cn/.auth` 下每个文件执行 `fs.readFileSync(full)`，再把字节送入散列（`scripts/sandbox/probe-l9-real.js:98-127`）。两份报告却分别写“`.auth` 跑前/跑后对比（零读取文件内容）”（`docs/test-r9-phase2-qoder.md:80-84`、`docs/test-r9-phase2-qoder-b.md:79-83`）。
- **影响**：没有证据表明凭证内容被输出，且报告只展示聚合散列；但“读取后散列”不能写成“零读取”，并与任务板“不读任何登录凭证文件”的普遍约束存在冲突。真机任务同时要求 `.auth` 前后 SHA，本身需要先由 Muse 明确例外口径。
- **修法建议**：更正报告措辞并记录实际访问范围；由 Muse 明确是否批准仅为完整性散列读取。若没有例外，停止该实现并改用不读内容的宿主批准方案，不能由执行者自行放宽凭证边界。

### P3-1：L9F 的假 CLI 续接用例没有模拟真机历史 tool_call 重放

- **证据**：`test/r9-session-qoder.js:721-730` 的 `session/load` 成功时只返回 RPC result，不重放历史帧；L9b 报告也已在第四节自行披露该缺口。
- **本次实跑限制**：该用例本次因 `/bin/ps EPERM` 在启动前失败，未提供新的续接通过证据。
- **修法建议**：增加同 cwd 且重放历史 `tool_call` 的端到端假 CLI 变体，断言 `ACP_LOAD_REPLAY_SIDE_EFFECT`、旧索引失效、只新开会话、候选仍从冻结暂存重建；删除关键门禁后用例必须变红。

### P3-2：加载失败的具体原因没有从 openWriterSession 透到 writer 返回结果

- **证据**：`openWriterSession` 返回 `fallbackReason` / `loadFailure`（`workers/harness/acp.js:1091-1099`），但 `runSandboxedAcpWriteAndFreeze` 成功返回只带 `sessionMode` 和加载前的 `sessionDecisionReason`（`workers/qoder-writer.js:2293-2307`）。因此 L9b 的失败摘要出现 `new-from-notes:OK`，具体 `LOAD_FAILED` 只能再从帧和日志推断。
- **影响**：不降低安全门，但增加排障和审计误读风险。
- **修法建议**：透传脱敏后的 `sessionFallbackReason` / `sessionLoadFailure.code`，并断言重放降级时原因为 `LOAD_FAILED`、底层代码为 `ACP_LOAD_REPLAY_SIDE_EFFECT`。

### P3-3：真机报告没有保留可独立校验的原始 JSON 产物索引

- **证据**：探针支持 `--out`（`scripts/sandbox/probe-l9-real.js:1095-1103`），但两份交付只给 Markdown 摘录，没有保留文件路径、SHA-256 或归档位置；本次也未在项目中找到对应原始 JSON。
- **影响**：本复核能确认报告与代码机制一致，不能独立重算完整帧序列、计数器或确认摘录没有遗漏。由于两轮结论都是失败，这不是“假绿”，只是证据可审计性不足。
- **修法建议**：后续受控取证把脱敏 JSON 作为正式交付，记录路径与散列；若因含敏感上下文必须销毁，应至少由宿主生成可核验的摘要清单并说明销毁范围。

## 四、建议修复顺序

1. 先补 P1-2 的续接准入关闭，确保 1.1.96 不再尝试 `session/load`。
2. 再把 P1-1 的撤销/解绑清理接到真宿主，并同时处理 P2-1 事件写者和 P2-2 历史隔离目录。
3. 澄清 P2-3 的凭证散列例外与报告口径。
4. 以 P3-1/2/3 补端到端回归、失败原因和可审计证据；修复后再交异厂复核。

## 五、最终判定

- **L9/L9b 根因结论：属实。** L9F 已消除随机 cwd，L9b 暴露的是下一道真实阻塞；保守降级方向安全。
- **L9F：固定副本、并发锁和单次固定副本删除实现成立，但宿主撤销链和历史隔离数据清理不完整。**
- **DEL/DEL2：通过本次只读复核。** 静态与生产测试后状态重算均保留老板确认，测试失败优先，确认前基线零写入；本行实跑的 DEL2 三项全过。
- **二期 new-from-notes：安全降级有效，但尚未作为唯一续接决策被代码强制执行。**
- 因 P1-1、P1-2 未关闭，本行整体结论为 **不通过**。
