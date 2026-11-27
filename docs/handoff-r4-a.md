# R4-A 交付说明：第四轮界面改版（左侧成员栏 + 纯 CSS 头像 + 气泡头像 + “正在说”标记 + 群聊首位发言提示词修正）

- **执行方**：Gemini（Antigravity · Gemini 4 Neon High）
- **依据文档**：`tasks/BOARD.md`（R4-A 行）、`tasks/09-round4.md`、`docs/test-report-r3.md` §四①备注
- **范围约束**：严格仅修改本行允许的文件（`index.html`、`group-chat.js`、`test/integration.js`、`test/group-chat.js`、`docs/r4-assets/`、`docs/handoff-r4-a.md`、`tasks/BOARD.md` 本行状态）；未碰 `main.js` / `preload.js` / `leader.js` / `leader.html` / `providers/` / `router.js`；未增改任何 IPC；无网络请求/外部字体/图片/CDN；未读未写 `.env` 及任何登录凭证文件。

---

## 一、改动清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `index.html` | 修改 | ① 主窗口改为左右两栏布局：左侧固定 `96px` 窄侧栏（`#sidebar`），右侧主聊天区（`#main-pane` 设 `min-width: 0` 防窄窗挤坏输入框）；② 侧栏顶部放「自动」「群聊」入口，中间放 5 个 AI 成员圆形纯 CSS 头像（DeepSeek `DS` / GPT `G` / Kimi `K` / Gemini `Ge` / 豆包 `豆`），底部放「负责人」（带 `负` 头像）与「重新检查」；③ 所有头像品牌色集中定义在 `:root` CSS 变量中（`--avatar-deepseek` 等），缩写集中定义在 `AVATAR_TEXT`；④ 成员状态直观区分：`ready` 正常亮并带状态点，`unavailable` 灰度变灰且头像下方直接展示原因（`未配置 key` / `未登录 Codex` / `无 Codex CLI`）；⑤ 群聊模式下删除旧底部复选框，改为点击左侧成员头像勾选/取消成员（带勾选徽标与边框高亮，未选呈半透明区分于 unavailable，运行中锁定）；单聊模式下点击头像切换到对应 AI 单聊；⑥ 群聊（含负责人计划执行）轮到某 AI 发言时，其侧栏头像出现脉冲外圈高亮与「正在说」标签（`.speaking` / `data-speaking="true"`），说完/失败/取消/结束时立即消失；⑦ 消息气泡：单聊 AI 回复（`.single-reply`）、群聊 AI 发言（`.group-reply`）、负责人指派/汇总（`.group-assignment` / `.group-summary`）左侧均带对应纯 CSS 小头像，用户消息保持靠右；所有模型输出与界面动态文本均只通过 `textContent` 渲染（全文件零 `innerHTML` / `<img>` / 外部链接） |
| `group-chat.js` | 修改（仅 system 提示文案） | 仅修改 `buildSystemPrompt` 及调用处传参（未改动任何队列、预算裁剪、历史投影、取消、事件或状态机逻辑）：当目标成员是本轮第一位发言且本轮尚无其他成员发言时，system 提示明确告知「你是本轮第一位发言的成员」，直接围绕用户提问作答，不再提及「前面」「别人」或「其他 AI 成员之前的发言」；后续发言者与「继续讨论」保持原有衔接前文的提示词不变 |
| `test/group-chat.js` | 修改 | 新增 1 项单元测试，验证群聊首轮首位发言、首轮第二位发言、继续讨论、以及新话题首位/次位发言的 system 提示词措辞 |
| `test/integration.js` | 修改 | ① 同步既有群聊 UI 用例中由底部复选框迁至左侧成员头像的选择器，保持全部既有 20 项测试行为不减；② 在测试进程内隔离本机 `.env`（仅内存覆盖 `envMod.get`/`hasKey` 读 `process.env`，绝不读写 `.env`），保证用户在 `.env` 填入真实 Gemini/豆包 key 后集成测试仍稳定可复现；③ 新增 5 项 R4-A Electron 端到端集成测试：左侧 5 头像与 unavailable 变灰原因、群聊点头像勾选/取消、群聊发言时“正在说”标记出现与自动消失、单聊/群聊/负责人气泡头像校验、900px 窄窗口布局与输入框宽度校验 |
| `docs/r4-assets/` | 新增 | 真实 Electron 窗口（900×700）截图 3 张，记录单聊、群聊发言中（“正在说”高亮）与群聊完成态界面效果 |

