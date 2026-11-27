# R5-A 交付说明：第五轮（联网搜索换 GPT + 错误原因透出 + 联网触发词扩展）

- **执行方**：Gemini（Antigravity · Gemini 4 Neon High）
- **依据文档**：`tasks/BOARD.md`（R5-A 行）、`tasks/10-round5.md`
- **范围约束**：严格仅修改本行允许的文件（`providers/openai.js`、`providers/chat-completions.js`、`providers/gemini.js`、`router.js`、`main.js`、`leader.js`、`group-chat.js`、`config.json`、`index.html`、`test/unit.js`、`test/leader.js`、`test/group-chat.js`、`test/integration.js`、`docs/handoff-r5-a.md`、`tasks/BOARD.md` 本行状态）；未读未写 `.env`，未读 `~/.codex/` 或任何登录凭证文件，未运行 `codex logout`，未加 `DEEPSEEK_MODEL`，未改动第四轮界面布局。

---

## 一、改动清单

| 文件 | 说明 |
|---|---|
| `providers/openai.js` | ① `chat(messages, options)` 在 `options.mode === 'web'` 时固定走 `chatCli`（即使 `OPENAI_TRANSPORT=api`）；② `chatCli` 仅在 `options.mode === 'web'` 时传 `-c web_search="live"`，普通模式保持 `-c web_search="disabled"`；始终保持 `--sandbox read-only`、空临时目录 `tmpdir`、白名单环境变量 `cliEnv()`、`--disable shell_tool --disable unified_exec`、`shell: false`；③ 联网模式提示词 `WEB_PROMPT` 要求先联网搜索再以中文回答，末尾列出来源链接，禁用本地文件/命令工具；④ 新增 `extractSources` 从 JSONL `web_search` item 与最终 `agent_message` 提取 `http(s)` 链接（单遍按出现顺序提取 Markdown 与裸链、可用搜索结果补全裸链标题、过滤缩略图/图标等静态资源 URL、按 URL 去重、最多 20 条），写入 `meta.sources: [{ title, url }]`；普通模式不提取 sources；⑤ 联网模式同样执行 `rejectsTools`（返回 `TOOLS_UNSUPPORTED`）；⑥ `mapCliError` 补充 `503/overloaded/unavailable → OVERLOADED` 并把 `QUOTA` 判断移到 `RATE_LIMIT` 之前，提取可选 HTTP `status`，所有 `detail` 经 `sanitizeErrorDetail` 脱敏 |
| `providers/chat-completions.js` | ① 新增 `ErrorCode.OVERLOADED`；② 新增并导出 `sanitizeErrorDetail`（剥离 URL 查询参数与片段、敏感 query 参数、`Bearer`、`x-goog-api-key`、`sk-*`、`AIza*`、`api_key/secret/token/authorization` 等密钥形态，压平空白，截断至 ≤ 200 字）；③ 导出并增强 `normalizeHttpError`：HTTP `503` 或 `status === 'UNAVAILABLE'` 归 `OVERLOADED`；`429` 且 message 含 `quota / exceeded / billing / insufficient / balance / credit / 额度 / 余额 / 欠费` 归 `QUOTA`（其余 `429` 归 `RATE_LIMIT`）；保留 `status` 与清洗后的 `detail`；④ `chatCompletions` 非 2xx 兼容 JSON/纯文本错误体（忽略 HTML 标签体）、流内错误帧兼容 `error.code` 数字状态码、`NETWORK` 错误 `detail` 脱敏 |
| `providers/gemini.js` | `webSearch` 非 200 时读取错误体并通过 `normalizeHttpError(res.status, data)` 归类（保留 `status` 和脱敏 `detail`，429 quota 归 `QUOTA`、503/UNAVAILABLE 归 `OVERLOADED`，不再一律吞成 `WEB_UNAVAILABLE`）；流内 `json.error` 同样走 `normalizeHttpError` |
| `router.js` | ① `CATEGORY_MAP.live` 与 `CATEGORY_MAP.research` 改为 `{ provider: 'openai', mode: 'web' }`（同步更新 `ROUTE_SYSTEM_PROMPT`）；② 扩展 `WEB_PATTERN` 新增强意图：`(今天|今日|最近|刚刚|本周|这周|昨天).{0,8}(新闻(?!稿)|消息|动态|资讯|发布|大事|热点)` 与 `(天气|股价|汇率|比分|价格)怎么样|现在.{0,6}(价格|天气|汇率)`，`新闻(?!稿)` 避免误伤“新闻稿”；③ 手动选 `openai` 或 `gemini` 命中联网词走各自 `mode: 'web'`，选其他家仍走普通对话 + `webRequested`；④ 自动分类若返回 `web` 类但同时命中 `LOCAL_PATTERN` 则转 `mixed`，防止本地文件任务流向联网执行者 |
| `main.js` | ① `ERROR_TEXT` 新增 `OVERLOADED: '繁忙，稍后再试（可在 .env 换模型）'`，`QUOTA` 改为 `'额度不足'`；② 新增 `checkAvailabilityForMode`（GPT 联网预检固定走 `getCliAvailability()`）与 `findNextFallback` 实现联网回退链 `GPT（CLI 联网）→ Gemini（web）→ DeepSeek（普通对话 + “本次未联网”提示）`；③ 保留并透传 `status` 与经 `sanitizeErrorDetail` 清洗的 `detail` 到单聊回退事件（`agent-status` `fallback`）、`steps`、以及单聊错误返回值 |
| `config.json` & `leader.js` | ① `config.json` 与 `DEFAULT_LEADER_CONFIG` 的 `leader.preferences.research` 首选改为 `openai`、其次 `gemini`；② `CAPABILITY_ALLOWED_PROVIDERS.publicWeb` 扩展为 `['openai', 'gemini']`（同步更新 `buildPlanSystemPrompt` 约束说明）；③ `LOCAL_TO_WEB_FORBIDDEN` 对所有 `capability === 'publicWeb'`（含 `openai` 与 `gemini`）统一生效；④ `leader.js` `ERROR_TEXT` 补充 `OVERLOADED`，并在工人任务失败时将 `errorStatus` 与脱敏 `errorDetail` 透传到群聊失败说明行 |
| `group-chat.js` | ① `FAILURE_REASON_TEXT` 新增 `OVERLOADED: '繁忙，稍后再试（可在 .env 换模型）'`，`QUOTA` 改为 `'额度不足'`；② `addMessage` / `toPublicMessage` 与 `executeQueue` 失败路径保留 `errorStatus` 与经 `sanitizeErrorDetail` 清洗的 `errorDetail`（不覆盖消息自身 `status`） |
| `index.html` | ① 不改第四轮页面布局，仅新增 `.error-detail` 灰色小字样式；② `ERROR_LABELS` 新增 `OVERLOADED` 并将 `QUOTA` 改为 `'额度不足'`；③ 新增 `formatErrorDetailLine`、`appendErrorDetailLine`、`appendSourcesBox`（全部严格使用 `document.createElement` + `textContent`，零 `innerHTML`）；④ 在单聊回退步骤、单聊错误气泡（`showError` 支持 `OVERLOADED` / `QUOTA` 含模型名）、群聊失败说明行三处渲染一行灰色小字（如 `HTTP 503：This model is currently experiencing high demand…`）；⑤ 单聊回复气泡在有 `res.sources` 时渲染来源行 |
| `test/unit.js`、`test/leader.js`、`test/group-chat.js`、`test/integration.js` | 更新原 4 处旧路由/偏好断言（`gemini → openai`），新增 R5 单元测试 6 项、集成测试 3 项，覆盖 CLI web 参数与沙箱、来源提取去重与 20 条上限、联网路由与三段回退顺序、全部新触发词正反例、503→`OVERLOADED`、429 quota→`QUOTA`、`LOCAL_TO_WEB_FORBIDDEN` 对 `openai` 生效、三处 `detail` 灰色小字渲染与纯文本脱敏无 XSS |

