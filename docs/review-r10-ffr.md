# R10-FFR · R10-FF 只读复核报告

> **依赖状态说明**：R10-FF 已初验通过，复核时点在 `tasks/BOARD.md` 中为 `待验收`。Muse 于 2026-11-28 17:55 确认「FF 处于待验收即可复核」，因此本行满足前置条件。本报告基于复核时点文件，SHA-256 见第六节；未修改 R10-FF 状态。

## 起因

R10-FF（Gemini 编写）响应 `docs/review-r10-fr.md` 第五节，修复独立候选未执行卡内写范围（P1-1）、敏感操作确认卡期限不进审批与发布回执（P2-1）、独立候选新增依赖被硬编码清空（P2-2）。本行按 `tasks/BOARD.md` R10-FFR 要求，对照 R10-FF 行①–③与 `docs/handoff-r10-ff.md` 做只读复核：逐项判断是否真修，重点查卡外文件（删除/移动/新建）能否被选中或发布、过期批准在普通写手与 Qoder 两条路径是否零写入、新增依赖是否进复核输入与归档，并只实跑行内指定的四条测试。

## 改了什么

- 新增 `docs/review-r10-ffr.md`（本报告）：逐项判定、P0–P3 问题、四条指定测试实跑计数、交付与冻结文件 SHA-256 核对。
- 修改 `tasks/BOARD.md`：仅将 `R10-FFR` 行状态格由 `可做` 改为 `待验收`。
- 未修改任何生产代码或测试文件；未运行 git；未读取 `.env` 或凭证；未发起真实模型、余额或网络调用。

## 总结论

- **P0：无；P1：无；P2：无；P3：4 条。**
- R10-FF 行①–③ **全部成立**：独立候选按已批准卡的 `scopePolicy.paths` 三道闸拦截卡外文件；两条路径的敏感操作卡期限在审批与发布两处都生效且不重签；独立候选新增依赖进入复核提示、轮次记录、发布 diff、`PROJECT.md` 与归档。
- 四条指定测试全绿：`r10-alternatives 12/0`、`r10-select 24/0`、`r10-budget 17/0`、`r9-isolation 1/0`。15 个交付、冻结、禁动文件 SHA-256 全部与交付一致。
- 4 条 P3 均不阻塞：建议 Muse 追认 P3-1（期限拦截在开关关着时也生效）并在 `docs/dev-log.md` 注明，其余可并入后续行。

---

## 一、R10-FF 行①（P1-1）：独立候选执行写范围

**判定：成立。**

| 要求 | 判定 | 行号与证据 |
| --- | --- | --- |
| 从已批准卡快照读 `scopePolicy.paths` | 成立 | 卡写入处 `project/run.js:5613`；执行循环读取 `run.approvedAutonomyCard.scopePolicy.paths`（`:5952-5955`），选择入口同样读取（`:5834-5837`）。两处都从宿主内存里的已批准卡取，不从 IPC payload 取。 |
| 派给每份候选的任务带 `writeScope` | 成立 | `project/run.js:6001` `writeScope: approvedAllowedPaths.slice()`。用例 `test/r10-alternatives.js:1187` 断言写手收到 `['src/']`。 |
| 冻结后按实际 diff 逐文件判范围，任一越界即停 | 成立 | `findOutOfScopePaths`（`project/run.js:683-703`）遍历 `diff.added/modified/deleted` 与 `movedFiles` 的 `from`/`to`；冻结并过闸门后立即调用（`:6052`），越界则清理暂存、候选标 `out_of_scope`、轮 `blocked`、运行 `failed`（`OUT_OF_WRITE_SCOPE`）并 `break`（`:6054-6079`），随后 `:6116` 直接返回，不进选树、不测试、不复核。 |
| 该候选不可选、不可发布，真实目录零写入 | 成立 | 选择入口拒绝 `out_of_scope` / `outOfScopeFiles` 非空 / 重算仍有越界三种情况并返回 `OUT_OF_WRITE_SCOPE`（`:5839-5846`）；选定后的不变量再查一次（`:6151-6158`），发布前 `:6332` 再调同一不变量。发布只发生在不变量通过之后（`:6349`）。 |
| 复用普通路径 `isWithinWriteScope` | 成立 | 定义在 `project/run.js:674-681`，普通路径仍在 `:8320` 使用；本行加固为显式拒绝空路径、`..` 上跳与绝对路径。 |
| 新增运行时用例：只批 `src/`、候选改根目录文件 → 拒绝且零写入 | 成立 | `test/r10-alternatives.js:1088-1211`，五种情形：卡外修改、新建、删除、移动目的地越界、移动来源越界；逐种断言零暂停、零测试、零复核、运行失败且原因含 `OUT_OF_WRITE_SCOPE`、选择返回 `OUT_OF_WRITE_SCOPE`、真实目录（含 `PROJECT.md`）逐字节不变。 |

