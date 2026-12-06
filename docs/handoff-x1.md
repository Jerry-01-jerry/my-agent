# X1 交付：写手可续跑卡（W1 ④）+ 打转停人话 + 聊天 App 手感/文案同步 + 考卷重跑提示修复

## 起因

1. **接 W1 ④（可续跑卡 + 打转停人话）**：W1 已在内置写手 `workers/api-writer.js` 落了撞上限可续跑（返回 `resumable: true` + `resume` 状态）与原地打转停（`WRITER_SPIN_DETECTED`），但项目主群界面尚未承接，用户看不到「已花多少、做完了什么、还差什么、再花多少接着做？」的选择卡，打转停也没有转成人话提示。
2. **独立聊天 App（`apps/chat/`）对齐主窗口手感与文案**：主窗口已完成 C8F 弹性滚动（惯性识别与快速回弹）、C9 macOS 原生交互手感（6% 悬停、按下缩放、箭头光标、Tab 聚焦圈、0.5s 延迟提示、减弱动态）与 C8/C10 去 AI 文案，但独立聊天 App 尚未同步。
3. **`evals/writer-exam/run.cjs` 重跑提示误导**：当自定义服务密钥由 Electron safeStorage 加密存放在系统钥匙串时，脚本原本只提示「请改用 Electron 运行以读取」且命令未带 `env -u ELECTRON_RUN_AS_NODE`，在已设置 `ELECTRON_RUN_AS_NODE` 的终端里照抄运行仍会退化成普通 node、解不开钥匙串。

---

## 改了什么

### 1. `ui/c4-cards.js`、`ui/shell.css`
- **根因**：`ui/c4-cards.js` 未支持 `writer_resumable` 结构化事件与可续跑卡片按钮区，也没有把 `WRITER_SPIN_DETECTED` 转为通俗人话。
- **修法**：
  - 新增 `buildResumeCardModel(ev)`、`summarizeDone`、`parseSpinInfo`、`fmtYuan`：
    - 撞上限停下时生成人话文案：`工程师撞到了本任务的上限，先停下了。已花 ¥A，已经…，还差 …。再花 ¥B 接着做？`（¥B 优先取本任务原预算 `budgetYuan`/`taskBudgetYuan`，未传时退回已花金额；已完成待办与已改文件分开折叠避免重复、去掉「做完了 写好」叠词；不露出内部错误码）。
    - 打转停（`WRITER_SPIN_DETECTED`）时解析工具名与重复次数，将常见工具名映射为人话（如 `hashline_edit` → 「改文件」、`read_file` → 「读文件」），文案开头写「卡在『X』上反复试了 N 次，已停下。」。
    - 没有 `resume` 状态时设 `canResume = false`，仅展示人话说明「已改的文件都还在」，不显示「接着做」按钮。
  - `summarizeEventToBubble` 新增 `case 'writer_resumable'`（`tone: 'warn'`，标签「可续跑」或「原地打转」）。
  - `renderEventBubble` 新增 `appendResumeActions`：渲染「接着做」「先停」按钮，点击状态保存在 `bubble` 对象上，避免 `renderLeaderFeeds` 整片重绘时状态丢失；点「接着做」成功后收起按钮防重复花钱、失败时保留按钮并展示人话提示；点「先停」收起按钮并提示「已停，已改的文件都保留着，没有丢。」。
  - `ui/shell.css` 补充 `.c4-resume-actions`、`.c4-resume-note` 样式。
- **回归测试**：`test/x1-resume-card.js`（`X1-U1`–`X1-U4`、`X1-E1`–`X1-E3`）、`test/c4-cards.js`。

### 2. `ui/runtime-event-adapter.js`、`ui/leader-inline.js`、`preload.js`、`leader-preload.js`、`main.js`
- **根因**：运行时事件适配层未从 `project-update` 任务快照中提取 `resumable: true` + `resume` 或 `WRITER_SPIN_DETECTED` 事件；主进程与两个 preload 也未提供续跑 IPC 通道。
- **修法**：
  - `ui/runtime-event-adapter.js`：在 `project-update` 扫描失败任务时，若带 `resumable && resume` 或 `errorCode === 'WRITER_SPIN_DETECTED'`，按 `proj-resumable:${runId}:r${roundNo}:${taskId}:a${attemptNo}` 去重后发出 `writer_resumable` C4 事件、同步 3D 办公室状态并推 HUD Toast；透传列表加入 `'writer_resumable'`。
  - `ui/leader-inline.js`：`renderEventBubble` 传入 `{ onResume: resumeWriterFromCard, onStop: stopResumeCard }`；`mapRawLeaderEventToStructured` 支持 `'writer_resumable'`；`resumeWriterFromCard` 经 `window.api.leaderResumeWriter` 传入 `{ scope, runId, taskId, resume, budgetYuan }`。
  - `preload.js`（`leaderResumeWriter`）与 `leader-preload.js`（`resumeWriter`）暴露 `leader:resumeWriter` 通道。
  - `main.js` 新增 `ipcMain.handle('leader:resumeWriter', ...)`：校验发送方与 `spaceId` scope 后调用 `rt.leader.resumeWriterTask({ runId, taskId, resume, budgetYuan })`；若项目线（线 A）尚未接上 `resumeWriterTask`，返回结构化 `RESUME_NOT_WIRED` 与人话提示「续跑入口还没接上，已改的文件都还在，没有丢。」，不抛堆栈、不动文件。
