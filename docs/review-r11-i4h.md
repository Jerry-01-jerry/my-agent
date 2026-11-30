# R11-I4HR 复核报告

## 起因

R11-I4GR 在项目管理器复现了未核实的 Copilot 家族和未登记盲测通道的复核工具拿到认领，并发现固定首个写手会误拒可行组合、宿主错误原因在重包时丢失。本次复核 I4H 对四处问题的修复，范围为宿主选角和批准闸门。

## 改了什么

- `docs/review-r11-i4h.md` 记录原探针、补充复现、全量测试和独立变异结果。
- `tasks/BOARD.md` 仅将 R11-I4HR 更新为「待验收」。探针、源码变异副本与原始日志都在 `/tmp/r11-i4hr.u54wM0`。

## 结论

**四项中，Copilot 原用例和贪心误拒已闭合。盲测通道硬闸仍未闭合，机器可读错误保住了底层 code，仍丢失具体 reason。** I5A 已明确承接无通道回退与标记拒出卡。其余依赖未来通道注册或直接注入测试证据的边界，列在报告中供 Muse 并入 I5A。以下项目管理器探针都使用临时准入记录开启默认关闭的功能，走正常的宿主选角、出卡和批准代码。当前 Electron 的准入配置入口仅由测试模式注入（`main.js:1648–1651`）。

### P2-1 未声明盲测通道时仍可出卡并取得认领

原样重跑 `probe-tester-capability.js` 得 **0/1**。只登记 Qoder、Kiro、CodeBuddy，能力均为 `cli_freeze_recompute`，宿主仍把只具 `review` 的 Kiro 放在测试位，并发出 `claimId`。原因是 `project/role-host-evidence.js:1288–1316` 只在必需能力显式要求盲测时拒绝，未声明则回退到复核候选池。`:1375–1376` 返回的 `testerChannelMissing` 在 `project/run.js:3223–3240` 成功分支未进入可信卡证据。批准侧在没有任何通道时也跳过检查（`project/role-host-evidence.js:503–517`）。Electron G2 的准入夹具也只登记这三件角色工具及普通 CLI（`test/integration.js:4427–4431,4499–4505`），因此 46/0/7 同样可与回退共存。该复现已落在 I5A 第 ⑥ 项。

### P2-2 新通道的模型未核实也能批准

沿用项目管理器入口，`probe-approval-boundaries.js` 先验证专用通道登记为 GPT-5/OpenAI 可以出卡和认领。只把通道模型换成 `auto` 后，`resolveModelVendorPolicy('auto', 'openai').vendorKnown` 为 false，但同一入口仍按 OpenAI 出卡并发认领。通道从实装登记取模型、家族或缺省值，未走普通目录的厂商筛选（`project/role-host-evidence.js:1291–1316`）。新增通道接线应以可信模型策略核实家族，再用于批准。

普通目录也尚未全量满足 I4H ①。规范化丢弃 `vendorUncertain`（`project/role-host-evidence.js:394–418`），后续辅助函数虽检查该字段，却没有调用厂商策略（`:138–143,1262–1268`）。补充探针给常规目录第三家写入 `vendorUncertain: true`，选角仍纳入该条目。现有静态目录里的 Copilot 同时标为 `uncertain`，本轮原样探针 **1/0**，它被家族名过滤。自定义条目的复现使用合成目录，交 Muse 随 I5A 的目录与通道接线补齐。

### P3-1 专用错误原因只在直接注入的异常中完整保留

原宿主错误码探针检查顶层码，原样为 **0/1**。I4H 允许嵌套原因，因此另用项目管理器探针按 `causeCode/causeReason` 核对。无写手时返回 `causeCode: 'SELECTION_ROLE_CAPABILITY_MISSING'`，但 `causeReason: null`，没有 `WRITER_TOOL_NOT_WRITABLE`。复算构造器生成了具体原因（`project/role-host-evidence.js:1269–1275`），而 `project/run.js:3223–3227` 只把 `vendor.code` 放入异常；控制器只能转发实际收到的字段（`project/role-run.js:1568–1579`）。原专项 `test/r11-role-run.js:4519` 的替身同时设置 code 与 reason，覆盖了下游处理，未覆盖项目管理器的异常构造。

