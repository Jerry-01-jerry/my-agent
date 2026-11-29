Node.js 版本：v22.23.2（`node --version` 实测）

# R11-I2 独立复核（Kimi）

## 结论

**不通过，需修复后再验收。** 合并敏感项严格解析、发布赢家唯一结案和运行认领的主体实现有效，四条独立变异也均被测试捕获；但计划批准仍有两条 fail-open 路径，违反 `dispatchAllowed !== true` 不得批准、不得占运行槽的要求：

1. 宿主证据省略 `spaceId / planId / revision / bindingEpoch / modeRevision` 中任意一项，仍会批准并认领运行。
2. 未注入 `getDispatchEvidence` 且卡上无分类时，`legacy` 分支直接放行；该路径在当前生产构造链中可达。

本次只写本报告，没有修改 `tasks/BOARD.md`、产品源码或仓库测试；没有读取 `.env`，没有运行任何 git 命令，没有屏蔽、跳过或拦截测试。

## 阻断问题

### P1-1：证据作用域五项都是可选，缺项证据仍可批准

位置：`project/role-run.js:1575-1588`。

五项比较都带 `evidence.<field> !== undefined` 前置条件。只要证据包含 `dispatchAllowed: true`，即使完全没有作用域字段，`mismatchedFields` 仍为空，随后通过 `:1588` 并进入 `claimPlanRun`。这使证据不必绑定当前群、计划、修订、绑定代次和模式版本，旧证据或无作用域的全局结论可以被复用。

我在 `/tmp/r11-i2-kimi.hhW0Ux/gate-probes` 增加了五个独立用例，每次只省略一个字段；五个用例全部实际观察到 `approvePlan().ok === true`，且写入 `approvedPlanCard` 和 `planRuns`。

**必须修复：**五项均按当前卡强制必填、逐个等值比较；缺项与错值一样返回 `CLASSIFICATION_INCOMPLETE / EVIDENCE_SCOPE_MISMATCH`，并在 `mismatchedFields` 中点名。补五项分别省略及全部省略的回归测试，拒绝后断言已批卡为空、待批卡保留、运行台账为空。

### P1-2：`legacy` 无证据放行不是假想路径，当前生产构造链可达

位置：

- `project/role-run.js:1546-1553`：无 provider 且 `card.classification` 为空时返回 `{ ok: true, evidenceSource: 'legacy' }`。
- `project/run.js:3125-3143`：当前生产 `createRoleSplitController` 没有注入 `getDispatchEvidence`。
- `main.js:1462-1476`：`classificationInput` 可省略，因此提案可生成 `classification: null` 的卡。
- `test/integration.js:4515-4531`：现有真实 IPC 集成用例正是未传 `classificationInput`，随后批准成功，证明该路径并非不可达。

独立探针实际得到 `ok:true`、`dispatchEvidence:null`，同时生成 claim 和运行台账。R11-I1 尚未接线不能作为继续 fail-open 的理由；恰恰相反，I1 接线前必须默认拒绝。

**必须修复：**批准只接受受信 provider 给出的完整证据；无 provider 返回 `CLASSIFICATION_INCOMPLETE / EVIDENCE_UNAVAILABLE`，不得写已批状态或占运行槽。专项夹具应显式注入受控证据，生产由 I1 注入，不应继续依赖 `card` / `legacy` 放行分支。现有测试需要改夹具，不得跳过。

## 其余逐项核对

- **GF4R P2 / 设计第 4 节第 3 条：控制器内通过。** 首次校验在 `project/role-run.js:1071` 进入 `parseApprovedSensitiveOps`，迟到回放在 `:2178` 进入同一函数；对象、混合、空白、额外和缺项均拒绝，合法字符串集合排序后使用。真实专项用例覆盖首次与迟到两个时点，且 `applyCalls` 只为合法首次发布增加一次。
- **GF4R P3 / 设计第 4 节第 4 条：通过。** `:2294-2304` 只把 `published:true && duplicate!==true` 判为赢家；`:2363-2366` 对重复成功只回原回执；`:2309-2318` 保留当前卡、绑定代次与模式版本守卫。并发用例确认只执行一次 apply，重复窗不覆写赢家审计。
- **运行认领：主体通过，但受上述证据闸门阻断。** `planRunKey` 包含五元组（`:1594-1601`）；批准顺序为证据校验、同步认领、写已批状态（`:1940-1964`）；第二次点击返回原 claim（`:1864-1883`），`markPlanDispatched` 只成功一次（`:1658-1687`）。认领本身不能弥补未绑卡证据被放行的问题。