---

## 二、测试与真机 CLI 核验结果

执行环境：Node `v24.22.1`，Electron `45.3.2`（macOS）。全部自动化测试使用本地假服务/假 codex，未读写 `.env` 或任何登录凭证。

| 项目 | 退出码 | 结果 | 说明 |
|---|---|---|---|
| `npm test` | `0` | **65 passed, 0 failed** | 原有 59 项（3 项 `.env` 夹具按规则自动 skip）+ 新增 6 项 R5 单测全过 |
| `npm run test:integration` | `0` | **28 passed, 0 failed** | 原有 25 项 + 新增 3 项 R5 Electron 端到端集成测试全过 |
| 真 `codex` read-only + live 联网实测 | `0` | **通过（25.86s）** | 通过 `providers/openai.js` 真实调用 `/Users/a1/.npm-global/bin/codex`（`--sandbox read-only` + `--disable shell_tool --disable unified_exec` + `-c web_search="live"` + 空临时目录 + 白名单环境），询问「搜索今天的科技新闻，列出2条，每条附来源链接」，返回 2 条 2026-11-22 当天新闻与来源链接；实测发现 `web_search` item 中含 `images.openai.com/static-rsc-1/...` 缩略图链接，随后已在 `extractSources` 中过滤非来源静态图片资源并优先正文引用顺序 |

