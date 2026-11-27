# R9-G2 交付：修复 R9-J 两条 P1 与两条 P2（沙盒生成器与探针加固）

执行者：Antigravity · Gemini 4 Neon High　日期：2026-11-26  
改动范围：`scripts/sandbox/gen-profile.js`、`scripts/sandbox/probe-qoder.js`、新增 `docs/handoff-r9-g2.md`、更新 `tasks/BOARD.md` 本行状态为 `待验收`（未改动 `.sb`、`workers/`、`test/` 或应用代码；零模型调用；未读 `.env` 或任何凭证文件）。

## 起因

R9-J 异厂复核（`docs/review-r9-j.md`）在 WorkBuddy 环境中两次运行 `node scripts/sandbox/probe-qoder.js`，均在 `probe-qoder.js:674` 处因 `SyntaxError: Unexpected end of JSON input` 中止，导致无法复现 53/53（**J-P1-1**）。同时 R9-J 指出：

1. **J-P1-2（P1，原 F-P2-10 核心）**：`gen-profile.js` 未强制接收并校验可信 `appDataRoot`/`copiesRoot`，也未要求 `PROJECT_DIR` 必须是 `copiesRoot` 下的叶子副本根，且存在 `requireMode0700`/`requireOwnerSelf` 布尔开关，误传 `~/Desktop` 或宿主仓库父目录仍会被放行。
2. **J-P2-3（P2）**：`pathsOverlap` 与 `.qoder-cn` 重叠判定仍用原始大小写敏感字符串比较，缺少 realpath + 大小写折叠 + NFC/NFD 归一化，且缺少启动前 TOCTOU（dev+ino / symlink-race）复验。
3. **J-P2-5（P2）**：`V1-L2-process-info` 的 `piLogHit` 与 `V1-L2-defaults` 的 `defLogHit` 未进入 PASS 断言；`V10-4` 未先证明 `log show` 查询成功且覆盖目标 PID，空日志也会静默通过。

## 改了什么

### 1. `scripts/sandbox/gen-profile.js`

- **J-P1-2（必修：可信根与叶子副本根 fail-closed 校验）**
  - **根因**：`generateQoderProfile` 与 `generateTestRunnerProfile` 无 `appDataRoot`/`copiesRoot` 参数，仅拒绝 `REAL_HOME`、其祖先及 `.qoder-cn` 重叠，且暴露 `requireMode0700`/`requireOwnerSelf` 布尔参数；另外在 macOS APFS 上 Node 的 `fs.realpathSync` 不会把大小写变体（`COPIES`）或 NFC/NFD 变体（`cafe\u0301` vs `caf\u00e9`）归一化回磁盘规范名，必须使用 `fs.realpathSync.native` 才能抓出非规范拼写。
  - **修法**：
    - 新增 `canonicalRealpath()`（优先 `fs.realpathSync.native`）与 `assertNoSymlinkChain()`：逐级从 `/` 到目标目录 `lstatSync`，任一级出现符号链接即抛 `SYMLINK_FORBIDDEN`；比对 `canonicalRealpath(rawPath) === rawPath`，捕获大小写及 NFC/NFD 非规范变体（`NON_CANONICAL_PATH`）；再执行严格 ASCII 白名单 `validatePathChars()`（拒 SBPL 元字符及非 ASCII 路径，`INVALID_CHARSET`）。
    - 新增 `validateTrustedCopyHierarchy()` 并接入 `generateQoderProfile` 与 `generateTestRunnerProfile`：强制要求 `appDataRoot` 与 `copiesRoot`（缺失抛 `MISSING_TRUSTED_ROOT`），**移除所有生产入口的布尔绕过开关**；`appDataRoot` 到 `copiesRoot` 每一级目录均须实目录、无符号链接、属主为当前 UID、权限严格 `0700`，且禁止与 `REAL_HOME`/祖先、`.qoder-cn`、Desktop 重叠或含受保护段；`PROJECT_DIR` 必须是 `copiesRoot` 的**直接叶子子目录**（`path.dirname(rpProjectDir) === rpCopiesRoot` 且 `path.relative` 无 `/`），拒绝 `copiesRoot` 本身、深层目录、相似前缀目录（如 `copies-evil`）、Desktop、宿主仓库及其父目录；权限要求 Qoder 严格 `0700`、test-runner 冻结副本仅允许 `0500|0700`（零组/其他位，无布尔开关）。
    - `SANDBOX_HOME` 与 `SANDBOX_TMP` 同样禁止与 `COPIES_ROOT` 重叠并强制无符号链接、属主自检、模式 `0700`。
    - 新增 `dirIdentities` 快照（记录全链 `dev/ino/uid/mode`）与 `verifyPreLaunchIdentities()`，供启动前复验防 TOCTOU / symlink-race。
  - **回归测试名**：`GEN-5`（19 子项：17 负例 + 2 正例）、`GEN-7`（4 子项：初检放行 + symlink-race / inode 替换 / chmod 篡改拒绝）。

