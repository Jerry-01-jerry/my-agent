# R9-P6W 交付：二期 L6a Qoder 接 ACP（不含反问，零模型测试全过）

- 执行者：Gemini（Antigravity · Gemini 4 Neon High 出方案 + 执行）
- 日期：2026-11-26
- 真实模型调用：**0 次**（全部使用进程内假 ACP / 假 CLI 与离线夹具）

## 起因

R9-P6（零模型探针）与 R9-P6B（1 次受控真机验证）证实了两个关键事实：① `qoderclicn 1.1.96 --acp` 在 `--tools Read Edit Write Glob Grep` 下仅向模型暴露这 5 个工具（`Bash` 不可见），但在 `--permission-mode accept_edits` 下对工作目录外路径的 `Read`/`Grep`/`Glob`（含 `SANDBOX_HOME` 诱饵与 `.auth`）**不会由 CLI 静默拒掉，而是向宿主发送 `session/request_permission`**；② `qoderclicn 1.1.96` ACP 回包的 `usage` 全为 0，不能作为实耗依据。此外，`R9-P3` 的 `acp.js` 原先对 `session/request_permission` 一律拒绝、且 `qoder-writer.js` 尚未接入 ACP 写手路径与 `session-store` 的版本准入/散列失配失效/孤儿扫描后冻结暂存重建。

Muse 于 11-26 23:30 验收 `R9-P6B` 后开本行 `R9-P6W`，要求在**不改 `.sb`、不接反问 MCP** 的边界下完成二期 L6a Qoder ACP 接线，先红后绿、全部离线验证。

## 改了什么

1. `workers/harness/acp.js`
   - 新增 `ALLOWED_CARD_TOOLS`（`Read/Edit/Write/Glob/Grep`）、`WRITE_CARD_TOOLS`（`Edit/Write`）与 `evaluatePermissionRequest(params, policy, { isLoading })`：
     - 缺 `policy`（维持 R9-P3 兼容的一律拒）或 `isLoading === true`（`LOADING_READ_ONLY`）一律拒绝；
     - 校验工具名必须严格属于卡内白名单 `policy.allowedTools ∩ ALLOWED_CARD_TOOLS` 且 `kind !== 'execute'`；对 `Glob` 的 `pattern` 拒绝以 `/`、`~` 开头或含 `..` 段；
     - 对 `rawInput`（`file_path/path/filePath/target_path/targetPath/dir/directory/cwd/paths`）及 `locations[].path` 全部路径做防空/防 `\0`/防 `~`/防相对逃逸校验，通过 `lstatSync` + `canonicalRealpath` 解析真实路径（不存在的新文件向上追踪最长已存在祖先的 `canonicalRealpath` 并拼接合法子段），在原文与 `NFC`/`NFD` 小写双重检查下强制严格落在 `PROJECT_DIR` 内；符号链接外指、中间目录符号链接逃逸、悬空符号链接、`../` 穿越、`.auth`/`.qoder-cn`/`.qoder` 段、`policy.forbiddenRoots` 重叠与受保护路径（`matchProtectedPath`）全部拒绝；
     - **永不选 `allow_always`**：仅当 `options` 中存在 `kind === 'allow_once'` 时才返回 `allow_once`（`escalatedToOwner: false`）；只有 `allow_always` 而无 `allow_once` 时仍拒绝（`NO_ALLOW_ONCE_OPTION`）；拒绝优先 `reject_once` → `reject_always` → `cancelled`。
   - `createAcpClient` 新增可选 `permissionPolicy`、`onPermissionDecision` 与 `permissionDecisions()` 审计读取接口；`initialize` 默认 `clientCapabilities` 收敛为 `{ fs: { readTextFile: false, writeTextFile: false }, terminal: false }`（允许传参覆盖）。
   - `normalizeUsage` 对 `inputTokens === 0 && outputTokens === 0` 的全 0 回包（如 R9-P6B 实测的 `qoderclicn 1.1.96`）归类为 `{ value: null, quality: 'unknown' }`，防止后续预算层误当已核实实耗。
   - `openWriterSession` 在 `acp-resume` 成功时同步落盘 `store.openSession`（记活跃尝试与 `session.opened`）；新增纯流包装 `createStdioTransport(child)`。

2. `workers/harness/session-store.js`
   - 新增并导出 `QODER_1_1_96_ADMISSION` 与 `registerDefaultQoderAdmissions(store)`，按 CLI 版本登记 `qoderclicn 1.1.96` / `protocolVersion: 1` / `capability: 'acp-resume'` / `evidenceRef: 'docs/test-r9-p6b.md#qoderclicn-1.1.96'`（`meta.askSupported: false`、`mcpServersAllowed: []`）；`registerAdmission` 与 `resolveAdmission` 同步持久化并返回可选 `meta`。
   - 新增 `store.rebuildCopyAfterOrphanCheck({ key, frozenStaging, targetDir, discardExisting, verifier })`：孤儿扫描未通过（`restartBlocked` / `ORPHANS_REMAINING`）直接抛 `RESTART_BLOCKED_ORPHANS` 且绝不触碰目标副本；扫描通过且冻结暂存校验有效后，先丢弃旧副本再调用 `rebuildFromFrozenStaging` 从宿主只读暂存精准重建。
   - 修复 `quarantine` 中先清空 `record.lastCheckpointId = null` 再读取该字段的顺序细节（保留 `prevCheckpointId`）。

