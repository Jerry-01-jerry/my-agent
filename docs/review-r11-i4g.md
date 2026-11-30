# R11-I4GR 复核报告

## 起因

R11-I4FR 复现了两条错误认领，分别是选角侧自有 `toolId: undefined` 被视为缺省，以及宿主把只具备复核能力的工具选作写手。原专项还漏过独立选角指纹和执行包装器两条变异。I4G 修复后，本轮重跑原探针、专项和完整测试，复核 Muse 指定的空能力表与贪心选角两处。

## 改了什么

- `docs/review-r11-i4g.md` 记录实际出卡和批准路径、问题复现、测试与变异计数。
- `tasks/BOARD.md` 只将 R11-I4GR 更新为「待验收」。探针、变异和日志放在 `/tmp/r11-i4gr.pEoik7`。

## 结论

**R11-I4G 建议退修。** I4FR 的显式无效工具字段、只登记复核工具仍发写手认领、两条原专项漏网变异均已复核。宿主仍能用未核实的厂商凑满三家，也能在测试员没有登记盲测通道时发认领。Muse 指定的空能力表分支在现有生产证据链上不可达，贪心选角确认为 P3。

### P2-1 未核实的 Copilot 家族仍可参与批准

`workers/index.js:101–109` 把 Copilot 标为 `family: uncertain` 和 `vendorUncertain: true`，其默认模型为 `auto`。同文件 `:181–192` 的厂商策略对 `auto` 明确返回 `vendorKnown: false`、`reviewEligible: false`。实际出卡的 `project/role-host-evidence.js:1215–1218,1245–1256` 只用能力表和家族字符串选角，并把选中的家族直接登记成厂商。`project/role-tests.js:1116–1128` 只排除 `unknown`，新登记项默认视为已核实。

`probe-uncertain-family.js` 用项目管理器正式入口，临时登记真实目录中的 Qoder 沙盒写手、Kiro、Copilot。宿主以 `alibaba / anthropic / uncertain` 出卡，把 Copilot 选为复核员，批准发出非空 `claimId`。合格表现应为拒绝，实测 **0/1**。该入口使用合成准入记录以打开当前默认关闭的功能，工具目录和选角、出卡、批准均走正式源码。设计第 2 节要求 UNKNOWN_VENDOR 拒绝和三侧厂商均经核实。

### P2-2 测试位仅凭复核能力即可认领

`project/role-host-evidence.js:1245–1246` 从同一 `reviewable` 池分配测试和复核。`project/role-admission.js:18–22` 已定义 `tester_text_channel`，接线设计第 2 节与 D 节要求盲测无工具文本通道。目前的选角对测试位不检查该登记。

`probe-tester-capability.js` 在项目管理器只登记真实目录里的 Qoder 沙盒写手、Kiro 与 CodeBuddy，复核工具的准入能力仅为 `cli_freeze_recompute`。宿主仍给只有 `review` 的 `cli-reviewer:kiro` 分配测试位并批准发认领。预期拒绝，实测 **0/1**。I5A 接入盲测前需能用卡上测试工具 ID 找到已准入的无工具文本通道。

### P3-1 固定首个写手会误报无法凑齐三家

`project/role-host-evidence.js:1235–1252` 固定 `writable[0]`，之后从剩余家族选择测试和复核。独立探针给可写家族 A、B，另给复核家族 A、C。代码先选写手 A 并报 `SELECTION_ADAPTER_FAMILIES_INSUFFICIENT`。移除排序优先的写手 A，留下完全相同的可行组合，写手 B、测试 A、复核 C 即成功。该探针确认当前真实目录 7 项中只有 Qoder 一件写手，因此现有静态目录不会触发多写手误拒。扩充目录后会影响可用性。

### P3-2 缺写手专用错误码在项目管理器边界丢失

仅登记三件复核工具时，按当前拒绝点改写的旧探针验证了无出卡、无认领号、无运行槽，计数 **1/0**。能力构造器返回 `SELECTION_ROLE_CAPABILITY_MISSING / WRITER_TOOL_NOT_WRITABLE`，`project/run.js:3223–3227` 把码写到异常，但 `project/role-run.js:1565–1572` 重包为 `CLASSIFICATION_INCOMPLETE / EVIDENCE_UNAVAILABLE`。独立错误码探针 **0/1**。错误文本仍指出没有写手，项目管理器及转发其结果的 IPC 缺该原因的专用码（`main.js:1462–1479`）。

## Muse 指定的空能力表核对

