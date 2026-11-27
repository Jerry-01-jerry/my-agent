# R9-W1 交付报告：一期接线① 写手启动器 + 冻结暂存（安全核心）

执行者：Gemini（Antigravity · Gemini 4 Neon，推理 High）  
日期：2026-11-26  
依据：`tasks/BOARD.md` R9-W1 行、`docs/round9-arch.md` §2（R9-B 契约）、`docs/review-r9-f.md`（F-P1-6 / F-P2-5 / F-P2-6 / F-P2-7 / F-P3-5 / F-P3-6）、`docs/review-r9-j.md`（J-P2-1 / J-P2-2）、`docs/spike-r9-d.md` §六（R9-D2）。

---

## 起因

R9-D / R9-E / R9-G / R9-G2 / R9-G3 / R9-H / R9-H2 与异厂复核（R9-F / R9-I / R9-I2 / R9-J / R9-J2）已完成底层沙盒 profile、产品代理与零模型探针，但仍缺少面向产品接线的**写手启动器与冻结暂存安全核心**，且复核与真机补跑遗留了以下必须在一期接线收口的事项：

1. **R9-B 契约与 F-P1-6 / F-P2-10**：缺少实现 `prepare → probe → launch → stopAndWait → freeze → dispose` 生命周期、防篡改/防过期/防复用的独立启动器，以及停止后将候选副本冻结为宿主私有只读暂存（拒符号链接/硬链接、逐文件 SHA-256 与 `treeHash`）的实现；
2. **F-P2-5 / F-P2-6 / F-P2-7**：缺少进入 `sandbox-exec` 前的 `ulimit -u/-f/-t` 与墙钟限时、每次启动重建并核验 `SANDBOX_HOME/.qoder-cn` 符号链接（及宿主不跟随符号链接的脱敏日志读取）、撤销租约后保持端口拒绝直至孤儿进程扫描通过才释放端口的机制；
3. **F-P3-6 & R9-D2**：R9-D2 证实 `.auth` 在沙盒内可读、防模型误读靠 Qoder CLI 工作目录权限层，因此启动器必须显式锁死 `--permission-mode`、工具白名单与 `--disallowed-tools`（含 `Bash`/`Web*`/`mcp_*`），参数被放宽必须拒启并写入探针；
4. **R9-H 遗留 & F-P3-5**：`domain-proxy.js` 默认 `maxConnections: 32 < maxQueuedLookups(32) + maxInflightLookups(2)`，且启动器需强制开启 `requireAuth` 并在宿主读 `SANDBOX_HOME` 日志前脱敏代理凭证；
5. **R9-J J-P2-1 / J-P2-2**：`test-runner.sb` 缺少经 `/bin/bash` 与 `/usr/bin/env` 调 `open/curl/git/osascript/security` 及 `/dev/tcp` 的完整执行矩阵探针；`qoder-product.sb` 仍保留宽 `(allow sysctl-read)`，需收敛为实测必需的名称白名单并补 `kern.procargs`/`kern.procargs2` 探针。

---

## 改了什么

按文件逐条记录（严格限于 R9-W1 允许范围；未接入 `project/run.js`、未改界面、零真实模型调用、零读取 `.env` 或真实凭证）：

