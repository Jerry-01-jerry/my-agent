# R11-I1G 复核

## 起因

R11-I1FR 复现了四处缺口。宿主摘要可覆盖证据复算，第 7 层自报字段可入卡，显式工具 ID 查不到时可换用同模型的工具，反向分级矛盾报了普通拒绝码。本次复跑 I1FR 和 I1R 的探针，另外验证旧夹具断言、零任务批准和选角与适配器证据的关系。

## 改了什么

- `docs/review-r11-i1g.md` 记录四项修复的核对、剩余边界、串行测试与独立变异。
- `tasks/BOARD.md` 将 R11-I1GR 改为待验收。

## 1. 四项修复

1. **按证据复算摘要。** `project/role-run.js:1580–1604` 始终用 `buildTrustedProposal` 计算可执行任务的分级。宿主摘要作为对照，六字段任何一个内容不一致就报 `CLASSIFICATION_CONFLICT / TRUSTED_SUMMARY_CONFLICT`。旧探针里摘要为 true、证据的 `supportsFileListing:false`，现在被拒出卡。新探针逐项改动六字段，均命中对应的 `mismatchedFields`。旧控制器夹具也改为根据临时树的内容哈希、依赖图和模块适配器走实际分类器（`test/r11-role-run.js:25–53`）。
2. **深层字段超过上限拒绝。** `project/role-host-evidence.js:72–96` 返回超限命中，`project/role-run.js:1316–1325` 报 `FORBIDDEN_PAYLOAD_FIELD / TASK_NESTING_LIMIT_EXCEEDED`。第 6 层对象和数组仍检查禁止字段，第 7 层两种结构均被拦。文本字段 `title`、`moduleId`、`role`、`stage` 须是字符串（第 1388 行附近）。
3. **按显式工具 ID 查找。** `project/role-host-evidence.js:421–450` 对合法非空的显式 ID 精确查找。未知 ID 即使同时给出能命中已装工具的模型，仍返回 `ADAPTER_NOT_INSTALLED / ADAPTER_TOOL_NOT_FOUND`。缺 ID 的模型查找对照通过。还有一个输入形状缺口。传空串、纯空白、数字或 null 时会先归一为空值，四种都实际回退到模型并获准。若门槛是只有缺省才允许按模型找，应区分字段缺失和显式无效值。
4. **反向矛盾报冲突。** `project/role-run.js:2182–2205` 先读派发证据。可信复算 false、作用域匹配的派发证据 true 时得到 `CLASSIFICATION_CONFLICT / DISPATCH_EVIDENCE_CONFLICT`，待批卡保留，已批位和认领台账为空。反向检查单独移除后，专项会捕获退回普通拒绝码。

## 2. Muse 指定检查

### (a) 旧夹具与拒绝断言

对照 I1FR 副本中的同一测试文件，核对补 `writes` 前后的断言，并以旧测试现在使用的真实树夹具补跑 **7/0** 探针。

| 用例 | 复核结果 |
| --- | --- |
| GF2 P1（第 1448 行） | 1 项和 64 项仍断言预算 5/7 与 131/195、验收预留及合法批准。此用例原本以正向断言为主。独立补测了错误回传上限返回 `BUDGET_MISMATCH` 且认领数为 0。 |
| GF3 P2-2（第 1753 行） | 该用例自身输入没有补 writes，使用改后的共享夹具。省略和空数组仍可出零任务卡，显式 null 仍为 `INVALID_TASKS`，原待批卡 ID 不变。 |
| GF3 P2-3（第 1776 行） | 新计划待批和已批后，旧差额都必须返回 `STALE_DELTA`。新计划修订保持 1 且无旧差额入账，重新暂存才从 1 推到 2。 |
| M11（第 2223、3235 行） | 原探针以布尔值检查差额被拒，内置变异确认绕开校验后可暂存。独立探针先确认提案获批，再断言伪造差额返回 `DELTA_MISMATCH` 且没有待批差额卡。 |
| M14（第 2331、3275 行） | 原探针检查旧差额不能获批，移除范围守卫的内置变异仍放行。独立探针进一步核对 `STALE_DELTA`、旧卡与当前计划 ID、新计划修订及差额账本。 |
| `makeMutantMergeRig`（第 3058 行） | 补 writes 后先合法批计划和暂存合并卡。M17–M19 的首发、迟到回放和在途结案判据仍在。独立复现少批拒 `SENSITIVE_OP_UNAPPROVED`、换绑拒 `STALE_CONTEXT`，且两次各只调用发布一次；在途旧发布完成后保留新卡。 |

