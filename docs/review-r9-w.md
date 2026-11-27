# R9-W5 一期接线独立复核

执行者：WorkBuddy · Kimi-K3.1-Pro　日期：2026-11-26  
复核性质：只读、异厂复核；R9-W1/W4 写手为 Gemini，R9-W2/W3 写手为 DeepSeek。本行未改产品代码、测试、沙盒或界面。

## 起因

R9-W1–W4 已把 Qoder 沙盒启动器、冻结暂存、测试/发布闸门、Fake-IP 一次性信任及项目模式串成一期链路，R9-W4 自报接线测试 8/8。上述模块分别由不同写手完成，接线后的参数契约、七步顺序、异厂复核和安全发布不能仅凭各模块自己的测试认定有效，因此由 R9-W5 对照 R9-F、R9-J 的接线必须项做一次独立复核，并检查新的逃逸与假绿。

## 改了什么

只新增本报告 `docs/review-r9-w.md`。未修改任何代码、测试、profile、界面或 `tasks/BOARD.md`。沿用本轮已经完成的四条测试结果，没有重跑测试，也没有运行任务板禁止的沙盒探针。

## 查了什么

- 通读 R9-W1–W4 四份交付，并对照 `docs/review-r9-f.md`、`docs/review-r9-j.md` 的接线前 P0/P1 条目逐项检查实现。
- 重点检查 `workers/qoder-writer.js` 的基线命令展开、冻结 diff、TUN 信任落盘和发布复验；检查 `project/run.js` 的七步管道、确认审批和异厂判定。
- 同时核对启动器、候选闸门、TUN 模块、worker registry、主进程 IPC、确认卡及相关测试；查看 `test-runner.sb`、`qoder-product.sb`、`gen-profile.js` 的必要边界。
- 未读 `.env`、登录凭证或凭证文件，未联网、未安装包、未做真实模型调用。

实际执行的 shell 命令只有任务板允许的四条，各一次：

| 命令 | 本轮实际结果 | 解释 |
|---|---:|---|
| `node test/r9-launcher.js` | **9 passed / 0 failed** | 与 W1/W4 交付一致。 |
| `node test/r9-gate.js` | **21 passed / 2 failed** | 失败处出现 WorkBuddy 外层嵌套 Seatbelt 的 `sandbox_apply` / `forbidden-sandbox-reinit`、exit 71；不能把这两个失败直接判成产品回归，也不能把本行写成全绿。 |
| `node test/r9-tun.js` | **27 passed / 0 failed** | 与 W3/W4 交付一致。 |
| `node test/r9-wiring.js` | **5 passed / 3 failed** | 失败处同样伴随嵌套沙盒错误，不能据此断言普通功能回归；但失败详情同时暴露了 W-P0-1 的空复核 diff，和静态代码链一致。 |

未运行 `node scripts/sandbox/probe-qoder.js`、`npm test` 或集成测试：本行明确禁止探针，且只允许上述四条命令。下文“已做”表示代码接线已经存在；涉及真实 Qoder、新 profile 或真实网络的项目仍明确留给 R9-W6，不冒充本轮真机结论。

## 0. 总结论

**R9-W5 不通过，当前不应进入 R9-W6 真机验收。**

1. **W-P0-1：异厂复核实际收到空 diff，却仍可通过并发布。** `run.js` 传参名是 `diffList`，构造函数读取的是 `gateDiff.files`。这使“异厂复核”在一期实验路径上失去候选内容输入，是确定的假绿，不是理论风险。
2. **W-P1-1：凭证扫描对 2–8MB 文件及被判为二进制的文件静默跳过，却仍可能放行。** 可把令牌放在 2MB 之后绕过 F-P1-5 的发布前扫描。
3. 其余核心接线大体存在：基线命令展开没有读候选 scripts；启动器目录/权限参数/资源限制/冻结与孤儿检查已落地；TUN 授权有实时评估、原生确认、独立 `0600` 文件及撤销清文件；七步编排、异厂过滤、确认卡和残余风险文案均已接入。
4. 本轮四条测试合计 **62 通过、5 失败**（四个脚本分别计数），其中 5 个失败均受嵌套沙盒干扰。真正阻塞验收的是上述两条静态证据完整、且第一条已被测试详情旁证的代码缺陷，而不是把环境失败误当产品失败。

## 1. 对照 R9-F / R9-J 接线必须项逐条判定

