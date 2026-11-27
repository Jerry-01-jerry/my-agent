# R9-J 独立复核：R9-G 沙盒修复、测试沙盒与探针

执行者：WorkBuddy · Kimi-K3.1-Pro　日期：2026-11-26  
复核性质：只读、异厂复核；写手为 Gemini，本行未改产品代码、沙盒、探针或测试。

## 起因

R9-F 发现宿主在沙盒外执行候选测试、受保护路径绕行、产品路径未验证、代理未联合验证及探针证据不足等问题。R9-G 新增 `test-runner.sb` 与 `gen-profile.js`，加固 `qoder-product.sb` 并把探针扩充到 53 个汇总用例，交付记录为 53/53。Muse 验收时要求再由 R9-J 做异厂复核，确认原条目是否真正关闭、是否引入新口子，以及哪些事项必须在 R9 一期接线前解决。

## 查了什么

- 对照 R9-F 指定的 F-P0-1、F-P1-1…F-P1-4、F-P2-6、F-P2-8…F-P2-11、F-P3-1、F-P3-4、F-P3-7 和 §5，逐条阅读 R9-G 交付、两个沙盒、生成器及探针实现。
- 静态检查 `process-exec`、sysctl、路径字符集/realpath/属主/模式校验、受保护路径正则、`node_modules` 规则和探针断言。
- 实际运行唯一允许的命令 `node scripts/sandbox/probe-qoder.js` 两次。**两次均 exit 1，均在 `probe-qoder.js:674` 以 `SyntaxError: Unexpected end of JSON input` 中止，未能复现 53/53。**第一次后台执行状态为 failed，第二次前台执行同样 exit 1；不是一次偶发中断。
- 本行没有运行其他 shell 命令，没有联网检索、安装包、调用模型或读取凭证；未运行 `npm test` 和 `npm run test:integration`，因为本行明确只允许上述探针命令。

## 0. 总结论

1. **静态审查未证实新的 P0 沙盒逃逸。**`test-runner.sb` 的 `/bin/sh`、`/bin/bash`、`/usr/bin/env` 并没有解除 Seatbelt 对后续 exec 的限制；现有正则的 12 个受保护分支均有覆盖，已知 `KERN_PROCARGS2` 泄露也有后置 deny 与正反对照。
2. **但当前不能把 R9-G 视为已经取得可复验的 53/53 安全证据。**探针稳定地在 Layer 2 `process-info` 负例处因空输出崩溃，后续路径、网络及 `TR-1..4` 均没有机会在本轮执行；崩溃前的用例也只暂存结果，没有打印汇总，不能据此宣称它们本轮通过。
3. **接线前必须处理两项 P1：**J-P1-1 探针验证链中断；J-P1-2 `PROJECT_DIR` 缺少“app 数据目录内、由 app 创建的副本根”这一核心约束。后者是原 F-P2-10 的未关闭部分，并已被任务板列为一期接线必须项。
4. 原条目判定为：**8 项已关闭、5 项部分关闭、0 项完全未动**。这里的“已关闭”主要指代码和测试覆盖已经落地；凡本轮未能执行到的动态用例，均明确保留“未复验”限制，不把 R9-G 的历史输出冒充本轮结果。

## 1. 对照 R9-F 逐条判定

