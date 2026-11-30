# R11-I4FR 复核报告

## 起因

R11-I4R 通过独立探针复现了批准时沿用旧基线、选角和实装证据同时缺失仍放行、同家族工具错配、自有 `toolId: undefined` 当作缺省、认领串用、严格批量丢失凭证六条问题。R11-I4F 补了这些闸门，本次复核实际批准路径、专项与集成，并对照上一轮留下的三条变异漏网点。

## 改了什么

- `docs/review-r11-i4f.md` 记录复核结论、探针、测试和独立变异计数。
- `tasks/BOARD.md` 只更新 R11-I4FR 的状态为「待验收」。正式源码和原测试保持原样，探针与变异放在 `/tmp`。

## 结论

**R11-I4F 建议退修。** 五项完整测试均达到基线。选角侧仍可把显式无效的 `toolId` 归一成缺省并取得认领。宿主也能把已准入的复核工具当作写手发认领。原专项对包装器请求模型覆盖传输模型的变异仍有漏口。

### P2-1 选角侧的自有 `toolId: undefined` 仍可批准

`project/role-run.js:1611–1645` 先分别复验两侧，再绑定。实装侧在 `project/role-host-evidence.js:636–638` 调 `readOptionalToolId` 拒绝显式无效值。选角侧在 `project/role-tests.js:1205,1231` 将显式值和缺省都写成 `null`，随后的绑定仅在工具名非空时比较 ID（`project/role-host-evidence.js:479–496`）。

`probe-vendor-field.js` 让实装侧保留有效工具，只在宿主选角侧写入自有 `toolId: undefined`。控制器成功出卡并批准，返回非空 `claimId`。两条对照均符合预期，选角真正缺字段可以批准，实装侧显式 `undefined` 被拒。计数 **2/1**。建议在选角规范化前校验原始字段，并补一条覆盖完整批准路径的回归。

### P2-2 宿主能把复核工具作为写手批准

`project/run.js:3194–3208` 读取成员描述和真实工具目录。`project/role-host-evidence.js:1170–1208` 只按工具 ID 和家族取交集、排序，再按位置填写手、测试员、复核员，描述仅用于计数（`:1211`）。目录本身区分 `sandbox-writer:` 和 `cli-reviewer:`（`workers/index.js:637–662`）。

`probe-role-capability.js` 在真实项目管理器入口只登记目录里的 Kiro、CodeBuddy、智谱三件 CLI 复核工具。宿主选择 `cli-reviewer:kiro` 作写手且批准发认领。计数 **0/1**。应在宿主出卡前校验工具可执行对应角色，再按家族做异厂校验，避免 I5A 接到无法派发的写手。

## 已核实的闸门

| 检查 | 实证 |
|---|---|
| 出卡后修改基线 | `project/run.js:3137–3146` 的缓存键使用文件内容树哈希。管理器探针和 Electron G2 6d 验到 `PROPOSAL_EVIDENCE_CHANGED` 且无新认领。6d 另验证恢复原字节后同卡可批。 |
| 两组指纹必填 | `project/role-run.js:2254–2277` 检查卡面和复算的四个指纹位。控制器在两侧均为 `null` 时返回 `SELECTION_ADAPTER_UNBOUND` 且无认领。 |
| 同家族工具错配 | `project/role-host-evidence.js:479–487` 拒绝同家族 tool-A 对 tool-B。`test/r11-role-run.js:3942` 覆盖选角规范化后走控制器的错配。 |
| 认领派发作用域 | `project/role-run.js:1901–1918` 在状态推进前比较调用给出的计划和修订。专项分别用正确认领号配错计划与错修订，均拒绝，之后正确参数仍可派发。 |
| 传输回显 | `project/role-host-evidence.js:817–827,980–996` 默认严格，单项从宿主凭证读取，批量逐项核验。两张真凭证批量通过，正文自报拒绝。独立探针确认 `project/role-execution.js:93` 的包装器原样保留传输实际模型。 |
| 第二窗读到 aborted | `test/r11-role-integration.js:2223–2260` 持有真实项目锁，把同键记录置为 aborted。第二窗报 `PROJECT_LOCKED`、无回执、文件字节不变。 |

