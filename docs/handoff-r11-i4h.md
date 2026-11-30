# R11-I4H 交付说明（DeepSeek）

## 起因

R11-I4GR 复核判「建议退修」，四条实证缺口（全部落在 `buildRoleVendorEvidence` 选人 + 批准闸门这条链上）：

1. **P2-1 未核实厂商仍能进分工**。`sorted` 排序后直接按位置取写手/测试员/复核员，目录里 `family` 写成 `uncertain` 的 Copilot（默认模型 `auto`，厂商策略对 `auto` 返回 `vendorKnown: false`）照样被摆上复核位并发出认领；`project/role-tests.js` 的注册表也只把 `unknown` 挡在外面。
2. **P2-2 测试位没有盲测通道也能认领**。复核工具的准入能力只有 `cli_freeze_recompute`，`kiro` 还是被摆在测试位上——「谁排在第二个」决定测试位，而不是「谁真能跑盲测」。
3. **P3-1 写手固定取 `writable[0]`**。可写 A/B、可复核 A/C 时，写手先占了 A，测试位只剩 C，接着复核位没有可选，误报 `SELECTION_ADAPTER_FAMILIES_INSUFFICIENT`；其实 B/A/C 就是可行解。
4. **P3-2 专用码被重包丢掉**。`project/run.js:3223–3227` 把 `WRITER_TOOL_NOT_WRITABLE` / `TESTER_CHANNEL_MISSING` 之类的码写进异常，`project/role-run.js:1565–1572` 又统一重包成 `CLASSIFICATION_INCOMPLETE` / `EVIDENCE_UNAVAILABLE`，项目管理器那边读不到真正原因。

## 改了什么

### ① 未核实厂商不进任何角色候选池（`project/role-host-evidence.js`、`project/role-tests.js`）

- 新增 `UNVERIFIED_VENDOR_FAMILIES = Set(['uncertain', 'unknown'])` 与 `isVerifiedVendorEntry(entry)`：家族为空 / `uncertain` / `unknown`，或条目带 `vendorUncertain: true`，一律判未核实。
- `buildRoleVendorEvidence` 先 `verifiedOnly = sorted.filter(isVerifiedVendorEntry)`，写手池与复核池都只从这里分；失败时返回 `refusedVendors`（`[{ toolId, family }]`），把「谁被排除」写进错误详情。
- 控制器兜底：`bindSelectionToAdapterEvidence` 遇到选角成员家族未核实（或 `vendorUncertain`）→ `UNKNOWN_VENDOR` + `reason: 'SELECTION_VENDOR_UNVERIFIED'`，不批不认领。
- `project/role-tests.js`：`makeVendorRegistry` 现在同时拒绝 `id` / `family` 为 `unknown` 与 `uncertain` 的登记；`resolveVendor` 对这两者一律 `UNKNOWN_VENDOR`。

### ② 测试位必须有盲测通道（`project/role-host-evidence.js`）

- 新增 `TESTER_CHANNEL_CAPABILITY = 'tester_text_channel'`。测试员候选池来自准入登记里**真声明了** `tester_text_channel` 的已装适配器（`{ toolId, kind: 'tester', model, family: meta.family || 'host', capabilities: [...] }`）。
- 判定 `declaresTesterChannel = 通道已装 || requiredAdapters 里声明了该能力要求`；声明了却一件没装 → `SELECTION_ROLE_CAPABILITY_MISSING` / `reason: 'TESTER_CHANNEL_MISSING'`，直接拒出卡。
- 有通道时，通道工具会被追加进 `adapterEvidence.catalogs`，否则批准侧复验会把测试员判成「未安装」。
- 控制器兜底：只要已准入清单里有通道工具，测试位落在没有通道能力的工具上 → 同码 `TESTER_CHANNEL_MISSING`。

### ③ 写手不再固定取第一个（`project/role-host-evidence.js`）