1. **`workers/sandbox/launcher.js`（新增，770 行）**：
   - 实现 `createSandboxLauncher` 与 R9-B 生命周期契约 `prepare → probe → launch → stopAndWait → freeze → dispose`（外加 `readSanitizedLogs`）：返回冻结的不可篡改句柄（含 `handleId`、`policyDigest`、`expiresAt`），禁止伪造、跳过 `probe`、`probe` 失败、过期或重复 `launch`（测试：`R9W1-1`）；
   - **① 启动前 `PROJECT_DIR` 校验与 TOCTOU 防护**：直接复用 `scripts/sandbox/gen-profile.js` 的 `validateTrustedCopyHierarchy` 与 `verifyPreLaunchIdentities`（不另写第二套），在 `prepare`、`probe`、`launch` 三处均校验 app 数据目录内叶子副本根、0700、属主、无符号链接与不重叠 `~/.qoder-cn`，并防 `prepare→launch` 间 inode/模式/符号链接替换（测试：`R9W1-2`）；
   - **② `SANDBOX_HOME` 符号链接重建与核验（F-P2-6）**：`rebuildSandboxHomeSymlinks` 每次 `prepare` 强制确保 `.qoder-cn` 及 5 个可写子目录为真实 0700 目录，清除并重建 5 个只读符号链接（`.auth`/`bin`/`external-commands`/`settings.json`/`installation_id`）且经 `lstatSync`/`readlinkSync` 核验；`probe` 与 `launch` 前再次运行 `verifySandboxHomeSymlinks`，被篡改则抛 `SANDBOX_HOME_TAMPERED` 拒启（测试：`R9W1-3`）；
   - **③ `ulimit` + 墙钟限时（F-P2-5）**：`buildUlimitSpawnSpec` 在进入 `sandbox-exec` 前通过无字符串拼接的 `/bin/sh -c 'ulimit -H -S -u "$1" && ulimit -H -S -f "$2" && ulimit -H -S -t "$3" && shift 3 && exec "$@"'` 施加硬+软进程数/文件大小/CPU 上限（默认 `nproc` 取「当前 UID 进程数 + 64」且不超系统硬上限，避免 macOS per-UID 语义误杀正常进程；`fsize` 默认 32 MiB；`cpu` 默认 120s），并配宿主 `wallTimeoutMs` 墙钟定时器，超时先 `proxy.revoke()` 再按进程组回收（测试：`R9W1-4`）；
   - **④ 权限参数锁死与放宽拒启（F-P3-6、R9-D2）**：`buildQoderCliArgs` 与 `validateQoderCliArgs` 显式生成并锁定 `--permission-mode`（仅允许 `accept_edits|default|plan`）、`--tools`（仅允许 `Read|Edit|Write|Glob|Grep`）、逐项重复的 `--disallowed-tools`（强制包含 `Bash`、`WebFetch`、`WebSearch`、`mcp_call`、`mcp_get`、`mcp_list`，适配实测 `qoderclicn --help` 的 `<tool>` 单参语法）、`--setting-sources user`、`--mcp-config '{"mcpServers":{}}' --strict-mcp-config`、`-w <PROJECT_DIR>`；遇 `yolo`/`bypass_permissions`/`dont_ask`/`--dangerously-skip-permissions`/`--add-dir`/`--settings`/重复覆盖等任意放宽即抛 `UNSAFE_CLI_ARGS` 拒启（测试：`R9W1-5`、`LAUNCH-1`）；
   - **⑤ 每运行独占代理租约与日志脱敏（R9-H 遗留、F-P3-5、F-P2-6）**：强制 `requireAuth: true`（传入 `false` 抛 `AUTH_REQUIRED`），强制校验 `maxConnections >= maxQueuedLookups + maxInflightLookups`（不满足抛 `INVALID_PROXY_LIMITS`）；`readSandboxLogsSanitized` 与 `redactProxyCredentials` 使用 `lstatSync` + `O_NOFOLLOW` 跳过符号链接并在返回前脱敏明文凭证、Basic Base64、URL `user:pass@` 与 `Proxy-Authorization`/`Authorization` 头（测试：`R9W1-6`）；
   - **⑥ 停止后冻结候选到宿主私有暂存（F-P1-6）**：`freezeCandidateToStaging` 仅在进程停止且孤儿扫描通过后允许调用，校验 `stagingRoot` 位于 `appDataRoot` 内 0700 且不与副本重叠，遍历源副本时以 `lstatSync` + `O_NOFOLLOW` + `fstatSync` 拒绝任何符号链接（`SYMLINK_IN_CANDIDATE`）、硬链接（`nlink > 1` → `HARDLINK_IN_CANDIDATE`）、特殊文件、跨设备项及超总字节/文件数上限（`CANDIDATE_SIZE_LIMIT`），出错自动清理半成品暂存；成功后逐文件计算 SHA-256 与确定性 `treeHash`，将暂存文件锁定为 `0400`、目录自底向上锁定为 `0500`（与 `test-runner.sb` 兼容），并提供 `verifyFrozenStaging` 完整性复验（测试：`R9W1-7`）；
   - **⑦ 撤销后端口保持拒绝直到孤儿扫描通过（F-P2-7）**：`stopAndWait` 严格按「`proxy.revoke()` → `killCliProcGroup` → `scanOrphanProcesses`（含进程组存活检查与重试）」顺序执行；孤儿未清或扫描失败时绝不调用 `proxy.close()`，端口保持监听并拒绝连接（`portHeld: true`）、拒绝冻结且 `dispose()` 默认不释放端口；待孤儿扫描通过后才 `proxy.close()` 释放端口（测试：`R9W1-8`）。

2. **`workers/sandbox/domain-proxy.js`（修改，保持原有 6 项导出接口不变）**：
   - **根因 → 修法 → 回归测试**：
     - R9-H 遗留默认 `DEFAULTS.maxConnections` 为 `32 < maxQueuedLookups(32) + maxInflightLookups(2)` → 上调至 `64` 并增加 `maxConnections >= 1` 整数校验 → `R9W1-6`、`test/r9-proxy.js` 54/54；
     - 撤销后保持端口监听期间，对新到达的明文 HTTP、CONNECT 及空 TCP 连接记录 `revoked_rejected` 并短时销毁（50ms 兜底防空连占坑且不与既有 `LIMIT 租约总时长` 用例写操作竞态）→ `R9W1-8`、`test/r9-proxy.js` 54/54。

