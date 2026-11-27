# R9-P6WF 交付：修复 R9-L6aR 复核五项问题（P1-1 / P1-2 / P2-1 / P2-2 / P3-1）

- 执行者：Gemini（`Antigravity · Orchestrator (Neon), Executor = Hydrogen High`）
- 日期：2026-11-27
- 真实模型调用：**0 次**（全部通过假 CLI / 假 ACP 进程与离线夹具验证；未读取 `.env`、`.auth` 或任何凭证文件）

## 起因

异厂复核 `R9-L6aR`（`docs/review-r9-l6ar.md`）对 `R9-P6W`（二期 L6a Qoder ACP 接线）给出了 0 个 P0、2 个 P1、2 个 P2、1 个 P3 问题：
1. **P1-1**：取消分支与异常分支未闭合 `open` 会话状态，导致无活跃进程却永久卡在 `SESSION_STILL_OPEN`，且需明确结算未知用量为 `unknown` 并禁止重发旧 prompt。
2. **P1-2**：`cliVersion` 默认写死 `'1.1.96'`，未将 `launcher.probe` 实测 CLI 版本作为权威并交叉核对 ACP `agentInfo.version`，也未在 `session/new` / `session/load` / `session/prompt` 前按实测版本强制准入门禁。
3. **P2-2**：无路径参数的 `Grep`/`Glob` 一律因零目标被拒，偏保守；改为仅 `Grep`/`Glob` 缺省 `PROJECT_DIR`，同时对 `Glob` 模式（含 brace / 字符组展开）严格失败关闭。
4. **P3-1**：`syncQoderSessionDirs` 暴露可选 `subdirs` 且目标端打开使用 `O_TRUNC`；收紧为仅固定 `['projects', 'tasks']`、目标祖先链无符号链接、目标文件 `O_NOFOLLOW | O_EXCL` 创建。
5. **P2-1**：补齐权限裁决与工具执行间 TOCTOU 残余风险的架构声明与目录交换竞态负例测试。

## 改了什么

### 1. `workers/qoder-writer.js` + `workers/harness/session-store.js`（P1-1、P1-2、P3-1）

- **P1-1（已 open 未 seal 统一安全收尾）**：
  - **根因**：原 `runSandboxedAcpWriteAndFreeze` 在 `aborted || cancelled` 提前返回，或在 `prompt` 拒绝、同步会话目录、封存 `sealSession` 异常时落入外层 `catch`，只做端口/进程清理而未统一结算 `pendingCalls` 与 `invalidate`/`quarantine` 会话索引，留下 `state === 'open'` 孤立记录；此外 `session-store.js` 的 `quarantine()` 未清空 `activeAttempt`，`loadDecision()` 在 `state !== 'sealed'` 提前返回时跳过了 `pendingUnknownCalls` / `resendForbidden` 汇总，且 `clearRestartBlock()` 在清理孤儿前曾处于 `open` 的记录未自动失效。
  - **修法**：
    1. `workers/qoder-writer.js`（`stopAndRecordOnce` `:1458`、`finalizeAbnormalExit` `:1477`）统一处理所有已开会话的异常退出（取消 / `prompt` 拒绝 / 同步或封存报错 / 运行期异常 / prompt 前准入失配）：拆除 `abort` 监听并关停客户端 → 通过共享 `stopAndRecordOnce()` 停机、落 `recordStop` 并过孤儿扫描 → 将未结算 `pendingCall` 标为 `quality: 'unknown'`（禁止同一 `callId` 重发旧 prompt）→ 孤儿扫描通过后调用 `store.invalidate()` 落盘 `session.invalidated`（原因区分 `RUN_CANCELLED` / `PROMPT_FAILED` / `SEAL_FAILED` / `ABNORMAL_EXIT` 等）并清干净临时目录；若 `orphanCheckPassed === false`，保留 `restartBlocked: 'ORPHANS_REMAINING'` 与端口拒绝状态。
    2. `runSandboxedAcpWriteAndFreeze` 入口新增复查：若传入既有 `callId`，先调用 `store.checkResend()` 阻断 `RESEND_FORBIDDEN` 重发，绝不发往 `session/prompt`。
    3. `workers/harness/session-store.js`：`quarantine()` 清空 `activeAttempt`；`loadDecision()` 在 `state !== 'sealed'` 早退前先收集 `pendingUnknownCalls` / `resendForbidden`；`clearRestartBlock()` 在孤儿核验通过后若记录仍为 `open`，自动执行 `quarantine(record, 'ORPHAN_CLEANUP_INVALIDATED')`。
  - **回归测试名**：`R9P6WF-1`（`test/r9-session-qoder.js`）。

