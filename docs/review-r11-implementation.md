# R11-H 全链验收记录

复核日期 2026-11-29（Asia/Shanghai）。本轮只读复核，真实模型调用 **0**。结论为 **分工控制面和模块通过离线验证，生产全链未通过验收，暂不登记生产准入**。全量单测受本行的 Git 禁令阻断。分工卡批准后没有生产执行入口，合并 IPC 也只在测试模式接收执行器。下列证据可用于复验各模块及控制面。

## 1. 实跑计数

在排除 `.git` 和 `.env` 的 `/tmp/r11-h.dyP3yt9z/repo` 整仓副本中串行运行。进程使用清洁环境与临时 HOME，调用前均执行 `env -u ELECTRON_RUN_AS_NODE`。集成沿用本地假 HTTP 服务、假 CLI 和原有离线配置，七个真实 CLI/API 分支按套件既有默认值跳过。未改动测试或测试选择。

| 命令 | 退出码 | 本轮计数 |
|---|---:|---|
| `npm test` | — | 未启动。基线 785 是任务板数字 |
| `npm run test:integration` | 0 | 46 passed, 0 failed, 7 skipped |
| `node test/r11-role-dependencies.js` | 0 | 15 passed, 0 failed |
| `node test/r11-role-plan.js` | 0 | 12 passed, 0 failed |
| `node test/r11-role-scope.js` | 0 | 18 passed, 0 failed |
| `node test/r11-role-tests.js` | 0 | 26 passed, 0 failed |
| `node test/r11-role-recovery.js` | 0 | 14 passed, 0 failed |
| `node test/r11-role-integration.js` | 0 | 55 passed, 0 failed |
| `node test/r11-role-run.js` | 0 | 31 passed, 0 failed |
| 七个专项合计 | | **171 passed, 0 failed** |

- `test/unit.js:1020` 启动 `runProjectTestsSuite`。`test/project.js:63` 通过 `execFileSync('git', …)` 调用 Git，夹具在 `:164`、`:265–278` 和 `:1170–1173` 执行 `init`、`add`、`commit` 或 `rev-parse`。`test/r9-isolation.js:10–14,58–69` 还会启动同一入口。因本行同时禁止发起 Git、拦截 Git 和屏蔽测试，本轮未取得全量单测计数。
- 最初的默认沙盒中 Electron 启动退出 1（SIGABRT），`sandbox-exec` 探针报 `Operation not permitted`，`role-run` 的进程探活相关用例得到 29/2。经授权在同一隔离副本中重跑，真实沙盒探针退出 0，集成和全部专项得到表中计数。
- 日志为 `/tmp/r11-h.dyP3yt9z/logs/electron-integration.log` 和 `/tmp/r11-h.dyP3yt9z/logs/r11-*.log`。C1 仅记录实跑计数和本人变异结果，异厂复核沿用 C1R、BR。

## 2. 承诺逐项核对

