# R11-I4G 交付说明（DeepSeek）

## 起因

I4FR 复核判「建议退修」，三条实证缺口：

1. **P2-1 选角侧的自有 `toolId: undefined` 仍可批准**。`project/role-tests.js` 的规范化把「显式无效值」和「键不存在」都写成 `null`，而绑定只在工具名非空时比 ID——于是宿主（或任何构造选角的地方）写一个 `toolId: undefined`，既不算点位、也不会被拒，等于把「我点名了工具」悄悄降级成「随便哪个同家族工具」。实装侧 `readOptionalToolId` 早就按原始字段拒了，选角侧一直没对齐。
2. **P2-2 宿主能把复核工具当写手批准**。`buildRoleVendorEvidence` 只按 toolId/家族取交集再排序，然后按位置填「写手/测试员/复核员」，目录里的 `capabilities` 只用来计数。只登记三件 `cli-reviewer:*`（能力只有 `review`）时，宿主仍会把 `cli-reviewer:kiro` 摆在写手位并发出认领。
3. **两条原入口回归仍缺**：绑定关系不变、只改选角外壳时批准不被拒（原专项漏掉「独立选角指纹」这条变异）；`createExecutionEchoInvoker` 收到与请求不同的传输模型时，原专项没有用例证明「以传输实报为准」。

## 改了什么

### ① 选角侧按原始字段校验 `toolId`（`project/role-tests.js`）

- 新增 `readPartyToolId(party, roleId)`，在 `resolveGroup` / contributors 两处**规范化之前**执行：
  - `Object.hasOwn(party, 'toolId')` 为假 → `{ present: false }`，即「没点名」，允许按模型匹配；
  - 键存在但不是非空字符串（`undefined` / `null` / `''` / `'   '` / 数字）→ `INVALID_PARTY` + `reason: 'PARTY_TOOL_ID_INVALID'`，带 `roleId` / `toolIdType` / `toolIdValue`。
- 规范化结果里**不再写 `toolId: null`**：没点名就整个不带这个键。否则上一次规范化的产物会被下一次校验当成「显式无效值」而自锁（I4F 之后就踩过这个坑，`frozenSelection()` 回头再校验会整片报错）。
- 回归：`R11-I4G ①` 走完整「出卡 → 批准」路径，出卡后才把选角里的 `toolId` 改成 `undefined`（绑定关系一点没变）→ 批准被拒、`planRuns` 不增；把键删掉又能正常批准；另测空串/纯空白/数字/`null` 四种显式无效值。

### ② 宿主按角色能力选人 + 控制器兜底（`project/role-host-evidence.js`、`project/role-run.js`）

- `buildRoleVendorEvidence` 改为按**能力**分池：
  - 写手池 = 能力含 `projectWrite` 的已装工具；空 → `SELECTION_ROLE_CAPABILITY_MISSING` / `reason: 'WRITER_TOOL_NOT_WRITABLE'`（带可写/可复核清单，直接拒出卡）；
  - 复核池 = 能力含 `review`；空 → `SELECTION_ROLE_CAPABILITY_MISSING` / `REVIEW_TOOL_NOT_AVAILABLE`；
  - 测试员从复核池取（目录里目前没有独立的测试执行工具），取完再取复核员，三件必须**三方异厂**、且不重复用同一件工具；凑不齐报 `SELECTION_ADAPTER_FAMILIES_INSUFFICIENT`。
- `verifyAdapterEvidence` 的成功返回多带一份 `catalogs`（规范化后的目录，含能力表），`readTrustedProposal` 也把它留在 `adapterEvidence` 上——否则批准侧根本看不到 `projectWrite`。
- `bindSelectionToAdapterEvidence` 增加兜底：写手位的工具在目录里查得到、能力表**非空**却不含 `projectWrite` → `SELECTION_ROLE_CAPABILITY_MISSING` / `WRITER_TOOL_NOT_WRITABLE`。能力表为空视为「这份证据说不清它能干什么」，不在这一层替旧夹具下结论。
- 回归：`R11-I4G ②`（a）只登记三件 `cli-reviewer` → 直接不出卡、不认领；（b）出卡时写手是能写的 `codex-cli`，批准前目录把它降级成只有 `review`（绑定与两侧指纹都没变）→ 批准被拒、不认领。

### ③ 两条原入口回归（测试，不改 `role-execution.js` 实现）

- `R11-I4G ③`（选角外壳）：只给写手加 `toolShell`。断言绑定指纹前后一致（绑定只看 `(group, roleId, toolId, family, model)`），但批准必须 `STALE_REVISION` / `VENDOR_SELECTION_CHANGED` 且不认领。
- `R11-I4G ③`（包装器实际模型）：`createExecutionEchoInvoker` 的适配器返回「正文按请求模型自称、传输元数据是 `gpt-5-real`」——凭证里必须是 `gpt-5-real`；拿它去 `verifyActualEcho`，正文与凭证矛盾报 `TRANSPORT_CONFLICT`（`hostModel: 'gpt-5-real'`），正文不声称回显时回显模型取实报值。

### 变异

探针从 16 条扩到 **21 条（M20–M40）**，本行新增 5 条：

| 变异 | 抓它的用例 |
|---|---|
| M36 跳过独立选角指纹比对 | `R11-I4G ③` 只改外壳必须拒 |
| M37 包装器用请求模型覆盖传输实报 | `R11-I4G ③` 凭证必须是 `gpt-5-real` |
| M38 选角把「有 toolId」一律当缺省 | `R11-I4G ①` 显式 `undefined` 必须拒 |
| M39 选人只看家族不看能力 | `R11-I4G ②` 只有复核工具时不得出写手选角 |
| M40 批准侧不核写手位能力 | `R11-I4G ②` 写手能力被降级必须拒批 |

## 计数

| 命令 | 结果 |
|---|---|
| `node test/r11-role-run.js` | 79 / 0 |
| `node test/r11-role-host-evidence.js` | 26 / 0 |
| `node test/r11-role-integration.js` | 71 / 0 |
| `npm test` | 849 / 0 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 46 / 0 / 7 |
| 变异探针 | 21/21 全部被捕获（M20–M40） |

## 残余风险

- 测试员仍然只能从复核池里选（真实目录没有独立的测试执行工具）。等目录里出现带 `test` 能力的工具，`buildRoleVendorEvidence` 的测试员池要单独拆出来。
- 能力表为空的目录条目在批准侧不被判定（视为「未声明」），这是为兼容旧夹具留的口子；真实目录 (`workers/index.js`) 每条都声明能力，所以生产路径不受影响。
- 选角顺序仍是「家族排序 + 写手优先」，老板想要的家族偏好（例如复核必须 anthropic）目前表达不了，等 I5 的选角界面承接。
