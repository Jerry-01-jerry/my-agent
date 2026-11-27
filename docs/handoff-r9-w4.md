# R9-W4 交付：一期接线④（接进 app · 实验开关，默认关）

执行者：Gemini（Antigravity · Gemini 4 Neon，推理 High）｜2026-11-26

## 起因

R9 一期三个独立安全基件已全部验收完成：
- **R9-W1**（`workers/sandbox/launcher.js`）：Qoder 沙盒写手启动器（`prepare → probe → launch → stopAndWait → freeze → dispose`）+ 31 项 `sysctl-name` 白名单 + 只读冻结暂存（`0500/0400`）+ 孤儿进程扫描未清时保持代理端口拒绝（F-P2-7）。
- **R9-W2**（`project/candidate-gate.js`）：测试与发布闸门（`test-runner.sb`、可执行配置清单、凭证字面量/模式扫描、大小写折叠+NFC/NFD 受保护路径、依赖宿主重建清单、固定残余风险文案），并遗留一项接线要求：**当基线 `package.json` 的 `scripts.test` 写成 `npm test` 或 `npm run <x>` 时，宿主必须只从已验收基线 `package.json` 展开出实际可执行命令交给闸门，绝不读候选**。
- **R9-W3**（`workers/sandbox/tun-detect.js`）：Clash TUN / Fake-IP（`198.18.0.0/15`）检测与老板一次性网络指纹信任，并附三条给 R9-W4 的接线契约（`docs/handoff-r9-w3.md`）：① 每次启动前必须重新 `evaluate()`，不把 `decision` 当长期授权缓存；② 开关默认关闭并明示「信任的是一台机器此刻的 Fake-IP 环境，换网/改 DNS 会自动失效」；③ 仅在 `verdict === 'fake_ip'` 且老板字面量 `confirm === true` 时 `grant`，信任记录落独立 `0600` 文件、不写进 `config.json`。
- **R9-I2 约束**（`docs/review-r9-i2.md`）：代理建立前收到 FIN 一律视为放弃，只读半关闭客户端不支持，需写进代码注释与确认卡。

R9-W4 的目标是将上述三件安全基件正式接进应用项目模式，作为默认关闭的实验开关「**Qoder 沙盒写手（实验）**」，严格锁定 7 步执行顺序（`快照 → 启动器 → 写手 → 冻结 → 闸门测试 → 异厂复核 → 发布`），且关闭时完全不影响现有 Codex 写手路径。

---

## 改了什么

严格遵守任务板文件范围，仅改动/新增以下 7 个代码与测试文件（外加本交付文件与看板状态），**未碰** `test/unit.js`、`leader-preload.js`、`leader.js`、`project/spaces.js`、`config.json` 及 W1/W2/W3 原模块，未读/未写 `.env` 及任何登录凭证文件，零真实模型调用。

### 1. `workers/qoder-writer.js`（新增，1426 行）
封装 Qoder 沙盒写手的一期接线适配层（代码头部注释写明 R9-I2 代理约束「建立前 FIN 视为放弃，只读半关闭客户端不支持」）：
- **常量与文案导出**：`PROXY_PRE_ESTABLISH_FIN_CONSTRAINT`、`TUN_TRUST_SCOPE_NOTICE`、`RESIDUAL_RISK_TEXT`、`EXPERIMENTAL_QODER_WRITER_META`。
- **Electron `process.execPath` 规避**：`resolveNodeBin` / `resolveNpmBin` 解析系统 `node`/`npm` 绝对路径，避免在 Electron 主进程中误把 Electron 可执行文件传给 `test-runner.sb`。
- **W2 遗留 · 基线测试命令宿主侧展开**：
  - `expandBaselineTestCommand({ baselineDir, requestedCommand })`：仅读取已验收基线 `baselineDir/package.json`（绝不读候选），对 `npm test` / `npm run <script>` 做最多 6 层展开；遇到循环（`BASELINE_TEST_SCRIPT_CYCLE`）、`pre*`/`post*` 钩子（`UNSUPPORTED_TEST_HOOKS`）、超深或展开后仍为 `npm`/`npx`/`sh` 等非白名单可执行文件时一律 fail-closed 拒绝。
  - `evaluateFrozenCandidateWithBaseline(...)`：对未改动的真实 `baselineDir` 与 `frozen.stagingDir` 运行 `evaluateCandidate({ runTests: false })` 以确保**不产生任何 `package.json` 假 diff**；随后仅当展开命令与原基线 `scripts.test` 不同时，在 `os.tmpdir()` 构造极小临时 `syntheticPlanDir`（内仅含展开后的 `package.json`）供 `runGateTests` 读取测试命令，在 `test-runner.sb`（`copiesRoot = stagingRoot`）内对只读 `0500/0400` 的 `frozen.stagingDir` 真跑测试，结束后 `finally` 清理临时目录。