### (b) 零任务批准

显式空数组和省略 `tasks` 均实测。有效宿主提供者可返回原始证据，但零任务待批卡的 `classification` 和 `proposalEvidenceFingerprint` 都是 null。带正确上限的 owner 批准均被第 2126 行闸门拒绝，返回 `CLASSIFICATION_INCOMPLETE / PROPOSAL_EVIDENCE_MISSING`。派发证据回调调用数为 0，待批卡保留，已批位为空且认领台账无条目。

### (c) 摘要比对范围与选角、实装绑定

六个比较字段对应分类摘要。选角与适配器指纹在分类外核验。`project/role-run.js:1607–1637` 用 `verifyVendorSelection` 和 `verifyAdapterEvidence` 各自计算指纹，入卡后由第 2158–2170 行独立复验。探针在摘要内部和宿主返回对象顶层均放入假指纹，卡仍存计算得到的指纹；单独改变选角或适配器证据分别得到 `VENDOR_SELECTION_CHANGED` 和 `ADAPTER_EVIDENCE_CHANGED`。

剩余问题在两组输入的绑定。两者都可省略，也可以各自通过校验而相互矛盾。受控宿主探针中，只给分类证据的卡仍可认领；另一探针的选角写手是 OpenAI 的 `w1`，实装证据只验证另一个 Qwen 写手，仍获批并认领一次。当前生产装配尚未接通。I4 接通时需覆盖每个实际角色及贡献者的对应关系，绑定同一份选角与已核实工具证据，并验证缺失或不一致时拒绝。控制器目前对这组不变量没有兜底。

## 3. 切实运行的测试

| 项目 | 结果 |
| --- | --- |
| `node test/r11-role-run.js` | 62 passed, 0 failed |
| `node test/r11-role-host-evidence.js` | 22 passed, 0 failed |
| `npm test` | 828 passed, 0 failed |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 45 passed, 1 failed, 7 skipped |
| 原样重跑 I1FR 补充探针 | 9 passed, 0 failed |
| 原样重跑 I1FR 已适配接口的 I1R 旧探针 | 18 passed, 1 failed，仅回显来源，归 I4 |
| 本次新增边界探针 | 12 passed, 6 failed。失败为选角与实装缺失、选角与实装不对应及四种显式无效工具 ID |
| 旧夹具补充探针 | 7 passed, 0 failed |

Node v24.22.1。专项、全量单测和 Electron 集成串行在隔离副本执行。副本保留测试用 `.env.example`，排除真实 `.env` 和仓库元数据。未手工运行 git 命令，全量测试自身的临时仓库照常执行。

集成唯一失败是 `test/integration.js:4523–4530` 的 R11-G2 第 6 步。`project/run.js:3125` 创建控制器时尚未注入 `getTrustedProposal` 与 `getDispatchEvidence`，批准先返回 `CLASSIFICATION_INCOMPLETE / PROPOSAL_EVIDENCE_MISSING`。归因在 I4 的装配，后续 G2 发布及回放断言本轮未执行。此前偶发的普通负责人双窗指派显示用例本轮通过。

## 4. 手工变异

在 `/tmp/r11-i1gr.sJQHUw` 为每项重新复制源码，直接编辑实际载入的源码，每份运行同一个 `node test/r11-role-host-evidence.js`。未变异基线为 **22/0**，五份变异均退出 1。

| 回退变异 | 通过 / 失败 | 捕获点 |
| --- | ---: | --- |
| 用宿主摘要替换复算后的分级 | 21 / 1 | true 摘要压过 false 证据 |
| 深度超限作无命中处理 | 21 / 1 | 对象/数组未按超限码拒绝，文本守卫仍拦 |
| 跳过文本字段字符串类型校验 | 21 / 1 | 无禁止键的非字符串文本字段获准 |
| 显式 ID 查不到时回退到模型 | 21 / 1 | 不存在的工具变成同模型实装工具 |
| 移除反向冲突分支 | 21 / 1 | false/true 仍拒批，但错误地报普通拒绝码 |

复核结论。I1G 原始四个回归场景和两组旧探针达到预期。显式无效工具 ID 的回退，以及选角与实装证据缺少完整对应，须在接通生产前收口。
