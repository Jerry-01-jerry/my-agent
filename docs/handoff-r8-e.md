# 第八轮 R8-E 实现交付：写手经代理按域名放行装包 + 强制 `--ignore-scripts` + 新增依赖单列交复核

日期：2026-11-25  
执行者：Gemini（Antigravity / Gemini 4 Neon，推理 High）  
依据：`tasks/BOARD.md`（R8-E 行）

---

## 一、实际改动文件清单（严格限定在 R8-E 允许范围内）

1. `workers/codex.js` —
   - 新增常量 `ALLOWED_PACKAGE_DOMAINS = ['registry.npmjs.org']`、`NPM_REGISTRY_URL = 'https://registry.npmjs.org/'`、`MANAGED_NPM_CACHE_DIR = '.my-agent-npm-cache'`。
   - 新增 `buildPermissionsNetworkConfig`：默认返回 `{enabled=false}`；仅当 `enablePackageInstall === true` 时返回 `{enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}`，白名单严格过滤非官方源/通配符/本地 IP，强制 `mode="limited"`（仅允许只读 HTTP 方法 GET/HEAD/OPTIONS）与 `allow_local_binding=false`（严禁开放本机回环）。
   - 更新 `buildCodexProjectArgv`：仅在 `workspace-write` + `permissions_profile` 且 `enablePackageInstall === true` 时追加 `--enable network_proxy` 及受限域名 `permissions.project_only.network` 配置；`read-only`、降级 `workspace-write` 与未通过代理自检时均保持 `{enabled=false}` 且不带 `--enable network_proxy`；严禁 `--yolo` / `bypass`。
   - 新增 `prepareProjectNpmConfig` / `cleanupProjectNpmConfig`：仅在写手开启装包时以 `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` 在项目根目录写入受管 `.npmrc`（`ignore-scripts=true`、`registry=https://registry.npmjs.org/`、`audit=false`、`fund=false`、`cache=<proj>/.my-agent-npm-cache`），不修改全局或 `~/.npmrc`；写手结束（close/error/timeout/stop）前自动清理受管 `.npmrc` 与缓存目录，避免残留污染项目或误触 `project/files.js` 的 `.npmrc` 敏感文件拦截。
   - 更新 `buildWriterCliEnv`：默认（`packageInstallEnabled: false`）环境变量集合与 R8-D2 完全一致（零新增变量名、零密钥/代理）；仅在显式开启 `packageInstallEnabled: true` 时附加非敏感的 `npm_config_ignore_scripts=true`、`npm_config_registry=https://registry.npmjs.org/`、`npm_config_audit=false`、`npm_config_fund=false`、`npm_config_cache=<proj>/.my-agent-npm-cache` 作纵深防御（即使写手删改 `.npmrc` 仍无法绕过 `--ignore-scripts`），仍零密钥/零代理变量。
   - 更新 `probeCodexPermissionsProfile`：在原有 3 项自检（配置校验、文件系统隔离、`npm test` 自查）后新增**自检 4（`network_proxy` 域名放行实测）**：先用 `codex exec --strict-config` 校验 `--enable network_proxy` 与受限 `network` 配置，再用 `codex sandbox -P project_only` 实测 ① 家目录与项目外不可读 ② `curl https://example.com` 被拒 ③ `curl --noproxy "*" https://example.com` 直连被拒 ④ `https://registry.npmjs.org/` 经代理返回 2xx；任一失败则自动退回命令行断网（`packageInstallEnabled: false`、`shellNetworkDisabled: true`、`allowedDomains: []`）并写明清晰原因（含 Fake-IP / `local/private network` 专项诊断）。
   - 更新 `buildTaskPrompt` 与 `createCodexWorker`：开启装包时在写手提示词中明示仅放行 `registry.npmjs.org`、装包必须使用 `npm install --ignore-scripts <包名>`、不动全局配置、新增依赖将单列交复核；降级退回断网时保持 R8-D 原禁装包提示词。
