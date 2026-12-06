# X14 交付说明：修回全绿（单元测试 + 集成测试）

## 宿主验证命令（复制直接运行，不重打包）

```bash
cd ~/Desktop/my-agent && npm test 2>&1 | tee docs/x14-unit.log && npm run test:integration 2>&1 | tee docs/x14-integ.log
```

## 起因

宿主跑 X9–X13 后，`npm test` 在 `test/leader.js` 两条 FAIL 后中断（`docs/x9-13-unit.log`），`npm run test:integration` 报 33/14/7（`docs/x9-13-integ.log`）。按 X14 要求逐条归类为 A 类（旧断言测的是老板已明确改掉的行为）与 B 类（产品代码真改坏了），不删测试、不跳过、不加 skip，拿不准的按 B 修。

## 失败条目归类与修法表（共 16 条：单测 2 + 集成 14）

| 来源 | 失败用例 | 归类 | 根因与修法 / 依据 |
| --- | --- | --- | --- |
| `x9-13-unit.log` #1 | `负责人：GPT CLI 不可用自动回退 DeepSeek Pro...`（`Cannot read properties of null (reading 'from')`） | **A + B** | **A（依据 X9）**：X9 已将 `auto` 默认顺序改为 DeepSeek → Kimi → 其他 API → Codex CLI 放最后，`test/leader.js` 的 `createHarness` 显式传 `defaultLeader='openai'` 以继续测试 Codex CLI 回退契约。<br>**B（修 `leader.js`）**：全局默认 `openai` 预检不可用或运行时 `AUTH` 时，补齐 `openaiPrecheckFallback` 与 `allowFallback: true`，确保 `fallback.from === 'openai'` 不为 `null`。 |
| `x9-13-unit.log` #2 | `负责人：确认前零工人调用、旧版本与重复派发拒绝...`（`false !== true`） | **A** | **依据 X9**：`test/leader.js` `createHarness` 仅给 `gptCliHandler` 注入了计划 JSON，X9 改默认 DeepSeek 后调用了未配 JSON 的 `deepseek`。`createHarness` 显式指定 `defaultLeader='openai'`（X9 新默认顺序由 `test/x9-leader-picker.js` 专项覆盖）。 |
| `x9-13-integ.log` #1 | `旧单聊 UI：回复完成后临时「正在分给 …」状态行消失，保留 reply-meta`（waitUntil 超时） | **B** | **修 `preload.js` + `index.html`**：X13 移除启动期 HUD 窗口后，主窗 `did-finish-load` 的 `checkProviders()` 抢在 `R11-LNET2` 恢复 `DEEPSEEK_API_KEY` 之前完成，缓存了 `deepseek: unavailable` 且后续不再同步。在 `preload.js` 的 `getProviderStatus()` 广播 `my-agent:provider-status` 事件并在 `index.html` 监听刷新；同时 `syncGroupMembersSelection()` 对新变为就绪的成员自动纳入勾选。 |
| `x9-13-integ.log` #2 | `群聊 UI：ready 成员勾选、固定顺序请求、不传 tools、气泡标明成员署名`（waitUntil 超时） | **B** | 同上（主窗 `providerStatus` 竞态导致 `deepseek` 停留 `unavailable`，ready 成员不足 2 位）；已随上述 B 类修复一并解决。 |
| `x9-13-integ.log` #3 | `群聊 UI：切换单聊与群聊模式各自恢复历史`（`false !== true`） | **B** | 同上（因 #1 单聊未发出导致无单聊历史）；已随上述 B 类修复一并解决。 |
| `x9-13-integ.log` #4 | `群聊 UI：重新检查新增 ready 成员、点击「让大家互相回应」...`（`false !== true`） | **B** | 同上（因 #2 群聊第一轮未跑通导致「让大家互相回应」不可用）；已随上述 B 类修复一并解决。 |
| `x9-13-integ.log` #5 | `群聊 UI：停止按钮一次中止所有在途成员（先答完的保留）`（waitUntil 超时） | **B** | 同上（`groupInitialized` 置位后新就绪的 `deepseek` 未被纳入 `groupSelectedIds`）；已通过 `syncGroupMembersSelection()` 的 `knownReadyProviderIds` 增量纳入修复。 |
| `x9-13-integ.log` #6 | `R4-A 气泡头像：单聊回复、群聊各 AI 回复及负责人指派/汇总均带正确纯 CSS 头像`（单聊回复应存在） | **B** | 同上（因 #1 单聊未发出导致无单聊回复）；已随上述 B 类修复一并解决。 |
| `x9-13-integ.log` #7 | `R6 集成：项目模式完整两轮闭环...`（waitUntil 超时） | **B** | **修 `project/spaces.js` + `project/run.js`**：① X12 `createSpace` 未传 `leaderProviderId` 时误把 `leaderBinding` 钉死为 `pinned: deepseek`（应保持 `auto`）；② `project/run.js` 在旧项目模式（`!autonomyEventsV2`）不应绕过 Codex CLI 改调未配草稿 JSON 的 DeepSeek。两处均已在产品代码修复，测试未动。 |
| `x9-13-integ.log` #8 | `R6-E 集成：P1 宿主注入无 process.env 完成...`（waitUntil 超时） | **B** | 同 #7；已随 `project/spaces.js` 与 `project/run.js` B 类修复一并解决。 |
| `x9-13-integ.log` #9 | `R7-E 集成 P1-1：同一进程内先项目群发联网触发词、再闲聊发同句...`（项目群内应提示禁用联网模式） | **A** | **依据 X10 #35（`docs/bugs-boss.md` #35）**：老板已明确删除 P1-5 项目群禁用联网强制改写。更新 `test/integration.js` 该条断言为「不再提示禁用联网模式」，同时保留 `CATEGORY_MAP.live` 不被污染的断言。 |
| `x9-13-integ.log` #10 | `R7B 集成：闲聊自动找目录建议卡 + 「用这个」走 createSpace 自动出草稿...`（waitUntil 超时） | **B** | 同 #7；已随 `project/spaces.js` 与 `project/run.js` B 类修复一并解决。 |
| `x9-13-integ.log` #11 | `R7C-D 集成：左侧栏 Kiro/AutoClaw/DSH 悬空链接文案 + 项目草稿实算同步刷新面板`（waitUntil 超时） | **B** | 同 #7；已随 `project/spaces.js` 与 `project/run.js` B 类修复一并解决。 |
| `x9-13-integ.log` #12 | `R7C-G 集成（智谱复核面板未配置/就绪 + 确认卡复核链含智谱）`（waitUntil 超时） | **B** | 同 #7；已随 `project/spaces.js` 与 `project/run.js` B 类修复一并解决。 |
| `x9-13-integ.log` #13 | `R8-E 集成（默认）：写手装包配置透传 + 自动退回断网原因...`（`false !== true`） | **B** | 同 #7（`!autonomyEventsV2` 下误选了仅作复核桩的 DeepSeek 而未走 Codex 写手起草）；已随 `project/run.js` B 类修复解决。 |
| `x9-13-integ.log` #14 | `R10-G 集成：per-space 负责人/协作模式...`（`'deepseek' !== 'auto'`） | **B** | **修 `project/spaces.js`**：`createSpace` 未显式传 `leaderProviderId` 时保持 `leaderBinding: auto`（仅显式选经理时才 `pinned`）。同时连带修复了 `project/run.js` 中 `handleOwnerMessage` 引用未定义 `state.log`、`seat.fromRoster` 误判未配置智谱就绪、以及未授权付费 API 抢占免费 Codex CLI 三处真实 bug（`node test/r10-group.js` 已 8/8 全绿）。 |