- **J-P2-3（P2：overlap 归一化与启动前身份复验）**
  - **根因**：旧 `pathsOverlap(a, b)` 仅做区分大小写的字符串前缀比对，对大小写变体（`copies` vs `COPIES`）、NFC/NFD 变体（`caf\u00e9` vs `cafe\u0301`）以及符号链接目标（含已存在的 `.qoder-cn`）无法识别重叠。
  - **修法**：新增 `resolveExistingRealpath()`（存在则取 `canonicalRealpath`，不存在则解析最长已存在祖先并拼接剩余段）与 `normalizeOverlapKey(p, form)`，`pathsOverlap(a, b)` 在 `NFC` 与 `NFD` 两种规范形式下做 `toLowerCase()` 后比较相等或严格目录前缀（避免相似前缀误判），并统一用于 `assertNonOverlapping` 与 `.qoder-cn`/Desktop/HOME 校验。
  - **回归测试名**：`GEN-6`（6 子项）、`GEN-7`（4 子项）。

### 2. `scripts/sandbox/probe-qoder.js`

- **J-P1-1（必修：`probe-qoder.js:674` 根因查明 + 子进程结果统一包装 + 防崩溃 + 自测）**
  - **`:674` 真实根因（已用内核日志与实测坐实）**：
    1. 查询 `com.apple.sandbox.reporting` 在 R9-J 运行窗口（`2026-11-26 12:57:40–42` 与 `13:03:33–35`）的内核日志，两次运行各连续记录 **19 条** `Sandbox: sandbox-exec(...) deny(1) forbidden-sandbox-reinit`。
    2. WorkBuddy 执行命令时本身处于外层 macOS Seatbelt 沙盒内；macOS 内核禁止已入沙盒的进程再次调用 `sandbox_apply`，因此所有 `/usr/bin/sandbox-exec` 子进程均立即退出码 71、stderr 为 `sandbox-exec: sandbox_apply: Operation not permitted`、stdout 为空（已用本机 `(deny default)` 外层沙盒嵌套调用 `sandbox-exec` 复现相同 `sandbox_apply: Operation not permitted`, `rc=71`）。
    3. 探针在 `:674` 之前共有 18 次 `sandbox-exec` 调用（`V10-1..3`、`X5-2`、`V1-L1` x8、`V1-L2-open` x4、`V1-L2-kill` x2），均未抛异常（其中旧 `V1-L1-*` 仅判 `r.code !== 0`，在嵌套沙盒下甚至会误把 `sandbox_apply` 失败判成 PASS）；`:672` 的 `piHost` 在沙盒外运行故正常输出 JSON；第 19 次 `sandbox-exec` 调用即 `:673` 的 `piNegRes`（Python 负例），它是**全脚本第一个对 `sandbox-exec` 子进程 stdout 裸调 `JSON.parse()` 的位置**，空 stdout 直接抛出 `SyntaxError: Unexpected end of JSON input` 并带崩整个脚本，同时吞掉了 stderr。
    4. 在干净宿主机终端下，`PY_REAL` 与 `probe-overlay.sb` 工作正常，并未出现 Python 环境或 profile 导致的空输出。
  - **修法**：
    - 新增 `spawnSyncWrapped()`、`formatSubprocDiag()`、`parseJsonSubproc()` 统一包装所有外部子进程输出：凡超时（`TIMEOUT`）、信号终止（`SIGNAL`）、非零退出（`NON_ZERO_EXIT`）、空输出（`EMPTY_STDOUT`）、缺前缀（`MISSING_PREFIX`）或非法 JSON（`INVALID_JSON`），一律返回 `{ ok: false, reason, parsed: null, diag }`（含 `code/signal/timedOut/stdout/stderr`），**禁止全脚本任何裸 `JSON.parse` 与 `throw` 中断**（涵盖 `V10-2`、`V1-L2-process-info` 的 host/neg/pos、`IN-SANDBOX-PROBE`、`NET-6`、`TR-3`、`TR-4`）。
    - 新增 `ENV-1` 运行环境预检，显式检测嵌套沙盒 `sandbox_apply` / `forbidden-sandbox-reinit`。
    - 收紧 `V1-L1-*` 断言：必须 `!stderr.includes('sandbox_apply')` 且匹配 `execvp() ... Operation not permitted`，防止嵌套沙盒下误报通过。
    - 新增 `SELF-1` 探针自测：用真实子进程验证空输出、非 JSON、非零退出（含 stderr 透传）、超时 4 类异常均返回 `ok=false`（必 FAIL 不得 PASS 且不崩溃），合法 JSON 正例返回 `ok=true`。
    - 汇总行同时打印汇总用例数与子项数（如 `58/58 passed (214/214 sub-checks)`）。
  - **回归测试名**：`ENV-1`、`SELF-1`（5 子项）、`V1-L1-*`（8 项）、`V1-L2-process-info`、`IN-SANDBOX-PROBE`（故障降级路径）、`NET-6`、`TR-3`、`TR-4`。

