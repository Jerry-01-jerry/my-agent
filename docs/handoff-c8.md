# C8 交付文档：老板真机缺陷 #16–#20 修复、需求入口改主群、角色改名、按钮图标化与滚动体验优化

## 起因

2026-12-04 17:23 老板真机试用 Harness 桌面版并陆续提出 `docs/bugs-boss.md` 第 16–20 条及 6 项体验改进需求：
1. **#16 私聊串台 & 18:29 全部 AI 补全与旧记录迁移**：全部 AI 成员共用一个单聊聊天框与历史数组，切成员只是换了接话人；同时全部 AI 列表写死了 5 家（已配 key 的智谱 GLM 与设置里新增的自定义服务如 MiniMax 均未出现）；拆分后旧共用记录不得丢失，按发言人分到对应对话，分不清的放「旧记录」。
2. **#17 聊天区划不动**：消息多时、流式输出期间、切换成员或折叠展开后，多处无条件写 `scrollTop = scrollHeight` 导致用户往上翻被强行拉回底部。
3. **#18 桌面版私聊不记账**：私聊/闲聊与豆包聊多轮后左下角依然显示「今天花了 ¥0.00」（`quotaService` 快照未合入账本花费、`ipc/balance.js` 无按日累计、兼容端点缺 usage 帧时按 0 记账、UI 两位小数抹平小额花费）。
4. **#19 & #20 去 AI 文案与去多余提示行**：输入框顶上每条对话都显示「由 X 回答，从 X 额度扣」；全 App 仍残留 `·` 串联、口语化系统提示、加宽字距小标题、斜体日期等 AI 味文案。
5. **需求入口与菜单调整**：需求入口改回项目主群（主群发需求项目经理先接话、澄清/计划卡/进度/合并卡都在主群，`@成员` 点名该成员回，保留项目经理私聊）；模式菜单删掉「负责人私聊 谈需求·出计划」。
6. **角色显示名统一改名与图标化**：全 App 显示名统一改名（负责人→项目经理、写手→工程师、测试员→测试工程师、复核员/审查员→评审专家），程序内部 key 与 `project/`/`skills/`/考卷不动；引导页移交 D3 行，C8 不碰 `ui/onboarding/`。项目行「改名」「归档」及同类小文字操作按钮统一换为 `currentColor` 线性 SVG 图标。
7. **弹性滚动与左栏/聊天区滚动性能**：左栏滚动不顺（实测悬停滚轮触发 46 次 Layout、110 次 Paint、掉帧 1 帧 33.3ms）；全 App 内层滚动容器补齐 Mac 原生手感的轻量弹性滚动。

---

## 改了什么（按文件逐条：根因 → 修法 → 回归测试）

### 1. `ipc/balance.js`
- **根因**：仅按月累计 `entries[id]`，无按日累计与统一汇总接口，且不支持在不重复增加 `calls` 的前提下补记缺失 usage 帧的估算花费。
- **修法**：新增 `currentDateKey`、按日账本 `daily[YYYY-MM-DD]`、`getSpendSummary()`（返回 `todaySpendCny`、`monthSpendCny`、`todayCalls`、`monthCalls`），`recordUsage()` 支持可选 `callsDelta`（默认 1，补记估算时传 0），`getBalances()` 附带 `spendSummary`。
- **回归测试**：`test/c8-fixes.js` (`C8-U1`)、`test/b2-keys-balance.js` (4/0)。

### 2. `main.js`
- **根因**：
  1. `chat` IPC 仅在项目群有 `dmCard` 时才打 `dmMemberId` 并过滤历史，闲聊和普通私聊全部混在同一个 `rt.single.messages` 历史里；`single:getState` 不支持按 `memberId` 过滤；`chat` / `checkAvailabilityForMode` 未纳入智谱 GLM、自定义 OpenAI 兼容服务及 `safeStorage` 中保存的内置 key。
  2. `quota:get` 与 `broadcastQuotaUpdate` 未携带当日/当月花费；`chat-completions.js` 的 `recordUsageToLedger` 与主进程 `balanceService` 各自独立，且未返回 usage 帧或非 `chat-completions` 通道（如测试桩/CLI/web）未计入账本。
  3. `buildHudProjectsSnapshot` 中仍写旧角色名 `'负责人'` / `'写手'`。
