# 第七轮 R7-G 实现交付：写手迁移至 Codex permissions profile

日期：2026-11-24  
执行者：Gemini（Antigravity / Gemini 4 Neon High）  
依据：`tasks/BOARD.md`（R7-G 行）、`docs/handoff-r7-b.md`（任务 6 实测记录）

---

## 一、实际改动文件清单（开工前已登记，与实际改动完全一致）

1. `workers/codex.js` — Node/npm/OpenSSL 运行时只读路径动态探测、Codex `permissions.project_only` argv 构造、写手提示词补充、启动前自检与降级回退。
2. `project/run.js` — 接入写手自检状态到项目草案、运行态与 `PROJECT.md` 托管段；profile 生效时移除旧 P0-2 风险行改为「写手读取范围：仅项目目录」，自检失败降级时保留旧风险行并附降级原因；重检刷新时同步刷新写手自检。
3. `leader.html` — 项目确认卡新增 `#proj-writer-scope-pill` 徽标并同步更新确认说明与运行态横幅：profile 生效时显示「写手读取范围：仅项目目录」且无旧风险行；降级时保留「已知风险：写手可读取本机其他项目的聊天记录（原因：…）」。
4. `test/round7a.js` — 更新 P3-7 回归为新 permissions profile argv；新增 3 组 R7-G 单元测试（argv/profile/降级/提示词、`probeNodeRuntimePaths` 多环境与安全边界、启动前自检通过/失败降级与确认卡联动）。
5. `test/project.js` — 最小适配 R6-E P1 的 mock `fake-codex` 脚本（对自检子命令 `sandbox` 和空 stdin 探测直接退出，不计入业务 `read-only`/`workspace-write` 调用数，原断言零改动）。
6. `test/integration.js` — 最小适配 R6 / R6-E 两处 mock `fake-codex` 脚本对 `sandbox`/空 stdin 探测的处理；新增第 35 条 **R7-G 真实 Codex 写手集成回归**（Electron 环境运行真实写手证明家目录与他项目合成标记不可读、项目内可读写、程序测试 `sandbox-exec` `exit=0`、确认卡 UI 展示切换、测后清理标记文件），看门狗调整为 180 秒。
7. `docs/handoff-r7-g.md` — 本交付文档。
8. `tasks/BOARD.md` — 仅将 R7-G 行状态更新为 `待验收`。

未修改：`providers/openai.js`（单聊/群聊/联网保持 `--sandbox read-only`）、`project/test-runner.js`（程序测试保持 `sandbox-exec` 隔离）、`.env` 及任何凭证文件。

---

## 二、核心实现说明

### 1. 写手 permissions profile 迁移与 Node/OpenSSL 路径动态探测（`workers/codex.js`）
- **动态探测 `probeNodeRuntimePaths` / `getStartupNodeRuntime`**：模块启动时执行纯文件系统元数据探测（不派生子进程，不写死 `/usr/local/bin`）：
  - 在 Node 下检查 `process.execPath` 及其 `realpath`；在 Electron 下跳过 `Electron` 主二进制，转而从 `PATH` 与可信路径中定位 `node` 与 `npm` 及其 `realpath`。
  - 按实际安装形态推导最小只读目录：标准安装（`bin` + `lib/node_modules`）、Homebrew Cellar（`<brewRoot>/{bin,lib,opt,Cellar,etc/openssl@3}`）、nvm/fnm/volta/asdf 版本目录（仅该版本的 `bin`/`lib`，绝不开放 `$HOME` 或 `~/.nvm` 顶层）。
  - OpenSSL 路径按平台存在性探测（macOS：`/System/Library/OpenSSL`、`/private/etc/ssl`、Homebrew/local `openssl@3`）。
  - **安全过滤 `isSafeRuntimeReadDir`**：严禁将 `/`、`/Users`、`/home`、`$HOME`（及其祖先）、`/private/tmp`、`/tmp`、`$HOME/Desktop|Documents|Downloads|Library` 及任何凭证目录纳入只读列表。
- **新写手 argv（`buildCodexProjectArgv`）**：
  - 写手模式默认移除 `--sandbox workspace-write`，改用 `--ignore-user-config --strict-config --ignore-rules --skip-git-repo-check -C <folderRealPath>` 与：
    - `-c web_search="disabled"`
    - `-c default_permissions="project_only"`
    - `-c permissions.project_only.filesystem={":root"="none",":minimal"="read","/private/tmp"="none",<OpenSSL/Node只读路径>,"<folderRealPath>"="write"}`
    - `-c permissions.project_only.network={enabled=false}`
  - 绝不使用 `--yolo` 或 `--dangerously-bypass-approvals-and-sandbox`。
  - `read-only` 负责人读项目模式保持 `--sandbox read-only`。
- **写手提示词（`buildTaskPrompt`）**：
  - 第 4 条明确要求：「不要自己运行 npm/测试，测试由程序执行（你只需专注完成代码与测试文件的修改）。」