---

## 二、截图路径（`docs/r4-assets/`，900×700 窗口）

1. `docs/r4-assets/01-single-chat.png`：单聊模式（自动分派）—— 左侧 5 成员头像（DeepSeek/Kimi ready 正常亮，GPT 显示「无 Codex CLI」、Gemini/豆包显示「未配置 key」并变灰）、顶部「自动/群聊」、底部「负责人/重新检查」、右侧单聊 AI 气泡带 `DS` 头像与底部输入框宽裕不挤坏。
2. `docs/r4-assets/02-group-speaking.png`：群聊发言中 —— DeepSeek 侧栏头像出现明显蓝色脉冲外圈高亮 + 「正在说」标签，右侧流式气泡带 `DS` 头像与「发言中…」徽标，已选成员带 `✓` 勾选标记，底部显示「停止」按钮。
3. `docs/r4-assets/03-group-complete.png`：群聊发言完成 —— DeepSeek「正在说」标记已消失，DeepSeek (`DS`) / Kimi (`K`) / 豆包 (`豆`) 三条回复依次带对应纯 CSS 头像与署名；左侧同时展示群聊下已选（DeepSeek/豆包）、已取消（Kimi 半透明未选）与不可用（GPT/Gemini 变灰标原因）三种状态；900px 宽下输入框与「让他们接着讨论」「发送」按钮排布整齐无溢出。

---

## 三、测试结果

执行环境：Node `v24.22.1`，Electron `45.3.2`（macOS）。全部在本地假服务下完成，未读写 `.env` 或任何登录凭证。

| 命令 | 退出码 | 结果 | 说明 |
|---|---|---|---|
| `npm test` | `0` | **59 passed, 0 failed** | 原有 58 项单测全过（3 项 `.env` 夹具按规则自动 skip）+ 新增 1 项 R4-A 群聊首位发言者 system 提示词单测通过 |
| `npm run test:integration` | `0` | **25 passed, 0 failed** | 原有 20 项集成测试全过 + 新增 5 项 R4-A 界面改版集成测试全过 |

### 安全性与约束核对

- 文本节点渲染：`grep -nE "innerHTML|outerHTML|insertAdjacentHTML|https?://|<img|<link|@import|fetch\(" index.html` 命中 **0** 处。
- 禁止修改文件：`main.js`、`preload.js`、`leader.js`、`leader.html`、`leader-preload.js`、`providers/*`、`router.js`、`config.json`、`agent-tools.js`、`tools.js` 均未改动。
- `group-chat.js` 改动仅限 `buildSystemPrompt` 文案与调用传参，未触碰任何逻辑。

---

## 四、给 R4-B（Qoder）复核与 R4-C（AutoClaw）真机测试的备注

- 本轮跑集成测试时观察到本机 `.env` 已配置真实 `GEMINI_API_KEY` / `DOUBAO_API_KEY`，已在 `test/integration.js` 启动前内存隔离 `providers/env`（仅让集成测试读取 `process.env`，绝不读写 `.env` 文件，不影响应用本体运行），使「缺 key 回退 / unavailable 变灰」断言在不同本机 `.env` 配置下保持确定性。
- R4-C 真机测试启动 `npm start` 时，会正常读取真实 `.env` 与本机 Codex 登录态，可同时验证 5 个头像的真实状态显示、单聊/群聊切换、群聊首位发言措辞及 900px 窄窗体验。
