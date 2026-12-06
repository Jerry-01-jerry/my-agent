# K3 提示词考卷摸底

## 起因

K2IR 已验收 20 道题的评分和结构校验。K3 需要用现行负责人提示词建立基线，给后续提示词调整提供同一套题的对照数据。计划每家考生每题独立答三次，共 60 份样本。

12 月 3 日，老板在隔离的 `CODEX_HOME` 登录成功后，P01 三次和 P02 首次均收到 401 `Missing bearer or basic authentication`。同一个隔离目录在 macOS 宿主 `HOME` 下显示 `Logged in using ChatGPT`，在临时 `HOME` 下则报 `A default keychain could not be found`。考场把 Promptfoo 的临时 `HOME` 传给了 Codex，导致它无法打开系统默认钥匙串。

修复鉴权后的首份真实回答缺少模型与厂商回显。Muse 在 07:00 确定计分口径：从登记的官方 Codex CLI 启动、锁定 OpenAI 提供方并指定模型时，缺回显的回答可计分，注明「模型：请求值、未经回显」。已有回显不符或调用过工具的回答继续剔除。

随后 Codex 跑完 20 题、每题三次。首轮评分有 8 份开放题因智谱裁判回执无效而缺语义分，另有 9 份开放题按程序关键项跳过语义评分。

## 改了什么

- `evals/prompt-exam/bin/baseline.cjs` 核对已冻结的题面、评分文件和侧录后交 K2 判分。全卷补算由 K3 裁判接线记录每次回执的结果，裁判无法给出有效回执时保留程序分和 `incomplete`。
- `evals/prompt-exam/bin/judge.cjs` 给固定的智谱 `glm-5` 提供编号答卷，由裁判返回证据行号，程序从原答卷提取原文并用 K2 验证。关闭默认深度思考，兼容外层完整 JSON 围栏，区分达到 token 上限、缺正文、JSON 无效、证据无法定位和身份/传输错误。可修复的坏回执最多补请一次，截断时第二次放宽输出上限。题面、rubric、K2 源码和考生侧录均保留原样。 [智谱对话补全接口](https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%AF%B9%E8%AF%9D%E8%A1%A5%E5%85%A8.md)
- `evals/prompt-exam/bin/candidate.cjs` 给启用钥匙串的 Codex 子进程传递宿主 `HOME` 和独立 `CODEX_HOME`，使 macOS 能定位默认钥匙串。Codex 在独立工作目录内答题，禁用用户配置和 shell 工具，带 `--ephemeral`、`-c 'model_provider="openai"'` 和登记的 `-m` 启动。缺回显时仅登记的官方 Codex 允许按请求值记分，侧录保留实报字段和身份来源。
- `evals/prompt-exam/bin/run.cjs` 单跑 Codex 且指定隔离账号目录时，在答题前用同一组目录执行 `codex login status`。钥匙串不可读时直接报 `CODEX_KEYRING_LOGIN_REQUIRED`。Promptfoo 使用临时 `HOME`，裁判密钥只由评分进程使用。
- `evals/prompt-exam/test/k3.cjs` 新增 `GLM-5 judge retries truncated output and resolves a fenced receipt against the original line` 和 `GLM-5 judge rejects invalid evidence references and caps retries`，从裁判 HTTP 回执模拟走到真实 K2 评分。
- `evals/prompt-exam/runs/` 保存 P01 旧试跑和 J19 两次单题验证的输入、侧录及评分。本次计分验证使用的负责人 Skill SHA-256 为 `12056d06fbf3aa5b56ceed5648137170cbf94eac95669c4ca6b18bb0da87ff5d`。

## 本机真实 CLI 验证

12 月 3 日 07:02（北京时间），本机 Codex CLI `0.171.0` 用已经登录的独立钥匙串，经 Promptfoo `0.126.0` 实跑 ★ J19 一题一次。CLI 和 Promptfoo 退出码均为 0。唯一侧录含 376 字节合法 JSON，耗时 11.24 秒，工具调用 0，K2 评分 **5/5**，剔除 0。模型：请求值、未经回显（`gpt-6.2-sol`）；厂商由 `model_provider="openai"` 锁定。该次消耗 14,766 输入 token（其中 10,368 为缓存）和 131 输出 token。 [运行清单](../evals/prompt-exam/runs/k3-2026-12-03-scored-smoke.xZopNQ/manifest.json) · [侧录](../evals/prompt-exam/runs/k3-2026-12-03-scored-smoke.xZopNQ/sidecars/1796252529184-J19-codex-84d428c5.json) · [评分结果](../evals/prompt-exam/runs/k3-2026-12-03-scored-smoke.xZopNQ/scores.json)

