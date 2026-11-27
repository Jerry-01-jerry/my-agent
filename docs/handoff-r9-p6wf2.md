# R9-P6WF2 交付：修 R9-L6aR2 复核两条 P2 与一条 P3（R2-P2-1 / R2-P2-2 / R2-P3-1）

- 执行者：Gemini（`Antigravity · Orchestrator (Neon), Executor = Hydrogen High`）
- 日期：2026-11-27
- 真实模型调用：**0 次**（全部通过假 CLI / 假 ACP 进程与离线夹具验证；未读取 `.env`、`.auth` 或任何凭证文件；按本行约束未修改 `R2-P3-2..6`，未改动 `run.js`、`main.js`、`leader.html`、`launcher.js`、`.sb`、`member-events.js`、`docs/round9-phase2-arch.md`、`test/unit.js`）

## 起因

异厂复核 `R9-L6aR2`（`docs/review-r9-l6ar2.md`）验收 `R9-P6WF` 为「通过（0 个 P0、0 个 P1）」，同时提出两条需要在默认开启前关闭的 P2 与一条口径一致性 P3：
1. **R2-P2-1**：无路径缺省到 `PROJECT_DIR` 的分支仅判断「未出现 `PATH_INPUT_KEYS` / `paths` / `locations` 且有 `pattern`」即放行，未对 `rawInput` 做封闭键白名单校验；真实 CLI 的 Grep/Glob `rawInput` 完整键名也未在 `docs/test-r9-p6b.md` 中留证。
2. **R2-P2-2**：宿主崩溃或强杀残留 `open` 会话（记录无 `restartBlocked`）时直接卡死在 `SESSION_STILL_OPEN`；且 `restartBlocked = 'ORPHANS_REMAINING'` 在真实派工路径没有自动重扫调用 `store.clearRestartBlock()` 解锁。
3. **R2-P3-1**：显式 `paths: []` 与 `path: ''` 均拒绝，但显式 `locations: []` 未置 `sawExplicitPathField` 仍落入缺省分支，口径不统一。

## 改了什么

### 1. `workers/harness/acp.js`（R2-P2-1、R2-P3-1）

- **R2-P2-1（无路径 Grep/Glob 封闭键白名单）**：
  - **根因**：`extractPermissionTargets()` 原先只检查已知路径键是否存在，未拒绝 `Grep`/`Glob` 的 `rawInput` 中的未知参数键（例如未知的路径别名如 `root`、`targetDir`、`search_dir`、`baseDir`）。由于 `qoder-product.sb` 中 `.auth` 可读，宿主 `session/request_permission` 裁决是最后一道防线，未知键必须 fail-closed。
  - **修法**：
    1. 新增并导出封闭键白名单常量 `PATHLESS_ALLOWED_KEYS_BY_TOOL`（`workers/harness/acp.js:39`）：
       - `Glob`: `['pattern']`
       - `Grep`: `['pattern', 'glob', 'type', 'output_mode', '-i', '-n']`
    2. 在 `extractPermissionTargets()`（`:431`）缺省分支中遍历 `Object.keys(rawInput)`，只要出现不在白名单内的键，直接拒绝并返回 `{ ok: false, reason: 'UNKNOWN_INPUT_KEY' }`（对应 `reject_once`、`escalatedToOwner: false`）。
    3. **真实 schema 说明**：按规则零真实模型调用，真实 CLI 完整 `rawInput` 键集合无法在零模型下取证，**留给 L9 真机记录 Grep/Glob 的 `rawInput` 实际键名**。
  - **回归测试名**：`R9P6WF2-1`、`R9P6WF-3`（`test/r9-session-qoder.js`）。

- **R2-P3-1（显式空/null 路径字段统一拒绝口径）**：
  - **根因**：原 `extractPermissionTargets()` 对 `locations: []` 未置 `sawExplicitPathField`、对显式 `null`（`path: null` / `locations: null`）直接跳过，导致空数组与空串口径分裂。
  - **修法**：在 `extractPermissionTargets()`（`:438-471`）与注释明确统一为「凡显式给出 `PATH_INPUT_KEYS`、`paths` 或 `locations` 字段（含空串 `path: ''`、空数组 `paths: []` / `locations: []` 与 `null`），一律置 `sawExplicitPathField = true` 并拒绝为 `UNRESOLVABLE_PATH`，不得回落到缺省 `PROJECT_DIR`」。将 `test/r9-session-qoder.js` 原 `R9P6WF-3` 的「空 locations 数组 Glob」正向用例改为负向断言，并在 `R9P6WF2-1` 逐一覆盖。
  - **回归测试名**：`R9P6WF-3`、`R9P6WF2-1`（`test/r9-session-qoder.js`）。

### 2. `workers/harness/session-store.js`（R2-P2-2 会话进程元信息）

- **根因**：`openSession` 仅保存逻辑键、版本与路径，未保存活跃 CLI 进程的 `(pid, pgid, startedAt)`，致使派工入口无法区分「原 CLI 进程仍在运行」与「宿主崩溃残留的无进程 `open` 记录」。
- **修法**：
  - `openSession()`（`workers/harness/session-store.js:340-391`）新增可选参数 `cliProcess` 并持久化归一化后的 `{ pid, pgid, startedAt }`；
  - `quarantine()`（`:312`）与 `sealSession()`（`:443`）统一清空 `record.cliProcess = null`；
  - `openWriterSession()`（`workers/harness/acp.js:902`、`:943`、`:971`）透传 `cliProcess` 至 `store.openSession()`。
