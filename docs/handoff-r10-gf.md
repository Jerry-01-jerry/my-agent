# R10-GF 交付

## 起因

R10-GR 复核发现，切换协作模式后，显式传入已批准卡仍能调用付费负责人。复核同时发现免费讨论上限随模式切换重置、讨论失败占用次数、普通运行收尾未应用负责人变更，以及闲聊选付费负责人时提示不足。以下五条回归先在原实现上复现，再验证修复。

## 改了什么

| 文件 | 根因 → 修法 → 回归测试 |
| --- | --- |
| `project/leader-budget.js`、`project/run.js` | P2-1：审批存储原先只校验绑定代次和截止时间。审批存储现在从宿主记录批准时的 `modeRevision`，每次取回授权时将它与当前版本比较，不一致返回 `STALE_REVISION`。待批卡和独立确认卡仍在各自的宿主批准入口核验卡上版本。回归「R10-GF ① 旧已批卡的 ID 和回执在切模式后禁止讨论与起草」。 |
| `project/run.js` | P3-1：内存映射和磁盘账本 ID 均带模式版本，切换会分配另一份上限。两者现在统一按群内 `bindingEpoch` 查账，切模式和切回原模式沿用同一账本。回归「R10-GF ② 切模式继续沿用同一免费讨论额度」。 |
| `project/leader-budget.js`、`project/run.js`、`leader.js` | P3-2：讨论调用失败也走结算并计一次。供应商解析不可用时在预留前退出。已预留的免费或订阅讨论失败时，宿主在账本锁内释放该预留。条件限定为讨论起草、非运行 v2 账本和宿主定价为非付费的记录。已尝试发出的付费调用仍结算，已知用量照记，发送或计费结果未知时保留次数和预留上界。回归「R10-GF ③ 免费讨论失败归还额度，已发付费失败照常记账」。 |
| `project/spaces.js`、`leader.js` | P3-3：普通运行收尾发出 `run-end`，群绑定只监听 `project-run-end`。选择在普通运行收尾提升本次运行匹配的 `pending`，并同步持久化绑定与负责人运行时。这样本次运行始终用拉起时选定的负责人，下一次运行才使用新绑定。普通派工预检取消或拒绝也发收尾事件。回归「R10-GF ④ 普通运行结束时激活并持久化下一任负责人」。 |
| `leader.js` | P3-4：闲聊没有付费确认入口，预算拒绝文案只提示缺确认卡。闲聊讨论在调用前用宿主定价识别手选付费负责人，明确返回「闲聊不支持付费负责人，请换免费/订阅负责人或进项目群」，并关闭本路径的调用失败自动回退。回归「R10-GF ⑤ 闲聊明确拒绝付费负责人，自动选择零付费调用」。 |
| `test/r10-group.js`、`tasks/BOARD.md` | 增补上列五条回归，继续使用现有专项测试入口。更新 R10-GF 本行状态为「待验收」。 |

## 起草授权调用点

| 调用位置 | 当前版本来源与结论 |
| --- | --- |
| `project/run.js:5022` 自动复用当前活跃已批卡 | 从成员派发器取得当前版本，先清理失效的活跃卡，再把当前版本传入存储。 |
| `project/run.js:5070` 显式带卡讨论 | 解析就绪成员后读取当前版本，ID 与回执均经存储校验。收到 `STALE_REVISION` 即退出，模型调用数为零。 |
| `project/run.js:5212` 显式带卡起草 | 读取当前版本并请求存储校验，发生版本冲突时先返回 `STALE_REVISION`。当前版本卡仍受独立模式的起草限制。 |
| `project/run.js:6202` 确认独立候选 | 使用本次确认读取的当前版本，同时比对独立草稿、调用方期望版本和已批准记录；通过后才占用运行槽。 |
| `project/run.js:7154` 派发普通项目草稿 | 通过派发预检后重新读当前版本，再解引用草稿的批准回执；通过后才开运行账本。 |
| `leader.js:1176` 无项目绑定的普通派工 | 普通派工没有项目协作模式，批准与取回均使用默认版本 0。已有宿主批准入口依旧可用。 |

免费讨论重启清零按看板记录为已知残留，本轮验收覆盖单进程内的模式切换。账本文件名改为只含绑定代次，历史按模式分账的数据未迁移。R10-GR 观察 1、2 未改，生产群的 `autonomyEventsV2` 默认关闭。

## 验证

```text
node -r ./test/_isolate-env.js test/r10-group.js  # 修复前 6 passed, 5 failed
node -r ./test/_isolate-env.js test/r10-group.js  # 修复后 11 passed, 0 failed
node -r ./test/_isolate-env.js test/r10-budget.js # 17 passed, 0 failed
```

修复前五个新增用例分别观测到 8 次旧卡付费调用、切模式后免费讨论成功、免费失败后重试被额度拦截、普通运行结束仍为 `auto`、以及闲聊只显示通用的付费授权错误。

```text
npm run test:integration
44 passed, 0 failed, 7 skipped

npm test
608 passed, 0 failed
```

两条全量命令以原脚本串行运行，均以 0 退出。单测基线 603 项加本行 5 项，集成保留原有 7 项外部条件跳过。首次并行运行时，两套测试共用的桌面夹具被清理，读文件集成用例报 `NOT_FOUND`。改为串行后通过。