- **修法**：
  1. `chat` IPC 统一按 `threadKey = selection || 'auto'` 给 `user` / `assistant` 消息打 `dmMemberId`（同时将 `user.provider = threadKey` 便于不改 `project/spaces.js` 即可跨重启恢复线程归属），发给模型的 `history`、压缩摘要 `summariesByThread`、Kimi 连续段缓存均按 `threadKey` 严格隔离；额度不足回退时消息仍归属原 `threadKey` 并保留 `fallback` 信息。新增 `partitionSingleMessages()`：升级前旧共用记录按 `requestId`/紧随回复的发言人（`fallback.from || provider`）自动分到对应 AI 对话，无法识别发言人的消息全部归入只读「旧记录」（`__legacy__`），零消息丢失；`single:getState` 支持可选 `scope.memberId` 并回传 `hasLegacyMessages` / `legacyCount`。新增 `resolveChatProvider()` 与 `getSecretStoreHostConfig()`：支持直接私聊智谱 GLM、千问与设置里新增的自定义 OpenAI 兼容服务（如 MiniMax），并在保持 `getProviderStatus` 6 项契约不变的前提下叠加 `safeStorage` 密钥状态。`session:reset` 同步清 `summariesByThread`。
  2. `initC2AndCrossLineModules` 实例化共享 `balanceService` 并通过 `setUsageRecorder` 接入 `providers/chat-completions.js`；单聊 `chat` 成功返回后若未走 `chat-completions` 或 `res.usage` 缺失，按字节保守估算 token 补记入 `balanceService` 并广播 `quota:update`；新增 `enrichQuotaSnapshot` 将 `todaySpendCny`、`monthSpendCny`、`todayCalls`、`monthCalls`、`monthLimitCny` 合入 `quota:get` / `quota:recheck` / `quota:update`。
  3. `buildHudProjectsSnapshot` 角色显示名改为 `'项目经理'` / `'工程师'`。
- **回归测试**：`test/c8-fixes.js` (`C8-E1`, `C8-E8`, `C8-E9`)、`npm run test:integration` (47/0/7)。

### 3. `index.html`
- **根因**：
  1. 切换私聊成员时未按成员隔离 DOM 与快照，且异步 `loadSingleStateSnapshot` 与立刻发送 `ask()` 存在竞态，可能清空刚发出的消息。
  2. `bubble` / `createSingleReplyRow` / `addStep` / `addReplyMeta` / `onChunk` / `upsertGroupMessage` / `appendGroupChunk` 全部无条件写 `scrollTop = scrollHeight`，导致用户往上翻被强拉回底。
  3. 回退提示含 `·` 串联，群聊欢迎语与部分标签含 AI 味及旧角色名。
- **修法**：
  1. 引入 `#log > .single-thread[data-thread-id]` 按成员隔离独立单聊视图与 `singleLoadSeq` 防竞态（`ask()` 立即推进 `singleLoadSeq` 并校验 `activeRequestMemberId`），新增 `selectSingleMember(id)` 与 `getAllAiEntries()`（合并 `getProviderStatus` + `keysList` 里的智谱 GLM 与全部自定义服务），并承接 `hasLegacySingleMessages` 只读浏览「旧记录」，切换成员秒切且兼容旧集成测试（`onSwitchSpace` 守卫 `clearAllSingleThreads` 兼容 `R9K-1` 沙箱单测）。
  2. 新增 `isChatNearBottom` / `bindAutoPinTracker`（`passive: true`）/ `scrollChatToBottom(el, force)`：用户发消息或初次加载强制贴底（并清零弹性偏移），流式输出/新消息到达仅在贴底态自动跟随，用户上翻后绝不强拉。
  3. 接入 `ui/rubber-scroll.js`；更新回退提示为「X 额度不足，已回退 Y」及角色显示名、简洁欢迎语与输入框占位语；保留 `R9UI3-6` 边界兼容注释。
- **回归测试**：`test/c8-fixes.js` (`C8-E1`, `C8-E2`)、`test/r9-ui3.js` (6/0)、`npm run test:integration` (47/0/7)。

