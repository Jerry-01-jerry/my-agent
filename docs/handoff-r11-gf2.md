# R11-GF2 交接：把「老板看到的分工卡」和「真正批准的东西」钉死

## 起因

R11-GFR（`docs/review-r11-gf.md`）复核 R11-GF 时实测出五处「宿主说了算，但界面/证据/探活仍能改口径」的问题，这一行把它们修掉：

1. **P1 卡面不显示上限，等于上限不可审**：`deriveRoleSplitBudget` 按 `payload.tasks` 任务数实算 `estimatedCalls` / `maxCalls`（1 个任务 = 5 / 7，64 个任务 = 131 / 195），但两窗的分工卡只写「必需验收预留 2 次」，**任务数、预估调用、调用上限一个都不显示**；而且批准按钮回传的 IPC 里没有 `maxCalls`。老板看到的卡和宿主实际批下去的预算不是同一个东西 —— 伪造大量 `tasks` 抬上限，卡面上看不出来。
2. **P2-1 探活跨时区会误判 PID 复用**：`role-proc-time.js` 的 `psExecEnv` 只强制 `LC_ALL=C / LC_TIME=C / LANG=C`，没有 `TZ`。写入锁时进程跑在 UTC+8（`02:15:42`），探活进程若 `TZ=UTC`（`10:15:42`），同一个进程两次读到的启动时刻数字不同 → 判「PID 被复用」→ 回收**活锁**，直接续撤别的窗口正在跑的发布。旧锁里只存了裸数字（没标时区），谁也不知道那是哪个时区的数。
3. **P2-2 第二遍只扫实装清单**：`verifySelectedAdapters` 的点名循环之后，第二遍 `for (const toolId of Object.keys(installedMap))` —— 注册表里 `enabled: true`、但当前宿主**没实装**的适配器根本不在 `installedMap` 里，于是被整轮跳过，卡上却记着 `checkedAdapterIds` 全绿。
4. **P2-3 证据能用自己的步数盖掉宿主核定**：`verifyReleaseEvidence` 只在证据 `totalSteps` **不是整数**时才补 `plannedSteps`；`evaluateTestEvidence` 又是 `result.totalSteps` 优先。证据写 `totalSteps: 1` 就能把宿主核定的 2 步测试「核对通过」。
5. **P2-4 入口还在替渲染进程擦屁股**：`main.js` 把非数组 `tasks` 悄悄转成 `[]`（出一张 0 任务卡，而不是拒）；`acceptanceIds` 只校验「是数组」，`[1]`、`[true]`、`'   '` 都能进卡；`serialOrder` 不查重复任务；`stageDeltaCard` 接受渲染进程自己算的差额，跟宿主 C1 冻结复算毫无关系。

## 改了什么

只动本行允许的文件：`project/role-run.js`、`project/role-proc-time.js`、`project/role-admission.js`、`main.js`（只为 roleSplit IPC）、`index.html`、`leader.html`（只为分工卡预算显示）、`test/r11-role-run.js`、`test/integration.js`（只为卡面预算用例）、`docs/handoff-r11-gf2.md`。`project/role-integration.js`、`project/test-runner.js`、`project/run.js` 均未改动。

### 1. `project/role-proc-time.js` — ps 口径带时区标记（P2-1）

- **根因**：`psExecEnv` 不固定 `TZ`，`lstart=` 的输出是本机时区的文本；写入侧与探活侧时区不同 → 同一进程解析出两个不同的 UTC 毫秒数。而锁里只有裸数字，无法判断它是哪个时区算出来的。
- **修法**：
  - 新增 `PROC_START_TIME_ZONE = 'UTC'`；`psExecEnv(baseEnv)` 返回 `{ ...baseEnv, TZ: PROC_START_TIME_ZONE, LC_ALL: 'C', LC_TIME: 'C', LANG: 'C' }`，写入与探活走同一个 env 构造函数。
  - `readProcessStartTime(pid, { env, exec })` 返回**带时区标记的记录** `{ zone: 'UTC', epochMs }`（或 `null`）。`project/role-integration.js:1285` 的 `claimLock` 原样把返回值写进锁文件，因此锁里自然带上 `zone`，不用改 integration。
  - `normalizeRecordedStartTime(value)` 只认 `zone === 'UTC'` 且 `epochMs` 为安全整数的记录；裸数字 / 旧文本 / 任何未标时区的形状一律返回 `null`。
