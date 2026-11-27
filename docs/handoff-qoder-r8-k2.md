# R8-K2 交付：修 Manus R8-DM 复核发现（kiro.js P1/P2 + MCP 预检 + unref 清理遗留）

- 谁：Qoder（Qwen4-Max，高）
- 日期：2026-11-25（20:57 开板后开工）
- 依赖：R8-A4 已验收；与 R8-E 文件不重叠
- 结论：四项全部先复现再修、各配回归。**单测 182/182，集成 39/39 + 6 跳过**。本行零真实模型调用（只跑过 kiro-cli 本地只读 `mcp list`，0 credits）；未读 .env / ~/.codex / 任何凭据内容；未改任何 CLI 全局配置。

## 一、实际改动文件

| 文件 | 改动 |
|---|---|
| workers/kiro.js | ① 移除 extraArgs 入口 + assertSafeKiroArgv 恰好一个 --model 且值固定；② 事件流 fail-closed（畸形事件行拒收 + 工具/权限特征泛化拒收）；③ 复核派发前只读 MCP 预检（非空/无法确认 → 零调用拒绝）；④ 探活清理改用 killCliProcGroup |
| test/round7d.js | 旧 extraArgs 断言改为对最终 argv 的 assertSafeKiroArgv 断言；两个假 kiro-cli 补 mcp list 分支；新增 R8-K2 回归测试块（P1 双写法/重复/缺值、P2 畸形行/未知 schema/诊断文本不误伤、MCP 非空/失败/超时/stderr 空清单、独立脚本探活必 resolve + 杀清抗 SIGTERM 孙进程） |
| test/integration.js | 仅 RUN_REAL_KIRO 冒烟段：spawn 计数口径改为只计 chat（MCP 预检是本地只读命令），新增「预检至少跑过 1 次」断言。本行未跑该冒烟 |