| 条目 | 判定 | 证据与剩余边界 |
|---|---|---|
| **F-P0-1 A+B：沙盒内测试、基线命令、可执行配置审批、宿主不跑候选 git** | **已做（A+B 本身）** | `candidate-gate.js:632-760` 只经 `test-runner.sb` 启动测试；`qoder-writer.js:153-366` 只从基线 `package.json` 展开，`388-481` 将静态比对与合成基线计划分开；可执行配置分类见 `candidate-gate.js:120-167`、审批标记见 `:936-947`；diff 为纯 Node 树比对。新发现的复核空 diff 另列 W-P0-1，不把 F-P0-1 的测试隔离成果抹掉。 |
| **F-P1-1：大小写、NFC/NFD、硬链接及父目录改名边界** | **已做（代码层）** | 发布闸门归一化见 `candidate-gate.js:94-114`，受保护匹配见 `:178-214`，硬链接见 `:294-299`；冻结再次拒符号链接/硬链接见 `launcher.js:743-827`。沙盒 profile 的大小写写法和 `node_modules` 防改名已在 W1 前落地。 |
| **F-P1-2：PROJECT_DIR 受保护段与可信副本根** | **已做** | `gen-profile.js:262-345` 强制 `appDataRoot`/`copiesRoot` 下的可信叶子副本根并校验路径层级；`launcher.js:1313-1323`、`:1355-1365` 在 probe/launch 前复验。 |
| **F-P1-3：删除 Desktop 写死、动态生成真实祖先路径** | **已做（代码）；真机待 W6** | `gen-profile.js` 的 profile 生成入口在 `:453-513`，启动器复用生成结果；W4 的实际目录布局在 `qoder-writer.js:672-687`。本轮不运行探针或真实 Qoder，不能宣称新路径下真机已经通过。 |
| **F-P1-4：产品代理、认证、Fake-IP 信任与联合验证** | **部分（接线完成，真机未完成）** | 启动器强制 `requireAuth:true` 见 `launcher.js:1120-1136`、`:1186-1195`；每次启动前重新 `evaluate()` 见 `qoder-writer.js:1170-1190`。新 `qoder-product.sb` + 产品代理 + 真 Qoder 的 V11 仍是 W6 项，不能提前关闭真机验证。 |
| **F-P1-5：凭证读取边界与发布前字面量扫描** | **部分，有阻塞缺口** | CLI 权限参数锁死和扫描硬拦截已接；但扫描在 `candidate-gate.js:428-455` 静默跳过大文件/二进制，详见 W-P1-1。 |
| **F-P1-6：停止后冻结、私有只读暂存、之后只读暂存** | **已做（代码层）** | `launcher.js:686-862` 复制、逐文件散列并锁为 `0400/0500`，`:865` 起提供完整性复验；W4 的 gate/diff/publish 均以 `frozen.stagingDir` 为输入，见 `qoder-writer.js:1312-1361`。 |
| **J-P1-1：探针子进程失败不得裸解析、不得中断全局或假 PASS** | **已做（沿用已验收 G2/G3 代码）；本轮不复跑** | W1 交付时探针已扩至 64 项并带隔离/汇总机制；本行遵守规定没有运行探针，所以这里只判接线所依赖的修复已存在，不新增动态通过声明。 |
| **J-P1-2：PROJECT_DIR 必须是 app 创建的副本根，启动前防替换** | **已做** | `gen-profile.js:262-365` 的可信层级与身份复验由 `launcher.js:1313-1323`、`:1355-1365` 实际调用，不再只是探针里的独立校验。 |

汇总：**7 项已做，2 项部分，0 项完全未做。** 两项“部分”中，F-P1-4 的剩余部分是计划内的 W6 真机验证；F-P1-5 则是本轮发现、应在 W6 前修复的实际缺口。

## 2. W1–W4 重点接线复核

### 2.1 基线命令来源：已做，未发现读候选 scripts 的路径

- `readBaselinePackageJson()` 只拼 `baselineDir/package.json`（`qoder-writer.js:153-178`）；`expandBaselineTestCommand()` 的 npm 递归展开、循环、pre/post 钩子、shell/npx 等拒绝逻辑均在 `:198-366`。
- `evaluateFrozenCandidateWithBaseline()` 先对真实基线与冻结候选做静态 diff（`:388-399`），再只从 `rpBaseline` 展开命令（`:401-403`）。需要展开时，合成 `package.json` 只写基线展开结果（`:449-462`），测试的 `candidateDir` 仍是冻结目录（`:469-481`）。
- `runGateTests()` 最终再次从传入的基线计划目录取命令，并把 `NODE_BIN + plan.argv` 交给 `sandbox-exec`（`candidate-gate.js:684-699`）。候选的 `scripts.test` 只参与“可执行配置变更”判断，不成为执行命令。
- 限制仍然存在：只支持单步命令和可安全展开的 `npm test` / `npm run <name>`；其他形式 fail-closed。这是兼容性限制，不是放行漏洞。

