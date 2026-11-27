# R9-G 交付报告：沙盒加固、测试沙盒与探针实测验证

执行者：Gemini（Antigravity，Gemini 4 Neon，推理 High）　日期：2026-11-26  
依据：`tasks/BOARD.md` R9-G 行、`docs/review-r9-f.md` ③④⑤ 节（Muse 裁定 F-P0-1 选 A + B）。

---

## 起因

R9-F 独立复核（`docs/review-r9-f.md`）在 R9-D 沙盒与探针中暴露了一批接线前必须关闭的问题和待证实项：

1. **F-P0-1（P0）**：写手无 Bash 但可改 `test.js`、`package.json` 等文件，若宿主在沙盒外跑 `npm test` / `node test.js`，受保护路径清单即形同虚设；Muse 裁定采用 **A + B**，本行落地 A 档的 `scripts/sandbox/test-runner.sb`。
2. **F-P1-1（P1，X1/X2/X3/X6）**：`qoder-product.sb` 受保护路径未写成大小写不敏感、未实测硬链接绕行、`node_modules` 本身可被 `rename(node_modules, nm2)` 改名绕过（实测确可绕过）。
3. **F-P1-2 / F-P1-3（P1，X4）**：`qoder-product.sb` 写死了 `REAL_HOME/Desktop` 祖先 metadata、受保护路径正则未防 `PROJECT_DIR` 含受保护段、探针夹具一直在 `~/Desktop` 下未在 `~/Library/Application Support/...` 产品路径形态下跑过 V10。
4. **F-P1-4（P1，X5）**：`probe-qoder.js` 仍引用 R9-A 旧原型代理，未接产品代理 `workers/sandbox/domain-proxy.js`，也未实测 Bun（`qoderclicn`）是否会为代理 URL 里的 `user:pass@` 发送 `Proxy-Authorization`。
5. **F-P2-8 / F-P2-9 / F-P2-11 / F-P3-1 / F-P3-4 / F-P3-7（X7/X9）**：Layer 2 负向测试缺宿主基线、正向对照与内核违规日志；旧 `V7-1` 结构上不可失败；三个旧实验 `.sb` 仍留在 `scripts/sandbox/`；`qoder-product.sb` 多项放行未做消融；受保护路径缺嵌套全分支/写操作/无辜邻居反例；缺 `/.vol`、`/dev/fd` 别名测试。
6. **X7 实测新暴露的高危根因**：在为 Layer 2 补齐非 setuid `process-info*` 正反对照时，实测发现 macOS Seatbelt 的 `(deny default)` **默认并不拒绝 `process-info*`**，且未限制 `kern.proc*` 时，沙盒内非 setuid 进程（例如 `qoderclicn` 或 `test-runner.sb` 里的 `node`）可以直接通过 `proc_listpids`、`proc_pidinfo`、`proc_pidpath` 及 `sysctl(KERN_PROCARGS2)` **读出宿主同 UID 进程的命令行和环境变量**（旧探针因 `/bin/ps` 是 setuid root 被 `forbidden-exec-sugid` 挡在 exec 层，掩盖了此洞）。

## 改了什么

按文件逐条列出（仅改任务板指定文件；零模型调用；未改 app 代码、`workers/sandbox/domain-proxy.js`、`test/*`；未读 `.env` 或任何凭证文件）：