| 项目 | 代码位置与实测证据 | 结论 |
|---|---|---|
| B 项目分级与直通 | `project/role-plan.js:776,1133–1225` 消费 C1 图、测试指纹、归属和风险证据。阈值为 ≥3 模块、≥12 写路径、≥2 跨模块接口，另检查接口不兼容、迁移、权限和证据未知。直通共同门槛为恰 1 任务、1 个有非空文本且被引用的验收 ID、1 模块、1 写手及明确的图、范围、适配器、测试指纹。然后才分既有单文件修复和最多 3 个生产文件的纯 CLI。专项覆盖正反例。 | 模块通过。桌面提案允许省略分类证据或直接携带 tier，且没有直通路由，见 P2-2。 |
| C1 冻结后重算依赖 | `project/role-dependencies.js:394,519–548,565,603` 建图、查正反向传递边、规范化契约并判冲突。`project/role-run.js:521,621,1662` 提供排波、冻结新增边重排及与复算一致的差额卡。专项覆盖多跳、动态或越界不透明边和冻结新增边。 | 实跑计数见上，宿主自动衔接见 P2-1。 |
| C2 私有副本与写前拦截 | `project/role-scope.js:180,462,544–559,646–658,1016` 查精确归属、实际差异和租约，测试保护与移动两端均复算。`workers/file-server.js:110–131,140–159,197–205` 先验写权限、租约、阶段和哈希，`project/role-run.js:418,463` 给出准入后的工具入口与否决候选入口。专项覆盖空授权、哈希、代次、租约、消费与越界。真沙盒夹具中向真实目录写入被系统拒绝，私有副本内改测试被复算拒绝，真实树散列保持。 | 模块通过，生产调度未组装两层，见 P2-1。 |
| D 盲测与测试保护 | `project/role-tests.js:209,325,500,699,928` 生成仅含契约等公开信息的接口包，空工具、空历史与私有会话，源码提交和冻结按公开入口、接口桩与框架白名单重验。`workers/role-test-adapter.js:73,227,393` 复验入口并暂存。`project/role-scope.js:544–556` 保护测试文件，`project/role-run.js:731–895` 输出测试归属。D 专项及真实沙盒夹具通过。 | 模块通过，生产调度未接；动态读取残留见第 5 节。 |
| E 四类失败归因与动作 | `project/role-recovery.js:165,292,359,613,1056–1305,1331` 先查硬阻断和宿主证据。限频等待已知恢复或跳过耗尽渠道，未核实则暂停；环境故障先修临时环境，工具和沙盒正常才可换卡内同工具合格模型；任务过大据稳定验收 ID、归属与依赖拆项，扩权须补卡；能力弱须同合同可复现失败或异厂复核证据，只能在预算内换卡内同价位非付费异厂成员。证据缺失、冲突、未知结算或缺测试归属时暂停。专项逐类通过，`project/role-run.js:898` 有 D→E 适配入口。 | 策略模块通过，生产运行未调用该入口，见 P2-1。 |
| F 同树和只发布一次 | `project/role-integration.js:624,801,1667–1802` 核候选、同树证据及单绑定锁。`project/role-run.js:916,1049,1132,1902` 核步数、回执、敏感操作，再调用 `publishOnce`。集成确认双窗并发只调用一次 apply 并得到同一回执，跨树专项拒绝旧树绿灯。 | 测试注入路径通过，生产合并执行器未接，见 P2-1。 |
| F/G 重启与锁 | `project/role-run.js:195,225–265,315–414` 每绑定一份 journal、一把锁，检查 PID 和带时区的启动时刻，探活不确定保留 `RESUME_REQUIRED`，确认死进程后记回收并先续撤。`project/role-integration.js:1189–1258,1490,1792` 核实际写入，外部编辑锁定且不覆盖，解锁在同一把锁内。专项覆盖真实进程、PID/日期歧义、部分写入、外部编辑和重放；集成验证锁码不自动重试与老板必填理由。 | 模块与显式恢复入口可测，生产启动自动恢复和快照接线见 P2-3。 |
| 日志格式版本 | `project/role-integration.js:34,990–1038,1322,1445,1718` 写 `journalFormatVersion=2`，缺失或未知格式的有效日志记录使整绑定返回 `JOURNAL_VERSION_UNSUPPORTED`。FG 旧格式实日志与正交混入用例均得到 `applyCalls=0`，拒绝时日志字节不变。 | 通过。 |
| 三类角色两两异厂 | `project/role-tests.js:1110–1285` 用登记家族校验实现、测试和复核三侧及贡献者，拒同厂、冒充和未知家族。D 专项确实拒同厂复核。 | 选择器通过；产线按实际回显二次复验未接，提案的证据来源见 P2-2。 |
| independent 拒派 | `project/member-dispatch.js:20–26` 返回 `MODE_FORBIDS_ROLE_SPLIT`，`project/role-run.js:1520,1582,1909` 在分工提案、计划批准、合并批准前调用；G 专项核对 auto/group 可用、independent 拒派及无卡零执行。 | 通过。 |
| 生产准入默认关 | `project/role-admission.js:14–15,48,158–227,424–464,485` 清单为空，持久启用记录、归档内容及已批准散列、适配器版本/能力/指纹均复验，renderer 无权写。`main.js:1598,1646–1649` 的按群启用及准入配置只在测试模式喂入；`project/run.js:3125–3138` 的备用注入也有测试判定。真实双窗集成验证默认关、伪造字段拒绝以及版本和报告失配拒派。 | 通过。生产仍关闭。 |