**范围判定与发布集合一致性的补充证据**：`publishFrozenToBinding` 会用基线快照与冻结清单重算 diff，并要求与闸门 diff 的 `files/added/modified/deleted` 深比较相等（`workers/qoder-writer.js:988-998`），所以 `findOutOfScopePaths` 检查的集合就是最终写入的集合；被忽略目录（`.git`、`node_modules`）与宿主元数据路径两边同样排除，不存在「不在 diff 里却被发布」的文件类别。

## 二、R10-FF 行②（P2-1）：敏感操作卡期限

**判定：成立。**

| 要求 | 判定 | 行号与证据 |
| --- | --- | --- |
| `resolveAction` 批准时拒绝 `now >= act.expiresAt`，错误码 `APPROVAL_EXPIRED` | 成立 | `project/run.js:9519-9525`，只拦 `approve`；过期后仍可 `reject` / `stop`。审批入口唯一，payload 不带时间，无法由调用方绕过。 |
| `ownerApproval` 逐字带入该动作原始 `expiresAt` | 成立（普通写手） | 一次性采样 `actionExpiresAt`（`:8966`），同值写入卡（`:8980`）与 `ownerApproval`（`:9013`）。 |
| Qoder 无 `memberDeadline` 分支不得重新签发 30 分钟 | 成立（Qoder） | 一次性采样 `gateActionExpiresAt`（`:7800-7805`），同值写入卡（`:7826`）与 `ownerApproval`（`:7878`）。发布器收到回执后 `now() >= expiresAt` 即拒（`workers/qoder-writer.js:905-907`，该文件本行未改）。 |
| 假时钟可用 | 成立 | `questionNow` 优先取 `deps.now`（`project/run.js:2240`）；发布器传入 `now: questionNow`（`:7889`、`:9027`）。 |
| 新增运行时用例：普通写手与 Qoder 各一条过期批准零写入 | 成立 | `test/r10-alternatives.js:1213-1369`，四条子场景：普通写手/Qoder × 审批时已过期/临期批准后发布前过期。前者断言 `APPROVAL_EXPIRED` 且真实目录零写入；后者断言运行失败、原因含过期、真实文件零写入。 |

## 三、R10-FF 行③（P2-2）：独立候选新增依赖

**判定：成立。**

| 要求 | 判定 | 行号与证据 |
| --- | --- | --- |
| 删掉三处硬编码 `addedDependencies: []` | 成立 | 执行循环冻结时算出 `gateAddedDeps`（`project/run.js:6048`）并存入候选（`:6108`）；选树后写 `roundRecord.addedDependencies`（`:6223`），传入异厂复核（`:6228`）与 `resolvePublishedDiff`（`:6387`）。原三处硬编码已不在独立路径出现。 |
| 复用普通路径映射 | 成立（语义等价，结构见 P3-4） | `mapGateAddedDependencies`（`:705-717`）与普通路径内联映射（`:8767-8771`）过滤条件与输出字段相同：`{name, version, section, source}`。 |
| 新增依赖传给异厂复核 | 成立 | `runIndependentReview` 优先采用显式参数（`:1295-1299`），渲染进「本轮新增依赖清单」（`:1460`、`:1475`）。 |
| 进 `roundRecord` 与发布 diff | 成立 | `:6223`、`:6383-6389`；`resolvePublishedDiff`（`:1868`）把参数写进发布 diff。 |
| 进归档 | 成立 | 发布成功后调用 `archiveRoundRawEvidence`（`:6395-6397`），载荷含 `addedDependencies`（`:2503-2505`）。 |
| 新增运行时用例 | 成立 | `test/r10-alternatives.js:1371-1462`：复核提示含清单与 `left-pad-demo@^1.2.3`；`lastRun.rounds[0].addedDependencies` 等于预期；`PROJECT.md` 含新增依赖行；`readRoundRawEvidence` 返回同一清单；同时断言依赖变更仍弹了一张 `candidate_gate_approval`。 |

## 四、三项重点核查结论