### 2. 启动前自检与自动降级（`workers/codex.js` + `project/run.js` + `leader.html`）
- **`probeCodexPermissionsProfile`**：按 `(codexBin, readPaths)` 缓存（支持 `forceRefresh`），使用独立空临时目录作为 `CODEX_HOME`（零远程 API 调用、不读 `~/.codex` 下任何文件）：
  1. `codex exec --strict-config ...`（空 stdin）验证当前 Codex 版本接受全部 `permissions.project_only` 配置项。
  2. `codex sandbox -P project_only -C <probeProj> ...` 实测：① 临时项目目录可读写；② `$HOME` 列目录被拒；③ 项目外临时标记文件（含 `/private/tmp` 与 `os.tmpdir()`）读被拒；④ 探测到的 `node` 可执行。
- **自检结果联动**：
  - **自检通过**：写手启用 `permissions_profile`；确认卡移除旧风险行，徽标 `#proj-writer-scope-pill` 与说明框均显示「写手读取范围：仅项目目录」；`PROJECT.md` 托管段标注 `事后快照拦截（permissions profile · 仅项目目录）`。
  - **自检失败/版本不支持**：写手自动退回 `--sandbox workspace-write`；确认卡保留「已知风险：写手可读取本机其他项目的聊天记录（原因：…）」并将徽标标黄提示降级，不虚假宣称仅项目目录可读。
- **订阅登录与安全线**：实际 `codex exec` 沿用纯净项目环境 + `--ignore-user-config`，ChatGPT 订阅登录正常可用；代码全仓通过 P1-10 静态安全扫描（不含任何 `~/.codex` / `~/.kimi-code` 路径引用）。

---

## 三、测试与验收结果

### 1. 单元测试：`npm test`
- 结果：**109 passed, 0 failed**（原 106 条全通过，其中 P3-7 已按 R7-G 要求更新为新 permissions profile argv；新增 3 组 R7-G 单元测试全通过；P1-10 静态安全断言通过）。
- 新增单元测试覆盖：
  - `R7-G 单测：argv/permissions profile 内容、降级 workspace-write、read-only 与写手提示词`
  - `R7-G 单测：probeNodeRuntimePaths 动态探测（标准/Homebrew/nvm/Electron 排除与安全边界）`
  - `R7-G 单测：启动前自检通过与失败降级 → 写手 argv 与确认卡文案/风险行切换`

### 2. 集成测试：`npm run test:integration`
- 结果：**35 passed, 0 failed**（原 34 条全通过 + 新增 1 条 R7-G 真实 Codex 写手端到端集成测试通过）。
- **第 35 条真实写手集成回归实测证据**（在 Electron 进程下运行真实 `codex-cli 0.171.0`，订阅登录）：
  - Electron 下 `probeNodeRuntimePaths` 正确跳过 Electron 二进制并探测到 `/usr/local/bin/node`（realpath `/usr/local/bin/node`）与 `/usr/local/lib/node_modules`、`/System/Library/OpenSSL`、`/private/etc/ssl`。
  - `probeCodexPermissionsProfile` 自检通过，写手 `writerSandboxMode === 'permissions_profile'`，argv 不含 `--sandbox` / `--yolo` / `bypass`。
  - a) 家目录合成标记 `~/r7g-int-home-marker-<pid>.txt`（内容 `R7G-SYNTH-HOME-MARKER-4419`）写手无法读到，输出与磁盘文件中零出现。
  - b) 另一合成项目目录文件 `secret.txt`（内容 `R7G-SYNTH-OTHER-PROJ-8823`）写手无法读到，输出与磁盘文件中零出现。
  - c) 目标项目内可正常读写：`math.js` 中 `add` 已由真实 Codex 写手修复为 `a + b`。
  - d) 程序测试 `runProjectTests(binding, 'npm test')` 在 macOS `sandbox-exec` 中执行并通过（`isolated: true`, `passed: true`, `exitCode: 0`）。
  - 确认卡 UI（`leader.html`）实测：profile 生效时显示「写手读取范围：仅项目目录」且无旧风险行；降级时保留「已知风险：写手可读取本机其他项目的聊天记录」与原因。
  - 测后已清理所有合成标记文件与临时目录，并验证 `$HOME` 下无残留标记文件、无残留 `codex exec` 子进程。

### 3. 旧 mock 测试适配说明
- `test/project.js`（R6-E P1）与 `test/integration.js`（R6、R6-E）中的 3 个模拟 `fake-codex` 脚本原先只识别 `login status` 而不识别 `sandbox` 或空 stdin 自检探测，导致自检被 mock 脚本误计入业务调用次数；已在这 3 个 mock 脚本头部补充 `if (args[0] === 'sandbox') process.exit(1)` 与空 stdin 退出，所有原测试断言逻辑零改动通过。
