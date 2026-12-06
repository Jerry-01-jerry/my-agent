# 交付文档：BX（对标公认好的 harness）

> **给老板的一句 E3 写手考卷 DeepSeek 真跑命令（隐藏输入 key，跑满 18 题）：**
> ```bash
> cd ~/Desktop/my-agent && read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY && node evals/writer-exam/run.cjs --provider deepseek --model deepseek-v4.1-flash
> ```

- **行号 / 线**：`BX`（线 B · `Antigravity · Gemini 4 Neon · High`）
- **日期**：2026-12-03
- **Node 版本**：`v24.22.1`
- **对标开源出处（严格只参考宽松开源仓库，不抄闭源 Claude Code）**：
  - **OpenAI Codex CLI**（`openai/codex`，Apache-2.0）
  - **OpenCode**（`sst/opencode` / `anomalyco/opencode`，MIT）
  - **Google Gemini CLI**（`google-gemini/gemini-cli`，Apache-2.0）
  - **Aider**（`paul-gauthier/aider`，Apache-2.0，Repo Map 与 Architect/Editor 双阶段思路）

---

## 起因

`K-AW` 与 `K-AW2` 补齐了内置写手的基础读写、搜索、压缩、锚点编辑与联网能力，但在系统提示词信噪比、工具说明写法、多步进度可见性、大仓库跨文件调研隔离、大改动先规划、开工前上下文感知以及多 MCP 工具防膨胀等方面仍落后于主流开源 harness（Codex CLI / OpenCode / Gemini CLI / Aider）。

---

## 「他们怎么做 / 我们原来 / 现在」逐条对照表

| 维度 | 他们怎么做（开源出处） | 我们原来 | 我们现在（BX 落盘） |
|---|---|---|---|
| **① 工具说明当提示词写** | Codex CLI（Apache-2.0）/ OpenCode（MIT）/ Gemini CLI（Apache-2.0）在每个工具 `description` 里写清「何时用、禁止何时用、常见踩坑」，报错以结构化数据返给模型自纠 | 工具说明只有 1 句功能简介（如「读取文件」「精确字符串替换」），弱模型容易拿 `write_file` 覆写整文件或拿 `run_command` 跑 `grep`/`ls` | 全部核心与扩展工具（`list_files`/`read_file`/`write_file`/`edit_file`/`delete_file`/`run_command`/`glob_files`/`grep_files`/`hashline_edit`/`apply_patch`/`todo_write`/`spawn_subtask`/`search_tools`）逐条重写为「何时用 / 不该用 / 常见坑」；所有错误统一返回结构化 `{ ok:false, error, detail, contextSnippet? }` 数据 |
| **② 待办清单 + 派只读子任务** | Codex CLI `update_plan` + OpenCode `todowrite` 维护实时步骤并同步 UI；OpenCode `task(explore)` / Gemini CLI 调研子代理开独立上下文只读查清后只回摘要 | 无任务清单工具（长任务易漏步、界面看不到进展）；跨文件排查只能把大量源码塞进主上下文触发提前压缩 | 新增 `todo_write`（最多 30 步、强校验状态、实时推 `todo_updated` 事件给界面/CLI）；新增 `spawn_subtask`（独立 `read-only` 上下文、禁写禁递归、最多 4 轮，只返回精简摘要与 `filesInspected`） |
| **③ 先计划后动手 & 强模型出方案/便宜模型改代码** | Codex CLI 复杂改动先只读规划；Aider（Apache-2.0）Architect/Editor 模式用强模型只读出方案、便宜模型落地改代码 | 直接进写入循环，大改动容易边看边改走弯路，也不能把方案与落盘拆给不同价位模型 | `runApiWriterLoop` 新增 `planFirst` 与 `architectProvider` / `architectModel`：先跑只读方案阶段产出可执行计划并推 `plan_ready` 事件，再把方案注入写手首轮提示词执行改码与测试 |
| **④ 项目地图（Repo Map）** | Aider Repo Map 在开工前给压缩后的文件树 + 顶层函数/类/导出符号清单，受 token 上限控制 | 写手开工对项目一无所知，每轮都要先花 2–3 轮 `list_files` + `read_file` 摸索结构 | 新增 `buildProjectMap`（跳过 `.git`/敏感文件/符号链接，提取顶层 `function`/`class`/`export`/`module.exports`，默认上限 `2400` 字符，空目录自动跳过不浪费 token），首轮自动附在用户上下文 |
| **⑤ 工具多时按需加载** | Gemini CLI / MCP 扩展网关在工具过多时先隐藏非核心工具，提供动态发现工具防 schema 挤爆上下文 | 所有 MCP 工具不论多少全部一次性塞进每轮 `tools` 数组 | 新增 `createToolCatalogManager` + `search_tools`：常用内置工具始终常驻；当扩展/MCP 工具超过阈值（默认 6 个）时自动折叠，模型调用 `search_tools` 命中后下一轮动态激活对应工具 |
| **⑥ 系统提示词宁短勿长** | Codex CLI / Gemini CLI 核心系统提示词精炼克制，避免冗余说教稀释注意力 | `buildWriterSystemPrompt` 冗长重复，与工具说明重复讲用法 | 重写 `buildWriterSystemPrompt` 为精简高信噪比 4 条核心原则 + 1 行安全红线（保留顶部 A1 角色卡、E4 按需说明书清单与副本 `AGENTS.md`/`PROJECT.md`） |

