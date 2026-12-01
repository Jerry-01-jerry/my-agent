# R11-I5C 交付：接入可信回显的写手与测试通道适配器

## 起因

I5A2 残余 1 一直没解：角色分工适配器目录只内置 `sandbox-writer:qoder`，而 Qoder 的厂商未核实、回显取自宿主请求（`workers/index.js` 的 `meta.model: call.model || QODER_DEFAULT_MODEL`），被 I4H 选人闸门挡在池外；`tester_text_channel` 适配器生产里一件没有。结果就算打开准入，正式环境也凑不出三家异厂的写 / 测 / 复核。

本行把「可信回显」的 CLI 适配器接进生产默认目录，同时把 Qoder 的回显诚实标成不可信。生产准入清单仍然为空，默认关不变。

## 改了什么

### `workers/index.js`：CLI 角色适配器（回显只认 CLI 输出）

- `parseCliModelEcho(stdout)`：逐行扫 JSONL，取最后一条带 `model` / `model_name` 的事件（也兼容 `message.model`），顺带取 `family` / `vendor` 字段。
- `createCliRoleSplitAdapter({ toolId, kind, declaredFamily, declaredModel, binPath, buildArgv, env, timeoutMs, spawnFn })`：
  - 在 `request.sandboxDir`（或 baselineDir）里起 CLI，stdin 写入题面，收集 stdout/stderr；
  - **回显只取 CLI 实报**：`meta.model = echo.model`，`meta.family = resolveModelVendorPolicy(...).vendor`，`meta.echoSource = 'cli-output'`；`call.model` 只用于请求，绝不进回显；
  - 缺回显 → `ECHO_MISSING`；实报模型厂商未核实 → `ECHO_UNVERIFIED`；与登记厂商不符 → `VENDOR_FAMILY_MISMATCH`；启动失败/超时/非零退出各有码。
- `registerDefaultCliRoleSplitAdapters()` 在生产默认目录登记三件：
  - `cli-writer:codex`（openai，`buildCodexProjectArgv(..., 'workspace-write')`）；
  - `cli-writer:dsh`（deepseek，`buildDshWriterDraftArgv({ permissionMode:'workspace-write' })`）；
  - `cli-tester:dsh`（deepseek，`tester_text_channel`，`permissionMode:'read-only'`）。
  模块加载时注册；注册 ≠ 准入，是否真派发仍由准入清单决定（默认空）。
- `collectRoleSplitCatalogEntries()`：把已登记适配器转成目录条目（`model/family/capabilities`），供宿主出卡做厂商证据。
- 内置 Qoder 适配器回显改为不可信：`model: null`、`modelUntrusted: true`、`vendorUncertain: true`、`echoSource: 'request-backfill'`，不再用 `call.model` 冒充实际模型。

### 回显规则（三处一致）

写手、测试、复核都走同一套：`meta` 里必须有 CLI 实报的 `model`，家族由 `resolveModelVendorPolicy` 现算并与登记值比对；任何一项对不上就拒，宿主 `roleSplitEchoCheck` 仍会做第二次严格复验。

## 验证（串行亲跑，未跑任何 git 命令）

```
env -u ELECTRON_RUN_AS_NODE npm test
  → 921 passed, 0 failed

env -u ELECTRON_RUN_AS_NODE npm run test:integration
  → 46 passed, 0 failed, 7 skipped
```

`test/r11-role-execution.js` 单跑 64 passed / 0 failed。

新增回归（全部用桩 CLI，不真调模型）：

| 用例 | 构造 | 结果 |
| --- | --- | --- |
| 回显只取 CLI 实报 | 桩 CLI 报 `gpt-5.1-codex`，`call.model` 给 `deepseek-v4` | `meta.model = gpt-5.1-codex`、`family = openai`、`echoSource = cli-output` |
| 缺回显 | 桩 CLI 只报 `{type:'turn.completed'}`，请求里带 `call.model` | `ECHO_MISSING` |
| 厂商不符 | 登记 openai，桩 CLI 报 `kimi-k2` | `VENDOR_FAMILY_MISMATCH` |
| 内置 Qoder | 直接取内置适配器并调用 | `echoBackfill:true`；就绪时 `model:null` / `vendorUncertain:true` / `modelUntrusted:true` |
| 三家异厂可选出 | `collectRoleSplitCatalogEntries()` + CLI 复核目录，装 codex/dsh/tester/kiro | `buildRoleVendorEvidence ok`，三角色家族互异、测试位 `cli-tester:dsh` |

变异计数（注入 `workers/index.js` 副本，同一组探针）：

```
I5C 变异计数：5 条，捕获 5 条，漏掉 0 条
  captured 缺回显也放行（真实={"ok":false,"code":"ECHO_MISSING"} / 变异=抛错）
  captured 用 call.model 回填回显（真实=gpt-5.1-codex / 变异=deepseek-v4）
  captured 厂商不符也放行（真实=VENDOR_FAMILY_MISMATCH / 变异=ok）
  captured 未核实厂商也放行（真实=ECHO_UNVERIFIED / 变异=ok）
  captured 目录把家族统一写死 host（真实=openai/deepseek / 变异=host）
```

## 残余

1. 三件默认适配器只做「登记」：真机可用性依赖 CLI 安装与登录态，派发失败会按 `ROLE_ADAPTER_UNAVAILABLE` / `ROLE_ADAPTER_FAILED` 如实拒，不会静默降级。
2. CLI 的实报模型取决于各 CLI 的 JSONL 字段（codex/dsh 均为 `model`）；换 CLI 版本若字段改名，`parseCliModelEcho` 需同步。
3. 内置 Qoder 现在只能作为「不可信回显」的写手出现，选人层仍会以 `ECHO_BACKFILL_ONLY` 拒；要让它进池，须先有独立实报通道。
