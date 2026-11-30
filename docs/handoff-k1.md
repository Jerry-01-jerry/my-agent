# K1 交付说明（Gemini · 提示词考卷·考场搭建）

执行环境：Node `v24.22.1`（满足 `>= 22.22.0`）。全程未运行任何 `git` 命令、未读取 `.env`、未联网 `npm install`、未调用任何真实模型、未改动 `evals/prompt-exam/` 以外任何代码或配置文件。

## 起因

在 R11 并行推进提示词考卷阶段，按 `docs/prompt-exam-plan.md` 第 2 节与老板 2026-11-30 13:13 批准的 K1 修正要求，需要在独立目录 `evals/prompt-exam/` 搭好隔离考场底座，确保后续 K2（18 题与判分）与 K3（摸底基线）能在「禁用遥测/更新/分享/远程生成、无 `.env` 隔离目录、固定 `promptfoo@0.126.0`、单家精确过滤、`shell:false` 无注入、字节保真、超时进程组清理、模型回显核验」的前提下运行；同时按修正去掉 `kimi-code`（改为首轮 `codex` + `dsh`），且不做任何云端 CI（无 `.github/workflows`）。

## 改了什么

全部新增文件仅位于 `evals/prompt-exam/` 内（以及本交付文件 `docs/handoff-k1.md` 与 `tasks/BOARD.md` K1 状态行）：

1. **`evals/prompt-exam/package.json`**
   - 设为 `"private": true`，`engines.node >= 22.22.0`，精确锁定 `"promptfoo": "0.126.0"`（无 `^`/`~`），附带 `test`（`node ./test/k1.cjs`）与 `exam`（`node ./bin/run.cjs`）脚本。
2. **`evals/prompt-exam/promptfooconfig.yaml`**
   - 唯一考场配置，`sharing: false`，`prompts: ['{{wire}}']`，仅登记 `codex` 与 `dsh` 两个 `exec:` provider（无 `kimi-code`），`tests: file://./cases.yaml`。
3. **`evals/prompt-exam/candidates.json`**
   - 仅登记首轮两位考生：`codex`（厂商/家族 `openai`，`adapter: "codex"`，绝对路径 `/usr/local/bin/codex`，模型 `gpt-6.2-sol`，档位 `medium`，`readOnly: true`）与 `dsh`（厂商/家族 `deepseek`，`adapter: "dsh"`，绝对路径 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，版本 `0.2.2-rc.5`，模型 `deepseek-v4.1-flash`，档位 `high`，`readOnly: true`）。无 `kimi-code`，明确拒绝 `auto` / 相对路径 / 非只读配置。
4. **`evals/prompt-exam/bin/candidate.cjs`**
   - `exec:` 桥接脚本：
     - 严格校验考生登记表（拒绝 `kimi-code`、未登记标签、`auto`/`fusion`/`unknown` 模型或档位、相对 `cliPath`、`readOnly !== true`）。
     - `codex` 沿用仓内 `workers/codex.js` 只读参数（`exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox read-only -C <isolatedCwd> --disable plugins/hooks/apps/multi_agent/view_image -c web_search="disabled" -m <model> -c model_reasoning_effort="<tier>" -`）；`dsh` 沿用 `workers/dsh.js` 无人值守入口（`--profile headless --patch <isolatedPatchYml> --json --permission-mode read-only --approval-policy never --model <model> -`，每次调用生成临时只读 `--patch` 禁用 `mcp-resources`/`tool-web`/`tool-bash`/`session-telemetry-otel` 等插件）。
     - 强制 `shell: false` 与 `detached: true`；题面仅通过 `stdin` 逐字节写入，测试变量/options/context 绝不参与拼装可执行文件名或 CLI 参数。
     - 每次调用创建独立空白临时工作目录并在退出/超时后清理；超时或收到 `SIGINT`/`SIGTERM` 时按进程组（`SIGTERM` → `SIGKILL`）彻底杀清子进程与孙进程。
     - 保留最终回答原始字节输出到 `stdout`（不剥围栏、不裁空白）；原始回答、SHA-256、实际模型/厂商回显、工具调用列表、用量与耗时写入本地侧录 JSON（`PROMPT_EXAM_SIDECAR_DIR`）。
     - 严格核验模型回显（`actualModel === registeredModel`、非 `auto`、零工具调用）：不符或缺失回显时 `scoreEligible: false`、`stdout` 为空、非零退出，绝不认分。
5. **`evals/prompt-exam/bin/run.cjs`**
   - 考场入口脚本：
     - 在启动任何 `promptfoo` 进程（含 `--version` 预检）前，强制设置并校验 5 个禁用/自托管环境变量（`PROMPTFOO_DISABLE_TELEMETRY=1`、`PROMPTFOO_DISABLE_UPDATE=1`、`PROMPTFOO_DISABLE_REMOTE_GENERATION=1`、`PROMPTFOO_DISABLE_SHARING=1`、`PROMPTFOO_SELF_HOSTED=1`）、独立空白 `PROMPTFOO_CONFIG_DIR` 与仓库外无 `.env` 的独立临时 `cwd`；缺任一变量、存在 `.env` 或指向共享/仓库目录时 fail-closed 拒跑。
     - 版本预检严格要求 `evals/prompt-exam/package.json`、已装 `node_modules/promptfoo/package.json` 及本地 `promptfoo --version` 均等于 `0.126.0`（缺包或版本不符均拒跑）。
     - `--vendor` 仅接受 `candidates.json` 已登记标签，且在运行前校验正则对登记表与 `promptfooconfig.yaml` 的命中数严格为 `1`（命中 0 或 >= 2 均拒跑）。
     - 汇总侧录 JSON，对回显不符或调用过工具的记录标记 `disqualified`，并在 manifest 中如实记录网络层隔离状态（`osNetworkFirewallEnforced: false`）。
