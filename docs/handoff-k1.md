# K1 / K1F 交付说明（Gemini · 提示词考卷·考场搭建与 K1R P2-1 返工修复）

执行环境：Node `v24.22.1`（满足 `>= 22.22.0`）。全程未运行任何 `git` 命令、未读取 `.env`、未联网 `npm install`、未调用任何真实模型、未拦截 git 或屏蔽任何测试。K1F 阶段仅修改 `evals/prompt-exam/test/k1.cjs`、`docs/handoff-k1.md` 与 `tasks/BOARD.md`（K1F 状态行），未改动 `bin/`、`candidates.json` 等其他文件。

## 起因

1. **K1（初版搭建）**：在 R11 并行推进提示词考卷阶段，按 `docs/prompt-exam-plan.md` 第 2 节与老板 2026-11-30 13:13 批准的 K1 修正要求，需要在独立目录 `evals/prompt-exam/` 搭好隔离考场底座，确保后续 K2（出题与判分）与 K3（摸底基线）能在「禁用遥测/更新/分享/远程生成、无 `.env` 隔离目录、固定 `promptfoo@0.126.0`、单家精确过滤、`shell:false` 无注入、字节保真、超时进程组清理、模型回显核验」的前提下运行；同时按修正去掉 `kimi-code`（改为首轮 `codex` + `dsh`），且不做任何云端 CI（无 `.github/workflows`）。
2. **K1F（修 K1R P2-1）**：Muse 初验与 K1R 复核（`docs/review-k1.md`）发现 `evals/prompt-exam/test/k1.cjs` 用例 3 虽通过 CLI 子进程验证了含 `;` / `$()` / 反引号的题面未触发 shell 注入，但没有拦截并断言桥内部传给 `spawn` 的选项对象；在 `/tmp` 副本仅将 `evals/prompt-exam/bin/candidate.cjs:685` 的 `shell: false` 单点改为 `shell: true`（不改 argv）时，`test/k1.cjs` 仍返回 `9 passed, 0 failed`（单点回归漏网，判 P2-1）。另需同步更新本交付文档中两项已由老板/Muse 落地的过时项（`package-lock.json` 已生成、`codex` 路径与版本已核定）。

## 改了什么

### K1F 变更（本轮返工，仅改下列文件）

1. **`evals/prompt-exam/test/k1.cjs`**（修 K1R P2-1）
   - **根因**：用例 3（`3. Bridge uses shell:false, prompt with ;/$()/backticks never hits shell, vars never alter argv`）原先仅通过 `spawnSync` 跑 CLI 子进程，未在桥内部 `spawnFn` 注入点捕获 `options`，导致仅把 `bin/candidate.cjs:685` 改为 `shell: true` 时测试无法察觉。
   - **修法**：引入 `node:child_process` 的 `spawn`，在用例 3 中保留原有 CLI 子进程断言的同时，新增通过包装 `spawnFn` 直接调用 `candidateMod.runCandidateInvocation(...)`，记录桥实际传出的 `{ cmd, args, options }`，并直接断言 `options.shell === false`、`options.detached === true`、`cmd === stubCli`、`args` 不含题面注入内容且 `pwnMarker` 未被创建。
   - **回归测试名**：`3. Bridge uses shell:false, prompt with ;/$()/backticks never hits shell, vars never alter argv`。
2. **`docs/handoff-k1.md`**
   - 补充 K1F 返工起因、根因→修法→回归测试名、单点变异实测计数及最新根目录测试结果；将「`package-lock.json` 尚未生成」与「`codex` 路径待核对」两条更新为已解决。
3. **`tasks/BOARD.md`**
   - 仅将 `K1F` 行状态由 `可做` 改为 `待验收`。

### K1 原有交付清单（位于 `evals/prompt-exam/`，K1F 未改动）

1. **`evals/prompt-exam/package.json`**
   - 设为 `"private": true`，`engines.node >= 22.22.0`，精确锁定 `"promptfoo": "0.126.0"`（无 `^`/`~`），附带 `test`（`node ./test/k1.cjs`）与 `exam`（`node ./bin/run.cjs`）脚本。
2. **`evals/prompt-exam/promptfooconfig.yaml`**
   - 唯一考场配置，`sharing: false`，`prompts: ['{{wire}}']`，仅登记 `codex` 与 `dsh` 两个 `exec:` provider（无 `kimi-code`），`tests: file://./cases.yaml`。
