# R11-C2R · 只读复核 R11-C2

## 复核环境

- 复核者：智谱（Kiro IDE，GLM 5）
- 复核时间：2026-11-29
- 复核模式：Supervised（只读复核）
- 依赖状态：R11-C2 已 `待验收`，满足复核条件

---

## P0：致命问题

无。

---

## P1：严重问题

无。

---

## P2：一般问题

无。

---

## P3：建议与观察

无。

---

## 核对清单

### 1. 两层防线实现（架构第 3 节）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 事后拦截覆盖所有写手 | ✓ | `recomputeCandidateScope` 扫描两侧目录树，核对实际差异与声明，越界即 `mergeable=false`；测试「越界候选不可合并」覆盖 |
| 空归属表不回落为全根 | ✓ | `buildScopeTable({ entries: [] })` 返回 `EMPTY_SCOPE`；`recomputeCandidateScope` 对空 `byKey` 拒绝合并 |
| 移动两端都需登记 | ✓ | `for (const move of sensitive.movedFiles)` 逐一核对来源与目标，未登记即 `UNDECLARED_MOVE` |
| 文件模式变化需声明 | ✓ | `scanModes` 分支检查纯 chmod 文件，未声明即 `MODE_CHANGE_OUT_OF_SCOPE` |
| 测试保护路径 | ✓ | `PROTECTED_TEST_PATH` 检查实现写手不得改测试路径 |
| 链接不可作为写目标 | ✓ | `SYMLINK_NOT_WRITABLE`；候选树含链接时 `SCAN_INCOMPLETE` |
| 写前代理只覆盖我方工具 | ✓ | `workers/file-server.js` 的 `gateWrite` 在写前校验 |
| 空 `allowedPaths` 拒绝写入 | ✓ | `compileAllowedPaths({ required: true })` 对 null/undefined/[]/非数组一律返回 `WRITE_SCOPE_REQUIRED` |
| 精确路径匹配 | ✓ | `matchPath({ exact: true })` 只用 `Set.has` 命中，不再按前缀放行 |
| 租约过期拒绝 | ✓ | `LEASE_EXPIRED` 并当场 `revoke` |
| 旧代次拒绝 | ✓ | `STALE_GENERATION` |
| 越界写当场关闭租约 | ✓ | `PATH_NOT_IN_SCOPE` 后 `ledger.revoke({ reason: 'out-of-scope-write' })` |

### 2. test/project.js 旧断言保留

| 检查项 | 结果 | 证据 |
|---|---|---|
| 哈希不符返回 `HASH_MISMATCH` | ✓ | 第 469 行 `rw.invoke('replace', ...).error, 'HASH_MISMATCH'` |
| 正确哈希写入成功 | ✓ | 第 470 行 `rw.invoke('replace', ...).ok, true` |
| 越界写返回 `PATH_NOT_IN_SCOPE` | ✓ | 第 471 行 `rw.invoke('create', ...).error, 'PATH_NOT_IN_SCOPE'` |
| 越界写零副作用 | ✓ | 第 472 行 `fs.existsSync(path.join(proj, 'b.txt')), false` |
| `requestAction` 零副作用 | ✓ | 第 474 行 `fs.existsSync(path.join(proj, 'a.txt')), true` |
| 新增：无授权返回 `WRITE_SCOPE_REQUIRED` | ✓ | 第 465 行 |
| 新增：无授权零副作用 | ✓ | 第 467 行 |

**结论：旧断言一条未删、未削弱；新增断言符合架构要求。**

### 3. 只动 5 个文件

| 文件 | 是否在清单内 |
|---|---|
| `project/role-scope.js`（新） | ✓ |
| `workers/file-server.js` | ✓ |
| `test/project.js` | ✓ |
| `test/r11-role-scope.js`（新） | ✓ |
| `docs/handoff-r11-c2.md`（新） | ✓ |

**结论：未超出清单。**

---

## 亲跑测试

### test/r11-role-scope.js

```
— R11-C2 文件归属、租约与写前代理 —
  ok  空归属表不授予任何写权限，也不回落为项目全根
  ok  本地路径归一化拒绝绝对路径、上跳、目录、glob 与受保护路径
  ok  大小写：折叠后同名判冲突，磁盘拼写不符判非精确路径
  ok  链接：符号链接不能作为写目标，候选树含链接时扫描不完整不可合并
  ok  文件模式：声明后才允许 chmod，未声明或模式不符都被抓
  ok  移动：两端都登记才算合规，只登记一端被拦
  ok  测试保护：实现写手不能改测试路径，测试员也要在获批清单内
  ok  复算：越界候选不可合并，真实目录零发布
  ok  复算：越界写手改动的基线哈希与登记不符也被抓
  ok  阶段交接：跨阶段归属需要显式顺序，交接一次提交冻结旧阶段并发新租约
  ok  旧代次：重发租约递增代次，旧代次写入被拒且不影响当前租约
  ok  越界写请求当场关闭租约，过期租约拒绝写入
  ok  重复消费：同差异幂等返回同一回执，不同差异拒绝覆盖
  ok  崩溃续核：上一代进程的活跃租约作废，未提交消费让宿主停机核对
  ok  写前代理：写模式缺 allowedPaths 一律拒绝，不再回落为项目全根
  ok  写前代理：非精确路径、大小写别名、哈希不符、旧代次、过期、阶段不符都写不进去
  ok  写前代理：没有租约时哈希与越界仍由归属表把关
  ok  变异 4 条必须全被抓：空表当全根、略过移动、放行旧代次、重复消费再次应用
18 passed, 0 failed
```

---

## 变异测试（亲手执行，/tmp 副本）

### 变异 1：空归属表改为项目全根

**变异位置**：`recomputeCandidateScope` 中 `if (declaredEntries.size === 0)` 改为 `if (false)`，并为越界路径添加伪 root 条目。

**结果**：
```
变异体 mergeable = true
变异体 error = null
真实实现 mergeable = false
真实实现 error = EMPTY_SCOPE
```

**结论**：真实实现拦住，变异体放行，检查有鉴别力 ✓

### 变异 2：略过移动两端核对

**变异位置**：`for (const move of sensitive.movedFiles)` 改为 `for (const move of [])`。

**结果**：
```
变异体 mergeable = true
变异体 violations = []
真实实现 mergeable = false
真实实现 violations = [ 'UNDECLARED_MOVE', 'UNDECLARED_MOVE' ]
```

**结论**：真实实现拦住，变异体放行，检查有鉴别力 ✓

---

## 全量回归（交付文件记录）

根据 `docs/handoff-r11-c2.md` 记录：
- `npm test`：614 passed, 0 failed
- `npm run test:integration`：44 passed, 0 failed, 7 skipped

---

## 总结

R11-C2 实现符合架构第 3 节要求：

1. **事后拦截**：`recomputeCandidateScope` 对所有写手提供硬保证，空表不回落、越界不合并、移动两端必登记、模式变化必声明、链接不可写。
2. **写前代理**：`workers/file-server.js` 对走我方工具的写手在写前拒绝空授权、非精确路径、过期租约、旧代次、哈希不符，越界当场关闭租约。
3. **旧断言保留**：`test/project.js` 的哈希匹配、越界零副作用、`requestAction` 零副作用全部保留，新增 `WRITE_SCOPE_REQUIRED` 断言。
4. **文件集合**：只动了清单内 5 个文件。

**建议：通过验收。**