2. `project/run.js` —
   - 新增 `extractAddedDependencies(binding, snapshot, diff)` 与 `formatAddedDependenciesLines`：对比轮前快照与当前工作树中的 `package.json`（`dependencies`/`devDependencies`/`optionalDependencies`/`peerDependencies`）及 `package-lock.json` 兜底，提取本轮全新引入的依赖列表（已有依赖不误报）。
   - 变更清单与汇总：计算本轮真实 `diff` 后将 `addedDependencies` 写入 `roundRecord.addedDependencies`、`diff.addedDependencies`、`sanitizeRun(run).rounds[i].addedDependencies`，并在 `diff.summary` 追加独立的 `新增依赖（N）：` 段落（同步体现在五段式最终总结 `【2. 文件和 diff】` 与 `PROJECT.md` 托管段 `## 轮次进度结论` 中）；若触发 `test_command_change`（如锁文件变化），暂停明细一并列出本轮新增依赖。
   - 独立复核交审：`runIndependentReview` 接收 `addedDependencies`，当存在新增依赖时在 `userPrompt` 单列 `【本轮新增依赖清单（已强制 --ignore-scripts，请重点复核）】` 并在 `sysPrompt` 增加第 5 条依赖审查硬规则（必要性、包名拼写防仿冒、版本合理性）。
   - 沙箱状态透传：`resolveWriterSandboxStatus`、`sanitizeDraft`、`renderProjectMdManagedSection` 透传 `packageInstallEnabled`、`packageInstallReason`、`allowedDomains`、`ignoreScriptsEnforced`、`shellNetworkDisabled` 及确认卡/档案文案。
3. `test/round7a.js` — 新增 4 条 R8-E 专项单元测试（argv/域名白名单与提示词、四态自检与 Fake-IP/泄漏退回、项目级 `.npmrc` + `npm_config_ignore_scripts` + 真实本地包脚本阻断与自动清理、新增依赖提取/变更清单/PROJECT.md/独立复核提示词闭环）。
4. `test/integration.js` — 新增 1 条 R8-E 默认集成测试（零真实调用）与 1 条 `RUN_REAL_CODEX=1` 真实 Codex 代理自检集成用例（默认跳过）。
5. `docs/handoff-r8-e.md` — 本交付文档。
6. `tasks/BOARD.md` — 仅将 R8-E 行状态更新为 `待验收`。

未修改：`leader.html`、`project/files.js`、`project/snapshot.js`、`project/test-runner.js`、`workers/autoclaw.js`、其他 CLI 复核适配器、`.env`、全局 npm/codex 配置及 `~/.codex`（全程零读取 `.env` 与 `~/.codex`）。

---

## 二、官方文档核实与本机 `codex-cli 0.171.0` 前置实测记录

### 1. 官方配置写法核实（`codex-cli 0.171.0`）

依据 OpenAI Codex 官方文档与 `codex features list` / `codex exec --strict-config` 实测确认：
- `network_proxy` 特性开关在 `codex-cli 0.171.0` 中存在（`network_proxy experimental false`），需通过 `--enable network_proxy`（等价于 `-c features.network_proxy=true`）开启，否则 `domains` 规则不会经本地代理强制执行。
- 命名权限档位的网络域名放行配置写法为：
  ```toml
  --enable network_proxy
  -c default_permissions="project_only"
  -c permissions.project_only.filesystem={...}
  -c permissions.project_only.network={enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}}
  ```
- `--strict-config` 联合校验命令（与 `web_search="live"` 同开，空 `CODEX_HOME`，零 API 调用）：
  ```text
  codex exec --json --ephemeral --ignore-user-config --strict-config --ignore-rules --skip-git-repo-check \
    -C <projReal> --disable plugins --disable hooks --disable apps --disable multi_agent --disable view_image \
    --enable network_proxy -c web_search="live" -c default_permissions="project_only" \
    -c permissions.project_only.filesystem={...} \
    -c permissions.project_only.network={enabled=true,mode="limited",allow_local_binding=false,domains={"registry.npmjs.org"="allow"}} -
  ```
  实测结果：`stderr` 为 `No prompt provided via stdin.`，无任何未知字段或配置错误，说明 `codex-cli 0.171.0` 完整识别该配置。