- **W3 三条接线契约 + 独立 `0600` 信任落盘**：
  - `createTunTrustStore({ filePath, gate })`：原子写入独立 `0600` 文件（`O_CREAT | O_EXCL | O_NOFOLLOW` + 临时文件 `renameSync` + `chmod 0600`），加载时严格核验非符号链接、常规文件、当前 UID、权限严格 `0600`（否则 fail-closed 拒绝）；订阅 `gate.onRevoke` 在换网/改 DNS/网络变干净时自动删除磁盘文件；`restoreFromDisk` 要求字面量 `confirm === true`。
  - `runSandboxedWriteAndFreeze` 每次启动写手前重新调用 `tunTrustGate.evaluate()`，再通过 `applyTrustToLauncherSpec(baseSpec, tunDecision)` 把 `trustFakeIp` 显式落为布尔值，绝不复用草稿缓存。
- **沙盒目录布局与安全发布**：
  - `ensureSandboxAppDataLayout`：在独立 `0700` 目录（`<realpath(userData)>/r9-sandbox`）下维护 `copies/`、`baselines/`、`staging/`、`sandbox-home/`、`sandbox-tmp/`，规避 `userData` 本身 `0755` 触发 `gen-profile.js` 的 `BAD_MODE`。
  - `copyAcceptedBaselineToSandbox`：跳过 `.git`、符号链接与大/敏感项，将已验收基线复制到隔离副本与基线快照副本（写手绝不碰真实项目目录）。
  - `buildUnifiedDiffFromFrozen`：纯 Node 基于基线→冻结暂存构建 unified diff（零 `git` 调用）供异厂复核。
  - `publishFrozenToBinding`：发布前再次调用 `verifyFrozenStaging(frozen)`、`revalidateBinding(binding)`、`verifyWorkingTreeMatchesSnapshot(binding, baselineSnapshot)` 与受保护路径复查，随后以 `writeSafeFileAtomic` / `deleteSafeFile` 将冻结暂存改动原子写入真实项目目录。
  - `runSandboxedWriteAndFreeze`：按 `launcher → writer → freeze` 执行并记录 `stages`；若 `stopResult.orphanCheckPassed === false`（孤儿进程未清），直接返回 `ORPHANS_REMAINING`、`frozen: null` 且保持端口拒绝（F-P2-7）。

### 2. `workers/index.js`（修改，283 行）
- 保持 `UNINTEGRATED_WORKERS` 仍含 `'qoder'`，且实验开关默认 `false` 时 `getExecutor('qoder')` 仍返回 `null`（完全兼容既有 `test/round7c.js` 断言与 Codex 写手路径）。
- 新增实验写手目录 `EXPERIMENTAL_WRITER_CATALOG` 与只读/受控接口：`getSandboxWriter('qoder')`、`getSandboxWriterMeta('qoder')`、`isExperimentalQoderWriterEnabled()`、`setExperimentalQoderWriterEnabled(bool)`。

