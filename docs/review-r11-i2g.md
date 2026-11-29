Node 版本：v22.23.2（`node --version` 实测）

# R11-I2GR 自有属性修复复核

## 起因

R11-I2FR 发现宿主证据可从原型继承五个作用域字段，继承来的 `dispatchAllowed:true` 也会被当作放行结论。R11-I2G 增加 `Object.hasOwn` 守卫。本行独立复验这些修复，并检查 Muse 点名的 `compact(evidence)` 是否仍把原型字段带入已批卡的分级摘要。

## 改了什么

- `docs/review-r11-i2g.md`：记录源码核对、自写原型继承探针、`/tmp` 手工变异及实跑计数。
- `tasks/BOARD.md`：仅将 R11-I2GR 状态改为「待验收」。
- 工作区未改产品代码或测试。探针、变异和日志均放在 `/tmp/r11-i2gr.r3HwOA`，未使用交付文件中的变异计数。

## 复核结论

**建议补修 `compact(evidence)` 的原型读取后再验收 R11-I2G。** 五个作用域字段及 `dispatchAllowed` 的自有属性检查有效，独立探针相关 8/8 通过；但四个摘要字段仍可经原型写入已批卡，独立探针 4/4 复现。总计 9 passed, 4 failed。

### 1. I2G 自有属性守卫通过

`resolvePlanDispatchGate` 对 `spaceId`、`planId`、`revision`、`bindingEpoch`、`modeRevision` 逐项执行 `Object.hasOwn`，自有但值为 `undefined` 仍列入缺项；`dispatchAllowed` 也必须是自有属性且严格等于 `true`。证据检查发生在认领和写已批卡之前。[作用域检查](../project/role-run.js#L1590) · [结论检查](../project/role-run.js#L1615) · [批准顺序](../project/role-run.js#L1970)

自写探针使用独立准入夹具和真实 `createRoleSplitController`，未调用交付文件的探针或计数：

- 五项分别放原型：5/5 返回 `CLASSIFICATION_INCOMPLETE / EVIDENCE_SCOPE_MISMATCH`，缺项清单准确，待批卡保留，已批卡为空，认领台账为空。
- 五项全放原型：拒绝且列出全部五项，不写已批状态、不认领。
- `dispatchAllowed:true` 放原型：返回 `DISPATCH_NOT_ALLOWED`，不写已批状态、不认领。
- 五项和结论全为自有属性且 `modeRevision:0`：批准并认领一次。

### 2. Muse 加查：原型摘要字段仍会入卡

`compact` 虽只输出固定五个字段，但读取 `policyVersion`、`tier`、`fastTrackKind`、`needsCompletion` 时仍沿原型链查找。成功批准后，结果被展开到 `approvedPlanCard.dispatchEvidence`。[compact](../project/role-run.js#L1528) · [入卡位置](../project/role-run.js#L1988)

探针保证五个作用域字段和 `dispatchAllowed` 都是自有属性，只把被测摘要字段放原型。批准均成功，实际入卡如下：

| 原型字段 | 原型值 | 安全缺省值 | 实际入卡值 |
| --- | --- | --- | --- |
| `policyVersion` | `prototype-policy` | `null` | `prototype-policy` |
| `tier` | `architecture` | `null` | `architecture` |
| `fastTrackKind` | `prototype-fast-track` | `null` | `prototype-fast-track` |
| `needsCompletion` | `true` | `false` | `true` |

自有摘要字段控制用例按原值保存，1/1 通过。当前的自有 `dispatchAllowed` 检查仍挡住继承结论直接开门；本发现是**批准后的可信摘要污染**，不把它扩大表述为已证实的派发绕过。

建议 `compact` 对这四个字段也只读取自有属性，保留上述缺省值；回归覆盖四个字段分别放原型及自有值控制。该函数也用于拒绝回执，应在函数内部统一修正，而不是只改成功分支。

## 本次实跑计数

所有命令串行执行，未屏蔽、跳过或拦截任何测试。

| 命令或探针 | 通过 | 失败 | 退出码 | 说明 |
| --- | ---: | ---: | ---: | --- |
| 工作区 `node test/r11-role-run.js` | 40 | 0 | 0 | 原样全量专项 |
| 工作区 `npm test` | 792 | 2 | 1 | 两条既有 R6 用例失败，见下 |
| 自写 `test/i2gr-own-probe.js` | 9 | 4 | 1 | I2G 守卫 8 项及自有摘要控制通过；四项原型摘要污染失败 |
| `/tmp` 未变异副本专项基线 | 40 | 0 | 0 | 补齐只读运行所需文件后通过 |

`npm test` 的两条失败为：

1. `R6 适配与文件服务：argv/cwd/沙箱/禁搜索/纯净环境、半包、turn.failed+exit0、超时杀孙进程、只结算一次`：`false !== true`。
2. `R6-E 回归 P1：主进程 hostConfig 注入项目复核……`：`INVALID_ROUND_PLAN`，detail 为「轮次计划必须是对象。」随后触发 `false !== true`。

本行未改任何产品代码，两条 R6 失败不归因于 I2G；按任务行要求如实保留结果，未为取得绿灯重跑时筛掉它们。

## `/tmp` 独立手工变异

每轮直接在 `/tmp/r11-i2gr.r3HwOA/repo/project/role-run.js` 改源码，测试文件保持原样，随后运行完整 `test/r11-role-run.js`。两轮结束后已恢复源码，`cmp` 确认与工作区逐字节一致。

| 手工变异 | 通过 | 失败 | 退出码 | 命中情况 |
| --- | ---: | ---: | ---: | --- |
| I2GR-M1：作用域循环删除 `Object.hasOwn`，仅检查 `evidence[field] === undefined` | 37 | 3 | 1 | 继承 `spaceId` 被批准；另触发 I2F 变异锚点缺失及 I2G 变异自检失败 |
| I2GR-M2：结论检查删除 `Object.hasOwn`，仅检查 `evidence.dispatchAllowed !== true` | 38 | 2 | 1 | 继承 `dispatchAllowed:true` 被批准；另触发组合变异锚点缺失 |

两轮的业务行为断言都实际变红，额外失败是直接改源码后既有变异锚点的自我保护，不把它们混报成额外产品缺陷。原始日志与自写探针保留在 `/tmp/r11-i2gr.r3HwOA`。

未运行任何 git 命令，未读取 `.env` 或登录凭证文件。