### 2. 本机 `codex sandbox -P project_only` 代理实测与关键安全发现

在本机环境（`codex-cli 0.171.0`、`node@v24.22.1`、`npm@11.19.1`、macOS 启用 Clash/TUN 代理且系统代理为 `127.0.0.1:7897`）下实测：

1. **安全配置（`allow_local_binding=false`、`domains={"registry.npmjs.org"="allow"}`）实测**：
   - `codex-network-proxy` 正常拉起（注入 `CODEX_NETWORK_PROXY_ACTIVE=1`、`HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:<随机端口>`、`NODE_EXTRA_CA_CERTS=<ca-bundle>` 且 CA 证书在 `:root=none` 下可读）。
   - 家目录读取：`ls $HOME` → 被拒（`HOME_DENIED`）。
   - 非白名单域名：`curl https://example.com` → `HTTP/1.1 403 Forbidden`（`x-proxy-error: blocked-by-allowlist`，响应体 `Domain not in allowlist.`）。
   - 绕过代理直连：`curl --noproxy "*" http://127.0.0.1:7897` → `curl: (7) Failed to connect`；`curl --noproxy "*" https://example.com` → `curl: (6) Could not resolve host`。
   - **但放行域名 `registry.npmjs.org` 在本机被代理拦截**：
     - 本机 DNS 实测：`dns.lookup('registry.npmjs.org')` 返回 `198.18.0.32`（Clash/Mihomo TUN Fake-IP 段 `198.18.0.0/15`，属于 RFC 2544 非公网保留段）。
     - `codex-network-proxy` 在 `allow_local_binding=false` 下将 `198.18.0.32` 判定为非公网/本地地址，对 `CONNECT registry.npmjs.org:443` 返回 `HTTP/1.1 403 Forbidden`（响应体：`Sandbox policy blocks local/private network addresses.`）；`npm install --ignore-scripts is-odd` 失败并返回 `npm error code E403`。
     - 进一步测试 `allow_upstream_proxy=true` + 传入父进程 `HTTP_PROXY=http://127.0.0.1:7897`、以及 `--enable respect_system_proxy`、`mode="full"`、在 `domains` 显式加 `"198.18.0.32"="allow"`，结果仍全部返回 `403 Sandbox policy blocks local/private network addresses.`。
2. **为何严禁退而使用 `allow_local_binding=true`（实测证明存在完整绕过漏洞）**：
   - 对比测试将 `allow_local_binding` 设为 `true` 时，虽然 `curl https://registry.npmjs.org/is-odd/1.0.0` 返回 `200` 且经 Codex 代理访问 `example.com` 返回 `403`，但 macOS Seatbelt 同时放开了 `127.0.0.1` 回环连接：
     ```text
     curl -x http://127.0.0.1:7897 -sS -D - -o /dev/null https://example.com
     → HTTP/1.1 200 Connection established
     → HTTP/2 200 (server: cloudflare)
     ```
   - 即 `allow_local_binding=true` 允许沙箱内任意命令借本机 `127.0.0.1:7897` 代理访问任意外部域名，并可访问本机其他监听服务（如 `127.0.0.1:18789`），**彻底击穿域名白名单**。因此代码硬性锁定 `allow_local_binding=false`，绝不放开。