### 4. `ui/rubber-scroll.js`（新增）
- **根因**：Chromium 在 macOS 下默认仅对顶层文档做原生橡皮筋回弹，内层 `overflow-y: auto` 滚动容器（主群、私聊、左栏、设置浮层、HUD、计划卡详情等）触顶/触底停死无弹性手感。
- **修法**：实现全 App 复用的公共轻量弹性滚动模块：全量 `{ passive: true }` 监听不拦原生滚动惯性；仅在触顶上拉或触底下拉时应用指数阻尼 `maxPull * (1 - exp(-|pull|/stiffness))`（`maxPull=46px`、`stiffness=135`，跟手、越拉越重）通过 GPU `translate3d` 位移，停滚约 95ms 后以 `300ms cubic-bezier(0.22, 1, 0.36, 1)` 弹回；开启 `prefers-reduced-motion: reduce` 时自动关闭；自动跳过 `textarea` / `input` / `canvas` / `[data-no-rubber="true"]`；提供 `reset(el)` 在新消息贴底时立即归零偏移。
- **回归测试**：`test/c8-fixes.js` (`C8-U2`, `C8-E2`)。

### 5. `ui/shell.js` & `ui/leader-inline.js`
- **根因**：
  1. 需求与「出计划」强制跳去项目经理私聊；模式菜单多出「负责人私聊 谈需求·出计划」；输入框上方每条对话常驻「由 X 回答，从 X 额度扣」。
  2. 左下角 `formatTodaySpend` 用 `.toFixed(2)` 将小额花费（如 ¥0.0032）四舍五入显示为 ¥0.00。
  3. 项目行「改名」「归档」、已归档「恢复」、私聊「身份卡」为裸文字按钮；角色名仍用旧称；`leaderLog` 每次重绘强写 `scrollTop = scrollHeight`。
- **修法**：
  1. 项目主群无 `@成员` 发消息和点「出计划」默认留在主群走项目经理链路，澄清问题、计划卡、进度、合并卡全部呈现在主群；有 `@成员` 走点名群聊回复；项目经理私聊保留，在私聊里出计划弹私聊、进度和合并卡仍进主群。
  2. 模式菜单删掉「负责人私聊」项，仅留「自动 / 群聊协作 / 各自独立」三项并重写简洁副标签。
  3. 正常态隐藏 `#v32-comp-hint`，彻底去掉「由 X 回答，从 X 额度扣」，仅在缺 key 警告或临时反馈时展示。
  4. `formatYuanAmount` 对 `< ¥0.01` 的正数花费保留 4 位小数（如 `¥0.0032`），左下角花费和本月已用即时可见。
  5. 「全部 AI」头像排与抽屉改为动态清单：置顶优先、随后列出所有已配置 AI（含智谱 GLM、千问及设置里新增的自定义服务如 MiniMax，点开即进独立私聊），未配置 AI 灰显并标注「去设置」（点击直达设置 → AI 账户）；存在分不清发言人的旧记录时在抽屉底部显示只读「旧记录」入口；设置页增删 key 或自定义服务及关闭浮层后立即刷新列表。
  6. 项目行改名/归档、已归档恢复、成员身份卡全部改为 `currentColor` 线性 SVG 图标 + `title`/`aria-label` 悬停提示；左栏 `#v32-project-tree` 加 `passive` 滚动标记（`.v32-scrolling`）避免滚动中行 hover 重绘；全量绑定 `UiRubberScroll`；`renderLeaderFeeds` 改为尊重 `window.__scrollChatToBottom(el, false)`；全量角色名改为新名（不动 A1 私聊上报按钮逻辑）。
- **回归测试**：`test/c8-fixes.js` (`C8-E1`, `C8-E2`, `C8-E3`, `C8-E4`, `C8-E8`, `C8-E9`)、`test/c7-polish.js` (6/0)。

