# K-AW 交付：内置写手与盲测员（任何 API 模型贴 key 即当写手）

## 起因

此前能写项目文件的只有本机外部 CLI（Codex 已真机验；DSH 未真机验，且 12-03 考卷实跑中启动即崩），而 `providers/` 里的 DeepSeek、Kimi、豆包、Gemini、智谱等 API 模型只能回文字。没有 ChatGPT 订阅或外部 CLI 起不来的用户就没有写手可用。按老板 12-03 13:35/13:39 口径，my-agent 自己就是 harness，内置写手为默认写手：用户无需安装任何外部 CLI，只需贴 API key 即可让任意支持工具调用的 API 模型当写手/盲测员。

## 改了什么

### 1. `providers/`（工具调用支持、真实模型回显、自定义 OpenAI 兼容接入）

- [`providers/chat-completions.js`](file:///Users/a1/Desktop/my-agent/providers/chat-completions.js)：
  - `chatCompletions()` 在 SSE 流解析中采集服务端真实返回的 `json.model`（`observedModel`，绝不从请求参数回填）与 `json.usage`（`inputTokens`/`outputTokens`/`totalTokens`），支持 `options.toolChoice` 与测试用 `fetchFn` 注入。
  - `normalizeHttpError()` 新增 400 明确不支持 `tools`/`function_calling` 的错误归一化为 `ErrorCode.TOOLS_UNSUPPORTED`。
  - 新增并导出 `createOpenAICompatibleProvider(spec)` 工厂，支持任意自定义 OpenAI 兼容接口接入（不读 `.env` 兜底，默认支持工具调用，`supportsToolCalls: false` 时拒收工具请求）。
- [`providers/deepseek.js`](file:///Users/a1/Desktop/my-agent/providers/deepseek.js)：导出 `DEFAULT_MODEL`、`supportsToolCalls: true` 与 `replayAssistant`（如存在 `reasoning_content` 则回灌）。
- [`providers/kimi.js`](file:///Users/a1/Desktop/my-agent/providers/kimi.js)：导出 `DEFAULT_MODEL`、`MIN_CALL_INTERVAL_MS = 25000`、`supportsToolCalls: true`。
- [`providers/doubao.js`](file:///Users/a1/Desktop/my-agent/providers/doubao.js)：导出 `supportsToolCalls: true`。
- [`providers/gemini.js`](file:///Users/a1/Desktop/my-agent/providers/gemini.js)：新增项目专用配置与调用 `getProjectConfig`、`getProjectAvailability`、`projectChat`（绝不触发 `.env` 兜底），导出 `DEFAULT_MODEL`、`supportsToolCalls: true`。
- [`providers/zhipu.js`](file:///Users/a1/Desktop/my-agent/providers/zhipu.js)：
  - **保留**原有纯文本复核 `createZhipuReviewer` / `defaultInstance`（`supportsToolCalls: false`，严禁工具调用，旧期望一条不改）。
  - 新增写手专用工具调用通道 `createZhipuToolChat` / `defaultToolChat` / `projectToolChat` / `replayAssistant`（保留官方主机白名单 `open.bigmodel.cn`、`redirect: 'error'`、并发=1 串行队列、官方错误码分类、两段式密钥脱敏、真实 `observedModel` 回显与 `tool_calls` 完整性校验）。
- [`providers/index.js`](file:///Users/a1/Desktop/my-agent/providers/index.js)：
  - `loadHostReviewerConfig()` 补读 `GEMINI_API_KEY`（及 `GEMINI_BASE_URL`/`GEMINI_MODEL`，仅留宿主内存，不写 `process.env`）。
  - 新增 `getApiWriterProvider`、`registerCustomOpenAICompatibleProvider`、`unregisterCustomOpenAICompatibleProvider`、`getCustomProvider`、`listCustomProviders` 与 `createOpenAICompatibleProvider` 透出。

### 2. `workers/api-writer.js`（新增：内置写手与盲测员 harness）

- [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js)：
  - **写手工具集**（`WRITER_TOOL_DEFS` / `READONLY_TOOL_DEFS`）：`list_files`、`read_file`、`write_file`、`edit_file`、`delete_file`、`run_command`。
  - **私有副本路径守卫**（`resolveSandboxPath`）：仅允许操作 `sandboxDir` 内路径；逐段 `lstatSync` 拒绝符号链接逃逸；拒绝 `..`、绝对路径越界、`.git`、`.my-agent` 与 `classifySensitiveName` 命中的所有敏感文件（如 `.env`）；`write_file`/`edit_file` 校验批准写集 `allowedPaths`（越界返回 `WRITE_NOT_APPROVED`）；`delete_file` 仅放行显式批准的 `allowedDeletes`（其余返回 `OPERATION_NOT_APPROVED`）。
  - **写手沙盒命令执行**（`runSandboxedCommand`）：复用 `project/test-runner.js` 的 `parseTestCommand`（拒 shell 拼接/管道/重定向/直调 `sh`/`bash`）、`probeSandboxExec`、`buildSeatbeltProfile`（macOS `sandbox-exec` 断网 + 禁读家目录 + 仅写私有副本与假 HOME/TMP）、`resolveExecutable`、`buildTrustedPath`、`killCliProcGroup`；极简纯净 `env`（零 API key）；只认真实退出码（`exitCode === 0 && !signal && !timedOut`）。
  - **核心写手循环**（`runApiWriterLoop`）：多轮工具调用 → 执行 → 回灌（自动调用各家 `replayAssistant` 保留 Kimi `reasoning_content` / Gemini `thought_signature` 等）；硬上限涵盖 `maxTurns`、`maxToolCalls`、`maxTotalTokens`、`maxSpendFen`、`timeoutMs` 与 `signal` 取消；Kimi 强制间隔 ≥25 秒（`enforceProviderCallPace`）；不支持工具调用静态/运行期均返回 `TOOLS_UNSUPPORTED`（`writerEligible: false`），绝不静默降级；错误详情与工具输出全量密钥脱敏（`redactSecrets`）；严格校验服务端实报 `observedModel` 与厂商一致（缺回显 `ECHO_MISSING`、未核实 `ECHO_UNVERIFIED`、串厂 `VENDOR_FAMILY_MISMATCH`）。
  - **盲测员通道**（`runApiBlindTester` / `parseApiTestSubmission`）：`tester_text_channel` 纯文本通道，零文件/命令工具、不碰私有副本，解析并校验结构化 `files` 测试提交与真实模型回显。
  - **双适配器出口**：
    - `createApiRoleSplitAdapter`：与 CLI 写手/盲测员完全同格式（`meta.modelEchoed: true`、`meta.echoSource: 'api-response'`、`response: { edits: [] }`），走同一条冻结复算 → 盲测 → 异厂复核 → 合并卡链。
    - `createApiWriterExecutor`：与 `workers/codex.js` 同协议（`start(task, folder, limits)` 返回 `{ events, result, stop, mode, writeInterceptionMode }`），无缝对接 `project/run.js` 普通/v2 隔离副本执行链。

### 3. `workers/index.js`（成员登记处：内置写手与盲测员登记）

- [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js)：
  - `WORKER_CATALOG` 与 `listMemberModelDescriptors` 为 `deepseek`、`kimi`、`doubao`、`gemini` 增加 `projectRead`、`projectWrite` 能力与 `writerEngine: 'builtin-api'`。
  - 新增 `BUILTIN_API_WRITER_SPECS` 与 `registerBuiltinApiRoleSplitAdapters()`（模块初始化时自动登记 `api-writer:{deepseek,kimi,doubao,gemini,zhipu}` 与 `api-tester:{deepseek,kimi,doubao,gemini,zhipu}`）。
  - 新增 `registerCustomApiWriter` / `unregisterCustomApiWriter` 支持自定义 OpenAI 兼容写手/盲测员一键登记（不支持工具调用的直接拒登记 `TOOLS_UNSUPPORTED`）。
  - `createWorkerRegistry()` 内置 `builtinApiWriters`（覆盖五家 API），`getExecutor(id)` 对已配 key（或显式注入配置）的 `deepseek`/`kimi`/`doubao`/`gemini` 及自定义写手返回内置写手（无 key 时返回 `null`，避免旧单测 `R7-A` 在无 key 隔离环境下误抢备用写手）；保留 `UNINTEGRATED_WORKERS.has('zhipu')` 与 `getExecutor('zhipu') === null` 以保持旧期望不变，同时导出 `getBuiltinApiWriter(id)` 与 `isBuiltinApiWriterEligible(id)`。

### 4. 正式代码调用点（非 `test/`）

- `workers/api-writer.js` 导出函数被 [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js#L34-L39) 引入并在：
  - [`workers/index.js#L938-L1060`](file:///Users/a1/Desktop/my-agent/workers/index.js#L938-L1060)（`registerCustomApiWriter`、`registerBuiltinApiRoleSplitAdapters`）与 [`workers/index.js#L1456-L1460`](file:///Users/a1/Desktop/my-agent/workers/index.js#L1456-L1460)（模块加载默认登记）调用；
  - [`workers/index.js#L1254-L1335`](file:///Users/a1/Desktop/my-agent/workers/index.js#L1254-L1335)（`createWorkerRegistry` 的 `builtinApiWriters` / `getExecutor` / `getBuiltinApiWriter`）调用；
  - 经由 [`project/run.js#L9122`](file:///Users/a1/Desktop/my-agent/project/run.js#L9122)（普通/v2 隔离写手执行）、[`project/run.js#L6806`](file:///Users/a1/Desktop/my-agent/project/run.js#L6806)（独立模式写手执行）、[`project/run.js#L3305-L3321`](file:///Users/a1/Desktop/my-agent/project/run.js#L3305-L3321)（R11 运行时目录采集）、[`project/run.js#L10665-L10700`](file:///Users/a1/Desktop/my-agent/project/run.js#L10665-L10700)（R11 写手与盲测员传输调度）自动接通，无需修改 `project/run.js` 与 `skills/leader/SKILL.md`。

## 验证结果（串行亲跑，未跑任何 git 命令）

1. **K-AW 专项测试（桩 API 自证整条链）**：
   ```bash
   env -u ELECTRON_RUN_AS_NODE node test/k-aw-api-writer.js
   → 7 passed, 0 failed
   ```
   覆盖：
   - ① 五家 API 默认登记 + 自定义 OpenAI 兼容接入 + 不支持工具调用拒收（静态与运行期 400 均报 `TOOLS_UNSUPPORTED`，不静默降级）；
   - ② 桩 DeepSeek API 多轮闭环（写带 bug 的日期网页 → 沙盒 `node test.js` 退出码 1 → 读错修改 → 再测退出码 0 + 真实回显 `deepseek-v4-pro`）；
   - ③ 全家桶协议：Kimi `reasoning_content` 回灌 + 间隔 ≥25000ms、豆包、Gemini `thought_signature` 顶层原层级回灌、智谱工具调用通道（同时验证纯文本复核仍禁工具）、自定义 OpenAI 兼容；
   - ④ 安全红线：只写副本、禁 `.env`/`.git`/符号链接/路径穿越/写集外写/未授权删、命令禁 shell 拼接与 `sh`、子进程零 API key、只认退出码、报错脱敏；
   - ⑤ 轮数/工具次数/Token/花费硬上限 + 缺回显（`ECHO_MISSING`）/串厂（`VENDOR_FAMILY_MISMATCH`）/未核实（`ECHO_UNVERIFIED`）全拒；
   - ⑥ 端到端完整 R11 分工链（零外部 CLI）：DeepSeek 内置 API 写手 → 冻结复算 → Kimi 内置 API 盲测员 → 异厂复核 → 合并卡显示真实模型回显（`echoVerified: ['T1']`, `model: 'deepseek-v4-pro'`, `requestValue: []`）→ 批准发布写盘；
   - ⑦ 普通模式端到端链（零外部 CLI）：`createWorkerRegistry().getExecutor('deepseek')` 写出日期网页 → 真实测试通过 → 异厂复核跳过 DeepSeek 选豆包。

2. **全量单元测试（串行）**：
   ```bash
   env -u ELECTRON_RUN_AS_NODE npm test
   → 933 passed, 0 failed
   ```

3. **全量集成测试（串行）**：
   ```bash
   env -u ELECTRON_RUN_AS_NODE npm run test:integration
   → 47 passed, 0 failed, 7 skipped
   ```

既有测试期望一条未改。

## 真机验收操作步骤（给老板：App 里怎么点）

### 准备（不装 Codex / DSH 等任何外部 CLI）
1. 在系统环境变量或 App 配置里填好至少两家 API key（以便写手与复核异厂）：
   - `DEEPSEEK_API_KEY`（DeepSeek 当写手）
   - `MOONSHOT_API_KEY` 或 `DOUBAO_API_KEY`（既可当异厂复核，也可在第二次测试里当写手）
2. 在桌面建两个空文件夹：
   - `~/Desktop/试用-日期网页-ds`
   - `~/Desktop/试用-日期网页-kimi`（或 `~/Desktop/试用-日期网页-doubao`）
3. 终端启动 App：`npm start`。

### 实验 1：DeepSeek API 当写手
1. 在 App 里新建项目群，绑定空文件夹 `~/Desktop/试用-日期网页-ds`。
2. 打开负责人窗口，输入需求：
   > 做一个显示今天日期的网页，请派 DeepSeek 当写手，写出 index.html 并附一个 node 测试脚本验证输出包含今天日期。
3. 若弹出付费起草/付费写手确认卡，点 **批准**；查看草稿确认任务写手为 `deepseek`、测试命令非空（如 `node test.js` 或 `node --test`），点 **确认并派发**。
4. 观察进度：DeepSeek 内置 API 写手在私有副本里写出文件并自跑测试 → 程序冻结复算 → 异厂（Kimi 或豆包）自动复核（跳过 DeepSeek）。
5. 弹出确认/合并卡时截图留证：
   - 核对卡上显示**真实模型回显**（服务端返回的实际模型名，非「请求值、未经回显」）；
   - 核对测试结果为通过（退出码 0）、复核厂商 ≠ DeepSeek；
   - 点 **批准合并**，打开 `~/Desktop/试用-日期网页-ds/index.html` 确认页面显示今天日期。

### 实验 2：Kimi 或豆包当写手
1. 新建项目群，绑定空文件夹 `~/Desktop/试用-日期网页-kimi`（或 `-doubao`）。
2. 打开负责人窗口，输入需求：
   > 做一个显示今天日期的网页，请派 Kimi（或豆包）当写手，写出 index.html 并附一个 node 测试脚本验证输出包含今天日期。
3. 同样批准起草/写手卡 → 点 **确认并派发** → 等待写手完成（Kimi 多轮工具调用会自动保持 ≥25 秒间隔）→ 异厂（如 DeepSeek）自动复核。
4. 确认/合并卡截图留证（含真实模型回显与测试通过）→ 点 **批准合并** → 打开 `index.html` 验证显示今天日期。

## 遗留与边界
1. 为遵守「旧期望不改」（`test/round7g.js` 明确断言 `UNINTEGRATED_WORKERS.has('zhipu') === true` 且 `wr.getExecutor('zhipu') === null`），智谱在旧 `getExecutor('zhipu')` 上保持 `null`，同时已完整接入 R11 内置写手/盲测员（`api-writer:zhipu`、`api-tester:zhipu`）与 `wr.getBuiltinApiWriter('zhipu')`。
2. 负责人目前仍由 `project/run.js` 限制为 `openai`/`deepseek`，让 Kimi/豆包等 API 模型也能当负责人由线 A 下游行 `K-AL` 完成。
3. 本行核心循环与基础文件/命令工具已落地；搜索工具（Glob/Grep）、行号+哈希锚点编辑、上下文压缩、自动读 `AGENTS.md`/`PROJECT.md`、联网工具等增强件在后续行 `K-AW2` 补齐。
