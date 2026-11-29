# R11-I2R 卡控制器复核

## 起因

R11-GF4R 发现迟到合并回放与首次批准采用不同的敏感项类型规则，并发重复响应会覆写发布赢家的审计。R11-I2 把这两项修法和计划批准时的一次性认领加进卡控制器。Muse 初验另点名查证据作用域缺字段与无证据源时的兼容路径。[接线设计第 2、4、6 节](round11-orchestration.md)

## 改了什么

- `docs/review-r11-i2.md` 记录逐条复核、独立补测、三处变异的实跑计数和验收意见。
- `tasks/BOARD.md` 仅将 R11-I2R 改为「待验收」。变异和补测文件都在 `/tmp` 副本内。

## 验收意见

建议 R11-I2 修回后再验收。计划证据的五个字段应全部必填，迟到回放应保持错误状态。生产启用还需 I1 把可信证据源接成必备依赖，并在 IPC 原样传递敏感批准项。I4 接写手前须复验认领作用域。

### 计划认领与批准闸门

- **认领通过。** `approvePlan` 核当前准入、卡版本、绑定和模式，再复算预算及核对 `maxCalls`。证据检查、认领写入与转已批连续同步执行，键包含 `spaceId + bindingEpoch + modeRevision + planId + revision`。同卡第二次点击得到 `STALE_REVISION` 和原认领编号，仍只有一个运行记录。注入有效且作用域一致的证据时，`dispatchAllowed: false` 或省略结论均返回 `CLASSIFICATION_INCOMPLETE`，保留待批卡，零认领。[批准入口](../project/role-run.js#L1848) · [认领键](../project/role-run.js#L1594) · [状态写入顺序](../project/role-run.js#L1940)
- **必查 (a)，五项必须必填并精确匹配。** 逐项缺省 `spaceId`、`planId`、`revision`、`bindingEpoch`、`modeRevision`，以及五项全省，共 **6/6** 在其余有效且 `dispatchAllowed: true` 时批准成功、写已批卡并各创建一个认领。五项各传显式不匹配值的 **5/5** 被拒。当前比较先跳过 `undefined`，因此证据无法证明自己属于这张卡。应要求五个自有字段均存在且与当前作用域精确相等。回归应覆盖逐项省略、全省、错值及合法的 `modeRevision: 0`，拒绝时断言待批、已批及认领状态。[证据作用域检查](../project/role-run.js#L1575)
- **必查 (b)，现行生产准入挡在前面，I1 必须堵住未来接线。** 现行 Electron 宿主提供的准入配置仅供测试模式，项目控制器也未注入 `getDispatchEvidence`，生产验收清单为空。补测确认，缺宿主准入时返回 `ADMISSION_RECORD_MISSING`。注入受控有效准入后，无证据源且卡无分类的同一控制器会经 `legacy` 分支批准并认领。卡上有分类时也可只凭提案时的摘要批准。当前生产没有真实写手调度，I1 启用准入时必须同时接通可信证据；证据源缺失、不可用或结论缺失一律拒批，且批准时复核当前基线、图、范围、测试和适配器证据。应覆盖准入已开而证据源未接的负例。[兼容分支](../project/role-run.js#L1546) · [控制器构造](../project/run.js#L3125) · [Electron 准入配置](../main.js#L1646) · [生产清单](../project/role-admission.js#L47)
- **I4 接线条件。** 补测发现，批准后递增绑定代次和模式版本并使待批卡失效，旧 `claimId` 仍能被 `markPlanDispatched` 标成 `dispatched`。此入口查认领记录和派发状态，当前没有实际调用者。I4 应在任何真实写手启动前复验当前已批卡、绑定、模式与认领的完整对应关系。[派发标记](../project/role-run.js#L1658) · [模式变更作废](../project/role-run.js#L1767) · [项目批准入口](../project/run.js#L10378)

### 设计第 4 节第 3 条，统一敏感项解析

控制器首次批准和在途并发都在进入发布协调器前调用 `validateMergeReceipt → parseApprovedSensitiveOps`，迟到回放也用同一个解析器，并检查原确认指纹及群、绑定和模式。数组中的对象、混合类型、空白、卡外多项及缺项均走 `SENSITIVE_OP_UNAPPROVED`，拒绝时无回执。无敏感项时允许省略或提交空数组。批准键保持原字符串并排序，同键重复折叠，符合设计的键集合口径。独立补测在第一窗的 `apply` 挂起时提交对象数组，第二窗被拒，释放第一窗后实测 `applyCalls = 1`。[统一解析](../project/role-run.js#L1068) · [发布前复验](../project/role-run.js#L1224) · [回放复验](../project/role-run.js#L2146)

**IPC 尚差一步。** `main.js` 仍把任何非数组批准输入转为 `[]`。当卡无敏感项时，显式对象、字符串或 `null` 因此能被下游当成合法空数组。按设计原样转发，保留 `undefined` 与显式非数组的区别，并在 I1 补双窗 IPC 回归，覆盖无敏感项的首次和迟到请求。[IPC 转发](../main.js#L1520) · [解析器的缺省规则](../project/role-run.js#L1118)

### 设计第 4 节第 4 条，发布结案

实际赢家须满足 `ok:true`、`published:true` 且非 `duplicate:true`，凭卡标识、版本和发布编号只结案一次。在途重复成功直接返回原回执。赢家正常结案时审计保留 `published:true`、`settled:true`、原回执和空跳过原因。发布期间换卡会保留新卡并审计 `PENDING_CARD_REPLACED`，绑定或模式变更则审计 `BINDING_OR_MODE_CHANGED`，两个分支均不恢复旧卡回放资格。专项覆盖新卡及模式变更，独立变异也击中新卡守卫。[赢家与作用域判定](../project/role-run.js#L2291) · [待批位及重复响应分支](../project/role-run.js#L2339)

**迟到回放仍改错误状态。** 已结案后，独立补测先调用显式解锁，让 `NOTHING_TO_UNLOCK` 留在 `lastLockError`，再提交合法的迟到批准。回放返回原发布回执，`applyCalls` 仍为 1，但错误状态变成 `null`。第 4 条要求重复成功只回原回执，删除回放成功分支的赋值并补状态快照回归。[回放成功分支](../project/role-run.js#L2211) · [解锁错误投影](../project/role-run.js#L2395)

## 本次实跑

| 命令或补测 | 通过 | 失败 | 跳过 |
| --- | ---: | ---: | ---: |
| `npm test` | 789 | 0 | 0 |
| `npm run test:integration` | 46 | 0 | 7 |
| `node test/r11-role-run.js` | 35 | 0 | 0 |
| 独立补测 `node test/i2r-scope-check.js` | 9 | 9 | 0 |

单测和集成串行执行。首次受限单测启动本地 HTTP 服务时报 `listen EPERM`，首次受限专项的两个旧探活相关用例失败。用允许本地监听和进程探测的执行环境原样重跑后，两套退出 0。Electron 集成使用独立源码副本和临时主目录，7 条皆为套件默认的真实 CLI/API 条件跳过。既有测试及临时仓库夹具均原样执行。专项和补测的直跑入口均先加载 `test/_isolate-env.js`。独立补测用合成准入与受控发布，9 项失败对应缺任一字段或缺全部字段共 6 项、无证据源兼容放行、旧认领派发、迟到回放清错误各 1 项。

## 独立变异计数

在 `/tmp/r11-i2r.scdpqQ/repo` 逐轮直接改写 `project/role-run.js`，每轮从原源码开始并运行完整专项，测试文件原样保留。基线退出 0，三轮变异均退出 1。每轮恢复副本源码，最终与工作区文件字节一致。

| 独立变异 | 通过 | 失败 | 直接命中的回归 |
| --- | ---: | ---: | --- |
| M1 仅在迟到回放中把数组内对象转换为 `id/path` 字符串，再交解析器 | 32 | 3 | R11-I2 ② 拒绝迟到对象批准 |
| M2 让并发重复成功覆写赢家审计的 `published` 和 `duplicate` | 33 | 2 | R11-I2 ③ 审计归实际赢家 |
| M3 把清空待批卡移出结案守卫，保留回放缓存的守卫 | 32 | 3 | GF4 P2-2 在途响应须保留新卡 |

复现脚本和原始日志保留在 `/tmp/r11-i2r.scdpqQ`。M1、M3 另触发两条组合变异自检，M2 另触发一条组合变异自检。
