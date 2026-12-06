# K3F 交付报告：让 DeepSeek API 负责人半卷真能跑完

## 起因

12 月 3 日 13:14 老板在宿主终端补跑 K3 的 DSH 半卷（运行目录 `evals/prompt-exam/runs/k3-dsh.9EmjOg`）时暴露两类阻塞问题，37 份侧录全为 `CLI_FAILED`（每份约 0.9s、0 次模型调用），随后整卷被杀：

1. **DSH 启动即崩**（`@deepseek-ai/dsh-app-boot/lib/index.js:4773` 报错 `must be a top-level YAML array of loader patch entries`）。经查清，失败文件与连带启动问题如下（留存供写手位后续参考，本行不修 `dsh` CLI）：
   - **直接崩盘文件**：`evals/prompt-exam/bin/candidate.cjs` 中 `writeDshReadOnlyPatch(isolatedCwd)` 写入临时隔离目录下的 `.dsh-exam-readonly-patch.yml` 并通过 `--patch` 传入。该文件写成了 YAML 对象映射（`plugins:\n  disabled:\n    - ...`），而 `dsh 0.2.2-rc.5` 的 `parsePatchList()` 要求 `--patch` overlay 必须是**顶层 YAML 数组**（每项形如 `- id: <pluginId>\n  disabled: true`）。
   - **顺带查清的其余 3 个 DSH headless 启动/协议坑（写手位要用）**：
     1. `dsh --profile headless` 的命令行（`@deepseek-ai/dsh-headless/lib/startup.js`）**不接受 `--model` 选项**，模型与推理档位由 Cordis patch 里的 `agent-default-model` 配置项（`provider: deepseek-official`、`model: deepseek-flash`、`reasoningEffort: high`）控制；且其内置目录 `@deepseek-ai/dsh-llm-deepseek/src/models.ts` 中 `DeepSeek-V4.1-Flash` 的实际线模型 ID 是 `deepseek-flash`。
     2. `dsh --profile headless` 默认模板中 `sandbox-policy` 在未设 `DSH_PERMISSION_MODE` 时回落 `workspace-write`，而 `approval` 回落 `never`，该组合不匹配 `dsh-permission-presets` 的任何预设，会令 `permission` 插件启动报错（`composed sandbox and approval defaults match no preset`）；必须显式传入 `DSH_PERMISSION_MODE=read-only`（或 `workspace-write`）。
     3. `dsh --profile headless --json` 输出事件类型为 `session` / `status` / `thinking` / `text` / `tool_call` / `tool_result` / `final` / `error`，stdout JSONL 本身不回显 `model`/`provider`；实际模型与 provider 落在 `$DSH_HOME/sessions/.../*.jsonl` 的 `assistant/message` 事件 `data.message.source` 中（默认 zstd 压缩，可在 `session-persistence-jsonl` patch 里设 `compression: none`）。
2. **`run.cjs` 触发 `PROMPTFOO_EXEC_FAILED spawnSync ENOBUFS`**：`evals/prompt-exam/bin/run.cjs` 调用 `promptfoo eval` 的 `spawnSync` 未设置 `maxBuffer` 且走内存管道收集 stdout/stderr，全卷 60 份样本输出超过 Node 默认 1 MiB 上限后直接被杀。
3. **口径更新与说明书隔离（13:30 Muse 定）**：产品中 DeepSeek 当负责人走的是 `providers/deepseek.js` 的 `/chat/completions` API（`leaderMode: true`，见 `project/run.js` L4820–4828、L5000–5009），并不启动 `dsh`。因此考卷 `--vendor dsh` 半卷改为直连 DeepSeek API 负责人，且因 K4 并行改写 `skills/leader/SKILL.md`，需支持 `--skill` 指定冻结的改前说明书 `evals/prompt-exam/baselines/leader-SKILL-k3.md` 并记录 SHA-256。

## 改了什么