- **回归测试名**：`R9P6WF2-2`（`test/r9-session-qoder.js`）。

### 3. `workers/qoder-writer.js`（R2-P2-2 派工入口自愈与自动解锁）

- **根因**：`runSandboxedAcpWriteAndFreeze` 开头仅无条件检查 `store.isDispatchAllowed` 与 `existingRec.state === 'open'`，没有：(a) 对因宿主崩溃/强杀遗留的无活跃进程 `open` 记录执行存活性核验 + 孤儿扫描 + 自动失效恢复；(b) 对曾因 `ORPHANS_REMAINING` 封锁的记录在孤儿清空后重扫并调用 `store.clearRestartBlock` 解锁。
- **修法**：
  1. 新增 `defaultIsProcessAlive({ pid, startedAt })`（`workers/qoder-writer.js:1205`）：结合 `process.kill(pid, 0)` 与 `/bin/ps -o lstart= -p <pid>` 对比启动时刻（仅当 `ESRCH` 或新进程启动时刻晚于 `startedAt + 5000ms` 判定 PID 已复用/原 CLI 已死，否则保守 fail-closed 判活）；支持在测试注入 `processScanner` / `isProcessAlive`。
  2. 新增 `runRecoveryOrphanScan(rec)`（`:1584`），统一复用 `launcher.js` 导出的 `scanOrphanProcesses`（并在使用默认扫描器时复核 `rec.orphanPids` 存活性）。
  3. 在 `runSandboxedAcpWriteAndFreeze` 开头依次执行：
     - **孤儿封锁重扫解锁（`:1622-1647`）**：遍历当前 `(spaceId, memberId, role)` 下 `restartBlocked === 'ORPHANS_REMAINING'` 的记录，执行 `runRecoveryOrphanScan()`，通过即调用 `store.clearRestartBlock({ key, scanPassed: true })`（同时由 `session-store.js:464-467` 对仍为 `open` 的记录自动执行 `ORPHAN_CLEANUP_INVALIDATED` 隔离）；仍未清则继续走 `RESTART_BLOCKED_ORPHANS` 拦截。
     - **残留 `open` 自愈（`:1665-1710`）**：遇 `state === 'open'` 记录先查 `cliProcess` 存活性——若仍存活或缺少有效 `(pid, startedAt)` 信息则保守保持 `SESSION_STILL_OPEN`；若原进程已死且通过 `runRecoveryOrphanScan()`，先把未结算 `pendingCalls` 标为 `'unknown'`（禁止重发旧 prompt）并调用 `store.invalidate({ key, reason: 'STALE_OPEN_RECOVERED' })`，随后从笔记正常新开；若扫描仍发现孤儿则调用 `store.recordStop({ orphanCheckPassed: false })` 转为 `RESTART_BLOCKED_ORPHANS`。
  4. 启动子进程后记录 `cliProcess` 并传给 `openWriterSession()`（`:1883`、`:1934`）。
- **回归测试名**：`R9P6WF2-2`（`test/r9-session-qoder.js`）。

### 4. `test/r9-session-qoder.js`

- 修订 `makePermReq()` 支持显式 `locations: null` 透传；修订 `R9P6WF-3` 将 `locations: []` 移入负例并增加未知键 / 已知键 / 显式 `null` 用例；为 `R9P6WF-1` 注入同源 `processScanner`；新增 `R9P6WF2-1`（R2-P2-1 / R2-P3-1）与 `R9P6WF2-2`（R2-P2-2 四场景：已死自愈恢复 / 存活保持阻塞 / 孤儿阻断 / 清空自动解锁）。

---

## 先红后绿与全量测试结果

- **先红基线**（仅合入测试修改、未改任何实现前运行 `node test/r9-session-qoder.js`）：**`13 passed, 3 failed`**（`R9P6WF-3` 因 `locations: []` 仍放行而失败、`R9P6WF2-1` 因未导出 `PATHLESS_ALLOWED_KEYS_BY_TOOL` 而失败、`R9P6WF2-2` 因残留 `open` 直接被 `SESSION_STILL_OPEN` 拦死而失败）。
- **修复后全量验证**（运行于最后一次修改之后）：
  - `node test/r9-session-qoder.js`：**`16 passed, 0 failed`**（退出码 `0`）
  - `node test/r9-session.js`：**`20 passed, 0 failed`**（退出码 `0`）
  - `node test/r9-wiring.js`：**`15 passed, 0 failed`**（退出码 `0`）
  - `npm test`：**`394 passed, 0 failed`**（退出码 `0`）
  - `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**`42 passed, 0 failed, 7 skipped`**（退出码 `0`）

---

## 未改动禁改文件与清理核对

以下禁止改动文件在修改前后 mtime 完全一致：
- `project/run.js`（`1795705978`）
- `main.js`（`1795689530`）
- `leader.html`（`1795705918`）
- `workers/sandbox/launcher.js`（`1795675052`）
- `scripts/sandbox/qoder-product.sb`（`1795674919`）
- `project/member-events.js`（`1795678642`）
- `docs/round9-phase2-arch.md`（`1795709541`）
- `test/unit.js`（`1795707758`）

`/tmp/r9p6*` 无任何残留临时目录。
