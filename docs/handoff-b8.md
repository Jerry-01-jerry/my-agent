# B8 交付说明：写手通用自查 + 考卷专属规则下沉到说明书

## 起因

B7 把几条考卷专属规则写进了系统提示词（PPT 封面 bullets ≤2、UI 必须有 `--ok`、`font-size`/间距要写具体 px）。这些是产物类型规则，不该占通用提示词；同时写手交付前缺少一套按产物类型的固定自查动作。B8 要做两件事：

1. 系统提示词只留通用自查：网页/海报/PPT 预览用 `screenshot` 看，代码原样跑验证命令，再逐条对照任务单原话；不符就改，最多 2 轮。
2. 把 `--ok`、具体 px 个数、封面 bullets ≤2 等规则挪进 `skills/library/ui-design/SKILL.md` 与 `skills/library/ppt/SKILL.md`。
3. 真跑 3 次取平均，不低于 16。

## 改了什么

### 1. 系统提示词改成通用自查（`workers/api-writer.js`）

原第 7、8 条与末尾「交付前硬检查」里的考卷专属词（`--ok`、`--accent`、`px` 个数、封面 ≤2）全部删除，改为：

- 第 5 条补一句：禁止把预算耗在无关调研、反复截图、试错上；自查截图最多 1–2 张（桌面 + 移动各一张）。
- 第 7 条 **验证按产物类型**：代码原样执行任务单验证命令（`&&` 拆成单条）并读退出码；网页/海报/PPT 预览用 `screenshot` 看实际画面（看不了图就看截图落盘路径与尺寸）；文档类把产物读回来核对；不要用自写脚本代替原验证命令。
- 第 8 条 **交付前自查最多 2 轮**：对照任务单原话与对应说明书的自检清单（文件名、字段名、页数、条数、每条字数、命名、输出格式、退出码）逐条核对，不符就改；改完再查一次；2 轮后仍不符，在交付说明里写明差在哪。
- 末尾改为：产物类型对应的说明书（ui-design / ppt / …）里写了输出契约与自检清单，属于这些类型先 `load_skill`，交付前照清单逐条过一遍。
- 预算收尾提醒同步改成：①按任务单原话与说明书清单核对（视觉产物看截图，代码原样跑命令），不符就改，最多 2 轮；②补齐缺项；③2–3 句中文交付。

### 2. UI 规则下沉（`skills/library/ui-design/SKILL.md`）

- 建 token 步骤补充：字号/间距登记 `--fs-*` / `--sp-*` 备查，但 `font-size` 与关键间距（卡片 padding、区块 margin、栅格 gap）的声明里必须出现具体 px；全写 `var()` 视为没写。
- 字号阶梯：每级在 `font-size` 里直接写具体 px（40 / 22 / 15 / 12.5）。
- 间距：卡片 padding、区块 margin、栅格 gap 至少 3 处直接把 px 写在声明里。
- 输出契约明确变量名：`:root` 至少含 `--bg`、`--surface`、`--text`、`--muted`、`--line`、`--ok`（成功绿 `--ok: #34c77b`）；`font-size` 至少 3 处具体 px，`margin/padding/gap` 至少 3 处具体 px。
- 新增「交付自查（最多 2 轮）」：支持看图的模型截 1280×800 与 390×844；看不了图只截 1 张留证，改为逐条读 CSS/HTML 核对；对照任务单与清单打勾，改完重查，2 轮后仍不符要写明。
- 自检清单新增 `--ok`、字号 px、间距 px 三项。

### 3. PPT 规则下沉（`skills/library/ppt/SKILL.md`）

- 输出契约：页数 `minutes × 1.2` 四舍五入后控制在 6–9 页；封面页（`slides[0]`）bullets 1–2 条，硬上限 2，第 3 条起放第 2 页；其余每页 ≤5 条、每条 ≤20 字。
- 新增「交付自查（最多 2 轮）」：有 `.pptx` 导出图或 HTML 预览时用 `screenshot` 看版式；只有 `deck.json` 时逐页读回核对，不为截图额外造预览页；对照清单打勾，最多 2 轮。
- 自检清单新增「封面 ≤2 条」「总页数 6–9 页」。

### 4. 工具结果里的通用产物自检