## 改了什么

- **产品代码（B 类修复）**：
  - `preload.js`、`index.html`：`getProviderStatus()` 结果实时广播 `my-agent:provider-status` 同步主窗状态，`syncGroupMembersSelection()` 通过 `knownReadyProviderIds` 自动勾选新就绪成员。
  - `project/spaces.js`：`createSpace()` 未显式传 `leaderProviderId` 时保持 `leaderBinding: auto`，仅显式传参时才 `pinned`。
  - `project/run.js`：`invokeProjectLeader` 仅在 `autonomyEventsV2` 启用且满足账本付费授权（或免费 Codex CLI 不可用）时走 X9 自动 API 顺序；移除 `seat.fromRoster` 误判；`handleOwnerMessage` 用局部 `ownerDiscussionHistory` 替代未定义的 `state.log` 并保持 `budgetPurpose: 'drafting'`。
  - `leader.js`：当 `globalDef === 'openai'` 时，预检失败正确记录 `fallback: { from: 'openai', to: 'deepseek', ... }`，预检通过时保留 `allowFallback: true`。
- **测试断言（A 类更新 + 并入回归）**：
  - `test/leader.js`：`createHarness` 显式传 `defaultLeader = 'openai'`（依据 X9）。
  - `test/integration.js`：`R7-E 集成 P1-1` 更新 P1-5 旧断言（依据 X10 #35）。
  - `test/unit.js`：接入 `x9-leader-picker`、`x10-ui-polish`、`x11-roundtable-view`、`x12-leader-roster`、`x13-hud-v5` 专项套，保证 `npm test` 总数 ≥ 1010 + X9–X13 新增条数。

