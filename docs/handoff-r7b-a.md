# R7B-A 交付文档（Gemini · 第七轮 B 步：负责人自己找执行文件夹 + Notion 工作日志 + R7-G 遗留）

- 执行者：Gemini（Antigravity / Gemini 4 Neon High）
- 对应任务板行：`R7B-A`（参考规格：`tasks/14-round7b.md`）
- 安全合规确认：未读/未写 `.env` 或任何登录凭证文件；未改动 `workers/codex.js`（写手权限仍保持 permissions profile）；未执行 `codex logout`；未添加 `--yolo` / bypass；本报告不含任何 API key。

---

## 一、实际改动文件清单

| 类型 | 文件 | 说明 |
|---|---|---|
| 新增 | `project/folder-finder.js` | 主进程只读目录扫描、项目意图识别 `isProjectWorkIntent`、负责人大脑推荐提示词与二次程序校验 `parseAndValidateFolderRecommendation` |
| 新增 | `project/notion.js` | 主进程 Notion API `2025-09-03` 工作日志客户端：白名单主机 `api.notion.com`、禁重定向、15 秒超时、`data_source_id` 发现与缓存、14 列属性映射、失败重试与安全降级 |
| 修改 | `providers/index.js` | 新增 `loadHostNotionConfig(envMod)`，复用现有宿主配置通道读取 `NOTION_API_KEY` / `NOTION_DATABASE_ID` |
| 修改 | `project/run.js` | 项目运行收尾在释放目录锁后自动调用 Notion 记录（不改 `run.status`、异常全捕获）、将 Notion 状态行写入 `run.notionLog` 与两窗一致的最终摘要、`redactHostKeys` 覆盖 Notion key、导出 `checkProjectSensitiveFiles` |
| 修改 | `leader.js` | 闲聊空间未绑定目录且无未派发普通草案时，对项目类任务自动走「主进程扫描 → 负责人大脑推荐 → `folder-suggestion` 卡片事件」，维护内存态候选表（对外不暴露 `realPath`）；透传 Notion 依赖至 `projectManager` |
| 修改 | `main.js` | `collectKnownSecrets` 纳入 `NOTION_API_KEY`；向 `spacesManager` 注入 `getNotionConfig` / `notionFetch`；新增 `leader:confirmSuggestedFolder`（走敏感文件门禁 + 完整 `createSpace` 校验 + 原目标自动出草稿）与 `leader:dismissFolderSuggestion`；扩展 `leader:chooseFolder` 支持「手动选择」后自动用原目标出草稿 |
| 修改 | `leader-preload.js` | 放行 `confirmSuggestedFolder`、`dismissFolderSuggestion` 最小 IPC 白名单 |
| 修改 | `leader.html` | 新增 `#folder-suggestion-card` 建议卡片 UI（「用这个」「换一个（展开备选）」「手动选择」「按普通闲聊规划」；未找到时提示「没找到」），并在项目运行结果面板显示 Notion 记录状态 |
| 新增 | `test/round7b.js` | 任务 1 与任务 2 全量单元回归测试（6 组用例） |
| 修改 | `test/unit.js` | 引入 `runRound7bTests`，并在 `savedEnv` 中隔离 `NOTION_API_KEY` / `NOTION_DATABASE_ID` |
| 修改 | `test/integration.js` | 任务 3：将第 35 条（真实 Codex 写手）改为默认跳过、仅 `RUN_REAL_CODEX=1` 时运行并单列 `skipped` 计数；新增 1 条 R7B 端到端集成回归 |
| 修改 | `tasks/BOARD.md` | 仅更新 `R7B-A` 行状态为 `待验收` |

---

## 二、实现摘要

### 任务 1：负责人自己找执行文件夹
1. **主进程纯元数据扫描（`project/folder-finder.js`）**：
   - 沿用 `config.json` `allowedDirs` 白名单（默认 `~/Desktop`、`~/Documents`、`~/Downloads`），BFS 扫描深度 ≤ 2，严格上限 200 条。
   - 仅调用 `fs.readdirSync(..., { withFileTypes: true })`、`fs.lstatSync`、`fs.realpathSync`，绝不 `open`/`readFile` 任何非目录文件内容；收集目录名、最后修改时间、项目特征标记（`package.json` / `.git` / `README` / `*.py` / `index.html`）。
   - 跳过禁读清单（`.ssh`、`.codex`、`.qoder-cn`、`.kimi-code`、`Library`、`Keychains`、`钥匙串`、`node_modules`、所有隐藏目录）以及 `my-agent` 自身、其子目录与祖先目录；跳过所有符号链接，杜绝符号链接指向白名单外目录。
   - 含 `.env` / 密钥类文件的目录可列出并标注「含敏感文件，不能在此执行」，但在程序侧二次校验 `parseAndValidateFolderRecommendation` 中硬性剔除，严禁作为建议或备选推荐。
