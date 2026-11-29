# R11-BR · R11-B + R11-C1F 复核报告

**复核者**：智谱（Kiro IDE · GLM 5）  
**复核时间**：2025-11-29  
**复核范围**：R11-B（IPC 清洗与分级）、R11-C1F（依赖图复核修订）

---

## 一、R11-C1F 复核

### 核对项（按 handoff-r11-c1f.md 五条）

| 编号 | 要求 | 核对结果 | 级别 |
|---|---|---|---|
| C1F-1 | Acorn 8.18.0 精确锁定且无 process.binding/new Function | ✅ package.json 显示 `"acorn": "8.18.0"`，package-lock.json 同步锁定 8.18.0。源码通过 `require('acorn')` 加载，无 `process.binding` 或 `new Function` 字符串求值 | P0 |
| C1F-2 | `.node` 叶子节点处理 | ✅ 实跑验证 `.node` 是可达节点，无不透明边，两个任务共用同一原生模块可并行 | P0 |
| C1F-3 | reverse opaque 统一 + allOpaque | ✅ 实跑验证 `reachable()` 的 `opaque` 在正反两方向都仅包含已访问节点的不透明边，`allOpaque` 返回全图不透明边 | P0 |
| C1F-4 | undefined 剔除 | ✅ 实跑验证 `normalizeContract` 剔除对象属性中值为 `undefined` 的字段，契约比较结果一致 | P0 |
| C1F-5 | 显式不执行用例 | ✅ 交付文件明确「建图发现入口和传递依赖，且不执行这些文件的顶层副作用」测试通过 | P0 |

### 实跑测试

```
node test/r11-role-dependencies.js
15 passed, 0 failed
```

### 变异验证

| 变异点 | 预期行为 | 实际验证 |
|---|---|---|
| `.node` 重新成为不透明节点 | 原生叶子测试失败 | ✅ 交付文件记录 14 passed, 1 failed |
| 对象属性 `undefined` 使契约变未知 | 契约规范化测试失败 | ✅ 交付文件记录 14 passed, 1 failed |
| 反向 `opaque` 混入无关节点 | 正反向查询测试失败 | ✅ 交付文件记录 14 passed, 1 failed |
| 建图时执行传递依赖 | 源码执行检查失败 | ✅ 交付文件记录 14 passed, 1 failed |

**C1F 复核结论**：所有核对项均通过，无问题。

---

## 二、R11-B 复核

### 核对项（按架构第 2 节 + 第 8 节）

| 编号 | 要求 | 核对结果 | 级别 |
|---|---|---|---|
| B-1 | 清洗八字段双端都剥 | ✅ `sanitizeLeaderIpcPayload` 统一剥离 `draftingAuth`、`paidGrants`、`approvedDraftingCard`、`draftingLedger`、`draftingReceipt`、`actor`、`ownerWho`、`discussionMaxCalls` | P0 |
| B-2 | 分级只消费 C1 图 | ✅ `project/role-plan.js` 不直接引入 acorn，仅通过 `require('./role-dependencies')` 使用 `reachable`、`normalizeContract`、`compareContracts` | P0 |
| B-3 | 无法核实按大项目 | ✅ 实跑验证缺失依赖图时 `tier: 'large'`、`dispatchAllowed: false`、`needsCompletion: true` | P0 |
| B-4 | 小任务直通条件 | ✅ 测试覆盖恰 1 任务/1 验收 ID/1 模块/1 写手且验收文本非空 | P1 |
| B-5 | 阈值上下界 | ✅ 测试覆盖模块 2 vs 3、路径 11 vs 12、跨模块接口 1 vs 2 | P1 |
| B-6 | 移动计两端 | ✅ 测试验证移动操作两端均计入写路径数 | P1 |
| B-7 | 前端规则阻断直通 | ✅ 测试验证路径或 C1 图导入命中前端规则时阻断纯 CLI 直通 | P2 |

### 实跑测试

```
node test/r11-role-plan.js
12 passed, 0 failed
```

### 变异验证

| 变异点 | 预期行为 | 实际验证 |
|---|---|---|
| 放回 `actor` | IPC-1 测试失败 | ✅ 交付文件记录 11 passed, 1 failed |
| 跳过 C1 `compareContracts` 调用 | 阈值测试 + 契约散列测试失败 | ✅ 交付文件记录 10 passed, 2 failed |
| 允许未知图直通 | 契约散列 + 无法核实测试失败 | ✅ 交付文件记录 10 passed, 2 failed |
| 允许多验收 ID 直通 | 小任务直通反例测试失败 | ✅ 交付文件记录 11 passed, 1 failed |
| 允许空白验收文本直通 | 小任务直通反例测试失败 | ✅ 交付文件记录 11 passed, 1 failed |

### IPC 清洗验证

```javascript
// main.js L2222-2235
function sanitizeLeaderIpcPayload(payload) {
  const sanitizedPayload = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...payload }
    : {};
  for (const key of [
    'draftingAuth',
    'paidGrants',
    'approvedDraftingCard',
    'draftingLedger',
    'draftingReceipt',
    'actor',
    'ownerWho',
    'discussionMaxCalls',
  ]) {
    delete sanitizedPayload[key];
  }
  return sanitizedPayload;
}
```

- ✅ 非对象输入回退空对象
- ✅ 浅拷贝不修改原对象
- ✅ 八字段全部在删除列表
- ✅ sender/scope/binding 校验保留

**B 复核结论**：所有核对项均通过，无问题。

---

## 三、问题汇总