6. **`evals/prompt-exam/test/k1.cjs`**
   - 自带 `require.main` 直跑入口、开头加载 `../../../test/_isolate-env.js`、结尾打印 `N passed, M failed`；未安装 `promptfoo` 且完全离线时可运行。
   - 9 条桩测试覆盖：静态配置与 `candidates.json` 完整性（无 `kimi-code`、拒 `auto`）、单家过滤与错选两家被拒、题面含 `;` / `$()` / 反引号不进 shell 且变量不改 argv、字节保真与侧录落盘、超时清理子/孙进程组与临时目录、模型回显不符/缺回显/调工具不认分、缺任一禁用变量/含 `.env`/共享目录即拒跑、`0.126.0` 版本预检与跨次运行目录隔离、DSH headless 只读 patch 桩测试。

## 测试与变异计数

### 1. K1 离线桩测试（未装 `promptfoo`，直接运行）

| 命令 | 结果 |
| --- | --- |
| `node evals/prompt-exam/test/k1.cjs` | **9 passed, 0 failed** |

### 2. 变异测试（在 `/tmp` 独立副本中执行 6 条，全部被 `test/k1.cjs` 捕获）

| 编号 | 变异内容 | 捕获状态 | `test/k1.cjs` 计数与命中用例 |
| --- | --- | --- | --- |
| M1 | 删除 `PROMPTFOO_DISABLE_TELEMETRY` / `PROMPTFOO_DISABLE_UPDATE` | **CAUGHT** | `8 passed, 1 failed`（用例 8） |
| M2 | `--vendor` 过滤跳过 `matched !== 1` 校验（允许错选两家） | **CAUGHT** | `8 passed, 1 failed`（用例 2） |
| M3 | 桥接脚本改为 `shell: true` 且把题面拼入 `argv` | **CAUGHT** | `8 passed, 1 failed`（用例 3） |
| M4 | `createIsolatedRunContext` 换回固定共享目录/会话 | **CAUGHT** | `8 passed, 1 failed`（用例 8） |
| M5 | 跳过 `actualModel !== candidate.model` 回显校验（不符仍认分） | **CAUGHT** | `8 passed, 1 failed`（用例 6） |
| M6 | 放宽 `installedPkg.version !== '0.126.0'` 版本预检 | **CAUGHT** | `8 passed, 1 failed`（用例 8） |

合计：**6/6 变异全部被捕获**。

### 3. 根目录测试（串行执行，如实记录 Gemini 桌面端沙箱限制）

| 命令 | 本会话实测结果 | 说明 |
| --- | --- | --- |
| `npm test` | **843 passed, 10 failed**（总计 853） | 未改动 `evals/prompt-exam/` 以外任何文件。失败的 10 条均因 Gemini 桌面端外层 macOS 沙箱禁止嵌套 `sandbox-exec` / 替换了 `$HOME`（`白名单内正常读`、`R9GATE-18`、`R9GATE-19`、`R9W4-2`、`R9W4-4`、`R9W4-6`、`R9W6F-1`、`R9DEL-3`、`P1-3/P2-1 锁探活`、`架构必抓变异`）。需在宿主机常规终端复跑确认 `853 passed, 0 failed`。 |
| `env -u ELECTRON_RUN_AS_NODE npm run test:integration` | 启动阶段被外层沙箱拦截（exit 1） | 报错 `sandbox_extension_issue_file_to_process failed` 及 `ENOENT: open '/Users/a1/.gemini/users/user1/Desktop/qoder-test-note.txt'`（外层沙箱下 `$HOME` 为 agent 隔离目录而非用户真实目录）。需在宿主机常规终端复跑确认 `46 passed, 0 failed, 7 skipped`。 |

## 老板本机安装命令（由 Muse 转交，不在本会话联网执行）

```sh
cd /Users/a1/Desktop/my-agent/evals/prompt-exam && npm install --ignore-scripts --save-exact promptfoo@0.126.0
```

安装完成后可在仓库根目录验证版本预检与离线桩测试：

```sh
node evals/prompt-exam/test/k1.cjs
```

（真 CLI 单题冒烟留待 K1R 复核与 Muse 验收后由老板在本机执行。）

## 残余风险（如实声明）

1. **网络层出站限制尚未在 OS/防火墙层实施**：`bin/run.cjs` 通过 5 个环境变量、空白 `PROMPTFOO_CONFIG_DIR` 与无 `.env` 隔离工作目录禁用 Promptfoo 遥测/更新/分享/远程生成，但这只是应用层防线，**不构成 OS 级网络隔离**（无法在进程内限制子进程仅访问获准模型/认证端点）。后续如需硬隔离，需配合宿主机防火墙/代理规则。
2. **`codex` 本机绝对路径待验收前核对**：本会话沙箱无法探测宿主机 `/opt/homebrew/bin/codex` 或用户 `~/.npm-global/bin/codex`，`candidates.json` 暂填 `/usr/local/bin/codex`；若老板本机 `which codex` 在其他绝对路径，真机冒烟前需改为实际绝对路径。
3. **`evals/prompt-exam/package-lock.json` 尚未生成**：因本行禁止联网 `npm install`，锁文件将在老板执行上述安装命令时由 npm 生成。
4. **根单测 10 条沙箱用例与 Electron 集成测试**：受限于 Gemini 桌面端外层沙箱（不可嵌套 `sandbox-exec` 且 `$HOME` 被重定向），本会话未能复现宿主机全绿结果，须由 K1R 或老板在宿主机常规终端补验。
