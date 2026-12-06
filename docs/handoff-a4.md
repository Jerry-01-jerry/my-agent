# A4 成员履历 + 选人参考

## 起因

第十三阶段 A4 要求为负责人提供独立的成员履历与选人参考模块：程序自动记录每家（`memberId × model × role`）在每块活（`blockType`）上的结果、轮数、花费和四类失败归因；负责人选人时提供「自家履历」与「本地排名 JSON」两列参考，并在自家履历跑满约 5 次后优先于外部排名；且严禁做成用户可见的表现榜。为加快进度，Muse 将本行从线 A 拆出并行实现：本行只新建 `project/member-history.js` 与专项测试，不修改 `project/run.js`，把精确调用点写入本交付，供线 A 在 A3 完成后直接接入。

## 改了什么

- **`project/member-history.js`**（新建）：
  - **成员履历自动记录与持久化（`openMemberHistoryStore` / `recordBlockOutcome` / `recordFromRunOutcome`）**：
    - 持久化到 `<dataDir>/member-history.json`（或显式 `filePath`），采用 `0o700` 目录 + `0o600` 临时文件原子替换写入，落盘文本自动走 `CREDENTIAL_SIGNATURES` 脱敏，绝不读取 `.env` 或登录凭证文件。
    - 同时维护永久聚合表 `aggregates`（按 `memberId::model::role::blockType` 汇总样本数、通过率、平均/最小/最大轮数、CNY 与原生计费单位花费、四类失败归因计数、假绿数、复核问题均值）与有界环形原始记录 `records`（默认上限 `2000` 条），损坏时读不崩溃并标 `storeHealth.corrupted: true`、下次写入自动恢复。
    - 结果枚举为 `pass` / `fail` / `cancelled`（取消记入 `cancelledCount`，不拉低通过率）；块类通过 `inferBlockType` 自动归类常见块（`code`、`ui`、`copy`、`data`、`ppt`、`report`、`review`、`test`、`general`）并保留任意自定义块名，不硬锁固定种类表。
  - **四类失败归因（`FAILURE_CATEGORIES` / `normalizeFailureCategory` / `classifyFailureAttribution`）**：
    - 与 `project/role-recovery.js` 保持同一四类枚举：`rate_limit`（限频）、`environment`（环境坏）、`task_too_large`（活太大）、`weak_capability`（成员不行）。
    - 支持显式英文键、中文标签、`role-recovery.js` 的 `attribution.category`，以及按宿主观察事实（HTTP 429/冷却、启动/连接故障、上下文/输出超限、测试失败/复核不通过/假绿）自动推断；无法可靠归因时留空（计入 `unattributed`），绝不编造归因。
  - **本地排名 JSON 只读载入（`loadLocalRankings` / `parseLocalRankings` / `lookupLocalRanking`）**：
    - 默认读取 `<dataDir>/local-model-rankings.json`（或传入 `rankingPath` / `rankingData`），纯本地 `fs.readFileSync + JSON.parse`，绝不发起联网请求；校验普通文件（拒符号链接/目录）与 2MB 体积上限，对备注/来源名做控制字符与凭证脱敏清洗；文件不存在或损坏时安全降级、不阻塞选人。
    - 兼容数组、`{ rankings }`、`{ entries }`、`{ models }` 及 `memberId:model` 对象映射格式，支持按块分项 `scoresByBlock` / `ranksByBlock` / `byBlock` 匹配及公开榜单常见的纯 `model` 匹配。
  - **双列选人参考与 5 次优先阈值（`buildSelectionReference` / `formatSelectionReference`）**：
    - 明确标记 `audience: 'leader_internal'`、`userVisibleLeaderboard: false`、`advisoryOnly: true`，只给负责人内部选人用，不做用户可见榜。
    - 产出 `columns: ['ownHistory', 'localRanking']` 双列；`OWN_HISTORY_PRIORITY_THRESHOLD = 5`（支持 `minOwnSamples` 覆盖）：
      - 样本 `< 5` 时：有本地排名则以 `local_ranking` 为主（早期 1–4 次自家履历轻量混合参考）；
      - 样本 `≥ 5` 时：`ownHistory.sufficient = true`、`prioritySource = 'own_history'`，排序完全以自家履历为准，外部本地排名不再覆盖自家表现（同时仍并排展示本地排名列）；四类失败归因采用差异化扣分（`weak_capability` 最重、`environment`/`task_too_large` 较轻），且证明表现差的成员（如 5 次仅 1 过）不会因达到 5 次而压过未测但本地排名优秀的候选。
    - `formatSelectionReference` 输出带 UTF-8 字节预算截断的负责人提示词摘要块，并排呈现「自家履历列」「本地排名列」「参考口径」。
