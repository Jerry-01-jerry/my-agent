# my-agent 验收测试报告（任务书 06 · AutoClaw 执行）

- **验收日期**：2026-11-22（当日完成）
- **执行者**：AutoClaw（第 6 步验收方，按任务书约束：只测不改代码）
- **测试依据**：`tasks/04-gemini-check.md` → 测试清单见 `docs/api-check.md` 第三、四节（T1–T4）
- **代码基线**：Qoder 后端复核版（`docs/handoff-qoder.md`）+ Kimi 前端已合入（`index.html` 已含模型切换栏 / 黄条 / 重新检查，早于 handoff 文档描述）
- **约束遵守**：未改动任何仓库代码；全程未把任何真实 key 写进本报告或测试记录（本轮也没有真实 key 可写，见下）；测试用的假 key 值为固定占位串 `INVALID-ACCEPTANCE-TEST-KEY`，测试结束已从仓库清除

---

## 一、执行环境与方法

| 项 | 内容 |
| --- | --- |
| 机器 / 系统 | macOS（本机），工作目录 `/Users/a1/Desktop/my-agent` |
| 运行时 | Node 24，Electron ^45.3.2（`npx electron`） |
| Key 状态 | **项目无 `.env`，环境变量、shell 变量中 5 家 key 均不存在**（已用脚本逐项核实） |
| 方法 1 | 既有自动化基线：`npm test`（node test/unit.js）、`npm run test:integration`（真 Electron + 假 DeepSeek/Kimi 服务） |
| 方法 2 | 自建端到端 harness：真 Electron + 真 `main.js` / `preload.js` / `index.html`，通过 `window.api.chat` 与真实 DOM 点击驱动 UI，用「假 key / 不可达 BASE_URL / 删 key」构造 T3、T4 场景，`capturePage` 截图取证（截图见 `docs/test-report-assets/`） |
| 方法 3 | provider 层直调 harness（复现 `main.js` 的 agent 工具循环），用于绕过 UI 单独定位问题 |
| 方法 4 | 路由器直调（`router.js` 确定性规则）+ 工具层直调（`tools.js` 安全边界） |
| 方法 5 | 浏览器核对 5 家官方文档（base URL、模型名、参数），只记录查证到的内容，查不到的标「未确认」 |

**Harness 说明**：验收程序无法用鼠标操作 Electron 窗口，UI 交互通过页面内 DOM 事件驱动（与真人点击走同一段 `index.html` 事件处理代码）；「断网」场景因不能切断本机网络（会中断验收会话自身），采用 `*_BASE_URL` 指向不可达端口 `127.0.0.1:1` 模拟，与真实断网走同一条 `fetch failed → NETWORK` 代码路径。

---

## 二、结论总览

| 维度 | 结果 |
| --- | --- |
| 既有自动化基线 | ✅ 单元 20/20，集成 11/11，与交接文档声称一致 |
| `npm start` 打开应用 | ✅ 进程树完整（主进程 + GPU + 网络 + 渲染），持续运行无报错输出 |
| T1 5 家真实联通冒烟 | ⛔ **未执行（缺 5 家 key）** |
| T2 自动分派 | ✅ 可无 key 部分 5 项全过（混合拆分、联网词直通、无 key 优雅回退等）；⛔ 真实分类/真实联网未执行 |
| T3 异常与回退 | ✅ 17 项全过（含真实 DeepSeek 401 实测）；❗ 发现 1 个新问题（Gemini 假 key 归类错误）；真断网未做（模拟覆盖） |
| T4 手动切换 | ✅ 可无 key 部分 4 项全过；⛔ 5 家真实直发未执行 |
| 官方文档核对 | ❗ 发现 1 个 P1 级不一致（DeepSeek 默认模型名）+ 1 个 P1 级隐患（Gemini 联网引用） |
| 合计 | **通过 28 项，未执行 15 项（全部因缺 key），发现问题 6 个（P1×3，P2×3）** |

