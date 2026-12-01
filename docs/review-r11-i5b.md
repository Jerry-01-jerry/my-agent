Node v24.22.1

# R11-I5BR 复核报告

## 起因

R11-I5B 把分工执行从写手和盲测延伸到合成、项目测试、异厂复核和老板批准发布。原有 G2 双窗发布断言走注入执行器，本次重点从正式 IPC 批准项目管理器自动生成的合并卡，并直接读取绑定目录验明写入结果。

## 改了什么

- `docs/review-r11-i5b.md` 记录正式调用点、文件字节实测、续撤实测、串行测试与独立变异计数。
- `tasks/BOARD.md` 将 R11-I5BR 本行置为「待验收」。临时复核探针及变异在 `/tmp/r11-i5br.rgzIrw/repo` 内执行。正式源码及测试文件保持原样。

## 结论

**R11-I5B 复核不通过。老板批准合并卡后，生产路径进入真实发布执行器，但自动生成的两张合并卡均被拒绝，绑定目录零写入。** 逐层对照又复现了两个独立阻断，分别是冻结散列口径和操作清单格式。另实测异厂复核拒绝仍然出卡，以及显式续撤成功回执与磁盘内容不符。

## 老板批准后真实写盘

在完整 Electron 集成的临时副本里复用 G2 的临时绑定和适配器夹具。项目管理器自动出卡后，从主窗 preload 调用 `roleSplit:approveMerge`。调用时清除夹具的 `__TEST_ROLE_SPLIT_APPLY__`，进入 [main.js](/Users/a1/Desktop/my-agent/main.js:1520) 的生产执行器分支。两次均直接读取 `projB` 的真实文件，批准 IPC 未调用发布替身。

| 场景 | 批准前 | 批准返回 | 批准后 |
|---|---|---|---|
| 修改 `a.js` | 函数返回 `"b-a"` | `published:false`，`FROZEN_STAGING_TAMPERED / STAGING_ROOT_TAMPERED` | 文件字节相同，仍返回 `"b-a"` |
| 新增 `fresh.js` | 文件不存在 | `published:false`，`FROZEN_STAGING_TAMPERED / STAGING_ROOT_TAMPERED` | 文件仍不存在 |

真实 IPC 写盘断言 **0 passed, 2 failed**。另用真实发布执行器做四格对照，依次对齐临时夹具的目录权限、散列和操作清单。四格都符合预期，**4 passed, 0 failed**。

| 对照输入 | 执行结果 |
|---|---|
| 当前 F 阶段的三种格式 | `STAGING_ROOT_TAMPERED`，零写入 |
| 仅让目录符合冻结权限 | `TREE_HASH_MISMATCH`，零写入 |
| 再把冻结哈希改为发布口径 | `PUBLISH_DIFF_MISMATCH`，零写入 |
| 三项均按发布接口构造 | `published:true`、`writtenCount:2`，真实目录读回被修改的 `a.js` 和新建的 `b.js` |

### P1 发布接口三处不兼容

1. [role-execution.js](/Users/a1/Desktop/my-agent/project/role-execution.js:849) 的 `sealFrozenTree` 只把文件设为 `0400`，目录保持可写。[run.js](/Users/a1/Desktop/my-agent/project/run.js:10644) 解封拷贝后再次调用它，目录仍为 `0700`。[launcher.js](/Users/a1/Desktop/my-agent/workers/sandbox/launcher.js:878) 要求根目录和子目录均为 `0500`。
2. [run.js](/Users/a1/Desktop/my-agent/project/run.js:10627) 给 `frozen.treeHash` 和卡面使用含模式位的快照口径。[launcher.js](/Users/a1/Desktop/my-agent/workers/sandbox/launcher.js:938) 复验用排序后的路径、大小、SHA-256。真实目录发布后重扫也用后者。[role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:464)
3. [role-execution.js](/Users/a1/Desktop/my-agent/project/role-execution.js:769) 产出 `type/path/operation/sha256/previousSha256`，卡面原样复制。[role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:1191) 锁内逐项比的字段是 `op/relPath/beforeHash/afterHash`，来源为 `describePublishOperations`。[role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:68) [qoder-writer.js](/Users/a1/Desktop/my-agent/workers/qoder-writer.js:1246)

