## 起因

R9-F 复核（`docs/review-r9-f.md`）判 F-P0-1 是接线前最大的洞：旧的 `project/test-runner.js` 里的 `runProjectTests` 会自己拷一份过滤副本、动态拼 profile，并且测试命令来自**候选**的 `package.json`。这等于把「测试怎么跑」交给写手决定——写手把 `scripts.test` 改成 `node -e ""` 就能自证清白。同一轮里还有三条要一起关：

- **F-P0-1 A**：宿主若用 `git diff` 做候选比对，`git` 会在候选副本里执行（`.gitattributes` 的 filter、hooks、`core.fsmonitor` 都能借机跑写手的命令）。宿主必须自己算 diff，绝不把 git 放进候选目录。
- **F-P0-1 B**：候选改了可执行配置类文件（`package.json`、`*.config.*`、`Makefile`、`.github/workflows`、`.devcontainer`…）就等于能改测试/打包/CI 的实际行为，这类改动必须回到老板面前点头，不能由 AI 自己放行。Muse 裁定 F-P0-1 取 A+B 两条：A 由 R9-G 交付 `scripts/sandbox/test-runner.sb`，B 由本行做闸门标记。
- **F-P1-5**：凭证可能被模型顺手写进项目文件、随 diff 一起发布；发布前必须对候选做字面量/令牌特征扫描，命中就拒绝发布，且扫描结果不能把明文回显到日志或界面。
- **F-P1-1**：受保护路径只做字面字符串比对，可被大小写变体（`.SSH`）、NFD 文件名、硬链接、`sub/../.ssh` 父目录穿越绕开。闸门是第一层，profile 是第二层，第一层必须先折叠归一化。
- **J-P2-4**：`node_modules` 相关规则会阻断沙盒内的 `npm install`，所以依赖不能承诺「候选沙盒里现装」：候选改依赖只能标「需确认 + 宿主按清单重建」。

因此本行新建一个闸门：输入「冻结暂存目录 + 已验收基线」，输出发布判定与确认卡，**不接入 `project/run.js`、不改界面**，接线留给 R9-W4。

## 改了什么

### `project/candidate-gate.js`（新）

闸门主体，纯 Node、零界面依赖、零模型调用。按六条要求分段：