### P3-2 同 ID 的目录条目与专用通道合并失败

把已有目录 ID `cli-reviewer:kiro` 登记为具备 `tester_text_channel`，并同时登记 Qoder 写手与 CodeBuddy 复核员。项目管理器返回 `INVALID_ADAPTER_EVIDENCE` 和「适配器目录重复登记」。`project/role-host-evidence.js:1372` 直接拼接通道条目，`:406` 拒绝重复 ID。独立通道的新 ID 对照能通过。该复现要求未来以同一 ID 登记两类用途，当前真实目录未接这种通道，交 Muse 随 I5A 核对。

## 已闭合的回归

- 三件真实工具 Qoder、Kiro、Copilot 的原探针确认未核实家族不能补成第三家。厂商注册也已排除 `unknown/uncertain`（`project/role-tests.js:1116–1125`），绑定拒绝同名家族（`project/role-host-evidence.js:527–533`）。
- A/B 可写、A/C 可复核的旧探针原样预期「错误拒绝」，计数 **2/1**。适配版保留同一目录，直接要求写 B、测 A、复 C，计数 **3/0**。组合遍历可跳过不可行的首个写手（`project/role-host-evidence.js:1314–1330`）。
- 已声明通道要求而候选池为空时，构造器拒绝。确有通道时，绑定能拒绝无该登记的测试成员，正反例位于 `test/r11-role-run.js:4456–4496`。无通道时的行为见 P2-1。
- 与 I4GR 快照逐字节对照，`main.js`、`project/role-execution.js`、`index.html`、`leader.html` 和 `test/integration.js` 一致。

## 实跑计数

Node 24.22.1、npm 11.19.1。三个专项、`npm test` 和 Electron 集成在同一无真实 `.env` 和工作仓库 Git 元数据的临时副本串行执行，沿用原测试命令与默认集成跳过项。旧探针原样结果保留；补充探针使用明确区分缺陷和正常路径的断言。

| 测试或探针 | 通过 / 失败 / 跳过 |
|---|---:|
| `probe-uncertain-family.js` 原样 | 1 / 0 / 0 |
| `probe-tester-capability.js` 原样 | 0 / 1 / 0 |
| `probe-host-error-code.js` 原样 | 0 / 1 / 0 |
| `probe-muse.js` 原样 | 2 / 1 / 0 |
| `probe-greedy-current.js` | 3 / 0 / 0 |
| `probe-approval-boundaries.js` | 1 / 4 / 0 |
| `node test/r11-role-run.js` | 83 / 0 / 0 |
| `node test/r11-role-host-evidence.js` | 26 / 0 / 0 |
| `node test/r11-role-integration.js` | 71 / 0 / 0 |
| `npm test` | 853 / 0 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 46 / 0 / 7 |

## 独立变异

在 `/tmp/r11-i4hr.u54wM0` 自编并执行 `mutate-i4hr.py`。每条从原样源码另做副本，核对唯一替换点并通过 `node --check`，再运行原 role-run 专项。下表均为实跑通过 / 失败数，原日志在 `mutations/`。

| 单点变异 | 原 role-run 专项 | 独立探针 |
|---|---:|---|
| 宿主跳过未核实家族筛选 | 81 / 2 | uncertain-family 1 / 0，厂商注册表仍拦住 |
| 证据成对绑定时放过未核实家族 | 81 / 2 | — |
| 显式要求盲测时取消通道缺失拒绝 | 81 / 2 | — |
| 批准绑定允许有目录项的非通道工具占测试位 | 81 / 2 | — |
| 恢复只尝试排序第一的写手 | 81 / 2 | greedy-current 2 / 1 |
| 控制器重包时丢失宿主异常 code | 81 / 2 | — |
| 控制器重包时丢失宿主异常 reason | 82 / 1 | — |

**7 条均被原专项检出。** 前两条分别命中候选池与绑定的检查，第三、四条命中显式要求或已有通道时的检查。当前代码对未声明通道的回退，仍由原项目管理器的盲测探针单独复现。