- **回归测试**：`test/x1-resume-card.js`（`X1-U5`–`X1-U7`、`X1-E1`–`X1-E3`）。

### 3. `apps/chat/index.html`、`apps/chat/renderer.js`、`apps/chat/styles.css`
- **根因**：独立聊天 App 未引入主窗口的 `ui/interact.css`、`ui/rubber-scroll.js`、`ui/tooltip.js`，且界面仍残留开发/AI 味文案（如「历史保存在本机 · 不访问项目文件」「safeStorage 加密保存在…」「流式实时回答」「当前模型：…」「正在检测模型…」）。
- **修法**：
  - `apps/chat/index.html`：引入 `../../ui/interact.css`、`../../ui/rubber-scroll.js`、`../../ui/tooltip.js`；给 `#msgsScroll` 与 `#convList` 标 `data-rubber-scroll="true"`；精简欢迎副标、输入框占位、设置页说明文案。
  - `apps/chat/renderer.js`：启动时调用 `UiRubberScroll.attachAll(document)`，`scrollToBottom()` 里调用 `UiRubberScroll.reset(els.msgsScroll)` 避免新消息贴底受弹性偏移干扰；同步清理「已就绪 X / Y 家模型」「当前模型：」「流式实时回答」「今天聊点什么？」等 AI 腔文案（保留 `apps/chat/` 仅依赖 `providers/` 的架构边界）。
  - `apps/chat/styles.css`：对齐 C9 手感变量（`--ma-hover-bg`、`--ma-active-bg`、`--ma-active-scale`、`--ma-focus-ring`、`--ma-disabled-opacity`、Mac 原生箭头光标 `cursor: default !important`、`overscroll-behavior: contain`、减弱动态媒体查询）。
- **回归测试**：`test/x1-resume-card.js`（`X1-U9`、`X1-E4`）、`test/b5-chat-app.js`、`test/s8f-d-chat-fixes.js`。

### 4. `evals/writer-exam/run.cjs`
- **根因**：自定义服务密钥在系统钥匙串加密时，旧提示仅写「请改用 Electron 运行以读取」且命令缺少 `env -u ELECTRON_RUN_AS_NODE`。
- **修法**：新增并导出 `buildElectronRerunCommand(opts)`，拼出包含 `cd ~/Desktop/my-agent && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron evals/writer-exam/run.cjs` 及当前 `--set` / `--provider` / `--model` / `--tasks` 参数的可直接粘贴命令，并说明为何必须带 `env -u ELECTRON_RUN_AS_NODE`。
- **回归测试**：`test/x1-resume-card.js`（`X1-U8`）、`test/writer-exam.js`。

### 5. `test/x1-resume-card.js`（新增）
- 覆盖 X1 全部 3 项要求（9 个纯 Node 用例 + 4 个 Electron 真窗口桩数据用例），全程零付费真调用，并在 `docs/x1-assets/` 输出真窗口验收截图。

---

## 真窗口验收截图（全部为桩数据）

- [x1-resume-card.png](file:///Users/a1/Desktop/my-agent/docs/x1-assets/x1-resume-card.png)：项目主群中工程师撞上限后弹出的「可续跑」卡（展示 `工程师撞到了本任务的上限，先停下了。已花 ¥1.23，已经写好 index.html（改了 index.html、style.css），还差 补 FORBIDDEN 分支、验证命令还没跑到退出码 0：npm test。再花 ¥2.50 接着做？` 与「接着做 / 先停」按钮）。
- [x1-chat-app.png](file:///Users/a1/Desktop/my-agent/docs/x1-assets/x1-chat-app.png)：独立聊天 App 同步 C8F 弹性滚动、C9 原生手感与去 AI 文案后的真窗口实拍。

---

## 遗留 / 接线说明

- 本行只改 `ui/`、`main.js`、`preload.js`、`leader-preload.js`、`apps/chat/`、`evals/writer-exam/run.cjs` 与 `test/`，未碰 `project/`。
- `main.js` 的 `leader:resumeWriter` 已留好标准调用口 `rt.leader.resumeWriterTask({ runId, taskId, resume, budgetYuan })`；待项目线（线 A）在 `project/run.js` 补上 `resumeWriterTask` 并把写手返回的 `resumable`/`resume` 透传到 `project-update` 任务快照后即全链打通。未接上前点击「接着做」会明确提示人话且保留已改文件。

---

## 测试结果（全部串行运行，零真模型调用）

- `node test/x1-resume-card.js`：**9 passed, 0 failed**
- `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron test/x1-resume-card.js`：**13 passed, 0 failed**
- `node test/b5-chat-app.js`：**5 passed, 0 failed**
- `node test/s8f-d-chat-fixes.js`：**5 passed, 0 failed**
- `node test/c4-cards.js`：**3 passed, 0 failed**
- `node test/writer-exam.js`：**6 passed, 0 failed**
- `npm test`：**986 passed, 0 failed**
- `npm run test:integration`：**47 passed, 0 failed, 7 skipped**

未运行任何 `git` 命令。