- **回归测试**（`test/r11-role-run.js`）：`P1-3/P2-1 锁探活按 TZ=UTC + LC_ALL=C 解析成带时区记录：切 TZ 不判死、垃圾/中文/en_GB/空输出/ps 报错一律 uncertain 不回收，真死进程才回收`，新增三段：切 `America/New_York` / `Asia/Shanghai` / `Europe/Berlin` 后 `epochMs` 不变且仍 `alive`；`psExecEnv` 即使调用方传 `TZ` 也强制 `UTC`；裸数字 / 旧文本 / 无 `zone` 的对象 → `uncertain` + `RECORDED_START_TIME_UNZONED`（保留锁）。
- **变异 M12（ps 不强制 TZ=UTC）**：把 `psExecEnv` 里的 `TZ: PROC_START_TIME_ZONE, ` 删掉 → 探针 M12 被攻破，用例失败。

### 2. `project/role-run.js` — 探活判定（P2-1）

- **根因**：`defaultProbeLockOwner` 直接拿 `normalizeRecordedStartTime` 的数值和 `readProcessStartTime` 的数值比，没检查两侧口径是否同源。
- **修法**：`recorded` 归一失败 → `uncertain` / `RECORDED_START_TIME_UNZONED`；`currentStart` 不可用 → `PROC_START_TIME_UNVERIFIABLE`；`currentStart.zone !== PROC_START_TIME_ZONE` → `PROC_START_TIME_ZONE_UNKNOWN`；只有两者都带 UTC 标记且数字确实不同才 `dead` / `PID_REUSED`（evidence 里同时留 zone 与两个数字）；相等 → `alive` 并回 `zone: 'UTC'`。任何不确定分支都不回收锁，保持 `RESUME_REQUIRED`。
- **交付措辞**：以上五种「读不到 / 未标时区 / 时区不明」一律写作「**保留锁，交老板处理**」，不写成「回收」或「迁移」。

### 3. `project/role-run.js` — 分工卡预算回传绑定（P1）

- **根因**：`approvePlan` 只重算并核对卡上三项预算，渲染进程不需要回传任何上限；卡面也不显示上限，老板无从核对。
- **修法**：
  - `ROLE_SPLIT_IPC_OPERATION_FIELDS.approvePlan` 增加 `maxCalls`（`propose` 不变，因此伪造预算字段依旧 `FORBIDDEN_PAYLOAD_FIELD`）。
  - `approvePlan` 在原有预算三项核对通过后，新增「回传上限」核对：`payload.maxCalls` 必须是安全整数，且**逐字等于**宿主复算的 `hostBudget.maxCalls`，否则 `BUDGET_MISMATCH` 拒批，detail 里同时给 `approvedMaxCalls` / `cardMaxCalls` / `hostMaxCalls`。
  - 批准卡增加 `approvalEcho: { maxCalls }`，宿主留档「老板点的那个数」，便于事后核对。
- **界面**（`index.html` / `leader.html`，只加预算显示这一块）：卡片操作行里新增 `#member-rolesplit-budget` / `#leader-rolesplit-budget`（`textContent` 纯文本、`white-space: pre-wrap`），有待批计划时写

  ```
  宿主复算：任务数 N ｜ 预估调用 E 次 ｜ 调用上限 M 次 ｜ 必需验收预留 R 次
  ```

  无待批计划时清空并 `display:none`；批准按钮的 IPC 载荷带上 `maxCalls: pPlan.budget?.maxCalls`（也就是卡面上那个 M）。