1. **独立候选卡外文件还能否被选中或发布（删除/移动/新建三种）：未发现路径。** 写手只在隔离副本里工作，真实目录只在 `:6349` 发布时才被写，而发布前必过 `:6116` 早退、`:5839-5846` 选择拒绝与 `:6155-6158`/`:6332` 不变量三道闸；闸门用例覆盖修改、新建、删除、移动目的地、移动来源五种。发布器另有 diff 深比较，闸门 diff 与实际写入集合不可能分叉。
2. **过期批准在普通写手与 Qoder 两条路径是否都零写入：都成立。** 审批时过期在 `resolveAction` 被拒；批准后过期在发布器 `verifySensitivePublishApproval` 被拒，该检查位于任何写入之前。四条子场景均断言真实目录不变。
3. **新增依赖是否进复核输入与归档：成立。** 复核提示、轮次记录、发布 diff、`PROJECT.md`、归档 JSON 五处同源，用例逐一断言。

## 五、P0–P3 分级问题清单

### P0 / P1 / P2

无。

### P3

#### P3-1 · 期限拦截不受 `autonomyEventsV2` 开关控制，与行内「新行为仍在开关内」字面不一致

- **位置**：`project/run.js:9519-9525`（通用审批入口，不看开关）；`:7800-7805`、`:7826`、`:7878`（Qoder 路径，不看开关）；`workers/qoder-writer.js:905`。
- **证据**：普通写手的隔离路径本身在开关内（`project/run.js:8021` `autonomyEventsV2 && !run.experimentalQoderSandbox`），不受影响。但 Qoder 沙盒路径是 R9 既有能力，开关关着时也能走到 `candidate_gate_approval`；修复后该卡过期即拒批、发布回执过期即拒发，而修复前卡面虽显示 30 分钟却从不强制。
- **影响**：方向保守（过期即拒、零写入），且是行内明确要求的修法；但这是开关关着时的行为变化，交付未注明。本行按要求未实跑开关关着的用例，以上为静态结论。
- **建议**：Muse 追认并在 `docs/dev-log.md` 注明「Qoder 敏感操作卡期限自 R10-FF 起不论开关均强制」；若要严格留在开关内需另开行。

#### P3-2 · `proposeIndependentCandidates` 不校验 `allowedPaths` 条目格式

- **位置**：`project/run.js:5613`、`project/leader-budget.js`（`allowedPaths = ['.']`，`scopePolicy.paths = allowedPaths`）。
- **证据**：普通路径的任务写范围有 `INVALID_WRITE_SCOPE` 校验（拒绝非字符串、空、反斜杠、绝对路径、`..`），独立模式的 `allowedPaths` 没有同等校验。
- **影响**：执行时 `isWithinWriteScope`（`:674-681`）对绝对路径、`..`、空串一律判越界，结果是整单失败而非放行，属保守方向；但老板会在卡上看到一个任何候选都无法满足的范围。
- **建议**：出卡时按同一规则拒绝非法条目。

#### P3-3 · 越界三道闸与 Qoder 有期限分支未被用例单独覆盖

- **位置**：`project/run.js:6052`（冻结后首道）、`:5839-5846`（选树）、`:6155-6158`（不变量）；`:7803-7804`（`memberDeadline` 有限分支）。
- **证据**：首道生效后，后两道在现有流程里不可达，P1-1 用例的选择拒绝断言是在运行已失败后调用的。交付的变异 M1 让 `findOutOfScopePaths` 整体返回空，三道闸一起失效，无法单独证明后两道。P2-1 夹具没有成员卡，`memberDeadline` 有限的分支未测（该分支修复前后同值，风险低）。
- **建议**：补一条只关首道的定向变异，或补一条直接构造越界候选记录后调用选择入口的用例。

#### P3-4 · 新增依赖映射是新建副本而非真正复用，且含死分支

- **位置**：`project/run.js:705-717`；普通路径内联实现仍在 `:8767-8771`；`project/candidate-gate.js:686`。
- **证据**：闸门的依赖包只推 `{ name, group, from, to }`，没有 `kind` 字段，`mapGateAddedDependencies` 里 `p.kind === 'added'` 分支不可达。两条路径现在是两份等价实现。
- **影响**：当前输出一致，无功能问题；日后一处改了另一处易漏。
- **建议**：普通路径改调同一 helper，去掉 `kind` 分支。

## 六、四条指定测试实跑结果与 SHA-256 核对

仅运行 R10-FFR 行指定的四条，所有直跑均显式预加载隔离；未运行 `npm test`、集成套件或交付的变异脚本。

| 命令 | 打印计数 | 退出码 |
| --- | --- | --- |
| `node -r ./test/_isolate-env.js test/r10-alternatives.js` | `12 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-select.js` | `24 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r10-budget.js` | `17 passed, 0 failed` | `0` |
| `node -r ./test/_isolate-env.js test/r9-isolation.js` | `1 passed, 0 failed` | `0` |

