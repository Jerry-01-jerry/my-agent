# X17 交付：项目真跑的慢、失败、成员不说话（#56–#60 + X16 两条尾巴）

## 起因

老板 2026-12-05 22:57 用 X16 真跑「6 页团队介绍 PPT」时，PPT 做出来了（`team-intro.pptx`，15.5KB），但暴露出 5 个影响体验的问题（`docs/bugs-boss.md` #56–#60）与 X16 遗留的两条尾巴：
1. **#57 第一次开工直接失败「这次没能做完」**：Codex 查阅该项目运行记录定位到真因——默认计划先派了外部软件 Codex CLI，Codex CLI 超时（>120 秒）后，接手逻辑把按**美元分（`usd_cent`）**计费的 Gemini 选为替补，但开工账本只授权了**人民币分（`cny_fen`）**，导致接手调用被预算账本拦下并失败；第二次老板重来后，DeepSeek 自己写了 `verify-ppt.test.cjs` 并连续跑了 12 次命令。
2. **#56 做 PPT 太慢**：文档类交付缺少宿主内置验收，工程师反复写脚本、跑命令自检；且代码模式下同一失败命令缺少连续失败停机提示。
3. **#58 没配 key 的成员还在列表里**：左侧栏「全部 AI」、私聊、选人下拉、`@` 提及弹窗仍露出未配 key 的 Gemini/千问。
4. **#59 成员进群却从不在群里说话**：只有淡色状态行，连续相同状态行刷屏，且未分到活的成员也被拉进群。
5. **#60 工程师自写测试脚本留在老板文件夹里**：`verify-ppt.test.cjs` 随交付合并到了老板目录。
6. **X16 两条尾巴**：① 计划默认不再派外部 Codex CLI，改为默认内置 API 工程师，外部 CLI 仅在老板于计划卡阵容里主动选择时才用；② 修复评审气泡/卡片插到老板第一条消息上方的顺序错。

（本行前半段由 Codex 于 23:05–23:10 实现主体代码后触及额度，后续由接手者核对全部 11 处改动、补齐两处边界缺口、编写回归单测与端到端脚本并完成收尾。）

## 改了什么

### 1. #56 文档交付宿主内置验收 + 同一命令连续失败 3 次提醒/停机
- **`project/document-delivery.js`**（新增）：识别 PPT/报告/文档/图片交付需求与页数（`requestedDocument`、`requestedPageCount`、`isDocumentPath`），并用宿主内置 `verifyDocuments` 校验 `.pptx/.docx`（PK 头 + `[Content_Types].xml` + 页数 + 每页 `<a:t>` 非空文字）、`.pdf`、`.png/.jpg`、`.md`。
- **`project/run.js`**、**`project/feature-members.js`**、**`workers/api-writer.js`**：
  - 识别为文档类交付（`documentDelivery: true`）时清空 `testCommand`、过滤 `writeScope` 为目标文档路径、在 `runApiWriterLoop` 剔除 `run_command` 与 `todo_write` 工具，并在工具执行器兜底拒绝幻觉 `run_command`（返回 `DOCUMENT_HOST_CHECK`）。
  - 代码模式下 `run_command` 跟踪连续失败命令：第 3 次失败返回 `hint`（「同一命令已连续失败 3 次，请换一种做法；再次重复同一命令将停止任务。」），第 4 次返回 `REPEATED_COMMAND_FAILURE` 停止空转。

### 2. #57 预算准入统一 + 人话失败原因 + 「接着做」真续跑 + X16 尾巴 ①
- **`project/run.js`**：
  - 新增 `desktopBillable(provider, model)`，派工、阵容下拉（`desktopRosterOptions`）与替补池（`openDesktopWorkLedger` → `run.desktopFallbacks`）共用同一准入：排除币种不符（如 `usd_cent` 的 Gemini）、无 key 或无价模型。
  - `normalizeDesktopPlan` 默认调用 `desktopRosterOptions(..., { includeExternal: false })`，计划默认指派内置 API 工程师；`draft.rosterOptions` 与 `applyDesktopRoster` 保留 `includeExternal: true`，允许老板在计划卡手动选 Codex CLI。
  - `settleProjectSummaryOnce` 将失败原因映射为人话并写入 `canContinue: true` 与 `continueContext`；`handleOwnerMessage` 支持 `payload.continueEntryId` 续跑。

