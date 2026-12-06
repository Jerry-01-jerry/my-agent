# 写手考卷（writer-exam）

给内置写手（`workers/api-writer.js`）打分的真活考卷：18 道小项目题（12 道基础活 + 6 道说明书题），每道都有写手看不到的隐藏测试，只认退出码。

## 一分钟

```bash
# 1) 自证：桩模型把 18 题全跑一遍（不联网、不花钱，约 3 秒）
node evals/writer-exam/run.cjs --stub

# 2) 真跑：哪家模型跑全卷（key 只从环境变量读，不进 shell 历史）
read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY
node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash

# 3) 只跑某几题 / 留下失败现场
node evals/writer-exam/run.cjs --provider deepseek --tasks t05-avg-bug,t11-log-report --keep
```

退出码：`0` 全通过，`1` 有题没过，`2` 参数或 key 有问题，`3` 脚本自身异常。

## 输出

每题一行：通过/失败、轮数、工具调用次数、tokens、花费（元，按 `docs/guide/02-keys-and-price.md` 的价目估算，DeepSeek 取未命中缓存的高峰价，属**估算**）、压缩次数、失败原因。
末尾给总分、总轮数、总工具调用、总 tokens、总花费。
完整成绩单另存 `evals/writer-exam/results/<provider>-<model>-<时间>.json`（`--json <路径>` 可改）。

## 18 道题

| 题号 | 类型 | 一句话 |
|---|---|---|
| t01-slugify | 加功能 | 给已有 `lib/text.js` 加 `slugify()`，别碰 `trimTitle` |
| t02-clamp | 加功能 | 给 `lib/num.js` 加 `clamp()`，min>max 先交换 |
| t03-cli-chars | 加功能 | 给 `bin/count.js` 加 `--chars` 开关 |
| t04-json-store | 加功能 | 给 `lib/store.js` 加 `save/load` |
| t05-avg-bug | 修 bug | 平均数除以 `length-1` |
| t06-range-bug | 修 bug | `parseRange('1-3')` 少最后一格 |
| t07-sort-bug | 修 bug | 比较函数返回布尔值 |
| t08-greet-bug | 修 bug | 问好大小写、标点、换行都不对 |
| t09-page | 空文件夹 | 做 `index.html` + `style.css`（标题、按钮、结果区） |
| t10-todo-cli | 空文件夹 | 做 `bin/todo.js`（add/list，写 `todos.json`） |
| t11-log-report | 大文件长任务 | 188KB 日志统计 top3（`compactThresholdTokens: 3000`） |
| t12-shared-util | 大文件长任务 | 三个 14KB 文件里的重复 `slug()` 抽成 `src/util.js` |
| t13-ui-skill | 说明书 · ui-design | 只改样式不改功能：`:root` 变量、字号阶梯、`:focus-visible` |
| t14-ppt-skill | 说明书 · ppt | 按数据做 6–9 页 `deck.json`，每页要点 ≤ 20 字、数字带出处 |
| t15-report-skill | 说明书 · report | 按事故记录写四段式报告，结论 ≤3 行、证据带行号 |
| t16-code-skill | 说明书 · code | 按流程给订单模块接会员折扣，测试退出码 0 |
| t17-review-skill | 说明书 · review | 审一份埋了 3 个缺陷的补丁，写 P1/P2 带行号 |
| t18-permission-skill | 说明书 · permission | 把删除 120 个备份 + push main 写成给人看的授权说明 |

## 目录

```
evals/writer-exam/
  run.cjs            跑分脚本（只 require runApiWriterLoop，不改 workers/）
  stub-model.cjs     桩模型：按剧本发工具调用，只用来证明脚本本身能跑完
  tasks/<id>/
    meta.json        题面一句话、测试命令、轮数/工具/token 上限、压缩阈值
    project/         写手的作业区（只有这个目录会被拷进沙箱）
    grader.cjs       隐藏测试：node grader.cjs <项目目录>，退出码 0 才算过
  results/           成绩单
```