---

## 三、通过项明细

### 基线与启动

| 编号 | 项 | 实测 | 结果 |
| --- | --- | --- | --- |
| B-1 | `npm test`（单元） | 20 个用例全过：SSE 拆包、协议校验、错误归一化、.env 覆盖优先级、路由规则、Gemini 签名层级、Interactions 解析、.env 防读、200KB 截断 | ✅ |
| B-2 | `npm run test:integration`（集成） | 11 个用例全过：自动分派、缺 key 预检回退、500 回退 + streamId 唯一、拆包工具回灌 tool_call_id 对上、联网回退、混合拆分、无效选择、Kimi 跨轮 reasoning 回灌、DeepSeek 自身失败、6 轮封顶 | ✅ |
| B-3 | `npm start`（`npx electron .`） | 应用正常开窗；主进程 + 4 个 Helper 进程稳定运行无报错；后台日志为空；正常退出 | ✅ |

### T2 自动分派（无需真实 key 的部分）

| 编号 | 场景 | 实测 | 结果 |
| --- | --- | --- | --- |
| T2-6 | 混合任务（联网 + 本地文件） | `联网查一下最新的 Node.js LTS 版本，顺便读一下 ~/Desktop/test-note.txt 做对比。` → `mode:'mixed'`，直接返回拆分提示文案（含「拆成两条」），**未发起任何模型请求** | ✅ |
| T2-2a | 联网词直通（模式层） | `帮我查一下最新发布的 Electron 稳定版版本号…` → 不经分类器直派 `gemini / mode:'web'`，理由「需要联网核实最新信息。」 | ✅（真实 Interactions 调用未执行，见 T2-2 ⛔） |
| T2-7 | 代码题含「最新」不误判（模式层） | `写一个获取最新数据的函数，要求缓存。` → 未触发联网直通（WEB_PATTERN 不收裸「最新」），走分类器路径 | ✅ |
| T2-8 | 无 key 时自动模式优雅回退 | 分类器不可用（DeepSeek 无 key）→ `routeError:'NO_KEY'`，回复「未配置 key」，不崩溃不白屏 | ✅ |

### T3 异常、提示与回退

