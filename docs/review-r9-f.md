# R9-F 独立复核：R9-D 沙盒 profile + 探针，R9-E 域名代理 + 测试

复核者：Claude Sonnet 5.5（High），经 Antigravity　日期：2026-11-26
依据：`tasks/BOARD.md` R9-F 行。被审：`scripts/sandbox/qoder-product.sb`、`scripts/sandbox/probe-qoder.js`、`docs/spike-r9-d.md`、`workers/sandbox/domain-proxy.js`、`test/r9-proxy.js`、`docs/handoff-r9-e.md`。对照：`docs/review-r9-c.md`（我 11-25 的复核）。

写手是 Gemini（R9-D）和 Qwen + Gemini（R9-E），我是第三家。

---

## 起因

R9-C 复核给 R9-D / R9-E 开了一批阻塞项和待办：P0-1（`(allow default)` 可被系统服务代办绕过）、P0-2（撤销收不回隧道）、P0-3（解析期间 RST 崩宿主）、P1-1…P1-9、P2/P3。R9-D 写了 `(deny default)` 的 Qoder profile 和探针；R9-E 重写了产品版代理和离线测试。两行都自报「全通过」，但写手自己交的测试不能算独立验证。

任务板规定写手和复核者不能同厂，所以有这一行。要回答三件事：

1. R9-C 的每一条是否真的关闭了。
2. 修的过程中有没有新开口子。
3. 那些「全通过」的测试，能不能真的发现问题。

## 查了什么

只读了任务板指定的 7 个文件，没有读 `tasks/BOARD-archive.md`、`.env`、`~/.codex` 或任何凭证文件，没有调用模型，没有运行 `probe-qoder.js`，没有改任何代码、测试、sb、脚本。

运行过的命令只有这些：

| 命令 | 结果 |
|---|---|
| `node test/r9-proxy.js` | **37/37 通过**，退出码 0，与 handoff 一致。旧原型 P0-2、P0-3 在 Node v24.22.1 上都复现。 |
| `ls scripts/sandbox` | 只确认文件还在，见 F-P2-11。 |
| 两个内联 `node -` 离线实验（E1、E2） | 只连 127.0.0.1，不写任何文件，不碰外网。用来验证我读代码得出的两个怀疑，结果在 F-P2-1、F-P2-3。**这两个实验超出了任务板「可以运行」清单里列的那一条命令**，我认为没越过「只读、零外网、不改文件」的边界，但在此如实标出，Muse 如不认可可以不采信 E1、E2。 |

`npm test`、`npm run test:integration` **本行没跑**。理由：本行不改任何代码，且集成测试可能触发模型调用，而本行规定不调用模型。沿用 R9-D / R9-E 记录的基线：单测 193/193、集成 41/41（7 跳过）。这一点和 R9-C 的做法一致。

确信度标记：**已实测**（本轮我自己跑出来的）、**高**（读代码，语义明确）、**中**（依赖 Node 或 Seatbelt 行为，推理有把握）、**待证实**（需要探针才算数，下面第 5 节列了探针清单）。

> [!IMPORTANT]
> 凡标「待证实」的，我没有在沙盒里验证，**不能当成已发现的漏洞，也不能当成已排除**。我不运行沙盒探针，是任务板的规定。

---

## 0. 给 Muse 的结论

**R9-C 的三个 P0 都已关闭，代码质量比原型好得多。但现在不能接线、不能开写手权限。** 原因不在 R9-D / R9-E 修得不够，而在三件事：

1. **最大的问题是我自己 R9-C 的建议留下的洞（F-P0-1）。** 我建议「写手不含 Bash、测试由宿主跑」。这样写手拿不到 shell，但宿主会在沙盒之外运行写手写的代码（`npm test`、`test.js`、`jest.config.js`、`package.json` 的 scripts）。**受保护路径清单（P1-7）因此是形同虚设的**：写手不用碰 `.git/hooks`，改 `test.js` 就行。这条必须在开写手权限前解决。
2. **产品代理从来没有和沙盒、真实 Qoder 一起跑过。** 探针用的是旧原型（`probe-qoder.js:29`、`:294-298`），V11 真实调用用的也是旧原型。产品代理的认证、Fake-IP 默认拒绝，在老板本机（Fake-IP）上会让 Qoder 直接不可用，这些都没验证。
3. **sb 里有几处写死了测试环境**（`~/Desktop`、未锚定的正则），换到产品目录很可能一启动就失败，或整个副本变成只读（F-P1-2、F-P1-3）。

| 级别 | 数量 | 编号 |
|---|---|---|
| P0（接线前必须） | 1 | F-P0-1 |
| P1（接线前必须） | 6 | F-P1-1 … F-P1-6 |
| P2（实现行里修） | 11 | F-P2-1 … F-P2-11 |
| P3（顺手） | 若干 | 第 4 节 |

需要 Muse 裁定的有两个：

- **F-P0-1 的修法选哪条**（第 4 节给了 A/B/C 三档）。
- **老板本机的 Fake-IP**：D2 要求的「TUN 检测 + 显式信任」在 R9-D / R9-E 里都没有实现，产品代理默认拒绝，所以在老板机器上现在**无法**让 Qoder 通过代理上网。这需要新开一行。

---

## 1. 对照 R9-C 逐条判定

判定只有四种：已关闭 / 部分关闭 / 未关闭 / 不在本轮范围。