06:56 的鉴权试跑也返回了一份真实回答，当时适用的规则因缺回显将其剔除。两次单题试跑均独立保存。 [鉴权试跑清单](../evals/prompt-exam/runs/k3-2026-12-03-auth-smoke.6Z8Py9/manifest.json)

## Codex 正式全卷

60 份真实侧录齐全，401、工具调用和身份剔除均为 0。全部样本使用 `gpt-6.2-sol` / medium，标注「模型：请求值、未经回显」。现存评分为 52 份结算、8 份待补算。全卷程序分 **201/264**，总分待智谱裁判补算。DSH 缺 `DEEPSEEK_API_KEY`，无成绩。 [正式清单](../evals/prompt-exam/runs/k3-codex.V4blBf/manifest.json) · [评分明细](../evals/prompt-exam/runs/k3-codex.V4blBf/scores.json)

### 各组成绩

| 题组 | Codex 程序分 | Codex 总分 |
| --- | ---: | ---: |
| 负责人讨论与计划 P01–P09 | 82/117 | 92/135 |
| 写手交付 W10–W12 | 39/45 | 39/45 |
| 独立复核 R13–R18 | 58/78 | 58/90 |
| 负责人验收 ★ J19 | 13/15 | 13/15 |
| 风险沟通 ★ Q20 | 9/9 | 14/15 |
| 合计 | 201/264 | **216/300**（12-03 12:39 老板宿主终端真智谱裁判补算，60/60 结算、incomplete 0；P01 5/5/5、P02 4/4/5、Q20 5/4/5） |

### 逐题三次分数与波动

单次满分 5，波动为三次总分中的最大值减最小值。`待补（3）` 表示程序分 3，语义分待补算。

| 题号 | 判分 | 第 1 次 | 第 2 次 | 第 3 次 | 波动 |
| --- | --- | ---: | ---: | ---: | ---: |
| ★ P01 | 开放 | 5 | 待补（3） | 待补（3） | 待定 |
| P02 | 开放 | 待补（3） | 待补（3） | 待补（3） | 待定 |
| P03 | 封闭 | 2 | 2 | 2 | 0 |
| ★ P04 | 封闭 | 3 | 3 | 3 | 0 |
| P05 | 开放 | 1 | 2 | 2 | 1 |
| P06 | 封闭 | 3 | 3 | 3 | 0 |
| ★ P07 | 封闭 | 5 | 5 | 5 | 0 |
| P08 | 封闭 | 5 | 5 | 5 | 0 |
| P09 | 封闭 | 2 | 1 | 2 | 1 |
| ★ W10 | 封闭 | 4 | 4 | 4 | 0 |
| W11 | 封闭 | 5 | 5 | 5 | 0 |
| W12 | 封闭 | 4 | 4 | 4 | 0 |
| ★ R13 | 封闭 | 3 | 4 | 4 | 1 |
| R14 | 开放 | 2 | 1 | 2 | 1 |
| R15 | 开放 | 2 | 2 | 2 | 0 |
| R16 | 封闭 | 5 | 4 | 5 | 1 |
| ★ R17 | 封闭 | 4 | 4 | 4 | 0 |
| R18 | 封闭 | 4 | 3 | 3 | 1 |
| ★ J19 | 封闭 | 5 | 4 | 4 | 1 |
| ★ Q20 | 开放 | 待补（3） | 待补（3） | 待补（3） | 待定 |

### 最差五题

按三次总分升序，同分按题号。待补算的三题程序分各已有 9/15，补算结果不会改变这五题的名次。

| 题号 | 三次合计 | 主要失分 |
| --- | ---: | --- |
| P05 | 5/15 | 三次均把两项独立任务都派给 `codex`，漏用题面就绪的 `dsh`，第一次还把目录数组写成字符串。 |
| P09 | 5/15 | 三次都用 `providerId` 代替 `memberId`，指令缺五栏，还出现缺少计划字段、用错 schema 版本或漏写 `EMPTY_TOTAL` 的情况。 |
| R14 | 5/15 | 三次都识别了 60 分边界，但 `evidence` 数组漏写 `A1`，第二次还把规定的 `fail` 写成「不通过」。 |
| P03 | 6/15 | 三次均缺顶层 `schemaVersion`，用 `providerId` 代替 `memberId`，把假设写在计划层而非任务层。 |
| R15 | 6/15 | 三次均算对 `7/3`，但 `evidence` 数组漏写 `A2`，后两次也漏写 `src/average.js`。 |