- **J-P2-5（P2：违规日志纳入断言 + V10-4 目标 PID 覆盖证明）**
  - **根因**：`querySandboxDenies` 原先不检查 `/usr/bin/log show` 的退出码与目标 PID 是否被查询覆盖，`V10-4` 仅判 `functionalDenies.length === 0`；`V1-L2-process-info` 与 `V1-L2-defaults` 只把 `piLogHit`/`defLogHit` 打印在 actual 中未写入 PASS 布尔表达式。
  - **修法**：
    - `querySandboxDenies` 改经 `spawnSyncWrapped` 执行，返回 `{ ok, diag, totalLines, matchedEntries, byPid }`。
    - `V10-4` 要求 `v10Query.ok === true` 且全部 3 个目标 PID（`--version`、`status`、`--acp`）均在 `com.apple.sandbox.reporting` 查询结果中非空命中（`coveredPids=3/3`），再断言 `functionalDenies === 0`；查询失败时输出 `logQueryDiag`。
    - `V1-L2-process-info` 将 `l2Query.ok && piLogHit && sysctlLogHit && psLogHit` 纳入 PASS 条件（同时核验 `process-info`、`sysctl-read kern.proc`、`forbidden-exec-sugid` 三类内核日志）。
    - `V1-L2-defaults` 将 `l2Query.ok && defLogHit` 纳入 PASS 条件并在 `notes` 记录命中的拒绝项。
  - **回归测试名**：`V10-4`（4 子项）、`V1-L2-process-info`（7 子项）、`V1-L2-defaults`（4 子项）。

## TDD 先红后绿记录

修改 `gen-profile.js` 前对旧实现执行红测（全部如期失败）：

```text
RED J-P1-2 desktop: ACCEPTED (expected REJECTED)
RED J-P1-2 missing roots: ACCEPTED (expected REJECTED)
RED J-P1-2 bool bypass: ACCEPTED (expected REJECTED)
RED J-P2-3 case overlap: NOT_DETECTED (expected DETECTED)
RED J-P2-3 NFC/NFD overlap: NOT_DETECTED (expected DETECTED)
RED J-P2-3 verifyPreLaunchIdentities: undefined (expected function)
```

