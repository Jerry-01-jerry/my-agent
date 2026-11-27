# R9-UI3 交付：闲聊群无负责人 + 按群身份卡

执行者：DSH（DeepSeek Harness 桌面版）· DeepSeek V4.1 Flash · 标准模式 + High
交付时间：2026-11-26 18:47

## 起因

老板 11-26 18:00 提了两件小事：

1. **闲聊群不该有「负责人」**。闲聊是不绑目录的主群聊，没有项目、没有派活，底部的「负责人」按钮点开只会得到一个空的项目窗口。入口应该在闲聊里消失，只在项目群显示。
2. **成员要有「身份卡」**。同一家模型在不同群里可以扮不同角色（工程师 / 调皮小妹妹 / 毒舌评审），名称 + 一段口吻描述，按群保存。它只改「怎么说话」，不许改「做什么事」——不能飘进负责人计划、写手提示词、复核意见、测试命令、PROJECT.md、确认卡或 Notion 日志。

第二条的难点不在界面，在**边界**：身份卡是「人格注入」，一旦泄漏到派活链路，模型可能把「你叫小美」当成任务上下文，产出受污染的 PROJECT.md 或复核结论。所以实现上不是「记得别传」，而是让那条链路**根本拿不到**卡片。

## 改了什么

### 1. group-chat.js（身份卡唯一落点）

- 新增 `IDENTITY_NAME_MAX = 20`、`IDENTITY_PERSONA_MAX = 300`、`IDENTITY_CARD_NOTE`（「身份卡只是说话风格，不改变事实与规则；与本轮讨论无关时不必提起。」）。
- `normalizeIdentityCard(card)`：换行/制表压成空格、连续空白合一、trim、超长截断、空卡返回 `null`（= 删除）。渲染层与主进程都过这一道，落盘与提示词用的是同一份规整结果。
- `identityCardLines(card)`：拼成
  ```
  【身份卡】大家叫你「工程师」；说话口吻：说话简短，先给结论。
  身份卡只是说话风格，不改变事实与规则；与本轮讨论无关时不必提起。
  ```
- `buildSystemPrompt(targetLabel, { hasPriorSpeakers, hasHistoryMembers, parallel, identityCard })`：原来的三段实现改名 `buildSystemPromptBase`，新函数在 base 之后**追加**身份卡两行，保证卡片永远在系统提示**末尾**（后面的历史/本轮议题不会把语气规则挤到中间）。
- `buildGroupMessagesWithMeta` 新增 `identityCard = null` 参数，在 system 组装处透传；`createGroupChat` 读 `deps.getIdentityCards()`（缺省返回 `{}`），新增 `identityCardOf(providerId)`，`openMemberMessage` 只把自己那张卡喂进自己的 system。
- 导出 `buildSystemPrompt`、`normalizeIdentityCard` 供测试与主进程复用。

**边界怎么保证**：卡片只从 `deps.getIdentityCards` 进入，而这个函数只由主进程在创建群聊实例时注入（见下）。`leader.js`、`project/run.js`、`project/notion.js`、`project/spaces.js` 的 deps 里没有这个键，源码里也没有任何身份卡字样——测试 R9UI3-4 对这四个文件做了源码级断言。

### 2. main.js（只加身份卡读写 IPC）

- 存储：`userData/identity-cards.json`，结构 `{ [spaceId]: { [providerId]: { name, persona } } }`。读取时只保留 `IDS` 内的成员并逐个 `normalizeIdentityCard`，坏文件/坏 JSON 一律当空。
- 写入：`writeIdentityCard` 统一 `0600` + `tmp` + `rename` 原子替换，写完再 `chmod` 兜一次；整体超过 `64 KiB` 返回 `TOO_LARGE`，不落盘。
- `createGroupChatWithIdentity(groupDeps)`：在传给 `createSpacesManager` 的 `createGroupChat` 外再包一层，注入 `getIdentityCards: () => readIdentityCardsForSpace(groupDeps.spaceId)`。群聊按 `spaceId` 取卡，所以「同一成员不同群不同卡」是存储结构本身决定的。
- IPC：
  - `identity:getCards`：`isMainWindowSender` + `spacesManager.validateScope(payload.scope)`，返回 `{ ok, spaceId, providers: [{id,label}], cards }`。
  - `identity:setCard`：同样两道校验，`providerId` 必须在 `IDS` 内（否则 `INVALID_PROVIDER`），读渲染层传的 `card: { name, persona }`（兼容扁平写法），返回最新 `cards`。