- **`test/a4-member-history.js`**（新建）：
  - 含 `require.main` 直跑入口，开头加载 `test/_isolate-env.js`，覆盖 11 项回归测试（持久化复读、四类归因与边界、块类推断、多单位花费与 null 边界、5 次前后优先级切换、归因差异化权重、多种本地排名 JSON 格式与坏文件/软链/超大文件拦截、环形上限与损坏自愈、纯 model 匹配与不可用成员过滤、落盘脱敏与 0600 权限）。
- **`tasks/BOARD.md`**：仅将 A4 行状态更新为 `完成`（S4 审查行覆盖 A3 与 A4，待 A3 完成接线后再由线 A 改 `可审`）。

## 供线 A（A3 后）接入 `project/run.js` 的调用点

以下均为 `project/run.js` 现行行号（本行未改 `project/run.js`）：

1. **顶部引入**（紧接 `project/run.js:54`）：
   ```js
   const { openMemberHistoryStore, recordFromRunOutcome } = require('./member-history');
   ```

2. **延迟打开存储实例**（紧接 `getTrackRecordStore()`，`project/run.js:2855-2861`）：
   ```js
   let memberHistoryStore = null;
   function getMemberHistoryStore() {
     if (!autonomyEventsV2 || !autonomyDataDir) return null;
     if (!memberHistoryStore) {
       memberHistoryStore = openMemberHistoryStore({ dataDir: ensureAutonomyDataRoot(), now: questionNow });
     }
     return memberHistoryStore;
   }
   ```

3. **写入每块活履历**（两处接入即可覆盖旧单任务链与 AP 多线功能链）：
   - 在 `recordMemberTrackRecord(outcome)`（`project/run.js:2984-2988`）追加一行转发：
     ```js
     const mh = getMemberHistoryStore();
     if (mh) recordFromRunOutcome(mh, outcome);
     ```
   - 在 `executeProjectFeatures(run)` 的 `write` / `review` 回调或 `executeFeaturePlan` 结算后（`project/run.js:8564-8581`），按每项任务记录结果、尝试轮数（`task.attempts`）、花费（`run.autonomyBudgetLedger?.getSnapshot().spendTotalsByUnit`）与失败归因：
     ```js
     const mh = getMemberHistoryStore();
     if (mh) {
       recordFromRunOutcome(mh, {
         memberId: task.providerId, model: task.actualModel || task.model, role: 'writer',
         task, outcome: task.status === 'succeeded' ? 'pass' : 'fail', rounds: task.attempts,
         spendTotalsByUnit: run.featureEvidence?.spend,
         reviewPassed: rd?.reviewResult?.verdict === 'pass',
         reviewIssueCount: rd?.reviewResult?.findings?.length ?? null,
         runId: run.runId, spaceId: memberSpaceId,
       });
     }
     ```

4. **负责人选人提示词注入双参考列**（紧接 `refSummaryBlock`，`project/run.js:4987-5001`）：
   ```js
   const memberHistoryRefBlock = autonomyEventsV2 && includeReferenceSummary && getMemberHistoryStore()
     ? getMemberHistoryStore().formatSelectionReference({
         candidates: readyWorkers.map((w) => ({ memberId: w.id, model: w.model, label: w.label, ready: true })),
         role: 'writer',
       })
     : '';
   ```
   并将 `...(memberHistoryRefBlock ? ['', memberHistoryRefBlock] : [])` 追加到 `fullSystem` 数组末尾。

## 本地排名 JSON 放置说明

公开排行榜（如 SWE-bench / LiveBench / Aider 等公开仓库，注意核对仓库 LICENSE）下载或整理为 JSON 后，放到 `<autonomyDataDir>/local-model-rankings.json`（或通过 `openMemberHistoryStore({ rankingPath })` / `buildSelectionReference({ rankingPath })` 指定路径）即可生效，示例：

```json
{
  "schemaVersion": 1,
  "source": "swe-bench-verified",
  "updatedAt": "2026-12-01",
  "license": "MIT",
  "rankings": [
    {
      "model": "deepseek-v4-pro",
      "rank": 3,
      "score": 78.4,
      "scoresByBlock": { "code": 82.1, "ui": 71.0 }
    }
  ]
}
```

## 验证证据

- Node 版本：`v24.22.1`
- 专项测试（`node test/a4-member-history.js`）：**11 passed, 0 failed**
- 全量单元测试（`npm test`）：**933 passed, 0 failed**
- 全量集成测试（`npm run test:integration`，串行执行）：**47 passed, 0 failed, 7 skipped**

## 遗留

- 无功能缺陷。`project/run.js` 接线按看板分工留给线 A 在 A3 完成后按上方调用点接入，接入并完成 A3 后再将审查行 S4 改为 `可审`。