三个条件都要满足才能到达 [qoder-writer.js](/Users/a1/Desktop/my-agent/workers/qoder-writer.js:1120) 的真实安全写入。对应的回归应从自动出卡开始，走老板批准 IPC，并断言真实目录的新增与修改字节。

## 复核和必需用例

### P2 复核拒绝仍生成合并卡

副本里的合法异厂复核传输返回 `verdict:"reject"`，运行仍落为 `merge-card-staged`，卡面记为 `pass`。单段和批量检查验证的是调用回显，随后宿主直接填了 `verdict:'pass'`。[run.js](/Users/a1/Desktop/my-agent/project/run.js:10718) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10738) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10759) 现有能检查复核结论和报告摘要的 `evaluateReleaseGate` 未进入这条调用链。[role-integration.js](/Users/a1/Desktop/my-agent/project/role-integration.js:804)

### P2 F 阶段缺少必需用例的执行证明

临时副本提交了带必需验收 ID 的盲测用例，断言要求候选函数返回另一个值。宿主登记了 `tests/acceptance.test.js`，F 阶段仍报 `releaseEligible:true` 并挂出合并卡。

D 阶段记录盲测提交和暂存路径。[role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:970) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13611) F 合成只取项目基线和写手差异，执行基线项目命令。调用 `evaluateTestEvidence` 时只传期望树哈希，测试运行器也未返回必需用例的执行名单。因而 `requiredCases` 默认为空，卡面绿灯无法证明盲测必需用例实际运行。[run.js](/Users/a1/Desktop/my-agent/project/run.js:10608) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10678) [test-runner.js](/Users/a1/Desktop/my-agent/project/test-runner.js:754) [test-runner.js](/Users/a1/Desktop/my-agent/project/test-runner.js:879)

项目自己的四类接口回归通过，覆盖返回对象改数组、增加改变原调用结果的默认参数、原型方法改名和同步改异步。四例共用一项专项计数，项目测试红时均断言 `PROJECT_TESTS_FAILED` 且无合并卡。M5 移除该闸门后专项变红。[test/r11-role-execution.js](/Users/a1/Desktop/my-agent/test/r11-role-execution.js:412)

## 显式续撤与锁

### P2 显式续撤用中断后的快照回填，日志会误记为已恢复

临时绑定先备份原有 `a.js`，再登记 `applying`、写前意图、写后回执及发布前快照引用，模拟中断时文件已变成 `module.exports = "i5br-interrupted";`。真实 `roleSplit:recover` IPC 返回 `ok:true`，日志进入 `rolled_back`，回执称恢复一项且校验通过。直接读盘仍为中断后的字节。

[main.js](/Users/a1/Desktop/my-agent/main.js:1598) 调用 [run.js](/Users/a1/Desktop/my-agent/project/run.js:13921) 的项目管理器入口，再走 [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:3080) 的 `recoverOnRestart`。它调用的是在当前项目树现拍快照的回调。[run.js](/Users/a1/Desktop/my-agent/project/run.js:3252) 续撤用这份快照进行写回及最终校验，原字节因此没有恢复。[role-integration.js](/Users/a1/Desktop/my-agent/project/role-integration.js:1323) [snapshot.js](/Users/a1/Desktop/my-agent/project/snapshot.js:1478) 已有单绑定恢复宿主会在重新取得发布锁后按日志 `snapshotRef` 加载和验真发布前快照，目前上述 IPC 未走这条路径。[role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:513) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:657)

Electron 启动没有接逐绑定自动续撤。[main.js](/Users/a1/Desktop/my-agent/main.js:3455) 这一项和两窗 `waitedMs` 提示已移到 R11-后续，按看板本轮不计缺陷。

