# R5-B 交付说明：复核 R5-A（第五轮）

- **执行方**：Qoder（Qwen4-Max，高）
- **依据**：`tasks/BOARD.md` R5-B 行、`tasks/10-round5.md`、`docs/handoff-r5-a.md`
- **范围约束**：只改 R5-A 改过的文件（本次实际改动：`providers/chat-completions.js`、`router.js`、`test/unit.js`）；未读未写 `.env`，未读 `~/.codex/` 或任何登录凭证，未运行 `codex logout`，未改界面布局。

---

## 一、复核结论（7 项重点）

| # | 重点 | 结论 | 证据 |
|---|---|---|---|
| 1 | read-only 沙箱未被放宽 | ✅ 通过 | `providers/openai.js` `chatCli`：web 与普通模式均固定 `--sandbox read-only`、`--disable shell_tool --disable unified_exec`、空临时目录、白名单 `cliEnv()`、`shell:false`；仅 web 传 `web_search="live"`，普通模式 `disabled`。假 codex argv 断言单测（unit.js「R5：Codex CLI web 模式…」）通过 |
| 2 | 普通模式不开搜索 | ✅ 通过 | 同上；`chat()` 在 `mode==='web'` 时强制走 CLI（不受 `OPENAI_TRANSPORT=api` 影响），普通模式行为不变 |
| 3 | 本地数据不流向联网执行者 | ✅ 通过 | ① web 模式同样 `rejectsTools`（TOOLS_UNSUPPORTED）；② `main.js` web 模式从不挂 tools，`rebuildForDeepSeek`（本地工具数据压入 user 消息）只用于回退 DeepSeek；③ `router.js` 命中本地意图时分类器判 web 也转 mixed；④ `leader.js` `LOCAL_TO_WEB_FORBIDDEN` 对 openai/gemini 统一生效、含传递依赖，且派发预检会重跑 `validatePlanEligibility`；⑤ Gemini webSearch 只带最后一条 user 文本 + system，不带历史 |
| 4 | detail 不含 key（sanitizeErrorDetail 能否被绕过） | ⚠️→✅ **发现绕过，已修** | 见 Bug 1。修后 13 种密钥形态探测全部不泄漏；三处显示（单聊回退步骤、单聊错误气泡、群聊失败说明行）均 `textContent` 纯文本渲染，`index.html` 无 innerHTML/insertAdjacentHTML |
| 5 | 触发词无误伤 | ⚠️→✅ **发现误伤，已修** | 见 Bug 3。规格要求的两条反例（「写一个获取最新数据的函数」「读一下桌面上的新闻稿」）原本就不误伤；新增「消息队列」「动态规划」两类编程术语误伤已修 |
| 6 | 联网回退链 GPT→Gemini→DeepSeek | ✅ 通过 | `main.js` `WEB_FALLBACK_CHAIN` 顺序正确；预检失败与运行中失败两条路径都走 `findNextFallback`；web→chat 时发 `ungrounded` + 「本次未联网」notice；手动 Gemini web 失败直接跳到 DeepSeek（不会绕回 GPT）。集成测试覆盖 |
| 7 | extractSources 不混入非来源链接 | ✅ 通过 | 独立探测：URL 去重、20 条上限、`images.openai.com`/`*.oaiusercontent.com`/图片扩展名过滤、裸链复用 web_search 标题均正确；真实 `web_search` item 的 `action.url` 是被打开的来源页（合法来源），搜索动作只有 query 无 url |

另发现并修复：**429 归类被脱敏影响**（Bug 2，属重点 4 的归类侧）。

## 二、Bug 清单（先复现，再修，每条一条回归测试）

### Bug 1：sanitizeErrorDetail 可被多种常见密钥形态绕过（安全）
- **复现**（修复前实测输出）：
  - `token: abcdef1234567890abcd` / `token=…` → 原样透出
  - `key = …` / `key: …` → 原样透出
  - `client_secret=abc123def456ghi789`、`password=SuperSecret123456`、`access_key=AKIA…`、`refresh_token=…`（无 URL 前缀的裸参数）→ 原样透出
  - `Authorization: Basic dXNlcjpwYXNzd29yZA==` → 原样透出（旧规则只认 Bearer，且值长 ≥8 才匹配，Basic 后的 scheme 词躲过了规则）