3. **`evals/prompt-exam/candidates.json`**
   - 仅登记首轮两位考生：`codex`（厂商/家族 `openai`，`adapter: "codex"`，绝对路径已由老板/Muse 核定为 `/Users/a1/.npm-global/bin/codex`，CLI 版本 `0.171.0`，模型 `gpt-6.2-sol`，档位 `medium`，`readOnly: true`）与 `dsh`（厂商/家族 `deepseek`，`adapter: "dsh"`，绝对路径 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，版本 `0.2.2-rc.5`，模型 `deepseek-v4.1-flash`，档位 `high`，`readOnly: true`）。无 `kimi-code`，明确拒绝 `auto` / 相对路径 / 非只读配置。
4. **`evals/prompt-exam/bin/candidate.cjs`**
   - `exec:` 桥接脚本：严格校验考生登记表；`codex` 与 `dsh` 沿用只读/headless 固定参数；强制 `shell: false` 与 `detached: true`；题面仅走 `stdin` 逐字节写入，测试变量不拼命令或参数；每次调用独立空白临时工作目录并在退出/超时后清理，超时按进程组杀清子/孙进程；`stdout` 保留原始回答字节，原始回答/SHA-256/模型回显/工具调用/耗时写入本地侧录 JSON；模型回显不符或缺失或调用工具一律不认分。
5. **`evals/prompt-exam/bin/run.cjs`**
   - 考场入口脚本：在任何 `promptfoo` 进程（含 `--version` 预检）前设置并校验 5 个禁用/自托管环境变量、独立空白 `PROMPTFOO_CONFIG_DIR` 与无 `.env` 的隔离 `cwd`；版本预检严格要求 `0.126.0`；`--vendor` 仅收登记标签且选中数严格为 `1`；汇总侧录并如实记录 `osNetworkFirewallEnforced: false`。
6. **`evals/prompt-exam/test/k1.cjs`**
   - 自带 `require.main` 直跑入口、开头加载 `../../../test/_isolate-env.js`、结尾打印 `N passed, M failed`；9 条桩测试覆盖静态配置与登记表、单家过滤、桥 `shell:false`/`detached:true` 与无注入、字节保真与侧录、超时进程组清理、模型回显/零工具拒认、禁用环境变量与隔离目录校验、`0.126.0` 版本预检与跨次隔离、DSH headless 只读 patch。

## 测试与变异计数

### 1. K1F 专项桩测试

| 命令 | 结果 |
| --- | --- |
| `node evals/prompt-exam/test/k1.cjs` | **9 passed, 0 failed** |

### 2. 变异测试（全部在 `/tmp` 独立副本中执行，不修改原仓库）

#### K1F 新增单点变异（直接覆盖 K1R P2-1）

| 编号 | 单点变异内容 | 捕获状态 | `test/k1.cjs` 计数与命中用例 |
| --- | --- | --- | --- |
| M3-single | **仅**将 `bin/candidate.cjs:685` 的 `shell: false` 改为 `shell: true`（不改 argv） | **CAUGHT** | `8 passed, 1 failed`（用例 3：`3. Bridge uses shell:false, prompt with ;/$()/backticks never hits shell, vars never alter argv`） |
| M7-single | **仅**将 `bin/candidate.cjs:686` 的 `detached: true` 改为 `detached: false` | **CAUGHT** | `8 passed, 1 failed`（用例 3：`3. Bridge uses shell:false, prompt with ;/$()/backticks never hits shell, vars never alter argv`） |

#### K1 原有 6 条变异记录

| 编号 | 变异内容 | 捕获状态 | `test/k1.cjs` 计数与命中用例 |
| --- | --- | --- | --- |
| M1 | 删除 `PROMPTFOO_DISABLE_TELEMETRY` / `PROMPTFOO_DISABLE_UPDATE` | **CAUGHT** | `8 passed, 1 failed`（用例 8） |
| M2 | `--vendor` 过滤跳过 `matched !== 1` 校验（允许错选两家） | **CAUGHT** | `8 passed, 1 failed`（用例 2） |
| M3 | 桥接脚本改为 `shell: true` 且把题面拼入 `argv`（已由上方 `M3-single` 单点升级覆盖） | **CAUGHT** | `8 passed, 1 failed`（用例 3） |
| M4 | `createIsolatedRunContext` 换回固定共享目录/会话 | **CAUGHT** | `8 passed, 1 failed`（用例 8） |
| M5 | 跳过 `actualModel !== candidate.model` 回显校验（不符仍认分） | **CAUGHT** | `8 passed, 1 failed`（用例 6） |
| M6 | 放宽 `installedPkg.version !== '0.126.0'` 版本预检 | **CAUGHT** | `8 passed, 1 failed`（用例 8） |