### 2.2 七步顺序与异厂判定：顺序已做，复核内容被 W-P0-1 破坏

- 轮前快照在 `run.js:3165-3204`；实验分支从 `:3208` 开始，依次调用写手/冻结、gate、review、publish，对应 `:3248-3256`、`:3303-3313`、`:3386-3426`、`:3527-3537`。
- 凭证等 `blocked` 在 `:3369-3384` 直接中止，位于外部复核之前；测试、复核 verdict、验收项和 `gateRes.releaseAllowed` 在 `:3465-3477` 共同决定是否能发布。
- 写手 family 从 sandbox writer meta 取得（`run.js:694-700`），候选复核员按 family 过滤（`:726-748`）；确认卡的复核员状态也排除 Qoder（`:1568-1570`、`:1616-1624`）。CodeBuddy 还按实际模型厂商判断，未发现把腾讯 CodeBuddy 错当阿里系的代码。
- 但 `buildUnifiedDiffFromFrozen()` 的调用契约错误使上述复核拿到空内容；因此“七步都有函数调用”不能等价为“七步安全语义都成立”。

### 2.3 TUN 信任与落盘：已做，默认拒绝和撤销链存在

- `createTunTrustStore()` 在 `qoder-writer.js:543-660`：写入使用独立临时文件、`O_EXCL|O_NOFOLLOW`、fsync、rename 和 `0600`；加载检查常规文件、UID、严格 `0600` 并再次以 `O_NOFOLLOW` 打开。
- `restoreFromDisk()` 要求字面量 `confirm===true`，并通过 `gate.importTrust()` 对当前网络重新验证；撤销监听会删除落盘文件（`:613-648`）。
- 主进程授权先实时检查 `fake_ip`，再弹宿主原生确认，scope 复验后才以 `confirm:true` 调用授权（`main.js:1412-1448`）。信任文件独立于 `config.json`，路径在 `main.js:427-445`。
- 每次写手启动前重新评估，而不是复用 UI 快照（`qoder-writer.js:1170-1190`）。本轮 `r9-tun` 27/27，wiring 的独立落盘测试也覆盖授权、恢复、0644 拒读和换网删文件。

### 2.4 发布前复验与审批：当前主调用链已做，但接口绑定应加固

- `publishFrozenToBinding()` 先要求 `releaseAllowed===true`，再调用 `verifyFrozenStaging()`、`revalidateBinding()` 和 `verifyWorkingTreeMatchesSnapshot()`（`qoder-writer.js:830-849`）；写入/删除前再次检查受保护路径（`:851-887`）。
- `needs-owner` 必须经过 `candidate_gate_approval`（`run.js:3475-3525`），主进程对该 action 再弹原生确认并复验空间 scope（`main.js:1484-1534`）。拒绝路径不会调用 publish。
- 因而**没有发现当前 UI/run.js 主链可跳过老板确认直接发布的证据**。但发布函数信任调用方传入的 `gateResult.diff`，没有独立证明它与已复验 frozen tree 对应，列为 W-P2-1，而不是把当前内部调用误报成已发生逃逸。

### 2.5 实验开关、确认卡和 R9-I2 约束：已做

- `run.js:1438-1467` 默认关闭，关闭时直接返回禁用 DTO；W4 测试还断言此路径零 TUN 探测、Codex 写手不受影响。
- `leader.html:325-345` 有实验开关、沙盒/网络/TUN 状态与授权按钮；`:936-983` 有候选审批横幅；`:1180-1183` 显示 R9-I2 约束与固定残余风险文案。
- `workers/qoder-writer.js:12-15`、`:79-97` 同时保留“建立前 FIN 视为放弃，只读半关闭客户端不支持”的注释和公开常量。

## 3. 新发现：W6 前必须修

### W-P0-1　冻结 diff 参数名不匹配，异厂复核可对空 diff 给出通过并发布真实改动

**证据链：**