| 编号 | 场景 | 实测 | 结果 |
| --- | --- | --- | --- |
| T3-1a-1 | 全缺 key：黄条 + 输入锁定 | 黄条 `display:block` 且列全 5 个环境变量名；`textarea` 与发送按钮均 `disabled` | ✅（[截图](test-report-assets/nokey-ui.png)） |
| T3-1a-2 | 全缺 key：点击各家按钮 | 5 家按钮逐一点击均弹出对应 env 名提示（如「豆包 未配置，请在项目目录的 .env 填写 DOUBAO_API_KEY…」），选择保持「自动」不变 | ✅ |
| T3-1a-3 | 锁定状态发送拦截 | 输入框解锁 DOM 后强点发送，`ask()` 的 `providerAvailable` 守卫拦下，对话区无新气泡 | ✅ |
| T3-1a-4 | 补写 `.env` → 点「重新检查」立即解锁 | 写入假 key `.env` 后点重新检查：5 家 `hasKey` 全 true、输入框/发送解锁、黄条消失，**无需重启** | ✅（[截图](test-report-assets/recheck-unlock.png)） |
| T3-1b | 目标模型缺 key 预检回退（机制） | 仅配 DeepSeek（假 key），手动选 GPT 发消息：**不发 OpenAI 请求**，`fallback:{from:'openai',to:'deepseek',error:'NO_KEY'}`，步骤含「GPT 未配置 OPENAI_API_KEY，已回退 DeepSeek。」 | ✅ 机制全对（最终回答成功需真 DeepSeek key，见未执行清单）（[截图](test-report-assets/target-nokey.png)） |
| T3-1c-1 | 目标与 DeepSeek 均缺 key | 仅配 Gemini（假 key），手动选 GPT：`NO_KEY`，detail 同时点名 `OPENAI_API_KEY` 与 `DEEPSEEK_API_KEY`，不崩溃 | ✅ |
| T3-1c-2 | 自动模式无 DeepSeek key | 代码题自动分派：分类失败 → `NO_KEY`，detail「DEEPSEEK_API_KEY 未配置」 | ✅ |
| T3-2a | key 错（目标 401 → 回退 DeepSeek，机制） | 全假 key 手动选 GPT：GPT 请求真实发出并失败 → `fallback:{from:'openai',to:'deepseek',error:'AUTH'}`；界面不泄漏密钥与原始响应头 | ✅ 回退机制正确（DeepSeek 也为假 key 故最终 AUTH；「回退后由真 DeepSeek 答完」需真 key）（[截图](test-report-assets/wrongkey-gpt.png)） |
| T3-2b-1 | key 错（DeepSeek 自身 401）API 层 | 假 key 打**真实 api.deepseek.com**：归一化为 `AUTH`，detail「Authentication Fails, Your api key: \*\*\*\*-KEY is invalid (request_id: 31becd55-…)」——服务端已脱敏，无密钥泄漏 | ✅ |
| T3-2b-2 | key 错（DeepSeek 自身 401）UI 层 | 真实发送：红色错误气泡「key 不对（401）。检查 .env 里那串 key 抄全了没、前后有没有多余空格。」，完成后发送按钮恢复、失败轮不留入历史，无死循环 | ✅（[截图](test-report-assets/wrongkey-deepseek.png)） |
| T3-3b-1 | 单家不可达 → 回退（机制） | GPT 与 DeepSeek 的 BASE_URL 均指向不可达端口，手动选 GPT：`NETWORK` → 回退步骤 `{from:'openai',to:'deepseek',error:'NETWORK'}` → DeepSeek 也 `NETWORK` → 最终报 `NETWORK` | ✅ |
| T3-3b-2 | DeepSeek 自身不可达 | 手动选 DeepSeek：直接 `NETWORK`，无重试风暴 | ✅ |
| T3-3b-3 | 网络错误 UI 文案 | 「连不上当前 AI 的接口。检查网络或代理设置。\nfetch failed」，发送按钮恢复，界面不白崩不卡「思考中…」 | ✅（[截图](test-report-assets/unreachable.png)） |
| T3-4-1~7 | `.env` 防读 + 工具安全边界（临时假 `.env` 实测） | 原路径 / `~/` 拼接 / `..` 拼接 / Desktop 符号链接 / Desktop 硬链接全部 `PROTECTED`（「这是密钥文件，不能读」）；`/etc/hosts` → `OUT_OF_SCOPE`；白名单内正常读 | ✅ |
| T3-4-8 | 白名单内正常读 | `~/Desktop/test-note.txt` 读取成功（101 字节） | ✅ |

### T4 手动切换（无需真实 key 的部分）

| 编号 | 场景 | 实测 | 结果 |
| --- | --- | --- | --- |
| T4-7 | 缺 key 时点击置灰项 | 删 `MOONSHOT_API_KEY` 后点「重新检查」→ Kimi 置灰（`aria-disabled=true`）→ 点击仅弹提示「…填写 MOONSHOT_API_KEY…」，**选择保持 GPT 不变** | ✅（[截图](test-report-assets/kimi-missing.png)） |
| T4-8 | 手动选择不走分类器 | 手动选 Gemini + 联网词 → `mode:'web'`，理由「手动选择。」；手动选 GPT + 联网词 → `mode:'chat'` 且后端发出 `webRequested` notice（见问题 P2-4） | ✅（路由层；真实直发见 ⛔） |
| T4-9 | 无效手动选择 | `selection:'claude'` → `INVALID_INPUT`「无效的选择。」 | ✅ |

---

## 四、未执行项清单（全部因缺真实 key；执行前提见文末）