| 问题 | 文件与根因 | 修法 | 回归测试 |
|---|---|---|---|
| ① 测试命令可能由候选决定 | `project/test-runner.js:runProjectTests` 从候选 `package.json` 取 `scripts.test`；候选改一行就能让测试空转。 | `deriveBaselineTestPlan({ baselineDir })` 只读**基线**的 `package.json`，`parseTestCommand` 解析后要求恰好一条步骤，且可执行文件不能是 `npm`/`npx`/`yarn`/`pnpm`/`bun`/`corepack`/shell（这些会回头再读候选的 scripts）；失败码 `NO_BASELINE_TEST_SCRIPT` / `INVALID_BASELINE_TEST_COMMAND` / `UNSUPPORTED_TEST_EXECUTABLE`，全部 fail-closed。候选的 `scripts` 只作为「可执行配置改动」进确认卡。 | R9GATE-1（基线命令优先、候选 `node evil.js` 只算配置改动、`testPlan.source='baseline'`）、R9GATE-19（真沙盒里候选 `scripts.test=evil.js` 全程没被执行，`$HOME/evil-marker` 不存在） |
| ② 可执行配置改动没人拦 | 原先没有任何「这是可执行配置」的判断，候选改 `jest.config.js`/`Makefile`/workflow 与改普通源码等价。 | `classifyExecutableConfigPath(rel)` 分六类：`package-management`（`package.json` + 五种锁文件）、`ci-config`（`.github/**`、`.gitlab-ci.yml`、`.circleci/**`）、`dev-environment`（`.devcontainer/**`）、`repo-config`（`.gitmodules`、`.gitattributes`）、`build-config`（`Makefile`/`Dockerfile`/compose/`tsconfig*`/`build.rs`/`.cargo/config.toml`）、`tool-config`（任意 `*.config.{js,cjs,mjs,ts,cts,mts,json,yaml}`）、`test-config`（`.mocharc*`、`pytest.ini`、`conftest.py`、`tox.ini`、`setup.py/cfg`、`pyproject.toml`）。`evaluateCandidate` 只对 diff 里 `status !== 'unchanged'` 的条目（新增/修改/删除都算）上确认卡，`status` 升为 `needs-owner`，`requiresOwnerApproval=true`。 | R9GATE-2（七类文件精确命中、`src/app.js` 与 `README.md` 判 null）、R9GATE-3（只改源码 → `pass`、`requiresOwnerApproval=false`） |
| ③ 发布前没有凭证扫描 | 没有任何环节检查候选里是否写着宿主凭证；模型把 key 写进文件会随发布一起出去。 | `collectHostSecrets({ env })` 只取名字以 `API_KEY`/`APIKEY`/`ACCESS_KEY`/`ACCESS_TOKEN`/`AUTH_TOKEN`/`_TOKEN`/`_SECRET`/`SECRET_KEY`/`PASSWORD`/`PASSWD`/`_KEY` 结尾且值 ≥12 字符的变量（去重，上限 50），不读文件、不读 keychain。`findCredentialLeaks(candidateDir, { secrets })` 逐文件（≤2MB、跳过二进制/受保护/超大/硬链接）做两件事：命中宿主密钥**字面量**记 `kind:'literal'`；命中九类令牌特征记 `openai_sk` / `github_token` / `aws_access_key` / `private_key` / `google_api` / `slack_token` / `jwt` / `npm_token` / `gitlab_token`。findings 只带 `{path, kind, line, secretPreview:'[REDACTED]'}`，明文永不进返回值。命中即 `blocked` + `CREDENTIAL_LEAK`。 | R9GATE-5（blocked、`secretPreview='[REDACTED]'`、`JSON.stringify(res)` 不含明文）、R9GATE-6（四类特征命中且带行号）、R9GATE-7（`process.env.API_KEY`、`sk-your-key-here`、`AKIA-EXAMPLE-NOT-REAL`、`ghp_short` 零误报）、R9GATE-22（只收够长的密钥类变量并去重） |
| ④ 受保护路径可被绕过 | 旧逻辑按字面段名比对，`.SSH`、NFD 形式的 `café.key`、`sub/../.ssh/id_rsa`、硬链接、符号链接都能过。 | `normalizeComparablePath(raw)`：反斜杠→`/`、NFC 归一化、消解 `.`/`..`、整体 `toLowerCase()`。`matchProtectedPath(rel)` 在此 key 上判：受保护目录段（`.git`/`.ssh`/`.aws`/`.gnupg`/`.my-agent`/`.husky`/`.idea`/`.vscode`）、`.qoder*`、`.yarnrc*`、受保护文件名（`.npmrc`/`.netrc`/`.pypirc`/`.pnpmfile.cjs`/`.mcp.json`/`.envrc`/`id_rsa` 等）、`.env` 家族（放行 `.env.example`/`.sample`/`.template`/`.dist` 四种模板），以及调用方传入的自定义清单（同样归一化后按前缀比）。`walkTree` 对受保护项**只记录不读内容**；符号链接只记录不跟随；`nlink>1` 记硬链接；超限记 `FILE_TOO_LARGE`；连同 `INVALID_PACKAGE_JSON` 一起都在 `blockedCodes` 里。 | R9GATE-8（`.SSH`/`sub/../`/反斜杠归一、`.ENV` 与 `.GIT/hooks/pre-commit` 命中、`.env.example` 放行）、R9GATE-9（NFD 文件命中 NFC 清单）、R9GATE-10（符号链接 fail-closed、不泄露目标内容）、R9GATE-11（硬链接 fail-closed）、R9GATE-14（候选 `package.json` 非法 JSON）、R9GATE-21（超大文件不敢放行） |
| ⑤ 依赖变更没有重建口径 | 候选改依赖后没人标「宿主重建」，也说不清沙盒里能不能装包。 | `compareDependencies(b, c)` 逐组比 `dependencies`/`devDependencies`/`optionalDependencies`/`peerDependencies`，并检测 `overrides`/`resolutions`/`packageManager`/`workspaces`/`engines` 的安装配置变化；`evaluateCandidate` 再从 diff 检测五种锁文件 → `lockfileChanged`。`requiresHostRebuild = changed || installConfigChanged || lockfileChanged`，命中即 `needs-owner` + `DEPENDENCIES_CHANGED`，返回值常带 `installAllowed:false` 与 `dependencyPolicy`（「依赖由宿主在冻结前按已验收清单预装……沙盒内不装包」）。 | R9GATE-12（新增 `is-odd` → 精确清单 `{name,group,from:null,to:'3.0.1'}`、`installAllowed=false`）、R9GATE-13（只改 `package-lock.json` 也算、需宿主重建） |
| ⑥ 测试不在沙盒里跑 / 宿主跑 git | 旧路径自己拼 profile；宿主比对候选时可能调用 `git`。 | `runGateTests` 前置检查 `sandbox-exec` 存在（否则 `ISOLATION_UNAVAILABLE`，绝不退化为直接执行）→ `generateTestRunnerProfile`（复用 `scripts/sandbox/gen-profile.js`，以 `scripts/sandbox/test-runner.sb` 为 base，`outputPath` 写在 `SANDBOX_TMP`）→ 取基线命令 → 清洗环境（只留 `PATH`/`HOME=SANDBOX_TMP`/`TMPDIR`/`npm_config_cache`/`LANG`，无任何 `*_KEY`/`*_TOKEN`/代理变量）→ `spawn('/usr/bin/sandbox-exec', [...sbArgs, NODE_BIN, ...argv], { cwd: PROJECT_DIR, detached:true })`。超时（默认 90s）对整个进程组 `SIGKILL`；stdout/stderr 各截 20k 并做脱敏。diff 由 `diffTrees` 用自算 sha256 完成，**源码里没有任何 git 调用**。 | R9GATE-15（失败退出码 1、`-f` 与 `PROJECT_DIR=` 参数、`cwd=候选`、`HOME=SANDBOX_TMP`、凭证变量 undefined）、R9GATE-16（超时 → `timedOut` + `kill`）、R9GATE-17（无 `sandbox-exec` → 零 spawn）、R9GATE-18（真沙盒：写候选目录/读 `/private/etc/hosts`/`net.connect` 全被拒，`git` 不在参数里）、R9GATE-23（源码无 `git` 调用） |
| ⑦ 确认卡缺固定残余风险文案 | 确认卡还没有统一口径，老板看不到「发布后这一步不在沙盒里」。 | `RESIDUAL_RISK_TEXT = '发布后你自己运行项目代码，这一步不在沙盒里。'`；`buildConfirmationCard(res)` 固定输出改动计数、可执行配置清单、依赖口径、凭证扫描结果、受保护路径命中、测试结果，最后一行永远是这句文案。 | R9GATE-20（文案逐字相等、出现在 `card.lines`、卡片含「改动」「测试」） |
| ⑧ 候选 diff 依赖外部工具 | 没有宿主侧的树比对实现。 | `walkTree` 逐条 `lstat`（符号链接不跟随、受保护不读、硬链接标记、超限标记、`readdirSync` 排序保证稳定），`diffTrees` 按归一化相对路径比 sha256 → `added`/`modified`/`deleted`/`unchanged`。 | R9GATE-4（三类状态 + 64 位 hex 散列、新增项 `baselineHash=null`） |