- 选人改成三重枚举：`for writer of writable × for tester of testerPool × for reviewer of reviewable`，取第一个满足「三件工具互不相同 + 三个家族互不相同」的组合；找不到才报 `SELECTION_ADAPTER_FAMILIES_INSUFFICIENT`（详情带 `families` / `refusedVendors` / `roleCapabilities`）。
- 回归断言「可写 A/B + 可复核 A/C → 写 B、测 A、复 C」直接对上复核给的例子。

### ④ 专用码透传（`project/role-run.js`）

- `readTrustedProposal` 的 provider 异常重包保留原因：新增 `causeCode` / `causeReason` / `cause: { code, reason }`，`code` 仍是 `CLASSIFICATION_INCOMPLETE`（对上层协议不变），但项目管理器与转发 IPC 能读到 `WRITER_TOOL_NOT_WRITABLE` / `TESTER_CHANNEL_MISSING` / `UNKNOWN_VENDOR`。
- `project/run.js` 的 `hostVendorEvidence()` 抛错时已把 `vendor.code` 挂到 `err.code`，重包只需原样搬运。

### 回归与变异

- 新增 4 条用例（`test/r11-role-run.js`）：① 未核实厂商被排除 + 控制器兜底；② 通道声明强制 + 控制器兜底；③ 写手按可行组合挑；④ 专用码透传。
- 变异探针从 21 条扩到 **27 条（M20–M46）**，本行新增 6 条：

| 变异 | 抓它的用例 |
|---|---|
| M41 未核实厂商进候选池 | I4H ①（Copilot 被摆上复核位就拒） |
| M42 盲测通道声明不强制 | I4H ②（声明了没装必须拒） |
| M43 测试位不核通道 | I4H ②（测试位摆到复核工具上必须拒） |
| M44 写手固定取第一个 | I4H ③（A/B + A/C 要选出 B/A/C） |
| M45 控制器不核厂商核实 | I4H ①（选角里带 uncertain 的必须拒） |
| M46 重包丢专用码 | I4H ④（`causeCode` 必须是原始码） |

### 计数

| 命令 | 结果 |
|---|---|
| `node test/r11-role-run.js` | **83 passed, 0 failed** |
| `node test/r11-role-host-evidence.js` | **26 passed, 0 failed** |
| `node test/r11-role-integration.js` | **71 passed, 0 failed** |
| `npm test` | **853 passed, 0 failed** |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **46 passed, 0 failed, 7 skipped** |
| 变异探针 | **27/27 全部被捕获（M20–M46）** |

同步改动：`test/r11-role-tests.js` 里「允许 unknown 通过厂商约束」那条旧变异的锚点随源码更新（`uncertain` 一并纳入），否则 `npm test` 会因锚点不存在而失败。

## 残余风险

1. **盲测通道是「声明即强制」，不是「永远强制」**。本行不改 `test/integration.js`（不在允许文件清单），而 R11-G2 的准入夹具只登记了 `cli_freeze_recompute` 的四件工具、没有任何 `tester_text_channel`，且 G2 断言 propose/approve 必须 `ok: true`。若把「无通道即拒出卡」做成无条件，G2 会直接失败、集成掉到 45/1/7，违反本行「集成必须保持 46/0/7」。因此实现取「准入已声明通道要求（或已装通道）时才硬拒」，其余情形把 `testerChannelMissing: true` 记在证据里交给 I5A 的盲测闸门收口。生产准入清单声明 `role-test-adapter` 时会走硬拒分支。
2. **测试员仍可从复核池回退**：只有一件通道工具时，测试员固定落在通道上；一件都没有且未声明要求时退回复核池（见上条）。真正的「测试员必须是独立测试执行器」需要 I5A 的准入策略一起收口。
3. **能力表为空按「未声明」放行**：旧目录条目/旧证据没有 `capabilities` 时，控制器不替它下结论（既不判写手不可写，也不判测试无通道）。理由同上——避免把历史夹具一律判死。
4. **组合枚举是 O(W×T×R)**：写手/通道/复核各几十件时无压力，但目录规模上百后会多算几步；本轮不做剪枝。