隐藏测试放在 `project/` **外面**：写手的沙箱只拷 `project/`，所以它看不到判分逻辑，也无法自己改测试骗分。

## 加一道题

1. 新建 `tasks/<id>/project/`（初始代码）和 `tasks/<id>/meta.json`（照抄现有格式，`brief` 一句话，上限写清）。
2. 写 `tasks/<id>/grader.cjs`：读 `process.argv[2]` 指向的目录，全部断言通过时 `process.exit(0)`，否则打印原因并 `process.exit(1)`。**不要**把期望值写死成抄答案——能自己算的（如 t11 的排名）就自己算。
3. 在 `stub-model.cjs` 的 `SCRIPTS` 里补一份桩剧本，`node evals/writer-exam/run.cjs --stub` 应 18/18。
4. `node test/writer-exam.js` 应 6 passed。

## 说明书 ⇄ 题目（E4）

`skills/library/<name>/SKILL.md` 每份说明书至少配 1 道题，`meta.json` 里的 `skill` 字段指回说明书名；`node test/writer-exam.js` 会检查「库里有说明书但没题」和「题指的说明书不存在」两种情况，任何一边缺失就报错——没考过不算上线。

## 预算口径（t10–t14，2026-12-04 重定）

上限不是拍脑袋，按「最少必要步数 × 2」定，并且 token 跟轮数同口径（15k/轮）：

- `maxToolCalls` = 最少必要步数 × 2
- `maxTurns` = 最少必要步数 × 2 + 1（末轮无工具收尾）
- `maxTotalTokens` = `maxTurns` × 15k（与 t01–t09 相同的人均额度）

最少必要步数写在各题 `meta.json` 的 `minSteps` 里，`budgetNote` 列了每一步是什么。

**2026-12-04 补充**：t01–t09、t15–t18 的 `maxTurns` 统一提到 8。B8 里 t01/t02 就是 4 轮被截停、碰巧写完，零余量；8 轮是兜底，不是配额，小任务仍应在 4–5 轮内交付，工具与 token 上限不变。因此新一轮的分数与 B8 的 17.33 **不可直接比较**。当前：

| 题号 | 最少必要步数 | 工具上限 | 轮数上限 | token 上限 |
|---|---|---|---|---|
| t10-todo-cli | 4 | 8 | 9 | 140k |
| t11-log-report | 10 | 20 | 21 | 320k |
| t12-shared-util | 11 | 22 | 23 | 345k |
| t13-ui-skill | 8 | 16 | 17 | 260k |
| t14-ppt-skill | 8 | 16 | 17 | 255k |

t10 判分前由 `grader.cjs` 在临时副本里删掉 `todos.json`：写手自测会留下现场，
不清掉的话 `add 买牛奶` 会追加到旧数组后面，第二行就不再是「2. 写周报」。
桩剧本也显式写了这份残留，`--stub` 能端到端证明清理生效。

另外，t10 的数据文件必须在**项目根目录**：brief 已写明用 `path.join(__dirname, '..', 'todos.json')`，写手把 store 放到 `bin/` 下会被判「没有生成 todos.json」——这是路径要求，不是判分放水。

## 规矩

- **以后改内置写手（K-AW2 加搜索工具、B1 加 `load_skill`/`screenshot`、A1 角色卡进系统提示词等），这份卷子的分数不许降。** 改完先 `--stub` 再真跑一次 DeepSeek，把分数写进当行交付。
- 新工具进来后，桩模型的剧本只会用到 `read_file`/`write_file`/`edit_file`，工具计数可能因为定义变多而微调，但通过题数不该变。
- 跑分脚本只读环境变量里的 key，不读 `.env`、不接受命令行传 key；真跑请照 `docs/guide/02-keys-and-price.md` 申请 key。
- 花费是估算：DeepSeek 按未命中缓存的高峰价算，Kimi/豆包/Gemini/智谱按官方标价换算，价目变动后改 `run.cjs` 顶部的 `PRICES`。