用 `diff -u` 对比 I4R 留下的源码副本。G2 只补了准入夹具和 6d，旧预算断言和 6c 双窗断言保留。生产批准 IPC 仍从 `main.js:1482–1495` 到 `project/run.js:10505` 的认领入口。正式源码中的 `runRoleSplitExecution`、`createExecutionEchoInvoker` 和 `verifyActualEchoBatch` 仍只有定义与导出，生产执行接线由 I5A/I5B 承接。

## 实跑计数

使用 Node 24.22.1、npm 11.19.1。默认沙盒中 role-run 的两条既有进程探活用例失败，单测监听回环端口得到 `EPERM`，Electron 启动收到 `SIGABRT`。获准在不含真实 `.env` 和工作仓库 Git 元数据的同一临时副本中重跑下表，五条完整测试命令依次执行，保留原入口和默认跳过条件。未执行工作仓库 Git 命令。

| 命令或探针 | 通过 / 失败 / 跳过 |
|---|---:|
| `node probe.js`（I4R 原件） | 0 / 1 / 0 |
| `node probe-current.js`（更新夹具，保留八条判据） | 8 / 0 / 0 |
| `node observability.js`（I4R 原件） | 3 / 0 / 0 |
| `node probe-vendor-field.js` | 2 / 1 / 0 |
| `node probe-role-capability.js` | 0 / 1 / 0 |
| `node test/r11-role-run.js` | 75 / 0 / 0 |
| `node test/r11-role-host-evidence.js` | 26 / 0 / 0 |
| `node test/r11-role-integration.js` | 71 / 0 / 0 |
| `npm test` | 845 / 0 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 46 / 0 / 7 |

旧 `probe.js` 仅登记一个占位 CLI，现宿主在第一张卡就返回 `CLASSIFICATION_INCOMPLETE / EVIDENCE_UNAVAILABLE`。适配版从真实目录登记三家工具，用两组合法证据铺好基线漂移、派发与回显用例，并把两组同时为空的测试移到控制器入口，以实际到达批准闸门。原件及其失败日志保留。

## 独立变异

在 `/tmp/r11-i4fr.W1p2Ry` 自编并执行 `mutate.py`。每条变异从原样源码另做副本、确认仅替换一处、通过 `node --check` 后执行原专项或独立探针，日志置于 `mutants/`。下表数字为通过 / 失败。

| 单点变异 | 原专项 | 独立探针 |
|---|---|---|
| 去掉宿主缓存键中的基线树哈希 | — | probe-current 7/1 |
| 恢复「卡面和复算四个指纹全空」时放行 | role-run 73/2 | probe-current 7/1 |
| 跳过同家族的工具 ID 比对 | role-host-evidence 26/0、role-run 73/2 | probe-current 7/1 |
| 将自有 `toolId: undefined` 当作键缺省 | role-host-evidence 25/1 | probe-current 7/1 |
| 命中认领后忽略调用的 planId | role-run 73/2 | — |
| 命中认领后忽略调用的 revision | role-run 73/2 | — |
| 批量只读顶层凭证 | role-host-evidence 25/1 | probe-current 7/1 |
| 把单验默认改回允许正文回显 | role-host-evidence 25/1 | — |
| 跳过独立选角指纹比较 | role-run 75/0 | observability 2/1 |
| 跳过独立实装指纹比较 | role-run 74/1 | observability 2/1 |
| 包装器用请求模型覆盖实际传输模型 | role-run 75/0 | observability 2/1 |
| 第二窗把 aborted 也当作成功回读 | role-integration 70/1 | — |

**12 条变异均被检出。** 原专项检出 9 条。基线缓存用独立管理器探针检出，未对该变异单独跑 Electron。I4R 遗留的三条中，实装指纹的漏口已补齐，独立选角指纹和包装器各仍漏一条。专项内 M29 验证选角规范化保留工具名，M31 在 `verifyActualEcho` 层直接造凭证（`test/r11-role-run.js:4247–4276,4318–4347`）。建议加入两个原入口回归，分别在绑定关系相同的情况下只改变选角外壳，以及让包装器收到与请求不同的传输模型。