### I1 接线时必须同时关闭的敏感项 IPC 缺口

`main.js:1531` 仍把非数组 `approvedSensitiveOps` 转成 `[]`，不符合设计第 4 节第 3 条的“原样转发”。控制器本身虽严格，但 IPC 会改变拒绝原因；在无敏感项的卡上，对象甚至会被洗成合法空数组。I1 应原样透传，并补对象、混合、空白在首次、并发和迟到时点的端到端用例。

## 亲跑测试

以下命令在仓库当前树上串行执行，未加任何测试过滤参数：

| 命令 | 退出码 | 实测计数 |
|---|---:|---|
| `npm test` | 1 | **787 passed, 2 failed**（共 789） |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 0 | **46 passed, 0 failed, 7 skipped** |
| `node test/r11-role-run.js` | 0 | **35 passed, 0 failed** |

全量单测不是全绿，失败项为：

1. `R6 适配与文件服务：argv/cwd/沙箱/禁搜索/纯净环境、半包、turn.failed+exit0、超时杀孙进程、只结算一次`
2. `R6-E 回归 P1：主进程 hostConfig 注入项目复核，key 仅进 HTTP 请求，绝不进 codex/测试进程环境、日志、报告、PROJECT.md 与 renderer`

本复核未修改产品代码，因此只如实记录当前树结果，不把这两项归为 R11-I2 回归，也不将其隐去。按任务板验收口径，最终仍需全量单测全绿。

`/tmp` 原始副本基线另跑一次为 **35 passed, 0 failed**。加入六项独立审批探针后为 **35 passed, 6 failed**：原有 35 项全过，新增六项全部因上述两条 fail-open 路径失败。

## 独立 /tmp 手工变异

副本根目录：`/tmp/r11-i2-kimi.hhW0Ux`。每个变异都从同一份 **35/0** 基线单独复制，只手改该副本的 `project/role-run.js`，随后完整直跑该副本的 `test/r11-role-run.js`。下表计数均来自本次实际进程输出，不是交付文件摘抄。

| 变异 | 本次手改内容 | 实测计数 | 捕获结果 |
|---|---|---:|---|
| K1 对象重新转键 | 在统一解析入口把 `{id}` / `{path}` 请求对象转成字符串 | **33 passed, 2 failed** | 严格审批用例和变异自检变红 |
| K2 duplicate 覆写审计 | 将结案条件从 `isPublishWinner` 改为任意 `pubRes.ok` | **33 passed, 2 failed** | 赢家审计断言和变异自检变红 |
| K3 旧响应清新卡 | 将 `settleHere` 强制为 `true` | **31 passed, 4 failed** | 新卡、模式变更及两组变异自检变红 |
| K4 未放行也批 | 将 `dispatchAllowed !== true` 拒绝条件改为 `false` | **33 passed, 2 failed** | 计划闸门用例和变异自检变红 |

**变异汇总：4/4 被捕获。** 这证明现有套件能抓住这四类核心退化，但现有 35 项没有覆盖本报告新增的“证据缺字段”和“legacy 无证据”两类真实放行。

## 再验收条件

1. 五项证据作用域改为强制必填，六项独立探针及相应正式回归用例通过。
2. 删除或封堵 `card` / `legacy` 批准路径；无受信证据一律失败，生产与测试夹具都显式接证据源。
3. I1 原样转发批准项，并补齐 IPC 三时点严格类型用例。
4. 重跑全量单测、集成和 `r11-role-run`；最终单测全绿，专项与四条核心变异继续有效。
