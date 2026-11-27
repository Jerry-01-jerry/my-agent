# R6-E 交付：修复 R6-D 真机报告问题（P1–P6）

- **执行者**：Gemini（Antigravity / Gemini 4 Neon High）
- **任务板行**：`R6-E`（依赖 `R6-D` 已完成）
- **日期**：2026-11-23
- **依据**：`docs/test-report-r6.md` §六、`tasks/BOARD.md` R6-E 行、`tasks/12-round6.md`
- **合规**：全程未读、未写 `.env`，未读任何登录凭证文件；未加 `DEEPSEEK_MODEL`；未使用 `--yolo`/`bypass`/`dangerously` 参数；未改第四、五轮主窗口布局（`index.html` 未改动）。

---

## 一、测试结果（本机实跑）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `npm test` | **91 passed, 0 failed**（R6-C 基线 86 + 本轮新增 5 条 R6-E 回归，覆盖 P1–P6） | 0 |
| `npm run test:integration` | **30 passed, 0 failed**（R6-C 基线 29 + 本轮新增 1 条 R6-E Electron 端到端集成测试） | 0 |

---

## 二、修改文件清单

| 文件 | 改动摘要 |
|---|---|
| `providers/index.js` | 新增 `loadHostReviewerConfig(envMod)`，供主进程显式读取普通模式已加载的 DeepSeek/Kimi 配置（不污染 `process.env`，且 `projectAvailabilityOf` / `getProjectProviderStatus` 自身仍绝不触发 `.env` 兜底） |
| `main.js` | ① P1：`createLeader` 传入 `getHostConfigMap: () => loadHostReviewerConfig()`，把主进程已加载的 DeepSeek/Kimi 配置注入项目复核；② P2：`leader:dispatch` 在项目派发前实时刷新复核可用性，两家均不可用时弹出二次确认明示 |
| `leader.js` | ① P1：向 `createProjectManager` 透传 `getHostConfigMap` 与动态解析的 `hostConfigMap`（未注入时仍传 `null`，保持 R6-C B9 绝不读 `.env` 兜底）；② P2：`getLeaderProviderStatus()` 重新检查时同步刷新项目草稿的 `reviewerStatus` |
| `project/run.js` | ① P1：闭包内动态 `resolveHostConfig()` 仅用于主进程可用性探测与 HTTP 复核/摘要请求，绝不挂载到 `draft`/`run`/`log`/`event`/报告；新增 `redactHostKeys()` 防止非 `sk-` 自定义 key 从上游错误体泄漏；② P2：新增 `computeReviewerStatus()` 与 `refreshDraftReviewerStatus()`，在 `draft.reviewerStatus`/`reviewerNotice` 输出实算可用性；③ P4：新增 `finalizeCancelledRound()`，在所有暂停/停止/异常退出路径结算 `roundUsage.durationMs` 并将未完成轮与任务置为 `cancelled`，进入暂停态前同步更新已耗时；④ P5：`NO_INDEPENDENT_REVIEWER` 改为独立暂停类型 `no_independent_reviewer`，`sanitizeAction` 置 `allowApprove: false`，`resolveAction` 拒绝 `approve`（`APPROVE_FORBIDDEN`）；⑤ P6：`bindFolder` 绑定时即调用 `checkProjectSensitiveFiles`（仅路径与类别，零内容读取），返回 `warning` 与 `folder.sensitiveFiles`/`sensitiveWarning` 并记日志；移出后起草/派发自动清除提示 |
| `project/test-runner.js` | P3 ②：明确测试配置指纹仅覆盖确认命令、`package.json` 的 `test`/`pre*`/`post*`（含递归引用脚本）、`RUNNER_CONFIG_FILES` 与全部 3 种依赖锁文件（`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`，不再命中第一个就 `break`）；测试用例文件（如 `test.js`）不纳入指纹，修改用例不暂停 |
| `skills/leader/SKILL.md` | P3 ①：明确写手无暂停机制，禁止要求写手在修改测试文件前暂停/询问用户；写手应直接完成含新增/修改测试用例在内的代码改动，测试文件内容变化不暂停、直接进入 diff 给独立复核与程序测试，仅测试脚本/runner 配置/锁文件变化由程序暂停确认 |
| `leader.html` | ① P2：确认卡 `#proj-reviewer-pill` 按 `reviewerStatus.available` 着色（`ok`/`bad`）并显示实算文案；不可用时 `#plan-issues` 派发前明示警告；② P5：`projectActionBanner` 识别 `no_independent_reviewer` 标题并隐藏「批准并继续」与「拒绝」按钮（仅留「停止计划」）；③ P6：绑定含敏感文件目录时立即在 `#status-hint`、琥珀色 `[含敏感文件]` 目录徽标和空状态说明中提示 |
| `test/project.js` | 新增 5 条 R6-E 回归测试（完整覆盖 P1、P2、P3、P4、P5、P6） |
| `test/integration.js` | 新增 1 条 R6-E Electron 端到端集成测试，真窗口验证 P1–P6（含 `process.env` 零 API key 条件下通过宿主注入走到 `completed` 且假 codex 进程环境零 key） |

---

## 三、P1–P6 逐项修复与回归验证说明

| # | 问题 | 修复落点 | 回归测试 |
|---|---|---|---|
| **P1** | `npm start` 下 `process.env` 无 DeepSeek/Kimi key，导致项目模式复核必报 `NO_INDEPENDENT_REVIEWER` | 主进程 `main.js` 通过 `getHostConfigMap: () => loadHostReviewerConfig()` 注入普通模式已加载的 DeepSeek/Kimi 配置；key 仅存于主进程闭包并仅用于 `deepseek.projectChat` / `kimi.projectChat` 的 HTTP `Authorization` 头，绝不写入 `process.env`、`draft`/`run`/日志/事件/报告/子进程；上游错误体同步做 `redactHostKeys` 脱敏 | `test/project.js`「R6-E 回归 P1」断言：① `process.env` 无 key 时通过宿主注入完整走到 `completed` 且 HTTP 请求带 `Bearer` 与 `deepseek-v4-pro`；② codex（read-only + workspace-write）子进程环境、真实测试子进程环境均无任何 API key 变量名与值；③ `leader.getState()`、全部 events、群聊消息、五段式 summary、`PROJECT.md` 及上游回显错误体均零 key；`test/integration.js` 同步真窗口验证 |
| **P2** | 确认卡复核徽标写死「DeepSeek Pro → Kimi」，不可用时派发前无明示 | `project/run.js` 用 `projectAvailabilityOf` 实算 `reviewerStatus`（双就绪 / 仅 DeepSeek / 仅 Kimi / 不可用）；`leader.html` 按实算结果着色（`ok`/`bad`）并在 `#plan-issues` 明示；`leader.js` 点「重新检查」自动刷新草稿；`main.js` `leader:dispatch` 在两家均不可用时弹出原生确认框明示 | `test/project.js`「R6-E 回归 P2」（无 key → 仅 Kimi → 双就绪实时刷新）；`test/integration.js` 验证无 key 标红 + `#plan-issues` 提示 + 派发二次确认取消拦截 + 注入后变绿 |
| **P3** | ① 负责人要求写手改 `test.js` 前暂停导致跳过新增测试；② 仅测试脚本/runner/锁文件变化才暂停 | ① `skills/leader/SKILL.md` 写明「写手无暂停机制，直接完成含新增测试在内的改动」；② `project/test-runner.js` 仅对 `package.json` 的 `test`/`pre*`/`post*`（含递归脚本）、`RUNNER_CONFIG_FILES` 与 3 种锁文件算指纹，修改/新增测试文件不暂停、进入 diff 给复核 | `test/project.js`「R6-E 回归 P3」验证 SKILL 文案、指纹正反例（`test.js`/`extra.test.js`/无关脚本不触发；`pretest`/`jest.config.js`/`package-lock.json` 触发）、端到端改 `math.js`+`test.js` 零暂停且 `test.js` 进 diff 给复核并 1 轮 `completed`；`test/integration.js` 同步验证 |
| **P4** | 暂停/停止路径 `durationMs=0ms` 且轮状态停留在 `executing` | `project/run.js` 暂停前更新 `roundUsage.durationMs`，并在所有暂停停止/取消/异常退出路径调用 `finalizeCancelledRound` 结算 `durationMs` 并将轮及未完成任务置 `cancelled` | `test/project.js`「R6-E 回归 P4 & P5」覆盖 `no_independent_reviewer`、`test_command_change`、`delete` 三类暂停停止，均断言 `round.status === 'cancelled'`、`usage.durationMs > 0`、汇总不含 `耗时=0ms`；`test/integration.js` 同步验证 |
| **P5** | `NO_INDEPENDENT_REVIEWER` 复用 `paid_call` 且显示「批准并继续」 | `project/run.js` 改用独立类型 `no_independent_reviewer`，`allowApprove: false`，`resolveAction` 拦截 `approve` 返回 `APPROVE_FORBIDDEN`；`leader.html` 隐藏批准/拒绝按钮仅留「停止计划」 | `test/project.js`「R6-E 回归 P4 & P5」断言类型、`allowApprove === false` 及后端拒绝 `approve`；`test/integration.js` 断言横幅标题及 `#action-approve-btn` `display: none` |
| **P6** | 绑定含 `.env` 目录时无提示 | `project/run.js` `bindFolder` 调用 `checkProjectSensitiveFiles`（只取路径与类别，不读内容）返回 `warning` 与 `folder.sensitiveWarning`；`leader.html` 绑定后即在 `#status-hint`、徽标 `[含敏感文件]` 和空状态提示；原理解/派发硬门禁保持不变，移出后自动清除提示 | `test/project.js`「R6-E 回归 P6」（带 `fs.readFileSync` 探针断言 `.env` 零读取、零内容泄漏、移出后清除提示）；`test/integration.js` 验证真窗口绑定即显示提示与 warn 徽标 |

---

## 四、未完成项

无。R6-E 全部 6 项问题均已修复并配回归测试，单测 91/91、集成 30/30 全绿，可供 R6-F 真机复测。