### 3. `project/run.js`（修改，4730 行）
- **默认关闭、零副作用**：`experimentalQoderSandbox` 默认 `false`；关闭时 `computeQoderSandboxStatus` 直接返回静态禁用 DTO，**零 TUN DNS 探测**，Codex 写手路径一字未改。
- **异厂复核强制隔离**：`runIndependentReview` 与 `computeReviewerStatus` 在写手为 `qoder`（`alibaba` 系）时强制排除 `qoder` 及阿里系 `codebuddy` 模型，严禁同厂复核。
- **草稿与运行状态扩展**：新增 `setExperimentalQoderSandbox(enabled)`、`refreshQoderSandboxStatus()`、`grantTunTrust({ confirm })`、`revokeTunTrust(reason)`（原同步 `updateDraft` 签名保持同步不变，兼容 `test/project.js:882`）；`sanitizeDraft` / `sanitizeAction` / `sanitizeRun` 透出脱敏的 `qoderSandbox`、`pipelineStages`、`gateResult`、`candidate_gate_approval` 字段（零明文凭证/原始内网指纹）。
- **严格 7 步管道**（`executeProjectLoop` 内 `if (run.experimentalQoderSandbox)` 分支）：
  1. `snapshot`：轮前创建快照；
  2. `launcher`：实时重算 TUN 信任 → 启动器 `prepare` + `probe`；
  3. `writer`：在 `0700` 隔离副本中运行 Qoder 沙盒写手 → `stopAndWait`（撤销代理 + 孤儿扫描）；
  4. `freeze`：`launcher.freeze()` 冻结候选到 `0500/0400` 只读暂存并完整性复验；
  5. `gate`：`evaluateGate` 在 `test-runner.sb` 中用基线展开命令跑测试 + 静态闸门扫描；命中凭证/受保护路径等 `blocked` 时**立即中止，严禁送外部复核、严禁发布、状态与日志零明文**；
  6. `review`：基于纯 Node 冻结 diff 送异厂独立复核（复用既有额度暂停/重试逻辑）；
  7. `publish`：测试通过 + 异厂复核通过 + 闸门放行后，若 `requiresOwnerApproval`（`needs-owner`，含可执行配置或依赖改动）则暂停弹出 `candidate_gate_approval` 确认卡（列出可执行配置清单、TUN 状态、R9-I2 约束、残余风险文案），老板拒绝则不写入真实项目，批准后通过 `publishFrozenToBinding` 原子发布并刷新 `computeDiff` 以支持一键撤销上一轮。
- **清理兜底**：`finally` 中调用 `writeRun.cleanup()`（孤儿未清时由 launcher 保持端口拒绝）。

### 4. `main.js`（修改，2174 行）
- 初始化独立 `0700` 沙盒数据根目录 `<realpath(userData)>/r9-sandbox` 与独立 `0600` TUN 信任文件 `tun-fakeip-trust.json`（绝不写 `config.json`），构建 `sharedWorkerRegistry` 注入 `spacesManager` 的 `runtimeDeps`（测试模式挂至 `global.__MY_AGENT_TEST_SERVICES__` 供集成测试检查）。
- 订阅 `qoderSandboxWriter.onTunRevoke`，换网/改 DNS 自动撤销时主动刷新当前空间确认卡状态。
- `leader:updateDraft` 升级为 `async` 处理器（保持原无新字段调用完全兼容）：
  - 处理 `tunTrustAction`（`'refresh'` / `'revoke'` / `'grant'`）：`'grant'` 先实时重检，非 `fake_ip` 直接返回 `TRUST_NOT_APPLICABLE`；确认 `fake_ip` 后弹出宿主原生确认弹窗（含 W3 范围文案与 R9-I2 代理约束），用户确认后重验 scope 并以字面量 `confirm: true` 写入 `0600` 独立文件。
  - 处理 `experimentalQoderSandbox` 实验开关切换并同步刷新确认卡状态。
- `leader:resolveAction` 为 `candidate_gate_approval` 提供专属原生确认框，展示可执行配置文件清单与残余风险文案。

