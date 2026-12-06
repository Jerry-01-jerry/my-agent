# 交付文档：S1R（S1 内置写手真跑脚本）

> **给老板的一句终端真跑命令（直接复制运行，无需重新输 key，日志自动写入 `docs/real-run-s1.log`）：**
> ```bash
> cd ~/Desktop/my-agent && node cli/real-run-s1.js --also kimi,doubao
> ```
> （若只想先跑 DeepSeek 一家：① 空文件夹日期网页 + ② 中等项目触发压缩，可直接跑 `cd ~/Desktop/my-agent && node cli/real-run-s1.js`。）

- **行号 / 线**：`S1R`（线 B · `Antigravity · Gemini 4 Neon · High`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`

---

## 起因

S1 首审（[`docs/review-s1.md`](file:///Users/a1/Desktop/my-agent/docs/review-s1.md)）发现审查员沙箱无桌面控制权、无模型 key，无法启动 App 真机验证 `K-AW` 与 `K-AW2`。按规则 12 增补口径，由线 B 提供无头真跑脚本，直接走 `workers/` 内置写手生产链，让老板在终端一句命令即可跑出真实结果日志 `docs/real-run-s1.log`，供审查员复审。

---

## 改了什么

### 1. 新增 [`cli/real-run-s1.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s1.js)
- 不启动 Electron App，直接调用 `providers/index.js` 的 `loadHostReviewerConfig()`（正常产品读法，脚本自身绝不直接打开/打印 `.env`）与 `workers/api-writer.js` 的 `runApiWriterLoop` 生产链。
- 内置两项真机场景：
  - **用例 ①**：在系统临时空文件夹下发需求「制作显示今天日期的网页 `index.html` + `test.js` 验证脚本并通过 `node test.js`」，跑完后由宿主独立再跑一次 `node test.js` 校验真实退出码。
  - **用例 ②**：在系统临时目录复制中等项目 `Campus Ledger`（含 `AGENTS.md`、`PROJECT.md`、`src/pricing.js`、`src/ledger.js`、160 行 `src/notes.txt`、`tests/run.js`），将 `compactThresholdTokens` 调低至 `1200`（`--compact-threshold` 可调），确保中途触发上下文压缩后仍用局部编辑完成 `student` 20% 折扣改造并通过 `node tests/run.js`。
- 支持 `--also kimi,doubao`（或多次 `--also`）对其它厂商各追加跑一次用例 ①；支持 `--primary <id>`、`--log <path>`、`--keep-temp`、`--stub`（仅用于无 key 环境自测）。
- 按规则 12 格式将完整结果写入 `docs/real-run-s1.log`：Node 版本、总览表、每用例做了什么、生成/保留文件清单、真实模型回显（`observedModel`）、改文件格式、压缩记录、测试退出码、轮数、Token 与估算花费、脱敏后的报错原文。

### 2. 新增 [`test/s1r-real-run.js`](file:///Users/a1/Desktop/my-agent/test/s1r-real-run.js)
- 顶部加载 `require('./_isolate-env')`，含 `require.main` 直跑入口与计数输出；用桩模型自证 `cli/real-run-s1.js` 跑通 `deepseek` 用例 ①+②（含触发压缩）及 `--also kimi,doubao`，并验证输出日志包含全部必填字段且零密钥泄露。

---

## 正式代码调用点（非 `test/`，按 K-JX ① 核对）