### 3. #58 未配 key 成员只在「设置 → AI 账户」出现
- **`ui/shell.js`**：`orderedGlobalEntries()`、`renderMemberDmRows()`、`openMorePopover()`、`openAtMentionPopover()` 统一过滤掉未配置/不可用成员（仅保留 `ready` / `unknown`）。
- **`index.html`**：`buildLeaderPickerOptions()` 只保留 `item.ready` 成员。

### 4. #59 成员群聊气泡 + 连续状态行合并 ×N + 未分活不进群
- **`project/run.js`**、**`leader.js`**、**`ui/leader-inline.js`**：
  - `executeProjectFeatures` 通过 `speak()` 在派活（`@成员，请负责「...」`）、换人接手（`@替补，请接手` / `收到，我来接着做。`）、开工（`收到，我来做「...」。`）、完工（`已完成「...」，文件已准备好。`）、复核（`我检查了「...」，可以交付。`）发送 `work_message` 聊天气泡。
  - `progress()` 对连续相同的 `work_progress` 通过 `replaceLog` 累加 `repeatCount`，`leader.js` 推送 `log-update`，`ui/leader-inline.js` 渲染 ` ×N`。
- **`main.js`**、**`project/spaces.js`**：开工时 `admitMembers` 只拉实际分配了任务或复核的成员进群。

### 5. #60 临时脚本不进老板文件夹 + X16 尾巴 ② 复核气泡顺序
- **`project/feature-lines.js`**、**`project/feature-run.js`**：`captureChanges` 支持 `{ publishOnly }`，文档类交付只合并 `task.writeScope` 内的目标成品，工程师私写测试脚本留在私有副本不合并。
- **`ui/leader-inline.js`**：`v32-c4-bubbles` 改为 `slot.insertBefore(bWrap, delivery || null)`，不再插到老板第一条消息上方。

### 6. 回归测试
- **`test/x17-unit.js`**（新增，已挂载至 `test/unit.js`）：覆盖 #56–#60 与 X16 两条尾巴的纯 Node 单测（6 项）。
- **`test/x17-project-workflow.js`**（新增）：真后端 + 桩模型跑「帮我做一份 6 页的团队介绍 PPT」端到端验收并截图到 `docs/x17-assets/`。

## 验证结果

### 沙盒内已实跑通过
- 语法检查：全部改动文件（含 `project/document-delivery.js`、`project/feature-lines.js`、`project/feature-run.js`、`project/feature-members.js`、`project/run.js`、`project/spaces.js`、`leader.js`、`main.js`、`ui/leader-inline.js`、`ui/shell.js`、`workers/api-writer.js`、`test/x17-unit.js`、`test/x17-project-workflow.js`）均通过 `node --check`。
- 专项单测：`node test/x17-unit.js` → **`6 passed, 0 failed`**。

### 本机终端串行重跑命令（沙盒禁止监听 `127.0.0.1` 与启动 Electron GUI）
请在老板本机终端串行执行以下命令完成全量单测、集成测试及 X17 真后端截图验收：

```bash
cd ~/Desktop/my-agent && npm test && env -u ELECTRON_RUN_AS_NODE npm run test:integration && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x17-project-workflow.js
```

预期结果：
- `npm test`：≥ 1038 passed, 0 failed（原 1032 + X17 新增 6 项）
- `npm run test:integration`：47 passed, 0 failed, 7 skipped
- `test/x17-project-workflow.js`：5 passed, 0 failed，并在 `docs/x17-assets/` 生成 5 张验收截图（`01-未配key已隐藏.png` 至 `05-交付完成只多出pptx.png`）。

## 老板真模型验收步骤（≤ ¥1）

1. 启动开发版：`cd ~/Desktop/my-agent && npm start`
2. 确认左侧「全部 AI」与新建项目时的项目经理下拉里不再出现未配 key 的成员（仅在「设置 → AI 账户」可见）。
3. 点「新建项目」→ 选 DeepSeek 当项目经理 → 绑定一个空文件夹 → 发一句：「帮我做一份 6 页的团队介绍 PPT，先简单聊下结构」→ 回复「开始吧」。
4. 观察开工卡默认工程师为内置 API（如 DeepSeek，不再默认 Codex CLI），点击「开工」：
   - 群里依次出现项目经理 `@` 派活、工程师回复接活与完工、评审专家发复核结论气泡；
   - 评审气泡/合并卡位于老板第一条消息下方；
   - 一次成功，点击「批准合并」后，项目文件夹只多出 `.pptx` 成品（没有 `.test.js` 等临时脚本），总花费约 ¥0.05–¥0.20（≤ ¥1）。
