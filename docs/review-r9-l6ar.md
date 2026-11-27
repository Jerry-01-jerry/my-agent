# R9-L6aR 异厂复核：ACP 会话与权限

- 执行者：WorkBuddy · Kimi-K3.1-Pro（只读复核）
- 日期：2026-11-26
- 结论：**不通过**
- 分级汇总：**P0 × 0；P1 × 2；P2 × 2；P3 × 1**

## 起因

R9-P6W 由 Gemini 将 Qoder 接入 ACP，并把 `session/request_permission` 从一律拒绝改为 `PROJECT_DIR` 内的卡内白名单自动裁决；R9-P3 的会话存储由 DSH 编写。本行由异厂 Kimi 对照二期架构 §2.1、§6 L6a 与 R9-P6B 真机证据，复核权限逃逸、会话散列与孤儿门禁、ACP 空 MCP、会话目录同步及单次 `-p` 回退。

## 改了什么

本次**未改任何代码、测试、`.sb` 或脚本**，只新增本报告 `docs/review-r9-l6ar.md`，并在完成后把 `tasks/BOARD.md` 的 R9-L6aR 状态改为「待验收」。

## 一、逐项复核

| 复核项 | 判定 | 证据 |
|---|---|---|
| 已存在路径的符号链接逃逸 | 已拦截 | `workers/harness/acp.js:231-249` 先 `lstatSync`，再 `canonicalRealpath`，真实路径不在项目内即拒绝；悬空链接也在 `:241-243` 拒绝。 |
| 不存在文件的祖先链 | 已拦截 | `acp.js:251-287` 向上找最长已存在祖先，校验其 realpath、目录类型及拼接后的项目内约束；中间外指链接、非目录祖先均失败关闭。 |
| 大小写 / Unicode | 已做双向归一化约束 | `acp.js:200-210` 同时检查原路径、NFC/NFD 小写形式及 `path.relative`；`:213-217` 对 `.auth`、`.qoder-cn`、`.qoder` 段做小写归一化拒绝。未发现静态路径逃逸。 |
| TOCTOU | 仍有残余缺口，见 P2-1 | `acp.js:238-249` 的 realpath 检查与 CLI 随后对原路径的实际操作之间没有文件描述符或路径绑定。 |
| `allow_always` / 转老板 | 已关闭 | `acp.js:181-198` 只构造拒绝或取消；`:393-407` 只有显式 `allow_once` 才放行，`escalatedToOwner` 恒为 `false`；`:537-558` 没有转老板分支。 |
| 会话散列失配拒加载 | 已关闭 | `workers/harness/session-store.js:570-577` 重算散列，失配调用 `quarantine(..., 'SESSION_DIR_HASH_MISMATCH')`；`:293-324` 封存目录、清空引用并落 `session.invalidated`。 |
| 孤儿扫描失败不重建 | 已关闭（有记录时） | `session-store.js:688-702` 在冻结校验和触碰目标前检查 `restartBlocked` 与派工门禁；`:715-721` 仅在通过后才丢弃旧副本并重建。 |
| 版本准入登记 | 登记结构已做；运行绑定未闭合，见 P1-2 | `session-store.js:35-49` 固定 1.1.96 + P6B 证据，`:466-503` 持久化与解析准入；但 Qoder 运行路径没有将实际 CLI 版本与该记录比对。 |
| ACP `mcpServers` 恒空 | 已关闭 | `workers/qoder-writer.js:1255-1263` 拒绝非空数组；真正的 `openWriterSession` 调用在 `:1473-1483` 使用字面量 `mcpServers: []`，不受传入值影响。 |
| 会话同步是否碰 `.auth` / 符号链接 | 当前 ACP 调用未碰；辅助接口需收紧，见 P3-1 | 默认仅 `projects/tasks`（`qoder-writer.js:1081-1097`），实际调用在 `:1392-1398`、`:1579-1581` 均未覆盖该列表；源树在 `:1030-1078` 拒绝符号链接、硬链接和特殊文件。 |
| `-p` 回退条件 | 已关闭 | `qoder-writer.js:1484-1516` 仅握手/开会话异常进入回退，要求 `fallbackToSingleShot && !promptDispatched && !aborted`，且先确认 `stopResult.orphanCheckPassed`；`:1524-1525` 在发送 prompt 前置位，提示后失败不会回退。 |
| 取消 / prompt 失败后的会话状态 | 未关闭，见 P1-1 | 取消分支在 `qoder-writer.js:1565-1577` 直接清理返回，未 `sealSession` 或 `invalidate`；外层异常分支 `:1649-1663` 也只清理资源。 |

## 二、必须修复（P0 / P1）

### P0

未发现新的 P0。

### P1-1：取消或 prompt 异常会留下永久 `open` 记录，后续无法正常派工