- `evals/prompt-exam/bin/candidate.cjs`
  - **根因 → 修法**：原登记项 `dsh` 在考卷中经 `dsh` CLI 子进程执行，既与产品中 DeepSeek 负责人走 `providers/deepseek.js` chat API 的真实路径不符，又被 `dsh` 启动崩溃阻塞。新增 `isPinnedDeepSeekLeader`、`resolveDeepSeekWireModel`、`buildDeepSeekLeaderMessages`、`buildDeepSeekLeaderRequestBody`、`readDeepSeekApiResponse`、`runDeepSeekLeaderApiInvocation`，对默认 `candidates.json` 中的 `dsh` 考生直连 `https://api.deepseek.com/chat/completions`：
    - 凭据严格仅从环境变量 `DEEPSEEK_API_KEY` 读取（不加载 `providers/env.js`、不读 `.env`），缺 key 直接 fail-closed 记 `AUTH`；
    - 与产品 `project/run.js` + `providers/deepseek.js` 保持一致：`stream: true`、`thinking: { type: 'enabled' }`、不传 `tools`、`redirect: 'error'`；按 `project/run.js` 负责人系统提示词拼法（`你是多 AI 团队的项目技术负责人。你必须严格遵守下方 Skill 规则与 JSON 输出格式。\n【负责人 Skill（实时热读）】\n<skill>`）拆分 `system` 与 `user` 消息；
    - 发送 DeepSeek 官方线模型 ID `deepseek-flash`（对应 `candidates.json` 登记项 `deepseek-v4.1-flash`），强制核对服务端响应回显的 `model`（缺回显拒 `MODEL_ECHO_MISSING`、回显不符拒 `MODEL_ECHO_MISMATCH`、出现 `tool_calls` 拒 `TOOLS_INVOKED`、断流/坏 JSON 拒 `BAD_RESPONSE`），侧录同时保留 `reportedModel`、`requestedWireModel`、`actualModel`、`transport: 'deepseek-chat-api'` 与原始答案字节哈希。
  - **回归测试名**：
    - `DeepSeek API leader uses product chat/completions path, echoes model, preserves bytes, and scores in K2`
    - `DeepSeek API leader fails closed on missing key, wrong/missing model echo, tool calls, and truncated stream`
- `evals/prompt-exam/bin/run.cjs`
  - **根因 → 修法（ENOBUFS）**：`spawnSync` 默认管道上限 1 MiB 导致 Promptfoo 多题输出触发 `ENOBUFS`。真实子进程执行时将 `promptfoo eval` 的 stdout/stderr 重定向到隔离工作目录内的临时日志文件（`promptfoo.stdout.log` / `promptfoo.stderr.log`）并附带 64 MiB `PROMPTFOO_MAX_BUFFER_BYTES`，彻底消除 `ENOBUFS`；同时读取有界尾部供诊断。
  - **根因 → 修法（`--skill` 与 SHA-256）**：`parseCliArgs` 与 `runExam` 新增 `--skill <path>`（及 `--skill=<path>`）参数与 `resolveRunSkillMetadata`，计算并写入 `manifest.skillPath` 与 `manifest.hashes.skillSha256`；若运行目录已有 `inputs.json`，自动交叉校验二者 `skillSha256` 一致，不符则以 `SKILL_HASH_MISMATCH` 失败关闭。
  - **回归测试名**：
    - `runExam handles >2 MiB Promptfoo stdout/stderr without ENOBUFS`
    - `--skill pins pre-K4 leader skill SHA-256 across prepare, runExam, and scoreRun and rejects hash mismatch`
- `evals/prompt-exam/bin/baseline.cjs`
  - **根因 → 修法**：原 `prepareCases` 写死读取 `skills/leader/SKILL.md`，且 `scores.json` 未记录说明书路径与哈希。新增 `parseBaselineArgs` 支持 `prepare <dir> [caseId] --skill <path>`，`inputs.json` 记录 `skillPath` 与 `skillSha256`；`scoreRun` 交叉校验 `manifest.json` 与 `inputs.json` 的 `skillSha256` 并将其写入 `scores.json` 及 CLI 摘要输出。不修改 `candidates.json`、题面、`rubric.json`、K2 判分源码或 Codex 已有成绩。
  - **回归测试名**：
    - `--skill pins pre-K4 leader skill SHA-256 across prepare, runExam, and scoreRun and rejects hash mismatch`
- `evals/prompt-exam/test/k3.cjs`
  - 新增上述 4 条 K3F 回归测试（原有 11 条全部保持通过，总计 15 passed, 0 failed）。
- `test/round7a.js`
  - **根因 → 修法**：`skills/leader/SKILL.md` L38 新出现「汇总」一词后，`test/round7a.js` L747 旧桩按 `msgs[0].content.includes('汇总')` 分流，将规划请求误判成最终汇总请求，导致 L781 失败。收紧该桩判断为 `msgs[0].content.includes('最终中文汇总') || msgs[0].content.includes('最终中文总结')`（对应 `leader.js` L922、L941 两条真实汇总系统提示词），不再被说明书正文误命中。
  - **回归测试名**：`R7-A P1-5 项目群禁联网 + P1-8 503 重试2次后改派 + 复核块2耗尽异厂从块0重审（零同厂调用）`（`test/round7a.js` 27/0、`npm test` 933/0）。
- `docs/prompt-exam-baseline.md`
  - 仅在文末追加「DeepSeek API 负责人半卷（K3F 补齐准备）」章节与老板终端单题/全卷命令，未改动任何 Codex 已有成绩与原文。

## 验证记录

### 1. 考卷专项测试（基线均未下降）

