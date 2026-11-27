# R8-E2 交付：复核 R8-E 写手自装包 + 修确认卡「不可装新包」硬编码

- 行：R8-E2（Qoder，Qwen4-Max 高）
- 日期：2026-11-25
- 复核对象：R8-E（Gemini，docs/handoff-r8-e.md，Muse 11-25 21:27 验收）

## 起因

R8-E 给写手接入了「经代理只放行 registry.npmjs.org 装包」，改动落在 workers/codex.js 与 project/run.js。Muse 验收时指出装包真实路径本机（Clash Fake-IP）未跑通、且确认卡文案有一处硬编码没跟上，故开 R8-E2 让我复核五个重点面并修小问题：① allow_local_binding / 网络降级 / 白名单；② 默认写手 env 与 R8-D2 一致性；③ 受管 .npmrc / 缓存清理与误删风险；④ extractAddedDependencies 漏报/误报；⑤ leader.html:925 硬编码「不可装新包」。要求：P0/P1 先假适配器复现再修、配回归；P2 只记录；本行零真实调用、不读 .env / ~/.codex。

## 改了什么

一句话：五个重点面全部用假适配器核查完毕，**只发现一个 P1（⑤ 确认卡硬编码文案），已修**；workers/codex.js 与 project/run.js **零改动**（未发现 P0/P1）；另有 6 条 P2 观察记录在案（见第五节）。

| 文件 | 改动 |
|---|---|
| leader.html | 仅 925 行附近确认卡文案：删硬编码「不可装新包」，新增读 writerPackageInstallNotice/Reason 的装包行（现 924–936、961 行） |
| test/round8e2.js | 新建：R8E2-1 … R8E2-7 共 7 条回归（全假适配器/假 CLI/源码扫描，零真实调用） |
| test/unit.js | 挂载 runRound8e2Tests（32、1028 行） |
| test/integration.js | 新增「R8-E2 集成（UI）」（3182 行起）：真实 Electron 渲染确认卡，三态断言装包文案 |
| workers/codex.js、project/run.js | **零改动**（复核未发现 P0/P1） |

## 一、P1 修复（⑤）：确认卡装包文案硬编码

- **根因**：leader.html 确认卡 notice 拼接处把「（不可装新包，网页内容仅作参考）」写死在联网搜索行里。R8-E 已在 run.js sanitizeDraft 里产出 writerPackageInstallNotice / writerPackageInstallReason（run.js:1829–1832），但 UI 没读——装包开启时确认卡仍告诉老板「不可装新包」，与实际权限相反；退回断网时也不显示原因。
- **修法**（leader.html:924–936、961）：
  - 联网搜索行尾巴改为「（网页内容仅作参考）」，不再提装包；
  - 新增 `wsPackageInstallEnabled = wsRestricted && writerSandbox.packageInstallEnabled`；
  - 新增装包行 `writerPackageLine`：开启 → 显示 `writerPackageInstallNotice`（兜底「写手可经代理从 registry.npmjs.org 装包（强制 --ignore-scripts，其余域名一律拒）」）；退回 → 「写手装包：已退回命令行断网（原因：writerPackageInstallReason || writerSandbox.packageInstallReason）」；非 profile 降级态（!wsRestricted）不显示装包行（此时整卡走旧风险行，装包必然关）；
  - 插入 planNoticeEl.textContent 数组（writerWebLine 与 writerSelfTestLine 之间）。
- **回归测试名**：
  - 单测 `R8E2-7 ⑤ leader.html 装包文案读 writerPackageInstallNotice/Reason，不再硬编码「不可装新包」`（源码扫描：全文无「不可装新包」、引用两个字段、含退回文案）；
  - 集成 `R8-E2 集成（UI）：确认卡装包文案读 writerPackageInstallNotice/Reason——开启时不再显示「不可装新包」，退回断网时显示原因`（真实 Electron 窗口注入 projectState + renderPlanPanel，三态：开启含官方源提示且禁现「不可装新包」、Fake-IP 退回显示原因、降级无装包行但保留旧风险行）。

## 二、① 复核：allow_local_binding / 降级 argv / 白名单 —— 通过，无 P0/P1

- `allow_local_binding` 全仓唯一构造点 buildPermissionsNetworkConfig（codex.js:345–363）**硬编码 false**，无任何入参能改写；自定义 profileProbe 返回的 network 段在 getWriterSandboxStatus 里被丢弃重建，只提取 domains 再经 ALLOWED_PACKAGE_DOMAINS（Set 精确匹配）过滤。
- 白名单模糊测试（R8E2-5）：evil.com、`*.npmjs.org`、`registry.npmjs.org.evil.com`、127.0.0.1、localhost、`:8080`、空串全部被滤；全滤空 → network `{enabled=false}`；`REGISTRY.NPMJS.ORG` 大小写归一后放行（仍指向官方源）。恶意 probe 塞入 evil 域名 → 过滤后安全回退默认白名单。
- 未开装包 / 降级（无 profile）/ 自检失败三态 argv 均无 `--enable network_proxy`，profile network `enabled=false`（R8E2-5 断言 proxyActive 逻辑 codex.js:500–605）。
- R8-E 交付里「allow_local_binding=true 可借本机 7897 绕过白名单」的实测结论与代码现状一致：该开关已被锁死，回归持续盯防。

## 三、② 复核：默认写手 env 与 R8-D2 一致 —— 通过