未改（mtime 核对）：workers/cli-review-common.js（15:42，仅 import）、project/run.js（16:00）、workers/codex.js（14:11）、其余 workers/*。无残留进程（pgrep fake-kiro/kiro-cli exit=1）；复现用临时目录已删。

## 二、先复现再修（修前输出均为真实运行结果）

### P1 — extraArgs 注入第二个 --model（Manus 报告属实）

修前复现（纯假参数，零调用）：

```
buildKiroReviewArgv({ extraArgs: ['--model', 'auto'] })
→ ["chat","--no-interactive","--model","claude-sonnet-4.5",…,"--model","auto"]  通过校验（BUG）
buildKiroReviewArgv({ extraArgs: ['--model=auto'] }) → 同样通过（BUG）
```

调用方排查：全仓 grep `extraArgs`，除 kiro.js 内部与测试外**无任何调用方**（run.js 只传 model，与 R7C-E O-c 记录一致）→ 按任务要求**移除该入口**（buildKiroReviewArgv 参数与 reviewChat options.extraArgs 都删）。

修复（防御纵深，两层）：
1. extraArgs 入口移除，argv 只由固定参数构成；
2. `assertSafeKiroArgv` 新增强校验：最终 argv **恰好一个 --model**（分离写法取下一参、`--model=` 写法取等号后值，两种都查），值必须恰为 `claude-sonnet-4.5`；缺 --model、--model 无值、重复（哪怕重复的是固定模型）一律抛错。

修后：三种注入全部拒绝；`buildKiroReviewArgv({ extraArgs: […] })` 返回与 base 完全一致的 argv（入口已不存在）。

### P2 — 畸形/未知事件 fail-open（Manus 报告属实）

修前复现（纯假输出）：

```
截断的 tool_call 事件行 + 有效 runFinished.finalText → ok=true（BUG）
未知 schema {"sessionUpdate":"tool_invocation_v2","toolName":"fs_read"} + 有效 finalText → ok=true（BUG）
```

修复：
1. **事件流损坏 vs 普通诊断文本区分**：以 `{`/`[` 开头的非空行视为事件行，必须解析为 JSON 对象；解析失败（截断/畸形）或解析结果非对象（数组/标量）→ 立即 `BAD_RESPONSE` 拒收，即使同批输出含有效 finalText。其余非空行视为普通诊断文本跳过（回归断言不误伤）。
2. **工具/权限特征泛化（覆盖未来未知 schema）**：type/method 含 tool/permission（不区分大小写）即拒收；sessionUpdate 归一化后含 tool/permission 即拒收（原只认 tool_call/tool_call_update 等列举值）；ev 顶层、ev.data、update 对象的**键名**含 tool/permission 特征（如未知类型带 toolCallId）也拒收。已知正常信封（runStarted/metadata/sessionUpdate/agent_message_chunk/agent_thought_chunk/plan/runFinished/result 等）逐一对过，无误伤。

修后：畸形行 → BAD_RESPONSE；未知工具事件/未知权限 method/未知类型带 toolCallId → TOOLS_UNSUPPORTED；诊断文本 + 有效事件 → 正常 ok。

### ③ 全局 MCP 启动前只读检查（可行，已做）

只读研究（实测命令与输出）：

```
$ kiro-cli mcp list --help
Usage: kiro-cli mcp list [OPTIONS] [SCOPE]
Arguments: [SCOPE]  [possible values: default, workspace, global]

$ kiro-cli mcp list        # 空临时 cwd，exit=0，约 2.4s（冷启动），零模型调用
🤖 default:
  kiro_default
    (empty)
📄 workspace:
  kiro_help
    (empty)
  kiro_planner
    (empty)

$ kiro-cli mcp list global # exit=0
No MCP server configurations found.
```

**实现中发现并修掉一个实测坑**：非 TTY（子进程管道）下 `mcp list` 把清单写 **stderr**、stdout 为空（手动终端跑是 stdout）。首版只读 stdout 导致真实预检误报「非空」；已改为 stdout+stderr 合并判断，两边都空仍按「无法确认」fail-closed。配回归（假 CLI 空清单写 stderr → 判空放行、chat 恰一发）。

实现（`assertKiroMcpEmpty`，reviewChat 派发前调用）：
- 并行跑 `mcp list`（default+workspace）与 `mcp list global`，各 10s 超时（可经 createKiroReviewer mcpTimeoutMs 注入）；空临时 cwd、buildCliReviewerEnv 零 key 白名单、detached、超时/结束 killCliProcGroup 杀清；
- 空判定 fail-closed：只认「No MCP server configurations found.」或「agent 名行紧跟 (empty)」的成对结构；任何 agent 块非 (empty)、奇数行、无法识别的输出 → 按非空处理；
- **配置非空 → 零 chat 调用拒绝**（TOOLS_UNSUPPORTED，detail 明示 MCP 非空）；命令失败/超时/无法确认 → 同样零调用拒绝（CLI_FAILED）；
- 不读任何凭据文件内容，只依赖 CLI 自身只读 list 输出；不改全局配置。

回归：非空 → TOOLS_UNSUPPORTED 且 call log 零 chat；exit 1 → CLI_FAILED 零 chat；挂起（600ms 超时）→ CLI_FAILED 零 chat 且 pgrep 无残留；stderr 空清单 → 放行。真实 kiro-cli 预检通过（约 170ms，热启动）。

### ④ kiro.js:417 旧 unref killProcAndWait（R8-A4 遗留）

修前复现（假 CLI：whoami 派生一个 `trap '' TERM` 的同组孙进程后退出；独立 runner 脚本无其他 keepalive）：

```
$ node repro4.js
repro exit=0        # 无任何 RESOLVED 输出 —— await 永不返回、进程静默退出（BUG）
孙进程 27215 仍存活（BUG：残留进程）
```

修复：移除 `require('../providers/openai').killProcAndWait`，探活 finish 改用 cli-review-common 的 `killCliProcGroup`（全 ref'd 定时器 + hardTimer 必定 resolve；只 import，未改该文件）。

修后同一复现脚本：

```
RESOLVED {"authKind":"cli","available":true}
repro exit=0
孙进程已被杀清 ✓
```

回归（round7d.js R8-K2 块第 4 段）：在单测里真实 spawn 一个独立 node runner（事件循环无 keepalive），断言输出含 RESOLVED、available:true，且抗 SIGTERM 的同组孙进程被杀清（轮询 kill(pid,0) 至 ESRCH）。

## 三、测试结果

- `npm test` → **182 passed, 0 failed**（基线 181 + 新增 R8-K2 测试块 1 条，内含 P1/P2/MCP/④ 全部回归断言）。
- `npm run test:integration` → **39 passed, 0 failed, 6 skipped**（RUN_REAL_CLI/RUN_REAL_CODEX/RUN_REAL_ZHIPU/RUN_REAL_KIRO 默认跳过，与基线一致）。
- 本行**零真实模型调用**：未跑 RUN_REAL_KIRO 冒烟、未跑 bakeoff；真实 kiro-cli 只跑过本地只读 `mcp list`（研究 3 次 + 预检验证 2 次），0 credits。
- 无残留进程；复现临时目录已删；未读 .env、未读 ~/.codex、未读凭据内容、未改 kiro/任何 CLI 全局配置。

## 四、剩余风险与观察（交 Muse）

- O-1：MCP 预检 fail-closed 的代价——若未来 kiro-cli 改版 `mcp list` 输出格式或命令，预检会「无法确认」而拒绝复核（安全方向），需跟进适配器；每次复核增加约 0.2s（热）~2.4s（冷启动）本地开销，零额度。
- O-2：可用性面板仍只按 whoami 判「就绪」，不反映 MCP 非空；MCP 非空时面板就绪但派发即被零调用拒绝（复核池自动换下一家）。如需面板提前提示，另开一行。
- O-3：RUN_REAL_KIRO 冒烟的 spawnCount 口径已改为只计 chat（MCP 预检为本地只读 spawn），下次真机跑冒烟时按新口径核对；本行未跑。
- O-4：`assertSafeKiroArgv` 现在要求 argv 必须含恰好一个固定 --model——直接调用该导出函数做校验的其他代码（当前全仓仅 kiro 内部与测试）需带完整 argv。