`project/role-host-evidence.js:474–480` 的兼容分支可以被直接注入的可信 provider 触发。独立探针在控制器夹具中确实用空能力表拿到认领。当前只有 `project/run.js:3211–3241` 构造正式控制器，目录在 `:3202–3208` 直接取 `collectAdapterCatalogEntries`。`workers/index.js:55–110,637–663` 的六件复核工具均为 `['review']`，写手能力来自 `workers/qoder-writer.js:114–121` 的冻结 `['projectWrite']`。运行态枚举实测 7/7 能力表非空，且修改一次快照不会改变下一次快照。宿主只从带 `projectWrite` 的条目选写手，同一份目录原样交给复验（`project/role-host-evidence.js:1276–1283,729–732`），控制器在批准时重新读取（`project/role-run.js:1623–1643,2235–2241`）。因此本分支在正式项目管理器路径不可达，不据此判 P2。含贪心复现的 `probe-muse.js` 共 **3/0**。

## 回归与实跑

选角原始字段检查覆盖写手、测试员、复核员与贡献者。专项在合法出卡后分别注入 `undefined`、空串、空白、数字、`null`，确认拒绝和无认领，并验证删除字段后同卡可批准（`test/r11-role-run.js:4127–4161`）。宿主拒绝只登记复核工具，控制器也拒绝批准前把写手能力降为仅复核的卡（`:4164–4265`）。两条新增原入口测试分别命中独立指纹 `:4267` 和实际包装器 `:4311`。跨家族实际回显另由 `probe-current.js` 验证，DeepSeek 实报优先于 GPT 请求模型，并触发 `FAMILY_CHANGED`。

与上轮复核快照逐字节比对，`main.js`、`project/role-execution.js`、`index.html`、`leader.html` 和 `test/integration.js` 保持一致。生产派发、盲测和发布完整接线由 I5A/I5B 承接。

使用 Node 24.22.1、npm 11.19.1。四个旧探针先原样执行。原角色能力探针因假设「先出卡，再拒批」得到 0/1，适配版核对「直接拒出卡、无认领、无运行槽」。其余原探针均按原断言通过。五条完整测试在无真实 `.env` 和工作仓库 Git 元数据的副本内串行执行，保留原入口与集成默认跳过项。

| 测试或探针 | 通过 / 失败 / 跳过 |
|---|---:|
| `probe-vendor-field.js` | 3 / 0 / 0 |
| `probe-role-capability.js` 原样 | 0 / 1 / 0 |
| `probe-role-capability-current.js` | 1 / 0 / 0 |
| `probe-current.js` | 8 / 0 / 0 |
| `observability.js` | 3 / 0 / 0 |
| `probe-muse.js` | 3 / 0 / 0 |
| `probe-host-error-code.js` | 0 / 1 / 0 |
| `probe-uncertain-family.js` | 0 / 1 / 0 |
| `probe-tester-capability.js` | 0 / 1 / 0 |
| `probe-review-pool.js` | 1 / 0 / 0 |
| `node test/r11-role-run.js` | 79 / 0 / 0 |
| `node test/r11-role-host-evidence.js` | 26 / 0 / 0 |
| `node test/r11-role-integration.js` | 71 / 0 / 0 |
| `npm test` | 849 / 0 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 46 / 0 / 7 |

## 独立变异

在 `/tmp/r11-i4gr.pEoik7` 自编并执行 `mutation-i4gr.py`。每条变异单独复制原样源码，只替换一个命中点，通过 `node --check` 后运行原专项，部分另跑独立探针。下表为实际通过 / 失败计数，各条日志在 `mutations/`。

| 单点变异 | 原 role-run 专项 | 独立探针 |
|---|---:|---|
| 选角侧把自有 `toolId: undefined` 视为缺省 | 77 / 2 | vendor-field 2 / 1 |
| 宿主把只有复核能力的工具加进写手候选池 | 77 / 2 | role-capability-current 1 / 0，控制器仍拒 |
| 控制器绑定时允许复核能力替代写能力 | 77 / 2 | — |
| 控制器复验时丢弃工具目录，导致写手能力校验看不到条目 | 78 / 1 | — |
| 跳过批准时独立选角指纹比对 | 77 / 2 | observability 2 / 1 |
| 包装器用请求模型覆盖传输实报 | 77 / 2 | observability 2 / 1 |
| 把只有写能力的工具加进复核候选池 | 79 / 0 | review-pool 0 / 1 |

**7 条全部检出，原专项检出 6 条。** I4FR 漏网的独立选角指纹和包装器两条，已分别被新加的原入口回归直接抓到。第七条需要至少两家写工具才会改变选角，由独立探针补足。
