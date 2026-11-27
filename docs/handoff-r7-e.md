# 第七轮 E 步（R7-E）修复交付说明

- **执行者**：Gemini（Gemini 4 Neon，推理 Medium）
- **对应任务板**：`tasks/BOARD.md` 行 `R7-E`
- **依据报告**：`docs/test-report-r7.md` §六（P1-1、P1-2、O1、O2、O3；O4、O5 按要求不做）
- **安全约束遵守**：未读、未写 `.env`，未读任何登录凭证文件；仅修改任务板允许清单内的文件。

---

## 一、修复清单

### 1. P1-1：路由表污染（两处防御，互为兜底）
- **`router.js`**：`autoSelect` 命中 `web && local` 与 `web` 分支时改为返回浅拷贝 `{ ...CATEGORY_MAP.mixed }` / `{ ...CATEGORY_MAP.live }`，不再返回模块级共享对象引用。
- **`main.js`**：单聊处理中 P1-5（「项目群内禁用联网模式」）块不再原地改写 `selectProvider` 返回的对象，改为先拷贝 `let route = { ...rawRoute }`，降级时构造新 `route` 对象。

### 2. P1-2：项目群「改名」按钮替换为应用内输入框弹窗 + 清理渲染层原生弹窗
- **`index.html`**：
  - 移除 `window.prompt(...)`，改为应用内模态框 `#rename-modal`（含输入框 `#rename-modal-input`、内联错误提示 `#rename-modal-error`、确认/取消按钮，支持 `Enter` 提交、`Escape` 与遮罩点击取消）。
  - 前端显式校验：空名（全空白）与超长（`> 60` 个字符）均拒绝提交、保留弹窗并展示内联错误提示；提交期间禁用确认按钮防重复点击；改名成功后自动关闭并刷新左侧群列表。
- 全仓扫描所有 `*.html` / `*.js` 渲染层文件，确认不再存在 `prompt()` / `alert()` / `confirm()` 调用。

### 3. O1：额度面板 tooltip 非当天重置时间补 `MM-DD`
- **`index.html`**：更新 `formatShortTime(ts, nowMs)`：与当天同日保持 `HH:MM`（如 `15:53`），非当天自动补 `MM-DD ` 前缀（如 `11-27 19:24`），覆盖 Codex 5h/周重置时间及陈旧更新时间、429 时间显示。

### 4. O2：项目模式禁拆独立复核/测试子任务 + 程序侧过滤与确认卡提示
- **`skills/leader/SKILL.md`**：硬规则新增第 7 条「项目模式不要拆出独立的复核/测试子任务：程序测试与独立复核均由主进程在写手完成后自动执行，子任务清单只安排写代码/修改文档等实际执行任务；计划中若包含 `review` / `test` 类子任务将被程序自动省略并在确认卡提示」。
- **`project/run.js`**：
  - `proposeProject` 与 `planNextRound` 提示词补充相同约束提醒。
  - `validateRoundPlan` 新增 `isOmittedReviewOrTestTask` 过滤：自动省略 `type`/`kind`/`capability` 为 `review` 或 `test` 的子任务，以及非 `projectWrite` 且标题明显为独立复核/运行测试的子任务（保留正常的 `projectWrite` 写代码/补测试任务）；同步清理其余任务对被省略任务的 `dependsOn` 依赖；若过滤后无可执行任务则返回 `NO_EXECUTABLE_TASKS`。
  - `sanitizeDraft` 透出 `omittedTasks` 与 `omittedTasksNotice`；`estimatedReviewCallsText` 保持「预计复核调用：每轮约 1 次，最多 N 轮共约 N 次按量调用」口径不变。
  - `dispatchProject` 采用 `eligCheck` 过滤后的计划与拓扑序执行，兜底确保独立复核/测试子任务绝不被派发。
- **`leader.html`**：确认卡提示区（`planNoticeEl`）在存在 `projDraft.omittedTasksNotice` 时明确展示已省略的复核/测试子任务说明。

### 5. O3：闲聊时负责人徽标文案
- **`leader.html`**：初始 DOM 与 `renderProjectBar()` 在当前空间为 `casual`（闲聊）时显示「`闲聊（不绑目录）`」，项目群仍显示「`项目群：<群名>`」。

---

## 二、改动文件清单

- `router.js`
- `main.js`
- `index.html`
- `leader.html`
- `project/run.js`
- `skills/leader/SKILL.md`
- `test/round7a.js`（新增 5 条单元测试回归）
- `test/integration.js`（新增 2 条 Electron 集成测试回归）

---

## 三、回归测试与执行结果

### 新增回归覆盖
1. **单测 `test/round7a.js`**（5 条）：
   - `R7-E P1-1`：`selectProvider` 对 `live` / `mixed` 返回新副本，外部改写返回值不污染 `CATEGORY_MAP`。
   - `R7-E P1-2`：静态扫描全部 `.html` 不含原生 `prompt()`/`alert()`/`confirm()`，且 `index.html` 含 `#rename-modal` 与 `#rename-modal-input`。
   - `R7-E O1`：`formatShortTime` 当天输出 `HH:MM`、非当天输出 `MM-DD HH:MM`。
   - `R7-E O2`：校验 `SKILL.md` 规则；`validateRoundPlan` 过滤 `type/capability` 为 `review`/`test` 及非写代码独立复核任务并保留 `projectWrite` 写测试任务、纯复核计划报 `NO_EXECUTABLE_TASKS`；端到端 `proposeProject` + `dispatchProject` 验证确认卡含「已省略」提示且保持「每轮约 1 次」口径、派发后 `deepseek-flash` 文本子任务零调用、独立复核 `deepseek-v4-pro` 仅调用 1 次。
   - `R7-E O3`：`leader.html` 包含「闲聊（不绑目录）」徽标文案。
2. **集成测试 `test/integration.js`**（2 条）：
   - `R7-E 集成 P1-1`：同一 Electron 进程内先在项目群发送「今天有什么科技新闻」（验证 P1-5 禁联网提示且 `CATEGORY_MAP.live` 未被改写），再切回闲聊发送同一句，验证路由仍命中 `{ openai, web }`。
   - `R7-E 集成 P1-2 + O1 + O3`：真实点击项目群「改名」按钮打开 `#rename-modal`，验证空名拒绝、超长（>60 字符）拒绝、合法名称改名成功并同步更新 DOM 与 `spaceList()`；验证渲染层 `formatShortTime` 跨日补 `MM-DD`；验证闲聊空间打开负责人窗口徽标显示「闲聊（不绑目录）」。

### 全量测试结果
| 命令 | 结果 | 退出码 |
|---|---|---|
| `npm test` | **106 passed, 0 failed** | `0` |
| `npm run test:integration` | **34 passed, 0 failed** | `0` |