返回结构：`{ status, ok, releaseAllowed, requiresOwnerApproval, reasons[], diff, executableConfigFiles, dependencyChanges, credentialFindings, protectedFindings, symlinks, hardlinks, installAllowed, dependencyPolicy, test, testPlan, confirmationCard }`，状态优先级 `blocked > test-failed > needs-owner > pass`。

### `test/r9-gate.js`（新）

先写测试再实现：落盘时立刻跑 `node test/r9-gate.js`，得到 `Error: Cannot find module '../project/candidate-gate'`（红），再写实现转绿。23 条用例即上表最后一列，其中 R9GATE-15/16/17 用注入的假 `spawnFn` 校验参数与 fail-closed 分支，R9GATE-18/19 用真 `sandbox-exec` 跑夹具，验证「能跑通、越界被拒、候选 scripts 不执行、环境已清洗、输出已脱敏」。

### `test/unit.js`

只加一行接入（改前重读，避免与 R9-W1 对同一文件的并发改动冲突）：

```js
await require('./r9-gate').runRound9GateTests(test);
```

## 验证

修改实现前先记录红：`node test/r9-gate.js` 报模块缺失。实现后逐层转绿。

- `node test/r9-gate.js`：23 通过，0 失败。
- `npm test`：222 通过，0 失败（R9-K 后基线 199 + 本行 23）。
- `env -u ELECTRON_RUN_AS_NODE npm run test:integration`：41 通过，0 失败，7 项真实服务/本机 CLI 用例按默认设置跳过（与基线一致）。
- 全程零真实模型调用；凭证只从进程环境取值用于字面量比对，测试输出里的令牌在断言前已被替换为 `[REDACTED]`。

## 已知边界（留给 R9-W4 / 后续复核）

1. 本行**不接线**：`project/run.js`、界面、`workers/` 都没动，「冻结暂存 → 闸门 → 异厂复核 → 发布」的编排由 R9-W4 接。
2. 基线测试命令目前只接受单步、且不接受 `npm|npx|yarn|pnpm|bun` 这类会回头读候选 `package.json` 的可执行文件；基线的 `scripts.test` 若写成 `npm test`，闸门会返回 `UNSUPPORTED_TEST_EXECUTABLE`（这是刻意的，宁可不跑也不让候选决定命令）。
3. `node_modules` 与 `.git` 不进内容 diff：`.git` 命中的是受保护路径规则（直接 blocked），`node_modules` 按 J-P2-4 由宿主预装并跳过。
4. 凭证扫描是字面量 + 已知特征，不做熵检测；文档里整段贴 PEM 头部也会被判命中——对发布闸门而言宁可误拦（fail-closed），复核时如果觉得噪音大再加白名单。
5. 真沙盒用例依赖 macOS 的 `sandbox-exec`；非 macOS 环境下这些用例会以 `ISOLATION_UNAVAILABLE` 走 fail-closed 分支，不会静默降级成无沙盒执行。