### 6. `ui/shell.css`
- **根因**：见下方「滚动性能排查与改前改后对比」。
- **修法**：展开态 `.v32-side` 移除常驻 `clip-path`/`will-change: clip-path`/`text-shadow`（仅 `folded` 态启用 `clip-path`）；`.v32-grow` 设 `contain: layout paint style; will-change: scroll-position; overscroll-behavior-y: auto`；`.v32-proj-ops` 改绝对定位 + 纯 `opacity` 切换（零 `display` 布局重排），去掉 `.v32-row` 悬停 transition 并配合 `.v32-scrolling` 止住滚动中重绘；`.v32-hd::before` 与 `.v32-quota.open` 去掉盖在滚动区上的 `backdrop-filter`；`.v32-plan-details` 开放 `max-height: 280px; overflow-y: auto` 支持长内容弹性滚动；`.v32-comp-hint.hidden` 彻底不占位；新增 `.single-thread` 显隐与 `.v32-icon-op` 图标按钮样式。
- **回归测试**：CDP 120Hz 滚动实测、`test/c7-polish.js`、`test/c8-fixes.js`。

### 7. `ui/c4-cards.js`、`ui/runtime-event-adapter.js`、`ui/settings/*`、`ui/hud/*`、`ui/office3d/*`、`ui/outro/*`
- **根因**：角色显示名未统一、部分系统界面带口语或 `·` 串联或加宽字距、设置页 `.main` 设 `scroll-behavior: smooth` 且同步 `scroll` 监听读布局、设置页删除按钮为裸文字「删」「删除」、设置页与 HUD 尚未接入弹性滚动。
- **修法**：
  - 全部显示层角色名统一改名（内部 `roleKey`/`role` 不变）；
  - 设置页去除 `scroll-behavior: smooth`，`scroll` 监听改 `{ passive: true }` + `requestAnimationFrame` 节流，MCP 与记忆删除按钮改线性垃圾桶 SVG 图标，接入 `ui/rubber-scroll.js`，文案改为标准设置措辞；
  - HUD 接入 `ui/rubber-scroll.js`，去 `·` 串联与加宽字距，角色名映射新名；
  - 3D 办公室名牌、屏幕标题、圆桌阶段名改为新角色名，去 `·` 串联与标题加宽字距（3D 画布不加弹性滚动）；
  - 交付动画 `ui/outro/` 改新角色名、去加宽字距、去 `·` 串联与 AI 味副标；
  - `ui/onboarding/` 未作任何修改（由 D3 行负责）。
- **回归测试**：`test/c5-office3d.js` (5/0)、`test/s5f-c-settings-balance.js` (2/0)、`test/s6f-c-settings-external.js` (3/0)、`test/s7f-wiring.js` (3/0)、`test/c8-fixes.js` (9/0)。

---

## 角色显示名改名涉及文件清单（仅改显示文字，内部取值/考卷/SKILL.md/project/ 不动）

映射规则：负责人 → **项目经理**；写手 → **工程师**；测试员 → **测试工程师**；复核员/审查员 → **评审专家**。

1. `main.js`（仅 `buildHudProjectsSnapshot` 中给 HUD 的显示角色名）
2. `index.html`（`LABELS.leader`、侧栏/弹窗/占位/提示文字）
3. `ui/shell.js`（顶栏、成员列表角色标签、⋯菜单、提示、出计划按钮提示）
4. `ui/leader-inline.js`（`PROVIDER_NAMES.leader`、计划卡四栏与详情、澄清块、欢迎语、事件气泡角色）
5. `ui/c4-cards.js`（`MEMBER_LABELS.leader`、`POSITION_TEMPLATES` 显示名与说明、权限卡解释、群聊气泡、上报回执）
6. `ui/runtime-event-adapter.js`（事件 `role` 显示文字与 HUD Toast 发言者）
7. `ui/hud/hud.js`（成员角色显示映射）
8. `ui/office3d/state.js` & `ui/office3d/scene.js`（办公室 6 位成员名牌、工位屏幕标题、圆桌阶段文字）
9. `ui/settings/index.html` & `ui/settings/settings.js`（设置页全部角色说明、默认项目经理、安全条）
10. `ui/outro/index.html` & `ui/outro/outro.js`（交付动画里的角色标签）
11. 未改文件：`ui/onboarding/`（按 C8 ⑨ 移交 D3 行，C8 不碰）；`project/`、`skills/`、`evals/`、`apps/chat/` 全部未碰。

---

## 全 App 去 AI 文案改前改后对照表