- **回归测试**：
  - 单测 `GF2 P1 分工卡预算按任务数实算并被批准回传绑定：1 任务→预估 5/上限 7，64 任务→预估 131/上限 195`（含缺 `maxCalls` → `BUDGET_MISMATCH`、`maxCalls + 1` → `BUDGET_MISMATCH`、`approvalEcho.maxCalls` 留档）。
  - 集成（真 Electron 双窗）`R11-G2` 用例新增 6b 段：1 任务卡与 64 任务卡各 propose → 两窗都渲染出「任务数 / 预估调用 / 调用上限 / 必需验收预留」四项 → **点界面上真实的批准按钮** → 断言 `approvedPlanCard.budget.maxCalls` 等于卡面正则抓出来的数字（7 / 195）、`approvalEcho.maxCalls` 同值、64 任务卡 `tasks.length === 64`。

### 4. `project/role-admission.js` — 校验范围并集（P2-2）

- **根因**：第二遍遍历 `Object.keys(installedMap)`，「注册表已启用但本机没实装」的适配器不在实装表里，因此永远不被检查。
- **修法**：第二遍改为

  ```js
  const checkedScope = new Set([
    ...Object.keys(reg.adapters).filter((id) => isPlainRecord(reg.adapters[id]) && reg.adapters[id].enabled !== false),
    ...Object.keys(installedMap),
    ...requiredToolIds,
  ]);
  for (const toolId of [...checkedScope].sort()) { ... }
  ```

  未实装 → `ADAPTER_NOT_INSTALLED`（「注册表已启用但当前宿主未实装适配器：X」）整轮关；`checkedAdapters` 同样取这个并集，卡上记的就是真实校验范围。
- **回归测试**：`GF2 P2-2 适配器校验范围=注册表已启用∪实装∪点名：注册有实装无整轮关，禁用项不追验`（注册了 `ghost-adapter` 但没实装 → 整轮 `ADAPTER_NOT_INSTALLED` 且 `toolId === 'ghost-adapter'`；`enabled: false` 的注册项不追验，`checkedAdapters` 恰好是三个正常适配器）。
- **变异 M9（只扫实装清单）**：把并集里注册表那一段换成 `...(false ? Object.keys(reg.adapters) : [])` → 探针 M9 被攻破。

### 5. `project/role-run.js` — 证据步数以宿主为准（P2-3）

- **根因**：`gateTests` 只在 `tests.totalSteps` 非整数时才补 `plannedSteps`，而 `evaluateTestEvidence` 又优先读 `result.totalSteps`，于是证据能自带步数覆盖宿主核定。
- **修法**：先算 `hostSteps`（`expectedSteps` 或 baseline 解析 + 获批追加）与 `evidenceClaimedSteps`；两者都为整数且不等 → 记 `evidenceStepsMismatch`；随后构造 `authoritativeTests = { ...tests, totalSteps: hostSteps }`（宿主核定存在时**无条件**覆盖），`evaluateTestEvidence` 与 `evaluateReleaseGate` 都吃这一份；不一致时额外补一条 `TESTS_PARTIAL`（detail 写明「证据自报 X 步，与宿主核定 Y 步不符，按宿主步数核对，禁止发布」）。`test-runner.js` 未改。
- **回归测试**：`GF2 P2-3 证据自报步数不得覆盖宿主核定：自报 1 步/多报 5 步都按宿主步数判 TESTS_PARTIAL`（自报 1 步拦、多报 5 步拦、宿主 1 步但执行 2 步拦、宿主 2 步且执行 2 步放行）。
- **变异 M10（证据步数覆盖宿主）**：同时关掉 `evidenceStepsMismatch` 判定并恢复「证据自带 totalSteps 优先」→ 探针 M10 被攻破。

### 6. `main.js` + `project/role-run.js` — 入口不再清洗形状（P2-4）

- **根因**：`main.js` 的 `roleSplit:propose` 用 `Array.isArray(payload.tasks) ? payload.tasks : []` 把非法形状洗成空清单；`approvePlan` 不透传 `maxCalls`；`stageDeltaCard` 的差额跟宿主 C1 复算毫无关系；`acceptanceIds` 只查「是数组」。
- **修法**：
  - `main.js`：`tasks: payload.tasks` 原样交控制器（非数组 → `INVALID_TASKS`，不再出 0 任务卡）；`approvePlan` 载荷补 `maxCalls: payload.maxCalls`。
  - `normalizeRoleSplitTasks`：`acceptanceIds` 逐项必须是非空字符串（`[1]`、`[true]` 一律 `INVALID_TASKS`），`trim` 后 `Set` 去重；`acceptanceId` 必须非空字符串并 `trim`（`'   '` 拒）。
  - `stageDeltaCard`：`serialOrder` 里同一任务出现两次 → `INVALID_DELTA`；新增 `normalizeDeltaRecompute(recompute)`，缺复算结果 → `MISSING_DELTA_RECOMPUTE`；复算值归一（路径归一排序去重、契约 trim 去重、`addedCalls` 非负整数、`serialOrder` 逐项 taskId）后与暂存差额**逐项**比对（路径 / 契约 / 新增调用），不一致 → `DELTA_MISMATCH`；排序表也要与复算排序一致。