补充核对：`test/r10-alternatives.js:3` 有直跑隔离、`:1466-1475` 有 `require.main` 与计数打印；仍登记在 `test/unit.js` 与 `test/r9-isolation.js` 白名单。四条计数与交付自述一致。

交付自述的 `npm test 597 passed, 0 failed`、集成 `43 passed, 0 failed, 7 skipped` 因行内明确「只跑四条」，本次未独立复跑。

以下均为本地实算，**全部与 `docs/handoff-r10-ff.md` 一致**；两个冻结文件、`leader.html`、`main.js`、`scripts/sandbox/qoder-product.sb` 的散列与 R10-FR 复核时点相同，确认未改。

| 文件 | SHA-256 | 结论 |
| --- | --- | --- |
| `project/run.js` | `0981dc1e325008528d922b75ecff82ebcb93dbc65214f3693ebe0b2be1ca03fb` | 一致（本行修改） |
| `test/r10-alternatives.js` | `5498847a83f805aad84528b0f899973f2e82c0f6ad8b66579ca02d05ab0ec8cd` | 一致（本行修改） |
| `workers/qoder-writer.js` | `73e3bb5fe8514bdc12b07602983e484471a01273bdea5d3ed2211086a025f2f4` | 一致（未改） |
| `project/candidate-gate.js` | `8a5510ee8ed2f57ca3876c81ad84de86b95d136b3354e2e6c176210a0d356e73` | 一致（未改） |
| `project/snapshot.js` | `e6db15a6c862c7ee53597e3ca8beb275e940f3e9b1516ff3a05b93cf644a27a0` | 一致 |
| `project/member-dispatch.js` | `75b6a68955e435e086def452a8201211ffad2cf2f65e085ff462340913a31c6b` | 一致 |
| `project/leader-budget.js` | `10db05118b08572575bbf7cf1875475e28f6b8c6e39a2d169f285de0b71965bb` | 一致 |
| `test/r10-select.js` | `98340385129489fe5a91830f9bf39a54543c40ff34f44ad266db5b85074e0d96` | 一致 |
| `test/unit.js` | `a944fee2e16c5ac1d337ff89a212b17719a8eb4ee217eb41a7397a7789ef7828` | 一致 |
| `test/r9-isolation.js` | `a551eea99c0dfc3781337b3b2d473a1026a855382d0e6ac39967704af0ee4e3b` | 一致 |
| `project/member-events.js` | `a3cac3a224ac2dd3b61799aec4f0ad91496e7f9221b531bab19eef4ed9d313a5` | 冻结未改 |
| `project/autonomy-events.js` | `0fc82b0cb5e840917d19f22f7c42022fa3ebb7addbd190ace47ff5b71bcb7eda` | 冻结未改 |
| `leader.html` | `580cdba550822a3bcd08450773604b5a4f408606ae6fbbdc183508fb8d0e8916` | 禁动未改 |
| `main.js` | `12a07765a25e445c0f89259e4328c0685809d3c9e56d5d99caa7a678835a410d` | 禁动未改 |
| `scripts/sandbox/qoder-product.sb` | `c84c99ed3beca8fd1b88e8ebb8da411164bcf45607d84b6c9b6b49936301b786` | 冻结未改 |

### 交付其余自述核对

- **变异测试**：交付列 4 条，均在带 `-r ./test/_isolate-env.js` 的子进程内替换 `Module.prototype._compile` 的源码字符串，不写生产文件；本行按要求未重跑。静态核对 4 个锚点在 `project/run.js` 中均存在且可定位：`findOutOfScopePaths` 定义、`resolveAction` 期限条件、`gateActionExpiresAt` 加下一行 `approvedDeletes` 的多行锚点（只匹配 `:7878-7879` 的回执处，不匹配卡面处）均唯一；`addedDependencies: selectedAddedDeps,` 出现 2 次（复核 `:6228`、发布 diff `:6387`），`String.replace` 只换第一处，与 M4 让复核提示缺清单的输出相符。
- **开关**：独立候选入口仍在开关内（`project/run.js:5802-5804` 等）；例外见 P3-1。

## 验收建议

- R10-FF 行①–③ 全部成立，四条指定测试全绿，交付散列与冻结文件一致，**建议通过验收**。
- 请 Muse 追认 P3-1（期限拦截在开关关着时对 Qoder 路径同样生效）并写进 `docs/dev-log.md`；P3-2 至 P3-4 可并入后续行，不阻塞。