| 测试文件 | 结果 |
| --- | --- |
| `node evals/prompt-exam/test/k1.cjs` | `9 passed, 0 failed`（与基线 9/0 持平） |
| `node evals/prompt-exam/test/k2.cjs` | `151 passed, 0 failed`（与基线 151/0 持平） |
| `node evals/prompt-exam/test/k3.cjs` | `15 passed, 0 failed`（基线 11/0 → 新增 4 条 K3F 回归全绿） |

### 2. 真实 `promptfoo@0.126.0` 单题链路冒烟（无真 key 环境）

本环境未注入 `DEEPSEEK_API_KEY`（按规则不读 `.env`）。使用与老板自检同构的命令实跑单题 `J19`：

```zsh
run_dir=$(mktemp -d evals/prompt-exam/runs/k3f-smoke-check.XXXXXX) &&
node evals/prompt-exam/bin/baseline.cjs prepare "$run_dir" J19 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md &&
node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 1 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md --cases "$run_dir/cases.yaml" --report "$run_dir" &&
node evals/prompt-exam/bin/baseline.cjs score "$run_dir"
```

验证结果：
- `promptfooVersion: "0.126.0"` 正常执行完毕，零 `ENOBUFS`、未拉起 `dsh` 二进制；
- `inputs.json`、`manifest.json`、`scores.json` 三处均准确记录 `skillPath: "evals/prompt-exam/baselines/leader-SKILL-k3.md"`、`skillSha256: "cc75fbebace68523597e5675ffc59313899d7d2dbc33f17ce671389391a67b3b"`；
- 侧录显示 `transport: "deepseek-chat-api"`、`requestedWireModel: "deepseek-flash"`、无环境变量 key 时 fail-closed 报 `errorCode: "AUTH"`（未触碰 `.env`）；
- 完整 HTTP SSE 响应 → 字节保真 → 模型回显校验 → K2 `grade.cjs` 判分 5/5 闭环已在 `evals/prompt-exam/test/k3.cjs` 中由真实 `127.0.0.1` HTTP SSE 服务实测通过；
- 两条老板终端 zsh 命令均通过 `zsh -n` 语法检查。

### 3. 全量单测与集成测试（串行）

| 命令 | 结果 | 说明 |
| --- | --- | --- |
| `node -r ./test/_isolate-env.js test/round7a.js` | `27 passed, 0 failed` | 修复 L747 旧桩误命中 `skills/leader/SKILL.md`「汇总」一词后全绿。 |
| `npm test` | `933 passed, 0 failed` | 全量单测全绿，恢复现行基线 933/0。 |
| `npm run test:integration` | `47 passed, 0 failed, 7 skipped` | 串行全量集成测试全绿，与现行基线完全一致。 |

## 给老板的宿主终端执行命令

> 说明：以下两条命令均隐藏输入密钥（不会回显到终端历史），并锁定改前负责人说明书 `evals/prompt-exam/baselines/leader-SKILL-k3.md`（SHA-256 `cc75fbebace68523597e5675ffc59313899d7d2dbc33f17ce671389391a67b3b`）。

### 1. 单题真 key 自检（★ J19，封闭题，仅需 `DEEPSEEK_API_KEY`）

```zsh
(read -rs 'DEEPSEEK_API_KEY?DeepSeek API key：' && echo && export DEEPSEEK_API_KEY && run_dir=$(mktemp -d evals/prompt-exam/runs/k3f-dsh-smoke.XXXXXX) && node evals/prompt-exam/bin/baseline.cjs prepare "$run_dir" J19 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md && node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 1 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md --cases "$run_dir/cases.yaml" --report "$run_dir" && node evals/prompt-exam/bin/baseline.cjs score "$run_dir" && echo "run_dir=$run_dir")
```

预期输出：`scores.json` 中 `skillSha256` 为 `cc75fbebace68523597e5675ffc59313899d7d2dbc33f17ce671389391a67b3b`，`total.scored: 1`，`total.excluded: 0`，侧录中 `transport: "deepseek-chat-api"`、`reportedModel: "deepseek-flash"`、`actualModel: "deepseek-v4.1-flash"`。

### 2. 全卷一句命令（20 题 × 3 次 = 60 份样本 + 智谱 `glm-5` 真实裁判）

```zsh
(read -rs 'DEEPSEEK_API_KEY?DeepSeek API key：' && echo && read -rs 'PROMPT_EXAM_JUDGE_KEY?智谱裁判 key：' && echo && export DEEPSEEK_API_KEY PROMPT_EXAM_JUDGE_KEY && dsh_run=$(mktemp -d evals/prompt-exam/runs/k3-dsh-api.XXXXXX) && node evals/prompt-exam/bin/baseline.cjs prepare "$dsh_run" --skill evals/prompt-exam/baselines/leader-SKILL-k3.md && node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 3 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md --cases "$dsh_run/cases.yaml" --report "$dsh_run" && node evals/prompt-exam/bin/baseline.cjs score "$dsh_run" && echo "dsh_run=$dsh_run")
```
