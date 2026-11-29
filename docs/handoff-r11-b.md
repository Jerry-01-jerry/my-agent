# R11-B · IPC 清洗与分级交付说明

## 起因

1. **R10-H P3-1 遗留**：[R10-H 上线前合并复核报告](review-r10-autonomy.md) 第 4 节指出 `leader:propose` 的 IPC 清洗比 `leader:message` 少了 `actor`、`ownerWho`、`discussionMaxCalls` 三个宿主字段，两处重复内联删除形成纵深防御不对称。
2. **R11-A 按项目分工架构**：[round11-role-split-arch.md](round11-role-split-arch.md) 第 2 节与第 8 节要求在 C1 依赖图（[project/role-dependencies.js](../project/role-dependencies.js)）之上实现项目分级与小任务直通判定（`project/role-plan.js`），只消费 C1 图与契约比较结果，确保无法核实的内容按大项目展示并禁止派工。

## 改了什么

- [`main.js`](../main.js)：**修复 R10-H P3-1**
  - **根因**：`ipcMain.handle('leader:propose', ...)` 与 `ipcMain.handle('leader:message', ...)` 各自内联复制对象并删除宿主内部字段，前者漏删 `actor`、`ownerWho`、`discussionMaxCalls`。
  - **修法**：抽出共用函数 `sanitizeLeaderIpcPayload(payload)`，非 plain object 回退为空对象 `{}`，浅拷贝后不修改输入原对象，统一剥离全部 8 个字段（`draftingAuth`、`paidGrants`、`approvedDraftingCard`、`draftingLedger`、`draftingReceipt`、`actor`、`ownerWho`、`discussionMaxCalls`），两端保留原有的 sender、scope、目录绑定状态校验、合法字段透传与确认卡额度刷新触发。函数声明置于 `leader:message` 与 `leader:dispatch` 之间，确保 `test/r10-group.js` 既有 VM 切片与双端入口共用同一实现。
  - **回归测试名**：`R11-B IPC-1: leader:propose 与 leader:message 共用同一清洗函数，剥离全部 8 个伪造字段且不修改原对象`、`R11-B IPC-2: leader:propose 与 leader:message 处理非对象输入回退空对象并保留 sender/scope/binding 校验`。

- [`project/role-plan.js`](../project/role-plan.js)（新增）：**项目分级与小任务直通判定**
  - 导出 `DISPATCH_POLICY_VERSION`（`r11-plan-v1`）、`LARGE_PROJECT_THRESHOLDS`（`minModules: 3`、`minWritePaths: 12`、`minChangedCrossModuleInterfaces: 2`）、`SMALL_CLI_MAX_PRODUCTION_PATHS`（`3`）、`normalizeAcceptanceItems`、`evaluateContracts`、`classifyProjectPlan`、`createDefaultNodeAdapter`。
  - 只消费 `project/role-dependencies.js` 导出的 `reachable`、`normalizeContract`、`compareContracts`，自身不引入 `acorn` 或解析源码。
  - 按架构第 2 节实现宿主路径归一化（含别名、大小写、Unicode NFC 与移动两端计数）、宿主模块去重（忽略草案 `displayName` / `moduleId`、同名目录按完整前缀区分、拆并任务不改计数）、规范化契约哈希比较与兼容性判断、持久化/权限/构建/测试入口/锁文件/前端规则风险检查、小任务直通（恰 1 任务 / 1 验收 ID / 1 模块 / 1 写手且验收文本去空白非空，满足 ① 既有单文件修复 或 ② ≤ 3 路径无前端纯 CLI）及「无法核实按大项目展示并标记 `needsCompletion: true` / `dispatchAllowed: false`」闸门；已定位的图内不透明依赖标记 `requiresSerialByOpaqueDependency: true`，可派工但禁直通。

- [`test/r11-role-plan.js`](../test/r11-role-plan.js)（新增）：**R11-B 专项单测（12 条，未注册进 `test/unit.js`，按分工归 R11-G）**
  - 文件头加载 `test/_isolate-env.js`，提供 `require.main === module` 直跑入口并打印 `N passed, M failed`。
  - 覆盖 `leader:propose` 与 `leader:message` 正常/伪造 8 字段/非对象回退/原对象不变/sender 与 scope 校验、不直接引用 `acorn`、阈值上下界（模块 2 vs 3、路径 11 vs 12、跨模块接口 1 vs 2、不兼容接口、持久化与权限变更）、移动两端、大小写/NFC/别名、同名目录与拆并任务计数不变、小任务直通 ①/② 与前端规则命中（路径及 C1 图导入）、多任务/多验收 ID/多模块/多写手/空白验收文本/未引用验收/锁文件/删除反例、契约散列变动、无法核实大项目阻断、已定位不透明边与测试指纹/新增边。

- [`tasks/BOARD.md`](../tasks/BOARD.md)：仅将 R11-B 行状态由 `可做` 改为 `待验收`。

## 实跑验证（串行，未加拦 git 预加载、未屏蔽任何测试、未读 `.env`、未跑 git 命令）

| 检查项 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| R11-B 专项单测 | `node test/r11-role-plan.js` | 0 | `12 passed, 0 failed` |
| 全量单测 | `npm test` | 0 | `614 passed, 0 failed` |
| 全量集成（串行） | `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | `44 passed, 0 failed, 7 skipped`（7 项为默认跳过的真实 CLI/API 用例） |

## 临时副本变异验证（`/tmp/r11-b-mut`，已清理，原仓库未动）

| 编号 | 变异内容 | 改动位置 | 退出码 | 结果 | 捕获用例 |
|---|---|---|---|---|---|
| M1 | 放回 `actor`（从 `sanitizeLeaderIpcPayload` 删除清单移除 `'actor'`） | `main.js` | 1 | `11 passed, 1 failed` | `R11-B IPC-1: leader:propose 与 leader:message 共用同一清洗函数...` |
| M2 | 跳过 C1 `compareContracts` 调用，固定返回 `{ known: true, changes: [] }` | `project/role-plan.js` | 1 | `10 passed, 2 failed` | `R11-B 阈值上下界...`、`R11-B 契约散列变动...` |
| M3 | 允许缺失/未知依赖图绕过 `unverifiable-requires-completion` 走直通 | `project/role-plan.js` | 1 | `10 passed, 2 failed` | `R11-B 契约散列变动...`、`R11-B 无法核实按大项目展示并禁派工...` |
| M4 | 允许多个验收 ID 仍进入小任务直通 | `project/role-plan.js` | 1 | `11 passed, 1 failed` | `R11-B 小任务直通反例...` |
| M5 | 允许空白验收文本进入小任务直通 | `project/role-plan.js` | 1 | `11 passed, 1 failed` | `R11-B 小任务直通反例...` |