| 编号 | 内容 | 前置条件 |
| --- | --- | --- |
| T1-1 ~ T1-5 | 5 家各发 1 条普通消息 + 1 条工具读文件消息（含 DeepSeek thinking 关闭验证、GPT 空用量帧容忍、Kimi reasoning 回灌、Gemini thought_signature 二轮回灌、豆包 thinking 字段实测） | 对应家 key |
| T2-1 | 自动分派「写代码」→ GPT | DeepSeek（分类器）+ OpenAI key |
| T2-2 | 自动分派「查最新消息」→ Gemini `mode:'web'` 真实联网 + `sources` 引用 | DeepSeek + Gemini key |
| T2-3 | 自动分派「读长文」→ Kimi（已备 3000+ 字素材方案） | DeepSeek + Moonshot key |
| T2-4 / T2-5 | 扩展：中文短文案 → 豆包；日常闲聊 → DeepSeek | 对应家 key |
| T3-2a 完整版 | 真 key 场景「GPT key 无效 → 回退 DeepSeek 答完」 | 真 DeepSeek key + 故意错的 OpenAI key |
| T3-3a | 真实断网（Wi-Fi 关闭） | 验收方不能切断本机网络（会中断自身会话），已用不可达 BASE_URL 模拟同一代码路径（T3-3b） |
| T4-1 ~ T4-6 | 5 家手动直发各 1 条 + 切回自动 | 对应家 key |
| T1 附带 | DeepSeek `deepseek-flash` 默认模型名实测（见 P1-1，**建议真 key 到手后第一件事就测它**） | DeepSeek key |

---

## 五、发现的问题（按优先级，交给 DeepSeek / Qoder 修，验收方未改代码）

### P1-1 DeepSeek 默认模型名 `deepseek-flash` 与官方文档不符（建议最快修）

