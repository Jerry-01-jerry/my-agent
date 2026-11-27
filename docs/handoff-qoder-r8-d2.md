# 第八轮 R8-D2 复核交付：写手联网搜索 + 自查（R8-D）

日期：2026-11-25
执行者：Qoder（Qwen4-Max，高）
依据：`tasks/BOARD.md` R8-D2 行；被复核交付 `docs/handoff-r8-d.md`
复核范围：`workers/codex.js`、`project/run.js`、`leader.html`、`test/round7a.js`、`test/integration.js`

---

## 一、实际改动文件清单

1. `workers/codex.js` — 修 B1：自检缓存「读/写」分离（`canCache` / `useCache`），`forceRefresh` 重探后也更新缓存。仅改 `probeCodexPermissionsProfile` 内缓存逻辑（约 504–513 行及两处 `profileProbeCache.set`），未触碰写手 argv/profile/提示词/权限部分。
2. `test/round7a.js` — 新增 2 条回归：B1（forceRefresh 缓存一致性 + 派发 argv 联动）、重点②（`buildWriterCliEnv` PATH/零 key/零新增变量名）；补导入 `resetPermissionsProfileProbeCache`、`buildWriterCliEnv`。
3. `docs/handoff-qoder-r8-d2.md` — 本交付。
4. `tasks/BOARD.md` — 仅将 R8-D2 行状态改为 `待验收`。

未改：`project/run.js`、`leader.html`、`test/integration.js`、`workers/autoclaw.js`、其他适配器、`.env`、`~/.codex`（全程零读取）。

---

## 二、五个重点项结论

### ① 自检三态降级 —— 发现并修复 B1（P1），其余分支正确

**B1（P1，先复现后修）：`forceRefresh` 自检不写缓存 → 确认卡沙箱状态可与派发写手实际 argv 不一致。**

- 根因：`probeCodexPermissionsProfile` 原 `useCache = !forceRefresh && spawnSyncFn===spawnSync && !nodeRuntime`，缓存的「读」与「写」都 gated 在 `useCache` 上。`forceRefresh:true` 时 `useCache=false`，重探的新结果**不落缓存**。而草稿创建走无 forceRefresh（结果入缓存），修订草稿走 `resolveWriterSandboxStatus({forceRefresh:true})`（`project/run.js:2136`，新结果只用于渲染确认卡、不入缓存），派发时 `start()` 调 `getWriterSandboxStatus()`（`workers/codex.js:1092`，无 forceRefresh）**读旧缓存**。
- 危险方向复现（假 codex 脚本 + 真实 spawnSync，行为由 mode 文件切换）：
  ```
  创建时自检 supported = false (缓存)          # 确认卡此时：workspace-write + 风险行
  修订 forceRefresh supported = true           # 确认卡改显示：仅项目目录(profile)、移除风险行
  派发实际 writerSandboxMode = workspace-write  # 写手实际：--sandbox workspace-write（可读家目录/他项目）
  派发 argv 含 --sandbox = true | web_search live = false
  >>> 复现成功：确认卡显示仅项目目录，但写手实际 workspace-write
  ```
  即用户按「仅项目目录、无风险」的确认卡点了确认，写手却以 workspace-write 运行（可读取本机其他项目聊天记录）。真实可达路径：系统负载下自检 spawnSync 偶发超时（exec/sandbox 6s 上限）使创建时 supported=false、修订时恢复 true；或会话中途 codex 二进制/Node 路径变化。
- 修复：`canCache = spawnSyncFn===spawnSync && !nodeRuntime`（仍排除假适配器/自定义 runtime）；`useCache = canCache && !forceRefresh` 只管「读」；两处 `profileProbeCache.set` 改 gated 在 `canCache`，使 forceRefresh 也「写」。修复后 forceRefresh 的新状态落缓存，派发与确认卡收敛一致。
- 修复后复现脚本输出：`派发实际 writerSandboxMode = permissions_profile｜含 --sandbox = false｜web_search live = true`（未再分歧）。
- 回归：`R8-D2 B1 回归`（test/round7a.js）断言 forceRefresh 后无 forceRefresh 读取拿到新状态，且派发 `writerSandboxMode==='permissions_profile'`、argv 无 `--sandbox`、含 `web_search="live"`。

**其余降级分支核验通过（无 bug）：**
- `read-only` 恒 `web_search="disabled"`（`buildCodexProjectArgv` read-only 分支）。
- `usePermissionsProfile:false`（profile 整体降级）→ `--sandbox workspace-write` + `web_search="disabled"`，保留旧 P0-2 风险行。
- `enableWebSearch:false`（仅联网降级）→ 保持 profile + `web_search="disabled"`。
- `start()` 中 `writerWebSearchEnabled = useProfile && status.webSearchEnabled`，降级后无任何分支仍传 `web_search="live"`。
- 三态自检（全过/仅联网降级/仅自查降级/全量降级）已有 R8-D 单测覆盖，本次复跑全过。

### ② buildWriterCliEnv 补 PATH —— 无 bug，补回归（此前零覆盖）