### 锁接线核对

真实发布持绑定发布锁，并在锁内复验绑定、冻结暂存和发布前基线。主进程调用未传 `lockManager` 或 `admissionCheck`，因此当前入口没有取得执行器支持的项目运行锁，准入也只在控制器取得发布锁之前检查。此项来自读码，未以并发写盘情景实测。[main.js](/Users/a1/Desktop/my-agent/main.js:1548) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:2896) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:224) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:282) [role-integration.js](/Users/a1/Desktop/my-agent/project/role-integration.js:1880)

## 并入本行的 I5A13 排波核对

生产写后形状开关为 `false`，没有显式注入时直接沿用已批契约，运行时探针不启动。分波前预算和波后外部包等红线仍有独立判断，其他任务的最新文件也会在源码指定的位置叠加到后续写手副本。[run.js](/Users/a1/Desktop/my-agent/project/run.js:12068) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12660) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12728) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13023)

**P2 已有 C1 模块依赖不能保证被依赖方先跑。** 在临时副本用真实 C1 图构造 `consumer.js → upstream.js`，任务分别命名 `a-consumer` 和 `z-upstream`。只给 C1 代码依赖时，生产排波函数依次排 consumer、upstream。补显式 `dependsOn:['z-upstream']` 后才排 upstream、consumer，**1 passed, 1 failed**。DAG 入度只取任务的 `dependsOn`。C1 仅作同波冲突过滤，阻止并行却未确定方向。[role-execution.js](/Users/a1/Desktop/my-agent/project/role-execution.js:358) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:545) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:587)

## 正式源码调用点

| 环节 | 正式调用点 |
|---|---|
| 分工卡批准与派发 | 双窗按钮经 preload 调 `roleSplit:approvePlan`。主进程传老板身份，项目管理器批准并用认领启动后台任务。[index.html](/Users/a1/Desktop/my-agent/index.html:3786) [leader.html](/Users/a1/Desktop/my-agent/leader.html:3198) [main.js](/Users/a1/Desktop/my-agent/main.js:1483) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13905) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13775) |
| 写手及差额 | 后台调用 `runRoleSplitExecution`。写手拿私有副本和逐路径租约，经宿主传输回显包装调用。每波从真实副本复算，必要时挂差额卡。[run.js](/Users/a1/Desktop/my-agent/project/run.js:13649) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12715) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12764) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12809) [run.js](/Users/a1/Desktop/my-agent/project/run.js:12922) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13216) |
| 盲测和项目测试 | 冻结后经 `tester_text_channel` 收盲测提交。F 叠加写手差异，在隔离执行副本里运行项目命令并从实际副本重算测试后散列。生产路径关闭了写后运行时形状探针。[run.js](/Users/a1/Desktop/my-agent/project/run.js:13233) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13524) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10602) [test-runner.js](/Users/a1/Desktop/my-agent/project/test-runner.js:713) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13928) |
| 异厂复核和出卡 | 逐任务段调用已选复核适配器，调用回显进 `verifyActualEchoBatch`，然后执行 `evaluateCandidate`、自动暂存合并卡并存宿主材料。[run.js](/Users/a1/Desktop/my-agent/project/run.js:10691) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10744) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10769) [run.js](/Users/a1/Desktop/my-agent/project/run.js:10794) [run.js](/Users/a1/Desktop/my-agent/project/run.js:13724) |
| 老板批准合并及发布 | 双窗经 preload 调合并 IPC，默认注入 `productionApply`。控制器校验老板、版本、绑定和准入，转给 `executeProductionPublish`。绑定协调器 `publishOnce` 在锁内验真、拍发布前快照，通过后才写入意图、安全落盘、记回执并重扫真实树。当前自动卡在锁内准备阶段失败。[preload.js](/Users/a1/Desktop/my-agent/preload.js:116) [leader-preload.js](/Users/a1/Desktop/my-agent/leader-preload.js:67) [main.js](/Users/a1/Desktop/my-agent/main.js:1520) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:2883) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:2948) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:282) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:398) [files.js](/Users/a1/Desktop/my-agent/project/files.js:843) |
| 续撤 | 正式 IPC 可达旧续撤路径，实测回执和磁盘不一致。按发布键验原快照的单绑定恢复由专项直接测试。[main.js](/Users/a1/Desktop/my-agent/main.js:1598) [role-run.js](/Users/a1/Desktop/my-agent/project/role-run.js:3090) [role-publish-host.js](/Users/a1/Desktop/my-agent/project/role-publish-host.js:675) [test/r11-role-integration.js](/Users/a1/Desktop/my-agent/test/r11-role-integration.js:1930) |

