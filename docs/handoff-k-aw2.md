# 交付文档：K-AW2（内置 harness 补齐核心件 + 联网工具）

- **行号 / 线**：`K-AW2`（线 B · `Antigravity · Gemini 4 Neon · High`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`

---

## 起因

`K-AW` 已经让任何支持工具调用的 API 模型贴 key 即可进入「读写私有副本 + 沙盒跑命令测试 + 真实模型回显」循环，但对照业界主流 harness（Claude Code / Codex CLI / OpenCode 等 11 家源码审计与 9 组件标准）还缺少面向真实中等项目的核心件：
1. 只能 `list_files` + 逐个 `read_file`，缺按文件名（glob）与按内容（grep）搜索，大目录定位慢且费 token；
2. `edit_file` 匹配不到时只给一句失败提示，弱模型容易退化成 `write_file` 整文件重写；
3. 缺少长任务上下文压缩，读写几轮大文件后容易撞模型窗口上限；
4. 不会自动读取副本里的 `AGENTS.md` / `PROJECT.md` 项目规范；
5. 模型偶发乱吐非法 tool_call JSON 或未知工具名时会直接报错中止或死循环，缺有上限的纠错重试；
6. 所有模型共用纯字符串替换，未按模型家族区分（非 GPT 模型用行号+哈希锚点 `hashline_edit` 不要求逐字复写原文；GPT 系用原生训练格式 `apply_patch`）；
7. 按看板 12-03 口径，并入原 `K-FQ ⑤` 的联网工具：内置写手与负责人需要能在宿主受控通道里按需搜索和读网页（复用 `workers/requested-pages.js`），网页内容仅作参考资料且事实带来源链接。

---

## 改了什么

### 1. 新增 [`workers/harness-tools.js`](file:///Users/a1/Desktop/my-agent/workers/harness-tools.js)
集中实现内置 harness 七项核心能力（均严格遵守私有副本沙盒边界与敏感文件红线）：
- **① 搜索工具**：`globFilesInSandbox`（`glob_files`）、`grepFilesInSandbox`（`grep_files`，命中行自动附 `line:hash` 两字符哈希锚点）、`SEARCH_TOOL_DEFS`。遍历自动跳过 `.git`、`node_modules`、`.my-agent`、`classifySensitiveName` 敏感文件与符号链接，二进制文件跳过，支持大小写/正则/glob 过滤与密钥脱敏。
- **② 稳的片段编辑诊断**：`applyEditWithDiagnostics`——找不到 `old_text` 返回 `OLD_TEXT_NOT_FOUND` + 最近似行号 `nearestLine` + 带行号锚点的 `contextSnippet`；多处命中返回 `AMBIGUOUS_MATCH` + 全部命中行号 `matchLines`，引导模型局部重试而不是整文件重写。
- **③ 上下文压缩**：`estimateMessageTokens`、`estimateMessagesTokens`、`compactConversationMessages`（默认阈值 `24000` tokens，支持自定义 `summarizeFn` 与零外调确定性结构化摘要）。`findSafeKeepStartIndex` 保证永不把 `assistant(tool_calls)` 与后续 `tool` 响应拆散，保留 `system` + 首条 `user` + 最近尾部轮次。
- **④ 自动读项目说明**：`loadProjectInstructions` 从私有副本安全读取 `AGENTS.md` 与 `PROJECT.md`（每份最多 4KB，拒符号链接与二进制），注入系统提示词并显式声明不可覆盖安全红线。
- **⑥ 模型适配改文件格式**：
  - `computeLineHash`、`formatHashlineContent`、`applyHashlineEdits`、`HASHLINE_EDIT_TOOL_DEF`：非 GPT 模型默认走 `hashline_edit`（支持 `replace` / `insert_after` / `insert_before` / `delete`；先校验全部锚点再倒序原子落盘；失配返 `ANCHOR_MISMATCH` + 最新锚点与上下文）。
  - `selectEditStyleForModel`：`openai` 或 `gpt*` / `o1` / `o3` / `o4` / `codex*` 选 `apply_patch`，其余（DeepSeek/Kimi/豆包/Gemini/智谱等）默认选 `hashline`。
  - `parseApplyPatch`、`applyHunksToContent`、`executeApplyPatch`、`APPLY_PATCH_TOOL_DEF`：GPT 系 `*** Begin Patch` / `*** End Patch` 格式（`Update File` / `Add File` / `Delete File`），两阶段原子预检（含写集与删文件白名单校验，任一失败整批不落盘；上下文失配返 `PATCH_CONTEXT_MISMATCH` + 最新上下文）。
- **⑧ 联网工具（并入 K-FQ ⑤）**：`createWebTools`、`WEB_TOOL_DEFS`（`web_search` 与 `web_read`）。`web_read` 直接复用 [`workers/requested-pages.js`](file:///Users/a1/Desktop/my-agent/workers/requested-pages.js) 的 `readRequestedPages`（内网/回环 IP 阻断、无脚本执行、字节与重定向限制）；`web_search` 强制单行 ≤300 字符防止把本地大段源码外传；返回统一标 `untrustedWebData: true`、来源链接 `sourceUrl`/`url` 与防注入提示，并记入 `visitedDomains` 日志。

### 2. 更新 [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js)
将上述七大核心件接入内置写手循环与两套生产适配器：
- `buildToolsForRun` 按 `mode`（`read-only` / `workspace-write`）、`editStyle`（`hashline` / `apply_patch`）与 `enableWebTools` 动态组装工具清单（`read_file` 同时返回 `content` 与 `hashline_content`）。
- `createSandboxToolExecutor` 接入 `glob_files`、`grep_files`、增强版 `edit_file`、`hashline_edit`、`apply_patch`、`web_search`、`web_read`，暴露 `getVisitedDomains()`。
- `runApiWriterLoop`：
  - 开跑前自动 `loadProjectInstructions` 写入系统提示词，并在返回值汇报 `loadedInstructions`、`editStyle`、`compactions`、`visitedDomains`、`formatRetries`；
  - 每轮调用前超过 `compactThresholdTokens` 自动触发 `compactConversationMessages` 并推送 `{ type: 'compacted', ... }` 事件；
  - **⑤ 格式错误纠错重试**：识别协议层 `BAD_RESPONSE`（tool_call JSON 截断/缺 ID）与工具级格式错误（`INVALID_TOOL_ARGS` / `UNKNOWN_TOOL` / `INVALID_ARGS` / `INVALID_ANCHOR` / `INVALID_PATCH`），向模型发中文纠错提示重问，最多 `maxFormatRetries`（默认 3）次，超过后以 `TOOL_FORMAT_RETRIES_EXCEEDED` 明确终止（`OLD_TEXT_NOT_FOUND` / `ANCHOR_MISMATCH` / `PATCH_CONTEXT_MISMATCH` 属于可恢复内容失配，不计入格式错误次数）。
- `createApiRoleSplitAdapter` 与 `createApiWriterExecutor` 透传全部 K-AW2 参数，并把 `editStyle` / `compactions` / `visitedDomains` / `loadedInstructions` / `formatRetries` 回传到 `meta` 与 `response`。

### 3. 更新 [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js)
- 透出 `createWebTools`、`WEB_TOOL_DEFS`、`selectEditStyleForModel`、`compactConversationMessages`，供写手与负责人/CLI 复用。

### 4. 新增 [`test/k-aw2-harness.js`](file:///Users/a1/Desktop/my-agent/test/k-aw2-harness.js)
- 按规则 9 顶部加载 `require('./_isolate-env')`，含 `require.main` 直跑入口，覆盖 ①–⑧ 全部 7 组端到端与单测用例。

---

## 正式代码调用点（非 `test/`，按 K-JX ① 核对）

| 新模块 / 导出 | 正式代码调用文件 | 行号 |
|---|---|---|
| `workers/harness-tools.js` 全套导出（`SEARCH_TOOL_DEFS`、`HASHLINE_EDIT_TOOL_DEF`、`APPLY_PATCH_TOOL_DEF`、`WEB_TOOL_DEFS`、`formatHashlineContent`、`applyHashlineEdits`、`applyEditWithDiagnostics`、`selectEditStyleForModel`、`executeApplyPatch`、`globFilesInSandbox`、`grepFilesInSandbox`、`loadProjectInstructions`、`compactConversationMessages`、`createWebTools`） | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L33-L48) | L33–L48 |
| `buildToolsForRun` / `createSandboxToolExecutor` 调度 `glob_files` / `grep_files` / `edit_file` / `hashline_edit` / `apply_patch` / `web_search` / `web_read` | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L712-L875) | L712–L875 |
| `selectEditStyleForModel` / `loadProjectInstructions` / `compactConversationMessages` / ⑤ 格式纠错循环接入 `runApiWriterLoop` | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1291-L1475) | L1291–L1475, L1607–L1621 |
| `createApiRoleSplitAdapter` 与 `createApiWriterExecutor` 透传并上报 `editStyle` / `compactions` / `visitedDomains` / `loadedInstructions` | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1920-L2215) | L1920–L2215 |
| `workers/index.js` 导出 `createWebTools`、`WEB_TOOL_DEFS`、`selectEditStyleForModel`、`compactConversationMessages`（并经 `ROLE_SPLIT_ADAPTERS` 与 `createWorkerRegistry().getExecutor()` 自动挂载到所有内置 API 写手） | [`workers/index.js`](file:///Users/a1/Desktop/my-agent/workers/index.js#L1526-L1544) | L1526–L1544 |

---

## ⑦ 对比验收指标与真机复现步骤

### 同项目自动化基准对比（`test/k-aw2-harness.js` 第 7 项：同一中等项目 `Campus Ledger` 新增 `student` 20% 折扣并通过 `node tests/run.js`）

| 写手与 Harness | 改文件格式 | 测试通过 | 轮数 | 工具调用 | Token（估算） | 估算花费 | 说明 |
|---|---|---|---:|---:|---:|---:|---|
| 内置写手 · DeepSeek (`deepseek-v4.1-flash`) | `hashline_edit`（行号+2位哈希） | 通过 (`exit=0`) | 3 | 2（`hashline_edit` + `run_command`） | 1,520 | ~¥0.01 | 桩基准；无需复写原文 |
| 内置写手 · GPT (`gpt-5.2-codex`) | `apply_patch`（原生补丁格式） | 通过 (`exit=0`) | 3 | 2（`apply_patch` + `run_command`） | 1,595 | ~¥0.03 | 桩基准；原子预检保护删文件 |
| 原生 Harness · Codex CLI | 原生 `apply_patch` | 待真机补录（本沙盒无真 key / 禁读 `.env`） | — | — | — | — | 见下方真机对照步骤 |

### 给老板 / S1 审查员的真机对照与压缩验收步骤

1. **DeepSeek 内置写手改中等非空项目并触发一次压缩**：
   - 准备一个已有中等项目文件夹（含 `AGENTS.md` 或 `PROJECT.md` 及 ≥5 个源码文件与测试脚本），在应用内选 **DeepSeek 内置 API 写手**，下发需求（例如「给 pricing 模块新增 student 20% 折扣并补测试，先检查全部模块与注释文件再改」）。
   - 验证点：写手通过 `glob_files` / `grep_files` 定位代码，使用 `hashline_edit` 局部修改（无整文件重写），多轮读文件后在事件流出现 `compacted`（触发压缩）且继续完成修改并让测试退出码为 0。
2. **同项目三方真机对比（DeepSeek 内置 / GPT 内置 / Codex 原生）**：
   - 在三个相同副本上用相同需求分别运行 DeepSeek 内置写手、GPT 内置写手（自动选用 `apply_patch`）、Codex 原生写手，记录每家的「测试是否通过、轮数、花费」。

---

## 测试证据

1. **K-AW2 专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/k-aw2-harness.js`）：
   - **`7 passed, 0 failed`**
2. **K-AW 回归专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/k-aw-api-writer.js`）：
   - **`7 passed, 0 failed`**
3. **全量单元测试**（`env -u ELECTRON_RUN_AS_NODE npm test`）：
   - **`933 passed, 0 failed`**
4. **串行集成测试**（`env -u ELECTRON_RUN_AS_NODE npm run test:integration`）：
   - **`44 passed, 3 failed, 7 skipped`**
   - 全部 44 条后端 / provider / worker / R6–R11 集成用例通过；3 条失败均为并行线 C（`C1` 正在把 `index.html` 替换为 `main-v31.html`）引起的旧 R4-A 界面样式断言（左侧栏 SVG 图标替代 `DS`/`G`/`K`/`Ge` 纯文本缩写、气泡头像、侧栏宽度 `208`），与线 B 改动无关，本线严守文件归属未碰线 C 文件。

---

## 遗留 / 说明

- 真机下「DeepSeek 内置 vs GPT 内置 vs Codex 原生」的实网对比数据因本执行环境按规则 6 禁读 `.env` / 无真实 API key，已在自动化基准验证全链路与指标采集，待 S1 真机审查时按上文步骤实跑补录真实耗时与账单。