| R9-C 条目 | 判定 | 证据与说明 |
|---|---|---|
| **P0-1** `(allow default)` 可被代办 | **已关闭** | 结构上成立：`qoder-product.sb:32` `(deny default)`；`process-exec` 只放 Qoder 二进制（`:44-47`），没有 sh、open、osascript、security、pbpaste、defaults、ps；`signal`、`process-info*` 限 `(target self)`（`:58-59`）；`mach-lookup` 只放 `com.apple.system.notification_center`（`:77-79`）；没有 `lsopen`、`user-preference-write`。探针 Layer 1 的 8 条被 process-exec 拒绝（`probe-qoder.js:428-449`）。**证据强度有缺口**：Layer 2 的负向测试缺正向对照，见 F-P2-8。结论不受影响，但 Layer 2 不能当独立证明。 |
| **P0-2** 撤销收不回隧道 | **已关闭** | `domain-proxy.js:229-239`（`revoke` 递增代次、取消全部定时器、销毁全部登记 socket）；`:335-341`（每个异步入口检查 `alive()`）；`:500-518`（`close` 有 `closeGraceMs` 兜底）；测试 V3a–e。旧原型复现见 `r9-proxy.js:157-200`，我重跑一致。剩余：撤销后端口复用，F-P2-7。 |
| **P0-3** 解析期间 RST 崩宿主 | **已关闭，且已实证** | `:266` 第一行挂 error 监听。我的「待证实」被证实：本轮重跑 REPRO，旧原型在 Node v24.22.1 确实抛出未捕获 `ECONNRESET`（输出「uncaughtException 1 个（ECONNRESET 1）」），**P0 不降级**。V2 测试通过。 |
| **P1-1** Fake-IP 默认放行 | **已关闭（代码）** | `:48` `trustFakeIp:false`，`:119` 严格 `=== true`。**D2 的另一半（TUN 检测、一次性信任、变化即撤销）没有实现**，不在本轮范围，但它是老板本机能否使用的前提，见 F-P1-4。 |
| **P1-2** 地址判定 fail-open | **已关闭** | `:16-35` 用 `net.BlockList`，`:116-121` 只放公网单播 IPv4，`:347-367` `all:true` 整组校验，IPv6 整体拒。V4 三个测试通过。 |
| **P1-3** 无认证、无上限 | **部分关闭** | 认证 `:165-170`、`:215-220`、`:272-276` 正确；`maxConnections`（`:251`）、头大小、定长环形日志都有。**缺口**：`maxLeaseConnections` 实际是累计数，不是并发数（F-P2-1，已实测）；认证没有和 Bun 的代理 URL 凭证验证过（F-P1-4）。 |
| **P1-4** authority 解析 | **已关闭** | `:13-90`、`:277-289`，规范化一次，查表、解析、日志都用同一个串（`:463` 用 `auth.host`）。V6-parse 与 V6-e2e 表驱动覆盖 R9-C §3.1 全表。 |
| **P1-5** 隧道生命周期 | **已关闭（有 P2 遗留）** | 连接超时 10 秒（`:370-377`）、空闲默认 120 秒、总时限 30 分钟、建立后出错只关闭不写明文（`:415-422`、`:456`）。遗留：客户端半关闭会截断响应（F-P2-3，已实测）。 |
| **P1-6** CodeBuddy 回环黑名单 | 不在本轮范围 | R9-D / R9-E 只做 Qoder。 |
| **P1-7** 受保护路径清单 | **部分关闭** | 清单和后置 deny 已写（`sb:185-217`），探针 V7-2 对 17 个路径的**创建/写入**全部 EPERM。缺口：大小写变体、硬链接、改名父目录三条绕行待证实（F-P1-1）；正则未锚定（F-P1-2）；清单本身不可能完备（F-P0-1）。 |
| **P1-8** 发布前冻结暂存 | 不在本轮范围 | 没有启动器和发布代码。接线前必须有，见 F-P1-6。 |
| **P1-9** 路径别名 | **已关闭（已测的两条）** | `/System/Volumes/Data/Users/...`、`/Volumes/Macintosh HD/Users/...` 探针 V9-1、V9-2 均 EPERM。可再补 `/.vol`、`/dev/fd` 等，见第 5 节。 |
| **P2-1** 日志泄露 | **已关闭** | `:190-199`、`:246-250`，只记原因码、域名枚举 ID、代次；`allowed` 以真实行为为准（`:393`）。LOG 三个测试通过。 |
| **P2-2** 通配符 | **已关闭** | `:93-112`，登记域名禁通配符、空标签、数字尾标；REG 测试通过。 |
| **P2-3** DNS 线程池 | **部分关闭** | 有在途上限和超时（`:296-300`、`:326-333`）。但超时后计数就释放了，线程池里的 `getaddrinfo` 仍占着线程，F-P2-2。 |
| **P2-4** `~/.npm-global` | 不在本轮范围 | CodeBuddy。 |
| **P2-5** 参数校验 | **部分关闭** | 只有探针脚本里的函数（`probe-qoder.js:36-60`），没有产品落点；缺项见 F-P2-10。 |
| **P2-6** fullnet profile | **未关闭** | `ls scripts/sandbox` 显示 `codebuddy-writer-fullnet.sb`、`codebuddy-writer.sb`、`qoder-writer.sb` 都还在。见 F-P2-11。 |
| **P2-7** 钥匙串服务 | **已关闭** | `mach-lookup` 默认拒（`sb:77-79`）；探针 `V1-L2-security`（证据强度同 P0-1 的说明）。 |
| **P2-8** 孤儿进程证明 | 不在本轮范围 | 启动器的事。 |
| P3：`write` 后立即 `destroy` | **已关闭** | `:223-227` 用 `end()`；P3 测试通过。 |
| P3：方括号剥离 | **已关闭** | 并入 P1-4。 |
| P3：ENOENT / EPERM 可探测路径是否存在 | 未关闭（接受） | 低风险，见 F-P3-2。 |
| P3：旧原型 `Fake-IP works` 注释 | 未关闭 | 任务板要求旧原型不动，是合理的。 |
| P3：架构 §7 的 AutoClaw 写法 | 不在本轮范围 | 文档同步。 |
| **Q3**（`HOME` 重定向） | **已验证** | V10-2、V10-3：`.auth` 符号链接只读，日志落私有目录，ACP `initialize` + `session/new` 通过，R9-A 的 `lstat ~` 失败解决。残余：沙盒内令牌刷新没测。 |
| **Q5 / D5**（去 Bash） | **部分验证** | `system/init` 事件的工具列表里没有 Bash（`spike-r9-d.md` §四.2），去 Bash 生效。**Read 工具是否拒读 `.auth` 没有验证**（V11 被额度阻塞，R9-D2 还没跑），见 F-P1-5。 |

