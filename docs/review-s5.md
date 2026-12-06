# S5 审查报告（B1 + BX + B2）

Node 版本：v24.22.1（同 `docs/real-run-s5.log`）

结论：发现 **P1 × 2、P2 × 2**。真跑日志三项虽均为 PASS，但没有覆盖下述正式用户链路。

## P1-1：MCP 只验证了独立客户端，正式项目写手和负责人实际上都不能用

**用户现象：** 在设置里添加 MCP、点“测试连接”可以成功，但让项目写手或负责人使用该 MCP 时，工具根本不会出现；配置成功不代表功能可用。

**定位与证据：**

- 正式功能执行链 `project/feature-members.js:45-49` 调 `runApiWriterLoop` 时显式传入 `enableMcp: false`，因此即使用户已经保存并启用 MCP，项目内置写手也不会加载它。
- 终端正式入口同样在 `cli/my-agent.js:477-502` 显式传入 `enableMcp: false`。
- 负责人链 `project/run.js:5181-5188` 只向模型发送普通 `projectChat` 消息；`project/` 中没有 `createMcpToolSession` 或等价的 MCP 工具执行接入口，负责人无法完成 B1 要求的 MCP 工具循环。
- `cli/real-run-s5.js:41-48` 只是直接调用 `testMcpServer` 和 `createMcpToolSession` 读文件，没有经过项目写手或负责人；BX 段还在 `cli/real-run-s5.js:113-122` 再次设置 `enableMcp: false`。所以日志中的 `B1-MCP PASS` 不能证明用户可用。

**影响：** B1 的核心承诺“内置写手与负责人能用用户配置的 MCP”在正式用法下不成立。

## P1-2：本地余额估算没有生产记账，豆包“本月 0 次”确为漏记

**用户现象：** 豆包、智谱、Gemini 等走本地估算的厂商，真实调用后仍显示本月 0 次、约 ¥0.00。

**本次复核确认：** `docs/real-run-s2.log:67-177` 记录了 12-04 上午 S2 真跑中豆包写手的 **11 次**真实调用，合计 **49,444 输入 token、1,453 输出 token**。按 `ipc/balance.js:33-48` 当前豆包费率估算约为 **¥0.0425（页面应约显示 ¥0.04）**，不应是 0 次、¥0.00。

**根因：**

- `ipc/balance.js:111-132` 虽有 `recordUsage`，`ipc/balance.js:250-258` 也暴露了 `balance:record` IPC，但全仓生产代码没有任何调用方；真正调用它的只有 `test/b2-keys-balance.js:258-260` 的手工测试。
- 实际请求终点 `providers/chat-completions.js:368-383,496-500` 只通知既有 quota observer，没有把成功响应的 `usage` 写入 B2 余额服务；`main.js:3677-3680` 也只是注册余额 IPC，没有接记账钩子。
- S5 真跑在 `cli/real-run-s5.js:132-150` 使用新建临时目录里的空 `est.json`，必然从 0 开始；通过条件仅检查 key 列表、余额接口返回和向导数量，没有先记录再读取，更没有核对真实持久化账本。因此漏记时仍会错误 PASS。

**影响：** B2“其余厂商按本地调用计数和 token 估算”的功能整体未接入，所有这类厂商的月调用数与费用都不可信。

## P2-1：设置页与余额服务字段不一致，估算金额即使记上仍显示“—”

**用户现象：** 设置页的非 DeepSeek/Kimi 厂商余额区域拿不到估算金额；修复漏记后，用户仍看不到已记录的估算结果和调用次数。

**定位与证据：**

- 服务端 `ipc/balance.js:205-221` 返回 `estimatedSpendYuan`、`calls`、`inputTokens`、`outputTokens`、`displayText`。
- 设置页 `ui/settings/settings.js:398-414` 却读取不存在的 `estimatedCostCny` 或 `display`，没有读取 `estimatedSpendYuan` / `displayText`，因此保持初始值 `balNum = '—'`。
- 页面也没有渲染服务端返回的 `calls`；`ui/settings/preload.js:29-31` 只提供查询和重置，没有另一条用户侧展示路径弥补。

**影响：** 余额 IPC 与真实设置界面未对齐，真跑脚本直接打印 `displayText`，绕过了用户实际看到的字段错配。

## P2-2：BX 的“先只读规划”和“只读子任务”在正式项目链未生效

**用户现象：** 普通项目的大改动仍直接进写入循环，不会先进行 BX 承诺的只读方案阶段；写手也无法派发只读子任务协助跨文件排查。

**定位与证据：**

- `workers/api-writer.js:1553` 将 `planFirst` 默认设为 `false`，`workers/api-writer.js:1746-1749` 只有调用方显式传 `planFirst` / `task.planFirst` / architect 参数才进入只读规划。
- 正式项目调用点 `project/feature-members.js:45-49` 没传任何规划参数，反而显式传 `allowSubtask: false`，所以两项能力在项目写手中都不会出现。
- CLI 只有用户额外指定 `--plan-first` 或 `--leader` 才启用规划（`cli/my-agent.js:91-94,477-492`），并不是“大改动自动先计划”。
- `cli/real-run-s5.js:61-129` 只验证项目地图、todo 和测试通过，没有触发 `planFirst`、`spawn_subtask` 或相应的正式项目入口。

**影响：** BX 基础改写可运行，但两项面向长任务/大改动的关键改进在用户正常使用时不生效。