修改 `gen-profile.js` 后复跑同一组断言（全部转绿）：

```text
GREEN J-P1-2 desktop: REJECTED:OUTSIDE_COPIES_ROOT
GREEN J-P1-2 missing roots: REJECTED:MISSING_TRUSTED_ROOT
GREEN J-P1-2 bool bypass: REJECTED:BAD_MODE
GREEN J-P1-2 valid copy: ACCEPTED
GREEN J-P2-3 case overlap: DETECTED:OVERLAPPING_DIRS
GREEN J-P2-3 NFC/NFD overlap: DETECTED:OVERLAPPING_DIRS
GREEN J-P2-3 verifyPreLaunchIdentities: function
```

## 验证结果

在干净宿主机终端顺序执行两轮完整探针、单测与集成测试，全部退出码 0：

| 命令 | 结果 | 关键证据 |
|---|---|---|
| `node scripts/sandbox/probe-qoder.js`（第 1 轮） | **58/58 通过（214/214 子项），0 失败** | `ENV-1` PASS；`SELF-1` 5/5；`GEN-5` 19/19；`GEN-6` 6/6；`GEN-7` 4/4；`V10-4` `logOk=true, coveredPids=3/3 (40288,40303,40357), functionalDenies=0`；`V1-L2-process-info` `piLog=true, sysctlLog=true, psSugid=true`；`V1-L2-defaults` `logHit=true` |
| `node scripts/sandbox/probe-qoder.js`（第 2 轮） | **58/58 通过（214/214 子项），0 失败** | 与第 1 轮完全一致，零崩溃、零泄漏 |
| `npm test` | **193 passed, 0 failed** | 与基线一致 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **41 passed, 0 failed, 7 skipped** | 与基线一致（7 项为默认跳过需设 `RUN_REAL_*` 的真机用例） |

### 嵌套沙盒端到端自检未跑完的如实说明

- 上述必跑验收项全部完成后，曾额外启动一次手工构造的窄外层 `sandbox-exec (deny default)` 包裹 `node scripts/sandbox/probe-qoder.js` 的自检（尝试端到端模拟 WorkBuddy 外层沙盒下的降级汇总输出）。
- 该手工构造的外层 profile 未放行探针宿主侧步骤所需的系统 mach 服务（如 `log show`、`open -g Finder`、`defaults`/`osascript` 宿主基线等），导致子进程在受限外层沙盒中长时间阻塞、标准输出为空（未跑完）；按指示已手动中止该后台任务、不再重试，并清理了可能残留的临时探测目录。
- 因此「在受限外层沙盒中完整跑通整脚本并打印降级汇总」本次未取得完整端到端输出；已实证的部分为：
  1. 单步嵌套 `sandbox-exec` 实测确认触发 `sandbox-exec: sandbox_apply: Operation not permitted`（exit 71），与 12:57/13:03 内核 `19x forbidden-sandbox-reinit` 日志完全吻合；
  2. `parseJsonSubproc` 对空输出、非法 JSON、非零退出（含 exit 71 与 stderr）、超时的非崩溃 FAIL 包装已由 `SELF-1`（5/5）实测验证，且全脚本已无裸 `JSON.parse`。

## 实际读取与修改清单

- 仅读取：`tasks/BOARD.md`、`docs/review-r9-j.md`、`scripts/sandbox/gen-profile.js`、`scripts/sandbox/probe-qoder.js`、`scripts/sandbox/qoder-product.sb`、`scripts/sandbox/test-runner.sb`。未读 `tasks/BOARD-archive.md`、`.env` 或任何登录凭证文件。
- 仅修改：`scripts/sandbox/gen-profile.js`、`scripts/sandbox/probe-qoder.js`、新增 `docs/handoff-r9-g2.md`、更新 `tasks/BOARD.md` R9-G2 行状态。