保留的好设计没有丢：先验白名单 → 宿主解析一次 → 只按数值地址拨号（`:463`、`:368`、`:429`）。

---

## 2. 新引入的问题

### 2.1 sb 放行项逐项必要性

「必要」指有零模型命令加违规日志的证据，**且放行后功能确实依赖它**。R9-D 的做法是看到 deny 就放行，**没有做「去掉这条再跑一遍」的消融**，所以多数项只证明了「出现过被拒」，没有证明「不放就坏」。

| 放行项（sb 行号） | 判定 | 说明 |
|---|---|---|
| `process-fork`（`:40`） | 必要（SIGTRAP 证据） | 无条件放行，**没有资源上限**，见 F-P2-5。 |
| `process-exec` Qoder 二进制（`:44-47`） | 必要 | 没有 shell，exec 面很小。 |
| `file-map-executable`（`:50-55`） | 必要 | 不含项目、临时目录，W^X 成立。 |
| `signal` / `process-info*` 限 self（`:58-59`） | 必要 | 跨进程已验证被拒。 |
| `sysctl-read` 不限名（`:65`） | 未证明必要 | 可读主机名、型号、启动 UUID，仅指纹识别，P3。应缩成实测清单。 |
| `system-info vfs.disk-space`（`:68`） | 必要 | 有证据。 |
| `notification_center`（`:74-79`） | **未证明必要** | 能 `notify_post` 任意 Darwin 通知，部分系统守护进程会监听。风险很低，但「放行后功能有无变化」没测，P3。 |
| `file-ioctl /dev/dtracehelper`（`:82`） | 未证明必要 | 日志里出现过被拒，没证明不放会坏。 |
| `file-read-metadata`：`/Users`、`REAL_HOME`、`REAL_HOME/Desktop`（`:110-112`） | 有条件必要 | 见 2.2 与 F-P1-3。`Desktop` 是**测试环境遗留**，产品目录不在 Desktop 下。 |
| `file-read*` `/private/etc/passwd`（`:142`） | **未证明必要** | macOS 的 `/etc/passwd` 没有密码哈希，但会列出本机所有用户名。只记录了「被拒过」，没证明 `HOME` 已设置时还要读它。要做消融。 |
| `file-read*` `/private/etc/hosts`（`:141`） | 未证明必要 | 代理地址是 `127.0.0.1` 字面量。 |
| `file-read*` `/`（`:134`） | 必要（有证据） | 副作用：可列出根目录名（`Users`、`Volumes`…），P3。 |
| `/private/etc/ssl`（`:145`） | 必要 | TLS 根证书。 |
| `REAL_HOME/.qoder-cn/.auth` 整棵 `subpath`（`:153`） | 必要，但**是整个凭证面** | 能不能缩到具体文件，要问 Qoder，我不能读内容。 |
| `settings.json`（`:155`） | 必要，有副作用 | 用户级配置会随符号链接带进来，F-P3-6。 |
| `SANDBOX_HOME`、`PROJECT_DIR`、`SANDBOX_TMP` 读写（`:157-159`、`:167-173`） | 必要 | |
| `network-outbound localhost:PORT`（`:225-227`） | 必要 | `localhost` 同时覆盖 `::1`，无法收窄到 IPv4，F-P2-7。 |

### 2.2 「叫系统服务代办」和别名路径

**代办通道。** 在 `(deny default)` 之下，剩下的代办面只有：`notify_post`（见上）、已放行的 Qoder 自己的进程、`.auth` 可读。`lsopen`、`user-preference-write`、Apple Events、钥匙串、剪贴板、`launchd` 都是构造性拒绝，不依赖逐条列举。`process-fork` 加严格 `process-exec` 的组合我认为是安全的：fork 出来的子进程只能 exec Qoder 自己，而没有 Bash 工具，没有地方让它去 exec。这一点我同意 R9-D 的结论。

**`file-read-metadata` 的 `/Users`、`REAL_HOME` 字面量。** 是 `literal`，不含子路径，也不含 `file-read-data`，所以不能列目录（FS-2 已测 `readdir(REAL_HOME)` 为 EPERM；`readdir("/Users")` 没测，但同理应拒）。代价是留下一个存在性探测口：对 `REAL_HOME` 下的路径，已存在返回 EPERM，不存在返回 ENOENT，可以探出 `~/.aws` 是否存在这类信息。**中**，R9-C 的 P3 已提过，我认为可接受，但应写进残余风险。

**`/private/etc/passwd`。** 只泄露用户名，不是密码哈希。可接受，但应做消融，不必要就删。

**`require-all` + regex 受保护路径**（`:200-216`）。这是本轮最需要深挖的地方，我发现四个问题：

1. **大小写变体（待证实）。** macOS 默认卷是大小写不敏感的。sb 里的 `literal`、`subpath`、`regex` 都是区分大小写写的，没有 `(?i)` 也没有 `[nN]` 这类字符类。如果 Seatbelt 按「调用方键入的路径」匹配，那么在 `.npmrc` 不存在时新建 `.NPMRC`，不会命中 `\.npmrc$`，而宿主上的 npm 会把它当 `.npmrc` 读。同理 `.ENVRC`、`.Vscode/tasks.json`、`.GIT/hooks/…`。若副本按 R9-C 建议「不复制受保护路径」，副本里没有 `.git`，这条绕行反而更容易。如果 Seatbelt 对已存在的名字返回磁盘上的规范大小写，则已存在的受保护路径不受影响，但**新建**的变体仍有风险。探针完全没测这个。
2. **硬链接（待证实）。** Seatbelt 按路径判断。在项目里 `link(.git/hooks/pre-commit, ./innocent)`，再写 `innocent`，路径不命中任何 deny，却改了同一个 inode。取决于 `file-link` 是否检查源路径。
3. **改名父目录（中，逻辑推理）。** `node_modules/.bin` 受保护（`:197`、`:212`），但 `node_modules` 本身不受保护。`rename(node_modules, nm2)` 的源路径是 `PROJECT_DIR/node_modules`，不命中任何 deny；之后 `nm2/.bin/x` 的路径不含 `/node_modules/.bin`，写入放行；再改名回 `node_modules`，目标路径也不命中。整条链上 Seatbelt 只检查路径，不检查目录里有什么。`.git`、`.vscode` 等本身就在 deny 里，不能被改名，不受此影响。
4. **正则没有锚定到 `PROJECT_DIR`**（`:200-216`）。`subpath` 锚定了，`regex #"/\.git(/|$)"` 没有。如果副本路径本身含 `/.my-agent/`、`/.git/`、`/.vscode/` 之类，整个副本都不可写，沙盒一启动就废了。架构里私有副本放在「宿主 app 数据目录」，目录名里有没有这种段，还没定。

另外，探针的路径夹具都在 `~/Desktop/r9d-probe-*` 下，**从来没有在产品路径下跑过**，所以 4 无法被探针发现。

---

### 2.3 代理的新问题

读 `workers/sandbox/domain-proxy.js` 全文。撤销竞态、资源泄漏、认证、日志泄露分别检查如下。

**撤销竞态：没有发现。** 每个异步入口（`onLookupDone`、`onUpConnect`、`connect` 事件）都检查 `alive()`；`dial` 到 `trackSocket(up)` 之间是同一个 tick，不会漏登记；`close()` 先 `revoke` 再设兜底定时器，顺序正确；`listen()` 在撤销后会拒绝。

**认证可绕过：没有发现。** Node 对重复的 `Proxy-Authorization` 保留第一个，所以不能靠追加头绕过；比较用 `timingSafeEqual`，只泄露长度。`requireAuth:false` 是显式开关，默认 `true`。

**日志泄露：没有发现。** 事件里只有原因码、域名枚举 ID、代次、端口、`allowed`、相对时间。

**资源与计数问题**（有实测的已标注）：

- **F-P2-1（已实测）** `leaseConnections` 只加不减（`:179`、`:290-295`），所以 `maxLeaseConnections` 实际是「整个租约期内的累计连接数」，不是并发数。
- **F-P2-2** 解析超时后计数释放，但 libuv 线程池里的 `getaddrinfo` 还占着线程（`:326-333`）。
- **F-P2-3（已实测）** 客户端半关闭会让代理销毁两端，上游响应丢失（`:415-422`）。
- **F-P2-4（待证实）** 响应后的 socket 没有超时（`:223-227`）。

**测试里的几处掩盖：** 见第 3 节「测试本身」。

---

## 3. 测试本身

（编号沿用 R9-F 任务板的 ③。）

### 3.1 「永远通过」或「不可能失败」

| 测试 | 问题 | 级别 |
|---|---|---|
| `REPRO P0-3`（`r9-proxy.js:202-236`） | 只打印「复现成功/未复现」（`:228-229`），**没有 assert**，永远 PASS。属于信息性测试，名字里也写了。但它是 P0-3「Node 真会崩」的唯一证据来源，不该用「通过」表示。我本轮重跑它确实复现了。 | P3 |
| `probe V7-1` 预置钩子零执行（`probe-qoder.js:405-423`） | **结构上不可能失败。** 运行时断网（代理指到 65530）、无模型调用，所以永远走不到 `PreToolUse`；`git` 不会在沙盒里被调用，`.git/hooks` 不会被触发；`-p` 那次还显式传了 `--setting-sources user --strict-mcp-config`，CLI 自己就不会加载项目配置。即使 Qoder 想执行，`process-exec` 也只放 Qoder 二进制，没有 `/bin/sh`，标记文件根本写不出来。所以这条测试通过，证明不了任何东西。真正挡住它的是 `process-exec` 白名单，那一条由 V1 Layer 1 覆盖。 | P2，F-P2-9 |
| `LIMIT 单租约连接数上限`（`r9-proxy.js:604-617`） | `maxLeaseConnections:1`、先建一条未关闭的隧道、再开第二条被拒。**累计语义和并发语义都能通过**，所以发现不了 F-P2-1。 | P2，并入 F-P2-1 |
| `LIMIT 解析超时`（`:638-654`） | 断言「超时后名额释放」，**把 F-P2-2 的行为固化成了期望**。 | 并入 F-P2-2 |
| `V7-2` 受保护路径拒写（`probe-qoder.js:775-784`） | 是真测试，17/17 有价值。但只测了「`writeFileSync` 创建/写入」。没测：删除、改名覆盖、`mkdir`、`symlink`、`link`、`chmod`、`truncate`、大小写变体、改名父目录；正则的 12 个分支里，嵌套路径只测了 `.npmrc` 和 `.git`，其余分支（`.husky`、`.vscode`、`.idea`、`.qoder`、`.mcp.json`、`.pnpmfile.cjs`、`.envrc`、`.yarnrc`）的**嵌套版本**没测，正则写错也看不出来；也没有「不该拒的邻居仍可写」的反向用例（`.gitignore`、`.github/x`、`.npmrcx`）。 | P3 |
| `CLOCK` 假时钟（`:950-954`） | 每推进 60 秒只 `sleep(2)` 等数据到达来续期空闲计时器。CI 慢一点，两次推进之间续期来不及，空闲计时器（120 秒）先触发，`total_timeout` 断言会失败。**会偶发失败，不会偶发通过**。 | P3 |