### 安全性与约束核对

- **read-only 沙箱与普通模式隔离**：`providers/openai.js` `chatCli` 在 `mode === 'web'` 与普通模式均固定 `--sandbox read-only`、`--disable shell_tool`、`--disable unified_exec`、空临时目录、白名单 `cliEnv()`、`shell: false`；仅 `mode === 'web'` 传 `web_search="live"`，普通模式传 `web_search="disabled"`；单测用假 codex 捕获真实 `argv` 断言通过。
- **本地数据不流向联网执行者**：`providers/openai.js` web 模式同样拒收 `tools` 与含工具历史（`TOOLS_UNSUPPORTED`）；`router.js` 命中本地文件意图时即使分类器判 `research/live` 也转 `mixed`；`leader.js` `LOCAL_TO_WEB_FORBIDDEN` 经单测验证对 `openai` 与 `gemini` 均生效。
- **detail 脱敏与纯文本渲染**：`grep -nE "innerHTML|outerHTML|insertAdjacentHTML|<img|<link|@import|fetch\(" index.html` 命中 **0** 处；单测与集成测试验证 `AIza*`、`sk-*`、`Bearer`、`?key=` 均被脱敏且 HTML 标签不被解析。
- **禁止项**：未读写 `.env`，未读 `~/.codex/`，未运行 `codex logout`，未增 `DEEPSEEK_MODEL`，未改动界面布局。

---

## 三、给 R5-B（Qoder）复核与 R5-C（AutoClaw）真机测试的备注

- R5-B 复核重点对应位置：
  - 沙箱与普通模式隔离：`providers/openai.js` `chatCli`（`argv`、`WEB_PROMPT`、`extractSources`、`rejectsTools`）
  - 本地数据隔离：`router.js`（`autoSelect`、`selectProvider`）、`leader.js`（`CAPABILITY_ALLOWED_PROVIDERS`、`validatePlanEligibility`）
  - 错误脱敏与纯文本渲染：`providers/chat-completions.js`（`sanitizeErrorDetail`、`normalizeHttpError`）、`providers/gemini.js`（`webSearch`）、`main.js`、`group-chat.js`、`index.html`（`appendErrorDetailLine`、`showError`）
  - 触发词：`router.js` `WEB_PATTERN` 与 `test/unit.js` 正反例单测
- R5-C 真机测试提示：
  - 自动模式问「今天有什么科技新闻」→ 路由到 GPT（Codex CLI `read-only` + `web_search="live"`），约 20–30 秒返回并在单聊回复下方显示「来源：…」行。
  - 手动选 Gemini 问「今天有什么科技新闻」→ 命中联网词走 Gemini webSearch，免费 key 返回 429 quota 后归 `QUOTA`，回退 DeepSeek 并在回退行与 reply-meta 显示「Gemini 额度不足」+ 灰色小字 `HTTP 429：…` + 「本次未联网」提示。
  - 负责人窗口派发一条 `research`（`publicWeb`）任务 → `config.json` 首选为 `openai`，派发给 GPT 走 `mode: 'web'` 联网检索并显示来源。
