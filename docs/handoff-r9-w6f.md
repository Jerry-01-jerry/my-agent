# R9-W6F 交付：修 R9-W6 真机暴露的三个小问题（O-2 / O-3 / O-5）

执行者：DSH · DeepSeek V4.1 Flash（标准模式 + High）
日期：2026-11-26
依赖：R9-W6（`docs/test-r9-w6.md`，AutoClaw 真机，Muse 11-26 22:12 验收）

## 起因

R9-W6 真机（运行 `prun-mwxlavh4-eb40be12`，写手 1 次真实调用，发布写入 2 / 删除 0，`math.js` 的 `multiply` 修好、`package.json` version → 1.0.1，宿主测试 exit 0）暴露三处「功能其实做成了，但用户看不见 / 点不动」的问题：

1. **O-2**：运行完成后点「撤销 Fake-IP 信任」没反应，信任文件只能手工删。真机报告定位到 `submitTunTrustAction` 被「草稿已清」的守卫拦下。
2. **O-3**：发布成功后 `roundRecord.diff` 投影的 `files` 是空数组，发布确认卡与轮次记录都显示「本轮无文件改动」，发布证据（改了什么文件）只能靠 `writtenCount` / 磁盘 / treeHash 旁证。
3. **O-5**：实验路径（Qoder 沙盒写手）下 PROJECT.md 托管段的「写手能力 / 写入拦截模式」两行仍是 Codex 文案（`permissions profile · 仅项目目录`、`不自查（仅主程序运行测试）`），与实际跑的写手不符。

三个问题都不是「没实现」，而是**状态源选错**：O-2 拿草稿当状态载体，O-3 拿事后重扫覆盖权威清单，O-5 拿 Codex 的 `writerSandbox` 渲染实验路径的托管段。

## 改了什么

### 1. `project/run.js`（O-2 撤销回执 / O-3 权威 diff / O-5 托管段渲染）

**O-3 根因**：发布块里 `roundRecord.diff` 先被置为 `buildUnifiedDiffFromFrozen` 的冻结 diff（发布器就是按它写的，权威），紧接着 `computeDiff(run.binding, roundRecord.snapshot)` 重扫真实目录，`if (postPubDiff.ok) roundRecord.diff = postPubDiff` **无条件覆盖**；更关键的是循环体末尾 `project/run.js:4302` 那处「计算真实 diff」的重算块对**已发布轮次**同样执行（qoder 分支的 `break` 只跳出任务循环，仍会走到这里），空投影（`files: []`、`summary: '本轮无文件改动。'`）被照单全收。于是轮次记录、PROJECT.md 的「改动文件数」、`sanitizeRun` 的 `changedFiles`、已发布事件的 DTO **同源一起变空**——这正是真机「PROJECT.md 显示 2 但 DTO files 为空」的观感来源（写 PROJECT.md 在覆盖之前，事件在覆盖之后）。

- 修法 a：新增纯函数 `resolvePublishedDiff({ frozenDiff, postPubDiff, publishedWrites, addedDependencies })`（`project/run.js:1197`）。规则：重扫文件数 ≥ 发布实际写入数才算可信、用它；否则（重扫空 / 残 / 失败）**保留冻结 diff 为权威**，并记录 `anomaly`（`POST_PUBLISH_RESCAN_EMPTY` / `..._INCOMPLETE:n/m` / `..._FAILED:*`）。
- 修法 b：发布块改用该函数（`project/run.js:3663`），写入 `roundRecord.diff`、`roundRecord.diffSource`（`frozen_authoritative` / `post_publish_rescan`）、`roundRecord.diffAnomaly`，异常时 `appendLog` 一条可追溯说明。
- 修法 c：循环末重算块加守卫（`project/run.js:4306`）：已发布且重扫为空投影而手上有冻结清单 → 不覆盖，只把 `diffSource` / `diffAnomaly` 补齐。
- 修法 d：新增 `describeDiffFileList(diff)`（`project/run.js:1185`），一行人类可读清单；发布审批确认卡 detail 增加 `待发布文件清单：…`（`project/run.js:3597`），让老板审批时看到的就是即将写入的文件，而不是事后猜。
- 修法 e：`sanitizeRun` 的每轮 DTO 增加 `diffSource` / `diffAnomaly`，UI 与验收可据此判断证据来源。
- 回归测试：`R9W6F-1`（集成，注入「发布后重扫返回空投影」断言 changedFiles / diffSummary / PROJECT.md「改动文件数：1」/ 已发布事件 DTO 都带 `math.js`）、`R9W6F-3`（`describeDiffFileList` 投影与审批卡接线）。