1. `run.js:3386-3392` 调用 `buildUnifiedDiffFromFrozen()` 时传的是 `diffList: gateRes.diff`。
2. 实现 `qoder-writer.js:735-739` 却只读 `gateDiff.files`。由于入参中没有 `gateDiff`，`diffFiles` 恒为 `[]`，最终 `files: []`、summary 为“本轮无文件改动”（`:816-825`）。
3. `run.js:474-476` 把空文件列表转成一块“（本轮无源码改动）”；复核的漏审检查又以这个空列表为分母（`:1070-1077`），所以 `missingCoverage=[]`，只要模型返回 pass 且测试通过，最终 verdict 就能是 pass。
4. 随后同一 `gateRes` 仍含真实 diff，发布函数按 `gateRes.diff` 写真实项目。因此不是“没有改动所以无影响”，而是**真实改动未送审、却被发布**。发布后 `run.js:3548-3551` 又用真实工作树 diff 覆盖记录，进一步掩盖“送审时为空”的事实。
5. 本轮 wiring 失败详情与静态结论一致：假写手实际修改了 `math.js`，送审阶段生成的记录却是“本轮无文件改动”。

**为什么原测试是假绿：** `test/r9-wiring.js:481-600` 的 R9W4-4 只断言 `reviewCalls.length===1`、异厂 provider 和最终发布，没有断言复核 prompt 含有 `math.js`、旧/新代码或 `frozenDiff.files.length===1`。假复核固定在 `:148-168` 返回 pass，即使输入为空也会通过。

**修法：**

- 最小修复是把调用参数改为实现约定的 `gateDiff: gateRes.diff`；更稳妥的是统一参数名为 `diff`，避免同义参数再次漂移。
- 增加 fail-closed 不变量：当 `gateRes.diff.added/modified/deleted` 任一非空而 `frozenDiff.files` 为空时，以 `REVIEW_DIFF_EMPTY_UNEXPECTED` 中止，禁止复核与发布；每个 gate 变更文件必须恰好出现在 frozen diff 中。
- 扩 R9W4-4：直接检查 `roundRecord.diff` 和复核捕获的 user prompt 包含 `math.js` 与 `a + b`；补新增、修改、删除、二进制、真实零改动五类用例。零改动是否允许发布应单独定义，不能和“有 gate diff 但构造结果为空”共用分支。
- 修复后先证明新断言在当前实现上失败，再改实现；无需真实模型，沿用现有假 reviewer 即可。

### W-P1-1　凭证扫描静默漏扫 2–8MB 文本和二进制形态文件，仍可显示“没有发现”并放行

**证据链：**

- 树比对允许常规文件最大 8MB（`candidate-gate.js:29-32`），但凭证扫描上限只有 2MB。
- `findCredentialLeaks()` 在 `:428-437` 对 `meta.size > maxBytes` 直接 `continue`，读取失败也直接跳过；`:439` 对前 4096 字节含 NUL 的文件按二进制跳过。
- 这些“未扫描”不会生成 reason，也不进入 `blockedCodes`（`:949-962`）。最终状态仍可成为 `pass` / `needs-owner`，确认卡甚至显示“候选里没有发现宿主凭证字面量或已知令牌特征”（`:816-824`）。
- 因此一个 2MB+1 字节、仍低于 8MB 的文本文件可以把宿主密钥放在 2MB 之后；它会进入 diff 和发布，却不被扫描。当前 `r9-gate` 没覆盖 `maxScanBytes`、超限尾部令牌、二进制跳过或读取失败的反向用例。

**修法：**

- 对可发布范围内的常规文件做完整扫描；8MB 上限本身已经是资源边界，不应再 silently apply 一个更小的 2MB 边界。需要流式扫描以避免额外内存，并处理跨 chunk 的令牌。
- 对任何无法完成扫描的变更文件返回 `CREDENTIAL_SCAN_INCOMPLETE` 并 `blocked`，包括读取失败、超限、无法安全打开；确认卡只能写“未完成/已拦截”，不能写“没有发现”。
- 明确二进制策略：至少对宿主密钥做 Buffer 字面量扫描；若产品决定二进制不可审，则变更二进制 fail-closed，而不是跳过。
- 新增回归：令牌位于 2MB 之后、文件接近 8MB、NUL 前缀后接令牌、读取失败；分别断言 `blocked`、不送外部复核、不发布、状态与日志无明文。

## 4. 以后修（不替代上述两个阻塞项）

### W-P2-1　发布输入缺少“gate 结果 ↔ frozen treeHash”的密码学/结构化绑定

`publishFrozenToBinding()` 复验的是 `frozen`，实际发布清单却来自另一个可独立传入的 `gateResult.diff`（`qoder-writer.js:830-856`）。当前唯一主链由同一作用域生成二者，未构成 UI 绕过；但接口一旦被复用或未来增加恢复流程，伪造/错配 diff 可造成漏发布或错误发布。

