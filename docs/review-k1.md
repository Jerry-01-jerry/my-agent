# K1R 复核报告

Node 版本：`v22.23.2`（本会话 `node --version` 实测）。

## 起因

K1 已搭建提示词考卷考场并进入待验收。K1R 负责逐项复核考场隔离、考生登记、exec 桥与测试证据；Muse 初验另指出：仅将 `bin/candidate.cjs` 的 `shell:false` 改为 `shell:true`，现有 `test/k1.cjs` 可能仍然全绿，需要独立复现并判级。

## 改了什么

- `docs/review-k1.md`：新增本复核报告，记录逐项检查、亲跑测试及独立变异结果。
- `tasks/BOARD.md`：仅将 K1R 行状态改为 `待验收`。
- 未修改 K1 的实现、配置或测试文件；所有变异均在 `/tmp` 独立副本中完成。

## 结论

**不通过，需返工后复核。** 发现 1 条 P2 测试缺口。当前正式源码仍使用 `shell:false`，本次未发现现成的 shell 注入行为；P2 指安全回归测试无法抓住该属性被单点破坏。根目录全量单测另有 2 条失败，不能记为全绿。

## 发现

### P2-1：`shell:false` 单点变异漏网，用例 3 没有验证桥实际传出的选项

- `evals/prompt-exam/bin/candidate.cjs:681–687` 当前正确地向子进程传入 `shell:false`。
- `evals/prompt-exam/test/k1.cjs:185–244` 的用例名声称检查 `shell:false`，但它通过 CLI 子进程运行桥，桩只记录 argv、stdin 和注入标记，没有拦截或断言桥内部 `spawnFn` 收到的 `options.shell`。
- 我在 `/tmp` 副本中只把 `candidate.cjs` 的这一处改为 `shell:true`，没有改 argv，实测仍为 **9 passed, 0 failed**，与 Muse 初验一致。
- 交付中的 M3 同时改了 `shell:true` 和题面拼 argv，因此不能证明单点放开 shell 会被抓住。
- 判级理由：这是明确安全属性的回归测试失效；虽然当前实现未坏，但后续单点回归可以无声通过。建议在现有桩测试中用包装 `spawnFn` 记录真实桥传出的 `options`，直接断言 `options.shell === false`，并补该单点变异，预期变为 **8 passed, 1 failed**。

## 逐项核对

- **Promptfoo 禁用变量先于任何 Promptfoo 进程：通过。** `bin/run.cjs:20–26` 定义 5 个必需变量；`checkPromptfooVersion` 在 `:195–196` 先断言环境，再在 `:241` 启动版本检查；正式 eval 也在 `:515` 再验后才于 `:516` 启动。
- **exec 桥参数边界：实现通过，测试有上述 P2 缺口。** 固定 argv 位于 `candidate.cjs:200–258`，题面在 `:731–736` 写入 stdin；当前 `:685` 为 `shell:false`。
- **考生范围：通过。** `candidates.json` 与 `promptfooconfig.yaml` 只登记 `codex`、`dsh`；`kimi-code` 仅出现在拒绝名单和负例测试中，不是考生。
- **云端 CI：通过。** 当前仓库没有 `.github/workflows/` 文件。
- **依赖版本：通过。** `package.json` 精确声明 `promptfoo: 0.126.0`；当前已安装的 `node_modules/promptfoo/package.json` 也是 `0.126.0`，且 `package-lock.json` 已存在。交付中“锁文件尚未生成”的描述已过时。
- **Codex 的 Node 查找与版本：本机通过。** Codex 入口是符号链接，目标脚本首行为 `#!/usr/bin/env node`。用 `buildCandidateEnv` 生成的 PATH 实测 `/usr/bin/env node --version` 退出码 0，找到 Node `v24.22.1`；`codex --version` 退出码 0，实际输出 `codex-cli 0.171.0`，与最新 `candidates.json:11` 登记值一致。桥 PATH 没包含本次复核进程的 Node `v22.23.2` 所在目录，但本机系统 PATH 中有兼容 Node，因此这不是当前阻断项。初读时的 `verified-on-host` 占位值已在复核期间由老板侧更新，不再是未决发现。
- **真实 Promptfoo 版本预检：通过。** 用正式 `checkPromptfooVersion` 和新建隔离上下文执行，实装包与 CLI 均返回 `0.126.0`，`ok:true`；只运行版本预检，未调用真模型。
- **改动范围：受限核验。** 可见考场实现与测试均位于 `evals/prompt-exam/`，交付另涉及允许的 `docs/handoff-k1.md` 和看板状态。遵守禁令未运行任何 git 命令，因此不把当前树检查表述为全仓历史 diff 证明。

## 亲跑测试

以下命令在仓库根目录串行执行，未拦截 git、未跳过或屏蔽任何测试。

| 命令 | 实测结果 | 退出码 |
| --- | --- | --- |
| `node evals/prompt-exam/test/k1.cjs` | **9 passed, 0 failed** | 0 |
| `npm test` | **860 passed, 2 failed**（总计 862） | 1 |
| `npm run test:integration` | **46 passed, 0 failed, 7 skipped** | 0 |

根单测失败项原样记录：

1. `R6 适配与文件服务：argv/cwd/沙箱/禁搜索/纯净环境、半包、turn.failed+exit0、超时杀孙进程、只结算一次`，断言 `false !== true`。
2. `R6-E 回归 P1：主进程 hostConfig 注入项目复核，key 仅进 HTTP 请求，绝不进 codex/测试进程环境、日志、报告、PROJECT.md 与 renderer`，出现 `INVALID_ROUND_PLAN: 轮次计划必须是对象。` 后断言 `false !== true`。

本次未修改这些路径，单凭本轮结果不把两条失败归因于 K1；但根单测不能写成通过。

## 独立变异实测

变异目录：`/tmp/k1r-review-mutations.nToJah`。每条均从当前源文件新建独立副本，只编辑下表所列的一处，再运行该副本的 `test/k1.cjs`；没有抄写交付中的变异计数，也没有修改原仓库文件。

| 编号 | 本次亲手注入的单点变异 | 计数 | 结果 |
| --- | --- | --- | --- |
| K1R-M1 | 仅将桥接 `shell:false` 改为 `shell:true`，argv 不变 | **9 passed, 0 failed** | **SURVIVED** |
| K1R-M2 | 从必需环境表删除 `PROMPTFOO_DISABLE_TELEMETRY` | **8 passed, 1 failed** | CAUGHT（用例 8） |
| K1R-M3 | 取消单家过滤命中数必须为 1 的闸门 | **8 passed, 1 failed** | CAUGHT（用例 2） |
| K1R-M4 | 允许 Promptfoo 在仓库目录内运行 | **8 passed, 1 failed** | CAUGHT（用例 7） |
| K1R-M5 | 跳过实际模型与登记模型不一致的拒绝判断 | **8 passed, 1 failed** | CAUGHT（用例 6） |
| K1R-M6 | 跳过已安装 Promptfoo 包版本不等于 `0.126.0` 的拒绝判断 | **8 passed, 1 failed** | CAUGHT（用例 8） |
| K1R-M7 | 最终 stdout 改为 `trim()` 后输出 | **8 passed, 1 failed** | CAUGHT（用例 4） |

**合计：7 条变异，6 条被捕获，1 条存活。** 存活项即 P2-1。