3. **本机自动退回断网实测验证**：
   - 运行本模块真实 `probeCodexPermissionsProfile({ forceRefresh: true })`（耗时约 1.3s，零 Codex API 额度消耗）：
     ```json
     {
       "supported": true,
       "restrictedRead": true,
       "mode": "permissions_profile",
       "webSearchEnabled": true,
       "selfTestEnabled": true,
       "packageInstallEnabled": false,
       "packageInstallReason": "Codex network_proxy 访问 registry.npmjs.org 被拦截（本机 DNS/TUN 代理将其解析为非公网/Fake-IP 地址，安全策略禁止放开 allow_local_binding=true），写手装包已退回命令行断网",
       "allowedDomains": [],
       "ignoreScriptsEnforced": false,
       "shellNetworkDisabled": true
     }
     ```
   - 在非 Fake-IP 网络环境（`registry.npmjs.org` 正常解析为公网 IP）或将 `registry.npmjs.org` 加入 TUN `fake-ip-filter` 使其返回真实公网 IP 后，自检 4 将自动通过并无缝开启受控装包。

### 3. 项目级 `.npmrc` 强制 `--ignore-scripts` 实测（不改全局）

- 在 `codex sandbox -P project_only` 下对含 `preinstall`/`postinstall` 写文件钩子的合成局部包执行 `npm install ./local-dep`（未传命令行 `--ignore-scripts` 标志，仅靠项目级 `.npmrc` 生效）：
  - `npm config get ignore-scripts` → `true`；`npm config get registry` → `https://registry.npmjs.org/`；
  - 安装退出码 `0`，`node_modules/local-dep/package.json` 存在，`preinstall`/`postinstall` 目标文件均未生成（`pwn: false false`）；
  - 项目目录外执行 `npm config get ignore-scripts` → `false`，全局 npm 配置未被改动。

---

## 三、测试与验收结果

1. **单元测试 `npm test`**：**186 passed, 0 failed**（R8-K2 后基线 182 条全过 + 新增 4 条 R8-E 单元测试全过）。
2. **集成测试（默认）`npm run test:integration`**：**40 passed, 0 failed, 7 skipped**（基线 39 条全过 + 新增 1 条 R8-E 默认集成用例通过；`R8-E` 真实 Codex 代理自检用例默认跳过，设 `RUN_REAL_CODEX=1` 运行）。
3. **收尾与合规检查**：
   - `pgrep -fl codex` 返回空，无残留进程；无残留临时目录或受管 `.npmrc`；
   - 全程未读、未写 `.env` 与 `~/.codex`；未改动全局 npm 或 codex 配置；`leader.html`、`workers/autoclaw.js`、`project/files.js`、`project/snapshot.js`、`project/test-runner.js` 零改动。

---

## 四、给 Muse 与后续复核/真机的说明

1. **本机 TUN Fake-IP 与真机复测口径**：本机当前因 Clash TUN Fake-IP 将 `registry.npmjs.org` 解析为 `198.18.0.32`，`probeCodexPermissionsProfile` 按安全底线自动退回 `network={enabled=false}` 并写明原因（符合 R8-E「不支持就自动退回断网并写明原因」）。如需在真机上测通「实际从 `registry.npmjs.org` 装包」，可让老板在 Clash/Mihomo 的 `dns.fake-ip-filter` 中加入 `registry.npmjs.org`（或临时关闭 Fake-IP），使 `registry.npmjs.org` 解析为真实公网 IP，即可在不放开 `allow_local_binding` 的前提下直接通过自检 4。
2. **UI 观察（未改动 `leader.html`）**：因 R8-E 允许改动文件不含 `leader.html`，当在非 Fake-IP 环境下 `packageInstallEnabled: true` 生效时，`leader.html:925` 在 `#plan-notice` 渲染 `writerWebSearchNotice` 后仍会硬编码拼接 `（不可装新包，网页内容仅作参考）`（`#proj-writer-web-pill`、`PROJECT.md` 与 `draft.writerPackageInstallNotice` 文案均已正确反映装包状态）。后续如调整界面可顺手把 `leader.html:925` 改为读取 `writerPackageInstallNotice` / `writerPackageInstallReason`。
