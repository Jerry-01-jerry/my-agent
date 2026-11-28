# R10-CH 交付

## 起因

R10-CGR 的离线专项通过后，生产调用路径复查发现普通负责人在找文件夹、首轮审查和最终总结时可绕过账本，项目的 Kimi 全库摘要也可在预留前发出。复核还发现 v2 补回记录取得已知结算金额后仍占满额度，以及免费草案因派发时缺账本而停在第 2 轮。[R10-CGR 残留问题](review-r10-cgr.md#残留问题)

## 改了什么

- **`leader.js`（①）**。原先调用入口在账本缺失时直接发送。v2 开启后入口返回 `RUN_BUDGET_REQUIRED`。找文件夹核验宿主批准，按 `drafting` 记账。首轮审查和最终总结在派发时复验草案内部保存的批准回执，沿用同一持久账本，分别按 `review` 和 `summary` 记账。普通起草和修订、DeepSeek 历史摘要以及自动回退仍经过该入口。回归「R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮」检查未批准拒绝、批准后发出前已记意图及成功后已结算。[公共门禁](../leader.js#L1552) · [找文件夹](../leader.js#L1776) · [草案批准](../leader.js#L1925) · [首轮审查](../leader.js#L2681) · [最终总结](../leader.js#L2841) · [派发复验](../leader.js#L3091)
- **`project/run.js`（②）**。Kimi 全库摘要原先直接调用适配器。v2 下使用派发账本，以实际消息和宿主 Kimi 模型预留，写入发出意图后带预留的输出上限调用项目适配器，在 `finally` 结算。缺账本返回 `RUN_BUDGET_REQUIRED`，账本拒绝则记录跳过原因。上述七路径回归验证未批准零调用，并在批准后从适配器内核对预留和意图，模拟抛错并验证未知金额已结算。[Kimi 摘要](../project/run.js#L1181) · [调用入口](../project/run.js#L4686)
- **`project/leader-budget.js`（③）**。账本 JSON 丢失时，补回的 v2 记录此前会一直保留未知费用标记。现在核对结算事实的原预留、发出意图及计费单位。已知金额首次同步即入账并解除未知占满。用原预留散列匹配授权，条款无法唯一还原时向相符候选保守计入用量。未知金额继续占满，已识别的超上界仍拦后续付费。回归「R10-CH ③ v2 已知结算解除占满并恢复授权用量，未知结算继续占满」删除账本后从真实 v2 测试事实恢复，覆盖首次补账即扣授权、重复同步、未知和超上界。[恢复授权](../project/leader-budget.js#L1058) · [结算事实同步](../project/leader-budget.js#L1194) · [用例](../test/r10-budget.js#L1545)
- **`project/run.js`、`project/leader-budget.js`（④）**。原先只有批准过的草案会挂派发账本。v2 派发时，无批准的草案挂按 run 独立持久化的免费默认账本，调用次数随剩余规划轮数设置，付费授权为空。上述七路径回归验证订阅负责人实际进入第 2 轮、免费账本拒绝付费规划和 Kimi 摘要，以及仅在派发参数中塞入有效回执也不会启用该卡。[派发账本](../project/run.js#L4475) · [免费默认账本](../project/leader-budget.js#L687) · [下一轮规划](../project/run.js#L4619)
- **`test/r10-budget.js`（⑤）**。同一回归逐条走普通起草、修订、找文件夹、派发审查、最终总结、项目下一轮和 Kimi 全库摘要。两套离线夹具先走无批准分支，计数断言付费请求为 0，再验证批准后的记账和免费草案的第 2 轮。另将测试卡的过期时间改为相对测试时钟，避免固定截止日期掩盖回归。[普通路径夹具](../test/r10-budget.js#L288) · [项目路径夹具](../test/r10-budget.js#L117) · [用例](../test/r10-budget.js#L1387)

## 测试

修复前的专项计数为 `15 passed, 2 failed`，退出码 1。七路径回归分别观察到普通路径发出 3 次未批准调用、Kimi 摘要发出 1 次未批准调用、免费第 2 轮规划为 0 次。补账回归观察到已知结算后仍占用 99 分。

| 命令 | 计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | `17 passed, 0 failed` | 0 |
| `npm test` | `545 passed, 0 failed` | 0 |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | 0 |
| `node test/r9-isolation.js` | `1 passed, 0 failed` | 0 |

默认沙盒首跑的全量单测遇到本机回环监听 `EPERM`，集成遇到 Electron 启动 `SIGABRT`，隔离专项的子测试也遇到回环监听 `EPERM`。放行本机回环和 Electron 后重跑，单测使用系统临时目录真实路径。集成的 7 项由现有真实模型或本机 CLI 开关默认跳过。测试使用合成数据和本机假服务，实际模型和余额请求为 0。旧单测只在其自建临时仓库中运行 Git，用例按原样执行。工作仓库未运行 Git 命令，未读取真实 `.env` 或凭证。

## 进程内变异

从仓库根目录运行以下命令。每个变异在新建的 Node 进程中加载测试隔离，仅替换传入编译器的源码字符串，并检查锚点恰好命中一次。变异前后生产与测试文件 SHA-256 一致。

```sh
for r10_ch_case in root dispatch kimi recovery grant free; do
  printf '\n[%s]\n' "$r10_ch_case"
  node - "$r10_ch_case" <<'NODE'
require('./test/_isolate-env');
const Module = require('node:module');
const path = require('node:path');
const mutations = {
  root: ['leader.js', 'if (!ledger) {\n      if (autonomyEventsV2) {', 'if (!ledger) {\n      if (false) {'],
  dispatch: ['leader.js', 'run.autonomyBudgetLedger = approved?.ledger;', 'run.autonomyBudgetLedger = null;'],
  kimi: ['project/run.js', 'if (autonomyEventsV2) {\n      const { model } = getKimiProjectConfig(options.hostConfig);',
    'if (false) {\n      const { model } = getKimiProjectConfig(options.hostConfig);'],
  recovery: ['project/leader-budget.js', 'restoreSettledReservation(rec, intEv);', 'void intEv;'],
  grant: ['project/leader-budget.js', 'rec.recoveredGrantIndexes = restoreGrantIndexes(rec);', 'rec.recoveredGrantIndexes = [];'],
  free: ['project/run.js',
    'run.autonomyBudgetLedger = approvalStore.buildFreeDefaultLedger(\n            run.runId, binding.bindingEpoch, Math.max(1, run.maxRounds - 1)\n          );',
    'run.autonomyBudgetLedger = null;'],
};
const [file, original, replacement] = mutations[process.argv[2]];
const target = path.resolve(file);
const compile = Module.prototype._compile;
let changes = 0;
Module.prototype._compile = function (source, filename) {
  if (filename === target) {
    if (source.split(original).length !== 2) throw new Error('Expected exactly one mutation site');
    source = source.replace(original, replacement);
    changes++;
  }
  return compile.call(this, source, filename);
};
const { runR10BudgetTests } = require('./test/r10-budget');
(async () => {
  let passed = 0;
  let failed = 0;
  await runR10BudgetTests(async (name, fn) => {
    try {
      await fn();
      passed++;
    } catch (error) {
      failed++;
      console.log('FAIL  ' + name);
      for (const cause of error.errors || [error]) {
        console.log('  ' + String(cause.message).split('\n').filter(Boolean).join(' | '));
      }
    }
  });
  if (changes !== 1) throw new Error('Mutation was not applied exactly once');
  console.log(passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
})().catch(error => {
  console.error(error);
  process.exitCode = 2;
});
NODE
  printf 'exit=%s\n' "$?"
done
```

实测输出如下。

```text
[root]
FAIL  R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮
  ["folder","review","summary"] | 3 !== 0
16 passed, 1 failed
exit=1

[dispatch]
FAIL  R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮
  Expected values to be strictly deep-equal: | + actual - expected |   [ |     'folder', |     'drafting', | -   'review', | -   'summary' |   ]
16 passed, 1 failed
exit=1

[kimi]
FAIL  R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮
  Expected values to be strictly deep-equal: | + actual - expected |   { |     deepSeek: 0, | +   kimi: 1, | -   kimi: 0, |     subscriptionRound2: 1 |   }
16 passed, 1 failed
exit=1

[recovery]
FAIL  R10-CH ③ v2 已知结算解除占满并恢复授权用量，未知结算继续占满
  第一次同步账本时就要计入已核实金额 | + actual - expected | + 'SPEND_RECOVERY_NEEDS_OWNER' | - 'PAID_GRANT_EXCEEDED'
16 passed, 1 failed
exit=1

[grant]
FAIL  R10-CH ③ v2 已知结算解除占满并恢复授权用量，未知结算继续占满
  第一次同步账本时就要计入已核实金额 | + actual - expected | + undefined | - 'PAID_GRANT_EXCEEDED'
16 passed, 1 failed
exit=1

[free]
FAIL  R10-CH ①②④⑤ 七条负责人路径无批准零付费请求，批准路径记账，免费草案进入第 2 轮
  Expected values to be strictly deep-equal: | + actual - expected |   { |     deepSeek: 0, |     kimi: 0, | +   subscriptionRound2: 0 | -   subscriptionRound2: 1 |   }
16 passed, 1 failed
exit=1
```

## SHA-256

| 文件 | SHA-256 |
| --- | --- |
| `leader.js` | `55d0df080572c158e70478ddef0e82bb7e2f5b347635070a929befad62dfcba8` |
| `project/run.js` | `fd1113bdb9b98183646f797f836458c219aaf094b1487dc7fa60d3f1dc73d21c` |
| `project/leader-budget.js` | `be13eefc8608093d21750256cbe5cd8e33841f8aa4f4d083e83cf0d1f192676f` |
| `test/r10-budget.js` | `bf707f85a08df8b91b77f982e688ddca4551e0f8c101dfb94e1ca2a2b15923e9` |
| `tasks/BOARD.md`（R10-CH 待验收） | `38ee56f4a04063a46acb0c9c87d89c1a57c10bfb4c1723e6196a91becae46a6f` |
| `project/member-events.js`（冻结，与审查基准一致） | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js`（冻结，与审查基准一致） | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |
