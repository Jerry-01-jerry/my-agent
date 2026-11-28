# R10-CG 交付

## 起因

R10-CFR 在 R10-CF 的离线专项和生产路径复查中发现，普通起草修订可先调用付费摘要，还有第二轮规划缺账本、锁回收竞态、v2 补账低估金额和授权用量、单笔超支后仍可继续付费、请求可压低渠道上限、失效目录仍可通过校验六个 P2 缺口。复核还要求保留完整变异命令和计数。[R10-CFR 复核](review-r10-cfr.md)

## 改了什么

- `leader.js`、`context.js`（①）。修订先解析宿主批准。无批准时走 `allowSummary=false`，历史仍超预算则返回「内容过长」。有批准时，DeepSeek Flash 每批都以拼好的消息和 1024 输出 token 上限预留，在写入发出意图后才调用，并在 `finally` 结算成功或失败。群摘要策略继续生效。回归用例「R10-CG ① 普通起草长历史摘要须获宿主批准并先计账，失败也结算」。[普通起草入口](../leader.js#L1905) · [实际摘要调用](../context.js#L238) · [超长处理](../context.js#L506) · [用例](../test/r10-budget.js#L1165)
- `project/run.js`、`project/leader-budget.js`（②）。项目派发此前只在第二轮检查是否有账本。现在生成草稿时由宿主保留已核验的回执，派发时复验并打开同一张卡的持久账本，沿用已消耗的调用次数和金额。第二轮规划的预留、意图和结算写入实际 run 的 v2 事实。Codex 和 DeepSeek 都在意图写入成功后才发请求。原「R10-CF P1-1」用例覆盖无账本零调用、派发参数伪造回执，以及批准后第二轮实际规划并计账。[派发](../project/run.js#L4432) · [共用账本](../project/leader-budget.js#L1029) · [用例](../test/r10-budget.js#L1034)
- `project/leader-budget.js`（③）。回收者此前可能按旧快照移走刚取得的同名锁。锁持有人现在先写齐记录，再用硬链接发布。回收时先登记回收操作，改名后比较完整内容和文件身份。发现差异时以不覆盖现有路径的方式放回，争用方重试。回收进程退出后可恢复它暂存的锁，再判断持有人是否存活。回归用例「R10-CG ③ 两个锁回收者交错时保留新锁，覆盖空白、半写和完整锁」。[锁回收](../project/leader-budget.js#L221) · [用例](../test/r10-budget.js#L1230)
- `project/leader-budget.js`（④）。冻结的 v2 预留事实只含引用散列。补回记录以 `null` 表示未知金额，并占满本卡各计费单位的剩余空间。后续付费预留返回 `SPEND_RECOVERY_NEEDS_OWNER`。同键重试必须通过原散列核对，才能补回原单位、上界和授权索引。若多个授权条款均可能是原条款，按所有匹配条款保守计入用量。取得已核实的结算金额后恢复正常审查，仍未知时继续占用。「R10-CF P2-2」回归覆盖下一笔被拒、同键重试不重复追加事实、结算后授权余额仍扣减。[恢复逻辑](../project/leader-budget.js#L1049) · [用例](../test/r10-budget.js#L1346)
- `project/leader-budget.js`（⑤）。旧账本仅检查卡的总额，并允许请求传入 `channelHardLimit`。现在超单笔预留的实报金额全额入账，本卡后续付费预留返回 `SPEND_OVERAGE_NEEDS_OWNER`。硬限额从宿主定价表读取。「R10-CF P2-3」回归覆盖卡上尚余 15 分时 1 分付费预留仍被拒、免费预留仍可继续、请求传入 0 分上界无效，以及 7 分宿主硬限额生效。[宿主上界](../project/leader-budget.js#L389) · [超支阻断](../project/leader-budget.js#L1288) · [用例](../test/r10-budget.js#L1382)
- `project/run.js`（⑥）。内存登记仍在时，此前两入口会接受失效的绑定代次。v2 的 `authorizeAutonomyEvent` 和 `openRunBudgetLedger` 每次走 `files.js` 已有的目录实路径、设备号和 inode 校验。「R10-CF P2-4 补充」回归分别模拟原路径消失和同路径换目录，两入口均拒绝。[绑定复验](../project/run.js#L1767) · [目录校验](../project/files.js#L442) · [用例](../test/r10-budget.js#L1545)
- `test/r10-budget.js` 扩展上述离线用例。`docs/handoff-r10-cg.md`（⑦）保留变异命令和输出。`tasks/BOARD.md` 更新 R10-CG 状态格。

## 验证

红测用修改后的专项对原代码运行，得到 `9 passed, 6 failed`（退出 1）。失败对应未批摘要发出、获批第二轮零调用、新锁被错回收、补回金额为 0、伪造渠道上界压成 0、失效目录继续授权。单笔超支和授权用量另由独立变异核验。

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node test/r10-budget.js` | `15 passed, 0 failed` | 0 |
| `npm test` | `543 passed, 0 failed` | 0 |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | 0 |
| `node -r ./test/_isolate-env.js test/r9-isolation.js` | `1 passed, 0 failed` | 0 |

默认沙箱首跑遇到本机回环监听 `EPERM` 和 Electron 启动 `SIGABRT`。复跑允许本机假服务监听和 Electron 启动，单测采用系统用户临时目录的真实路径，满足旧用例对家目录路径的检查。集成的 7 个跳过项是默认关闭的真实模型或本机 CLI 用例。全量使用离线服务，单元测试的旧 Git 用例只操作测试自己创建的临时仓库。未运行工作仓库 Git 命令，未读取真实 `.env` 或凭证。冻结文件 SHA-256 与复核基准一致。

- `project/member-events.js` · `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5`
- `project/autonomy-events.js` · `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda`

## ⑦ 进程内变异

在仓库根目录用 shell 运行以下完整命令。每次新建 Node 进程，先加载测试隔离，再只替换传入 Node 编译器的源码字符串。8 个生产和测试文件在执行前后的 SHA-256 一致。

```sh
for r10_cg_case in summary run lock recovery grant overage channel binding; do
  node - "$r10_cg_case" <<'NODE'
require('./test/_isolate-env');
const Module = require('node:module');
const path = require('node:path');
const mutations = {
  summary: ['leader.js', '(!autonomyEventsV2 || Boolean(summaryBudgetLedger))', 'true'],
  run: ['project/run.js', 'run.autonomyBudgetLedger = ledger;', 'void ledger;'],
  lock: ['project/leader-budget.js',
    'if (!after.raw.equals(before.raw) || after.stat.dev !== before.stat.dev || after.stat.ino !== before.stat.ino) {',
    'if (false) {'],
  recovery: ['project/leader-budget.js', '|| (r.unknownRecoveryHold && (inFlight || unknown))', ''],
  grant: ['project/leader-budget.js',
    'grantIndex: recoveredGrantIndexes[0] ?? -1,', 'grantIndex: -1,'],
  overage: ['project/leader-budget.js',
    'if (paid && (summary.hasOverage || summary.hasRecoveryHold)) {',
    'if (paid && summary.hasRecoveryHold) {'],
  channel: ['project/leader-budget.js',
    'promptText,\n      pricingTable,\n    });',
    'promptText,\n      pricingTable: { ...pricingTable, [provider + ":" + model]: { ...lookupPricing(provider, model, pricingTable), channelHardLimit: request.channelHardLimit } },\n    });'],
  binding: ['project/run.js', '!binding || (autonomyEventsV2 && !revalidateBinding(binding).ok)', '!binding'],
};
const name = process.argv[2];
const [file, original, mutation] = mutations[name];
const compile = Module.prototype._compile;
let changed = 0;
Module.prototype._compile = function (source, filename) {
  if (filename === path.resolve(file)) {
    if (source.split(original).length !== 2) throw new Error('Expected exactly one mutation site');
    source = source.replace(original, mutation);
    changed++;
  }
  return compile.call(this, source, filename);
};
(async () => {
  const { runR10BudgetTests } = require('./test/r10-budget');
  let passed = 0;
  let failed = 0;
  await runR10BudgetTests(async (label, test) => {
    try {
      await test();
      passed++;
    } catch (err) {
      failed++;
      console.log('FAIL ' + label + ' — ' + err.message.split('\n')[0]);
    }
  });
  if (changed !== 1) throw new Error('Target module was not mutated exactly once');
  console.log(name + ': ' + passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})().catch(err => {
  console.error(err);
  process.exitCode = 2;
});
NODE
  printf '%s exit=%s\n' "$r10_cg_case" "$?"
done
```

实际输出

```text
FAIL R10-CG ① 普通起草长历史摘要须获宿主批准并先计账，失败也结算 — 未批准不得发摘要请求
summary: 14 passed, 1 failed
summary exit=1
FAIL R10-CF P1-1 宿主批准起草卡、拒认直传授权、实算输入/传 maxTokens、失败扣减与普通起草/回退/下轮门禁 — 批准后第 2 轮必须实际调用规划并计账
run: 14 passed, 1 failed
run exit=1
FAIL R10-CG ③ 两个锁回收者交错时保留新锁，覆盖空白、半写和完整锁 — Missing expected rejection.
lock: 14 passed, 1 failed
lock exit=1
FAIL R10-CF P2-2 锁文件所有者 PID 安全回收、全入口共用锁与崩溃后从 v2 事实补齐且不重复写 — Expected values to be strictly equal:
recovery: 14 passed, 1 failed
recovery exit=1
FAIL R10-CF P2-2 锁文件所有者 PID 安全回收、全入口共用锁与崩溃后从 v2 事实补齐且不重复写 — Expected values to be strictly equal:
grant: 14 passed, 1 failed
grant exit=1
FAIL R10-CF P2-3 预留宿主重算、结算须匹配同一预留/同单位/已记意图、拒绝异文重试、超上界实报拦下一笔 — Expected values to be strictly equal:
overage: 14 passed, 1 failed
overage exit=1
FAIL R10-CF P2-3 预留宿主重算、结算须匹配同一预留/同单位/已记意图、拒绝异文重试、超上界实报拦下一笔 — The expression evaluated to a falsy value:
channel: 14 passed, 1 failed
channel exit=1
FAIL R10-CF P2-4 补充：直接校验宿主 authorizeAutonomyEvent 身份绑定与 clearFolder 断绑拒绝 — Expected values to be strictly equal:
binding: 14 passed, 1 failed
binding exit=1
```