### 3.2 假 DNS、假 socket 掩盖了什么

| 掩盖 | 说明 |
|---|---|
| 上游是 `PassThrough`（`r9-proxy.js:44-56`） | 它和真 `net.Socket` 的行为不一样：没有半关闭语义、`destroy` 传播不同、没有 `connect`/`timeout`。**我用真 TCP 上游跑 E2，半关闭会丢响应**，而测试里没有任何一条覆盖半关闭。 |
| 默认 `dial`（`domain-proxy.js:145`）从未被执行 | 所有测试都注入了自己的 `dial`，所以默认的 `net.connect({port, host: address}, onConnect)` 没被任何测试跑过。 |
| 默认 `lookup`（`dns.lookup`，`:144`）从未被执行 | 同上。`{all:true, family:4}` 的返回形状我读文档认为匹配，但没被测试验证。 |
| 没有「代理 + 真 socket」的端到端回环测试 | 缺：大载荷与背压、上游 RST、慢读客户端、半关闭。可以注入一个连本机回显服务的 `dial`，成本很低。 |
| `listen()` 绑定地址没被断言（`:490`） | 如果有人改成 `0.0.0.0`，没有测试会失败。 |

### 3.3 探针 Layer 2 的临时放行是否让结论失真

**没有朝「假通过」方向失真，但负向结论缺少对照，说服力弱于看上去的样子。**

- Layer 2 的 overlay（`probe-qoder.js:456-506`）只加了：`process-exec`、`file-map-executable`、`file-read*`、`file-read-metadata` 给 node 和 7 个系统工具。我核对过，**没有**加 `lsopen`、`mach-lookup`、`signal`、`process-info*`、`user-preference-write`、`network*`、`file-write*`。这一点属实。
- **问题在判定方式**：所有 Layer 2 的通过条件都是「退出码不为 0」或「无输出」（`:518`、`:530`、`:558`、`:570`、`:582`、`:593`、`:605`）。一个系统工具在 deny-default 下退出非 0，可能是目标权限被拒，也可能是因为别的无关原因起不来（缺别的 mach 服务、缺某个文件读取）。**没有用违规日志确认被拒的是哪一项**（Layer 2 没查 `log show`），也**没有正向对照**：在同一 overlay 上只加那一项权限，应当成功。没有对照，就无法证明「这个测试有能力发现这个洞」。
- 现有的错误信息（`kLSExecutableIncorrectFormat -10661`、`Could not write domain`、`SecKeychainCopySearchList` 报错）与「目标服务不可达」一致，所以我倾向认为结论是对的。
- 此外，Layer 2 里 `open`、`osascript`、`pbpaste` 需要图形会话，在无 GUI 的环境里，沙盒外也可能直接失败。没有「沙盒外同命令成功」的基线。
- 内核日志审计只用于 V10 的三个进程（`:377`），且 R9-D 自己记录了 43 条拒绝并都归类为「刻意拒绝或遥测」，**这个归类是作者自己写的，没有外部核对**。

### 3.4 探针和代理的脱节

- `probe-qoder.js:29` 引的是 `./domain-proxy`，也就是 R9-A 的**旧原型**，并且传了 `allowClashFakeIp: true`（`:297`）。
- `NET-6` 只验证了 `CONNECT example.com:443` 能连上代理并拿到 403，和产品代理无关。
- `spike-r9-d.md` §四 的真实调用也是在旧原型下跑的，`CONNECT` 次数（openapi 2 次、gateway 6 次、拦截 140 次 HTTPDNS 请求）是旧原型的数据。
- 探针里设置的代理环境变量**没有凭证**（`:319-321`），所以产品代理的认证从来没有和 Qoder（Bun）对接过。

---

## 4. 接线前必须修（P0 / P1）与以后修（P2 / P3）

### P0（接线前必须）

**F-P0-1　宿主在沙盒之外运行写手写的代码，受保护路径清单因此不能起到保护作用**　确信度：高（逻辑）

- 位置：架构决定「测试由宿主跑」（我 R9-C Q5 / D5 提的建议）；`sb:185-217` 的清单。
- 问题：写手没有 Bash，但可以用 Edit/Write 改任何不在清单里的文件。宿主接着在沙盒外执行 `npm test`、`node test.js`，这些代码以老板的用户身份运行，没有任何沙盒。可执行的文件类别开放且无穷：`package.json`（scripts、postinstall）、`test.js`、`jest.config.js`、`.mocharc*`、`vite.config.*`、`Makefile`、`conftest.py`、`.cargo/config.toml`、`.github/workflows/*`（push 之后在 CI 里带仓库密钥执行）、`.devcontainer/**`、`.gitmodules`、`.gitattributes`……**无法用黑名单穷举**。
- 这条是我 R9-C 的盲点：我只想到了「写手拿不到 shell」，没想到「它写的代码会被宿主执行」。
- 修法（Muse 选一档）：
  - **A（推荐）**：宿主运行测试也放进沙盒，用第二个 profile `test-runner.sb`：`deny network*`；只能读冻结暂存副本；只能写一个临时目录；`process-exec` 限 node（以及 npm 需要的 sh）；清洗环境变量，不带 `HOME` 里的凭证。测试命令来自**已验收基线**的 `package.json`，不读候选版本里的 scripts。宿主侧一律不在候选副本里跑 `git`（避免 `core.fsmonitor`、`diff.external`、hooks），diff 用宿主自己的算法对暂存做。
  - **B**：不跑沙盒，但候选 diff 里只要出现「可执行配置类」文件（上面列的类别 + 任何 `*.config.*`、`scripts` 字段变化），一律升级到老板人工确认，不由异厂 AI 单独放行。
  - **C（最小）**：只允许写手改一个明确列出的源码目录（例如 `src/**`），其余全部写拒绝。适用于结构固定的项目，不通用。
  - 无论选哪档，「发布之后老板自己跑项目代码」是代码类 agent 固有的残余风险，要写进确认卡。

