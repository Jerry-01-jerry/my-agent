# R11-I2G 交付：宿主证据必须自有属性

执行者：DeepSeek（DSH · DeepSeek V4.1 Flash）｜只改：`project/role-run.js`、`test/r11-role-run.js`、本文件
依赖：R11-I2FR（`docs/review-r11-i2f.md`，待验收）｜对应：复核第 1 节「还缺自有属性检查」

## 起因

R11-I2FR 复核发现：`resolvePlanDispatchGate` 的作用域校验虽然已经把五项改成必填，但读取用的是 `evidence[field]`——这是原型链查找。独立补测把 `spaceId`/`planId`/`revision`/`bindingEpoch`/`modeRevision` 之一放到 `Object.create({...})` 的原型上，或把五项全放原型，6/6 全部 `ok:true`：写已批卡、各产生一个认领。等于外部对象能借自定义原型伪造整份作用域，证据闸门形同虚设。`dispatchAllowed` 同理——继承来的 `true` 被当成了宿主结论。

## 改了什么

### project/role-run.js（`resolvePlanDispatchGate`）

- 根因：字段存在性判断用 `evidence[field] === undefined` 与 `evidence.dispatchAllowed !== true`，两者都会顺着原型链取值。
- 修法（`project/role-run.js:1586` 起）：
  ```js
  for (const field of ['spaceId', 'planId', 'revision', 'bindingEpoch', 'modeRevision']) {
    if (!Object.hasOwn(evidence, field) || evidence[field] === undefined) {
      missingFields.push(field);
      continue;
    }
    if (evidence[field] !== expectedScope[field]) mismatchedFields.push(field);
  }
  ```
  继承字段 → `missingFields`（仍走 `CLASSIFICATION_INCOMPLETE / EVIDENCE_SCOPE_MISMATCH`，不写已批、不认领）；自有但值为 `undefined` 仍算缺项（I2F 语义保留）。
- `dispatchAllowed` 同样要求自有属性：
  ```js
  if (!Object.hasOwn(evidence, 'dispatchAllowed') || evidence.dispatchAllowed !== true) {
    return notAllowed(evidence, 'DISPATCH_NOT_ALLOWED');
  }
  ```
  继承来的 `dispatchAllowed: true` 一律 `DISPATCH_NOT_ALLOWED`。
- `isPlainRecord` 未收紧：宿主完全可能交回 `class` 实例或带原型的对象，拒绝它属于另一回事；本行只要求「五个作用域字段和结论必须是自有属性」，即对象自身能证明的才算数。

### test/r11-role-run.js（38 → 40 条）

- `R11-I2G 自有属性检查：五项各放原型×5 / 全放原型 / dispatchAllowed 放原型 一律拒批，自有齐全仍放行`
  - 逐项把 `spaceId`/`planId`/`revision`/`bindingEpoch`/`modeRevision` 放到 `Object.create({[field]: 正确值})` 的原型上（其余四项 + `dispatchAllowed` 自有），先断言 `Object.hasOwn(evidence, field) === false`，再断言 `missingFields` 恰为该项、待批卡保留、`approvedPlanCard === null`、`planRuns === []`；
  - 五项全放原型（只留自有 `dispatchAllowed:true`）→ `missingFields` 恰为五项全清单；
  - `dispatchAllowed` 放原型、五项自有 → 拒绝且 `reason === 'DISPATCH_NOT_ALLOWED'`，不写已批、不认领；
  - 普通对象五项 + 结论全自有 → 照常放行并认领一条。
- `R11-I2G 变异：去掉 hasOwn 被捕获，真实实现拦住原型伪造作用域`
  - 探针 `i2m26Probe`：五项全在原型、只留自有 `dispatchAllowed:true`，变异体批准即复现；真实实现为 `false`。
- 同步更新两条既有变异锚点（源码结构变了，锚点必须跟着走，否则变异会静默失效）：
  - `M23（未放行也批）`：锚点改为新的两行 `hasOwn` 结论检查整块，变异体替换为 `if (false) return notAllowed(...)`；
  - `M24（恢复 !== undefined 跳过）`：锚点改为带 `Object.hasOwn` 的新循环体，变异体替换回「`value === undefined` 就跳过」。

### 变异（实测被捕获）

| 变异 | 改法 | 探针抓住的现象 |
|---|---|---|
| M26 去掉 hasOwn | 循环条件 `!Object.hasOwn(evidence, field) || evidence[field] === undefined` → `evidence[field] === undefined` | 五项全放原型 + 自有 `dispatchAllowed:true` 拿到 `approvePlan().ok === true` |

## 测试结果（串行，本机 2026-11-29）

```
npm test
  794 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  46 passed, 0 failed, 7 skipped

node test/r11-role-run.js
  40 passed, 0 failed
```

- 相对 R11-I2FR 基线（单测 792/0、集成 46+7 skipped、专项 38/0）：单测 +2、专项 +2，集成不变。
- Node 版本：v24.22.2；本机 shell 预置 `ELECTRON_RUN_AS_NODE=1`，集成需 `env -u ELECTRON_RUN_AS_NODE`（否则 electron 退化成 Node 跑，报 `app.setPath` undefined），属环境问题。
- 未运行任何 git 命令；未拦截任何测试进程；未跳过任何既有用例。

## 未在本行

- I1 的 IPC 原样转发、生产注入可信证据源；I4 的旧 `claimId` 派发复验。三条仍在各自行内。