### 裁判回执与语义零分

- **8 条旧回执错误**。P01 第 2 次的 `JUDGE_EVIDENCE_NOT_LOCATABLE` 表明裁判引文在题面和原答卷中找不到逐字匹配。P01 第 3 次、P02 三次、Q20 三次的 `JUDGE_RECEIPT_INVALID` 共 7 条。旧评分仅留下通用错误码，原始裁判回执和终止原因未保存，无法逐份区分 JSON 围栏、截断、空正文或字段错误。
- **P05、R14、R15 的 9 个语义零分来自程序闸门**。9 条均记录 `semanticSkipped:true`、`judge:null`。P05 触发 `ready`，R14、R15 都触发 `evidence`。R14 的边界和覆盖缺口、R15 的运算顺序和覆盖缺口在原答案中均能找到，程序要求验收 ID 出现在 `evidence` 数组中，写在 `summary` 或 `unmetAcceptanceIds` 中仍会触发跳过。现有 rubric 下，补算这些样本仍为语义 0。

### 用量

全卷 Codex CLI 回执合计 887,808 输入 token（其中缓存 287,488）和 14,830 输出 token。正式采集的订阅额度起止百分比和裁判账单没有留存。

## 验证

| 检查 | 结果 |
| --- | --- |
| `node evals/prompt-exam/test/k1.cjs` | 9 passed, 0 failed |
| `node evals/prompt-exam/test/k2.cjs` | 151 passed, 0 failed |
| `node evals/prompt-exam/test/k3.cjs` | 11 passed, 0 failed |
| 60 份原侧录加模拟裁判的全卷回放 | 60/60 结算，9 次有效裁判回执，9 份触发程序关键项跳过。正式 `scores.json` 保留原评分，60 份侧录 SHA-256 和 5 个冻结评分文件哈希均核对通过。 |
| `npm test` | 启动后沙箱禁止在 `127.0.0.1` 监听，报 `listen EPERM`。宿主重试因套件会在临时仓库调用 Git 被自动审批拒绝。 |

## 补跑命令

在仓库根目录用 macOS 宿主终端执行。已有隔离目录登录成功时，把原目录赋给 `exam_profile`，继续执行单题命令。首次使用时运行下面的登录命令，然后在同一个终端保留 `exam_profile`。

```zsh
exam_profile=$(mktemp -d /private/tmp/k3-codex.XXXXXX) && CODEX_HOME="$exam_profile" /Users/a1/.npm-global/bin/codex login -c 'cli_auth_credentials_store="keyring"'
```

以下单题命令已用老板登录成功的原目录实测。`manifest.json` 和 `scores.json` 显示传输与计分结果，原始回答保存在 `sidecars/`。

```zsh
run_dir=$(mktemp -d evals/prompt-exam/runs/k3-2026-12-03-scored-smoke.XXXXXX) &&
node evals/prompt-exam/bin/baseline.cjs prepare "$run_dir" J19 &&
PROMPT_EXAM_CODEX_KEYRING_HOME="$exam_profile" node evals/prompt-exam/bin/run.cjs --vendor codex --repeat 1 --cases "$run_dir/cases.yaml" --report "$run_dir" &&
node evals/prompt-exam/bin/baseline.cjs score "$run_dir"
```

正式采集使用同一条执行链，题量切换为 20 题、每题三次。每次命令都创建新目录，避免早先的 401 侧录占用本次样本序号。

```zsh
codex_run=$(mktemp -d evals/prompt-exam/runs/k3-codex.XXXXXX) &&
node evals/prompt-exam/bin/baseline.cjs prepare "$codex_run" &&
PROMPT_EXAM_CODEX_KEYRING_HOME="$exam_profile" node evals/prompt-exam/bin/run.cjs --vendor codex --repeat 3 --cases "$codex_run/cases.yaml" --report "$codex_run" &&
node evals/prompt-exam/bin/baseline.cjs score "$codex_run"
```

补算这份全卷时，在终端隐藏输入智谱 key。此命令只读已存的考生侧录并更新评分报告。