**O-5 根因**：`renderProjectMdManagedSection` 只读 `draft.writerSandbox`（Codex 侧的 permissions profile 状态），且各调用点传给它的 draft 字面量里没有 `experimentalQoderSandbox` / `qoderSandbox`，所以实验路径（Qoder 沙盒写手）也渲染成 Codex 文案。

- 修法 a：`renderProjectMdManagedSection` 增加 `qoderExp` 判定（`draft.experimentalQoderSandbox || run.experimentalQoderSandbox`），实验路径「写入拦截模式」→ `事后快照拦截｜Qoder 沙盒写手（实验）：<sandboxSummary>`、「写手能力」→ `Qoder 沙盒写手｜沙盒：<sandboxSummary>｜网络：<networkSummary>｜TUN：<statusText>`；**Codex 路径的两行文案逐字未动**（`project/run.js:1235` 起）。
- 修法 b：新增 `projectMdDraftView(run)`（`project/run.js:1219`），把「运行视角草稿」收成一个函数（含 `experimentalQoderSandbox` / `qoderSandbox`），三处 `renderProjectMdManagedSection({ draft: {…字面量…}, run })` 调用点改为 `renderProjectMdManagedSection({ draft: projectMdDraftView(run), run })`。
- 修法 c：`dispatchProject` 创建 run 时补 `draftSnapshot` 字段并在构造后赋值 `run.draftSnapshot = projectMdDraftView(run)`（`project/run.js:3001` / `:3024`）。此前 `run.draftSnapshot` 从未赋值，三处 `renderProjectMdManagedSection({ draft: run.draftSnapshot, run })` 传的是 `undefined`（两处被 try/catch 掩盖，一处裸调用）。
- 回归测试：`R9W6F-2`（单元：Codex 文案不变 + 实验路径出现 `Qoder 沙盒` / `qoder-product.sb` / 域代理摘要且不含 `permissions profile`、`不自查（仅主程序运行测试）`）、`R9W6F-1` 里追加的「真机实验路径写出来的 PROJECT.md 必须含 `Qoder 沙盒`」。

**O-2 根因**：撤销信任不生效有两层。① 主进程侧 `pm.revokeTunTrust()` 本身不依赖草稿（`main.js:1497` 的 TUN 分支也没有草稿守卫），但它只回 `{ ok, qoderSandbox, draft }`，**没有「信任文件是否真被删掉」的回执**，界面无法确认；② 渲染进程侧 `submitTunTrustAction` 成功时只 `if (res.draft) projectState.draft = res.draft`，**从不应用 `res.qoderSandbox`、也不重渲染**；而 Qoder/TUN 面板当时渲染在 `#project-confirm-card` 内部、只在「草稿态」分支渲染，运行结束（`projRun` 分支）那张卡片直接 `display='none'` —— 面板连同撤销按钮一起不可达，DOM 永远停留旧值（按钮还显示着「撤销」）。所谓「被草稿守卫拦下」的观感，就是「草稿派发后状态无处落地 + 面板不再渲染」。