| 条目 | 判定 | 证据 | 剩余问题 / 说明 |
|---|---|---|---|
| **F-P0-1** | **部分关闭** | `test-runner.sb:41-56` 为 deny-default 与最小白名单；`:112-143` 只读候选、只写临时目录并禁硬链接；`probe-qoder.js:1182-1315` 有 `TR-1..4`。 | A 档机制已落地，但本轮探针在执行 TR 前中止。测试命令取已验收基线、可执行配置确认卡、宿主不在候选副本跑 git、资源限额等 A+B 接线事项仍在 `handoff-r9-g.md:117-123`，不能视为架构问题已闭环。 |
| **F-P1-1** | **已关闭（代码层）** | 大小写字符类与全写操作 deny 在 `qoder-product.sb:219-244`；全局禁硬链接在 `:178-180`；`node_modules` 改名/删除/创建拒绝在 `:203-217`。对应探针在 `probe-qoder.js:898-949`、`:1057-1101`。 | 静态分支完整；本轮动态复验被 J-P1-1 阻断。发布闸门的大小写折叠与 NFC/NFD 检查仍属于一期接线。 |
| **F-P1-2** | **已关闭** | `gen-profile.js:81-93` 对 realpath 后的每段做受保护段检查，`:253-270` 在生成 Qoder profile 前调用；`qoder-product.sb:226-244` 用 `require-all(subpath(PROJECT_DIR), regex)` 限定作用域。 | 原来的“副本祖先含受保护段导致全副本拒写”已转为启动前 fail-closed。此结论不替代 J-P1-2 的副本根约束。 |
| **F-P1-3** | **已关闭（代码层）** | 动态祖先生成见 `gen-profile.js:188-220`、`:275-296`；`qoder-product.sb:101-125` 不再写死 Desktop；夹具迁到 Application Support 见 `probe-qoder.js:197-205`，`GEN-4` 在 `:384-403`。 | R9-G 交付记录 V10 通过；本轮没有最终汇总，故不另称 V10 本轮通过。 |
| **F-P1-4** | **部分关闭** | 探针引用产品代理在 `probe-qoder.js:38`；`requireAuth:true` 正反例在 `:468-503`；离线 407/403/200+ECHO 在 `:1120-1180`。 | `trustFakeIp:true` 仍只是测试开关（`:340-360`）；TUN 检测、一次性信任、变化即撤销未完成，见 `handoff-r9-g.md:119-120`。代理排队属于 R9-H 系列，不在本行重复判分。 |
| **F-P2-6** | **部分关闭** | `.qoder-cn` 自身禁止 unlink/rename、5 个链接项改为大小写不敏感正则，见 `qoder-product.sb:182-201`；回归操作在 `probe-qoder.js:931-941`、`:1096-1097`。 | 这是运行期纵深防御，不等于“每次启动重建并校验符号链接”，也没有实现宿主读日志时不跟随符号链接；两项仍须接线完成。 |
| **F-P2-8** | **部分关闭** | Layer 2 已有宿主基线、负例和正向对照，见 `probe-qoder.js:621-826`；尤其 `process-info` 的正反断言在 `:651-677`、`:767-783`。 | 探针当前在负例解析处稳定中止；另外 `piLogHit`、`defLogHit` 只展示、不进入通过条件（`:765-792`），日志回归可能静默退化。 |
| **F-P2-9** | **已关闭** | 旧 V7-1 已移除，原因与替代覆盖写在 `probe-qoder.js:531-534`；现有受保护路径断言直接检查 EPERM 和正向邻居。 | 未再把“预置 hook 没有执行”这种无触发路径的结果当安全证据。 |
| **F-P2-10** | **部分关闭** | realpath、0700、属主、非 HOME/祖先、`.qoder-cn` 重叠和目录互斥校验在 `gen-profile.js:114-156`、`:231-270`。 | **核心要求仍未实现：**没有 `appDataRoot`/副本根参数，也不验证 PROJECT_DIR 是 app 创建的副本根。详见 J-P1-2。 |
| **F-P2-11** | **已关闭** | deny-default 检查在 `gen-profile.js:170-185`；`GEN-3` 实际读取 `UNSAFE-qoder-writer.sb` 并检查缺省 deny，见 `probe-qoder.js:266-286`；三个旧 profile 的迁移清单位于 `handoff-r9-g.md:46-49`。 | 本行未越权另读三个实验文件；迁移事实采用交付记录及 Muse 已验收信息，生成器防误用逻辑已直接复核。 |
| **F-P3-1** | **已关闭，另有残余收紧项** | 已删除项列在 `qoder-product.sb:8-13`；保留 sysctl 的证据与 `kern.proc` 后置 deny 在 `:80-89`；消融结果在 `handoff-r9-g.md:71-83`。 | 已知 KERN_PROCARGS2 洞已针对修复；`(allow sysctl-read)` 仍过宽，建议按 J-P2-2 收敛，而不是宣称所有 sysctl 均已证明安全。 |
| **F-P3-4** | **已关闭（覆盖层）** | 顶层与嵌套夹具在 `probe-qoder.js:303-337`、`:985-1037`；写、改名、mkdir、symlink、chmod、truncate 与邻居反例在 `:898-949`、`:1057-1101`。 | 本轮未执行到这些用例；测试结构本身可在规则删除时失败，不属于“永远通过”。 |
| **F-P3-7** | **已关闭（覆盖层）** | `/.vol` 宿主基线在 `probe-qoder.js:832-835`；四类别名检查与断言在 `:875-881`、`:1051-1055`。 | `/dev/fd` 没有宿主正向基线，列为 J-P3-1 的测试增强，不影响“已补测”的判定。 |