### 3. preload.js

- `identityGetCards(payload)` / `identitySetCard(payload)`，与上面两个通道同名。

### 4. index.html（入口隐藏 + 身份卡弹窗）

- **负责人入口**：新增 `refreshLeaderEntry()`，用 `currentSpaceMeta().isCasual` 判断，闲聊群 `openLeaderBtn.style.display = 'none'`（同时置 `hidden` / `aria-hidden`），项目群恢复。`renderSpacesList()` 末尾调用它，所以切换群、改名、加载列表后都会重算。用 `style.display` 而不是 `hidden` 属性，是因为 `.sidebar-action-btn` 的作者样式 `display:flex` 会覆盖 `[hidden]`。
- **刻意不加点击拦截**：入口 `display:none` 后用户点不到、也不在 Tab 序列里；但 `openLeaderWindow()` 这个能力本身保留（集成测试与脚本会 programmatic 点击隐藏按钮打开负责人窗口）。先前加过「闲聊群点击就提示」的守卫，结果集成套件在 `openAndGetLeaderWindow` 处等不到窗口、180s 看门狗超时，已回退成纯隐藏。
- **身份卡入口**：header 右侧新增「身份卡」按钮（title 写明「只影响这群的聊天口吻，不影响派活与复核」）。
- **弹窗**：复用现有 `.modal-backdrop / .modal-card / .modal-actions` 范式，`#identity-modal` 里逐成员一行：名称 `input`（`maxlength=20`）+ 口吻 `textarea`（`maxlength=300`）+ 实时字数（超限标红）。顶部说明「只影响这群里的聊天语气，不进负责人计划、写手、复核、测试，也不写进 PROJECT.md 或日志」，底部提示「留空即清除该成员的身份卡」。
- **保存**：`submitIdentityModal()` 只提交有变化的成员（逐个 `identitySetCard`），成功后关闭并提示「身份卡已保存（只影响这群成员的聊天口吻）。」；打开时 `identityGetCards` 拉当前群的卡，切群后打开看到的是该群的卡。
- 顺手把群聊欢迎语从「已选 AI 按固定顺序依次发言」改成 R9-UI2 之后的事实（第一轮同时作答、点「让大家互相回应」进第二轮）。

### 5. test/r9-ui3.js（新建）+ test/unit.js（一行）

六条用例：

| 编号 | 断言 |
| --- | --- |
| R9UI3-1 | 从 index.html 抽出真实 `refreshLeaderEntry` 用假 DOM 执行：闲聊 `display:none/hidden/aria-hidden=true`，项目群恢复；并断言 `renderSpacesList` 里确有调用 |
| R9UI3-2 | 假 provider 截获请求：卡片只出现在**该成员**的 system 里、位于**末尾**、不进任何非 system 消息、其他成员没有；第二轮（`continueRound`）仍生效 |
| R9UI3-3 | 三个群（A 卡 / B 卡 / 无卡）各自建群聊实例，同一成员拿到各自群的口吻，互不串味 |
| R9UI3-4 | 用**真** `createLeader().propose` 与**真** `runIndependentReview`（假 provider 截获 messages），断言请求里不含人格标记；再静态断言 `project/run.js`、`leader.js`、`project/notion.js`、`project/spaces.js` 源码无身份卡引用，`main.js` 里 `getIdentityCards` 只出现 1 次（注入点） |
| R9UI3-5 | 长度截断 20/300、空/null/字符串卡归一为 `null`、换行与制表注入被压平、卡片主体仍首行、说明行仍末行、只填名称也能用 |
| R9UI3-6 | 界面接线静态断言：入口按钮、弹窗、边界说明、留空清除、`identityGetCards/identitySetCard` 两端（renderer + preload + main handler）、`identity-cards.json`、`0o600`、`tmp + rename`、`payload.card` |

`test/unit.js` 只加一行：`await require('./r9-ui3').runR9Ui3Tests(test);`。

## 验证

