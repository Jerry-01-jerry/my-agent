# R9-W5R 只读复核

执行者：WorkBuddy · Kimi-K3.1-Pro　日期：2026-11-26

## 起因

R9-W5 发现两个发布阻塞项：异厂复核可能收到空 diff 后仍发布真实改动；凭证扫描会漏掉 2–8 MiB 文件、NUL 前缀文件及读取失败文件。R9-W5F 已针对这两项修复，本行按 `docs/review-r9-w.md` §3 复核修复是否完整、新测试是否能捕获旧缺陷，以及是否引入新逃逸。

## 改了什么

只新增本报告 `docs/review-r9-w5r.md`。未修改产品代码、测试、沙盒、界面或 `tasks/BOARD.md`；未联网、未调用模型、未读取 `.env` 或任何登录凭证。

## 结论

**W-P0-1、W-P1-1 均已关闭；未发现本轮修复引入的新 P0/P1 逃逸。** 新用例覆盖了原缺陷的关键路径，交付有明确的先红记录。本轮复跑中全部 W5F 新用例通过；两条脚本合计 38 通过、5 失败，5 个失败均由 WorkBuddy 外层嵌套 Seatbelt 的 `sandbox_apply: Operation not permitted` / exit 71 引起，不据此判定产品回归，也不把整轮写成全绿。

## 1. W-P0-1：已关闭

- 参数契约已统一：`project/run.js:3387-3392` 以 `diff: gateRes.diff` 调用，`workers/qoder-writer.js:736-739` 接收同名 `diff`；相关文件中没有残留 `diffList` / `gateDiff` 调用。
- 送审内容来自真实基线与冻结目录：`workers/qoder-writer.js:744-810` 分别构造新增、删除、修改及二进制差异。
- `project/run.js:3393-3415` 逐项核对闸门清单与送审清单的路径、状态、数量及非空 `diffText`；全部缺失、部分缺失或状态不一致都会记录 `REVIEW_DIFF_EMPTY_UNEXPECTED`，在复核前中止，且不进入发布。
- `test/r9-wiring.js:581-584` 直接断言复核 prompt 含 `math.js`、改动前 `a - b` 与改动后 `a + b`，不再只检查“调用过复核”。本轮 R9W4-4 虽最终因 exit 71 记为失败，但这些断言位于失败点 `:585` 之前，已经实际通过。
- `test/r9-wiring.js:617-618`、`:674-677`、`:701-719` 覆盖送审清单全部/部分缺失，并断言无复核、无发布；`:725-743` 覆盖新增、修改、删除、二进制和真实零改动。上述 W5F 用例本轮均通过。

## 2. W-P1-1：已关闭

- `project/candidate-gate.js:29-32` 将默认扫描上限提高到与文件上限一致的 8 MiB，并以 64 KiB 分块扫描。
- `project/candidate-gate.js:441-529` 对原始字节做宿主字面量与令牌特征扫描，保留跨块 carry 和 JWT 状态，不再因 NUL 前缀跳过；打开时使用 `O_NOFOLLOW`，并复核文件类型、链接数、大小和最终散列。
- 超限、无法安全打开、读取中断、文件生长/收缩或内容变化都会进入 `incomplete`；`:1036-1056` 将 `CREDENTIAL_SCAN_INCOMPLETE` 纳入硬拦截，`:894-901` 确认卡显示“扫描未完成”，不会误写“没有发现”。
- `test/r9-wiring.js:610-616`、`:619-723` 覆盖 2 MiB 之后且跨块的特征、接近 8 MiB 的字面量、NUL 前缀后的字面量和读取失败，并逐项断言阻断、不外送、不发布、状态与日志无明文。
- `test/r9-gate.js:294-365` 另覆盖文件/扫描上限、安全打开失败、读取中途失败、跨块 UTF-8 字面量及多块 JWT 行号。上述新增用例本轮全部通过。

## 3. 先红证据与测试有效性

`docs/handoff-r9-w5f.md:13-15` 明确记录：修复前，R9W4-4 新增 prompt 断言、R9W5F-1 至 7、R9W5F-GATE-1 至 3 全部失败；修复后对应专项通过。测试结构与旧缺陷相符：旧参数错配会使 prompt 断言失败，旧 2 MiB/二进制跳过逻辑会使凭证用例失败，旧缺失清单路径不会产生新的 `REVIEW_DIFF_EMPTY_UNEXPECTED` 阻断。

本行遵守只读约束，没有恢复旧实现独立复放红灯；因此先红证据是交付中的明确记录加测试静态核对，不冒充本轮做了变异重跑。

## 4. 新逃逸检查

未发现新的 P0/P1 放行路径。送审清单采用双向数量与逐项状态核对，不能通过空文件、额外文件、重复路径或部分缺项绕过；凭证扫描对二进制按字节检测，对 I/O 与文件变化 fail-closed。原报告中的 W-P2/P3 不在 R9-W5F 修复范围内，本次没有将其误报为已解决。

## 5. 实际测试

| 命令 | 结果 | 说明 |
|---|---:|---|
| `node test/r9-gate.js` | **26 passed / 2 failed** | R9GATE-18、19 均为嵌套 Seatbelt `sandbox_apply` 被拒、exit 71。 |
| `node test/r9-wiring.js` | **12 passed / 3 failed** | R9W4-2、4、6 均受同一 exit 71 影响；R9W5F-1 至 7 全通过。 |

两条命令各运行一次。未运行探针、`npm test`、集成测试或其他 shell 命令。

## 6. 实际读取范围

- `tasks/BOARD.md`
- `docs/review-r9-w.md`
- `docs/handoff-r9-w5f.md`
- `project/run.js` 相关片段
- `workers/qoder-writer.js` 相关片段
- `project/candidate-gate.js`
- `test/r9-gate.js`
- `test/r9-wiring.js`
- 待新增交付路径 `docs/review-r9-w5r.md`（确认原先不存在）

建议 Muse 按“两个阻塞项已关闭”验收；嵌套沙盒中的 exit 71 留待干净终端复核，不代替 R9-W6 的真机验证。