- 修法 a：`revokeTunTrust` 增加回执（`project/run.js:2803`）：`trustFileRemoved`（读 `qw.tunTrustStore.filePath` 是否还在，退化为 `store.load()` 判定）、`trustFilePath`、`trustCleared`（刷新后 `qoderSandbox.tun.trustFakeIp === false`）、`draftDependent: false`；撤销仍走 `refreshQoderSandboxStatus()` 以便面板拿到最新 TUN 状态。
- 修法 b：`leader.html` 把 `#proj-qoder-sandbox-panel` 整块**移出** `#project-confirm-card`（`leader.html:337`），草稿态与运行态共用同一块 DOM。
- 修法 c：新增 `renderQoderSandboxPanel(qoderSandbox, { experimental, busy })`（`leader.html:880`），状态源改为 `getState().qoderSandbox` / 回执里的 `qoderSandbox`；草稿分支（`leader.html:1215`）与运行分支（`leader.html:1070`）都调用它，运行中/结束后撤销与重检按钮始终可点；非项目模式与空态显式隐藏。
- 修法 d：`loadSnapshot` 保留项目级 `qoderSandbox` / `experimentalQoderSandbox`（`leader.html:1644`），刷新窗口后运行态也能渲染面板。
- 修法 e：`submitTunTrustAction` 应用 `res.qoderSandbox`、按 `res.trustFileRemoved` 文案区分「已撤销并清除 0600 记录」、结束后 `renderPlanPanel()` 重渲染（`leader.html:1898`）；授信仍必须经主进程 `showNativeConfirm` 原生确认（`main.js:1527`，未改逻辑）。
- 修法 f：`renderProjectRounds` 直接列出「改动文件（N）：path（M，+a/-r）…」并在有异常时标 `diff 来源`，与确认卡 / PROJECT.md 同一投影（`leader.html:781`）。
- 回归测试：`R9W6F-4`（行为：草稿已派发后 `grantTunTrust({confirm:'yes'})` 必须拒绝且不落盘、`{confirm:true}` 落 0600、`revokeTunTrust` 必须 `ok` + `trustFileRemoved===true` + 文件消失 + 回执与 `getState().qoderSandbox.tun.trustFakeIp===false`）、`R9W6F-5`（静态接线：`renderQoderSandboxPanel` 存在且运行分支调用、`submitTunTrustAction` 不读 `pDraft`、应用 `res.qoderSandbox`、`loadSnapshot` 保留字段）。

### 2. `test/r9-w6f.js`（新增，547 行）

自带脚手架（复制 `test/r9-wiring.js:1-206` 的 fake home / fake CLI / fake launcher / fake network / leader+reviewer mock），零真实模型调用、零外网。**关键点**：在 `require('../project/run')` **之前** patch `project/snapshot` 的 `computeDiff`（`armEmptyRescanDiff` 钩子），精确复现真机「发布写入真实目录后重扫返回空投影」——先在红灯下确认 `changedFiles` 为 `[]`（失败信息：`发布成功后轮次记录绝不能显示空改动文件列表，实际：[]`），再改代码转绿。可独立跑：`node test/r9-w6f.js`。

### 3. `test/unit.js`（只加一行）

`await require('./r9-w6f').runR9W6fTests(test);`（追加在 `r9-ui3` 之后）。

### 4. `leader.html`

见上 O-2 修法 b/c/d/e/f 与 O-3 修法 f。未改 main.js：TUN IPC 已把 `pm.revokeTunTrust()` 的结果原样返回，新回执字段自动透传渲染进程。

## 测试结果

- `node test/r9-w6f.js` → **5 passed, 0 failed**（修前 0 passed, 5 failed）
- `npm test` → **378 passed, 0 failed**（基线 373，新增 5）
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration` → **42 passed, 0 failed, 7 skipped**（与基线一致；R9-W4 集成里的 TUN 授权/撤销 IPC 与确认卡横幅仍全绿）

## 备注（供 Muse 验收）

- 未触碰 `workers/qoder-writer.js`、`workers/sandbox/*`、`scripts/sandbox/*`、`project/candidate-gate.js`、`acp.js`（R9-P6 占用）。`trustFileRemoved` 是通过 writer 已暴露的 `tunTrustStore.filePath` 读的，不需要改 qoder-writer。
- O-3 的 `diffSource` / `diffAnomaly` 只新增字段，不改变既有字段语义；`findLastUndoableRound`（要求 `diff.files.length > 0`）在真机场景下现在才真正可用。
- 顺手修掉一个潜伏空引用：`run.draftSnapshot` 此前从未赋值，三处 `renderProjectMdManagedSection({ draft: run.draftSnapshot })` 传 `undefined`（`project/run.js:4184` 那处是裸调用），现在统一由 `projectMdDraftView(run)` 提供。
- 真机复验建议：开实验开关跑一轮 → 发布后看轮次记录「改动文件（N）…」与 PROJECT.md「改动文件数」是否一致；运行结束后点「撤销 Fake-IP 信任」应立即消失并提示已清除 0600 记录；PROJECT.md 托管段两行应为 `Qoder 沙盒写手`。