3. `workers/qoder-writer.js`
   - 导出 `ACP_ASK_SUPPORT_NOTICE = '不支持反问'` 与 `QODER_1_1_96_ADMISSION`；在 `EXPERIMENTAL_QODER_WRITER_META` 与 `getSandboxConfirmStatus` 暴露 `askSupport: 'unsupported'`、`askSupportNotice: '不支持反问'` 及 `acp: { enabled, mcpServers: [], askSupportNotice: '不支持反问', permissionPolicy: 'PROJECT_DIR_ONLY_ALLOW_ONCE', admission }`。
   - 新增 `syncQoderSessionDirs`（仅按 `O_NOFOLLOW` 同步 `projects/` 与 `tasks/` 普通目录/文件，拒绝符号链接/硬链接，绝不触碰 `.auth`、`bin`、`settings.json`、`installation_id`、`external-commands`、`logs`；新开/他项目运行前先清空 `SANDBOX_HOME/.qoder-cn/{projects,tasks}`）。
   - 新增 `runSandboxedAcpWriteAndFreeze` 并在 `runSandboxedWriteAndFreeze` 支持 `transportMode = 'print' | 'acp'`（默认 `'print'`，完全兼容一期路径）与 `fallbackToSingleShot`：
     - L6a 强制 `mcpServers` 恒为空（非空直接拒 `ACP_MCP_NOT_ALLOWED_IN_L6A`）；
     - 接入 `sessionStore` 门禁：`isDispatchAllowed` / `loadDecision`（遇孤儿未清拒启、遇会话目录散列失配自动封存并落 `session.invalidated` 退回 `session/new`）；提供 `previousFrozenStaging` 时经 `rebuildCopyAfterOrphanCheck` 从冻结暂存重建副本；
     - 使用 `createAcpClient` + `PROJECT_DIR` 严格白名单裁决 `session/request_permission`；`stopAndWait` 孤儿扫描通过后回写 `projects`/`tasks` 并 `sealSession` 记 `sessionDirHash`，再冻结候选到只读暂存；
     - 在发送 `session/prompt` 之前 ACP 握手/开会话失败且 `fallbackToSingleShot === true` 且孤儿扫描通过时，安全释放并回退一期 `-p -o stream-json --no-session-persistence` 路径；`-p` 成功返回补充 `transportMode: 'print', fallbackUsed: false`。

4. `test/r9-session-qoder.js`（新增）与 `test/unit.js`（只加一行）
   - 新增 9 条专项回归用例 `R9P6W-1..9`，并在 `test/unit.js` 第 1042 行接入 `await require('./r9-session-qoder').runR9SessionQoderTests(test);`。

5. `docs/handoff-r9-p6w.md`（新增）与 `tasks/BOARD.md`（只更新 `R9-P6W` 行状态为 `待验收`）。

---

## 一、未改动文件核查

- `scripts/sandbox/qoder-product.sb`：未改（mtime `14:35`，现行规则已允许写 `SANDBOX_HOME/.qoder-cn/{projects,tasks}` 并锁定 `.auth` 等 5 项只读符号链接）
- `workers/sandbox/launcher.js`：未改（mtime `14:37`，已支持 `mode: 'acp'`）
- `project/member-events.js`：未改（mtime `15:37`，契约 v1 冻结）
- `leader.html`、`project/run.js`：本行未改（最新 mtime `23:11`/`23:12` 为先行已验收的 `R9-W6F`）
- `.env` 与 `~/.qoder-cn/.auth`：未读、未写

---

## 二、先红后绿与验证结果

| 验证项 | 修前红态 | 修后结果 |
|---|---|---|
| `node test/r9-session-qoder.js` | **0 passed, 9 failed**（`evaluatePermissionRequest` 未导出、`QODER_1_1_96_ADMISSION` 缺失、不支持反问字段缺失、ACP 写手/回退未接） | **9 passed, 0 failed** |
| `node test/r9-session.js` | — | **20 passed, 0 failed** |
| `node test/r9-wiring.js` | — | **15 passed, 0 failed** |
| `npm test` | — | **387 passed, 0 failed**（含既有 `.env` 3 条 skip） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | — | **42 passed, 0 failed, 7 skipped**（7 条为需真实 CLI/模型开关的既有 opt-in 跳过项） |
| 真实模型调用 | — | **0 次** |
