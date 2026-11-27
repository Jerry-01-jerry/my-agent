# R9-L9F 交付记录

## 起因

R9-L9 真机第 2 步，qoderclicn 1.1.96 按当前 `cwd` 查找私有会话。两次派工用不同的随机 `copyDir`，所以 `loadDecision` 给出 `acp-resume` 后，`session/load` 仍收到 `-32602`，实际退回 `new-from-notes`。L9 报告第四节还指出，聊天角色缺少独立的 `CLEAN_CONTEXT` 断言。

## 改了什么

| 文件 | 根因 → 修法 → 回归测试 |
| --- | --- |
| `workers/qoder-writer.js` | ACP 和单次 `print` 都使用随机副本路径 → 统一用既有六字段会话键的 `keyId` 选定 `copies/<keyId>`。每次持锁先清旧副本，再从已验收基线重建。已有冻结暂存时照常复验并重建，基线与沙盒临时目录仍分轮创建。冻结复验后即可清除工作副本并释放锁，后续闸门使用基线与只读暂存 → `R9P6W-8 / R9-L9F：假 CLI 按 cwd 落盘并续接`。 |
| `workers/qoder-writer.js` | 会话索引写入晚于启动，单靠 `open` 记录来不及拦住并发 → ACP 和 `print` 在触碰副本前复用宿主排他文件锁，按 `keyId` 拒绝并发。已登记的孤儿阻断继续由会话门禁负责。重建残留副本前扫描可能仍占用它的进程 → `R9-L9F：同会话派工在启动前互斥，拒绝者不能清理占用中的副本`。该用例还覆盖跨写手实例、跨模式争锁、撤销争锁、不同项目和不同成员的路径隔离。 |
| `workers/harness/session-store.js` | 原有 `deleteSessionData` 只清理会话私有数据 → 依照本行更新后的授权，在该方法内取得同一把锁，再从会话索引所在 app-data 下定位 `copies/<keyId>`。逐段拒绝符号链接并解析真实路径，只接受 `copiesRoot` 的直属目录。越界拒绝后保留索引和阻断状态，可修复后重试 → `R9-L9F 撤销只删除当前会话的固定副本`、`R9-L9F 撤销拒绝指向 copiesRoot 外的符号链接，修复后可重试`。 |
| `test/r9-session-qoder.js`、`test/r9-session.js` | 旧假 CLI 按 `sessionId` 在内存查找，能漏掉 `cwd` 变化 → 用合成文件按 `cwd` 落盘，第二个假子进程必须在同一路径加载原 `sessionId`，且不能发 `session/new`。同时补 `R9-L9F 聊天角色返回 CLEAN_CONTEXT，已有写手会话也不续接`。 |

## 先红后绿

| 实跑 | 修复前 | 修复后 |
| --- | --- | --- |
| `node test/r9-session-qoder.js` | 18 通过、2 失败。续接实际为 `new-from-notes`，并发请求到达假启动器并返回 `FIXTURE_STOP`。 | 20 通过、0 失败。 |
| `node test/r9-session.js` | 21 通过、2 失败。撤销后固定副本仍存在，且越界符号链接场景错误返回删除成功。 | 23 通过、0 失败。 |

- 随机路径变异实跑仅在 Node 模块加载时把 ACP 的 `copyDir` 改回 `copies/<safeRunTag>`，结果 18 通过、2 失败。续接断言实际收到 `new-from-notes`，跨模式路径一致性断言也失败。工作区源码直接保留固定路径。
- 聊天角色变异实跑仅在 Node 模块加载时把干净上下文分支限于 `reviewer`，结果 22 通过、1 失败。`chat` 断言实际收到 `NO_INDEX`，符合恢复原分支后再转绿的预期。

## 套件验证

- `npm test` 退出码 0，504 通过、0 失败。临时护栏拦截 Git 子进程，并在注册时跳过 3 条会实际调用 Git 的旧用例：R6 文件夹黑名单、R6 Git/非 Git 快照、R6-C 事后拦截。应用与测试文件里的其余断言照常执行。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` 退出码 0，43 通过、0 失败、7 跳过。7 条均为套件的真机开关默认跳过项。
- 最终套件运行在临时源码副本，使用合成家目录、合成配置及回环假服务。首次工作区运行产生的 7 条测试审计追加记录已精确移除，保留原有记录。
- 真实模型调用 0 次。四步真机重验由 R9-L9b 接续。