**根因。** ACP 会话经 `openWriterSession` 打开后（`qoder-writer.js:1473-1483`），正常路径只有 `:1579-1582` 的同步与 `sealSession` 会把记录转为 `sealed`。取消在 `:1565-1577` 提前返回；prompt 拒绝、回写或封存异常则进入 `:1649-1663`，两者都没有闭环会话状态。下一次加载会在 `session-store.js:523` 命中 `SESSION_STILL_OPEN`，即使旧进程已经回收、孤儿扫描已通过也无法自行恢复。

**修法。** 对「已 open、未 seal」的所有退出路径统一做安全收尾：先停止并通过孤儿扫描；未决调用按实际结果结算，无法确认时保持 `unknown` 且禁止重发；随后明确选择「同步、散列并 seal」或「invalidate/quarantine 后从笔记新开」，不得留下无活跃进程的 `open` 记录。补取消、prompt reject、同步/封存异常后的再次派工测试，并断言不会重发旧 prompt。

### P1-2：准入记录绑定的是调用参数，不是本次实际运行的 CLI 版本

**根因。** `qoder-writer.js:1247` 将 `cliVersion` 默认写死为 1.1.96，`:1311-1320` 用它构造加载期望；`:1423-1434` 只检查 `probeRes.ok`，没有核对探针返回的实际版本；`:1472` 丢弃 `initialize` 返回值，`:1479` 又把上述参数写入会话索引。因此，若实装 CLI 已升级而调用方仍用默认值，`session-store.js:544-552` 的版本变化失效与 `:561-584` 的按版本准入都会被同名记录绕过。

**修法。** 以启动前探针得到的实际 CLI 版本为权威，必要时再与 ACP `agentInfo.version` 交叉核对；在 `session/new`、`session/load` 和 prompt 前要求实际版本精确命中已登记准入，不一致则 fail-closed。禁止调用方用声明值替代实测值。补「声明 1.1.96、实测其他版本」以及「运行中版本变化」负例，均不得发 prompt。

## 三、以后修复（P2 / P3）

### P2-1：权限检查与工具执行之间存在 TOCTOU 窗口

`evaluatePermissionRequest` 认证的是检查时的 realpath，ACP 返回后 CLI 却对原始路径执行；已检查目录若被替换为符号链接，宿主裁决不能单独保证仍落在项目内。当前无 Bash/terminal、仅有五种文件工具，且 Seatbelt 是独立防线，因此列为 P2，而不是宣称此处已形成可利用的单层逃逸。

**修法。** 优先让权限授权绑定已解析路径或安全打开的文件描述符；若 ACP 无法提供该能力，应明确把此裁决记为辅助防线、由 Seatbelt 作最终文件系统边界，并增加目录交换竞态负例。不能仅用「执行前再 realpath 一次」宣称消除竞态。

### P2-2：无路径 Grep/Glob 可改为默认项目根，但必须保持严格 schema

当前 `acp.js:318` 对零目标一律返回 `UNRESOLVABLE_PATH`，所以不带路径的 Grep/Glob 在 `:354-357` 被拒。安全但偏保守，影响正常写手体验。

建议仅对 **Grep/Glob** 的「确实未提供任何 path/locations」形态把 cwd 明确解释为 `PROJECT_DIR`，其余工具仍必须给路径。Glob 还需拒绝绝对模式、`~`、穿越段以及 brace/字符组展开后可能产生的绝对路径或 `..`；无法证明模式安全时继续拒绝。补项目内正向、目录外与模式穿越负向用例，不能简单把所有空路径都放行。

### P3-1：会话同步辅助函数可收紧为固定目录与目标端 nofollow

`syncQoderSessionDirs` 虽在现有 ACP 路径只同步 `projects/tasks`，但它被导出且接受任意 `subdirs`（`qoder-writer.js:1081`、`:2007`），未来调用方可传入 `.auth`；目标文件打开在 `:1064` 也没有 `O_NOFOLLOW/O_EXCL`。当前没有不可信调用方控制该参数，故列 P3。

**修法。** 删除目录列表参数或内部固定为两项并拒绝其他值；校验目标祖先链不是符号链接，目标文件用排他、no-follow 创建，并补 `.auth` 与目标符号链接负例。

## 四、测试结果

| 命令 | 实际结果 |
|---|---|
| `node test/r9-session.js` | **20 passed, 0 failed**，退出码 0 |
| `node test/r9-session-qoder.js` | **9 passed, 0 failed**，退出码 0 |

本环境未出现 exit 71 或嵌套沙盒拒绝。两组测试全绿，但未覆盖 P1-1 的取消/异常后再次派工，也未覆盖 P1-2 的实际 CLI 版本与声明值错配，因此不能据此判定通过。

## 五、实际读取与执行范围

实际读取：

- `tasks/BOARD.md`
- `docs/round9-phase2-arch.md`（§2、§2.1、§6 L6a/L6a-R）
- `docs/test-r9-p6b.md`
- `docs/handoff-r9-p6w.md`
- `workers/harness/acp.js`
- `workers/harness/session-store.js`
- `workers/qoder-writer.js`

实际执行命令仅上述两条允许的 Node 测试；未联网、未装包、未调用模型、未读取 `.env`、`.auth` 或任何凭证文件。
