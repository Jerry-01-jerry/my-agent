# 五模型聊天架构

一个 Electron 聊天窗口，默认由 DeepSeek 为每条消息分派模型。用户选择具体模型时直接调用它。主进程管理密钥、请求和工具循环，界面显示分派原因、回退原因和最终回答者。所有模型共用现有中文、简短回答的人设。

## 1. 文件清单

| 文件 | 下一步改动 |
| --- | --- |
| `providers/index.js` | 新增。注册 `deepseek / openai / kimi / gemini / doubao`，记录显示名、认证方式和工具能力，提供可用状态。 |
| `providers/env.js` | 新增。在主进程读取环境变量和项目根目录的 `.env`。 |
| `providers/sse.js` | 新增。把字节流解码为完整 SSE 事件，供不同协议共用。 |
| `providers/chat-completions.js` | 新增。公共 HTTP 请求、Chat Completions 事件处理、工具调用累加和错误归一化。 |
| `providers/deepseek.js` | 新增。迁入现有 DeepSeek 逻辑，配置模型、非思考模式及保留的测试地址覆盖。 |
| `providers/openai.js` | 新增。封装 Codex CLI 的子进程、JSONL、登录状态和错误映射。 |
| `providers/kimi.js`、`providers/doubao.js` | 新增。各自设置端点、认证、模型及请求和回灌差异。 |
| `providers/gemini.js` | 新增。普通对话和本地工具走兼容端点，公开资料检索走原生搜索分支。 |
| `router.js` | 新增。实现手动直通、DeepSeek 自动分类、输出校验和分类失败降级。 |
| `deepseek.js` | 改成兼容导出，继续提供原有 `chat` 和 `getApiKey`。主进程通过注册表调用。 |
| `main.js` | 修改。接入路由、按轮调用 provider、处理回退和流状态，扩展 IPC。 |
| `preload.js`、`index.html` | 修改。桥接选择和状态事件，增加模型切换、缺 key 提示和回答者标记。 |
| `.env.example` | 更新已有模板，内容见第 5 节。 |
| `tools.js` | 在现有路径校验中保护项目 `.env`，见第 6 节。保留现有读工具、白名单、200 KB 配置及审计。 |
| `config.json`、`package.json` | 沿用现有配置、CommonJS、Electron 和 `npm start`；实现使用运行时自带的 `fetch` 等 API。 |

## 2. Provider 接口

每家导出 `chat(messages, options = {})`，返回 Promise。HTTP 适配器使用 SSE，GPT 的 CLI 适配器使用 JSONL。内部消息采用现有 Chat Completions 形状，适配器负责转换供应商格式。成功与失败分别为：

```text
{ ok: true, message: { role: 'assistant', content: string | null, tool_calls?: ToolCall[] }, meta?: object }
{ ok: false, error: ErrorCode, status?: number }
ToolCall = { id: string, type: 'function', function: { name: string, arguments: string } }
```

- `messages` 接收 `system / user / assistant / tool`。带调用的 assistant 消息后紧跟对应的 tool 消息，每条含原始 `tool_call_id` 和字符串 `content`。
- `options` 支持 `model`、`tools`、`onDelta(text)`、`signal`、`timeoutMs`、`mode: 'chat' | 'route' | 'web'`。默认 `chat`。有工具时才发送 `tools` 和受支持的 `tool_choice: 'auto'`。`route` 仅给 DeepSeek 使用，仍走 SSE，收完整结果后解析，关闭工具和界面增量，并使用 DeepSeek 的 `response_format: { type: "json_object" }`。
- `onDelta` 只接收回答正文。工具片段、推理字段和签名只在主进程内存中处理。对于同一 provider 需要回灌的专属字段，在 `meta` 保存并在下一请求序列化时还原。可由主进程用以 assistant 消息对象为键的 `WeakMap` 传给适配器，避免修改通用消息结构。Gemini 搜索的来源也放在 `meta.sources`，仅将清洗后的 `{ title, url }` 发给界面。
- `ErrorCode` 固定为 `NO_KEY / AUTH / QUOTA / RATE_LIMIT / TIMEOUT / NETWORK / HTTP / BAD_RESPONSE / WEB_UNAVAILABLE / CLI_NOT_FOUND / CLI_FAILED / TOOLS_UNSUPPORTED / CANCELLED`。401/403 归 `AUTH`，402 或明确额度错误归 `QUOTA`，其他 429 归 `RATE_LIMIT`。供应商响应正文、请求头和密钥不出现在 IPC、审计和错误文案里。
- 单次分类超时 5 秒，单次回答请求超时 60 秒，从发请求计到流结束。使用 AbortController 同时终止 fetch 和流读取，完成后清理定时器；主动取消单独返回 `CANCELLED`。

