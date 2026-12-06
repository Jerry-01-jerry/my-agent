# E3 交付：写手考卷（evals/writer-exam/）

## 起因

内置写手（K-AW / K-AW2）已经能跑多轮工具调用，但到 12-03 为止**没有任何量化手段知道它到底行不行**：`npm test` 只能证明代码没坏，考卷（`docs/prompt-exam-baseline.md`，216/300）测的是负责人的提示词理解，bakeoff 测的是六家模型做同一个网页任务。没有一份“给真项目加功能／修 bug／从零做东西／长任务”的稳定题库，改一次 `workers/api-writer.js`（压缩阈值、edit 风格、工具集）就只能靠手感说“好像没变差”。

Muse 12-03 14:26 定这一行，原话是「harness 要变强先要能量」：先给 harness 一把能反复量的尺子，再谈变强。所以 E3 不碰写手实现，只造卷子 + 跑分器 + 桩模型自证。

## 改了什么

### 新增 `evals/writer-exam/`（12 题 + 跑分脚本 + 桩模型）

| 文件 | 内容 |
|---|---|
| `evals/writer-exam/run.cjs` | 跑分脚本。只 `require` `workers/api-writer.js` 的 `runApiWriterLoop`（连同 `HARD_MAX_TURNS`、`DEFAULT_TIMEOUT_MS`），**没改写手一行**。逐题：把 `tasks/<id>/project/` 拷进 `os.tmpdir()` 的临时沙箱 → 调循环（`mode: 'workspace-write'`、`allowedPaths: []`、`enableWebTools: false`、题面用 `task.goal` 传）→ 用题目自己的 `grader.cjs` 判分（只认退出码）→ 汇总轮数/工具次数/tokens/花费/压缩次数。CLI：`--stub`、`--provider`、`--model`、`--tasks`、`--json`、`--keep`、`--timeout-ms`。退出码 0 全过 / 1 有失败 / 2 参数或 key 问题 / 3 自身异常。 |
| `evals/writer-exam/stub-model.cjs` | 桩模型。每题一份剧本（`SCRIPTS`），按轮次发 `read_file`/`write_file`/`edit_file` 工具调用，末尾发一条无工具调用的收尾文本；每轮上报 3200×轮次 input tokens。给 `getProjectConfig()` 返回占位 key，避免循环的 NO_KEY 闸门。**不发 `observedModel`**，免得触发「厂商未核实」的交付拦截。 |
| `evals/writer-exam/tasks/<12 题>/meta.json` | 每题：`brief`（写手看到的“需求一句话”）、`testCommand`、`maxTurns`、`maxToolCalls`、`maxTotalTokens`、长任务另有 `compactThresholdTokens: 3000`。 |
| `evals/writer-exam/tasks/<12 题>/project/` | 写手的作业区，也是唯一被拷进沙箱的目录。 |
| `evals/writer-exam/tasks/<12 题>/grader.cjs` | 隐藏测试，放在 `project/` 外面，写手看不到。`node grader.cjs <项目目录>`，全过 `exit 0`，否则打印原因 `exit 1`。t10 会先把作业区复制到临时目录再跑，避免污染；t11 不写死答案，自己重新统计日志算期望排名。 |
| `evals/writer-exam/README.md` | 一分钟用法、12 题表、目录说明、加题四步、规矩（含“改内置写手分数不许降”）。 |

12 题分布（按行文要求）：**4 加功能** t01-slugify / t02-clamp / t03-cli-chars / t04-json-store；**4 修埋好的 bug** t05-avg-bug（除以 `length-1`）、t06-range-bug（`i < end` 少最后一格）、t07-sort-bug（比较函数返回布尔）、t08-greet-bug（大小写+标点+换行）；**2 从空文件夹做** t09-page（静态网页三要素）/ t10-todo-cli（`bin/todo.js` add/list 落 `todos.json`）；**2 大文件长任务** t11-log-report（188KB / 7420 行日志算 top3）、t12-shared-util（三个 14KB 文件里重复的 `slug()` 抽成 `src/util.js`），两题都设 `compactThresholdTokens: 3000`。

### 新增 `test/writer-exam.js`（4 条自测）

开头 `require('./_isolate-env.js')`，有 `require.main` 直跑入口，结尾打印 `N passed, M failed`。覆盖：① 桩模型跑完整卷 12/12 且统计到 token/工具次数；② 两道长任务 `compactions > 0`（真的触发压缩）；③ 负向对照——未修的 t05 初始代码必须被判失败（退出码 1）；④ 没 `DEEPSEEK_API_KEY` 时跑分脚本退出 2 并点名缺哪个变量，不静默跑空卷。

## 测试

按规则 5 串行跑：

- `npm test` → **933 passed, 0 failed**
- `npm run test:integration` → **44 passed, 3 failed, 7 skipped**（必须 `env -u ELECTRON_RUN_AS_NODE`，否则 Electron 被当 node 跑，`test/integration.js:15` 直接 `TypeError`）
- `node test/writer-exam.js` → **4 passed, 0 failed**
- `node evals/writer-exam/run.cjs --stub` → **总分 12/12**，31 轮、19 次工具、205320 tokens、花费 ¥0、压缩 5 次（t11 两次、t12 三次）

集成那 3 条失败仍是 R4-A 的既有偏移（`avatar` textContent 取到空串 ×2、900px 侧栏实测 208px），线 E 只新增文件、没碰 `index.html` / `test/integration.js` / 写手代码，不在本行修，遗留见下。

## 老板跑真卷的命令（key 不进 shell 历史）

```bash
cd /Users/a1/Desktop/my-agent
read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY
node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

跑完看最后一行总分；成绩单自动落在 `evals/writer-exam/results/`。只想看某几题加 `--tasks t05-avg-bug,t11-log-report`；想留失败现场加 `--keep`（会打印沙箱目录）。

## 遗留

1. **真卷分数还没跑**（老板的 key 不在我环境里）。桩卷 12/12 只证明脚本能跑完，不代表任何模型的实际水平；第一次真跑的数字才是基线，建议跑完把分数抄进本文件与 `docs/dev-log.md`。
2. **花费是估算**：`run.cjs` 顶部 `PRICES` 按 `docs/guide/02-keys-and-price.md` 的 12-03 价目换算，DeepSeek 取未命中缓存的高峰价（输入 ¥2 / 输出 ¥8 每百万 tokens），属上界估计；价目变了要改这张表。
3. **B1 之后要回归**：B1 给内置写手加 `load_skill`、`screenshot`，K-AW2 已加搜索/更稳的改文件方式，A1 角色卡也要进系统提示词。这些都会改变工具清单与提示词，改完必须 `--stub` 12/12 + 真跑一次 DeepSeek 分数不降。桩剧本只用到 `read_file`/`write_file`/`edit_file`，不受新工具影响。
4. **t11 的 188KB 日志**进了仓库（`tasks/t11-log-report/project/data/access.log`）。如果嫌大，可改成由 `run.cjs` 首次运行时生成，但那样隐藏测试就得跟着生成同一份数据，暂时保持静态文件更可控。
5. 3000 的压缩阈值对 t11/t12 是“必触发”的硬保证；若将来 `compactConversationMessages` 的 token 估算口径变了，先跑 `node test/writer-exam.js` 第二条，红了就调 meta 里的阈值。