- **原因**：敏感参数规则只覆盖 `?&` 前缀形态且词表不全；键值规则缺裸 `key`/`token`/`password` 等；认证头只脱敏 Bearer。
- **修复**（`providers/chat-completions.js` `sanitizeErrorDetail`）：查询参数词表补 `access_key/refresh_token/client_secret/password`；键值词表补 `key/token/password/client_secret/access_key/refresh_token`；`Bearer|Basic` 一并脱敏。正常错误文案（如 high demand、`max_tokens: 4096`）不受影响。
- **回归测试**：unit.js「R5-B 回归：sanitizeErrorDetail 不得被裸 key/token/password/client_secret/access_key/Basic 认证绕过」。

### Bug 2：429 额度关键词只在 URL 参数里时被误判 RATE_LIMIT
- **复现**：`normalizeHttpError(429, {error:{message:'Request denied. See https://docs.x.com/errors?reason=quota_exceeded for details.'}})` → 修复前返回 `RATE_LIMIT`（应为 `QUOTA`）。
- **原因**：归类正则跑在**脱敏后**的文本上，URL 查询参数先被剥掉，`quota/exceeded` 关键词随之丢失。
- **修复**：`normalizeHttpError` 用原始 message 文本做归类（400 API key、429 quota、通用 quota 三处），detail 仍输出脱敏截断后的文本。顺带删除因此不再使用的 `safeErrorText`。
- **回归测试**：unit.js「R5-B 回归：429 归类用原始文本，额度关键词只在 URL 参数里也归 QUOTA 且 detail 已脱敏」。

### Bug 3：新触发词误伤编程术语「消息队列」「动态规划」
- **复现**：「帮我把今天写的消息队列代码改一下」「今天的动态规划作业怎么写」→ 修复前 `mode:'web'`（今天…消息/动态 命中）。
- **修复**（`router.js` `WEB_PATTERN`）：两处词组改 `消息(?!队列)`、`动态(?!规划)`，与既有 `新闻(?!稿)` 同款负向前瞻；真正联网意图（「今天的消息队列新闻」）仍触发。
- **回归测试**：unit.js「R5-B 回归：「消息队列」「动态规划」编程术语不触发联网，原触发词不受影响」（4 反例 × 自动/手动 + 4 正例）。

## 三、测试结果（修复后）

| 项目 | 退出码 | 结果 |
|---|---|---|
| `npm test` | 0 | **68 passed, 0 failed**（R5-A 交付时 65 + 本次 3 条回归；3 项 `.env` 夹具按规则自动 skip） |
| `npm run test:integration` | 0 | **28 passed, 0 failed**（含 R5-A 的假 codex 联网、503 灰色小字、无 XSS 集成项，修复后无回归） |

基线核对：动手前先跑过 R5-A 原样代码，65/65 + 28/28 全过，与交接文件一致；上述 3 个 bug 均为基线之外新复现。

## 四、非阻断观察（不改代码，供 Muse/后续参考）

1. **负责人 publicWeb 预检口径**：`leader.js` `checkWorkerAvailability('openai')` 走 `availabilityOf`（受 `OPENAI_TRANSPORT` 影响）；若用户设 `OPENAI_TRANSPORT=api` 且有 API key 但 CLI 未登录，publicWeb 任务会通过预检、运行时才报 AUTH/CLI_NOT_FOUND。错误会如实透出，无数据泄漏，仅体验问题。单聊侧 `checkAvailabilityForMode` 已固定走 CLI，无此问题。
2. **单聊历史上下文**：web 模式会把既有对话历史（含早前助手回复文本）发给联网执行者，这是聊天历史的固有设计；工具读取的本地文件数据不会进入 web 路径（web 不挂工具、回退重建只给 DeepSeek）。负责人侧依赖链隔离完整。

## 五、给 R5-C（AutoClaw）真机测试的备注

- 自动模式问「今天有什么科技新闻」→ GPT CLI 联网（read-only + live），气泡下显示来源行。
- 手动 Gemini 问联网问题 → 免费 key 429 quota 归 QUOTA，界面「Gemini 额度不足」+ 灰色小字 `HTTP 429：…`，回退 DeepSeek 并提示「本次未联网」。
- 负责人派 research 任务 → 首选 openai（config.json 已确认），走 mode:web。
- 新增：问「帮我把今天写的消息队列代码改一下」应走普通编程路由（不联网）。