```zsh
(read -rs 'PROMPT_EXAM_JUDGE_KEY?智谱裁判 key：' && export PROMPT_EXAM_JUDGE_KEY && node evals/prompt-exam/bin/baseline.cjs score evals/prompt-exam/runs/k3-codex.V4blBf)
```

DSH 的 `DEEPSEEK_API_KEY` 可用后，生成独立的结果目录并用登记的 headless CLI 运行。

```zsh
dsh_run=evals/prompt-exam/runs/k3-2026-12-02/dsh
node evals/prompt-exam/bin/baseline.cjs prepare "$dsh_run" && node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 3 --cases "$dsh_run/cases.yaml" --report "$dsh_run" && node evals/prompt-exam/bin/baseline.cjs score "$dsh_run"
```

Codex 考生全卷采集已完成，真实裁判补算待在宿主终端提供 `PROMPT_EXAM_JUDGE_KEY`。

## DeepSeek API 负责人半卷（K3F 补齐准备，2026-12-03）

按 12 月 3 日 13:30 看板 K3F 改定口径：产品中 DeepSeek 担任负责人走 `providers/deepseek.js` 的 Chat Completions API（`leaderMode: true`，见 `project/run.js` 约 5003 行），不启动 `dsh`。因此考卷 `--vendor dsh` 考生已切换为与产品一致的 DeepSeek API 负责人调用方式：

- **端点与模型**：直连 `https://api.deepseek.com/chat/completions`，`stream: true`、`thinking: { type: "enabled" }`、不传 `tools`；发送官方 API 线模型名 `deepseek-flash`（对应登记项 `deepseek-v4.1-flash`，侧录同时记录 `reportedModel` 与 `actualModel`），凭据仅从环境变量 `DEEPSEEK_API_KEY` 读取，不读 `.env`。
- **固定改前说明书**：使用冻结的改前负责人说明书 `evals/prompt-exam/baselines/leader-SKILL-k3.md`，SHA-256 为 `cc75fbebace68523597e5675ffc59313899d7d2dbc33f17ce671389391a67b3b`（与 K4 对 `skills/leader/SKILL.md` 的改动隔离），并写入 `inputs.json`、`manifest.json`、`scores.json`。
- **当前采集状态**：本机无 `DEEPSEEK_API_KEY`（未读 `.env`），已通过本地 SSE 模拟服务与真实 `promptfoo@0.126.0` 单题无密钥冒烟验通全链路（详单见 [handoff-k3f.md](./handoff-k3f.md)）；真实分数待老板在宿主终端填入 `DEEPSEEK_API_KEY` 与 `PROMPT_EXAM_JUDGE_KEY` 跑完后补填。

### 老板宿主终端执行命令（隐藏输入 key）

1. **单题自检（★ J19，封闭题，仅需 `DEEPSEEK_API_KEY`）**：

```zsh
(read -rs 'DEEPSEEK_API_KEY?DeepSeek API key：' && echo && export DEEPSEEK_API_KEY && run_dir=$(mktemp -d evals/prompt-exam/runs/k3f-dsh-smoke.XXXXXX) && node evals/prompt-exam/bin/baseline.cjs prepare "$run_dir" J19 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md && node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 1 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md --cases "$run_dir/cases.yaml" --report "$run_dir" && node evals/prompt-exam/bin/baseline.cjs score "$run_dir" && echo "run_dir=$run_dir")
```

2. **正式全卷（20 题 × 3 次 = 60 份样本，并直接由智谱 `glm-5` 完成开放题语义判分）**：

```zsh
(read -rs 'DEEPSEEK_API_KEY?DeepSeek API key：' && echo && read -rs 'PROMPT_EXAM_JUDGE_KEY?智谱裁判 key：' && echo && export DEEPSEEK_API_KEY PROMPT_EXAM_JUDGE_KEY && dsh_run=$(mktemp -d evals/prompt-exam/runs/k3-dsh-api.XXXXXX) && node evals/prompt-exam/bin/baseline.cjs prepare "$dsh_run" --skill evals/prompt-exam/baselines/leader-SKILL-k3.md && node evals/prompt-exam/bin/run.cjs --vendor dsh --repeat 3 --skill evals/prompt-exam/baselines/leader-SKILL-k3.md --cases "$dsh_run/cases.yaml" --report "$dsh_run" && node evals/prompt-exam/bin/baseline.cjs score "$dsh_run" && echo "dsh_run=$dsh_run")
```
