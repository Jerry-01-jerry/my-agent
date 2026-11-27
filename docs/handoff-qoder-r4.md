# R4-B 交付说明：复核 R4-A 界面改版（Qoder）

- **执行方**：Qoder（Qwen4-Max，高）
- **依据**：`tasks/BOARD.md` R4-B 行、`tasks/09-round4.md`、`docs/handoff-r4-a.md`
- **结论**：7 项检查点全部通过，**未发现确认的 bug，未修改任何代码文件**（按规则“只修确认的 bug”，无 bug 则不动代码，也不新增回归测试）。
- **测试结果**：`npm test` → **59 passed, 0 failed**；`npm run test:integration` → **25 passed, 0 failed**（复核开始与结束各跑一遍，结果一致）。
- 全程未读未写 `.env`、未读任何登录凭证文件；未改禁改文件。

---

## 一、逐项复核结果

### ① index.html 所有模型输出只用文本节点 —— 通过
- 通读 `index.html` 全文：单聊气泡（`bubble`/`createSingleReplyRow`）、流式 chunk（`onChunk`）、群聊消息（`buildGroupMessageElement`/`appendGroupChunk`）、来源行、错误气泡、提示行、头像缩写（`setAvatarProvider`）全部走 `textContent` / `createElement`。
- 注入面扫描 `innerHTML|outerHTML|insertAdjacentHTML|document.write|eval|new Function|https?://|<img|<link|@import|fetch(|XMLHttpRequest|src=` 在 `index.html` **零命中**，无外部字体/图片/CDN/网络请求。

### ② 禁改文件确实没动 —— 通过
- 本目录非 git 仓库，用修改时间核对：`main.js`(19:17)、`preload.js`(19:17)、`leader.js`(19:46)、`leader.html`(19:15)、`leader-preload.js`(19:14)、`router.js`(17:08)、`config.json`(19:07)、`agent-tools.js`(19:08)、`tools.js`(15:38)、`providers/*`(≤19:21) 全部早于第四轮需求时间（20:36）；R4-A 的改动集中在 21:19–21:27（`group-chat.js`、`index.html`、`test/group-chat.js`、`test/integration.js`、`docs/r4-assets/`），与允许范围一致。
- `group-chat.js` 通读核对：队列（`executeQueue`）、预算裁剪（`buildGroupMessages` 阶段 1/2/3）、取消检查点 1–4、事件与状态机、Kimi 私有回灌均与既有单测断言一致，改动仅 `buildSystemPrompt` 文案与 `hasPriorSpeakers/hasHistoryMembers` 传参（group-chat.js:235-256、586-592）。

### ③ “本轮第一位”判断（@某人 / 接着讨论 / 首位报错）—— 通过
- 既有单测覆盖首轮首位/次位、继续讨论、新话题首位/次位。
- 另用临时探针（/tmp，不改仓库）补验 5 个场景，全部正确：
  1. 首位 DeepSeek 报错 → 第二位 Kimi 的 system 含“第一位发言”，不含“前面/其他 AI 成员”（失败回复与 notice 不进历史投影，判断正确）；
  2. `@Kimi` 单独指定（固定顺序第三位）→ 视为本轮第一位；
  3. 有旧轮历史 + 首位报错 → 第二位仍判“第一位”，且正确说明历史署名来源；
  4. 接着讨论队列第一位（上轮已发言）→ 保留“结合前面的讨论”衔接提示；
  5. 全员失败后继续讨论（历史无成员发言）→ 判“第一位”，不提“结合前面的讨论”。

### ④ 测试内存隔离 providers/env —— 通过
- 代码核对：所有消费方（`providers/index.js`、`deepseek/gemini/kimi/doubao/openai.js`）都经模块对象调用 `env.get/hasKey`，无解构缓存；覆盖安装在 `require('../main.js')` 之前（test/integration.js:1034-1048）；`providers/env.js` 加载时不读文件；应用本体跑在独立进程，不受影响。
- 实证：用临时 Electron 包装脚本拦截 `fs.readFileSync/createReadStream/openSync`，整个集成测试进程对 `.env` 的读取次数为 **0**（`ENV_READ_CHECK: PASS`），25/25 仍全过；测试输出不打印任何 key 值。

### ⑤ 头像点击：运行中锁定 / unavailable 点不了 / 单聊切换历史不丢 —— 通过
- 既有集成测试覆盖 unavailable 点击只提示不勾选、勾选/取消切换。
- 临时 Electron 探针补验：群聊流式运行中点其他成员头像，`data-locked="true"` 且勾选不变；单聊 auto 收到回复后点 Kimi 头像切换，旧消息保留，且切换后的请求携带切换前的用户消息与助手回复（历史不丢）。

### ⑥ “正在说”标记在停止 / 报错 / 负责人计划执行时消失 —— 通过
- 既有集成测试覆盖发言中出现、说完消失。
- 临时 Electron 探针补验 4 场景全过：
  1. 流中点“停止”→ `speaking` 立即变 false、`.speaking` 类与“正在说”文本消失；
  2. 首位 500 报错 → 失败成员不亮，次位发言时只有次位亮，轮次结束全灭；
  3. 负责人起草阶段无成员亮；计划任务发言时对应成员亮，主窗点“停止”后全灭。
- 代码路径核对：`stop()` 立即把流中消息标 cancelled 并推 message-update；失败路径推 failed 更新；`leader.js` 成功/失败都 `updateExternalMessage` 结算，`releaseExternalRun`/run-end 兜底清空 `currentProviderId`，渲染层 `getSpeakingProviderId` 在无 activeRun 时恒返回 null。

### ⑦ 900px 窄窗口不挤坏 —— 通过
- 既有集成测试：900×700 下无水平溢出、侧栏 96px、输入框 ≥420px、发送按钮不越界。
- 目视核对 `docs/r4-assets/` 三张截图：单聊/发言中/完成态布局整齐，“正在说”外圈、勾选徽标、unavailable 灰度与原因、气泡头像均与交付描述一致。

## 二、复核过程中的两次“假警报”（均为探针自身问题，非应用 bug）
1. 假服务按整段历史文本匹配议题，群聊第二轮请求带上一轮文本导致误入“挂起”分支 → 改为只匹配最新 `[用户]` 段后正常。
2. Node 24 中 `req.on('close')` 在请求收完即触发，探针的补完定时器被提前清除导致流挂起 → 改用 `res.on('close')` 后正常。
两者修正后探针 4/4 通过，应用行为始终正确。

## 三、给 R4-C（AutoClaw）的备注
- 代码零改动，R4-A 交付界面即当前状态，可直接真机测试。
- 集成测试的内存隔离只作用于测试进程；`npm start` 正常读本机 `.env` 与 Codex 登录态，头像真实状态以真机为准。
- 真机群聊首轮首位发言的 system 提示已不含“前面/别人”措辞，可观察首位回复是否直接围绕提问作答。