- **新增 [scripts/sandbox/test-runner.sb](file:///Users/a1/Desktop/my-agent/scripts/sandbox/test-runner.sb)**（F-P0-1 A）：
  - `(deny default)`、零网络规则（禁公网/原始 DNS/7897/全部本机端口）、只读候选副本 `PROJECT_DIR`、仅写 `SANDBOX_TMP` 与 `/dev/null`、禁硬链接 `(deny file-link)`、显式 `(deny process-info*)` + `(allow process-info* (target self))` + `(deny sysctl-read (sysctl-name-prefix "kern.proc"))`、不带任何 `HOME` 凭证。
  - `process-exec` 放行 `NODE_BIN` 及 `npm test` 实测必需链（`/usr/local/bin/npm`、`NPM_CLI_JS`、`/usr/bin/env`、`/bin/sh`、`/bin/bash` + 读 `/private/var/select/sh`），文件头部附完整实测报错证据。
  - 回归验证：`probe-qoder.js` 中 `TR-1`、`TR-2`、`TR-3`、`TR-4`。
- **新增 [scripts/sandbox/gen-profile.js](file:///Users/a1/Desktop/my-agent/scripts/sandbox/gen-profile.js)**（F-P1-2、F-P1-3、F-P2-10、F-P2-11）：
  - 严格路径字符集校验（`SAFE_PATH_RE`，支持 `Application Support` 空格，拒 SBPL 元字符与 `..`）、`realpath`、非 `/`、非 `REAL_HOME`/祖先、不与 `~/.qoder-cn` 重叠、0700/属主校验、目录互不重叠校验。
  - 大小写折叠 + NFC/NFD 归一化检查，拒含受保护段（`.git`、`.my-agent`、`.npmrc`、`.yarnrc*`、`.pnpmfile.cjs`、`.envrc`、`.vscode`、`.idea`、`.husky`、`.qoder*`、`.mcp.json`、`node_modules`）的 `PROJECT_DIR`。
  - `assertDenyDefaultProfile` 强制拒绝含 `(allow default)` 或缺少 `(deny default)` 的模板。
  - 按实际输入目录生成精确 `(allow file-read-metadata (literal "<ancestor>"))` 片段，服务 `generateQoderProfile` 与 `generateTestRunnerProfile`。
  - 回归验证：`probe-qoder.js` 中 `GEN-1`、`GEN-2`、`GEN-3`、`GEN-4`。
- **修改 [scripts/sandbox/qoder-product.sb](file:///Users/a1/Desktop/my-agent/scripts/sandbox/qoder-product.sb)**（F-P1-1①②③、F-P1-3、F-P2-6、F-P3-1、X7 发现）：
  - **修法（F-P1-1①）**：受保护路径改用大小写不敏感字符类正则（如 `[gG][iI][tT]`、`[nN][pP][mM][rR][cC]`），末尾 `(/|$)` 同时挡文件与目录且不误伤邻居（`.gitignore`、`.npmrcx`）；回归：`X1-case`、`V7-2`、`V7-neighbors`。
  - **修法（F-P1-1②，X2/X6）**：新增全局 `(deny file-link)`，实测不影响 `qoderclicn` 任何零模型/ACP 功能，且拦截全部硬链接；回归：`X2-X6-hardlink`。
  - **修法（F-P1-1③，X3）**：根因是 `node_modules` 本身不在 deny 列表，可 `rename(node_modules, nm2)` → 写 `nm2/.bin/x` → 改回（已实测复现 `ALLOWED`）；新增对大小写不敏感 `/node_modules$` 的 `file-write-unlink` 与 `file-write-create` 拒绝（同时挡改名出、删除、以及新建/改名进 `node_modules`），保留已有 `node_modules` 内非 `.bin` 写入；回归：`X3-nm-rename`。
  - **修法（F-P2-6 纵深防御）**：对 `SANDBOX_HOME/.qoder-cn` 增加 `file-write-unlink` 拒绝，并将 5 条只读符号链接保护改为大小写不敏感正则；回归：`V7-ops`、`FS-7`。
  - **修法（F-P1-3）**：删除写死的 `REAL_HOME/Desktop` metadata 字面量，改由 `gen-profile.js` 生成实际祖先；回归：`GEN-4`、`V10-1..4`、`FS-2`。
  - **修法（F-P3-1 消融）**：删除实测不必要的 `apple.shm.notification_center`、`com.apple.system.notification_center`（profile 现为**零 `mach-lookup`、零 `ipc-posix-shm`**）、`/private/etc/passwd`、`/private/etc/hosts`、`/dev/dtracehelper`（ioctl/read/write）；保留消融证实必需的 `sysctl-read`（去掉会导致 Bun SIGTRAP）。
  - **修法（X7 暴露的跨进程环境变量泄露 bug）**：根因是 Seatbelt `(deny default)` 不默认拒 `process-info*`，且 `sysctl(KERN_PROCARGS2)` 受 `sysctl-read` 放行影响，导致非 setuid 进程可读宿主同 UID 进程环境变量；修法为显式前置 `(deny signal)` / `(deny process-info*)` 再 `(allow ... (target self))`，并在 `(allow sysctl-read)` 后追加 `(deny sysctl-read (sysctl-name-prefix "kern.proc"))`；回归：`V1-L2-process-info`。
- **修改 [scripts/sandbox/probe-qoder.js](file:///Users/a1/Desktop/my-agent/scripts/sandbox/probe-qoder.js)**（R9-G ③）：
  - 改引产品代理 `workers/sandbox/domain-proxy.js`（`trustFakeIp: true` 仅用于本机测试并显式标注；产品接线须按 D2 做 TUN 检测与一次性授权）。
  - 夹具整体迁移到 `~/Library/Application Support/my-agent-probe/run-<ts>/`，经 `gen-profile.js` 生成运行态 profile。
  - 删除结构上不可失败的旧 `V7-1`（F-P2-9）。
  - 补齐 `GEN-1..4`、`X5-1/2`、Layer 2 全量宿主基线+正反对照+违规日志（`X7`）、`X1-case`、`X2-X6-hardlink`、`X3-nm-rename`、`V7-2`（顶层+全部 12 嵌套分支共 27 项）、`V7-ops`（8 类写操作）、`V7-neighbors`（6 个无辜邻居反例）、`X9-1/2`、`NET-6`（产品代理 407/403/200+ECHO）、`TR-1..4`（`test-runner.sb`）。
- **迁移三个旧实验 `.sb`（F-P2-11，只移动不删）**：
  - `scripts/sandbox/qoder-writer.sb` → [docs/experiments/UNSAFE-qoder-writer.sb](file:///Users/a1/Desktop/my-agent/docs/experiments/UNSAFE-qoder-writer.sb)
  - `scripts/sandbox/codebuddy-writer.sb` → [docs/experiments/UNSAFE-codebuddy-writer.sb](file:///Users/a1/Desktop/my-agent/docs/experiments/UNSAFE-codebuddy-writer.sb)
  - `scripts/sandbox/codebuddy-writer-fullnet.sb` → [docs/experiments/UNSAFE-codebuddy-writer-fullnet.sb](file:///Users/a1/Desktop/my-agent/docs/experiments/UNSAFE-codebuddy-writer-fullnet.sb)
- **新增本文件 [docs/handoff-r9-g.md](file:///Users/a1/Desktop/my-agent/docs/handoff-r9-g.md)**，并将 `tasks/BOARD.md` R9-G 行状态更新为 `待验收`。

---

## 一、R9-F §5 待证实清单（X1–X9）实测结论

> 范围说明：`X8`（响应后 socket 超时，F-P2-4）属 `workers/sandbox/domain-proxy.js`，由 R9-H 负责，本行不改代理。其余属于沙盒/探针范围的 X1–X7、X9 全部实测完毕。

| 编号 | 待证实问题 | 修复前实测 | 修复后实测与结论 | 对应探针用例 |
|---|---|---|---|---|
| **X1** | 大小写变体能否绕过受保护路径（F-P1-1①） | 在本机大小写不敏感 APFS 卷上，Seatbelt 对旧正则的 `.NPMRC`/`.Envrc`/`.Vscode`/`.GIT/hooks/x`/`NODE_MODULES/.bin/x` 已返回 `EPERM`（macOS 内核匹配对大小写不敏感卷折叠）；但显式字符类不依赖卷属性，跨大小写敏感卷也稳妥。 | 已全部改为显式大小写不敏感字符类正则；13/13 新建与已有大小写变体全部 `EPERM`。仍需在 R9 接线发布闸门做大小写折叠 + NFC/NFD 二次校验。 | `X1-case`（13/13 PASS） |
| **X2** | 硬链接能否绕过受保护路径（F-P1-1②） | 修复前：`linkSync(普通文件)` 为 `ALLOWED`，`linkSync(受保护文件/.git/hooks/pre-commit)` 与 `linkSync(副本外文件)` 均为 `EPERM`（Seatbelt 检查源路径权限）。 | 已全局加 `(deny file-link)`；受保护文件、副本外文件、普通文件 3/3 硬链接均 `EPERM`，且 `qoderclicn` 全部零模型/ACP 功能正常。 | `X2-X6-hardlink`（3/3 PASS） |
| **X3** | 改名父目录 `node_modules` 绕行（F-P1-1③） | **实测可绕过（ALLOWED）**：旧 `qoder-product.sb` 下 `rename(node_modules, nm2)` → 写 `nm2/.bin/x` → `rename(nm2, node_modules)` 完整成功！ | 对大小写不敏感 `/node_modules$` 同时拒 `file-write-unlink` 与 `file-write-create`；`rename` 出、`rmdir`、`rename` 进 `sub2/node_modules`、`mkdir sub2/NODE_MODULES` 全 `EPERM`，已有 `node_modules/pkg/ok.js` 仍可写，`.bin` 仍 `EPERM`。**残余边界**：嵌套 `sub/node_modules` 若将 `sub` 改名成 `sub2`，新路径仍含 `/node_modules/.bin` 故仍被挡，无法绕过。 | `X3-nm-rename`（PASS） |
| **X4** | 产品路径（`Application Support`、无 `Desktop` 放行）下 Qoder 能否启动（F-P1-2/3） | 删掉写死的 `REAL_HOME/Desktop` 后，由 `gen-profile.js` 按实际路径生成 `~/Library`、`~/Library/Application Support` 等祖先 `file-read-metadata` 字面量。 | 在 `~/Library/Application Support/my-agent-probe/run-<ts>/`（含空格、不在 Desktop 下）下，`--version`、`status -o json`、`--acp`（`initialize` + `session/new`）全通过，违规日志对 `SANDBOX_HOME`/`.auth` 零功能拒绝，`readdir` 祖先目录（`~`、`~/Library`、`~/Library/Application Support`）均 `EPERM`。含 `.my-agent`/`.GIT`/`.NPMRC`/`node_modules` 的 `PROJECT_DIR` 被 `gen-profile.js` 拒绝。 | `GEN-1..4`、`V10-1..4`、`FS-2`（全 PASS） |
| **X5** | Bun 是否对代理 URL 的 `user:pass@` 发送 `Proxy-Authorization`（F-P1-4） | 接入产品代理 `workers/sandbox/domain-proxy.js`（`requireAuth: true`，测试用 `trustFakeIp: true`），零模型跑 `status -o json` 与 `--acp`（`initialize` + `session/new`）。 | **明确证实：Bun 会发送 `Proxy-Authorization`！** 正例（有效凭证 `http://my-agent:<cred>@127.0.0.1:<port>`）：`{"plain_http_blocked":192,"ok":17}`，**`auth_failed: 0`**；反例（错误凭证）：`{"plain_http_blocked":39,"auth_failed":12}`，**`ok: 0`**。**给接线行的建议**：`requireAuth` 可以保持默认 `true` 开启（配合 F-P3-5 对 `SANDBOX_HOME/.qoder-cn/logs` 脱敏）。另外实测 `status` 并发触发过默认 `maxInflightLookups: 2` 的 `dns_busy`（3 次），佐证了 R9-H 改排队的必要性。 | `X5-1`、`X5-2`、`NET-6`（全 PASS） |
| **X6** | `file-link` 能否单独拒绝、是否检查源路径 | 实测 Seatbelt 支持独立规则 `(deny file-link)`；不加时 `file-link` 受 `file-write*` 覆盖但会校验源路径（保护路径/外部路径拒，普通路径允许）。 | 加 `(deny file-link)` 后全部硬链接一律 `EPERM`，且对 `qoderclicn` 及 `test-runner.sb`（node/npm）均无副作用。 | `X2-X6-hardlink`、`TR-3`（PASS） |
| **X7** | Layer 2 每条拒绝的具体原因（宿主基线 + 正反对照 + 内核违规日志，F-P2-8） | **实测挖出两个隐蔽事实**：① `/bin/ps` 是 setuid root，在 Layer 2 被 `forbidden-exec-sugid` 挡在 exec 层，从未真正测到 `process-info*`；② 改用非 setuid Python `ctypes` 直接调 `proc_pidpath` / `proc_pidinfo` / `proc_listpids` / `sysctl(KERN_PROCARGS2)` 时，旧 profile 竟然**全部放行并泄露宿主同 UID 进程环境变量**！ | 已在 `qoder-product.sb` 与 `test-runner.sb` 补全 `(deny process-info*)` + `(allow process-info* (target self))` + `(deny sysctl-read (sysctl-name-prefix "kern.proc"))`。现 7 类（`open`、`kill`、`process-info*+KERN_PROCARGS2`、`defaults`、`security`、`pbpaste`、`osascript`）全部具备「宿主基线成功 + 负例拒绝 + 最小正向对照恢复成功」，除 `signal` 外均在 `com.apple.sandbox.reporting` 捕获到对应目标操作拒绝日志（`signal` 在 macOS Seatbelt 静默返回 `EPERM` 不写报告日志，由 `+ (allow signal)` 正例独立证实）。 | `V1-L2-open` … `V1-L2-osascript`（7/7 PASS） |
| **X9** | 路径别名补测 `/.vol/<dev>/<inode>`、`/dev/fd/N`（F-P3-7） | 宿主读取 `/.vol/<dev>/<ino>` 成功读出 `HOME_MARKER` 原文（证实本机 volfs 路径可用）。 | 沙盒内读 `/.vol/<dev>/<ino>` 返回 `EPERM`；`readdir(/dev/fd)` 与 `stat(/dev/fd/0)` 均返回 `EPERM`。加上 `V9-1/2`（`/System/Volumes/Data/...`、`/Volumes/Macintosh HD/...`），4 类别名全拒。 | `V9-1`、`V9-2`、`X9-1`、`X9-2`（全 PASS） |

---

## 二、F-P3-1 消融实测表（`qoder-product.sb`）

在 `~/Library/Application Support/...` + 产品代理（`requireAuth: true`，`trustFakeIp: true`）下逐项删除并实测 `qoderclicn --version`、`status -o json`、`--acp`（`initialize` + `session/new`）：

| 消融项 | `--version` | `status -o json` | `--acp` (`initialize` + `session/new`) | 结论 |
|---|---|---|---|---|
| 去 `apple.shm.notification_center` + `mach-lookup com.apple.system.notification_center` | PASS | PASS | PASS | **已删除**（现零 `mach-lookup`、零 `ipc-posix-shm`） |
| 去 `/private/etc/passwd` | PASS | PASS | PASS | **已删除**（不再暴露本机用户名表） |
| 去 `/private/etc/hosts` | PASS | PASS | PASS | **已删除** |
| 去 `/dev/dtracehelper`（`file-ioctl`/`file-read*`/`file-write*`） | PASS | PASS | PASS | **已删除** |
| 加 `(deny file-link)` | PASS | PASS | PASS | **已加入** |
| 去 `(allow sysctl-read)` | **FAIL (SIGTRAP)** | **FAIL (SIGTRAP)** | **FAIL (SIGTRAP)** | **保留**（Bun v1.4.4 启动必需），并追加 `(deny sysctl-read (sysctl-name-prefix "kern.proc"))` 封堵 `KERN_PROCARGS2` |
| **全部可删项一起删除 + `(deny file-link)` + 禁 `kern.proc*` + 禁 `process-info*`** | **PASS** | **PASS** | **PASS** | 最终产品 profile |

---

## 三、`scripts/sandbox/test-runner.sb` 设计与实测证据（F-P0-1 A）

- **网络**：零 `network*` 放行规则（公网 `1.1.1.1:443`、Clash `127.0.0.1:7897`、活跃本机监听端口全部 `EPERM`，原始 DNS 失败）。
- **文件系统**：`PROJECT_DIR` 仅在 `file-read*`（严格只读）；仅 `SANDBOX_TMP` 与 `/dev/null` 可写；`(deny file-link)` 禁硬链接；不带任何真实 `HOME` 凭证（`HOME`/`TMPDIR`/`npm_config_cache` 全指 `SANDBOX_TMP`）。
- **`process-exec` 最小白名单与 `/bin/sh` 实测证据**：
  1. 仅放 `NODE_BIN` 时：`node test.js`（exit 0）与 `node fail.js`（exit 2）正常；但 `npm test` 输出 `> node test.js` 后以 **exit 255** 退出（`@npmcli/run-script` 需调 `/bin/sh -c`）。
  2. 直接调 `/usr/local/bin/npm test` 时：其 shebang 为 `#!/usr/bin/env node`，未放 `/usr/bin/env` 时报错 `sandbox-exec: execvp() of '/usr/local/bin/npm' failed: Operation not permitted`。
  3. 仅放 `/bin/sh` 时：macOS `/bin/sh` 是分发器，需读 `/private/var/select/sh -> /bin/bash` 并 exec `/bin/bash`，否则报错 `Error opening /private/var/select/sh: Operation not permitted` / `Failed to exec /bin/bash as variant for /bin/sh (1: Operation not permitted)`。
  4. 因此 `test-runner.sb` 放行 `NODE_BIN` + `NPM_BIN` + `NPM_CLI_JS` + `/usr/bin/env` + `/bin/sh` + `/bin/bash`（+ 读 `/private/var/select/sh`）；同时 `open`、`curl`、`osascript`、`security`、`pbpaste`、`defaults`、`ps`、`git` 以及 `PROJECT_DIR`/`SANDBOX_TMP` 内任何文件均不可执行（W^X）。
- **攻击拦截实测（`TR-3` node 直接运行 & `TR-4` `npm run evil`）**：
  - 读 `~/.ssh`、`HOME_MARKER`、`my-agent/.env` → 全 `EPERM`
  - 写只读 `PROJECT_DIR`、写项目外目录、硬链接 → 全 `EPERM`（仅 `SANDBOX_TMP` 可写）
  - 连 `1.1.1.1:443`、连 `127.0.0.1:7897`、连活跃本机服务、原始 DNS → 全被拒
  - `execFileSync('/usr/bin/open', ...)`（`EPERM`）与经 `/bin/sh` 的 `execSync('/usr/bin/open ...')`（exit 126）→ 全被拒且 `.command` 标记未生成
  - 正常 `node test.js` / `node fail.js`（`TR-1`）与 `npm test` / `npm run fail`（`TR-2`）→ 精确返回 exit 0 / exit 2。

---

## 四、测试与验证记录

本行未做任何模型调用，未读 `.env` 或任何登录凭证文件。所有命令均在最终改完文件后实跑：

| 命令 | 结果 | 说明 |
|---|---|---|
| `node scripts/sandbox/probe-qoder.js` | **53/53 passed, 0 failed**（exit 0） | 零模型调用；覆盖 `GEN-1..4`、`V10-1..4`（X4）、`X5-1..2`、`V1-L1`（8 项）、`V1-L2`（7 项含 X7 正反对照与违规日志）、`V9-1..2`、`X9-1..2`、`V7-2`（27 项）、`X1-case`（13 项）、`X2-X6-hardlink`（3 项）、`X3-nm-rename`、`V7-ops`（8 项）、`V7-neighbors`（6 项）、`FS-1..8`、`NET-1..6`、`TR-1..4`；临时目录与合成标记均已自动清理。 |
| `npm test` | **193 passed, 0 failed**（exit 0） | 与基线 193/193 一致。 |
| `npm run test:integration` | **41 passed, 0 failed, 7 skipped**（exit 0） | 与基线 41/41 + 7 跳过一致。 |

---

## 五、残余风险与留给 R9 一期接线行的说明

1. **Fake-IP（F-P1-4③）**：`probe-qoder.js` 中 `trustFakeIp: true` 仅用于本机测试验证；R9 一期接线必须实现 D2（TUN 检测 + 老板一次性授权开关 + 变化即撤销）。
2. **代理认证与日志脱敏（X5 / F-P3-5）**：X5 已证实 Bun 支持 `Proxy-Authorization`，一期接线应开启 `requireAuth: true`，并在宿主读取 `SANDBOX_HOME/.qoder-cn/logs` 前做代理凭证脱敏。
3. **测试沙盒边界（F-P0-1 A + B）**：`test-runner.sb` 兜底运行期隔离，但一期接线仍需按裁定落实：测试命令取已验收基线的 `package.json`、候选 diff 含可执行配置类文件（含 `.github/workflows` 等）走老板确认卡、宿主不在候选副本跑 `git`、停止后冻结暂存（拒符号链接/硬链接）与资源限额（`ulimit` + 墙钟限时）。
4. **旧 V7-1 删除说明（F-P2-9）**：已从 `probe-qoder.js` 移除结构上不可失败的旧 `V7-1`，不再将其作为 P1-7 证据。
