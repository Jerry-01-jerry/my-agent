# R8-DM：R8-K Kiro 复核适配器只读复核

- 复核者：Manus（Manus 2.0 Lite）
- 日期：2026-11-25
- 复核范围：`docs/handoff-qoder-r8-k.md`、`workers/kiro.js`、`workers/cli-review-common.js`，并只读查看 `providers/openai.js` 的 PATH 构造和 `test/round7d.js` 的相关回归断言。
- 操作边界：只读静态检查；未运行 npm、Codex、Kiro 或其他命令；未读取 `.env`、`~/.codex`；未更改代码或任务看板；未进行真实模型调用。

## 总结

未发现 P0。发现 1 项 P1：`extraArgs` 可以在固定模型参数之后追加另一组 `--model auto`，当前 argv 校验不会拒绝，因而“任何分支都不会出现 auto 模型”的保证不成立。另记录 2 项 P2：畸形/未知输出事件采取忽略而非失败关闭；全局 MCP 没有逐次运行级关闭机制，当前只依赖空 cwd、机器当前 MCP 为空和运行后拒收工具事件。

## 发现

### P1 — `extraArgs` 可追加 `--model auto`，绕过固定模型

**位置：** `workers/kiro.js:106-135`（尤其 132-135）；校验逻辑 `workers/kiro.js:67-100`；对应测试 `test/round7d.js:343-372`。

`buildKiroReviewArgv()` 先加入固定的 `--model claude-sonnet-4.5`，之后把调用者提供的 `extraArgs` 原样追加，再调用 `assertSafeKiroArgv()`。该校验检查危险权限参数、引擎和 `--trust-tools`，但没有禁止额外的 `--model` 参数或检查模型参数只能出现一次。因此 `extraArgs: ['--model', 'auto']` 或 `extraArgs: ['--model=auto']` 可通过现有校验；生成的 argv 中会同时出现固定模型和 `auto`。若 CLI 按常见的重复选项规则采用后出现值，就会运行 auto 模型，厂商归属可能不确定。即使不依赖 CLI 的覆盖规则，当前构造器也已经不能保证 argv 中永不出现 auto。

测试只断言 `buildKiroReviewArgv({ model: 'auto' })` 会抛错（`test/round7d.js:372`），没有覆盖通过 `extraArgs` 注入重复模型参数的情况。

**建议：** 不接受 `extraArgs` 中的模型选择参数，或对最终 argv 做严格 allowlist 校验：要求恰好一个 `--model`，且值只能是 `claude-sonnet-4.5`；为分离参数和 `--model=...` 两种写法各加回归断言。若该适配器不需要扩展参数，最安全的是移除该扩展入口。

### P2 — 畸形 JSONL 行和未知事件不会失败关闭

**位置：** `workers/kiro.js:204-216`、`workers/kiro.js:218-234`、`workers/kiro.js:338-358`；事件检测 `workers/kiro.js:138-198`。

解析器遇到不能解析的 JSONL 行时静默忽略（`catch (_) {}`）。事件检测也只拒收已识别的事件类型/字段。若输出中有一行畸形或未来版本新增的工具/权限事件结构被忽略，而同一输出仍含可解析且正常的 `runFinished.finalText`（或其他正文事件），后续可能继续以该正文返回成功。现有测试覆盖了已知的 `tool_call`、`tool_call_update`、`session/request_permission` 和真实信封 `tool_call`，但未覆盖畸形事件行与未知事件结构。

这不是对当前 kiro-cli 3.6.0 已实际输出未知格式工具事件的断言；属于协议演进/损坏输出时的 fail-open 边界。

**建议：** 对无法解析的非空事件行，或带 ACP/工具/权限特征但不符合已知 schema 的事件，拒收本次复核（`BAD_RESPONSE` 或 `TOOLS_UNSUPPORTED`）；加入“畸形工具事件后跟有效 finalText 仍必须失败”的纯假输出回归。若为了容忍普通非 JSON 文本而需跳过行，应明确区分普通诊断文本与事件流损坏。