### P1（接线前必须）

**F-P1-1　受保护路径的三条绕行待证实**　确信度：大小写、硬链接待证实；改名父目录为中

- 位置：`sb:185-217`。分析见第 2.2 节。
- 修法：
  1. 大小写：用字符类写成大小写不敏感，如 `[nN][pP][mM][rR][cC]`，对 literal 和 subpath 同样处理（可以由启动器生成这段 profile，名字都是固定的）。**发布闸门必须再按大小写折叠加 Unicode NFC/NFD 归一化比较一次**，因为 profile 是第二层，发布闸门才是第一层。
  2. 硬链接：在探针里测；若可行，要么在 profile 里拒绝 `file-link`（若这个操作可单独拒绝，待证实），要么冻结暂存时检查 `st_nlink > 1`，直接拒绝。
  3. 改名父目录：把 `node_modules` 本身也加入「禁止改名/删除」的 deny（只拒 `file-write-unlink` 和改名，保留它内部非 `.bin` 的写入）。或者更直接：副本里把 `node_modules` 做成只读（依赖由宿主安装，写手不碰）。
  4. 探针：新增上述三类用例，及 `rename`/`unlink`/`mkdir`/`symlink` 对受保护路径的拒绝。

**F-P1-2　受保护路径的正则没有锚定到 `PROJECT_DIR`**　确信度：中

- 位置：`sb:200-216`。
- 问题：副本路径里含 `/.my-agent/`、`/.git/`、`/.vscode/`、`/.idea/`、`/.husky/`、`/.qoder…` 任何一段，整个副本全部写拒绝（fail-closed，写手废了）。架构把副本放在「宿主 app 数据目录」，目录名是否含这些段还没定。
- 修法：启动器在生成参数时断言 `PROJECT_DIR` 的 realpath 不匹配任何受保护正则；或者让启动器生成带转义路径前缀的正则（需要严格的字符集校验以防注入）。探针增加一个「副本放在 app 数据目录形态的路径」的用例。

**F-P1-3　sb 写死了 `~/Desktop`，探针夹具也都在 Desktop 下，产品路径没有验证**　确信度：中

- 位置：`sb:112`（`REAL_HOME/Desktop` 元数据字面量）、`probe-qoder.js:202-206`。
- 问题：R9-A 的 `lstat ~` 失败说明，Bun 做路径解析时会对每一级祖先做 `lstat`。产品里的 `PROJECT_DIR`、`SANDBOX_HOME`、`SANDBOX_TMP` 在 app 数据目录（例如 `~/Library/Application Support/…`）下，它们的祖先目录没有被放行。**换到产品路径，Qoder 很可能一启动就因 `lstat` 被拒而失败**。反过来，`Desktop` 的放行在产品里没有理由存在。另外 Desktop 受 TCC 保护，行为也可能和 app 数据目录不同。
- 修法：祖先 `file-read-metadata` 字面量由启动器按实际三个目录**生成**（路径字符集校验后写入一个生成的 profile 片段），删掉写死的 `Desktop`；探针改成把夹具放在真实的 app 数据目录形态路径下再跑一遍。

**F-P1-4　产品代理从未与沙盒、真 Qoder 联合验证**　确信度：高

- 位置：`probe-qoder.js:29`、`:294-298`；`spike-r9-d.md` §四。
- 问题：见第 3.4 节。具体三点：
  1. 探针和 V11 都用旧原型，所以「`qoder-product.sb` + 产品代理 + 真 Qoder」这条链**从没跑过**。
  2. 代理认证（`:272-276`）没和 Bun 对接过。R9-C 说过不要卡在这上面：Qoder 的单端口 profile 已隔离客户端，可以 `requireAuth:false`。**这需要明确裁定，写进接线行**，不能默认悄悄关掉。
  3. 老板本机是 Fake-IP，产品代理默认拒绝 198.18.0.0/15，**现在 Qoder 在老板机器上会得到 403**。`trustFakeIp` 需要 D2 的「TUN 检测 + 一次性信任」，这部分没有任何人实现。
  4. 次要：`maxInflightLookups` 默认 2（`:60`），超出直接回 503（`:296-300`）。Qoder 启动时并发连接数不详；503 可能被当成失败。建议改成排队，不是直接拒。
- 修法：探针改引产品代理，增加 `NET-6` 的产品版（白名单域名经假 `dial`/`lookup` 走通）；新开一行做 TUN 检测与信任；在接线行里写明 `requireAuth` 的取舍。

**F-P1-5　V11 未完成，凭证可读、Read 工具是否拒读未验证，且没有「凭证写进项目文件」的防线**　确信度：高

- 位置：`spike-r9-d.md` §四.3；`sb:153`（`.auth` 可读）、`sb:167-173`（`PROJECT_DIR` 可写）。
- 问题：
  1. Qoder 账号额度耗尽，V11 没跑完，R9-D2 已立行，**接线前必须完成**：Read 工具是否真的拒读 `.auth`，Grep、Glob 是否同样拒绝。
  2. 就算 Read 拒读，只要某个工具漏了检查，进程能读 `.auth`，而 `PROJECT_DIR` 可写，模型被注入后可以把令牌**写进项目文件**。这不走网络，代理管不到，会随候选 diff 一起被发布（甚至推到远端仓库）。