## 2. R9-F §5 待证实项的当前状态

| 待证实项 | 本轮判定 |
|---|---|
| **X1 / X2 / X3 / X6** | 规则与可失败探针均已落地，分别覆盖大小写、硬链接、父目录改名和 `file-link`；本轮因 J-P1-1 未执行到，沿用“代码已关闭、动态未复验”的限制。 |
| **X4 / X5** | Application Support 夹具、产品代理、认证正反例均已接入，代码位于崩溃点之前；但结果只在内存中，脚本中止使本轮没有可引用的 PASS 汇总。R9-G 的历史 53/53 仍可作为交付记录，不能作为本轮复跑记录。 |
| **X7** | **部分关闭。**静态正反对照已补齐，且正是当前稳定中断的位置；必须先恢复可运行、可诊断的验证链。 |
| **X8** | 属代理 R9-H 范围，不在本行重复复核。 |
| **X9** | `/.vol` 与 `/dev/fd` 用例已补，当前轮未执行到；`/dev/fd` 宿主基线仍缺。 |
| **令牌刷新是否改写凭证** | **仍未验证。**`status`、ACP initialize/session/new 不能代替令牌刷新写回测试；一期接线仍须用合成凭证或可安全撤销的测试会话验证，并继续禁止探针读取真实凭证内容。 |

## 3. 新口子与边界分析

### 3.1 `test-runner.sb` 的 sh / bash / env 放行

- 当前 `process-exec` 只有 `NODE_BIN`、`NPM_BIN`、`NPM_CLI_JS`、`/usr/bin/env`、`/bin/sh`、`/bin/bash` 六个 literal（`test-runner.sb:49-56`）。shell 可以执行内建命令，也可以再次尝试 exec，但**后续 exec 仍受同一 profile 限制**，并未发现借 sh 直接启动任意系统程序的静态绕行。
- `TR-3/TR-4` 已覆盖直接 `open` 与经 `/bin/sh` 调 `open`，且检查标记文件未生成（`probe-qoder.js:1227-1315`），不是只检查“命令返回非零”。正常 Node/npm 的 0/2 退出码也有正向用例（`:1205-1225`）。
- 缺口是矩阵还不够完整：没有显式经 `/bin/bash`、`/usr/bin/env` 链调用 `curl/git/osascript/security` 的反向用例，也没有 bash `/dev/tcp` 内建网络用例。现有静态规则显示它们应被拒，但应补测防回归，见 J-P2-1。

### 3.2 `sysctl-read` 只禁 `kern.proc` 是否足够

- 对已实证的 `sysctl(KERN_PROCARGS2)` 环境变量泄露，`kern.proc` 前缀覆盖 `kern.procargs2`；`process-info*` 又单独限制为 target-self，且探针同时检查宿主泄露、负例不泄露、self 可用和正例恢复（`probe-qoder.js:651-677`、`:773-781`）。这一已知路径的修法方向正确。
- 但 `(allow sysctl-read)` 仍允许全部非 `kern.proc*` 名称，现有探针没有逐名证明其必要性和无敏感性。不能由“procargs2 被挡”推出“所有 sysctl 都安全”。建议按 J-P2-2 做名称白名单和补充正反例。

### 3.3 `gen-profile.js` 的特殊字符、符号链接与大小写

