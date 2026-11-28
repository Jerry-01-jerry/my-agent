# R10-FF · 修 R10-FR 的 P1-1、P2-1、P2-2 交付

## 起因

响应 [docs/review-r10-fr.md](review-r10-fr.md) 第五节指出的 1 项 P1 与 2 项 P2 问题：

1. **P1-1**：`proposeIndependentCandidates` 将老板批准的 `allowedPaths` 写入 `card.scopePolicy.paths`（`project/run.js`），但独立候选执行循环 `executeIndependentCandidatesLoop` 给写手的任务未传 `writeScope`，冻结与选树阶段也未对照 `approvedAutonomyCard.scopePolicy.paths` 校验实际 diff，导致卡外文件仍可被选中并随获选树发布。
2. **P2-1**：普通写手路径 `candidate_gate_approval` 仅在动作卡面写入 `questionNow() + 30 * 60 * 1000`，`resolveAction` 未核对 `act.expiresAt`，且批准后生成的 `ownerApproval` 未带入 `expiresAt`；Qoder 路径在无 `memberDeadline` 时也在动作卡与 `ownerApproval` 处分别调用 `questionNow() + 30 * 60 * 1000` 重新签发 30 分钟，导致过期批准在普通写手或 Qoder 发布阶段不被拦截。
3. **P2-2**：独立候选路径在 `roundRecord` 初始值、`runIndependentReview` 调用及 `resolvePublishedDiff` 调用三处硬编码 `addedDependencies: []`，未复用安全闸门计算出的 `dependencyChanges.packages` 映射结果，导致异厂复核提示词、轮次记录、`PROJECT.md` 与原始证据归档遗漏新增依赖清单。

## 改了什么

### 按文件清单