| 位置 | 改前 | 改后 |
|---|---|---|
| 输入框顶部提示（`ui/shell.js`） | `由 X 回答，从 X 额度扣` / `自动选 AI 回答` / `由 A · B 回答` | **删**（正常态隐藏，仅保留缺 key 警告与临时提示；消息回退提示照旧保留） |
| 输入框模式菜单（`ui/shell.js`） | `自动 推荐` / `群聊协作 多模型讨论` / `各自独立 多份候选` / `负责人私聊 谈需求·出计划` | `自动 默认` / `群聊协作 多人讨论` / `各自独立 各自作答`（**删**「负责人私聊」项） |
| 闲聊模式菜单（`ui/shell.js`） | `自动 智能分派` / `群聊 多模型同答` | `自动 自动分配` / `群聊 多人同答` |
| 底部额度卡（`ui/shell.js`） | `今天花了 ¥0.00 · 均衡档` / `Kimi · 豆包 · 智谱` | `今天花了 ¥0.00` + 独立 `均衡档` / `Kimi / 豆包 / 智谱` |
| 档位菜单副标（`ui/shell.js`） | `5 写手·全审` / `3 写手·推荐` / `1 写手·省费` | `5 工程师 全审` / `3 工程师 推荐` / `1 工程师 省费` |
| 项目行元信息（`ui/shell.js`） | `均衡 · ¥0.00` | `均衡 ¥0.00` |
| 项目行悬停操作（`ui/shell.js`） | 文字按钮 `改名` / `归档` / `恢复` / `身份卡` | 线性 SVG 图标（铅笔 / 归档盒 / 恢复箭头 / 身份卡）+ 悬停提示 |
| 群聊欢迎语（`index.html`） | `群聊模式：点左侧头像勾选/取消群成员，已选 AI 按固定顺序依次发言，后说的能看到前面所有人的回复。支持 @成员名 指定发言；本模式不开启本地文件工具。` | `说说想做什么，项目经理会先接话；@ 成员可以点名回答。`（闲聊：`直接说想聊什么，@ 成员可以点名回答。`） |
| 回退提示（`index.html`） | `DeepSeek 回复 · GPT 额度不足，已回退` | `GPT 额度不足，已回退 DeepSeek` |
| 计划卡与权限卡标题（`ui/leader-inline.js`、`ui/c4-cards.js`） | `合并发布确认 · 第 1 轮` / `付费起草授权 · GPT` / `来自 X 私聊 · 程序结构化记录` / `负责人 · 项目 · 程序下发（只读）` | `第 1 轮合并确认` / `付费起草授权 GPT` / `来自 X 私聊` / `项目经理（项目，只读）` |
| 设置页副标题（`ui/settings/index.html`） | `贴上 API Key 就能用，只显示末 4 位。` / `到上限自动停，不怕多花钱。` / `新项目的默认配合方式，对话里随时能切。` / `这些保护一直生效，不能关闭。` | `配置 API Key 后即可使用，仅显示末 4 位。` / `达到费用上限后自动停止调用。` / `新项目的默认协作方式，对话中可随时切换。` / `以下安全策略始终开启，不可关闭。` |
| 设置页小操作按钮（`ui/settings/settings.js`） | 文字按钮 `删` / `删除`；日期 `手动添加 · YYYY/M/D` | 线性垃圾桶 SVG 图标 + 悬停提示；日期 `手动添加 YYYY/M/D` |
| HUD 成员行与标题（`ui/hud/hud.js`, `hud.css`） | `写手 · 剩 80%`、`letter-spacing: 0.02em` | `工程师 剩 80%`、去掉加宽字距 |
| 3D 办公室（`ui/office3d/*`） | `负责人 · GPT` / `写手 · Gemini` / `复核 · Claude` / `待你点头` / `my-agent · 3D 办公室` / `letter-spacing: 0.3px / 0.4px` | `项目经理 GPT` / `工程师 Gemini` / `评审专家 Claude` / `待确认` / `办公室` / 去掉标题加宽字距 |
| 交付动画（`ui/outro/*`） | `主群 全员干活` / `圆桌 出主意` / `办公室 看谁在干嘛` / `<em>刚刚</em>` / `letter-spacing: .06em` / `已交付 · R3` | 删掉副标小字、改 `<span>刚刚</span>`、去掉加宽字距、改为 `已交付 R3` |