## 沙箱已验证结果

- `node --check leader.js preload.js project/spaces.js project/run.js test/leader.js test/integration.js test/unit.js`：全部通过。
- `node test/r10-group.js`：**8/8 PASS**（修复前 6 FAIL）。
- `node test/x9-leader-picker.js`：**5 passed, 0 failed**。
- `node test/x10-ui-polish.js`：**9 passed, 0 failed**。
- `node test/x11-roundtable-view.js`：**4 passed, 0 failed**。
- `node test/x12-leader-roster.js`：**6 passed, 0 failed**。
- `node test/x13-hud-v5.js`：**4 passed, 0 failed**。
- 全量 `npm test`（含 `listen 127.0.0.1` 假服务端）与 `npm run test:integration`（Electron 窗口）受沙箱网络/GUI 限制，请老板在宿主执行开头的一行命令验收并落盘 `docs/x14-unit.log` 与 `docs/x14-integ.log`。

## 第二轮（修净剩余 3 条单测 FAIL + 解除 `R10-GF ③` 后卡死 + 核对 X9 / #38）

宿主跑完第一轮后，`npm run test:integration` 已 **47 passed, 0 failed, 7 skipped** 全绿（`docs/x14-integ.log`）；`npm test`（`docs/x14-unit.log`）剩余 3 条 FAIL，且在 `R10-GF ③` 后提前卡死退出、未输出总数行。逐项归类与修复如下：

| 来源 | 失败 / 异常项 | 归类 | 根因与修法 / 依据 |
| --- | --- | --- | --- |
| `x14-unit.log` #1 | `R7B-B 回归⑧`（`test/round7b.js:844`）：`GPT CLI 应被尝试一次 0 !== 1` | **A** | **依据 X9**：X9 已将 `auto` 默认顺序改为 DeepSeek → Kimi → 其他 API → Codex CLI 放最后；本用例专门测 GPT CLI 中途失败回退 DeepSeek Pro 时的脱敏请求体。在 `test/round7b.js` 回归⑧的 `runtimeDeps` 中显式传 `getDefaultLeader: () => 'openai'`，保持回退脱敏契约覆盖。 |
| `x14-unit.log` #2 | `R9-L8H 只在就绪项目群列出 Qoder 写手`（`test/r9-member-host-api.js:116`）：`space.memberIds` 含 `'qoder'` | **B** | **修 `project/spaces.js`**：X12 放宽 `createSpace` 与 `admitMembers` 的 `memberIds` 校验以支持自定义模型时，误放行了 CLI 写手 `'qoder'` 进入文字群聊成员列表。在 `project/spaces.js` 定义 `NON_CHAT_MEMBER_IDS = new Set(['qoder', 'codebuddy', 'kiro', 'autoclaw', 'copilot', 'dsh'])`，在 `createSpace` 与 `admitMembers` 两处同时过滤，只允许文字聊天模型（含智谱、千问、自定义服务）进入 `memberIds`。 |
| `x14-unit.log` #3 | `R10-CF P1-1`（`test/r10-budget.js:1366`）：`autoWithApproval.error` 为 `undefined` 而非 `'PAID_DRAFTING_UNAUTHORIZED'` | **B** | **修 `leader.js`（付费门禁）**：`autonomyEventsV2: true` 下，`leader.js` 的 `resolveLeaderRuntime('auto')` 受 X9 影响直接选中了付费 `deepseek`，导致 `providerId: 'auto'` 静默消耗了用户的付费起草授权卡。修复：`autonomyEventsV2` 开启且 `sel === 'auto'`（未显式指定付费负责人）时优先选用免费 Codex CLI，不可用时直接返回 `PAID_DRAFTING_UNAUTHORIZED`，绝不静默选中或消耗付费模型（显式传 `providerId: 'deepseek'` + 授权卡仍正常放行）。 |
| `x14-unit.log` 中断 | 跑到 `R10-GF ③` 后停止、无总数行（后续 `r11-*`、`a3f`、`a2`、`s3f*`、`w1`、`x2`–`x13` 未运行） | **A** | **根因定位（死锁）**：`R10-GF ④ 普通运行结束时激活并持久化下一任负责人`（`test/r10-group.js:1023`）构造了一个在 `propose` + `dispatch` 之后才 resolve 的 `work` Promise，并把 `openai.chatCli` 桩为负责人计划、`deepseek.chat` 桩为工人（返回 `work`）。X9 改默认 DeepSeek 后，`leader.propose` 直接调用了 `deepseek.chat` 等待永远不会 resolve 的 `work`，导致事件循环悬空退出、吞掉后续全部测试套件。按 **X9（A 类）** 在 `test/r10-group.js` 的 `makeSpaceHarness` 透传 `getDefaultLeader`，并在 `R10-GF ④` 显式传 `getDefaultLeader: () => 'openai'`，解除死锁。 |