### 3. 根目录测试（K1F 串行实测，如实记录；未修改非 K1F 文件）

| 命令 | 本会话实测结果 | 说明 |
| --- | --- | --- |
| `npm test` | **854 passed, 10 failed**（总计 864） | 未改动 `evals/prompt-exam/test/k1.cjs` 与 `docs/handoff-k1.md` 以外的代码。10 条失败均为 Gemini 桌面端外层 macOS 沙箱禁止嵌套 `sandbox-exec` / 重定向 `$HOME` 所致（按 K1F 要求不修、仅如实列出失败名）：<br>1. `白名单内正常读；200KB 截断仍生效`<br>2. `R9GATE-18 真 sandbox-exec：测试能跑通，但写候选目录/读 /private/etc 被拒`<br>3. `R9GATE-19 真 sandbox-exec：候选 package.json 的 scripts 不被执行，HOME/凭证已清洗`<br>4. `R9W4-2 W2 遗留：基线 scripts.test=npm test / npm run 仅从已验收基线 package.json 展开，绝不读候选`<br>5. `R9W4-4 完整 7 步顺序（快照→启动器→写手→冻结→闸门测试→异厂复核→发布）+ 禁同厂复核 + 一键撤销`<br>6. `R9W4-6 可执行配置改动（needs-owner）：暂停上确认卡（含清单/R9-I2/残余风险），拒绝不发布、批准后发布`<br>7. `R9W6F-1 O-3：发布后重扫得到空投影时，轮次记录与 PROJECT.md 仍显示真实改动文件（math.js）`<br>8. `R9DEL-3 开启沙盒测试且测试通过时，含删除仍判 needs-owner 且确认前真实项目目录零写入；测试失败时判 test-failed`<br>9. `P1-3/P2-1 锁探活按 TZ=UTC + LC_ALL=C 解析成带时区记录：切 TZ 不判死、垃圾/中文/en_GB/空输出/ps 报错一律 uncertain 不回收，真死进程才回收`<br>10. `架构必抓变异（五条 + R11-GF 三条 + R11-GF2 四条 + R11-GF3 四条 + R11-GF4 三条：父容器隐藏/批差额不查 planId/日期不回验/null 当缺省/回放不验敏感项/回放不验绑定代次/结案无条件清待批卡）全部被捕获，且真实实现自检全拦截` |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 启动阶段被外层沙箱拦截（exit 1 / SIGTRAP） | 报错 `sandbox_extension_issue_file_to_process failed` 及 `ENOENT: no such file or directory, open '/Users/a1/.gemini/users/user1/Desktop/qoder-test-note.txt'`（外层沙箱重定向 `$HOME`）。需在宿主机常规终端复跑确认。 |

## 本机依赖与环境核对状态

- **Promptfoo 安装与锁文件（已解决）**：老板已于 13:43 在本机安装 `promptfoo@0.126.0`（MIT），`evals/prompt-exam/node_modules/promptfoo` 实装 `0.126.0`，`evals/prompt-exam/package-lock.json` 已生成；K1R 复核中真实 `checkPromptfooVersion` 预检已通过（未调真模型）。
- **`codex` 本机绝对路径与版本（已解决）**：已由老板/Muse 核定并更新至 `candidates.json`，路径为 `/Users/a1/.npm-global/bin/codex`，CLI 版本为 `0.171.0`；K1R 复核已验证 `buildCandidateEnv` 生成的 PATH 可正常找到 `node` 与 `codex`。

## 残余风险（如实声明）

1. **网络层出站限制尚未在 OS/防火墙层实施**：`bin/run.cjs` 通过 5 个环境变量、空白 `PROMPTFOO_CONFIG_DIR` 与无 `.env` 隔离工作目录禁用 Promptfoo 遥测/更新/分享/远程生成，但这只是应用层防线，**不构成 OS 级网络隔离**（无法在进程内限制子进程仅访问获准模型/认证端点）。后续如需硬隔离，需配合宿主机防火墙/代理规则。
2. **根单测 10 条沙箱用例与 Electron 集成测试**：受限于 Gemini 桌面端外层沙箱（不可嵌套 `sandbox-exec` 且 `$HOME` 被重定向），本会话未能复现宿主机全绿结果，需在宿主机常规终端补验（且 R11 线并行在改，根单测以验收时基线为准）。
