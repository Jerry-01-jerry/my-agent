# B4 交付说明：终端 CLI（`cli/my-agent`）+ 工具箱内置写手集成 + `cli/real-run-s1.js` 加固

## 老板终端真跑命令（S6 整体真跑：终端 CLI + 工具箱 + 外部软件，输出写 `docs/real-run-s6.log`）

> 沙箱无外网/无真实 key，请在宿主终端直接执行下面一条命令（走产品正常 key 读法，不需再输 key；先做空目录网页交付，再用内置工具箱做 PPT，并附带检测本机外部软件状态，结果汇总写入 `docs/real-run-s6.log`）：

```bash
cd ~/Desktop/my-agent && node cli/my-agent.js -p "在当前空文件夹做一个显示今天日期的网页 index.html，并用 create_pptx 生成一份 3 页介绍 my-agent 的 demo.pptx" --dir /tmp/my-agent-s6-demo --provider deepseek --log docs/real-run-s6.log
```

> 若想先在无 key 情况下用桩模型演练整条链（验证红线 y/n 确认与工具箱落盘）：
> ```bash
> cd ~/Desktop/my-agent && node cli/my-agent.js -p "做一份演示文稿 PPT" --dir /tmp/my-agent-s6-stub --stub --log docs/real-run-s6.stub.log
> ```

> 顺手复验 `cli/real-run-s1.js --also kimi,doubao`（任何情况下均打印进度/报错并写 `docs/real-run-s1.log`）：
> ```bash
> cd ~/Desktop/my-agent && node cli/real-run-s1.js --also kimi,doubao
> ```

---

## 起因
第十三阶段 `B4`（18:02 从线 B 移交线 D）包含三件事：
1. 先顺手加固 `cli/real-run-s1.js` 的 `--also kimi,doubao`，保证任何情况下（含等号参数、未捕获异常、信号中断、事件循环排空）都必打印结果或报错并写入 `docs/real-run-s1.log`，并在 `docs/handoff-s1r.md` 末尾补齐「根因/修法」；
2. 实现 `cli/` 下 `my-agent` 终端 CLI，复用 `workers/`、`providers/` 与负责人规划链，支持交互模式（REPL）与非交互模式（`my-agent -p "需求" --dir 文件夹`），删除/花钱/合并全部在终端问 `y/n`；
3. 顺着 `workers/api-writer.js` 中已有的工具箱注册继续补齐并端到端测试通过（不重写已有代码）。

## 改了什么

### 1. 加固 `cli/real-run-s1.js` 并补充 `docs/handoff-s1r.md`
- `cli/real-run-s1.js`：
  - `parseCliArgs` 补齐 `--also=kimi,doubao`、`--primary=`、`--log=`、`--compact-threshold=`、`--min-interval-ms=` 等号参数写法；
  - `main()` 启动首行即打印运行横幅并落初始状态头到 `docs/real-run-s1.log`，并挂接 `beforeExit`、`uncaughtException`、`unhandledRejection`、`SIGINT`、`SIGTERM` 五重兜底写日志，结束时使用 `process.exitCode = 1` 避免截断 stdout。
- `docs/handoff-s1r.md`：末尾补充 18:02 根因、修法与回归测试说明。

### 2. 新增终端 CLI（`cli/my-agent.js`、`cli/my-agent`）
- `cli/my-agent.js`（及可执行入口 `cli/my-agent`）：
  - **非交互模式**：`node cli/my-agent.js -p "需求" --dir <文件夹>`，支持 `--provider`、`--leader`（开启负责人只读先规划）、`--model`、`--plan-first`、`--plan-only`、`--max-spend-fen`、`--log`、`--stub`、`--yes`。
  - **交互模式（REPL）**：直接 `node cli/my-agent.js [--dir <文件夹>]` 进入多轮交互，支持直接输入需求与 `/help`、`/dir`、`/provider`、`/status`、`/external`（复用 `ipc/external.js` 探测结果）、`/exit`。
  - **私有副本隔离 + 终端红线 `y/n` 确认**：写手只写系统临时私有副本（复制时自动跳过 `.env`、敏感文件、`.git`、`node_modules` 与符号链接）；完成后比对真实差异：
    - **花钱确认**：付费生图（`confirmPaidImage`）与单轮估算花费超阈值（`--max-spend-fen`）均在终端问 `y/n`，拒绝则拦截；
    - **删除确认**：检测到文件删除时单独列出待删文件并问 `y/n`（即使传 `--yes` 删除仍必问），拒绝则保留原文件；
    - **合并确认**：展示新增/修改/删除清单并问 `y/n`，拒绝则目标目录零写入。

### 3. 补齐内置写手工具箱注册（`workers/api-writer.js`）
- 保留线 B 之前已在 `workers/api-writer.js` 中完成的 `TOOLBOX_TOOL_DEFS` 与 `createToolboxExecutor` 注册，不重写；
- 在 `buildWriterSystemPrompt()` 补充内置工具箱能力说明（`create_pptx`、`create_report`、`generate_image` 及付费红线），并在 `module.exports` 补充导出 `TOOLBOX_TASK_CAPABILITIES`。

### 4. 专项测试（`test/b4-cli-toolbox.js`）
- 新建 `test/b4-cli-toolbox.js`（首行 `require('./_isolate-env')`，含 `require.main` 直跑入口与计数输出），覆盖：
  1. S1R `--also=kimi,doubao` 等号参数与独立子进程必打印写日志回归；
  2. 工具箱注册进内置写手端到端验证（`create_pptx` 生成 `hnust.pptx`、`create_report` 生成 `summary.docx`、`generate_image` 付费档触发 `confirmPaidImage` 红线拦截）；
  3. 终端 CLI 非交互模式合并 `y/n`（拒绝零写入、同意落盘并写日志）；
  4. 终端 CLI 删除红线、花钱超预算红线与工具箱直出 PPT；
  5. 终端 CLI 交互模式（REPL）命令流验证。

## 测试结果
- 运行环境：Node `v24.22.1`（线 D 沙箱不执行宿主外网真跑与全量 `npm test`，仅执行语法检查与专项单测）。
- 语法检查：`node --check cli/real-run-s1.js cli/my-agent.js workers/api-writer.js test/b4-cli-toolbox.js` → 退出码 `0`。
- 专项单测：
  - `node test/s1r-real-run.js` → **`4 passed, 0 failed`**
  - `node test/b4-cli-toolbox.js` → **`5 passed, 0 failed`**

## 遗留
1. 宿主真实 API 跑终端 CLI（生成 `docs/real-run-s6.log`）与 `cli/real-run-s1.js --also kimi,doubao` 需老板在宿主终端执行文首命令。
2. S6 覆盖的 `B3`、`B4`、`B6` 现已全部完成，已在 `tasks/BOARD.md` 将 `S6` 置为 `可审`。