| 新模块 / 导出 | 正式代码调用文件 | 行号 |
|---|---|---|
| `cli/real-run-s1.js` 独立 CLI 入口调用 `providers/index.js:loadHostReviewerConfig`、`getApiWriterProvider` 与 `workers/api-writer.js:runApiWriterLoop` | [`cli/real-run-s1.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s1.js#L13-L16) / [`cli/real-run-s1.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s1.js#L283-L459) | L13–L16, L283–L459 |

---

## 桩模型自证与测试证据

1. **S1R 专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/s1r-real-run.js`）：
   - **`2 passed, 0 failed`**
2. **CLI 入口桩自证**（`env -u ELECTRON_RUN_AS_NODE node cli/real-run-s1.js --stub --also kimi,doubao --log /tmp/s1r-smoke.log`）：
   - **`4 passed, 0 failed`**（`case1-deepseek` exit=0、`case2-deepseek` exit=0 且 `compactions=1`、`case1-kimi` exit=0、`case1-doubao` exit=0）。
3. **全量单元测试**（`env -u ELECTRON_RUN_AS_NODE npm test`）：
   - **`933 passed, 0 failed`**

---

## 修复记录（15:18：`--also kimi,doubao` 零输出静默退出不写日志）

### 根因
- [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L110-L133) 的 `defaultSleep(ms, signal)` 在 `setTimeout` 后误调了 `timer.unref?.()`。
- 单独跑 DeepSeek（`node cli/real-run-s1.js`）时 `minCallIntervalMs = 0`，`defaultSleep` 直接返回已解决 Promise，没有触发定时器，因此顺利跑通。
- 加上 `--also kimi,doubao` 后，Kimi 执行第 1 轮工具调用完、准备进入第 2 轮时，`enforceProviderCallPace` 为遵守 Kimi ≥25 秒间隔而 `await defaultSleep(waitedMs)`；此时独立 CLI 进程内没有任何其它 ref 的事件循环句柄，`timer.unref()` 导致 Node.js 判定事件循环已排空，直接在 `await` 半途以退出码 `0` 静默退出——后续所有用例、`console.log` 与 `fs.writeFileSync('docs/real-run-s1.log', ...)` 全都未执行。

### 修法
1. **[`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L126-L132)**：移除 `defaultSleep` 中的 `timer.unref?.()`（该定时器在超时或 `signal.abort` 时均会 `clearTimeout`，不会泄漏句柄），确保独立 CLI 进程等待 Kimi 间隔时保持事件循环存活。
2. **[`cli/real-run-s1.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s1.js#L522-L674)**：
   - 每条用例开始与结束即时打印终端进度（Kimi 额外提示「遵循 ≥25s 间隔，请稍候」），不再长时间无输出；
   - 每条用例独立 `try/catch` 兜底为脱敏 `FAIL` 记录，且每跑完一条即增量刷新 `docs/real-run-s1.log`；
   - `main()` 增加 `beforeExit` 与顶层异常落盘兜底，任何情况下都必打印结果或报错并写日志。

### 回归测试
- [`test/s1r-real-run.js`](file:///Users/a1/Desktop/my-agent/test/s1r-real-run.js)：新增「`S1R ③` 独立子进程跑 `--also kimi,doubao --min-interval-ms 120` 真实经过 `defaultSleep` 绝不静默退出、必打印结果并写日志」与「`S1R ④` 缺 key 场景必打印 `NO_KEY` 并写日志」两条回归测试，实跑 **`4 passed, 0 failed`**。

---

## 补充加固记录（18:02，线 D 接手 B4 前顺手补齐）

### 根因
1. `parseCliArgs` 仅处理空格分隔参数（`--also kimi,doubao`），若终端传入 `--also=kimi,doubao` 等号形式会被静默忽略；
2. 若在 `runRealRunS1()` 进入首条用例前（如配置加载或未捕获异步异常、收到 `SIGINT`/`SIGTERM`）发生中断，脚本尚无启动横幅与初始日志文件，仍可能出现零输出或无日志退出；此外 `main()` 末尾调用 `process.exit(1)` 在部分非 TTY 管道下可能截断未冲刷的 stdout。

### 修法
1. [`cli/real-run-s1.js`](file:///Users/a1/Desktop/my-agent/cli/real-run-s1.js)：
   - `parseCliArgs` 补齐 `--also=` / `--primary=` / `--log=` / `--compact-threshold=` / `--min-interval-ms=` 等号写法；
   - `main()` 启动首行即打印运行横幅并落初始状态到 `docs/real-run-s1.log`，同时挂接 `beforeExit`、`uncaughtException`、`unhandledRejection`、`SIGINT`、`SIGTERM` 五重兜底写日志；正常结束改用 `process.exitCode = 1` 让 stdout 完整冲刷后再退出。

### 回归测试
- `test/s1r-real-run.js` + `test/b4-cli-toolbox.js` 覆盖 `--also=kimi,doubao` 等号参数与零输出兜底校验。

