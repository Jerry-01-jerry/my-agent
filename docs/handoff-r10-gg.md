# R10-GG 交付

## 起因

R10-GFR 在供应商可用性检查中切换协作模式，复现了起草授权取回后仍发出付费调用的竞态。复核还发现，免费讨论额度长期累积、渲染进程可抬高上限、闲聊「出计划」仍显示通用授权报错、重启会遗留待生效绑定，以及缺少对付费预留释放守卫的直接回归。依赖 R10-GFR 已完成。

## 改了什么

| 文件 | 根因 → 修法 → 回归测试 |
| --- | --- |
| `project/run.js:4554`、`project/leader-budget.js:867` | P3-1：授权校验和实际调用之间有异步可用性检查及账本操作。讨论和起草都把审批存储返回的版本带入负责人调用，在预留前、写入发出意图前以及调用适配器前与 live `modeRevision` 比对。版本不等返回 `STALE_REVISION`。如果已预留但尚未记录意图，释放预留；如果意图已经落盘，停止调用并保留该记录。回归「R10-GG ① 取回付费授权后切模式，讨论与起草均拒发」。 |
| `project/leader-budget.js:743`、`project/run.js:5090`、`leader.js:3485` | P3-2：免费讨论账本原先按绑定代次长期累积。项目与闲聊的默认免费讨论共用同一建账函数，账本按群、绑定代次及本机日期落盘。当天重启、切换协作模式和切换闲聊会话均沿用当日账本。跨本机午夜使用新账本，旧的 `intended` 留在原日。回归「R10-GG ② 免费讨论按本机日期换账本，当天重启与切模式保持额度」。 |
| `main.js:2228`、`project/run.js:5090`、`leader.js:3485` | P3-3：项目和闲聊曾直接把 `payload.discussionMaxCalls` 当作上限。IPC 删除该字段，两条宿主讨论入口统一使用正整数宿主配置，缺省或无效配置按 20 次处理。回归「R10-GG ③ 免费讨论上限只取宿主，leader:message 清除伪造字段」。 |
| `leader.js:1820`、`leader.js:1862` | P3-4：明确提示原先只在讨论入口。闲聊「出计划」在目录扫描、选人状态更新和调用前使用同一个宿主付费判断，给出「闲聊不支持付费负责人，请换免费/订阅负责人或进项目群」。自动选择仍由 v2 负责人解析和调用守卫阻断付费回退。回归「R10-GG ④ 闲聊出计划明确拒绝付费负责人且零付费调用」。 |
| `project/spaces.js:525`、`project/spaces.js:625` | P3-5：旧进程的运行只在运行时存在，重启后无法收到其收尾事件。新管理器加载索引时直接提升遗留绑定并同步落盘，负责人初始化读取提升结果。与正常收尾共用提升逻辑。回归「R10-GG ⑤ 启动时激活无在途运行的负责人变更并持久化」。 |
| `test/r10-budget.js:626` | 观察 2：原用例无法单独捕捉移除付费释放守卫的回归。新用例在 `recordV2: false` 的账本对已进入 `intended` 的付费讨论调用 `abortUnsent({ failedDiscussion: true })`，断言 `SEND_STATE_AMBIGUOUS`，并确认原预留仍占用 1 次。回归「R10-GG ⑥ 付费 intended 即使标为失败讨论也不可释放」。 |
| `test/r10-group.js`、`test/r10-budget.js`、`tasks/BOARD.md` | 登记上述六条回归。R10-CH 集成式单测中，保留普通派工已获批的起草、审核和总结记账断言，将其移到非闲聊的普通派工夹具。闲聊找目录改验无批准与已有批准回执均在扫描前拒绝、零付费调用。R10-GG 状态更新为「待验收」。 |

升级后按本机日期使用新命名的讨论账本。历史未按日的账本保留，历史次数未计入首个日账本。已批准的付费卡沿用自有账本和限额。

## 验证

```text
node -r ./test/_isolate-env.js test/r10-group.js
修复前 11 passed, 5 failed
修复后 16 passed, 0 failed

node -r ./test/_isolate-env.js test/r10-budget.js
修复后 18 passed, 0 failed
```

修复前的五条新增行为测试分别观察到 2 次旧授权付费调用、次日仍超额、注入的 50 次覆盖宿主 1 次、通用付费授权提示以及重启后负责人仍为 `auto`。⑥ 锁定的是原有守卫，红灯用 M6 去掉付费条件复现，恢复守卫后通过。

```text
npm run test:integration
44 passed, 0 failed, 7 skipped

npm test
614 passed, 0 failed
```

按以上顺序串行运行，两个命令均以 0 退出。全量单测保留临时仓库用例，未对工作仓库运行 Git 命令。生产群的 `autonomyEventsV2` 保持关闭。

## 进程内变异

变异仅在各自 Node 测试进程加载文件时生效。所有命令都预载隔离环境，六条均以断言失败退出 1。完整命令与输出如下。

