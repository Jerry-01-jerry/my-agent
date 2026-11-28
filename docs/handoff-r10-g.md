# R10-G 交付说明：群设置、讨论与两窗确认卡（桌面接线）及遗留收口

## 起因

按 `docs/round10-leader-autonomy-arch.md` §⑥ G 行与 `tasks/BOARD.md` R10-G 派工单，此前 R10-B/C/D/E/F 已将二期自主内核（选人、预算、独立候选对比、方向澄清、讨论账本、轮中换人事件）落到 `project/run.js` / `project/leader-budget.js`，但桌面端双窗（主窗 `index.html` 与负责人窗 `leader.html`）、空间管理（`project/spaces.js`）及主进程 IPC 桥尚未完成按群接线与展示；同时多轮复核遗留五项旧账（`R10-DR P2-3`、`R10-BR P3-1`、`R10-E` 越界改 `leader.html` 复查、`R10-FFR P3-2`、`R10-FFR P3-4`）挂在 R10-G 一并收口。

## 改了什么

### 1. 按文件改动与「根因 → 修法 → 回归测试名」

- [project/spaces.js](file:///Users/a1/Desktop/my-agent/project/spaces.js)
  - 根因：负责人绑定与协作模式此前未在 `spaces/index.json` 按群独立持久化，也没有轮中切换与开关参数通路。
  - 修法：新增 `normalizeLeaderBinding` / `normalizeCollaborationMode` / `isSpaceAutonomyV2Enabled`（默认 `false`），持久化每群 `leaderBinding`（含 `providerId`/`model`/`settingsRevision`/`pending`）与 `collaborationMode`；实现 `setSpaceLeader`（空闲直写、运行中优先走 `scheduleRoundLeader` 下一轮生效或 `nextRunOnly`）、`onLeaderBindingActivated`、`onCollaborationModeChanged` 及 `project-run-end` 绑定激活回写。
  - 回归测试：`R10-G ① 每群负责人绑定：A 群换人 B 群不变，重启保持，轮中切换下一轮前激活并记事件`（`test/r10-group.js`）、`R10-G 集成：...`（`test/integration.js`）。
- [project/run.js](file:///Users/a1/Desktop/my-agent/project/run.js)
  - 根因：① 手选绑定负责人不可用时会回退其它厂商；② 切模式后未使旧普通草稿/独立卡/待批起草卡/方向澄清同步失效；③ 默认聊天直走规划而非讨论/显式「出计划」，且缺少持久 `discussionLedgers`；④ `leader.bindingActivated` 传递了缺 `spaceId`/`bindingEpoch` 的 `run.binding`；⑤ 旧账 `R10-DR P2-3`（`memberProposal` 提前返回丢失 `projectNotesNotice` 与 `collapsibleDetails`）、`R10-FFR P3-2`（`proposeIndependentCandidates` 未在出卡时拒非法 `allowedPaths`）、`R10-FFR P3-4`（普通隔离写手路径未调 `mapGateAddedDependencies`，且内含不可达 `p.kind === 'added'` 分支）；⑥ `getState()` 直接调用 `memberDispatch.getModeState()`，在存在待核对审计问题时抛出 `RECOVERY_REQUIRED` 影响 `R9-L8RG` 读取状态。
  - 修法：
    1. 新增 `resolveEffectiveProjectLeader`，手选不可用且未授权回退时不借用付费厂商；
    2. 新增 `createPendingDraftingCard` / `decidePendingDraftingCard` 与按 `(bindingEpoch, modeRevision)` 隔离的 `discussionLedgers`，接入 `handleOwnerMessage({ action: 'discuss' | 'plan' })`；
    3. 在 `setMemberMode`、`dispatchProjectDraft`、`confirmIndependentCandidates`、`decidePendingDraftingCard` 校验 `modeRevision` 并使旧模式草案/独立卡/起草卡/澄清失效；
    4. 修复 `executeProjectLoop` 中 `leader.bindingActivated` 作用域取 `currentMemberBinding()`；
    5. 修复 `isInvalidWriteScopePath`（`R10-FFR P3-2`）、在 `mapGateAddedDependencies` 删除 `p.kind === 'added'` 死分支并在普通隔离路径复用（`R10-FFR P3-4`）、为 `memberProposal` 提前返回缓存 `memberDraftExtras` 保留 `projectNotesNotice` 与 `collapsibleDetails`（`R10-DR P2-3`）；
    6. 在 `readView()` 中使用 `memberResult` 包裹 `readMemberViews` 抛错以供 IPC 收敛（`R10-BR P3-1`），并在 `getState()` 中用 `try/catch` 回落 `lastKnownCollaborationMode`，避免待核对状态阻塞状态读取（保住 `R9-L8RG`）。
  - 回归测试：`R10-G ①②`、`R10-G ③`、`R10-G ⑤`（`test/r10-group.js`）、`R9-L8RG 取消审计写失败时 IPC 仍停止写手并在宿主标记待核对` 与 `R9-L8RG 同一宿主读最新视图即补齐撤销事实并保留订阅`（`test/r9-l8rf.js`）。
- [leader.js](file:///Users/a1/Desktop/my-agent/leader.js)
  - 根因：需要向 `createProjectManager` 透传空间绑定回调与初始 `leaderBinding`、`defaultDiscussionMaxCalls`，管理普通闲聊讨论账本 `casualDiscussionLedgers`，并暴露 `decidePendingDraftingCard` 与独立候选入口。
  - 修法：透传 `getSpaceLeaderBinding`、`onLeaderBindingActivated`、`onCollaborationModeChanged`、`defaultDiscussionMaxCalls`，在 `getState()` 中透传 `autonomyEventsV2`，新增 `setSelectedLeaderProvider` 并暴露上述成员/起草卡方法。
  - 回归测试：`R10-G ①`、`R10-G ③`（`test/r10-group.js`）。
- [main.js](file:///Users/a1/Desktop/my-agent/main.js)
  - 根因：① `projectMember:readView` 未将 `readMemberViews` 抛出的 `UPGRADE_REQUIRED` / `RUN_FORMAT_CONFLICT` / `LOG_CORRUPT` 收敛为错误码（`R10-BR P3-1`）；② 缺少 `space:setLeader`、`leader:decideDraftingCard`、`projectMember:proposeIndependent`、`projectMember:confirmIndependent`、`projectMember:selectCandidate` 安全边界与按群 `isSpaceAutonomyV2Enabled` 通路；③ `leader:answerClarification` 未统一走 `validateMemberRequest` 与订阅通知。
  - 修法：在 `createProjectMemberIpcBridge` 内收敛 `readView` 错误码（`ALLOWED_READVIEW_ERROR_CODES` + `FRIENDLY_MEMBER_ERRORS`，绝不漏出原始异常文本）；新增 `leader:decideDraftingCard`（拦截 `FORBIDDEN_DRAFTING_CARD_FIELDS` 返回 `FORBIDDEN_PAYLOAD_FIELD`，仅接收卡 ID 与决定）；新增独立候选三条 IPC 与 `space:setLeader` / `leader:getState` 字段扩展；把 `leader:answerClarification` 迁入 bridge 并忽略伪造身份且触发 `notifyActiveSubscribers`；生产默认 `isSpaceAutonomyV2Enabled` 返回 `false`（仅测试模式可通过 `global.__TEST_SPACE_AUTONOMY_V2__` 按群显式开启）。
  - 回归测试：`R10-G ④⑤`、`R10-G ⑤`、`R10-G ⑥`（`test/r10-group.js`）、`R10-G 集成`（`test/integration.js`）。
- [preload.js](file:///Users/a1/Desktop/my-agent/preload.js) 与 [leader-preload.js](file:///Users/a1/Desktop/my-agent/leader-preload.js)
  - 根因：主窗与负责人窗需要暴露负责人绑定、付费起草卡审批、方向澄清及独立候选安全白名单 API，且 `leader-preload.js` 仍禁止暴露直派/成员纯聊天入口（满足 `R9-L8` 断言）。
  - 修法：按白名单增补 `spaceSetLeader`、`leaderAnswerClarification` / `answerClarification`、`leaderDecideDraftingCard` / `decideDraftingCard`、`projectMemberProposeIndependent`、`projectMemberConfirmIndependent`、`projectMemberSelectCandidate`；`leader-preload.js` 继续保留不暴露 `projectMemberPropose` / `projectMemberPostChat` 的边界。
  - 回归测试：`R9-L8` 与 `R10-G` 集成（`test/integration.js`）。
- [leader.html](file:///Users/a1/Desktop/my-agent/leader.html)
  - 根因：缺少负责人窗讨论/出计划分流、协作模式选择器移至输入框旁、按群负责人绑定、两窗确认卡展示（N 倍费用、`selectionReason`、`quotaSource`、`projectNotesNotice`、默认收起 `collapsibleDetails`）、方向澄清卡、付费起草授权卡与独立候选选定按钮，以及 `R10-E` 越界改动遗留渲染隐患（缺失字段打印 `undefined`、`<details>` 未复位、运行中改模型绕过 `space:setLeader`）。
  - 修法：完成以上全部控件与事件接线（全部 `textContent`，零 `innerHTML`），修复 `indep.singleBaseline.calls` / `perCandidate[i].calls` 读取避免出现 `-`/`undefined`，并完成对 `R10-E` 6 处改动的复查修正（详情见下节）。
  - 回归测试：`R10-G 集成`（`test/integration.js`）。
- [index.html](file:///Users/a1/Desktop/my-agent/index.html)
  - 根因：主窗协作者栏/输入框旁缺少群负责人选择、模式选择器位置调整、付费起草卡、方向澄清卡、独立 N 倍费用卡、候选唯一选定按钮与 `projectNotesNotice` / `collapsibleDetails` 渲染。
  - 修法：将 `#member-mode-select` 移至 `#composer` 旁，在 `#member-collab-bar` 增加 `#space-leader-select`，在 `#member-collab-panel` 增加纯文本卡片与 `<details>` 折叠区（新卡重置 `open = false`），切群与切模式时立即清空旧卡 DOM。
  - 回归测试：`R10-G 集成`（`test/integration.js`）。
- 测试文件：[test/r10-group.js](file:///Users/a1/Desktop/my-agent/test/r10-group.js)（新建）、[test/integration.js](file:///Users/a1/Desktop/my-agent/test/integration.js)（新增两窗 `R10-G` 用例）、[test/unit.js](file:///Users/a1/Desktop/my-agent/test/unit.js)（登记 `r10-group`）、[test/r9-isolation.js](file:///Users/a1/Desktop/my-agent/test/r9-isolation.js)（登记 `r10-group`）。

---

### 2. R10-E 越界改动 `leader.html` 逐条复查结论

对照 `leader.html` 原有 R10-E 越界修改 6 处：
1. **顶部 `#leader-model-select`（原仅改本地或调 `updateDraft.scheduleLeader`）→ 修正**：改为统一调用 `window.leaderApi.spaceSetLeader({ scope, providerId, expectedRevision })`，空闲写群绑定、运行中自动经宿主排定下一轮生效，并在 `#leader-binding-note` 展示绑定与待切换轮次。
2. **`#project-bar` 中的 `#leader-collab-mode-select` → 修正并移动**：按 R10-G ② 移至 `#composer` 输入框旁，切换后同步清空本窗旧草稿/独立卡/起草卡/澄清卡并刷新快照与成员视图。
3. **`#project-action-plan-delta` 计划差额折叠区 → 修正**：保留字段渲染，新增 `lastPlanDeltaKey` 跟踪，当出现新的 `pendingAction` 时重置 `.open = false`，防止上一个动作展开状态串台。
4. **`renderProjectRounds` 轮次 `planChanges` 折叠区 → 修正扩展**：保留 `planChanges` 折叠卡片，并补充渲染 `projRun.collapsibleDetails?.rejectedPlanChanges`（落选/被程序驳回的轮内调整建议）。
5. **`projReviewerPill` 复核员选型拼接 → 修正**：原 `${selectedReviewer.providerId} / ${selectedReviewer.model} / ${selectedReviewer.strength} · ${selectedReviewer.selectionReason}` 在缺 `model` / `selectionReason` 时输出 `undefined`；现改为 `.filter(Boolean)` 拼接并兼容展示 `quotaSource` 与 `deviationReason`。
6. **`renderTaskCards` 子任务选人理由展示 → 修正**：原按 `if (t.strength && t.selectionReason)` 门控导致无 `t.strength` 的卡片漏显示 `selectionReason`/`quotaSource`/`deviationReason` 且可能打印 `undefined`；现改为任一字段存在即渲染，并以 `.filter(Boolean)` 安全拼接。

---

### 3. 先红后绿与全量验证结果

- **先红基线（实现前直跑 `test/r10-group.js`）**：
  - 命令：`node -r ./test/_isolate-env.js test/r10-group.js`
  - 结果：`0 passed, 6 failed`（exit 1）
- **转绿（最终实现后）**：
  - `node -r ./test/_isolate-env.js test/r10-group.js`：`6 passed, 0 failed`
  - `node -r ./test/_isolate-env.js test/r9-l8rf.js`：`13 passed, 0 failed`
  - `node -r ./test/_isolate-env.js test/r9-isolation.js`：`1 passed, 0 failed`
  - `npm test`（未屏蔽临时目录 git 用例）：`603 passed, 0 failed`（超出基线 597，新增 `R10-G` 6 条全部通过）
  - `npm run test:integration`：`44 passed, 0 failed, 7 skipped`（基线 43+7 + 新增 `R10-G 集成` 1 条通过；7 条 skipped 均为原有需真实外部 CLI/API key 环境门控项）

---

### 4. 进程内变异测试（5 条，不改生产文件）

1. **M1（破坏 `project/spaces.js` `setSpaceLeader` 按群隔离，写入所有群）**
   - 命令：
     ```sh
     node -r ./test/_isolate-env.js -e '
     const fs = require("node:fs"), path = require("node:path");
     const origRead = fs.readFileSync;
     const spFile = path.resolve("project/spaces.js");
     fs.readFileSync = (p, ...a) => {
       let s = origRead.call(fs, p, ...a);
       if (typeof p === "string" && path.resolve(p) === spFile && typeof s === "string") {
         s = s.replace("meta.leaderBinding = {\n      providerId,", "for (const m of spacesMeta.values()) m.leaderBinding = { providerId, model: model || null, settingsRevision: curBinding.settingsRevision + 1, pending: null }; meta.leaderBinding = {\n      providerId,");
       }
       return s;
     };
     const { runR10GroupTests } = require("./test/r10-group");
     (async () => { let f = 0; await runR10GroupTests(async (n, fn) => { try { await fn(); } catch (e) { f++; console.log("M1 CAUGHT:", n, e.message); } }); process.exit(f ? 1 : 0); })();
     '
     ```
   - 输出：
     ```
     M1 CAUGHT: R10-G ① 每群负责人绑定：A 群换人 B 群不变，重启保持，轮中切换下一轮前激活并记事件 Expected values to be strictly equal:

     'deepseek' !== 'auto'
     ```
     （exit 1）

2. **M2（破坏 `project/run.js` `confirmIndependentCandidates` 协作模式版本校验 `modeRevision`）**
   - 命令：
     ```sh
     node -r ./test/_isolate-env.js -e '
     const fs = require("node:fs"), path = require("node:path");
     const origRead = fs.readFileSync;
     const runFile = path.resolve("project/run.js");
     fs.readFileSync = (p, ...a) => {
       let s = origRead.call(fs, p, ...a);
       if (typeof p === "string" && path.resolve(p) === runFile && typeof s === "string") {
         s = s.replace("if (entry.modeRevision !== curMode.modeRevision || (expectedModeRevision !== undefined && expectedModeRevision !== curMode.modeRevision)) {", "if (false) {");
       }
       return s;
     };
     const { runR10GroupTests } = require("./test/r10-group");
     (async () => { let f = 0; await runR10GroupTests(async (n, fn) => { try { await fn(); } catch (e) { f++; console.log("M2 CAUGHT:", n, e.message); } }); process.exit(f ? 1 : 0); })();
     '
     ```
   - 输出：
     ```
     M2 CAUGHT: R10-G ①② 手选负责人不可用停在该群不回退；切模式后旧草稿/独立卡/成员卡/起草卡全失效 Expected values to be strictly equal:

     true !== false
     ```
     （exit 1）

3. **M3（移除 `main.js` `leader:decideDraftingCard` 的 `FORBIDDEN_DRAFTING_CARD_FIELDS` 校验）**
   - 命令：
     ```sh
     node -r ./test/_isolate-env.js -e '
     const fs = require("node:fs"), path = require("node:path");
     const origRead = fs.readFileSync;
     const mainFile = path.resolve("main.js");
     fs.readFileSync = (p, ...a) => {
       let s = origRead.call(fs, p, ...a);
       if (typeof p === "string" && path.resolve(p) === mainFile && typeof s === "string") {
         s = s.replace("for (const k of FORBIDDEN_DRAFTING_CARD_FIELDS) {", "for (const k of []) {");
       }
       return s;
     };
     const { runR10GroupTests } = require("./test/r10-group");
     (async () => { let f = 0; await runR10GroupTests(async (n, fn) => { try { await fn(); } catch (e) { f++; console.log("M3 CAUGHT:", n, e.message); } }); process.exit(f ? 1 : 0); })();
     '
     ```
   - 输出：
     ```
     M3 CAUGHT: R10-G ④⑤ IPC 安全边界：起草卡只传卡 ID 与决定；切群迟到批准无效；方向澄清与独立候选 IPC 闭环 Expected values to be strictly equal:

     true !== false
     ```
     （exit 1）

4. **M4（绕过 `project/run.js` `proposeIndependentCandidates` 的 `INVALID_WRITE_SCOPE` 校验）**
   - 命令：
     ```sh
     node -r ./test/_isolate-env.js -e '
     const fs = require("node:fs"), path = require("node:path");
     const origRead = fs.readFileSync;
     const runFile = path.resolve("project/run.js");
     fs.readFileSync = (p, ...a) => {
       let s = origRead.call(fs, p, ...a);
       if (typeof p === "string" && path.resolve(p) === runFile && typeof s === "string") {
         s = s.replace("|| payload.allowedPaths.some(isInvalidWriteScopePath)) {", "&& false) {");
       }
       return s;
     };
     const { runR10GroupTests } = require("./test/r10-group");
     (async () => { let f = 0; await runR10GroupTests(async (n, fn) => { try { await fn(); } catch (e) { f++; console.log("M4 CAUGHT:", n, e.message); } }); process.exit(f ? 1 : 0); })();
     '
     ```
   - 输出：
     ```
     M4 CAUGHT: R10-G ⑤ 旧账收口：P3-1 错误码收敛 / P3-2 非法 allowedPaths / P3-4 依赖映射 / P2-3 memberProposal 透传 Expected values to be strictly equal:

     true !== false
     ```
     （exit 1）

5. **M5（移除 `main.js` `projectMember:readView` catch 分支的错误码收敛，直传 `err.message`）**
   - 命令：
     ```sh
     node -r ./test/_isolate-env.js -e '
     const fs = require("node:fs"), path = require("node:path");
     const origRead = fs.readFileSync;
     const mainFile = path.resolve("main.js");
     fs.readFileSync = (p, ...a) => {
       let s = origRead.call(fs, p, ...a);
       if (typeof p === "string" && path.resolve(p) === mainFile && typeof s === "string") {
         s = s.replace("const code = ALLOWED_READVIEW_ERROR_CODES.has(err?.code) ? err.code : '\''MEMBER_STORE_FAILED'\'';\n      return withFriendlyDetail({ ok: false, error: code });", "return { ok: false, error: err?.code, detail: err?.message };");
       }
       return s;
     };
     const { runR10GroupTests } = require("./test/r10-group");
     (async () => { let f = 0; await runR10GroupTests(async (n, fn) => { try { await fn(); } catch (e) { f++; console.log("M5 CAUGHT:", n, e.message); } }); process.exit(f ? 1 : 0); })();
     '
     ```
   - 输出：
     ```
     M5 CAUGHT: R10-G ⑤ 旧账收口：P3-1 错误码收敛 / P3-2 非法 allowedPaths / P3-4 依赖映射 / P2-3 memberProposal 透传 Expected values to be strictly equal:

     true !== false
     ```
     （exit 1）

---

### 5. 改动文件与冻结文件 SHA-256

| 文件 | SHA-256 | 类别 |
|---|---|---|
| `project/spaces.js` | `cf836b7b02f5b04e56ae6706fcb552b0fa2be53f0e4927465b5cd390da50dfe0` | 已改 |
| `project/run.js` | `ebbf5728a0215e220d17023367d85e425a8fef380d43b81ad356ab79bd0037d5` | 已改 |
| `leader.js` | `3a95c5ce1bf39108f073e9c29cdec890d1af124c5f0d8df526227760e730b1d0` | 已改 |
| `main.js` | `c6079d30a5ab7d40d111be90f72fba49e4d11d929363d6bc5f494e80759ae1e8` | 已改 |
| `preload.js` | `aaf5d4f188576d205978fa8fbfabfb1ff4928f01316363b56ff89c58ec35f9ad` | 已改 |
| `leader-preload.js` | `e13dd6fa9eb15a778d3e16b7051b8971d11b35c5e47573b523d42d21c4271b60` | 已改 |
| `index.html` | `05f42f3fd7906c00ca345967b3f38288d276bd5ae73918a531e4159b94b7f913` | 已改 |
| `leader.html` | `6e9562ad2ba87ff938eeee2e80b13921a7917fc938014a657df2484e7d2a1a97` | 已改 |
| `test/r10-group.js` | `241d93b71e03f8b45008e12d9b76212fe466e77b2297c298908ce58d75dcb584` | 新建 |
| `test/integration.js` | `5802d0a7a4b0a1c43135adb26907966342d61918b46935f8f3da408c7bee8b14` | 已改 |
| `test/unit.js` | `147d1d4c195948e4fadbda009e3ff127bddf0f3d6892bd5cb8bf7655aabd0219` | 仅登记 |
| `test/r9-isolation.js` | `5f0b1f1ceace366e9ffa8c6ec02ef32b483460d86d5325f101166fa4aa433880` | 仅登记 |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 冻结未改（与基线一致） |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 冻结未改（与基线一致） |
| `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 冻结未改（与基线一致） |