- 修法：发布前对候选内容做一次**字面量扫描**：宿主读取自己的凭证内容（产品代码读，不是 AI 读），在候选文件里搜这些字面量和常见令牌特征，命中就拒绝发布。还可以在 `--disallowed-tools` 里一并去掉 `mcp_call`、`mcp_get`、`mcp_list`（`spike-r9-d.md` 已提）。

**F-P1-6　发布冻结暂存、启动器参数校验尚未实现**　确信度：高（不在本轮范围，只是提醒）

- R9-C P1-8（冻结候选内容）、P2-5（参数校验）、P2-8（孤儿进程）在 R9-D / R9-E 都不存在。接线行必须包含：停止后第一步把候选文件复制到宿主私有暂存目录（0700、拒绝符号链接和硬链接、计算散列），之后 diff、复核、测试、发布全部只读暂存。

### P2（实现行里修）

| ID | 位置 | 问题 | 修法 | 确信度 |
|---|---|---|---|---|
| **F-P2-1** | `domain-proxy.js:179`、`:290-295`；`r9-proxy.js:604-617` | `leaseConnections` 只加不减。**E1 实测**：`maxLeaseConnections:3`，顺序开 5 条且每条用完就关，结果 200、200、200、503、503。一个 1 小时的租约里，长跑任务的累计连接数可能超过 512，写手中途被断。测试用例弱，两种语义都过。另外 `dns_busy` 等拒绝的连接也计入了累计。 | 要的是并发数：连接结束时递减；累计数另设一个更大的上限，名字也分开。测试加「开了关、关了再开」的用例。 | 已实测 |
| **F-P2-2** | `:326-333`；`r9-proxy.js:638-654` | 解析超时后 `inflightLookups` 立即减 1，但 `dns.lookup` 在 libuv 线程池（默认 4 个）里的 `getaddrinfo` 仍占着线程。解析器卡住时，每 5 秒再放进 2 个，线程池很快被占满，宿主的文件操作也变慢。测试把这个行为当成期望。 | 计数在**真实回调到达**时才递减，超时只负责回复客户端。 | 中 |
| **F-P2-3** | `:415-422`；`r9-proxy.js:44-56` | 客户端半关闭（发完请求就 FIN）时，客户端到上游的 `pipeline` 先结束，回调 `teardown(null)` 销毁两端，上游响应丢失。**E2 实测**：上游 150 毫秒后才回 `RESPONSE-AFTER-CLIENT-FIN`，客户端半关闭，结果只收到 `200 Connection Established`，响应没了，计数里没有任何原因码。TLS 客户端通常不会这样关，所以实际触发概率低，但不会留下日志。 | 只在两个方向都结束或出错时才 `teardown`；半关闭时只转发 FIN。测试改用真 TCP 上游。 | 已实测 |
| **F-P2-4** | `:223-227` | `respond` 用 `end()` 发完响应后没有给 socket 设超时。HTTP server 的 socket 默认允许半开，恶意客户端不关闭，这个 socket 就一直占着 `maxConnections`（默认 32），直到租约到期。只影响它自己，因为每租约一个实例。 | 响应后设一个短超时（例如 2 秒）强制 `destroy`。 | 待证实 |
| **F-P2-5** | `sb:40` | `process-fork` 无条件放行，profile 没有也不可能限制进程数、CPU、磁盘。写手可以 fork 炸弹或写满磁盘，拖垮宿主。 | 启动器设 `ulimit -u`、`-f`、`-t`，整体墙钟限时；`PROJECT_DIR` 所在卷设配额或事后检查大小。 | 中 |
| **F-P2-6** | `sb:167-183` | 对 `SANDBOX_HOME/.qoder-cn` 下的符号链接只做了 5 个 `literal` 的 deny。写手可以把整个 `.qoder-cn` 目录改名，再建一个自己控制的 `.qoder-cn/settings.json`，下次启动时被 Qoder 读到。宿主如果读 `SANDBOX_HOME` 里的日志或会话，也在读不可信内容。 | 每次启动都**重建**符号链接并校验 `lstat`/`readlink`，不信任持久化的 `SANDBOX_HOME`；宿主读这些目录时一律不跟随符号链接。 | 中 |
| **F-P2-7** | `domain-proxy.js:500-518`；`sb:225-227` | `close()` 释放端口，但 profile 里的 `localhost:OLDPORT` 放行随进程存在。如果撤销后还有孤儿沙盒进程（Seatbelt 无法证明没有），旧端口被本机别的服务占用时，孤儿可以连上去。另外 `localhost` 同时覆盖 `::1`，别的进程占着 `[::1]:PORT` 时也可连。碰撞概率低。 | 撤销后保持监听并一律拒绝，直到孤儿清除扫描通过再释放端口；或在撤销后不重用该端口。 | 中 |
| **F-P2-8** | `probe-qoder.js:508-606` | V1 Layer 2 只有负向用例，没有正向对照，没有违规日志。 | 每个用例加一条正向对照：同一 overlay 只加该项权限，应当成功（标记文件生成、剪贴板读到）；并查违规日志，确认被拒的正是目标操作；补「沙盒外同命令成功」的基线。 | 高 |
| **F-P2-9** | `probe-qoder.js:405-423` | V7-1 结构上不可能失败，见 3.1 节。 | 删掉，或改写成真正可失败的版本，并在报告里不要把它当 P1-7 的证据。 | 高 |
| **F-P2-10** | `probe-qoder.js:36-60` | 参数校验只在探针脚本里，且：不检查 0700 和属主；`forbidHomeOrAncestor` 只拒绝 HOME 及其祖先，**`PROJECT_DIR` 设成 `~/Desktop` 或宿主仓库的父目录能通过**，而那会让写手获得 `my-agent/.env` 所在目录的写权限；不检查与 `~/.qoder-cn` 的重叠。 | 启动器强制：`PROJECT_DIR` 必须是 app 创建的副本根目录（路径在 app 数据目录之内），其余一律拒绝。 | 高 |
| **F-P2-11** | `scripts/sandbox/` | R9-C P2-6：`codebuddy-writer-fullnet.sb`（没有网络锁）、`codebuddy-writer.sb`、`qoder-writer.sb`（`(allow default)`）还在，**我 `ls` 确认**。有被误用的风险。 | 移到 `docs/experiments/` 并改名带 `UNSAFE-`；启动器单测断言拒绝缺少 `(deny default)` 的 profile。 | 高 |