- [`project/run.js`](../project/run.js)
  - **P1-1 根因 → 修法 → 回归测试名**：
    - **根因**：`executeIndependentCandidatesLoop` 未读取 `run.approvedAutonomyCard.scopePolicy.paths`，写手任务缺少 `writeScope`，且冻结后、`selectIndependentCandidate` 及选树后不变量校验未对实际变更路径调 `isWithinWriteScope`。
    - **修法**：加固 `isWithinWriteScope`（`:674-681`，显式拒绝空路径、`..`、相对上跳及绝对路径）并新增 `findOutOfScopePaths(gateRes, allowedPaths)`（`:683-703`，同时覆盖 `diff.added`、`diff.modified`、`diff.deleted` 及 `movedFiles` 的 `from`/`to` 双方）；在 `executeIndependentCandidatesLoop` 读取已批准卡 `scopePolicy.paths`（`:5952-5954`），写入写手任务 `writeScope`（`:6001`），冻结与闸门评估后即调用 `findOutOfScopePaths`（`:6052-6079`），任一文件越界即清理暂存、记为 `status: 'out_of_scope'`、`roundRecord.status = 'blocked'`、`run.status = 'failed'`（`OUT_OF_WRITE_SCOPE`）并立即停下且真实目录零写入；同时在 `selectIndependentCandidate`（`:5834-5847`）与 `verifySelectionInvariant`（`:6151-6154`）双重拒绝越界候选返回 `OUT_OF_WRITE_SCOPE`。
    - **回归测试名**：`R10-FF P1-1 独立候选按已批准卡 scopePolicy.paths 限制写范围，卡外新建/修改/删除/移动均即停、不可选不可发布、真实目录零写入`（`test/r10-alternatives.js`，覆盖卡外修改、新建、删除、出范围移动、入范围移动五种情形）。
  - **P2-1 根因 → 修法 → 回归测试名**：
    - **根因**：`createProjectManager` 的 `questionNow` 未支持 `deps.now`；`resolveAction` 未校验 `act.expiresAt`；普通写手 `ownerApproval` 缺失 `expiresAt`；Qoder 无 `memberDeadline` 分支在发布前重新计算 `questionNow() + 30 * 60 * 1000`。
    - **修法**：`questionNow` 优先读取 `deps.now`（`:2240`）；`resolveAction`（`:9519-9525`）在 `decision === 'approve'` 时校验 `Number.isFinite(act.expiresAt) && questionNow() >= act.expiresAt`，过期即拒并返回 `{ ok: false, error: 'APPROVAL_EXPIRED' }`；普通写手路径（`:8966, :8980, :9011`）在 `requiresOwnerApproval` 前一次性采样 `actionExpiresAt = questionNow() + 30 * 60 * 1000`，同时写入动作卡与 `ownerApproval.expiresAt`；Qoder 路径（`:7800-7805, :7826, :7878`）一次性采样 `gateActionExpiresAt = Number.isFinite(run.memberDeadline) ? run.memberDeadline : questionNow() + 30 * 60 * 1000`，将同一 `gateActionExpiresAt` 原样透传至动作卡与 `ownerApproval.expiresAt`，绝不重新签发 30 分钟。
    - **回归测试名**：`R10-FF P2-1 普通写手与 Qoder 敏感操作确认卡假时钟过期：审批时拒收且发布回执沿用同一期限不重签、真实目录零写入`（`test/r10-alternatives.js`，覆盖普通写手 `at_resolve`/`before_publish` 与 Qoder 无 `memberDeadline` 路径 `at_resolve`/`before_publish` 四条子场景）。
  - **P2-2 根因 → 修法 → 回归测试名**：
    - **根因**：独立候选路径在 `roundRecord` 初始字段、`runIndependentReview` 参数及 `resolvePublishedDiff` 参数均硬编码 `addedDependencies: []`，未提取 `gateRes.dependencyChanges.packages`，且成功发布后未调用 `archiveRoundRawEvidence`、归档载荷也未携带 `addedDependencies`。
    - **修法**：新增 `mapGateAddedDependencies(gateRes)`（`:705-717`，兼容 `kind === 'added'` 与 `from === null && to !== null`，映射 `{ name, version, section, source: 'package.json' }`），冻结评估时存入 `cand.addedDependencies` 与 `candDiff.addedDependencies`；选树后经 `selectedAddedDeps` 写入 `roundRecord.addedDependencies` 并传入 `runIndependentReview`（`:6221-6229`）与 `resolvePublishedDiff`（`:6385-6388`）；发布通过后调用 `archiveRoundRawEvidence(run, roundRecord)`（`:6396-6398`），并在 `archiveRoundRawEvidence` 载荷持久化 `addedDependencies`（`:2503-2505`）。
    - **回归测试名**：`R10-FF P2-2 独立候选新增依赖传入异厂复核提示、轮次记录、发布 diff、PROJECT.md 与归档原始证据`（`test/r10-alternatives.js`）。
- [`test/r10-alternatives.js`](../test/r10-alternatives.js)
  - 新增 3 组运行时回归测试覆盖 P1-1、P2-1、P2-2（全量用例从 9 条增至 12 条）。
- [`tasks/BOARD.md`](../tasks/BOARD.md)
  - 仅将 `R10-FF` 行状态从 `可做` 改为 `待验收`。
- 未改动 `workers/qoder-writer.js`、`project/candidate-gate.js`、`leader.html`、`main.js`、`project/member-events.js`、`project/autonomy-events.js`、`scripts/sandbox/qoder-product.sb`。

## 先红后绿记录

- **先红**：先向 `test/r10-alternatives.js` 追加 3 条新回归用例并在未改 `project/run.js` 前执行 `node -r ./test/_isolate-env.js test/r10-alternatives.js`，旧 9 条通过、3 条新用例全部 FAIL（退出码 `1`，`9 passed, 3 failed`）：
  - `R10-FF P1-1 ...`：写手任务收到 `writeScope: undefined` 而非 `['src/']`；
  - `R10-FF P2-1 ...`：`expiredApproveErr.ok === true` 而非 `false`；
  - `R10-FF P2-2 ...`：异厂复核提示词缺少 `本轮新增依赖清单`。