原集成 G2 的双窗并发段仍手工暂存差额卡和合并卡，注入的 apply 只计调用并回固定回执。[test/integration.js](/Users/a1/Desktop/my-agent/test/integration.js:4633) [test/integration.js](/Users/a1/Desktop/my-agent/test/integration.js:4652) 后续 B 群段断言自动出合并卡，外部依赖段断言自动停差额，两者止于各自状态，未批准自动产生的合并卡以核对项目字节。[test/integration.js](/Users/a1/Desktop/my-agent/test/integration.js:5271) [test/integration.js](/Users/a1/Desktop/my-agent/test/integration.js:5497)

## 测试计数

原始 `npm test` 完成后才启动原始 `npm run test:integration`。专项随后串行运行。原集成的 7 项为测试自身默认标记的外部真实 CLI/API 项。

| 命令 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|
| `npm test` | 906 | 0 | 0 |
| `npm run test:integration` | 46 | 0 | 7 |
| `node test/r11-role-execution.js` | 49 | 0 | 0 |
| `node test/r11-role-integration.js` | 71 | 0 | 0 |
| `node test/r11-role-run.js` | 135 | 0 | 0 |
| `node test/r11-role-host-evidence.js` | 29 | 0 | 0 |
| `node test/r11-role-recovery.js` | 14 | 0 | 0 |

副本增强集成复跑中，原有断言仍为 **46 passed, 0 failed, 7 skipped**。新增写盘断言另计 **0 passed, 2 failed**，新增复核拒绝、必需盲测和恢复原字节断言另计 **0 passed, 3 failed**。初次增强集成切群后沿用了旧窗口作用域，导致一条原断言返回过期结果。复跑前刷新了这两个后续请求的作用域，保留原断言。

独立执行副本探针让真实沙盒测试进程成功写一个测试产物并退出 0。源项目无该文件，宿主识别为执行树被改并判不合格。**1 passed, 0 failed**。

## 亲手变异计数

在 `/tmp` 副本逐条改生产源码，每次只施加一条，跑完还原。原专项共捕获 **3/6**，加入本次独立探针后共捕获 **5/6**。表中为各次输出的通过和失败计数。

| 变异 | 原专项计数 | 独立探针计数 |
|---|---|---|
| M1 去掉发布后的真实目录散列比较 | 发布专项 70/1 | — |
| M2 去掉写前持久化意图 | 发布专项 68/3 | — |
| M3 去掉新建发布前快照的完整性失败拦截 | 发布专项 71/0 | — |
| M4 用来源目录替代实际执行副本做测试后扫描 | 执行专项 49/0 | 执行副本探针 0/1。写过副本且退出 0 被误判为通过 |
| M5 去掉 F 阶段真实项目测试红灯拦截 | 执行专项 48/1 | — |
| M6 去掉锁内操作清单与卡面一致性检查 | 发布专项 71/0 | 发布输入对照 3/1。卡面与清单错形仍写入两个文件 |

M3 的变异针对新建快照检查，已有覆盖篡改备份或启动恢复的专项仍为绿色。变异统计只计本次自行注入的六条。