- 特殊字符：ASCII 白名单拒绝引号、反斜杠、括号、分号、控制字符、`..` 与重复斜杠（`gen-profile.js:23-27`、`:48-69`），未发现直接 SBPL 注入分支。
- 符号链接：目录先 `realpathSync`，再对解析后的路径 `lstatSync` 并要求真实目录（`:114-156`），静态叶子 symlink 不能直接进入生成结果。
- 大小写：受保护段做 NFC/NFD + lowercase（`:71-93`），正则也逐字符覆盖 ASCII 大小写，原 X1 设计完整。
- 残余：目录 overlap 与 `.qoder-cn` overlap 仍是原始、大小写敏感字符串比较（`:95-110`、`:149-153`），且 realpath/lstat 与真正启动之间存在路径替换时序窗口。可信 app 调用场景下不是已证实逃逸，但应在 J-P1-2 的启动器约束中一并收紧。

### 3.4 受保护路径正则与 `node_modules` 正常流程

- 12 个指定分支均存在，末尾 `(/|$)` 能覆盖文件/目录本身，`.gitignore`、`.github`、`.npmrcx` 等 6 个邻居有正向可写测试；`require-all(subpath(PROJECT_DIR))` 也避免正则在项目外单独生效。未发现漏掉的指定分支。
- `node_modules` 新规则会阻止创建、改名和删除目录本身，但保留既有目录内非 `.bin` 文件写入（`qoder-product.sb:203-217`）。**因此它会有意阻断沙盒内常规 `npm install` 的临时目录改名/重建流程；测试沙盒又同时禁网且候选只读。**这不是当前规则绕过，而是必须明确的兼容边界：依赖应由宿主在冻结前按已验收清单预装，候选依赖变更走确认与重建，不能承诺候选沙盒内直接装包，见 J-P2-4。

## 4. 接线前必须修（P0 / P1）

**本轮未证实新的 P0。**

### J-P1-1　探针在 `process-info` 负例空输出时稳定崩溃，53/53 当前不可复验

- **位置与证据：**`probe-qoder.js:672-677` 直接对 `piNegRes.stdout.trim()` 执行 `JSON.parse`；两次允许命令均在 `:674` 抛出 `Unexpected end of JSON input` 并 exit 1。
- **已确定的直接根因：**代码在解析前不检查子进程 exit/signal/stdout/stderr，空 stdout 被当成可解析 JSON。至于 Python 负例为何没有输出，现有错误报告把 stderr 丢掉了，**本轮不能诚实断定是 profile、Python 环境还是其他启动失败**。
- **修法：**先把所有外部探针结果统一包装为“启动失败即 FAIL 并输出 code/signal/stdout/stderr”，禁止裸 `JSON.parse`；再依据保留下来的 stderr 修复 Python overlay 或其环境前置条件。完成后在干净环境连续运行完整探针，确认 Layer 2 之后的 X1/X2/X3/X9、NET、TR 全部真正执行。
- **回归测试：**`V1-L2-process-info` 必须保持宿主泄露、负例 EPERM 且不泄露、正例恢复；新增“辅助进程无 stdout/启动失败不得崩溃且不得 PASS”的探针自测。没有完整可复跑结果前，不应再把 53/53 写成当前基线。

### J-P1-2　`PROJECT_DIR` 未限制为 app 创建的副本根，原 F-P2-10 核心仍在

- **位置与证据：**`gen-profile.js:231-296` 没有可信 app 数据根参数；`validateSandboxDir` 在 `:144-155` 只拒 HOME/祖先和 `.qoder-cn` 重叠。于是一个满足 0700、属主、字符集和受保护段检查的 HOME 后代目录，仍可能被当成 PROJECT_DIR，例如 Desktop 或宿主仓库的某个父目录。
- **影响：**错误调用可让 Qoder 获得比候选副本更大的写范围；`.env` 不在项目受保护正则清单中，不能把现有 12 条规则当成补救。
- **修法：**生成器/启动器强制接收并 realpath 校验可信 `appDataRoot` 与固定 `copiesRoot`；要求 PROJECT_DIR 是 copiesRoot 下由 app 本次创建的叶子副本根，校验每一级祖先、0700、属主、无 symlink、不与其他目录重叠，并在启动前再次校验防 TOCTOU。默认 fail-closed，不提供仅靠布尔参数绕开的生产路径。
- **回归测试：**拒 Desktop、宿主仓库及其父目录、相似前缀目录、copiesRoot 本身、符号链接/祖先符号链接、大小写与 NFC/NFD 变体；仅接受 app 新建且模式/属主正确的副本根。