### 顺手核对项

1. **X9 定案未被破坏**：
   - `leader.js` 与 `project/run.js` 的「免费 Codex CLI 优先」守卫仅在 `autonomyEventsV2: true` 且为 `auto`（未显式指定经理）时生效；
   - 新建项目界面默认选 DeepSeek 并显式传入 `leaderProviderId`（落盘 `pinned: deepseek`），以及显式选择任意 API/自定义服务（Kimi、智谱、千问、MiniMax 等）均始终按显式选择执行。`test/x9-leader-picker.js`（5/5）与 `test/x12-leader-roster.js`（6/6）全部通过。
2. **#38 项目经理闲聊快路已补齐（`project/run.js`）**：
   - 核查发现 `handleOwnerMessage` 已传 `fastChat: true` 与 `onDelta`，但 `invokeProjectLeader` 未解构这两个参数，导致闲聊仍每次读取整本 `skills/leader/SKILL.md` 与项目文件摘要且未透传 `onDelta`。
   - 已在 `project/run.js` 的 `invokeProjectLeader` 解构 `fastChat = false` 与 `onDelta = null`：`fastChat: true` 时跳过加载 `SKILL.md` 与目录扫描、改用 1 行简短对话 system prompt、设 `leaderMode: false` 并将 `onDelta` 透传给 provider 实现流式输出。

### 第二轮沙箱已验证结果

- `node --check project/spaces.js leader.js project/run.js test/round7b.js test/r10-group.js test/r9-member-host-api.js test/r10-budget.js`：全部通过。
- `node test/round7b.js`：**8 passed, 0 failed**（含 `R7B-B 回归⑧`）。
- `node test/r9-member-host-api.js`：**5 passed, 0 failed**（含 `R9-L8H`）。
- `node test/r10-budget.js`：**18 passed, 0 failed**（含 `R10-CF P1-1`）。
- `node test/r10-group.js`：**16 passed, 0 failed**（全程跑完至 `R10-G ⑥`，不再卡死）。
- `r10-group` 之后的纯 Node 套件抽跑：`r11-lnet`（4/0）、`a3f`（5/0）、`a2`（12/0）、`s5f-b`（3/0）、`s6f-b`（10/0）、`s3f2`（5/0）、`x3`（8/0）、`x4`（8/0）、`x2`（8/0）、`x5`（4/0）、`x6`（5/0）、`x7`（7/0）以及 `x9`–`x13` 专项（28/0）全部通过。
- 请老板在宿主执行文首的一行命令复验全量 `npm test`（预期 ≥1038 全绿）与 `npm run test:integration`（47/0/7）。