`collectContentHints(relPath, content)` 在 `write_file` / `edit_file` / `hashline_edit` 写文件后执行，命中时在工具结果追加 `hints`：

- `.css`：`font-size` 具体数值少于 3 处、`margin/padding/gap` 没有具体 px 时提示（B7 已有，保留）。
- `.json`：JSON 解析失败时回 `JSON 解析失败：<原始报错>`，让写手当场修。
- `deck.json`：有 `slides` 数组时，封面 bullets 超过 2 条、任一条要点超过 20 字，逐条提示页号和实际字数（中文按字符数、空格计入）。

这些提示只回给写手，不改文件内容，也不影响评分。

## 调用点与影响面

- `workers/api-writer.js`：`buildWriterSystemPrompt` 第 5/7/8 条与末尾、`runApiWriterLoop` 预算收尾提醒、`collectContentHints`（写文件返回体）。
- `skills/library/ui-design/SKILL.md`、`skills/library/ppt/SKILL.md`：只在 `load_skill` 时读取，不影响未加载说明书的普通代码任务。
- 未改考卷、grader、题目预算、`run.cjs`。

## 测试证据

```
node --check workers/api-writer.js     # 通过
node evals/writer-exam/run.cjs --stub  # 18/18，48 轮 / 30 工具 / 351360 tokens
node test/writer-exam.js               # 6 passed, 0 failed
node test/project.js                   # 23 passed, 0 failed
node test/k-aw-api-writer.js           # 7 passed, 0 failed
```

真跑命令：

```bash
cd ~/Desktop/my-agent
set -a; . ./.env; set +a
env -u ELECTRON_RUN_AS_NODE node evals/writer-exam/run.cjs --provider deepseek --model deepseek-flash
```

## 三次真跑

| 次 | 通过 | 轮数 | 工具 | tokens | 花费 | 压缩 | 成绩单 |
|---|---|---|---|---|---|---|---|
| 1 | 17/18 | 93 | 117 | 682550 | ¥1.4926 | 5 | `deepseek-deepseek-flash-2026-12-03T18-43-25-269Z.json` |
| 2 | 18/18 | 103 | 119 | 829616 | ¥1.8115 | 7 | `deepseek-deepseek-flash-2026-12-03T18-45-45-098Z.json` |
| 3 | 17/18 | 96 | 112 | 748039 | ¥1.6316 | 5 | `deepseek-deepseek-flash-2026-12-03T18-48-09-613Z.json` |
| 平均 | **17.33/18** | 97.3 | 116 | 753402 | **¥1.6452** | 5.7 | — |

三次平均 17.33，高于要求的 16；单次最低 17，也高于 16。平均花费 ¥1.6452，低于 B7 单次 ¥1.7217。

关键题三次表现：

- t13-ui-skill：三次全过（14 / 16 / 16 次工具），说明 `--ok`、字号 px、间距 px 从系统提示词挪到 `ui-design` 说明书后仍能被读到并执行。
- t14-ppt-skill：2 次失败、1 次通过。失败原因是单条要点 21–22 字（「npm test 结果 933 passed」22 字、「47 与 7 见 tests.txt:18」21 字），都在 12 次工具用尽时没改完；`deck.json` 的 JSON 语法三次都合法（JSON 自检生效）。
- t11-log-report：三次全过（7 / 12 / 11 次工具），不再出现基线那种 20 次工具用尽。

## 遗留

1. t14 的 20 字上限仍靠模型逐条改，12 次工具下有时差 1–2 个字。工具已回提示（页号 + 实际字数），但模型可能一次只修一部分；若要更稳，可在提示里要求「一次性重写整份 deck.json」或把该题工具上限调高（后者属于改卷子，未做）。
2. 自查「最多 2 轮」目前是提示词与预算提醒约束，没有在循环里做强制计数器（「轮」在产物层面不好精确定义）；模型若超轮，仍会被工具/轮次硬上限截断。
3. `screenshot` 对 deepseek-flash 只落盘不附图（模型无视觉），说明书已要求这种情况下只截 1 张留证、改用读 CSS/HTML 核对，避免反复截图烧预算。

## 变更文件

- `workers/api-writer.js`
- `skills/library/ui-design/SKILL.md`
- `skills/library/ppt/SKILL.md`
- `docs/handoff-b8.md`（本文件）