- **后绿**：完成 `project/run.js` 修复后复跑 `node -r ./test/_isolate-env.js test/r10-alternatives.js`，12 条全部通过（`12 passed, 0 failed`，退出码 `0`）。

## 验证与测试结果

| 命令 | 实测计数 / 结果 | 退出码 |
| --- | --- | --- |
| `node -r ./test/_isolate-env.js test/r10-alternatives.js` | `12 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-select.js` | `24 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r9-isolation.js` | `1 passed, 0 failed` | `0` |
| `npm test`（未屏蔽 git） | `597 passed, 0 failed`（原基线 `594` + 本行新增 `3`） | `0` |
| `npm run test:integration` | `43 passed, 0 failed, 7 skipped` | `0` |

## 进程内变异测试（零生产文件改动）

全部 4 条变异仅在独立 `node -r ./test/_isolate-env.js` 子进程内劫持 `Module.prototype._compile` 替换源码字符串，磁盘生产文件保持未改；4 条均精准触发目标新用例失败，命令与实测输出如下：

```sh
node -r ./test/_isolate-env.js -e '
const Module = require("node:module");
const { spawnSync } = require("node:child_process");

function runMutation(name, search, replace) {
  const script = `
    const Module = require("node:module");
    const orig = Module.prototype._compile;
    let patched = false;
    Module.prototype._compile = function(content, filename) {
      if (filename.endsWith("project/run.js")) {
        if (!content.includes(${JSON.stringify(search)})) {
          throw new Error("MUTATION_TARGET_NOT_FOUND: " + ${JSON.stringify(name)});
        }
        content = content.replace(${JSON.stringify(search)}, ${JSON.stringify(replace)});
        patched = true;
      }
      return orig.call(this, content, filename);
    };
    const { runR10AlternativesTests } = require("./test/r10-alternatives");
    (async () => {
      let passed = 0, failed = 0;
      const fails = [];
      await runR10AlternativesTests(async (tName, fn) => {
        try { await fn(); passed++; }
        catch (err) { failed++; fails.push(tName + " :: " + err.message); }
      });
      console.log(JSON.stringify({ mutation: ${JSON.stringify(name)}, patched, passed, failed, fails }));
      process.exitCode = (patched && failed > 0) ? 0 : 2;
    })();
  `;
  const res = spawnSync(process.execPath, ["-r", "./test/_isolate-env.js", "-e", script], { encoding: "utf8" });
  console.log("=== " + name + " (exit=" + res.status + ") ===");
  console.log((res.stdout || "") + (res.stderr || ""));
  if (res.status !== 0) process.exit(1);
}

runMutation("M1_P1-1_disable_findOutOfScopePaths", "function findOutOfScopePaths(gateRes, allowedPaths) {", "function findOutOfScopePaths(gateRes, allowedPaths) { return [];");
runMutation("M2_P2-1_disable_resolveAction_expiry", "if (decision === '\''approve'\'' && Number.isFinite(act.expiresAt) && questionNow() >= act.expiresAt) {", "if (false && decision === '\''approve'\'' && Number.isFinite(act.expiresAt) && questionNow() >= act.expiresAt) {");
runMutation("M3_P2-1_qoder_remint_expiresAt", "expiresAt: gateActionExpiresAt,\n                approvedDeletes:", "expiresAt: run.memberDeadline || (questionNow() + 30 * 60 * 1000),\n                approvedDeletes:");
runMutation("M4_P2-2_empty_addedDependencies_review", "addedDependencies: selectedAddedDeps,", "addedDependencies: [],");
'
```

实际输出摘要（全部 `exit=0`，`patched: true`，均 `11 passed, 1 failed`）：

