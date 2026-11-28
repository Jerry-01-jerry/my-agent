## 起因

R10-ER 在 R10-E 的只读复核和专项验证中发现，项目负责人在起草、次轮规划和轮内修订时对选人理由、复核员就绪状态及验收覆盖的校验不完整。非默认复核模型获准后还会被运行时过滤。恢复轮、次轮改派和普通计划返工也有三处预算或差额卡边界问题。R10-EF 收口 P2-1 至 P2-3、P3-1 至 P3-4，并按原样重跑全量单测里的临时 Git 夹具。[R10-ER 复核报告](review-r10-er.md)

## 改了什么

- `project/run.js`（P2-1、P2-2、P2-3、P3-2、P3-3）。原先以选人理由代替偏离理由，且复核候选取不到完整就绪名单。现在按宿主探测补齐 CLI 复核员就绪状态，起草和次轮校验均使用该名单。复核派发先把获准模型放入候选，再执行原有厂商、额度和身份核验。轮内修订先归一化完整任务图，再校验待办选人、已批准能力及预算，已开始任务保留原记录。冻结的 v2 卡用 `writer` 表示执行候选，非写任务还必须命中卡片批准的能力。恢复轮预留两次工作调用及一次复核，次轮未授权付费改派出终止型差额卡。
- `project/leader-budget.js`（P2-1、P3-3）。原先草案中由调用方特判待批准的付费候选，会略过偏离理由校验。现在共用选择校验，任何只有付费授权缺失的候选仍须通过理由、档位及能力检查，规划结果才能标记待批准。实际发送继续由账本授权。
- `project/member-dispatch.js`（P2-3）。原先失败的已开始任务仍可充当验收覆盖。现在失败、跳过和取消的任务只保留过程记录，验收覆盖由成功任务和仍可执行的任务承担。
- `leader.js`（P3-4）。原先返工沿用首轮前的两次审核预留，最后一项返工误报预算不足。现在返工只为尚未调用的最终总结预留一次。
- `test/r10-select.js`（P3-1）。通过真实宿主入口和假适配器验证选择、运行预算、差额卡、返工，以及经宿主补记气泡和跨目录授权触发的 v1/v2 冲突。
- `test/r10-intent.js`。按 Muse 授权修正两个旧夹具。R10-DF ②「裁剪保护 Skill 硬规则、就绪成员名单与 JSON 输出契约」把假计划指定的智谱加入模拟就绪列表。R10-DF ③「SKILL.md 第 6 节仅在 v2 开启时注入」同样把假计划指定的智谱加入模拟就绪列表。两项继续验证原先的提示词和开关行为。
- `test/r10-budget.js`。按 Muse 授权为 R10-CH ①②④⑤「七条负责人路径」的两轮计划夹具补充 Gemini 只读分析偏离首位的独立理由，继续验证原先的预算和零付费发送行为。
- `docs/handoff-r10-ef.md` 和 `tasks/BOARD.md`。记录回归、变异和全量验证结果，更新 R10-EF 状态。

### 对应回归

| 问题 | 用例名称 |
| --- | --- |
| P2-1 | 起草拒绝只有选人理由的偏离、起草及次轮拒绝未就绪且省略模型的复核员 |
| P2-2 | 已批准的非默认复核模型实际发送，身份不符仍拒收 |
| P2-3 | 轮内改派先归一化，再按卡内非写成员执行。轮内改派拒空选人理由，失败任务不能保住验收覆盖 |
| P3-1 | 获准文字成员的非默认强度传到适配器、运行态复核失败后跨池及付费回退零调用、项目宿主补记气泡与跨目录授权均阻断混写 |
| P3-2 | 第三轮仅余两次调用时不发规划 |
| P3-3 | 次轮未授权付费改派出差额卡且零付费调用 |
| P3-4 | 普通计划全部任务可返工且保留一次最终总结 |

## 验证

修复前添加的回归复现了缺少独立偏离理由仍能出草案、未就绪复核员通过起草、非默认模型从运行候选消失、空选人理由进入轮内计划、预算只剩两次仍发送恢复规划，以及最后一项返工未发送。下方八条进程内变异进一步逐项验证回归能捕获错误。

| 命令 | 计数 | 退出码 |
| --- | --- | --- |
| `npm test` | `581 passed, 0 failed` | 0 |
| `npm run test:integration`（带测试环境预加载） | `43 passed, 0 failed, 7 skipped` | 0 |
| `node test/r10-select.js` | `20 passed, 0 failed` | 0 |
| `node test/r10-intent.js` | `16 passed, 0 failed` | 0 |

