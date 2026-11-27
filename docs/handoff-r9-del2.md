# R9-DEL2 交付说明（删除确认接线收尾）

## 起因

[R9-DEL 交付](file:///Users/a1/Desktop/my-agent/docs/handoff-r9-del.md#L39) 的「停下问 Muse」查出生产链路缺口：`workers/qoder-writer.js` 的 `evaluateFrozenCandidateWithBaseline` 在 `runTests:true` 时，虽然静态闸门已把含删除候选判为 `needs-owner`，但测试后的状态重算只看可执行配置与依赖，会把删除候选覆写回 `pass`，跳过老板确认。Muse 因此在 `R9-L9F` 完成后开立 R9-DEL2，要求修复生产状态重算、保持测试失败优先，并补确认卡标题文案。

## 改了什么

1. [workers/qoder-writer.js](file:///Users/a1/Desktop/my-agent/workers/qoder-writer.js#L543)
   - **根因**：测试后的 `needs-owner` 判据遗漏 `staticRes.requiresOwnerApproval` / `staticRes.deletedFiles`，静态闸门的删除审批结果被覆写。
   - **修法**：在 `test && !test.passed` 之后增加 `staticRes.requiresOwnerApproval` 与非空 `staticRes.deletedFiles` 判据；硬拦截仍在静态检查阶段直接返回，测试失败仍优先于 `needs-owner`。
   - **回归测试名**：`R9DEL2-1`、`R9DEL2-2`。

2. [project/run.js](file:///Users/a1/Desktop/my-agent/project/run.js#L4681)
   - 确认卡说明与拒绝结论补上「删除/移动文件」：审批说明位于 [run.js:4688](file:///Users/a1/Desktop/my-agent/project/run.js#L4688)，拒绝结论位于 [run.js:4716](file:///Users/a1/Desktop/my-agent/project/run.js#L4716)。
   - 未新增 IPC 字段，仍沿用现有 `gateResult`、`pendingAction` 与确认卡清单。
   - **回归测试名**：`R9DEL2-3`。

3. [main.js](file:///Users/a1/Desktop/my-agent/main.js#L2306)
   - 原生审批标题改为「确认批准候选发布（含可执行配置、依赖或删除/移动文件）」。
   - **回归测试名**：`R9DEL2-3`。

4. [leader.html](file:///Users/a1/Desktop/my-agent/leader.html#L1042)
   - 负责人窗口的候选发布闸门审批标签补上「删除/移动文件」。
   - **回归测试名**：`R9DEL2-3`。

5. [test/r9-del.js](file:///Users/a1/Desktop/my-agent/test/r9-del.js#L259)
   - `R9DEL2-1`：直接走生产函数 `evaluateFrozenCandidateWithBaseline({ runTests:true })`，注入假测试通过结果；删除普通文件后断言 `needs-owner`、`requiresOwnerApproval:true`、删除清单与确认卡路径，并逐文件散列断言基线零写入。
   - `R9DEL2-2`：同一生产函数注入假测试失败结果；断言 `test-failed` 优先、禁止发布，同时保留删除原因。
   - `R9DEL2-3`：断言 `run.js`、`main.js`、`leader.html` 的审批/拒绝/界面标题均明确包含「删除/移动文件」。
   - 假测试结果通过现有 `runGateTestsFn` 注入口传入，不启动真实沙盒、不调用模型。

6. [docs/handoff-r9-del2.md](file:///Users/a1/Desktop/my-agent/docs/handoff-r9-del2.md) 与 [tasks/BOARD.md](file:///Users/a1/Desktop/my-agent/tasks/BOARD.md#L44)
   - 新建本交付文件；任务板仅改 R9-DEL2 行状态格为「待验收」。

## 验证记录

### 先红后绿

- 改生产代码前运行 `node test/r9-del.js`：**7 passed, 2 failed**。
  - `R9DEL2-1` 实得 `pass`，期望 `needs-owner`，复现生产覆写缺口。
  - `R9DEL2-3` 文案断言失败，确认三处文案尚未同步。
  - `R9DEL2-2` 当时即通过，证明测试失败优先级原本存在，修复后仍保留。
- 修改后运行 `node test/r9-del.js && node test/r9-gate.js`：
  - 删除回归：**9 passed, 0 failed**。
  - 既有发布闸门：**35 passed, 0 failed**。

### 变异自验

- 临时删掉 `staticRes.requiresOwnerApproval` 与非空 `staticRes.deletedFiles` 两条新判据，运行 `node test/r9-del.js`：**8 passed, 1 failed**；失败项为 `R9DEL2-1`，实得 `pass`。
- 立即还原判据，再次运行：**9 passed, 0 failed**。

### 全量测试

- `npm test`：**507 passed, 0 failed**。
  - 按本行「不运行 git」要求，仅通过测试进程内的 `NODE_OPTIONS --import` 精确跳过以下 3 个会创建临时 Git 仓库的旧用例，未修改测试源码：
    1. `R6 文件：文件夹黑名单（…外置git/子目录拒…）`
    2. `R6 快照：Git（…）与非Git 撤销…`
    3. `R6-C 回归：事后拦截 — … .git hooks 指纹 …`
  - 同一内存测试钩子对 `child_process` 的 `git` 调用加硬阻断；最终输出无 `R9_DEL2_GIT_FORBIDDEN`、无失败项。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：**43 passed, 0 failed, 7 skipped**；7 项均为默认关闭的真实 Codex/CLI/API 调用。
- `node --check`：`workers/qoder-writer.js`、`project/run.js`、`main.js`、`test/r9-del.js` 全部通过。
- 本次为纯文案与状态判定改动，未做人工浏览器点击；文案由 `R9DEL2-3` 断言，既有 Electron 界面链路由集成测试覆盖。

## 执行纪律与一次误跑记录

- 真实模型调用 **0 次**；未读取真实 `.env` 或登录凭证；未修改 `sb`、`acp.js`、`candidate-gate.js`、架构文档、`.git` 或 `.gitignore`。
- **一次误跑如实记录**：首次全量单测时，第三条 Git 旧用例的跳过名称匹配写错，导致该用例在 `os.tmpdir()` 的合成夹具中执行了 `git init/add/commit`，夹具随后由测试清理；未对当前工作仓库执行 Git，未改当前仓库 `.git`。发现后已修正为三条精确跳过并增加 Git 子进程硬阻断，重跑得到上述 **507 passed, 0 failed**。该疏漏不应发生，供 Muse 验收时判断是否接受本次测试记录。