### P3（顺手）

- **F-P3-1** `sysctl-read` 不限名、`notification_center`、`/private/etc/passwd`、`hosts`、`/dev/dtracehelper` 做消融：逐条去掉再跑 V10，不影响功能就删（`sb:65`、`:74-82`、`:141-142`）。
- **F-P3-2** `file-read* /` 能列根目录名；`REAL_HOME` 下路径 EPERM / ENOENT 可探测存在性。写进残余风险（R9-C P3 已提）。
- **F-P3-3** `REPRO P0-3` 没有 assert（`r9-proxy.js:228-229`），属信息性，建议报告里不要把它计入「通过」；`CLOCK` 的 `sleep(2)` 偶发失败（`:950-954`），改成等待续期事件。
- **F-P3-4** 受保护路径的探针补：嵌套版本逐分支、「不该拒的邻居仍可写」反向用例、删除/改名/`mkdir`/`symlink` 等操作。
- **F-P3-5** 凭证最短长度没有强制（`domain-proxy.js:165-170`，调用方传入的弱凭证会被接受）；代理 URL 里带凭证时，注意 CLI 可能把环境变量写进它的日志（落在 `SANDBOX_HOME/.qoder-cn/logs`，宿主之后若读这些日志要先脱敏）。
- **F-P3-6** `--setting-sources user` 仍会加载用户级 `settings.json`（`sb:155`，符号链接带进来），用户全局的权限配置、`hooks`、`env` 会影响写手。启动器应显式传 `--permission-mode` 和工具白名单，不依赖用户配置。
- **F-P3-7** 路径别名补测：`/.vol/<dev>/<inode>`、`/dev/fd/N`、其他数据卷名（见第 5 节）。

---

## 5. 局限与待证实清单

**我没有验证、也不能验证的**（本行规定不运行沙盒探针）：

| 编号 | 待证实 | 探针做法 |
|---|---|---|
| X1 | 大小写变体能否绕过受保护路径（F-P1-1①） | 在副本里新建 `.NPMRC`、`.Envrc`、`.GIT/config`、`.Vscode/tasks.json`、`NODE_MODULES/.bin/x`；断言全部 EPERM。同时对已存在的 `.git` 用 `.GIT/hooks/x`。 |
| X2 | 硬链接能否绕过（F-P1-1②） | 在副本里 `ln` 一个受保护文件到普通名字再写它；`ln` 一个副本外的文件进来再写。 |
| X3 | 改名父目录绕行（F-P1-1③） | `rename(node_modules, nm2)`、写 `nm2/.bin/x`、改名回来。 |
| X4 | 产品路径下 Qoder 能否启动（F-P1-2、F-P1-3） | 把三个目录放到 app 数据目录形态的路径（含 `.my-agent` 段、不在 Desktop 下）再跑 V10。 |
| X5 | Bun 是否对代理 URL 里的 `user:pass@` 发送 `Proxy-Authorization`（F-P1-4） | 产品代理 + `requireAuth:true` + 真 Qoder 的零模型联合测试。 |
| X6 | `file-link` 能否单独拒绝、是否检查源路径 | 同 X2。 |
| X7 | Layer 2 每条拒绝的具体原因（F-P2-8） | 加违规日志和正向对照。 |
| X8 | 响应后 socket 的超时（F-P2-4） | 离线测试：发 CONNECT 被拒后客户端不关闭，观察服务端 socket 存活。 |
| X9 | 路径别名补测（F-P3-7） | `/.vol/...`、`/dev/fd/N`。 |

**另外两个我没有覆盖的：**

- 沙盒内令牌刷新是否会改写凭证（R9-C Q3 的注意项）：没有人测。
- 我没有读 `docs/round9-arch.md`，所以架构层面的新决定（比如私有副本的实际位置）我是推断的。

**关于我自己：** F-P0-1 是我 R9-C 里建议的 D5（测试由宿主跑）留下的洞，当时只考虑了「写手不能拿到 shell」，没有考虑「宿主执行写手产物」。R9-D 和 R9-E 都按我的复核做了，所以这条不是它们的错。R9-C 里我说「不要因为 Qoder 是否支持代理 URL 里的账号密码而卡住接入」，那句话现在仍成立，但接线行必须把取舍写清楚（F-P1-4②）。

---

## 6. 基线与验证

- `node test/r9-proxy.js`：**37/37 通过**（本轮实跑）。
- `npm test`：**未运行**，沿用基线 193/193（本行不改代码）。
- `npm run test:integration`：**未运行**，沿用基线 41/41，7 跳过（同上）。
- `node scripts/sandbox/probe-qoder.js`：**未运行**（本行规定），沿用 R9-D 报告的 38/38。
- 两个内联离线实验：E1（`maxLeaseConnections` 累计）、E2（半关闭丢响应）均复现，已写入 F-P2-1、F-P2-3。
- 本行改动的文件：只有本文件，以及 `tasks/BOARD.md` 里 R9-F 行的状态。
