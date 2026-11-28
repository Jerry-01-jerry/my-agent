# R10-E 交接

## 实现

- 项目确认卡携带写手与复核员的模型、推理强度、额度来源和选择理由。宿主按就绪状态、模型身份和实际适配能力校验。参考表排序只供建议。独立复核剔除同厂、自动路由和无法确认厂商的模型，收到与获准模型不符的回包时拒收。复核发送前逐次预留并记意图，付费调用受原卡用途和额度限制。[项目宿主](../project/run.js) · [预算账本](../project/leader-budget.js)
- v2 项目和普通计划的子任务数改由调用预算约束。项目派发先核对拟执行任务及复核余量，工作、规划和逐块复核进入预算。普通文本任务和工具续调也通过账本，旧卡继续使用原限制。[项目预算预检](../project/leader-budget.js#L1739) · [普通负责人](../leader.js)
- 轮内改计划在失败子任务结束后的安全点执行，保留已开始的任务、依赖拓扑和验收覆盖。宿主校验版本、路径、候选及剩余预算，新增路径、人选授权或费用时暂停并展示差额。实际写入超出任务范围时用前置快照核验和还原。项目负责人变更落在本次运行的下一轮边界，发出该轮首个规划请求前才生效。[修订校验](../project/member-dispatch.js) · [确认卡与折叠详情](../leader.html)
- 同一验收 ID 或归一化测试错误连续两轮未解决时，负责人须在预算内给出「哪里错了、新计划」后再试一轮。原问题第三轮仍失败时停下等老板，继续按钮无法绕过上限。专项通过改任务名称重现同一验收问题。[轮次专项](../test/r10-select.js)
- v1 宿主的外部请求和内部写入共用一处守卫，先读取本群 v2 日志。同绑定的运行或草稿已有 v2 事实时返回 `RUN_FORMAT_CONFLICT`。v2 写入继续由冻结契约拦截已存在的 v1 操作。两个冻结文件的 SHA-256 与 R10-DG 交接一致，部署开关保持默认关闭。[版本守卫](../project/run.js#L674) · [冻结基线](handoff-r10-dg.md)
- 普通 DeepSeek、Kimi 和旧模式自动回退按最终 HTTP 正文定界，并将 `maxRequestBytes` 传到发送层。项目只读 Codex 最终载荷过大时在创建推理进程前拒绝。Flash、Kimi 全库摘要和普通 Codex 均有超限零调用断言。普通成员摘要解析支持 JSON 后接说明或代码围栏，坏报告显示「报告格式无法解析」。[普通请求与摘要](../leader.js) · [Codex 执行器](../workers/codex.js) · [拒发回归](../test/r10-intent.js)

## 验收边界

- 差额卡会停住旧运行并要求重新出卡。目前没有给停住的运行追加授权后原地续跑的入口。
- 负责人排定作用于当前运行。跨重启或无活动运行时的按群设置接线仍归 R10-G。现有 Qoder 实验和二期直派卡继续走各自的原有执行与授权链。
- 项目任务仍按依赖顺序串行执行。没有新增按 require 调用链分析的并行调度，任务规格自动升档和同价自动更换写手也未接入。
- 未发起厂商真实模型或余额请求。仓库 `.env` 与真实凭证没有读取。一次直接运行入口隔离套件时漏加 Git 屏蔽，随即中止。该套件包含会对临时夹具执行 Git 的旧单测，无法确认该子进程在中止前是否已经执行。此后复跑均屏蔽 Git。

## 运行结果

| 命令 | 结果 |
| --- | --- |
| `node -r ./test/_isolate-env.js test/r10-select.js` | `9 passed, 0 failed` |
| `node -r ./test/_isolate-env.js test/r10-intent.js` | `16 passed, 0 failed` |
| `node -r ./test/_isolate-env.js test/r10-budget.js` | `17 passed, 0 failed` |
| `node -r ./test/_isolate-env.js test/r9-isolation.js` | `1 passed, 0 failed` |
| `npm test` | `567 passed, 3 failed` |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` |

单测三项失败分别是第六轮的文件夹黑名单、Git 快照/撤销和 R6-C 事后拦截测试。三项都在创建临时 Git 夹具时收到 `Git blocked for R10-E verification`。全量测试使用临时 HOME 和本机回环假服务。Electron 集成的七项真实调用或真实本机检测按默认配置跳过。

冻结文件校验

| 文件 | SHA-256 |
| --- | --- |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` |

## 红绿与变异

开始实现前，隔离运行新增专项得到 `0 passed, 3 failed`。当时七项计划被拒、稳定问题恢复和未开始任务修订入口均不存在。完成后见上表。以下四条变异各自起一个进程，预加载隔离夹具后只替换内存中的单个模块源码。每条只执行它覆盖的用例。

```sh
for scenario in legacy attempts request report; do
  node -r ./test/_isolate-env.js - "$scenario" <<'NODE'
const fs = require('node:fs');
const Module = require('node:module');
const assert = require('node:assert/strict');
const scenario = process.argv[2];
const mutations = {
  legacy: ['./project/run.js', 'if (events.some(event => event.scope.bindingEpoch === scope.bindingEpoch &&',
    'if (false && events.some(event => event.scope.bindingEpoch === scope.bindingEpoch &&', 'v1 宿主写前'],
  attempts: ['./project/member-dispatch.js', 'if (!canRetry || stuckKeys.some(({ key, streak }) => streak >= 3 || revisedIssues.has(key)))',
    'if (!canRetry)', '稳定问题键'],
  request: ['./leader.js', "const opts = { mode: 'chat', signal, maxRequestBytes: leaderPromptMaxBytes };",
    "const opts = { mode: 'chat', signal };", '普通 DeepSeek'],
  report: ['./leader.js', "if (!report && rawBody) parts.push('  报告格式无法解析');",
    "if (!report && rawBody) parts.push('  未报告');", '普通派发审查总结结构化'],
};
assert.deepEqual(process.execArgv.slice(0, 2), ['-r', './test/_isolate-env.js']);
const [file, before, after, needle] = mutations[scenario];
const target = require.resolve(file);
const original = Module._extensions['.js'];
Module._extensions['.js'] = (mod, filename) => {
  if (filename !== target) return original(mod, filename);
  const source = fs.readFileSync(filename, 'utf8');
  assert.equal(source.split(before).length, 2);
  mod._compile(source.replace(before, after), filename);
};
(async () => {
  const suite = scenario === 'report' ? require('./test/r10-intent').runR10IntentTests
    : require('./test/r10-select').runR10SelectTests;
  let passed = 0;
  let failed = 0;
  await suite(async (name, test) => {
    if (!name.includes(needle)) return;
    try { await test(); passed++; }
    catch (error) { failed++; console.log(`FAIL ${name} | ${error.code || error.name}`); }
  });
  assert.equal(passed + failed, 1);
  console.log(`${scenario}: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 2; });
NODE
  printf 'exit=%s\n' "$?"
done
```

```text
FAIL R10-E v1 宿主写前读取 v2，按群、绑定、运行和草稿隔离 | ERR_ASSERTION
legacy: 0 passed, 1 failed
exit=1
FAIL R10-E 稳定问题键最多一次改计划和三轮 | ERR_ASSERTION
attempts: 0 passed, 1 failed
exit=1
FAIL R10-E 普通 DeepSeek、Kimi 与旧自动回退按最终请求体上限裁剪 | ERR_ASSERTION
request: 0 passed, 1 failed
exit=1
FAIL R10-DF ⑥ P2-6：普通派发审查总结结构化隔离 + 冻结候选成功发布归档完整写手过程 + 片段读父目录防竞态 | ERR_ASSERTION
report: 0 passed, 1 failed
exit=1
```