```text
=== M1_P1-1_disable_findOutOfScopePaths (exit=0) ===
{"mutation":"M1_P1-1_disable_findOutOfScopePaths","patched":true,"passed":11,"failed":1,"fails":["R10-FF P1-1 独立候选按已批准卡 scopePolicy.paths 限制写范围，卡外新建/修改/删除/移动均即停、不可选不可发布、真实目录零写入 :: modify-outside: 卡外改动应立即拦截，不可进入选树或发布\n\n1 !== 0\n"]}

=== M2_P2-1_disable_resolveAction_expiry (exit=0) ===
{"mutation":"M2_P2-1_disable_resolveAction_expiry","patched":true,"passed":11,"failed":1,"fails":["R10-FF P2-1 普通写手与 Qoder 敏感操作确认卡假时钟过期：审批时拒收且发布回执沿用同一期限不重签、真实目录零写入 :: normal: 过期审批必须被拒\n\ntrue !== false\n"]}

=== M3_P2-1_qoder_remint_expiresAt (exit=0) ===
{"mutation":"M3_P2-1_qoder_remint_expiresAt","patched":true,"passed":11,"failed":1,"fails":["R10-FF P2-1 普通写手与 Qoder 敏感操作确认卡假时钟过期：审批时拒收且发布回执沿用同一期限不重签、真实目录零写入 :: qoder: 发布前超过原卡面期限必须拒绝发布 (null)\n+ actual - expected\n\n+ 'completed'\n- 'failed'\n"]}

=== M4_P2-2_empty_addedDependencies_review (exit=0) ===
{"mutation":"M4_P2-2_empty_addedDependencies_review","patched":true,"passed":11,"failed":1,"fails":["R10-FF P2-2 独立候选新增依赖传入异厂复核提示、轮次记录、发布 diff、PROJECT.md 与归档原始证据 :: The input did not match the regular expression /本轮新增依赖清单/."]}
```

## SHA-256 校验与冻结/未改动文件核对

| 文件 | SHA-256 | 状态 |
| --- | --- | --- |
| `project/run.js` | `0981dc1e325008528d922b75ecff82ebcb93dbc65214f3693ebe0b2be1ca03fb` | 本行修改 |
| `test/r10-alternatives.js` | `5498847a83f805aad84528b0f899973f2e82c0f6ad8b66579ca02d05ab0ec8cd` | 本行修改 |
| `workers/qoder-writer.js` | `73e3bb5fe8514bdc12b07602983e484471a01273bdea5d3ed2211086a025f2f4` | 未改动（同 R10-FR） |
| `project/candidate-gate.js` | `8a5510ee8ed2f57ca3876c81ad84de86b95d136b3354e2e6c176210a0d356e73` | 未改动（同 R10-FR） |
| `project/snapshot.js` | `e6db15a6c862c7ee53597e3ca8beb275e940f3e9b1516ff3a05b93cf644a27a0` | 未改动（同 R10-FR） |
| `project/member-dispatch.js` | `75b6a68955e435e086def452a8201211ffad2cf2f65e085ff462340913a31c6b` | 未改动（同 R10-FR） |
| `project/leader-budget.js` | `10db05118b08572575bbf7cf1875475e28f6b8c6e39a2d169f285de0b71965bb` | 未改动（同 R10-FR） |
| `test/r10-select.js` | `98340385129489fe5a91830f9bf39a54543c40ff34f44ad266db5b85074e0d96` | 未改动（同 R10-FR） |
| `test/unit.js` | `a944fee2e16c5ac1d337ff89a212b17719a8eb4ee217eb41a7397a7789ef7828` | 未改动（同 R10-FR） |
| `test/r9-isolation.js` | `a551eea99c0dfc3781337b3b2d473a1026a855382d0e6ac39967704af0ee4e3b` | 未改动（同 R10-FR） |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 冻结未改 |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 冻结未改 |
| `leader.html` | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` | 禁动未改 |
| `main.js` | `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d` | 禁动未改 |
| `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 冻结未改 |