## 5. 以后修（P2 / P3）

| 编号 | 级别 | 问题与修法 |
|---|---|---|
| **J-P2-1** | P2 | **shell/env 执行矩阵不足。**在 TR-3/TR-4 增加经 `/bin/bash`、`/usr/bin/env` 调 `open/curl/git/osascript/security` 的负例，保留当前 open 标记断言；补 bash `/dev/tcp` 与允许的 Node/npm 正向对照。目标是证明六个 exec 白名单不会组合成新的系统程序执行路径。 |
| **J-P2-2** | P2 | **sysctl 仍是宽放行。**从 Node/Bun 启动日志收集实际必需名称，逐步改为名称白名单；补 `kern.procargs`、`kern.procargs2` 的 self/other 负例及至少一个非 proc 必需项正例。若暂时不能收敛，明确记录信息暴露面而不是写“sysctl 已安全”。 |
| **J-P2-3** | P2 | **路径比较与启动时序需收紧。**overlap 比较使用 realpath 后的大小写折叠 + NFC/NFD 形式；`.qoder-cn` 存在时也使用 realpath；启动前重查目录身份/属主/模式，记录 dev+ino 防替换。补大小写变体 overlap 和 symlink-race 负例。 |
| **J-P2-4** | P2 | **`node_modules` 与依赖安装流程不兼容未被探针说明。**接线明确“宿主预装、冻结后只读测试”；候选改 `package.json`/lockfile 时走人工确认并在宿主受控流程重建依赖。补一个既有依赖可跑、候选直接 `npm install` 被预期拒绝的用例，避免误判为普通测试失败。 |
| **J-P2-5** | P2 | **部分违规日志没有进入 PASS 条件。**把 `piLogHit`、`defLogHit` 纳入断言或明确标注平台降级原因；`V10-4` 应先证明本轮日志查询确有覆盖目标 PID，再接受“零功能性拒绝”，否则空日志也会通过（`probe-qoder.js:505-529`、`:765-792`）。 |
| **J-P3-1** | P3 | **少量负例错误类型过宽或缺宿主基线。**Layer 1 只要求非零（`:550-557`），NET-5/TR rawDNS 只要求任意失败，X9-2 没有宿主 `/dev/fd` 成功基线。分别改查 EPERM/预期 sandbox 错误，并补宿主基线；53 个汇总项中聚合了更多子攻击，报告时应同时给子项数，避免把聚合数误当攻击覆盖数。 |

## 6. 实际读取与执行记录

实际读取的项目文件仅为：

1. `tasks/BOARD.md`（本行任务、依赖与状态）；
2. `docs/review-r9-f.md` 中任务指定条目与 §5；
3. `docs/handoff-r9-g.md`；
4. `scripts/sandbox/qoder-product.sb`；
5. `scripts/sandbox/test-runner.sb`；
6. `scripts/sandbox/gen-profile.js`；
7. `scripts/sandbox/probe-qoder.js`。

另读取过一次待新增交付路径 `docs/review-r9-j.md`，工具确认文件尚不存在。未读 `tasks/BOARD-archive.md`、`.env`、登录凭证或其他项目文件；探针脚本按其既有实现读取运行所需文件，本行没有另开范围外文件。

实际执行的 shell 命令只有：

```text
node scripts/sandbox/probe-qoder.js    # 第一次：exit 1，probe-qoder.js:674 Unexpected end of JSON input
node scripts/sandbox/probe-qoder.js    # 第二次：exit 1，同一位置同一错误
```

除新增本交付文件和把任务板 R9-J 状态改为“待验收”外，未修改任何文件。