```sh
for mutation in M1 M2 M3 M4 M5 M6; do
  R10_GG_MUTATION="$mutation" node -r ./test/_isolate-env.js - <<'NODE'
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const mutations = {
  M1: ['①', 'project/run.js',
    'const staleApproval = () => approvalModeRevision !== undefined &&',
    'const staleApproval = () => false &&'],
  M2: ['②', 'project/leader-budget.js',
    '${localDateKey(now())}', 'fixed-date'],
  M3: ['③', 'main.js',
    'delete sanitizedPayload.discussionMaxCalls;', '// 保留客户端指定的讨论上限'],
  M4: ['④', 'leader.js',
    "if (autonomyEventsV2 && spaceId === 'casual') {\n      const error = casualPaidLeaderError(reqProvider);",
    "if (false) {\n      const error = casualPaidLeaderError(reqProvider);"],
  M5: ['⑤', 'project/spaces.js',
    'if (meta.leaderBinding.pending) {\n        activatePendingLeaderBinding(meta);',
    'if (false) {\n        activatePendingLeaderBinding(meta);'],
  M6: ['⑥', 'project/leader-budget.js',
    "&& rec.purpose === 'drafting' && rec.paid === false;",
    "&& rec.purpose === 'drafting';"],
};
const id = process.env.R10_GG_MUTATION;
const [testId, file, from, to] = mutations[id];
function mutate(source) {
  assert.equal(source.split(from).length, 2);
  patched = true;
  return source.replace(from, to);
}
let patched = false;
if (file === 'main.js') {
  const fs = require('node:fs');
  const read = fs.readFileSync;
  fs.readFileSync = function (filename, ...args) {
    const source = read.call(this, filename, ...args);
    return typeof filename === 'string' && path.resolve(filename) === path.resolve(file) &&
      typeof source === 'string' ? mutate(source) : source;
  };
} else {
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (source, filename) {
    return compile.call(this, filename === path.resolve(file) ? mutate(source) : source, filename);
  };
}
const run = id === 'M6' ? require('./test/r10-budget').runR10BudgetTests : require('./test/r10-group').runR10GroupTests;
(async () => {
  let passed = 0;
  let failed = 0;
  await run(async (name, fn) => {
    if (!name.startsWith('R10-GG ' + testId)) return;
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
M1 FAIL R10-GG ① 取回付费授权后切模式，讨论与起草均拒发
切模式后两个入口都必须零付费调用

2 !== 0

0 passed, 1 failed
M1 exit 1
M2 FAIL R10-GG ② 免费讨论按本机日期换账本，当天重启与切模式保持额度
{"ok":false,"error":"CALL_BUDGET_EXCEEDED","detail":"已达到确认卡总调用次数上限（需保留必需验收次数）。"}

false !== true

0 passed, 1 failed
M2 exit 1
M3 FAIL R10-GG ③ 免费讨论上限只取宿主，leader:message 清除伪造字段
Expected values to be strictly equal:

true !== false

0 passed, 1 failed
M3 exit 1
M4 FAIL R10-GG ④ 闲聊出计划明确拒绝付费负责人且零付费调用
Expected values to be strictly equal:
+ actual - expected

+ '负责人（DeepSeek）生成计划失败：PAID_DRAFTING_UNAUTHORIZED（未经确认卡授权的付费模型禁止调用。）'
- '闲聊不支持付费负责人，请换免费/订阅负责人或进项目群'

0 passed, 1 failed
M4 exit 1
M5 FAIL R10-GG ⑤ 启动时激活无在途运行的负责人变更并持久化
Expected values to be strictly equal:

'auto' !== 'deepseek'

0 passed, 1 failed
M5 exit 1
M6 FAIL R10-GG ⑥ 付费 intended 即使标为失败讨论也不可释放
Expected values to be strictly equal:
+ actual - expected

+ undefined
- 'SEND_STATE_AMBIGUOUS'

0 passed, 1 failed
M6 exit 1
```

## SHA-256

| 文件 | SHA-256 |
| --- | --- |
| `project/run.js` | `71716a980dd922d71f38da838e30d3e938e6c5e2905d1081ea97d8ecd537e2b6` |
| `project/leader-budget.js` | `ab65961308bec28d27a860b0c0dcaeeedd34102ee3788cb5e7c222e1eafb1fd9` |
| `project/spaces.js` | `6251259928548e4372344782ceee7fb1b6b0098d2db05e02bee1ed1912e4e890` |
| `leader.js` | `eaa0393d57e07bce9e038f048a501f4d3682906e5c8b76de007d85e6057de4ca` |
| `main.js` | `f94c57f4d883e249a0efb01507757c7423e66a2cdd4f9a153d4617ae4edef9dc` |
| `test/r10-group.js` | `9f383814627ac82bcbc9a8a53e59e3fc3941c1cb6fdbedb7949fa738f1405f88` |
| `test/r10-budget.js` | `350ddcc8fb6bdfbf37d9be05c2d72ee5794f10e5a99df46bc56baf941a9adbd5` |
| `tasks/BOARD.md` | `b6bf7e902be4216e83a65956f58560132dd74e076e49375b7cc6cdada807c655` |
| `project/member-events.js`（冻结件，摘要与 R10-GF 一致） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js`（冻结件，摘要与 R10-GF 一致） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |
| `scripts/sandbox/qoder-product.sb`（冻结件，摘要与 R10-GF 一致） | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` |