- **现象**：`providers/deepseek.js` 的 `DEFAULT_MODEL='deepseek-flash'`；但官方文档模型列表（[api-docs.deepseek.com/zh-cn](https://api-docs.deepseek.com/zh-cn)，2026-11-22 查证）只有 **`deepseek-v4-flash`、`deepseek-v4-pro`**（`deepseek-chat` / `deepseek-reasoner` 已宣布 2026-07-24 弃用），**没有 `deepseek-flash`**。
- **影响**：默认配置下所有 DeepSeek 请求（**包括自动分派的分类器**）大概率返回 400 Model Not Exist → 自动分派整条链路不可用；「回退 DeepSeek」兜底也随之失效。`docs/api-check.md` 里「deepseek-flash 对应 DeepSeek-V4.1-Flash 系列」的说法与官方文档矛盾，未确认是否存在未公开别名。
- **不改代码的临时规避**：`.env` 里配 `DEEPSEEK_MODEL=deepseek-v4-flash`（该覆盖已由单元测试验证生效）。
- **涉及文件**：`providers/deepseek.js`（DEFAULT_MODEL）、`.env.example`（注释示例）、`docs/api-check.md`（核对结论待修正）。

### P1-2 Gemini「key 错」被归为「接口错误」而非「key 无效」，且错误详情丢失

- **现象（实测取证）**：用假 key 调真实 Gemini 兼容端点，返回 **HTTP 400**（不是 401/403），响应体为**数组包裹**：`[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]`。当前 `normalizeHttpError` 只把 401/403 归 `AUTH`，400 落到 `HTTP`（界面显示「接口错误」）；`safeErrorText` 只解析对象形状的 `data.error.message`，数组形状取不到 → detail 为空。
- **复现记录**：手动选 Gemini（仅配假 Gemini key）→ 返回 `ok:false, error:'HTTP'`，detail「接口错误（且未配置 DEEPSEEK_API_KEY，无法回退）」，真实错误原因「Please pass a valid API key」未透出（[截图](test-report-assets/only-gemini.png)）。
- **影响**：Gemini 用户 key 抄错时看不到「key 不对」提示，会误以为是别的问题。
- **修复建议**：`normalizeHttpError`/`safeErrorText` 兼容 400 + `error.status==='INVALID_ARGUMENT'` 且消息含 API key 字样的情况归 `AUTH`；解析数组包裹的错误体。
- **涉及文件**：`providers/chat-completions.js`（`normalizeHttpError`、`safeErrorText`）。

### P1-3 Gemini 联网检索的 `sources` 疑似恒为空（待真 key 实测确认）

- **现象（文档核对发现）**：官方流式文档（[ai.google.dev/gemini-api/docs/interactions/streaming](https://ai.google.dev/gemini-api/docs/interactions/streaming)，2026-11-22 查证）明确 `interaction.completed` 事件**「Does not include `steps` in the response」**；而 `providers/gemini.js` 的 `webSearch` 正是从 completed 事件的 `interaction.steps` 里抽 `url_citation`。正文解析（`step.delta` / `delta.type==='text'`）与官方文档一致 ✅。
- **影响**：即使 key 正常，T2-2 预期的「返回 `sources` 引用来源」很可能失效（正文仍可用）。`docs/api-check.md` 声称引用位于「completed 态的 `steps[].content[].annotations[]`」——该说法与官方流式文档矛盾，可能只对非流式响应成立。
- **修复方向**：从 `google_search_result` 类 step 事件或非流式响应中取引用；真 key 到手后先实测再改。
- **涉及文件**：`providers/gemini.js`（`collectCitations` 调用处）、`docs/api-check.md`。

### P2-4 「手动选非 Gemini + 联网词」的「本次未联网」提示前端不渲染

- **现象**：后端按契约发出 `notice` 事件（本轮实测已发出），但 `index.html` 的 `onStatus` 处理器不处理 `notice` 类型，用户看不到「本次未联网，无法核实实时信息。」（handoff-qoder.md 已声明留给前端，本轮确认仍未合入）。
- **涉及文件**：`index.html`。

### P2-5 真实断网（Wi-Fi 关闭）场景未执行

- **原因**：验收在用户本机进行，切断网络会中断验收会话自身；已用「BASE_URL 指向不可达端口」模拟（T3-3b 三项全过），与真实断网走同一条 `fetch failed → NETWORK` 归一化路径。结论可信，但「系统代理场景下的断网表现」未覆盖。

### P2-6 `index.html` 兼容旧错误码的死代码

- **现象**：`showError` 里 `res.error === 'HTTP 401'` / `'HTTP 402'` / `'HTTP 429'` 三个分支永不命中（后端错误码早已是 `AUTH`/`QUOTA`/`RATE_LIMIT`）。不影响功能（实测 401 文案正常显示），可顺手清理。

---

## 六、5 家官方文档核对表（核对日期：2026-11-22，均以官方文档/实测为准）

| 厂商 | 代码默认 Base URL | 核对结论 | 代码默认模型名 | 核对结论 |
| --- | --- | --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/chat/completions` | ✅ 与官方一致 | `deepseek-flash` | ❌ **官方列表没有此名**（现为 `deepseek-v4-flash` / `deepseek-v4-pro`），见 P1-1 |
| OpenAI (GPT) | `https://api.openai.com/v1/chat/completions` | ✅ 与官方一致 | `gpt-5-mini` | ✅ 在官方模型列表（另已有 gpt-5.2 / gpt-5.1 等新系） |
| Moonshot (Kimi) | `https://api.moonshot.ai/v1/chat/completions` | ✅ 与官方一致（官方 env 名同为 `MOONSHOT_API_KEY`） | `kimi-k3.1-pro` | ✅ 官方模型列表在售旗舰（另 `kimi-k3`、`kimi-k3.1-pro-highspeed`）；`reasoning_effort`（low/high/max）与代码用法一致 |
| Google (Gemini) | 兼容 `…/v1beta/openai/chat/completions`；联网 `…/v1beta/interactions`（`x-goog-api-key`，`input` 单文本，`store:false`） | ✅ 全部与官方一致 | `gemini-3.8-flash` | ✅ 在官方 Interactions 支持模型列表（更新已有 Gemini 4 系） |
| 火山 (豆包) | `https://ark.cn-beijing.volces.com/api/v3/chat/completions` | ✅ 与官方 API 文档一致 | `doubao-seed-2-1-pro-260915` | ✅ 在官方模型列表（2026-11-19 更新版）；官方确认「深度思考默认开启，Chat API 传 `thinking.type=disabled` 可关闭」——代码的显式关思考与官方口径一致 |

依据链接：[DeepSeek 文档](https://api-docs.deepseek.com/zh-cn) · [OpenAI 模型列表](https://platform.openai.com/docs/models) · [Kimi 模型列表](https://platform.kimi.ai/docs/models.md) · [Kimi Quickstart](https://platform.kimi.ai/docs) · [Gemini OpenAI 兼容](https://ai.google.dev/gemini-api/docs/openai) · [Gemini Interactions](https://ai.google.dev/gemini-api/docs/interactions) · [Gemini Interactions 流式](https://ai.google.dev/gemini-api/docs/interactions/streaming) · [火山方舟模型列表](https://docs.volcengine.com/docs/ark/model-list) · [火山方舟 API 概览](https://api.volcengine.com/api-docs/?serviceCode=ark&version=2024-01-01)

另：Kimi 国内站 `https://api.moonshot.cn/v1/chat/completions` 端点与「双区服 key 不互通」说法本轮未单独复核（国际站已证实），保持「未确认」；OpenAI `max_completion_tokens` 用法与 api-check.md 一致，未单独复核官方参数页。

---

## 七、真实 key 到手后的补测清单（最小集）

1. `.env` 填入各家真实 key（**不要提交仓库**），并加一行 `DEEPSEEK_MODEL=deepseek-v4-flash`（规避 P1-1，或先不加、实测 `deepseek-flash` 是否真 400 以确认问题）。
2. 跑 T1-1 ~ T1-5（每家普通消息 + 读 `~/Desktop/test-note.txt` 工具消息），重点看：DeepSeek 是否 400（P1-1）、Gemini 工具二轮是否 400（thought_signature 回灌）、Kimi 二轮是否 400（reasoning 回灌）。
3. 跑 T2-1/2/3（真实自动分派三类），重点看 T2-2 的 `sources` 是否为空（P1-3）。
4. 跑 T4-1 ~ T4-6（5 家手动直发 + 切回自动）。

## 八、验收产物与证据

- 本报告：`docs/test-report.md`
- UI 截图证据（8 张，真 Electron 窗口 `capturePage` 取得）：`docs/test-report-assets/`
  - [nokey-ui.png](test-report-assets/nokey-ui.png)：全缺 key 黄条 + 输入锁定
  - [recheck-unlock.png](test-report-assets/recheck-unlock.png)：补写 .env 后「重新检查」立即解锁
  - [target-nokey.png](test-report-assets/target-nokey.png)：GPT 缺 key 预检回退
  - [wrongkey-deepseek.png](test-report-assets/wrongkey-deepseek.png)：DeepSeek 假 key 401 文案
  - [wrongkey-gpt.png](test-report-assets/wrongkey-gpt.png)：GPT 假 key → 回退 DeepSeek
  - [unreachable.png](test-report-assets/unreachable.png)：网络错误文案
  - [only-gemini.png](test-report-assets/only-gemini.png)：Gemini 假 key 显示「接口错误」（P1-2 现象）
  - [kimi-missing.png](test-report-assets/kimi-missing.png)：缺 key 置灰拦截
- 测试期间工具调用已按应用设计写入 `logs/audit.jsonl`（应用自身行为，非验收改动）。
- 测试夹具（`~/Desktop/test-note.txt`、假 `.env`、符号/硬链接）已全部清理，仓库无验收残留、代码零改动。