### P 级发现

P0、P1 未发现当前接线下能触发的安全失效。下列 P2 是准入和执行接线的缺口，在批准启用前需补齐。

- **P2-1 · 卡批准没有启动 R11 生产执行。** `project/role-run.js:1648–1660` 保存批准状态后即返回，`project/run.js:10378–10387` 只暴露控制器转发。源码调用方核对显示 C2 写手入口、冻结复算、C1 重排、盲测、D→E 和同树发布证据的组合调用只在专项或验收夹具中出现。`main.js:1520–1536` 在非测试模式传入空 apply，控制器在 `project/role-run.js:1939–1948` 拒绝首次发布（`APPLY_REQUIRED`）。因此独立模块和 UI 通过不能作为生产启用证据。
- **P2-2 · 分级和异厂尚未成为可信派工前置条件。** `main.js:1462–1476` 可接收渲染端的 tier、分类输入与厂商选择输入。控制器在 `project/role-run.js:1531–1544,1560` 只在相应载荷存在时调用验证器，缺失分类时使用传入 tier。分级结论的 `dispatchAllowed` 也未成为批准条件。两窗夹具中省略两类载荷仍可出卡、点批。当前只能改变卡或卡状态。接通执行前应以可信基线和实装厂商资料生成证据并在实际回显后重验。
- **P2-3 · 重启续撤模块有入口，但没有生产自动启动与基线快照交接。** 目前入口是 `main.js:1556–1564` 的显式 IPC。`project/role-run.js:2071–2086` 固定传入 `baselineSnapshot:null`。若日志确认已修改或删除既有文件，`project/role-integration.js:1232–1245` 会进入回滚，而 `project/snapshot.js:1347–1351` 缺快照时无法取回原字节。F 专项使用可信基线证明续撤能力，不能替代自动恢复和真实快照接线验证。

## 3. 本人实做变异

每次在排除 `.git` 和 `.env` 的同一整仓副本中应用一条源码改动，串行运行原专项，随后逐字节还原改动。变异脚本为 `/tmp/r11-h.dyP3yt9z/mutate.py`，日志为同目录下 `logs/mut-{B,C1,C2,D,E,F,G}.log`。以下计数为本轮子进程输出。

| 行 | 单条源码变异 | 退出码 | 通过 / 失败 | 抓到的断言 |
|---|---|---:|---:|---|
| B | `role-plan.js` 将既有单文件直通的 1 路径条件改成 0 | 1 | 10 / 2 | 既有单文件修复直通及契约变更回归 |
| C1 | `role-dependencies.js` 可达查询只处理输入根，队列发现的新节点不再访问 | 1 | 9 / 6 | CJS 多跳、正反向查询、共享依赖冲突和冻结新增边 |
| C2 | `role-scope.js` 实际差异遇未登记路径时略过 `OUT_OF_SCOPE_PATH` | 1 | 17 / 1 | 越界候选应作废、真实目录零发布的专项用例 |
| D | `role-tests.js` 两两异厂循环排除复核侧 | 1 | 25 / 1 | `reviewerSame` 应返回 `SAME_VENDOR` |
| E | `role-recovery.js` 硬阻断忽略 `sandboxViolation` | 1 | 13 / 1 | 沙盒阻断须先于限频恢复 |
| F | `test-runner.js` 只比测试前后散列，不再和批准冻结树比较 | 1 | 53 / 2 | 同树发布闸门与未变异实现自检均拒旧树绿灯 |
| G | `role-run.js` IPC 白名单额外放行 `roleSplitEnabled` | 1 | 30 / 1 | 伪造准入字段应返回 `FORBIDDEN_PAYLOAD_FIELD` |

