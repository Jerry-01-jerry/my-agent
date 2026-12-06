# 写手考卷和真跑脚本

**一句话**：考卷是给「写手有多能干」打分的 18 道真活；真跑脚本是「不开 App、只跑两件真活、把日志给我看」的小工具。前者判断强不强，后者证明它真能跑通。

**依据**：E3 交付（考卷）、S1R 交付（真跑脚本）、E4 交付（六道说明书题）；核对日期 2026-12-03。

---

## 1. 考卷是什么

位置：`evals/writer-exam/`。

每道题 = 一个**小项目** + 一句**人话需求** + 一份**写手看不到的隐藏测试**：

```
evals/writer-exam/tasks/t05-avg-fix/
  project/        ← 只有这份会被拷进写手的私有副本
  meta.json       ← 题号、给写手看的需求（brief）、测试命令、轮数/工具/token 上限
  grader.cjs      ← 隐藏测试（在副本外面，写手看不到、改不到）
```

判分只看一件事：`grader.cjs` 的**退出码**。退出 0 = 过，非 0 = 没过。不靠模型自评、不靠人看。

18 道题分四类：

| 类别 | 题 | 考什么 |
| --- | --- | --- |
| 给已有项目加功能 | `t01-slugify`、`t02-clamp`、`t03-cli-chars`、`t04-json-store` | 先读懂现有代码，再按需求加 |
| 修埋好的 bug | `t05-avg-bug`、`t06-range-bug`、`t07-sort-bug`、`t08-greet-bug` | 找错、只改该改的地方 |
| 从空文件夹做 | `t09-page`、`t10-todo-cli` | 从零搭结构、自己写文件 |
| 大文件长任务（必触发压缩） | `t11-log-report`、`t12-shared-util` | 上下文爆了还能不能扛住 |
| 说明书题（E4 新增） | `t13-ui-skill`、`t14-ppt-skill`、`t15-report-skill`、`t16-code-skill`、`t17-review-skill`、`t18-permission-skill` | 会不会先读说明书再动手 |

---

## 2. 桩跑：免费自检（先跑这个）

```bash
cd ~/Desktop/my-agent
node evals/writer-exam/run.cjs --stub
```

不用 key、不花钱，用 `stub-model.cjs` 里的假模型把 18 道题走一遍，验证「脚本能跑完、题能判分」。

期望结尾：

```
总分 18/18　轮数 47　工具调用 29　tokens 341640　花费约 ¥0.0000　压缩 5 次
成绩单: evals/writer-exam/results/stub-stub-writer-<时间>.json
```

只要不是 18/18，说明考卷自己坏了（改过题或 grader 就重查），不是模型的问题。

---

## 3. 真跑：花钱，给内置写手打分

```bash
cd ~/Desktop/my-agent
read -rs DEEPSEEK_API_KEY            # 粘贴 key，回车（不回显）
export DEEPSEEK_API_KEY
node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

- 换一家就换 `--provider kimi` / `doubao` / `gemini` / `zhipu`（模型名见 [08-builtin-writer.md](08-builtin-writer.md)）。
- 只跑几道：加 `--tasks t05-avg-bug,t09-page`。
- 机器可读的成绩：加 `--json 成绩.json`（每题通过/轮数/工具次数/token/花费写进这个文件；不写这个参数时成绩单固定落在 `evals/writer-exam/results/`）。
- 保留现场：加 `--keep`（跑完不删临时副本，方便自己看写手改了什么）。
- 单题超时：加 `--timeout-ms 120000`。

退出码：`0` 全过、`1` 有题没过、`2` 参数或 key 有问题、`3` 脚本自己崩了。CI 或以后接自动化就认这四个。

**花费是估算**：按官方价乘 token 算，单位元，标注「估算」；真实账单以各家控制台为准。

---

## 4. 真跑脚本（S1R）：两件真活，一次证明

```bash
cd ~/Desktop/my-agent
node cli/real-run-s1.js
```

它不开 App，直接走 `workers/` 里的生产链，干两件事：

1. **场景①**：在一个空文件夹里做「显示今天日期的网页」，然后自己跑一遍测试，记下退出码；
2. **场景②**：复制一份中等项目（Campus Ledger 夹具，里面有故意写红的学生折扣测试），让它做个小改动，并且把压缩阈值调低，**确保中途真的压缩一次**上下文，证明长任务不会崩。

跑完日志写在 `docs/real-run-s1.log`，里面有你最该看的几样：

- 请求了哪个模型 / 模型自己回显的是谁（防止「说用 A 其实用了 B」）；
- 轮数、工具名序列、tokens、花费估算、压缩了几次；
- 哪些文件被建/被改；
- 两条测试的退出码（`0` 就是过）；
- 报错原文（key 已脱敏）。

只想验证脚本没坏、不花钱：`node cli/real-run-s1.js --stub`，日志写 `docs/real-run-s1.stub.log`。

想顺手比一比别家：`node cli/real-run-s1.js --also kimi`（只在场景①上多跑一家）。

---

## 5. 自己加题（三步）

1. **建目录**：`evals/writer-exam/tasks/t19-xxx/{project,meta.json,grader.cjs}`。
2. **写 meta.json**：照现有题抄——`id`、`kind`、`brief`（给写手看的一句话需求）、`testCommand`（给人跑的验证命令）、`maxTurns` / `maxToolCalls` / `maxTotalTokens`；要考某份说明书就加 `"skill": "code"` 这种字段。
3. **写 grader.cjs**：`process.exit(0)` 表示过。规矩是**只认退出码**、不许读环境变量里的 key、不许联网。

要让它能被桩跑跑通，还得在 `stub-model.cjs` 里给这题写一段假剧本（按顺序返回几次工具调用）。加完把总数改掉：`test/writer-exam.js` 里有一条断言「题目总数」和一条「库里的说明书都得有题」。

验证：

```bash
node evals/writer-exam/run.cjs --stub          # 必须全绿
node evals/writer-exam/run.cjs --stub --json /tmp/exam.json   # 看每题的细节
node test/writer-exam.js                        # 5 条断言
```

---

## 6. 一条硬门槛

**以后谁改内置写手（提示词、工具说明、压缩策略），都必须让这份考卷的分数不降。** 降了就退回。

这条不是形式——模型的「感觉好一点」经常是错觉，只有隐藏测试的退出码不会骗人。

---

## 7. 常见问题

| 现象 | 原因 | 怎么办 |
| --- | --- | --- |
| 真跑报 `NO_KEY` | 没 export，或者 key 名写错 | 按第 3 节那三行来；`.env` 只有界面会读，命令行不自动读 |
| 桩跑不是 18/18 | 改过题目/grader/桩剧本，没同步 | 看哪道没过，单独 `--tasks` 跑它 |
| 某题总超时 | 那题活儿大，模型慢 | 加 `--timeout-ms 180000`；或看是不是模型在死循环改同一个文件 |
| 花费比预期高 | 长任务题会读大文件 | 只跑关心的题；或换 `deepseek-flash` 这种便宜档 |
| `docs/real-run-s1.log` 里模型名是空的 | 那家接口不回显模型 | 换一家跑；这种「不敢说自己是谁」的接口不该进生产 |