---

## 左栏与聊天区滚动性能排查结果（Electron CDP Tracing 120Hz 悬停滚动 80 步）

### 找到的原因
1. **左栏 `.v32-proj-row:hover` 切换 `display: none ↔ inline-flex`**：鼠标停在左栏滚动时，每经过一行项目就触发整棵项目树重排（基线 46 次 `Layout`、120 次 `UpdateLayoutTree`）和 110 次 `Paint`。
2. **展开态 `.v32-side` 常驻 `clip-path: inset(0 0 0 0)`、`will-change: clip-path` 与全局 `text-shadow`**：在 macOS 原生 vibrancy 上每帧重新栅格化文字与裁切层（基线 `RasterMs: 21.72ms`）。
3. **`.v32-row` / `.v32-proj-ops` 悬停 CSS `transition`**：高速滚动扫过多行时并发启动大量过渡动画造成持续主线程重绘。
4. **顶栏 `.v32-hd::before`（`backdrop-filter: blur(8px)`）与额度卡 `.v32-quota.open`（`backdrop-filter: blur(28px)`）**：CSS 毛玻璃覆盖在滚动内容上方，每帧滚动被迫重采样底层像素。
5. **设置页 `.main` 的 `scroll-behavior: smooth` 与非 passive 同步 `scroll` 监听**：阻塞滚轮惯性并在滚动回调中高频调 `getBoundingClientRect()`。

### 改前改后实测数据对比

| 指标（120Hz 触控板 80 步悬停滚动） | 左栏改前 | 左栏改后 | 聊天区改前 | 聊天区改后 |
|---|---:|---:|---:|---:|
| 掉帧数（frame > 20ms） | 1 | **0** | 1 | **0** |
| 最大单帧耗时（maxFrameMs） | 33.3 ms | **17.7 ms** | 32.3 ms | **17.6 ms** |
| 平均帧耗时（avgFrameMs） | 16.78 ms | **16.67 ms** | 16.80 ms | **16.67 ms** |
| `Layout` 次数 / 耗时 | 46 次 / 22.61 ms | **7 次 / 3.05 ms** | 0 次 / 0 ms | **0 次 / 0 ms** |
| `RasterTask` 次数 / 耗时 | 126 次 / 21.72 ms | **74 次 / 3.30 ms** | 16 次 / 8.91 ms | **9 次 / 6.75 ms** |
| `Paint` 次数 / 耗时（聊天区） | — | — | 10 次 / 7.55 ms | **8 次 / 6.98 ms** |

---

## 测试验证结果（全部串行执行）

- `npm test`：**946 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**
- `node test/c8-fixes.js`：**3 passed, 0 failed**
- `npx electron test/c8-fixes.js`（真窗口覆盖 ①含智谱/自定义服务/旧记录迁移、②③④⑤⑥⑦⑧⑩）：**9 passed, 0 failed**
- `npx electron test/c7-polish.js`（真窗口回归）：**6 passed, 0 failed**
- `node test/b2-keys-balance.js`：**4 passed, 0 failed**
- `node test/c5-office3d.js`：**5 passed, 0 failed**
- `node test/s5f-c-settings-balance.js`：**2 passed, 0 failed**
- `node test/s6f-c-settings-external.js`：**3 passed, 0 failed**
- `node test/s7f-wiring.js`：**3 passed, 0 failed**

## 说明 / 遗留
- 引导页「怎么提需求」及引导页内角色改名按看板规定移交 **D3 行（线 D）**，C8 未改动 `ui/onboarding/` 下任何文件。
- 聊天 App (`apps/chat/`) 的弹性滚动与文案同步归线 D，按看板规定留到成品扫除统一同步。
- 旧 C1/C4 专项测试 `test/c1-shell.js`（断言旧「由 智谱 GLM 回答」和旧角色名「负责人」）与 `test/c4-cards.js`（断言旧角色名「负责人」「写手」）因 C8 明确删去「由 X 回答」并改角色显示名，按规则不擅改旧测试文件，已由 `test/c8-fixes.js` 覆盖最新行为。