---

## 改了什么

1. **[`workers/harness-tools.js`](file:///Users/a1/Desktop/my-agent/workers/harness-tools.js)**：
   - 重写 `SEARCH_TOOL_DEFS`、`HASHLINE_EDIT_TOOL_DEF`、`APPLY_PATCH_TOOL_DEF` 为「何时用 / 不该用 / 常见坑」提示词式说明；
   - 新增 `TODO_WRITE_TOOL_DEF`、`normalizeTodoItems`、`SPAWN_SUBTASK_TOOL_DEF`、`extractFileSymbols`、`buildProjectMap`、`SEARCH_TOOLS_TOOL_DEF`、`createToolCatalogManager`。
2. **[`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js)**：
   - 重写 `WRITER_TOOL_DEFS` 说明与精简版 `buildWriterSystemPrompt`；
   - `createSandboxToolExecutor` 接入 `todo_write`、`spawn_subtask`、`search_tools`；
   - `runApiWriterLoop` 接入 ④ `buildProjectMap`、③ `planFirst`/`architectProvider` 双阶段、② 只读 `runSubtaskFn` 与 `todo_updated` 事件、⑤ `createToolCatalogManager` 动态激活工具，并向 `createApiRoleSplitAdapter` / `createApiWriterExecutor` 透传全部新选项。
3. **新增 [`test/bx-harness-benchmark.js`](file:///Users/a1/Desktop/my-agent/test/bx-harness-benchmark.js)**：
   - 顶部加载 `require('./_isolate-env')`，含 `require.main` 入口与计数输出，端到端覆盖 BX ①–⑥ 全部能力。

---

## 正式代码调用点（非 `test/`，按 K-JX ① 核对）

| 新模块 / 导出 | 正式代码调用文件 | 行号 |
|---|---|---|
| `TODO_WRITE_TOOL_DEF`、`SPAWN_SUBTASK_TOOL_DEF`、`SEARCH_TOOLS_TOOL_DEF`、`normalizeTodoItems`、`buildProjectMap`、`createToolCatalogManager` 导入与接入 | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L38-L62) / [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L385-L405) | L38–L62, L385–L405 |
| `todo_write` / `spawn_subtask` / `search_tools` 工具执行分发 | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1035-L1086) | L1035–L1086 |
| `buildProjectMap`、`planFirst`/`architectProvider`、`runSubtaskFn`、`createToolCatalogManager` 在 `runApiWriterLoop` 主循环接线 | [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1533-L1698) / [`workers/api-writer.js`](file:///Users/a1/Desktop/my-agent/workers/api-writer.js#L1830-L1834) | L1533–L1698, L1830–L1834 |

---

## E3 写手考卷对比与测试证据

1. **E3 写手考卷桩模型对比**（`env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --stub`）：
   - 改前基线：**`18/18`**（47 轮 / 29 次工具 / 5 次压缩）
   - BX 改后：**`18/18`**（47 轮 / 29 次工具 / 5 次压缩，零回退）
   - E3/E4 验证套件（`env -u ELECTRON_RUN_AS_NODE node test/writer-exam.js`）：**`5 passed, 0 failed`**
   - 真机 DeepSeek 18 题补分：本环境按规则 6 不读 `.env`，已于文档顶部给出老板一句真跑命令。
2. **BX 专项测试**（`env -u ELECTRON_RUN_AS_NODE node test/bx-harness-benchmark.js`）：
   - **`5 passed, 0 failed`**
3. **本线历史专项回归**：
   - `test/b1-mcp.js`：**`6 passed, 0 failed`**
   - `test/k-aw2-harness.js`：**`7 passed, 0 failed`**
   - `test/k-aw-api-writer.js`：**`7 passed, 0 failed`**
4. **全量单元测试**（`env -u ELECTRON_RUN_AS_NODE npm test`）：
   - **`933 passed, 0 failed`**