实测（合成 nvm 家目录 runtime + 禁读目录 runtime）：
- 环境变量名仅 `HOME,LANG,PATH,TEMP,TMP,TMPDIR`（沿用 `buildProjectCliEnv`），**零新增变量名、零 key/代理变量**。
- 安全 Node bin（`~/.nvm/versions/node/vX/bin`）补入 PATH；该目录同时通过 `isSafeRuntimeReadDir` 且已在 profile `readPaths` 中（`probeNodeRuntimePaths` 用同一安全校验推入），**PATH 与读取白名单一致，不构成绕开**。
- `.ssh`/`.codex` 下的 bin 被 `isSafeRuntimeReadDir` 拒绝，**不入 PATH**。
- 边界靠沙箱而非 PATH：即便 PATH 含某目录，profile 文件系统白名单独立强制，沙箱外读取仍被拒。
- 回归：`R8-D2 重点②回归` 锁定上述保证。

### ③ 写手能否跑任意命令 —— 边界靠沙箱而非提示词，边界足够

- 写手经 codex shell 工具确可执行任意命令，但约束来自 **permissions profile 沙箱**（`:root=none`、`:minimal=read`、`/private/tmp=none`、仅项目目录 write、Node/OpenSSL 只读、`network={enabled=false}`）+ **轮前/任务前快照事后拦截**，提示词只是纵深防御。argv 严禁 `--yolo/bypass`（单测断言）。
- 家目录/他项目标记不可读、命令行 curl 失败由 R8-D 真实 Codex 集成用例证明（`RUN_REAL_CODEX=1`，本行按规则未跑）；本次默认集成与单测复跑全过。
- 剩余风险（P2，记录不修）：
  - 写手自查跑的是确认卡确认过的命令，但若写手**自行改写 package.json test 脚本后自跑**，该自跑不受「测试配置指纹暂停」门禁（指纹门禁只拦主程序测试）；仍被沙箱限制在项目目录内，爆炸半径受控。
  - `web_search` 查询内容仅靠提示词约束（搜索在 OpenAI 侧执行，本机沙箱无法约束查询体），属 R8-D 设计已知残余风险。

### ④ 测试结论只认程序退出码 —— 通过，无 bug

- `testPassed` 取自 `roundRecord.testResult.passed`（主程序 `runProjectTests` 在 sandbox-exec 的真实退出码，`project/run.js:3285`）；`reviewPassed` 取自独立复核 `revRes.verdict`。完成需 `testPassed && reviewPassed && allAcceptanceEvidenced`（`project/run.js:3329`）。
- 独立复核入参为 `diff + acceptance + testResult`（`runIndependentReview`，`project/run.js:3225`），**不含写手自述**；写手 `res.text` 仅流向 `task.resultText`/`depConclusions`，不参与判定。写手自跑测试的自述不影响终判。

### ⑤ 自检调用次数与耗时 —— 零额度消耗；主进程阻塞为 P2

用真实 codex 0.171.0 实测 `probeCodexPermissionsProfile`（空 `CODEX_HOME` + `buildProjectCliEnv` 剥离全部 key → **零模型/API 调用、零 ChatGPT 额度**，与 `RUN_REAL_CODEX` 模型写手集成用例性质不同，本行未跑后者）：
- 每次自检 3 次本地 spawnSync：`exec`（配置校验，空 prompt 快速退出）≈280ms + `sandbox`（隔离实测）≈128ms + `sandbox`（npm test 自查）≈399ms，合计 ≈0.8s；冷启动首次 ≈1.7s。
- 缓存键 `bin+readPaths+npmBin`，会话内命中缓存 0ms；`forceRefresh` 重探 ≈0.6s 并（修复后）更新缓存。触发点：首次草稿创建 + 每次修订（forceRefresh）；派发读缓存不重探。
- P2（记录不修，R7-G 既有）：spawnSync 在 Electron 主进程同步阻塞 ≈0.6–1.7s/次，修订频繁时 UI 短暂卡顿。

---

## 三、其他观察（P2，记录不修）

- O-1：运行态横幅（`leader.html:830–846`）显示联网/自查的降级**状态**（「不联网」「不自查」）但**未渲染降级原因**；原因仅在确认卡草稿与 PROJECT.md 展示。与 R8-D 交付「运行态横幅展示降级原因」表述略有出入，功能不受影响。
- O-2：自检 1 依赖 `CONFIG_REJECT_RE` 匹配 codex 配置报错措辞；若非配置错误恰含 "invalid value" 等词可能误触发降级（仅安全方向，丢能力不丢安全）。0.171.0 实测正常。
- O-3：`getWriterSandboxStatus`/`resolveWriterSandboxStatus` 对缺失字段用 `!== false` 默认启用联网/自查；真实自检恒返回显式布尔，当前无影响（鲁棒性备注）。

---

## 四、测试与验收结果

- 单元 `npm test`：**166 passed, 0 failed**（基线 164 + 本次 2 条回归）。
- 集成（默认）`npm run test:integration`：**39 passed, 0 failed, 5 skipped**（与基线一致；R8-D 真实 Codex 用例默认跳过，本行未设 `RUN_REAL_CODEX`）。
- 收尾：无残留 codex 进程（`pgrep -fl codex` 空）、无残留 probe 临时目录；复现用假 codex 脚本与合成目录已删除。
- 禁止项遵守：未读 `.env`/`~/.codex`/任何凭证；未改 `workers/autoclaw.js` 及其他适配器；未做真实模型调用。

## 五、剩余风险与建议

- B1 已修并配回归；建议下一轮真机（R8-D3）在负载/修订场景复核确认卡与派发一致性。
- P2 观察（主进程阻塞、运行态横幅缺原因、自查指纹门禁范围、web_search 查询体残余风险）留待 Muse 裁定是否排期。