B 另试过仅以首个任务代替单任务提取，输出 12/0。同一组合法条件还有其他门槛，该变异在现有夹具上未被杀死，不计入七条。

## 4. 隔离 Electron 真沙盒探针

单独编写的验收脚本 `/tmp/r11-h.dyP3yt9z/e2e.cjs` 启动真实 Electron、`main.js` 和原有两个窗口。使用独立临时项目、Electron 数据目录和合成准入。脚本及日志仅留在 `/tmp`。

1. 通过负责人窗 IPC 出两模块卡。先在负责人窗点批准，重新提案后在成员窗点批准。两个按钮均通过尺寸和命中校验，均由 `sendInputEvent` 实际点击，卡面回传 `maxCalls=9`。
2. 两个假写手分别在私有副本被 `/usr/bin/sandbox-exec` 启动。一次额外越界尝试在私有副本里改了既有测试，C2 返回 `SCOPE_VIOLATION` 并判整轮终止，真实项目散列未变。尝试越出沙盒向合成真实目录写文件由系统以 `EPERM` 拒绝。夹具丢弃该候选，另从原基线开始。随后 `src/a.js`、`src/b.js` 两个合规候选复算通过。
3. 夹具将合规文件放到临时合成目录，再调用 `runBlindTesterPhase`。假测试员仅收到接口载荷，工具及历史为空，序列化请求中无私有实现标记或真实项目路径。宿主实写并重验测试文件及接口清单，`runProjectTests` 强制实际隔离，用一个本地命令执行验收测试，退出 0。宿主实算测试前后、合成目录的散列一致，`verifyReleaseEvidence` 核对通过，复核证据由夹具提供。
4. 把最终散列、文件清单和证据挂上合并卡。批准前目录仍是原散列、`applyCalls=0`。负责人窗可见按钮经 `sendInputEvent` 批准，测试注入的 apply 将清单四个文件写到临时项目并复核最终整树。成员窗经同一 IPC 重放返回 `duplicate:true` 和相同回执，`applyCalls=1`。真实协调器日志只有 `applying` → `completed`，格式版本均为 2。

最终退出 0，假写手 3 次（含被拒候选）、假测试员 1 次、真实模型 0 次、主进程 fetch 尝试 0 次。日志 `/tmp/r11-h.dyP3yt9z/logs/e2e-final.log`。基线散列 `1330ed70f3f08285bee8c2b4673750e29c1bcf52ebe298fe7069e76f6f9224a1`，冻结与发布最终散列 `ce3c5306d68c0717a5ec1f8b85274bcbd54a0c95d57a980a649a28fd17291afd`。

夹具接续了计划批准后的写手启动、候选组装和盲测，提供了合并暂存所需的证据及发布执行器。F 的租约消费和生产发布/续撤接口由专项单独覆盖，夹具的写入回调仅验证控制面、整树和协调器单次执行。调试时先补齐两窗初始化所需的本地合成提供商，再修正夹具合并清单遗漏的 `test-support/entries.json`。遗漏时整树校验确实失败，临时日志为 `aborted`，最终用新临时项目复跑。上述证据不能用于确认真实厂商回显或实际模型服务隔离。

## 5. 已知残留

| 项目 | 核对结果 |
|---|---|
| GF4R P2 首次审批与迟到回放批准项类型不一致 | `project/role-run.js:1049–1078,1082–1088,1860–1887,1950–1962`。首次将原数组交给字符串键校验，迟到回放会把对象 ID 或 path 转成键。差异仍在。首次成功结案需合并 apply，当前生产执行器未接。 |
| GF4R P3 并发重复响应覆盖结案审计 | `project/role-run.js:1974–2007`。重复成功也覆盖 `lastPublishState`，首个请求结案后第二个请求可写 `settled:false`。已有回执和单次写入仍有效。该并发结案依赖当前只在测试模式注入的合并执行器。 |
| 测试运行期动态读取实现 | `project/role-tests.js:38–45,500` 静态拒绝直接引入文件系统模块，`project/test-runner.js:357–376,683–724` 在沙盒内允许读取整棵冻结测试副本。R11 生成的测试在当前接线只能由测试或验收夹具启动。通用测试运行器的副本读权限也服务现有项目测试，限制只适用于核对 R11 盲测接线。 |
| 旧锁未标时区只保留 | `project/role-run.js:225–265,337–351`。未标时区时探活返回 uncertain，保留锁并报 `RESUME_REQUIRED`。该分支就在恢复实现中，不是测试专用分支。当前无 R11 生产发布锁，专项以合成旧锁复验。 |
| 批准回传 `maxCalls` 必填 | `index.html:3792`、`leader.html:3205` 真实 UI 均回传卡面值，`main.js:1493` 透传，`project/role-run.js:1633–1646` 缺失、非整数或不一致返回 `BUDGET_MISMATCH`。这是两窗实际通路上的宿主约束，目前随 R11 默认关闭，非测试专用。两窗真实按钮已实测。 |