- **P1-2（`launcher.probe` 实测版本权威 + 交叉核对 + 全链路准入门禁）**：
  - **根因**：`getSandboxConfirmStatus`（原 `:1176`）与 `runSandboxedAcpWriteAndFreeze`（原 `:1247`）参数默认写死 `'1.1.96'`；原流程先拿默认声明值调 `store.loadDecision` 再探针，且 `probe()` 返回后只判 `probeRes.ok` 而未提取 `probeRes.checks.cliVersion`，`client.initialize` 返回的 `agentInfo.version` 也被丢弃。
  - **修法**：
    1. `getSandboxConfirmStatus`（`:1271`）与 `runSandboxedAcpWriteAndFreeze`（`:1331`）均移除 `'1.1.96'` 默认值；未传入已探测版本号时确认卡准入返回 `admitted: false`（`CLI_VERSION_UNPROBED`）。
    2. 在 `runSandboxedAcpWriteAndFreeze` 中先执行 `launcher.prepare` + `launcher.probe` 取得实测 `observedCliVersion`（缺省即 fail-closed 报错 `PROBE_CLI_VERSION_MISSING`）；用实测版本构建 `expect` 调用 `store.loadDecision()`（版本升级自动以 `CLI_VERSION_CHANGED` 隔离旧会话）；若调用方传入 `cliVersion` 与实测不一致则立即 `CLI_VERSION_MISMATCH` 拒启；起进程前严格校验 `store.resolveAdmission({ cliVersion: observedCliVersion, protocolVersion })`，未命中直接 `CLI_VERSION_NOT_ADMITTED` 拒启。
    3. 启动 CLI 后，`client.initialize` 返回若带 `agentInfo.version`，必须与 `observedCliVersion` 精确一致否则 `ACP_VERSION_MISMATCH`（`VERSION_GATE_ERRORS` 严禁回退 `-p`）；`openWriterSession` 前（`workers/harness/acp.js:885`）与 `session/prompt` 前（`workers/qoder-writer.js:1841-1860`）均再次核对 `agentInfo.version` 与已登记准入记录，任一不符 fail-closed 且不发 `session/prompt`。
  - **回归测试名**：`R9P6WF-2`（`test/r9-session-qoder.js`）。

- **P3-1（`syncQoderSessionDirs` 固定白名单、无符号链接目标祖先与 `O_NOFOLLOW | O_EXCL`）**：
  - **根因**：`syncQoderSessionDirs` 允许调用方覆盖 `subdirs`，目标端直接 `ensurePrivateDir` + `fs.openSync(..., O_WRONLY | O_CREAT | O_TRUNC)`，未校验目标祖先符号链接且使用 `O_TRUNC` 存在符号链接覆盖风险。
  - **修法**：新增常量 `ALLOWED_QODER_SESSION_SUBDIRS = ['projects', 'tasks']`（`:1031`）；若传入 `subdirs` 非恰好这 2 项则抛 `INVALID_SESSION_SUBDIRS`，内部始终只遍历这两项；新增 `ensureNoSymlinkPrivateDir()`（`:1033`，逐段 `lstatSync` + `assertNoSymlinkChain` + `0o700`）校验目标目录与子目录；`copySafeTreeNoFollow()`（`:1086`）先用 `lstatSync` 检查源/目标并改用 `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmodSync(fd, 0o600)` 创建文件，禁止 `O_TRUNC`。
  - **回归测试名**：`R9P6WF-4`（`test/r9-session-qoder.js`）。

### 2. `workers/harness/acp.js`（P2-2、P1-2）