- **回归测试**：
  - `GF2 P2-4 验收号只收非空字符串、数字/空白/重复一律归一或拒`。
  - `P2-3 tasks 与差额卡入卡前校验：类型/未知字段/重复 taskId/路径越界一律拒`（差额段新增：缺复算 → `MISSING_DELTA_RECOMPUTE`；差额 2 次 vs 复算 1 次 → `DELTA_MISMATCH`；`serialOrder` 重复任务 → `INVALID_DELTA`）。
  - 集成 `R11-G2` 的 `stageDeltaCard` 调用已按新口径补 `recompute`（`c.js` + 1 次调用），双窗发布链路继续 `applyCalls === 1`。
- **变异 M11（差额与复算不一致也收）**：把比对条件改成 `if (false && (...))` → 探针 M11 被攻破。

### 变异清单（`test/r11-role-run.js` 最后一条「架构必抓变异」用例，全部实跑）

| 变异 | 位置 | 探针 | 结果 |
|---|---|---|---|
| M1 白名单退化成放行 | role-run.js | 伪造预算字段 | 被抓 |
| M2/M3/M4/M5 R11-GF 五条 | role-run.js / role-admission.js | 对应探针 | 被抓 |
| M6 只验点名适配器 | role-admission.js | m6Probe | 被抓 |
| M7 解析失败判死 | role-run.js | m7Probe | 被抓 |
| M8 缺步数放行 | role-run.js | m8Probe | 被抓 |
| **M9 只扫实装清单** | role-admission.js | m9Probe | 被抓 |
| **M10 证据步数覆盖宿主** | role-run.js | m10Probe | 被抓 |
| **M11 差额与复算不一致也收** | role-run.js | m11Probe | 被抓 |
| **M12 ps 不强制 TZ=UTC** | role-proc-time.js | m12Probe | 被抓 |

真实实现自检同时断言 `m9Probe/m10Probe/m11Probe/m12Probe` 在**未变异**的实现上全部返回 `false`（拦得住）。

## 测试证据（串行跑，未跑任何 git 命令，未拦截任何测试）

```
$ node test/r11-role-run.js
24 passed, 0 failed

$ npm test            # node test/unit.js
778 passed, 0 failed        （基线 774 → 新增 4 条 GF2 用例）

$ env -u ELECTRON_RUN_AS_NODE npm run test:integration
46 passed, 0 failed, 7 skipped   （skipped 均为默认跳过的真实 CLI/API 用例，未改动）
  ok  R11-G2：按项目分工双窗端到端接线（默认关闭、IPC防伪造、改模式/切群失效、两窗并发只发布一次、锁定码不重试与指纹变更拒派）
```

## 留给 R11-GF2R 的核对点

1. 卡面四项数字与批准值一致：集成用例里是「点按钮」而不是直接调 IPC，复核时可在 DevTools 里读 `document.getElementById('leader-rolesplit-budget').textContent` 与 `approvedPlanCard.approvalEcho.maxCalls` 对照。
2. 旧锁行为：`PROC_START_TIME` 未标时区的锁一律 `uncertain` + `RECORDED_START_TIME_UNZONED`，锁保留在盘上，不自动回收、不自动迁移（真实老锁需要在老板确认后手工处理）。
3. `maxCalls` 回传是**必填**：任何不走新界面的旧调用方（直接调 `roleSplitApprovePlan` 且不带 `maxCalls`）都会拿到 `BUDGET_MISMATCH`，这是有意为之。