### 5. `leader.html`（修改，2171 行）
- 项目确认卡新增默认未勾选的实验开关 `#proj-qoder-sandbox-toggle`（「启用 Qoder 沙盒写手（实验，默认关；关闭时不影响现有 Codex 写手路径）」）及确认卡面板 `#proj-qoder-sandbox-panel`：
  - 展示：沙盒状态、网络/代理状态、TUN 实时信任状态、基线展开测试命令、可执行配置审批提示、W3 信任范围文案（`信任的是一台机器此刻的 Fake-IP 环境，换网/改 DNS 会自动失效`）、R9-I2 代理约束（`建立前 FIN 视为放弃，只读半关闭客户端不支持`）、固定残余风险文案（`发布后你自己运行项目代码，这一步不在沙盒里。`）。
  - 按钮 `#proj-tun-grant-btn` 仅在 `verdict === 'fake_ip' && !allowed` 时可点（正常网络/未知网络禁用）；已授信时显示 `#proj-tun-revoke-btn`；提供 `#proj-tun-refresh-btn` 手动重检。
- 运行横幅 `#project-action-banner` 适配 `candidate_gate_approval`，逐项展示可执行配置文件清单、TUN 状态、R9-I2 约束与残余风险，按钮文案为「批准并发布 / 拒绝发布 / 停止计划」。
- `PHASE_LABELS` 补齐 `launching` / `freezing` / `publishing`，`renderProjectRounds` 增加闸门徽标与可执行配置改动提示。

### 6. `test/r9-wiring.js`（新增，878 行）
新增 8 条独立可跑离线回归用例（`node test/r9-wiring.js`），严格遵循先红后绿：
- `R9W4-1`：实验开关默认关闭，`UNINTEGRATED_WORKERS` 仍含 `qoder`，`getExecutor('qoder') === null`，Codex 写手路径不受影响且零 TUN 探测。
- `R9W4-2`：W2 遗留——多级 `npm test → npm run test:unit → node test/unit.js` 展开、循环/shell/pretest 钩子 fail-closed、真 `test-runner.sb` 下仅跑基线展开命令且未改 `package.json` 时零假 diff，候选篡改 `scripts` 时绝不执行且标 `needs-owner`。
- `R9W4-3`：W3 三条接线契约 + 独立 `0600` 信任文件（clean 禁授、`confirm !== true` 必拒、`0600` 权限落盘、`0644` 拒读、换网改 DNS 自动撤销并删除 `0600` 文件）。
- `R9W4-4`：完整 7 步顺序 `['snapshot','launcher','writer','freeze','gate','review','publish']` + 启动前重新 `evaluate` TUN + 禁 Qoder 同厂复核（强制选异厂 DeepSeek）+ 发布后一键撤销还原。
- `R9W4-5`：凭证扫描硬拦截（`blocked`）——禁止发布、禁止送外部复核、状态 DTO 与日志零明文泄露。
- `R9W4-6`：可执行配置改动（`needs-owner`）——暂停上确认卡（含 `jest.config.js` 清单、R9-I2 约束、残余风险），拒绝不发布、批准后发布。
- `R9W4-7`：孤儿进程未清（`ORPHANS_REMAINING`）——保持代理端口拒绝、禁止冻结与发布（F-P2-7）。
- `R9W4-8`：R9-I2 约束代码注释与确认卡常量核验。

### 7. `test/integration.js`（修改，3934 行）
- 注入离线确定性 TUN 测试双（确保集成测试零真实 DNS），新增 `R9-W4 集成` 用例：
  - 验证默认确认卡实验开关未勾选、隐藏沙盒面板、保持原 Codex 写入提示；
  - 验证开启实验开关后确认卡完整显示沙盒/网络/TUN/基线展开命令/可执行配置说明/W3 文案/R9-I2 约束/残余风险，且 clean 禁用授权按钮、fake_ip 启用授权按钮；
  - 验证 `candidate_gate_approval` 暂停横幅展示可执行配置清单、R9-I2 约束、残余风险及「批准并发布」按钮；
  - 验证真 IPC `leader:updateDraft { tunTrustAction: 'grant' | 'revoke' }`：clean 返 `TRUST_NOT_APPLICABLE` 不落盘，fake_ip 触发原生弹窗并写入独立 `0600` 文件且 `config.json` 字节完全未变，revoke 清除 `0600` 文件。