建议发布前由可信基线与 frozen 重新计算变更清单，或要求 gate 结果携带并校验 frozen `treeHash`、基线快照 ID、完整 diff 摘要；老板批准也应绑定同一摘要。增加“releaseAllowed=true 但 diff/treeHash 错配必须拒绝”的测试。

### W-P2-2　树遍历错误只记录、不阻断，独立闸门仍可能产生不完整 diff

`walkTree()` 把目录/文件读取错误、特殊文件写入 `skippedDirs`（`candidate-gate.js:238-318`），`evaluateCandidate()` 没有把这些错误纳入 blocked；`diffTrees()` 还只返回 candidate 的 `skippedDirs`，baseline 的读取失败没有同等进入发布判定（`:337-377`）。

W1 冻结器已拒符号链接、硬链接和特殊文件，所以正常一期主链有上游防线；但闸门自身不应把 I/O 错误当成“无差异”。建议任何非明确 `IGNORED` 的跳过都 fail-closed，并同时报告 baseline/candidate 两侧的扫描完整性。

### W-P3-1　TUN 恢复函数没有生产调用方，重启后落盘记录不会恢复

`restoreTunTrust()` 只在 `qoder-writer.js:1067-1071` 定义并导出；`main.js` 初始化时创建 store，却没有调用恢复流程。结果是重启后默认不信任，安全方向正确，但当前生产接线不会读取已有记录，因此落盘不能提供实际的跨重启恢复。

建议二选一并写清产品语义：要么在老板再次原生确认后调用恢复并重新验证当前网络，要么启动时清理失效旧文件并明确“信任不跨重启”。不要为省事自动免确认导入。

## 5. 给 Muse / 下一行的最短清单

1. **先修 W-P0-1 与 W-P1-1，再做异厂复核；在此之前不要开 R9-W6。**
2. W-P0-1 的验收不能只看“调用了 reviewer”，必须看 reviewer 实际收到了每个真实变更文件；并验证非空 gate diff + 空 review diff 会硬中止。
3. W-P1-1 的验收必须包含 2MB 之后的令牌与不可扫描文件，证明不会发布、不会外送、不会泄露明文。
4. W-P2-1/W-P2-2 可随后一行收紧发布与扫描完整性；W-P3-1 只需明确跨重启语义。
5. 修复后应在无 WorkBuddy 嵌套沙盒的干净终端重跑四个专项，再按任务要求跑全量单测/集成；本轮的 21/23、5/8 不能继承为修复后的全绿证据。
6. R9-W6 仍需独立完成新 profile 下真实 V11、确认卡、凭证/可执行配置拦截、撤销后端口拒绝及令牌刷新 mtime/散列观测；本报告没有代替这些真机项目。

## 6. 实际读取与执行记录

实际读取/检查的项目文件为：

- `tasks/BOARD.md`；
- `docs/review-r9-f.md`、`docs/review-r9-j.md`；
- `docs/handoff-r9-w1.md`、`docs/handoff-r9-w2.md`、`docs/handoff-r9-w3.md`、`docs/handoff-r9-w4.md`；
- `workers/qoder-writer.js`、`workers/index.js`、`workers/sandbox/launcher.js`、`workers/sandbox/tun-detect.js`；
- `project/run.js`、`project/candidate-gate.js`、`project/test-runner.js`、`project/files.js`，以及接线相关的 `project/spaces.js` 片段；
- `main.js`、`leader.html`；
- `scripts/sandbox/gen-profile.js`、`scripts/sandbox/test-runner.sb`、`scripts/sandbox/qoder-product.sb`、`scripts/sandbox/probe-qoder.js` 的相关片段；
- `test/r9-launcher.js`、`test/r9-gate.js`、`test/r9-tun.js`、`test/r9-wiring.js` 及 `test/integration.js` 的 R9-W4 相关片段。

另读取过一次待新增交付路径 `docs/review-r9-w.md`，确认当时文件不存在。未读 `tasks/BOARD-archive.md`、`.env`、登录凭证或其他秘密文件。

实际执行的 shell 命令仅为：

```text
node test/r9-launcher.js    # 9 passed, 0 failed
node test/r9-gate.js        # 21 passed, 2 failed；嵌套沙盒错误
node test/r9-tun.js         # 27 passed, 0 failed
node test/r9-wiring.js      # 5 passed, 3 failed；嵌套沙盒错误，并旁证空复核 diff
```

除新增本报告外未修改任何文件；本行文件范围只允许写本报告，因此没有改看板状态。