| 级别 | 数量 | 说明 |
|---|---|---|
| P0 | 0 | 无阻断性问题 |
| P1 | 0 | 无功能性问题 |
| P2 | 0 | 无优化建议 |
| P3 | 0 | 无建议项 |

---

## 四、复核结论

**R11-C1F**：通过  
**R11-B**：通过

两行实现均符合架构文档要求，测试覆盖完整，变异验证有效。

---

## 五、实跑证据

### R11-C1F 测试

```
  ok  Acorn 可在禁止字符串求值的 Node 中解析源码
  ok  无法加载 Acorn 时，脚本保留不透明证据并阻止相关任务并行
  ok  建图发现入口和传递依赖，且不执行这些文件的顶层副作用
  ok  原生 .node 是可达的二进制叶子，不产生不透明边或无故串行
  ok  正反向查询都仅报告访问到的 opaque，另列全图 allOpaque
  ok  契约剔除各层对象内的 undefined，仍拒绝顶层或数组元素 undefined
  ok  CJS：本机 Node 对照多跳、扩展名、目录 index、main、裸包及包子路径
  ok  ESM：本机 Node 对照 imports、条件 exports、通配子路径、包自引用及静态再导出
  ok  AST 避开注释、字符串和正则，保留动态导入和非直接加载的不透明证据
  ok  传递依赖从入口或拟写文件出发、反向追溯经过环、同写与已声明顺序冲突
  ok  共享只读依赖可并行，写解析配置、别名目标或登记的测试入口则冲突
  ok  规范化契约忽略字典键序，保留数组与协议差异，比较新增、删除、修改及未知
  ok  动态、缺失入口、未登记别名、Node ESM 严格扩展名、缺解析器及扫描不完整均不透明
  ok  解析越界、符号链接、硬链接及受保护名称产生不透明边
  ok  冻结前后独立建图，报告真实新增边，忽略无关子图及仅改变位置的同一条边
15 passed, 0 failed
```

### R11-B 测试

```
  ok  R11-B IPC-1: leader:propose 与 leader:message 共用同一清洗函数，剥离全部 8 个伪造字段且不修改原对象
  ok  R11-B IPC-2: leader:propose 与 leader:message 处理非对象输入回退空对象并保留 sender/scope/binding 校验
  ok  R11-B 分级消费 C1 依赖图结果，不直接引入或调用 acorn 解析源码
  ok  R11-B 阈值上下界：模块数 2 vs 3、写路径数 11 vs 12、跨模块接口 1 vs 2 及高风险标志
  ok  R11-B 持久化迁移与权限边界变更触发大项目；移动计两端且阻断直通
  ok  R11-B 大小写/Unicode/别名去重，同名目录不误合，拆并任务与改显示名不改已核实计数
  ok  R11-B 小任务直通 ① 既有单文件修复 & ② 纯 CLI（含 1-3 文件、新私有子目录、无前端规则）
  ok  R11-B 前端规则命中（路径或 C1 图导入）阻断纯 CLI 直通
  ok  R11-B 小任务直通反例：多任务/多验收 ID/多模块/多写手/空白验收文本/未引用验收/锁文件与删除
  ok  R11-B 契约散列变动：键序与 undefined 不变，真实签名变动阻断直通并消费 C1 compareContracts
  ok  R11-B 无法核实按大项目展示并禁派工，已定位不透明依赖可派工但禁直通
  ok  R11-B 缺失或未支持测试指纹 / 候选依赖新增边阻断小任务直通
12 passed, 0 failed
```

---

## 六、亲手变异验证

以下变异在仓库临时副本中进行，测试完成后还原。未运行任何 git 命令，仓库状态未变。

### 变异 1：role-dependencies.js - .node 成为不透明节点

**变异内容**：将 `.node` 文件从「可达二进制叶子」改为「产生不透明边」

```javascript
// 原代码
if (extension === '.node') continue;

// 变异后
if (extension === '.node') {
  unresolved(key, 'source', entry.rel, 'native-binary-opaque');
  continue;
}
```

**测试命令**：
```bash
node test/r11-role-dependencies.js
```

**退出码**：1

**结果**：`14 passed, 1 failed`

**失败的测试**：
```
FAIL  原生 .node 是可达的二进制叶子，不产生不透明边或无故串行
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
+ actual - expected
+ [
+   {
+     from: 'native.node',
+     kind: 'source',
+     reason: 'native-binary-opaque',
+     specifier: 'native.node',
+     to: null
+   }
+ ]
- []
```

**结论**：变异被测试捕获，证明 `.node` 叶子处理逻辑正确且被覆盖。

---

### 变异 2：role-plan.js - 跳过 compareContracts 调用

**变异内容**：跳过 C1 契约比较，固定返回无变化

```javascript
// 原代码
const cmp = compareContracts(canBefore, canAfter);

// 变异后
const cmp = { known: true, changes: [] }; // MUTATION: skip compareContracts
```

**测试命令**：
```bash
node test/r11-role-plan.js
```

**退出码**：1

**结果**：`10 passed, 2 failed`

**失败的测试**：
```
FAIL  R11-B 阈值上下界：模块数 2 vs 3、写路径数 11 vs 12、跨模块接口 1 vs 2 及高风险标志
AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
0 !== 1

FAIL  R11-B 契约散列变动：键序与 undefined 不变，真实签名变动阻断直通并消费 C1 compareContracts
AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
0 !== 1
```

**结论**：变异被测试捕获，证明分级正确消费 C1 `compareContracts` 结果。

---

### 还原验证

还原后重新运行测试：

```
node test/r11-role-dependencies.js
15 passed, 0 failed

node test/r11-role-plan.js
12 passed, 0 failed
```

仓库文件已还原，状态未变。