### P2 — 全局 MCP 未被逐次运行禁用，当前是有披露的剩余风险

**位置：** `workers/kiro.js:120-135`、`workers/kiro.js:481-505`；通用运行器 `workers/cli-review-common.js:364-384`、`workers/cli-review-common.js:433-439`；交付说明 `docs/handoff-qoder-r8-k.md:36-39, 51-53`。

调用确实在新的空临时 cwd 中启动，且默认传 `--trust-tools=`；已知工具调用/权限事件会在采纳结果前拒收。可是适配器没有传入单次运行的 MCP 禁用参数，也没有在启动前检查或屏蔽全局 MCP 配置。通用环境白名单仍传入 `HOME`（`workers/cli-review-common.js:65-85`），空 cwd 主要隔离工作区级配置，不能证明全局 MCP 不会被 CLI 发现或初始化。交付记载本机 `kiro-cli mcp list` 当前为空，这降低了当前环境风险，但不覆盖以后新增全局 MCP 的情形；事后拒收事件也不能等同于 MCP 服务从未启动。

**建议：** 保留当前确认卡/文档中的显式风险提示；在可行时增加启动前检查并在发现全局 MCP 时拒绝运行，或采用经官方验证的隔离方式。任何改动都应避免读取凭据内容，并为配置非空时“零模型调用、零 MCP 调用/启动”的行为加隔离测试。当前发现与交付 §六 O-2 一致，属于已披露、尚未消除的风险，不是对本机当前存在 MCP 服务的指控。

## 指定重点逐项结论

1. **argv 危险参数/模型：** 默认构造参数固定使用 `claude-sonnet-4.5`、`--agent-engine v2`、`--trust-tools=`；检查会拒绝 `--trust-all-tools`、`--trust-workspace`、`--cloud`、`--agent`、`--v3`、已列出的 resume 参数等。但 `extraArgs` 可追加重复模型参数，见 P1。`--resume*` 当前按列举的 `--resume`、`--resume-id`、`--resume-picker` 等精确项拒绝，不是任意前缀匹配；未知形式是否被 CLI 拒绝，静态检查无法确认。
2. **工具/权限事件：** 已知 ACP `tool_call` / `tool_call_update`、JSON-RPC `session/request_permission` 及多种常见字段形式会触发 `TOOLS_UNSUPPORTED`；当前代码不是对所有未来/畸形事件的 fail-closed 处理，见 P2。
3. **环境变量/key：** 静态代码未见将 `process.env` 整体传给子进程。`buildCliReviewerEnv()` 只构造 `PATH`、`LANG`、`HOME`、`LC_ALL`、临时目录变量；可选 `extraSafeEnv` 会按名称过滤 `key/token/secret/auth/proxy` 等变量。Kiro 当前调用没有额外传入 `extraSafeEnv`。因此没有发现 API key/token 值直接从父进程环境泄到 Kiro 子进程的路径。需区分的是，`HOME` 和包含用户级 bin 目录的 `PATH` 仍提供用户环境的路径上下文，CLI 可能据此读取自身登录态/全局配置；这不是“key 环境变量被透传”的证据，也不等于进程受到文件系统沙箱约束。
4. **QUOTA / RATE_LIMIT / 地区不可用：** 静态检查未发现明确误判。地区正则在通用错误分类之前处理，匹配地区不可用时返回 `QUOTA`、403 和换复核者提示；通用分类能识别额度/余额/402、429/限流，AUTH 与 503 过载也有路径。交付和假输出测试覆盖了代表性样例；未对供应商所有可能措辞做穷举验证。
5. **全局 MCP：** 当前机器据交付记录没有全局/工作区 MCP 配置；代码层未逐次禁用全局 MCP，按 P2 作为已披露的剩余风险记录。

## 本次积分

- Manus 积分：当前会话未向我提供可核实的积分计量值，故无法如实报出具体数字；不猜测或虚报。
- Kiro credits：本次复核没有真实 Kiro 调用，消耗 **0 credits**。