读取任务行前误执行了一次只读 `git status --short`。读取后未再直接调用 Git 命令，全量单测保留临时仓库用例。

## 进程内变异

每条变异只修改本测试进程载入的源码，运行对应单条回归。命令和完整输出如下。

```sh
for mutation in M1 M2 M3 M4 M5; do
  R10_GF_MUTATION="$mutation" node -r ./test/_isolate-env.js - <<'NODE'
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const mutations = {
  M1: ['①', 'project/leader-budget.js',
    'if (entry.modeRevision !== modeRevision) {', 'if (false) {'],
  M2: ['②', 'project/run.js',
    'function getOrCreateDiscussionLedger(bindingEpoch, maxCalls = defaultDiscussionMaxCalls) {',
    'function getOrCreateDiscussionLedger(bindingEpoch, maxCalls = defaultDiscussionMaxCalls) {\n' +
    '    bindingEpoch += memberDispatch.getModeState().modeRevision;'],
  M3: ['③', 'project/leader-budget.js',
    'const releaseFailedDiscussion = failedDiscussion && !recordV2',
    'const releaseFailedDiscussion = false && !recordV2'],
  M4: ['④', 'project/spaces.js',
    "if (ev?.type === 'project-run-end' || ev?.type === 'run-end') {",
    "if (ev?.type === 'project-run-end') {"],
  M5: ['⑤', 'leader.js',
    '闲聊不支持付费负责人，请换免费/订阅负责人或进项目群',
    '未经确认卡授权的付费模型禁止调用。'],
};
const id = process.env.R10_GF_MUTATION;
const [caseId, file, from, to] = mutations[id];
const originalCompile = Module.prototype._compile;
let patched = false;
Module.prototype._compile = function (source, filename) {
  if (filename === path.resolve(file)) {
    assert.equal(source.split(from).length, 2);
    source = source.replace(from, to);
    patched = true;
  }
  return originalCompile.call(this, source, filename);
};
const { runR10GroupTests } = require('./test/r10-group');
(async () => {
  let passed = 0;
  let failed = 0;
  await runR10GroupTests(async (name, fn) => {
    if (!name.startsWith('R10-GF ' + caseId)) return;
    try {
      await fn();
      passed++;
      console.log(id, 'PASS', name);
    } catch (error) {
      failed++;
      console.error(id, 'FAIL', name);
      console.error(error.message);
    }
  });
  assert.equal(patched, true);
  assert.equal(passed + failed, 1);
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})().catch(error => {
  console.error(error);
  process.exitCode = 2;
});
NODE
  result=$?
  printf '%s exit %s\n' "$mutation" "$result"
  if [ "$result" -ne 1 ]; then exit 1; fi
done
```

```text
M1 FAIL R10-GF ① 旧已批卡的 ID 和回执在切模式后禁止讨论与起草
旧卡必须零付费调用

8 !== 0

0 passed, 1 failed
M1 exit 1
M2 FAIL R10-GF ② 切模式继续沿用同一免费讨论额度
Expected values to be strictly equal:
+ actual - expected

+ undefined
- 'CALL_BUDGET_EXCEEDED'

0 passed, 1 failed
M2 exit 1
M3 FAIL R10-GF ③ 免费讨论失败归还额度，已发付费失败照常记账
调用失败
+ actual - expected

+ 'CALL_BUDGET_EXCEEDED'
- 'HTTP_ERROR'

0 passed, 1 failed
M3 exit 1
M4 FAIL R10-GF ④ 普通运行结束时激活并持久化下一任负责人
Expected values to be strictly equal:

'auto' !== 'deepseek'

0 passed, 1 failed
M4 exit 1
M5 FAIL R10-GF ⑤ 闲聊明确拒绝付费负责人，自动选择零付费调用
Expected values to be strictly equal:
+ actual - expected

+ '未经确认卡授权的付费模型禁止调用。'
- '闲聊不支持付费负责人，请换免费/订阅负责人或进项目群'

0 passed, 1 failed
M5 exit 1
```

## SHA-256

| 文件 | SHA-256 |
| --- | --- |
| `project/leader-budget.js` | `0849ae8252c8af396c94cdd1e661529103acf2a961fece45027d6a9e5cd5138b` |
| `project/run.js` | `c50d27cb5f57cbfa7c5739334511ccdbf69589ea1c605fe29b097cfe5074b366` |
| `project/spaces.js` | `41965eff26ad1317361f0a9272e824de6f0fb45beba2c13bd0f61941b6965066` |
| `leader.js` | `00bce13283a5a0ea50b8e73064b527d904d041575e8e47815ef3720125e9be5b` |
| `test/r10-group.js` | `09e7e4e245b7e4ec1f787a9a53c6d3f263f9e4f620239abeb0bbaf5a3455bfbb` |
| `tasks/BOARD.md` | `d9ff0441d5e9caddb9e2e22dc8c4abc8d0c4742838ce8407771a875c781aba67` |
| `project/member-events.js`（冻结件，摘要与 R10-GR 一致） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js`（冻结件，摘要与 R10-GR 一致） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |
| `scripts/sandbox/qoder-product.sb`（冻结件，摘要与 R10-GR 一致） | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` |