### 实现中发现并修复的缺陷
- **根因 → 修法 → 回归测试**：
  1. `project/run.js` 的 `grantTunTrust` 初版直接返回了 `qw.grantTunTrust` 的 `{ decision, publicStatus }` 包装对象，导致 IPC 返回里 `res.decision.trustFakeIp` 为 `undefined` 且暴露内部字段 → 改为统一返回脱敏后的 `granted.publicStatus` → 由 `test/integration.js` 的 `R9-W4 集成` 验证通过。
  2. `test/r9-wiring.js` 初版 `R9W4-1` 假 Codex `spawnFn` 未区分 `read-only` 负责人起草与 `workspace-write` 写手调用，且 `R9W4-4/5/6` 未隔离本机 `codex` 二进制 → 为 `R9W4-1` 补全 `read-only` 分支，为 `R9W4-4/5/6` 注入 `codexOptions: { binFinder: () => null }` 确保零真实 CLI 调用 → `node test/r9-wiring.js` 8/8 通过。

---

## 测试结果（全部离线，零真实模型调用，未读/未写 `.env`）

### TDD 红绿记录
- **红灯基线**（实现前运行 `node test/r9-wiring.js`）：`0 passed, 8 failed`（缺 `workers/qoder-writer.js`）。
- **绿灯验证**（全部接线完成后）：

| 命令 | 结果 | 备注 |
|---|---|---|
| `node test/r9-wiring.js` | **8 passed, 0 failed** | 新增 R9-W4 专属 8 条回归 |
| `node test/r9-proxy.js` | **54 passed, 0 failed** | R9-E/H/H2 代理全套 |
| `node test/r9-launcher.js` | **9 passed, 0 failed** | R9-W1 启动器与冻结暂存 |
| `node test/r9-gate.js` | **23 passed, 0 failed** | R9-W2 测试与发布闸门 |
| `node test/r9-tun.js` | **27 passed, 0 failed** | R9-W3 TUN 检测与一次性信任 |
| `node scripts/sandbox/probe-qoder.js` | **64 passed, 0 failed, 0 not-executed** | 290/290 子项，零模型调用 |
| `npm test` | **275 passed, 0 failed** | 含 3 条 `.env` 保护跳过 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | **42 passed, 0 failed, 7 skipped** | 含新增 `R9-W4 集成`；7 条真模型 opt-in 跳过 |

---

## 供 R9-W5 异厂复核与 R9-W6 真机验收关注点
1. **W2 基线命令展开**：`workers/qoder-writer.js` 的 `expandBaselineTestCommand` + `evaluateFrozenCandidateWithBaseline`（只在 `baselineDir/package.json` 展开，且对未改 `package.json` 的候选不产生假 diff）。
2. **W3 三条接线契约**：`createTunTrustStore` 独立 `0600` 落盘与 `O_NOFOLLOW`/UID/权限校验；`runSandboxedWriteAndFreeze` 启动前实时 `evaluate()`；`main.js` `leader:updateDraft` 原生确认框与 `confirm === true`；`leader.html` clean 禁授 + 换网自动撤销文案。
3. **7 步顺序与硬边界**：`project/run.js` `if (run.experimentalQoderSandbox)` 分支（`snapshot → launcher → writer → freeze → gate → review → publish`），凭证硬拦截不外送复核、可执行配置需老板确认、孤儿未清禁止冻结与发布、Qoder 写手严禁同厂复核。
4. **R9-I2 代理约束**：代码注释与确认卡/原生确认框均已明示「建立前 FIN 视为放弃，只读半关闭客户端不支持」。
5. **未做真实模型调用**：真机 V11 与令牌刷新观测留待 R9-W6 执行。