## 6. 实现指纹与准入版本

- 命令行 Node 为 `24.22.1`，实际 Electron 为 `45.3.2`，其进程内 Node 为 `24.22.2`。系统沙盒执行器为 `/usr/bin/sandbox-exec`。
- `roleSplitEnabled` 和适配器注册表均用 `schemaVersion: 1`，实现为 `implVersion: r11-role-split-v1`。由受信宿主将经 Muse 审批的归档报告 SHA-256 同时与生产清单 `approvedReportSha256` 和持久记录 `acceptanceReportSha256` 对齐，并登记实装适配器的工具 ID、版本、能力及验收指纹。能力枚举为 `cli_freeze_recompute`、`file_tool_prewrite_gate`、`tester_text_channel`。发布日志格式版本为 2。
- 本次隔离工具 `r11-h-fake` 版本 `1`，声明 `cli_freeze_recompute`、`tester_text_channel`。合成适配器指纹为 `b28cb3b56ebd5120b4b954de575aab3f8d86b3025463a9e4e5bee1816334ed08`，仅用于夹具。探针脚本 SHA-256 为 `086742721693b7bc9800967839a4dfe27f4755aea10d0fe5d973ec61e7291ce7`，最终运行日志 SHA-256 为 `60fab200b73c421e06b29e551f04a923dbf4bb43c644b16c634416dbd79d9f2b`。生产适配器未登记。
- 以下 SHA-256 取自工作区实现原件。逐字节复核这些文件和变异涉及的额外文件均与还原后的临时副本一致。

```text
766ae6232c762690739ad13d1e12ad4d8d2ba6dd0cdf215450a27a2bed7c5b2a  project/role-admission.js
e0a4a198c64b266871fc6406e40626ee6da986df66f6ee0b7385acf00733b33a  project/role-dependencies.js
a4e7ffe0806c30e21af0db34e15ad6a9ad095ffd91e1ba9317535031aaa9ef48  project/role-integration.js
1e4e0f767ff5e9693650b9e40907be8478dd1ff52ce86111f5930b4d1e3adfe8  project/role-plan.js
caf4b30f077c6f426dbc8b229cca7021f86191c6f2686c9ebd219191fef0ddfc  project/role-proc-time.js
6bb82deb888044d4e714aa3d760ef88c0b8cfced6003c024337c241b4c5e304b  project/role-recovery.js
e4ff675defe52b2ddcede68a8670d6c8358a520b2e72b7d0ac9cfbc130aa52d7  project/role-run.js
ba84616e88f46f98233f954f507367c99504e907b59fefb8018dbf57fd43f533  project/role-scope.js
2e8723ab32ed0ed077ba9fab05b79a28d888b8d90431759b702d1240e4fd8031  project/role-tests.js
2abc060dda21c99c77ca7671d94ca21e3a205c5c08d4143cd71ee12a0caec807  main.js
215bab1106dec910e0bb75abb29371a170726047218bc44cd9227ac3512c587a  project/run.js
7767bd4a95c72df6f1725ac5bb74be16453bd24cccd3a14d97d0a9c02b899048  index.html
ae699f40525dc48f85a8708238f235ef3bce3fdd2cb860360bc32d1a9f19883e  leader.html
```