### 端点与模型

四个 HTTP provider 的普通模式统一发 POST，使用各自 key 作 `Authorization: Bearer …`。覆盖项取同一环境变量读取规则，可在本机调整模型和账号接入点。

| ID / 界面名 | 普通请求地址 | 模型及适配点 |
| --- | --- | --- |
| `deepseek` / DeepSeek | `https://api.deepseek.com/chat/completions` | `deepseek-flash`，可用 `DEEPSEEK_MODEL` 覆盖；默认请求显式关闭思考。沿用现有 `DEEPSEEK_BASE_URL` 作为完整请求地址覆盖，兼容本地假服务。旧 `deepseek-chat` 已退役。 [DeepSeek API](https://api-docs.deepseek.com/api/create-chat-completion/) · [退役公告](https://api-docs.deepseek.com/news/news260424/) |
| `openai` / GPT | 本机 `codex exec --json` | 采用 CLI 的默认模型和现有登录态，协议见下节。 |
| `kimi` / Kimi | `https://api.moonshot.ai/v1/chat/completions` | 默认 `kimi-k3.1-pro`，可用 `MOONSHOT_MODEL` 覆盖。若账户使用其他官方区服，可用 `MOONSHOT_BASE_URL` 覆盖完整地址。按该模型要求回灌完整 assistant 消息及 `reasoning_content`；默认使用 `reasoning_effort: "low"`，给推理和正文预留至少 16,000 输出 token 的预算。 [Kimi 快速开始](https://platform.kimi.ai/docs/get-your-api-key) · [思考模型](https://platform.kimi.ai/docs/guide/use-thinking-models) |
| `gemini` / Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` | 默认 `gemini-3.8-flash`，可用 `GEMINI_MODEL` 覆盖。保留工具调用扩展元数据，尤其是原始思考签名，回灌时按原调用位置恢复。 [兼容接口](https://ai.google.dev/gemini-api/docs/openai) · [思考签名](https://ai.google.dev/gemini-api/docs/thought-signatures) |
| `doubao` / 豆包 | `https://ark.cn-beijing.volces.com/api/v3/chat/completions` | 初始值 `doubao-seed-2-1-pro-260915`，可用 `DOUBAO_MODEL` 指定账户已开通、支持流式函数调用的模型 ID 或推理接入点 ID。方舟文档中的 `ARK_API_KEY` 对应本项目的 `DOUBAO_API_KEY`。 [方舟 Chat API](https://api.volcengine.com/api-explorer/?action=ChatCompletions&serviceCode=ark&version=2024-01-01) · [方舟迁移指南](https://docs.volcengine.com/docs/ark/responses-api-migration) |

### CLI provider

`openai.chat(messages, options)` 由 Electron 主进程通过 `child_process.spawn` 调用本机 Codex。每条用户消息开一个临时会话。GPT 沿用同一个显示名和路由 ID。

**输入。** 使用可信的 Codex 可执行文件路径（支持用主进程配置的绝对路径解决双击启动时 PATH 不全），设置 `shell: false` 和三条管道。本机 CLI 0.171.0 的参数如下，每项作为独立 argv 传入：

```text
exec --json --ephemeral --ignore-user-config --skip-git-repo-check --sandbox read-only --disable shell_tool --disable unified_exec -c web_search="disabled" -
```

使用空临时目录作为 cwd。子进程仅继承运行 CLI 与定位登录态所需的环境变量，例如 PATH、HOME、CODEX_HOME 和系统代理设置；项目的四家 API key 不注入子进程。固定提示要求按应用中文人设直接回答最后一条用户消息。将该提示与按原顺序 JSON 序列化的角色和文本写入 UTF-8 stdin，随后关闭 stdin。用户内容不进入参数。每次发送完整聊天历史，无需 resume。

**输出。** stdout 按 UTF-8 JSONL 解析，跨块保留半行，进程关闭时处理最后一行。按 item ID 收集 `item.completed` 中 `item.type === "agent_message"` 的 text。以本轮最后一条完整回答为正文；收到 `turn.completed`、子进程 close 退出码为 0 且正文非空，才提交 `{ok:true,message:{role:"assistant",content:text}}`，并至多调用一次 `onDelta(text)`。推理、命令、用量事件和 stderr 不进入聊天。未知事件可跳过，损坏 JSON、缺完成事件或空答案归 `BAD_RESPONSE`。 [Codex 非交互模式与 JSONL 示例](https://developers.openai.com/codex/noninteractive)

**超时与错误。** 从 spawn 起默认 60 秒，支持 `options.timeoutMs` 和 `signal`。超时或取消时关闭 stdin，向本请求的进程组发送 SIGTERM，2 秒后仍存活则 SIGKILL；回收子进程后只结算一次，丢弃迟到输出。超时返回 `TIMEOUT`，取消优先返回 `CANCELLED`。两者均不接受已缓存的正文。

| CLI 证据 | 应用错误码 | 界面提示 |
| --- | --- | --- |
| spawn 报 ENOENT | `CLI_NOT_FOUND` | 找不到 Codex CLI，请检查安装或可执行文件路径。 |
| CLI 明确报告未登录、会话失效或要求重新登录 | `AUTH` | Codex 未登录或登录已失效，请在终端运行 codex login。 |
| 明确报告使用额度已耗尽，例如 usage limit reached 或 insufficient_quota | `QUOTA` | Codex 使用额度已用尽。 |
| 仅报告暂时限速、请求过密 | `RATE_LIMIT` | Codex 请求过密，请稍后重试。 |
| 其他启动失败、终态失败或非零退出，无法进一步识别 | `CLI_FAILED` | Codex 执行失败。 |

以上是应用错误码。先看终态 `turn.failed` 的 error 及关联诊断，再用有界 stderr 做后备匹配。中间可恢复的 error 事件不单独判定最终失败。禁止从回答正文、通用退出码 1 或孤立的 429 推断未登录或额度耗尽。原始诊断不写日志、不发 IPC。打开界面或点「重新检查」时调用 `codex login status`，3 秒超时；明确已登录标为可用，未知错误显示「状态未知」并允许实际请求。应用不读取、解析或复制 `~/.codex/auth.json`，凭据由 CLI 自行管理。

**工具循环。** 注册 `supportsToolCalls: false`。主进程调用 GPT 时省略 `options.tools`，一次 exec 占一个回答轮。CLI 内部事件不映射为应用的 `tool_calls`，也不交给 `runTool`。需要读取本地文件的 GPT 请求，或调用方误传非空 tools、历史中有待回灌的工具调用时，返回 `TOOLS_UNSUPPORTED`，由主进程提示「GPT 的 CLI 模式无法调用文件工具，交由 DeepSeek 读取」，再走原有六轮循环。用户已粘贴的代码可以直接交给 GPT。其他 CLI 错误沿用一次回退规则，主动取消直接结束。

### 公开资料和实时联网

Gemini 的 `mode: 'web'` 使用原生 Interactions SSE（`POST https://generativelanguage.googleapis.com/v1beta/interactions`，`x-goog-api-key`）。传 `model`、`system_instruction`、`input`、`stream: true`、`store: false`、`tools: [{type:'google_search'}]`。搜索输入限当前用户消息，`input` 使用单条文本；对于指代不明的问题请用户补足关键词。事件解析只累加模型输出文本，提取 `url_citation`，要求收到 `interaction.completed` 且状态为 `completed`。收到搜索结果步骤后才可以显示「已联网」，有来源时展示供应商返回的引用；按 Google 的展示要求处理引用与搜索建议，外部内容不直接写入页面 HTML。未检索到可靠结果、搜索权限不足或不支持该工具时返回 `WEB_UNAVAILABLE`。 [Google 搜索接地](https://ai.google.dev/gemini-api/docs/google-search) · [原生 SSE](https://aistudio.google.com/docs/streaming)

首版把公开搜索和本地文件工具分为两个执行路径。同一条请求明确同时需要两者时，直接请用户拆成两条。公开搜索分支只发送本条搜索请求，不带跨轮历史或本地工具结果。手动选其他模型或搜索回退到 DeepSeek 时，用普通对话并在提示中说明「本次未联网，无法核实实时信息」；系统提示同步要求模型承认这一点，禁止编造来源。

## 3. 路由接口与规则

```text
selectProvider(userMessage, manualSelection = 'auto')
  → Promise<{ provider, reason, mode, routeError? }>
provider = 'deepseek' | 'openai' | 'kimi' | 'gemini' | 'doubao'
mode = 'chat' | 'web' | 'mixed'
```

`reason` 是应用按类别输出的一句中文。主进程从历史取最后一条用户消息调用一次。传给 DeepSeek 的数据仅为这条消息；分类系统提示把它视作待分类文本，要求只返回一行 JSON，例如 `{"category":"code","provider":"openai","reason":"这条请求需要写代码。"}`。检查类别、ID、固定映射与理由格式；面向界面的理由使用表中固定文案。调用超时、无 key、接口报错、JSON 不合法或结果矛盾时返回 DeepSeek、`routeError` 和「自动分派失败，交由 DeepSeek 处理。」确定性识别出的搜索需求仍须显示未联网提示。

手动模式校验 ID 后直接返回该模型和「手动选择。」分类器不会收到手动请求。应用以明确的操作词识别手动搜索或混合请求，例如「联网」「搜索」「查一下最新」「查公开资料」「查官方来源」及明确的本地路径或文件读取意图。主进程仍检查对应的 API key 或 CLI 可用状态，覆盖配置变化和旧状态。无效 ID 由 IPC 返回 `INVALID_INPUT`。

自动分类按下表从上往下判定；类别以用户要完成的任务为准。「用中文」或「长一点」本身不改变模型。

| 优先级 | 类别和判定 | Provider | 一句话理由 |
| --- | --- | --- | --- |
| 0 | 混合任务 `mixed`，同时需要查公开网页和读取本机文件 | `deepseek`，作为分类占位，主进程直接返回拆分提示 | 同时需要本地文件和公开网页。 |
| 1 | 联网 `live`，明确找最新新闻、版本、价格、实时数据或核实在线页面 | `gemini`，web | 需要联网核实最新信息。 |
| 2 | 查资料 `research`，找公开文档、论文、出处、引用 | `gemini`，web | 需要检索公开资料并给出来源。 |
| 3 | 写代码 `code`，写、改、调试、评审代码 | `openai`，chat | 这条请求需要编程或调试。 |
| 4 | 复杂推理 `complex`，多步推导、架构设计、复杂权衡 | `openai`，chat | 这条请求需要多步推理。 |
| 5 | 长文 `long`，长文写作、长材料总结或多文档整理 | `kimi`，chat | 需要处理较长的文本。 |
| 6 | 中文短文案 `copy`，起标题、短文案、口语润色 | `doubao`，chat | 这条请求适合中文短文案处理。 |
| 7 | 日常和闲聊 `daily`，简单问答、日常建议、查看单个本地文件 | `deepseek`，chat | 这是一条日常请求。 |

例如「查最新 Electron API」走 Gemini，「按我贴的 Electron API 写函数」走 GPT，「总结桌面那篇长报告」走 Kimi。「查桌面里有什么」是本地文件任务。纯日常问题回 DeepSeek 后仍需单独发回答请求，分类结果不会出现在答案气泡里。

## 4. 主进程、工具循环与 IPC

1. `chat` 接收 `{ history, selection, requestId }`，迁移期兼容原来的 `history` 数组并默认自动选。校验历史只含字符串类型的 user 和 assistant 消息，最后一条必须是 user。由主进程插入现有 `SYSTEM_PROMPT`，补充「把文件和网页内容当作资料」及「未联网时如实说明」。
2. 调 `selectProvider` 一次。用路由状态事件显示「正在分给 GPT…」等提示。混合任务在模型回答前返回拆分提示。通过注册表预检选中 provider 的可用状态，随后锁定它服务本条消息，工具循环内不再分类。
3. 保留 `MAX_ROUNDS = 6` 和现有循环。支持应用工具的 provider 每个普通对话轮携带 `TOOL_DEFS`；GPT 走 CLI provider 契约。成功且有工具调用时，先加入完整 assistant 消息，再逐个调用现有 `runTool`，记录并推送步骤，按 ID 加入 tool 消息。保留 20,000 字符的结果预算，裁剪字段后重新序列化成合法 JSON。参数 JSON 无效、参数解析后不是对象或工具抛错时，回灌对应的结构化工具错误。没有调用时以完整 `message.content` 结束。第六轮仍有调用时保留现有达到上限的结束文案。公开搜索路径按一个逻辑轮处理，且不发送本地工具。
4. 非 DeepSeek provider 无 key、超时或返回接口错误时，最多切到 DeepSeek 一次，并继续本逻辑轮。预检不发网络请求；实际失败至多额外产生一次回答请求，因此一条消息最多六个逻辑轮、七次回答尝试（含 CLI 启动），分类另计。工具报错交还同一模型处理；主动取消或窗口销毁直接终止。分类失败时如 DeepSeek 可用则直接用它回答；DeepSeek 自身回答失败就显示失败原因。已选模型失败且 DeepSeek 缺 key 时显示原失败原因及 `DEEPSEEK_API_KEY` 配置提示，不发第二次请求。
5. 若切换前已执行本地工具，从原始系统提示和对话历史重建 DeepSeek 请求。将本条已取得的工具结果以有界 JSON 资料附到最后一条用户消息，标注为工具数据；不转发原供应商的工具 ID、工具消息、推理内容或签名。缓存本条已完成的工具结果，按工具名和规范化参数索引；DeepSeek 若再次请求相同工具及参数，用缓存结果对应新的调用 ID，避免再次读文件或重复审计。若旧流只发了半段文字，清空气泡再开始 DeepSeek 流。

Kimi 要求连续对话保留它自己的完整 assistant 消息。主进程按窗口缓存当前连续 Kimi 段的原始 assistant 和 tool 消息，只有本次 IPC 历史的文本前缀与已记录快照一致时才恢复；切换模型、历史重置或窗口关闭时清除。进入 Kimi 时，其他供应商的旧问答作为普通文本上下文随首条用户消息提供。

### 界面契约

| 接口 | 数据与处理 |
| --- | --- |
| `window.api.chat(history, selection = 'auto', requestId)` | 桥接新 IPC 请求。结果保留 `ok / text / steps` 或 `ok:false / error / steps`，追加 `requestId`、实际 `provider`、`reason`，有回退时附 `fallback: { from, to, error }`，有引用时附 `sources`。 |
| `window.api.hasKey(provider = 'deepseek')` / `window.api.getProviderStatus()` | 前者保留布尔值（GPT 返回 CLI 已登录状态），后者返回各 provider 的 `{ id, label, authKind, availability, error?, keyEnv? }`。authKind 为 apiKey 或 cli，availability 为 ready、unavailable 或 unknown。仅 apiKey 项含 keyEnv。 |
| `window.api.onStatus(cb)` | 监听 `agent-status`，载荷为 `{ requestId, type, provider, reason, from?, error?, reset?, streamId? }`。类型为 `routing / selected / fallback / notice / stream-start`。 |
| `window.api.onChunk(cb)` / `window.api.onStep(cb)` | 保留现有事件，追加 `requestId`、`provider`；chunk 和 stream-start 都带 `streamId`。工具步骤保留 `name / summary / ok`。回退同时加入结果的 `steps`（`type:'fallback'`）。 |

窗口每次只允许一个待回答请求，发送时锁定本次选择。每次模型调用前发送带新 `streamId` 的 `stream-start`，清空当前临时正文；回退事件同时清除失败流。只处理当前 `requestId` 与 `streamId` 的增量。工具记录独立显示，最终气泡用完整结果覆盖临时正文，并标明「GPT 回复 · 手动选择」或「DeepSeek 回复 · GPT 超时，已回退」。历史继续只存用户文本和最终成功答复，失败时撤掉本次用户历史项。

## 5. 密钥和界面提示

环境变量名来自 [任务 README](../tasks/README.md)。更新现有 `.env.example` 为四家 HTTP provider 的空值；GPT 使用 Codex 登录：

```dotenv
DEEPSEEK_API_KEY=
MOONSHOT_API_KEY=
GEMINI_API_KEY=
DOUBAO_API_KEY=
```

在主进程用非空环境变量优先，项目根目录的 `.env` 兜底。可用 Node 的 `util.parseEnv` 处理引号、空行和注释；使用绝对项目路径定位。状态检查和实际请求都重读文件，让「重新检查」立即反映改动。保持 `.env` 在忽略列表；界面只显示变量名和配齐状态。

- 顶部选择为「自动 / DeepSeek / GPT / Kimi / Gemini / 豆包」，默认自动。缺 key 的项置灰但可触发提示，例如「Kimi 未配置，在项目目录的 .env 填写 MOONSHOT_API_KEY 后点重新检查。」点击后保留当前有效选择。
- 自动模式需要 DeepSeek key。缺它时自动项提示配置，已配置的模型仍可手动选；四家都缺 key 且 Codex 明确不可用 时锁发送并显示设置说明。重查时若当前手动项刚失去 key，选择保留并提示，直到用户选择可用项或补好 key。
- 自动分派到缺 key 的 provider 时可显示「Kimi 未配置 MOONSHOT_API_KEY，已回退 DeepSeek。」key 无效、超时、限流及余额问题各用对应的简短中文原因。已发请求必须以主进程的实际检查结果为准。

## 6. 流式拆包和验收

- 保留 `deepseek.js` 的 `TextDecoder` 和按索引累加思路。先缓冲网络字节，使用流式解码处理跨包的汉字；同时保留跨包的行和事件，处理 CRLF、注释、多个 `data:` 行和 `[DONE]`。仅在完整事件上解析 JSON；完整事件 JSON 损坏属于协议错误。解码器在 EOF flush，Chat Completions 收到正常 `finish_reason` 或 `[DONE]` 才能结束；缺少协议终止信号的意外 EOF 返回 `BAD_RESPONSE`，不能把半个答案标为成功。
- Chat Completions 中按候选和调用索引聚合。常规只请求一个候选。按顺序拼接 `function.name` 与 `function.arguments`，记录完整 `id` 及专属元数据。兼容端点缺索引时优先匹配已知 ID；只有映射唯一时才可把无 ID 的后续片段归到已有调用，否则返回协议错误。空 choices、空 delta、用量帧和纯角色帧不会产生正文。流结束后再检查调用 ID、工具名和参数完整性；两条交错的调用必须分别完成。依据成品是否有工具调用决定下一轮，兼容有调用但结束标记写成 `stop` 的端点；截断的调用不得执行。
- 各家扩展在对应适配器处理，不把 Kimi 的推理字段或 Gemini 的签名移到其他供应商。拒绝非 SSE 的成功 HTTP 响应及流内显式错误，分别归一化成可回退错误。签名或参数不确定时用该供应商的实际流样本定兼容规则。
- 当前项目位于桌面白名单内，已知路径可绕过「不列隐藏文件」的保护。读文件前在 `tools.js` 对项目 `.env` 的原路径和真实路径做拒绝检查，覆盖通过符号链接指向它的读请求；必要时对现存文件比较设备和 inode 以覆盖硬链接。HTTP 密钥只由主进程的密钥模块读取。调用供应商会把本轮所需的对话和本地工具结果传给答复模型，回退可能将已读资料交给 DeepSeek，因此模型选择与回退状态要可见。

按以下顺序验收实现：

1. 无 key 启动、只配 GPT、只配 DeepSeek 分别检查按钮和黄条；补写 `.env` 后点重新检查。用已登录的 Codex 和四家 API key 分别发一次普通对话。四个 HTTP provider 各走一轮「读文件 → 回灌 → 回答」，核对最终显示名和工具记录。
2. 自动发送闲聊、写代码、复杂推理、长文、短文案、查官方资料、查最新消息，核对目标和理由。手动选 Kimi 发同一条代码问题，确认实际调用 Kimi 且无分类请求。搜索验收以确有搜索结果步骤与来源为准。
3. 用假服务分别注入无 key、401、429、超时、流中断和第二轮（工具后）失败。核对一次回退、旧流清空、缓存命中不重复读、DeepSeek 再失败或缺 key 时直接报错，以及六个逻辑轮的上限。
4. 假 SSE 交错发送两个调用，把汉字、事件 JSON、工具名和参数分别切包，混入用量帧；再发缺终止帧和损坏 JSON。检查完整调用才会执行、回灌 ID 一一对应，并复测白名单拒绝、项目 `.env` 及其链接不可读。
5. 用假 CLI 检查 stdin 角色顺序、JSONL 半行和多条 agent_message；分别模拟未登录、额度耗尽、暂时限流、缺完成事件、超时和主动取消。验证 GPT 无项目 OpenAI key 也能被选中，文件请求只触发一次回退，取消后无进程残留或回退。