- **先红**：`/tmp/r9ui3-red`（仓库副本；`group-chat.js` 尾部追加空的 `identityCardLines/normalizeIdentityCard`，`index.html` 函数改名 `refreshLeaderEntryLegacy` 且按钮改 `identity-btn-legacy`，`main.js/preload.js` 通道改 `identityLegacy:*` 并删注入）→ `node /tmp/r9ui3-red/test/r9-ui3.js` = **0 passed, 6 failed**。
- **后绿**：`node test/r9-ui3.js` = **6 passed, 0 failed**。
- `npm test` = **373 passed, 0 failed**（去掉本行接入为 367，即新增 6 条）。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` = **42 passed, 0 failed, 7 skipped**（与基线一致，未改 test/integration.js）。
- **渲染层真跑**（`/tmp/ui3check/preload.js` 假 `window.api` + `/tmp/ui3check/run.js`，1100×760 隐藏窗口，截图 `/tmp/r9ui3-identity.png`）：
  - 闲聊：`CASUAL_LEADER = {display:"none", hidden:true, aria:"true"}`
  - 身份卡弹窗：5 行（DeepSeek/GPT/Kimi/Gemini/豆包），标题「群成员身份卡」
  - 保存：「工程师 / 说话简短，先给结论」→ 提示「身份卡已保存（只影响这群成员的聊天口吻）。」、弹窗关闭，实际调用 `identitySetCard(casual, deepseek, …)`
  - 切到项目群：`PROJECT_LEADER = {display:"flex", hidden:false, aria:"false"}`，该群成员卡为空（不串群）
  - 切回闲聊：卡片还在，按钮再次 `display:none`
- **主进程真跑**（`/tmp/ui3check/real-main.js`：`app.setPath('userData','/tmp/ui3userdata')` 后加载真 `main.js`，从真窗口调 `window.api`）：
  - `identityGetCards(casual)` → 5 个 provider，`cards` 初始空
  - `identitySetCard(casual, deepseek, {name:'工程师', persona:'说话简短，先给结论'})` → 返回 `cards.deepseek` 就是这张卡；再 `getCards` 读得回
  - 落盘 `/tmp/ui3userdata/identity-cards.json`，权限 **600**
  - 错群 `spaceId:'nope'` → `STALE_CONTEXT`；错成员 `providerId:'unknown'` → `INVALID_PROVIDER`
  - 空卡 → 文件回落到 `{}`（删除语义正确）
  - 这次真跑抓到过一个 bug：handler 原先只读扁平的 `payload.name/persona`，而渲染层传的是 `payload.card`，导致「保存成功但卡片是空的」。已修（`payload.card` 优先），并补了 R9UI3-6 的静态断言防止回退。

## 取舍与已知边界

1. **不加点击守卫**：闲聊群点不到负责人是靠 `display:none`（不占位、不可 Tab、无指针事件），不是靠 JS 拦截。`openLeaderWindow()` 能力保留，避免集成/脚本路径被挡。
2. **身份卡不参与任何决策**：它只拼在群聊 system 末尾。负责人计划、写手、复核、测试、PROJECT.md、确认卡、Notion 日志的请求构造代码里没有卡片来源；这是结构性保证，不是「记得别传」。R9UI3-4 同时做行为断言（真 propose / 真 review）与源码断言。
3. **卡片不随群删除清理**：群删除/归档后 `identity-cards.json` 里可能留下孤儿 bucket。读取永远按当前 `spaceId`，孤儿不影响行为；等有群删除的正式清理入口时一起做（本行文件范围不含 spaces 管理逻辑）。
4. **字数口径**：名称 20 字、口吻 300 字，都是规整后（压平空白、trim）的字符数，按 `Array.from` 长度算，emoji 不会被截半。
5. **身份卡只在群聊生效**：单聊不读这张表。老板要求是「群」，未扩展。

## 验收建议

1. 开 app → 闲聊群：底部不应有「负责人」；切到任一项目群：负责人按钮回来。
2. 任意群点「身份卡」→ 给 DeepSeek 填「工程师 / 说话简短，先给结论」保存 → 群里问一句，回复应带这个口吻；换一个群打开身份卡，该成员应为空。
3. 让负责人拆一个任务，看计划/写手提示词/复核意见里没有任何身份卡字样（R9UI3-4 已在测试里锁住，人工可抽查确认卡与 PROJECT.md）。