2. **负责人大脑推荐与 UI 交互（`leader.js`、`main.js`、`leader.html`）**：
   - 闲聊空间未绑目录且不在改旧草案时，仅由 `isProjectWorkIntent` 判定为项目类任务才触发扫描；普通闲聊/查新闻/单文件只读不触发。
   - 通过现有 `callLeader`（GPT Codex CLI `--sandbox read-only`、关闭 shell/exec、`web_search="disabled"`、空 `tmpdir`、不给 `-C` 家目录；CLI 不可用回退 DeepSeek Pro）只传「目标 + 目录名单」，输出 1 个建议 + ≤2 个备选 + 一句理由，都不像则报「没找到」。
   - 确认前零写入、零建群、零工人调用；对外 DTO 仅暴露不透明 `candidateId` 与 `displayPath`，`realPath` 仅留在主进程内存。
   - 负责人窗口弹出卡片显示「建议在：`~/Desktop/xxx`（理由）」，提供「用这个」「换一个」「手动选择」「按普通闲聊规划」。点击「用这个」走 `validateProjectFolder` + `checkProjectSensitiveFiles` + `spacesManager.createSpace` 全部校验（嵌套、禁选目录、敏感文件拒绝、已有群切换、归档恢复确认），建群/切群后用原目标自动出项目草稿。

### 任务 2：Notion 工作日志
1. **凭据与隔离**：`providers/index.js` `loadHostNotionConfig` 走与其他 key 相同的宿主配置通道；`NOTION_API_KEY` 纳入 `collectKnownSecrets` 与 `project/run.js` 脱敏，绝不进 renderer、事件、日志、磁盘、Notion 请求体或任何子进程 env。
2. **Notion API `2025-09-03`（`project/notion.js`）**：
   - 仅允许 `https://api.notion.com`，`redirect: 'error'` 并拒绝任何 3xx 响应，超时 15 秒。
   - 首次通过 `GET /v1/databases/{NOTION_DATABASE_ID}` 动态解析 `data_sources[0].id` 并按 `sha256(apiKey):databaseId` 缓存，随后 `POST /v1/pages` 使用 `parent: { type: 'data_source_id', data_source_id }`。
   - 14 列精确映射：`目标(title)`、`日期(date)`、`项目(select)`、`项目路径(rich_text，~ 开头)`、`结果(select: 已完成/达到轮限/已停止/失败)`、`轮数(X/Y)`、`改动文件(仅文件名+增删行数，不含 diff 正文)`、`测试(exit 码与是否隔离)`、`复核(复核者与结论)`、`输入token(number)`、`输出token(number)`、`调用数(number)`、`遗留(rich_text)`、`运行ID(rich_text)`；所有文本格截断 ≤ 2000 字并经密钥脱敏。
3. **失败降级与重试**：
   - 网络/超时/5xx 重试 1 次；401/403/404（`object_not_found`）/重定向/非白名单主机不重试。
   - 缺 key 返回「未配置 Notion，已跳过记录」且零请求；成功显示「已记入 Notion」；失败显示「Notion 记录失败：原因」，绝不修改 `run.status`、绝不抛错崩主进程。

### 任务 3：R7-G 遗留
- `test/integration.js` 第 35 条（真实 Codex 写手）默认跳过，输出 `skip  R7-G 集成（真实 Codex 写手）：... — 已跳过（设 RUN_REAL_CODEX=1 运行）`，汇总行单列 `skipped` 计数；设环境变量 `RUN_REAL_CODEX=1` 时完整运行。

---

## 三、测试结果

### 1. 单元测试：`npm test`
- 命令：`npm test`（`node test/unit.js`）
- 结果：**115 passed, 0 failed**（含 6 条新增 R7B 单元回归，R7-A P1-10 静态安全断言、R7-E P1-2 无原生弹窗断言、R7-G 写手 permissions profile 断言均通过）
- 新增 R7B 单元用例：
  - `R7B-T1 扫描不读文件内容（拦截 fs.open/readFile 断言未打开任何非目录文件）+ 禁读清单/my-agent/符号链接跳过`
  - `R7B-T1 目录扫描严格遵守 200 条上限`
  - `R7B-T1 项目意图识别 + 确认前零写入/零工人调用 + 普通闲聊不触发扫描 + 「用这个」走 createSpace 全校验`
  - `R7B-T2 Notion 工作日志（假 fetch）：四种终态 + 2025-09-03 data_source_id 缓存 + 字段映射与 <=2000 截断 + 无 diff/无 key`
  - `R7B-T2 非白名单主机与重定向被拒 + 重试策略（5xx/网络重试1次；401/403/404不重试）+ 缺 key 跳过`
  - `R7B-T2 项目运行集成 Notion：失败不改运行结果 + 假 key 不泄露到 renderer/事件/日志/磁盘/子进程 env`

### 2. 集成测试：`npm run test:integration`
- 命令：`npm run test:integration`（`electron test/integration.js`，默认未设 `RUN_REAL_CODEX`）
- 结果：**35 passed, 0 failed, 1 skipped**
  - 第 35 条真实 Codex 写手用例：`skip  R7-G 集成（真实 Codex 写手）：... — 已跳过（设 RUN_REAL_CODEX=1 运行）`
  - 新增 R7B 端到端用例：`ok  R7B 集成：闲聊自动找目录建议卡 + 「换一个」「用这个」走 createSpace 自动出草稿 + Notion 假 fetch 写入与零 key 泄露`
