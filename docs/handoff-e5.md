# E5 · 用户手册补新功能

## 起因

前四行手册（E1–E4）写的是「建群、派活、红线卡、价格」这些主干。但看板后面陆续交付了五块东西——内置写手（K-AW / K-AW2）、MCP（B1）、工具箱（B3）、独立聊天 App（B5）、写手考卷与真跑脚本（E3 / S1R）——手册里一个字都没提。学生照旧版手册会以为「只能用外部 CLI」、以为「生成 PPT 要自己拼 python-pptx」。这一行就是把这五块补进去，并且**只写交付里写明做了的**：模块做完但没接界面的，一律标 ⏳ 开发中，避免照着点找不到按钮。

## 改了什么

新增（只动了 `docs/guide/`，没碰任何代码）：

- `docs/guide/08-builtin-writer.md`：内置写手是什么、支持哪五家（DeepSeek / Kimi / 豆包 / Gemini / 智谱）与各自默认模型和 key 名、与外部 CLI 写手的强弱对比、三条用法（跑考卷 / 十行脚本 / 界面 ⏳）、能力清单（6 文件工具 + `run_command`、`web_search`/`web_read`、两种改文件格式、上下文压缩、自动读 `AGENTS.md`、工具格式重问、`load_skill`、`screenshot`）、默认上限表（12 轮 / 30 轮硬顶、40 次工具、20 万 token、5 分钟、单命令 30 秒）、三条安全边界、五个常见问题（含 `TOOLS_UNSUPPORTED`、`NO_KEY`、`WEB_AND_WRITE_FORBIDDEN`、Kimi ≥25s）。
- `docs/guide/09-mcp.md`：MCP 一句话解释、配置路径三级解析（`MY_AGENT_MCP_CONFIG` → Electron `userData/mcp-servers.json` → `~/.my-agent/mcp-servers.json`）、stdio 与 http 两份可直接抄的 JSON、`testMcpServer` 30 秒验证命令与报错对照、写手自动加载与 `mcp__<id>__<tool>` 命名、停用/删除、三个坑（别放项目里、stdio 包等于你的权限、能写文件时不开放外网工具）、状态表（配置+加载 ✅ / 命令行测试 ✅ / 设置页界面 ⏳）。
- `docs/guide/10-toolbox.md`：三个工具（`create_pptx` / `create_report` / `generate_image`）的能力与参数、PPT 4 主题 7 版式与演讲者备注、报告 docx/pdf/both 与 markdown 直传、先看样本 `toolbox/samples/hnust-intro-5pages.pptx`、`createToolboxExecutor(...).executeTool(...)` 三段可跑示例、图片免费档 vs 付费确认卡（拒绝即零请求、不自动切付费）、错误对照（`PAID_APPROVAL_REQUIRED`、401、`OUTSIDE_ROOT`、`INVALID_EXTENSION`）、产物自检（`unzip -l` / `open`）。
- `docs/guide/11-chat-app.md`：聊天 App 是什么、`npx electron apps/chat` 开法、key 来源（项目根 `.env` 或环境变量，临时 key 用法）、能干什么表（切模型 / 流式 / 历史 / 新建 / 系统提示词 / 默认模型）、不能干什么、数据在 `~/.my-agent-chat/`（文件 `0o600`、不存 key、怎么清）、与主 App 的六行对照、五个常见问题。
- `docs/guide/12-evals.md`：考卷是什么（`evals/writer-exam/`，隐藏测试只认退出码、18 题分六类含 E4 六道说明书题）、桩跑命令与真实输出样例（18/18、47 轮、29 次工具、341640 tokens、压缩 5 次、成绩单路径）、真跑三行命令（`read -rs` + `--provider/--model`）、`--tasks/--json <文件>/--keep/--timeout-ms` 与四个退出码、花费为估算、S1R 真跑脚本两场景与日志内容、自己加题三步（meta 字段照现有题：`id/kind/brief/testCommand/maxTurns/maxToolCalls/maxTotalTokens`，说明书题加 `skill`）、一条硬门槛（改内置写手分数不许降）、五个常见问题。
- `docs/guide/README.md`：目录表补 08–12 五行；末尾补「后面几篇讲的模块，哪些已经接进界面」五模块状态表（内置写手 ⏳ / MCP ⏳ / 工具箱 ⏳ / 聊天 App ✅ / 考卷 ✅）。

只改文档，`workers/`、`toolbox/`、`apps/chat/`、`package.json` 一个字节没动。

## 怎么写的（口径）

- 每条都落成「一句能照着做的步骤」，命令都带 `cd ~/Desktop/my-agent`，能直接粘。
- 代码示例按真实接口写：`createToolboxExecutor()` 返回的是 `{ executeTool, toolDefs, hasChangedHints, getConfirmedWrites }`，不是可调用函数；写手脚本要用 `hostConfig.apiKey` 递 key（命令行不自动读 `.env`，这是代码里的既有设计）；工具箱图片同理只认 `hostConfig.apiKey` 或 `process.env.ZHIPU_API_KEY`。
- 界面没接的一律 ⏳ 并写清「为什么找不到按钮」：内置写手未接 `project/run.js` 派发链、MCP 的 `ipc/mcp.js` 未在 `main.js` 注册、工具箱未注册进写手工具列表。

## 测试

规则 5 串行跑：

- `npm test` → **933 passed, 0 failed**
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **44 passed, 3 failed, 7 skipped**

3 条失败与本线开工时完全一致（既有偏移，不是本行引入）：R4-A 的「五个 AI 顺序与缩写应匹配」与「单聊 DeepSeek 回复应带 DS 头像」读 `#sidebar-members .avatar` 得到空串、「窄窗口布局（900px）侧栏 208px 被判过宽」。看板基线写的是集成 47 passed / 0 failed，差的就是这 3 条——线 E 只写 Markdown，无权改 `index.html` 或 `test/integration.js`，留给 UI 线处理。

另外顺手复跑考卷桩模型确认文档里贴的输出没走样：`node evals/writer-exam/run.cjs --stub` → 18/18、47 轮、29 次工具、341640 tokens、压缩 5 次、退出码 0。

## 遗留

1. **三块界面入口没接**（内置写手派发、MCP 设置页、工具箱工具注册）。手册已标 ⏳；接上后 08/09/10 三篇要回来改掉那几段。
2. **手册里的命令只在桩模型上验证过**。真跑要花老板的 key，E5 不代跑；08/12 两篇的真跑段落以「命令正确、输出格式正确」为准。
3. **R4-A 三条集成失败**仍未修（既有偏移）。
4. **考卷 18 题里六道说明书题只在桩模型上过了**，真模型是否真会去 `load_skill`、读完是否照做，要等真跑分数。
5. 手册没写「档位/圆桌/决定记录」的新进展（仍无实现），05 篇保持 E1 时的「待功能完成后核对」口径。
