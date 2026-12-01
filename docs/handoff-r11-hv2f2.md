# R11-HV2F2 交付：③ 厂商锁与回显标注、④ DSH 凭据、⑤ PROJECT.md 合并

## 老板要做什么（一步）

**在启动 DeepSeek Harness 之前设置环境变量 `DEEPSEEK_API_KEY`（改成你自己的 key），再重启应用。** dsh 0.2.2-rc.5 的 headless 预设把本地凭据插件（`dsh-credentials-local`）和账号插件（`deepseek-account`）都禁用了，模型凭据只走这一个环境变量；不设，两个 DSH 工位都会以 `MISSING_CREDENTIAL` 退出。程序侧现在会在**出卡之前**就拒绝登记这两个工位并说明原因，不再派出去再失败。

依据（只看 dsh 自己的输出，没有读任何 .env 或凭据文件）：

```
$ dsh --profile headless --dump-config
- id: credentials
  name: '@deepseek-ai/dsh-credentials-local'
  disabled: true
- id: deepseek-account
  name: '@deepseek-ai/dsh-deepseek-account'
  disabled: true
```

## 起因

R11-HV2 的 A 步在 HV2F 后重跑，① ② 通过，剩三处（`docs/review-r11-production.md`「HV2F 后重跑 A 步」节）：

- ③ 实际发给 Codex 的参数里没有 `model_provider` 覆盖，提供方没锁；适配器知道模型未经实报，但标记在传输包装层就丢了，分工状态与合并卡都看不到「请求值、未经回显」。
- ④ 本机 headless DSH 两个工位都以 `MISSING_CREDENTIAL` 退出，模型没调通。
- ⑤ 保留 `PROJECT.md` 时批准合并返回 `PUBLISH_DIFF_MISMATCH`：合并卡把它列为新增、闸门说未变、发布快照又排除它，三份口径打架。

## 改了什么

### ③ 厂商锁 + 回显标记一路到底

- `workers/codex.js`：写手（含 `usePermissionsProfile` 两条分支）与只读分支的 argv 都加 `-c model_provider="openai"`——官方二进制 + 参数双锁，不再只依赖「本机只有一个登录账号」。
- `project/role-execution.js`：`createExecutionEchoInvoker` 的成功返回补 `meta`（宿主自己读到的传输元数据），标记不再出适配器就丢。
- `project/run.js`：写手回显读 `invoked.meta.modelEchoed`，记 `modelEcho: 'request-value' | 'cli-output'` 与 `modelEchoSource`；分工状态新增 `modelEchoNotes`（每条带 `note: "模型：请求值、未经回显"`）；合并卡新增 `modelEchoSummary { requestValue, echoVerified, note, entries }`（`project/role-run.js` 的 `createMergeConfirmationCard` 同名字段）。

### ④ DSH 凭据：出卡前拒绝，不派出去再失败

- `workers/dsh.js` 新增 `dshCredentialStatus({env})`：只认 `DEEPSEEK_API_KEY`，缺失时返回 `{ ok:false, code:'DSH_CREDENTIAL_MISSING', reason:'MISSING_CREDENTIAL', detail:… }`。
- `workers/index.js` 的 `registerDefaultCliRoleSplitAdapters({ env, credentialProbe })`：凭据缺失时直接返回拒绝条目（`toolIds: ['cli-writer:dsh','cli-tester:dsh']`，`detail` 写明老板要做什么），**两个 DSH 工位都不登记**——目录里没有它们，出卡阶段就不会选到。

### ⑤ PROJECT.md 三处同口径

- `project/run.js` 的 F 合成：合成树落盘后剔掉 `PROJECT.md`（发布快照本来就不含它），基线枚举、冻结清单、合并卡差异都不再出现它。
- 闸门改为在 `<runRoot>/publish/gate-base` 上跑（真实目录副本，同样剔掉 `PROJECT.md`），避免「删除托管文件」被当成敏感操作。
- `project/role-publish-host.js` 的写后整树复验：扫描结果先剔除 `PROJECT.md` 再算散列，与合并卡/冻结树口径一致，不再误报 `RESUME_REQUIRED`。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 932 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

新增回归（`test/r11-hv2f.js`）：

- **③** `R11-HV2F2 ③`：写手/只读 argv 都含 `model_provider="openai"`；`modelEchoed:false` 的写手跑完，状态 `modelEchoNotes[0].note` 含「请求值、未经回显」、`modelEcho==='request-value'`，合并卡 `modelEchoSummary.requestValue` 含该任务、`note` 非空。
- **④** `R11-HV2F2 ④`：`env:{}` 时返回 `DSH_CREDENTIAL_MISSING`、detail 提到 `DEEPSEEK_API_KEY`、`getRoleSplitAdapter('cli-tester:dsh') === null`；给出 key 后三件适配器全部登记回来。
- **⑤** `R11-HV2F2 ⑤`：真实 `PROJECT.md` 存在 → 走到 `merge-card-staged`，合并卡不含 `PROJECT.md` 差异 → 真实 `executeProductionPublish` 批准合并成功、`a.js` 被写入、`PROJECT.md` 字节不变、合并卡清除。

变异计数（`test/r11-hv2f.js` 表驱动，7 条全捕）：

```
  变异计数：7 条，捕获 7 条，漏掉 0 条
  captured 归一化丢 binPath（真实="function" / 变异="object"）
  captured 归一化丢 env（真实="read-only" / 变异=undefined）
  captured 缺回显放行（真实="ECHO_MISSING" / 变异="ECHO_UNVERIFIED"）
  captured 不直通分工（真实="claimId" / 变异="no-claimId"）
  captured 基线含 PROJECT.md（真实="staged" / 变异="no-card:PROJECT_MD_PROTECTED"）
  captured 缺凭据仍登记 DSH 工位（真实=null / 变异="registered"）
  captured 「请求值、未经回显」不落账（真实="request-value" / 变异="cli-output"）
```

## 按新口径动过的既有期望（逐条）

1. `test/r11-role-execution.js` 的 `R11-I5C ⑤` 开头补 `registerDefaultCliRoleSplitAdapters({ env: { DEEPSEEK_API_KEY: 'test-key' } })`：该用例验的是「目录/选角」，凭据缺失另有 `R11-HV2F2 ④` 专门验；断言本身未改。
2. `test/r11-hv2f.js` 的默认适配器用例同样按「凭据已配好」调用（`env: { DEEPSEEK_API_KEY: 'test-key' }`），其余断言未改。

除以上两处夹具调用外，没有修改任何既有测试期望。

## 残余与边界

1. 本机 headless dsh 至今没有真正调通模型（无 key），「成功响应的 JSONL 是否带 model」仍未实测；③ 的「请求值」分支因此仍依赖 Codex 的实测事件格式。
2. `PROJECT.md` 目前按文件名硬排除（根目录）；若将来允许子目录同名文件，需要改成按「负责人托管路径」判定。
3. DSH 凭据只认环境变量；桌面端登录态（非 headless）仍走 `dsh-credentials-local`，不在本行范围。