默认沙盒限制了单测的本机回环监听，获准后用原样的 `npm test` 重跑，旧用例在系统临时目录自建的 Git 夹具均照常执行。集成通过 `NODE_OPTIONS="--require=$PWD/test/_isolate-env.js" RUN_REAL_CODEX=0 RUN_REAL_CLI=0 RUN_REAL_ZHIPU=0 RUN_REAL_KIRO=0 npm run test:integration` 运行，7 项为现有真实模型或本机 CLI 冒烟用例。测试使用合成数据和本机假服务，工作仓库没有执行 Git 命令，真实 `.env` 和凭证没有读取。三个获准的旧夹具只补齐模拟输入，原有用例和断言全部保留。

冻结文件在任务开始、变异前后及交付时的 SHA-256 一致。

| 文件 | SHA-256 |
| --- | --- |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |
| `leader.html` | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` |

## 进程内变异

在仓库根目录运行以下完整命令。每个进程先加载隔离夹具，仅替换一处传给 Node 编译器的源码，并执行对应回归。各变异以断言失败和退出码 1 验证，前后核对改动文件及冻结文件的 SHA-256。

```sh
for mutation in deviation ready model coverage recovery paid rework host; do
  printf '\n[%s]\n' "$mutation"
  node -r ./test/_isolate-env.js - "$mutation" <<'NODE'
const Module = require('node:module');
const path = require('node:path');
const cases = {
  deviation: ['project/run.js', 'deviationReason: task.deviationReason, selected:',
    'deviationReason: task.deviationReason || task.selectionReason, selected:', '起草拒绝只有选人理由'],
  ready: ['project/run.js', 'descriptors: descriptors.filter(item => !writerFamilies.has(item.vendor)),\n        readyMemberIds: readyIds,',
    'descriptors: descriptors.filter(item => !writerFamilies.has(item.vendor)),', '起草及次轮拒绝未就绪'],
  model: ['project/run.js', 'return { ...c, model: reviewerPreference.model };',
    'return c;', '已批准的非默认复核模型实际发送'],
  coverage: ['project/member-dispatch.js', "tasks.filter(task => !['failed', 'skipped', 'cancelled'].includes(task.status))",
    'tasks', '失败任务不能保住验收覆盖'],
  recovery: ['project/run.js', 'budget.callsRemainingTotal >= 3',
    'budget.callsRemainingTotal >= 2', '第三轮仅余两次调用'],
  paid: ['project/run.js', "if (selections.pendingPaidSelections.length) {\n        return { ok: false, error: 'PLAN_DELTA_APPROVAL_REQUIRED'",
    "if (selections.pendingPaidSelections.length) {\n        return { ok: false, error: 'INELIGIBLE_SELECTION'", '次轮未授权付费改派'],
  rework: ['leader.js', "requiredReviewCalls: run.phase === 'reworking' ? 1 : 2",
    'requiredReviewCalls: 2', '普通计划全部任务可返工'],
  host: ['project/run.js', 'assertLegacyWriteScope(input?.scope, autonomyDataDir, memberSpaceId);',
    'void input;', '项目宿主补记气泡'],
};
const [file, original, replacement, phrase] = cases[process.argv[2]];
const target = path.resolve(file);
const compile = Module.prototype._compile;
let changes = 0;
Module.prototype._compile = function (source, filename) {
  if (filename === target) {
    if (source.split(original).length !== 2) throw Error('Expected exactly one mutation site');
    source = source.replace(original, replacement);
    changes++;
  }
  return compile.call(this, source, filename);
};
const { runR10SelectTests } = require('./test/r10-select');
(async () => {
  let passed = 0, failed = 0;
  await runR10SelectTests(async (name, fn) => {
    if (!name.includes(phrase)) return;
    try { await fn(); passed++; }
    catch (error) {
      if (error.code !== 'ERR_ASSERTION') throw error;
      console.log('FAIL ' + name + ' | ' + error.code);
      failed++;
    }
  });
  if (changes !== 1 || passed + failed !== 1) throw Error('Expected one mutation and one test');
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 2; });
NODE
  printf 'exit %s\n' "$?"
done
```

```text
[deviation]
FAIL R10-EF 起草拒绝只有选人理由的偏离 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[ready]
FAIL R10-EF 起草及次轮拒绝未就绪且省略模型的复核员 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[model]
FAIL R10-EF 已批准的非默认复核模型实际发送，身份不符仍拒收 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[coverage]
FAIL R10-EF 轮内改派拒空选人理由，失败任务不能保住验收覆盖 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[recovery]
FAIL R10-EF 第三轮仅余两次调用时不发规划 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[paid]
FAIL R10-EF 次轮未授权付费改派出差额卡且零付费调用 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[rework]
FAIL R10-EF 普通计划全部任务可返工且保留一次最终总结 | ERR_ASSERTION
0 passed, 1 failed
exit 1

[host]
FAIL R10-EF 项目宿主补记气泡与跨目录授权均阻断混写 | ERR_ASSERTION
0 passed, 1 failed
exit 1
```