- **P2-2（仅无路径 `Grep`/`Glob` 默认 `PROJECT_DIR` + 严格 `Glob` 模式校验）**：
  - **根因**：原 `extractPermissionTargets`（原 `:318`）对零路径统一返回 `UNRESOLVABLE_PATH`，且 `Glob` 检查只用简单正则替换未处理 brace/字符组展开逃逸。
  - **修法**：
    1. `extractPermissionTargets`（`:425`）仅在工具为 `Grep` 或 `Glob`、未传入任何显式路径字段（含空串 `path: ''` 与显式 `paths: []` 均视为显式字段并拒绝）且给出非空 `pattern` 时，才将默认目标解释为 `PROJECT_DIR`（`defaultedToProjectDir: true`）；其余工具（`Read` / `Edit` / `Write`）零路径依然拒绝。
    2. 新增 `validateSafeGlobPattern()`（`:379`）与 `expandBracesBounded()`（`:316`，最大嵌套 3 层、展开上限 64 条，超限/不闭合/含 `{x..y}`/`{,a}` 即拒绝）及 `validateCharClassBody()`（拒绝取反 `[^...]`/`[!...]`、POSIX 类及任何覆盖 `.`/`/`/`~` 的字面量或范围如 `[,-/]`），拒绝 `\\`、`:`、`//`、extglob、`..`/`.?` 穿越段及 `.auth`/受保护路径段。`Glob.pattern` 与 `Grep.glob` 均强制通过该函数校验。
    3. `openWriterSession()`（`:885`）补充要求实测 `cli.version`、`agentInfo.version` 交叉一致与 `store.resolveAdmission` 命中准入，未准入者在 `session/new` / `session/load` 前即抛出 `CLI_VERSION_NOT_ADMITTED`。
  - **回归测试名**：`R9P6WF-3`（`test/r9-session-qoder.js`）。

### 3. `docs/round9-phase2-arch.md`（P2-1 文档声明）

- **P2-1（TOCTOU 残余边界）**：
  - **根因**：宿主权限检查按裁决瞬间的 `realpath` 判定，与工具真正打开路径之间无 fd 绑定。
  - **修法**：仅在 `docs/round9-phase2-arch.md:58`（§2.1 `权限申请` 条目末尾）追加一句：「宿主权限裁决是辅助防线，Seatbelt 是最终文件系统边界（TOCTOU 残余）。」不声称宿主消除竞态，并在测试中补充目录交换竞态负例。
  - **回归测试名**：`R9P6WF-5`（`test/r9-session-qoder.js`）。

### 4. `test/r9-session-qoder.js`

- 新增 `R9P6WF-1` ~ `R9P6WF-5`（分别对应 P1-1、P1-2、P2-2、P3-1、P2-1），并将既有 `R9P6W-8` / `R9P6W-9` 夹具的假 `probeRunner` 补齐真实 `defaultProbeRunner` 同构字段 `cliVersion: '1.1.96'`。

---

## 先红后绿与全量测试结果

- **先红基线**（仅合入 `R9P6WF-1..5` 回归用例、未改任何实现前运行 `node test/r9-session-qoder.js`）：**`9 passed, 5 failed`**（`R9P6W-1..9` 通过，`R9P6WF-1..5` 全红：分别在 `ACP_CLOSED !== CANCELLED`、默认放行 `'1.1.96'`、`UNRESOLVABLE_PATH`、未拒 `subdirs=['.auth']`、缺少 §2.1 声明处失败）。
- **修复后回归**：
  - `node test/r9-session-qoder.js`：**`14 passed, 0 failed`**（退出码 `0`）
  - `node test/r9-session.js`：**`20 passed, 0 failed`**（退出码 `0`）
  - `node test/r9-wiring.js`：**`15 passed, 0 failed`**（退出码 `0`）
  - `npm test`：**`392 passed, 0 failed`**（退出码 `0`）
  - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**`42 passed, 0 failed, 7 skipped`**（退出码 `0`；7 条 skipped 均为需要 `RUN_REAL_*` 或 `.env` 夹具的既有环境跳过）

---

## 未改动禁改文件与清理核对

以下禁止修改文件在任务前后 mtime 完全一致，未作任何改动：
- `scripts/sandbox/qoder-product.sb`（`1795674919`）
- `workers/sandbox/launcher.js`（`1795675052`）
- `project/member-events.js`（`1795678642`）
- `project/run.js`（`1795705978`）
- `leader.html`（`1795705918`）
- `test/unit.js`（`1795707758`）

`/tmp/r9p6*` 临时目录均已清理完毕，零残留。
