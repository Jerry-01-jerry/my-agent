# R11-HV2F 交付：一句话直通分工 + 默认适配器真能跑

## 起因

HV2 验收要的是「用户在项目页写一句话，草稿出来后点一次『确认并派发』，直接走分工链」。实测三处断点：

- 确认派发只走普通单代理派发，分工链要等宿主另外生成卡片、老板再点一次批准——等于两段批准。
- 默认的 Codex / DSH 适配器登记时把启动参数丢了：归一化只保留 toolId/kind/model/family/capabilities/invoke，`binPath`、`buildArgv`、`env`、`allowModelBackfill` 全被吞掉，取回来 `binPath` 是 `undefined`，`spawn` 必然失败。
- 真实 codex 0.171.0 的 `--json` 事件里没有 model 字段（只有 `thread.started`/`turn.started`/`item.completed`/`turn.completed`），旧逻辑把「没有回显」一律当失败，正常成功也被拒。
- DSH 0.2.2-rc.5 的 `--permission-mode read-only` 直接报 `requires the permissionPresets service`。
- 合并卡基线用「含 PROJECT.md」的枚举，发布侧用快照口径（不含 PROJECT.md），于是负责人生成 PROJECT.md 后一发布就 `CONCURRENT_WORKSPACE_EDIT`。

## 改了什么

### ① 确认派发即批准（`project/run.js`）

`dispatchProjectDraft` 在检查 Skill 文件有效性之前加了分支：`!memberAuthorization && autonomyEventsV2 && roundPlan.tasks.length > 0 && roleSplitAdmissionConfig()` 时，把草稿任务映射成分工卡认识的字段（`taskId/title/writes/acceptanceIds/dependsOn`），交给 `roleSplitController.proposePlan`，成功就立即 `approvePlan({ planId, revision, expectedModeRevision, maxCalls })`，然后 `startApprovedRoleSplitDispatch`，返回 `{ ok, dispatch, roleSplit: { planId, claimId, claimKey } }`。

- 老板这次点击就是批准：`pendingPlanCard` 不会留下第二张卡。
- 红线卡照旧：`memberAuthorization`（含红线/付费起草）仍走原路；`proposePlan` 失败就落回普通派发，不吞错误。
- 认领只能由宿主发：`approvePlan` 的 IPC 白名单不含 `claimId`，传了会被 `FORBIDDEN_PAYLOAD_FIELD` 拒；任务里带 `instruction/model/providerId` 会被 `INVALID_TASKS: 含未知字段` 拒——这两条都是实测踩到的。

### ② 默认适配器真能启动（`workers/index.js`）

- `normalizeRoleSplitAdapter` 保留 `binPath / buildArgv / env / timeoutMs / spawnFn / allowModelBackfill`；`createCliRoleSplitAdapter` 返回值同样带上。登记一次就能 spawn，不再「登记成功但启动不了」。
- Codex 二进制改用 `require('../providers/openai').findCodexBinary`（它返回字符串路径；从 `./codex` 解构拿到的是函数定义处，`findCodexBinary is not a function`）。
- DSH 用 `findDshBinary().bin`（原样返回对象喂给 `spawn` 报 `The "file" argument must be of type string`）。
- 测试位从 stdin 收题面（`request.wire || request.instruction`），回传 `files` 时走 `parseCliTestSubmission`，空提交 `EMPTY_SUBMISSION`、形状不对 `INVALID_SUBMISSION`。

### ③ 无 model 回显也照常成功，但如实标注

- `allowModelBackfill` 只在官方 CLI（二进制 + 参数锁死厂商）上开：没有 model 回显时记登记模型，`meta.modelEchoed=false`、`meta.echoSource='request-model-unverified'`；写手结果里 `echo.modelEcho='request-value'`，卡上标明「请求值、未经回显」。
- 第三方 CLI 不开这个口子，缺回显仍是 `ECHO_MISSING`。

### ④ dsh 只读真能跑（本机亲跑）

```
$ dsh --version
0.2.2-rc.5
$ DSH_PERMISSION_MODE=read-only dsh --profile headless --json     --permission-mode read-only --approval-policy never -
{"type":"session",...} {"type":"status",...} {"type":"turn_end",...} {"type":"final",...}
退出码 0（模型调用停在 MISSING_CREDENTIAL：本机 headless 没有凭据服务，与只读模式无关）
```

不加 `DSH_PERMISSION_MODE=read-only` 时同一命令报：

```
{"type":"error","message":"headless --permission-mode requires the permissionPresets service"}
permission: composed sandbox and approval defaults match no preset; configure defaultPreset explicitly
```

根因：默认 sandbox=`workspace-write`、approval=`ask` 的组合不属于任何预设；`--dump-config` 显示沙箱模式取 `DSH_PERMISSION_MODE ?? 'workspace-write'`，所以让环境变量与 `--permission-mode` 一致即可，无需放宽权限。测试位 env 已按此落地。

### ⑤ 合并卡基线口径与发布侧一致（`project/run.js`）

`finalizeRoleSplitPublish` 改用 `enumerateProjectFiles(binding, { includeProjectMd: false, includeHostMeta: true })` + `readSafeFile(..., allowProjectMd: false)` 组 `baselineEntries`，与发布侧 `computeCandidateTreeHashFromEntries(snapshot.entries)` 完全同源；读不到就 `BASELINE_UNREADABLE`，不再算出「带 PROJECT.md」的另一套散列。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 929 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

新增 `test/r11-hv2f.js` 5 条（已注册进 `test/r11-role-run.js`）：

- ① 一句话草稿 → 一次 `dispatchProject` → 直接拿到 `claimId`、`pendingPlanCard === null`、终态 `merge-card-staged`。
- ② 默认三件适配器 `binPath()` 是字符串、tester `--permission-mode read-only` 且 `env.DSH_PERMISSION_MODE==='read-only'`。
- ③ 真实 codex 事件流（无 model）→ 成功、`modelEchoed===false`、`echoSource==='request-model-unverified'`。
- ⑤ 合并卡 `baselineTreeHash` 与发布侧候选散列逐字节相等。
- 变异汇总：

```
变异计数：5 条，捕获 5 条，漏掉 0 条
  captured 归一化丢 binPath（真实="function" / 变异="object"）
  captured 归一化丢 env（真实="read-only" / 变异=undefined）
  captured 缺回显放行（真实="ECHO_MISSING" / 变异="ECHO_UNVERIFIED"）
  captured 不直通分工（真实="claimId" / 变异="no-claimId"）
  captured 基线含 PROJECT.md（真实="staged" / 变异="no-card:PROJECT_MD_PROTECTED"）
```

## 按新口径动过的期望

无。既有测试期望一条未改；HV2F 只新增用例。

## 残余

1. 模型名「请求值、未经回显」只能靠官方二进制 + 参数锁厂商来兜底，不是真回显；第三方 CLI 缺回显一律拒。
2. headless dsh 在本机没有凭据服务，④ 的只读验证只能到「事件流正常、退出 0」，真实模型调用需另配有密钥的环境。
3. 一句话直通仍要求准入清单已启用（`roleSplitAdmissionConfig()` 非空）；未启用的空间保持原来的单代理派发。