3. **`scripts/sandbox/qoder-product.sb`（修改，J-P2-2 收紧）**：
   - **根因 → 修法 → 回归测试**：原文件使用无谓词的宽 `(allow sysctl-read)` 仅后置禁 `kern.proc`，仍暴露 `kern.bootsessionuuid`、`hw.model`、`kern.hostname`、`kern.bootargs`、`net.routetable.*` 等系统信息 → 通过离线迭代采集 `qoderclicn`（`--version`、`status -o json`、`--acp` `initialize` + `session/new`）与 Node v24 启动日志并消融验证，收敛为 **31 项精确 `(sysctl-name ...)` 白名单**（排除 `kern.bootargs`、`kern.hostname`、`kern.bootsessionuuid`、`hw.model`、`net.routetable.*`），并保留 `(deny sysctl-read (sysctl-name-prefix "kern.proc"))` 作纵深防御 → `R9W1-9`、`SYSCTL-1`、`V10-1..4`。

4. **`scripts/sandbox/probe-qoder.js`（修改，61 → 64 汇总用例 / 290 子项）**：
   - **J-P2-2 (`SYSCTL-1`)**：验证 `qoder-product.sb` 无宽 `(allow sysctl-read)`、`kern.procargs` 与 `kern.procargs2` 对 `otherPid` 返回 `-1` 且内核违规日志双双命中、`kern.bootsessionuuid`/`hw.model`/`kern.hostname`/`kern.bootargs` 均被拒、`hw.ncpu`/`kern.osrelease` 非 proc 必需项正例通过。**如实记录 macOS XNU 内核行为**：对 `pid == self`，XNU 的 `sysctl_procargsx` 不经 Seatbelt `sysctl-read` 钩子即返回 `0`（进程在用户态本就持有自身 `argv`/`environ`，`self_leaked=false` 不构成跨进程泄露）；
   - **J-P2-1 (`TR-3` / `TR-4` 扩展至各 27 子项)**：在 `node evil-test.js` 与 `npm run evil` 两条路径下新增经 `/bin/bash -c` 与 `/usr/bin/env` 调用 `open`/`curl`/`git`/`osascript`/`security`（10 项负例）、bash 内建 `/dev/tcp` 连公网与本机活跃端口（2 项负例），以及 `/bin/bash` 与 `/usr/bin/env` 调 `node` 的 2 项正向对照，并继续断言 `OPEN_RAN_MARKER` 未生成；
   - **R9-D2 / ④ (`LAUNCH-1` / `LAUNCH-2`)**：验证 `validateQoderCliArgs` 拒绝 10 种权限放宽参数（10/10 `UNSAFE_CLI_ARGS`），并在 `qoder-product.sb` 下执行 `createSandboxLauncher` 真实零模型 `prepare → defaultProbeRunner → dispose`（含 `ulimit` + `/bin/sh` 拒执行 + 代理 `407` + `qoderclicn --version`）。

5. **`test/r9-launcher.js`（新增，9 条主测试）与 `test/unit.js`（只加 1 行接入）**：
   - 遵循先写失败测试再实现（红灯阶段 `node test/r9-launcher.js` 实测 `0 passed, 9 failed`；实现后 `9 passed, 0 failed`）；
   - 在 `test/unit.js` 末尾（重读确认已含 R9-W2 接入行后）仅追加 `await require('./r9-launcher')(test);`。

6. **`scripts/sandbox/gen-profile.js`**：直接复用其既有导出（`validateTrustedCopyHierarchy`、`verifyPreLaunchIdentities`、`validateSandboxDir`、`assertNoSymlinkChain`、`assertNonOverlapping`、`generateQoderProfile`），无需改动。

---

## 验证记录（零真实模型调用、零读凭证）

### 1. TDD 红灯阶段（实现前）
- `node test/r9-launcher.js`：**0 passed, 9 failed**（`exit 1`，缺失 `workers/sandbox/launcher.js` 且 `qoder-product.sb` 尚存宽 `(allow sysctl-read)`）。

### 2. 实现后全量验收（全部 `exit 0`）

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `node test/r9-launcher.js` | 0 | **9 passed, 0 failed**（`R9W1-1` … `R9W1-9`） |
| `node scripts/sandbox/probe-qoder.js` | 0 | **64 passed / 0 failed / 0 not-executed (64/64)** \| **sub-checks 290/290**（含 `SYSCTL-1` 13 sub、`TR-3/TR-4` 各 27 sub、`LAUNCH-1` 10 sub、`LAUNCH-2` 4 sub） |
| `node test/r9-proxy.js` | 0 | **54/54 通过** |
| `npm test` | 0 | **231 passed, 0 failed**（含 `test/r9-launcher.js` 9 条 + R9-W2 `test/r9-gate.js` 23 条） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | **41 passed, 0 failed, 7 skipped** |

### 3. 清理与边界核验
- 残留进程：`pgrep -fl qoderclicn` → 空（`NO_QODER_PROC`）；
- 临时目录：`~/Library/Application Support/my-agent-probe` → 不存在（`NO_PROBE_DIR`）；
- 严守文件范围：未改动 `project/run.js`、界面文件、`test-runner.sb` 或任何 `.env`/登录凭证。