- R8E2-6：装包关闭时 buildWriterCliEnv（codex.js:451–492）变量名集合与 providers/openai.js buildProjectCliEnv（R8-D2 基线：PATH/HOME/CODEX_HOME/LANG/LC_ALL/TMPDIR/TMP/TEMP）**逐名相等**；开启时恰好多 5 个名：npm_config_audit / npm_config_cache / npm_config_fund / npm_config_ignore_scripts / npm_config_registry。
- 全部状态零 /KEY|TOKEN|SECRET|PASSWORD|PROXY|_AUTH/i 变量名；HTTP(S)_PROXY 等代理变量零注入（代理由 codex 自管，不进 env）。

## 四、③ 复核：受管 .npmrc / 缓存清理与误删 —— 通过，1 条 P2

- **各退出路径清理**（R8E2-1，假子进程 + ref'd keepalive）：stop、超时、child error、spawn 抛错、turn.failed、缓存目录清理、预取消 7 条路径 .npmrc 与 .my-agent-npm-cache 均被清；cleanupTmp 在 createCodexWorker.start 各失败/结束分支均接线。
- **用户自有 .npmrc 不会被误删**（R8E2-2）：prepareProjectNpmConfig 用 O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW（codex.js:367–419），已存在 → 抛错捕获 → createdNpmrc=false → cleanup 只删「自己创建的」，用户文件原样；符号链接不跟随、不删除（cleanup lstat isFile + !isSymbolicLink 守卫，codex.js:421–446）；内容 hash 被篡改则拒删。
- **崩溃残留 fail-closed**（R8E2-3）：强杀残留受管 .npmrc 后，下次 prepare 因 O_EXCL 不认领（不误删）；files.js:140 将 .npmrc 判敏感 → 绑定告警含 '.npmrc'，proposeProject / dispatch 走 SENSITIVE_PROJECT_FILES 拒绝（run.js:2012/2184/2581），提示老板自行处理。方向安全（宁拒不漏），记 P2-1（体验：正常崩溃后需人工删残留才能再跑）。
- preTaskSnap 在 executor.start **之前**拍摄，受管 .npmrc 永不进快照 → 事后写拦截/撤销不会把它当写手产物恢复。任务串行拓扑执行（run.js:2958），无并发 .npmrc 竞争。

## 五、④ 复核：extractAddedDependencies —— 通过，2 条 P2

R8E2-4 覆盖（run.js:574–652）：
- 改版本号（^1.0.0→^2.0.0）→ 不误报新增 ✅；devDependencies↔dependencies 移动分组 → 不误报 ✅；
- 只改 package-lock.json → 检出，source='package-lock.json' ✅；pkg+lock 同报 → 去重 ✅；
- 新建 package.json 全量检出 ✅；删除 package.json 不炸 ✅。

## 六、P2 观察记录（只记录，未改）

1. **P2-1 崩溃残留体验**：受管 .npmrc 崩溃残留后下次运行被敏感文件门禁拒绝（fail-closed，安全），但老板需手动删文件才能继续；可考虑后续给「识别为受管格式的残留」提供一键清理（须先裁定，涉及 files.js/run.js 非本行允许范围）。
2. **P2-2 v1 锁文件过度上报**：collectDirectDepsFromLockfile（run.js:550–571）对 lockfileVersion 1 把所有 entries 当直接依赖 → 传递依赖被误报为「新增」。方向 fail-safe（多报不漏报），npm 11 默认生成 v3，实际触发面小。
3. **P2-3 --no-save 装包不可见**：`npm install --no-save` 只落 node_modules（files.js:83 设计上排除枚举）→ 依赖清单检不出；复核员仍能在代码 diff 里看到 import，属可接受残余。
4. **P2-4 PROJECT.md 托管段无退回原因**：renderProjectMdManagedSection（run.js:1165–1251）netDesc 不携带 packageInstallReason；R8-E 规格只要求确认卡带原因，确认卡已满足（本行修后），记录备查。
5. **P2-5 codex.js 超时定时器 unref**（codex.js:1520）：独立 Node 脚本里假子进程不退出时事件循环排空 → 静默 exit 0（复现脚本曾中招，R8E2-1 用 ref'd keepalive 规避）。Electron 主进程不受影响；与 R8-A4 已记待办的 codex killProcAndWait 同族，归并该待办。
6. **P2-6 杂项**：run.js 三处兜底串硬编码 'registry.npmjs.org'（与 ALLOWED_PACKAGE_DOMAINS 潜在文案漂移，纯展示）；cleanupProjectNpmConfig 置 state.tampered 后无消费方（仅诊断意义）。

## 七、测试结果（规则 5）

- `npm test`：**193 passed, 0 failed**（基线 186 + 新增 R8E2-1…7）。
- `npm run test:integration`：**41 passed, 0 failed, 7 skipped**（基线 40 + 新增 R8-E2 UI；7 跳过均为默认关闭的真实调用开关 RUN_REAL_*=1 类，本行零真实调用故保持跳过）。
- `pgrep -fl codex`：无残留进程。临时复现脚本 .zwork/r8e2-repro.js（21/21 通过）已清理。

## 八、合规声明

- 本行**零真实模型/CLI 调用**（全部假适配器、假子进程、源码扫描、本地 Electron UI 渲染）。
- **未读 .env、未读 ~/.codex**、未读任何登录凭证文件；未改全局 npm/codex 配置。
- 只改了允许文件：leader.html（仅 925 行附近文案）、相关测试（round8e2.js / unit.js / integration.js）；workers/codex.js 与 project/run.js 零改动（未发现 P0/P1，无需动用修复权限）。
- 每条 P0/P1（仅 ⑤ 一条 P1）均先假适配器/源码复现，再修，再配回归（R8E2-7 + R8-E2 UI 集成）。